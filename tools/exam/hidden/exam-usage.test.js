'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const usage = { input: 10, output: 4, cacheRead: 3, cacheWrite: 2 };

test('两种用量协议和分块合并', () => {
  const g = require('../../../remote/gateway-core.js'), a = g.blankUsage(), b = g.blankUsage();
  g.extractUsage({ usage: { prompt_tokens: 6, completion_tokens: 7 } }, a);
  assert.deepEqual(a, { input: 6, output: 7, cacheRead: 0, cacheWrite: 0 });
  assert.deepEqual(b, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  g.extractUsage({ message: { usage: { input_tokens: 10, cache_read_input_tokens: 3, cache_creation_input_tokens: 2 } } }, b);
  g.extractUsage({ usage: { output_tokens: 4 } }, b);
  assert.deepEqual(b, usage);
});
test('四项计价与未知价格', () => {
  const g = require('../../../remote/gateway-core.js');
  assert.deepEqual(g.charge(usage, { input: 1, output: 5, cacheRead: 2, cacheWrite: 7 }), { tokens: 19, amount: 0.00005 });
  assert.deepEqual(g.charge(usage), { tokens: 19, amount: null });
});
test('按上游和总计汇总', () => {
  const g = require('../../../remote/gateway-core.js'), s = g.summary();
  g.addRow(s, { ...usage, provider: 'a', amount: 2 });
  g.addRow(s, { ...usage, provider: 'b', amount: null });
  const fields = x => [x.requests, x.tokens, x.amount, x.priced];
  assert.deepEqual(fields(s), [2, 38, 2, 1]);
  assert.deepEqual(fields(s.providers.a), [1, 19, 2, 1]);
  assert.deepEqual(fields(s.providers.b), [1, 19, 0, 0]);
});
test('直连用量仍逐项累加', () => {
  const { addTokens } = require('../../../remote/flow-usage.js');
  const r = addTokens({ in: 1, out: 2, cached: 3 }, { usage: { input_tokens: 5, output_tokens: 4, cached_input_tokens: 2 } });
  assert.deepEqual(r, { in: 6, out: 6, cached: 5 });
});
