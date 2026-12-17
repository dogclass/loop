'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseLine, answer } = require('../node-output.js');
const samples = {
  codex: [{ type: 'thread.started', thread_id: 's1' }, { type: 'item.completed', item: { type: 'command_execution' } },
    { type: 'item.completed', item: { type: 'agent_message', text: '完成' } }, { type: 'turn.completed', usage: { input_tokens: 2, output_tokens: 3 } }],
  claude: [{ type: 'system', subtype: 'init', session_id: 's1' },
    { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read' }, { type: 'text', text: '中间结果' }] } },
    { type: 'result', is_error: false, result: '完成', usage: { input_tokens: 2, output_tokens: 3 }, total_cost_usd: 0.1 }],
  opencode: [{ type: 'step_start', sessionID: 's1' }, { type: 'text', part: { type: 'text', text: '完成' } },
    { type: 'step_finish', part: { tokens: { input: 2, output: 3 } } }],
};
for (const [executor, events] of Object.entries(samples)) test(executor + ' 逐行提取会话、回复、工具和用量', () => {
  const state = { executor, out: { cmds: 0, msgs: [], text: [] } };
  for (const e of events) parseLine(state, JSON.stringify(e));
  assert.equal(state.sid, 's1');
  assert.deepEqual(state.tok, { in: 2, out: 3, cached: 0 });
  assert.equal(answer(state), '完成');
  assert.equal(state.out.cmds, executor === 'opencode' ? 0 : 1);
  if (executor === 'claude') assert.equal(state.ledgerCost, 0.1);
});
test('Claude 的失败 result 可以只有 errors，没有回复文本', () => {
  const state = { executor: 'claude', out: { cmds: 0, msgs: [], text: [] } };
  parseLine(state, JSON.stringify({ type: 'result', subtype: 'error_during_execution',
    is_error: true, session_id: 's1', errors: ['usage limit reached'] }));
  assert.match(state.out.err, /usage limit reached/);
  assert.equal(state.sid, 's1');
});

// 执行者进度卡：三家事件 → 最近一步摘要（exec-act.js），命令里的密钥不带出来
const act = require('../exec-act.js');
const run = (executor, events) => {
  const state = { executor, out: { cmds: 0, msgs: [], text: [] } };
  for (const e of events) parseLine(state, JSON.stringify(e));
  return act.view(state.out.act);
};
test('最近一步：Codex 的命令开跑就显示（started/completed 只数一次）、改文件数文件、中途说明取第一句', () => {
  const v = run('codex', [
    { type: 'item.started', item: { id: 'c1', type: 'command_execution', command: "bash -lc 'cd /work && npm test -- --grep x'" } },
    { type: 'item.completed', item: { id: 'c1', type: 'command_execution', command: "bash -lc 'cd /work && npm test -- --grep x'" } },
    { type: 'item.completed', item: { id: 'f1', type: 'file_change', changes: [{ path: '/work/a.js', kind: 'update' }, { path: '/work/lib/b.js', kind: 'add' }] } },
    { type: 'item.completed', item: { id: 'f2', type: 'file_change', changes: [{ path: '/work/a.js', kind: 'update' }] } },
  ]);
  assert.equal(v.tools, 3);
  assert.equal(v.files, 2, '同一个文件改两次算一个');
  assert.equal(v.step, '改 a.js');
  assert.equal(v.kind, 'edit');
  const s = run('codex', [{ type: 'item.started', item: { id: 'c2', type: 'command_execution', command: "bash -lc 'cd /work && npm test'" } }]);
  assert.equal(s.step, '跑 npm test');
  assert.equal(s.kind, 'run');
  const m = run('codex', [{ type: 'item.completed', item: { id: 'm', type: 'agent_message', text: '## 先读验收文档。\n然后逐项核对' } }]);
  assert.equal(m.step, '先读验收文档。');
  assert.equal(m.kind, 'say');
  assert.equal(m.tools, 0);
});
test('最近一步：Claude 的 tool_use 取文件名 / 命令开头，文字当说明；子代理、待办也有说法', () => {
  const v = run('claude', [{ type: 'assistant', message: { content: [
    { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'C:\\Users\\某人\\proj\\local\\public\\loop\\loop-code.js' } },
  ] } }]);
  assert.equal(v.step, '读 loop-code.js', '只留文件名，不带用户目录');
  const e = run('claude', [{ type: 'assistant', message: { content: [
    { type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: '/w/a.js' } },
    { type: 'tool_use', id: 't2', name: 'MultiEdit', input: { file_path: '/w/b.js' } },
    { type: 'tool_use', id: 't3', name: 'Bash', input: { command: 'npm test 2>&1 | tail -20' } },
  ] } }]);
  assert.deepEqual([e.step, e.tools, e.files], ['跑 npm test 2>&1', 3, 2]);
  const t = run('claude', [{ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'x', name: 'Task', input: {} }, { type: 'text', text: '三路并行审查已派出，等结果汇总' }] } }]);
  assert.deepEqual([t.step, t.kind, t.tools], ['三路并行审查已派出，等结果汇总', 'say', 1]);
});
test('最近一步：命令里的密钥一律不带出来（环境变量赋值、--token、Bearer、URL 账号、长串）', () => {
  const secret = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789';
  for (const command of [
    `OPENAI_API_KEY=${secret} node run.js`,
    `curl -H "Authorization: Bearer ${secret}" https://x.example/api`,
    `gh api --token ${secret} repos`,
    `git clone https://user:${secret}@github.com/a/b.git`,
    `node deploy.js ${secret}`,
    `export GITHUB_TOKEN=${secret}; npm publish`,
  ]) {
    const codex = run('codex', [{ type: 'item.started', item: { id: 'c', type: 'command_execution', command: command } }]);
    const claude = run('claude', [{ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't', name: 'Bash', input: { command } }] } }]);
    for (const v of [codex, claude]) {
      assert.ok(v.step.startsWith('跑 '), v.step);
      assert.ok(!v.step.includes('abcdefghij'), command + ' → ' + v.step);
    }
  }
  assert.equal(act.cmdHead(`export GITHUB_TOKEN=${secret}; npm publish`), 'npm publish');
  // 说明里贴了密钥也打码
  const m = run('claude', [{ type: 'assistant', message: { content: [{ type: 'text', text: `用 key=${secret} 调接口` }] } }]);
  assert.ok(!m.step.includes('abcdefghij'), m.step);
});
test('最近一步：OpenCode 的 tool / text；没有步骤的事件不建 act', () => {
  const v = run('opencode', [{ type: 'tool_use', part: { type: 'tool', tool: 'bash', callID: 'k', state: { status: 'completed', input: { command: 'pnpm lint' } } } }]);
  assert.deepEqual([v.step, v.tools], ['跑 pnpm lint', 1]);
  assert.equal(run('codex', samples.codex.slice(0, 1)), null);
});
test('节流：2 秒内最多一次，中间的并成最后一次送出', () => {
  let t = 0; const timers = [], calls = [];
  const th = act.throttle(() => calls.push(t), 2000, { now: () => t, timers: { setTimeout: (fn, ms) => { timers.push({ fn, at: t + ms }); return timers.length; }, clearTimeout: () => { timers.length = 0; } } });
  th.poke(); t = 500; th.poke(); t = 900; th.poke();
  assert.deepEqual(calls, [0]);
  assert.equal(timers.length, 1);
  t = 2000; timers.shift().fn();
  assert.deepEqual(calls, [0, 2000]);
  t = 5000; th.poke();
  assert.deepEqual(calls, [0, 2000, 5000]);
});
