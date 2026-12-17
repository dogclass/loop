'use strict';
const { gitRepo } = require('./helpers/git-fixture.js');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const proto = require('../node-proto.js');
const { testWindow } = require('./fixtures/window.js');

const clean = { from: 'page', executor: 'codex', model: 'demo', prompt: '检查项目', batch: false };
const ticket = { id: 'BD-12', source: 'page' };
const cases = [
  ['GitHub 导入', {}, { boardTicket: { ...ticket, source: 'github', issue: { number: 34 } } }, 'GitHub Issue #34'],
  ['云端信号', {}, { boardTicket: { ...ticket, source: 'signal', signal: { source: 'appeal' } } }, '云端信号 appeal'],
  ['自动看板单', {}, { boardTicket: { ...ticket, source: 'auto' } }, 'auto'],
  ['未知看板来源', {}, { boardTicket: { ...ticket, source: 'future' } }, 'future'],
  ['GitHub 评论', {}, { boardTicket: ticket, comments: [{ source: 'github' }] }, 'github'],
  ['导入的 Issue 保留来源', {}, { boardTicket: { ...ticket, importRepo: 'owner/repo' } }, 'GitHub Issue'],
  ['CI 唤醒', {}, { boardTicket: ticket, comments: [{ source: 'wake', taint: { why: '来自 GitHub CI' } }] }, 'GitHub CI'],
  ['云端信号评论', {}, { boardTicket: ticket, comments: [{ source: 'signal' }] }, 'signal'],
  ['旧执行者评论来源不明', {}, { boardTicket: ticket, comments: [{ source: 'executor' }] }, 'executor'],
  ['非字符串来源', {}, { boardTicket: { ...ticket, source: ['page'] } }, '未知'],
  ['未知评论', {}, { boardTicket: ticket, comments: [{ source: 'future' }] }, 'future'],
  ['外部运行的执行者回复', {}, { boardTicket: ticket, comments: [{ source: 'executor', taint: { why: '上轮来自 GitHub' } }] }, '上轮来自 GitHub'],
  ['空闲取 Issue', { from: 'auto' }, { issueRepo: 'owner/repo', issueNumber: 8 }, 'owner/repo #8'],
  ['其他客户端', { from: 'client' }, {}, 'client'],
  ['模板保存了外部文字', { taint: { why: '从外部模板载入' } }, {}, '外部模板'],
  ['定时检查输出', { from: 'schedule', taint: { why: '定时检查的命令输出' } }, {}, '命令输出'],
  ['未知运行来源', { from: 'future' }, {}, 'future'],
  ['未知入口', {}, { entry: 'future' }, 'future'],
];
const hello = { v: 1, version: 'test', concurrency: 2, requiresApproval: true, projects: [{ id: 'demo', label: '项目', path: 'demo' }],
  executors: [{ id: 'codex' }, { id: 'opencode' }] };
async function fixture(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'flow-taint-')));
  const conf = path.join(home, 'conf'), cwd = path.join(home, 'project');
  fs.mkdirSync(cwd);
  const sign = testWindow(conf);
  const init = () => require('../flow.js')({ HOME: home, CONF_DIR: conf }, { noTimers: true, offlineExecutors: true });
  let flow = init();
  // Linux 节点要如实报每单沙箱才算有沙箱（标准执行节点）
  const node = async (name, platform) => flow.nodes.handle(name, '/node/hello', { ...hello, node: name, platform, ...(platform === 'linux' && { sandboxed: 'bwrap' }) });
  const post = (route, body, actor = 'console') => flow.handle(route, 'POST', new URLSearchParams(), () => body, actor);
  for (const [name, platform] of [['pc', 'win32'], ['worker', 'linux']]) {
    await flow.nodes.register(sign({ action: 'add', name, id: name }));
    await node(name, platform);
  }
  t.after(() => { flow._t.saveNow(); fs.rmSync(home, { recursive: true, force: true, maxRetries: 4 }); });
  const create = (name, fields, link) => flow._t.create({ ...clean, cwd, node: name, project: 'demo', ...fields }, link);
  return { get flow() { return flow; }, create, post, cwd, conf, node, restart() { flow._t.saveNow(); flow = init(); } };
}

