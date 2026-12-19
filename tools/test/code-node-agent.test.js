'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const createCodeSession = require('../../remote/code-session.js');
const flowNodes = require('../../remote/flow-nodes.js');
const { agent, transport } = require('../../local/node-agent.js');
const { approvedCodeRunner: createNodeCodeSessions } = require('../../remote/test/fixtures/window.js');
const { codeWindow, windowSigner } = require('../../local/window-sign.js');
const { codeAction } = require('../../remote/window-proof.js');
const { save: saveNodeConfig } = require('../../local/node-config.js');
const { connect } = require('../../remote/test/fixtures/http-wire.js');
const { waitFor } = require('../../remote/test/helpers/wait-for.js');

function mkTemp(t, prefix = 'vpsc-code-agent-') {
  const base = process.env.VPSC_TEST_TMP || os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  const dir = (fs.realpathSync.native || fs.realpathSync)(fs.mkdtempSync(path.join(base, prefix)));
  return dir;
}

function initGitRepo(dir) {
  const run = (...args) => cp.execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  run('init', '-q');
  run('config', 'user.name', 'tester');
  run('config', 'user.email', 'tester@example.com');
  fs.writeFileSync(path.join(dir, 'README.md'), '# node demo\n');
  run('add', 'README.md');
  run('commit', '-qm', 'init');
}

function writeNodeExec(file, body) {
  fs.writeFileSync(file, body);
  return { cmd: process.execPath, args: [file] };
}

const CONTEXT_MD = `# Context Usage

**Tokens:** 12k / 200k (6%)

### Estimated usage by category

| Category | Tokens | Percentage |
| --- | --- | --- |
| System prompt | 3k | 1.5% |
| System tools | 5k | 2.5% |
| Messages | 4k | 2.0% |
`;

// 假 Claude CLI（支持 --help / --version / --tools default / stream-json / 真实 code-perm-mcp 批准 / 持久化 sid 表模拟续接或上下文丢失 / 慢任务）
function makeFakeClaude(dir, { sidStoreFile, invokeLogFile }) {
  return writeNodeExec(path.join(dir, 'fake-claude.js'), `
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const readline = require('node:readline');
const args = process.argv.slice(2);
const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
if (args.includes('--version')) { process.stdout.write('claude 2.1.331\\n'); process.exit(0); }
if (args.includes('--help')) {
  process.stdout.write('  --permission-mode <mode> (default, acceptEdits, auto, plan)\\n  --permission-prompt-tool <tool>\\n');
  process.exit(0);
}
const getArg = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : ''; };
if (getArg('--tools') === 'default') {
  emit({ type: 'system', subtype: 'init', session_id: 'probe', tools: ['Read', 'Write', 'Edit', 'Bash'] });
  setTimeout(() => process.exit(0), 1000);
  return;
}
const prompt = fs.readFileSync(0, 'utf8').trim();
const resumeSid = getArg('--resume');
const permMode = getArg('--permission-mode');
const mcpCfgArg = getArg('--mcp-config');
// 批准桥配置以本轮私有临时文件的路径传入（令牌不进命令行）
const mcpCfgRaw = mcpCfgArg && !mcpCfgArg.trim().startsWith('{') && fs.existsSync(mcpCfgArg) ? fs.readFileSync(mcpCfgArg, 'utf8') : mcpCfgArg;
const sidStore = ${JSON.stringify(sidStoreFile)};
const invokeLog = ${JSON.stringify(invokeLogFile)};

const readSids = () => { try { return JSON.parse(fs.readFileSync(sidStore, 'utf8')); } catch { return {}; } };
const writeSids = (m) => fs.writeFileSync(sidStore, JSON.stringify(m));

if (prompt === '/context') {
  emit({ type: 'result', is_error: false, session_id: resumeSid || 's0', result: ${JSON.stringify(CONTEXT_MD)}, total_cost_usd: 0 });
  process.exit(0);
}

fs.appendFileSync(invokeLog, JSON.stringify({ prompt, resumeSid, permMode, at: Date.now() }) + '\\n');

const sids = readSids();
if (resumeSid && !sids[resumeSid]) {
  emit({ type: 'result', is_error: true, result: 'No conversation found with session ID: ' + resumeSid });
  process.exit(1);
}
const sid = resumeSid || ('cl-sid-' + (Object.keys(sids).length + 1));
sids[sid] = (sids[sid] || 0) + 1;
writeSids(sids);

emit({
  type: 'system', subtype: 'init', session_id: sid, model: 'claude-sonnet-5-5', cwd: process.cwd(),
  tools: ['Read', 'Write', 'Edit', 'Bash', 'TaskCreate', 'TaskUpdate'],
  mcp_servers: [{ name: 'docs', status: 'connected' }],
});

async function askPerm(toolName, input) {
  const cfg = JSON.parse(mcpCfgRaw);
  const srv = cfg.mcpServers.vpsc_perm;
  const child = cp.spawn(srv.command, srv.args, { env: { ...process.env, ...(srv.env || {}) }, stdio: ['pipe', 'pipe', 'pipe'] });
  const rl = readline.createInterface({ input: child.stdout });
  const rpc = (msg) => new Promise((resolve) => {
    rl.once('line', (l) => resolve(JSON.parse(l)));
    child.stdin.write(JSON.stringify(msg) + '\\n');
  });
  await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  const res = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'approve', arguments: { tool_name: toolName, input } } });
  child.kill();
  return JSON.parse(res.result.content[0].text);
}

(async () => {
  if (prompt.includes('[SLOW]')) {
    emit({ type: 'assistant', message: { content: [{ type: 'text', text: '正在慢慢处理...' }] } });
    await new Promise((r) => setTimeout(r, 15000)); // guard:ok 假执行者子进程在 [SLOW] 分支保持存活，供主测试模拟中途断线停机
  }
  if (prompt.includes('[NEED_APPROVE]')) {
    const decision = await askPerm('Bash', { command: 'echo hello-node' });
    emit({ type: 'assistant', message: { content: [{ type: 'text', text: 'APPROVAL:' + decision.behavior }] } });
    emit({ type: 'result', is_error: false, session_id: sid, total_cost_usd: 0.01, usage: { input_tokens: 100, output_tokens: 30 } });
    process.exit(0);
  }
  if (prompt.includes('[WRITE_FILE]')) {
    fs.writeFileSync(path.join(process.cwd(), 'note.txt'), 'written by node\\n');
    emit({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu-1', name: 'Write', input: { file_path: 'note.txt' } }] } });
    emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: 'ok' }] } });
    emit({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu-td', name: 'TaskCreate', input: { subject: '写 note.txt', activeForm: '正在写' } }] } });
    emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu-td', content: 'Task #1 created' }] } });
  }
  emit({ type: 'assistant', message: { content: [{ type: 'text', text: 'CLAUDE_NODE(' + permMode + ',' + sid + ',' + sids[sid] + '):' + prompt }] } });
  emit({ type: 'result', is_error: false, session_id: sid, total_cost_usd: 0.01, usage: { input_tokens: 120, output_tokens: 40 } });
  process.exit(0);
})();
`);
}

