'use strict';
// 多账号独立出口标准化模块（零依赖）：
//   1. Fail-Closed 代理可达性预检（端口离线时拦截启动，绝不回落本机/全局 IP）
//   2. 严格经指定 HTTP/HTTPS/SOCKS5 代理探测真实出口 IP，自动识别多号共用 IP 与受限地区
//   3. 内置独立 Chrome 配置目录登录（自动写死 DoH 关闭 + WebRTC 禁非代理 UDP + 绑定 --proxy-server）
//   4. Clash Verge Rev / Mihomo 多端口独立 ISP 扩展脚本（Script.js）标准化生成器
const fs = require('fs');
const path = require('path');
const os = require('os');
const net = require('net');
const tls = require('tls');
const http = require('http');
const https = require('https');
const { spawn } = require('child_process');
const { readJson, writeJson } = require('../remote/jsonfile.js');

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const RESTRICTED_COUNTRIES = new Set(['CN', 'HK', 'MO', 'RU', 'BY', 'IR', 'KP', 'CU', 'SY']);
const DEFAULT_LOGIN_URLS = Object.freeze({
  claude: 'https://claude.ai',
  codex: 'https://chatgpt.com',
  agy: 'https://accounts.google.com',
});
const RESERVED_LOCAL_PORTS = new Set([7897, 7899, 7900]);

function isLoopbackHost(host) {
  return LOOPBACK_HOSTS.has(String(host || '').toLowerCase());
}

function defaultPortForProtocol(protocol) {
  if (protocol === 'https:') return 443;
  if (protocol === 'socks5:' || protocol === 'socks5h:') return 1080;
  return 80;
}

function proxyPortInfo(proxyUrl) {
  if (typeof proxyUrl !== 'string' || !proxyUrl.trim()) return null;
  let u;
  try { u = new URL(proxyUrl.trim()); } catch { return null; }
  if (!['http:', 'https:', 'socks5:', 'socks5h:'].includes(u.protocol)) return null;
  const host = u.hostname;
  const port = Number(u.port) || defaultPortForProtocol(u.protocol);
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  const isLoopback = isLoopbackHost(host);
  const hasAuth = Boolean(u.username || u.password);
  const protoPrefix = u.protocol.startsWith('socks') ? 'socks5://' : '';
  const hostPart = host.includes(':') ? `[${host}]` : host;
  const label = `${protoPrefix}${hostPart}:${port}`;
  const shortLabel = isLoopback && !protoPrefix ? `:${port}` : label;
  return { protocol: u.protocol, host, port, isLoopback, hasAuth, label, shortLabel };
}

function proxyLabel(proxyUrl) {
  return proxyPortInfo(proxyUrl)?.label || '';
}

function proxyShortLabel(proxyUrl) {
  return proxyPortInfo(proxyUrl)?.shortLabel || '';
}

function testProxyTcp(proxyUrl, timeoutMs) {
  const info = proxyPortInfo(proxyUrl);
  if (!info) return Promise.resolve({ ok: false, host: '', port: 0, latencyMs: 0, error: '代理地址格式无效' });
  const limit = timeoutMs ?? (info.isLoopback ? 500 : 2500);
  const started = Date.now();
  return new Promise((resolve) => {
    let settled = false;
    const sock = net.createConnection({ host: info.host, port: info.port });
    const done = (ok, error = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { sock.destroy(); } catch { /* 清理探测连接失败忽略 */ }
      resolve({ ok, host: info.host, port: info.port, latencyMs: Date.now() - started, ...(error && { error }) });
    };
    const timer = setTimeout(() => done(false, `连接超时（>${limit}ms）`), limit);
    sock.once('connect', () => done(true));
    sock.once('error', (e) => done(false, e.code || e.message || '连接被拒绝'));
  });
}

async function assertProxyReady(proxyUrl, { slot = 'default', timeoutMs } = {}) {
  const info = proxyPortInfo(proxyUrl);
  if (!info) throw Error(`账号 ${slot} 专属代理地址无效，已拦截启动以防泄漏 IP`);
  const r = await testProxyTcp(proxyUrl, timeoutMs);
  if (!r.ok) {
    throw Error(`账号 ${slot} 专属代理 ${info.label} 未就绪（${r.error}），已拦截启动以防泄漏 IP。请先启动 Clash Verge 或检查该端口配置。`);
  }
  return r;
}

