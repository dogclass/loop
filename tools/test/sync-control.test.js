'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { testWindow } = require('../../remote/test/fixtures/window.js');
const { partialWrite } = require('../../remote/test/fixtures/partial-write.js');
const { isolatedModule } = require('../../remote/test/fixtures/isolated-module.js');
const sync = require('../../remote/sync.js');
const { folderBody, checkLocked } = require('../../remote/sync-conf.js');
const localSync = require('../../local/sync.js');

const device = c => Array(8).fill(c.repeat(7)).join('-');
const local = device('A'), remote = device('B'), other = device('C');
const id = 'vpsc-0123456', folder = '/rest/config/folders/' + id, peer = '/rest/config/devices/' + local;

function syncFiles(t, pc) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-sync-files-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, pc ? 'sync' : '.config/vpsc');
  const key = path.join(dir, pc ? 'apikey' : 'syncthing.apikey');
  const config = path.join(dir, pc ? 'home/config.xml' : 'syncthing/config.xml');
  const bin = path.join(home, pc ? 'sync/syncthing.exe' : 'vps-console/sync/syncthing');
  fs.mkdirSync(path.dirname(config), { recursive: true });
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, 'fixture');
  fs.writeFileSync(key, '旧的无效口令', { mode: 0o600 });
  fs.writeFileSync(config, '<configuration><gui tls="true"></gui><options></options><folder label="中文"/></configuration>', { mode: 0o600 });
  return { home, key, config };
}

test('VPS 同步口令和配置写到一半失败不报锁定成功，重试保留口令换行和私有权限', async t => {
  const { home, key, config } = syncFiles(t, false), logs = [];
  const { setup } = isolatedModule(require.resolve('../../remote/sync.js'), {
    os: { homedir: () => home },
  }, { console: { log: s => logs.push(s) } });
  await partialWrite(t, key, () => assert.throws(setup, /管理口令保存失败/));
  await partialWrite(t, config, () => assert.throws(setup, /配置保存失败/));
  assert.deepEqual(logs, []);
  const k = fs.readFileSync(key, 'utf8');
  assert.match(k, /^[A-Za-z0-9]{20,}\n$/);
  setup();
  assert.match(logs[0], /配置已锁定/);
  const xml = fs.readFileSync(config, 'utf8');
  assert.deepEqual(checkLocked(xml, { gui: 8384, listen: 22000 }), []);
  assert.ok(xml.includes('<apikey>' + k.trim() + '</apikey>'));
  assert.match(xml, /中文/);
  if (process.platform !== 'win32') for (const f of [key, config]) assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  setup();
  assert.match(logs[1], /已是锁定状态/);
});

