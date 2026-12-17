'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const shim = require.resolve('../abort-timeout.js');
const old = Number(process.versions.node.split('.')[0]) < 20;

test('AbortSignal.timeout 规避：到点以 TimeoutError 取消，计时器不维持事件循环；Node 20 起不动原生实现', async () => {
  require('../abort-timeout.js');
  assert.equal(Boolean(AbortSignal.timeout.vpscPatched), old);
  const s = AbortSignal.timeout(20);
  const hold = setTimeout(() => {}, 5000); // 信号的计时器不维持事件循环，等它时测试自己撑着
  await new Promise((resolve) => s.addEventListener('abort', resolve, { once: true }));
  clearTimeout(hold);
  assert.equal(s.reason.name, 'TimeoutError');
  // 长计时器不该让进程等它：子进程建好 60 秒的信号后应立刻退出
  const started = Date.now();
  const r = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(shim)}); AbortSignal.timeout(60000); setTimeout(() => {}, 10);`], { timeout: 20000 });
  assert.equal(r.status, 0);
  assert.ok(Date.now() - started < 10000);
});
