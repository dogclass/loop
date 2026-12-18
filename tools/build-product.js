#!/usr/bin/env node
'use strict';
// ============================================================================
// 打发行版安装包（带登录页 + 搭建向导的那个版本；个人版不受影响）
//
//   node tools/build-product.js
//
// 产物：dist/VPS控制台-安装包-<版本>.exe，版本号在仓库根 VERSION。
// 需要：Rust（编启动器）、NSIS（默认用 Tauri 自带的 %LOCALAPPDATA%\tauri\NSIS，或设 MAKENSIS）。
// 内置的 Node 默认就是运行本脚本的这个 node.exe（或设 NODE_EXE 指定）。
// ============================================================================
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const VERSION = process.env.VPSC_VERSION || fs.readFileSync(path.join(ROOT, 'VERSION'), 'utf8').trim(); // VPSC_VERSION 只给测试更新用
if (!/^\d+\.\d+\.\d+$/.test(VERSION)) { console.error('VERSION 要写成 1.2.3'); process.exit(1); }
const DIST = path.join(ROOT, 'dist');
const { enabled, excluded, loopBrand } = require('../remote/features.js');
const pos = process.argv.indexOf('--edition');
const edition = pos === -1 ? 'product' : process.argv[pos + 1];
if (!['product','loop'].includes(edition)) throw Error('构建版本只能是 product 或 loop');
const loop = edition === 'loop', stageOnly = process.argv.includes('--stage-only');
const title = loop ? loopBrand.title : 'VPS控制台';
const STAGE = path.join(DIST, edition + '-stage');
const OUT = path.join(DIST, `${title}-安装包-${VERSION}.exe`);
// 整个目录上传到更新源（latest.json + 安装包 + 程序包）；回环版单独一个目录、单独的更新源
const UPD = path.join(DIST, loop ? 'update-loop' : 'update');

// ---------------------------------------------------------------- 在线更新：签名密钥和更新源
// 私钥放在仓库外（默认 ~/.vpsc-release/update_ed25519.pem），丢了以后发的更新老用户就验不过，务必备份。
// 公钥 product/update-pubkey.pem 进 git，打包时写进安装包。
const SIGN_KEY = process.env.VPSC_SIGN_KEY || path.join(require('os').homedir(), '.vpsc-release', 'update_ed25519.pem');
const PUB_FILE = path.join(ROOT, 'product', 'update-pubkey.pem');
let signKey, pubkey;
// 只暂存时默认无需私钥；显式提供了现有发行私钥，可单独验收签过名的内置插件。
if (!stageOnly || process.env.VPSC_SIGN_KEY && fs.existsSync(SIGN_KEY)) {
  if (!stageOnly && !fs.existsSync(SIGN_KEY)) {
    if (fs.existsSync(PUB_FILE)) { console.error(`找不到更新签名私钥 ${SIGN_KEY}（product/update-pubkey.pem 已存在，重新生成会让老用户收不到更新）。从备份恢复它，或设 VPSC_SIGN_KEY。`); process.exit(1); }
    const kp = crypto.generateKeyPairSync('ed25519');
    fs.mkdirSync(path.dirname(SIGN_KEY), { recursive: true });
    fs.writeFileSync(SIGN_KEY, kp.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    fs.writeFileSync(PUB_FILE, kp.publicKey.export({ type: 'spki', format: 'pem' }));
    console.log(`!! 新生成了更新签名私钥：${SIGN_KEY}\n!! 请马上备份它（丢了以后发布的更新老用户装不上）`);
  }
  signKey = crypto.createPrivateKey(fs.readFileSync(SIGN_KEY));
  pubkey = fs.readFileSync(PUB_FILE, 'utf8');
  if (crypto.createPublicKey(signKey).export({ type: 'spki', format: 'pem' }).trim() !== pubkey.trim()) { console.error('签名私钥和 product/update-pubkey.pem 不是一对'); process.exit(1); }
}
let feed = process.env.VPSC_UPDATE_FEED;
if (feed == null) { try { const u = JSON.parse(fs.readFileSync(path.join(ROOT, 'product', 'update.json'), 'utf8')); feed = (loop ? u.loopFeed : u.feed) || ''; } catch { feed = ''; } }
const { signedText, releaseText, packApp } = require(path.join(ROOT, 'local', 'update.js'));

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { stdio: 'inherit', ...opts });
  if (r.status !== 0) { console.error(`\n失败：${path.basename(cmd)} 退出码 ${r.status}${r.error ? ' ' + r.error.message : ''}`); process.exit(1); }
}
// 自己写的递归拷贝（fs.cpSync 在中文目录上会无声崩溃）
function copyDir(src, dst, skip = () => false) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    if (skip(path.relative(ROOT, path.join(src, e.name)).split(path.sep).join('/'))) continue;
    const s = path.join(src, e.name), d = path.join(dst, e.name);
    if (e.isDirectory()) copyDir(s, d, skip); else fs.copyFileSync(s, d);
  }
}

