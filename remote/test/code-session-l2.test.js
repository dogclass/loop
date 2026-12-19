'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const createCodeSession = require('../code-session.js');
const codeView = require('../code-view.js');
const codeFork = require('../code-fork.js');

function initGitRepo(dir) {
  const git = (...args) => cp.execFileSync('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true });
  git('init', '-q');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Tester');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'v0\n');
  git('add', 'a.txt');
  git('commit', '-q', '-m', 'init');
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test('L2-03b：命令探测有全局并发上限 2，单次正常返回且同 cmdKey 去重不变', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-l203b-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const conf = path.join(root, 'conf');
  const dirs = [1, 2, 3, 4, 5].map(i => path.join(root, 'proj-' + i));
  for (const d of [home, conf, ...dirs]) fs.mkdirSync(d, { recursive: true });

  let active = 0;
  let maxActive = 0;
  const spawned = [];
  const cs = createCodeSession({
    HOME: home, CONF_DIR: conf,
    local: { env: {}, dirs: () => dirs },
    bins: { claude: process.execPath },
    cliCaps: { claude: { permModes: { ask: { supported: true, native: 'default' } } } },
    spawn(_exe, args, opts) {
      active++;
      maxActive = Math.max(maxActive, active);
      const gate = deferred();
      const p = Object.assign(new EventEmitter(), {
        stdin: Object.assign(new EventEmitter(), { end() {} }),
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        kill() {},
      });
      spawned.push({ cwd: opts.cwd, args, p, gate });
      gate.promise.then(() => {
        p.stdout.emit('data', JSON.stringify({
          type: 'system', subtype: 'init', slash_commands: ['cmd-' + path.basename(opts.cwd)],
        }) + '\n');
        active--;
        p.emit('close', 0);
      });
      return p;
    },
  });
  t.after(() => cs.close());

  const getCmds = (cwd) => cs.handle('/flow/code/commands', 'GET', new URLSearchParams({ executor: 'claude', env: 'local', cwd }), async () => ({}), 'console');

  // 并发提交 5 个不同目录的探测 + 1 个重复目录（验证去重）
  const reqs = [
    ...dirs.map(d => getCmds(d)),
    getCmds(dirs[0]),
  ];
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.equal(spawned.length, 2, '同时启动的探测进程不应超过 2');
  assert.equal(active, 2);
  assert.equal(maxActive, 2);

  // 逐批放行，验证始终不超过 2，最终 5 个不同目录各自启动一次（重复目录被去重）
  for (let i = 0; i < 5; i++) {
    while (!spawned[i]) await new Promise(r => setImmediate(r));
    assert.ok(maxActive <= 2, '并发数绝不能超过上限 2');
    spawned[i].gate.resolve();
    await new Promise(r => setImmediate(r));
    await new Promise(r => setImmediate(r));
  }
  const results = await Promise.all(reqs);
  assert.equal(spawned.length, 5, '同一 cmdKey 应去重，总共只起 5 个进程');
  assert.equal(maxActive, 2);
  for (let i = 0; i < 5; i++) {
    assert.equal(results[i][0], 200);
    assert.equal(results[i][1].commands[0].name, 'cmd-proj-' + (i + 1));
  }
  assert.equal(results[5][0], 200);
  assert.equal(results[5][1].commands[0].name, 'cmd-proj-1');
});

test('L2-04：连续提问按队列排队、按 id 回答不覆盖、会话结束统一取消未答问题', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-l204-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const conf = path.join(root, 'conf');
  const proj = path.join(root, 'proj');
  for (const d of [home, conf, proj]) fs.mkdirSync(d, { recursive: true });
  initGitRepo(proj);

  const cs = createCodeSession({
    HOME: home, CONF_DIR: conf,
    local: { env: {}, dirs: () => [proj] },
    bins: { claude: process.execPath },
    cliCaps: { claude: { permModes: { ask: { supported: true, native: 'default' } } } },
  });
  t.after(() => cs.close());

  const [cCode, created] = await cs.handle('/flow/code/session', 'POST', new URLSearchParams(), async () => ({
    action: 'create', executor: 'claude', cwd: proj,
  }), 'console');
  assert.equal(cCode, 200);
  const s = cs._t.sessions.get(created.id);
  const turn = { n: 1, status: 'running', steps: [], qa: [] };
  s.turns.push(turn);
  s.running = true;

  // 反例：单个问题正常问答
  const singleP = cs._t.waitForQuestion(s, turn, [{ id: 's1', question: '单个问题？' }]);
  assert.equal(s.pendingQuestion.questions[0].question, '单个问题？');
  const singleQid = s.pendingQuestion.qid;
  const [a0] = await cs.handle('/flow/code/session', 'POST', new URLSearchParams(), async () => ({
    action: 'answer', id: s.id, qid: singleQid, answers: { s1: '好的' },
  }), 'console');
  assert.equal(a0, 200);
  assert.deepEqual(await singleP, { cancelled: false, answers: { s1: '好的' } });
  assert.equal(s.pendingQuestion, null);

  // 正例：连续三个问题同时到来，界面先显示第一个，回答后依次推进，结束时未答问题统一取消
  const q1P = cs._t.waitForQuestion(s, turn, [{ id: 'a', question: '第一问？' }]);
  const q2P = cs._t.waitForQuestion(s, turn, [{ id: 'b', question: '第二问？' }]);
  const q3P = cs._t.waitForQuestion(s, turn, [{ id: 'c', question: '第三问？' }]);
  assert.equal(cs.questionWaiters(s.id), 3);
  assert.equal(s.pendingQuestion.questions[0].question, '第一问？', '后来的问题不能覆盖队首');

  const q1Id = s.pendingQuestion.qid;
  const [a1] = await cs.handle('/flow/code/session', 'POST', new URLSearchParams(), async () => ({
    action: 'answer', id: s.id, qid: q1Id, answers: { a: '答一' },
  }), 'console');
  assert.equal(a1, 200);
  assert.deepEqual(await q1P, { cancelled: false, answers: { a: '答一' } });
  assert.equal(s.pendingQuestion.questions[0].question, '第二问？', '答完第一个后第二个应成为队首');
  assert.equal(cs.questionWaiters(s.id), 2);

  // 会话关闭时，尚未回答的 q2、q3 必须统一取消、不挂起
  await cs.close();
  const [r2, r3] = await Promise.all([q2P, q3P]);
  assert.equal(r2.cancelled, true);
  assert.equal(r3.cancelled, true);
});