test('免逐单批准的沙箱节点也拿得到作废单清单，不会把 409 当断线', async t => {
  const f = await fixture(t);
  const linux = { ...hello, node: 'worker', platform: 'linux', sandboxed: 'bwrap', requiresApproval: false };
  await f.flow.nodes.handle('worker', '/node/hello', linux);
  const gone = { id: 'gone', attempt: 1 };
  await assert.rejects(f.flow.nodes.handle('worker', '/node/poll', { v: 1, running: [gone] }),
    e => e.status === 409 && assert.deepEqual(e.obsolete, [gone]) === undefined);
});

test('来源矩阵按实际文字判定，Windows 硬挡，VPS 与 Linux 接受', async t => {
  const f = await fixture(t);
  assert.equal(proto.sandboxed({ platform: 'win32', sandboxed: true }), false);
  for (const [label, fields, link, why] of cases) {
    await assert.rejects(f.create('pc', fields, link), e => e.message ===
      '外部来源的单不能派到没有沙箱的节点 pc：' + proto.externalText({ ...clean, ...fields, ...link },
        { ticket: link.boardTicket, comments: link.comments }).why + '。请改派到 VPS' && e.message.includes(why), label);
    const accepted = await f.create('worker', fields, link);
    assert.ok(accepted.taint.why.includes(why), label);
    assert.equal(proto.dispatchError(accepted.taint, { name: 'vps', platform: 'win32' }), undefined);
  }
  const [code, rejected] = await f.post('/flow/jobs', { ...clean, node: 'pc', project: 'demo', entry: 'future' }, 'mcp');
  assert.equal(code, 400); assert.match(rejected.error, /派单入口 future/);
  assert.equal(f.flow._t.jobs().some(j => j.node === 'pc'), false);
});

test('窗口、MCP、飞书本人、定时和模板仍等允许开跑', async t => {
  const f = await fixture(t), fields = { ...clean, node: 'pc', project: 'demo' };
  for (const [actor, options] of [['console', {}], ['mcp', {}], ['mcp', { entry: 'feishu' }]]) {
    const [code, j] = await f.post('/flow/jobs', { ...fields, ...options }, actor);
    assert.equal(code, 200, j.error); assert.equal(j.status, 'awaiting-start'); assert.ok(!j.taint);
    if (options.entry) assert.equal(j.entry, 'feishu');
  }
  for (const from of ['feishu', 'schedule', 'page', 'claude']) {
    const job = await f.create('pc', { from }, { boardTicket: { ...ticket, source: 'feishu' },
      comments: ['feishu','console','mcp','wake'].map(source => ({ source })).concat([{ source: 'github', trusted: true }, { source: 'executor', taint: false }]) });
    assert.equal(job.status, 'awaiting-start'); assert.ok(!Object.hasOwn(job, 'taint'));
  }
  for (const [route, data] of [['templates', { name: '本人模板' }], ['schedules', { every_minutes: 30 }]]) {
    const [ok, stored] = await f.post('/flow/' + route, { ...fields, ...data, action: 'save' });
    assert.equal(ok, 200, stored.error);
    const [code, j] = await f.post('/flow/' + route, { id: stored.id, action: 'run' });
    assert.equal(code, 200, j.error); assert.equal(j.status, 'awaiting-start'); assert.ok(!j.taint);
  }
});

test('返工、重做、级联、审查、影响面、合批、after 和 carry 继承任一父单', async t => {
  const f = await fixture(t);
  const p = await f.create('worker', { from: 'auto' }), ok = await f.create('worker', {});
  for (const [label, fields, link] of [
    ['返工', {}, { previous: p, step: 'rework' }], ['重做', { parent: p.id }, { previous: p, step: 'redo' }],
    ['级联', { up: p.id }, { previous: p, step: 'cascade' }], ['自动预审', { reviewOf: p.id }, {}],
    ['流程审查', {}, { lastRun: p }], ['合批', {}, { batchParents: [ok, p] }],
    ['after', {}, { lastRun: { id: p.id, taint: p.taint } }], ['carry', { carry: p.id }, {}],
    ['改了再派', { resendOf: p.id }, {}],
  ]) {
    const j = await f.create('worker', fields, link);
    assert.equal(j.taint.why, '继承自 ' + p.id, label);
    await assert.rejects(f.create('pc', fields, link), new RegExp('继承自 ' + p.id), label);
  }
  Object.assign(p, { status: 'awaiting-impact' });
  const impact = { impactOf: p.id, snapshotParent: p };
  assert.equal((await f.create('worker', {}, impact)).taint.why, '继承自 ' + p.id);
  await assert.rejects(f.create('pc', {}, impact), new RegExp('继承自 ' + p.id));
  Object.assign(p, { status: 'awaiting', mode: 'write', files: [{ path: 'file', st: 'M' }] });
  for (const action of ['retry', 'rework']) {
    const [code, r] = await f.post('/flow/action', { action, id: p.id, node: 'pc', project: 'demo', note: '续做' });
    assert.equal(code, 400); assert.match(r.error, new RegExp('继承自 ' + p.id));
  }
});

