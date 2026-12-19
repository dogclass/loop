'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), crypto = require('node:crypto');
const { enabled, excluded } = require('../features.js');
const makeFlow = require('../flow.js');

function temp(t) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'loop-phone-access-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  return home;
}
test('关着手机接力的控制面不加载手机模块，独立执行机没有这些依赖', async t => {
  const home = temp(t);
  const files = ['remote/phone-relay.js', 'remote/phone-tiers.js', 'local/phone-channel.js', 'local/phone-local.js', 'local/phone-access.js'];
  for (const edition of ['personal', 'product', 'loop']) {
    const features = enabled(edition);
    delete features.phoneRelay;
    const f = makeFlow({ HOME: home, CONF_DIR: home, edition, features, localControl: edition === 'loop' }, { noTimers: true });
    assert.equal((await f.handle('/flow/relay', 'GET', new URLSearchParams(), null, 'console'))[0], 404);
    assert.equal((await f.handle('/flow/summary', 'GET', null, null, 'phone'))[0], 403);
    for (const file of files) {
      assert.ok(excluded(features).includes(file));
      assert.ok(!require('../node-code.js').workerFiles().includes(file));
      assert.ok(!require.cache[require.resolve('../../' + file)], file);
    }
  }
});

test('分级表覆盖读写、每个动作，路径、方法和动作必须完全匹配', () => {
  const tiers = require('../phone-tiers.js');
  const { level } = require('../../local/phone-access.js');
  for (const [key, value] of Object.entries(tiers)) {
    const [verb, route] = key.split(' '), [p, action] = route.split('#');
    assert.equal(level(verb, p, action), value);
    if (p.startsWith('/flow/code/') && !action) {
      // 外置存底列表（设置页，含本机文件夹路径）只在电脑上看
      const desktop = ['/flow/code/file', '/flow/code/files', '/flow/code/commands', '/flow/code/snap-stores'].includes(p);
      assert.equal(value, verb === 'GET' && !desktop ? 'view' : 'pc');
    }
  }
  for (const p of ['/board/unknown', '/flow/action#approve', '/flow/relay', '/flow/cloud', '/api/local-node', '/ai/accounts',
    '/flow/config', '/flow/allow', '/flow/window-action', '/flow/../../api/state', '/api/vps/flow/jobs', '/tmux', '/speed', '/fs/upload', '__proto__'])
    for (const verb of ['GET', 'POST', 'PUT']) assert.equal(level(verb, p), 'pc', p);
  for (const a of ['node-approve', 'impact-approve', 'allow-sensitive-tools', 'constructor', 'approve?ok', undefined, ['approve']])
    assert.equal(level('POST', '/flow/action', a), 'pc');
  assert.equal(level('POST', '/flow/action', 'rework'), 'act');
  for (const p of ['/flow/code/revert', '/flow/code/session']) {
    for (const action of [undefined, 'unknown', ['send'], 'constructor', 'send?ok', '#send'])
      assert.equal(level('POST', p, action), 'pc');
    assert.equal(level('POST', p + '#send'), 'pc');
  }
  for (const a of ['add-dir', 'terminal', 'terminal-import', 'fork', 'bring-back', 'delete', 'clear-phone-allows'])
    assert.equal(tiers['POST /flow/code/session#' + a], 'pc', a);
  assert.equal(tiers['POST /flow/code/revert#edit-restart'], 'pc');
  assert.equal(tiers['POST /flow/code/revert#rewind-abandon'], 'pc');
  assert.equal(tiers['POST /flow/code/revert#rewind-check'], 'act');
  assert.equal(tiers['POST /flow/code/revert#rewind-undo'], 'act');
  assert.equal(level('GET', '/flow/status'), 'view');
});

