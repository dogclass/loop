'use strict';
// 只在回环的手机接力里创建。每个可用地址一个独立监听，绝不转发给本机 HTTP 服务。
const http = require('node:http');
const crypto = require('node:crypto');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const PORT = 43921;
const MAX_DATA = 360000; // 和中继的单条密文相同
const MAX_ROUTES = 8;

// 原生端不接收网页提供的裸地址列表。按配对密钥和用途派生签名种子，不另存密钥，也不用它加密请求。
// 初次握手在挂载电脑界面前固定公钥；之后连同关闭时的空清单，每次都签本次握手编号和递增序号。
function offer(key, phone, session, serial, routes) {
  if (typeof session !== 'string' || !/^[\w-]{16,64}$/.test(session) || !Number.isSafeInteger(serial) || serial < 0) return;
  const seed = crypto.hkdfSync('sha256', key, phone, 'loop-direct:v1:routes', 32);
  // RFC 8410 Ed25519 PrivateKeyInfo，最后 32 字节是私有种子。
  const der = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(seed)]);
  const signing = crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
  const publicKey = crypto.createPublicKey(signing).export({ format: 'jwk' }).x;
  const body = ['loop-direct:v1', phone, session, serial, routes.join(',')].join('|');
  return { body, key: Buffer.from(publicKey, 'base64url').toString('hex'), sig: crypto.sign(null, Buffer.from(body), signing).toString('hex') };
}
function addresses(interfaces) {
  const lan = new Set(), tailscale = new Set();
  for (const [name, rows] of Object.entries(interfaces)) for (const { address, internal } of rows || []) {
    if (internal || !net.isIPv4(address)) continue;
    const [a, b] = address.split('.').map(Number);
    if (a === 10 || a === 172 && b >= 16 && b <= 31 || a === 192 && b === 168) lan.add(address);
    // CGNAT 也使用这个地址段，只在隧道网卡上认。macOS 上 Tailscale 的网卡名是 utunN。
    if (a === 100 && b >= 64 && b <= 127 && /tailscale|^utun\d+$/i.test(name)) tailscale.add(address);
  }
  const tail = [...tailscale].slice(0, MAX_ROUTES - 1);
  return [...[...lan].slice(0, MAX_ROUTES - tail.length), ...tail];
}

function listener(exchange, active) {
  function reply(res, data) {
    if (res.destroyed) return;
    res.writeHead(data ? 200 : 404, { 'Cache-Control': 'no-store', Connection: 'close',
      'Content-Type': 'text/plain', 'Content-Length': data?.length || 0 });
    res.end(data);
  }
  const server = http.createServer({ maxHeaderSize: 4096, requestTimeout: 5000, headersTimeout: 5000 }, async (req, res) => {
    // 只接原生客户端发来的定长包。错误密钥、失效配对、错误路径等一律空 404。
    const length = Number(req.headers['content-length']);
    if (req.method !== 'POST' || req.url !== '/phone/direct' || req.headers['content-type'] !== 'application/json' ||
        !Number.isSafeInteger(length) || length < 1 || length > MAX_DATA + 64) return reply(res);
    try {
      const parts = [];
      for await (const chunk of req) parts.push(chunk);
      const body = JSON.parse(Buffer.concat(parts).toString('utf8'));
      const { phone, data } = body;
      if (Object.keys(body).length !== 2 || typeof phone !== 'string' || !/^rp_[\w-]{12}$/.test(phone) ||
          typeof data !== 'string' || data.length > MAX_DATA || !/^[\w-]+$/.test(data)) return reply(res);
      reply(res, await exchange(phone, data, () => active() && server.listening && !res.destroyed));
    } catch { reply(res); }
  });
  // 这些请求由 Node 在普通处理器之前接管，也统一空 404，不升级、不建隧道、不预先确认正文。
  for (const event of ['checkContinue', 'checkExpectation']) server.on(event, (_, res) => reply(res));
  for (const event of ['connect', 'upgrade']) server.on(event, (_, socket) => {
    socket.on('error', () => socket.destroy());
    socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n', () => socket.destroy());
  });
  server.maxConnections = 16;
  server.maxRequestsPerSocket = 1;
  server.setTimeout(10000);
  server.on('clientError', (_, socket) => socket.destroy());
  return server;
}

function phoneDirect({ dir, platform, exchange, changed }) {
  const file = path.join(dir, 'phone-direct.json');
  const servers = new Map();
  let on = false, timer, stopped = false;
  try { on = JSON.parse(platform.privateRead(file, 0o600)).on === true; } catch { /* 没开过或设置无法核对 */ }
  const routes = () => [...servers].filter(([, s]) => s.listening).map(([ip]) => ip + ':' + PORT);
  const status = () => ({ directOn: on, directPort: PORT, directReady: routes().length > 0 });
  function close(ip) {
    const server = servers.get(ip);
    servers.delete(ip);
    server.close();
    server.closeAllConnections?.();
  }
  function open(ip) {
    return new Promise(resolve => {
      const server = listener(exchange, () => on && !stopped && servers.get(ip) === server);
      servers.set(ip, server);
      const failed = () => {
        if (servers.get(ip) === server) close(ip); // 地址消失或端口占用，下一轮重新检查
        resolve();
      };
      server.on('error', failed);
      server.once('close', resolve);
      try {
        server.listen(PORT, ip, () => {
          if (servers.get(ip) !== server) server.close(); // 正等系统绑定时关了开关
          else server.unref();
          resolve();
        });
      } catch { failed(); }
    });
  }
  async function refresh() {
    const before = routes().join();
    let ips = [];
    if (on && !stopped) {
      try { ips = addresses(os.networkInterfaces()); } catch { /* 无法确认当前网卡时关闭旧地址 */ }
    }
    for (const ip of servers.keys()) if (!ips.includes(ip)) close(ip);
    await Promise.all(ips.filter(ip => !servers.has(ip)).map(open));
    if (!stopped && routes().join() !== before) changed();
  }
  function sync() {
    clearInterval(timer);
    if (on && !stopped) timer = setInterval(refresh, 15000).unref();
    return refresh();
  }
  async function set(value) {
    if (typeof value !== 'boolean' || stopped) throw Object.assign(Error('请选择开启或关闭家里直连'), { status: 400 });
    try { platform.privateWrite(file, JSON.stringify({ on: value })); }
    catch {
      if (!value) { on = false; await sync(); }
      throw Error(value ? '没能保存家里直连设置，请检查写入权限' : '本次已停止直连，但没能保存设置，请检查写入权限并重试');
    }
    on = value;
    await sync();
    return status();
  }
  function stop() { stopped = true; on = false; void sync(); }
  function grant(key, phone, session, serial) {
    try { return offer(key, phone, session, serial, routes()); }
    catch { return undefined; } // 本机不能签名时不发地址，保留原来的中继握手。
  }
  if (on) void sync();
  return { offer: grant, status, set, stop };
}

module.exports = { phoneDirect, addresses, PORT };
