'use strict';
// ============================================================================
// 三个版本共用一套代码，启动参数决定是哪个，数据完全分开：
//
//   个人版（默认，自己在用的这个）：配置在仓库根 config.json、状态在 .state/、窗口端口 3900、
//     本机隧道端口 17690 起。没有登录页和搭建向导，行为和以前一样。
//
//   发行版（--product 或 VPSC_EDITION=product；安装包的启动器会带上）：
//     配置、密钥、状态都在 %APPDATA%\VPSConsole，窗口端口 3910、本机隧道端口 27690 起，
//     两个版本可以同时开、互不影响。启动先进登录页（服务器 IP + 用户名 + 密码），
//     没部署过的服务器走分步搭建向导。
//   回环（--loop）：控制面固定在本机，使用独立数据目录，直接进看板。
// ============================================================================
const path = require('path');
const os = require('os');
const fs = require('fs');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const loop = process.argv.includes('--loop') || process.env.VPSC_EDITION === 'loop';
const product = !loop && (process.argv.includes('--product') || process.env.VPSC_EDITION === 'product');
const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
const DATA_DIR = loop ? (process.env.VPSC_DATA || path.join(appData, require('../remote/features.js').loopBrand.data)) : product ? (process.env.VPSC_DATA || path.join(appData, 'VPSConsole')) : ROOT;

// 服务端版本号：remote/ 下所有文件内容的哈希。本机据此判断 VPS 上的服务端要不要重新部署，
// 不用手动维护版本号
function remoteBuild() {
  const h = crypto.createHash('sha1');
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else { h.update(path.relative(ROOT, p).replace(/\\/g, '/')); h.update(fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n')); }
    }
  };
  walk(path.join(ROOT, 'remote'));
  return h.digest('hex').slice(0, 12);
}
let build;
let appVersion = 'dev';
try { appVersion = fs.readFileSync(path.join(ROOT, 'VERSION'), 'utf8').trim(); } catch { /* 开发目录没有 */ }
// 发行版在线更新：发行时间、更新源随包提供，公钥单独固化在程序目录里
let update = { feed: '', pubkey: '' };
try { update = { ...update, ...JSON.parse(fs.readFileSync(path.join(ROOT, 'update.json'), 'utf8')) }; } catch { /* 没配 */ }
if (process.env.VPSC_UPDATE_FEED) update.feed = process.env.VPSC_UPDATE_FEED;
if ((product || loop) && update.feed) {
  // 发行版、回环版只认随程序交付的根，update.json 和启动环境都不能另选验签人。
  try { update.pubkey = require('./release-root.js'); }
  catch (e) {
    update.pubkey = '';
    console.error('在线更新已停用：缺少随包交付的验签公钥', e.message);
  }
}
if (!product && !loop && process.env.VPSC_UPDATE_PUBKEY) update.pubkey = process.env.VPSC_UPDATE_PUBKEY; // guard:ok 仅限个人开发环境

module.exports = {
  loop, EDITION: loop ? 'loop' : product ? 'product' : 'personal',
  product,
  ROOT,
  DATA_DIR,
  CONTROL_DIR: process.env.VPSC_CONF_DIR || path.join(DATA_DIR, ...(product || loop ? [] : ['.state']), 'control'),
  CONFIG_FILE: path.join(DATA_DIR, 'config.json'),
  STATE_DIR: path.join(DATA_DIR, product || loop ? 'state' : '.state'),
  KEY_FILE: path.join(DATA_DIR, 'keys', 'id_ed25519'),
  APP_VERSION: appVersion,
  UPDATE: update,
  get REMOTE_BUILD() { return build ??= remoteBuild(); },
  // 覆盖 server.js 里的默认值（只影响发行版）
  DEFAULTS: loop ? { control: 'local', uiPort: 3920, local: { agent: 37690 } } : product ? {
    user: '', uiPort: 3910,
    identityFile: path.join(DATA_DIR, 'keys', 'id_ed25519'),
    local: { agent: 27690, ttyd: 27681, novnc: 26080, bulk: 27691, workbench: 23001, stream: 26081, syncFwd: 27696, syncGui: 27697, syncListen: 27698 },
    sync: { on: false }, // 文件同步进发行版之前默认关（见 vps-sync-plan 第 5 步）
    chatSync: { dir: '~/Documents/VPS控制台对话归档', on: true },
  } : {},
};
