'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createCodeDriver } = require('../code-driver');

function bridge(t, failFirst = false, opts) {
  t.mock.method(require('node:crypto'), 'randomBytes', n => Buffer.alloc(n, 0xab));
  let server;
  t.mock.method(require('node:http'), 'createServer', handle => {
    server = Object.assign(new EventEmitter(), {
      handle, address: () => ({ port: 3344 }), close() {}, unref() {},
      listen(port, host, ready) {
        assert.equal(host, '127.0.0.1');
        if (failFirst) { failFirst = false; this.emit('error', Error('listen failed')); }
        else ready();
      },
    });
    return server;
  });
  const driver = createCodeDriver(opts);
  t.after(() => driver.close());
  const approvals = [];
  driver.registerPermHandler('s', p => { approvals.push(p); return { behavior: 'allow' }; });
  async function post(token, ...chunks) {
    const req = Object.assign(new EventEmitter(), {
      method: 'POST', url: '/code-perm', headers: { 'x-code-perm-token': token }, setTimeout() {},
    });
    const res = { setTimeout() {}, writeHead(code) { this.code = code; }, end() { this.ends = (this.ends || 0) + 1; } };
    await server.handle(req, res);
    for (const c of chunks) req.emit('data', Buffer.from(c));
    req.emit('end');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(res.ends, 1);
    return res.code;
  }
  return { driver, post, approvals, server: () => server };
}

test('权限桥按字节拒绝异常令牌，超量分块整单拒绝，不审批可解析的前缀', async t => {
  const b = bridge(t);
  await b.driver.ensurePermServer();
  const tok = 'ab'.repeat(24);
  const body = JSON.stringify({ sessionId: 's' });
  assert.equal(await b.post('é' + tok.slice(1), body), 403);
  assert.equal(await b.post('aa'.repeat(24), body), 403);
  assert.equal(await b.post(tok, body, Buffer.alloc(512 * 1024), 'more'), 413);
  assert.equal(await b.post(tok, '??'), 400);
  assert.equal(b.approvals.length, 0);
  assert.equal(await b.post(tok, body.padEnd(512 * 1024)), 200);
  assert.deepEqual(b.approvals, [{ sessionId: 's' }]);
});

test('权限桥可在启动失败后重试，只设置收包时限', async t => {
  const b = bridge(t, true);
  await assert.rejects(b.driver.ensurePermServer(), /listen failed/);
  assert.equal(await b.driver.ensurePermServer(), 'http://127.0.0.1:3344/code-perm');
  const srv = b.server();
  assert.ok(srv.headersTimeout > 0 && srv.headersTimeout <= srv.requestTimeout);
  assert.ok(srv.requestTimeout <= 60000);
  assert.ok(!srv.timeout);
});

function cli(t, cap = true) {
  const io = { killed: 0, code: 0 };
  const opts = {
    bins: { claude: process.execPath }, cliCaps: cap ? { claude: {} } : null,
    execFileSync: () => '1.0.0',
    spawn() {
      const p = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(), stderr: new EventEmitter(), kill() { io.killed++; },
      });
      setImmediate(() => {
        for (const d of io.out || []) p.stdout.emit('data', d);
        for (const d of io.err || []) p.stderr.emit('data', d);
        p.emit('close', io.code);
      });
      return p;
    },
  };
  io.driver = bridge(t, false, opts).driver;
  io.run = () => io.driver.runClaudeTurn({
    sessionId: 's', turnN: 1, executor: 'claude', cwd: __dirname, run: {}, promptText: 'hi',
    permMode: 'ask', permCap: { native: 'default' }, onText: s => { io.text = s; }, onSys: s => { io.message = s; },
  });
  return io;
}

const pieces = s => [...Buffer.from(s)].map(x => Buffer.of(x));
test('命令和工具探测接收跨块中文、错误行后无换行的末条 init', async t => {
  const io = cli(t, false);
  io.out = pieces('bad\r\n' + JSON.stringify({ type: 'system', subtype: 'init',
    tools: ['工具'], skills: [{ name: 'hello', description: '说明🔖' }] }));
  const r = await io.driver.probeClaudeCommands('claude', process.execPath, __dirname);
  assert.equal(r.commands[0].desc, '说明🔖');
  const tools = await io.driver.probeClaudeDefaultTools('claude', process.execPath);
  assert.deepEqual(tools.defaultTools, ['工具']);
  assert.equal(io.driver._t.activeProbeProcs.size, 0);
});

test('执行结果和报错跨块不损坏，超长行停止进程且不接收后续结果', async t => {
  const io = cli(t);
  io.out = pieces('{}\n{"type":"result","result":"执行成功💡"}');
  assert.equal((await io.run()).ok, true);
  assert.equal(io.text, '执行成功💡');
  io.code = 1;
  io.out = [];
  io.err = pieces('操作失败❌');
  assert.equal((await io.run()).errText, '操作失败❌');
  io.err = []; io.code = 0; io.text = null;
  io.out = [Buffer.alloc(16 * 1024 * 1024, 32), Buffer.from('x\n{"type":"result","result":"后续"}\n')];
  const res = await io.run();
  assert.equal(res.failed, true);
  assert.match(res.errText, /单行超过/);
  assert.equal(io.text, null);
  assert.equal(io.killed, 1);
  const patch = await io.driver.fetchClaudeContextBreakdown({ sessionId: 's', executor: 'claude', cwd: __dirname, expectedSid: 'sid' });
  assert.match(patch.ctxBreakdownReason, /过大/);
  assert.equal(io.driver._t.ctxProcs.size, 0);
});
