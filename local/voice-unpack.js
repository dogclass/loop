'use strict';
// 语音模型解包：sherpa-onnx 的模型只发 .tar.bz2，Windows 自带的 tar 不认 bzip2，Node 也没有 bzip2。
// 这里自带一个纯 JS 的 bzip2 解压（按块解，边解边交给 tar 拆包）和一个只认普通文件的 tar 读取器。
// 零依赖；整包哈希在下载时已经核对过，这里不再算每块的 CRC。
const fs = require('fs');
const path = require('path');

// ---------------------------------------------------------------- bzip2
// src：整块 Buffer，或 { fd, size }（大包按 4 MB 一段从文件里读，不把近 1 GB 的包整个读进内存）
const READ_CHUNK = 4 << 20;
class BitReader {
  constructor(src) {
    if (Buffer.isBuffer(src)) { this.buf = src; this.fd = null; this.size = src.length; }
    else { this.buf = Buffer.alloc(0); this.fd = src.fd; this.size = src.size; this.chunk = Buffer.allocUnsafe(READ_CHUNK); }
    this.base = 0; this.pos = 0; this.bits = 0; this.n = 0;
  }
  more() {
    if (this.fd === null || this.base + this.buf.length >= this.size) throw new Error('压缩包不完整');
    this.base += this.buf.length;
    const got = fs.readSync(this.fd, this.chunk, 0, Math.min(this.chunk.length, this.size - this.base), this.base);
    if (!got) throw new Error('压缩包不完整');
    this.buf = this.chunk.subarray(0, got); this.pos = 0;
  }
  left() { return this.size - this.base - this.pos; } // 还没读进位缓冲的字节数
  get(k) { // k ≤ 24
    while (this.n < k) {
      if (this.pos >= this.buf.length) this.more();
      this.bits = ((this.bits << 8) | this.buf[this.pos++]) >>> 0; this.n += 8;
    }
    this.n -= k;
    return (this.bits >>> this.n) & ((1 << k) - 1);
  }
  bit() { return this.get(1); }
  align() { this.n -= this.n % 8; }
}

const MAX_GROUPS = 6, MAX_ALPHA = 258, MAX_CODE = 20, G_SIZE = 50;

function makeTable(lens, alpha) {
  let min = 32, max = 0;
  for (let i = 0; i < alpha; i++) { if (lens[i] > max) max = lens[i]; if (lens[i] < min) min = lens[i]; }
  const perm = new Int32Array(MAX_ALPHA), base = new Int32Array(MAX_CODE + 2), limit = new Int32Array(MAX_CODE + 1);
  let pp = 0;
  for (let i = min; i <= max; i++) for (let j = 0; j < alpha; j++) if (lens[j] === i) perm[pp++] = j;
  for (let i = 0; i < alpha; i++) base[lens[i] + 1]++;
  for (let i = 1; i < MAX_CODE + 2; i++) base[i] += base[i - 1];
  let vec = 0;
  for (let i = min; i <= max; i++) { vec += base[i + 1] - base[i]; limit[i] = vec - 1; vec <<= 1; }
  for (let i = min + 1; i <= max; i++) base[i] = ((limit[i - 1] + 1) << 1) - base[i];
  return { min, max, perm, base, limit };
}

