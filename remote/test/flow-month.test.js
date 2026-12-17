'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const month = require('../flow-month.js');
const { judge } = require('../flow-beat.js');

const H = 3600e3;
const BJ = (y, m, d, h = 0, min = 0) => Date.UTC(y, m - 1, d, h - 8, min);
const job = (x) => ({ kind: 'job', executor: 'codex', model: 'gpt-x', rounds: 1, t: BJ(2026, 11, 10, 12), tok: { in: 1e6, out: 0, cached: 0 }, ...x });
const PRICES = { 'gpt-x': [2, 10, 0.5] };

test('价目查不到记未知（不是 0）；没报 token 另记；内置 Claude 价目能用', () => {
  assert.strictEqual(month.costOf(job({}), {}), null);
  assert.strictEqual(month.costOf(job({ tok: null }), PRICES), undefined);
  assert.strictEqual(month.costOf(job({ model: '' }), PRICES), null);
  assert.strictEqual(month.costOf(job({ model: '' }), { 'codex:默认': [3, 1] }), 3);
  assert.strictEqual(month.costOf(job({ model: 'constructor' }), {}), null);
  assert.strictEqual(month.costOf(job({ executor: 'opencode', model: 'claude-sonnet-5-5' }), {}), 2);
  assert.strictEqual(month.costOf({ kind: 'chat', executor: 'claude', model: '', cost: 0.7, tok: null }, {}), 0.7);
  const s = month.spend([job({}), job({ model: 'other' }), job({ tok: null })], PRICES);
  assert.deepStrictEqual(s, { usd: 2, priced: 1, unknown: 1, nousage: 1 });
  assert.match(month.spendText(s), /估算花费 \$2\.00（1 条价目未知、1 条没报用量，没算在内）/);
  assert.match(month.spendText(month.spend([job({ model: 'other' })], {})), /^花费估不出/);
});

test('第 12 条：美元和人民币分开写「$x + ¥y」，只有一种只写那种，不折算', () => {
  assert.strictEqual(month.moneyText(2, 3.5), '$2.00 + ¥3.50');
  assert.strictEqual(month.moneyText(0, 3.5), '¥3.50');
  assert.strictEqual(month.moneyText(2, 0), '$2.00');
  assert.strictEqual(month.moneyText(0, 0), '$0.00');
  assert.strictEqual(month.moneyText(1.5), '$1.50');
  assert.match(month.spendText({ usd: 2, cny: 120, priced: 3, unknown: 0, nousage: 0 }), /^估算花费 \$2\.00 \+ ¥120$/);
  // 月账：网关单不按价目估美元，当月网关实付记人民币；没走网关的照旧
  const all = [job({ id: 'a' }), job({ id: 'gw', executor: 'opencode', model: 'vpsc/g/mid' })];
  const runs = new Map([['gw', { amount: 4, priced: 2, unknown: 0 }]]);
  const [m] = month.monthly(all, { now: BJ(2026, 11, 28), prices: { ...PRICES, 'vpsc/g/mid': [42, 42] }, gateway: { runs, byMonth: new Map([['2026-11', { amount: 5, priced: 3, unknown: 1 }]]) } });
  assert.deepStrictEqual([m.total.usd, m.total.cny, m.total.priced, m.total.unknown, m.perJobUsd, m.perJobCny, m.perJobN], [2, 5, 4, 1, 1, 2, 2]);
  assert.match(month.monthText(m), /估算花费 \$2\.00 \+ ¥5\.00（1 条价目未知，没算在内）.*每单估算 \$1\.00 \+ ¥2\.00/);
  assert.deepStrictEqual(m.rows.map((x) => [x.model, x.usd, x.cny]), [['gpt-x', 2, undefined], ['vpsc/g/mid', null, 4]]);
});

