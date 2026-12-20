#!/usr/bin/env node
'use strict';
// ============================================================================
// vps-console agent（跑在 VPS 上，零依赖，Node 18+）
//
// 只监听 127.0.0.1，本机通过 SSH 隧道访问。每个请求都要带 x-vpsc-token，
// 并且拒绝任何带 Origin 头的请求（浏览器跨站请求一律挡掉，只认本机程序转发）。
//
// 提供：账号槽位 / Claude 余量 / 服务器资源 / tmux 会话 / 远程桌面开关 / 文件
// ============================================================================
require('./abort-timeout.js'); // Node 18 AbortSignal.timeout 退出时空转的规避，先于其它模块
const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');

// 启动时固定入口摘要，不能每次体检时把磁盘上刚替换的新文件误作当前运行版本。
const agentBuild = crypto.createHash('sha256').update(fs.readFileSync(path.join(__dirname, 'agent.js'), 'utf8').replace(/\r\n/g, '\n')).digest('hex');
const HOME = os.homedir();
const PORT = Number(process.env.VPSC_AGENT_PORT) || 7690;
const platform = require('./platform/index.js');
const CONF_DIR = process.env.VPSC_CONF_DIR || platform.confDir(HOME);
const localControl = process.env.VPSC_LOCAL_CONTROL === '1';
const edition = process.env.VPSC_EDITION || 'personal';
const loop = edition === 'loop', { enabled, routeFeature } = require('./features.js');
const features = enabled(edition);
const { checkKeyWrite, checkFeishuFile } = require('./window-proof.js');
const { checkRootCauseFile } = require('./flow-rootcause.js');
const { redactStyle } = require('./flow-private-output.js');
const cloudAccountMod = require('./cloud-account.js');
if (localControl) platform.privateDir(CONF_DIR);
else fs.mkdirSync(CONF_DIR, { recursive: true, mode: 0o700 });
// 先发布完整文件；多个进程同时启动时只用第一个写入的值。
function bootstrap(name, generate) {
  const file = path.join(CONF_DIR, name);
  if (!fs.existsSync(file)) {
    try { platform.privateWrite(file, generate(), { exclusive: true }); }
    catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
  return file;
}
const random = bytes => crypto.randomBytes(bytes).toString('hex');
const readSecret = file => (localControl ? platform.privateRead(file) : fs.readFileSync(file, 'utf8')).trim();
const TOKEN = readSecret(bootstrap('token', () => {
  // local.json 和 token 是同一个口令的两份记录。只丢一份时沿用已发布的值。
  try {
    const { token } = JSON.parse(platform.privateRead(path.join(CONF_DIR, 'local.json')));
    if (typeof token !== 'string' || !/^[a-f0-9]{48}$/.test(token)) throw Error('控制面配置里的令牌无效');
    return token;
  } catch (e) { if (e.code !== 'ENOENT') throw e; }
  return random(24);
}));
const MCP_TOKEN = readSecret(bootstrap('flow-mcp.token', () => random(32)));
bootstrap('local.json', () => {
  const existing = (name, length) => {
    try { return fs.readFileSync(path.join(CONF_DIR, name), 'utf8').trim(); }
    catch (e) { if (e.code !== 'ENOENT') throw e; return random(length / 2); }
  };
  return JSON.stringify({ token: TOKEN, vnc: existing('vnc.pass', 8), fec: existing('fec.key', 20),
    agentPort: PORT, ttydPort: 7681, novncPort: 6080, streamPort: 6081, fecPort: 60996 }) + '\n';
});
const gate = !localControl && require('./gate.js');
const gateKey = gate && gate.loadKey(CONF_DIR);
const DESKTOP = process.env.VPSC_DESKTOP_SCRIPT || path.join(HOME, 'vps-console', 'desktop.sh');
const PASTE_DIR = path.join(HOME, '.cache', 'vpsc', 'paste'); // 粘贴的截图放这里，3 天后自动清
const DISPLAY = ':1';
const NAME_RE = /^[A-Za-z0-9_-]{1,40}$/;
const SKIP_SLOTS = new Set(['test', 'tmp', 'code-ui']); // code-ui = CloudCLI 的数据目录 ~/.claude-code-ui，不是账号
const USAGE_MIN_INTERVAL = 60e3;   // 同一账号最快 60 秒查一次，别把接口当心跳
const USAGE_FORCE_INTERVAL = 15e3; // 手动刷新也至少隔 15 秒
const UPLOAD_PREFIX = '.vpsc-upload-';

if (!localControl) process.env.PATH = [path.join(HOME, '.local/bin'), path.join(HOME, 'bin'), process.env.PATH].join(':');

// ---------------------------------------------------------------- 小工具
function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { windowsHide: true, timeout: 20e3, maxBuffer: 4 << 20, ...opts }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout), stderr: String(stderr), err });
    });
  });
}
async function readJson(p) {
  try { return JSON.parse(await fsp.readFile(p, 'utf8')); } catch { return null; }
}
function send(res, code, body) {
  const s = JSON.stringify(body);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(s);
}
// 先打开再发 200，能列出却不能读的文件正常返回 403。传输中断由 pipeline 收尾并交给路由统一处理。
async function download(res, file, headers = {}) {
  let fh;
  try {
    fh = await fsp.open(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0));
    const st = await fh.stat();
    if (!st.isFile()) return send(res, 400, { error: '不是文件' });
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': st.size, ...headers });
    await require('stream/promises').pipeline(fh.createReadStream(), res);
  } catch (e) {
    if (!res.headersSent && ['EACCES', 'EPERM'].includes(e.code)) return send(res, 403, { error: '没有读取这个文件的权限' });
    throw e;
  } finally { await fh?.close(); }
}
async function readRawBody(req, limit) {
  const chunks = []; let n = 0;
  for await (const c of req) { n += c.length; if (n > limit) throw Object.assign(new Error('图片超过 5 MB，缩小后再附'), { status: 413 }); chunks.push(c); }
  return Buffer.concat(chunks);
}
async function readBody(req, limit = 1 << 20) {
  const chunks = []; let n = 0;
  for await (const c of req) { n += c.length; if (n > limit) throw new Error('body too large'); chunks.push(c); }
  const t = Buffer.concat(chunks).toString('utf8');
  return t ? JSON.parse(t) : {};
}
function safeEq(a, b) {
  const x = Buffer.from(String(a)); const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// ---------------------------------------------------------------- 账号槽位
// 与 ~/bin/cc 同一套约定：default = ~/.claude + ~/.claude.json；其它 = ~/.claude-<名>
function slotPaths(slot) {
  if (slot === 'default') {
    return {
      dir: path.join(HOME, '.claude'),
      json: [path.join(HOME, '.claude.json'), path.join(HOME, '.claude', '.claude.json')],
      cred: path.join(HOME, '.claude', '.credentials.json'),
    };
  }
  const d = path.join(HOME, '.claude-' + slot);
  return { dir: d, json: [path.join(d, '.claude.json')], cred: path.join(d, '.credentials.json') };
}
function listSlotNames() {
  const names = ['default'];
  for (const e of fs.readdirSync(HOME, { withFileTypes: true })) {
    if (!e.isDirectory() || !e.name.startsWith('.claude-')) continue;
    const n = e.name.slice(8);
    if (NAME_RE.test(n) && !SKIP_SLOTS.has(n)) names.push(n);
  }
  return names;
}
async function slotInfo(slot) {
  const p = slotPaths(slot);
  let cfg = null;
  for (const j of p.json) { cfg = await readJson(j); if (cfg) break; }
  const cred = (await readJson(p.cred)) || {};
  const o = cred.claudeAiOauth || {};
  const a = (cfg && cfg.oauthAccount) || {};
  return {
    slot,
    dir: p.dir.replace(HOME, '~'),
    loggedIn: Boolean(o.accessToken && (loop || a.emailAddress)),
    ...(loop && { current: ai.current('claude') === slot }),
    email: a.emailAddress || null,
    name: a.displayName || a.fullName || null,
    org: a.organizationName || null,
    subscription: o.subscriptionType || null,
    tier: o.rateLimitTier || null,
    tokenExpiresAt: o.expiresAt || null,
    refreshExpiresAt: o.refreshTokenExpiresAt || null,
    extraUsage: a.hasExtraUsageEnabled ?? null,
  };
}

// ---------------------------------------------------------------- 余量
// 只读查询官方用量接口。不做 token 刷新：刷新会轮换 refresh token，
// 和正在跑的 claude 抢着刷就会把对方顶掉。token 过期时等 claude 自己刷新。
const usageCache = new Map(), usageGeneration = new Map(), usageRunning = new Map();
function clearClaudeQuota(slot) {
  usageCache.delete(slot);
  usageGeneration.set(slot, Symbol());
}
// 和 ai.js 的 quota 同一套：同一账号同一时刻只查一次，后到的共用（标 shared）；
// stale 是挑号可接受的缓存年龄，缓存没超过它就先用、后台重查（查失败的缓存不这样用）。
async function usage(slot, force, { stale = 0 } = {}) {
  const now = Date.now();
  const generation = usageGeneration.get(slot);
  const c = usageCache.get(slot);
  if (c && (now - c.at < (force ? USAGE_FORCE_INTERVAL : USAGE_MIN_INTERVAL))) return { ...c, cached: true };
  const running = usageRunning.get(slot);
  const joinable = Boolean(running) && running.generation === generation;
  if (stale && c?.data && !c.error && now - c.at < stale) {
    if (!joinable) startUsage(slot, generation).catch(() => { /* 后台重查失败：下次照常查 */ });
    return { ...c, cached: true };
  }
  if (joinable) return { ...await running.promise, shared: true };
  return startUsage(slot, generation);
}
function startUsage(slot, generation) {
  const entry = { generation, promise: queryUsage(slot, generation) };
  usageRunning.set(slot, entry);
  entry.promise.finally(() => { if (usageRunning.get(slot) === entry) usageRunning.delete(slot); }).catch(() => {});
  return entry.promise;
}
async function queryUsage(slot, generation) {
  const now = Date.now();
  const cred = (await readJson(slotPaths(slot).cred)) || {};
  const o = cred.claudeAiOauth || {};
  let out;
  if (!o.accessToken) out = { at: now, error: 'not_logged_in' };
  else if (o.expiresAt && o.expiresAt < now) out = { at: now, error: 'token_expired', expiresAt: o.expiresAt };
  else {
    let slotProxy = '';
    try {
      const nc = require('../local/node-config.js');
      slotProxy = nc.executorProxy(nc.read(CONF_DIR), 'claude', slot);
    } catch { /* 纯 VPS 远端部署无 local/node-config.js，直接直连 */ }
    out = await require('./claude-quota.js')(o.accessToken, now, { configDir: slotPaths(slot).dir, ...(slotProxy && { proxy: slotProxy }) });
  }
  if (usageGeneration.get(slot) === generation && (slot === 'default' || fs.existsSync(slotPaths(slot).dir))) usageCache.set(slot, out);
  return out;
}

// ---------------------------------------------------------------- 资源
// Claude Code 版本号：看 claude 命令链到哪个文件，不执行 claude。
// 11-25 从 agent 调 claude 子命令时账号凭证被清空过，所以 agent 一律不跑 claude（升级按钮是用户自己点的例外）
async function claudeVersion() {
  for (const p of [path.join(HOME, '.local/bin/claude'), '/usr/local/bin/claude', '/usr/bin/claude']) {
    let real; try { real = await fsp.realpath(p); } catch { continue; }
    const m = /\/versions\/(\d+\.\d+\.\d+[^/]*)$/.exec(real); // 原生安装版：~/.local/share/claude/versions/2.1.332
    if (m) return m[1];
    try { return JSON.parse(await fsp.readFile(path.join(path.dirname(real), 'package.json'), 'utf8')).version || ''; } // npm 版
    catch { return ''; }
  }
  return '';
}
function meminfo() {
  const m = {};
  for (const l of fs.readFileSync('/proc/meminfo', 'utf8').split('\n')) {
    const k = l.match(/^(\w+):\s+(\d+)/); if (k) m[k[1]] = Number(k[2]) * 1024;
  }
  return m;
}
let lastNet = null;
function netRate() {
  let rx = 0, tx = 0;
  for (const l of fs.readFileSync('/proc/net/dev', 'utf8').split('\n').slice(2)) {
    const f = l.trim().split(/[:\s]+/); if (!f[0] || f[0] === 'lo' || f[0].startsWith('docker') || f[0].startsWith('veth')) continue;
    rx += Number(f[1]); tx += Number(f[9]);
  }
  const now = Date.now(); let rate = null;
  if (lastNet && now > lastNet.t) {
    const dt = (now - lastNet.t) / 1000;
    rate = { rx: Math.max(0, (rx - lastNet.rx) / dt), tx: Math.max(0, (tx - lastNet.tx) / dt) };
  }
  lastNet = { t: now, rx, tx };
  return { rx, tx, rate };
}
let lastCpu = null;
function cpuPct() {
  const f = fs.readFileSync('/proc/stat', 'utf8').split('\n')[0].trim().split(/\s+/).slice(1).map(Number);
  const idle = f[3] + (f[4] || 0); const total = f.reduce((a, b) => a + b, 0);
  let pct = null;
  if (lastCpu && total > lastCpu.total) pct = 100 * (1 - (idle - lastCpu.idle) / (total - lastCpu.total));
  lastCpu = { idle, total };
  return pct;
}
async function sys() {
  const m = meminfo();
  const st = await fsp.statfs('/');
  return {
    host: os.hostname(), uptime: os.uptime(), load: os.loadavg(), cpus: os.cpus().length, cpu: cpuPct(),
    mem: { total: m.MemTotal, avail: m.MemAvailable },
    swap: { total: m.SwapTotal, free: m.SwapFree },
    disk: { total: st.blocks * st.bsize, free: st.bavail * st.bsize },
    net: netRate(),
    desktop: await desktopStatus(),
  };
}

// ---------------------------------------------------------------- tmux
function tmuxEnv(s) {
  const o = {};
  for (const l of String(s).split('\n')) { const i = l.indexOf('='); if (i > 0 && l.startsWith('VPSC_')) o[l.slice(0, i)] = l.slice(i + 1).trim(); }
  return o;
}
// 协同会话（term.sh team）里某一格的 pane id；pane = claude / codex / agy
async function teamPane(name, pane) {
  if (!['claude', 'codex', 'agy'].includes(pane)) throw Object.assign(new Error('bad pane'), { status: 400 });
  const env = tmuxEnv((await run('tmux', ['show-environment', '-t', '=' + name])).stdout);
  const id = env['VPSC_PANE_' + pane];
  if (!/^%\d+$/.test(id || '')) throw Object.assign(new Error('这个会话不是协同会话'), { status: 400 });
  return id;
}
// 终端里出现过的网址（最新的在前）。反重力这类全屏程序会把长链接按屏宽拆成几行自己画，
// tmux 的 -J 也接不回来：链接写到行尾时，把后面同一列开始、整行无空格的续行拼上
const URL_CH = /^[\w\-.~:/?#[\]@!$&'()*+,;=%]+$/;
async function tmuxLinks(name) {
  const env = tmuxEnv((await run('tmux', ['show-environment', '-t', '=' + name])).stdout);
  const targets = env.VPSC_AGENT === 'team'
    ? ['claude', 'codex', 'agy'].map((k) => env['VPSC_PANE_' + k]).filter((id) => /^%\d+$/.test(id || ''))
    : [`=${name}:`];
  const found = [];
  for (const t of targets) {
    const r = await run('tmux', ['capture-pane', '-p', '-J', '-S', '-1000', '-t', t]);
    if (r.code !== 0) { if (targets.length === 1) throw Object.assign(new Error('会话不存在'), { status: 404 }); continue; }
    const lines = r.stdout.split('\n');
    const indent = (s) => s.length - s.trimStart().length;
    for (let i = 0; i < lines.length; i++) {
      const re = /https?:\/\/[^\s'"<>`]+/g;
      let m;
      while ((m = re.exec(lines[i]))) {
        let url = m[0];
        const atEnd = m.index + url.length >= lines[i].trimEnd().length;
        // 续行：和链接开头同一列开始、整行没有空格、不是另一个链接。不要求写满一行——
        // 反重力有时在 = & 这类断点处提前换行（11-26：验证链接 plt= 后就折了）
        if (atEnd) {
          for (let j = i + 1; j < lines.length; j++) {
            const s = lines[j].trim();
            if (!s || !URL_CH.test(s) || /^https?:\/\//.test(s) || indent(lines[j]) !== m.index) break;
            url += s; i = j;
          }
        }
        found.push(url.replace(/[.,;:)\]}>'"]+$/, ''));
      }
    }
  }
  return [...new Set(found.reverse())].slice(0, 8);
}
async function tmuxList() {
  const r = await run('tmux', ['list-sessions', '-F', '#{session_name}\t#{session_windows}\t#{session_attached}\t#{session_created}\t#{session_activity}']);
  if (r.code !== 0) return [];
  const out = [];
  for (const l of r.stdout.trim().split('\n')) {
    if (!l) continue;
    const [name, windows, attached, created, activity] = l.split('\t');
    const env = tmuxEnv((await run('tmux', ['show-environment', '-t', '=' + name])).stdout);
    out.push({ name, windows: +windows, attached: +attached, created: +created * 1000, activity: +activity * 1000, slot: env.VPSC_SLOT || null,
      agent: env.VPSC_AGENT || (env.VPSC_SLOT ? 'claude' : null) });
  }
  return out;
}

const idlePatrol = !localControl && features.term && require('./tmux-idle.js')({ CONF_DIR, run });
if (idlePatrol) setInterval(() => idlePatrol.tick().catch(() => console.error('闲置终端巡查失败')), 30 * 60e3).unref();

// ---------------------------------------------------------------- 远程桌面
async function desktopStatus() {
  const r = await run('pgrep', ['-x', '-l', 'Xvfb|Xvnc|Xtigervnc|x11vnc|websockify|xfwm4']);
  const names = new Set(r.stdout.split('\n').map((l) => l.split(' ')[1]).filter(Boolean));
  // websockify 是 python 进程，-x 匹配不到时再按命令行找一次
  if (!names.has('websockify')) { const w = await run('pgrep', ['-f', 'websockify']); if (w.code === 0) names.add('websockify'); }
  const tiger = names.has('Xvnc') || names.has('Xtigervnc');
  // xvfb 这个键名沿用旧版（= 显示服务在跑），engine 告诉界面能不能按窗口改分辨率
  return {
    xvfb: tiger || names.has('Xvfb'), wm: names.has('xfwm4'), vnc: tiger || names.has('x11vnc'), web: names.has('websockify'),
    engine: tiger ? 'tigervnc' : names.has('x11vnc') ? 'x11vnc' : null,
    stream: streamStatus(),
  };
}
// 视频串流（Selkies + 纠错，见 desktop.sh）：装没装、在不在跑、当前档位
const STREAM = {
  py: '/opt/selkies/bin/python3', fec: path.join(HOME, 'vps-console', 'fec', 'speederv2'),
  fecExe: path.join(HOME, 'vps-console', 'fec', 'speederv2_wepoll.exe'), key: path.join(CONF_DIR, 'fec.key'),
  dir: path.join(HOME, 'vps-console', 'stream'),
};
function pidAlive(name, mark) {
  try {
    const pid = fs.readFileSync(path.join(STREAM.dir, name + '.pid'), 'utf8').trim();
    return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ').includes(mark);
  } catch { return false; }
}
function streamStatus() {
  const installed = [STREAM.py, STREAM.fec, STREAM.key].every((f) => fs.existsSync(f));
  let tier = null;
  try { [tier] = fs.readFileSync(path.join(STREAM.dir, 'tier'), 'utf8').trim().split(' '); } catch { /* 没开 */ }
  return { installed, running: pidAlive('selkies', '-m selkies'), fec: pidAlive('fec', STREAM.fec), tier };
}

// ---------------------------------------------------------------- 诊断（VPS 这一侧）
// 每项：{ name, ok: true/false/null(仅信息), detail, hint }
async function diag() {
  const out = [];
  const add = (name, ok, detail, hint = '') => out.push({ name, ok, detail: String(detail || ''), hint });
  const has = async (b) => (await run('sh', ['-c', `command -v ${b}`])).code === 0;

  for (const [s, label] of [['vpsc-agent', '管理接口'], ['vpsc-ttyd', '网页终端']]) {
    const r = await run('systemctl', ['--user', 'is-active', s]);
    add(`${label}服务（${s}）`, r.stdout.trim() === 'active', r.stdout.trim(), `systemctl --user restart ${s}`);
  }
  out.push(...await require('./ops.js').networkHealth(run));

  const st = await fsp.statfs('/');
  const freePct = Math.round(st.bavail / st.blocks * 100);
  add('磁盘剩余', freePct >= 10, `${(st.bavail * st.bsize / 2 ** 30).toFixed(1)} GB（${freePct}%）`, '低于 10%：清理 ~/.cache、docker 镜像或日志');
  const m = meminfo();
  add('可用内存', m.MemAvailable / m.MemTotal >= 0.1, `${Math.round(m.MemAvailable / 2 ** 20)} MB / ${Math.round(m.MemTotal / 2 ** 20)} MB`, '内存紧张：不用远程桌面时停掉它能省约 1 GB');

  const cv = await claudeVersion();
  add('Claude Code', !!cv, cv ? `${cv} (Claude Code)` : '找不到 claude 命令', '在 VPS 上重装 Claude Code');
  const slots = await listSlotNames();
  const infos = await Promise.all(slots.map(slotInfo));
  add('账号', infos.some((a) => a.loggedIn), infos.map((a) => `${a.slot}${a.loggedIn ? '' : '（未登录）'}`).join('、'), '到「Claude 账号」页登录');

  const tools = [['Xvnc', '远程桌面'], ['websockify', '桌面网页'], ['xclip', '截图粘贴'], ['xdotool', '输入框发字'], ['ffmpeg', '远程声音'], ['fcitx5', '远程拼音输入法']];
  const missing = [];
  for (const [b, use] of tools) if (!(await has(b))) missing.push(`${b}（${use}）`);
  add('桌面组件', missing.length === 0, missing.length ? '缺 ' + missing.join('、') : '齐全', '本机运行 部署到VPS.cmd 补装');
  const sk = streamStatus();
  const skMiss = [[STREAM.py, 'Selkies'], [STREAM.fec, '纠错程序'], [STREAM.key, '纠错密钥']].filter(([f]) => !fs.existsSync(f)).map(([, n]) => n);
  add('远程桌面视频', sk.installed, sk.installed ? (sk.running ? `运行中（${sk.tier}）` : '已装（打开远程桌面时启动）') : '缺 ' + skMiss.join('、') + '（远程桌面会用兼容模式）', '重新部署服务端；还缺的话看部署日志里「3b」那一段');
  const w = await wb.status();
  add('工作台（CloudCLI）', w.installed ? null : false, w.installed ? (w.running ? `运行中，${w.mem ?? '?'} MB，主目录 ${w.root}` : '没在运行（进工作台时自动启动）') : '没装', '本机运行 部署到VPS.cmd');
  const pa = await run('pactl', ['info'], { timeout: 5e3 });
  add('声音服务（PulseAudio）', pa.code === 0, pa.code === 0 ? '运行中' : '没有运行', 'systemctl --user enable --now pulseaudio.socket');

  const ntp = await run('timedatectl', ['show', '-p', 'NTPSynchronized', '--value']);
  add('时间同步', ntp.stdout.trim() === 'yes', ntp.stdout.trim() === 'yes' ? '已同步' : '未同步', '时间不准会导致登录和证书出错：sudo timedatectl set-ntp true');

  const { reboot, rebootPkgs, updates, autoUpdates } = await require('./ops.js').updateHealth(run);
  add('待重启', reboot === false, reboot === null ? '未知，无法读取重启标志' : reboot ? '有待重启生效的更新 ' + rebootPkgs : '不需要',
    reboot ? '确认长任务结束后安排维护窗口' : '检查重启标志的读取权限');
  add('安全更新', updates.security === 0, updates.reason || (updates.security ? `${updates.security} 个没装` : '当前索引未列出待装安全更新'),
    updates.reason ? '核对本机软件源和 apt 状态' : '请安排维护窗口安装');
  add('自动安全更新', autoUpdates.ok, autoUpdates.detail, '核对 apt-daily-upgrade 定时器、服务及无人值守更新日志');

  const upSec = Number(fs.readFileSync('/proc/uptime', 'utf8').split(' ')[0]);
  add('开机时长', null, upSec >= 86400 ? `${Math.floor(upSec / 86400)} 天` : `${Math.round(upSec / 3600)} 小时`);
  return out;
}

// ---------------------------------------------------------------- 远程声音
// 采 PulseAudio 默认输出的监听口 → Opus 64kbps → WebM 流，本机网页用 MediaSource 播放。
// 同一时间只留一路：新的连上来就停掉旧的。
let audioProc = null;
function audioStream(req, res) {
  if (audioProc) { try { audioProc.kill('SIGKILL'); } catch { /* 已退 */ } }
  const p = spawn('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-fflags', '+nobuffer', '-flags', 'low_delay',
    '-f', 'pulse', '-fragment_size', '3840', '-i', '@DEFAULT_MONITOR@',
    '-ac', '2', '-ar', '48000',
    '-c:a', 'libopus', '-b:a', '64k', '-application', 'lowdelay', '-frame_duration', '20',
    '-f', 'webm', '-live', '1', '-cluster_time_limit', '100', '-cluster_size_limit', '4096', '-flush_packets', '1',
    'pipe:1',
  ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  audioProc = p;
  let err = ''; p.stderr.on('data', (d) => { err = (err + d).slice(-500); });
  p.on('error', (e) => { if (!res.headersSent) send(res, 500, { error: '没装 ffmpeg：' + e.message }); });
  // 两个 data 监听按注册顺序执行：先写响应头，再写数据
  p.stdout.once('data', () => {
    if (!res.headersSent) res.writeHead(200, { 'content-type': 'audio/webm', 'cache-control': 'no-store' });
  });
  p.stdout.on('data', (d) => { if (res.headersSent) res.write(d); });
  p.on('exit', () => {
    if (audioProc === p) audioProc = null;
    if (!res.headersSent) send(res, 500, { error: '声音采集失败：' + (err.trim() || '未知原因') + '（PulseAudio 没运行？）' });
    else res.end();
  });
  const stop = () => { try { p.kill('SIGKILL'); } catch { /* 已退 */ } };
  req.on('close', stop);
  res.on('close', stop);
}

// ---------------------------------------------------------------- 工作台（CloudCLI），实现在 workbench.js
const bjt = require('./time.js'); // 北京时间格式化（VPS 系统时区不一定是北京）
const wb = !localControl && require('./workbench.js')({ run, CONF_DIR, listSlotNames, slotPaths, slotInfo, usage, tmuxLinks });
const notify = require('./notify.js')({ HOME, CONF_DIR, listSlotNames, slotPaths });
const pushMod = !localControl && require('./push.js')({ CONF_DIR, events: notify.events }); // 手机提醒（飞书 / 企业微信机器人）
const sessions = !localControl && require('./sessions.js')({ HOME, listSlotNames, slotPaths });
let feishu;
function boardSecret(s) {
  if (typeof s !== 'string' || !s) return false;
  const secrets = [TOKEN, MCP_TOKEN, ...(cloudAccountMod.tokensFor?.(CONF_DIR, platform) || [])].filter(Boolean);
  return secrets.some(k => s.includes(k));
}
function redactChat(text) {
  let out = typeof text === 'string' ? text : String(text ?? '');
  for (const key of [TOKEN, MCP_TOKEN]) {
    if (key) out = out.split(key).join('[已打码]');
  }
  out = redactStyle(out);
  return feishu?.redact ? feishu.redact(out) : out;
}
const flow = require('./flow.js')({ HOME, CONF_DIR, localControl, edition, features, boardSecret, getAi: () => ai, getFeishu: () => feishu, usage, listClaude: async () => Promise.all((await listSlotNames()).map(slotInfo)),
  plugins: require('./plugins.js').createRegistry({ dataDir: CONF_DIR, localControl }),
  phoneSession: p => p.startsWith('/flow/code/') ? codeSession : flowChat }); // 服务在下面才建，用的时候再取
// 回环版也有主控对话：本机官方 claude + 用户自己的账号；flow 工具经 --mcp-config 带上（环境变量同 local/server.js 的 bridgeEnv）
const chatLocal = localControl && loop && features.chat ? {
  env: { VPSC_EDITION: edition, VPSC_LOCAL_CONTROL: '1', VPSC_CONF_DIR: CONF_DIR, VPSC_AGENT_PORT: String(PORT) },
  dirs: () => { try { return flow.nodes.describe(flow.cfg().defaultNode).projects.map((x) => x.path); } catch { return []; } },
} : null;
const agyChat = { enabled: features.agyMaster,
  redact: redactChat,
  loggedIn: async slot => (await ai.list('agy', false)).accounts.some(a => (!slot || a.slot === slot) && a.loggedIn && !a.issue) };
const flowChat = (!localControl || chatLocal) && require('./flow-chat.js')({ HOME, CONF_DIR, NAME_RE, agy: agyChat, accounts: flow.accounts, usage: flow.usage, ledger: flow.ledger, size: flow.size, learn: flow.learnChat, auth: { mark: flow.markAuth, ok: flow.authOk }, getCfg: flow.cfg, onReply: (c, m) => feishu.replyReady(c, m), redact: redactChat, local: chatLocal }); // 工作流页的对话框
if (flowChat) { flow.setChatStats(flowChat.pickStats); flow.setChatInspect?.(flowChat.inspect); flow.setChatCompact?.(flowChat.compact); flow.setChatDiag?.(flowChat.diagChats); }
const codeSession = localControl && loop && features.codeMode && chatLocal && require('./code-session.js')({
  HOME, CONF_DIR, NAME_RE,
  codeWindow: require('../local/window-sign.js').codeWindow(CONF_DIR),
  accounts: flow.accounts, usage: flow.usage, ledger: flow.ledger,
  auth: { mark: flow.markAuth, ok: flow.authOk },
  getCfg: flow.cfg, getNodes: () => flow.nodes.list(), nodes: flow.nodes,
  isPhonePaired: flow.isPhonePaired, isPhoneApp: flow.isPhoneApp, onPhoneChange: flow.phoneChanged,
  local: chatLocal, redact: agyChat.redact,
  sideChatAsk: flow.sideChatBtw,
  findSoloJobs: flow.findSoloJobs,
  autoBase: true, // N1：非 Git 文件夹开聊前自动认子项目 + 存底（同派单）
});
if (codeSession) {
  flow.setCodeNeeds?.(codeSession.pendingApprovals);
  flow.setCodeDiag?.(codeSession.diagSessions);
  // 定时任务到点开 Code 会话（2a）：开会话 / 看上一个还在不在跑；会话第一轮结束回报给定时任务
  flow.setCodeSched?.({ open: codeSession.schedOpen, state: codeSession.schedState });
  codeSession.events?.on('sched_turn', (ev) => flow.schedCodeDone?.(ev));
  flow.setCodeSolo?.(codeSession.soloApi);
  codeSession.events?.on('solo_turn', (ev) => flow.soloTurnEnded?.(ev));
  codeSession.events?.on('solo_deleted', (ev) => flow.soloSessionDeleted?.(ev));
  let codeClosed = false;
  const closeCode = () => {
    if (codeClosed) return;
    codeClosed = true;
    try { codeSession.close(); } catch (e) { console.error('停止 Code 会话出错', e); }
  };
  process.once?.('SIGTERM', closeCode);
  process.once?.('SIGINT', closeCode);
  process.once?.('disconnect', closeCode);
}
feishu = require('./feishu-app.js')({ CONF_DIR, flow, board: flow, chat: flowChat, events: notify.events });
if (!localControl || loop) feishu.start(); // 只在控制面收信。未配置或已关闭时不拨号。
const shadow = !localControl && require('./shadow.js')({ listSlotNames, slotPaths }); // 自动存档（影子仓库）：/shadow/*
const syncSt = !localControl && require('./sync.js'); // 文件同步（Syncthing）：/sync/info、/sync/client、/sync/api（签名管理）
const ai = (!localControl || loop) && (features.accounts || features.usageLocal || features.quotaProbe) && require('./ai.js')({ HOME, CONF_DIR, NAME_RE, listSlotNames, slotPaths, flow, loop, features, busyChat: (slot, tool) => flowChat?.accountInUse?.(slot, tool) || codeSession?.accountInUse?.(slot, tool) || '',
  clearClaudeQuota, beat: require('./flow-beat.js')({ CONF_DIR }).beat });
if ((!localControl || loop) && features.accounts) ai.cleanAccountTrash();
// 总调度（主控 Claude / 反重力）额度快用完、用完、恢复时提醒（电脑弹窗 + 飞书）；只提醒不自动切号
const quotaWatch = !localControl && features.quotaProbe && features.accounts && require('./quota-watch.js')({ CONF_DIR, listSlotNames, slotInfo, usage, ai, record: (r) => flow.usage.record(r) });
if (quotaWatch) quotaWatch.start();
if (!localControl) require('./brief.js')({ CONF_DIR, HOME, ledger: flow.ledger, rules: flow.rules }).start(); // 每天 9 点晨报（电脑弹窗 + 飞书）
const opsHandle = !localControl && require('./ops.js')({ run, HOME, wb, NAME_RE, slotPaths, claudeVersion, listSlotNames });

// ---------------------------------------------------------------- 往终端里发文字
// 用 tmux 的缓冲区 + 括号粘贴（paste-buffer -p）：多行文字在 Claude / bash 里都算一次粘贴，不会逐行执行
let sendChain = Promise.resolve();
function tmuxSend(name, text, enter, pane) {
  const job = sendChain.then(async () => {
    const target = pane ? await teamPane(name, pane) : `=${name}:`;
    if (text) {
      await new Promise((resolve, reject) => {
        const p = spawn('tmux', ['load-buffer', '-b', 'vpsc-in', '-'], { windowsHide: true });
        let err = ''; p.stderr.on('data', (d) => { err += d; });
        p.on('error', reject);
        p.on('exit', (c) => (c === 0 ? resolve() : reject(new Error(err.trim() || 'tmux load-buffer 失败'))));
        p.stdin.end(text);
      });
      const r = await run('tmux', ['paste-buffer', '-p', '-d', '-b', 'vpsc-in', '-t', target]);
      if (r.code !== 0) throw Object.assign(new Error(r.stderr.trim() || '会话不存在'), { status: 404 });
    }
    if (enter) {
      // 粘贴和回车分开到：紧跟在粘贴后面的回车，有的程序会当成粘贴内容的一部分
      if (text) await new Promise((r) => setTimeout(r, 150));
      const r = await run('tmux', ['send-keys', '-t', target, 'Enter']);
      if (r.code !== 0) throw Object.assign(new Error(r.stderr.trim() || '会话不存在'), { status: 404 });
    }
  });
  sendChain = job.catch(() => {});
  return job;
}

// ---------------------------------------------------------------- 粘贴截图
const IMG_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };
async function cleanPaste() {
  try {
    for (const f of await fsp.readdir(PASTE_DIR)) {
      const p = path.join(PASTE_DIR, f);
      const st = await fsp.stat(p).catch(() => null);
      if (st && Date.now() - st.mtimeMs > 3 * 86400e3) await fsp.unlink(p).catch(() => {});
    }
  } catch { /* 目录还没有 */ }
}
async function savePaste(req, type, toDesktop) {
  const ext = IMG_EXT[type];
  if (!ext) throw Object.assign(new Error('只支持 png / jpg / webp / gif'), { status: 400 });
  await fsp.mkdir(PASTE_DIR, { recursive: true, mode: 0o700 });
  cleanPaste();
  const name = `img-${bjt.stamp(Date.now())}-${crypto.randomBytes(2).toString('hex')}.${ext}`;
  const file = path.join(PASTE_DIR, name);
  let n = 0;
  await new Promise((resolve, reject) => {
    const w = fs.createWriteStream(file, { flags: 'wx', mode: 0o600 });
    req.on('data', (c) => { n += c.length; if (n > 30 << 20) { req.destroy(); w.destroy(); reject(Object.assign(new Error('图片超过 30 MB'), { status: 413 })); } });
    w.on('error', reject); w.on('finish', resolve); req.on('error', reject); req.pipe(w);
  }).catch(async (e) => { await fsp.unlink(file).catch(() => {}); throw e; });
  if (toDesktop) {
    // 放进远程桌面的剪贴板。xclip 会留在后台提供数据，直到别的程序接管剪贴板
    const st = await desktopStatus();
    if (!st.xvfb) throw Object.assign(new Error('远程桌面没有在运行'), { status: 409 });
    const p = spawn('xclip', ['-selection', 'clipboard', '-t', type, '-i', file], { windowsHide: true, env: { ...process.env, DISPLAY }, stdio: 'ignore', detached: true });
    p.on('error', () => {});
    p.unref();
    await new Promise((r) => setTimeout(r, 200));
  }
  return { ok: true, path: file, size: n };
}
let desktopBusy = false;
async function desktop(action, arg) {
  if (desktopBusy) return { ok: false, error: 'busy' };
  desktopBusy = true;
  try {
    const args = action === 'open' ? ['open', arg] : action === 'stream' ? ['stream', ...arg] : [action];
    const r = await run(DESKTOP, args, { timeout: 90e3 });
    // 退出码 3 = 视频串流没装好，界面据此直接用兼容模式
    return { ok: r.code === 0, code: r.code, out: (r.stdout + r.stderr).slice(-2000) };
  } finally { desktopBusy = false; }
}

// 视频模式的声音开关：Selkies 的网页只听同源消息，控制台没法让它静音，改为在 VPS 上把它采声音的那一路
// （PulseAudio 里叫 pcmflux）静音。PulseAudio 按程序名记住静音，Selkies 重启后照样生效
async function streamSound(on) {
  const find = async () => (await run('pactl', ['list', 'source-outputs'], { timeout: 5e3 })).stdout
    .split(/^Source Output #/m).slice(1).filter((b) => /application\.name = "pcmflux"/.test(b));
  if (typeof on === 'boolean') {
    for (const b of await find()) await run('pactl', ['set-source-output-mute', b.split('\n')[0].trim(), on ? '0' : '1'], { timeout: 5e3 });
  }
  const [blk] = await find();
  // found = false：浏览器还没连上，Selkies 还没开始采声音；界面连上后会再发一次
  return { ok: true, found: Boolean(blk), on: blk ? !/Mute: yes/.test(blk) : null };
}

// 输入框发字（视频串流模式用；noVNC 模式由查看页自己发）：文字放进远程剪贴板，再按 Ctrl+V
async function desktopInput({ text, enter, paste }) {
  const env = { ...process.env, DISPLAY };
  const st = await desktopStatus();
  if (!st.xvfb) throw Object.assign(new Error('远程桌面没有在运行'), { status: 409 });
  if (typeof text === 'string' && text) {
    if (text.length > 100e3) throw Object.assign(new Error('文字太长'), { status: 413 });
    // xclip 留在后台提供剪贴板内容，直到别的程序接管；等它读完输入再按键
    await new Promise((resolve, reject) => {
      const p = spawn('xclip', ['-selection', 'clipboard', '-i'], { windowsHide: true, env, stdio: ['pipe', 'ignore', 'ignore'], detached: true });
      p.on('error', reject);
      p.stdin.end(text, 'utf8', () => setTimeout(resolve, 150));
      p.unref();
    });
    paste = true;
  }
  const keys = [];
  if (paste) keys.push('ctrl+v');
  if (enter) keys.push('Return');
  if (keys.length) {
    const r = await run('xdotool', ['key', '--clearmodifiers', ...keys], { env, timeout: 5e3 });
    if (r.code !== 0) throw new Error('按键没发出去：' + (r.stderr.trim() || r.code));
  }
  return { ok: true };
}

// Xvnc 每秒最多推几帧，运行中直接改（不重启桌面、不断开）。画质档绑帧率：帧越少，放视频时排队越少
async function desktopFps(fps) {
  const n = Math.round(Number(fps));
  if (!(n >= 5 && n <= 60)) return { ok: false, error: 'fps 要在 5–60 之间' };
  const r = await run('vncconfig', ['-display', DISPLAY, '-set', `FrameRate=${n}`], { timeout: 5e3 });
  // vncconfig 设失败也返回 0（只打印 failed，比如桌面是旧版脚本启动的、没放开 FrameRate），所以读回来核对
  const g = await run('vncconfig', ['-display', DISPLAY, '-get', 'FrameRate'], { timeout: 5e3 });
  const now = parseInt(g.stdout, 10);
  if (now === n) return { ok: true, fps: n };
  const why = (r.stderr + r.stdout).trim() || '失败';
  return { ok: false, fps: Number.isFinite(now) ? now : null, error: /failed/.test(why) ? '桌面是旧版启动的，停止再启动桌面后才能调帧率' : why.slice(-300) };
}

// ---------------------------------------------------------------- 文件（限定在 $HOME 内）
async function inHome(p, name = '') {
  const real = await require('./workbench.js').realInside(HOME, p);
  checkRootCauseFile(CONF_DIR, path.join(real, name));
  return real;
}
function validName(n) {
  return typeof n === 'string' && n.length > 0 && n.length <= 255 && n !== '.' && n !== '..' && !/[\/\0]/.test(n);
}
async function cleanOldUploads(base) {
  const cutoff = Date.now() - 86400e3;
  const uid = process.getuid();
  // 只检查这次上传已经固定的目录；链接的目标即使是旧文件也不能碰。
  const entries = await fsp.opendir(base);
  for await (const e of entries) {
    if (!e.name.startsWith(UPLOAD_PREFIX) || !e.isFile()) continue;
    const p = path.join(base, e.name);
    try {
      const st = await fsp.lstat(p);
      if (st.isFile() && st.uid === uid && st.mtimeMs < cutoff) await fsp.unlink(p);
    } catch { /* 并发上传可能已清掉这项，继续处理其余残留。 */ }
  }
}
async function saveUpload(req, dir, name, overwrite, idle) {
  const C = fs.constants;
  // 上传可能很久。固定已校验的目录，避免中途被换成软链接时写入或清理到别处。
  const parent = await fsp.open(dir, C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW);
  try {
    const base = '/proc/self/fd/' + parent.fd;
    checkKeyWrite(await fsp.realpath(CONF_DIR), await inHome(base, name), name);
    await cleanOldUploads(base).catch(() => {}); // 没有列目录权限时，也应允许向可写目录上传。
    const target = path.join(base, name);
    const statTarget = () => fsp.lstat(target).catch((e) => { if (e.code !== 'ENOENT') throw e; });
    // 尽早提示是否覆盖，避免大文件传完才询问；最终仍由 link 仲裁并发创建。
    if (!overwrite && await statTarget()) throw Object.assign(new Error('文件已存在'), { status: 409 });
    const tmp = path.join(base, UPLOAD_PREFIX + crypto.randomUUID());
    const file = await fsp.open(tmp, C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW, 0o600);
    let renamed = false;
    try {
      try {
        for await (const chunk of req) {
          idle.refresh();
          await file.writeFile(chunk);
        }
        let mode = 0o644;
        if (overwrite) {
          const st = await statTarget();
          if (st) {
            if (st.isSymbolicLink()) throw Object.assign(new Error('目标是软链接，不能覆盖'), { status: 400 });
            if (!st.isFile()) throw Object.assign(new Error('只能覆盖普通文件'), { status: 400 });
            await fsp.access(target, C.W_OK);
            mode = st.mode & 0o777;
          }
        }
        await file.chmod(mode);
        await file.sync();
      } finally { await file.close(); }
      checkKeyWrite(await fsp.realpath(CONF_DIR), await inHome(base, name), name);
      if (!req.complete || req.socket.destroyed) throw new Error('上传已中断');
      if (overwrite) {
        await fsp.rename(tmp, target);
        renamed = true;
      } else {
        // link 原子地要求目标不存在，并发上传同名文件时只有一个请求能成功。
        await fsp.link(tmp, target).catch((e) => { if (e.code === 'EEXIST') e.status = 409; throw e; });
      }
    } finally { if (!renamed) await fsp.unlink(tmp); }
  } finally { await parent.close(); }
}
async function fsList(p) {
  const dir = await inHome(p);
  const items = [];
  for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
    if (e.isFile() && e.name.startsWith(UPLOAD_PREFIX)) continue;
    let st = null;
    try { st = await fsp.stat(path.join(dir, e.name)); } catch { /* 坏链接 */ }
    items.push({ name: e.name, dir: st ? st.isDirectory() : false, size: st ? st.size : 0, mtime: st ? st.mtimeMs : 0, link: e.isSymbolicLink() });
  }
  items.sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name, 'zh'));
  return { path: dir, rel: dir === HOME ? '~' : '~/' + path.relative(HOME, dir), items };
}

// ---------------------------------------------------------------- 路由
async function handle(req, res, mcp, deadline, nodeName) {
  const u = new URL(req.url, 'http://x');
  const q = u.searchParams;
  const p = u.pathname;
  const M = req.method;

  // 专用令牌只进工作流桥。即使换路径、改请求体，也拿不到控制台的审批或管理权限。
  const flag = routeFeature(p);
  if (flag && !features[flag]) return send(res, 404, { error: '没有这个功能' });
  if (mcp) {
    const r = await flow.handle(p, M, q, () => readBody(req), 'mcp', nodeName);
    return r ? send(res, r[0], r[1]) : send(res, 403, { error: '工作流桥无权访问这个接口' });
  }
  if (localControl && !(loop && ['accounts','quotaProbe','usageLocal','chat','codeMode'].includes(flag))) {
    const feature = p.split('/').filter(Boolean).join('/');
    if (!(p === '/ping' || p === '/events' || p.startsWith('/board/') || p.startsWith('/flow/')) ||
        /^\/flow\/(backup|chat(?:s|$|-cmds)|link$|patrol$|free-health$)/.test(p)) {
      return loop ? send(res, 404, { error: '没有这个功能' }) : send(res, 501, { error: '本机版不提供：' + feature });
    }
  }
  if (p === '/browser-ticket' && M === 'POST') {
    const port = gate.services.get((await readBody(req)).service);
    if (!port) return send(res, 400, { error: '未知的浏览器服务' });
    return send(res, 200, { ticket: gate.sign(gateKey, port, 'visit', 60000) });
  }
  if (p === '/ping') return send(res, 200, { t: Date.now(), pid: process.pid, build: agentBuild });
  if (p === '/sys') return send(res, 200, await sys());

  if (p === '/accounts' && M === 'GET') {
    const slots = await listSlotNames();
    return send(res, 200, { accounts: await Promise.all(slots.map(slotInfo)) });
  }
  if (p === '/accounts' && M === 'POST') {
    const { name } = await readBody(req);
    if (!NAME_RE.test(name || '') || name === 'default' || SKIP_SLOTS.has(name)) return send(res, 400, { error: '账号名只能用字母、数字、- 和 _' });
    const d = path.join(HOME, '.claude-' + name);
    if (loop) {
      try { await fsp.mkdir(d, { mode: 0o700 }); }
      catch (e) { if (e.code === 'EEXIST') return send(res, 409, { error: '这个名字已经有了' }); throw e; }
      platform.privateDir(d);
    } else await fsp.mkdir(d, { mode: 0o700, recursive: true });
    return send(res, 200, { ok: true, slot: name });
  }
  if (p === '/usage') {
    const slot = q.get('slot') || 'default';
    if (slot !== 'default' && !NAME_RE.test(slot)) return send(res, 400, { error: 'bad slot' });
    return send(res, 200, await usage(slot, q.get('force') === '1'));
  }

  if (p === '/diag') return send(res, 200, { items: await diag() });
  if (p.startsWith('/sync/') && await syncSt.handle(req, res, p, M, q, send, download)) return;
  if (p.startsWith('/shadow/') && await shadow.handle(req, res, p, M, q, send, readBody)) return;
  if (p.startsWith('/flow/code/')) {
    if (!codeSession) return send(res, 404, { error: '没有这个功能' });
    const source = req.headers['x-vpsc-window'] === '1' ? 'console' : 'client';
    // 图片附件按原始字节上传（opts.raw = 字节上限），其余照旧读 JSON
    const r = await codeSession.handle(p, M, q, (opts) => (opts && opts.raw ? readRawBody(req, opts.raw) : readBody(req)), source);
    if (r) return send(res, r[0], r[1]);
  }
  if (p === '/flow/masters' && !flowChat) return send(res, 404, { error: '没有这个功能' });
  if (p === '/flow/masters' || p === '/flow/chat' || p === '/flow/chats' || p === '/flow/chat-cmds') { const r = await flowChat.handle(p, M, q, () => readBody(req), req.headers['x-vpsc-window'] === '1' ? 'console' : undefined); if (r) return send(res, r[0], r[1]); }
  if (p.startsWith('/board/') || (p.startsWith('/flow/') && p !== '/flow/link') || p === '/ai/account-remove') {
    const source = req.headers['x-vpsc-window'] === '1' ? 'window-header' : 'client';
    const r = await flow.handle(p, M, q, () => readBody(req), source);
    // 插件页装 / 卸 / 同步插件、Skills、MCP 后，Code 的 / 命令清单缓存作废（§6c）
    if (p === '/flow/tools' && M === 'POST' && r?.[0] === 200) codeSession?.invalidateCommands?.();
    if (p === '/flow/backup-download' && r?.[0] === 200) {
      const file = r[1].file;
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': (await fsp.stat(file)).size });
      await require('stream/promises').pipeline(fs.createReadStream(file), res);
      return;
    }
    if (r) return send(res, r[0], r[1]);
  }
  if (ai && p.startsWith('/ai/')) { const r = await ai.handle(p, M, q, () => readBody(req)); if (r) return send(res, r[0], r[1]); }
  if (opsHandle && await opsHandle(p, M, q, () => readBody(req), send, res)) return;
  // 完成通知：本机控制台取事件 / 开关钩子
  if (p === '/events') return send(res, 200, await notify.events(Number(q.get('since')) || 0));
  if (p === '/push') { const r = await pushMod.handle(p, M, q, () => readBody(req)); return send(res, r[0], r[1]); }
  if (p === '/notify' && M === 'GET') return send(res, 200, await notify.status());
  if (p === '/notify' && M === 'POST') { const b = await readBody(req); return send(res, 200, await notify.setup(Boolean(b.on))); }
  if (p === '/audio' && M === 'GET') return audioStream(req, res);
  if (p === '/workbench' && M === 'GET') return send(res, 200, await wb.status());
  if (p === '/workbench' && M === 'POST') {
    const { action, root } = await readBody(req);
    try {
      if (action === 'start') return send(res, 200, await wb.start(root));
      if (action === 'stop') return send(res, 200, await wb.stop());
      if (action === 'export') { await wb.exportChats(true); return send(res, 200, await wb.status()); }
    } catch (e) { return send(res, 400, { error: e.message }); }
    return send(res, 400, { error: 'bad action' });
  }
  if (p === '/speed' && M === 'GET') {
    // 测速：发 N KB 随机数据（不可压缩），本机按用时算带宽，给远程桌面"自动画质"用
    const kb = Math.min(8192, Math.max(64, parseInt(q.get('kb'), 10) || 1024));
    const chunk = crypto.randomBytes(64 * 1024);
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': kb * 1024, 'cache-control': 'no-store' });
    let left = kb * 1024;
    const pump = () => { while (left > 0) { const n = Math.min(left, chunk.length); left -= n; if (!res.write(n === chunk.length ? chunk : chunk.subarray(0, n))) return res.once('drain', pump); } res.end(); };
    return pump();
  }

  if (idlePatrol && (p === '/tmux/idle-policy' || p === '/tmux/idle-log')) {
    const r = await idlePatrol.handle(p, M, () => readBody(req));
    if (r) return send(res, r[0], r[1]);
  }
  if (p === '/tmux' && M === 'GET') return send(res, 200, { sessions: await tmuxList() });
  if (p === '/sessions' && M === 'GET') return send(res, 200, await sessions.recent(Math.min(60, Number(q.get('n')) || 30)));
  if (p === '/tmux/kill' && M === 'POST') {
    const { name } = await readBody(req);
    if (!NAME_RE.test(name || '')) return send(res, 400, { error: 'bad name' });
    const r = await run('tmux', ['kill-session', '-t', '=' + name]);
    return send(res, 200, { ok: r.code === 0 });
  }

  if (p === '/tmux/send' && M === 'POST') {
    const { name, text = '', enter = false, pane = '' } = await readBody(req, 256 << 10);
    if (!NAME_RE.test(name || '')) return send(res, 400, { error: 'bad name' });
    if (typeof text !== 'string' || text.length > 100000) return send(res, 400, { error: '文字太长（上限 10 万字）' });
    // pane：协同会话里发给哪一格；'all' = 三格都发
    const panes = pane === 'all' ? ['claude', 'codex', 'agy'] : pane ? [pane] : [null];
    for (const pn of panes) await tmuxSend(name, text.replace(/\r\n?/g, '\n'), Boolean(enter), pn);
    return send(res, 200, { ok: true });
  }
  // 交接：控制台让当前 agent 写 .agents/handoff.md，轮询这里看写好没有
  if (p === '/tmux/links' && M === 'GET') {
    const name = q.get('name') || '';
    if (!NAME_RE.test(name)) return send(res, 400, { error: 'bad name' });
    return send(res, 200, { links: await tmuxLinks(name) });
  }
  if (p === '/handoff' && M === 'GET') {
    let d;
    try { d = fs.realpathSync(String(q.get('dir') || '').replace(/^~(?=\/|$)/, HOME)); } catch { return send(res, 400, { error: '目录不存在' }); }
    if (d !== HOME && !d.startsWith(HOME + '/')) return send(res, 400, { error: '目录要在主目录里' });
    const f = path.join(d, '.agents', 'handoff.md');
    let st = null; try { st = fs.statSync(f); } catch { /* 还没写 */ }
    return send(res, 200, { dir: d, exists: Boolean(st), mtime: st ? st.mtimeMs : 0, size: st ? st.size : 0 });
  }
  if (p === '/clip/image' && M === 'PUT') {
    const type = String(req.headers['content-type'] || '').split(';')[0].trim();
    return send(res, 200, await savePaste(req, type, q.get('to') === 'desktop'));
  }

  if (p === '/desktop' && M === 'GET') return send(res, 200, await desktopStatus());
  if (p === '/desktop' && M === 'POST') {
    const { action, url } = await readBody(req);
    if (!['start', 'stop', 'open'].includes(action)) return send(res, 400, { error: 'bad action' });
    if (action === 'open' && !/^https?:\/\/[^\s]+$/.test(url || '')) return send(res, 400, { error: '只能打开 http(s) 网址' });
    return send(res, 200, await desktop(action, url));
  }

  if (p === '/desktop/fps' && M === 'POST') { const { fps } = await readBody(req); return send(res, 200, await desktopFps(fps)); }
  if (p === '/desktop/stream' && M === 'POST') {
    const { tier, resize } = await readBody(req);
    if (!['smooth', 'balanced', 'sharp'].includes(tier)) return send(res, 400, { error: 'bad tier' });
    return send(res, 200, await desktop('stream', [tier, resize ? 'resize' : 'fixed']));
  }
  if (p === '/desktop/sound' && M === 'POST') { const { on } = await readBody(req); return send(res, 200, await streamSound(typeof on === 'boolean' ? on : undefined)); }
  if (p === '/desktop/input' && M === 'POST') return send(res, 200, await desktopInput(await readBody(req)));
  // 本机控制台取 Windows 版纠错程序（本机核对哈希后才用）
  if (p === '/stream/fec-client' && M === 'GET') {
    return download(res, STREAM.fecExe);
  }

  if (p === '/fs/list') return send(res, 200, await fsList(q.get('path')));
  if (p === '/fs/download') {
    const f = await inHome(q.get('path'));
    checkFeishuFile(await fsp.realpath(CONF_DIR), f);
    return download(res, f, {
      'content-disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(path.basename(f)),
    });
  }
  if (p === '/fs/upload' && M === 'PUT') {
    const dir = await inHome(q.get('dir'));
    const name = q.get('name');
    if (!validName(name)) return send(res, 400, { error: '文件名不合法' });
    // 这个前缀用于残留回收，不能把用户上传的成品也放进去。
    if (name.startsWith(UPLOAD_PREFIX)) return send(res, 400, { error: '文件名使用了上传临时文件的保留前缀' });
    clearTimeout(deadline);
    const idle = bodyTimeout(req, 60e3);
    await saveUpload(req, dir, name, q.get('overwrite') === '1', idle);
    return send(res, 200, { ok: true });
  }
  if (p === '/fs/mkdir' && M === 'POST') {
    const { dir, name } = await readBody(req);
    if (!validName(name)) return send(res, 400, { error: '目录名不合法' });
    const parent = await inHome(dir, name);
    checkKeyWrite(await fsp.realpath(CONF_DIR), parent, name);
    await fsp.mkdir(path.join(parent, name));
    return send(res, 200, { ok: true });
  }

  send(res, 404, { error: 'not found' });
}

function bodyTimeout(req, ms) {
  // 只管接收请求体；数据到齐后的落盘和长响应都可以继续。
  const timer = setTimeout(() => { if (!req.complete) req.destroy(); }, ms);
  req.once('close', () => clearTimeout(timer));
  return timer;
}

const server = http.createServer((req, res) => {
  const deadline = bodyTimeout(req, 300e3);
  if (req.headers.origin) return send(res, 403, { error: 'browser requests not allowed' });
  const token = req.headers['x-vpsc-token'] || '';
  const mcp = Boolean(token) && safeEq(token, MCP_TOKEN);
  const main = Boolean(token) && safeEq(token, TOKEN);
  let route;
  try { route = new URL(req.url, 'http://localhost').pathname; } catch { return send(res, 400, { error: '无效路径' }); }
  const catalogNode = !main && !mcp && !localControl && req.method === 'GET' &&
      ['/flow/tools/catalog','/flow/tools/catalog/item','/flow/tools/catalog/changes','/flow/tools/catalog/icons','/flow/tools/catalog/policy'].includes(route)
      ? flow.nodes.identify(token, safeEq) : null;
  if (catalogNode) {
    return handle(req, res, true, deadline, catalogNode).catch(() => send(res, 500, { error: '目录读取失败' }));
  }
  if (route.startsWith('/node/') || !main && !mcp) {
    return flow.nodes.http(req, res, route, token, safeEq, main || mcp, send);
  }
  handle(req, res, mcp, deadline).catch((e) => {
    if (res.headersSent) return res.destroy();
    send(res, e.status || (e.code === 'ENOENT' ? 404 : 500), { error: e.message || String(e) });
  });
});
// 经 SSH 隧道时，服务端关闲置连接的信号要绕一圈才传到本机，本机可能正好在复用这条连接。
// 保活时间拉长到远大于本机的心跳间隔（4 秒），就不会撞上。
// 本机浏览器代理复用 SSH 到 agent 的通道。目标固定，CONNECT 不能用作通用端口转发。
const browserTargets = new Map();
if (gate) for (const [service, port] of gate.services) {
  const file = service === 'stream' ? 'selkies' : service;
  const srv = gate.createGate(gateKey, port, path.join(CONF_DIR, file + '.sock'));
  // 端口被旧服务占用（刚部署、旧进程还没退）：记一条，隔一秒重试，等它让出来。
  // 不能不处理：没有 error 监听，EADDRINUSE 会让整个 agent 崩溃重启（工作流跟着停）。
  // 本机浏览器代理走上面的 CONNECT 直接交给门卫，不经这个 TCP 口，占着期间终端照样能开。
  let warned = false;
  srv.on('error', (e) => {
    if (e.code !== 'EADDRINUSE') return console.error(`gate ${service}:`, e.message);
    if (!warned) { warned = true; console.error(`gate ${service}: 127.0.0.1:${port} 被占用，等它让出来`); }
    setTimeout(() => srv.listen(port, '127.0.0.1'), 1000).unref();
  });
  srv.listen(port, '127.0.0.1');
  browserTargets.set(service + ':80', srv);
}
if (gate) server.on('connect', gate.browserConnect.bind(null, browserTargets, (token) => safeEq(token, TOKEN)));
server.keepAliveTimeout = 75e3;
server.headersTimeout = 80e3;
server.requestTimeout = 0; // Node 的整请求上限不分路由；收完请求头后按普通请求或上传分别计时。
if (localControl && process.send) process.once('disconnect', () => process.emit('SIGTERM'));
server.listen(PORT, '127.0.0.1', () => {
  console.log(`vpsc-agent listening 127.0.0.1:${PORT}`);
  if (localControl && process.connected) process.send({ ready: true });
});
