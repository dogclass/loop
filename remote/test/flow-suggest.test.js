'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const s = require('../flow-suggest.js');

test('队形建议：只读 / 小改直接派 OpenCode，很长或重构给 Codex，一般写单走验收先行', () => {
  const t = (mode, prompt) => s.suggest({ mode, prompt });
  assert.deepEqual(t('read', '看看这个函数为什么慢'), { team: 'opencode', why: '只读分析' });
  assert.deepEqual(t('write', '把首页标题的错别字改掉'), { team: 'opencode', why: '一两行小改' });
  assert.deepEqual(t('write', '把 foo 重命名为 bar'), { team: 'opencode', why: '一两行小改' });
  assert.equal(t('write', '错别字' + '很长的说明'.repeat(60)).team, 'accept', '说明太长就不算小改');
  assert.deepEqual(t('write', '重构评分队列，拆成独立模块'), { team: 'codex', why: '重构 / 跨模块' });
  assert.deepEqual(t('write', 'x'.repeat(3001)), { team: 'codex', why: '需求很长' });
  assert.deepEqual(t('write', '给周小结加一段统计：每个执行者的平均耗时'), { team: 'accept', why: '一般写单' });
  assert.equal(t(undefined, '').team, 'opencode');
});

test('实际队形：内置验收先行 / 别的流程 / 直接派的执行者', () => {
  assert.equal(s.actualOf({ pipeId: 'b-accept' }), 'accept');
  assert.equal(s.actualOf({ pipeId: 'p123' }), 'pipe');
  assert.equal(s.actualOf({ executor: 'codex' }), 'codex');
  assert.equal(s.teamName('cursor', { cursor: 'Cursor' }), '直接派 Cursor');
  assert.equal(s.teamName('pipe'), '别的流程');
});

test('周小结：一致几张，不一致按「建议 → 实际」分组，没记录不写', () => {
  const x = s.sugInit();
  assert.equal(s.sugText(x), '');
  s.sugAdd(x, { team: 'accept', actual: 'accept' });
  s.sugAdd(x, { team: 'accept', actual: 'opencode' });
  s.sugAdd(x, { team: 'accept', actual: 'opencode' });
  s.sugAdd(x, { team: 'opencode', actual: 'codex' });
  assert.equal(s.sugText(x, { opencode: 'OpenCode', codex: 'Codex' }),
    '队形建议 4 张（和实际一致 1；建议验收先行、实际直接派 OpenCode 2 张、建议直接派 OpenCode、实际直接派 Codex 1 张）');
});