test('看板指派只读本次评论，外部单进入需要你处理且能改派', async t => {
  const f = await fixture(t);
  // 只把初始单录入看板。VPS 控制面的目录格式与测试宿主平台无关。
  const db = require('../board.js')({ dir: path.join(f.conf, 'board'), projectDir: d => d, jobs: () => [], executors: ['codex'] });
  t.after(() => db.close());
  const make = async source => (await db.handle('/board/tickets', 'POST', null, () =>
    ({ title: '检查', cwd: f.cwd, ifVersion: 0, source }), 'console'))[1];
  async function act(t, action, fields, actor) {
    const [code, next] = await f.post('/board/ticket', { action, id: t.id, ifVersion: t.version, ...fields }, actor);
    assert.equal(code, 200, next.error); return next;
  }
  for (const name of ['pc','worker']) {
    const [code, m] = await f.post('/board/members', { action: 'create', name, executor: 'codex', node: name, project: 'demo', model: 'demo', concurrency: 1 });
    assert.equal(code, 200, m.error);
  }
  const assign = (t, member, actor) => act(t, 'assign', { assignee: { kind: 'executor', who: 'codex', member } }, actor);
  let b = await make('page');
  b = await act(b, 'comment', { text: '/note 不进正文' }, 'client');
  b = await assign(await act(b, 'move', { status: 'todo' }), 'pc', 'feishu');
  assert.equal(b.runs[0].status, 'awaiting-start');
  let x = await make('page');
  x = await act(x, 'comment', { text: '来自其他客户端' }, 'client');
  x = await assign(await act(x, 'move', { status: 'todo' }), 'pc');
  const why = '外部来源的单不能在 pc 上跑，请改派到 VPS';
  assert.equal(x.status, 'blocked'); assert.equal(x.runs.length, 0); assert.equal(x.comments.at(-1).text, why);
  const [, needs] = await f.flow.handle('/board/needs', 'GET', new URLSearchParams(), null, 'console');
  assert.equal(needs.needs.find(row => row.id === x.id).why, why);
  x = await assign(x, 'worker');
  assert.equal(x.runs.length, 1); assert.match(x.runs[0].taint.why, /client/);
  const j = f.flow._t.jobs().find(j => j.id === x.runs[0].id);
  assert.match(j.prompt, /来自其他客户端/);
  // 模拟升级前的排队记录，父单通过看板回执补算，子单仅剩 parent。
  delete j.sourceChecked; delete j.taint; j.node = 'pc'; j.status = 'queued';
  const child = await f.create('pc', {});
  delete child.sourceChecked; child.parent = j.id;
  f.restart();
  for (const id of [j.id, child.id]) {
    const old = f.flow._t.jobs().find(k => k.id === id);
    assert.equal(old.status, 'failed'); assert.match(old.error, /外部来源的单不能派到没有沙箱的节点/);
  }
  assert.deepEqual((await f.flow.nodes.handle('pc', '/node/poll', { v: 1, running: [] })).jobs, []);
});

