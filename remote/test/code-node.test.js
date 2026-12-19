'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const createCodeSession = require('../code-session.js');
const codeDriver = require('../code-driver.js');
const flowNodes = require('../flow-nodes.js');
const proto = require('../node-proto.js');
const { connect } = require('./fixtures/http-wire.js');

function mkTemp(t, prefix = 'vpsc-code-node-') {
  const base = process.env.VPSC_TEST_TMP || os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(base, prefix)));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 }));
  return dir;
}

function setupControlPlane(t, opts = {}) {
  const root = mkTemp(t);
  const phoneId = 'rp_aaaaaaaaaaaa', phones = new Set([phoneId]);
  const home = path.join(root, 'home');
  const conf = path.join(root, 'conf');
  const proj = path.join(home, 'local-proj');
  fs.mkdirSync(proj, { recursive: true });
  fs.mkdirSync(conf, { recursive: true });

  let now = Date.now();
  const clock = () => now;
  const advance = (ms) => { now += ms; };

  const nodes = flowNodes({
    dir: conf,
    jobs: () => [],
    local: () => ({ name: 'vps', local: true, online: true, projects: [], executors: [] }),
    log: () => {},
    save: () => true,
    beat: () => {},
    finish: async () => {},
    applied: async () => {},
    applySpec: () => ({}),
    now: clock,
  });

  const pushedEvents = [];
  const openCs = () => createCodeSession({
    HOME: home,
    CONF_DIR: conf,
    nodes,
    isPhonePaired: id => phones.has(id),
    onEvent: (ev) => pushedEvents.push(ev),
    sideChatAsk: async ({ q, context }) => ({ answer: 'SIDE:' + q + '|CTX:' + (context ? 'yes' : 'no'), model: 'light-1', cost: 0 }),
    now: clock,
    ...opts,
  });

  let cs = openCs();
  // Windows 红线：t.after 注册在 mkTemp 之后，node:test 按 LIFO 还是 FIFO? 按注册顺序！
  // 先关会话再删目录，所以用独立清理钩子保证关闭完成
  const cleanup = async () => { await cs.close(); };

  const get = (p, query = {}, source = 'console') =>
    cs.handle(p, 'GET', new URLSearchParams(query), async () => ({}), source);
  const post = (p, body = {}, source = 'console') =>
    cs.handle(p, 'POST', new URLSearchParams(), async () => body, source, { phoneId });

  async function registerNode(name, { codeSession = true, codeImages = false, projects, executors, codeCaps, platform = 'linux', extra = {} } = {}) {
    const reg = await nodes.register({ action: 'add', name });
    const helloBody = {
      v: 1,
      node: name,
      version: 'v22.12.0',
      platform,
      concurrency: 2,
      requiresApproval: false,
      ...(codeSession && { codeSession: true }),
      ...(codeImages && { codeImages: true }),
      ...(codeCaps && { codeCaps }),
      ...extra,
      executors: executors || [{ id: 'claude' }, { id: 'agy' }, { id: 'codex' }],
      projects: projects || [{ id: 'demo', label: 'Demo 项目', path: '/srv/demo' }],
    };
    const welcome = await nodes.handle(name, '/node/hello', helloBody);
    return { name, token: reg.token, welcome };
  }

  const nodePost = (name, route, body, wait = null) =>
    nodes.handle(name, '/node/' + route, { v: 1, ...body }, wait);

  const restartCs = async () => {
    await cs.close();
    cs = openCs();
    return cs;
  };

  return {
    root, home, conf, proj, nodes, pushedEvents, phones, phoneId,
    get cs() { return cs; },
    get, post, registerNode, nodePost, advance, clock, restartCs, cleanup,
  };
}

test('逐单节点的 Code 创建、发送与审批都要窗口确认，转发的签名覆盖最终指令', async t => {
  const { codeWindow, windowSigner } = require('../../local/window-sign.js');
  const { acceptAction } = require('../../local/node-approval.js');
  const { codeAction } = require('../window-proof.js');
  const dir = mkTemp(t), signer = windowSigner(dir);
  const h = setupControlPlane(t, { codeWindow: codeWindow(dir) });
  t.after(() => h.cleanup());
  await h.registerNode('win', { platform: 'win32', extra: { requiresApproval: true } });
  const p = '/flow/code/session';
  const sign = b => ({ ...b, windowProof: signer.sign(codeAction('code-request', p, b)) });
  const create = { action: 'create', env: 'node:win', project: 'demo', executor: 'claude', permMode: 'ask' };
  assert.equal((await h.post(p, create))[0], 403);
  assert.equal((await h.post(p, { ...sign(create), permMode: 'auto' }))[0], 403);
  const [status, session] = await h.post(p, sign(create));
  assert.equal(status, 200);
  const id = session.id, send = { action: 'send', id, text: '先看一下' };
  assert.equal((await h.post(p, send))[0], 403);
  const fromWindow = sign(send);
  assert.equal((await h.post(p, fromWindow))[0], 200);
  assert.equal((await h.post(p, fromWindow))[0], 403);
  const [turn] = (await h.nodePost('win', 'poll', { running: [] })).codeTurns;
  const verify = (kind, value) => acceptAction(dir, signer.publicKey, codeAction(kind, 'win', value), value.windowProof);
  assert.throws(() => verify('code-turn', { ...turn, prompt: '改成任意命令' }), /签名/);
  verify('code-turn', turn);
  const run = { sessionId: id, turnN: turn.turnN, seq: turn.seq };
  const aid = 'ap-window-1', qid = 'qa-window-1';
  const decision = async (b, waitingId) => {
    assert.equal((await h.post(p, b))[0], 403);
    assert.equal((await h.post(p, sign(b)))[0], 200);
    const poll = await h.nodePost('win', 'poll', { running: [], codeRunning: [{ ...run, waitingId }] });
    const item = poll.codeDecisions.find(d => d.id === waitingId);
    assert.ok(item?.windowProof);
    assert.throws(() => verify('code-decision', { ...item, seq: 99 }), /签名/);
    verify('code-decision', item);
    return item;
  };
  await h.nodePost('win', 'events', { ...run, kind: 'code', items: [
    { evSeq: 1, at: h.clock(), op: 'approval', approval: { aid, turnN: 1, tool: 'Bash', kind: 'execute',
      title: 'npm test', detail: 'npm test', command: 'npm test', options: ['allow', 'reject'], createdAt: h.clock() } },
  ] });
  assert.equal((await decision({ action: 'approve', id, aid, decision: 'allow' }, aid)).decision, 'allow');
  await h.nodePost('win', 'events', { ...run, kind: 'code', items: [
    { evSeq: 2, at: h.clock(), op: 'approval_done', aid },
    { evSeq: 3, at: h.clock(), op: 'question', question: { qid, turnN: 1, createdAt: h.clock(),
      questions: [{ id: 'q', header: '选项', question: '哪一种？', multiSelect: false, options: [{ label: 'A', description: '快' }] }] } },
  ] });
  assert.deepEqual((await decision({ action: 'answer', id, qid, answers: { q: 'A' } }, qid)).answers, { q: 'A' });
});

test('窗口即时操作的防重放记录十分钟后清掉，开跑批准记录留三天，坏行丢弃，总条数有上限', t => {
  const { windowSigner } = require('../../local/window-sign.js');
  const { acceptAction, NONCE_MAX } = require('../../local/node-approval.js');
  const { codeAction } = require('../window-proof.js');
  const dir = mkTemp(t), signer = windowSigner(dir), file = path.join(dir, 'code-request-nonces.json');
  const act = codeAction('code-request', '/flow/code/session', { action: 'send', id: 'cs1', text: '看看' });
  const now = Date.now(), first = signer.sign(act);
  acceptAction(dir, signer.publicKey, act, first, now);
  assert.throws(() => acceptAction(dir, signer.publicKey, act, first, now + 1000), /重放/);
  fs.writeFileSync(file, JSON.stringify({ stale: { at: now - 11 * 60e3, action: 'code-request' },
    approve: { at: now - 2 * 864e5, hash: 'h', attempt: 1, count: 1 }, bad: { at: 'x' }, fresh: { at: now - 60e3, action: 'code-request' } }));
  const second = signer.sign(act);
  acceptAction(dir, signer.publicKey, act, second, now);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8'))).sort(), ['approve', 'fresh', second.nonce].sort());
  fs.writeFileSync(file, JSON.stringify(Object.fromEntries(Array.from({ length: NONCE_MAX }, (_, i) => ['n' + i, { at: now, action: 'code-request' }]))));
  assert.throws(() => acceptAction(dir, signer.publicKey, act, signer.sign(act), now), /过多/);
});

test('逐单节点的 Code 会话里，已配对手机的追问和拒绝由控制面按同一绑定签名，未配对手机仍被拦', async t => {
  const { codeWindow, windowSigner } = require('../../local/window-sign.js');
  const { acceptAction } = require('../../local/node-approval.js');
  const { codeAction } = require('../window-proof.js');
  const dir = mkTemp(t), signer = windowSigner(dir);
  const h = setupControlPlane(t, { codeWindow: codeWindow(dir) });
  t.after(() => h.cleanup());
  await h.registerNode('win', { platform: 'win32', extra: { requiresApproval: true } });
  const p = '/flow/code/session';
  const sign = b => ({ ...b, windowProof: signer.sign(codeAction('code-request', p, b)) });
  const [, session] = await h.post(p, sign({ action: 'create', env: 'node:win', project: 'demo', executor: 'claude', permMode: 'ask' }));
  const id = session.id, send = { action: 'send', id, text: '手机上追问一句' };
  h.phones.delete(h.phoneId);
  assert.equal((await h.post(p, send, 'phone'))[0], 403);
  h.phones.add(h.phoneId);
  const [status, sent] = await h.post(p, send, 'phone');
  assert.equal(status, 200, sent.error);
  const [turn] = (await h.nodePost('win', 'poll', { running: [] })).codeTurns;
  const verify = (kind, value) => acceptAction(dir, signer.publicKey, codeAction(kind, 'win', value), value.windowProof);
  assert.equal(turn.sessionId, id);
  assert.throws(() => verify('code-turn', { ...turn, permMode: 'bypass' }), /签名/);
  verify('code-turn', turn);
  const run = { sessionId: id, turnN: turn.turnN, seq: turn.seq }, aid = 'ap-phone-1';
  await h.nodePost('win', 'events', { ...run, kind: 'code', items: [
    { evSeq: 1, at: h.clock(), op: 'approval', approval: { aid, turnN: 1, tool: 'Bash', kind: 'execute',
      title: 'npm test', detail: 'npm test', command: 'npm test', options: ['allow', 'reject'], createdAt: h.clock() } },
  ] });
  assert.equal((await h.post(p, { action: 'approve', id, aid, decision: 'reject', reason: '先别跑' }, 'phone'))[0], 200);
  const poll = await h.nodePost('win', 'poll', { running: [], codeRunning: [{ ...run, waitingId: aid }] });
  const item = poll.codeDecisions.find(d => d.id === aid);
  assert.equal(item.decision, 'reject');
  assert.throws(() => verify('code-decision', { ...item, decision: 'allow' }), /签名/);
  verify('code-decision', item);
});

