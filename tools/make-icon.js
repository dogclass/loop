#!/usr/bin/env node
'use strict';
// 把 local/public/icon.svg 转成 Windows 图标 product/app.ico（16～256 多尺寸，PNG 压缩）
// 零依赖：用本机 Edge 无头模式在 canvas 上画 SVG，取出各尺寸 PNG，再按 ICO 格式拼起来。
//   node tools/make-icon.js            生成 app.ico
//   node tools/make-icon.js --mobile   只生成手机 App 用的 product/mobile/icon.png（1024，app.ico 不动）
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SVG = fs.readFileSync(path.join(ROOT, 'local', 'public', 'icon.svg'), 'utf8');
const SIZES = [16, 20, 24, 32, 40, 48, 64, 128, 256];
const OUT = path.join(ROOT, 'product', 'app.ico');
const MOBILE = process.argv.includes('--mobile');
const MOBILE_SIZE = 1024, MOBILE_OUT = path.join(ROOT, 'product', 'mobile', 'icon.png');

const edge = [
  path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft\\Edge\\Application\\msedge.exe'),
  path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Microsoft\\Edge\\Application\\msedge.exe'),
].find((p) => fs.existsSync(p));
if (!edge) { console.error('没找到 Edge'); process.exit(1); }

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-icon-'));
const html = path.join(tmp, 'icon.html');
fs.writeFileSync(html, `<!doctype html><meta charset="utf-8"><body><script>
const svg = ${JSON.stringify(SVG)};
const img = new Image();
img.onload = () => {
  const out = {};
  for (const s of ${JSON.stringify(MOBILE ? [MOBILE_SIZE] : SIZES)}) {
    const c = document.createElement('canvas'); c.width = c.height = s;
    const g = c.getContext('2d'); g.imageSmoothingQuality = 'high'; g.drawImage(img, 0, 0, s, s);
    out[s] = c.toDataURL('image/png').split(',')[1];
  }
  const pre = document.createElement('pre'); pre.id = 'out'; pre.textContent = 'ICONDATA' + JSON.stringify(out) + 'ICONEND';
  document.body.appendChild(pre);
};
img.src = 'data:image/svg+xml;base64,' + btoa(svg);
</script>`);
const dom = execFileSync(edge, ['--headless=new', '--disable-gpu', `--user-data-dir=${path.join(tmp, 'p')}`, '--virtual-time-budget=3000', '--dump-dom', 'file:///' + html.replace(/\\/g, '/')], { encoding: 'utf8', maxBuffer: 64e6 });
const m = /ICONDATA({.*?})ICONEND/s.exec(dom); // 只认输出（脚本源码里也有这两个词）
if (!m) { console.error('Edge 没画出来'); process.exit(1); }
const pngs = JSON.parse(m[1]);
if (MOBILE) {
  fs.mkdirSync(path.dirname(MOBILE_OUT), { recursive: true });
  fs.writeFileSync(MOBILE_OUT, Buffer.from(pngs[MOBILE_SIZE], 'base64'));
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('已生成', MOBILE_OUT, fs.statSync(MOBILE_OUT).size, '字节');
  process.exit(0);
}

// ICO：6 字节头 + 每张 16 字节目录 + PNG 数据
const imgs = SIZES.map((s) => ({ s, buf: Buffer.from(pngs[s], 'base64') }));
const head = Buffer.alloc(6); head.writeUInt16LE(0, 0); head.writeUInt16LE(1, 2); head.writeUInt16LE(imgs.length, 4);
let off = 6 + 16 * imgs.length;
const dir = imgs.map(({ s, buf }) => {
  const d = Buffer.alloc(16);
  d.writeUInt8(s >= 256 ? 0 : s, 0); d.writeUInt8(s >= 256 ? 0 : s, 1);
  d.writeUInt8(0, 2); d.writeUInt8(0, 3); d.writeUInt16LE(1, 4); d.writeUInt16LE(32, 6);
  d.writeUInt32LE(buf.length, 8); d.writeUInt32LE(off, 12); off += buf.length;
  return d;
});
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, Buffer.concat([head, ...dir, ...imgs.map((x) => x.buf)]));
fs.rmSync(tmp, { recursive: true, force: true });
console.log('已生成', OUT, fs.statSync(OUT).size, '字节，尺寸', SIZES.join('/'));
