'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { PassThrough, Readable, Writable } = require('node:stream');
const { windowSigner } = require('../../local/window-sign.js');
const { windowVerifier, keyDir } = require('../../remote/window-proof.js');
const { callerAuth, readToken, readSecret } = require('../../local/caller-auth.js');

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-console-window-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
test('SSH 安装命令只发布公钥，两次连接复用私钥，不覆盖其他安装的公钥', { skip: process.platform !== 'linux' }, (t) => {
  const local = tmp(t), home = tmp(t), conf = path.join(home, '.config/vpsc');
  fs.mkdirSync(conf, { recursive: true });
  const b = { action: 'approve', id: '中文单号', sha256: '1'.repeat(64) };
  const one = windowSigner(local);
  function install(signer) {
    require('node:child_process').execFileSync('/bin/sh', ['-c', signer.install], { env: { ...process.env, HOME: home }, stdio: 'inherit' });
  }
  install(one);
  const key = one.sign(b).key;
  const privateFile = path.join(local, 'window-signing.key');
  const seed = fs.readFileSync(privateFile, 'utf8');
  assert.equal(fs.statSync(privateFile).mode & 0o777, 0o600);
  assert.ok(!one.install.includes(seed));
  assert.notEqual(readToken(local, true), seed);
  const again = windowSigner(local);
  install(again);
  assert.equal(again.sign(b).key, key);
  const other = windowSigner(tmp(t));
  install(other);
  assert.equal(fs.readdirSync(path.join(conf, keyDir)).length, 2);
  const verify = windowVerifier(conf);
  for (const signer of [one, again, other]) {
    const windowProof = signer.sign(b);
    const pub = fs.readFileSync(path.join(conf, keyDir, windowProof.key + '.pub'));
    assert.equal(crypto.createPublicKey({ key: pub, format: 'der', type: 'spki' }).asymmetricKeyType, 'ed25519');
    verify({ ...b, windowProof });
  }
  fs.chmodSync(privateFile, 0o644);
  assert.throws(() => windowSigner(local), /权限/);
});

test('Windows 单独加密窗口私钥种子，原有脚本令牌格式照旧', { skip: process.platform !== 'win32' }, (t) => {
  const dir = tmp(t), signer = windowSigner(dir), b = { id: 'r1', action: 'continue' };
  const seed = readSecret(dir, 'window-signing.key', false, true);
  assert.match(seed, /^[a-f0-9]{64}$/);
  assert.ok(!fs.readFileSync(path.join(dir, 'window-signing.key')).includes(Buffer.from(seed)));
  assert.equal(windowSigner(dir).sign(b).key, signer.sign(b).key);
  assert.equal(readToken(dir, true), fs.readFileSync(path.join(dir, 'caller.token'), 'utf8').trim());
});

test('caller.token 的探测和开窗挑战均换不到启动票，也不能续出窗口 cookie', (t) => {
  const dir = tmp(t), auth = callerAuth(dir, 'personal', 3900), key = readToken(dir);
  const mac = (...parts) => crypto.createHmac('sha256', key).update(JSON.stringify(parts)).digest('hex');
  const headers = { host: auth.hostname + ':3900', 'x-vpsc-caller': key };
  assert.equal(auth.authorized({ headers }), true);
  for (const action of ['probe', 'open', 'open-window']) {
    const nonce = crypto.randomBytes(32).toString('hex');
    const hello = auth.hello({ headers: { ...headers, 'x-vpsc-action': action, 'x-vpsc-nonce': nonce,
      'x-vpsc-proof': mac('client', nonce, 'personal', 3900, action) } }, 'test');
    if (action === 'open') { assert.equal(hello, null); continue; }
    assert.deepEqual(Object.keys(hello).sort(), ['app', 'edition', 'proof', 'salt', 'version']);
    assert.equal(auth.consume(mac('ticket', nonce, hello.salt)), false);
  }
  auth.renew({ headers }, { setHeader() { assert.fail('脚本不能续出窗口 cookie'); } });
  const ticket = auth.issue();
  assert.equal(auth.consume(ticket), true);
  assert.equal(auth.consume(ticket), false);
});