// 假反重力 ACP CLI
function makeFakeAgy(dir) {
  return writeNodeExec(path.join(dir, 'fake-agy.js'), `
'use strict';
const readline = require('node:readline');
const args = process.argv.slice(2);
if (args.includes('--version')) { process.stdout.write('agy 1.5.27\\n'); process.exit(0); }
if (args.includes('--help')) { process.stdout.write('  --mode <mode>  (default, accept-edits, auto, plan)\\n'); process.exit(0); }
const rl = readline.createInterface({ input: process.stdin });
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
let mode = 'default';
let sidCounter = 0;
let pendingPerm = null;
rl.on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') return send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentInfo: { name: 'agy', version: '1.5.27' } } });
  if (m.method === 'session/new') {
    const sessionId = 'agy-sid-' + (++sidCounter);
    return send({ jsonrpc: '2.0', id: m.id, result: { sessionId, models: { currentModelId: 'gemini-3' }, modes: { currentModeId: mode, availableModes: [{ id: 'default' }, { id: 'accept-edits' }, { id: 'auto' }, { id: 'plan' }] } } });
  }
  if (m.method === 'session/load') {
    return send({ jsonrpc: '2.0', id: m.id, result: { sessionId: m.params.sessionId, models: { currentModelId: 'gemini-3' }, modes: { currentModeId: mode, availableModes: [{ id: 'default' }, { id: 'accept-edits' }, { id: 'auto' }, { id: 'plan' }] } } });
  }
  if (m.method === 'session/fork') return send({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'agy-fork-' + m.params.sessionId } });
  if (m.method === 'session/set_mode') { mode = m.params.modeId; return send({ jsonrpc: '2.0', id: m.id, result: {} }); }
  if (m.method === 'session/prompt') {
    const txt = m.params.prompt[0]?.text || '';
    if (txt.includes('[NEED_APPROVE]')) {
      pendingPerm = { promptId: m.id, sid: m.params.sessionId, txt };
      return send({ jsonrpc: '2.0', id: 901, method: 'session/request_permission', params: { sessionId: m.params.sessionId, toolCall: { toolCallId: 'tc1', name: 'run_command', kind: 'execute', title: '运行测试', rawInput: { CommandLine: 'npm test' } }, options: [{ optionId: 'allow_1', kind: 'allow_once', name: 'Allow' }, { optionId: 'reject_1', kind: 'reject_once', name: 'Reject' }] } });
    }
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: m.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'AGY_NODE(' + mode + ',' + m.params.sessionId + '):' + txt } } } });
    return send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 80, outputTokens: 20 } } });
  }
  if (m.id === 901 && pendingPerm) {
    const p = pendingPerm; pendingPerm = null;
    const picked = m.result?.outcome?.optionId || 'none';
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: p.sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'AGY_APPROVAL:' + picked } } } });
    return send({ jsonrpc: '2.0', id: p.promptId, result: { stopReason: 'end_turn', usage: { inputTokens: 80, outputTokens: 20 } } });
  }
});
`);
}

// 假 Codex app-server CLI
function makeFakeCodex(dir) {
  return writeNodeExec(path.join(dir, 'fake-codex.js'), `
'use strict';
const readline = require('node:readline');
const args = process.argv.slice(2);
if (args.includes('--help')) { process.stdout.write('codex app-server\\n'); process.exit(0); }
const rl = readline.createInterface({ input: process.stdin });
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
let pending = null;
rl.on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') return send({ jsonrpc: '2.0', id: m.id, result: { tools: ['shell', 'apply_patch'] } });
  if (m.method === 'thread/start') return send({ jsonrpc: '2.0', id: m.id, result: { thread: { id: 'cx-thr-1', model: 'codex-5' } } });
  if (m.method === 'thread/fork') return send(m.params.excludeTurns === true ? { jsonrpc: '2.0', id: m.id, result: { thread: { id: 'cx-fork-' + m.params.threadId + '-' + m.params.lastTurnId } } } : { jsonrpc: '2.0', id: m.id, error: { code: -1, message: 'need excludeTurns' } });
  if (m.method === 'thread/resume') return send({ jsonrpc: '2.0', id: m.id, result: { thread: { id: m.params.threadId, model: 'codex-5' } } });
  if (m.method === 'turn/start') {
    const txt = m.params.input?.[0]?.text || '';
    send({ jsonrpc: '2.0', id: m.id, result: { turn: { id: 't1' } } });
    if (txt.includes('[NEED_APPROVE]')) {
      pending = { threadId: m.params.threadId, txt };
      return send({ jsonrpc: '2.0', id: 801, method: 'item/commandExecution/requestApproval', params: { command: 'ls -la' } });
    }
    send({ jsonrpc: '2.0', method: 'item/completed', params: { item: { id: 'm1', type: 'agentMessage', text: 'CODEX_NODE(' + m.params.approvalPolicy + ',' + m.params.threadId + '):' + txt } } });
    return send({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { status: 'completed' }, usage: { input_tokens: 50, output_tokens: 15 } } });
  }
  if (m.id === 801 && pending) {
    const p = pending; pending = null;
    send({ jsonrpc: '2.0', method: 'item/completed', params: { item: { id: 'm1', type: 'agentMessage', text: 'CODEX_APPROVAL:' + m.result?.decision } } });
    return send({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { status: 'completed' }, usage: { input_tokens: 50, output_tokens: 15 } } });
  }
});
`);
}

async function waitUntil(fn, timeoutMs = 15000, stepMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await fn();
    if (v) return v;
    await delay(stepMs);
  }
  throw new Error('等待超时');
}

