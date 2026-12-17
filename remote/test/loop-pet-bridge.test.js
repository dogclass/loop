'use strict';
// 回环萌宠联动（验收 docs/acceptance/loop-pet-1.md P1 第 5 项）：执行者 → 角色、单子 / Code 会话 → 萌宠状态、跟谁（正开着的单 → Code 会话 → 需要你处理最上面）、
// 做完了跳一下说一声；以及窗口接线（只进电脑窗口、手机页不带、默认关）。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const core = require('../../local/public/loop/pet/pet-core.js');

test('执行者对角色：claude / codex / agy→gemini，其余都是通用', () => {
  const cases = { claude: 'claude', codex: 'codex', agy: 'gemini', AGY: 'gemini', opencode: 'generic', cursor: 'generic', grok: 'generic', '': 'generic', undefined: 'generic' };
  for (const [ex, want] of Object.entries(cases)) assert.equal(core.modelOf(ex === 'undefined' ? undefined : ex), want, ex);
});

test('单子状态对萌宠状态：在跑 / 等你 / 检查（验收中、自动预审终审在跑）/ 出错 / 做完', () => {
  const s = (status, extra) => core.jobState({ status, ...extra });
  for (const x of ['preparing', 'running', 'settling', 'applying']) assert.equal(s(x), 'running', x);
  for (const x of ['awaiting', 'awaiting-impact', 'awaiting-start', 'conflict']) assert.equal(s(x), 'waiting', x);
  assert.equal(s('verifying'), 'review');
  assert.equal(s('running', { reviewOf: 'j1', via: '自动预审' }), 'review');
  assert.equal(s('preparing', { reviewOf: 'j1', via: '自动终审' }), 'review');
  assert.equal(s('done', { reviewOf: 'j1' }), 'done');
  for (const x of ['failed', 'check-red']) assert.equal(s(x), 'failed', x);
  for (const x of ['done', 'applied', 'check-ok']) assert.equal(s(x), 'done', x);
  for (const x of ['queued', 'cancelled', 'rejected', 'batched', 'whatever']) assert.equal(s(x), 'idle', x);
  assert.equal(core.jobState(null), 'idle');
});

test('Code 会话对萌宠状态：流式输出在跑、等批准 / 问题 / 计划是等你、断了是出错', () => {
  const c = core.codeState;
  assert.equal(c({ running: true }), 'running');
  assert.equal(c({ status: 'running' }), 'running');
  assert.equal(c({ running: true, pendingApproval: { tool: 'Bash' } }), 'waiting', '等批准比在跑急');
  assert.equal(c({ hasPendingApproval: true }), 'waiting');
  assert.equal(c({ hasPendingQuestion: true }), 'waiting');
  assert.equal(c({ hasPendingPlan: true }), 'waiting');
  assert.equal(c({ status: 'waiting_approval' }), 'waiting');
  assert.equal(c({ status: 'waiting_question' }), 'waiting');
  for (const x of ['failed', 'error', 'disconnected', 'interrupted']) assert.equal(c({ status: x }), 'failed', x);
  assert.equal(c({ status: 'done' }), 'done');
  assert.equal(c({ status: 'idle' }), 'idle');
  assert.equal(c({ status: 'stopped' }), 'idle');
  assert.equal(c(null), 'idle');
});

test('跟谁：正开着的单 → 正开着的 Code 会话 → 需要你处理最上面一条 → 不跟', () => {
  const jobs = [
    { id: 'a', status: 'running', executor: 'codex', title: '改登录页' },
    { id: 'b', status: 'awaiting', executor: 'agy', title: '等批准' },
  ];
  const needs = [{ kind: 'approve', job: 'b', title: '等批准' }, { kind: 'code-approve', id: 's9', executor: 'claude' }];
  assert.deepEqual(core.derive({ mode: 'task', job: 'a', jobs, needs }), { key: 'job:a', model: 'codex', state: 'running', title: '改登录页' });
  const code = { id: 's1', executor: 'claude', running: true, title: '会话' };
  assert.deepEqual(core.derive({ mode: 'code', job: 'a', jobs, needs, code }), { key: 'code:s1', model: 'claude', state: 'running', title: '会话' });
  // 没开单也没开会话：需要你处理最上面那条，角色取它那一单的执行者
  assert.deepEqual(core.derive({ mode: 'home', jobs, needs }), { key: 'need:approve:b', model: 'gemini', state: 'waiting', title: '等批准' });
  assert.equal(core.derive({ mode: 'home', jobs, needs: [needs[1]] }).model, 'claude', 'Code 待批准自带执行者');
  assert.equal(core.derive({ mode: 'home', jobs, needs: [{ kind: 'node-away', title: '等机器上线' }] }).state, 'idle', '只是告知的不算等你');
  // 开着的单已经不在列表里（被删 / 还没读到）：往下找
  assert.equal(core.derive({ mode: 'task', job: 'zzz', jobs, needs }).key, 'need:approve:b');
  assert.deepEqual(core.derive({ mode: 'home', jobs, needs: [] }), { key: null, model: null, state: 'idle', title: '' });
  assert.deepEqual(core.derive(), { key: null, model: null, state: 'idle', title: '' });
});

