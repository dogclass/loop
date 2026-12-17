'use strict';
// 回环萌宠导入（验收 docs/acceptance/loop-pet-1.md P1 第 3 项）：文件名关键字归类、窗口里自己解 zip（坏包、超大包、压缩炸弹、路径穿越）、
// 本机导入接口 local/pet.js（类型、大小、路径限制、realpath、手机调不了）。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { Readable, Duplex } = require('node:stream');

// 老 Node（< 21.2，比如 VPS）的 DecompressionStream 不认 'deflate-raw'，浏览器都认。测试里用 zlib 补上，被测的 pet-zip.js 不变
(() => {
  try { new DecompressionStream('deflate-raw'); return; } catch { /* 下面补 */ }
  const Native = globalThis.DecompressionStream;
  globalThis.DecompressionStream = class {
    constructor(format) {
      if (format !== 'deflate-raw') return new Native(format);
      const { readable, writable } = Duplex.toWeb(zlib.createInflateRaw());
      this.readable = readable; this.writable = writable;
    }
  };
})();
const core = require('../../local/public/loop/pet/pet-core.js');
const petZip = require('../../local/public/loop/pet/pet-zip.js');
const { createPet, BODY_MAX } = require('../../local/pet.js');

const tmp = (t) => { const d = fs.mkdtempSync(path.join(process.env.VPSC_TEST_TMP || os.tmpdir(), 'loop-pet-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(24, 1)]);
const GIF = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(16, 2)]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(16, 3)]);

