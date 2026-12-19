#!/usr/bin/env node
'use strict';
// ============================================================================
// VPS 控制台 · 本机主程序（零依赖，Node 18+）
//
//   node local/server.js [--open] [--no-open] [--product]
//
// --product = 发行版（安装包用）：先登录、可分步搭建，数据在 %APPDATA%\VPSConsole，见 edition.js。
// 不带它就是个人版，和以前完全一样。
//
// - 只开一条常驻 SSH 连接，同时承载：agent(账号/余量/资源/文件)、ttyd(终端)、noVNC(桌面)
//   建连一次约几秒，之后各功能都复用它，不再反复握手
// - 断线自动重连；每 4 秒经隧道测一次往返延迟
// - 只监听 127.0.0.1，校验 Host / Origin，挡住外部网页和 DNS 重绑定
// ============================================================================
const http = require('http');
const fs = require('fs');
const path = require('path');
const { writeJson } = require('../remote/jsonfile.js');
const { PS_EXE, psEnv } = require('./win-ps.js');
const { winToast } = require('./win-toast.js');
const { sshEnv } = require('../remote/platform/ssh-env.js'); // ssh 只带白名单环境（12-10 防封 S1）
const os = require('os');
const { spawn, execFile } = require('child_process');
// 固定用 Windows 自带的 OpenSSH：它能用 Windows 的 ssh-agent（私钥加了口令也不用每次输）；
// 从 Git Bash 启动时 PATH 里排前面的是 Git 的 ssh，它读不到那个 agent
const SSH_BIN = (() => {
  const w = require('path').join(process.env.SystemRoot || 'C:/Windows', 'System32', 'OpenSSH', 'ssh.exe');
  return process.platform === 'win32' && require('fs').existsSync(w) ? w : 'ssh';
})();

const ED = require('./edition.js');
const { enabled, routeFeature, excluded, loopBrand, defaultCloudBase } = require('../remote/features.js');
const { loopIndex } = require('./loop-html.js');
const features = enabled(ED.EDITION);
const omitted = new Set(excluded(features));
const ROOT = ED.ROOT;
// 装好的程序（安装目录\app）：子进程（控制面、本机节点、换文件小助手）只从安装目录加载，不继承用户环境里的预加载 / 模块路径。
// 新启动器已经在启动前清掉（product/launcher）；这里兜住还在用旧启动器、只换了程序文件的安装。开发目录不动（测试靠 NODE_OPTIONS 预加载）
if (path.basename(ROOT) === 'app') { delete process.env.NODE_OPTIONS; delete process.env.NODE_PATH; }
const PUB = path.join(__dirname, 'public');
const CONFIG_FILE = ED.CONFIG_FILE;

const DEFAULTS = {
  control: 'ssh', host: '', user: 'dev', port: 22, identityFile: '~/.ssh/id_ed25519',
  uiPort: 3900,
  // syncFwd / syncGui / syncListen：文件同步（同步通道、本机 Syncthing 管理口、本机 Syncthing 自己听的口）
  local: { agent: 17690, ttyd: 17681, novnc: 16080, bulk: 17691, workbench: 13001, stream: 16081, syncFwd: 17696, syncGui: 17697, syncListen: 17698 },
  workDir: '~/work',
  vncQuality: 'auto',
  kiwivm: { veid: '', apiKey: '' },
  browser: 'auto',
  ...ED.DEFAULTS,
};
// 发行版：登录页选好服务器之前不连隧道
let tunnelEnabled = !ED.product;
// 记事本另存会加 BOM，JSON.parse 不认
const readConfigText = () => fs.readFileSync(CONFIG_FILE, 'utf8').replace(/^﻿/, '');
function loadConfig() {
  let c = {};
  try { c = JSON.parse(readConfigText()); } catch (e) {
    if (e.code !== 'ENOENT') throw new Error('config.json 读取或解析失败，请检查权限和 JSON 格式');
  }
  if (ED.loop) {
    for (const key of ['control','host','profiles','user','port','current','identityFile']) delete c[key];
  }
  return { ...DEFAULTS, ...c, local: { ...DEFAULTS.local, ...(c.local || {}) }, kiwivm: { ...DEFAULTS.kiwivm, ...(c.kiwivm || {}) } };
}
let cfg = loadConfig();
const localControl = cfg.control === 'local';
const platform = require('../remote/platform/index.js');
const STATE_DIR = localControl ? ED.CONTROL_DIR : ED.STATE_DIR;
if (localControl) platform.privateDir(STATE_DIR);
else fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
// 发行版启动器和更新器用安装级调用令牌确认实例。个人版的临时控制面独立使用自己的令牌。
const callerDir = ED.product ? ED.STATE_DIR : STATE_DIR;
if (callerDir !== STATE_DIR) fs.mkdirSync(callerDir, { recursive: true, mode: 0o700 });
const hostKeys = ED.product && !localControl ? require('./host-keys.js').productHostKeys(STATE_DIR, SSH_BIN) : null;
if (localControl) tunnelEnabled = true;
let connectionRevision = 0;
let localLedgerRead;
const { callerAuth } = require('./caller-auth.js');
const { windowSigner } = require('./window-sign.js');
const { windowHtml, frameSources, proxyPolicy } = require('./window-content.js');
const { createPreviewRun, checkRequestGuard } = require('./preview-run.js');
const { actionPath, protectedFlowRoute } = require('../remote/window-proof.js');
const previewRun = createPreviewRun();
setInterval(() => previewRun.prune(), 60e3).unref();
let signer;
const auth = callerAuth(callerDir, ED.EDITION, cfg.uiPort);
const deskAgent = Number(cfg.local.deskAgent || Number(cfg.local.agent) + 2);
let ready = false;
let generation = 0;
function saveConfig(patch) {
  let raw = {};
  try { raw = JSON.parse(readConfigText()); } catch (e) {
    // 文件坏了不能当空的写回去：那样服务器列表、桥接、KiwiVM 设置会整个丢掉
    if (e.code !== 'ENOENT') throw new Error('config.json 读取或解析失败，没有保存，请检查权限和 JSON 格式');
  }
  const next = { ...raw, ...patch };
  if (patch.kiwivm) next.kiwivm = { ...(raw.kiwivm || {}), ...patch.kiwivm };
  // 配置里可能有 KiwiVM 密钥，先独占写入私有文件，再原子替换。
  platform.privateWrite(CONFIG_FILE, JSON.stringify(next, null, 2) + '\n');
  cfg = loadConfig();
  if (['profiles', 'current', 'host', 'port', 'user', 'identityFile'].some((k) => k in patch)) connectionRevision++;
}
const expandHome = (p) => String(p).replace(/^~(?=[\\/]|$)/, os.homedir());
const log = (...a) => console.log(new Date().toLocaleTimeString('zh-CN', { hour12: false }), ...a);

// ---------------------------------------------------------------- SSH 隧道
const REMOTE = { agent: 7690 };
const tun = { state: 'idle', since: Date.now(), err: '', restarts: 0, remote: null, rtt: null, hist: [], proc: null, upAt: 0 };
let backoff = 1000;
let stopping = false;
let pingFails = 0;

