'use strict';
// 第 4c 批 ③：二维码生成（local/public/loop/qr.js）。
// 1) 公开的标准向量：纠错码（HELLO WORLD 1-M）、格式信息（M 级掩码 0）、版本信息（第 7 版）。
// 2) 测试里另写一个小解码器（功能区、格式位、之字形读取、去交织、纠错校验子都独立实现），读回来要和原文一致。
const test = require('node:test');
const assert = require('node:assert/strict');
const QR = require('../../local/public/loop/qr.js');

// ---- 独立的小解码器（只认字节模式、M 级、1–10 版）
const BLOCKS = { 1: [10, [[1, 16]]], 2: [16, [[1, 28]]], 3: [26, [[1, 44]]], 4: [18, [[2, 32]]], 5: [24, [[2, 43]]],
  6: [16, [[4, 27]]], 7: [18, [[4, 31]]], 8: [22, [[2, 38], [2, 39]]], 9: [22, [[3, 36], [2, 37]]], 10: [26, [[4, 43], [1, 44]]] };
const ALIGN = { 1: [], 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30], 6: [6, 34], 7: [6, 22, 38], 8: [6, 24, 42], 9: [6, 26, 46], 10: [6, 28, 50] };

function gf() {
  const exp = [], log = [];
  let x = 1;
  for (let i = 0; i < 255; i++) { exp[i] = x; log[x] = i; x = (x << 1) ^ (x & 128 ? 0x11d : 0); }
  return { exp, log, mul: (a, b) => (a && b ? exp[(log[a] + log[b]) % 255] : 0) };
}
const G = gf();

