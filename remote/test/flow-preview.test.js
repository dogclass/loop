'use strict';
const test = require('node:test');
const assert = require('node:assert');
const preview = require('../flow-preview.js');

const row = (model, secs, cost, more = {}) => ({ kind: 'job', model, secs, cost, endedAt: 1, ...more });

test('估算：同模型已结束的单取 25%–75% 分位，分钟至少 1', () => {
  const rows = [row('m', 60, 0.1), row('m', 120, 0.2), row('m', 300, 0.3), row('m', 600, 0.5), row('m', 900, 0.9), row('x', 9999, 99)];
  const e = preview.estimate(rows, 'm');
  assert.strictEqual(e.n, 5);
  assert.deepStrictEqual(e.mins, [2, 10]);
  assert.deepStrictEqual(e.cost, [0.2, 0.5]);
  assert.deepStrictEqual(preview.estimate([row('m', 10, 0), row('m', 20, 0), row('m', 30, 0)], 'm').mins, [1, 1]);
});

test('估算：样本不足 3 张、没结束、对话记录都不算；花费缺了只给时长', () => {
  const few = preview.estimate([row('m', 60, 0.1), row('m', 60, 0.1), row('m', 60, 0.1, { endedAt: 0 }), row('m', 60, 0.1, { kind: 'chat' })], 'm');
  assert.deepStrictEqual(few, { n: 2, why: '同类单不足 3 张，暂不估' });
  const noCost = preview.estimate([row('m', 60, null), row('m', 120, null), row('m', 180, undefined)], 'm');
  assert.ok(noCost.mins && !noCost.cost);
});

test('预览：用真挑模型逻辑，但不调分档小模型、不动学习档位', async () => {
  const calls = { size: 0, learn: 0, history: [] };
  const list = [{ id: 'deepseek/deepseek-flash' }, { id: 'opencode/mini-free' }];
  const picker = require('../flow-model.js')({ models: async () => ({ list }), getCfg: () => ({}),
    size: async () => { calls.size++; return { level: 'light', cls: 'x', why: '分档' }; }, // 被调用的话会判成轻档
    learn: async () => { calls.learn++; return null; } });
  const rows = [1, 2, 3].map((i) => row('deepseek/deepseek-flash', i * 60, i / 10));
  const run = preview({ picker, history: async (cls) => { calls.history.push(cls); return rows; } });
  const r = await run({ executor: 'opencode', cwd: '/home/dev/work/a', mode: 'write', prompt: '改'.repeat(3500) });
  assert.deepStrictEqual([r.model, r.level, r.auto], ['deepseek/deepseek-flash', 'heavy', true]);
  assert.deepStrictEqual([calls.size, calls.learn], [0, 0]);
  assert.strictEqual(calls.history.length, 1);
  assert.deepStrictEqual(r.estimate, { n: 3, mins: [2, 3], cost: [0.15, 0.25] });
  const pinned = await run({ executor: 'opencode', cwd: '/home/dev/work/a', mode: 'read', prompt: '查', model: 'deepseek/deepseek-flash' });
  assert.deepStrictEqual([pinned.auto, pinned.estimate], [false, undefined], '指定模型不估');
  await picker.pick({ executor: 'opencode', cwd: '/home/dev/work/a', mode: 'write', prompt: '改' }, { role: 'job' });
  assert.deepStrictEqual([calls.size, calls.learn], [1, 1], '对照：真派单会调分档和学习');
  const broken = preview({ picker, history: async () => { throw new Error('坏了'); } });
  assert.deepStrictEqual((await broken({ executor: 'opencode', cwd: '/home/dev/work/a', mode: 'write', prompt: '改' })).estimate, { n: 0, why: '账本读不到，暂不估' });
});

test('预览带上「长任务」勾选：固定模型配了长任务强度就显示持续', async () => {
  const list = [{ id: 'gpt-6.3-astra', name: 'GPT-6.3-Astra', desc: 'Our most capable and intuitive model.', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'persistent'] },
    { id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol', desc: 'Fast, go-to model for coding and everyday work.', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] }];
  const picker = require('../flow-model.js')({ models: async () => ({ list }), getCfg: () => ({ autoModel: { top: { codex: { model: 'gpt-6.3-astra', effort: 'max' } } } }) });
  const run = preview({ picker, history: async () => [] });
  const b = { executor: 'codex', cwd: '/home/dev/work/a', mode: 'write', prompt: '迁移', level: 'mid' };
  assert.deepStrictEqual([(await run(b)).model, (await run(b)).effort], ['gpt-6.2-sol', 'medium']);
  const long = await run({ ...b, long: true });
  assert.deepStrictEqual([long.model, long.effort], ['gpt-6.3-astra', 'persistent']);
});
