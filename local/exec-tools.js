'use strict';
// AI 执行者的工具目录（N2 ④-2 + ②，Windows）：电脑上没装 Node.js / ffmpeg 时，AI 也能用回环自带的。
//   <节点目录>/tools/bin/  node.exe（回环运行时的硬链接，跨盘时复制）、mini-npm.js、npm.cmd、npm（给 Git Bash）
//   视频工具：media-tools.find() 找到的、不在 PATH 上的那份（回环下载的或常见安装位置）
// 这些目录接在 PATH 最后：电脑上真装了 Node.js / ffmpeg 的照旧用真的。不改系统 PATH。
// .cmd 里只用 %~dp0，不写任何路径，安装在中文目录下也不会因为代码页读错。
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

const binDir = (dir) => path.join(dir, 'tools', 'bin');
const NPM_CMD = '@"%~dp0node.exe" "%~dp0mini-npm.js" %*\r\n';
const NPM_SH = '#!/bin/sh\nd=$(dirname "$0")\nexec "$d/node.exe" "$d/mini-npm.js" "$@"\n';

async function sameFile(a, b) {
  const [x, y] = await Promise.all([fsp.stat(a), fsp.stat(b).catch(() => null)]);
  return y && x.size === y.size && Math.trunc(x.mtimeMs) === Math.trunc(y.mtimeMs);
}

// 先放到临时名再改名；目标正被占用（AI 正在用这个 node.exe）就保留旧的，下次再换
async function replace(dst, fill) {
  const tmp = `${dst}.${process.pid}.tmp`;
  await fsp.rm(tmp, { force: true });
  await fill(tmp);
  try { await fsp.rename(tmp, dst); } catch (e) {
    await fsp.rm(tmp, { force: true });
    if (!fs.existsSync(dst) || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e;
  }
}

async function placeRuntime(dst, src) {
  if (await sameFile(src, dst)) return;
  await replace(dst, async (tmp) => {
    try { await fsp.link(src, tmp); } catch {
      await fsp.copyFile(src, tmp); // 跨盘不能硬链接
      const st = await fsp.stat(src);
      await fsp.utimes(tmp, st.atime, st.mtime); // 下次按大小和修改时间认出是同一份
    }
  });
}

async function writeIfChanged(dst, data) {
  const cur = await fsp.readFile(dst).catch(() => null);
  if (cur && cur.equals(Buffer.from(data))) return;
  await replace(dst, (tmp) => fsp.writeFile(tmp, data)); // guard:ok 先写临时文件再改名
}

// 建好 / 更新 tools/bin。只在 Windows 上做（Linux 执行机的沙箱自己管 PATH）。很快：都对上就只 stat 几个文件
async function prepare(dir, { nodeExe = process.execPath, platform = process.platform, npmSource = path.join(__dirname, 'mini-npm.js') } = {}) {
  if (platform !== 'win32' || !dir) return null;
  const bin = binDir(dir);
  await fsp.mkdir(bin, { recursive: true });
  await placeRuntime(path.join(bin, 'node.exe'), nodeExe);
  await writeIfChanged(path.join(bin, 'mini-npm.js'), await fsp.readFile(npmSource));
  await writeIfChanged(path.join(bin, 'npm.cmd'), NPM_CMD);
  await writeIfChanged(path.join(bin, 'npm'), NPM_SH);
  return bin;
}

// 低权限账户跑的单：给它读和执行 tools/ 的权限（只做一次）
let granted = '';
async function grantBox(dir, { grantReadOnly = (d) => require('./win-box/account.js').grantReadOnly(d) } = {}) {
  const tools = path.join(dir, 'tools');
  if (granted === tools || !fs.existsSync(tools)) return;
  await grantReadOnly(tools);
  granted = tools;
}

// 把工具目录接到 env 的 PATH 最后（同步，执行者环境每次都调）
function extendPath(env, dir, { platform = process.platform, exists = fs.existsSync, find = (o) => require('./media-tools.js').find(o), findGit = (o) => require('./git-tool.js').find(o) } = {}) {
  if (platform !== 'win32' || !dir) return env;
  const P = platform === 'win32' ? path.win32 : path;
  const add = [];
  const bin = binDir(dir);
  if (exists(path.join(bin, 'node.exe'))) add.push(bin);
  let f = null;
  try { f = find({ dataDir: dir, env, exists }); } catch { f = null; } // 找不到视频工具不影响 AI 干别的
  if (f && f.source !== 'path') add.push(P.dirname(f.ffmpeg));
  const g = findGit({ dataDir: dir, exists }); // 回环自带的 Git（电脑上没装时才会有），AI 跑 git 命令也用得上
  if (g) add.push(P.dirname(g.git));
  if (!add.length) return env;
  const key = Object.keys(env).find(k => k.toUpperCase() === 'PATH') || 'Path';
  const cur = String(env[key] || '').split(P.delimiter).filter(Boolean);
  const fresh = add.filter(d => !cur.some(c => c.toLowerCase() === d.toLowerCase()));
  env[key] = [...cur, ...fresh].join(P.delimiter);
  return env;
}

module.exports = { prepare, extendPath, grantBox, binDir, NPM_CMD, NPM_SH };
