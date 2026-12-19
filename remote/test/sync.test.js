'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { Readable } = require('node:stream');
const sync = require('../sync.js');
const { VERSION, folderBody } = require('../sync-conf.js');
const { testWindow } = require('./fixtures/window.js');
const { isolatedModule } = require('./fixtures/isolated-module.js');

const device = (c) => Array(8).fill(c.repeat(7)).join('-');
const local = device('A'), remote = device('B');

function tmpHome(t) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-sync-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 }));
  return d;
}
// 假的 Syncthing 管理口：按路径回固定内容，记下收到的口令
async function fakeSyncthing(t, routes) {
  const seen = [];
  const srv = http.createServer((req, res) => {
    seen.push({ url: req.url, key: req.headers['x-api-key'] });
    const r = routes[req.url] || [404, 'not found'];
    res.writeHead(r[0], { 'content-type': typeof r[1] === 'string' ? 'text/plain' : 'application/json' });
    res.end(typeof r[1] === 'string' ? r[1] : JSON.stringify(r[1]));
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => srv.close(resolve)));
  return { port: srv.address().port, seen };
}
// 家目录换成临时目录、管理口换成假服务的 sync.js
function load(home, port) {
  return isolatedModule(require.resolve('../sync.js'), {
    os: { ...os, homedir: () => home },
    http: { ...http, request: (opts, cb) => http.request({ ...opts, port }, cb) },
  });
}
function install(home) {
  const dir = path.join(home, 'vps-console', 'sync');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'syncthing'), 'bin');
  fs.writeFileSync(path.join(dir, 'version'), 'v2.1.7\n');
}
// 调 handle：请求体是 body（Buffer / 字符串），返回 { handled, status, body }
async function route(mod, p, M = 'GET', { body = '', query = '', download } = {}) {
  let status, out;
  const req = Readable.from(body ? [Buffer.from(body)] : []);
  const handled = await mod.handle(req, {}, p, M, new URLSearchParams(query), (_, code, b) => { status = code; out = b; }, download);
  return { handled, status, body: out };
}

test('没装同步程序时 info 不连管理口，只报没装', async (t) => {
  const home = tmpHome(t);
  const srv = await fakeSyncthing(t, {});
  const r = await load(home, srv.port).info();
  assert.deepEqual(r, { installed: false, version: '', want: VERSION, client: false, running: false, id: '', error: '', home });
  assert.equal(srv.seen.length, 0);
});

test('info 带上本机生成并保存的口令查运行状态，口令保持不变', async (t) => {
  const home = tmpHome(t);
  install(home);
  const srv = await fakeSyncthing(t, { '/rest/system/status': [200, { myID: remote }] });
  const mod = load(home, srv.port);
  const r = await mod.info();
  assert.deepEqual([r.installed, r.version, r.running, r.id, r.error], [true, 'v2.1.7', true, remote, '']);
  const key = fs.readFileSync(path.join(home, '.config', 'vpsc', 'syncthing.apikey'), 'utf8').trim();
  assert.match(key, /^[A-Za-z0-9]{20,}$/);
  await mod.info();
  assert.deepEqual(srv.seen.map((s) => s.key), [key, key]);
});

