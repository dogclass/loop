'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const Module = require('node:module');
const { connect } = require('./fixtures/http-wire.js');

const AGENT = require.resolve('../agent.js');
const TOKEN = 'a'.repeat(48), MCP = 'b'.repeat(64);

// 真加载 agent.js（真实鉴权、路由、文件和账号逻辑）：只把它直接 require 的家目录、监听、
// 后台服务换成替身；家目录和配置目录都在临时目录，不监听端口，请求经内存连接送进去。
function loadAgent(t, { flow, sync } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-agent-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }));
  const home = fs.realpathSync.native(tmp);
  const conf = path.join(home, '.config', 'vpsc');
  fs.mkdirSync(conf, { recursive: true });
  fs.writeFileSync(path.join(conf, 'token'), TOKEN);
  fs.writeFileSync(path.join(conf, 'flow-mcp.token'), MCP);
  const calls = [];
  const flowImpl = flow || {
    nodes: { http(req, res, route, token, safeEq, authed, send) { calls.push(['nodes', route, token, authed]); send(res, 401, { error: '未登记' }); },
      identify: () => null, list: () => [] },
    async handle(p, M, q, body, source) {
      calls.push(['flow', p, source]);
      return p === '/flow/echo' ? [200, { got: await body(), source }] : null;
    },
  };
  let server;
  const service = () => ({ start() {}, cleanAccountTrash() {}, status: async () => ({}) });
  const mocks = {
    os: { ...os, homedir: () => home },
    http: { ...http, createServer(cb) { server = http.createServer(cb); server.listen = () => server; return server; } },
    './gate.js': { loadKey() {}, services: [], browserConnect() {} },
    './flow.js': () => ({ setChatStats() {}, accounts: {}, usage: {}, ledger: {}, rules: {}, ...flowImpl }),
    './sync.js': sync || { handle: async () => false },
    './workbench.js': service, './push.js': service, './sessions.js': service, './flow-chat.js': service,
    './feishu-app.js': service, './shadow.js': service, './ai.js': service, './quota-watch.js': service,
    './brief.js': service, './ops.js': () => async () => false, // 运维路由：都不认，往下走
  };
  const keep = ['VPSC_CONF_DIR', 'VPSC_LOCAL_CONTROL', 'VPSC_EDITION', 'VPSC_AGENT_PORT', 'PATH'];
  const saved = Object.fromEntries(keep.map((k) => [k, process.env[k]]));
  for (const k of keep.slice(1, 4)) delete process.env[k];
  process.env.VPSC_CONF_DIR = conf;
  const load = Module._load;
  Module._load = function (request, parent, ...rest) {
    if (parent && parent.filename === AGENT && Object.hasOwn(mocks, request)) return mocks[request];
    return load.call(this, request, parent, ...rest);
  };
  try {
    delete require.cache[AGENT];
    require('../agent.js');
  } finally {
    Module._load = load;
    delete require.cache[AGENT];
    // agent 在 VPS 上会改 PATH、读环境变量：测试进程里原样还回去
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
  assert.ok(server, 'agent 建了 HTTP 服务');
  const request = (method, url, { token = TOKEN, headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const req = http.request({ method, path: url, host: 'agent.test', createConnection: () => connect(server),
      headers: { ...(token ? { 'x-vpsc-token': token } : {}), ...(data ? { 'content-length': data.length } : {}), ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        let json; try { json = JSON.parse(buf); } catch { /* 下载是原始字节 */ }
        resolve({ status: res.statusCode, headers: res.headers, buf, json });
      });
    });
    req.on('error', reject);
    req.end(data);
  });
  return { home, conf, calls, request };
}

