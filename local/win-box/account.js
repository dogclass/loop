'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { run } = require('../node-executor.js');
const { cleanEnv } = require('../node-config.js');
const { PS_EXE } = require('../win-ps.js');
const { readJson, writeJson } = require('../../remote/jsonfile.js');
const { DEP_CACHES } = require('../../remote/sandbox.js');
const { inside: pathInside } = require('../../remote/platform/paths.js');
const win = path.win32;
const system = () => process.env.SystemRoot || 'C:\\Windows';
const sysExe = name => path.join(system(), 'System32', name);
const helper = dir => path.join(dir, 'vpsc-box.exe');
const changeFile = dir => path.join(dir, 'runner-change.json');
const changing = dir => readJson(changeFile(dir), {}).phase;
// PowerShell 也把弯引号识别为定界符。路径作为 UTF-8 数据传递，避免参与脚本解析。
const psString = s => "([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('" + Buffer.from(s).toString('base64') + "')))";
const encoded = s => Buffer.from(s, 'utf16le').toString('base64');
async function powershell(script) {
  const r = await run(PS_EXE, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded(
    "$ErrorActionPreference='Stop'; [Console]::OutputEncoding=New-Object Text.UTF8Encoding($false); " + script)],
    { timeout: 60000, limit: 1 << 20 });
  if (r.code) throw Error('Windows 检查失败');
  return r.stdout.toString().trim();
}
async function denyDrives() {
  const rows = await powershell("Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | Where-Object { $_.FileSystem -eq 'NTFS' -and $_.DeviceID -ne $env:SystemDrive } | ForEach-Object { $_.DeviceID }");
  if (!rows) return [];
  return rows.split(/\r?\n/).map(d => {
    if (!/^[A-Z]:$/i.test(d)) throw Error('无法识别固定盘');
    return d + '\\';
  });
}
function allowDirs(config, node, git, appData, stateDir, resolve = win.normalize, codexHome) {
  const paths = new Map();
  const inside = (child, parent) => {
    const rel = win.relative(parent, child);
    return !rel || !win.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..\\');
  };
  const home = appData && win.resolve(appData, '../..');
  const privatePaths = home ? ['.ssh', '.codex', '.local/share/opencode', '.claude', '.gemini'].map(d => win.join(home, d)) : [];
  // 个人凭据目录：放行目录不能把它包进去；放行它下面单独的安装目录（如 ~/.claude/tools/node-*）可以，
  // 凭据文件在兄弟位置，新账户仍读不到。节点状态和 CODEX_HOME 两个方向都不许重叠。
  const privateDirs = privatePaths.map(p => resolve(p));
  const strictDirs = [stateDir, codexHome].filter(Boolean).map(p => resolve(p));
  const add = p => {
    p = resolve(p);
    if (!/^[a-z]:\\/i.test(p) || p === win.parse(p).root || privateDirs.some(d => inside(d, p)) ||
        strictDirs.some(d => inside(d, p) || inside(p, d))) throw Error('放行目录覆盖盘根、个人凭据或节点状态');
    paths.set(p.toLowerCase(), p);
  };
  add(win.dirname(node));
  if (git) {
    // Git for Windows 的 git.exe 可能在 cmd\、bin\、ucrt64|mingw64|clang64\bin\ 或 usr\bin\ 下，辅助程序分布在根下各处，取 Git 根。
    const d = win.dirname(git);
    const nested = /^(.*)\\(?:(?:mingw32|mingw64|ucrt64|clang64|clangarm64|usr)\\bin)$/i.exec(d);
    add(nested ? nested[1] : ['cmd', 'bin'].includes(win.basename(d).toLowerCase()) && fs.existsSync(win.join(win.dirname(d), 'git-bash.exe')) ? win.dirname(d)
      : win.basename(d).toLowerCase() === 'cmd' ? win.dirname(d) : d);
  }
  const programs = appData && win.join(appData, 'Programs');
  for (const [id, { bin }] of Object.entries(config.executors)) {
    if (!bin) continue;
    const d = win.dirname(bin);
    const relative = programs && win.relative(programs, bin);
    const parts = relative && relative.split('\\');
    const vendor = id === 'codex' && /^(.*)\\vendor\\[^\\]+\\bin$/i.exec(d);
    if (parts && !win.isAbsolute(relative) && parts[0] !== '..' && parts.length > 1) add(win.join(programs, parts[0]));
    else add(vendor ? vendor[1] : d);
  }
  return [...paths.values()];
}
// 反重力不进隔离：它的命令沙箱要在 WinSta0 建桌面，放进低权限账户跑不了命令，放开建桌面会蓝屏（2026-12-01 两次 0x3B）。
// 它以本人身份运行；外部来源的单 Windows 节点一律拒收（node-approval.js），所以只跑本人派的单。
const UNBOXED = new Set(['agy']);
async function compile(dir, { csc = path.join(system(), 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'), launch = run } = {}) {
  if (!fs.existsSync(csc)) throw Error('找不到系统 csc.exe');
  const source = path.join(__dirname, 'vpsc-box.cs');
  const hash = crypto.createHash('sha256').update(fs.readFileSync(source)).digest('hex');
  const stamp = path.join(dir, 'vpsc-box.hash.json'), exe = helper(dir);
  if (fs.existsSync(exe) && readJson(stamp, '') === hash) return;
  const tmp = exe + '.' + crypto.randomUUID() + '.exe';
  try {
    const r = await launch(csc, ['/nologo', '/langversion:5', '/codepage:65001', '/r:System.Security.dll', '/out:' + tmp, source], { cwd: dir });
    if (r.code) {
      const { antivirusHint } = require('../../remote/platform/win32.js');
      throw Error(antivirusHint(r.stderr) || antivirusHint(r.stdout) || '系统 csc 编译助手失败');
    }
    // 控制台和节点有可能同时体检。另一进程已经装好同一版本时，直接复用。
    if (fs.existsSync(exe) && readJson(stamp, '') === hash) return;
    try { fs.renameSync(tmp, exe); }
    catch (e) {
      if (fs.existsSync(exe) && readJson(stamp, '') === hash) return;
      throw e;
    }
    if (!writeJson(stamp, hash)) throw Error('无法保存助手哈希');
  } finally { fs.rmSync(tmp, { force: true }); }
}
function toolCheck(item) {
  return ['codex', 'claude', 'opencode'].includes(item.executor) && item.label === item.executor + ' --version';
}
function passed(cfg, health, platform = process.platform) {
  const required = health?.items?.filter(item => !toolCheck(item));
  return platform === 'win32' && cfg.isolation === 'account' && Boolean(required?.length) && required.every(i => i.ok === true);
}
function toolFailed(health, id) {
  return health?.items?.some(item => toolCheck(item) && item.executor === id && !item.ok) === true;
}
async function grant(dir, runFn = run, hostName = process.env.COMPUTERNAME || os.hostname()) {
  const result = await runFn(sysExe('icacls.exe'), [dir, '/grant:r', hostName + '\\vpsc-runner:(OI)(CI)M', '/Q']);
  if (result.code) throw Error('无法给低权限账户放行当单目录');
}
async function grantReadOnly(dir, runFn = run, hostName = process.env.COMPUTERNAME || os.hostname()) {
  const inh = await runFn(sysExe('icacls.exe'), [dir, '/inheritance:d', '/Q']);
  if (inh.code) throw Error('无法断开依赖目录继承权限');
  const ro = await runFn(sysExe('icacls.exe'), [dir, '/grant:r', hostName + '\\vpsc-runner:(OI)(CI)RX', '/Q']);
  if (ro.code) throw Error('无法给低权限账户设置依赖只读权限');
}
// 副本内复制依赖后授权：工作区可写，只读依赖（node_modules / .venv / venv）收紧为 RX，node_modules 缓存目录单独放行 M；不碰真项目 ACL。
async function grantWork(work, roDeps = [], runFn, hostName = process.env.COMPUTERNAME || os.hostname()) {
  const doGrant = runFn ? d => grant(d, runFn, hostName) : d => module.exports.grant(d);
  const doRo = runFn ? d => grantReadOnly(d, runFn, hostName) : d => module.exports.grantReadOnly(d);
  await doGrant(work);
  for (const name of roDeps || []) {
    const depDir = path.join(work, name);
    let st;
    try { st = fs.lstatSync(depDir); } catch (e) { if (e.code === 'ENOENT') continue; throw e; }
    if (!st.isDirectory() || st.isSymbolicLink() || !pathInside(depDir, work)) continue;
    await doRo(depDir);
    if (name !== 'node_modules') continue;
    for (const c of DEP_CACHES) {
      const cacheDir = path.join(depDir, c);
      try { fs.mkdirSync(cacheDir); } catch (e) { if (e.code !== 'EEXIST') throw e; }
      if (fs.lstatSync(cacheDir).isDirectory()) await doGrant(cacheDir);
    }
  }
}
function boxed(dir, cwd, overrides, bin, args, rawCmd = false) {
  const vars = Object.entries(overrides).flatMap(([k, v]) => ['--env', k + '=' + v]);
  return [helper(dir), ['--cwd', cwd, ...vars, ...(rawCmd ? ['--cmd'] : []), '--', bin, ...args]];
}
// 继承可执行文件所需的系统变量，凭据和个人配置只通过当单临时目录交接。
function boxEnv(source = cleanEnv(), includeProxy = false) {
  const allowed = /^(?:https?_proxy|all_proxy|no_proxy|path|pathext|systemroot|windir|systemdrive|comspec|programfiles(?:\(x86\))?|programw6432|commonprogramfiles(?:\(x86\))?|commonprogramw6432|programdata|computername|number_of_processors|processor_\w+|os|lang|lc_\w+|claude_code_git_bash_path)$/i;
  return Object.fromEntries(Object.entries(source).filter(([k]) => allowed.test(k) && (includeProxy || !/_proxy$/i.test(k))));
}
async function asRunner(dir, bin, args, options = {}) {
  const { cwd = system(), vars = {}, ...opts } = options;
  return run(bin, args, { timeout: 60000, limit: 1 << 20, ...opts, cwd, box: { dir, vars } });
}
// 反重力以低权限账户运行时，刷新后的令牌会写进 vpsc-runner 自己的凭据库（不回写令牌文件），
// 且该条目跨单保留。每单开跑前、收尾时都以新账户删掉它，免得下一单（任何执行者）读到。
async function clearVault(dir) {
  await asRunner(dir, sysExe('cmdkey.exe'), ['/delete:gemini:antigravity']); // 没有条目时返回非 0，属正常
}
async function inspect(dir, cfg, installed) {
  const items = [];
  async function check(label, fn, reason, executor) {
    try {
      if (!(await fn())) throw Error(reason);
      items.push({ label, ...(executor && { executor }), ok: true });
    } catch (e) { items.push({ label, ...(executor && { executor }), ok: false, reason: reason || e.message }); }
  }
  const key = path.join(dir, 'runner.key');
  await check('助手编译', async () => { await compile(dir); return true; });
  await check('设置及权限扫描完成', () => changing(dir) === 'ready', '请重新设置执行者隔离');
  await check('DPAPI 密码', async () => (await powershell('Add-Type -AssemblyName System.Security; ' +
    '[Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes(' + psString(key) + "),$null,'CurrentUser').Length")) > 0, '密码文件无法解密');
  await check('本地账户及组', async () => (await powershell(
    "$u=Get-LocalUser vpsc-runner; if (!$u.Enabled) {exit 1}; Get-LocalGroup | ForEach-Object { if ((Get-LocalGroupMember -Group $_).SID.Value -contains $u.SID.Value) { $_.SID.Value } }")) === 'S-1-5-32-545', '账户不存在、已停用或组成员异常');
  let disks = [];
  await check('枚举固定 NTFS 盘', async () => { disks = await denyDrives(); return true; }, '无法枚举磁盘');
  for (const disk of disks) await check(disk + ' 盘根拒绝', async () => (await powershell(
    "$sid=(Get-LocalUser vpsc-runner).SID; (Get-Acl -LiteralPath " + psString(disk) +
    ").GetAccessRules($true,$false,[Security.Principal.SecurityIdentifier]) | Where-Object { $_.IdentityReference -eq $sid -and $_.AccessControlType -eq 'Deny' -and ($_.FileSystemRights -band 2032127) -eq 2032127 -and [int]$_.InheritanceFlags -eq 3 -and [int]$_.PropagationFlags -eq 0 } | Select-Object -First 1 | ForEach-Object { 'ok' }")) === 'ok', '缺少可继承的完全拒绝');
  // 前置项不过时继续给出各项结果，避免执行旧助手或身份/权限未经核实的执行者。
  const prerequisites = items.every(i => i.ok);
  await check('运行身份', async () => {
    if (!prerequisites) return false;
    const r = await asRunner(dir, sysExe('whoami.exe'), []);
    return !r.code && /\\vpsc-runner$/i.test(r.stdout.toString().trim());
  }, '助手无法以 vpsc-runner 启动');
  const canRun = items.every(i => i.ok);
  for (const [id, { bin }] of Object.entries(cfg.executors)) {
    if (!bin || !(installed?.[id]?.installed || fs.existsSync(bin))) continue;
    if (UNBOXED.has(id)) continue; // 不进隔离、以本人身份运行的执行者（反重力），不用低权限账户试跑
    await check(id + ' --version', async () => {
      if (!canRun) return false;
      const r = await asRunner(dir, bin, ['--version'],
        { vars: id === 'agy' ? { ...require('../../remote/platform/account-cli.js').AGY_NO_UPDATE }
          : id === 'opencode' ? { OPENCODE_CONFIG_CONTENT: require('../../remote/sandbox.js').opencodeConfig() } : {} });
      return !r.code && !!r.stdout.length;
    }, '低权限账户无法运行该执行者', id);
  }
  const marker = '.vpsc-check-' + crypto.randomUUID();
  const privateFile = path.join(os.homedir(), marker);
  const denied = async (file, op) => {
    if (!canRun) return false;
    const script = "try {require('fs')." + op + ";process.exitCode=1} catch(e){process.exitCode=['EPERM','EACCES'].includes(e.code)?0:2}";
    return (await asRunner(dir, process.execPath, ['-e', script, file])).code === 0;
  };
  await check('读取本人用户目录被拒', async () => {
    fs.writeFileSync(privateFile, 'probe', { flag: 'wx', mode: 0o600 });
    try { return await denied(privateFile, 'readFileSync(process.argv[1])'); }
    finally { fs.unlinkSync(privateFile); }
  }, '未能确认本人目录拒绝读取');
  await check('读取节点状态被拒', () => denied(key, 'readFileSync(process.argv[1])'), '低权限账户能读节点密码文件或未能验证');
  for (const root of [dir, ...disks.slice(0, 1)]) await check('写入 ' + root + ' 被拒', async () => {
    const probe = path.join(root, marker);
    try { return await denied(probe, "writeFileSync(process.argv[1],'probe',{flag:'wx'})"); }
    finally { fs.rmSync(probe, { force: true }); }
  }, '未能确认目录拒绝写入');
  return { at: Date.now(), items };
}
module.exports = { toolFailed, UNBOXED, inspect, compile, asRunner, clearVault, passed, boxed, boxEnv, grant, grantReadOnly, grantWork, denyDrives, allowDirs, changing, changeFile, encoded, psString, helper };
