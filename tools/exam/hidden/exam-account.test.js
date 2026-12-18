'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { rank } = require('../../../remote/flow-acct.js');
const H = 3600000, now = Date.UTC(2026, 10, 28);
const row = (slot, left, until = 0) => ({ slot, until, five: { left, reset: now + H, length: 5 * H },
  week: { left: 50, reset: now + 144 * H, length: 168 * H } });
const pick = (rows, wait = false, current) => rank(rows, { cost: { five: 15, week: 3 }, now, wait, current });

test('不等的单也不能选用光或冷却号，有一点余量仍可用', () => {
  const zero = row('z', 0), cool = row('c', 80, now + H);
  const r = pick([zero]);
  assert.equal(r.slot, null);
  assert.equal(r.retryAt, now + H);
  assert.equal(pick([cool]).slot, null);
  assert.equal(pick([zero, row('b', 2)]).slot, 'b');
});

async function cooldown(t, message, used = 100) {
  const HOME = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'exam-acct-'));
  const CONF_DIR = path.join(HOME, 'conf');
  fs.mkdirSync(path.join(CONF_DIR, 'flow'), { recursive: true });
  t.after(() => fs.rmSync(HOME, { recursive: true, force: true, maxRetries: 3 }));
  const ai = {
    list: async () => ({ accounts: [{ slot: 'a', current: true, loggedIn: true }] }),
    quota: async () => ({ data: { five_hour: { percent: used, resetsAt: now + 45 * 60000 },
      weekly: { percent: 40, resetsAt: now + 48 * H } } })
  };
  const flow = require('../../../remote/flow.js')({ HOME, CONF_DIR, getAi: () => ai }, { noTimers: true });
  const j = { id: 'test', executor: 'codex', mode: 'write', pick: { level: 'heavy' }, useAcc: 'a', prompt: '改', log: '' };
  assert.equal(await flow._t.quotaSwitch(j, message), false);
  return JSON.parse(fs.readFileSync(path.join(CONF_DIR, 'flow', 'cooldown.json')))['codex:a'].until;
}

test('撞墙没给时间按用尽窗口的真实重置冷却', async t => {
  t.mock.method(Date, 'now', () => now);
  assert.equal(await cooldown(t, 'Your workspace is out of credits'), now + 45 * 60000);
  assert.equal(await cooldown(t, 'Your workspace is out of credits', 30), now + 5 * H);
});
test('报错时间偏晚仍采用接口的更早重置', async t => {
  t.mock.method(Date, 'now', () => now);
  assert.equal(await cooldown(t, "You've hit your usage limit. try again at 2026-11-28T08:00:00Z."), now + 45 * 60000);
  assert.equal(await cooldown(t, "You've hit your usage limit. try again at 2026-11-28T00:15:00Z."), now + 15 * 60000);
});

test('重单继续等留底，两个号取最早可用时间', () => {
  const a = row('a', 3), b = row('b', 4);
  a.week.left = 0;
  b.five.reset = now + 4 * H;
  const r = pick([a, b], true);
  assert.equal(r.slot, null);
  assert.equal(r.retryAt, now + 4 * H);
});
test('余量相近的可用号仍优先当前号', () => {
  assert.equal(pick([row('a', 53), row('b', 52)], false, 'b').slot, 'b');
});
