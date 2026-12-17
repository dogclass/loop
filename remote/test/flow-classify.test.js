'use strict';
// 额度 / 余额 / 限流 / 登录报错分类：这几条正则一坏，换号续做就静默失效。样本在 fixtures/errors.json。
// 跑法：node --test remote/test/*.test.js
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { classify, CODEX_QUOTA_RE, PAY_RE } = require('../flow-classify.js');
const { cases } = require(path.join(__dirname, 'fixtures', 'errors.json'));

for (const c of cases) {
  test(`认成 ${c.expect || '（认不出）'}：${c.text.slice(0, 50)}`, () => {
    assert.strictEqual(classify(c.text, { executor: c.executor, free: c.free }), c.expect);
  });
}

test('付费模型没钱不会被当成免费限流，免费模型没钱算限流（换下一个免费的）', () => {
  assert.strictEqual(classify('Insufficient Balance', { executor: 'opencode', free: false }), 'pay');
  assert.strictEqual(classify('Insufficient Balance', { executor: 'opencode', free: true }), 'free_limit');
});

test('Codex 额度正则只对 Codex 生效；「quota」这个宽词不会让付费模型被冷却', () => {
  assert.notStrictEqual(classify('usage_limit_exceeded', { executor: 'opencode' }), 'codex_quota');
  assert.strictEqual(classify('quota exceeded for this minute', { executor: 'opencode', free: false }), '');
  assert.ok(CODEX_QUOTA_RE.test('Your workspace is out of credits'));
  assert.ok(PAY_RE.test('余额不足'));
});

test('空报错不分类', () => {
  assert.strictEqual(classify('', { executor: 'codex' }), '');
  assert.strictEqual(classify('   \n', { executor: 'codex' }), '');
});

test('对话里主控「模型用不了」的原文都认得出', () => {
  const { chatModel } = require(path.join(__dirname, 'fixtures', 'errors.json'));
  const { CHAT_MODEL_RE } = require('../flow-classify.js');
  assert.ok(chatModel.length);
  for (const t of chatModel) assert.ok(CHAT_MODEL_RE.test(t), t);
  assert.ok(!CHAT_MODEL_RE.test('目录不存在：/home/dev/x'));
});

test('验收输出里的环境类失败认得出，测试名带「额度」「限流」「超时」的代码失败不误认', () => {
  const { verifyEnv, verifyCode } = require(path.join(__dirname, 'fixtures', 'errors.json'));
  const { VERIFY_ENV_RE } = require('../flow-classify.js');
  assert.ok(verifyEnv.length && verifyCode.length);
  for (const t of verifyEnv) assert.ok(VERIFY_ENV_RE.test(t), t);
  for (const t of verifyCode) assert.ok(!VERIFY_ENV_RE.test(t), t);
});

test('反重力账号额度用完只对反重力生效，恢复时间从 Resets in 读', () => {
  const { resetsIn } = require('../flow-classify.js');
  const AGY = 'error: Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h30m18s. (response may be truncated) AGY_ERROR:';
  assert.strictEqual(classify(AGY, { executor: 'agy' }), 'agy_quota');
  assert.notStrictEqual(classify(AGY, { executor: 'codex' }), 'agy_quota');
  assert.notStrictEqual(classify(AGY, { executor: 'opencode' }), 'agy_quota');
  assert.strictEqual(classify('quota exceeded for this minute', { executor: 'agy' }), '');
  assert.strictEqual(resetsIn(AGY), (2 * 3600 + 30 * 60 + 18) * 1e3);
  assert.strictEqual(resetsIn('Resets in 45m'), 45 * 60e3);
  assert.strictEqual(resetsIn('Resets in 1d 2h'), 26 * 3600e3);
  assert.strictEqual(resetsIn('quota reached'), 0);
});

test('只有 Codex 的 402 或空间停用归账号额度', () => {
  for (const err of ['HTTP 402', 'deactivated_workspace'])
    assert.strictEqual(classify(err, { executor: 'codex' }), 'codex_quota');
  assert.strictEqual(classify('HTTP 402 deactivated_workspace', { executor: 'opencode' }), 'pay');
});