test('带 Origin 的请求一律拒绝；没令牌交给节点接口；工作流令牌只进工作流桥', async (t) => {
  const a = loadAgent(t);
  const o = await a.request('GET', '/ping', { headers: { origin: 'https://evil.example' } });
  assert.deepEqual([o.status, o.json], [403, { error: 'browser requests not allowed' }]);
  assert.deepEqual(a.calls, []);

  for (const token of ['', 'wrong']) assert.equal((await a.request('GET', '/accounts', { token })).status, 401);
  assert.deepEqual(a.calls, [['nodes', '/accounts', '', false], ['nodes', '/accounts', 'wrong', false]]);
  a.calls.length = 0;

  const m = await a.request('GET', '/accounts', { token: MCP });
  assert.deepEqual([m.status, m.json], [403, { error: '工作流桥无权访问这个接口' }]);
  const e = await a.request('POST', '/flow/echo', { token: MCP, body: { x: 1 } });
  assert.deepEqual([e.status, e.json], [200, { got: { x: 1 }, source: 'mcp' }]);
  assert.deepEqual(a.calls, [['flow', '/accounts', 'mcp'], ['flow', '/flow/echo', 'mcp']]);
  // /node/ 开头的路径即使带主令牌也只给节点接口
  assert.equal((await a.request('GET', '/node/hello')).status, 401);
  assert.deepEqual(a.calls.at(-1), ['nodes', '/node/hello', TOKEN, true]);
});

test('主令牌：/ping 报运行中的入口摘要，工作流请求标明来源，未知路径 404', async (t) => {
  const a = loadAgent(t);
  const p = await a.request('GET', '/ping');
  assert.equal(p.status, 200);
  assert.equal(p.json.pid, process.pid);
  const want = crypto.createHash('sha256').update(fs.readFileSync(AGENT, 'utf8').replace(/\r\n/g, '\n')).digest('hex');
  assert.equal(p.json.build, want);
  assert.equal(p.headers['cache-control'], 'no-store');
  assert.equal((await a.request('POST', '/flow/echo', { body: { y: 2 } })).json.source, 'client');
  assert.equal((await a.request('POST', '/flow/echo', { body: {}, headers: { 'x-vpsc-window': '1' } })).json.source, 'window-header');
  const nf = await a.request('GET', '/no-such-route');
  assert.deepEqual([nf.status, nf.json], [404, { error: 'not found' }]);
  // 请求体不是 JSON：路由出错按 500 回，不把进程弄崩
  assert.equal((await a.request('POST', '/flow/echo', { body: '{坏' })).status, 500);
  assert.equal((await a.request('GET', '/ping')).status, 200);
});

test('文件接口限定在主目录里：列目录、建目录、下载，越界和非法名字被拒', async (t) => {
  const a = loadAgent(t);
  fs.mkdirSync(path.join(a.home, 'work'));
  fs.writeFileSync(path.join(a.home, 'work', '成片 1.mp4'), 'video-bytes');
  fs.writeFileSync(path.join(a.home, 'work', '.vpsc-upload-123'), 'half');
  fs.writeFileSync(path.join(a.home, 'a.txt'), 'A');

  const root = await a.request('GET', '/fs/list');
  assert.equal(root.status, 200);
  assert.deepEqual([root.json.path, root.json.rel], [a.home, '~']);
  const names = root.json.items.map((x) => [x.name, x.dir]);
  assert.ok(names.findIndex(([n]) => n === 'work') < names.findIndex(([n]) => n === 'a.txt'), '目录排在文件前');
  const work = await a.request('GET', '/fs/list?path=work');
  assert.equal(work.json.rel, '~/work');
  assert.deepEqual(work.json.items.map((x) => [x.name, x.size]), [['成片 1.mp4', 11]], '上传临时文件不列出');

  const out = await a.request('GET', '/fs/list?path=' + encodeURIComponent(path.dirname(a.home)));
  assert.deepEqual([out.status, out.json.error], [403, '路径超出允许的目录']);
  assert.equal((await a.request('GET', '/fs/list?path=..')).status, 403);
  assert.equal((await a.request('GET', '/fs/list?path=nope')).status, 404);

  const dl = await a.request('GET', '/fs/download?path=' + encodeURIComponent('work/成片 1.mp4'));
  assert.equal(dl.status, 200);
  assert.equal(dl.buf.toString(), 'video-bytes');
  assert.equal(dl.headers['content-disposition'], "attachment; filename*=UTF-8''" + encodeURIComponent('成片 1.mp4'));
  assert.deepEqual([(await a.request('GET', '/fs/download?path=work')).status], [400]);

  assert.equal((await a.request('POST', '/fs/mkdir', { body: { dir: 'work', name: '新目录' } })).status, 200);
  assert.ok(fs.statSync(path.join(a.home, 'work', '新目录')).isDirectory());
  for (const name of ['..', '.', '', 'a/b', 'x'.repeat(256)])
    assert.equal((await a.request('POST', '/fs/mkdir', { body: { dir: 'work', name } })).status, 400, JSON.stringify(name));
  assert.ok((await a.request('POST', '/fs/mkdir', { body: { dir: 'work', name: '新目录' } })).status >= 400, '已存在');
  assert.equal((await a.request('POST', '/fs/mkdir', { body: { dir: '..', name: 'x' } })).status, 403);
});