test('手机可操作和可查看的完整清单固定，新增或变更级别必须逐项确认', () => {
  const tiers = require('../phone-tiers.js');
  const keys = level => Object.keys(tiers).filter(k => tiers[k] === level).sort();
  assert.deepEqual(keys('act'), [
    'POST /api/media/preview', 'POST /flow/action#ack', 'POST /flow/action#approve', 'POST /flow/action#cancel',
    'POST /flow/action#reject', 'POST /flow/action#restore', 'POST /flow/action#retry', 'POST /flow/action#rework',
    'POST /flow/action#shot-accept', 'POST /flow/action#shot-retry', 'POST /flow/action#unack',
    'POST /flow/code/revert#revert-file', 'POST /flow/code/revert#revert-turn', 'POST /flow/code/revert#rewind',
    'POST /flow/code/revert#rewind-check', 'POST /flow/code/revert#rewind-undo',
    'POST /flow/code/session#answer', 'POST /flow/code/session#approve', 'POST /flow/code/session#create',
    'POST /flow/code/session#pin', 'POST /flow/code/session#plan-discard', 'POST /flow/code/session#plan-execute',
    'POST /flow/code/session#plan-revise', 'POST /flow/code/session#queue-hold', 'POST /flow/code/session#queue-move',
    'POST /flow/code/session#queue-send', 'POST /flow/code/session#queue-take', 'POST /flow/code/session#rename',
    'POST /flow/code/session#send', 'POST /flow/code/session#set', 'POST /flow/code/session#stop',
    'POST /flow/code/session#unqueue', 'POST /flow/jobs',
  ]);
  assert.deepEqual(keys('view'), [
    'GET /api/connection', 'GET /api/features', 'GET /api/hello', 'GET /api/media/file', 'GET /api/media/files',
    'GET /api/media/job', 'GET /api/state', 'GET /board/needs', 'GET /board/ticket', 'GET /board/tickets',
    'GET /flow/actions', 'GET /flow/chat', 'GET /flow/chats', 'GET /flow/code/attach', 'GET /flow/code/caps',
    'GET /flow/code/context', 'GET /flow/code/envs', 'GET /flow/code/events', 'GET /flow/code/rewind-preview',
    'GET /flow/code/session', 'GET /flow/code/sessions', 'GET /flow/code/view', 'GET /flow/file', 'GET /flow/job',
    'GET /flow/live', 'GET /flow/masters', 'GET /flow/models', 'GET /flow/nodes', 'GET /flow/patrol', 'GET /flow/pipes',
    'GET /flow/plugins', 'GET /flow/round', 'GET /flow/runs', 'GET /flow/schedules', 'GET /flow/status', 'GET /flow/steps', 'GET /flow/summary',
    'GET /flow/team', 'GET /flow/templates', 'GET /flow/view', 'HEAD /api/media/file',
    'POST /flow/code/revert#rewind-preview', 'POST /flow/pick-preview',
  ]);
});

async function loop(t) {
  const home = temp(t), conf = path.join(home, 'control'), root = path.join(home, 'trusted'), other = path.join(home, 'other');
  for (const d of [conf, root, other]) fs.mkdirSync(d);
  // 与真正的回环一样，电脑登记和节点上报均需明确允许，后面分别模拟两边撤回。
  require('../platform/index.js').privateWrite(path.join(conf, 'node.json'), JSON.stringify({
    projects: [{ id: 'demo', path: root, trusted: true }, { id: 'other', path: other }],
  }));
  const sessionCalls = [];
  const f = makeFlow({ HOME: home, CONF_DIR: conf, localControl: true, edition: 'loop',
    phoneSession: () => ({ async handle(p, method, q, body, source) { sessionCalls.push({ p, method, source }); return [200, { list: [] }]; } }) }, { noTimers: true });
  await f.nodes.register({ action: 'add', name: 'local-pc' });
  const hello = trusted => f.nodes.handle('local-pc', '/node/hello', { v: 1, node: 'local-pc', platform: process.platform,
    version: 'test', concurrency: 3, requiresApproval: true, executors: [{ id: 'codex' }], recipes: true, outputDrop: true,
    projects: [{ id: 'demo', path: root, label: '已允许', ...(trusted && { trusted: true }) }, { id: 'other', path: other, label: '没允许' }] });
  await hello(true);
  const call = (p, b, q = {}, source = 'phone', req = {}, verb = b ? 'POST' : 'GET') =>
    f.handle(p, verb, new URLSearchParams(q), b ? () => b : null, source, null, { app: true, ...req }); // 默认按 App 配对的手机（全权）
  const input = { node: 'local-pc', project: 'demo', model: 'fixture', executor: 'codex', mode: 'read', prompt: '读说明' };
  return { f, conf, input, call, hello, sessionCalls, root, other };
}
const blocked = r => assert.deepEqual(r, [403, { code: 'pc_only', error: '这一步要到电脑上做' }]);
const folderBlocked = r => assert.deepEqual(r, [403, { code: 'pc_only', error: '这个文件夹还不能直接开跑，请先在电脑上允许 AI 在这里干活。' }]);

