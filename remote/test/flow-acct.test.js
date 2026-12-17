'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { rank } = require('../flow-acct.js');
const H = 3600e3, D = 24 * H, now = Date.UTC(2026, 10, 28);
const h = (left, time) => ({ left, reset: time ? now + time : 0, length: 5 * H });
const w = (left, time) => ({ left, reset: now + time, length: 7 * D });
const row = (slot, five, week, reserved) => ({ slot, five, week, reserved });
const pick = (rows, extra) => rank(rows, { cost: { five: 15, week: 3 }, now, ...extra });
test('相同周额度优先消耗即将重置的五小时窗口，其次才开新窗', () => {
  const a = row('a', h(60, H / 2), w(80, D));
  for (const time of [0, 5 * H]) assert.equal(pick([row('b', h(100, time), a.week), a]).slot, 'a');
});
test('按周额度进度排序，保护超前的账号', () => {
  const a = row('a', h(60, H / 2), w(80, D)), b = row('b', a.five, w(80, 6 * D));
  assert.equal(pick([b, a]).slot, 'a');
  assert.equal(pick([{ ...a, week: w(20, 6 * D) }, { ...b, week: w(80, D), five: h(100, 0) }]).slot, 'b');
});
test('按估算及预留判断两个窗口是否都放得下', () => {
  const a = row('a', h(19, H / 2)), b = row('b', h(25, 4 * H));
  assert.equal(pick([a, b]).slot, 'b');
  assert.equal(pick([{ ...a, five: h(25, H / 2), reserved: { five: 15, week: 3 } }, b]).slot, 'b');
});
test('重档等可行的重置，轻档用剩余最多的，未知时间留给调度复查', () => {
  const a = row('a', h(3, H), w(0, 4 * D)), b = row('b', h(4, 4 * H), w(50, 6 * D));
  const heavy = pick([a, b], { wait: true });
  assert.equal(heavy.slot, null); assert.equal(heavy.retryAt, now + 4 * H);
  assert.equal(pick([a, b]).slot, 'b');
  assert.equal(pick([row('x', h(2, 0))], { wait: true }).retryAt, null);
});
test('分数接近沿用当前号，未知窗口不拦', () => {
  assert.equal(pick([row('a', h(53, H)), row('b', h(52, H))], { current: 'b' }).slot, 'b');
  assert.equal(pick([row('a')], { wait: true }).slot, 'a');
});

const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const makeAccounts = require('../flow-acct-cost.js');
function service(t, ai, other) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acct-cost-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'acct-cost.json');
  const open = () => makeAccounts({ file, getAi: () => ai, beat() {}, ...other });
  return { acct: open(), file, open };
}
test('独占采样：最近20单的中位数替换默认，重开可读；重叠、重置、缺测不污染样本', async (t) => {
  let used = 0, reset = Date.now() + H, missing = false, cached = false;
  const job = () => ({ executor: 'codex', pick: { level: 'heavy' }, mode: 'write' });
  const ai = { list: async () => ({ accounts: [{ slot: 'a', loggedIn: true }] }),
    quota: async () => missing ? null : { cached, data: { five_hour: { percent: used, resetsAt: reset }, weekly: null } } };
  const { acct, file, open } = service(t, ai);
  const a = job(), b = job(), estimate = () => acct.estimate(a);
  const run = async (delta) => { used = 0; await acct.select(a, { claim: true }); used += delta; await acct.finish(a); };
  assert.deepEqual([estimate().five, estimate().week], [15, 3]);
  for (const n of [1, 2, 19]) await run(n);
  assert.deepEqual([open().estimate(a).five, estimate().week], [2, 3]);
  for (let n = 0; n < 19; n++) await run(4);
  const history = () => Object.values(JSON.parse(fs.readFileSync(file)))[0];
  assert.equal(history().length, 20); assert.equal(history()[0].five, 19);
  assert.equal(estimate().five, 4);
  const before = history();
  await acct.select(a, { claim: true }); used += 3;
  assert.deepEqual(await acct.finish(a, false, true), { five: 3 }, '失败单给账本测量，不用于派单估算');
  assert.deepEqual(history(), before);
  await acct.select(a, { claim: true }); await acct.select(b, { claim: true });
  used += 7; await acct.finish(b); used += 8; await acct.finish(a);
  await acct.select(a, { claim: true }); reset += H; used += 3; await acct.finish(a);
  await acct.select(a, { claim: true }); cached = true; await acct.finish(a);
  missing = true; await run(10);
  assert.deepEqual(history(), before);
  assert.equal(acct.estimate({ ...a, mode: 'read' }).five, 15);
});

