'use strict';
// 仓库键：账本、根因库、工程记忆、产品归组共用的同一把钥匙（第 6 批）。
// 本机单 = 规范化后的工作目录；节点单 = node:<节点>/<项目>。
// 旧数据里打回规则事件用过 `<节点>:<项目>` 写法，normRepo 一并认。
const path = require('path');
const { remote } = require('./flow-nodes.js');

function normDir(dir, platform = process.platform) {
  let d = String(dir || '').trim();
  if (!d) return '';
  if (platform === 'win32') {
    d = path.win32.resolve(d).replace(/\//g, '\\').replace(/\\+$/, '');
    if (/^[a-z]:$/i.test(d)) d += '\\';
    return d.toLowerCase();
  }
  d = path.posix.resolve(d).replace(/\/+$/, '');
  return d || '/';
}

function repoKey(j, platform) {
  if (!j) return '';
  if (remote(j)) return j.project ? 'node:' + j.node + '/' + j.project : '';
  return normDir(j.cwd, platform);
}

// 把各模块存过的写法统一成 repoKey 的格式；认不出的原样返回（去首尾空白）。
function normRepo(key, platform) {
  const k = String(key || '').trim();
  if (!k) return '';
  if (/^node:[^/]+\/.+/.test(k)) return k;
  const legacy = /^([A-Za-z0-9_.-]+):(?![\\/])(.+)$/.exec(k);
  if (legacy && !/^[a-z]$/i.test(legacy[1]) && legacy[1] !== 'vps' && legacy[1] !== 'node') return 'node:' + legacy[1] + '/' + legacy[2];
  return normDir(k, platform);
}

module.exports = { repoKey, normRepo, normDir };