function vpsFixture(t) {
  // VPS 模块使用 POSIX 目录分隔符，宿主上的文件仍建在真实临时目录。
  const vpsFs = { ...fs, realpathSync: p => fs.realpathSync(p).split(path.sep).join('/') };
  const home = vpsFs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'taint-vps-')));
  const bin = path.join(home, '.local/bin'), cwd = path.join(home, 'project'), conf = path.join(home, 'conf');
  fs.mkdirSync(bin, { recursive: true }); fs.mkdirSync(cwd); fs.writeFileSync(path.join(bin, 'codex'), '');
  // 占住执行槽；只替换创建阶段的隔离探针，不在宿主机上启动执行者。
  const cp = require('node:child_process');
  const child = { ...cp, spawn(cmd, args, opts) {
    assert.equal(cmd, '/usr/bin/git');
    // Windows 上的 git 在宿主 PATH 里。
    return cp.spawn('git', args, { ...opts, env: process.env });
  }, execFile(cmd, args, opts, callback) {
    assert.equal(cmd, '/usr/bin/bwrap'); assert.equal(args.at(-1), '/bin/true'); callback(null, '');
  } };
  const file = require.resolve('../flow.js'), load = require('node:module').createRequire(file), mod = {};
  require('node:vm').compileFunction(fs.readFileSync(file, 'utf8'), ['require', 'module', '__dirname', '__filename'])(
    id => id === 'child_process' ? child : id === 'fs' ? vpsFs : load(id), mod, path.dirname(file), file);
  const f = mod.exports({ HOME: home, CONF_DIR: conf }, { noTimers: true, offlineExecutors: true });
  t.after(() => { f._t.saveNow(); fs.rmSync(home, { recursive: true, force: true }); });
  f._t.jobs().push(...['one','two'].map(id => ({ id, status: 'running' })));
  return { f, cwd: vpsFs.realpathSync(cwd), conf };
}

test('VPS create 接受各类外部正文并把原因记在运行上', async t => {
  const { f, cwd } = vpsFixture(t);
  for (const [label, fields, link, why] of cases) {
    const j = await f._t.create({ ...clean, ...fields, cwd }, link);
    assert.equal(j.node, 'vps', label); assert.equal(j.status, 'queued', label); assert.ok(j.taint.why.includes(why), label);
  }
});

test('保存外部模板、定时任务和流程后，窗口再运行仍然被拦', async t => {
  const f = await fixture(t), fields = { ...clean, node: 'pc', project: 'demo' };
  for (const [route, data] of [['templates', { name: '外部模板' }], ['schedules', { every_minutes: 30 }]]) {
    const [saved, item] = await f.post('/flow/' + route, { ...fields, ...data, action: 'save' }, 'client');
    assert.equal(saved, 200, item.error);
    const [code, result] = await f.post('/flow/' + route, { action: 'run', id: item.id });
    assert.equal(code, 400); assert.match(result.error, /没有沙箱的节点 pc：.*client。请改派到 VPS/);
  }
  const parent = await f.create('worker', { from: 'auto' });
  const def = { name: '带需求的流程', prompt: '检查项目', steps: [{ type: 'job', job: fields }] };
  const [ok, pipe] = await f.post('/flow/pipes', { ...def, action: 'save' }, 'client');
  assert.equal(ok, 200, pipe.error);
  for (const [route, action, why] of [
    ['pipes', { action: 'run', id: pipe.id, prompt: def.prompt }, 'client'],
    ['runs', { ...def, action: 'start', resendOf: parent.id }, '继承自 ' + parent.id],
  ]) {
    const [code, run] = await f.post('/flow/' + route, action);
    assert.equal(code, 200, run.error);
    const until = Date.now() + 5000;
    let result;
    do {
      [, result] = await f.flow.handle('/flow/runs', 'GET', new URLSearchParams({ id: run.id }), null, 'console');
      if (result.status === 'failed') break;
      await new Promise(resolve => setTimeout(resolve, 20));
    } while (Date.now() < until);
    assert.equal(result.status, 'failed', result.log);
    assert.match(result.why, /没有沙箱的节点 pc/); assert.ok(result.why.includes(why));
  }
  assert.ok(!f.flow._t.jobs().some(j => j.node === 'pc'));
});

test('自动返工和级联同时继承原单与审查意见', async t => {
  const f = await fixture(t);
  const review = await f.create('worker', { from: 'auto' });
  for (const cascade of [false, true]) {
    const p = await f.create('pc', { mode: 'write' });
    Object.assign(p, { files: [{ path: 'sample', st: 'M' }], status: 'awaiting', endedAt: Date.now(),
      autoRework: { state: 'pending', note: '审查意见', review: review.id, cascade } });
    if (cascade) {
      f.flow.cfg().verify[p.cwd] = p.verify = 'npm test';
      p.cascade = { target: 'heavy', upgrades: 0 };
      p.pick.level = 'light';
    }
    await f.flow._t.reworkTick(p);
    assert.equal(p.autoRework.state, 'failed', p.log);
    assert.match(p.log, new RegExp('没有沙箱的节点 pc：继承自 ' + review.id));
  }
});