test('L2-05：bring-back 在终端忙时拒绝，并发回退 / 带回按目录锁串行，空闲时照常成功', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-l205-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const conf = path.join(root, 'conf');
  const proj = path.join(root, 'proj');
  for (const d of [home, conf, proj]) fs.mkdirSync(d, { recursive: true });
  initGitRepo(proj);

  const cs = createCodeSession({
    HOME: home, CONF_DIR: conf,
    local: { env: {}, dirs: () => [proj] },
    bins: { claude: process.execPath },
    cliCaps: { claude: { permModes: { ask: { supported: true, native: 'default' } } } },
  });
  t.after(() => cs.close());

  const [cCode, created] = await cs.handle('/flow/code/session', 'POST', new URLSearchParams(), async () => ({
    action: 'create', executor: 'claude', cwd: proj,
  }), 'console');
  assert.equal(cCode, 200);
  const s = cs._t.sessions.get(created.id);

  // 制造一次真实改动和快照（供空闲回退验证）
  const startSnap = await codeView.takeSnapshot(proj, s.id, 't1-start', { parentCommit: s.baseCommit, message: 't1 start' });
  fs.writeFileSync(path.join(proj, 'a.txt'), 'v1\n');
  const endSnap = await codeView.takeSnapshot(proj, s.id, 't1-end', { parentCommit: startSnap.commit, message: 't1 end' });
  const turnObj = { n: 1, status: 'done', startCommit: startSnap.commit, endCommit: endSnap.commit, changedFiles: [{ path: 'a.txt', status: 'M' }] };
  s.turns.push(turnObj);
  const sFile = path.join(conf, 'flow', 'code-sessions', s.id + '.json');
  const disk = JSON.parse(fs.readFileSync(sFile, 'utf8'));
  disk.turns = [turnObj];
  fs.writeFileSync(sFile, JSON.stringify(disk));

  // 1. 终端忙时：bring-back 返回 409「忙」，工作区不变
  //    （revert-turn / revert-file 按负责人裁定不加终端检查，见 code-safe-rewind.test.js「修补 2a」）
  cs._t.terminals.set(s.id, { fake: true });
  s.forkOf = { id: 'cs-orig', cwd: proj, commit: startSnap.commit };
  const [bbBusy, bbRes] = await cs.handle('/flow/code/session', 'POST', new URLSearchParams(), async () => ({
    action: 'bring-back', id: s.id,
  }), 'console');
  assert.equal(bbBusy, 409);
  assert.match(bbRes.error, /忙|终端/);
  assert.equal(fs.readFileSync(path.join(proj, 'a.txt'), 'utf8'), 'v1\n', '终端忙被拒后工作区必须原样不变');
  cs._t.terminals.delete(s.id);

  // 2. 并发两次 revert-turn 必须串行执行（第二次在第一次完成后才开始）
  const order = [];
  const gates = [deferred(), deferred()];
  const started = [deferred(), deferred()];
  let callNo = 0;
  const mockRevert = t.mock.method(codeView, 'revertTurn', async () => {
    const idx = ++callNo;
    order.push('start:' + idx);
    started[idx - 1].resolve();
    await gates[idx - 1].promise;
    order.push('end:' + idx);
    return { ok: true, idx };
  });
  const p1 = cs.handle('/flow/code/revert', 'POST', new URLSearchParams(), async () => ({ action: 'revert-turn', id: s.id, turn: 1 }), 'console');
  const p2 = cs.handle('/flow/code/revert', 'POST', new URLSearchParams(), async () => ({ action: 'revert-turn', id: s.id, turn: 1 }), 'console');
  await started[0].promise;
  await new Promise(r => setImmediate(r));
  assert.deepEqual(order, ['start:1'], '第一次未完成前第二次绝不能开始');
  gates[0].resolve();
  await p1;
  await started[1].promise;
  assert.deepEqual(order, ['start:1', 'end:1', 'start:2']);
  gates[1].resolve();
  await p2;
  assert.deepEqual(order, ['start:1', 'end:1', 'start:2', 'end:2']);
  mockRevert.mock.restore();

  // 同样验证并发两次 bring-back 串行执行
  const bbOrder = [];
  const bbGates = [deferred(), deferred()];
  const bbStarted = [deferred(), deferred()];
  let bbNo = 0;
  const mockBB = t.mock.method(codeFork, 'bringBack', async () => {
    const idx = ++bbNo;
    bbOrder.push('start:' + idx);
    bbStarted[idx - 1].resolve();
    await bbGates[idx - 1].promise;
    bbOrder.push('end:' + idx);
    return { ok: true, empty: true, files: [] };
  });
  const bp1 = cs.handle('/flow/code/session', 'POST', new URLSearchParams(), async () => ({ action: 'bring-back', id: s.id }), 'console');
  const bp2 = cs.handle('/flow/code/session', 'POST', new URLSearchParams(), async () => ({ action: 'bring-back', id: s.id }), 'console');
  await bbStarted[0].promise;
  await new Promise(r => setImmediate(r));
  assert.deepEqual(bbOrder, ['start:1']);
  bbGates[0].resolve();
  await bp1;
  await bbStarted[1].promise;
  assert.deepEqual(bbOrder, ['start:1', 'end:1', 'start:2']);
  bbGates[1].resolve();
  await bp2;
  assert.deepEqual(bbOrder, ['start:1', 'end:1', 'start:2', 'end:2']);
  mockBB.mock.restore();
  delete s.forkOf;

  // 3. 反例：空闲时 revert-turn 照常成功并恢复工作区文件
  const [okCode, okRes] = await cs.handle('/flow/code/revert', 'POST', new URLSearchParams(), async () => ({
    action: 'revert-turn', id: s.id, turn: 1,
  }), 'console');
  assert.equal(okCode, 200, okRes.error);
  assert.equal(fs.readFileSync(path.join(proj, 'a.txt'), 'utf8'), 'v0\n');
});