// 解一个块，返回这块的原始字节
function readBlock(br, blockMax, tt) {
  br.get(16); br.get(16); // 块 CRC
  if (br.bit()) throw new Error('不支持旧式随机化 bzip2 块');
  const origPtr = br.get(24);
  const inUse16 = br.get(16), seqToUnseq = new Uint8Array(256);
  let nInUse = 0;
  for (let i = 0; i < 16; i++) {
    if (!(inUse16 & (0x8000 >> i))) continue;
    const w = br.get(16);
    for (let j = 0; j < 16; j++) if (w & (0x8000 >> j)) seqToUnseq[nInUse++] = i * 16 + j;
  }
  if (!nInUse) throw new Error('压缩块格式不对');
  const alpha = nInUse + 2, nGroups = br.get(3), nSel = br.get(15);
  if (nGroups < 2 || nGroups > MAX_GROUPS || !nSel) throw new Error('压缩块格式不对');
  const mtfG = [0, 1, 2, 3, 4, 5].slice(0, nGroups), sel = new Uint8Array(nSel);
  for (let i = 0; i < nSel; i++) {
    let j = 0;
    while (br.bit()) { if (++j >= nGroups) throw new Error('压缩块格式不对'); }
    const v = mtfG[j]; mtfG.splice(j, 1); mtfG.unshift(v); sel[i] = v;
  }
  const tables = [];
  for (let t = 0; t < nGroups; t++) {
    const lens = new Uint8Array(MAX_ALPHA);
    let cur = br.get(5);
    for (let i = 0; i < alpha; i++) {
      for (;;) {
        if (cur < 1 || cur > MAX_CODE) throw new Error('压缩块格式不对');
        if (!br.bit()) break;
        cur += br.bit() ? -1 : 1;
      }
      lens[i] = cur;
    }
    tables.push(makeTable(lens, alpha));
  }
  const EOB = nInUse + 1, yy = new Uint8Array(256), counts = new Int32Array(256);
  for (let i = 0; i < 256; i++) yy[i] = i;
  let n = 0, groupPos = 0, selIdx = 0, tab = null, runPos = 0, runAcc = 0;
  for (;;) {
    if (groupPos === 0) {
      if (selIdx >= nSel) throw new Error('压缩块格式不对');
      tab = tables[sel[selIdx++]]; groupPos = G_SIZE;
    }
    groupPos--;
    let zn = tab.min, zvec = br.get(zn);
    while (zn <= tab.max && zvec > tab.limit[zn]) { zn++; zvec = (zvec << 1) | br.bit(); }
    if (zn > tab.max) throw new Error('压缩块格式不对');
    const sym = tab.perm[zvec - tab.base[zn]];
    if (sym <= 1) { // RUNA / RUNB：连续的同一个字节
      if (!runPos) { runPos = 1; runAcc = 0; }
      runAcc += (sym + 1) * runPos; runPos <<= 1;
      continue;
    }
    if (runPos) {
      runPos = 0;
      if (n + runAcc > blockMax) throw new Error('压缩块格式不对');
      const uc = seqToUnseq[yy[0]];
      counts[uc] += runAcc;
      tt.fill(uc, n, n + runAcc); n += runAcc;
    }
    if (sym === EOB) break;
    if (n >= blockMax) throw new Error('压缩块格式不对');
    const idx = sym - 1, v = yy[idx];
    yy.copyWithin(1, 0, idx); yy[0] = v;
    const uc = seqToUnseq[v];
    counts[uc]++; tt[n++] = uc;
  }
  if (origPtr >= n) throw new Error('压缩块格式不对');
  // 逆 BWT：低 8 位是字节，高位是下一个位置
  let sum = 0;
  const cftab = new Int32Array(256);
  for (let i = 0; i < 256; i++) { cftab[i] = sum; sum += counts[i]; }
  for (let i = 0; i < n; i++) { const uc = tt[i] & 0xff; tt[cftab[uc]++] |= i << 8; }
  // 再解第一层游程（4 个相同字节后跟重复次数）
  let out = Buffer.allocUnsafe(n + 1024), o = 0, pos = tt[origPtr] >>> 8, last = -1, run = 0;
  for (let i = 0; i < n; i++) {
    const t = tt[pos]; const b = t & 0xff; pos = t >>> 8;
    if (o + 256 > out.length) { const nb = Buffer.allocUnsafe(out.length * 2); out.copy(nb, 0, 0, o); out = nb; }
    if (run === 4) { out.fill(last, o, o + b); o += b; run = 0; last = -1; continue; }
    if (b === last) run++; else { run = 1; last = b; }
    out[o++] = b;
  }
  return out.subarray(0, o);
}

// 逐块产出解开的字节；支持多段首尾相接的 bzip2 流（pbzip2 打的包）
function* bunzip2(src) {
  const br = new BitReader(src);
  let streams = 0;
  while (br.left() > 0) {
    if (streams && br.left() < 4) break;
    if (br.get(8) !== 0x42 || br.get(8) !== 0x5a || br.get(8) !== 0x68) {
      if (streams) break; // 末尾补的零
      throw new Error('不是 bzip2 压缩包');
    }
    const level = br.get(8) - 0x30;
    if (level < 1 || level > 9) throw new Error('不是 bzip2 压缩包');
    const blockMax = level * 100000, tt = new Uint32Array(blockMax);
    for (;;) {
      const h = br.get(24), l = br.get(24);
      if (h === 0x314159 && l === 0x265359) { tt.fill(0); yield readBlock(br, blockMax, tt); continue; }
      if (h === 0x177245 && l === 0x385090) { br.get(16); br.get(16); br.align(); break; }
      throw new Error('压缩块格式不对');
    }
    streams++;
  }
}