test('真实分发只列已允许目录，放行普通派单、收紧和中止，禁止新增权限、未授权目录和伪造身份', async t => {
  const { f, input, call, hello, other } = await loop(t);
  const [code, d] = await call('/flow/nodes');
  assert.equal(code, 200);
  assert.deepEqual(d.list[0].projects.map(p => p.id), ['demo']);
  for (const bad of [{ project: 'other' }, { project: null, cwd: other }, { project: 'unknown' }])
    folderBlocked(await call('/flow/jobs', { ...input, ...bad }));
  for (const bad of [
    { cwd: other }, { node: 'vps' }, { nodeTag: 'any' },
    { place: 'other' }, { mode: 'full-auto' }, { mode: 'bypassPermissions' }, { permissionMode: 'acceptEdits' }, { level: 'bypassPermissions' },
    { sandbox: 'danger-full-access' }, { autoApprove: true }, { dangerouslySkipPermissions: true }, { needs_approval: false },
    { pre_review: false }, { save_verify: true }, { verify: 'echo no' }, { from: 'feishu' }, { by: 'you' }, { windowProof: {} },
    { allowCommunitySensitive: true }, { account: 'second' }, { account: 'default' }, { taint: { why: '', permissions: 'all' } },
    { recipe: { id: 'denoise', files: ['a.mp4'], opts: { picture: 'yes', approval: 'never' } } },
  ]) blocked(await call('/flow/jobs', { ...input, ...bad }));
  blocked(await call('/flow/jobs', input, { permissions: 'auto' }));
  assert.equal(f._t.jobs().length, 0);
  const [status, job] = await call('/flow/jobs', { ...input, mode: 'write', needs_approval: true, via: '伪称窗口' });
  assert.equal(status, 200, JSON.stringify(job));
  assert.equal(job.status, 'queued');
  const real = f._t.jobs()[0];
  assert.equal(real.via, '手机');
  assert.equal(real.needsApproval, true);
  for (const action of ['node-approve', 'allow-sensitive-tools', 'impact-approve', 'delete', 'handoff', 'commit', 'unknown'])
    blocked(await call('/flow/action', { action, id: job.id }));
  for (const bad of [{ action: 'approve', sha256: 'a'.repeat(64), commit: 'test' }, { action: 'retry', project: 'other' },
    { action: 'rework', notes: [{ file: 'x.js', text: 'x', mode: 'auto' }] }, { action: 'cancel', windowProof: {} }])
    blocked(await call('/flow/action', { id: job.id, ...bad }));
  assert.equal((await call('/flow/action', { action: 'cancel', id: job.id }, {}, 'feishu'))[0], 403);
  assert.equal((await call('/flow/action', { action: 'cancel', id: job.id }))[0], 200);
  const [retry, again] = await call('/flow/action', { action: 'retry', id: job.id, note: '再看一遍' });
  assert.equal(retry, 200, JSON.stringify(again));
  assert.ok(f._t.jobs().at(-1).prompt.includes('再看一遍'));
  await hello(false);
  folderBlocked(await call('/flow/action', { action: 'retry', id: job.id }));
  folderBlocked(await call('/flow/jobs', input));
  f._t.saveNow();
});

test('手机拿到详情、任务列表、看板待办的同一风险原因，批准校验原版改动，不能夹带提交', async t => {
  const { f, conf, input, call } = await loop(t);
  const [status, made] = await call('/flow/jobs', { ...input, mode: 'write' });
  assert.equal(status, 200, JSON.stringify(made));
  const j = f._t.jobs()[0], { id } = j;
  const patch = text => {
    fs.writeFileSync(path.join(conf, 'flow', id + '.patch'), text);
    Object.assign(j, { status: 'awaiting', files: [{ path: 'readme.md', add: 1, del: 0 }], sha256: crypto.createHash('sha256').update(text).digest('hex') });
  };
  patch('diff --git a/readme.md b/readme.md\n+sudo whoami\n');
  const detail = async () => (await call('/flow/job', null, { id }))[1];
  const why = (await detail()).phoneBlock;
  assert.match(why, /sudo/);
  assert.equal((await call('/flow/status'))[1].jobs[0].phoneBlock, why);
  assert.equal((await call('/flow/summary'))[1].needs.find(n => n.id === id).phoneBlock, why);
  assert.equal((await call('/flow/job', null, { id }, 'console'))[1].phoneBlock, undefined);
  const approve = () => call('/flow/action', { action: 'approve', id, sha256: j.sha256 });
  blocked(await approve());
  for (const [text, why] of [['diff --git a/readme.md b/readme.md\nnew file mode 120000\n', /符号链接/],
    ['diff --git a/.MCP.JSON b/.MCP.JSON\n', /MCP/],
    ['diff --git a/.Claude-test/settings.dev.json b/.Claude-test/settings.dev.json\n', /Claude/]]) {
    patch(text);
    delete j.patchBlock;
    assert.match((await detail()).phoneBlock, why);
    blocked(await approve());
    assert.equal(j.status, 'awaiting');
  }
  patch('diff --git a/readme.md b/readme.md\n+普通改动\n');
  j.risk = ['受保护的文件'];
  blocked(await approve());
  j.risk = [];
  assert.equal((await detail()).phoneBlock, '');
  const files = j.files;
  j.files = [];
  assert.match((await detail()).phoneBlock, /没能核对/);
  assert.match((await call('/flow/summary'))[1].needs.find(n => n.id === id).phoneBlock, /没能核对/);
  blocked(await approve());
  j.files = files;
  assert.notEqual((await call('/flow/action', { action: 'approve', id, sha256: '0'.repeat(64) }))[0], 200);
  assert.equal(j.status, 'awaiting');
  const [code, result] = await approve();
  assert.equal(code, 200, JSON.stringify(result));
  assert.equal(j.status, 'applying');
  f._t.saveNow();
});

