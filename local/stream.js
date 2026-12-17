'use strict';
// ============================================================================
// 远程桌面视频（Selkies）的本机一端：UDPspeeder 纠错客户端。整条链路见 remote/desktop.sh。
//
//   浏览器 →(UDP)→ 本机 127.0.0.1:60997（这里管的纠错程序）→(UDP + 30% 冗余)→ VPS :60996 → Selkies
//
// - 纠错程序（Windows 版，约 7 MB）第一次用时从 VPS 取（VPS 部署时已从 GitHub 下好），核对写死的哈希再用
// - 断了自动重启；按它每 5 秒一行的统计判断「VPS 发来的画面包有没有到」，界面据此决定要不要退回兼容模式
// ============================================================================
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const dns = require('dns').promises;
const { spawn } = require('child_process');

const FEC_EXE_SHA = 'bf76618d44557bfd1de66355e17226b577771f844ba7ededc5d0cbe31aa66d4a'; // UDPspeeder 20230206.0 speederv2_wepoll.exe
const LOCAL_PORT = 60997; // 和 VPS 上 Selkies 告诉浏览器的地址（127.0.0.1:60997）一致，不能改
const TIERS = ['smooth', 'balanced', 'sharp'];

module.exports = function ({ getCfg, tun, bulk, log, STATE_DIR, agentReq }) {
  const exe = path.join(STATE_DIR, 'fec', 'speederv2_wepoll.exe');
  const st = {
    proc: null, want: false, state: 'off', err: '', target: '', key: '',
    startedAt: 0, rxPkts: 0, rxAt: 0, txPkts: 0, backoff: 2000, timer: null,
  };

  function sha256(file) {
    return new Promise((resolve, reject) => {
      const h = crypto.createHash('sha256');
      fs.createReadStream(file).on('error', reject).on('data', (c) => h.update(c)).on('end', () => resolve(h.digest('hex')));
    });
  }
  let fetching = null;
  async function ensureExe() {
    if (fs.existsSync(exe) && await sha256(exe) === FEC_EXE_SHA) return;
    if (fetching) return fetching;
    fetching = (async () => {
      fs.mkdirSync(path.dirname(exe), { recursive: true });
      const tmp = exe + '.part';
      const cfg = getCfg();
      // 大文件通道在就走它，不挤主隧道
      const port = bulk.up ? cfg.local.bulk : cfg.local.agent;
      await new Promise((resolve, reject) => {
        const r = http.get({ host: '127.0.0.1', port, path: '/stream/fec-client', headers: { 'x-vpsc-token': tun.remote.token }, agent: false, timeout: 60e3 }, (res) => {
          if (res.statusCode !== 200) { res.resume(); return reject(new Error(`VPS 上没有纠错程序（HTTP ${res.statusCode}），重新部署服务端`)); }
          const w = fs.createWriteStream(tmp);
          res.pipe(w); w.on('finish', resolve); w.on('error', reject); res.on('error', reject);
        });
        r.on('timeout', () => r.destroy(new Error('下载纠错程序超时')));
        r.on('error', reject);
      });
      const got = await sha256(tmp);
      if (got !== FEC_EXE_SHA) { fs.rmSync(tmp, { force: true }); throw new Error('纠错程序校验不通过，没有使用'); }
      fs.renameSync(tmp, exe);
      log('纠错程序已取到本机');
    })().finally(() => { fetching = null; });
    return fetching;
  }

  function spawnFec() {
    clearTimeout(st.timer);
    if (!st.want || st.proc) return;
    // 这个版本只认 -k。错误行可能回显参数，脱敏要用启动时的密钥（重连后 st.key 可能变了）。
    const key = st.key;
    const args = ['-c', `-l127.0.0.1:${LOCAL_PORT}`, `-r${st.target}`, '-f20:6', '-k', key, '--timeout', '3', '--report', '5'];
    const p = spawn(exe, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    st.proc = p; st.state = 'starting'; st.err = ''; st.startedAt = Date.now(); st.rxPkts = 0; st.txPkts = 0; st.rxAt = 0;
    let tail = '';
    for (const output of [p.stdout, p.stderr]) {
      let buf = '';
      output.on('data', (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i); buf = buf.slice(i + 1);
          if (/listening at/.test(line)) { st.state = 'up'; st.backoff = 2000; }
          // 统计是累计数：VPS→本机的原始包数涨了 = 画面在到
          const m = /client-->server:\(original:(\d+) pkt.*server-->client:\(original:(\d+) pkt/.exec(line);
          if (m) {
            const tx = Number(m[1]), rx = Number(m[2]);
            if (rx > st.rxPkts) st.rxAt = Date.now();
            st.rxPkts = rx; st.txPkts = tx;
          }
          if (/\[(ERROR|FATAL)\]/.test(line)) tail = line.split(key).join('***').replace(/^\[[^\]]*\]/, '').slice(0, 200);
        }
        if (buf.length > 8192) buf = '';
      });
    }
    p.on('error', (e) => { st.err = '纠错程序启动失败：' + e.message; });
    p.on('close', (code) => {
      st.proc = null;
      if (!st.want) { st.state = 'off'; return; }
      st.state = 'down';
      st.err = st.err || tail || `纠错程序退出（${code}）${code === 1 ? '：本机 UDP 60997 可能被占用' : ''}`;
      log('纠错程序退出:', st.err);
      st.timer = setTimeout(spawnFec, st.backoff);
      st.backoff = Math.min(st.backoff * 2, 30e3);
    });
  }

  // 开视频串流：本机纠错程序就位 → VPS 上按档位起 Selkies
  async function start({ tier, resize }) {
    if (!tun.remote) return { ok: false, error: '隧道未连接' };
    if (!TIERS.includes(tier)) tier = 'balanced';
    const remote = tun.remote;
    const { fec: key, fecPort = 60996 } = tun.remote;
    if (!key) return { ok: false, fallback: true, error: '服务端版本旧，还没有远程桌面视频：重新部署服务端' };
    try { await ensureExe(); } catch (e) { return { ok: false, fallback: true, error: e.message }; }
    const cfg = getCfg();
    let ip = cfg.host;
    try { ip = (await dns.lookup(cfg.host, { family: 4 })).address; } catch { /* 写的就是 IP 或解析不了，原样用 */ }
    const target = `${ip}:${fecPort}`;
    // 旧请求的下载或解析可能晚于切换完成，不能去停新服务器刚启动的通道。
    if (remote !== tun.remote) return { ok: false, error: '服务器已切换' };
    if (st.proc && (st.target !== target || st.key !== key)) await stopFec();
    if (remote !== tun.remote) return { ok: false, error: '服务器已切换' };
    st.want = true; st.target = target; st.key = key;
    if (!st.proc) spawnFec();
    let r;
    try { r = await agentReq('/desktop/stream', { method: 'POST', body: { tier, resize: Boolean(resize) }, timeout: 95e3 }); } catch (e) {
      return { ok: false, error: e.message };
    }
    if (r.error === 'busy') return { ok: false, error: '桌面正在启动或切换，稍等再试' };
    // 退出码 3 = VPS 上没装好，直接用兼容模式
    if (!r.ok) return { ok: false, fallback: r.code === 3, error: String(r.out || '启动失败').trim().split('\n').slice(-3).join(' ') };
    return { ok: true, tier, port: getCfg().local.stream, startedAt: st.startedAt };
  }

  function stopFec() {
    st.want = false;
    clearTimeout(st.timer);
    st.state = 'off';
    if (!st.proc) return;
    const p = st.proc;
    const closed = new Promise((resolve) => p.once('close', resolve));
    p.kill();
    return closed;
  }

  function state() {
    return {
      fec: st.state, err: st.err, running: Boolean(st.proc), startedAt: st.startedAt,
      rxPkts: st.rxPkts, txPkts: st.txPkts, rxAgo: st.rxAt ? Date.now() - st.rxAt : null,
    };
  }

  return { start, stopFec, state, exe };
};
