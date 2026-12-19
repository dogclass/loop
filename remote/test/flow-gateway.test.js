'use strict';
const { gitRepo } = require('./helpers/git-fixture.js');
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { flowGateway, usesGateway } = require('../flow-gateway.js');
const flow = require('../flow.js');
const makePicker = require('../flow-model.js');
const { judge } = require('../flow-beat.js');
const { writeJson, writeText } = require('../jsonfile.js');
const { noSandbox } = require('./fixtures/sandbox.js');
const wire = require('./fixtures/http-wire.js');

function fixture(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'flow-gw-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, '.config/vpsc'), file = name => path.join(dir, name);
  fs.mkdirSync(file('flow'), { recursive: true });
  const admin = randomUUID();
  writeText(file('token'), admin);
  const config = { providers: [
    { kind: 'openai', id: 'p', models: ['m'], baseURL: 'https://p.invalid', keyFile: 'unused' },
    { kind: 'openai', id: 'f', models: ['m'], baseURL: 'https://free.invalid', keyFile: 'unused', free: true }
  ], groups: { light: ['f/m', 'p/m'], mid: ['p/m'], heavy: ['p/m'] } };
  writeJson(file('gateway.json'), config);
  const keys = new Map(), policies = [], calls = [];
  const sum = { requests: 3, tokens: 44, amount: 0.2 };
  t.mock.method(global, 'fetch', async (input, opts) => {
    const url = new URL(input);
    assert.equal(url.origin, 'http://127.0.0.1:7695');
    calls.push([opts.method, url.pathname]);
    if (url.pathname === '/v1/models') {
      const entry = [...keys.values()].find(k => opts.headers.authorization === 'Bearer ' + k.secret && !k.revoked);
      assert.ok(entry);
      return Response.json({ data: ['group/' + entry.group, 'p/m'].map(id => ({ id })) });
    }
    assert.ok(opts.headers['x-vpsc-token'] === admin);
    if (opts.method === 'POST') {
      const policy = JSON.parse(opts.body), id = randomUUID(), key = randomUUID();
      keys.set(id, { secret: key, runId: policy.runId, group: policy.groups[0] }); policies.push(policy);
      return Response.json({ id, key }, { status: 201 });
    }
    if (opts.method === 'DELETE') {
      const key = keys.get(url.pathname.split('/').pop());
      assert.ok(key); key.revoked = true; return Response.json({ revoked: true });
    }
    if (url.pathname === '/_vpsc/trace') return Response.json(require('../gateway-trace.js').timeline([], ''));
    if (url.pathname === '/_vpsc/usage') {
      assert.ok([...keys.values()].some(k => k.runId === url.searchParams.get('runId') && k.revoked));
      return Response.json(sum);
    }
    assert.equal(url.pathname, '/_vpsc/keys');
    return Response.json([...keys].map(([id, k]) => ({ id, runId: k.runId, revoked: !!k.revoked })));
  });
  return { home, dir, file, config, keys, admin, policies, calls, sum };
}

function manager(t, f, opts = {}) {
  const jobs = [], proxies = new Map(), beats = [];
  const cfg = { autoModel: { sensitive: ['secret-repo'] }, gatewayBudgets: {}, budgetMaxMins: 30 }; // 敏感目录默认空表，测试自己配
  const g = flowGateway({ dir: f.dir, getCfg: () => cfg, picker: () => picker, save: () => writeJson(f.file('flow/jobs.json'), jobs),
    log: (j, msg) => { j.log = (j.log || '') + msg; }, beat: (...args) => beats.push(args),
    openProxy(...args) {
      const proxy = flow.freeProxy(...args);
      proxy.listen = async sock => { proxies.set(sock, proxy); };
      return proxy;
    }, ...opts });
  const picker = makePicker({ models: async () => ({ list: [{ id: 'paid/legacy' }, { id: 'opencode/mini-free' }] }),
    getCfg: () => cfg, gatewayRoutes: g.routes });
  function job(model, more = {}) {
    const j = { id: randomUUID(), executor: 'opencode', model, tmp: f.dir, cwd: f.home, mode: 'read', startedAt: Date.now(), ...more };
    jobs.push(j);
    return j;
  }
  return { g, cfg, job, picker, proxies, beats };
}

function waitForRecordedJob(t, api) {
  const recorded = new Set(), record = api.usage.record;
  t.mock.method(api.usage, 'record', async row => {
    await record(row);
    if (row.kind === 'job') recorded.add(row.id);
  });
  return async id => {
    const j = api._t.jobs().find(job => job.id === id);
    // endedAt 先于 usage.jsonl 的追加写。等这一单写完，再刷新 jobs.json 并清理测试目录。
    const deadline = Date.now() + 20000;
    while (!recorded.has(id) && Date.now() < deadline) await delay(25);
    assert.ok(recorded.has(id), j.log);
    assert.ok(api._t.saveNow());
    return j;
  };
}

