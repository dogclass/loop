'use strict';
// tools/publish-update.js：发布前暂存线上清单、版本不倒退、核对失败写回上一版
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { versionGuard, release } = require('../publish-update.js');

const md5 = (b) => crypto.createHash('md5').update(b).digest('hex');
const manifest = (version, issuedAt, extra = {}) => ({ version, file: `S-${version}.exe`, sha256: 'x', size: 1, issuedAt, sigV2: 'sig' + issuedAt, ...extra });

// 假桶：objects 存 key → Buffer；hooks 可以在某次 put / 取回时动手脚
function bucket(initial = {}, hooks = {}) {
  const objects = new Map(Object.entries(initial).map(([k, v]) => [k, Buffer.from(v)]));
  const puts = [];
  const stashes = [];
  let gets = 0;
  const io = {
    async getLatest() { gets++; if (hooks.getLatest) { const r = hooks.getLatest(gets, objects); if (r !== undefined) return r; } return objects.get('latest.json') || null; },
    async md5(key) { if (hooks.md5) { const r = hooks.md5(key, objects); if (r !== undefined) return r; } return objects.has(key) ? md5(objects.get(key)) : ''; },
    async put(key, buf) { puts.push(key); objects.set(key, Buffer.from(buf)); if (hooks.afterPut) hooks.afterPut(key, objects); },
    stash(buf, version) { stashes.push({ buf: Buffer.from(buf), version }); return `stash/${version}.json`; },
  };
  return { io, objects, puts, stashes };
}
const pkg = (name, body) => { const buf = Buffer.from(body); return { name, key: name, buf, md5: md5(buf) }; };
const run = (b, m, opts = {}) => release({ latestBuf: Buffer.from(JSON.stringify(m)), latestKey: 'latest.json', files: [pkg('S-new.exe', 'NEW')], io: b.io, log() {}, ...opts });

test('versionGuard：正式源拦带后缀版本，测试源放行', () => {
  assert.match(versionGuard(manifest('1.3.0-beta', 2), null), /带后缀/);
  assert.match(versionGuard(manifest('', 2), null), /正式版/);
  assert.equal(versionGuard(manifest('1.3.0-beta', 2), null, { official: false }), '');
  assert.equal(versionGuard(manifest('1.3.0', 2), null), '');
});

test('versionGuard：不许倒退，同版本要 --force，签发时间不能比线上旧', () => {
  const remote = manifest('1.2.5', 100);
  assert.match(versionGuard(manifest('1.2.4', 200), remote), /版本倒退/);
  assert.match(versionGuard(manifest('1.2.4', 200), remote, { force: true }), /版本倒退/, '--force 也不放行降级');
  assert.match(versionGuard(manifest('1.2.5', 200), remote), /--force/);
  assert.equal(versionGuard(manifest('1.2.5', 200), remote, { force: true }), '');
  assert.equal(versionGuard(manifest('1.2.10', 200), remote), '', '按数字比，不按字符串');
  assert.match(versionGuard(manifest('1.3.0', 50), remote), /签发时间/);
  assert.match(versionGuard(manifest('1.2.5', 100, { sigV2: 'other' }), remote, { force: true }), /签发时间/, '同一时刻不同签名，装了的程序会拒收');
  assert.equal(versionGuard(manifest('1.2.5', 100), remote, { force: true }), '', '原样重发同一份清单可以');
  assert.equal(versionGuard(manifest('1.3.0', 50), { version: '1.2.5' }), '', '老格式清单没有 issuedAt 就不比时间');
  assert.match(versionGuard(manifest('1.3.0', 2), { version: 'garbage' }), /认不出/);
  assert.equal(versionGuard(manifest('1.3.0', 2), { version: 'garbage' }, { force: true }), '');
});

