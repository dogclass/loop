'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const flow = require('../flow.js');
const ledger = require('../flow-ledger.js');
const usage = require('../flow-usage.js');
const products = require('../flow-products.js');
const { repoKey } = require('../flow-repo.js');
const { readJson, writeJson } = require('../jsonfile.js');
const { testWindow } = require('./fixtures/window.js');
const { checkKeyWrite } = require('../window-proof.js');
const { fixtureResult } = require('./helpers/fake-node.js');

const MIN = 60000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const start = Date.parse('2026-10-01T00:00:00+08:00');
test.beforeEach(t => require('./fixtures/loop-io.js')(require('../platform/index.js'), (obj, key, fn) => t.mock.method(obj, key, fn)));
function fixture(t) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-products-')));
  const conf = path.join(home, 'conf'), DIR = path.join(conf, 'flow');
  fs.mkdirSync(DIR, { recursive: true });
  const f = { home, conf, DIR, at: start + DAY, cfg: {}, tickets: [], decisions: [], jobs: [] };
  f.file = name => path.join(DIR, name);
  f.read = name => readJson(f.file(name), null);
  f.db = () => f.read('products.json');
  f.ledger = ledger({ DIR, getCfg: () => f.cfg, price: () => null, beat() {}, now: () => f.at });
  f.open = () => products({ DIR, getCfg: () => f.cfg, saveGroups: groups => { f.cfg.products = groups; },
    jobs: () => f.jobs, tickets: () => f.tickets, ledger: f.ledger, readUsage: async () => f.decisions, now: () => f.at });
  f.boot = (localControl = false) => {
    f.api = flow({ HOME: home, CONF_DIR: conf, localControl, edition: localControl ? 'loop' : 'personal' },
      { noTimers: true, offlineExecutors: true, now: () => f.at });
    return f.api;
  };
  f.call = (p, body, source = 'console', query = {}) => f.api.handle('/flow/' + p, body ? 'POST' : 'GET',
    new URLSearchParams(query), () => body, source);
  t.after(async () => {
    f.api?._t.saveNow();
    await fs.promises.rm(home, { recursive: true, force: true, maxRetries: 5 });
  });
  return f;
}
const local = (cwd, createdAt = start) => ({ id: 'j1', cwd, node: 'vps', status: 'done', createdAt });
const nodeJob = (id, createdAt = start) => ({ id, node: 'worker', project: 'api', cwd: '显示目录', mode: 'write', status: 'done', createdAt });
const decide = (id, look, wait, extra) => ({ kind: 'decide', id, look, wait, total: DAY, t: start, ...extra });
const accepted = (id, repo, parent = '', root = id, at = start) => ({ id, repo, parent, accepted: { root, at } });
const rowsOf = (...jobs) => new Map(jobs.map(j => [j.id, j]));