test('Codex 的输入含缓存命中，不重复计费；OpenCode 的分开报', () => {
  const tok = { in: 1e6, out: 0, cached: 8e5 };
  assert.ok(Math.abs(month.costOf(job({ tok }), PRICES) - (0.4 + 0.4)) < 1e-9);
  assert.ok(Math.abs(month.costOf(job({ executor: 'opencode', tok }), PRICES) - (2 + 0.4)) < 1e-9);
});

test('跨月按结束时间（记录时间）、北京时间算', () => {
  const all = [
    job({ t: BJ(2026, 10, 31, 23, 59) }),
    job({ t: BJ(2026, 11, 1, 0, 1) }), // UTC 还是 10-31
    { kind: 'cool', t: BJ(2026, 11, 2) },
    { kind: 'chat', executor: 'claude', model: '', cost: 1, t: BJ(2026, 11, 3) },
    job({ t: BJ(2026, 7, 1) }), // 太早，不在 3 个月里
  ];
  const m = month.monthly(all, { now: BJ(2026, 11, 28), prices: PRICES });
  assert.deepStrictEqual(m.map((x) => [x.key, x.jobs, x.chats, x.partial]), [['2026-11', 1, 1, true], ['2026-10', 1, 0, false]]);
  assert.strictEqual(m[0].total.usd, 3);
  assert.strictEqual(m[0].perJobUsd, 2, '每单只算派单，不含对话');
  // 1 月往前跨年
  assert.strictEqual(month.monthly([job({ t: BJ(2026, 12, 31, 12) })], { now: BJ(2027, 1, 5) })[0].key, '2026-12');
});

test('返工比例：派出的返工单整单算，单内验收返工只算第 2 轮起，旧记录按轮数均摊', () => {
  const two = { in: 2e6, out: 0, cached: 0 };
  const all = [
    job({}), // 1M 正常
    job({ parent: 'a' }), // 1M 返工
    job({ rounds: 2, tok: two, tok1: { in: 15e5, out: 0, cached: 0 } }), // 0.5M 返工
    job({ rounds: 2, tok: two }), // 没记首轮：均摊 1M
  ];
  const [m] = month.monthly(all, { now: BJ(2026, 11, 28), prices: PRICES });
  assert.deepStrictEqual(m.rework, { n: 3, split: 1, tokPct: 42, usdPct: 42 }); // 2.5M / 6M
  // 只要有一单查不到价，花费比例就不给（否则只剩查得到价的几单，会失真）
  const [p] = month.monthly([job({}), job({ parent: 'a', model: 'claude-haiku-5-5', executor: 'opencode' })], { now: BJ(2026, 11, 28) });
  assert.deepStrictEqual([p.rework.tokPct, p.rework.usdPct, p.perJobN], [50, null, 1]);
  assert.match(month.monthText(p, month.parseSubs(null)), /只算查得到价的 1 单/);
  // 价目全未知时花费比例给不出，token 比例照给
  const [u] = month.monthly(all, { now: BJ(2026, 11, 28) });
  assert.strictEqual(u.rework.tokPct, 42);
  assert.strictEqual(u.rework.usdPct, null);
  assert.strictEqual(u.rows[0].usd, null);
  assert.match(month.monthText(u, month.parseSubs(null)), /价目未知/);
});

test('subs.json：没有提示怎么填、写坏了不报错、坏项跳过', () => {
  assert.match(month.parseSubs(null).hint, /订阅费还没填/);
  assert.match(month.parseSubs('{坏的').hint, /读不懂/);
  assert.match(month.parseSubs('null').hint, /读不懂/);
  const s = month.parseSubs('﻿{"currency":"¥","subs":{"Codex":200,"x":"abc"},"prices":{"a":[1,2],"b":[1]}}');
  assert.deepStrictEqual([s.total, s.items.length, Object.keys(s.prices)], [200, 1, ['a']]);
  assert.match(s.hint, /2 项格式不对/);
  assert.strictEqual(month.parseSubs('{"subs":{"Codex":1}}').hint, '');
  const [m] = month.monthly([job({}), job({})], { now: BJ(2026, 11, 28) });
  assert.match(month.monthText(m, month.parseSubs('{"currency":"¥","subs":{"Codex":200}}')), /订阅费 ¥200（现在填的数），摊到每单 ¥100\.0/);
});

