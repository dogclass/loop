'use strict';
const crypto = require('node:crypto');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const { EventEmitter, once } = require('node:events');
const { PassThrough } = require('node:stream');
const { setTimeout: delay } = require('node:timers/promises');

const createCodeSession = require('../code-session.js');
const permMcp = require('../code-perm-mcp.js');
const codexClient = require('../code-codex.js');
const platform = require('../platform/index.js');
const { deferred } = require('./helpers/deferred.js');
const { waitFor } = require('./helpers/wait-for.js');

function mkTemp(t, prefix = 'vpsc-code-sess-') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  // 异步删 + 重试：node:test 按注册顺序跑 after，这个钩子早于关会话；Windows 上本轮结束后的 /context 子进程还占着目录时要等它退出
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 }));
  return dir;
}

function initGitRepo(dir) {
  const run = (...args) => cp.execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  run('init', '-q');
  run('config', 'user.name', 'tester');
  run('config', 'user.email', 'tester@example.com');
  fs.writeFileSync(path.join(dir, 'README.md'), '# demo\n');
  run('add', 'README.md');
  run('commit', '-qm', 'init');
}

function writeNodeExec(file, body) {
  fs.writeFileSync(file, body);
  return { cmd: process.execPath, args: [file] };
}

const CONTEXT_SAMPLE_MD = `# Context Usage

**Tokens:** 16k / 300k (5%)

### Estimated usage by category

| Category | Tokens | Percentage |
| --- | --- | --- |
| System prompt | 3.2k | 1.1% |
| System tools | 8.4k | 2.8% |
| System tools (deferred) | 1.5k | 0.5% |
| MCP tools | 600 | 0.2% |
| MCP server instructions | 300 | 0.1% |
| Memory files | 500 | 0.2% |
| Skills | 400 | 0.1% |
| Messages | 1.1k | 0.4% |
| Free space | 251k | 83.7% |
| Autocompact buffer | 33k | 11.0% |

### Memory Files

| File | Tokens |
| --- | --- |
| CLAUDE.md | 500 |

### Skills

| Skill | Tokens |
| --- | --- |
| deploy | 400 |

### MCP Tools

| Server | Tokens |
| --- | --- |
| github | 600 |
`;

// 假 Claude CLI：支持 --version、--help、--tools default 探测、stream-json 输出、--resume 校验、/context 合成回报，并可通过真实 code-perm-mcp.js 发批准/提问请求
function makeFakeClaude(dir, { supportAuto = true, fileName = 'fake-claude.js', version = '2.1.331' } = {}) {
  const file = path.join(dir, fileName);
  const helpLine = supportAuto
    ? '  --permission-mode <mode>  Permission mode (default, acceptEdits, auto, plan)\n  --permission-prompt-tool <tool>'
    : '  --permission-mode <mode>  Permission mode (default, acceptEdits, plan)\n  --permission-prompt-tool <tool>';
  return writeNodeExec(file, `
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const readline = require('node:readline');
const args = process.argv.slice(2);
const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
if (args.includes('--version')) {
  process.stdout.write('claude ${version}\\n');
  process.exit(0);
}
if (args.includes('--help')) {
  process.stdout.write(${JSON.stringify(helpLine)} + '\\n');
  process.exit(0);
}
const getArg = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : ''; };

// 默认内置工具探测（--tools default）：吐出 system/init 后等待被调用方立刻杀掉（不花额度）
if (getArg('--tools') === 'default') {
  const probeLog = process.env.FAKE_CLAUDE_PROBE_LOG || '';
  if (probeLog) fs.appendFileSync(probeLog, JSON.stringify({ args }) + '\\n');
  if (process.env.FAKE_CLAUDE_PROBE_FAIL === '1') {
    process.stderr.write('probe failed\\n');
    process.exit(1);
  }
  emit({
    type: 'system', subtype: 'init', session_id: 'probe-sid', model: 'claude-sonnet-5-5', cwd: process.cwd(),
    tools: ['Read', 'Write', 'Edit', 'Bash', 'Grep', 'Glob', 'mcp__github__search'],
  });
  setTimeout(() => process.exit(0), 1500);
  return;
}

let prompt = fs.readFileSync(0, 'utf8');
if (args.includes('--input-format')) {
  const content = JSON.parse(prompt.trim()).message.content;
  prompt = content.find((x) => x.type === 'text').text;
  if (process.env.FAKE_IMG_LOG) fs.writeFileSync(process.env.FAKE_IMG_LOG, JSON.stringify(content.filter((x) => x.type === 'image').map((x) => ({ mt: x.source.media_type, len: x.source.data.length }))));
}
const permMode = getArg('--permission-mode');
const resumeSid = getArg('--resume');
const mcpCfgArg = getArg('--mcp-config');
// 批准桥配置以本轮私有临时文件的路径传入（令牌不进命令行），读出文件内容
const mcpCfgRaw = mcpCfgArg && !mcpCfgArg.trim().startsWith('{') && fs.existsSync(mcpCfgArg) ? fs.readFileSync(mcpCfgArg, 'utf8') : mcpCfgArg;
const sid = resumeSid || 'claude-sid-001';

if (prompt.trim() === '/context') {
  const ctxLog = process.env.FAKE_CLAUDE_CTX_LOG || '';
  if (ctxLog) fs.appendFileSync(ctxLog, JSON.stringify({ args, prompt }) + '\\n');
  const finishCtx = () => {
    if (process.env.FAKE_CLAUDE_CONTEXT_FAIL === '1') {
      process.stderr.write('context unavailable\\n');
      process.exit(1);
    }
    const md = ${JSON.stringify(CONTEXT_SAMPLE_MD)};
    emit({ type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text: md }] } });
    emit({ type: 'result', session_id: sid, total_cost_usd: 0, result: md });
    process.exit(0);
  };
  const gate = process.env.FAKE_CLAUDE_CONTEXT_GATE;
  if (gate) {
    const check = setInterval(() => {
      if (!fs.existsSync(gate)) return;
      clearInterval(check);
      finishCtx();
    }, 20);
  } else finishCtx();
  return;
}

const logFile = process.env.FAKE_CLAUDE_LOG || '';
if (logFile) {
  fs.appendFileSync(logFile, JSON.stringify({
    args,
    prompt,
    permMode,
    resumeSid,
    mcpCfgArg,
    mcpCfgRaw,
    permToken: process.env.VPSC_CODE_PERM_TOKEN || '',
    cwd: process.cwd(),
  }) + '\\n');
}

async function askPermBridge(toolName, input) {
  const cfg = JSON.parse(mcpCfgRaw);
  const srv = cfg.mcpServers.vpsc_perm;
  const child = cp.spawn(srv.command, srv.args, { env: { ...process.env, ...(srv.env || {}) }, stdio: ['pipe', 'pipe', 'pipe'] });
  const rl = readline.createInterface({ input: child.stdout });
  const pending = new Map();
  rl.on('line', (l) => {
    try { const m = JSON.parse(l); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } } catch {}
  });
  const call = (id, method, params) => new Promise((resolve) => {
    pending.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\\n');
  });
  await call(1, 'initialize', { protocolVersion: '2024-11-05' });
  const res = await call(2, 'tools/call', { name: 'approve', arguments: { tool_name: toolName, input } });
  child.kill();
  const txt = res.result.content[0].text;
  return JSON.parse(txt);
}

(async () => {
  emit({
    type: 'system', subtype: 'init', session_id: sid, model: 'claude-sonnet-5-5', cwd: process.cwd(),
    tools: ['Read', 'Write', 'Edit', 'Bash', 'Grep', 'Glob', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet'],
    mcp_servers: [{ name: 'github', status: 'connected' }, { name: 'broken_srv', status: 'failed' }],
    skills: [{ name: 'deploy', description: 'Deploy skill' }],
    slash_commands: ['compact', 'deploy', 'superpowers:plan', 'mcp__github__pr'],
    terminal_slash_commands: ['doctor'],
    plugins: [{ name: 'superpowers', path: '/plugins/superpowers' }],
  });

  const writeMatch = /\\[WRITE_FILE:([^\\]]+)\\]/.exec(prompt);
  if (writeMatch) {
    fs.writeFileSync(path.join(process.cwd(), writeMatch[1]), 'written:' + writeMatch[1] + '\\n');
    emit({ type: 'assistant', message: { usage: { input_tokens: 120 }, content: [{ type: 'text', text: 'wrote:' + writeMatch[1] }] } });
    emit({ type: 'result', session_id: sid, total_cost_usd: 0.01, usage: { input_tokens: 120, output_tokens: 15 } });
    return;
  }

  if (prompt.includes('[STEP_OUT]')) {
    emit({ type: 'assistant', message: { usage: { input_tokens: 100 }, content: [
      { type: 'tool_use', id: 'b1', name: 'Bash', input: { command: 'npm run dev', run_in_background: true } },
      { type: 'tool_use', id: 'r1', name: 'Read', input: { file_path: path.join(process.cwd(), 'a.txt'), offset: 3, limit: 4 } },
      { type: 'tool_use', id: 'm1', name: 'mcp__github__search', input: { q: 'vpsc' } },
      { type: 'tool_use', id: 'b2', name: 'Bash', input: { command: 'yes' } },
    ] } });
    emit({ type: 'user', message: { content: [
      { type: 'tool_result', tool_use_id: 'b1', content: 'started on 3000' },
      { type: 'tool_result', tool_use_id: 'r1', content: 'file body' },
      { type: 'tool_result', tool_use_id: 'm1', content: [{ type: 'text', text: 'found 2' }] },
      { type: 'tool_result', tool_use_id: 'b2', content: 'y'.repeat(9000) },
    ] } });
    emit({ type: 'assistant', message: { usage: { input_tokens: 120 }, content: [{ type: 'text', text: 'done' }] } });
    emit({ type: 'result', session_id: sid, total_cost_usd: 0.01, usage: { input_tokens: 120, output_tokens: 5 } });
    return;
  }

  if (prompt.includes('[SUBAGENT]')) {
    emit({ type: 'assistant', message: { usage: { input_tokens: 100 }, content: [{ type: 'tool_use', id: 'ag1', name: 'Agent', input: { description: '查代码', prompt: 'find x' } }] } });
    emit({ type: 'assistant', parent_tool_use_id: 'ag1', message: { content: [{ type: 'text', text: '子代理的自言自语' }, { type: 'tool_use', id: 'sg1', name: 'Grep', input: { pattern: 'x' } }] } });
    emit({ type: 'user', parent_tool_use_id: 'ag1', message: { content: [{ type: 'tool_result', tool_use_id: 'sg1', content: 'a.js:1' }] } });
    emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'ag1', content: '找到了' }] } });
    emit({ type: 'assistant', message: { usage: { input_tokens: 120 }, content: [{ type: 'text', text: 'done' }] } });
    emit({ type: 'result', session_id: sid, total_cost_usd: 0.01, usage: { input_tokens: 120, output_tokens: 5 } });
    return;
  }

  if (prompt.includes('[TODO_FLOW]')) {
    emit({ type: 'assistant', message: { usage: { input_tokens: 200 }, content: [
      { type: 'tool_use', id: 'tc1', name: 'TaskCreate', input: { subject: '写测试', description: '补单测', activeForm: '正在写测试' } },
    ] } });
    emit({ type: 'user', message: { content: [
      { type: 'tool_result', tool_use_id: 'tc1', content: 'Task #1 created successfully: 写测试' },
    ] } });
    emit({ type: 'assistant', message: { usage: { input_tokens: 220 }, content: [
      { type: 'tool_use', id: 'tu1', name: 'TaskUpdate', input: { taskId: '1', status: 'in_progress' } },
      { type: 'tool_use', id: 'tc2', name: 'TaskCreate', input: { subject: '跑验收', description: '跑全套测试', activeForm: '正在跑验收' } },
    ] } });
    emit({ type: 'user', message: { content: [
      { type: 'tool_result', tool_use_id: 'tu1', content: 'Updated task #1 status' },
      { type: 'tool_result', tool_use_id: 'tc2', content: 'Task #2 created successfully: 跑验收' },
    ] } });
    emit({ type: 'assistant', message: { usage: { input_tokens: 240 }, content: [
      { type: 'tool_use', id: 'tu2', name: 'TaskUpdate', input: { taskId: '1', status: 'completed' } },
      { type: 'text', text: '任务清单已更新' },
    ] } });
    emit({ type: 'user', message: { content: [
      { type: 'tool_result', tool_use_id: 'tu2', content: 'Updated task #1 status' },
    ] } });
    emit({ type: 'result', session_id: sid, total_cost_usd: 0.01, usage: { input_tokens: 240, output_tokens: 30 } });
    return;
  }

  if (prompt.includes('[TODO_TURN2]')) {
    emit({ type: 'assistant', message: { usage: { input_tokens: 260 }, content: [
      { type: 'tool_use', id: 'tu3', name: 'TaskUpdate', input: { taskId: '2', status: 'completed' } },
      { type: 'tool_use', id: 'tc3', name: 'TaskCreate', input: { subject: '写交付文档', activeForm: '正在写交付文档' } },
    ] } });
    emit({ type: 'user', message: { content: [
      { type: 'tool_result', tool_use_id: 'tu3', content: 'Updated task #2 status' },
      { type: 'tool_result', tool_use_id: 'tc3', content: 'Task #3 created successfully: 写交付文档' },
    ] } });
    emit({ type: 'assistant', message: { usage: { input_tokens: 280 }, content: [{ type: 'text', text: '续接轮次已累加任务' }] } });
    emit({ type: 'result', session_id: sid, total_cost_usd: 0.01, usage: { input_tokens: 280, output_tokens: 20 } });
    return;
  }

  if (prompt.includes('[PLAN_TODO]')) {
    const d = await askPermBridge('TaskCreate', { subject: '计划任务', activeForm: '规划中' });
    emit({ type: 'assistant', message: { usage: { input_tokens: 200 }, content: [{ type: 'text', text: 'plan-todo:' + d.behavior }] } });
    emit({ type: 'result', session_id: sid, total_cost_usd: 0.01, usage: { input_tokens: 200, output_tokens: 20 } });
    return;
  }

  if (prompt.includes('[SLOW]')) {
    emit({ type: 'assistant', message: { usage: { input_tokens: 100 }, content: [{ type: 'thinking', thinking: 'slow' }] } });
    await new Promise((r) => setTimeout(r, 250)); // guard:ok 假 CLI 子进程模拟慢轮次，让排队/撤回/中途 close 落入运行窗口
    emit({ type: 'assistant', message: { usage: { input_tokens: 120 }, content: [{ type: 'text', text: 'slow done: ' + prompt }] } });
    emit({ type: 'result', session_id: sid, total_cost_usd: 0.01, usage: { input_tokens: 120, output_tokens: 20 } });
    return;
  }

  if (prompt.includes('[SLOW_WRITE_APPROVE]')) {
    emit({ type: 'assistant', message: { usage: { input_tokens: 100 }, content: [{ type: 'thinking', thinking: 'waiting' }] } });
    const d = await askPermBridge('Write', { file_path: path.join(process.cwd(), 'queued-check.txt'), content: 'x' });
    emit({ type: 'assistant', message: { usage: { input_tokens: 120 }, content: [{ type: 'text', text: 'write-perm:' + d.behavior }] } });
    emit({ type: 'result', session_id: sid, total_cost_usd: 0.01, usage: { input_tokens: 120, output_tokens: 20 } });
    return;
  }

  if (prompt.includes('[AUTO_EDIT_NO_PATH]')) {
    const d = await askPermBridge('Edit', {});
    emit({ type: 'assistant', message: { usage: { input_tokens: 120 }, content: [{ type: 'text', text: 'nopath:' + d.behavior }] } });
    emit({ type: 'result', session_id: sid, total_cost_usd: 0.01, usage: { input_tokens: 120, output_tokens: 20 } });
    return;
  }

  if (prompt.includes('[AUTO_EDIT_NOTEBOOK]')) {
    const d = await askPermBridge('NotebookEdit', { notebook_path: path.join(process.cwd(), 'demo.ipynb') });
    emit({ type: 'assistant', message: { usage: { input_tokens: 120 }, content: [{ type: 'text', text: 'notebook:' + d.behavior }] } });
    emit({ type: 'result', session_id: sid, total_cost_usd: 0.01, usage: { input_tokens: 120, output_tokens: 20 } });
    return;
  }

  if (prompt.includes('[MID_CORRUPT]')) {
    const gate = process.env.FAKE_CLAUDE_CORRUPT_GATE;
    if (gate) {
      await new Promise((r) => {
        const check = setInterval(() => { if (fs.existsSync(gate)) { clearInterval(check); r(); } }, 10);
      });
    }
    emit({ type: 'assistant', message: { usage: { input_tokens: 150 }, content: [{ type: 'text', text: 'after corrupt' }] } });
    // 不发 result、保持存活：本轮只能靠服务端发现坏文件后杀进程结束（没杀就超时失败）
    setInterval(() => {}, 1000);
    return;
  }

  if (prompt.includes('[NON_GIT_WRITE]')) {
    fs.writeFileSync(path.join(process.cwd(), 'nongit.txt'), 'hello nongit\\n');
    emit({ type: 'assistant', message: { usage: { input_tokens: 100 }, content: [
      { type: 'tool_use', id: 'ng1', name: 'Write', input: { file_path: path.join(process.cwd(), 'nongit.txt') } },
    ] } });
    emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'ng1', content: 'ok' }] } });
    emit({ type: 'assistant', message: { usage: { input_tokens: 110 }, content: [{ type: 'text', text: 'nongit done' }] } });
    emit({ type: 'result', session_id: sid, total_cost_usd: 0.01 });
    return;
  }

  if (prompt.includes('[NEED_APPROVE]')) {
    emit({ type: 'assistant', message: { usage: { input_tokens: 500 }, content: [{ type: 'tool_use', id: 'tu-1', name: 'Bash', input: { command: 'echo ok' } }] } });
    const d1 = await askPermBridge('Bash', { command: 'echo ok' });
    const d2 = d1.behavior === 'allow' ? await askPermBridge('Bash', { command: 'echo ok2' }) : { behavior: 'deny' };
    emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu-1', is_error: d1.behavior !== 'allow', content: d1.behavior }] } });
    emit({ type: 'assistant', message: { usage: { input_tokens: 600 }, content: [{ type: 'text', text: 'perm:' + d1.behavior + ',' + d2.behavior }] } });
    emit({ type: 'result', session_id: sid, total_cost_usd: 0.02, usage: { input_tokens: 600, output_tokens: 30 } });
    return;
  }

  if (prompt.includes('[PARALLEL_APPROVE]')) {
    const [a, b] = await Promise.all([askPermBridge('Bash', { command: 'echo par1' }), askPermBridge('Bash', { command: 'echo par2' })]);
    emit({ type: 'assistant', message: { usage: { input_tokens: 300 }, content: [{ type: 'text', text: 'par:' + a.behavior + ',' + b.behavior }] } });
    emit({ type: 'result', session_id: sid, total_cost_usd: 0.01, usage: { input_tokens: 300, output_tokens: 20 } });
    return;
  }

  if (prompt.includes('[ASK_QUESTION]')) {
    const qInput = { questions: [{ question: '选择数据库？', header: '数据库', options: [{ label: 'SQLite' }, { label: 'Postgres' }] }] };
    const resp = await askPermBridge('AskUserQuestion', qInput);
    emit({ type: 'assistant', message: { usage: { input_tokens: 400 }, content: [{ type: 'text', text: 'chosen:' + JSON.stringify(resp.updatedInput?.answers || {}) }] } });
    emit({ type: 'result', session_id: sid, total_cost_usd: 0.01, usage: { input_tokens: 400, output_tokens: 20 } });
    return;
  }

  if (prompt.includes('[PLAN_TRY_WRITE]')) {
    const d = await askPermBridge('Write', { file_path: path.join(process.cwd(), 'should-not-exist.txt'), content: 'nope' });
    if (d.behavior === 'allow') fs.writeFileSync(path.join(process.cwd(), 'should-not-exist.txt'), 'written');
    emit({ type: 'assistant', message: { usage: { input_tokens: 300 }, content: [{ type: 'text', text: '计划如下：1. 先建 hello.txt（写阻断=' + d.behavior + '）' }] } });
    emit({ type: 'result', session_id: sid, total_cost_usd: 0.01, usage: { input_tokens: 300, output_tokens: 25 } });
    return;
  }

  if (prompt.includes('[RICH_TOOLS]')) {
    fs.writeFileSync(path.join(process.cwd(), 'created.txt'), 'line1\\nline2\\n');
    emit({ type: 'assistant', message: { usage: { input_tokens: 1000, cache_read_input_tokens: 500 }, content: [
      { type: 'thinking', thinking: 'planning' },
      { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: path.join(process.cwd(), 'preview.png') } },
      { type: 'tool_use', id: 't2', name: 'Write', input: { file_path: path.join(process.cwd(), 'created.txt') } },
      { type: 'tool_use', id: 't3', name: 'Bash', input: { command: 'ls' } },
      { type: 'tool_use', id: 't4', name: 'mcp__github__search', input: { q: 'test' } },
    ] } });
    emit({ type: 'user', message: { content: [
      { type: 'tool_result', tool_use_id: 't1', content: 'img' },
      { type: 'tool_result', tool_use_id: 't2', content: 'ok' },
      { type: 'tool_result', tool_use_id: 't3', content: 'ok' },
      { type: 'tool_result', tool_use_id: 't4', content: 'ok' },
    ] } });
    emit({ type: 'assistant', message: { usage: { input_tokens: 1500, cache_read_input_tokens: 500 }, content: [{ type: 'text', text: '全部完成了' }] } });
    emit({ type: 'result', session_id: sid, total_cost_usd: 0.05, usage: { input_tokens: 1500, output_tokens: 50, cache_read_input_tokens: 500 } });
    return;
  }

  emit({ type: 'assistant', message: { usage: { input_tokens: 200 }, content: [{ type: 'text', text: 'reply(' + permMode + ',' + (resumeSid || 'new') + '): ' + prompt }] } });
  emit({ type: 'result', session_id: sid, total_cost_usd: 0.01, usage: { input_tokens: 200, output_tokens: 15 } });
})();
`);
}

// 假反重力 ACP CLI（可模拟 1.5.25 / 1.5.27 auto / turbo / 无 --mode help 不同版本能力）
function makeFakeAgy(dir, {
  fileName = 'fake-agy.js',
  version = '1.5.27',
  modes = ['default', 'accept-edits', 'auto', 'plan'],
  helpModes = 'accept-edits, auto, plan',
  helpText = null,
} = {}) {
  const file = path.join(dir, fileName);
  const resolvedHelp = helpText !== null
    ? helpText
    : `agy ${version}\n  --mode <mode>  Permission mode (${helpModes})\n`;
  return writeNodeExec(file, `
'use strict';
const readline = require('node:readline');
if (process.argv.includes('--version')) {
  process.stdout.write('agy ${version}\\n');
  process.exit(0);
}
if (process.argv.includes('--help')) {
  process.stdout.write(${JSON.stringify(resolvedHelp)});
  process.exit(0);
}
const rl = readline.createInterface({ input: process.stdin });
let currentMode = 'default';
let pendingPerm = null;
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
rl.on('line', (l) => {
  const msg = JSON.parse(l);
  if (msg.method === 'initialize') {
    return send({ id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'FakeAgy', version: ${JSON.stringify(version)} }, ...(process.env.FAKE_AGY_IMAGE === '1' && { agentCapabilities: { promptCapabilities: { image: true } } }) } });
  }
  if (msg.method === 'session/new' || msg.method === 'session/resume') {
    const sid = msg.params?.sessionId || 'agy-sid-001';
    send({ id: msg.id, result: {
      sessionId: sid,
      models: { currentModelId: 'gemini-4-neon-high' },
      modes: { currentModeId: 'default', availableModes: ${JSON.stringify(modes.map((id) => ({ id })))} },
    } });
    send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'plan', description: 'Plan task' }] } } });
    return;
  }
  if (process.env.FAKE_AGY_LOG) require('node:fs').appendFileSync(process.env.FAKE_AGY_LOG, JSON.stringify({ method: msg.method, params: msg.params }) + '\\n');
  if (msg.method === 'session/set_config_option') {
    // 照 agy 1.5.27 实测：thought_level 的可选值随模型，Gemini 4 Neon 不给 max
    if (msg.params?.configId === 'thought_level' && !['low', 'medium', 'high', 'xhigh'].includes(msg.params.value)) {
      return send({ id: msg.id, error: { code: -32602, message: 'Thinking level ' + msg.params.value + ' is not offered for model Gemini 4 Neon' } });
    }
    return send({ id: msg.id, result: { configOptions: [] } });
  }
  if (msg.method === 'session/set_mode') {
    if (process.env.FAKE_AGY_FAIL_SET_MODE === '1') {
      return send({ id: msg.id, error: { code: -32000, message: 'mode switch denied' } });
    }
    currentMode = msg.params?.modeId || 'default';
    return send({ id: msg.id, result: {} });
  }
  if (msg.method === 'session/prompt') {
    const sid = msg.params.sessionId;
    const text = msg.params.prompt?.[0]?.text || '';
    if (process.env.FAKE_IMG_LOG) require('node:fs').writeFileSync(process.env.FAKE_IMG_LOG, JSON.stringify(msg.params.prompt.filter((x) => x.type === 'image').map((x) => ({ mt: x.mimeType, len: x.data.length }))));
    send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'usage_update', used: 2048, size: 1048576 } } });
    if (text.includes('[ACP_APPROVE]')) {
      pendingPerm = { promptId: msg.id, sid, text };
      send({ id: 'perm-1', method: 'session/request_permission', params: {
        sessionId: sid,
        toolCall: { toolCallId: 'tc-1', name: 'run_command', kind: 'execute', title: 'echo hi', rawInput: { CommandLine: 'echo hi' } },
        options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }],
      } });
      return;
    }
    if (text.includes('[ACP_EDIT_NO_PATH]')) {
      pendingPerm = { promptId: msg.id, sid, text };
      send({ id: 'perm-1', method: 'session/request_permission', params: {
        sessionId: sid,
        toolCall: { toolCallId: 'tc-2', name: 'edit_file', kind: 'edit', title: 'edit without path', rawInput: {} },
        options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }],
      } });
      return;
    }
    send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'agy(' + currentMode + ',' + sid + '): ' + text } } } });
    return send({ id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 1200, outputTokens: 250, cachedReadTokens: 400, thinkingTokens: 180 } } });
  }
  if (!msg.method && msg.id === 'perm-1' && pendingPerm) {
    const outcome = msg.result?.outcome?.optionId || 'cancelled';
    const { promptId, sid } = pendingPerm;
    pendingPerm = null;
    send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'acp-perm:' + outcome } } } });
    return send({ id: promptId, result: { stopReason: 'end_turn', usage: { inputTokens: 120, outputTokens: 15, cachedReadTokens: 0, thinkingTokens: 10 } } });
  }
});
`);
}

// 假 Codex app-server CLI
function makeFakeCodex(dir) {
  const file = path.join(dir, 'fake-codex.js');
  return writeNodeExec(file, `
'use strict';
const readline = require('node:readline');
if (process.argv.includes('--help')) {
  process.stdout.write('codex app-server\\n');
  process.exit(0);
}
const rl = readline.createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
let threadId = 'codex-thread-001';
let pendingReq = null;
rl.on('line', (l) => {
  const msg = JSON.parse(l);
  if (msg.method === 'initialize') {
    return send({ id: msg.id, result: { serverInfo: { name: 'fake-codex' }, tools: ['shell', 'apply_patch'] } });
  }
  if (msg.method === 'initialized') return;
  if (msg.method === 'thread/start') {
    send({ id: msg.id, result: { thread: { id: threadId, model: 'gpt-5-codex' }, mcpServers: [{ name: 'docs', status: 'connected' }] } });
    send({ method: 'thread/started', params: { thread: { id: threadId, model: 'gpt-5-codex' }, mcpServers: [{ name: 'docs', status: 'connected' }] } });
    return;
  }
  if (msg.method === 'thread/resume') {
    threadId = msg.params.threadId;
    return send({ id: msg.id, result: { thread: { id: threadId, model: 'gpt-5-codex' } } });
  }
  if (msg.method === 'thread/fork') {
    if (!msg.params.excludeTurns || !msg.params.lastTurnId) return send({ id: msg.id, error: { code: -32602, message: 'bad fork' } });
    return send({ id: msg.id, result: { thread: { id: 'codex-fork-' + msg.params.threadId + '-' + msg.params.lastTurnId } } });
  }
  if (msg.method === 'turn/start') {
    if (process.env.FAKE_CODEX_LOG) require('node:fs').appendFileSync(process.env.FAKE_CODEX_LOG, JSON.stringify(msg.params) + '\\n');
    const text = msg.params.input?.[0]?.text || '';
    const policy = msg.params.approvalPolicy || '';
    const sandboxType = msg.params.sandboxPolicy?.type || '';
    send({ id: msg.id, result: { turn: { id: 'turn-1' } } });
    if (text.includes('[CODEX_CRASH]')) {
      setTimeout(() => process.exit(1), 30);
      return;
    }
    if (text.includes('[CODEX_HANG]')) {
      return;
    }
    if (text.includes('[CODEX_APPROVE]')) {
      pendingReq = { text, policy };
      send({ id: 901, method: 'item/commandExecution/requestApproval', params: { command: 'npm test', reason: 'run tests' } });
      return;
    }
    if (text.includes('[CODEX_MULTI_OUTSIDE]')) {
      pendingReq = { text, policy };
      send({ id: 901, method: 'item/fileChange/requestApproval', params: {
        changes: [{ path: require('node:path').join(process.cwd(), 'ok.txt') }, { path: '/outside-forbidden/evil.txt' }],
      } });
      return;
    }
    if (text.includes('[CODEX_GRANT_ROOT]')) {
      pendingReq = { text, policy };
      send({ id: 901, method: 'item/fileChange/requestApproval', params: {
        changes: [{ path: require('node:path').join(process.cwd(), 'ok.txt') }],
        grantRoot: '/',
      } });
      return;
    }
    if (text.includes('[CODEX_NO_PATH]')) {
      pendingReq = { text, policy };
      send({ id: 901, method: 'item/fileChange/requestApproval', params: {} });
      return;
    }
    send({ method: 'item/completed', params: { item: { id: 'm1', type: 'agentMessage', text: 'codex(' + policy + ',' + sandboxType + ',' + threadId + '): ' + text } } });
    send({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' }, usage: { input_tokens: 300, output_tokens: 40, cached_input_tokens: 50, cache_write_input_tokens: 20, reasoning_output_tokens: 15 } } });
    return;
  }
  if (!msg.method && msg.id === 901 && pendingReq) {
    const decision = msg.result?.decision || 'decline';
    pendingReq = null;
    send({ method: 'item/completed', params: { item: { id: 'm2', type: 'agentMessage', text: 'codex-perm:' + decision } } });
    send({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' }, usage: { input_tokens: 310, output_tokens: 20 } } });
  }
});
`);
}