test('派单方记录节点单的仓库、两轮返工与合入，单次未点开不算用时，合入回执不重复计时', async t => {
  const f = fixture(t);
  const cwd = path.join(f.home, 'WEB') + path.sep;
  const sign = testWindow(f.conf);
  t.mock.method(Date, 'now', () => f.at);
  const api = f.boot();
  api.ledger.job(local(cwd), 'default');
  const job = await api.ledger.jobRecord('j1');
  assert.equal(job.repo, repoKey({ cwd }));
  assert.equal(job.result, 'completed');
  const [added, reg] = await f.call('nodes', sign({ action: 'add', id: 'worker', name: 'worker' }));
  assert.equal(added, 200, reg.error);
  const post = (route, body) => api.nodes.handle('worker', '/node/' + route, body);
  await post('hello', { v: 1, node: 'worker', platform: 'linux', version: 'fixture', concurrency: 1, requiresApproval: false,
    projects: [{ id: 'api', label: '项目', path: '/display' }], executors: [{ id: 'cursor' }] });
  const made = f.at;
  const [status, j] = await f.call('jobs', { node: 'worker', project: 'api', executor: 'cursor', account: 'fixture', model: 'demo',
    prompt: '测试', title: '测试', mode: 'write', pre_review: false, batch: false, needs_approval: true });
  assert.equal(status, 200, j.error);
  const repo = 'node:worker/api';
  assert.deepEqual(f.db()[repo], { firstJobAt: made, activeDays: ['2026-10-02'], userMs: 0 });
  const poll = () => post('poll', { v: 1, running: [] });
  const finish = async id => {
    const spec = (await poll()).jobs[0];
    assert.equal(spec.id, id);
    const result = fixtureResult(spec);
    await post('result', result);
    return result;
  };
  const rework = async id => {
    const [code, next] = await f.call('action', { action: 'rework', id, note: '补测试' });
    assert.equal(code, 200, next.error);
    return next.id;
  };
  await finish(j.id);
  f.at += 3 * MIN;
  assert.equal((await f.call('job', null, 'console', { id: j.id, seen: '1' }))[0], 200);
  f.at += 2 * MIN;
  const mid = await rework(j.id);
  await finish(mid);
  f.at += MIN;
  const last = await rework(mid);
  const result = await finish(last);
  f.at += MIN;
  assert.equal((await f.call('job', null, 'console', { id: last, seen: '1' }))[0], 200);
  f.at += 3 * MIN;
  assert.equal((await api.ledger.jobRecord(last)).parent, mid);
  const [code, approval] = await f.call('window-action', sign({ action: 'approve', id: last, sha256: result.sha256 }), 'client');
  assert.equal(code, 200, approval.error);
  assert.equal(approval.status, 'applying');
  const apply = (await poll()).apply[0];
  await post('applied', { v: 1, id: apply.id, attempt: apply.attempt, ok: true });
  const rows = (await api.usage.readAll()).filter(r => ['job', 'decide'].includes(r.kind));
  assert.deepEqual(rows.map(r => [r.kind, r.repo, r.id]), [j.id, mid, last].flatMap(id => [['job', repo, id], ['decide', repo, id]]));
  assert.deepEqual([rows[1].wait, rows[1].look, rows[1].total], [3 * MIN, 2 * MIN, 5 * MIN]);
  assert.equal(rows[3].total, MIN);
  assert.ok(!Object.hasOwn(rows[3], 'look') && !Object.hasOwn(rows[3], 'wait'));
  const merged = await api.ledger.jobRecord(last);
  assert.equal(merged.repo, repo);
  assert.equal(merged.accepted.root, j.id);
  assert.equal(f.db()[repo].userMs, 5 * MIN);
  const [, report] = await f.call('products');
  assert.deepEqual(report.current.rows.map(r => [r.name, r.samples, r.meanMs, r.waitMs, r.timed, r.untimed]), [['api', 1, 5 * MIN, 4 * MIN, 2, 1]]);
});

test('启动从 jobs.json 回填最早 createdAt 和北京活跃日，保留已淘汰仓库，不混入重考或还没有项目的节点', async t => {
  const f = fixture(t);
  const web = path.join(f.home, 'web'), repo = repoKey({ cwd: web });
  const old = { firstJobAt: start - 800 * DAY, activeDays: ['2023-01-01'], userMs: 54321 };
  assert.ok(writeJson(f.file('products.json'), { 'node:old/demo': old }));
  assert.ok(writeJson(f.file('jobs.json'), [
    local(web, start + 20), { ...local(web + path.sep, start - 1), id: 'j2' }, { ...local(web, start), id: 'j3' },
    nodeJob('n'), { ...nodeJob('x'), project: 'exam', exam: true }, { ...nodeJob('p'), project: '' }
  ]));
  f.boot();
  const saved = f.db();
  assert.deepEqual(saved[repo], { firstJobAt: start - 1, activeDays: ['2026-09-30', '2026-10-01'], userMs: 0 });
  assert.deepEqual(saved['node:old/demo'], old);
  assert.equal(Object.keys(saved).length, 3);
  assert.ok(writeJson(f.file('jobs.json'), [nodeJob('n')]));
  f.boot();
  assert.deepEqual(f.db(), saved);
  const [, data] = await f.call('products', null, 'console', { settings: '1' });
  assert.deepEqual(data.repos.map(x => x.name).sort(), ['api', 'demo', 'web']);
});

test('首次升级按单号关联旧账本和旧用量，只累加能归属的 look，重启不重复计入开产品用时', async t => {
  const f = fixture(t), repo = 'node:worker/api';
  t.mock.method(Date, 'now', () => f.at);
  const root = nodeJob('root'), final = nodeJob('final');
  assert.ok(writeJson(f.file('jobs.json'), [root, final, nodeJob('rejected'), { ...nodeJob('exam'), exam: true }]));
  const jsonl = rows => rows.map(r => JSON.stringify({ t: start, ...r }) + '\n').join('');
  const ledgerRows = jsonl([{ kind: 'job', id: root.id }, { kind: 'job', ...accepted(final.id, undefined, root.id, root.id) }]);
  const records = jsonl([decide(root.id, MIN, HOUR), decide(final.id), decide('rejected', 2 * MIN, HOUR),
    decide('exam', DAY, HOUR), decide('missing', DAY, HOUR), { kind: 'job', id: root.id, look: DAY }]);
  fs.writeFileSync(f.file('ledger.jsonl'), ledgerRows);
  fs.writeFileSync(f.file('usage.jsonl'), records);
  for (let boot = 0; boot < 2; boot++) {
    f.boot();
    const [code, view] = await f.call('products');
    assert.equal(code, 200, view.error);
    const [r] = view.current.rows;
    assert.deepEqual([r.samples, r.timed, r.untimed, r.meanMs, r.waitMs], [1, 1, 1, MIN, HOUR]);
    assert.equal(r.opening.userMs, 3 * MIN);
    assert.equal(f.db()[repo].userMs, 3 * MIN);
  }
  assert.equal(fs.readFileSync(f.file('ledger.jsonl'), 'utf8'), ledgerRows);
  assert.equal(fs.readFileSync(f.file('usage.jsonl'), 'utf8'), records);
});