test('周报：带上本周花费并记心跳；没用量不发但也记一拍；发不出去记失败、下次再试', async () => {
  const usage = require('../flow-usage.js');
  const cur = usage._t.weekStart(Date.now());
  const mk = (recs) => {
    const conf = fs.mkdtempSync(path.join(os.tmpdir(), 'month-'));
    fs.mkdirSync(path.join(conf, 'flow'));
    fs.writeFileSync(path.join(conf, 'flow', 'usage.jsonl'), recs.map((r) => JSON.stringify(r) + '\n').join(''));
    return { conf, u: usage({ CONF_DIR: conf }), beat: () => require('../flow-beat.js')({ CONF_DIR: conf }).state().weekly };
  };
  const monday10 = cur + 10 * H;
  const a = mk([job({ t: cur - 2 * 24 * H, model: 'claude-sonnet-5-5', executor: 'opencode' })]);
  assert.ok(a.beat(), '装上就开始计时');
  await a.u.weekly(monday10);
  const ev = fs.readFileSync(path.join(a.conf, 'events.jsonl'), 'utf8');
  assert.match(ev, /每周用量 · 上周（[^）]*）：估算花费 \$2\.00/);
  assert.strictEqual(a.beat().note, '上周周报已发');
  await a.u.weekly(monday10 + H);
  assert.strictEqual(fs.readFileSync(path.join(a.conf, 'events.jsonl'), 'utf8'), ev, '一周只发一次');
  const s = await a.u.summary(2);
  assert.ok(Array.isArray(s.months) && s.monthText.includes('订阅费还没填'));

  const b = mk([]);
  await b.u.weekly(monday10);
  assert.match(b.beat().note, /不用发/);
  assert.ok(!fs.existsSync(path.join(b.conf, 'events.jsonl')));

  const c = mk([job({ t: cur - 2 * 24 * H })]);
  fs.mkdirSync(path.join(c.conf, 'events.jsonl')); // 写不进去
  await c.u.weekly(monday10);
  assert.strictEqual(c.beat().ok, false);
  fs.rmdirSync(path.join(c.conf, 'events.jsonl'));
  await c.u.weekly(monday10 + H);
  assert.strictEqual(c.beat().ok, true, '失败不记「本周发过」');
});

test('周报心跳：两周没发出来要报', () => {
  const now = Date.now();
  const st = (days, ok = true) => ({ weekly: { at: now - days * 24 * H, ok, note: '周报没发出去：x', recent: [] } });
  const has = (s) => judge(s, { now, startedAt: now }).some((p) => p.id === 'weekly');
  assert.strictEqual(has(st(14)), false);
  assert.strictEqual(has(st(16)), true);
  assert.strictEqual(has(st(1, false)), true);
});

test('付费、免费、返工再回付费：按段计价，月报每个模型只分到自己的用量', () => {
  const segment = (model, why, round, input, cache) => ({ model, why, round, tok: { in: input, out: 0, cache } });
  const paid = 'gpt-x', free = 'opencode/mini-free';
  const segs = [segment(paid, 'start', 1, 1e6, 2e5), segment(free, 'pay', 1, 3e6, 0),
    segment(free, 'round', 2, 1e6, 0), segment(paid, 'free-limit', 2, 5e5, 0)];
  const r = job({ executor: 'opencode', model: paid, segs, tok: { in: 55e5, cached: 2e5 }, rounds: 2, tok1: { in: 0 } });
  assert.strictEqual(month.costOf(r, PRICES), 3.1);
  assert.deepStrictEqual(month.reworkOf(r, PRICES), { tok: 15e5, usd: 1 });
  const [m] = month.monthly([r], { prices: PRICES, now: r.t });
  assert.deepStrictEqual(m.rows.map(x => [x.model, x.n, x.in, x.usd]), [[paid, 1, 15e5, 3.1], [free, 0, 4e6, 0]]);
  assert.strictEqual(month.costOf({ ...r, segs: segs.slice(0, 2), model: free }, PRICES), 2.1);
  assert.strictEqual(month.costOf({ ...r, segs: [segment('freellm/auto', 'start', 1, 50, 0)] }), 0);
  assert.strictEqual(month.costOf({ ...r, segs: [segment('未知', 'start', 1, 0, 0), ...segs] }, PRICES), 3.1);
  assert.strictEqual(month.costOf({ ...r, segs: [segment('未知', 'start', 1, 1, 0), ...segs] }, PRICES), null);
});