test('节点会话一轮收发、流式事件去重、任务清单、/context 分项、续接与停止', async (t) => {
  const h = setupControlPlane(t);
  t.after(() => h.cleanup());

  assert.ok(codeDriver.DRIVERS.claude);
  assert.equal(codeDriver.isSessionMissingError('No conversation found with session ID: x'), true);

  await h.registerNode('win-node', {
    platform: 'win32',
    codeCaps: {
      claude: {
        available: true,
        nativeTodos: true,
        defaultToolsCount: 7,
        permModes: {
          ask: { supported: true, native: 'default', label: '问我', approvalVia: 'permission-prompt-tool' },
          'auto-edit': { supported: true, native: 'acceptEdits', label: '自动改文件', approvalVia: 'permission-prompt-tool' },
          auto: { supported: true, native: 'auto', label: '自动', approvalVia: 'permission-prompt-tool' },
          plan: { supported: true, native: 'plan', label: '计划' },
        },
      },
      agy: {
        available: true,
        permModes: {
          ask: { supported: true, native: 'default', label: '问我', approvalVia: 'acp' },
          'auto-edit': { supported: true, native: 'accept-edits', label: '自动改文件', approvalVia: 'acp' },
          auto: { supported: false, native: 'auto', label: '自动', why: '节点 agy 版本 1.5.25 不支持 auto' },
          plan: { supported: true, native: 'plan', label: '计划' },
        },
      },
      codex: { available: false, unavailableReason: '节点未安装 Codex', permModes: {} },
    },
  });
  await h.registerNode('old-node', { codeSession: false });

  // 1. /flow/code/envs 列出节点和在线状态：新节点 supported=true，旧节点 supported=false
  const [ec, envs] = await h.get('/flow/code/envs');
  assert.equal(ec, 200);
  const winEnv = envs.list.find((x) => x.id === 'node:win-node');
  const oldEnv = envs.list.find((x) => x.id === 'node:old-node');
  assert.equal(winEnv.supported, true);
  assert.equal(winEnv.online, true);
  assert.equal(winEnv.codeSession, true);
  assert.deepEqual(winEnv.projects, [{ id: 'demo', label: 'Demo 项目', path: '/srv/demo' }]);
  assert.equal(oldEnv.supported, false);
  assert.match(oldEnv.unsupportedReason, /版本太旧/);

  // 旧节点建会话报 501
  const [oldCode, oldRes] = await h.post('/flow/code/session', { action: 'create', env: 'node:old-node', project: 'demo', executor: 'claude' });
  assert.equal(oldCode, 501);
  assert.equal(oldRes.code, 'NODE_CODE_UNSUPPORTED');

  // 2. /flow/code/caps?env=node:win-node 透出节点三家能力与权限档
  const [cc, caps] = await h.get('/flow/code/caps', { env: 'node:win-node' });
  assert.equal(cc, 200);
  assert.equal(caps.env, 'node:win-node');
  assert.equal(caps.executors.find((e) => e.id === 'agy').permModes.auto.supported, false);
  // 节点不支持的权限档（agy auto）建会话报 400 不偷换
  const [badModeCode, badModeRes] = await h.post('/flow/code/session', {
    action: 'create', env: 'node:win-node', project: 'demo', executor: 'agy', permMode: 'auto',
  });
  assert.equal(badModeCode, 400);
  assert.equal(badModeRes.code, 'PERM_MODE_UNSUPPORTED');

  // 3. 在节点上开会话并发第一轮
  const [sc1, brief1] = await h.post('/flow/code/session', {
    action: 'send', env: 'node:win-node', project: 'demo', executor: 'claude', permMode: 'ask', text: '帮我改 README',
  });
  assert.equal(sc1, 200);
  assert.equal(brief1.env, 'node:win-node');
  assert.equal(brief1.node, 'win-node');
  assert.equal(brief1.project, 'demo');
  assert.equal(brief1.running, true);

  // 节点 poll 领活
  const poll1 = await h.nodePost('win-node', 'poll', { running: [] });
  assert.equal(poll1.codeTurns.length, 1);
  const spec1 = poll1.codeTurns[0];
  assert.equal(spec1.sessionId, brief1.id);
  assert.equal(spec1.turnN, 1);
  assert.equal(spec1.seq, 1);
  assert.equal(spec1.expectResume, false);
  assert.equal(spec1.project, 'demo');

  // 节点边跑边经 /node/events 回事件（故意重发同一批验证 evSeq 去重）
  const evBatch = {
    kind: 'code',
    sessionId: brief1.id,
    turnN: 1,
    seq: 1,
    items: [
      { evSeq: 1, at: h.clock(), op: 'sid', sid: 'claude-node-sid-1' },
      { evSeq: 2, at: h.clock(), op: 'model', model: 'claude-sonnet-5-5' },
      { evSeq: 3, at: h.clock(), op: 'init', init: { tools: ['Read', 'Edit'], mcpServers: [{ name: 'github', status: 'connected', ok: true }], skills: [{ name: 'deploy' }], commands: [{ name: 'compact', src: 'cli' }, { name: 'deploy', src: 'skill' }], termCommands: ['doctor'], plugins: ['superpowers'] } },
      { evSeq: 4, at: h.clock(), op: 'activity', state: 'thinking', label: '思考中' },
      { evSeq: 5, at: h.clock(), op: 'step_start', step: { id: 'st-1', toolName: 'Edit', file: 'README.md', title: 'Edit' } },
      { evSeq: 6, at: h.clock(), op: 'step_end', stepId: 'st-1', status: 'done' },
      { evSeq: 7, at: h.clock(), op: 'todos', todos: [{ id: '1', subject: '改 README', activeForm: '正在改 README', status: 'completed' }] },
      { evSeq: 8, at: h.clock(), op: 'text', text: '已修改 README.md', model: 'claude-sonnet-5-5' },
      { evSeq: 9, at: h.clock(), op: 'context', patch: { ctx: 4200, ctxMax: 200000, ctxUpdatedAt: h.clock() } },
    ],
  };
  await h.nodePost('win-node', 'events', evBatch);
  await h.nodePost('win-node', 'events', evBatch); // 重复批次不产生重复消息和步骤

  // 控制面详情与 /flow/code/events 界面视角与本机一致
  const [dc1, detail1] = await h.get('/flow/code/session', { id: brief1.id });
  assert.equal(dc1, 200);
  assert.equal(detail1.msgs.filter((m) => m.role === 'assistant').length, 1);
  assert.equal(detail1.turns[0].steps.length, 1);
  assert.equal(detail1.todos.length, 1);
  assert.equal(detail1.init.mcpServers[0].name, 'github');
  // §6c：节点报的命令清单照收，按会话问 / 命令清单也拿得到
  assert.deepEqual(detail1.init.commands.map((c) => c.name), ['compact', 'deploy']);
  assert.deepEqual(detail1.init.termCommands, ['doctor']);
  const [, cmdRes] = await h.get('/flow/code/commands', { id: brief1.id });
  assert.equal(cmdRes.source, 'session');
  assert.deepEqual(cmdRes.commands.map((c) => c.src), ['cli', 'skill']);
  // 协议：来源只认五种，名字超长拒收
  const proto = require('../node-proto.js');
  const ev = (init) => ({ v: proto.V, kind: 'code', sessionId: 'cs-aaaaaaaa', turnN: 1, seq: 1, items: [{ evSeq: 1, at: 1, op: 'init', init: { tools: [], mcpServers: [], skills: [], ...init } }] });
  proto.checkCodeEvents(ev({ commands: [{ name: 'x', desc: 'd', src: 'plugin' }], termCommands: ['doctor'], plugins: ['sp'] }));
  assert.throws(() => proto.checkCodeEvents(ev({ commands: [{ name: 'x', src: 'web' }] })), /src 字段无效/);
  assert.throws(() => proto.checkCodeEvents(ev({ termCommands: ['x'.repeat(121)] })), /termCommands 字段无效/);
  const [evCode, evRes] = await h.get('/flow/code/events', { id: brief1.id, after: '0' });
  assert.equal(evCode, 200);
  assert.ok(evRes.events.some((e) => e.type === 'todos'));
  assert.ok(evRes.events.some((e) => e.type === 'context'));

  // 节点经 /node/result 收尾，再经 /node/code-context 异步补录分项
  await h.nodePost('win-node', 'result', {
    kind: 'code',
    sessionId: brief1.id,
    turnN: 1,
    seq: 1,
    status: 'completed',
    sid: 'claude-node-sid-1',
    model: 'claude-sonnet-5-5',
    cost: 0.02,
    tok: { in: 1000, out: 200, cached: 300 },
    changedFiles: [{ st: 'M', path: 'README.md', add: 3, del: 1, bin: false }],
  });
  await h.nodePost('win-node', 'code-context', {
    sessionId: brief1.id,
    turnN: 1,
    seq: 1,
    sid: 'claude-node-sid-1',
    patch: {
      ctxBreakdown: [
        { id: 'systemPrompt', label: '系统提示词', tokens: 3200, pct: 1.6 },
        { id: 'messages', label: '消息', tokens: 1000, pct: 0.5 },
      ],
      ctxBreakdownSource: 'cli-estimate',
      ctxBreakdownReason: null,
      ctxUpdatedAt: h.clock(),
    },
  });

  const [, after1] = await h.get('/flow/code/session', { id: brief1.id });
  assert.equal(after1.running, false);
  assert.equal(after1.status, 'idle');
  assert.equal(after1.sid, 'claude-node-sid-1');
  assert.equal(after1.turns[0].changedFiles[0].path, 'README.md');
  assert.equal(after1.context.breakdownSource, 'cli-estimate');
  assert.equal(after1.context.breakdown.length, 2);

  // 4. 第二轮续接带 sid 与 expectResume=true
  await h.post('/flow/code/session', { action: 'send', id: brief1.id, text: '接着补一条测试' });
  const poll2 = await h.nodePost('win-node', 'poll', { running: [] });
  assert.equal(poll2.codeTurns.length, 1);
  assert.equal(poll2.codeTurns[0].turnN, 2);
  assert.equal(poll2.codeTurns[0].seq, 2);
  assert.equal(poll2.codeTurns[0].sid, 'claude-node-sid-1');
  assert.equal(poll2.codeTurns[0].expectResume, true);

  // 5. 停止这一轮 -> 下次 poll 下发 codeCancel，节点回报 stopped
  await h.nodePost('win-node', 'events', {
    kind: 'code', sessionId: brief1.id, turnN: 2, seq: 2,
    items: [{ evSeq: 1, at: h.clock(), op: 'activity', state: 'running', label: '正在运行命令' }],
  });
  const [stopCode] = await h.post('/flow/code/session', { action: 'stop', id: brief1.id });
  assert.equal(stopCode, 200);
  const [, duringStop] = await h.get('/flow/code/session', { id: brief1.id }, 'phone');
  assert.equal(duringStop.running, false);
  assert.equal(duringStop.status, 'stopped');
  assert.equal(duringStop.activity, null);
  assert.deepEqual(duringStop.backgroundTasks, []);
  const pollStop = await h.nodePost('win-node', 'poll', {
    running: [],
    codeRunning: [{ sessionId: brief1.id, turnN: 2, seq: 2 }],
  });
  assert.equal(pollStop.codeCancel.length, 1);
  assert.deepEqual(pollStop.codeCancel[0], { sessionId: brief1.id, turnN: 2, seq: 2, reason: 'stop' });

  await h.nodePost('win-node', 'result', {
    kind: 'code', sessionId: brief1.id, turnN: 2, seq: 2, status: 'stopped', changedFiles: [],
  });
  const [, stoppedDetail] = await h.get('/flow/code/session', { id: brief1.id });
  assert.equal(stoppedDetail.running, false);
  assert.equal(stoppedDetail.status, 'stopped');
  assert.equal(stoppedDetail.turns[1].status, 'stopped');
});

test('执行机轮前拍快照累积已等时间，停止后迟到的活动不再点亮桌面运行状态', async (t) => {
  const h = setupControlPlane(t);
  t.after(() => h.cleanup());
  await h.registerNode('worker');
  const [, start] = await h.post('/flow/code/session', {
    action: 'send', env: 'node:worker', project: 'demo', executor: 'claude', text: '看一看',
  });
  const { id } = start;
  const turn = { kind: 'code', sessionId: id, turnN: 1, seq: 1 };
  await h.nodePost('worker', 'poll', { running: [] });
  h.advance(7500);
  await h.nodePost('worker', 'events', { ...turn, items: [
    { evSeq: 1, at: h.clock(), op: 'activity', state: 'starting', label: '拍基线和轮前快照' },
  ] });
  const [, live] = await h.get('/flow/code/session', { id });
  assert.equal(live.activity.label, '拍基线和轮前快照');
  assert.equal(live.activity.startedAt, start.activity.startedAt);
  const [, ack] = await h.post('/flow/code/session', { action: 'stop', id });
  assert.equal(ack.running, false);
  assert.equal(ack.status, 'stopped');
  await h.nodePost('worker', 'events', { ...turn, items: [
    { evSeq: 2, at: h.clock(), op: 'activity', state: 'thinking', label: '思考中' },
  ] });
  const [, stopped] = await h.get('/flow/code/session', { id });
  assert.equal(stopped.running, false);
  assert.equal(stopped.activity, null);
  const poll = await h.nodePost('worker', 'poll', { running: [], codeRunning: [{ sessionId: id, turnN: 1, seq: 1 }] });
  assert.equal((poll.codeTurns || []).length, 0);
  assert.equal(poll.codeCancel[0].sessionId, id);
  await h.nodePost('worker', 'result', { ...turn, status: 'stopped', changedFiles: [] });
});

test('停止等待领取的轮次后立即重发，等旧轮落盘再下发，不把新消息暂停在草稿箱', async t => {
  let release;
  const settling = new Promise(resolve => { release = resolve; });
  const h = setupControlPlane(t, { usage: { record: () => settling } });
  t.after(() => h.cleanup());
  await h.registerNode('worker');
  const p = '/flow/code/session';
  const [, { id }] = await h.post(p, {
    action: 'send', env: 'node:worker', project: 'demo', executor: 'claude', text: '取消这轮',
  });
  await h.nodePost('worker', 'poll', { running: [] });
  const [, stopped] = await h.post(p, { action: 'stop', id });
  assert.equal(stopped.running, false);
  const sending = h.post(p, { action: 'send', id, text: '重新开始' });
  await new Promise(resolve => setImmediate(resolve));
  release();
  const [status, next] = await sending;
  assert.equal(status, 200, next.error);
  assert.equal(next.queueHold, false);
  assert.equal(next.queue.length, 0);
  const poll = await h.nodePost('worker', 'poll', { running: [] });
  assert.equal(poll.codeTurns[0].turnN, 2);
  assert.equal(poll.codeTurns[0].prompt, '重新开始');

  // 节点收到任务后停在快照阶段，取消回执丢失也不能把「已停止」改成「断开」。
  await h.nodePost('worker', 'poll', { running: [], codeRunning: [{ sessionId: id, turnN: 2, seq: 2 }] });
  await h.post(p, { action: 'stop', id });
  h.advance(95000);
  await h.nodes.tick();
  const [, done] = await h.get(p, { id });
  assert.equal(done.status, 'stopped');
  assert.equal(done.turns.at(-1).status, 'stopped');
});

