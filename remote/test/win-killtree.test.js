'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { killTree } = require('../platform/win32.js');

const fail = status => { throw Object.assign(Error('taskkill'), { status }); };

test('taskkill 报部分失败后重试，第二次进程已不在算结束成功', () => {
  const calls = [];
  killTree(42, args => { calls.push(args); if (calls.length === 1) fail(255); fail(128); });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], ['/T', '/F', '/PID', '42']);
});

test('taskkill 一次成功不重试；一直失败三次后报错', () => {
  let n = 0;
  killTree(7, () => { n++; });
  assert.equal(n, 1);
  n = 0;
  assert.throws(() => killTree(7, () => { n++; fail(1); }), /无法结束节点进程树/);
  assert.equal(n, 3);
});
