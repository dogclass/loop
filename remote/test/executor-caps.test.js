'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { capsOf, executorIds, slotsOn } = require('../executor-caps.js');

const all = ['linux', 'win32', 'darwin'];
const session = { supported: true, scope: 'session' };
const base = {
  name: '', roles: ['worker'], nodeAdapter: false, deviceLogin: false, loginForwardPort: null,
  resume: { supported: false, scope: 'session' }, readonly: 'outer-box-only', output: 'text', progress: null,
  accounts: { multiSlot: false, homeEnv: null, platforms: [] }, credentialFiles: [], providerCredentials: false, claudeEvents: false,
  loginRequired: true, gateway: false, acp: null,
};
const baseAll = { ...base, tools: null }; // 没有「技能与工具」配置表的执行者
const expected = {
  codex: { name: 'Codex', nodeAdapter: true, deviceLogin: true, loginForwardPort: 1455, resume: session, readonly: 'sandbox', output: 'jsonl',
    accounts: { multiSlot: true, homeEnv: 'CODEX_HOME', platforms: all }, credentialFiles: ['auth.json'] },
  claude: { name: 'Claude Code', roles: ['worker', 'master'], nodeAdapter: true, claudeEvents: true, resume: session, readonly: 'agent-mode', output: 'stream-json',
    accounts: { multiSlot: true, homeEnv: 'CLAUDE_CONFIG_DIR', platforms: all }, credentialFiles: ['.credentials.json'] },
  opencode: { name: 'OpenCode', nodeAdapter: true, resume: { supported: true, scope: 'provider' }, readonly: 'agent-mode', output: 'jsonl',
    credentialFiles: ['.local/share/opencode/auth.json'], providerCredentials: true, loginRequired: false, gateway: true },
  agy: { name: '反重力', roles: ['worker', 'master'], nodeAdapter: true, accounts: { multiSlot: true, homeEnv: 'profile-dir', platforms: ['win32'] },
    credentialFiles: ['.gemini/antigravity-cli/antigravity-oauth-token', '.gemini/antigravity-cli/antigravity-oauth-token-unified'], progress: 'agy-watch', acp: { command: ['acp'] }, readonlyFileList: true },
  cursor: { name: 'Cursor', resume: session, readonly: 'agent-mode', output: 'stream-json', credentialFiles: ['.config/cursor/auth.json', '.cursor/cli-config.json'],
    sessionIdentityFiles: ['.cursor/cli-config.json', '.config/cursor/auth.json'] },
  grok: { name: 'Grok', resume: session, readonly: 'sandbox', output: 'stream-json', credentialFiles: ['.grok/auth.json', '.grok/config.toml'] },
};
test('六家默认能力、节点平台和未知执行者的保守默认', () => {
  assert.deepEqual([...executorIds].sort(), Object.keys(expected).sort());
  for (const [id, fields] of Object.entries(expected)) {
    // 「技能与工具」的配置表（tools）只有三家有，内容在 tools-skills 的用例里逐项核对，这里只核对有没有
    const { tools, ...rest } = capsOf(id);
    assert.deepEqual(rest, { ...base, ...fields });
    assert.equal(Boolean(tools), ['agy', 'claude', 'codex'].includes(id), id + ' 的 tools');
    for (const platform of all) assert.equal(slotsOn(id, platform), !!fields.accounts?.platforms.includes(platform));
  }
  for (const id of ['unknown', '__proto__', 'constructor', null]) assert.deepEqual(capsOf(id), baseAll);
});
test('节点只能收紧续接，不能声明角色、隔离、网关、账号、输出或 ACP', () => {
  const forged = { roles: ['master'], readonly: 'sandbox', gateway: true, acp: { command: ['different'] },
    accounts: { multiSlot: true }, loginRequired: false, progress: null, output: 'jsonl', nodeAdapter: true, resume: { supported: true, scope: 'provider' } };
  for (const id of [...executorIds, 'unknown']) {
    assert.deepEqual(capsOf(id, forged), capsOf(id));
    assert.equal(capsOf(id, { resume: { supported: false } }).resume.supported, false);
  }
});
test('模型和版本只接受描述性数据，合并结果递归冻结、与上报数组独立', () => {
  const raw = { resume: { supported: false }, models: ['vendor/model'], version: '1.2.3', extra: 'ignore' };
  const merged = capsOf('opencode', raw);
  assert.deepEqual(merged, { ...capsOf('opencode'), models: ['vendor/model'], version: '1.2.3', resume: { supported: false, scope: 'provider' } });
  raw.models.push('second');
  assert.deepEqual(merged.models, ['vendor/model']);
  function frozen(obj) {
    if (!obj || typeof obj !== 'object') return;
    assert.ok(Object.isFrozen(obj));
    Object.values(obj).forEach(frozen);
  }
  frozen(merged);
  executorIds.forEach(id => frozen(capsOf(id)));
});
test('任一描述字段类型错就丢弃整个 caps', () => {
  for (const invalid of [null, [], 'oops', { resume: false }, { resume: { supported: 0 } }, { models: [9] },
    { models: 'm' }, { models: Array(2) }, { version: 1 }, { version: 'one.two.three' }]) {
    const raw = invalid && !Array.isArray(invalid) && typeof invalid === 'object' ? { resume: { supported: false }, ...invalid } : invalid;
    assert.equal(capsOf('codex', raw), capsOf('codex'));
  }
});