test('节点掉线标节点断开保留历史不重放；重连后 sid 仍在续接、上下文已丢回明确提示', async (t) => {
  const h = setupControlPlane(t);
  t.after(() => h.cleanup());
  await h.registerNode('worker');

  const [, b1] = await h.post('/flow/code/session', {
    action: 'send', env: 'node:worker', project: 'demo', executor: 'claude', text: '第一条任务',
  });
  const p1 = await h.nodePost('worker', 'poll', { running: [] });
  assert.equal(p1.codeTurns.length, 1);
  await h.nodePost('worker', 'events', {
    kind: 'code', sessionId: b1.id, turnN: 1, seq: 1,
    items: [
      { evSeq: 1, at: h.clock(), op: 'sid', sid: 'sid-keep-1' },
      { evSeq: 2, at: h.clock(), op: 'text', text: '做了一半的输出' },
    ],
  });

  // 情况 A：租约超时掉线 -> 标「节点断开」，保留历史与 sid，不重放
  h.advance(95000);
  await h.nodes.tick();
  const [, dDisc] = await h.get('/flow/code/session', { id: b1.id });
  assert.equal(dDisc.running, false);
  assert.equal(dDisc.status, 'disconnected');
  assert.equal(dDisc.disconnectReason, '节点断开');
  assert.equal(dDisc.turns[0].status, 'disconnected');
  assert.equal(dDisc.sid, 'sid-keep-1');
  assert.ok(dDisc.msgs.some((m) => m.text.includes('做了一半的输出')));
  assert.ok(dDisc.msgs.some((m) => m.disconnected && m.text.includes('节点断开')));

  // 离线期间发送报 409 NODE_OFFLINE
  const [offCode, offRes] = await h.post('/flow/code/session', { action: 'send', id: b1.id, text: '离线试发' });
  assert.equal(offCode, 409);
  assert.equal(offRes.code, 'NODE_OFFLINE');

  // 节点重新上线（hello + poll）：旧的第一轮绝不重放
  await h.nodePost('worker', 'hello', {
    node: 'worker', version: 'v22.12.0', platform: 'linux', concurrency: 2, requiresApproval: false,
    codeSession: true, executors: [{ id: 'claude' }], projects: [{ id: 'demo', label: 'Demo', path: '/srv/demo' }],
  });
  const pBack = await h.nodePost('worker', 'poll', { running: [] });
  assert.equal(pBack.codeTurns, undefined);

  // 续接场景 1：节点 sid 仍在 -> 带 sid-keep-1 续接成功
  await h.post('/flow/code/session', { action: 'send', id: b1.id, text: '第二条续接' });
  const p2 = await h.nodePost('worker', 'poll', { running: [] });
  assert.equal(p2.codeTurns.length, 1);
  assert.equal(p2.codeTurns[0].sid, 'sid-keep-1');
  assert.equal(p2.codeTurns[0].expectResume, true);
  assert.equal(p2.codeTurns[0].prompt, '第二条续接');
  await h.nodePost('worker', 'events', {
    kind: 'code', sessionId: b1.id, turnN: 2, seq: 2,
    items: [{ evSeq: 1, at: h.clock(), op: 'text', text: '已续接完成' }],
  });
  await h.nodePost('worker', 'result', {
    kind: 'code', sessionId: b1.id, turnN: 2, seq: 2, status: 'completed', sid: 'sid-keep-1', changedFiles: [],
  });

  // 情况 B：节点崩溃重启（hello + poll codeRunning 为空触发 reconcile）-> 立刻标「节点断开」
  await h.post('/flow/code/session', { action: 'send', id: b1.id, text: '第三条将被打断' });
  await h.nodePost('worker', 'poll', { running: [] });
  await h.nodePost('worker', 'events', {
    kind: 'code', sessionId: b1.id, turnN: 3, seq: 3,
    items: [{ evSeq: 1, at: h.clock(), op: 'activity', state: 'running', label: '跑一半' }],
  });
  await h.nodePost('worker', 'hello', {
    node: 'worker', version: 'v22.12.0', platform: 'linux', concurrency: 2, requiresApproval: false,
    codeSession: true, executors: [{ id: 'claude' }], projects: [{ id: 'demo', label: 'Demo', path: '/srv/demo' }],
  });
  const pReconcile = await h.nodePost('worker', 'poll', { running: [], codeRunning: [] });
  assert.equal(pReconcile.codeTurns, undefined);
  const [, dDisc2] = await h.get('/flow/code/session', { id: b1.id });
  assert.equal(dDisc2.status, 'disconnected');
  assert.equal(dDisc2.turns[2].status, 'disconnected');

  // 续接场景 2：节点侧 sid 已丢 -> 返回明确的「上下文已丢，从新对话开始」，不重放第三条
  await h.post('/flow/code/session', { action: 'send', id: b1.id, text: '第四条新消息' });
  const p4 = await h.nodePost('worker', 'poll', { running: [] });
  assert.equal(p4.codeTurns.length, 1);
  assert.equal(p4.codeTurns[0].prompt, '第四条新消息');
  assert.equal(p4.codeTurns[0].expectResume, true);
  await h.nodePost('worker', 'events', {
    kind: 'code', sessionId: b1.id, turnN: 4, seq: 4,
    items: [
      { evSeq: 1, at: h.clock(), op: 'sys', text: '上下文已丢，从新对话开始', contextLost: true },
      { evSeq: 2, at: h.clock(), op: 'sid', sid: 'sid-fresh-2' },
      { evSeq: 3, at: h.clock(), op: 'text', text: '新对话回复' },
    ],
  });
  await h.nodePost('worker', 'result', {
    kind: 'code', sessionId: b1.id, turnN: 4, seq: 4, status: 'completed', sid: 'sid-fresh-2', contextLost: true, changedFiles: [],
  });
  const [, dFinal] = await h.get('/flow/code/session', { id: b1.id });
  assert.equal(dFinal.sid, 'sid-fresh-2');
  assert.equal(dFinal.turns[3].contextLost, true);
  assert.ok(dFinal.msgs.some((m) => m.contextLost && m.text === '上下文已丢，从新对话开始'));
  assert.equal(dFinal.msgs.filter((m) => m.role === 'user' && m.text === '第三条将被打断').length, 1);
});

test('批准与提问往返不超时放行、缩短会话中 poll 间隔、禁止全部放开', async (t) => {
  const h = setupControlPlane(t);
  t.after(() => h.cleanup());
  await h.registerNode('worker');

  // 禁止全部放开（create / set / 协议层均拒绝）
  for (const bad of ['bypass', 'yolo', 'full', 'dangerously-skip-permissions']) {
    const [c, r] = await h.post('/flow/code/session', {
      action: 'create', env: 'node:worker', project: 'demo', executor: 'claude', permMode: bad,
    });
    assert.equal(c, 400);
    assert.equal(r.code, 'PERM_MODE_FORBIDDEN');
    assert.throws(() => proto.checkCodeTurnSpec({
      sessionId: 'cs12345678', turnN: 1, seq: 1, project: 'demo', subdir: '',
      executor: 'claude', permMode: bad, prompt: 'hi',
    }));
  }

  const [, b] = await h.post('/flow/code/session', {
    action: 'send', env: 'node:worker', project: 'demo', executor: 'claude', permMode: 'ask', text: '执行命令',
  });
  await h.nodePost('worker', 'poll', { running: [] });

  // 节点回报批准请求
  const aid = 'ap-node-001';
  await h.nodePost('worker', 'events', {
    kind: 'code', sessionId: b.id, turnN: 1, seq: 1,
    items: [{
      evSeq: 1, at: h.clock(), op: 'approval',
      approval: {
        aid, turnN: 1, tool: 'Bash', kind: 'execute', title: 'Bash：npm test',
        detail: 'npm test', command: 'npm test', options: ['allow', 'allow_session', 'reject'], createdAt: h.clock(),
      },
    }],
  });

  // 挂起期间不超时放行，且汇入 pendingApprovals
  const [, waiting1] = await h.get('/flow/code/session', { id: b.id });
  assert.equal(waiting1.status, 'waiting_approval');
  assert.equal(waiting1.pendingApproval.aid, aid);
  assert.ok(h.cs.pendingApprovals().some((n) => n.id === b.id && n.aid === aid && n.node === 'worker'));

  // 推进 30 秒并在期间续租（节点心跳正常），批准卡依然不超时放行
  h.advance(30000);
  let observedWaitMs = 0;
  let wokeEarly = false;
  const waitingPoll = h.nodePost('worker', 'poll', {
    running: [],
    codeRunning: [{ sessionId: b.id, turnN: 1, seq: 1, waitingId: aid }],
  }, (subscribe, ms) => {
    observedWaitMs = ms;
    return new Promise((resolve) => {
      subscribe(() => { wokeEarly = true; resolve(); });
    });
  });

  // 确认会话进行中长轮询超时已缩短到 CODE_POLL_MS（3000ms）
  await delay(10);
  assert.equal(observedWaitMs, h.nodes.CODE_POLL_MS);
  assert.equal(observedWaitMs, 3000);
  assert.equal((await h.get('/flow/code/session', { id: b.id }))[1].pendingApproval.aid, aid);

  // 用户点击「本会话都允许」-> 立刻唤醒长轮询并把 codeDecisions 带回节点
  const [ac] = await h.post('/flow/code/session', { action: 'approve', id: b.id, aid, decision: 'allow_session' });
  assert.equal(ac, 200);
  const pollAfterApprove = await waitingPoll;
  assert.equal(wokeEarly, true);
  assert.equal(pollAfterApprove.codeDecisions.length, 1);
  assert.deepEqual(pollAfterApprove.codeDecisions[0], {
    sessionId: b.id, turnN: 1, seq: 1, kind: 'approval', id: aid, decision: 'allow_session',
  });

  // 节点确认批准完成并发起模型选择题
  const qid = 'qa-node-001';
  await h.nodePost('worker', 'events', {
    kind: 'code', sessionId: b.id, turnN: 1, seq: 1,
    items: [
      { evSeq: 2, at: h.clock(), op: 'allow_session', key: 'tool:Bash' },
      { evSeq: 3, at: h.clock(), op: 'approval_done', aid },
      {
        evSeq: 4, at: h.clock(), op: 'question',
        question: {
          qid, turnN: 1, createdAt: h.clock(),
          questions: [{ id: 'q1', header: '风格', question: '选哪种方案？', multiSelect: false, options: [{ label: 'A', description: '快' }] }],
        },
      },
    ],
  });
  const [ansCode] = await h.post('/flow/code/session', { action: 'answer', id: b.id, qid, answers: { q1: 'A' } });
  assert.equal(ansCode, 200);
  const pollAns = await h.nodePost('worker', 'poll', {
    running: [],
    codeRunning: [{ sessionId: b.id, turnN: 1, seq: 1, waitingId: qid }],
  });
  assert.equal(pollAns.codeDecisions.length, 1);
  assert.deepEqual(pollAns.codeDecisions[0].answers, { q1: 'A' });

  await h.nodePost('worker', 'events', {
    kind: 'code', sessionId: b.id, turnN: 1, seq: 1,
    items: [
      { evSeq: 5, at: h.clock(), op: 'question_done', qid, cancelled: false, answers: { q1: 'A' } },
      { evSeq: 6, at: h.clock(), op: 'text', text: '按 A 执行完毕' },
    ],
  });
  await h.nodePost('worker', 'result', {
    kind: 'code', sessionId: b.id, turnN: 1, seq: 1, status: 'completed', changedFiles: [],
  });
  const [, done] = await h.get('/flow/code/session', { id: b.id });
  assert.equal(done.turns[0].qa.length, 1);
  assert.equal(done.turns[0].qa[0].items[0].answer, 'A');
});

