'use strict';
// 回环「连接 GitHub」（docs/acceptance/loop-github-connect.md）：用户自己的 GitHub App + 设备码登录 → 列出授权仓库 → 克隆到本机 → 登记成本机节点项目。
// 令牌只在本机窗口服务进程里：加密后私存（platform.privateWrite），不进页面、日志、单子和工作流桥，也不主动交给执行者；页面只拿到用户名和头像。
// 没开节点隔离时执行者和用户同一个 Windows 账号，能自己读到令牌（用户 12-16 接受，弹窗里如实说明）。
// 只给本机窗口用：server.js 的 /api/github 拒绝本机调用令牌，handle() 再拦一次。零依赖：http / https / tls 自己走 CONNECT 代理。
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const tls = require('tls');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');

// GitHub App（Client ID 是公开信息，设备码登录不用 secret）：默认是官方回环的 App，「去安装」直接指到它的安装页。
// 开源 Fork 注册自己的 App 后设环境变量 VPSC_GITHUB_APP_ID（Client ID）和 VPSC_GITHUB_APP_SLUG（App 网址里的名字）；
// 只换了 Client ID 没给名字时「去安装」退回 GitHub 通用的安装列表页，不会指到官方 App。
const OFFICIAL_APP = { clientId: 'Iv23lij2nTrbold4SXr1', slug: 'dogclass' };
function appConfig(env = process.env) {
  const id = String(env.VPSC_GITHUB_APP_ID || '').trim(), rawSlug = env.VPSC_GITHUB_APP_SLUG;
  const custom = /^[A-Za-z0-9._-]{1,64}$/.test(id) && id !== OFFICIAL_APP.clientId;
  const slug = rawSlug != null ? String(rawSlug).trim() : custom ? '' : OFFICIAL_APP.slug;
  return { clientId: custom ? id : OFFICIAL_APP.clientId, slug: /^[A-Za-z0-9-]{1,100}$/.test(slug) ? slug : '' };
}
const { clientId: CLIENT_ID, slug: APP_SLUG } = appConfig();
const WEB = 'https://github.com', API = 'https://api.github.com';
const INSTALL_URL = APP_SLUG ? `https://github.com/apps/${APP_SLUG}/installations/new` : 'https://github.com/settings/installations';
const REVOKE_URL = 'https://github.com/settings/apps/authorizations';
const AVATAR = 'https://avatars.githubusercontent.com';
const MAX_BODY = 4 << 20;
const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const USER_CODE = /^[A-Z0-9]{4}-[A-Z0-9]{4}$/;
const TOKEN = /^[A-Za-z0-9_]{20,255}$/;
const LOGIN = /^[A-Za-z0-9-]{1,39}$/;
const UA = 'loop-github-connect';

const NET = '连不上 GitHub（github.com）。国内网络常见：开好代理再试；回环会用系统代理或你给 Claude / Codex 配的代理。';
const EXPIRED = '验证码过期了，点「重新获取」再来一次。';
const DENIED = '你在 GitHub 上点了取消，没有连接。要连接请重新开始。';
// 401 分不清是撤销、卸载还是过期，说中性的；令牌响应带了 expires_in 的，到点就按「已过期」说（App 现在关着过期，一般不带）
const REVOKED = 'GitHub 授权已失效（可能被撤销、卸载了 App 或已过期），请重新连接。';
const LAPSED = 'GitHub 授权已过期，请重新连接。';
const FORBIDDEN = 'GitHub 拒绝了这次请求：App 可能没有这个仓库的权限。到 GitHub 上调整 App 能访问的仓库。';
const LIMITED = 'GitHub 暂时限流了，过几分钟再试。';
const BUSY = '已经在克隆另一个仓库了，等它完成或先取消。';

const fault = (message, status = 400, extra) => Object.assign(Error(message), { status }, extra);

// 测试可以换成本机假服务；只认 http://127.0.0.1，生产永远是固定的 GitHub
function testBase(raw, fallback) {
  if (!raw) return fallback;
  const u = new URL(raw);
  if (u.protocol !== 'http:' || u.hostname !== '127.0.0.1' || u.username || u.password) throw Error('GitHub 测试地址只认 http://127.0.0.1');
  return u.origin;
}

function deviceError(code) {
  if (code === 'expired_token') return EXPIRED;
  if (code === 'access_denied') return DENIED;
  if (['device_flow_disabled', 'incorrect_client_credentials', 'unsupported_grant_type', 'incorrect_device_code'].includes(code))
    return 'GitHub App 的设备码登录没开或配置不对（' + code + '）。请到 App 设置里勾上「Enable Device Flow」。';
  return code ? 'GitHub 没有完成登录（' + String(code).replace(/[^\w-]/g, '').slice(0, 40) + '）' : '';
}

