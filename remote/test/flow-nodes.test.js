'use strict';
const { gitRepo } = require('./helpers/git-fixture.js');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const flow = require('../flow.js');
const registry = require('../flow-nodes.js');
const { testWindow } = require('./fixtures/window.js');
const { connect } = require('./fixtures/http-wire.js');
const { fixtureResult, fixtureApply, client } = require('./helpers/fake-node.js');
const { waitFor } = require('./helpers/wait-for.js');

const hello = { v: 1, node: 'worker', platform: 'linux', version: 'fake', concurrency: 1, requiresApproval: false,
  projects: [{ id: 'demo', label: '项目', path: '/display-only' }], executors: [{ id: 'cursor' }, { id: 'opencode' }] };
const poll = { v: 1, running: [] };
async function setup(t, options = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'node-control-')), conf = path.join(home, '.config', 'vpsc');
  const q = new URLSearchParams();
  const sign = testWindow(conf);
  let f;
  const restart = () => { f?._t.saveNow(); f = flow({ HOME: home, CONF_DIR: conf }, { noTimers: true, offlineExecutors: true, ...options }); };
  restart();
  // 事件日志是异步追加的：机器忙时可能在删除途中才落盘（ENOTEMPTY）。删不掉就等一下、重新列目录再删
  t.after(async () => {
    f._t.saveNow();
    await waitFor(() => {
      try { fs.rmSync(home, { recursive: true, force: true }); return true; } catch (e) {
        if (e.code !== 'ENOTEMPTY' && e.code !== 'EBUSY') throw e;
        return false;
      }
    }, { timeout: 5000, step: 50, message: '清理临时目录超时' });
  });
  const call = (route, b, source = 'console', query = q) => f.handle(route, b ? 'POST' : 'GET', query, () => b, source);
  const reg = (action, source) => call('/flow/nodes', sign({ id: 'worker', name: 'worker', action }), source);
  const [code, added] = await reg('add'); assert.equal(code, 200, added.error);
  const post = (route, b, wait) => f.nodes.handle('worker', '/node/' + route, b, wait);
  const job = b => call('/flow/jobs', { node: 'worker', project: 'demo', executor: 'cursor', prompt: '测试', model: 'demo',
    account: 'fixture', mode: 'write', pre_review: false, ...b });
  const create = async b => { const [status, data] = await job(b); assert.equal(status, 200, data.error); return data; };
  const detail = async id => (await call('/flow/job', null, 'mcp', new URLSearchParams({ id })))[1];
  const action = (id, act, fields) => call('/flow/action', act === 'approve' ? sign({ action: act, id, ...fields }) : { action: act, id, ...fields });
  return { conf, home, sign, token: added.token, reg, restart, call, post, create, job, action, detail, get f() { return f; } };
}
function transport(a) {
  const server = require('./fixtures/agent-http.js').agentServer(a);
  return token => client('http://test', token, { createConnection: () => connect(server) });
}
test('非字符串差异错误回执被拒；超长报错入口截短后立即结清原请求并脱敏', async t => {
  const a = await setup(t);
  const send = transport(a)(a.token);
  await send('hello', { ...hello, viewCheck: true });
  const view = a.f.nodes.view({ node: 'worker', project: 'demo' }, 'work');
  const settled = assert.rejects(view, { message: '项目查看失败 请重试' });
  const [{ id }] = (await a.post('poll', poll)).viewChecks;
  await assert.rejects(a.post('view-check', { id, ok: false, error: ['伪装'] }), /error 字段无效/);
  // 不截短时 20 万个残缺括号进 sanitizeError 要卡几分钟；截到 8000 字并丢掉开头半截后只剩真正的报错
  const started = Date.now();
  const long = '{'.repeat(200000) + '\n项目查看失败 {"内部":"内容"} 请重试';
  assert.deepEqual(await send('view-check', { id, ok: false, error: long }), { ok: true });
  await settled;
  assert.ok(Date.now() - started < 10000);
});
test('登记、签名绑定节点名，令牌权限、撤销和专用 HTTP 身份', async t => {
  const a = await setup(t);
  assert.equal(a.token.length, 64);
  const leaked = await a.job({ prompt: a.token });
  assert.equal(leaked[0], 400);
  assert.ok(!JSON.stringify(leaked).includes(a.token));
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(a.conf, 'nodes/worker.token')).mode & 0o777, 0o600);
  for (const b of [{ action: 'remove', name: 'worker' }, { ...a.sign({ action: 'remove', id: 'other' }), name: 'worker' }])
    assert.equal((await a.call('/flow/nodes', b))[0], 403);
  assert.equal((await a.reg('remove', 'mcp'))[0], 403);
  assert.equal((await a.reg('add'))[0], 400);
  const cli = transport(a);
  for (const token of ['main', 'mcp']) await assert.rejects(cli(token)('hello', hello), { status: 403 });
  const send = cli(a.token);
  await assert.rejects(send('../flow/jobs', {}), { status: 403 });
  assert.equal((await send('hello', hello)).leaseMs, 90000);
  const [code, data] = await a.call('/flow/nodes', null, 'mcp');
  assert.equal(code, 200); assert.deepEqual(data.list.map(n => n.name), ['vps','worker']);
  assert.ok(!JSON.stringify(data).includes(a.token));
  await assert.rejects(send('hello', { ...hello, node: 'other' }), { status: 403 });
  await assert.rejects(send('hello', { ...hello, version: a.token }), { status: 400 });
  await assert.rejects(send('result', { patch: 'x'.repeat(32 << 20) }), { status: 400 });
  assert.equal((await a.reg('remove'))[0], 200);
  await assert.rejects(send('hello', hello), { status: 401 });
  for (const file of fs.readdirSync(path.join(a.conf, 'flow')))
    assert.ok(!fs.readFileSync(path.join(a.conf, 'flow', file)).includes(Buffer.from(a.token)));
});
test('长轮询被建单唤醒，事件、指纹核对、重复交付、批准合入真实克隆', async t => {
  const a = await setup(t);
  const send = transport(a)(a.token);
  await send('hello', hello);
  let waiting; const ready = new Promise(resolve => { waiting = resolve; });
  const response = a.post('poll', poll, (subscribe, ms) => new Promise(resolve => {
    assert.equal(ms, 25000); subscribe(resolve); waiting();
  }));
  await ready;
  const j = await a.create({ subdir: 'src' });
  const [spec] = (await response).jobs;
  assert.equal(spec.id, j.id); assert.equal(spec.account, 'fixture'); assert.equal(spec.subdir, 'src');
  assert.match(spec.prompt, /工作流规则/); assert.equal(j.cwd, 'node:worker/demo');
  const items = [{ kind: 'status', status: 'running' }, { kind: 'log', text: '测试克隆已准备' },
    { kind: 'tok', tok: { in: 50, out: 4 } }, { kind: 'sid', sid: 'abc' }, { kind: 'answer', text: '进展' }];
  await send('events', { v: 1, id: j.id, attempt: 1, items: items.map(i => ({ ...i, at: 1 })) });
  assert.match((await a.detail(j.id)).log, /测试克隆已准备/);
  const r = fixtureResult(spec);
  await assert.rejects(send('result', { ...r, sha256: 'a'.repeat(64) }), { status: 400 });
  assert.equal((await a.detail(j.id)).status, 'running');
  for (const b of [{ ...r, attempt: 2 }, { ...r, id: 'other' }]) await assert.rejects(send('result', b), { status: 409 });
  const replies = await Promise.all([send('result', r), send('result', r)]);
  assert.equal(replies.filter(b => b.dup).length, 1);
  let d = await a.detail(j.id);
  assert.equal(d.status, 'awaiting'); assert.equal(d.sha256, r.sha256); assert.ok(d.patch.includes('board-6'));
  const [code, approved] = await a.action(j.id, 'approve', { sha256: r.sha256, commit: '验证节点合入' });
  assert.equal(code, 200, approved.error); assert.equal(approved.status, 'applying');
  a.restart(); await a.post('hello', hello);
  const apply = (await send('poll', poll)).apply[0];
  assert.equal(apply.project, 'demo'); assert.equal(apply.commitMsg, '验证节点合入'); assert.equal(apply.patch, r.patch);
  const origin = path.join(a.home, 'origin'), repo = path.join(a.home, 'clone');
  const runGit = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: ['ignore','pipe','pipe'], encoding: 'utf8' }).trim();
  const git = (...args) => runGit(repo, ...args);
  gitRepo(origin, {}, { name: 'fixture' });
  runGit(a.home, 'clone', '-q', origin, repo);
  const applied = fixtureApply(apply, repo);
  assert.equal(applied.ok, true); assert.equal(applied.commit, git('rev-parse','HEAD'));
  assert.deepEqual(fixtureApply(apply, repo), applied);
  assert.equal(runGit(origin, 'rev-list', '--count', 'HEAD'), '1');
  await send('applied', applied);
  d = await a.detail(j.id); assert.equal(d.status, 'applied'); assert.equal(d.commit, applied.commit);
  assert.equal((await send('result', r)).dup, true);
  const revert = await a.action(j.id, 'revert'); assert.equal(revert[0], 403); assert.match(revert[1].error, /窗口请求缺少签名/);
  assert.equal(fs.readFileSync(path.join(a.conf,'flow','usage.jsonl'), 'utf8').trim().split('\n').filter(l => !/"kind":"(decide|suggest)"/.test(l)).length, 1);
});
test('并发、重启对账、过期重派、离线排队和心跳、项目撤下与第 3 次失联', async t => {
  let at = Date.now(); t.mock.method(Date, 'now', () => at);
  const a = await setup(t); await a.post('hello', hello);
  const j = await a.create(), second = await a.create();
  assert.equal((await a.post('poll', poll)).jobs.length, 1);
  const running = [{ id: j.id, attempt: 1 }];
  assert.deepEqual((await a.post('poll', { v: 1, running })).jobs, []);
  a.restart(); assert.equal((await a.detail(j.id)).status, 'preparing');
  await a.post('poll', { v: 1, running });
  assert.equal((await a.detail(j.id)).attempt, 1);
  at += 90001; await a.f.nodes.tick();
  assert.equal((await a.detail(j.id)).attempt, 2); assert.equal((await a.detail(j.id)).status, 'queued');
  await assert.rejects(a.post('result', { v: 1, ...running[0], status: 'ok', rounds: 1, verifies: [], files: [], answer: '迟到' }), { status: 409 });
  const offline = await a.create(); assert.equal(offline.status, 'queued');
  at += 600001; await a.f.nodes.tick(); await a.f.nodes.tick();
  assert.match(a.f._t.beatProblems().find(b => b.id === 'nodes').why, /3 张单在等/);
  assert.equal((await a.detail(offline.id)).log.match(/等节点 worker 上线/g).length, 1);
  await a.post('hello', hello);
  assert.equal((await a.post('poll', poll)).jobs[0].attempt, 2);
  a.restart(); await a.post('hello', hello);
  assert.equal((await a.post('poll', poll)).jobs[0].attempt, 3);
  at += 90001; await a.f.nodes.tick();
  assert.equal((await a.detail(j.id)).status, 'failed'); assert.match((await a.detail(j.id)).error, /失联次数太多/);
  await a.post('hello', { ...hello, projects: [] });
  assert.match((await a.detail(second.id)).error, /节点 worker 上已没有项目 demo/);
  await a.f.nodes.tick(); assert.equal(a.f._t.beatProblems().some(b => b.id === 'nodes'), false);
});
test('派单校验、远程取消、失败带半截补丁和冲突回执', async t => {
  const a = await setup(t); await a.post('hello', hello);
  for (const [b, re] of [[{node:'missing'},/node/],[{project:'bad'},/project/],[{executor:'grok'},/executor/],
    [{executor:'opencode',model:'vpsc/group/mid'},/网关/],[{subdir:'..\\secret'},/subdir/]]) {
    const [code, r] = await a.job(b); assert.equal(code, 400); assert.match(r.error, re);
  }
  const j = await a.create(), [spec] = (await a.post('poll', poll)).jobs;
  await a.action(j.id, 'cancel');
  const { cancel } = await a.post('poll', { v: 1, running: [{ id: j.id, attempt: 1 }] });
  assert.deepEqual(cancel, [{ id: j.id, attempt: 1 }]);
  await assert.rejects(a.post('result', fixtureResult(spec)), { status: 409 });
  await a.post('result', { v: 1, id: j.id, attempt: 1, status: 'cancelled', answer: '', rounds: 1, files: [], verifies: [] });
  assert.equal((await a.detail(j.id)).status, 'cancelled');
  const next = await a.create({ verify: 'test' });
  const r = fixtureResult((await a.post('poll', poll)).jobs[0]);
  r.verifies = [{ code: 1, at: 1, out: '测试失败' }];
  await a.post('result', { ...r, status: 'failed', error: '执行中断' });
  assert.match((await a.detail(next.id)).log, /半截改动已存成补丁/);
  const clean = await a.create({ verify: 'true', save_verify: true });
  const ok = fixtureResult((await a.post('poll', poll)).jobs[0]);
  ok.verifies = [{ code: 0, out: 'ok', at: 1 }];
  await a.post('result', ok);
  assert.equal((await a.detail(clean.id)).status, 'applying');
  assert.equal((await a.post('poll', poll)).apply[0].id, clean.id);
  await a.post('applied', { v: 1, id: clean.id, attempt: 1, ok: false, conflict: true, error: '冲突' });
  assert.equal((await a.detail(clean.id)).status, 'conflict');
  assert.equal(registry.remote(clean), true);
});
test('看板队员派远程单，join 排队续做并带回上次补丁，账本按验收轮次记返工', { skip: process.platform === 'win32' && '看板建单依赖 Linux 控制面的项目路径检查' }, async t => {
  const a = await setup(t); await a.post('hello', hello);
  const member = { action: 'create', name: '甲', executor: 'cursor', node: 'worker', project: 'demo', model: 'demo' };
  assert.equal((await a.call('/board/members', member, 'mcp'))[0], 403);
  assert.equal((await a.call('/board/members', member))[0], 200);
  const repo = path.join(a.home, 'board'); fs.mkdirSync(repo);
  let [code, ticket] = await a.call('/board/tickets', { title: '修改', cwd: repo, mode: 'write', verify: 'node --test', ifVersion: 0 });
  assert.equal(code, 200, ticket.error);
  const act = async (action, fields) => {
    [code, ticket] = await a.call('/board/ticket', { id: ticket.id, ifVersion: ticket.version, action, ...fields });
    assert.equal(code, 200, ticket.error);
  };
  await act('move', { status: 'todo' });
  await act('assign', { assignee: { kind: 'executor', who: 'cursor', member: '甲' } });
  const spec = (await a.post('poll', poll)).jobs[0]; assert.equal(spec.project, 'demo');
  await act('comment', { text: '补一条边界测试', trigger: 'join' });
  const initial = a.f._t.jobs()[0]; assert.equal(initial.joinOpen, false); assert.equal(initial.joinInbox, undefined);
  const r = fixtureResult(spec); r.rounds = 2; r.verifies = [{ code: 1, out: '漏测边界', at: 1 }, { code: 0, out: 'ok', at: 2 }];
  await a.post('result', r);
  await a.post('result', r);
  const [, updated] = await a.call('/board/ticket', null, 'console', new URLSearchParams({id: ticket.id}));
  assert.equal(updated.runs.length, 2);
  const follow = (await a.post('poll', poll)).jobs[0];
  assert.equal(follow.project, 'demo'); assert.match(follow.prompt, /补一条边界测试/);
  assert.equal(follow.carry.sha256, r.sha256);
  const rows = fs.readFileSync(path.join(a.conf,'flow/ledger.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(rows.filter(row => row.kind === 'rework').length, 1);
});
test('按实际节点平台和返工前文件筛教训，真正附上的编号能收到验收反馈', async t => {
  const a = await setup(t); await a.post('hello', hello);
  const repo = 'node:worker/demo';
  const [code, note] = await a.call('/flow/lessons', { action: 'add', repo, text: '只给微软系统的路径提示', scope: { platform: 'win32' } }, 'mcp');
  assert.equal(code, 200, note.error);
  const mod = a.f._t.lessons();
  const [rc, css] = await a.call('/flow/act', { action: 'lessons', args: { action: 'add', repo,
    text: '调颜色时检查网页对比度', scope: { exts: ['.css'] } } }, 'mcp');
  assert.equal(rc, 200, css.error);
  assert.deepEqual(mod.list(repo).find(x => x.id === css.id).scope.exts, ['.css']);
  const txt = mod.note(repo, { text: '纯文本保留结尾换行', scope: { exts: ['.txt'] } });
  const j = await a.create({ verify: 'check' });
  const [first] = (await a.post('poll', poll)).jobs;
  assert.doesNotMatch(first.prompt, /微软系统/);
  assert.match(first.prompt, /网页对比度/);
  assert.ok(mod.list(repo).every(x => !x.lastShown));
  const result = fixtureResult(first);
  result.rounds = 2;
  result.verifies = [{ code: 1, out: 'not ok 1 - 文本丢了末行\n  at /home/demo/test', at: 1 }, { code: 0, out: 'ok', at: 2 }];
  await a.post('result', result);
  const unreviewed = mod.list(repo).find(x => x.id === css.id);
  assert.ok(unreviewed.lastShown);
  assert.deepEqual([unreviewed.shown, unreviewed.ok, unreviewed.conf], [undefined, undefined, 0.5]);
  assert.equal(mod.list(repo).find(x => x.id === note.id).lastShown, undefined);
  const v = mod.list(repo).find(x => x.kind === 'verify');
  assert.deepEqual(v.scope, { exts: ['.txt'], dirs: [], platform: '' });
  const [status, rework] = await a.action(j.id, 'rework', { note: '再润色一下' });
  assert.equal(status, 200, rework.error);
  const [spec] = (await a.post('poll', poll)).jobs;
  assert.match(spec.prompt, /纯文本保留结尾换行/);
  assert.doesNotMatch(spec.prompt, /微软系统|网页对比度|把握/);
  const ids = a.f._t.jobs().find(x => x.id === rework.id).mech.lesIds;
  assert.deepEqual(ids, [txt.id, v.id]);
  assert.ok(!ids.includes(css.id) && !ids.includes(note.id));
  const ok = fixtureResult(spec);
  ok.verifies = [{ code: 0, out: 'ok', at: 1 }];
  await a.post('result', ok);
  const after = mod.list(repo).find(x => x.id === v.id);
  assert.deepEqual([after.ok, after.shown, after.conf], [1, 1, 0.65]);
});

test('验收没过又改好了记一条验收教训（单内几轮或返工单转过），环境类失败不记', async t => {
  const a = await setup(t); await a.post('hello', hello);
  const lessons = () => { try { return Object.values(JSON.parse(fs.readFileSync(path.join(a.conf, 'flow/lessons.json')))).flat(); } catch { return []; } };
  const run = async (verifies, fields = {}) => {
    const j = fields.id ? { id: fields.id } : await a.create({ verify: 'check', ...fields });
    const spec = (await a.post('poll', poll)).jobs.find(s => s.id === j.id);
    const r = fixtureResult(spec); r.rounds = verifies.length; r.verifies = verifies.map((v, i) => ({ at: i + 1, out: '', ...v }));
    await a.post('result', r);
    return a.detail(j.id);
  };
  await run([{ code: 1, out: 'not ok 1 - 空值时返回默认值\n# fail 1' }, { code: 0, out: 'ok' }]);
  let rows = lessons();
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].kind, rows[0].cmd], ['verify', 'check']);
  // 没有轻量模型：退回「挂在哪 + 修好那轮改了哪些文件」，按挂在哪比对合并
  assert.match(rows[0].text, /^验收「check」曾挂在：not ok 1 - 空值时返回默认值；修好时改了 \S+$/);
  assert.deepEqual([rows[0].by, rows[0].key], ['raw', '验收「check」曾挂在：not ok 1 - 空值时返回默认值']);
  // 连不上、命令不存在、超时：不是代码该吸取的
  await run([{ code: 1, out: 'Error: connect ECONNREFUSED 127.0.0.1:5432' }, { code: 0 }]);
  await run([{ code: 127, out: 'check: not found' }, { code: 0 }]);
  await run([{ code: 1, timeout: true, out: 'killed' }, { code: 0 }]);
  assert.equal(lessons().length, 1);
  // 跨单：上一单验收挂了，按意见返工的下一单验收过了
  const failed = await run([{ code: 1, out: 'not ok 3 - 日期跨月算错' }]);
  assert.equal(lessons().length, 1);
  const [code, n] = await a.action(failed.id, 'rework', { note: '修日期' }); assert.equal(code, 200, n.error);
  assert.match(a.f._t.jobs().find(x => x.id === n.id).prompt, /修日期[\s\S]*教训：根因是/);
  await run([{ code: 0, out: 'ok' }], { id: n.id });
  rows = lessons();
  assert.equal(rows.length, 2); assert.match(rows[1].text, /日期跨月算错/); assert.equal(rows[1].src, failed.id);
  // 再派一单：派单说明里附上了相关的验收教训，记下附了哪几条；首轮一次就过 → 那几条 ok +1
  const before = lessons()[0].ok || 0;
  const again = await a.create({ verify: 'check', prompt: '空值时返回默认值那段再改改' });
  const spec = (await a.post('poll', poll)).jobs.find(s => s.id === again.id);
  assert.match(spec.prompt, /验收没过、后来改好的地方[\s\S]*空值时返回默认值/);
  const r = fixtureResult(spec); r.verifies = [{ code: 0, out: 'ok', at: 1 }];
  await a.post('result', r);
  assert.equal(lessons()[0].ok, before + 1);
  // 主控看规则候选时带上「提醒过还犯」的
  const [code2, cand] = await a.call('/flow/rules', null, 'mcp', new URLSearchParams({ action: 'candidates' }));
  assert.equal(code2, 200, cand.error); assert.ok(Array.isArray(cand.stubborn));
});
test('验收教训交轻量模型只看窄证据核对改写，判不成立 / 提到证据外的名字就留原样', async t => {
  const seen = [], replies = [];
  const fake = async (text, signal, { textKind } = {}) => {
    if (textKind !== 'lesson') return '';
    seen.push(text);
    return replies.shift() || '';
  };
  const a = await setup(t, { textProviders: { deepseek: fake } }); await a.post('hello', hello);
  const lessons = () => { try { return Object.values(JSON.parse(fs.readFileSync(path.join(a.conf, 'flow/lessons.json')))).flat(); } catch { return []; } };
  const settle = async (want) => { for (let i = 0; i < 100 && !(await want()); i++) await new Promise(r => setTimeout(r, 20)); };
  const run = async (fail, answer) => {
    const j = await a.create({ verify: 'check', prompt: '改一下 ' + fail });
    const spec = (await a.post('poll', poll)).jobs.find(s => s.id === j.id);
    const r = fixtureResult(spec); r.rounds = 2; r.answer = answer;
    r.verifies = [{ code: 1, at: 1, out: 'not ok 1 - ' + fail }, { code: 0, at: 2, out: 'ok' }];
    await a.post('result', r);
    return j;
  };
  replies.push('空值分支漏了：以后改返回值先补空值时返回默认值的用例');
  const j1 = await run('空值时返回默认值', '改好了。\n教训：根因是空值没判断；以后先补空值分支\n提交信息：修复空值');
  await settle(() => lessons()[0]?.by === 'model');
  let [row] = lessons();
  assert.deepEqual([row.by, row.text], ['model', '空值分支漏了：以后改返回值先补空值时返回默认值的用例']);
  assert.equal(row.key, '验收「check」曾挂在：not ok 1 - 空值时返回默认值');
  // 只给窄证据：挂掉的行、修好那轮的补丁、执行者那句；不给任务说明
  assert.match(seen[0], /挂掉的行：not ok 1 - 空值时返回默认值/);
  assert.match(seen[0], /执行者说的教训：根因是空值没判断；以后先补空值分支/);
  assert.match(seen[0], /补丁节选：\n[\s\S]*diff --git/);
  assert.doesNotMatch(seen[0], /改一下/);
  assert.match((await a.detail(j1.id)).log, /验收教训已由轻量模型核对改写/);
  assert.deepEqual(row.ev, [{ fail: 'not ok 1 - 空值时返回默认值', files: [row.files[0]], said: '根因是空值没判断；以后先补空值分支' }]);
  // 同一处又挂（附上了还犯，也是第 2 次）：按原文比对并进旧条目，拿留底的证据和这次的一起重新提炼
  replies.push('空值分支两次都漏：以后改返回值先补空值时返回默认值的用例');
  const j1b = await run('空值时返回默认值', '再改好\n教训：根因是默认值写在了分支外');
  await settle(async () => /重新提炼/.test((await a.detail(j1b.id)).log));
  [row] = lessons();
  assert.equal(lessons().length, 1); assert.deepEqual([row.n, row.recur, row.ev.length, row.text], [2, 1, 2, '空值分支两次都漏：以后改返回值先补空值时返回默认值的用例']);
  assert.match(seen[1], /之前几次的证据：\n第 1 次：挂在 not ok 1 - 空值时返回默认值；改了 \S+；执行者说：根因是空值没判断；以后先补空值分支\n现在记的说法：空值分支漏了/);
  assert.match(seen[1], /这一次的证据：[\s\S]*执行者说的教训：根因是默认值写在了分支外/);
  // 留底最多 3 份；重新提炼没过核对就保持现在的说法
  replies.push('`noSuchThing` 要注意');
  const j1c = await run('空值时返回默认值', '三改');
  await settle(async () => /保持现在的说法/.test((await a.detail(j1c.id)).log));
  replies.push('`noSuchThing` 要注意');
  const j1d = await run('空值时返回默认值', '四改');
  await settle(async () => /保持现在的说法/.test((await a.detail(j1d.id)).log));
  [row] = lessons();
  assert.deepEqual([row.n, row.ev.length, row.by], [4, 3, 'model']); assert.match(row.text, /两次都漏/);
  const used = seen.length;
  // 判不成立、提到证据里没有的文件 → 留原样
  replies.push('不成立', '以后改 `lib/nowhere.js` 前先跑一遍');
  const j2 = await run('日期跨月算错', '改好了');
  const j3 = await run('金额四舍五入少一分', '改好了');
  for (const [j, why] of [[j2, /按原样留（模型判不成立）/], [j3, /按原样留（提到了证据里没有的「lib\/nowhere\.js」）/]]) {
    await settle(async () => why.test((await a.detail(j.id)).log));
    assert.match((await a.detail(j.id)).log, why);
  }
  for (const r of lessons().slice(1)) assert.equal(r.by, 'raw');
  assert.match(seen[used], /执行者说的教训：（没写）回复末尾：改好了/);
});
test('节点上报的模型参与级联和同节点预审，合入请求跨离线等候', async t => {
  const a = await setup(t);
  await a.post('hello', { ...hello, executors: [{ id: 'cursor', models: ['mini','standard'] }, { id: 'codex' }] });
  a.f.cfg().verify['node:worker/demo'] = 'check';
  const j = await a.create({ model: '', needs_approval: false });
  const first = (await a.post('poll', poll)).jobs[0];
  assert.equal(first.model, 'mini');
  const r = fixtureResult(first); r.verifies = [{ code: 1, at: 1, out: '缺少边界' }];
  await a.post('result', r);
  assert.equal((await a.detail(j.id)).status, 'rejected');
  const second = (await a.post('poll', poll)).jobs[0];
  assert.equal(second.model, 'standard'); assert.equal(second.carry.sha256, r.sha256); assert.match(second.prompt, /缺少边界/);
  const fixed = fixtureResult(second); fixed.verifies = [{ code: 0, at: 2, out: '' }]; await a.post('result', fixed);
  const [code, reviewTarget] = await a.call('/flow/jobs', {
    node: 'worker', project: 'demo', executor: 'cursor', model: 'standard', prompt: '预审路径', mode: 'write',
    needs_approval: true, batch: false
  }, 'mcp');
  assert.equal(code, 200);
  const targetResult = fixtureResult((await a.post('poll', poll)).jobs[0]); await a.post('result', targetResult);
  const review = (await a.post('poll', poll)).jobs[0];
  assert.equal(review.executor, 'codex'); assert.equal(review.project, 'demo'); assert.match(review.prompt, /diff --git/);
  await a.post('result', { v: 1, id: review.id, attempt: review.attempt, status: 'ok', answer: '结论：通过', rounds: 1, files: [], verifies: [] });
  assert.equal(a.f._t.jobs().find(j => j.id === reviewTarget.id).review.verdict, '通过');
  await a.reg('remove');
  const [, queuedApply] = await a.action(reviewTarget.id, 'approve', { sha256: targetResult.sha256 });
  assert.equal(queuedApply.status, 'applying');
  await a.f.nodes.tick(); assert.equal((await a.detail(reviewTarget.id)).status, 'applying');
  await a.reg('add'); await a.post('hello', hello);
  const [apply] = (await a.post('poll', poll)).apply;
  await a.post('applied', { v: 1, id: apply.id, attempt: apply.attempt, ok: true, commit: 'b'.repeat(40) });
  assert.equal((await a.detail(reviewTarget.id)).status, 'applied');
});
test('预审换一家：反重力 / Claude 进名单，作者不审自己，没有别家就转人工', async t => {
  for (const [author, others, want] of [['agy', ['codex'], 'codex'], ['codex', ['agy'], 'agy'], ['claude', ['agy'], 'agy'], ['agy', ['claude'], 'claude'], ['agy', [], undefined]]) {
    const a = await setup(t);
    await a.post('hello', { ...hello, executors: [author, ...others].map(id => ({ id })) });
    // 入口是主控（mcp）才有自动预审
    const [code, j] = await a.call('/flow/jobs', { node: 'worker', project: 'demo', executor: author, prompt: '测试', mode: 'write', verify: 'node --test', batch: false, needs_approval: true }, 'mcp');
    assert.equal(code, 200, j.error);
    await a.post('result', fixtureResult((await a.post('poll', poll)).jobs[0]));
    const job = a.f._t.jobs().find(x => x.id === j.id);
    assert.equal(a.f._t.jobs().find(x => x.reviewOf === j.id)?.executor, want, author);
    assert.equal(job.status, 'awaiting');
    if (!want) assert.match(job.reviewRisk, /作者不审自己/);
  }
});
test('定时写单：重启到点、人工触发都沿用反重力主控限制并实际派出第三家终审', async t => {
  for (const trigger of ['clock', 'manual', 'manual-agy']) {
    const a = await setup(t);
    const helloThree = { ...hello, executors: ['codex', 'opencode', 'agy'].map(id => ({ id })) };
    await a.post('hello', helloThree);
    const save = { action: 'save', node: 'worker', project: 'demo', executor: 'codex', prompt: '检查并修复',
      mode: 'write', verify: 'node --test', every_minutes: 15, needs_approval: false };
    const existing = trigger !== 'manual-agy';
    const [code, saved] = await a.call('/flow/schedules', { ...save, ...(existing && { via: '反重力' }) }, existing ? 'mcp' : 'console');
    assert.equal(code, 200, saved.error);
    a.restart();
    await a.post('hello', helloThree);
    const [s] = a.f._t.scheds();
    assert.equal(s.via || '', existing ? '反重力' : '');
    if (trigger === 'clock') {
      s.next = Date.now() - 1;
      await a.f._t.tick();
    } else {
      const [rc, r] = await a.call('/flow/schedules', { action: 'run', id: s.id, via: existing ? 'Claude' : '反重力' }, 'mcp');
      assert.equal(rc, 200, r.error);
      assert.equal(s.via || '', existing ? '反重力' : '');
    }
    const j = a.f._t.jobs().find(x => x.id === s.lastJob);
    assert.ok(j, s.note);
    assert.equal(j.from, 'schedule');
    assert.equal(j.via, '反重力');
    assert.equal(j.needsApproval, true);
    assert.equal(j.finalWant, true);
    await a.post('result', fixtureResult((await a.post('poll', poll)).jobs[0]));
    const [pre] = (await a.post('poll', poll)).jobs;
    assert.equal(pre.executor, 'opencode');
    await a.post('result', { v: 1, id: pre.id, attempt: pre.attempt, status: 'ok', answer: '结论：通过', rounds: 1, files: [], verifies: [] });
    const [final] = (await a.post('poll', poll)).jobs;
    assert.equal(final.executor, 'agy');
    assert.equal(j.final.id, final.id);
    assert.equal(j.status, 'awaiting');
  }
});