test('手机 Code 确认电脑开始的节点计划，按进入前的权限限制执行，电脑仍能自己选档', async t => {
  const h = setupControlPlane(t);
  t.after(() => h.cleanup());
  await h.registerNode('worker');
  const p = '/flow/code/session';
  for (const [before, target, source] of [['auto', 'auto-edit', 'phone'], ['auto-edit', 'ask', 'phone'], ['ask', 'auto', 'console']]) {
    const [, { id }] = await h.post(p, { action: 'create', env: 'node:worker', project: 'demo', executor: 'claude', permMode: before });
    const [status, plan] = await h.post(p, { action: 'send', id, text: '先列计划', permMode: 'plan' });
    assert.equal(status, 200, plan.error);
    await h.nodePost('worker', 'poll', { running: [] });
    const key = { kind: 'code', sessionId: id, turnN: 1, seq: 1 };
    await h.nodePost('worker', 'events', { ...key, items: [{ evSeq: 1, at: h.clock(), op: 'text', text: '改标题再跑测试' }] });
    await h.nodePost('worker', 'result', { ...key, status: 'completed', changedFiles: [] });
    h.cs._t.sessions.delete(id); // 用落盘值验证电脑通过 send 进入的计划
    if (before !== 'auto') {
      const [denied, info] = await h.post(p, { action: 'plan-execute', id, permMode: 'auto' }, 'phone');
      assert.equal(denied, 403); assert.equal(info.code, 'pc_only');
    }
    const [code, d] = await h.post(p, { action: 'plan-execute', id, permMode: target }, source);
    assert.equal(code, 200, d.error);
    const { codeTurns } = await h.nodePost('worker', 'poll', { running: [] });
    assert.equal(codeTurns.find(x => x.sessionId === id).permMode, target);
    await h.nodePost('worker', 'result', { ...key, turnN: 2, seq: 2, status: 'completed', changedFiles: [] });
  }
});

test('手机 Code 节点项目改指另一个文件夹，原会话不能借原编号发送或撤销', async t => {
  const h = setupControlPlane(t);
  t.after(() => h.cleanup());
  await h.registerNode('worker');
  const p = '/flow/code/session';
  const [, { id }] = await h.post(p, { action: 'create', env: 'node:worker', project: 'demo', executor: 'claude' });
  await h.nodePost('worker', 'hello', {
    node: 'worker', version: 'v22', platform: 'linux', concurrency: 2, requiresApproval: false, codeSession: true,
    executors: [{ id: 'claude' }], projects: [{ id: 'demo', label: '另一个项目', path: '/srv/other' }],
  });
  for (const [route, data] of [[p, { action: 'send', text: '改一下' }], ['/flow/code/revert', { action: 'revert-file', path: 'README.md' }]]) {
    const [status, result] = await h.post(route, { ...data, id }, 'phone');
    assert.equal(status, 403); assert.equal(result.code, 'pc_only');
  }
  assert.equal((await h.get(p, { id }))[1].turns.length, 0);
});

test('手机 Code 节点批准按原卡重判，待办带原因，会话允许也要逐次排除风险', async t => {
  const h = setupControlPlane(t);
  t.after(() => h.cleanup());
  await h.registerNode('worker');
  const p = '/flow/code/session';
  const [, { id }] = await h.post(p, {
    action: 'send', env: 'node:worker', project: 'demo', executor: 'claude', permMode: 'ask', text: '看看项目',
  });
  await h.nodePost('worker', 'poll', { running: [] });
  const key = { sessionId: id, turnN: 1, seq: 1 };
  let evSeq = 0;
  const event = item => h.nodePost('worker', 'events', {
    kind: 'code', ...key, items: [{ evSeq: ++evSeq, at: h.clock(), ...item }],
  });
  const send = async info => {
    const aid = 'ap-phone-' + evSeq;
    await event({ op: 'approval', approval: {
      aid, turnN: 1, tool: 'Bash', kind: 'execute', title: '需要确认', detail: '工具操作',
      options: ['allow', 'allow_session', 'reject'], createdAt: h.clock(), ...info,
    } });
    const [, { pendingApproval: card }] = await h.get(p, { id }, 'phone');
    const need = h.cs.pendingApprovals().find(n => n.kind === 'code-approve' && n.aid === aid);
    assert.equal(need?.phoneBlock, card?.phoneBlock);
    return { aid, card };
  };
  const decide = (aid, decision, extra = {}) => h.post(p, { action: 'approve', id, aid, decision, ...extra }, 'phone');
  const receive = async (aid, decision, reason) => {
    const poll = await h.nodePost('worker', 'poll', { running: [], codeRunning: [{ ...key, waitingId: aid }] });
    assert.deepEqual(poll.codeDecisions, [{ ...key, kind: 'approval', id: aid, decision,
      ...(decision === 'allow' && { fromPhone: true }), ...(reason && { reason }) }]);
    await event({ op: 'approval_done', aid });
  };
  const first = await send({ command: 'git status' });
  assert.equal(first.card.phoneBlock, '');
  assert.equal((await decide(first.aid, 'allow_session'))[0], 200);
  await receive(first.aid, 'allow');
  const next = await send({ command: 'npm test' });
  assert.equal(next.card, null);
  await receive(next.aid, 'allow');
  const once = await send({ command: 'Get-ChildItem -Recurse -File | Select-Object FullName' });
  assert.equal(once.card.phoneBlock, '');
  assert.deepEqual(once.card.options, ['allow', 'reject']);
  assert.equal((await decide(once.aid, 'allow_session'))[0], 403);
  assert.equal((await decide(once.aid, 'allow'))[0], 200);
  await receive(once.aid, 'allow');
  for (const info of [{ command: 'sudo ls' }, { command: 'echo x | sh' }, { command: 'pwd', unverified: true },
    { command: 'npm install', options: ['allow_session', 'reject'] },
    { tool: 'Edit', kind: 'edit', file: '.env' }, { tool: 'Edit', kind: 'edit', file: 'a.txt' },
    { tool: 'mcp__new__tool', kind: 'execute', command: 'pwd' },
    { tool: 'Delete', kind: 'delete', file: 'src' }, { tool: 'Move', kind: 'move', file: 'src' }, { kind: 'unknown' }]) {
    const { aid, card } = await send(info);
    assert.ok(card.phoneBlock, JSON.stringify(info));
    for (const decision of ['allow', 'allow_session']) {
      const [status, res] = await decide(aid, decision);
      assert.equal(status, 403); assert.equal(res.code, 'pc_only');
    }
    assert.equal((await decide(aid, 'allow', { phoneBlock: '', command: 'pwd' }))[0], 403);
    assert.equal((await decide(aid, 'reject', { reason: '先别动' }))[0], 200);
    await receive(aid, 'reject', '先别动');
  }
  const beforeChange = await send({ command: 'npm install' });
  assert.equal(beforeChange.card.phoneBlock, '');
  await h.nodePost('worker', 'hello', {
    node: 'worker', version: 'v22', platform: 'linux', concurrency: 2, requiresApproval: false, codeSession: true,
    codeVersion: 'f'.repeat(64), executors: [{ id: 'claude' }], projects: [{ id: 'demo', label: '原项目', path: '/srv/demo' }],
  });
  assert.equal((await decide(beforeChange.aid, 'allow'))[0], 403, '出卡之后版本变化，点批准时重新核对');
  assert.match((await h.get(p, { id }, 'phone'))[1].pendingApproval.phoneBlock, /版本/);
  assert.equal((await decide(beforeChange.aid, 'reject'))[0], 200);
  await receive(beforeChange.aid, 'reject');
  const afterChange = await send({ command: 'npm test' });
  assert.match(afterChange.card.phoneBlock, /版本/, '已有的会话授权也不能跳过版本检查');
  assert.equal((await decide(afterChange.aid, 'reject', { reason: '先别动' }))[0], 200);
  await receive(afterChange.aid, 'reject', '先别动');
  await h.nodePost('worker', 'result', { kind: 'code', ...key, status: 'completed', changedFiles: [] });
  for (const source of ['phone', 'console']) {
    const [, d] = await h.get(p, { id }, source);
    assert.equal(d.msgs.filter(m => m.text.includes('你拒绝了这一步')).length, 1);
    assert.equal(d.msgs.at(-1).text, '你拒绝了这一步，这一轮已结束。要继续就再说一句。（理由：先别动）');
  }
});

test('手机 Code 重启只保留仍配对的授权，旧队列没有配对编号要先取回核对', async t => {
  const h = setupControlPlane(t);
  t.after(() => h.cleanup());
  await h.registerNode('worker');
  const p = '/flow/code/session';
  const [, { id }] = await h.post(p, { action: 'create', env: 'node:worker', project: 'demo', executor: 'claude' });
  const file = path.join(h.conf, 'flow/code-sessions', id + '.json');
  const data = JSON.parse(fs.readFileSync(file));
  const valid = { phoneId: h.phoneId, kind: 'execute', tool: 'Bash' };
  data.phoneAllows = [valid, { ...valid, phoneId: 'rp_bbbbbbbbbbbb' }, '["edit","Write"]'];
  data.queue = [{ qid: 'old', text: '先留在这里', fromPhone: true, t: h.clock() }];
  fs.writeFileSync(file, JSON.stringify(data));
  await h.restartCs();
  assert.deepEqual((await h.get(p, { id }))[1].phoneAllows, [valid]);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)).phoneAllows, [valid]);
  assert.equal((await h.post(p, { id, action: 'queue-send', i: 0, expect: 'old' }))[0], 403);
  assert.equal((await h.get(p, { id }))[1].queue[0].text, '先留在这里');
  h.phones.clear();
  await h.restartCs();
  assert.deepEqual(JSON.parse(fs.readFileSync(file)).phoneAllows, []);
});

test('手机 Code 本机节点能核对普通文件，目录、链接和展示时省去的额外请求不能批', async t => {
  const h = setupControlPlane(t, { local: { dirs: () => [] } });
  const node = 'local-pc', p = '/flow/code/session', projects = [{ id: 'demo', label: '项目', path: h.proj }];
  await h.registerNode(node, { projects });
  const [, { id }] = await h.post(p, { action: 'send', env: 'node:' + node, project: 'demo', executor: 'codex', text: '测试' });
  const { codeTurns: [spec] } = await h.nodePost(node, 'poll', { running: [] });
  const dir = path.join(h.home, 'worker');
  fs.mkdirSync(dir);
  const runner = require('./fixtures/window.js').approvedCodeRunner({
    dir, owner: h.home, gitBin: 'unused', post: (route, payload) => h.nodePost(node, route, payload),
  });
  t.after(async () => { await runner.stop(); await h.cleanup(); });
  const d = runner._t.driver;
  let start, finish;
  const ready = new Promise(resolve => { start = resolve; });
  const done = new Promise(resolve => { finish = resolve; });
  t.mock.method(require('../code-view.js'), 'isGitRepo', async () => false);
  t.mock.method(d, 'ensurePermProbed', async () => {});
  t.mock.method(d, 'validatePermMode', () => ({ cap: {} }));
  t.mock.method(d, 'runTurn', async ctx => { start(ctx); await done; return {}; });
  runner.startTurn(spec, { projects });
  const ctx = await ready;
  fs.mkdirSync(path.join(h.proj, 'folder'));
  fs.writeFileSync(path.join(h.proj, 'ok.md'), 'ok');
  fs.writeFileSync(path.join(h.proj, '.hidden'), 'ok');
  const check = async (info, blocked, replace) => {
    const response = ctx.requestApproval({ tool: 'fileChange', ...info });
    await runner.flush();
    const [, { pendingApproval: card }] = await h.get(p, { id }, 'phone');
    assert.equal(Boolean(card.phoneBlock), blocked, JSON.stringify(info));
    if (info.background && info.disableSandbox) assert.match(card.phoneBlock, /后台/);
    if (info.background && !info.disableSandbox || info.rawFile?.startsWith('./') || info.phoneOnceOnly || info.file === '.hidden')
      assert.equal(card.phoneOnceOnly, true);
    if (info.disableSandbox) assert.match(card.phoneBlock, /隔离/);
    if (replace) fs.symlinkSync(h.home, path.join(h.proj, info.file), 'junction');
    const decide = decision => h.post(p, { action: 'approve', id, aid: card.aid, decision }, 'phone');
    const reject = blocked || replace;
    if (card.phoneOnceOnly) assert.equal((await decide('allow_session'))[0], 403);
    assert.equal((await decide('allow'))[0], reject ? 403 : 200);
    if (reject) assert.equal((await decide('reject'))[0], 200);
    const poll = await h.nodePost(node, 'poll', { running: [], codeRunning: runner.running() });
    runner.applyDecisions(poll.codeDecisions);
    const result = await response;
    assert.equal(result.decision, reject ? 'reject' : 'allow');
    if (!reject) assert.equal(result.fromPhone, true);
    await runner.flush();
  };
  await check({ kind: 'edit', file: 'ok.md', rawFile: path.join(h.proj, 'ok.md') }, false);
  await check({ kind: 'edit', file: 'ok.md', rawFile: './ok.md' }, false);
  await check({ kind: 'edit', file: 'scripts/x.ps1', rawFile: './scripts/x.ps1' }, false);
  await check({ kind: 'read', tool: 'view_file', file: '.hidden' }, false);
  await check({ kind: 'delete', tool: 'delete_file', file: '.hidden' }, false);
  await check({ kind: 'delete', tool: 'delete_file', file: '.env' }, true);
  await check({ kind: 'edit', file: 'folder/*' }, true);
  await check({ kind: 'execute', tool: ['Bash'], command: 'npm test' }, true);
  await check({ kind: 'delete', tool: 'Delete', file: 'folder' }, true);
  await check({ kind: 'move', tool: 'Move', file: 'folder' }, true);
  await check({ kind: 'edit', tool: 'Bash', file: 'ok.md' }, true);
  await check({ kind: 'execute', tool: 'commandExecution', command: 'pwd', unverified: true }, true);
  await check({ kind: 'execute', tool: 'Bash', command: 'npm test', background: true }, false);
  await check({ kind: 'execute', tool: 'run_command', command: 'pwd', phoneOnceOnly: true }, false);
  await check({ kind: 'execute', tool: 'Bash', command: 'echo '.padEnd(4000, 'x') }, false);
  await check({ kind: 'execute', tool: 'Bash', command: 'echo '.padEnd(4001, 'x') }, true);
  await check({ kind: 'execute', tool: 'Bash', command: 'echo '.padEnd(600, 'x') + ' && sudo id' }, true);
  await check({ kind: 'execute', tool: 'Bash', command: 'rm -rf folder' }, false);
  await check({ kind: 'execute', tool: 'Bash', command: 'rm -rf "' + path.join(h.proj, 'folder') + '"' }, false);
  await check({ kind: 'execute', tool: 'Bash', command: 'rm -rf "' + dir + '"' }, true);
  await check({ kind: 'execute', tool: 'Bash', command: 'ri -Recurse ..' }, true);
  await check({ kind: 'edit', file: 'package.json' }, false);
  await check({ kind: 'edit', file: 'scripts/x.ps1' }, false);
  await check({ kind: 'edit', file: 'file'.repeat(76) }, true);
  await check({ kind: 'edit', file: 'test@example.invalid.txt' }, true);
  await check({ kind: 'edit', file: '.aws/secret' }, true);
  await check({ kind: 'execute', tool: 'Bash', command: 'npm test', disableSandbox: true }, true);
  await check({ kind: 'execute', tool: 'Bash', command: 'npm test', disableSandbox: true, background: true }, true);
  await check({ kind: 'edit', file: 'ok.md', execCwd: h.home }, true);
  await check({ kind: 'edit', file: '~/x.js' }, true);
  await check({ kind: 'edit', file: 'new/entry.lnk' }, true);
  await check({ kind: 'edit', file: 'new/Setup.PIF' }, true);
  await check({ kind: 'edit', file: 'new/x.settingcontent-ms' }, true);
  await check({ kind: 'edit', file: 'ok.md', rawFile: 'outside/../ok.md' }, true);
  await check({ kind: 'edit', file: 'new' }, false, true);
  finish();
  await Promise.all(runner.tasks());
});

