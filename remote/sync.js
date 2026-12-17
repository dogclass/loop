'use strict';
// ============================================================================
// 文件同步（Syncthing）VPS 一端。
//
//   本机 Syncthing →(本机 127.0.0.1:<syncFwd>，ssh -L)→ VPS 127.0.0.1:22000 ← 这里的 vpsc-sync 服务
//
// - 程序：install.sh 从 GitHub 下固定版本、核对哈希，放 ~/vps-console/sync/（Linux 版 + 给本机的 Windows 版）
// - 配置：~/.config/vpsc/syncthing（install.sh 调 `node sync.js setup`：第一次生成，之后每次都重新锁定成只听 127.0.0.1）
// - agent 路由：/sync/info、/sync/client（本机取 Windows 版，本机核对哈希）、/sync/api/rest/*（代理到管理口，自动带 apikey）
// ============================================================================
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { VERSION, lockConfig, checkLocked } = require('./sync-conf.js');

const HOME = os.homedir();
const APP = path.join(HOME, 'vps-console');
const CONF_DIR = path.join(HOME, '.config', 'vpsc');
const ST_HOME = path.join(CONF_DIR, 'syncthing');
const KEY_FILE = path.join(CONF_DIR, 'syncthing.apikey');
const BIN = path.join(APP, 'sync', 'syncthing');
const WIN_EXE = path.join(APP, 'sync', 'syncthing.exe');
const GUI = 8384;
const LISTEN = 22000;
const MIN_FREE_GB = 5; // VPS 剩余空间低于 5 GB 就暂停接收（渲染、Claude 都要用盘）

function apikey() {
  try { const k = fs.readFileSync(KEY_FILE, 'utf8').trim(); if (/^[A-Za-z0-9]{20,}$/.test(k)) return k; } catch { /* 第一次 */ }
  const k = crypto.randomBytes(24).toString('base64').replace(/[^A-Za-z0-9]/g, '').slice(0, 32);
  fs.mkdirSync(CONF_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(KEY_FILE, k + '\n', { mode: 0o600 });
  return k;
}

// install.sh 调：服务停着的时候跑（Syncthing 运行中会把内存里的配置写回去，盖掉这里的改动）
function setup() {
  if (!fs.existsSync(BIN)) throw new Error('没有 ' + BIN);
  const cfgFile = path.join(ST_HOME, 'config.xml');
  if (!fs.existsSync(cfgFile)) {
    fs.mkdirSync(ST_HOME, { recursive: true, mode: 0o700 });
    execFileSync(BIN, ['generate', '--home=' + ST_HOME, '--no-port-probing'], { windowsHide: true, stdio: 'ignore', env: { ...process.env, STNODEFAULTFOLDER: '1' } });
    console.log('同步：已生成配置');
  }
  const xml = fs.readFileSync(cfgFile, 'utf8');
  const r = lockConfig(xml, { gui: GUI, listen: LISTEN, apikey: apikey(), minFreeGB: MIN_FREE_GB });
  const bad = checkLocked(r.xml, { gui: GUI, listen: LISTEN });
  if (bad.length) throw new Error('配置锁定没成功：' + bad.join('、'));
  if (r.changed) { fs.writeFileSync(cfgFile + '.tmp', r.xml, { mode: 0o600 }); fs.renameSync(cfgFile + '.tmp', cfgFile); console.log('同步：配置已锁定（只听 127.0.0.1，发现 / 中继 / NAT / 升级都关）'); }
  else console.log('同步：配置已是锁定状态');
}

// ---------------------------------------------------------------- 管理口代理
function rest(method, p, body, { timeout = 15e3, raw = false } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined || body === null ? null : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
    const r = http.request({
      host: '127.0.0.1', port: GUI, path: p, method, timeout, agent: false,
      headers: { 'X-API-Key': apikey(), ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}) },
    }, (res) => {
      if (raw) return resolve(res);
      let s = ''; res.setEncoding('utf8'); res.on('data', (c) => { s += c; });
      res.on('end', () => { let j = s; try { j = JSON.parse(s); } catch { /* 非 JSON */ } resolve({ status: res.statusCode, body: j }); });
    });
    r.on('timeout', () => r.destroy(new Error('同步服务没响应')));
    r.on('error', reject);
    r.end(data);
  });
}

