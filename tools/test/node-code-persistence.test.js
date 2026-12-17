'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createNodeCodeSessions } = require('../../local/node-code-session.js');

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
    const mock = t.mock.method(fs, op, () => { throw Error('模拟写入失败'); });
    runner.startTurn(spec, {});
    mock.mock.restore();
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