async function setupE2E(t) {
  const root = mkTemp(t);
  const ctrlHome = path.join(root, 'ctrl-home');
  const ctrlConf = path.join(root, 'ctrl-conf');
  const nodeDir = path.join(root, 'node-state');
  const nodeHome = path.join(root, 'node-home');
  const projDir = path.join(root, 'proj-demo');
  const binsDir = path.join(root, 'bins');
  for (const d of [ctrlHome, ctrlConf, nodeDir, nodeHome, projDir, binsDir]) fs.mkdirSync(d, { recursive: true });
  initGitRepo(projDir);
  fs.writeFileSync(path.join(projDir, '.env'), 'API_KEY=super-secret-value\n');

  const sidStoreFile = path.join(root, 'claude-sids.json');
  const invokeLogFile = path.join(root, 'claude-invokes.jsonl');
  const fakeBins = {
    claude: makeFakeClaude(binsDir, { sidStoreFile, invokeLogFile }),
    agy: makeFakeAgy(binsDir),
    codex: makeFakeCodex(binsDir),
  };

  saveNodeConfig(nodeDir, {
    enabled: true,
    isolation: 'off',
    name: 'worker-e2e',
    concurrency: 2,
    executors: { codex: { bin: '' }, claude: { bin: '' }, agy: { bin: '' }, opencode: { bin: '' } },
    projects: [{ id: 'demo', label: 'Demo 项目', path: projDir, verify: [], copyIgnored: [], executors: ['claude', 'agy', 'codex'] }],
  });

  const nodes = flowNodes({
    dir: ctrlConf,
    jobs: () => [],
    local: () => ({ name: 'vps', local: true, online: true, projects: [], executors: [] }),
    log: () => {},
    save: () => true,
    beat: () => {},
    finish: async () => {},
    applied: async () => {},
    applySpec: () => ({}),
  });

  const signer = windowSigner(nodeDir);
  const cs = createCodeSession({ HOME: ctrlHome, CONF_DIR: ctrlConf, nodes, codeWindow: codeWindow(nodeDir) });
  const reg = await nodes.register({ action: 'add', name: 'worker-e2e' });

  const srv = http.createServer((req, res) => {
    // 测试里空 poll 立即返回（缩短长轮询等待）
    res.setTimeout = (ms, end) => { if (ms) setImmediate(end); return res; };
    const route = new URL(req.url, 'http://localhost').pathname;
    nodes.http(req, res, route, req.headers['x-vpsc-token'] || '', (a, b) => a === b, false,
      (r, status, body) => { r.writeHead(status, { 'content-type': 'application/json' }); r.end(JSON.stringify(body)); });
  });
  const postToCtrl = transport(reg.token, 17690, { createConnection: () => connect(srv) });

  const workers = [];
  const startWorker = (onReply) => {
    const w = agent({
      dir: nodeDir,
      publicKey: signer.publicKey,
      token: reg.token,
      owner: nodeHome,
      post: onReply ? async (...args) => onReply(await postToCtrl(...args)) : postToCtrl,
      inspect: async () => ({
        claude: { installed: true, loggedIn: true, version: '2.1.331' },
        agy: { installed: true, loggedIn: true, version: '1.5.27' },
        codex: { installed: true, loggedIn: true, version: '0.171.0' },
        opencode: { installed: false, loggedIn: false },
      }),
      selfCheck: async () => [],
      gatewayService: { dir: nodeDir, ensure() {}, status: () => ({ state: 'stopped' }), stop() {}, routes: () => ({}) },
      codeBins: fakeBins,
      codeAcpRetryDelay: 20,
    });
    workers.push(w);
    return w;
  };

  // Windows 红线：先停全部 worker 和 codeSession（等进程真退出），再删临时目录
  t.after(async () => {
    await Promise.allSettled(workers.map((w) => w.stop()));
    await cs.close();
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
  });

  const get = (p, query = {}) => cs.handle(p, 'GET', new URLSearchParams(query), async () => ({}), 'console');
  const post = (p, body = {}) => cs.handle(p, 'POST', new URLSearchParams(), async () => ({
    ...body, windowProof: signer.sign(codeAction('code-request', p, body)),
  }), 'console');

  return { root, nodeDir, nodeHome, projDir, fakeBins, sidStoreFile, invokeLogFile, nodes, cs, startWorker, get, post };
}

test('节点收到取消就中止快照，不等同批的仓库清理，也不再启动执行者', async t => {
  const e = await setupE2E(t);
  const w = e.startWorker(reply => reply.codeCancel?.length ? { ...reply, retainedJobs: [] } : reply);
  await w.step();
  let signal, stoppedBeforePrune;
  t.mock.method(require('../../remote/code-view.js'), 'takeSnapshot', async (cwd, sid, tag, opts) => {
    signal = opts.signal;
    await new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  });
  t.mock.method(require('../../local/node-apply.js'), 'pruneJobs', async () => { stoppedBeforePrune = signal.aborted; });
  const run = t.mock.method(w.codeSessions._t.driver, 'runTurn', async () => ({}));
  // 这里测「先拍再开跑」那条路（执行者拦不住写时）；写闸门那条路（先开跑、快照后台拍）见 remote/test/code-node.test.js
  t.mock.method(w.codeSessions._t.driver, 'gateSupport', () => ({ ok: false }));
  const [code, start] = await e.post('/flow/code/session', {
    action: 'send', env: 'node:worker-e2e', project: 'demo', executor: 'codex', text: '只等快照',
  });
  assert.equal(code, 200, start.error);
  await w.step();
  await waitUntil(() => signal);
  await w.step();
  const [, stopped] = await e.post('/flow/code/session', { action: 'stop', id: start.id });
  assert.equal(stopped.running, false);
  await w.step();
  await Promise.all(w.codeSessions.tasks());
  assert.equal(stoppedBeforePrune, true);
  assert.equal(run.mock.callCount(), 0);
  const [, done] = await e.get('/flow/code/session', { id: start.id });
  assert.equal(done.turns[0].status, 'stopped');
});