// 拼一个 zip：entries = [{ name, data, store?, flags?, crc?, usize? }]
function makeZip(entries) {
  const locals = [], centrals = [];
  let off = 0;
  for (const e of entries) {
    const data = Buffer.from(e.data || '');
    const comp = e.store ? data : zlib.deflateRawSync(data);
    const name = e.rawName || Buffer.from(e.name, 'utf8'); // rawName：旧压缩软件写的非 UTF-8 文件名，不打 UTF-8 标记
    const crc = e.crc ?? petZip.crc32(data), usize = e.usize ?? data.length, flags = (e.flags ?? 0) | (e.rawName ? 0 : 0x800), method = e.store ? 0 : 8;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(flags, 6); lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(usize, 22); lh.writeUInt16LE(name.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(flags, 8); ch.writeUInt16LE(method, 10);
    ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(usize, 24); ch.writeUInt16LE(name.length, 28); ch.writeUInt32LE(off, 42);
    locals.push(lh, name, comp); centrals.push(ch, name);
    off += 30 + name.length + comp.length;
  }
  const cd = Buffer.concat(centrals), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
  return new Uint8Array(Buffer.concat([...locals, cd, end]));
}
const manifest = (extra = {}) => ({ id: 'cat', name: '小猫', model: 'claude', engine: 'actionpack', actions: { idle: ['idle.png'], jump: ['happy.gif'] }, ...extra });

test('多选图片按文件名关键字归到各状态', () => {
  const cases = {
    'idle.png': 'idle', 'Stand_01.webp': 'idle', 'breathing.gif': 'idle','breathe.gif': 'idle', '待机1.png': 'idle',
    'work.webp': 'running', 'coding-2.gif': 'running', 'think.png': 'running', 'running.apng': 'running', '思考.png': 'running', 'typeAnim.webp': 'running',
    'wait.png': 'waiting', 'ask_user.png': 'waiting', '等待.gif': 'waiting', 'review.webp': 'review', 'checking.png': 'review', 'read.png': 'review', '检查.png': 'review',
    'error.png': 'failed', 'fail02.gif': 'failed', 'cry.webp': 'failed', '429.png': 'failed', '报错.png': 'failed', '哭哭.gif': 'failed',
    'happy.png': 'jump', 'jump.gif': 'jump', 'dance.webp': 'jump', 'pat.png': 'jump', '开心.png': 'jump', '摸头.gif': 'jump',
    'wave.png': 'wave', 'hi.gif': 'wave', 'hello.webp': 'wave', '打招呼.png': 'wave', 'sleep.png': 'sleep', 'zzz.gif': 'sleep', '睡觉.webp': 'sleep',
    // 认「词」：codex_ 开头不会被当成 code（在跑），think 里的 hi 不算打招呼，claude 不算 read
    'codex_idle.png': 'idle', 'codex.png': null, 'thinking.png': 'running', 'claude.png': null, 'happy_wave.gif': 'wave', 'a/b/sleep.png': 'sleep',
  };
  for (const [name, want] of Object.entries(cases)) assert.equal(core.classifyName(name), want, name);
});

test('zip：读出 manifest 和同层图片，文件名清洗后 actions 跟着改；存储和 deflate 都认，GBK 文件名也认', async () => {
  const zip = makeZip([
    { name: 'pack/', data: '' },
    { name: 'pack/manifest.json', data: JSON.stringify(manifest({ actions: { idle: ['idle.png'], jump: ['开心 1.GIF'] } })) },
    { name: 'pack/idle.png', data: PNG, store: true },
    { name: 'pack/开心 1.GIF', data: GIF },
    { name: 'pack/notes.txt', data: 'hello' },
    { name: 'pack/sub/other.png', data: PNG },
    { name: '__MACOSX/pack/._idle.png', data: 'x' },
    { name: 'pack/.DS_Store', data: 'x' },
  ]);
  const files = await petZip.readZip(zip);
  assert.deepEqual(files.map((f) => f.path), ['pack/manifest.json', 'pack/idle.png', 'pack/开心 1.GIF', 'pack/notes.txt', 'pack/sub/other.png']);
  const got = petZip.fromFiles(files);
  assert.deepEqual(got.images.map((x) => x.name), ['idle.png', '开心_1.gif']);
  assert.deepEqual(got.manifest.actions, { idle: ['idle.png'], jump: ['开心_1.gif'] });
  assert.deepEqual(got.skipped, ['pack/notes.txt', 'pack/sub/other.png']);
  assert.deepEqual(Buffer.from(got.images[1].data), GIF);
  assert.equal(core.validateManifest(got.manifest, { files: got.images.map((x) => x.name) }).id, 'cat');
  // 没有 manifest：图片全部交给界面归类
  const loose = petZip.fromFiles(await petZip.readZip(makeZip([{ name: 'a/idle.png', data: PNG }, { name: 'b/run.webp', data: WEBP }])));
  assert.equal(loose.manifest, null);
  assert.deepEqual(loose.images.map((x) => [x.name, core.classifyName(x.name)]), [['idle.png', 'idle'], ['run.webp', 'running']]);
  // 旧压缩软件不标 UTF-8 的 GBK 文件名
  const gbName = Buffer.concat([Buffer.from([0xb4, 0xfd, 0xbb, 0xfa]), Buffer.from('.png')]); // 「待机.png」的 GBK
  const decoded = await petZip.readZip(makeZip([{ rawName: gbName, data: PNG }, { name: 'ok.png', data: PNG }]));
  assert.deepEqual(decoded.map((f) => f.name), ['待机.png', 'ok.png']);
  assert.equal(core.classifyName(decoded[0].name), 'idle');
});

test('zip：坏包、超大包、压缩炸弹、路径穿越、加密、校验不对都整包拒收', async () => {
  const no = (bytes, re, opt) => assert.rejects(petZip.readZip(bytes, opt), re);
  await no(new Uint8Array(Buffer.from('not a zip at all, really')), /不是 zip/);
  const good = makeZip([{ name: 'idle.png', data: PNG }]);
  await no(good.subarray(0, good.length - 30), /不是 zip|目录损坏/);
  const cut = Buffer.from(good); cut.writeUInt32LE(0, 0); // 本地文件头坏了
  await no(new Uint8Array(cut), /文件头损坏/);
  await no(makeZip([{ name: '../evil.png', data: PNG }]), /不安全的路径/);
  await no(makeZip([{ name: 'ok.png', data: PNG }, { name: 'a/../../evil.png', data: PNG }]), /不安全的路径/);
  await no(makeZip([{ name: '/abs.png', data: PNG }]), /不安全的路径/);
  await no(makeZip([{ name: 'C:/win.png', data: PNG }]), /不安全的路径/);
  await no(makeZip([{ name: '..\\back.png', data: PNG }]), /不安全的路径/);
  await no(makeZip([{ name: 'x.png', data: PNG, flags: 1 }]), /加密/);
  await no(makeZip([{ name: 'x.png', data: PNG, crc: 12345 }]), /校验不对/);
  await no(makeZip([{ name: 'x.png', data: PNG, usize: 21 * 1024 * 1024 }]), /超过 20 MB/);
  await no(makeZip([{ name: 'a.png', data: PNG, usize: 15 * 1024 * 1024 }, { name: 'b.png', data: PNG, usize: 15 * 1024 * 1024 }]), /超过 20 MB/);
  await no(makeZip([{ name: 'bomb.png', data: Buffer.alloc(200000), usize: 100 }]), /比标的大/);
  await no(makeZip([{ name: 'x.png', data: PNG }]), /超过 1 KB/, { maxBytes: 10 });
  const big = new Uint8Array(core.LIMITS.packBytes + 1);
  await no(big, /超过 20 MB/);
  const corrupt = makeZip([{ name: 'x.png', data: Buffer.alloc(5000, 7) }]);
  const c2 = Buffer.from(corrupt); for (let i = 40; i < 60; i++) c2[i] ^= 0xff;
  await no(new Uint8Array(c2), /损坏/);
  await no(makeZip(Array.from({ length: 3 }, (_, i) => ({ name: i + '.png', data: PNG }))), /太多/, { maxEntries: 2 });
  assert.throws(() => petZip.fromFiles([{ path: 'manifest.json', name: 'manifest.json', data: new TextEncoder().encode('{bad') }]), /不是合法的 JSON/);
});

// ---------------------------------------------------------------- 本机接口
function jsonOut(res, code, body) { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(body)); }
async function readBody(req, byteLimit) { // 同 local/server.js 的 readBody
  let s = '', bytes = 0;
  req.setEncoding('utf8');
  for await (const c of req) { s += c; if (byteLimit) bytes += Buffer.byteLength(c); if (byteLimit ? bytes > byteLimit : s.length > 1e5) throw new Error('too large'); }
  return s ? JSON.parse(s) : {};
}
function harness(t) {
  const root = tmp(t), dir = path.join(root, 'control', 'pets');
  const handle = createPet({ dir, json: jsonOut, readBody });
  async function call(method, url, body, headers = {}) {
    const raw = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body);
    const req = Readable.from(raw ? [Buffer.from(raw)] : []);
    Object.assign(req, { method, headers: { 'content-type': 'application/json', ...headers } });
    const res = { code: 0, headers: {}, chunks: [], writeHead(c, h) { this.code = c; this.headers = h; }, end(b) { if (b) this.chunks.push(Buffer.from(b)); } };
    await handle(req, res, new URL(url, 'http://x'));
    const buf = Buffer.concat(res.chunks);
    return { code: res.code, headers: res.headers, buf, body: /json/.test(res.headers['content-type'] || '') ? JSON.parse(buf.toString()) : null };
  }
  const files = (list) => list.map(([name, data]) => ({ name, data: Buffer.from(data).toString('base64') }));
  return { root, dir, call, files };
}

