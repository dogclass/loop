'use strict';
const https = require('https');
const crypto = require('crypto');
const LIMIT = 4 << 20;
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

// HTTPS handles TLS verification and incremental HTTP parsing. No listener on the VPS.
module.exports = function connect(address, handlers, agent) {
  const url = new URL(address);
  if (url.protocol !== 'wss:' || url.username || url.password) throw Error('无效的长连接地址');
  url.protocol = 'https:';
  const key = crypto.randomBytes(16).toString('base64');
  const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
  const req = https.get(url, { agent, headers: { Upgrade: 'websocket', Connection: 'Upgrade',
    'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': key } });
  let socket, upgraded = false, closed = false, buffer = Buffer.alloc(0), chunks = [], total = 0;
  const timeout = setTimeout(abort, 15000);
  function abort() {
    if (closed) return;
    closed = true; clearTimeout(timeout);
    req.destroy(); socket?.destroy(); handlers.close();
  }
  function close(data = Buffer.from([3, 232])) {
    if (closed) return;
    if (!upgraded) return abort();
    try { sendFrame(8, data); } catch { return abort(); }
    closed = true;
    socket.end();
    const grace = setTimeout(() => socket.destroy(), 2000); grace.unref();
    socket.once('close', () => clearTimeout(grace));
    handlers.close();
  }
  function sendFrame(op, data) {
    if (!socket || closed || data.length > LIMIT || socket.writableLength > LIMIT) throw Error('长连接不可写');
    const len = data.length, ext = len < 126 ? 0 : len < 65536 ? 2 : 8;
    const frame = Buffer.alloc(6 + ext + len);
    frame[0] = 128 | op; frame[1] = 128 | (ext === 8 ? 127 : ext === 2 ? 126 : len);
    if (ext === 2) frame.writeUInt16BE(len, 2);
    if (ext === 8) frame.writeBigUInt64BE(BigInt(len), 2);
    const mask = crypto.randomBytes(4);
    mask.copy(frame, 2 + ext);
    for (let i = 0; i < len; i++) frame[6 + ext + i] = data[i] ^ mask[i % 4];
    socket.write(frame);
  }
  function read(chunk) {
    buffer = Buffer.concat([buffer, chunk]);
    while (!closed && buffer.length >= 2) {
      const fin = buffer[0] & 128, op = buffer[0] & 15;
      let len = buffer[1] & 127, pos = len === 127 ? 10 : len === 126 ? 4 : 2;
      if ((buffer[0] & 112) || (buffer[1] & 128) || (op >= 8 && (!fin || len > 125))) return abort();
      if (buffer.length < pos) return;
      if (pos === 10) len = Number(buffer.readBigUInt64BE(2));
      if (pos === 4) len = buffer.readUInt16BE(2);
      if (len > LIMIT) return abort();
      if (buffer.length < pos + len) return;
      const data = buffer.subarray(pos, pos + len);
      buffer = buffer.subarray(pos + len);
      if (op === 8) return len === 1 ? abort() : close(data);
      if (op === 9) { sendFrame(10, data); continue; }
      if (op === 10) continue;
      if (op !== (chunks.length ? 0 : 2) || (total += len) > LIMIT || chunks.length >= 4096) return abort();
      chunks.push(data);
      if (fin) { const msg = Buffer.concat(chunks, total); chunks = []; total = 0; handlers.message(msg); }
    }
  }
  req.on('error', abort).on('response', res => { res.destroy(); abort(); });
  req.on('upgrade', (res, sock, head) => {
    socket = sock;
    sock.on('error', abort).on('end', abort).on('close', abort);
    if (closed || res.statusCode !== 101 || res.headers['sec-websocket-accept'] !== accept ||
        res.headers.upgrade?.toLowerCase() !== 'websocket' || !res.headers.connection?.toLowerCase().split(/\s*,\s*/).includes('upgrade')) return abort();
    clearTimeout(timeout); upgraded = true; sock.setNoDelay(true);
    const consume = data => { try { read(data); } catch { abort(); } };
    sock.on('data', consume); handlers.open(); consume(head);
  });
  return { send: data => sendFrame(2, data), close };
};