test('本机同步写口令或 XML 失败不启动进程，重试用已落盘的无换行口令启动', async t => {
  const { home, key, config } = syncFiles(t, true);
  const { EventEmitter } = require('node:events'), { Readable } = require('node:stream');
  const tun = { remote: {} }, launched = [];
  let tick;
  const engine = isolatedModule(require.resolve('../../local/sync.js'), {
    '../remote/sync-conf.js': { ...require('../../remote/sync-conf.js'),
      SHA: { windowsExe: require('node:crypto').createHash('sha256').update('fixture').digest('hex') } },
    http: { request(opts, reply) {
      if (!launched.length) throw Error('未运行');
      const req = new EventEmitter();
      req.end = () => reply(Object.assign(Readable.from([JSON.stringify({ myID: local })]), { statusCode: 200 }));
      return req;
    } },
    child_process: { spawn() {
      launched.push(fs.readFileSync(config, 'utf8'));
      tun.remote = null; // 只验证启动，不继续配对
      return new EventEmitter();
    } },
  }, { setInterval(fn) { tick = fn; }, setTimeout(fn, ms) { if (ms === 500) fn(); } })({
    STATE_DIR: home, getCfg: () => ({ local: { syncGui: 456, syncListen: 789 } }), log() {}, tun,
    fwdProc: () => ({ s: { state: 'up' } }), agentReq: async () => ({ running: true, installed: true, client: true, id: remote }),
  });
  for (const [file, error] of [[key, /管理口令保存失败/], [config, /配置保存失败/]]) {
    await partialWrite(t, file, async () => {
      await tick();
      assert.match(engine.state().err, error);
      assert.equal(engine.state().state, 'error');
      assert.equal(launched.length, 0);
    });
  }
  const k = fs.readFileSync(key, 'utf8');
  assert.match(k, /^[A-Za-z0-9]{20,}$/);
  await tick();
  assert.equal(launched.length, 1);
  assert.equal(engine.state().localId, local);
  assert.deepEqual(checkLocked(launched[0], { gui: 456, listen: 789 }), []);
  assert.ok(launched[0].includes('<apikey>' + k + '</apikey>'));
  assert.match(launched[0], /中文/);
});

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-sync-auth-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const home = fs.realpathSync(dir).replace(/\\/g, '/'), sign = testWindow(dir);
  const calls = [], state = { device: { deviceID: local, paused: false }, folder: null };
  const request = async (method, route, body) => {
    calls.push({ method, route, body });
    if (method === 'GET') {
      if (route === '/rest/system/status') return { status: 200, body: { myID: remote } };
      if (route === peer) return { status: state.device ? 200 : 404, body: state.device };
      if (route === folder) return state.read || { status: state.folder ? 200 : 404, body: state.folder };
      if (route === '/rest/config/folders') return { status: 200, body: state.folder ? [state.folder] : [] };
      if (route === '/rest/db/ignores?folder=' + id) return { status: 200, body: { ignore: ['*.tmp'], error: '' } };
    }
    if (state.failure) return state.failure;
    if (method === 'PUT' && route === folder) state.folder = body;
    if (method === 'PATCH' && route === folder) Object.assign(state.folder, body);
    return { status: 204, body: '' };
  };
  const manage = sync.createManager({ home, conf: dir, request });
  const packet = (method, route, body, target = remote) =>
    sign({ action: 'sync-manage', id: local, values: { remote: target, method, path: route, body: body ?? null } });
  const call = (...args) => manage(packet(...args));
  const doc = folderBody(id, '项目', home + '/project', 'receiveonly', { local, remote }, 'remote');
  return { manage, packet, call, doc, state, calls, home, sign };
}

test('同步管理拒绝未签名、改包、重放、错误设备和原始 REST 代理', async t => {
  const { manage, packet, calls } = fixture(t);
  const b = packet('GET', peer);
  await assert.rejects(manage({ ...b, windowProof: undefined }), { status: 403 });
  await assert.rejects(manage({ ...b, values: { ...b.values, method: 'DELETE' } }), { status: 403 });
  await assert.rejects(manage({ ...b, id: other }), { status: 403 });
  assert.equal(calls.length, 0);
  assert.equal((await manage(b)).deviceID, local);
  await assert.rejects(manage(b), { status: 403 });
  await assert.rejects(manage(packet('GET', peer, null, other)), { status: 409 });
  let status;
  const handled = await sync.handle({}, {}, '/sync/api/rest/config', 'POST', new URLSearchParams(), (_, code) => { status = code; });
  assert.equal(handled, true);
  assert.equal(status, 403);
});