test('手机直出最少的启动字段，Code 和主控读取带手机身份，看板写、设置、签名和缺卡号的允许全部拒绝', async t => {
  const { call, sessionCalls } = await loop(t);
  for (const p of ['/api/features', '/api/hello', '/api/state', '/api/connection', '/flow/summary', '/board/needs', '/board/tickets',
    '/flow/code/sessions', '/flow/chats']) assert.equal((await call(p))[0], 200, p);
  assert.deepEqual(sessionCalls.map(c => c.source), ['phone', 'phone']);
  assert.ok((await call('/api/state'))[1].tunnel.ready);
  assert.equal((await call('/api/features'))[1].accounts, false);
  for (const p of ['/flow/code/files', '/flow/code/file', '/flow/code/commands'])
    blocked(await call(p, null, { id: '已有会话', path: 'a.txt' }));
  for (const p of ['/board/tickets', '/board/ticket', '/flow/window-action', '/flow/config', '/flow/cloud', '/flow/relay',
    '/flow/code/session', '/flow/code/attach', '/flow/chat', '/flow/no-such-api', '/api/local-node', '/api/media/open'])
    blocked(await call(p, { action: 'approve' }));
  assert.equal(sessionCalls.length, 2);
});

test('Code 每个放行动作按自己的字段进会话分发，不能夹带附件、换目录、放大权限或伪造卡片', async t => {
  const { call, sessionCalls, root, f } = await loop(t);
  const session = '/flow/code/session', revert = '/flow/code/revert', id = 'csFirst1';
  const mobile = {
    create: { cwd: root, executor: 'codex', env: 'local', title: '新会话' },
    send: { id, text: '继续', model: '', effort: '', messageKey: 'm1', expectUpd: 5 }, stop: { id },
    'queue-hold': { id, on: true }, 'queue-move': { id, from: 0, to: 1, expect: { t: 8, qid: 'q1' } },
    'queue-send': { id, i: 0, expect: 'q1' }, 'queue-take': { id, i: 0, expect: 42 }, unqueue: { id, qid: 'q1' },
    rename: { id, title: '改名' }, pin: { id, pinned: true }, set: { id, model: 'test', effort: 'low', permMode: 'ask' },
    approve: { id, aid: 'ap-1', decision: 'reject', reason: '等一下' },
    answer: { id, qid: 'q-1', answers: { '选哪个': ['一', '二'], '另一个': '好' } },
    'plan-execute': { id, permMode: 'ask' }, 'plan-revise': { id, text: '再想一下' }, 'plan-discard': { id },
  };
  const undo = {
    'rewind-preview': { id, msgN: 1 }, 'revert-turn': { id, turn: 1, expectUpd: 1 },
    'revert-file': { id, path: 'readme', turn: 1, expectUpd: 2 }, rewind: { id, msgN: 1, revertFiles: true, expectUpd: 3 },
    'rewind-undo': { id, expectUpd: 4 }, 'rewind-check': { id, expectUpd: 5 },
  };
  for (const [path, entries] of [[session, mobile], [revert, undo]]) {
    for (const [action, data] of Object.entries(entries)) {
      const b = { action, ...data };
      assert.equal((await call(path, b))[0], 200, action);
      assert.deepEqual(sessionCalls.at(-1), { p: path, method: 'POST', source: 'phone' });
      blocked(await call(path, { ...b, by: '控制台' }));
      blocked(await call(path, { ...b, attachments: [] }));
      blocked(await call(path, b, { path: '别的项目' }));
      blocked(await call(path === session ? revert : session, b));
    }
  }
  for (const extra of [{ images: [] }, { permMode: 'plan' }, { slot: 'x' }, { id: '' }, { text: ['file'] },
    { cwd: root }, { executor: 'codex' }, { action: ['send'] }, { messageKey: {} }, { expectUpd: {} }])
    blocked(await call(session, { action: 'send', ...mobile.send, ...extra }));
  for (const data of [
    { action: 'create', cwd: root, env: 'node:local-pc' }, { action: 'create', cwd: root, permMode: 'auto' },
    { action: 'create', cwd: root, slot: 'demo' }, { action: 'send', text: '无编号' },
    { action: 'approve', id, aid: 'ap-1', decision: 'allow', phoneBlock: '' },
    { action: 'approve', id, aid: 'ap-1', decision: 'allow_session', phoneId: 'rp_aaaaaaaaaaaa' },
    { action: 'send', id, text: '继续', fromPhone: 'rp_aaaaaaaaaaaa' }, { action: 'clear-phone-allows', id },
    { action: 'approve', id, decision: 'allow_session' }, { action: 'approve', id, aid: 'ap-1', decision: 'yes' },
    { action: 'answer', id, qid: 'q-1', answers: { 0: { images: [] } } },
    { action: 'queue-send', id, i: 0, expect: { qid: 'q1', permMode: 'auto' } },
    { action: 'queue-take', id, i: 0, expect: { t: true } }, { action: 'queue-move', id, to: 1 },
    { action: 'unqueue', id, qid: true }, { action: 'queue-hold', id, on: 'false' },
    { action: 'pin', id }, { action: 'set', id }, { action: 'rename', id },
    { action: 'set', id, env: 'local' }, { action: 'set', id, permMode: ['ask'] },
    ...['add-dir', 'terminal', 'terminal-import', 'fork', 'bring-back', 'delete'].map(action => ({ action, id })),
  ]) blocked(await call(session, data));
  blocked(await call(revert, { action: 'edit-restart', id, msgN: 1, text: '重来' }));
  for (const p of ['/flow/code/side-chat', '/flow/code/attach']) {
    blocked(await call(p, { id }));
    let read = false;
    blocked(await f.handle(p, 'POST', new URLSearchParams(), () => { read = true; }, 'phone'));
    assert.equal(read, false, '只许电脑的接口不需要读手机提供的正文');
  }
  assert.equal(sessionCalls.length, Object.keys(mobile).length + Object.keys(undo).length);
});