test('导入接口：存到 control/pets/<id>/，列表给图片地址，取图带 nosniff 和沙箱；替换、删除都只动 pets 目录', async (t) => {
  const h = harness(t);
  const empty = await h.call('GET', '/api/pet/packs');
  assert.equal(empty.code, 200);
  // 内置包一个角色可以有几套：按角色排，每个角色的默认那套在前
  assert.deepEqual(empty.body.builtin.map((p) => p.id), ['claude-genki', 'claude-quiet', 'codex-zzp', 'gemini-twin', 'gemini-cat', 'generic']);
  assert.deepEqual(empty.body.builtin.map((p) => p.model), ['claude', 'claude', 'codex', 'gemini', 'gemini', 'generic']);
  assert.equal(empty.body.builtin[0].urls['idle.webp'], 'loop/pet/packs/claude-genki/idle.webp');
  assert.equal(empty.body.builtin[5].urls['generic.svg'], 'loop/pet/packs/generic/generic.svg');
  assert.deepEqual(empty.body.packs, []);
  const ok = await h.call('POST', '/api/pet/import', { manifest: manifest(), files: h.files([['idle.png', PNG], ['happy.gif', GIF], ['extra.webp', WEBP]]) });
  assert.equal(ok.code, 200, JSON.stringify(ok.body));
  assert.deepEqual(fs.readdirSync(path.join(h.dir, 'cat')).sort(), ['happy.gif', 'idle.png', 'manifest.json'], '只存 actions 用到的图');
  assert.deepEqual(fs.readdirSync(h.dir), ['cat'], '暂存目录不留');
  const listed = (await h.call('GET', '/api/pet/packs')).body.packs;
  assert.equal(listed.length, 1); assert.equal(listed[0].urls['idle.png'], '/api/pet/file?id=cat&name=idle.png');
  const img = await h.call('GET', listed[0].urls['idle.png']);
  assert.equal(img.code, 200); assert.equal(img.headers['content-type'], 'image/png'); assert.equal(img.headers['x-content-type-options'], 'nosniff');
  assert.match(img.headers['content-security-policy'], /sandbox/); assert.deepEqual(img.buf, PNG);
  assert.equal((await h.call('GET', '/api/pet/file?id=cat&name=..%2Fcat%2Fidle.png')).code, 400);
  assert.equal((await h.call('GET', '/api/pet/file?id=cat&name=manifest.json')).code, 400, '不能当图取 manifest');
  assert.equal((await h.call('GET', '/api/pet/file?id=..&name=idle.png')).code, 400);
  assert.equal((await h.call('GET', '/api/pet/file?id=dog&name=idle.png')).code, 404);
  // 同 id 再导：默认 409，勾了替换才覆盖
  const again = await h.call('POST', '/api/pet/import', { manifest: manifest({ name: '新猫', actions: { idle: ['idle.png'] } }), files: h.files([['idle.png', PNG]]) });
  assert.equal(again.code, 409);
  const replaced = await h.call('POST', '/api/pet/import', { manifest: manifest({ name: '新猫', actions: { idle: ['idle.png'] } }), files: h.files([['idle.png', PNG]]), replace: true });
  assert.equal(replaced.code, 200); assert.equal(replaced.body.pack.name, '新猫');
  assert.deepEqual(fs.readdirSync(path.join(h.dir, 'cat')).sort(), ['idle.png', 'manifest.json']);
  assert.deepEqual(fs.readdirSync(h.dir), ['cat']);
  // 坏 manifest 的包不列出来
  fs.mkdirSync(path.join(h.dir, 'broken')); fs.writeFileSync(path.join(h.dir, 'broken', 'manifest.json'), '{');
  assert.deepEqual((await h.call('GET', '/api/pet/packs')).body.packs.map((p) => p.id), ['cat']);
  assert.equal((await h.call('POST', '/api/pet/remove', { id: 'cat' })).code, 200);
  assert.equal(fs.existsSync(path.join(h.dir, 'cat')), false);
  assert.equal((await h.call('POST', '/api/pet/remove', { id: 'cat' })).code, 404);
  assert.equal((await h.call('POST', '/api/pet/remove', { id: '../control' })).code, 400);
  assert.ok(fs.existsSync(path.join(h.root, 'control')), '删除不碰 pets 外面');
});

