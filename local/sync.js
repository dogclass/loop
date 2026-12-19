'use strict';
// ============================================================================
// 文件同步（Syncthing）本机一端。VPS 一端见 remote/sync.js。
//
//   本机 Syncthing（127.0.0.1:<syncGui> 管理口）──拨出──▶ 本机 127.0.0.1:<syncFwd> ═ssh -L═▶ VPS 127.0.0.1:22000
//
// - 程序：第一次用时从 VPS 取 Windows 版（VPS 部署时已从 GitHub 下好并核对），本机再核对写死的哈希
// - 配置：<状态目录>/sync/home，每次启动前锁定成只听 127.0.0.1、关掉发现 / 中继 / NAT / 自动升级
// - 跟着控制台启停；两边互相加为设备（自动配对），本机拨 VPS，VPS 不拨本机
// - 同步通道单独一条 ssh（ops.js 的 fwdProc），不挤主隧道：大批文件同步时终端不卡
// ============================================================================
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const { writeText } = require('../remote/jsonfile.js');
const { VERSION, SHA, lockConfig, checkLocked, deviceId } = require('../remote/sync-conf.js');

const REMOTE_LISTEN = 22000; // VPS 上 vpsc-sync 听的口（remote/sync.js 的 LISTEN）

module.exports = function ({ getCfg, saveConfig, tun, bulk, log, STATE_DIR, agentReq, fwdProc, sign }) {
  const DIR = path.join(STATE_DIR, 'sync');
  const exe = path.join(DIR, 'syncthing.exe');
  const home = path.join(DIR, 'home');
  const KEY_FILE = path.join(DIR, 'apikey');
  const LOG_FILE = path.join(DIR, 'st.log');
  const ports = () => { const L = getCfg().local; return { fwd: L.syncFwd, gui: L.syncGui, listen: L.syncListen }; };
  const enabled = () => !(getCfg().sync && getCfg().sync.on === false);
  const st = {
    state: 'off', err: '', proc: null, adopted: false, startedAt: 0, nextStart: 0, backoff: 2000,
    remote: null, remoteAt: 0, remoteTun: null, localId: '', pairKey: '', connected: false, busy: false, dead: false,
  };

  // ---------------------------------------------------------------- 工具
  function sha256(file) {
    return new Promise((resolve, reject) => {
      const h = crypto.createHash('sha256');
      fs.createReadStream(file).on('error', reject).on('data', (c) => h.update(c)).on('end', () => resolve(h.digest('hex')));
    });
  }
  function apikey() {
    try { const k = fs.readFileSync(KEY_FILE, 'utf8').trim(); if (/^[A-Za-z0-9]{20,}$/.test(k)) return k; } catch { /* 第一次 */ }
    const k = crypto.randomBytes(24).toString('base64').replace(/[^A-Za-z0-9]/g, '').slice(0, 32);
    fs.mkdirSync(DIR, { recursive: true });
    if (!writeText(KEY_FILE, k)) throw new Error('本机同步管理口令保存失败');
    return k;
  }
  // 本机 Syncthing 管理接口
  function lrest(method, p, body, timeout = 10e3) {
    return new Promise((resolve, reject) => {
      const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
      const r = http.request({
        host: '127.0.0.1', port: ports().gui, path: p, method, timeout, agent: false,
        headers: { 'X-API-Key': apikey(), ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}) },
      }, (res) => {
        res.on('error', reject);
        let s = ''; res.setEncoding('utf8'); res.on('data', (c) => { s += c; });
        res.on('end', () => {
          let j = s; try { j = JSON.parse(s); } catch { /* 非 JSON */ }
          if (res.statusCode < 200 || res.statusCode >= 300) reject(Object.assign(new Error((typeof j === 'string' ? j.trim() : j?.error) || 'HTTP ' + res.statusCode), { status: res.statusCode }));
          else resolve(j);
        });
      });
      r.on('timeout', () => r.destroy(new Error('本机同步程序没响应')));
      r.on('error', reject);
      r.end(data);
    });
  }
  function pair() {
    if (st.dead || !enabled() || !tun.remote || st.remoteTun !== tun.remote || !st.remote?.running || !st.localId) return {};
    return { local: st.localId, remote: st.remote.id, home: st.remote.home };
  }
  const rrest = remoteRest({ pair, sign, agentReq });

  // ---------------------------------------------------------------- 程序和配置
  let fetching = null;
  async function ensureExe() {
    if (fs.existsSync(exe) && await sha256(exe) === SHA.windowsExe) return;
    if (fetching) return fetching;
    fetching = (async () => {
      fs.mkdirSync(DIR, { recursive: true });
      const tmp = exe + '.part';
      const port = bulk.up ? getCfg().local.bulk : getCfg().local.agent; // 30 MB，大文件通道在就走它
      st.state = 'fetching';
      await new Promise((resolve, reject) => {
        const r = http.get({ host: '127.0.0.1', port, path: '/sync/client', headers: { 'x-vpsc-token': tun.remote.token }, agent: false, timeout: 120e3 }, (res) => {
          if (res.statusCode !== 200) { res.resume(); return reject(new Error(`VPS 上没有同步程序（HTTP ${res.statusCode}），重新部署服务端`)); }
          const w = fs.createWriteStream(tmp);
          res.pipe(w); w.on('finish', resolve); w.on('error', reject); res.on('error', reject);
        });
        r.on('timeout', () => r.destroy(new Error('下载同步程序超时')));
        r.on('error', reject);
      });
      if (await sha256(tmp) !== SHA.windowsExe) { fs.rmSync(tmp, { force: true }); throw new Error('同步程序校验不通过，没有使用'); }
      fs.renameSync(tmp, exe);
      log('同步程序已取到本机', VERSION);
    })().finally(() => { fetching = null; });
    return fetching;
  }
  async function ensureHome() {
    const cfgFile = path.join(home, 'config.xml');
    if (!fs.existsSync(cfgFile)) {
      fs.mkdirSync(home, { recursive: true });
      await new Promise((resolve, reject) => execFile(exe, ['generate', '--home=' + home, '--no-port-probing'], { windowsHide: true, timeout: 60e3, env: { ...process.env, STNODEFAULTFOLDER: '1' } }, (e) => (e ? reject(e) : resolve())));
      log('同步：已生成本机配置');
    }
    const P = ports();
    const r = lockConfig(fs.readFileSync(cfgFile, 'utf8'), { gui: P.gui, listen: P.listen, apikey: apikey() });
    const bad = checkLocked(r.xml, P);
    if (bad.length) throw new Error('同步配置锁定没成功：' + bad.join('、'));
    if (r.changed && !writeText(cfgFile, r.xml)) throw new Error('本机同步配置保存失败');
  }

  // ---------------------------------------------------------------- 进程
  async function alive() { try { return (await lrest('GET', '/rest/system/status', undefined, 3000)).myID || ''; } catch { return ''; } }
  async function startProc() {
    await ensureExe();
    await ensureHome();
    // 日志超过 2 MB 就从头写
    try { if (fs.statSync(LOG_FILE).size > 2 << 20) fs.truncateSync(LOG_FILE, 0); } catch { /* 没有 */ }
    const out = fs.openSync(LOG_FILE, 'a');
    const p = spawn(exe, ['serve', '--home=' + home, '--no-browser', '--no-restart'], {
      env: { ...process.env, STNODEFAULTFOLDER: '1', STNOUPGRADE: '1' }, stdio: ['ignore', out, out], windowsHide: true,
    });
    fs.closeSync(out);
    st.proc = p; st.adopted = false; st.startedAt = Date.now(); st.state = 'starting';
    p.on('exit', (code) => {
      if (st.proc !== p) return;
      st.proc = null; st.localId = ''; st.pairKey = ''; st.connected = false;
      if (st.dead || !enabled()) { st.state = 'off'; return; }
      st.state = 'down'; st.err = `本机同步程序退出（${code}），稍后重启；日志：${LOG_FILE}`;
      log('同步：程序退出', code);
      // 跑了一分钟以上才退的，重启间隔从头算
      if (Date.now() - st.startedAt > 60e3) st.backoff = 2000;
      st.nextStart = Date.now() + st.backoff; st.backoff = Math.min(st.backoff * 2, 60e3);
    });
    p.on('error', (e) => { st.err = e.message; });
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 500));
      if (st.proc !== p) throw new Error(st.err || '本机同步程序没起来');
      const id = await alive();
      if (id) { st.localId = id; log('同步：本机程序已启动', id.slice(0, 7)); return; }
    }
    throw new Error('本机同步程序 20 秒没响应，日志：' + LOG_FILE);
  }
  function stopProc() {
    const p = st.proc; const adopted = st.adopted;
    st.proc = null; st.adopted = false; st.localId = ''; st.pairKey = ''; st.connected = false;
    if (!p && !adopted) return;
    // 先让它自己干净退出（写完数据库），1.5 秒没退再强杀
    lrest('POST', '/rest/system/shutdown', undefined, 1000).catch(() => {});
    if (p) setTimeout(() => { try { p.kill(); } catch { /* 已退 */ } }, 1500);
  }

  // ---------------------------------------------------------------- 配对：本机加 VPS（地址 = 同步通道），VPS 加本机（不拨本机）
  async function ensurePaired() {
    const rid = st.remote.id, lid = st.localId, addr = `tcp://127.0.0.1:${ports().fwd}`;
    if (typeof rid !== 'string' || typeof lid !== 'string' || !deviceId.test(rid) || !deviceId.test(lid) || rid === lid) throw Error('同步设备号无效');
    const key = [rid, lid, addr].join('|');
    if (st.pairKey === key) return;
    const ld = await lrest('GET', '/rest/config/devices/' + rid).catch((e) => (e.status === 404 ? undefined : Promise.reject(e)));
    if (ld === undefined) await lrest('PUT', '/rest/config/devices/' + rid, { deviceID: rid, name: 'VPS', addresses: [addr], compression: 'metadata', autoAcceptFolders: false, paused: false });
    else if (ld?.deviceID !== rid) throw Error('没有读到正确的本机配对信息');
    else if (JSON.stringify(ld.addresses) !== JSON.stringify([addr]) || ld.paused) await lrest('PATCH', '/rest/config/devices/' + rid, { addresses: [addr], paused: false });
    const rd = await rrest('GET', '/rest/config/devices/' + lid);
    if (rd === null) await rrest('PUT', '/rest/config/devices/' + lid, { deviceID: lid, name: os.hostname() || '本机', addresses: ['dynamic'], compression: 'metadata', autoAcceptFolders: false, paused: false });
    else if (rd?.deviceID !== lid) throw Error('没有读到正确的 VPS 配对信息');
    else if (rd.paused) await rrest('PATCH', '/rest/config/devices/' + lid, { paused: false });
    // 发行版换过服务器：上一台的设备也记着同一个通道地址，会拨到这台、证书对不上反复报错。
    // 改成 dynamic（发现已关 = 不拨），切回那台时上面会把地址改回来
    for (const d of await lrest('GET', '/rest/config/devices')) {
      if (d.deviceID !== rid && d.deviceID !== lid && (d.addresses || []).includes(addr)) await lrest('PATCH', '/rest/config/devices/' + d.deviceID, { addresses: ['dynamic'] });
    }
    st.pairKey = key;
    log('同步：两边已互相加为设备');
  }

  // ---------------------------------------------------------------- 主循环（每 5 秒）
  const fwd = fwdProc('同步通道',
    () => (enabled() && tun.remote && st.remoteTun === tun.remote && st.remote && st.remote.running && (st.proc || st.adopted) ? ['-L', `127.0.0.1:${ports().fwd}:127.0.0.1:${REMOTE_LISTEN}`] : []),
    (msg) => (/bind|Address already in use|cannot listen/i.test(msg) ? `本机 ${ports().fwd} 端口被别的程序占了` : ''));
  async function tick() {
    if (st.busy || st.dead) return;
    if (!enabled()) { stopProc(); st.state = 'off'; st.err = ''; fwd.sync(); return; }
    if (!tun.remote) { st.connected = false; st.state = 'waiting'; return; }
    st.busy = true;
    try {
      // 隧道重连过（发行版可能换了服务器）就马上重取 VPS 的设备号，不等 60 秒
      if (!st.remote || st.remoteTun !== tun.remote || Date.now() - st.remoteAt > 60e3 || !st.remote.running) {
        const remote = tun.remote, info = await agentReq('/sync/info');
        if (tun.remote !== remote) return;
        if (!info.running || st.remoteTun !== remote || st.remote?.id !== info.id) { st.connected = false; st.pairKey = ''; }
        st.remote = info; st.remoteAt = Date.now(); st.remoteTun = remote;
      }
      if (!st.remote.installed || !st.remote.client) { st.state = 'no-remote'; st.err = 'VPS 上还没装同步程序：重新部署一次服务端'; return; }
      if (!st.remote.running) { st.state = 'no-remote'; st.err = 'VPS 上的同步服务没在跑：' + (st.remote.error || '') + '（systemctl --user status vpsc-sync）'; return; }
      if (!st.proc && !st.adopted) {
        // 上次控制台没正常退出时程序可能还在：口令对得上就接着用
        const id = await alive();
        if (id) { st.adopted = true; st.localId = id; log('同步：接管还在跑的本机程序'); }
        else if (Date.now() >= st.nextStart) await startProc();
        else return;
      } else if (st.adopted && await alive() !== st.localId) {
        st.adopted = false; st.localId = ''; st.pairKey = ''; st.connected = false; st.state = 'waiting';
        return;
      }
      if (!pair().local) return;
      fwd.sync();
      await ensurePaired();
      const c = await lrest('GET', '/rest/system/connections');
      if (!pair().local) { st.connected = false; return; }
      const rc = c.connections && c.connections[st.remote.id];
      const reconnect = !st.connected && rc?.connected;
      st.connected = Boolean(rc && rc.connected);
      st.state = st.connected ? 'up' : fwd.s.state === 'up' ? 'connecting' : 'tunnel';
      st.err = st.connected ? '' : fwd.s.err;
      if (st.connected) st.backoff = 2000;
      if (reconnect) await folders.resumePending();
    } catch (e) {
      st.err = e.message;
      st.connected = false; st.state = 'error';
    } finally { st.busy = false; }
  }
  const timer = setInterval(tick, 5000);
  setTimeout(tick, 1500);

  // ---------------------------------------------------------------- 对外
  function state() {
    const r = st.remote || {};
    return {
      on: enabled(), state: st.state, err: st.err, connected: st.connected, version: VERSION,
      localId: st.localId, remoteId: r.id || '', remoteVersion: r.version || '', channel: fwd.s.state, ports: ports(),
    };
  }
  async function setOn(on) {
    saveConfig({ sync: { ...(getCfg().sync || {}), on: Boolean(on) } });
    st.nextStart = 0; st.backoff = 2000;
    setTimeout(tick, 100);
    return state();
  }
  function stop() { st.dead = true; clearInterval(timer); stopProc(); fwd.kill(); }
  // 同步页：文件夹管理、进度、冲突、回收站（sync-folders.js）
  const folders = require('./sync-folders.js')({
    getCfg, saveConfig, lrest, rrest, agentReq, log,
    ids: pair,
  });
  return { state, setOn, stop, lrest, rrest, folders };
};

// 只签内部处理器构造的请求。旧服务端没有此路由，不能把它的 404 当作设备或文件夹缺失。
function remoteRest({ pair, sign, agentReq }) {
  return async (method, path, body, expectedPath) => {
    const { local, remote } = pair();
    if (!local || !remote) throw Error('同步设备尚未连接');
    const request = { action: 'sync-manage', id: local, values: { remote, method, path, body: body ?? null, expectedPath } };
    let reply;
    try { reply = await agentReq('/sync/api', { method: 'POST', body: { ...request, windowProof: sign(request) } }); }
    catch (e) {
      if (e.status === 404) throw Error('请更新 VPS 服务端后再使用同步管理');
      throw e;
    }
    const current = pair();
    if (local !== current.local || remote !== current.remote) throw Error('同步设备已切换，请刷新后重试');
    if (reply?.ok !== true || !Object.hasOwn(reply, 'value')) throw Error('同步管理没有返回确认');
    return reply.value;
  };
}
module.exports.remoteRest = remoteRest;