const waitUntil = (fn, timeoutMs = 30000) => waitFor(fn, { timeout: timeoutMs, step: 20, message: '等待超时' });

// 用内存管道送 Codex、反重力的批准请求，不需要安装命令行、开放端口或读本机账号。
function phoneCode(t, options = {}) {
  // 与手机发送时的 originalLocation 一样展开 Windows 临时目录里的 8.3 短名。
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'code-phone-')));
  const phoneId = 'rp_aaaaaaaaaaaa', phones = new Set([phoneId, 'rp_bbbbbbbbbbbb']);
  const proj = path.join(home, 'project'), fresh = path.join(home, 'fresh'), conf = path.join(home, 'control');
  for (const p of [proj, fresh, conf]) fs.mkdirSync(p);
  const children = [];
  function spawn() {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    const send = data => child.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...data }) + '\n');
    const replies = [];
    const cli = { send, replies, cancels: 0 };
    children.push(cli);
    child.stdin.on('data', buf => {
      const msg = JSON.parse(String(buf));
      if (!msg.method) { replies.push(msg.result); return; }
      if (msg.method === 'session/cancel') cli.cancels++;
      if (msg.id == null) return;
      if (msg.method === 'session/new') return send({ id: msg.id, result: { sessionId: 'agy1' } });
      if (msg.method === 'session/prompt') { cli.started = true; cli.prompt = msg.id; return; }
      if (msg.method === 'turn/start') cli.started = true;
      send({ id: msg.id, result: { thread: { id: 'thread1' }, turn: { id: 'turn1' } } });
    });
    return child;
  }
  const cs = createCodeSession({
    HOME: home, CONF_DIR: conf, spawn, bins: { codex: { cmd: process.execPath, args: [] }, agy: process.execPath },
    cliCaps: { codex: { appServer: true }, claude: {}, agy: {} }, getCfg: () => ({ protectedPaths: ['private-part'] }),
    isPhonePaired: id => phones.has(id),
    ...options,
  });
  t.after(async () => { await cs.close(); await fs.promises.rm(home, { recursive: true, force: true, maxRetries: 10 }); });
  const post = (data, source = 'phone', endpoint = 'session', request) =>
    cs.handle('/flow/code/' + endpoint, 'POST', new URLSearchParams(), () => data, source, { phoneId, ...request });
  const get = async (id, source = 'phone') => (await cs.handle('/flow/code/session', 'GET', new URLSearchParams({ id }), null, source))[1];
  const make = async (permMode = 'ask', executor = 'codex') => {
    const [status, d] = await post({ action: 'create', executor, cwd: proj, permMode }, 'console');
    assert.equal(status, 200, d.error);
    return d.id;
  };
  const start = async id => {
    const i = children.length;
    const [status, d] = await post({ action: 'send', id, text: '做一次测试' });
    assert.equal(status, 200, d.error);
    await waitUntil(() => children[i]?.started, 5000);
    return children[i];
  };
  const finish = async id => {
    const cli = children.at(-1);
    await waitUntil(() => cli.started, 5000);
    cli.send({ method: 'item/completed', params: { item: { id: 'm1', type: 'agentMessage', text: '计划内容' } } });
    cli.send({ method: 'turn/completed', params: { turn: { status: 'completed' } } });
    // 需要紧接着再发的用例等电脑写锁也释放。手机更早看到结束，下面单测两者的时间差。
    await waitUntil(async () => !(await get(id, 'console')).running, 5000);
    return waitUntil(async () => { const d = await get(id); return !d.running && d; }, 5000);
  };
  return { cs, post, get, home, conf, proj, fresh, make, start, finish, children, phones, phoneId };
}

test('手机 GET Code 差异同时过滤私密块、注入的精确令牌与默认样式，正常内容照常显示', async t => {
  const { cs, proj, make, phoneId } = phoneCode(t, { redact: text => text.replaceAll('fixture-exact', '[已打码]') });
  require('./helpers/git-fixture.js').gitRepo(proj, { '.env': 'private-old\n', 'a.txt': 'old\n' }, { autocrlf: false });
  const id = await make();
  fs.writeFileSync(path.join(proj, '.env'), 'private-new\n');
  fs.writeFileSync(path.join(proj, 'a.txt'), 'visible fixture-exact sk-123456789abcdef dev@example.test\n');
  for (const scope of ['session', 'work']) {
    const [status, v] = await cs.handle('/flow/code/view', 'GET', new URLSearchParams({ id, scope }), null, 'phone', { phoneId });
    assert.equal(status, 200, v.error);
    assert.deepEqual(v.fileList.map(f => f.path), ['a.txt']);
    assert.doesNotMatch(JSON.stringify(v), /private-|\.env|fixture-exact|sk-123|dev@example/);
    assert.match(v.patch, /\+visible \[已打码\] \[已打码\] \[已打码\]/);
  }
});

function onlyComputer([status, body]) {
  assert.equal(status, 403, JSON.stringify(body));
  assert.equal(body.code, 'pc_only');
  assert.match(body.error, /这一步要到电脑上做/);
  assert.doesNotMatch(body.error, /tier|relay|RPC|phoneBlock/i);
}

test('已有会话还在探测权限时可按会话编号停止，不等探测结束、不再选账号', async t => {
  let probe, unblock, picked = 0;
  const h = phoneCode(t, {
    ensurePermProbed: () => probe && new Promise(resolve => { unblock = resolve; }),
    accounts: { async select() { picked++; return { slot: 'default' }; } },
  });
  const id = await h.make();
  probe = true;
  const request = h.post({ action: 'send', id, text: '探测权限时停下' }, 'console');
  await waitUntil(() => unblock, 2000);
  try {
    const [, stopped] = await h.post({ action: 'stop', id }, 'console');
    assert.equal(stopped.status, 'stopped');
    const ack = await Promise.race([request, delay(2000, null, { ref: false })]);
    assert.equal(ack?.[1].unsent, true);
    assert.equal((await h.get(id, 'console')).status, 'stopped');
  } finally { unblock(); }
  assert.equal(picked, 0);
  assert.equal(h.children.length, 0);
});

test('桌面直接发送：按发送编号读选账号阶段，停止不等慢查询，迟来的名额只释放一次', async t => {
  let choose, claimedJob;
  const releases = [];
  const h = phoneCode(t, { accounts: {
    select(job) { claimedJob = job; return new Promise(resolve => { choose = resolve; }); },
    async finish(job, learn) { releases.push({ job, learn }); },
  } });
  const startKey = 'start_slow_acct';
  const progress = async () => (await h.cs.handle('/flow/code/session', 'GET', new URLSearchParams({ startKey }), null, 'console'))[1];
  const sent = h.post({ action: 'send', startKey, cwd: h.proj, executor: 'codex', text: '第一条' }, 'console');
  await waitUntil(() => choose, 3000);
  const stage = await progress();
  assert.equal(stage.label, '选账号');
  assert.ok(stage.startedAt > 0);
  const id = stage.id;
  assert.equal((await h.get(id, 'console')).activity.label, '选账号');
  const [code, stopped] = await h.post({ action: 'stop', startKey }, 'console');
  assert.equal(code, 200);
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.running, false);
  assert.equal(stopped.unsent, true);
  const [status, ack] = await Promise.race([sent, delay(2000, null, { ref: false })]);
  assert.equal(status, 200);
  assert.equal(ack.unsent, true);
  assert.equal(ack.status, 'stopped');
  assert.deepEqual(await progress(), {});
  assert.equal((await h.get(id, 'console')).turns.length, 0);
  choose({ slot: 'default' });
  await waitUntil(() => releases.length, 2000);
  assert.deepEqual(releases, [{ job: claimedJob, learn: false }]);
  assert.equal(h.children.length, 0);
});

test('桌面拍快照中按停止立即释放账号，中断 Git，迟到的停止编号不能误停下一轮', async t => {
  const releases = [];
  const h = phoneCode(t, { accounts: {
    async select() { return { slot: 'default' }; },
    async finish(job, learn) { releases.push(learn); },
  } });
  const id = await h.make();
  let started, aborts = 0;
  const mock = t.mock.method(require('../code-view.js'), 'takeSnapshot', async (cwd, sid, tag, opts) => {
    assert.equal(sid, id);
    assert.equal(tag, 't1-start');
    opts.step('拍轮前快照');
    started = true;
    await new Promise((resolve, reject) => opts.signal.addEventListener('abort', () => {
      aborts++;
      reject(opts.signal.reason);
    }, { once: true }));
  });
  const startKey = 'start_snapshot';
  const sent = h.post({ action: 'send', id, text: '中断这一轮', startKey }, 'console');
  await waitUntil(() => started, 3000);
  const live = await h.get(id, 'console');
  assert.equal(live.running, true);
  assert.equal(live.activity.label, '拍轮前快照');
  const [, ack] = await h.post({ action: 'stop', id }, 'console');
  assert.equal(ack.running, false);
  assert.equal(ack.status, 'stopped');
  assert.equal(aborts, 1);
  assert.deepEqual(releases, [false]);
  const [, done] = await sent;
  assert.equal(done.status, 'stopped');
  assert.equal((await h.get(id, 'console')).activity, null);
  assert.equal(h.children.length, 0);
  assert.deepEqual(releases, [false]);

  mock.mock.restore();
  await h.post({ action: 'send', id, text: '新的消息', startKey: 'start_next_1' }, 'console');
  await waitUntil(() => h.children[0]?.started);
  assert.equal((await h.post({ action: 'stop', startKey }, 'console'))[0], 409);
  assert.equal((await h.get(id, 'console')).running, true);
  assert.equal((await h.finish(id)).turns.at(-1).status, 'completed');
});

test('Claude 还在启动权限服务时停止，不等服务就绪、不启动 CLI、只释放一次账号', async t => {
  const releases = [];
  const h = phoneCode(t, { bins: { claude: process.execPath }, accounts: {
    async select() { return { slot: 'default' }; },
    async finish(job, learn) { releases.push(learn); },
  } });
  let ready;
  const server = Object.assign(new EventEmitter(), {
    listen(port, host, fn) { ready = fn; }, unref() {}, close() {}, address: () => ({ port: 12345 }),
  });
  t.mock.method(require('node:http'), 'createServer', () => server);
  initGitRepo(h.proj);
  const snapshots = t.mock.method(require('../code-view.js'), 'takeSnapshot');
  const [status, first] = await h.post({
    action: 'send', executor: 'claude', cwd: h.proj, text: '等服务', startKey: 'start_perm_server',
  }, 'console');
  assert.equal(status, 200, first.error);
  assert.equal(first.activity.label, '启动执行者');
  assert.equal(typeof ready, 'function');
  const [, stopped] = await h.post({ action: 'stop', id: first.id }, 'console');
  try {
    assert.equal(stopped.running, false);
    assert.equal(stopped.status, 'stopped');
    assert.deepEqual(releases, [false]);
    await waitUntil(async () => (await h.get(first.id, 'console')).turns[0]?.status === 'stopped', 2000);
  } finally { ready(); }
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.children.length, 0);
  assert.equal(snapshots.mock.callCount(), 1);
  assert.deepEqual(releases, [false]);
});

test('自动或手动出队后在选账号时停止，未发出的消息仍留在原草稿位置', async t => {
  const waiting = [];
  let first = true;
  const h = phoneCode(t, { accounts: {
    async select() {
      if (first) { first = false; return { slot: 'default' }; }
      return new Promise(resolve => waiting.push(resolve));
    },
    async finish() {},
  } });
  const id = await h.make(), child = await h.start(id);
  const post = data => h.post({ ...data, id }, 'console');
  const [, next] = await post({ action: 'send', text: '排队的第一句' });
  await post({ action: 'send', text: '排队的第二句' });
  child.send({ method: 'turn/completed', params: { turn: { status: 'completed' } } });
  await waitUntil(() => waiting.length, 2000);
  const check = async () => {
    const s = await h.get(id, 'console');
    return s.queueHold && s.queue.length === 2 && s;
  };
  try {
    await post({ action: 'stop' });
    const paused = await waitUntil(check, 2000);
    assert.equal(paused.queue[0].qid, next.qid);
    const sent = post({ action: 'queue-send', i: 1, expect: paused.queue[1].qid });
    await waitUntil(() => waiting.length === 2, 2000);
    await post({ action: 'stop' });
    const [, ack] = await sent;
    assert.deepEqual(ack.queue, paused.queue);
    assert.deepEqual((await check()).queue, paused.queue);
    assert.equal(h.children.length, 1);
  } finally { for (const resolve of waiting) resolve({ slot: 'default' }); }
});

test('准备附件中停止，原图片和文字能直接重发', async t => {
  const h = phoneCode(t), id = await h.make();
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Buffer.alloc(40)]);
  const [status, img] = await h.cs.handle('/flow/code/attach', 'POST',
    new URLSearchParams({ name: '图.png' }), () => png, 'console');
  assert.equal(status, 200, img.error);
  const data = { action: 'send', text: '带图重发', id, images: [img.aid] };
  const rename = fs.promises.rename;
  let moved, resume;
  const hold = new Promise(resolve => { resume = resolve; });
  t.mock.method(fs.promises, 'rename', async (src, dest) => {
    await rename(src, dest);
    if (!moved && src.includes(img.aid)) { moved = true; await hold; }
  });
  const sent = h.post({ ...data, startKey: 'attach_first' }, 'console');
  try {
    await waitUntil(() => moved, 3000);
    const [, ack] = await h.post({ action: 'stop', startKey: 'attach_first' }, 'console');
    assert.equal(ack.status, 'stopped');
    assert.equal(ack.unsent, true);
  } finally { resume(); }
  assert.equal((await sent)[1].unsent, true);
  assert.equal(h.children.length, 0);
  const [code, retry] = await h.post({ ...data, startKey: 'attach_retry' }, 'console');
  assert.equal(code, 200, retry.error);
  await h.finish(id);
  const { msgs } = await h.get(id, 'console');
  assert.equal(msgs.find(m => m.role === 'user').images[0].aid, img.aid);
});

test('修改或执行计划在开跑前停止，仍可处理原计划，权限档不被改变', async t => {
  const h = phoneCode(t), id = await h.make('plan');
  await h.start(id);
  assert.equal((await h.finish(id)).pendingPlan.status, 'ready');
  for (const action of ['plan-revise', 'plan-execute']) {
    let ready;
    const mock = t.mock.method(require('../code-view.js'), 'takeSnapshot', async (cwd, sid, tag, opts) => {
      ready = true;
      await new Promise((resolve, reject) => opts.signal.addEventListener('abort', () => reject(opts.signal.reason), { once: true }));
    });
    const sent = h.post({ action, id, text: '追加意见', permMode: 'ask' }, 'console');
    await waitUntil(() => ready, 3000);
    await h.post({ action: 'stop', id }, 'console');
    assert.equal((await sent)[1].unsent, true);
    mock.mock.restore();
    h.cs._t.sessions.delete(id);
    const live = await h.get(id, 'console');
    assert.equal(live.pendingPlan?.status, 'ready');
    assert.equal(live.turns[0].plan.status, 'ready');
    assert.equal(live.permMode, 'plan');
  }
  assert.equal(h.children.length, 1);
});

test('Git 拒绝本目录或上级仓库时仍能创建和直接发送，每个会话只提示一次原因', async t => {
  const gitBin = { cmd: process.execPath, args: ['-e',
    "require('fs').writeSync(2, 'fatal: detected dubious ownership in repository at private-path'); process.exitCode = 128", '--'] };
  let ensured = 0;
  const h = phoneCode(t, { autoBase: true, gitBin, ensureBase: async () => { ensured++; } });
  initGitRepo(h.home);
  initGitRepo(h.proj);
  const post = data => h.post(data, 'console');
  for (const direct of [false, true]) {
    let id = direct ? undefined : await h.make();
    if (id) assert.match((await h.get(id, 'console')).msgs[0].text, /所有者/);
    for (const text of ['第一句话', '继续']) {
      const [code, sent] = await post({ action: 'send', id, executor: 'codex', cwd: h.fresh, text });
      assert.equal(code, 200, sent.error);
      id = sent.id;
      await h.finish(id);
      h.cs._t.sessions.delete(id); // 下一次从磁盘读回，提示仍应去重
    }
    const done = await h.get(id, 'console');
    assert.equal(done.isGit, false);
    assert.deepEqual(done.turns.map(turn => turn.status), ['completed', 'completed']);
    const notes = done.msgs.filter(m => m.role === 'sys' && /所有者/.test(m.text));
    assert.equal(notes.length, 1);
    assert.match(notes[0].text, /快照.*撤销/);
    assert.doesNotMatch(notes[0].text, /private-path/);
  }
  assert.equal(ensured, 0, '被拒绝的上级仓库里不能再自动初始化子仓库');
});

test('开跑后 Git 才认不出仓库，也会说明本轮不能撤销', async t => {
  const h = phoneCode(t);
  initGitRepo(h.proj);
  const id = await h.make();
  const [status] = await h.post({ action: 'send', id, text: '第一轮' }, 'console');
  assert.equal(status, 200);
  fs.writeFileSync(path.join(h.proj, '.git', 'HEAD'), 'broken\n');
  await h.finish(id);
  const done = await h.get(id, 'console');
  const [turn] = h.cs._t.sessions.get(id).turns;
  assert.ok(turn.startCommit && !turn.endCommit);
  assert.equal(turn.status, 'completed');
  assert.equal(done.turns[0].canRevert, false);
  assert.equal(done.msgs.filter(m => m.role === 'sys' && /Git.*撤销/.test(m.text)).length, 1);
});

test('桌面新会话直接发送只写一次树，单独创建后再发送仍取当时的工作区', async t => {
  const h = phoneCode(t, { autoBase: true });
  initGitRepo(h.proj);
  const view = require('../code-view.js'), original = view.takeSnapshot, gitCalls = [];
  const extraProbe = t.mock.method(view, 'isGitRepo');
  const diff = t.mock.method(view, 'diffBetween');
  t.mock.method(view, 'takeSnapshot', (cwd, sid, tag, opts) => original(cwd, sid, tag, {
    ...opts, onGitSpawn: args => gitCalls.push(args[0]),
  }));
  const [, first] = await h.post({ action: 'send', executor: 'codex', cwd: h.proj, text: '新会话' }, 'console');
  assert.equal(extraProbe.mock.callCount(), 0);
  assert.equal(gitCalls.filter(x => x === 'write-tree').length, 1);
  assert.equal(gitCalls.filter(x => x === 'rev-parse').length, 1);
  const s = h.cs._t.sessions.get(first.id);
  const git = (...args) => cp.execFileSync('git', args, { cwd: h.proj, encoding: 'utf8' }).trim();
  assert.equal(git('rev-parse', s.turns[0].startCommit + '^'), s.baseCommit);
  await h.finish(first.id);
  assert.equal(diff.mock.callCount(), 0, '起点和终点同一棵树，不必再起 Git 对比');
  assert.equal(s.turns[0].changedSource, 'snapshot');
  assert.deepEqual(s.turns[0].changedFiles, []);

  const id = await h.make();
  fs.writeFileSync(path.join(h.proj, 'README.md'), '中间改动');
  await h.post({ action: 'send', id, text: '已有会话' }, 'console');
  const existing = h.cs._t.sessions.get(id);
  assert.equal(git('show', existing.baseCommit + ':README.md'), '# demo');
  assert.equal(git('show', existing.turns[0].startCommit + ':README.md'), '中间改动');
  fs.writeFileSync(path.join(h.proj, 'README.md'), '执行中改动');
  await h.finish(id);
  assert.equal(diff.mock.callCount(), 1);
  assert.deepEqual(existing.turns[0].changedFiles.map(f => f.path), ['README.md']);
});

test('手机 Code 发送分段到快照、记消息、存盘和执行，收尾时已显示结束，排队消息开跑再提醒', async t => {
  let release, measuring = false, notices = 0;
  const wait = new Promise(r => { release = r; });
  const steps = [], accounts = require('../flow-acct-cost.js')({ file: '', beat() {},
    getAi: () => ({ list: async () => ({ accounts: [{ slot: 'default' }] }), quota: async () => ({ data: {} }) }),
  });
  const { cs, make, get, post, children, finish } = phoneCode(t, {
    accounts, usage: { async record() { measuring = true; await wait; } },
    onPhoneChange(except) { if (!except) notices++; throw new Error('模拟提醒失败'); },
  });
  t.mock.method(require('../code-view.js'), 'takeSnapshot', async (cwd, sid, tag, opts) => {
    if (opts.withBase) opts.step('拍基线和轮前快照');
    return null;
  });
  const id = await make(), path = '/flow/code/session';
  const [status] = await post({ id, action: 'send', text: '测试耗时' }, 'phone', 'session', { step: s => steps.push(s) });
  assert.equal(status, 200);
  assert.match(steps.join(' '), /读取会话.*探测权限.*定位执行程序.*列账号 查额度 预留额度.*检查仓库 拍基线和轮前快照 复核配对和引用 准备视频 准备附件 记下消息 保存会话 启动执行者/);
  await waitUntil(() => children[0]?.started, 5000);
  const before = await get(id);
  assert.ok(before.running);
  try {
    children[0].send({ method: 'turn/completed', params: { turn: { status: 'completed' } } });
    await waitUntil(() => measuring, 5000);
    const [, next] = await cs.handle(path, 'GET', new URLSearchParams({ id, since: before.cursor }), null, 'phone');
    assert.equal(next.since, before.cursor);
    assert.equal(next.delta.set.running, false);
    assert.equal(next.delta.set.status, 'idle');
    assert.equal(next.delta.set.activity, null);
    assert.deepEqual(next.delta.set.backgroundTasks, []);
    assert.ok(next.delta.turns[0].endedAt);
    assert.equal(next.delta.turns[0].status, 'completed');
    const [, list] = await cs.handle(path + 's', 'GET', new URLSearchParams(), null, 'phone');
    assert.equal(list.list[0].running, false);
    assert.equal((await get(id, 'console')).running, true, '电脑仍等用量和账号释放');
    assert.equal((await post({ action: 'send', id, text: '下一条', messageKey: 'next' }))[1].queued, true);
    assert.equal(notices, 1);
  } finally { release(); }
  await waitUntil(() => children[1]?.started, 5000);
  assert.equal(notices, 2);
  assert.equal((await get(id)).running, true);
  const done = await finish(id);
  assert.equal(done.msgs.filter(m => m.text === '下一条').length, 1);
  assert.equal(notices, 3);
});

test('手机按会话停止也会中止所有等上一轮收尾的发送，不等收尾、不排队、不开新轮', async t => {
  let release, settling = false;
  const gate = new Promise(resolve => { release = resolve; });
  const h = phoneCode(t, { usage: { async record() { settling = true; await gate; } } });
  const id = await h.make(), child = await h.start(id);
  await h.post({ action: 'stop', id });
  child.send({ method: 'turn/completed', params: { turn: { status: 'stopped' } } });
  try {
    await waitUntil(() => settling, 3000);
    let waiting = 0;
    const sends = ['重发一', '重发二'].map(text => h.post({ action: 'send', id, text }, 'phone', 'session', {
      step(label) { if (label === '等上一轮收尾') waiting++; },
    }));
    await waitUntil(() => waiting === 2, 3000);
    const [status, stopped] = await h.post({ action: 'stop', id });
    assert.equal(status, 200);
    assert.equal(stopped.running, false);
    const replies = await Promise.race([Promise.all(sends), delay(2000, null, { ref: false })]);
    assert.ok(replies, '中止不应等上一轮释放写锁');
    for (const [code, ack] of replies) {
      assert.equal(code, 200, ack.error);
      assert.equal(ack.unsent, true);
      assert.equal(ack.status, 'stopped');
    }
  } finally { release(); }
  const done = await waitUntil(async () => {
    const s = await h.get(id, 'console');
    return !s.running && s;
  }, 3000);
  assert.equal(done.queue.length, 0);
  assert.equal(done.turns.length, 1);
  assert.equal(h.children.length, 1);
});

test('H2 ⑬：手机在收尾期点执行计划或停止后立刻再发，先等收尾完再执行；超时后仍按原逻辑报错或暂停', async t => {
  let gate = null, entered = false;
  const { make, get, post, start, finish, children } = phoneCode(t, {
    finishWaitMs: 120,
    usage: { async record() { entered = true; if (gate) await gate; } },
  });
  const id = await make('auto-edit');

  // 1) 计划轮在收尾期（手机已显示结束）点执行计划：等收尾完直接开始执行，不再报「当前轮次尚未结束」
  assert.equal((await post({ action: 'set', id, permMode: 'plan' }))[0], 200);
  await start(id);
  let release;
  gate = new Promise(r => { release = r; });
  entered = false;
  children.at(-1).send({ method: 'item/completed', params: { item: { id: 'm1', type: 'agentMessage', text: '第一步改代码' } } });
  children.at(-1).send({ method: 'turn/completed', params: { turn: { status: 'completed' } } });
  await waitUntil(() => entered, 3000);
  const settlingPlan = await get(id);
  assert.equal(settlingPlan.running, false);
  assert.equal(settlingPlan.pendingPlan?.status, 'ready');
  assert.equal((await get(id, 'console')).running, true);
  const execReq = post({ action: 'plan-execute', id, permMode: 'auto-edit' });
  await new Promise(r => setImmediate(r));
  release();
  const [execStatus, execBody] = await execReq;
  assert.equal(execStatus, 200, execBody.error);
  assert.equal(execBody.permMode, 'auto-edit');
  assert.equal(execBody.queued, undefined);
  gate = null;
  await finish(id);

  // 2) 停止后仍在收尾期立刻再发：等收尾完直接开新轮，不进待发也不标 queueHold
  await start(id);
  gate = new Promise(r => { release = r; });
  entered = false;
  const [stopStatus, stopBody] = await post({ action: 'stop', id });
  assert.equal(stopStatus, 200);
  assert.equal(stopBody.running, false);
  children.at(-1).send({ method: 'turn/completed', params: { turn: { status: 'stopped' } } });
  await waitUntil(() => entered, 3000);
  const resendReq = post({ action: 'send', id, text: '停后重发', messageKey: 'after-stop' });
  await new Promise(r => setImmediate(r));
  release();
  const [resendStatus, resendBody] = await resendReq;
  assert.equal(resendStatus, 200, resendBody.error);
  assert.equal(resendBody.queued, undefined);
  assert.equal(resendBody.queueHold, false);
  assert.equal(resendBody.queue.length, 0);
  gate = null;
  await finish(id);

  // 3) 收尾超过上限时：执行计划按原逻辑报 409，停止后再发按原逻辑进待发并暂停
  assert.equal((await post({ action: 'set', id, permMode: 'plan' }))[0], 200);
  await start(id);
  gate = new Promise(r => { release = r; });
  entered = false;
  try {
    children.at(-1).send({ method: 'item/completed', params: { item: { id: 'm2', type: 'agentMessage', text: '超时计划' } } });
    children.at(-1).send({ method: 'turn/completed', params: { turn: { status: 'completed' } } });
    await waitUntil(() => entered, 3000);
    const [timeoutPlanStatus, timeoutPlanBody] = await post({ action: 'plan-execute', id, permMode: 'auto-edit' });
    assert.equal(timeoutPlanStatus, 409);
    assert.match(timeoutPlanBody.error, /当前轮次尚未结束/);
  } finally {
    release();
    gate = null;
  }
  await waitUntil(async () => !(await get(id, 'console')).running, 3000);
  assert.equal((await post({ action: 'plan-discard', id }))[0], 200);

  await start(id);
  gate = new Promise(r => { release = r; });
  entered = false;
  try {
    await post({ action: 'stop', id });
    children.at(-1).send({ method: 'turn/completed', params: { turn: { status: 'stopped' } } });
    await waitUntil(() => entered, 3000);
    const [timeoutSendStatus, timeoutSendBody] = await post({ action: 'send', id, text: '超时排队', messageKey: 'after-stop-timeout' });
    assert.equal(timeoutSendStatus, 200);
    assert.equal(timeoutSendBody.queued, true);
    assert.equal(timeoutSendBody.queueHold, true);
  } finally {
    release();
    gate = null;
  }
  await waitUntil(async () => !(await get(id, 'console')).running, 3000);
});

test('手机 Code 新建只认本机已开过的原文件夹，不能从 send 绕过，电脑仍能在新目录设置权限', async t => {
  const { cs, post, get, make, proj, fresh, home } = phoneCode(t);
  const create = { action: 'create', executor: 'codex', cwd: proj, env: 'local' };
  const first = await post(create);
  onlyComputer(first); assert.match(first[1].error, /允许一次/);
  const id = await make('auto');
  const [status, made] = await post(create);
  assert.equal(status, 200, made.error); assert.equal(made.permMode, 'ask'); assert.notEqual(made.id, id);
  fs.mkdirSync(path.join(proj, 'child'));
  for (const data of [{ env: 'node:local-pc' }, { env: 'node:worker' }, { cwd: home }, { cwd: path.join(proj, 'child') },
    { cwd: fresh }, { cwd: '' }, { cwd: undefined }, { permMode: 'auto' }, { slot: 'account' }, { project: 'demo' }])
    onlyComputer(await post({ ...create, ...data }));
  for (const data of [{ id: '' }, { id: undefined }, { cwd: fresh }, { attachments: ['tmp.txt'] }, { images: [] },
    { permMode: 'ask' }, { text: '@/another/place' }, { text: '读 @../other.txt' }, { text: '读 @unknown.txt' },
    { text: '看一下@../other.txt' }, { text: '打开“@foo.md”' }])
    onlyComputer(await post({ action: 'send', id, text: '你好', ...data }));
  for (const action of ['delete', 'terminal', 'terminal-import', 'fork', 'bring-back', 'add-dir', 'unknown'])
    onlyComputer(await post({ action, id }));
  onlyComputer(await post({ action: 'edit-restart', id }, 'phone', 'revert'));
  onlyComputer(await post({ id }, 'phone', 'attach'));
  onlyComputer(await post({ id }, 'phone', 'side-chat'));
  assert.equal(cs._t.sessions.size, 2);
  assert.equal((await get(id)).msgs.length, 0);
  const next = await post({ ...create, cwd: fresh, permMode: 'auto' }, 'console');
  assert.equal(next[0], 200); assert.equal(next[1].permMode, 'auto');
  fs.renameSync(proj, path.join(home, 'former'));
  fs.symlinkSync(fresh, proj, 'junction');
  onlyComputer(await post(create));
  onlyComputer(await post({ action: 'send', id, text: '改个标题' }));
});

