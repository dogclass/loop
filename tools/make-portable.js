#!/usr/bin/env node
'use strict';
// ============================================================================
// 发行版免安装压缩包：把 dist/product-stage（build-product.js 打包时的同一套文件）打成 zip
//
//   node tools/build-product.js   （先打安装包，stage 才是最新的）
//   node tools/make-portable.js   → dist/VPS控制台-免安装版-<版本>.zip
//
// 解压后双击 vps-console.exe 就能用；本机数据同样在 %APPDATA%\VPSConsole，和安装版共用。
// 在线更新：只换程序文件的更新直接换解压目录里的 app；要换完整安装包时会装成安装版。
// 零依赖：自己写 zip（deflate + UTF-8 文件名），不调系统压缩工具。
// ============================================================================
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const ROOT = path.resolve(__dirname, '..');
const STAGE = path.join(ROOT, 'dist', 'product-stage');
if (!fs.existsSync(path.join(STAGE, 'vps-console.exe'))) { console.error('dist/product-stage 不完整：先 node tools/build-product.js'); process.exit(1); }
const VERSION = fs.readFileSync(path.join(STAGE, 'app', 'VERSION'), 'utf8').trim();
const TOP = `VPS控制台-${VERSION}`;
const OUT = path.join(ROOT, 'dist', `VPS控制台-免安装版-${VERSION}.zip`);
const feed = JSON.parse(fs.readFileSync(path.join(STAGE, 'app', 'update.json'), 'utf8')).feed;

const README = `VPS 控制台 ${VERSION}（免安装版）

一、怎么打开
  1. 先把整个压缩包「解压到」一个文件夹（比如桌面），不要在压缩软件里直接双击运行。
  2. 进解压出来的「${TOP}」文件夹，双击 vps-console.exe。
  3. 第一次运行如果弹出蓝色的「Windows 已保护你的电脑」：点「更多信息」→「仍要运行」。
     （程序没有买代码签名证书，Windows 不认识它；VirusTotal 70 家只有 1 家机器学习误报。）
  4. 浏览器会自动打开登录页。以后再打开就双击 vps-console.exe，可以右键 → 发送到 → 桌面快捷方式。

二、需要什么
  - Windows 10 / 11（64 位）。
  - 一台 Debian 或 Ubuntu 的 VPS：IP、用户名（root 或能 sudo 的用户）、密码。
  - 登录后按向导一步步点「下一步」，程序会自动在 VPS 上装好远程桌面、网页终端和工作台。

三、出了问题
  - 截图出错的地方，再把这个日志文件发过来：
      %APPDATA%\\VPSConsole\\state\\app.log
    （在资源管理器地址栏粘贴 %APPDATA%\\VPSConsole\\state 回车就能看到）
  - 关掉程序：关掉浏览器里的控制台窗口即可。

四、其它
  - 服务器列表和登录密钥存在 %APPDATA%\\VPSConsole，删掉这个解压文件夹不会丢。
  - 有新版本时页面左下角会提示，点一下自动更新${feed ? '' : '（这个包没配更新源，不会提示）'}。
  - 「加固」那一步如果选了关掉密码登录，一定先按提示备份密钥，否则换电脑就登不上服务器。
`;

// ---------------------------------------------------------------- zip 写入
const files = [];
(function walk(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p); else files.push([TOP + '/' + path.relative(STAGE, p).replace(/\\/g, '/'), fs.readFileSync(p), fs.statSync(p).mtime]);
  }
})(STAGE);
files.push([TOP + '/使用说明.txt', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(README.replace(/\r?\n/g, '\r\n'))]), new Date()]);

const dosTime = (d) => ((d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1)) & 0xffff;
const dosDate = (d) => (((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()) & 0xffff;
const parts = [], central = [];
let off = 0;
for (const [name, data, mtime] of files) {
  const nb = Buffer.from(name, 'utf8');
  const crc = zlib.crc32(data);
  const comp = zlib.deflateRawSync(data, { level: 9 });
  const store = comp.length >= data.length;
  const body = store ? data : comp;
  if (off > 0xfffffff0 || body.length > 0xfffffff0) { console.error('太大了，要 zip64'); process.exit(1); }
  const lh = Buffer.alloc(30);
  lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6); // bit 11：文件名 UTF-8
  lh.writeUInt16LE(store ? 0 : 8, 8); lh.writeUInt16LE(dosTime(mtime), 10); lh.writeUInt16LE(dosDate(mtime), 12);
  lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(body.length, 18); lh.writeUInt32LE(data.length, 22);
  lh.writeUInt16LE(nb.length, 26); lh.writeUInt16LE(0, 28);
  const ch = Buffer.alloc(46);
  ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8);
  ch.writeUInt16LE(store ? 0 : 8, 10); ch.writeUInt16LE(dosTime(mtime), 12); ch.writeUInt16LE(dosDate(mtime), 14);
  ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(body.length, 20); ch.writeUInt32LE(data.length, 24);
  ch.writeUInt16LE(nb.length, 28); ch.writeUInt32LE(off, 42);
  parts.push(lh, nb, body);
  central.push(ch, nb);
  off += 30 + nb.length + body.length;
}
const cd = Buffer.concat(central);
const end = Buffer.alloc(22);
end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
fs.writeFileSync(OUT, Buffer.concat([...parts, cd, end]));
console.log(`完成：${OUT}`);
console.log(`  ${files.length} 个文件，${(fs.statSync(OUT).size / 1048576).toFixed(1)} MB，更新源 ${feed || '（没配）'}`);
