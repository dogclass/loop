'use strict';
// remote/time.js：不管 VPS 系统时区是什么，给人看的时间都是北京时间（台账 #43）
const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const bjt = require('../time.js');

// 2026-11-28 06:05:09 UTC = 北京 14:05:09
const T = Date.UTC(2026, 10, 28, 6, 5, 9);

test('各种格式都是北京时间', () => {
  assert.strictEqual(bjt.hhmm(T), '14:05');
  assert.strictEqual(bjt.hms(T), '14:05:09');
  assert.strictEqual(bjt.md(T), '11-28');
  assert.strictEqual(bjt.mdhm(T), '11-28 14:05');
  assert.strictEqual(bjt.ymd(T), '2026-11-28');
  assert.strictEqual(bjt.stamp(T), '20261128-140509');
  assert.strictEqual(bjt.stamp(T, '-', '_', false), '2026-11-28_1405');
  assert.strictEqual(bjt.hour(T), 14);
});

test('跨日：UTC 16 点以后是北京第二天', () => {
  const t = Date.UTC(2026, 11, 31, 16, 30);
  assert.strictEqual(bjt.mdhm(t), '01-01 00:30');
  assert.strictEqual(bjt.stamp(t, '', '-', false), '20270101-0030');
  assert.strictEqual(bjt.hour(t), 0);
});

test('认得时间戳、数字字符串、ISO 字符串、Date；认不出给空', () => {
  assert.strictEqual(bjt.hhmm(String(T)), '14:05');
  assert.strictEqual(bjt.hhmm(new Date(T).toISOString()), '14:05');
  assert.strictEqual(bjt.hhmm(new Date(T)), '14:05');
  for (const x of [undefined, null, '', 'abc', NaN, {}]) {
    assert.strictEqual(bjt.hhmm(x), '', String(x));
    assert.strictEqual(bjt.stamp(x), '');
  }
  assert.ok(Number.isNaN(bjt.hour('abc')));
});

test('换系统时区结果不变（模拟 VPS 是美西 / UTC）', () => {
  const code = `const b = require(${JSON.stringify(path.join(__dirname, '..', 'time.js'))}); require('node:fs').writeSync(1, b.mdhm(${T}) + '|' + b.hour(${T}))`;
  for (const tz of ['UTC', 'America/Los_Angeles', 'Asia/Shanghai']) {
    const r = spawnSync(process.execPath, ['-e', code], { env: { ...process.env, TZ: tz }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    assert.ifError(r.error);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(r.stdout, '11-28 14:05|14', tz);
  }
});
