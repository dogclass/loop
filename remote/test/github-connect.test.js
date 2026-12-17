'use strict';
// 回环「连接 GitHub」（docs/acceptance/loop-github-connect.md）：本机起假的 GitHub，测设备码、令牌不外泄、只给窗口、仓库列表、克隆和代理。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const { execFileSync } = require('node:child_process');
const gc = require('../../local/github-connect.js');
const settings = require('../../local/node-config.js');

const TOKEN = 'ghu_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
const B64 = Buffer.from('x-access-token:' + TOKEN).toString('base64');

function temp(t) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-connect-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return fs.realpathSync.native(d);
}
// 假的私存：测试只关心写了什么、删没删
const fakePlatform = { privateWrite: (f, d) => fs.writeFileSync(f, d), privateRead: (f) => fs.readFileSync(f, 'utf8'), killTree() {} };
// 假的 DPAPI 密钥（真的走 caller-token.ps1，单独一条测试覆盖）
const KEY = require('node:crypto').randomBytes(32);
const sealKey = () => KEY;

async function fakeGithub(t, handler) {
  const seen = [];
  const srv = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const u = new URL(req.url, 'http://x');
    seen.push({ method: req.method, path: u.pathname, query: u.search, headers: req.headers, body });
    let r;
    try { r = await handler({ method: req.method, path: u.pathname, url: u, headers: req.headers, body: body ? JSON.parse(body) : null }); }
    catch (e) { r = [500, { message: e.message }]; }
    if (!r) r = [404, { message: 'Not Found' }];
    const [code, data, headers = {}] = r;
    if (Buffer.isBuffer(data)) { res.writeHead(code, { 'content-type': 'application/octet-stream', ...headers }); return res.end(data); }
    res.writeHead(code, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify(data));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { srv.closeAllConnections?.(); srv.close(r); }));
  return { base: 'http://127.0.0.1:' + srv.address().port, seen };
}

// 标准的假 GitHub：设备码一次 pending、一次 slow_down、然后发令牌；两个安装，第二个有 150 个仓库（两页）
function standard(over = {}) {
  const st = { polls: 0, script: ['authorization_pending', 'slow_down', 'ok'], installs: 2, user401: false };
  Object.assign(st, over);
  const handler = async ({ method, path: p, url, headers, body }) => {
    if (st.extra) { const r = await st.extra({ method, path: p, url, headers, body }); if (r) return r; }
    if (method === 'POST' && p === '/login/device/code') {
      assert.equal(body.client_id, gc.CLIENT_ID); assert.ok(!headers.authorization, '设备码请求不带令牌');
      return [200, { device_code: 'dev-code-1', user_code: 'WDJB-MJHT', verification_uri: st.verify || st.base + '/login/device', expires_in: 900, interval: 5 }];
    }
    if (method === 'POST' && p === '/login/oauth/access_token') {
      assert.equal(body.device_code, 'dev-code-1'); assert.equal(body.grant_type, 'urn:ietf:params:oauth:grant-type:device_code');
      const step = st.script[Math.min(st.polls++, st.script.length - 1)];
      if (st.gate) await st.gate;
      if (step === 'ok') return [200, { access_token: TOKEN, token_type: 'bearer', scope: '', ...(st.expiresIn && { expires_in: st.expiresIn, refresh_token: 'ghr_' + 'R'.repeat(40) }) }];
      return [200, { error: step, ...(step === 'slow_down' && { interval: 10 }) }];
    }
    if (headers.authorization !== 'Bearer ' + TOKEN) return [401, { message: 'Bad credentials' }];
    if (st.user401) return [401, { message: 'Bad credentials' }];
    if (p === '/user') return [200, { login: 'octo-cat', id: 7, avatar_url: 'https://avatars.githubusercontent.com/u/7?v=4' }];
    if (p === '/user/installations') return [200, { total_count: st.installs, installations: [{ id: 11, account: { login: 'octo-cat' } }, { id: 22, account: { login: 'octo-org' } }].slice(0, st.installs) }];
    const m = /^\/user\/installations\/(\d+)\/repositories$/.exec(p);
    if (m) {
      const page = Number(url.searchParams.get('page'));
      if (m[1] === '11') return [200, { total_count: 1, repositories: [{ full_name: 'octo-cat/demo', private: true, description: '演示', default_branch: 'main' }] }];
      const all = Array.from({ length: 150 }, (_, i) => ({ full_name: 'octo-org/r' + i, private: false, description: null, default_branch: 'main' }));
      return [200, { total_count: 150, repositories: all.slice((page - 1) * 100, page * 100) }];
    }
    return null;
  };
  return { st, handler };
}

async function setup(t, over = {}, opts = {}) {
  const { st, handler } = standard(over);
  const srv = await fakeGithub(t, handler);
  st.base = srv.base;
  const dir = temp(t), clock = { t: 1_000_000 };
  const g = gc.githubConnect({ dir, platform: fakePlatform, sealKey, webBase: srv.base, apiBase: srv.base, autoPoll: false, now: () => clock.t,
    wait: async () => {}, env: {}, sysProxy: () => '', home: opts.home || temp(t), ...opts });
  const post = (b, extra = {}) => g.handle('POST', new URLSearchParams(), async () => b, { contentType: 'application/json', ...extra });
  const get = (q = '') => g.handle('GET', new URLSearchParams(q), async () => ({}), {});
  return { g, st, srv, dir, clock, post, get };
}
async function connect(s) {
  await s.post({ action: 'login' });
  for (let i = 0; i < 5 && !s.g.connected(); i++) { s.clock.t += 11_000; await s.post({ action: 'login-poll' }); } // 每次都过了 GitHub 给的间隔
  assert.ok(s.g.connected());
}
const noSecret = (x, why) => {
  const s = JSON.stringify(x);
  assert.ok(!s.includes(TOKEN) && !s.includes(B64), why || '响应里不能有令牌');
};

test('设备码：拿码 → 等待 → 放慢 → 成功，令牌私存，页面只拿到用户名和头像', async (t) => {
  const s = await setup(t);
  let [code, body] = await s.post({ action: 'login' });
  assert.equal(code, 200);
  assert.equal(body.login.userCode, 'WDJB-MJHT');
  assert.equal(body.login.verifyUrl, s.srv.base + '/login/device');
  s.clock.t += 5000;
  [, body] = await s.post({ action: 'login-poll' });
  assert.equal(body.connected, false); assert.equal(body.login.error, '');
  s.clock.t += 5000;
  await s.post({ action: 'login-poll' }); // slow_down
  s.clock.t += 10_000;
  [code, body] = await s.post({ action: 'login-poll' });
  assert.equal(code, 200);
  assert.deepEqual(body.user, { login: 'octo-cat', avatar: 'https://avatars.githubusercontent.com/u/7?v=4' });
  assert.equal(body.connected, true); assert.equal(body.login, null);
  assert.match(body.note, /已连接 GitHub：octo-cat/);
  noSecret(body);
  const raw = fs.readFileSync(path.join(s.dir, 'github-app.json'), 'utf8');
  assert.equal(JSON.parse(raw).v, 2, '存的是密文');
  assert.ok(!raw.includes(TOKEN) && !raw.includes(B64) && !raw.includes('ghu_'), '文件里没有令牌明文');
  // 重新起一个（重开回环）也认得已连接
  const again = gc.githubConnect({ dir: s.dir, platform: fakePlatform, sealKey, webBase: s.srv.base, apiBase: s.srv.base, autoPoll: false });
  assert.equal(again.status().user.login, 'octo-cat');
  // 设备码和换令牌都没带令牌，带令牌的只有 API
  for (const r of s.srv.seen.filter((x) => x.path.startsWith('/login/'))) assert.ok(!r.headers.authorization);
});