test('首次回填途中产生的新决定只计一次，上线要等旧用时一同落盘', async t => {
  const f = fixture(t), p = f.open(), j = nodeJob('a'), repo = repoKey(j);
  fs.writeFileSync(f.file('usage.jsonl'), '');
  f.decisions = [decide(j.id, MIN, HOUR)];
  p.restore([j]);
  const next = nodeJob('b', f.at);
  p.recordJobs([next], 2 * MIN);
  f.decisions.push(decide(next.id, 2 * MIN, HOUR, { repo }));
  await p.launch('repo:' + repo, { repos: [repo], launched: true });
  assert.deepEqual([f.db()[repo].userMs, f.db()[repo].launchedAt], [3 * MIN, f.at]);
  p.recordJobs([next], MIN);
  const [r] = (await f.open().report()).current.rows;
  assert.deepEqual([r.opening.userMs, f.db()[repo].userMs], [3 * MIN, 4 * MIN]);
});

test('返工链只计最终合入分支，跨季看单与等候分别求和，零时长有效，没点开和没做决定均不充当零分钟样本', () => {
  const a = 'node:worker/api', b = 'node:worker/web';
  const jobs = rowsOf({ id: 'first', repo: a }, { id: 'middle', parent: 'first' }, { id: 'other', parent: 'first' },
    accepted('last', b, 'middle', 'first'), accepted('zero', a), accepted('third', a), accepted('no-time', b),
    accepted('auto', a), accepted('old', a, '', 'old', start - 1), { ...accepted('exam', a), exam: true });
  const usage = [decide('first', MIN, 9 * MIN, { t: start - 5 * DAY }), decide('middle', 2 * MIN, MIN),
    decide('other', DAY, DAY), decide('last'), decide('last', 3 * MIN, 2 * MIN),
    decide('zero', 0, 0), decide('third', MIN, 3 * MIN), decide('no-time'), decide('old', DAY, DAY), decide('exam', DAY, DAY)];
  const row = { firstJobAt: start, activeDays: ['2026-10-01'], userMs: 0 };
  const db = { [a]: row, [b]: row };
  const ungrouped = products.summarize(db, {}, jobs, usage, [], start + DAY).rows;
  assert.deepEqual(ungrouped.map(r => [r.name, r.samples, r.medianMs, r.waitMs]), [['api', 2, MIN / 2, 1.5 * MIN], ['web', 1, 6 * MIN, 12 * MIN]]);
  const [r] = products.summarize(db, { 合并: ['worker:api', b] }, jobs, usage, [], start + DAY).rows;
  assert.deepEqual([r.name, r.merged, r.samples, r.timed, r.untimed], ['合并', 5, 3, 5, 2]);
  assert.deepEqual([r.medianMs, r.meanMs, r.waitMs], [MIN, 7 * MIN / 3, 3 * MIN]);
  assert.deepEqual(products.changes(rowsOf(accepted('only', a)), [decide('only')], start, start + 1)[0],
    { repo: a, timed: 0, untimed: 1, look: 0, wait: null });
  const [missingWait] = products.summarize(db, {}, rowsOf(accepted('only', a)), [decide('only', MIN)], [], start).rows;
  assert.deepEqual([missingWait.meanMs, missingWait.waitMs], [MIN, null]);
});

test('账本跨北京月归档，重复合入行、同根多次合入和后来撤销以最后有效状态为准', async t => {
  const f = fixture(t), p = f.open();
  f.at = start - HOUR;
  const root = { ...nodeJob('root', f.at), status: 'rejected' };
  f.ledger.job(root);
  const mid = { ...nodeJob('mid', f.at), ledgerParent: root.id, ledgerBase: root.ledgerTotal, status: 'rejected' };
  f.ledger.job(mid);
  f.at = start;
  const a = { ...nodeJob('a'), status: 'applied', ledgerParent: root.id, ledgerBase: root.ledgerTotal };
  f.ledger.job(a);
  f.at += MIN;
  const b = { ...nodeJob('b'), status: 'applied', ledgerParent: mid.id, ledgerBase: mid.ledgerTotal };
  f.ledger.job(b); f.ledger.job(b);
  const reverted = { ...nodeJob('rev'), status: 'applied' };
  f.ledger.job(reverted); f.ledger.job({ ...reverted, reverted: true });
  p.recordJobs([root, mid, a, b]);
  f.decisions = [decide('root', MIN, 0), decide('mid', MIN, 0), decide('a', DAY, DAY), decide('b', MIN, 0), decide('rev', DAY, DAY)];
  const r = (await p.report()).current.rows[0];
  assert.deepEqual([r.merged, r.samples, r.meanMs], [1, 1, 3 * MIN]);
  assert.ok(fs.existsSync(f.file('ledger-2026-09.jsonl')));
});