console.log(`== ${loop ? title : '发行版'} ${VERSION}`);
fs.rmSync(STAGE, { recursive: true, force: true });
fs.mkdirSync(STAGE, { recursive: true });

console.log('== 程序文件');
const omit = new Set(excluded(enabled(edition)));
if (signKey) omit.add('remote/plugins'); // 仅放入下方实际签过的文件
// 安装包不带测试夹具；发行版保持原清单。
if (loop) omit.add('remote/test');
for (const folder of ['local','remote'])
  copyDir(path.join(ROOT, folder), path.join(STAGE, 'app', folder), file => omit.has(file));
fs.writeFileSync(path.join(STAGE, 'app', 'VERSION'), VERSION + '\n');
if (signKey) {
  require('./publish-plugin.js').stageBuiltins(path.join(STAGE, 'app', 'remote'), VERSION, { signKey, pubkey });
  fs.writeFileSync(path.join(STAGE, 'app', 'local', 'release-root.js'), `'use strict';\nmodule.exports = ${JSON.stringify(pubkey)};\n`);
}
if (stageOnly) process.exit(0);
const issuedAt = Date.now();
{
  fs.writeFileSync(path.join(STAGE, 'app', 'update.json'), JSON.stringify({ feed, issuedAt }, null, 2));
  console.log('   更新源', feed || '（没配，装好的程序不会检查更新）');
}
// 回环版用自己的图标（12-16 定稿：黑色圆角方底 + 白色螺旋上升，tools/make-ico.js 从 out/icon-drafts/final 打包）；发行版照旧
const ICON = path.join(ROOT, 'product', loop ? 'loop.ico' : 'app.ico');
fs.copyFileSync(ICON, path.join(STAGE, 'app.ico'));

console.log('== 内置 Node');
const nodeExe = process.env.NODE_EXE || process.execPath;
fs.mkdirSync(path.join(STAGE, 'runtime'), { recursive: true });
fs.copyFileSync(nodeExe, path.join(STAGE, 'runtime', loop ? loopBrand.runtime : 'vpsc-node.exe'));
console.log('  ', nodeExe, process.version);

console.log('== 启动器（Rust）');
const LDIR = path.join(ROOT, 'product', 'launcher');
const toml = path.join(LDIR, 'Cargo.toml');
const t0 = fs.readFileSync(toml, 'utf8');
const t1 = t0.replace(/^version = ".*"$/m, `version = "${VERSION}"`);
if (t1 !== t0) fs.writeFileSync(toml, t1);
const buildEnv = { ...process.env, VPSC_BUILD_EDITION: edition, VPSC_BUILD_NAME: loop ? loopBrand.title : 'VPS 控制台',
  VPSC_BUILD_DATA: loop ? loopBrand.data : 'VPSConsole', VPSC_BUILD_RUNTIME: loop ? loopBrand.runtime : 'vpsc-node.exe', VPSC_BUILD_ICON: ICON };
const cargo = process.env.CARGO || 'cargo';
run(cargo, ['build', '--release', '--quiet'], { cwd: LDIR, env: buildEnv });
fs.copyFileSync(path.join(LDIR, 'target', 'release', 'vps-console.exe'), path.join(STAGE, 'vps-console.exe'));

