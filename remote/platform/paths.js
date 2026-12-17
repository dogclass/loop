'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

function confDir(home = os.homedir()) {
  return path.join(home, '.config', 'vpsc');
}

// Windows：路径经过目录联接且末端还不存在时，realpathSync.native 报 UNKNOWN 而不是 ENOENT（11-30 本机实测）。
// 这时改用 JS 版逐段解析链接（不存在就如实报 ENOENT），解析结果再交给 native 展开 8.3 短名。
function real(abs) {
  try { return fs.realpathSync.native(abs); }
  catch (e) {
    if (e.code === 'ENOENT') throw e;
    const r = fs.realpathSync(abs);
    try { return fs.realpathSync.native(r); } catch { return r; }
  }
}
// 展开已有祖先（包括 Windows 短路径和目录联接），也支持尚待创建的子文件。
function canonical(p) {
  const abs = path.resolve(p);
  try { return real(abs); }
  catch (e) {
    if (e.code !== 'ENOENT' || path.dirname(abs) === abs) throw e;
    // 并发复制时别的写入可能刚好在两次检查之间建好这一级目录：再解析一次，仍失败才报错。
    if (fs.existsSync(abs)) return real(abs);
    try { if (fs.lstatSync(abs).isSymbolicLink()) throw Error('路径链接无效'); }
    catch (err) { if (err.code !== 'ENOENT') throw err; }
    return path.join(canonical(path.dirname(abs)), path.basename(abs));
  }
}
function inside(child, parent) {
  const rel = path.relative(canonical(parent), canonical(child));
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}
// Git -z 的路径始终用斜杠，删除或重命名的一端可能已经不存在。
function gitPathKey(name) {
  const p = name.replace(/\/$/, '');
  return process.platform === 'win32' ? p.toLowerCase() : p;
}
const nodeGatewayDir = stateDir => path.join(stateDir, 'gateway');
module.exports = { canonical, nodeGatewayDir, confDir, inside, gitPathKey };