// ---------------------------------------------------------------- 经代理建立原始 TCP 隧道（支持 HTTP CONNECT 与 SOCKS5）
function connectViaSocks5(u, targetHost, targetPort, timeoutMs) {
  return new Promise((resolve, reject) => {
    const proxyHost = u.hostname;
    const proxyPort = Number(u.port) || 1080;
    const hasAuth = Boolean(u.username || u.password);
    const userBuf = Buffer.from(decodeURIComponent(u.username || ''), 'utf8');
    const passBuf = Buffer.from(decodeURIComponent(u.password || ''), 'utf8');
    const hostBuf = Buffer.from(targetHost, 'utf8');
    if (userBuf.length > 255 || passBuf.length > 255 || hostBuf.length > 255) {
      return reject(new Error('SOCKS5 参数超长'));
    }
    let settled = false;
    let stage = 'greeting';
    let buf = Buffer.alloc(0);
    const sock = net.createConnection({ host: proxyHost, port: proxyPort });
    const cleanup = () => {
      clearTimeout(timer);
      sock.removeListener('data', onData);
      sock.removeListener('error', onErr);
      sock.removeListener('close', onClose);
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      try { sock.destroy(); } catch { /* 清理失败忽略 */ }
      reject(err);
    };
    const succeed = (leftover) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (leftover && leftover.length) sock.unshift(leftover);
      resolve(sock);
    };
    const sendConnect = () => {
      stage = 'connect';
      const req = Buffer.alloc(7 + hostBuf.length);
      req[0] = 0x05; req[1] = 0x01; req[2] = 0x00; req[3] = 0x03; req[4] = hostBuf.length;
      hostBuf.copy(req, 5);
      req.writeUInt16BE(targetPort, 5 + hostBuf.length);
      sock.write(req);
    };
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (!settled) {
        if (stage === 'greeting') {
          if (buf.length < 2) return;
          const ver = buf[0], method = buf[1];
          buf = buf.subarray(2);
          if (ver !== 0x05) return fail(new Error('SOCKS5 协议版本错误'));
          if (method === 0x00) { sendConnect(); continue; }
          if (method === 0x02 && hasAuth) {
            stage = 'auth';
            const authReq = Buffer.alloc(3 + userBuf.length + passBuf.length);
            authReq[0] = 0x01;
            authReq[1] = userBuf.length;
            userBuf.copy(authReq, 2);
            authReq[2 + userBuf.length] = passBuf.length;
            passBuf.copy(authReq, 3 + userBuf.length);
            sock.write(authReq);
            continue;
          }
          return fail(new Error('SOCKS5 认证方式不受支持'));
        }
        if (stage === 'auth') {
          if (buf.length < 2) return;
          const status = buf[1];
          buf = buf.subarray(2);
          if (status !== 0x00) return fail(new Error('SOCKS5 账号或密码认证失败'));
          sendConnect();
          continue;
        }
        if (stage === 'connect') {
          if (buf.length < 4) return;
          const ver = buf[0], rep = buf[1], atyp = buf[3];
          if (ver !== 0x05) return fail(new Error('SOCKS5 响应格式错误'));
          if (rep !== 0x00) return fail(new Error('SOCKS5 建立隧道失败（code ' + rep + '）'));
          let need = 0;
          if (atyp === 0x01) need = 4 + 4 + 2;
          else if (atyp === 0x04) need = 4 + 16 + 2;
          else if (atyp === 0x03) { if (buf.length < 5) return; need = 5 + buf[4] + 2; }
          else return fail(new Error('SOCKS5 返回了未知地址类型'));
          if (buf.length < need) return;
          const leftover = buf.subarray(need);
          succeed(leftover);
          return;
        }
      }
    };
    const onErr = (e) => fail(e);
    const onClose = () => fail(new Error('SOCKS5 代理提前断开'));
    const timer = setTimeout(() => fail(new Error('SOCKS5 握手超时')), timeoutMs);
    sock.on('data', onData);
    sock.once('error', onErr);
    sock.once('close', onClose);
    sock.once('connect', () => {
      const methods = hasAuth ? [0x00, 0x02] : [0x00];
      sock.write(Buffer.from([0x05, methods.length, ...methods]));
    });
  });
}

