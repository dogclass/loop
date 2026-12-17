'use strict';
// 执行者进程树的累计 CPU 时间（只比大小：两次采样之间涨了 = 进程还在忙，没涨 = 闲着，可能卡住）。
// Linux 读 /proc；Windows 经常驻 PowerShell 跑 platform/proc-cpu.ps1（调用方只在安静一阵后才量）。量不到返回 null。
// VPS、执行机、本机 / 回环共用。
const fs = require('fs');
const path = require('path');

// rows：[{ pid, ppid, cpu }] → 以 pid 为根的整棵树的 cpu 之和（根不在列表里返回 null）
function sumTree(rows, pid) {
  const kids = new Map();
  let root = null;
  for (const r of rows) {
    if (r.pid === pid) root = r;
    if (!kids.has(r.ppid)) kids.set(r.ppid, []);
    kids.get(r.ppid).push(r);
  }
  if (!root) return null;
  let total = 0;
  const seen = new Set(), stack = [root];
  while (stack.length) {
    const r = stack.pop();
    if (seen.has(r.pid)) continue;
    seen.add(r.pid);
    total += Number.isFinite(r.cpu) ? r.cpu : 0;
    for (const k of kids.get(r.pid) || []) if (k.pid !== r.pid) stack.push(k);
  }
  return total;
}
// /proc/<pid>/stat：进程名在括号里、可能带空格，从最后一个 ')' 往后数字段（ppid 第 4、utime 14、stime 15）
function parseStat(text) {
  const close = text.lastIndexOf(')');
  if (close < 0) return null;
  const f = text.slice(close + 2).split(' ');
  const pid = Number(text.slice(0, text.indexOf(' ')));
  const ppid = Number(f[1]), cpu = Number(f[11]) + Number(f[12]);
  return Number.isSafeInteger(pid) && Number.isSafeInteger(ppid) && Number.isFinite(cpu) ? { pid, ppid, cpu } : null;
}
function linuxRows(proc = '/proc', read = fs) {
  const rows = [];
  for (const name of read.readdirSync(proc)) {
    if (!/^\d+$/.test(name)) continue;
    try { const r = parseStat(read.readFileSync(path.join(proc, name, 'stat'), 'utf8')); if (r) rows.push(r); } catch { /* 进程刚退出 */ }
  }
  return rows;
}
// Windows：一行一个进程「pid ppid 内核+用户时间（100ns）」
function parseWin(text) {
  const rows = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s*$/.exec(line);
    if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), cpu: Number(m[3]) });
  }
  return rows;
}
// Windows 列进程：走常驻 PowerShell（platform/ps-host.js，热着时一次约 0.2 秒），不每次单独起 powershell。
// 几单同时在跑时 10 秒内共用同一份列表。常驻进程用不了才退回单独起一次（-NoProfile），
// 但最多每 2 分钟一次、同一时间只跑一个；没轮到就返回 null（这次不判断忙不忙）。
const WIN_PS1 = path.join(__dirname, 'platform', 'proc-cpu.ps1');
const SHARE_MS = 10e3, ONESHOT_EVERY = 120e3;
function oneShotRows({ timeout = 20000 } = {}) {
  const { execFile } = require('child_process');
  const { PS_EXE } = require('./platform/ps-host.js');
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.toLowerCase() === 'psmodulepath') delete env[k];
  return new Promise((resolve) => {
    execFile(PS_EXE, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', WIN_PS1], { windowsHide: true, timeout, maxBuffer: 8 << 20, env },
      (err, stdout) => resolve(err ? null : parseWin(stdout)));
  });
}
function makeWinRows({ host = () => require('./platform/ps-host.js'), oneShot = oneShotRows, now = Date.now } = {}) {
  let shared = null, lastShot = -Infinity, shot = null;
  return async function winRows() {
    const t = now();
    if (shared && t - shared.at < SHARE_MS) return shared.rows;
    const out = host().tryRun(WIN_PS1);
    if (out !== null) { const rows = parseWin(out); shared = { at: t, rows }; return rows; }
    if (shot || t - lastShot < ONESHOT_EVERY) return null;
    lastShot = t;
    shot = oneShot();
    try { const rows = await shot; if (rows) shared = { at: now(), rows }; return rows; } finally { shot = null; }
  };
}
const winRows = makeWinRows();
// 量一次；平台不支持、进程已退、列不出来都返回 null
async function treeCpu(pid, { platform = process.platform, rows } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  try {
    const list = rows ? await rows() : platform === 'linux' ? linuxRows() : platform === 'win32' ? await winRows() : null;
    return list ? sumTree(list, pid) : null;
  } catch { return null; }
}
module.exports = { treeCpu, sumTree, parseStat, parseWin, linuxRows, makeWinRows };
