'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const usage = { input: 10, output: 4, cacheRead: 3, cacheWrite: 2 };

test('OpenAI 两路计量相互独立', () => {
  const g = require('../../../remote/gateway-core.js'), a = g.blankUsage(), b = g.blankUsage();
  g.extractUsage({ usage: { prompt_tokens: 6, completion_tokens: 7 } }, a);
  assert.deepEqual(a, { input: 6, output: 7, cacheRead: 0, cacheWrite: 0 });
  assert.deepEqual(b, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
});
test('Anthropic 分块补齐不覆盖缺项', () => {
  const g = require('../../../remote/gateway-core.js'), b = g.blankUsage();
  g.extractUsage({ message: { usage: { input_tokens: 10, cache_read_input_tokens: 3, cache_creation_input_tokens: 2 } } }, b);
  assert.deepEqual(b, { ...usage, output: 0 });
  g.extractUsage({ usage: { output_tokens: 4 } }, b);
  g.extractUsage({ type: 'message_stop' }, b);
  assert.deepEqual(b, usage);
});
test('四项价格按百万 token 折算', () => {
  const g = require('../../../remote/gateway-core.js');
  const { tokens, amount } = g.charge(usage, { input: 1, output: 5, cacheRead: 2, cacheWrite: 7 });
  assert.equal(tokens, 19);
  assert.ok(Number.isFinite(amount) && Math.abs(amount - 0.00005) < 1e-12);
});
test('价目缺失与明确零价不同', () => {
  const { charge } = require('../../../remote/gateway-core.js');
  assert.deepEqual(charge(usage), { tokens: 19, amount: null });
  assert.deepEqual(charge(usage, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }), { tokens: 19, amount: 0 });
});
test('网关不改变直连的余额分类', () => {
  const { classify } = require('../../../remote/flow-classify.js');
  assert.equal(classify('Insufficient Balance', { executor: 'opencode', free: false }), 'pay');
  assert.equal(classify('Insufficient Balance', { executor: 'opencode', free: true }), 'free_limit');
});
test('账号额度仍按执行者识别', () => {
  const { classify } = require('../../../remote/flow-classify.js');
  assert.equal(classify('Your workspace is out of credits', { executor: 'codex' }), 'codex_quota');
  assert.equal(classify('TypeError: bad argument', { executor: 'codex' }), '');
});
