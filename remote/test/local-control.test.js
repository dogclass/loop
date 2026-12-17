'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const platform = require('../platform/index.js');
const { connect } = require('./fixtures/http-wire.js');

function temp(t) {
  // 取真实路径：Windows 临时目录常是 8.3 短名（RUNNER~1），红线读取会把它当成经链接访问。
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-local-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
test('私有文件独占发布，普通文件可开，链接和目录联接拒绝', t => {
  const dir = temp(t), file = path.join(dir, '配置');
  platform.privateWrite(file, '本人', { exclusive: true });
  assert.throws(() => platform.privateWrite(file, '覆盖', { exclusive: true }), { code: 'EEXIST' });
  assert.equal(platform.privateRead(file), '本人');
  const fd = platform.openNoFollow(file, fs.constants.O_RDONLY);
  try { assert.equal(fs.readFileSync(fd, 'utf8'), '本人'); } finally { fs.closeSync(fd); }
  const link = path.join(dir, '链接');
  fs.symlinkSync(process.platform === 'win32' ? dir : file, link, process.platform === 'win32' ? 'junction' : 'file');
  assert.throws(() => platform.openNoFollow(link, fs.constants.O_RDONLY));
});
test('改名遇到占用只在 Windows 退避，最终失败保留原件', t => {
  const dir = temp(t), src = path.join(dir, '新'), dest = path.join(dir, '旧');
  for (const impl of ['win32', 'linux']) {
    const replace = require('../platform/' + impl + '.js').rename;
    fs.writeFileSync(src, '新'); fs.writeFileSync(dest, '旧');
    const busy = Object.assign(Error('占用'), { code: 'EPERM' });
    let calls = 0;
    const retry = (...args) => { if (++calls < 3) throw busy; fs.renameSync(...args); };
    if (impl === 'linux') { assert.throws(() => replace(src, dest, retry), busy); assert.equal(calls, 1); }
    else { replace(src, dest, retry); assert.equal(calls, 3); assert.equal(fs.readFileSync(dest, 'utf8'), '新'); }
    const old = fs.readFileSync(dest); calls = 0;
    assert.throws(() => replace(src, dest, () => { calls++; throw busy; }), busy);
    assert.ok(calls <= 6); assert.deepEqual(fs.readFileSync(dest), old);
  }
});

function request(server, route, headers = {}, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ createConnection: () => connect(server), path: route, method: body ? 'POST' : 'GET', headers }, res => {
      let data = ''; res.setEncoding('utf8'); res.on('data', s => { data += s; });
      res.on('end', () => resolve([res.statusCode, JSON.parse(data)])); res.on('error', reject);
    });
    req.on('error', reject); req.end(body && JSON.stringify(body));
  });
}
function loadScript(file, mocks, globals) {
  const real = require('node:module').createRequire(file);
  require('node:vm').runInNewContext(fs.readFileSync(file, 'utf8'), {
    require: id => Object.hasOwn(mocks, id) ? mocks[id] : real(id), __dirname: path.dirname(file),
    console, URL, Buffer, setTimeout, clearTimeout, setInterval, process, ...globals,
  }, { filename: file });
}

test('本机控制面在空目录自举，重启保留原件，运维路由不调用外部命令', async t => {
  const dir = temp(t), env = { ...process.env, VPSC_CONF_DIR: dir, VPSC_LOCAL_CONTROL: '1', VPSC_AGENT_PORT: '19001' };
  let server, commands = 0;
  function start() {
    const external = () => { commands++; throw Error('不应启动外部命令'); };
    loadScript(require.resolve('../agent.js'), {
      os: { ...os, homedir: () => dir }, child_process: { execFile: external, spawn: external },
      './gate.js': { loadKey: external },
      http: { ...http, createServer(fn) { server = http.createServer(fn); server.listen = (port, host) => {
        assert.equal(port, 19001); assert.equal(host, '127.0.0.1'); return server;
      }; return server; } },
    }, { process: { env, pid: 1234 } });
  }
  const files = ['token', 'flow-mcp.token', 'local.json'].map(name => path.join(dir, name));
  start();
  const contents = files.map(file => platform.privateRead(file)), stats = files.map(f => fs.statSync(f).mtimeMs);
  assert.match(contents[0], /^[a-f0-9]{48}$/); assert.match(contents[1], /^[a-f0-9]{64}$/);
  assert.equal(JSON.parse(contents[2]).token, contents[0]); start();
  assert.deepEqual(files.map(f => fs.statSync(f).mtimeMs), stats);
  const headers = { 'x-vpsc-token': contents[0] };
  for (const route of ['/sys','/diag','/tmux','/clip/image','/audio','/workbench','/desktop','/overview','/flow/backup','/browser-ticket','/listening']) {
    const [code, body] = await request(server, route, headers);
    assert.equal(code, 501, route); assert.match(body.error, /^本机版不提供：.+/);
  }
  const [pingStatus, ping] = await request(server, '/ping', headers);
  assert.equal(pingStatus, 200);
  assert.equal(ping.pid, 1234);
  assert.equal(ping.build, require('crypto').createHash('sha256').update(fs.readFileSync(require.resolve('../agent.js'), 'utf8').replace(/\r\n/g, '\n')).digest('hex'));
  assert.ok(ping.t > 0);
  assert.equal((await request(server, '/flow/nodes', headers, { action: 'add', name: 'other' }))[0], 403);
  // 模拟只丢失单独的 token，窗口里已发布的令牌和 MCP 令牌仍然有效。
  fs.unlinkSync(files[0]); start();
  assert.equal(platform.privateRead(files[0]), contents[0]);
  assert.deepEqual(files.slice(1).map(f => fs.statSync(f).mtimeMs), stats.slice(1));
  assert.equal((await request(server, '/ping', headers))[0], 200);
  assert.equal(commands, 0);
});
test('只派节点：默认节点尚未登记时排队，上线后领单、交付、重做，拒绝控制面执行', async t => {
  const dir = temp(t), conf = path.join(dir, '配置');
  fs.mkdirSync(path.join(conf, 'flow'), { recursive: true });
  fs.writeFileSync(path.join(conf, 'flow/config.json'), JSON.stringify({ localExec: false, defaultNode: 'worker' }));
  const f = require('../flow.js')({ HOME: dir, CONF_DIR: conf }, { noTimers: true });
  const q = new URLSearchParams(), call = (route, body) => f.handle('/flow/' + route, body ? 'POST' : 'GET', q, () => body, 'console');
  const spec = { executor: 'codex', project: 'demo', prompt: '读说明', model: 'fixture' };
  assert.deepEqual((await call('nodes'))[1].list, []);
  assert.match((await call('jobs', { ...spec, node: 'vps' }))[1].error, /本机版不在控制面上直接执行，请派给节点/);
  const [code, j] = await call('jobs', spec); assert.equal(code, 200, j.error);
  assert.equal(j.node, 'worker'); assert.equal(j.status, 'queued');
  await f.nodes.register({ action: 'add', name: 'worker' });
  const post = (route, body) => f.nodes.handle('worker', '/node/' + route, { v: 1, ...body });
  await post('hello', { node: 'worker', platform: 'linux', version: 'fixture', concurrency: 1, sandboxed: 'bwrap', requiresApproval: false,
    projects: [{ id: 'demo', label: '示例', path: dir }], executors: [{ id: 'codex' }] });
  const [assigned] = (await post('poll', { running: [] })).jobs;
  assert.equal(assigned.id, j.id);
  await post('result', { id: j.id, attempt: assigned.attempt, status: 'ok', rounds: 1, answer: '完成', verifies: [], files: [] });
  assert.equal(f._t.jobs()[0].status, 'done');
  const [, redo] = await call('action', { id: j.id, action: 'retry' }); assert.equal(redo.node, 'worker', redo.error);
  f._t.saveNow();
});

