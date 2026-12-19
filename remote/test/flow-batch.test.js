'use strict';
const { gitRepo } = require('./helpers/git-fixture.js');
// 十包 ⑤：小单合批 + 预审没过自动返工一轮（验收标准 docs/acceptance/ten-packages.md「⑤」）
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const B = require('../flow-batch.js');
const { judge } = require('../flow-beat.js');

const NOW = 1_800_000_000_000;
const small = (o = {}) => ({ id: 'j' + Math.random().toString(36).slice(2, 7), status: 'queued', mode: 'write', role: 'job', from: 'claude', prompt: '把按钮改成蓝色', title: '改按钮', cwd: '/home/dev/a', executor: 'codex', model: 'm', effort: 'high', account: '', verify: 'npm test', chat: '', createdAt: NOW, ...o });

test('合批条件：只合主控派的小写单，其余一律不合', () => {
  assert.equal(B.batchable(small(), {}), true);
  assert.equal(B.batchable(small(), { batchWin: 0 }), false, 'batchWin=0 关掉');
  for (const [k, v] of Object.entries({
    mode: 'read', role: 'review', from: 'page', prompt: 'x'.repeat(801), needsApproval: true, noBatch: true, urgent: true, idle: true,
    budget: { mins: 5 }, pipe: 'p', sched: 's', parent: 'x', carry: 'x', reviewOf: 'x', autoReworkOf: 'x', autoGen: 1, batchOf: ['a'], status: 'running',
  })) assert.equal(B.batchable(small({ [k]: v }), {}), false, k);
});

test('同组才合：仓库 / 执行者 / 模型 / 强度 / 账号 / 验收命令 / 对话 任一不同就分开', () => {
  const a = small();
  for (const [k, v] of Object.entries({ cwd: '/home/dev/b', executor: 'opencode', model: 'n', effort: 'low', account: 'x', verify: 'true', lock: ['tests'], chat: 'c1' })) {
    assert.notEqual(B.groupKey(a), B.groupKey(small({ [k]: v })), k);
  }
  assert.equal(B.groupKey(a), B.groupKey(small({ prompt: '别的事', title: '别的' })));
});

test('窗口：跟同组开着的窗口同一截止时间，满 5 单开新窗口，超时窗不合', () => {
  const jobs = [];
  const first = small(); first.batchUntil = B.windowEnd(first, jobs, NOW, {}); jobs.push(first);
  assert.equal(first.batchUntil, NOW + B.DEF_WIN * 1000);
  const second = small(); second.batchUntil = B.windowEnd(second, jobs, NOW + 30e3, {}); jobs.push(second);
  assert.equal(second.batchUntil, first.batchUntil, '30 秒后来的同组单加入同一窗口');
  const other = small({ cwd: '/home/dev/b' });
  assert.equal(B.windowEnd(other, jobs, NOW + 30e3, {}), NOW + 30e3 + B.DEF_WIN * 1000, '别的仓库开自己的窗口');
  for (let i = 0; i < 3; i++) { const x = small(); x.batchUntil = B.windowEnd(x, jobs, NOW + 40e3, {}); jobs.push(x); }
  const sixth = small(); sixth.batchUntil = B.windowEnd(sixth, jobs, NOW + 50e3, {});
  assert.equal(sixth.batchUntil, NOW + 50e3 + B.DEF_WIN * 1000, '满 5 单开下一批');
  const late = small();
  assert.equal(B.windowEnd(late, jobs, first.batchUntil + 1, {}), first.batchUntil + 1 + B.DEF_WIN * 1000, '窗口过了再来的不进旧窗口');
  assert.equal(B.windowEnd(small(), [], NOW, { batchWin: 30 }), NOW + 30e3, 'cfg.batchWin 秒');
});

test('到点分组：按组 + 截止时间分，没到点的、不在排队的不算', () => {
  const e = NOW + 1000;
  const a = small({ batchUntil: e, createdAt: 2 }), b = small({ batchUntil: e, createdAt: 1 }), c = small({ batchUntil: e, cwd: '/x' });
  const notYet = small({ batchUntil: NOW + 5000 }), cancelled = small({ batchUntil: e, status: 'cancelled' }), plain = small();
  const g = B.dueGroups([a, b, c, notYet, cancelled, plain], NOW + 2000);
  assert.equal(g.length, 2);
  assert.deepEqual(g.find((l) => l.length === 2).map((j) => j.id), [b.id, a.id], '按派单先后排');
});