function setState(s, err) {
  if (tun.state !== s) { tun.state = s; tun.since = Date.now(); log('隧道:', s, err || ''); }
  if (err !== undefined) tun.err = err;
}
// 反重力桌面版接工作流：在它的 MCP 配置里加一个 flow，经 SSH 在 VPS 上跑 flow-mcp.js。
// 是反重力自己用我们的工具（它支持的用法），我们不去操控反重力。
const AGY_MCP = path.join(os.homedir(), '.gemini', 'config', 'mcp_config.json');
const bridge = path.join(ROOT, 'remote', 'flow-mcp.js');
const bridgeEnv = () => ({ ...(ED.loop && { VPSC_EDITION: 'loop' }), VPSC_LOCAL_CONTROL: '1', VPSC_CONF_DIR: ED.CONTROL_DIR, VPSC_AGENT_PORT: String(cfg.local.agent) });
const directMcp = v => v?.command === process.execPath && v.args?.length === 1 && v.args[0] === bridge;
const agyOurs = (v) => localControl ? directMcp(v) : Boolean(v && v.command === SSH_BIN && Array.isArray(v.args) && v.args.some((a) => /flow-mcp\.js$/.test(String(a))));
async function agyFlow(b) {
  const config = require('../remote/file-update.js').mcpConfig(AGY_MCP);
  if (b) {
    fs.mkdirSync(path.dirname(AGY_MCP), { recursive: true });
    config.edit(j => {
      j.mcpServers ||= {};
      const cur = j.mcpServers.flow;
      if (b.on) {
        if (cur && !agyOurs(cur)) throw new Error('本机反重力里已有一个叫 flow 的工具（不是这里装的），没动它');
        if (localControl) j.mcpServers.flow = { command: process.execPath, args: [bridge], env: { ...bridgeEnv(), VPSC_FLOW_VIA: 'agy' }, disabled: false };
        else {
          const okPath = (x) => /^\/[\w./-]+$/.test(String(x || ''));
          if (!okPath(b.exe) || !okPath(b.bridge) || !/flow-mcp\.js$/.test(b.bridge)) throw new Error('VPS 上的路径不对');
          if (!cfg.host) throw new Error('还没配置 VPS 地址');
          j.mcpServers.flow = { command: SSH_BIN, args: sshArgs(['-T', `${cfg.user}@${cfg.host}`, 'env', 'VPSC_FLOW_VIA=agy', b.exe, b.bridge]), disabled: false };
        }
      } else if (agyOurs(cur)) delete j.mcpServers.flow;
    });
  }
  const j = config.read();
  return { installed: fs.existsSync(path.join(os.homedir(), '.gemini', 'antigravity')), linked: agyOurs(j.mcpServers && j.mcpServers.flow) };
}
function localFlowLink(b) {
  const file = path.join(os.homedir(), '.claude.json');
  const config = require('../remote/file-update.js').mcpConfig(file);
  const doc = b ? config.edit(doc => {
    doc.mcpServers ||= {};
    const entry = doc.mcpServers.flow;
    if (entry && !directMcp(entry)) throw Error('已有其他 flow 配置，请先在 Claude 中核对');
    if (b.on) doc.mcpServers.flow = { type: 'stdio', command: process.execPath, args: [bridge], env: bridgeEnv() };
    else delete doc.mcpServers.flow;
  }) : config.read();
  const linked = Boolean(directMcp(doc.mcpServers?.flow));
  return { local: true, slots: [{ slot: 'default', linked }], exe: process.execPath, bridge, note: '重开 Claude 会话后生效' };
}
function sshArgs(extra) {
  return [
    '-F', hostKeys ? hostKeys.config : 'none', '-i', expandHome(cfg.identityFile), '-p', String(cfg.port),
    '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
    '-o', 'ConnectTimeout=20', '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=3',
    '-o', 'Compression=no', '-o', 'LogLevel=ERROR',
    ...extra,
  ];
}
let crashes = 0;
function startControl() {
  const child = spawn(process.execPath, [path.join(ROOT, 'remote', 'agent.js')], {
    env: { ...process.env, ...bridgeEnv() }, windowsHide: true,
    detached: platform.processGroup, stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  tun.proc = child; setState('connecting', '');
  child.on('error', e => setState('down', '控制面启动失败：' + e.message));
  child.once('message', msg => {
    if (!msg?.ready || stopping || child !== tun.proc) return;
    try {
      const remote = JSON.parse(platform.privateRead(path.join(ED.CONTROL_DIR, 'local.json')));
      if (!remote.token) throw Error('控制面配置缺少令牌');
      tun.remote = remote; tun.upAt = Date.now(); setState('up', '');
      localNode.ensure();
    } catch (e) { setState('down', e.message); child.kill(); }
  });
  child.once('close', () => {
    if (tun.proc !== child) return;
    tun.proc = null; tun.remote = null; generation++; keepAlive.destroy();
    if (stopping) return;
    crashes = tun.upAt && Date.now() - tun.upAt >= 30000 ? 1 : crashes + 1;
    tun.upAt = 0; tun.restarts++;
    setState('down', crashes >= 3 ? '本机控制面连续崩溃 3 次，已停止重启' : '本机控制面已退出，正在重启');
    if (crashes < 3) tun.retry = setTimeout(startControl, 1000);
  });
}
function startTunnel() {
  if (stopping || !ready || tun.proc) return;
  clearTimeout(tun.retry);
  if (!tunnelEnabled) { setState('idle', '还没登录服务器'); return; }
  if (!cfg.host) { setState('down', '还没配置服务器地址（config.json 的 host）'); return; }
  let installKey = '';
  try {
    signer ||= windowSigner(STATE_DIR);
    installKey = signer.install + '; ';
  } catch (e) { log('窗口签名密钥不可用：' + e.message); }
  const L = cfg.local;
  const args = sshArgs([
    '-T', '-o', 'ExitOnForwardFailure=yes',
    '-L', `127.0.0.1:${L.agent}:127.0.0.1:${REMOTE.agent}`,
    `${cfg.user}@${cfg.host}`,
    // 连上后先吐出口令文件，然后一直读 stdin 挂着；本机进程一退，远端 cat 收到 EOF 自动结束，不留孤儿进程
    installKey + 'cat ~/.config/vpsc/local.json 2>/dev/null || echo "{}"; exec cat >/dev/null',
  ]);
  setState('connecting', '');
  const p = spawn(SSH_BIN, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: sshEnv() });
  tun.proc = p;
  let out = '', errBuf = '';
  p.stdout.on('data', (d) => {
    if (!tunnelEnabled) return;
    out += d;
    const nl = out.indexOf('\n');
    if (nl >= 0 && !tun.remote) {
      try {
        const j = JSON.parse(out.slice(0, nl));
        // 拿不到口令时 ssh 会一直挂着（远端 exec cat），界面永远停在「连接中」：直接断开，交给退避重连
        if (!j.token) { tun.why = 'VPS 上还没装服务端（先运行 部署到VPS.cmd）'; p.kill(); return; }
        tun.remote = j; tun.upAt = Date.now(); pingFails = 0;
        ping();
        startSide(bulk); startSide(desk);
        if (bulk.up) autoPull();
      } catch { tun.why = '服务端返回格式不对'; p.kill(); }
    }
  });
  p.stderr.on('data', (d) => { errBuf = (errBuf + d).slice(-2000); });
  p.on('close', (code) => {
    tun.proc = null; tun.remote = null; tun.rtt = null;
    const msg = tun.why || errBuf.trim().split('\n').filter(Boolean).slice(-2).join(' / ') || `ssh 退出（${code}）`;
    tun.why = '';
    if (stopping || !tunnelEnabled) return;
    setState('down', msg);
    if (tun.upAt && Date.now() - tun.upAt > 30e3) backoff = 1000;
    tun.upAt = 0; tun.restarts++;
    tun.retry = setTimeout(startTunnel, backoff);
    backoff = Math.min(backoff * 2, 20e3);
  });
  p.on('error', (e) => setState('down', '启动 ssh 失败：' + e.message));
}
// 发行版：登录 / 换服务器 / 退出登录时调
async function setTunnelEnabled(on, fingerprint) {
  if (on) {
    opsHandle.selectRules(fingerprint);
    tunnelEnabled = true; backoff = 1000; startTunnel();
    return;
  }
  generation++;
  tunnelEnabled = false;
  previewRun.clear();
  setState('disconnecting', '');
  tun.remote = null;
  for (const proxy of browserProxies) proxy.disconnect();
  keepAlive.destroy();
  const waits = [opsHandle.disconnect(), streamMod.stopFec()];
  for (const t of [tun, bulk, desk]) {
    clearTimeout(t.retry);
    if (t.proc) {
      const p = t.proc;
      waits.push(new Promise((resolve) => p.once('close', resolve)));
      p.stdin.end(); p.kill();
    }
  }
  await Promise.all(waits);
  tun.restarts = 0; tun.rtt = null; tun.hist = [];
  setState('idle', '已退出登录');
}
function restartTunnel() {
  backoff = 1000;
  if (tun.proc) tun.proc.kill(); else startTunnel();
  for (const t of [bulk, desk]) if (t.proc) t.proc.kill();
}

// ---------------------------------------------------------------- 旁路 SSH：大文件 / 远程桌面各一条
// 一条 SSH 里所有通道共用一个 TCP 连接，丢包重传和排队大家一起等：
//   - 大文件通道：上传 / 下载 / 截图 / 声音走这条，传文件时终端不卡；断了自动退回主隧道。
//   - 远程桌面通道：noVNC 画面单独走这条。放视频时画面每秒几 MB，和终端挤一条会把按键往返拖到 600 ms+；
//     分开后主隧道只剩 agent / 终端 / 工作台。这条断了桌面暂时打不开，自动重连。
function sideTunnel(name, fwd, maxBackoff) { return { name, fwd, maxBackoff, proc: null, up: false, backoff: 2000 }; }
const bulk = sideTunnel('大文件通道', () => `127.0.0.1:${cfg.local.bulk}:127.0.0.1:${REMOTE.agent}`, 60e3);
// 视频串流（Selkies）的网页和信令也走这条；画面本身走 UDP 纠错通道，不经 SSH（见 stream.js）
const desk = sideTunnel('远程桌面通道', () => `127.0.0.1:${deskAgent}:127.0.0.1:${REMOTE.agent}`, 20e3);
function startSide(t) {
  if (stopping || !tunnelEnabled || t.proc || !tun.remote) return;
  clearTimeout(t.retry);
  const args = sshArgs([
    '-T', '-o', 'ExitOnForwardFailure=yes', ...[].concat(t.fwd()).flatMap((f) => ['-L', f]),
    `${cfg.user}@${cfg.host}`, 'echo up; exec cat >/dev/null',
  ]);
  const p = spawn(SSH_BIN, args, { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, env: sshEnv() });
  t.proc = p;
  p.stdout.on('data', (d) => {
    if (t.up || !String(d).includes('up')) return;
    t.up = true; t.backoff = 2000; log(`${t.name}: up`);
    if (t === bulk && tun.remote) autoPull();
  });
  p.on('close', () => {
    if (t.up) log(`${t.name}: down`);
    t.proc = null; t.up = false;
    if (stopping || !tunnelEnabled) return;
    t.retry = setTimeout(() => startSide(t), t.backoff);
    t.backoff = Math.min(t.backoff * 2, t.maxBackoff);
  });
  p.on('error', () => {});
}
const BULK_PATHS = ['/flow/backup-download', '/fs/upload', '/fs/download', '/clip/image', '/speed'];

// 闲置 30 秒由本机先关（agent 端保活 75 秒），避免复用对端已关的连接
const keepAlive = new http.Agent({ keepAlive: true, maxSockets: 8, timeout: 30e3 });
const isReset = (e) => ['ECONNRESET', 'EPIPE'].includes(e.code) || /socket hang up/.test(e.message);
async function agentReq(p, opts = {}) {
  const at = generation;
  try { return await agentReq1(p, opts, keepAlive); } catch (e) {
    // 复用的连接刚好被对端关掉：GET 换一条新连接重试一次
    if (generation === at && (opts.method || 'GET') === 'GET' && isReset(e)) return agentReq1(p, opts, false);
    throw e;
  }
}
function agentReq1(p, { method = 'GET', body, timeout = 20e3, window = false } = {}, agent) {
  return new Promise((resolve, reject) => {
    if (!tun.remote) return reject(new Error('隧道未连接'));
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const r = http.request({
      host: '127.0.0.1', port: cfg.local.agent, path: p, method, agent, timeout,
      headers: { 'x-vpsc-token': tun.remote.token, ...(window ? { 'x-vpsc-window': '1' } : {}), ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}) },
    }, (res) => {
      let s = ''; res.setEncoding('utf8'); res.on('data', (c) => { s += c; });
      res.on('error', reject);
      res.on('end', () => {
        let j = {}; try { j = JSON.parse(s); } catch { /* 非 JSON */ }
        if (res.statusCode >= 400) {
          const round = body?.action === 'revert-round' && j.pending ? { done: j.done, pending: j.pending, left: j.left } : undefined;
          reject(Object.assign(new Error(j.error || 'HTTP ' + res.statusCode), { status: res.statusCode, round }));
        } else resolve(j);
      });
    });
    r.on('timeout', () => r.destroy(new Error('超时')));
    r.on('error', reject);
    r.end(data);
  });
}
const localNode = require('./node-console.js').controller(STATE_DIR, () => cfg.local.agent, async (route, body) => {
  if (!signer) throw Error('本机窗口签名尚未就绪');
  const review = ['revert','revert-round'].includes(body.action);
  try { return await agentReq(route, { method: 'POST', ...(review && { timeout: 0 }), window: body.action === 'node-weight', body: { ...body, windowProof: signer.sign(body) } }); }
  catch (e) { if (review) throw e; throw Error('这台电脑没收到确认（后台服务可能还没连上）：等几秒再点一次；还不行就到「设置 → 这台电脑」看是不是显示在线'); }
}, localControl ? { callerDir, loop: ED.loop } : null);
// 回环「连接 GitHub」：令牌只在本进程里，不给页面、控制面、节点和执行者（docs/acceptance/loop-github-connect.md）
const github = features.githubConnect && (() => {
  const settings = require('./node-config.js');
  return require('./github-connect.js').githubConnect({ dir: STATE_DIR,
    nodeProxies: () => Object.values(settings.read(STATE_DIR).executors || {}).map((x) => x?.proxy).filter(Boolean),
    git: () => {
      try { return { file: settings.gitBinary() }; }
      catch (e) { const own = require('./git-tool.js').find({ dataDir: STATE_DIR }); if (!own) throw e; return { file: own.git }; }
    },
    checkFolder: (p) => settings.folderRoot(p, STATE_DIR, undefined, ED.loop),
    pickDir: () => require('./node-console.js').pickDir(undefined, undefined, '选一个放 GitHub 项目的文件夹'),
    // 和「添加本地项目」同一条路：编号合法化、重名加 -2、同一路径直接认；设置正在保存时等一下再试
    addProject: async (target, label) => {
      for (let i = 0; ; i++) {
        try { const r = await localNode.action({ action: 'add-project', path: target, label }); return { project: r.added, enabled: r.config?.enabled !== false }; }
        catch (e) { if (i >= 5 || !/设置正在保存/.test(e.message)) throw e; await new Promise((res) => setTimeout(res, 1500)); }
      }
    } });
})();
const backupLocal = features.vpsOps && require('./backup.js'), backupLib = features.vpsOps && require('../remote/backup.js');
const backupDir = () => (ED.product && cfg.current ? cfg.backupDirs?.[cfg.current] : cfg.backupDir) || backupLocal.defaultDir();
let backupStatus = '', backupPull;
function syncBackups() {
  const remote = tun.remote, dir = backupDir();
  if (!remote) return Promise.reject(Error('隧道未连接'));
  if (backupPull) return backupPull.then(syncBackups, syncBackups);
  const check = () => { if (tun.remote !== remote || backupDir() !== dir) throw Error('备份期间服务器或目录已切换'); };
  backupPull = (async () => {
    backupStatus = '正在核对备份';
    const { list, configured } = await agentReq('/flow/backup', { window: true });
    check();
    if (configured) await backupLocal.pull(dir, list, name => {
      check();
      if (!bulk.up) throw Error('等待大文件通道连接后补拉');
      return backupLocal.download(cfg.local.bulk, remote.token, name);
    }, name => { check(); return agentReq('/flow/backup-pulled', { method: 'POST', body: { name }, window: true }); });
    backupStatus = configured ? '已核对本机清单' : '待设置口令';
  })().catch(e => { backupStatus = e.message; throw e; }).finally(() => { backupPull = null; });
  return backupPull;
}
function autoPull() { syncBackups().catch(e => log('备份拉取：' + e.message)); }
if (!localControl) try { backupLib.clean(backupDir()); } catch (e) { backupStatus = '清理本机半包失败：' + e.message; }
if (!localControl) setInterval(() => { if (tun.remote) autoPull(); }, 6 * 3600e3).unref();
let pinging = false;
async function ping() {
  if (ready && tunnelEnabled && !stopping && (!localControl || tun.remote)) {
    try { localNode.ensure(); } catch { log('本机节点未能启动，请检查配置和权限'); }
  }
  if (!tun.remote || pinging) return;
  const at = generation;
  pinging = true;
  const t0 = process.hrtime.bigint();
  try {
    await agentReq('/ping', { timeout: 15e3 });
    if (at !== generation) return;
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    tun.rtt = Math.round(ms); tun.hist.push({ t: Date.now(), ms: tun.rtt }); if (tun.hist.length > 90) tun.hist.shift();
    pingFails = 0; setState('up', '');
  } catch (e) {
    if (at !== generation) return;
    tun.hist.push({ t: Date.now(), ms: null }); if (tun.hist.length > 90) tun.hist.shift();
    // 不在这里杀隧道：传大文件时链路被占满，ping 排队超时是正常的，杀了反而打断传输。
    // 连接真断了由 ssh 的 ServerAlive（10 秒 × 3 次）发现，进程退出后自动重连。
    pingFails++;
    if (tun.state === 'up') setState('up', pingFails >= 2 ? '延迟很高（可能正在传大文件）' : '');
    else setState('connecting', 'agent 无响应：' + e.message + '（VPS 上 vpsc-agent 服务是否在跑？）');
  } finally { pinging = false; }
}
setInterval(ping, 4000);