test('升级补算旧 CI 唤醒并在签名之前持久化失败，普通唤醒仍可签', async t => {
  const f = await fixture(t), boardDir = path.join(f.conf, 'board');
  const gh = require('../board-github.js');
  const jobs = [];
  for (const prefix of ['', gh.githubPrefix]) {
    const job = await f.create('pc', {});
    delete job.sourceChecked;
    job.ticket = 'BD-' + (jobs.length + 1);
    jobs.push(job);
    const time = job.createdAt;
    const records = [
      { type: 'created', by: 'person', fields: { title: '任务', cwd: f.cwd, labels: [], source: 'page', status: 'todo', assignee: { kind: 'person' } } },
      { type: 'changed', by: 'system', wakeComments: [{ type: 'system', source: 'wake', target: 'executor',
        trigger: 'after', text: prefix + '唤醒（检查已结束）' }] },
    ];
    fs.mkdirSync(boardDir, { recursive: true });
    records.forEach((event, i) => fs.appendFileSync(path.join(boardDir, 'events.jsonl'),
      JSON.stringify({ v: 1, seq: 2 * jobs.length - 1 + i, t: time, id: job.ticket, ...event }) + '\n'));
  }
  f.restart();
  const saved = JSON.parse(fs.readFileSync(path.join(f.conf, 'flow/jobs.json'), 'utf8'));
  assert.equal(saved.find(j => j.id === jobs[0].id).status, 'awaiting-start');
  const denied = saved.find(j => j.id === jobs[1].id);
  assert.equal(denied.status, 'failed'); assert.match(denied.error, /没有沙箱的节点 pc：.*GitHub CI/);
});

test('GitHub 看板单自动派到 Windows 进待处理，改派 VPS 和合批均保留来源', async t => {
  const { f, cwd, conf } = vpsFixture(t);
  gitRepo(cwd, {}, { message: null });
  const boardDir = path.join(conf, 'board');
  fs.mkdirSync(boardDir, { recursive: true });
  fs.writeFileSync(path.join(boardDir, 'events.jsonl'), JSON.stringify({
    v: 1, seq: 1, t: Date.now(), type: 'created', by: 'github', id: 'BD-1',
    fields: { title: '外部标题', description: 'Issue 正文', source: 'github', importRepo: 'owner/repo',
      issue: { number: 34 }, status: 'triage', cwd, labels: [], assignee: { kind: 'person', who: '我' } },
  }) + '\n');
  const post = async (route, body) => {
    const [code, result] = await f.handle(route, 'POST', new URLSearchParams(), () => body, 'console');
    assert.equal(code, 200, result.error); return result;
  };
  await f.nodes.register(testWindow(conf)({ action: 'add', name: 'pc', id: 'pc' }));
  await f.nodes.handle('pc', '/node/hello', { ...hello, node: 'pc', platform: 'win32' });
  await post('/board/members', { action: 'create', executor: 'codex', name: '电脑', node: 'pc', project: 'demo' });
  const act = (version, action, more) => post('/board/ticket', { action, id: 'BD-1', ifVersion: version, ...more });
  const assigned = await act(1, 'assign', { assignee: { kind: 'executor', who: 'codex', member: '电脑' } });
  const blocked = await act(assigned.version, 'move', { status: 'todo' });
  assert.equal(blocked.runs.length, 0); assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.dispatchNeed, '外部来源的单不能在 pc 上跑，请改派到 VPS');
  const allowed = await act(blocked.version, 'assign', { assignee: { kind: 'executor', who: 'codex' } });
  assert.equal(allowed.runs.length, 1); assert.ok(!allowed.dispatchNeed);
  const original = f._t.jobs().find(j => j.id === allowed.runs[0].id);
  assert.equal(original.node, 'vps'); assert.match(original.taint.why, /看板单 BD-1 来自 GitHub Issue #34/);

  const fields = { ...clean, cwd, from: 'claude', mode: 'write', verify: 'node --test', batch: true };
  const one = await f._t.create(fields), two = await f._t.create({ ...fields, resendOf: original.id });
  one.batchUntil = two.batchUntil = Date.now() - 1;
  await f._t.batchTick();
  const merged = f._t.jobs().find(j => j.batchOf?.includes(two.id));
  assert.ok(merged.batchOf.includes(one.id)); assert.equal(merged.taint.why, '继承自 ' + two.id);
  await assert.rejects(f._t.create({ ...fields, node: 'pc', project: 'demo', resendOf: merged.id }), new RegExp('继承自 ' + merged.id));
});

