'use strict';
// 本机语音：读法规范化 / 识别纠正、下载包（续传、校验、解包）、bzip2 + tar 解包、语音接口（假引擎，不碰真模型）
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const text = require('../../local/voice-text.js');
const { bunzip2, untar, unpackJob } = require('../../local/voice-unpack.js');
const { packs, NEEDS } = require('../../local/voice-packs.js');
const { createVoice, floatToPcm, pcmToFloat } = require('../../local/voice.js');
const features = require('../features.js');

const tmpRoot = process.env.VPSC_TEST_TMP || os.tmpdir();
const tmp = (t) => { const d = fs.mkdtempSync(path.join(tmpRoot, 'voice-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

// ---------------------------------------------------------------- 朗读读法
test('朗读前把编程词换成念得出的读法：表里的词、没见过的大写缩写拆字母、路径 / 链接 / 哈希不念', () => {
  const rows = text.mergeRows([]);
  const lex = new Set(['test', 'repo', 'node', 'diff', 'push', 'build', 'console']);
  const cases = [
    ['好的，README 已经更新，npm test 全部通过。', '好的，read me 已经更新，N P M test 全部通过。'],
    ['改动在 src/app/login.ts 里，提交是 3f9a2c1d。', '改动在 某个文件 里，提交是 一串编号。'],
    ['看 https://github.com/foo/bar/pull/12 这个 PR 的 diff。', '看 一个链接 这个 P R 的 diff。'],
    ['调用 API 时 CLI 会读 JSON 配置，再推到 vps-console 的 repo。', '调用 A P I 时 C L I 会读 jason 配置，再推到 V P S console 的 repo。'],
    ['HTML 和 CSS 都改了，XYZW 也是。', 'H T M L 和 C S S 都改了，X Y Z W 也是。'],
    ['路径 C:\\Users\\me\\app\\server.js 有问题', '路径 某个文件 有问题'],
    ['git push 到 GitHub 后 node 会重启。', '吉特 push 到 吉特 hub 后 node 会重启。'],
  ];
  for (const [input, want] of cases) assert.equal(text.readable(input, rows, lex), want, input);
  // 没有词典（系统声音）时只做表和大写缩写
  assert.equal(text.readable('README 和 npm、XYZ。', rows), 'read me 和 N P M、X Y Z。');
  // 很长的英文串（密钥、base64）不逐字念，换成一个说法，不留半截话
  assert.equal(text.readable('值是 abcdefghijklmnopqrstuvwxyzabcdef 结束', rows, lex), '值是 一长串字符 结束');
  assert.equal(text.readable('token 是 ' + 'sk_' + 'live_AbCdEfGhIjKlMnOpQrStUvWxYz012345' + '。', rows, lex), 'token 是 一长串字符。');
});

test('朗读：长哈希（提交号、sha）读作「一串编号」，不留半截句子；挨着的几个合成「几串编号」；纯数字、纯字母不当哈希', () => {
  const rows = text.mergeRows([]);
  const lex = new Set(['commit', 'push', 'sha', 'test']);
  const sha = 'e58351ed7149f290a54534538badd4077cdbe6fddc964b24d0bee870415d1514';
  const cases = [
    ['提交是 3f9a2c1d。', '提交是 一串编号。'],
    ['已推送，提交号 b31fdb3', '已推送，提交号 一串编号'],
    ['提交b31fdb3已经推了', '提交一串编号已经推了'],
    ['先回到 b31fdb3，再挑 08462b4 和 a1b2c3d4e5 两个提交。', '先回到 一串编号，再挑 一串编号 和 一串编号 两个提交。'],
    ['这几个提交：b31fdb3、08462b4、a1b2c3d 都要。', '这几个提交：几串编号 都要。'],
    ['范围是 b31fdb3 08462b4。', '范围是 几串编号。'],
    [`sha256 是 ${sha}，对得上。`, 'sha 256 是 一串编号，对得上。'],
    [`整包哈希 ${sha}`, '整包哈希 一串编号'],
    ['端口 12345678，状态 deadbeef。', '端口 12345678，状态 deadbeef。'],
    ['Commit 3f9a2c1d', 'Commit 一串编号'],
  ];
  for (const [input, want] of cases) assert.equal(text.readable(input, rows, lex), want, input);
});

test('听写后按词表纠正：常被听错的写法改回来，项目名只修大小写和连字符', () => {
  const rows = text.mergeRows([]);
  assert.equal(text.fixHeard('mpm test 跑完了，readmi 也改了', rows), 'npm test 跑完了，README 也改了');
  assert.equal(text.fixHeard('把 Read Me 更新一下', rows), '把 README 更新一下');
  assert.equal(text.fixHeard('推到 吉特 hub', rows), '推到 GitHub');
  assert.equal(text.fixHeard('在vpsconsole里改', rows, ['vps-console']), '在 vps-console 里改');
  assert.equal(text.fixHeard('打开 VPS console 仓库', rows, ['vps-console']), '打开 vps-console 仓库');
  // 英文词中间不乱换（mpmx 不是 npm）
  assert.equal(text.fixHeard('mpmx 不动', rows), 'mpmx 不动');
});

test('词表：用户行盖过内置，删掉的内置词记成 del，整表保存只存差异', () => {
  const merged = text.mergeRows([{ word: 'npm', say: '恩皮爱姆', heard: [] }, { word: 'README', del: true }, { word: 'Foo', say: 'fu', heard: '福，富' }]);
  const npm = merged.find((r) => r.word === 'npm');
  assert.equal(npm.say, '恩皮爱姆');
  assert.equal(merged.some((r) => r.word === 'README'), false);
  assert.deepEqual(merged.find((r) => r.word === 'Foo').heard, ['福', '富']);
  const full = text.mergeRows([]).filter((r) => r.word !== 'npm').map((r) => (r.word === 'git' ? { ...r, say: 'git' } : r)).concat([{ word: 'Foo', say: 'fu', heard: ['福'] }]);
  assert.deepEqual(text.diffRows(full), [{ word: 'git', say: 'git', heard: ['吉特'] }, { word: 'Foo', say: 'fu', heard: ['福'] }, { word: 'npm', del: true }]);
  assert.deepEqual(text.diffRows(text.mergeRows([])), []);
});

// ---------------------------------------------------------------- tar / bzip2
function tarEntry(name, body, type = '0') {
  const h = Buffer.alloc(512);
  h.write(name.slice(0, 100), 0, 'utf8');
  h.write('0000644\0', 100); h.write('0000000\0', 108); h.write('0000000\0', 116);
  h.write(body.length.toString(8).padStart(11, '0') + '\0', 124);
  h.write('00000000000\0', 136); h.write('        ', 148); h.write(type, 156); h.write('ustar\0' + '00', 257);
  let sum = 0; for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
  return Buffer.concat([h, body, Buffer.alloc((512 - (body.length % 512)) % 512)]);
}
const tarOf = (entries) => Buffer.concat([...entries.map((e) => tarEntry(...e)), Buffer.alloc(1024)]);

test('解 tgz：去掉最外层目录、只留 keep 里的文件、长文件名、拒绝 .. 和链接', (t) => {
  const dir = tmp(t);
  const long = 'pkg/' + 'd'.repeat(60) + '/' + 'f'.repeat(60) + '.txt';
  const tar = tarOf([
    ['pkg/model.int8.onnx', Buffer.from('MODEL')],
    ['pkg/tokens.txt', Buffer.from('a 1\nb 2\n')],
    ['pkg/README.md', Buffer.from('skip me')],
    ['pkg/dict/x.txt', Buffer.from('dict')],
    ['pkg/../evil.txt', Buffer.from('nope')],
    ['pkg/link', Buffer.alloc(0), '2'],
    ['././@LongLink', Buffer.from(long + '\0'), 'L'],
    ['ignored-short-name', Buffer.from('LONG')],
  ]);
  const src = path.join(dir, 'p.tgz');
  fs.writeFileSync(src, zlib.gzipSync(tar));
  const out = path.join(dir, 'out');
  assert.equal(unpackJob({ src, kind: 'tgz', out, keep: ['model.int8.onnx', 'tokens.txt', 'dict/'] }), 3);
  assert.equal(fs.readFileSync(path.join(out, 'model.int8.onnx'), 'utf8'), 'MODEL');
  assert.equal(fs.readFileSync(path.join(out, 'dict', 'x.txt'), 'utf8'), 'dict');
  assert.equal(fs.existsSync(path.join(out, 'README.md')), false);
  assert.equal(fs.existsSync(path.join(dir, 'evil.txt')), false);
  const out2 = path.join(dir, 'out2');
  unpackJob({ src, kind: 'tgz', out: out2, keep: null });
  assert.equal(fs.readFileSync(path.join(out2, long.slice(4)), 'utf8'), 'LONG');
  assert.throws(() => unpackJob({ src, kind: 'tgz', out: path.join(dir, 'o3'), keep: ['nothing'] }), /没有要用的文件/);
});

// 测试用的最小 bzip2 压缩器（RLE1 → BWT → MTF/RUNA-RUNB → 两张哈夫曼表轮流用），只为造多块、多流的真格式样本
function bzip2Of(blocks, streams = 1) {
  const bits = [];
  const put = (v, n) => { for (let i = n - 1; i >= 0; i--) bits.push((v / 2 ** i) & 1); };
  const crcT = Array.from({ length: 256 }, (_, i) => { let c = i << 24; for (let k = 0; k < 8; k++) c = c & 0x80000000 ? (c << 1) ^ 0x04c11db7 : c << 1; return c >>> 0; });
  const crc = (b) => { let c = 0xffffffff; for (const x of b) c = ((c << 8) ^ crcT[((c >>> 24) ^ x) & 255]) >>> 0; return ~c >>> 0; };
  for (let s = 0; s < streams; s++) {
    put(0x425a6831, 32); // BZh1
    let combined = 0;
    for (const raw of blocks) {
      const r1 = []; // RLE1：4 个相同字节后跟一个重复次数
      for (let i = 0; i < raw.length;) { let j = i; while (j < raw.length && raw[j] === raw[i] && j - i < 255) j++; const n = j - i; if (n >= 4) { r1.push(raw[i], raw[i], raw[i], raw[i], n - 4); } else for (let k = 0; k < n; k++) r1.push(raw[i]); i = j; }
      const n = r1.length, idx = [...Array(n).keys()];
      idx.sort((a, b) => { for (let k = 0; k < n; k++) { const d = r1[(a + k) % n] - r1[(b + k) % n]; if (d) return d; } return 0; });
      const last = idx.map((i) => r1[(i + n - 1) % n]), origPtr = idx.indexOf(0);
      const used = [...new Set(r1)].sort((a, b) => a - b), seq = new Map(used.map((v, i) => [v, i]));
      const mtf = used.map((_, i) => i), syms = [];
      let run = 0;
      const flush = () => { while (run > 0) { if (run & 1) { syms.push(0); run = (run - 1) / 2; } else { syms.push(1); run = (run - 2) / 2; } } };
      for (const b of last) { const j = mtf.indexOf(seq.get(b)); if (!j) { run++; continue; } flush(); syms.push(j + 1); mtf.unshift(mtf.splice(j, 1)[0]); }
      flush();
      const alpha = used.length + 2; syms.push(alpha - 1);
      // 表 0：按频率建哈夫曼；表 1：等长码
      const freq = new Array(alpha).fill(1); for (const x of syms) freq[x]++;
      let nodes = freq.map((f, i) => ({ f, s: [i] })); const len0 = new Array(alpha).fill(0);
      while (nodes.length > 1) { nodes.sort((a, b) => a.f - b.f); const [p, q] = nodes.splice(0, 2); for (const i of [...p.s, ...q.s]) len0[i]++; nodes.push({ f: p.f + q.f, s: [...p.s, ...q.s] }); }
      const len1 = new Array(alpha).fill(Math.ceil(Math.log2(alpha)));
      const codes = (lens) => { const order = lens.map((l, i) => [l, i]).sort((a, b) => a[0] - b[0] || a[1] - b[1]); const out = []; let c = 0, l = order[0][0]; for (const [L, i] of order) { c <<= L - l; l = L; out[i] = c++; } return out; };
      const tabs = [[len0, codes(len0)], [len1, codes(len1)]];
      const nSel = Math.ceil(syms.length / 50);
      put(0x314159, 24); put(0x265359, 24); put(crc(raw), 32); put(0, 1); put(origPtr, 24);
      let in16 = 0; const words = [];
      for (let g = 0; g < 16; g++) { let w = 0; for (const v of used) if ((v >> 4) === g) w |= 0x8000 >> (v & 15); if (w) { in16 |= 0x8000 >> g; words.push(w); } }
      put(in16, 16); for (const w of words) put(w, 16);
      put(2, 3); put(nSel, 15);
      for (let i = 0; i < nSel; i++) put(i ? 2 : 0, i ? 2 : 1); // 选择表 0,1,0,1…（MTF 后第一个是 0，之后都是 1 → 编成 10）
      for (const [lens] of tabs) { let cur = lens[0]; put(cur, 5); for (const L of lens) { while (cur < L) { put(2, 2); cur++; } while (cur > L) { put(3, 2); cur--; } put(0, 1); } }
      syms.forEach((x, i) => { const [lens, cs] = tabs[Math.floor(i / 50) % 2]; put(cs[x], lens[x]); });
      const bc = crc(raw); combined = (((combined << 1) | (combined >>> 31)) ^ bc) >>> 0;
    }
    put(0x177245, 24); put(0x385090, 24); put(combined, 32);
    while (bits.length % 8) bits.push(0);
  }
  const out = Buffer.alloc(bits.length / 8);
  for (let i = 0; i < bits.length; i++) if (bits[i]) out[i >> 3] |= 0x80 >> (i & 7);
  return out;
}

test('bzip2：多块、多流、长段重复都能解；空流、坏头', (t) => {
  assert.deepEqual([...bunzip2(Buffer.from('425a683917724538509000000000', 'hex'))], []);
  assert.throws(() => [...bunzip2(Buffer.from('PK\x03\x04 not bz2'))], /不是 bzip2/);
  const raw = Buffer.alloc(6000);
  let x = 7; for (let i = 0; i < raw.length; i++) { x = (x * 1103515245 + 12345) >>> 0; raw[i] = 97 + ((x >>> 16) % (i % 3 ? 26 : 4)); }
  raw.fill(120, 1000, 1700); // 长段重复（走 RLE1 和 RUNA/RUNB）
  const tar = tarOf([['m/a.bin', raw], ['m/b.txt', Buffer.from('hello')]]);
  const blocks = [tar.subarray(0, 3000), tar.subarray(3000, 6500), tar.subarray(6500)];
  const bz = bzip2Of(blocks, 2); // 两个流首尾相接（有的包是这么拼的）
  assert.deepEqual(Buffer.concat([...bunzip2(bz)]), Buffer.concat([tar, tar]));
  // 系统有 bzip2 命令时顺带核对：它能解开我们造的样本（说明样本是标准格式）
  let sys = null;
  try { sys = execFileSync('bzip2', ['-dc'], { input: bzip2Of(blocks), windowsHide: true, maxBuffer: 1 << 24 }); } catch { sys = null; }
  if (sys) assert.deepEqual(sys, tar);
  const dir = tmp(t);
  fs.writeFileSync(path.join(dir, 'm.tar.bz2'), bzip2Of(blocks));
  assert.equal(unpackJob({ src: path.join(dir, 'm.tar.bz2'), kind: 'tar.bz2', out: path.join(dir, 'o'), keep: ['a.bin'] }), 1);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'o', 'a.bin')), raw);
});