test('反重力只比较所选模型组，单账号适配器不请求其他工具的额度', async (t) => {
  const calls = [];
  const ai = { list: async () => ({ accounts: ['A', 'B'].map((slot) => ({ slot, loggedIn: true })) }),
    groupForModel: (id) => id.includes('flash') ? 'Gemini Flash' : 'Claude',
    quota: async (tool, slot) => {
      calls.push(tool);
      return { data: { reached: 'Claude', groups: [{ name: 'Claude', percent: slot === 'A' ? 100 : 30 },
        { name: 'Gemini Flash', percent: slot === 'A' ? 30 : 100 }] } };
    } };
  const { acct } = service(t, ai);
  for (const [model, expected] of [['gemini-3-flash', 'A'], ['claude-opus', 'B']])
    assert.equal((await acct.select({ executor: 'agy', model }, { wait: true })).slot, expected);
  for (const executor of ['cursor', 'grok', 'opencode'])
    assert.equal((await acct.select({ executor }, { wait: true })).slot, 'default');
  assert.deepEqual(calls, ['agy', 'agy', 'agy', 'agy']);
});

test('Claude 同账号两轮同时进行，两边都不学习；另一账号的独占轮正常记两个窗口', async (t) => {
  const used = { default: 0, b: 0 };
  const { acct } = service(t, null, { listClaude: async () => Object.keys(used).map((slot) => ({ slot, loggedIn: true })),
    usage: async (slot) => ({ data: { five_hour: { utilization: used[slot] }, seven_day: { utilization: used[slot] / 5 } } }) });
  const turn = (account) => ({ executor: 'claude', account });
  const a = turn('default'), b = turn('default'), c = turn('b');
  await Promise.all([a, b, c].map((j) => acct.select(j, { claim: true })));
  used.default = 10; await acct.finish(b);
  used.default = 20; await acct.finish(a);
  assert.equal(acct.estimate(a).five, 1);
  used.b = 4; const measured = await acct.finish(c);
  assert.equal(measured.five, 4); assert.ok(Math.abs(measured.week - 0.8) < 1e-6);
  assert.equal(acct.estimate(a).five, 4);
  assert.ok(Math.abs(acct.estimate(a).week - 0.8) < 1e-6);
});

test('中途用光换号：用光那段记在单子上，跑完加在一起学；没跑完也按下限记', async (t) => {
  const used = { a: 0, b: 0 }, reset = Date.now() + H;
  const ai = { list: async () => ({ accounts: [{ slot: 'a', loggedIn: true }, { slot: 'b', loggedIn: true }] }),
    quota: async (_, slot) => ({ data: { five_hour: { percent: used[slot], resetsAt: reset }, weekly: null } }) };
  const { acct, file } = service(t, ai);
  const history = () => Object.values(JSON.parse(fs.readFileSync(file)))[0];
  const j = { executor: 'codex', pick: { level: 'heavy' }, mode: 'write', account: 'a' };
  used.a = 61; await acct.select(j, { claim: true }); used.a = 100; await acct.finish(j, 'exhausted');
  assert.deepEqual(j.acctCarry, { five: 39 });
  assert.equal(fs.existsSync(file), false, '用光那段不单独记');
  j.account = 'b'; used.b = 71; await acct.select(j, { claim: true }); used.b = 91; await acct.finish(j);
  assert.deepEqual(history(), [{ five: 59 }]);
  assert.equal(j.acctCarry, undefined);
  const k = { executor: 'codex', pick: { level: 'heavy' }, mode: 'write', account: 'a' };
  used.a = 71; await acct.select(k, { claim: true }); used.a = 100; await acct.finish(k, 'exhausted');
  await acct.finish(k, false);
  assert.deepEqual(history(), [{ five: 59 }, { five: 29 }]);
});

test('不等的单也不挑剩 0 或在冷却的号，改为排队', () => {
  const zero = row('z', h(0, H), w(50, 6 * D)), cool = { ...row('c', h(80, H), w(50, 6 * D)), until: now + H };
  const r = pick([zero]);
  assert.equal(r.slot, null); assert.equal(r.retryAt, now + H);
  assert.equal(pick([cool]).slot, null);
  assert.equal(pick([zero, row('b', h(2, H), w(50, 6 * D))]).slot, 'b', '还剩一点的号照样能挤');
});

test('重复添加的号只算留下的那个；指定了账号照用', async (t) => {
  const ai = { list: async () => ({ accounts: [{ slot: 'default', loggedIn: true, current: true }, { slot: 'dup', loggedIn: true }] }),
    quota: async () => ({ data: { five_hour: { percent: 0 }, weekly: { percent: 0 } } }) };
  const { acct } = service(t, ai, { duplicates: () => ({ dup: 'default' }) });
  const job = (extra) => ({ executor: 'codex', pick: { level: 'heavy' }, mode: 'write', ...extra });
  const a = job(), b = job();
  assert.equal((await acct.select(a, { claim: true })).slot, 'default');
  const r = await acct.select(b, { claim: true });
  assert.notEqual(r.slot, 'dup');
  assert.match(r.ranked.find((x) => x.slot === 'dup').reason, /同一个号/);
  assert.equal((await acct.select(job({ account: 'dup' }))).slot, 'dup');
});