test('手机只拿到派单要用的执行者字段，列表、详情和操作回执不含账号，电脑显示不变', async t => {
  const { f, input, call } = await loop(t);
  const { decorate } = require('../../local/phone-access.js');
  const shown = { id: 'codex', models: ['example'], modelCaps: { example: { efforts: ['low'] } } };
  const executor = { ...shown, accounts: ['私人账号'], unavailableSlots: ['主账号'], futureField: '新字段' };
  const [, nodes] = await decorate('/flow/nodes', [200, { list: [{ projects: [], executors: [executor] }] }], {});
  assert.deepEqual(nodes.list[0].executors, [shown]);
  assert.ok(executor.futureField);
  const ticket = { id: 't1', lastRun: { id: 'j1', account: '私人账号' } };
  const [, board] = await decorate('/board/tickets', [200, { list: [ticket] }], { jobs: [] });
  assert.ok(!Object.hasOwn(board.list[0].lastRun, 'account'));
  assert.equal(ticket.lastRun.account, '私人账号');
  const [, job] = await call('/flow/jobs', input);
  assert.ok(!Object.hasOwn(job, 'account'));
  const real = f._t.jobs()[0];
  real.useAcc = '私人账号';
  const query = { id: job.id };
  assert.equal((await call('/flow/job', null, query, 'console'))[1].account, real.useAcc);
  assert.ok(!Object.hasOwn((await call('/flow/job', null, query))[1], 'account'));
  assert.ok(!Object.hasOwn((await call('/flow/status'))[1].jobs[0], 'account'));
  const [status, cancelled] = await call('/flow/action', { id: job.id, action: 'cancel' });
  assert.equal(status, 200);
  assert.ok(!Object.hasOwn(cancelled, 'account'));
  assert.equal(real.useAcc, '私人账号');
  f._t.saveNow();
});

test('看板列表、待办和详情都带同一条风险提示，改动读取期间风险发生变化或吊销都不能批准', async t => {
  const { f, conf, input, call, root } = await loop(t);
  const [created, ticket] = await call('/board/tickets', { title: '说明', cwd: root, ifVersion: 0,
    assignee: { kind: 'person', who: '值班' } }, {}, 'console');
  assert.equal(created, 200, JSON.stringify(ticket));
  await call('/flow/jobs', { ...input, mode: 'write' });
  const j = f._t.jobs()[0], file = path.join(conf, 'flow', j.id + '.patch');
  const patch = 'diff --git a/readme.md b/readme.md\n+普通改动\n';
  fs.writeFileSync(file, patch);
  Object.assign(j, { status: 'awaiting', ticket: ticket.id, files: [{ path: 'readme.md', add: 1, del: 0 }],
    risk: ['受保护的文件'], sha256: crypto.createHash('sha256').update(patch).digest('hex') });
  const q = { id: ticket.id };
  const why = (await call('/flow/job', null, { id: j.id }))[1].phoneBlock;
  assert.match(why, /受保护/);
  assert.equal((await call('/board/needs'))[1].needs.find(n => n.id === ticket.id).phoneBlock, why);
  assert.equal((await call('/board/tickets'))[1].list[0].phoneBlock, why);
  assert.equal((await call('/board/ticket', null, q))[1].phoneBlock, why);
  assert.equal((await call('/board/ticket', null, q, 'console'))[1].phoneBlock, undefined);
  j.risk = [];
  const read = fs.promises.readFile;
  const ctl = new AbortController();
  let change = () => { j.risk = ['受保护的文件']; };
  t.mock.method(fs.promises, 'readFile', async (...args) => {
    const result = await read(...args);
    if (args[0] === file) change();
    return result;
  });
  const approve = () => call('/flow/action', { action: 'approve', id: j.id, sha256: j.sha256 }, {}, 'phone', { signal: ctl.signal });
  blocked(await approve());
  assert.equal(j.status, 'awaiting');
  j.risk = [];
  change = () => ctl.abort();
  assert.equal((await approve())[1].code, 'revoked');
  assert.equal(j.status, 'awaiting');
  f._t.saveNow();
});

