'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const guard = require('../guard.js');
const tiers = require('../../remote/phone-tiers.js');

test('守卫按字面量核对四种手机按钮的完整方法、路径和动作名，也检查深层目录的直接联网', () => {
  const file = 'local/public/loop/nested/new.js';
  const source = [
    "window.LoopPhone?.can('POST', '/api/vps/flow/action', 'new-action')",
    "flPhoneCan('POST', '/flow/status')",
    'bdCan("DELETE", "/board/ticket?id=1")',
    "pCan(\n 'get', '/api/media/preview')",
    "pCan('POST', '/flow/action', 'another-action')",
    "LoopPhone.can('POST', '/flow/code/session', 'bad-session')",
    "window.LoopPhone?.can('POST','/api/vps/flow/code/revert','bad-revert')",
    "LoopPhone.can('POST', '/flow/action')",
    "flPhoneCan?.('GET', '/api/flow/job?x=1', )",
    "bdCan('POST', '/flow/action', name)",
  ].join('\n');
  const issues = guard.phoneTiers({ [file]: source }, {}).map(x => x.key);
  for (const key of ['POST /flow/action#new-action', 'POST /flow/status', 'DELETE /board/ticket',
    'GET /api/media/preview', 'POST /flow/action#another-action', 'POST /flow/action', 'GET /flow/job',
    'POST /flow/code/session#bad-session', 'POST /flow/code/revert#bad-revert']) assert.ok(issues.includes(key), key);
  assert.ok(!issues.includes('POST /flow/action#name'));
  const rule = guard.LINE_RULES.find(r => r.id === 'phone-direct-network');
  assert.ok(rule.deep && rule.files(file));
  for (const line of ['fetch(url)', 'await window.fetch (url)', 'globalThis.fetch(url)', 'new XMLHttpRequest()'])
    assert.ok(rule.test(line), line);
  for (const line of ['api(url)', 'vps(url)', 'window.LoopPhone.fetch(url)']) assert.ok(!rule.test(line), line);
});

test('守卫对照电脑分发和界面调用，新增未登记接口、已有接口加写方法、未登记动作或多余登记都会失败', t => {
  const rule = guard.WHOLE_RULES.find(r => r.id === 'phone-tiers');
  assert.deepEqual(rule.run(), []);
  const read = fs.readFileSync, flow = require.resolve('../../remote/flow.js');
  const ui = path.resolve(__dirname, '../../local/public/flow.js');
  const code = path.resolve(__dirname, '../../local/public/loop/loop-code.js');
  const sessions = require.resolve('../../remote/code-session.js');
  // 只给检查器看的副本，不改真实工作区。
  fs.readFileSync = function (file, ...args) {
    const s = read.call(this, file, ...args);
    if (file === flow) return s.replace("if (p === '/flow/summary'", [
      "if (b.action === 'added-act') return [200, {}];",
      "if (p === '/flow/added' && M === 'GET') return [200, {}];",
      "if (M === 'POST' && p === '/flow/summary') return [200, {}];",
      "if (p === '/flow/summary'",
    ].join('\n')).replaceAll("p === '/flow/ledger'", "p === '/flow/renamed'");
    if (file === ui) return s + "\nvps('/board/added'); vps('/flow/action', {method:'POST',body:{action:'new-ui'}});" +
      "\nbdPost('added', data); vps('/flow/status', { method: 'POST', body: {} }); api('/api/media/new/file');" +
      "\nvps('/flow/job?id=any', { timeout: 3000, method: 'POST' });" +
      "\nconst button = '<button data-a=\"extra-button\" data-act=\"fl-do\">操作</button>';";
    if (file === sessions) return s
      .replace("if (b.action === 'rewind')", "if (b.action === 'new-revert') return; if (b.action === 'rewind')")
      .replace("if (b.action === 'create')", "if (b.action === 'new-session' || b.action === '新增动作') return; if (b.action === 'create')")
      .replace("if (b.action === 'stop')", "if (b.action === 'rewind') return; if (b.action === 'stop')");
    if (file === code) return s + "\napi('new-read?' + q(data)); api('new-write', data); fetch('/api/new-local');" +
      "\napi('session', {action: 'ui-send'}); act({ action: 'ui-act' }); decide(f, 'ui-answer', {});" +
      "\nconst body = { action: 'ui-body' }; api('session', body); api('revert', {id, action:'ui-revert'})" +
      "\napi('session', {action:'after-revert'})\nnodeApi({action:'pick-dir'})\nact({action:'after-node'})" +
      "\napi('revert', { 'action': 'quoted-revert' });";
    return s;
  };
  t.after(() => { fs.readFileSync = read; });
  const keys = rule.run().map(x => x.key);
  for (const key of ['GET /flow/added', 'POST /flow/summary', 'POST /flow/action#added-act', 'GET /flow/ledger',
    '/board/added', 'POST /flow/action#new-ui', 'POST /board/added', 'POST /flow/status', 'GET /api/media/new/file',
    'GET /flow/code/new-read', 'POST /flow/code/new-write', '/api/new-local',
    'POST /flow/code/session#new-session', 'POST /flow/code/revert#new-revert', 'POST /flow/code/session#rewind',
    'POST /flow/code/session#ui-send', 'POST /flow/code/session#ui-act', 'POST /flow/code/session#ui-answer',
    'POST /flow/code/session#ui-body', 'POST /flow/code/revert#ui-revert', 'POST /flow/code/session#after-revert',
    'POST /flow/code/session#after-node', 'POST /flow/code/revert#quoted-revert', 'POST /flow/code/session#新增动作',
    'POST /flow/job', 'POST /flow/action#extra-button']) assert.ok(keys.includes(key), JSON.stringify(keys));
  assert.ok(guard.phoneTiers({}, { ...tiers, 'GET /board/no-such-api': 'view' }).some(x => x.key === 'GET /board/no-such-api'));
  const extra = guard.phoneTiers({ 'remote/agent.js': "if (p === '/speed' && M === 'GET') return test();" },
    { 'GET /speed': 'pc', 'POST /speed': 'pc' });
  assert.deepEqual(extra.map(x => x.key), ['POST /speed']);
  assert.ok(!keys.includes('POST /flow/code/session#pick-dir'));
});
