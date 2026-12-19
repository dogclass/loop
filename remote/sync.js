'use strict';
// ============================================================================
// 文件同步（Syncthing）VPS 一端。
//
//   本机 Syncthing →(本机 127.0.0.1:<syncFwd>，ssh -L)→ VPS 127.0.0.1:22000 ← 这里的 vpsc-sync 服务
//
// - 程序：install.sh 从 GitHub 下固定版本、核对哈希，放 ~/vps-console/sync/（Linux 版 + 给本机的 Windows 版）
// - 配置：~/.config/vpsc/syncthing（install.sh 调 `node sync.js setup`：第一次生成，之后每次都重新锁定成只听 127.0.0.1）
// - agent 路由：/sync/info、/sync/client（本机取 Windows 版，本机核对哈希）、/sync/api（限已签名的同步操作）
// ============================================================================
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { writeText } = require('./jsonfile.js');
const { VERSION, lockConfig, checkLocked, folderBody, remoteAbs, checkFolderId, checkIgnores, deviceId } = require('./sync-conf.js');
const { isDeepStrictEqual } = require('util');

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
  if (!writeText(KEY_FILE, k + '\n')) throw new Error('同步管理口令保存失败');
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
  if (r.changed) {
    if (!writeText(cfgFile, r.xml)) throw new Error('同步配置保存失败');
    console.log('同步：配置已锁定（只听 127.0.0.1，发现 / 中继 / NAT / 升级都关）');
  } else console.log('同步：配置已是锁定状态');
}

