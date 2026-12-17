'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const gate = require('../gate.js');

const key = crypto.randomBytes(32);
const req = (url, cookie, host = 'localhost:17681') => ({ method: 'GET', url, headers: { host, cookie } });
test('门卫换票清理 URL，保留终端参数，每个服务单独发 cookie', () => {
  for (const port of [7681, 6081, 6080]) {
    const vt = gate.sign(key, port, 'visit', 60000);
    const r = gate.authorize(key, port, req('/?arg=a&vt=' + vt + '&arg=b'));
    assert.equal(r.status, 302);
    assert.equal(r.location, '/?arg=a&arg=b');
    assert.match(r.cookie, new RegExp('^vpsc_gate_' + port + '=.*; HttpOnly; SameSite=Strict'));
    const cookie = r.cookie.split(';')[0];
    assert.equal(gate.authorize(key, port, req('/', cookie)).status, 200);
    assert.equal(gate.authorize(key, port, req('/ws', cookie), true).status, 200);
    for (const bad of [req('/'), req('/ws', cookie + 'x'), req('/ws', cookie, 'example.org')]) {
      assert.equal(gate.authorize(key, port, bad, true).status, 403);
      assert.equal(gate.authorize(key, port, bad).status, 403);
    }
    assert.equal(gate.authorize(key, port, req('/ws?vt=' + vt), true).status, 403);
  }
});

test('拒绝过期、错服务、篡改、把入口票当 cookie 和外站跳转', () => {
  const vt = gate.sign(key, 7681, 'visit', 60000);
  for (const invalid of [gate.sign(key, 7681, 'visit', -1), gate.sign(key, 6080, 'visit', 60000), vt + '0']) {
    assert.equal(gate.authorize(key, 7681, req('/?vt=' + invalid)).status, 403);
  }
  assert.equal(gate.authorize(key, 7681, req('/', 'vpsc_gate_7681=' + vt)).status, 403);
  assert.equal(gate.authorize(key, 7681, req('/', 'vpsc_gate_7681=' + gate.sign(key, 7681, 'session', -1))).status, 403);
  assert.equal(gate.authorize(key, 7681, req('/', 'vpsc_gate_7681=' + gate.sign(key, 6081, 'session', 60000)), true).status, 403);
  assert.equal(gate.authorize(key, 7681, req('/a/..//elsewhere?vt=' + vt)).status, 403);
});

const http = require('node:http');
const { once } = require('node:events');
const wire = require('./fixtures/http-wire.js');
const browserProxy = require('../../local/browser-proxy.js');

test('本机代理经主令牌 CONNECT 换票，HTTP 和 WS 只收到本服务 cookie，后端收不到凭据', async (t) => {
  const backend = http.createServer((r, res) => { observed.push(r.headers); res.end('terminal'); });
  const observed = [];
  backend.on('upgrade', (r, socket) => {
    observed.push(r.headers);
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\nframe');
  });
  const terminal = gate.createGate(key, 7681, '/test-backend');
  const agent = http.createServer();
  agent.on('connect', gate.browserConnect.bind(null, new Map([['ttyd:80', terminal]]), (token) => token === 'master'));
  const opts = { service: 'ttyd', port: 17681, uiPort: 3900, wbPort: 13001,
    auth: { hostname: 'console.localhost', authorized: (r) => (r.headers.cookie || '').includes('window=valid') },
    upstream: () => ({ port: 7690, token: 'master', remote: 'same' }),
    issueTicket: async () => gate.sign(key, 7681, 'visit', 60000),
  };
  const local = browserProxy(opts);
  const request = http.request;
  // 只替换建连方式。两端的 HTTP 请求、响应、升级和复用均走正式处理器。
  t.mock.method(http, 'request', function (options, callback) {
    const server = options.socketPath === '/test-backend' ? backend : options.method === 'CONNECT' ? agent : null;
    if (!server) return request(options, callback);
    return request({ ...options, agent: undefined, createConnection: () => wire.connect(server) }, callback);
  });
  t.after(() => local.disconnect());
  async function get(path, cookie, headers = {}) {
    const req = request({ createConnection: () => wire.connect(local.server), path,
      headers: { host: 'console.localhost:17681', cookie, ...headers } });
    req.end();
    const [res] = await once(req, 'response');
    let body = '';
    for await (const chunk of res) body += chunk;
    return { status: res.statusCode, headers: res.headers, body };
  }
  assert.equal((await get('/_vpsc/open/', 'none')).status, 401);
  // 本机认证过、浏览器没门卫 cookie（会话 30 分钟过期后终端断线重连就是这样）：本机代理用自己换的会话，不用重开页面
  const again = await get('/', 'window=valid');
  assert.equal(again.status, 200);
  assert.equal(again.body, 'terminal');
  const first = await get('/_vpsc/open/?arg=agy&arg=work', 'window=valid', {
    'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'navigate', referer: 'http://console.localhost:13001/',
  });
  assert.equal(first.status, 302);
  assert.equal(first.headers.location, '/?arg=agy&arg=work');
  const cookie = first.headers['set-cookie'][0].split(';')[0] + '; window=valid; vpsc_gate_6081=other';
  const page = await get(first.headers.location, cookie);
  assert.equal(page.body, 'terminal');
  const ws = request({ createConnection: () => wire.connect(local.server), path: '/ws',
    headers: { host: 'console.localhost:17681', cookie, connection: 'Upgrade', upgrade: 'websocket' } });
  ws.end();
  const [res, socket, head] = await once(ws, 'upgrade');
  assert.equal(res.statusCode, 101);
  assert.equal(head.toString() || (await once(socket, 'data'))[0].toString(), 'frame');
  socket.destroy();
  assert.equal(observed.length, 3);
  for (const headers of observed) {
    assert.equal(headers.cookie, undefined);
    assert.equal(headers['x-vpsc-token'], undefined);
  }
});