// ---------------------------------------------------------------- tar
// pick(name) 返回要写到的完整路径（不要的返回空）。只写普通文件，链接、设备一律跳过。
// 返回写出的文件清单。chunks 是一个可迭代的 Buffer 序列。
function untar(chunks, pick) {
  let pend = Buffer.alloc(0), left = 0, pad = 0, fd = null, longName = '', paxName = '', meta = null;
  const written = [];
  const header = (h) => {
    if (h.every((b) => b === 0)) return null;
    const str = (a, b) => { const s = h.subarray(a, b); const z = s.indexOf(0); return s.subarray(0, z < 0 ? s.length : z).toString('utf8'); };
    let size = 0;
    if (h[124] & 0x80) { for (let i = 125; i < 136; i++) size = size * 256 + h[i]; } else size = parseInt(str(124, 136).trim() || '0', 8);
    if (!Number.isSafeInteger(size) || size < 0) throw new Error('压缩包里的文件大小不对');
    const prefix = str(257, 263).startsWith('ustar') ? str(345, 500) : '';
    return { name: (prefix ? prefix + '/' : '') + str(0, 100), size, type: String.fromCharCode(h[156] || 48) };
  };
  const startEntry = (e) => {
    let name = e.name;
    if (e.type === 'L' || e.type === 'x' || e.type === 'g') return { kind: e.type, buf: [] };
    if (longName) { name = longName; longName = ''; }
    if (paxName) { name = paxName; paxName = ''; }
    if (e.type !== '0' && e.type !== '7') return { kind: 'skip' };
    const dst = pick(name.replace(/\\/g, '/').replace(/^\.\//, ''));
    if (!dst) return { kind: 'skip' };
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fd = fs.openSync(dst, 'w');
    written.push(dst);
    return { kind: 'file' };
  };
  const endEntry = () => {
    if (fd !== null) { fs.closeSync(fd); fd = null; }
    if (meta && meta.kind === 'L') longName = Buffer.concat(meta.buf).toString('utf8').replace(/\0+$/, '');
    if (meta && meta.kind === 'x') { const m = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(Buffer.concat(meta.buf).toString('utf8')); if (m) paxName = m[1]; }
    meta = null;
  };
  try {
    for (const chunk of chunks) {
      let buf = pend.length ? Buffer.concat([pend, chunk]) : chunk, i = 0;
      while (i < buf.length) {
        if (left > 0) {
          const k = Math.min(left, buf.length - i), part = buf.subarray(i, i + k);
          if (fd !== null) fs.writeSync(fd, part);
          else if (meta && meta.buf) meta.buf.push(Buffer.from(part));
          left -= k; i += k;
          if (!left) endEntry();
          continue;
        }
        if (pad > 0) { const k = Math.min(pad, buf.length - i); pad -= k; i += k; continue; }
        if (buf.length - i < 512) break;
        const e = header(buf.subarray(i, i + 512)); i += 512;
        if (!e) continue;
        meta = startEntry(e);
        left = e.size; pad = (512 - (e.size % 512)) % 512;
        if (!left) endEntry();
      }
      pend = Buffer.from(buf.subarray(i));
    }
  } finally { if (fd !== null) fs.closeSync(fd); }
  return written;
}

// 解一个下载好的包到 out：去掉包里最外层的一级目录；keep 给了就只留这些（文件名，或以 / 结尾的子目录）
function unpackJob({ src, kind, out, keep }) {
  if (kind !== 'tgz' && kind !== 'tar.bz2') throw new Error('不认识的包格式');
  const fd = kind === 'tar.bz2' ? fs.openSync(src, 'r') : null;
  try {
    const chunks = fd === null ? [require('zlib').gunzipSync(fs.readFileSync(src))] : bunzip2({ fd, size: fs.fstatSync(fd).size });
    const root = path.resolve(out);
    const files = untar(chunks, (name) => {
      const rel = name.split('/').slice(1).join('/');
      if (!rel || rel.split('/').some((s) => s === '..' || s === '') || /^[A-Za-z]:|^\//.test(rel)) return null;
      if (keep && !keep.some((k) => (k.endsWith('/') ? rel.startsWith(k) : rel === k))) return null;
      const dst = path.resolve(root, rel);
      return dst.startsWith(root + path.sep) ? dst : null;
    });
    if (!files.length) throw new Error('包里没有要用的文件');
    return files.length;
  } finally { if (fd !== null) fs.closeSync(fd); }
}

const wt = require('worker_threads');
if (!wt.isMainThread && wt.workerData && wt.workerData.voiceUnpack) {
  try { wt.parentPort.postMessage({ ok: true, files: unpackJob(wt.workerData.voiceUnpack) }); }
  catch (e) { wt.parentPort.postMessage({ ok: false, err: e.message }); }
}

module.exports = { bunzip2, untar, unpackJob };