test('同一天先写合入、再补决定，没点开和看了零毫秒都刷新覆盖率，不把等待计入用时', async t => {
  const f = fixture(t), p = f.open();
  const work = ['unseen', 'zero'].map(id => ({ ...nodeJob(id), status: 'applied' }));
  p.recordJobs(work);
  for (const j of work) f.ledger.job(j);
  async function counts() {
    const [r] = (await p.report()).current.rows;
    return [r.samples, r.timed, r.untimed, r.meanMs, r.waitMs, r.opening.userMs];
  }
  assert.deepEqual(await counts(), [0, 0, 0, null, null, 0]);
  f.decisions.push(decide('unseen'));
  p.recordJobs([work[0]], undefined);
  assert.deepEqual(await counts(), [0, 0, 1, null, null, 0]);
  f.decisions.push(decide('zero', 0, HOUR));
  p.recordJobs([work[1]], 0);
  assert.deepEqual(await counts(), [1, 1, 1, 0, HOUR, 0]);
});

test('两版都只认窗口签名，归组合并首单和活跃日，上线整组同刻写入，可撤销，拒绝篡改和重放', async t => {
  for (const localControl of [false, true]) {
    const f = fixture(t);
    const web = path.join(f.home, 'web'), a = repoKey({ cwd: web }), b = 'node:worker/api';
    assert.ok(writeJson(f.file('jobs.json'), [local(web, start - 1), nodeJob('n', start), nodeJob('n2', start - 1)]));
    const sign = testWindow(f.conf);
    const api = f.boot(localControl);
    const group = { action: 'product-groups', id: 'groups', values: { 商店: [a, 'worker:api'] } };
    const post = body => f.call('window-action', body, 'client');
    for (const who of ['client', 'console', 'mcp', 'feishu', 'phone']) assert.equal((await f.call('products', group, who))[0], 403);
    assert.equal((await f.call('config', { products: group.values }))[0], 200);
    assert.equal(api.cfg().products, undefined);
    const signed = sign(group);
    assert.equal((await post({ ...signed, values: { 商店: [a] } }))[0], 403);
    for (const values of [{ a: [b], b: ['worker:api'] }, { a: ['worker:bad'] }, { '   ': [a] }, { a: [] }])
      assert.equal((await post(sign({ ...group, values })))[0], 400);
    assert.equal((await post(signed))[0], 200);
    assert.equal((await post(signed))[0], 403);
    assert.deepEqual(f.read('config.json').products, { 商店: [a, b] });
    const [, view] = await f.call('products');
    assert.equal(view.current.rows.length, 1);
    const [{ id, name, repos, opening }] = view.current.rows;
    assert.equal(name, '商店');
    assert.deepEqual(opening, { firstJobAt: start - 1, days: 3, activeDays: 2, userMs: 0, launchedAt: null });
    const mark = { action: 'product-launch', id, values: { repos, launched: true } };
    assert.equal((await f.call('products', mark))[0], 403);
    const proof = sign(mark);
    assert.equal((await post({ ...proof, values: { repos, launched: false } }))[0], 403);
    assert.equal((await post(sign({ ...mark, values: { repos: [a], launched: true } })))[0], 400);
    assert.equal((await post(proof))[0], 200);
    assert.deepEqual([f.db()[a].launchedAt, f.db()[b].launchedAt], [f.at, f.at]);
    f.at += DAY;
    f.boot(localControl);
    const [, saved] = await f.call('products');
    assert.equal(saved.current.rows[0].opening.days, 3);
    assert.equal((await post(sign({ ...mark, values: { repos, launched: false } })))[0], 200);
    for (const repo of repos) assert.ok(!Object.hasOwn(f.db()[repo], 'launchedAt'));
  }
});

