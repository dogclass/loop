'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { approvedCodeRunner: createNodeCodeSessions } = require('../../remote/test/fixtures/window.js');

const spec = {
  sessionId: 'cs1234567890', turnN: 1, seq: 1, project: 'demo', subdir: '',
  executor: 'claude', model: '', effort: '', slot: 'default', permMode: 'ask',
  prompt: '只跑一次', sid: '', expectResume: false, sessionAllows: [], todos: [],
};

function projectDirs() {
  // Windows 的临时目录通常在受保护的 AppData 下。登记项目时会展开 8.3 短名并拒绝该目录，
  // 启动会在探测权限前结束，等不到用例要中止的阶段。
  const tmp = fs.realpathSync.native(os.tmpdir());
  const parent = process.platform === 'win32' || tmp.split(path.sep).some(s => /^appdata$/i.test(s)) ? os.homedir() : tmp;
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'vpsc-node-code-')));
  const dir = path.join(root, 'state'), project = path.join(root, 'project');
  fs.mkdirSync(dir); fs.mkdirSync(project);
  return { root, dir, project };
}

function closeProjectAfter(t, root, runner, cs) {
  t.after(async () => {
    await runner.stop();
    await cs?.close();
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
}

function waitForStage(runner, ready, results) {
  const task = runner.tasks()[0];
  assert.ok(task, results.at(-1)?.errText);
  return Promise.race([ready, task.then(() => { throw Error(results.at(-1)?.errText || '未进入预期阶段就已结束'); })]);
}

test('逐单 Code 在执行前核对窗口签名，伪造的轮次、批准和回答不能越过等待', async t => {
  const { root, dir, project } = projectDirs();
  const { codeAction } = require('../../remote/window-proof.js');
  const sign = require('../../remote/test/fixtures/window.js').testWindow(dir);
  const cfg = { name: 'win', projects: [{ id: spec.project, path: project }] };
  const signed = (kind, value, at) => ({ ...value, windowProof: sign(codeAction(kind, cfg.name, value), at).windowProof });
  const results = [];
  let mode = 'window';
  const runner = require('../../local/node-code-session.js').createNodeCodeSessions({
    dir, owner: root, hostPlatform: 'win32', publicKey: sign.publicKey, gitBin: 'unused',
    executionMode: () => mode,
    post: async (route, b) => { if (route === 'result') results.push(b); },
  });
  closeProjectAfter(t, root, runner);
  const d = runner._t.driver;
  const probe = t.mock.method(d, 'ensurePermProbed', async () => {});
  t.mock.method(d, 'validatePermMode', () => ({ cap: {} }));
  t.mock.method(require('../../remote/code-view.js'), 'snapshotTree', async () => ({}));
  let approval, answer, notifyApproval, notifyQuestion;
  const asking = new Promise(resolve => { notifyApproval = resolve; });
  const choosing = new Promise(resolve => { notifyQuestion = resolve; });
  const run = t.mock.method(d, 'runTurn', async ctx => {
    const a = ctx.requestApproval({ tool: 'Bash', kind: 'execute', command: 'npm test' });
    notifyApproval(runner.running()[0].waitingId);
    approval = await a;
    const q = ctx.requestQuestion([{ id: 'q', question: '继续？' }]);
    notifyQuestion(runner.running()[0].waitingId);
    answer = await q;
    return {};
  });
  const good = signed('code-turn', spec);
  for (const bad of [spec, { ...good, permMode: 'auto' }, { ...good, prompt: '任意命令' },
    { ...good, sessionAllows: ['tool:Bash'] }, signed('code-turn', spec, Date.now() - 180000)]) {
    runner.startTurn(bad, cfg);
    assert.equal(runner.hasActive(), false);
    assert.match(results.at(-1).errText, /签名|时间无效/);
  }
  assert.equal(probe.mock.callCount(), 0);
  assert.equal(runner._t.dedupSet.size, 0);
  runner.startTurn(good, cfg);
  const aid = await waitForStage(runner, asking, results);
  mode = 'bwrap'; // 原来这轮在 Windows 上，节点设置变化也不能让决定免签。
  const turn = { sessionId: spec.sessionId, turnN: 1, seq: 1 };
  const bare = { ...turn, id: aid, kind: 'approval', decision: 'allow' };
  const allow = signed('code-decision', bare);
  runner.applyDecisions([bare, { ...allow, decision: 'allow_session' }, { ...allow, seq: 2 }]);
  assert.equal(runner._t.pendingApprovals.has(aid), true);
  runner.applyDecisions([allow]);
  const qid = await waitForStage(runner, choosing, results);
  assert.equal(approval.decision, 'allow');
  const choice = signed('code-decision', { ...turn, id: qid, kind: 'question', answers: { q: '否' } });
  runner.applyDecisions([{ ...choice, answers: { q: '是' } }]);
  assert.equal(runner._t.pendingQuestions.has(qid), true);
  runner.applyDecisions([choice]);
  await Promise.all(runner.tasks());
  assert.deepEqual(answer.answers, { q: '否' });
  assert.equal(results.at(-1).status, 'completed');
  runner.startTurn(good, cfg);
  runner.startTurn({ ...spec, seq: 2 }, { ...cfg, isolation: 'bwrap' });
  assert.match(results.at(-1).errText, /沙箱不可用/);
  assert.equal(run.mock.callCount(), 1);
});

test('无人值守 Code 的探测和正式进程都经 bwrap，临时家目录与批准桥按轮清理，沙箱失败不降级', async t => {
  const { root, dir, project } = projectDirs();
  const http = require('node:http');
  const { PassThrough } = require('node:stream');
  const { EventEmitter } = require('node:events');
  const ref = path.join(root, 'ref');
  fs.mkdirSync(ref);
  fs.mkdirSync(path.join(project, '.git'));
  fs.mkdirSync(path.join(root, '.claude'));
  const secret = 'fake-credential-for-test-only';
  fs.writeFileSync(path.join(root, '.claude', '.credentials.json'), JSON.stringify({ accessToken: secret }));
  const cfg = { name: 'linux', isolation: 'bwrap', resourceLimits: { cpuSeconds: 600 },
    projects: [{ id: spec.project, path: project }, { id: 'ref', path: ref }] };
  // 在 Windows 上也检查 Linux 命令构造。只替换系统边界，不要求测试机安装 bwrap 或有监听权限。
  for (const name of ['getuid', 'getgid']) if (!process[name]) {
    process[name] = () => 1000;
    t.after(() => { delete process[name]; });
  }
  const sockets = [], calls = [], results = [], events = [];
  let fail = false, perm, prompt = '';
  t.mock.method(http.Server.prototype, 'listen', function(socket, done) {
    if (fail) throw Error('测试代理启动失败');
    sockets.push(socket);
    queueMicrotask(done);
    return this;
  });
  t.mock.method(require('../../remote/code-view.js'), 'snapshotTree', async () => ({}));
  const runner = require('../../local/node-code-session.js').createNodeCodeSessions({
    dir, owner: root, hostPlatform: 'linux', executionMode: () => 'bwrap', gitBin: 'unused',
    codeBins: { claude: { cmd: process.execPath, args: ['--test-cli'] } },
    codeExecFileSync(exe, args, opts) {
      calls.push({ exe, args, opts });
      return '2.1.3 --permission-mode <mode> (default, auto) --permission-prompt-tool';
    },
    codeSpawn(exe, args, opts) {
      calls.push({ exe, args, opts });
      const p = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
      const main = args.includes('--mcp-config');
      if (main) {
        perm = JSON.parse(fs.readFileSync(args[args.indexOf('/run/vpsc-code-perm.json') - 1], 'utf8'));
        p.stdin.on('data', b => { prompt += b.toString(); });
      }
      queueMicrotask(() => {
        p.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', tools: ['Read'], session_id: 's-1' }) + '\n');
        if (main) p.stdout.write(JSON.stringify({ type: 'result', result: '正常回复' }) + '\n');
        p.emit('close', 0);
      });
      return p;
    },
    post: async (route, b) => { if (route === 'result') results.push(b); else if (route === 'events') events.push(...b.items); },
  });
  closeProjectAfter(t, root, runner);
  assert.equal(await runner.probeCaps(), null);
  assert.equal(calls.length, 0);
  runner.startTurn({ ...spec, refProjects: ['ref'] }, cfg);
  await Promise.all(runner.tasks());
  assert.equal(results[0].status, 'completed', results[0].errText);
  assert.equal(prompt, spec.prompt);
  assert.ok(events.some(e => e.op === 'text' && e.text === '正常回复'));
  assert.equal(calls.length, 3);
  assert.ok(calls[0].args.includes('--help'));
  assert.ok(calls[1].args.includes('--no-session-persistence'));
  const { args } = calls[2];
  const after = (a, k) => a[a.indexOf(k) + 1];
  for (const { exe, args: a, opts } of calls) {
    assert.equal(exe, '/usr/bin/prlimit');
    assert.equal(after(a, '--'), '/usr/bin/bwrap');
    assert.ok(a.includes('--unshare-net') && a.includes('--clearenv') && a.includes('--cpu=600:601'));
    assert.equal(a[a.indexOf(project) - 1], a === args ? '--bind' : '--ro-bind');
    assert.equal(after(a, project), '/work');
    assert.equal(a[a.indexOf(path.join(project, '.git')) - 1], '--ro-bind');
    assert.equal(a[a.indexOf(ref) - 1], '--ro-bind');
    assert.equal(after(a, ref), '/run/vpsc-refs/0');
    assert.equal(after(a, '--chdir'), a === args ? '/work' : '/tmp');
    assert.ok(a.indexOf('--test-cli') > a.indexOf('/run/vpsc-relay.js'));
    assert.equal(opts.cwd, '/');
    assert.equal(opts.shell, false);
    assert.deepEqual(opts.env, require('../../remote/sandbox.js').cleanEnv);
    assert.equal(a.includes(root) || a.includes(dir) || a.includes(secret), false);
  }
  assert.equal(after(args, '--add-dir'), '/run/vpsc-refs/0');
  assert.equal(after(args, 'CLAUDE_CONFIG_DIR'), '/home/worker/claude');
  assert.equal(perm.sessionId, spec.sessionId);
  assert.equal(perm.callbackUrl, 'http://unix/code-perm');
  assert.match(perm.token, /^[0-9a-f]{48}$/);
  assert.ok(!JSON.stringify(args).includes(perm.token));
  assert.equal(sockets.length, 2);
  assert.equal(after(args, sockets[1]), '/run/vpsc-code-perm.sock');
  assert.equal(fs.existsSync(path.dirname(sockets[1])), false);
  fail = true;
  runner.startTurn({ ...spec, seq: 2 }, cfg);
  await Promise.all(runner.tasks());
  assert.equal(results[1].status, 'failed');
  assert.match(results[1].errText, /测试代理启动失败/);
  assert.equal(calls.length, 3);
});

function setup(t, raw) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-dedup-'));
  const file = path.join(dir, 'code-dedup.json'), posted = [];
  if (raw !== undefined) fs.writeFileSync(file, raw);
  const runner = createNodeCodeSessions({ dir, owner: dir, post: async (route, b) => { posted.push({ route, ...b }); } });
  t.after(async () => { await runner.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  t.mock.method(runner._t.driver, 'cancelContextProbe', () => assert.fail('去重状态未确认，不能交给执行者'));
  return { runner, file, posted };
}

test('R1211-B2 去重文件损坏时保留原文件，拒收新轮次并明确告知控制面', t => {
  for (const raw of ['{', 'null', '{}', '{"keys":[null]}', '{"keys":["坏记录"]}']) {
    const { runner, file, posted } = setup(t, raw);
    runner.startTurn(spec, {});
    assert.equal(runner._t.active.size, 0);
    assert.equal(posted[0].route, 'result');
    assert.equal(posted[0].status, 'failed');
    assert.match(posted[0].errText, /去重.*(读取|损坏|检查)/);
    assert.equal(fs.readFileSync(file, 'utf8'), raw);
  }
});
test('R1211-B2 去重写入或同步失败不启动，不污染已记录的内存序号', t => {
  const saved = '{"keys":["cs1234567890:1:2"]}';
  for (const op of ['renameSync', 'fsyncSync']) {
    const { runner, file, posted } = setup(t, saved);
    // 窗口防重放记录也做 fsync，这里只让 code-dedup.json 的持久化失败。
    const open = fs.openSync, original = fs[op];
    let fd;
    const opened = t.mock.method(fs, 'openSync', (p, ...args) => {
      const result = open(p, ...args);
      if (String(p).startsWith(file + '.')) fd = result;
      return result;
    });
    const mock = t.mock.method(fs, op, (...args) => {
      if (op === 'renameSync' ? args[1] === file : args[0] === fd) throw Error('模拟写入失败');
      return original(...args);
    });
    runner.startTurn(spec, {});
    mock.mock.restore();
    opened.mock.restore();
    assert.equal(runner._t.active.size, 0);
    assert.deepEqual([...runner._t.dedupSet], ['cs1234567890:1:2']);
    assert.match(posted[0].errText, /去重.*写入/);
    assert.equal(fs.readFileSync(file, 'utf8'), saved);
    runner.startTurn({ ...spec, seq: 2 }, {});
    assert.match(posted[1].errText, /已经领过/);
  }
});
test('R1211-B2 首次记录在执行前持久化，滚动到 500 项，重启后仍拒绝重复执行', t => {
  const keys = Array.from({ length: 500 }, (_, i) => 'cs1234567890:2:' + (i + 1));
  const { runner, file } = setup(t, JSON.stringify({ keys }));
  const started = Error('已到达执行边界');
  runner._t.driver.cancelContextProbe.mock.mockImplementation(() => {
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).keys, [...keys.slice(1), 'cs1234567890:1:1']);
    throw started;
  });
  assert.throws(() => runner.startTurn(spec, {}), e => e === started);
  const next = setup(t, fs.readFileSync(file, 'utf8'));
  next.runner.startTurn(spec, {});
  assert.match(next.posted[0].errText, /已经领过/);
});

test('执行机第一轮只请求一次快照，上传阶段，快照中止或出错都不能再启动执行者', { timeout: 8000 }, async t => {
  const proto = require('../../remote/node-proto.js');
  const { root, dir, project } = projectDirs();
  const stages = [], results = [];
  const runner = createNodeCodeSessions({ dir, owner: root, gitBin: 'unused', post: async (route, payload) => {
    if (route === 'events') {
      proto.checkCodeEvents(payload);
      for (const item of payload.items) if (item.state === 'starting') stages.push(item.label);
    }
    if (route === 'result') { proto.checkCodeResult(payload); results.push(payload); }
  } });
  closeProjectAfter(t, root, runner);
  const d = runner._t.driver;
  t.mock.method(d, 'ensurePermProbed', async () => {});
  t.mock.method(d, 'validatePermMode', () => ({ cap: {} }));
  const run = t.mock.method(d, 'runTurn', async () => ({}));
  let ready;
  const waiting = new Promise(resolve => { ready = resolve; });
  const calls = [];
  t.mock.method(require('../../remote/code-view.js'), 'takeSnapshot', async (cwd, sid, tag, opts) => {
    calls.push([sid, tag, opts.withBase]);
    opts.step('拍基线和轮前快照');
    if (calls.length > 1) throw Error('无法写入快照');
    ready(opts.signal);
    await new Promise((resolve, reject) => opts.signal.addEventListener('abort', () => reject(opts.signal.reason), { once: true }));
  });
  const cfg = { projects: [{ id: spec.project, path: project }] };
  runner.startTurn({ ...spec, snap: { base: true } }, cfg);
  const signal = await waitForStage(runner, waiting, results);
  await runner.flush();
  assert.deepEqual(stages, ['核对项目目录', '探测权限', '检查仓库', '拍基线和轮前快照']);
  const task = runner.tasks()[0];
  runner.cancelTurns([{ sessionId: spec.sessionId, turnN: 1, seq: 1 }]);
  assert.equal(signal.aborted, true);
  await task;
  assert.equal(results[0].status, 'stopped');
  assert.deepEqual(calls, [[spec.sessionId, 't1-start', true]]);
  runner.startTurn({ ...spec, seq: 2, snap: { base: true } }, cfg);
  await Promise.all(runner.tasks());
  assert.equal(results[1].status, 'failed');
  assert.match(results[1].errText, /无法写入快照/);
  assert.equal(run.mock.callCount(), 0);
});

test('执行机遇到 Git 拒绝的仓库照常执行，控制面两轮只显示一次原因', async t => {
  const proto = require('../../remote/node-proto.js');
  const { root, dir, project } = projectDirs();
  fs.writeFileSync(path.join(project, '.git'), 'gitdir: unavailable');
  const node = { name: 'worker', online: true, codeSession: true, codeSnapshot: true,
    projects: [{ id: spec.project, path: project }], executors: [{ id: spec.executor }] };
  const cs = require('../../remote/code-session.js')({ HOME: root, CONF_DIR: dir, getNodes: () => [node] });
  const results = [];
  const runner = createNodeCodeSessions({ dir, owner: root, gitBin: { cmd: process.execPath, args: ['-e',
    "require('fs').writeSync(2, 'fatal: detected dubious ownership in repository at hidden-dir'); process.exitCode = 128", '--'] },
    post: async (route, payload) => {
      if (route === 'events') return cs.nodeBridge.onEvents(node.name, proto.checkCodeEvents(payload));
      proto.checkCodeResult(payload);
      results.push(payload);
      return cs.nodeBridge.onResult(node.name, payload);
    } });
  closeProjectAfter(t, root, runner, cs);
  const d = runner._t.driver;
  t.mock.method(d, 'ensurePermProbed', async () => {});
  t.mock.method(d, 'validatePermMode', () => ({ cap: {} }));
  const run = t.mock.method(d, 'runTurn', async () => ({}));
  let id;
  for (const text of ['第一轮', '第二轮']) {
    const [status, sent] = await cs.handle('/flow/code/session', 'POST', new URLSearchParams(), () =>
      ({ action: 'send', id, text, env: 'node:worker', project: spec.project, executor: spec.executor }), 'console');
    assert.equal(status, 200, sent.error);
    id = sent.id;
    const [turn] = cs.nodeBridge.dispatch(node.name).codeTurns;
    runner.startTurn(turn, node);
    await Promise.all(runner.tasks());
    assert.equal(results.at(-1)?.status, 'completed', results.at(-1)?.errText);
    assert.deepEqual(results.at(-1).snap, { isGit: false });
  }
  assert.equal(run.mock.callCount(), 2);
  const notes = cs._t.sessions.get(id).msgs.filter(m => m.role === 'sys');
  assert.equal(notes.length, 1);
  assert.match(notes[0].text, /所有者.*快照.*撤销/);
  assert.doesNotMatch(notes[0].text, /hidden-dir/);
});

test('执行机取消能退出共享权限探测和图片下载的等待，迟到的响应不能起进程', { timeout: 8000 }, async t => {
  const { root, dir, project } = projectDirs();
  const results = [];
  let entered, finishProbe;
  const runner = createNodeCodeSessions({ dir, owner: root, post: async (route, payload, signal) => {
    if (route === 'result') results.push(payload);
    if (route === 'code-image') {
      entered(signal);
      await new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    }
  } });
  closeProjectAfter(t, root, runner);
  const d = runner._t.driver;
  t.mock.method(d, 'ensurePermProbed', async () => {
    if (!finishProbe) await new Promise(resolve => { finishProbe = resolve; entered(); });
  });
  t.mock.method(d, 'validatePermMode', () => ({ cap: {} }));
  const run = t.mock.method(d, 'runTurn', async () => ({}));
  const img = { aid: 'im-00000000000000a1', name: 'a.png', mime: 'image/png', size: 123, sha256: 'a'.repeat(64) };
  for (const seq of [1, 2]) {
    const waiting = new Promise(resolve => { entered = resolve; });
    runner.startTurn({ ...spec, seq, images: [img] }, { projects: [{ id: spec.project, path: project }] });
    const signal = await waitForStage(runner, waiting, results);
    const task = runner.tasks()[0];
    runner.cancelTurns([{ sessionId: spec.sessionId, turnN: 1, seq }]);
    if (seq === 2) assert.equal(signal.aborted, true);
    await task;
    assert.equal(results.at(-1).status, 'stopped');
    finishProbe();
    assert.equal(runner.hasActive(), false);
  }
  assert.equal(run.mock.callCount(), 0);
});

test('R1211-P3 断网时按条数和字节限队列，重连仍收到审批、问答、完成结果，序号递增', async t => {
  const proto = require('../../remote/node-proto.js');
  for (const text of ['短', '长'.repeat(60000)]) {
    const { root, dir, project } = projectDirs();
    let online = false, accept, resume;
    const delivered = [], results = [];
    const ready = new Promise(r => { accept = r; });
    const paused = new Promise(r => { resume = r; });
    const runner = createNodeCodeSessions({ dir, owner: root, gitBin: 'unused', post: async (route, payload) => {
      if (!online) throw Error('离线');
      if (route === 'events') { proto.checkCodeEvents(payload); delivered.push(...payload.items); }
      if (route === 'result') results.push(payload);
    } });
    closeProjectAfter(t, root, runner);
    const d = runner._t.driver;
    t.mock.method(require('../../remote/code-view.js'), 'snapshotTree', async () => ({ tree: null }));
    t.mock.method(d, 'ensurePermProbed', async () => {});
    t.mock.method(d, 'validatePermMode', () => ({ cap: {} }));
    t.mock.method(d, 'runTurn', async ctx => { accept(ctx); await paused; return {}; });
    runner.startTurn(spec, { projects: [{ id: spec.project, path: project }] });
    const ctx = await waitForStage(runner, ready, results), entry = runner._t.active.get(spec.sessionId);
    ctx.onSid('keep');
    await runner.flush();
    for (let i = 0; i < (text.length > 100 ? 30 : 5000); i++) ctx.onText(text);
    const approval = ctx.requestApproval({ tool: 'Read' });
    const question = ctx.requestQuestion([{ question: '继续吗' }]);
    assert.ok(entry.events.length <= 1024);
    assert.ok(Buffer.byteLength(JSON.stringify(entry.events)) < 2 * 1024 * 1024);
    assert.equal(runner._t.pendingApprovals.size, 1);
    assert.equal(runner._t.pendingQuestions.size, 1);
    await runner.flush();
    online = true;
    await runner.flush();
    assert.equal(delivered[0].state, 'starting');
    assert.equal(delivered.find(i => i.op !== 'activity').sid, 'keep');
    assert.equal(delivered.filter(i => /省略/.test(i.text)).length, 1);
    const card = delivered.find(i => i.op === 'approval').approval;
    const q = delivered.find(i => i.op === 'question').question;
    runner.applyDecisions([{ ...spec, kind: 'approval', id: card.aid, decision: 'reject' },
      { ...spec, kind: 'question', id: q.qid, cancelled: true }]);
    assert.equal((await approval).decision, 'reject');
    assert.equal((await question).cancelled, true);
    ctx.onText('已恢复');
    resume();
    await entry.task;
    assert.ok(delivered.every((x, i) => !i || x.evSeq > delivered[i-1].evSeq));
    assert.deepEqual(delivered.slice(-3).map(i => i.op), ['approval_done', 'question_done', 'text']);
    assert.equal(delivered.at(-1).text, '已恢复');
    assert.equal(results[0].status, 'completed');
    assert.equal(runner._t.active.size, 0);
  }
});