test('守卫覆盖平台调用和按平台跳过测试，旧账通过', t => {
  const guard = require('../../tools/guard.js');
  assert.equal(guard.main([]), 0);
  for (const [rule, file, line] of [
    ['platform-code','remote/extra.js','const uid = process.' + 'getuid();'],
    ['platform-skip','remote/test/extra.test.js', "test('甲', {sk" + "ip: process." + "platform !== 'linux'}, fn)"],
  ]) {
    const r = guard.LINE_RULES.find(r => r.id === rule);
    assert.ok(r && r.files(file) && r.test(line), rule);
  }
  // 12-10 防封守卫：每条一正一反
  for (const [rule, file, bad, good] of [
    ['local-anthropic-endpoint', 'local/extra.js', "fetch('https://api.anthropic" + ".com/api/oauth/usage')", "const url = 'https://claude.ai/';"],
    ['local-anthropic-endpoint', 'local/extra.js', "require('../remote/claude-" + "quota.js')(t)", "require('../remote/claude-session.js')"],
    ['claude-mcp-cli', 'remote/extra.js', "spawn(bin, ['mcp', 'ad" + "d', 'flow'])", "spawn(bin, ['mcp', 'list'])"],
    ['claude-mcp-cli', 'local/extra.js', "exec('claude mcp rem" + "ove flow')", "args.push('--strict-mcp-config', '--mcp-config', cfg)"],
    ['credential-write', 'remote/extra.js', "fs.writeFileSync(path.join(d, '.credentials" + ".json'), s)", "fs.readFileSync(path.join(d, '.credentials.json'))"],
    ['credential-write', 'local/extra.js', "fs.openSync(path.join(d, '.credentials" + ".json'), fs.constants.O_RDWR)", "platform.openNoFollow(path.join(p, '.credentials.json'), fs.constants.O_RDONLY)"],
    ['agent-claude-cli', 'remote/agent.js', "await run(claude" + "Bin(), ['--version'])", "await run('tmux', ['list-sessions'])"],
    ['agent-claude-cli', 'remote/agent.js', "spawn('cla" + "ude', ['auth', 'status'])", "const real = await fsp.realpath(path.join(HOME, '.local/bin/claude'));"],
    ['ssh-send-env', 'local/extra.js', "'-o', 'Send" + "Env=LANG'", "'-o', 'IdentitiesOnly=yes'"],
    // 2f B2：测试里硬等写死的时间；带截止的轮询、等待函数定义、用定时器排事件的假对象不算
    ['test-hard-wait', 'remote/test/extra.test.js', 'await de' + 'lay(50);', 'while (!ok() && Date.now() < end) await de' + 'lay(10);'],
    ['test-hard-wait', 'tools/test/extra.test.js', 'await new Promise(r => set' + 'Timeout(r, 200));', 'const delay = ms => new Promise(r => setTimeout(r, ms));'],
    ['test-hard-wait', 'remote/test/sub/extra.test.js', 'await new Promise((done) => set' + 'Timeout(done, 2 * 100));', "setTimeout(() => child.emit('exit', 0), 10);"],
    ['test-hard-wait', 'remote/test/extra.test.js', 'await sl' + 'eep(1000); assert.ok(x);', 'do { await de' + 'lay(10); j = await detail(); } while (!j.done)'],
  ]) {
    const r = guard.LINE_RULES.find(r => r.id === rule);
    assert.ok(r && r.files(file) && r.test(bad), rule + ' 应拦下：' + bad);
    assert.ok(!r.test(good), rule + ' 不该拦：' + good);
  }
  assert.ok(!guard.LINE_RULES.find(r => r.id === 'local-anthropic-endpoint').files('remote/agent.js'), 'VPS 侧查额度不受本机规则限制');
  assert.ok(!guard.LINE_RULES.find(r => r.id === 'agent-claude-cli').files('remote/code-driver.js'), '执行者驱动本来就要起 claude');
  assert.ok(!guard.LINE_RULES.find(r => r.id === 'test-hard-wait').files('remote/flow.js'), '硬等守卫只管测试');
});

test('桌面直连只起本机控制面，确认就绪后代理；连续退出三次后停下', async t => {
  const { EventEmitter } = require('node:events');
  const dir = temp(t), control = path.join(dir, 'control'), file = path.join(dir, 'config.json');
  fs.mkdirSync(control);
  fs.writeFileSync(file, JSON.stringify({ control: 'local', uiPort: 19100, local: { agent: 19101 } }));
  const token = '1'.repeat(48);
  platform.privateWrite(path.join(control, 'local.json'), JSON.stringify({ token }));
  const upstream = http.createServer((req, res) => {
    assert.equal(req.headers['x-vpsc-token'], token);
    res.end(JSON.stringify(req.url === '/flow/nodes' ? { list: ['本机'] } : { ok: true }));
  });
  let ui, started;
  const children = [], registered = [], timers = [], killed = [];
  let shutdown, stopped = false;
  const mockHttp = { ...http, createServer(fn) {
    ui = http.createServer(fn); ui.listen = (_port, _host, cb) => { started = cb(); }; return ui;
  }, request(opts, cb) {
    assert.equal(opts.host, '127.0.0.1'); assert.equal(opts.port, 19101);
    return http.request({ ...opts, agent: undefined, createConnection: () => connect(upstream) }, cb);
  } };
  const ed = { ...require('../../local/edition.js'), STATE_DIR: path.join(dir, '.state'), CONTROL_DIR: control, CONFIG_FILE: file };
  function launch() {
    loadScript(require.resolve('../../local/server.js'), {
      http: mockHttp, os: { ...os, homedir: () => dir }, './edition.js': ed,
      '../remote/platform/index.js': { ...platform, killTree: pid => killed.push(pid) },
      './node-console.js': { controller: () => ({ ensure() {}, stop() { stopped = true; }, bootstrap(...args) { registered.push(args); } }) },
      child_process: { spawn(exe, args, opts) {
        assert.equal(exe, process.execPath); assert.equal(path.basename(args[0]), 'agent.js');
        assert.equal(opts.env.VPSC_LOCAL_CONTROL, '1'); assert.equal(opts.env.VPSC_CONF_DIR, control);
        assert.equal(opts.env.VPSC_AGENT_PORT, '19101');
        const child = new EventEmitter(); child.pid = 100 + children.length; children.push(child); return child;
      } },
    }, { setInterval: () => ({ unref() {} }), setTimeout: (fn, ms) => {
      if (ms <= 10000) timers.push(fn); return { unref() {} };
    }, process: { ...process, argv: ['node','server.js','--no-open'], on(event, fn) { if (event === 'SIGTERM') shutdown = fn; } } });
  }
  launch(); await started;
  assert.equal(fs.existsSync(ed.STATE_DIR), false, '临时本机实例不该动 SSH 版的状态目录');
  const headers = { host: '127.0.0.1:19100', 'x-vpsc-caller': require('../../local/caller-auth.js').readToken(control) };
  assert.equal(children.length, 1); children[0].emit('message', { ready: true });
  assert.deepEqual(await request(ui, '/api/flow/nodes', headers), [200, { list: ['本机'] }]);
  assert.equal(registered.length, 1);
  const [, link] = await request(ui, '/api/flow/link', headers);
  assert.equal(link.local, true);
  await request(ui, '/api/agy-flow', headers, { on: true });
  const entry = JSON.parse(fs.readFileSync(path.join(dir, '.gemini/config/mcp_config.json'))).mcpServers.flow;
  assert.deepEqual([entry.command, entry.args], [process.execPath, [require.resolve('../flow-mcp.js')]]);
  assert.deepEqual(entry.env, { VPSC_CONF_DIR: control, VPSC_AGENT_PORT: '19101', VPSC_LOCAL_CONTROL: '1', VPSC_FLOW_VIA: 'agy' });
  for (const route of ['stream/start','sync/state','vpsnet','bridges','forwards','vps/tmux','desktop/password']) {
    const [code, data] = await request(ui, '/api/' + route, headers); assert.equal(code, 501, route);
    assert.match(data.error, /本机版不提供/);
  }
  for (let i = 0; i < 3; i++) {
    children[i].emit('close', 1);
    for (const fn of timers.splice(0)) fn();
  }
  assert.equal(children.length, 3);
  const [, state] = await request(ui, '/api/state', headers);
  assert.equal(state.tunnel.state, 'down'); assert.match(state.tunnel.err, /连续.*3/);
  launch(); await started;
  const current = children.at(-1); current.emit('message', { ready: true }); shutdown();
  assert.ok(stopped); assert.deepEqual(killed, [current.pid]);
  current.emit('close', 0); assert.equal(children.length, 4);
});

