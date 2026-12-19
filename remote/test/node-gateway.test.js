'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const { writeJson } = require('../jsonfile.js');

test('节点网关按配置启动、公布实际端口，意外退出重启、停止后不再启动', async t => {
  const { supervise } = require('../node-gateway.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-gateway-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const children = [];
  let retry;
  const g = supervise(dir, { secure: () => {}, launch(options) {
    const c = new EventEmitter();
    c.kill = () => c.emit('exit');
    children.push({ c, options }); return c;
  }, later(fn) { retry = fn; return { unref() {} }; } });
  g.ensure();
  assert.deepEqual(g.status(), { state: 'unconfigured' });
  assert.equal(children.length, 0);
  fs.mkdirSync(g.dir, { recursive: true });
  writeJson(path.join(g.dir, 'gateway.json'), { port: 8765 });
  g.ensure(); g.ensure();
  assert.equal(children.length, 1);
  assert.equal(children[0].options.port, 8765);
  children[0].c.emit('message', { port: 45678 });
  assert.deepEqual(g.status(), { state: 'running', port: 45678 });
  children[0].c.emit('exit', 1);
  assert.deepEqual(g.status(), { state: 'error' });
  retry(); assert.equal(children.length, 2);
  g.stop(); retry(); assert.equal(children.length, 2);
});

test('gateway.json 改了（回环 AI 账号页填 / 删 Key）：叫子进程马上重读，不重启', async t => {
  const { supervise } = require('../node-gateway.js');
  const dir = fs.mkdtempSync(path.join(process.env.VPSC_TEST_TMP || os.tmpdir(), 'node-gateway-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const children = [], sent = [];
  const g = supervise(dir, { secure: () => {}, launch() {
    const c = new EventEmitter();
    c.kill = () => c.emit('exit'); c.send = m => sent.push(m);
    children.push(c); return c;
  }, later() { return { unref() {} }; } });
  fs.mkdirSync(g.dir, { recursive: true });
  const file = path.join(g.dir, 'gateway.json');
  writeJson(file, { port: 8765 });
  g.ensure(); children[0].emit('message', { port: 45678 });
  g.ensure();
  assert.deepEqual(sent, [], '没改不重读');
  writeJson(file, { port: 8765, providers: [] });
  fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));
  g.ensure(); g.ensure();
  assert.deepEqual(sent, [{ type: 'reload' }], '改一次只叫一次');
  assert.equal(children.length, 1, '不重启子进程');
  assert.deepEqual(g.status(), { state: 'running', port: 45678 });
  g.stop();
});

test('节点结单回收、重启认回 issuing，回执只带用量', async t => {
  const { nodeLeases } = require('../node-gateway.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-leases-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const secret = require('crypto').randomUUID(), admin = require('crypto').randomUUID();
  require('../jsonfile.js').writeText(path.join(dir, 'token'), admin);
  const p = { id: 'paid', kind: 'openai', models: ['m'], keyFile: 'unused', baseURL: 'https://unused.invalid' };
  writeJson(path.join(dir, 'gateway.json'), { providers: [p], groups: { mid: ['paid/m'] } });
  const policies = [], revoked = [], sum = { requests: 1, tokens: 4, amount: 0 };
  const options = { dir, port: () => 45678, loopback: true, now: () => 2000,
    openProxy: () => ({ server: { address: () => ({ port: 45679 }) }, listen: async () => {}, close: async () => {} }),
    async call(method, route, headers, body) {
      if (route === '/v1/models') return { data: [{ id: 'group/mid' }, { id: 'paid/m' }] };
      assert.ok(headers['x-vpsc-token'] === admin);
      if (method === 'POST') { policies.push(body); return { id: 'lease-' + body.runId, key: secret }; }
      if (method === 'DELETE') { revoked.push(route); return {}; }
      if (route === '/_vpsc/keys') return [{ id: 'lost', runId: 'orphan', revoked: false }];
      return sum;
    } };
  const leases = nodeLeases(options);
  for (const id of ['ok', 'failed', 'cancelled']) {
    const s = { id, attempt: 1, executor: 'opencode', model: 'vpsc/group/mid',
      gateway: { group: 'mid', sensitive: true, mins: 12, tokenBudget: 23, amountBudget: 1.25, long: true } };
    const link = await leases.start(s, new AbortController().signal);
    assert.ok(link.alias && !JSON.stringify(link).includes(secret));
    assert.deepEqual(await leases.finish(s), sum);
    assert.equal(policies.at(-1).expiresAt, 2000 + 22 * 60000);
    assert.equal(policies.at(-1).long, true);
    assert.equal(policies.at(-1).amountBudget, 1.25);
  }
  writeJson(path.join(dir, 'gateway-leases.json'), [{ id: 'orphan', attempt: 3, gatewayLease: 'issuing' }]);
  const recovered = nodeLeases(options);
  await recovered.recover();
  assert.deepEqual(revoked, ['ok','failed','cancelled'].map(id => '/_vpsc/keys/lease-' + id).concat('/_vpsc/keys/lost'));
  assert.deepEqual(recovered.receipts().find(r => r.id === 'orphan'), { id: 'orphan', attempt: 3, gateway: sum });
});

test('执行者环境保留现有 OpenCode 权限，低权限助手与 bwrap 各自只收到本单别名', async t => {
  const { execute } = require('../../local/node-executor.js');
  const marker = require('crypto').randomUUID();
  const inherited = { OPENAI_API_KEY: marker, OPENCODE_AUTH_CONTENT: marker,
    OPENCODE_CONFIG_CONTENT: JSON.stringify({ provider: { personal: { options: { apiKey: marker } } } }) };
  for (const [key, value] of Object.entries(inherited)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const gateway = { alias: 'test-alias', config: JSON.stringify({ provider: { vpsc: { options: { apiKey: '{env:VPSC_GATEWAY_AUTH}' } } } }) };
  for (const kind of ['account', 'bwrap', 'off']) {
    const link = kind === 'bwrap' ? { ...gateway, socket: '/private/sock', relay: 17695 } : gateway;
    await execute({ spec: { executor: 'opencode', mode: 'write', timeouts: { runMs: 1000 } },
      project: {}, cwd: os.tmpdir(), config: { executors: { opencode: { bin: 'fake' } } }, state: {}, emit() {}, gateway: link,
      box: kind === 'off' ? undefined : { kind, vars: {} }, launch: async (bin, args, opts) => {
        const vars = opts.box?.vars || opts.env;
        assert.ok(!JSON.stringify(vars).includes(marker));
        assert.equal(vars.VPSC_GATEWAY_AUTH, gateway.alias);
        assert.equal(JSON.parse(vars.OPENCODE_CONFIG_CONTENT).permission.external_directory, 'deny');
        assert.ok(JSON.parse(vars.OPENCODE_CONFIG_CONTENT).provider.vpsc);
        if (kind === 'bwrap') assert.equal(opts.box.gatewaySocket, link.socket);
        return { code: 0 };
      } });
  }
});

test('Windows 本人身份的 OpenCode 网关单带 --standalone，Linux 不带', async () => {
  // 桌面版不带 --standalone 会连后台常驻服务，本单 OPENCODE_CONFIG_CONTENT 里的 vpsc 提供方被忽略
  const { execute } = require('../../local/node-executor.js');
  const gateway = { alias: 'test-alias', config: JSON.stringify({ provider: { vpsc: { options: { baseURL: 'http://127.0.0.1:9/v1' } } } }) };
  for (const windows of [true, false]) {
    let seen;
    await execute({ spec: { executor: 'opencode', mode: 'write', model: 'vpsc/deepseek/deepseek-flash', timeouts: { runMs: 1000 } },
      project: {}, cwd: os.tmpdir(), config: { executors: { opencode: { bin: 'fake' } } }, state: {}, emit() {}, gateway,
      host: { ...require('../platform/index.js'), windows }, launch: async (bin, args, opts) => { seen = { args, env: opts.env }; return { code: 0 }; } });
    assert.equal(seen.args.includes('--standalone'), windows);
    assert.ok(JSON.parse(seen.env.OPENCODE_CONFIG_CONTENT).provider.vpsc);
  }
});

function sharedSlots(dir, maxJobsTotal, id = 'p', account = 'a') {
  const plan = { account, nodes: ['a', 'b', 'vps'], unit: '分', window5h: 50, weekly: 500,
    rate: { m: { input: 1, output: 2, cacheRead: 0 } } };
  assert.ok(writeJson(path.join(dir, 'gateway.json'), { groups: { mid: [id + '/m'] }, providers: [
    { id, kind: 'openai', models: ['m'], keyFile: 'unused', baseURL: 'https://example.invalid', plan, maxJobsTotal }
  ] }));
}
test('同一套餐的跨机并发名额随租约分配，其他账号独立', async t => {
  const { coordinator } = require('../gateway-sync.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-slots-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { accountId } = require('../gateway-sync.js');
  assert.notEqual(accountId('a','plan'), accountId('b','plan'));
  assert.notEqual(accountId('a','plan'), accountId('a','other'));
  sharedSlots(dir, 2, 'a', 'plan');
  let now = 10000;
  const center = coordinator(dir, () => now);
  const r = { account: accountId('a','plan'), epoch: require('crypto').randomUUID(), maxJobsTotal: 2, events: [] };
  const grant = n => center.exchange(n, [r]).accounts[0].slots;
  assert.equal(grant('a'), 2);
  now++; assert.equal(grant('b'), 0);
  assert.equal(grant('a'), 1);
  now += 90000;
  grant('b'); grant('a');
  now += 90000;
  // 保持两端在线，等多余名额的旧租约失效。
  grant('a'); now += 45000; grant('b'); grant('a'); now += 46000;
  assert.equal(grant('b'), 1); assert.equal(grant('a'), 1);
});

test('合账节点名单可选：不写时已登记节点照旧合账，写了只认名单，写坏谁都不收', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-nodes-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const mod = require('../gateway-sync.js');
  const center = mod.coordinator(dir, () => 50000);
  const row = { account: mod.accountId('p', 'a'), epoch: require('crypto').randomUUID(), events: [] };
  const write = nodes => assert.ok(writeJson(path.join(dir, 'gateway.json'), { groups: { mid: ['p/m'] }, providers: [
    { id: 'p', kind: 'openai', models: ['m'], keyFile: 'unused', baseURL: 'https://example.invalid',
      plan: { account: 'a', unit: '分', window5h: 50, weekly: 500, rate: { m: { input: 1, output: 2, cacheRead: 0 } },
        ...(nodes !== undefined && { nodes }) } },
  ] }));
  write(undefined);
  assert.equal(center.exchange('anyone', [row]).accounts[0].account, row.account);
  write(['b']);
  assert.deepEqual(center.exchange('anyone', [row]), { offline: true });
  assert.equal(center.exchange('b', [row]).accounts.length, 1);
  write('b');
  assert.deepEqual(center.exchange('b', [row]), { offline: true });
  assert.equal(center.exchange('b', [row], true).accounts.length, 1);
});

test('合账按控制面分配并发，伪造上限、占用和等位不抢别人的名额', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-untrusted-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const mod = require('../gateway-sync.js');
  const center = mod.coordinator(dir, () => 50000);
  const row = { account: mod.accountId('p','a'), epoch: require('crypto').randomUUID(), events: [] };
  assert.deepEqual(center.exchange('a', [row]), { offline: true });
  sharedSlots(dir, 2);
  const grant = (name, extra) => center.exchange(name, [{ ...row, ...extra }]).accounts[0].slots;
  assert.equal(grant('b', {}), 2);
  assert.equal(grant('a', { maxJobsTotal: 1, active: 1024, waiting: true }), 0);
  assert.equal(grant('b', { maxJobsTotal: 1024 }), 1);
});

test('合账拒绝大数、窗口外时间、超量与反复换流，原流仍可重发和追加', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-replay-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  sharedSlots(dir, 2);
  const mod = require('../gateway-sync.js'), { randomUUID } = require('crypto');
  let now = 2e12;
  const center = mod.coordinator(dir, () => now), file = path.join(dir, 'gateway-accounts.json');
  const row = { account: mod.accountId('p','a'), epoch: randomUUID(), events: [] };
  const exchange = (events, epoch = row.epoch) => center.exchange('a', [{ ...row, epoch, events }]).accounts[0];
  const event = { seq: 1, at: now, points: 2 };
  for (const extra of [{ points: 1e308 }, { points: null }, { points: -1 }, { at: now + 60000 },
    { at: now - 15 * 86400000 }, { points: undefined, patch: { usedWeek: 1e308 } },
    { points: undefined, patch: { weekResetAt: Number.MAX_SAFE_INTEGER } }]) {
    assert.throws(() => exchange([{ ...event, ...extra }]), /同步/);
  }
  assert.throws(() => exchange(Array(257).fill(event)), /同步/);
  assert.throws(() => center.exchange('a', Array.from({ length: 5 }, (_, i) =>
    ({ ...row, account: mod.accountId('p', i), events: Array(256).fill(event) }))), /同步/);
  assert.equal(fs.existsSync(file), false);
  assert.equal(exchange([event]).ack, 1);
  for (let i = 1; i < 8; i++) exchange([], randomUUID());
  const previous = fs.readFileSync(file, 'utf8');
  assert.throws(() => exchange([event], randomUUID()), /同步/);
  assert.equal(fs.readFileSync(file, 'utf8'), previous);
  assert.equal(exchange([event, { ...event, seq: 2 }]).local5h, 4);
  const db = JSON.parse(fs.readFileSync(file));
  db[row.account].events.push(...[1,2].map(seq => ({ ...event, seq, points: 1e308, source: 'node/a' })));
  writeJson(file, db);
  const reply = center.exchange('b', [row]);
  assert.equal(reply.accounts[0].other.usedWeek, 4);
  const s = { epoch: row.epoch, seq: 0, pending: [] };
  const state = { planStreams: { [row.account]: s } };
  assert.throws(() => mod.receive(state, { accounts: [{ ...reply.accounts[0], localWeek: 1e308 }] }, now), /同步/);
  assert.equal(s.remote, undefined);
  mod.receive(state, reply, now);
  assert.equal(s.remote.base.used5h, 4);
  now += 15 * 86400000;
  assert.equal(exchange([{ ...event, at: now }], randomUUID()).localWeek, 2);
});

test('节点名为 vps 时与控制面分别计费并分配名额', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-source-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { coordinator, accountId } = require('../gateway-sync.js');
  sharedSlots(dir, 1);
  const center = coordinator(dir, () => 10000);
  const row = { account: accountId('p', 'a'), epoch: require('crypto').randomUUID(), maxJobsTotal: 1,
    events: [{ seq: 1, at: 10000, points: 2 }] };
  assert.equal(center.exchange('vps', [row], true).accounts[0].slots, 1);
  const peer = center.exchange('vps', [{ ...row, epoch: require('crypto').randomUUID() }]).accounts[0];
  assert.equal(peer.other.used5h, 2);
  assert.equal(peer.slots, 0);
});