console.log('== 程序窗口（Rust + WebView2）');
const WDIR = path.join(ROOT, 'product', 'window');
const wtoml = path.join(WDIR, 'Cargo.toml');
const w0 = fs.readFileSync(wtoml, 'utf8');
const w1 = w0.replace(/^version = ".*"$/m, `version = "${VERSION}"`);
if (w1 !== w0) fs.writeFileSync(wtoml, w1);
run(cargo, ['build', '--release', '--quiet', '--offline'], { cwd: WDIR, env: buildEnv });
// 发行版里叫 vpsc-ui.exe：安装包结束进程时按名字杀，不会误杀个人版的 vpsc-window.exe
fs.copyFileSync(path.join(WDIR, 'target', 'release', 'vpsc-window.exe'), path.join(STAGE, loop ? loopBrand.window : 'vpsc-ui.exe'));

// 运行环境指纹：内置 Node + 启动器源码 + 图标 + 安装脚本。和上一版一样时，老用户只下程序包（约 150 KB）；
// 变了才下完整安装包。启动器按源码算（exe 每次编出来字节都不同），Cargo.toml 去掉版本号那行。
const rid = crypto.createHash('sha256');
rid.update(fs.readFileSync(nodeExe));
for (const f of ['src/main.rs', 'build.rs']) rid.update(fs.readFileSync(path.join(LDIR, f)));
rid.update(fs.readFileSync(toml, 'utf8').replace(/^version = ".*"$/m, ''));
for (const f of ['src/main.rs', 'build.rs']) rid.update(fs.readFileSync(path.join(WDIR, f)));
// Cargo.lock 里有窗口程序自己的版本号（每版都变），去掉它，只看依赖
rid.update(fs.readFileSync(path.join(WDIR, 'Cargo.lock'), 'utf8').replace(/\r\n/g, '\n').replace(/(name = "vpsc-window"\n)version = ".*"/, '$1'));
rid.update(fs.readFileSync(wtoml, 'utf8').replace(/^version = ".*"$/m, ''));
rid.update(fs.readFileSync(ICON));
rid.update(fs.readFileSync(path.join(ROOT, 'product', 'installer.nsi')));
if (loop) rid.update('edition:loop'); // 启动器按版本编进不同名字；发行版指纹保持原样
const runtimeId = rid.digest('hex').slice(0, 16);
fs.writeFileSync(path.join(STAGE, 'app', 'runtime.id'), runtimeId + '\n');
console.log('   运行环境指纹', runtimeId);

// ---------------------------------------------------------------- 代码签名（可选）
// 有证书就签：启动器、安装包、卸载程序。没签名的 exe 第一次运行会被 SmartScreen 拦一下，杀毒也更容易误报。
//   VPSC_SIGN_PFX=证书.pfx + VPSC_SIGN_PASS=口令，或 VPSC_SIGN_THUMB=证书指纹（证书在「当前用户\个人」里，比如 U 盾证书）
//   VPSC_SIGN_TS=时间戳服务器（默认 DigiCert；填 none 不加时间戳，只用于测试）
let signCmd = '';
if (process.env.VPSC_SIGN_PFX || process.env.VPSC_SIGN_THUMB) {
  const kits = 'C:\\Program Files (x86)\\Windows Kits\\10\\bin';
  const signtool = process.env.SIGNTOOL || (fs.existsSync(kits) && fs.readdirSync(kits).filter((v) => fs.existsSync(path.join(kits, v, 'x64', 'signtool.exe'))).sort().map((v) => path.join(kits, v, 'x64', 'signtool.exe')).pop());
  if (!signtool) { console.error('要签名但没找到 signtool.exe（装 Windows SDK 或设 SIGNTOOL）'); process.exit(1); }
  const ts = process.env.VPSC_SIGN_TS || 'http://timestamp.digicert.com';
  // 口令不落盘：sign.cmd 只引用环境变量，makensis 和它都继承本进程的环境
  const who = process.env.VPSC_SIGN_PFX ? '/f "%VPSC_SIGN_PFX%" /p "%VPSC_SIGN_PASS%"' : '/sha1 %VPSC_SIGN_THUMB%';
  signCmd = path.join(DIST, 'sign.cmd');
  fs.writeFileSync(signCmd, `@echo off\r\n"${signtool}" sign /q /fd sha256 ${ts === 'none' ? '' : `/tr ${ts} /td sha256 `}${who} /d "VPS Console" %1\r\n`, 'utf8');
  console.log('== 签名启动器和程序窗口');
  for (const f of ['vps-console.exe', loop ? loopBrand.window : 'vpsc-ui.exe']) run('cmd.exe', ['/d', '/c', signCmd, path.join(STAGE, f)]);
}

