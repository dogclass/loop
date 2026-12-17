'use strict';
// OpenCode 第一次用到时自动下载（local/opencode-tool.js、opencode-bin.js）：全用假下载源，不连 GitHub / npm
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const oc = require('../../local/opencode-tool.js');
const bin = require('../../local/opencode-bin.js');
const { unpackJob } = require('../../local/voice-unpack.js');

const tmpRoot = process.env.VPSC_TEST_TMP || os.tmpdir();
const tmp = (t) => { const d = fs.mkdtempSync(path.join(tmpRoot, 'octool-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
const FAST = { connectMs: 300, stallMs: 300, windowMs: 100, minBps: 1, tickMs: 20 };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// 最小 ustar：[[名字, 内容]]
function tarOf(entries) {
  const blocks = [];
  for (const [name, data] of entries) {
    const h = Buffer.alloc(512);
    h.write(name, 0, 100, 'utf8');
    h.write('0000644\0', 100); h.write('0000000\0', 108); h.write('0000000\0', 116);
    h.write(data.length.toString(8).padStart(11, '0') + '\0', 124);
    h.write('00000000000\0', 136); h.write('        ', 148); h.write('0', 156); h.write('ustar\0', 257); h.write('00', 263);
    let sum = 0; for (const b of h) sum += b;
    h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
    blocks.push(h, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}
// 假 OpenCode：GitHub 的「zip」（假解包器把它原样当 opencode.exe 写出）+ npm 的 tgz（真 tgz，package/bin/opencode.exe）
function fakeRelease({ exe = crypto.randomBytes(4000), extra = [] } = {}) {
  const zip = Buffer.concat([Buffer.from('ZIP:'), exe]);
  const tgz = zlib.gzipSync(tarOf([['package/package.json', Buffer.from('{}')], ['package/bin/opencode.exe', exe], ...extra]));
  const sources = { 'win32-x64': {
    label: 'OpenCode', version: oc.VERSION,
    parts: [{ file: 'oc.zip', urls: ['https://gh/oc.zip'], size: zip.length, sha256: sha256(zip), kind: 'zip', into: 'bin' }],
    mirror: [{ file: 'oc.tgz', urls: ['https://npmmirror/oc.tgz', 'https://npmjs/oc.tgz'], size: tgz.length, sha256: sha256(tgz), kind: 'tgz', keep: ['bin/opencode.exe'] }],
  } };
  return { exe, zip, tgz, sources };
}
function fakeNet(files) {
  const log = [];
  const fetchImpl = async (url, { headers = {}, signal } = {}) => {
    log.push([url, headers.range || '']);
    const f = files[url];
    if (!f) return new Response('nope', { status: 404 });
    if (f.fail) return new Response('busy', { status: 503 });
    const from = headers.range ? Number(/bytes=(\d+)-/.exec(headers.range)[1]) : 0;
    if (f.gate) { // 给一段就停住，等外面暂停
      const part = f.data.subarray(from, from + f.gate);
      return new Response(new ReadableStream({ start(c) { c.enqueue(part); signal.addEventListener('abort', () => c.error(Object.assign(new Error('aborted'), { name: 'AbortError' }))); } }), { status: from ? 206 : 200 });
    }
    const body = f.data.subarray(from, f.cut ? Math.min(f.cut, f.data.length) : f.data.length);
    if (f.cut) f.cut = 0; // 第一次只给一截（断线），之后正常
    return new Response(body, { status: from ? 206 : 200 });
  };
  return { fetchImpl, log };
}
// 假的 tar.exe：把「zip」去掉 ZIP: 前缀写成 opencode.exe；tgz 照常走语音的解包
const fakeUnpack = () => oc.unpacker({
  untarZip: async (_tar, args) => { const src = args[1], out = args[3]; fs.writeFileSync(path.join(out, 'opencode.exe'), fs.readFileSync(src).subarray(4)); },
  threads: async (job) => unpackJob(job),
});
const make = (dir, rel, net, extra = {}) => oc.tool(dir, { fetchImpl: net.fetchImpl, unpack: fakeUnpack(), sources: rel.sources, plat: 'win32-x64', net: FAST, ...extra });

test('版本锁定：2.4.3，GitHub zip 和 npm 镜像各写死大小与 SHA-256；不支持的系统没有自动下载', () => {
  assert.equal(oc.VERSION, '2.4.3');
  const s = oc.SOURCES['win32-x64'];
  assert.match(s.parts[0].urls[0], /^https:\/\/github\.com\/anomalyco\/opencode\/releases\/download\/v2\.4\.3\/opencode-windows-x64\.zip$/);
  assert.ok(s.mirror[0].urls[0].startsWith('https://registry.npmmirror.com/'), '国内镜像排在前面');
  for (const p of [...s.parts, ...s.mirror]) assert.ok(/^[0-9a-f]{64}$/.test(p.sha256) && p.size > 100e6, p.file);
  assert.equal(oc.catalog('linux-x64')[oc.ID], null);
  assert.throws(() => oc.tool('C:\\x', { plat: 'linux-x64' }).start(), /自己装/);
});

test('校验通过：从 GitHub 下好、装到节点目录 tools 下、下好通知；用户没填路径时执行者指到这份', async (t) => {
  const dir = tmp(t), rel = fakeRelease(), net = fakeNet({ 'https://gh/oc.zip': { data: rel.zip } });
  let ready = 0;
  const T = make(dir, rel, net, { onReady: () => ready++ });
  assert.equal(T.view().state, 'none');
  assert.equal(T.view().size, rel.zip.length);
  T.start();
  await T.idle();
  for (let i = 0; i < 100 && !ready; i++) await wait(10); // 下好通知在改名之后
  const v = T.view();
  assert.equal(v.state, 'ready', v.err);
  assert.equal(ready, 1);
  assert.equal(bin.find(dir), bin.exePath(dir));
  assert.deepEqual(fs.readFileSync(bin.exePath(dir)), rel.exe);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'tools', 'dl')), [], '下载的压缩包解开后删掉');
  assert.equal(bin.pick('', dir, () => ''), bin.exePath(dir));
  assert.equal(T.start().state, 'ready', '已经有了不再下');
  assert.equal(net.log.length, 1);
});

test('校验不对的拒收：GitHub 的包被改过就删掉换国内镜像；两边都不对就报错，说明里有手动下载地址和要放的文件夹', async (t) => {
  const dir = tmp(t), rel = fakeRelease();
  const evil = Buffer.alloc(rel.zip.length, 0x45);
  const net = fakeNet({ 'https://gh/oc.zip': { data: evil }, 'https://npmmirror/oc.tgz': { data: rel.tgz } });
  const T = make(dir, rel, net);
  T.start(); await T.idle();
  assert.equal(T.view().state, 'ready', T.view().err);
  assert.deepEqual(fs.readFileSync(bin.exePath(dir)), rel.exe, '用的是镜像那份');
  assert.deepEqual(fs.readdirSync(path.join(dir, 'tools', 'opencode-2.4.3', 'bin')), ['opencode.exe'], 'tgz 只留 bin/opencode.exe');

  const dir2 = tmp(t), net2 = fakeNet({ 'https://gh/oc.zip': { data: evil }, 'https://npmmirror/oc.tgz': { data: Buffer.alloc(rel.tgz.length, 1) }, 'https://npmjs/oc.tgz': { fail: true } });
  const T2 = make(dir2, rel, net2);
  T2.start(); await T2.idle();
  const v = T2.view();
  assert.equal(v.state, 'error');
  assert.match(v.err, /校验不通过|HTTP 503/);
  assert.ok(v.err.includes('https://github.com/anomalyco/opencode/releases/download/v2.4.3/opencode-windows-x64.zip'), v.err);
  assert.ok(v.err.includes(path.join(dir2, 'tools', 'opencode-2.4.3', 'bin')), '告诉放到哪个文件夹');
  assert.equal(v.manual.dir, path.join(dir2, 'tools', 'opencode-2.4.3', 'bin'));
  assert.equal(bin.find(dir2), '');
  assert.deepEqual(fs.readdirSync(path.join(dir2, 'tools', 'dl')), [], '对不上的文件删掉');
});

test('断点续传：断线后 .part 留着，重试从断开的地方接着下', async (t) => {
  const dir = tmp(t), rel = fakeRelease();
  const net = fakeNet({ 'https://gh/oc.zip': { data: rel.zip, cut: 1500 }, 'https://npmmirror/oc.tgz': { fail: true }, 'https://npmjs/oc.tgz': { fail: true } });
  const T = make(dir, rel, net);
  T.start(); await T.idle();
  assert.equal(T.view().state, 'error');
  assert.equal(fs.statSync(path.join(dir, 'tools', 'dl', 'oc.zip.part')).size, 1500);
  T.start(); await T.idle();
  assert.equal(T.view().state, 'ready', T.view().err);
  assert.ok(net.log.some(([u, r]) => u === 'https://gh/oc.zip' && r === 'bytes=1500-'), '接着 1500 字节往下载');
  assert.deepEqual(fs.readFileSync(bin.exePath(dir)), rel.exe);
});

test('中途中断：暂停后是「已暂停」，没有半截程序；继续下载接着往下，进度不超过总大小', async (t) => {
  const dir = tmp(t), rel = fakeRelease();
  const files = { 'https://gh/oc.zip': { data: rel.zip, gate: 1000 } };
  const T = make(dir, rel, fakeNet(files), { net: { ...FAST, stallMs: 60000, connectMs: 60000 } });
  T.start();
  for (let i = 0; i < 100 && T.view().got < 1000; i++) await wait(10);
  assert.equal(T.view().state, 'downloading');
  assert.ok(T.view().got <= T.view().size);
  T.cancel(); await T.idle();
  assert.equal(T.view().state, 'paused');
  assert.equal(T.view().got, 1000);
  assert.equal(bin.find(dir), '', '没有半截程序');
  assert.equal(fs.existsSync(path.join(dir, 'tools', 'opencode-2.4.3')), false);
  delete files['https://gh/oc.zip'].gate;
  T.start(); await T.idle();
  assert.equal(T.view().state, 'ready', T.view().err);
  assert.deepEqual(fs.readFileSync(bin.exePath(dir)), rel.exe);
});

test('用户自己装的优先：设置里填了别的照用；没填 / 填的是回环下的那份时先找用户装的；没填也没下载过就不去找', (t) => {
  const dir = tmp(t);
  const exe = bin.exePath(dir);
  fs.mkdirSync(path.dirname(exe), { recursive: true }); fs.writeFileSync(exe, 'x');
  const mine = 'C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\@opencode\\cli-windows-x64\\bin\\opencode.exe';
  assert.equal(bin.pick('D:\\tools\\opencode.exe', dir, () => mine), 'D:\\tools\\opencode.exe', '设置里填的');
  assert.equal(bin.pick('', dir, () => mine), mine, '没填：用户装的优先');
  assert.equal(bin.pick(exe, dir, () => mine), mine, '填的是回环下的、后来用户自己装了：换成用户的');
  assert.equal(bin.pick(exe, dir, () => ''), exe);
  assert.equal(bin.pick('', dir, () => ''), exe, '用户没装：用回环下的');
  assert.ok(bin.ours(path.join(dir, 'tools', 'opencode-9.9.9', 'bin', 'opencode.exe'), dir), '以后换版本也认得出');
  const empty = tmp(t);
  let asked = 0;
  assert.equal(bin.pick('', empty, () => { asked++; return mine; }), '', '没填也没下载：保持不用');
  assert.equal(asked, 0);
  fs.rmSync(exe);
  assert.equal(bin.pick(exe, dir, () => ''), '', '回环下的被删了：不指向不存在的文件');
});

test('路径逃逸：装好的目录被换成指到外面的链接就不认；包里带 ../ 的条目不解出；zip 只取 opencode.exe', async (t) => {
  const dir = tmp(t), outside = tmp(t);
  fs.mkdirSync(path.join(outside, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(outside, 'bin', 'opencode.exe'), 'evil');
  fs.mkdirSync(path.join(dir, 'tools'), { recursive: true });
  fs.symlinkSync(outside, path.join(dir, 'tools', 'opencode-2.4.3'), process.platform === 'win32' ? 'junction' : 'dir'); // Windows 用目录联接，别的系统用符号链接
  assert.ok(fs.existsSync(bin.exePath(dir)), '文件看着在');
  assert.equal(bin.find(dir), '', '真实路径在 tools 外面：不认');
  assert.equal(bin.pick('', dir, () => ''), '');
  const rel = fakeRelease();
  assert.equal(oc.tool(dir, { sources: rel.sources, plat: 'win32-x64', fetchImpl: async () => new Response('x', { status: 404 }) }).view().state === 'ready', false);

  // tgz 里藏 ../ 和绝对路径：一个都不解到外面
  const dir2 = tmp(t);
  const bad = fakeRelease({ extra: [['package/../../escape.txt', Buffer.from('x')], ['package/bin/../../../escape2.txt', Buffer.from('y')]] });
  const T = make(dir2, bad, fakeNet({ 'https://gh/oc.zip': { fail: true }, 'https://npmmirror/oc.tgz': { data: bad.tgz } }));
  T.start(); await T.idle();
  assert.equal(T.view().state, 'ready', T.view().err);
  assert.equal(fs.existsSync(path.join(dir2, 'escape.txt')) || fs.existsSync(path.join(dir2, 'tools', 'escape.txt')) || fs.existsSync(path.join(path.dirname(dir2), 'escape2.txt')), false);

  // zip：只解 opencode.exe 这一个名字；解完没有就报错
  const calls = [];
  const un = oc.unpacker({ untarZip: async (file, args) => { calls.push(args); }, tar: 'C:\\Windows\\System32\\tar.exe' });
  await assert.rejects(un({ kind: 'zip', src: 'a.zip', out: path.join(dir2, 'z') }), /包里没有 opencode\.exe/);
  assert.deepEqual(calls[0].slice(-1), ['opencode.exe']);
});

test('Key 不进日志：存 Key 时顺手开始下载，下载日志、状态、报错里都没有 Key（本机回环；不是 Windows 时不自动下载）', async (t) => {
  const dir = tmp(t), KEY = 'sk-octest-' + 'k'.repeat(24) + '9876';
  // 这台测试机上自己装的 OpenCode（桌面版 / npm）会优先，先藏起来：只留系统目录
  const saved = { PATH: process.env.PATH, LOCALAPPDATA: process.env.LOCALAPPDATA, APPDATA: process.env.APPDATA };
  const sys = process.env.SystemRoot || 'C:\\Windows';
  Object.assign(process.env, { PATH: [path.join(sys, 'System32'), path.join(sys, 'System32', 'WindowsPowerShell', 'v1.0')].join(path.delimiter), LOCALAPPDATA: path.join(dir, 'la'), APPDATA: path.join(dir, 'ra') });
  t.after(() => Object.assign(process.env, saved));
  const settings = require('../../local/node-config.js');
  settings.save(dir, { ...settings.defaults(), name: 'local-pc', enabled: false, executors: { codex: { bin: '' }, claude: { bin: '' }, agy: { bin: '' }, opencode: { bin: '' } } });
  const fake = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"object":"list","data":[{"id":"m"}]}'); });
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  t.after(() => fake.close());
  const rel = fakeRelease(), logs = [];
  const net = fakeNet({ 'https://gh/oc.zip': { data: rel.zip, cut: 700 }, 'https://npmmirror/oc.tgz': { data: Buffer.alloc(rel.tgz.length) }, 'https://npmjs/oc.tgz': { fail: true } });
  const ui = require('../../local/node-console.js').controller(dir, () => 37690, null, { loop: true },
    { opencodeTool: { fetchImpl: net.fetchImpl, unpack: fakeUnpack(), sources: rel.sources, plat: 'win32-x64', net: FAST, log: (m) => logs.push(m) } });
  const r = await ui.action({ action: 'payg-key-save', provider: 'custom', key: KEY, baseURL: `http://127.0.0.1:${fake.address().port}/v1`, model: 'm' });
  assert.equal(r.saved, 'custom');
  assert.ok(['queued', 'downloading'].includes(r.opencodeDl.state), '电脑上没有 OpenCode：存好 Key 就开始下');
  for (let i = 0; i < 1000 && !['error', 'ready'].includes(ui.status().opencodeDl.state); i++) await wait(10);
  const failed = ui.status().opencodeDl;
  assert.equal(failed.state, 'error');
  const again = await ui.action({ action: 'opencode-dl' }); // 重试：续传 GitHub 那份
  for (let i = 0; i < 1000 && ui.status().opencodeDl.state !== 'ready'; i++) await wait(10);
  const st = ui.status();
  assert.equal(st.opencodeDl.state, 'ready', st.opencodeDl.err);
  assert.equal(st.config.executors.opencode.bin, bin.exePath(dir), '设置没填：执行者指到下好的这份');
  for (let i = 0; i < 1000 && !fs.existsSync(path.join(dir, 'node-check')); i++) await wait(10); // 解好改名后还要清掉压缩包，才算整个下完
  assert.ok(fs.existsSync(path.join(dir, 'node-check')), '下好了让节点重新检测');
  const all = JSON.stringify([r, failed, again, st, logs, net.log]);
  assert.ok(logs.length > 0, '确实记了下载日志');
  assert.equal(all.includes(KEY) || all.includes(KEY.slice(4, -4)), false, 'Key 不在任何日志、状态和报错里');
  // 已经有 OpenCode 时再存 Key 不再触发下载
  const r2 = await ui.action({ action: 'payg-key-save', provider: 'custom', key: KEY, baseURL: `http://127.0.0.1:${fake.address().port}/v1`, model: 'm' });
  assert.equal(r2.opencodeDl, undefined);
});