// ---------------------------------------------------------------- 路由（是否绕开本机 VPN）
const ROUTE_PS1 = path.join(ROOT, 'tools', 'direct-route.ps1');
const route = { iface: null, def: null, direct: null, checkedAt: 0, task: false, last: null, busy: false };
function routeArgs(action, outFile) {
  if (!['status', 'test', 'apply', 'remove', 'install-task', 'remove-task'].includes(action)) throw Error('不支持这个路由操作');
  // direct-route.ps1 只支持 IPv4 的 /32 路由，不把主机名、路径或端口解释为脚本。
  if (typeof cfg.host !== 'string' || !require('node:net').isIPv4(cfg.host)) throw Error('直连路由需要配置 IPv4 地址');
  if (!/^\d{1,5}$/.test(String(cfg.port)) || Number(cfg.port) < 1 || Number(cfg.port) > 65535) throw Error('直连路由端口需要在 1 到 65535 之间');
  const common = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass'];
  const params = ['-Action', action, '-Ip', cfg.host, '-Port', String(Number(cfg.port))];
  if (!outFile && action === 'status') return { args: [...common, '-File', ROUTE_PS1, ...params], env: psEnv() };
  if (action === 'status' || !outFile || /["\r\n\0]/.test(ROUTE_PS1 + outFile)) throw Error('路由脚本参数不对');
  // Start-Process 会把 ArgumentList 拼成一行，路径带空格需保留双引号。外层 -Command 始终是定值。
  const inner = [...common, '-WindowStyle', 'Hidden', '-File', '"' + ROUTE_PS1 + '"', ...params, '-Out', '"' + outFile + '"'].join(' ');
  const elevate = "try { Start-Process -FilePath $env:VPSC_PS -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList $env:VPSC_ROUTE_ARGS -ErrorAction Stop; 'ok' } catch { 'cancel' }";
  return { args: [...common, '-Command', elevate], env: psEnv({ VPSC_PS: PS_EXE, VPSC_ROUTE_ARGS: inner }) };
}
function routeExec({ args, env }, timeout) {
  return new Promise((resolve, reject) => {
    execFile(PS_EXE, args, { timeout, windowsHide: true, env },
      (err, stdout) => err ? reject(Error('路由脚本运行失败或超时')) : resolve(String(stdout).trim()));
  });
}
async function checkRoute() {
  if (!features.vpnRoute || process.platform !== 'win32' || !cfg.host) return;
  try {
    const out = await routeExec(routeArgs('status'), 20e3);
    Object.assign(route, JSON.parse(out), { checkedAt: Date.now(), error: '' });
  } catch (e) { route.error = e.message; }
}
async function routeAction(action) {
  if (!features.vpnRoute || process.platform !== 'win32') throw new Error('只有 Windows 个人版支持直连路由');
  if (route.busy) throw new Error('上一个操作还没完成');
  if (!['test', 'apply', 'remove', 'install-task', 'remove-task'].includes(action)) throw Error('不支持这个路由操作');
  const outFile = path.join(STATE_DIR, 'route-' + action + '.json');
  const request = routeArgs(action, outFile);
  route.busy = true;
  try {
    try { fs.unlinkSync(outFile); } catch (e) { if (e.code !== 'ENOENT') throw Error('旧路由结果文件无法清理'); }
    const out = await routeExec(request, 180e3);
    if (out.endsWith('cancel')) throw new Error('已取消（没有授予管理员权限）');
    let res;
    try { res = JSON.parse(fs.readFileSync(outFile, 'utf8').replace(/^\uFEFF/, '')); } catch { throw new Error('脚本没有返回结果'); }
    route.last = { action, at: Date.now(), res };
    await checkRoute();
    if (action !== 'test') restartTunnel(); // 换了路径，旧 TCP 连接要重建
    return res;
  } finally { route.busy = false; }
}
if (!localControl && features.vpnRoute) setInterval(checkRoute, 60e3);

// ---------------------------------------------------------------- 搬瓦工 KiwiVM 流量（可选）
let kiwi = { at: 0, data: null, error: null };
async function kiwivm(force) {
  const { veid, apiKey } = cfg.kiwivm;
  if (!veid || !apiKey) return { error: 'not_configured' };
  if (!force && Date.now() - kiwi.at < 5 * 60e3) return kiwi;
  try {
    const u = `https://api.64clouds.com/v1/getServiceInfo?veid=${encodeURIComponent(veid)}&api_key=${encodeURIComponent(apiKey)}`;
    const r = await fetch(u, { signal: AbortSignal.timeout(15e3) });
    const j = await r.json();
    if (j.error) throw new Error(j.message || 'KiwiVM error ' + j.error);
    const mul = j.monthly_data_multiplier || 1;
    kiwi = {
      at: Date.now(), error: null,
      data: { used: j.data_counter * mul, total: j.plan_monthly_data * mul, nextReset: j.data_next_reset * 1000, location: j.node_location, plan: j.plan },
    };
  } catch (e) { kiwi = { at: Date.now(), data: kiwi.data, error: String(e.message || e) }; }
  return kiwi;
}

// ---------------------------------------------------------------- 搬瓦工快照（KiwiVM snapshot/list、snapshot/create）
// 接口不给创建时间：本机记一下每次建的时间和备注（snapshots.json），列表里按备注对上；文件名里带时间戳的也认。
// 还原 / 删除会动整台机器，不在这里做，去 KiwiVM 面板。
const KIWI_BASE = process.env.VPSC_KIWI_BASE || 'https://api.64clouds.com'; // 只给测试换成假接口
const SNAP_FILE = path.join(STATE_DIR, 'snapshots.json');
let snapCache = { at: 0, v: null };
async function kiwiCall(method, params = {}) {
  const { veid, apiKey } = cfg.kiwivm;
  if (!veid || !apiKey) throw new Error('还没在设置里填 KiwiVM 的 VEID 和 API KEY');
  const q = new URLSearchParams({ veid, api_key: apiKey, ...params });
  const r = await fetch(`${KIWI_BASE}/v1/${method}?${q}`, { signal: AbortSignal.timeout(20e3) });
  const j = await r.json();
  if (j.error) throw new Error(j.message || 'KiwiVM 返回错误 ' + j.error);
  return j;
}
const snapLog = () => { try { return JSON.parse(fs.readFileSync(SNAP_FILE, 'utf8')); } catch { return []; } };
async function snapshots(force) {
  if (!force && snapCache.v && Date.now() - snapCache.at < 60e3) return snapCache.v;
  const j = await kiwiCall('snapshot/list');
  const mine = snapLog();
  const list = (j.snapshots || []).map((s) => {
    const rec = mine.find((m) => m.description && m.description === s.description);
    const ts = (String(s.fileName || '').match(/(?:^|\D)(1[6-9]\d{8})(?:\D|$)/) || [])[1];
    return {
      fileName: s.fileName, description: s.description || '', size: Number(s.size) || 0, sticky: Boolean(s.sticky),
      purgesIn: Number(s.purgesIn) || 0, os: s.os || '', createdAt: rec ? rec.at : ts ? Number(ts) * 1000 : null,
    };
  }).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  // 建了还没出现在列表里的（KiwiVM 建快照要几分钟）
  const pending = mine.filter((m) => Date.now() - m.at < 30 * 60e3 && !list.some((s) => s.description === m.description));
  snapCache = { at: Date.now(), v: { list, pending: pending.length > 0 } };
  return snapCache.v;
}
async function snapshotCreate(description) {
  const d = String(description || '').replace(/[^\p{L}\p{N} _.:\-/]/gu, '').trim().slice(0, 60) || ('控制台 ' + new Date().toISOString().slice(0, 16));
  const j = await kiwiCall('snapshot/create', { description: d });
  const mine = snapLog().filter((m) => Date.now() - m.at < 400 * 86400e3);
  mine.push({ at: Date.now(), description: d });
  fs.mkdirSync(STATE_DIR, { recursive: true });
  if (!writeJson(SNAP_FILE, mine.slice(-100), undefined, { preserveMode: true })) throw new Error('快照请求已发出，但本机快照记录保存失败');
  snapCache.at = 0;
  log('快照: 已请求', d);
  return { ok: true, msg: `已开始建快照「${d}」，约 5–15 分钟${j.notificationEmail ? '，建好后 KiwiVM 会发邮件到 ' + j.notificationEmail : ''}` };
}

// ---------------------------------------------------------------- 一键诊断（本机这一侧 + VPS 那一侧）
async function httpStatus(port, p, timeout = 8000) {
  const get = (path, cookie) => new Promise((resolve, reject) => {
    const headers = { ...auth.diagnosticHeaders, ...(cookie ? { cookie } : {}) };
    const r = http.get({ host: '127.0.0.1', port, path, timeout, agent: false, headers }, (res) => {
      res.resume(); resolve(res);
    });
    r.on('timeout', () => r.destroy(new Error('超时')));
    r.on('error', reject);
  });
  try {
    const first = await get('/_vpsc/open' + p);
    const cookie = first.headers['set-cookie']?.[0]?.split(';')[0];
    if (first.statusCode !== 302 || !cookie) return first.statusCode;
    return (await get(p, cookie)).statusCode;
  } catch (e) { return e.message; }
}
async function diagnose() {
  const items = [];
  const add = (group, name, ok, detail, hint = '') => items.push({ group, name, ok, detail: String(detail ?? ''), hint });
  const key = expandHome(cfg.identityFile);
  add('本机', '配置', Boolean(cfg.host), cfg.host ? `${cfg.user}@${cfg.host}:${cfg.port}` : '没填服务器地址', '在 config.json 里填 host');
  add('本机', '私钥文件', fs.existsSync(key), key, '检查 config.json 的 identityFile');
  add('本机', '线路', null, route.iface == null ? '检测中' : route.direct ? `直连（${route.iface}）` : `经 VPN（${route.def || '默认路由'}）`);

  add('连接', '主隧道', tun.state === 'up', tun.state === 'up' ? `已连接，往返 ${tun.rtt} ms，重连过 ${tun.restarts} 次` : `${tun.state}${tun.err ? '：' + tun.err : ''}`, '设置页点「重建隧道」；还不行就看本机能不能 ssh 上去');
  add('连接', '大文件通道', bulk.up, bulk.up ? '已连接' : '没连上（上传下载会退回主隧道，能用但会卡终端）', '一般会自己重连，等半分钟');
  add('连接', '远程桌面通道', desk.up, desk.up ? '已连接（桌面画面单独走，不挤终端）' : '没连上（远程桌面暂时打不开）', '一般会自己重连，等半分钟；还不行点「重建隧道」');
  if (!tun.remote) return items;
  const sv = streamMod.state();
  if (!tun.remote.fec) add('连接', '远程桌面视频', null, '服务端还是旧版，只能用兼容模式（noVNC）', '重新部署服务端');
  else if (sv.fec === 'off') add('连接', '视频纠错通道', null, '没开（打开远程桌面时自动启动）');
  else {
    const fresh = sv.rxAgo != null && sv.rxAgo < 15e3;
    add('连接', '视频纠错通道', sv.fec === 'up' ? (fresh ? true : null) : false,
      sv.fec === 'up' ? (fresh ? `画面在到（VPS 发来 ${sv.rxPkts} 个包）` : sv.rxPkts ? '已连接，最近没有画面（桌面没在看时正常）' : '本机已启动，还没收到 VPS 发来的画面') : (sv.err || sv.fec),
      'UDP 60996 不通：VPS 防火墙 / 云厂商安全组放行 UDP 60996；本机或公司网络挡 UDP 时远程桌面会自动用兼容模式');
  }
  const t0 = Date.now();
  try { await agentReq('/ping', { timeout: 10e3 }); add('连接', '管理接口（agent）', true, `${Date.now() - t0} ms`); } catch (e) {
    add('连接', '管理接口（agent）', false, e.message, '本机运行 部署到VPS.cmd 重装服务端');
  }
  const tt = await httpStatus(cfg.local.ttyd, '/');
  add('连接', '网页终端（ttyd）', tt === 200, tt === 200 ? '正常' : tt, 'VPS 上 systemctl --user restart vpsc-ttyd');
  let dst = null;
  try { dst = await agentReq('/desktop'); } catch { /* 下面按没开处理 */ }
  if (dst && dst.xvfb && dst.vnc && dst.web) {
    const v = await httpStatus(cfg.local.novnc, '/viewer.html');
    add('连接', '远程桌面', v === 200 && dst.engine === 'tigervnc', dst.engine === 'tigervnc' ? (v === 200 ? '运行中（TigerVNC）' : '查看页打不开：' + v) : '还是旧引擎 x11vnc', dst.engine === 'tigervnc' ? '本机运行 部署到VPS.cmd' : '远程桌面页「停止桌面」再「启动桌面」');
  } else add('连接', '远程桌面', null, '没有在运行（用的时候再启动）');
  try {
    const r = await agentReq('/diag', { timeout: 60e3 });
    for (const it of r.items) add('VPS', it.name, it.ok, it.detail, it.hint);
  } catch (e) { add('VPS', 'VPS 自检', false, e.message, '本机运行 部署到VPS.cmd 更新服务端'); }
  return items;
}

// ---------------------------------------------------------------- HTTP
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif', '.jpg': 'image/jpeg', '.ico': 'image/x-icon', '.json': 'application/json', '.woff2': 'font/woff2' };
function json(res, code, body) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}
async function readBody(req, byteLimit) {
  let s = '', bytes = 0;
  req.setEncoding('utf8');
  for await (const c of req) {
    s += c;
    if (byteLimit) bytes += Buffer.byteLength(c);
    if (byteLimit ? bytes > byteLimit : s.length > 1e5) throw new Error('too large');
  }
  if (req.vpscGeneration !== generation) throw new Error('服务器已切换，请刷新后重试');
  return s ? JSON.parse(s) : {};
}
async function proxyAgent(req, res, sub, uploadTimer, localBody) {
  const remote = tun.remote;
  if (!remote) return json(res, 503, { error: '隧道未连接' });
  const cli = auth.cli(req);
  const route = sub.split('?')[0];
  if (req.method !== 'GET' && req.method !== 'HEAD' &&
      ['/accounts', '/ai/accounts', '/ai/login', '/ai/current', '/ai/account-reap', '/account-reap', '/ai/account-remove']
        .some(r => route === r || route.startsWith(r + '/'))) {
    if (cli || !auth.authorized(req)) return json(res, 403, { error: '请在控制台窗口操作账号' });
  }
  if (route === '/flow/runs' && !['GET', 'POST'].includes(req.method)) return json(res, 405, { error: '流程操作需要 POST' });
  let data, signed = false, nodeWeight = false, signalReply = false;
  const codeRequest = route === '/flow/code/session' || route === '/flow/code/revert';
  if (req.method === 'POST' && (route === '/flow/file-edit' || codeRequest)) {
    if (cli || !auth.authorized(req)) return json(res, 403, { error: '请在控制台窗口核对并确认' });
    if (!signer) return json(res, 403, { error: '本机窗口签名密钥不可用，请检查配置目录权限并重连' });
    let b;
    try { b = localBody || await readBody(req, 1 << 20); } catch { b = null; }
    if (!b || typeof b !== 'object' || Array.isArray(b)) return json(res, 400, { error: '请求格式不对' });
    if (tun.remote !== remote) return json(res, 409, { error: '隧道已重连，请刷新后重试' });
    // 仍走原来的窗口入口，把文件版本及要写的原文交给目标节点复核。
    b.windowProof = signer.sign(codeRequest ? require('../remote/window-proof.js').codeAction('code-request', route, b)
      : { action: 'file-edit', id: b.id, path: b.path, sha256: b.sha256, text: b.text });
    data = Buffer.from(JSON.stringify(b));
  }
  const checkWrite = ['/flow/config', '/flow/jobs', '/flow/patrol', '/flow/act'].includes(route);
  if (req.method === 'POST' && (checkWrite || route === '/flow/nodes' || route === '/board/ticket' || route === '/board/github' || route === '/board/signals' || route === '/flow/action' || route === '/flow/runs' || route === '/flow/allow' || route === '/flow/feishu-app' || route === '/flow/backup-key' || route === '/flow/chat-auto-switch' || route === '/flow/auto-opt' || route === '/flow/autopick' || route === '/flow/products' || route === '/flow/memory' || route === '/flow/rules' || route === '/flow/lessons' || route === '/flow/loopdata' || route === '/flow/exam' || route === '/flow/gateway' || route === '/flow/idle-sources' || route === '/flow/learn' || route === '/flow/tools' || route === '/ai/account-remove' || route === '/flow/plugins')) {
    let b;
    try { b = localBody || await readBody(req, 1 << 20); }
    catch (e) {
      if (route === '/flow/plugins') return json(res, 400, { error: '插件设置格式不对' });
      if (route === '/flow/idle-sources') return json(res, 400, { error: '取活配置格式不对' });
      if (route === '/flow/feishu-app') return json(res, 400, { error: '飞书配置格式不对' });
      throw e;
    }
    if (tun.remote !== remote) return json(res, 409, { error: '隧道已重连，请刷新后重试' });
    if (b.action === 'node-approve') return json(res, 403, { error: '请在本机窗口核对完整派单后允许开跑' });
    if (b.action === 'shot-file') return json(res, 403, { error: '请在电脑上选择视频，检查通过后再补镜头' });
    if (route === '/flow/nodes') { b.id = b.name; nodeWeight = b.action === 'node-weight'; }
    if (route === '/flow/tools' && String(b.action || '').startsWith('tools-') && !b.id) b.id = String(b.node || 'vps');
    if (route === '/flow/autopick') { b.action = 'autopick'; b.id = 'autopick'; }
    if (route === '/board/github') { b.action = 'github-sync'; b.id = b.repo; }
    if (route === '/board/signals') { b.action = 'signals'; b.id = b.source; }
    signalReply = route === '/board/ticket' && ['signal-reply', 'signal-no-reply'].includes(b.action);
    const protectedWrite = checkWrite && protectedFlowRoute(route, b);
    if (protectedWrite) {
      delete b.windowProof;
      b = { action: 'flow-write', id: route, values: b };
    }
    if (protectedWrite || actionPath(b.action) === route && (b.action !== 'revert' || b.sha256 && !cli) && (route !== '/board/ticket' || b.status === 'done' || signalReply)) {
      if (cli || !auth.authorized(req)) return json(res, 403, { error: '请在控制台窗口核对并确认' });
      if (!signer) return json(res, 403, { error: '本机窗口签名密钥不可用，请检查配置目录权限并重连' });
      if (route === '/flow/tools') {
        delete b.skillFiles;
        delete b.skillManifest;
        if (['tools-install', 'tools-upgrade'].includes(b.action) && b.spec?.kind === 'skill' &&
            (localControl || b.node && b.node !== 'vps')) {
          try { b.skillManifest = await require('../remote/tools-catalog.js').createCatalog().fetchSkillManifest(b.spec); }
          catch { return json(res, 502, { error: '本机未能核对 GitHub 上锁定版本的 Skill 文件清单，请检查连接后重试' }); }
          if (tun.remote !== remote) return json(res, 409, { error: '隧道已重连，请刷新后重试' });
        }
      }
      b.windowProof = signer.sign(b);
      // 旧 agent 对这个路由只会返回 404，不能用旧窗口头执行。
      if (!route.startsWith('/board/') && route !== '/flow/nodes') sub = '/flow/window-action';
      signed = true;
    }
    data = Buffer.from(JSON.stringify(b));
  }
  const headers = { 'x-vpsc-token': remote.token };
  // 窗口已经用会话验证过。只由代理加这个标记，脚本和浏览器自带的同名头都不能代填。
  if ((sub.startsWith('/flow/') || sub.startsWith('/board/')) && (!signed || nodeWeight || signalReply || route === '/board/signals' || route === '/board/github') && !cli) headers['x-vpsc-window'] = '1';
  for (const h of ['content-type', 'content-length']) if (req.headers[h]) headers[h] = req.headers[h];
  if (data) headers['content-length'] = data.length;
  // 声音是一直不结束的流：单独一条连接，不占连接池；也走大文件通道（另一条 SSH），不排在远程桌面画面后面
  const stream = sub.startsWith('/audio');
  const big = bulk.up && (stream || BULK_PATHS.some((b) => sub.startsWith(b)));
  const pr = http.request({ host: '127.0.0.1', port: big ? cfg.local.bulk : cfg.local.agent, path: sub, method: req.method, headers, agent: big || stream ? false : keepAlive }, (pres) => {
    if (signed && pres.statusCode === 404) {
      pres.resume();
      return json(res, 409, { error: 'VPS 服务端还不支持窗口签名，请更新 VPS 服务端并重连' });
    }
    const h = {};
    for (const k of ['content-type', 'content-length', 'content-disposition']) if (pres.headers[k]) h[k] = pres.headers[k];
    h['content-security-policy'] = proxyPolicy;
    h['x-content-type-options'] = 'nosniff';
    h['cache-control'] = 'no-store';
    res.writeHead(pres.statusCode, h);
    if (stream) res.flushHeaders();
    require('stream').pipeline(pres, res, err => { if (err) res.destroy(); });
    // 网页那头断了（关声音、关窗口）：把到 agent 的请求也断掉，VPS 上的 ffmpeg 才会停
    res.on('close', () => { if (!pres.complete) pr.destroy(); });
  });
  pr.on('error', (e) => { if (!res.headersSent) json(res, 502, { error: e.message }); else res.destroy(); });
  // 上传时浏览器可能在 agent 回包前就关闭，及时断开上游，让 agent 回收未完成的临时文件。
  if (uploadTimer) {
    req.on('data', () => uploadTimer.refresh());
    res.once('close', () => { if (!res.writableFinished) pr.destroy(); });
  }
  if (data) pr.end(data);
  else {
    req.once('error', () => pr.destroy());
    req.pipe(pr);
  }
}
let lastSeen = Date.now();
let loopToastAt = 0; // 回环系统通知上次弹的时间：2 秒内只弹一条
const opsHandle = !localControl && require('./ops.js')({
  active: () => ready && tunnelEnabled && !stopping, generation: () => generation, deskAgent, product: ED.product,
  getCfg: () => cfg, saveConfig, sshArgs, SSH_BIN, tun, bulk, agentReq, log, STATE_DIR, expandHome, findBrowser, hostKeys,
});

const streamMod = !localControl && require('./stream.js')({ getCfg: () => cfg, tun, bulk, log, STATE_DIR, agentReq });
const syncMod = !localControl && require('./sync.js')({ getCfg: () => cfg, saveConfig, tun, bulk, log, STATE_DIR, agentReq, fwdProc: opsHandle.fwdProc,
  sign: b => { if (!signer) throw Error('同步管理需要窗口签名，请重连控制台'); return signer.sign(b); } });

// 发行版才有的登录 / 搭建向导接口
const setupHandle = ED.product && !localControl ? require('./setup.js')({
  ED, hostKeys, getCfg: () => cfg, saveConfig, SSH_BIN, log, json, readBody, setTunnelEnabled, tun, renewCaller: auth.renew, isEntered: () => tunnelEnabled,
}) : null;
// 在线更新（发行版、回环版各走各的更新源）
const updater = features.productUpdate && (ED.product || ED.loop) ? require('./update.js')({ ED, log, json, shutdown, closeWindow, getPort: () => cfg.uiPort, tokenDir: callerDir }) : null;
const media = ED.loop && require('./project-media.js').projectMedia({ dir: STATE_DIR, json, readBody,
  useShot: b => agentReq('/flow/window-action', { method: 'POST', body: { ...b, windowProof: signer.sign(b) } }) });

// 本机语音（听写、语音模式）：模型按需下载到数据目录，录音只在本机处理
const voice = features.voice && require('./voice.js').createVoice({ dataDir: STATE_DIR, json, readBody, log });
// 回环萌宠动作包：内置包 + 导入的包（存 <数据>/control/pets，回环里 STATE_DIR 就是 control）；只给本机窗口
const pet = features.loopPet && require('./pet.js').createPet({ dir: path.join(STATE_DIR, 'pets'), json, readBody });

const PRODUCT_ONLY = new Set(['/login.html', '/login.js', '/setup.html', '/wizard.js', '/hostkey.js', '/setup.css']);

async function handle(req, res, u, uploadTimer) {
  const p = u.pathname;
  req.vpscGeneration = generation;

  if (p === '/launch' && req.method === 'GET' && u.searchParams.has('browser')) {
    if (req.headers.host !== auth.hostname + ':' + cfg.uiPort || auth.cli(req)) return json(res, 403, { error: '请从启动器打开窗口' });
    if (auth.authorized(req)) {
      res.writeHead(303, { location: ED.product && !localControl ? '/login.html' : '/', 'cache-control': 'no-store' });
      return res.end();
    }
    // Edge/Chrome 可能先加载页面再收到进程管道里的 cookie。这里不签票、不种 cookie。
    const age = Date.now() - Number(u.searchParams.get('browser'));
    const waiting = age >= 0 && age < 20000;
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...(waiting ? { refresh: '1' } : {}) });
    return res.end(waiting ? '正在连接控制台窗口…' : '窗口会话建立失败，请关闭控制台浏览器后从启动器重开');
  }
  if (p === '/launch') {
    if (req.method !== 'GET' || req.headers.host !== auth.hostname + ':' + cfg.uiPort || !auth.consume(u.searchParams.get('ticket'))) return json(res, 401, { error: '启动链接已失效，请重新打开控制台' });
    res.writeHead(303, { location: ED.product && !localControl ? '/login.html' : '/', 'set-cookie': auth.cookie(), 'referrer-policy': 'no-referrer', 'cache-control': 'no-store' });
    return res.end();
  }
  // 试运行预览只在回环里有（开关只在回环窗口出）；3900 控制台不开这两个入口
  if (ED.loop && (p === '/preview-run' || p.startsWith('/preview-run/'))) {
    return previewRun.serve(req, res, p);
  }
  if (p.startsWith('/api/')) {
    if (p === '/api/hello' && req.headers['x-vpsc-nonce']) {
      const hello = auth.hello(req, ED.APP_VERSION);
      if (hello && req.headers['x-vpsc-action'] === 'open-window') openWindow({ exitWithWindow: false });
      return json(res, hello ? 200 : 401, hello || { error: '实例认证失败' });
    }
    if (!auth.authorized(req)) return json(res, 401, { error: '请从启动器打开窗口，或提供本机调用令牌' });
    if (p === '/api/features') return json(res, 200, features);
    const feature = routeFeature(p);
    if (feature && !features[feature] && (ED.loop || !['setup','vpnRoute','productUpdate'].includes(feature))) return json(res, 404, { error: '没有这个功能' });
    if (voice && p.startsWith('/api/voice/')) {
      if (auth.cli(req)) return json(res, 403, { error: '请在本机窗口里用语音' });
      return voice(req, res, u);
    }
    if (pet && p.startsWith('/api/pet/')) {
      if (auth.cli(req)) return json(res, 403, { error: '请在回环窗口里管理萌宠' });
      return pet(req, res, u);
    }
    if (localControl) {
      if (media && p.startsWith('/api/media/')) {
        if (auth.cli(req)) return json(res, 403, { error: '请在回环窗口查看本机文件' });
        return media(req, res, u);
      }
      if (ED.loop && p.startsWith('/api/vps/') && ['accounts','quotaProbe','usageLocal'].includes(feature)) {
        if (req.method !== 'GET' && req.method !== 'HEAD' && feature === 'accounts' && auth.cli(req)) {
          return json(res, 403, { error: '请在控制台窗口操作账号' });
        }
        return proxyAgent(req, res, p.slice(8) + u.search);
      }
      if (p === '/api/connection') return json(res, 200, { tunnelError: tun.err, serverLabel: '本机' });
      if (p === '/api/vps/flow/link' || p === '/api/flow/link') {
        if (req.method === 'POST' && auth.cli(req)) return json(res, 403, { error: '请在窗口配置工作流桥' });
        return json(res, 200, localFlowLink(req.method === 'POST' ? await readBody(req) : null));
      }
      if (/^\/api\/(?:flow|board)\//.test(p)) return proxyAgent(req, res, p.slice(4) + u.search);
      if (!/^\/api\/(?:vps\/(?:flow|board)\/|update\/)/.test(p) &&
          !['/api/hello','/api/state','/api/local-node','/api/practice-folder','/api/github','/api/preview-run','/api/agy-flow','/api/quit','/api/quit-check','/api/ledger-local','/api/window-ticket','/api/loop-notify'].includes(p))
        return ED.loop ? json(res, 404, { error: '没有这个功能' }) : json(res, 501, { error: '本机版不提供：' + p.slice(5) });
    }
    if (auth.cli(req) && (p.startsWith('/api/setup/') || p.startsWith('/api/update/') || p.startsWith('/api/backup') ||
        p === '/api/connection' || p === '/api/desktop/password' || p === '/api/stream/state')) {
      return json(res, 403, { error: '请从启动器打开控制台窗口' });
    }
    if (p === '/api/window-ticket') return json(res, 403, { error: '请从启动器打开窗口' });
    lastSeen = Date.now();
    if (p === '/api/hello') return json(res, 200, { app: 'vps-console', edition: ED.EDITION, version: ED.APP_VERSION });
    if (p === '/api/state') {
      if (!tunnelEnabled) return json(res, 200, { edition: ED.EDITION, loggedIn: false, tunnel: { state: tun.state } });
      const { agent, ttyd, novnc, stream, workbench } = cfg.local;
      return json(res, 200, {
        edition: ED.EDITION, loggedIn: tunnelEnabled, ...(localControl ? { control: 'local' } : { current: cfg.current || null }), connectionRevision,
        local: { agent, ttyd, novnc, stream, workbench }, workDir: cfg.workDir, vncQuality: cfg.vncQuality,
        kiwiConfigured: Boolean(cfg.kiwivm.veid && cfg.kiwivm.apiKey),
        tunnel: { state: tun.state, ...(localControl && { err: tun.err }), hasError: Boolean(tun.err), restarts: tun.restarts, rtt: tun.rtt,
          hist: tun.hist.map(({ ms }) => ({ ms })), ready: Boolean(tun.remote), desk: desk.up },
        stream: { available: Boolean(tun.remote && tun.remote.fec) },
        route: { iface: route.iface, def: route.def, direct: route.direct, task: route.task, busy: route.busy },
      });
    }
    if (p === '/api/quit-check' && req.method === 'GET') return json(res, 200, await quitCheck());
    if (ED.product && !tunnelEnabled && !p.startsWith('/api/setup/') && !p.startsWith('/api/update/') && p !== '/api/quit') return json(res, 401, { error: '还没登录服务器' });
    if (p === '/api/local-node') {
      if (auth.cli(req)) return json(res, 403, { error: '请在本机控制台窗口操作节点' });
      if (req.method === 'GET') return json(res, 200, localNode.status());
      if (req.method !== 'POST') return json(res, 405, { error: '节点设置需要 POST' });
      if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) return json(res, 415, { error: '节点操作需要窗口 JSON 请求' });
      try { return json(res, 200, await localNode.action(await readBody(req, 1 << 20))); }
      catch (e) { return json(res, e.status || 400, { error: e.message, ...e.round }); }
    }
    if (ED.loop && p === '/api/loop-notify') {
      // 回环窗口在后台时的「做完了 / 等你确认」系统通知（loop-notify.js）。只收窗口发的 JSON，标题正文截短
      if (auth.cli(req)) return json(res, 403, { error: '请在回环窗口操作' });
      if (req.method !== 'POST') return json(res, 405, { error: '通知需要 POST' });
      if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) return json(res, 415, { error: '请用 JSON 格式发送' });
      let b;
      try { b = await readBody(req, 4096); } catch { return json(res, 400, { error: '请求内容格式不对' }); }
      const title = String(b?.title || '').trim().slice(0, 100), body = String(b?.body || '').trim().slice(0, 300);
      if (!title) return json(res, 400, { error: '通知缺标题' });
      if (Date.now() - loopToastAt < 2000) return json(res, 200, { shown: false, busy: true });
      loopToastAt = Date.now();
      return json(res, 200, { shown: await winToast(title, body, (why) => log('系统通知失败', why)) });
    }
    if (ED.loop && p === '/api/preview-run' && req.method === 'POST') {
      if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) return json(res, 415, { error: '请用 JSON 格式发送试运行请求' });
      let body;
      try { body = await readBody(req, 16 * 1024); }
      catch (e) {
        if (e.message === 'too large') return json(res, 413, { error: '请求内容太大' });
        if (e.message.includes('服务器已切换')) return json(res, 409, { error: e.message });
        return json(res, 400, { error: '请求内容格式不对' });
      }
      const cli = auth.cli(req);
      const result = await previewRun.issue(body, {
        readFile: (agentPath) => agentReq(agentPath, { window: !cli }),
        checkFresh: () => req.vpscGeneration === generation,
      });
      return json(res, result.status, result.body);
    }
    if (ED.loop && p === '/api/preview-run') return json(res, 405, { error: '试运行开票需要 POST 请求' });
    if (p === '/api/practice-folder') {
      if (auth.cli(req)) return json(res, 403, { error: '请在本机控制台窗口创建练习文件夹' });
      if (req.method !== 'POST') return json(res, 405, { error: '创建练习文件夹需要 POST' });
      if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) return json(res, 415, { error: '练习文件夹操作需要窗口 JSON 请求' });
      try {
        const pg = require('./playground.js').createPlayground({ dataDir: ED.STATE_DIR });
        let node = null;
        if (localNode) node = await localNode.action({ action: 'add-project', path: pg.path, label: pg.label });
        return json(res, 200, { ...pg, ...(node && { added: node.added, existed: node.existed }) });
      } catch (e) { return json(res, e.status || 400, { error: e.message }); }
    }
    if (p === '/api/github') {
      // 只给本机窗口：脚本、工作流桥带的是本机调用令牌，一律拒绝；POST 要窗口发的 JSON
      if (auth.cli(req)) return json(res, 403, { error: '请在回环窗口里连接 GitHub' });
      if (!github) return json(res, 404, { error: '没有这个功能' });
      const [code, body] = await github.handle(req.method, u.searchParams, () => readBody(req, 64 * 1024), { cli: auth.cli(req), contentType: req.headers['content-type'] || '' });
      return json(res, code, body);
    }
    if (p === '/api/connection' && req.method === 'GET') return json(res, 200, {
      host: cfg.host, user: cfg.user, port: cfg.port, sshConfig: hostKeys?.config, tunnelError: tun.err,
      cloudBase: defaultCloudBase(),
      sshIdentity: hostKeys ? expandHome(cfg.identityFile) : undefined,
      serverLabel: ED.product ? (cfg.profiles || []).find((x) => x.id === cfg.current)?.label : undefined,
    });
    if (p === '/api/backup' && req.method === 'GET') return json(res, 200, { dir: backupDir(), list: backupLib.names(backupDir()), status: backupStatus });
    if (p === '/api/backup/key' && req.method === 'POST') {
      const { pass, confirm } = await readBody(req);
      return proxyAgent(req, res, '/flow/backup-key', null, backupLocal.keyRequest(backupDir(), pass, confirm));
    }
    if (p === '/api/backup/dir' && req.method === 'POST') {
      const { dir } = await readBody(req);
      if (!path.isAbsolute(dir)) return json(res, 400, { error: '请输入本机绝对路径' });
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      saveConfig(ED.product && cfg.current ? { backupDirs: { ...cfg.backupDirs, [cfg.current]: dir } } : { backupDir: dir });
      backupStatus = '';
      return json(res, 200, { ok: true });
    }
    if (p === '/api/backup/pull' && req.method === 'POST') { await syncBackups(); return json(res, 200, { ok: true }); }
    if (p === '/api/stream/state' && req.method === 'GET') {
      const { fec, err, rxAgo } = streamMod.state();
      return json(res, 200, { fec, err, rxAgo });
    }
    if (p === '/api/desktop/password' && req.method === 'GET') return tun.remote ? json(res, 200, { password: tun.remote.vnc || '' }) : json(res, 503, { error: '隧道未连接' });
    if (p === '/api/stream/start' && req.method === 'POST') return json(res, 200, await streamMod.start(await readBody(req)));
    // 同步页只调用下面的业务操作。两端的管理接口都不能由浏览器或脚本直通。
    if (p.startsWith('/api/sync/local/') || p === '/api/vps/sync/api' || p.startsWith('/api/vps/sync/api/'))
      return json(res, 403, { error: '不能直接使用同步管理接口' });
    if (p.startsWith('/api/sync/') && req.method === 'POST' && auth.cli(req))
      return json(res, 403, { error: '请在控制台窗口操作同步设置' });
    if (p === '/api/sync/state') return json(res, 200, syncMod.state());
    if (p === '/api/sync/on' && req.method === 'POST') return json(res, 200, await syncMod.setOn((await readBody(req)).on));
    // 同步页（local/sync-folders.js）
    if (p.startsWith('/api/sync/')) {
      const F = syncMod.folders, q = u.searchParams, post = req.method === 'POST';
      const b = post ? await readBody(req) : {};
      const r = p === '/api/sync/summary' ? await F.summary(syncMod.state())
        : p === '/api/sync/folder' && post ? await (b.id ? (b.remove ? F.remove(b.id) : F.update(b.id, b)) : F.create(b))
        : p === '/api/sync/act' && post ? await (b.a === 'repair' ? F.repair(b.id, b.op) : F.act(b.id, b.a))
        : p === '/api/sync/conflicts' ? await F.conflicts()
        : p === '/api/sync/resolve' && post ? await F.resolveConflict(b)
        : p === '/api/sync/reveal' && post ? await F.reveal(b)
        : p === '/api/sync/versions' ? await F.versions(q.get('id'), q.get('side'))
        : p === '/api/sync/restore' && post ? await F.restore(b.id, b.side, b.items)
        : p === '/api/sync/limits' && post ? await F.setLimits(b)
        : p === '/api/sync/ls' ? await (q.get('side') === 'remote' ? F.lsRemote(q.get('path')) : F.lsLocal(q.get('path')))
        : undefined;
      if (r === undefined) return json(res, 404, { error: 'not found' });
      return json(res, 200, r);
    }
    if (p === '/api/ledger-local' && req.method === 'GET') {
      const opts = await agentReq('/flow/auto-opt');
      if (!opts.localLedger) return json(res, 200, { disabled: true });
      const { collect, projectDir } = require('./ledger.js');
      localLedgerRead ||= collect({ dir: projectDir(ROOT, os.homedir()), stateDir: STATE_DIR }).finally(() => { localLedgerRead = null; });
      try { return json(res, 200, await localLedgerRead); } catch { return json(res, 500, { error: '本机用量汇总失败' }); }
    }
    if (p === '/api/agy-flow') return json(res, 200, await agyFlow(req.method === 'POST' ? await readBody(req) : null));
    if (p === '/api/diag') return json(res, 200, { at: Date.now(), items: await diagnose() });
    if (p === '/api/tunnel/restart' && req.method === 'POST') { restartTunnel(); return json(res, 200, { ok: true }); }
    if (p === '/api/route' && req.method === 'POST') {
      const { action } = await readBody(req);
      try { return json(res, 200, { ok: true, res: await routeAction(action) }); } catch (e) { return json(res, 400, { error: e.message }); }
    }
    if (p === '/api/route/check' && req.method === 'POST') { await checkRoute(); return json(res, 200, route); }
    if (p === '/api/kiwivm') return json(res, 200, await kiwivm(u.searchParams.get('force') === '1'));
    if (p === '/api/snapshots') {
      try {
        if (req.method === 'POST') {
          const b = await readBody(req);
          if (b.action !== 'create') return json(res, 400, { error: 'bad action' });
          return json(res, 200, await snapshotCreate(b.description));
        }
        return json(res, 200, await snapshots(u.searchParams.get('force') === '1'));
      } catch (e) { return json(res, 400 /* 502 会被前端当成隧道断开 */, { error: e.message }); }
    }
    if (p === '/api/config' && req.method === 'POST') {
      const b = await readBody(req);
      const patch = {};
      if (typeof b.workDir === 'string') patch.workDir = b.workDir.trim() || '~';
      if (['auto', 'smooth', 'balanced', 'sharp', 'compat'].includes(b.vncQuality)) patch.vncQuality = b.vncQuality;
      if (b.kiwivm && typeof b.kiwivm === 'object') {
        patch.kiwivm = {};
        if (typeof b.kiwivm.veid === 'string') patch.kiwivm.veid = b.kiwivm.veid.trim();
        if (typeof b.kiwivm.apiKey === 'string' && b.kiwivm.apiKey !== '********') patch.kiwivm.apiKey = b.kiwivm.apiKey.trim();
        kiwi = { at: 0, data: null, error: null };
      }
      saveConfig(patch);
      return json(res, 200, { ok: true });
    }
    if (p === '/api/quit' && req.method === 'POST') { json(res, 200, { ok: true }); return setTimeout(shutdown, 200); }
    if (opsHandle && await opsHandle(p, req, res, { json, readBody })) return;
    if (setupHandle && await setupHandle(p, req, res, u)) return;
    if (updater && await updater.handle(p, req, res)) return;
    if (p.startsWith('/api/vps/')) return proxyAgent(req, res, p.slice(8) + u.search, uploadTimer);
    return json(res, 404, { error: 'not found' });
  }

  // 静态文件（登录页、搭建向导只有发行版有）
  if (!ED.product && PRODUCT_ONLY.has(p)) return json(res, 404, { error: 'not found' });
  if (ED.product && (!auth.authorized(req) || auth.cli(req))) return json(res, 403, { error: '请从启动器打开登录页' });
  let f = path.normalize(path.join(PUB, p === '/' ? 'index.html' : decodeURIComponent(p)));
  // 要带分隔符：只比前缀的话，旁边叫 public-old 之类的目录也能被读到
  if (!f.startsWith(PUB + path.sep)) return json(res, 403, { error: 'forbidden' });
  if (omitted.has('local/public/' + path.relative(PUB, f).split(path.sep).join('/'))) return json(res, 404, { error: '没有这个功能' });
  fs.readFile(f, (err, buf) => {
    if (err) return json(res, 404, { error: 'not found' });
    const headers = { 'content-type': MIME[path.extname(f)] || 'application/octet-stream', 'cache-control': 'no-cache' };
    if (path.extname(f) === '.html') {
      if (ED.loop && path.basename(f) === 'index.html') {
        const html = loopIndex(buf.toString('utf8'), { title: loopBrand.title, omitted });
        buf = Buffer.from(html);
      }
      const host = String(req.headers.host || '').split(':')[0];
      const frameSrc = path.basename(f) === 'index.html'
        ? frameSources({ loop: ED.loop, localControl, features, localPorts: cfg.local, host })
        : ["'self'"];
      const document = windowHtml(buf, { frameSrc });
      headers['content-security-policy'] = document.policy;
      buf = document.body;
    }
    res.writeHead(200, headers);
    res.end(buf);
  });
}