function connectViaHttpProxy(u, targetHost, targetPort, timeoutMs) {
  return new Promise((resolve, reject) => {
    const connectHeaders = { Host: `${targetHost}:${targetPort}` };
    if (u.username || u.password) {
      const cred = `${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`;
      connectHeaders['Proxy-Authorization'] = 'Basic ' + Buffer.from(cred).toString('base64');
    }
    let settled = false;
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request({
      host: u.hostname,
      port: Number(u.port) || (u.protocol === 'https:' ? 443 : 80),
      method: 'CONNECT',
      path: `${targetHost}:${targetPort}`,
      headers: connectHeaders,
    });
    const finish = (err, sock) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        try { req.destroy(); } catch { /* 清理失败忽略 */ }
        reject(err);
      } else {
        resolve(sock);
      }
    };
    const timer = setTimeout(() => finish(new Error('代理 CONNECT 超时')), timeoutMs);
    req.on('error', (e) => finish(e));
    req.on('connect', (res, socket, head) => {
      if (res.statusCode !== 200) {
        try { socket.destroy(); } catch { /* 清理失败忽略 */ }
        return finish(new Error('代理拒绝 CONNECT（HTTP ' + res.statusCode + '）'));
      }
      if (head && head.length) socket.unshift(head);
      finish(null, socket);
    });
    req.end();
  });
}

function connectThroughProxy(proxyUrl, targetHost, targetPort, timeoutMs = 10000) {
  let u;
  try { u = new URL(proxyUrl); } catch (e) { return Promise.reject(e); }
  if (u.protocol === 'http:' || u.protocol === 'https:') {
    return connectViaHttpProxy(u, targetHost, targetPort, timeoutMs);
  }
  if (u.protocol === 'socks5:' || u.protocol === 'socks5h:') {
    return connectViaSocks5(u, targetHost, targetPort, timeoutMs);
  }
  return Promise.reject(new Error('不支持的代理协议：' + u.protocol));
}

function httpsGetJsonThroughProxy(proxyUrl, urlStr, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    let target;
    try { target = new URL(urlStr); } catch (e) { return reject(e); }
    const targetHost = target.hostname;
    const targetPort = Number(target.port) || 443;
    let settled = false;
    let tunnelSock = null;
    let req = null;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        try { req?.destroy(); } catch { /* 清理失败忽略 */ }
        try { tunnelSock?.destroy(); } catch { /* 清理失败忽略 */ }
        reject(err);
      } else {
        resolve(val);
      }
    };
    const timer = setTimeout(() => finish(new Error('探测超时')), timeoutMs);
    connectThroughProxy(proxyUrl, targetHost, targetPort, timeoutMs).then((socket) => {
      if (settled) {
        try { socket.destroy(); } catch { /* 清理失败忽略 */ }
        return;
      }
      tunnelSock = socket;
      req = https.request({
        host: targetHost,
        port: targetPort,
        path: target.pathname + target.search,
        method: 'GET',
        headers: {
          Host: targetHost,
          Accept: 'application/json',
          'User-Agent': 'curl/8.7.1',
          Connection: 'close',
        },
        createConnection: () => tls.connect({ socket, servername: targetHost, ALPNProtocols: ['http/1.1'] }),
      }, (res) => {
        const status = res.statusCode || 0;
        const chunks = [];
        let bytes = 0;
        res.on('data', (c) => {
          bytes += c.length;
          if (bytes <= 65536) chunks.push(c);
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (status < 200 || status >= 300) return finish(new Error('HTTP ' + status));
          try { finish(null, JSON.parse(text)); }
          catch { finish(new Error('返回内容不是有效 JSON')); }
        });
        res.on('error', (e) => finish(e));
      });
      req.on('error', (e) => finish(e));
      req.end();
    }, (e) => finish(e));
  });
}

