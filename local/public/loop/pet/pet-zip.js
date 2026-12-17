'use strict';
// 回环萌宠导入：在窗口里自己解 .zip（浏览器自带的 DecompressionStream('deflate-raw')，不引 jszip），挑出 manifest.json 和图片再交给本机服务。
// 坏包、超过 20 MB（按声明大小和实际解出来的大小两头卡，防压缩炸弹）、路径穿越、加密、zip64 一律整包拒收。
// 窗口里挂成 window.LoopPetZip，测试直接 require。验收 docs/acceptance/loop-pet-1.md P1 第 3 项。
(function (root, make) {
  const api = make(typeof module === 'object' && module.exports ? require('./pet-core.js') : root.LoopPetCore);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.LoopPetZip = api;
})(typeof self !== 'undefined' ? self : this, function (core) {
  const bad = (msg) => Object.assign(new Error(msg), { pet: true });
  const MB = (n) => n >= 1048576 ? Math.round(n / 1048576) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB';

  let table = null;
  function crc32(b) {
    if (!table) {
      table = new Uint32Array(256);
      for (let i = 0; i < 256; i++) { let c = i; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; table[i] = c >>> 0; }
    }
    let c = 0xffffffff;
    for (let i = 0; i < b.length; i++) c = table[(c ^ b[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }
  // 旧压缩软件不标 UTF-8 时多半是 GBK：先按 UTF-8 严格解，解不了再按 GB18030
  function nameOf(raw, utf8) {
    if (!utf8) { try { return new TextDecoder('utf-8', { fatal: true }).decode(raw); } catch { return new TextDecoder('gb18030').decode(raw); } } // 不是 UTF-8 就按国标解
    return new TextDecoder('utf-8').decode(raw);
  }
  async function inflate(comp, expect, label) {
    const reader = new Blob([comp]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
    const parts = [];
    let n = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        n += value.length;
        if (n > expect) { reader.cancel().catch(() => {}); throw bad(`压缩包里的 ${label} 解出来比标的大，不收（可能是压缩炸弹）`); }
        parts.push(value);
      }
    } catch (e) { if (e.pet) throw e; throw bad(`压缩包里的 ${label} 已损坏，解不开`); }
    const out = new Uint8Array(n);
    let at = 0;
    for (const p of parts) { out.set(p, at); at += p.length; }
    return out;
  }

  // 读出压缩包里的文件：[{ path, name, data: Uint8Array }]；跳过目录、__MACOSX 和点开头的隐藏文件
  async function readZip(input, { maxBytes = core.LIMITS.packBytes, maxEntries = 200 } = {}) {
    const b = input instanceof Uint8Array ? input : new Uint8Array(input);
    if (b.length > maxBytes) throw bad('压缩包超过 ' + MB(maxBytes) + '，不收');
    const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    let eocd = -1;
    for (let i = b.length - 22; i >= Math.max(0, b.length - 22 - 65535); i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    if (eocd < 0) throw bad('这不是 zip 压缩包，或者文件不完整');
    const count = dv.getUint16(eocd + 10, true), cdSize = dv.getUint32(eocd + 12, true), cdOff = dv.getUint32(eocd + 16, true);
    if (count === 0xffff || cdOff === 0xffffffff || cdSize === 0xffffffff) throw bad('不支持 zip64 压缩包');
    if (count > maxEntries) throw bad('压缩包里文件太多（最多 ' + maxEntries + ' 个）');
    if (cdOff + cdSize > eocd) throw bad('压缩包目录损坏');
    const entries = [];
    let p = cdOff, total = 0;
    for (let i = 0; i < count; i++) {
      if (p + 46 > eocd || dv.getUint32(p, true) !== 0x02014b50) throw bad('压缩包目录损坏');
      const flags = dv.getUint16(p + 8, true), method = dv.getUint16(p + 10, true), crc = dv.getUint32(p + 16, true);
      const csize = dv.getUint32(p + 20, true), usize = dv.getUint32(p + 24, true);
      const nlen = dv.getUint16(p + 28, true), xlen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true), lho = dv.getUint32(p + 42, true);
      if (p + 46 + nlen > eocd) throw bad('压缩包目录损坏');
      const name = nameOf(b.subarray(p + 46, p + 46 + nlen), flags & 0x800).replace(/\\/g, '/');
      p += 46 + nlen + xlen + clen;
      // 路径穿越：绝对路径、盘符、任何一段是 ..，整包拒收（不只是跳过这一个）
      if (name.startsWith('/') || /^[a-z]:/i.test(name) || name.split('/').includes('..') || /[\u0000-\u001f]/.test(name)) throw bad('压缩包里有不安全的路径：' + name.slice(0, 80));
      if (name.endsWith('/')) continue;
      if (flags & 1) throw bad('不支持加密的压缩包');
      if (method !== 0 && method !== 8) throw bad('不支持这种压缩方式（只认存储和 deflate）');
      if (usize > maxBytes || (total += usize) > maxBytes) throw bad('压缩包解开超过 ' + MB(maxBytes) + '，不收');
      entries.push({ name, method, crc, csize, usize, lho });
    }
    const files = [];
    for (const e of entries) {
      const segs = e.name.split('/');
      if (segs[0] === '__MACOSX' || segs.some((s) => s.startsWith('.'))) continue;
      if (e.lho + 30 > b.length || dv.getUint32(e.lho, true) !== 0x04034b50) throw bad('压缩包文件头损坏');
      const start = e.lho + 30 + dv.getUint16(e.lho + 26, true) + dv.getUint16(e.lho + 28, true);
      if (start + e.csize > b.length) throw bad('压缩包被截断了');
      const label = segs[segs.length - 1];
      const comp = b.subarray(start, start + e.csize);
      const data = e.method === 0 ? comp.slice() : await inflate(comp, e.usize, label);
      if (data.length !== e.usize || crc32(data) !== e.crc) throw bad(`压缩包里的 ${label} 已损坏（校验不对）`);
      files.push({ path: e.name, name: label, data });
    }
    return files;
  }

  // 从解开的文件里认动作包：有 manifest.json 就只取它同一层的图片，并把 actions 里的文件名换成清洗后的；
  // 没有就把所有图片交给界面按文件名归类。返回 { manifest（原样对象，可能为 null）, images: [{ name, data, raw }], skipped: [原名] }
  function fromFiles(files) {
    const man = files.filter((f) => f.name === 'manifest.json').sort((a, b) => a.path.split('/').length - b.path.split('/').length)[0];
    const dir = man ? man.path.slice(0, -'manifest.json'.length) : null;
    const images = [], skipped = [], rename = new Map();
    for (const f of files) {
      if (f === man) continue;
      const clean = core.cleanName(f.name);
      const inDir = dir === null || f.path === dir + f.name;
      if (!clean || !inDir || images.some((x) => x.name === clean)) { skipped.push(f.path); continue; }
      images.push({ name: clean, data: f.data, raw: f.name });
      rename.set(f.name, clean);
    }
    let manifest = null;
    if (man) {
      try { manifest = JSON.parse(new TextDecoder('utf-8').decode(man.data).replace(/^﻿/, '')); } catch { throw bad('manifest.json 不是合法的 JSON'); } // 解析失败就整包不收
      if (manifest && manifest.actions && typeof manifest.actions === 'object') {
        for (const s of Object.keys(manifest.actions)) {
          const list = Array.isArray(manifest.actions[s]) ? manifest.actions[s] : [manifest.actions[s]];
          manifest.actions[s] = list.map((n) => rename.get(String(n).split(/[\\/]/).pop()) || n);
        }
      }
    }
    return { manifest, images, skipped };
  }

  return { crc32, readZip, fromFiles };
});