test('网关单不复制 OpenCode 本人凭据', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-auth-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const owner = path.join(dir, 'owner'), home = path.join(dir, 'job');
  const auth = path.join(owner, '.local/share/opencode');
  fs.mkdirSync(auth, { recursive: true });
  const marker = require('crypto').randomUUID();
  writeJson(path.join(auth, 'auth.json'), { vpsc: { type: 'api', key: marker } });
  const { prepare } = require('../../local/win-box/job-home.js');
  prepare(dir, { executor: 'opencode', model: 'vpsc/group/mid', gateway: {} }, home, { owner, clear() {} });
  const file = path.join(home, '.local/share/opencode/auth.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), {});
});

test('节点配置目录通过平台层保护管理口令与上游文件', async t => {
  const platform = require('../platform/index.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-private-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const g = require('../node-gateway.js').supervise(dir, { launch() {
    const c = new EventEmitter(); c.kill = () => {}; return c;
  } });
  fs.mkdirSync(g.dir); writeJson(path.join(g.dir, 'gateway.json'), {});
  g.ensure(); t.after(() => g.stop());
  const token = path.join(g.dir, 'token');
  if (process.platform === 'win32') assert.ok(/^[a-f0-9]{64}$/.test(platform.privateRead(token)));
  else {
    assert.equal(fs.statSync(g.dir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(token).mode & 0o777, 0o600);
  }
});

