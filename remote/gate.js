'use strict';
const platform = require('./platform/index.js');
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const services = new Map([['ttyd', 7681], ['stream', 6081], ['novnc', 6080]]);
function hostOk(h) {
  const m = /^(\[[0-9a-f:.]+\]|[^:\s]+)(?::\d{1,5})?$/.exec(String(h || '').trim().toLowerCase());
  return !!m && LOCAL_HOSTS.has(m[1]);
}

function loadKey(dir) {
  const parent = fs.lstatSync(dir);
  if (!parent.isDirectory() || !platform.privateOwner(parent)) throw new Error('门卫配置目录须由当前用户独占');
  const file = path.join(dir, 'gate.key');
  if (!fs.existsSync(file)) {
    const tmp = file + '.' + crypto.randomUUID();
    fs.writeFileSync(tmp, crypto.randomBytes(32), { flag: 'wx', mode: 0o600 }); // guard:ok 临时文件完整后才发布
    try { fs.linkSync(tmp, file); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    finally { fs.unlinkSync(tmp); }
  }
  const fd = platform.openNoFollow(file, fs.constants.O_RDONLY);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || !platform.privateOwner(st) || st.size !== 32) throw new Error('门卫密钥格式或权限错误');
    return fs.readFileSync(fd);
  } finally { fs.closeSync(fd); }
}

function signature(key, port, purpose, value) {
  return crypto.createHmac('sha256', key).update([port, purpose, value].join(':')).digest('hex');
}
function sign(key, port, purpose, ttl) {
  const value = (Date.now() + ttl) + '.' + crypto.randomBytes(16).toString('hex');
  return value + '.' + signature(key, port, purpose, value);
}
function valid(key, port, purpose, ticket) {
  const m = /^(\d{13})\.([a-f0-9]{32})\.([a-f0-9]{64})$/.exec(ticket || '');
  return m && Number(m[1]) > Date.now() && crypto.timingSafeEqual(Buffer.from(m[3]), Buffer.from(signature(key, port, purpose, m[1] + '.' + m[2])));
}

function authorize(key, port, req, upgrade = false) {
  const denied = { status: 403 };
  if (!hostOk(req.headers.host) || !/^\/(?!\/)/.test(req.url) || /[\\#\s]/.test(req.url)) return denied;
  if (req.headers.origin && req.headers.origin !== 'http://' + req.headers.host) return denied;
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname.startsWith('//')) return denied;
  const name = 'vpsc_gate_' + port;
  if (url.searchParams.has('vt')) {
    if (upgrade || req.method !== 'GET' || url.searchParams.getAll('vt').length !== 1 || !valid(key, port, 'visit', url.searchParams.get('vt'))) return denied;
    url.searchParams.delete('vt');
    const session = sign(key, port, 'session', 30 * 60000);
    return { status: 302, location: url.pathname + url.search, cookie: name + '=' + session + '; HttpOnly; SameSite=Strict; Path=/; Max-Age=1800' };
  }
  const entry = (req.headers.cookie || '').split(';').map((s) => s.trim()).find((s) => s.startsWith(name + '='));
  return entry && valid(key, port, 'session', entry.slice(name.length + 1)) ? { status: 200 } : denied;
}

// 每个 HTTP 请求都重新验票。只有后端确认 WebSocket 101 后才切换成字节流。
function createGate(key, port, socketPath) {
  function forward(req, res, client, head) {
    const reject = (code) => {
      if (client) return client.end('HTTP/1.1 ' + code + ' ' + http.STATUS_CODES[code] + '\r\nConnection: close\r\n\r\n');
      res.writeHead(code, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      res.end(code === 403 ? '访问票据无效，请更新本机控制台并重新打开页面' : '后端服务未就绪');
    };
    const result = authorize(key, port, req, !!client);
    if (result.status === 302) {
      res.writeHead(302, { location: result.location, 'set-cookie': result.cookie, 'cache-control': 'no-store', 'referrer-policy': 'origin' });
      return res.end();
    }
    if (result.status !== 200 || (client && (req.method !== 'GET' || req.headers.upgrade?.toLowerCase() !== 'websocket'))) return reject(403);
    const headers = { ...req.headers };
    for (const h of ['cookie', 'referer', 'authorization', 'proxy-authorization', 'x-vpsc-token', 'x-vpsc-caller', 'connection', 'upgrade', 'proxy-connection', 'keep-alive', 'transfer-encoding', 'te', 'trailer']) delete headers[h];
    if (client) Object.assign(headers, { connection: 'Upgrade', upgrade: 'websocket' });
    const up = http.request({ socketPath, method: req.method, path: req.url, headers, agent: false });
    (client || res).once('close', () => up.destroy());
    up.on('error', () => { if (!(client || res).destroyed) { if (res?.headersSent) res.destroy(); else reject(502); } });
    up.on('response', (r) => {
      if (client) { r.destroy(); return reject(502); }
      const responseHeaders = { ...r.headers };
      delete responseHeaders['set-cookie'];
      res.writeHead(r.statusCode, responseHeaders);
      r.on('error', () => res.destroy());
      r.pipe(res);
    });
    up.on('upgrade', (r, other, first) => {
      if (!client || client.destroyed || r.statusCode !== 101 || r.headers.upgrade?.toLowerCase() !== 'websocket') {
        other.destroy(); return reject(502);
      }
      const lines = ['HTTP/1.1 101 Switching Protocols', 'Connection: Upgrade', 'Upgrade: websocket'];
      for (const h of ['sec-websocket-accept', 'sec-websocket-protocol', 'sec-websocket-extensions']) if (r.headers[h]) lines.push(h + ': ' + r.headers[h]);
      client.write(lines.join('\r\n') + '\r\n\r\n');
      if (first.length) client.write(first);
      if (head.length) other.write(head);
      other.on('error', () => client.destroy());
      other.on('close', () => client.destroy());
      client.on('close', () => other.destroy());
      client.pipe(other).pipe(client);
    });
    if (client) up.end(); else req.pipe(up);
  }
  const srv = http.createServer((req, res) => forward(req, res));
  srv.on('upgrade', (req, client, head) => {
    client.on('error', () => client.destroy());
    forward(req, null, client, head);
  });
  return srv;
}

function browserConnect(browserTargets, authorized, req, socket, head) {
  socket.on('error', () => socket.destroy());
  const target = browserTargets.get(req.url);
  const token = req.headers['x-vpsc-token'];
  if (req.headers.origin || (!target && req.url !== 'workbench:80') || !token || !authorized(token)) {
    return socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
  }
  if (target) {
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length) socket.unshift(head);
    target.emit('connection', socket);
    return;
  }
  const up = require('net').connect(3002, '127.0.0.1', () => {
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length) up.write(head);
    socket.pipe(up).pipe(socket);
  });
  up.on('error', () => socket.destroy());
  up.on('close', () => socket.destroy());
  socket.on('close', () => up.destroy());
}

module.exports = { browserConnect, services, sign, authorize, loadKey, hostOk, createGate };