test('终审：反重力当主控的写单，预审后再换第三家，不能自己点批准', async t => {
  const answer = (spec, text) => ({ v: 1, id: spec.id, attempt: spec.attempt, status: 'ok', answer: text, rounds: 1, files: [], verifies: [] });
  for (const [execs, finalAnswer, risk] of [
    [['codex', 'opencode', 'agy'], '结论：通过', null],
    [['codex', 'opencode', 'agy'], '漏了边界\n结论：不通过', /终审不通过/],
    [['codex', 'opencode'], '', /没有第三家/],
  ]) {
    const a = await setup(t);
    await a.post('hello', { ...hello, executors: execs.map(id => ({ id })) });
    const body = { node: 'worker', project: 'demo', executor: 'codex', prompt: '测试', mode: 'write', verify: 'node --test', pre_review: false, via: '反重力' };
    const [code, j] = await a.call('/flow/jobs', body, 'mcp');
    assert.equal(code, 200, j.error);
    const get = () => a.f._t.jobs().find(x => x.id === j.id);
    assert.equal(get().needsApproval, true); assert.equal(get().finalWant, true); assert.equal(get().preReview, undefined);
    const result = fixtureResult((await a.post('poll', poll)).jobs[0]);
    await a.post('result', result);
    const pre = (await a.post('poll', poll)).jobs[0];
    assert.equal(pre.executor, 'opencode');
    await a.post('result', answer(pre, '结论：通过'));
    const fin = (await a.post('poll', poll)).jobs[0];
    if (finalAnswer) {
      assert.equal(fin.executor, 'agy'); assert.match(fin.prompt, /diff --git/);
      await a.post('result', answer(fin, finalAnswer));
      if (finalAnswer.endsWith('不通过')) {
        const { events } = JSON.parse(fs.readFileSync(path.join(a.conf, 'flow/rules.json')));
        assert.deepEqual(events.map(e => [e.kind,e.repo,e.job,e.reason]), [['review','worker:demo',j.id,'漏了边界']]);
      }
      assert.equal(get().final.verdict, finalAnswer.endsWith('不通过') ? '不通过' : '通过');
    } else assert.equal(fin, undefined);
    assert.equal(get().status, 'awaiting');
    if (risk) assert.match(get().reviewRisk, risk); else assert.equal(get().reviewRisk, undefined);
    const [, detail] = await a.call('/flow/job', null, 'mcp', new URLSearchParams({ id: j.id }));
    assert.equal(detail.review.verdict, '通过'); assert.equal(detail.finalWant, true);
    const [no, err] = await a.call('/flow/action', { action: 'approve', id: j.id, sha256: result.sha256, via: '反重力' }, 'mcp');
    assert.equal(no, 403); assert.match(err.error, /反重力当主控时不能点批准/);
    assert.equal(get().status, 'awaiting');
  }
});
test('终审按单打开：Claude 派的写单默认没有，final_review 打开后要你批准', async t => {
  const a = await setup(t);
  await a.post('hello', { ...hello, executors: ['codex', 'opencode', 'agy'].map(id => ({ id })) });
  const make = async extra => {
    const [code, j] = await a.call('/flow/jobs', { node: 'worker', project: 'demo', executor: 'codex', prompt: '测试', mode: 'write', verify: 'node --test', batch: false, via: 'Claude 终端 / 工作台', ...extra }, 'mcp');
    assert.equal(code, 200, j.error);
    return a.f._t.jobs().find(x => x.id === j.id);
  };
  const plain = await make({}), want = await make({ final_review: true });
  assert.deepEqual([plain.finalWant, plain.needsApproval, plain.noBatch], [undefined, false, true]);
  assert.deepEqual([want.finalWant, want.needsApproval, want.noBatch], [true, true, true]);
});
test('合入等候期间取消，回执和失联都能收尾，原补丁和用量保留', async t => {
  let at = Date.now(); t.mock.method(Date, 'now', () => at);
  const a = await setup(t); await a.post('hello', hello);
  for (const ack of [true, false]) {
    const j = await a.create(), spec = (await a.post('poll', poll)).jobs[0], r = fixtureResult(spec);
    await a.post('result', r); await a.action(j.id, 'approve', { sha256: r.sha256 }); await a.action(j.id, 'cancel');
    const batch = await a.post('poll', poll); assert.equal(batch.apply.length, 0); assert.equal(batch.cancel[0].id, j.id);
    if (ack) {
      const cancel = { ...batch.cancel[0], v: 1, status: 'cancelled', rounds: 0, answer: '', verifies: [], files: [] };
      await a.post('result', cancel); assert.ok((await a.post('result', cancel)).dup);
    } else { at += 90001; await a.f.nodes.tick(); }
    const d = await a.detail(j.id);
    assert.equal(d.status, 'cancelled'); assert.equal(d.sha256, r.sha256);
    await assert.rejects(a.post('applied', { v: 1, id: j.id, attempt: 1, ok: true }), { status: 409 });
  }
  assert.equal(fs.readFileSync(path.join(a.conf,'flow','usage.jsonl'),'utf8').trim().split('\n').filter(l => !/"kind":"(decide|suggest)"/.test(l)).length, 2);
});

