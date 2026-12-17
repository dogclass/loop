'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const flow = require('../../remote/flow.js');
const proto = require('../../remote/node-proto.js');
const { testWindow } = require('../../remote/test/fixtures/window.js');
const { fixtureResult } = require('../../remote/test/helpers/fake-node.js');

async function setup(t, requiresApproval = false) {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'board-recover-'));
  const conf = path.join(home, 'conf'), sign = testWindow(conf);
  const open = () => flow({ HOME: home, CONF_DIR: conf }, { noTimers: true, offlineExecutors: true });
  let f = open();
  t.after(() => { f._t.saveNow(); fs.rmSync(home, { recursive: true, force: true }); });
  const call = async (route, body, query = {}) => {
    const [code, reply] = await f.handle(route, body ? 'POST' : 'GET', new URLSearchParams(query), () => body, 'console');
    assert.equal(code, 200, reply.error);
    return reply;
  };
  const post = (route, body, name = 'worker') => f.nodes.handle(name, '/node/' + route, { v: 1, ...body });
  const register = async name => {
    await call('/flow/nodes', sign({ action: 'add', id: name, name }));
    return post('hello', { node: name, platform: 'linux', version: 'fake', concurrency: 1, requiresApproval,
      projects: [{ id: 'demo', label: '项目', path: '/display' }], executors: [{ id: 'cursor' }] }, name);
  };
  const { leaseMs } = await register('worker');
  const create = async () => {
    const { id } = await call('/flow/jobs', { node: 'worker', project: 'demo', executor: 'cursor', model: 'demo',
      prompt: '测试恢复', mode: 'write', pre_review: false, needs_approval: true });
    if (requiresApproval) {
      const { start } = await call('/flow/job', null, { id });
      await call('/flow/window-action', sign({ action: 'node-approve', id, specHash: proto.specHash(start) }));
    }
    return f._t.jobs().find(j => j.id === id);
  };
  return { call, sign, post, register, create, leaseMs, advance: ms => { now += ms; },
    tick: () => f.nodes.tick(), poll: (running = [], name) => post('poll', { running }, name),
    restart: () => { f._t.saveNow(); f = open(); }, get f() { return f; } };
}

async function lose(a, status = 'running') {
  const j = await a.create();
  const [spec] = (await a.poll()).jobs, key = { id: j.id, attempt: spec.attempt };
  await a.post('events', { ...key, items: [
    { kind: 'status', status }, { kind: 'sid', sid: 'session-1' },
    { kind: 'answer', text: '上半段' }, { kind: 'tok', tok: { in: 11, out: 3 } },
  ].map(i => ({ ...i, at: Date.now() })) });
  a.advance(a.leaseMs + 1); await a.tick();
  assert.deepEqual([j.status, j.nodeAttempt, j.nodeLosses, j.answer, j.sid, j.tok],
    ['queued', 2, 1, '', undefined, undefined]);
  return { j, key, spec };
}

for (const [status, approval] of [['running', false], ['verifying', true], ['preparing', true]]) {
  test('失联后认回 ' + status + ' 并接着交结果', async t => {
    const a = await setup(t, approval);
    const { spec, key } = await lose(a, status);
    a.restart(); a.advance(2 * a.leaseMs);
    const j = a.f._t.jobs().find(j => j.id === key.id);
    assert.deepEqual((await a.poll([key])).jobs, []);
    assert.deepEqual([j.status, j.nodeAttempt, j.nodeLosses, j.answer, j.sid, j.tok, j.leaseAt, j.lost],
      [status, key.attempt, 0, '上半段', 'session-1', { in: 11, out: 3 }, Date.now(), undefined]);
    assert.match(j.log, /节点 worker 连回来了，接着跑（第 1 次）/);
    if (approval) assert.equal(j.startHash, proto.specHash(spec));
    await a.poll([key]);
    assert.equal(j.log.match(/连回来了/g).length, 1);
    await a.post('result', fixtureResult(spec));
    assert.equal(j.status, 'awaiting');
    assert.equal(j.sid, 'session-1'); assert.deepEqual(j.tok, { in: 11, out: 3 });
  });
}

