'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const board = require('../board.js');
const flow = require('../flow.js');
const { testWindow } = require('./fixtures/window.js');

const NOW = Date.UTC(2026, 10, 29, 8), q = new URLSearchParams();
function setup(t, overrides = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'board-')), cwd = path.join(home, 'repo');
  fs.mkdirSync(cwd);
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, '.config', 'vpsc', 'board'), jobs = [];
  const options = { dir, projectDir: d => { assert.equal(d, cwd); return d; }, executors: ['opencode'],
    now: () => NOW, jobs: () => jobs, create: async (fields, link) => {
      const j = { ...fields, ...link, id: 'j' + (jobs.length + 1), createdAt: NOW, status: 'queued' };
      jobs.push(j); return j;
    }, ...overrides };
  const api = board(options);
  const post = (p, b, actor = 'console') => api.handle('/board/' + p, 'POST', q, () => b, actor);
  const make = b => post('tickets', { title: '标题', description: '描述', acceptance: '验收项', cwd, ifVersion: 0, ...b });
  const get = async (id, a = api) => (await a.handle('/board/ticket', 'GET', new URLSearchParams({ id }), null, 'console'))[1];
  const act = (ticket, action, fields) => post('ticket', { id: ticket.id, ifVersion: ticket.version, action, ...fields });
  const start = async () => {
    const [, ticket] = await make({ assignee: { kind: 'executor', who: 'opencode' } });
    return (await act(ticket, 'move', { status: 'todo' }))[1];
  };
  return { home, dir, cwd, jobs, api, options, get, post, make, act, start };
}
test('并发建单和乐观锁，查询与评论字段', async t => {
  const { make, act, get, api } = setup(t);
  const results = await Promise.all(Array.from({ length: 12 }, () => make({ labels: ['分类'] })));
  assert.deepEqual(results.map(r => r[1].id), Array.from({ length: 12 }, (_, i) => 'BD-' + (i + 1)));
  const ticket = results[0][1];
  const comments = await Promise.all([1, 2].map(() => act(ticket, 'comment', { text: '/note 备忘', mentions: ['同事'] })));
  assert.deepEqual(comments.map(r => r[0]).sort(), [200, 409]);
  const updated = await get(ticket.id);
  assert.equal(updated.comments.at(-1).note, true);
  assert.deepEqual(updated.comments.at(-1).mentions, ['同事']);
  assert.equal((await act(updated, 'comment', { text: '多'.repeat(20001) }))[0], 400);
  assert.equal((await make({ ifVersion: 1 }))[0], 409);
  const list = async fields => (await api.handle('/board/tickets', 'GET', new URLSearchParams(fields), null, 'mcp'))[1].list;
  assert.equal((await list({ q: '标题', status: 'triage', label: '分类' })).length, 12);
  assert.equal((await list({ label: '别的' })).length, 0);
});

test('人工状态机的每种起点和终点', () => {
  const allowed = { triage: ['todo', 'blocked', 'cancelled'], todo: ['doing', 'blocked', 'cancelled'],
    doing: ['review', 'blocked', 'cancelled'], review: ['todo', 'done', 'blocked', 'cancelled'],
    blocked: ['todo', 'cancelled'], done: [], cancelled: [] };
  for (const [from, next] of Object.entries(allowed)) for (const to of Object.keys(allowed)) {
    if (next.includes(to)) assert.doesNotThrow(() => board.transition(from, to));
    else assert.throws(() => board.transition(from, to));
  }
});

