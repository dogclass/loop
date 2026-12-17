'use strict';
// 二维码生成（第 4c 批 ③，手机接力扫码配对用）。零依赖，自己写的最小实现：
// 只做字节模式、纠错级别 M、版本 1–10（最多 213 字节；配对网址约 130 字，落在第 8 版），画成 SVG。
// 浏览器里挂在 window.LoopQR，Node 里 require 进来测（tools/test/qr.test.js 用小解码器读回来核对）。
(function (root) {
  // 纠错 M：每版 [总码字数, 每块纠错码字数, [[块数, 每块数据码字数], ...]]
  const SPEC = [null,
    [26, 10, [[1, 16]]], [44, 16, [[1, 28]]], [70, 26, [[1, 44]]], [100, 18, [[2, 32]]], [134, 24, [[2, 43]]],
    [172, 16, [[4, 27]]], [196, 18, [[4, 31]]], [242, 22, [[2, 38], [2, 39]]], [292, 22, [[3, 36], [2, 37]]], [346, 26, [[4, 43], [1, 44]]]];
  const ALIGN = [null, [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];
  const REMAINDER = [0, 0, 7, 7, 7, 7, 7, 0, 0, 0, 0];
  const dataCount = (v) => SPEC[v][2].reduce((n, [b, d]) => n + b * d, 0);

  // GF(256)，本原多项式 0x11D
  const EXP = new Array(512), LOG = new Array(256);
  for (let i = 0, x = 1; i < 255; i++) { EXP[i] = x; LOG[x] = i; x <<= 1; if (x & 256) x ^= 0x11d; }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
  const mul = (a, b) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);
  function generator(n) {
    let g = [1];
    for (let i = 0; i < n; i++) {
      const next = new Array(g.length + 1).fill(0);
      for (let j = 0; j < g.length; j++) { next[j] ^= g[j]; next[j + 1] ^= mul(g[j], EXP[i]); }
      g = next;
    }
    return g; // 最高次系数在前
  }
  function rsEncode(data, n) {
    const g = generator(n), r = new Array(n).fill(0);
    for (const d of data) {
      const f = d ^ r[0];
      r.shift(); r.push(0);
      for (let j = 0; j < n; j++) r[j] ^= mul(g[j + 1], f);
    }
    return r;
  }

  function bytesOf(text) {
    if (typeof TextEncoder !== 'undefined') return Array.from(new TextEncoder().encode(text));
    return Array.from(Buffer.from(text, 'utf8'));
  }

  // 数据码字：模式 0100 + 字数（1–9 版 8 位、10 版 16 位）+ 字节 + 结束符 + 补齐 0xEC 0x11
  function codewords(bytes, v) {
    const bits = [];
    const put = (val, len) => { for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1); };
    put(4, 4); put(bytes.length, v < 10 ? 8 : 16);
    for (const b of bytes) put(b, 8);
    const cap = dataCount(v) * 8;
    put(0, Math.min(4, cap - bits.length));
    while (bits.length % 8) bits.push(0);
    const out = [];
    for (let i = 0; i < bits.length; i += 8) out.push(bits.slice(i, i + 8).reduce((a, b) => (a << 1) | b, 0));
    for (let pad = 0xec; out.length < dataCount(v); pad ^= 0xec ^ 0x11) out.push(pad);
    return out;
  }
  // 分块、各块算纠错码，再按列交织
  function interleave(data, v) {
    const [, ecn, groups] = SPEC[v];
    const blocks = [];
    let k = 0;
    for (const [count, len] of groups) for (let i = 0; i < count; i++) { const d = data.slice(k, k + len); k += len; blocks.push({ d, e: rsEncode(d, ecn) }); }
    const out = [];
    const longest = Math.max(...blocks.map((b) => b.d.length));
    for (let i = 0; i < longest; i++) for (const b of blocks) if (i < b.d.length) out.push(b.d[i]);
    for (let i = 0; i < ecn; i++) for (const b of blocks) out.push(b.e[i]);
    return out;
  }

  function formatBits(mask) {
    const data = (0 << 3) | mask; // M 级的两位是 00
    let rem = data;
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    return ((data << 10) | rem) ^ 0x5412;
  }
  function versionBits(v) {
    let rem = v;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    return (v << 12) | rem;
  }
  const MASKS = [
    (x, y) => (x + y) % 2 === 0, (x, y) => y % 2 === 0, (x) => x % 3 === 0, (x, y) => (x + y) % 3 === 0,
    (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0, (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
    (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0, (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0];

  // 一个矩阵：m[y][x] = true 为深色；fn[y][x] = 功能区（定位、对齐、时序、格式、版本），放数据和加掩码都跳过
  function frame(v) {
    const n = 17 + 4 * v;
    const m = Array.from({ length: n }, () => new Array(n).fill(false));
    const fn = Array.from({ length: n }, () => new Array(n).fill(false));
    const set = (x, y, dark) => { if (x >= 0 && y >= 0 && x < n && y < n) { m[y][x] = dark; fn[y][x] = true; } };
    for (let i = 0; i < n; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
    for (const [cx, cy] of [[3, 3], [n - 4, 3], [3, n - 4]]) {
      for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
        const d = Math.max(Math.abs(dx), Math.abs(dy));
        set(cx + dx, cy + dy, d !== 2 && d !== 4);
      }
    }
    const pos = ALIGN[v];
    for (const ay of pos) for (const ax of pos) {
      if ((ax === 6 && ay === 6) || (ax === 6 && ay === pos[pos.length - 1]) || (ax === pos[pos.length - 1] && ay === 6)) continue;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) set(ax + dx, ay + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }
    drawFormat(m, fn, n, 0); // 先占位，选好掩码再写真的
    if (v >= 7) {
      const bits = versionBits(v);
      for (let i = 0; i < 18; i++) { const dark = ((bits >>> i) & 1) === 1; const a = n - 11 + (i % 3), b = Math.floor(i / 3); set(a, b, dark); set(b, a, dark); }
    }
    return { n, m, fn };
  }
  function drawFormat(m, fn, n, mask) {
    const bits = formatBits(mask);
    const bit = (i) => ((bits >>> i) & 1) === 1;
    const set = (x, y, dark) => { m[y][x] = dark; fn[y][x] = true; };
    for (let i = 0; i <= 5; i++) set(8, i, bit(i));
    set(8, 7, bit(6)); set(8, 8, bit(7)); set(7, 8, bit(8));
    for (let i = 9; i < 15; i++) set(14 - i, 8, bit(i));
    for (let i = 0; i < 8; i++) set(n - 1 - i, 8, bit(i));
    for (let i = 8; i < 15; i++) set(8, n - 15 + i, bit(i));
    set(8, n - 8, true); // 固定的深色模块
  }
  // 从右下角起两列一组之字形往上、往下放数据位，跳过第 6 列（竖时序线）
  function place(m, fn, n, words) {
    let i = 0;
    const total = words.length * 8;
    for (let right = n - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (let vert = 0; vert < n; vert++) {
        for (let j = 0; j < 2; j++) {
          const x = right - j, up = ((right + 1) & 2) === 0, y = up ? n - 1 - vert : vert;
          if (fn[y][x]) continue;
          m[y][x] = i < total ? ((words[i >>> 3] >>> (7 - (i & 7))) & 1) === 1 : false;
          i++;
        }
      }
    }
  }
  function applyMask(m, fn, n, k) {
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (!fn[y][x] && MASKS[k](x, y)) m[y][x] = !m[y][x];
  }
  // 掩码打分（越低越好）：连续同色、2×2 色块、类定位图案、深浅比例
  function penalty(m, n) {
    let s = 0;
    const line = (get) => {
      let run = 1;
      for (let i = 1; i <= n; i++) {
        if (i < n && get(i) === get(i - 1)) run++;
        else { if (run >= 5) s += run - 2; run = 1; }
      }
      for (let i = 0; i + 11 <= n; i++) {
        const w = Array.from({ length: 11 }, (_, k) => get(i + k));
        const a = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0], b = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];
        if (a.every((v, k) => Boolean(v) === w[k]) || b.every((v, k) => Boolean(v) === w[k])) s += 40;
      }
    };
    for (let y = 0; y < n; y++) line((i) => m[y][i]);
    for (let x = 0; x < n; x++) line((i) => m[i][x]);
    for (let y = 0; y + 1 < n; y++) for (let x = 0; x + 1 < n; x++) {
      const c = m[y][x];
      if (c === m[y][x + 1] && c === m[y + 1][x] && c === m[y + 1][x + 1]) s += 3;
    }
    let dark = 0;
    for (const row of m) for (const c of row) if (c) dark++;
    s += Math.floor(Math.abs(dark * 20 - n * n * 10) / (n * n)) * 10;
    return s;
  }

  // 返回 { version, size, modules: boolean[][] }（modules[y][x]，true 深色）
  function encode(text) {
    const bytes = bytesOf(String(text));
    let v = 1;
    while (v <= 10 && 4 + (v < 10 ? 8 : 16) + bytes.length * 8 > dataCount(v) * 8) v++;
    if (v > 10) throw Error('内容太长，二维码放不下（最多约 210 字节）');
    const words = interleave(codewords(bytes, v), v);
    let best = null;
    for (let k = 0; k < 8; k++) {
      const { n, m, fn } = frame(v);
      place(m, fn, n, words);
      applyMask(m, fn, n, k);
      drawFormat(m, fn, n, k);
      const score = penalty(m, n);
      if (!best || score < best.score) best = { score, n, m, mask: k };
    }
    return { version: v, size: best.n, mask: best.mask, modules: best.m };
  }

  // SVG：四周留 4 格空白；深色格合成一条 path
  function svg(text, { px = 4, label = '二维码' } = {}) {
    const q = encode(text), b = 4, w = q.size + b * 2;
    let d = '';
    for (let y = 0; y < q.size; y++) for (let x = 0; x < q.size; x++) if (q.modules[y][x]) d += `M${x + b} ${y + b}h1v1h-1z`;
    const esc = (s) => String(s).replace(/[&<>"]/g, (c) => '&#' + c.charCodeAt(0) + ';');
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${w}" width="${w * px}" height="${w * px}" role="img" aria-label="${esc(label)}" shape-rendering="crispEdges">`
      + `<rect width="${w}" height="${w}" fill="#fff"/><path d="${d}" fill="#000"/></svg>`;
  }

  const api = { encode, svg, _rsEncode: rsEncode, _formatBits: formatBits, _versionBits: versionBits, _spec: SPEC, _remainder: REMAINDER };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.LoopQR = api;
})(typeof window !== 'undefined' ? window : this);