// ---------------------------------------------------------------- 管理口代理
function rest(method, p, body, { timeout = 15e3 } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined || body === null ? null : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
    const r = http.request({
      host: '127.0.0.1', port: GUI, path: p, method, timeout, agent: false,
      headers: { 'X-API-Key': apikey(), ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}) },
    }, (res) => {
      res.on('error', reject);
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

const folderTypes = ['sendreceive', 'sendonly', 'receiveonly'];
const denied = () => Object.assign(Error('不允许的同步管理操作、设备或路径'), { status: 403 });
const conflict = msg => Object.assign(Error(msg), { status: 409 });
const object = v => v && typeof v === 'object' && !Array.isArray(v);
const labelOK = v => typeof v === 'string' && v.trim() && !/[\0\r\n]/.test(v);

// 路径由签名绑定，已有父目录、忽略文件和还原路径还须逐级排除软链接。
async function checkLinks(root, relative) {
  try {
    let p = root;
    const parts = relative.split('/');
    for (const [i, part] of parts.entries()) {
      p = path.join(p, part);
      const st = await fsp.lstat(p);
      if (st.isSymbolicLink() || (i < parts.length - 1 && !st.isDirectory())) throw denied();
    }
  } catch (e) { if (e.code !== 'ENOENT') throw denied(); }
}
async function checkDirectory(home, dir) {
  try { if (typeof dir !== 'string' || remoteAbs(dir, home) !== dir) throw denied(); }
  catch { throw denied(); }
  await checkLinks(home, dir.slice(home.length + 1) + '/.stignore');
}

function createManager({ home = HOME, conf = CONF_DIR, request = rest } = {}) {
  const verify = require('./window-proof.js').windowVerifier(conf);
  async function call(method, route, body, missing = false) {
    const r = await request(method, route, body);
    if (missing && r.status === 404) return null;
    if (!Number.isInteger(r.status)) throw Error('同步服务响应无效');
    if (r.status < 200 || r.status >= 300)
      throw Object.assign(Error('同步服务返回 HTTP ' + r.status), { status: r.status === 404 ? 409 : r.status });
    if (missing && (r.status !== 200 || !object(r.body))) throw Error('同步服务响应无效');
    return r.body ?? null;
  }
  return async b => {
    try { verify(b); } catch { throw denied(); }
    const local = b.id, { remote, method, path: route, body, expectedPath } = b.values || {};
    if (b.action !== 'sync-manage' || typeof local !== 'string' || typeof remote !== 'string' || !deviceId.test(local) || !deviceId.test(remote) ||
        local === remote || typeof route !== 'string' || !['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) throw denied();
    const get = method === 'GET', put = method === 'PUT', patch = method === 'PATCH', post = method === 'POST';
    if ((get || method === 'DELETE') && body !== null) throw denied();
    const peer = '/rest/config/devices/' + local;
    const folder = /^\/rest\/config\/folders\/([\w.-]+)$/.exec(route);
    const operation = /^\/rest\/(db\/(?:ignores|scan|revert|override)|folder\/versions)\?folder=([\w.-]+)$/.exec(route);
    const list = get && route === '/rest/config/folders';
    if (!folder && !operation && route !== peer && !list) throw denied();
    const self = await call('GET', '/rest/system/status');
    if (self?.myID !== remote) throw conflict('VPS 同步设备已变化，请重连后核对');
    if (route === peer) {
      if (get) {
        const d = await call(method, peer, null, true);
        if (d === null) return null;
        if (d.deviceID !== local) throw denied();
        return { deviceID: local, paused: d.paused };
      }
      if (patch && isDeepStrictEqual(body, { paused: false })) return call(method, peer, body);
      if (!put || !labelOK(body?.name) || !isDeepStrictEqual(body, { deviceID: local, name: body.name,
        addresses: ['dynamic'], compression: 'metadata', autoAcceptFolders: false, paused: false })) throw denied();
      if (await call('GET', peer, null, true)) throw conflict('同步设备已存在，请刷新');
      return call(method, peer, body);
    }
    // 新建前只用 ID、路径排除重叠，不返回共享密钥等其他配置。
    if (list) {
      const entries = await call(method, route);
      if (!Array.isArray(entries) || entries.some(f => typeof f?.id !== 'string' || typeof f.path !== 'string'))
        throw Error('同步文件夹列表无效');
      return entries.map(({ id, path }) => ({ id, path }));
    }
    const id = folder ? folder[1] : operation[2];
    try { checkFolderId(id); } catch { throw denied(); }
    const target = '/rest/config/folders/' + id;
    const current = await call('GET', target, null, true);
    if (folder && put) {
      if (!/^vpsc-[a-f0-9]{7}(?:-[a-f0-9]{4})?$/.test(id) || !labelOK(body?.label) ||
          !folderTypes.includes(body.type) || !isDeepStrictEqual(body, folderBody(id, body.label, body.path,
            body.type, { local, remote }, 'remote'))) throw denied();
      await checkDirectory(home, body.path);
      if (expectedPath !== undefined && expectedPath !== body.path) throw conflict('VPS 同步路径已变化');
      if (current) throw conflict('VPS 已有同名同步文件夹，请核对路径');
      const d = await call('GET', peer, null, true);
      if (d?.deviceID !== local || d.paused) throw conflict('本机尚未完成配对');
      return call(method, target, body);
    }
    if (!current) {
      if (folder && get) return null;
      throw conflict('VPS 同步文件夹不存在，请核对后修复');
    }
    const devices = current.devices?.map(d => d.deviceID) || [];
    if (current.id !== id || devices.length !== 2 || !devices.includes(local) || !devices.includes(remote)) throw denied();
    await checkDirectory(home, current.path);
    if (expectedPath !== undefined && expectedPath !== current.path) throw conflict('VPS 同步路径已变化');
    if (folder) {
      if (get) return { id, label: current.label, path: current.path, type: current.type, paused: current.paused,
        devices: devices.map(deviceID => ({ deviceID })) };
      if (method === 'DELETE') {
        if (current.paused !== true) throw denied();
        return call(method, target);
      }
      if (!patch || !object(body) || !Object.keys(body).length || Object.keys(body).some(k =>
        k === 'paused' ? typeof body.paused !== 'boolean' : k === 'type' ? !folderTypes.includes(body.type) :
          k !== 'label' || !labelOK(body.label))) throw denied();
      if (('label' in body || 'type' in body) && (!current.paused || body.paused === false)) throw denied();
    } else if (operation[1] === 'db/ignores') {
      if (get) return call(method, route);
      if (!post || !current.paused || !object(body) || Object.keys(body).length !== 1) throw denied();
      try { checkIgnores(body.ignore); } catch { throw denied(); }
    } else if (operation[1] === 'folder/versions') {
      if (get) return call(method, route);
      if (!post || !object(body) || !Object.keys(body).length || Object.entries(body).some(([file, time]) =>
        /[\\:\0\r\n]/.test(file) || file.split('/').some(s => !s || s === '.' || s === '..') ||
        typeof time !== 'string' || !Number.isFinite(Date.parse(time)))) throw denied();
      for (const file of Object.keys(body)) {
        await checkLinks(current.path, file);
        await checkLinks(current.path, '.stversions/' + file);
      }
    } else if (!post || body !== null ||
      operation[1] === 'db/revert' && current.type !== 'receiveonly' ||
      operation[1] === 'db/override' && current.type !== 'sendonly') throw denied();
    return call(method, route, body);
  };
}
const manage = createManager();
async function handle(req, res, p, M, q, send, download) {
  if (p === '/sync/info' && M === 'GET') return send(res, 200, await info()), true;
  if (p === '/sync/summary' && M === 'GET') return send(res, 200, await summary()), true;
  if (p === '/sync/client' && M === 'GET') {
    await download(res, WIN_EXE);
    return true;
  }
  if (p.startsWith('/sync/api/')) return send(res, 403, { error: '同步管理需要新版控制台签名' }), true;
  if (p === '/sync/api') {
    if (M !== 'POST' || q.toString()) return send(res, 403, { error: '不允许直接访问同步管理接口' }), true;
    const chunks = []; let n = 0;
    for await (const c of req) { n += c.length; if (n > 4 << 20) return send(res, 413, { error: 'too large' }), true; chunks.push(c); }
    let b;
    try { b = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch { return send(res, 400, { error: '同步管理请求格式不对' }), true; }
    try { send(res, 200, { ok: true, value: await manage(b) }); }
    catch (e) { send(res, e.status || 502, { error: e.status ? e.message : '同步服务没有正确响应' }); }
    return true;
  }
  return false;
}

module.exports = { handle, info, rest, setup, createManager };

if (require.main === module) {
  if (process.argv[2] === 'setup') {
    try { setup(); } catch (e) { console.error('!! 同步：' + e.message); process.exit(1); }
  } else { console.error('用法：node sync.js setup'); process.exit(2); }
}
