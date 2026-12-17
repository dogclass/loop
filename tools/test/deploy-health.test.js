'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { probeAgent, healthScript } = require('../deploy.js');

const token = 'ad'.repeat(24), build = 'bc'.repeat(32), pid = 708;
const old = "if (p === '/ping') return send(res, 200, { t: Date.now() });";
const read = name => name.endsWith('agent.js') ? old : token + '\n';

test('体检要求已认证的 200、当前主进程、入口摘要和有效时间', async () => {
  let params;
  const run = (body, status = 200, expected = build) => probeAgent(pid, expected, {
    read, request: async (url, opts) => {
      params = { url, opts };
      return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
    },
  });
  const ping = { pid, build, t: Date.now() };
  assert.equal(await run(ping), '');
  assert.equal(params.opts.headers['x-vpsc-token'], token);
  assert.equal(params.url, 'http://127.0.0.1:7690/ping');
  assert.equal(params.opts.redirect, 'error');
  assert.ok(params.opts.signal);
  for (const status of [301, 401, 403, 500]) assert.equal(await run(ping, status), 'HTTP ' + status);
  assert.match(await run({ ...ping, pid: pid + 1 }), /主进程/);
  assert.match(await run({ ...ping, build: 'a'.repeat(64) }), /版本/);
  assert.match(await run({ ...ping, t: 1 }), /时间/);
  assert.match(await run('x'.repeat(1025)), /过大/);
  assert.match(await run('<html>'), /无效/);
  assert.match(await run({ t: ping.t }), /主进程/);
  assert.equal(await run({ t: ping.t }, 200, ''), '', '回退到旧版才接受旧接口');
  assert.match(await run(ping, 200, ''), /版本/);
});

test('探测脚本和错误消息不携带主令牌，入参只接受摘要', async () => {
  const script = healthScript(build);
  assert.ok(!script.includes(token));
  assert.ok(script.includes(build) && script.includes('MainPID'));
  assert.ok(script.includes('/usr/bin/node') && script.includes('$HOME/vps-console/node22/bin/node'));
  assert.ok(script.includes('"$runtime" - "$pid"'));
  assert.throws(() => healthScript('no'), /格式/);
  const result = await probeAgent(pid, build, { read, request: async () => { throw Error(token); } });
  assert.ok(result && !result.includes(token));
  assert.match(await probeAgent(0, build, { read, request: assert.fail }), /主进程/);
});
