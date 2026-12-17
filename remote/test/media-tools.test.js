'use strict';
// N2 ② 视频工具自动备好：先找已有的，没有就按签名清单下载、核对、原子生效
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const T = require('../../local/media-tools.js');

const EXE = process.platform === 'win32' ? '.exe' : '';
const kp = crypto.generateKeyPairSync('ed25519');
const pub = kp.publicKey.export({ type: 'spki', format: 'pem' });
const FEED = 'https://bucket.example/loop/latest.json';

function makeRelease({ version = '9.0.2', tamper = null, key = kp.privateKey } = {}) {
  const blobs = {}, files = [];
  for (const n of ['ffmpeg', 'ffprobe']) {
    const body = Buffer.from(`fake ${n} ${version} `.repeat(5000));
    const gz = zlib.gzipSync(body);
    const rel = `ffmpeg-${version}/${n}${EXE}.gz`;
    blobs[new URL(rel, new URL(`tools/ffmpeg-${T.PLATFORM}.json`, FEED)).href] = tamper === n ? zlib.gzipSync(Buffer.from('evil')) : gz;
    files.push({ name: n + EXE, gz: rel, sha256: crypto.createHash('sha256').update(body).digest('hex'), size: body.length, gzSize: tamper === n ? zlib.gzipSync(Buffer.from('evil')).length : gz.length });
  }
  const m = { v: 1, tool: 'ffmpeg', platform: T.PLATFORM, version, license: 'GPL-3.0', source: 'https://example/src', files };
  m.sig = crypto.sign(null, Buffer.from(T.signedText(m)), key).toString('base64');
  return { m, blobs };
}

function fakeFetch(rel, { manifestStatus = 200 } = {}) {
  const calls = [];
  const fn = async (url) => {
    calls.push(url);
    const u = url.split('?')[0];
    if (u.endsWith('.json')) return manifestStatus === 200 ? new Response(JSON.stringify(rel.m)) : new Response('no', { status: manifestStatus });
    if (rel.blobs[u]) return new Response(rel.blobs[u]);
    return new Response('missing', { status: 404 });
  };
  fn.calls = calls;
  return fn;
}

const tmp = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mtools-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const NOENV = { PATH: '' };
// 机器上可能真装着 ffmpeg（VPS 的 /usr/bin）：下载相关的用例只看给定 PATH，不看常见安装位置
const T0 = T;
const Tx = { ...T0, ensure: (o) => T0.ensure({ common: [], ...o }), find: (o) => T0.find({ common: [], ...o }) };

test('find：回环自己下的优先，其次 PATH，再其次常见安装位置', (t) => {
  const d = tmp(t);
  const has = new Set();
  const exists = (p) => has.has(p);
  const add = (dir) => { has.add(path.join(dir, 'ffmpeg' + EXE)); has.add(path.join(dir, 'ffprobe' + EXE)); };
  assert.equal(Tx.find({ dataDir: d, env: { PATH: path.join(d, 'p') }, exists }), null);
  add(path.join(d, 'p'));
  assert.equal(Tx.find({ dataDir: d, env: { PATH: path.join(d, 'p') }, exists }).source, 'path');
  fs.mkdirSync(T.toolsDir(d), { recursive: true });
  fs.writeFileSync(path.join(T.toolsDir(d), 'current.json'), JSON.stringify({ version: '9.0.2' }));
  add(path.join(T.toolsDir(d), '9.0.2'));
  const own = Tx.find({ dataDir: d, env: { PATH: path.join(d, 'p') }, exists });
  assert.equal(own.source, 'loop');
  assert.equal(own.version, '9.0.2');
  // current.json 里的版本不能带路径
  fs.writeFileSync(path.join(T.toolsDir(d), 'current.json'), JSON.stringify({ version: '../../x' }));
  assert.equal(Tx.find({ dataDir: d, env: NOENV, exists }), null);
});

test('ensure：下载、核对、生效；再调用不重下；几单同时要只下一份', async (t) => {
  const d = tmp(t);
  const rel = makeRelease();
  const f = fakeFetch(rel);
  const prog = [];
  const [a, b] = await Promise.all([
    Tx.ensure({ dataDir: d, feed: FEED, pubkey: pub, env: NOENV, fetchImpl: f, onProgress: (p) => prog.push(p) }),
    Tx.ensure({ dataDir: d, feed: FEED, pubkey: pub, env: NOENV, fetchImpl: f }),
  ]);
  assert.equal(a.ffmpeg, b.ffmpeg);
  assert.equal(f.calls.filter(u => u.includes('.json')).length, 1, '只取一次清单');
  assert.equal(a.source, 'loop');
  assert.match(fs.readFileSync(a.ffmpeg, 'utf8'), /^fake ffmpeg 9\.0\.2/);
  assert.ok(prog.some(p => p.state === 'downloading' && /只需一次/.test(p.text)));
  assert.equal(prog[prog.length - 1].state, 'done');
  assert.equal(JSON.parse(fs.readFileSync(path.join(T.toolsDir(d), 'current.json'), 'utf8')).license, 'GPL-3.0');
  const n = f.calls.length;
  await Tx.ensure({ dataDir: d, feed: FEED, pubkey: pub, env: NOENV, fetchImpl: f });
  assert.equal(f.calls.length, n, '已经有了不再下载');
});

test('ensure：签名不对、文件被换都不生效，也不留半截', async (t) => {
  const d = tmp(t);
  const other = crypto.generateKeyPairSync('ed25519').privateKey;
  await assert.rejects(Tx.ensure({ dataDir: d, feed: FEED, pubkey: pub, env: NOENV, fetchImpl: fakeFetch(makeRelease({ key: other })) }), /签名不对/);
  await assert.rejects(Tx.ensure({ dataDir: d, feed: FEED, pubkey: pub, env: NOENV, fetchImpl: fakeFetch(makeRelease({ tamper: 'ffprobe' })) }), /校验不通过/);
  const left = fs.existsSync(T.toolsDir(d)) ? fs.readdirSync(T.toolsDir(d)) : [];
  assert.deepEqual(left, [], '没有版本目录、没有 .part、没有 current.json');
  assert.equal(Tx.find({ dataDir: d, env: NOENV, exists: (p) => p.startsWith(d) && fs.existsSync(p) }), null);
});

test('ensure：清单改了平台或文件名带路径也拒绝', () => {
  const { m } = makeRelease();
  assert.throws(() => T.verifyToolManifest({ ...m, platform: 'linux-arm' }, pub), /格式不对/);
  const bad = { ...m, files: m.files.map((f, i) => (i ? f : { ...f, gz: '../../evil.gz' })) };
  assert.throws(() => T.verifyToolManifest(bad, pub), /格式不对/);
});

test('ensure：更新源没有这台电脑的版本 / 开发版没配更新源时说人话', async (t) => {
  const d = tmp(t);
  await assert.rejects(Tx.ensure({ dataDir: d, feed: FEED, pubkey: pub, env: NOENV, fetchImpl: fakeFetch(makeRelease(), { manifestStatus: 404 }) }),
    (e) => /还没提供/.test(e.message) && /重新检测/.test(e.hint));
  await assert.rejects(Tx.ensure({ dataDir: d, feed: '', pubkey: '', env: NOENV }), (e) => /没有视频工具/.test(e.message) && !!e.hint);
});