test('untar 可以一块块喂（跨块的文件头和内容）', (t) => {
  const dir = tmp(t);
  const tar = tarOf([['x/a.txt', Buffer.from('A'.repeat(700))], ['x/b.txt', Buffer.from('B')]]);
  const chunks = []; for (let i = 0; i < tar.length; i += 333) chunks.push(tar.subarray(i, i + 333));
  const files = untar(chunks, (n) => path.join(dir, n));
  assert.equal(files.length, 2);
  assert.equal(fs.readFileSync(path.join(dir, 'x', 'a.txt'), 'utf8'), 'A'.repeat(700));
});

// ---------------------------------------------------------------- 下载包
function fakeNet(files) {
  const log = [];
  const fetchImpl = async (url, { headers = {}, signal } = {}) => {
    log.push([url, headers.range || '']);
    const f = files[url];
    if (!f) return new Response('nope', { status: 404 });
    if (f.fail) return new Response('busy', { status: 503 });
    const from = headers.range && f.range !== false ? Number(/bytes=(\d+)-/.exec(headers.range)[1]) : 0;
    const body = f.data.subarray(from, f.cut ? Math.min(f.cut, f.data.length) : f.data.length);
    if (f.cut) f.cut = 0; // 第一次只给一半（模拟断线），之后正常
    if (signal && signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    return new Response(body, { status: from ? 206 : 200 });
  };
  return { fetchImpl, log };
}
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');

test('下载包：镜像失败换下一个源、断点续传、校验不对删掉重下、解包后写 .ok、可删除', async (t) => {
  const root = tmp(t);
  const vad = Buffer.from('VAD-MODEL-'.repeat(100));
  const tar = tarOf([['pkg/model.int8.onnx', Buffer.from('ASR')], ['pkg/tokens.txt', Buffer.from('T')]]);
  const tgz = zlib.gzipSync(tar);
  const net = fakeNet({
    'https://mirror/vad': { fail: true },
    'https://origin/vad': { data: vad, cut: 300 },
    'https://origin/asr.tgz': { data: tgz },
  });
  const cat = {
    vad: { label: 'VAD', parts: [{ file: 'vad.onnx', urls: ['https://mirror/vad', 'https://origin/vad'], size: vad.length, sha256: sha256(vad), kind: 'file' }] },
    asr: { label: 'ASR', parts: [{ file: 'asr.tgz', urls: ['https://origin/asr.tgz'], size: tgz.length, sha256: sha256(tgz), kind: 'tgz', keep: ['model.int8.onnx'] }] },
    bad: { label: 'BAD', parts: [{ file: 'bad.bin', urls: ['https://origin/vad'], size: vad.length, sha256: '0'.repeat(64), kind: 'file' }] },
    nope: null,
  };
  const P = packs({ root, fetchImpl: net.fetchImpl, cat, unpack: async (job) => unpackJob(job) });
  assert.equal(P.view().nope.state, 'unsupported');
  assert.equal(P.sizeOf(['vad', 'asr']), vad.length + tgz.length);
  await P.download(['vad']);
  // 第一次源断在 300 字节：报错、.part 留着
  assert.equal(P.view().vad.state, 'error');
  assert.equal(fs.statSync(path.join(root, 'dl', 'vad.onnx.part')).size, 300);
  await P.download(['vad', 'asr']);
  assert.equal(P.view().vad.state, 'ready');
  assert.ok(net.log.some(([u, r]) => u === 'https://origin/vad' && r === 'bytes=300-'), '接着 300 字节往下载');
  assert.equal(fs.readFileSync(path.join(root, 'vad', 'vad.onnx'), 'utf8'), vad.toString());
  assert.equal(fs.readFileSync(path.join(root, 'asr', 'model.int8.onnx'), 'utf8'), 'ASR');
  assert.equal(fs.existsSync(path.join(root, 'asr', 'tokens.txt')), false);
  assert.ok(P.ready('vad', 'asr'));
  assert.deepEqual(fs.readdirSync(path.join(root, 'dl')), [], '解开后删掉压缩包');
  await P.download(['bad']);
  assert.match(P.view().bad.err, /校验不通过/);
  assert.equal(fs.existsSync(path.join(root, 'dl', 'bad.bin.part')), false);
  await P.remove(['asr']);
  assert.equal(P.has('asr'), false);
  assert.equal(fs.existsSync(path.join(root, 'asr')), false);
  assert.ok(P.has('vad'));
});

test('下载包：暂停留着 .part；源不支持续传时从头下', async (t) => {
  const root = tmp(t);
  const data = Buffer.from('x'.repeat(5000));
  let release, calls = 0;
  const gate = new Promise((r) => { release = r; });
  const fetchImpl = async (url, { headers = {}, signal }) => {
    calls++;
    if (calls === 1) {
      const body = new ReadableStream({
        async start(c) { c.enqueue(data.subarray(0, 1000)); await gate; c.error(Object.assign(new Error('aborted'), { name: 'AbortError' })); },
      });
      signal.addEventListener('abort', () => release());
      return new Response(body, { status: 200 });
    }
    assert.equal(headers.range, 'bytes=1000-');
    return new Response(data, { status: 200 }); // 不认 Range，给了整个文件
  };
  const cat = { m: { label: 'M', parts: [{ file: 'm.bin', urls: ['https://x/m'], size: data.length, sha256: sha256(data), kind: 'file' }] } };
  const P = packs({ root, fetchImpl, cat });
  const run = P.download(['m']);
  for (let i = 0; i < 50 && P.view().m.got < 1000; i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(P.busy());
  P.cancel();
  await run;
  assert.equal(P.view().m.state, 'paused');
  assert.equal(fs.statSync(path.join(root, 'dl', 'm.bin.part')).size, 1000);
  await P.download(['m']);
  assert.equal(P.view().m.state, 'ready');
  assert.equal(fs.readFileSync(path.join(root, 'm', 'm.bin')).length, 5000);
});

// 国内镜像：GitHub 整包 + 镜像散文件。假源可以「不响应」「一点点往外滴」「内容被改过」
const DRIP_MS = 15;
function mirrorNet(files) {
  const log = [];
  const fetchImpl = async (url, { headers = {}, signal } = {}) => {
    log.push([url, headers.range || '']);
    const f = files[url];
    if (!f) return new Response('nope', { status: 404 });
    const dead = () => Object.assign(new Error('aborted'), { name: 'AbortError' });
    if (f.hang) return new Promise((_, rej) => signal.addEventListener('abort', () => rej(dead())));
    const from = headers.range ? Number(/bytes=(\d+)-/.exec(headers.range)[1]) : 0;
    const data = f.data.subarray(from);
    if (!f.drip) return new Response(data, { status: from ? 206 : 200 });
    let i = 0;
    const body = new ReadableStream({
      start(c) { signal.addEventListener('abort', () => { try { c.error(dead()); } catch {} }); },
      async pull(c) {
        await new Promise((r) => setTimeout(r, f.dripMs || DRIP_MS)); // 假的慢源：按节拍往外滴数据，不是在等结果
        if (i >= data.length) return c.close();
        c.enqueue(data.subarray(i, i + f.drip)); i += f.drip;
      },
    });
    return new Response(body, { status: from ? 206 : 200 });
  };
  return { fetchImpl, log };
}
const FAST = { connectMs: 300, stallMs: 1500, windowMs: 100, minBps: 50000, tickMs: 20 };
function mirrorPack(name, { model, dictA }) {
  const tgz = zlib.gzipSync(tarOf([['pkg/model.onnx', model], ['pkg/dict/a.txt', dictA]]));
  const part = { file: `${name}.tgz`, urls: [`https://gh/${name}.tgz`], size: tgz.length, sha256: sha256(tgz), kind: 'tgz', keep: ['model.onnx', 'dict/'] };
  const mirror = [['model.onnx', model], ['dict/a.txt', dictA]].map(([to, b]) => ({ file: `${name}~${to.replace(/\//g, '~')}`, to, urls: [`https://mirror/${name}/${to}`], size: b.length, sha256: sha256(b), kind: 'file' }));
  return { tgz, entry: { label: name, parts: [part], mirror } };
}

test('国内镜像：GitHub 太慢 / 连不上换镜像（散文件放回原位置）；镜像内容对不上就丢掉报错；镜像坏了而 GitHub 只是慢，回去用 GitHub 下完', async (t) => {
  const root = tmp(t);
  const model = crypto.randomBytes(1800), dictA = Buffer.from('dict-a'); // 随机字节压不小，整包也有 1.8 KB 以上
  const evil = Buffer.alloc(model.length, 0x45); // 大小一样、内容被改过
  const a = mirrorPack('a', { model, dictA }), b = mirrorPack('b', { model, dictA }), c = mirrorPack('c', { model, dictA });
  const files = {
    'https://gh/a.tgz': { data: a.tgz, drip: 8 }, // 慢：每 15ms 8 字节
    'https://mirror/a/model.onnx': { data: model }, 'https://mirror/a/dict/a.txt': { data: dictA },
    'https://gh/b.tgz': { hang: true }, // 连不上
    'https://mirror/b/model.onnx': { data: evil }, 'https://mirror/b/dict/a.txt': { data: dictA },
    'https://gh/c.tgz': { data: c.tgz, drip: 64 }, // 慢但下得完
    'https://mirror/c/model.onnx': { data: evil }, 'https://mirror/c/dict/a.txt': { data: dictA },
  };
  const net = mirrorNet(files), logs = [];
  const P = packs({ root, fetchImpl: net.fetchImpl, cat: { a: a.entry, b: b.entry, c: c.entry }, unpack: async (job) => unpackJob(job), net: FAST, log: (m) => logs.push(m) });

  await P.download(['a']);
  assert.equal(P.view().a.state, 'ready', P.view().a.err);
  assert.deepEqual(fs.readFileSync(path.join(root, 'a', 'model.onnx')), model);
  assert.equal(fs.readFileSync(path.join(root, 'a', 'dict', 'a.txt'), 'utf8'), 'dict-a');
  assert.ok(logs.some((m) => /a\.tgz 速度太慢.*换国内镜像/.test(m)), logs.join('\n'));
  assert.deepEqual(fs.readdirSync(path.join(root, 'dl')), [], 'GitHub 没下完的 .part 和镜像文件都清掉');

  await P.download(['b']);
  assert.equal(P.view().b.state, 'error');
  assert.match(P.view().b.err, /b~model\.onnx 校验不通过/);
  assert.ok(logs.some((m) => /b\.tgz 连不上/.test(m)));
  assert.equal(fs.existsSync(path.join(root, 'dl', 'b~model.onnx.part')), false, '对不上的文件删掉');
  assert.equal(P.has('b'), false);

  await P.download(['c']);
  assert.equal(P.view().c.state, 'ready', P.view().c.err);
  assert.deepEqual(fs.readFileSync(path.join(root, 'c', 'model.onnx')), model);
  const ghC = net.log.filter(([u]) => u === 'https://gh/c.tgz');
  assert.equal(ghC.length, 2, '回去接着下 GitHub');
  assert.match(ghC[1][1], /^bytes=[1-9]\d*-$/, '回去时接着之前下到的位置');
});

test('国内镜像：上次在镜像上下到一半，下次直接接着镜像下；暂停照常；进度按镜像的总大小算', async (t) => {
  const root = tmp(t);
  const model = crypto.randomBytes(1800), dictA = Buffer.from('dict-a');
  const a = mirrorPack('a', { model, dictA });
  fs.mkdirSync(path.join(root, 'dl'), { recursive: true });
  fs.writeFileSync(path.join(root, 'dl', 'a~model.onnx.part'), model.subarray(0, 500));
  const net = mirrorNet({ 'https://gh/a.tgz': { data: a.tgz }, 'https://mirror/a/model.onnx': { data: model, drip: 100 }, 'https://mirror/a/dict/a.txt': { data: dictA } });
  const P = packs({ root, fetchImpl: net.fetchImpl, cat: { a: a.entry }, unpack: async (job) => unpackJob(job), net: { ...FAST, minBps: 1 } });
  const run = P.download(['a']);
  for (let i = 0; i < 100 && P.view().a.got < 700; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(P.view().a.size, model.length + dictA.length, '镜像散文件的总大小');
  P.cancel();
  await run;
  assert.equal(P.view().a.state, 'paused');
  const kept = fs.statSync(path.join(root, 'dl', 'a~model.onnx.part')).size;
  assert.ok(kept >= 700, '暂停后 .part 留着');
  await P.download(['a']);
  assert.equal(P.view().a.state, 'ready', P.view().a.err);
  assert.deepEqual(net.log.filter(([u]) => u.includes('gh/')), [], '没去 GitHub');
  assert.deepEqual(net.log.filter(([u]) => u.endsWith('model.onnx')).map(([, r]) => r), ['bytes=500-', `bytes=${kept}-`]);
});

test('国内镜像：识别、朗读两个大包带镜像；镜像散文件的位置和整包解出来的一致，地址钉在固定提交上', () => {
  const { catalog } = require('../../local/voice-packs.js');
  const cat = catalog('win32-x64');
  for (const id of ['asr', 'melo']) {
    const m = cat[id].mirror;
    assert.ok(m && m.length, id);
    const keep = cat[id].parts[0].keep;
    for (const p of m) {
      assert.ok(keep.some((k) => (k.endsWith('/') ? p.to.startsWith(k) : p.to === k)), `${id} ${p.to} 在整包的 keep 里`);
      assert.match(p.sha256, /^[0-9a-f]{64}$/);
      assert.ok(p.urls.length && p.urls.every((u) => /^https:\/\/(hf-mirror\.com|huggingface\.co)\/csukuangfj\/[\w.-]+\/resolve\/[0-9a-f]{40}\//.test(u)), p.urls[0]);
    }
    for (const k of keep.filter((k) => !k.endsWith('/'))) assert.ok(m.some((p) => p.to === k), `${id} 镜像缺 ${k}`);
    assert.equal(new Set(m.map((p) => p.file)).size, m.length, '下载文件名不重');
  }
  assert.equal(cat.punct.mirror, undefined);
});

test('功能表：voice 本机版、回环都带，路由归 voice；手机页的功能表把它关掉', () => {
  assert.equal(features.routeFeature('/api/voice/state'), 'voice');
  assert.ok(features.enabled('loop').voice && features.enabled('personal').voice);
  assert.ok(features.excluded({}).includes('local/public/voice.js'));
  const src = fs.readFileSync(path.join(__dirname, '../../local/phone-local.js'), 'utf8');
  assert.match(src, /phoneRelay: false, voice: false/);
  const server = fs.readFileSync(path.join(__dirname, '../../local/server.js'), 'utf8');
  const at = server.indexOf("p.startsWith('/api/voice/')");
  assert.ok(at > 0 && at < server.indexOf('if (localControl) {', at), '语音接口在本机控制白名单之前');
  assert.match(server.slice(at, at + 200), /auth\.cli\(req\)\) return json\(res, 403/);
  assert.deepEqual(NEEDS.listen, ['runtime', 'asr', 'vad']);
  // 手机页拿到的界面文件里没有语音脚本
  const ui = require('../../local/loop-html.js').phoneUI(features.enabled('loop'));
  assert.equal(ui.manifest.some((f) => f.path === 'voice.js'), false);
  assert.doesNotMatch(Buffer.from(ui.file(ui.manifest.find((f) => f.path === 'index.html').sha256)).toString(), /voice\.js/);
});

// ---------------------------------------------------------------- 语音接口（假引擎）
function harness(t, { asrReady = true, meloReady = true, vadReady = true } = {}) {
  const dir = tmp(t);
  const calls = { asr: [], vad: [], speak: [], stop: 0, dl: [], removed: [], warm: [] };
  const engines = {
    asr: { local: { label: '假识别', ready: () => asrReady, warm: async () => calls.warm.push('asr'), recognize: async (f) => { calls.asr.push(f.length); return f.length > 20000 ? 'mpm test 跑完了 readmi' : '在vpsconsole里改'; } } },
    vad: { ready: () => vadReady, drop() {}, listen: async (sid, f, end) => { calls.vad.push([sid, f.length, end]); return { speech: f.length > 0 && Math.abs(f[0]) > 0.1, segs: end ? [new Float32Array(32000)] : [] }; } },
    tts: { melo: { label: '假朗读', ready: () => meloReady, warm: async () => calls.warm.push('melo'), lexicon: () => new Set(['test']),
      speak(say, { onChunk, speed }) { calls.speak.push([say, speed]); onChunk(new Float32Array([0, 0.5, -0.5]), 44100); onChunk(new Float32Array([0.25]), 44100); return { id: 1, done: Promise.resolve() }; },
      stop() {} } },
  };
  const worker = { stop() { calls.stop++; }, running: () => false, hold() {}, release() {} };
  const P = { view: () => ({ asr: { state: 'none' } }), busy: () => false, sizeOf: (ids) => ids.length * 10, has: () => false,
    download(ids) { calls.dl.push(ids); }, cancel() {}, remove: async (ids) => { calls.removed.push(ids); }, cat: { runtime: {}, asr: {}, vad: {}, punct: {}, melo: {} }, dirOf: () => '' };
  const json = (res, code, b) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(b)); };
  const readBody = async (req) => { let s = ''; for await (const c of req) s += c; return s ? JSON.parse(s) : {}; };
  const voice = createVoice({ dataDir: dir, json, readBody, engines, worker, packs: P });
  const srv = http.createServer((req, res) => voice(req, res, new URL(req.url, 'http://x')));
  t.after(() => { voice.close(); srv.close(); });
  const base = new Promise((r) => srv.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${srv.address().port}/api/voice/`)));
  const post = async (p, body, raw) => fetch((await base) + p, { method: 'POST', headers: { 'x-voice': '1', ...(raw ? {} : { 'content-type': 'application/json' }) }, body: raw || JSON.stringify(body || {}) });
  return { dir, calls, voice, base, post };
}
const pcmOf = (n, v = 0.3) => floatToPcm(new Float32Array(n).fill(v));

test('语音接口：没带 x-voice 头拒绝、GET 只给 state、识别后按词表纠正', async (t) => {
  const h = harness(t);
  const base = await h.base;
  let r = await fetch(base + 'recognize', { method: 'POST', body: pcmOf(32000) });
  assert.equal(r.status, 403);
  r = await fetch(base + 'state');
  const st = await r.json();
  assert.equal(st.ready.dictation, true);
  assert.equal(st.settings.lang, 'auto');
  assert.ok(st.words.some((w) => w.word === 'README'));
  assert.ok(st.engines.tts.some((e) => e.id === 'system'));
  r = await h.post('recognize?hints=vps-console', null, pcmOf(32000));
  assert.deepEqual(await r.json(), { text: 'npm test 跑完了 README' });
  r = await h.post('recognize?hints=vps-console', null, pcmOf(16000));
  assert.deepEqual(await r.json(), { text: '在 vps-console 里改' });
  r = await h.post('recognize', null, pcmOf(100)); // 不到 0.1 秒当没说
  assert.deepEqual(await r.json(), { text: '' });
  assert.equal(h.calls.asr.length, 2);
});

test('语音接口：没下载模型时提示下载；下载 / 删除 / 预热交给对应的包和引擎', async (t) => {
  const h = harness(t, { asrReady: false, meloReady: false, vadReady: false });
  let r = await h.post('recognize', null, pcmOf(32000));
  assert.equal(r.status, 409);
  assert.equal((await r.json()).code, 'need-download');
  r = await h.post('listen?sid=abcdef1', null, pcmOf(4000));
  assert.equal(r.status, 409);
  r = await h.post('speak', { text: '你好' });
  assert.equal(r.status, 409);
  r = await h.post('download', { what: 'listen' });
  assert.equal(r.status, 200);
  assert.deepEqual(h.calls.dl, [['runtime', 'asr', 'vad']]);
  r = await h.post('download', { what: '../etc' });
  assert.equal(r.status, 400);
  await h.post('remove', { what: 'melo' });
  await h.post('remove', { what: 'all' });
  assert.deepEqual(h.calls.removed, [['melo'], ['runtime', 'asr', 'vad', 'punct', 'melo']]);
  assert.equal(h.calls.stop, 2, '删之前先停掉识别进程（Windows 上 DLL 被占用删不掉）');
});

test('语音接口：设置校验、整表保存词表只存差异', async (t) => {
  const h = harness(t);
  let r = await h.post('settings', { lang: 'xx', speed: 9, autoListen: false, tts: 'system', punct: 'yes' });
  let st = await r.json();
  assert.equal(st.settings.lang, 'auto');
  assert.equal(st.settings.speed, 2);
  assert.equal(st.settings.autoListen, false);
  assert.equal(st.settings.tts, 'system');
  assert.equal(st.settings.punct, true);
  const words = st.words.filter((w) => w.word !== 'npm').concat([{ word: 'Foo', say: 'fu', heard: ['福'] }]);
  r = await h.post('settings', { wordsFull: words, lang: 'zh' });
  st = await r.json();
  assert.equal(st.settings.lang, 'zh');
  assert.equal(st.words.some((w) => w.word === 'npm'), false);
  assert.ok(st.words.some((w) => w.word === 'Foo'));
  const saved = JSON.parse(fs.readFileSync(path.join(h.dir, 'voice', 'settings.json'), 'utf8'));
  assert.deepEqual(saved.words, [{ word: 'Foo', say: 'fu', heard: ['福'] }, { word: 'npm', del: true }]);
});

test('语音模式断句：一块块送录音，说完一句返回识别结果；会话号要合法', async (t) => {
  const h = harness(t);
  let r = await h.post('listen?sid=bad', null, pcmOf(4000));
  assert.equal(r.status, 400);
  r = await h.post('listen?sid=vmabcdef01', null, pcmOf(4000));
  assert.deepEqual(await r.json(), { speech: true, texts: [] });
  r = await h.post('listen?sid=vmabcdef01', null, pcmOf(4000, 0));
  assert.deepEqual(await r.json(), { speech: false, texts: [] });
  r = await h.post('listen?sid=vmabcdef01&end=1', null, Buffer.alloc(0));
  assert.deepEqual(await r.json(), { speech: false, texts: ['npm test 跑完了 README'] });
  assert.deepEqual(h.calls.vad.map((c) => c[2]), [false, false, true]);
});

test('朗读：先规范化读法再合成，按句一帧帧流回（采样率 + 字节数 + PCM16）', async (t) => {
  const h = harness(t);
  const r = await h.post('speak', { text: '好的，README 改好了，npm test 通过。', speed: 1.2 });
  assert.equal(r.status, 200);
  assert.equal(decodeURIComponent(r.headers.get('x-voice-text')), '好的，read me 改好了，N P M test 通过。');
  const buf = Buffer.from(await r.arrayBuffer());
  const frames = [];
  for (let o = 0; o < buf.length;) { const rate = buf.readUInt32LE(o), n = buf.readUInt32LE(o + 4); frames.push([rate, pcmToFloat(buf.subarray(o + 8, o + 8 + n))]); o += 8 + n; }
  assert.equal(frames.length, 2);
  assert.equal(frames[0][0], 44100);
  assert.equal(frames[0][1].length, 3);
  assert.ok(Math.abs(frames[0][1][1] - 0.5) < 1e-3);
  assert.deepEqual(h.calls.speak, [['好的，read me 改好了，N P M test 通过。', 1.2]]);
  const empty = await h.post('speak', { text: ' \n\t ' }); // 念不出东西（只有空白）：不合成，回个空结果
  assert.deepEqual(await empty.json(), { empty: true });
  assert.equal(h.calls.speak.length, 1);
});
