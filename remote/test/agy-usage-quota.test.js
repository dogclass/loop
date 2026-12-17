'use strict';
// 反重力额度改读 `agy usage --json`（12-07）：fetchAvailableModels 给的剩余比例一直是 1、也没有 carbon 这类新模型，
// 自动挑号对反重力一直「额度查不到」。样本是 12-07 VPS 上两个号的真实输出（只留额度字段）。验收 docs/acceptance/agy-quota-switch.md
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseAgyUsage, groupForModel, AGY_LEGACY_GROUPS } = require('../ai.js');

const usage = (gem5, gemW, cg5, cgW) => 'log line before json\n' + JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [
  { name: 'Gemini Models', description: 'Models within this group: Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Hydrogen', buckets: [
    { id: 'gemini-weekly', window: 'weekly', remaining_fraction: gemW, reset_time: '2026-12-13T00:11:02Z' },
    { id: 'gemini-5h', window: '5h', remaining_fraction: gem5, reset_time: '2026-12-08T04:10:52Z' }] },
  { name: 'Claude and GPT models', description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5', buckets: [
    { id: '3p-weekly', window: 'weekly', remaining_fraction: cgW, reset_time: '2026-12-09T06:15:09Z' },
    { id: '3p-5h', window: '5h', remaining_fraction: cg5, reset_time: '1970-01-01T00:00:00Z' }] }] } } });
const DEFAULT = usage(0, 0.31727519631385803, 1, 0.02122042141854763); // Gemini 5 小时用光、Claude 周剩 2%
const PROJECTS1 = usage(1, 1, 1, 0.44);

test('解析：按家族分组，组额度取 5 小时 / 周里先卡住的那个；没开始计的窗口没有重置时间', () => {
  const d = parseAgyUsage(DEFAULT);
  assert.deepEqual(d.groups.map(g => [g.name, g.percent]), [['Gemini', 100], ['Claude / GPT', 98]]);
  const gem = d.groups[0];
  assert.deepEqual(gem.five, { percent: 100, resetsAt: Date.parse('2026-12-08T04:10:52Z') });
  assert.equal(gem.week.percent, 68);
  assert.equal(gem.resetsAt, Date.parse('2026-12-08T04:10:52Z'));
  assert.match(gem.models, /^Gemini 4 Neon/);
  assert.equal(d.groups[1].five.resetsAt, null);
  assert.equal(d.five_hour.percent, 100); assert.equal(d.weekly.percent, 98);
  assert.equal(d.reached, 'Gemini');
  assert.equal(parseAgyUsage('not json'), null);
  assert.equal(parseAgyUsage(JSON.stringify({ command: { data: { groups: [] } } })), null);
});

test('分组名：模型和组名都归到同一家；旧分组名单独认', () => {
  for (const m of ['gemini-4-carbon-high', 'gemini-3-flash', 'Gemini Models', 'Gemini']) assert.equal(groupForModel(m), 'Gemini', m);
  for (const m of ['claude-opus-5-5-high', 'Claude and GPT models', 'gpt-oss-120b', 'Claude / GPT']) assert.equal(groupForModel(m), 'Claude / GPT', m);
  assert.ok(AGY_LEGACY_GROUPS.has('Gemini Flash'));
});

test('自动挑号：carbon 单跳过 Gemini 5 小时用光的 default，挑 projects1；Claude 周额度紧不拖累 Gemini 单', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-agyq-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const out = { default: DEFAULT, projects1: PROJECTS1 };
  const mk = (o) => ({
    list: async () => ({ accounts: Object.keys(o).map(slot => ({ slot, loggedIn: true, current: slot === 'default' })) }),
    quota: async (_, slot) => ({ at: Date.now(), data: parseAgyUsage(o[slot]) }),
    groupForModel,
  });
  const pick = (o) => require('../flow-acct-cost.js')({ file: path.join(dir, 'cost-' + Math.random()), getAi: () => mk(o), beat() {} });
  const r = await pick(out).select({ executor: 'agy', model: 'gemini-4-carbon-high', mode: 'write' });
  assert.equal(r.slot, 'projects1');
  const def = r.ranked.find(x => x.slot === 'default');
  assert.ok(def && !def.fit, 'default 不合适');
  // 只有一个号：Gemini 宽裕、Claude 周额度只剩 2% → Gemini 单照样挑它
  const solo = await pick({ default: usage(1, 0.9, 1, 0.02) }).select({ executor: 'agy', model: 'gemini-4-carbon-high', mode: 'write' });
  assert.equal(solo.slot, 'default');
  assert.ok(!solo.ranked[0].quotaUnknown, '查得到额度');
});

test('节点协议：新旧分组名都收，乱写的不收', () => {
  const proto = require('../node-proto.js');
  const w = { left: 50, length: 18000000, reset: 0 };
  const hello = (groups) => ({ v: 1, node: 'worker', platform: 'win32', version: 'fake', concurrency: 1, requiresApproval: false,
    projects: [{ id: 'demo', label: '项目', path: '/display-only' }], executors: [{ id: 'agy', accounts: [{ slot: 'default', groups }] }] });
  const check = (groups) => { try { proto.checkHello(hello(groups)); return true; } catch { return false; } };
  assert.equal(check({ Gemini: w, 'Claude / GPT': w }), true);
  assert.equal(check({ 'Gemini Flash': w }), true);
  assert.equal(check({ whatever: w }), false);
});