test('手机 Code 立即发送与真正出队之间调序或收紧权限，不会误发另一条或调宽权限', async t => {
  const h = setupControlPlane(t);
  t.after(() => h.cleanup());
  await h.registerNode('worker');
  const p = '/flow/code/session';
  for (const change of ['调序', '收紧', '吊销', '不变']) {
    h.phones.add(h.phoneId);
    const [, { id }] = await h.post(p, {
      action: 'send', env: 'node:worker', project: 'demo', executor: 'claude', permMode: 'auto', text: '第一句话',
    });
    const key = { sessionId: id, turnN: 1, seq: 1 };
    await h.nodePost('worker', 'poll', { running: [] });
    await h.nodePost('worker', 'poll', { running: [], codeRunning: [key] }); // 已经领走，在等停止
    const act = async (action, data, source = 'phone') => {
      const [status, result] = await h.post(p, { id, action, ...data }, source);
      assert.equal(status, 200, result.error);
      return result;
    };
    await act('queue-hold', { on: true });
    const a = await act('send', { text: '要发的', permMode: 'auto' }, 'console');
    await act('send', { text: '另一条', attachments: ['file'] }, 'console');
    await act('queue-send', { i: 0, expect: a.qid });
    if (change === '调序') await act('queue-move', { from: 0, to: 1, expect: a.qid });
    if (change === '收紧') await act('set', { permMode: 'ask' });
    if (change === '吊销') h.phones.delete(h.phoneId);
    await h.nodePost('worker', 'result', { kind: 'code', ...key, status: 'stopped', changedFiles: [] });
    const [, d] = await h.get(p, { id });
    assert.equal(d.queueHold, true);
    assert.equal(d.permMode, change === '收紧' ? 'ask' : 'auto');
    assert.equal(d.queue.length, change === '不变' ? 1 : 2);
    assert.equal(d.turns.length, change === '不变' ? 2 : 1);
    if (change === '吊销') assert.match(d.msgs.at(-1).text, /配对/);
    assert.ok(!d.msgs.some(m => m.text === '另一条'));
  }
});

test('未登记目录与路径/编码绕过拒绝、会话开启后禁止换运行位置', async (t) => {
  const h = setupControlPlane(t);
  t.after(() => h.cleanup());
  await h.registerNode('worker', {
    projects: [
      { id: 'demo', label: 'Demo', path: '/srv/demo' },
      { id: 'extra', label: 'Extra', path: '/srv/extra' },
    ],
  });
  await h.registerNode('worker2');

  // 1. 未登记项目 / 任意绝对路径 / 穿越 / 编码绕过均拒绝 403
  const badInputs = [
    { project: 'unregistered' },
    { cwd: '/etc/passwd' },
    { cwd: '/srv/demo/../secret' },
    { cwd: '/srv/demo/%2e%2e/secret' },
    { project: 'demo', subdir: '../outside' },
    { project: 'demo', subdir: '/etc' },
    { project: 'demo', subdir: 'C:\\Windows' },
    { project: 'demo', subdir: '%2e%2e' },
    { project: 'demo', subdir: 'a/%2e%2e/b' },
    { project: 'demo', subdir: 'a%2fb' },
    { project: 'demo', subdir: 'a%5cb' },
    { project: 'demo', subdir: '.git/hooks' },
  ];
  for (const inp of badInputs) {
    const [code] = await h.post('/flow/code/session', {
      action: 'create', env: 'node:worker', executor: 'claude', ...inp,
    });
    assert.equal(code, 403, '应拒绝非法目录：' + JSON.stringify(inp));
  }

  // 2. 合法登记目录（支持 project 或精确匹配 path + 安全子目录）
  const [ok1, s1] = await h.post('/flow/code/session', {
    action: 'create', env: 'node:worker', executor: 'claude', cwd: '/srv/demo', subdir: 'src/app',
  });
  assert.equal(ok1, 200);
  assert.equal(s1.project, 'demo');
  assert.equal(s1.subdir, 'src/app');

  // 3. add-dir 只允许本节点已登记项目，未登记拒 403
  const [adBad] = await h.post('/flow/code/session', { action: 'add-dir', id: s1.id, cwd: '/tmp/nope' });
  assert.equal(adBad, 403);
  const [adOk, s1Moved] = await h.post('/flow/code/session', { action: 'add-dir', id: s1.id, project: 'extra' });
  assert.equal(adOk, 200);
  assert.equal(s1Moved.project, 'extra');

  // 4. 会话开了以后禁止换运行位置（set 和 send 都报 400）
  const [setEnvCode] = await h.post('/flow/code/session', { action: 'set', id: s1.id, env: 'local' });
  assert.equal(setEnvCode, 400);
  const [setEnvCode2] = await h.post('/flow/code/session', { action: 'set', id: s1.id, env: 'node:worker2' });
  assert.equal(setEnvCode2, 400);
  const [sendEnvCode] = await h.post('/flow/code/session', { action: 'send', id: s1.id, env: 'local', text: '换位置' });
  assert.equal(sendEnvCode, 400);
});

test('鉴权与节点令牌越权 403：节点 B 不能读写节点 A 或本机会话，节点令牌不能调 /flow/code/*', async (t) => {
  const h = setupControlPlane(t);
  t.after(() => h.cleanup());
  const nodeA = await h.registerNode('nodeA');
  const nodeB = await h.registerNode('nodeB');

  // 1. 非控制台来源拒绝操作 /flow/code/*
  for (const src of ['node', 'mcp', 'feishu']) {
    assert.equal((await h.get('/flow/code/sessions', {}, src))[0], 403);
    assert.equal((await h.post('/flow/code/session', { action: 'create', env: 'node:nodeA', project: 'demo' }, src))[0], 403);
  }
  assert.equal((await h.post('/flow/code/session', { action: 'create', env: 'node:nodeA', project: 'demo' }, 'client'))[0], 403);

  // 2. 真实 HTTP 路径：节点令牌调 /flow/code/sessions 被 nodes.http 拒 403
  const srv = http.createServer((req, res) => {
    const route = new URL(req.url, 'http://localhost').pathname;
    h.nodes.http(req, res, route, req.headers['x-vpsc-token'] || '', (a, b) => a === b, false,
      (r, status, body) => { r.writeHead(status, { 'content-type': 'application/json' }); r.end(JSON.stringify(body)); });
  });
  const reqNode = (route, token, body) => new Promise((resolve, reject) => {
    const r = http.request({
      createConnection: () => connect(srv),
      path: route,
      method: body ? 'POST' : 'GET',
      headers: { 'x-vpsc-token': token, ...(body && { 'content-type': 'application/json' }) },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve([res.statusCode, JSON.parse(Buffer.concat(chunks).toString())]));
    });
    r.on('error', reject);
    if (body) r.end(JSON.stringify(body)); else r.end();
  });
  const [httpCode] = await reqNode('/flow/code/sessions', nodeA.token);
  assert.equal(httpCode, 403);

  // 3. 在 nodeA 上发一轮，同时建一个本机会话
  const [, sNodeA] = await h.post('/flow/code/session', {
    action: 'send', env: 'node:nodeA', project: 'demo', executor: 'claude', text: 'A 的任务',
  });
  await h.nodePost('nodeA', 'poll', { running: [] });
  const [, sLocal] = await h.post('/flow/code/session', {
    action: 'create', env: 'local', cwd: h.proj, executor: 'claude',
  });

  // nodeB 用自己的合法令牌伪造发往 nodeA 会话的 events / result / code-context -> 全部 403
  const [evForA] = await reqNode('/node/events', nodeB.token, {
    v: 1, kind: 'code', sessionId: sNodeA.id, turnN: 1, seq: 1,
    items: [{ evSeq: 1, at: h.clock(), op: 'text', text: '越权注入' }],
  });
  assert.equal(evForA, 403);
  const [resForA] = await reqNode('/node/result', nodeB.token, {
    v: 1, kind: 'code', sessionId: sNodeA.id, turnN: 1, seq: 1, status: 'completed', changedFiles: [],
  });
  assert.equal(resForA, 403);
  const [ctxForA] = await reqNode('/node/code-context', nodeB.token, {
    v: 1, sessionId: sNodeA.id, turnN: 1, seq: 1, sid: 's', patch: { ctx: 1 },
  });
  assert.equal(ctxForA, 403);

  // nodeB 伪造发往本机会话 -> 403
  const [evForLocal] = await reqNode('/node/events', nodeB.token, {
    v: 1, kind: 'code', sessionId: sLocal.id, turnN: 1, seq: 1,
    items: [{ evSeq: 1, at: h.clock(), op: 'text', text: '越权注入本机' }],
  });
  assert.equal(evForLocal, 403);

  // nodeA 发错 turnN/seq -> 409
  const [wrongSeq] = await reqNode('/node/events', nodeA.token, {
    v: 1, kind: 'code', sessionId: sNodeA.id, turnN: 1, seq: 99,
    items: [{ evSeq: 1, at: h.clock(), op: 'text', text: '错序号' }],
  });
  assert.equal(wrongSeq, 409);

  // 确认 nodeA 的会话未被污染
  const [, checkA] = await h.get('/flow/code/session', { id: sNodeA.id });
  assert.ok(!checkA.msgs.some((m) => m.text.includes('越权注入') || m.text.includes('错序号')));
});