test('指派带目录、档位和最近十条评论，历史独立于 jobs', async t => {
  const { make, get, act, jobs, options, api, cwd, dir } = setup(t);
  let [, ticket] = await make({ level: 'mid', model: 'test-model' });
  for (let i = 0; i < 12; i++) [, ticket] = await act(ticket, 'comment', { text: '评论(' + i + ')' });
  [, ticket] = await act(ticket, 'comment', { text: '/note 只记录' });
  [, ticket] = await act(ticket, 'move', { status: 'todo' });
  [, ticket] = await act(ticket, 'assign', { assignee: { kind: 'executor', who: 'opencode' } });
  assert.equal(ticket.status, 'doing');
  const [j] = jobs;
  assert.deepEqual([j.ticket, j.attempt, j.cwd, j.level, j.model], [ticket.id, 1, cwd, 'mid', 'test-model']);
  for (const s of ['标题', '描述', '验收项', '评论(2)', '评论(11)']) assert.ok(j.prompt.includes(s));
  for (const s of ['评论(1)', '/note']) assert.ok(!j.prompt.includes(s));
  Object.assign(j, { status: 'awaiting', files: [{}, {}], gateway: { tokens: 20, amount: 0.4 }, endedAt: NOW + 100 });
  await api.onRun(j);
  ticket = await get(ticket.id);
  assert.equal(ticket.status, 'review');
  assert.deepEqual(ticket.cost, { tokens: 20, amount: 0.4, cny: 0.4 }, 'D24：网关单的金额是人民币，另记在 cny');
  assert.equal(ticket.runs[0].files, 2);
  await api.onRun(j);
  assert.equal((await get(ticket.id)).version, ticket.version);
  j.status = 'applied'; j.risk = [];
  await api.onRun(j);
  await api.close();
  jobs.length = 0;
  ticket = await get(ticket.id, board(options));
  assert.equal(ticket.status, 'done');
  assert.equal(ticket.runs.length, 1);
  assert.equal(ticket.cost.amount, 0.4);
  assert.equal(ticket.cost.cny, 0.4, '重放事件后人民币部分还在');
  assert.ok(fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8').includes('"status":"awaiting"'));
});

test('各类终态、临时失败重试两次、旧回调不能重派', async t => {
  const { start, jobs, api, get } = setup(t);
  for (const [status, extra, expected] of [
    ['applied', { risk: ['需审批'] }, 'review'], ['done', {}, 'review'], ['conflict', {}, 'review'],
    ['failed', { error: 'out of credits' }, 'blocked'], ['failed', { error: 'authentication failed' }, 'blocked'],
    ['failed', { triage: 'env', error: 'timeout' }, 'blocked'], ['failed', { error: '能力不足' }, 'blocked'],
    ['failed', { error: 'model not supported' }, 'blocked'], ['applied', { boardManual: true }, 'review'],
    ['cancelled', {}, 'todo'], ['rejected', {}, 'todo'],
  ]) {
    const ticket = await start();
    const j = Object.assign(jobs.at(-1), { status, endedAt: NOW }, extra);
    const count = jobs.length;
    await api.onRun(j);
    assert.equal((await get(ticket.id)).status, expected);
    assert.equal(jobs.length, count);
  }
  const ticket = await start();
  for (let attempt = 1; attempt <= 3; attempt++) {
    const j = jobs.at(-1);
    assert.equal(j.attempt, attempt);
    Object.assign(j, { status: 'failed', error: 'HTTP 503', endedAt: NOW });
    await api.onRun(j);
    await api.onRun(j);
  }
  const result = await get(ticket.id);
  assert.equal(result.status, 'blocked');
  assert.equal(result.runs.length, 3);
  assert.equal(result.retries, 2);
});

test('实际 flow 路由沿用调用方限制，完成操作绑定窗口签名、单号和版本', { skip: process.platform === 'win32' && '要 Linux 路径和 bwrap，只在 VPS 上跑' }, async t => {
  t.mock.method(Date, 'now', () => NOW);
  const { home, cwd, dir } = setup(t), conf = path.dirname(dir);
  const f = flow({ HOME: home, CONF_DIR: conf }, { noTimers: true, offlineExecutors: true });
  const post = (p, fields, source) => f.handle('/board/' + p, 'POST', q, () => fields, source);
  assert.equal((await f.handle('/board/tickets', 'GET', q, null, 'mcp'))[0], 200);
  assert.equal(fs.existsSync(dir), false);
  for (const source of [undefined, 'feishu', 'unknown'])
    assert.equal((await post('tickets', { title: 'a', cwd, ifVersion: 0 }, source))[0], 403);
  assert.equal((await post('members', {}, 'mcp'))[0], 403);
  assert.equal((await post('tickets', { cwd: home, title: 'a', ifVersion: 0 }, 'console'))[0], 400);
  let [, ticket] = await post('tickets', { cwd, title: 'a', ifVersion: 0 }, 'mcp');
  assert.equal(ticket.source, 'master');
  const args = status => ({ id: ticket.id, action: 'move', status, ifVersion: ticket.version });
  for (const state of ['todo', 'doing', 'review']) [, ticket] = await post('ticket', args(state), 'mcp');
  const forged = { ...args('done'), actor: 'you', by: 'person', source: 'page' };
  for (const source of ['console', 'client', 'mcp']) assert.equal((await post('ticket', forged, source))[0], 403);
  assert.equal((await post('ticket', { ...forged, action: 'update' }, 'mcp'))[0], 400);
  assert.equal((await post('tickets', { ...forged, ifVersion: 0, title: 'a', cwd }, 'mcp'))[0], 400);
  const sign = testWindow(conf);
  const signed = sign(args('done'), NOW);
  assert.equal((await post('ticket', signed, 'mcp'))[0], 403);
  const altered = sign({ ...args('done'), ifVersion: ticket.version - 1 }, NOW);
  assert.equal((await post('ticket', { ...altered, ifVersion: ticket.version }, 'client'))[0], 403);
  assert.equal((await post('ticket', signed, 'client'))[1].status, 'done');
  assert.equal((await post('ticket', signed, 'client'))[0], 409);
});

test('孤儿恢复后回写；落盘失败记进展、保留待补的 job，之后补写和裁剪都不丢历史', async t => {
  t.mock.method(Date, 'now', () => NOW);
  const { home, dir, start, jobs, api } = setup(t), conf = path.dirname(dir), data = path.join(conf, 'flow');
  const ticket = await start(), j = jobs[0];
  await api.close();
  fs.mkdirSync(data);
  Object.assign(j, { status: 'running', pid: 1, pidStart: 'impossible', startedAt: NOW - 20, log: '', files: [] });
  fs.writeFileSync(path.join(data, 'jobs.json'), JSON.stringify([j]));
  const f = flow({ HOME: home, CONF_DIR: conf }, { noTimers: true, offlineExecutors: true });
  const job = f._t.jobs()[0], file = path.join(dir, 'events.jsonl');
  fs.renameSync(file, file + '.saved');
  fs.mkdirSync(file);
  await f._t.recoverInterrupted();
  assert.equal(job.status, 'failed');
  assert.match(job.log, /看板回写/);
  assert.equal(job.pid, 0);
  const others = Array.from({ length: 90 }, (_, n) => ({ id: String(n), status: 'done' }));
  job.ack = true;
  assert.ok(f._t.keepList([job, ...others]).includes(job));
  fs.rmdirSync(file);
  fs.renameSync(file + '.saved', file);
  await f._t.recoverInterrupted();
  assert.equal(job.boardPending, undefined);
  const read = () => f.handle('/board/ticket', 'GET', new URLSearchParams({ id: ticket.id }), null, 'mcp');
  const recovered = (await read())[1];
  assert.equal(recovered.runs[0].status, 'failed');
  assert.equal(recovered.runs[0].endedAt, NOW);
  assert.ok(recovered.comments.some(c => c.text.includes('自动重试')));
  assert.ok(!f._t.keepList([job, ...others]).includes(job));
  await f._t.recoverInterrupted();
  assert.equal((await read())[1].version, recovered.version);
});

test('队员汇总用最近 30 天账本，按执行者和模型区分，重复记账的单只算一次', async t => {
  t.mock.method(Date, 'now', () => NOW);
  const { home, dir } = setup(t), conf = path.dirname(dir);
  const f = flow({ HOME: home, CONF_DIR: conf }, { noTimers: true, offlineExecutors: true });
  const row = (id, model, status, cost, age = 0) => f.ledger.job({ id, model, status, mode: 'write',
    executor: 'opencode', endedAt: NOW - age * 864e5, files: [], ledgerCost: cost }, '');
  row('past', 'a', 'applied', 100, 31);
  row('one', 'a', 'awaiting', 1); row('one', 'a', 'applied', 2);
  row('two', 'a', 'failed', 0, 30); row('three', 'b', 'awaiting', 0);
  const [rc, result] = await f.handle('/board/members', 'GET', q, null, 'mcp');
  assert.equal(rc, 200);
  assert.deepEqual(result.list, [
    { executor: 'opencode', model: 'a', count: 2, passRate: 0.5, avgCost: 1 },
    { executor: 'opencode', model: 'b', count: 1, passRate: null, avgCost: 0 },
  ]);
  assert.equal(fs.existsSync(dir), false);
});

function flowFixture(t, spawn, getAi) {
  t.mock.method(Date, 'now', () => NOW);
  const { home, dir, cwd } = setup(t), conf = path.dirname(dir);
  // 默认占住两个运行槽；需要跑完整生命周期时，进程与账号都由测试替身提供。
  const file = require.resolve('../flow.js'), localRequire = require('node:module').createRequire(file);
  const child = { spawn: spawn || (() => { throw Error('测试中不能启动执行者'); }), execFile(cmd, args, opts, cb) {
    assert.equal(cmd, '/usr/bin/bwrap'); assert.equal(args.at(-1), '/bin/true'); cb(null, '');
  } };
  const mod = { exports: {} };
  require('node:vm').compileFunction(fs.readFileSync(file, 'utf8'), ['require', 'module', '__dirname', '__filename'])(
    id => id === 'child_process' ? child : localRequire(id), mod, path.dirname(file), file);
  fs.mkdirSync(path.join(home, '.local/bin'), { recursive: true });
  fs.writeFileSync(path.join(home, '.local/bin/codex'), '');
  const f = mod.exports({ HOME: home, CONF_DIR: conf, getAi }, { noTimers: true, offlineExecutors: true });
  if (!spawn) f._t.jobs().push(...['slot1', 'slot2'].map(id => ({ id, status: 'running' })));
  const post = (p, b, source = 'mcp') => f.handle(p, 'POST', q, () => b, source);
  return { f, post, conf, cwd };
}
test('真实 create 路径先存 ticket 和 attempt，普通派单请求不能冒领，排队取消直接回写', { skip: process.platform === 'win32' && '要 Linux 路径和 bwrap，只在 VPS 上跑' }, async t => {
  const { f, post, conf, cwd } = flowFixture(t);
  let [, ticket] = await post('/board/tickets', { title: '核对目录', acceptance: '列出文件数', cwd, ifVersion: 0,
    assignee: { kind: 'executor', who: 'codex' }, model: 'test-model', level: 'mid' });
  [, ticket] = await post('/board/ticket', { action: 'move', status: 'todo', id: ticket.id, ifVersion: ticket.version });
  assert.equal(ticket.status, 'doing');
  const saved = JSON.parse(fs.readFileSync(path.join(conf, 'flow/jobs.json'))).find(j => j.ticket === ticket.id);
  assert.equal(saved.attempt, 1);
  assert.equal(saved.cwd, cwd);
  assert.equal(saved.model, 'test-model');
  assert.match(saved.prompt, /列出文件数/);
  assert.equal(saved.status, 'queued');
  const [rc, other] = await post('/flow/jobs', { cwd, prompt: '独立运行', ticket: ticket.id, attempt: 9, executor: 'codex', model: 'test-model' });
  assert.equal(rc, 200); assert.equal(other.ticket, undefined);
  assert.equal((await post('/flow/action', { action: 'cancel', id: saved.id }))[0], 200);
  const [, result] = await f.handle('/board/ticket', 'GET', new URLSearchParams({ id: ticket.id }), null, 'client');
  assert.equal(result.status, 'todo');
  assert.equal(result.runs[0].status, 'cancelled');
  assert.equal(result.runs.length, 1);
});

test('开运行后落盘出错，重启认回原 attempt；人工取消后迟到的成功只更新历史', async t => {
  const { api, make, get, act, options, jobs } = setup(t);
  const [, ticket] = await make({ assignee: { kind: 'executor', who: 'opencode' } });
  const original = fs.appendFileSync;
  const mock = t.mock.method(fs, 'appendFileSync', (...args) => {
    if (JSON.parse(args[1]).run) throw Object.assign(Error('写入失败'), { code: 'ENOSPC' });
    return original(...args);
  });
  const [rc] = await act(ticket, 'move', { status: 'todo' });
  assert.equal(rc, 500); assert.equal(jobs.length, 1);
  mock.mock.restore();
  await api.close();
  const restarted = board(options);
  await restarted.maintain();
  const recovered = await get(ticket.id, restarted);
  assert.equal(recovered.runs[0].id, jobs[0].id);
  assert.equal(jobs.length, 1);
  const [code] = await restarted.handle('/board/ticket', 'POST', q, () => ({
    id: ticket.id, action: 'cancel', ifVersion: recovered.version }), 'client');
  assert.equal(code, 200);
  await restarted.onRun(Object.assign(jobs[0], { status: 'applied', endedAt: NOW }));
  const cancelled = await get(ticket.id, restarted);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.runs[0].status, 'applied');
});

test('快照心跳只在有单的北京时间四点后产生；失败报警，恢复后同日补拍', async t => {
  let at = Date.UTC(2026, 10, 28, 19, 59);
  const { options, dir, cwd } = setup(t), beats = [];
  const api = board({ ...options, now: () => at, beat: (ok, text) => beats.push(ok) });
  await api.maintain();
  assert.equal(fs.existsSync(dir), false);
  await api.handle('/board/tickets', 'POST', q, () => ({ cwd, title: '快照', ifVersion: 0 }), 'console');
  await api.maintain();
  assert.deepEqual(beats, []);
  at += 60000;
  const snap = path.join(dir, 'snapshot.json');
  fs.mkdirSync(snap);
  await api.maintain();
  fs.rmdirSync(snap);
  await api.maintain();
  await api.maintain();
  assert.deepEqual(beats, [false, true]);
  const { judge } = require('../flow-beat.js');
  const alerts = age => judge({ 'board-snapshot': { at: at - age, ok: true } }, { now: at, hasBoard: true }).some(r => r.id === 'board-snapshot');
  assert.equal(alerts(24 * 3600e3), false);
  assert.equal(alerts(26 * 3600e3), true);
});