test('本机登记要求调用令牌，重启复用登记，默认没有项目且必须在窗口签名', t => {
  const dir = temp(t), control = path.join(dir, 'control');
  fs.mkdirSync(control);
  const caller = require('../../local/caller-auth.js').readToken(dir, true);
  const signer = require('../../local/window-sign.js').windowSigner(control);
  const controller = require('../../local/node-console.js').controller(control, () => 19101, null, { callerDir: dir });
  assert.throws(() => controller.bootstrap('假令牌', signer));
  controller.bootstrap(caller, signer);
  const read = name => platform.privateRead(path.join(control, name));
  const secret = read('node.token'); assert.match(secret, /^[a-f0-9]{64}$/);
  controller.bootstrap(caller, signer); assert.equal(read('nodes/local-pc.token'), secret);
  const config = JSON.parse(read('node.json')); assert.equal(config.name, 'local-pc');
  assert.equal(config.enabled, true); assert.equal(config.isolation, 'off'); assert.deepEqual(config.projects, []);
  assert.equal(JSON.parse(read('nodes/local-pc.owner')), signer.sign({}).key);
});

test('看板和账本写出私有数据，数据目录仅本人可写', async t => {
  const dir = path.join(temp(t), '数据'); platform.privateDir(dir);
  if (process.platform === 'win32') {
    const acl = require('node:child_process').execFileSync('icacls.exe', [dir], { encoding: 'utf8' });
    assert.ok(!acl.includes('(I)'));
  } else assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  const db = require('../board-store.js')({ dir: path.join(dir, 'board'), initial: () => 0, reduce: n => n + 1 });
  await db.append({ type: '计数', by: '本人' }); await db.snapshot(); await db.close();
  for (const file of ['snapshot.json','events.jsonl']) assert.ok(platform.privateRead(path.join(dir, 'board', file)));
  const ledger = require('../flow-ledger.js')({ DIR: dir, getCfg: () => ({}), beat() {} });
  ledger.rework({ id: 'j1', cwd: dir, mode: 'write' }, '重试', '意见');
  assert.equal(JSON.parse(platform.privateRead(path.join(dir, 'ledger.jsonl'))).kind, 'rework');
});

test('本机看板允许主目录以外已登记的项目，拒绝相邻目录；本机身份不能声明免签', async t => {
  const root = temp(t), dir = path.join(root, '配置'), cwd = path.join(root, '项目'), home = path.join(root, '用户');
  for (const d of [cwd, home, cwd + '-old']) fs.mkdirSync(d);
  const f = require('../flow.js')({ HOME: home, CONF_DIR: dir, localControl: true }, { noTimers: true });
  await f.nodes.register({ name: 'local-pc', action: 'add' });
  const hello = { v: 1, node: 'local-pc', concurrency: 1, version: 'test', platform: process.platform,
    requiresApproval: false, executors: [{ id: 'codex' }], projects: [{ id: 'demo', path: cwd, label: '示例' }] };
  await assert.rejects(f.nodes.handle('local-pc', '/node/hello', hello), /逐单/);
  await f.nodes.handle('local-pc', '/node/hello', { ...hello, requiresApproval: true });
  const call = (p, b) => f.handle(p, 'POST', new URLSearchParams(), () => b, 'console');
  const ticket = { ifVersion: 0, title: '核对目录', cwd, description: '说明', acceptance: '已核对' };
  const [code, data] = await call('/board/tickets', ticket); assert.equal(code, 200, data?.error);
  assert.equal((await call('/board/tickets', { ...ticket, cwd: cwd + '-old' }))[0], 400);
  const job = { executor: 'codex', prompt: '检查', cwd, mode: 'read' };
  const [, result] = await call('/flow/jobs', job); assert.equal(result.status, 'awaiting-start', result.error);
  await assert.rejects(f._t.create(job, { issueRepo: 'me/demo', issueNumber: 1 }), /外部来源/);
  assert.equal((await f.nodes.handle('local-pc', '/node/poll', { v: 1, running: [] })).jobs.length, 0);
  f._t.saveNow();
});

test('定时调度、闲时取活、流程和带补丁返工都经默认节点', async t => {
  const home = temp(t), dir = path.join(home, '配置'), project = path.join(home, '项目');
  fs.mkdirSync(project); fs.mkdirSync(path.join(dir, 'flow'), { recursive: true });
  const write = (name, value) => require('../jsonfile.js').writeJson(path.join(dir, name), value);
  const cfg = { localExec: false, defaultNode: 'worker', verify: { 'node:worker/demo': 'npm test' } };
  write('flow/config.json', cfg);
  const spec = { executor: 'codex', cwd: project, prompt: '查文档', model: 'fixture' };
  write('flow/schedules.json', [{ id: 's1', title: '到点', on: true, next: Date.now() - 1, when: { kind: 'every', mins: 20 }, job: spec }]);
  write('idle-sources.json', { repos: [{ repo: 'test/demo', cwd: project }], tokens: { test: 'fixture_token' } });
  const ai = { list: async () => ({ accounts: [{ slot: 'default', loggedIn: true }] }),
    quota: async () => ({ data: { five_hour: { percent: 5, resetsAt: Date.now() + 3600e3 } } }) };
  const f = require('../flow.js')({ HOME: home, CONF_DIR: dir, getAi: () => ai }, { noTimers: true,
    idleFetch: async () => ({ ok: true, json: async () => [{ state: 'open', labels: [{name:'可闲时做'}], number: 1, body: '验收' }] }) });
  const call = (p, b) => f.handle('/flow/' + p, 'POST', new URLSearchParams(), () => b, 'console');
  await f.nodes.register({ action: 'add', name: 'worker' });
  const node = (p, b) => f.nodes.handle('worker', '/node/' + p, { v: 1, ...b });
  await node('hello', { node: 'worker', platform: 'linux', version: 'test', concurrency: 1, requiresApproval: false, sandboxed: 'bwrap',
    projects: [{ id: 'demo', path: project, label: '示例' }], executors: [{id: 'codex'}] });
  const [, writeJob] = await call('jobs', { ...spec, mode: 'write', needs_approval: true, pre_review: false });
  const [claimed] = (await node('poll', { running: [] })).jobs; assert.equal(claimed.id, writeJob.id);
  await node('result', require('./helpers/fake-node.js').fixtureResult(claimed));
  const [, rework] = await call('action', { action: 'rework', id: writeJob.id, note: '补上说明' });
  assert.equal(rework.node, 'worker', rework.error);
  await f._t.tick();
  assert.ok(f._t.jobs().some(j => j.sched === 's1' && j.node === 'worker'));
  await f._t.idleAutoTick();
  const idle = f._t.jobs().find(j => j.issueNumber === 1); assert.ok(idle, f._t.beatMod.state()['idle-auto'].note);
  assert.equal(idle.node, 'worker'); assert.ok(idle.taint);
  const [code, run] = await call('runs', { action:'start', name:'节点流程', cwd: project, prompt:'分析', steps:[{ type:'job', job: spec }] });
  assert.equal(code, 200, run.error);
  const until = Date.now() + 10000;
  while (!f._t.jobs().some(j => j.pipe === run.id) && Date.now() < until) await new Promise(r => setTimeout(r, 25));
  assert.ok(f._t.jobs().some(j => j.pipe === run.id && j.node === 'worker'));
  assert.ok(f._t.jobs().every(j => j.node === 'worker' && j.project === 'demo'));
  f._t.saveNow();
});