test('红线：控制面重启标被打断并发 obsolete、并发排队与合并写盘、坏文件 503 不覆盖、重复 result 幂等', async (t) => {
  const h = setupControlPlane(t);
  t.after(() => h.cleanup());
  await h.registerNode('worker');

  // 并发双发排队 + 并发改名/置顶落盘合并
  const [, b1] = await h.post('/flow/code/session', {
    action: 'send', env: 'node:worker', project: 'demo', executor: 'claude', text: '第一条',
  });
  const [qc, qb] = await h.post('/flow/code/session', { action: 'send', id: b1.id, text: '第二条排队' });
  assert.equal(qc, 200);
  assert.equal(qb.queued, true);
  await h.post('/flow/code/session', { action: 'rename', id: b1.id, title: '节点会话新标题' });
  await h.post('/flow/code/session', { action: 'pin', id: b1.id, pinned: true });

  await h.nodePost('worker', 'poll', { running: [] });
  await h.nodePost('worker', 'events', {
    kind: 'code', sessionId: b1.id, turnN: 1, seq: 1,
    items: [{ evSeq: 1, at: h.clock(), op: 'sid', sid: 'sid-q1' }, { evSeq: 2, at: h.clock(), op: 'text', text: '第一条回复' }],
  });
  const r1 = await h.nodePost('worker', 'result', {
    kind: 'code', sessionId: b1.id, turnN: 1, seq: 1, status: 'completed', sid: 'sid-q1', changedFiles: [],
  });
  assert.equal(r1.ok, true);
  // 重复交付同一 result -> 幂等返回 dup: true
  const r1Dup = await h.nodePost('worker', 'result', {
    kind: 'code', sessionId: b1.id, turnN: 1, seq: 1, status: 'completed', sid: 'sid-q1', changedFiles: [],
  });
  assert.equal(r1Dup.dup, true);

  // 第一条结束后第二条自动出队，poll 领到 turnN=2 seq=2
  await delay(30);
  const p2 = await h.nodePost('worker', 'poll', { running: [] });
  assert.equal(p2.codeTurns.length, 1);
  assert.equal(p2.codeTurns[0].turnN, 2);
  assert.equal(p2.codeTurns[0].seq, 2);
  assert.equal(p2.codeTurns[0].prompt, '第二条排队');

  // 控制面在 turn 2 运行中重启 -> 标被打断、不重放、且向节点发 obsolete 取消
  // 先等第二轮「运行中」真写进会话文件（出队后异步落盘，机器忙时 30ms 不一定够）
  const sessFile = path.join(h.conf, 'flow', 'code-sessions', b1.id + '.json');
  for (let k = 0; k < 200; k++) {
    try { const d = JSON.parse(fs.readFileSync(sessFile, 'utf8')); if (d.status === 'running' && d.turns?.at(-1)?.n === 2) break; } catch { /* 写到一半，再等 */ }
    await delay(20);
  }
  await h.restartCs();
  const [, afterBoot] = await h.get('/flow/code/session', { id: b1.id });
  assert.equal(afterBoot.running, false);
  assert.equal(afterBoot.status, 'interrupted');
  assert.equal(afterBoot.title, '节点会话新标题');
  assert.equal(afterBoot.pinned, true);
  assert.equal(afterBoot.sid, 'sid-q1');
  const pAfterBoot = await h.nodePost('worker', 'poll', {
    running: [],
    codeRunning: [{ sessionId: b1.id, turnN: 2, seq: 2 }],
  });
  assert.equal(pAfterBoot.codeTurns, undefined);
  assert.equal(pAfterBoot.codeCancel.length, 1);
  assert.equal(pAfterBoot.codeCancel[0].reason, 'obsolete');

  // 坏会话文件报 503 且绝不覆盖
  const sFile = path.join(h.conf, 'flow', 'code-sessions', b1.id + '.json');
  fs.writeFileSync(sFile, '{broken-json');
  const [badCode] = await h.get('/flow/code/session', { id: b1.id });
  assert.equal(badCode, 503);
  assert.equal(fs.readFileSync(sFile, 'utf8'), '{broken-json');
});

test('节点会话改动 / 文件 / 预览 / 撤销 / 回到这里 / 编辑重来：能做的照做，快照类诚实报 501', async (t) => {
  const h = setupControlPlane(t);
  t.after(() => h.cleanup());
  await h.registerNode('worker');

  const [, b] = await h.post('/flow/code/session', {
    action: 'send', env: 'node:worker', project: 'demo', executor: 'claude', text: '改文件',
  });
  await h.nodePost('worker', 'poll', { running: [] });
  await h.nodePost('worker', 'events', {
    kind: 'code', sessionId: b.id, turnN: 1, seq: 1,
    items: [{ evSeq: 1, at: h.clock(), op: 'text', text: '改好了' }],
  });
  await h.nodePost('worker', 'result', {
    kind: 'code', sessionId: b.id, turnN: 1, seq: 1, status: 'completed', sid: 'sid-v1',
    changedFiles: [{ st: 'M', path: 'src/a.js', add: 5, del: 1, bin: false }],
  });

  // 1. view(scope=session / turn) 诚实标 canRevert=false + hint，返回已记录改动清单
  const [vc, vSess] = await h.get('/flow/code/view', { id: b.id, scope: 'session' });
  assert.equal(vc, 200);
  assert.equal(vSess.canRevert, false);
  assert.equal(vSess.fileList[0].path, 'src/a.js');
  assert.match(vSess.hint, /快照/);

  // 2. files / file 走节点 codeReads + /node/code-read 通道
  async function pollRead(kind) {
    const end = Date.now() + 5000;
    const poll = () => h.nodePost('worker', 'poll', { running: [] });
    let p = await poll();
    while (!p.codeReads?.length && Date.now() < end) { await delay(10); p = await poll(); }
    assert.ok(p.codeReads?.length, '节点未收到 ' + kind + ' 读取请求');
    return p;
  }
  const filesReq = h.get('/flow/code/files', { id: b.id, tree: '1' });
  const pFiles = await pollRead('files');
  assert.equal(pFiles.codeReads.length, 1);
  assert.equal(pFiles.codeReads[0].kind, 'files');
  await h.nodePost('worker', 'code-read', {
    id: pFiles.codeReads[0].id, ok: true,
    data: { files: [{ path: 'src/a.js', score: 1 }], total: 1, truncated: false, tree: [] },
  });
  const [fc, filesRes] = await filesReq;
  assert.equal(fc, 200);
  assert.equal(filesRes.files[0].changed, true);

  const fileReq = h.get('/flow/code/file', { id: b.id, path: 'src/a.js' });
  const pFile = await pollRead('file');
  assert.equal(pFile.codeReads[0].kind, 'file');
  await h.nodePost('worker', 'code-read', {
    id: pFile.codeReads[0].id, ok: true,
    data: { path: 'src/a.js', kind: 'text', mime: 'text/plain', size: 12, sha256: 'a'.repeat(64), text: 'console.log()', source: 'disk', at: h.clock() },
  });
  const [f1c, fileRes] = await fileReq;
  assert.equal(f1c, 200);
  assert.equal(fileRes.text, 'console.log()');

  // 3. rewind-preview 诚实说明不支持按快照退回文件
  const [rpc, rp] = await h.get('/flow/code/rewind-preview', { id: b.id, turn: '1' });
  assert.equal(rpc, 200);
  assert.equal(rp.canRevert, false);
  assert.equal(rp.removedTurns, 1);
  assert.match(rp.hint, /revertFiles: false/);

  // 4. 所有需要节点快照的撤销/回退接口明确返回 501 NODE_SNAPSHOT_UNSUPPORTED
  for (const body of [
    { action: 'revert-turn', id: b.id, turn: 1 },
    { action: 'revert-file', id: b.id, path: 'src/a.js' },
    { action: 'rewind', id: b.id, turn: 1, revertFiles: true },
    { action: 'edit-restart', id: b.id, turn: 1, text: '重发', revertFiles: true },
  ]) {
    const [rc, rr] = await h.post('/flow/code/revert', body);
    assert.equal(rc, 501);
    assert.equal(rr.code, 'NODE_SNAPSHOT_UNSUPPORTED');
  }

  // 5. terminal 互切在节点会话报 501
  const [tc, tr] = await h.post('/flow/code/session', { action: 'terminal', id: b.id });
  assert.equal(tc, 501);
  assert.equal(tr.code, 'NODE_TERMINAL_UNSUPPORTED');

  // 6. side-chat 只读问答照常可用
  const [sc, sr] = await h.post('/flow/code/side-chat', { id: b.id, q: '刚才改了啥' });
  assert.equal(sc, 200);
  assert.match(sr.answer, /SIDE:刚才改了啥/);

  // 7. edit-restart(revertFiles: false) 与 rewind(revertFiles: false) 照常工作
  const [erc, err] = await h.post('/flow/code/revert', { action: 'edit-restart', id: b.id, turn: 1, text: '编辑重发', revertFiles: false });
  assert.equal(erc, 200);
  assert.equal(err.ok, true);
  assert.equal(err.session.running, true);
  const pRe = await h.nodePost('worker', 'poll', { running: [] });
  assert.equal(pRe.codeTurns[0].prompt, '编辑重发');
  await h.nodePost('worker', 'result', {
    kind: 'code', sessionId: b.id, turnN: 1, seq: pRe.codeTurns[0].seq, status: 'completed', changedFiles: [],
  });
  const [rwc, rwr] = await h.post('/flow/code/revert', { action: 'rewind', id: b.id, turn: 1, revertFiles: false });
  assert.equal(rwc, 200);
  assert.equal(rwr.session.turns.length, 0);
});

test('复审补丁：下发了但节点没确认就停止直接收尾；一直不领取的轮次 10 分钟后报失败', async (t) => {
  const h = setupControlPlane(t);
  const settled = async (id) => { for (let k = 0; k < 100; k++) { const [, d] = await h.get('/flow/code/session', { id }); if (!d.running) return d; await new Promise((r) => setTimeout(r, 20)); } return (await h.get('/flow/code/session', { id }))[1]; };
  t.after(() => h.cleanup());
  await h.registerNode('lin-node');
  const [cc, brief] = await h.post('/flow/code/session', { action: 'create', env: 'node:lin-node', project: 'demo', executor: 'claude', permMode: 'ask' });
  assert.equal(cc, 200);

  // 1. 已下发（poll 拿走了），回包丢了节点不知道 -> 停止立刻收尾成 stopped，不等 90 秒租约标成节点断开
  await h.post('/flow/code/session', { action: 'send', id: brief.id, text: '第一轮' });
  const p1 = await h.nodePost('lin-node', 'poll', { running: [] });
  assert.equal(p1.codeTurns.length, 1);
  const [sc] = await h.post('/flow/code/session', { action: 'stop', id: brief.id });
  assert.equal(sc, 200);
  const d1 = await settled(brief.id);
  assert.equal(d1.running, false);
  assert.equal(d1.status, 'stopped');
  // 节点迟到的上报按过期轮次处理
  await Promise.resolve(h.nodePost('lin-node', 'events', { kind: 'code', sessionId: brief.id, turnN: 1, seq: 1, items: [{ evSeq: 1, at: h.clock(), op: 'activity', state: 'running', label: '迟到' }] })).catch(() => {});
  const [, d1b] = await h.get('/flow/code/session', { id: brief.id });
  assert.equal(d1b.running, false, '迟到的上报不能复活已收尾的轮次');

  // 2. 节点一直不确认：重发照旧，过了 10 分钟收尾成失败并说明原因
  await h.post('/flow/code/session', { action: 'send', id: brief.id, text: '第二轮' });
  assert.equal((await h.nodePost('lin-node', 'poll', { running: [] })).codeTurns.length, 1);
  h.advance(11 * 60 * 1000);
  const p2 = await h.nodePost('lin-node', 'poll', { running: [] });
  assert.equal((p2.codeTurns || []).length, 0, JSON.stringify(p2).slice(0, 300));
  const d2 = await settled(brief.id);
  assert.equal(d2.running, false);
  assert.equal(d2.turns.at(-1).status, 'failed');
  assert.ok(d2.msgs.some((m) => m.err && /一直没有领取/.test(m.text)));
});

test('节点会话步骤展开：节点上报的命令输出 / 后台标记 / MCP 输入 / 读取行范围照收，超限按协议拒', async (t) => {
  const h = setupControlPlane(t);
  t.after(() => h.cleanup());
  await h.registerNode('lin-node');
  const [, brief] = await h.post('/flow/code/session', { action: 'create', env: 'node:lin-node', project: 'demo', executor: 'claude', permMode: 'ask' });
  await h.post('/flow/code/session', { action: 'send', id: brief.id, text: '跑一下' });
  await h.nodePost('lin-node', 'poll', { running: [] });
  const at = h.clock();
  await h.nodePost('lin-node', 'events', { kind: 'code', sessionId: brief.id, turnN: 1, seq: 1, items: [
    { evSeq: 1, at, op: 'step_start', step: { id: 'b1', toolName: 'Bash', command: 'npm run dev', background: true } },
    { evSeq: 2, at, op: 'step_end', stepId: 'b1', status: 'done', output: 'started on 3000' },
    { evSeq: 3, at, op: 'step_start', step: { id: 'r1', toolName: 'Read', file: 'src/a.js', range: { from: 3, to: 6 } } },
    { evSeq: 4, at, op: 'step_start', step: { id: 'm1', toolName: 'mcp__github__search', input: '{"q":"vpsc"}' } },
    { evSeq: 5, at, op: 'step_end', stepId: 'm1', status: 'done', output: 'found 2' },
    { evSeq: 6, at, op: 'step_start', step: { id: 'sg1', toolName: 'Grep', parent: 'm1' } },
  ] });
  const [, d] = await h.get('/flow/code/session', { id: brief.id });
  const st = Object.fromEntries(d.turns[0].steps.map((x) => [x.id, x]));
  assert.equal(st.sg1.parent, 'm1', '子代理步骤挂在父步骤下');
  assert.equal(st.m1.parent, undefined);
  assert.equal(st.b1.background, true);
  assert.equal(st.b1.output, 'started on 3000');
  assert.deepEqual(st.r1.range, { from: 3, to: 6 });
  assert.equal(st.m1.input, '{"q":"vpsc"}');
  assert.equal(st.m1.output, 'found 2');
  // 协议上限：输出超过 3200 字整批拒收
  const proto = require('../node-proto.js');
  assert.throws(() => proto.checkCodeEvents({ v: 1, kind: 'code', sessionId: brief.id, turnN: 1, seq: 1, items: [{ evSeq: 6, at, op: 'step_end', stepId: 'b1', status: 'done', output: 'x'.repeat(3300) }] }));
  assert.throws(() => proto.checkCodeEvents({ v: 1, kind: 'code', sessionId: brief.id, turnN: 1, seq: 1, items: [{ evSeq: 7, at, op: 'step_start', step: { id: 'x', toolName: 'Grep', parent: 'p'.repeat(130) } }] }));
  // MCP 工具占用明细：合法行照收，缺名字 / 多字段 / 超 300 行整份拒
  const ctx = (rows) => ({ v: 1, sessionId: brief.id, turnN: 1, seq: 1, sid: 's', patch: { ctxMcpTools: rows } });
  assert.doesNotThrow(() => proto.checkCodeContext(ctx([{ tool: 'mcp__github__search', server: 'github', tokens: 1200 }, { server: 'fs', tokens: 300 }])));
  assert.doesNotThrow(() => proto.checkCodeContext(ctx(null)));
  assert.throws(() => proto.checkCodeContext(ctx([{ tokens: 5 }])));
  assert.throws(() => proto.checkCodeContext(ctx([{ server: 'a', tokens: 1, evil: 1 }])));
  assert.throws(() => proto.checkCodeContext(ctx(Array.from({ length: 301 }, () => ({ server: 'a', tokens: 1 })))));
});

