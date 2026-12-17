'use strict';
const test = require('node:test');
const assert = require('node:assert');
const jv = require('../../local/public/jobview.js');

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const row = (t, elapsedMs, extra = {}) => ({ t, provider: 'ds', model: 'v4', group: 'mid', status: 200, errKind: null, ttfbMs: 300, elapsedMs,
  attempts: 1, switches: 0, input: 1000, output: 200, cacheRead: 0, cacheWrite: 0, amount: 0.0123, points: null, ...extra });
const trace = (rows, summary = {}, more = {}) => ({ rows, summary: { requests: rows.length, errors: {}, ttfbP50: 300, ttfbMax: 300, slowest: 0,
  busyMs: 0, firstAt: rows[0]?.t ?? null, lastAt: null, ...summary }, ...more });

test('C8 时间线：没有 gatewayTrace 不出块', () => {
  assert.strictEqual(jv.jvTrace({}), null);
  assert.strictEqual(jv.jvTraceHtml({ gatewayTrace: { rows: 'x' } }, esc), '');
});

test('C8 时间线：摘要写次数、等模型占比、首字节、错误和换家', () => {
  const d = { startedAt: 0, endedAt: 600000, gatewayShare: 0.82,
    gatewayTrace: trace([row(1000, 5000), row(9000, 4000, { errKind: 'rate', status: 429, switches: 1 })], { errors: { rate: 1 }, ttfbP50: 1500, lastAt: 13000 }) };
  const t = jv.jvTrace(d);
  assert.strictEqual(t.head, '网关请求 2 次 · 等模型占 82% · 首字节中位 1.5 秒 · 限流 1 次 · 换家 1 次');
  assert.match(t.hint, /大部分时间在等模型回复，其中被限流 1 次/);
  assert.deepStrictEqual(t.bars.map((b) => b.kind), ['ok', 'warn']);
  assert.strictEqual(t.list[1].err, '限流');
  assert.strictEqual(t.list[0].at, '+0:01');
});

test('C8 时间线：等模型占比低且跑得够久，提示多半是本地命令；刚开跑不下结论', () => {
  const base = { startedAt: 0, gatewayTrace: trace([row(0, 1000)], { lastAt: 1000 }) };
  assert.match(jv.jvTrace({ ...base, endedAt: 900000, gatewayShare: 0.05 }).hint, /本地命令/);
  assert.strictEqual(jv.jvTrace({ ...base, endedAt: 60000, gatewayShare: 0.05 }).hint, '');
  assert.strictEqual(jv.jvTrace({ ...base, endedAt: 900000, gatewayShare: 0.45 }).hint, '');
});

test('C8 时间线：条块位置按开跑到结束换算，至少留一点宽度；截断时写共几次、不标最慢', () => {
  const d = { startedAt: 0, endedAt: 100000, gatewayShare: 0.1, gatewayTrace: trace([row(50000, 10)], { lastAt: 50010, requests: 250 }, { truncated: true, total: 250 }) };
  const t = jv.jvTrace(d);
  assert.strictEqual(t.bars[0].left, 50);
  assert.strictEqual(t.bars[0].width, 0.4);
  assert.strictEqual(t.more, '只列最近 1 次（共 250 次）');
  assert.strictEqual(t.list[0].slow, false);
});

test('C8 时间线：实时单的时间轴到现在为止，HTML 转义家名和模型', () => {
  const now = 200000;
  const d = { startedAt: 0, gatewayShare: 0.5, gatewayTrace: trace([row(100000, 1000, { provider: '<b>', model: null })], { lastAt: 101000, slowest: null }, { live: true }) }; // 不标最慢：那一格本身用 <b> 加粗
  const t = jv.jvTrace(d, now);
  assert.strictEqual(t.live, true);
  assert.strictEqual(t.bars[0].left, 50);
  const html = jv.jvTraceHtml(d, esc);
  assert.ok(!html.includes('<b>'));
  assert.ok(html.includes('&lt;b&gt;'));
  assert.ok(html.includes('（实时）'));
});