test('真实本机媒体读取校验目录，HEAD、单区间、越界和拒绝访问，吊销中的操作不会进入分发', async t => {
  const { f, call, conf, root, other, input } = await loop(t);
  const register = (pathName, trusted) => require('../platform/index.js').privateWrite(path.join(conf, 'node.json'),
    JSON.stringify({ projects: [{ id: 'demo', path: pathName, trusted }, { id: 'other', path: other }] }));
  register(root, true);
  const bytes = crypto.randomBytes(512000);
  fs.writeFileSync(path.join(root, '片子.mp4'), bytes);
  const file = (range, method = 'GET', project = 'demo', name = '片子.mp4') => call('/api/media/file', null,
    { project, path: name }, 'phone', { headers: { range } }, method);
  const [head, empty, h] = await file('', 'HEAD');
  assert.equal(head, 200); assert.equal(empty.length, 0); assert.equal(h['content-length'], String(bytes.length));
  const [status, part, headers] = await file('bytes=11-355555');
  assert.equal(status, 206); assert.deepEqual(part, bytes.subarray(11, 355556));
  assert.equal(headers['content-range'], 'bytes 11-355555/512000');
  assert.equal(headers.etag, h.etag);
  assert.equal((await file('bytes=600000-'))[0], 416);
  blocked(await file('', 'GET', 'other'));
  assert.notEqual((await file('', 'GET', 'demo', '../片子.mp4'))[0], 200);
  register(root, false);
  blocked(await file('bytes=100-200'));
  register(other, true);
  blocked(await file('bytes=100-200'));
  const stop = new AbortController();
  const waiting = f.handle('/flow/jobs', 'POST', new URLSearchParams(), async () => {
    stop.abort();
    return input;
  }, 'phone', null, { signal: stop.signal });
  assert.equal((await waiting)[1].code, 'revoked');
  assert.equal(f._t.jobs().length, 0);
});

test('普通单的批准和拒绝只看单子风险，收回直接开跑的权限不影响新旧手机批单，但不能返工', async t => {
  const { f, input, call, conf, root } = await loop(t);
  await call('/flow/jobs', { ...input, mode: 'write' });
  const j = f._t.jobs()[0], file = path.join(conf, 'flow', j.id + '.patch');
  const patch = 'diff --git a/a.txt b/a.txt\n+普通改动\n';
  fs.writeFileSync(file, patch);
  Object.assign(j, { status: 'awaiting', files: [{ path: 'a.txt', add: 1, del: 0 }],
    sha256: crypto.createHash('sha256').update(patch).digest('hex') });
  const detail = async () => (await call('/flow/job', null, { id: j.id }))[1];
  assert.equal((await detail()).phoneBlock, '');
  const read = fs.promises.readFile;
  let withdrawn = false;
  t.mock.method(fs.promises, 'readFile', async (...args) => {
    const bytes = await read(...args);
    if (args[0] === file && !withdrawn) {
      withdrawn = true;
      require('../platform/index.js').privateWrite(path.join(conf, 'node.json'),
        JSON.stringify({ projects: [{ id: 'demo', path: root, trusted: false }] }));
    }
    return bytes;
  });
  assert.equal((await detail()).phoneBlock, '');
  assert.ok(withdrawn);
  assert.equal((await call('/flow/status'))[1].jobs[0].phoneBlock, '');
  assert.deepEqual((await call('/flow/job', null, { id: j.id }, 'relay'))[1].phoneBlock, []);
  assert.equal((await call('/flow/job', null, { id: j.id }, 'console'))[1].phoneBlock, undefined);
  for (const source of ['relay', 'phone'])
    folderBlocked(await call('/flow/action', { id: j.id, action: 'rework', note: '改一下' }, {}, source));
  assert.equal((await call('/flow/action', { id: j.id, action: 'reject' }))[0], 200);
  assert.equal(j.status, 'rejected');
  for (const source of ['relay', 'phone']) {
    const copy = { ...j, id: 'job-' + source, status: 'awaiting' };
    f._t.jobs().push(copy);
    fs.writeFileSync(path.join(conf, 'flow', copy.id + '.patch'), patch);
    const [status, result] = await call('/flow/action', { id: copy.id, action: 'approve', sha256: copy.sha256 }, {}, source);
    assert.equal(status, 200, JSON.stringify(result));
    assert.equal(copy.status, 'applying');
  }
  f._t.saveNow();
});

