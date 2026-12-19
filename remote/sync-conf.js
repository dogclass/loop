'use strict';
// ============================================================================
// 文件同步（Syncthing）配置锁定：VPS（remote/sync.js）和本机（local/sync.js）共用，没有副作用。
//
// Syncthing 默认会：听 0.0.0.0、上公网发现服务器、用中继、开 NAT 打洞、自动升级、问要不要上报统计。
// 这里全部关掉，只留 127.0.0.1：两边的连接只走我们自己的 SSH 转发。
// 必须在 Syncthing 启动之前改 config.xml——它一启动就按配置开端口。
// ============================================================================

const path = require('path');
const VERSION = 'v2.1.7';
// 官方 sha256sum.txt.asc 里的值（install.sh 下载时核对）；EXE 是 Windows 压缩包里 syncthing.exe 本身（本机取到后核对）
const SHA = {
  linuxAmd64: '2edc416e7ed136b7c858ed5f3f02a3b8316589605e54c380228ceea7acbf0142',
  linuxArm64: '48e456690cd2b97e7d26b02b5ac35f62a3b36172267b144cfeaf02c993ab955c',
  windowsZip: '3ce7da770f546a8d02b65b2e7ee31f2a3b8b7c3f990ede045590cca4172ecfe1',
  windowsExe: 'cd9aea20afda2b9bdba5aff2e6ac964ed5c2e741ed4ceb48ad9e1be096ca7891',
};

const escXml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// 在 <parent>…</parent> 块里把 <tag …>…</tag> 的值换成 value；没有就插到块尾。attrs 给了就整段替换属性。
function setIn(xml, parent, tag, value, attrs) {
  const open = xml.search(new RegExp(`<${parent}[\\s>]`));
  const close = xml.indexOf(`</${parent}>`, open);
  if (open < 0 || close < 0) throw new Error(`config.xml 里没有 <${parent}>`);
  let block = xml.slice(open, close);
  const re = new RegExp(`<${tag}(\\s[^>]*)?>[^<]*</${tag}>|<${tag}(\\s[^>]*)?/>`);
  const el = (a) => `<${tag}${a ? ' ' + a : ''}>${escXml(value)}</${tag}>`;
  if (re.test(block)) block = block.replace(re, (m, a1, a2) => el(attrs !== undefined ? attrs : (a1 || a2 || '').trim()));
  else block += `    ${el(attrs)}\n    `;
  return xml.slice(0, open) + block + xml.slice(close);
}
// 一个标签可能出现多次（listenAddress）：全部删掉只留一个
function setOnly(xml, parent, tag, value) {
  const open = xml.search(new RegExp(`<${parent}[\\s>]`));
  const close = xml.indexOf(`</${parent}>`, open);
  let block = xml.slice(open, close);
  const all = new RegExp(`\\s*<${tag}>[^<]*</${tag}>`, 'g');
  block = block.replace(all, '');
  block = block.replace(/(<options[^>]*>)/, `$1\n        <${tag}>${escXml(value)}</${tag}>`);
  return xml.slice(0, open) + block + xml.slice(close);
}

// gui / listen：端口；apikey：管理接口口令；minFreeGB：剩余空间低于这个就暂停接收（VPS 用，本机不设）
function lockConfig(xml, { gui, listen, apikey, minFreeGB }) {
  let x = xml;
  // 管理界面：只听 127.0.0.1、不走 TLS（只在本机 / 经 agent 代理访问），口令走 apikey
  x = x.replace(/<gui\s[^>]*>/, (m) => (/\stls="/.test(m) ? m.replace(/\stls="[^"]*"/, ' tls="false"') : m.replace(/>$/, ' tls="false">')));
  x = setIn(x, 'gui', 'address', `127.0.0.1:${gui}`);
  x = setIn(x, 'gui', 'apikey', apikey);
  x = setOnly(x, 'options', 'listenAddress', `tcp://127.0.0.1:${listen}`);
  const off = {
    globalAnnounceEnabled: 'false', localAnnounceEnabled: 'false', relaysEnabled: 'false', natEnabled: 'false',
    startBrowser: 'false', urAccepted: '-1', autoUpgradeIntervalH: '0', crashReportingEnabled: 'false',
    announceLANAddresses: 'false', setLowPriority: 'true',
  };
  for (const [k, v] of Object.entries(off)) x = setIn(x, 'options', k, v);
  if (minFreeGB) x = setIn(x, 'options', 'minHomeDiskFree', String(minFreeGB), 'unit="GB"');
  return { xml: x, changed: x !== xml };
}