test('连接凭据和执行者鉴权错误的原文不进入事件、评论或回复', async t => {
  const { options, dir, cwd, jobs } = setup(t);
  const privateValue = require('node:crypto').randomBytes(32).toString('hex');
  const api = board({ ...options, containsSecret: s => s.includes(privateValue) });
  const post = (route, b) => api.handle('/board/' + route, 'POST', q, () => b, 'mcp');
  let [code, ticket] = await post('tickets', { title: privateValue, ifVersion: 0, cwd });
  assert.equal(code, 400);
  assert.ok(!JSON.stringify(ticket).includes(privateValue));
  assert.equal(fs.existsSync(dir), false);
  [, ticket] = await post('tickets', { title: '测试', ifVersion: 0, cwd, assignee: { kind: 'executor', who: 'opencode' } });
  await post('ticket', { action: 'move', id: ticket.id, ifVersion: ticket.version, status: 'todo' });
  await api.onRun(Object.assign(jobs[0], { status: 'failed', error: privateValue }));
  assert.ok(!fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8').includes(privateValue));
});

test('列表给出最新运行、风险及最新变化，待处理按单合并且保留原任务行', { skip: process.platform === 'win32' && '临时目录是短路径，projectDir 判不在主目录，只在 VPS 上跑' }, async t => {
  const { home, cwd, dir } = setup(t);
  const f = flow({ HOME: home, CONF_DIR: path.dirname(dir) }, { noTimers: true, offlineExecutors: true });
  const needs = async () => (await f.handle('/flow/summary', 'GET', q, null, 'console'))[1].needs;
  const post = async (route, b) => {
    const [code, ticket] = await f.handle('/board/' + route, 'POST', q, () => b, 'console');
    assert.equal(code, 200, JSON.stringify(ticket)); return ticket;
  };
  f._t.jobs().push({ id: 'j-old', title: '原任务', status: 'failed', endedAt: Date.now() });
  const before = await needs();
  assert.ok(before.some(n => n.id === 'j-old' && n.kind === 'failed'));
  const tickets = [];
  for (const [name, states, person] of [['审查', ['todo', 'doing', 'review'], true], ['阻塞', ['blocked'], false], ['人工', [], true]]) {
    let ticket = await post('tickets', { title: name, cwd, ifVersion: 0, assignee: person ? { kind: 'person', who: '同事' } : { kind: 'none' } });
    for (const status of states) ticket = await post('ticket', { action: 'move', status, id: ticket.id, ifVersion: ticket.version });
    await post('ticket', { action: 'comment', text: '最新变化', id: ticket.id, ifVersion: ticket.version });
    tickets.push(ticket.id);
  }
  const after = await needs();
  assert.deepEqual(after.filter(n => n.kind !== 'board'), before);
  const rows = after.filter(n => n.kind === 'board');
  assert.deepEqual(rows.map(n => n.id).sort(), tickets);
  assert.ok(rows.every(n => n.why.includes('最新变化')));
  // 指派给人的单结束后不再挂在「需要你处理」
  let done = (await f.handle('/board/ticket', 'GET', new URLSearchParams('id=' + tickets[2]), null, 'console'))[1];
  await post('ticket', { action: 'cancel', id: done.id, ifVersion: done.version });
  assert.ok(!(await needs()).some(n => n.id === done.id));
  const { start, jobs, api, get } = setup(t);
  const started = await start();
  await api.onRun(Object.assign(jobs[0], { status: 'awaiting', gateway: { amount: 0.3 }, risk: ['改动需复核'] }));
  const detail = await get(started.id), list = (await api.handle('/board/tickets', 'GET', q, null, 'mcp'))[1].list;
  assert.equal(list[0].lastRun.amount, 0.3);
  assert.equal(list[0].lastRun.hasRisk, true);
  assert.equal(list[0].lastRun.status, 'awaiting');
  assert.ok(!list[0].comments && !list[0].runs);
  assert.equal(detail.comments.at(-1).status, 'review');
});

test('第 1 批已收尾的运行重放不重复附进展，旧日志可补状态变化和排队时间', async t => {
  const { api, start, jobs, options, get, dir } = setup(t);
  const ticket = await start(), job = Object.assign(jobs[0], { status: 'done', endedAt: NOW });
  await api.onRun(job);
  const version = (await get(ticket.id)).version;
  await api.close();
  const file = path.join(dir, 'events.jsonl');
  const events = fs.readFileSync(file, 'utf8').trimEnd().split('\n').map(line => {
    const e = JSON.parse(line);
    delete e.attention;
    if (e.run) delete e.run.hasRisk;
    return JSON.stringify(e);
  });
  fs.writeFileSync(file, events.join('\n') + '\n');
  const restarted = board(options);
  await restarted.onRun(job);
  const saved = await get(ticket.id, restarted);
  assert.equal(saved.version, version);
  assert.equal(saved.comments.at(-1).status, 'review');
  assert.equal(saved.runs[0].queuedAt, NOW);
  assert.deepEqual(fs.readFileSync(file, 'utf8').trimEnd().split('\n'), events);
});

test('默认 after 的五条评论跨重启合并，返工带补丁、结果和全部已读回执', async t => {
  const { api, jobs, start, options, get, act } = setup(t);
  let ticket = await start();
  for (let i = 0; i < 5; i++) [, ticket] = await act(ticket, 'comment', { text: '补充' + i });
  [, ticket] = await act(ticket, 'comment', { text: '/note 备忘', trigger: 'restart' });
  assert.equal(jobs.length, 1);
  assert.equal(ticket.comments.filter(c => c.queued).length, 5);
  await api.close();
  const next = board(options), j = Object.assign(jobs[0], { status: 'awaiting', files: [{ path: 'a.js' }],
    answer: '最旧一行\n' + 'x'.repeat(5000) + '\n结论', endedAt: NOW });
  await next.reconcile(job => next.onRun(job), true);
  await next.onRun(j);
  assert.equal(jobs.length, 2);
  assert.equal(jobs[1].parent, j.id);
  assert.equal(jobs[1].carry, j.id);
  assert.match(jobs[1].prompt, /^上次以来/);
  assert.ok(jobs[1].prompt.indexOf('标题') <= 4002);
  assert.doesNotMatch(jobs[1].prompt, /最旧一行|备忘/);
  assert.match(jobs[1].prompt, /结论/);
  ticket = await get(ticket.id, next);
  for (let i = 0; i < 5; i++) {
    assert.ok(jobs[1].prompt.includes('补充' + i));
    assert.equal(ticket.comments.find(c => c.text === '补充' + i).readBy, jobs[1].id);
  }
});

test('活动运行 join、降级说明、none 和并发 restart', async t => {
  let stops = 0, accepts = false;
  const { start, jobs, act, get, api } = setup(t, {
    continueRun: () => accepts, cancelRun: j => { stops++; j.status = 'cancelled'; return true; },
  });
  let ticket = await start();
  [, ticket] = await act(ticket, 'comment', { text: '仅记', trigger: 'none' });
  [, ticket] = await act(ticket, 'comment', { text: '稍后', trigger: 'join' });
  assert.match(ticket.comments.at(-1).text, /执行者不支持中途加入，已改为结束后处理/);
  accepts = true;
  [, ticket] = await act(ticket, 'comment', { text: '插话', trigger: 'join' });
  assert.equal(ticket.comments.at(-1).readBy, jobs[0].id);
  const restart = () => act(ticket, 'comment', { text: '重来', trigger: 'restart' });
  assert.deepEqual((await Promise.all([restart(), restart()])).map(([rc]) => rc).sort(), [200, 409]);
  assert.equal(stops, 1);
  assert.equal(jobs.length, 2);
  await api.onRun(jobs[0]);
  ticket = await get(ticket.id);
  assert.equal(ticket.status, 'doing');
  assert.match(jobs[1].prompt, /重来/);
  assert.equal(ticket.comments.find(c => c.text === '重来').readBy, jobs[1].id);
});

test('无运行的四个选项、仅可信来源触发、终态早于取消的回调', async t => {
  for (const trigger of ['none', 'join', 'after', 'restart']) {
    const { start, jobs, api, act, get, post } = setup(t);
    let ticket = await start();
    Object.assign(jobs[0], { status: 'done', answer: '最后回答', files: [] });
    if (trigger !== 'restart') await api.onRun(jobs[0]);
    ticket = await get(ticket.id);
    [, ticket] = await post('ticket', { id: ticket.id, ifVersion: ticket.version, action: 'comment', text: '进展' }, 'client');
    assert.equal(jobs.length, 1);
    [, ticket] = await act(ticket, 'comment', { text: '工作', trigger });
    await api.onRun(jobs[0]);
    assert.equal(jobs.length, trigger === 'none' ? 1 : 2);
    if (trigger !== 'none') {
      assert.equal((await get(ticket.id)).status, 'doing');
      assert.match(jobs[1].prompt, /done[\s\S]*最后回答/);
    }
  }
});

test('@ 两个执行者独立只读回答，验证未知和过多的提及，主控单不开运行', async t => {
  const { start, jobs, api, get, act } = setup(t, { executors: ['opencode', 'codex', 'cursor'] });
  let ticket = await start();
  assert.equal((await act(ticket, 'comment', { text: '@opencode @codex @cursor 看这里' }))[0], 400);
  // 不认识的 @ 词（人名、CSS、包名）照常记录，不报错、不开运行
  const before = jobs.length;
  for (const text of ['@missing 怎么看', '@张三 看下 @media 和 @types/node']) {
    let code; [code, ticket] = await act(ticket, 'comment', { text, trigger: 'none' });
    assert.equal(code, 200);
  }
  assert.equal(jobs.length, before);
  [, ticket] = await act(ticket, 'comment', { text: '@opencode @codex 怎么看' });
  assert.equal(jobs.length, 3);
  for (const j of jobs.slice(1)) {
    assert.equal(j.mode, 'read');
    assert.match(j.prompt, /^只读提问：只回答最后这条评论，不要改文件/);
    assert.match(j.prompt, /评论：@opencode @codex 怎么看$/);
    Object.assign(j, { status: 'done', answer: '答复 ' + j.executor });
    await api.onRun(j); await api.onRun(j);
  }
  ticket = await get(ticket.id);
  assert.equal(ticket.comments.filter(c => c.text.startsWith('答复')).length, 2);
  assert.equal(ticket.assignee.who, 'opencode'); assert.equal(ticket.status, 'doing');
  [, ticket] = await act(ticket, 'assign', { assignee: { kind: 'master', who: '主控' } });
  await act(ticket, 'comment', { text: '@codex 继续' });
  assert.equal(jobs.length, 3);
});

test('子单全部结束只汇总一次，父单保留各子单状态', async t => {
  const { make, act, get } = setup(t);
  const [, parent] = await make({ assignee: { kind: 'master', who: '主控' } });
  const children = await Promise.all([1, 2].map(() => make({ parent: parent.id })));
  await act(children[0][1], 'cancel', {});
  assert.equal((await get(parent.id)).status, 'triage');
  await act(children[1][1], 'cancel', {});
  const result = await get(parent.id);
  assert.equal(result.status, 'review');
  assert.equal(result.children.length, 2);
  assert.match(result.comments.at(-1).text, /BD-2.*cancelled[\s\S]*BD-3.*cancelled/);
});

test('真实 continue 将意见送给同一 job，取消回写后接着运行，对外参数不能冒充看板插话', { skip: process.platform === 'win32' }, async t => {
  const { f, post, cwd } = flowFixture(t);
  let [, ticket] = await post('/board/tickets', { title: '继续当前工作', cwd, ifVersion: 0,
    assignee: { kind: 'executor', who: 'codex' } });
  const act = async (action, fields) => {
    const [rc, value] = await post('/board/ticket', { id: ticket.id, ifVersion: ticket.version, action, ...fields }, 'console');
    assert.equal(rc, 200); ticket = value;
  };
  await act('move', { status: 'todo' });
  const first = f._t.jobs().at(-1);
  await act('comment', { trigger: 'join', text: '排队时加入' });
  assert.match(first.prompt, /排队时加入/);
  assert.equal(ticket.comments.at(-1).readBy, first.id);
  assert.notEqual((await post('/flow/runs', { action: 'continue', id: first.id, text: '冒充插话', job: first.id }))[0], 200);
  assert.doesNotMatch(first.prompt, /冒充插话/);
  Object.assign(first, { status: 'running', joinOpen: true, sid: 'same-session' });
  await act('comment', { trigger: 'join', text: '正在运行时加入' });
  assert.deepEqual(first.joinInbox.map(c => c.text), ['正在运行时加入']);
  assert.equal(ticket.comments.at(-1).readBy, first.id);
  first.status = 'queued';
  await act('comment', { trigger: 'restart', text: '重新核对' });
  assert.equal(ticket.runs.length, 2);
  const second = f._t.jobs().at(-1);
  assert.equal(first.status, 'cancelled'); assert.equal(second.parent, first.id);
  assert.equal(second.ledgerStep, 'rework');
  assert.equal(ticket.comments.find(c => c.text === '正在运行时加入').readBy, second.id);
  assert.equal(ticket.status, 'doing');
});

test('运行中的插话交给同一会话，续做在真实选完账号后决定是否 resume', { skip: process.platform !== 'linux', timeout: 10000 }, async t => {
  const { EventEmitter, once } = require('node:events'), { PassThrough } = require('node:stream');
  const events = new EventEmitter(), firstSlot = 'default';
  let slot = firstSlot;
  const spawn = (cmd, args) => {
    const proc = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
    process.nextTick(() => {
      if (cmd === '/usr/bin/git') return proc.emit('close', 1);
      assert.equal(cmd, '/usr/bin/bwrap');
      if (!args.includes('exec')) return proc.emit('close', 0);
      proc.stdout.write('{"thread_id":"fixture-session"}\n');
      events.emit('round', args, () => {
        proc.stdout.write('{"type":"item.completed","item":{"type":"agent_message","text":"已核对"}}\n');
        proc.emit('close', 0);
      });
    });
    return proc;
  };
  const append = fs.appendFileSync;
  t.mock.method(fs, 'appendFileSync', (file, line, ...rest) => {
    const value = append(file, line, ...rest);
    if (typeof file === 'number' && typeof line === 'string' && line.startsWith('{')) {
      const e = JSON.parse(line);
      if (e.run?.status === 'done') events.emit('done');
      if (e.run?.status === 'failed') events.emit('error', Error(e.comment.text));
    }
    return value;
  });
  const getAi = () => ({ list: async () => ({ accounts: [{ slot, loggedIn: true, current: true }] }) });
  const { f, post, cwd } = flowFixture(t, spawn, getAi);
  let [, ticket] = await post('/board/tickets', { title: '核对', cwd, model: 'manual', ifVersion: 0,
    assignee: { kind: 'executor', who: 'codex' } }, 'console');
  const act = async (action, fields) => {
    const [rc, result] = await post('/board/ticket', { id: ticket.id, ifVersion: ticket.version, action, ...fields }, 'console');
    assert.equal(rc, 200); ticket = result;
  };
  let round = once(events, 'round');
  await act('move', { status: 'todo' });
  const [args, finish] = await round;
  assert.ok(!args.includes('resume'));
  await act('comment', { text: '请补查', trigger: 'join' });
  round = once(events, 'round'); finish();
  const [joined, finishJoin] = await round;
  assert.equal(f._t.jobs().length, 1);
  assert.ok(joined.includes('resume') && joined.includes('fixture-session'));
  assert.match(joined.at(-1), /请补查/);
  let done = once(events, 'done'); finishJoin(); await done;
  for (slot of [firstSlot, 'another']) {
    [, ticket] = await f.handle('/board/ticket', 'GET', new URLSearchParams({ id: ticket.id }), null, 'console');
    round = once(events, 'round');
    await act('comment', { text: '接着核对' });
    const [next, finishNext] = await round;
    assert.equal(next.includes('resume'), slot === firstSlot);
    assert.equal(next.includes('fixture-session'), slot === firstSlot);
    assert.match(next.at(-1), /^上次以来[\s\S]*已核对/);
    assert.equal(f._t.jobs().at(-1).useAcc, slot);
    done = once(events, 'done'); finishNext(); await done;
  }
});
test('三轮主控和执行者来回熔断，锁住排队和 @，人发言清零但移动后才恢复', async t => {
  const { start, get, post, api, jobs } = setup(t, { defaultPerson: () => '值班同事' });
  let ticket = await start();
  const act = async (source, action, fields) => {
    const [rc, updated] = await post('ticket', { id: ticket.id, ifVersion: ticket.version, action, ...fields }, source);
    assert.equal(rc, 200); ticket = updated;
  };
  const finish = async () => {
    await api.onRun(Object.assign(jobs.at(-1), { status: 'done', endedAt: NOW }));
    ticket = await get(ticket.id);
  };
  for (let round = 1; round <= 3; round++) {
    await act('mcp', 'comment', { text: '主控第 ' + round + ' 轮' });
    await finish();
    if (round < 3) assert.equal(ticket.status, 'doing');
  }
  const count = jobs.length;
  assert.equal(ticket.fused, true); assert.equal(ticket.status, 'blocked');
  assert.deepEqual(ticket.assignee, { kind: 'person', who: '值班同事' });
  assert.match(ticket.comments.at(-1).text, /3 轮.*主控.*opencode/);
  await act('mcp', 'comment', { text: '@opencode 再问一次' });
  assert.equal(ticket.comments.at(-1).text, '@opencode 再问一次');
  await act('console', 'comment', { text: '我来核对' });
  assert.equal(ticket.activity, null); assert.equal(ticket.fused, true);
  await api.maintain();
  assert.equal(jobs.length, count);
  await act('console', 'assign', { assignee: { kind: 'executor', who: 'opencode' } });
  await act('console', 'move', { status: 'todo' });
  assert.equal(ticket.fused, false); assert.equal(ticket.status, 'doing'); assert.equal(jobs.length, count + 1);
});

test('滚动 24 小时只数 agent 指派变化和派单，人发言、改状态、改指派都会清零', async t => {
  let clock = NOW;
  const { make, post, jobs } = setup(t, { now: () => clock, executors: ['codex', 'opencode'] });
  let [, ticket] = await make({});
  const act = async (source, action, fields) => {
    const [rc, updated] = await post('ticket', { id: ticket.id, ifVersion: ticket.version, action, ...fields }, source);
    assert.equal(rc, 200); ticket = updated;
  };
  let toggle = false;
  const assign = source => act(source, 'assign', { assignee: { kind: 'executor', who: (toggle = !toggle) ? 'codex' : 'opencode' } });
  for (let i = 0; i < 19; i++) await assign('mcp');
  assert.equal(ticket.activity.events.length, 19);
  clock += 86400e3;
  await assign('mcp');
  assert.equal(ticket.activity.events.length, 1);
  await act('console', 'comment', { text: '/note 已看' });
  assert.equal(ticket.activity, null);
  await assign('mcp'); await assign('console');
  assert.equal(ticket.activity, null);
  await assign('mcp'); await act('console', 'move', { status: 'blocked' });
  assert.equal(ticket.activity, null);
  for (let i = 0; i < 19; i++) await assign('mcp');
  await act('mcp', 'comment', { text: '请执行' });
  assert.equal(ticket.status, 'blocked'); assert.equal(ticket.assignee.who, '我');
  assert.match(ticket.comments.at(-1).text, /24 小时.*20 次.*主控/);
  assert.equal(jobs.length, 0);
});

test('第 1 批临时失败自动重试也带上次结果，已合的改动不再 carry', async t => {
  const { start, api, jobs, act, get } = setup(t);
  const ticket = await start();
  await api.onRun(Object.assign(jobs[0], { status: 'failed', error: 'HTTP 503', files: [{ path: 'src/a.js' }],
    answer: Array.from({ length: 21 }, (_, i) => 'line-' + i + '!').join('\n') }));
  assert.equal(jobs[1].parent, jobs[0].id); assert.equal(jobs[1].carry, jobs[0].id);
  assert.match(jobs[1].prompt, /^上次以来.*failed[\s\S]*src\/a.js[\s\S]*line-20!/);
  assert.doesNotMatch(jobs[1].prompt, /line-0!/);
  await api.onRun(Object.assign(jobs[1], { status: 'applied', risk: ['需复核'], files: [{ path: 'b' }] }));
  await act(await get(ticket.id), 'comment', { text: '再看一眼' });
  assert.equal(jobs[2].parent, jobs[1].id); assert.equal(jobs[2].carry, '');
});

test('restart 与自然结束撞车时按 after 处理，已接手的未合补丁跨取消保留', async t => {
  let cancels = 0;
  const { get, start, api, act, jobs } = setup(t, { cancelRun: j => {
    cancels++;
    if (cancels === 1) {
      Object.assign(j, { status: 'awaiting', files: [{ path: 'a.js' }] });
      throw Error('任务已经结束');
    }
    j.status = 'cancelled';
  } });
  let ticket = await start();
  for (let i = 0; i < 2; i++) {
    const [rc, updated] = await act(ticket, 'comment', { text: '再来' + i, trigger: 'restart' });
    assert.equal(rc, 200); ticket = updated;
    assert.equal(ticket.status, 'doing');
    assert.equal(jobs.length, i + 2);
    assert.equal(jobs.at(-1).parent, jobs[i].id);
    assert.equal(jobs.at(-1).carry, jobs[0].id);
    await api.onRun(jobs[i]);
    ticket = await get(ticket.id);
  }
  assert.equal(cancels, 2);
});

test('只读提及开单后回执写盘中断，重启先收到终态仍只写回一次；回答中的凭据不落看板', async t => {
  const privateValue = require('node:crypto').randomBytes(24).toString('hex');
  const { api, options, jobs, act, make, dir, get } = setup(t, {
    executors: ['codex'], containsSecret: s => s.includes(privateValue) });
  const [, ticket] = await make({});
  const original = fs.appendFileSync;
  const fault = t.mock.method(fs, 'appendFileSync', (...args) => {
    if (JSON.parse(args[1]).run) throw Object.assign(Error('回执落盘中断'), { code: 'ENOSPC' });
    return original(...args);
  });
  assert.equal((await act(ticket, 'comment', { text: '@codex 只读核对' }))[0], 500);
  fault.mock.restore();
  assert.equal(jobs.length, 1);
  await api.close();
  const restarted = board(options);
  Object.assign(jobs[0], { status: 'done', endedAt: NOW, answer: privateValue });
  await restarted.reconcile(j => restarted.onRun(j), true);
  await restarted.reconcile(j => restarted.onRun(j), true);
  const result = await get(ticket.id, restarted);
  assert.equal(jobs.length, 1); assert.equal(result.runs[0].status, 'done');
  assert.equal(result.comments[0].readBy, jobs[0].id); assert.equal(result.comments.length, 2);
  assert.equal(result.status, 'triage'); assert.match(result.comments[1].text, /已隐藏/);
  assert.ok(!fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8').includes(privateValue));
});

test('未创建成功的只读提及和主运行不计入 24 小时运行次数', async t => {
  const { options, cwd } = setup(t);
  const next = board({ ...options, create: async () => { throw Error('执行者未安装'); } });
  const send = async (route, fields, actor) => {
    const [rc, result] = await next.handle('/board/' + route, 'POST', q, () => fields, actor);
    assert.equal(rc, 200); return result;
  };
  let ticket = await send('tickets', { ifVersion: 0, cwd,
    title: '没有可用程序', assignee: { kind: 'executor', who: 'opencode' } }, 'console');
  ticket = await send('ticket', { id: ticket.id, ifVersion: ticket.version, action: 'move', status: 'blocked' }, 'console');
  for (let i = 0; i < 22; i++) {
    ticket = await send('ticket', { id: ticket.id, ifVersion: ticket.version, action: 'comment', text: i % 2 ? '@opencode 核对' : '续做' }, 'mcp');
    assert.equal(ticket.activity.events.length, 0);
    assert.ok(!ticket.fused);
  }
});

test('join 已进入运行但看板已读回执落盘失败，终态补写认回已读并且不重派', async t => {
  const { api, options, jobs, start, get, act } = setup(t, { continueRun: (j, _text, index) => {
    j.boardJoins = [index]; return true;
  } });
  const ticket = await start(), original = fs.appendFileSync;
  const fault = t.mock.method(fs, 'appendFileSync', (...args) => {
    if (JSON.parse(args[1]).receipts?.some(r => r.readBy)) throw Object.assign(Error('模拟已读回执写盘失败'), { code: 'ENOSPC' });
    return original(...args);
  });
  assert.equal((await act(ticket, 'comment', { trigger: 'join', text: '已送进运行' }))[0], 500);
  fault.mock.restore(); await api.close();
  const next = board(options);
  Object.assign(jobs[0], { status: 'done', endedAt: NOW });
  await next.reconcile(j => next.onRun(j), true);
  const result = await get(ticket.id, next);
  assert.equal(result.status, 'review'); assert.equal(result.comments.find(c => c.text === '已送进运行').readBy, jobs[0].id);
  assert.equal(jobs.length, 1);
});

test('熔断后既有 flow 的预审与自动返工也不能另开运行', { skip: process.platform === 'win32' }, async t => {
  const { f, post, cwd } = flowFixture(t);
  let [, ticket] = await post('/board/tickets', { title: '保护自动派单', cwd, ifVersion: 0,
    assignee: { kind: 'executor', who: 'codex' } }, 'console');
  [, ticket] = await post('/board/ticket', { id: ticket.id, ifVersion: ticket.version, action: 'move', status: 'todo' }, 'console');
  const job = f._t.jobs().at(-1);
  for (let i = 0; i < 20; i++) {
    [, ticket] = await post('/board/ticket', { id: ticket.id, ifVersion: ticket.version, action: 'assign',
      assignee: { kind: 'person', who: i % 2 ? '甲' : '乙' } });
  }
  assert.equal(ticket.fused, true);
  const count = f._t.jobs().length;
  for (const link of [{ reviewOf: job.id }, { autoReworkOf: job.id }]) {
    const [rc, res] = await post('/flow/jobs', { executor: 'codex', cwd, prompt: '后台工作', model: 'manual', ...link });
    assert.notEqual(rc, 200); assert.match(res.error, /已熔断/);
  }
  assert.equal(f._t.jobs().length, count);
});

test('看板会话目录：7 天没用的删掉，在跑的单和最近用过的保留', async t => {
  const { f, conf } = flowFixture(t);
  const root = path.join(conf, 'flow', 'board-sessions'), name = c => c.repeat(64);
  for (const n of ['a', 'b', 'c']) {
    fs.mkdirSync(path.join(root, name(n), 'executor-home'), { recursive: true });
    fs.writeFileSync(path.join(root, name(n), 'last.json'), '{}');
  }
  fs.mkdirSync(path.join(root, 'not-a-session'));
  const old = (NOW - 8 * 86400e3) / 1000;
  for (const n of ['a', 'b']) for (const p of ['last.json', '.']) fs.utimesSync(path.join(root, name(n), p), old, old);
  f._t.jobs().push({ id: 'busy', status: 'running', sessionScope: name('b') });
  assert.equal(f._t.pruneBoardSessions(NOW), 1);
  assert.deepEqual(fs.readdirSync(root).sort(), [name('b'), name('c'), 'not-a-session']);
});

test('补丁被同单下一次运行接手时台账记「接续」，不算拒绝', () => {
  const ledger = require('../flow-ledger.js');
  const home = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'vpsc-sup-'));
  try {
    const DIR = path.join(home, 'flow'); fs.mkdirSync(DIR);
    const l = ledger({ DIR, getCfg: () => ({}), price: () => null, now: () => NOW, beat: () => {} });
    const base = { executor: 'codex', mode: 'write', model: 'm', createdAt: NOW, endedAt: NOW, files: [] };
    l.job({ ...base, id: 'old1', status: 'rejected', supersededBy: 'new1' }, 'default');
    l.job({ ...base, id: 'old2', status: 'rejected' }, 'default');
    const rows = fs.readFileSync(path.join(DIR, 'ledger.jsonl'), 'utf8').trim().split('\n').map(JSON.parse).filter(r => r.kind === 'job');
    assert.deepEqual(rows.map(r => r.result), ['continued', 'rejected']);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('回复唤醒与截止检查并发只续做一次；补丁、已读与系统来源保留', async t => {
  let clock = NOW;
  const { api, act, get, start, jobs } = setup(t, { now: () => clock });
  let ticket = await start();
  await api.onRun(Object.assign(jobs[0], { status: 'awaiting', files: [{ path: 'a' }] }));
  ticket = (await act(await get(ticket.id), 'wait', { kind: 'reply', who: 'person', deadline: NOW + 300000, note: '补一行注释' }))[1];
  clock += 300000;
  await Promise.all([act(ticket, 'comment', { text: '/note 收到' }), api.maintain()]);
  ticket = await get(ticket.id);
  assert.equal(jobs.length, 2);
  assert.equal(jobs[1].parent, jobs[0].id);
  assert.equal(jobs[1].carry, jobs[0].id);
  assert.match(jobs[1].prompt, /上次以来[\s\S]*补一行注释/);
  const comments = ticket.comments.filter(c => c.source === 'wake');
  assert.equal(comments.length, 1);
  assert.equal(comments[0].readBy, jobs[1].id);
  assert.equal(ticket.wakes[0].status, 'fired');
  assert.equal(ticket.activity.events.length, 1);
});

test('队员并发队列重启后按 P0 优先、同级先排先开，停用保留队列', async t => {
  const { api, options, post, make, get, act, jobs } = setup(t);
  const member = { action: 'create', name: '小文', executor: 'opencode', model: 'demo', skills: ['文档'] };
  assert.equal((await post('members', member, 'mcp'))[0], 403);
  assert.equal((await post('members', member))[0], 200);
  assert.equal((await post('members', member))[0], 409);
  const assignee = { kind: 'executor', who: 'opencode', member: member.name }, ids = [];
  for (const priority of [1, 2, 0, 0]) {
    const [, item] = await make({ assignee, priority, ...(priority === 0 ? { level: 'mid' } : {}) });
    ids.push(item.id);
    await act(item, 'move', { status: 'todo' });
  }
  assert.equal(jobs.length, 1); assert.equal(jobs[0].model, 'demo');
  assert.match((await get(ids[1])).lastChange, /排队：小文 并发已满（1\/1）/);
  assert.equal((await post('members', { action: 'delete', name: member.name }))[0], 409);
  await api.close();
  const next = board(options);
  await next.onRun(Object.assign(jobs[0], { status: 'done' }));
  const update = enabled => next.handle('/board/members', 'POST', q, () => ({ action: 'update', name: member.name, enabled }), 'console');
  await update(false); await next.maintain();
  assert.equal(jobs.length, 1); assert.match((await get(ids[2], next)).lastChange, /队员已停用/);
  await update(true); await next.maintain();
  assert.equal(jobs[1].ticket, ids[2]); assert.equal(jobs[1].model, ''); assert.equal(jobs[1].level, 'mid');
  await next.onRun(Object.assign(jobs[1], { status: 'done' })); await next.maintain();
  assert.equal(jobs[2].ticket, ids[3]);
  await next.close();
});

test('唤醒参数、版本、每单与全局上限，取消后立即释放名额', async t => {
  const { make, act, post } = setup(t), min = 60000, day = 1440 * min;
  let [, item] = await make({});
  const at = { kind: 'at', at: NOW + 30 * day }, reply = { kind: 'reply', who: 'person', deadline: NOW + 5 * min };
  for (const bad of [{ ...at, at: NOW }, { ...at, at: at.at + 1 }, { ...at, deadline: null }, { kind: 'review' },
    { ...reply, who: 'unknown' }, { ...reply, deadline: NOW + 5 * min - 1 }, { ...reply, deadline: NOW + 7 * day + 1 },
    { ...reply, kind: 'children', who: '' }, { ...at, wake: 'other' }, { ...at, note: '长'.repeat(501) },
    { ...at, note: 'password=' + 'x'.repeat(12) }]) assert.equal((await act(item, 'wait', bad))[0], 400);
  assert.equal((await post('ticket', { action: 'wait', id: item.id, ifVersion: item.version, ...at }, 'client'))[0], 403);
  const first = item;
  item = (await act(item, 'wait', reply))[1];
  assert.equal((await act(first, 'wait', at))[0], 409);
  assert.ok(item.wakes[0].createdSeq > 1);
  item = (await act(item, 'unwait', { wakeId: item.wakes[0].id }))[1];
  assert.equal(item.wakes[0].status, 'cancelled');
  for (let i = 0; i < 40; i++) {
    if (i) [, item] = await make({});
    for (let n = 0; n < 5; n++) {
      const [code, updated] = await act(item, 'wait', at);
      assert.equal(code, 200); item = updated;
    }
    if (!i) assert.equal((await act(item, 'wait', at))[0], 400);
  }
  const [, extra] = await make({});
  assert.equal((await act(extra, 'wait', at))[0], 400);
  await act(item, 'unwait', { wakeId: item.wakes.at(-1).id });
  assert.equal((await act(extra, 'wait', { ...reply, deadline: NOW + 7 * day }))[0], 200);
});

test('停机跨到点与超时；主控单不派执行者，人收到一行待处理与手机事件', async t => {
  let clock = NOW;
  const messages = [], { make, act, api, options, jobs, get } = setup(t, {
    now: () => clock, notify: (_ticket, msg) => messages.push(msg),
  });
  let [, item] = await make({ assignee: { kind: 'master', who: '主控' } });
  item = (await act(item, 'wait', { kind: 'at', at: NOW + 60000 }))[1];
  item = (await act(item, 'wait', { kind: 'review', deadline: NOW + 300000, wake: 'person', note: '请核对' }))[1];
  assert.equal(api.waitingRules().length, 2);
  await api.close();
  clock += 7 * 60000;
  const next = board(options);
  await Promise.all([next.reconcile(next.onRun, true), next.maintain()]);
  item = await get(item.id, next);
  assert.deepEqual(item.wakes.map(w => w.reason), ['at', 'timeout']);
  assert.match(item.comments.at(-2).text, /到点.*晚了 6 分钟（服务停机）/);
  assert.equal(item.comments.at(-2).target, 'master');
  assert.match(item.comments.at(-1).text, /超时：等的事没发生.*请核对.*晚了 2 分钟/);
  assert.equal(next.waitingRules().length, 0); assert.equal(jobs.length, 0);
  assert.equal(next.needs().length, 1); assert.equal(next.needs()[0].why, item.comments.at(-1).text);
  await next.close();
  const again = board(options);
  await again.maintain(); assert.equal((await get(item.id, again)).version, item.version);
  assert.equal(messages.length, 1); assert.match(messages[0], /BD-1.*等的事没发生/);
  await again.close();
});

test('等离开待审、子单全部关闭与按来源回复；关单取消剩余规则', async t => {
  const { api, make, act, get, post, jobs } = setup(t, { verifyWindow() {} });
  let [, parent] = await make({});
  const children = await Promise.all([make({ parent: parent.id }), make({ parent: parent.id })]);
  const wait = async (item, kind, more = {}) => (await act(item, 'wait', { kind, deadline: NOW + 300000, wake: 'person', ...more }))[1];
  parent = await wait(await wait(parent, 'review'), 'children');
  await act(children[0][1], 'cancel');
  assert.ok((await get(parent.id)).wakes.every(w => w.status === 'waiting'));
  await act(children[1][1], 'cancel');
  parent = await get(parent.id);
  assert.equal(parent.status, 'review');
  assert.deepEqual(parent.wakes.map(w => w.status), ['waiting', 'fired']);
  parent = await wait(parent, 'reply', { who: 'person' });
  parent = (await act(parent, 'move', { status: 'done' }))[1];
  assert.deepEqual(parent.wakes.map(w => w.status), ['fired', 'fired', 'cancelled']);
  assert.equal(parent.comments.at(-1).text, '需求单已关闭，唤醒规则取消');
  let [, item] = await make({ assignee: { kind: 'executor', who: 'opencode' } });
  item = await wait(await wait(await wait(item, 'reply', { who: 'opencode' }), 'reply', { who: 'master' }), 'reply', { who: 'person' });
  item = (await post('ticket', { id: item.id, ifVersion: item.version, action: 'comment', text: '@opencode 请核对' }, 'mcp'))[1];
  assert.deepEqual(item.wakes.map(w => w.status), ['waiting', 'fired', 'waiting']);
  await api.onRun(Object.assign(jobs[0], { status: 'done', answer: '核对过了' }));
  item = await get(item.id);
  assert.deepEqual(item.wakes.map(w => w.status), ['fired', 'fired', 'waiting']);
  assert.equal(item.comments.filter(c => c.source === 'wake').length, 2);
  assert.equal(jobs.length, 1);
});

test('唤醒计入第 20 次熔断；锁住执行者后仍能叫人', async t => {
  let clock = NOW;
  const { start, api, act, get, post, jobs } = setup(t, { now: () => clock, executors: ['opencode', 'codex'] });
  let item = await start();
  await api.onRun(Object.assign(jobs[0], { status: 'done' })); item = await get(item.id);
  for (let i = 0; i < 19; i++) {
    [, item] = await post('ticket', { id: item.id, ifVersion: item.version, action: 'assign',
      assignee: { kind: 'executor', who: i % 2 ? 'opencode' : 'codex' } }, 'mcp');
  }
  for (const [mins, wake] of [[1, 'assignee'], [2, 'assignee'], [2, 'person']])
    [, item] = await act(item, 'wait', { kind: 'at', at: NOW + mins * 60000, wake });
  clock += 60000; await api.maintain(); item = await get(item.id);
  assert.equal(item.fused, true); assert.equal(item.activity.events.length, 20);
  assert.match(item.comments.at(-1).text, /24 小时.*20 次/);
  clock += 60000; await api.maintain(); await api.maintain();
  assert.equal(jobs.length, 1); assert.match(api.needs()[0].why, /唤醒/);
});

test('队员字段、网关路由校验，手填模型优先，配置更新只影响新运行', async t => {
  const { make, post, act, jobs, api, get } = setup(t, { executors: ['opencode', 'codex'], routesFor: () => new Set(['group/light']) });
  const m = { action: 'create', name: '小文', executor: 'opencode', model: 'group/light' };
  for (const fields of [{ name: '' }, { executor: '其他' }, { model: '带 空格' }, { model: 'group/mid' },
    { executor: 'codex' }, { concurrency: 0 }, { concurrency: 6 }, { skills: Array(21).fill('文档') },
    { name: 'secret=' + 'x'.repeat(12) }, { skills: ['token=' + 'x'.repeat(12)] }, { enabled: 1 }]) {
    assert.equal((await post('members', { ...m, ...fields }))[0], 400);
  }
  assert.equal((await post('members', m, 'client'))[0], 403);
  assert.equal((await post('members', m))[0], 200);
  const assignee = { kind: 'executor', who: m.executor, member: m.name };
  assert.equal((await make({ assignee: { ...assignee, who: 'codex' } }))[0], 400);
  let [, a] = await make({ assignee });
  [, a] = await act(a, 'move', { status: 'todo' });
  assert.equal(jobs[0].model, 'vpsc/group/light');
  await post('members', { action: 'update', name: m.name, model: 'new' });
  assert.equal(jobs[0].model, 'vpsc/group/light');
  await api.onRun(Object.assign(jobs[0], { status: 'done' }));
  a = (await act(await get(a.id), 'comment', { text: '接着做' }))[1];
  assert.equal(jobs[1].model, 'new');
  await api.onRun(Object.assign(jobs[1], { status: 'done' }));
  let [, b] = await make({ assignee, model: 'explicit' });
  [, b] = await act(b, 'move', { status: 'todo' });
  assert.equal(jobs[2].model, 'explicit');
  await post('members', { action: 'disable', name: m.name });
  assert.equal((await make({ assignee }))[0], 400);
  await act(b, 'cancel'); await act(await get(a.id), 'cancel');
  assert.equal((await post('members', { action: 'delete', name: m.name }))[0], 200);
});

test('按运行 ID 对账本去重，按队员与标签归属；账本损坏仍能查看和指派', async t => {
  const { dir, get, make, act, post, jobs, api } = setup(t, { members: (...args) => ledger.members(...args) });
  const ledger = require('../flow-ledger.js')({ DIR: path.dirname(dir), getCfg: () => ({}), price: () => 0,
    now: () => NOW, beat() {} });
  const m = { name: '甲', executor: 'opencode' };
  await post('members', { action: 'create', ...m });
  let [, item] = await make({ labels: ['界面', '文档'], assignee: { kind: 'executor', who: m.executor, member: m.name } });
  [, item] = await act(item, 'move', { status: 'todo' });
  const report = async () => (await api.handle('/board/members', 'GET', q, null, 'mcp'))[1];
  assert.equal((await report()).members[0].live, 1);
  const row = (id, status, cost, age = 0) => ledger.job({ id, status, ledgerCost: cost, endedAt: NOW - age * 864e5,
    executor: m.executor, model: 'demo', mode: 'write', files: [] }, '');
  row(jobs[0].id, 'awaiting', 1); row(jobs[0].id, 'applied', 2);
  row('unrelated', 'failed', 0); row('expired', 'applied', 9, 31);
  await api.onRun(Object.assign(jobs[0], { status: 'done' }));
  item = (await act(await get(item.id), 'assign', { assignee: { kind: 'none' } }))[1];
  const result = await report(), stats = result.members[0].stats;
  assert.deepEqual(result.list, [{ executor: m.executor, model: 'demo', count: 2, passRate: 0.5, avgCost: 1 }]);
  assert.equal(stats.count, 1); assert.equal(stats.avgCost, 2);
  for (const tag of item.labels) assert.deepEqual(stats.byLabel[tag], { count: 1, passRate: 1, avgCost: 2 });
  fs.appendFileSync(path.join(path.dirname(dir), 'ledger.jsonl'), '{\n');
  const degraded = await report();
  assert.equal(degraded.members[0].stats, null); assert.equal(degraded.members[0].name, m.name);
});

test('触发事件已持久化、派单回执写入失败，重启认回原运行且队员无空位', async t => {
  let clock = NOW;
  const { api, make, get, act, post, jobs, options, dir } = setup(t, { now: () => clock });
  await post('members', { action: 'create', name: '小文', executor: 'opencode' });
  const assignee = { kind: 'executor', who: 'opencode', member: '小文' };
  let [, item] = await make({ assignee });
  [, item] = await act(item, 'move', { status: 'todo' });
  await api.onRun(Object.assign(jobs[0], { status: 'awaiting', files: [{ path: 'a' }] }));
  [, item] = await act(await get(item.id), 'wait', { kind: 'at', at: NOW + 60000, note: '补说明' });
  const original = fs.appendFileSync;
  const fault = t.mock.method(fs, 'appendFileSync', (...args) => {
    if (JSON.parse(args[1]).run) throw Object.assign(Error('磁盘满'), { code: 'ENOSPC' });
    return original(...args);
  });
  clock += 60000;
  await assert.rejects(api.maintain(), { code: 'ENOSPC' });
  fault.mock.restore();
  const events = fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(events.filter(e => e.wakeComments?.some(c => c.source === 'wake')).length, 1);
  assert.equal(jobs.length, 2); await api.close();
  const next = board(options);
  const [, other] = await next.handle('/board/tickets', 'POST', q, () => ({ ifVersion: 0, title: '另一单', cwd: item.cwd,
    priority: 0, assignee }), 'console');
  const [, queued] = await next.handle('/board/ticket', 'POST', q, () => ({ action: 'move', id: other.id,
    ifVersion: other.version, status: 'todo' }), 'console');
  assert.equal(queued.pending, true); assert.equal(jobs.length, 2);
  await next.maintain(); await next.maintain();
  assert.equal(jobs.length, 2);
  assert.equal((await get(item.id, next)).comments.find(c => c.source === 'wake').readBy, jobs[1].id);
  await next.close();
});

test('主控用规则与执行者连续三轮来回，熔断后定时检查也不开运行', async t => {
  const { api, start, get, post, act, jobs } = setup(t);
  let item = await start();
  for (let i = 0; i < 3; i++) {
    [, item] = await post('ticket', { action: 'wait', id: item.id, ifVersion: item.version, kind: 'reply', who: 'opencode',
      wake: 'assignee', deadline: NOW + 300000 }, 'mcp');
    await api.onRun(Object.assign(jobs.at(-1), { status: 'done' }));
    item = await get(item.id);
  }
  assert.equal(item.fused, true);
  assert.match(item.comments.at(-1).text, /连续 3 轮/);
  assert.equal(jobs.length, 3);
  await api.maintain(); assert.equal(jobs.length, 3);
  [, item] = await act(item, 'comment', { text: '/note 我来核对' });
  assert.equal(item.activity, null); assert.equal(item.fused, true);
});

test('定时任务已有 20 条仍可增删单上唤醒，列表给出版本和叫醒对象', { skip: process.platform === 'win32' }, async t => {
  t.mock.method(Date, 'now', () => NOW);
  const { home, dir, cwd } = setup(t), conf = path.dirname(dir), flowDir = path.join(conf, 'flow');
  fs.mkdirSync(flowDir, { recursive: true });
  const file = path.join(flowDir, 'schedules.json');
  const original = JSON.stringify(Array.from({ length: 20 }, (_, i) => ({ id: 's' + i, on: true, job: {},
    when: { kind: 'every', mins: 60 } })));
  fs.writeFileSync(file, original);
  const f = flow({ HOME: home, CONF_DIR: conf }, { noTimers: true, offlineExecutors: true });
  const call = async (route, b) => {
    const [code, result] = await f.handle(route, b ? 'POST' : 'GET', q, () => b, 'console');
    assert.equal(code, 200); return result;
  };
  let item = await call('/board/tickets', { ifVersion: 0, cwd, title: '定时验收', assignee: { kind: 'person', who: '值班' } });
  item = await call('/board/ticket', { id: item.id, ifVersion: item.version, action: 'wait', kind: 'at', at: NOW + 60000 });
  const s = await call('/flow/schedules');
  assert.equal(s.list.length, s.max); assert.equal(s.wakes.length, 1);
  const [w] = s.wakes;
  assert.equal(w.target, '值班'); assert.equal(w.ifVersion, item.version);
  await call('/board/ticket', { id: w.ticket, ifVersion: w.ifVersion, action: 'unwait', wakeId: w.id });
  assert.equal((await call('/flow/schedules')).wakes.length, 0);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
});

test('队员排队跨过 24 小时，唤醒运行在拿到并发名额时计数', async t => {
  let clock = NOW;
  const { api, make, act, post, get, jobs } = setup(t, { now: () => clock });
  await post('members', { action: 'create', name: '甲', executor: 'opencode' });
  const assignee = { kind: 'executor', who: 'opencode', member: '甲' };
  let [, item] = await make({ assignee });
  [, item] = await act(item, 'move', { status: 'todo' });
  await api.onRun(Object.assign(jobs[0], { status: 'done' }));
  const [, busy] = await make({ assignee }); await act(busy, 'move', { status: 'todo' });
  [, item] = await act(await get(item.id), 'wait', { kind: 'at', at: NOW + 60000 });
  clock += 60000; await api.maintain();
  item = await get(item.id);
  assert.equal(item.pending, true); assert.equal(item.activity.events.length, 0);
  await api.onRun(Object.assign(jobs[1], { status: 'done' }));
  clock += 86400e3; await api.maintain(); item = await get(item.id);
  assert.equal(jobs.length, 3); assert.equal(item.pending, false);
  assert.equal(item.activity.events.length, 1); assert.equal(item.activity.events[0].at, clock);
});

test('没有 wakes / members 的第 3 批快照可继续建规则、指派并回写', async t => {
  let clock = NOW;
  const { api, options, dir, make, get, jobs } = setup(t, { now: () => clock });
  const [, item] = await make({});
  clock += 86400e3;
  await api.maintain(); await api.close();
  const file = path.join(dir, 'snapshot.json'), saved = JSON.parse(fs.readFileSync(file));
  delete saved.state.members;
  delete saved.state.tickets[item.id].wakes;
  const data = { seq: saved.seq, state: saved.state, day: saved.day };
  const checksum = require('node:crypto').createHash('sha256').update(JSON.stringify(data)).digest('hex');
  fs.writeFileSync(file, JSON.stringify({ ...data, checksum }));
  const next = board(options);
  let ticket = await get(item.id, next);
  assert.deepEqual(ticket.wakes, []); assert.equal(ticket.version, item.version);
  const act = async (action, fields) => {
    const [code, result] = await next.handle('/board/ticket', 'POST', q, () => ({ action, id: ticket.id,
      ifVersion: ticket.version, ...fields }), 'console');
    assert.equal(code, 200); ticket = result;
  };
  await act('wait', { kind: 'reply', who: 'opencode', deadline: clock + 300000, wake: 'person' });
  await act('assign', { assignee: { kind: 'executor', who: 'opencode' } });
  await act('move', { status: 'todo' });
  await next.onRun(Object.assign(jobs[0], { status: 'done' }));
  ticket = await get(item.id, next);
  assert.equal(ticket.status, 'review'); assert.equal(ticket.wakes[0].reason, 'met'); assert.equal(jobs.length, 1);
  await next.close();
});

test('waitFor 校验闭环、数量和不存在的单号，拒绝时保留原单', async t => {
  const { make, act, get } = setup(t);
  const [, a] = await make({}), [, b] = await make({ waitFor: [a.id] }), [, c] = await make({ waitFor: [b.id] });
  const [code, err] = await act(a, 'update', { waitFor: [c.id] });
  assert.equal(code, 400);
  assert.equal(err.error, '依赖成环：BD-1 → BD-3 → BD-2 → BD-1');
  assert.equal((await get(a.id)).version, a.version);
  for (const ids of [[a.id], ['BD-99'], Array(11).fill(b.id), 'BD-2']) {
    assert.notEqual((await act(a, 'update', { waitFor: ids }))[0], 200);
  }
  assert.ok(!Object.hasOwn(a, 'blocks'));
});

test('waitFor 等最后一张单完成自动开跑一次，上游取消提示处理，改依赖恢复', async t => {
  const beats = [];
  const { make, start, jobs, api, get, act } = setup(t, { dependencyBeat: (ok, msg) => beats.push([ok, msg]) });
  const a = await start(), b = await start(), [, c] = await make({});
  const [, down] = await make({ waitFor: [a.id, b.id], assignee: a.assignee });
  const [, waiting] = await act(down, 'move', { status: 'todo' });
  assert.equal(waiting.status, 'todo');
  assert.equal(waiting.queueReason, '等 BD-1、BD-2 做完');
  assert.equal(jobs.length, 2);
  const phone = () => api.handle('/board/ticket', 'GET', new URLSearchParams({ id: down.id }), null, 'feishu');
  assert.equal((await phone())[1].dependencyText, '等 BD-1、BD-2');
  await api.onRun(Object.assign(jobs[0], { status: 'applied' }));
  assert.equal((await get(down.id)).queueReason, '等 BD-2 做完');
  await act(c, 'cancel');
  await act(await get(down.id), 'update', { waitFor: [c.id] });
  const blocked = await get(down.id);
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.dispatchNeed, '上游 BD-3 取消了，要不要去掉这条依赖');
  const needs = (await api.handle('/board/needs', 'GET', q, null, 'console'))[1].needs;
  assert.ok(needs.some(n => n.id === down.id && n.why === blocked.dispatchNeed));
  const [, restored] = await act(blocked, 'update', { waitFor: [a.id, b.id] });
  assert.equal(restored.status, 'todo');
  assert.ok(!restored.dispatchNeed);
  await api.onRun(Object.assign(jobs[1], { status: 'applied' }));
  await api.maintain();
  assert.equal((await get(down.id)).status, 'doing');
  assert.deepEqual(jobs.map(j => j.ticket), [a.id, b.id, down.id]);
  assert.equal((await phone())[1].dependencyText, '上游齐了');
  assert.ok(beats.some(([ok, msg]) => ok && msg.includes(down.id)));
});

test('waitFor 读旧 blocks 的反向关系，显式清空后重启也不会再挡', async t => {
  const { dir, cwd, api, post, get, jobs, options } = setup(t);
  fs.mkdirSync(dir, { recursive: true });
  const legacy = n => ({ v: 1, seq: n, t: NOW, type: 'created', by: 'person', id: 'BD-' + n,
    fields: { title: '旧单', cwd, description: '', acceptance: '', labels: [], priority: 1, status: 'triage',
      blocks: n === 1 ? ['BD-2'] : [], assignee: { kind: 'executor', who: 'opencode' } } });
  fs.writeFileSync(path.join(dir, 'events.jsonl'), [1, 2].map(n => JSON.stringify(legacy(n)) + '\n').join(''));
  const [, down] = await post('ticket', { id: 'BD-2', ifVersion: 1, action: 'move', status: 'todo' });
  assert.deepEqual(down.waitFor, ['BD-1']);
  assert.equal(jobs.length, 0);
  const [, blocked] = await post('ticket', { id: 'BD-1', ifVersion: 1, action: 'cancel' });
  assert.equal(blocked.status, 'cancelled');
  const ticket = await get('BD-2');
  assert.equal(ticket.status, 'blocked');
  await post('ticket', { id: ticket.id, ifVersion: ticket.version, action: 'update', waitFor: [] });
  assert.equal(jobs.length, 1);
  await api.close();
  assert.deepEqual((await get(ticket.id, board(options))).waitFor, []);
});

test('waitFor 手动开始也要等，单独卡住的评审单解除依赖后回原状态', async t => {
  const { make, act, get, jobs } = setup(t);
  const [, up] = await make({}), [, down] = await make({ waitFor: [up.id] });
  const [, todo] = await act(down, 'move', { status: 'todo' });
  const [code] = await act(todo, 'move', { status: 'doing' });
  assert.notEqual(code, 200);
  assert.equal((await get(down.id)).status, 'todo');
  const [, other] = await make({});
  let review = other;
  for (const status of ['todo', 'doing', 'review']) [, review] = await act(review, 'move', { status });
  [, review] = await act(review, 'update', { waitFor: [up.id] });
  await act(up, 'cancel');
  review = await get(review.id);
  assert.equal(review.status, 'blocked');
  [, review] = await act(review, 'update', { waitFor: [] });
  assert.equal(review.status, 'review');
  assert.equal(jobs.length, 0);
});

test('看板建改机器验收并带进派单，文字验收仍进正文', async t => {
  const { make, act, jobs } = setup(t);
  let [, ticket] = await make({ verify: 'npm test', lock: ['tests'], assignee: { kind: 'executor', who: 'opencode' } });
  assert.equal(ticket.verify, 'npm test'); assert.deepEqual(ticket.lock, ['tests']);
  for (const bad of [{ verify: '长'.repeat(501) }, { lock: ['../tests'] }, { lock: Array(21).fill('tests') }])
    assert.equal((await act(ticket, 'update', bad))[0], 400);
  [, ticket] = await act(ticket, 'update', { verify: 'node --test', lock: ['test.js'] });
  await act(ticket, 'move', { status: 'todo' });
  assert.equal(jobs[0].verify, 'node --test'); assert.deepEqual(jobs[0].lock, ['test.js']);
  assert.match(jobs[0].prompt, /验收项/);
});

test('L3-07：MCP 建单不能冒充 page 来源，页面通道建单仍为 page', async t => {
  const { post, cwd } = setup(t);
  // 正例：MCP 请求带 source: 'page' 写入后 source 仍是服务端通道值 master，不冒充 page
  const [c1, t1] = await post('tickets', { cwd, title: 'mcp冒充', ifVersion: 0, source: 'page' }, 'mcp');
  assert.equal(c1, 200);
  assert.equal(t1.source, 'master');
  assert.ok(!t1.labels.includes('source:page'));

  // 正例：MCP 带自定义子来源名，source 仍为 master，自定义来源作为子标签记录
  const [c2, t2] = await post('tickets', { cwd, title: 'mcp子标签', ifVersion: 0, source: 'bot-alpha' }, 'mcp');
  assert.equal(c2, 200);
  assert.equal(t2.source, 'master');
  assert.ok(t2.labels.includes('source:bot-alpha'));

  // 反例：页面通道（console）写入仍是 page；MCP 正常建单照常为 master
  const [c3, t3] = await post('tickets', { cwd, title: '页面建单', ifVersion: 0 }, 'console');
  assert.equal(c3, 200);
  assert.equal(t3.source, 'page');
  const [c4, t4] = await post('tickets', { cwd, title: 'mcp正常', ifVersion: 0 }, 'mcp');
  assert.equal(c4, 200);
  assert.equal(t4.source, 'master');
});