test('手机 Code 复用文件夹要匹配执行者和执行位置，Flow 单独允许该执行者时仍能新建', async t => {
  const { cs, post, proj, fresh } = phoneCode(t);
  const create = { action: 'create', cwd: proj };
  const [status, first] = await post({ ...create, executor: 'claude' }, 'console');
  assert.equal(status, 200, first.error);
  const [denied, why] = await post({ ...create, executor: 'codex' });
  assert.equal(denied, 403);
  assert.equal(why.code, 'pc_only');
  assert.deepEqual(why.usable, ['claude']);
  assert.match(why.error, /在手机上暂时只能用 Claude.*换成 Claude.*电脑上用 Codex/);
  assert.equal((await post(create))[0], 200);
  const fromNode = { ...cs._t.sessions.get(first.id), id: 'csNodeOnly', cwd: fresh, env: 'node:local-pc' };
  cs._t.sessions.set(fromNode.id, fromNode);
  onlyComputer(await post({ ...create, cwd: fresh }));
  const flow = { allowed: (dir, executor) => dir === proj && executor === 'codex' };
  const [, allowed] = await post({ ...create, executor: 'codex' }, 'phone', 'session', flow);
  assert.equal(allowed.executor, 'codex');
  assert.equal(allowed.env, 'local');
  assert.equal((await post({ ...create, executor: 'codex' }))[0], 200);
});

test('手机 Code 文件夹列表逐个与新建核对，区分旧会话、节点、Flow 执行者、移位和未授权目录', async t => {
  let queries = 0;
  const { cs, make, post, home, proj, fresh } = phoneCode(t, { local: { dirs: () => { queries++; return [fresh, proj]; } } });
  const id = await make('ask', 'agy');
  await make('ask', 'agy');
  const other = path.join(home, 'other');
  fs.mkdirSync(other);
  cs._t.sessions.set('csWorker1', { ...cs._t.sessions.get(id), id: 'csWorker1', env: 'node:worker', cwd: other });
  const auth = { dirs: () => [other, fresh, proj], allowed: (dir, ex) => dir === fresh && ex === 'codex' };
  const list = async (source = 'phone') => (await cs.handle('/flow/code/sessions', 'GET', new URLSearchParams(), null, source, auth))[1];
  assert.equal((await list('console')).phoneDirs, undefined);
  queries = 0;
  const { phoneDirs } = await list();
  assert.equal(queries, 1, '同一次列表只读一次根目录登记');
  assert.equal(phoneDirs.length, 2);
  assert.deepEqual(phoneDirs.find(r => r.dir === fresh), { dir: fresh, name: 'fresh', executors: ['codex'] });
  assert.deepEqual(phoneDirs.find(r => r.dir === proj), { dir: proj, name: 'project', executors: ['agy'] });
  for (const { dir, executors } of phoneDirs) for (const executor of ['claude', 'codex', 'agy']) {
    const [status, data] = await post({ action: 'create', cwd: dir, executor }, 'phone', 'session', auth);
    assert.equal(status, executors.includes(executor) ? 200 : 403);
    if (status === 403) {
      assert.equal(data.code, 'pc_only');
      assert.deepEqual(data.usable, executors);
      assert.doesNotMatch(data.error, /tier|relay|RPC|phoneBlock|ACP/i);
    }
  }
  assert.ok(queries > 1, '新建必须重查根目录');
  auth.allowed = (dir, ex) => dir === proj && ex === 'claude';
  assert.deepEqual((await list()).phoneDirs.find(x => x.dir === proj).executors.sort(), ['agy', 'claude']);
  fs.renameSync(proj, path.join(home, 'old'));
  fs.symlinkSync(other, proj, 'junction');
  assert.ok(!(await list()).phoneDirs.some(r => r.dir === proj || r.dir === other));
  onlyComputer(await post({ action: 'create', cwd: proj, executor: 'agy' }, 'phone', 'session', auth));
  while (cs._t.sessions.size < 200) {
    const key = 'csExisting' + cs._t.sessions.size;
    cs._t.sessions.set(key, { id: key, cwd: fresh, executor: 'claude' });
  }
  assert.deepEqual((await list()).phoneDirs, []);
  onlyComputer(await post({ action: 'create', cwd: fresh, executor: 'claude' }, 'phone', 'session', auth));
});

test('手机 Code 新建途中撤回目录授权、发送途中撤销配对，都不能开跑', async t => {
  const { cs, make, post, get, fresh, children } = phoneCode(t);
  const id = await make();
  let permitted = true;
  t.mock.method(require('../code-view.js'), 'takeSnapshot', async () => { permitted = false; return { isGit: false }; });
  onlyComputer(await post({ action: 'create', executor: 'codex', cwd: fresh }, 'phone', 'session', {
    allowed: dir => dir === fresh && permitted,
  }));
  assert.equal(cs._t.sessions.size, 1);
  permitted = true;
  onlyComputer(await post({ id, action: 'send', text: '更新标题' }, 'phone', 'session', {
    check() { if (!permitted) throw Object.assign(Error('已收回'), { status: 403 }); },
  }));
  const detail = await get(id);
  assert.equal(detail.running, false);
  assert.equal(detail.msgs.length, 0);
  assert.equal(children.length, 0);
});

test('手机 Code 能分清反重力冷启动的各段探测，用过同一程序就不重新探测', async t => {
  const cliCaps = { agy: {} }, commands = [];
  const { make, post, get, children } = phoneCode(t, {
    cliCaps, execFileSync(_exe, args) {
      commands.push(args.at(-1));
      return args.at(-1) === '--version' ? '1.2.3' : '没有列出可用档位';
    },
  });
  const id = await make('ask', 'agy');
  delete cliCaps.agy; // 模拟从磁盘恢复已有会话，本次进程还没探测执行程序
  for (const first of [true, false]) {
    const steps = [];
    const [status, reply] = await post({ id, action: 'send', text: '看看项目' }, 'phone', 'session', { step: s => steps.push(s) });
    assert.equal(status, 200, reply.error);
    assert.deepEqual(commands, ['--help', '--version']);
    if (first) assert.match(steps.join(' '), /探测权限 查程序帮助 查程序版本 初始化探测 新建探测会话 关闭探测会话 核对档位/);
    else assert.match(steps.join(' '), /探测权限 核对档位/);
    await waitUntil(() => children.at(-1)?.started, 2000);
    const cli = children.at(-1);
    cli.send({ id: cli.prompt, result: { stopReason: 'end_turn' } });
    await waitUntil(async () => !(await get(id, 'console')).running, 3000);
  }
});

test('手机 Code 四档权限逐对核对，不能夹带改模型，改名、置顶、模型和强度可单独设置', async t => {
  const { make, post, get } = phoneCode(t);
  const order = ['plan', 'ask', 'auto-edit', 'auto'];
  const id = await make();
  for (const from of order) for (const to of [...order, 'bypass', 'yolo', 'unknown', '']) {
    const change = { id, action: 'set', permMode: from };
    assert.equal((await post(change, 'console'))[0], 200);
    const result = await post({ ...change, permMode: to, model: 'other' });
    if (order.includes(to) && order.indexOf(to) < order.indexOf(from)) {
      assert.equal(result[0], 200, from + ' → ' + to);
      assert.equal(result[1].permMode, to);
      await post({ action: 'set', id, model: '' }, 'console');
    } else {
      onlyComputer(result);
      const current = await get(id);
      assert.equal(current.permMode, from); assert.equal(current.pick, '');
    }
  }
  for (const data of [{ action: 'rename', title: '手机改名' }, { action: 'pin', pinned: true },
    { action: 'set', model: 'model-x', effort: 'high' }]) assert.equal((await post({ ...data, id }))[0], 200);
  const d = await get(id);
  assert.equal(d.title, '手机改名'); assert.ok(d.pinned); assert.equal(d.pick, 'model-x'); assert.equal(d.effort, 'high');
});

test('手机 Code 修改计划和读盘后仍记得进入前的档位，老会话按问我，放弃不执行', async t => {
  const { make, post, get, start, finish, cs, conf } = phoneCode(t);
  const id = await make('auto-edit');
  const act = (action, data = {}) => post({ action, id, ...data });
  assert.equal((await act('set', { permMode: 'plan' }))[0], 200);
  await start(id);
  assert.equal((await finish(id)).pendingPlan.status, 'ready');
  assert.equal((await act('plan-revise', { text: '先跑测试' }))[0], 200);
  const revised = await finish(id);
  assert.equal(revised.pendingPlan.turnN, 2);
  cs._t.sessions.delete(id); // 强制从真正写出的文件重新载入
  for (const permMode of ['auto', 'plan', 'yolo', 'bypass']) onlyComputer(await act('plan-execute', { permMode }));
  assert.equal((await get(id)).pendingPlan.status, 'ready');
  const [status, result] = await act('plan-execute', { permMode: 'auto-edit' });
  assert.equal(status, 200, result.error); assert.equal(result.permMode, 'auto-edit');
  await finish(id);
  assert.equal((await act('set', { permMode: 'plan' }))[0], 200);
  await start(id); await finish(id);
  const file = path.join(conf, 'flow', 'code-sessions', id + '.json');
  for (const old of [undefined, 'unknown']) {
    const data = JSON.parse(fs.readFileSync(file));
    data.beforePlanMode = old;
    fs.writeFileSync(file, JSON.stringify(data));
    cs._t.sessions.delete(id);
    onlyComputer(await act('plan-execute', { permMode: 'auto-edit' }));
  }
  assert.equal((await act('plan-execute'))[1].permMode, 'ask');
  await finish(id);
  assert.equal((await act('set', { permMode: 'plan' }))[0], 200);
  await start(id); const ready = await finish(id);
  assert.equal((await act('plan-discard'))[0], 200);
  const d = await get(id);
  assert.equal(d.pendingPlan, null); assert.equal(d.turns.length, ready.turns.length);
  assert.equal(d.turns.at(-1).plan.status, 'discarded');
});

test('手机 Code 发送和队列按编号去重、核对旧位置，不能借电脑待发项送附件或把权限调回去', async t => {
  const { make, start, finish, get, post, children, proj } = phoneCode(t);
  const id = await make('auto');
  const act = (action, data = {}) => post({ action, id, ...data });
  await start(id);
  const send = (text, messageKey) => act('send', { text, messageKey });
  assert.equal((await act('queue-hold', { on: true }))[0], 200);
  const [, a] = await send('甲', 'first'), [, b] = await send('乙', 'second');
  assert.equal((await send('甲', 'first'))[1].qid, a.qid);
  assert.equal((await send('丙', 'first'))[0], 409);
  assert.equal((await get(id)).queue.length, 2);
  assert.equal((await act('queue-move', { from: 1, to: 0, expect: b.qid }))[0], 200);
  assert.equal((await act('queue-take', { i: 0, expect: a.qid }))[0], 409);
  assert.equal((await act('queue-take', { i: 0, expect: { messageKey: 'second' } }))[1].taken.text, '乙');
  const [, drop] = await send('待删', 'drop');
  assert.equal((await act('unqueue', { qid: drop.qid }))[1].queue.length, 1);
  await post({ action: 'send', id, text: '电脑带文件', attachments: ['a.txt'] }, 'console');
  await post({ action: 'send', id, text: '电脑用自动', permMode: 'auto' }, 'console');
  assert.equal((await act('set', { permMode: 'ask' }))[0], 200);
  onlyComputer(await act('queue-send', { i: 1 }));
  onlyComputer(await act('queue-send', { i: 2 }));
  onlyComputer(await act('queue-hold', { on: false }));
  const [stopStatus, stopped] = await act('stop');
  assert.equal(stopStatus, 200);
  assert.equal(stopped.running, false);
  assert.equal(stopped.status, 'stopped');
  assert.equal((await get(id)).running, false);
  await finish(id);
  assert.equal((await act('queue-send', { i: 0, expect: a.qid }))[0], 200);
  await finish(id);
  assert.equal((await send('甲', 'first'))[0], 200);
  assert.equal(children.length, 2);
  const d = await get(id);
  assert.equal(d.msgs.filter(m => m.text === '甲').length, 1);
  assert.equal(d.permMode, 'ask'); assert.equal(d.queue.length, 2);
  assert.equal((await act('send', { text: '过期', expectUpd: 1 }))[0], 409);
  fs.writeFileSync(path.join(proj, 'readme.md'), 'hello');
  const cli = await start(id);
  cli.send({ method: 'item/started', params: { item: { id: 'f1', type: 'readFile', path: 'readme.md' } } });
  await finish(id);
  const ref = await send('看一下@readme.md 这一行的邮箱 example@example.com', 'mention');
  assert.equal(ref[0], 200, ref[1].error);
  await finish(id);
});

test('手机 Code 自动出队前或准备发送期间取消配对，原文和后续消息留在队列并提示', async t => {
  const { cs, make, start, finish, get, post, children, phones, phoneId } = phoneCode(t);
  for (const during of [false, true]) {
    phones.add(phoneId);
    const id = await make();
    await start(id);
    const enqueue = { id, action: 'send', text: '手机排的', messageKey: 'wait' };
    onlyComputer(await post(enqueue, 'phone', 'session', { phoneId: undefined }));
    const [, queued] = await post(enqueue);
    assert.ok(queued.queued);
    assert.equal(queued.queue[0].fromPhone, undefined);
    await post({ id, action: 'send', text: '电脑排的' }, 'console');
    const count = children.length;
    if (during) t.mock.method(require('../code-view.js'), 'takeSnapshot', async () => { phones.delete(phoneId); return { isGit: false }; });
    else phones.delete(phoneId);
    await finish(id);
    const d = await waitUntil(async () => { const s = await get(id); return s.queueHold && s; }, 3000);
    assert.equal(children.length, count);
    assert.deepEqual(d.queue.map(q => q.text), ['手机排的', '电脑排的']);
    assert.equal(d.turns.length, 1);
    assert.match(d.msgs.at(-1).text, /草稿箱.*配对/);
    assert.equal(d.msgs.at(-1).role, 'sys');
    const send = { action: 'queue-send', id, i: 0, expect: queued.qid };
    onlyComputer(await post(send, 'phone', 'session', { phoneId: 'rp_bbbbbbbbbbbb' }));
    const [status, error] = await post(send, 'console');
    assert.equal(status, 403); assert.match(error.error, /配对/);
    assert.equal((await get(id)).queue.length, 2);
    assert.equal((await post({ ...send, action: 'queue-take' }, 'console'))[1].taken.text, enqueue.text);
    assert.equal(cs._t.sessions.get(id).queue.length, 1);
  }
});

test('手机 Code 排队消息在准备视频原片时失去配对，也要留在队列并收起原片比对', async t => {
  const { make, start, finish, post, get, proj, phones, phoneId, children } =
    phoneCode(t, { autoBase: true, ensureBase: async () => {} });
  const id = await make();
  await start(id);
  await post({ action: 'queue-hold', id, on: true });
  const [, queued] = await post({ action: 'send', id, text: '稍后处理' });
  await finish(id);
  const hybrid = require('../../local/node-hybrid.js');
  fs.mkdirSync(path.join(proj, '.git'));
  fs.writeFileSync(path.join(proj, '.git', hybrid.MARK), 'v1');
  let released = false;
  // Code 会话不再给原片加锁（J3），准备原片 = 建硬链接 + 记清单
  t.mock.method(require('../snap-big.js'), 'watch', async () => {
    phones.delete(phoneId);
    return { release() { released = true; return []; } };
  });
  const [status, result] = await post({ action: 'queue-send', id, i: 0, expect: queued.qid }, 'console');
  if (status === 200) await finish(id);
  assert.equal(status, 403);
  assert.match(result.error, /配对/);
  assert.ok(released);
  assert.equal(children.length, 1);
  assert.equal((await get(id)).queue[0].qid, queued.qid);
});

test('手机 Code 回退预览与按文件、按轮撤销进入原来的核对流程，过期不撤，能单独退对话', async t => {
  const { make, start, finish, post, get } = phoneCode(t);
  const id = await make();
  await start(id); const d = await finish(id);
  const view = require('../code-view.js');
  const file = t.mock.method(view, 'revertFile', async (cwd, s, p, opts) => ({ path: p, turn: opts.turn, id: s.id }));
  const turn = t.mock.method(view, 'revertTurn', async (cwd, s, n) => ({ turn: n, id: s.id }));
  const undo = data => post({ id, turn: 1, ...data }, 'phone', 'revert');
  const preview = await undo({ action: 'rewind-preview' });
  assert.equal(preview[0], 200, preview[1].error); assert.equal(preview[1].removedTurns, 1);
  assert.equal((await undo({ action: 'revert-turn', expectUpd: 1 }))[0], 409);
  assert.equal(turn.mock.callCount(), 0);
  assert.deepEqual(await undo({ action: 'revert-turn', expectUpd: d.upd }), [200, { id, turn: 1 }]);
  assert.deepEqual(await undo({ action: 'revert-file', path: 'a.txt' }), [200, { id, turn: 1, path: 'a.txt' }]);
  assert.equal(file.mock.callCount(), 1);
  assert.equal((await undo({ action: 'rewind', revertFiles: false }))[0], 200);
  assert.equal((await get(id)).turns.length, 0);
});

test('手机 Code 新文件要核对执行目录和最近已有的上级，电脑自动改文件也不放行有变量的路径', async t => {
  const { cs, make, start, finish, post, get, proj, fresh } = phoneCode(t);
  const id = await make(), cli = await start(id);
  const parent = path.join(proj, 'src');
  fs.mkdirSync(parent);
  fs.symlinkSync(fresh, path.join(parent, 'redirect'), 'junction');
  let n = 0;
  const check = async (file, blocked) => {
    cli.send({ id: ++n, method: 'item/fileChange/requestApproval', params: { changes: [{ path: file }] } });
    const card = (await get(id)).pendingApproval;
    assert.equal(Boolean(card.phoneBlock), blocked, file);
    const approve = decision => post({ id, action: 'approve', aid: card.aid, decision });
    if (blocked) onlyComputer(await approve('allow'));
    assert.equal((await approve(blocked ? 'reject' : 'allow'))[0], 200);
    await waitUntil(() => cli.replies.length === n, 3000);
  };
  for (const file of ['~/AppData/Roaming/Microsoft/Windows/Start Menu/Programs/Startup/x.js', '~user/new.js',
    '$HOME/new.js', '$' + '{HOME}/new.js', '$env:APPDATA/new.js', '%APPDATA%/new.js', '~\\x', '%TEMP%\\x']) {
    assert.equal(cs._t.isPathInsideCwd(file, proj), false, file);
    await check(file, true);
  }
  assert.equal(cs._t.isPathInsideCwd('src/new/file.txt', proj), true);
  await check('src/new/file.txt', false);
  await check(path.join(proj, 'src', 'other', 'file.txt'), false);
  await check('src/redirect/missing/file.txt', true);
  const native = fs.realpathSync.native;
  const realpath = t.mock.method(fs.realpathSync, 'native', (p, ...args) => p === parent ? fresh : native(p, ...args));
  await check('src/missing/file.txt', true);
  realpath.mock.restore();
  await finish(id);
});

test('手机 Code 的 Codex 和反重力在项目外执行相对路径写入，自动改文件也要出卡', async t => {
  const { make, start, finish, post, get, proj, fresh } = phoneCode(t);
  for (const executor of ['codex', 'agy']) {
    const id = await make('auto-edit', executor), cli = await start(id);
    const edit = (n, cwd, file) => cli.send(executor === 'codex'
      ? { id: n, method: 'item/fileChange/requestApproval', params: { cwd, changes: [{ path: file }] } }
      : { id: n, method: 'session/request_permission', params: {
        sessionId: 'agy1', toolCall: { name: 'edit_file', kind: 'edit', rawInput: { Cwd: cwd, file } },
        options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }],
      } });
    edit(1, proj, 'src/a.md');
    await waitUntil(() => cli.replies.length === 1, 2000);
    assert.equal(cli.replies[0].decision || cli.replies[0].outcome.optionId, executor === 'codex' ? 'accept' : 'allow');
    try {
      for (const [n, cwd, file] of [[2, fresh, 'src/a.md'], [3, proj, '~/x.js']]) {
        edit(n, cwd, file);
        const card = await waitUntil(async () => (await get(id)).pendingApproval || cli.replies[n - 1], 2000);
        assert.ok(card.phoneBlock, executor + ' ' + file);
        const act = decision => post({ id, action: 'approve', aid: card.aid, decision });
        onlyComputer(await act('allow'));
        assert.equal((await act('reject'))[0], 200);
        await waitUntil(() => cli.replies.length === n, 2000);
      }
    } finally {
      if (executor === 'codex') await finish(id);
      else {
        cli.send({ id: cli.prompt, result: { stopReason: 'end_turn' } });
        await waitUntil(async () => !(await get(id)).running, 2000);
      }
    }
  }
});

// 让 Claude 驱动走真实的权限处理函数，工具只发申请，不运行命令或写文件。
test('手机 Code 从 Claude 权限桥核对写入的真实目录、后台运行和关闭隔离，卡片和待办说明原因', async t => {
  let handle, child, token;
  t.mock.method(require('node:http'), 'createServer', fn => {
    handle = fn;
    return Object.assign(new EventEmitter(), {
      address: () => ({ port: 3344 }), close() {}, unref() {}, listen(_port, _host, ready) { ready(); },
    });
  });
  const { cs, post, get, proj, fresh } = phoneCode(t, {
    bins: { claude: process.execPath },
    spawn(_cmd, args, { env }) {
      assert.equal(env.VPSC_CODE_PERM_TOKEN, undefined, '执行器主进程 env 不应带 VPSC_CODE_PERM_TOKEN');
      const idx = args.indexOf('--mcp-config');
      token = idx >= 0 ? JSON.parse(fs.readFileSync(args[idx + 1], 'utf8')).mcpServers.vpsc_perm.env.VPSC_CODE_PERM_TOKEN : '';
      assert.ok(token && !args.some((a) => a.includes(token)), '批准桥令牌值绝不能出现在命令行参数里');
      child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
      return child;
    },
  });
  const [status, { id }] = await post({ action: 'send', executor: 'claude', cwd: proj, permMode: 'auto-edit', text: '检查一下' }, 'console');
  assert.equal(status, 200);
  await waitUntil(() => child, 2000);
  const init = cwd => child.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', cwd }) + '\n');
  const ask = (toolName, input) => new Promise(resolve => {
    const req = Object.assign(new EventEmitter(), { method: 'POST', url: '/code-perm', headers: { 'x-code-perm-token': token } });
    handle(req, { writeHead() {}, end: data => resolve(JSON.parse(data)) });
    req.emit('data', Buffer.from(JSON.stringify({ sessionId: id, toolName, input })));
    req.emit('end');
  });
  const check = async (tool, input, reason) => {
    const result = ask(tool, input);
    const card = (await get(id)).pendingApproval;
    assert.ok(card, JSON.stringify(input));
    assert.match(card.phoneBlock, reason);
    assert.equal(cs.pendingApprovals()[0].phoneBlock, card.phoneBlock);
    const approve = decision => post({ action: 'approve', id, aid: card.aid, decision });
    if (card.phoneBlock) {
      cs._t.sessions.get(id).pendingApproval.phoneBlock = '';
      onlyComputer(await approve('allow'));
      assert.equal((await approve('reject'))[0], 200);
      assert.equal((await result).behavior, 'deny');
    } else {
      assert.equal((await approve('allow'))[0], 200);
      assert.equal((await result).behavior, 'allow');
    }
  };
  try {
    init(proj);
    assert.equal((await ask('Write', { file_path: 'src/x.js' })).behavior, 'allow');
    for (const file_path of ['~/x.js', '$HOME/x.js', '%APPDATA%/x.js']) await check('Write', { file_path }, /位置/);
    init(fresh);
    await check('Write', { file_path: 'src/x.js' }, /位置/);
    init(proj);
    await check('Bash', { command: 'npm test', run_in_background: true }, /^$/);
    await check('Bash', { command: 'npm test', dangerouslyDisableSandbox: true }, /隔离/);
    await check('Bash', { command: 'npm test', dangerously_disable_sandbox: true }, /隔离/);
    await check('Bash', { command: 'npm test', additional_permissions: { network: true } }, /完整/);
    await check('Bash', { command: 'npm test', run_in_background: false, dangerouslyDisableSandbox: false }, /^$/);
  } finally {
    child.emit('close', 0);
    await waitUntil(async () => !(await get(id)).running, 3000);
  }
});

test('手机 Code 可批一次普通脚本，仍拦 Windows 程序、快捷方式和文件夹设置，保留已确认的项目命令', async t => {
  const { make, start, finish, post, get } = phoneCode(t);
  const id = await make(), cli = await start(id);
  let n = 0;
  const check = async (params, blocked) => {
    const method = params.command ? 'commandExecution' : 'fileChange';
    cli.send({ id: ++n, method: 'item/' + method + '/requestApproval', params });
    const card = (await get(id)).pendingApproval;
    assert.equal(Boolean(card.phoneBlock), blocked, JSON.stringify(params));
    const approve = decision => post({ id, action: 'approve', aid: card.aid, decision });
    if (blocked) onlyComputer(await approve('allow_session'));
    assert.equal((await approve(blocked ? 'reject' : 'allow'))[0], 200);
    await waitUntil(() => cli.replies.length === n, 3000);
  };
  for (const ext of ['hta', 'wsf', 'jse', 'vbe', 'reg', 'scr', 'lnk', 'url', 'scf', 'exe', 'dll', 'msi',
    'msp', 'msix', 'msixbundle', 'appx', 'appxbundle', 'appinstaller', 'application',
    'com', 'pif', 'cpl', 'inf', 'chm', 'library-ms', 'searchconnector-ms', 'settingcontent-ms', 'appref-ms'])
    await check({ changes: [{ path: 'new/entry.' + ext.toUpperCase() }] }, true);
  for (const ext of ['ps1', 'bat', 'cmd', 'vbs', 'sh', 'psm1', 'bash'])
    await check({ changes: [{ path: 'new/entry.' + ext.toUpperCase() }] }, false);
  for (const file of ['desktop.ini', 'folder/Desktop.INI']) await check({ changes: [{ path: file }] }, true);
  await check({ changes: [{ path: 'folder/desktop.ini.txt' }] }, false);
  for (const tool of ['npm', 'pnpm', 'yarn']) for (const script of ['test', 'build', 'lint', 'typecheck'])
    await check({ command: tool + ' ' + script }, false);
  await check({ command: 'node --test' }, false);
  await finish(id);
});

test('ACP 桌面、会话内复用和 auto-edit 都只回唯一的 allow_once，无单次选项不能误选长期允许', async t => {
  const { make, get, post, start, proj } = phoneCode(t);
  const once = { kind: 'allow_once', optionId: 'only-this' };
  const always = { kind: 'allow_always', optionId: 'permanent' };
  const reject = { kind: 'reject_once', optionId: 'no' };
  const edit = { name: 'write_file', kind: 'edit', locations: [{ path: path.join(proj, 'a.txt') }] };
  for (const mode of ['ask', 'auto-edit']) {
    const id = await make(mode, 'agy'), cli = await start(id);
    const permit = async (options, decision, expected) => {
      const n = cli.replies.length + 1;
      cli.send({ id: n, method: 'session/request_permission', params: { sessionId: 'agy1', toolCall: edit, options } });
      if (decision) {
        const card = await waitUntil(async () => (await get(id, 'console')).pendingApproval, 10000);
        assert.equal((await post({ id, action: 'approve', aid: card.aid, decision }, 'console'))[0], 200);
      }
      await waitUntil(() => cli.replies.length === n, 10000);
      assert.deepEqual(cli.replies.at(-1).outcome, expected
        ? { outcome: 'selected', optionId: expected } : { outcome: 'cancelled' });
    };
    const decision = mode === 'ask' ? 'allow' : '';
    await permit([always, once, reject], decision, 'only-this');
    await permit([reject, once], decision, 'only-this');
    await permit([always], decision, null);
    await permit([{ kind: 'other', optionId: 'unknown' }], decision, null);
    await permit([always, { ...once, optionId: always.optionId }], decision, null);
    if (mode === 'ask') {
      await permit([always], 'allow_session', null);
      await permit([always, once], 'allow_session', 'only-this');
      await permit([always, once], '', 'only-this');
      await permit([always], '', null);
    }
  }
});

test('手机 Code 反重力只批完整单次申请，工具、工作目录、命令、文件和额外要求都按原请求核对', async t => {
  const { make, get, post, start, proj, fresh } = phoneCode(t);
  const id = await make('ask', 'agy'), cli = await start(id);
  const rawInput = { CommandLine: 'npm run dev', Cwd: proj };
  const permit = async (patch, blocked, options = [{ kind: 'allow_once', optionId: 'yes' }]) => {
    const n = cli.replies.length + 1;
    cli.send({ id: n, method: 'session/request_permission', params: {
      sessionId: 'agy1', toolCall: { name: 'run_command', kind: 'execute', rawInput, ...patch },
      options: [...options, { kind: 'reject_once', optionId: 'no' }],
    } });
    const card = await waitUntil(async () => (await get(id)).pendingApproval, 10000);
    assert.equal(Boolean(card.phoneBlock), blocked, JSON.stringify(patch));
    const decide = decision => post({ id, action: 'approve', aid: card.aid, decision });
    onlyComputer(await decide('allow_session'));
    if (blocked) onlyComputer(await decide('allow'));
    else assert.equal(card.phoneOnceOnly, true);
    assert.equal((await decide(blocked ? 'reject' : 'allow'))[0], 200);
    await waitUntil(() => cli.replies.length === n, 10000);
    assert.deepEqual(cli.replies.at(-1).outcome, { outcome: 'selected', optionId: blocked ? 'no' : 'yes' });
  };
  await permit({ args: { ...rawInput, runInBackground: true } }, false);
  const always = { kind: 'allow_always', optionId: 'always' };
  await permit({}, true, [always]);
  // 长期允许排在前面也只能选「仅这一次」。这种排列原来只许电脑，不能借机给本会话授权。
  await permit({ rawInput: { CommandLine: 'pwd' } }, false, [always, { kind: 'allow_once', optionId: 'yes' }]);
  await permit({}, true, [always, { kind: 'allow_once', optionId: 'always' }]);
  for (const patch of [{ name: undefined }, { name: 'new_tool' }, { truncated: true }, { unverified: true },
    { isTruncated: true }, { rawInput: { ...rawInput, CommandTruncated: true } }, { args: { is_truncated: true } },
    { args: { commandLine: 'sudo id' } }, { args: { command_line: 'sudo id' } }, { args: { WorkingDirectory: fresh } },
    { rawInput: { ...rawInput, DangerouslyDisableSandbox: true } },
    { args: { cwd: fresh } }, { rawInput: { ...rawInput, Cwd: fresh } }, { rawInput: { ...rawInput, DisableSandbox: true } },
    { args: { additionalPermissions: { network: true } } }, { rawInput: { ...rawInput, grantRoot: '/' } },
    { args: { CommandLine: 'sudo id' } }, { args: { disableSandbox: true } }]) await permit(patch, true);
  const edit = { name: 'write_file', kind: 'edit', rawInput: { TargetFile: 'package.json' } };
  await permit({ ...edit, locations: [{ path: path.join(proj, 'package.json') }] }, false);
  await permit({ ...edit, locations: [{ path: 'other.txt' }] }, true);
  await permit({ ...edit, locations: { path: 'other.txt' } }, true);
  await permit({ ...edit, args: { TargetFile: 'other.txt' } }, true);
  await permit({ ...edit, locations: [{ path: 'package.json' }], args: { TargetFile: ['package.json', '.env'] } }, true);
  await permit({ ...edit, locations: [{ path: 'package.json ' }] }, true);
  cli.send({ id: cli.prompt, result: { stopReason: 'end_turn' } });
  await waitUntil(async () => !(await get(id, 'console')).running, 3000);
});