test('导入接口：只收 JSON、只收真图片和清洗过的名字、单包 20 MB、请求方法和路径都要对', async (t) => {
  const h = harness(t);
  const post = (body, headers) => h.call('POST', '/api/pet/import', body, headers);
  const m = manifest({ actions: { idle: ['idle.png'] } });
  assert.equal((await post({ manifest: m, files: h.files([['idle.png', PNG]]) }, { 'content-type': 'text/plain' })).code, 415);
  assert.equal((await post('{oops')).code, 400);
  assert.equal((await h.call('GET', '/api/pet/import')).code, 405);
  assert.equal((await h.call('PUT', '/api/pet/packs')).code, 405);
  assert.equal((await h.call('GET', '/api/pet/whatever')).code, 404);
  const bad = async (body, code, re) => { const r = await post(body); assert.equal(r.code, code, JSON.stringify(r.body)); assert.match(r.body.error, re); };
  await bad({ manifest: m }, 400, /files/);
  await bad({ manifest: m, files: [] }, 400, /1 到/);
  await bad({ manifest: m, files: h.files([['../idle.png', PNG]]) }, 400, /文件名不合规/);
  await bad({ manifest: m, files: h.files([['idle.svg', '<svg/>']]) }, 400, /文件名不合规/);
  await bad({ manifest: m, files: h.files([['run.js', 'alert(1)']]) }, 400, /文件名不合规/);
  await bad({ manifest: m, files: h.files([['manifest.json', '{}']]) }, 400, /文件名不合规/);
  await bad({ manifest: m, files: h.files([['idle.png', '<html>not png</html>']]) }, 400, /不是真的 png/);
  await bad({ manifest: m, files: h.files([['idle.png', GIF]]) }, 400, /不是真的 png/);
  await bad({ manifest: m, files: [{ name: 'idle.png', data: '***' }] }, 400, /base64/);
  await bad({ manifest: m, files: h.files([['idle.png', PNG], ['idle.png', PNG]]) }, 400, /重复/);
  await bad({ manifest: { ...m, id: '../x' }, files: h.files([['idle.png', PNG]]) }, 400, /id/);
  await bad({ manifest: { ...m, actions: { idle: ['nope.png'] } }, files: h.files([['idle.png', PNG]]) }, 400, /不在包里/);
  await bad({ manifest: m, files: Array.from({ length: core.LIMITS.files + 1 }, (_, i) => ({ name: i + '.png', data: PNG.toString('base64') })) }, 400, /1 到/);
  // 解码后超过 20 MB（请求本身没超过接口上限）
  const half = Buffer.concat([PNG, Buffer.alloc(10.5 * 1024 * 1024)]).toString('base64');
  await bad({ manifest: m, files: [{ name: 'idle.png', data: half }, { name: 'b.png', data: half }] }, 413, /20 MB/);
  // 请求体超过接口上限：先看 content-length，没给也在读的时候截断
  assert.equal((await post({ manifest: m, files: [] }, { 'content-length': String(BODY_MAX + 1) })).code, 413);
  const huge = JSON.stringify({ manifest: m, files: [{ name: 'idle.png', data: 'A'.repeat(BODY_MAX) }] });
  assert.equal((await post(huge)).code, 413);
  assert.deepEqual(fs.existsSync(h.dir) ? fs.readdirSync(h.dir) : [], [], '失败的导入什么都不留');
});

