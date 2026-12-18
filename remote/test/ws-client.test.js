'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const tls = require('tls');
const https = require('https');
const crypto = require('crypto');
const { Duplex } = require('stream');
const { once } = require('events');
const connect = require('../ws-client.js');
const makeApp = require('../feishu-app.js');
const { encode, decode } = require('../feishu-frame.js');

async function fakeServer(t, upgrade) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-tls-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'flow'));
  // 测试双方使用本次生成的 TLS PSK，避免依赖外部 openssl 或持久测试私钥。
  const key = crypto.randomBytes(32);
  const options = { ciphers: 'PSK-AES128-GCM-SHA256', maxVersion: 'TLSv1.2' };
  const clientTLS = { ...options, rejectUnauthorized: false, pskCallback: () => ({ psk: key, identity: 'local-test' }) };
  const server = https.createServer({ ...options, pskCallback: (_socket, id) => id === 'local-test' ? key : null });
  const sockets = new Set();
  server.on('upgrade', (req, sock) => {
    sockets.add(sock); sock.on('error', () => {}); sock.once('close', () => sockets.delete(sock));
    const key = req.headers['sec-websocket-key'];
    assert.equal(req.headers.upgrade, 'websocket'); assert.equal(req.headers['sec-websocket-version'], '13');
    const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    const handshake = 'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n';
    upgrade(sock, handshake, req);
  });
  const agent = new https.Agent(clientTLS);
  let url;
  try {
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    url = 'wss://127.0.0.1:' + server.address().port + '/ws?service_id=17';
  } catch (e) {
    if (!['EPERM', 'EACCES'].includes(e.code)) throw e;
    // 禁止 listen 的测试沙箱：同一个 HTTPS 服务和客户端通过成对字节流做真实 TLS 握手。
    url = 'wss://localhost/ws?service_id=17';
    agent.createConnection = () => {
      function half() {
        return new Duplex({ read() {}, write(data, enc, cb) { this.peer.push(Buffer.from(data)); cb(); },
          final(cb) { this.peer.push(null); cb(); }, destroy(err, cb) { this.peer.push(null); cb(err); } });
      }
      const a = half(), b = half(); a.peer = b; b.peer = a;
      server.emit('connection', b);
      return tls.connect({ socket: a, ...clientTLS });
    };
  }
  t.after(() => { for (const s of sockets) s.destroy(); agent.destroy(); server.close(); });
  return { dir, agent, url };
}
function frame(op, data, fin = true) {
  data = Buffer.from(data);
  const header = Buffer.alloc(data.length < 126 ? 2 : 4);
  header[0] = (fin ? 128 : 0) | op; header[1] = data.length < 126 ? data.length : 126;
  if (header.length === 4) header.writeUInt16BE(data.length, 2);
  return Buffer.concat([header, data]);
}
function reader(sock, callback) {
  let buf = Buffer.alloc(0);
  sock.on('data', b => {
    buf = Buffer.concat([buf, b]);
    while (buf.length >= 2) {
      const op = buf[0] & 15, len = buf[1] & 127;
      const n = len === 126 ? 4 : len === 127 ? 10 : 2;
      if (buf.length < n + 4) break;
      assert.ok(buf[1] & 128, '客户端一律掩码');
      const size = n === 2 ? len : n === 4 ? buf.readUInt16BE(2) : Number(buf.readBigUInt64BE(2));
      if (buf.length < n + 4 + size) break;
      const payload = Buffer.from(buf.subarray(n + 4, n + 4 + size));
      for (let i = 0; i < size; i++) payload[i] ^= buf[n + (i % 4)];
      buf = buf.subarray(n + 4 + size);
      callback(op, payload);
    }
  });
}
test('本地 TLS 握手、掩码、TCP 拆包、WS 分片间 ping/pong、16/64 位长度和 close', { timeout: 10000 }, async t => {
  const got = [];
  let finish; const peerClosed = new Promise(resolve => { finish = resolve; });
  const server = await fakeServer(t, (sock, head) => {
    sock.write(head.slice(0, 40));
    sock.write(Buffer.concat([Buffer.from(head.slice(40)), frame(2, 'he', false), frame(9, 'ping'), frame(0, 'llo')]));
    reader(sock, (op, payload) => {
      got.push([op, payload]);
      if (op === 2 && payload.length === 65536) sock.write(frame(8, [3, 232]));
      if (op === 8) { sock.end(); finish(); }
    });
  });
  let client;
  await new Promise(resolve => {
    client = connect(server.url, { open() {}, message(msg) {
      assert.equal(msg.toString(), 'hello'); client.send(Buffer.alloc(126, 77)); client.send(Buffer.alloc(65536, 88));
    }, close: resolve }, server.agent);
  });
  await peerClosed;
  assert.deepEqual(got.map(([op, p]) => [op, p.length, p[0]]), [[10, 4, 112], [2, 126, 77], [2, 65536, 88], [8, 2, 3]]);
});
test('客户端拒绝伪造的握手摘要', { timeout: 10000 }, async t => {
  const server = await fakeServer(t, (sock, head) => sock.end(head.replace('Sec-WebSocket-Accept: ', 'Sec-WebSocket-Accept: wrong')));
  let opened = false;
  await new Promise(resolve => connect(server.url, { open() { opened = true; }, close: resolve }, server.agent));
  assert.equal(opened, false);
});
test('建应用向导测试真正的 TLS 和 WS 握手，成功立刻关闭，握手被拒不报成功', { timeout: 10000 }, async t => {
  let finish, rejectHandshake = false;
  const closed = new Promise(resolve => { finish = resolve; });
  const server = await fakeServer(t, (sock, head) => {
    if (rejectHandshake) return sock.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    reader(sock, op => { assert.equal(op, 8); sock.end(); finish(); });
    sock.write(head);
  });
  const app = makeApp({ CONF_DIR: server.dir, connect: (url, h) => connect(url, h, server.agent),
    fetch: async () => ({ ok: true, json: async () => ({ code: 0, data: { URL: server.url } }) }) });
  const testApp = () => app.configure({ id: 'test', appId: 'cli_test', secret: 'fake' });
  assert.deepEqual(await testApp(), { ok: true });
  await closed;
  rejectHandshake = true;
  await assert.rejects(testApp(), /飞书长连接失败/);
  assert.equal(app.status().configured, false);
  assert.equal(app.status().connected, false);
});
test('长连接收到真实形状的私聊事件，绑定后同一消息重投只派一次，控制帧和数据回执可区分', { timeout: 10000 }, async t => {
  let peer, app;
  const received = new (require('events').EventEmitter)();
  const server = await fakeServer(t, (sock, head) => {
    peer = sock;
    reader(sock, (op, payload) => {
      if (op === 2) received.emit('frame', decode(payload));
    });
    sock.write(head);
    received.emit('ready');
  });
  const texts = [], chats = [];
  app = makeApp({ CONF_DIR: server.dir, connect: (url, h) => connect(url, h, server.agent),
    chat: { async handle(_p, method, _q, body, who) {
      assert.equal(method, 'POST'); assert.equal(who, 'feishu');
      chats.push(await body()); return [200, { id: 'c1' }];
    } },
    fetch: async (url, opts) => {
      let result;
      if (url.endsWith('/endpoint')) result = { data: { URL: server.url } };
      else if (url.endsWith('/internal')) result = { tenant_access_token: 'test-token', expire: 7200 };
      else {
        assert.equal(opts.headers.authorization, 'Bearer test-token');
        const m = JSON.parse(opts.body); texts.push([m.receive_id, JSON.parse(m.content).text]);
      }
      return { ok: true, json: async () => ({ code: 0, ...result }) };
    } });
  t.after(() => app.stop());
  app.configure({ id: 'save', appId: 'cli_test', secret: 'fake' });
  const { code } = app.configure({ id: 'bind' });
  const ready = once(received, 'ready'); app.start(); await ready;
  async function exchange(f) {
    const result = once(received, 'frame');
    peer.write(frame(2, encode({ service: 17, ...f })));
    return (await result)[0];
  }
  const pong = await exchange({ method: 0, headers: { type: 'ping' } });
  assert.equal(pong.method, 0); assert.equal(pong.headers.type, 'pong');
  async function message(id, text) {
    const payload = Buffer.from(JSON.stringify({ schema: '2.0', header: { app_id: 'cli_test', event_id: 'e' + id, event_type: 'im.message.receive_v1' },
      event: { sender: { sender_type: 'user', sender_id: { open_id: 'me' } },
        message: { message_id: 'm' + id, chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text }) } } }));
    const ack = await exchange({ method: 1, logID: BigInt(id), headers: { type: 'event' }, payload });
    assert.equal(ack.logID, BigInt(id)); assert.deepEqual(JSON.parse(ack.payload), { code: 200 });
  }
  await message(1, '绑定 ' + code);
  await message(2, '检查首页'); await message(2, '检查首页');
  assert.deepEqual(chats.map(c => c.text), ['检查首页']);
  assert.deepEqual(texts, [['me', '绑定成功'], ['me', '已交给主控']]);
});
test('飞书断线重取 endpoint，按服务端间隔指数退避并封顶，拼包回同一帧', { timeout: 15000 }, async t => {
  const incoming = { header: { event_type: 'card.action.trigger' }, event: { operator: { open_id: 'stranger' } } };
  const original = { seqID: 42n, logID: 9007199254740997n, method: 1, service: 17,
    headers: { type: 'card', sum: '2', seq: '0', message_id: 'm' } };
  let ack, dials = 0, requests = 0;
  const server = await fakeServer(t, (sock, head) => {
    sock.write(head);
    if (++dials > 1) return sock.end();
    const msg = Buffer.from(JSON.stringify(incoming));
    for (const seq of [1, 0]) sock.write(frame(2, encode({ ...original, headers: { ...original.headers, seq: String(seq) },
      payload: seq ? msg.subarray(30) : msg.subarray(0, 30) })));
    reader(sock, (op, data) => { if (op === 2) { ack = decode(data); sock.end(); } });
  });
  let notify, retried = () => new Promise(resolve => { notify = resolve; });
  const app = makeApp({ CONF_DIR: server.dir, fetch: async (url, opts) => {
    requests++; assert.ok(url.endsWith('/callback/ws/endpoint')); assert.deepEqual(JSON.parse(opts.body), { AppID: 'cli_test', AppSecret: 'fake' });
    return { ok: true, json: async () => ({ code: 0, data: { URL: server.url, ClientConfig: { ReconnectInterval: 2, ReconnectNonce: 1 } } }) };
  }, connect: (u, h) => connect(u, h, server.agent), random: () => 0.5, later(fn, ms) { notify({ fn, ms }); return {}; } });
  t.after(() => app.stop());
  app.start(); assert.equal(requests, 0);
  let wait = retried();
  app.configure({ id: 'save', appId: 'cli_test', secret: 'fake' });
  for (const expected of [2500, 4500, 8500, 16500, 32500, 64500, 128500, 256500, 300000]) {
    const retry = await wait; assert.equal(retry.ms, expected); assert.equal(app.status().connected, false);
    if (expected < 300000) { wait = retried(); retry.fn(); }
  }
  assert.equal(dials, requests);
  const { payload, ...envelope } = ack;
  assert.deepEqual(envelope, original);
  assert.deepEqual(JSON.parse(payload), { code: 200 }, '陌生人的卡片回调只确认收帧，不回提示');
});