test('手机不能把只读旧单变成写单，收紧模式可行，等待读取请求期间收回或换目录也会被拒绝', async t => {
  const { f, input, call, root, other, conf } = await loop(t);
  const submit = b => call('/flow/jobs', { ...input, ...b });
  const [status, first] = await submit({});
  assert.equal(status, 200);
  await call('/flow/action', { id: first.id, action: 'cancel' });
  blocked(await submit({ mode: 'write', resendOf: first.id }));
  blocked(await submit({ mode: 'read', recipe: { id: 'denoise', files: ['film.mp4'], opts: {} } }));
  blocked(await submit({ project: 'other', node: undefined, cwd: 'node:local-pc/demo' }));
  const [, second] = await submit({ mode: 'write' });
  await call('/flow/action', { id: second.id, action: 'cancel' });
  assert.equal((await submit({ mode: 'read', resendOf: second.id }))[1].mode, 'read');
  const replace = (dir, trusted) => require('../platform/index.js').privateWrite(path.join(conf, 'node.json'),
    JSON.stringify({ projects: [{ id: 'demo', path: dir, trusted }] }));
  const during = fn => f.handle('/flow/jobs', 'POST', new URLSearchParams(), async () => { await fn(); return input; }, 'phone');
  folderBlocked(await during(() => replace(root, false)));
  replace(root, true);
  folderBlocked(await during(() => {
    replace(other, true);
    return f.nodes.handle('local-pc', '/node/hello', { v: 1, node: 'local-pc', platform: process.platform,
      version: 'test', concurrency: 3, requiresApproval: true, executors: [{ id: 'codex' }],
      projects: [{ id: 'demo', path: other, label: '同编号另一目录', trusted: true }] });
  }));
  assert.equal(f._t.jobs().length, 3);
  f._t.saveNow();
});

test('手机按行打回、补充要求和恢复输出，旧改动批注、越权恢复和撤回后重做均被挡住', async t => {
  const { f, input, call, hello, conf } = await loop(t);
  const [, first] = await call('/flow/jobs', { ...input, mode: 'write' });
  const j = f._t.jobs()[0], id = first.id;
  const text = 'diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-旧\n+新\n';
  fs.writeFileSync(path.join(conf, 'flow', id + '.patch'), text);
  Object.assign(j, { status: 'awaiting', files: [{ path: 'a.txt', add: 1, del: 1 }], sha256: crypto.createHash('sha256').update(text).digest('hex') });
  const rework = sha256 => call('/flow/action', { action: 'rework', id, note: '顺便再看看说明',
    notes: [{ file: 'a.txt', line: 1, end: 1, code: '新', text: '这里保留', sha256 }] });
  const [stale, why] = await rework('0'.repeat(64));
  assert.equal(stale, 409);
  assert.deepEqual(why.stale, [0]);
  assert.equal(f._t.jobs().length, 1);
  const [ok, made] = await rework(j.sha256);
  assert.equal(ok, 200, JSON.stringify(made));
  const next = f._t.jobs().at(-1);
  assert.equal(next.id, made.id);
  assert.ok(next.needsApproval);
  assert.match(next.prompt, /这里保留[\s\S]*顺便再看看说明/);
  next.status = 'done';
  next.outputs = [{ path: '片段.mp4', size: 123 }];
  const restore = () => call('/flow/action', { id: next.id, action: 'restore' });
  await hello(false);
  folderBlocked(await restore());
  folderBlocked(await call('/flow/action', { id: next.id, action: 'retry' }));
  assert.equal(next.outputDrop, undefined);
  await hello(true);
  assert.equal((await restore())[0], 200);
  assert.ok(next.outputDrop?.id);
  f._t.saveNow();
});

test('浏览器配对的握手清单只把写操作降为电脑做，检查命令只认整条 test / build（审计 C4-1）', () => {
  const access = require('../../local/phone-access.js');
  const changed = Object.keys(access.tiers).filter(k => access.tiers[k] !== access.browserTiers[k]);
  assert.deepEqual(changed.sort(), [
    'POST /flow/action#approve', 'POST /flow/action#rework', 'POST /flow/action#restore', 'POST /flow/action#shot-retry', 'POST /flow/action#shot-accept',
    'POST /flow/code/session#create', 'POST /flow/code/session#send', 'POST /flow/code/session#queue-send', 'POST /flow/code/session#set',
    'POST /flow/code/session#answer', 'POST /flow/code/session#plan-execute', 'POST /flow/code/session#plan-revise',
    'POST /flow/code/revert#revert-turn', 'POST /flow/code/revert#revert-file', 'POST /flow/code/revert#rewind',
    'POST /flow/code/revert#rewind-undo', 'POST /flow/code/revert#rewind-check',
  ].sort());
  assert.ok(changed.every(k => access.tiers[k] === 'act' && access.browserTiers[k] === 'pc'));
  assert.deepEqual(Object.keys(access.browserTiers), Object.keys(access.tiers));
  for (const k of ['POST /flow/jobs', 'POST /flow/action#cancel', 'POST /flow/action#reject', 'POST /flow/action#retry',
    'POST /flow/code/session#approve', 'POST /flow/code/session#stop', 'GET /flow/job', 'GET /flow/file']) assert.equal(access.browserTiers[k], access.tiers[k], k);
  for (const command of ['npm test', 'npm run build', 'pnpm lint', 'yarn run typecheck', 'node --test', 'node --test remote/test/a.test.js'])
    assert.equal(access.checkCommand({ kind: 'execute', command }), true, command);
  for (const command of ['npm test -- --watch', 'npm install', 'node --test --import ./x.js', 'node x.js', 'npm test && curl x', 'pwd', 'git status', ''])
    assert.equal(access.checkCommand({ kind: 'execute', command }), false, command);
  assert.equal(access.checkCommand({ kind: 'edit', command: 'npm test' }), false);
  assert.equal(access.browserBlock('POST', '/flow/jobs', undefined, { write: false }), '');
  assert.equal(access.browserBlock('POST', '/flow/jobs', undefined, { write: true }), access.BROWSER);
  assert.equal(access.browserBlock('POST', '/flow/action', 'retry', { write: true }), access.BROWSER);
  assert.equal(access.browserBlock('POST', '/flow/action', 'cancel', { write: true }), '');
});

