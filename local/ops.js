'use strict';
// ============================================================================
// 本机主程序的扩展：本机桥接（SSH -R）/ 聊天记录同步到本机 / 网络急救 / 主机指纹
// 由 server.js 引入，所有状态都在本机这一侧。
// ============================================================================
const fs = require('fs');
const path = require('path');
const { writeJson, writeText } = require('../remote/jsonfile.js');
const { winToast } = require('./win-toast.js');
const { sshEnv } = require('../remote/platform/ssh-env.js'); // ssh 只带白名单环境（12-10 防封 S1）
const net = require('net');
const http = require('http');
const { spawn, execFile } = require('child_process');

const BRIDGE_PORTS = Array.from({ length: 20 }, (_, i) => 17601 + i); // 和 VPS 上 harden.sh --bridge 放行的端口一致
const NAME_RE = /^[A-Za-z0-9_-]{1,40}$/;

module.exports = function ops(ctx) {
  const { getCfg, saveConfig, sshArgs, SSH_BIN, tun, agentReq, log, STATE_DIR, expandHome, bulk } = ctx;
  const target = () => `${getCfg().user}@${getCfg().host}`;

  // ---------------------------------------------------------------- 工具
  function portOpen(host, port, timeout = 1200) {
    return new Promise((resolve) => {
      const t0 = Date.now();
      const s = net.createConnection({ host, port });
      const done = (ok) => { s.destroy(); resolve(ok ? Date.now() - t0 : null); };
      s.setTimeout(timeout, () => done(false));
      s.on('connect', () => done(true));
      s.on('error', () => done(false));
    });
  }
  function sshExec(cmd, timeout = 30e3) {
    return new Promise((resolve) => {
      const t0 = Date.now();
      execFile(SSH_BIN, sshArgs(['-T', target(), cmd]), { timeout, windowsHide: true, env: sshEnv() }, (err, stdout, stderr) => {
        resolve({ ok: !err, ms: Date.now() - t0, out: String(stdout).trim(), err: String(stderr || (err && err.message) || '').trim() });
      });
    });
  }

  // ---------------------------------------------------------------- 主机指纹
  let hk = { at: 0, v: null };
  function hostKey() {
    if (ctx.hostKeys) {
      const c = getCfg();
      return ctx.hostKeys.lookup(c.host, c.port);
    }
    if (Date.now() - hk.at < 600e3) return Promise.resolve(hk.v);
    const c = getCfg();
    const keygen = path.join(path.dirname(SSH_BIN), process.platform === 'win32' && SSH_BIN !== 'ssh' ? 'ssh-keygen.exe' : 'ssh-keygen');
    const name = Number(c.port) === 22 ? c.host : `[${c.host}]:${c.port}`;
    return new Promise((resolve) => {
      execFile(keygen, ['-l', '-F', name], { timeout: 10e3, windowsHide: true }, (err, stdout) => {
        const lines = String(stdout).split('\n').filter((l) => /SHA256:/.test(l));
        const pick = lines.find((l) => /ED25519/.test(l)) || lines[0];
        const m = pick && pick.match(/(\S+)\s+(SHA256:\S+)/);
        hk = { at: Date.now(), v: m ? { type: m[1], fp: m[2] } : null };
        resolve(hk.v);
      });
    });
  }

  // ---------------------------------------------------------------- 单独的转发连接（桥接 -R、端口转发 -L 各一条）
  // 和主隧道分开：开关某一条时只重连这一条 ssh，不会打断终端和桌面。
  // fwdArgs() 返回当前要开的 ['-R', '...'] / ['-L', '...'] 列表，空 = 不需要连接。
  const channels = new Set();
  function fwdProc(label, fwdArgs, errHint) {
    const s = { proc: null, key: '', state: 'off', err: '', backoff: 2000, upAt: 0, retry: null };
    let closed = Promise.resolve(), draining = false;
    function stop() {
      clearTimeout(s.retry); s.retry = null;
      s.key = ''; s.state = 'off'; s.err = ''; s.backoff = 2000;
      if (s.proc && !draining) { draining = true; s.proc.kill(); }
      return closed;
    }
    function sync() {
      if (s.dead || !ctx.active() || !getCfg().host) return;
      const F = fwdArgs();
      const key = F.length ? [target(), getCfg().port || 22, ...F].join(' ') : '';
      if (draining || (s.key === key && (s.proc || s.retry || !key))) return;
      if (s.proc) { stop(); return; } // 等 close 释放监听端口后才重新计算规则
      clearTimeout(s.retry); s.retry = null;
      if (!key) { stop(); return; }
      if (s.key !== key) s.backoff = 2000;
      s.key = key; s.err = '';
      const p = spawn(SSH_BIN, sshArgs(['-N', '-T', '-o', 'ExitOnForwardFailure=yes', ...F, target()]), { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true, env: sshEnv() });
      s.proc = p; s.state = 'connecting'; s.upAt = Date.now();
      let errBuf = '';
      p.stderr.on('data', (d) => { errBuf = (errBuf + d).slice(-1000); });
      const upTimer = setTimeout(() => { if (!draining) { s.state = 'up'; s.backoff = 2000; log(label + ': up', s.key); } }, 3000);
      p.on('error', (e) => { errBuf = e.message; });
      closed = new Promise((resolve) => p.once('close', (code) => {
        clearTimeout(upTimer);
        s.proc = null;
        resolve();
        if (draining) { draining = false; sync(); return; }
        if (!ctx.active() || s.dead) return;
        const msg = errBuf.trim().split('\n').filter(Boolean).pop() || `ssh 退出（${code}）`;
        s.state = 'down'; s.err = errHint(msg) || msg;
        log(label + ': down', s.err);
        s.retry = setTimeout(() => { s.retry = null; sync(); }, s.backoff);
        s.backoff = Math.min(s.backoff * 2, 60e3);
      }));
    }
    const timer = setInterval(sync, 5000);
    channels.add(stop);
    return { s, sync, stop, kill() { s.dead = true; clearInterval(timer); channels.delete(stop); return stop(); } };
  }

  // ---------------------------------------------------------------- 走 VPS 网络的本机浏览器
  // 一条 ssh -D（SOCKS5）+ 单独的 Edge 资料目录（每个 Claude 账号一个）：登录 claude.ai、看额度时 IP 和 VPS 上的 Claude Code 一致。
  // 断了就打不开网页，不会悄悄改走本机网络：浏览器只配了这个代理（不回落直连），本机 DNS 也关掉（域名交给 VPS 解析），
  // WebRTC 只许走代理（不暴露本机 IP）。代理在第一次打开时才连，控制台退出时断。
  const vn = { on: false };
  const socksPort = () => Number(getCfg().local && getCfg().local.socks) || Number(getCfg().local && getCfg().local.agent) + 5 || 17695;
  const sp = fwdProc('VPS 网络', () => (vn.on ? ['-D', `127.0.0.1:${socksPort()}`] : []),
    (msg) => (/bind|Address already in use|cannot listen/i.test(msg) ? `本机 ${socksPort()} 端口被别的程序占了` : ''));
  // 经代理连 VPS 自己的管理接口：通了说明 ssh -D 真的能转发（只看端口开着不够）
  function socksProbe(timeout = 4000) {
    return new Promise((resolve) => {
      const s = net.createConnection({ host: '127.0.0.1', port: socksPort() });
      let step = 0; let buf = Buffer.alloc(0);
      const done = (ok) => { s.destroy(); resolve(ok); };
      s.setTimeout(timeout, () => done(false));
      s.on('error', () => done(false));
      s.on('connect', () => s.write(Buffer.from([5, 1, 0])));
      s.on('data', (d) => {
        buf = Buffer.concat([buf, d]);
        if (step === 0 && buf.length >= 2) {
          if (buf[0] !== 5 || buf[1] !== 0) return done(false);
          buf = buf.subarray(2); step = 1;
          const port = 7690; // VPS 上 agent 的端口（只在 VPS 的 127.0.0.1 监听）
          s.write(Buffer.from([5, 1, 0, 1, 127, 0, 0, 1, port >> 8, port & 255]));
        } else if (step === 1 && buf.length >= 2) done(buf[1] === 0);
      });
    });
  }
  async function vpsNetUp() {
    const at = ctx.generation();
    vn.on = true; sp.sync();
    for (let i = 0; i < 20; i++) {
      const ok = await socksProbe(2500);
      if (ctx.generation() !== at) throw new Error('服务器已切换');
      if (ok) return true;
      if (sp.s.state === 'down' && sp.s.err) throw new Error('连不上 VPS 网络：' + sp.s.err);
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error('连不上 VPS 网络（代理 10 秒内没通）');
  }
  async function vpsNetOpen(b) {
    const slot = String(b.slot || 'default');
    if (!NAME_RE.test(slot)) throw new Error('账号名不对');
    const url = String(b.url || 'https://claude.ai/').trim();
    if (!/^https?:\/\/[^\s"<>]+$/.test(url) || url.length > 4000) throw new Error('只能打开 http(s) 网址');
    const exe = ctx.findBrowser();
    if (!exe) throw new Error('没找到 Edge 或 Chrome');
    await vpsNetUp(); // 代理不通就不开浏览器
    const dir = path.join(STATE_DIR, 'vpsnet', slot);
    fs.mkdirSync(dir, { recursive: true });
    const args = [
      `--user-data-dir=${dir}`,
      `--proxy-server=socks5://127.0.0.1:${socksPort()}`,
      '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1',
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
      // 不加载扩展：登录了浏览器账号会同步下来 VPN / 代理扩展，它们会盖掉上面的 --proxy-server，
      // 流量不走 VPS（11-26 实测：同步来的无忧行 / NordVPN 让 accounts.google.com 打不开）
      '--disable-extensions',
      '--no-first-run', '--no-default-browser-check', '--new-window', url,
    ];
    spawn(exe, args, { detached: true, stdio: 'ignore', windowsHide: false }).unref();
    log('VPS 网络浏览器', slot, url.slice(0, 80));
    return { ok: true };
  }
  // ---------------------------------------------------------------- Codex 浏览器登录：临时把本机 1455 转到 VPS（codex login 的回调口），20 分钟后自动关
  const CL_PORT = 1455;
  const cl = { until: 0 };
  const clp = fwdProc('Codex 浏览器登录', () => (Date.now() < cl.until ? ['-L', `127.0.0.1:${CL_PORT}:127.0.0.1:${CL_PORT}`] : []),
    (msg) => (/bind|Address already in use|cannot listen/i.test(msg) ? `本机 ${CL_PORT} 端口被别的程序占了（本机是不是也开着 Codex 登录？关掉再试）` : ''));
  // 用系统默认浏览器打开网址：不经 cmd（登录网址里有 % 和 &，cmd 会展开 / 截断），交给 url.dll
  function openUrl(url) {
    url = String(url || '').trim();
    if (!/^https?:\/\/[^\s"'<>^`|\\]+$/.test(url) || url.length > 4000) throw new Error('只能打开 http(s) 网址');
    if (process.platform === 'win32') spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    else spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref(); // guard:ok 图形程序：打开浏览器
    return { ok: true };
  }
  async function codexWebLogin(b) {
    if (b.action === 'open') return openUrl(b.url);
    if (b.action === 'stop') { cl.until = 0; clp.sync(); return { ok: true }; }
    if (b.action !== 'start') throw new Error('bad action');
    const at = ctx.generation();
    cl.until = Date.now() + 20 * 60e3; clp.sync();
    for (let i = 0; i < 24; i++) {
      if (at !== ctx.generation()) throw new Error('服务器已切换');
      if (clp.s.state === 'down' && clp.s.err) { cl.until = 0; clp.sync(); throw new Error(clp.s.err); }
      if (clp.s.proc && (await portOpen('127.0.0.1', CL_PORT, 500)) != null) return { ok: true, until: cl.until };
      await new Promise((r) => setTimeout(r, 500));
    }
    cl.until = 0; clp.sync();
    throw new Error('登录回调通道 12 秒内没连上');
  }
  function vpsNetState() { return { on: vn.on, state: sp.s.state, err: sp.s.err, port: socksPort(), since: sp.s.upAt }; }
  async function vpsNetAction(b) {
    if (b.action === 'open') return vpsNetOpen(b);
    if (b.action === 'start') { await vpsNetUp(); return { ok: true, ...vpsNetState() }; } // 只连代理、不开浏览器

    if (b.action === 'stop') { vn.on = false; sp.sync(); return { ok: true }; }
    if (b.action === 'check') { const ok = vn.on && await socksProbe(); return { ok, ...vpsNetState() }; }
    throw new Error('bad action');
  }

  // ---------------------------------------------------------------- 本机桥接
  // 每条桥接 = VPS 的 127.0.0.1:remote → 本机 127.0.0.1:local，全部开着的共用一条 ssh -R。
  let fingerprint = '';
  const ruleKey = (fp = fingerprint) => JSON.stringify([getCfg().host.toLowerCase(), Number(getCfg().port || 22), getCfg().user, ...(fp ? [fp] : [])]);
  const disabled = (list = []) => list.map((x) => ({ ...x, on: false }));
  function migrateRules() {
    const c = getCfg();
    if (c.serverRules || (!c.bridges && !c.forwards)) return;
    // 旧全局列表没有来源标记。按升级时的目标留档，发行版要用户确认后再打开。
    const legacy = (list) => ctx.product ? disabled(list) : list || [];
    saveConfig({ serverRules: c.host ? { [ruleKey()]: { bridges: legacy(c.bridges), forwards: legacy(c.forwards) } } : {} });
  }
  function selectRules(fp) {
    // 同地址重装后是另一台主机。只用刚刚通过 SSH 验证的指纹，避免后台重试读到后来确认的新指纹。
    fingerprint = fp;
    const all = { ...getCfg().serverRules };
    const old = all[ruleKey('')];
    if (!old) return;
    // 半成品或旧配置只有地址。首次核对时保留列表，由用户重新打开，之后切回同一指纹可恢复原开关。
    all[ruleKey()] ??= { bridges: disabled(old.bridges), forwards: disabled(old.forwards) };
    delete all[ruleKey('')];
    saveConfig({ serverRules: all });
  }
  const rules = () => (getCfg().serverRules || {})[ruleKey()] || {};
  function saveRules(at, patch) {
    if (!ctx.active() || at !== ctx.generation()) throw new Error('服务器已切换');
    saveConfig({ serverRules: { ...getCfg().serverRules, [ruleKey()]: { ...rules(), ...patch } } });
  }
  const bridges = () => rules().bridges || [];
  const bp = fwdProc('本机桥接',
    () => bridges().filter((b) => b.on).sort((a, b) => a.remote - b.remote).flatMap((b) => ['-R', `127.0.0.1:${b.remote}:127.0.0.1:${b.local}`]),
    (msg) => (/forwarding failed|administratively prohibited/i.test(msg) ? 'VPS 不允许这个转发：在 VPS 上运行 bash ~/vps-console/harden.sh --bridge' : ''));
  const br = bp.s; const syncBridge = bp.sync;

  // ---------------------------------------------------------------- 端口转发（VPS → 本机）
  // 在 VPS 上跑 vite / jupyter 之类，用本机浏览器打开：本机 127.0.0.1:local → VPS 127.0.0.1:remote，共用一条 ssh -L。
  // 控制台自己用的端口不让转：6085/6086 是没有门卫的视频 / 兼容模式内部口，转出来就绕过了 Host 检查。
  const INTERNAL = new Set([3001, 3002, 5900, 5901, 5902, 6080, 6081, 6085, 6086, 7681, 7690, 60996]);
  const forwards = () => rules().forwards || [];
  const fp = fwdProc('端口转发',
    () => forwards().filter((f) => f.on).sort((a, b) => a.local - b.local).flatMap((f) => ['-L', `127.0.0.1:${f.local}:127.0.0.1:${f.remote}`]),
    (msg) => (/bind|Address already in use|cannot listen/i.test(msg) ? '本机有端口被别的程序占了：把那一条的本机端口改一个' : ''));
  const ownPorts = () => new Set([Number(getCfg().uiPort), ctx.deskAgent, socksPort(), ...Object.values(getCfg().local || {}).map(Number), ...BRIDGE_PORTS]);
  async function forwardStatus() {
    const list = forwards();
    let remote = {};
    if (tun.remote && list.length) {
      try { remote = await agentReq('/listening?ports=' + list.map((f) => f.remote).join(','), { timeout: 8e3 }); } catch { /* 隧道忙 */ }
    }
    // 本机端口：开着的看能不能连上（转发通了），关着的看有没有被别的程序占
    const rows = await Promise.all(list.map(async (f) => ({ ...f, remoteUp: remote[f.remote] ?? null, localBusy: (await portOpen('127.0.0.1', f.local, 600)) != null })));
    return { list: rows, tunnel: { state: fp.s.state, err: fp.s.err, since: fp.s.upAt } };
  }
  function cleanForward(x, old, list) {
    const remote = Number(x.remote);
    if (!(remote > 0 && remote < 65536)) throw new Error('VPS 端口不对');
    if (INTERNAL.has(remote)) throw new Error(`${remote} 是控制台自己用的端口，不用转（终端、桌面、工作台在各自页面里打开）`);
    const local = Number(x.local) || remote;
    if (!(local >= 1024 && local < 65536)) throw new Error('本机端口要在 1024–65535 之间');
    if (ownPorts().has(local)) throw new Error(`本机 ${local} 是控制台自己用的，换一个`);
    if (list.some((f) => f.local === local && (!old || f.id !== old.id))) throw new Error(`本机 ${local} 已经被另一条转发用了`);
    const name = String(x.name || '').trim().slice(0, 30) || `端口 ${remote}`;
    return { id: old ? old.id : Date.now().toString(36), name, remote, local, on: old ? old.on : false, path: String(x.path || '/').trim().slice(0, 200) || '/' };
  }
  async function forwardAction(b) {
    const at = ctx.generation();
    const list = forwards().map((x) => ({ ...x }));
    const i = list.findIndex((x) => x.id === b.id);
    const save = (l) => { saveRules(at, { forwards: l }); fp.sync(); };
    if (b.action === 'save') {
      const old = i >= 0 ? list[i] : null;
      const nf = cleanForward(b.forward || {}, old, list);
      if (list.length >= 30 && !old) throw new Error('最多 30 条');
      if (b.on) nf.on = true;
      if (nf.on && (!old || !old.on || old.local !== nf.local) && (await portOpen('127.0.0.1', nf.local, 600)) != null) {
        throw new Error(`本机 ${nf.local} 已经有程序在用，换一个本机端口`);
      }
      if (i >= 0) list[i] = nf; else list.push(nf);
      save(list);
      return { ok: true, id: nf.id };
    }
    if (i < 0) throw new Error('没有这条转发');
    if (b.action === 'toggle') {
      if (b.on && !list[i].on && (await portOpen('127.0.0.1', list[i].local, 600)) != null) {
        throw new Error(`本机 ${list[i].local} 已经有程序在用，先编辑这一条换个本机端口`);
      }
      list[i].on = Boolean(b.on);
      save(list);
      return { ok: true };
    }
    if (b.action === 'delete') { list.splice(i, 1); save(list); return { ok: true }; }
    if (b.action === 'open') {
      // 用系统默认浏览器打开（不在控制台窗口里开：那是本机程序自己的页面）
      const url = `http://127.0.0.1:${list[i].local}${list[i].path.startsWith('/') ? list[i].path : '/' + list[i].path}`;
      // 不放 % 和引号：cmd 在引号里也会展开 %变量%
      if (!/^http:\/\/127\.0\.0\.1:\d+\/[\w\-./?=&#~+:]*$/.test(url)) throw new Error('路径里有不支持的字符（% 和引号）');
      if (process.platform === 'win32') spawn('cmd.exe', ['/d', '/s', '/c', `"start "" "${url}""`], { windowsVerbatimArguments: true, detached: true, stdio: 'ignore', windowsHide: true }).unref();
      else spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref(); // guard:ok 图形程序：打开浏览器
      return { ok: true, url };
    }
    throw new Error('bad action');
  }

  function regUrl(b) { return `http://127.0.0.1:${b.remote}${b.reg.path || '/mcp'}`; }
  const fill = (s, b) => String(s).replace(/\{port\}/g, String(b.remote));
  async function registerMcp(b) {
    if (!b.reg || b.reg.type === 'none') return;
    const body = { action: 'add', name: b.name, transport: b.reg.type, slot: b.reg.slot || 'default' };
    if (b.reg.type === 'stdio') {
      body.command = fill(b.reg.command || '', b).trim().split(/\s+/).filter(Boolean);
      body.env = Object.fromEntries(String(b.reg.env || '').split(/[\n;]+/).map((l) => l.trim()).filter(Boolean).map((l) => {
        const i = l.indexOf('='); return [l.slice(0, i).trim(), fill(l.slice(i + 1).trim(), b)];
      }));
    } else body.url = regUrl(b);
    await agentReq('/mcp', { method: 'POST', body, timeout: 40e3 });
  }
  async function unregisterMcp(b) {
    if (!b.reg || b.reg.type === 'none') return;
    await agentReq('/mcp', { method: 'POST', body: { action: 'remove', name: b.name, slot: b.reg.slot || 'default' }, timeout: 40e3 });
  }
  async function bridgeStatus() {
    const list = bridges();
    let remote = {};
    if (tun.remote && list.length) {
      try { remote = await agentReq('/listening?ports=' + list.map((b) => b.remote).join(','), { timeout: 8e3 }); } catch { /* 隧道忙 */ }
    }
    const rows = await Promise.all(list.map(async (b) => ({
      ...b, localUp: (await portOpen('127.0.0.1', b.local, 600)) != null, remoteUp: remote[b.remote] ?? null,
    })));
    return { list: rows, tunnel: { state: br.state, err: br.err, since: br.upAt }, ports: [BRIDGE_PORTS[0], BRIDGE_PORTS[BRIDGE_PORTS.length - 1]] };
  }
  function cleanBridge(x, old) {
    const name = String(x.name || '').trim();
    if (!NAME_RE.test(name)) throw new Error('名字只能用字母、数字、- 和 _（会作为 MCP 名字）');
    const local = Number(x.local);
    if (!(local > 0 && local < 65536)) throw new Error('本机端口不对');
    const type = ['none', 'http', 'sse', 'stdio'].includes(x.reg && x.reg.type) ? x.reg.type : 'none';
    const reg = { type, slot: 'default' };
    if (type === 'http' || type === 'sse') {
      reg.path = String(x.reg.path || '/mcp').trim();
      if (!/^\/[\w./-]*$/.test(reg.path)) throw new Error('路径要以 / 开头');
    }
    if (type === 'stdio') {
      reg.command = String(x.reg.command || '').trim();
      reg.env = String(x.reg.env || '').trim();
      if (!reg.command) throw new Error('填写 VPS 上启动 MCP 的命令');
    }
    return { id: old ? old.id : Date.now().toString(36), name, local, remote: old ? old.remote : 0, on: old ? old.on : false, reg, note: String(x.note || '').slice(0, 80) };
  }
  async function bridgeAction(b) {
    const at = ctx.generation();
    const list = bridges().map((x) => ({ ...x }));
    const i = list.findIndex((x) => x.id === b.id);
    const save = (l) => { saveRules(at, { bridges: l }); syncBridge(); };
    if (b.action === 'save') {
      const old = i >= 0 ? list[i] : null;
      const nb = cleanBridge(b.bridge || {}, old);
      if (list.some((x) => x.name === nb.name && x.id !== nb.id)) throw new Error('名字重复了');
      if (!nb.remote) {
        const used = new Set(list.map((x) => x.remote));
        nb.remote = BRIDGE_PORTS.find((p) => !used.has(p));
        if (!nb.remote) throw new Error('桥接最多 20 条');
      }
      // 开着的桥接改了设置：先撤掉旧注册，存好后按新设置重新注册
      if (old && old.on) { try { await unregisterMcp(old); } catch { /* 旧的不在也行 */ } }
      if (i >= 0) list[i] = nb; else list.push(nb);
      save(list);
      if (nb.on) await registerMcp(nb);
      return { ok: true };
    }
    if (i < 0) throw new Error('没有这条桥接');
    if (b.action === 'toggle') {
      list[i].on = Boolean(b.on);
      save(list);
      let warn = '';
      try { if (list[i].on) await registerMcp(list[i]); else await unregisterMcp(list[i]); } catch (e) { warn = 'MCP 注册没成功：' + e.message; }
      return { ok: true, warn };
    }
    if (b.action === 'delete') {
      const [gone] = list.splice(i, 1);
      save(list);
      if (gone.on) { try { await unregisterMcp(gone); } catch { /* 忽略 */ } }
      return { ok: true };
    }
    throw new Error('bad action');
  }

  // ---------------------------------------------------------------- 完成通知
  // VPS 上 Claude 的 Stop / Notification 钩子写事件，这里每 4 秒取一次（页面最小化时也照常取）：
  //   窗口正看着那个终端 → 什么都不做；控制台开着但在看别处 → 页面里提示 + 标签角标；窗口不在前台 → Windows 系统通知。
  const nt = { since: null, seq: 0, list: [], focus: { focused: false, at: 0, page: '', term: '' }, ensured: '', busy: false, err: '' };
  const notifyCfg = () => ({ on: true, toast: true, ...(getCfg().notify || {}) });
  async function pollEvents() {
    if (nt.busy || !tun.remote || !notifyCfg().on) return;
    nt.busy = true;
    try {
      // 每次连上（换了服务器、VPS 重装控制台、加了账号）确认一遍钩子在
      const ensureKey = `${getCfg().host}|${tun.since}`;
      if (nt.ensured !== ensureKey) {
        const st = await agentReq('/notify', { timeout: 10e3 });
        if (!st.all) await agentReq('/notify', { method: 'POST', body: { on: true }, timeout: 20e3 });
        nt.ensured = ensureKey;
      }
      // 第一次只记下 VPS 的当前时间（两边时钟可能差几秒，用 VPS 的时间比），之前的旧事件不提醒
      if (nt.since == null) { nt.since = (await agentReq('/events?since=9e15', { timeout: 8e3 })).now; return; }
      const r = await agentReq('/events?since=' + nt.since, { timeout: 8e3 });
      for (const e of r.list) {
        nt.since = Math.max(nt.since, e.t);
        const ev = { ...e, seq: ++nt.seq };
        nt.list.push(ev);
        deliver(ev);
      }
      nt.list = nt.list.slice(-30);
      nt.err = '';
    } catch (e) { nt.err = e.message; } finally { nt.busy = false; }
  }
  setInterval(pollEvents, 4000);
  // Notify = VPS 上 vpsc-notify 命令发的（渲染完成等），标题正文由命令给
  const evTitle = (e) => (e.ev === 'Notify' ? e.title || 'VPS 提醒' : e.ev === 'Flow' ? 'AI 工作流' : e.ev === 'Chat' ? '主控 Claude 回复了' : e.ev === 'Notification' ? 'Claude 在等你确认' : 'Claude 做完了');
  const evWhere = (e) => e.ev === 'Flow' || e.ev === 'Notify' || e.ev === 'Chat' ? e.msg : (e.sess ? `终端 ${e.sess}` : '工作台') + (e.cwd ? ` · ${e.cwd.replace(/^\/home\/[^/]+/, '~')}` : '');
  const windowOpen = () => nt.focus.at > 0 && Date.now() - nt.focus.at < 180e3;
  function deliver(e) {
    const f = nt.focus;
    const watching = f.focused && Date.now() - f.at < 120e3;
    if (watching) return; // 页面自己会从 /api/notify 拿到并提示
    if (!notifyCfg().toast) return;
    // 控制台窗口没开（页面 3 分钟没报到；开着的页面每 60 秒报一次，最小化也报）→ 不弹系统通知。
    // 事件照样留在 nt.list 里，打开窗口能看到。用户 11-28：没打开控制台不该弹窗
    if (!windowOpen()) return;
    toastQueue.push(e);
    clearTimeout(toastTimer);
    toastTimer = setTimeout(flushToasts, 1500); // 一下子来好几条时合成一个
  }
  let toastQueue = []; let toastTimer = null;
  function flushToasts() {
    const q = toastQueue; toastQueue = [];
    if (!q.length) return;
    const e = q[q.length - 1];
    const title = q.length > 1 ? `VPS：${q.length} 条提醒` : evTitle(e);
    const body = q.length > 1 ? q.map((x) => x.ev === 'Notify' || x.ev === 'Flow' || x.ev === 'Chat' ? `${evTitle(x)} · ${x.msg}` : `${x.ev === 'Notification' ? '等确认' : '做完了'} · ${x.sess || '工作台'}`).join('\n') : [e.msg && e.ev === 'Notification' ? e.msg : '', evWhere(e)].filter(Boolean).join('\n');
    systemToast(title, body);
  }
  // Windows 系统通知（local/win-toast.js，回环的 /api/loop-notify 也用它）
  function systemToast(title, body) { winToast(title, body, (why) => log('系统通知失败', why)); }
  function notifyState() {
    return { seq: nt.seq, list: nt.list.slice(-10), cfg: notifyCfg(), err: nt.err };
  }
  async function notifyAction(b) {
    if (b.action === 'focus') {
      nt.focus = { focused: Boolean(b.focused), at: Date.now(), page: String(b.page || ''), term: String(b.term || '') };
      return { ok: true };
    }
    if (b.action === 'set') {
      const next = { ...notifyCfg() };
      if (typeof b.on === 'boolean') next.on = b.on;
      if (typeof b.toast === 'boolean') next.toast = b.toast;
      if (typeof b.on === 'boolean' && tun.remote) await agentReq('/notify', { method: 'POST', body: { on: b.on }, timeout: 20e3 });
      saveConfig({ notify: next });
      nt.ensured = b.on ? '' : nt.ensured;
      return { ok: true, cfg: next };
    }
    if (b.action === 'test') { systemToast('VPS 控制台', '这是一条测试通知：Claude 做完或等你确认时会这样提醒'); return { ok: true }; }
    throw new Error('bad action');
  }

  // ---------------------------------------------------------------- 聊天记录同步到本机
  const CS_FILE = path.join(STATE_DIR, 'chat-sync.json');
  const cs = { busy: false, last: 0, lastOk: 0, err: '', added: 0, total: 0 };
  const csDir = () => path.resolve(expandHome((getCfg().chatSync && getCfg().chatSync.dir) || '~/Documents/VPS对话归档'));
  const safeSeg = (s) => String(s).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '') || '_';
  function destOf(rel) {
    const parts = rel.split('/');
    if (parts[0] === '.chats') return path.join(csDir(), '_主目录', safeSeg(parts[1]));
    return path.join(csDir(), safeSeg(parts[0]), safeSeg(parts[parts.length - 1]));
  }
  function agentRaw(p) {
    return new Promise((resolve, reject) => {
      if (!tun.remote) return reject(new Error('隧道未连接'));
      const port = bulk.up ? getCfg().local.bulk : getCfg().local.agent;
      const r = http.get({ host: '127.0.0.1', port, path: p, agent: false, timeout: 30e3, headers: { 'x-vpsc-token': tun.remote.token } }, (res) => {
        const bufs = []; res.on('data', (c) => bufs.push(c));
        res.on('end', () => (res.statusCode === 200 ? resolve(Buffer.concat(bufs)) : reject(new Error('HTTP ' + res.statusCode))));
      });
      r.on('timeout', () => r.destroy(new Error('超时')));
      r.on('error', reject);
    });
  }
  async function syncChats() {
    if (cs.busy || !tun.remote) return cs;
    if (getCfg().chatSync && getCfg().chatSync.on === false) return cs;
    cs.busy = true; cs.last = Date.now(); cs.added = 0;
    try {
      let seen = {};
      try { seen = JSON.parse(fs.readFileSync(CS_FILE, 'utf8')); } catch { /* 第一次 */ }
      const idx = await agentReq('/chats/index', { timeout: 30e3 });
      cs.total = idx.files.length;
      for (const f of idx.files) {
        const dest = destOf(f.p);
        if (seen[f.p] === f.m && fs.existsSync(dest)) continue;
        const buf = await agentRaw('/chats/file?p=' + encodeURIComponent(f.p));
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        if (!writeText(dest, buf, { preserveMode: true })) throw new Error('聊天记录保存失败：' + dest);
        seen[f.p] = f.m; cs.added++;
      }
      if (!writeJson(CS_FILE, seen, undefined, { preserveMode: true })) throw new Error('聊天同步进度保存失败');
      cs.err = ''; cs.lastOk = Date.now();
      if (cs.added) log(`聊天记录同步：新增/更新 ${cs.added} 份 → ${csDir()}`);
    } catch (e) { cs.err = e.message; } finally { cs.busy = false; }
    return cs;
  }
  setInterval(syncChats, 5 * 60e3);
  let firstSync = setInterval(() => { if (tun.remote) { clearInterval(firstSync); setTimeout(syncChats, 20e3); } }, 3000);

  // ---------------------------------------------------------------- 网络急救
  const UNIT = { 'restart-agent': 'vpsc-agent', 'restart-ttyd': 'vpsc-ttyd', 'restart-cloudcli': 'vpsc-cloudcli' };
  async function rescue(action) {
    const c = getCfg();
    if (!c.host) throw new Error('还没配置服务器地址');
    if (action === 'tcp') {
      const ms = [];
      for (let i = 0; i < 3; i++) ms.push(await portOpen(c.host, c.port, 5000));
      const ok = ms.filter((x) => x != null);
      return { ok: ok.length > 0, msg: ok.length ? `TCP ${c.port} 端口通，握手 ${ms.map((x) => (x == null ? '超时' : x + ' ms')).join(' / ')}` : `连不上 ${c.port} 端口：VPS 关机了、IP 被封，或本机网络断了` };
    }
    if (action === 'ssh') {
      const r = await sshExec('echo ok; uptime -p', 25e3);
      return { ok: r.ok, msg: r.ok ? `SSH 登录正常（${r.ms} ms）· ${r.out.split('\n').pop()}` : 'SSH 登录失败：' + (r.err || '无输出') };
    }
    if (UNIT[action]) {
      const u = UNIT[action];
      const cmd = u === 'vpsc-cloudcli'
        ? 'systemctl --user is-active -q vpsc-cloudcli && systemctl --user restart vpsc-cloudcli && echo 已重启 || echo 工作台本来就没开'
        : `systemctl --user restart ${u} && systemctl --user is-active ${u}`;
      const r = await sshExec(cmd, 40e3);
      return { ok: r.ok, msg: r.ok ? `${u}：${r.out}` : '失败：' + r.err };
    }
    if (action === 'desktop-stop') {
      const r = await sshExec('bash ~/vps-console/desktop.sh stop >/dev/null 2>&1; echo 已停止', 40e3);
      return { ok: r.ok, msg: r.ok ? '远程桌面已强制停止，到远程桌面页重新启动即可' : '失败：' + r.err };
    }
    if (action === 'open-ssh') {
      if (process.platform !== 'win32') throw new Error('只支持 Windows');
      const key = expandHome(c.identityFile);
      const config = ctx.hostKeys ? ' -F "%VPSC_SSH_CONFIG%"' : '';
      const line = `"start "VPS SSH" "${SSH_BIN}"${config} -i "${key}" -p ${Number(c.port)} -o IdentitiesOnly=yes ${c.user}@${c.host}"`;
      spawn('cmd.exe', ['/d', '/s', '/c', line], { env: sshEnv(ctx.hostKeys ? { VPSC_SSH_CONFIG: ctx.hostKeys.config } : {}), windowsVerbatimArguments: true, detached: true, stdio: 'ignore' }).unref(); // guard:ok 故意新开 SSH 终端窗口
      return { ok: true, msg: '已在本机新窗口打开 SSH（不经过本程序，程序挂了也能用）' };
    }
    if (action === 'open-archive') {
      fs.mkdirSync(csDir(), { recursive: true });
      spawn('explorer.exe', [csDir()], { detached: true, stdio: 'ignore' }).unref(); // guard:ok 图形程序：资源管理器
      return { ok: true, msg: '已打开' };
    }
    throw new Error('bad action');
  }

  // ---------------------------------------------------------------- 路由
  const handle = async function handle(p, req, res, { json, readBody }) {
    const M = req.method;
    if (p === '/api/hostkey') return json(res, 200, { key: await hostKey() }), true;
    if (p === '/api/bridges' && M === 'GET') return json(res, 200, await bridgeStatus()), true;
    if (p === '/api/bridges' && M === 'POST') {
      try { return json(res, 200, await bridgeAction(await readBody(req))), true; } catch (e) { return json(res, 400, { error: e.message }), true; }
    }
    if (p === '/api/notify' && M === 'GET') return json(res, 200, notifyState()), true;
    if (p === '/api/notify' && M === 'POST') {
      try { return json(res, 200, await notifyAction(await readBody(req))), true; } catch (e) { return json(res, 400, { error: e.message }), true; }
    }
    if (p === '/api/vpsnet' && M === 'GET') return json(res, 200, vpsNetState()), true;
    if (p === '/api/vpsnet' && M === 'POST') {
      try { return json(res, 200, await vpsNetAction(await readBody(req))), true; } catch (e) { return json(res, 400, { error: e.message }), true; }
    }
    if (p === '/api/codex-weblogin' && M === 'POST') {
      try { return json(res, 200, await codexWebLogin(await readBody(req))), true; } catch (e) { return json(res, 400, { error: e.message }), true; }
    }
    if (p === '/api/forwards' && M === 'GET') return json(res, 200, await forwardStatus()), true;
    if (p === '/api/forwards' && M === 'POST') {
      try { return json(res, 200, await forwardAction(await readBody(req))), true; } catch (e) { return json(res, 400, { error: e.message }), true; }
    }
    if (p === '/api/chats' && M === 'GET') return json(res, 200, { ...cs, dir: csDir(), on: !(getCfg().chatSync && getCfg().chatSync.on === false) }), true;
    if (p === '/api/chats' && M === 'POST') {
      const b = await readBody(req);
      if (b.action === 'sync') { await syncChats(); return json(res, 200, { ...cs, dir: csDir() }), true; }
      if (b.action === 'set') {
        const dir = String(b.dir || '').trim();
        if (!dir || !path.isAbsolute(expandHome(dir))) return json(res, 400, { error: '要填完整路径，比如 F:\\AIChat\\claude' }), true;
        saveConfig({ chatSync: { dir, on: b.on !== false } });
        try { fs.unlinkSync(CS_FILE); } catch { /* 换目录后全部重新拉一遍 */ }
        return json(res, 200, { ok: true }), true;
      }
    }
    if (p === '/api/rescue' && M === 'POST') {
      const { action } = await readBody(req);
      try { return json(res, 200, await rescue(action)), true; } catch (e) { return json(res, 400, { error: e.message }), true; }
    }
    return false;
  };
  handle.migrateRules = migrateRules;
  handle.selectRules = selectRules;
  handle.disconnect = () => {
    vn.on = false; cl.until = 0;
    return Promise.all(Array.from(channels, (stop) => stop()));
  };
  handle.notifyState = notifyState;
  handle.fwdProc = fwdProc; // 文件同步（sync.js）的同步通道也用它
  return handle;
};