test('首次上线按原目录匹配开放项目，不能猜项目编号，窗口签名绑定实际项目', async t => {
  const dir = temp(t), conf = path.join(dir, '配置'), cwd = path.join(dir, '仓库');
  fs.mkdirSync(cwd);
  const f = require('../flow.js')({ HOME: dir, CONF_DIR: conf, localControl: true }, { noTimers: true });
  t.after(() => f._t.saveNow());
  const signer = require('../../local/window-sign.js').windowSigner(conf);
  const caller = require('../../local/caller-auth.js').readToken(dir, true);
  require('../../local/node-console.js').controller(conf, () => 19101, null, { callerDir: dir }).bootstrap(caller, signer);
  const call = (route, b, q = {}) => f.handle(route, b ? 'POST' : 'GET', new URLSearchParams(q), () => b, 'console');
  const node = (route, b) => f.nodes.handle('local-pc', '/node/' + route, { v: 1, ...b });
  const [code, j] = await call('/flow/jobs', { executor: 'codex', cwd, prompt: '查说明', model: 'simple' });
  assert.equal(code, 200, j.error);
  assert.equal(j.status, 'queued');
  await node('hello', { node: 'local-pc', platform: process.platform, version: 'test', concurrency: 1, requiresApproval: true,
    executors: [{ id: 'codex' }], projects: [{ id: 'demo', label: '仓库', path: cwd }, { id: 'auxiliary', label: '其他', path: dir + '-other' }] });
  const [, detail] = await call('/flow/job', null, { id: j.id });
  assert.equal(detail.status, 'awaiting-start', detail.error);
  assert.equal(detail.start.project, 'demo');
  assert.deepEqual((await node('poll', { running: [] })).jobs, []);
  const b = { action: 'node-approve', id: j.id, specHash: require('../node-proto.js').specHash(detail.start) };
  assert.equal((await call('/flow/window-action', { ...b, windowProof: signer.sign(b) }))[0], 200);
  const [claimed] = (await node('poll', { running: [] })).jobs;
  assert.equal(claimed.id, j.id);
  await node('result', require('./helpers/fake-node.js').fixtureResult(claimed));
  assert.equal((await call('/flow/job', null, { id: j.id }))[1].status, 'done');
});

test('看板默认节点续做带上原补丁，建队员也不能选 VPS', async t => {
  const home = temp(t), cwd = path.join(home, '项目'), conf = path.join(home, '配置');
  fs.mkdirSync(cwd);
  const f = require('../flow.js')({ HOME: home, CONF_DIR: conf, localControl: true }, { noTimers: true });
  t.after(() => f._t.saveNow());
  const sign = require('./fixtures/window.js').testWindow(conf);
  const post = (p, b) => f.handle('/board/' + p, 'POST', new URLSearchParams(), () => b, 'console');
  await f.nodes.register(sign({ action: 'add', name: 'local-pc' }));
  await f.nodes.handle('local-pc', '/node/hello', { v: 1, node: 'local-pc', requiresApproval: true, version: '1',
    concurrency: 1, platform: process.platform, projects: [{ id: 'demo', label: '项目', path: cwd }], executors: [{ id: 'codex' }] });
  const [rc, member] = await post('members', { action: 'create', name: '测试', executor: 'codex', node: 'vps' });
  assert.equal(rc, 400); assert.match(member.error, /本机版不在控制面上直接执行，请派给节点/);
  let [, ticket] = await post('tickets', { title: '改文档', mode: 'write', cwd, verify: 'check', ifVersion: 0 });
  const act = async (action, fields) => {
    const [code, result] = await post('ticket', { id: ticket.id, ifVersion: ticket.version, action, ...fields });
    assert.equal(code, 200, result.error); ticket = result;
  };
  await act('move', { status: 'todo' });
  await act('assign', { assignee: { kind: 'executor', who: 'codex' } });
  const j = f._t.jobs()[0];
  assert.equal(j.project, 'demo');
  const [, detail] = await f.handle('/flow/job', 'GET', new URLSearchParams({ id: j.id }), null, 'console');
  const approve = sign({ action: 'node-approve', id: j.id, specHash: require('../node-proto.js').specHash(detail.start) });
  const [approved, result] = await f.handle('/flow/window-action', 'POST', new URLSearchParams(), () => approve, 'console');
  assert.equal(approved, 200, result.error);
  const [claimed] = (await f.nodes.handle('local-pc', '/node/poll', { v: 1, running: [] })).jobs;
  await act('comment', { text: '再核对说明', trigger: 'join' });
  await f.nodes.handle('local-pc', '/node/result', require('./helpers/fake-node.js').fixtureResult(claimed));
  const follow = f._t.jobs().find(x => x.parent === j.id);
  assert.equal(follow?.node, 'local-pc'); assert.equal(follow.carry, j.id);
});

test('只派节点时，旧的本地写单不能在控制面提交或撤销', async t => {
  const home = temp(t), conf = path.join(home, '配置'), flowDir = path.join(conf, 'flow');
  fs.mkdirSync(flowDir, { recursive: true });
  require('../jsonfile.js').writeJson(path.join(flowDir, 'jobs.json'), [{ id: 'old', node: 'vps', status: 'applied', mode: 'write', files: [], root: home }]);
  const f = require('../flow.js')({ HOME: home, CONF_DIR: conf, localControl: true }, { noTimers: true });
  for (const action of ['commit', 'revert']) {
    const [, res] = await f.handle('/flow/action', 'POST', new URLSearchParams(), () => ({ action, id: 'old', msg: '提交文档' }), 'console');
    assert.match(res.error, /本机版不在控制面上直接执行，请派给节点/);
  }
});