test('账号：列出各槽位登录状态（跳过保留名），新建账号目录并校验名字', async (t) => {
  const a = loadAgent(t);
  const b = path.join(a.home, '.claude-b');
  fs.mkdirSync(b);
  fs.writeFileSync(path.join(b, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'x', subscriptionType: 'max', expiresAt: 5 } }));
  fs.writeFileSync(path.join(b, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'b@example.com', displayName: 'B' } }));
  for (const skip of ['.claude-test', '.claude-bad name']) fs.mkdirSync(path.join(a.home, skip));
  const r = await a.request('GET', '/accounts');
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.accounts.map((x) => [x.slot, x.dir, x.loggedIn, x.email, x.subscription]), [
    ['default', '~' + path.sep + '.claude', false, null, null],
    ['b', '~' + path.sep + '.claude-b', true, 'b@example.com', 'max'],
  ]);

  assert.deepEqual((await a.request('POST', '/accounts', { body: { name: 'c_1' } })).json, { ok: true, slot: 'c_1' });
  assert.ok(fs.statSync(path.join(a.home, '.claude-c_1')).isDirectory());
  for (const name of ['default', 'test', 'a b', '../x', '', undefined])
    assert.equal((await a.request('POST', '/accounts', { body: { name } })).status, 400, String(name));
  assert.equal((await a.request('GET', '/usage?slot=../x')).status, 400);
});

test('完成通知：开关钩子写进各账号的 settings.json，事件按时间过滤', async (t) => {
  const a = loadAgent(t);
  fs.mkdirSync(path.join(a.home, '.claude-b'));
  assert.equal((await a.request('GET', '/notify')).json.all, false);
  const on = await a.request('POST', '/notify', { body: { on: true } });
  assert.deepEqual(on.json.slots.map((s) => [s.slot, s.changed]), [['default', true], ['b', true]]);
  const set = JSON.parse(fs.readFileSync(path.join(a.home, '.claude-b', 'settings.json'), 'utf8'));
  assert.ok(set.hooks.Stop[0].hooks[0].command.includes(path.join(a.home, 'vps-console', 'notify-hook.js')));
  assert.equal((await a.request('GET', '/notify')).json.all, true);

  assert.deepEqual((await a.request('GET', '/events?since=0')).json.list, []);
  fs.writeFileSync(path.join(a.conf, 'events.jsonl'), [{ t: 100, ev: 'Stop' }, { t: 200, ev: 'Notify' }].map((e) => JSON.stringify(e)).join('\n') + '\n半行');
  assert.deepEqual((await a.request('GET', '/events?since=150')).json.list, [{ t: 200, ev: 'Notify' }]);
  assert.equal((await a.request('GET', '/events')).json.list.length, 2);
});

test('/sync/ 交给同步模块处理，它不认的再落到 404；交接目录不能出主目录', async (t) => {
  const seen = [];
  const a = loadAgent(t, { sync: { async handle(req, res, p, M, q, send) {
    seen.push([p, M, q.get('x')]);
    if (p !== '/sync/info') return false;
    send(res, 200, { installed: false });
    return true;
  } } });
  assert.deepEqual((await a.request('GET', '/sync/info?x=1')).json, { installed: false });
  assert.equal((await a.request('GET', '/sync/other')).status, 404);
  assert.deepEqual(seen, [['/sync/info', 'GET', '1'], ['/sync/other', 'GET', null]]);

  const h = await a.request('GET', '/handoff?dir=' + encodeURIComponent(a.home));
  assert.deepEqual([h.status, h.json.dir, h.json.exists], [200, a.home, false]);
  assert.equal((await a.request('GET', '/handoff?dir=' + encodeURIComponent(path.dirname(a.home)))).json.error, '目录要在主目录里');
  assert.equal((await a.request('GET', '/handoff?dir=' + encodeURIComponent(path.join(a.home, 'nope')))).json.error, '目录不存在');
});