// 启动前的安全自查：锁定后的配置里不能再有对外的东西（给测试和启动前兜底用）
function checkLocked(xml, { gui, listen }) {
  const bad = [];
  const get = (tag) => (xml.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([^<]*)</${tag}>`)) || [])[1];
  const g = (xml.match(/<gui[\s>][\s\S]*?<\/gui>/) || [''])[0]; // 设备块里也有 <address>，只看 <gui> 里的
  if ((g.match(/<address>([^<]*)<\/address>/) || [])[1] !== `127.0.0.1:${gui}` || /\stls="true"/.test(g.slice(0, g.indexOf('>')))) bad.push('管理口');
  const ls = [...xml.matchAll(/<listenAddress>([^<]*)<\/listenAddress>/g)].map((m) => m[1]);
  if (ls.length !== 1 || ls[0] !== `tcp://127.0.0.1:${listen}`) bad.push('同步口');
  for (const k of ['globalAnnounceEnabled', 'localAnnounceEnabled', 'relaysEnabled', 'natEnabled']) if (get(k) !== 'false') bad.push(k);
  if (get('autoUpgradeIntervalH') !== '0') bad.push('自动升级');
  return bad;
}

const VER_DAYS = 30; // 回收站保留天数（两边一样）
const VPS_MIN_FREE_GB = 5;
const deviceId = /^[A-Z2-7]{7}(?:-[A-Z2-7]{7}){7}$/;

function remoteAbs(p, home) {
  let s = String(p || '').trim().replace(/\\/g, '/');
  if (s === '~' || s.startsWith('~/')) s = home + s.slice(1);
  s = path.posix.normalize(s).replace(/\/+$/, '');
  if (/[\0\r\n]/.test(s) || !s.startsWith(home + '/')) throw new Error('VPS 路径要在主目录（~）下面');
  const top = s.slice(home.length + 1).split('/')[0];
  if (top.startsWith('.') || ['vps-console', 'snap'].includes(top)) throw new Error('VPS 的 ~/' + top + ' 是程序自己用的，不能同步');
  return s;
}

function folderBody(id, label, p, type, x, side) {
  return {
    id, label, path: p, type, paused: true,
    devices: [{ deviceID: x.local }, { deviceID: x.remote }],
    rescanIntervalS: 3600, fsWatcherEnabled: true, fsWatcherDelayS: 2,
    order: 'smallestFirst', // 脚本、字幕这些小文件先到，不用排在几百 MB 的录屏后面

    ignorePerms: side === 'local', autoNormalize: true,
    minDiskFree: side === 'remote' ? { value: VPS_MIN_FREE_GB, unit: 'GB' } : { value: 1, unit: '%' },
    versioning: { type: 'trashcan', params: { cleanoutDays: String(VER_DAYS) }, cleanupIntervalS: 3600 },
  };
}

// 文件夹 ID 会插入 REST 路径和查询参数，两端都只接受单一 ID。
function checkFolderId(id) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,63}$/.test(id) ||
      id.includes('..') || Object.hasOwn(Object.prototype, id)) throw Error('同步文件夹 ID 无效');
}
function checkIgnores(rules) {
  if (!Array.isArray(rules) || rules.some(r => typeof r !== 'string' || /[\r\n\0]|^\s*#include/i.test(r)))
    throw Error('忽略规则不能换行或引用其他文件');
}

module.exports = { VERSION, SHA, lockConfig, checkLocked, folderBody, remoteAbs, checkFolderId, checkIgnores, deviceId };