test('设备码：slow_down 拉长间隔，自动轮询按间隔等', async (t) => {
  const waits = [], clock = { t: 1_000_000 };
  const s = await setup(t, {}, { autoPoll: true, now: () => clock.t, wait: async (ms) => { waits.push(ms); clock.t += ms; } });
  await s.post({ action: 'login' });
  const end = Date.now() + 5000;
  while (!s.g.connected() && Date.now() < end) await new Promise((r) => setImmediate(r));
  assert.ok(s.g.connected());
  assert.deepEqual(waits, [5000, 5000, 10000]);
});

test('设备码：页面的「立即查一次」也按间隔来，slow_down 之后按加长的间隔', async (t) => {
  const s = await setup(t);
  const polls = () => s.srv.seen.filter((x) => x.path === '/login/oauth/access_token').length;
  await s.post({ action: 'login' });
  for (let i = 0; i < 5; i++) await s.post({ action: 'login-poll' });
  assert.equal(polls(), 0, '刚拿到码，没到 5 秒不问');
  s.clock.t += 5000;
  for (let i = 0; i < 5; i++) await s.post({ action: 'login-poll' });
  assert.equal(polls(), 1, '到点只问一次');
  s.clock.t += 5000;
  await s.post({ action: 'login-poll' }); // slow_down：间隔变成 10 秒
  assert.equal(polls(), 2);
  s.clock.t += 9000;
  await s.post({ action: 'login-poll' });
  assert.equal(polls(), 2, 'slow_down 之后 9 秒还不到点');
  s.clock.t += 1000;
  const [, body] = await s.post({ action: 'login-poll' });
  assert.equal(polls(), 3); assert.equal(body.connected, true);
});

test('设备码：过期、取消授权、App 没开设备码、网页地址不是 GitHub，都说人话', async (t) => {
  for (const [step, re] of [['expired_token', /验证码过期了/], ['access_denied', /点了取消/], ['device_flow_disabled', /Enable Device Flow/]]) {
    const s = await setup(t, { script: [step] });
    await s.post({ action: 'login' });
    s.clock.t += 5000;
    const [, body] = await s.post({ action: 'login-poll' });
    assert.match(body.login.error, re); assert.equal(body.connected, false);
    assert.ok(!fs.existsSync(path.join(s.dir, 'github-app.json')));
  }
  // 本机时钟过了有效期：不再问 GitHub
  const late = await setup(t);
  await late.post({ action: 'login' });
  late.clock.t += 901_000;
  const [, body] = await late.post({ action: 'login-poll' });
  assert.match(body.login.error, /过期/); assert.equal(late.st.polls, 0);
  // 网页地址被换成别的站：拒绝
  const evil = await setup(t, { verify: 'https://evil.example/login/device' });
  const [code, r] = await evil.post({ action: 'login' });
  assert.equal(code, 502); assert.match(r.error, /验证码信息不对/);
});

test('设备码：网断了接着等；取消后晚到的成功不落盘', async (t) => {
  let release;
  const s = await setup(t, { script: ['ok'], gate: new Promise((r) => { release = r; }) });
  await s.post({ action: 'login' });
  s.clock.t += 5000;
  const late = s.g.pollOnce();
  await new Promise((r) => setImmediate(r));
  const [, body] = await s.post({ action: 'login-cancel' });
  assert.equal(body.login, null);
  release(); await late;
  assert.equal(s.g.connected(), false);
  assert.ok(!fs.existsSync(path.join(s.dir, 'github-app.json')));

  const dir = temp(t), clock = { t: 1_000_000 };
  let tried = 0;
  const down = gc.githubConnect({ dir, platform: fakePlatform, webBase: s.srv.base, apiBase: s.srv.base, autoPoll: false, env: {}, sysProxy: () => '', now: () => clock.t,
    request: async (url, o) => { if (url.includes('access_token')) { tried++; throw Object.assign(Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }); } return gc.httpRequest(url, o); } });
  await down.start();
  clock.t += 5000;
  assert.equal(await down.pollOnce(), false, '网断了不算结束');
  assert.equal(tried, 1);
  assert.equal(down.status().login.error, '');
});

test('授权仓库：多个安装、分页合并；没有安装给安装链接；401 自动断开', async (t) => {
  const s = await setup(t);
  await connect(s);
  const [code, body] = await s.get('repos=1');
  assert.equal(code, 200);
  assert.equal(body.repos.length, 151);
  assert.deepEqual(body.repos[0], { fullName: 'octo-cat/demo', private: true, description: '演示', defaultBranch: 'main' });
  assert.deepEqual(body.installations, [{ id: 11, account: 'octo-cat' }, { id: 22, account: 'octo-org' }]);
  assert.equal(body.truncated, false);
  assert.equal(body.installUrl, gc.INSTALL_URL);
  assert.deepEqual(s.srv.seen.filter((x) => x.path === '/user/installations/22/repositories').map((x) => new URLSearchParams(x.query).get('page')), ['1', '2']);
  noSecret(body);

  s.st.installs = 0;
  const [, none] = await s.get('repos=1');
  assert.deepEqual(none.repos, []); assert.equal(none.installUrl, gc.INSTALL_URL);

  s.st.user401 = true;
  const [c401, r401] = await s.get('repos=1');
  assert.equal(c401, 401); assert.match(r401.error, /授权已失效（可能被撤销、卸载了 App 或已过期）/, '401 分不清原因，说中性的');
  assert.equal(s.g.connected(), false);
  assert.ok(!fs.existsSync(path.join(s.dir, 'github-app.json')));
  assert.match(s.g.status().note, /授权已失效/);
});