test('新控制台访问旧 agent 时提示更新服务端', async () => {
  const local = browserProxy({ service: 'stream', port: 16081, uiPort: 3900,
    auth: { hostname: 'localhost', authorized: () => true }, upstream: () => ({ remote: 'test' }),
    issueTicket: async () => { throw Object.assign(new Error('not found'), { status: 404 }); },
  });
  const request = http.request({ createConnection: () => wire.connect(local.server), path: '/_vpsc/open/', headers: { host: 'localhost:16081' } });
  request.end();
  const [res] = await once(request, 'response');
  let body = '';
  for await (const chunk of res) body += chunk;
  assert.equal(res.statusCode, 502);
  assert.match(body, /请更新 VPS 服务端/);
  local.disconnect();
});

test('同一 CONNECT 隧道内的下一个 HTTP 请求重新验票；伪造令牌和内部目标被拒', async () => {
  const srv = http.createServer();
  const targets = new Map([['ttyd:80', gate.createGate(key, 7681, '/unused')]]);
  srv.on('connect', gate.browserConnect.bind(null, targets, (token) => token === 'master'));
  async function tunnel(target, token, following = '') {
    const socket = wire.connect(srv);
    const chunks = [];
    socket.on('data', (chunk) => chunks.push(chunk.toString()));
    const data = once(socket, 'data');
    socket.write('CONNECT ' + target + ' HTTP/1.1\r\nHost: localhost\r\nx-vpsc-token: ' + token + '\r\n\r\n' + following);
    await data;
    return [socket, chunks];
  }
  for (const [target, token] of [['ttyd:80', 'mcp'], ['127.0.0.1:6085', 'master']]) {
    const [socket, response] = await tunnel(target, token);
    assert.match(response.join(''), /403 Forbidden/);
    socket.destroy();
  }
  const vt = gate.sign(key, 7681, 'visit', 60000);
  const [socket, response] = await tunnel('ttyd:80', 'master', 'GET /?vt=' + vt + ' HTTP/1.1\r\nHost: localhost\r\n\r\n');
  assert.match(response.join(''), /200 Connection Established/);
  socket.write('GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n');
  await once(socket, 'end');
  assert.match(response.join(''), /302 Found[\s\S]*403 Forbidden/);
});

test('首次启动仅创建私有门卫密钥，重启沿用，权限异常时拒绝读取', { skip: process.platform === 'win32' }, (t) => {
  const fs = require('node:fs');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'vpsc-gate-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const first = gate.loadKey(dir);
  assert.equal(first.length, 32);
  assert.deepEqual(gate.loadKey(dir), first);
  const file = path.join(dir, 'gate.key');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  fs.chmodSync(file, 0o644);
  assert.throws(() => gate.loadKey(dir), /权限/);
});
