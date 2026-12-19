'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Readable, Writable } = require('node:stream');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { agentServer } = require('./fixtures/agent-http.js');

function tempHome(t) {
  // native 才会展开 Windows 8.3 短名（C:\Users\ABCDEF~1），与 agent 的 realInside 口径一致。
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-maint-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

test('安装更新超过 15 分钟只提示继续等，普通组件仍然按时停掉', async t => {
  const file = require.resolve('../ops.js'), load = require('node:module').createRequire(file);
  const procs = [], timers = [], kills = [], mod = {};
  function spawn(exe, args) {
    const p = Object.assign(new EventEmitter(), { exe, args, pid: 41 + procs.length,
      stdout: new EventEmitter(), stderr: new EventEmitter() });
    procs.push(p);
    return p;
  }
  const timer = (fire, ms) => { const h = { fire, ms, unref() {} }; if (ms === 15 * 60e3) timers.push(h); return h; };
  require('node:vm').compileFunction(fs.readFileSync(file, 'utf8'), ['module', 'require', 'process', 'setTimeout', 'clearTimeout'])(
    mod, key => key === 'child_process' ? { spawn } : load(key),
    { env: {}, kill: (...args) => kills.push(args) }, timer, h => { h.cleared = true; });
  const handle = mod.exports({ HOME: tempHome(t), run: async () => ({ code: 0, stdout: '', stderr: '' }) });
  async function call(route, body) {
    let reply;
    await handle(route, body ? 'POST' : 'GET', new URLSearchParams(), () => body,
      (_, status, data) => { assert.equal(status, 200); reply = data; });
    return reply;
  }
  assert.equal((await call('/maint', { action: 'updates' })).ok, true);
  assert.match(procs[0].args[1], /harden\.sh" --updates$/);
  assert.equal(timers[0].ms, 15 * 60e3);
  timers[0].fire();
  assert.deepEqual(kills, []);
  const job = (await call('/maint')).jobs.updates;
  assert.equal(job.done, false);
  assert.match(job.log, /继续等/);
  await assert.rejects(call('/maint', { action: 'updates' }), /上一次还没跑完/);
  procs[0].emit('close', 0);
  assert.equal((await call('/maint')).jobs.updates.done, true);
  assert.equal(timers[0].cleared, true);
  await call('/components', { name: 'claude' });
  timers[1].fire();
  assert.deepEqual(kills, [[-procs[1].pid, 'SIGTERM']]);
  procs[1].emit('close', 1);
});

test('下载无读取权限时返回 403，传输途中出错只断当前响应，下一次下载完整', async t => {
  const home = tempHome(t), conf = path.join(home, '.config', 'vpsc');
  fs.mkdirSync(conf, { recursive: true });
  const bytes = Buffer.from('正常内容');
  for (const file of ['拒读', '中断', '正常']) fs.writeFileSync(path.join(home, file), bytes);
  let closed = 0;
  const open = async (file, flags) => {
    if (file === path.join(home, '拒读')) throw Object.assign(Error('EACCES'), { code: 'EACCES' });
    if (file === path.join(home, '中断')) return {
      stat: () => ({ size: 200, isFile: () => true }),
      createReadStream: () => new Readable({ read() { this.push('半截'); this.destroy(Error('读取中断')); } }),
      close: () => { closed++; },
    };
    return fs.promises.open(file, flags);
  };
  const server = agentServer({ home, conf, mocks: {
    fs: { ...fs, promises: { ...fs.promises, open } },
    './workbench.js': Object.assign(() => ({}), { realInside: require('../workbench.js').realInside }),
    './ops.js': () => async () => false,
  } });
  const get = name => new Promise((resolve, reject) => {
    const req = Object.assign(Readable.from([]), { url: '/fs/download?path=' + encodeURIComponent(name), method: 'GET',
      headers: { 'x-vpsc-token': 'main' }, complete: true });
    const body = [];
    const res = new Writable({ write(c, _, cb) { body.push(c); cb(); } });
    res.writeHead = (status, headers) => { res.headersSent = true; res.status = status; res.headers = headers; };
    res.once('close', () => resolve({ status: res.status, headers: res.headers, body: Buffer.concat(body), finished: res.writableFinished }));
    req.once('error', reject);
    server.emit('request', req, res);
    req.resume();
  });
  const denied = await get('拒读');
  assert.equal(denied.status, 403);
  assert.match(JSON.parse(denied.body).error, /权限/);
  const partial = await get('中断');
  assert.equal(partial.finished, false);
  const good = await get('正常');
  assert.equal(closed, 1);
  assert.equal(good.status, 200);
  assert.equal(good.finished, true);
  assert.equal(good.headers['content-length'], bytes.length);
  assert.deepEqual(good.body, bytes);
});

// #9 之后原始 REST 流转发已删：本机不再有 proxyLocal，VPS 的 /sync/api/* 直接 403；
// 仍在转发的是签名管理接口（经 rest() 读完上游再回 JSON），/sync/client 走 agent 的 download（上一条已测断流）。
test('同步不再原样转发 REST；签名管理接口遇上游断流回 502 不崩，正常响应完整', async t => {
  const home = tempHome(t);
  const { testWindow } = require('./fixtures/window.js');
  const sign = testWindow(path.join(home, '.config', 'vpsc'));
  const device = c => Array(8).fill(c.repeat(7)).join('-');
  const local = device('A'), remote = device('B'), peer = '/rest/config/devices/' + local;
  let broken = false, requests = 0;
  const upstream = { '/rest/system/status': { myID: remote }, [peer]: { deviceID: local, paused: false } };
  const mocks = {
    os: { ...os, homedir: () => home },
    http: { request(options, callback) {
      requests++;
      return new Writable({ final(done) {
        const text = JSON.stringify(upstream[options.path] ?? null);
        // 正常响应拆成两段，核对读完整个流才解析。
        const up = broken ? new Readable({ read() { this.destroy(Error('上游断流')); } }) : Readable.from([text.slice(0, 5), text.slice(5)]);
        callback(Object.assign(up, { statusCode: 200, headers: { 'content-type': 'application/json' } }));
        done();
      } });
    } },
    './sync-folders.js': () => ({}),
  };
  const loadModule = file => {
    const load = require('node:module').createRequire(file), mod = {};
    require('node:vm').compileFunction(fs.readFileSync(file, 'utf8'), ['module', 'require', 'setInterval', 'setTimeout'])(
      mod, key => mocks[key] || load(key), () => {}, () => {});
    return mod.exports;
  };
  const localSync = loadModule(require.resolve('../../local/sync.js'))({ STATE_DIR: home, fwdProc: () => ({}), getCfg: () => ({ local: {} }) });
  assert.equal(localSync.proxyLocal, undefined, '本机不再提供原始 REST 代理');
  const sync = loadModule(require.resolve('../sync.js'));
  const call = async (p, M, body) => {
    let reply;
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
    const handled = await sync.handle(req, {}, p, M, new URLSearchParams(), (_, status, data) => { reply = { status, data }; });
    assert.equal(handled, true);
    return reply;
  };
  for (const [p, M] of [['/sync/api/rest/events', 'GET'], ['/sync/api/rest/config', 'POST']]) {
    assert.equal((await call(p, M)).status, 403);
  }
  assert.equal(requests, 0, '原始 REST 路径一次都没转发到同步服务');
  const packet = () => sign({ action: 'sync-manage', id: local, values: { remote, method: 'GET', path: peer, body: null } });
  broken = true;
  assert.deepEqual(await call('/sync/api', 'POST', packet()), { status: 502, data: { error: '同步服务没有正确响应' } });
  assert.equal(requests, 1);
  broken = false;
  assert.deepEqual(await call('/sync/api', 'POST', packet()), { status: 200, data: { ok: true, value: { deviceID: local, paused: false } } });
  assert.equal(requests, 3);
});

test('L1-15 GET /env 进程参数在截断前遮蔽凭据，普通参数原样返回', async (t) => {
  const home = tempHome(t);
  const psLines = [
    '  101 10240 1.2  300 node node app.js --token=abcd1234567890secret --mode=prod',
    '  102 20480 0.5  200 curl curl https://alice:superpass123@api.example.com/v1/data',
    '  103 30720 0.8  150 env env OPENAI_API_KEY=sk-proj1234567890abcdef node worker.js',
    '  104 40960 0.1  100 node node server.js --port 3900',
  ].join('\n') + '\n';
  const run = async (cmd) => {
    if (cmd === 'ps') return { code: 0, stdout: psLines, stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  };
  const ops = require('../ops.js')({ HOME: home, run });
  let reply;
  await ops('/env', 'GET', new URLSearchParams(), null, (_, status, data) => { reply = { status, data }; });
  assert.equal(reply.status, 200);
  const byPid = new Map(reply.data.procs.map((p) => [p.pid, p.args]));
  // 正例：敏感参数原文不可见
  assert.doesNotMatch(byPid.get(101), /abcd1234567890secret/);
  assert.match(byPid.get(101), /--token=\*\*\*/);
  assert.doesNotMatch(byPid.get(102), /alice:superpass123/);
  assert.match(byPid.get(102), /https:\/\/\[已打码\]@api\.example\.com/);
  assert.doesNotMatch(byPid.get(103), /sk-proj1234567890abcdef/);
  assert.match(byPid.get(103), /OPENAI_API_KEY=\*\*\*/);
  // 反例：普通参数原样返回
  assert.equal(byPid.get(104), 'node server.js --port 3900');
});