test('每单独立签发、档位预算与覆写、到期、敏感目录、只读配置及关单汇总', async t => {
  const f = fixture(t), { g, job, cfg, beats } = manager(t, f);
  const list = ['light', 'mid', 'heavy'].map(lv => job('vpsc/group/' + lv, { cwd: '/repo/secret-repo' }));
  await Promise.all(list.map(j => g.start(j)));
  cfg.gatewayBudgets.light = 123;
  const direct = job('vpsc/p/m'), custom = job('vpsc/group/mid', { budget: { mins: 17, tok: 456 } });
  await g.start(direct); await g.start(custom);
  const all = [...list, direct, custom];
  assert.deepEqual(f.policies.map(x => x.tokenBudget), [2e6, 5e6, 10e6, 123, 456]);
  for (let i = 0; i < all.length; i++) {
    const j = all[i], p = f.policies[i];
    assert.deepEqual([p.runId, p.groups, p.sensitive], [j.id, [i < 3 ? ['light', 'mid', 'heavy'][i] : i === 3 ? 'light' : 'mid'], i < 3]);
    assert.equal(p.expiresAt, j.startedAt + (i === 4 ? 27 : 40) * 60000);
    const mounts = [], { data } = g.mount(j, mounts, []);
    const v = JSON.parse(data).provider.vpsc;
    assert.deepEqual(v.options, { apiKey: '{env:VPSC_GATEWAY_AUTH}', baseURL: 'http://127.0.0.1:17695/v1' });
    assert.deepEqual(Object.keys(v.models), ['group/' + p.groups[0], 'p/m']);
    assert.ok(mounts.includes('/run/vpsc-gateway.sock'));
    const artifacts = [data, mounts.join(' '), fs.readFileSync(f.file('flow/jobs.json'), 'utf8'), j.log || ''];
    for (const { secret } of f.keys.values()) assert.ok(artifacts.every(s => !s.includes(secret)));
    await g.finish(j);
    assert.deepEqual(j.gateway, f.sum);
    assert.equal([...f.keys.values()].filter(k => k.revoked).length, i + 1);
  }
  assert.ok(beats.every(([, ok]) => ok));
  assert.equal(f.calls.filter(([, url]) => url === '/_vpsc/usage').length, all.length);
});

test('仅 OpenCode 对应档位选网关，敏感目录排除纯免费组，网关不可用走旧档位', async t => {
  const f = fixture(t), { g, job, picker, beats } = manager(t, f);
  f.config.groups.light = ['f/m']; delete f.config.groups.heavy;
  writeJson(f.file('gateway.json'), f.config);
  const pick = (cwd, level) => picker.pick({ executor: 'opencode', cwd, level });
  assert.equal((await pick('/repo', 'light')).model, 'vpsc/group/light');
  assert.equal((await pick('/repo/secret-repo', 'light')).model, 'paid/legacy');
  assert.equal((await pick('/repo/secret-repo', 'mid')).model, 'vpsc/group/mid');
  assert.equal((await pick('/repo', 'heavy')).model, 'paid/legacy', '没有付费重档：重活先用付费中档，免费只当备用（12-03 改）');
  for (const executor of ['codex', 'cursor', 'grok']) {
    const j = job('vpsc/group/mid', { executor });
    assert.ok(!usesGateway(j)); await g.start(j); assert.ok(!g.mount(j, [], []));
  }
  assert.equal(f.calls.length, 0);
  t.mock.method(global, 'fetch', async () => { throw Error('offline'); });
  const fallback = job('vpsc/group/mid', { cwd: '/repo/secret-repo' });
  await g.start(fallback);
  assert.equal(fallback.model, 'paid/legacy');
  assert.match(fallback.log, /网关不可用/);
  assert.ok(beats.some(([id, ok]) => id === 'gateway-key' && !ok));
  fs.unlinkSync(f.file('gateway.json'));
  assert.equal((await pick('/repo', 'light')).model, 'paid/legacy', '网关没了走旧档位：默认付费在前，免费只兜底（12-03）');
});

