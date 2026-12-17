'use strict';
const { Duplex } = require('node:stream');

// 用双向流承载真实 Node HTTP 解析器；受限 CI 也能验证连续请求、CONNECT 和升级后首帧。
function pair() {
  class Endpoint extends Duplex {
    _read() {}
    _write(chunk, _, done) { this.peer.push(Buffer.from(chunk)); done(); }
    _final(done) { this.peer.push(null); done(); }
    setTimeout() { return this; }
    setKeepAlive() { return this; }
    setNoDelay() { return this; }
    ref() { return this; }
    unref() { return this; }
  }
  const a = new Endpoint(), b = new Endpoint();
  a.peer = b; b.peer = a;
  return [a, b];
}

function connect(server) {
  const [client, socket] = pair();
  server.emit('connection', socket);
  return client;
}
module.exports = { pair, connect };