test('正常发布：先暂存线上清单，包先传，latest.json 最后传', async () => {
  const old = JSON.stringify(manifest('1.2.5', 100));
  const b = bucket({ 'latest.json': old });
  const r = await run(b, manifest('1.2.6', 200));
  assert.deepEqual(r, { version: '1.2.6', previous: '1.2.5' });
  assert.deepEqual(b.puts, ['S-new.exe', 'latest.json']);
  assert.equal(b.stashes.length, 1);
  assert.equal(b.stashes[0].buf.toString(), old);
  assert.equal(JSON.parse(b.objects.get('latest.json')).version, '1.2.6');
});

test('版本倒退：什么都不传', async () => {
  const b = bucket({ 'latest.json': JSON.stringify(manifest('1.2.5', 100)) });
  await assert.rejects(run(b, manifest('1.2.4', 200)), /版本倒退/);
  assert.deepEqual(b.puts, []);
  assert.equal(b.stashes.length, 0);
});

test('线上清单坏了：要 --force 才覆盖', async () => {
  const b = bucket({ 'latest.json': '{坏' });
  await assert.rejects(run(b, manifest('1.2.6', 200)), /不是合法 JSON/);
  assert.deepEqual(b.puts, []);
  await run(b, manifest('1.2.6', 200), { force: true });
  assert.deepEqual(b.puts, ['S-new.exe', 'latest.json']);
});

test('包传完核对没过：latest.json 不换', async () => {
  const old = JSON.stringify(manifest('1.2.5', 100));
  const b = bucket({ 'latest.json': old }, { md5: (key, objects) => (key === 'S-new.exe' && objects.has(key) ? 'bad' : undefined) });
  await assert.rejects(run(b, manifest('1.2.6', 200)), /还没换/);
  assert.ok(!b.puts.includes('latest.json'));
  assert.equal(b.objects.get('latest.json').toString(), old);
});

test('匿名取回对不上：写回上一版再报错', async () => {
  const old = JSON.stringify(manifest('1.2.5', 100));
  // 第 2 次取回（传完新清单后的核对）返回别的内容，模拟 CDN / 桶里不是刚传的那份
  const b = bucket({ 'latest.json': old }, { getLatest: (n) => (n === 2 ? Buffer.from('别的') : undefined) });
  await assert.rejects(run(b, manifest('1.2.6', 200)), (e) => /取回的 latest\.json 和本地不一样/.test(e.message) && /已把线上 latest\.json 写回上一版 1\.2\.5/.test(e.message));
  assert.deepEqual(b.puts, ['S-new.exe', 'latest.json', 'latest.json']);
  assert.equal(b.objects.get('latest.json').toString(), old);
});

test('清单换完后包 md5 核对没过：也写回上一版', async () => {
  const old = JSON.stringify(manifest('1.2.5', 100));
  let switched = false;
  const b = bucket({ 'latest.json': old }, {
    afterPut: (key) => { if (key === 'latest.json') switched = true; },
    md5: (key) => (switched && key === 'S-new.exe' ? 'gone' : undefined),
  });
  await assert.rejects(run(b, manifest('1.2.6', 200)), /和本地不一样；已把线上 latest\.json 写回上一版/);
  assert.equal(b.objects.get('latest.json').toString(), old);
});

test('写回也失败：报出暂存路径让人手动传', async () => {
  const old = JSON.stringify(manifest('1.2.5', 100));
  const b = bucket({ 'latest.json': old }, { getLatest: (n) => (n >= 2 ? Buffer.from('别的') : undefined) });
  await assert.rejects(run(b, manifest('1.2.6', 200)), /写回上一版也失败了.*stash\/1\.2\.5\.json/s);
});

test('线上原来没有清单、核对失败：提示去控制台删', async () => {
  const b = bucket({}, { getLatest: (n) => (n === 2 ? Buffer.from('别的') : undefined) });
  await assert.rejects(run(b, manifest('1.2.6', 200)), /没有上一版可写回/);
  assert.equal(b.stashes.length, 0);
});