function decode(mod) {
  const n = mod.length, v = (n - 17) / 4;
  assert.ok(Number.isInteger(v) && v >= 1 && v <= 10, '尺寸对应 1–10 版');
  // 三个定位图案（7×7：外框深、一圈浅、中间 3×3 深）
  for (const [ox, oy] of [[0, 0], [n - 7, 0], [0, n - 7]]) {
    for (let y = 0; y < 7; y++) for (let x = 0; x < 7; x++) {
      const d = Math.max(Math.abs(x - 3), Math.abs(y - 3));
      assert.equal(mod[oy + y][ox + x], d !== 2, `定位图案 (${ox},${oy}) 第 ${y} 行第 ${x} 列`);
    }
  }
  for (let i = 8; i < n - 8; i++) { assert.equal(mod[6][i], i % 2 === 0, '横时序线'); assert.equal(mod[i][6], i % 2 === 0, '竖时序线'); }
  assert.equal(mod[n - 8][8], true, '固定深色模块');

  // 格式信息：左上那一份，按位读出、去掉 0x5412、对 15 位 BCH 码表找最近的
  const fb = [];
  for (let i = 0; i <= 5; i++) fb[i] = mod[i][8];
  fb[6] = mod[7][8]; fb[7] = mod[8][8]; fb[8] = mod[8][7];
  for (let i = 9; i < 15; i++) fb[i] = mod[8][14 - i];
  const raw = fb.reduce((a, b, i) => a | (Number(b) << i), 0);
  const fmt = (d) => { let r = d; for (let i = 0; i < 10; i++) r = (r << 1) ^ ((r >> 9) & 1 ? 0x537 : 0); return ((d << 10) | (r & 0x3ff)) ^ 0x5412; };
  const data = [...Array(32).keys()].find((d) => fmt(d) === raw);
  assert.notEqual(data, undefined, '格式信息是合法码字');
  assert.equal(data >> 3, 0, '纠错级别 M');
  const mask = data & 7;
  // 右上 / 左下那一份要和左上一致
  const fb2 = [];
  for (let i = 0; i < 8; i++) fb2[i] = mod[8][n - 1 - i];
  for (let i = 8; i < 15; i++) fb2[i] = mod[n - 15 + i][8];
  assert.equal(fb2.reduce((a, b, i) => a | (Number(b) << i), 0), raw, '两份格式信息一致');

  // 功能区
  const fn = Array.from({ length: n }, () => new Array(n).fill(false));
  const mark = (x0, y0, w, h) => { for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) if (x >= 0 && y >= 0 && x < n && y < n) fn[y][x] = true; };
  mark(0, 0, 9, 9); mark(n - 8, 0, 8, 9); mark(0, n - 8, 9, 8);
  mark(6, 0, 1, n); mark(0, 6, n, 1);
  const a = ALIGN[v];
  // 只跳过和三个定位图案重叠的；中心在时序线上的（第 7 版起的 (6,22) 这种）照样有
  const inFinder = (x, y) => (x < 9 && y < 9) || (x > n - 9 && y < 9) || (x < 9 && y > n - 9);
  for (const y of a) for (const x of a) if (!inFinder(x, y)) mark(x - 2, y - 2, 5, 5);
  if (v >= 7) { mark(n - 11, 0, 3, 6); mark(0, n - 11, 6, 3); }

  // 之字形读位并去掩码
  const masks = [(x, y) => (x + y) % 2 === 0, (x, y) => y % 2 === 0, (x) => x % 3 === 0, (x, y) => (x + y) % 3 === 0,
    (x, y) => (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0, (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
    (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0, (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0];
  const bits = [];
  let upward = true;
  for (let col = n - 1; col > 0; col -= 2) {
    if (col === 6) col--;
    for (let k = 0; k < n; k++) {
      const y = upward ? n - 1 - k : k;
      for (const x of [col, col - 1]) if (!fn[y][x]) bits.push(mod[y][x] !== masks[mask](x, y));
    }
    upward = !upward;
  }
  const words = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) words.push(bits.slice(i, i + 8).reduce((a2, b) => (a2 << 1) | Number(b), 0));

  // 去交织：先数据码字按列，再纠错码字按列；每块算校验子必须全 0
  const [ecn, groups] = BLOCKS[v];
  const lens = groups.flatMap(([c, l]) => Array(c).fill(l));
  const blocks = lens.map(() => []);
  let p = 0;
  for (let i = 0; i < Math.max(...lens); i++) lens.forEach((l, b) => { if (i < l) blocks[b].push(words[p++]); });
  for (let i = 0; i < ecn; i++) lens.forEach((l, b) => blocks[b].push(words[p++]));
  for (const [b, cw] of blocks.entries()) {
    for (let r = 0; r < ecn; r++) {
      let s = 0;
      for (const c of cw) s = G.mul(s, G.exp[r]) ^ c;
      assert.equal(s, 0, `第 ${b + 1} 块校验子 ${r} 为 0`);
    }
  }
  const dataWords = blocks.flatMap((cw, b) => cw.slice(0, lens[b]));
  // 字节模式
  const db = dataWords.flatMap((w) => [7, 6, 5, 4, 3, 2, 1, 0].map((i) => (w >> i) & 1));
  let q = 0;
  const take = (len) => { let x = 0; for (let i = 0; i < len; i++) x = (x << 1) | db[q++]; return x; };
  assert.equal(take(4), 4, '字节模式');
  const count = take(v < 10 ? 8 : 16);
  const out = [];
  for (let i = 0; i < count; i++) out.push(take(8));
  return { version: v, mask, text: Buffer.from(out).toString('utf8') };
}

test('标准向量：纠错码、格式信息、版本信息', () => {
  // HELLO WORLD 1-M 的数据码字 → 公开教程给的 10 个纠错码字
  assert.deepEqual(QR._rsEncode([32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17], 10),
    [196, 35, 39, 119, 235, 215, 231, 226, 93, 23]);
  assert.equal(QR._formatBits(0).toString(2).padStart(15, '0'), '101010000010010', 'M 级掩码 0');
  assert.equal(QR._formatBits(5).toString(2).padStart(15, '0'), '100000011001110', 'M 级掩码 5');
  assert.equal(QR._versionBits(7).toString(2).padStart(18, '0'), '000111110010010100', '第 7 版');
  assert.equal(QR._versionBits(10).toString(2).padStart(18, '0'), '001010010011010011', '第 10 版');
});

test('编出来的码用独立解码器读回来和原文一致：各种长度覆盖 1–10 版、中文、配对网址', () => {
  const seen = new Set();
  const samples = ['A', 'hello', '回环手机接力', 'https://loop.dogclass.cn/m#rp_abcdefghijkl.' + 'C'.repeat(43) + '.' + 'k'.repeat(43)];
  for (let len = 10; len <= 210; len += 20) samples.push('x'.repeat(len - 1) + '!');
  for (const s of samples) {
    const q = QR.encode(s);
    const got = decode(q.modules);
    assert.equal(got.text, s, `${s.length} 字读回来一致`);
    assert.equal(got.version, q.version); assert.equal(got.mask, q.mask);
    seen.add(q.version);
  }
  for (let v = 1; v <= 10; v++) assert.ok(seen.has(v), `覆盖到第 ${v} 版`);
  assert.equal(QR.encode(samples[3]).version, 8, '配对网址落在第 8 版');
  assert.throws(() => QR.encode('x'.repeat(214)), /放不下/);
});

test('SVG：四周留白、只画深色格、标签转义', () => {
  const s = QR.svg('abc', { px: 3, label: '扫码<配对>' });
  const n = QR.encode('abc').size + 8;
  assert.match(s, new RegExp(`viewBox="0 0 ${n} ${n}" width="${n * 3}"`));
  assert.match(s, /aria-label="扫码&#60;配对&#62;"/);
  assert.ok(!/<script/i.test(s));
});

test('二维码脚本只跟着「手机接力」走：回环版首页挂上，别的版本的包和页面都不带', () => {
  const { enabled, excluded } = require('../../remote/features.js');
  const { loopIndex } = require('../../local/loop-html.js');
  const html = '<html lang="zh-CN"><head><link rel="stylesheet" href="style.css"></head><body></body></html>';
  assert.match(loopIndex(html, { title: '回环' }), /<script src="loop\/qr\.js"><\/script>\n<script src="loop\/loop-pages\.js">/, '在设置页脚本前面加载');
  assert.ok(!loopIndex(html, { title: '回环', omitted: new Set(['local/public/loop/qr.js']) }).includes('qr.js'), '本版不带就不挂');
  for (const edition of ['personal', 'product']) assert.ok(excluded(enabled(edition)).includes('local/public/loop/qr.js'), edition);
  assert.ok(!excluded(enabled('loop')).includes('local/public/loop/qr.js'));
});