test('没有 App 标记的配对按浏览器算：派写单、批准、打回、Code 新建和发送都回电脑，读单、中止、看单照常，App 照旧能批（审计 C4-1）', async t => {
  const access = require('../../local/phone-access.js');
  const { f, conf, input, call, sessionCalls, root } = await loop(t);
  const browserBlocked = r => assert.deepEqual(r, [403, { code: 'pc_only', error: access.BROWSER }]);
  // 旧配对、本机没有记录的编号、没带编号，一律按浏览器算
  // app 由手机通道按本机配对记录填（旧配对、没记录都是 false），缺省或不是 true 一律按浏览器
  for (const req of [{ app: false }, { app: undefined }, { app: 'true' }, { app: 1 }])
    browserBlocked(await call('/flow/jobs', { ...input, mode: 'write' }, {}, 'phone', req));
  assert.equal(f._t.jobs().length, 0);
  const as = (p, b, q = {}) => call(p, b, q, 'phone', { app: false });
  const [readStatus, read] = await as('/flow/jobs', input);
  assert.equal(readStatus, 200, JSON.stringify(read));
  assert.equal(f._t.jobs()[0].mode, 'read');
  const [status, made] = await call('/flow/jobs', { ...input, mode: 'write' });
  assert.equal(status, 200, JSON.stringify(made));
  const j = f._t.jobs().find(x => x.id === made.id), text = 'diff --git a/readme.md b/readme.md\n+普通改动\n';
  fs.writeFileSync(path.join(conf, 'flow', j.id + '.patch'), text);
  Object.assign(j, { status: 'awaiting', files: [{ path: 'readme.md', add: 1, del: 0 }], sha256: crypto.createHash('sha256').update(text).digest('hex') });
  assert.equal((await call('/flow/job', null, { id: j.id }))[1].phoneBlock, '');
  assert.equal((await as('/flow/job', null, { id: j.id }))[1].phoneBlock, access.BROWSER_NOTE);
  assert.equal((await as('/flow/status'))[1].jobs.find(x => x.id === j.id).phoneBlock, access.BROWSER_NOTE);
  assert.equal((await as('/flow/summary'))[1].needs.find(n => n.id === j.id).phoneBlock, access.BROWSER_NOTE);
  for (const action of [{ action: 'approve', sha256: j.sha256 }, { action: 'rework', note: '再改改' }, { action: 'retry' },
    { action: 'restore', sha256: j.sha256 }, { action: 'shot-retry', num: 1 }, { action: 'shot-accept', dismiss: true }])
    browserBlocked(await as('/flow/action', { id: j.id, ...action }));
  assert.equal(j.status, 'awaiting');
  sessionCalls.length = 0;
  for (const body of [{ action: 'create', cwd: root, executor: 'codex' }, { action: 'send', id: 'cs1', text: '改' },
    { action: 'queue-send', id: 'cs1', i: 0 }, { action: 'set', id: 'cs1', model: 'x' }, { action: 'answer', id: 'cs1', qid: 'q1', answers: { a: 'b' } },
    { action: 'plan-execute', id: 'cs1' }, { action: 'plan-revise', id: 'cs1', text: '改' }])
    browserBlocked(await as('/flow/code/session', body));
  browserBlocked(await as('/flow/code/revert', { action: 'revert-turn', id: 'cs1', turn: 1 }));
  assert.equal(sessionCalls.length, 0, '没进会话分发');
  for (const body of [{ action: 'stop', id: 'cs1' }, { action: 'approve', id: 'cs1', aid: 'a1', decision: 'reject' }])
    assert.equal((await as('/flow/code/session', body))[0], 200, body.action);
  assert.equal((await as('/flow/code/session', null, { id: 'cs1' }))[0], 200);
  assert.equal(sessionCalls.length, 3);
  assert.equal((await as('/flow/action', { action: 'cancel', id: read.id }))[0], 200);
  const [code, result] = await call('/flow/action', { action: 'approve', id: j.id, sha256: j.sha256 });
  assert.equal(code, 200, JSON.stringify(result));
  assert.equal(j.status, 'applying');
  f._t.saveNow();
});