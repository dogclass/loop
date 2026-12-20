'use strict';
// 只读查询官方用量接口（12-10 防封加固）：
//   - 同一个登录同时来的请求合成一次（几个页面 / 轮询一起刷时不重复打官方接口）
//   - 429 冷却 5 → 15 → 60 分钟（Retry-After 更长按它），401 冷却 30 分钟；冷却期间强制刷新也不发请求。
//     按登录令牌记，重新登录 / 官方程序续期换了令牌就自然重来
//   - 不跟随重定向（令牌在请求头里）
//   - 进程环境或账号 settings.json 配了非官方 ANTHROPIC_BASE_URL：不拿这个号去撞官方接口
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const https = require('https');
const net = require('net');
const tls = require('tls');

const OFFICIAL_HOSTS = new Set(['api.anthropic.com']);
const STEPS = [5, 15, 60].map((m) => m * 60e3);
const AUTH_COOL = 30 * 60e3, MAX_COOL = 6 * 3600e3;
const PROBE_UA = 'claude-code/2.1';
const inflight = new Map(), cooling = new Map();

// 非官方的接口地址（返回主机名，没配或官方返回 ''）。地址写坏了也当非官方：宁可不查
function customEndpoint(env = process.env, configDir) {
  const urls = [env && env.ANTHROPIC_BASE_URL];
  if (configDir) {
    try { urls.push(JSON.parse(fs.readFileSync(path.join(configDir, 'settings.json'), 'utf8'))?.env?.ANTHROPIC_BASE_URL); }
    catch { /* 没有 settings.json 或读不了：当没配 */ }
  }
  for (const u of urls) {
    if (u === undefined || u === null || u === '') continue;
    let host;
    try { host = new URL(String(u)).hostname.toLowerCase(); } catch { return '（地址格式不对）'; }
    if (!OFFICIAL_HOSTS.has(host)) return host;
  }
  return '';
}

// Retry-After：秒数或 HTTP 日期；读不出返回 0
function retryAfter(v, now) {
  if (v === null || v === undefined || String(v).trim() === '') return 0;
  const s = String(v).trim();
  if (/^\d+$/.test(s)) return Number(s) * 1000;
  const t = Date.parse(s);
  return Number.isFinite(t) ? Math.max(0, t - now) : 0;
}

function openSocks5Tunnel(u, targetHost, targetPort, timeoutMs) {
  return new Promise((resolve, reject) => {
    const hasAuth = Boolean(u.username || u.password);
    const userBuf = Buffer.from(decodeURIComponent(u.username || ''), 'utf8');
    const passBuf = Buffer.from(decodeURIComponent(u.password || ''), 'utf8');
    const hostBuf = Buffer.from(targetHost, 'utf8');
    if (userBuf.length > 255 || passBuf.length > 255 || hostBuf.length > 255) return reject(new Error('socks5 param too long'));
    let settled = false, stage = 'greeting', buf = Buffer.alloc(0);
    const sock = net.createConnection({ host: u.hostname, port: Number(u.port) || 1080 });
    const cleanup = () => { clearTimeout(timer); sock.removeListener('data', onData); sock.removeListener('error', onErr); sock.removeListener('close', onClose); };
    const fail = (err) => { if (settled) return; settled = true; cleanup(); try { sock.destroy(); } catch { /* 清理失败忽略 */ } reject(err); };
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
          if (ver !== 0x05) return fail(new Error('bad socks5 version'));
          if (method === 0x00) { sendConnect(); continue; }
          if (method === 0x02 && hasAuth) {
            stage = 'auth';
            const req = Buffer.alloc(3 + userBuf.length + passBuf.length);
            req[0] = 0x01; req[1] = userBuf.length; userBuf.copy(req, 2);
            req[2 + userBuf.length] = passBuf.length; passBuf.copy(req, 3 + userBuf.length);
            sock.write(req);
            continue;
          }
          return fail(new Error('socks5 auth unsupported'));
        }
        if (stage === 'auth') {
          if (buf.length < 2) return;
          const st = buf[1]; buf = buf.subarray(2);
          if (st !== 0x00) return fail(new Error('socks5 auth failed'));
          sendConnect(); continue;
        }
        if (stage === 'connect') {
          if (buf.length < 4) return;
          if (buf[0] !== 0x05 || buf[1] !== 0x00) return fail(new Error('socks5 connect failed'));
          const atyp = buf[3];
          let need = 0;
          if (atyp === 0x01) need = 10;
          else if (atyp === 0x04) need = 22;
          else if (atyp === 0x03) { if (buf.length < 5) return; need = 7 + buf[4]; }
          else return fail(new Error('socks5 bad atyp'));
          if (buf.length < need) return;
          const left = buf.subarray(need);
          settled = true; cleanup();
          if (left.length) sock.unshift(left);
          return resolve(sock);
        }
      }
    };
    const onErr = (e) => fail(e);
    const onClose = () => fail(new Error('socks5 closed'));
    const timer = setTimeout(() => fail(new Error('timeout')), timeoutMs);
    sock.on('data', onData); sock.once('error', onErr); sock.once('close', onClose);
    sock.once('connect', () => sock.write(Buffer.from(hasAuth ? [0x05, 0x02, 0x00, 0x02] : [0x05, 0x01, 0x00])));
  });
}

