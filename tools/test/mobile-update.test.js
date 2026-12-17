'use strict';
// 手机 App 的在线更新：发布端（tools/publish-mobile.js）和 App 启动页（product/mobile/web/boot.js）对得上。
// 签名用测试里现生成的钥匙；App 里真正核签名的是 Rust（src-tauri/src/lib.rs 的 verify_release），这里用 Node 的同一算法代替。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm'), crypto = require('node:crypto');
const { publishShell, publishApk, apkCert, signed, feedInfo } = require('../publish-mobile.js');

const ROOT = path.join(__dirname, '..', '..');
const BOOT = fs.readFileSync(path.join(ROOT, 'product/mobile/web/boot.js'), 'utf8');
const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const PUB = publicKey.export({ type: 'spki', format: 'pem' });
const other = crypto.generateKeyPairSync('ed25519').privateKey;
const FEED = feedInfo().base;
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const ab = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.length);
const quiet = () => {};

// 假的存储桶（key 不带 loop/ 前缀）+ 假的 App 运行环境
function bucket() {
  const objs = new Map(), puts = [];
  return {
    objs, puts,
    io: { get: async (k) => objs.get(k) || null, has: async (k) => objs.has(k), put: async (k, b, type, extra) => { puts.push([k, type, extra]); objs.set(k, Buffer.from(b)); } },
    fetch: async (url) => {
      const b = url.startsWith(FEED) ? objs.get(url.slice(FEED.length)) : null;
      return { ok: !!b, status: b ? 200 : 404, json: async () => JSON.parse(b), arrayBuffer: async () => ab(b), text: async () => String(b) };
    },
  };
}
function app(b, { version = '1.2.20', ls = new Map(), store = new Map() } = {}) {
  const io = {
    fetch: b.fetch,
    invoke: async (cmd, { body, sig }) => {
      assert.equal(cmd, 'verify_release');
      try { return crypto.verify(null, Buffer.from(body), PUB, Buffer.from(sig, 'hex')); } catch { return false; }
    },
    store: { get: async (k) => store.get(k), put: async (k, v) => { store.set(k, v); }, del: async (k) => { store.delete(k); }, keys: async () => [...store.keys()] },
    sha256: async (buf) => sha(Buffer.from(buf)),
    ls: { getItem: (k) => (ls.has(k) ? ls.get(k) : null), setItem: (k, v) => ls.set(k, v) },
  };
  const T = { io };
  vm.runInNewContext(BOOT, { LoopAppVersion: version, LoopAppBootTest: T, AbortSignal });
  return { api: T.api, store, ls };
}
// 手搭一个界面包放进桶里
function putShell(b, m, files, key = privateKey) {
  for (const [p, body] of Object.entries(files)) b.objs.set('mobile/shell/' + sha(body), Buffer.from(body));
  m = { kind: 'loop-mobile-shell', minApp: '1.2.20', ...m, files: Object.entries(files).map(([p, body]) => ({ path: p, sha256: sha(body), size: Buffer.byteLength(body) })) };
  b.objs.set('mobile/shell.json', signed(m, key, crypto.createPublicKey(key)));
  return m;
}
const FILES = { 'index.html': '<html><body><main></main><script src="/m.js" defer></script></body></html>', 'm.js': 'void 0;' };

test('App 查更新的地址就是发布用的存储桶；版本号可以有第四段', () => {
  const b = bucket();
  const { api } = app(b);
  assert.equal(api.FEED, FEED, 'App 查更新的地址要和发布用的存储桶一致');
  assert.equal(api.vcmp('1.2.20.1', '1.2.20'), 1);
  assert.equal(api.vcmp('1.2.21', '1.2.20.9'), 1);
  assert.equal(api.vcmp('1.2.20', '1.2.20.0'), 0);
});

test('新界面：签名对、文件对才下载，下次打开用；旧文件清掉；不比在用的新就不下', async () => {
  const b = bucket();
  putShell(b, { version: '1.2.20.1' }, FILES);
  const a = app(b);
  a.store.set('f:' + 'f'.repeat(64), new ArrayBuffer(1)); // 上一包剩下的
  assert.equal(await a.api.checkShell('1.2.20'), '1.2.20.1');
  assert.deepEqual([...a.store.keys()].sort(), ['f:' + sha(FILES['index.html']), 'f:' + sha(FILES['m.js']), 'shell'].sort());
  const c = await a.api.loadCached();
  assert.equal(c.version, '1.2.20.1');
  assert.equal(Buffer.from(c.files['m.js']).toString(), FILES['m.js']);
  assert.equal(await a.api.checkShell('1.2.20'), '', '已经下好的不重下');
  assert.equal(await a.api.checkShell('1.2.20.1'), '', '在用的就是它');
});

