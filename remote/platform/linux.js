'use strict';
const fs = require('fs');
const crypto = require('crypto');
// memoryMiB 默认 0＝不限地址空间：V8 每块 WebAssembly 内存先占约 10 GB 虚拟地址，64 GiB 上限在执行机实测第 7 块就失败，
// 会误伤正常单（esbuild-wasm、多线程测试等）。要限真实内存请在 flow-node 服务上设 MemoryMax。
function resourceLimits(value = {}) {
  const limits = { memoryMiB: 0, cpuSeconds: 86400, processes: 2048, ...value };
  for (const [key, max] of Object.entries({ memoryMiB: 1048576, cpuSeconds: 2592000, processes: 1048576 })) {
    const min = key === 'memoryMiB' ? 0 : 1;
    if (!Number.isSafeInteger(limits[key]) || limits[key] < min || limits[key] > max) throw Error('每单资源上限无效');
  }
  return limits;
}
function limitCommand(cmd, args, value) {
  const { memoryMiB, cpuSeconds, processes } = resourceLimits(value);
  return ['/usr/bin/prlimit', [...(memoryMiB ? ['--as=' + (memoryMiB * 1048576)] : []), '--cpu=' + cpuSeconds + ':' + (cpuSeconds + 1),
    '--nproc=' + processes, '--', cmd, ...args]];
}
function limitFailure(code, stderr) {
  if (code === 152) return '执行者达到 CPU 时间上限';
  if (code && /cannot allocate memory|heap out of memory|failed to reserve virtual memory/i.test(stderr)) return '执行者内存不足或达到虚拟内存上限';
  if (code && /fork.*resource temporarily unavailable/i.test(stderr)) return '执行者无法新建进程，请检查进程数上限';
}
function killTree(pid) {
  try { process.kill(-pid, 'SIGKILL'); } catch (e) { if (e.code !== 'ESRCH') throw e; }
}
function readBootId() {
  try { return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(); }
  catch { return ''; /* 部分环境可能无 boot_id */ }
}
function readProcStat(pid) {
  try {
    const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
    const close = stat.lastIndexOf(')');
    if (close < 0) return null;
    const fields = stat.slice(close + 2).trim().split(/\s+/);
    const pgrp = Number(fields[2]);
    const starttime = fields[19];
    if (!starttime || !/^\d+$/.test(starttime)) return null;
    return { pgrp, starttime: Number(starttime), starttimeStr: starttime };
  } catch { return null; }
}
function processStartId(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return '';
  const info = readProcStat(pid);
  if (!info) return '';
  const bootId = readBootId();
  return (bootId ? bootId + ':' : '') + info.starttimeStr;
}
function groupMembers(pgid) {
  if (!Number.isSafeInteger(pgid) || pgid <= 0 || !fs.existsSync('/proc')) return [];
  const out = [];
  let names;
  try { names = fs.readdirSync('/proc'); } catch { return []; }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    const info = readProcStat(Number(name));
    if (info && info.pgrp === pgid) out.push({ pid: Number(name), starttime: info.starttime });
  }
  return out;
}
function parseStartId(startId) {
  const raw = String(startId || '').trim();
  if (!raw) return null;
  const sep = raw.lastIndexOf(':');
  const bootId = sep >= 0 ? raw.slice(0, sep) : '';
  const tickStr = sep >= 0 ? raw.slice(sep + 1) : raw;
  if (!/^\d+$/.test(tickStr)) return null;
  return { bootId, starttime: Number(tickStr) };
}
function killTreeVerified(pid, startId, {
  kill = killTree,
  startOf = processStartId,
  isGroupAlive = groupAlive,
  membersOf = groupMembers,
  bootIdOf = readBootId,
} = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || !startId) return false;
  const cur = startOf(pid);
  if (cur) {
    if (cur !== String(startId)) return false;
    kill(pid);
    return true;
  }
  // 根进程已退出但同一进程组仍有残留成员时，核对 boot_id 与启动时刻一致后仍清理整个进程组
  if (!isGroupAlive(pid)) return false;
  const parsed = parseStartId(startId);
  if (!parsed) return false;
  const curBoot = bootIdOf();
  if (parsed.bootId && curBoot && parsed.bootId !== curBoot) return false;
  const members = membersOf(pid);
  if (!members.length || !members.every((m) => Number.isFinite(m.starttime) && m.starttime >= parsed.starttime)) {
    return false;
  }
  kill(pid);
  return true;
}
function groupAlive(pid) {
  try { process.kill(-pid, 0); return true; } catch (e) { return e.code !== 'ESRCH'; }
}
function rename(src, dest, move = fs.renameSync) { move(src, dest); }
function privateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const fd = openNoFollow(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try {
    const st = fs.fstatSync(fd);
    if (st.uid !== process.getuid() || st.mode & 0o1000) throw Error('请选择本人专用的数据目录');
    if ((st.mode & 0o777) !== 0o700) fs.fchmodSync(fd, 0o700);
  } finally { fs.closeSync(fd); }
}
function privateOwner(st) { return st.uid === process.getuid() && !(st.mode & 0o077); }
function openNoFollow(file, flags, mode = 0o600) {
  if (typeof fs.constants.O_NOFOLLOW !== 'number') throw Error('系统不能安全打开链接');
  return fs.openSync(file, flags | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, mode);
}
function privateAppendFd(file, exclusive = false) {
  const { O_APPEND, O_WRONLY, O_CREAT, O_EXCL } = fs.constants;
  const fd = openNoFollow(file, O_APPEND | O_WRONLY | O_CREAT | (exclusive ? O_EXCL : 0));
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.uid !== process.getuid()) throw Error('日志文件所有者不安全');
    if ((st.mode & 0o777) !== 0o600) fs.fchmodSync(fd, 0o600);
    return fd;
  } catch (e) { fs.closeSync(fd); throw e; }
}
function privateRead(file, exactMode) {
  const fd = openNoFollow(file, fs.constants.O_RDONLY);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || !privateOwner(st) || exactMode && (st.mode & 0o777) !== exactMode) throw Error('节点文件权限不安全');
    return fs.readFileSync(fd, 'utf8');
  } finally { fs.closeSync(fd); }
}
let sequence = 0;
function privateWrite(file, data, { exclusive = false, state = false } = {}) {
  const tmp = state ? `${file}.${process.pid}.${++sequence}.tmp` : file + '.' + crypto.randomUUID();
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    try { fs.writeFileSync(fd, data); } finally { fs.closeSync(fd); }
    if (exclusive) fs.linkSync(tmp, file);
    else rename(tmp, file);
  } finally { fs.rmSync(tmp, { force: true }); }
}
const accountCli = require('./account-cli.js');
// updater 有时自建进程组；只收本次进程启动、且仍持有本对话 cwd 的同一程序。
function cleanAgyUpdater(parent, command, dir, marker) {
  if (!Number.isSafeInteger(parent) || !fs.existsSync('/proc')) return;
  const exe = fs.realpathSync(command), cwd = fs.realpathSync(dir);
  for (const pid of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(pid)) continue;
    const proc = '/proc/' + pid;
    try {
      if (fs.readlinkSync(proc + '/cwd') !== cwd || fs.readlinkSync(proc + '/exe') !== exe) continue;
      if (fs.readFileSync(proc + '/environ', 'utf8').split('\0').includes('VPSC_ACP_ROUND=' + marker) && fs.readFileSync(proc + '/cmdline', 'utf8').split('\0').includes('--bg-updater'))
        process.kill(Number(pid), 'SIGKILL');
    } catch { /* 已退出或属于其他用户。 */ }
  }
}
// 仅解析本机监听表。分开查询地址族，避免把 * 误归为某一族或忽略其中一次查询失败。
async function socketListeners(run) {
  const listen = [], errors = [];
  const results = await Promise.all([4, 6].map(v => run('ss', ['-' + v, '-lntupH'], { timeout: 5000 })));
  for (const [i, r] of results.entries()) {
    const family = i ? 'IPv6' : 'IPv4';
    let incomplete = r.code !== 0 || Boolean(r.stderr?.trim());
    for (const line of (r.stdout || '').split('\n').filter(Boolean)) {
      const [net, , , , addr] = line.trim().split(/\s+/);
      const m = /^(.+):(\d+)$/.exec(addr || '');
      if (!['tcp', 'udp'].includes(net) || !m) { incomplete = true; continue; }
      const host = m[1].replace(/%[^\]]+/, '').replace(/^\[|\]$/g, '');
      const loopback = /^(?:127\.|::ffff:127\.|::1$)/i.test(host);
      const proc = (line.match(/users:\(\("([^"]+)"/) || [])[1] || '';
      listen.push({ family, protocol: net.toUpperCase(), port: Number(m[2]), addr, proc, loopback });
    }
    if (incomplete) errors.push(family);
  }
  // 发起自检的 agent 本身就有监听。两张表全空，不能据此判定所有端口均未监听。
  if (!listen.length && !errors.length) errors.push('IPv4', 'IPv6');
  return { listen, listenProblem: errors.length ? errors.join('、') + ' 监听状态未知或结果不完整，请核对权限' : '' };
}
async function networkStatus(run) {
  // 与原体检一样只读状态，sudo 不允许交互输入。云侧规则无法从本机推断。
  const read = (...args) => run('sudo', ['-n', ...args], { timeout: 5000, env: { ...process.env, LC_ALL: 'C' } });
  return Promise.all([socketListeners(run), read('ufw', 'status'),
    read('fail2ban-client', 'status', 'sshd'), read('fail2ban-client', 'status', 'recidive')]);
}
// VPS 的 Ubuntu 只读检查。统一输出格式，定时器时间按 UTC 解析。
async function upgradeUnits(run) {
  const opts = { timeout: 5000, env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } };
  const show = async (unit, fields) => {
    const r = await run('systemctl', ['show', unit, '--property=LoadState,ActiveState,' + fields], opts);
    if (r.code !== 0) return {};
    return Object.fromEntries(r.stdout.trim().split('\n').map(line => line.split('=', 2)));
  };
  return Promise.all([
    run('systemctl', ['is-enabled', 'unattended-upgrades.service'], opts),
    show('apt-daily-upgrade.timer', 'UnitFileState,LastTriggerUSec'),
    show('apt-daily-upgrade.service', 'Result,ExecMainStatus'),
  ]);
}
module.exports = { socketListeners, networkStatus, upgradeUnits, cleanAgyUpdater, resourceLimits, limitCommand, limitFailure,
  windows: false,
  // 给每单沙箱写临时 passwd / group 用的本进程 uid、gid
  ownerIds: () => ({ uid: process.getuid(), gid: process.getgid() }),
  // 只读打开、不跟链接；fdPath 给出已打开文件的真实路径（核对打开的确实是检查过的那个）。
  openReadNoFollow: (file) => fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW),
  fdPath: (fd) => fs.readlinkSync('/proc/self/fd/' + fd), readGatewaySecret(file) {
    const fd = openNoFollow(file, fs.constants.O_RDONLY);
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.nlink !== 1 || st.size > 16384 || !privateOwner(st) || (st.mode & 0o777) !== 0o600)
        throw Error('网关凭据文件无效');
      return fs.readFileSync(fd, 'utf8');
    } finally { fs.closeSync(fd); }
  },
  accountExecutable: (tool, home, conf) => accountCli.executable(tool, home, conf, false),
  loginConsole: (tool, dir, bin, start, opts) => accountCli.login(tool, dir, bin, false, start, opts),
  accountCommand: accountCli.command,
  accountProfileIssue: () => '',
  accountProcess: (_tool, _bin, dir) => require('./account-procs.js').processUsing(dir), canReap: true,
  checkAccountProcesses() {
    try { fs.accessSync('/proc/self/environ', fs.constants.R_OK); }
    catch { throw Object.assign(Error('本机版不支持：无法按账号目录检查进程'), { status: 501 }); }
  }, privateDir, rename, openNoFollow, privateAppendFd, privateOwner, killTree, processStartId, killTreeVerified, groupAlive, privateRead, privateWrite, command: cmd => ['/bin/sh', ['-c', cmd]], processGroup: true };
