'use strict';
// 起 ssh / scp 的环境（12-10 防封加固 S1）：只留 ssh 自己要的变量，本机的 LANG、LC_*、TZ、代理、各家 key、VPSC_* 一律不带。
// 为什么不靠命令行 -o SendEnv=-*：ssh 先读命令行再读配置文件，用户 ~/.ssh/config 或系统配置里的
// SendEnv LANG LC_*（很多 Linux 默认就有）会在后面再加回来；而 SendEnv 只能发本进程环境里有的变量，
// 环境里没有就什么也带不过去。连执行机用的是用户自己的 SSH 主机别名（不加 -F），这一层尤其要紧。
// extra 是调用方确实要给 ssh 的变量（如 SSH_ASKPASS），按原样加上。
const WIN = new Set(['SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'PATH', 'PATHEXT', 'TEMP', 'TMP', 'USERPROFILE', 'HOME',
  'HOMEDRIVE', 'HOMEPATH', 'USERNAME', 'USERDOMAIN', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'ALLUSERSPROFILE', 'SSH_AUTH_SOCK']);
const POSIX = new Set(['PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'SSH_AUTH_SOCK']);
function sshEnv(extra = {}, source = process.env, platform = process.platform) {
  const win = platform === 'win32', keep = win ? WIN : POSIX;
  const env = {};
  for (const [k, v] of Object.entries(source)) if (v !== undefined && keep.has(win ? k.toUpperCase() : k)) env[k] = v;
  for (const [k, v] of Object.entries(extra)) if (v !== undefined && v !== null) env[k] = String(v);
  return env;
}
module.exports = { sshEnv };
