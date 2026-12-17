'use strict';
// N2 ⑦ 回环自带 Git：没装 Git 的电脑按签名清单下官方 MinGit 包、核对、用系统 tar.exe 解开、试跑后才生效
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { execFileSync } = require('child_process');
const G = require('../../local/git-tool.js');
const M = require('../../local/media-tools.js');

const win = process.platform === 'win32';
const kp = crypto.generateKeyPairSync('ed25519');
const pub = kp.publicKey.export({ type: 'spki', format: 'pem' });
const FEED = 'https://bucket.example/loop/latest.json';
const tmp = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gtool-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');

// 用系统 tar.exe 做一个和 MinGit 同样布局的小 zip（cmd/git.exe 只是占位，试跑由 exec 假装）
function fakeZip(dir) {
  const src = path.join(dir, 'src');
  fs.mkdirSync(path.join(src, 'cmd'), { recursive: true });
  fs.mkdirSync(path.join(src, 'mingw64', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(src, 'cmd', 'git.exe'), 'placeholder');
  fs.writeFileSync(path.join(src, 'mingw64', 'bin', 'git.exe'), 'placeholder');
  const zip = path.join(dir, 'MinGit.zip');
  execFileSync(tar, ['-a', '-cf', zip, '-C', src, 'cmd', 'mingw64'], { windowsHide: true });
  return fs.readFileSync(zip);
}

function release(body, { tamper = false, files } = {}) {
  const gz = zlib.gzipSync(body);
  const rel = 'git-2.56.1.2/MinGit.zip.gz';
  const mUrl = new URL(`tools/git-${M.PLATFORM}.json`, FEED).href;
  const bad = zlib.gzipSync(Buffer.from('evil'));
  const m = { v: 1, tool: 'git', platform: M.PLATFORM, version: '2.56.1.2', license: 'GPL-2.0', source: 'https://example/src',
    files: files || [{ name: 'MinGit.zip', gz: rel, sha256: crypto.createHash('sha256').update(body).digest('hex'), size: body.length, gzSize: (tamper ? bad : gz).length }] };
  m.sig = crypto.sign(null, Buffer.from(M.signedText(m)), kp.privateKey).toString('base64');
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    const u = url.split('?')[0];
    if (u === mUrl) return new Response(JSON.stringify(m));
    if (u === new URL(rel, mUrl).href) return new Response(tamper ? bad : gz);
    return new Response('missing', { status: 404 });
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}
const fakeExec = (real) => async (file, args, opts) => args[0] === '--version' ? 'git version 2.56.1.windows.2\n' : real(file, args, opts);
const realExec = (file, args) => execFileSync(file, args, { windowsHide: true }).toString();

test('ensure：下载、核对、解开、试跑后生效；再调用不重下（非 Windows 不下，照旧要自己装）', async (t) => {
  const d = tmp(t);
  if (!win) { // 自带 Git 只给 Windows 新手：Linux / macOS 上系统包管理器装 git，不走下载
    await assert.rejects(G.ensure({ dataDir: d, feed: FEED, pubkey: pub }), /没有 Git/);
    assert.strictEqual(G.find({ dataDir: d }), null);
    return;
  }
  const f = release(fakeZip(d));
  const prog = [];
  let readyCalls = 0;
  const off = G.onReady(() => { readyCalls++; }); // 节点靠它在下好后重新自检
  t.after(off);
  const [a, b] = await Promise.all([
    G.ensure({ dataDir: d, feed: FEED, pubkey: pub, fetchImpl: f, exec: fakeExec(realExec), onProgress: (p) => prog.push(p.state) }),
    G.ensure({ dataDir: d, feed: FEED, pubkey: pub, fetchImpl: f, exec: fakeExec(realExec) }),
  ]);
  assert.strictEqual(a.git, path.join(d, 'tools', 'git', '2.56.1.2', 'cmd', 'git.exe'));
  assert.strictEqual(b.git, a.git);
  assert.ok(fs.existsSync(path.join(d, 'tools', 'git', '2.56.1.2', 'mingw64', 'bin', 'git.exe')));
  assert.deepStrictEqual(fs.readdirSync(path.join(d, 'tools', 'git')).sort(), ['2.56.1.2', 'current.json']); // 不留 .part 和压缩包
  assert.strictEqual(f.calls.length, 2, '两单同时要只下一份');
  assert.strictEqual(readyCalls, 1, '下好后通知一次');
  for (const s of ['checking', 'downloading', 'unpacking', 'done']) assert.ok(prog.includes(s), s);
  assert.strictEqual(G.find({ dataDir: d }).git, a.git);
  await G.ensure({ dataDir: d, feed: FEED, pubkey: pub, fetchImpl: f });
  assert.strictEqual(f.calls.length, 2, '下过了不再下');
});

test('ensure：包被换、试跑不过都不生效，也不留半截', async (t) => {
  const d = tmp(t);
  if (!win) { await assert.rejects(G.ensure({ dataDir: d, feed: FEED, pubkey: pub, fetchImpl: release(Buffer.from('x')) }), /没有 Git/); return; }
  const body = fakeZip(d);
  await assert.rejects(G.ensure({ dataDir: d, feed: FEED, pubkey: pub, fetchImpl: release(body, { tamper: true }), exec: fakeExec(realExec) }), /校验不通过|比清单说的大/);
  await assert.rejects(G.ensure({ dataDir: d, feed: FEED, pubkey: pub, fetchImpl: release(body), exec: async (file, args, o) => args[0] === '--version' ? 'oops' : realExec(file, args, o) }), /跑不起来/);
  assert.deepStrictEqual(fs.readdirSync(path.join(d, 'tools', 'git')), []);
  assert.strictEqual(G.find({ dataDir: d }), null);
});

test('清单：缺 MinGit.zip、签名不对都拒绝；ffmpeg 清单的检查不变', () => {
  const m = { v: 1, tool: 'git', platform: M.PLATFORM, version: '1', files: [{ name: 'other.zip', gz: 'git-1/other.zip.gz', sha256: 'a'.repeat(64), size: 1, gzSize: 1 }] };
  m.sig = crypto.sign(null, Buffer.from(M.signedText(m)), kp.privateKey).toString('base64');
  assert.throws(() => M.verifyToolManifest(m, pub, { tool: 'git' }), /Git清单缺 MinGit\.zip/);
  const ok = { ...m, files: [{ ...m.files[0], name: 'MinGit.zip', gz: 'git-1/MinGit.zip.gz' }] };
  ok.sig = crypto.sign(null, Buffer.from(M.signedText(ok)), crypto.generateKeyPairSync('ed25519').privateKey).toString('base64');
  assert.throws(() => M.verifyToolManifest(ok, pub, { tool: 'git' }), /Git清单签名不对/);
  assert.throws(() => M.verifyToolManifest({ ...ok, tool: 'ffmpeg' }, pub), /视频工具清单缺 ffmpeg/);
});

test('开发版、非 Windows 不自动下，说清怎么办', async (t) => {
  const d = tmp(t);
  await assert.rejects(G.ensure({ dataDir: d, feed: '', pubkey: pub }), (e) => /没有 Git/.test(e.message) && /git-scm\.com/.test(e.hint));
  assert.strictEqual(await G.ready({ dataDir: d, has: () => true }), true);
  const prev = process.env.VPSC_EDITION; delete process.env.VPSC_EDITION;
  t.after(() => { if (prev === undefined) delete process.env.VPSC_EDITION; else process.env.VPSC_EDITION = prev; });
  assert.strictEqual(await G.ready({ dataDir: d, has: () => false }), false, '开发目录没有更新源：照旧报需要装 Git');
});

test('gitBinary：PATH 上没有时用回环自带的；AI 的 PATH 也接上（非 Windows 不认自带的）', (t) => {
  const d = tmp(t);
  const ver = path.join(d, 'tools', 'git', '2.56.1.2', 'cmd');
  fs.mkdirSync(ver, { recursive: true });
  fs.writeFileSync(path.join(ver, 'git.exe'), 'x');
  fs.writeFileSync(path.join(d, 'tools', 'git', 'current.json'), JSON.stringify({ version: '2.56.1.2' }));
  const cfg = require('../../local/node-config.js');
  const prev = process.env.PATH;
  t.after(() => { process.env.PATH = prev; cfg.useOwnGit(''); });
  process.env.PATH = d;
  cfg.useOwnGit('');
  assert.throws(() => cfg.gitBinary(), /找不到本机 Git/);
  cfg.useOwnGit(d);
  if (!win) { assert.throws(() => cfg.gitBinary(), /找不到本机 Git/); return; }
  assert.strictEqual(cfg.gitBinary(), path.join(ver, 'git.exe'));
  const env = require('../../local/exec-tools.js').extendPath({ Path: 'C:\\Windows' }, d, { find: () => null });
  assert.ok(env.Path.split(';').includes(ver), env.Path);
});