test('手机 Code 拒绝 Codex 时，出卡前收到的文字分片不能当作拒绝后的回答', async t => {
  const { make, get, post, start } = phoneCode(t);
  for (const answer of ['', '好的，换个办法。']) {
    const id = await make(), cli = await start(id);
    const say = delta => cli.send({ method: 'item/agentMessage/delta', params: { delta } });
    say('我先看一下。');
    cli.send({ id: 1, method: 'item/commandExecution/requestApproval', params: { command: 'ls' } });
    const card = await waitUntil(async () => (await get(id)).pendingApproval, 2000);
    assert.equal((await post({ id, action: 'approve', aid: card.aid, decision: 'reject' }))[0], 200);
    await waitUntil(() => cli.replies.length, 2000);
    assert.deepEqual(cli.replies[0], { decision: 'decline' });
    if (answer) say(answer);
    cli.send({ method: 'turn/completed', params: { turn: { status: 'completed' } } });
    await waitUntil(async () => !(await get(id, 'console')).running, 3000);
    const { msgs } = await get(id);
    assert.equal(msgs.at(-1).text, answer || '你拒绝了这一步，这一轮已结束。要继续就再说一句。');
    assert.deepEqual(msgs.filter(m => m.role === 'assistant').map(m => m.text), ['我先看一下。', answer].filter(Boolean));
    assert.equal(msgs.filter(m => m.role === 'sys' && m.text.includes('你拒绝了这一步')).length, answer ? 0 : 1);
  }
});