test('合并后的任务说明带上每条的标题和原文、编号', () => {
  const p = B.mergePrompt([small({ title: '甲', prompt: '做甲' }), small({ title: '乙', prompt: '做乙' })]);
  assert.match(p, /2 张小单/);
  assert.match(p, /### 第 1 条：甲\n做甲/);
  assert.match(p, /### 第 2 条：乙\n做乙/);
  assert.ok(B.mergeTitle([small({ title: '甲' }), small({ title: '乙' })]).startsWith('合批 · 甲、乙'));
});

test('轻理由 / 重理由：与 assess() 的原文对上', () => {
  assert.equal(B.lightOnly([]), true);
  assert.equal(B.lightOnly(['改动较大（512 行）', '改了 23 个文件', '验收没通过', '改了程序逻辑（2 个文件 80 行）但没改测试']), true);
  for (const heavy of ['派单时要求先给你看', '删除了 1 个文件', '有二进制文件改动', '改了受保护的文件：x', '未自动检查：项目里没找到测试，改完只查了有没有留下冲突标记', '执行者说这一步需要你授权', '合批里「甲」被取消了，补丁里可能还带着它的改动']) {
    assert.equal(B.lightOnly(['验收没通过', heavy]), false, heavy);
  }
});

test('自动返工：只在主控的写单、已合并或只有轻理由时转一轮', () => {
  const t = (o = {}) => ({ mode: 'write', role: 'job', from: 'claude', status: 'applied', files: [{ path: 'a' }], ...o });
  assert.equal(B.reworkDecision(t(), '通过', []).go, false);
  assert.equal(B.reworkDecision(t(), '没写清结论', []).go, false);
  assert.equal(B.reworkDecision(t(), '不通过', []).go, true, '已自动合并');
  assert.equal(B.reworkDecision(t({ status: 'awaiting' }), '不通过', ['改动较大（500 行）']).go, true, '只有轻理由');
  const heavy = B.reworkDecision(t({ status: 'awaiting' }), '不通过', ['验收没通过', '删除了 2 个文件']);
  assert.equal(heavy.go, false); assert.match(heavy.why, /删除了 2 个文件/);
  assert.match(B.reworkDecision(t({ autoReworkOf: 'x' }), '不通过', []).why, /已经是自动返工过的/, '最多一轮');
  assert.match(B.reworkDecision(t({ userActed: 1 }), '不通过', []).why, /处理过/);
  for (const o of [{ from: 'page' }, { pipe: 'p' }, { mode: 'read' }, { role: 'review' }, { files: [] }, { status: 'rejected' }, { autoRework: { state: 'x' } }]) {
    assert.equal(B.reworkDecision(t(o), '不通过', []).go, false, JSON.stringify(o));
  }
  assert.match(B.reworkNote('第 3 行判空漏了'), /第 3 行判空漏了/);
  assert.ok(B.reworkNote('x'.repeat(5000)).length < 4000, '返工批注不超过 reworkJob 的 4000 字上限');
});

test('心跳：合批窗口过点不放行、自动返工排上没派出去都要报', () => {
  const now = NOW;
  const jobs = [
    { id: 'a', status: 'queued', batchUntil: now - 6 * 60e3 },
    { id: 'b', status: 'queued', batchUntil: now - 60e3 },
    { id: 'c', status: 'applied', autoRework: { state: 'pending', at: now - 6 * 60e3 } },
    { id: 'd', status: 'applied', autoRework: { state: 'xyz', at: now - 6 * 60e3 } },
  ];
  const out = judge({}, { now, startedAt: now - 3600e3, jobs });
  assert.match(out.find((p) => p.id === 'batch').why, /1 单.*a/);
  assert.match(out.find((p) => p.id === 'rework').why, /1 单.*c/);
});

// ---------------------------------------------------------------- 端到端：真 bwrap、真 git（只在 Linux 上跑）
const { noSandbox } = require('./fixtures/sandbox.js');
test('端到端：合批、取消一单、预审没过自动返工一轮', { skip: noSandbox() }, async (t) => {
  const flow = require('../flow');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-batch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const conf = path.join(dir, 'conf'), store = path.join(conf, 'flow');
  fs.mkdirSync(store, { recursive: true });
  fs.writeFileSync(path.join(store, 'config.json'), JSON.stringify({ batchWin: 60 }));
  const bin = path.join(dir, '.local/bin');
  fs.mkdirSync(bin, { recursive: true });
  // 假执行者：只读审查（带 ask 参数）跑仓库里的 review 脚本，写单跑 edit 脚本
  fs.writeFileSync(path.join(bin, 'cursor-agent'), '#!/bin/sh\n[ "$1" = "-p" ] || exit 0\nfor arg do [ "$arg" != ask ] || exec sh review; done\nexec sh edit\n', { mode: 0o700 });
  // 作者不审自己：预审由另一家假执行者来
  fs.mkdirSync(path.join(dir, '.grok/bin'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.grok/auth.json'), '{}');
  fs.writeFileSync(path.join(dir, '.grok/bin/grok'), '#!/bin/sh\nexec sh review\n', { mode: 0o700 });
  async function repo(edit, review = 'echo 结论：通过') {
    const cwd = fs.mkdtempSync(path.join(dir, 'repo-'));
    gitRepo(cwd, { text: 'original\n', edit: edit + '\n', review: review + '\n' },
      { env: { HOME: dir, PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1' } });
    const [code, data] = await api.handle('/flow/config', 'POST', new URLSearchParams(), () => ({ dir: cwd, verify: base.verify }), 'console');
    assert.equal(code, 200, data.error);
    return cwd;
  }
  const api = flow({ HOME: dir, CONF_DIR: conf }, { noTimers: true });
  const { batchTick, reworkTick, jobs } = api._t;
  // 合批窗口到点：不靠真等（机器忙时 1 秒窗口会把同批的单分到两个窗口，测试时好时坏），直接把排队单的窗口改成已过
  // 时间只取一次：合批按 batchUntil 原值分组，逐单取 Date.now() 会在机器忙时跨毫秒，把同批拆成两组
  const expire = () => { const at = Date.now() - 1; for (const j of jobs()) if (j.status === 'queued' && j.batchUntil > 0) j.batchUntil = at; };
  const call = (p, body, id) => api.handle('/flow/' + p, body ? 'POST' : 'GET', new URLSearchParams({ id }), () => body, 'mcp');
  const ok = async (...a) => { const [code, data] = await call(...a); assert.equal(code, 200, data.error); return data; };
  const job = (id) => ok('job', null, id);
  async function until(read, done, what) {
    const limit = Date.now() + 60000; let last;
    do { last = await read(); if (done(last)) return last; await delay(80); } while (Date.now() < limit);
    assert.fail('等待超时：' + what + ' ' + JSON.stringify(last && (last.log || last.status)));
  }
  const base = { executor: 'cursor', mode: 'write', model: 'test', verify: 'test -s text', retries: 0, pre_review: false };
  const settle = () => until(async () => jobs().filter((j) => !['done', 'applied', 'awaiting', 'rejected', 'failed', 'cancelled', 'conflict', 'batched'].includes(j.status)).length, (n) => n === 0, '全部跑完');

  await t.test('同仓库两张小单合成一单，别的仓库 / 不合批的单照常单独跑', async () => {
    const cwd = await repo('echo changed > "f-$(date +%s%N)"'), other = await repo('echo changed > "f-$(date +%s%N)"');
    const a = await ok('jobs', { ...base, cwd, prompt: '加一行甲', title: '甲' });
    const b = await ok('jobs', { ...base, cwd, prompt: '加一行乙', title: '乙' });
    const c = await ok('jobs', { ...base, cwd: other, prompt: '别的仓库', title: '丙' });
    const d = await ok('jobs', { ...base, cwd, prompt: '不合批', title: '丁', batch: false });
    assert.ok(a.batchUntil && b.batchUntil && c.batchUntil, '小单先进窗口');
    assert.equal(d.batchUntil, undefined, 'batch=false 不进窗口');
    expire(); await batchTick();
    const ja = await job(a.id), jb = await job(b.id);
    assert.equal(ja.status, 'batched'); assert.equal(jb.status, 'batched');
    assert.equal(ja.batchedInto, jb.batchedInto);
    const m = jobs().find((x) => x.id === ja.batchedInto);
    assert.deepEqual(m.batchOf, [a.id, b.id]);
    assert.equal(m.preReview, false, '原单都不要预审，合出来的也不要');
    assert.match(m.prompt, /第 1 条：甲\n加一行甲[\s\S]*第 2 条：乙\n加一行乙/);
    assert.equal((await job(c.id)).batchUntil, undefined, '一单的窗口直接放行');
    await settle();
    assert.equal((await job(m.id)).status, 'applied', '合出来的单一次验收、一个补丁合进去');
    assert.equal((await job(c.id)).status, 'applied');
    // 原单上不能批准 / 返工，要去新单
    assert.equal(jobs().find((x) => x.id === a.id).status, 'batched', 'settle 之后原单还是已合批');
    const [code, r] = await call('action', { id: a.id, action: 'rework', note: 'x' });
    assert.notEqual(code, 200, JSON.stringify(r).slice(0, 400)); assert.match(r.error, new RegExp('已合进 ' + m.id));
    // 重启前合出来了、原单没改：再跑一次不会重合
    const before = jobs().length;
    const ra = jobs().find((x) => x.id === a.id), rb = jobs().find((x) => x.id === b.id);
    const at = Date.now() - 1;
    for (const o of [ra, rb]) { o.status = 'queued'; o.batchUntil = at; }
    await batchTick();
    assert.equal(jobs().length, before, '没有多出新单');
    assert.equal(ra.status, 'batched'); assert.equal(ra.batchedInto, m.id);
  });

  await t.test('合批单还在排队时取消一张原单：从说明里去掉；全取消则新单也取消', async () => {
    // 先占满两个执行位，合出来的单只能排队
    const slow = await repo('sleep 4; echo changed > "f-$(date +%s%N)"');
    const s1 = await ok('jobs', { ...base, cwd: slow, prompt: '慢', batch: false });
    const s2 = await ok('jobs', { ...base, cwd: await repo('sleep 4; echo changed > "f-$(date +%s%N)"'), prompt: '慢', batch: false });
    await until(() => job(s2.id), (j) => j.status === 'running' || j.status === 'preparing', '慢单开跑');
    const cwd = await repo('echo changed > "f-$(date +%s%N)"');
    const a = await ok('jobs', { ...base, cwd, prompt: '做甲', title: '甲' });
    const b = await ok('jobs', { ...base, cwd, prompt: '做乙', title: '乙' });
    expire(); await batchTick();
    const m = jobs().find((x) => x.id === (jobs().find((y) => y.id === a.id) || {}).batchedInto);
    assert.equal(m.status, 'queued');
    await ok('action', { id: a.id, action: 'cancel' });
    assert.equal((await job(a.id)).status, 'cancelled');
    assert.deepEqual(m.batchOf, [b.id]);
    assert.doesNotMatch(m.prompt, /做甲/); assert.match(m.prompt, /做乙/);
    await ok('action', { id: b.id, action: 'cancel' });
    assert.equal(m.status, 'cancelled', '全取消了，新单也取消');
    await settle();
    assert.ok([s1, s2].every((x) => jobs().find((y) => y.id === x.id).status === 'applied'));
  });

  await t.test('合批单已经开跑时取消一张原单：做完一律等批准，写明谁被取消', async () => {
    const cwd = await repo('sleep 2; echo changed > "f-$(date +%s%N)"');
    const a = await ok('jobs', { ...base, cwd, prompt: '做甲', title: '甲' });
    const b = await ok('jobs', { ...base, cwd, prompt: '做乙', title: '乙' });
    expire();
    // 窗口过了、batchTick 还没轮到时，别的单进来会调 pump：小单不能抢先单独开跑（11-28 压测抓到的竞态）
    await ok('jobs', { ...base, cwd: await repo('echo changed > "f-$(date +%s%N)"'), prompt: '别的单', batch: false });
    assert.deepEqual([a.id, b.id].map((id) => jobs().find((x) => x.id === id).status), ['queued', 'queued']);
    await batchTick();
    const mid = jobs().find((y) => y.id === a.id).batchedInto;
    assert.ok(mid, '没合成一单：' + JSON.stringify(jobs().filter((x) => [a.id, b.id].includes(x.id) || x.batchOf).map((x) => ({ id: x.id, s: x.status, u: x.batchUntil, into: x.batchedInto, of: x.batchOf, log: (x.log || '').slice(-200) }))));
    await until(() => job(mid), (j) => ['preparing', 'running'].includes(j.status), '合批单开跑');
    await ok('action', { id: b.id, action: 'cancel' });
    const m = await until(() => job(mid), (j) => Boolean(j.endedAt), '合批单跑完');
    assert.equal(m.status, 'awaiting');
    assert.match(m.risk.join('；'), /合批里「乙」被取消了/);
  });

  await t.test('预审没过：自动返工一轮；返工单预审再不过只提醒，不再转', async () => {
    const cwd = await repo('echo changed > "f-$(date +%s%N)"', 'echo 第 1 行写错了; echo 结论：不通过');
    const a = await ok('jobs', { ...base, cwd, prompt: '加一行', title: '返工测试', batch: false, pre_review: true });
    const t1 = await until(() => job(a.id), (j) => j.status === 'applied' && j.autoRework, '预审出结论');
    assert.equal(t1.autoRework, 'pending');
    // 心跳：排上了还没派（这里不等 5 分钟，直接看判断条件）
    await reworkTick();
    const n1 = jobs().find((x) => x.autoReworkOf === a.id);
    assert.ok(n1, '派出了自动返工单');
    assert.equal(jobs().find((x) => x.id === a.id).autoRework.state, n1.id);
    assert.match(n1.prompt, /自动预审没通过[\s\S]*第 1 行写错了/);
    // 重启前派过了、状态没写回：不重派
    jobs().find((x) => x.id === a.id).autoRework.state = 'pending';
    const count = jobs().length;
    await reworkTick();
    assert.equal(jobs().length, count);
    assert.equal(jobs().find((x) => x.id === a.id).autoRework.state, n1.id);
    // 返工单预审还是不通过：不再转
    await until(() => job(n1.id), (j) => Boolean(j.endedAt), '返工单跑完');
    await until(async () => jobs().find((x) => x.id === n1.id).review, (r) => r && r.verdict, '返工单预审结论');
    await settle();
    await reworkTick();
    assert.equal(jobs().filter((x) => x.autoReworkOf === n1.id).length, 0, '最多一轮');
    assert.match(jobs().find((x) => x.id === n1.id).log, /已经是自动返工过的/);
    // 用户处理过的单不自动返工
    const cwd2 = await repo('echo changed > "f-$(date +%s%N)"', 'echo 结论：不通过');
    const u = await ok('jobs', { ...base, cwd: cwd2, prompt: '再加一行', title: '用户处理过', batch: false, pre_review: true, needs_approval: true });
    await until(() => job(u.id), (j) => j.status === 'awaiting', '等批准');
    await until(async () => jobs().find((x) => x.id === u.id).review, (r) => r && r.verdict, '预审结论');
    assert.equal(jobs().find((x) => x.id === u.id).autoRework, undefined, '派单时要求先看 = 重理由，不自动返工');
    await settle();
  });
});

test('L1-07 攒批/节点认领/自动返工竞态：合批中取消不回写、节点不领 merging 单、reworkTick 重入只建一单', async (t) => {
  const flow = require('../flow.js');
  const { testWindow } = require('./fixtures/window.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-l107-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const conf = path.join(dir, 'conf');
  let clock = NOW;
  let gateResolve = null, gateHit = null;
  let blockNext = false;
  const f = flow({ HOME: dir, CONF_DIR: conf }, {
    noTimers: true, offlineExecutors: true, now: () => clock,
    beforeCreate: async () => {
      if (!blockNext) return;
      blockNext = false;
      if (gateHit) gateHit();
      await new Promise((r) => { gateResolve = r; });
    },
  });
  const sign = testWindow(conf);
  const [regCode] = await f.handle('/flow/nodes', 'POST', new URLSearchParams(), () => sign({ id: 'worker', name: 'worker', action: 'add' }), 'console');
  assert.equal(regCode, 200);
  await f.nodes.handle('worker', '/node/hello', {
    v: 1, node: 'worker', platform: 'linux', version: 'fake', concurrency: 4, requiresApproval: false,
    projects: [{ id: 'demo', label: 'Demo', path: '/tmp/demo' }], executors: [{ id: 'cursor' }],
  });

  const jobs = () => f._t.jobs();
  const makeSmall = (id, extra = {}) => ({
    id, status: 'queued', mode: 'write', role: 'job', from: 'claude',
    node: 'worker', project: 'demo', subdir: '', cwd: 'node:worker/demo',
    prompt: '改个小文案 ' + id, title: '小单 ' + id,
    executor: 'cursor', model: 'm', effort: 'high', account: 'fixture', verify: 'npm test',
    chat: '', createdAt: clock - 1000, batchUntil: clock - 100,
    pick: { level: 'mid', auto: false, effFixed: true }, opt: [], log: '', files: [],
    ...extra,
  });

  // 正例 1：合批 create 阻塞期间 cancel 原单，放行后原单仍为 cancelled，且合并单回滚；期间节点不能领 merging 单
  const a = makeSmall('ba1'), b = makeSmall('ba2');
  jobs().push(a, b);
  let hitResolve;
  const entered = new Promise((r) => { hitResolve = r; });
  gateHit = hitResolve;
  blockNext = true;
  const bt = f._t.batchTick();
  await entered;
  assert.ok(f._t.merging.has('ba1') && f._t.merging.has('ba2'));

  // 正例 2：即使 batchUntil 设为 0，正在 merging 的单也不能被节点 claim
  const savedUntil = b.batchUntil;
  b.batchUntil = 0;
  const pollWhileMerging = await f.nodes.handle('worker', '/node/poll', { v: 1, running: [] }, false);
  assert.equal(pollWhileMerging.jobs.length, 0, 'merging 中的单不能被节点领走');
  b.batchUntil = savedUntil;

  const [cancelCode] = await f.handle('/flow/action', 'POST', new URLSearchParams(), () => ({ action: 'cancel', id: 'ba1' }), 'console');
  assert.equal(cancelCode, 200);
  assert.equal(a.status, 'cancelled');
  gateResolve();
  await bt;
  assert.equal(a.status, 'cancelled', 'cancel 的原单不能被覆盖回 batched');
  assert.equal(b.status, 'queued', '仅剩 1 单时应回滚合并单、释放剩余单');
  assert.equal(b.batchUntil, 0);
  assert.equal(jobs().filter((x) => x.batchOf).length, 0, '回滚后不留多余合并单');

  // 正例 1b：合批 create 阻塞期间对原单点 urgent，放行后该单保持 queued 且立即放行，不覆盖回 batched
  const u1 = makeSmall('bu1'), u2 = makeSmall('bu2');
  jobs().push(u1, u2);
  let uHitResolve;
  const uEntered = new Promise((r) => { uHitResolve = r; });
  gateHit = uHitResolve;
  blockNext = true;
  const btUrgent = f._t.batchTick();
  await uEntered;
  const [urgCode] = await f.handle('/flow/action', 'POST', new URLSearchParams(), () => ({ action: 'urgent', id: 'bu1' }), 'console');
  assert.equal(urgCode, 200);
  assert.equal(u1.urgent, true);
  gateResolve();
  await btUrgent;
  assert.equal(u1.status, 'queued', 'urgent 原单不能被覆盖回 batched');
  assert.equal(u1.batchUntil, 0);
  assert.equal(u2.status, 'queued', '仅剩 1 单时回滚合并单');
  assert.equal(jobs().filter((x) => x.batchOf).length, 0);
  // 清理 bu1/bu2 避免影响后续 poll 断言
  u1.status = 'done'; u2.status = 'done';

  // 正例 3：reworkTick await 期间重入，只建一张返工单
  const rwOrig = makeSmall('rw1', {
    status: 'applied', batchUntil: 0, endedAt: clock - 500,
    files: [{ path: 'a.txt', st: 'M' }],
    autoRework: { state: 'pending', note: '修复边界条件', at: clock - 400 },
  });
  jobs().push(rwOrig);
  let rwHitResolve;
  const rwEntered = new Promise((r) => { rwHitResolve = r; });
  gateHit = rwHitResolve;
  blockNext = true;
  const r1 = f._t.reworkTick();
  await rwEntered;
  assert.ok(f._t.reworking.has('rw1'));
  await f._t.reworkTick(); // 重入应直接跳过
  gateResolve();
  await r1;
  assert.equal(jobs().filter((x) => x.autoReworkOf === 'rw1').length, 1, '重入期间只能建一张返工单');
  assert.ok(rwOrig.autoRework.state && rwOrig.autoRework.state !== 'pending' && rwOrig.autoRework.state !== 'failed');

  // 反例：无干扰时攒批正常合并，合并单可被节点领走
  const c = makeSmall('bc1'), d = makeSmall('bc2');
  jobs().push(c, d);
  await f._t.batchTick();
  assert.equal(c.status, 'batched');
  assert.equal(d.status, 'batched');
  assert.ok(c.batchedInto && c.batchedInto === d.batchedInto);
  const mergedJob = jobs().find((x) => x.id === c.batchedInto);
  assert.ok(mergedJob && mergedJob.status === 'queued');
  const pollAfter = await f.nodes.handle('worker', '/node/poll', { v: 1, running: [] }, false);
  assert.ok(pollAfter.jobs.some((j) => j.id === mergedJob.id), '合并完成后的新单可被节点正常认领');
});
