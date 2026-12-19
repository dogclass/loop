'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { waitFor } = require('./helpers/wait-for.js');

test('waitFor：同步或异步条件立即成立时直接返回值', async () => {
  assert.equal(await waitFor(() => 'ok'), 'ok');
  assert.deepEqual(await waitFor(async () => ({ ready: true })), { ready: true });
});

test('waitFor：轮询直到条件成立并尽快返回结果', async () => {
  let n = 0;
  const syncRes = await waitFor(() => (++n >= 3 ? n : null), { timeout: 2000, step: 5 });
  assert.equal(syncRes, 3);

  let ready = false;
  const timer = setTimeout(() => { ready = true; }, 15);
  try {
    const asyncRes = await waitFor(async () => (ready ? 'done' : ''), { timeout: 2000, step: 5 });
    assert.equal(asyncRes, 'done');
  } finally {
    clearTimeout(timer);
  }
});

test('waitFor：超时后抛出指定错误信息（字符串、选项对象与函数）', async () => {
  await assert.rejects(waitFor(() => false, { timeout: 25, step: 5 }), /等待条件成立超时/);
  await assert.rejects(waitFor(() => false, { timeout: 25, step: 5, message: '状态未就绪' }), /状态未就绪/);
  let count = 0;
  await assert.rejects(
    waitFor(() => { count++; return false; }, { timeout: 25, step: 5, message: () => `尝试 ${count} 次仍未成立` }),
    /尝试 \d+ 次仍未成立/,
  );
  await assert.rejects(waitFor(() => false, { timeout: 0, message: '零超时立即失败' }), /零超时立即失败/);
});

test('waitFor：条件函数抛错时立即透传错误，不继续重试', async () => {
  let calls = 0;
  await assert.rejects(
    waitFor(async () => { calls++; throw new Error('条件异常'); }, { timeout: 2000, step: 5 }),
    /条件异常/,
  );
  assert.equal(calls, 1);
});