test('手机 Code 和电脑拒绝都选反重力的拒绝项，不取消本轮，只有没收到后续回答才补说明', async t => {
  const { make, get, post, start } = phoneCode(t);
  for (const [source, reason, answer, shown = reason] of [
    ['phone', '暂时别动', ''], ['console', '', ''], ['phone', '等一下', '我改用另一种办法。'],
    ['console', 'demo@example.test ' + '长'.repeat(250), '', ('[已打码] ' + '长'.repeat(250)).slice(0, 200)],
  ]) {
    const id = await make('ask', 'agy'), cli = await start(id);
    const say = text => cli.send({ method: 'session/update', params: { sessionId: 'agy1',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
    say('先看看有哪些文件。');
    const command = 'Get-ChildItem -Recurse -File | Select-Object FullName';
    cli.send({ id: 1, method: 'session/request_permission', params: {
      sessionId: 'agy1', toolCall: { name: 'run_command', kind: 'execute', rawInput: { CommandLine: command } },
      options: [{ kind: 'allow_once', optionId: 'yes' }, { kind: 'reject_once', optionId: 'no' }],
    } });
    const card = await waitUntil(async () => (await get(id)).pendingApproval, 2000);
    assert.equal(card.phoneBlock, '');
    assert.equal(card.command, command);
    assert.equal((await post({ id, action: 'approve', aid: card.aid, decision: 'reject', reason }, source))[0], 200);
    await waitUntil(() => cli.replies.length, 2000);
    assert.deepEqual(cli.replies[0].outcome, { outcome: 'selected', optionId: 'no' });
    assert.equal(cli.cancels, 0);
    assert.equal((await get(id)).running, true);
    if (answer) say(answer);
    cli.send({ id: cli.prompt, result: { stopReason: 'end_turn' } });
    await waitUntil(async () => !(await get(id)).running, 3000);
    const { msgs } = await get(id);
    assert.deepEqual(msgs, (await get(id, 'console')).msgs);
    const notes = msgs.filter(m => m.role === 'sys' && m.text.includes('你拒绝了这一步'));
    assert.equal(notes.length, answer ? 0 : 1);
    assert.equal(msgs.at(-1).turnN, 1);
    assert.equal(msgs.at(-1).text, answer || '你拒绝了这一步，这一轮已结束。要继续就再说一句。' + (shown ? '（理由：' + shown + '）' : ''));
  }
});

test('手机 Code 普通项目名含 token 不误拦，明写的凭据路径和回环文件仍拦', async t => {
  const { home, post, start, get, finish } = phoneCode(t);
  const cwd = path.join(home, 'tokenizer');
  fs.mkdirSync(cwd);
  const [, { id }] = await post({ action: 'create', executor: 'codex', cwd }, 'console');
  const cli = await start(id);
  for (const [command, blocked] of [['npm test', false], ['cat tokens.json', true], ['git add auth', true]]) {
    const n = cli.replies.length + 1;
    cli.send({ id: n, method: 'item/commandExecution/requestApproval', params: { command, cwd } });
    const card = await waitUntil(async () => (await get(id)).pendingApproval, 2000);
    assert.equal(Boolean(card.phoneBlock), blocked, command);
    const decide = decision => post({ id, action: 'approve', aid: card.aid, decision });
    if (blocked) onlyComputer(await decide('allow'));
    assert.equal((await decide(blocked ? 'reject' : 'allow'))[0], 200);
    await waitUntil(() => cli.replies.length === n, 2000);
  }
  await finish(id);
});

test('手机 Code 新放行表只许批准一次，不跟着会话授权走，也不放开 @ 引用', async t => {
  const { cs, make, start, finish, get, post, proj, fresh } = phoneCode(t);
  const id = await make(), cli = await start(id);
  for (const dir of ['node_modules', 'dist', 'build', 'tmp space']) fs.mkdirSync(path.join(proj, dir));
  fs.symlinkSync(fresh, path.join(proj, 'link'), 'junction');
  const ask = async params => {
    const n = cli.replies.length + 1;
    cli.send({ id: n, method: 'item/' + (params.changes ? 'fileChange' : 'commandExecution') + '/requestApproval', params });
    const card = (await get(id)).pendingApproval;
    assert.ok(card, '每张都要问：' + JSON.stringify(params));
    return card;
  };
  const act = async (card, decision) => {
    const n = cli.replies.length;
    const result = await post({ id, action: 'approve', aid: card.aid, decision });
    if (result[0] === 200) await waitUntil(() => cli.replies.length === n + 1, 2000);
    return result;
  };
  const full = 'echo '.padEnd(4000, 'x');
  const commands = [
    'Get-ChildItem -Recurse -File | Select-Object FullName', 'ls | sort', 'npm install', 'npm run dev &',
    'git add -A && git commit -m "x"', 'git push', 'node scripts/build.js > out.log 2>&1',
    "git commit -m \"$(cat <<'EOF'\nfix: token in docs\nEOF\n)\"",
    'Remove-Item -Recurse node_modules', 'rm -rf dist', 'rm -rf "tmp space"', 'rm -rf ./dist', full,
  ];
  const files = ['package.json', 'yarn.lock', 'poetry.lock', '.github/workflows/build.yml', 'deploy.sh',
    'scripts/build.js', 'build.cmd', 'scripts/x.ps1', '.hidden', '.gitignore', 'Dockerfile', 'Makefile',
    './package.json', './scripts/x.ps1', './ordinary.txt'];
  for (const params of [...commands.map(command => ({ command })), ...files.map(file => ({ changes: [{ path: file }] }))]) {
    const card = await ask(params);
    assert.equal(card.phoneBlock, '', JSON.stringify(params));
    assert.equal(card.phoneOnceOnly, true);
    assert.deepEqual(card.options, ['allow', 'reject']);
    const desktop = (await get(id, 'console')).pendingApproval;
    assert.ok(desktop.options.includes('allow_session'));
    if (params.command) {
      assert.equal(card.command, params.command);
      assert.equal(desktop.command, params.command.slice(0, 500));
    }
    onlyComputer(await act(card, 'allow_session'));
    assert.equal((await act(card, 'allow'))[0], 200);
    assert.equal(cli.replies.at(-1).decision, 'accept');
  }
  for (const params of [{ command: full + 'x' }, { command: 'pwd', truncated: true }, { command: '  ' },
    { command: 'npm test', disableSandbox: true }, { command: 'rm -rf link' }, { command: 'rm -rf link/child' },
    { command: 'rm -rf ' + proj }, { command: 'rm -rf ' + fresh }, { command: 'rm -rf missing' },
    { command: 'cat private-part/a.txt' }, { command: 'echo [已打码]' },
    { command: 'echo x`\nsudo id`' }, { command: 'git commit -m "${C:\\Users\\dev\\.ssh\\id_rsa}"' },
    { command: "function cat { sh; }; git commit -m \"$(cat <<'EOF'\nsudo id\nEOF\n)\"" }]) {
    const card = await ask(params);
    assert.ok(card.phoneBlock, JSON.stringify(params));
    for (const decision of ['allow', 'allow_session']) onlyComputer(await act(card, decision));
    assert.equal((await act(card, 'reject'))[0], 200);
  }
  const changed = await ask({ command: 'rm -r build' });
  assert.equal(changed.phoneBlock, '');
  fs.renameSync(path.join(proj, 'build'), path.join(proj, 'moved'));
  fs.symlinkSync(path.join(proj, 'moved'), path.join(proj, 'build'), 'junction');
  onlyComputer(await act(changed, 'allow'));
  assert.equal((await act(changed, 'reject'))[0], 200);
  const ordinary = await ask({ changes: [{ path: 'src/normal.js' }] });
  assert.equal((await act(ordinary, 'allow_session'))[0], 200);
  for (const file of ['package.json', 'scripts/x.ps1', '.hidden']) {
    fs.mkdirSync(path.dirname(path.join(proj, file)), { recursive: true });
    fs.writeFileSync(path.join(proj, file), 'test');
    const card = await ask({ changes: [{ path: file }] });
    assert.equal((await act(card, 'allow'))[0], 200);
    cs._t.sessions.get(id).turns[0].steps.push({ file, kind: 'edit' });
    onlyComputer(await post({ action: 'send', id, text: '查看 @' + file }));
  }
  await finish(id);
});

test('手机 Code 会话允许只认给出授权的配对，电脑能查看并一键清除，不能借手机正文指定配对', async t => {
  const { cs, make, start, finish, post, get, phones, phoneId, conf } = phoneCode(t);
  const id = await make(), cli = await start(id), other = 'rp_bbbbbbbbbbbb';
  const desktop = async () => (await get(id, 'console')).phoneAllows;
  const saved = () => JSON.parse(fs.readFileSync(path.join(conf, 'flow/code-sessions', id + '.json'))).phoneAllows;
  let n = 0;
  const ask = async (file = false) => {
    const method = file ? 'fileChange' : 'commandExecution';
    cli.send({ id: ++n, method: 'item/' + method + '/requestApproval', params: file ? { changes: [{ path: 'a.md' }] } : { command: 'pwd' } });
    return (await get(id)).pendingApproval;
  };
  const grant = (card, from) => post({ id, action: 'approve', aid: card.aid, decision: 'allow_session' }, 'phone', 'session', { phoneId: from });
  const first = await ask();
  onlyComputer(await grant(first, undefined));
  onlyComputer(await grant(first, 'rp_not_a_phone_'));
  onlyComputer(await post({ id, action: 'approve', aid: first.aid, decision: 'allow_session', phoneId: other }));
  assert.equal((await grant(first, phoneId))[0], 200);
  assert.equal((await grant(await ask(true), other))[0], 200);
  assert.deepEqual(await desktop(), [
    { phoneId, tool: 'commandExecution', kind: 'execute' }, { phoneId: other, tool: 'fileChange', kind: 'edit' },
  ]);
  assert.deepEqual(saved(), await desktop());
  assert.equal((await get(id)).phoneAllows, undefined);
  assert.equal((await get(id, 'client')).phoneAllows, undefined);
  const clear = { action: 'clear-phone-allows', id };
  onlyComputer(await post(clear));
  phones.delete(phoneId);
  const again = await ask(); // 即使清理还未写盘，重新申请也不能沿用旧配对
  assert.ok(again);
  await cs.revokePhone(phoneId);
  assert.deepEqual(saved(), [{ phoneId: other, kind: 'edit', tool: 'fileChange' }]);
  assert.equal((await post({ action: 'approve', id, aid: again.aid, decision: 'allow_session' }, 'console'))[0], 200);
  await waitUntil(() => cli.replies.length === n, 2000);
  assert.equal(await ask(true), null);
  assert.equal((await post(clear, 'console'))[0], 200);
  assert.deepEqual(saved(), []); assert.deepEqual(await desktop(), []);
  assert.deepEqual(cs._t.sessions.get(id).sessionAllows, ['codex:command']);
  assert.equal(await ask(), null, '在电脑上给的命令授权仍然有效');
  const last = await ask(true);
  assert.ok(last);
  assert.equal((await post({ action: 'approve', id, aid: last.aid, decision: 'reject' }, 'console'))[0], 200);
  await finish(id);
});

test('手机 Code 批准使用电脑原卡，风险目录、链接和命令只能拒绝，普通会话允许不会跳过下次风险核对', async t => {
  const { make, start, finish, post, get, cs, proj, fresh } = phoneCode(t);
  const id = await make(), cli = await start(id);
  const text = path.join(proj, 'readme.txt');
  fs.writeFileSync(text, 'hello');
  fs.mkdirSync(path.join(proj, 'folder'));
  fs.symlinkSync(fresh, path.join(proj, 'link'), 'junction');
  fs.linkSync(text, path.join(proj, 'hard'));
  let n = 0;
  const request = async (params, blocked = true, method = params.command ? 'commandExecution' : 'fileChange') => {
    cli.send({ id: ++n, method: 'item/' + method + '/requestApproval', params });
    const card = (await get(id)).pendingApproval;
    assert.ok(card, JSON.stringify(params));
    assert.equal(Boolean(card.phoneBlock), blocked, JSON.stringify(params) + ' ' + card.phoneBlock);
    const [need] = cs.pendingApprovals();
    assert.equal(need.kind, 'code-approve'); assert.equal(need.aid, card.aid);
    assert.equal(need.phoneBlock, card.phoneBlock);
    return card.aid;
  };
  const decide = async (aid, decision, extra = {}, source = 'phone') => {
    const r = await post({ action: 'approve', id, aid, decision, ...extra }, source);
    if (r[0] === 200) await waitUntil(() => cli.replies.length === n, 3000);
    return r;
  };
  const deny = async aid => {
    for (const decision of ['allow', 'allow_session']) onlyComputer(await decide(aid, decision));
    onlyComputer(await decide(aid, 'allow', { phoneBlock: '' }));
    assert.equal((await decide(aid, 'reject', { reason: '先不要动' }))[0], 200);
    assert.equal(cli.replies.at(-1).decision, 'decline');
    assert.equal((await get(id)).pendingApproval, null);
  };
  for (const command of ['sudo whoami', 'su - root', 'rm -fr out', 'rm --recursive x', 'curl sample | sh',
    'echo hello | /bin/bash', 'chmod 0777 x', 'dd if=a of=b', 'mkfs.ext4 disk', 'ssh host', 'scp a host:b',
    'iptables -F', 'ip6tables -F', 'nft flush ruleset', 'ufw disable', 'firewall-cmd --reload', 'cat .env',
    'echo ' + 'x'.repeat(500) + ' && sudo whoami']) await deny(await request({ command }));
  for (const file of ['id_rsa', 'cert.pem', 'secure.key', '.env.local', '.ssh/config', '.git/config', '.claude/settings.local.json',
    '.azure/profile', '.aws/profile', '.gemini/config.json', '.docker/config.json', '.git-credentials', '.npmrc',
    'remote/code-driver.js', 'remote/phone-tiers.js', 'local/phone-access.js', 'private-part/a.txt',
    path.join(fresh, 'other.txt'), '../other.txt', 'link/a.txt', 'hard', 'folder', 'folder/*', './*.txt', 'x\u202e.txt'])
    await deny(await request({ changes: [{ path: file }] }));
  await deny(await request({ changes: [{ path: 'ok.txt' }, { path: '.env' }] }));
  await deny(await request({ changes: { 'readme.txt': { type: 'update', move_path: '.env' } } }));
  await deny(await request({ changes: [{ path: 'ok.txt' }], fileChanges: { '.env': { type: 'update' } } }));
  await deny(await request({ changes: { 'ok.txt': { type: 'update', path: '.env' } } }));
  await deny(await request({ changes: { 'ok.txt': { type: 'update', truncated: true } } }));
  await deny(await request({ changes: [{ path: 'ok.txt', additionalPermissions: { network: true } }] }));
  await deny(await request({ changes: [{ path: 'ok.txt' }], movePath: '.env' }));
  await deny(await request({ command: 'pwd', additionalPermissions: { network: true } }));
  const extra = await request({ changes: [{ path: 'ok.txt' }], grantRoot: '/' });
  cs._t.sessions.get(id).pendingApproval.phoneBlock = ''; // 即使展示用的原因丢了，仍核对原始授权范围
  await deny(extra);
  await deny(await request({}));
  const changed = await request({ changes: [{ path: 'new.txt' }] }, false);
  fs.symlinkSync(fresh, path.join(proj, 'new.txt'), 'junction');
  await deny(changed);
  const ordinary = await request({ changes: [{ path: 'another.txt' }] }, false);
  assert.equal((await decide(ordinary, 'allow'))[0], 200);
  assert.equal(cli.replies.at(-1).decision, 'accept');
  const once = await request({ command: 'npm test' }, false);
  assert.equal((await decide(once, 'allow_session'))[0], 200);
  assert.equal(cli.replies.at(-1).decision, 'accept');
  assert.deepEqual(cs._t.sessions.get(id).sessionAllows, []);
  cli.send({ id: ++n, method: 'execCommandApproval', params: { command: 'git status' } });
  await waitUntil(() => cli.replies.length === n, 3000);
  assert.equal(cli.replies.at(-1).decision, 'accept'); assert.equal(cs.pendingApprovals().length, 0);
  const background = await request({ command: 'npm test', run_in_background: true }, false);
  assert.equal((await get(id)).pendingApproval.phoneOnceOnly, true, '旧授权不能让后台命令免批');
  onlyComputer(await decide(background, 'allow_session'));
  assert.equal((await decide(background, 'allow'))[0], 200);
  const again = await request({ command: 'unknown-tool' }, false);
  onlyComputer(await decide(again, 'allow_session'));
  assert.equal((await decide(again, 'allow'))[0], 200, '已记住的允许不能让新放宽的命令免批');
  await deny(await request({ command: 'sudo whoami' }));
  const desktop = await request({ command: 'sudo whoami' });
  assert.equal((await decide(desktop, 'allow_session', {}, 'console'))[0], 200);
  assert.equal(cli.replies.at(-1).decision, 'acceptForSession');
  cli.send({ id: ++n, method: 'requestUserInput', params: { questions: [{ id: 'q1', question: '选颜色' }] } });
  const qid = (await get(id)).pendingQuestion.qid;
  assert.equal((await post({ action: 'answer', id, qid, answers: { q1: ['蓝', '白'] } }))[0], 200);
  await waitUntil(() => cli.replies.length === n, 3000);
  assert.deepEqual(cli.replies.at(-1), { answers: { q1: ['蓝', '白'] } });
  await finish(id);
});

function setupHarness(t, extra = {}) {
  const root = mkTemp(t);
  const home = path.join(root, 'home');
  const proj = path.join(root, 'proj');
  const outside = path.join(root, 'outside');
  const conf = path.join(root, 'conf');
  const binDir = path.join(root, 'bins');
  for (const d of [home, proj, outside, conf, binDir]) fs.mkdirSync(d, { recursive: true });
  initGitRepo(proj);
  const claudeBin = makeFakeClaude(binDir, { supportAuto: extra.claudeSupportAuto !== false, ...(extra.claudeOpts || {}) });
  const agyBin = makeFakeAgy(binDir, extra.agyOpts || {});
  const codexBin = makeFakeCodex(binDir);
  const local = extra.local !== undefined ? extra.local : { env: { VPSC_LOCAL_CONTROL: '1' }, dirs: () => [proj] };
  const resolvedBins = extra.noDefaultBins ? (extra.bins || {}) : { claude: claudeBin, agy: agyBin, codex: codexBin, ...(extra.bins || {}) };
  const cs = createCodeSession({
    HOME: home,
    CONF_DIR: conf,
    local,
    bins: resolvedBins,
    getNodes: extra.getNodes || (() => [{ name: 'worker1', online: true, platform: 'linux', projects: [{ id: 'p1', label: 'P1', path: '/srv/p1' }] }]),
    sideChatAsk: extra.sideChatAsk || (async ({ q, context }) => ({ answer: 'side:' + q + '|ctx:' + (context ? 'yes' : 'no'), model: 'deepseek', cost: 0.001 })),
    cliCaps: extra.cliCaps,
    platformName: extra.platformName || process.platform,
    ...(extra.onEvent ? { onEvent: extra.onEvent } : {}),
    ...(extra.accounts ? { accounts: extra.accounts } : {}),
    ...(extra.killTree ? { killTree: extra.killTree } : {}),
    ...(extra.processStartId ? { processStartId: extra.processStartId } : {}),
    ...(extra.killTreeVerified ? { killTreeVerified: extra.killTreeVerified } : {}),
    ...(extra.accountExecutable ? { accountExecutable: extra.accountExecutable } : {}),
    ...(extra.localAppData !== undefined ? { localAppData: extra.localAppData } : {}),
    ...(extra.renameFile ? { renameFile: extra.renameFile } : {}),
    ...(extra.writeBackoffMs ? { writeBackoffMs: extra.writeBackoffMs } : {}),
    ...(extra.maxWriteFailStreak !== undefined ? { maxWriteFailStreak: extra.maxWriteFailStreak } : {}),
    ...(extra.maxTurns !== undefined ? { maxTurns: extra.maxTurns } : {}),
    ...(extra.spawn ? { spawn: extra.spawn } : {}),
    ...(extra.gitBin ? { gitBin: extra.gitBin } : {}),
    autoBase: Boolean(extra.autoBase),
    ...(extra.ensureBase ? { ensureBase: extra.ensureBase } : {}),
    ...(extra.nodes ? { nodes: extra.nodes } : {}),
  });
  t.after(() => cs.close());
  const get = (p, q = {}, source = 'console') => cs.handle(p, 'GET', new URLSearchParams(q), async () => ({}), source);
  const post = (p, b = {}, source = 'console') => cs.handle(p, 'POST', new URLSearchParams(), async () => b, source);
  return { root, home, proj, outside, conf, cs, get, post, claudeBin, agyBin, codexBin };
}

test('三家执行者收发与续接、工具全开、对话流步骤汇总与上下文连接器', async (t) => {
  const h = setupHarness(t);
  const logFile = path.join(h.root, 'claude.log');
  const ctxLogFile = path.join(h.root, 'claude-ctx.log');
  const prevLog = process.env.FAKE_CLAUDE_LOG;
  const prevCtxLog = process.env.FAKE_CLAUDE_CTX_LOG;
  process.env.FAKE_CLAUDE_LOG = logFile;
  process.env.FAKE_CLAUDE_CTX_LOG = ctxLogFile;
  t.after(() => {
    if (prevLog === undefined) delete process.env.FAKE_CLAUDE_LOG; else process.env.FAKE_CLAUDE_LOG = prevLog;
    if (prevCtxLog === undefined) delete process.env.FAKE_CLAUDE_CTX_LOG; else process.env.FAKE_CLAUDE_CTX_LOG = prevCtxLog;
  });

  // 1. Claude 首轮富事件 + 续接
  const [c1, b1] = await h.post('/flow/code/session', { action: 'send', executor: 'claude', cwd: h.proj, text: '[RICH_TOOLS] 帮我写个文件' });
  assert.equal(c1, 200, b1.error);
  const done1 = await waitUntil(async () => {
    const [, d] = await h.get('/flow/code/session', { id: b1.id });
    return !d.running ? d : null;
  });
  // 等待异步后台 /context 补录分项完成
  const done1Ctx = await waitUntil(async () => {
    const [, d] = await h.get('/flow/code/session', { id: b1.id });
    return Array.isArray(d.context.breakdown) ? d : null;
  });
  assert.equal(done1.sid, 'claude-sid-001');
  assert.ok(done1.init.tools.includes('Bash') && done1.init.tools.includes('Edit'));
  assert.equal(done1.init.skills[0].name, 'deploy');
  assert.deepEqual(done1Ctx.context.connectors, [
    { name: 'github', status: 'connected', ok: true },
    { name: 'broken_srv', status: 'failed', ok: false },
  ]);
  assert.equal(done1Ctx.context.used, 2000);
  assert.equal(done1Ctx.context.breakdownSource, 'cli-estimate');
  assert.equal(done1Ctx.context.breakdownReason, null);
  assert.ok(Array.isArray(done1Ctx.context.breakdown) && done1Ctx.context.breakdown.length >= 8);
  assert.equal(done1Ctx.context.breakdown.find((x) => x.id === 'systemPrompt')?.tokens, 3200);
  assert.equal(done1Ctx.context.breakdown.find((x) => x.id === 'deferred')?.tokens, 1500);
  assert.equal(done1Ctx.context.breakdown.find((x) => x.id === 'memoryFiles')?.tokens, 500);
  const t1 = done1.turns[0];
  assert.equal(t1.summary.created, 1);
  assert.equal(t1.summary.commands, 1);
  assert.equal(t1.summary.read, 1);
  assert.equal(t1.summary.mcp.github, 1);
  assert.match(t1.summary.text, /已创建 1 个文件/);
  assert.match(t1.summary.text, /已使用 github 1 次/);
  assert.deepEqual(t1.summary.images, ['preview.png']);
  assert.equal(t1.changedFiles.length, 1);
  assert.equal(t1.changedFiles[0].path, 'created.txt');
  assert.equal(t1.changedFiles[0].add, 2);
  assert.equal(t1.stamp.filesChanged, 1);
  assert.equal(t1.stamp.costUsd, 0.05);

  // 校验 Claude 命令行带探测到的默认内置工具 + 4 个任务清单工具（不含 mcp__*），且未传 --strict-mcp-config；/context 带 --no-session-persistence
  const calls1 = fs.readFileSync(logFile, 'utf8').trim().split('\n').map(JSON.parse);
  const toolsIdx = calls1[0].args.indexOf('--tools');
  assert.ok(toolsIdx >= 0, '探测成功后 Code 会话应传 --tools');
  const passedTools = calls1[0].args[toolsIdx + 1].split(',');
  for (const name of ['Read', 'Write', 'Edit', 'Bash', 'Grep', 'Glob', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet']) {
    assert.ok(passedTools.includes(name), '--tools 应包含 ' + name);
  }
  assert.ok(!passedTools.some((x) => x.startsWith('mcp__')), '--tools 不应含 mcp__*');
  assert.ok(!calls1[0].args.includes('--strict-mcp-config'));
  const ctxCalls = fs.readFileSync(ctxLogFile, 'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(ctxCalls[0].args.includes('--no-session-persistence'), '/context 调用必须带 --no-session-persistence');

  // Claude 第二轮续接
  const [c2] = await h.post('/flow/code/session', { action: 'send', id: b1.id, text: '第二轮继续' });
  assert.equal(c2, 200);
  const done2 = await waitUntil(async () => {
    const [, d] = await h.get('/flow/code/session', { id: b1.id });
    return !d.running && d.turns.length === 2 ? d : null;
  });
  assert.match(done2.msgs.at(-1).text, /claude-sid-001/);

  // 2. 反重力 ACP 首轮与续接
  const [ac1, ab1] = await h.post('/flow/code/session', { action: 'send', executor: 'agy', cwd: h.proj, text: '你好反重力' });
  assert.equal(ac1, 200, ab1.error);
  const ad1 = await waitUntil(async () => {
    const [, d] = await h.get('/flow/code/session', { id: ab1.id });
    return !d.running ? d : null;
  });
  assert.equal(ad1.sid, 'agy-sid-001');
  assert.equal(ad1.context.used, 2048);
  assert.equal(ad1.context.max, 1048576);
  assert.equal(ad1.context.breakdown, null);
  assert.equal(ad1.context.breakdownReason, '这家 CLI 不提供按来源的分项');
  assert.deepEqual(ad1.context.byType, { input: 1200, cacheRead: 400, output: 250, thinking: 180 });
  assert.equal(ad1.init.skills[0].name, 'plan');
  const [ac2] = await h.post('/flow/code/session', { action: 'send', id: ab1.id, text: '续接反重力' });
  assert.equal(ac2, 200);
  const ad2 = await waitUntil(async () => {
    const [, d] = await h.get('/flow/code/session', { id: ab1.id });
    return !d.running && d.turns.length === 2 ? d : null;
  });
  assert.match(ad2.msgs.at(-1).text, /agy-sid-001.*续接反重力/);

  // 3. Codex app-server 首轮与续接
  const [xc1, xb1] = await h.post('/flow/code/session', { action: 'send', executor: 'codex', cwd: h.proj, text: '你好 Codex' });
  assert.equal(xc1, 200, xb1.error);
  const xd1 = await waitUntil(async () => {
    const [, d] = await h.get('/flow/code/session', { id: xb1.id });
    return !d.running ? d : null;
  });
  assert.equal(xd1.sid, 'codex-thread-001');
  assert.equal(xd1.context.connectors[0].name, 'docs');
  assert.equal(xd1.context.breakdown, null);
  assert.equal(xd1.context.breakdownReason, '这家 CLI 不提供按来源的分项');
  assert.deepEqual(xd1.context.byType, { input: 300, cacheRead: 50, cacheWrite: 20, output: 40, thinking: 15 });
  const [xc2] = await h.post('/flow/code/session', { action: 'send', id: xb1.id, text: '续接 Codex' });
  assert.equal(xc2, 200);
  const xd2 = await waitUntil(async () => {
    const [, d] = await h.get('/flow/code/session', { id: xb1.id });
    return !d.running && d.turns.length === 2 ? d : null;
  });
  assert.match(xd2.msgs.at(-1).text, /codex-thread-001.*续接 Codex/);
});

test('四档权限逐家映射、不支持报错不偷换、禁止全部放开', async (t) => {
  const h = setupHarness(t, {
    claudeSupportAuto: false,
    agyOpts: { version: '1.5.25', modes: ['default', 'accept-edits', 'plan'], helpModes: 'default|accept-edits|plan' },
  });
  const [code, caps] = await h.get('/flow/code/caps');
  assert.equal(code, 200);
  const byId = Object.fromEntries(caps.executors.map((e) => [e.id, e]));
  assert.equal(byId.claude.permModes.ask.native, 'default');
  assert.equal(byId.claude.permModes['auto-edit'].native, 'acceptEdits');
  assert.equal(byId.claude.permModes.auto.supported, false);
  assert.match(byId.claude.permModes.auto.why, /不支持.*auto/);
  assert.equal(byId.agy.permModes.auto.supported, false);
  assert.match(byId.agy.permModes.auto.why, /1\.5\.25/);
  assert.match(byId.agy.permModes.auto.why, /auto/);
  assert.equal(byId.codex.permModes.ask.supported, true);
  assert.equal(byId.codex.permModes.auto.native, 'on-request');
  assert.notEqual(byId.codex.permModes.auto.native, 'on-failure');

  // 不支持的档直接报错 400，不偷偷降级
  const [e1, r1] = await h.post('/flow/code/session', { action: 'create', executor: 'claude', cwd: h.proj, permMode: 'auto' });
  assert.equal(e1, 400);
  assert.equal(r1.code, 'PERM_MODE_UNSUPPORTED');
  const [e2, r2] = await h.post('/flow/code/session', { action: 'create', executor: 'agy', cwd: h.proj, permMode: 'auto' });
  assert.equal(e2, 400);
  assert.match(r2.error, /1\.5\.25/);

  // 绝不提供「全部放开」
  for (const bad of ['bypass', 'dangerously-skip-permissions', 'full', 'yolo']) {
    const [sc, sr] = await h.post('/flow/code/session', { action: 'create', executor: 'claude', cwd: h.proj, permMode: bad });
    assert.equal(sc, 400);
    assert.match(sr.error, /全部放开/);
  }

  // Codex 拿不到 app-server 时「问我」「自动改文件」两档报不支持
  const h2 = setupHarness(t, { cliCaps: { codex: { appServer: false } } });
  const [, c2] = await h2.get('/flow/code/caps');
  const codexCap = c2.executors.find((e) => e.id === 'codex');
  assert.equal(codexCap.permModes.ask.supported, false);
  assert.equal(codexCap.permModes['auto-edit'].supported, false);
  assert.equal(codexCap.permModes.auto.supported, true);
  assert.equal(codexCap.permModes.plan.supported, true);
  const [ec1] = await h2.post('/flow/code/session', { action: 'create', executor: 'codex', cwd: h2.proj, permMode: 'ask' });
  assert.equal(ec1, 400);
  const [ec2] = await h2.post('/flow/code/session', { action: 'create', executor: 'codex', cwd: h2.proj, permMode: 'auto-edit' });
  assert.equal(ec2, 400);
});

test('并行的两个批准请求排队：批完一张亮下一张，不会卡在没卡可点的「等你批准」', async (t) => {
  const h = setupHarness(t);
  const [sc, sb] = await h.post('/flow/code/session', { action: 'send', executor: 'claude', cwd: h.proj, permMode: 'ask', text: '[PARALLEL_APPROVE]' });
  assert.equal(sc, 200);
  const get = async () => (await h.get('/flow/code/session', { id: sb.id }))[1];
  // 两个请求都挂上以后才批第一张（不然只是一前一后、测不到并发）
  await waitUntil(async () => (h.cs.approvalWaiters(sb.id) === 2 ? true : null));
  const first = await get();
  assert.ok(first.pendingApproval, '第一张卡要亮着');
  const [ap1] = await h.post('/flow/code/session', { action: 'approve', id: sb.id, aid: first.pendingApproval.aid, decision: 'allow' });
  assert.equal(ap1, 200);
  const second = await waitUntil(async () => {
    const d = await get();
    return d.pendingApproval && d.pendingApproval.aid !== first.pendingApproval.aid ? d : null;
  });
  assert.equal(second.activity.state, 'waiting_approval');
  const [ap2] = await h.post('/flow/code/session', { action: 'approve', id: sb.id, aid: second.pendingApproval.aid, decision: 'allow' });
  assert.equal(ap2, 200);
  const done = await waitUntil(async () => { const d = await get(); return !d.running ? d : null; });
  assert.equal(done.pendingApproval, null);
  assert.match(done.msgs.at(-1).text, /par:allow,allow/);
});

test('三家批准挂起绝不超时放行、本会话都允许与模型选择题问答', async (t) => {
  const h = setupHarness(t);

  // 1. Claude MCP 权限桥批准 + 本会话都允许
  const [sc, sb] = await h.post('/flow/code/session', { action: 'send', executor: 'claude', cwd: h.proj, permMode: 'ask', text: '[NEED_APPROVE] 跑命令' });
  assert.equal(sc, 200);
  const waiting = await waitUntil(async () => {
    const [, d] = await h.get('/flow/code/session', { id: sb.id });
    return d.pendingApproval ? d : null;
  });
  assert.equal(waiting.activity.state, 'waiting_approval');
  assert.equal(h.cs.pendingApprovals().length, 1);
  // 没人点批准等待 180ms 仍停在等你批准，绝不超时放行
  await delay(180); // guard:ok 验证无人点击批准时不会自动超时放行，无后续事件可等
  const [, stillWaiting] = await h.get('/flow/code/session', { id: sb.id });
  assert.ok(stillWaiting.pendingApproval && stillWaiting.running);

  // 点「本会话都允许」：第一次批准，第二次同类 Bash 自动放行不再弹
  const [apCode] = await h.post('/flow/code/session', { action: 'approve', id: sb.id, aid: waiting.pendingApproval.aid, decision: 'allow_session' });
  assert.equal(apCode, 200);
  const finished = await waitUntil(async () => {
    const [, d] = await h.get('/flow/code/session', { id: sb.id });
    return !d.running ? d : null;
  });
  assert.match(finished.msgs.at(-1).text, /perm:allow,allow/);

  // 2. Claude 模型提问选择题
  const [qc, qb] = await h.post('/flow/code/session', { action: 'send', id: sb.id, text: '[ASK_QUESTION]' });
  assert.equal(qc, 200);
  const qWait = await waitUntil(async () => {
    const [, d] = await h.get('/flow/code/session', { id: sb.id });
    return d.pendingQuestion ? d : null;
  });
  assert.equal(qWait.pendingQuestion.questions[0].question, '选择数据库？');
  const [ansCode] = await h.post('/flow/code/session', {
    action: 'answer', id: sb.id, qid: qWait.pendingQuestion.qid, answers: { '选择数据库？': 'SQLite' },
  });
  assert.equal(ansCode, 200);
  const qDone = await waitUntil(async () => {
    const [, d] = await h.get('/flow/code/session', { id: sb.id });
    return !d.running ? d : null;
  });
  assert.equal(qDone.turns.at(-1).qa[0].items[0].answer, 'SQLite');
  assert.match(qDone.msgs.at(-1).text, /SQLite/);

  // 3. 反重力 ACP 批准
  const [, ab] = await h.post('/flow/code/session', { action: 'send', executor: 'agy', cwd: h.proj, permMode: 'ask', text: '[ACP_APPROVE]' });
  const aWait = await waitUntil(async () => {
    const [, d] = await h.get('/flow/code/session', { id: ab.id });
    return d.pendingApproval ? d : null;
  });
  await h.post('/flow/code/session', { action: 'approve', id: ab.id, aid: aWait.pendingApproval.aid, decision: 'allow' });
  const aDone = await waitUntil(async () => {
    const [, d] = await h.get('/flow/code/session', { id: ab.id });
    return !d.running ? d : null;
  });
  assert.match(aDone.msgs.at(-1).text, /acp-perm:allow/);

  // 4. Codex app-server 批准
  const [, xb] = await h.post('/flow/code/session', { action: 'send', executor: 'codex', cwd: h.proj, permMode: 'ask', text: '[CODEX_APPROVE]' });
  const xWait = await waitUntil(async () => {
    const [, d] = await h.get('/flow/code/session', { id: xb.id });
    return d.pendingApproval ? d : null;
  });
  await h.post('/flow/code/session', { action: 'approve', id: xb.id, aid: xWait.pendingApproval.aid, decision: 'reject' });
  const xDone = await waitUntil(async () => {
    const [, d] = await h.get('/flow/code/session', { id: xb.id });
    return !d.running ? d : null;
  });
  assert.match(xDone.msgs.at(-1).text, /codex-perm:decline/);
});

test('计划档不改文件、改计划、按计划执行切档续接与放弃', async (t) => {
  const h = setupHarness(t);
  const [c1, b1] = await h.post('/flow/code/session', { action: 'send', executor: 'claude', cwd: h.proj, permMode: 'plan', text: '[PLAN_TRY_WRITE] 出计划' });
  assert.equal(c1, 200);
  const d1 = await waitUntil(async () => {
    const [, d] = await h.get('/flow/code/session', { id: b1.id });
    return !d.running ? d : null;
  });
  assert.equal(fs.existsSync(path.join(h.proj, 'should-not-exist.txt')), false);
  assert.equal(d1.pendingPlan.status, 'ready');
  assert.match(d1.pendingPlan.text, /写阻断=deny/);

  // 改计划仍停在 plan 档
  const [rc] = await h.post('/flow/code/session', { action: 'plan-revise', id: b1.id, text: '把步骤再细化' });
  assert.equal(rc, 200);
  const d2 = await waitUntil(async () => {
    const [, d] = await h.get('/flow/code/session', { id: b1.id });
    return !d.running && d.turns.length === 2 ? d : null;
  });
  assert.equal(d2.permMode, 'plan');
  assert.equal(d2.pendingPlan.status, 'ready');

  // 按计划执行：切换到 auto-edit 并用同 sid 续接
  const [ec] = await h.post('/flow/code/session', { action: 'plan-execute', id: b1.id, permMode: 'auto-edit' });
  assert.equal(ec, 200);
  const d3 = await waitUntil(async () => {
    const [, d] = await h.get('/flow/code/session', { id: b1.id });
    return !d.running && d.turns.length === 3 ? d : null;
  });
  assert.equal(d3.permMode, 'auto-edit');
  assert.match(d3.msgs.at(-1).text, /acceptEdits,claude-sid-001/);

  // 放弃计划
  const [, b2] = await h.post('/flow/code/session', { action: 'send', executor: 'claude', cwd: h.proj, permMode: 'plan', text: '[PLAN_TRY_WRITE]' });
  await waitUntil(async () => !(await h.get('/flow/code/session', { id: b2.id }))[1].running);
  const [dc, db] = await h.post('/flow/code/session', { action: 'plan-discard', id: b2.id });
  assert.equal(dc, 200);
  assert.equal(db.hasPendingPlan, false);
});

test('环境列表、选节点报 501、排队与撤回、改名置顶与写前重读合并', async (t) => {
  const h = setupHarness(t);
  const [ec, envs] = await h.get('/flow/code/envs');
  assert.equal(ec, 200);
  assert.equal(envs.list[0].id, 'local');
  assert.equal(envs.list[1].id, 'node:worker1');
  assert.equal(envs.list[1].online, true);
  assert.equal(envs.list[1].supported, false);

  // 选节点报 501 下一版支持
  const [nc, nr] = await h.post('/flow/code/session', { action: 'create', executor: 'claude', cwd: h.proj, env: 'node:worker1' });
  assert.equal(nc, 501);
  assert.match(nr.error, /下一版|CM-B/);

  // 两个窗口并发发消息：第二条排队、第三条排队并撤回；期间并发改名不被轮次结束覆盖
  const [, b1] = await h.post('/flow/code/session', { action: 'send', executor: 'claude', cwd: h.proj, text: '[SLOW] 第一条' });
  const [qc2, qb2] = await h.post('/flow/code/session', { action: 'send', id: b1.id, text: '第二条排队' });
  assert.equal(qc2, 200);
  assert.equal(qb2.queued, true);
  const [qc3, qb3] = await h.post('/flow/code/session', { action: 'send', id: b1.id, text: '第三条将被撤回' });
  assert.equal(qc3, 200);
  await h.post('/flow/code/session', { action: 'unqueue', id: b1.id, qid: qb3.qid });
  await h.post('/flow/code/session', { action: 'rename', id: b1.id, title: '并发改的新名字' });
  await h.post('/flow/code/session', { action: 'pin', id: b1.id, pinned: true });

  const final = await waitUntil(async () => {
    const [, d] = await h.get('/flow/code/session', { id: b1.id });
    return !d.running && d.turns.length === 2 ? d : null;
  });
  assert.equal(final.title, '并发改的新名字');
  assert.equal(final.pinned, true);
  assert.equal(final.turns.length, 2);
  assert.ok(!final.msgs.some((m) => m.text.includes('第三条将被撤回')));
});

test('会话详情读盘与轮次收尾重叠时，旧内容不能恢复运行中状态或覆盖补录的上下文', async (t) => {
  const h = setupHarness(t, {
    getNodes: () => [{ name: 'worker1', online: true, codeSession: true, projects: [{ id: 'p1', path: '/srv/p1' }] }],
  });
  const [code, sent] = await h.post('/flow/code/session', { action: 'send', env: 'node:worker1', project: 'p1', text: '第一轮' });
  assert.equal(code, 200, sent.error);
  const { id } = sent;

  // 只拦这次 GET 的读取：先读到旧内容，等节点回报写完新文件、释放锁后再返回。
  async function readAcross(update) {
    const readFile = fs.promises.readFile;
    t.mock.method(fs.promises, 'readFile', async (...args) => {
      const old = await readFile(...args);
      await update();
      return old;
    }, { times: 1 });
    const [rc, detail] = await h.get('/flow/code/session', { id });
    assert.equal(rc, 200, detail.error);
    return detail;
  }
  const turn = { sessionId: id, turnN: 1, seq: 1, sid: 'claude-sid-001' };
  const detail = await readAcross(() => h.cs.nodeBridge.onResult('worker1', { ...turn, status: 'completed' }));
  assert.equal(detail.running, false);
  assert.equal(detail.turns[0].status, 'completed');

  // 读前读后都是空闲，补录的写入完整地发生在这次读取期间。
  const updated = await readAcross(() => h.cs.nodeBridge.onContext('worker1', { ...turn, patch: { ctx: 1234 } }));
  assert.equal(updated.context.used, 1234);
  const [sc, next] = await h.post('/flow/code/session', { action: 'send', id, text: '第二轮' });
  assert.equal(sc, 200, next.error);
  assert.equal(next.turnsCount, 2, '下一条消息应直接开新轮次，不能留在无人出队的队列里');
});

test('服务重启标被打断保留 sid 续接、坏会话文件报 503 且绝不覆盖', async (t) => {
  const h = setupHarness(t);
  const [, created] = await h.post('/flow/code/session', { action: 'create', executor: 'claude', cwd: h.proj });
  const file = path.join(h.conf, 'flow', 'code-sessions', created.id + '.json');

  // 模拟跑了一半重启：磁盘上 running=true 且有 sid
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  raw.running = true;
  raw.sid = 'sid-before-crash';
  raw.turns = [{ n: 1, userMsgN: 1, status: 'running', permMode: 'ask', startedAt: Date.now(), steps: [], qa: [], changedFiles: [] }];
  raw.msgs = [{ n: 1, role: 'user', text: '崩溃前的消息', t: Date.now() }];
  raw.n = 1;
  fs.writeFileSync(file, JSON.stringify(raw));

  // 同时放一个坏会话文件
  const badId = 'cs00000000-0000-4000-8000-000000000bad';
  const badFile = path.join(h.conf, 'flow', 'code-sessions', badId + '.json');
  const badBytes = '{broken json!!!';
  fs.writeFileSync(badFile, badBytes);

  // 重启加载
  const cs2 = createCodeSession({
    HOME: h.home, CONF_DIR: h.conf,
    local: { env: {}, dirs: () => [h.proj] },
    bins: { claude: h.claudeBin, agy: h.agyBin, codex: h.codexBin },
  });
  t.after(() => cs2.close());

  const [rc, rd] = await cs2.handle('/flow/code/session', 'GET', new URLSearchParams({ id: created.id }), async () => ({}), 'console');
  assert.equal(rc, 200);
  assert.equal(rd.running, false);
  assert.equal(rd.status, 'interrupted');
  assert.equal(rd.sid, 'sid-before-crash');
  assert.ok(rd.msgs.some((m) => m.interrupted));

  // 下一条消息用原 sid 续接，且不重放上一条
  const [sc] = await cs2.handle('/flow/code/session', 'POST', new URLSearchParams(), async () => ({ action: 'send', id: created.id, text: '重启后接着说' }), 'console');
  assert.equal(sc, 200);
  const resumed = await waitUntil(async () => {
    const [, d] = await cs2.handle('/flow/code/session', 'GET', new URLSearchParams({ id: created.id }), async () => ({}), 'console');
    return !d.running && d.turns.length === 2 ? d : null;
  });
  assert.match(resumed.msgs.at(-1).text, /sid-before-crash.*重启后接着说/);

  // 坏文件读和写都报 503 且绝不覆盖坏文件
  const [bc1] = await cs2.handle('/flow/code/session', 'GET', new URLSearchParams({ id: badId }), async () => ({}), 'console');
  assert.equal(bc1, 503);
  const [bc2] = await cs2.handle('/flow/code/session', 'POST', new URLSearchParams(), async () => ({ action: 'rename', id: badId, title: 'x' }), 'console');
  assert.equal(bc2, 503);
  assert.equal(fs.readFileSync(badFile, 'utf8'), badBytes);
});

test('目录越界拒绝、目录消失保护、侧边对话只读、鉴权与 Windows 终端互切', async (t) => {
  const h = setupHarness(t);

  // 越界目录拒绝
  const [oc, or] = await h.post('/flow/code/session', { action: 'create', executor: 'claude', cwd: h.outside });
  assert.equal(oc, 403);
  assert.match(or.error, /^这个文件夹还没开放给回环：.+\n在「设置 → 这台电脑」把它添加成项目/);

  // 鉴权：非 console 来源全部 403；node/mcp/feishu 连 GET 也 403
  for (const src of ['client', 'mcp', 'node', 'feishu', undefined]) {
    const [pc] = await h.cs.handle('/flow/code/session', 'POST', new URLSearchParams(), async () => ({ action: 'create', executor: 'claude', cwd: h.proj }), src);
    assert.equal(pc, 403, 'POST should reject ' + src);
  }
  for (const src of ['mcp', 'node', 'feishu']) {
    const [gc] = await h.get('/flow/code/sessions', {}, src);
    assert.equal(gc, 403, 'GET should reject ' + src);
  }

  // 侧边对话只读，不写进主会话
  const [, s1] = await h.post('/flow/code/session', { action: 'send', executor: 'claude', cwd: h.proj, text: '主会话问题' });
  await waitUntil(async () => !(await h.get('/flow/code/session', { id: s1.id }))[1].running);
  const [, beforeSide] = await h.get('/flow/code/session', { id: s1.id });
  const [sideCode, sideRes] = await h.post('/flow/code/side-chat', { id: s1.id, q: '旁边问一句' });
  assert.equal(sideCode, 200);
  assert.match(sideRes.answer, /side:旁边问一句\|ctx:yes/);
  const [, afterSide] = await h.get('/flow/code/session', { id: s1.id });
  assert.equal(afterSide.msgs.length, beforeSide.msgs.length);

  // 目录被删后标目录不在了，只能看历史
  const tmpSub = path.join(h.proj, 'vanish');
  fs.mkdirSync(tmpSub);
  const [, sVanish] = await h.post('/flow/code/session', { action: 'create', executor: 'claude', cwd: tmpSub });
  fs.rmSync(tmpSub, { recursive: true, force: true });
  const [vc, vd] = await h.get('/flow/code/session', { id: sVanish.id });
  assert.equal(vc, 200);
  assert.equal(vd.dirMissing, true);
  const [vs] = await h.post('/flow/code/session', { action: 'send', id: sVanish.id, text: '还能发吗' });
  assert.equal(vs, 409);

  // Windows Claude 终端互切
  const termRuns = [];
  const winH = setupHarness(t, {
    platformName: 'win32',
    bins: { claude: path.join(h.root, 'claude.exe') },
    spawn(cmd, args, opts) {
      const p = new EventEmitter();
      p.stdout = new EventEmitter(); p.stderr = new EventEmitter(); p.pid = 4321; p.kill = () => {};
      termRuns.push({ cmd, args, opts, p });
      return p;
    },
  });
  fs.writeFileSync(path.join(h.root, 'claude.exe'), 'fake');
  const [, ws] = await winH.post('/flow/code/session', { action: 'create', executor: 'claude', cwd: winH.proj });
  const wsFile = path.join(winH.conf, 'flow', 'code-sessions', ws.id + '.json');
  const wsDisk = JSON.parse(fs.readFileSync(wsFile, 'utf8'));
  wsDisk.sid = 'win-sid-123';
  fs.writeFileSync(wsFile, JSON.stringify(wsDisk));
  const [tc, tb] = await winH.post('/flow/code/session', { action: 'terminal', id: ws.id });
  assert.equal(tc, 200, tb.error);
  assert.equal(tb.terminalOpen, true);
  assert.equal(path.basename(termRuns[0].cmd), 'conhost.exe');
  assert.deepEqual(termRuns[0].args.slice(1, 3), ['--resume', 'win-sid-123']);
  // 终端开着不能发网页消息
  const [busy] = await winH.post('/flow/code/session', { action: 'send', id: ws.id, text: '冲突' });
  assert.equal(busy, 409);
  termRuns[0].p.emit('exit', 0);
  await waitUntil(async () => !(await winH.get('/flow/code/session', { id: ws.id }))[1].terminalOpen);
});

test('code-perm-mcp 与 code-codex 协议模块单测', async () => {
  // 直接测 code-perm-mcp 的 JSON-RPC initialize / tools/list / tools/call
  const inp = new PassThrough();
  const out = new PassThrough();
  const lines = [];
  out.on('data', (d) => lines.push(...d.toString('utf8').split('\n').filter(Boolean).map(JSON.parse)));
  const srv = permMcp.runServer({
    input: inp,
    output: out,
    callbackUrl: 'http://127.0.0.1:1/code-perm',
    token: 'tok',
    sessionId: 'cs12345678',
    requester: async (_url, _tok, body) => ({ behavior: 'allow', updatedInput: { ...body.input, ok: true } }),
  });
  inp.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
  inp.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
  inp.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'approve', arguments: { tool_name: 'Bash', input: { command: 'ls' } } } }) + '\n');
  await waitFor(() => lines.length >= 3, { timeout: 5000, step: 10, message: '等待 code-perm-mcp 返回 3 条响应超时' });
  srv.close();
  assert.equal(lines.length, 3);
  assert.equal(lines[1].result.tools[0].name, 'approve');
  assert.equal(JSON.parse(lines[2].result.content[0].text).behavior, 'allow');
  assert.ok(codexClient.APPROVAL_METHODS.has('item/commandExecution/requestApproval'));
});

test('并发双发只起一个进程、启动间隙禁删会话、排队不改进行中权限档', async (t) => {
  let spawnCount = 0;
  let finishCount = 0;
  let selectCalls = 0;
  const selectEntered = deferred();
  const selectGate = deferred();
  const accounts = {
    async select() {
      // 用门闩卡住第一轮异步选账号窗口，确保第二条与删除请求确定落在这段间隙里
      selectCalls++;
      if (selectCalls === 1) {
        selectEntered.resolve();
        await selectGate.promise;
      }
      return { slot: 'default' };
    },
    async finish() { finishCount++; },
  };
  const h = setupHarness(t, {
    accounts,
    spawn(cmd, args, opts) {
      if (args.includes('--permission-prompt-tool')) spawnCount++;
      return cp.spawn(cmd, args, opts);
    },
  });
  const [, created] = await h.post('/flow/code/session', { action: 'create', executor: 'claude', cwd: h.proj, permMode: 'ask' });

  // 第一条先拿到锁（正卡在 await 选账号）；这时另一个窗口发消息 + 尝试删除会话
  // 先等第一条进到选账号门闩再发后两条，再放行第一条，彻底避免负载下的时序漂移
  const p1 = h.post('/flow/code/session', { action: 'send', id: created.id, text: '[SLOW_WRITE_APPROVE] 第一条' });
  await selectEntered.promise;
  await waitUntil(async () => (await h.get('/flow/code/session', { id: created.id }))[1].running);
  assert.equal(spawnCount, 0, '这时还在选账号，没起进程');
  const p2 = h.post('/flow/code/session', { action: 'send', id: created.id, text: '第二条切 auto-edit', permMode: 'auto-edit' });
  const pDel = h.post('/flow/code/session', { action: 'delete', id: created.id });
  const [[c2, b2], [cDel]] = await Promise.all([p2, pDel]);
  selectGate.resolve();
  const [c1, b1] = await p1;
  assert.equal(c1, 200, b1.error);
  assert.equal(c2, 200, b2.error);
  assert.equal(b2.queued, true, '第二条必须排队而非并发起第二个进程');
  assert.equal(cDel, 409, '启动间隙删除会话应被拒绝');

  // 进行中那一轮仍处于 ask 档（未被队列里的 auto-edit 篡改），Write 必须出批准卡
  const waiting = await waitUntil(async () => {
    const [, d] = await h.get('/flow/code/session', { id: created.id });
    return d.pendingApproval ? d : null;
  });
  assert.equal(waiting.turns[0].permMode, 'ask');
  await h.post('/flow/code/session', { action: 'approve', id: created.id, aid: waiting.pendingApproval.aid, decision: 'allow' });

  // 第一轮结束后第二条自动出队，并按队列里的 auto-edit (acceptEdits) 生效
  const done = await waitUntil(async () => {
    const [, d] = await h.get('/flow/code/session', { id: created.id });
    return !d.running && d.turns.length === 2 ? d : null;
  });
  assert.equal(spawnCount, 2, '两轮串行各起一个进程');
  assert.equal(finishCount, 2);
  assert.equal(done.turns[1].permMode, 'auto-edit');
  assert.match(done.msgs.at(-1).text, /acceptEdits/);
});

test('Codex 进程崩溃退出与停止均能正常结束本轮、释放账号并出队，且计划档参数符合 v2 协议', async (t) => {
  let finished = 0;
  const accounts = {
    async select() { return { slot: 'default' }; },
    async finish() { finished++; },
  };
  const h = setupHarness(t, { accounts });

  // 1. Codex 进程崩溃退出：turnDone 被 reject，finally 释放账号并自动发排队消息
  const [c1, b1] = await h.post('/flow/code/session', { action: 'send', executor: 'codex', cwd: h.proj, text: '[CODEX_CRASH]' });
  assert.equal(c1, 200, b1.error);
  await h.post('/flow/code/session', { action: 'send', id: b1.id, text: '崩溃后的排队消息' });
  const afterCrash = await waitUntil(async () => {
    const [, d] = await h.get('/flow/code/session', { id: b1.id });
    return !d.running && d.turns.length === 2 ? d : null;
  });
  assert.equal(afterCrash.turns[0].status, 'failed');
  assert.equal(afterCrash.turns[1].status, 'completed');
  assert.equal(finished, 2);
  assert.match(afterCrash.msgs.at(-1).text, /workspaceWrite/);

  // 2. Codex 计划档：approvalPolicy 为 untrusted（不是非法值 read-only），sandboxPolicy.type 为 readOnly
  const [cPlan, bPlan] = await h.post('/flow/code/session', { action: 'send', executor: 'codex', cwd: h.proj, permMode: 'plan', text: '出个计划' });
  assert.equal(cPlan, 200, bPlan.error);
  const dPlan = await waitUntil(async () => {
    const [, d] = await h.get('/flow/code/session', { id: bPlan.id });
    return !d.running ? d : null;
  });
  assert.match(dPlan.msgs.at(-1).text, /codex\(untrusted,readOnly,/);

  // 3. Codex 挂住时调用 stop 也能靠 close -> onExit 结束
  const [, bHang] = await h.post('/flow/code/session', { action: 'send', executor: 'codex', cwd: h.proj, text: '[CODEX_HANG]' });
  await waitFor(() => {
    const s = h.cs._t.sessions.get(bHang.id);
    return s?.running && s?.runPid && s?.sid;
  }, { timeout: 5000, step: 10, message: '等待 Codex 挂起轮次启动超时' });
  await h.post('/flow/code/session', { action: 'stop', id: bHang.id });
  const stopped = await waitUntil(async () => {
    const [, d] = await h.get('/flow/code/session', { id: bHang.id });
    return !d.running ? d : null;
  });
  assert.equal(stopped.turns[0].status, 'stopped');
});

test('轮末不等账号结算：结束测量卡住时会话已结束，排队的下一条照常出队，结算报错只记日志', async (t) => {
  const pending = [];
  const accounts = {
    async select() { return { slot: 'default' }; },
    finish(job, ok) {
      return new Promise((resolve, reject) => { pending.push({ job, ok, resolve, reject }); });
    },
  };
  const warn = t.mock.method(console, 'warn', () => {});
  const h = setupHarness(t, { accounts });
  const [c1, b1] = await h.post('/flow/code/session', { action: 'send', executor: 'codex', cwd: h.proj, text: '第一条' });
  assert.equal(c1, 200, b1.error);
  await h.post('/flow/code/session', { action: 'send', id: b1.id, text: '排队的第二条' });
  const done = await waitUntil(async () => {
    const [, d] = await h.get('/flow/code/session', { id: b1.id });
    return !d.running && d.turns.length === 2 ? d : null;
  });
  assert.deepEqual(done.turns.map(x => x.status), ['completed', 'completed']);
  assert.equal(pending.length, 2, '两轮都调了结算');
  assert.equal(pending[0].ok, true);
  // 两次结算都还没回来，会话却已经结束、第二条也跑完了
  pending[0].reject(new Error('模拟额度查询失败'));
  pending[1].resolve(null);
  await waitUntil(() => warn.mock.calls.some(c => /账号用量结算失败/.test(String(c.arguments[0]))), 5000);
  const [, after] = await h.get('/flow/code/session', { id: b1.id });
  assert.equal(after.running, false);
});

test('写盘异常不打崩服务：中途坏文件标失败停进程且不覆盖坏文件', async (t) => {
  const h = setupHarness(t);
  const gate = path.join(h.root, 'mid-corrupt-gate');
  const prevGate = process.env.FAKE_CLAUDE_CORRUPT_GATE;
  process.env.FAKE_CLAUDE_CORRUPT_GATE = gate;
  t.after(() => {
    if (prevGate === undefined) delete process.env.FAKE_CLAUDE_CORRUPT_GATE;
    else process.env.FAKE_CLAUDE_CORRUPT_GATE = prevGate;
  });
  const [, b1] = await h.post('/flow/code/session', { action: 'send', executor: 'claude', cwd: h.proj, text: '[MID_CORRUPT]' });
  const file = path.join(h.conf, 'flow', 'code-sessions', b1.id + '.json');
  await waitFor(() => {
    try { return Boolean(JSON.parse(fs.readFileSync(file, 'utf8')).init); } catch { return false; }
  }, { timeout: 5000, step: 10, message: '等待首轮初始化写盘完成超时' });
  // 轮次跑到一半外部写坏会话文件，再放行假 CLI 输出触发中途写盘
  const broken = '{corrupted mid-turn!!!';
  fs.writeFileSync(file, broken);
  fs.writeFileSync(gate, '');

  await waitUntil(async () => !h.cs._t.sessions.get(b1.id)?.running);
  assert.equal(h.cs._t.sessions.get(b1.id).status, 'failed');
  // 坏文件绝不被覆盖，再次 GET 仍报 503
  assert.equal(fs.readFileSync(file, 'utf8'), broken);
  const [gc] = await h.get('/flow/code/session', { id: b1.id });
  assert.equal(gc, 503);
});

test('Windows .cmd 包装脚本拒绝与 caps 不可用原因；消息走 stdin 不当选项且令牌不在 argv', async (t) => {
  // 1. Windows 上 claude.cmd / agy.cmd 报不可用与原因，不走 cmd.exe
  const root = mkTemp(t);
  const fakeCmdClaude = path.join(root, 'claude.cmd');
  const fakeCmdAgy = path.join(root, 'agy.cmd');
  fs.writeFileSync(fakeCmdClaude, '@echo off\r\n');
  fs.writeFileSync(fakeCmdAgy, '@echo off\r\n');
  const winH = setupHarness(t, {
    platformName: 'win32',
    bins: { claude: fakeCmdClaude, agy: fakeCmdAgy },
  });
  const [cc, caps] = await winH.get('/flow/code/caps');
  assert.equal(cc, 200);
  const cCap = caps.executors.find((e) => e.id === 'claude');
  const aCap = caps.executors.find((e) => e.id === 'agy');
  assert.equal(cCap.available, false);
  assert.match(cCap.unavailableReason, /\.cmd/);
  assert.equal(aCap.available, false);
  assert.match(aCap.unavailableReason, /\.cmd/);
  const [sc, sr] = await winH.post('/flow/code/session', { action: 'send', executor: 'claude', cwd: winH.proj, text: 'hi' });
  assert.equal(sc, 400);
  assert.match(sr.error, /\.cmd/);

  // 2. 以 - 开头的消息（如 --dangerously-skip-permissions）走 stdin 不进命令行，且 permSecret 不在 --mcp-config argv 里
  const h = setupHarness(t);
  const logFile = path.join(h.root, 'stdin-check.log');
  const prevLog = process.env.FAKE_CLAUDE_LOG;
  process.env.FAKE_CLAUDE_LOG = logFile;
  t.after(() => { if (prevLog === undefined) delete process.env.FAKE_CLAUDE_LOG; else process.env.FAKE_CLAUDE_LOG = prevLog; });

  const trickyText = '--dangerously-skip-permissions 请帮我看看 README';
  const [okCode, b] = await h.post('/flow/code/session', { action: 'send', executor: 'claude', cwd: h.proj, permMode: 'ask', text: trickyText });
  assert.equal(okCode, 200, b.error);
  const d = await waitUntil(async () => {
    const [, detail] = await h.get('/flow/code/session', { id: b.id });
    return !detail.running ? detail : null;
  });
  const logged = JSON.parse(fs.readFileSync(logFile, 'utf8').trim());
  assert.equal(logged.prompt, trickyText);
  assert.equal(logged.permToken, '', '执行器主进程 env 不应携带 VPSC_CODE_PERM_TOKEN');
  const mcpSrvEnv = JSON.parse(logged.mcpCfgRaw).mcpServers.vpsc_perm.env;
  assert.ok(mcpSrvEnv && /^[0-9a-f]{48}$/.test(mcpSrvEnv.VPSC_CODE_PERM_TOKEN), '每轮随机令牌应只放进 vpsc_perm 的 env');
  const permToken = mcpSrvEnv.VPSC_CODE_PERM_TOKEN;
  assert.ok(!logged.args.includes('--dangerously-skip-permissions'), '用户文本绝不能进入命令行参数');
  assert.ok(!logged.args.some((a) => a.includes('VPSC_CODE_PERM_TOKEN')), '批准桥令牌变量名绝不能出现在命令行参数里');
  assert.ok(!logged.args.some((a) => a.includes(permToken)), '批准桥令牌值绝不能出现在命令行参数里');
  assert.ok(!logged.mcpCfgArg.includes(permToken), '批准桥令牌值绝不能出现在 --mcp-config 参数里');
  assert.equal(fs.existsSync(logged.mcpCfgArg), false, '本轮结束后批准桥配置临时文件应已删除');
  assert.equal(logged.permMode, 'default');
  assert.match(d.msgs.at(-1).text, /--dangerously-skip-permissions 请帮我看看 README/);
});

test('自动改文件档安全边界：无路径一律出批准卡、支持 notebook_path、Codex 查全量 changes 与 grantRoot', async (t) => {
  const h = setupHarness(t);

  // 1. Claude auto-edit：无路径 Edit 必须出批准卡
  const [, c1] = await h.post('/flow/code/session', { action: 'send', executor: 'claude', cwd: h.proj, permMode: 'auto-edit', text: '[AUTO_EDIT_NO_PATH]' });
  const w1 = await waitUntil(async () => (await h.get('/flow/code/session', { id: c1.id }))[1].pendingApproval);
  assert.equal(w1.tool, 'Edit');
  await h.post('/flow/code/session', { action: 'approve', id: c1.id, aid: w1.aid, decision: 'reject' });
  const d1 = await waitUntil(async () => {
    const [, d] = await h.get('/flow/code/session', { id: c1.id });
    return !d.running ? d : null;
  });
  assert.match(d1.msgs.at(-1).text, /nopath:deny/);

  // 2. Claude auto-edit：NotebookEdit 带工作区内 notebook_path 自动放行
  const [, c2] = await h.post('/flow/code/session', { action: 'send', executor: 'claude', cwd: h.proj, permMode: 'auto-edit', text: '[AUTO_EDIT_NOTEBOOK]' });
  const d2 = await waitUntil(async () => {
    const [, d] = await h.get('/flow/code/session', { id: c2.id });
    return !d.running ? d : null;
  });
  assert.match(d2.msgs.at(-1).text, /notebook:allow/);

  // 3. ACP auto-edit：无路径 edit 必须出批准卡
  const [, a1] = await h.post('/flow/code/session', { action: 'send', executor: 'agy', cwd: h.proj, permMode: 'auto-edit', text: '[ACP_EDIT_NO_PATH]' });
  const wa = await waitUntil(async () => (await h.get('/flow/code/session', { id: a1.id }))[1].pendingApproval);
  assert.equal(wa.kind, 'edit');
  await h.post('/flow/code/session', { action: 'approve', id: a1.id, aid: wa.aid, decision: 'reject' });
  await waitUntil(async () => !(await h.get('/flow/code/session', { id: a1.id }))[1].running);

  // 4. Codex auto-edit：changes 含工作区外第 2 个路径必须出批准卡
  const [, x1] = await h.post('/flow/code/session', { action: 'send', executor: 'codex', cwd: h.proj, permMode: 'auto-edit', text: '[CODEX_MULTI_OUTSIDE]' });
  const wx1 = await waitUntil(async () => (await h.get('/flow/code/session', { id: x1.id }))[1].pendingApproval);
  await h.post('/flow/code/session', { action: 'approve', id: x1.id, aid: wx1.aid, decision: 'reject' });
  await waitUntil(async () => !(await h.get('/flow/code/session', { id: x1.id }))[1].running);

  // 5. Codex auto-edit：带 grantRoot 一律出批准卡
  const [, x2] = await h.post('/flow/code/session', { action: 'send', executor: 'codex', cwd: h.proj, permMode: 'auto-edit', text: '[CODEX_GRANT_ROOT]' });
  const wx2 = await waitUntil(async () => (await h.get('/flow/code/session', { id: x2.id }))[1].pendingApproval);
  await h.post('/flow/code/session', { action: 'approve', id: x2.id, aid: wx2.aid, decision: 'reject' });
  await waitUntil(async () => !(await h.get('/flow/code/session', { id: x2.id }))[1].running);

  // 6. Codex auto-edit：无路径 fileChange 一律出批准卡
  const [, x3] = await h.post('/flow/code/session', { action: 'send', executor: 'codex', cwd: h.proj, permMode: 'auto-edit', text: '[CODEX_NO_PATH]' });
  const wx3 = await waitUntil(async () => (await h.get('/flow/code/session', { id: x3.id }))[1].pendingApproval);
  await h.post('/flow/code/session', { action: 'approve', id: x3.id, aid: wx3.aid, decision: 'reject' });
  await waitUntil(async () => !(await h.get('/flow/code/session', { id: x3.id }))[1].running);
});

test('重启清理残留子进程 PID、回退上下文不重复发用户消息、ACP setMode 失败报错、消息轮次步骤上限与非 git 真实改动清单', async (t) => {
  const h = setupHarness(t);

  // 1. 重启 bootLoad 仅当 runStart 与落盘启动标识一致才杀树；未带 runStart 或不匹配绝不误杀
  const [, sPid] = await h.post('/flow/code/session', { action: 'create', executor: 'claude', cwd: h.proj });
  const pidFile = path.join(h.conf, 'flow', 'code-sessions', sPid.id + '.json');
  const raw = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
  raw.running = true;
  raw.runPid = 987654;
  raw.runStart = 'boot-abc:4200';
  fs.writeFileSync(pidFile, JSON.stringify(raw));
  const killedPids = [];
  const csRestart = createCodeSession({
    HOME: h.home, CONF_DIR: h.conf,
    local: { env: {}, dirs: () => [h.proj] },
    bins: { claude: h.claudeBin, agy: h.agyBin, codex: h.codexBin },
    killTreeVerified(pid, startId) {
      if (startId === 'boot-abc:4200') { killedPids.push(pid); return true; }
      return false;
    },
  });
  t.after(() => csRestart.close());
  assert.deepEqual(killedPids, [987654]);
  const [, reloaded] = await csRestart.handle('/flow/code/session', 'GET', new URLSearchParams({ id: sPid.id }), async () => ({}), 'console');
  assert.equal(reloaded.status, 'interrupted');

  // 2. 回退后最新一条用户消息在 prompt 里只出现一次（不重复）
  const logFile = path.join(h.root, 'rewind-dup.log');
  const prevLog = process.env.FAKE_CLAUDE_LOG;
  process.env.FAKE_CLAUDE_LOG = logFile;
  t.after(() => { if (prevLog === undefined) delete process.env.FAKE_CLAUDE_LOG; else process.env.FAKE_CLAUDE_LOG = prevLog; });

  const [, sr] = await h.post('/flow/code/session', { action: 'send', executor: 'claude', cwd: h.proj, text: '第一轮原话' });
  await waitUntil(async () => !(await h.get('/flow/code/session', { id: sr.id }))[1].running);
  await h.post('/flow/code/session', { action: 'send', id: sr.id, text: '第二轮将被退回' });
  const d2 = await waitUntil(async () => {
    const [, d] = await h.get('/flow/code/session', { id: sr.id });
    return !d.running && d.turns.length === 2 ? d : null;
  });
  await h.post('/flow/code/revert', { action: 'rewind', id: sr.id, msgN: d2.turns[1].userMsgN });
  // 截掉的第 2 轮隐藏 ref 立即被清理
  const refsAfterRewind = cp.execFileSync('git', ['for-each-ref', `refs/vpsc/code/${sr.id}/`], { cwd: h.proj, encoding: 'utf8' });
  assert.ok(!refsAfterRewind.includes('/t2-start') && !refsAfterRewind.includes('/t2-end'));

  await h.post('/flow/code/session', { action: 'send', id: sr.id, text: '退回后的唯一新消息' });
  await waitUntil(async () => {
    const [, d] = await h.get('/flow/code/session', { id: sr.id });
    return !d.running && d.turns.length === 2 ? d : null;
  });
  const calls = fs.readFileSync(logFile, 'utf8').trim().split('\n').map(JSON.parse);
  const lastPrompt = calls.at(-1).prompt;
  const occurrences = lastPrompt.split('退回后的唯一新消息').length - 1;
  assert.equal(occurrences, 1, '回退后的新消息在 prompt 里只能出现一次');

  // 3. 换工作目录（add-dir 首轮前）会清理旧目录的 base ref
  const proj2 = path.join(h.root, 'proj2');
  fs.mkdirSync(proj2, { recursive: true });
  initGitRepo(proj2);
  const hSwitch = setupHarness(t, { local: { env: {}, dirs: () => [h.proj, proj2] } });
  const [, sw] = await hSwitch.post('/flow/code/session', { action: 'create', executor: 'claude', cwd: h.proj });
  assert.ok(cp.execFileSync('git', ['for-each-ref', `refs/vpsc/code/${sw.id}/`], { cwd: h.proj, encoding: 'utf8' }).includes('/base'));
  await hSwitch.post('/flow/code/session', { action: 'add-dir', id: sw.id, cwd: proj2 });
  assert.equal(cp.execFileSync('git', ['for-each-ref', `refs/vpsc/code/${sw.id}/`], { cwd: h.proj, encoding: 'utf8' }).trim(), '');
  assert.ok(cp.execFileSync('git', ['for-each-ref', `refs/vpsc/code/${sw.id}/`], { cwd: proj2, encoding: 'utf8' }).includes('/base'));

  // 4. ACP setMode 失败不静默吞掉，明确报错标 failed
  const prevFail = process.env.FAKE_AGY_FAIL_SET_MODE;
  process.env.FAKE_AGY_FAIL_SET_MODE = '1';
  t.after(() => { if (prevFail === undefined) delete process.env.FAKE_AGY_FAIL_SET_MODE; else process.env.FAKE_AGY_FAIL_SET_MODE = prevFail; });
  const [, agyFail] = await h.post('/flow/code/session', { action: 'send', executor: 'agy', cwd: h.proj, permMode: 'plan', text: '测试 setMode 失败' });
  const dAgyFail = await waitUntil(async () => {
    const [, d] = await h.get('/flow/code/session', { id: agyFail.id });
    return !d.running ? d : null;
  });
  assert.equal(dAgyFail.turns[0].status, 'failed');
  assert.ok(dAgyFail.msgs.some((m) => m.err && /切换权限模式/.test(m.text)));

  // 5. 单会话 msgs / turns 上限裁剪保留 sid，老轮次只留摘要
  const big = {
    id: 'cs12345678-1234-4123-8123-123456789012',
    sid: 'keep-this-sid',
    msgs: Array.from({ length: 1200 }, (_, i) => ({ n: i + 1, role: 'user', text: 'm' + i, t: i })),
    turns: Array.from({ length: 45 }, (_, i) => ({
      n: i + 1, status: 'completed', steps: [{ id: 's1', kind: 'read', tool: 'Read' }], qa: [{ qid: 'q1', items: [] }], changedFiles: [],
    })),
  };
  h.cs._t.compactSession(big);
  assert.equal(big.sid, 'keep-this-sid');
  assert.equal(big.msgs.length, 1000);
  assert.equal(big.turns[0].steps.length, 0, '超出最近 30 轮的老轮次应只留摘要');
  assert.ok(big.turns[0].summary && big.turns[0].summary.read === 1);
  assert.equal(big.turns.at(-1).steps.length, 1, '最近轮次保留完整步骤');

  // 6. 非 git 目录：由 code-session 真实执行生成 changedFiles（非手工构造），并拒绝撤销
  const nonGitDir = path.join(h.home, 'nongit-work');
  fs.mkdirSync(nonGitDir, { recursive: true });
  const [, ng] = await h.post('/flow/code/session', { action: 'send', executor: 'claude', cwd: nonGitDir, text: '[NON_GIT_WRITE]' });
  const ngDone = await waitUntil(async () => {
    const [, d] = await h.get('/flow/code/session', { id: ng.id });
    return !d.running ? d : null;
  });
  assert.equal(ngDone.isGit, false);
  assert.deepEqual(ngDone.turns[0].changedFiles.map((f) => f.path), ['nongit.txt']);
  const [vc, view] = await h.get('/flow/code/view', { id: ng.id, scope: 'session' });
  assert.equal(vc, 200);
  assert.equal(view.isGit, false);
  assert.deepEqual(view.fileList.map((f) => f.path), ['nongit.txt']);
  const [rc, rr] = await h.post('/flow/code/revert', { action: 'revert-turn', id: ng.id, turn: 1 });
  assert.equal(rc, 400);
  assert.match(rr.error, /不是 git 仓库/);
});

test('HTTP 路径单次解码读 100%.txt 与 a%20b、步骤上限计数准确、快照失败不静默降级、close 清理运行中子进程', async (t) => {
  const h = setupHarness(t);
  fs.writeFileSync(path.join(h.proj, '100%.txt'), 'full-score\n');
  fs.writeFileSync(path.join(h.proj, 'a%20b'), 'literal-percent\n');
  const [, s] = await h.post('/flow/code/session', { action: 'create', executor: 'claude', cwd: h.proj });

  // 1. 模拟 HTTP URLSearchParams（只解一次百分号编码）：100%.txt 与 a%20b 可读，%2e%2e%2f 越界拒绝
  const [c1, r1] = await h.cs.handle('/flow/code/file', 'GET', new URLSearchParams(`id=${s.id}&path=100%25.txt`), async () => ({}), 'console');
  assert.equal(c1, 200, r1.error);
  assert.equal(r1.text, 'full-score\n');
  const [c2, r2] = await h.cs.handle('/flow/code/file', 'GET', new URLSearchParams(`id=${s.id}&path=a%2520b`), async () => ({}), 'console');
  assert.equal(c2, 200, r2.error);
  assert.equal(r2.text, 'literal-percent\n');
  const [c3] = await h.cs.handle('/flow/code/file', 'GET', new URLSearchParams(`id=${s.id}&path=%2e%2e%2foutside`), async () => ({}), 'console');
  assert.equal(c3, 400);

  // 2. close() 会清理正在运行的子进程
  const killed = [];
  const hClose = setupHarness(t, { killTree(pid) { killed.push(pid); try { process.kill(pid, 'SIGKILL'); } catch { /* 已退出 */ } } });
  const [, running] = await hClose.post('/flow/code/session', { action: 'send', executor: 'claude', cwd: hClose.proj, text: '[SLOW]' });
  await waitFor(() => hClose.cs._t.sessions.get(running.id)?.runPid, { timeout: 5000, step: 10, message: '等待运行中子进程启动超时' });
  hClose.cs.close();
  assert.ok(killed.length >= 1, 'close() 应清理运行中的子进程');
  assert.ok(running.id);

  // 3. Git 仓库快照命令失败时报错，绝不静默降级成非 git（gitBin 走 { cmd, args } 形式，Windows / Linux 通用）
  const badGit = writeNodeExec(path.join(h.root, 'fake-git-fail.js'), `
'use strict';
const args = process.argv.slice(2);
if (args.includes('--show-toplevel')) {
  process.stdout.write(process.cwd() + '\\n');
  process.exit(0);
}
if (args.includes('--git-common-dir')) {
  process.stdout.write('.git\\n');
  process.exit(0);
}
process.stderr.write('simulated snapshot timeout');
process.exit(1);
`);
  const hFailGit = setupHarness(t, { gitBin: badGit });
  const [fc, fr] = await hFailGit.post('/flow/code/session', { action: 'create', executor: 'claude', cwd: hFailGit.proj });
  assert.equal(fc, 500);
  assert.match(fr.error, /快照失败/);
});

test('Windows 会话写盘 EPERM 异步退避重试、连续失败成功清零、超阈值标失败不崩溃且不阻塞主线程', async (t) => {
  // 0. 核对 code-session.js 不再用 Atomics.wait 在主线程同步睡
  const csSrc = fs.readFileSync(require.resolve('../code-session.js'), 'utf8');
  assert.equal(/Atomics\s*\.\s*wait\s*\(/.test(csSrc), false, 'code-session.js 绝不能在主线程调用 Atomics.wait');

  // 1. 单次写盘前 6 次 rename 抛 EPERM（超过 platform/win32 默认 5 次），底层走 platform.rename 解耦真实系统争用
  let fails1 = 6;
  const h1 = setupHarness(t, {
    writeBackoffMs: [1, 1, 1, 1, 1, 1, 1, 1, 5, 10],
    renameFile(src, dest) {
      if (fails1 > 0) {
        fails1--;
        throw Object.assign(new Error('EPERM busy'), { code: 'EPERM' });
      }
      platform.rename(src, dest);
    },
  });
  const [c1, b1] = await h1.post('/flow/code/session', { action: 'send', executor: 'claude', cwd: h1.proj, text: '测试 EPERM 退避' });
  assert.equal(c1, 200, b1.error);
  const d1 = await waitUntil(async () => {
    const [, d] = await h1.get('/flow/code/session', { id: b1.id });
    return !d.running ? d : null;
  });
  assert.equal(d1.turns[0].status, 'completed');
  assert.equal(fails1, 0);
  const disk1 = JSON.parse(fs.readFileSync(path.join(h1.conf, 'flow', 'code-sessions', b1.id + '.json'), 'utf8'));
  assert.equal(disk1.turns[0].status, 'completed');

  // 2. 注入层按保存轮次精确解耦：第 3、4 次保存瞬时失败（连续 2 < 3），第 5 次成功将连续失败归零，
  // 第 6 次再失败（连续 1 < 3），后续成功 -> 整轮照常 completed 并落盘
  let saveAttempts = 0;
  let injectedSaveFails = 0;
  // writeBackoffMs=[1] 表示每次保存最多 2 次 rename 尝试：
  // 1=create(ok), 2=send(ok), 3=mid#1(fail x2 -> streak=1), 4=mid#2(fail x2 -> streak=2),
  // 5=mid#3(ok -> streak=0), 6=mid#4(fail x2 -> streak=1), 7+=ok
  const failAttemptSet = new Set([3, 4, 5, 6, 8, 9]);
  const h2 = setupHarness(t, {
    writeBackoffMs: [1],
    maxWriteFailStreak: 3,
    renameFile(src, dest) {
      saveAttempts++;
      if (failAttemptSet.has(saveAttempts)) {
        injectedSaveFails++;
        throw Object.assign(new Error('EBUSY locked'), { code: 'EBUSY' });
      }
      platform.rename(src, dest);
    },
  });
  const [, created2] = await h2.post('/flow/code/session', { action: 'create', executor: 'claude', cwd: h2.proj });
  const [c2] = await h2.post('/flow/code/session', { action: 'send', id: created2.id, text: '[RICH_TOOLS] 瞬时失败不打断' });
  assert.equal(c2, 200);
  const d2 = await waitUntil(async () => {
    const [, d] = await h2.get('/flow/code/session', { id: created2.id });
    return !d.running ? d : null;
  });
  assert.equal(d2.turns[0].status, 'completed');
  assert.ok(injectedSaveFails >= 6, '应完整经历 2 次失败 -> 1 次成功清零 -> 1 次失败的序列');
  const disk2 = JSON.parse(fs.readFileSync(path.join(h2.conf, 'flow', 'code-sessions', created2.id + '.json'), 'utf8'));
  assert.equal(disk2.turns[0].status, 'completed');

  // 3. 持续 EPERM 超过连续失败阈值：标 failed 并停止进程，服务绝不崩溃
  let saveCount3 = 0;
  const h3 = setupHarness(t, {
    writeBackoffMs: [1],
    maxWriteFailStreak: 2,
    renameFile(src, dest) {
      saveCount3++;
      if (saveCount3 > 2) throw Object.assign(new Error('EPERM persistent'), { code: 'EPERM' });
      platform.rename(src, dest);
    },
  });
  const [, created3] = await h3.post('/flow/code/session', { action: 'create', executor: 'claude', cwd: h3.proj });
  const [c3] = await h3.post('/flow/code/session', { action: 'send', id: created3.id, text: '[RICH_TOOLS] 持续失败' });
  assert.equal(c3, 200);
  await waitUntil(async () => !h3.cs._t.sessions.get(created3.id)?.running);
  assert.equal(h3.cs._t.sessions.get(created3.id).status, 'failed');
});

test('启动时不预建 code-sessions 目录，首次写会话才建；Windows accountExecutable 返回 claude.cmd 时走 LOCALAPPDATA 查找 exe', async (t) => {
  // 1. 启动不预建 conf/flow/code-sessions（不打坏 flow-nodes.test.js 对 conf/flow 的普通文件遍历）
  const root = mkTemp(t);
  const home = path.join(root, 'home');
  const conf = path.join(root, 'conf');
  const flowDir = path.join(conf, 'flow');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(flowDir, { recursive: true });
  fs.writeFileSync(path.join(flowDir, 'nodes.json'), '{}');

  const csLazy = createCodeSession({ HOME: home, CONF_DIR: conf, bins: { claude: '', agy: '', codex: '' } });
  t.after(() => csLazy.close());
  assert.equal(fs.existsSync(path.join(flowDir, 'code-sessions')), false, '启动时绝不预建 code-sessions 目录');
  for (const name of fs.readdirSync(flowDir)) {
    assert.ok(fs.readFileSync(path.join(flowDir, name)), '遍历 conf/flow 不应遇到目录报 EISDIR');
  }

  // 2. Windows 上 accountExecutable 返回 claude.cmd：先无 exe 报不可用与原因，建好 LOCALAPPDATA\Programs\claude-code\claude.exe 后自动找到
  const fakeCmd = path.join(root, 'npm', 'claude.cmd');
  fs.mkdirSync(path.dirname(fakeCmd), { recursive: true });
  fs.writeFileSync(fakeCmd, '@echo off\r\n');
  const localAppData = path.join(root, 'AppData', 'Local');

  const csNoExe = createCodeSession({
    HOME: home,
    CONF_DIR: conf,
    platformName: 'win32',
    accountExecutable: (tool) => (tool === 'claude' ? fakeCmd : ''),
    localAppData,
    cliCaps: { claude: { supportsAuto: true, supportsPromptTool: true }, agy: {}, codex: {} },
  });
  t.after(() => csNoExe.close());
  const [, capsNoExe] = await csNoExe.handle('/flow/code/caps', 'GET', new URLSearchParams(), async () => ({}), 'console');
  const claudeNoExe = capsNoExe.executors.find((e) => e.id === 'claude');
  assert.equal(claudeNoExe.available, false);
  assert.match(claudeNoExe.unavailableReason, /\.cmd/);

  const realExe = path.join(localAppData, 'Programs', 'claude-code', 'claude.exe');
  fs.mkdirSync(path.dirname(realExe), { recursive: true });
  fs.writeFileSync(realExe, 'MZ-fake-exe');

  const csWithExe = createCodeSession({
    HOME: home,
    CONF_DIR: conf,
    platformName: 'win32',
    accountExecutable: (tool) => (tool === 'claude' ? fakeCmd : ''),
    localAppData,
    cliCaps: { claude: { supportsAuto: true, supportsPromptTool: true }, agy: {}, codex: {} },
  });
  t.after(() => csWithExe.close());
  assert.equal(csWithExe._t.resolveBinInfo('claude').bin, realExe);
  const [, capsWithExe] = await csWithExe.handle('/flow/code/caps', 'GET', new URLSearchParams(), async () => ({}), 'console');
  assert.equal(capsWithExe.executors.find((e) => e.id === 'claude').available, true);
});

test('bootLoad 核对进程启动时间才杀树（防 PID 复用误杀），含 Linux 真实子进程与 Win32 killTreeVerified 验证', async (t) => {
  const platform = require('../platform/index.js');
  const win32Plat = require('../platform/win32.js');
  const h = setupHarness(t);

  // 起一个真实独立进程组的短休眠子进程用于验证 Linux 真实 /proc 启动时间核对
  const sleeper = cp.spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
    detached: true,
    stdio: 'ignore',
  });
  t.after(() => { try { platform.killTree(sleeper.pid); } catch { /* 已退出 */ } });
  const realStart = await waitFor(() => platform.processStartId(sleeper.pid), { timeout: 5000, step: 10, message: '等待读取子进程启动标识超时' });
  assert.ok(realStart && realStart.length > 0, 'Linux 应能读取子进程启动标识');
  const isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

  const [, s1] = await h.post('/flow/code/session', { action: 'create', executor: 'claude', cwd: h.proj });
  const file = path.join(h.conf, 'flow', 'code-sessions', s1.id + '.json');

  // 1. 缺少 runStart：绝不盲杀（防止老数据或重启后 PID 复用误杀）
  const dNoStart = JSON.parse(fs.readFileSync(file, 'utf8'));
  dNoStart.running = true;
  dNoStart.runPid = sleeper.pid;
  delete dNoStart.runStart;
  fs.writeFileSync(file, JSON.stringify(dNoStart));
  const cs1 = createCodeSession({ HOME: h.home, CONF_DIR: h.conf, bins: { claude: h.claudeBin } });
  cs1.close();
  assert.equal(isAlive(sleeper.pid), true, '缺少 runStart 时绝不能误杀进程');

  // 2. runStart 不一致（PID 复用）：绝不误杀
  const dWrong = JSON.parse(fs.readFileSync(file, 'utf8'));
  dWrong.running = true;
  dWrong.runPid = sleeper.pid;
  dWrong.runStart = 'other-boot-id:99999999';
  fs.writeFileSync(file, JSON.stringify(dWrong));
  const cs2 = createCodeSession({ HOME: h.home, CONF_DIR: h.conf, bins: { claude: h.claudeBin } });
  cs2.close();
  assert.equal(isAlive(sleeper.pid), true, '启动标识不一致时绝不能误杀进程');

  // 3. runStart 一致：准确结束该残留进程树
  const dMatch = JSON.parse(fs.readFileSync(file, 'utf8'));
  dMatch.running = true;
  dMatch.runPid = sleeper.pid;
  dMatch.runStart = realStart;
  fs.writeFileSync(file, JSON.stringify(dMatch));
  const cs3 = createCodeSession({ HOME: h.home, CONF_DIR: h.conf, bins: { claude: h.claudeBin } });
  cs3.close();
  await waitUntil(async () => !isAlive(sleeper.pid));
  assert.equal(isAlive(sleeper.pid), false);

  // 3b. Linux 根进程已退出但进程组仍有残留子进程：boot_id 与启动时刻对得上时照样杀组，对不上绝不误杀
  if (!platform.windows) {
    const childPidFile = path.join(h.root, 'grandchild.pid');
    const launcher = cp.spawn(process.execPath, ['-e', `
      const cp = require('node:child_process');
      const fs = require('node:fs');
      const gc = cp.spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
      fs.writeFileSync(${JSON.stringify(childPidFile)}, String(gc.pid));
      setTimeout(() => process.exit(0), 60);
    `], { detached: true, stdio: 'ignore' });
    t.after(() => { try { platform.killTree(launcher.pid); } catch { /* 已退出 */ } });
    await waitUntil(() => fs.existsSync(childPidFile) && Number(fs.readFileSync(childPidFile, 'utf8').trim()) > 0);
    const parentStartId = platform.processStartId(launcher.pid);
    assert.ok(parentStartId, '应读取到根进程启动标识');
    const grandPid = Number(fs.readFileSync(childPidFile, 'utf8').trim());
    // 等根进程退出，同时孙子进程仍留在同一进程组内
    await waitUntil(() => !isAlive(launcher.pid));
    assert.equal(isAlive(grandPid), true, '根进程退出后进程组内孙子进程仍存活');
    // boot_id 不匹配绝不误杀
    assert.equal(platform.killTreeVerified(launcher.pid, 'other-boot-id:1'), false);
    assert.equal(isAlive(grandPid), true);
    // 启动标识匹配则连带整个残留进程组一起清理
    assert.equal(platform.killTreeVerified(launcher.pid, parentStartId), true);
    await waitUntil(() => !isAlive(grandPid));
    assert.equal(isAlive(grandPid), false);
  }

  // 4. Win32 killTreeVerified：核对 CreationDate 窗口并复用 killOrphanTrees
  const orphanCalls = [];
  const psCalls = [];
  const killedWin = await win32Plat.killTreeVerified(4567, '1700000000000', {
    endedAt: 1700000060000,
    async run(exe, args, opts) {
      psCalls.push({ exe, args, env: opts.env });
      return { stdout: 'killed\n' };
    },
    async killOrphans(pid, minMs, maxMs) {
      orphanCalls.push({ pid, minMs, maxMs });
    },
  });
  assert.equal(killedWin, true);
  assert.equal(psCalls.length, 1);
  assert.equal(psCalls[0].env.VPSC_PID, '4567');
  assert.equal(orphanCalls.length, 1);
  assert.equal(orphanCalls[0].pid, 4567);
  // 缺少有效 startId 直接返回 false 不调 PowerShell
  assert.equal(await win32Plat.killTreeVerified(4567, '', { run: () => { throw Error('不应调用'); } }), false);
});

test('agent.js 退出钩子（SIGTERM / SIGINT / disconnect）会调用 codeSession.close()', async (t) => {
  const vm = require('node:vm');
  const http = require('node:http');
  const agentPath = require.resolve('../agent.js');
  const agentSrc = fs.readFileSync(agentPath, 'utf8');
  const realReq = require('node:module').createRequire(agentPath);

  for (const sig of ['SIGTERM', 'SIGINT', 'disconnect']) {
    const dir = mkTemp(t, 'vpsc-agent-hook-');
    let closeCalls = 0;
    const fakeProc = Object.assign(new EventEmitter(), {
      env: { ...process.env, VPSC_CONF_DIR: dir, VPSC_LOCAL_CONTROL: '1', VPSC_EDITION: 'loop', VPSC_AGENT_PORT: '19099' },
      platform: process.platform,
      execPath: process.execPath,
      pid: process.pid,
      version: process.version,
      argv: ['node', agentPath],
      exit() {},
    });
    const mocks = {
      os: { ...os, homedir: () => dir },
      './code-session.js': () => ({
        handle: async () => null,
        pendingApprovals: () => [],
        accountInUse: () => '',
        close() { closeCalls++; },
      }),
      './flow-chat.js': () => ({
        handle: async () => null,
        pickStats: () => ({}),
        accountInUse: () => '',
      }),
      './flow.js': () => ({
        handle: async () => null,
        nodes: { list: () => [], describe: () => ({ projects: [] }), http() {}, identify: () => null },
        accounts: {},
        usage: {},
        ledger: {},
        size: {},
        learnChat: () => {},
        markAuth: () => {},
        authOk: () => {},
        cfg: () => ({ defaultNode: 'local' }),
        setChatStats() {},
        setCodeNeeds() {},
        sideChatBtw: async () => ({ answer: '', model: '', cost: 0 }),
      }),
      './feishu-app.js': () => ({ start() {}, redact: (x) => x, replyReady() {} }),
      './ai.js': () => ({ list: async () => ({ accounts: [] }), cleanAccountTrash() {} }),
      './notify.js': () => ({ events: new EventEmitter() }),
      './gate.js': { loadKey() { throw Error('should not load gate'); } },
      http: {
        ...http,
        createServer(fn) {
          const s = http.createServer(fn);
          s.listen = () => s;
          return s;
        },
      },
    };
    vm.runInNewContext(agentSrc, {
      require: (id) => (Object.hasOwn(mocks, id) ? mocks[id] : realReq(id)),
      __dirname: path.dirname(agentPath),
      console, URL, Buffer, setTimeout, clearTimeout, setInterval,
      process: fakeProc,
    }, { filename: agentPath });

    assert.equal(closeCalls, 0);
    fakeProc.emit(sig);
    assert.equal(closeCalls, 1, `触发 ${sig} 时必须调用 codeSession.close()`);
  }
});

test('同仓库换子目录不删新 base ref、超轮次裁剪清 ref 且白名单保留、edit-restart 前置失败不截断历史', async (t) => {
  // 1. 同一个 Git 仓库内从 sub1 切到 sub2：新 base ref 必须完好保留
  const h = setupHarness(t);
  const sub1 = path.join(h.proj, 'sub1');
  const sub2 = path.join(h.proj, 'sub2');
  fs.mkdirSync(sub1, { recursive: true });
  fs.mkdirSync(sub2, { recursive: true });
  fs.writeFileSync(path.join(sub1, 'a.txt'), 's1\n');
  fs.writeFileSync(path.join(sub2, 'b.txt'), 's2\n');
  cp.execFileSync('git', ['add', '.'], { cwd: h.proj });
  cp.execFileSync('git', ['commit', '-qm', 'add subs'], { cwd: h.proj });

  const [, sw] = await h.post('/flow/code/session', { action: 'create', executor: 'claude', cwd: sub1 });
  const [ac, ab] = await h.post('/flow/code/session', { action: 'add-dir', id: sw.id, cwd: sub2 });
  assert.equal(ac, 200, ab.error);
  const refsAfterSameRepoSwitch = cp.execFileSync('git', ['for-each-ref', `refs/vpsc/code/${sw.id}/`], { cwd: h.proj, encoding: 'utf8' });
  assert.ok(refsAfterSameRepoSwitch.includes('/base'), '同仓库换子目录绝不能删掉刚写入的新 base ref');

  // 1b. 同仓库的两个 worktree 共用 refs/vpsc/code/*：在它们之间换目录也绝不删掉新 base ref
  const wtDir = path.join(h.root, 'proj-wt');
  cp.execFileSync('git', ['worktree', 'add', '-q', '-b', 'wt-test', wtDir], { cwd: h.proj });
  const hWt = setupHarness(t, { local: { env: {}, dirs: () => [h.proj, wtDir] } });
  const [, swWt] = await hWt.post('/flow/code/session', { action: 'create', executor: 'claude', cwd: h.proj });
  const [wtc, wtb] = await hWt.post('/flow/code/session', { action: 'add-dir', id: swWt.id, cwd: wtDir });
  assert.equal(wtc, 200, wtb.error);
  const refsAfterWtSwitch = cp.execFileSync('git', ['for-each-ref', `refs/vpsc/code/${swWt.id}/`], { cwd: wtDir, encoding: 'utf8' });
  assert.ok(refsAfterWtSwitch.includes('/base'), '同仓库两个 worktree 之间换目录绝不能删掉新 base ref');

  // 2. 超 maxTurns（设为 2）丢掉的老轮次：清理其 git ref，同时累计白名单保留；裁剪后再回到这里，旧轮次文件仍可撤销
  const hCap = setupHarness(t, { maxTurns: 2 });
  const [, capS] = await hCap.post('/flow/code/session', { action: 'send', executor: 'claude', cwd: hCap.proj, text: '[RICH_TOOLS] 轮1建 created.txt' });
  await waitUntil(async () => !(await hCap.get('/flow/code/session', { id: capS.id }))[1].running);
  assert.equal(fs.existsSync(path.join(hCap.proj, 'created.txt')), true);
  // 再跑 2 轮，第 1 轮被裁剪出 turns，第 2 轮建 turn2-keep.txt，第 3 轮建 turn3-drop.txt
  await hCap.post('/flow/code/session', { action: 'send', id: capS.id, text: '[WRITE_FILE:turn2-keep.txt] 轮2' });
  await waitUntil(async () => {
    const [, d] = await hCap.get('/flow/code/session', { id: capS.id });
    return !d.running && d.turns.length === 2 ? d : null;
  });
  await hCap.post('/flow/code/session', { action: 'send', id: capS.id, text: '[WRITE_FILE:turn3-drop.txt] 轮3触发裁剪轮1' });
  const afterPrune = await waitUntil(async () => {
    const [, d] = await hCap.get('/flow/code/session', { id: capS.id });
    return !d.running && d.turns.at(-1)?.n === 3 ? d : null;
  });
  assert.equal(afterPrune.turns.length, 2);
  assert.deepEqual(afterPrune.turns.map((x) => x.n), [2, 3]);
  // 等待异步清理老轮次 git ref 完成
  await waitUntil(async () => {
    const refs = cp.execFileSync('git', ['for-each-ref', `refs/vpsc/code/${capS.id}/`], { cwd: hCap.proj, encoding: 'utf8' });
    return !refs.includes('/t1-start') && !refs.includes('/t1-end');
  });
  // 裁剪后「回到这里」（退到第 3 轮之前）：第 3 轮独有的 turn3-drop.txt 被退回并移出白名单，
  // 但已裁剪第 1 轮创建的 created.txt 仍在工作区且保留在白名单中，会话级按文件撤销仍可用
  const [rwPruneCode, rwPruneRes] = await hCap.post('/flow/code/revert', {
    action: 'rewind', id: capS.id, turn: 3, revertFiles: true,
  });
  assert.equal(rwPruneCode, 200, rwPruneRes.error);
  assert.equal(fs.existsSync(path.join(hCap.proj, 'turn3-drop.txt')), false);
  assert.equal(fs.existsSync(path.join(hCap.proj, 'created.txt')), true);
  // 截掉并已退回的 turn3-drop.txt 不再允许按文件撤销
  const [dropRevCode] = await hCap.post('/flow/code/revert', { action: 'revert-file', id: capS.id, path: 'turn3-drop.txt' });
  assert.equal(dropRevCode, 403);
  // 已裁剪第 1 轮的 created.txt 仍可会话级按文件撤销
  const [rvc, rvr] = await hCap.post('/flow/code/revert', { action: 'revert-file', id: capS.id, path: 'created.txt' });
  assert.equal(rvc, 200, rvr.error);
  assert.equal(fs.existsSync(path.join(hCap.proj, 'created.txt')), false);

  // 3. edit-restart 前置检查失败（没可用账号 / 找不到 CLI）绝不截断历史、不还原文件
  let rejectAccount = false;
  const hEdit = setupHarness(t, {
    accounts: {
      async select() {
        if (rejectAccount) return { slot: '', reason: '全部账号冷却中' };
        return { slot: 'default' };
      },
      async finish() {},
    },
  });
  const [, es] = await hEdit.post('/flow/code/session', { action: 'send', executor: 'claude', cwd: hEdit.proj, text: '[RICH_TOOLS] 生成 created.txt' });
  const ed1 = await waitUntil(async () => {
    const [, d] = await hEdit.get('/flow/code/session', { id: es.id });
    return !d.running ? d : null;
  });
  assert.equal(fs.existsSync(path.join(hEdit.proj, 'created.txt')), true);
  rejectAccount = true;
  const [ecNoAcct, erNoAcct] = await hEdit.post('/flow/code/revert', {
    action: 'edit-restart', id: es.id, msgN: ed1.turns[0].userMsgN, text: '编辑后但没账号', revertFiles: true,
  });
  assert.equal(ecNoAcct, 429);
  assert.match(erNoAcct.error, /冷却/);
  const [, stillIntact] = await hEdit.get('/flow/code/session', { id: es.id });
  assert.equal(stillIntact.turns.length, 1, '没可用账号时绝不截断已有轮次');
  assert.equal(fs.existsSync(path.join(hEdit.proj, 'created.txt')), true, '没可用账号时绝不回退已有文件');

  // 缺 CLI 时同样不截断、不回退
  const csMissingCli = createCodeSession({
    HOME: hEdit.home, CONF_DIR: hEdit.conf,
    local: { env: {}, dirs: () => [hEdit.proj] },
    bins: { claude: '', agy: '', codex: '' },
  });
  t.after(() => csMissingCli.close());
  const [ecNoBin, erNoBin] = await csMissingCli.handle('/flow/code/revert', 'POST', new URLSearchParams(), async () => ({
    action: 'edit-restart', id: es.id, msgN: ed1.turns[0].userMsgN, text: '编辑后但无 CLI', revertFiles: true,
  }), 'console');
  assert.equal(ecNoBin, 400);
  assert.match(erNoBin.error, /未找到/);
  const [, stillIntact2] = await csMissingCli.handle('/flow/code/session', 'GET', new URLSearchParams({ id: es.id }), async () => ({}), 'console');
  assert.equal(stillIntact2.turns.length, 1);
  assert.equal(fs.existsSync(path.join(hEdit.proj, 'created.txt')), true);
});

test('三家真 CLI 结论：agy 1.5.27 auto 与 turbo 兼容、Claude /context 解析与失败兜底、Codex 自动档用 on-request', async (t) => {
  // 1. parseContextBreakdown / parseContextReport 完整解析 Markdown 样例，不受后续明细表污染
  const h = setupHarness(t);
  const report = h.cs._t.parseContextReport(CONTEXT_SAMPLE_MD);
  assert.equal(report.used, 16000);
  assert.equal(report.max, 300000);
  const byCat = Object.fromEntries(report.breakdown.map((x) => [x.id, x]));
  assert.equal(byCat.systemPrompt.tokens, 3200);
  assert.equal(byCat.systemTools.tokens, 8400);
  assert.equal(byCat.deferred.tokens, 1500);
  assert.equal(byCat.mcpTools.tokens, 600);
  assert.equal(byCat.mcpInstructions.tokens, 300);
  assert.equal(byCat.memoryFiles.tokens, 500);
  assert.equal(byCat.skills.tokens, 400);
  assert.equal(byCat.messages.tokens, 1100);
  assert.equal(byCat.freeSpace.tokens, 251000);
  assert.equal(byCat.autocompact.tokens, 33000);
  assert.equal(report.breakdown.length, 10);

  // 2. Claude /context 失败时 breakdown 为 null + 原因，本轮仍正常 completed（后台异步补录）
  const prevCtxFail = process.env.FAKE_CLAUDE_CONTEXT_FAIL;
  process.env.FAKE_CLAUDE_CONTEXT_FAIL = '1';
  t.after(() => { if (prevCtxFail === undefined) delete process.env.FAKE_CLAUDE_CONTEXT_FAIL; else process.env.FAKE_CLAUDE_CONTEXT_FAIL = prevCtxFail; });
  const [, cf] = await h.post('/flow/code/session', { action: 'send', executor: 'claude', cwd: h.proj, text: '测试 context 失败' });
  const df = await waitUntil(async () => {
    const [, d] = await h.get('/flow/code/session', { id: cf.id });
    return !d.running && d.context.breakdownReason && /失败/.test(d.context.breakdownReason) ? d : null;
  });
  assert.equal(df.turns[0].status, 'completed');
  assert.equal(df.context.breakdown, null);
  assert.equal(df.context.breakdownSource, null);
  assert.match(df.context.breakdownReason, /\/context/);

  // 3. 反重力 1.5.27：--mode 含 auto，自动档可用且切换为 auto
  const [, caps1527] = await h.get('/flow/code/caps');
  const agyCap = caps1527.executors.find((e) => e.id === 'agy');
  assert.equal(agyCap.permModes.auto.supported, true);
  assert.equal(agyCap.permModes.auto.native, 'auto');
  const [acAuto, abAuto] = await h.post('/flow/code/session', { action: 'send', executor: 'agy', cwd: h.proj, permMode: 'auto', text: '跑自动档' });
  assert.equal(acAuto, 200, abAuto.error);
  const adAuto = await waitUntil(async () => {
    const [, d] = await h.get('/flow/code/session', { id: abAuto.id });
    return !d.running ? d : null;
  });
  assert.match(adAuto.msgs.at(-1).text, /agy\(auto,/);

  // 4. 反重力保留 turbo 兼容
  const hTurbo = setupHarness(t, {
    agyOpts: { fileName: 'fake-agy-turbo.js', version: '1.5.26', modes: ['default', 'accept-edits', 'turbo', 'plan'], helpModes: 'default|accept-edits|turbo|plan' },
  });
  const [, capsTurbo] = await hTurbo.get('/flow/code/caps');
  const agyTurbo = capsTurbo.executors.find((e) => e.id === 'agy');
  assert.equal(agyTurbo.permModes.auto.supported, true);
  assert.equal(agyTurbo.permModes.auto.native, 'turbo');

  // 5. Codex 0.171.0 自动档使用 on-request（不用已弃用的 on-failure）
  const [xcAuto, xbAuto] = await h.post('/flow/code/session', { action: 'send', executor: 'codex', cwd: h.proj, permMode: 'auto', text: 'Codex 自动档测试' });
  assert.equal(xcAuto, 200, xbAuto.error);
  const xdAuto = await waitUntil(async () => {
    const [, d] = await h.get('/flow/code/session', { id: xbAuto.id });
    return !d.running ? d : null;
  });
  assert.match(xdAuto.msgs.at(-1).text, /codex\(on-request,workspaceWrite,/);
  assert.ok(!xdAuto.msgs.at(-1).text.includes('on-failure'));
});

test('Claude /context 带 --no-session-persistence、不阻塞本轮结束、推 context 事件且停止与删除杀子进程', async (t) => {
  const pushedEvents = [];
  const h = setupHarness(t, { onEvent: (ev) => pushedEvents.push(ev) });
  const ctxLogFile = path.join(h.root, 'ctx-args.log');
  const gate = path.join(h.root, 'ctx-release');
  const prevLog = process.env.FAKE_CLAUDE_CTX_LOG;
  const prevGate = process.env.FAKE_CLAUDE_CONTEXT_GATE;
  process.env.FAKE_CLAUDE_CTX_LOG = ctxLogFile;
  process.env.FAKE_CLAUDE_CONTEXT_GATE = gate;
  t.after(() => {
    if (prevLog === undefined) delete process.env.FAKE_CLAUDE_CTX_LOG; else process.env.FAKE_CLAUDE_CTX_LOG = prevLog;
    if (prevGate === undefined) delete process.env.FAKE_CLAUDE_CONTEXT_GATE; else process.env.FAKE_CLAUDE_CONTEXT_GATE = prevGate;
  });

  // 1. 先确认本轮已完成，再让假 CLI 返回 /context，避免靠时间差判断是否阻塞。
  const [, b1] = await h.post('/flow/code/session', { action: 'send', executor: 'claude', cwd: h.proj, text: '测试非阻塞 context' });
  const done1 = await waitUntil(async () => {
    const [, d] = await h.get('/flow/code/session', { id: b1.id });
    return !d.running ? d : null;
  });
  assert.equal(done1.turns[0].status, 'completed');
  // 此时 /context 尚未结束，breakdown 仍为 null
  assert.equal(done1.context.breakdown, null, '/context 不应阻塞本轮结束');

  // 稍后分项补齐，且推送 context 事件
  fs.writeFileSync(gate, '');
  const updated1 = await waitUntil(async () => {
    const [, d] = await h.get('/flow/code/session', { id: b1.id });
    return Array.isArray(d.context.breakdown) ? d : null;
  });
  assert.equal(updated1.context.breakdownSource, 'cli-estimate');
  assert.ok(pushedEvents.some((ev) => ev.type === 'context' && ev.sessionId === b1.id && Array.isArray(ev.context?.breakdown)));
  const [evCode, evRes] = await h.get('/flow/code/events', { id: b1.id, after: '0' });
  assert.equal(evCode, 200);
  assert.ok(evRes.events.some((ev) => ev.type === 'context'));

  // 校验命令行带了 --no-session-persistence，且 stdin 传入 /context
  const ctxCall = JSON.parse(fs.readFileSync(ctxLogFile, 'utf8').trim().split('\n')[0]);
  assert.ok(ctxCall.args.includes('--no-session-persistence'), '/context 调用必须带 --no-session-persistence');
  assert.equal(ctxCall.prompt, '/context');

  // 2. 等假 CLI 收到 /context，再停止或删除。PID 文件刚创建时可能为空，读成 0 会一直查进程组。
  fs.unlinkSync(gate);
  for (const action of ['stop', 'delete']) {
    const before = fs.statSync(ctxLogFile).size;
    const [code, sent] = await h.post('/flow/code/session', { action: 'send', executor: 'claude', cwd: h.proj, text: action + ' context' });
    assert.equal(code, 200, sent.error);
    const { id } = sent;
    const proc = await waitUntil(async () => {
      const [, d] = await h.get('/flow/code/session', { id });
      return !d.running && fs.statSync(ctxLogFile).size > before && h.cs._t.ctxProcs.get(id)?.proc;
    });
    assert.equal(proc.exitCode, null);
    assert.equal(proc.signalCode, null);
    // 子进程可能在请求返回前就已退出，先订阅该进程的 exit。
    const exited = once(proc, 'exit', { signal: AbortSignal.timeout(30000) });
    try {
      const [status, result] = await h.post('/flow/code/session', { action, id });
      assert.equal(status, 200, result.error);
      assert.equal(h.cs._t.ctxProcs.has(id), false);
      await exited;
    } finally {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill();
    }
  }
});

test('反重力 --help 找不到 --mode 不在整段误判 auto，回退 ACP availableModes 探测', async (t) => {
  // 1. --help 没有 --mode，但正文中含 --auto-update / automatic 等字样，且 ACP availableModes 不含 auto/turbo -> 绝不误判支持
  const hNoAuto = setupHarness(t, {
    agyOpts: {
      fileName: 'fake-agy-no-mode-no-auto.js',
      version: '1.5.25',
      modes: ['default', 'accept-edits', 'plan'],
      helpText: 'agy 1.5.25\n  --auto-update  Enable auto updates automatically\n  --help         Show help\n',
    },
  });
  // 纯解析函数确认不误判
  assert.equal(hNoAuto.cs._t.parseAgyHelpModes('agy 1.5.25\n  --auto-update  Enable auto\n').found, false);
  assert.equal(hNoAuto.cs._t.parseAgyHelpModes('  --mode <mode>  Permission mode (accept-edits, auto, plan)\n').supportsAuto, true);
  const [, caps1] = await hNoAuto.get('/flow/code/caps');
  const agy1 = caps1.executors.find((e) => e.id === 'agy');
  assert.equal(agy1.permModes.auto.supported, false, '不能从 --auto-update 误判支持 auto');
  assert.match(agy1.permModes.auto.why, /1\.5\.25/);

  // 2. --help 没有 --mode 取值列表，但 ACP availableModes 包含 auto -> 自动回退 ACP 探测识别支持 auto
  const hAcpFallback = setupHarness(t, {
    agyOpts: {
      fileName: 'fake-agy-acp-probe.js',
      version: '1.5.27',
      modes: ['default', 'accept-edits', 'auto', 'plan'],
      helpText: 'agy 1.5.27\n  --mode <mode>  Set permission mode\n  --help         Show help\n',
    },
  });
  const [, caps2] = await hAcpFallback.get('/flow/code/caps');
  const agy2 = caps2.executors.find((e) => e.id === 'agy');
  assert.equal(agy2.permModes.auto.supported, true, 'help 无取值列表时应走 ACP availableModes 探测到 auto');
  assert.equal(agy2.permModes.auto.native, 'auto');
});

test('Claude 原生任务清单：按版本缓存探测 --tools、TaskCreate/TaskUpdate 维护 todos 与事件、单独步骤计数、计划档放行与探测失败回退', async (t) => {
  const pushed = [];
  const h = setupHarness(t, { onEvent: (ev) => pushed.push(ev) });
  const logFile = path.join(h.root, 'todo-claude.log');
  const probeLogFile = path.join(h.root, 'todo-probe.log');
  const prevLog = process.env.FAKE_CLAUDE_LOG;
  const prevProbeLog = process.env.FAKE_CLAUDE_PROBE_LOG;
  const prevProbeFail = process.env.FAKE_CLAUDE_PROBE_FAIL;
  process.env.FAKE_CLAUDE_LOG = logFile;
  process.env.FAKE_CLAUDE_PROBE_LOG = probeLogFile;
  delete process.env.FAKE_CLAUDE_PROBE_FAIL;
  t.after(() => {
    if (prevLog === undefined) delete process.env.FAKE_CLAUDE_LOG; else process.env.FAKE_CLAUDE_LOG = prevLog;
    if (prevProbeLog === undefined) delete process.env.FAKE_CLAUDE_PROBE_LOG; else process.env.FAKE_CLAUDE_PROBE_LOG = prevProbeLog;
    if (prevProbeFail === undefined) delete process.env.FAKE_CLAUDE_PROBE_FAIL; else process.env.FAKE_CLAUDE_PROBE_FAIL = prevProbeFail;
  });

  // 1. caps 探测一次默认内置工具，并缓存
  const [cc, caps] = await h.get('/flow/code/caps');
  assert.equal(cc, 200);
  const claudeCap = caps.executors.find((e) => e.id === 'claude');
  assert.equal(claudeCap.nativeTodos, true);
  assert.equal(claudeCap.defaultToolsCount, 6);

  // 2. 第一轮发 [TODO_FLOW]：创建 #1、更新为 in_progress、创建 #2、更新 #1 为 completed
  const [sc1, sb1] = await h.post('/flow/code/session', { action: 'send', executor: 'claude', cwd: h.proj, text: '[TODO_FLOW]' });
  assert.equal(sc1, 200, sb1.error);
  const d1 = await waitUntil(async () => {
    const [, d] = await h.get('/flow/code/session', { id: sb1.id });
    return !d.running ? d : null;
  });
  assert.deepEqual(d1.todos, [
    { id: '1', subject: '写测试', activeForm: '正在写测试', status: 'completed' },
    { id: '2', subject: '跑验收', activeForm: '正在跑验收', status: 'pending' },
  ]);
  // 每次变化都推 todos 事件（事件流和回调均能拿到）
  const todoEvents = pushed.filter((e) => e.type === 'todos' && e.sessionId === sb1.id);
  assert.ok(todoEvents.length >= 4, 'TaskCreate/TaskUpdate 每次变化应推 todos 事件');
  const [, evRes] = await h.get('/flow/code/events', { id: sb1.id, after: '0' });
  assert.ok(evRes.events.filter((e) => e.type === 'todos').length >= 4);
  // 步骤汇总单独计数，不计入运行命令/编辑/创建
  assert.equal(d1.turns[0].summary.todos, 4);
  assert.equal(d1.turns[0].summary.commands, 0);
  assert.equal(d1.turns[0].summary.edited, 0);
  assert.equal(d1.turns[0].summary.created, 0);

  // 3. 第二轮续接 [TODO_TURN2]：todos 跨轮保留并继续累加
  const [sc2] = await h.post('/flow/code/session', { action: 'send', id: sb1.id, text: '[TODO_TURN2]' });
  assert.equal(sc2, 200);
  const d2 = await waitUntil(async () => {
    const [, d] = await h.get('/flow/code/session', { id: sb1.id });
    return !d.running && d.turns.length === 2 ? d : null;
  });
  assert.deepEqual(d2.todos, [
    { id: '1', subject: '写测试', activeForm: '正在写测试', status: 'completed' },
    { id: '2', subject: '跑验收', activeForm: '正在跑验收', status: 'completed' },
    { id: '3', subject: '写交付文档', activeForm: '正在写交付文档', status: 'pending' },
  ]);

  // 校验按版本只探测了一次，且两轮 --tools 都带齐默认工具 + 4 个任务工具（不含 mcp__*）
  const probeCalls = fs.readFileSync(probeLogFile, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(probeCalls.length, 1, '同一版本 Claude 默认工具只应探测缓存一次');
  const turnCalls = fs.readFileSync(logFile, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(turnCalls.length, 2);
  for (const call of turnCalls) {
    const idx = call.args.indexOf('--tools');
    assert.ok(idx >= 0);
    const list = call.args[idx + 1].split(',');
    for (const reqTool of ['Read', 'Write', 'Edit', 'Bash', 'Grep', 'Glob', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet']) {
      assert.ok(list.includes(reqTool), '--tools 应包含 ' + reqTool);
    }
    assert.ok(!list.some((x) => x.startsWith('mcp__')), '不应包含 mcp__*');
  }

  // 4. 计划档下任务工具照常放行
  const [pc, pb] = await h.post('/flow/code/session', { action: 'send', executor: 'claude', cwd: h.proj, permMode: 'plan', text: '[PLAN_TODO]' });
  assert.equal(pc, 200, pb.error);
  const pd = await waitUntil(async () => {
    const [, d] = await h.get('/flow/code/session', { id: pb.id });
    return !d.running ? d : null;
  });
  assert.match(pd.msgs.at(-1).text, /plan-todo:allow/);

  // 5. 探测失败时不加 --tools（退回默认），并在 caps 里写原因
  process.env.FAKE_CLAUDE_PROBE_FAIL = '1';
  const failLogFile = path.join(h.root, 'todo-fail.log');
  process.env.FAKE_CLAUDE_LOG = failLogFile;
  const hFail = setupHarness(t, { claudeOpts: { fileName: 'fake-claude-probe-fail.js' } });
  const [, capsFail] = await hFail.get('/flow/code/caps');
  const cFail = capsFail.executors.find((e) => e.id === 'claude');
  assert.equal(cFail.nativeTodos, false);
  assert.ok(cFail.nativeTodosReason && cFail.nativeTodosReason.length > 0, '探测失败应在 caps 里写明原因');
  const [fc, fb] = await hFail.post('/flow/code/session', { action: 'send', executor: 'claude', cwd: hFail.proj, text: '回退默认工具' });
  assert.equal(fc, 200, fb.error);
  await waitUntil(async () => !(await hFail.get('/flow/code/session', { id: fb.id }))[1].running);
  const failCalls = fs.readFileSync(failLogFile, 'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(!failCalls[0].args.includes('--tools'), '探测失败时绝不能传 --tools');
});

test('思考强度三家都传：Claude --effort、Codex turn/start effort、反重力 thought_level，取值逐家校验', async (t) => {
  const h = setupHarness(t);
  const logs = { FAKE_CLAUDE_LOG: path.join(h.root, 'claude.log'), FAKE_CODEX_LOG: path.join(h.root, 'codex.log'), FAKE_AGY_LOG: path.join(h.root, 'agy.log') };
  const prev = {};
  for (const [k, v] of Object.entries(logs)) { prev[k] = process.env[k]; process.env[k] = v; }
  t.after(() => { for (const k of Object.keys(logs)) { if (prev[k] === undefined) delete process.env[k]; else process.env[k] = prev[k]; } });
  const idle = (id) => waitUntil(async () => { const [, d] = await h.get('/flow/code/session', { id }); return !d.running ? d : null; });
  const readLog = (k) => fs.readFileSync(logs[k], 'utf8').trim().split('\n').map(JSON.parse);

  // 取值逐家校验：Codex 没有 turbo 这种档，Claude 没有 minimal
  const [bad1, eb1] = await h.post('/flow/code/session', { action: 'send', executor: 'codex', cwd: h.proj, text: 'hi', effort: 'turbo' });
  assert.equal(bad1, 400);
  assert.match(eb1.error, /不支持思考强度「turbo」/);
  const [bad2] = await h.post('/flow/code/session', { action: 'send', executor: 'claude', cwd: h.proj, text: 'hi', effort: 'minimal' });
  assert.equal(bad2, 400);

  // Claude：命令行带 --effort，会话记住
  const [c1, b1] = await h.post('/flow/code/session', { action: 'send', executor: 'claude', cwd: h.proj, text: 'hi', effort: 'xhigh' });
  assert.equal(c1, 200, b1.error);
  const d1 = await idle(b1.id);
  assert.equal(d1.effort, 'xhigh');
  const a1 = readLog('FAKE_CLAUDE_LOG')[0].args;
  assert.equal(a1[a1.indexOf('--effort') + 1], 'xhigh');
  // 中途改强度：set 之后下一轮用新值
  const [cs1, bs1] = await h.post('/flow/code/session', { action: 'set', id: b1.id, effort: 'low' });
  assert.equal(cs1, 200, bs1.error);
  const [cs2, bs2] = await h.post('/flow/code/session', { action: 'send', id: b1.id, text: 'again' });
  assert.equal(cs2, 200, bs2.error);
  await idle(b1.id);
  const a2 = readLog('FAKE_CLAUDE_LOG').pop().args;
  assert.equal(a2[a2.indexOf('--effort') + 1], 'low');

  // Codex：turn/start 带 effort
  const [c2, b2] = await h.post('/flow/code/session', { action: 'send', executor: 'codex', cwd: h.proj, text: 'hi', effort: 'minimal' });
  assert.equal(c2, 200, b2.error);
  await idle(b2.id);
  assert.equal(readLog('FAKE_CODEX_LOG')[0].effort, 'minimal');
  // Codex 0.177.3：gpt-6.3-astra 的 persistent、6.x 的 max / ultra 都照传（12-11 实测 codex exec 三档都能跑）
  for (const eff of ['max', 'ultra', 'persistent']) {
    const [cx, bx] = await h.post('/flow/code/session', { action: 'send', executor: 'codex', cwd: h.proj, text: 'hi', model: 'gpt-6.3-astra', effort: eff });
    assert.equal(cx, 200, bx.error);
    await idle(bx.id);
    assert.equal(readLog('FAKE_CODEX_LOG').pop().effort, eff);
  }

  // 反重力：session/set_config_option thought_level；模型不支持的档不打断这一轮，只提示
  const [c3, b3] = await h.post('/flow/code/session', { action: 'send', executor: 'agy', cwd: h.proj, text: 'hi', effort: 'xhigh' });
  assert.equal(c3, 200, b3.error);
  await idle(b3.id);
  const setOpt = readLog('FAKE_AGY_LOG').filter((x) => x.method === 'session/set_config_option');
  assert.deepEqual(setOpt.map((x) => [x.params.configId, x.params.value]), [['thought_level', 'xhigh']]);
  const [c4, b4] = await h.post('/flow/code/session', { action: 'send', executor: 'agy', cwd: h.proj, text: 'hi', effort: 'max' });
  assert.equal(c4, 200, b4.error);
  const d4 = await idle(b4.id);
  assert.ok(d4.msgs.some((m) => m.role === 'sys' && /不支持思考强度「max」/.test(m.text)), '强度设不上要提示');
  assert.ok(d4.msgs.some((m) => m.role === 'assistant'), '强度设不上不能打断这一轮');
});

test('步骤展开：命令输出与后台标记、MCP 输入输出、读取行范围，长输出掐头留尾', async (t) => {
  const h = setupHarness(t);
  const [sc, sb] = await h.post('/flow/code/session', { action: 'send', executor: 'claude', cwd: h.proj, text: '[STEP_OUT]' });
  assert.equal(sc, 200, sb.error);
  const d = await waitUntil(async () => {
    const [, x] = await h.get('/flow/code/session', { id: sb.id });
    return !x.running ? x : null;
  });
  const st = Object.fromEntries(d.turns[0].steps.map((x) => [x.id, x]));
  assert.equal(st.b1.kind, 'run');
  assert.equal(st.b1.background, true);
  assert.equal(st.b1.output, 'started on 3000');
  assert.deepEqual(st.r1.range, { from: 3, to: 6 });
  assert.equal(st.r1.output, undefined, '读取类不存输出（文件内容按需读）');
  assert.equal(st.m1.kind, 'mcp');
  assert.match(st.m1.input, /"q": "vpsc"/);
  assert.equal(st.m1.output, 'found 2');
  assert.ok(st.b2.output.length < 3100, '长输出要截短');
  assert.match(st.b2.output, /中间省略 6200 字/);
  assert.equal(st.b2.outLen, 9000);
  assert.equal(st.b2.background, undefined);
});

test('子代理：步骤挂到发起它的那一步下面，子代理的话不进主对话', async (t) => {
  const h = setupHarness(t);
  const [sc, sb] = await h.post('/flow/code/session', { action: 'send', executor: 'claude', cwd: h.proj, text: '[SUBAGENT]' });
  assert.equal(sc, 200, sb.error);
  const d = await waitUntil(async () => {
    const [, x] = await h.get('/flow/code/session', { id: sb.id });
    return !x.running ? x : null;
  });
  const st = Object.fromEntries(d.turns[0].steps.map((x) => [x.id, x]));
  assert.equal(st.ag1.parent, undefined);
  assert.equal(st.sg1.parent, 'ag1');
  const said = d.msgs.filter((m) => m.role === 'assistant').map((m) => m.text).join('\n');
  assert.doesNotMatch(said, /子代理的自言自语/);
  assert.match(said, /done/);
});

test('/context 的 MCP 工具表：工具 / 服务 / 用量三列和只有服务两种都认，约数和 k 单位也认', (t) => {
  const h = setupHarness(t);
  const P = h.cs._t.parseContextReport;
  assert.deepEqual(P(CONTEXT_SAMPLE_MD).mcpTools, [{ server: 'github', tokens: 600 }]);
  const md = CONTEXT_SAMPLE_MD.replace(/### MCP Tools[\s\S]*$/, '### MCP Tools\n\n| Tool | Server | Tokens |\n| --- | --- | --- |\n| mcp__github__search | github | ~1.2k |\n| mcp__fs__read | fs | 300 tokens |\n');
  assert.deepEqual(P(md).mcpTools, [{ tool: 'mcp__github__search', server: 'github', tokens: 1200 }, { tool: 'mcp__fs__read', server: 'fs', tokens: 300 }]);
  assert.equal(P(CONTEXT_SAMPLE_MD.replace(/### MCP Tools[\s\S]*$/, '')).mcpTools, null);
});

test('§6c 命令清单：会话前空跑探一次、会话报的进缓存、插件变动作废；Codex 读提示词文件、反重力写明原因', async (t) => {
  const h = setupHarness(t);
  // 1. 还没起过会话：空跑探一次（拿到 system/init 就停）
  const [c1, l1] = await h.get('/flow/code/commands', { executor: 'claude', cwd: h.proj });
  assert.equal(c1, 200, l1.error);
  assert.equal(l1.source, 'probe');
  const byName = Object.fromEntries(l1.commands.map((c) => [c.name, c.src]));
  assert.deepEqual(byName, { compact: 'cli', deploy: 'skill', 'superpowers:plan': 'plugin', 'mcp__github__pr': 'mcp' });
  assert.deepEqual(l1.termCommands, ['doctor']);
  assert.deepEqual(l1.plugins, ['superpowers']);
  // 再问一次走缓存
  assert.equal((await h.get('/flow/code/commands', { executor: 'claude', cwd: h.proj }))[1].at, l1.at);

  // 2. 会话里报的清单进缓存，按会话问也拿得到
  const [sc, sb] = await h.post('/flow/code/session', { action: 'send', executor: 'claude', cwd: h.proj, text: '[WRITE_FILE:c.txt]' });
  assert.equal(sc, 200, sb.error);
  const d = await waitUntil(async () => { const [, x] = await h.get('/flow/code/session', { id: sb.id }); return !x.running ? x : null; });
  assert.equal(d.init.commands.length, 4);
  const [, l2] = await h.get('/flow/code/commands', { id: sb.id });
  assert.equal(l2.source, 'session');

  // 3. 插件页装卸后作废
  h.cs.invalidateCommands();
  const [, l3] = await h.get('/flow/code/commands', { executor: 'claude', cwd: h.proj });
  assert.equal(l3.source, 'probe');

  // 4. Codex 没有列命令接口：读 ~/.codex/prompts/*.md，标来自文件
  fs.mkdirSync(path.join(h.home, '.codex', 'prompts'), { recursive: true });
  fs.writeFileSync(path.join(h.home, '.codex', 'prompts', 'ship.md'), '---\ndescription: 发版前检查\n---\n内容');
  const [, l4] = await h.get('/flow/code/commands', { executor: 'codex', cwd: h.proj });
  assert.deepEqual(l4.commands, [{ name: 'prompts:ship', desc: '发版前检查', src: 'file' }]);
  assert.equal(l4.source, 'files');

  // 5. 反重力会话开始后才报：写明原因，不拿别家的凑
  const [, l5] = await h.get('/flow/code/commands', { executor: 'agy', cwd: h.proj });
  assert.deepEqual(l5.commands, []);
  assert.match(l5.why, /会话开始后/);
});

test('图片附件：上传按文件头认格式、发送收进会话目录、三家各自送图、张数不限、排队带图、删会话连图删', async (t) => {
  const h = setupHarness(t);
  const imgLog = path.join(h.root, 'img.json');
  const prev = { log: process.env.FAKE_IMG_LOG, agy: process.env.FAKE_AGY_IMAGE, codex: process.env.FAKE_CODEX_LOG };
  process.env.FAKE_IMG_LOG = imgLog;
  const codexLog = path.join(h.root, 'codex.jsonl');
  process.env.FAKE_CODEX_LOG = codexLog;
  t.after(() => { for (const [k, v] of [['FAKE_IMG_LOG', prev.log], ['FAKE_AGY_IMAGE', prev.agy], ['FAKE_CODEX_LOG', prev.codex]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40, 7)]);
  const upload = (buf, name = 'shot.png') => h.cs.handle('/flow/code/attach', 'POST', new URLSearchParams({ name }), async (o) => (o && o.raw ? buf : {}), 'console');
  const done = (id) => waitUntil(async () => { const [, x] = await h.get('/flow/code/session', { id }); return !x.running ? x : null; });

  // 1. 上传：按文件头认，不是图片拒收；超 5 MB 拒收
  const [u1, a1] = await upload(png);
  assert.equal(u1, 200, a1.error);
  assert.match(a1.aid, /^im-[0-9a-f]{16}$/);
  assert.equal(a1.mime, 'image/png');
  assert.equal((await upload(Buffer.from('not an image')))[0], 400);
  assert.equal((await upload(Buffer.alloc(5 * 1024 * 1024 + 1, 1)))[0], 413);

  // 2. Claude：带图那一轮改用 stream-json 输入，图片块原样到达；消息只记引用；能取回图片
  const [sc, sb] = await h.post('/flow/code/session', { action: 'send', executor: 'claude', cwd: h.proj, text: '看看这张图', images: [a1.aid] });
  assert.equal(sc, 200, sb.error);
  const d1 = await done(sb.id);
  assert.deepEqual(JSON.parse(fs.readFileSync(imgLog, 'utf8')), [{ mt: 'image/png', len: png.toString('base64').length }]);
  const um = d1.msgs.find((m) => m.role === 'user');
  assert.deepEqual(um.images, [{ aid: a1.aid, name: 'shot.png', mime: 'image/png', size: png.length, sha256: crypto.createHash('sha256').update(png).digest('hex') }]);
  assert.ok(!JSON.stringify(d1).includes(png.toString('base64')), '会话里不存图片内容');
  const [gc, gb] = await h.get('/flow/code/attach', { id: sb.id, aid: a1.aid });
  assert.equal(gc, 200, gb.error);
  assert.equal(gb.base64, png.toString('base64'));
  // 用过的 aid 不能再发
  assert.equal((await h.post('/flow/code/session', { action: 'send', id: sb.id, text: '再看', images: [a1.aid] }))[0], 410);
  // 不带图的一轮照旧走纯文本输入
  fs.rmSync(imgLog, { force: true });
  await h.post('/flow/code/session', { action: 'send', id: sb.id, text: '[WRITE_FILE:x.txt]' });
  await done(sb.id);
  assert.equal(fs.existsSync(imgLog), false);

  // 3. 反重力：不看握手报没报图片能力，照发
  const [, a3] = await upload(png);
  const [ac2, ab2] = await h.post('/flow/code/session', { action: 'send', executor: 'agy', cwd: h.proj, text: '看图', images: [a3.aid] });
  assert.equal(ac2, 200, ab2.error);
  await done(ab2.id);
  assert.deepEqual(JSON.parse(fs.readFileSync(imgLog, 'utf8')), [{ mt: 'image/png', len: png.toString('base64').length }]);

  // 4. Codex：图片文件路径作 localImage
  const [, a4] = await upload(png);
  const [cc, cb] = await h.post('/flow/code/session', { action: 'send', executor: 'codex', cwd: h.proj, text: '看图', images: [a4.aid] });
  assert.equal(cc, 200, cb.error);
  await done(cb.id);
  const turnStart = fs.readFileSync(codexLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).at(-1);
  const li = turnStart.input.find((x) => x.type === 'localImage');
  assert.ok(li && fs.existsSync(li.path), '本地图片文件存在');
  assert.ok(li.path.includes(cb.id));

  // 5. 张数不限：一次 8 张都送到
  const ids = [];
  for (let i = 0; i < 8; i++) ids.push((await upload(png))[1].aid);
  const [mc, mb] = await h.post('/flow/code/session', { action: 'send', executor: 'claude', cwd: h.proj, text: '多图', images: ids });
  assert.equal(mc, 200, mb.error);
  await done(mb.id);
  assert.equal(JSON.parse(fs.readFileSync(imgLog, 'utf8')).length, 8);

  // 5b. 还在做时带图：照常排队，出队那一轮图片照样送到；只有图也能发
  const [qc0, qb0] = await h.post('/flow/code/session', { action: 'send', id: sb.id, text: '[SLOW] 慢一点' });
  assert.equal(qc0, 200, qb0.error);
  fs.rmSync(imgLog, { force: true });
  const [, aq] = await upload(png);
  const [qc, qb] = await h.post('/flow/code/session', { action: 'send', id: sb.id, text: '', images: [aq.aid] });
  assert.equal(qc, 200, qb.error);
  assert.equal(qb.queued, true);
  const dq = await waitUntil(async () => { const [, x] = await h.get('/flow/code/session', { id: sb.id }); return !x.running && !(x.queue || []).length && x.msgs.filter((m) => m.role === 'user').length >= 4 ? x : null; });
  const qMsg = dq.msgs.filter((m) => m.role === 'user').at(-1);
  assert.equal(qMsg.text, '（见图片）');
  assert.equal(qMsg.images[0].aid, aq.aid);
  assert.deepEqual(JSON.parse(fs.readFileSync(imgLog, 'utf8')), [{ mt: 'image/png', len: png.toString('base64').length }]);

  // 5c. 排队的带图消息拿回输入框：图片挪回暂存，能再发
  await h.post('/flow/code/session', { action: 'send', id: sb.id, text: '[SLOW] 再慢一点' });
  const [, ar] = await upload(png);
  const [, rq] = await h.post('/flow/code/session', { action: 'send', id: sb.id, text: '拿回来', images: [ar.aid] });
  assert.equal(rq.queued, true);
  const [uc, ub] = await h.post('/flow/code/session', { action: 'unqueue', id: sb.id, qid: rq.qid });
  assert.equal(uc, 200, ub.error);
  assert.deepEqual(ub.images.map((x) => x.aid), [ar.aid]);
  const [sgc, sgb] = await h.get('/flow/code/attach', { aid: ar.aid });
  assert.equal(sgc, 200, sgb.error);
  assert.equal(sgb.base64, png.toString('base64'));
  await done(sb.id);

  // 6. 删会话：图片目录一起删
  const dir = path.join(h.conf, 'code-attach', sb.id);
  assert.ok(fs.existsSync(dir));
  const [dc, db] = await h.post('/flow/code/session', { action: 'delete', id: sb.id });
  assert.equal(dc, 200, db.error);
  await waitUntil(async () => !fs.existsSync(dir));
});

test('UX-C ①b 从此处分叉：独立副本从那一轮的快照检出、Claude 会话文件截断接上、带回原目录、接不上带对话记录、删分叉连副本删；Codex 按轮分叉', async (t) => {
  const h = setupHarness(t);
  const logFile = path.join(h.root, 'claude-fork.log');
  const prevLog = process.env.FAKE_CLAUDE_LOG;
  process.env.FAKE_CLAUDE_LOG = logFile;
  t.after(() => { if (prevLog === undefined) delete process.env.FAKE_CLAUDE_LOG; else process.env.FAKE_CLAUDE_LOG = prevLog; });
  const codeFork = require('../code-fork.js');
  const done = (id) => waitUntil(async () => { const [, d] = await h.get('/flow/code/session', { id }); return !d.running ? d : null; });
  const [c1, b1] = await h.post('/flow/code/session', { action: 'send', executor: 'claude', cwd: h.proj, text: '[WRITE_FILE:a.txt] 第一问' });
  assert.equal(c1, 200, b1.error);
  await done(b1.id);
  await h.post('/flow/code/session', { action: 'send', id: b1.id, text: '[WRITE_FILE:b.txt] 第二问' });
  const src = await done(b1.id);
  assert.equal(src.turns.length, 2);
  assert.deepEqual(src.turns.map((x) => x.fork), ['exact', 'exact']);
  // 假 Claude 不写会话文件：照真 CLI 的样子放一份
  const logDir = path.join(h.home, '.claude', 'projects', codeFork.mangle(src.cwd));
  fs.mkdirSync(logDir, { recursive: true });
  const row = (o) => JSON.stringify({ sessionId: src.sid, cwd: src.cwd, ...o });
  fs.writeFileSync(path.join(logDir, src.sid + '.jsonl'), [
    row({ type: 'user', message: { role: 'user', content: '[WRITE_FILE:a.txt] 第一问' } }),
    row({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '答一' }] } }),
    row({ type: 'user', message: { role: 'user', content: '[WRITE_FILE:b.txt] 第二问' } }),
    row({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '答二' }] } }),
  ].join('\n') + '\n');

  const [cf, fk] = await h.post('/flow/code/session', { action: 'fork', id: b1.id, turn: 1 });
  assert.equal(cf, 200, fk.error);
  assert.notEqual(fk.id, b1.id);
  assert.equal(fk.forkOf.id, b1.id);
  assert.equal(fk.forkOf.turn, 1);
  assert.equal(fk.forkOf.copy, true);
  assert.ok(fk.cwd.startsWith(path.join(h.conf, 'flow', 'code-forks')), fk.cwd);
  assert.match(fk.sid, /^[0-9a-f-]{36}$/);
  assert.equal(fk.turns.length, 1);
  assert.equal(fk.turns[0].canRevert, true, '每轮快照引用复制过来了');
  assert.match(fk.msgs.at(-1).text, /第 1 轮分叉.*独立副本.*对话原样接上/);
  assert.ok(!fk.msgs.some((m) => /第二问/.test(m.text || '')));
  assert.equal(fs.existsSync(path.join(fk.cwd, 'a.txt')), true);
  assert.equal(fs.existsSync(path.join(fk.cwd, 'b.txt')), false, '副本停在第 1 轮结束');
  assert.equal(fs.existsSync(path.join(h.proj, 'b.txt')), true, '原目录不动');
  const newLog = path.join(h.home, '.claude', 'projects', codeFork.mangle(fk.cwd), fk.sid + '.jsonl');
  assert.equal(fs.readFileSync(newLog, 'utf8').trim().split('\n').length, 2);

  // 分叉里接着做：用新会话号续上、在副本里改
  await h.post('/flow/code/session', { action: 'send', id: fk.id, text: '[WRITE_FILE:c.txt] 分叉里改' });
  const fk2 = await done(fk.id);
  const last = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).at(-1);
  assert.equal(last.resumeSid, fk.sid);
  assert.equal(fs.realpathSync(last.cwd), fs.realpathSync(fk.cwd));
  assert.equal(fs.existsSync(path.join(h.proj, 'c.txt')), false);
  assert.equal(fk2.turns.length, 2);

  // 带回原目录：先试一下不落盘，再真带回
  const [, dry] = await h.post('/flow/code/session', { action: 'bring-back', id: fk.id, dryRun: true });
  assert.equal(dry.ok, true);
  assert.deepEqual(dry.files.map((f) => f.path), ['c.txt']);
  assert.equal(fs.existsSync(path.join(h.proj, 'c.txt')), false);
  const [, back] = await h.post('/flow/code/session', { action: 'bring-back', id: fk.id });
  assert.equal(back.ok, true);
  assert.equal(fs.readFileSync(path.join(h.proj, 'c.txt'), 'utf8'), 'written:c.txt\n');
  const [, fk3] = await h.get('/flow/code/session', { id: fk.id });
  assert.ok(fk3.forkOf.broughtAt);
  assert.match(fk3.msgs.at(-1).text, /带回原目录/);
  const [cb] = await h.post('/flow/code/session', { action: 'bring-back', id: b1.id });
  assert.equal(cb, 400, '不是分叉的会话不能带回');

  // 会话文件对不上（比如终端里另聊过）：不原样接，下一句带对话记录
  fs.rmSync(path.join(logDir, src.sid + '.jsonl'));
  const [, fb] = await h.post('/flow/code/session', { action: 'fork', id: b1.id, turn: 2 });
  assert.equal(fb.sid, '');
  assert.match(fb.msgs.at(-1).text, /没能原样接上（.*找不到.*）.*带上前面的对话记录/);
  assert.equal(fs.existsSync(path.join(fb.cwd, 'b.txt')), true);
  await h.post('/flow/code/session', { action: 'send', id: fb.id, text: '接着问' });
  await done(fb.id);
  const carry = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).at(-1);
  assert.equal(carry.resumeSid, '');
  assert.match(carry.prompt, /以下是分叉前的对话记录[\s\S]*第二问[\s\S]*接着问/);

  // 不存在的轮、还没结束不让分叉；删分叉连副本删
  assert.equal((await h.post('/flow/code/session', { action: 'fork', id: b1.id, turn: 9 }))[0], 404);
  const [cd] = await h.post('/flow/code/session', { action: 'delete', id: fk.id });
  assert.equal(cd, 200);
  assert.equal(fs.existsSync(fk.cwd), false);
  assert.equal(fs.existsSync(path.join(h.proj, 'c.txt')), true, '带回的改动留在原目录');

  // Codex：按轮号分叉（每轮记了轮号）
  const [, x1] = await h.post('/flow/code/session', { action: 'send', executor: 'codex', cwd: h.proj, text: 'codex 第一问' });
  const xs = await done(x1.id);
  assert.equal(xs.turns[0].fork, 'exact');
  const [cx, xf] = await h.post('/flow/code/session', { action: 'fork', id: x1.id, turn: 1 });
  assert.equal(cx, 200, xf.error);
  assert.equal(xf.sid, 'codex-fork-codex-thread-001-turn-1');
  assert.match(xf.msgs.at(-1).text, /对话原样接上/);
});

test('定时任务开会话（2a）：git 仓库按存的档、非 git 降成问我、第一轮结束回报一次、节点不在线不留空会话', async (t) => {
  const ctxEvs = [];
  const h = setupHarness(t, {
    onEvent: (ev) => { if (ev.type === 'context' && ev.sessionId) ctxEvs.push(ev.sessionId); },
    getNodes: () => [{ name: 'worker1', online: false, codeSession: true, platform: 'linux', projects: [{ id: 'p1', label: 'P1', path: '/srv/p1' }] }],
  });
  const evs = [];
  h.cs.events.on('sched_turn', (ev) => evs.push(ev));
  const idle = (id) => waitUntil(async () => { const [, d] = await h.get('/flow/code/session', { id }); return !d.running ? d : null; });

  const r = await h.cs.schedOpen({ env: 'local', cwd: h.proj, executor: 'claude', permMode: 'auto', text: '体检一下', title: '每日体检 · 12-10 09:15', sched: 's1' });
  assert.equal(r.permMode, 'auto');
  assert.equal(r.sched, 's1');
  assert.equal(r.permNote, undefined);
  await idle(r.id);
  await waitUntil(() => evs.length === 1);
  assert.deepEqual({ ...evs[0], err: undefined }, { sessionId: r.id, sched: 's1', status: 'completed', err: undefined });
  const [, list] = await h.get('/flow/code/sessions');
  assert.equal(list.list.find((x) => x.id === r.id).sched, 's1');
  await waitUntil(() => ctxEvs.filter((id) => id === r.id).length >= 1);

  // 你在这个会话里接着聊：不再回报给定时任务（等该轮 turnEnded 之后才触发的 /context 事件落定再断言）
  const [c2, b2] = await h.post('/flow/code/session', { action: 'send', id: r.id, text: '再看一眼' });
  assert.equal(c2, 200, b2.error);
  await idle(r.id);
  await waitUntil(() => ctxEvs.filter((id) => id === r.id).length >= 2);
  assert.equal(evs.length, 1);

  // 接口上的 body 标不了 sched
  const [c3, b3] = await h.post('/flow/code/session', { action: 'send', executor: 'claude', cwd: h.proj, text: 'hi', sched: 'fake' });
  assert.equal(c3, 200, b3.error);
  assert.equal(b3.sched, undefined);
  await idle(b3.id);

  // 非 git 目录：自动降成问我，并说明原因
  const plain = path.join(h.home, 'plain');
  fs.mkdirSync(plain);
  const p = await h.cs.schedOpen({ env: 'local', cwd: plain, executor: 'claude', permMode: 'auto', text: '看看', sched: 's2' });
  assert.equal(p.permMode, 'ask');
  assert.match(p.permNote, /不是 git 仓库/);
  await idle(p.id);

  // 节点不在线：先报错，不建空会话
  const before = (await h.get('/flow/code/sessions'))[1].list.length;
  await assert.rejects(h.cs.schedOpen({ env: 'node:worker1', project: 'p1', executor: 'claude', text: 'x', sched: 's3' }), /不在线/);
  assert.equal((await h.get('/flow/code/sessions'))[1].list.length, before);

  assert.equal((await h.cs.schedState(r.id)).running, false);
  assert.equal(await h.cs.schedState('cs-nope'), null);
});

test('N1 Code 补缺口：大文件夹按第一句话进子项目，非 Git 子项目开聊前自动存底，这一轮能恢复原样', async (t) => {
  let projects = [];
  const ensured = [];
  const h = setupHarness(t, {
    autoBase: true,
    nodes: { describe: () => ({ projects }) },
    ensureBase: async (dir) => { // 代替真正的存底（Windows 临时目录在 AppData 里，真存底会被当成受保护位置拒绝）
      ensured.push(dir);
      const run = (...args) => cp.execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
      run('init', '-q'); run('add', '-A');
      run('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'base', '--allow-empty');
      return { hybrid: false };
    },
  });
  const big = path.join(h.home, 'big'), vid = path.join(big, '宣传视频'), web = path.join(big, 'web');
  for (const d of [vid, web]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(vid, 'script.txt'), '第3集脚本\n');
  projects = [{ id: 'big', label: 'big', path: big },
    { id: 'big.v', label: '宣传视频', path: vid, parent: 'big', kind: 'video' },
    { id: 'big.w', label: 'web', path: web, parent: 'big', kind: 'code' }];

  const [c, b] = await h.post('/flow/code/session', { action: 'send', executor: 'claude', cwd: big, text: '[NON_GIT_WRITE] 给第3集降噪' });
  assert.equal(c, 200, b.error);
  const done = await waitUntil(async () => {
    const [, d] = await h.get('/flow/code/session', { id: b.id });
    return !d.running ? d : null;
  });
  assert.equal(fs.realpathSync(done.cwd), fs.realpathSync(vid));
  assert.deepEqual(ensured.map((d) => fs.realpathSync(d)), [fs.realpathSync(vid)], '只给落到的子项目存底');
  assert.equal(done.isGit, true);
  assert.ok(done.msgs.some((m) => m.role === 'sys' && /已在『宣传视频』里处理/.test(m.text)));
  assert.ok(done.msgs.some((m) => m.role === 'sys' && /存了一份底/.test(m.text)));
  assert.ok(fs.existsSync(path.join(vid, 'nongit.txt')));
  const [rc, rr] = await h.post('/flow/code/revert', { action: 'revert-turn', id: b.id, turn: 1 });
  assert.equal(rc, 200, rr.error);
  assert.ok(!fs.existsSync(path.join(vid, 'nongit.txt')), '恢复原样后这一轮新建的文件没了');
  assert.ok(!fs.existsSync(path.join(big, '.git')), '外层大文件夹绝不 git init');

  // 认不出放哪：留在整个文件夹里聊、不存底，说清怎么点名
  const [c2, b2] = await h.post('/flow/code/session', { action: 'send', executor: 'claude', cwd: big, text: '你好' });
  assert.equal(c2, 200, b2.error);
  const d2 = await waitUntil(async () => {
    const [, d] = await h.get('/flow/code/session', { id: b2.id });
    return !d.running ? d : null;
  });
  assert.equal(fs.realpathSync(d2.cwd), fs.realpathSync(big));
  assert.equal(d2.isGit, false);
  assert.ok(d2.msgs.some((m) => m.role === 'sys' && /里有 2 个子项目/.test(m.text)));
  assert.equal(ensured.length, 1);
});

test('回环本机 Code 会话：AI 的 PATH 接上回环自带的 node（和节点共用数据目录；N2 ⑦ 走查）', async (t) => {
  const home = mkTemp(t), conf = mkTemp(t);
  const bin = path.join(conf, 'tools', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'node.exe'), 'x');
  const cs = createCodeSession({ HOME: home, CONF_DIR: conf, bins: {} });
  t.after(() => cs.close?.());
  const env = cs._t.buildExecutorEnv('agy', 'default');
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH');
  const dirs = String(env[key] || '').split(path.delimiter).map((d) => d.toLowerCase());
  assert.equal(dirs.includes(bin.toLowerCase()), process.platform === 'win32', '只在 Windows 上接（回环自带工具只给 Windows）');
});