test('目录末级同名仍是独立产品，上线后继续积累 userMs，开产品用时和活跃日截止到上线，重启和撤销后仍准确', async t => {
  const f = fixture(t), p = f.open();
  const a = local(path.join(f.home, 'shop', 'api')), b = nodeJob('node');
  p.recordJobs([a, b]);
  p.recordJobs([a], MIN);
  p.recordJobs([b], 2 * MIN);
  const { rows } = (await p.report()).current;
  assert.deepEqual(rows.map(r => r.name), ['api', 'api']);
  assert.notEqual(rows[0].id, rows[1].id);
  p.configure({ 产品: [repoKey(a), repoKey(b)] });
  const [group] = (await p.report()).current.rows;
  await p.launch(group.id, { repos: group.repos, launched: true });
  p.recordJobs([{ ...a, createdAt: f.at + MIN }], 10 * MIN);
  p.recordJobs([{ ...b, createdAt: f.at + DAY }], MIN);
  assert.equal(f.db()[repoKey(a)].userMs, 11 * MIN);
  f.at += DAY + HOUR;
  const restarted = f.open();
  const { opening } = (await restarted.report()).current.rows[0];
  assert.deepEqual([opening.userMs, opening.days, opening.activeDays], [3 * MIN, 2, 1]);
  await restarted.launch(group.id, { repos: group.repos, launched: false });
  const current = (await restarted.report()).current.rows[0].opening;
  assert.deepEqual([current.userMs, current.days, current.activeDays], [14 * MIN, 3, 3]);
});

test('节点后来才确定项目时，按创建时刻判断上线当天是否有单，不依赖回填顺序', async t => {
  const f = fixture(t), p = f.open();
  p.recordJobs([nodeJob('first')]);
  f.at += HOUR;
  const [group] = (await p.report()).current.rows;
  await p.launch(group.id, { repos: group.repos, launched: true });
  const before = nodeJob('before', f.at - MIN), after = nodeJob('after', f.at + MIN);
  f.at += HOUR;
  p.recordJobs([after]);
  assert.equal((await p.report()).current.rows[0].opening.activeDays, 1);
  p.recordJobs([before]);
  assert.equal((await f.open().report()).current.rows[0].opening.activeDays, 2);
});

test('反馈按实际合入仓库统计，firstAt 到 fixAt 与 gone.endAt 分开取中位数，未消失、未合入、逆序及跨季度分开处理', () => {
  const other = 'node:worker/front', repo = 'node:worker/api';
  const db = Object.fromEntries([repo, other].map(k => [k, { firstJobAt: start, activeDays: ['2026-10-01'], userMs: 0 }]));
  const ticket = (id, fixAt, endAt, state = 'gone') => ({ cwd: '后来换了项目', signal: { firstAt: start - HOUR,
    watch: { state, fixAt, endAt, liveAt: start, until: start + 9 * HOUR } },
    runs: [{ id, status: 'applied' }, { id: 'follow', status: 'done' }] });
  const list = [ticket('a', start, start + HOUR), ticket('b', start + 2 * HOUR, start + 5 * HOUR),
    ticket('c', start + 6 * HOUR, start + 7 * HOUR, 'still'), ticket('d', start - MIN, start + 10 * HOUR),
    ticket('e', start + DAY, start - HOUR), { ...ticket('missing', start, start), runs: [{ status: 'awaiting' }] },
    // 账本合入不能代替信号缺失的 watch.fixAt，盯守截止也不能代替消失时刻。
    { ...ticket('a', start, start), signal: { firstAt: start - HOUR } },
    ticket('b', undefined, undefined)];
  const jobs = rowsOf(...['a', 'b', 'c', 'd', 'e'].map(id => accepted(id, repo)), accepted('follow', other));
  // 派得早的单可能最后才合入，合入仓库以这轮 watch 关联的单号为准。
  list[0].lastMergeRun = 'a';
  list[0].runs[1].status = 'applied';
  const [r, empty] = products.summarize(db, {}, jobs, [], list, start + 12 * HOUR).rows;
  assert.deepEqual([r.fixSamples, r.fixMs, r.goneSamples, r.goneMs], [3, 3 * HOUR, 3, 6 * HOUR]);
  assert.deepEqual([empty.fixSamples, empty.fixMs, empty.goneSamples, empty.goneMs], [0, null, 0, null]);
});

test('看板在快照同一毫秒收到 gone，读产品页按新版本刷新一次，此后直接复用', async t => {
  const f = fixture(t), p = f.open(), j = nodeJob('fix');
  p.recordJobs([j]);
  const watch = { state: 'watching', fixAt: start + HOUR };
  const ticket = { id: 'T1', version: 2, updatedAt: f.at, runs: [{ ...j, status: 'applied' }], signal: { firstAt: start, watch } };
  f.tickets = [ticket];
  const read = t.mock.method(f.ledger, 'jobRows');
  const row = async () => (await p.report()).current.rows[0];
  assert.equal((await row()).goneMs, null);
  f.tickets = [{ ...ticket, version: 3, signal: { ...ticket.signal, watch: { ...watch, state: 'gone', endAt: f.at } } }];
  assert.equal((await row()).goneMs, DAY);
  assert.equal((await row()).goneMs, DAY);
  assert.equal(read.mock.callCount(), 2);
});