test('派网关单无需用登录凭证列模型，回退后只从旧模型选备用', async t => {
  const f = fixture(t), { g } = manager(t, f);
  let probes = 0;
  const picker = makePicker({ getCfg: () => ({}), gatewayRoutes: g.routes, models: async () => {
    probes++;
    return { list: [{ id: 'paid/one' }, { id: 'paid/two' }] };
  } });
  const j = { executor: 'opencode', cwd: '/repo', level: 'mid' };
  for (const model of ['vpsc/p/m', 'auto']) {
    const pick = await picker.pick({ ...j, model });
    assert.equal(pick.model, model === 'auto' ? 'vpsc/group/mid' : model);
  }
  assert.equal(probes, 0);
  const alt = await picker.fallback({ ...j, model: 'paid/one' }, 'model not found');
  assert.equal(alt.model, 'paid/two');
  assert.equal(probes, 1);
});

test('混合组仅剩 Anthropic 可用时回退，敏感目录无付费备用时保护目录', async t => {
  const f = fixture(t), original = global.fetch;
  t.mock.method(global, 'fetch', (url, opts) => url.endsWith('/v1/models')
    ? Response.json({ data: [{ id: 'group/light' }, { id: 'anthropic/m' }] }) : original(url, opts));
  const { g, job } = manager(t, f);
  const j = job('vpsc/group/light', { cwd: '/repo/secret-repo' });
  await g.start(j);
  assert.equal(j.model, 'paid/legacy');
  assert.ok([...f.keys.values()].every(k => k.revoked));
  const freeOnly = makePicker({ getCfg: () => ({ autoModel: { sensitive: ['secret-repo'] } }), models: async () => ({ list: [{ id: 'freellm/auto' }] }) });
  const limited = manager(t, f, { picker: () => freeOnly });
  await assert.rejects(limited.g.start(limited.job('vpsc/group/light', { cwd: j.cwd })), /没有可用的付费备用/);
  assert.ok([...f.keys.values()].every(k => k.revoked));
});

test('网关窄通道只转发本单模型路径，覆盖认证，只连接固定 7695', async t => {
  const f = fixture(t), { g, job, proxies } = manager(t, f);
  const j = job('vpsc/group/light'); await g.start(j);
  const [{ secret }] = f.keys.values();
  const seen = [];
  const upstream = http.createServer((req, res) => {
    assert.ok(req.headers.authorization === 'Bearer ' + secret);
    assert.equal(req.headers['user-agent'], 'OpenCode/test');
    assert.ok(!req.headers['x-vpsc-token'] && !req.headers['x-api-key']);
    seen.push(req.url); res.end('ok');
  });
  const request = http.request;
  t.mock.method(http, 'request', (opts, cb) => {
    assert.equal(opts.hostname, '127.0.0.1'); assert.equal(opts.port, 7695);
    return request({ ...opts, agent: undefined, createConnection: () => wire.connect(upstream) }, cb);
  });
  const proxy = [...proxies.values()][0];
  async function send(method, url, port = 17695, alias = 'socket-' + j.gatewayLease) {
    const c = wire.connect(proxy.server), chunks = [];
    c.on('data', chunk => chunks.push(chunk));
    const done = once(c, 'end');
    c.write(method + ' ' + url + ' HTTP/1.1\r\nHost: 127.0.0.1:' + port + '\r\nAuthorization: Bearer ' + alias + '\r\nConnection: close\r\nUser-Agent: OpenCode/test\r\nx-vpsc-token: invalid\r\n\r\n');
    await done; return Buffer.concat(chunks).toString().split('\r\n')[0];
  }
  assert.match(await send('GET', '/v1/models'), /200/);
  assert.match(await send('POST', '/v1/chat/completions'), /200/);
  for (const path of ['/_vpsc/keys', '/v1/../_vpsc/keys', '/v1/x/%2e%2e/models', '/v1/..%2f_vpsc/keys']) {
    assert.match(await send('GET', path), /403/);
  }
  assert.match(await send('GET', '/v1/models', 7696), /403/);
  assert.match(await send('CONNECT', '127.0.0.1:7695'), /403/);
  assert.match(await send('GET', '/v1/models', 17695, 'another-job'), /401/);
  assert.deepEqual(seen, ['/v1/models', '/v1/chat/completions']);
  await g.finish(j);
});