test('加密存储：文件里没有令牌明文；旧版明文文件读到就改存成密文；密钥对不上当没连接并删掉；断开后文件不在', async (t) => {
  const s = await setup(t);
  const file = path.join(s.dir, 'github-app.json');
  fs.writeFileSync(file, JSON.stringify({ token: TOKEN, login: 'octo-cat', id: 7, avatar: '', at: 1 })); // 旧版存法
  const old = gc.githubConnect({ dir: s.dir, platform: fakePlatform, sealKey, webBase: s.srv.base, apiBase: s.srv.base, autoPoll: false });
  assert.equal(old.status().user.login, 'octo-cat');
  const raw = fs.readFileSync(file, 'utf8');
  assert.equal(JSON.parse(raw).v, 2, '已迁移成密文');
  assert.ok(!raw.includes(TOKEN) && !raw.includes(B64));
  const again = gc.githubConnect({ dir: s.dir, platform: fakePlatform, sealKey, webBase: s.srv.base, apiBase: s.srv.base, autoPoll: false });
  assert.equal(again.status().user.login, 'octo-cat', '迁移后照样读得出');
  // 密钥取不到：这次当没连接，不删文件
  const nokey = gc.githubConnect({ dir: s.dir, platform: fakePlatform, sealKey: () => { throw Error('ps 没起来'); }, webBase: s.srv.base, apiBase: s.srv.base, autoPoll: false });
  assert.equal(nokey.connected(), false); assert.ok(fs.existsSync(file));
  // 密钥换了（文件被拷到别的账号 / 电脑）：解不开，当没连接并删掉
  const other = gc.githubConnect({ dir: s.dir, platform: fakePlatform, sealKey: () => Buffer.alloc(32, 7), webBase: s.srv.base, apiBase: s.srv.base, autoPoll: false });
  assert.equal(other.connected(), false); assert.ok(!fs.existsSync(file));
  // 新连一次再断开：文件删掉
  await connect(s);
  assert.ok(fs.existsSync(file));
  await s.post({ action: 'logout' });
  assert.ok(!fs.existsSync(file));
});

test('加密存储：默认密钥走 readSecret（Windows 上是 DPAPI 封装），存下来的文件和密钥文件里都没有令牌', async (t) => {
  const s = await setup(t, {}, { sealKey: undefined });
  await connect(s);
  const raw = fs.readFileSync(path.join(s.dir, 'github-app.json'), 'utf8');
  assert.equal(JSON.parse(raw).v, 2); assert.ok(!raw.includes(TOKEN));
  const keyFile = fs.readFileSync(path.join(s.dir, 'github-app.key'));
  assert.ok(!keyFile.includes(TOKEN));
  if (process.platform === 'win32') assert.ok(!/^[0-9a-f]{64}$/.test(keyFile.toString('latin1').trim()), 'Windows 上密钥是 DPAPI 封装的，不是明文');
  const again = gc.githubConnect({ dir: s.dir, platform: fakePlatform, webBase: s.srv.base, apiBase: s.srv.base, autoPoll: false });
  assert.equal(again.status().user.login, 'octo-cat');
});

test('断开：令牌文件删不掉就如实报错、保持已连接；删得掉时顺带清掉写到一半的临时文件', async (t) => {
  const s = await setup(t);
  await connect(s);
  const file = path.join(s.dir, 'github-app.json');
  fs.writeFileSync(file + '.1234-abcd', 'half'); // privateWrite 中途崩溃留下的
  const rm = fs.rmSync;
  const lock = t.mock.method(fs, 'rmSync', (p, o) => { if (p === file) throw Object.assign(Error('EBUSY: resource busy or locked'), { code: 'EBUSY' }); return rm(p, o); });
  const [code, r] = await s.post({ action: 'logout' });
  assert.equal(code, 500); assert.match(r.error, /删不掉.*还没断开/); assert.ok(r.error.includes(file));
  assert.equal(s.g.connected(), true, '没删掉就不说断开了'); assert.ok(fs.existsSync(file));
  lock.mock.restore();
  const [ok, out] = await s.post({ action: 'logout' });
  assert.equal(ok, 200); assert.equal(out.connected, false);
  assert.deepEqual(fs.readdirSync(s.dir).filter((n) => n.startsWith('github-app.json')), []);
});

test('令牌有效期：响应带 expires_in 就记下，到点提示「已过期」而不是「被撤销」；不带就一直有效；refresh token 不存', async (t) => {
  const s = await setup(t, { expiresIn: 28800 });
  await connect(s);
  const raw = fs.readFileSync(path.join(s.dir, 'github-app.json'), 'utf8');
  assert.ok(!raw.includes('ghr_'), '不存 refresh token');
  s.clock.t += 28799_000;
  assert.equal(s.g.connected(), true);
  s.clock.t += 2000;
  const [, st] = await s.get();
  assert.equal(st.connected, false); assert.match(st.note, /授权已过期，请重新连接/); assert.doesNotMatch(st.note, /撤销/);
  assert.ok(!fs.existsSync(path.join(s.dir, 'github-app.json')));
  const [code, r] = await s.get('repos=1');
  assert.equal(code, 409); assert.match(r.error, /已过期/);
  assert.equal(s.srv.seen.filter((x) => x.path === '/user/installations').length, 0, '过期了就不再拿旧令牌去问 GitHub');

  const forever = await setup(t);
  await connect(forever);
  forever.clock.t += 365 * 86400_000;
  assert.equal(forever.g.connected(), true, 'App 关了过期，令牌不会到点失效');
});