test('真实 node-agent 三家执行者（Claude / 反重力 / Codex）端到端收发、批准往返不超时、文件预览与 /context', async (t) => {
  const e = await setupE2E(t);
  const w = e.startWorker();
  await w.step(); // hello + 首次 poll

  // 1. Claude：写文件 + 原生任务清单 + 异步 /context + 续接
  const [c1, b1] = await e.post('/flow/code/session', {
    action: 'send', env: 'node:worker-e2e', project: 'demo', executor: 'claude', permMode: 'auto-edit', text: '[WRITE_FILE] 写一个 note',
  });
  assert.equal(c1, 200, b1.error);
  await w.step(); // 领活
  const d1 = await waitUntil(async () => {
    await w.flush();
    const [, d] = await e.get('/flow/code/session', { id: b1.id });
    return !d.running ? d : null;
  });
  assert.equal(d1.turns[0].status, 'completed');
  assert.equal(d1.sid, 'cl-sid-1');
  assert.ok(d1.todos.length >= 1, '节点上 Claude 原生任务清单应回传');
  assert.ok(d1.turns[0].changedFiles.some((f) => f.path === 'note.txt'), '应识别节点上的改动文件 note.txt');

  // 异步 /context 补录分项
  const d1Ctx = await waitUntil(async () => {
    const [, d] = await e.get('/flow/code/session', { id: b1.id });
    return Array.isArray(d.context?.breakdown) ? d : null;
  });
  assert.equal(d1Ctx.context.breakdownSource, 'cli-estimate');

  // 2. Claude 批准往返（经真实 code-perm-mcp.js，等待 350ms 绝不超时放行）
  await e.post('/flow/code/session', { action: 'send', id: b1.id, permMode: 'ask', text: '[NEED_APPROVE] 跑命令' });
  await w.step();
  const waiting = await waitUntil(async () => {
    await w.flush();
    const [, d] = await e.get('/flow/code/session', { id: b1.id });
    return d.pendingApproval ? d : null;
  });
  await delay(350); // guard:ok 确认真实 code-perm-mcp.js 子进程挂起等待审批期间不会短时间自动超时放行
  const [, stillWaiting] = await e.get('/flow/code/session', { id: b1.id });
  assert.equal(stillWaiting.pendingApproval.aid, waiting.pendingApproval.aid, '未点批准绝不超时放行');

  await e.post('/flow/code/session', { action: 'approve', id: b1.id, aid: waiting.pendingApproval.aid, decision: 'allow' });
  await w.step(); // 节点 poll 带回 codeDecisions
  const d2 = await waitUntil(async () => {
    await w.flush();
    const [, d] = await e.get('/flow/code/session', { id: b1.id });
    return !d.running && d.turns.length === 2 ? d : null;
  });
  assert.ok(d2.msgs.some((m) => m.text.includes('APPROVAL:allow')));

  // 3. 文件列表与文件预览（真实走节点 code-view，且 .env 拒绝 403）
  const stepUntil = async (promise) => {
    let settled = false, value, error;
    promise.then((v) => { settled = true; value = v; }, (err) => { settled = true; error = err; });
    await waitFor(async () => {
      if (settled) return true;
      await w.step();
      await Promise.resolve();
      return settled;
    }, { timeout: 10000, step: 10, message: '等待节点响应请求超时' });
    if (error) throw error;
    return value;
  };
  const [fc, filesRes] = await stepUntil(e.get('/flow/code/files', { id: b1.id }));
  assert.equal(fc, 200);
  assert.ok(filesRes.files.some((f) => f.path === 'note.txt' && f.changed === true));

  const [f1c, f1Res] = await stepUntil(e.get('/flow/code/file', { id: b1.id, path: 'note.txt' }));
  assert.equal(f1c, 200);
  assert.match(f1Res.text, /written by node/);

  const [envCode] = await stepUntil(e.get('/flow/code/file', { id: b1.id, path: '.env' }));
  assert.equal(envCode, 403);

  // 4. 反重力（ACP）在节点上跑 + 批准往返
  const [, bAgy] = await e.post('/flow/code/session', {
    action: 'send', env: 'node:worker-e2e', project: 'demo', executor: 'agy', permMode: 'ask', text: '[NEED_APPROVE] 测反重力',
  });
  await w.step();
  const agyWait = await waitUntil(async () => {
    await w.flush();
    const [, d] = await e.get('/flow/code/session', { id: bAgy.id });
    return d.pendingApproval ? d : null;
  });
  await e.post('/flow/code/session', { action: 'approve', id: bAgy.id, aid: agyWait.pendingApproval.aid, decision: 'allow' });
  await w.step();
  const agyDone = await waitUntil(async () => {
    await w.flush();
    const [, d] = await e.get('/flow/code/session', { id: bAgy.id });
    return !d.running ? d : null;
  });
  assert.ok(agyDone.msgs.some((m) => m.text.includes('AGY_APPROVAL:allow_1')));

  // 5. Codex（app-server）在节点上跑 + 批准往返
  const [, bCx] = await e.post('/flow/code/session', {
    action: 'send', env: 'node:worker-e2e', project: 'demo', executor: 'codex', permMode: 'ask', text: '[NEED_APPROVE] 测 Codex',
  });
  await w.step();
  const cxWait = await waitUntil(async () => {
    await w.flush();
    const [, d] = await e.get('/flow/code/session', { id: bCx.id });
    return d.pendingApproval ? d : null;
  });
  await e.post('/flow/code/session', { action: 'approve', id: bCx.id, aid: cxWait.pendingApproval.aid, decision: 'allow' });
  await w.step();
  const cxDone = await waitUntil(async () => {
    await w.flush();
    const [, d] = await e.get('/flow/code/session', { id: bCx.id });
    return !d.running ? d : null;
  });
  assert.ok(cxDone.msgs.some((m) => m.text.includes('CODEX_APPROVAL:accept')));
});

