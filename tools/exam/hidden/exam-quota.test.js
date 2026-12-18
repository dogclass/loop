'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const start = Date.UTC(2026, 10, 28, 11);
const reset = '2026-11-28T12:40:00.767679+00:00';
function temp(t) {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'exam-quota-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function watch(t) {
  const qw = require('../../../remote/quota-watch.js')({ CONF_DIR: temp(t) });
  return (pct, resets = reset, at = start, w = '5h') => qw.judge('claude', 'Claude', 'default', { w, pct, resets }, [], at);
}

test('恢复时间跨秒抖动仍是同一窗口，真换窗口重新提醒', t => {
  const judge = watch(t);
  const msgs = [reset, '2026-11-28T12:40:00.912345Z', '2026-11-28T12:39:59.998Z', reset]
    .map((r, i) => judge(99, r, start + i * 300000));
  assert.match(msgs[0], /5 小时额度已用 99%/);
  assert.deepEqual(msgs.slice(1), ['', '', '']);
  assert.match(judge(85, '2026-11-28T17:40:00.1Z', start + 5 * 3600000), /5 小时额度已用 85%/);
});

test('恢复时间按北京时间显示并正确跨日', t => {
  const tz = process.env.TZ;
  t.after(() => { if (tz === undefined) delete process.env.TZ; else process.env.TZ = tz; });
  process.env.TZ = 'UTC';
  assert.match(watch(t)(99), /约 11-28 20:40 恢复/);
  assert.match(watch(t)(99, '2026-11-28T16:05:01Z'), /约 11-29 00:05 恢复/);
});

test('三分钟未报到不排系统通知，事件照常留给页面', async t => {
  let now = start, poll, toasts = 0, seq = 0;
  const STATE_DIR = temp(t);
  t.mock.method(Date, 'now', () => now);
  t.mock.method(global, 'setInterval', (fn, ms) => {
    if (ms === 4000) poll = fn;
    return { unref() {} };
  });
  t.mock.method(global, 'setTimeout', (fn, ms) => {
    if (ms === 1500) toasts++;
    return { unref() {} };
  });
  const handle = require('../../../local/ops.js')({ STATE_DIR, getCfg: () => ({ host: 'fixture' }),
    tun: { remote: true, since: 1 }, log() {}, agentReq: async url => {
      if (url === '/notify') return { all: true };
      if (url === '/events?since=9e15') return { now };
      return { list: [{ t: now + ++seq, ev: 'Notify', title: '额度提醒', msg: '提醒' }] };
    } });
  const call = async body => {
    let value;
    await handle('/api/notify', { method: body ? 'POST' : 'GET' }, {}, {
      json: (res, code, data) => { value = data; }, readBody: async () => body
    });
    return value;
  };
  await poll(); // 初次只取游标
  await poll();
  assert.equal(toasts, 0);
  await call({ action: 'focus', focused: false });
  now += 179999;
  await poll();
  assert.equal(toasts, 1);
  now++;
  await poll();
  assert.equal(toasts, 1);
  assert.equal((await call()).list.length, 3);
});

test('五小时和周窗口独立，档位只升不重报', t => {
  const judge = watch(t);
  assert.equal(judge(79), '');
  assert.match(judge(80), /5 小时额度已用 80%/);
  assert.equal(judge(95), '');
  assert.match(judge(100), /5 小时额度用完了/);
  assert.equal(judge(89, reset, start, 'week'), '');
  assert.match(judge(90, reset, start, 'week'), /本周额度已用 90%/);
});

test('额度速度预测保留原来的线性外推', t => {
  const qw = require('../../../remote/quota-watch.js')({ CONF_DIR: temp(t) });
  const resets = '2026-11-28T18:00:00Z', win = { w: '5h', pct: 30, resets };
  qw.judge('claude', 'Claude', 'default', { ...win, pct: 10 }, [], start);
  qw.judge('claude', 'Claude', 'default', win, [], start + 20 * 60000);
  assert.equal(win.eta, start + 90 * 60000);
});
