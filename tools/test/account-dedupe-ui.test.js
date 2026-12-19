'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

test('三家卡片的重复标记、单个和批量移除确认，以及批量部分失败', async () => {
  const calls = [], dialogs = [], toasts = [];
  let confirmed = false, loadedClaude = 0;
  const elements = new Map();
  const rows = [
    { slot: 'default', duplicateOf: 'current', removable: false },
    { slot: 'current', duplicateOf: null, removable: false },
    { slot: 'copy', duplicateOf: 'current', removable: true },
    { slot: 'busy', duplicateOf: 'current', removable: true },
    { slot: 'unique', duplicateOf: null, removable: true },
  ];
  const context = vm.createContext({
    store: { get: () => 'claude' }, document: { addEventListener() {} }, ACTS: {}, S: { usage: {} },
    $: (selector) => {
      if (!elements.has(selector)) elements.set(selector, {});
      return elements.get(selector);
    },
    esc: (s) => String(s), friendlyErr: (e) => e.message,
    ask: async (title, opts) => { dialogs.push({ title, ...opts }); return confirmed ? {} : null; },
    toast: (text, kind) => toasts.push({ text, kind }),
    loadAccounts: async () => { loadedClaude++; },
    vps: async (url, opts) => {
      if (url.startsWith('/ai/duplicates?')) return { accounts: rows };
      if (url.startsWith('/ai/accounts?')) return { installed: true, accounts: rows };
      assert.equal(url, '/ai/account-remove');
      assert.equal(opts.method, 'POST');
      calls.push(opts.body);
      if (opts.body.id.endsWith(':busy')) throw new Error('工作流单 j1 正在使用此账号');
    },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../../local/public/ai.js'), 'utf8'), context);
  for (const tool of ['codex', 'agy', 'claude']) {
    await context.loadAccountDedupe(tool);
    assert.match(vm.runInContext(`duplicateBadge('${tool}', 'copy')`, context), /重复（同 current）/);
    assert.equal(context.accountRemoveButton(tool, 'default'), '');
    assert.equal(context.accountRemoveButton(tool, 'current'), '');
    assert.match(context.accountRemoveButton(tool, 'unique'), /data-act="ai-remove"/);
    assert.match(context.bulkAccountRemove(tool), /移除全部重复（2 个）/);
  }
  await context.ACTS['ai-remove']({ dataset: { tool: 'codex', slot: 'copy' } });
  assert.match(dialogs[0].text, /copy[^]*登录.*回收站.*30 天/);
  assert.deepEqual(calls, []);
  confirmed = true;
  await context.ACTS['ai-remove']({ dataset: { tool: 'agy', slot: 'unique' } });
  await context.ACTS['ai-remove-all']({ dataset: { tool: 'claude' } });
  assert.match(dialogs[2].text, /copy.*busy[^]*登录.*回收站.*30 天/);
  assert.deepEqual(calls.map((b) => [b.action, b.id, b.duplicateOf]), [
    ['account-remove', 'agy:unique', null], ['account-remove', 'claude:copy', 'current'], ['account-remove', 'claude:busy', 'current'],
  ]);
  assert.equal(loadedClaude, 1);
  assert.ok(toasts.some((t) => t.kind === 'ok' && t.text.includes('已移除 1 个 Claude 账号')));
  assert.ok(toasts.some((t) => t.kind === 'err' && t.text.includes('j1')));
});
