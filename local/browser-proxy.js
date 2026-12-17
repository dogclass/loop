'use strict';
const http = require('http');

// 浏览器端口由本机 HTTP 服务持有。到 VPS 的下一跳只通需要 agent 令牌的 CONNECT，
// 不在本机留下能绕过 cookie 直接接入 ttyd / 桌面的 TCP 转发口。
module.exports = function browserProxy({ port, service, auth, uiPort, wbPort, upstream, issueTicket }) {
  const hosts = [auth.hostname, '127.0.0.1', 'localhost'].map((h) => h + ':' + port);
  const embeds = [uiPort, ...(service === 'ttyd' ? [wbPort] : [])].map((p) => 'http://' + auth.hostname + ':' + p);
  const connections = new Set();
  function status(req) {
    if (!hosts.includes(req.headers.host) || !/^\/(?!\/)/.test(req.url)) return 403;
    const site = req.headers['sec-fetch-site'], origin = req.headers.origin;
    const same = 'http://' + req.headers.host;
    if (origin && origin !== same) return 403;
    if (site && !['same-origin', 'none'].includes(site)) {
      // 跨端口仅允许控制台和工作台嵌入子页面。升级握手与子页面内的读写必须来自该端口自身。
      let ref;
      try { ref = new URL(req.headers.referer).origin; } catch { return 403; }
      if (site !== 'same-site' || req.method !== 'GET' || req.headers.upgrade || req.headers['sec-fetch-mode'] !== 'navigate' || !embeds.includes(ref)) return 403;
    }
    if (!auth.authorized(req)) return 401;
    return upstream() ? 0 : 503;
  }

  // 每个 Keep-Alive 请求都重新认证；只有收到真正的 101 才允许两端直接传输字节。
  const agent = new http.Agent({ keepAlive: true, maxFreeSockets: 4 });
  agent.createConnection = (_opts, cb) => {
    const target = upstream();
    if (!target) { cb(new Error('隧道未连接')); return; }
    const connect = http.request({ host: '127.0.0.1', port: target.port, agent: false, method: 'CONNECT', path: service + ':80',
      headers: { 'x-vpsc-token': target.token }, timeout: 10000 });
    connect.on('timeout', () => connect.destroy(new Error('通道连接超时')));
    connect.on('error', cb);
    connect.on('connect', (r, socket, head) => {
      if (r.statusCode !== 200 || head.length || upstream()?.remote !== target.remote) {
        socket.destroy(); cb(new Error('无法连接浏览器通道，请确认 VPS 端已更新')); return;
      }
      socket.setTimeout(0);
      cb(null, socket);
    });
    connect.end();
  };
  const gatePort = { ttyd: 7681, stream: 6081, novnc: 6080 }[service];
  const cookieName = 'vpsc_gate_' + gatePort;
  // 会话值「到期毫秒.随机.签名」，到期时间是明文（见 remote/gate.js sign()）
  const sessionLeft = (c) => (c ? Number(String(c).slice(cookieName.length + 1).split('.')[0]) || 0 : 0) - Date.now();
  let held = null, heldWait = null; // { remote, cookie }：本代理自己换的门卫会话，换服务器就作废
  function heldSession() {
    const remote = upstream()?.remote;
    if (held && held.remote === remote && sessionLeft(held.cookie) > 120e3) return Promise.resolve(held.cookie);
    if (heldWait) return heldWait;
    heldWait = (async () => {
      const ticket = await issueTicket(service);
      const cookie = await new Promise((resolve, reject) => {
        const r = http.request({ hostname: '127.0.0.1', port, path: '/?vt=' + encodeURIComponent(ticket), method: 'GET', headers: { host: '127.0.0.1:' + port }, agent }, (res) => {
          res.resume();
          const c = res.statusCode === 302 && res.headers['set-cookie']?.find((s) => s.startsWith(cookieName + '='));
          if (c) resolve(c.split(';')[0]); else reject(new Error('门卫没给会话（' + res.statusCode + '）'));
        });
        r.on('error', reject);
        r.end();
      });
      if (upstream()?.remote !== remote) throw new Error('服务器换了');
      held = { remote, cookie };
      return cookie;
    })().finally(() => { heldWait = null; });
    return heldWait;
  }
  async function request(req, res, sock, head) {
    const reject = (code) => {
      if (sock) sock.end('HTTP/1.1 ' + code + ' ' + http.STATUS_CODES[code] + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      else { res.writeHead(code, { 'cache-control': 'no-store' }); res.end(http.STATUS_CODES[code]); }
    };
    const code = status(req);
    if (code) return reject(code);
    if (sock && (req.method !== 'GET' || req.headers.upgrade?.toLowerCase() !== 'websocket')) return reject(400);
    let path = req.url;
    const bootstrap = gatePort && path.startsWith('/_vpsc/open/');
    if (bootstrap) {
      if (sock || req.method !== 'GET') return reject(403);
      const dest = path.slice('/_vpsc/open'.length);
      if (!/^\/(?!\/)/.test(dest) || /[\\#\s]/.test(dest)) return reject(403);
      const url = new URL(dest, 'http://localhost');
      if (url.origin !== 'http://localhost' || url.pathname.startsWith('//')) return reject(403);
      const before = upstream();
      try {
        const ticket = await issueTicket(service);
        if (!ticket || before.remote !== upstream()?.remote || !auth.authorized(req)) return reject(503);
        url.searchParams.set('vt', ticket);
        path = url.pathname + url.search;
      } catch (e) {
        res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(e.status === 404 ? '服务端尚不支持门卫票据，请更新 VPS 服务端' : '获取门卫票据失败：' + e.message);
      }
    }
    const headers = { ...req.headers, host: '127.0.0.1:' + port };
    if (headers.origin) headers.origin = 'http://' + headers.host;
    // 上游应用有自己的 Authorization（工作台）。本机的 cookie 和脚本令牌绝不交给上游。
    for (const h of ['cookie', 'referer', 'x-vpsc-caller', 'x-vpsc-token', 'proxy-authorization', 'proxy-connection', 'connection', 'upgrade']) delete headers[h];
    let cookie = gatePort && (req.headers.cookie || '').split(';').map((s) => s.trim()).find((s) => s.startsWith(cookieName + '='));
    // 浏览器的门卫会话 30 分钟过期；终端 / 视频断线重连（WebSocket）不经过入口页，拿不到新票。
    // 浏览器已经过了本机认证（上面 status()），没票或快过期就用本代理自己换的会话，重连不用重新打开页面。
    if (gatePort && !bootstrap && sessionLeft(cookie) < 60e3) {
      try { cookie = await heldSession(); } catch { /* 换不到就照原样转，门卫回 403 */ }
      if (sock ? sock.destroyed : res.destroyed) return;
    }
    if (cookie) headers.cookie = cookie;
    if (sock) { headers.connection = 'Upgrade'; headers.upgrade = 'websocket'; }
    const up = http.request({ hostname: '127.0.0.1', port, path, method: req.method, headers, agent });
    const downstream = sock || res;
    downstream.once('close', () => up.destroy());
    up.on('error', () => {
      if (downstream.destroyed) return;
      if (res?.headersSent) res.destroy(); else reject(502);
    });
    up.on('response', (r) => {
      if (sock) { r.destroy(); return reject(r.statusCode === 403 ? 403 : 502); }
      const h = { ...r.headers };
      delete h['set-cookie'];
      if (bootstrap && r.statusCode === 302) {
        const entry = r.headers['set-cookie']?.find((s) => s.startsWith(cookieName + '='));
        if (entry) h['set-cookie'] = entry;
      }
      // Selkies 只认识隧道内的回环地址；浏览器应只允许当前安装的控制台嵌入它，保留 CSP 的其他指令。
      if (service === 'stream' && h['content-security-policy']) {
        h['content-security-policy'] = h['content-security-policy'].replace(/(^|[;,]\s*)(frame-ancestors\s+[^;,]*)/gi,
          (_, sep, directive) => sep + directive.replace(/http:\/\/127\.0\.0\.1:\*(?=\s|$)/g, embeds[0]));
      }
      res.writeHead(r.statusCode, h);
      r.on('error', () => res.destroy());
      r.pipe(res);
    });
    up.on('upgrade', (r, other, first) => {
      if (!sock || sock.destroyed) { other.destroy(); return; }
      if (r.statusCode !== 101 || r.headers.upgrade?.toLowerCase() !== 'websocket') { other.destroy(); return reject(502); }
      const h = ['HTTP/1.1 101 Switching Protocols', 'Connection: Upgrade', 'Upgrade: websocket'];
      for (const k of ['sec-websocket-accept', 'sec-websocket-protocol', 'sec-websocket-extensions']) if (r.headers[k]) h.push(k + ': ' + r.headers[k]);
      sock.write(h.join('\r\n') + '\r\n\r\n');
      if (first.length) sock.write(first);
      if (head.length) other.write(head);
      sock.on('close', () => other.destroy());
      other.on('close', () => sock.destroy());
      other.on('error', () => sock.destroy());
      sock.pipe(other).pipe(sock);
    });
    if (sock) up.end(); else req.pipe(up);
  }
  // request 是异步的：意外出错不能变成未处理的 Promise 拒绝（Node 会直接退出整个控制台）
  const fail = (res, sock) => () => { if (sock) sock.destroy(); else if (res.headersSent) res.destroy(); else { res.writeHead(502); res.end(); } };
  const server = http.createServer((req, res) => request(req, res, null, null).catch(fail(res, null)));
  server.on('upgrade', (req, sock, head) => request(req, null, sock, head).catch(fail(null, sock)));
  server.on('connection', (s) => {
    connections.add(s);
    s.on('close', () => connections.delete(s));
    s.on('error', () => s.destroy());
  });
  return { server, disconnect() { held = null; for (const s of connections) s.destroy(); agent.destroy(); } };
};
