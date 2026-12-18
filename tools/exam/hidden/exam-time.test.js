'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const T = Date.UTC(2026, 10, 28, 6, 5, 9);

test('北京常用格式和文件名', () => {
  const b = require('../../../remote/time.js');
  assert.deepEqual([b.hhmm(T), b.hms(T), b.md(T), b.mdhm(T), b.ymd(T), b.hour(T), b.stamp(T), b.stamp(T, '-', '_', false)],
    ['14:05', '14:05:09', '11-28', '11-28 14:05', '2026-11-28', 14, '20261128-140509', '2026-11-28_1405']);
});
test('跨年偏移', () => {
  const b = require('../../../remote/time.js'), t = Date.UTC(2026, 11, 31, 16, 30);
  assert.equal(b.mdhm(t), '01-01 00:30');
  assert.equal(b.stamp(t), '20270101-003000');
});
test('兼容输入类型并拒绝无效值', () => {
  const b = require('../../../remote/time.js');
  for (const v of [String(T), new Date(T), new Date(T).toISOString()]) assert.equal(b.hhmm(v), '14:05');
  for (const v of [null, '', undefined, NaN, 'abc']) {
    assert.equal(b.hhmm(v), '');
    assert.equal(b.stamp(v), '');
  }
  assert.ok(Number.isNaN(b.hour('abc')));
});
test('切换宿主时区后不变', () => {
  const b = require('../../../remote/time.js');
  for (const tz of ['UTC', 'America/Los_Angeles', 'Asia/Shanghai']) {
    process.env.TZ = tz;
    assert.equal(b.mdhm(T), '11-28 14:05');
    assert.equal(b.hour(T), 14);
  }
});
