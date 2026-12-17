'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const update = require('../../local/update.js');

test('R1211-S1 守卫阻止在共享临时目录下重新使用固定更新路径', () => {
  const rule = require('../guard.js').LINE_RULES.find(r => r.id === 'shared-update-dir');
  assert.ok(rule.files('local/update.js'));
  assert.ok(rule.test("const dir = path.join(os.tmpdir(), 'vpsc-update');"));
  assert.ok(!rule.test("const dir = privateTempDir(path.join(downloads, edition + '-'));"));
});

async function downloadError(route) {
  const end = Date.now() + 10000;
  do {
    const { body } = await route('state');
    if (body.dl.state === 'error') return body.dl.err;
    await new Promise(resolve => setImmediate(resolve));
  } while (Date.now() < end);
  assert.fail('安装失败后应能看到原因');
}

function fixture(t, { loop = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-update-test-'));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const time = Date.now() - 5000;
  const ED = { ROOT: path.join(dir, 'app'), STATE_DIR: dir, APP_VERSION: '2.0.0', ...(loop && { loop: true }),
    UPDATE: { feed: 'https://example.invalid/latest.json', pubkey: publicKey.export({ type: 'spki', format: 'pem' }), issuedAt: time } };
  const bytes = Buffer.from('TEST');
  let manifest;
  function set(fields = {}) {
    manifest = { version: '2.0.1', file: 'test.exe', size: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
      issuedAt: time + 1, expiresAt: time + 86400e3, notes: '测试', date: new Date(time).toISOString().slice(0, 10), ...fields };
    manifest.sig = crypto.sign(null, Buffer.from(update.signedText(manifest)), privateKey).toString('base64');
    manifest.sigV2 = crypto.sign(null, Buffer.from(update.releaseText(manifest)), privateKey).toString('base64');
    return manifest;
  }
  const oldFetch = global.fetch, oldTmp = os.tmpdir;
  global.fetch = async (url) => String(url).includes('latest.json') ? { ok: true, json: async () => manifest } : { ok: true, body: [Buffer.from('FAIL')] };
  os.tmpdir = () => dir;
  t.after(() => { global.fetch = oldFetch; os.tmpdir = oldTmp; });
  const client = () => {
    const u = update({ ED, log() {}, json: (res, code, body) => Object.assign(res, { code, body }),
      shutdown() { assert.fail('不得启动安装包'); } });
    return async (action = 'check', headers = {}) => {
      const response = {};
      await u.handle('/api/update/' + action, { method: action === 'state' ? 'GET' : 'POST', headers }, response);
      return response;
    };
  };
  return { set, client, publicKey, time, dir, ED };
}
test('兼容旧签名；新客户端校验扩展签名、展示字段、时效、已安装和重启前所见的最高版本', async (t) => {
  const { set, client, publicKey, time } = fixture(t);
  const route = client();
  const m = set();
  assert.ok(crypto.verify(null, Buffer.from([m.version, m.file, m.sha256, m.size, '', '', '', ''].join('\n')), publicKey, Buffer.from(m.sig, 'base64')));
  assert.equal((await route()).body.available, true);
  for (const f of ['notes', 'date', 'expiresAt']) {
    const bad = set();
    bad[f] = f === 'expiresAt' ? bad[f] + 1 : 'changed';
    assert.match((await route()).body.error, /签名/);
  }
  const old = set();
  delete old.sigV2; delete old.issuedAt; delete old.expiresAt;
  assert.match((await route()).body.error, /旧格式/);
  assert.equal((await route('install')).code, 400);
  set({ issuedAt: time - 1 });
  assert.match((await route()).body.error, /早于/);
  set({ version: '1.9.9' });
  assert.match((await route()).body.error, /早于/);
  set({ version: '2.1.0', issuedAt: time + 2 });
  assert.equal((await route()).body.available, true);
  const restarted = client();
  set({ version: '2.1.0', issuedAt: time + 2, notes: '另一个发布' });
  assert.match((await restarted()).body.error, /发布时刻重复/);
  set();
  assert.match((await restarted()).body.error, /早于/);
  set({ version: '2.0.1', issuedAt: time + 4 });
  assert.match((await restarted()).body.error, /早于/);
  set({ issuedAt: time + 3, expiresAt: time + 4 });
  assert.match((await restarted()).body.error, /过期/);
});
test('回环版和发行版共用签名钥匙但互不接受对方的清单；edition 签在 v3 里改不了', async (t) => {
  const L = fixture(t, { loop: true });
  const loopRoute = L.client();
  L.set({ edition: 'loop', issuedAt: L.time + 2 });
  assert.equal((await loopRoute()).body.available, true);
  // 发行版清单（没有 edition）回环不收
  L.set({ issuedAt: L.time + 3 });
  assert.match((await loopRoute()).body.error, /不是给这个版本/);
  // 签好以后把 edition 改掉：v3 签名对不上
  const forged = L.set({ edition: 'loop', issuedAt: L.time + 4 });
  forged.edition = 'product';
  assert.match((await loopRoute()).body.error, /签名/);
  // 旧发行版按 v2 文本验回环清单：验不过
  const m = L.set({ edition: 'loop', issuedAt: L.time + 5 });
  const v2 = JSON.stringify(['vpsc-release-2', m.version, m.file, m.sha256, m.size, m.runtime, m.app && [m.app.file, m.app.sha256, m.app.size], m.issuedAt, m.expiresAt, m.date, m.notes]);
  assert.equal(crypto.verify(null, Buffer.from(v2), L.publicKey, Buffer.from(m.sigV2, 'base64')), false);
});
test('新发行版看到回环清单：拒', async (t) => {
  const P = fixture(t);
  P.set({ edition: 'loop' });
  assert.match((await P.client()()).body.error, /不是给这个版本/);
});
test('检查后过期的清单在安装入口也会被拒绝', async (t) => {
  const { client, set } = fixture(t);
  const m = set();
  const route = client();
  assert.equal((await route()).body.available, true);
  t.mock.method(Date, 'now', () => m.expiresAt);
  const r = await route('install');
  assert.equal(r.code, 400);
  assert.match(r.body.error, /过期/);
});
test('下载同大小但 SHA256 不同的文件，退出安装流程并清除半成品', async (t) => {
  const { client, set, dir } = fixture(t);
  const route = client();
  set();
  assert.equal((await route()).body.available, true);
  assert.equal((await route('install')).code, 200);
  for (let i = 0; i < 100; i++) {
    const { body } = await route('state');
    if (body.dl.state === 'error') {
      assert.match(body.dl.err, /校验不通过/);
      assert.deepEqual(fs.readdirSync(path.join(dir, 'vpsc-update')), []);
      return;
    }
    await new Promise((done) => setTimeout(done, 10));
  }
  assert.fail('更新未按预期拒装');
});
test('R1211-S1 同版本的并发更新用不同的私有目录，写流独占，失败只清自己的文件', async t => {
  const { client, set, dir } = fixture(t);
  set();
  const paths = [], create = fs.createWriteStream;
  t.mock.method(fs, 'createWriteStream', (file, options) => {
    paths.push([file, options, fs.statSync(path.dirname(file)).mode & 0o777]);
    return create(file, options);
  });
  const a = client(), b = client();
  await a(); await b();
  await Promise.all([a('install'), b('install')]);
  const failures = await Promise.all([downloadError(a), downloadError(b)]);
  assert.equal(paths.length, 2);
  assert.notEqual(path.dirname(paths[0][0]), path.dirname(paths[1][0]));
  for (const [file, options, mode] of paths) {
    assert.equal(options.flags, 'wx');
    if (process.platform !== 'win32') assert.equal(mode, 0o700);
    assert.equal(fs.existsSync(file), false);
  }
  for (const err of failures) assert.match(err, /校验不通过/);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'vpsc-update')), []);
});
test('R1211-S1 下载写流失败和安装程序启动失败都经状态返回，不退出控制台', async t => {
  const { client, set, dir } = fixture(t);
  set();
  const route = client();
  await route();
  const { Writable } = require('node:stream');
  const writer = t.mock.method(fs, 'createWriteStream', () => new Writable({
    write(chunk, enc, done) { done(Error('磁盘满了')); },
  }));
  await route('install');
  assert.match(await downloadError(route), /磁盘满了/);
  writer.mock.restore();
  const { EventEmitter } = require('node:events');
  t.mock.method(require('node:child_process'), 'spawn', () => {
    const child = new EventEmitter();
    process.nextTick(() => child.emit('error', Error('无法启动安装包')));
    return child;
  });
  global.fetch = async () => ({ ok: true, body: [Buffer.from('TEST')] });
  await route('install');
  assert.match(await downloadError(route), /无法启动安装包/);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'vpsc-update')), []);
});
test('发行程序的签名根只从随包交付的程序取，忽略环境和配置中的公钥', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-root-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const local = path.join(dir, 'local');
  fs.mkdirSync(local); fs.mkdirSync(path.join(dir, 'remote'));
  fs.copyFileSync(require.resolve('../../local/edition.js'), path.join(local, 'edition.js'));
  fs.writeFileSync(path.join(local, 'release-root.js'), 'module.exports = "test-build-root";');
  fs.writeFileSync(path.join(dir, 'update.json'), JSON.stringify({ feed: 'https://example.invalid', pubkey: 'config' }));
  const previous = { VPSC_EDITION: process.env.VPSC_EDITION, VPSC_UPDATE_PUBKEY: process.env.VPSC_UPDATE_PUBKEY };
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  Object.assign(process.env, { VPSC_EDITION: 'product', VPSC_UPDATE_PUBKEY: 'env' });
  assert.equal(require(path.join(local, 'edition.js')).UPDATE.pubkey, 'test-build-root');
  // 回环版同样只认随包的根
  delete require.cache[path.join(local, 'edition.js')];
  fs.copyFileSync(require.resolve('../../remote/features.js'), path.join(dir, 'remote', 'features.js')); // 回环版要读品牌名
  process.env.VPSC_EDITION = 'loop';
  assert.equal(require(path.join(local, 'edition.js')).UPDATE.pubkey, 'test-build-root');
});