test('新界面：签名不对、清单类型不对、文件被换、要更新的安装包、不比随包的新，一律不收', async () => {
  let b = bucket(); putShell(b, { version: '1.2.20.1' }, FILES, other);
  let a = app(b);
  await assert.rejects(a.api.checkShell('1.2.20'), /签名不对/);
  assert.equal(a.store.size, 0);

  b = bucket(); putShell(b, { version: '1.2.20.1', kind: 'loop-android' }, FILES);
  a = app(b);
  await assert.rejects(a.api.checkShell('1.2.20'), /清单不对/);

  b = bucket(); putShell(b, { version: '1.2.20.1' }, FILES);
  b.objs.set('mobile/shell/' + sha(FILES['m.js']), Buffer.from('alert(1)'));
  a = app(b);
  await assert.rejects(a.api.checkShell('1.2.20'), /对不上/);
  assert.equal(a.store.has('shell'), false, '文件不全不写清单');

  b = bucket(); putShell(b, { version: '1.2.20.1', minApp: '1.2.21' }, FILES);
  a = app(b);
  assert.equal(await a.api.checkShell('1.2.20'), '');
  assert.equal(a.store.size, 0);

  b = bucket(); putShell(b, { version: '1.2.20' }, FILES);
  a = app(b);
  assert.equal(await a.api.checkShell('1.2.20'), '');

  b = bucket(); putShell(b, { version: '1.2.20.1' }, { 'm.js': 'x' }); // 没有 index.html
  a = app(b);
  assert.equal(await a.api.checkShell('1.2.20'), '');
  b = bucket(); putShell(b, { version: '1.2.20.1' }, { ...FILES, '../x.js': 'x' });
  a = app(b);
  assert.equal(await a.api.checkShell('1.2.20'), '');
});

test('本机存的新界面：每次打开重新核；文件被改、记成坏的、装了更新的安装包，就清掉用随包的', async () => {
  const b = bucket();
  putShell(b, { version: '1.2.20.1' }, FILES);
  const fresh = async (opts) => { const a = app(b, opts); await a.api.checkShell('1.2.20'); return a; };

  let a = await fresh();
  a.store.set('f:' + sha(FILES['m.js']), ab(Buffer.from('void 1;')));
  assert.equal(await a.api.loadCached(), null);
  assert.equal(a.store.size, 0);

  a = await fresh();
  a.ls.set('lp-shell-bad', '1.2.20.1');
  assert.equal(await a.api.loadCached(), null);
  assert.equal(a.store.size, 0);
  assert.equal(await a.api.checkShell('1.2.20'), '', '记成坏的版本不再下');

  a = await fresh();
  const later = app(b, { version: '1.2.21', store: a.store });
  assert.equal(await later.api.loadCached(), null);
  assert.equal(a.store.size, 0);
});

test('发手机界面：先传文件、最后传清单；没变不传；同版本又改了要换版本号；App 收得下', async () => {
  const b = bucket();
  const r = await publishShell({ io: b.io, key: privateKey, pubkey: PUB, version: '1.2.20.3', log: quiet });
  assert.equal(r.version, '1.2.20.3');
  assert.equal(b.puts.at(-1)[0], 'mobile/shell.json');
  assert.equal(b.puts.at(-1)[2]['cache-control'], 'no-cache');
  const m = JSON.parse(JSON.parse(b.objs.get('mobile/shell.json')).body);
  assert.deepEqual(m.files.map(f => f.path).sort(), ['app.css', 'app.js', 'index.html', 'm-channel.js', 'm-loader.js', 'm-media.js', 'm.css', 'm.js']);
  for (const f of m.files) assert.equal(sha(b.objs.get('mobile/shell/' + f.sha256)), f.sha256);
  assert.equal(b.puts.length, m.files.length + 1);

  // 装了的 App（1.2.20）收这一包
  const a = app(b);
  assert.equal(await a.api.checkShell('1.2.20'), '1.2.20.3');
  assert.match(Buffer.from((await a.api.loadCached()).files['index.html']).toString(), /id="b-scan"/);

  b.puts.length = 0;
  assert.equal((await publishShell({ io: b.io, key: privateKey, pubkey: PUB, version: '1.2.20.4', log: quiet })).skipped, true);
  assert.equal(b.puts.length, 0);

  // 线上同版本、但有个文件不一样（界面改过）→ 要求换版本号
  const prev = { ...m, files: m.files.map(f => (f.path === 'm.js' ? { ...f, sha256: '0'.repeat(64) } : f)) };
  b.objs.set('mobile/shell.json', signed(prev, privateKey, PUB));
  await assert.rejects(publishShell({ io: b.io, key: privateKey, pubkey: PUB, version: '1.2.20.3', log: quiet }), /--version 1\.2\.20\.4/);
  // 换了版本号：只传清单（文件都在桶里了）
  b.puts.length = 0;
  await publishShell({ io: b.io, key: privateKey, pubkey: PUB, version: '1.2.20.4', log: quiet });
  assert.deepEqual(b.puts.map(p => p[0]), ['mobile/shell.json']);
  // 私钥和公钥不是一对：不传
  await assert.rejects(publishShell({ io: bucket().io, key: other, pubkey: PUB, version: '1.2.20.5', log: quiet }), /不是一对/);
});