test('真实 node-agent 掉线重启：sid 仍在续接、sid 丢失报上下文已丢从新对话开始且不重放上一条', async (t) => {
  const e = await setupE2E(t);
  let w = e.startWorker();
  await w.step();

  // 第 1 轮拿到 sid
  const [, b] = await e.post('/flow/code/session', {
    action: 'send', env: 'node:worker-e2e', project: 'demo', executor: 'claude', text: '第1轮建立会话',
  });
  await w.step();
  const d1 = await waitUntil(async () => {
    await w.flush();
    const [, d] = await e.get('/flow/code/session', { id: b.id });
    return !d.running ? d : null;
  });
  assert.equal(d1.sid, 'cl-sid-1');

  // 第 2 轮跑到一半节点崩溃停机
  await e.post('/flow/code/session', { action: 'send', id: b.id, text: '[SLOW] 第2轮中途掉线' });
  await w.step();
  await waitUntil(async () => {
    await w.flush();
    const [, d] = await e.get('/flow/code/session', { id: b.id });
    return d.msgs.some((m) => m.text.includes('正在慢慢处理'));
  });
  await w.stop(); // 模拟节点掉线/重启

  // 节点重启重新连上 -> reconcile 立刻标「节点断开」，历史保留，不重放第 2 轮
  w = e.startWorker();
  await w.step();
  const [, afterCrash] = await e.get('/flow/code/session', { id: b.id });
  assert.equal(afterCrash.status, 'disconnected');
  assert.equal(afterCrash.turns[1].status, 'disconnected');
  assert.equal(afterCrash.sid, 'cl-sid-1');

  // 情况 1：节点 sid 仍在 -> 第 3 轮成功续接 cl-sid-1
  await e.post('/flow/code/session', { action: 'send', id: b.id, text: '第3轮正常续接' });
  await w.step();
  const d3 = await waitUntil(async () => {
    await w.flush();
    const [, d] = await e.get('/flow/code/session', { id: b.id });
    return !d.running && d.turns.length === 3 ? d : null;
  });
  assert.equal(d3.sid, 'cl-sid-1');
  assert.ok(d3.msgs.some((m) => m.text.includes('CLAUDE_NODE(default,cl-sid-1,')));

  // 情况 2：模拟节点上 sid 记录已丢（清空 fake-claude 的 sid 存储）
  fs.writeFileSync(e.sidStoreFile, '{}');
  await e.post('/flow/code/session', { action: 'send', id: b.id, text: '第4轮上下文已丢' });
  await w.step();
  const d4 = await waitUntil(async () => {
    await w.flush();
    const [, d] = await e.get('/flow/code/session', { id: b.id });
    return !d.running && d.turns.length === 4 ? d : null;
  });
  assert.equal(d4.turns[3].status, 'completed');
  assert.equal(d4.turns[3].contextLost, true);
  assert.ok(d4.msgs.some((m) => m.contextLost && m.text === '上下文已丢，从新对话开始'));
  assert.ok(d4.msgs.some((m) => m.text.includes('第4轮上下文已丢')));

  // 校验 fake-claude 调用日志：第 2 轮（[SLOW]）只执行过 1 次，绝未重放
  const calls = fs.readFileSync(e.invokeLogFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(calls.filter((c) => c.prompt.includes('[SLOW]')).length, 1);
});

test('节点侧独立校验：序号去重（重发与重启后均不重跑）、未登记目录 / 编码绕过 / 符号链接越界拒绝', async (t) => {
  const root = mkTemp(t, 'vpsc-code-dedup-');
  const nodeDir = path.join(root, 'node-state');
  const nodeHome = path.join(root, 'node-home');
  const projDir = path.join(root, 'proj-demo');
  const outsideDir = path.join(root, 'outside');
  const binsDir = path.join(root, 'bins');
  for (const d of [nodeDir, nodeHome, projDir, outsideDir, binsDir]) fs.mkdirSync(d, { recursive: true });
  initGitRepo(projDir);

  // 在项目内建一个指向项目外的符号链接子目录
  const escapeLink = path.join(projDir, 'escape-link');
  fs.symlinkSync(outsideDir, escapeLink, process.platform === 'win32' ? 'junction' : 'dir'); // Windows 没有管理员权限建不了目录符号链接，用联接点（和 actions-9 一样）

  const sidStoreFile = path.join(root, 'sids.json');
  const invokeLogFile = path.join(root, 'invokes.jsonl');
  const fakeClaude = makeFakeClaude(binsDir, { sidStoreFile, invokeLogFile });

  const cfg = {
    enabled: true,
    isolation: 'off',
    name: 'worker-sec',
    concurrency: 1,
    executors: { claude: { bin: '' }, agy: { bin: '' }, codex: { bin: '' }, opencode: { bin: '' } },
    projects: [{ id: 'demo', label: 'Demo', path: projDir, verify: [], copyIgnored: [], executors: ['claude'] }],
  };

  const posted = [];
  const openRunner = () => createNodeCodeSessions({
    dir: nodeDir,
    owner: nodeHome,
    post: async (route, body) => { posted.push({ route, body }); return route === 'code-image' ? imgReply(body) : { ok: true }; },
    getConfig: () => cfg,
    codeBins: { claude: fakeClaude },
  });
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40, 5)]);
  let imgReply = (b) => ({ aid: b.aid, base64: png.toString('base64') });

  let runner = openRunner();
  t.after(async () => {
    await runner.stop();
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
  });

  // 1. 同一序号连续领取两次 + 跑完后再领 + 节点重启后再领 -> 全部去重，只执行 1 次
  const spec = {
    sessionId: 'cs1234567890', turnN: 1, seq: 1, project: 'demo', subdir: '',
    executor: 'claude', model: '', effort: '', slot: 'default', permMode: 'ask',
    prompt: '只跑一次', sid: '', expectResume: false, sessionAllows: [], todos: [],
  };
  runner.startTurn(spec, cfg);
  runner.startTurn(spec, cfg); // 运行中重复领取
  await Promise.allSettled(runner.tasks());
  runner.startTurn(spec, cfg); // 结束后重复领取
  await runner.stop();

  // 重启节点运行器（从 code-dedup.json 恢复去重表）
  runner = openRunner();
  runner.startTurn(spec, cfg); // 重启后重复领取
  await Promise.allSettled(runner.tasks());
  const calls = fs.readFileSync(invokeLogFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(calls.length, 1, '同一序号重复领取及重启后绝不能重跑第二遍');

  // 2. 节点侧独立目录与符号链接安全校验
  await assert.rejects(runner._t.resolveProjectDir(cfg, 'unregistered', ''), /项目未登记/);
  await assert.rejects(runner._t.resolveProjectDir(cfg, 'demo', '../outside'), /subdir/);
  await assert.rejects(runner._t.resolveProjectDir(cfg, 'demo', '%2e%2e'), /subdir/);
  await assert.rejects(runner._t.resolveProjectDir(cfg, 'demo', 'escape-link'), /超出已登记项目范围/);

  // 重启后再领同一序号：不重跑，但要补交失败结果，免得控制面一直重发、会话卡在运行中
  assert.ok(posted.some((p) => p.route === 'result' && p.body.turnN === 1 && p.body.status === 'failed' && /不再重跑/.test(p.body.errText)), '去重命中且没有缓存结果时要回失败结果');

  // 3. 节点侧独立拒绝全部放开权限档（不调用 CLI，回一条失败结果）
  runner.startTurn({ ...spec, turnN: 2, seq: 2, permMode: 'bypass' }, cfg);
  await Promise.allSettled(runner.tasks());
  await new Promise((r) => setImmediate(r));
  const calls2 = () => fs.readFileSync(invokeLogFile, 'utf8').trim().split('\n').length;
  assert.equal(calls2(), 1);
  assert.ok(posted.some((p) => p.route === 'result' && p.body.turnN === 2 && p.body.status === 'failed'), '拒收的轮次要回失败结果');

  // 4. 项目没允许的执行者：和派单一样拒绝，不调用 CLI
  runner.startTurn({ ...spec, turnN: 3, seq: 3, executor: 'codex' }, cfg);
  await Promise.allSettled(runner.tasks());
  await new Promise((r) => setImmediate(r));
  assert.equal(calls2(), 1);
  const exFail = posted.find((p) => p.route === 'result' && p.body.turnN === 3);
  assert.equal(exFail?.body.status, 'failed');
  assert.match(exFail.body.errText, /项目未允许这个执行者/);

  // 5. 附图：跑之前照 aid 下载、核对 sha256，图片随提示送进 CLI，跑完删掉临时图
  const crypto = require('node:crypto');
  const im = { aid: 'im-00000000000000a1', name: 'ui.png', mime: 'image/png', size: png.length, sha256: crypto.createHash('sha256').update(png).digest('hex') };
  runner.startTurn({ ...spec, turnN: 4, seq: 4, prompt: '照图改', images: [im] }, cfg);
  await Promise.allSettled(runner.tasks());
  await new Promise((r) => setImmediate(r));
  const req = posted.find((p) => p.route === 'code-image' && p.body.seq === 4);
  assert.deepEqual(req.body, { v: 1, sessionId: spec.sessionId, turnN: 4, seq: 4, aid: im.aid });
  const last = JSON.parse(fs.readFileSync(invokeLogFile, 'utf8').trim().split('\n').at(-1));
  assert.match(last.prompt, /"type":"image"/);
  assert.ok(last.prompt.includes(png.toString('base64')));
  assert.equal(fs.existsSync(path.join(nodeDir, 'code-img', spec.sessionId)), false, '跑完要删临时图');

  // 6. 下载的内容和 sha256 对不上：不调用 CLI，回失败结果写明
  imgReply = (b) => ({ aid: b.aid, base64: Buffer.alloc(png.length, 1).toString('base64') });
  const before = calls2();
  runner.startTurn({ ...spec, turnN: 5, seq: 5, prompt: '照图改', images: [im] }, cfg);
  await Promise.allSettled(runner.tasks());
  await new Promise((r) => setImmediate(r));
  assert.equal(calls2(), before);
  const imgFail = posted.find((p) => p.route === 'result' && p.body.turnN === 5);
  assert.equal(imgFail?.body.status, 'failed');
  assert.match(imgFail.body.errText, /图片下载不完整/);
  assert.equal(fs.existsSync(path.join(nodeDir, 'code-img', spec.sessionId)), false);
});