test('即便请求有签名也只允许同步页操作、固定配对和受管目录', async t => {
  const { call, doc, state, calls, home } = fixture(t);
  const bad = [
    ['GET', '/rest/config'], ['POST', '/rest/system/shutdown'], ['PATCH', '/rest/config/options', { listenAddresses: ['default'] }],
    ['GET', '/rest/config/devices/' + other], ['GET', '/rest/config/folders/../options'],
    ['PATCH', peer, { paused: false, addresses: ['tcp://example.invalid'] }],
    ['PUT', peer, { deviceID: local, name: 'test', addresses: ['dynamic'], autoAcceptFolders: true }],
    ['GET', '/rest/db/ignores?folder=' + id + '&folder=else'],
    ['PUT', folder, { ...doc, paused: false }], ['PUT', folder, { ...doc, id: 'other' }],
    ['PUT', folder, { ...doc, devices: [{ deviceID: remote }, { deviceID: other }] }],
    ['PUT', folder, { ...doc, versioning: { type: 'external', params: { command: 'other' } } }],
    ...['/.config/work', '/snap/work', '/vps-console', '/project/../../outside', '/../outside'].map(s =>
      ['PUT', folder, { ...doc, path: home + s }]),
  ];
  for (const args of bad) await assert.rejects(call(...args), { status: 403 }, args[1]);
  state.folder = { ...doc };
  for (const args of [
    ['PATCH', folder, { path: home + '/other' }], ['PATCH', folder, { type: 'receiveencrypted' }],
    ['POST', '/rest/db/override?folder=' + id],
    ['POST', '/rest/db/ignores?folder=' + id, { ignore: ['#include ../private'] }],
    ['POST', '/rest/folder/versions?folder=' + id, { '../outside': '2026-01-02T01:02:03Z' }],
  ]) await assert.rejects(call(...args), { status: 403 });
  state.folder = { ...doc, paused: false };
  await assert.rejects(call('DELETE', folder), { status: 403 });
  state.folder = { ...doc, devices: [{ deviceID: remote }, { deviceID: other }] };
  await assert.rejects(call('DELETE', folder), { status: 403 });
  state.folder = { ...doc, path: home + '/.ssh' };
  await assert.rejects(call('PATCH', folder, { paused: false }), { status: 403 });
  assert.deepEqual(calls.filter(c => c.method !== 'GET'), []);
});

test('内部调用签名后配对并建暂停文件夹，只有精确查询的缺项当作不存在', async t => {
  const { manage, call, state, doc, sign, calls } = fixture(t);
  const pair = () => ({ local, remote });
  const agentReq = async (route, { method, body }) => {
    assert.equal(route, '/sync/api');
    assert.equal(method, 'POST');
    return { ok: true, value: await manage(JSON.parse(JSON.stringify(body))) };
  };
  const rest = localSync.remoteRest({ pair, sign: b => sign(b).windowProof, agentReq });
  state.device = null;
  assert.equal(await rest('GET', peer), null);
  const deviceBody = { deviceID: local, name: 'PC', addresses: ['dynamic'], compression: 'metadata', autoAcceptFolders: false, paused: false };
  await rest('PUT', peer, deviceBody);
  state.device = deviceBody;
  assert.equal(await rest('GET', folder), null);
  for (const read of [{ status: 200, body: null }, { status: 204, body: null }, { status: 201, body: {} }]) {
    state.read = read;
    await assert.rejects(rest('GET', folder), /响应无效/);
  }
  delete state.read;
  await rest('PUT', folder, doc);
  await assert.rejects(rest('PATCH', folder, { paused: false }, doc.path + '-else'), { status: 409 });
  assert.equal(state.folder.paused, true);
  assert.deepEqual(await rest('GET', '/rest/config/folders'), [{ id, path: doc.path }]);
  await rest('POST', '/rest/db/ignores?folder=' + id, { ignore: ['*.tmp'] });
  assert.deepEqual((await rest('GET', '/rest/db/ignores?folder=' + id)).ignore, ['*.tmp']);
  await rest('PATCH', folder, { type: 'sendreceive', label: '已改' });
  await rest('PATCH', folder, { paused: false });
  assert.equal((await rest('GET', folder)).label, '已改');
  assert.equal(state.folder.paused, false);
  assert.ok(calls.some(c => c.route === peer && c.method === 'PUT'));
  state.failure = { status: 500, body: 'no such file' };
  await assert.rejects(call('POST', '/rest/db/scan?folder=' + id), { status: 500 });
  const legacy = localSync.remoteRest({ pair, sign: b => sign(b).windowProof, agentReq: async () => {
    throw Object.assign(Error('HTTP 404'), { status: 404 });
  } });
  await assert.rejects(legacy('GET', folder), /更新.*服务端/);
  await assert.rejects(legacy('PATCH', folder, { paused: false }), /更新.*服务端/);
});