// 拼一个只有签名块的假安装包（结构同 APK Signature Scheme v2）
function fakeApk(cert) {
  const u32 = (n) => { const x = Buffer.alloc(4); x.writeUInt32LE(n); return x; };
  const u64 = (n) => { const x = Buffer.alloc(8); x.writeBigUInt64LE(BigInt(n)); return x; };
  const lp = (...bs) => { const c = Buffer.concat(bs); return Buffer.concat([u32(c.length), c]); };
  const signedData = Buffer.concat([lp(), lp(lp(cert))]); // 摘要（空）+ 证书
  const value = lp(lp(lp(signedData)));                   // signers → signer → signed data
  const pair = Buffer.concat([u64(4 + value.length), u32(0x7109871a), value]);
  const size = pair.length + 8 + 16;
  const block = Buffer.concat([u64(size), pair, u64(size), Buffer.from('APK Sig Block 42', 'latin1')]);
  const eocd = Buffer.alloc(22); eocd.writeUInt32LE(0x06054b50); eocd.writeUInt32LE(block.length, 16);
  return Buffer.concat([block, eocd]);
}

test('发安装包：核证书、不许倒退；清单签名、下载地址在发布桶里，老 App 收到提示', async (t) => {
  const cert = Buffer.from('假证书');
  const fp = sha(cert).toUpperCase().match(/../g).join(':');
  assert.deepEqual(apkCert(fakeApk(cert)), [fp]);
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'loop-apk-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'loop-android-1.2.21-release.apk');
  fs.writeFileSync(file, fakeApk(cert));

  const b = bucket();
  await assert.rejects(publishApk({ io: b.io, key: privateKey, pubkey: PUB, file, log: quiet }), /不是用回环正式证书签的/);
  const m = await publishApk({ io: b.io, key: privateKey, pubkey: PUB, file, cert: fp, now: 1, log: quiet });
  assert.equal(m.url, FEED + 'android/loop-1.2.21.apk');
  assert.ok(b.objs.get('android/loop-1.2.21.apk').equals(fakeApk(cert)));
  assert.equal(b.puts[0][2]['x-oss-meta-sha256'], sha(fakeApk(cert)));
  await assert.rejects(publishApk({ io: b.io, key: privateKey, pubkey: PUB, file, cert: fp, log: quiet }), /--force/);
  const old = path.join(dir, 'loop-android-1.2.19-release.apk');
  fs.copyFileSync(file, old);
  await assert.rejects(publishApk({ io: b.io, key: privateKey, pubkey: PUB, file: old, cert: fp, log: quiet }), /倒退/);
  await assert.rejects(publishApk({ io: b.io, key: privateKey, pubkey: PUB, file: path.join(dir, 'x.apk'), cert: fp, log: quiet }), /文件名/);

  assert.equal((await app(b).api.checkApk()).version, '1.2.21');
  assert.equal(await app(b, { version: '1.2.21' }).api.checkApk(), null, '已经是这版');
  // 下载地址不在发布桶的 android/ 下面：不提示（App 的打开网址权限也不放行）
  b.objs.set('android/latest.json', signed({ ...m, url: 'https://evil.example.com/loop.apk' }, privateKey, PUB));
  assert.equal(await app(b).api.checkApk(), null);
  b.objs.set('android/latest.json', signed({ ...m, url: FEED + 'android/../x.apk' }, privateKey, PUB));
  assert.equal(await app(b).api.checkApk(), null);
  // 拿界面清单冒充安装包清单
  b.objs.set('android/latest.json', signed({ ...m, kind: 'loop-mobile-shell' }, privateKey, PUB));
  await assert.rejects(app(b).api.checkApk(), /清单不对/);
  assert.equal(await app(bucket()).api.checkApk(), null, '还没发过安装包');
});

test('几处配置对得上：存储桶、CSP、打开网址的权限、Rust 用的公钥', () => {
  const conf = JSON.parse(fs.readFileSync(path.join(ROOT, 'product/mobile/src-tauri/tauri.conf.json'), 'utf8'));
  assert.ok(/connect-src [^;]*/.exec(conf.app.security.csp)[0].split(' ').includes(FEED), 'CSP 要放行 ' + FEED);
  const cap = JSON.parse(fs.readFileSync(path.join(ROOT, 'product/mobile/src-tauri/capabilities/mobile.json'), 'utf8'));
  const open = cap.permissions.find(p => p.identifier === 'opener:allow-open-url');
  assert.deepEqual(open.allow, [{ url: FEED + 'android/*' }]);
  const lib = fs.readFileSync(path.join(ROOT, 'product/mobile/src-tauri/src/lib.rs'), 'utf8');
  const inc = /include_str!\("([^"]+)"\)/.exec(lib)[1];
  assert.equal(path.resolve(ROOT, 'product/mobile/src-tauri/src', inc), path.join(ROOT, 'product', 'update-pubkey.pem'));
});
