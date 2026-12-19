'use strict';
const { gitRepo } = require('./helpers/git-fixture.js');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const makeFlow = require('../flow.js');

function setup(t, extra = {}, opts = {}) {
  const root = fs.mkdtempSync(path.join(process.platform === 'win32' ? os.homedir() : os.tmpdir(), 'np3-'));
  const conf = path.join(root, 'conf');
  fs.mkdirSync(conf);
  const f = makeFlow({ HOME: root, CONF_DIR: conf, ...extra }, { offlineExecutors: true, noTimers: true, ...opts });
  t.after(() => { f._t.saveNow(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });
  return { f, root, conf };
}
async function worker(f, fields = {}, executors = [{ id: 'opencode' }]) {
  await f.nodes.register({ action: 'add', name: 'worker' });
  const hello = { v: 1, node: 'worker', version: '1', platform: 'linux', sandboxed: 'bwrap', concurrency: 1,
    requiresApproval: false, accountSlots: true, executors, projects: [{ id: 'demo', label: 'demo', path: '/project' }], ...fields };
  await f.nodes.handle('worker', '/node/hello', hello);
  return hello;
}
const job = (f, overrides) => f._t.create({ node: 'worker', project: 'demo', executor: 'opencode', mode: 'read', prompt: '查看项目', ...overrides });
const poll = f => f.nodes.handle('worker', '/node/poll', { v: 1, running: [] });
const api = (f, route, method = 'GET', data = {}) => f.handle(route, method, new URLSearchParams(), async () => data, 'console');

test('节点按本机账号选有额度的号，重档用尽排队，关闭开关后走原登录', async t => {
  let now = Date.UTC(2030, 3, 1);
  const { f } = setup(t, {}, { now: () => now });
  const snapshot = left => ({ slot: 'second', five: { left, reset: now + 3600000, length: 18000000 } });
  const ex = { id: 'codex', accounts: [{ ...snapshot(0), slot: 'default' }, snapshot(80)] };
  const hello = await worker(f, {}, [ex]);
  const first = await job(f, { executor: 'codex' });
  assert.equal(first.useAcc, 'second');
  assert.ok(!f.accountInUse('codex', 'second'));
  ex.accounts[1] = snapshot(1);
  await f.nodes.handle('worker', '/node/hello', hello);
  const held = await job(f, { executor: 'codex', mode: 'write', level: 'heavy', verify: 'npm test' });
  assert.equal(held.holdUntil, now + 3600000);
  assert.equal(held.pendingAccount, true);
  f.cfg().nodeAccounts = false;
  const plain = await job(f, { executor: 'codex' });
  assert.equal(plain.useAcc, undefined);
});

test('Codex 默认家目录指向已登记分号时只算一份额度', async t => {
  const { root, conf } = setup(t), home = path.join(root, '.codex-personal');
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify({ tokens: { access_token: ['fixture', 'auth'].join('-') } }));
  const original = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  t.after(() => { if (original === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = original; });
  const ai = require.resolve('../ai.js');
  require(ai);
  t.mock.method(require.cache[ai], 'exports', () => ({ quota: async () => ({ data: {} }) }));
  const rows = await require('../../local/node-accounts.js').inventory('codex', conf, true, root);
  assert.deepEqual(rows.map(r => [r.slot, r.current]), [['personal', true]]);
});

test('专用 Claude 默认登录也上报额度，网络错误和上游报文不进登记', async t => {
  const { inventory } = require('../../local/node-accounts.js');
  const quota = require('../claude-quota.js');
  const { root, conf } = setup(t);
  // 跑测试的终端可能自己就配了中转地址（比如在 Claude Code 里跑），额度查询会按设计跳过，这里排除掉
  const base = process.env.ANTHROPIC_BASE_URL;
  delete process.env.ANTHROPIC_BASE_URL;
  t.after(() => { if (base !== undefined) process.env.ANTHROPIC_BASE_URL = base; });
  fs.mkdirSync(path.join(conf, 'claude-node'));
  const value = ['fixture', 'credential'].join('-');
  fs.writeFileSync(path.join(conf, 'claude-node', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: value } }));
  const address = 'fixture' + '@' + 'example.invalid';
  t.mock.method(global, 'fetch', async () => ({ ok: true, json: async () => ({
    five_hour: { utilization: 70 }, seven_day: { utilization: 10 }, email: address
  }) }));
  const rows = await inventory('claude', conf, true, root);
  assert.equal(rows[0].five?.left, 30);
  assert.equal(rows[0].implicit, true);
  assert.ok(!JSON.stringify(rows).includes(value) && !JSON.stringify(rows).includes(address));
  const primary = path.join(root, '.claude');
  fs.mkdirSync(primary);
  fs.copyFileSync(path.join(conf, 'claude-node', '.credentials.json'), path.join(primary, '.credentials.json'));
  const [ownerLogin] = await inventory('claude', conf, false, root);
  assert.equal(ownerLogin?.slot, 'default');
  assert.ok(!ownerLogin.implicit);
  assert.equal(ownerLogin.five.left, 30);
  global.fetch.mock.mockImplementation(async () => { throw Error(address); });
  assert.deepEqual(await quota(value, 123), { at: 123, error: 'network' });
});

test('回环隐藏取活设置并且不运行已保存的取活任务', async t => {
  const { f } = setup(t, { edition: 'loop', localControl: true });
  assert.equal((await api(f, '/flow/idle-sources'))[0], 404);
  const css = fs.readFileSync(require.resolve('../../local/public/loop/loop.css'), 'utf8');
  assert.match(css, /\.vps-issue-source\s*\{[^}]*display:\s*none/);
  const html = fs.readFileSync(require.resolve('../../local/public/index.html'), 'utf8');
  assert.match(html, /class="[^"]*vps-issue-source[^"]*"><input[^>]+data-auto-opt="idleAuto"/);
  assert.match(html, /class="[^"]*vps-issue-source[^"]*">\s*<h3>取活仓库/);
  assert.equal((await api(f, '/flow/auto-opt'))[1].idleAuto, undefined);
  await f._t.idleAutoTick();
  assert.equal(f._t.beatMod.state()['idle-auto'], undefined);
});