async function probeExitIp(proxyUrl, { timeoutMs = 10000, fetchJson = httpsGetJsonThroughProxy } = {}) {
  const info = proxyPortInfo(proxyUrl);
  if (!info) return { ok: false, label: '', error: '代理地址格式无效' };
  const tcp = await testProxyTcp(proxyUrl, Math.min(timeoutMs, info.isLoopback ? 800 : 3000));
  if (!tcp.ok) {
    return { ok: false, label: info.label, shortLabel: info.shortLabel, latencyMs: tcp.latencyMs, error: `代理未就绪（${tcp.error}）` };
  }
  const started = Date.now();
  try {
    const j = await fetchJson(proxyUrl, 'https://ipinfo.io/json', timeoutMs);
    const ip = String(j?.ip || '').trim();
    if (!ip) throw new Error('未返回出口 IP');
    const country = String(j?.country || '').toUpperCase();
    const regionWarn = RESTRICTED_COUNTRIES.has(country) ? `地区 ${country} 可能受 AI 服务限制` : '';
    return {
      ok: true,
      ip,
      country,
      region: String(j?.region || ''),
      city: String(j?.city || ''),
      org: String(j?.org || ''),
      latencyMs: Date.now() - started,
      label: info.label,
      shortLabel: info.shortLabel,
      ...(regionWarn && { regionWarn }),
    };
  } catch (firstErr) {
    // 备用：ipinfo 偶发限流时改查 ipify（依然严格走同一条代理，不直连）
    try {
      const j2 = await fetchJson(proxyUrl, 'https://api.ipify.org?format=json', timeoutMs);
      const ip = String(j2?.ip || '').trim();
      if (!ip) throw firstErr;
      return {
        ok: true,
        ip,
        country: '',
        region: '',
        city: '',
        org: '',
        latencyMs: Date.now() - started,
        label: info.label,
        shortLabel: info.shortLabel,
      };
    } catch {
      return {
        ok: false,
        label: info.label,
        shortLabel: info.shortLabel,
        latencyMs: Date.now() - started,
        error: firstErr.message || '出口探测失败',
      };
    }
  }
}

function detectExitIpConflicts(results) {
  const byIp = new Map();
  for (const [slot, r] of Object.entries(results || {})) {
    if (!r?.ok || !r.ip) continue;
    const list = byIp.get(r.ip) || [];
    list.push(slot);
    byIp.set(r.ip, list);
  }
  const duplicates = [];
  for (const [ip, slots] of byIp.entries()) {
    if (slots.length < 2) continue;
    duplicates.push({ ip, slots });
    for (const slot of slots) {
      results[slot].duplicateWith = slots.filter((s) => s !== slot);
    }
  }
  return duplicates;
}

// ---------------------------------------------------------------- 内置隔离 Chrome 窗口登录
function safeSegment(value, kind) {
  const s = String(value || '');
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,39}$/.test(s)) throw Error(`${kind}名称无效`);
  return s;
}

function ensureIsolatedBrowserProfile(dataDir, tool, slot) {
  const safeTool = safeSegment(tool, '工具');
  const safeSlot = safeSegment(slot || 'default', '账号');
  const rootDir = path.join(dataDir, 'browser-profiles');
  const userDataDir = path.join(rootDir, `${safeTool}-${safeSlot}`);
  const defaultDir = path.join(userDataDir, 'Default');
  fs.mkdirSync(defaultDir, { recursive: true, mode: 0o700 });

  // 1. Local State：启用 Cloudflare 安全 DoH（防系统默认/中国运营商 DNS 泄露；经代理出网，出口 IP 与 DNS 均为海外）
  const localStateFile = path.join(userDataDir, 'Local State');
  const localState = readJson(localStateFile, {});
  const nextLocalState = {
    ...(localState && typeof localState === 'object' ? localState : {}),
    dns_over_https: { mode: 'secure', templates: 'https://cloudflare-dns.com/dns-query' },
  };
  if (!writeJson(localStateFile, nextLocalState)) throw Error('无法写入隔离浏览器 Local State');

  // 2. Default/Preferences：禁用非代理 WebRTC UDP（防 WebRTC 暴露局域网/真实公网 IP）
  const prefFile = path.join(defaultDir, 'Preferences');
  const prefs = readJson(prefFile, {});
  const nextPrefs = {
    ...(prefs && typeof prefs === 'object' ? prefs : {}),
    webrtc: {
      ...(prefs?.webrtc && typeof prefs.webrtc === 'object' ? prefs.webrtc : {}),
      ip_handling_policy: 'disable_non_proxied_udp',
      multiple_routes_enabled: false,
    },
  };
  if (!writeJson(prefFile, nextPrefs)) throw Error('无法写入隔离浏览器 Preferences');

  return { userDataDir };
}