test('导入接口：pets 目录里指向外面的链接不读、不覆盖、不删', async (t) => {
  const h = harness(t);
  const outside = path.join(h.root, 'outside');
  fs.mkdirSync(outside); fs.mkdirSync(h.dir, { recursive: true });
  fs.writeFileSync(path.join(outside, 'manifest.json'), JSON.stringify(manifest({ id: 'evil', actions: { idle: ['idle.png'] } })));
  fs.writeFileSync(path.join(outside, 'idle.png'), PNG);
  // Windows 用目录联接（不要管理员权限），其他系统用符号链接
  fs.symlinkSync(outside, path.join(h.dir, 'evil'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.deepEqual((await h.call('GET', '/api/pet/packs')).body.packs, [], '链到外面的包不列');
  assert.equal((await h.call('GET', '/api/pet/file?id=evil&name=idle.png')).code, 404);
  assert.equal((await h.call('POST', '/api/pet/remove', { id: 'evil' })).code, 404);
  const over = await h.call('POST', '/api/pet/import', { manifest: manifest({ id: 'evil', actions: { idle: ['idle.png'] } }), files: h.files([['idle.png', PNG]]), replace: true });
  assert.equal(over.code, 403);
  assert.deepEqual(fs.readdirSync(outside).sort(), ['idle.png', 'manifest.json'], '外面的目录原样');
});

test('接线：只在回环版登记、先拒本机调用令牌、手机分级 pc、手机页功能表关掉萌宠', () => {
  const src = fs.readFileSync(path.join(__dirname, '../../local/server.js'), 'utf8');
  const at = src.indexOf("p.startsWith('/api/pet/')");
  assert.ok(at > 0 && at < src.indexOf('if (localControl) {', at), '萌宠接口在本机控制白名单之前');
  assert.match(src.slice(at, at + 200), /auth\.cli\(req\)\) return json\(res, 403/);
  assert.match(src, /createPet\(\{ dir: path\.join\(STATE_DIR, 'pets'\)/);
  const tiers = require('../phone-tiers.js');
  for (const k of ['GET /api/pet/packs', 'GET /api/pet/file', 'POST /api/pet/import', 'POST /api/pet/remove']) assert.equal(tiers[k], 'pc', k);
  const access = require('../../local/phone-access.js');
  assert.equal(access.level('POST', '/api/pet/import'), 'pc');
  assert.equal(access.level('GET', '/api/pet/packs'), 'pc');
  const { enabled, routeFeature } = require('../features.js');
  assert.equal(routeFeature('/api/pet/import'), 'loopPet');
  assert.equal(enabled('loop').loopPet, true);
  assert.equal(enabled('personal').loopPet, undefined); assert.equal(enabled('product').loopPet, undefined);
  assert.match(fs.readFileSync(path.join(__dirname, '../../local/phone-local.js'), 'utf8'), /voice: false, loopPet: false/);
});