test('节点会话附图：派单只带引用和 sha256，节点照 aid 下载；别的节点、别的图拿不到；旧节点写明要更新', async (t) => {
  const crypto = require('node:crypto');
  const h = setupControlPlane(t);
  t.after(() => h.cleanup());
  await h.registerNode('img-node', { codeImages: true });
  await h.registerNode('other-node', { codeImages: true });
  await h.registerNode('old-img-node');
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40, 9)]);
  const upload = () => h.cs.handle('/flow/code/attach', 'POST', new URLSearchParams({ name: 'ui.png' }), async (o) => (o && o.raw ? png : {}), 'console');

  // 旧节点没报 codeImages：不发出去，写明要更新
  const [, o1] = await upload();
  const [oc, ob] = await h.post('/flow/code/session', { action: 'send', env: 'node:old-img-node', project: 'demo', executor: 'claude', text: '看图', images: [o1.aid] });
  assert.equal(oc, 409);
  assert.match(ob.error, /版本太旧，更新后才能收图片/);

  // 新节点：派单带引用，不带图片内容
  const ids = [];
  for (let i = 0; i < 7; i++) ids.push((await upload())[1].aid);
  const [sc, sb] = await h.post('/flow/code/session', { action: 'send', env: 'node:img-node', project: 'demo', executor: 'claude', text: '照图改', images: ids });
  assert.equal(sc, 200, sb.error);
  const poll = await h.nodePost('img-node', 'poll', { running: [] });
  const spec = poll.codeTurns[0];
  const sha = crypto.createHash('sha256').update(png).digest('hex');
  assert.equal(spec.images.length, 7);
  assert.deepEqual(spec.images[0], { aid: ids[0], name: 'ui.png', mime: 'image/png', size: png.length, sha256: sha });
  assert.ok(!JSON.stringify(spec).includes(png.toString('base64')));
  const [, ss] = await h.get('/flow/code/session', { id: sb.id });
  assert.equal(ss.msgs.find((m) => m.role === 'user').images.length, 7);

  // 节点照 aid 下载，内容和 sha256 对得上
  const got = await h.nodePost('img-node', 'code-image', { sessionId: sb.id, turnN: spec.turnN, seq: spec.seq, aid: ids[3] });
  assert.equal(got.aid, ids[3]);
  assert.equal(crypto.createHash('sha256').update(Buffer.from(got.base64, 'base64')).digest('hex'), sha);
  // 别的节点拿不到；这一轮没有的图拿不到；轮次对不上拿不到
  await assert.rejects(h.nodePost('other-node', 'code-image', { sessionId: sb.id, turnN: spec.turnN, seq: spec.seq, aid: ids[3] }), (e) => e.status === 403);
  await assert.rejects(h.nodePost('img-node', 'code-image', { sessionId: sb.id, turnN: spec.turnN, seq: spec.seq, aid: o1.aid }), (e) => e.status === 404);
  await assert.rejects(h.nodePost('img-node', 'code-image', { sessionId: sb.id, turnN: spec.turnN, seq: spec.seq + 1, aid: ids[3] }), (e) => e.status === 404);
  // 协议：aid 格式不对、多余字段整条拒
  assert.throws(() => proto.checkCodeImageReq({ v: 1, sessionId: sb.id, turnN: 1, seq: 1, aid: '../x' }), /aid/);
  assert.throws(() => proto.checkCodeTurnSpec({ ...spec, images: [{ ...spec.images[0], data: 'x' }] }), /images/);
  assert.throws(() => proto.checkCodeTurnSpec({ ...spec, images: [{ ...spec.images[0], sha256: 'zz' }] }), /sha256/);
  proto.checkCodeTurnSpec(spec);
});

test('UX-C ①a 新节点：按轮快照随结果回来，撤销 / 回到这里 / 看差异走节点，终端只给命令、聊完补回来', async (t) => {
  const h = setupControlPlane(t);
  t.after(() => h.cleanup());
  await h.registerNode('worker', { extra: { codeSnapshot: true, codeSafeRewind2: true, codeTerminal: true } });
  const A = 'a'.repeat(40), B = 'b'.repeat(40), C = 'c'.repeat(40), D = 'd'.repeat(40), E = 'e'.repeat(40);
  // 控制面发起一个要节点做的操作 → 节点 poll 领到 → 回包
  async function viaNode(promise, kind, data, check = () => {}) {
    let p;
    for (let i = 0; i < 100; i++) {
      await delay(20);
      p = await h.nodePost('worker', 'poll', { running: [] });
      if (p.codeReads?.length) break;
    }
    assert.equal(p.codeReads?.[0]?.kind, kind);
    check(p.codeReads[0]);
    await h.nodePost('worker', 'code-read', { id: p.codeReads[0].id, ok: true, data });
    return p.codeReads[0];
  }

  const [, b] = await h.post('/flow/code/session', { action: 'send', env: 'node:worker', project: 'demo', executor: 'codex', text: '改文件' });
  const p1 = await h.nodePost('worker', 'poll', { running: [] });
  assert.deepEqual(p1.codeTurns[0].snap, { base: true });
  await h.nodePost('worker', 'result', {
    kind: 'code', sessionId: b.id, turnN: 1, seq: p1.codeTurns[0].seq, status: 'completed', sid: 'thr-1', turnId: 'turn-1',
    snap: { isGit: true, base: A, start: B, end: C },
    changedFiles: [{ st: 'M', path: 'src/a.js', add: 1, del: 0, bin: false }],
  });
  const [, d1] = await h.get('/flow/code/session', { id: b.id });
  assert.equal(d1.canRevert, true);
  assert.equal(d1.turns[0].canRevert, true);

  // 第 2 轮：起点接在第 1 轮终点
  await h.post('/flow/code/session', { action: 'send', id: b.id, text: '再改' });
  const p2 = await h.nodePost('worker', 'poll', { running: [] });
  assert.deepEqual(p2.codeTurns[0].snap, { prev: C });
  await h.nodePost('worker', 'result', {
    kind: 'code', sessionId: b.id, turnN: 2, seq: p2.codeTurns[0].seq, status: 'completed', sid: 'thr-1', turnId: 'turn-2',
    snap: { isGit: true, start: D, end: E }, changedFiles: [{ st: 'A', path: 'src/b.js', add: 3, del: 0, bin: false }],
  });

  // 看这一轮差异：节点按快照算
  const vReq = h.get('/flow/code/view', { id: b.id, scope: 'turn', turn: '2' });
  await viaNode(vReq, 'session-view', { scope: 'turn', turn: 2, isGit: true, canRevert: true, fileList: [{ path: 'src/b.js' }],
    patch: 'diff --git a/.env b/.env\n+private-value\ndiff --git a/src/b.js b/src/b.js\n+visible\n' }, (r) => {
    assert.equal(r.session.turns[1].startCommit, D);
    assert.equal(r.turn, 2);
  });
  assert.equal((await vReq)[1].fileList[0].path, 'src/b.js');
  assert.equal((await vReq)[1].patch, 'diff --git a/src/b.js b/src/b.js\n+visible\n');

  // 按轮撤销
  const rtReq = h.post('/flow/code/revert', { action: 'revert-turn', id: b.id, turn: 1 });
  await viaNode(rtReq, 'revert-turn', { ok: true, turn: 1, files: [{ path: 'src/a.js' }] }, (r) => assert.equal(r.session.baseCommit, A));
  assert.equal((await rtReq)[0], 200);

  // 按文件撤销：节点回的 revertedFiles 记进那一轮，不回给界面
  const rfReq = h.post('/flow/code/revert', { action: 'revert-file', id: b.id, path: 'src/b.js', turn: 2 });
  await viaNode(rfReq, 'revert-file', { ok: true, path: 'src/b.js', action: 'restored', turn: 2, revertedFiles: ['src/b.js'] });
  const [rfc, rfr] = await rfReq;
  assert.equal(rfc, 200);
  assert.equal(rfr.revertedFiles, undefined);

  // 回到第 2 轮：走新版安全撤回（prepare → apply → ref-promote → refs-clean），不调 restore
  const U = 'f'.repeat(40);
  const stBefore = { type: 'file', oid: '1'.repeat(40) };
  const stTarget = { type: 'absent', oid: '' };
  const rwReq = h.post('/flow/code/revert', { action: 'rewind', id: b.id, turn: 2 });
  await viaNode(rwReq, 'rewind-prepare', {
    ok: true, action: 'rewind-prepare', realCwd: '/srv/demo', targetCommit: D, undoCommit: U, tempTag: 'undo-tmp-test1',
    items: [{ path: 'src/b.js', expectedState: stBefore, targetState: stTarget }], kept: [],
  }, (r) => assert.equal(r.turn, 2));
  await viaNode(rwReq, 'rewind-apply', {
    ok: true, action: 'rewind-apply', undoCommit: U, tempTag: 'undo-tmp-test1', realCwd: '/srv/demo',
    files: [{ path: 'src/b.js', action: 'deleted', beforeState: stBefore, afterState: stTarget }], kept: [],
  }, (r) => {
    assert.equal(r.undoCommit, U);
    assert.equal(r.items.length, 1);
  });
  await viaNode(rwReq, 'rewind-ref-promote', { ok: true }, (r) => {
    assert.equal(r.tempTag, 'undo-tmp-test1');
    assert.equal(r.commit, U);
  });
  await viaNode(rwReq, 'refs-clean', { ok: true, removed: 2 }, (r) => assert.deepEqual(r.turns, [2]));
  const [rwc, rwr] = await rwReq;
  assert.equal(rwc, 200);
  assert.equal(rwr.session.turns.length, 1);
  assert.deepEqual(rwr.restoredFiles, [{ path: 'src/b.js', action: 'deleted' }]);
  assert.equal(rwr.undo?.files, 1);

  // 终端互切：codex 没有终端
  const [tc0] = await h.post('/flow/code/session', { action: 'terminal', id: b.id });
  assert.equal(tc0, 400);

  // Claude 会话：别的节点不开窗口，只给命令；终端开着时不许在网页发；补回来后接着用
  const [, c] = await h.post('/flow/code/session', { action: 'send', env: 'node:worker', project: 'demo', executor: 'claude', text: '你好' });
  const p3 = await h.nodePost('worker', 'poll', { running: [] });
  await h.nodePost('worker', 'result', { kind: 'code', sessionId: c.id, turnN: 1, seq: p3.codeTurns[0].seq, status: 'completed', sid: 'sid-c', snap: { isGit: false } });
  const [, dc] = await h.get('/flow/code/session', { id: c.id });
  assert.equal(dc.terminal, true);
  assert.equal(dc.canRevert, false);
  const toReq = h.post('/flow/code/session', { action: 'terminal', id: c.id });
  await viaNode(toReq, 'term-open', { opened: false, cmd: 'cd /srv/demo && claude --resume sid-c', offset: 42 }, (r) => {
    assert.equal(r.window, false);
    assert.equal(r.sid, 'sid-c');
  });
  const [toc, tor] = await toReq;
  assert.equal(toc, 200);
  assert.equal(tor.terminalOpen, true);
  assert.match(tor.nodeTerm.cmd, /claude --resume sid-c/);
  const [sc] = await h.post('/flow/code/session', { action: 'send', id: c.id, text: '网页里发' });
  assert.equal(sc, 409);
  const tiReq = h.post('/flow/code/session', { action: 'terminal-import', id: c.id });
  await viaNode(tiReq, 'term-import', { rows: [{ role: 'user', text: '终端问' }, { role: 'assistant', text: '终端答' }], offset: 99, size: 99 }, (r) => assert.equal(r.offset, 42));
  const [tic, tir] = await tiReq;
  assert.equal(tic, 200);
  assert.equal(tir.terminalOpen, undefined);
  assert.deepEqual(tir.msgs.filter((m) => m.via === 'terminal').map((m) => m.text), ['终端问', '终端答']);

  // 删会话：顺带清节点上的快照引用（不带副本编号）
  const delReq = h.post('/flow/code/session', { action: 'delete', id: b.id });
  await viaNode(delReq, 'refs-clean', { ok: true, removed: 3 }, (r) => { assert.equal(r.turns, undefined); assert.equal(r.forkId, undefined); });
  assert.equal((await delReq)[0], 200);
});