function findChromeExecutable(customPath, { platform = process.platform, env = process.env } = {}) {
  if (customPath && fs.statSync(customPath, { throwIfNoEntry: false })?.isFile()) return customPath;
  const candidates = [];
  if (platform === 'win32') {
    const pf = env.ProgramFiles || env.PROGRAMFILES || 'C:\\Program Files';
    const pf86 = env['ProgramFiles(x86)'] || env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)';
    const localApp = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    candidates.push(
      path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(localApp, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
    );
  } else if (platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    );
  } else {
    const dirs = String(env.PATH || '').split(path.delimiter).filter(Boolean);
    for (const name of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']) {
      for (const d of dirs) candidates.push(path.join(d, name));
    }
  }
  return candidates.find((p) => fs.statSync(p, { throwIfNoEntry: false })?.isFile()) || '';
}

async function launchIsolatedBrowser({ dataDir, tool, slot = 'default', proxyUrl = '', url = '', chromeExe = '', launch = spawn, checkProxy = assertProxyReady }) {
  const safeTool = safeSegment(tool, '工具');
  const safeSlot = safeSegment(slot || 'default', '账号');
  const targetUrl = url || DEFAULT_LOGIN_URLS[safeTool] || 'https://claude.ai';
  try {
    const parsedTarget = new URL(targetUrl);
    if (!['http:', 'https:'].includes(parsedTarget.protocol)) throw Error();
  } catch {
    throw Error('登录网址无效');
  }
  let pInfo = null;
  if (proxyUrl) {
    pInfo = proxyPortInfo(proxyUrl);
    if (!pInfo) throw Error(`账号 ${safeSlot} 专属代理地址无效`);
    if (pInfo.hasAuth) {
      throw Error('Chrome 隔离窗口不支持直接带账密的代理地址。请先用「多号独立 IP 向导」把代理映射到本地端口（如 http://127.0.0.1:7901）后再打开隔离窗口。');
    }
    await checkProxy(proxyUrl, { slot: safeSlot });
  }
  const chrome = findChromeExecutable(chromeExe);
  if (!chrome) throw Error('未检测到 Chrome 浏览器，请先安装 Google Chrome 后再使用隔离窗口登录');
  const { userDataDir } = ensureIsolatedBrowserProfile(dataDir, safeTool, safeSlot);
  const args = [
    `--user-data-dir=${userDataDir}`,
    ...(proxyUrl ? [
      `--proxy-server=${proxyUrl}`,
      '--proxy-bypass-list=localhost;127.0.0.1;::1',
      ...(pInfo?.isLoopback ? ['--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1, EXCLUDE localhost'] : []),
    ] : []),
    '--no-first-run',
    '--no-default-browser-check',
    targetUrl,
  ];
  const child = launch(chrome, args, { detached: true, stdio: 'ignore' }); // guard:ok 启动独立 Chrome 图形窗口
  child?.unref?.();
  return {
    ok: true,
    tool: safeTool,
    slot: safeSlot,
    userDataDir,
    proxyLabel: pInfo ? pInfo.label : '',
    url: targetUrl,
  };
}

