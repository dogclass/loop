'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

function setup(t, left) {
  const HOME = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'exam-acct-'));
  const CONF_DIR = path.join(HOME, 'conf');
  fs.mkdirSync(path.join(CONF_DIR, 'flow'), { recursive: true });
  t.after(() => fs.rmSync(HOME, { recursive: true, force: true, maxRetries: 3 }));
  const ai = {
    list: async () => ({ accounts: Object.keys(left).map(slot => ({ slot, current: slot === 'default', loggedIn: true })) }),
    quota: async (_, slot) => ({ data: { five_hour: { percent: 100 - left[slot] }, weekly: { percent: 0 }, reached: !left[slot] } })
  };
  return require('../../../remote/flow.js')({ HOME, CONF_DIR, getAi: () => ai }, { noTimers: true })._t;
}
const job = () => ({ id: 'example', executor: 'codex', mode: 'write', pick: { level: 'heavy' }, log: '' });

test('当前号用完时另外两个号里选余量最大的', async t => {
  const flow = setup(t, { default: 0, b: 64, c: 98 }), j = job();
  await flow.chooseAccount(j);
  assert.equal(j.useAcc, 'c');
});
test('未指定账号的重单只在所有号都不够时排队', async t => {
  const flow = setup(t, { default: 0, b: 90 });
  assert.equal(await flow.quotaGate(job()), true);
  assert.equal(await flow.quotaGate({ ...job(), account: 'default' }), false);
  assert.equal(await setup(t, { default: 3, b: 5 }).quotaGate(job()), false);
});
test('指定的账号充足时仍用原号', async t => {
  const flow = setup(t, { default: 80, b: 98 }), j = { ...job(), account: 'default' };
  assert.equal(await flow.quotaGate(j), true);
  assert.equal(j.useAcc, 'default');
});
