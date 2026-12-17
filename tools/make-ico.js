'use strict';
// 把几张方形 PNG 打成一个 .ico（每个尺寸直接内嵌 PNG，Windows Vista 起都认）。零依赖。
// 用法：node tools/make-ico.js 输出.ico 16.png 24.png 32.png 48.png 64.png 128.png 256.png
const fs = require('fs');

function pngSize(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('不是 PNG');
  return [buf.readUInt32BE(16), buf.readUInt32BE(20)];
}

function makeIco(pngs) {
  const head = Buffer.alloc(6);
  head.writeUInt16LE(0, 0); head.writeUInt16LE(1, 2); head.writeUInt16LE(pngs.length, 4);
  const dir = Buffer.alloc(16 * pngs.length);
  let off = 6 + dir.length;
  pngs.forEach((p, i) => {
    const [w, h] = pngSize(p);
    if (w !== h || w > 256) throw new Error('要方形、不超过 256：' + w + 'x' + h);
    const o = i * 16;
    dir.writeUInt8(w === 256 ? 0 : w, o); dir.writeUInt8(h === 256 ? 0 : h, o + 1);
    dir.writeUInt8(0, o + 2); dir.writeUInt8(0, o + 3);
    dir.writeUInt16LE(1, o + 4); dir.writeUInt16LE(32, o + 6);
    dir.writeUInt32LE(p.length, o + 8); dir.writeUInt32LE(off, o + 12);
    off += p.length;
  });
  return Buffer.concat([head, dir, ...pngs]);
}

if (require.main === module) {
  const [out, ...ins] = process.argv.slice(2);
  if (!out || !ins.length) { console.error('用法：node tools/make-ico.js 输出.ico a.png b.png …'); process.exit(2); }
  const pngs = ins.map((f) => fs.readFileSync(f)).sort((a, b) => pngSize(a)[0] - pngSize(b)[0]);
  fs.writeFileSync(out, makeIco(pngs));
  console.log('写好', out, pngs.map((p) => pngSize(p)[0]).join('/'));
}
module.exports = { makeIco, pngSize };