// ---------------------------------------------------------------- Clash Verge / Mihomo 多端口独立 IP 脚本生成器
function parseProxyLine(rawLine) {
  const line = String(rawLine || '').trim();
  if (!line || line.startsWith('#') || line.startsWith('//')) return null;
  // 形态 1：标准 URL（http://user:pass@ip:port 或 socks5://user:pass@ip:port）
  if (/^(?:https?|socks5h?):\/\//i.test(line)) {
    let u;
    try { u = new URL(line); } catch { throw Error(`无法解析代理行：${line.slice(0, 60)}`); }
    const port = Number(u.port) || defaultPortForProtocol(u.protocol);
    if (!u.hostname || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw Error(`代理端口无效：${line.slice(0, 60)}`);
    }
    const type = u.protocol.toLowerCase().startsWith('socks') ? 'socks5' : 'http';
    return {
      type,
      server: u.hostname,
      port,
      username: decodeURIComponent(u.username || ''),
      password: decodeURIComponent(u.password || ''),
    };
  }
  // 形态 2：ip:port:user:pass 或 socks5:ip:port:user:pass
  let type = 'http';
  let rest = line;
  const prefix = /^(http|socks5):/i.exec(rest);
  if (prefix) { type = prefix[1].toLowerCase(); rest = rest.slice(prefix[0].length); }
  const parts = rest.split(':');
  if (parts.length === 2 || parts.length >= 4) {
    const server = parts[0].trim();
    const port = Number(parts[1].trim());
    if (!server || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw Error(`无法解析代理行：${line.slice(0, 60)}`);
    }
    const username = parts.length >= 4 ? parts[2] : '';
    const password = parts.length >= 4 ? parts.slice(3).join(':') : '';
    return { type, server, port, username, password };
  }
  throw Error(`不支持的代理格式（请用 http://账密@IP:端口、socks5://账密@IP:端口 或 IP:端口:账号:密码）：${line.slice(0, 60)}`);
}

function allocateLocalPorts(count, startPort = 7898) {
  const start = Number.isInteger(Number(startPort)) ? Number(startPort) : 7898;
  if (start < 1024 || start > 65000) throw Error('起始本地端口应在 1024–65000 之间');
  const ports = [];
  let p = start;
  while (ports.length < count) {
    if (p > 65535) throw Error('可用本地端口不足');
    if (!RESERVED_LOCAL_PORTS.has(p)) ports.push(p);
    p++;
  }
  return ports;
}

