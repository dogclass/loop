'use strict';
// N2 ④-1：Claude 一键安装走官方原生安装（不用 Node.js）；装不上说清原因、给 npm 后备；配了代理就走代理
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const { installClaude } = require('../../local/node-console.js');

function fakePs({ code = 0, out = '', err = '', hang = false } = {}) {
  const calls = [];
  const run = (bin, args, opts) => {
    const p = new EventEmitter();
    p.stdout = new EventEmitter(); p.stderr = new EventEmitter();
    p.kill = () => setImmediate(() => p.emit('close', null));
    calls.push({ bin, args, opts });
    if (!hang) setImmediate(() => { if (out) p.stdout.emit('data', out); if (err) p.stderr.emit('data', err); p.emit('close', code); });
    return p;
  };
  return { run, calls };
}
const script = (c) => Buffer.from(c.args[c.args.indexOf('-EncodedCommand') + 1], 'base64').toString('utf16le');

test('跑的是官方安装命令，不经 npm；成功就是成功', async () => {
  const ps = fakePs();
  assert.deepEqual(await installClaude({ run: ps.run, os: 'win32' }), { ok: true });
  const s = script(ps.calls[0]);
  assert.match(s, /irm https:\/\/claude\.ai\/install\.ps1 \| iex/);
  assert.doesNotMatch(s, /npm/);
  assert.ok(ps.calls[0].args.includes('-NonInteractive'));
  assert.equal(ps.calls[0].opts.env.LOOP_PROXY, undefined, '没配代理就不带');
});

test('配了代理：传给安装程序', async () => {
  const ps = fakePs();
  await installClaude({ run: ps.run, os: 'win32', proxy: 'http://127.0.0.1:7890' });
  assert.equal(ps.calls[0].opts.env.LOOP_PROXY, 'http://127.0.0.1:7890');
  assert.equal(ps.calls[0].opts.env.HTTPS_PROXY, 'http://127.0.0.1:7890');
  assert.match(script(ps.calls[0]), /DefaultWebProxy/);
});

test('连不上官网：说人话，给 npm 后备；别的错误带最后一行', async () => {
  const net = await installClaude({ run: fakePs({ code: 1, err: 'irm : The remote name could not be resolved: \'claude.ai\'\r\n' }).run, os: 'win32' });
  assert.equal(net.ok, false);
  assert.match(net.error, /连不上 Claude 官网/);
  assert.equal(net.hint, 'npm');
  const other = await installClaude({ run: fakePs({ code: 1, out: 'Downloading...\nInstallation failed: disk full\n' }).run, os: 'win32' });
  assert.match(other.error, /没装成功：Installation failed: disk full/);
});

test('装太久就停下；同时只装一个；不是 Windows 不装', async () => {
  const ps = fakePs({ hang: true });
  const slow = installClaude({ run: ps.run, os: 'win32', timeoutMs: 20 });
  await assert.rejects(installClaude({ run: fakePs().run, os: 'win32' }), /已经在装了/);
  const r = await slow;
  assert.match(r.error, /15 分钟还没装完/);
  await assert.rejects(installClaude({ run: fakePs().run, os: 'linux' }), /只在 Windows 上/);
  assert.deepEqual(await installClaude({ run: fakePs().run, os: 'win32' }), { ok: true }, '装完能再装');
});