test('未在控制面挑号的节点单按回执的实际账号结算一次', async t => {
  const { f } = setup(t);
  await worker(f, { protection: true }, [{ id: 'codex' }]);
  let finished = 0;
  const finish = f.accounts.finish;
  f.accounts.finish = (...args) => { finished++; return finish(...args); };
  const j = await job(f, { executor: 'codex' });
  const [spec] = (await poll(f)).jobs;
  const receipt = { v: 1, id: j.id, attempt: spec.attempt, status: 'ok',
    runSlot: 'actual', answer: 'ok', rounds: 1, files: [], verifies: [] };
  await f.nodes.handle('worker', '/node/result', receipt);
  assert.equal((await f.nodes.handle('worker', '/node/result', receipt)).dup, true);
  assert.equal(finished, 1);
  const usage = await f.usage.summary(1);
  assert.ok(JSON.stringify(usage).includes('actual'));
});

test('照测试做在派第一单之前识别节点登记命令并选择节点项目', async t => {
  const { f } = setup(t);
  await worker(f, { projects: [{ id: 'demo', label: 'demo', path: '/project', verify: ['npm test'] }] }, [{ id: 'codex' }, { id: 'opencode' }]);
  const [code, r] = await api(f, '/flow/pipes', 'POST', { action: 'run', name: '验收先行', cwd: 'node:worker/demo', prompt: '补上测试' });
  assert.equal(code, 200, r.error);
  assert.equal(r.steps[1].job.verify, 'npm test');
  await api(f, '/flow/runs', 'POST', { action: 'stop', id: r.id });
});

test('自定义线路在步骤上指定节点时按该项目预检', async t => {
  const { f } = setup(t);
  await worker(f, { projects: [{ id: 'demo', label: 'demo', path: '/demo', verify: ['npm test'] }] });
  const fields = { executor: 'opencode', mode: 'write', node: 'worker', project: 'demo' };
  const pipes = data => api(f, '/flow/pipes', 'POST', data);
  const [c, p] = await pipes({ action: 'save', name: '逐步验收', steps: [
    { type: 'job', job: fields, tests: true }, { type: 'job', job: fields, lockFrom: 0 }] });
  assert.equal(c, 200, p.error);
  const [code, r] = await pipes({ action: 'run', id: p.id, prompt: '按测试做' });
  assert.equal(code, 200, r.error);
  assert.equal(r.steps[1].job.verify, 'npm test');
  await api(f, '/flow/runs', 'POST', { action: 'stop', id: r.id });
});

test('OpenCode 闲时单白天排队、夜里放行并记日志', async t => {
  let now = Date.UTC(2026, 11, 6, 4);
  const { f } = setup(t, {}, { now: () => now });
  await worker(f);
  const j = await job(f, { idle: true });
  assert.equal((await poll(f)).jobs.length, 0);
  assert.match(j.log, /闲时单/);
  now += 14 * 3600000;
  assert.equal((await poll(f)).jobs[0].id, j.id);
  assert.match(j.log, /闲时单开跑/);
});

test('OpenCode 离线跨过夜间窗口，上线时重新等闲时', async t => {
  let now = Date.UTC(2026, 11, 6, 17);
  const { f } = setup(t, {}, { now: () => now });
  const hello = await worker(f);
  now += 120000;
  const j = await job(f, { idle: true });
  now += 9 * 3600000;
  await f.nodes.handle('worker', '/node/hello', hello);
  assert.equal((await poll(f)).jobs.length, 0);
  assert.ok(j.holdUntil > now);
});

test('节点闲时单在夜间准备好后跨到白天才领单，继续等下一个窗口', async t => {
  let now = Date.UTC(2026, 11, 6, 17);
  const { f } = setup(t, {}, { now: () => now });
  await worker(f);
  const j = await job(f, { idle: true });
  now += 9 * 3600000;
  assert.equal((await poll(f)).jobs.length, 0);
  now += 15 * 3600000;
  assert.equal((await poll(f)).jobs[0].id, j.id);
});

test('已结束的节点看板运行不会接收新评论', async t => {
  const { f } = setup(t);
  await worker(f, { boardTurns: true });
  const j = await f._t.create({ node: 'worker', project: 'demo', executor: 'opencode', prompt: '查看' }, { ticket: 'T1' });
  const [spec] = (await poll(f)).jobs;
  await f.nodes.handle('worker', '/node/result', { v: 1, id: j.id, attempt: spec.attempt, status: 'failed',
    error: '执行失败', answer: '', rounds: 1, files: [], verifies: [] });
  assert.equal(f._t.joinBoardComment(j, '下次继续', 1), false);
  // 控制面重启时，旧记录上可能还留着领单时的 joinOpen。
  assert.equal(f._t.joinBoardComment({ ...j, joinOpen: true }, '下次继续', 1), false);
});

test('节点看板排队时合并正文，领单后的插话只交当前尝试，关闭后留给下次', async t => {
  const { f } = setup(t);
  await worker(f, { boardTurns: true });
  const j = await f._t.create({ node: 'worker', project: 'demo', executor: 'opencode', prompt: '初始任务' }, { ticket: 'T1', attempt: 1 });
  assert.equal(f._t.joinBoardComment(j, '排队补充', 1), true);
  const [spec] = (await poll(f)).jobs;
  assert.match(spec.prompt, /排队补充/);
  assert.equal(f._t.joinBoardComment(j, '运行补充', 2), true);
  const get = after => f.nodes.handle('worker', '/node/board-turn', { v: 1, id: j.id, attempt: 1, after });
  const turn = await get(-1);
  assert.match(turn.spec.prompt, /运行补充/);
  assert.deepEqual(await get(-1), turn);
  assert.deepEqual(await get(turn.spec.board.index), {});
  assert.equal(f._t.joinBoardComment(j, '下一单', 3), false);
});