test('节点读取上游 key 只接受本人权限的文件（Windows 同时核对继承 ACL）', t => {
  const platform = require('../platform/index.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-acl-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'private'); platform.privateDir(dir);
  const file = path.join(dir, 'provider.key');
  const marker = require('crypto').randomUUID();
  require('../jsonfile.js').writeText(file, marker);
  assert.ok(platform.readGatewaySecret(file) === marker);
  if (process.platform === 'win32') {
    require('child_process').execFileSync('icacls.exe', [file, '/grant', '*S-1-1-0:R'], { stdio: 'ignore' });
  } else fs.chmodSync(file, 0o644);
  assert.throws(() => platform.readGatewaySecret(file));
});

test('已占用的套餐名额在原机器释放前不能重分给其他在线机器', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-busy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const mod = require('../gateway-sync.js');
  let now = 1000;
  sharedSlots(dir, 2);
  const assigned = new Map();
  const center = mod.coordinator(dir, () => now, { demand: name => ({ active: assigned.get(name) }) });
  const r = { account: mod.accountId('p','a'), epoch: require('crypto').randomUUID(), maxJobsTotal: 2, events: [] };
  const beat = (name, active) => {
    assigned.set(name, active);
    return center.exchange(name, [{ ...r, active: 0 }]).accounts[0].slots;
  };
  assert.equal(beat('a', 0), 2);
  for (let i = 0; i < 5; i++) {
    now += 30000;
    assert.equal(beat('b', 0), 0);
    beat('a', 2);
  }
  for (let i = 0; i < 4; i++) {
    now += 30000; beat('a', 1); beat('b', 0);
  }
  assert.equal(beat('b', 0), 1);
});