test('取消、孤儿、签发响应丢失和待吊销终态经真实 flow 入口恢复', async t => {
  const f = fixture(t);
  const old = ['running', 'done', 'awaiting', 'applied', 'failed', 'conflict', 'cancelled', 'rejected'].map((status, i) => {
    const id = randomUUID(), keyId = randomUUID();
    f.keys.set(keyId, { runId: id, secret: randomUUID() });
    return { id, executor: 'opencode', status, model: 'vpsc/group/mid', cwd: f.home, gatewayLease: i ? keyId : 'issuing', log: '' };
  });
  writeJson(f.file('flow/jobs.json'), old);
  const api = flow({ HOME: f.home, CONF_DIR: f.dir }, { noTimers: true });
  await api._t.recoverInterrupted();
  assert.ok([...f.keys.values()].every(k => k.revoked));
  assert.ok(api._t.jobs().every(j => !j.gatewayLease && j.gateway?.tokens === 44));
  const j = { ...old[0], id: randomUUID(), gatewayLease: randomUUID(), status: 'running' };
  f.keys.set(j.gatewayLease, { runId: j.id, secret: randomUUID() });
  api._t.jobs().push(j);
  const [code, brief] = await api.handle('/flow/action', 'POST', new URLSearchParams(), () => ({ id: j.id, action: 'cancel' }), 'console');
  assert.equal(code, 200); assert.equal(brief.status, 'cancelled');
  assert.deepEqual(brief.gateway, f.sum);
  const saved = fs.readFileSync(f.file('flow/jobs.json'), 'utf8') + fs.readFileSync(f.file('flow/beats.json'), 'utf8');
  for (const k of f.keys.values()) { assert.ok(k.revoked); assert.ok(!saved.includes(k.secret)); }
});

test('孤儿单恢复时 key 已被清理，仍按 runId 结算', async t => {
  const f = fixture(t), methods = [];
  const { g, job } = manager(t, f, { call: async (method, route) => {
    methods.push([method, route.split('?')[0]]);
    if (method === 'DELETE') throw Object.assign(Error(), { status: 404 });
    if (route === '/_vpsc/keys') return [];
    if (route.startsWith('/_vpsc/trace?runId=')) return require('../gateway-trace.js').timeline([], '');
    assert.ok(route.startsWith('/_vpsc/usage?runId='));
    return f.sum;
  } });
  const missing = randomUUID();
  for (const lease of [missing, 'issuing']) {
    const j = job('vpsc/group/mid', { gatewayLease: lease });
    await g.finish(j);
    assert.deepEqual(j.gateway, f.sum);
    assert.ok(!j.gatewayLease);
  }
  assert.deepEqual(methods, [['DELETE','/_vpsc/keys/' + missing], ['GET','/_vpsc/usage'], ['GET','/_vpsc/trace'],
    ['GET','/_vpsc/keys'], ['GET','/_vpsc/usage'], ['GET','/_vpsc/trace']]);
});

test('签发、吊销分别出心跳；吊销暂时失败下次补办，无须再签', async t => {
  const f = fixture(t), call = global.fetch, { g, job, beats } = manager(t, f);
  const j = job('vpsc/group/light'); await g.start(j);
  let down = true;
  t.mock.method(global, 'fetch', (...args) => {
    if (down) return Promise.reject(Error());
    return call(...args);
  });
  await g.finish(j);
  assert.ok(j.gatewayLease);
  down = false;
  await g.finish(j);
  assert.ok(!j.gatewayLease);
  assert.deepEqual(beats.map(([id, ok]) => [id, ok]), [['gateway-key', true], ['gateway-revoke', false], ['gateway-revoke', true]]);
  const warnings = judge({ 'gateway-key': { ok: true }, 'gateway-revoke': { ok: false } }, { now: 1, startedAt: 1 });
  assert.ok(warnings.some(x => x.id === 'gateway-revoke'));
});

test('管理口签发 5xx 可回退，401/403/429 与已签 key 的预算/吊销决定不能绕过', async t => {
  const f = fixture(t), request = global.fetch, { g, job, beats } = manager(t, f);
  let blocked = 'POST', status = 503;
  t.mock.method(global, 'fetch', (url, opts) => (opts.method === blocked || url.endsWith(blocked))
    ? new Response(null, { status }) : request(url, opts));
  const first = job('vpsc/group/mid');
  await g.start(first);
  assert.ok(!usesGateway(first));
  assert.match(first.log, /网关不可用/);
  for (status of [403, 401, 429]) {
    const denied = job('vpsc/group/mid');
    await assert.rejects(g.start(denied), new RegExp(String(status)));
    assert.ok(usesGateway(denied), `签发 ${status} 不应回退直连`);
    assert.ok(!denied.gatewayLease);
  }
  blocked = '/v1/models';
  for (status of [429, 401]) {
    const j = job('vpsc/group/mid');
    await assert.rejects(g.start(j), status === 429 ? /预算/ : /未授权/);
    assert.ok(usesGateway(j) && !j.gatewayLease);
    assert.ok([...f.keys.values()].every(k => k.revoked));
  }
  assert.deepEqual(beats.filter(([id]) => id === 'gateway-key').map(([, ok]) => ok), [false, false, false, false, true, true]);
});