for (const reason of ['超过两倍租约', '已经重派', '已经取消', '请求取消', '已经改派', '同名重新登记', '批准失效', '次数不符']) {
  test('旧 poll 拒绝认回：' + reason, async t => {
    const a = await setup(t, true), { j, key } = await lose(a);
    if (reason === '超过两倍租约') a.advance(2 * a.leaseMs + 1);
    if (reason === '已经重派') {
      const [next] = (await a.poll()).jobs;
      assert.equal(next.attempt, 2); assert.equal(j.lost, undefined);
    }
    if (reason === '已经取消') await a.call('/flow/action', { id: j.id, action: 'cancel' });
    if (reason === '请求取消') j.cancelRequested = true;
    if (reason === '已经改派') { await a.register('other'); j.node = 'other'; }
    if (reason === '同名重新登记') {
      await a.call('/flow/nodes', a.sign({ action: 'remove', name: 'worker', id: 'worker' }));
      await a.register('worker');
    }
    if (reason === '批准失效') delete j.startHash;
    if (reason === '次数不符') key.attempt = 2;
    const rejected = { status: 409, obsolete: [key] };
    await assert.rejects(a.poll([key]), rejected);
    if (reason === '已经改派') await assert.rejects(a.poll([key], 'other'), rejected);
    assert.equal(j.nodeAttempt, 2); assert.doesNotMatch(j.log, /连回来了/);
  });
}

test('重派或认回落盘失败后，旧任务仍可重试认回', async t => {
  const a = await setup(t, true), { j, key } = await lose(a);
  const rename = fs.renameSync;
  const stub = t.mock.method(fs, 'renameSync', (src, dest) => {
    if (path.basename(dest) === 'jobs.json') throw Error('模拟写入失败');
    return rename(src, dest);
  });
  await assert.rejects(a.poll(), { status: 500 });
  await assert.rejects(a.poll([key]), { status: 500 });
  assert.deepEqual([j.status, j.nodeAttempt, j.nodeLosses, j.lost.answer], ['queued', 2, 1, '上半段']);
  assert.doesNotMatch(j.log, /连回来了/);
  stub.mock.restore();
  await a.poll([key]);
  assert.deepEqual([j.status, j.nodeAttempt, j.nodeLosses, j.answer], ['running', 1, 0, '上半段']);
});

test('离线合入与开跑分别计数，十分钟边界及旧记录续租时间，交回结果恢复正常', async t => {
  const a = await setup(t);
  const j = await a.create(), [spec] = (await a.poll()).jobs;
  const result = fixtureResult(spec);
  await a.post('result', result);
  // 人工批准可能远晚于运行租约。
  a.advance(3600000);
  await a.call('/flow/action', a.sign({ action: 'approve', id: j.id, sha256: result.sha256 }));
  const warning = () => a.f._t.beatProblems().find(b => b.id === 'nodes')?.why;
  a.advance(600000); await a.tick();
  assert.equal(warning(), undefined);
  a.advance(1); await a.tick();
  assert.equal(warning(), '节点 worker 离线，1 张单在等合入');
  await a.create();
  a.advance(600001); await a.tick();
  assert.equal(warning(), '节点 worker 离线，1 张单在等开跑，1 张单在等合入');
  delete j.applyStartedAt;
  j.applyLeaseAt = Date.now() - 600000;
  await a.tick(); assert.doesNotMatch(warning(), /等合入/);
  a.advance(1); await a.tick(); assert.match(warning(), /1 张单在等合入/);
  assert.equal((await a.poll()).apply[0].id, j.id);
  await a.post('applied', { id: j.id, attempt: spec.attempt, ok: true, commit: 'abcdef1' });
  await a.tick(); assert.equal(j.status, 'applied'); assert.equal(warning(), undefined);
});

