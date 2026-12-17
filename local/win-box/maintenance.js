'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { readJson, writeJson } = require('../../remote/jsonfile.js');
const { cleanEnv, gitBinary, revision } = require('../node-config.js');
const { PS_EXE } = require('../win-ps.js');
const { canonical } = require('../../remote/platform/paths.js');
const account = require('./account.js');

function elevationScripts(action, dir, allow, deny) {
  if (!['setup', 'undo'].includes(action)) throw Error('未知隔离操作');
  const q = account.psString;
  const array = paths => '@(' + paths.map(q).join(',') + ')';
  const script = path.join(__dirname, action + '.ps1');
  const invoke = '& ' + q(script) + ' -StateDir ' + q(dir) + ' -Allow ' + array(allow) + ' -Deny ' + array(deny);
  // 提权进程持有锁，即使原控制台关闭，另一窗口也不能在权限传播中途撤销。
  const command = "$ErrorActionPreference='Stop'; $m=[Threading.Mutex]::new($false,'Global\\vpsc-runner-acl');" +
    "try {try {$locked=$m.WaitOne(0)} catch [Threading.AbandonedMutexException] {$locked=$true}; if (!$locked) {exit 2}; " +
    invoke + "; exit $LASTEXITCODE} finally {if ($locked) {$m.ReleaseMutex()}; $m.Dispose()}";
  // Start-Process 会把 ArgumentList 拼成一行，提权脚本作为单个编码参数传入。
  const launch = "$ErrorActionPreference='Stop'; $p=Start-Process -Verb RunAs -Wait -PassThru -FilePath " + q(PS_EXE) +
    " -ArgumentList '-NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand " + account.encoded(command) + "'; exit $p.ExitCode";
  return { command, launch };
}
function elevated(action, dir, allow, deny) {
  const { launch } = elevationScripts(action, dir, allow, deny);
  return new Promise((resolve, reject) => {
    const p = spawn(PS_EXE, ['-NoProfile', '-NonInteractive', '-Command', launch],
      { cwd: dir, env: cleanEnv(), windowsHide: true, stdio: 'ignore' });
    p.once('error', () => reject(Error('无法启动 Windows PowerShell')));
    p.once('close', code => code === 0 ? resolve() : reject(Error('UAC 已取消或脚本失败，请看设置日志')));
  });
}
const healthFile = dir => path.join(dir, 'runner-health.json');
function stamp(dir, cfg) {
  const programs = Object.fromEntries(Object.entries(cfg.executors).map(([id, { bin }]) => [id, { bin }]));
  return JSON.stringify([readJson(account.changeFile(dir), null), programs]);
}
async function examine(dir, cfg, checks) {
  const version = stamp(dir, cfg);
  let health;
  try { health = await account.inspect(dir, cfg, checks); }
  catch { health = { at: Date.now(), items: [{ label: '隔离体检', ok: false, reason: '体检未完成，请重新设置' }] }; }
  if (version === stamp(dir, cfg)) writeJson(healthFile(dir), { ...health, version });
  return health;
}
function status(dir, cfg, agent, pid) {
  const change = readJson(account.changeFile(dir), {}), health = readJson(healthFile(dir), {});
  let progress = '';
  const log = path.join(dir, 'runner-setup.log');
  if (fs.existsSync(log)) {
    const fd = fs.openSync(log, 'r');
    try {
      const size = fs.fstatSync(fd).size, bytes = Buffer.alloc(Math.min(size, 8192));
      fs.readSync(fd, bytes, 0, bytes.length, size - bytes.length);
      progress = bytes.toString();
    } finally { fs.closeSync(fd); }
  }
  // 体检按钮和后台节点可能同时检查。已启用的节点只能展示本次节点实际采用的结论。
  const checked = pid && agent?.pid === pid && agent.revision === revision(dir);
  const active = cfg.enabled && cfg.isolation === 'account';
  let current = health.version === stamp(dir, cfg) ? health : null;
  if (active) current = checked ? agent.health : null;
  return { phase: change.phase, message: change.message, progress, health: current,
    checking: active && !checked, sandboxed: active && checked && change.phase === 'ready' && account.passed(cfg, current) ? 'account' : undefined };
}
function maintenance(dir, readConfig) {
  let busy = false;
  function setPhase(phase, message = '') {
    if (!writeJson(account.changeFile(dir), { phase, message, at: Date.now() })) throw Error('无法保存隔离设置状态');
    if (!writeJson(path.join(dir, 'node-check'), Date.now())) throw Error('无法通知节点重新体检');
  }
  async function start(action, cfg) {
    if (!['setup', 'undo'].includes(action) || process.platform !== 'win32') throw Error('需要 Windows 本机节点');
    if (busy) throw Error('隔离设置正在进行');
    busy = true;
    try {
      setPhase(action, '正在准备 ' + (action === 'setup' ? '设置' : '撤销'));
      let allow, deny;
      try {
        allow = account.allowDirs(cfg, process.execPath, gitBinary(), process.env.LOCALAPPDATA, dir, canonical, process.env.CODEX_HOME);
        deny = await account.denyDrives();
      } catch (e) {
        if (action !== 'undo') throw e;
        // 已卸载 Git 或移动执行者时，撤销仍按 HKLM 里的实际 ACL 清单完成。
        allow = []; deny = [];
      }
      const finished = elevated(action, dir, allow, deny).then(() => setPhase(action === 'setup' ? 'ready' : 'off'),
        e => setPhase('failed', e.message));
      finished.then(() => examine(dir, readConfig())).catch(() => setPhase('failed', '隔离体检未完成'))
        .finally(() => { busy = false; });
    } catch (e) { busy = false; setPhase('failed', e.message); throw e; }
  }
  return { start, status: (cfg, agent, pid) => ({ ...status(dir, cfg, agent, pid), busy }) };
}
module.exports = { maintenance, examine, elevationScripts };