test('UX-C ①b 节点会话从此处分叉：节点建独立副本、复制引用、截会话文件；分叉轮次带副本编号；带回、删分叉删副本；旧节点 501', async (t) => {
  const h = setupControlPlane(t);
  t.after(() => h.cleanup());
  await h.registerNode('worker', { extra: { codeSnapshot: true, codeSafeRewind2: true, codeTerminal: true } });
  await h.registerNode('old', {});
  const A = 'a'.repeat(40), B = 'b'.repeat(40), C = 'c'.repeat(40);
  async function nextRead(kind) {
    let p;
    for (let i = 0; i < 150; i++) {
      await delay(20);
      p = await h.nodePost('worker', 'poll', { running: [] });
      if (p.codeReads?.length) break;
    }
    assert.equal(p.codeReads?.[0]?.kind, kind);
    return p.codeReads[0];
  }
  const reply = (r, data) => h.nodePost('worker', 'code-read', { id: r.id, ok: true, data });

  const [, b] = await h.post('/flow/code/session', { action: 'send', env: 'node:worker', project: 'demo', executor: 'claude', text: '第一问' });
  const p1 = await h.nodePost('worker', 'poll', { running: [] });
  await h.nodePost('worker', 'result', {
    kind: 'code', sessionId: b.id, turnN: 1, seq: p1.codeTurns[0].seq, status: 'completed', sid: 'cl-sid-1',
    snap: { isGit: true, base: A, start: B, end: C }, changedFiles: [{ st: 'A', path: 'a.txt', add: 1, del: 0, bin: false }],
  });
  const [, d1] = await h.get('/flow/code/session', { id: b.id });
  assert.equal(d1.turns[0].fork, 'exact');

  const fReq = h.post('/flow/code/session', { action: 'fork', id: b.id, turn: 1 });
  const wa = await nextRead('worktree-add');
  assert.equal(wa.sessionId, b.id);
  assert.equal(wa.commit, C);
  assert.match(wa.forkId, /^cs[\w-]{8,80}$/);
  await reply(wa, { ok: true, cwd: '/data/code-forks/' + wa.forkId });
  const rc = await nextRead('refs-copy');
  assert.equal(rc.forkId, undefined);
  assert.equal(rc.to, wa.forkId);
  assert.deepEqual(rc.turns, [1]);
  await reply(rc, { ok: true, copied: 3 });
  const fc = await nextRead('fork-claude');
  assert.equal(fc.sessionId, b.id, '按原会话找会话文件');
  assert.equal(fc.forkId, wa.forkId, '新会话文件放到副本目录名下');
  assert.deepEqual([fc.sid, fc.texts, fc.keep], ['cl-sid-1', ['第一问'], 1]);
  await reply(fc, { ok: true, sid: 'cl-fork-1', rows: 2 });
  const [cf, fk] = await fReq;
  assert.equal(cf, 200, fk.error);
  assert.equal(fk.id, wa.forkId, '副本编号就是分叉会话号');
  assert.equal(fk.sid, 'cl-fork-1');
  assert.equal(fk.forkOf.copy, true);
  assert.equal(fk.turns[0].canRevert, true);

  // 分叉里发一句：轮次带副本编号、续新会话号
  await h.post('/flow/code/session', { action: 'send', id: fk.id, text: '分叉里改' });
  const p2 = await h.nodePost('worker', 'poll', { running: [] });
  assert.equal(p2.codeTurns[0].forkId, fk.id);
  assert.equal(p2.codeTurns[0].sid, 'cl-fork-1');
  assert.deepEqual(p2.codeTurns[0].snap, { prev: C });
  await h.nodePost('worker', 'result', { kind: 'code', sessionId: fk.id, turnN: 2, seq: p2.codeTurns[0].seq, status: 'completed', sid: 'cl-fork-1', snap: { isGit: true, start: C, end: B } });

  // 带回：节点拿分叉点快照算补丁
  const bReq = h.post('/flow/code/session', { action: 'bring-back', id: fk.id });
  const bb = await nextRead('bring-back');
  assert.deepEqual([bb.forkId, bb.commit, bb.dryRun], [fk.id, C, false]);
  await reply(bb, { ok: false, conflict: true, conflicts: ['a.txt'], files: [{ path: 'a.txt', add: 1, del: 1 }] });
  const [, br] = await bReq;
  assert.deepEqual([br.ok, br.conflicts], [false, ['a.txt']]);

  // 删分叉：清引用（不带副本编号）后删副本
  const dReq = h.post('/flow/code/session', { action: 'delete', id: fk.id });
  const rcl = await nextRead('refs-clean');
  assert.equal(rcl.forkId, undefined);
  await reply(rcl, { ok: true });
  const wr = await nextRead('worktree-remove');
  assert.equal(wr.forkId, fk.id);
  await reply(wr, { ok: true });
  assert.equal((await dReq)[0], 200);

  // 旧节点：不让分叉
  const [, o] = await h.post('/flow/code/session', { action: 'send', env: 'node:old', project: 'demo', executor: 'claude', text: '问' });
  const po = await h.nodePost('old', 'poll', { running: [] });
  await h.nodePost('old', 'result', { kind: 'code', sessionId: o.id, turnN: 1, seq: po.codeTurns[0].seq, status: 'completed', sid: 's1' });
  const [, od] = await h.get('/flow/code/session', { id: o.id });
  assert.equal(od.turns[0].fork, undefined);
  const [oc, ob] = await h.post('/flow/code/session', { action: 'fork', id: o.id, turn: 1 });
  assert.equal(oc, 501);
  assert.equal(ob.code, 'NODE_SNAPSHOT_UNSUPPORTED');
});

test('存底不卡对话 I：节点报了写闸门就让轮前快照走闸门；存底没成功这轮不给恢复并提示；没挂上钩子下一轮退回老办法，老节点不带', async (t) => {
  const h = setupControlPlane(t);
  t.after(() => h.cleanup());
  await h.registerNode('worker', { extra: { codeSnapshot: true, codeSafeRewind2: true, codeWriteGate: true } });
  await h.registerNode('old', { extra: { codeSnapshot: true, codeSafeRewind2: true } });
  const A = 'a'.repeat(40), B = 'b'.repeat(40), C = 'c'.repeat(40);
  const [, b] = await h.post('/flow/code/session', { action: 'send', env: 'node:worker', project: 'demo', executor: 'codex', text: '改文件' });
  const p1 = await h.nodePost('worker', 'poll', { running: [] });
  assert.deepEqual(p1.codeTurns[0].snap, { base: true, gate: true });
  await h.nodePost('worker', 'result', {
    kind: 'code', sessionId: b.id, turnN: 1, seq: p1.codeTurns[0].seq, status: 'completed', sid: 'thr-1', turnId: 'turn-1',
    snap: { isGit: true, base: A, end: C, noSnap: 'failed', noSnapText: '磁盘满了' },
    changedFiles: [{ st: 'M', path: 'src/a.js', add: 1, del: 0, bin: false }],
  });
  const [, d1] = await h.get('/flow/code/session', { id: b.id });
  assert.equal(d1.turns[0].canRevert, false, '没有轮前快照的这一轮不能一键恢复');
  assert.ok(d1.msgs.some(m => m.role === 'sys' && m.text.includes('这一轮的改动不能一键恢复') && m.text.includes('磁盘满了')));

  await h.post('/flow/code/session', { action: 'send', id: b.id, text: '再改' });
  const p2 = await h.nodePost('worker', 'poll', { running: [] });
  assert.equal(p2.codeTurns[0].snap.gate, true);
  await h.nodePost('worker', 'result', {
    kind: 'code', sessionId: b.id, turnN: 2, seq: p2.codeTurns[0].seq, status: 'completed', sid: 'thr-1', turnId: 'turn-2',
    snap: { isGit: true, start: B, end: C, noHook: true }, changedFiles: [],
  });
  await h.post('/flow/code/session', { action: 'send', id: b.id, text: '第三轮' });
  const p3 = await h.nodePost('worker', 'poll', { running: [] });
  assert.equal(p3.codeTurns[0].snap.gate, undefined, '钩子没挂上过：后面的轮先拍快照再跑');

  const [, o] = await h.post('/flow/code/session', { action: 'send', env: 'node:old', project: 'demo', executor: 'codex', text: '改文件' });
  const po = await h.nodePost('old', 'poll', { running: [] });
  assert.equal(po.codeTurns[0].sessionId, o.id);
  assert.deepEqual(po.codeTurns[0].snap, { base: true }, '老节点不带闸门，照旧先拍快照再跑');
});

test('存底不卡对话 I：节点端轮前快照挂在写闸门后面，执行者先开跑、改文件前等快照；钩子没挂上就不记起点并报回控制面', async (t) => {
  const h = setupControlPlane(t, { local: { dirs: () => [] } });
  const node = 'local-pc', p = '/flow/code/session', projects = [{ id: 'demo', label: '项目', path: h.proj }];
  const { execFileSync } = require('node:child_process');
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: h.proj, stdio: 'pipe' });
  git('init', '-q');
  fs.writeFileSync(path.join(h.proj, 'a.txt'), 'a0\n');
  git('add', '-A'); git('commit', '-qm', 'init');
  await h.registerNode(node, { projects, extra: { codeSnapshot: true, codeSafeRewind2: true, codeWriteGate: true } });
  const dir = path.join(h.home, 'worker');
  fs.mkdirSync(dir);
  const runner = require('./fixtures/window.js').approvedCodeRunner({
    dir, owner: h.home, gitBin: 'git', post: (route, payload) => h.nodePost(node, route, payload),
  });
  t.after(async () => { await runner.stop(); await h.cleanup(); });
  const d = runner._t.driver;
  t.mock.method(d, 'ensurePermProbed', async () => {});
  t.mock.method(d, 'validatePermMode', () => ({ cap: {} }));
  t.mock.method(d, 'gateSupport', () => ({ ok: true }));
  const seen = [];
  let missHook = false;
  t.mock.method(d, 'runTurn', async ctx => {
    seen.push(Boolean(ctx.gate));
    if (missHook) { ctx.gate.hookMissed('Bash'); return {}; }
    const r = await ctx.gate.wait();
    assert.equal(r.go, true);
    fs.writeFileSync(path.join(h.proj, 'a.txt'), 'a1\n');
    return {};
  });
  const settle = async (id) => {
    const end = Date.now() + 6000;
    let s = (await h.get(p, { id }))[1];
    while (s.running && Date.now() < end) { await delay(10); s = (await h.get(p, { id }))[1]; }
    assert.equal(s.running, false, '这一轮没收尾');
    return s;
  };
  const [, { id }] = await h.post(p, { action: 'send', env: 'node:' + node, project: 'demo', executor: 'codex', text: '改文件' });
  const { codeTurns: [s1] } = await h.nodePost(node, 'poll', { running: [] });
  assert.deepEqual(s1.snap, { base: true, gate: true });
  runner.startTurn(s1, { projects });
  const d1 = await settle(id);
  assert.equal(d1.turns[0].canRevert, true, '闸门放行前拍好的轮前快照照样能恢复');
  assert.match(String(git('for-each-ref', '--format=%(refname)', 'refs/vpsc/code/')), /t1-start/);
  assert.equal(fs.readFileSync(path.join(h.proj, 'a.txt'), 'utf8'), 'a1\n');

  missHook = true;
  await h.post(p, { action: 'send', id, text: '再改' });
  const { codeTurns: [s2] } = await h.nodePost(node, 'poll', { running: [] });
  assert.equal(s2.snap.gate, true);
  runner.startTurn(s2, { projects });
  const d2 = await settle(id);
  assert.deepEqual(seen, [true, true]);
  assert.equal(d2.turns[1].canRevert, false, '钩子没挂上：起点快照可能晚于改动，不当作可恢复的起点');
  await h.post(p, { action: 'send', id, text: '第三轮' });
  const { codeTurns: [s3] } = await h.nodePost(node, 'poll', { running: [] });
  assert.equal(s3.snap.gate, undefined, '之后的轮退回先拍快照再跑');
});