test('成绩只归末段，四种换模型原因不扣前面模型的分；旧行和预审沿用原口径', async t => {
  const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-stats-'));
  t.after(() => fs.promises.rm(DIR, { recursive: true, force: true }));
  const u = require('../flow-usage.js')({ CONF_DIR: DIR });
  const row = { kind: 'job', executor: 'opencode', level: 'mid', model: '原模型', status: 'done' };
  await u.record({ ...row, id: '旧单' });
  for (const [i, why] of ['pay', 'free-limit', 'unavailable', 'cooling'].entries()) {
    await u.record({ ...row, id: why, status: ['failed', 'conflict', 'done', 'done'][i], rounds: i === 2 ? 2 : 1,
      segs: [{ model: '原模型', why: 'start' }, { model: '末段', why }] });
  }
  await u.record({ ...row, id: '预审', model: '旧模型' });
  await u.record({ ...row, kind: 'verdict', id: '预审', model: '旧模型', verdict: '不通过' });
  assert.deepStrictEqual(await u.modelStats(), new Map([
    ['opencode|原模型|mid', { n: 1, bad: 0 }], ['opencode|末段|mid', { n: 4, bad: 3 }],
    ['opencode|旧模型|mid', { n: 1, bad: 1 }]]));
});

test('无分段的旧免费模型仍按旧价目计费，保留原月报行和返工均摊', () => {
  const r = job({ executor: 'opencode', model: 'opencode/mini-free', rounds: 2 });
  const prices = { [r.model]: [6, 0] };
  assert.strictEqual(month.costOf(r, prices), 6);
  assert.deepStrictEqual(month.reworkOf(r, prices), { tok: 5e5, usd: 3, split: true });
  assert.deepStrictEqual(month.monthly([r], { now: r.t, prices })[0].rows, [
    { executor: 'opencode', name: 'opencode', model: r.model, unit: '单', in: 1e6, out: 0, n: 1, usd: 6, unknown: 0, nousage: 0 }]);
});

test('GLM 和 Kimi 的按量前缀优先于免费配置，付费记账且不进免费备用池', async () => {
  const models = ['zhipuai/glm-5.3-flash','zhipuai/glm-5.3','moonshotai-cn/kimi-k3','moonshotai-cn/example-free'];
  const prefixes = ['zhipuai/','moonshotai-cn/','freellm/'];
  const picker = require('../flow-model.js')({ getCfg: () => ({ autoModel: { freeProviders: prefixes } }),
    models: async () => ({ list: models.map(id => ({ id })) }) });
  for (const model of models) {
    const free = picker.isFree('opencode', model);
    assert.equal(free, false);
    assert.equal(require('../flow-classify.js').classify('HTTP 402', { executor: 'opencode', free }), 'pay');
    const row = { executor: 'opencode', model, segs: [{ model, tok: { in: 1000000, out: 0, cache: 0 } }] };
    assert.equal(month.costOf(row, { [model]: [2, 3] }, undefined, prefixes), 2);
    assert.equal(month.costOf(row, {}, undefined, prefixes), null);
  }
  assert.deepEqual(picker.freeProviders(), ['freellm/']);
  assert.equal(await picker.freeAlt({ executor: 'opencode', model: 'freellm/test' }), null);
  assert.equal(picker.isFree('opencode', 'opencode/kimi-free'), true);
});
