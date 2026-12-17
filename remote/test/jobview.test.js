'use strict';
const test = require('node:test');
const assert = require('node:assert');
const jv = require('../../local/public/jobview.js');

test('结论句：状态说人话 + 回复第一段去掉 Markdown，失败时用错误原因', () => {
  const answer = '## 结果\n\n**改好了**：`flow.js` 加了 [检查](http://x)。\n- 第二行\n\n后面的段落不要';
  assert.deepStrictEqual(jv.jvVerdict({ status: 'awaiting', answer }), { head: '等你批准', text: '改好了：flow.js 加了 检查。 第二行', from: 'answer' });
  assert.deepStrictEqual(jv.jvVerdict({ status: 'failed', answer: '做了一半', error: '验收没过（退出码 1）' }), { head: '没做成', text: '验收没过（退出码 1）', from: 'error' });
  assert.strictEqual(jv.jvVerdict({ status: 'done', answer: '```\ncode\n```' }).from, '', '没取到文字时不标出处');
  assert.strictEqual(jv.jvVerdict({ status: 'running' }, (s) => ({ running: '执行中' })[s]).head, '执行中');
  assert.strictEqual(Array.from(jv.jvFirstPara('字'.repeat(300))).length, 160);
  assert.ok(jv.jvFirstPara('字'.repeat(300)).endsWith('…'));
  assert.strictEqual(jv.jvFirstPara('```\n代码\n```\n\n正文'), '正文', '开头是代码块就跳到下一段');
});

test('过程一行：步数、用时、花费、tokens，取不到的不写', () => {
  const log = '[09:25:01] 派单\n[09:26:00] 读代码\n\n[09:31:00] 验收通过\n';
  assert.deepStrictEqual(jv.jvSteps(log)[1], { t: '09:26:00', x: '读代码' });
  const d = { log, startedAt: 0, endedAt: 0 };
  assert.strictEqual(jv.jvProcess(d), '共 3 步');
  assert.strictEqual(jv.jvProcess({ log, startedAt: 1000, endedAt: 1000 + 373e3, cost: 0.4, tok: { in: 120000, out: 3000 } }), '共 3 步 · 用时 6 分钟 · 花费 $0.40 · 123k tokens');
  assert.strictEqual(jv.jvProcess({ startedAt: 1000, cost: null }, 1000 + 30e3), '已做 30 秒');
  // 走查 12-16：网关单（costCur = 'CNY'）过程一行以前写成 $，和下面的用时小签「¥」对不上
  assert.strictEqual(jv.jvProcess({ cost: 0.35, costCur: 'CNY' }), '花费 ¥0.35');
  assert.deepStrictEqual(jv.jvChange([{ add: 2, del: 1 }, { add: 1 }, { bin: true }]), { n: 3, add: 3, del: 1 });
});

test('看板汇总：不算已取消，卡住含熔断，花费累加', () => {
  const list = [
    { id: 'BD-1', status: 'doing', cost: { amount: 0.3 }, assignee: 'Codex' },
    { id: 'BD-2', status: 'doing', cost: { amount: 0.2 }, assignee: 'Codex' },
    { id: 'BD-3', status: 'review', cost: { amount: 0 }, assignee: 'OpenCode' },
    { id: 'BD-4', status: 'todo', fused: true, assignee: '' },
    { id: 'BD-5', status: 'blocked', parent: 'BD-7' },
    { id: 'BD-6', status: 'done', parent: 'BD-7', cost: { amount: 1 } },
    { id: 'BD-7', status: 'review' },
    { id: 'BD-8', status: 'cancelled', parent: 'BD-7', cost: { amount: 5 } },
    { id: 'BD-9', status: 'triage' },
  ];
  assert.deepStrictEqual(jv.jvBoardSummary(list), { doing: 2, review: 2, stuck: 2, triage: 1, done: 1, total: 8, amount: 1.5, usd: 1.5, cny: 0 });
  assert.deepStrictEqual(jv.jvCrew(list, (t) => t.assignee), [{ name: 'Codex', ids: ['BD-1', 'BD-2'], text: '在做 BD-1、BD-2' }]);
  assert.deepStrictEqual(jv.jvDeps(list[4], list), ['属于 BD-7']);
  assert.deepStrictEqual(jv.jvDeps({ id: 'BD-10', parent: 'BD-11' }, [{ id: 'BD-11', title: '看板顶上加一行汇总数字和谁在忙' }]), ['属于 BD-11「看板顶上加一行汇总数…」'], '带父单标题前 10 个字');
  assert.deepStrictEqual(jv.jvDeps(list[6], list), ['子单 1/2 完成'], '已取消的子单不算');
  assert.deepStrictEqual(jv.jvDeps(list[0], list), []);
});