test('带上轮补丁的看板单，追加消息只引用已经签过的原轮', async t => {
  const { f, conf } = setup(t);
  await worker(f, { boardTurns: true });
  const previous = await job(f);
  previous.status = 'awaiting';
  const bytes = Buffer.from('fixture-patch');
  previous.sha256 = require('node:crypto').createHash('sha256').update(bytes).digest('hex');
  fs.writeFileSync(path.join(conf, 'flow', previous.id + '.patch'), bytes);
  const j = await f._t.create({ node: 'worker', project: 'demo', executor: 'opencode', prompt: '续做',
    carry: previous.id }, { ticket: 'T1', attempt: 2 });
  const [spec] = (await poll(f)).jobs;
  assert.equal(spec.carry.sha256, previous.sha256);
  assert.equal(f._t.joinBoardComment(j, '补充', 1), true);
  const turn = await f.nodes.handle('worker', '/node/board-turn', { v: 1, id: j.id, attempt: spec.attempt, after: -1 });
  assert.equal(turn.spec.board.root, require('../node-proto.js').specHash(spec));
  assert.equal(turn.spec.carry, undefined);
});

test('Windows 和回环看板插话须重新在窗口签名，签名绑定原轮与正文', async t => {
  for (const loop of [false, true]) {
    const { f, conf } = setup(t, { edition: loop ? 'loop' : 'personal', localControl: loop });
    const name = 'local-pc';
    const sign = require('./fixtures/window.js').testWindow(conf);
    await f.nodes.register(sign({ name, action: 'add' }));
    const project = { id: 'demo', path: conf, label: 'demo' };
    const node = (url, fields) => f.nodes.handle(name, '/node/' + url, { v: 1, ...fields });
    await node('hello', { node: name, platform: 'win32', version: '1', concurrency: 1, boardTurns: true,
      requiresApproval: true, sandboxed: 'account', projects: [project], executors: [{ id: 'opencode' }] });
    const j = await f._t.create({ node: name, project: 'demo', executor: 'opencode', prompt: '原任务' }, { ticket: 'T1', attempt: 1 });
    const detail = async () => (await f.handle('/flow/job', 'GET', new URLSearchParams({ id: j.id }), null, 'console'))[1];
    const proto = require('../node-proto.js');
    const approve = start => f.handle('/flow/window-action', 'POST', new URLSearchParams(),
      () => sign({ action: 'node-approve', id: j.id, specHash: proto.specHash(start) }), 'client');
    const initial = (await detail()).start;
    assert.equal((await approve(initial))[0], 200);
    const [spec] = (await node('poll', { running: [] })).jobs;
    f._t.joinBoardComment(j, '补充', 2);
    const ask = () => node('board-turn', { id: j.id, attempt: spec.attempt, after: -1 });
    assert.deepEqual(await ask(), { waiting: true });
    const next = (await detail()).start;
    assert.equal(next.board.root, proto.specHash(spec));
    assert.equal((await approve(initial))[0], 400);
    assert.equal((await approve(next))[0], 200);
    assert.equal(proto.specHash((await ask()).spec), proto.specHash(next));
  }
});

function localRun(t) {
  const { root, conf } = setup(t);
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  gitRepo(repo, {}, { message: null });
  const project = { id: 'demo', label: 'Demo', path: repo, verify: [], copyIgnored: [], executors: ['opencode'] };
  const spec = { v: 1, id: 'first', attempt: 1, project: 'demo', subdir: '', executor: 'opencode', mode: 'read',
    prompt: '上次以来的摘要', account: '', model: '', effort: '', verify: '', retries: 0, timeouts: { runMs: 60000, verifyMs: 60000 },
    title: '看板', board: { ticket: 'T1' } };
  return { dir: conf, project, spec, config: { name: 'worker' }, owner: root };
}
test('节点同一轮后追加、跨单续原会话，缺失时用看板摘要重开', async t => {
  const args = localRun(t), { runJob } = require('../../local/node-work.js');
  const seen = [];
  let text = '追加内容';
  const execute = async ({ state, prompt }) => { seen.push([state.sid || '', prompt]); state.sid = 'sid1'; state.answer = 'ok'; };
  const first = await runJob({ ...args, execute, nextTurn: async () => { const value = text; text = ''; return value; } });
  assert.equal(first.status, 'ok', first.error);
  assert.deepEqual(seen, [['', args.spec.prompt], ['sid1', '追加内容']]);
  const second = await runJob({ ...args, spec: { ...args.spec, id: 'second', board: { ticket: 'T1', parent: 'first' } },
    execute: async turn => { if (turn.state.sid) { seen.push([turn.state.sid, 'resume']); throw Error('session not found'); } await execute(turn); } });
  assert.equal(second.status, 'ok', second.error);
  assert.deepEqual(seen.slice(2), [['sid1', 'resume'], ['', args.spec.prompt]]);
});

test('Claude 分号在另一个副本中恢复本会话的记录', async t => {
  const args = localRun(t);
  const slot = path.join(args.owner, '.claude-two');
  fs.mkdirSync(slot);
  fs.writeFileSync(path.join(slot, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: ['fixture', 'session'].join('-') } }));
  const spec = { ...args.spec, executor: 'claude', accountSlot: 'two' };
  const run = require('../../local/node-work.js').runJob;
  const transcript = (vars, cwd) => path.join(vars.CLAUDE_CONFIG_DIR, 'projects', cwd.replace(/[^a-z0-9]/gi, '-'), 'sid-two.jsonl');
  const first = await run({ ...args, spec, execute: async ({ state, cwd, vars }) => {
    const file = transcript(vars, cwd);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'history');
    state.sid = 'sid-two'; state.answer = 'ok';
  } });
  assert.equal(first.status, 'ok', first.error);
  const second = await run({ ...args, spec: { ...spec, id: 'next', board: { ticket: 'T1', parent: spec.id } },
    execute: async ({ state, cwd, vars }) => {
      assert.equal(state.sid, 'sid-two');
      assert.equal(fs.readFileSync(transcript(vars, cwd), 'utf8'), 'history');
      state.answer = 'ok';
    } });
  assert.equal(second.status, 'ok', second.error);
});

