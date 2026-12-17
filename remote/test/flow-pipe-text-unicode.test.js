'use strict';
// 备注 / 审查重点按 Unicode 字符（码点）截断：emoji 占两个 UTF-16 码元，不能提前截断或切开
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const pipes = require('../flow-pipe.js');

function harness(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-pipe-unicode-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return pipes({
    DIR: dir,
    EXEC: { codex: { name: 'Codex' }, opencode: { name: 'OpenCode' } },
    TERMINAL: new Set(), PATCH_MAX: 1e6, TOO_LONG: '太长',
    risks: () => [], readPatch: async () => ({ bytes: Buffer.alloc(0) }), save() {},
    create: async () => {}, find: () => null, approve: async () => true,
    reworkJob: async () => {}, commitJob: async () => '', findTpl: () => null,
    cancelJob() {}, event() {}, sourceOf: () => null,
    normJob: (b) => b, usable: () => ['codex', 'opencode'],
  });
}

test('emoji 按字符计数：30 个原样显示，40 个取前 29 个再加省略号', (t) => {
  const api = harness(t);
  const thirty = '😀'.repeat(30);
  const forty = '😀'.repeat(40);
  assert.equal(api.stepText({ type: 'review', executor: 'codex', focus: thirty }, 1), `2. Codex 审查（${thirty}）`);
  assert.equal(api.stepText({ type: 'review', executor: 'codex', focus: forty }, 1), `2. Codex 审查（${'😀'.repeat(29)}…）`);
  assert.equal(api.stepText({ type: 'job', job: { executor: 'opencode', mode: 'write' }, note: forty }, 0), `1. OpenCode 做（${'😀'.repeat(29)}…）`);
});

test('emoji 和中文混排：按字符截断，不把代理对切成两半', (t) => {
  const api = harness(t);
  const s = '字😀'.repeat(20);
  const text = api.stepText({ type: 'review', executor: 'codex', focus: s }, 2);
  const inner = text.slice('3. Codex 审查（'.length, -1);
  assert.equal(inner, Array.from(s).slice(0, 29).join('') + '…');
  assert.equal(Array.from(inner).length, 30);
});
