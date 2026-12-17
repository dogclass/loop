'use strict';

const zlib = require('node:zlib');
async function wheelEntryPoints(url, size, range) {
  const tailLen = Math.min(size, 65536);
  const tail = await range(url, size - tailLen, size - 1);
  let e = -1;
  for (let i = tail.length - 22; i >= 0; i--) if (tail.readUInt32LE(i) === 0x06054b50) {
    e = i;
    break;
  }
  if (e < 0) throw new Error('no EOCD');
  const cdSize = tail.readUInt32LE(e + 12),
    cdOff = tail.readUInt32LE(e + 16);
  const cd = cdOff >= size - tailLen ? tail.subarray(cdOff - (size - tailLen), cdOff - (size - tailLen) + cdSize) : await range(url, cdOff, cdOff + cdSize - 1);
  let p = 0;
  while (p + 46 <= cd.length && cd.readUInt32LE(p) === 0x02014b50) {
    const method = cd.readUInt16LE(p + 10),
      csize = cd.readUInt32LE(p + 20);
    const nlen = cd.readUInt16LE(p + 28),
      xlen = cd.readUInt16LE(p + 30),
      clen = cd.readUInt16LE(p + 32);
    const lho = cd.readUInt32LE(p + 42);
    const name = cd.subarray(p + 46, p + 46 + nlen).toString('utf8');
    p += 46 + nlen + xlen + clen;
    if (!/^[^/]+\.dist-info\/entry_points\.txt$/.test(name)) continue;
    const lh = await range(url, lho, lho + 30 + 1024 + csize);
    const dataStart = 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28);
    const data = lh.subarray(dataStart, dataStart + csize);
    return (method === 8 ? zlib.inflateRawSync(data, {
      maxOutputLength: 262144
    }) : data).toString('utf8');
  }
  return '';
}
function consoleScripts(txt) {
  const out = [];
  let sec = '';
  for (const line of txt.split(/\r?\n/)) {
    const m = line.match(/^\s*\[(.+)\]\s*$/);
    if (m) {
      sec = m[1].trim();
      continue;
    }
    if (sec === 'console_scripts') {
      const kv = line.match(/^\s*([^=\s]+)\s*=/);
      if (kv) out.push(kv[1]);
    }
  }
  return out;
}
module.exports = {
  wheelEntryPoints,
  consoleScripts
}; // collect.js 复用