const server = http.createServer((req, res) => {
  let u;
  try { u = new URL(req.url, 'http://x'); } catch { res.shouldKeepAlive = false; return json(res, 400, { error: 'bad url' }); }
  // 本机先接浏览器的请求体，也要让持续有数据的上传越过五分钟。只在鉴权并开始转发后续期。
  const upload = req.method === 'PUT' && u.pathname === '/api/vps/fs/upload';
  const timer = setTimeout(() => { if (!req.complete) req.destroy(); }, upload ? 60e3 : 300e3);
  req.once('close', () => clearTimeout(timer));
  if (!ready || stopping) return json(res, 503, { error: '控制台正在启停' });
  const okHosts = [`${auth.hostname}:${cfg.uiPort}`, `127.0.0.1:${cfg.uiPort}`, `localhost:${cfg.uiPort}`];
  const blocked = checkRequestGuard(req, u.pathname, { okHosts });
  if (blocked) return json(res, blocked.status, { error: blocked.error });
  handle(req, res, u, upload ? timer : null).catch((e) => { if (!res.headersSent) json(res, 500, { error: e.message }); else res.destroy(); });
});
server.requestTimeout = 0; // 收请求头仍用 Node 自带的超时，收请求体由上面按路由计时。

const browserPorts = localControl ? [] : ['ttyd', 'workbench', 'novnc', 'stream'];
const browserProxies = browserPorts.map((service) => require('./browser-proxy.js')({
  async issueTicket(service) {
    const r = await agentReq('/browser-ticket', { method: 'POST', body: { service } });
    if (!r.ticket) throw new Error('请更新 VPS 服务端');
    return r.ticket;
  },
  service, auth, uiPort: cfg.uiPort, port: cfg.local[service], wbPort: cfg.local.workbench,
  upstream() {
    const desktop = service === 'novnc' || service === 'stream';
    return ready && tunnelEnabled && tun.remote && (!desktop || desk.up)
      ? { port: desktop ? deskAgent : cfg.local.agent, token: tun.remote.token, remote: tun.remote } : null;
  },
}));