test('Windows 本人节点选择反重力分号，低权限设置下仍沿用本人运行方式', async t => {
  const args = localRun(t), host = require('../platform/win32.js');
  const home = path.join(args.owner, '.agy-homes', 'drawing');
  const file = host.agyFile(args.owner, 'drawing', true);
  fs.writeFileSync(file, JSON.stringify({ token: { access_token: ['fixture', 'value'].join('-') } }));
  const { runJob } = require('../../local/node-work.js');
  delete args.spec.board;
  const r = await runJob({ ...args, host, spec: { ...args.spec, executor: 'agy', accountSlot: 'drawing' },
    execute: async ({ spec, state }) => {
      const env = require('../../local/node-executor.js').executorEnv('agy', args.dir, spec.accountSlot, args.owner, host);
      assert.equal(env.HOME, home);
      assert.equal(env.USERPROFILE, home);
      assert.equal(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1');
      state.answer = 'ok';
    } });
  assert.equal(r.status, 'ok', r.error);
  assert.ok(require('../../local/win-box/account.js').UNBOXED.has('agy'));
  if (process.platform === 'win32') assert.equal(require('../platform/index.js').agyFile(args.owner, 'drawing'), file);
});

test('夜间巡检通过 poll 在目标节点查登记命令，离线记跳过、回环默认关', async t => {
  let now = Date.UTC(2026, 11, 6, 18);
  const { f } = setup(t, {}, { now: () => now });
  await worker(f, { verifyChecks: true, projects: [{ id: 'demo', label: 'Demo', path: '/demo', verify: ['npm test'] }] });
  const running = f._t.patrol.tick(false);
  const [c] = (await poll(f)).verifyChecks;
  assert.equal(c.verify, 'npm test');
  await f.nodes.handle('worker', '/node/verify-check', { v: 1, id: c.id, code: 2 });
  await running;
  assert.equal(f._t.patrol.state().items['node:worker/demo'].st, 'fail');
  assert.ok((await api(f, '/flow/summary'))[1].needs.some(x => x.id === 'node:worker/demo'));
  now += 86400000;
  await f._t.patrol.tick(false);
  assert.equal(f._t.patrol.state().items['node:worker/demo'].st, 'offline');
  const loop = setup(t, { edition: 'loop', localControl: true }, { now: () => now }).f;
  await loop._t.patrol.tick(false);
  assert.equal(loop._t.patrol.state(), null);
  assert.equal((await api(loop, '/flow/patrol'))[1].enabled, false);
  loop.cfg().patrolEnabled = true;
  now += 7 * 3600000;
  await loop._t.patrol.tick(false);
  assert.equal(loop._t.patrol.state(), null);
});

test('节点上正常跑单只占本节点的巡检时段', async t => {
  const { f, root } = setup(t);
  await worker(f);
  await job(f);
  assert.equal(f._t.patrolBusy('node:worker/demo'), true);
  assert.equal(f._t.patrolBusy(root), false);
});

test('节点巡检只在临时副本执行登记命令，只回退出码并清理副本', async t => {
  const args = localRun(t);
  const request = { id: 'check1', project: 'demo', subdir: '', verify: 'npm test', limitMs: 60000 };
  const { verifyProject } = require('../../local/node-work.js');
  args.project.verify = ['npm test'];
  fs.writeFileSync(path.join(args.project.path, 'a'), 'original');
  let copy;
  const launch = async (cmd, argv, opts) => {
    copy = opts.cwd;
    assert.notEqual(copy, args.project.path);
    const { execFileSync } = require('node:child_process');
    assert.equal(execFileSync('git', ['show','HEAD:a'], { cwd: copy, stdio: ['ignore','pipe','ignore'] }).toString(), 'original');
    fs.writeFileSync(path.join(copy, 'a'), 'edited');
    return { code: 2, stdout: Buffer.from('private-response'), stderr: Buffer.alloc(0) };
  };
  assert.deepEqual(await verifyProject({ ...args, request, launch }), { code: 2 });
  assert.equal(fs.readFileSync(path.join(args.project.path, 'a'), 'utf8'), 'original');
  assert.ok(!fs.existsSync(copy));
  if (process.platform === 'linux') {
    const isolated = await verifyProject({ ...args, request, bwrapMode: true, launch: async (cmd, argv, opts) => {
      assert.equal(opts.box.kind, 'bwrap');
      assert.equal(opts.box.verify, true);
      assert.equal(opts.box.work, opts.cwd);
      assert.equal(opts.box.inner(opts.cwd), '/work');
      return { code: 0 };
    } });
    assert.equal(isolated.code, 0);
  }
  await assert.rejects(verifyProject({ ...args, request: { ...request, verify: 'different' }, launch }), /登记/);
});

test('低权限检查只授权临时副本，Git 可以识别副本，异常退出后的副本随节点清扫', async t => {
  const args = localRun(t), account = require('../../local/win-box/account.js');
  const { verifyProject, sweep } = require('../../local/node-work.js');
  const dirs = [];
  t.mock.method(account, 'grant', async dir => dirs.push(dir));
  args.project.verify = ['npm test'];
  let staged;
  const request = { id: 'check2', project: 'demo', subdir: '', verify: 'npm test', limitMs: 60000 };
  const result = await verifyProject({ ...args, request, accountMode: true, launch: async (cmd, argv, opts) => {
    staged = path.dirname(opts.cwd);
    assert.deepEqual(dirs, [opts.cwd, path.join(staged, 'home')]);
    assert.equal(opts.box.dir, args.dir);
    assert.equal(opts.box.vars.GIT_CONFIG_KEY_0, 'safe.directory');
    assert.equal(opts.box.vars.GIT_CONFIG_VALUE_0, opts.cwd.split(path.sep).join('/'));
    return { code: 0 };
  } });
  assert.equal(result.code, 0);
  fs.mkdirSync(staged);
  await sweep(args.dir);
  assert.ok(!fs.existsSync(staged));
});

test('同一节点项目的小单等窗口后合并，其他项目独立放行', async t => {
  let now = Date.UTC(2026, 11, 6, 4);
  const { f } = setup(t, {}, { now: () => now });
  await worker(f, { projects: ['demo', 'other'].map(id => ({ id, label: id, path: '/' + id })) });
  const body = { mode: 'write', verify: 'npm test' };
  const a = await f._t.create({ node: 'worker', project: 'demo', executor: 'opencode', prompt: '查看项目', ...body }, { trustedFrom: 'claude' });
  const b = await f._t.create({ node: 'worker', project: 'demo', executor: 'opencode', prompt: '查看项目', ...body }, { trustedFrom: 'claude' });
  const c = await f._t.create({ node: 'worker', project: 'other', executor: 'opencode', prompt: '查看项目', ...body }, { trustedFrom: 'claude' });
  assert.ok(a.batchUntil > now);
  assert.equal((await poll(f)).jobs.length, 0);
  now = a.batchUntil + 1;
  await f._t.batchTick();
  assert.equal(a.status, 'batched');
  assert.equal(a.batchedInto, b.batchedInto);
  assert.equal(c.status, 'queued');
  assert.equal(f._t.jobs().find(j => j.id === a.batchedInto).node, 'worker');
});

test('定时检查只接受目标项目已登记的命令，绿灯不建单、红灯派回原节点', async t => {
  const { f } = setup(t);
  await worker(f, { verifyChecks: true, projects: [{ id: 'demo', label: 'Demo', path: '/demo', verify: ['npm test'] }] });
  const form = { action: 'save', every_minutes: 60, node: 'worker', project: 'demo', executor: 'opencode',
    mode: 'write', prompt: '修复检查', check: 'npm test' };
  const [code, s] = await api(f, '/flow/schedules', 'POST', form);
  assert.equal(code, 200, s.error);
  assert.equal((await api(f, '/flow/schedules', 'POST', { ...form, check: 'unregistered' }))[0], 400);
  for (const exit of [0, 1]) {
    const running = f._t.runCheck(s, true);
    const [c] = (await poll(f)).verifyChecks;
    await f.nodes.handle('worker', '/node/verify-check', { v: 1, id: c.id, code: exit });
    await running;
    assert.equal(f._t.jobs().length, exit);
  }
  assert.equal(f._t.jobs()[0].node, 'worker');
});

test('回环定时表保存时按本机目录解析节点编号，保留登记命令', async t => {
  const { f, root } = setup(t, { edition: 'loop', localControl: true });
  await f.nodes.register({ name: 'local-pc', action: 'add' });
  await f.nodes.handle('local-pc', '/node/hello', { v: 1, node: 'local-pc', version: '1', platform: 'win32',
    concurrency: 1, requiresApproval: true, verifyChecks: true, executors: [{ id: 'codex' }],
    projects: [{ id: 'demo', path: root, label: '项目', verify: ['npm test'] }] });
  const [code, s] = await api(f, '/flow/schedules', 'POST', { action: 'save', cwd: root, executor: 'codex',
    prompt: '检查', every_minutes: 60, check: 'npm test' });
  assert.equal(code, 200, s.error);
  assert.equal(s.job.project, 'demo');
  assert.equal(s.job.node, 'local-pc');
});

test('外部定时检查排入队列后节点改为无隔离，撤回检查', async t => {
  const { f } = setup(t);
  const hello = await worker(f, { verifyChecks: true, projects: [{ id: 'demo', label: 'Demo', path: '/demo', verify: ['npm test'] }] });
  const form = { action: 'save', every_minutes: 60, node: 'worker', project: 'demo', executor: 'opencode',
    taint: { why: '外部' }, mode: 'write', prompt: '检查', check: 'npm test' };
  const [, s] = await api(f, '/flow/schedules', 'POST', form);
  const running = f._t.runCheck(s, true);
  delete hello.sandboxed;
  await f.nodes.handle('worker', '/node/hello', hello);
  const request = (await poll(f)).verifyChecks?.[0];
  if (request) await f.nodes.handle('worker', '/node/verify-check', { v: 1, id: request.id, code: 0 });
  await running;
  assert.equal(request, undefined);
  assert.equal(s.lastSt, 'failed');
});

test('issue 取活用指定 bwrap 节点的快重置额度；更换隔离方式后连请求也不发', async t => {
  let calls = 0;
  const now = Date.UTC(2026, 11, 6, 4);
  const { f, conf } = setup(t, {}, { now: () => now, idleFetch: async () => {
    calls++;
    return { ok: true, json: async () => [{ state: 'open', labels: [{ name: '可闲时做' }], number: 1, body: '补测试' }] };
  } });
  const hello = await worker(f, { projects: [{ id: 'demo', path: '/demo', label: 'demo', verify: ['npm test'] }] }, [{ id: 'codex', accounts: [{ slot: 'workerSlot', at: now, five: { left: 75, reset: now + 3600000, length: 18000000 } }] }]);
  const sign = require('./fixtures/window.js').testWindow(conf);
  const set = data => f.handle('/flow/window-action', 'POST', new URLSearchParams(),
    () => sign({ action: 'idle-sources', ...data }), 'client');
  const src = { id: 'repos', repos: [{ repo: 'group/repo', cwd: 'node:worker/demo' }] };
  assert.equal((await set(src))[0], 200);
  assert.equal((await set({ id: 'token', owner: 'group', token: ['fixture','material'].join('_') }))[0], 200);
  await f._t.idleAutoTick();
  const j = f._t.jobs()[0];
  assert.ok(j, f._t.beatMod.state()['idle-auto']?.note);
  assert.deepEqual([j.node, j.project, j.useAcc, j.needsApproval], ['worker','demo','workerSlot',true]);
  assert.equal(j.verify, 'npm test');
  assert.ok(j.taint);
  delete hello.sandboxed;
  await f.nodes.handle('worker', '/node/hello', hello);
  assert.equal((await set(src))[0], 400);
  assert.equal((await poll(f)).jobs.length, 0);
  assert.equal(calls, 1);
});

test('本人、低权限及 bwrap 节点按本地配置执行检查，心跳和回报只含允许字段', async t => {
  const { agent } = require('../../local/node-agent.js');
  const settings = require('../../local/node-config.js');
  for (const isolation of ['off', 'account', ...(process.platform === 'linux' ? ['bwrap'] : [])]) {
    const args = localRun(t);
    args.project.verify = ['npm test'];
    settings.save(args.dir, { ...settings.defaults(), enabled: true, isolation, projects: [args.project] });
    if (isolation === 'account') require('../jsonfile.js').writeJson(
      require('../../local/win-box/account.js').changeFile(args.dir), { phase: 'ready' });
    const privateLine = 'fixture' + '@' + 'example.invalid';
    const check = { id: require('node:crypto').randomUUID(), limitMs: 60000, project: 'demo', subdir: '', verify: 'npm test' };
    let hello, report, capture;
    const delivered = new Promise(resolve => { report = resolve; });
    const client = agent({ dir: args.dir, token: 'fixture', now: () => Date.UTC(2026, 11, 6),
      hostPlatform: isolation === 'bwrap' ? 'linux' : 'win32', inspectBox: () => ({ ok: true }),
      inspectIsolation: () => ({ items: [{ ok: true }] }), inspect: () => ({ codex: { installed: true, loggedIn: true,
        accounts: [{ slot: 'two', email: privateLine, five: { left: 70, length: 3600000, reset: 0, detail: privateLine } }] } }),
      gatewayService: { ensure() {}, stop() {}, status: () => ({ state: 'unconfigured' }) },
      verifyProject: async opts => { capture = opts; return { code: 3, out: privateLine }; },
      post: async (url, body) => {
        if (url === 'hello') { hello = body; return { leaseMs: 90000 }; }
        if (url === 'verify-check') { report(body); return {}; }
        return { jobs: [], apply: [], cancel: [], verifyChecks: [check] };
      } });
    t.after(() => client.stop());
    await client.step();
    const receipt = await delivered;
    assert.deepEqual(receipt, { v: 1, id: check.id, code: 3 });
    assert.ok(!JSON.stringify(hello).includes(privateLine));
    assert.ok(!fs.readFileSync(path.join(args.dir, 'node-status.json'), 'utf8').includes(privateLine));
    assert.equal(capture.accountMode, isolation === 'account');
    assert.equal(capture.bwrapMode, isolation === 'bwrap');
  }
});

test('Windows 节点和回环沿用同一套巡检、定时检查、挑号和合批', async t => {
  for (const loop of [false, true]) {
    let now = Date.UTC(2026, 11, 6, 18);
    const { f, root, conf } = setup(t, { edition: loop ? 'loop' : 'personal', localControl: loop }, { now: () => now });
    const name = 'local-pc', sign = require('./fixtures/window.js').testWindow(conf);
    await f.nodes.register(sign({ name, action: 'add' }));
    const node = (route, data) => f.nodes.handle(name, '/node/' + route, { v: 1, ...data });
    const rows = ['default', 'second'].map((slot, i) => ({ slot, five: { left: i * 80, reset: now + 3600000, length: 18000000 } }));
    await node('hello', { node: name, version: '1', platform: 'win32', requiresApproval: true, concurrency: 1,
      verifyChecks: true, accountSlots: true, sandboxed: 'account', executors: [{ id: 'codex', accounts: rows }, { id: 'opencode' }],
      projects: [{ id: 'demo', label: 'Demo', path: root, verify: ['npm test'] }] });
    if (loop) {
      assert.equal((await api(f, '/flow/patrol'))[1].enabled, false);
      assert.equal((await api(f, '/flow/config', 'POST', { patrol_enabled: true }))[0], 200);
    }
    async function answer(pending, code) {
      const [check] = (await node('poll', { running: [] })).verifyChecks;
      assert.equal(check.project, 'demo');
      await node('verify-check', { id: check.id, code });
      await pending;
    }
    await answer(f._t.patrol.tick(false), 1);
    assert.equal(f._t.patrol.state().items['node:local-pc/demo'].st, 'fail');
    const target = loop ? { cwd: root } : { node: name, project: 'demo' };
    const form = { ...target, executor: 'codex', mode: 'write', prompt: '处理检查', verify: 'npm test' };
    const [status, s] = await api(f, '/flow/schedules', 'POST', { ...form, action: 'save', every_minutes: 60, check: 'npm test' });
    assert.equal(status, 200, s.error);
    await answer(f._t.runCheck(s, true), 0);
    assert.equal(f._t.jobs().length, 0);
    await answer(f._t.runCheck(s, true), 3);
    const [repair] = f._t.jobs();
    assert.deepEqual([repair.node, repair.useAcc, repair.status], [name, 'second', 'awaiting-start']);
    const detail = async j => (await f.handle('/flow/job', 'GET', new URLSearchParams({ id: j.id }), null, 'console'))[1];
    async function approve(j) {
      const specHash = require('../node-proto.js').specHash((await detail(j)).start);
      const wall = t.mock.method(Date, 'now', () => now);
      try {
        const [status] = await f.handle('/flow/window-action', 'POST', new URLSearchParams(),
          () => sign({ action: 'node-approve', id: j.id, specHash }), 'client');
        assert.equal(status, 200);
      } finally { wall.mock.restore(); }
    }
    await approve(repair);
    const [spec] = (await node('poll', { running: [] })).jobs;
    assert.equal(spec.accountSlot, 'second');
    await node('result', { id: repair.id, attempt: spec.attempt, status: 'ok', answer: '完成',
      runSlot: 'second', rounds: 1, files: [], verifies: [] });
    assert.ok(JSON.stringify(await f.usage.summary(1)).includes('second'));
    const idle = await f._t.create({ ...target, executor: 'opencode', prompt: '查看项目', mode: 'read', idle: true });
    await approve(idle);
    now += 7 * 3600000;
    assert.equal((await node('poll', { running: [] })).jobs.length, 0);
    now += 17 * 3600000;
    assert.equal((await node('poll', { running: [] })).jobs.length, 0);
    assert.equal(idle.status, 'awaiting-start');
    await approve(idle);
    assert.equal((await node('poll', { running: [] })).jobs[0].id, idle.id);
    await node('result', { id: idle.id, attempt: 1, status: 'ok', answer: '完成', rounds: 1, files: [], verifies: [] });
    const [pipeCode, pipe] = await api(f, '/flow/pipes', 'POST', { action: 'run', name: '验收先行',
      cwd: loop ? root : 'node:local-pc/demo', prompt: '补测试' });
    assert.equal(pipeCode, 200, pipe.error);
    assert.equal(pipe.steps[1].job.verify, 'npm test');
    await api(f, '/flow/runs', 'POST', { action: 'stop', id: pipe.id });
    const a = await f._t.create({ ...form, executor: 'opencode' }, { trustedFrom: 'claude' });
    const b = await f._t.create({ ...form, executor: 'opencode' }, { trustedFrom: 'claude' });
    now = a.batchUntil + 1;
    await node('poll', { running: [] });
    await f._t.batchTick();
    assert.equal(a.status, 'batched');
    assert.equal(a.batchedInto, b.batchedInto);
    const merged = f._t.jobs().find(j => j.id === a.batchedInto);
    assert.deepEqual([merged.node, merged.project, merged.status], [name, 'demo', 'awaiting-start']);
  }
});

test('额度上游迟迟不回时，节点仍可轮询并续在跑检查', async t => {
  const args = localRun(t), settings = require('../../local/node-config.js');
  args.project.verify = ['npm test'];
  settings.save(args.dir, { ...settings.defaults(), enabled: true, isolation: 'off', projects: [args.project] });
  const check = { id: require('node:crypto').randomUUID(), project: 'demo', verify: 'npm test', subdir: '', limitMs: 60000 };
  const checks = { codex: { installed: true, loggedIn: true, accounts: [{ slot: 'two' }] } };
  let now = 1000, polls = 0, reveal, finish, started, reported;
  const pending = new Promise(resolve => { reveal = resolve; });
  const checking = new Promise(resolve => { started = resolve; });
  const receipt = new Promise(resolve => { reported = resolve; });
  const a = require('../../local/node-agent.js').agent({ dir: args.dir, token: 'fixture', hostPlatform: 'win32',
    now: () => now, modelRefreshMs: 60000, inspect: () => now === 1000 ? checks : pending,
    gatewayService: { ensure() {}, stop() {}, status: () => ({ state: 'unconfigured' }) },
    verifyProject: () => new Promise(resolve => { finish = resolve; started(); }),
    post: async route => {
      if (route === 'hello') return { leaseMs: 90000 };
      if (route === 'verify-check') { reported(); return {}; }
      polls++; return { jobs: [], apply: [], cancel: [], verifyChecks: [check] };
    } });
  t.after(a.stop);
  await a.step(); await checking;
  now += 65000;
  const next = a.step();
  // 清空已经可执行的 Promise 回调，上游仍由本测试明确控制。
  await new Promise(resolve => setImmediate(resolve));
  const whilePending = polls;
  reveal(checks); await next;
  finish({ code: 0 }); await receipt;
  assert.equal(whilePending, 2);
});

test('相邻节点单不能用上一单开始前的额度读数估算本单成本', async t => {
  const { root } = setup(t);
  let now = 100;
  const row = { slot: 'two', at: now, five: { left: 90, length: 1000, reset: 1000 } };
  const accounts = require('../flow-acct-cost.js')({ file: path.join(root, 'cost.json'), nodeRows: () => [row],
    clock: () => now, beat() {} });
  const job = () => ({ node: 'worker', executor: 'codex', mode: 'write' });
  const first = job();
  await accounts.select(first, { claim: true });
  now = 200;
  assert.equal(await accounts.finish(first), null);
  const second = job();
  now = 300;
  await accounts.select(second, { claim: true });
  row.five = { ...row.five, left: 60 };
  row.at = now = 400;
  assert.equal(await accounts.finish(second), null);
  const third = job();
  await accounts.select(third, { claim: true });
  row.at = now = 500;
  row.five = { ...row.five, left: 55 };
  assert.deepEqual(await accounts.finish(third), { five: 5 });
});

test('未指定账号的节点单使用已有 Codex 分号时按实际槽位回报', async t => {
  const args = localRun(t);
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = path.join(args.owner, '.codex-personal');
  t.after(() => { if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous; });
  fs.mkdirSync(process.env.CODEX_HOME);
  const spec = { ...args.spec, executor: 'codex', budget: { hardMs: 60000, warnMs: 48000 } };
  const result = await require('../../local/node-work.js').runJob({ ...args, spec, execute: async ({ state, spec }) => {
    assert.equal(spec.accountSlot, undefined);
    state.answer = 'ok';
  } });
  assert.equal(result.status, 'ok', result.error);
  assert.equal(result.runSlot, 'personal');
});

test('等窗口批准看板插话不消耗执行预算', async t => {
  const args = localRun(t);
  let time = 0, turns = 0;
  const clock = { now: () => time, set() {}, clear() {} };
  const spec = { ...args.spec, budget: { hardMs: 60000, warnMs: 48000 } };
  const r = await require('../../local/node-work.js').runJob({ ...args, spec, clock,
    execute: async ({ state }) => { turns++; time += 1000; state.sid = 'session'; state.answer = 'ok'; },
    nextTurn: async () => { time += 90000; return turns === 1 ? '补充' : ''; } });
  assert.equal(r.status, 'ok', r.error);
  assert.equal(turns, 2);
  assert.equal(r.runUsage.ms, 2000);
});

test('默认 Codex 登录改用另一账号后，看板用摘要重开', async t => {
  const args = localRun(t);
  const previous = process.env.CODEX_HOME;
  t.after(() => { if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous; });
  const seen = [];
  async function dispatch(slot, id, parent) {
    process.env.CODEX_HOME = path.join(args.owner, '.codex-' + slot);
    fs.mkdirSync(process.env.CODEX_HOME, { recursive: true });
    const spec = { ...args.spec, executor: 'codex', id, board: { ticket: 'T1', ...(parent && { parent }) } };
    const r = await require('../../local/node-work.js').runJob({ ...args, spec, execute: async ({ state, prompt }) => {
      seen.push([state.sid || '', prompt]);
      state.sid = id; state.answer = 'ok';
    } });
    assert.equal(r.status, 'ok', r.error);
  }
  await dispatch('one', 'first');
  await dispatch('one', 'second', 'first');
  await dispatch('two', 'third', 'second');
  assert.deepEqual(seen.map(([sid]) => sid), ['', 'first', '']);
  assert.equal(seen[2][1], args.spec.prompt);
});

test('巡检让繁忙项目稍后再查，同一时窗继续查空闲节点', async t => {
  const { root } = setup(t);
  let now = Date.UTC(2026, 11, 6, 18), busy = true;
  const ran = [];
  const patrol = require('../flow-patrol.js').make({
    FILE: path.join(root, 'patrol.json'), now: () => now, exists: () => true,
    dirs: () => ['vps-project', 'node:worker/demo'].map(cwd => ({ cwd, verify: 'npm test' })),
    busy: cwd => busy && cwd === 'vps-project', check: ({ cwd }) => { ran.push(cwd); return { code: 0 }; }
  });
  assert.deepEqual(await patrol.tick(), { yielded: true });
  assert.deepEqual(ran, ['node:worker/demo']);
  now += require('../flow-patrol.js').YIELD_MS;
  busy = false;
  assert.equal((await patrol.tick()).done, true);
  assert.deepEqual(ran, ['node:worker/demo', 'vps-project']);
});

test('离线节点即使有单在排也记巡检跳过', async t => {
  let now = Date.UTC(2026, 11, 6, 18);
  const { f } = setup(t, {}, { now: () => now });
  await worker(f, { verifyChecks: true, projects: [{ id: 'demo', path: '/demo', label: 'demo', verify: ['npm test'] }] });
  await job(f);
  now += 120000;
  await f._t.patrol.tick();
  assert.equal(f._t.patrol.state().items['node:worker/demo']?.st, 'offline');
});

test('定时检查仍占用节点期间不并发领单，检查收尾后再发', async t => {
  const { f } = setup(t);
  await worker(f, { verifyChecks: true, projects: [{ id: 'demo', path: '/demo', label: 'demo', verify: ['npm test'] }] });
  const checking = f.nodes.verifyProject('worker', 'demo', '', 'npm test', 60000);
  const [check] = (await poll(f)).verifyChecks;
  const next = await job(f);
  const busy = await f.nodes.handle('worker', '/node/poll', { v: 1, running: [], checking: [check.id] });
  await f.nodes.handle('worker', '/node/verify-check', { v: 1, id: check.id, code: 0 });
  await checking;
  assert.deepEqual(busy.jobs, []);
  assert.equal((await poll(f)).jobs[0]?.id, next.id);
});

test('重新登记同一项目编号时撤回针对原目录的定时检查', async t => {
  const { f } = setup(t);
  const hello = await worker(f, { verifyChecks: true, projects: [{ id: 'demo', path: '/one', label: 'demo', verify: ['npm test'] }] });
  const checking = f.nodes.verifyProject('worker', 'demo', '', 'npm test', 60000);
  hello.projects[0].path = '/two';
  await f.nodes.handle('worker', '/node/hello', hello);
  const check = (await poll(f)).verifyChecks?.[0];
  if (check) await f.nodes.handle('worker', '/node/verify-check', { v: 1, id: check.id, code: 0 });
  assert.ok((await checking).error);
  assert.equal(check, undefined);
});

test('节点续轮核对首轮执行参数，允许正文和评论编号变化', t => {
  const { spec } = localRun(t);
  const proto = require('../node-proto.js');
  const turn = { ...spec, prompt: '补充', board: { ...spec.board, index: 2, root: proto.specHash(spec) } };
  assert.ok(proto.sameBoardRun(spec, turn, 1));
  assert.equal(proto.sameBoardRun(spec, turn, 2), false);
  for (const changed of [{ subdir: 'another' }, { accountSlot: 'another' }, { mode: 'write' }, { attempt: 3 }])
    assert.equal(proto.sameBoardRun(spec, { ...turn, ...changed }, 1), false);
});

test('看板插话沿用窗口开跑的批准等待期限', async t => {
  let now = Date.UTC(2026, 11, 6);
  const { f } = setup(t, {}, { now: () => now });
  const hello = await worker(f, { boardTurns: true });
  const j = await f._t.create({ node: 'worker', project: 'demo', executor: 'opencode', prompt: '查看' }, { ticket: 'T1' });
  const [spec] = (await poll(f)).jobs;
  await f.nodes.handle('worker', '/node/hello', { ...hello, requiresApproval: true });
  f._t.joinBoardComment(j, '补充', 2);
  const ask = () => f.nodes.handle('worker', '/node/board-turn', { v: 1, id: j.id, attempt: spec.attempt, after: -1 });
  assert.deepEqual(await ask(), { waiting: true });
  now += 86400000;
  await assert.rejects(ask, /批准.*超时/);
});

test('Windows 反重力节点用所派模型的额度挑号，组外文字不进心跳', async t => {
  const { f } = setup(t);
  const accounts = require('../../local/node-accounts.js');
  const win = left => ({ left, length: 18000000, reset: 0 });
  const rows = accounts.publicAccounts(['one','two'].map((slot, i) => ({ slot,
    five: win(i ? 0 : 5), groups: { Gemini: win(i ? 90 : 5), otherText: win(100) } })), () => false);
  assert.deepEqual(rows[1].groups, { Gemini: win(90) });
  await worker(f, { platform: 'win32', requiresApproval: true, sandboxed: 'account' }, [{ id: 'agy', accounts: rows }]);
  const j = await job(f, { executor: 'agy', model: 'gemini-flash' });
  assert.equal(j.useAcc, 'two');
});

test('关闭控制面本地执行时，有登记命令的 Windows 节点仍可在本机副本巡检', async t => {
  const now = Date.UTC(2026, 11, 6, 18);
  const { f, root } = setup(t, { localControl: true, edition: 'personal' }, { now: () => now });
  await f.nodes.register({ name: 'local-pc', action: 'add' });
  const node = (route, data) => f.nodes.handle('local-pc', '/node/' + route, { v: 1, ...data });
  await node('hello', { node: 'local-pc', version: '1', platform: 'win32', concurrency: 1, requiresApproval: true,
    verifyChecks: true, executors: [{ id: 'codex' }], projects: [{ id: 'demo', path: root, label: 'demo', verify: ['npm test'] }] });
  const [status, reply] = await api(f, '/flow/patrol', 'POST', { action: 'run' });
  assert.equal(status, 200, reply.error);
  const [check] = (await node('poll', { running: [] })).verifyChecks;
  assert.equal(check.project, 'demo');
  await node('verify-check', { id: check.id, code: 0 });
  await new Promise(r => setImmediate(r));
  assert.equal(f._t.patrol.state().items['node:local-pc/demo'].st, 'ok');
  assert.equal((await api(f, '/flow/patrol'))[1].enabled, true);
});