test('本机状态接口只显示配置状态与活节点的端口', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-status-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { controller } = require('../../local/node-console.js');
  const ui = controller(dir, () => 17690);
  assert.deepEqual(ui.status().gateway, { state: 'unconfigured' });
  const data = require('../platform/paths.js').nodeGatewayDir(dir);
  fs.mkdirSync(data); writeJson(path.join(data, 'gateway.json'), {});
  const marker = require('crypto').randomUUID();
  writeJson(path.join(dir,'node-status.json'), { gateway: { state: 'running', port: 12345, key: marker }, gatewayPid: process.pid });
  assert.deepEqual(ui.status().gateway, { state: 'error' });
  writeJson(path.join(dir,'node.lock'), { pid: process.pid });
  assert.deepEqual(ui.status().gateway, { state: 'running', port: 12345 });
  assert.ok(!JSON.stringify(ui.status()).includes(marker));
  writeJson(path.join(dir,'node-status.json'), { gateway: { state: 'running', port: 12345 }, gatewayPid: process.pid + 1 });
  assert.deepEqual(ui.status().gateway, { state: 'error' });
});

test('本单 Linux socket 挂载仅交给执行者，Windows 助手仅转交配置及别名', async t => {
  if (process.platform === 'win32') {
    const account = require('../../local/win-box/account.js');
    const vars = { VPSC_GATEWAY_AUTH: 'alias', OPENCODE_CONFIG_CONTENT: '{}' };
    const [, args] = account.boxed('C:\\node', 'C:\\work', vars, 'fake.exe', []);
    assert.ok(args.includes('VPSC_GATEWAY_AUTH=alias') && args.includes('OPENCODE_CONFIG_CONTENT={}'));
    assert.ok(!Object.hasOwn(account.boxEnv(vars), 'VPSC_GATEWAY_AUTH'));
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-mount-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const box = require('../../local/linux-box.js'), job = { jobDir: dir, state: dir, work: dir, home: dir,
    vars: { VPSC_GATEWAY_PORT: '17695', VPSC_GATEWAY_AUTH: 'alias', OPENCODE_CONFIG_CONTENT: '{"provider":{"vpsc":{}}}' },
    gatewaySocket: path.join(dir, 'socket'), executor: 'opencode' };
  t.mock.method(require('node:http').Server.prototype, 'listen', function(_socket, done) { done(); return this; });
  const [, args, close] = await box.command(job, process.execPath, ['-v'], { cwd: dir });
  assert.ok(args.includes('/run/vpsc-gateway.sock') && args.includes('/run/vpsc-relay.js'));
  assert.equal(args.filter(v => v === 'OPENCODE_CONFIG_CONTENT').length, 1);
  assert.ok(args.includes(job.vars.OPENCODE_CONFIG_CONTENT));
  assert.ok(args.includes('VPSC_GATEWAY_AUTH') && args.includes(job.gatewaySocket));
  await close();
  const [, check] = await box.command(job, process.execPath, ['-v'], { cwd: dir, verify: true });
  assert.ok(!check.includes(job.gatewaySocket) && !check.includes('VPSC_GATEWAY_AUTH'));
});

test('总名额只有一个时，空闲机器让给正在等位的节点', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-demand-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let now = 1000;
  sharedSlots(dir, 1);
  const queued = new Set(), mod = require('../gateway-sync.js');
  const center = mod.coordinator(dir, () => now, { demand: name => ({ waiting: queued.has(name) }) });
  const report = { account: mod.accountId('p','a'), epoch: require('crypto').randomUUID(), maxJobsTotal: 1, events: [] };
  const beat = (name, waiting) => {
    if (waiting) queued.add(name); else queued.delete(name);
    return center.exchange(name, [{ ...report, active: 0, waiting: !waiting }]).accounts[0].slots;
  };
  assert.equal(beat('a', false), 1);
  for (let i = 0; i < 4; i++) { now += 30000; beat('b', true); beat('a', false); }
  assert.equal(beat('b', true), 1);
});