test('部署前列出全部本机在跑单，强制继续时仍保留清单和读错原因', t => {
  t.mock.method(require('node:child_process'), 'spawnSync', () => assert.fail('加载部署检查时不应启动子进程'));
  const { checkJobs } = require('../deploy.js');
  const active = ['preparing', 'running', 'verifying', 'applying'].map((status, i) =>
    ({ id: '单' + i, title: '标题 ' + i, status, ...(i && { node: 'vps' }) }));
  const other = [{ id: '远程', node: 'worker', status: 'running' }, { id: '等待', status: 'queued' }, { id: '审批', status: 'awaiting' }];
  const read = jobs => ({ status: 0, stdout: JSON.stringify(jobs) });
  const result = checkJobs(read([...active, ...other]));
  assert.equal(result.ok, false);
  for (const j of active) assert.ok(result.message.includes(j.id) && result.message.includes(j.title));
  for (const j of other) assert.ok(!result.message.includes(j.id));
  assert.deepEqual(checkJobs(read([...active, ...other]), true), { ok: true, message: result.message });
  assert.equal(checkJobs(read(other)).ok, true);
  assert.equal(checkJobs({ status: 44 }).ok, true, '第一次安装还没有文件');
  for (const [r, why] of [[{ status: 1, stderr: '权限不足' }, /权限不足/], [{ status: 0, stdout: '{' }, /JSON/], [read({}), /数组/], [read([null]), /数组/]]) {
    const blocked = checkJobs(r);
    assert.equal(blocked.ok, false); assert.match(blocked.message, why);
    assert.deepEqual(checkJobs(r, true), { ok: true, message: blocked.message });
  }
});