test('UX-C ①a 节点侧：按轮快照、按轮 / 按文件撤销、回到这里、引用复制清理、独立副本带回、Claude 会话截断分叉、终端只给命令', async (t) => {
  const root = mkTemp(t, 'vpsc-code-snap-');
  const nodeDir = path.join(root, 'node-state');
  const nodeHome = path.join(root, 'node-home');
  const projDir = path.join(root, 'proj-demo');
  const binsDir = path.join(root, 'bins');
  for (const d of [nodeDir, nodeHome, projDir, binsDir]) fs.mkdirSync(d, { recursive: true });
  initGitRepo(projDir);
  const fakeClaude = makeFakeClaude(binsDir, { sidStoreFile: path.join(root, 'sids.json'), invokeLogFile: path.join(root, 'invokes.jsonl') });
  const cfg = {
    enabled: true, isolation: 'off', name: 'worker-snap', concurrency: 1,
    executors: { claude: { bin: '' }, agy: { bin: '' }, codex: { bin: '' }, opencode: { bin: '' } },
    projects: [{ id: 'demo', label: 'Demo', path: projDir, verify: [], copyIgnored: [], executors: ['claude'] }],
  };
  const posted = [];
  const runner = createNodeCodeSessions({
    dir: nodeDir, owner: nodeHome, getConfig: () => cfg, codeBins: { claude: fakeClaude, codex: makeFakeCodex(binsDir), agy: makeFakeAgy(binsDir) },
    post: async (route, body) => { posted.push({ route, body }); return { ok: true }; },
  });
  t.after(async () => {
    await runner.stop();
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
  });
  const git = (...args) => cp.execFileSync('git', args, { cwd: projDir }).toString().trim();
  const sessionId = 'cs' + 'a1b2c3d4e5f6';
  const base = { sessionId, project: 'demo', subdir: '', executor: 'claude', model: '', effort: '', slot: 'default', permMode: 'ask', sid: '', expectResume: false, sessionAllows: [], todos: [] };
  const act = async (req) => {
    const r = await runner.handleRead({ id: 'r' + Math.random().toString(16).slice(2), project: 'demo', sessionId, ...req }, cfg);
    if (!r.ok) throw Object.assign(new Error(r.error), { status: r.status });
    return r.data;
  };
  const turn = async (n, snap) => {
    runner.startTurn({ ...base, turnN: n, seq: n, prompt: '[WRITE_FILE] 第 ' + n + ' 轮', snap }, cfg);
    await Promise.allSettled(runner.tasks());
    return posted.find((p) => p.route === 'result' && p.body.turnN === n).body;
  };

  // 1. 第 1 轮：要了基线 → 节点仓库里建 base / t1-start / t1-end，改动清单按快照算
  const r1 = await turn(1, { base: true });
  assert.equal(r1.status, 'completed');
  assert.equal(r1.snap.isGit, true);
  for (const k of ['base', 'start', 'end']) assert.match(r1.snap[k], /^[0-9a-f]{40}$/);
  assert.deepEqual(r1.changedFiles.map((f) => f.path), ['note.txt']);
  assert.equal(git('rev-parse', `refs/vpsc/code/${sessionId}/t1-end`), r1.snap.end);
  const sess = { baseCommit: r1.snap.base, turns: [{ n: 1, startCommit: r1.snap.start, endCommit: r1.snap.end }], trackedPaths: ['note.txt'] };

  // 2. 按快照看这一轮的差异
  const view = await act({ kind: 'session-view', session: sess, scope: 'turn', turn: 1 });
  assert.deepEqual(view.fileList.map((f) => f.path), ['note.txt']);

  // 3. 按轮撤销：note.txt 退掉
  const rv = await act({ kind: 'revert-turn', session: sess, turn: 1 });
  assert.equal(rv.ok, true);
  assert.equal(fs.existsSync(path.join(projDir, 'note.txt')), false);

  // 4. 第 2 轮接在第 1 轮终点后面；按文件撤销回 revertedFiles
  const r2 = await turn(2, { prev: r1.snap.end });
  assert.equal(r2.snap.base, undefined);
  assert.equal(git('rev-parse', r2.snap.start + '^'), r1.snap.end);
  sess.turns.push({ n: 2, startCommit: r2.snap.start, endCommit: r2.snap.end });
  const rf = await act({ kind: 'revert-file', session: sess, path: 'note.txt', turn: 2 });
  assert.deepEqual(rf.revertedFiles, ['note.txt']);
  assert.equal(fs.existsSync(path.join(projDir, 'note.txt')), false);

  // 5. 回到这里：退回第 2 轮起点（note.txt 那时不在）；正在回复的会话不许动
  fs.writeFileSync(path.join(projDir, 'note.txt'), 'later\n');
  const rs = await act({ kind: 'restore', commit: r2.snap.start });
  assert.ok(rs);
  assert.equal(fs.existsSync(path.join(projDir, 'note.txt')), false);
  await assert.rejects(act({ kind: 'restore', commit: 'f'.repeat(40) }));

  // 6. 引用复制到分叉出的新会话，再按轮 / 整个清理
  const forkSid = 'cs' + 'f0f0f0f0f0f0';
  const cp1 = await act({ kind: 'refs-copy', to: forkSid, turns: [1] });
  assert.equal(cp1.copied, 3);
  assert.equal(git('rev-parse', `refs/vpsc/code/${forkSid}/t1-end`), r1.snap.end);
  assert.equal((await act({ kind: 'refs-clean', turns: [2] })).removed, 2);
  assert.ok((await act({ kind: 'refs-clean', sessionId: forkSid })).removed >= 3);

  // 7. 独立副本：从第 2 轮终点检出到节点数据目录，副本里改的带回原目录
  const forkId = 'cs' + 'b0b0b0b0b0b0';
  const wt = await act({ kind: 'worktree-add', forkId, commit: r2.snap.end });
  assert.equal(wt.cwd, path.join(nodeDir, 'code-forks', forkId));
  assert.equal(fs.readFileSync(path.join(wt.cwd, 'note.txt'), 'utf8'), 'written by node\n');
  fs.writeFileSync(path.join(wt.cwd, 'fork.txt'), 'from fork\n');
  const dry = await act({ kind: 'bring-back', forkId, commit: r2.snap.end, dryRun: true });
  assert.equal(dry.ok, true);
  assert.equal(fs.existsSync(path.join(projDir, 'fork.txt')), false);
  const bb = await act({ kind: 'bring-back', forkId, commit: r2.snap.end });
  assert.equal(bb.ok, true);
  assert.deepEqual(bb.files.map((f) => f.path).sort(), ['fork.txt']);
  assert.equal(fs.readFileSync(path.join(projDir, 'fork.txt'), 'utf8'), 'from fork\n');
  // 副本里的会话读文件读副本
  const rd = await runner.handleRead({ id: 'x1', kind: 'file', project: 'demo', sessionId, forkId, path: 'fork.txt' }, cfg);
  assert.equal(rd.ok, true);
  await act({ kind: 'worktree-remove', forkId });
  assert.equal(fs.existsSync(wt.cwd), false);
  await assert.rejects(act({ kind: 'worktree-add', forkId: '../x', commit: r2.snap.end }), /副本编号无效/);

  // 8. Claude 会话文件截断分叉：对得上才截，换会话号；对不上不写文件
  const projects = path.join(nodeHome, '.claude', 'projects', projDir.replace(/[^a-zA-Z0-9]/g, '-'));
  fs.mkdirSync(projects, { recursive: true });
  const oldSid = 'sid-old-1';
  const rows = [
    { type: 'user', sessionId: oldSid, message: { role: 'user', content: '〔接手〕前情\n\n第一问' } },
    { type: 'assistant', sessionId: oldSid, message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Read', input: {} }] } },
    { type: 'user', sessionId: oldSid, message: { role: 'user', content: [{ type: 'tool_result', content: 'x' }] } },
    { type: 'assistant', sessionId: oldSid, message: { role: 'assistant', content: [{ type: 'text', text: '答一' }] } },
    { type: 'user', sessionId: oldSid, message: { role: 'user', content: [{ type: 'text', text: '第二问' }] } },
    { type: 'assistant', sessionId: oldSid, message: { role: 'assistant', content: [{ type: 'text', text: '答二' }] } },
  ];
  fs.writeFileSync(path.join(projects, oldSid + '.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const fk = await act({ kind: 'fork-claude', slot: 'default', sid: oldSid, texts: ['第一问', '第二问'], keep: 1 });
  assert.equal(fk.ok, true);
  assert.equal(fk.rows, 4);
  const copied = fs.readFileSync(path.join(projects, fk.sid + '.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(copied.every((r) => r.sessionId === fk.sid));
  assert.equal(copied.at(-1).message.content[0].text, '答一');
  const bad = await act({ kind: 'fork-claude', slot: 'default', sid: oldSid, texts: ['别的问题', '第二问'], keep: 1 });
  assert.equal(bad.ok, false);
  assert.match(bad.reason, /对不上/);
  // 分叉的分叉：原会话文件在上一个副本的目录名下（fromForkId），新的放到新副本目录名下
  const f1 = 'cs' + 'c1c1c1c1c1c1', f2 = 'cs' + 'd2d2d2d2d2d2';
  const wt1 = await act({ kind: 'worktree-add', forkId: f1, commit: r2.snap.end });
  const mg = (p) => path.join(nodeHome, '.claude', 'projects', p.replace(/[^a-zA-Z0-9]/g, '-'));
  fs.mkdirSync(mg(wt1.cwd), { recursive: true });
  fs.writeFileSync(path.join(mg(wt1.cwd), 'sid-f1.jsonl'), rows.map((r) => JSON.stringify({ ...r, sessionId: 'sid-f1' })).join('\n') + '\n');
  const ff = await act({ kind: 'fork-claude', slot: 'default', sid: 'sid-f1', texts: ['第一问', '第二问'], keep: 2, fromForkId: f1, forkId: f2 });
  assert.equal(ff.ok, true, ff.reason);
  assert.equal(path.dirname(ff.file), mg(path.join(nodeDir, 'code-forks', f2)));
  await act({ kind: 'worktree-remove', forkId: f1 });

  // 9. 终端互切：不是本机节点不开窗口，只给命令；补回来只读新增的
  const to = await act({ kind: 'term-open', executor: 'claude', slot: 'default', sid: oldSid, permMode: 'ask', window: true });
  assert.equal(to.opened, false);
  assert.match(to.cmd, /claude --resume sid-old-1/);
  fs.appendFileSync(path.join(projects, oldSid + '.jsonl'), JSON.stringify({ type: 'user', sessionId: oldSid, message: { role: 'user', content: '终端里问的' } }) + '\n'
    + JSON.stringify({ type: 'assistant', sessionId: oldSid, message: { role: 'assistant', content: [{ type: 'text', text: '终端里答的' }, { type: 'tool_use', name: 'Bash', input: {} }] } }) + '\n');
  const ti = await act({ kind: 'term-import', slot: 'default', sid: oldSid, offset: to.offset });
  assert.deepEqual(ti.rows.map((r) => r.role + ':' + r.text), ['user:终端里问的', 'assistant:终端里答的', 'tool:Bash']);
  await assert.rejects(act({ kind: 'term-open', executor: 'codex', sid: oldSid }), /没有终端互切/);
  await assert.rejects(act({ kind: 'nope' }), /未知读取类型/);

  // 10. Codex 按轮分叉（thread/fork + lastTurnId）、反重力整份复制（session/fork）；Codex 没轮号不分
  assert.deepEqual(await act({ kind: 'fork-session', executor: 'codex', sid: 'thr-9', turnId: 'turn-3' }), { sid: 'cx-fork-thr-9-turn-3' });
  assert.deepEqual(await act({ kind: 'fork-session', executor: 'agy', sid: 'agy-sid-7' }), { sid: 'agy-fork-agy-sid-7' });
  await assert.rejects(act({ kind: 'fork-session', executor: 'codex', sid: 'thr-9' }), /没记下轮号/);
});

test('S1 v3 节点无台账安全撤回（prepare / apply / inspect / undo）与分叉子目录符号链接越界 403', async (t) => {
  const codeView = require('../../remote/code-view.js');
  const root = mkTemp(t, 'vpsc-node-s1v3-');
  const nodeDir = path.join(root, 'node-state');
  const nodeHome = path.join(root, 'node-home');
  const projDir = path.join(root, 'proj-demo');
  const outsideDir = path.join(root, 'outside');
  for (const d of [nodeDir, nodeHome, projDir, outsideDir]) fs.mkdirSync(d, { recursive: true });
  initGitRepo(projDir);
  const cfg = {
    enabled: true, isolation: 'off', name: 'worker-v3', concurrency: 1,
    executors: { claude: { bin: '' }, agy: { bin: '' }, codex: { bin: '' }, opencode: { bin: '' } },
    projects: [{ id: 'demo', label: 'Demo', path: projDir, verify: [], copyIgnored: [], executors: ['claude'] }],
  };
  const runner = createNodeCodeSessions({ dir: nodeDir, owner: nodeHome, getConfig: () => cfg, post: async () => ({ ok: true }) });
  t.after(async () => {
    await runner.stop();
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
  });
  const sessionId = 'cs12345678-1234-4234-8234-1234567890ab';
  const act = async (req) => {
    const r = await runner.handleRead({ id: 'r' + Math.random().toString(16).slice(2), project: 'demo', sessionId, ...req }, cfg);
    if (!r.ok) throw Object.assign(new Error(r.error), { status: r.status, data: r.data });
    return r.data;
  };

  const base = await codeView.takeSnapshot(projDir, sessionId, 'base');
  const t1s = await codeView.takeSnapshot(projDir, sessionId, 't1-start', { parentCommit: base.commit });
  fs.writeFileSync(path.join(projDir, 'README.md'), '# edited turn1\n');
  fs.writeFileSync(path.join(projDir, 'created.txt'), 'turn1-new\n');
  const t1e = await codeView.takeSnapshot(projDir, sessionId, 't1-end', { parentCommit: t1s.commit });
  const sess = { baseCommit: base.commit, turns: [{ n: 1, startCommit: t1s.commit, endCommit: t1e.commit }], trackedPaths: ['README.md', 'created.txt'] };

  // 1. 预览 → 准备（拍临时存底不写盘）→ 核对（全在原状）→ 应用 → 核对（全在目标）→ 找回
  const prev = await act({ kind: 'rewind-preview', session: sess, turn: 1 });
  assert.deepEqual(prev.files.map((f) => f.path).sort(), ['README.md', 'created.txt']);
  assert.equal(prev.conflicts.length, 0);

  const prep = await act({ kind: 'rewind-prepare', session: sess, turn: 1 });
  assert.equal(prep.action, 'rewind-prepare');
  assert.equal(prep.items.length, 2);
  assert.match(prep.undoCommit, /^[0-9a-f]{40}$/);
  assert.equal(fs.readFileSync(path.join(projDir, 'README.md'), 'utf8'), '# edited turn1\n', 'prepare 阶段不动工作区');

  const ins1 = await act({ kind: 'rewind-inspect', realCwd: prep.realCwd, paths: ['README.md', 'created.txt'] });
  assert.equal(ins1.states['README.md'].oid, prep.items.find((i) => i.path === 'README.md').expectedState.oid);

  const app = await act({
    kind: 'rewind-apply', targetCommit: prep.targetCommit, undoCommit: prep.undoCommit,
    tempTag: prep.tempTag, realCwd: prep.realCwd, items: prep.items,
  });
  assert.equal(app.action, 'rewind-apply');
  assert.equal(app.files.length, 2);
  assert.equal(fs.readFileSync(path.join(projDir, 'README.md'), 'utf8'), '# node demo\n');
  assert.equal(fs.existsSync(path.join(projDir, 'created.txt')), false);
  assert.equal(fs.existsSync(path.join(nodeDir, 'code-rewind-ops.json')), false, '节点不创建台账文件');

  const ins2 = await act({ kind: 'rewind-inspect', realCwd: prep.realCwd, paths: ['README.md', 'created.txt'] });
  assert.equal(ins2.states['created.txt'].type, 'absent');

  await act({ kind: 'rewind-ref-promote', tempTag: prep.tempTag, commit: prep.undoCommit });
  const undoRec = {
    at: Date.now(), commit: prep.undoCommit, files: ['README.md', 'created.txt'],
    after: app.after, before: app.before, sessionId, realCwd: prep.realCwd,
    project: 'demo', subdir: '', forkId: '',
  };
  const uRes = await act({ kind: 'rewind-undo', undo: undoRec });
  assert.equal(uRes.files.length, 2);
  assert.equal(fs.readFileSync(path.join(projDir, 'README.md'), 'utf8'), '# edited turn1\n');
  assert.equal(fs.readFileSync(path.join(projDir, 'created.txt'), 'utf8'), 'turn1-new\n');

  // 2. 分叉副本子目录指向副本外（符号链接 / 联接）返回 403
  const forkId = 'csf0f0f0f0f0f0';
  const wt = await act({ kind: 'worktree-add', forkId, commit: t1e.commit });
  fs.symlinkSync(outsideDir, path.join(wt.cwd, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  fs.writeFileSync(path.join(projDir, 'escape-real.txt'), 'ok\n');
  fs.mkdirSync(path.join(projDir, 'escape'), { recursive: true });
  await assert.rejects(
    act({ kind: 'rewind-preview', forkId, subdir: 'escape', session: sess, turn: 1 }),
    (err) => err && err.status === 403,
  );
  await act({ kind: 'worktree-remove', forkId });
});