test('管理口出错或没开时 info 把原因写在 error 里，不抛出', async (t) => {
  const home = tmpHome(t);
  install(home);
  const srv = await fakeSyncthing(t, { '/rest/system/status': [500, 'boom'] });
  const r = await load(home, srv.port).info();
  assert.deepEqual([r.running, r.error], [false, 'HTTP 500']);
  // 换一个没人听的端口（借一个再还掉）：连接被拒
  const deadPort = await new Promise((resolve) => {
    const s = http.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
  const d = await load(home, deadPort).info();
  assert.equal(d.running, false);
  assert.match(d.error, /ECONNREFUSED|connect/);
});

test('summary 一次取齐各文件夹状态，出错的文件夹另取最多 30 条错误', async (t) => {
  const home = tmpHome(t);
  const errors = Array.from({ length: 35 }, (_, i) => ({ path: 'f' + i, error: 'denied' }));
  const srv = await fakeSyncthing(t, {
    '/rest/config/folders': [200, [{ id: 'f1', path: '/h/a', type: 'sendreceive', paused: false, label: 'A' },
      { id: 'f2', path: '/h/b', type: 'receiveonly', paused: true, label: 'B' }, { id: 'f 3', path: '/h/c' }]],
    '/rest/db/status?folder=f1': [200, { state: 'idle', pullErrors: 0 }],
    '/rest/db/status?folder=f2': [200, { state: 'idle', pullErrors: 2 }],
    '/rest/folder/errors?folder=f2&perpage=30': [200, { errors }],
    '/rest/db/status?folder=f%203': [503, 'busy'],
  });
  const r = (await route(load(home, srv.port), '/sync/summary')).body;
  assert.equal(r.error, '');
  assert.equal(r.minFreeGB, 5);
  assert.deepEqual(r.folders.f1, { path: '/h/a', type: 'sendreceive', paused: false, label: 'A', status: { state: 'idle', pullErrors: 0 } });
  assert.equal(r.folders.f2.errors.length, 30);
  assert.equal(r.folders['f 3'].status, undefined);
  assert.ok(!srv.seen.some((s) => s.url.startsWith('/rest/folder/errors?folder=f1')), '没错误的文件夹不取错误列表');
  if (r.disk) assert.ok(r.disk.free <= r.disk.total);

  const down = await fakeSyncthing(t, { '/rest/config/folders': [503, 'starting'] });
  const bad = await route(load(home, down.port), '/sync/summary');
  assert.deepEqual([bad.status, bad.body.folders, bad.body.error], [200, {}, 'HTTP 503']);
});

test('handle 只认签名的 POST /sync/api：旧代理路径、直接访问、坏包、超大包、未签名都拒绝', async (t) => {
  const home = tmpHome(t);
  const mod = load(home, 1);
  assert.deepEqual(await route(mod, '/sync/api/rest/config/folders', 'POST'), { handled: true, status: 403, body: { error: '同步管理需要新版控制台签名' } });
  assert.equal((await route(mod, '/sync/api', 'GET')).status, 403);
  assert.equal((await route(mod, '/sync/api', 'POST', { query: 'x=1', body: '{}' })).status, 403);
  assert.deepEqual(await route(mod, '/sync/api', 'POST', { body: '{坏' }), { handled: true, status: 400, body: { error: '同步管理请求格式不对' } });
  assert.equal((await route(mod, '/sync/api', 'POST', { body: Buffer.alloc((4 << 20) + 1) })).status, 413);
  const unsigned = await route(mod, '/sync/api', 'POST', { body: JSON.stringify({ action: 'sync-manage', id: local, values: {} }) });
  assert.equal(unsigned.status, 403);
  assert.deepEqual(await route(mod, '/sync/other'), { handled: false, status: undefined, body: undefined });
  // 直接 require 进来的那份也走同样的拒绝路径
  assert.equal((await route(sync, '/sync/api/rest/system/status', 'GET')).status, 403);
});

test('handle 的 /sync/client 交给下载函数发家目录里的 Windows 版', async (t) => {
  const home = tmpHome(t);
  const files = [];
  const r = await route(load(home, 1), '/sync/client', 'GET', { download: async (_, f) => { files.push(f); } });
  assert.equal(r.handled, true);
  assert.deepEqual(files, [path.join(home, 'vps-console', 'sync', 'syncthing.exe')]);
});

test('setup 没装同步程序时报错，不生成口令和配置', (t) => {
  const home = tmpHome(t);
  assert.throws(() => load(home, 1).setup(), /没有 .*syncthing/);
  assert.ok(!fs.existsSync(path.join(home, '.config')));
});

test('createManager：列表只回 ID 和路径，查配对只回设备号和暂停，越权路径不发请求', async (t) => {
  const home = tmpHome(t);
  const sign = testWindow(home), calls = [];
  const secret = { id: 'vpsc-0123456', path: home + '/p', devices: [], label: 'x', shareKey: 'secret' };
  const request = async (method, r) => {
    calls.push(method + ' ' + r);
    if (r === '/rest/system/status') return { status: 200, body: { myID: remote } };
    if (r === '/rest/config/folders') return { status: 200, body: [secret] };
    if (r === '/rest/config/devices/' + local) return { status: 200, body: { deviceID: local, paused: true, name: 'pc', addresses: ['tcp://x'] } };
    return { status: 404, body: '' };
  };
  const manage = sync.createManager({ home, conf: home, request });
  const pack = (method, p, body = null, target = remote) => sign({ action: 'sync-manage', id: local, values: { remote: target, method, path: p, body } });
  assert.deepEqual(await manage(pack('GET', '/rest/config/folders')), [{ id: 'vpsc-0123456', path: home + '/p' }]);
  assert.deepEqual(await manage(pack('GET', '/rest/config/devices/' + local)), { deviceID: local, paused: true });
  calls.length = 0;
  for (const p of ['/rest/system/shutdown', '/rest/config/devices/' + remote, '/rest/config', '/rest/db/browse?folder=x'])
    await assert.rejects(manage(pack('POST', p)), { status: 403 }, p);
  await assert.rejects(manage(pack('GET', '/rest/config/folders', {})), { status: 403 }, 'GET 不能带请求体');
  assert.deepEqual(calls, [], '被拒的请求一条都没发到管理口');
  // VPS 设备号对不上：要求重连核对
  await assert.rejects(manage(pack('GET', '/rest/config/folders', null, device('C'))), { status: 409 });
  // 建文件夹的请求体必须和固定模板一致
  const doc = folderBody('vpsc-0123456', '项目', home + '/p', 'receiveonly', { local, remote }, 'remote');
  await assert.rejects(manage(pack('PUT', '/rest/config/folders/vpsc-0123456', { ...doc, paused: false })), { status: 403 });
});
