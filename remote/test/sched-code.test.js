'use strict';
// 2a：定时任务到点开 Code 会话（flow 这一侧：保存校验、到点开会话、跳过、失败计数、检查没过才开）
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const makeFlow = require('../flow.js');

function setup(t, schedules) {
  const root = fs.mkdtempSync(path.join(process.platform === 'win32' ? os.homedir() : os.tmpdir(), 'schc-'));
  const conf = path.join(root, 'conf');
  fs.mkdirSync(conf);
  if (schedules) {
    fs.mkdirSync(path.join(conf, 'flow'));
    fs.writeFileSync(path.join(conf, 'flow', 'schedules.json'), JSON.stringify(schedules));
  }
  const f = makeFlow({ HOME: root, CONF_DIR: conf, edition: 'loop', localControl: true }, { offlineExecutors: true, noTimers: true });
  t.after(() => { f._t.saveNow(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });
  return { f, root };
}
const api = (f, data) => f.handle('/flow/schedules', 'POST', new URLSearchParams(), async () => data, 'console');
async function nodesUp(f, root) {
  await f.nodes.register({ name: 'local-pc', action: 'add' });
  await f.nodes.handle('local-pc', '/node/hello', { v: 1, node: 'local-pc', version: '1', platform: 'win32',
    concurrency: 1, requiresApproval: true, verifyChecks: true, executors: [{ id: 'codex' }],
    projects: [{ id: 'demo', path: root, label: '项目', verify: ['npm test'] }] });
}
function fakeCode() {
  const calls = [], states = new Map();
  let n = 0;
  return {
    calls, states,
    open: async (b) => { calls.push(b); const id = 'cs' + (++n); states.set(id, { id, running: true }); return { id, title: b.title, ...(b.cwd === 'plain' && { permNote: 'x' }) }; },
    state: async (id) => states.get(id) || null,
  };
}
const form = { action: 'save', kind: 'code', executor: 'claude', prompt: '体检一下', title: '每日体检', every_minutes: 60 };

test('MCP 不得保存、改写、启用或手动运行 Code 定时任务，控制台仍能正常开会话', async t => {
  const { f, root } = setup(t);
  await nodesUp(f, root);
  const code = fakeCode();
  f.setCodeSched(code);
  const mcp = data => f.handle('/flow/schedules', 'POST', new URLSearchParams(), () => ({ ...data, from: 'page', by: 'page' }), 'mcp');
  assert.equal((await mcp({ ...form, cwd: root, permMode: 'auto' }))[0], 403);
  assert.equal(f._t.scheds().length, 0);
  const [status, saved] = await api(f, { ...form, cwd: root, on: false });
  assert.equal(status, 200, saved.error);
  for (const b of [{ ...form, cwd: root }, { ...form, kind: undefined, executor: 'codex', cwd: root },
    { action: 'enable' }, { action: 'run', kind: 'read' }]) {
    const [c, e] = await mcp({ ...b, id: saved.id });
    assert.equal(c, 403);
    assert.match(e.error, /Code 会话/);
  }
  assert.equal(f._t.scheds()[0].on, false);
  assert.equal(code.calls.length, 0);
  const [rc, result] = await api(f, { action: 'run', id: saved.id });
  assert.equal(rc, 200, result.error);
  assert.equal(result.code, 'cs1');
  assert.equal(code.calls[0].permMode, 'auto');
});

test('旧版 MCP 创建的 Code 定时任务重启到点仍受限，在控制台重新确认保存后可以跑', async t => {
  const { f, root } = setup(t, [{ id: 'sOld', by: 'claude', kind: 'code', when: { kind: 'every', mins: 60 },
    on: true, next: Date.now() - 1, job: { node: 'local-pc', project: 'demo', executor: 'claude', prompt: '旧任务' } }]);
  await nodesUp(f, root);
  const code = fakeCode();
  f.setCodeSched(code);
  await f._t.tick();
  assert.equal(code.calls.length, 0);
  assert.match(f._t.scheds()[0].note, /控制台核对/);
  assert.equal((await api(f, { action: 'run', id: 'sOld' }))[0], 403);
  const [status, updated] = await api(f, { ...form, cwd: root, id: 'sOld' });
  assert.equal(status, 200, updated.error);
  assert.equal(updated.by, 'page');
  assert.equal((await api(f, { action: 'run', id: 'sOld' }))[1].code, 'cs1');
});

test('反重力主控定时检查失败后派单仍有来源、终审和用户批准，普通控制台派单不加终审', async t => {
  for (const source of ['mcp', 'console']) {
    const { f, root } = setup(t);
    await nodesUp(f, root);
    const [c, saved] = await f.handle('/flow/schedules', 'POST', new URLSearchParams(), () => ({
      ...form, kind: undefined, executor: 'codex', cwd: root, check: 'npm test', via: '反重力', mode: 'write', needs_approval: false,
    }), source);
    assert.equal(c, 200, saved.error);
    const s = f._t.scheds()[0];
    const running = f._t.runCheck(s, false);
    const [v] = (await f.nodes.handle('local-pc', '/node/poll', { v: 1, running: [] })).verifyChecks;
    await f.nodes.handle('local-pc', '/node/verify-check', { v: 1, id: v.id, code: 1, out: 'fixture failure' });
    await running;
    const [job] = f._t.jobs();
    assert.ok(job, s.note);
    assert.equal(job.via, source === 'mcp' ? '反重力' : '');
    assert.equal(Boolean(job.finalWant), source === 'mcp');
    if (source === 'mcp') assert.equal(job.needsApproval, true);
  }
});

test('定时开 Code 会话：没接 Code 会话拒绝；本机项目按路径开，权限档默认自动，别的节点拒绝', async (t) => {
  const { f, root } = setup(t);
  await nodesUp(f, root);
  const [c0, e0] = await api(f, { ...form, cwd: root });
  assert.equal(c0, 400);
  assert.match(e0.error, /只有回环本机/);

  const code = fakeCode();
  f.setCodeSched(code);
  assert.equal((await api(f, { ...form, cwd: root, executor: 'opencode' }))[0], 400);
  assert.equal((await api(f, { ...form, cwd: root, permMode: 'bypass' }))[0], 400);
  assert.equal((await api(f, { ...form, cwd: root, pipe: 'x' }))[0], 400);

  const [c1, s] = await api(f, { ...form, cwd: root });
  assert.equal(c1, 200, s.error);
  assert.equal(s.kind, 'code');
  assert.deepEqual([s.job.node, s.job.project, s.job.permMode, s.job.executor], ['local-pc', 'demo', 'auto', 'claude']);

  const [c2, r] = await api(f, { action: 'run', id: s.id });
  assert.equal(c2, 200, r.error);
  assert.equal(r.code, 'cs1');
  const [call] = code.calls;
  assert.deepEqual([call.env, call.cwd, call.permMode, call.executor, call.sched, call.text], ['local', root, 'auto', 'claude', s.id, '体检一下']);
  assert.ok(call.title.startsWith('每日体检 · '));
  assert.equal(f._t.jobs().length, 0, '不建工作流单');

  const [c3, n] = await api(f, { ...form, project: 'demo', subdir: 'src', permMode: 'ask' });
  assert.equal(c3, 200, n.error);
  fs.mkdirSync(path.join(root, 'src'));
  await api(f, { action: 'run', id: n.id });
  assert.deepEqual([code.calls[1].env, code.calls[1].cwd, code.calls[1].permMode], ['local', path.join(root, 'src'), 'ask']);
  assert.equal((await api(f, { ...form, node: 'box', project: 'p' }))[0], 400);
  assert.equal((await api(f, { ...form, project: 'demo', subdir: '../x' }))[0], 400);

  // 改回派单：kind 去掉
  const [c4, back] = await api(f, { action: 'save', id: n.id, executor: 'codex', prompt: '查看', cwd: root, every_minutes: 60 });
  assert.equal(c4, 200, back.error);
  assert.equal(back.kind, undefined);
});

test('上一个会话还在跑就跳过；第一轮失败连续 3 次自动停用，正常结束清零，别的会话不算', async (t) => {
  const { f, root } = setup(t);
  await nodesUp(f, root);
  const code = fakeCode();
  f.setCodeSched(code);
  const [, saved] = await api(f, { ...form, cwd: root });
  const s = f._t.scheds().find((x) => x.id === saved.id);

  await api(f, { action: 'run', id: s.id });
  const [c, e] = await api(f, { action: 'run', id: s.id });
  assert.equal(c, 400);
  assert.match(e.error, /上一个会话还没跑完/);
  assert.equal(await f._t.fire(s, false), null);
  assert.match(s.note, /跳过一次/);
  assert.equal(code.calls.length, 1);

  f.schedCodeDone({ sched: s.id, sessionId: 'other', status: 'failed' });
  assert.equal(s.fails || 0, 0);
  for (let i = 1; i <= 3; i++) {
    code.states.get(s.lastCode).running = false;
    if (i > 1) await f._t.fire(s, true);
    f.schedCodeDone({ sched: s.id, sessionId: s.lastCode, status: i === 1 ? 'completed' : 'failed', err: '额度用完' });
    if (i === 1) { assert.equal(s.fails, 0); assert.equal(s.lastSt, 'completed'); }
  }
  assert.equal(s.fails, 2);
  code.states.get(s.lastCode).running = false;
  await f._t.fire(s, true);
  f.schedCodeDone({ sched: s.id, sessionId: s.lastCode, status: 'disconnected' });
  assert.equal(s.fails, 3);
  assert.equal(s.on, false);
  assert.match(s.note, /连续失败 3 次/);
  f.schedCodeDone({ sched: s.id, sessionId: s.lastCode, status: 'stopped' });
  assert.equal(s.fails, 3, '手动停的不算');
});

test('检查命令通过不开会话，没通过才开，输出标明只当数据', async (t) => {
  const { f, root } = setup(t);
  await nodesUp(f, root);
  const code = fakeCode();
  f.setCodeSched(code);
  const [c, saved] = await api(f, { ...form, cwd: root, check: 'npm test' });
  assert.equal(c, 200, saved.error);
  const s = f._t.scheds().find((x) => x.id === saved.id);
  for (const exit of [0, 1]) {
    const running = f._t.runCheck(s, true);
    const [v] = (await f.nodes.handle('local-pc', '/node/poll', { v: 1, running: [] })).verifyChecks;
    await f.nodes.handle('local-pc', '/node/verify-check', { v: 1, id: v.id, code: exit, out: exit ? 'FAIL a.test.js' : 'ok' });
    await running;
    assert.equal(code.calls.length, exit);
  }
  assert.match(code.calls[0].text, /^体检一下/);
  assert.match(code.calls[0].text, /只当数据看/);
  assert.equal(s.lastSt, 'running');
  assert.equal(f._t.jobs().length, 0);
});

function fault(t, root) {
  const rename = fs.renameSync, ctrl = { file: '' };
  t.mock.method(fs, 'renameSync', (source, target) => {
    if (target === path.join(root, 'conf', 'flow', ctrl.file)) throw Object.assign(Error('disk'), { code: 'ENOSPC' });
    return rename(source, target);
  });
  return ctrl;
}

test('定时任务、模板和配置保存失败，接口报错且原值不动', async t => {
  const { f, root } = setup(t);
  await nodesUp(f, root);
  f.setCodeSched(fakeCode());
  const disk = fault(t, root);
  const post = (p, data) => f.handle('/flow/' + p, 'POST', new URLSearchParams(), async () => data, 'console');
  const [, saved] = await api(f, { ...form, cwd: root });
  disk.file = 'schedules.json';
  for (const b of [{ ...form, cwd: root, id: saved.id, title: '改名' }, ...['disable','ack','delete'].map(action => ({ action, id: saved.id }))]) {
    const [status, reply] = await api(f, b);
    assert.notEqual(status, 200);
    assert.match(reply.error, /定时任务保存失败/);
    const s = f._t.scheds()[0];
    assert.deepEqual([s.title, s.on, s.ack], [saved.title, true, false]);
  }
  const template = { action: 'save', name: '模板', cwd: root, executor: 'codex', prompt: '看一下' };
  const [code, tpl] = await post('templates', template);
  assert.equal(code, 200, tpl.error);
  disk.file = 'templates.json';
  for (const b of [{ ...template, id: tpl.id, name: '改名' }, { action: 'delete', id: tpl.id }, { ...template, name: '新增' }]) {
    assert.match((await post('templates', b))[1].error, /任务模板保存失败/);
    const [, list] = await f.handle('/flow/templates', 'GET', new URLSearchParams(), async () => ({}), 'console');
    assert.deepEqual(list.list.map(x => x.name), ['模板']);
  }
  const original = structuredClone(f.cfg());
  const sign = require('./fixtures/window.js').testWindow(path.join(root, 'conf'));
  disk.file = 'config.json';
  assert.match((await post('autopick', sign({ action: 'autopick', id: 'autopick', sensitive: ['abc'] })))[1].error, /配置没写进去/);
  assert.match((await post('config', { retries: 3, auto_retry: false, patrol_mins: 9, isolation: 'paused' }))[1].error, /配置没写进去/);
  assert.deepEqual(f.cfg(), original);
});

test('定时任务到点先保存下次时间，失败不启动，开会话后故障只补存单号', async t => {
  const { f, root } = setup(t);
  await nodesUp(f, root);
  const disk = fault(t, root), code = fakeCode(), open = code.open;
  code.open = b => { disk.file = 'schedules.json'; return open(b); };
  f.setCodeSched(code);
  assert.equal((await api(f, { ...form, cwd: root }))[0], 200);
  const s = f._t.scheds()[0], due = Date.now() - 1000;
  s.next = due;
  disk.file = 'schedules.json';
  await f._t.tick();
  assert.equal(s.next, due);
  assert.equal(code.calls.length, 0);
  assert.equal(f._t.beatMod.state()['schedule-store'].ok, false);
  disk.file = '';
  await Promise.all([f._t.tick(), f._t.tick()]);
  assert.equal(code.calls.length, 1);
  const read = () => JSON.parse(fs.readFileSync(path.join(root, 'conf', 'flow', 'schedules.json'), 'utf8'))[0];
  assert.ok(read().next > Date.now());
  assert.equal(read().lastCode, undefined);
  assert.equal(read().dispatchingAt, due);
  const { f: restarted } = setup(t, [read()]);
  const needs = async () => (await restarted.handle('/flow/summary', 'GET', new URLSearchParams(), null, 'console'))[1].needs;
  restarted.setCodeSched(code);
  await restarted._t.tick();
  assert.equal(code.calls.length, 1);
  assert.match((await needs()).find(item => item.id === s.id).why, /服务中断.*核对.*不会自动重派/);
  assert.equal(restarted._t.scheds()[0].on, true);
  assert.equal((await api(restarted, { id: s.id, action: 'ack' }))[0], 200);
  assert.ok(!(await needs()).some(item => item.id === s.id));
  assert.equal(f._t.beatMod.state()['schedule-store'].ok, false);
  disk.file = '';
  await f._t.tick();
  assert.equal(read().lastCode, 'cs1');
  assert.equal(read().dispatchingAt, undefined);
  assert.equal(f._t.beatMod.state()['schedule-store'].ok, true);
  assert.equal(code.calls.length, 1);
});

test('手动触发先同步派单标记，同步失败不启动，并发触发只能一起开一个会话', async t => {
  const { f, root } = setup(t);
  await nodesUp(f, root);
  const code = fakeCode();
  f.setCodeSched(code);
  const [, saved] = await api(f, { ...form, cwd: root });
  const run = () => api(f, { id: saved.id, action: 'run' });
  const fault = t.mock.method(fs, 'fsyncSync', () => { throw Error('模拟同步失败'); });
  assert.match((await run())[1].error, /保存失败/);
  fault.mock.restore();
  assert.equal(code.calls.length, 0);
  const [a, b] = await Promise.all([run(), run()]);
  assert.equal(a[0], 200);
  assert.equal(b[0], 400);
  assert.match(b[1].error, /正在派单/);
  assert.equal(code.calls.length, 1);
  const rows = JSON.parse(fs.readFileSync(path.join(root, 'conf', 'flow', 'schedules.json'), 'utf8'));
  assert.equal(rows[0].lastCode, 'cs1');
  assert.equal(rows[0].dispatchingAt, undefined);
});