test('发布前按客户端信任根检查两份签名、时效、版别，验过才能按清单读包', t => {
  const { prepareRelease } = require('../publish-update');
  const { signedText, releaseText } = require('../../local/update');
  const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-preflight-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const keys = crypto.generateKeyPairSync('ed25519');
  const pubkey = keys.publicKey.export({ type: 'spki', format: 'pem' });
  const sign = text => crypto.sign(null, Buffer.from(text), keys.privateKey).toString('base64');
  const sha256 = crypto.createHash('sha256').update('TEST').digest('hex');
  const app = { file: 'app.pkg', size: 4, sha256 };
  const make = (extra = {}) => {
    const m = { version: '1.2.13', file: 'setup.exe', sha256, size: 4, runtime: 'a'.repeat(16), app,
      issuedAt: Date.now() - 10000, expiresAt: Date.now() + 60000, ...extra };
    return { ...m, sig: sign(signedText(m)), sigV2: sign(releaseText(m)) };
  };
  const prepare = (m, edition = 'product') => prepareRelease(Buffer.from(JSON.stringify(m)), { dir, edition, pubkey, prefix: 'test/' });
  // 还没有包，清单错误应当先于打开文件的 ENOENT 报出。
  for (const fields of [{ file: '../setup.exe' }, { file: 'C:\\setup.exe' }, { file: 'aux.exe' }, { size: '4' },
    { app: { ...app, file: '../app.pkg' } }, { app: { ...app, size: 0.5 } }]) assert.throws(() => prepare(make(fields)), /格式/);
  for (const change of [{ sig: 'abc' }, { notes: 'changed' }, { sigV2: 'abc' }]) {
    assert.throws(() => prepare({ ...make(), ...change }), /签名/);
  }
  assert.throws(() => prepare(make({ expiresAt: Date.now() })), /过期/);
  assert.throws(() => prepare(make({ issuedAt: Date.now() + 30000 })), /生效/);
  assert.throws(() => prepare(make({ edition: 'loop' })), /这个版本/);
  assert.throws(() => prepare(make(), 'loop'), /这个版本/);
  assert.throws(() => prepare(make({ notes: ' '.repeat(1024 * 1024) })), /大小限制/);
  fs.writeFileSync(path.join(dir, 'setup.exe'), 'TEST');
  fs.writeFileSync(path.join(dir, 'app.pkg'), 'TEST');
  assert.throws(() => prepare(make({ size: 3 })), /大小/);
  assert.throws(() => prepare(make({ app: { ...app, sha256: '0'.repeat(64) } })), /sha256/);
  for (const edition of ['product', 'loop']) {
    const files = prepare(make(edition === 'loop' ? { edition } : {}), edition).files;
    assert.deepEqual(files.map(f => f.key), ['test/setup.exe', 'test/app.pkg']);
    assert.ok(files.every(f => f.md5 === md5(f.buf)));
  }
});

test('即使强制重发，也要先检查两种包，不能覆盖现行清单的同名不同内容包', async () => {
  const sha = text => crypto.createHash('sha256').update(text).digest('hex');
  const old = manifest('1.2.5', 100, { file: 'setup.exe', sha256: sha('old'), app: { file: 'app.pkg', sha256: sha('old') } });
  const initial = { 'latest.json': JSON.stringify(old), 'setup.exe': 'old', 'app.pkg': 'old' };
  for (const [exe, app] of [['setup.exe', 'new.pkg'], ['new.exe', 'app.pkg']]) {
    const b = bucket(initial);
    const next = manifest('1.2.5', 101, { file: exe, sha256: sha('new'), app: { file: app, sha256: sha('new') } });
    await assert.rejects(run(b, next, { force: true, files: [pkg(exe, 'new'), pkg(app, 'new')] }), /同名包.*回退/);
    assert.deepEqual(b.puts, []);
    assert.equal(b.stashes.length, 0);
    for (const [name, bytes] of Object.entries(initial)) assert.equal(b.objects.get(name).toString(), bytes);
  }
  const b = bucket(initial);
  await run(b, old, { force: true, files: [pkg('setup.exe', 'old'), pkg('app.pkg', 'old')] });
  assert.deepEqual(b.puts, ['latest.json']);
});
