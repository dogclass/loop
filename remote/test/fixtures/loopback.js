'use strict';
// 能监听回环就照常用；受限环境（EPERM / EACCES）只把 socket 换成内存管道，两端仍是同样的 HTTP 服务和解析器。
// 和 gateway.test.js 的 localTransport 同一个思路，这里额外支持 http.request(options, cb) 写法。
const http = require('node:http');
const wire = require('./http-wire.js');

async function loopback(t) {
  const probe = http.createServer();
  try {
    await new Promise((ok, no) => probe.once('error', no).listen(0, '127.0.0.1', ok));
    await new Promise(r => probe.close(r));
    return 'real';
  } catch (e) { if (!['EPERM', 'EACCES'].includes(e.code)) throw e; }
  const servers = new Map();
  let next = 30000;
  t.mock.method(http.Server.prototype, 'listen', function (port, host, cb) {
    if (typeof host === 'function') { cb = host; host = '127.0.0.1'; }
    const n = next++;
    servers.set(n, this);
    const pipes = this.vpscPipes = new Set();
    this.address = () => ({ port: n, address: host || '127.0.0.1' });
    this.closeAllConnections = () => { for (const s of pipes) s.destroy(); pipes.clear(); };
    this.close = function (done) { servers.delete(n); this.closeAllConnections(); process.nextTick(() => { this.emit('close'); if (done) done(); }); return this; };
    if (cb) this.once('listening', cb);
    process.nextTick(() => this.emit('listening'));
    return this;
  });
  const request = http.request;
  t.mock.method(http, 'request', (a, b, c) => {
    const options = typeof a === 'string' || a instanceof URL ? { ...(typeof b === 'object' ? b : {}) } : { ...a };
    const cb = typeof b === 'function' ? b : c;
    const port = typeof a === 'string' || a instanceof URL ? Number(new URL(a).port) : Number(options.port);
    const server = servers.get(port);
    if (!server) return request(a, b, c); // 不是测试里起的服务（如故意连不上的上游）：照原样发，让它自己失败
    const go = { ...options, createConnection() {
      const [client, socket] = wire.pair();
      for (const end of [client, socket]) end.once('close', () => {
        if (!end.peer.destroyed && !end.peer.readableEnded) end.peer.push(null);
      });
      server.vpscPipes.add(client); server.vpscPipes.add(socket);
      server.emit('connection', socket);
      return client;
    } };
    return typeof a === 'string' || a instanceof URL ? request(a, go, cb) : request(go, cb);
  });
  return 'piped';
}

// fetch（undici）不走 http.request，受限环境里换成这个：和 flow-gateway.js 的 request 同样的入参和出错方式
function jsonCall(method, route, headers, body, port) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: route, method, headers }, res => {
      let s = '';
      res.setEncoding('utf8');
      res.on('data', d => { s += d; });
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) return reject(Object.assign(Error('网关请求失败'), { status: res.statusCode }));
        try { resolve(JSON.parse(s)); } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.end(body === undefined || body === null ? undefined : JSON.stringify(body));
  });
}

// 手机页和接力都通过 fetch 访问测试云端。只有本机无法监听时才让它走上面的内存 HTTP。
async function loopbackFetch(t) {
  if (await loopback(t) === 'real') return;
  const { once } = require('node:events');
  const { Readable } = require('node:stream');
  t.mock.method(globalThis, 'fetch', async (url, { method, headers, body, signal } = {}) => {
    if (new URL(url).hostname !== '127.0.0.1') throw Error('测试仅支持本机地址');
    const req = http.request(url, { method, headers: { ...headers, connection: 'close' }, signal });
    const response = once(req, 'response');
    req.end(body);
    const [res] = await response;
    return new Response(res.statusCode === 204 ? null : Readable.toWeb(res), { status: res.statusCode, headers: res.headers });
  });
}

module.exports = { loopback, jsonCall, loopbackFetch };
