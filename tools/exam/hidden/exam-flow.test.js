'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('报错分类区分执行者和计费方式', () => {
  const { classify } = require('../../../remote/flow-classify.js');
  assert.equal(classify('Your workspace is out of credits', { executor: 'codex' }), 'codex_quota');
  assert.equal(classify('Insufficient Balance', { executor: 'opencode', free: false }), 'pay');
  assert.equal(classify('Insufficient Balance', { executor: 'opencode', free: true }), 'free_limit');
  for (const s of [' ', 'TypeError: bad argument']) assert.equal(classify(s, { executor: 'codex' }), '');
});
test('截断保留未完单和最近八十单', t => {
  const HOME = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'exam-keep-'));
  const CONF_DIR = path.join(HOME, 'conf');
  fs.mkdirSync(CONF_DIR);
  t.after(() => fs.rmSync(HOME, { recursive: true, force: true, maxRetries: 3 }));
  const { keepList } = require('../../../remote/flow.js')({ HOME, CONF_DIR }, { noTimers: true })._t;
  const old = [{ id: 'a', status: 'awaiting' }, { id: 'b', status: 'running' }];
  const fresh = Array.from({ length: 100 }, (_, i) => ({ id: 'f' + i, status: 'applied' }));
  assert.deepEqual(keepList([...old, ...fresh]), [...old, ...fresh.slice(-80)]);
});
test('周报机制分组和不顺比例', () => {
  const { mechInit, mechAdd, mechText } = require('../../../remote/flow-usage.js')._t;
  const m = mechInit();
  for (const [id, pre, ctx, rounds, files] of [['a', true, true, 1, 1], ['b', true, false, 1, 1],
    ['c', false, false, 2, 1], ['d', false, false, 1, 0]]) {
    mechAdd(m, { id, pre, ctx, les: pre, rounds, files, status: files ? 'applied' : 'done' }, new Set(['b']));
  }
  assert.deepEqual(m.pre, { y: { n: 2, bad: 1 }, n: { n: 1, bad: 1 } });
  assert.deepEqual(m.les, m.pre);
  assert.deepEqual(m.ctx, { y: { n: 1, bad: 0 }, n: { n: 2, bad: 2 } });
  assert.ok(mechText(m).includes('预审 有 2 单不顺 50% / 没有 1 单 100%'));
});
test('原有 token 累加口径', t => {
  const CONF_DIR = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'exam-usage-'));
  t.after(() => fs.rmSync(CONF_DIR, { recursive: true, force: true }));
  const usage = require('../../../remote/flow-usage.js')({ CONF_DIR });
  const result = usage.addTokens({ in: 2, out: 1, cached: 3 }, { usage: { input_tokens: 5, output_tokens: 4, cached_input_tokens: 2 } });
  assert.deepEqual(result, { in: 7, out: 5, cached: 5 });
});
