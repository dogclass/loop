'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { openNoFollow } = require('./platform/index.js');
const { verifySignature, pluginText: signedText } = require('./release-manifest.js');

const MANIFEST_MAX = 64 * 1024, PACKAGE_MAX = 32 * 1024 * 1024;
const MAIL = 'loop.mail-signal';
const IMAP = '{imapHost}:993';
const ID = /^[a-z0-9][a-z0-9_-]*(?:\.[a-z0-9][a-z0-9_-]*)*$/;
const VERSION = /^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/;
const reserved = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const validId = id => typeof id === 'string' && id.length <= 80 && ID.test(id) && !reserved.test(id);
const version = v => typeof v === 'string' && VERSION.test(v);
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
function compareVersions(a, b) {
  const x = a.split('.').map(Number), y = b.split('.').map(Number);
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}

function filePath(p) {
  if (typeof p !== 'string' || p.length > 220 || p.toLowerCase() === 'plugin.json' ||
      !p.split('/').every(s => /^[\w-][\w.-]*$/.test(s) && !s.endsWith('.') && !reserved.test(s)))
    throw Error('插件文件路径无效');
  return p;
}
function authority(value) {
  if (typeof value !== 'string' || value.length > 259) return false;
  const m = /^(?:\[([\da-f:._]+)\]|([a-z0-9.-]+)):([1-9]\d{0,4})$/i.exec(value);
  if (!m || Number(m[3]) > 65535) return false;
  return m[1] ? net.isIPv6(m[1]) : m[2].length <= 253 &&
    m[2].split('.').every(s => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(s));
}

// 唯一可配置的网络权限。发行签名绑定插件、槽位和端口，窗口签名绑定实际主机。
// 不做通用模板展开，不接受 URL、账号、端口或通配符。
function mailAuthority(host) {
  if (typeof host !== 'string' || !authority(host + ':993')) throw Error('请只填写 IMAP 主机名，不带端口');
  return host + ':993';
}

function verifyPluginManifest(m, pubkey) {
  if (!m || m.kind !== 'plugin' || m.v !== 1) throw Error('插件清单类型或格式不对');
  if (!m.sig) throw Error('插件清单未签名');
  if (!verifySignature('plugin', m, pubkey)) throw Error('插件清单验签失败');
  if (!validId(m.id) || !version(m.version) || !version(m.minApp) ||
      typeof m.name !== 'string' || !m.name.trim() || m.name.length > 100 || /[\u0000-\u001f]/.test(m.name) ||
      !['verifier', 'signal'].includes(m.type) || !['builtin', 'sandbox'].includes(m.runtime) ||
      !Array.isArray(m.platforms) || !m.platforms.length || !m.platforms.every(p => typeof p === 'string' && /^[a-z0-9]+$/.test(p)))
    throw Error('插件清单格式不对');
  const p = m.permissions;
  if (!p || !Object.keys(p).every(k => ['net', 'fs', 'secrets'].includes(k)) ||
      !Array.isArray(p.net) || !p.net.every(s => authority(s) || m.id === MAIL && s === IMAP) || !['none', 'workdir-read'].includes(p.fs) ||
      !Array.isArray(p.secrets) || !p.secrets.every(s => typeof s === 'string' && /^[A-Za-z][\w-]{0,79}$/.test(s)))
    throw Error('插件权限格式不对');
  if (m.type === 'verifier' && p.net.length) throw Error('验证器不许联网');
  if (m.type === 'signal' && p.fs !== 'none') throw Error('信号插件不许读项目目录');
  if (m.id === MAIL && (m.type !== 'signal' || m.runtime !== 'sandbox' || p.net.length !== 1 || p.net[0] !== IMAP ||
      p.secrets.length !== 1 || p.secrets[0] !== 'imapPassword')) throw Error('邮件插件类型、运行方式或权限不对');
  if (!Array.isArray(m.files) || !m.files.length || m.files.length > 256) throw Error('插件文件清单无效');
  const seen = new Set();
  let total = 0;
  for (const f of m.files) {
    const name = filePath(f?.path).toLowerCase();
    if (seen.has(name) || typeof f.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(f.sha256) ||
        !Number.isSafeInteger(f.size) || f.size < 0 || (total += f.size) > PACKAGE_MAX) throw Error('插件文件清单无效');
    seen.add(name);
  }
  if (!m.files.some(f => f.path === m.entry && f.size) || !/\.c?js$/.test(m.entry)) throw Error('插件入口不在文件清单里或不是 JS');
  return m;
}

function checkTarget(m, { id, version: expected, runtime, platform = process.platform, appVersion }) {
  if (m.id !== id || (expected !== undefined && m.version !== expected)) throw Error('插件编号或版本与所在目录不符');
  if (m.runtime !== runtime) throw Error('插件运行方式与安装位置不符');
  if (!version(appVersion) || compareVersions(appVersion, m.minApp) < 0) throw Error('应用版本不够，需要 ' + m.minApp + ' 或更高版本');
  if (!m.platforms.includes(platform) || runtime === 'sandbox' && !['linux', 'win32'].includes(platform))
    throw Error('平台不符，该插件不支持 ' + platform);
}

// 仅接受普通文件，包含上级目录在内都不能是链接。后续执行只用从这个句柄验过的字节。
function readFile(dir, name, max) {
  let reason = name === 'plugin.json' ? '无法读取清单 plugin.json' : '文件缺失或不是独立普通文件（含链接）：' + name;
  try {
    let parent = dir;
    for (const part of ['.', ...name.split('/').slice(0, -1)]) {
      parent = path.join(parent, part);
      if (!fs.lstatSync(parent).isDirectory()) throw Error('目录无效');
    }
    const file = path.join(dir, name);
    if (!fs.lstatSync(file).isFile()) throw Error('文件无效');
    const fd = openNoFollow(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0));
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.nlink !== 1) throw Error('文件无效');
      if (st.size > max) {
        reason = name === 'plugin.json' ? '插件清单太大' : '文件大小超过限制或哈希不符：' + name;
        throw Error('文件太大');
      }
      const bytes = Buffer.alloc(st.size);
      let offset = 0;
      while (offset < bytes.length) {
        const n = fs.readSync(fd, bytes, offset, bytes.length - offset);
        if (!n) throw Error('文件不完整');
        offset += n;
      }
      if (fs.fstatSync(fd).size !== bytes.length) throw Error('文件大小有变');
      return bytes;
    } finally { fs.closeSync(fd); }
  } catch { throw Error(reason); }
}
function readManifest(dir) {
  const bytes = readFile(dir, 'plugin.json', MANIFEST_MAX);
  try { return JSON.parse(bytes.toString('utf8')); }
  catch { throw Error('插件清单不是有效的 JSON'); }
}
function verifiedFiles(dir, m) {
  const result = new Map();
  for (const f of m.files) {
    const bytes = readFile(dir, filePath(f.path), f.size);
    if (bytes.length !== f.size || sha256(bytes) !== f.sha256) throw Error('文件哈希不符：' + f.path);
    result.set(f.path, bytes);
  }
  return result;
}

module.exports = { MAIL, mailAuthority, validId, version, compareVersions, signedText, verifyPluginManifest, checkTarget, readManifest,
  verifiedFiles, readFile, filePath, sha256, MANIFEST_MAX, PACKAGE_MAX };
