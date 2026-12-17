'use strict';
// 由已登记窗口经现有 root SSH 连接送入。系统服务负责完成替换和回退，即使窗口先关闭。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cp = require('child_process');
const delay = require('timers/promises').setTimeout;
function unpack(dir, bytes, sha256) {
  if (crypto.createHash('sha256').update(bytes).digest('hex') !== sha256) throw Error('归档校验失败');
  const files = JSON.parse(require('zlib').gunzipSync(bytes, { maxOutputLength: 32 << 20 }));
  const entries = Object.entries(files);
  if (!files['local/node-agent.js'] || entries.some(([name, data]) =>
    name !== 'remote/tools-policy.json' && !/^(?:local\/(?:win-box\/)?|remote\/(?:platform\/)?)?[\w-]+\.(?:js|ps1|cs)$/.test(name) ||
    !name.includes('/') || typeof data !== 'string')) throw Error('更新清单无效');
  for (const [name, data] of entries) {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o755 });
    fs.writeFileSync(file, Buffer.from(data, 'base64'), { flag: 'wx', mode: 0o644 });
  }
}
async function activate({ live, staged, previous, idle, service, healthy }) {
  if (!await idle()) throw Error('执行机未确认空闲');
  if (fs.existsSync(previous)) throw Error('备份路径已存在');
  let saved = false, installed = false;
  try {
    await service('stop');
    fs.renameSync(live, previous); saved = true;
    fs.renameSync(staged, live); installed = true;
    await service('start');
    if (!await healthy()) throw Error('新版未能报到');
  } catch {
    let restoreAction = 'start';
    if (installed) {
      // 新单元可能已经失败，也可能没有及时停止。后一种情形须重新启动旧树。
      try { await service('stop'); } catch { restoreAction = 'restart'; }
      fs.renameSync(live, staged);
    }
    if (saved) fs.renameSync(previous, live);
    try { await service(restoreAction); }
    catch { throw Error('已恢复上一版目录，服务启动失败，请检查执行机服务'); }
    throw Error('新版启动或报到失败，已回退并重新启动上一版');
  }
}
function managed(command, args, options = {}) {
  return cp.execFileSync(command, args, { windowsHide: true, timeout: 30000, stdio: ['ignore','pipe','ignore'], ...options });
}
// 以 worker 本人的权限读状态；root 不跟随其家目录中的文件或联接。
function status() {
  const read = "const fs=require('fs'),p='/home/worker/.vpsc-node/';" +
    "const s=JSON.parse(fs.readFileSync(p+'node-status.json')),l=JSON.parse(fs.readFileSync(p+'node.lock'));" +
    "process.stdout.write(JSON.stringify([s.runtimePid===l.pid?l.pid:0,s.updateReady,s.codeVersion,s.lastSeen,s.online,s.running?.length]))";
  return JSON.parse(managed('/usr/sbin/runuser', ['-u','worker','--','/opt/node22/bin/node','-e',read],
    { cwd: '/', maxBuffer: 4096, timeout: 5000 }));
}
async function switchService(dir, id, version) {
  const state = () => { try { return status(); } catch { return []; } };
  const mainPid = () => Number(managed('/usr/bin/systemctl', ['show','flow-node','-p','MainPID','--value']));
  const started = Date.now();
  await activate({ live: '/opt/vps-console', staged: path.join(dir, 'new'), previous: path.join(dir, 'previous'),
    idle() {
      const [pid, ready, , seen, online, count] = state();
      return pid > 0 && pid === mainPid() && ready === id && online && !count && Date.now() - seen < 60000;
    },
    service(action) { managed('/usr/bin/systemctl', [action, 'flow-node']); },
    async healthy() {
      for (let i = 0; i < 120; i++) {
        const [pid, , build, seen, online] = state();
        if (pid > 0 && pid === mainPid() && online && seen > started && build === version) return true;
        await delay(1000);
      }
      return false;
    } });
}
async function receiveUpdate() {
  if (process.getuid() !== 0) throw Error('更新需要现有 root 管理连接');
  process.umask(0o022);
  const input = []; let size = 0;
  for await (const chunk of process.stdin) {
    if ((size += chunk.length) > 12 << 20) throw Error('更新归档过大');
    input.push(chunk);
  }
  const { id, version, sha256, data } = JSON.parse(Buffer.concat(input));
  if (!/^[a-f0-9-]{36}$/.test(id) || !/^[a-f0-9]{64}$/.test(version)) throw Error('更新请求无效');
  const dir = fs.mkdtempSync('/opt/vpsc-update-');
  fs.mkdirSync(path.join(dir, 'new'), { mode: 0o755 });
  unpack(path.join(dir, 'new'), Buffer.from(data, 'base64'), sha256);
  // 备份目录由 root 独占。新目录换到标准位置后，worker 才能只读访问它。
  const script = path.join(dir, 'new/remote/platform/worker-update.js');
  managed('/usr/bin/systemd-run', ['--quiet','--wait','--collect','--unit=flow-code-' + id,
    '/opt/node22/bin/node', script, dir, id, version], { timeout: 210000 });
}
if (require.main === module) switchService(...process.argv.slice(2)).catch(() => { process.exitCode = 1; });
module.exports = { activate, unpack, receiveUpdate };