test('并发 poll 只发一份合入并占一个槽，节点重连后可重新领回', async t => {
  const a = await setup(t);
  await a.post('hello', hello);
  const j = await a.create(), spec = (await a.post('poll', poll)).jobs[0], result = fixtureResult(spec);
  await a.post('result', result);
  await a.action(j.id, 'approve', { sha256: result.sha256 });
  const ack = { v: 1, id: j.id, attempt: spec.attempt, ok: true };
  await assert.rejects(a.post('applied', ack), { status: 409 });
  const next = await a.create();
  const replies = await Promise.all([a.post('poll', poll), a.post('poll', poll)]);
  assert.deepEqual(replies.flatMap(r => r.apply).map(s => s.id), [j.id]);
  assert.equal(replies.flatMap(r => r.jobs).length, 0);
  a.restart();
  const active = { v: 1, running: [{ id: j.id, attempt: spec.attempt }] };
  assert.equal((await a.post('poll', active)).jobs.length, 0);
  await a.post('hello', hello);
  assert.equal((await a.post('poll', poll)).apply[0].sha256, result.sha256);
  await a.post('applied', ack);
  assert.equal((await a.post('poll', poll)).jobs[0].id, next.id);
  assert.equal((await a.post('result', result)).dup, true);
});

test('表单的模板与定时单保留节点、账号和子目录，重新派单时再次校验', async t => {
  const a = await setup(t);
  await a.post('hello', hello);
  const fields = { action: 'save', executor: 'cursor', prompt: '检查', node: 'worker', project: 'demo',
    subdir: 'src', mode: 'read', account: 'remote-account', model: 'demo', cwd: 'node:worker/demo' };
  const [c, template] = await a.call('/flow/templates', { ...fields, name: '克隆模板' });
  assert.equal(c, 200, template.error);
  const [s, schedule] = await a.call('/flow/schedules', { ...fields, every_minutes: 15 });
  assert.equal(s, 200, schedule.error);
  const check = await a.call('/flow/schedules', { ...fields, every_minutes: 15, check: 'test' });
  assert.equal(check[0], 400); assert.match(check[1].error, /派单前的定时检查/);
  for (const [route, record] of [['templates', template], ['schedules', schedule]]) {
    const [code, job] = await a.call('/flow/' + route, { action: 'run', id: record.id });
    assert.equal(code, 200, job.error);
    const [spec] = (await a.post('poll', poll)).jobs;
    assert.equal(job.node, 'worker'); assert.equal(spec.subdir, 'src'); assert.equal(spec.account, 'remote-account');
    await a.post('result', fixtureResult(spec));
  }
  // 写单模板没存验收：窗口里按模板派可以这次带上验收命令（模板本身不改）；不带照样能派（算手动派单，只标没设验收）
  const [w, writeTpl] = await a.call('/flow/templates', { ...fields, mode: 'write', verify: '', name: '写单模板' });
  assert.equal(w, 200, writeTpl.error);
  const [bc, bj] = await a.call('/flow/templates', { action: 'run', id: writeTpl.id });
  assert.equal(bc, 200, bj.error);
  const [bspec] = (await a.post('poll', poll)).jobs;
  assert.ok(!bspec.verify);
  await a.post('result', fixtureResult(bspec));
  const [wc, wj] = await a.call('/flow/templates', { action: 'run', id: writeTpl.id, verify: ' npm test ' });
  assert.equal(wc, 200, wj.error);
  const [wspec] = (await a.post('poll', poll)).jobs;
  assert.equal(wspec.verify, 'npm test');
  await a.post('result', fixtureResult(wspec));
  await a.reg('remove');
  const retry = await a.call('/flow/templates', { action: 'run', id: template.id });
  assert.equal(retry[0], 400); assert.match(retry[1].error, /node 未登记/);
});

