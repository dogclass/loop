'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { reap } = require('../account-reap.js');

test('登录后转达清理：带令牌发给本机服务，结果翻成一句话；没令牌、服务不在都不抛错', async (t) => {
  const conf = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-reap-conf-'));
  t.after(() => fs.rmSync(conf, { recursive: true, force: true }));
  assert.match(await reap({ tool: 'codex', slot: 'p4', confDir: conf }), /没读到控制台令牌/);
  fs.writeFileSync(path.join(conf, 'token'), 'fixture-token\n');

  const seen = [], replies = [[200, { stopped: 3, forced: 1 }], [200, { stopped: 0 }], [200, { busy: '工作流单 j1正在使用此账号，没有关进程', stopped: 0 }],
    [409, { error: '账号不存在' }], [500, 'oops']];
  const srv = http.createServer((req, res) => {
    let b = ''; req.on('data', (d) => { b += d; });
    req.on('end', () => {
      seen.push([req.method, req.url, req.headers['x-vpsc-token'], JSON.parse(b)]);
      const [code, body] = replies.shift();
      res.writeHead(code); res.end(typeof body === 'string' ? body : JSON.stringify(body));
    });
  });
  let port, closed = false;
  try {
    await new Promise((resolve, reject) => { srv.once('error', reject); srv.listen(0, '127.0.0.1', resolve); });
    port = srv.address().port;
  } catch (e) {
    if (e.code !== 'EPERM') throw e;
    // 受限 Linux 不准监听 TCP。保留真实 HTTP 编解码、令牌、状态码和断连错误。
    const request = http.request, { connect, pair } = require('./fixtures/http-wire.js');
    port = 19201;
    t.mock.method(http, 'request', (opts, cb) => {
      assert.equal(opts.host, '127.0.0.1'); assert.equal(opts.port, port);
      return request({ ...opts, createConnection() {
        if (!closed) return connect(srv);
        const [client] = pair();
        process.nextTick(() => client.destroy(Error('连接已关闭'))); return client;
      } }, cb);
    });
  }
  const call = () => reap({ tool: 'codex', slot: 'p4', confDir: conf, port });
  assert.equal(await call(), '已关掉这个号残留的 3 个后台进程。');
  assert.equal(await call(), '这个号没有残留的后台进程。');
  assert.match(await call(), /j1.*没有关进程/);
  assert.match(await call(), /没成功：账号不存在/);
  assert.match(await call(), /没成功：HTTP 500/);
  assert.deepEqual(seen[0], ['POST', '/ai/account-reap', 'fixture-token', { tool: 'codex', slot: 'p4' }]);
  closed = true;
  if (srv.listening) await new Promise((r) => srv.close(r));
  assert.match(await call(), /清理旧进程没成功/);
});