test('账本暂停时仍按合入单归属信号，单子淘汰后用用量的仓库，不凭看板现目录或用量推断合入链', async t => {
  const f = fixture(t), j = nodeJob('fix'), other = { ...j, project: 'front', id: 'else' };
  f.cfg.autoOpt = { ledger: false };
  f.jobs = [j];
  f.tickets = [{ id: 'T1', version: 2, cwd: '已换目录', runs: [{ id: j.id, status: 'applied' }],
    signal: { firstAt: start, watch: { state: 'gone', fixAt: start + HOUR, endAt: f.at } } }];
  f.open().recordJobs([j, other]);
  for (const known of [true, false]) {
    if (!known) {
      f.jobs = [];
      f.decisions = [{ kind: 'job', id: j.id, repo: repoKey(j), status: 'applied' }, decide(j.id, MIN, MIN)];
    }
    const { current, ledger } = await f.open().report();
    assert.equal(ledger, false);
    assert.deepEqual(current.rows.map(r => [r.name, r.fixMs, r.goneMs, r.merged]),
      [['api', HOUR, DAY, 0], ['front', null, null, 0]]);
  }
});

test('看板补报不推迟合入时刻，重启保留 cleanWatch 的 endAt，清单没带时取云端事件 at', async t => {
  const board = require('../board.js');
  for (const explicit of [true, false]) {
    const f = fixture(t), jobs = [], source = 'risk', fingerprint = 'risk:download';
    const items = [{ id: 'original', at: start, source, kind: 'error', severity: 'warn', fingerprint,
      title: '下载失败', summary: '两次失败', metrics: {}, refs: [], needsRaw: false, audience: 'tech', labels: [] }];
    const options = {
      dir: path.join(f.conf, 'board'), now: () => f.at, projectDir: d => d, executors: ['codex'], jobs: () => jobs,
      create(fields, link) {
        const j = { ...fields, ...link, id: 'fix', status: 'queued' };
        jobs.push(j);
        return j;
      },
      defaultPerson: () => '值班人', signalFeed: () => 'https://example.invalid/v1/feed?space=dev',
      signalToken: () => 'fake-signal-key',
      onSignalFixed: async () => explicit ? { state: 'waiting', round: 1, fixAt: f.at + MIN } : null,
      signalFetch: async url => ({ ok: true, json: async () => ({
        v: 1, items: items.slice(Number(url.searchParams.get('after'))), next: String(items.length)
      }) })
    };
    let api = board(options);
    try {
      await api.pullSignals();
      const cwd = path.join(f.home, 'repo');
      for (const change of [{ action: 'update', cwd }, { action: 'assign', assignee: { kind: 'executor', who: 'codex' } },
        { action: 'move', status: 'todo' }]) {
        const tk = api.allTickets()[0];
        const [code, result] = await api.handle('/board/ticket', 'POST', new URLSearchParams(),
          () => ({ id: tk.id, ifVersion: tk.version, ...change }), 'console');
        assert.equal(code, 200, result.error);
      }
      const fixAt = f.at;
      f.at += MIN; // 看板回写晚于合入，云端确认收到又晚一分钟
      await api.onRun(Object.assign(jobs[0], { status: 'applied', endedAt: fixAt, appliedAt: fixAt }));
      await new Promise(resolve => setImmediate(resolve));
      const endAt = fixAt + 2 * HOUR, at = fixAt + 3 * HOUR;
      items.push({ id: 'verdict', at, source, fingerprint, verify: { result: 'gone', round: 1, liveAt: fixAt,
        until: fixAt + HOUR, ...(explicit && { endAt }) } });
      f.at += DAY;
      await api.pullSignals();
      await api.close();
      api = board(options);
      const [ticket] = api.allTickets();
      assert.equal(ticket.lastMergeRun, 'fix');
      assert.equal(ticket.signal.watch.state, 'gone');
      assert.equal(ticket.signal.watch.fixAt, fixAt);
      assert.equal(ticket.signal.watch.endAt, explicit ? endAt : at);
      const repo = repoKey({ cwd });
      const db = { [repo]: { firstJobAt: start, activeDays: ['2026-10-01'], userMs: 0 } };
      const [r] = products.summarize(db, {}, rowsOf(accepted('fix', repo, '', 'fix', fixAt)), [], [ticket], f.at).rows;
      assert.deepEqual([r.fixMs, r.goneMs], [DAY, DAY + (explicit ? 2 : 3) * HOUR]);
    } finally { await api.close(); }
  }
});