test('waitFor 等候不占节点并发，重启后仍等，最后一个上游完成才放行', async t => {
  const a = await setup(t);
  await a.post('hello', hello);
  const one = await a.create({ mode: 'read' }), two = await a.create({ mode: 'read' });
  const down = await a.create({ waitFor: [one.id, two.id], mode: 'read' });
  assert.equal(down.status, 'queued');
  assert.match(down.progress, new RegExp(one.id + '、' + two.id));
  assert.equal(down.pick, null);
  const free = await a.create({ mode: 'read' });
  a.restart();
  assert.deepEqual((await a.detail(down.id)).waitFor, [one.id, two.id]);
  await a.post('hello', { ...hello, concurrency: 3 });
  const specs = (await a.post('poll', poll)).jobs;
  assert.deepEqual(specs.map(j => j.id), [one.id, two.id, free.id]);
  await a.post('result', fixtureResult(specs[0]));
  assert.deepEqual((await a.post('poll', poll)).jobs, []);
  await a.post('result', fixtureResult(specs[1]));
  assert.deepEqual((await a.post('poll', poll)).jobs.map(j => j.id), [down.id]);
});

test('waitFor 上游失败、拒绝或取消，逐级取消并报告；拒绝无效依赖', async t => {
  const a = await setup(t);
  await a.post('hello', hello);
  for (const status of ['failed', 'rejected', 'cancelled']) {
    const up = await a.create({});
    const down = await a.create({ waitFor: [up.id] }), leaf = await a.create({ waitFor: [down.id] });
    const raw = a.f._t.jobs().find(j => j.id === up.id);
    if (status === 'failed') {
      const [spec] = (await a.post('poll', poll)).jobs;
      await a.post('result', { ...fixtureResult(spec), status: 'failed', error: '执行失败' });
    } else {
      if (status === 'rejected') raw.status = 'awaiting';
      assert.equal((await a.action(up.id, status === 'rejected' ? 'reject' : 'cancel'))[0], 200);
    }
    for (const [id, upstream] of [[down.id, up.id], [leaf.id, down.id]]) {
      const job = await a.detail(id);
      assert.equal(job.status, 'cancelled');
      assert.equal(job.error, '上游 ' + upstream + ' 没做成，没开跑');
      assert.ok(!job.startedAt);
      const events = fs.readFileSync(path.join(a.conf, 'events.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
      assert.ok(events.some(e => e.sid === id && e.msg.includes(job.error)));
    }
  }
  for (const ids of [['不存在'], 'abc', Array(6).fill('abc')]) assert.equal((await a.job({ waitFor: ids }))[0], 400);
});

test('waitFor 写单交单仍等，节点回报应用后才放行', async t => {
  const a = await setup(t);
  await a.post('hello', hello);
  const up = await a.create({});
  const down = await a.create({ mode: 'read', waitFor: [up.id] });
  const result = fixtureResult((await a.post('poll', poll)).jobs[0]);
  await a.post('result', result);
  assert.equal((await a.detail(up.id)).status, 'awaiting');
  assert.deepEqual((await a.post('poll', poll)).jobs, []);
  assert.equal((await a.action(up.id, 'approve', { sha256: result.sha256 }))[0], 200);
  const pending = await a.post('poll', poll);
  assert.equal(pending.apply[0].id, up.id);
  assert.deepEqual(pending.jobs, []);
  await a.post('applied', { v: 1, id: up.id, attempt: 1, ok: true, commit: 'a'.repeat(40) });
  assert.deepEqual((await a.post('poll', poll)).jobs.map(j => j.id), [down.id]);
});

test('节点验收返工的状态与累计用量划出三轮，重送同批事件不多切段', async t => {
  const a = await setup(t);
  await a.post('hello', hello);
  const { id } = await a.create({ retries: 2 });
  const [spec] = (await a.post('poll', poll)).jobs;
  const items = [];
  for (let i = 1; i <= 3; i++) items.push({ kind: 'status', status: 'running', round: i, at: 30 },
    { kind: 'tok', tok: { in: i * 100, cached: i }, at: 30 }, { kind: 'status', status: 'verifying', at: 30 });
  for (let i = 0; i < 2; i++) await a.post('events', { v: 1, id, attempt: 1, items });
  await a.post('result', { ...fixtureResult(spec), rounds: 3, tok: { in: 300, cached: 3 } });
  const { segs } = await a.detail(id);
  assert.deepEqual(segs.map(s => [s.round, s.why, s.tok]), [1, 2, 3].map(i =>
    [i, i === 1 ? 'start' : 'round', { in: 100, out: 0, cache: 1 }] ));
});

for (const form of ['redline','test','lesson']) test('节点规则逐条同意：' + form, async t => {
  const a = await setup(t), repo = 'worker:demo';
  const info = { ...hello, executors: [{ id: 'codex' }, { id: 'cursor' }] };
  await a.post('hello', info);
  const list = async () => (await a.call('/flow/rules', null, 'mcp'))[1];
  const needs = async () => (await a.call('/flow/summary'))[1].needs.filter(n => n.kind === 'rules');
  const ok = async promise => { const [code,data] = await promise; assert.equal(code, 200, data.error); return data; };
  for (let i = 0; i < 2; i++) {
    const j = await a.create({ needs_approval: true, verify: 'check' });
    const r = fixtureResult((await a.post('poll', poll)).jobs[0]);
    if (!i) r.verifies = [{ code: 1, at: 1, out: '空值未检查' }];
    await a.post('result', r);
    await ok(a.action(j.id, 'reject', { note: '漏了空值' }));
  }
  const { candidates } = await ok(a.call('/flow/rules', null, 'mcp', new URLSearchParams({ action: 'candidates', repo })));
  assert.deepEqual(candidates[0].events.map(e => e.kind), ['verify','reject','reject']);
  const d = await ok(a.call('/flow/rule-drafts', { action: 'draft', form, repo, events: candidates[0].events.map(e => e.id),
    title: '空值检查', keywords: ['空值'], text: '检查空值再保存', why: '遗漏了空值', verify: 'check' }, 'mcp'));
  // 看板上即使已经堆了三十多条更新的待办，也得能看到汇总提醒。
  if (form === 'lesson') {
    const at = Date.now() + 1000;
    for (let i = 0; i < 31; i++) a.f._t.jobs().push({ id: 'other' + i, status: 'failed', endedAt: at, title: '其他任务' });
  }
  assert.match((await needs())[0].title, /1 条打回规则草稿/);
  for (const who of ['mcp','feishu','client']) for (const action of ['approve','decline','retire'])
    assert.equal((await a.call('/flow/rules', { action, id: d.id, by: 'you' }, who))[0], 403);
  const approve = () => a.call('/flow/rules', a.sign({ action: 'rule-approve', id: d.id }));
  const approved = await Promise.all([approve(), approve()]);
  assert.equal(approved.filter(r => r[0] === 200).length, 1, JSON.stringify(approved));
  assert.equal((await needs()).length, 0);
  const rule = async () => (await list()).rules[0];
  if (form === 'lesson') {
    assert.equal((await rule()).status, 'active');
    const j = await a.create({ needs_approval: true });
    const spec = (await a.post('poll', poll)).jobs[0]; assert.equal(spec.id, j.id); assert.match(spec.prompt, /检查空值再保存/);
    const pin = (await ok(a.call('/flow/lessons'))).list.find(x => x.pinned);
    await ok(a.call('/flow/lessons', a.sign({ action: 'lesson-forget', id: pin.id, fp: pin.fp })));
    assert.equal((await rule()).status, 'retired'); return;
  }
  let landing = await rule(); assert.equal(landing.status, 'landing'); assert.ok(!landing.effectiveAt);
  const detail = await a.detail(landing.job);
  assert.deepEqual([detail.cwd,detail.executor,detail.entry,detail.mode,detail.needs_approval], ['node:worker/demo','codex','desktop','write',true]);
  for (const word of ['空值检查','空值', form === 'test' ? '不改业务代码' : '.vpsc/redlines.json']) assert.ok(detail.prompt.includes(word), word);
  const result = fixtureResult((await a.post('poll', poll)).jobs[0]); await a.post('result', result);
  await ok(a.action(landing.job, 'reject', { note: '还缺一条' }));
  assert.equal((await rule()).status, 'failed'); assert.match((await rule()).error, /还缺一条/);
  await ok(approve()); assert.notEqual((await rule()).job, landing.job);
  landing = await rule();
  const fixed = fixtureResult((await a.post('poll', poll)).jobs[0]); await a.post('result', fixed);
  await ok(a.action(landing.job, 'approve', { sha256: fixed.sha256 }));
  assert.equal((await rule()).status, 'landing');
  a.restart(); await a.post('hello', info);
  const [apply] = (await a.post('poll', poll)).apply;
  await a.post('applied', { v: 1, id: apply.id, attempt: apply.attempt, ok: true, commit: 'b'.repeat(40) });
  assert.equal((await rule()).status, 'active'); assert.equal((await rule()).effectiveAt, a.f._t.jobs().find(j => j.id === apply.id).appliedAt);
});

test('控制面区分自动与手写的同名命令，展示节点起点验收的开始、跳过和取消', async t => {
  const a = await setup(t), proto = require('../node-proto.js');
  await a.post('hello', { ...hello, projects: [{ ...hello.projects[0], verifySuggest: [{ cmd: 'npm test', why: 'package.json' }] }] });
  const job = await a.create({ needs_approval: true });
  const [spec] = (await a.post('poll', poll)).jobs;
  assert.equal(spec.verify, 'npm test'); assert.equal(spec.verifySource, 'auto');
  // 旧节点不认识 verifySource，升级前已经批准的单也没签这个字段。
  const { verifySource, ...legacy } = spec;
  const verifyProof = require('../window-proof.js').windowVerifier(a.conf);
  const approve = s => a.sign({ action: 'node-approve', id: s.id, specHash: proto.specHash(s) });
  const check = (signed, s) => verifyProof({ ...signed, specHash: proto.specHash(s) });
  check(approve(spec), legacy);
  check(approve(legacy), spec);
  assert.throws(() => check(approve(spec), { ...spec, verify: 'npm run other' }), /签名/);
  assert.throws(() => check(approve(spec), { ...spec, timeouts: { ...spec.timeouts, verifyMs: 1 } }), /签名/);
  const event = (s, verifyBase) => a.post('events', { v: 1, id: s.id, attempt: s.attempt, items: [
    { kind: 'status', status: 'preparing', verifyBase, at: Date.now() },
  ] });
  await event(spec, 'running');
  const d = await a.detail(job.id);
  assert.ok(d.verifyBaseAt >= d.startedAt); assert.equal(d.verify, 'npm test');
  const [, status] = await a.call('/flow/status', null, 'console');
  const brief = status.jobs.find(j => j.id === job.id);
  assert.equal(brief.verifyBaseAt, d.verifyBaseAt); assert.equal(brief.verify, 'npm test');
  await event(spec, 'skipped');
  const skipped = await a.detail(job.id);
  assert.equal(skipped.verifyBaseAt, undefined); assert.equal(skipped.verifyBaseSkipped, true);
  await a.post('result', { ...fixtureResult(spec), verifyBaseSkipped: true, verifies: [{ code: 0, at: Date.now(), out: '' }] });
  assert.equal((await a.detail(job.id)).verifyBaseSkipped, true);
  await a.action(job.id, 'reject');
  const manual = await a.create({ verify: 'npm test', prompt: '手写验收' });
  const [next] = (await a.post('poll', poll)).jobs;
  assert.equal(next.id, manual.id);
  assert.equal(next.verifySource, undefined);
  await event(next, 'running');
  const [code, stopping] = await a.action(manual.id, 'cancel');
  assert.equal(code, 200); assert.equal(stopping.cancelRequested, true);
  const key = { id: manual.id, attempt: next.attempt };
  const stop = await a.post('poll', { v: 1, running: [key] });
  assert.ok(stop.cancel.some(c => c.id === manual.id && c.attempt === next.attempt));
  await a.post('result', { ...key, v: 1, status: 'cancelled', answer: '', rounds: 0, files: [], verifies: [] });
  assert.equal((await a.detail(manual.id)).status, 'cancelled');
});

test('节点回报起点超时留在环境分诊，起点旧失败通过的单留下风险', async t => {
  const a = await setup(t); await a.post('hello',hello);
  for (const timeout of [true,false]) {
    const j = await a.create({verify:'node --test'});
    const [spec] = (await a.post('poll',poll)).jobs;
    const r = fixtureResult(spec);
    if (timeout) Object.assign(r,{rounds:0,status:'failed',error:'起点验收超时'});
    else Object.assign(r,{ verifyBase:{code:1,at:1,parsed:true,fails:['旧']},
      verifies:[{code:0,at:2,base:{code:1,n:1},newFails:[],stillFail:1,out:''}] });
    await a.post('result',r);
    const saved = a.f._t.jobs().find(job => job.id===j.id);
    assert.equal(saved.round,timeout ? 0 : 1);
    if (timeout) assert.equal(saved.triage,'env');
    else {
      assert.deepEqual(saved.verifyBase.fails,['旧']);
      assert.equal(saved.status,'awaiting'); assert.ok(saved.risk.some(s => s.includes('起点验收就有 1 条')));
    }
  }
});

test('节点只选自己登记的网关组，派单预算纳入签名，结算只接受用量字段', async t => {
  const a = await setup(t);
  const gateway = { mid: [{ ref: 'paid/m', free: false }] };
  await a.post('hello', { ...hello, gateway });
  const j = await a.create({ executor: 'opencode', model: '', level: 'mid', mode: 'read', budget_amount: 1.25, budget_tok: 432 });
  assert.equal(j.model, 'vpsc/group/mid');
  const [s] = (await a.post('poll', poll)).jobs;
  assert.equal(s.gateway.amountBudget, 1.25);
  assert.equal(s.gateway.tokenBudget, 432);
  const proto = require('../node-proto.js');
  assert.notEqual(proto.specHash(s), proto.specHash({ ...s, gateway: { ...s.gateway, sensitive: !s.gateway.sensitive } }));
  const usage = { requests: 2, amount: 1, tokens: 42, providers: { paid: { requests: 2, amount: 1, points: 3 } }, switches: 0 };
  const result = { v: 1, id: j.id, attempt: 1, status: 'ok', answer: '', rounds: 1, verifies: [], files: [], gateway: usage };
  await assert.rejects(a.post('result', { ...result, gateway: { ...usage, body: 'private' } }), /gateway/);
  await a.post('result', result);
  assert.deepEqual((await a.detail(j.id)).gateway, usage);
  await a.post('hello', hello);
  assert.match((await a.job({ executor: 'opencode', model: 'vpsc/group/mid' }))[1].error, /网关/);
});

test('离线孤儿结算随心跳补报，重复收到不累加', async t => {
  const a = await setup(t);
  await a.post('hello', { ...hello, gateway: { mid: [{ ref: 'paid/m', free: false }] } });
  const j = await a.create({ executor: 'opencode', model: 'vpsc/group/mid' });
  await a.post('poll', poll);
  const receipt = { id: j.id, attempt: 1, gateway: { requests: 1, tokens: 99, amount: 0 } };
  for (let i = 0; i < 2; i++) {
    const reply = await a.post('poll', { ...poll, settlements: [receipt] });
    assert.deepEqual(reply.settled, [{ id: j.id, attempt: 1 }]);
    assert.deepEqual((await a.detail(j.id)).gateway, receipt.gateway);
  }
});

function sharePlan(dir, nodes = ['worker']) {
  const plan = { account: 'shared', nodes, unit: '分', window5h: 50, weekly: 500,
    rate: { m: { input: 1, output: 2, cacheRead: 0 } } };
  assert.ok(require('../jsonfile.js').writeJson(path.join(dir, 'gateway.json'), { groups: { mid: ['p/m'] },
    providers: [{ id: 'p', baseURL: 'https://example.invalid', kind: 'openai', keyFile: 'unused', models: ['m'], plan }] }));
  return require('../gateway-sync.js').accountId('p', 'shared');
}
test('节点轮询交换积分增量，只返回该账号的确认和其他机器用量', async t => {
  const a = await setup(t);
  await a.post('hello', hello);
  const account = sharePlan(a.conf), epoch = require('crypto').randomUUID();
  const planSync = [{ account, epoch, events: [{ seq: 1, at: Date.now(), points: 5 }] }];
  for (let i = 0; i < 2; i++) {
    const reply = await a.post('poll', { ...poll, planSync });
    assert.equal(reply.planSync.accounts[0].other.used5h, 0);
    assert.equal(reply.planSync.accounts[0].local5h, 5);
    assert.ok(!JSON.stringify(reply).includes(a.token));
  }
  await assert.rejects(a.post('poll', { ...poll, planSync: [{ ...planSync[0], private: 'hidden' }] }), /同步/);
});

test('回环可只向 VPS 合账，不登记项目、不领远程任务', async t => {
  const a = await setup(t), send = transport(a)(a.token);
  const r = { account: sharePlan(a.conf), epoch: require('crypto').randomUUID(), events: [{ seq: 1, at: Date.now(), points: 2 }] };
  const reply = await send('plan-sync', { v: 1, planSync: [r] });
  assert.equal(reply.planSync.accounts[0].localWeek, 2);
  assert.deepEqual(Object.keys(reply), ['planSync']);
  assert.equal(a.f.nodes.describe('worker').online, false);
});

test('登记令牌与自报路由都不能给自己增加合账账号，未授权不影响轮询', async t => {
  const a = await setup(t), send = transport(a)(a.token);
  const file = path.join(a.conf, 'gateway-accounts.json');
  const account = sharePlan(a.conf, ['other']);
  const r = { account, epoch: require('crypto').randomUUID(), events: [{ seq: 1, at: Date.now(), points: 2 }] };
  await assert.rejects(send('plan-sync', { v: 1, planSync: [r] }), { status: 403 });
  await a.post('hello', { ...hello, gateway: { mid: [{ ref: 'p/m', free: false }] } });
  assert.deepEqual((await a.post('poll', { ...poll, planSync: [r] })).planSync, { offline: true });
  assert.equal(fs.existsSync(file), false);
  sharePlan(a.conf);
  const fake = { ...r, account: 'a'.repeat(64) };
  const reply = await a.post('poll', { ...poll, planSync: [r, fake] });
  assert.deepEqual(reply.planSync.accounts.map(row => row.account), [account]);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file))), [account]);
});