test('换程序文件没起来、已换回旧版：不再推同一个（及更低的）版本，更高的照推；装上了就作废标记', async (t) => {
  const { set, client, dir, ED } = fixture(t);
  // 装好的样子：安装目录\app\runtime.id + 启动器（canSwap）
  fs.mkdirSync(ED.ROOT, { recursive: true });
  fs.writeFileSync(path.join(ED.ROOT, 'runtime.id'), '0123456789abcdef');
  fs.writeFileSync(path.join(dir, 'vps-console.exe'), '');
  const mark = path.join(dir, 'update-failed.json');
  fs.writeFileSync(mark, JSON.stringify({ version: '2.0.1', from: '2.0.0', at: 123, why: 'start' }));
  const route = client();
  set();
  let s = (await route()).body;
  assert.equal(s.available, false, '坏版本不再推');
  assert.deepEqual(s.failed, { version: '2.0.1', at: 123 });
  assert.equal((await route('install')).code, 400);
  assert.deepEqual((await route('state')).body.failed, { version: '2.0.1', at: 123 });
  set({ version: '2.0.2', issuedAt: Date.now() - 1000 });
  s = (await route()).body;
  assert.equal(s.available, true, '更高的版本照推');
  ED.APP_VERSION = '2.0.1'; // 后来手动装上了 2.0.1
  s = (await client()()).body;
  assert.equal(s.failed, null);
  assert.ok(!fs.existsSync(mark), '标记作废删掉');
});

test('开发目录（不能换程序文件）不读失败标记', async (t) => {
  const { set, client, dir } = fixture(t);
  fs.writeFileSync(path.join(dir, 'update-failed.json'), JSON.stringify({ version: '2.0.1', at: 1 }));
  set();
  const s = (await client()()).body;
  assert.equal(s.available, true);
  assert.equal(s.failed, null);
});

test('换文件小助手脚本能编译，换回旧版时留失败标记', () => {
  const vm = require('node:vm');
  assert.doesNotThrow(() => new vm.Script(update.SWAP));
  assert.match(update.SWAP, /markFailed\('start'\)/);
  assert.match(update.SWAP, /markFailed\('swap'\)/);
  assert.match(update.SWAP, /update-failed\.json/);
});

test('超大更新元数据在验签和更新已见版本之前就被拒绝', async t => {
  const { client, dir } = fixture(t);
  global.fetch = async () => new Response(' '.repeat(1024 * 1024 + 1));
  const route = client();
  const { body } = await route();
  assert.match(body.error, /大小限制/);
  assert.equal(body.latest, null);
  assert.equal(body.available, false);
  assert.equal((await route('install')).code, 400);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('确认更新期间清单换了版本，安装入口拒绝旧窗口确认的版本', async t => {
  const { client, set } = fixture(t, { loop: true });
  set({ edition: 'loop' });
  const route = client();
  assert.equal((await route()).body.available, true);
  const res = await route('install', { 'x-update-version': '2.0.2' });
  assert.equal(res.code, 400); assert.match(res.body.error, /版本已经变/);
  assert.equal((await route('state')).body.dl.state, 'idle');
});