test('L1-04 网关签发网络错误 ECONNRESET 照旧回退，403 不回退并带 403 原因', async t => {
  const f = fixture(t), { g, job } = manager(t, f);
  t.mock.method(global, 'fetch', () => Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } })));
  const netJob = job('vpsc/group/mid');
  await g.start(netJob);
  assert.ok(!usesGateway(netJob));
  assert.match(netJob.log, /网关不可用/);

  t.mock.method(global, 'fetch', () => Promise.resolve(new Response(null, { status: 403 })));
  const denied = job('vpsc/group/mid');
  await assert.rejects(g.start(denied), /403/);
  assert.ok(usesGateway(denied));
});

// writeText 是「写临时文件再改名」，失败只回 false。Windows 上目标正被打开（模块启动时的异步清理读、杀毒扫描）时改名会 EPERM，
// 新内容没写进去、周报读到旧行（12-03 部署自检偶发 expected 6 actual 5）。重写用量文件要确认真写成了
async function rewrite(file, text) {
  for (let i = 0; i < 50; i++) { if (writeText(file, text)) return; await delay(20); }
  assert.fail('写不进 ' + file);
}

test('周报按请求所在周及供应商并入金额，不重复估算工作流单', async t => {
  const f = fixture(t), now = Date.parse('2026-11-30T02:00:00Z');
  t.mock.method(Date, 'now', () => now);
  const rows = ['p', 'p', 'q'].map((provider, i) => ({ provider, runId: 'job', model: provider + '-chat', input: 12 - i, cacheRead: i, output: 2, amount: i + 1, t: now - (i ? 0 : 864e5) }));
  writeText(f.file('gateway-usage.jsonl'), rows.map(x => JSON.stringify(x)).join('\n') + '\n');
  const job = { t: now, kind: 'job', id: 'job', executor: 'opencode', model: 'vpsc/group/light', tok: { in: 1e6 } };
  writeText(f.file('flow/usage.jsonl'), JSON.stringify(job) + '\n');
  writeJson(f.file('flow/subs.json'), { prices: { 'vpsc/group/light': [42, 42], 'paid/legacy': [2, 4] } });
  const api = require('../flow-usage.js')({ CONF_DIR: f.dir });
  const { weeks: [current, prev], months: [mon], monthText } = await api.summary(2);
  // 网关实付是人民币：记在 cny，不加进美元（第 12 条）；只有人民币时只写 ¥
  assert.deepEqual([current.total.n, current.total.cost, current.total.cny, current.spend.usd, current.spend.cny, prev.spend.usd, prev.spend.cny], [1, 0, 5, 0, 5, 0, 1]);
  assert.match(current.text, /估算花费 ¥5\.00[。（]/); assert.doesNotMatch(current.text, /估算花费 \$/);
  // 月账同口径：网关单不再按 vpsc 价目估 $42，并入当月网关实付 ¥6；每单、模型行也按人民币写
  assert.deepEqual([mon.total.usd, mon.total.cny, mon.perJobUsd, mon.perJobCny, mon.rows[0].usd, mon.rows[0].cny], [0, 6, 0, 6, null, 6]);
  assert.match(monthText, /估算花费 ¥6\.00/); assert.match(monthText, /每单估算 ¥6\.00/); assert.match(monthText, /vpsc\/group\/light：1 单 .* · ¥6\.00/);
  assert.equal(current.gateway.providers.q.tokens, 14);
  assert.equal(current.gateway.channel, 'gateway');
  assert.equal(current.gateway.cacheHitRate, 3 / 24);
  assert.equal(current.gateway.byModel['q-chat'].cacheHitRate, 2 / 12);
  assert.equal(current.gateway.byModel['p-chat'].cacheHitRate, 1 / 12);
  assert.equal(prev.gateway.byModel['p-chat'].cacheHitRate, 0);
  assert.match(current.text, /q 1 次/); assert.match(prev.text, /网关 1 次/);
  await rewrite(f.file('flow/usage.jsonl'), JSON.stringify({ ...job, model: 'paid/legacy', legacyTok: { in: 500000 } }) + '\n');
  const both = (await api.summary(1)).weeks[0];
  assert.deepEqual([both.spend.usd, both.spend.cny], [1, 5]);
  assert.match(both.text, /估算花费 \$1\.00 \+ ¥5\.00/, '两种都有：分开写，不相加成 $6');
  const segs = [ ['vpsc/group/light', 'start', 5e5], ['paid/legacy', 'unavailable', 2e5], ['opencode/mini-free', 'pay', 3e5] ]
    .map(([model, why, input]) => ({ model, why, round: 1, tok: { in: input, out: 0, cache: 0 } }));
  await rewrite(f.file('flow/usage.jsonl'), JSON.stringify({ ...job, model: segs.at(-1).model, segs, legacyTok: { in: 5e5 } }) + '\n');
  const seg = (await api.summary(1)).weeks[0].spend;
  assert.deepEqual([Math.round(seg.usd * 1e6) / 1e6, seg.cny], [0.4, 5]);
});