test('保护字段按节点能力下发，软线去重，四类分诊只用本节点回执，登录提醒按节点清除', async t => {
  let now = Date.now(); t.mock.method(Date, 'now', () => now);
  const a = await setup(t, { execIdleMs: 85000 });
  await a.post('hello', hello); await a.create();
  const old = (await a.post('poll', poll)).jobs[0]; assert.equal(old.budget, undefined);
  await a.post('result', fixtureResult(old));
  await a.post('hello', { ...hello, protection: true, executors: [...hello.executors, { id: 'codex' }] });
  for (const [kind, delay] of [['infra',120000], ['codex_quota',360000], ['pay',360000], ['free_limit',360000], ['auth',30000]]) {
    const j = await a.create({ executor: ['pay','free_limit'].includes(kind) ? 'opencode' : 'codex', model: 'p/demo',
      account: 'auto', budget_mins: 10, budget_tok: 222, budget_amount: 2 });
    const [s] = (await a.post('poll', poll)).jobs;
    assert.equal(s.budget.hardMs, 600000); assert.equal(s.budget.warnMs, 480000); assert.equal(s.budget.amount, 2);
    assert.equal(s.timeouts.idleMs, 85000);
    assert.match((await a.detail(j.id)).log, /金额预算不生效/);
    for (let i = 0; i < 2; i++) await a.post('events', { v: 1, id: j.id, attempt: 1, items: [{ kind: 'budget', usedMs: 480000, at: now }] });
    assert.equal((await a.detail(j.id)).log.match(/会自动停/g).length, 1);
    await a.post('result', { v: 1, id: j.id, attempt: 1, files: [], answer: '', status: 'failed', rounds: 1, verifies: [],
      error: '执行失败', runSlot: 'default', runUsage: { ms: 490000, tokens: 100, warned: true }, failure: { kind, until: now + 300000 } });
    const d = await a.detail(j.id); assert.equal(d.triage, kind); assert.equal(d.retryAt, now + delay);
  }
  const needs = () => Object.values(a.f.cfg().auth || {}).filter(x => x.node === 'worker');
  const loginNeeds = async () => (await a.call('/flow/summary'))[1].needs.filter(x => x.kind === 'login');
  assert.equal(needs().length, 1);
  assert.match((await loginNeeds())[0].title, /worker.*Codex.*default/);
  const ok = await a.create({ executor: 'codex', account: 'auto' });
  await a.post('poll', poll);
  await a.post('result', { v: 1, id: ok.id, attempt: 1, files: [], answer: '完成', status: 'ok', rounds: 1, verifies: [],
    runSlot: 'default', runUsage: { ms: 1, tokens: 0, warned: false } });
  assert.equal(needs().length, 0); assert.deepEqual(await loginNeeds(), []);
});

