'use strict';
const { execFileSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const sys = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
// 128 = 进程已不存在。/T 枚举后子孙先退出会让 taskkill 报部分失败（机器忙时常见），
// 稍等再试：第二次看到根进程已不在就算结束成功。
function killTree(pid, kill = args => execFileSync(path.join(sys, 'taskkill.exe'), args, { windowsHide: true, stdio: 'ignore' })) {
  for (let attempt = 0; ; attempt++) {
    try { kill(['/T', '/F', '/PID', String(pid)]); return; }
    catch (e) {
      if (e.status === 128) return;
      if (attempt >= 2) throw Error('无法结束节点进程树');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
}
function rename(src, dest, move = fs.renameSync) {
  for (let attempt = 0; ; attempt++) {
    try { move(src, dest); return; }
    catch (e) {
      if (attempt >= 4 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (attempt + 1));
    }
  }
}
function privateDir(dir) {
  fs.mkdirSync(path.dirname(path.resolve(dir)), { recursive: true });
  privateIo('directory', path.resolve(dir));
}
function privateOwner() { throw Error('Windows 不提供 Linux 门卫'); }
function openNoFollow(file, flags, mode = 0o600) {
  let before;
  try { before = fs.lstatSync(file, { bigint: true }); }
  catch (e) {
    if (e.code !== 'ENOENT' || !(flags & fs.constants.O_CREAT)) throw e;
    flags |= fs.constants.O_EXCL;
  }
  if (before?.isSymbolicLink()) throw Error('不能打开链接或联接点');
  const fd = fs.openSync(file, flags & ~fs.constants.O_TRUNC, mode);
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    const after = fs.lstatSync(file, { bigint: true });
    if (after.isSymbolicLink() || [before, after].some(st => st && (st.ino !== opened.ino || st.dev !== opened.dev))) throw Error('打开期间文件发生变化');
    if (flags & fs.constants.O_TRUNC) fs.ftruncateSync(fd);
    return fd;
  } catch (e) { fs.closeSync(fd); throw e; }
}
// 本进程已收紧过权限的日志文件（按卷号 + 文件号）。看板、账本每条记录都追加一次，
// 每次都起 PowerShell 设 ACL 要秒级；同一个文件在本进程里只收紧一次。
const tightened = new Set();
function privateAppendFd(file, exclusive = false) {
  if (exclusive || !fs.existsSync(file)) {
    try {
      privateWrite(file, '', { exclusive: true });
      const fd = openNoFollow(file, fs.constants.O_APPEND | fs.constants.O_WRONLY);
      const st = fs.fstatSync(fd, { bigint: true });
      tightened.add(st.dev + ':' + st.ino);
      return fd;
    } catch (e) { if (exclusive || e.code !== 'EEXIST') throw e; }
  }
  const fd = openNoFollow(file, fs.constants.O_APPEND | fs.constants.O_WRONLY);
  try {
    const opened = fs.fstatSync(fd, { bigint: true }), key = opened.dev + ':' + opened.ino;
    if (!tightened.has(key)) privateIo('append', file);
    const current = fs.lstatSync(file, { bigint: true });
    if (!current.isFile() || opened.dev !== current.dev || opened.ino !== current.ino) throw Error('追加期间日志文件发生变化');
    tightened.add(key);
    return fd;
  } catch (e) { fs.closeSync(fd); throw e; }
}
// 走常驻 PowerShell（ps-host.js）：同一个 private-file.ps1、同样的参数，只是不再每次新起进程（每次 ~2 秒）。
function privateIo(action, file, data) {
  try {
    return require('./ps-host.js').run(path.join(__dirname, 'private-file.ps1'), [action, file], data);
  } catch (e) {
    const why = String(e.stderr || '').split(/\r?\n/).find(l => l.startsWith('PRIVATE-IO '));
    throw Error('无法安全读写节点文件，请检查权限' + (why ? '（' + action + ' ' + file + '：' + why.slice(11).trim().slice(0, 300) + '）' : ''));
  }
}
// 只缓存刚用受保护句柄读过的内容；文件或 ACL 的身份、大小、时间改变时重新核验。
function cachedPrivateRead(io = privateIo) {
  const cache = new Map();
  function stamp(file) {
    const st = fs.lstatSync(file, { bigint: true });
    if (!st.isFile()) throw Error('不能读取链接或目录');
    return [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(':');
  }
  return file => {
    const before = stamp(file), hit = cache.get(file);
    if (hit?.stamp === before) return hit.text;
    const text = Buffer.from(io('read', file), 'base64').toString('utf8');
    if (before !== stamp(file)) throw Error('读取期间文件发生变化');
    cache.set(file, { stamp: before, text });
    return text;
  };
}
const readControl = cachedPrivateRead();
// 只在节点网关启动和配置重读时核验，可以逐次检查 ACL（旧版 Windows Node 的 ctime 可能是创建时刻）。
function readGatewaySecret(file) {
  const st = fs.lstatSync(file);
  if (!st.isFile() || st.nlink !== 1 || st.size > 16384) throw Error('网关凭据文件无效');
  return Buffer.from(privateIo('read-owned', file), 'base64').toString('utf8');
}
function privateRead(file) {
  if (['token','flow-mcp.token','local.json'].includes(path.basename(file))) return readControl(file);
  fs.lstatSync(file);
  return Buffer.from(privateIo('read', file), 'base64').toString('utf8');
}
let sequence = 0;
function privateWrite(file, data, { exclusive = false, state = false } = {}) {
  const tmp = state ? `${file}.${process.pid}.${++sequence}.tmp` : file + '.' + crypto.randomUUID();
  privateIo('write', tmp, Buffer.from(data).toString('base64'));
  try {
    if (exclusive) fs.linkSync(tmp, file);
    else rename(tmp, file);
  } finally { fs.rmSync(tmp, { force: true }); }
}
// Windows 不公开其它进程的账号环境，按「谁占着这个账号目录里的文件」认（Restart Manager，见 account-lockers.ps1）。
// 本机别处开着的同一工具（用户自己的 Claude Code、Codex 等）只要没用这个号就不拦；查不了时保守拦下。
function accountLockers(dir, query = execFileSync) {
  const env = { ...process.env, VPSC_ACCOUNT_DIR: dir };
  for (const key of Object.keys(env)) if (key.toLowerCase() === 'psmodulepath') delete env[key];
  try {
    const out = query(path.join(sys, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'account-lockers.ps1')],
      { windowsHide: true, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 30000, maxBuffer: 1 << 20 });
    const list = JSON.parse(String(out).trim() || '[]');
    if (Array.isArray(list) && list.every(p => Number.isInteger(p?.pid) && p.pid > 0)) return list.filter(p => p.pid !== process.pid);
  } catch { /* 不能核对的情况下保留账号目录。 */ }
  throw Object.assign(Error('无法核对 Windows 执行者进程，账号目录已保留'), { status: 409 });
}
// 只认这家自己的程序：同名 exe、节点设置里选的 exe，或跑着官方包的 node。
// 路径里碰巧带工具名不算（本机 node 装在 C:\Users\x\.claude\tools 下，以前因此把所有 node 进程都当成 Claude）。
const TOOL_PKG = { claude: String.raw`\@anthropic-ai\claude-code\ `.trim(), codex: String.raw`\@openai\codex\ `.trim() };
function ownedBy(tool, bin, p) {
  const name = String(p.name || '').toLowerCase(), exe = String(p.path || '').toLowerCase();
  if (name === tool + '.exe' || (bin && /\.exe$/i.test(bin) && exe === bin.toLowerCase())) return true;
  return name === 'node.exe' && Boolean(TOOL_PKG[tool]) && String(p.cmd || '').toLowerCase().includes(TOOL_PKG[tool]);
}
function accountProcess(tool, bin, dir, query = execFileSync) {
  if (!['codex','claude','agy'].includes(tool)) throw Error('工具名无效');
  const p = accountLockers(dir, query)[0];
  return p ? p.pid + (p.name ? '，' + p.name : '') : '';
}
// Windows 清扫：只结束占着这个号目录、且属于这家的程序（例如登录窗口关后还挂着的反重力后台更新进程）。
// 调用方先确认没有工作流单和登录窗口在用这个号；别的程序占着，照旧由 accountProcess 拦下并报出名字。
async function reapAccount(tool, bin, dir, {
  query = execFileSync, kill = pid => process.kill(pid), wait = ms => new Promise(r => setTimeout(r, ms)),
  alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } } } = {}) {
  if (!['codex','claude','agy'].includes(tool)) throw Error('工具名无效');
  const own = accountLockers(dir, query).filter(p => p.pid !== process.ppid && ownedBy(tool, bin, p));
  let stopped = 0;
  for (const p of own) { try { kill(p.pid); stopped++; } catch { /* 已经退出 */ } }
  for (let i = 0; i < 20 && own.some(p => alive(p.pid)); i++) await wait(150);
  return { stopped };
}
// 槽位只分享实际存在的 Git、SSH 和 MCP 配置，绝不联接整个 .gemini。
function linkAgyHome(owner, dir, io = fs) {
  for (const name of ['.ssh', '.gitconfig', '.gemini/config/mcp_config.json']) {
    try {
      const src = path.join(owner, name), dest = path.join(dir, name);
      const st = io.statSync(src);
      if (name === '.ssh') {
        if (st.isDirectory()) io.symlinkSync(src, dest, 'junction');
      } else if (st.isFile()) {
        io.mkdirSync(path.dirname(dest), { recursive: true });
        try { io.linkSync(src, dest); }
        catch (e) {
          if (e.code === 'EXDEV') io.copyFileSync(src, dest, fs.constants.COPYFILE_EXCL);
        }
      }
    } catch { /* 配置缺失、被占用或无法共享时，保留独立槽位。 */ }
  }
}
const agyUnsupported = '这个版本的反重力不支持多账号文件存储，只能用 default 号';
const agyMarker = dir => path.join(dir, '.vpsc-agy-file-unsupported');
// 从真实主目录逐层检查，避免沿账号目录或令牌路径里的联接导入或读取。
function agyFile(owner, slot, create = false) {
  const dir = require('../node-proto.js').accountHome(owner, 'agy', slot);
  const base = path.join(dir, '.gemini', 'antigravity-cli');
  let parent = owner;
  for (const part of path.relative(owner, base).split(path.sep)) {
    parent = path.join(parent, part);
    if (create && !fs.existsSync(parent)) fs.mkdirSync(parent, { recursive: false });
    if (!fs.lstatSync(parent).isDirectory()) throw Error('反重力账号目录无效');
  }
  // 写入（导入默认号）用老名字；读取时新版的 -unified 也认，取较新的
  const file = create ? path.join(base, 'antigravity-oauth-token') : require('../executor-caps.js').credentialPath('agy', dir);
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (st && !st.isFile()) throw Error('反重力登录文件无效');
  return file;
}
function readAgyCredential(target) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.toLowerCase() === 'psmodulepath') delete env[key];
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'agy-credential.ps1')];
  if (target !== undefined) args.push('-Target', target);
  try {
    const out = execFileSync(path.join(sys, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), args,
      { env, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], timeout: 15000, maxBuffer: 65536 });
    return Buffer.from(out.toString('ascii'), 'base64');
  } catch { throw Error('无法读取反重力默认账号'); }
}
// 节点和控制面可能同时首次启动，独占标记只让一个进程读一次。已有文件永不覆盖。
// again：刚在官方窗口登完默认号时再读一次。启动时那一次可能早于登录（新电脑先开回环再登录），读空了也已经占了凭单，
// 不重读就永远显示没登录（N1 ⑤ 干净账号走查实测）。
function importAgyDefault(owner, conf, read = readAgyCredential, write = privateWrite, { again = false } = {}) {
  try {
    const dest = require('../executor-caps.js').credentialPath('agy', owner);
    if (fs.lstatSync(dest, { throwIfNoEntry: false }) || !again && fs.existsSync(agyMarker(owner))) return;
    const claim = path.join(conf, 'agy-default-imported');
    if (!again) {
      if (fs.existsSync(claim)) return;
      write(claim, '', { exclusive: true });
    }
    const blob = read();
    if (!blob?.length) return;
    const data = blob.toString(blob[1] === 0 || blob[0] === 255 && blob[1] === 254 ? 'utf16le' : 'utf8').replace(/^\uFEFF|\0+$/g, '');
    const auth = JSON.parse(data);
    if (auth?.token?.access_token || auth?.token?.refresh_token) {
      write(agyFile(owner, 'default', true), data, { exclusive: true });
      require('../jsonfile.js').writeText(path.join(conf, 'node-check'), String(Date.now()));
    }
  } catch { /* 没有凭据、导入失败或另一个进程已导入，留给官方窗口登录。 */ }
}
// 节点体检只看槽位文件，未登录和版本不兼容都不能成为可接单的账号。
function agyLoggedIn(owner, slot) {
  try {
    const dir = require('../node-proto.js').accountHome(owner, 'agy', slot);
    if (fs.existsSync(agyMarker(dir))) return false;
    const auth = JSON.parse(fs.readFileSync(agyFile(owner, slot), 'utf8'));
    return Boolean(auth.token?.access_token || auth.token?.refresh_token);
  } catch { return false; }
}
function antivirusHint(error) {
  const hint = 'Windows 已拦截文件，请在 Windows 安全中心的「病毒和威胁防护 → 保护历史记录」核对。确认误报后，可在「管理设置 → 排除项」选择已核实的单个文件，再点重试。';
  if (error?.message === hint) return hint;
  if (![225, 226].includes(error?.win32Code) &&
      !/0x800700e[12]\b|ERROR_VIRUS_(?:INFECTED|DELETED)|contains a virus or potentially unwanted software|包含病毒或潜在的垃圾软件/i.test(String(error?.message || error) + ' ' + (error?.detail || ''))) return;
  return hint;
}
async function powerStatus() {
  return new Promise(resolve => require('child_process').execFile(path.join(sys, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'node-activity.ps1')],
    { windowsHide: true, timeout: 5000 }, (e, out) => {
      const flags = e ? [] : out.trim().split(/\s+/);
      resolve({ interactive: flags.includes('active'), battery: flags.includes('battery') });
    }));
}
async function scheduleLogon(on, dir, script, profile) {
  const name = 'VPSC-Node-' + crypto.createHash('sha256').update(dir.toLowerCase()).digest('hex').slice(0, 16);
  const env = { ...process.env, VPSC_TASK_NAME: name, VPSC_TASK_ON: on ? '1' : '0', VPSC_TASK_NODE: process.execPath,
    VPSC_TASK_ARGS: '"' + script + '" ' + Buffer.from(JSON.stringify(profile)).toString('base64') };
  await new Promise((resolve, reject) => require('child_process').execFile(path.join(sys, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'node-logon.ps1')],
    { env, windowsHide: true, timeout: 30000 }, e => e ? reject(Error('无法保存登录时计划任务，请检查任务计划程序权限')) : resolve()));
}
function jobPower(hold) {
  const proc = require('child_process').spawn(path.join(sys, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'job-power.ps1'), hold ? '1' : '0', String(process.pid)],
    { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  const mono = () => Number(process.hrtime.bigint() / 1000000n);
  // 清醒时长 = 助手第一个读数之前按单调时钟算（PowerShell 冷启动要好几秒，这段不能当成挂起），
  // 之后按助手的「不含睡眠」时钟累加；助手结束后再接着按单调时钟。
  const start = mono();
  let origin, base = 0, elapsed = 0, closedAt = 0, closed = false;
  const lines = require('readline').createInterface({ input: proc.stdout });
  lines.on('line', line => {
    if (!/^\d+$/.test(line) || closed) return;
    const sample = Number(line);
    if (origin === undefined) { origin = sample; base = mono() - start; }
    elapsed = base + sample - origin;
  });
  const done = new Promise(resolve => {
    proc.once('error', () => {});
    proc.once('close', () => {
      clearTimeout(noSample);
      if (origin === undefined) elapsed = mono() - start;
      closedAt = mono(); closed = true; resolve();
    });
  });
  // 助手 60 秒还没报出第一个读数（PowerShell 5 冷启动在杀毒多的机器上要 5–14 秒；杀毒拦了编译、策略禁了 PowerShell）：退回单调时钟。
  const noSample = setTimeout(() => { if (origin === undefined && !closed) proc.kill(); }, 60000);
  noSample.unref?.();
  return { awake: () => closed ? elapsed + mono() - closedAt : origin === undefined ? mono() - start : elapsed,
    async close() { clearTimeout(noSample); if (!closed) proc.kill(); await done; } };
}
const accountCli = require('./account-cli.js');
// 父进程可能在 stdin EOF 后立即退出。这时 taskkill /T 找不到根，用创建时间和父 PID
// 识别它生前启动的子进程（包括 updater），再对仍存活的子树逐棵执行 taskkill /T。
async function killOrphanTrees(parent, started, ended) {
  const script = "$ErrorActionPreference='Stop'; " +
    "$min=[DateTimeOffset]::FromUnixTimeMilliseconds([long]$env:VPSC_STARTED).LocalDateTime; " +
    "$max=[DateTimeOffset]::FromUnixTimeMilliseconds([long]$env:VPSC_ENDED).LocalDateTime; " +
    "Get-CimInstance Win32_Process -Filter ('ParentProcessId=' + $env:VPSC_PARENT_PID) | " +
    "Where-Object { $_.CreationDate -ge $min -and $_.CreationDate -lt $max.AddMilliseconds(1) } | " +
    "ForEach-Object { & $env:VPSC_TASKKILL /T /F /PID $_.ProcessId | Out-Null; if ($LASTEXITCODE -notin 0,128) { throw 'taskkill' } }";
  const run = require('node:util').promisify(require('node:child_process').execFile);
  await run(path.join(sys, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', script],
    { windowsHide: true, timeout: 5000, env: { ...process.env, VPSC_PARENT_PID: String(parent), VPSC_STARTED: String(started),
      VPSC_ENDED: String(ended), VPSC_TASKKILL: path.join(sys, 'taskkill.exe') } });
}
function processStartId(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return '';
  return String(Date.now());
}
// 核对进程 CreationDate 与落盘启动时间窗口一致才结束进程树，再复用 killOrphanTrees 清扫残留子进程，避免重启后 PID 复用误杀。
async function killTreeVerified(pid, startId, { endedAt = Date.now(), run = require('node:util').promisify(require('node:child_process').execFile), killOrphans = killOrphanTrees } = {}) {
  const started = Number(startId);
  if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isFinite(started) || started <= 0) return false;
  const minMs = started - 5000;
  const maxMs = started + 15000;
  const script = "$ErrorActionPreference='Stop'; " +
    "$min=[DateTimeOffset]::FromUnixTimeMilliseconds([long]$env:VPSC_MIN).LocalDateTime; " +
    "$max=[DateTimeOffset]::FromUnixTimeMilliseconds([long]$env:VPSC_MAX).LocalDateTime; " +
    "$p=Get-CimInstance Win32_Process -Filter ('ProcessId=' + $env:VPSC_PID); " +
    "if ($p -and $p.CreationDate -ge $min -and $p.CreationDate -le $max) { " +
    "& $env:VPSC_TASKKILL /T /F /PID $env:VPSC_PID | Out-Null; if ($LASTEXITCODE -notin 0,128) { throw 'taskkill' }; Write-Output 'killed' }";
  let killed = false;
  try {
    const { stdout } = await run(path.join(sys, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, timeout: 5000, env: { ...process.env, VPSC_PID: String(pid), VPSC_MIN: String(minMs), VPSC_MAX: String(maxMs), VPSC_TASKKILL: path.join(sys, 'taskkill.exe') } });
    killed = String(stdout || '').includes('killed');
  } catch { /* 无法核对进程创建时间时不误杀 */ }
  try { await killOrphans(pid, minMs, Math.max(Number(endedAt) || Date.now(), maxMs)); } catch { /* 子树可能已退出 */ }
  return killed;
}
module.exports = { killOrphanTrees, processStartId, killTreeVerified, cleanAgyUpdater() { /* ACP close 已按父 PID 清扫本轮子树。 */ },
  windows: true, antivirusHint, powerStatus, scheduleLogon, jobPower,
  // Windows 没有 uid / gid；控制面自己跑单的沙箱只在 Linux 上有，这里给占位值
  ownerIds: () => ({ uid: 0, gid: 0 }),
  // Windows 没有 O_NOFOLLOW 和 /proc：调用方先逐级 lstat、再比对 realpath 和文件编号。
  openReadNoFollow: (file) => fs.openSync(file, 'r'),
  fdPath: () => '', readGatewaySecret,
  accountExecutable: (tool, home, conf) => accountCli.executable(tool, home, conf, true),
  loginConsole: (tool, dir, bin, start, opts) => accountCli.login(tool, dir, bin, true, start, opts),
  accountCommand: accountCli.command,
  accountProfileIssue: () => '', linkAgyHome, agyFile, agyMarker, agyLoggedIn, agyUnsupported, importAgyDefault, readAgyCredential,
  accountProcess, accountLockers, reapAccount, ownedBy, canReap: false,
  checkAccountProcesses() { throw Object.assign(Error('本机版不支持：按账号目录排查 Windows 残留进程'), { status: 501 }); }, cachedPrivateRead, privateDir, rename, openNoFollow, privateAppendFd, privateOwner, killTree, groupAlive: () => false, privateRead, privateWrite, command: cmd => [path.join(sys, 'cmd.exe'), ['/d', '/s', '/c', '"' + cmd + '"']], processGroup: false };