test('派单预览一行：自动给模型档位和估算，指定只写模型，样本不足写原因', () => {
  const name = (m) => m.split('/').pop();
  assert.strictEqual(jv.jvPickLine({ auto: true, model: 'deepseek/deepseek-flash', level: 'heavy', estimate: { n: 5, cost: [0.2, 0.6], mins: [5, 10] } }, name),
    '自动：deepseek-flash · 重档 · 一般 $0.20–0.60 · 5–10 分钟 · 按近 30 天 5 张同类单');
  assert.strictEqual(jv.jvPickLine({ auto: true, model: 'm', estimate: { n: 4, cost: [0.0012, 0.0031] } }), '自动：m · 一般 不到 $0.01 · 按近 30 天 4 张同类单', '小额别抹成 $0.00');
  assert.strictEqual(jv.jvPickLine({ auto: true, model: 'm', level: 'light', estimate: { n: 1, why: '同类单不足 3 张，暂不估' } }), '自动：m · 轻档 · 同类单不足 3 张，暂不估');
  assert.strictEqual(jv.jvPickLine({ auto: true, model: 'm', level: 'mid', estimate: { n: 3, mins: [2, 2] } }), '自动：m · 中档 · 2 分钟 · 按近 30 天 3 张同类单');
  assert.strictEqual(jv.jvPickLine({ auto: false, model: 'deepseek/deepseek-v4-pro' }, name), '指定：deepseek-v4-pro');
  assert.strictEqual(jv.jvPickLine({ auto: true, model: '' }), '自动：用这家的默认模型');
});

test('D24 花费币种：网关单按人民币写 ¥，其余美元 $；两种都有时分开写不相加', () => {
  assert.equal(jv.jvMoney(0.4), '$0.40');
  assert.equal(jv.jvMoney(0.4, 'CNY'), '¥0.40');
  assert.equal(jv.jvMoney(0.004, 'CNY'), '¥0.0040');
  assert.equal(jv.jvMoneyPair(1.5, 0), '$1.50');
  assert.equal(jv.jvMoneyPair(0, 2), '¥2.00');
  assert.equal(jv.jvMoneyPair(1.5, 2), '$1.50 + ¥2.00');
  assert.equal(jv.jvMoneyPair(0, 0), '$0.00');
  const s = jv.jvBoardSummary([{ id: 'BD-1', status: 'done', cost: { amount: 2.5, cny: 2 } }, { id: 'BD-2', status: 'doing', cost: { amount: 1 } }]);
  assert.deepEqual([s.amount, s.usd, s.cny], [3.5, 1.5, 2]);
  const { fixture } = require('./helpers/loop-window.js');
  const { ctx } = fixture();
  assert.equal(ctx.LPUX.usd(0.12), '$0.12');
  assert.equal(ctx.LPUX.usd(0.12, 'CNY'), '¥0.12');
  assert.equal(ctx.LPUX.usd(0.001, 'CNY'), '<¥0.01');
  assert.equal(ctx.LPUX.stampText({ ms: 0, cost: 0.3, cur: 'CNY', files: 2 }), '¥0.30 · 改了 2 个文件');
});