test('写单静默上限跟着配置和持续强度，没项目说明也带规矩，打回不再重复塞长命令，静默后自动重试点明原因；ctx 只认项目规矩 / 现状 / 验收', async t => {
  const a = await setup(t, { execIdleMs: 11 * 60000 });
  await a.post('hello', { ...hello, protection: true, redoPrompt: true });
  const j = await a.create({ prompt: '改一下导出' });
  const [first] = (await a.post('poll', poll)).jobs;
  const job = a.f._t.jobs().find(x => x.id === j.id);
  assert.equal(first.timeouts.idleMs, 11 * 60000);
  // 只有长命令规矩（没有项目规矩 / 现状 / 验收命令）不算 mech.ctx
  assert.equal(job.mech.ctx, false);
  assert.match(first.prompt, /开工前先看[\s\S]*本单连续 11 分钟没输出[\s\S]*ffmpeg -nostdin/);
  // 打回提示（retryPrompt.rules）不塞长命令规矩
  assert.doesNotMatch(first.retryPrompt.rules, /ffmpeg -nostdin|分钟没输出/);
  assert.doesNotMatch(first.prompt, /上一轮是/);
  // 带验收命令时 mech.ctx 为 true
  const withVerify = { ...job, id: 'ctx-true', verify: 'npm test' };
  const verifiedSpec = a.f._t.makeSpec(withVerify, [], true);
  assert.equal(withVerify.mech.ctx, true);
  assert.match(verifiedSpec.prompt, /合并前会在副本里跑 `npm test`[\s\S]*本单连续 11 分钟没输出/);
  const persistent = a.f._t.makeSpec({ ...job, effort: 'persistent' }, [], true);
  assert.equal(persistent.timeouts.idleMs, 30 * 60000);
  assert.match(persistent.prompt, /本单连续 30 分钟没输出/);
  const read = a.f._t.makeSpec({ ...job, mode: 'read' }, [], true);
  assert.doesNotMatch(read.prompt + read.retryPrompt.rules, /ffmpeg -nostdin/);
  await a.post('result', { v: 1, id: j.id, attempt: 1, files: [], answer: '', status: 'failed', rounds: 1, verifies: [],
    error: '连续 11 分钟没有输出，按卡住超时结束', failure: { kind: 'infra' }, runUsage: { ms: 660000, tokens: 2, warned: false } });
  assert.ok(job.retryAt);
  job.retryAt = Date.now() - 1;
  await a.f._t.retryTick();
  const [next] = (await a.post('poll', poll)).jobs;
  assert.equal(next.id, job.retried);
  assert.match(next.prompt, /上一轮是 11 分钟没输出被结束的[\s\S]*自己设超时[\s\S]*ffmpeg -nostdin[\s\S]*分段跑/);
  assert.equal(next.prompt.match(/ffmpeg -nostdin/g).length, 1);
  // 错误末尾带「（已换 4 次）」等后缀时也能认出静默超时原因
  job.error = '连续 11 分钟没有输出，按卡住超时结束（已换 4 次）';
  const withSuffix = a.f._t.makeSpec({ ...job, id: 'retry-suffix', parent: job.id }, [], true);
  assert.match(withSuffix.prompt, /上一轮是 11 分钟没输出被结束的/);
});