test('季度按北京时间切换，快照按日落盘，跨年只读上一季度，保留连续 12 季且不碰其他文件', async t => {
  const f = fixture(t), p = f.open(), repo = 'node:worker/api';
  const jan = Date.parse('2027-01-01T00:00:00+08:00');
  assert.deepEqual(products.quarter(jan), { key: '2027-Q1', start: jan });
  assert.deepEqual(products.quarter(jan - 1), { key: '2026-Q4', start });
  assert.equal(products.quarter(jan, -1).key, '2026-Q4');
  assert.equal(products.quarter(start - 1).key, '2026-Q3');
  f.at = jan - DAY - 1;
  const j = { ...nodeJob('a', f.at), status: 'applied' };
  p.recordJobs([j], MIN);
  f.ledger.job(j);
  f.decisions = [decide('a', MIN, HOUR, { t: f.at })];
  await Promise.all([p.daily(), p.daily()]);
  const root = 'metrics/', q4 = root + '2026-Q4.json';
  assert.equal(f.read(q4).at, f.at);
  f.at = jan - 1;
  await p.daily();
  assert.equal(f.read(q4).at, f.at);
  const bytes = fs.readFileSync(f.file(q4), 'utf8');
  assert.equal(JSON.parse(bytes).rows[0].samples, 1);
  for (const key of ['2024-Q1', '2024-Q2', 'notes', '2022-Q0']) {
    assert.ok(writeJson(f.file(root + key + '.json'), { marker: key }));
  }
  f.at = jan;
  f.decisions = [];
  const next = { ...nodeJob('b', jan), status: 'applied' };
  f.ledger.job(next); p.recordJobs([next]);
  p.configure({ 跨年后: [repo] });
  const view = await p.report();
  assert.equal(view.current.quarter, '2027-Q1');
  assert.equal(view.current.rows[0].name, '跨年后');
  assert.deepEqual([view.current.rows[0].merged, view.current.rows[0].samples], [1, 0]);
  assert.deepEqual(view.previous, JSON.parse(bytes));
  assert.equal(view.previousQuarter, '2026-Q4');
  f.at++;
  await p.daily();
  assert.equal(f.read(root + '2027-Q1.json').at, jan);
  assert.equal(fs.readFileSync(f.file(q4), 'utf8'), bytes);
  assert.equal(f.read(root + '2024-Q1.json'), null);
  for (const key of ['2024-Q2', 'notes', '2022-Q0']) assert.equal(f.read(root + key + '.json').marker, key);
});

test('不打开页面也每天在北京 23:59 生成快照，同日无变化不重算，临近跨季启动立即补算', async t => {
  const f = fixture(t), p = f.open();
  const read = t.mock.method(f.ledger, 'jobRows', async () => ({ jobs: new Map() }));
  let timer;
  t.mock.method(globalThis, 'setTimeout', (fn, delay) => ({ unref() { timer = { fn, delay }; } }));
  async function fire(ms) {
    assert.equal(timer.delay, ms);
    f.at += ms;
    await timer.fn();
  }
  p.recordJobs([nodeJob('a')]);
  p.start();
  await fire(30000);
  const q4 = 'metrics/2026-Q4.json';
  assert.equal(f.read(q4).at, f.at);
  await fire(DAY - MIN - 30000);
  assert.equal(read.mock.callCount(), 1);
  await fire(DAY);
  assert.equal(read.mock.callCount(), 2);
  assert.equal(f.read(q4).rows[0].opening.days, 3);
  f.at = Date.parse('2026-12-31T23:59:55+08:00');
  f.open().start();
  await fire(0);
  const last = f.read(q4);
  assert.equal(last.at, f.at);
  await fire(DAY - 55000);
  assert.equal(f.read('metrics/2027-Q1.json').at, f.at);
  assert.deepEqual(f.read(q4), last);
});

test('季末读取途中跨过北京零点，只做新一季，不覆盖已完成的快照', async t => {
  const f = fixture(t);
  f.at = start - DAY - 1;
  const p = f.open();
  p.recordJobs([nodeJob('a', f.at)]);
  await p.daily();
  const before = f.read('metrics/2026-Q3.json');
  f.at = start - 1;
  const realRows = f.ledger.jobRows;
  f.ledger.jobRows = async () => {
    f.at = start;
    return realRows();
  };
  const view = await p.report();
  assert.equal(view.current.quarter, '2026-Q4');
  assert.deepEqual(view.previous, before);
  assert.deepEqual(f.read('metrics/2026-Q3.json'), before);
});