function sendUsageOverSocket(socket, targetHost, targetPort, headers, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let apiReq;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        try { apiReq?.destroy(); } catch { /* 清理失败忽略 */ }
        try { socket?.destroy(); } catch { /* 清理失败忽略 */ }
        reject(err);
      } else {
        resolve(val);
      }
    };
    const timer = setTimeout(() => finish(new Error('timeout')), timeoutMs);
    apiReq = https.request({
      host: targetHost,
      port: targetPort,
      path: '/api/oauth/usage',
      method: 'GET',
      headers: { ...headers, Connection: 'close' },
      createConnection: () => tls.connect({ socket, servername: targetHost, ALPNProtocols: ['http/1.1'] }),
    }, (apiRes) => {
      const status = apiRes.statusCode || 0;
      if (status >= 300 && status < 400) {
        apiRes.resume();
        return finish(new Error('redirect blocked'));
      }
      const chunks = [];
      apiRes.on('data', (c) => chunks.push(c));
      apiRes.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        const hdrs = { get: (k) => apiRes.headers[String(k).toLowerCase()] ?? null };
        finish(null, {
          ok: status >= 200 && status < 300,
          status,
          headers: hdrs,
          json: async () => JSON.parse(text),
        });
      });
      apiRes.on('error', (e) => finish(e));
    });
    apiReq.on('error', (e) => finish(e));
    apiReq.end();
  });
}

async function probeViaHttpProxy(proxyUrl, headers, timeoutMs) {
  const u = new URL(proxyUrl);
  const targetHost = 'api.anthropic.com';
  const targetPort = 443;
  if (u.protocol === 'socks5:' || u.protocol === 'socks5h:') {
    const sock = await openSocks5Tunnel(u, targetHost, targetPort, timeoutMs);
    return sendUsageOverSocket(sock, targetHost, targetPort, headers, timeoutMs);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error('unsupported proxy protocol');
  }
  const socket = await new Promise((resolve, reject) => {
    const connectHeaders = { Host: `${targetHost}:${targetPort}` };
    if (u.username || u.password) {
      const cred = `${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`;
      connectHeaders['Proxy-Authorization'] = 'Basic ' + Buffer.from(cred).toString('base64');
    }
    let settled = false;
    const mod = u.protocol === 'https:' ? https : http;
    const connectReq = mod.request({
      host: u.hostname,
      port: Number(u.port) || (u.protocol === 'https:' ? 443 : 80),
      method: 'CONNECT',
      path: `${targetHost}:${targetPort}`,
      headers: connectHeaders,
    });
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        try { connectReq.destroy(); } catch { /* 清理失败忽略 */ }
        reject(err);
      } else {
        resolve(val);
      }
    };
    const timer = setTimeout(() => finish(new Error('timeout')), timeoutMs);
    connectReq.on('error', (e) => finish(e));
    connectReq.on('connect', (res, sock, head) => {
      if (res.statusCode !== 200) {
        try { sock.destroy(); } catch { /* 清理失败忽略 */ }
        return finish(new Error('proxy connect ' + res.statusCode));
      }
      if (head && head.length) sock.unshift(head);
      finish(null, sock);
    });
    connectReq.end();
  });
  return sendUsageOverSocket(socket, targetHost, targetPort, headers, timeoutMs);
}

async function probe(accessToken, now, proxy) {
  try {
    const headers = { Authorization: 'Bearer ' + accessToken, 'anthropic-beta': 'oauth-2025-04-20', 'user-agent': PROBE_UA };
    const r = proxy
      ? await probeViaHttpProxy(proxy, headers, 15e3)
      : await fetch('https://api.anthropic.com/api/oauth/usage', {
          headers,
          redirect: 'error', signal: AbortSignal.timeout(15e3),
        });
    if (r.status === 401) return { at: now, error: 'token_invalid' };
    if (r.status === 429) return { at: now, error: 'rate_limited', wait: retryAfter(r.headers?.get?.('retry-after'), now) };
    if (!r.ok) return { at: now, error: 'http_' + r.status };
    const j = await r.json();
    return {
      at: now,
      data: {
        limits: Array.isArray(j.limits) ? j.limits : null,
        five_hour: j.five_hour || null,
        seven_day: j.seven_day || null,
        seven_day_opus: j.seven_day_opus || null,
        seven_day_sonnet: j.seven_day_sonnet || null,
        extra_usage: j.extra_usage || null,
      },
    };
  } catch {
    return { at: now, error: 'network' };
  }
}

// opts.configDir：这个号的配置目录（看 settings.json 里的接口地址）；opts.env：默认 process.env；opts.proxy：该账号专属代理
async function claudeQuota(accessToken, now = Date.now(), opts = {}) {
  const host = customEndpoint(opts.env || process.env, opts.configDir);
  if (host) return { at: now, error: 'custom_endpoint', detail: host };
  const key = crypto.createHash('sha256').update(String(accessToken)).digest('hex').slice(0, 32);
  for (const [k, c] of cooling) if (c.until <= now && now - c.until > MAX_COOL) cooling.delete(k);
  const c = cooling.get(key);
  if (c && c.until > now) return { at: now, error: c.error, retryAt: c.until, cooling: true };
  if (inflight.has(key)) return inflight.get(key);
  const p = probe(accessToken, now, opts.proxy || '').then((out) => {
    if (out.error === 'rate_limited') {
      const n = Math.min((c?.strikes || 0) + 1, STEPS.length);
      const until = now + Math.min(MAX_COOL, Math.max(STEPS[n - 1], out.wait || 0));
      cooling.set(key, { until, error: out.error, strikes: n });
      return { at: now, error: out.error, retryAt: until };
    }
    if (out.error === 'token_invalid') cooling.set(key, { until: now + AUTH_COOL, error: out.error, strikes: 0 });
    else if (out.data) cooling.delete(key);
    return out;
  }).finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}
claudeQuota.customEndpoint = customEndpoint;
claudeQuota.retryAfter = retryAfter;
claudeQuota._reset = () => { inflight.clear(); cooling.clear(); };
module.exports = claudeQuota;