async function info() {
  const installed = fs.existsSync(BIN);
  let version = ''; try { version = (await fsp.readFile(path.join(APP, 'sync', 'version'), 'utf8')).trim(); } catch { /* 没装 */ }
  const out = { installed, version, want: VERSION, client: fs.existsSync(WIN_EXE), running: false, id: '', error: '', home: HOME };
  if (!installed) return out;
  try {
    const r = await rest('GET', '/rest/system/status', null, { timeout: 5e3 });
    if (r.status === 200) { out.running = true; out.id = r.body.myID; } else out.error = 'HTTP ' + r.status;
  } catch (e) { out.error = e.message; }
  return out;
}

// 同步页一次取齐 VPS 这边的情况（经隧道一次往返，不用每个文件夹来回好几趟）
async function summary() {
  const out = { home: HOME, minFreeGB: MIN_FREE_GB, disk: null, folders: {}, error: '' };
  try { const s = await fsp.statfs(HOME); out.disk = { free: s.bavail * s.bsize, total: s.blocks * s.bsize }; } catch { /* 取不到就不显示 */ }
  let cfg;
  try { const r = await rest('GET', '/rest/config/folders', null, { timeout: 5e3 }); if (r.status !== 200) throw new Error('HTTP ' + r.status); cfg = r.body; } catch (e) { out.error = e.message; return out; }
  await Promise.all(cfg.map(async (f) => {
    const o = { path: f.path, type: f.type, paused: f.paused, label: f.label };
    try {
      const s = await rest('GET', '/rest/db/status?folder=' + encodeURIComponent(f.id), null, { timeout: 8e3 });
      if (s.status === 200) o.status = s.body;
      if (s.status === 200 && (s.body.pullErrors > 0 || s.body.state === 'error')) {
        const e = await rest('GET', '/rest/folder/errors?folder=' + encodeURIComponent(f.id) + '&perpage=30', null, { timeout: 8e3 });
        if (e.status === 200) o.errors = (e.body.errors || []).slice(0, 30);
      }
    } catch (e) { o.err = e.message; }
    out.folders[f.id] = o;
  }));
  return out;
}

// 只放行 /rest/ 下的接口（/rest/events 是长轮询，超时放宽）
const API_RE = /^\/rest\/(?!.*\.\.)[\w/.-]+$/; // 设备 ID、文件夹 ID 也在路径里
async function handle(req, res, p, M, q, send) {
  if (p === '/sync/info' && M === 'GET') return send(res, 200, await info()), true;
  if (p === '/sync/summary' && M === 'GET') return send(res, 200, await summary()), true;
  if (p === '/sync/client' && M === 'GET') {
    const st = await fsp.stat(WIN_EXE);
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': st.size });
    fs.createReadStream(WIN_EXE).pipe(res);
    return true;
  }
  if (p.startsWith('/sync/api/')) {
    const sub = p.slice('/sync/api'.length);
    if (!API_RE.test(sub)) return send(res, 400, { error: 'bad path' }), true;
    const chunks = []; let n = 0;
    for await (const c of req) { n += c.length; if (n > 4 << 20) return send(res, 413, { error: 'too large' }), true; chunks.push(c); }
    const qs = q.toString();
    const up = await rest(M, sub + (qs ? '?' + qs : ''), chunks.length ? Buffer.concat(chunks) : null, { raw: true, timeout: sub === '/rest/events' ? 120e3 : 30e3 });
    // Syncthing 的报错是纯文本：包成 {error} 给本机看得懂
    if (up.statusCode >= 400 && !/json/.test(up.headers['content-type'] || '')) {
      let s = ''; up.setEncoding('utf8'); for await (const c of up) s += c;
      return send(res, up.statusCode, { error: s.trim().slice(0, 500) || 'HTTP ' + up.statusCode }), true;
    }
    res.writeHead(up.statusCode, { 'content-type': up.headers['content-type'] || 'application/json' });
    up.pipe(res);
    return true;
  }
  return false;
}

module.exports = { handle, info, rest, setup };

if (require.main === module) {
  if (process.argv[2] === 'setup') {
    try { setup(); } catch (e) { console.error('!! 同步：' + e.message); process.exit(1); }
  } else { console.error('用法：node sync.js setup'); process.exit(2); }
}