test('真沙箱 OpenCode 经 17695 列模型，直连 7695 不通，成功和失败都吊销', { skip: noSandbox() }, async t => {
  const f = fixture(t);
  const upstream = http.createServer((req, res) => {
    const authorized = [...f.keys.values()].some(k => !k.revoked && req.headers.authorization === 'Bearer ' + k.secret);
    res.writeHead(authorized && req.url === '/v1/models' ? 200 : 403);
    res.end('models-ok');
  });
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
  t.after(() => new Promise(done => upstream.close(done)));
  // 测试只使用随机宿主端口，不占用或访问 VPS 上的真实网关。
  const request = http.request;
  t.mock.method(http, 'request', (opts, cb) => {
    assert.equal(opts.port, 7695);
    return request({ ...opts, port: upstream.address().port }, cb);
  });
  const repo = path.join(f.home, 'repo'), bin = path.join(f.home, '.opencode/bin/opencode');
  fs.mkdirSync(repo); fs.mkdirSync(path.dirname(bin), { recursive: true });
  gitRepo(repo, {}, { message: null });
  fs.writeFileSync(bin, `#!/bin/sh
set -eu
if test "$1" = models; then echo paid/legacy; exit 0; fi
test -S /run/vpsc-gateway.sock
base=$(/run/vpsc-node -p 'JSON.parse(require("fs").readFileSync(process.argv[1])).provider.vpsc.options.baseURL' "$HOME/.config/opencode/opencode.jsonc")
test "$(curl -fsS --max-time 2 -H "Authorization: Bearer $VPSC_GATEWAY_AUTH" "$base/models")" = models-ok
for port in 7695 ${upstream.address().port}; do
  if curl -s --max-time 2 "http://127.0.0.1:$port/v1/models" >/dev/null; then exit 1; fi
done
if test -e write-probe; then
  env > diagnostics
  cat "$HOME/.config/opencode/opencode.jsonc" >> diagnostics
else
  test ! -e fail
fi
echo models-ok
`, { mode: 0o700 });
  const api = flow({ HOME: f.home, CONF_DIR: f.dir }, { noTimers: true });
  const waitForJob = waitForRecordedJob(t, api);
  for (const expected of ['done', 'failed', 'awaiting']) {
    if (expected === 'failed') writeText(path.join(repo, 'fail'), '1');
    const write = expected === 'awaiting';
    if (write) writeText(path.join(repo, 'write-probe'), '1');
    const [rc, result] = await api.handle('/flow/jobs', 'POST', new URLSearchParams(),
      () => ({ executor: 'opencode', cwd: repo, prompt: 'probe', model: 'vpsc/group/light', mode: write ? 'write' : 'read',
        needs_approval: true, pre_review: false, batch: false }), 'console');
    assert.equal(rc, 200, result.error);
    const j = await waitForJob(result.id);
    assert.equal(j.status, expected, j.error);
    assert.deepEqual(j.gateway, f.sum);
    if (expected === 'done') assert.match(j.answer, /models-ok/);
    const patch = write ? fs.readFileSync(f.file('flow/' + j.id + '.patch'), 'utf8') : '';
    if (write) assert.ok(patch.includes('diagnostics'));
    for (const k of f.keys.values()) {
      assert.ok(k.revoked);
      assert.ok(!fs.readFileSync(f.file('flow/jobs.json'), 'utf8').includes(k.secret));
      assert.ok(!patch.includes(k.secret));
    }
  }
});