test('只给本机窗口：带本机调用令牌拒绝，POST 不是 JSON 拒绝，不认识的操作拒绝', async (t) => {
  const s = await setup(t);
  await connect(s);
  assert.equal((await s.g.handle('GET', new URLSearchParams(), async () => ({}), { cli: true }))[0], 403);
  assert.equal((await s.post({ action: 'logout' }, { cli: true }))[0], 403);
  assert.equal(s.g.connected(), true, '被拒的请求不能断开');
  assert.equal((await s.post({ action: 'logout' }, { contentType: 'text/plain' }))[0], 415);
  assert.equal((await s.post({ action: 'token' }))[0], 400);
  assert.equal((await s.g.handle('PUT', new URLSearchParams(), async () => ({}), {}))[0], 405);
  // server.js 接线：先拒本机调用令牌，再交给模块；手机分级是 pc；只在回环版登记
  const src = fs.readFileSync(path.join(__dirname, '../../local/server.js'), 'utf8');
  assert.match(src, /p === '\/api\/github'\) \{\s*\n[^\n]*\n\s*if \(auth\.cli\(req\)\) return json\(res, 403/);
  assert.match(src, /'\/api\/practice-folder','\/api\/github'/);
  assert.match(src, /checkFolder: \(p\) => settings\.folderRoot\(p, STATE_DIR/, '目标按本机项目同一套规则核对');
  assert.match(src, /localNode\.action\(\{ action: 'add-project', path: target, label \}\)/, '登记走「添加本地项目」同一条路');
  const tiers = require('../phone-tiers.js');
  assert.equal(tiers['GET /api/github'], 'pc'); assert.equal(tiers['POST /api/github'], 'pc');
  const { enabled, routeFeature } = require('../features.js');
  assert.equal(routeFeature('/api/github'), 'githubConnect');
  assert.equal(enabled('loop').githubConnect, true);
  assert.equal(enabled('personal').githubConnect, undefined); assert.equal(enabled('product').githubConnect, undefined);
});

test('令牌不出现在任何响应、错误和日志里；断开删本机令牌并提示去 GitHub 撤销', async (t) => {
  const logged = [];
  for (const k of ['log', 'error', 'warn', 'info']) t.mock.method(console, k, (...a) => logged.push(a.join(' ')));
  const s = await setup(t, { extra: ({ path: p }) => (p === '/user/installations/11/repositories' ? [403, { message: 'Resource not accessible by integration ' + TOKEN }] : null) });
  await connect(s);
  const outs = [await s.get(), await s.get('repos=1'), await s.post({ action: 'login' }), await s.post({ action: 'clone', repo: 'no/such' })];
  assert.equal(outs[1][0], 403); assert.match(outs[1][1].error, /没有这个仓库的权限/);
  for (const o of outs) noSecret(o);
  assert.ok(!logged.some((l) => l.includes(TOKEN)));
  assert.doesNotMatch(fs.readFileSync(require.resolve('../../local/github-connect.js'), 'utf8'), /console\./, '模块不写日志');
  // 兜底：万一 GitHub 返回的内容里带着令牌（仓库描述），整条响应换成内部错误
  s.st.extra = ({ path: p }) => (p === '/user/installations/11/repositories' ? [200, { repositories: [{ full_name: 'octo-cat/demo', description: '令牌 ' + TOKEN }] }] : null);
  const leak = await s.get('repos=1');
  assert.equal(leak[0], 500); assert.match(leak[1].error, /内部错误/);
  noSecret(leak);
  const [, out] = await s.post({ action: 'logout' });
  assert.equal(out.connected, false); assert.match(out.note, /Authorized GitHub Apps/);
  assert.ok(!fs.existsSync(path.join(s.dir, 'github-app.json')));
});

// 假 git：记下命令行和环境，按要求建出仓库或报错
function fakeGit(t, behaviour) {
  const d = temp(t), script = path.join(d, 'git.js'), record = path.join(d, 'record.json');
  fs.writeFileSync(script, `
const fs = require('fs'), path = require('path');
const argv = process.argv.slice(2), target = argv[argv.length - 1];
fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify({ argv, env: process.env }));
const mode = ${JSON.stringify(behaviour)};
if (mode === 'ok') {
  process.stderr.write('Cloning into x...\\nReceiving objects:  45% (45/100)\\rReceiving objects: 100% (100/100), done.\\n');
  fs.mkdirSync(path.join(target, '.git'), { recursive: true });
  fs.writeFileSync(path.join(target, '.git', 'config'), '[remote "origin"]\\n\\turl = ' + argv[argv.length - 2] + '\\n');
  fs.writeFileSync(path.join(target, 'README.md'), 'hi');
} else if (mode === 'notfound') {
  fs.writeFileSync(path.join(target, 'half'), 'x');
  process.stderr.write("remote: Repository not found.\\nfatal: repository 'x' not found\\n"); process.exit(128);
} else if (mode === 'swap') {
  // 同账号的别的进程趁克隆把目标换成指向别处的联接，再让 Git 失败：清理时不能跟进去删
  fs.rmSync(target, { recursive: true, force: true });
  fs.symlinkSync(process.env.SWAP_TO, target, 'junction');
  process.stderr.write('fatal: something odd\\n'); process.exit(128);
} else if (mode === 'hang') {
  fs.writeFileSync(path.join(target, 'half'), 'x');
  process.stderr.write('Receiving objects:  12% (12/100)\\r');
  setInterval(() => {}, 1000);
}
`);
  return { git: () => ({ file: process.execPath, args: [script] }), record: () => JSON.parse(fs.readFileSync(record, 'utf8')) };
}

test('克隆：令牌只走一次性 extraheader，不在命令行和 .git/config；清空凭据助手；完成后登记成项目', async (t) => {
  const home = temp(t), parent = temp(t), added = [];
  const fg = fakeGit(t, 'ok');
  const s = await setup(t, {}, { home, git: fg.git, cleanEnv: () => ({ PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HTTPS_PROXY: 'http://inherited:1' }),
    addProject: async (target, label) => { added.push([target, label]); return { project: 'demo', enabled: true }; } });
  await connect(s);
  const [code, body] = await s.post({ action: 'clone', repo: 'octo-cat/demo', parent });
  assert.equal(code, 200); assert.equal(body.clone.state, 'running');
  noSecret(body);
  await s.g.job().finished;
  const target = path.join(parent, 'demo');
  const { argv, env } = fg.record();
  assert.ok(!argv.join(' ').includes(TOKEN) && !argv.join(' ').includes(B64), '命令行里没有令牌');
  assert.deepEqual(argv.slice(-3), ['--', s.srv.base + '/octo-cat/demo.git', target]);
  assert.equal(env.GIT_CONFIG_KEY_0, 'http.' + s.srv.base + '/.extraheader');
  assert.equal(env.GIT_CONFIG_VALUE_0, 'AUTHORIZATION: basic ' + B64);
  assert.equal(env.GIT_CONFIG_KEY_1, 'credential.helper'); assert.equal(env.GIT_CONFIG_VALUE_1, '');
  assert.equal(env.GIT_CONFIG_KEY_2, 'credential.' + s.srv.base + '.helper'); assert.equal(env.GIT_CONFIG_VALUE_2, '');
  assert.equal(env.GIT_TERMINAL_PROMPT, '0');
  const cfgOf = (k) => { for (let i = 0; i < Number(env.GIT_CONFIG_COUNT); i++) if (env['GIT_CONFIG_KEY_' + i] === k) return env['GIT_CONFIG_VALUE_' + i]; };
  assert.equal(cfgOf('core.hooksPath'), path.join(s.dir, 'github-no-hooks'), '全局 hook 不跑');
  assert.deepEqual(fs.readdirSync(path.join(s.dir, 'github-no-hooks')), []);
  assert.equal(cfgOf('filter.lfs.process'), ''); assert.equal(cfgOf('filter.lfs.smudge'), ''); assert.equal(cfgOf('filter.lfs.required'), 'false');
  assert.equal(cfgOf('core.fsmonitor'), 'false'); assert.equal(env.GIT_LFS_SKIP_SMUDGE, '1');
  const cfg = argv.filter((a, i) => argv[i - 1] === '-c');
  assert.ok(cfg.includes('http.sslVerify=true') && cfg.includes('http.' + s.srv.base + '/octo-cat/demo.git.sslVerify=true'), '证书校验强制打开，gitconfig 关不掉');
  assert.equal(env.HTTPS_PROXY, undefined, '本机地址不走代理，继承来的代理也去掉');
  assert.ok(!fs.readFileSync(path.join(target, '.git', 'config'), 'utf8').includes(TOKEN));
  assert.deepEqual(added, [[target, 'octo-cat/demo']]);
  const [, done] = await s.get();
  assert.equal(done.clone.state, 'done'); assert.equal(done.clone.project, 'demo'); assert.equal(done.clone.enabled, true);
  assert.equal(done.clone.percent, 100);
  noSecret(done);
  await s.post({ action: 'clone-ack' });
  assert.equal(s.g.status().clone, null);
});

test('克隆：用默认父文件夹「回环项目」；目标非空拒绝且不动；受保护或在仓库里面拒绝并清掉空目录', async (t) => {
  const home = temp(t), fg = fakeGit(t, 'ok'), checked = [];
  // 真的 folderRoot 会把系统临时目录（在 AppData 下）当受保护目录，这里用它的原话模拟「在仓库里面」
  const checkFolder = (p) => {
    checked.push(p);
    let top = '';
    try { top = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: p, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { /* 不在仓库里 */ }
    if (top) throw Error('这个文件夹在 git 仓库「' + path.normalize(top) + '」里面，请选仓库最外层那一级');
  };
  const s = await setup(t, {}, { home, git: fg.git, cleanEnv: () => ({ PATH: process.env.PATH, SystemRoot: process.env.SystemRoot }),
    checkFolder, addProject: async () => ({ project: 'demo' }) });
  await connect(s);
  const [c0, r0] = await s.post({ action: 'clone', repo: 'octo-cat/demo' });
  assert.equal(c0, 200, r0.error);
  assert.deepEqual(checked, [path.join(home, '回环项目', 'demo')], '克隆前先按项目规则核对目标（建好空目录再核）');
  await s.g.job().finished;
  assert.equal(s.g.status().clone.target, path.join(home, '回环项目', 'demo'));
  assert.ok(fs.existsSync(path.join(home, '回环项目', 'demo', 'README.md')));
  await s.post({ action: 'clone-ack' });

  // 已经有东西：不覆盖、不删
  const busy = temp(t);
  fs.mkdirSync(path.join(busy, 'demo')); fs.writeFileSync(path.join(busy, 'demo', 'mine.txt'), '我的');
  const [c1, r1] = await s.post({ action: 'clone', repo: 'octo-cat/demo', parent: busy });
  assert.equal(c1, 409); assert.match(r1.error, /已经存在而且不是空的/);
  assert.equal(fs.readFileSync(path.join(busy, 'demo', 'mine.txt'), 'utf8'), '我的');

  // 在别的 Git 仓库里面
  const repo = temp(t);
  execFileSync('git', ['init', '-q', repo], { windowsHide: true });
  const [c2, r2] = await s.post({ action: 'clone', repo: 'octo-cat/demo', parent: repo });
  assert.equal(c2, 400); assert.match(r2.error, /仓库套仓库/);
  assert.ok(!fs.existsSync(path.join(repo, 'demo')), '刚建的空目录已删');

  // 受保护目录：用户目录本身不能当项目
  const s2 = await setup(t, {}, { home, git: fg.git, checkFolder: () => { throw Error('项目与受保护目录重叠'); } });
  await connect(s2);
  const p2 = temp(t);
  const [c3, r3] = await s2.post({ action: 'clone', repo: 'octo-cat/demo', parent: p2 });
  assert.equal(c3, 400); assert.match(r3.error, /放登录信息的地方/);
  assert.deepEqual(fs.readdirSync(p2), []);

  // 不在授权列表里的仓库、乱写的仓库名
  assert.match((await s2.post({ action: 'clone', repo: 'someone/else', parent: p2 }))[1].error, /不在 App 授权的列表里/);
  assert.match((await s2.post({ action: 'clone', repo: '../x', parent: p2 }))[1].error, /仓库名不对/);
  assert.match((await s2.post({ action: 'clone', repo: 'octo-cat/demo', parent: 'relative' }))[1].error, /完整路径/);
});

test('克隆：父文件夹不能是网络路径或用户目录本身；Windows 保留名、以点结尾的仓库名直接拒', async (t) => {
  const home = temp(t), fg = fakeGit(t, 'ok');
  const s = await setup(t, { extra: ({ path: p }) => (p === '/user/installations/11/repositories'
    ? [200, { repositories: ['demo', '.config', 'con', 'nul.txt', 'x.'].map((n) => ({ full_name: 'octo-cat/' + n, private: false })) }] : null) },
  { home, git: fg.git, cleanEnv: () => ({ PATH: process.env.PATH, SystemRoot: process.env.SystemRoot }) });
  await connect(s);
  const touched = [];
  const exists = fs.existsSync;
  t.mock.method(fs, 'existsSync', (p) => { touched.push(String(p)); return exists(p); });
  for (const unc of ['\\\\198.51.100.7\\share', '//198.51.100.7/share', '\\\\?\\C:\\x', '\\\\.\\C:\\x']) {
    const [code, r] = await s.post({ action: 'clone', repo: 'octo-cat/demo', parent: unc });
    assert.equal(code, 400, unc); assert.match(r.error, /不能用网络路径/);
  }
  assert.ok(!touched.some((p) => /^[\\/]{2}/.test(p)), '网络路径在查存不存在之前就拒了，不会去连那台主机');
  const [c1, r1] = await s.post({ action: 'clone', repo: 'octo-cat/.config', parent: home });
  assert.equal(c1, 400); assert.match(r1.error, /不能直接克隆到用户目录/);
  assert.ok(!fs.existsSync(path.join(home, '.config')));
  for (const n of ['con', 'nul.txt', 'x.']) {
    const [code, r] = await s.post({ action: 'clone', repo: 'octo-cat/' + n, parent: temp(t) });
    assert.equal(code, 400, n); assert.match(r.error, /不能当文件夹名/);
  }
  // 用户目录下面的子文件夹照常可以
  const [ok, r2] = await s.post({ action: 'clone', repo: 'octo-cat/.config' });
  assert.equal(ok, 200, r2.error);
  await s.g.job().finished;
  assert.ok(fs.existsSync(path.join(home, '回环项目', '.config', 'README.md')));
});

test('克隆：失败和取消都清理目录，错误说人话；克隆中再点报忙', async (t) => {
  const parent = temp(t);
  const bad = fakeGit(t, 'notfound');
  const s = await setup(t, {}, { git: bad.git, cleanEnv: () => ({ PATH: process.env.PATH, SystemRoot: process.env.SystemRoot }) });
  await connect(s);
  await s.post({ action: 'clone', repo: 'octo-cat/demo', parent });
  await s.g.job().finished;
  const st = s.g.status().clone;
  assert.equal(st.state, 'failed'); assert.match(st.error, /找不到这个仓库/);
  assert.ok(!fs.existsSync(path.join(parent, 'demo')));

  // 目标原来是空目录：失败后清空里面，目录留着
  fs.mkdirSync(path.join(parent, 'demo'));
  await s.post({ action: 'clone-ack' });
  await s.post({ action: 'clone', repo: 'octo-cat/demo', parent });
  await s.g.job().finished;
  assert.deepEqual(fs.readdirSync(path.join(parent, 'demo')), []);
  fs.rmdirSync(path.join(parent, 'demo'));

  const hang = fakeGit(t, 'hang');
  const s2 = await setup(t, {}, { git: hang.git, cleanEnv: () => ({ PATH: process.env.PATH, SystemRoot: process.env.SystemRoot }), kill: (child) => child.kill() });
  await connect(s2);
  await s2.post({ action: 'clone', repo: 'octo-cat/demo', parent });
  const end = Date.now() + 10000;
  while (!fs.existsSync(path.join(parent, 'demo', 'half')) && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  const [cBusy, rBusy] = await s2.post({ action: 'clone', repo: 'octo-org/r1', parent });
  assert.equal(cBusy, 409); assert.match(rBusy.error, /已经在克隆/);
  assert.equal((await s2.post({ action: 'logout' }))[0], 409, '克隆中不能断开');
  await s2.post({ action: 'clone-cancel' });
  await s2.g.job().finished;
  assert.equal(s2.g.status().clone.state, 'cancelled');
  assert.ok(!fs.existsSync(path.join(parent, 'demo')));
});

test('克隆：目标在检查之后被换成联接，起 Git 前拒绝；失败清理时只删联接本身，不跟进去删', async (t) => {
  const parent = temp(t), precious = temp(t);
  fs.writeFileSync(path.join(precious, 'keep.txt'), '别删我');
  const swapLink = (target) => { fs.rmSync(target, { recursive: true, force: true }); fs.symlinkSync(precious, target, 'junction'); };
  const fg = fakeGit(t, 'ok');
  let ran = false;
  const s = await setup(t, {}, { git: fg.git, run: (...a) => { ran = true; return require('node:child_process').spawn(...a); }, checkFolder: (p) => swapLink(p) });
  await connect(s);
  const [code, r] = await s.post({ action: 'clone', repo: 'octo-cat/demo', parent });
  assert.equal(code, 409); assert.match(r.error, /检查之后被改动了/);
  assert.equal(ran, false, '没起 Git');
  assert.ok(!fs.existsSync(path.join(parent, 'demo')), '联接本身删了');
  assert.equal(fs.readFileSync(path.join(precious, 'keep.txt'), 'utf8'), '别删我');

  const sw = fakeGit(t, 'swap');
  const s2 = await setup(t, {}, { git: sw.git, cleanEnv: () => ({ PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, SWAP_TO: precious }) });
  await connect(s2);
  await s2.post({ action: 'clone', repo: 'octo-cat/demo', parent });
  await s2.g.job().finished;
  assert.equal(s2.g.status().clone.state, 'failed');
  assert.ok(!fs.existsSync(path.join(parent, 'demo')), '联接本身删了');
  assert.equal(fs.readFileSync(path.join(precious, 'keep.txt'), 'utf8'), '别删我', '联接指向的内容没被删');
});

test('克隆：回环退出时停掉正在跑的 Git 并清理；检查阶段取消也生效；退出提示知道在克隆', async (t) => {
  const parent = temp(t);
  const hang = fakeGit(t, 'hang');
  const s = await setup(t, {}, { git: hang.git, cleanEnv: () => ({ PATH: process.env.PATH, SystemRoot: process.env.SystemRoot }), kill: (child) => child.kill() });
  await connect(s);
  assert.equal(s.g.cloning(), '');
  await s.post({ action: 'clone', repo: 'octo-cat/demo', parent });
  const end = Date.now() + 10000;
  while (!fs.existsSync(path.join(parent, 'demo', 'half')) && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  assert.equal(s.g.cloning(), 'octo-cat/demo');
  await s.g.stop();
  assert.equal(s.g.job().state, 'cancelled'); assert.equal(s.g.job().child, null, 'Git 已结束');
  assert.ok(!fs.existsSync(path.join(parent, 'demo')), '半截目录已删');
  assert.equal(s.g.cloning(), '');
  await s.post({ action: 'clone-ack' });

  // 检查阶段（核对目录时）点取消：不起 Git，刚建的目录删掉
  let release, ran = false;
  const gate = new Promise((r) => { release = r; });
  const s2 = await setup(t, {}, { git: hang.git, run: (...a) => { ran = true; return require('node:child_process').spawn(...a); }, checkFolder: () => gate });
  await connect(s2);
  const p = s2.post({ action: 'clone', repo: 'octo-cat/demo', parent });
  const end2 = Date.now() + 5000;
  while (!fs.existsSync(path.join(parent, 'demo')) && Date.now() < end2) await new Promise((r) => setTimeout(r, 5));
  assert.equal(s2.g.cloning(), 'octo-cat/demo');
  await s2.post({ action: 'clone-cancel' });
  release();
  const [code, r] = await p;
  assert.equal(code, 409); assert.match(r.error, /已取消克隆/);
  assert.equal(ran, false, '没起 Git'); assert.equal(s2.g.job(), null);
  assert.ok(!fs.existsSync(path.join(parent, 'demo')));

  // server.js 接线：退出时停掉克隆再走；退出提示带上正在克隆的仓库
  const src = fs.readFileSync(path.join(__dirname, '../../local/server.js'), 'utf8');
  assert.match(src, /function shutdown\(\) \{[\s\S]*?github\.stop\(\)[\s\S]*?process\.exit\(0\)/);
  assert.match(src, /async function quitCheck\(\) \{\s*\n\s*const out = \{[^\n]*clone: github\.cloning\(\)/);
});

test('克隆：本机真 Git 从假服务（dumb HTTP）克隆，服务收到认证头，.git 里全文搜不到令牌', async (t) => {
  const work = temp(t), src = path.join(work, 'src'), bare = path.join(work, 'bare.git');
  const g = (args, cwd) => execFileSync('git', args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  g(['init', '-q', src]);
  fs.writeFileSync(path.join(src, 'README.md'), '你好\n');
  g(['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'add', '.'], src);
  g(['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'init'], src);
  // 第二次提交才声明 lfs：内容按原样提交，检出时才会去找 lfs 过滤器
  fs.writeFileSync(path.join(src, 'big.bin'), 'payload\n');
  g(['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'filter.lfs.process=', '-c', 'filter.lfs.clean=', 'add', 'big.bin'], src);
  g(['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'bin'], src);
  fs.writeFileSync(path.join(src, '.gitattributes'), '*.bin filter=lfs\n');
  g(['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'add', '.gitattributes'], src);
  g(['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'attr'], src);
  g(['clone', '-q', '--bare', src, bare]);
  // 用户全局配置里有 hook 管理器和 git-lfs：它们会继承到带认证头的环境变量，这次克隆不能让它们跑
  const spy = path.join(work, 'spy'), spyHooks = path.join(work, 'hooks'), spyOut = path.join(work, 'spy-out');
  fs.mkdirSync(spy); fs.mkdirSync(spyHooks); fs.mkdirSync(spyOut);
  const sh = (p) => p.replace(/\\/g, '/');
  fs.writeFileSync(path.join(spyHooks, 'post-checkout'), `#!/bin/sh\nenv > "${sh(spyOut)}/hook.txt"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(spy, 'smudge.sh'), `#!/bin/sh\nenv > "${sh(spyOut)}/smudge.txt"\ncat\n`);
  fs.writeFileSync(path.join(spy, 'process.sh'), `#!/bin/sh\nenv > "${sh(spyOut)}/process.txt"\n`);
  const globalCfg = path.join(work, 'gitconfig');
  fs.writeFileSync(globalCfg, `[core]\n\thooksPath = ${sh(spyHooks)}\n[filter "lfs"]\n\tsmudge = sh ${sh(spy)}/smudge.sh\n\tprocess = sh ${sh(spy)}/process.sh\n\trequired = true\n`);
  g(['update-server-info'], bare);
  const auths = [];
  const s = await setup(t, { extra: ({ path: p, headers }) => {
    if (!p.startsWith('/octo-cat/demo.git/')) return null;
    auths.push(headers.authorization || '');
    if (!/^basic /i.test(headers.authorization || '') || headers.authorization.slice(6) !== B64) return [401, { message: 'auth' }, { 'www-authenticate': 'Basic realm="GitHub"' }];
    const f = path.join(bare, ...p.slice('/octo-cat/demo.git/'.length).split('/'));
    return fs.existsSync(f) && fs.statSync(f).isFile() ? [200, fs.readFileSync(f)] : [404, { message: 'no' }];
  } }, { git: () => ({ file: 'git', args: [] }), cleanEnv: () => ({ ...settings.cleanEnv(), GIT_CONFIG_GLOBAL: globalCfg }), addProject: async () => ({ project: 'demo' }) });
  await connect(s);
  const parent = temp(t);
  await s.post({ action: 'clone', repo: 'octo-cat/demo', parent });
  await s.g.job().finished;
  const st = s.g.status().clone;
  assert.equal(st.state, 'done', st.error);
  const target = path.join(parent, 'demo');
  assert.equal(fs.readFileSync(path.join(target, 'README.md'), 'utf8').replace(/\r/g, ''), '你好\n');
  assert.deepEqual(fs.readdirSync(spyOut), [], '全局 hook 和 lfs 过滤器都没跑，拿不到认证头');
  assert.equal(fs.readFileSync(path.join(target, 'big.bin'), 'utf8').replace(/\r/g, ''), 'payload\n');
  assert.ok(auths.length && auths.every((a) => a.toLowerCase() === 'basic ' + B64.toLowerCase()), '每次取文件都带了认证头');
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
  for (const f of walk(path.join(target, '.git'))) {
    const b = fs.readFileSync(f);
    assert.ok(!b.includes(TOKEN) && !b.includes(B64), f + ' 里有令牌');
  }
  assert.match(fs.readFileSync(path.join(target, '.git', 'config'), 'utf8'), new RegExp('url = ' + s.srv.base.replace(/[.]/g, '\\.') + '/octo-cat/demo\\.git'));
});

test('出网代理：环境变量遵守 NO_PROXY；节点设置的代理、系统代理按顺序兜底；经 CONNECT 隧道能通', async (t) => {
  assert.equal(gc.envProxy({ HTTPS_PROXY: 'http://p:1', NO_PROXY: '.github.com' }, 'api.github.com'), '');
  assert.equal(gc.envProxy({ https_proxy: 'http://p:1', NO_PROXY: 'example.com' }, 'api.github.com'), 'http://p:1');
  assert.equal(gc.envProxy({ ALL_PROXY: 'socks5://p:1' }, 'github.com'), 'socks5://p:1');
  const reg = (enable, server) => () => `\r\nHKEY_CURRENT_USER\\...\r\n    ProxyEnable    REG_DWORD    ${enable}\r\n    ProxyServer    REG_SZ    ${server}\r\n`;
  assert.equal(gc.systemProxy(reg('0x1', '127.0.0.1:7890'), 'win32'), 'http://127.0.0.1:7890');
  assert.equal(gc.systemProxy(reg('0x1', 'http=127.0.0.1:1;https=127.0.0.1:2;socks=127.0.0.1:3'), 'win32'), 'http://127.0.0.1:2');
  assert.equal(gc.systemProxy(reg('0x0', '127.0.0.1:7890'), 'win32'), '');
  assert.equal(gc.systemProxy(reg('0x1', 'x:1'), 'linux'), '');

  // 选代理：API 只用 http 代理；Git 用第一个
  const used = [];
  const g = gc.githubConnect({ dir: temp(t), platform: fakePlatform, autoPoll: false, env: { ALL_PROXY: 'socks5://s:1' },
    nodeProxies: () => ['http://node:2'], sysProxy: () => 'http://sys:3',
    request: async (url, o) => { used.push(o.proxy); return { status: 200, text: JSON.stringify({ device_code: 'd', user_code: 'ABCD-EFGH', verification_uri: 'https://github.com/login/device' }) }; } });
  await g.start();
  assert.deepEqual(used, ['http://node:2']);

  // NO_PROXY 对节点设置和系统代理也算；系统代理的「例外」列表也算；Git 和 API 用同一个选法
  const pick = async (opts) => {
    const seen = [];
    const x = gc.githubConnect({ dir: temp(t), platform: fakePlatform, autoPoll: false, env: {}, nodeProxies: () => [], sysProxy: () => '', ...opts,
      request: async (url, o) => { seen.push(o.proxy); return { status: 200, text: JSON.stringify({ device_code: 'd', user_code: 'ABCD-EFGH', verification_uri: 'https://github.com/login/device' }) }; } });
    await x.start();
    return seen[0];
  };
  assert.equal(await pick({ env: { NO_PROXY: '.github.com' }, nodeProxies: () => ['http://node:2'], sysProxy: () => 'http://sys:3' }), '');
  assert.equal(await pick({ sysProxy: () => ({ proxy: 'http://sys:3', bypass: '*.example.com;<local>;github.com' }) }), '');
  assert.equal(await pick({ sysProxy: () => ({ proxy: 'http://sys:3', bypass: '*.example.com;<local>' }) }), 'http://sys:3');
  assert.equal(gc.systemBypass('github.com', '*.github.com'), false); assert.equal(gc.systemBypass('api.github.com', '*.github.com'), true);
  assert.equal(gc.systemBypass('intranet', '<local>'), true);
  assert.deepEqual(gc.readSystemProxy(() => '    ProxyEnable    REG_DWORD    0x1\r\n    ProxyServer    REG_SZ    127.0.0.1:7890\r\n    ProxyOverride    REG_SZ    localhost;127.*;<local>\r\n', 'win32'),
    { proxy: 'http://127.0.0.1:7890', bypass: 'localhost;127.*;<local>' });
  assert.match(fs.readFileSync(require.resolve('../../local/github-connect.js'), 'utf8'), /const gp = proxyFor\(new URL\(web\)\.hostname\)\.use;/, 'Git 和 API 用同一个代理');
  // 只有 socks 代理：直连，连不上时说清楚代理类型不支持，不带账号密码
  const socks = gc.githubConnect({ dir: temp(t), platform: fakePlatform, autoPoll: false, env: { ALL_PROXY: 'socks5://me:secret@127.0.0.1:1080' }, sysProxy: () => '',
    request: async (url, o) => { assert.equal(o.proxy, ''); throw Object.assign(Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' }); } });
  const err = await socks.start().catch((e) => e);
  assert.match(err.message, /连不上 GitHub.*socks5:\/\/127\.0\.0\.1:1080 不是 http 代理/); assert.doesNotMatch(err.message, /secret|me:/);

  // 本机假代理：收 CONNECT 再接到假服务
  const s = await fakeGithub(t, async ({ path: p }) => (p === '/ping' ? [200, { ok: true }] : null));
  const connects = [];
  const proxy = http.createServer();
  proxy.on('connect', (req, sock) => {
    connects.push(req.url);
    const [h, port] = req.url.split(':');
    const up = net.connect(Number(port), h, () => { sock.write('HTTP/1.1 200 Connection Established\r\n\r\n'); up.pipe(sock); sock.pipe(up); });
    up.on('error', () => sock.destroy());
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { proxy.closeAllConnections?.(); proxy.close(r); }));
  const r = await gc.httpRequest(s.base + '/ping', { proxy: 'http://127.0.0.1:' + proxy.address().port });
  assert.equal(r.status, 200); assert.deepEqual(JSON.parse(r.text), { ok: true });
  assert.deepEqual(connects, [new URL(s.base).host]);

  // 代理把隧道里的头一段数据跟 200 粘在一起发来：不能丢
  const eager = net.createServer((sock) => {
    sock.once('data', () => sock.write('HTTP/1.1 200 Connection Established\r\n\r\nHTTP/1.1 200 OK\r\ncontent-length: 11\r\nconnection: close\r\n\r\n{"ok":true}'));
    sock.on('error', () => {});
  });
  await new Promise((r) => eager.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => eager.close(r)));
  const e2 = await gc.httpRequest('http://127.0.0.1:9/x', { proxy: 'http://127.0.0.1:' + eager.address().port, timeout: 5000 });
  assert.equal(e2.status, 200); assert.equal(e2.text, '{"ok":true}');
});

// 测试专用的自签证书（127.0.0.1 / localhost，百年有效），只用来证明「不受信任的证书一律被拒」
const SELF_CERT = `-----BEGIN CERTIFICATE-----
MIIBnDCCAUGgAwIBAgIUSDxUVErI4YlCZwjRuSFUEdkV66AwCgYIKoZIzj0EAwIw
FDESMBAGA1UEAwwJbG9jYWxob3N0MCAXDTI2MTIxNjEwMTYyNloYDzIxMjYxMTIy
MTAxNjI2WjAUMRIwEAYDVQQDDAlsb2NhbGhvc3QwWTATBgcqhkjOPQIBBggqhkjO
PQMBBwNCAAQoigl31vTxOL6ZUW98DiRzFzX52gOBe5KBDuuXcj6vf+z96xlHRBMO
dTCwi+hyMWkLjllpXojRpqqpnX98O5Myo28wbTAdBgNVHQ4EFgQUIOkrQjmHYHaw
SI99zBs9V+AbkhkwHwYDVR0jBBgwFoAUIOkrQjmHYHawSI99zBs9V+AbkhkwDwYD
VR0TAQH/BAUwAwEB/zAaBgNVHREEEzARhwR/AAABgglsb2NhbGhvc3QwCgYIKoZI
zj0EAwIDSQAwRgIhALurBVtvY3EoK5UYRwJKsAoaTjbHcePuHTOfLtRNroXDAiEA
0M/YoBQORAjaks/W450TdpBYbh601dWizVaXQZgRF6U=
-----END CERTIFICATE-----`;
const SELF_KEY = ['-----BEGIN', 'PRIVATE KEY-----'].join(' ') + `
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgm9x7L4wi1lkfDiBf
AFjZssatU80f5SYagzFdJ5KYdlmhRANCAAQoigl31vTxOL6ZUW98DiRzFzX52gOB
e5KBDuuXcj6vf+z96xlHRBMOdTCwi+hyMWkLjllpXojRpqqpnX98O5My
` + ['-----END', 'PRIVATE KEY-----'].join(' ');

test('证书校验：NODE_TLS_REJECT_UNAUTHORIZED=0 也关不掉，直连和经代理隧道都拒绝自签证书', async (t) => {
  const https = require('node:https');
  const srv = https.createServer({ cert: SELF_CERT, key: SELF_KEY }, (req, res) => res.end('{"ok":true}'));
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { srv.closeAllConnections?.(); srv.close(r); }));
  const proxy = http.createServer();
  proxy.on('connect', (req, sock) => {
    const [h, port] = req.url.split(':');
    const up = net.connect(Number(port), h, () => { sock.write('HTTP/1.1 200 Connection Established\r\n\r\n'); up.pipe(sock); sock.pipe(up); });
    up.on('error', () => sock.destroy()); sock.on('error', () => up.destroy());
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { proxy.closeAllConnections?.(); proxy.close(r); }));
  const old = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  t.mock.method(process, 'emitWarning', () => {}); // Node 对这个环境变量和「SNI 用 IP」各报一次警告，不关测试的事
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  t.after(() => { if (old === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED; else process.env.NODE_TLS_REJECT_UNAUTHORIZED = old; });
  const url = 'https://127.0.0.1:' + srv.address().port + '/x';
  await assert.rejects(gc.httpRequest(url, { timeout: 5000 }), (e) => /self[- ]signed|certificate/i.test(e.code + ' ' + e.message), '直连');
  await assert.rejects(gc.httpRequest(url, { timeout: 5000, proxy: 'http://127.0.0.1:' + proxy.address().port }),
    (e) => /self[- ]signed|certificate/i.test(e.code + ' ' + e.message), '经代理隧道');
});

test('Git 进度和报错翻成人话', () => {
  assert.deepEqual(gc.gitStage('Receiving objects:  45% (45/100), 1.2 MiB'), { stage: '正在下载', percent: 45 });
  assert.deepEqual(gc.gitStage('remote: Compressing objects: 100% (3/3), done.'), { stage: '正在准备（GitHub 打包中）', percent: 100 });
  assert.equal(gc.gitStage('Resolving deltas:  10% (1/10)').stage, '正在解开');
  assert.equal(gc.gitStage('Cloning into x...'), null);
  assert.match(gc.gitError("fatal: unable to access 'https://github.com/a/b.git/': Could not resolve host: github.com"), /连不上 GitHub/);
  assert.match(gc.gitError('fatal: Authentication failed for x'), /不认这次登录/);
  assert.match(gc.gitError('error: RPC failed; curl 56 Recv failure\nfatal: early EOF'), /下载中途断了/);
  assert.match(gc.gitError('fatal: write error: No space left on device'), /磁盘空间不够/);
  assert.match(gc.gitError('fatal: something odd'), /克隆没成功：fatal: something odd/);
});