test('做完了：跟着的那一样从在跑变成做完 → 跳一下说「做完了」；别的单后台做完带标题说一声；刚打开就是做完的不说', () => {
  const step = core.createLinker();
  const j = (status, extra) => ({ id: 'a', status, executor: 'claude', title: '改登录页', ...extra });
  // 刚打开就已经做完的单：不庆祝
  let r = step({ mode: 'task', job: 'a', jobs: [j('done')] });
  assert.equal(r.state, 'idle'); assert.deepEqual(r.events, []);
  const step2 = core.createLinker();
  r = step2({ mode: 'task', job: 'a', jobs: [j('running')] });
  assert.equal(r.state, 'running'); assert.equal(r.model, 'claude'); assert.deepEqual(r.events, []);
  r = step2({ mode: 'task', job: 'a', jobs: [j('verifying')] });
  assert.equal(r.state, 'review');
  r = step2({ mode: 'task', job: 'a', jobs: [j('applied')] });
  assert.equal(r.state, 'idle', '做完后回到待机');
  assert.deepEqual(r.events, [{ pulse: 'jump', say: '做完了' }]);
  r = step2({ mode: 'task', job: 'a', jobs: [j('applied')] });
  assert.deepEqual(r.events, [], '只说一次');
  // 出错不庆祝
  const step3 = core.createLinker();
  step3({ mode: 'task', job: 'a', jobs: [j('running')] });
  r = step3({ mode: 'task', job: 'a', jobs: [j('failed')] });
  assert.equal(r.state, 'failed'); assert.deepEqual(r.events, []);
  // 后台的单做完：带标题（长标题截短）
  const step4 = core.createLinker();
  const bg = (status) => ({ id: 'b', status, executor: 'codex', title: '一个特别特别特别长的任务标题需要截短' });
  step4({ mode: 'home', jobs: [bg('running')] });
  r = step4({ mode: 'home', jobs: [bg('done')] });
  assert.equal(r.events.length, 1); assert.equal(r.events[0].pulse, 'jump');
  assert.match(r.events[0].say, /^「一个特别特别特别长的任务标题需…」做完了$/);
  // Code 会话：在跑 → 做完
  const step5 = core.createLinker();
  step5({ mode: 'code', code: { id: 's1', executor: 'codex', running: true } });
  r = step5({ mode: 'code', code: { id: 's1', executor: 'codex', status: 'done' } });
  assert.deepEqual(r.events, [{ pulse: 'jump', say: '做完了' }]);
  // 换了一个会话再看到做完：不算
  r = step5({ mode: 'code', code: { id: 's2', executor: 'codex', status: 'done' } });
  assert.deepEqual(r.events, []);
});

test('联动结果喂进状态机：等你压过在跑，做完跳一下回待机', () => {
  let t = 0;
  const timers = [];
  const m = core.createMachine({ now: () => t, schedule: (fn, ms) => { timers.push({ at: t + ms, fn }); return timers.length; }, cancel: () => {} });
  const step = core.createLinker();
  const feed = (v) => { const r = step(v); m.set(r.state); for (const e of r.events) m.pulse(e.pulse); return r; };
  feed({ mode: 'task', job: 'a', jobs: [{ id: 'a', status: 'running' }] });
  assert.equal(m.state, 'running');
  t = 1000;
  feed({ mode: 'task', job: 'a', jobs: [{ id: 'a', status: 'awaiting' }] });
  assert.equal(m.state, 'waiting');
  t = 2000;
  feed({ mode: 'task', job: 'a', jobs: [{ id: 'a', status: 'running' }] });
  t = 3000;
  feed({ mode: 'task', job: 'a', jobs: [{ id: 'a', status: 'done' }] });
  assert.equal(m.base, 'idle'); assert.equal(m.state, 'jump');
  m.dispose();
});