// ---------------------------------------------------------------- 应用窗口
function findBrowser() {
  const cands = [
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft\\Edge\\Application\\msedge.exe'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Microsoft\\Edge\\Application\\msedge.exe'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
  ];
  if (cfg.browser && cfg.browser !== 'auto') cands.unshift(cfg.browser);
  return cands.find((c) => c && fs.existsSync(c));
}
// 自己的程序窗口（product/window，WebView2）：发行版装在安装目录，个人版用仓库里编好的；config.json 写 "window": "browser" 可强制用浏览器
function findWindowExe() {
  if (cfg.window === 'browser') return null;
  const inst = path.join(path.dirname(ED.ROOT), ED.loop ? loopBrand.window : 'vpsc-ui.exe');
  if ((ED.loop || ED.product) && fs.existsSync(inst)) return inst;
  // 个人版 / 开发目录：用 cargo 编好的那份的副本（直接跑编译输出的话，窗口开着时就重新编不了）
  const built = path.join(ED.ROOT, 'product', 'window', 'target', 'release', 'vpsc-window.exe');
  const copy = path.join(STATE_DIR, 'vpsc-window.exe');
  try {
    const a = fs.statSync(built), b = fs.existsSync(copy) ? fs.statSync(copy) : null;
    if (!b || a.size !== b.size || a.mtimeMs > b.mtimeMs) fs.copyFileSync(built, copy);
  } catch { /* 没编过，或副本正在用（窗口开着），用现有的 */ }
  return fs.existsSync(copy) ? copy : null;
}
const winChildren = new Set();
let ownsWindows = false; // 本进程是带 --open 起来的（关窗口就退），主窗口关过之后置真
// 在线更新前关掉自己的程序窗口（窗口 exe 在安装目录里，开着的话安装包换不了它；更新后会重新开一个）
function closeWindow() { for (const child of winChildren) { try { child.kill(); } catch { /* 已关 */ } } }
function openWindow({ exitWithWindow }) {
  const win = findWindowExe();
  if (win) {
    const t0 = Date.now();
    // 回环窗口让外壳隔离预览框（删掉子框架里的 WebRTC 入口，并告诉界面可以出「试运行脚本」）；老外壳不认识这个参数，会忽略
    const child = spawn(win, ['--url', 'stdin', '--data', path.join(STATE_DIR, 'webview'), '--width', '1480', '--height', '940', ...(ED.loop ? ['--isolate-preview'] : [])], { stdio: ['pipe', 'ignore', 'ignore'], detached: !exitWithWindow }); // guard:ok 图形程序：回环窗口
    child.stdin.on('error', () => { /* 旧窗口退出码 2，由下面改开浏览器 */ });
    child.stdin.end(auth.url(auth.issue()));
    if (!exitWithWindow) child.unref();
    let failed = false;
    winChildren.add(child);
    child.once('close', () => winChildren.delete(child));
    child.on('error', (e) => { failed = true; log('程序窗口打不开，改用浏览器', e.message); openBrowser({ exitWithWindow }); });
    child.on('exit', (code) => {
      if (failed) return;
      // 退出码 3 = WebView2 起不来（系统没有 Edge 内核）→ 退回浏览器应用窗口
      if ((code === 2 || code === 3) && Date.now() - t0 < 15000) { log('WebView2 不可用，改用浏览器窗口'); return openBrowser({ exitWithWindow }); }
      winChildren.delete(child);
      if (exitWithWindow) ownsWindows = true;
      // 随窗口退出时，等最后一个窗口也关了再退；之前先关了主窗口，别的窗口就成了连不上的空壳
      if (ownsWindows && !winChildren.size) { log('窗口已关闭，退出'); shutdown(); }
    });
    return;
  }
  openBrowser({ exitWithWindow });
}
let browserOwner;
function openBrowser({ exitWithWindow }) {
  const exe = findBrowser();
  if (!exe) { log('没找到 Edge/Chrome，请安装浏览器后从启动器重新打开控制台'); return; }
  const t0 = Date.now();
  const origin = 'http://' + auth.hostname + ':' + cfg.uiPort;
  const first = !browserOwner;
  const child = spawn(exe, [
    ...(first ? ['--remote-debugging-pipe'] : []),
    `--app=${origin}/launch?browser=${t0}`, `--user-data-dir=${path.join(STATE_DIR, 'browser')}`,
    '--window-size=1480,940', '--no-first-run', '--no-default-browser-check', '--disable-features=Translate',
  ], { stdio: first ? ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] : 'ignore', windowsHide: false, detached: !exitWithWindow });
  if (first) {
    browserOwner = child;
    // Chromium 的匿名管道 3/4，只给启动的浏览器设置该回环域名的会话，不开放调试端口。
    const input = child.stdio[3];
    input.on('error', (e) => log('浏览器会话通道失败：' + e.message));
    child.stdio[4].resume();
    child.once('close', () => { if (browserOwner === child) browserOwner = null; });
  }
  const cookie = auth.browserCookie(origin);
  browserOwner.stdio[3].write(JSON.stringify({ id: 1, method: 'Storage.setCookies', params: { cookies: [cookie] } }) + '\0');
  child.on('error', (e) => log('浏览器窗口打不开：' + e.message));
  if (!exitWithWindow) child.unref();
  child.on('exit', () => {
    // 独立 profile 下，窗口进程退出 = 窗口关了；几秒内就退出说明是交给了已开的窗口
    if (exitWithWindow && (localControl && first || Date.now() - t0 > 5000)) { log('窗口已关闭，退出'); shutdown(); }
  });
}