test('文件夹根、规则和还原文件的任何一级链接都阻止管理请求，正常文件可找回', async t => {
  const { call, doc, state, calls, home } = fixture(t);
  let link;
  t.mock.method(fs.promises, 'lstat', async p => ({
    isSymbolicLink: () => p === path.join(home, link),
    isDirectory: () => true,
  }));
  for (link of ['project', 'project/.stignore']) await assert.rejects(call('PUT', folder, doc), { status: 403 });
  state.folder = doc;
  const restore = () => call('POST', '/rest/folder/versions?folder=' + id, { 'output/file': '2026-01-02T01:02:03Z' });
  for (link of ['project/output', 'project/output/file', 'project/.stversions', 'project/.stversions/output'])
    await assert.rejects(restore(), { status: 403 });
  assert.equal(calls.filter(c => c.method !== 'GET').length, 0);
  link = 'elsewhere';
  await restore();
  assert.equal(calls.at(-1).method, 'POST');
});

test('主循环只在已连接时恢复一次，断线、切换隧道或本机换号时重新核对', async t => {
  const { manage, home, sign } = fixture(t);
  const file = require.resolve('../../local/sync.js'), load = require('node:module').createRequire(file);
  const { EventEmitter } = require('node:events'), { Readable } = require('node:stream');
  const mod = {}, tun = { remote: {} }, retries = [];
  let tick, connected = false, lid = local, oldServer = false;
  const http = { request(opts, reply) {
    const req = new EventEmitter();
    req.end = () => {
      assert.equal(opts.method, 'GET');
      const payload = {
        '/rest/system/status': { myID: lid },
        ['/rest/config/devices/' + remote]: { deviceID: remote, addresses: ['tcp://127.0.0.1:123'] },
        '/rest/config/devices': [],
        '/rest/system/connections': { connections: { [remote]: { connected } } },
      }[opts.path];
      assert.ok(payload, opts.path);
      reply(Object.assign(Readable.from([JSON.stringify(payload)]), { statusCode: 200 }));
    };
    return req;
  } };
  const mocks = {
    fs: { readFileSync: () => 'X'.repeat(32) }, http,
    './sync-folders.js': ({ ids }) => ({ resumePending: async () => retries.push(ids()) }),
  };
  require('node:vm').compileFunction(fs.readFileSync(file, 'utf8'),
    ['module', 'require', 'setInterval', 'setTimeout'], { filename: file })(
    mod, name => mocks[name] || load(name), fn => { tick = fn; }, () => {});
  const engine = mod.exports({
    STATE_DIR: home, getCfg: () => ({ local: { syncFwd: 123, syncGui: 456 } }), log() {}, tun,
    fwdProc: () => ({ s: { state: 'up' }, sync() {} }), sign: b => sign(b).windowProof,
    agentReq: async (route, { body } = {}) => {
      if (route === '/sync/info') return { id: remote, home, running: true, installed: true, client: true };
      assert.equal(route, '/sync/api');
      if (oldServer) throw Object.assign(Error('旧服务'), { status: 404 });
      return { ok: true, value: await manage(JSON.parse(JSON.stringify(body))) };
    },
  });
  await tick();
  assert.equal(engine.state().state, 'connecting');
  assert.equal(retries.length, 0);
  connected = true;
  await tick(); await tick();
  assert.equal(engine.state().state, 'up');
  assert.deepEqual(retries, [{ local, remote, home }]);
  connected = false;
  await tick();
  connected = true;
  await tick();
  assert.equal(retries.length, 2);
  oldServer = true;
  tun.remote = {};
  await tick();
  assert.match(engine.state().err, /更新.*服务端/);
  assert.equal(engine.state().connected, false);
  oldServer = false;
  lid = other;
  await tick();
  assert.equal(engine.state().localId, '');
  assert.equal(retries.length, 2);
  lid = local;
  await tick();
  assert.equal(retries.length, 3);
});