test('未配置网关的派单经原执行入口完成，进展说明回退', { skip: process.platform !== 'linux' }, async t => {
  const f = fixture(t), repo = path.join(f.home, 'repo'), bin = path.join(f.home, '.opencode/bin/opencode');
  fs.unlinkSync(f.file('gateway.json'));
  fs.mkdirSync(repo); fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, `#!/bin/sh
set -eu
if test "$1" = models; then echo paid/legacy; exit 0; fi
test ! -S /run/vpsc-gateway.sock
for arg do if test "$arg" = paid/legacy; then echo legacy-ok; exit 0; fi; done
exit 1
`, { mode: 0o700 });
  const api = flow({ HOME: f.home, CONF_DIR: f.dir }, { noTimers: true, offlineExecutors: true });
  const q = new URLSearchParams(), [, status] = await api.handle('/flow/status', 'GET', q, null, 'console');
  if (!status.isolation.ok) return t.skip(status.isolation.reason);
  const waitForJob = waitForRecordedJob(t, api);
  const [rc, result] = await api.handle('/flow/jobs', 'POST', q,
    () => ({ executor: 'opencode', cwd: repo, prompt: 'probe', model: 'vpsc/group/mid', mode: 'read' }), 'console');
  assert.equal(rc, 200, result.error);
  const j = await waitForJob(result.id);
  assert.deepEqual([j.status, j.model, j.answer], ['done', 'paid/legacy', 'legacy-ok']);
  assert.match(j.log, /网关不可用/);
  assert.equal(f.calls.length, 0);
});

test('运行中断网才回退，预算拒绝不会绕开；签发中取消仍回收刚签的 key', async t => {
  const f = fixture(t), original = global.fetch, { g, job } = manager(t, f);
  let status = 200, hold, issued;
  const pending = new Promise(resolve => { issued = resolve; });
  t.mock.method(global, 'fetch', async (url, opts) => {
    const result = await original(url, opts);
    if (opts.method === 'POST' && hold) { issued(); await hold; }
    return url.endsWith('/v1/models') && status !== 200 ? new Response(null, { status }) : result;
  });
  const j = job('vpsc/group/mid', { cwd: '/repo/secret-repo' });
  require('../node-output.js').cutSegment(j, 'start');
  await g.start(j);
  status = 429;
  assert.equal(await g.retryUnavailable(j), false);
  status = 503;
  j.tok = { in: 36, cached: 10 };
  assert.equal(await g.retryUnavailable(j), true);
  assert.equal(j.model, 'paid/legacy');
  assert.deepEqual(j.segs.map(s => [s.model, s.why, s.tok.in]), [['vpsc/group/mid', 'start', 36], ['paid/legacy', 'unavailable', 0]]);
  j.tok.in += 18; j.tok.out = 2;
  assert.deepEqual(g.usageFields(j), { legacyTok: { in: 18, out: 2, cached: 0 } });
  assert.ok([...f.keys.values()].every(k => k.revoked));
  let resume;
  hold = new Promise(resolve => { resume = resolve; });
  const cancelled = job('vpsc/group/heavy');
  const starting = g.start(cancelled);
  await pending;
  const concurrent = g.start(cancelled);
  cancelled.cancelled = true;
  const finished = g.finish(cancelled);
  resume(); await Promise.all([starting, concurrent, finished]);
  assert.equal(f.policies.filter(p => p.runId === cancelled.id).length, 1);
  assert.ok(!cancelled.gatewayLease && !g.mount(cancelled, [], []));
  assert.ok([...f.keys.values()].every(k => k.revoked));
});

test('3a 工作流按档签金额、长单标识，结单只存白名单字段', async t => {
  const f = fixture(t), { g, job, cfg } = manager(t, f);
  cfg.gatewayAmount = { mid: 2 };
  const j = job('vpsc/group/mid', { pick: { level: 'heavy' } });
  await g.start(j);
  const custom = job('vpsc/group/mid', { budget: { amount: 0.5 }, pick: { level: 'light' } });
  await g.start(custom);
  assert.deepEqual(f.policies.map(p => [p.amountBudget, p.long]), [[2,true],[0.5,false]]);
  f.sum.switches = 2; f.sum.providers = { p: { requests: 2, points: 8, amount: 0.2, detail: f.admin } };
  await g.finish(j);
  assert.deepEqual(j.gateway.providers, { p: { requests: 2, points: 8, amount: 0.2 } });
  assert.equal(j.gateway.switches, 2);
  assert.ok(!fs.readFileSync(f.file('flow/jobs.json'), 'utf8').includes(f.admin));
});

test('3a 派单 budget_amount 进入运行预算', t => {
  const f = fixture(t), api = flow({ HOME: f.home, CONF_DIR: f.dir }, { noTimers: true });
  assert.deepEqual(api._t.budgetOf({ budget_amount: 0.25 }), { amount: 0.25 });
  assert.equal(api._t.budgetOf({ budget_amount: 0 }), undefined); // 0 当没填，免得一开跑就到线
});

