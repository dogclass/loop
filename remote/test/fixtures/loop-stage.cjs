'use strict';
const { gitRepo } = require('../helpers/git-fixture.js');
// 在裁剪后的目录启动窗口。仅替换监听端口、进程边界和执行者探测；两端使用正常的 HTTP、令牌和签名。
const fs = require('node:fs'), path = require('node:path'), http = require('node:http');
const assert = require('node:assert/strict'), { EventEmitter } = require('node:events');
const { connect } = require('./http-wire.js');
const load = require('node:module').createRequire(process.argv[1]);
const data = process.env.VPSC_DATA, dir = path.join(data, 'control');
const home = require('node:os').homedir(), project = path.join(home, 'project');
const marker = 'session-fixture-7a9312';
// 让暂存包真的走窗口签名、控制面启动和拨号入口，但不访问飞书，也不把返回的凭据写进窗口。
const fetch = globalThis.fetch, feishuCalls = [];
globalThis.fetch = async (url, options) => {
  if (!String(url).startsWith('https://open.feishu.cn/')) return fetch(url, options);
  feishuCalls.push(url);
  return { ok: false, json: async () => ({ code: 123, msg: marker }) };
};
fs.mkdirSync(project);
const cp = require('node:child_process'), spawn = cp.spawn;
gitRepo(project, { 'check.js': 'process.exit(0)' }, { message: '初始', gpgSign: false });
const bin = path.join(home, 'codex.cjs');
fs.writeFileSync(bin, String.raw`const fs = require('fs'), path = require('path');
const auth = JSON.parse(fs.readFileSync(path.join(process.env.CODEX_HOME, 'auth.json')));
if (!auth.tokens.access_token) process.exit(1);
if (process.argv.at(-1).includes('写文件')) fs.writeFileSync('answer.txt', '完成');
fs.writeSync(1, JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '已核对' } }) + '\n');`);
const platform = load('../remote/platform/index.js');
require('./loop-io.js')(platform, (obj, key, fn) => { obj[key] = fn; });
platform.accountExecutable = () => '';
fs.mkdirSync(path.join(home, '.codex'));
fs.writeFileSync(path.join(home, '.codex', 'auth.json'), JSON.stringify({ tokens: { access_token: marker } }));
fs.mkdirSync(data);
fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ control: 'ssh', host: 'invalid.test', profiles: [{}] }));
const servers = new Map(), originalRequest = http.request;
http.request = function(opts, cb) {
  const server = servers.get(Number(opts.port));
  assert.ok(server, '请求使用了额外的端口 ' + opts.port);
  return originalRequest({ ...opts, agent: undefined, createConnection: () => connect(server) }, cb);
};
let child, node, auth, spawns = 0;
const caller = load('./caller-auth.js'), createAuth = caller.callerAuth;
caller.callerAuth = (...args) => (auth = createAuth(...args));
function request(route, body, status = 200) {
  return new Promise((resolve, reject) => {
    const r = http.request({ port: 3920, path: route, method: body ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json', host: auth.hostname + ':3920', cookie: auth.cookie().split(';')[0] } }, res => {
      let txt = ''; res.setEncoding('utf8'); res.on('data', s => { txt += s; });
      res.on('end', () => {
        try {
          assert.equal(res.statusCode, status, route + ' ' + txt.slice(0, 240));
          assert.ok(!txt.includes(marker), route);
          resolve(route.startsWith('/api/') ? JSON.parse(txt) : txt);
        } catch (e) { reject(e); }
      });
    });
    r.on('error', reject); r.end(body && JSON.stringify(body));
  });
}
async function exercise() {
  const settings = load('./node-config.js');
  const cfg = settings.read(dir);
  cfg.executors.codex.bin = bin;
  cfg.projects.push({ id: 'demo', label: '验收', path: project, verify: ['node check.js'], copyIgnored: [], executors: ['codex'] });
  platform.privateWrite(path.join(dir, 'node.json'), JSON.stringify(cfg));
  const { agent, transport } = load('./node-agent.js');
  const token = platform.privateRead(path.join(dir, 'node.token'));
  node = agent({ dir, token, publicKey: load('./window-sign.js').windowSigner(dir).publicKey,
    post: transport(token, 37690), inspect: async () => ({ codex: { installed: true, loggedIn: true } }) });
  await node.step();
  const features = load('../remote/features.js');
  assert.deepEqual(await request('/api/features'), features.enabled('loop'));
  assert.equal((await request('/api/state')).control, 'local');
  const html = await request('/');
  assert.match(html, /<title>回环/); assert.doesNotMatch(html, /src="(?:ops|sync|changes)\.js"/);
  // 回环外壳：页面挂上配色和左栏脚本，脚本排在原有脚本之后（要包它们的函数）
  assert.match(html, /<html lang="zh-CN" data-loop="1">/); assert.match(html, /href="loop\/loop\.css"/);
  assert.ok(html.indexOf('src="loop/loop-shell.js"') > html.indexOf('src="palette.js"'), '外壳脚本要在最后');
  assert.ok(html.indexOf('src="loop/loop-task.js"') > html.indexOf('src="loop/loop-shell.js"'), '任务页脚本跟在外壳后面'); assert.match(await request('/loop/loop-task.js'), /window\.LPT/);
  assert.ok(html.indexOf('src="loop/loop-pages.js"') > html.indexOf('src="loop/loop-task.js"'), 'AI 账号 / 设置页脚本跟在任务页后面'); assert.match(await request('/loop/loop-pages.js'), /window\.LPP/);
  assert.match(await request('/loop/loop.css'), /html\[data-loop\]/); assert.match(await request('/loop/loop-shell.js'), /pageHook/);
  assert.match(html, /id="fs-panel"[\s\S]*?建应用向导[\s\S]*?测试连接/);
  const feishu = '/api/vps/flow/feishu-app', app = { action: 'feishu-app', appId: 'cli_fixture', secret: marker };
  assert.equal((await request(feishu)).configured, false);
  assert.equal(feishuCalls.length, 0);
  assert.match((await request(feishu, { ...app, id: 'test' }, 400)).error, /123/);
  assert.equal(feishuCalls.length, 1);
  assert.equal((await request(feishu)).configured, false);
  assert.equal((await request(feishu, { ...app, id: 'save' })).enabled, true);
  assert.ok(feishuCalls.length >= 2, '回环控制面保存后应主动建立长连接');
  assert.ok(feishuCalls.every(url => url === 'https://open.feishu.cn/callback/ws/endpoint'));
  assert.equal((await request(feishu, { action: 'feishu-app', id: 'off' })).enabled, false);
  const starts = spawns;
  for (const row of Object.values(features.table)) if (!row.loop) {
    for (const p of row.routes) await request(p.startsWith('/api/') ? p : '/api/vps' + p, null, 404);
  }
  assert.equal(spawns, starts, '访问关闭的功能不应启动子进程');
  await request('/api/board/tickets');
  await request('/api/vps/accounts', { name: 'two' });
  await request('/api/vps/ai/current', { tool: 'claude', slot: 'two' });
  const accounts = (await request('/api/vps/accounts')).accounts;
  assert.ok(accounts.some(a => a.slot === 'two' && a.current));
  assert.ok(accounts.some(a => a.slot === 'default'));
  assert.ok((await request('/api/vps/ai/accounts?tool=codex')).accounts.some(a => a.slot === 'default' && a.loggedIn));
  assert.ok((await request('/api/flow/nodes')).list.some(n => n.name === 'local-pc' && n.online));
  for (const mode of ['read','write']) {
    const job = await request('/api/flow/jobs', { executor: 'codex', project: 'demo', mode, model: 'fixture',
      prompt: mode === 'write' ? '写文件' : '核对说明', verify: mode === 'write' ? 'node check.js' : '' });
    const url = '/api/flow/job?id=' + job.id, detail = await request(url);
    assert.equal(detail.status, 'awaiting-start');
    assert.equal(detail.start.accountSlot, 'default');
    await request('/api/local-node', { action: 'approve', node: 'local-pc', start: detail.start });
    await node.step();
    while (node.running().length) { await node.flush(); await new Promise(r => setTimeout(r, 20)); }
    const result = await request(url);
    assert.equal(result.status, mode === 'write' ? 'awaiting' : 'done', JSON.stringify(result));
    if (mode === 'write') assert.equal(result.verifyOk, true);
    assert.equal(result.account, 'default');
  }
  await request('/api/flow/usage');
  for (const name of fs.readdirSync(path.join(dir, 'flow'))) {
    const file = path.join(dir, 'flow', name);
    if (fs.statSync(file).isFile()) assert.ok(!fs.readFileSync(file).includes(Buffer.from(marker)), name);
  }
  for (const file of features.excluded(features.enabled('loop')))
    assert.ok(!require.cache[path.join(path.dirname(process.argv[1]), '..', file)], file);
  node.stop(); fs.writeSync(1, '暂存包验收通过\n');
}
http.Server.prototype.listen = function(port, host, ready) {
  assert.equal(host, '127.0.0.1'); servers.set(port, this);
  // 只缩短空轮询，仍然由 HTTP 层回复。
  if (port === 37690) this.prependListener('request', (req, res) => {
    if (req.url === '/node/poll') res.setTimeout = (ms, cb) => { if (ms) setImmediate(cb); return res; };
  });
  setImmediate(() => { ready?.(); if (port === 37690) child.emit('message', { ready: true }); });
  return this;
};
require('node:child_process').spawn = function(exe, args, opts) {
  spawns++;
  if (![path.join(path.dirname(process.argv[1]), 'node-agent.js'), path.join(path.dirname(process.argv[1]), '../remote/agent.js')].includes(args[0]))
    return spawn(exe, args, opts);
  assert.equal(exe, process.execPath);
  const proc = Object.assign(new EventEmitter(), { unref() {} });
  if (path.basename(args[0]) === 'agent.js') {
    child = proc;
    setImmediate(() => { Object.assign(process.env, opts.env); require(args[0]); });
  } else {
    assert.equal(path.basename(args[0]), 'node-agent.js');
    setImmediate(() => exercise().then(() => process.exit(0), e => { console.error(e); process.exit(1); }));
  }
  return proc;
};
