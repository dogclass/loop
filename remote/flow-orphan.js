'use strict';
// 服务重启后，上一个服务进程留下的执行者 / 验收命令还活着（systemd KillMode=process 只杀 agent 主进程，
// 执行者是 detached 的独立进程组）。不先停掉它们就去存补丁、删临时副本，会出两件事：
//   1. 存下的只是重启后第 3 秒的快照，旧进程之后写的全落在已删除的目录上，静默丢失；
//   2. 旧进程继续烧额度。
// （11-28 外部复查指出；11-27 审查运维第 4 条早就报过，当时没进修复清单。台账 R1127-O4）
//
// 找法：① 派单时记下的 pid，起始时间对得上才算（防止 pid 被别的程序复用）；② 写单另外扫一遍「工作目录在它临时副本里」的进程。
// 只认 Linux 的 /proc；别的系统找不到就返回空（本机 Windows 只跑测试）。

const fs = require('fs');
const path = require('path');

// /proc/<pid>/stat：comm 里可能有空格和括号，从最后一个 ')' 之后按空格切；切出来第 0 个是第 3 字段 state
function stat(pid, procDir = '/proc') {
  let s;
  try { s = fs.readFileSync(`${procDir}/${pid}/stat`, 'utf8'); } catch { return null; } // 进程不在了 / 不是 Linux
  const r = s.slice(s.lastIndexOf(')') + 2).split(' ');
  return { pgid: Number(r[2]) || 0, start: r[19] || '' };
}
const procStart = (pid) => { const s = stat(pid); return s ? s.start : ''; };

// 属于这单的进程组号
function findGroups(j, { procDir = '/proc' } = {}) {
  const g = new Set();
  if (j.pid && j.pidStart) {
    const s = stat(j.pid, procDir);
    if (s && s.start === String(j.pidStart)) g.add(s.pgid || j.pid);
  }
  if (j.wt) {
    let wt = '';
    try { wt = fs.realpathSync(j.wt); } catch { wt = ''; } // 副本目录已经没了：只剩按 pid 找
    let names = [];
    if (wt) try { names = fs.readdirSync(procDir); } catch { names = []; } // 不是 Linux
    for (const n of names) {
      if (!/^\d+$/.test(n)) continue;
      let cwd;
      try { cwd = fs.readlinkSync(`${procDir}/${n}/cwd`); } catch { continue; } // 别人的进程读不到，正好跳过
      // 只能找到逃出沙箱的进程：沙箱里的进程在自己的挂载命名空间，cwd 读出来是 /work/...，对不上；它们靠 bwrap --die-with-parent 随旧服务一起死。
      if (cwd !== wt && !cwd.startsWith(wt + path.sep)) continue;
      const s = stat(n, procDir);
      g.add(s && s.pgid ? s.pgid : Number(n));
    }
  }
  // 自己所在的进程组、init 都不能动
  const mine = stat(process.pid, procDir);
  for (const x of [0, 1, process.pid, mine && mine.pgid]) g.delete(x);
  return [...g];
}

function groupAlive(g) {
  try { process.kill(-g, 0); return true; } catch (e) { if (e.code === 'EPERM') return true; }
  try { process.kill(g, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
function signal(g, sig) {
  try { process.kill(-g, sig); return; } catch { /* 不是进程组：退回按单个进程发 */ }
  try { process.kill(g, sig); } catch { /* 已经没了 */ }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitGone(groups, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (!groups.some(groupAlive)) return true; await sleep(100); }
  return !groups.some(groupAlive);
}

// 先 SIGTERM 给 grace 毫秒收尾，还在就 SIGKILL。返回停不掉的组
async function stopGroups(groups, { grace = 5000 } = {}) {
  if (!groups.length) return [];
  for (const g of groups) signal(g, 'SIGTERM');
  if (await waitGone(groups, grace)) return [];
  for (const g of groups) if (groupAlive(g)) signal(g, 'SIGKILL');
  await waitGone(groups, 3000);
  return groups.filter(groupAlive);
}

module.exports = { stat, procStart, findGroups, stopGroups, groupAlive };
