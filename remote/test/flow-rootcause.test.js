'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const rootCauses = require('../flow-rootcause.js');
const lessons = require('../flow-lessons.js');
const { repoKey, normRepo } = require('../flow-repo.js');
const { testWindow } = require('./fixtures/window.js');
const { fixtureResult } = require('./helpers/fake-node.js');
const fixtureIo = require('./fixtures/loop-io.js');

// 临时目录里频繁保存、重启和追加月档，Windows 复用派单测试夹具，避免每次落盘都起 PowerShell。
test.beforeEach(t => fixtureIo(require('../platform/index.js'), (obj, key, fn) => t.mock.method(obj, key, fn)));

const start = Date.UTC(2026, 11, 31, 15, 59, 59);
const symptom = 'not ok 3 - `parseDay` 日期跨月算错';
const fix = '根因是月份偏移，以后先按本地日期取整';
const fail = { code: 1, out: symptom, at: 1 }, pass = { code: 0, out: 'ok', at: 2 };
const commit = 'a'.repeat(40);
function temp(t, beforeCleanup) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-causes-')));
  t.after(async () => {
    await beforeCleanup?.();
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  return dir;
}
function fixture(t, extra = {}) {
  const DIR = path.join(temp(t), 'flow'), dir = path.join(DIR, 'rootcause');
  fs.mkdirSync(DIR);
  const state = { DIR, dir, time: start };
  const db = rootCauses({ DIR, now: () => state.time, ...extra });
  const job = (id, fields = {}) => ({ id, status: 'applied', mode: 'write', cwd: path.join(DIR, 'repo'),
    files: [{ path: 'lib/day.js' }], verify: 'npm test', verifyResult: pass, answer: '教训：' + fix + '\n根因类别：logic', ...fields });
  const add = (id, text = symptom, fields) => {
    const j = job(id, fields);
    db.verify(j, j, text);
    return j;
  };
  return Object.assign(state, { job, add, db, repo: repoKey(job('demo')) });
}

async function controller(t, local = false) {
  let flow;
  const home = temp(t, () => flow?._t.saveNow()), conf = path.join(home, '.config', 'vpsc');
  const node = local ? 'local-pc' : 'worker', sign = testWindow(conf);
  const call = (route, body, source = 'console', q) => flow.handle(route, body ? 'POST' : 'GET', new URLSearchParams(q), () => body, source);
  const post = (route, body) => flow.nodes.handle(node, '/node/' + route, { v: 1, ...body });
  async function ok(...args) {
    const [code, data] = await call(...args);
    assert.equal(code, 200, data.error);
    return data;
  }
  const list = async (q, source) => (await ok('/flow/rootcause', null, source, q)).list;
  const detail = (id, source) => ok('/flow/job', null, source, { id });
  const action = body => ok('/flow/window-action', sign(body), 'client');
  async function open() {
    const first = !flow;
    flow?._t.saveNow();
    flow = require('../flow.js')({ HOME: home, CONF_DIR: conf, localControl: local, edition: local ? 'loop' : 'personal' },
      { noTimers: true, offlineExecutors: true });
    flow.cfg().textModel = 'off';
    if (first) await flow.nodes.register(sign({ action: 'add', name: node, id: node }));
    await post('hello', { node, version: 'test', platform: local ? process.platform : 'linux', ...(!local && { sandboxed: 'bwrap' }),
      redoPrompt: true, concurrency: 1, requiresApproval: local, projects: [{ id: 'demo', label: '项目', path: home }], executors: [{ id: 'codex' }] });
  }
  async function claim(j) {
    if (j.status === 'awaiting-start') {
      const specHash = require('../node-proto.js').specHash((await detail(j.id)).start);
      await action({ action: 'node-approve', id: j.id, specHash });
    }
    const [spec] = (await post('poll', { running: [] })).jobs;
    assert.equal(spec?.id, j.id);
    return spec;
  }
  async function run(verifies, job, fields) {
    const spec = await claim(job || await ok('/flow/jobs', { node, project: 'demo', executor: 'codex', mode: 'write',
      model: 'gpt-5-codex', verify: 'npm test', prompt: '处理日期', needs_approval: true, pre_review: false, batch: false }));
    const base = fixtureResult(spec);
    const result = { ...base, verifies, rounds: verifies.length,
      answer: '教训：' + fix + '\n根因类别：logic\n提交信息：修复日期', ...(typeof fields === 'function' ? fields(base) : fields) };
    await post('result', result);
    return { ...result, spec };
  }
  async function apply({ id, sha256, attempt }, options = {}) {
    const approved = await ok('/flow/action', sign({ action: 'approve', id, sha256 }));
    assert.equal(approved.status, 'applying');
    if (options.restart) await open();
    assert.equal((await post('poll', { running: [] })).apply[0].id, id);
    if (options.before) await options.before();
    await post('applied', { id, attempt, ...(options.conflict ? { ok: false, conflict: true, error: '合入冲突' } : { ok: true, commit }) });
  }
  await open();
  return { conf, call, ok, post, open, run, apply, detail, action, list, get flow() { return flow; } };
}

for (const local of [false, true]) test((local ? '回环本机' : 'VPS') + '派单机等实际合入，重启、重发不重记，原文不进闭环数据', async t => {
  const c = await controller(t, local);
  await c.action({ action: 'loopdata', id: 'on' });
  const { spec, ...r } = await c.run([fail, pass]);
  assert.equal((await c.detail(r.id)).status, 'awaiting');
  assert.deepEqual(await c.list(), []);
  assert.equal(fs.existsSync(path.join(c.conf, 'flow', 'rootcause')), false);
  assert.equal((await c.post('result', r)).dup, true);
  await c.apply(r, { restart: true, before: async () => assert.deepEqual(await c.list(), []) });
  assert.equal((await c.post('result', r)).dup, true);
  const rows = await c.list();
  assert.equal(rows.length, 1);
  const [row] = rows;
  assert.deepEqual(row, { id: 'verify:' + r.id, t: row.t, source: 'verify', job: r.id, root: r.id, commit,
    repo: repoKey({ node: local ? 'local-pc' : 'worker', project: 'demo' }), symptom: lessons.verifyText(spec.verify, fail.out),
    category: 'logic', fix, files: [r.files[0].path] });
  assert.deepEqual(await c.list({ category: 'logic', q: '跨月' }, 'mcp'), rows);
  const query = { action: 'rootcause', args: { category: 'logic', q: '跨月' } };
  assert.deepEqual(await c.ok('/flow/act', query, 'mcp'), { list: rows });
  assert.equal((await c.call('/flow/act', query, 'client'))[0], 403);
  assert.deepEqual(await c.list({ category: 'dep' }), []);
  for (const actor of ['client', 'relay', 'feishu', 'phone']) assert.equal((await c.call('/flow/rootcause', null, actor))[0], 403, actor);
  for (const actor of ['console', 'mcp']) assert.equal((await c.call('/flow/rootcause', { action: 'delete' }, actor))[0], 403);
  const data = await c.action({ action: 'loopdata', id: 'export' });
  assert.equal(data.rows.length, 1);
  assert.doesNotMatch(JSON.stringify(data), /parseDay|日期|board-test|跨月/);
  assert.ok(!require('../node-code.js').workerFiles().includes('remote/flow-rootcause.js'));
});

test('拒绝、合入冲突、首轮就过、命令不存在、超时和网络错误均不记', async t => {
  const c = await controller(t);
  const r = await c.run([fail, pass]);
  await c.ok('/flow/action', { action: 'reject', id: r.id });
  await c.apply(await c.run([fail, pass]), { conflict: true });
  for (const failed of [null, { ...fail, code: 127 }, { ...fail, timeout: true }, { ...fail, timedOut: true }, { ...fail, out: 'Error: connect ECONNREFUSED 127.0.0.1:5432' }])
    await c.apply(await c.run(failed ? [failed, pass] : [pass]));
  assert.deepEqual(await c.list(), []);
});

test('验收超时只剩 128 和结束标记时不算修复，普通 128 仍按失败处理', async t => {
  const c = await controller(t);
  const timed = await require('../flow-verify.js').judgeRound(null, {
    ...fail, code: 128, timedOut: true, out: 'ok 1353 - 最后一条用例\n\n（超时，已结束）',
  });
  await c.apply(await c.run([timed, pass]));
  assert.deepEqual(await c.list(), []);
  const fixed = await c.run([{ ...fail, code: 128 }, pass]);
  await c.apply(fixed);
  assert.deepEqual((await c.list()).map(r => r.job), [fixed.id]);
});

test('只有可信的返工关系才算同一链路，淘汰也不能让未合入的教训进库', async t => {
  const c = await controller(t);
  const rejected = await c.run([fail, pass]);
  await c.ok('/flow/action', { action: 'reject', id: rejected.id });
  const failed = await c.run([{ ...fail, out: 'not ok - fakeParent unrelated task' }]);
  const separate = await c.ok('/flow/jobs', { node: 'worker', project: 'demo', executor: 'codex', mode: 'write',
    model: 'gpt-5-codex', verify: 'npm test', prompt: '独立的另一单', parent: failed.id, needs_approval: true, pre_review: false, batch: false });
  await c.apply(await c.run([pass], separate));
  assert.deepEqual(await c.list(), []);
  c.flow._t.saveNow();
  const file = path.join(c.conf, 'flow', 'lessons.json');
  const data = JSON.parse(fs.readFileSync(file));
  const rows = Object.values(data).flat();
  assert.ok(rows.some(x => x.fixJob === rejected.id));
  for (const x of rows) x.t = 1;
  fs.writeFileSync(file, JSON.stringify(data));
  await c.open();
  assert.deepEqual((await c.ok('/flow/lessons')).list, []);
  assert.deepEqual(await c.list(), []);
});

test('跨单返工用上一单的失败和修好那单的回复，详情限窗口，派单时才加历史参考', async t => {
  const c = await controller(t);
  const prior = await c.run([fail, pass]);
  await c.apply(prior);
  const failed = await c.run([fail]);
  assert.doesNotMatch(failed.spec.prompt, /以前类似的问题/);
  assert.deepEqual((await c.detail(failed.id)).similar.map(r => r.job), [prior.id]);
  for (const who of ['mcp', 'client', 'relay']) assert.equal((await c.detail(failed.id, who)).similar, undefined);
  const rework = await c.ok('/flow/action', { action: 'rework', id: failed.id, note: '修日期' });
  const next = await c.run([pass], rework);
  assert.match(next.spec.prompt, /以前类似的问题，仅供参考[\s\S]*根因是月份偏移/);
  assert.doesNotMatch((await c.detail(next.id)).prompt, /以前类似的问题/);
  assert.equal((await c.list()).length, 1);
  await c.apply(next);
  const rows = await c.list();
  assert.equal(rows.length, 2);
  const row = rows.find(r => r.job === next.id);
  assert.equal(row.root, failed.id);
  assert.equal(row.symptom, lessons.verifyText('npm test', fail.out));
  assert.deepEqual(row.files, [next.files[0].path]);
});

test('回环返工的完整开跑预览只给窗口，签名后带同一份参考，任务和通讯里不留提示副本', async t => {
  const c = await controller(t, true);
  const prior = await c.run([fail, pass]);
  await c.apply(prior);
  const failed = await c.run([fail]);
  const next = await c.ok('/flow/action', { action: 'rework', id: failed.id, note: '修正日期' });
  assert.equal(next.status, 'awaiting-start');
  const { start } = await c.detail(next.id);
  assert.match(start.prompt, /以前类似的问题，仅供参考/);
  for (const who of ['client', 'relay', 'feishu', 'mcp'])
    assert.doesNotMatch(JSON.stringify(await c.detail(next.id, who)), /以前类似的问题/);
  const { spec } = await c.run([pass], next);
  assert.equal(spec.prompt, start.prompt);
  c.flow._t.saveNow();
  assert.doesNotMatch(fs.readFileSync(path.join(c.conf, 'flow', 'jobs.json'), 'utf8'), /以前类似的问题/);
});

test('长日志交棒留前 40 行，根因库取后面的真实失败行，多次返工、重启和关账本仍能找到修好轮与链首', async t => {
  const c = await controller(t);
  c.flow.cfg().autoOpt = { ledger: false };
  const startJob = await c.run([fail]);
  const rework = id => c.ok('/flow/action', { action: 'rework', id, note: '继续' });
  const lines = Array.from({ length: 50 }, (_, i) => '正常输出内容 ' + i);
  const token = 'sk-' + 'z'.repeat(40);
  const long = { ...fail, out: [...lines, symptom + ' ' + token].join('\n') };
  const fixed = await c.run([long, pass], await rework(startJob.id));
  assert.equal(c.flow._t.jobs().find(j => j.id === fixed.id).lastFailedVerify, lines.slice(0, 40).join('\n'));
  c.flow._t.saveNow();
  assert.ok(!fs.readFileSync(path.join(c.conf, 'flow', 'jobs.json'), 'utf8').includes(token));
  const last = await c.run([pass], await rework(fixed.id), { answer: '后来只修改了文案' });
  assert.deepEqual(await c.list(), []);
  await c.apply(last, { restart: true });
  const [row] = await c.list();
  assert.equal(row.symptom, lessons.verifyText('npm test', symptom + ' [已打码]'));
  assert.equal(row.fix, fix);
  assert.equal(row.category, 'logic');
  assert.equal(row.job, last.id);
  assert.equal(row.root, startJob.id);
  assert.deepEqual(row.files, [fixed.files[0].path]);
});

test('同类教训已合并或被忘掉，重启后仍按这一次长日志的真实失败行入库', async t => {
  const c = await controller(t);
  const original = await c.run([fail, pass]);
  await c.apply(original);
  const long = { ...fail, out: '正常输出内容\n'.repeat(50) + symptom.replace('3 -', '4 -') };
  const fixed = await c.run([long, pass]);
  const { list } = await c.ok('/flow/lessons');
  assert.equal(list.length, 1);
  assert.equal(list[0].n, 2);
  await c.action({ action: 'lesson-forget', id: list[0].id, fp: list[0].fp });
  await c.apply(fixed, { restart: true });
  const row = (await c.list()).find(x => x.job === fixed.id);
  assert.equal(row.symptom, lessons.verifyText('npm test', long.out));
});

test('验收已转过后又改动，合入最终版或选回通过的轮次，都保留实际修好轮的证据', async t => {
  const c = await controller(t);
  for (const pick of [false, true]) {
    const verifies = [fail, pass, pick ? fail : pass];
    const result = await c.run(verifies, null, base => ({
      checkpoints: verifies.map((v, i) => ({ n: i + 1, at: i + 1, files: base.files, add: 1, del: 0,
        deltaFiles: [{ ...base.files[0], path: 'round-' + (i + 1) + '.js' }], verify: { code: v.code }, verifyOut: v.out,
        answer: i === 1 ? '教训：真正的修法\n根因类别：test' : '其他轮次', sha256: base.sha256,
        ...(i === 2 ? { final: true } : { patch: base.patch }), delta: base.patch, deltaSha256: base.sha256 })),
    }));
    if (pick) await c.ok('/flow/action', { action: 'use-round', id: result.id, n: 2 });
    await c.apply(result);
    const row = (await c.list()).find(x => x.job === result.id);
    assert.equal(row?.fix, '真正的修法');
    assert.equal(row.category, 'test');
    assert.deepEqual(row.files, ['round-2.js']);
  }
});

test('看板指派到节点后按实际项目匹配，写单合入才记信号，闭环数据不带原文', async t => {
  const c = await controller(t);
  const board = require('../board.js')({ dir: path.join(c.conf, 'board'), projectDir: d => d, executors: ['codex'], jobs: () => [] });
  try {
    await board.signal({ id: 'evt', at: start, source: 'patrol', kind: 'patrol:fail', severity: 'warn',
      fingerprint: '私密指纹', title: '私密标题', summary: '跨月算错的私密摘要', metrics: {}, refs: [], needsRaw: false, audience: 'tech', labels: [] });
  } finally { await board.close(); }
  await c.open();
  await c.action({ action: 'loopdata', id: 'on' });
  const prior = await c.run([fail, pass]);
  await c.apply(prior);
  const cwd = path.join(c.conf, '..', '..', 'repo');
  fs.mkdirSync(cwd);
  await c.ok('/board/members', { action: 'create', name: '甲', executor: 'codex', node: 'worker', project: 'demo', model: 'gpt-5-codex' });
  let ticket = await c.ok('/board/ticket', null, 'console', { id: 'BD-1' });
  const change = async fields => {
    ticket = await c.ok('/board/ticket', { id: ticket.id, ifVersion: ticket.version, ...fields });
  };
  await change({ action: 'update', cwd, mode: 'write', verify: 'npm test' });
  assert.deepEqual(ticket.similar, []);
  await change({ action: 'assign', assignee: { kind: 'executor', who: 'codex', member: '甲' } });
  assert.deepEqual(ticket.similar.map(r => r.job), [prior.id]);
  await change({ action: 'move', status: 'todo' });
  const job = c.flow._t.jobs().find(j => j.ticket === ticket.id);
  assert.ok(job, ticket.lastChange);
  const result = await c.run([pass], job);
  assert.equal((await c.list()).length, 1);
  await c.apply(result);
  const rows = await c.list();
  assert.equal(rows.length, 2);
  const signal = rows.find(r => r.source === 'signal');
  assert.equal(signal.repo, repoKey(job));
  assert.equal(signal.job, result.id);
  assert.equal(signal.symptom, ticket.signal.summary);
  assert.equal(signal.signalKind, 'patrol:fail');
  assert.equal(signal.commit, commit);
  const data = await c.action({ action: 'loopdata', id: 'export' });
  assert.doesNotMatch(JSON.stringify(data), /私密|跨月|parseDay|board-test/);
});

test('看板信号在合入后记一次，只给窗口列历史，清单确认 gone 后原月补时间', async t => {
  let board;
  const home = temp(t, () => board?.close());
  const DIR = path.join(home, 'flow'), dir = path.join(home, 'board'), cwd = path.join(home, 'repo');
  const signal = { id: 'evt', at: start - 500, source: 'risk', kind: 'risk:day', severity: 'warn',
    fingerprint: 'day', title: '日期不对', summary: '跨月算错日期', metrics: {}, refs: [], needsRaw: false, audience: 'tech', labels: [] };
  const verdict = (id, result, at) => ({ id, source: signal.source, fingerprint: signal.fingerprint, at,
    verify: { result, round: 1, liveAt: start, until: start + 300000 } });
  const events = [signal, verdict('v1', 'watching', start + 40), verdict('v2', 'gone', start + 320000)];
  let time = start, n = 1;
  const now = () => time, db = rootCauses({ DIR, now });
  const j = { id: 'job1', cwd, status: 'awaiting', mode: 'write', ticket: 'BD-1', attempt: 1, executor: 'codex',
    files: [{ path: 'day.js' }], answer: '根因类别：ui\n教训：月份要从一开始算', commit };
  const previous = { ...j, id: 'prior', status: 'applied', answer: '上一回的修法' };
  db.verify({ ...previous, verifyResult: pass }, { ...previous, verifyResult: pass }, symptom);
  board = require('../board.js')({ dir, now, rootCause: db, projectDir: d => d, executors: ['codex'], jobs: () => [],
    signalFeed: () => 'https://example.invalid/feed?space=here', signalToken: () => 'test-only', onSignalFixed: () => null,
    signalFetch: async url => ({ ok: true, json: async () => ({ v: 1, items: events.slice(Number(url.searchParams.get('after')), n), next: String(n) }) }) });
  const detail = async source => (await board.handle('/board/ticket', 'GET', new URLSearchParams({ id: j.ticket }), () => null, source))[1];
  const rows = () => db.search({}).filter(r => r.source === 'signal');
  await board.pullSignals();
  assert.deepEqual((await detail('console')).similar.map(r => r.job), ['prior']);
  for (const source of ['client', 'mcp', 'relay']) assert.equal((await detail(source)).similar, undefined);
  await board.onRun(j);
  assert.deepEqual(rows(), []);
  j.status = 'applied';
  await board.onRun(j);
  await board.onRun(j);
  const row = { id: 'signal:job1', t: start, source: 'signal', job: j.id, root: j.id, repo: repoKey(j), commit,
    category: 'ui', fix: '月份要从一开始算', symptom: signal.summary, files: ['day.js'], signalKind: signal.kind, firstAt: signal.at, fixAt: start };
  assert.deepEqual(rows(), [row]);
  assert.deepEqual((await detail('console')).similar.map(r => r.job), ['prior']);
  assert.doesNotMatch(fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8'), /上一回的修法|similar/);
  time += 300000; n++;
  await board.pullSignals();
  assert.equal((await detail('console')).signal.watch.state, 'watching');
  assert.deepEqual(rows(), [row]);
  time += 300000; n++;
  await board.pullSignals();
  assert.equal((await detail('console')).signal.watch.state, 'gone');
  assert.deepEqual(rows(), [{ ...row, goneAt: events.at(-1).at }]);
  assert.deepEqual(fs.readdirSync(path.join(DIR, 'rootcause')), ['2026-12.jsonl']);
});

test('报修或标已发版时直接确认 gone，优先用回执 endAt，卡片仍保留类似问题', async t => {
  for (const manual of [false, true]) {
    const { db, DIR, add, job } = fixture(t);
    const signal = { id: 'evt', at: start - 500, source: 'risk', kind: 'risk:day', severity: 'warn',
      fingerprint: 'day', title: '日期不对', summary: '跨月算错日期', metrics: {}, refs: [], needsRaw: false, audience: 'tech', labels: [] };
    const gone = { state: 'gone', round: 1, liveAt: start, until: start + 200, endAt: start + 220 };
    const board = require('../board.js')({ dir: path.join(DIR, 'board'), now: () => start, rootCause: db,
      projectDir: d => d, executors: ['codex'], jobs: () => [], signalFeed: () => 'https://example.invalid/feed?space=here',
      signalToken: () => 'test-only', signalFetch: async () => ({ ok: true, json: async () => ({ v: 1, items: [signal], next: '1' }) }),
      onSignalFixed: () => manual ? { state: 'waiting', round: 1, mode: 'manual' } : gone, onSignalLive: () => gone });
    try {
      add('prior');
      await board.pullSignals();
      const id = 'BD-1';
      await board.onRun(job('new', { ticket: id, attempt: 1, executor: 'codex' }));
      await new Promise(resolve => setImmediate(resolve)); // reportFixed 在看板事务结束后才启动
      await board.maintain(); // 排在报修回执后方，等写队列排空
      if (manual) {
        const [status, ticket] = await board.handle('/board/ticket', 'POST', new URLSearchParams(), () => ({ id, action: 'signal-live' }), 'console');
        assert.equal(status, 200);
        assert.deepEqual(ticket.similar?.map(r => r.job), ['prior']);
      }
      assert.equal(db.search({}).find(r => r.source === 'signal')?.goneAt, gone.endAt);
    } finally { await board.close(); }
  }
});

test('打码先于截取，所有来源和补写只保留允许的字段，修好轮用增量文件', t => {
  const opaque = 'test-node-secret', key = 'sk-' + 'x'.repeat(40);
  const { add, db, dir, job } = fixture(t, { redact: s => s.replaceAll(opaque, '[已打码]') });
  const j = add('verified', '挂'.repeat(590) + key + '尾'.repeat(40), {
    rounds: [{ n: 1, verify: fail, answer: '不能取这一轮' }, { n: 2, final: true, verify: pass, files: ['old.js'],
      deltaFiles: [{ path: 'src/' + opaque + '.js' }, { path: key + '.js' }, ...Array.from({ length: 25 }, (_, i) => 'lib/file-' + i + '.js')],
      answer: '根因类别：logic\n教训：根因是' + key + '，以后去掉 ' + opaque + '\n提交信息：修复' }],
  });
  db.commit({ ...j, commit: opaque });
  db.signal(job('signal', { answer: '前'.repeat(500) + key + '结'.repeat(290), files: ['a@example.invalid'], ledgerBase: { root: opaque } }),
    { kind: opaque, summary: 'Bearer ' + opaque + ' ' + key, firstAt: start - 2000, raw: '禁止写入' }, start);
  const block = '-----BEGIN PRIVATE KEY-----\n占位的密钥内容\n-----END PRIVATE KEY-----';
  db.archive('worker:demo', { id: 'old', src: 'before', text: '历史 ' + key + ' ' + opaque + '\n' + block, files: [opaque] });
  const disk = fs.readFileSync(path.join(dir, '2026-12.jsonl'), 'utf8');
  assert.doesNotMatch(disk, /sk-|xxxx|test-node|example\.invalid|不能取|禁止写入|old\.js|PRIVATE KEY|占位的密钥内容/);
  assert.match(disk, /已打码/);
  const rows = db.search({});
  assert.equal(rows.length, 3);
  const v = rows.find(r => r.job === 'verified');
  assert.equal(v.symptom.length, 600);
  assert.equal(v.files.length, 20);
  assert.equal(v.commit, '[已打码]');
  assert.equal(v.fix, '根因是[已打码]，以后去掉 [已打码]');
  const s = rows.find(r => r.source === 'signal');
  assert.equal(s.category, 'unknown');
  assert.equal(s.fix.length, 300);
  assert.ok(s.fix.endsWith('结'.repeat(290)));
  assert.equal(rows.find(r => r.source === 'lesson').repo, normRepo('worker:demo'));
});

test('旧教训或轮次回复中仅私钥头被打过码，转存和取回复末尾时也不留下正文', t => {
  const { DIR, db, dir, repo, job } = fixture(t);
  const partial = '[已打码]\n模拟的私钥正文\n-----END RSA PRIVATE KEY-----';
  fs.writeFileSync(path.join(DIR, 'lessons.json'), JSON.stringify({ [repo]: [{ id: 'legacy', t: 1, text: '旧教训 ' + partial }] }));
  lessons({ DIR, archive: db.archive }).maintain();
  db.signal(job('masked', { answer: '修复经过\n' + partial + '\n现在可以通过' }), { kind: 'error', summary: '信号摘要' });
  assert.equal(db.search({}).length, 2);
  const text = fs.readFileSync(path.join(dir, '2026-12.jsonl'), 'utf8');
  assert.doesNotMatch(text, /模拟的私钥正文|PRIVATE KEY/);
  assert.match(text, /已打码/);
});

test('按北京时间保留当月和前 11 个月，半行不影响继续写入，清理不碰别的文件', t => {
  const f = fixture(t);
  f.add('dec');
  const file = path.join(f.dir, '2026-12.jsonl');
  fs.appendFileSync(file, '{"id":');
  f.add('dec2');
  fs.writeFileSync(path.join(f.dir, '2025-11.bak'), '原样');
  assert.deepEqual(f.db.search({}).map(r => r.job), ['dec', 'dec2']);
  f.time += 1000;
  f.add('jan');
  f.time = Date.UTC(2027, 10, 30, 15, 59, 59);
  f.db.maintain();
  assert.equal(f.db.search({}).length, 3);
  f.time += 1000;
  const reloaded = rootCauses({ DIR: f.DIR, now: () => f.time });
  assert.deepEqual(reloaded.search({}).map(r => r.job), ['jan']);
  assert.deepEqual(fs.readdirSync(f.dir).sort(), ['2025-11.bak', '2027-01.jsonl']);
});

test('搜索按仓库优先再比词元和文件名，也能按修法、类别、条数查，类似问题限同仓库三条', t => {
  const { db, add, repo } = fixture(t);
  add('same', '跨月缺一条', { files: ['lib/other.js'], answer: '回拨时钟' });
  add('best', '跨月失败', { files: ['x/clock.js'] });
  const worker = add('other', '跨月失败 clock.js', { node: 'worker', project: 'demo' });
  for (let i = 0; i < 22; i++) add('rest' + i, '跨月无效');
  assert.equal(db.search({}).length, 20);
  const q = '跨月失败 clock.js';
  assert.equal(db.search({ q, repo })[0].job, 'best');
  assert.equal(db.search({ q, repo: 'worker:demo', limit: '1' })[0].repo, repoKey(worker));
  assert.deepEqual(db.search({ q: '回拨', category: 'unknown' }).map(x => x.job), ['same']);
  assert.deepEqual(db.search({ q: 'unmatched' }), []);
  const similar = db.similar({ repo, q });
  assert.equal(similar.length, 3);
  assert.ok(similar.every(r => r.repo === repo));
  assert.deepEqual(db.similar({ repo: 'other:repo', q }), []);
});

test('提示双门槛，正文 Jaccard 恰好 0.3 可用，只有文件、只有症状或只有同一命令均不附', t => {
  const { db, add, repo } = fixture(t);
  const text = 'alpha bravo charlie delta echo foxtrot';
  add('one', lessons.verifyText('npm test', text));
  const hint = (q, files) => db.prompt({ repo, q: lessons.verifyText('npm test', q), files });
  assert.equal(hint(text, ['old/not-day.js']), '');
  assert.equal(hint('three other words', ['day.js']), '');
  assert.equal(hint('alpha bravo charlie golf hotel india juliet kilo', ['day.js']), '');
  assert.match(hint('alpha bravo charlie golf hotel india juliet', ['src\\day.js']), /以前类似的问题，仅供参考/);
  assert.match(hint(text + ' lib/day.js'), /以前类似的问题，仅供参考/);
  assert.equal(db.prompt({ repo: 'other:demo', q: text, files: ['day.js'] }), '');
});

test('域名、普通对象属性、版本号、打码后的文件名都不算提示的文件或反引号标识符', t => {
  const { db, add, repo } = fixture(t);
  const q = 'not ok 1 - example.com 解析 user.name 失败 1.2.x';
  add('one', q, { files: ['[已打码]'] });
  assert.equal(db.prompt({ repo, q }), '');
  assert.equal(db.prompt({ repo, q, files: ['[已打码]'] }), '');
  add('two', q + ' — `parseDate`', { files: [] });
  assert.equal(db.prompt({ repo, q: q + ' — parseDate' }), '');
  assert.match(db.prompt({ repo, q: q + ' — `parseDate`' }), /以前类似的问题，仅供参考/);
});

test('反引号标识符也能过门槛，最多两条、含标题不超过 600 字，归档教训不再提示', t => {
  const { db, add, repo } = fixture(t);
  const q = symptom + '错'.repeat(560);
  db.archive(repo, { id: 'old', key: q, text: '归档的旧教训', src: 'old' });
  assert.equal(db.prompt({ repo, q }), '');
  for (let i = 0; i < 4; i++) add('long' + i, q, { answer: '修'.repeat(300) });
  const prompt = db.prompt({ repo, q });
  assert.equal((prompt.match(/^- /gm) || []).length, 2);
  assert.ok(prompt.length <= 600);
  assert.doesNotMatch(prompt, /归档的旧教训/);
  assert.equal(db.prompt({ repo, q: q.replaceAll('`', '') }), '');
});

test('教训满 30 条或满 30 天先转存，只转一次，已记录的修复和手动忘掉的不重复留底', t => {
  const { DIR, db, repo, add } = fixture(t);
  const file = path.join(DIR, 'lessons.json');
  const opts = { DIR, archive: db.archive };
  const lib = lessons(opts);
  const [old] = lib.put(repo, { items: [symptom], src: 'origin', files: ['day.js'] });
  lib.put(repo, { items: Array.from({ length: 30 }, (_, i) => '必须考虑第 ' + i + ' 处范围'), src: 'review-job' });
  assert.equal(lib.list(repo).length, 30);
  assert.doesNotMatch(lib.attach(repo, undefined, undefined, { text: symptom }), /跨月/);
  assert.deepEqual(db.search({}).map(r => [r.source, r.symptom, r.files]), [['lesson', symptom, ['day.js']]]);
  assert.equal(db.prompt({ repo, q: symptom }), '');
  assert.equal(lib.forget(lib.list(repo)[0].id), true);
  assert.equal(db.search({}).length, 1);
  const t0 = Date.now() - 31 * 864e5;
  const j = add('fixed', '错误发生在别的测试');
  fs.writeFileSync(file, JSON.stringify({ [repo]: [{ ...old.row, t: t0 }, { id: 'duplicate', kind: 'verify', src: j.id,
    text: '提炼过的另一种说法', t: t0 }, { id: 'long', pinned: true, text: '常驻规矩', t: t0 }],
    'worker:demo': [{ id: 'old', t: t0, text: '以前的审查意见', src: 'before' }] }));
  const next = lessons(opts);
  next.maintain();
  assert.deepEqual(lessons(opts).list().map(x => x.id), ['long']);
  const rows = db.search({});
  assert.equal(rows.length, 3);
  assert.equal(rows.find(r => r.job === 'before').repo, normRepo('worker:demo'));
  assert.equal(rows.filter(r => r.source === 'lesson').length, 2);
});

test('根因库磁盘异常不挡原有流程，转存失败先留着，恢复后再试', t => {
  const { DIR, db, dir, repo, add } = fixture(t);
  const file = path.join(DIR, 'lessons.json');
  fs.writeFileSync(file, JSON.stringify({ [repo]: [{ id: 'expired', t: 1, text: '旧教训不能白删', src: 'old' }] }));
  fs.writeFileSync(dir, '占位');
  const errors = t.mock.method(console, 'error', () => {});
  const lib = lessons({ DIR, archive: db.archive });
  assert.doesNotThrow(() => add('ignored'));
  assert.equal(db.prompt({ repo, q: symptom }), '');
  assert.deepEqual(db.similar({ repo, q: symptom }), []);
  assert.equal(lib.attach(repo), '');
  assert.ok(errors.mock.calls.length);
  assert.equal(JSON.parse(fs.readFileSync(file))[repo].length, 1);
  fs.renameSync(dir, dir + '.bak');
  lib.maintain();
  assert.deepEqual(lessons({ DIR }).list(), []);
  assert.deepEqual(db.search({}).map(x => x.symptom), ['旧教训不能白删']);
});

test('超额转存失败的教训不再占名额、重复通知或被附进提示，重启后仍能转存', t => {
  const { DIR, db, repo } = fixture(t);
  let available = false, full = 0;
  const opts = { DIR, archive: (key, row) => available && db.archive(key, row), onFull: (_, n) => { full += n; } };
  const lib = lessons(opts);
  lib.put(repo, { items: [symptom], src: 'old' });
  lib.put(repo, { items: Array.from({ length: 30 }, (_, i) => '必须考虑第 ' + i + ' 处范围'), src: 'new' });
  assert.equal(lib.list(repo).length, 30);
  lib.maintain();
  assert.equal(full, 1);
  assert.equal(lib.forget(lib.list(repo)[0].id), true);
  const next = lessons(opts);
  assert.equal(next.list(repo).length, 29);
  assert.doesNotMatch(next.attach(repo, undefined, undefined, { text: symptom }), /跨月/);
  assert.deepEqual(db.search({}), []);
  available = true;
  next.maintain();
  assert.deepEqual(db.search({}).map(x => x.symptom), [symptom]);
  assert.equal(next.list(repo).length, 29);
});

test('本机文件不进备份，增补、搜索、提示、转存和清理都不发网络请求', t => {
  const backup = require('../backup.js'), calls = [];
  const conf = temp(t);
  for (const suffix of ['', '/2026-12.jsonl', '/2026-12.jsonl.123.4.tmp']) {
    const p = '.config/vpsc/flow/rootcause' + suffix;
    assert.equal(backup.allowed(p), false);
    assert.equal(backup.ancestor(p), false);
    assert.throws(() => rootCauses.checkRootCauseFile(conf, path.join(conf, 'flow', 'rootcause' + suffix)), { status: 403 });
  }
  assert.doesNotThrow(() => rootCauses.checkRootCauseFile(conf, path.join(conf, 'flow', 'rootcause-other')));
  assert.equal(backup.allowed('.config/vpsc/flow/ledger.jsonl'), true);
  for (const [target, method] of [[global, 'fetch'], [require('node:http'), 'request'], [require('node:https'), 'request'],
    [require('node:http'), 'get'], [require('node:https'), 'get'], [require('node:net').Socket.prototype, 'connect']])
    t.mock.method(target, method, () => { calls.push(method); throw Error('不允许联网'); });
  const { db, job, add, repo } = fixture(t);
  const j = add('one');
  db.commit({ ...j, commit });
  db.signal(job('two'), { kind: 'watch', summary: symptom }, start);
  db.gone('two', start + 6000);
  db.archive(repo, { id: 'three', src: 'old', text: '先复制后处理' });
  db.maintain();
  assert.equal(db.search({}).length, 3);
  assert.equal(db.similar({ repo, q: symptom }).length, 2);
  assert.match(db.prompt({ repo, q: symptom }), /以前类似的问题/);
  assert.deepEqual(calls, []);
});

test('窗口列表只展示前三条相似问题，点开有全文、文件和完整提交号，外部原文不能变成 HTML', () => {
  const { jvRootCauses } = require('../../local/public/jobview.js');
  const esc = s => String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
  const rows = Array.from({ length: 4 }, (_, i) => ({ id: String(i), job: 'job' + i, t: start, repo: '<repo>',
    category: 'logic', source: 'signal', commit, files: ['day.js'], symptom: '<script>' + symptom, fix: fix + '末'.repeat(80) + '<img>' }));
  const html = jvRootCauses(rows, esc);
  assert.match(html, /以前类似的问题/);
  assert.equal((html.match(/<details/g) || []).length, 3);
  assert.doesNotMatch(html, /<script>|<img>|<repo>|job3/);
  assert.ok(html.includes(commit) && html.includes('day.js') && html.includes(esc(rows[0].fix)));
  assert.match(jvRootCauses(rows, esc, false), /job3/);
  assert.equal(jvRootCauses([], esc), '');
});

test('两版窗口的验收输出和信号卡片展示类似问题，打回规则页发只读搜索，手机隐藏入口', async () => {
  const { fixture: windowFixture, source } = require('./helpers/loop-window.js');
  const row = { id: 'verify:prior', t: start, repo: 'node:worker/demo', job: 'prior', category: 'logic',
    source: 'verify', symptom, fix: fix + '<img>', commit, files: ['day.js'] };
  const urls = [], categories = [], button = {};
  const h = windowFixture({ ACTS: {}, Element: class {}, fmtDay: String, fmtTime: String,
    Option: class { constructor(label, value) { this.value = value; } },
    FormData: class { constructor(form) { return Object.entries(form.fields); } },
    vps: async (url, options) => { urls.push([url, options]); return { list: urls.length === 1 ? [row] : [] }; } });
  h.add('main'); h.add('page-flow'); h.ctx.document.hasFocus = () => true;
  for (const file of ['jobview.js', 'flow.js', 'board.js', 'rules.js']) h.run(source(file), file);
  const { T, FL, wsHtml } = h.load('task', 'T, FL, wsHtml');
  const d = { id: 'bad', status: 'failed', executor: 'codex', title: '处理日期', mode: 'write', log: [], risk: [], fileList: [],
    prompt: '检查', verify: 'npm test', verifyResult: { code: 1, out: '这次验收失败' }, similar: [row] };
  FL.detail[d.id] = d; T.tab = 'verify';
  for (const html of [h.ctx.flDetailHtml(d.id), wsHtml(d.id, d),
    h.ctx.bdSignalDetail({ signal: { metrics: {}, refs: [], summary: '这次验收失败' }, similar: [row] })]) {
    assert.match(html, /这次验收失败[\s\S]*以前类似的问题[\s\S]*根因是月份偏移/);
    assert.ok(html.includes(commit));
    assert.doesNotMatch(html, /<img>/);
  }
  d.verifyResult = pass;
  for (const html of [h.ctx.flDetailHtml(d.id), wsHtml(d.id, d)]) assert.doesNotMatch(html, /以前类似的问题/);
  const fields = { q: '跨月 & day.js', repo: row.repo, category: 'logic' };
  const form = h.add('rl-causes', { fields, elements: { category: { add: opt => categories.push(opt.value) } }, querySelector: () => button });
  const box = h.add('rl-cause-results');
  h.ctx.lpPhone = { can: () => false };
  h.ctx.rlCauseSearch();
  assert.equal(form.hidden, true);
  assert.equal(form.onsubmit, undefined);
  delete h.ctx.lpPhone;
  h.ctx.rlCauseSearch(); h.ctx.rlCauseSearch();
  assert.equal(form.hidden, false);
  assert.deepEqual(categories, require('../flow-verify.js').ROOT_CAUSES);
  await form.onsubmit({ preventDefault() {} });
  assert.deepEqual(urls, [['/flow/rootcause?' + new URLSearchParams(fields), undefined]]);
  assert.ok(box.innerHTML.includes(commit));
  assert.doesNotMatch(box.innerHTML, /<img>/);
  await form.onsubmit({ preventDefault() {} });
  assert.match(box.innerHTML, /没有找到匹配/);
  assert.equal(button.disabled, false);
});