test('保护单失联重派从 runId 读取已结用量，新 key 只取得本单剩余预算', async t => {
  const { nodeLeases } = require('../node-gateway.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-budget-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  require('../jsonfile.js').writeText(path.join(dir, 'token'), require('crypto').randomUUID());
  writeJson(path.join(dir, 'gateway.json'), { providers: [{ id: 'paid', kind: 'openai', models: ['m'], keyFile: 'unused', baseURL: 'https://unused.invalid' }], groups: { mid: ['paid/m'] } });
  let policy;
  const leases = nodeLeases({ dir, port: () => 1, loopback: true, now: () => 1000,
    openProxy: () => ({ server: { address: () => ({ port: 2 }) }, listen: async () => {}, close: async () => {} }),
    call: async (method, route, headers, body) => {
      if (method === 'GET' && route.startsWith('/_vpsc/usage')) return { amount: 0.75, tokens: 12, requests: 1 };
      if (method === 'POST') { policy = body; return { id: 'temp', key: require('crypto').randomUUID() }; }
      if (route === '/v1/models') return { data: [{ id: 'group/mid' }, { id: 'paid/m' }] };
      return {};
    } });
  const spec = { id: 'again', attempt: 2, budget: { amount: 1, tok: 20 }, executor: 'opencode', model: 'vpsc/group/mid',
    gateway: { group: 'mid', mins: 5, sensitive: false, long: false, tokenBudget: 20, amountBudget: 1 } };
  await leases.start(spec, new AbortController().signal); await leases.finish(spec);
  assert.equal(policy.amountBudget, 0.25); assert.equal(policy.tokenBudget, 8);
});