for (const fileName of ['events.jsonl', 'usage.jsonl']) {
  test('节点收到回执时已经写完 ' + fileName, async t => {
    const a = await setup(t);
    const j = await a.create(), [spec] = (await a.poll()).jobs;
    const result = fixtureResult(spec);
    const applying = fileName === 'events.jsonl';
    if (applying) {
      await a.post('result', result);
      await a.call('/flow/action', a.sign({ action: 'approve', id: j.id, sha256: result.sha256 }));
      await a.poll();
    }

    const append = fs.appendFile;
    // 用量日志要先安全打开并检查尾行，appendFile 收到的可能是描述符。
    const platform = require('../../remote/platform/index.js'), open = platform.openNoFollow;
    let targetFd;
    t.mock.method(platform, 'openNoFollow', (file, ...args) => {
      const fd = open(file, ...args);
      if (path.basename(file) === fileName) targetFd = fd;
      return fd;
    });
    let started, release, written = false;
    const waiting = new Promise(resolve => { started = resolve; });
    t.mock.method(fs, 'appendFile', (file, line, ...args) => {
      const target = typeof file === 'number' ? file === targetFd : path.basename(file) === fileName;
      if (!target || applying && !line.includes('已批准并应用')) return append(file, line, ...args);
      const done = args.pop();
      release = () => append(file, line, ...args, error => { written = !error; done(error); });
      started();
    });
    const receipt = applying ? a.post('applied', { id: j.id, attempt: spec.attempt, ok: true, commit: 'abcdef1' })
      : a.post('result', result);
    const reply = receipt.then(() => written);
    await waiting;
    // 在下一轮事件循环才允许落盘，先返回的回执会观察到 written 为 false。
    setImmediate(release);
    assert.equal(await reply, true);
  });
}

// Windows 上要反复起 PowerShell 读写私有文件：单跑约 35 秒，部署时全部测试并行会超过 60 秒
test('隧道重连时旧结果先遇到 409，节点保留原结果直到 poll 对账', { timeout: process.platform === 'win32' ? 180000 : 60000 }, async t => {
  const { fixture } = require('../../remote/test/helpers/home-node.js');
  const { windowSigner } = require('../../local/window-sign.js');
  const { agent } = require('../../local/node-agent.js');
  const a = fixture(t), signer = windowSigner(a.dir), { spec } = a;
  const approval = signer.sign({ action: 'node-approve', id: spec.id, specHash: proto.specHash(spec) });
  let now = Date.now(), reconciled = false, polls = 0, deliveries = 0, signalResult;
  t.mock.method(Date, 'now', () => now);
  const firstResult = new Promise(resolve => { signalResult = resolve; });
  const key = { id: spec.id, attempt: spec.attempt };
  const worker = agent({ dir: a.dir, publicKey: signer.publicKey, token: 'fixture-credential',
    // 本例拨快的是假墙钟；Windows 的防睡眠助手按真实清醒时钟走，会把拨快的那段当成挂起报 suspendedMs。挂起扣除另有用例。
    power: false,
    inspect: async () => ({ codex: { installed: true, loggedIn: true } }),
    post: async (route, b) => {
      if (route === 'hello') return { leaseMs: 90000 };
      if (route === 'poll') {
        polls++;
        if (polls > 1) { assert.deepEqual(b.running, [key]); reconciled = true; }
        return { jobs: polls === 1 ? [{ ...spec, approval }] : [], cancel: [], apply: [] };
      }
      if (route === 'result') {
        if (!reconciled) { signalResult(); throw Object.assign(Error('过期'), { status: 409 }); }
        assert.equal(b.status, 'ok'); assert.equal(b.answer, '执行完成'); deliveries++;
      }
      return { ok: true };
    } });
  t.after(() => worker.stop());
  await worker.step();
  now += 90001;
  await firstResult; await worker.flush();
  await worker.step(); await worker.flush();
  assert.equal(deliveries, 1); assert.deepEqual(worker.running(), []);
});