test('重试到点回原节点并带预算余量，第二次失败不再重试', async t => {
  let now = Date.now(); t.mock.method(Date, 'now', () => now);
  const a = await setup(t);
  await a.post('hello', { ...hello, protection: true, gateway: { mid: [{ ref: 'p/m', free: false }] } });
  const j = await a.create({ executor: 'opencode', model: 'vpsc/group/mid', mode: 'read', budget_mins: 10, budget_tok: 100, budget_amount: 2 });
  const [s] = (await a.post('poll', poll)).jobs;
  assert.equal(s.gateway.amountBudget, 2);
  const usage = { ms: 15000, tokens: 20, warned: false };
  const failed = { v: 1, id: j.id, attempt: 1, files: [], answer: '', status: 'failed', rounds: 1, verifies: [],
    error: '网络超时', failure: { kind: 'infra' }, runUsage: usage, gateway: { requests: 1, tokens: 20, amount: 0.25 } };
  await a.post('result', failed); now += 119999; await a.f._t.retryTick(); assert.equal(a.f._t.jobs().length, 1);
  now++; await a.f._t.retryTick();
  const retry = a.f._t.jobs().at(-1);
  assert.equal(retry.node, 'worker'); assert.equal(retry.parent, j.id);
  const [next] = (await a.post('poll', poll)).jobs;
  assert.deepEqual(next.budget.base, usage); assert.equal(next.gateway.amountBudget, 1.75);
  assert.equal(next.gateway.tokenBudget, 80);
  await a.post('result', { ...failed, id: next.id }); assert.equal(retry.retryAt, undefined);
});

