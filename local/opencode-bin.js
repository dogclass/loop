'use strict';
// 回环自动下载的 OpenCode 放在哪、认不认得出（下载器在 opencode-tool.js，只在本机回环的服务里用）。
// 这里只有几个文件判断，节点配置（node-config.js）读执行者路径时用，执行机上也跑得到但永远找不到这份（只在回环 Windows 上下）。
//   位置：<节点目录>/tools/opencode-<版本>/bin/opencode.exe，真实路径还在 tools/ 里面才算（防目录联接逃逸）。
//   下载器解在临时目录、整个改名过来，所以这里有文件就是完整的；自己手动下载放进来的也认。
const fs = require('fs');
const path = require('path');
const { inside } = require('../remote/platform/paths.js');

const VERSION = '2.4.3';
const ID = 'opencode-' + VERSION;
const toolsRoot = (dir) => path.join(dir, 'tools');
const exePath = (dir) => path.join(toolsRoot(dir), ID, 'bin', 'opencode.exe');

function find(dir) {
  if (!dir) return '';
  const exe = exePath(dir);
  try {
    if (!fs.statSync(exe).isFile()) return '';
    return inside(exe, toolsRoot(dir)) ? exe : '';
  } catch { return ''; }
}
// 设置里填的路径是不是回环下的那份（任何版本：以后升级换了目录也认得出）
const ours = (bin, dir) => Boolean(bin && dir) && path.resolve(bin).toLowerCase().startsWith(path.resolve(toolsRoot(dir), 'opencode-').toLowerCase());

// 执行者用哪个 opencode：设置里填了别的（用户自己选的）照用；没填、或填的是回环下的那份时，
// 用户自己装的优先（mine()：PATH / npm / 桌面版，见 node-config.js userBin），没有才用回环下的。
// 没填又没下载过：保持空（用户可能是有意不用 OpenCode），不去翻找。
function pick(bin, dir, mine = () => '') {
  if (bin && !ours(bin, dir)) return bin;
  const own = find(dir);
  if (!bin && !own) return '';
  return mine() || own || '';
}

module.exports = { VERSION, ID, toolsRoot, exePath, find, ours, pick };