test('上季快照缺失或格式损坏时仍能看本季，不从账本重算、不覆盖旧文件', async t => {
  const f = fixture(t), p = f.open(), file = f.file('metrics/2026-Q3.json');
  p.recordJobs([nodeJob('a')]);
  const initial = await p.report();
  assert.equal(initial.previous, null);
  assert.ok(!fs.existsSync(file));
  for (const bad of ['{', JSON.stringify(initial.current), JSON.stringify({ quarter: '2026-Q3', at: start - 1, rows: {} }),
    JSON.stringify({ quarter: '2026-Q3', at: start - 1, rows: [{ id: 'repo:node:worker/api' }] })]) {
    fs.writeFileSync(file, bad);
    const data = await p.report();
    assert.deepEqual(data.current, initial.current);
    assert.equal(data.previous, null);
    assert.equal(data.previousDamaged, true);
    assert.equal(fs.readFileSync(file, 'utf8'), bad);
  }
});

test('文件操作不能替换产品库、配置和快照，坏产品库不被启动回填或写操作覆盖', async t => {
  const f = fixture(t);
  for (const file of ['config.json', 'products.json', 'products.json.1.2.tmp', 'metrics', 'metrics/2026-Q4.json']) {
    const dest = f.file(file);
    assert.throws(() => checkKeyWrite(f.conf, path.dirname(dest), path.basename(dest)), { status: 403 });
    const relative = path.relative(f.conf, dest);
    assert.throws(() => checkKeyWrite(f.conf, f.conf, process.platform === 'win32' ? relative.toUpperCase() : relative), { status: 403 });
  }
  assert.doesNotThrow(() => checkKeyWrite(f.conf, f.home, 'products.json'));
  const file = f.file('products.json');
  for (const bad of ['{"未写完":', JSON.stringify({ 'node:worker/api': { firstJobAt: start, activeDays: [1], userMs: 0 } })]) {
    fs.writeFileSync(file, bad);
    const p = f.open();
    p.recordJobs([nodeJob('n')], HOUR);
    assert.throws(() => p.configure({}), /产品库/);
    await assert.rejects(p.report(), /产品库/);
    assert.equal(fs.readFileSync(file, 'utf8'), bad);
  }
});

test('快照目录是链接时不能往目标目录写入或清理同名文件', async t => {
  const f = fixture(t), p = f.open(), dir = f.file('metrics');
  fs.mkdirSync(dir);
  assert.ok(writeJson(path.join(dir, '2020-Q1.json'), { keep: true }));
  // 不要求 Windows 测试进程拥有创建符号链接的权限。
  const stat = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', (file, ...args) => file === dir ? { isDirectory: () => false } : stat(file, ...args));
  await assert.rejects(p.daily(), /快照目录/);
  assert.deepEqual(fs.readdirSync(dir), ['2020-Q1.json']);
});

test('周一推送末尾用上周合入链平均看单分钟，长消息仍留完整末行，没有计时样本时省略', async t => {
  for (const measured of [true, false]) {
    const f = fixture(t);
    const cur = usage._t.weekStart(Date.now());
    f.at = cur + 10 * HOUR;
    const api = f.boot();
    const j = { ...nodeJob('root', cur - 8 * DAY), status: 'rejected' };
    api.ledger.job(j);
    api.ledger.job({ ...nodeJob('a', cur - DAY), status: 'applied', ledgerParent: j.id, ledgerBase: j.ledgerTotal, appliedAt: cur - MIN });
    api.ledger.job({ ...nodeJob('b', cur - DAY), status: 'applied', appliedAt: cur - DAY });
    api.ledger.job({ ...nodeJob('new', cur), status: 'applied', appliedAt: cur });
    const add = r => api.usage.record({ repo: 'node:worker/api', executor: 'codex', ...r });
    await add({ kind: 'job', id: 'a', status: 'applied', t: cur - DAY, secs: 30 });
    await add(decide('a', undefined, undefined, { t: cur - MIN }));
    await add(decide('new', DAY, HOUR, { t: cur }));
    if (measured) {
      await add(decide('root', MIN, HOUR, { t: cur - 8 * DAY }));
      await add(decide('a', 2 * MIN, HOUR, { t: cur - MIN }));
      await add(decide('b', 4 * MIN, DAY, { t: cur - DAY }));
      for (let i = 0; i < 22; i++) await add({ kind: 'job', t: cur - DAY, executor: '不同执行者名称' + i, secs: 20, status: 'done' });
    }
    await api.usage.weekly(cur + 8 * HOUR);
    assert.ok(!fs.existsSync(path.join(f.conf, 'events.jsonl')));
    await api.usage.weekly(f.at);
    await api.usage.weekly(f.at);
    const lines = fs.readFileSync(path.join(f.conf, 'events.jsonl'), 'utf8').trim().split('\n');
    assert.equal(lines.length, 1);
    const { msg } = JSON.parse(lines[0]);
    assert.ok(msg.length <= 500);
    if (measured) assert.match(msg, /….*\n上周每合入一个改动你平均花 3\.5 分钟（2 个改动）$/s);
    else assert.doesNotMatch(msg, /每合入一个改动/);
  }
});