function shutdown() {
  if (stopping) return;
  stopping = true;
  previewRun.clear();
  for (const proxy of browserProxies) { proxy.disconnect(); proxy.server.close(); }
  if (localControl) {
    clearTimeout(tun.retry);
    localNode.stop();
    if (tun.proc?.pid) platform.killTree(tun.proc.pid);
  } else {
    opsHandle.disconnect();
    streamMod.stopFec();
    syncMod.stop();
  }
  if (!localControl) for (const p of [tun.proc, bulk.proc, desk.proc]) if (p) { try { p.stdin.end(); p.kill(); } catch { /* 已退 */ } }
  server.close();
  // 正在克隆 GitHub 仓库：结束 Git（它的环境里带着令牌）并删掉半截目录，最多等 5 秒
  const cloneStopped = github ? Promise.race([github.stop().catch(() => {}), new Promise((r) => setTimeout(r, 5000))]) : Promise.resolve();
  cloneStopped.then(() => setTimeout(() => process.exit(0), 300));
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// ---------------------------------------------------------------- 退出 / 在线更新前提示
// 会被打断的单和会错过的定时任务。控制面在本机（回环）：所有在跑 / 排队的单和开着的定时任务都受影响；
// 控制面在 VPS（发行版）：VPS 上的单和定时任务照常，只有正在本机节点上跑的单会断。
async function quitCheck() {
  const out = { control: localControl ? 'local' : 'vps', jobs: [], scheds: [], ...(github?.cloning() && { clone: github.cloning() }) };
  const live = localControl || tunnelEnabled ? await agentReq('/flow/live', { timeout: 4000 }).catch(() => null) : null;
  if (localControl) {
    if (!live) return { ...out, unknown: true };
    return { ...out, jobs: live.jobs || [], scheds: live.scheds || [] };
  }
  let running = [];
  try { running = localNode.status().running || []; } catch { /* 没配本机节点 */ }
  const byId = new Map(((live && live.jobs) || []).map((j) => [j.id, j]));
  out.jobs = running.map((k) => byId.get(k.id) || { id: k.id, title: '', status: 'running', node: 'local' });
  return out;
}

// ---------------------------------------------------------------- 启动（单实例）
const wantOpen = process.argv.includes('--open') && !process.argv.includes('--no-open');
server.on('error', async (e) => {
  if (e.code !== 'EADDRINUSE') throw e;
  try {
    await auth.existing(wantOpen);
    log(wantOpen ? '已通知现有控制台打开窗口' : '控制台已经在运行');
    return setTimeout(() => process.exit(0), 1500);
  } catch (err) {
    // 连上了但没回话 = 我们自己的实例还在启动（Windows 上设文件权限要十几秒），别报「被别的程序占用」，也不再多开窗口
    if (err?.name === 'TimeoutError') { log('控制台正在启动，窗口马上出来'); return setTimeout(() => process.exit(0), 300); }
  }
  console.error(`端口 ${cfg.uiPort} 被别的程序占用，改 config.json 的 uiPort`);
  process.exit(1);
});
server.listen(cfg.uiPort, '127.0.0.1', async () => {
  // 四个浏览器入口必须全由本进程占有，才允许启动窗口或隧道。
  try {
    await Promise.all(browserProxies.map(({ server: proxy }, i) => new Promise((resolve, reject) => {
      proxy.once('error', reject);
      proxy.listen(cfg.local[browserPorts[i]], '127.0.0.1', resolve);
    })));
  } catch (e) { console.error('浏览器入口启动失败：', e.message); process.exit(1); }
  // 回环：先把窗口开出来再做本机登记（Windows 上每步设权限都起 PowerShell，合起来十几秒，窗口迟迟不出会被当成没点上、反复点）
  const early = wantOpen && localControl;
  if (early) openWindow({ exitWithWindow: true });
  if (localControl) {
    try {
      signer = windowSigner(ED.CONTROL_DIR);
      localNode.bootstrap(auth.diagnosticHeaders['x-vpsc-caller'], signer);
      startControl();
    } catch (e) { setState('down', '本机控制面启动失败：' + e.message); }
  } else opsHandle.migrateRules();
  ready = true;
  if (!localControl) {
    log(`VPS 控制台（${ED.product ? '发行版，数据在 ' + ED.DATA_DIR : '个人版'}）：http://127.0.0.1:${cfg.uiPort}/  目标 ${cfg.user}@${cfg.host}`);
    startTunnel();
    checkRoute();
  }
  if (wantOpen && !early) openWindow({ exitWithWindow: true });
});