test('节点 TCP 转发绑定回环随机口，仅本单别名可访问，收尾关口', async t => {
  const f = fixture(t);
  const { g, job, proxies } = manager(t, f, { loopback: true, openProxy(...args) {
    const proxy = flow.freeProxy(...args);
    proxy.listen = async opts => {
      assert.deepEqual(opts, { host: '127.0.0.1', port: 0 });
      proxy.server.address = () => ({ port: 34567 });
      proxies.set('win', proxy);
    };
    return proxy;
  } });
  const j = job('vpsc/group/mid');
  await g.start(j);
  const link = g.connection(j);
  const cfg = JSON.parse(link.config);
  assert.equal(cfg.provider.vpsc.options.baseURL, 'http://127.0.0.1:34567/v1');
  const secret = [...f.keys.values()][0].secret;
  assert.ok(!JSON.stringify(link).includes(secret));
  const proxy = proxies.get('win');
  let closed = false;
  t.mock.method(proxy, 'close', async () => { closed = true; });
  const send = async (url, alias) => {
    const c = wire.connect(proxy.server), chunks = [];
    c.on('data', chunk => chunks.push(chunk));
    const done = once(c, 'end');
    c.write('GET ' + url + ' HTTP/1.1\r\nHost: 127.0.0.1:34567\r\nAuthorization: Bearer ' + alias + '\r\nConnection: close\r\n\r\n');
    await done; return Buffer.concat(chunks).toString().split('\r\n')[0];
  };
  assert.match(await send('/v1/models', 'other'), /401/);
  assert.match(await send('/_vpsc/keys', link.alias), /403/);
  await g.finish(j); assert.ok(closed); assert.equal(g.connection(j), undefined);
});

test('VPS 网关也经控制面上下行合账，未配共享套餐时不访问管理口', async t => {
  const f = fixture(t), { g } = manager(t, f);
  const sync = { exchange(name, report, authority) {
    assert.equal(name, 'vps'); assert.equal(authority, true); assert.deepEqual(report, [1]); return { accounts: [] };
  } };
  const methods = [];
  t.mock.method(global, 'fetch', (url, opts) => {
    assert.equal(url, 'http://127.0.0.1:7695/_vpsc/sync');
    methods.push(opts.method); return Response.json(opts.method === 'GET' ? [1] : { ok: true });
  });
  await g.syncVps(sync); assert.deepEqual(methods, []);
  f.config.providers[0].plan = { account: 'one' }; writeJson(f.file('gateway.json'), f.config);
  await g.syncVps(sync); assert.deepEqual(methods, ['GET','POST']);
});

test('每单回环监听可用别名访问模型，结束后原端口拒接', async t => {
  const f = fixture(t), mgr = manager(t, f, { loopback: true, openProxy: flow.freeProxy });
  const { connect } = wire;
  const probe = http.createServer();
  let virtual = false, proxy, closed = false;
  try {
    probe.listen(0, '127.0.0.1'); await once(probe, 'listening'); await new Promise(r => probe.close(r));
  } catch (e) {
    if (!['EPERM','EACCES'].includes(e.code)) throw e;
    virtual = true;
    t.mock.method(http.Server.prototype, 'listen', function(options, ready) {
      assert.deepEqual(options, { host: '127.0.0.1', port: 0 });
      proxy = this; this.address = () => ({ address: options.host, port: 32123 }); ready();
    });
    t.mock.method(http.Server.prototype, 'close', function(done) { closed = true; done(); });
  }
  const original = http.request;
  const upstream = http.createServer((req,res) => {
    assert.ok(req.headers.authorization === 'Bearer ' + [...f.keys.values()][0].secret);
    assert.ok(!req.headers['x-vpsc-token']); res.end('models');
  });
  t.mock.method(http, 'request', (opts, cb) => {
    assert.equal(opts.port, 7695);
    return original({ ...opts, agent: undefined, createConnection: () => connect(upstream) }, cb);
  });
  const j = mgr.job('vpsc/group/mid'); await mgr.g.start(j);
  const link = mgr.g.connection(j);
  const url = new URL(JSON.parse(link.config).provider.vpsc.options.baseURL);
  function get(path, alias) {
    if (virtual && closed) return Promise.reject(Error('closed'));
    return new Promise((resolve,reject) => {
      const req = original({ host: '127.0.0.1', port: url.port, path, headers: { authorization: 'Bearer ' + alias },
        ...(virtual && { createConnection: () => connect(proxy) }) }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
      req.on('error', reject); req.end();
    });
  }
  assert.equal(await get('/v1/models', link.alias), 200);
  assert.equal(await get('/v1/models', 'wrong'), 401);
  assert.equal(await get('/_vpsc/keys', link.alias), 403);
  await mgr.g.finish(j); await assert.rejects(get('/v1/models', link.alias));
});