function generateClashScript({ text = '', lines = null, startPort = 7898, relayGroup = 'AI前置中转' } = {}) {
  const rawLines = Array.isArray(lines) ? lines : String(text || '').split(/\r?\n/);
  const parsed = [];
  for (const raw of rawLines) {
    const item = parseProxyLine(raw);
    if (item) parsed.push(item);
  }
  if (!parsed.length) throw Error('请至少粘贴 1 条静态 ISP 代理（每行一条）');
  if (parsed.length > 32) throw Error('单次最多生成 32 个独立端口');
  const localPorts = allocateLocalPorts(parsed.length, startPort);
  const poolEntries = parsed.map((p, idx) => ({
    name: idx === 0 ? 'Static-ISP' : `Static-ISP-${idx + 1}`,
    type: p.type,
    server: p.server,
    port: p.port,
    username: p.username,
    password: p.password,
    localPort: localPorts[idx],
  }));

  const poolJson = JSON.stringify(poolEntries, null, 2);
  const script = `// 由回环「多号独立 IP 向导」自动生成 — Clash Verge Rev / Mihomo 全局扩展脚本
// 使用方法：Clash Verge Rev → 订阅 → 右键「全局扩展脚本」→ 覆盖粘贴保存 → 重启核心
function main(config) {
  const RELAY_GROUP = ${JSON.stringify(relayGroup)};
  const RELAY_FALLBACK = "AI前置-自动故障转移";
  const ISP_GROUP = "AI-ISP-EXIT";

  const ISP_POOL = ${poolJson};

  // 1. 长连接防断流 & TLS 指纹一致性（抑制 Claude CLI / Codex ECONNRESET）
  config["keep-alive-idle"] = 15;
  config["keep-alive-interval"] = 15;
  config["tcp-concurrent"] = true;
  config["global-client-fingerprint"] = "chrome";

  if (config.tun && typeof config.tun === "object") {
    config.tun.mtu = 1500;
  }

  // 2. 域名嗅探：避免纯 IP 连接导致规则漏匹配
  config.sniffer = Object.assign({}, config.sniffer || {}, {
    enable: true,
    "override-destination": true,
    sniff: {
      TLS: { ports: [443, 8443] },
      HTTP: { ports: [80, "8080-8880"] },
    },
  });

  // 2.5 防中国 DNS 泄露：代理流量走海外 DoH（1.1.1.1 / 8.8.8.8），国内直连与机场前置域名走国内 DoH
  const prevDns = (config.dns && typeof config.dns === "object") ? config.dns : {};
  const prevPolicy = (prevDns["nameserver-policy"] && typeof prevDns["nameserver-policy"] === "object")
    ? prevDns["nameserver-policy"]
    : {};
  config.dns = Object.assign({}, prevDns, {
    enable: true,
    "enhanced-mode": "fake-ip",
    "respect-rules": true,
    "default-nameserver": ["223.5.5.5", "119.29.29.29"],
    "proxy-server-nameserver": ["https://dns.alidns.com/dns-query", "https://doh.pub/dns-query"],
    "direct-nameserver": ["https://dns.alidns.com/dns-query", "https://doh.pub/dns-query"],
    nameserver: ["https://1.1.1.1/dns-query", "https://8.8.8.8/dns-query"],
    "nameserver-policy": Object.assign({}, prevPolicy, {
      "geosite:cn,private": ["https://dns.alidns.com/dns-query", "https://doh.pub/dns-query"],
    }),
  });

  if (!Array.isArray(config.proxies)) config.proxies = [];
  if (!Array.isArray(config["proxy-groups"])) config["proxy-groups"] = [];
  if (!Array.isArray(config.rules)) config.rules = [];

  const ispNameSet = new Set(ISP_POOL.map((p) => p.name));
  const rawNames = config.proxies
    .map((p) => p && p.name)
    .filter((n) => n && !ispNameSet.has(n));

  // 3. 过滤出机场前置候选节点（优先美/日/新/台低抖动节点）
  const candidates = rawNames.filter((n) => !/剩余|流量|到期|官网|重置|套餐|过期|直连|DIRECT/i.test(n));
  const preferred = candidates.filter((n) => /美国|US|日本|JP|新加坡|SG|台湾|TW/i.test(n));
  const relayNodes = preferred.length ? preferred : (candidates.length ? candidates : ["DIRECT"]);

  // 4. 注册每条静态 ISP 出口（经前置中转链式拨号，国内网络也能稳定连上海外静态 ISP）
  config.proxies = config.proxies.filter((p) => p && !ispNameSet.has(p.name));
  for (const item of ISP_POOL) {
    const node = {
      name: item.name,
      type: item.type,
      server: item.server,
      port: item.port,
      udp: true,
      "dialer-proxy": RELAY_GROUP,
    };
    if (item.username) node.username = item.username;
    if (item.password) node.password = item.password;
    config.proxies.push(node);
  }

  // 5. 自动故障转移前置组 + 手动覆写组 + 默认 AI 出口组
  const managedGroups = new Set([ISP_GROUP, RELAY_GROUP, RELAY_FALLBACK]);
  config["proxy-groups"] = config["proxy-groups"].filter((g) => g && !managedGroups.has(g.name));
  config["proxy-groups"].unshift(
    {
      name: ISP_GROUP,
      type: "select",
      proxies: ISP_POOL.map((p) => p.name),
    },
    {
      name: RELAY_GROUP,
      type: "select",
      proxies: [RELAY_FALLBACK, ...relayNodes],
    },
    {
      name: RELAY_FALLBACK,
      type: "fallback",
      proxies: relayNodes,
      url: "https://cp.cloudflare.com/generate_204",
      interval: 180,
      timeout: 3000,
    }
  );

  // 6. 为每个账号分配独立本机监听端口（1 账号 = 1 本地端口 = 1 静态 ISP 出口）
  const managedPorts = new Set(ISP_POOL.map((p) => p.localPort));
  const prevListeners = Array.isArray(config.listeners) ? config.listeners : [];
  config.listeners = [
    ...prevListeners.filter((l) => l && !managedPorts.has(l.port)),
    ...ISP_POOL.map((item) => ({
      name: "ai-slot-" + item.localPort,
      type: "mixed",
      port: item.localPort,
      listen: "127.0.0.1",
      proxy: item.name,
      udp: true,
    })),
  ];

  // 7. 兜底规则：封堵 QUIC/UDP 443 防漏流 + 海外 DoH 与 AI/Cloudflare/指纹域统一走默认静态出口
  const extraRules = [
    "AND,((NETWORK,UDP),(DST-PORT,443)),REJECT",
    "DOMAIN-SUFFIX,cloudflare-dns.com," + ISP_GROUP,
    "DOMAIN-SUFFIX,one.one.one.one," + ISP_GROUP,
    "DOMAIN-SUFFIX,dns.google," + ISP_GROUP,
    "IP-CIDR,1.1.1.1/32," + ISP_GROUP + ",no-resolve",
    "IP-CIDR,1.0.0.1/32," + ISP_GROUP + ",no-resolve",
    "IP-CIDR,8.8.8.8/32," + ISP_GROUP + ",no-resolve",
    "IP-CIDR,8.8.4.4/32," + ISP_GROUP + ",no-resolve",
    "DOMAIN-SUFFIX,anthropic.com," + ISP_GROUP,
    "DOMAIN-SUFFIX,claude.ai," + ISP_GROUP,
    "DOMAIN-SUFFIX,claude.com," + ISP_GROUP,
    "DOMAIN-SUFFIX,claudeusercontent.com," + ISP_GROUP,
    "DOMAIN-SUFFIX,openai.com," + ISP_GROUP,
    "DOMAIN-SUFFIX,chatgpt.com," + ISP_GROUP,
    "DOMAIN-SUFFIX,oaistatic.com," + ISP_GROUP,
    "DOMAIN-SUFFIX,oaiusercontent.com," + ISP_GROUP,
    "DOMAIN-SUFFIX,challenges.cloudflare.com," + ISP_GROUP,
    "DOMAIN-SUFFIX,cloudflare-ech.com," + ISP_GROUP,
    "DOMAIN-SUFFIX,cloudflare.com," + ISP_GROUP,
    "DOMAIN-SUFFIX,fpjs.io," + ISP_GROUP,
    "DOMAIN-SUFFIX,fingerprint.com," + ISP_GROUP,
    "DOMAIN-SUFFIX,segment.com," + ISP_GROUP,
    "DOMAIN-SUFFIX,browser-intake-datadoghq.com," + ISP_GROUP,
    "DOMAIN-SUFFIX,prodregistryv2.org," + ISP_GROUP,
    "DOMAIN-SUFFIX,beyondwickedmapping.org," + ISP_GROUP,
    "DOMAIN-SUFFIX,appleid.apple.com," + ISP_GROUP,
    "DOMAIN-SUFFIX,appleid.cdn-apple.com," + ISP_GROUP,
    "DOMAIN-SUFFIX,ipinfo.io," + ISP_GROUP,
    "DOMAIN-SUFFIX,ipify.org," + ISP_GROUP,
  ];
  const ruleSet = new Set(extraRules);
  config.rules = [...extraRules, ...config.rules.filter((r) => !ruleSet.has(r))];

  return config;
}
`;

  const mappings = poolEntries.map((item, index) => ({
    index,
    name: item.name,
    localPort: item.localPort,
    localUrl: `http://127.0.0.1:${item.localPort}`,
    host: item.server,
    port: item.port,
    type: item.type,
  }));

  return { script, mappings };
}

module.exports = {
  DEFAULT_LOGIN_URLS,
  RESTRICTED_COUNTRIES,
  proxyPortInfo,
  proxyLabel,
  proxyShortLabel,
  testProxyTcp,
  assertProxyReady,
  connectThroughProxy,
  probeExitIp,
  detectExitIpConflicts,
  ensureIsolatedBrowserProfile,
  findChromeExecutable,
  launchIsolatedBrowser,
  parseProxyLine,
  allocateLocalPorts,
  generateClashScript,
};