test('守卫实际退出码按文件旧账判定，嵌套目录也拦新增', t => {
  const root = temp(t), guard = path.join(root, 'tools/guard.js'), old = 'local/guard.js', extra = 'remote/test/unit.test.js';
  for (const dir of ['local/public', 'remote/test', 'tools/test']) fs.mkdirSync(path.join(root, dir), { recursive: true });
  fs.copyFileSync(require.resolve('../../tools/guard.js'), guard);
  fs.writeFileSync(path.join(root, 'tools/deploy.js'), 'const FILES = []');
  // 这个微型仓库也要有一份可独立验证的节点清单和摘要。
  fs.writeFileSync(path.join(root, 'remote/node-code.js'), "module.exports = { workerFiles: () => ['local/node-agent.js'], localDigest: () => 'v1' };");
  fs.writeFileSync(path.join(root, 'remote/node-code-reference.json'), '"v1"');
  fs.writeFileSync(path.join(root, 'local/node-agent.js'), '');
  fs.writeFileSync(path.join(root, 'remote/phone-tiers.js'), 'module.exports = {};');
  fs.writeFileSync(path.join(root, 'remote/test/node.test.js'), "require('../node-code.js'); require('../phone-tiers.js')");
  fs.writeFileSync(path.join(root, 'tools/guard-baseline.json'), JSON.stringify({ lines: { 'platform-code': { [old]: 1 } } }));
  const output = path.join(root, '检查结果');
  function call(...args) {
    const fd = fs.openSync(output, 'w');
    try {
      const r = require('child_process').spawnSync(process.execPath, [guard, ...args], { stdio: ['ignore', fd, fd] });
      if (r.error) throw r.error;
      return { status: r.status, stdout: fs.readFileSync(output, 'utf8') };
    } finally { fs.closeSync(fd); }
  }
  const line = 'process.' + 'getuid()\n';
  fs.writeFileSync(path.join(root, old), line);
  assert.equal(call().status, 0);
  const ui = path.join(root, 'local/public/phone.js');
  fs.writeFileSync(ui, "vps('/flow/another-action')");
  const unlisted = call(); assert.equal(unlisted.status, 1); assert.match(unlisted.stdout, /phone-tiers.*another-action/);
  fs.writeFileSync(ui, "fetch('/data');\nnew XMLHttpRequest();\n");
  const raw = call(); assert.equal(raw.status, 1); assert.match(raw.stdout, /phone-direct-network.*phone\.js.*2 处/);
  fs.writeFileSync(ui, "window.LoopPhone.fetch(url);");
  assert.equal(call().status, 0);
  const nested = path.join(root, 'remote/new/group/route.js');
  fs.mkdirSync(path.dirname(nested), { recursive: true });
  fs.writeFileSync(nested, "if (p === '/flow/nested' && M === 'GET') return [200, {}];");
  const missingNested = call(); assert.equal(missingNested.status, 1); assert.match(missingNested.stdout, /phone-tiers.*GET \/flow\/nested/);
  fs.writeFileSync(nested, '');
  fs.writeFileSync(ui, "flPhoneCan('POST', '/flow/action', 'new-button')");
  const button = call(); assert.equal(button.status, 1); assert.match(button.stdout, /phone-tiers.*POST \/flow\/action#new-button/);
  fs.writeFileSync(ui, '');
  fs.writeFileSync(path.join(root, 'local/node-agent.js'), "require('./missing.js')");
  const missing = call(); assert.equal(missing.status, 1); assert.match(missing.stdout, /worker-archive.*missing\.js/);
  fs.writeFileSync(path.join(root, 'local/node-agent.js'), '');
  fs.appendFileSync(path.join(root, old), line);
  const added = call(); assert.equal(added.status, 1); assert.match(added.stdout, /platform-code/);
  fs.writeFileSync(path.join(root, old), line);
  fs.writeFileSync(path.join(root, extra), "test('甲', { sk" + "ip: process.platform === 'win32' }, fn)");
  const skipped = call(); assert.equal(skipped.status, 1); assert.match(skipped.stdout, /platform-skip/);
  // 2f B2：测试子目录里的硬等也拦；旧账里还没有的新规则，--update 按现状建账，之后只降不升
  const hard = 'await de' + 'lay(50);\n';
  fs.writeFileSync(path.join(root, extra), hard);
  const waited = call(); assert.equal(waited.status, 1); assert.match(waited.stdout, /test-hard-wait/);
  const seeded = call('--update'); assert.equal(seeded.status, 0); assert.match(seeded.stdout, /test-hard-wait 按现状建了旧账：1 处/);
  assert.equal(call().status, 0);
  fs.appendFileSync(path.join(root, extra), hard);
  assert.equal(call().status, 1);
  assert.equal(call('--update').status, 1, '已有旧账的规则不再按现状重建');
});

test('本机 MCP 通过指定端口和专用令牌读节点，读到非私有令牌时拒绝请求', async t => {
  const dir = temp(t), file = path.join(dir, 'flow-mcp.token'), mod = { exports: {} }, calls = [];
  platform.privateWrite(file, 'fixture-mcp');
  const upstream = http.createServer((req, res) => {
    calls.push(req.headers['x-vpsc-token']); res.end('{"list":[]}');
  });
  loadScript(require.resolve('../flow-mcp.js'), { http: { request(opts, cb) {
    assert.equal(opts.host, '127.0.0.1'); assert.equal(opts.port, 19832);
    return http.request({ ...opts, createConnection: () => connect(upstream) }, cb);
  } } }, { module: mod, process: { argv: [], env: { VPSC_LOCAL_CONTROL: '1', VPSC_CONF_DIR: dir, VPSC_AGENT_PORT: '19832' } } });
  await mod.exports.call(1, 'flow_nodes', {});
  if (process.platform === 'win32') require('child_process').execFileSync('icacls.exe', [file, '/inheritance:e']);
  else fs.chmodSync(file, 0o644);
  await assert.rejects(mod.exports.call(2, 'flow_nodes', {}), /令牌/);
  assert.deepEqual(calls, ['fixture-mcp']);
});

test('轮转临时日志必须独占新建，重名时保留原文件', t => {
  const dir = temp(t), file = path.join(dir, '轮转');
  platform.privateWrite(file, '原件');
  assert.throws(() => {
    const fd = platform.privateAppendFd(file, true);
    fs.closeSync(fd);
  }, { code: 'EEXIST' });
  assert.equal(platform.privateRead(file), '原件');
});

test('读取项目红线和本机令牌使用平台安全打开', t => {
  const dir = temp(t), rules = path.join(dir, '.vpsc/redlines.json');
  fs.mkdirSync(path.dirname(rules)); fs.writeFileSync(rules, '{}');
  const read = t.mock.method(platform, 'openNoFollow');
  assert.equal(require('../redlines.js').source(dir).text, '{}');
  assert.ok(read.mock.calls.some(c => c.arguments[0] === rules));
  require('../../local/caller-auth.js').readToken(dir, true);
  if (process.platform !== 'win32') {
    assert.ok(read.mock.calls.some(c => c.arguments[0] === path.join(dir, 'caller.token')));
  } else {
    // Windows 的调用令牌沿用按句柄验 ACL 的专用读取器。
    const file = path.join(dir, 'caller.token');
    require('child_process').execFileSync('icacls.exe', [file, '/inheritance:e']);
    assert.throws(() => require('../../local/caller-auth.js').readToken(dir));
  }
});

test('只派节点的合批等待结束才领单，不合并不同子目录，合成的单仍要窗口签名', async t => {
  const home = temp(t), conf = path.join(home, '配置');
  const f = require('../flow.js')({ HOME: home, CONF_DIR: conf, localControl: true }, { noTimers: true });
  await f.nodes.register({ name: 'local-pc', action: 'add' });
  const node = (p, b) => f.nodes.handle('local-pc', '/node/' + p, { v: 1, ...b });
  const hello = { node: 'local-pc', platform: process.platform, version: 'test', concurrency: 1, requiresApproval: true,
    projects: [{ id: 'demo', label: '仓库', path: home }], executors: [{ id: 'codex' }] };
  await node('hello', hello);
  const jobs = f._t.jobs();
  for (const subdir of ['docs', 'docs', 'src']) {
    const [code, j] = await f.handle('/flow/jobs', 'POST', new URLSearchParams(), () => ({
      executor: 'codex', prompt: '改说明', mode: 'write', project: 'demo', subdir, verify: 'check', model: 'simple',
    }), 'mcp');
    assert.equal(code, 200, j.error);
    assert.equal(j.status, 'queued');
  }
  await node('hello', hello);
  for (const j of jobs) j.batchUntil = 1;
  assert.equal((await node('poll', { running: [] })).jobs.length, 0);
  await f._t.batchTick();
  const merged = jobs.find(j => j.batchOf);
  assert.deepEqual(merged?.batchOf, jobs.slice(0, 2).map(j => j.id));
  assert.equal(merged.node, 'local-pc'); assert.equal(merged.subdir, 'docs');
  assert.equal(merged.status, 'awaiting-start'); assert.equal(jobs[2].status, 'awaiting-start');
  assert.equal((await node('poll', { running: [] })).jobs.length, 0);
  const [code, cancelled] = await f.handle('/flow/action', 'POST', new URLSearchParams(), () => ({ action: 'cancel', id: jobs[0].id }), 'console');
  assert.equal(code, 200, cancelled.error);
  assert.deepEqual(merged.batchOf, [jobs[1].id]);
  assert.equal(merged.status, 'awaiting-start'); assert.ok(!merged.prompt.includes(jobs[0].id));
  f._t.saveNow();
});

test('追加旧日志前收紧文件权限，保留原有记录', t => {
  const dir = temp(t), file = path.join(dir, '旧日志');
  platform.privateWrite(file, '旧');
  if (process.platform === 'win32') require('child_process').execFileSync('icacls.exe', [file, '/inheritance:e']);
  else fs.chmodSync(file, 0o644);
  assert.throws(() => platform.privateRead(file));
  const fd = platform.privateAppendFd(file);
  try { fs.writeSync(fd, '新'); } finally { fs.closeSync(fd); }
  assert.equal(platform.privateRead(file), '旧新');
});

test('离线排队的依赖单遇到项目红线仍须等上游，不能提前派影响面单', async t => {
  const home = temp(t), conf = path.join(home, '控制面');
  const f = require('../flow.js')({ HOME: home, CONF_DIR: conf, localControl: true }, { noTimers: true });
  const create = opts => f._t.create({ executor: 'codex', cwd: home, model: 'simple', prompt: '核对说明', ...opts });
  const parent = await create({});
  const after = await create({ mode: 'write', prompt: '修改核心', waitFor: [parent.id] });
  await f.nodes.register({ name: 'local-pc', action: 'add' });
  const node = (p, b) => f.nodes.handle('local-pc', '/node/' + p, { v: 1, ...b });
  const text = JSON.stringify({ version: 1, rules: [{ id: 'core', title: '核心', keywords: ['核心'], impact: true }] });
  await node('hello', { node: 'local-pc', platform: process.platform, version: 'test', concurrency: 1, requiresApproval: true,
    projects: [{ id: 'demo', label: '仓库', path: home, redlines: { text, sha256: require('crypto').createHash('sha256').update(text).digest('hex') } }],
    executors: [{ id: 'codex' }] });
  await node('poll', { running: [] });
  assert.equal(after.status, 'queued', after.error);
  assert.equal(after.project, 'demo'); assert.ok(after.redlines);
  assert.equal(f._t.jobs().length, 2);
  f._t.saveNow();
});

test('重启后本机节点须重新确认旧的免签登记，不能直接 poll 领单', async t => {
  const home = temp(t), conf = path.join(home, '配置');
  const f = require('../flow.js')({ HOME: home, CONF_DIR: conf, localControl: true }, { noTimers: true });
  await f.nodes.register({ name: 'local-pc', action: 'add' });
  const saved = { lastSeen: Date.now(), version: 'test', platform: 'linux', concurrency: 1, requiresApproval: false, sandboxed: 'bwrap',
    executors: [{ id: 'codex' }], projects: [{ id: 'demo', label: '仓库', path: home }] };
  assert.ok(require('../jsonfile.js').writeJson(path.join(conf, 'nodes/local-pc.json'), saved));
  const spec = { executor: 'codex', project: 'demo', prompt: '核对', model: 'simple' };
  await assert.rejects(f._t.create(spec, { issueRepo: 'me/demo', issueNumber: 1 }), /外部来源/);
  const j = await f._t.create(spec);
  await assert.rejects(f.nodes.handle('local-pc', '/node/poll', { v: 1, running: [] }), { status: 409 });
  assert.equal(j.status, 'queued');
  f._t.saveNow();
});

test('独立控制面进程就绪才通知桌面，断开父进程后退出，重启沿用三份令牌', { timeout: 120000 }, async t => {
  const { once } = require('node:events'), { fork } = require('node:child_process');
  const home = temp(t), conf = path.join(home, 'control');
  const probe = require('node:net').createServer();
  let port, args = [];
  try {
    probe.listen(0, '127.0.0.1');
    await once(probe, 'listening');
    port = probe.address().port;
    await new Promise(resolve => probe.close(resolve));
  } catch (e) {
    if (e.code !== 'EPERM') throw e;
    // 受限测试机禁止 bind。仅替换监听边界，子进程、磁盘、IPC 和退出处理仍走真实入口。
    const shim = path.join(home, 'listen.cjs');
    fs.writeFileSync(shim, `require('node:http').Server.prototype.listen = function(port, host, ready) {
      require('node:assert/strict').deepEqual([port, host], [19001, '127.0.0.1']);
      ready(); return this;
    };`);
    args = ['--require', shim]; port = 19001;
  }
  const env = { ...process.env, HOME: home, USERPROFILE: home, VPSC_LOCAL_CONTROL: '1', VPSC_CONF_DIR: conf, VPSC_AGENT_PORT: String(port) };
  async function boot() {
    const child = fork(require.resolve('../agent.js'), [], { env, execArgv: args, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    const exit = once(child, 'exit');
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
    const [msg] = await Promise.race([once(child, 'message'), exit.then(([code]) => { throw Error('控制面提前退出：' + code); })]);
    assert.equal(msg.ready, true);
    const names = ['token', 'flow-mcp.token', 'local.json'];
    const files = names.map(name => path.join(conf, name));
    const contents = files.map(file => platform.privateRead(file));
    if (!args.length) {
      const code = await new Promise((resolve, reject) => {
        const req = http.get({ host: '127.0.0.1', port, path: '/ping', headers: { 'x-vpsc-token': contents[0] } }, res => {
          res.resume(); res.once('end', () => resolve(res.statusCode));
        });
        req.on('error', reject);
      });
      assert.equal(code, 200);
    }
    child.disconnect();
    assert.deepEqual(await exit, [0, null]);
    return { contents, modified: files.map(file => fs.statSync(file).mtimeMs) };
  }
  const first = await boot();
  assert.deepEqual(await boot(), first);
});

test('手动驱动定时调度的测试实例不会另起一次自动调度', t => {
  const timers = t.mock.method(global, 'setTimeout');
  require('../flow.js')({ HOME: temp(t), CONF_DIR: temp(t), localControl: true }, { noTimers: true });
  assert.equal(timers.mock.calls.some(c => c.arguments[1] === 5000), false);
});

test('原子写遇到上次残留的同名临时文件，不删除或覆盖原件', t => {
  const dir = temp(t), file = path.join(dir, 'config.json');
  const rename = t.mock.method(fs, 'renameSync');
  platform.privateWrite(file, '旧配置', { state: true });
  const prev = rename.mock.calls.at(-1).arguments[0];
  const next = prev.replace(/\.(\d+)\.tmp$/, (_, n) => '.' + (Number(n) + 1) + '.tmp');
  assert.notEqual(next, prev);
  fs.writeFileSync(next, '原件');
  try { platform.privateWrite(file, '新配置', { state: true }); } catch {
    assert.equal(fs.readFileSync(file, 'utf8'), '旧配置');
  }
  assert.equal(fs.readFileSync(next, 'utf8'), '原件');
});

test('默认节点离线时旧项目和执行者清单不挡建单，上线按新的开放清单复核', async t => {
  const home = temp(t), conf = path.join(home, '控制面');
  const f = require('../flow.js')({ HOME: home, CONF_DIR: conf, localControl: true }, { noTimers: true });
  await f.nodes.register({ name: 'local-pc', action: 'add' });
  const hello = { v: 1, node: 'local-pc', requiresApproval: true, platform: process.platform, version: 'test', concurrency: 1,
    executors: [{ id: 'codex' }], projects: [{ id: 'old', label: '老项目', path: path.join(home, '旧目录') }] };
  assert.ok(require('../jsonfile.js').writeJson(path.join(conf, 'nodes/local-pc.json'), { ...hello, lastSeen: Date.now() - 120000 }));
  const cwd = path.join(home, '新目录');
  const spec = { executor: 'cursor', cwd, prompt: '检查', model: 'simple' };
  const job = await f._t.create(spec);
  const denied = await f._t.create({ ...spec, project: 'never' });
  assert.equal(job.status, 'queued'); assert.equal(denied.status, 'queued');
  await f.nodes.handle('local-pc', '/node/hello', { ...hello, executors: [{ id: 'cursor' }],
    projects: [{ id: 'new', label: '新项目', path: cwd }] });
  assert.equal(job.project, 'new'); assert.equal(job.status, 'awaiting-start');
  assert.equal(denied.status, 'failed'); assert.match(denied.error, /项目/);
  f._t.saveNow();
});

test('已有的本机数据目录也设为私有，不能沿目录联接改动目标', t => {
  const dir = path.join(temp(t), '旧目录');
  fs.mkdirSync(dir);
  if (process.platform !== 'win32') fs.chmodSync(dir, 0o755);
  platform.privateDir(dir);
  if (process.platform !== 'win32') assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  else assert.ok(!require('child_process').execFileSync('icacls.exe', [dir], { encoding: 'utf8' }).includes('(I)'));
  const link = dir + '-link';
  fs.symlinkSync(dir, link, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => platform.privateDir(link));
});

test('未配 control 和显式 ssh 都保留原四个入口、隧道参数和远端取令牌命令', async t => {
  const { EventEmitter } = require('node:events'), dir = temp(t);
  const ed = { ...require('../../local/edition.js'), product: false, STATE_DIR: dir, CONFIG_FILE: path.join(dir, 'config.json') };
  for (const control of [undefined, 'ssh']) {
    const identity = path.join(dir, '测试密钥路径'), ports = [], commands = [];
    // 主机用文档保留 IP：server.js 启动日志会打「目标 用户@主机」，写成域名会被验收输出的邮箱检测误判（节点补齐第 2 批起点验收挂过）。
    fs.writeFileSync(ed.CONFIG_FILE, JSON.stringify({ control, host: '192.0.2.10', user: 'fixture', port: 2210,
      identityFile: identity, backupDir: path.join(dir, 'backup') }));
    let started, ui;
    loadScript(require.resolve('../../local/server.js'), {
      './edition.js': ed, './window-sign.js': { windowSigner: () => ({ install: 'fixture-install' }) },
      './ops.js': () => ({ migrateRules() {} }), './sync.js': () => ({}), './stream.js': () => ({}),
      './browser-proxy.js': ({ service }) => ({ server: Object.assign(new EventEmitter(), {
        listen(port, host, ready) { ports.push([service, port, host]); ready(); },
      }) }),
      http: { ...http, createServer: fn => (ui = Object.assign(http.createServer(fn), { listen(port, host, ready) { started = ready(); } })) },
      child_process: {
        execFile(exe, args, opts, cb) { cb(null, '{}', ''); },
        spawn(exe, args) { commands.push([exe, args]); return Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() }); },
      },
    }, { process: { ...process, argv: [], on() {} }, setInterval: () => ({ unref() {} }) });
    await started;
    assert.deepEqual(ports, [['ttyd',17681],['workbench',13001],['novnc',16080],['stream',16081]].map(p => [...p, '127.0.0.1']));
    assert.equal(commands.length, 1);
    const [exe, args] = commands[0];
    assert.match(path.basename(exe), /^ssh(?:\.exe)?$/i);
    assert.equal(args[args.indexOf('-i') + 1], identity);
    assert.equal(args[args.indexOf('-p') + 1], '2210');
    assert.equal(args[args.indexOf('-L') + 1], '127.0.0.1:17690:127.0.0.1:7690');
    assert.equal(args.at(-2), 'fixture@192.0.2.10');
    assert.match(args.at(-1), /fixture-install; cat ~\/.config\/vpsc\/local\.json/);
    if (!control) await t.test('配置带密钥时保持私有，写入失败保留内存，坏文件不覆盖也不回显', async sub => {
      const headers = { host: '127.0.0.1:3900', 'x-vpsc-caller': require('../../local/caller-auth.js').readToken(dir) };
      const save = patch => request(ui, '/api/config', headers, patch);
      const tmp = ed.CONFIG_FILE + '.tmp';
      fs.writeFileSync(tmp, 'unrelated');
      assert.equal((await save({ workDir: 'first', kiwivm: { apiKey: 'fixture-value' } }))[0], 200);
      assert.equal(fs.readFileSync(tmp, 'utf8'), 'unrelated');
      assert.equal(JSON.parse(fs.readFileSync(ed.CONFIG_FILE)).kiwivm.apiKey, 'fixture-value');
      if (process.platform !== 'win32') assert.equal(fs.statSync(ed.CONFIG_FILE).mode & 0o777, 0o600);
      const mock = sub.mock.method(platform, 'privateWrite', () => { throw Error('磁盘故障'); });
      assert.equal((await save({ workDir: 'second' }))[0], 500);
      mock.mock.restore();
      assert.equal((await request(ui, '/api/state', headers))[1].workDir, 'first');
      const bad = '{"apiKey":fixture-value}';
      fs.writeFileSync(ed.CONFIG_FILE, bad);
      const [code, result] = await save({ workDir: 'third' });
      assert.equal(code, 500);
      assert.doesNotMatch(result.error, /fixture-value/);
      assert.equal(fs.readFileSync(ed.CONFIG_FILE, 'utf8'), bad);
    });
  }
});

test('离线按目录派单保留原目标，上线后按现有目录和红线决定是否开跑', async t => {
  const home = temp(t), conf = path.join(home, '控制面'), cwd = path.join(home, '应用');
  const f = require('../flow.js')({ HOME: home, CONF_DIR: conf, localControl: true }, { noTimers: true });
  await f.nodes.register({ name: 'local-pc', action: 'add' });
  const hello = { v: 1, node: 'local-pc', requiresApproval: true, platform: process.platform,
    version: 'test', concurrency: 1, executors: [{ id: 'codex' }] };
  const old = { id: 'old', label: '原编号', path: cwd };
  const named = { id: 'fixed', label: '指定项目', path: path.join(home, '固定') };
  require('../jsonfile.js').writeJson(path.join(conf, 'nodes/local-pc.json'), {
    ...hello, projects: [old, { ...named, redlinesError: '旧登记的红线无效' }],
  });
  const spec = { executor: 'codex', prompt: '核对目录', model: 'simple' };
  const byDir = await f._t.create({ ...spec, cwd });
  const byId = await f._t.create({ ...spec, project: 'fixed' });
  assert.equal(byDir.status, 'queued'); assert.equal(byId.status, 'queued');
  await f.nodes.handle('local-pc', '/node/hello', { ...hello, projects: [
    { ...old, path: path.join(home, '其他仓库') }, { ...old, id: 'new' }, named,
  ] });
  assert.equal(byDir.project, 'new'); assert.equal(byDir.status, 'awaiting-start');
  assert.equal(byId.project, 'fixed'); assert.equal(byId.status, 'awaiting-start');
  f._t.saveNow();
});

test('多个项目共用模板和内置流程时，以本次派单目录为准并读取该项目的验收命令', async t => {
  const home = temp(t), conf = path.join(home, '控制面');
  const projects = ['alpha', 'beta'].map(id => ({ id, label: id, path: path.join(home, id) }));
  fs.mkdirSync(path.join(conf, 'flow'), { recursive: true });
  require('../jsonfile.js').writeJson(path.join(conf, 'flow/config.json'), { verify: { 'node:local-pc/beta': 'npm test' } });
  const f = require('../flow.js')({ HOME: home, CONF_DIR: conf, localControl: true }, { noTimers: true });
  await f.nodes.register({ action: 'add', name: 'local-pc' });
  await f.nodes.handle('local-pc', '/node/hello', { v: 1, node: 'local-pc', platform: process.platform,
    version: 'test', concurrency: 1, requiresApproval: true, executors: [{ id: 'codex' }, { id: 'opencode' }], projects });
  const call = (p, b) => f.handle('/flow/' + p, b ? 'POST' : 'GET', new URLSearchParams(), () => b, 'console');
  const [, template] = await call('templates', { action: 'save', name: '读文档', executor: 'codex', prompt: '检查', cwd: projects[0].path });
  const [, job] = await call('templates', { action: 'run', id: template.id, cwd: projects[1].path });
  assert.equal(job.project, 'beta', job.error); assert.equal(job.status, 'awaiting-start');
  const [, pipes] = await call('pipes');
  assert.ok(pipes.list.some(p => p.id === 'b-accept'));
  const [code, run] = await call('pipes', { action: 'run', id: 'b-accept', cwd: projects[1].path, prompt: '改文档' });
  assert.equal(code, 200, run.error);
  for (let i = 0; i < 100 && !f._t.jobs().some(j => j.pipe === run.id); i++) await new Promise(r => setTimeout(r, 25));
  assert.equal(f._t.jobs().find(j => j.pipe === run.id)?.project, 'beta');
  f._t.saveNow();
});

test('独立启用只派节点后，手动巡检也不能启动控制面工作副本', async t => {
  const home = temp(t), conf = path.join(home, '配置');
  fs.mkdirSync(path.join(conf, 'flow'), { recursive: true });
  require('../jsonfile.js').writeJson(path.join(conf, 'flow/config.json'), { localExec: false, defaultNode: 'worker' });
  const f = require('../flow.js')({ HOME: home, CONF_DIR: conf }, { noTimers: true });
  const patrol = t.mock.method(f._t.patrol, 'tick', async () => {});
  const [code, body] = await f.handle('/flow/patrol', 'POST', new URLSearchParams(), () => ({ action: 'run' }), 'console');
  assert.equal(code, 501, body.error); assert.match(body.error, /本机版不提供/);
  assert.equal(patrol.mock.callCount(), 0);
});

test('本机 MCP 派单说明与表单允许只填项目，保留 SSH 模式的契约', () => {
  const schema = local => {
    const mod = { exports: {} };
    loadScript(require.resolve('../flow-mcp.js'), {}, { module: mod, process: { argv: [], env: { VPSC_LOCAL_CONTROL: local } } });
    return mod.exports.TOOLS.find(t => t.name === 'dispatch').inputSchema;
  };
  const local = schema('1'), ssh = schema('');
  assert.match(local.properties.node.description, /本机节点/);
  assert.ok(local.anyOf.some(r => r.required.join(',') === 'project'));
  assert.ok(local.properties.executor.enum.includes('claude'));
  assert.match(ssh.properties.node.description, /默认 vps/);
  assert.deepEqual(Array.from(ssh.anyOf, r => r.required.join(',')), ['cwd', 'node,project']);
});

test('本机浏览器窗口打开后立即关闭也回收控制面和节点', async t => {
  const { EventEmitter } = require('node:events'), { PassThrough } = require('node:stream');
  const dir = temp(t), browser = path.join(dir, 'browser.exe'), killed = [];
  const ed = { ...require('../../local/edition.js'), ROOT: dir, STATE_DIR: dir,
    CONTROL_DIR: path.join(dir, 'control'), CONFIG_FILE: path.join(dir, 'config.json') };
  fs.writeFileSync(browser, '');
  fs.writeFileSync(ed.CONFIG_FILE, JSON.stringify({ control: 'local', window: 'browser', browser }));
  let ready, window, stopped = false, closed = false;
  loadScript(require.resolve('../../local/server.js'), {
    './edition.js': ed, '../remote/platform/index.js': { ...platform, killTree: pid => killed.push(pid) },
    './node-console.js': { controller: () => ({ bootstrap() {}, stop() { stopped = true; } }) },
    http: { ...http, createServer: () => Object.assign(new EventEmitter(), {
      listen(port, host, callback) { ready = callback(); }, close() { closed = true; },
    }) },
    child_process: { spawn(exe) {
      const child = new EventEmitter();
      if (exe === process.execPath) child.pid = 1234;
      else {
        assert.equal(exe, browser); window = child;
        child.stdio = [null, null, null, new PassThrough(), new PassThrough()];
      }
      return child;
    } },
  }, { process: { ...process, argv: ['node', 'server.js', '--open'], on() {} },
    setInterval: () => ({ unref() {} }), setTimeout: () => ({ unref() {} }) });
  await ready;
  window.emit('exit', 0);
  assert.equal(stopped, true); assert.deepEqual(killed, [1234]); assert.equal(closed, true);
});

test('自动登记的真实节点经窗口签名完成看板读单和带验收命令的写单', { timeout: 180000 }, async t => {
  const a = require('./helpers/home-node.js').fixture(t), conf = path.join(a.temp, '本机控制面');
  platform.privateDir(conf);
  const f = require('../flow.js')({ HOME: a.temp, CONF_DIR: conf, localControl: true }, { noTimers: true });
  const signer = require('../../local/window-sign.js').windowSigner(conf);
  const call = async (p, b, params = {}) => {
    const [code, data] = await f.handle(p, b ? 'POST' : 'GET', new URLSearchParams(params), () => b, 'console');
    assert.equal(code, 200, data.error); return data;
  };
  const ui = require('../../local/node-console.js').controller(conf, () => 19101,
    (p, b) => call(p, { ...b, windowProof: signer.sign(b) }), { callerDir: a.temp });
  ui.bootstrap(require('../../local/caller-auth.js').readToken(a.temp, true), signer);
  require('../../local/node-config.js').save(conf, { ...a.config, name: 'local-pc' });
  const token = platform.privateRead(path.join(conf, 'node.token'));
  const server = http.createServer((req, res) => {
    // 空轮询直接到期，令牌鉴权、协议解析、签名和结果回写走正常路径。
    res.setTimeout = (ms, end) => { if (ms) setImmediate(end); return res; };
    f.nodes.http(req, res, req.url, req.headers['x-vpsc-token'], (x, y) => x === y, false,
      (r, code, data) => { r.writeHead(code); r.end(JSON.stringify(data)); });
  });
  const { agent, transport } = require('../../local/node-agent.js');
  const node = agent({ dir: conf, token, publicKey: signer.publicKey,
    post: transport(token, 19101, { createConnection: () => connect(server) }) });
  try {
    await node.step();
    assert.deepEqual((await call('/flow/nodes')).list.map(n => [n.name, n.online]), [['local-pc', true]]);
    for (const mode of ['read', 'write']) {
      a.scenario({ read: mode === 'read' });
      let ticket = await call('/board/tickets', { ifVersion: 0, title: '核对说明', mode, cwd: a.root,
        verify: mode === 'write' ? 'node check.js' : '' });
      const act = (action, fields) => call('/board/ticket', { id: ticket.id, ifVersion: ticket.version, action, ...fields });
      ticket = await act('move', { status: 'todo' });
      ticket = await act('assign', { assignee: { kind: 'executor', who: 'codex' } });
      const id = ticket.runs.at(-1).id, detail = await call('/flow/job', null, { id });
      assert.equal(detail.status, 'awaiting-start'); assert.equal(detail.node, 'local-pc');
      await node.step(); assert.deepEqual(node.running(), []);
      await ui.action({ action: 'approve', node: detail.node, start: detail.start });
      await node.step();
      const deadline = Date.now() + 60000;
      while (node.running().length && Date.now() < deadline) { await node.flush(); await new Promise(r => setTimeout(r, 20)); }
      assert.deepEqual(node.running(), []);
      const updated = await call('/board/ticket', null, { id: ticket.id });
      const result = updated.runs.find(r => r.id === id);
      assert.equal(result.status, mode === 'read' ? 'done' : 'awaiting', JSON.stringify(result));
      if (mode === 'write') assert.equal(result.verifyOk, true);
      assert.ok(!fs.existsSync(path.join(a.root, 'output.txt')));
    }
  } finally { node.stop(); f._t.saveNow(); }
});

test('回环按表裁去路由和独占模块，账号开关可分别关闭', async t => {
  require('./fixtures/loop-io.js')(platform, (obj, key, fn) => t.mock.method(obj, key, fn));
  const dir = temp(t), features = require('../features.js');
  const env = { ...process.env, VPSC_CONF_DIR: dir, VPSC_LOCAL_CONTROL: '1', VPSC_EDITION: 'loop' };
  let server, spawned = 0;
  const mocks = { os: { ...os, homedir: () => dir }, http: { ...http, createServer(fn) {
    server = http.createServer(fn); server.listen = () => server; return server;
  } }, child_process: { spawn() { spawned++; }, execFile() { spawned++; } } };
  for (const f of Object.values(features.table).filter(f => !f.loop)) {
    for (const file of f.files.filter(p => p.startsWith('remote/') && p.endsWith('.js')))
      Object.defineProperty(mocks, './' + file.slice(7), { get() { throw Error('加载了关闭模块 ' + file); } });
  }
  for (const off of ['', 'accounts', 'quotaProbe', 'acctPick']) {
    const flags = features.enabled('loop'); if (off) delete flags[off];
    const mockModules = Object.create(null, Object.getOwnPropertyDescriptors(mocks));
    mockModules['./features.js'] = { ...features, enabled: () => flags };
    loadScript(require.resolve('../agent.js'), mockModules, { process: { env } });
    const headers = { 'x-vpsc-token': platform.privateRead(path.join(dir, 'token')) };
    for (const [key, f] of Object.entries(features.table)) {
      if (flags[key]) continue;
      for (const p of f.routes.filter(p => !p.startsWith('/api/'))) {
        assert.equal((await request(server, p, headers))[0], 404, p);
      }
    }
    assert.equal((await request(server, '/accounts', headers))[0], off === 'accounts' ? 404 : 200);
  }
  assert.equal(spawned, 0);
});

test('F17：本机控制时配置文件里写了 localExec:true 也会被压回只派节点，/flow/status 一定带 defaultNode', async t => {
  const dir = temp(t), conf = path.join(dir, '配置');
  fs.mkdirSync(path.join(conf, 'flow'), { recursive: true });
  fs.writeFileSync(path.join(conf, 'flow/config.json'), JSON.stringify({ localExec: true, defaultNode: 'worker' }));
  const f = require('../flow.js')({ HOME: dir, CONF_DIR: conf, localControl: true }, { noTimers: true });
  t.after(() => f._t.saveNow());
  const [code, st] = await f.handle('/flow/status', 'GET', new URLSearchParams(), () => null, 'console');
  assert.equal(code, 200);
  assert.equal(st.localExec, false);
  assert.equal(st.defaultNode, 'local-pc');
  assert.equal(f.cfg().localExec, false);
});