test('外部返工提示只附给有沙箱的节点，并随该运行传给子单', async t => {
  const f = await fixture(t);
  const p = await f.create('worker', {});
  for (let i = 0; i < 2; i++) f.flow.ledger.rework(p, '外部审查记录', '审查', { why: '外部意见' });
  const linux = await f.create('worker', {});
  assert.match(linux.reworkHint, /外部审查记录/);
  assert.match(linux.taint.why, /附带的历史意见/);
  const win = await f.create('pc', {});
  assert.ok(!win.reworkHint); assert.equal(win.status, 'awaiting-start');
  await assert.rejects(f.create('pc', { parent: linux.id }), new RegExp('继承自 ' + linux.id));
});

test('验收闸门按入口决定，只拒绝没有验收的自动写单', async t => {
  const { f, cwd, conf } = vpsFixture(t);
  gitRepo(cwd, {}, { message: null });
  const fields = { ...clean, cwd, mode: 'write' };
  const create = (entry, more, link) => f._t.create({ ...fields, ...more }, { entry, ...link });
  // N1 ④：项目里有常见测试入口就直接当自动检查，不拦
  fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
  const auto = await create('mcp', { from: 'feishu', via: '飞书对话', parent: '随便填的' });
  assert.equal(auto.verify, 'npm test'); assert.equal(auto.verifySource, 'auto'); assert.ok(!auto.noVerify);
  // 只有不是常见入口的推荐（这里是 npm run build）时，闸门照旧
  fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ scripts: { build: 'tsc' } }));
  const post = (body, actor) => f.handle('/flow/jobs', 'POST', new URLSearchParams(), () => body, actor);
  const count = f._t.jobs().length;
  for (const entry of ['mcp', 'schedule'])
    await assert.rejects(create(entry, { from: 'feishu', via: '飞书对话', parent: '随便填的' }), /写单要先有验收.*推荐：npm run build/);
  assert.match(f._t.beatMod.state().verifyFirst.note, /已拦下/);
  assert.equal(f._t.jobs().length, count);
  assert.equal(fs.existsSync(path.join(conf, 'flow/ledger.jsonl')), false);
  for (const [actor, entry] of [['console', 'desktop'], ['mcp', 'feishu']]) {
    const [status, j] = await post({ ...fields, entry }, actor);
    assert.equal(status, 200, j.error); assert.equal(j.entry, entry); assert.equal(j.noVerify, true);
    assert.ok(j.verifyHint.some(h => h.cmd === 'npm run build'));
  }
  for (const more of [{ mode: 'read' }, { role: 'review' }, { verify: 'node --test' }])
    assert.ok(!(await create('mcp', more)).noVerify);
  const verified = await create('mcp', { verify: 'node --test' });
  assert.equal((await create('mcp', {}, { previous: verified })).verify, verified.verify);
  const previous = await create('desktop');
  assert.ok(!(await create('mcp', {}, { previous })).noVerify);
  // 流程「验收先行」写验收测试的那一环：不跑验收也放行，必须等你批准，风险里单列
  const tests = await create('mcp', { verify: '' }, { acceptTests: true });
  assert.equal(tests.acceptTests, true); assert.equal(tests.needsApproval, true); assert.ok(!tests.noVerify);
  assert.ok(f._t.assess({ ...tests, files: [{ st: 'A', path: 'test/a.test.js', add: 3, del: 0 }] }).some(x => /这是验收测试/.test(x)));
  assert.ok(!(await create('mcp', { verify: 'node --test' }, { acceptTests: true })).acceptTests, '带了验收命令就是普通写单');
  f.cfg().verify[cwd] = 'npm test';
  assert.equal((await create('mcp')).verifySource, 'saved');
  delete f.cfg().verify[cwd];
  const config = actor => f.handle('/flow/config', 'POST', new URLSearchParams(), () => ({ verify_first: false }), actor);
  assert.equal((await config('client'))[0], 403);
  assert.equal((await config('console'))[1].verifyFirst, false);
  const old = await create('mcp');
  assert.ok(!old.noVerify); assert.match(old.log, /推荐：npm run build/);
});