// ---- 出网代理：环境变量 → 节点设置里给执行者配的代理 → Windows 系统代理 → 直连
function bypass(host, list) {
  return String(list || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
    .some(p => p === '*' || host === p.replace(/^\./, '') || host.endsWith(p.startsWith('.') ? p : '.' + p));
}
function envProxy(env, host) {
  if (bypass(host, env.NO_PROXY ?? env.no_proxy)) return '';
  return env.HTTPS_PROXY || env.https_proxy || env.ALL_PROXY || env.all_proxy || env.HTTP_PROXY || env.http_proxy || '';
}
// Windows 系统代理：{ proxy, bypass }，bypass 是「例外」列表（ProxyOverride，分号分隔，可带 *，<local> 表示不带点的主机名）
function readSystemProxy(run = execFileSync, platform = process.platform) {
  const none = { proxy: '', bypass: '' };
  if (platform !== 'win32') return none;
  try {
    const out = String(run(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe'),
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { windowsHide: true, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }));
    if (!/ProxyEnable\s+REG_DWORD\s+0x0*1\b/i.test(out)) return none;
    const server = (/ProxyServer\s+REG_SZ\s+(\S+)/i.exec(out) || [])[1] || '';
    const bypass = (/ProxyOverride\s+REG_SZ\s+(\S+)/i.exec(out) || [])[1] || '';
    // 「主机:端口」或「http=主机:端口;https=主机:端口;socks=主机:端口」
    const parts = {};
    for (const s of server.split(';')) { const i = s.indexOf('='); parts[i < 0 ? '' : s.slice(0, i).toLowerCase()] = i < 0 ? s : s.slice(i + 1); }
    const pick = parts.https || parts[''] || parts.http || '';
    return { proxy: pick ? (/^[a-z][\w+.-]*:\/\//i.test(pick) ? pick : 'http://' + pick) : '', bypass };
  } catch { return none; } // 读不到注册表就当没有系统代理，直连
}
const systemProxy = (run, platform) => readSystemProxy(run, platform).proxy;
function systemBypass(host, list) {
  return String(list || '').split(';').map(s => s.trim().toLowerCase()).filter(Boolean).some((p) => {
    if (p === '<local>') return !host.includes('.');
    return new RegExp('^' + p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$').test(host);
  });
}
// 只显示代理的协议、主机和端口，不带账号密码
const proxyLabel = (raw) => { try { const u = new URL(raw); return u.protocol + '//' + u.host; } catch { return '代理'; } };
function validProxy(raw) {
  try {
    const u = new URL(raw);
    return ['http:', 'https:', 'socks5:', 'socks5h:'].includes(u.protocol) && u.hostname && !/[\s\0]/.test(raw) ? raw : '';
  } catch { return ''; }
}

// ---- 一次 HTTP 请求（可经 http 代理的 CONNECT 隧道），不跟随跳转，限 4 MB
// 证书校验显式打开：用户环境里的 NODE_TLS_REJECT_UNAUTHORIZED=0（给中转站配过的人常有）关不掉它，代理做中间人拿不到令牌
function httpRequest(url, { method = 'GET', headers = {}, body, timeout = 15000, proxy = '' } = {}) {
  const u = new URL(url);
  const secure = u.protocol === 'https:';
  const port = Number(u.port) || (secure ? 443 : 80);
  const data = body === undefined ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  const base = { method, host: u.hostname, port, path: u.pathname + u.search, timeout,
    headers: { host: u.host, ...headers, ...(data && { 'content-length': data.length }) } };
  const verify = { servername: u.hostname, rejectUnauthorized: true, minVersion: 'TLSv1.2' };
  return new Promise((resolve, reject) => {
    let done = false;
    const fail = (e) => { if (!done) { done = true; reject(e); } };
    const send = (socket) => {
      const opts = socket
        ? { ...base, createConnection: () => (secure ? tls.connect({ socket, ...verify }) : socket) }
        : { ...base, agent: false, ...(secure && verify) };
      const req = (secure ? https : http).request(opts, (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (c) => {
          size += c.length;
          if (size > MAX_BODY) { req.destroy(); fail(fault('GitHub 返回的内容太大', 502)); } else chunks.push(c);
        });
        res.on('end', () => { if (!done) { done = true; resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }); } });
        res.on('error', fail);
      });
      req.on('timeout', () => req.destroy(Object.assign(Error('timeout'), { code: 'ETIMEDOUT' })));
      req.on('error', fail);
      req.end(data || undefined);
    };
    if (!proxy) return send(null);
    const p = new URL(proxy);
    const auth = p.username ? { 'proxy-authorization': 'Basic ' + Buffer.from(decodeURIComponent(p.username) + ':' + decodeURIComponent(p.password)).toString('base64') } : {};
    const c = http.request({ host: p.hostname, port: Number(p.port) || 80, method: 'CONNECT', path: u.hostname + ':' + port, timeout, agent: false,
      headers: { host: u.hostname + ':' + port, ...auth } });
    c.on('connect', (res, socket, head) => {
      if (res.statusCode !== 200) { socket.destroy(); return fail(fault('代理没能连上 GitHub（HTTP ' + res.statusCode + '）', 502, { network: true })); }
      if (head?.length) socket.unshift(head); // 代理跟着 200 一起发来的隧道数据，放回去别丢
      send(socket);
    });
    c.on('timeout', () => c.destroy(Object.assign(Error('timeout'), { code: 'ETIMEDOUT' })));
    c.on('error', fail);
    c.end();
  });
}

// 克隆时 Git 的英文输出 → 一句人话（原文已去掉令牌）
function gitStage(line) {
  const m = /(Enumerating|Counting|Compressing) objects|Receiving objects|Resolving deltas|Updating files/.exec(line);
  if (!m) return null;
  const pct = /(\d{1,3})%/.exec(line);
  const stage = m[1] ? '正在准备（GitHub 打包中）' : m[0] === 'Receiving objects' ? '正在下载' : m[0] === 'Resolving deltas' ? '正在解开' : '正在写出文件';
  return { stage, percent: pct ? Math.min(100, Number(pct[1])) : null };
}
function gitError(text) {
  if (/Repository not found|not found/i.test(text)) return 'GitHub 上找不到这个仓库，或 App 没有它的权限。如果你的 gitconfig 里用 url.…insteadOf 把 github.com 换成了镜像站，私有仓库也会这样失败，先去掉那条设置再试。';
  if (/Authentication failed|could not read Username|HTTP 40[13]|returned error: 40[13]/i.test(text)) return 'GitHub 不认这次登录，请断开后重新连接。';
  if (/No space left|not enough space|磁盘/i.test(text)) return '磁盘空间不够，没克隆完，已清理半截的文件。';
  if (/early EOF|RPC failed|unexpected disconnect|transfer closed|hung up unexpectedly|Recv failure|SSL_read|reset by peer/i.test(text)) return '下载中途断了（网络或代理不稳），已清理半截的文件，可以再试一次。';
  if (/Could not resolve (host|proxy)|Failed to connect|Couldn't connect|timed out|Connection refused|unable to access|Proxy CONNECT/i.test(text)) return NET;
  const last = text.split(/[\r\n]+/).map(s => s.trim()).filter(Boolean).pop() || '';
  return '克隆没成功' + (last ? '：' + last.slice(0, 200) : '。');
}

function githubConnect({ dir, platform = require('../remote/platform/index.js'), home = os.homedir(), clientId = CLIENT_ID,
  webBase, apiBase, request = httpRequest, timeout = 15000, now = Date.now, autoPoll = true,
  wait = (ms) => new Promise((r) => setTimeout(r, ms)), env = process.env, nodeProxies = () => [], sysProxy,
  git = () => ({ file: require('./node-config.js').gitBinary(), args: [] }), cleanEnv = () => require('./node-config.js').cleanEnv(),
  checkFolder = (p) => p, addProject = async () => ({}), pickDir = async () => ({ path: '' }),
  run = spawn, kill = (child) => { try { platform.killTree(child.pid); } catch { child.kill(); } }, cloneTimeout = 60 * 60000,
  // 加密令牌用的 32 字节密钥：和 window-signing.key 同一条路（caller-token.ps1 -Seal，DPAPI 当前用户封装 + 私有 ACL）；
  // 非 Windows 上 readSecret 退回 0600 的明文密钥文件
  sealKey = () => Buffer.from(require('./caller-auth.js').readSecret(dir, 'github-app.key', true, true), 'hex') } = {}) {
  const web = testBase(webBase, WEB), api = testBase(apiBase, API);
  const file = path.join(dir, 'github-app.json');
  let cred, pending = null, note = '', generation = 0, job = null, known = null, sysCache = null, keyCache = null;

  // ---- 本机私存的令牌和用户信息：AES-256-GCM 加密后再私存（防文件被拷到别的电脑 / 账号、备份同步泄露）
  // 防不了同一 Windows 账号下的进程：它们能自己解 DPAPI，也能读本进程内存
  const AAD = Buffer.from('github-app.json/v2');
  function key() {
    if (!keyCache) {
      const k = sealKey();
      if (!Buffer.isBuffer(k) || k.length !== 32) throw Error('GitHub 令牌密钥格式不对');
      keyCache = k;
    }
    return keyCache;
  }
  function seal(rec) {
    const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', key(), iv);
    c.setAAD(AAD);
    const ct = Buffer.concat([c.update(JSON.stringify(rec), 'utf8'), c.final()]);
    return JSON.stringify({ v: 2, iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), ct: ct.toString('base64') });
  }
  function unseal(x) {
    const d = crypto.createDecipheriv('aes-256-gcm', key(), Buffer.from(String(x.iv), 'base64'));
    d.setAAD(AAD);
    d.setAuthTag(Buffer.from(String(x.tag), 'base64'));
    return JSON.parse(Buffer.concat([d.update(Buffer.from(String(x.ct), 'base64')), d.final()]).toString('utf8'));
  }
  function load() {
    if (cred !== undefined) return fresh();
    let x;
    try { x = JSON.parse(platform.privateRead(file)); } catch { x = null; } // 还没连过，或文件坏了：当没连接，重新连一次会覆盖
    const sealed = x?.v === 2;
    if (sealed) {
      try { key(); } catch { return null; } // 密钥一时取不到（PowerShell 没起来）：这次当没连接，下次再试，不删文件
      try { x = unseal(x); } catch { x = null; try { fs.rmSync(file, { force: true }); } catch { /* 下次再删 */ } } // 解不开（密钥换了 / 文件被改）：当没连接
    }
    cred = null;
    if (x && TOKEN.test(x.token) && LOGIN.test(x.login)) {
      cred = { token: x.token, login: x.login, id: Number(x.id) || 0, avatar: typeof x.avatar === 'string' ? x.avatar : '', at: Number(x.at) || 0, exp: Number(x.exp) || 0 };
      // 旧版存的明文：读到就改存成密文
      if (!sealed) { try { platform.privateWrite(file, seal(cred)); } catch { /* 这次没改成，下次启动再改 */ } }
    }
    return fresh();
  }
  // 令牌带了有效期的，过了就当没连接，提示「已过期」而不是「被撤销」
  function fresh() {
    if (cred?.exp && cred.exp <= now()) forget(LAPSED);
    return cred;
  }
  const connected = () => Boolean(load());
  const notConnected = () => fault(note === LAPSED ? LAPSED : '还没连接 GitHub', 409);
  // 删令牌文件，连同 privateWrite 中途崩溃留下的 github-app.json.<随机> 临时文件；返回主文件是否已经不在
  function removeFiles() {
    try {
      for (const n of fs.readdirSync(dir)) if (n.startsWith('github-app.json.')) { try { fs.rmSync(path.join(dir, n), { force: true }); } catch { /* 下次再删 */ } }
    } catch { /* 目录读不了：下面照样删主文件 */ }
    try { fs.rmSync(file, { force: true }); return true; } catch { return !fs.existsSync(file); }
  }
  function forget(why) {
    generation++;
    pending = null; cred = null; known = null;
    removeFiles(); // 401 / 过期时删不掉：下次读到还会被 401 或过期时间再清一次
    note = why || '';
  }
  function assertCurrent(id) {
    if (id !== generation) throw fault('GitHub 连接刚变过，请再点一次', 409);
  }
  const forms = (t) => (t ? [t, Buffer.from('x-access-token:' + t).toString('base64')] : []);
  const secrets = () => forms(load()?.token);
  // also：克隆中途令牌被清掉（过期、断开）时，Git 的输出仍按这次用的令牌打码
  const scrub = (s, also) => [...secrets(), ...forms(also)].reduce((x, t) => x.split(t).join('***'), String(s || ''));

  // ---- 代理：API 和 Git 用同一个（按来源顺序第一个 http:// 代理）；NO_PROXY 对所有来源都算，系统代理再看它自己的「例外」列表。
  // 只找到 socks / https 代理时两边都直连，连不上的提示里说清楚是代理类型不支持
  function proxyFor(host) {
    if (host === '127.0.0.1' || host === 'localhost' || bypass(host, env.NO_PROXY ?? env.no_proxy)) return { use: '', skipped: '' };
    if (sysCache === null || sysCache.at < now() - 60000) {
      const v = sysProxy ? sysProxy() : readSystemProxy();
      sysCache = { at: now(), v: typeof v === 'string' ? { proxy: v, bypass: '' } : { proxy: v?.proxy || '', bypass: v?.bypass || '' } };
    }
    let fromNode = [];
    try { fromNode = nodeProxies() || []; } catch { /* 节点设置读不出就不用它的代理 */ }
    const sys = systemBypass(host, sysCache.v.bypass) ? '' : sysCache.v.proxy;
    const list = [envProxy(env, host), ...fromNode, sys].map(validProxy).filter(Boolean);
    const use = list.find(p => p.startsWith('http://')) || '';
    return { use, skipped: use ? '' : list[0] || '' };
  }

  // ---- 调 GitHub：令牌只发给 API 源；设备码和换令牌发给网页源、不带令牌
  async function call(method, url, { body, token = '' } = {}) {
    const u = new URL(url);
    if (u.origin !== web && u.origin !== api) throw fault('GitHub 请求地址错误', 500);
    const headers = { 'user-agent': UA, accept: u.origin === api ? 'application/vnd.github+json' : 'application/json',
      ...(u.origin === api && { 'x-github-api-version': '2022-11-28' }), ...(token && u.origin === api && { authorization: 'Bearer ' + token }),
      ...(body && { 'content-type': 'application/json' }) };
    let r;
    const px = proxyFor(u.hostname);
    try { r = await request(u.href, { method, headers, body, timeout, proxy: px.use }); }
    catch (e) {
      if (e.status && !e.network) throw e;
      throw fault(NET + (px.skipped ? '找到的代理 ' + proxyLabel(px.skipped) + ' 不是 http 代理，回环连 GitHub 只认 http 代理：在代理工具里打开 http 端口，或者给执行者配一个 http 代理。' : ''), 502, { network: true });
    }
    let data = null;
    try { data = r.text ? JSON.parse(r.text) : null; } catch { /* 不是 JSON：下面按状态码报 */ }
    return { status: r.status, headers: r.headers || {}, data: data && typeof data === 'object' && !Array.isArray(data) ? data : null };
  }
  async function apiGet(p, token) {
    const id = generation;
    const own = !token;
    const use = token || load()?.token;
    if (!use) throw notConnected();
    const r = await call('GET', api + p, { token: use });
    if (own) assertCurrent(id);
    if (r.status === 401) { if (own) forget(REVOKED); throw fault(REVOKED, 401); }
    if (r.status === 429 || r.status === 403 && (r.headers['x-ratelimit-remaining'] === '0' || r.headers['retry-after'])) throw fault(LIMITED, 429);
    if (r.status === 403 || r.status === 404) throw fault(FORBIDDEN, 403);
    if (r.status !== 200 || !r.data) throw fault('GitHub 请求失败（HTTP ' + Number(r.status) + '）', 502);
    return r.data;
  }

  // ---- 设备码登录
  const pendingView = () => pending && { userCode: pending.userCode, verifyUrl: pending.verifyUrl, expiresAt: pending.exp, error: pending.error || '' };
  async function start() {
    if (connected()) throw fault('已经连接了 GitHub；要换账号先断开', 409);
    if (pending && !pending.error && pending.exp > now()) return;
    const id = ++generation;
    pending = null;
    const r = await call('POST', web + '/login/device/code', { body: { client_id: clientId } });
    assertCurrent(id);
    const d = r.data || {};
    if (d.error) throw fault(deviceError(d.error), 502);
    let verifyOk = false;
    try { verifyOk = new URL(d.verification_uri).origin === web; } catch { /* 下面一起报 */ }
    if (r.status !== 200 || typeof d.device_code !== 'string' || !d.device_code || d.device_code.length > 200 || !USER_CODE.test(d.user_code) || !verifyOk)
      throw fault('GitHub 返回的验证码信息不对，请稍后重试', 502);
    pending = { deviceCode: d.device_code, userCode: d.user_code, verifyUrl: new URL(d.verification_uri).href,
      interval: Math.max(1, Number(d.interval) || 5) * 1000, exp: now() + Math.max(60, Number(d.expires_in) || 900) * 1000, error: '', last: now() };
    note = '';
    if (autoPoll) loop(pending);
  }
  // 按 GitHub 给的间隔问（slow_down 之后是加长的间隔）：页面的「立即查一次」也一样，没到点就不问，免得被越放越慢
  function pollOnce() {
    const p = pending;
    if (!p || p.error) return Promise.resolve(true);
    if (p.polling) return p.polling;
    if (p.exp > now() && now() - p.last < p.interval) return Promise.resolve(false);
    p.last = now();
    return (p.polling = pollPending(p).finally(() => { p.polling = null; }));
  }
  async function pollPending(p) {
    if (p.exp <= now()) { p.error = EXPIRED; return true; }
    let r;
    try {
      r = await call('POST', web + '/login/oauth/access_token', { body: { client_id: clientId, device_code: p.deviceCode, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' } });
    } catch (e) {
      if (pending !== p) return true;
      if (e.network) return false; // 网断了：接着等，码过期前恢复就行
      p.error = e.message; return true;
    }
    if (pending !== p) return true;
    const d = r.data || {};
    if (d.error === 'authorization_pending') return false;
    if (d.error === 'slow_down') { p.interval = Math.max(p.interval + 5000, (Number(d.interval) || 0) * 1000); return false; }
    if (d.error) { p.error = deviceError(d.error); return true; }
    if (r.status !== 200 || typeof d.access_token !== 'string' || !TOKEN.test(d.access_token)) { p.error = 'GitHub 返回的登录结果不对，请重新开始'; return true; }
    const life = Number(d.expires_in); // App 开着「令牌过期」时才有；refresh_token 不存（没有 client secret，也续不了）
    const exp = Number.isFinite(life) && life > 0 ? now() + life * 1000 : 0;
    // 令牌已经发下来了，验证码不能再换：网断了在这里多试几次，不要白丢这次授权
    let me;
    for (let i = 0; !me; i++) {
      try { me = await apiGet('/user', d.access_token); }
      catch (e) {
        if (pending !== p) return true;
        if (e.network && i < 2) { await wait(1000); continue; }
        p.error = e.status === 401 ? 'GitHub 刚发的授权就不能用了，请重新开始' : e.message; return true;
      }
    }
    if (pending !== p) return true;
    if (!LOGIN.test(me.login)) { p.error = 'GitHub 返回的用户信息不对，请重新开始'; return true; }
    let avatar = '';
    try { const a = new URL(me.avatar_url); if (a.origin === AVATAR) avatar = a.href; } catch { /* 没有头像就显示首字母 */ }
    const rec = { token: d.access_token, login: me.login, id: Number(me.id) || 0, avatar, at: now(), ...(exp && { exp }) };
    try { platform.privateWrite(file, seal(rec)); }
    catch { p.error = '这台电脑没能保存 GitHub 登录，请检查磁盘空间和权限后重新开始'; return true; }
    generation++;
    cred = rec; pending = null; known = null; note = '已连接 GitHub：' + rec.login;
    return true;
  }
  async function loop(p) {
    while (pending === p && !p.error) {
      await wait(Math.max(0, p.last + p.interval - now())); // 中间页面手动问过一次的，从那次算起
      if (pending !== p) return;
      if (await pollOnce()) return;
    }
  }
  function cancel() { if (pending) { generation++; pending = null; note = ''; } }
  async function logout() {
    if (job?.state === 'running') throw fault('正在克隆，先取消或等它完成再断开', 409);
    // 先删文件再清内存：删不掉就如实报错、保持已连接，免得页面说断开了、重启后令牌又回来
    for (let i = 0; !removeFiles(); i++) {
      if (i >= 4) throw fault('这台电脑上的 GitHub 授权文件删不掉（可能被杀毒或备份软件占着），还没断开。关掉占用它的程序再点一次，或者手动删掉「' + file + '」。', 500);
      await new Promise((r) => setTimeout(r, 200));
    }
    forget('已在这台电脑上断开 GitHub。要彻底收回授权，到 GitHub → Settings → Applications → Authorized GitHub Apps 里撤销。');
  }

  // ---- 授权过的仓库
  async function repos() {
    if (!connected()) throw notConnected();
    const id = generation;
    const inst = await apiGet('/user/installations?per_page=100');
    const installs = (Array.isArray(inst.installations) ? inst.installations : []).filter(i => Number.isSafeInteger(i?.id) && i.id > 0).slice(0, 20);
    const out = [], seen = new Set();
    let truncated = (Number(inst.total_count) || 0) > installs.length;
    for (const i of installs) {
      for (let page = 1; page <= 10; page++) {
        const r = await apiGet(`/user/installations/${i.id}/repositories?per_page=100&page=${page}`);
        const list = Array.isArray(r.repositories) ? r.repositories : [];
        for (const x of list) {
          if (typeof x?.full_name !== 'string' || !REPO.test(x.full_name) || seen.has(x.full_name.toLowerCase())) continue;
          seen.add(x.full_name.toLowerCase());
          out.push({ fullName: x.full_name, private: x.private === true, description: typeof x.description === 'string' ? x.description.slice(0, 200) : '',
            defaultBranch: typeof x.default_branch === 'string' ? x.default_branch.slice(0, 100) : '' });
        }
        if (list.length < 100) break;
        if (page === 10) truncated = true;
      }
      if (out.length >= 2000) { truncated = true; break; }
    }
    assertCurrent(id);
    known = new Set(out.map(r => r.fullName.toLowerCase()));
    return { installations: installs.map(i => ({ id: i.id, account: LOGIN.test(i.account?.login) ? i.account.login : '' })), repos: out.slice(0, 2000), truncated, installUrl: INSTALL_URL };
  }

  // ---- 克隆
  const defaultParent = () => path.join(home, '回环项目');
  const cloneView = () => job && { id: job.id, repo: job.repo, target: job.target, state: job.state, stage: job.stage, percent: job.percent, error: job.error,
    ...(job.state === 'done' && { project: job.project || '', label: job.repo, enabled: job.enabled !== false, warning: job.warning || '' }) };
  function folderError(e) {
    const m = String(e?.message || e);
    const inRepo = /git 仓库「(.+)」里面/.exec(m);
    if (inRepo) return '这个位置在 Git 仓库「' + inRepo[1] + '」里面，克隆进去会变成仓库套仓库。换一个父文件夹。';
    if (/受保护目录/.test(m)) return '不能克隆到用户目录本身、AppData，或 .ssh、.claude 这类放登录信息的地方。换一个父文件夹。';
    return m;
  }
  async function cleanup(target, created) {
    for (let i = 0; i < 20; i++) {
      try {
        // 删之前再看一眼：目标被换成了链接 / 联接，只删链接本身，不跟进去删它指向的东西
        const st = fs.lstatSync(target, { throwIfNoEntry: false });
        if (!st) return true;
        if (st.isSymbolicLink() || !st.isDirectory()) {
          try { fs.unlinkSync(target); } catch (e) { if (st.isSymbolicLink()) fs.rmdirSync(target); else throw e; } // 目录联接要用 rmdir 删
          return true;
        }
        if (created) fs.rmSync(target, { recursive: true, force: true });
        else for (const name of fs.readdirSync(target)) fs.rmSync(path.join(target, name), { recursive: true, force: true });
        return true;
      } catch { await new Promise((r) => setTimeout(r, 100)); } // Windows 上 git 刚退出时文件还占着，等一下再删
    }
    return false;
  }
  // 克隆时 core.hooksPath 指到这里：每次确认是个真的空目录（不是链接、里面没被放东西）
  function emptyHooks() {
    const d = path.join(dir, 'github-no-hooks');
    const st = fs.lstatSync(d, { throwIfNoEntry: false });
    if (st && (!st.isDirectory() || st.isSymbolicLink() || fs.readdirSync(d).length)) fs.rmSync(d, { recursive: true, force: true });
    fs.mkdirSync(d, { recursive: true });
    return d;
  }
  // 检查通过、Git 起来后就返回（job.finished 等克隆结束）；检查期间再点一次直接报忙，免得两次克隆同一个目录
  // 检查阶段点了取消（或回环要退出）：记下来，起 Git 之前清理并停下
  let starting = null, abortStart = false, startingRepo = '';
  async function clone(b) {
    if (job?.state === 'running' || starting) throw fault(BUSY, 409);
    abortStart = false;
    startingRepo = typeof b.repo === 'string' && REPO.test(b.repo.trim()) ? b.repo.trim() : '';
    starting = launch(b);
    try { return await starting; } finally { starting = null; }
  }
  const ABORTED = '已取消克隆。';
  async function launch(b) {
    const c = load();
    if (!c) throw notConnected();
    const repo = typeof b.repo === 'string' ? b.repo.trim() : '';
    if (!REPO.test(repo) || repo.split('/').some(s => /^\.+$/.test(s))) throw fault('仓库名不对', 400);
    const name = repo.split('/')[1];
    // Windows 的保留名（con、nul……，带扩展名也算）和以点结尾的名字建不出同名文件夹
    if (/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\..*)?$/i.test(name) || /[. ]$/.test(name))
      throw fault('仓库名「' + name + '」在 Windows 上不能当文件夹名（系统保留名或以点结尾），没法直接克隆。', 400);
    if (!known || !known.has(repo.toLowerCase())) await repos();
    if (!known.has(repo.toLowerCase())) throw fault('这个仓库不在 App 授权的列表里。到 GitHub 上把它加给 App，回来点「刷新」。', 403);
    const raw = typeof b.parent === 'string' && b.parent.trim() ? b.parent.trim().replace(/^"(.*)"$/, '$1') : defaultParent();
    // 网络路径（\\主机\共享、\\?\、\\.\）一碰就会连那台主机（Windows 会把登录哈希发过去），查存不存在之前就拒
    if (/^[\\/]{2}/.test(raw)) throw fault('只能克隆到这台电脑的本地文件夹，不能用网络路径。', 400);
    if (!path.isAbsolute(raw) || raw.includes('\0')) throw fault('请选一个本机文件夹（要完整路径）', 400);
    const parent = path.resolve(raw);
    if (!fs.existsSync(parent)) {
      if (parent !== defaultParent()) throw fault('文件夹「' + parent + '」不存在，换一个', 400);
      fs.mkdirSync(parent, { recursive: true });
    }
    if (!fs.statSync(parent).isDirectory()) throw fault('「' + parent + '」不是文件夹，换一个', 400);
    const real = fs.realpathSync.native(parent);
    if (/^[\\/]{2}/.test(real)) throw fault('只能克隆到这台电脑的本地文件夹，不能用网络路径。', 400);
    // 用户目录本身不能当父文件夹：点开头的仓库（.config 之类）会落成用户自己的配置目录
    let realHome = home;
    try { realHome = fs.realpathSync.native(home); } catch { /* 用户目录读不了就按原样比 */ }
    const same = (a, b2) => (process.platform === 'win32' ? a.toLowerCase() === b2.toLowerCase() : a === b2);
    if (same(path.resolve(real), path.resolve(realHome)) || same(parent, path.resolve(home)))
      throw fault('不能直接克隆到用户目录「' + parent + '」下面。用默认的「回环项目」，或者换一个子文件夹。', 400);
    const target = path.join(parent, name);
    let created = false;
    const st = fs.lstatSync(target, { throwIfNoEntry: false });
    if (st) {
      if (!st.isDirectory() || st.isSymbolicLink() || fs.readdirSync(target).length)
        throw fault('「' + target + '」已经存在而且不是空的，为了不覆盖你的文件，没有克隆。换一个父文件夹，或者先把它挪走。', 409);
    } else { fs.mkdirSync(target); created = true; }
    try { await checkFolder(target); }
    catch (e) { await cleanup(target, created); throw fault(folderError(e), 400); }
    if (abortStart) { await cleanup(target, created); throw fault(ABORTED, 409); } // 这之后到起 Git 没有 await 了
    let bin;
    try { bin = git(); }
    catch { await cleanup(target, created); throw fault('这台电脑上没找到 Git。回环第一次派单时会自己下一份；也可以先装 Git for Windows 再试。', 400); }
    let hooks;
    try { hooks = emptyHooks(); }
    catch { await cleanup(target, created); throw fault('准备克隆用的空目录失败，请重试', 500); }
    // 核对目录要等一会儿（folderRoot 会跑 git）：起 Git 前再确认一次目标还是那个空的真目录、没被换成链接或挪到别处
    let still = false;
    try {
      const again = fs.lstatSync(target);
      still = again.isDirectory() && !again.isSymbolicLink() && !fs.readdirSync(target).length && same(fs.realpathSync.native(target), path.join(real, name));
    } catch { /* 不在了也算被改动 */ }
    if (!still) { await cleanup(target, created); throw fault('「' + target + '」在检查之后被改动了，为了安全没有克隆，请重试。', 409); }
    const header = 'AUTHORIZATION: basic ' + Buffer.from('x-access-token:' + c.token).toString('base64');
    // 代理和 API 用同一个（proxyFor），交给 Git 前先去掉继承来的，免得和 NO_PROXY 的判断不一致
    const gp = proxyFor(new URL(web).hostname).use;
    const base = Object.fromEntries(Object.entries(cleanEnv()).filter(([k]) => !/^(?:https?|all)_proxy$/i.test(k)));
    // 认证头只对这个源生效；凭据助手全部清空（包括 gh 这类只挂在 github.com 上的），401 时不会去拿别的账号、也不会把令牌存进系统凭据。
    // 认证头在环境变量里，Git 起的子进程都会继承：用户全局的 hook（core.hooksPath / 模板带来的）、git-lfs 过滤器、fsmonitor 这次一律不跑——
    // hooksPath 指到回环私有的空目录（设成空值会变成「/」下找 hook，不能用），lfs 过滤器清空（大文件留成指针，之后 git lfs pull 再取）
    const cfg = [['http.' + web + '/.extraheader', header], ['credential.helper', ''], ['credential.' + web + '.helper', ''], ['credential.interactive', 'false'],
      ['core.hooksPath', hooks], ['core.fsmonitor', 'false'], ['filter.lfs.process', ''], ['filter.lfs.smudge', ''], ['filter.lfs.required', 'false']];
    const childEnv = { ...base, ...(gp && { HTTPS_PROXY: gp, HTTP_PROXY: gp, https_proxy: gp, http_proxy: gp }), GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', LANGUAGE: 'en_US:en',
      GIT_LFS_SKIP_SMUDGE: '1', GIT_CONFIG_COUNT: String(cfg.length),
      ...Object.fromEntries(cfg.flatMap(([k, v], i) => [['GIT_CONFIG_KEY_' + i, k], ['GIT_CONFIG_VALUE_' + i, v]])) };
    const url = web + '/' + repo + '.git';
    const me = job = { id: Math.random().toString(36).slice(2, 10), repo, target, state: 'running', stage: '正在连接 GitHub', percent: null, error: '' };
    let child;
    try {
      // 证书校验强制打开：用户 gitconfig 里的 http.sslVerify=false 关不掉它。挂在网址上的设置比不带网址的优先（越长越优先），
      // 所以再按这个仓库的完整地址设一次，盖住 http.https://github.com/.sslVerify=false 这类写法
      child = run(bin.file, [...(bin.args || []), '-c', 'core.quotepath=false', '-c', 'http.sslVerify=true', '-c', 'http.' + url + '.sslVerify=true',
        'clone', '--progress', '--', url, target],
        { windowsHide: true, cwd: parent, env: childEnv, stdio: ['ignore', 'ignore', 'pipe'] });
    } catch { await cleanup(target, created); job = null; throw fault('启动 Git 失败，请重试', 500); }
    me.child = child;
    let text = '';
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (s) => {
      text = (text + s).slice(-16000);
      const lines = text.split(/[\r\n]+/).filter(Boolean);
      for (let i = lines.length - 1; i >= 0; i--) { const g = gitStage(lines[i]); if (g) { Object.assign(me, g); break; } }
    });
    const timer = setTimeout(() => { me.timedOut = true; kill(child); }, cloneTimeout);
    timer.unref?.();
    const finished = new Promise((resolve) => {
      let ended = false;
      const end = async (code) => {
        if (ended) return;
        ended = true; clearTimeout(timer); me.child = null;
        if (code === 0 && !me.cancelled && !me.timedOut) {
          Object.assign(me, { stage: '正在登记项目', percent: null });
          try {
            const r = await addProject(target, repo);
            Object.assign(me, { project: r?.project || '', enabled: r?.enabled !== false });
          } catch (e) { me.warning = '已克隆，但没能加成项目：' + scrub(e.message, c.token).slice(0, 200) + '。可以到「设置 → 这台电脑」手动添加。'; }
          Object.assign(me, { state: 'done', stage: '完成', percent: 100 });
          return resolve();
        }
        const left = !(await cleanup(target, created));
        if (me.cancelled) Object.assign(me, { state: 'cancelled', stage: '已取消', error: left ? '已取消，但没删干净「' + target + '」，可以手动删掉。' : '' });
        else Object.assign(me, { state: 'failed', stage: '没成功', error: me.timedOut ? '克隆超过 1 小时还没完成，已停下并清理。' : scrub(gitError(scrub(text, c.token)), c.token) + (left ? '（没删干净「' + target + '」，可以手动删掉）' : '') });
        resolve();
      };
      child.once('error', () => { text += '\nFailed to connect: git'; end(1); });
      child.once('close', (code) => end(code));
    });
    me.finished = finished;
    return me;
  }
  function cloneCancel() {
    if (starting) abortStart = true;
    if (job?.state !== 'running') return;
    job.cancelled = true;
    if (job.child) kill(job.child);
  }
  // 回环退出时调：停掉检查中或正在跑的克隆，等半截文件清理完
  async function stop() {
    cloneCancel();
    if (starting) await starting.catch(() => {});
    if (job?.state === 'running') { cloneCancel(); await job.finished; }
  }
  // 退出前提示用：正在克隆的仓库名，没有就是空
  const cloning = () => (job?.state === 'running' ? job.repo : starting ? startingRepo || 'GitHub 仓库' : '');
  function cloneAck() { if (job && job.state !== 'running') job = null; }

  function status() {
    const c = load();
    return { connected: Boolean(c), user: c ? { login: c.login, avatar: c.avatar } : null, login: pendingView(), note, clone: cloneView(),
      defaultParent: defaultParent(), installUrl: INSTALL_URL, revokeUrl: REVOKE_URL };
  }

  // 出口兜底：任何响应里都不能有令牌原文或 Git 认证头
  function guard(code, body) {
    const s = JSON.stringify(body);
    return secrets().some(t => s.includes(t)) ? [500, { error: '内部错误：响应里含有不该出现的内容，已拦下' }] : [code, body];
  }
  // 路由：只给本机窗口。cli = 带本机调用令牌的请求（脚本、工作流桥都算），一律拒绝
  async function handle(M, q, body0, { cli = false, contentType = '' } = {}) {
    if (cli) return [403, { error: '请在回环窗口里连接 GitHub' }];
    try {
      if (M === 'GET') return guard(200, q.get('repos') === '1' ? await repos() : status());
      if (M !== 'POST') return [405, { error: 'GitHub 连接操作需要 POST' }];
      if (!/^application\/json(?:\s*;|$)/i.test(contentType)) return [415, { error: 'GitHub 连接操作需要窗口 JSON 请求' }];
      let b;
      try { b = await body0(); } catch { return [400, { error: '请求内容格式不对' }]; }
      if (!b || typeof b !== 'object') return [400, { error: '请求内容格式不对' }];
      switch (b.action) {
        case 'login': await start(); return guard(200, status());
        case 'login-poll': await pollOnce(); return guard(200, status());
        case 'login-cancel': cancel(); return guard(200, status());
        case 'logout': await logout(); return guard(200, status());
        case 'pick-parent': { const r = await pickDir(); return [200, { path: typeof r?.path === 'string' ? r.path : '' }]; }
        case 'clone': await clone(b); return guard(200, status()); // 检查（目录、授权、Git）不过直接报错；开跑之后进度走 status()
        case 'clone-cancel': cloneCancel(); return guard(200, status());
        case 'clone-ack': cloneAck(); return guard(200, status());
        default: return [400, { error: '不认识的操作' }];
      }
    } catch (e) { return guard(e.status || 400, { error: scrub(e.message) }); }
  }

  return { handle, status, repos, start, pollOnce, cancel, logout, clone, cloneCancel, stop, cloning, connected, job: () => job, scrub };
}

module.exports = { githubConnect, httpRequest, systemProxy, readSystemProxy, systemBypass, envProxy, gitStage, gitError, deviceError, CLIENT_ID, INSTALL_URL, OFFICIAL_APP, appConfig };
