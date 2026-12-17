'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { keeper, EVERY, RETRY } = require('../../local/agy-update.js');
const { AGY_NO_UPDATE, agyEnv } = require('../platform/account-cli.js');

function setup(t, results) {
  const dir = fs.mkdtempSync(path.join(process.env.VPSC_TEST_TMP || os.tmpdir(), 'agy-update-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const calls = [], logs = [];
  let clock = 1e6, idle = true;
  const k = keeper({ dir, bin: () => 'agy.exe', env: () => ({ X: '1' }), idle: () => idle, log: text => logs.push(text), now: () => clock,
    run: async (exe, args, opts) => {
      calls.push({ exe, args, opts });
      const r = results.shift();
      if (r instanceof Error) throw r;
      return { code: r.code, stdout: Buffer.from(r.out), stderr: Buffer.alloc(0) };
    } });
  return { k, dir, calls, logs, advance: ms => { clock += ms; }, setIdle: v => { idle = v; } };
}

test('关自动更新只认 true，agyEnv 每次都带上', () => {
  assert.deepEqual({ ...AGY_NO_UPDATE }, { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' });
  assert.equal(agyEnv({}, 'h', { windows: true }).AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
  assert.equal(agyEnv({}, 'h', { windows: false }).AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
});

test('空闲且到期才隐藏运行 agy update，已是最新不记日志，6 小时后再查', async t => {
  const a = setup(t, [{ code: 0, out: 'current version 1.5.28\nYou are already on the latest version.\n' }, { code: 0, out: 'Updated 1.5.28 -> 1.5.29\n' }]);
  a.setIdle(false);
  await a.k.tick();
  assert.equal(a.calls.length, 0);
  a.setIdle(true);
  await a.k.tick();
  assert.deepEqual(a.calls.map(c => c.args), [['update']]);
  assert.deepEqual(a.calls[0].opts.env, { X: '1' });
  assert.deepEqual(a.logs, []);
  a.advance(EVERY - 1);
  await a.k.tick();
  assert.equal(a.calls.length, 1);
  a.advance(1);
  await a.k.tick();
  assert.equal(a.calls.length, 2);
  assert.deepEqual(a.logs, ['反重力已更新到 1.5.29']);
});

test('失败或抛错 1 小时后重试，并发调用只跑一次', async t => {
  const a = setup(t, [{ code: 1, out: 'failed to fetch manifest' }, Error('执行超时'), { code: 0, out: 'already on the latest' }]);
  await Promise.all([a.k.tick(), a.k.tick()]);
  assert.equal(a.calls.length, 1);
  assert.deepEqual(a.logs, ['反重力更新失败，1 小时后重试']);
  a.advance(RETRY);
  await a.k.tick();
  assert.equal(a.calls.length, 2);
  assert.equal(a.logs.length, 2);
  a.advance(RETRY);
  await a.k.tick();
  assert.equal(a.calls.length, 3);
  assert.equal(JSON.parse(fs.readFileSync(path.join(a.dir, 'agy-update.json'), 'utf8')).ok, true);
});