test('同时跑几个可在工作流设置里临时调高：1–6 之外拒绝，null 回到默认 2', async t => {
  const { f } = vpsFixture(t);
  const config = b => f.handle('/flow/config', 'POST', new URLSearchParams(), () => b, 'console');
  assert.equal((await config({}))[1].maxRun, 2);
  assert.equal((await config({ max_run: 4 }))[1].maxRun, 4);
  assert.equal(f.cfg().maxRun, 4);
  for (const v of [0, 7, 2.5, '3']) assert.equal((await config({ max_run: v }))[0], 400, String(v));
  assert.equal(f.cfg().maxRun, 4, '非法值不改原设置');
  assert.equal((await config({ max_run: null }))[1].maxRun, 2);
  assert.equal(f.cfg().maxRun, undefined);
});

test('看板自动开跑缺验收进待处理，补上目录验收能重新派出', async t => {
  const { f, cwd } = vpsFixture(t);
  gitRepo(cwd, {}, { message: null });
  const post = async (route, b) => {
    const [code, item] = await f.handle('/board/' + route, 'POST', new URLSearchParams(), () => b, 'console');
    assert.equal(code, 200, item.error); return item;
  };
  let board = await post('tickets', { title: '开跑', cwd, mode: 'write', ifVersion: 0,
    assignee: { kind: 'executor', who: 'codex' }, acceptance: '看文字通过' });
  const start = () => post('ticket', { action: 'move', status: 'todo', id: board.id, ifVersion: board.version });
  const act = (action, fields) => post('ticket', { action, id: board.id, ifVersion: board.version, ...fields });
  board = await act('move', { status: 'blocked' });
  board = await act('wait', { kind: 'reply', who: 'person', deadline: Date.now() + 600000 });
  board = await act('comment', { text: '/note 可以开跑了' });
  assert.ok(board.comments.some(c => c.source === 'wake' && c.target === 'executor'));
  assert.equal(board.status, 'blocked'); assert.match(board.dispatchNeed, /^写单要先有验收/);
  assert.equal(board.runs.length, 0); assert.ok(!f._t.jobs().some(j => j.ticket));
  const [, needs] = await f.handle('/board/needs', 'GET', new URLSearchParams(), null, 'console');
  assert.equal(needs.needs.find(n => n.id === board.id).why, board.dispatchNeed);
  f.cfg().verify[cwd] = 'node --test';
  board = await start();
  assert.equal(board.runs.length, 1); assert.equal(f._t.jobs().find(j => j.ticket).verify, 'node --test');
});

test('派单逐项核对 HEAD 里的锁，子单继承且不能被空数组清掉', async t => {
  const { f, cwd } = vpsFixture(t);
  const git = (...args) => require('node:child_process').execFileSync('git', args, { cwd, stdio: 'ignore' });
  gitRepo(cwd, { '验收/用例.js': '' }, { message: '验收', emailUser: 't' });
  fs.writeFileSync(path.join(cwd, '只在索引里'), '');
  git('add', '.');
  const create = (lock, previous) => f._t.create({ ...clean, cwd: path.join(cwd, '验收'), mode: 'write', lock, verify: 'true' },
    { entry: 'mcp', previous });
  for (const bad of [['没有'], ['只在索引里'], ['/验收'], ['C:/验收'], ['验收/../验收'], Array(21).fill('验收'), '验收'])
    await assert.rejects(create(bad), Array.isArray(bad) && ['没有', '只在索引里'].includes(bad[0]) ? /锁定的验收文件不存在：/ : /锁定/);
  const parent = await create(['验收/用例.js', '验收/']);
  assert.deepEqual(parent.lock, ['验收/用例.js', '验收']);
  assert.deepEqual((await create([], parent)).lock, parent.lock);
});
