#!/usr/bin/env node
'use strict';
// 把手机壳（product/mobile/shell/m.*，网页版由云端部署时拷过去）装进 App：生成 product/mobile/dist/（不进仓库，构建时现生成）。
//   dist/index.html + app-boot.js + boot.js  启动页：跟着安装包走，在线更新换不掉它（web/boot.js 说明怎么挑界面）
//   dist/shell/                               随包的界面：手机壳 + App 专用的 app.js / app.css + manifest.json。
//                                             在线更新发的也是这一包（tools/publish-mobile.js shell），格式一样
// 手机壳只有一份，网页版和 App 共用；界面这包只做 App 需要的几处差异，找不到要改的位置就失败：
//   1. 网页推送脚本 m-push.js 换成 app.js（安卓网页视图没有网页推送；app.js 管扫码，并收走提醒用的令牌入口）
//   2. 配对页加一个「扫一扫」按钮（手机自带相机扫码会打开浏览器，不会回到 App）和扫码层
// 云端地址写死在 app-boot.js（App 的页面在 tauri.localhost 上，不能用「当前站点」）。从哪来（前面的优先）：
//   --base → 环境变量 VPSC_CLOUD_BASE（和电脑端回环换云端用的是同一个）→ 官方地址（remote/features.js 的 OFFICIAL_BASE，全仓库只此一处；remote/cloud-account.js 转出）
// App 的 CSP（src-tauri/tauri.conf.json）里放行的云端也要跟着换：命令行跑时另写 product/mobile/tauri.build.json
// （不进仓库：这次的版本号 + 换好云端的 CSP），构建 App 时 cargo tauri … --config ../tauri.build.json 合进去。
//   node product/mobile/build-web.js [--base https://loop.dogclass.cn]
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..', '..');
const SRC = path.join(__dirname, 'shell');
const OUT = path.join(__dirname, 'dist');
const TAURI_OUT = path.join(__dirname, 'tauri.build.json');
const { OFFICIAL_BASE } = require('../../remote/cloud-account.js');
const FILES = ['m.css', 'm-channel.js', 'm-media.js', 'm-loader.js', 'm.js'];
const APP_FILES = ['app.js', 'app.css'];
// 这包界面最低要哪一版安装包。界面用到新的原生能力（新的 Rust 命令、新插件、新权限）时改成那一版：
// 老安装包就收不到它用不了的界面，只会提示去下新安装包。
const MIN_APP = '1.2.20';
const VERSION = () => fs.readFileSync(path.join(ROOT, 'VERSION'), 'utf8').trim();
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
// 启动页只有两个脚本，界面由 boot.js 装（CSP 不许内联脚本）
const BOOT_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="referrer" content="no-referrer">
<title>回环</title>
<script src="/app-boot.js"></script>
<script src="/boot.js" defer></script>
</head>
<body></body>
</html>
`;

// 默认云端地址：环境变量 VPSC_CLOUD_BASE → 官方地址。和电脑端不同：格式不对不悄悄退回官方，交给 build() 报错（打包时宁可停下）
function defaultBase({ env = process.env } = {}) {
  const raw = String(env.VPSC_CLOUD_BASE || '').trim();
  return raw || OFFICIAL_BASE;
}

// tauri.conf.json 的 CSP 里，connect-src 那一项「https://<云端>/v1/relay/」换成这次的云端，别的原样
function appCsp(csp, origin) {
  const m = /connect-src [^;]*/.exec(csp || '');
  const parts = m ? m[0].split(' ') : [];
  const i = parts.findIndex((p) => /^https:\/\/[^/\s]+\/v1\/relay\/$/.test(p));
  if (i < 0) throw Error('src-tauri/tauri.conf.json 的 CSP 里 connect-src 找不到「https://<云端>/v1/relay/」这一项，没法换成 ' + origin);
  parts[i] = origin + '/v1/relay/';
  return csp.replace(m[0], () => parts.join(' '));
}

function build({ base = defaultBase(), out = OUT, version = VERSION(), tauriOut = null } = {}) {
  if (!/^\d+(\.\d+){2,3}$/.test(version)) throw Error('版本号要是 1.2.3 或 1.2.3.4：' + version);
  let u;
  try { u = new URL(base); } catch { throw Error('云端地址要是 https 站点根地址：' + base); }
  if (u.protocol !== 'https:' || u.pathname !== '/' || u.search || u.hash || u.username || u.password) throw Error('云端地址要是 https 站点根地址：' + base);
  const csp = appCsp(JSON.parse(fs.readFileSync(path.join(__dirname, 'src-tauri', 'tauri.conf.json'), 'utf8')).app.security.csp, u.origin);
  const tauriConf = { version, app: { security: { csp } } };
  let html = fs.readFileSync(path.join(SRC, 'm.html'), 'utf8');
  const edits = [
    ['网页推送换成 App 脚本', '<script src="/m-push.js" defer></script>', '<script src="/app.js" defer></script>'],
    ['App 样式', '<link rel="stylesheet" href="/m.css">', '<link rel="stylesheet" href="/m.css">\n<link rel="stylesheet" href="/app.css">'],
    ['配对页的扫一扫', '<p class="hint">改动经回环云端转发', '<div class="actions"><button type="button" id="b-scan">扫一扫</button>' +
      '<button type="button" class="ghost" id="b-cam-settings" hidden>去设置里允许相机</button></div>\n    <p class="hint">改动经回环云端转发'],
    // 扫码时网页变透明、相机在后面，只留这一层（app.css）
    ['备案页脚换成扫码层', '<!--ICP-->', '<div id="scan-ui" hidden><div class="scan-frame"></div><p>对准电脑上的配对二维码</p>' +
      '<button type="button" id="b-scan-cancel">取消</button></div>'],
  ];
  for (const [what, from, to] of edits) {
    if (html.split(from).length !== 2) throw Error('product/mobile/shell/m.html：找不到要改的位置（' + what + '），手机壳可能改过了');
    html = html.replace(from, () => to);
  }
  const shell = new Map([['index.html', Buffer.from(html)]]);
  for (const f of FILES) shell.set(f, fs.readFileSync(path.join(SRC, f)));
  for (const f of APP_FILES) shell.set(f, fs.readFileSync(path.join(__dirname, 'web', f)));
  const manifest = { kind: 'loop-mobile-shell', version, minApp: MIN_APP,
    files: [...shell].map(([p, b]) => ({ path: p, sha256: sha256(b), size: b.length })) };

  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(path.join(out, 'shell'), { recursive: true });
  fs.writeFileSync(path.join(out, 'index.html'), BOOT_HTML);
  fs.copyFileSync(path.join(__dirname, 'web', 'boot.js'), path.join(out, 'boot.js'));
  fs.writeFileSync(path.join(out, 'app-boot.js'), `'use strict';\n// 构建时由 build-web.js 生成。\n` +
    `globalThis.LoopPhoneBase = ${JSON.stringify(u.origin + '/')};\nglobalThis.LoopAppVersion = ${JSON.stringify(version)};\n`);
  for (const [p, b] of shell) fs.writeFileSync(path.join(out, 'shell', p), b);
  fs.writeFileSync(path.join(out, 'shell', 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  if (tauriOut) fs.writeFileSync(tauriOut, JSON.stringify(tauriConf, null, 2) + '\n');
  return { out, base: u.origin, manifest, shell, tauriConf };
}

module.exports = { build, defaultBase, appCsp, FILES, APP_FILES, MIN_APP, OFFICIAL_BASE };

if (require.main === module) {
  const i = process.argv.indexOf('--base');
  if (i > 0 && !process.argv[i + 1]) { console.error('--base 后面要跟云端地址'); process.exit(2); }
  const r = build({ ...(i > 0 ? { base: process.argv[i + 1] } : {}), tauriOut: TAURI_OUT });
  console.log('手机壳已装进', path.relative(ROOT, r.out), '（云端 ' + r.base + '，界面 ' + r.manifest.version + '）');
  console.log('App 配置补丁', path.relative(ROOT, TAURI_OUT), '（构建时 cargo tauri … --config ../tauri.build.json）');
}