console.log('== NSIS');
const makensis = [process.env.MAKENSIS, path.join(process.env.LOCALAPPDATA || '', 'tauri', 'NSIS', 'makensis.exe'),
  'C:\\Program Files (x86)\\NSIS\\makensis.exe'].find((p) => p && fs.existsSync(p));
if (!makensis) { console.error('没找到 makensis.exe（装 NSIS 或设 MAKENSIS）'); process.exit(1); }
try { fs.unlinkSync(OUT); } catch { /* 无 */ }
run(makensis, ['/V2', '/INPUTCHARSET', 'UTF8', ...(loop ? [`/DAPPNAME=${title}`, `/DAPPDIR=${title}`, `/DDATAFOLDER=${loopBrand.data}`,
  `/DNODEEXE=${loopBrand.runtime}`, `/DUIEXE=${loopBrand.window}`, '/DLOOP_EDITION'] : []) /* 不能叫 LOOP：NSIS 的 define 不分大小写，和 LogicLib 的 Loop 宏撞名 */, ...(signCmd ? [`/DSIGNCMD=${signCmd}`] : []), `/DVERSION=${VERSION}`, `/DSTAGE=${STAGE}`, `/DOUTFILE=${OUT}`, path.join(ROOT, 'product', 'installer.nsi')]);

const buf = fs.readFileSync(OUT);
const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
console.log(`\n完成：${OUT}`);
console.log(`  大小 ${(buf.length / 1048576).toFixed(1)} MB  sha256 ${sha256}`);

// 更新包：latest.json（签名）+ 完整安装包 + 程序包，整个 dist/update 目录传到更新源
fs.rmSync(UPD, { recursive: true, force: true });
fs.mkdirSync(UPD, { recursive: true });
const file = `${loop ? 'Loop' : 'VPSConsole'}-Setup-${VERSION}.exe`;
fs.copyFileSync(OUT, path.join(UPD, file));
const appFile = `${loop ? 'Loop' : 'VPSConsole'}-App-${VERSION}.pkg`;
const pkg = packApp(path.join(STAGE, 'app'), VERSION);
fs.writeFileSync(path.join(UPD, appFile), pkg);
let notes = '';
const notesFile = path.join(ROOT, 'product', 'notes', ...(loop ? ['loop'] : []), VERSION + '.txt');
try { notes = fs.readFileSync(notesFile, 'utf8').trim(); } catch { /* 没写 */ }
const m = {
  version: VERSION, file, sha256, size: buf.length, runtime: runtimeId,
  app: { file: appFile, sha256: crypto.createHash('sha256').update(pkg).digest('hex'), size: pkg.length },
  issuedAt, expiresAt: issuedAt + 90 * 86400e3, notes, date: new Date(issuedAt).toISOString().slice(0, 10),
  ...(loop && { edition: 'loop' }), // 回环清单把 edition 签进去（releaseText v3），发行版清单不带
};
m.sig = crypto.sign(null, Buffer.from(signedText(m)), signKey).toString('base64');
m.sigV2 = crypto.sign(null, Buffer.from(releaseText(m)), signKey).toString('base64');
fs.writeFileSync(path.join(UPD, 'latest.json'), JSON.stringify(m, null, 2));
console.log(`  更新包 ${UPD}（latest.json + ${file} + ${appFile} ${(pkg.length / 1024).toFixed(0)} KB）${notes ? '' : '  ⚠ 没写更新说明 ' + path.relative(ROOT, notesFile)}`);
console.log(`  运行环境指纹 ${runtimeId}：和上一版相同的老用户只下程序包`);
