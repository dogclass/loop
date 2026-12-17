'use strict';
const fs = require('fs');
const path = require('path');
// 还有进程把这个号的目录当主目录用（环境变量指着它），比如没关的登录终端里的 codex：
// 这时移走，进程会在原位置重建目录（11-28 project4 移除后又冒出来）。只看 Linux 的 /proc，读不到就当没有。
function processUsing(dir, root = '/proc') {
  let pids = [];
  try { pids = fs.readdirSync(root).filter((n) => /^\d+$/.test(n)); } catch { return ''; }
  for (const pid of pids) {
    let env;
    try { env = fs.readFileSync(path.join(root, pid, 'environ'), 'latin1'); } catch { continue; }
    for (const kv of env.split('\0')) {
      const v = Buffer.from(kv.slice(kv.indexOf('=') + 1), 'latin1').toString('utf8');
      if (kv.includes('=') && (v === dir || v.startsWith(dir + '/'))) return pid;
    }
  }
  return '';
}

// 登录完还挂着这个号的进程：Codex 0.17x 进交互后会给每个 CODEX_HOME 拉一对常驻进程
// （app-server daemon pid-update-loop + app-server --managed-daemon），交互退出后也不走；
// 登录终端里接着开的 codex 也常年没人关（12-04 VPS 上 5 个号、20 个进程，最老的挂了 7 天）。
// 只认两种：主目录变量（Codex 的 CODEX_HOME、反重力的 HOME）指着账号目录，或可执行文件就在账号目录里
// （default 号的常驻进程没有 CODEX_HOME，程序在 ~/.codex/packages 下）。不看 PWD 之类，别误伤停在那个目录的命令行。
const HOME_VAR = { codex: 'CODEX_HOME', agy: 'HOME', claude: 'CLAUDE_CONFIG_DIR' };
function accountPids(tool, dir, root = '/proc', skip = new Set(), readlink = fs.readlinkSync) {
  const key = HOME_VAR[tool] + '=', under = (v) => v === dir || v.startsWith(dir + '/');
  let pids = [];
  try { pids = fs.readdirSync(root).filter((n) => /^\d+$/.test(n) && !skip.has(Number(n))); } catch { return []; }
  return pids.filter((pid) => {
    try { if (under(readlink(path.join(root, pid, 'exe')))) return true; } catch { /* 读不到或已退出 */ }
    let env;
    try { env = fs.readFileSync(path.join(root, pid, 'environ'), 'latin1'); } catch { return false; }
    return env.split('\0').some((kv) => kv.startsWith(key) && under(Buffer.from(kv.slice(key.length), 'latin1').toString('utf8')));
  }).map(Number);
}
// 自己和祖先进程不算（登录终端里调用清理的那条链）
function ancestry(root = '/proc', pid = process.pid) {
  const out = new Set();
  for (let p = pid, i = 0; p > 1 && i < 64 && !out.has(p); i++) {
    out.add(p);
    try { p = Number(/^\d+ \(.*\) \S (\d+)/s.exec(fs.readFileSync(path.join(root, String(p), 'stat'), 'utf8'))[1]); } catch { break; }
  }
  return out;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// 先 TERM，最多等 2 秒，还在的 KILL
async function stopPids(pids, kill = process.kill.bind(process), alive = (pid) => { try { kill(pid, 0); return true; } catch { return false; } }) {
  const send = (pid, sig) => { try { kill(pid, sig); } catch (e) { if (e.code !== 'ESRCH') throw e; } };
  for (const pid of pids) send(pid, 'SIGTERM');
  for (let i = 0; i < 20 && pids.some(alive); i++) await sleep(100);
  const left = pids.filter(alive);
  for (const pid of left) send(pid, 'SIGKILL');
  return { stopped: pids.length, forced: left.length };
}

module.exports = { processUsing, accountPids, ancestry, stopPids };