test('心跳撤下的账号不会领到指定该号的单，其他账号继续可用', async t => {
  const a = await setup(t), info = { ...hello, protection: true, accountSlots: true, executors: [{ id: 'codex' }] };
  await a.post('hello', info);
  const pinned = await a.create({ executor: 'codex', account: 'lost' });
  const auto = await a.create({ executor: 'codex', account: 'auto' });
  await a.post('hello', { ...info, executors: [{ id: 'codex', unavailableSlots: ['lost'] }] });
  assert.ok(!(await a.post('poll', poll)).jobs.some(s => s.id === pinned.id));
  assert.match((await a.detail(pinned.id)).error, /登录过期/);
  assert.equal((await a.post('poll', poll)).jobs[0].id, auto.id);
});

test('VPS 预算按原有时长扣起点验收、软线只提醒一次，token 越线终止', async t => {
  let now = Date.now(); t.mock.method(Date, 'now', () => now);
  const a = await setup(t), j = { id: 'budget-local', node: 'vps', executor: 'codex', mode: 'write', title: '预算',
    status: 'running', log: '', startedAt: now, verifyBaseMs: 60000, budget: { mins: 10, tok: 30 } };
  a.f._t.jobs().push(j);
  now += 480000; a.f._t.budgetTick(); assert.ok(!j.budgetWarned);
  now += 60000; a.f._t.budgetTick(); a.f._t.budgetTick(); assert.equal(j.log.match(/会自动停/g).length, 1);
  j.tok = { in: 25, out: 5 }; a.f._t.budgetTick(); assert.match(j.budgetStop, /超出预算/);
});

test('持续强度的长单不被默认 120 分钟预算砍掉：硬线跟本单限时走（4 小时 → 274 分钟）', async t => {
  let now = Date.now(); t.mock.method(Date, 'now', () => now);
  const a = await setup(t), j = { id: 'budget-persist', node: 'vps', executor: 'codex', mode: 'write', title: '长单',
    effort: 'persistent', role: 'job', status: 'running', log: '', startedAt: now };
  a.f._t.jobs().push(j);
  now += 125 * 60e3; a.f._t.budgetTick();
  assert.ok(!j.budgetStop, '125 分钟不该停'); assert.ok(!j.budgetWarned, '软线是 80%，125 分钟还没到');
  now += 100 * 60e3; a.f._t.budgetTick(); assert.match(j.log, /到 274 分钟会自动停/);
  now += 50 * 60e3; a.f._t.budgetTick(); assert.match(j.budgetStop, /超过预算 274 分钟/);
  const k = { ...j, id: 'budget-persist-explicit', log: '', budgetWarned: false, budgetStop: '', startedAt: now, budget: { mins: 30 } };
  a.f._t.jobs().push(k); now += 31 * 60e3; a.f._t.budgetTick(); assert.match(k.budgetStop, /超过预算 30 分钟/, '派单时给了预算照给的算');
});

test('登录原文只在内存用于识别，VPS 告警和节点失败详情不保存上游正文', async t => {
  const a = await setup(t), raw = '401 Unauthorized from runner' + '@' + 'example.invalid; upstream-private-marker';
  a.f.markAuth('codex', 'default', raw);
  assert.ok(!JSON.stringify(a.f.cfg().auth).includes('upstream-private-marker'));
  await a.post('hello', { ...hello, protection: true });
  const j = await a.create(); await a.post('poll', poll);
  await a.post('result', { v: 1, id: j.id, attempt: 1, files: [], answer: '', status: 'failed', rounds: 1, verifies: [],
    error: raw, failure: { kind: 'auth' }, runUsage: { ms: 1, tokens: 0, warned: false } });
  assert.ok(!JSON.stringify(await a.detail(j.id)).includes('upstream-private-marker'));
  assert.ok(!fs.readFileSync(path.join(a.conf, 'flow/jobs.json'), 'utf8').includes('upstream-private-marker'));
});

test('OpenCode 仅网关可用时保留网关派单，直连单不能领取', async t => {
  const a = await setup(t), info = { ...hello, protection: true, gateway: { mid: [{ ref: 'p/m', free: false }] } };
  await a.post('hello', info);
  const direct = await a.create({ executor: 'opencode', model: 'p/m', account: 'auto' });
  const gateway = await a.create({ executor: 'opencode', model: 'vpsc/group/mid', account: 'auto' });
  await a.post('hello', { ...info, executors: [{ id: 'opencode', unavailableSlots: ['default'] }] });
  assert.equal((await a.post('poll', poll)).jobs.length, 0);
  assert.match((await a.detail(direct.id)).error, /登录过期/);
  assert.equal((await a.post('poll', poll)).jobs[0].id, gateway.id);
});

test('失联重派后旧 attempt 的网关结算不能当作最后一把 key 的终值', async t => {
  let now = Date.now(); t.mock.method(Date, 'now', () => now);
  const a = await setup(t), info = { ...hello, protection: true, gateway: { mid: [{ ref: 'p/m', free: false }] } };
  await a.post('hello', info);
  const j = await a.create({ executor: 'opencode', model: 'vpsc/group/mid', budget_amount: 1, mode: 'read' });
  await a.post('poll', poll);
  const old = { id: j.id, attempt: 1, gateway: { amount: 0.2, requests: 1, tokens: 10 } };
  await a.post('hello', info);
  const [s] = (await a.post('poll', { ...poll, settlements: [old] })).jobs; assert.equal(s.attempt, 2);
  await a.post('result', { v: 1, id: j.id, attempt: 2, status: 'failed', answer: '', rounds: 1, verifies: [], files: [],
    runUsage: { ms: 45000, tokens: 10, warned: false }, failure: { kind: 'infra' } });
  now += 120000; await a.f._t.retryTick(); assert.equal(a.f._t.jobs().length, 1);
  await a.post('poll', { ...poll, settlements: [{ ...old, attempt: 2, gateway: { amount: 0.75, requests: 2, tokens: 20 } }] });
  await a.f._t.retryTick();
  assert.equal((await a.post('poll', poll)).jobs[0].gateway.amountBudget, 0.25);
});

test('从工作流提取的保护代码继续列入受保护文件', async t => {
  const a = await setup(t);
  for (const path of ['remote/flow-recovery.js', 'remote/node-protection.js', 'remote/flow-private-output.js']) {
    const risks = a.f._t.assess({ files: [{ path, st: 'M', add: 1, del: 0 }], cwd: 'demo' });
    assert.ok(risks.some(r => r.includes('受保护的文件')), path);
  }
});

test('旧结算重传时保留最新 attempt 的金额和 token，重试只取得余量', async t => {
  let now = Date.now(); t.mock.method(Date, 'now', () => now);
  const a = await setup(t), info = { ...hello, protection: true, gateway: { mid: [{ ref: 'p/m', free: false }] } };
  await a.post('hello', info);
  const j = await a.create({ executor: 'opencode', model: 'vpsc/group/mid', mode: 'read', budget_amount: 1, budget_tok: 100 });
  await a.post('poll', poll);
  await a.post('hello', info);
  const [s] = (await a.post('poll', poll)).jobs;
  assert.equal(s.attempt, 2);
  await a.post('result', { v: 1, id: j.id, attempt: 2, status: 'failed', answer: '', rounds: 1, verifies: [], files: [],
    runUsage: { ms: 1000, tokens: 0, warned: false }, failure: { kind: 'infra' }, gateway: { amount: 0.7, requests: 2, tokens: 70 } });
  await a.post('poll', { ...poll, settlements: [{ id: j.id, attempt: 1, gateway: { amount: 0.2, requests: 2, tokens: 20 } }] });
  now += 120000;
  await a.f._t.retryTick();
  const [next] = (await a.post('poll', poll)).jobs;
  assert.equal(next.gateway.tokenBudget, 30);
  assert.equal(next.gateway.amountBudget, 1 - 0.7);
});

test('/flow/live：退出 / 更新前提示用，只列在跑 / 排队的单和开着的定时任务', async t => {
  const a = await setup(t);
  await a.post('hello', hello);
  const fields = { action: 'save', executor: 'cursor', prompt: '检查', node: 'worker', project: 'demo', mode: 'read', account: 'remote-account', model: 'demo', cwd: 'node:worker/demo' };
  const [s1, on] = await a.call('/flow/schedules', { ...fields, title: '开着的', every_minutes: 15 });
  assert.equal(s1, 200, on.error);
  const [s2, off] = await a.call('/flow/schedules', { ...fields, title: '关着的', every_minutes: 15, on: false });
  assert.equal(s2, 200, off.error);
  const live = await a.create({ prompt: '在跑的' });
  const done = await a.create({ prompt: '做完的' });
  const [spec] = (await a.post('poll', poll)).jobs;
  await a.post('result', fixtureResult(spec));
  const [code, body] = await a.call('/flow/live');
  assert.equal(code, 200, body.error);
  assert.deepEqual(body.scheds.map(s => s.title), ['开着的']);
  assert.equal(typeof body.scheds[0].whenText, 'string');
  const ids = body.jobs.map(j => j.id);
  assert.equal(ids.length, 1, JSON.stringify(body.jobs));
  assert.ok([live.id, done.id].includes(ids[0]));
  assert.deepEqual(Object.keys(body.jobs[0]).sort(), ['id', 'node', 'status', 'title']);
  assert.equal(body.jobs[0].node, 'worker');
});
