'use strict';
// 要真开 bwrap 沙箱跑单的测试用：开得了返回 false（照跑），开不了返回跳过原因。
// 验收沙箱也允许再开 bwrap。节点内核或宿主仍可能禁止，跳过时写清原因，让验收能提示风险。
const fs = require('fs');
const { spawnSync } = require('child_process');

let cached;
function noSandbox() {
  if (cached !== undefined) return cached;
  if (process.platform !== 'linux' || !fs.existsSync('/usr/bin/bwrap')) return (cached = '要 Linux + bwrap');
  const r = spawnSync('/usr/bin/bwrap', ['--unshare-all', '--unshare-net', '--unshare-user', '--die-with-parent', '--ro-bind', '/', '/', '/bin/true'], { timeout: 5000, encoding: 'utf8' });
  cached = r.status === 0 ? false : '开不了嵌套沙箱：' + String(r.stderr || (r.error && r.error.message) || '').trim().slice(0, 100);
  return cached;
}
module.exports = { noSandbox };
