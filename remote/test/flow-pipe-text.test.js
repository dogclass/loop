'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const pipes = require('../flow-pipe.js');

function harness(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-pipe-text-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return pipes({
    DIR: dir,
    EXEC: { codex: { name: 'Codex' }, opencode: { name: 'OpenCode' } },
    TERMINAL: new Set(), PATCH_MAX: 1e6, TOO_LONG: '太长',
    risks: () => [], readPatch: async () => ({ bytes: Buffer.alloc(0) }), save() {},
    create: async () => {}, find: () => null, approve: async () => true,
    reworkJob: async () => {}, commitJob: async () => '', findTpl: (id) => id === 'tpl' ? { id, name: '模板名' } : null,
    cancelJob() {}, event() {}, sourceOf: () => null,
    normJob: (b) => b, usable: () => ['codex', 'opencode'],
  });
}

test('需求 1：派单 note 和审查 focus 去首尾空白并将连续空白（含换行）合成一个空格', (t) => {
  const api = harness(t);
  assert.equal(api.stepText({ type: 'job', job: { executor: 'opencode', mode: 'write' }, note: '  第一行  \n\t第二行   第三行  ' }, 0), '1. OpenCode 做（第一行 第二行 第三行）');
  assert.equal(api.stepText({ type: 'review', executor: 'codex', focus: '  检查   安全\n\t边界  ' }, 1), '2. Codex 审查（检查 安全 边界）');
});

test('需求 2、3：30 字以内原样显示，超过 30 字时取前 29 字并以省略号结尾', (t) => {
  const api = harness(t);
  const thirty = '字'.repeat(30);
  const forty = '字'.repeat(40);
  assert.equal(api.stepText({ type: 'review', executor: 'codex', focus: '安全' }, 1), '2. Codex 审查（安全）');
  assert.equal(api.stepText({ type: 'job', job: { executor: 'opencode', mode: 'write' }, note: thirty }, 0), `1. OpenCode 做（${thirty}）`);
  assert.equal(api.stepText({ type: 'job', job: { executor: 'opencode', mode: 'write' }, note: forty }, 0), `1. OpenCode 做（${'字'.repeat(29)}…）`);
  assert.equal(api.stepText({ type: 'review', executor: 'codex', focus: forty }, 2), `3. Codex 审查（${'字'.repeat(29)}…）`);
});

test('需求 4：note 或 focus 处理后为空时不显示括号', (t) => {
  const api = harness(t);
  assert.equal(api.stepText({ type: 'job', job: { executor: 'opencode', mode: 'write' }, note: ' \n\t ' }, 0), '1. OpenCode 做');
  assert.equal(api.stepText({ type: 'review', executor: 'codex', focus: ' \n\t ' }, 1), '2. Codex 审查');
});

test('需求 5：写验收测试、锁定测试、模板派单、等你确认和提交到 git 的文字格式不变', (t) => {
  const api = harness(t);
  assert.equal(api.stepText({ type: 'job', tests: true, job: { executor: 'codex', mode: 'write' }, note: '备注不显示' }, 0), '1. Codex 写验收测试（你过目）');
  assert.equal(api.stepText({ type: 'job', lockFrom: 0, job: { executor: 'opencode', mode: 'write' }, note: '备注不显示' }, 1), '2. OpenCode 做（锁定第 1 步的测试）');
  assert.equal(api.stepText({ type: 'job', tpl: 'tpl' }, 2), '3. 派单：模板名');
  assert.equal(api.stepText({ type: 'confirm' }, 3), '4. 等你确认');
  assert.equal(api.stepText({ type: 'commit' }, 4), '5. 提交到 git');
});