// 驱动 server.js 的实际路由，只替换 SSH / 窗口子进程和网络传输。无需 GUI 或监听端口。
for (const product of [false, true]) test(product ? '3910 登录页、搭建和连接资料须窗口身份，状态只含显示字段' :
  '窗口点击经签名路由转发；旧 agent 明确报错，CLI 换票和签名在本机被拒', async (t) => {
  const dir = tmp(t);
  const file = require.resolve('../../local/server.js'), localRequire = require('node:module').createRequire(file);
  const browser = path.join(dir, 'test-browser');
  fs.writeFileSync(browser, '浏览器占位');
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ host: 'example.invalid', user: 'fake-user', identityFile: 'fake-identity', backupDir: path.join(dir, 'backup'),
    profiles: [{ id: 'FAKE_PROFILE', label: '测试' }], local: { internal: 'HIDDEN' }, browser }));
  fs.writeFileSync(path.join(dir, 'vpsc-window.exe'), '窗口占位');
  let handler, launched, upstream, setupCtx;
  const upstreamCalls = [];
  const fakeHttp = { ...http,
    createServer(fn) {
      handler = fn;
      return Object.assign(new EventEmitter(), { listen(_port, _host, cb) { launched = cb(); } });
    },
    request(opts, cb) {
      const parts = [];
      return new Writable({ write(c, _enc, done) { parts.push(c); done(); }, final(done) {
        const b = Buffer.concat(parts).toString();
        if (opts.path !== '/ping') upstreamCalls.push({ ...opts, body: JSON.parse(b || '{}') });
        const reply = Readable.from(['{}']);
        Object.assign(reply, { headers: {}, statusCode: opts.path === '/flow/window-action' ? 404 : 200 });
        cb(reply); done();
      } });
    },
  };
  const children = [];
  const spawn = (exe, args, opts) => {
    const p = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), unref() {} });
    if (exe === browser) p.stdio = [null, null, null, new PassThrough(), new PassThrough()];
    children.push({ exe, args, opts, p });
    if (args.at(-1).includes('local.json')) upstream = p;
    return p;
  };
  const stubs = {
    http: fakeHttp, child_process: { spawn, execFile() {} },
    './edition.js': { STATE_DIR: dir, CONFIG_FILE: path.join(dir, 'config.json'), ROOT: dir, KEY_FILE: path.join(dir, 'fake-key'),
      product, EDITION: product ? 'product' : 'personal', DEFAULTS: { uiPort: product ? 3910 : 3900 } },
    './ops.js': () => Object.assign(() => false, { migrateRules() {}, selectRules() {} }),
    './setup.js': (ctx) => { setupCtx = ctx; return localRequire('./setup.js')(ctx); },
    './stream.js': () => ({ state: () => ({ fec: 'off', err: 'example.invalid', rxAgo: null, extra: 'HIDDEN' }) }), './sync.js': () => ({}),
    './browser-proxy.js': () => ({ server: Object.assign(new EventEmitter(), { listen(_port, _host, cb) { cb(); } }) }),
  };
  const context = { require: (id) => stubs[id] || localRequire(id), __dirname: path.dirname(file),
    process: { env: process.env, argv: ['node', file, '--open'], platform: 'test', hrtime: process.hrtime, on() {} },
    URL, Buffer, console: { log() {} }, setTimeout: (...args) => setTimeout(...args).unref(), clearTimeout, setInterval() { return { unref() {} }; } };
  require('node:vm').runInNewContext(fs.readFileSync(file, 'utf8'), context, { filename: file });
  await launched;
  if (!product) upstream.stdout.write('{"token":"test-agent"}\n');
  const win = children.find((c) => c.exe.endsWith('vpsc-window.exe'));
  const url = new URL(win.p.stdin.read().toString());
  assert.ok(!win.args.join(' ').includes(url.searchParams.get('ticket')));
  const cli = { 'x-vpsc-caller': readToken(dir), 'x-vpsc-window': '1' };
  function request(urlPath, headers = {}, body) {
    return new Promise((resolve, reject) => {
      const req = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), {
        method: body ? 'POST' : 'GET', url: urlPath, headers: { host: url.host, ...headers }, complete: true,
      });
      let code, responseHeaders;
      const res = Object.assign(new Writable({ write(_c, _enc, done) { done(); } }), {
        flushHeaders() {},
        writeHead(status, h) { code = status; responseHeaders = h; },
        end(data) {
          const isJson = responseHeaders?.['content-type']?.startsWith('application/json');
          resolve({ code, headers: responseHeaders, data: isJson ? JSON.parse(data) : data });
        },
      });
      res.on('error', reject);
      handler(req, res);
    });
  }
  const denied = await request('/api/window-ticket', cli, {});
  assert.equal(denied.code, 403);
  assert.ok(!denied.data.url && !denied.headers['set-cookie']);
  const launch = await request(url.pathname + url.search);
  assert.equal(launch.code, 303);
  const cookie = launch.headers['set-cookie'].split(';')[0];
  const state = await request('/api/state', { cookie });
  assert.equal(state.code, 200);
  assert.doesNotMatch(JSON.stringify(state.data), /example\.invalid|fake-user|fake-identity|FAKE_PROFILE|test-agent|HIDDEN/);
  if (product) {
    assert.deepEqual(state.data, { edition: 'product', loggedIn: false, tunnel: { state: 'idle' } });
    assert.equal(url.port, '3910');
    assert.equal(launch.headers.location, '/login.html');
    assert.equal((await request('/login.html')).code, 403);
    assert.equal((await request('/login.html', cli)).code, 403);
    assert.equal((await request('/login.html', { cookie })).code, 200);
    for (const [route, b] of [['login', {}], ['enter', {}], ['key/export', {}], ['info'], ['servers']]) {
      assert.equal((await request('/api/setup/' + route, {}, b)).code, 401);
      assert.equal((await request('/api/setup/' + route, { ...cli, cookie }, b)).code, 403);
    }
    assert.equal((await request('/api/setup/info', { cookie })).code, 200);
    assert.equal((await request('/api/connection', { cookie })).code, 401);
    assert.equal((await request('/api/update/check', cli, {})).code, 403);
    await setupCtx.setTunnelEnabled(true, 'test-fingerprint');
    upstream.stdout.write('{"token":"test-agent","vnc":"HIDDEN"}\n');
  }
  const registry = require('../../remote/features.js');
  const enabled = registry.enabled(product ? 'product' : 'personal');
  assert.deepEqual((await request('/api/features', { cookie })).data, enabled);
  for (const name of Object.keys(enabled)) {
    for (const route of registry.table[name].routes.filter(route => !route.startsWith('/api/'))) {
      const res = await request('/api/vps' + route, { cookie });
      assert.equal(res.code, 200, route);
      assert.equal(upstreamCalls.pop()?.path, route);
    }
  }
  const summary = (await request('/api/state', cli)).data;
  assert.deepEqual(Object.keys(summary).sort(), ['connectionRevision', 'current', 'edition', 'kiwiConfigured', 'local', 'loggedIn', 'route', 'stream', 'tunnel', 'vncQuality', 'workDir'].sort());
  assert.deepEqual(Object.keys(summary.local).sort(), ['agent', 'novnc', 'stream', 'ttyd', 'workbench']);
  assert.deepEqual(Object.keys(summary.stream), ['available']);
  assert.doesNotMatch(JSON.stringify(summary), /example\.invalid|fake-user|fake-identity|FAKE_PROFILE|test-agent|HIDDEN/);
  for (const route of ['/api/connection', '/api/desktop/password', '/api/stream/state', '/api/backup', '/api/backup/key', '/api/backup/dir', '/api/backup/pull']) {
    assert.equal((await request(route)).code, 401);
    assert.equal((await request(route, cli)).code, 403);
  }
  const connection = (await request('/api/connection', { cookie })).data;
  assert.equal(connection.host, 'example.invalid');
  assert.equal(connection.cloudBase, registry.defaultCloudBase());
  if (product) {
    upstream.stderr.write('fake-user@example.invalid: permission denied\n');
    upstream.emit('close', 255);
    const down = (await request('/api/state', cli)).data;
    assert.equal(down.tunnel.hasError, true);
    assert.doesNotMatch(JSON.stringify(down), /fake-user|example\.invalid/);
    assert.match((await request('/api/connection', { cookie })).data.tunnelError, /permission denied/);
    assert.equal((await request('/api/stream/state', { cookie })).data.err, 'example.invalid');
    return;
  }
  const pass = ' only local 合成口令 ';
  assert.equal((await request('/api/backup/key', { cookie }, { pass, confirm: pass })).code, 409);
  assert.ok(!JSON.stringify(upstreamCalls).includes(pass));
  const forwardedKey = upstreamCalls.pop();
  assert.equal(forwardedKey.path, '/flow/window-action');
  const { windowProof, ...key } = forwardedKey.body;
  assert.ok(windowProof.signature);
  assert.deepEqual(Object.keys(key).sort(), ['action', 'id', 'publicKey', 'sha256'].sort());
  for (const [route, b] of [
    ['/flow/backup-key', key], ['/flow/feishu-app', { action: 'feishu-app', id: 'bind' }], ['/flow/action', { action: 'approve', id: 'j1', sha256: 'a'.repeat(64) }],
    ['/flow/runs', { action: 'continue', id: 'r1' }], ['/flow/feishu-app', { action: 'feishu-app', id: 'fallback-off' }], ['/flow/auto-opt', { action: 'auto-opt', id: 'ledger:off' }],
    ['/flow/products', { action: 'product-groups', id: 'groups', values: { 商店: ['node:worker/api'] } }],
    ['/flow/products', { action: 'product-launch', id: 'group:商店', values: { repos: ['node:worker/api'], launched: true } }],
    ['/flow/idle-sources', { action: 'idle-sources', id: 'token', owner: 'example', token: 'synthetic_only' }],
    ['/flow/learn', { action: 'learn', id: 'all' }],
    ['/ai/account-remove', { action: 'account-remove', id: 'codex:project4', duplicateOf: 'default' }],
  ]) {
    const dest = '/api/vps' + route + '?test=1';
    assert.equal((await request(dest, { ...cli, cookie }, b)).code, 403);
    assert.equal(upstreamCalls.length, 0);
    const result = await request(dest, { cookie }, b);
    assert.equal(result.code, 409);
    assert.match(result.data.error, /更新 VPS 服务端/);
    assert.equal(upstreamCalls.length, 1);
    const forwarded = upstreamCalls.pop();
    assert.equal(forwarded.path, '/flow/window-action');
    assert.equal(forwarded.headers['x-vpsc-window'], undefined);
    assert.ok(forwarded.body.windowProof.signature);
    assert.equal(forwarded.body.id, b.id);
    if (route === '/flow/products') assert.deepEqual(forwarded.body.values, b.values);
    if (b.action === 'account-remove') assert.equal(forwarded.body.duplicateOf, 'default');
  }
  const settings = { source: 'risk', enabled: false, dailyCap: 3 };
  const signalRoute = '/api/vps/board/signals';
  assert.equal((await request(signalRoute, {}, settings)).code, 401);
  assert.equal((await request(signalRoute, { ...cli, cookie }, settings)).code, 403);
  assert.equal(upstreamCalls.length, 0);
  assert.equal((await request(signalRoute, { cookie }, settings)).code, 200);
  const configured = upstreamCalls.pop();
  assert.equal(configured.path, '/board/signals');
  assert.equal(configured.headers['x-vpsc-window'], '1');
  assert.ok(configured.body.windowProof.signature);
  assert.deepEqual([configured.body.action, configured.body.id, configured.body.dailyCap], ['signals', 'risk', 3]);
  const finish = { action: 'move', id: 'BD-1', status: 'done', ifVersion: 4 };
  assert.equal((await request('/api/vps/board/ticket', {}, finish)).code, 401);
  assert.equal((await request('/api/vps/board/ticket', { ...cli, cookie }, finish)).code, 403);
  assert.equal(upstreamCalls.length, 0);
  assert.equal((await request('/api/vps/board/ticket', { cookie }, finish)).code, 200);
  const forwardedBoard = upstreamCalls.pop();
  assert.equal(forwardedBoard.path, '/board/ticket');
  assert.ok(forwardedBoard.body.windowProof.signature);
  await request('/api/vps/flow/action', { cookie }, { id: 'j1', action: 'ack' });
  assert.equal(upstreamCalls.pop().headers['x-vpsc-window'], '1');
  // 模拟旧原生窗口，检查回退的浏览器只有从匿名管道获得 cookie 后才能进入。
  win.p.emit('exit', 2);
  const fallback = children.find((c) => c.exe === browser);
  assert.ok(fallback.args.includes('--remote-debugging-pipe'));
  const entry = new URL(fallback.args.find((arg) => arg.startsWith('--app=')).slice(6));
  const packet = JSON.parse(fallback.p.stdio[3].read().toString().slice(0, -1));
  assert.equal(packet.method, 'Storage.setCookies');
  const [session] = packet.params.cookies;
  assert.equal(session.url, entry.origin);
  assert.equal(session.httpOnly, true);
  assert.ok(!fallback.args.join(' ').includes(session.value));
  const loading = await request(entry.pathname + entry.search);
  assert.equal(loading.headers.refresh, '1');
  assert.ok(!loading.headers['set-cookie']);
  const opened = await request(entry.pathname + entry.search, { cookie: session.name + '=' + session.value });
  assert.equal(opened.code, 303);
});
