'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const pipes = require('../flow-pipe.js');
const { writeJson, readJson } = require('../jsonfile.js');

function fixture(t, initial = []) {
  const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-persist-'));
  t.after(() => fs.rmSync(DIR, { recursive: true, force: true }));
  const file = path.join(DIR, 'runs.json');
  assert.equal(writeJson(file, initial), true);
  const jobs = [], beats = [], events = [];
  const state = { jobs, beats, events, saved: () => readJson(file), blocked: '' };
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (src, dest) => {
    if (dest === path.join(DIR, state.blocked)) throw Object.assign(Error('磁盘满'), { code: 'ENOSPC' });
    rename(src, dest);
  });
  const open = () => pipes({
    DIR, EXEC: { codex: { name: 'Codex' } }, TERMINAL: new Set(['done']),
    normJob: b => b, sourceOf: () => null, find: id => jobs.find(j => j.id === id),
    event: (_, msg) => events.push(msg), beat: (...args) => beats.push(args),
    async create(body) {
      const j = { id: 'j' + jobs.length, status: 'done', ...body };
      jobs.push(j);
      if (state.failAfter) state.blocked = 'runs.json';
      return j;
    },
  });
  state.reopen = () => { state.api = open(); };
  state.reopen();
  state.post = (p, b, signed = true) => state.api.handle('/flow/' + p, 'POST', new URLSearchParams(), async () => b, signed);
  state.list = async () => (await state.api.handle('/flow/runs', 'GET', new URLSearchParams()))[1].list;
  return state;
}

const step = { type: 'job', job: { mode: 'read', executor: 'codex' } };
const active = { id: 'old', pipe: 'p', name: '等确认', steps: [{ type: 'confirm' }, step], i: 1,
  jobs: [], status: 'waiting', wait: { kind: 'confirm', why: '等确认' }, prompt: '看改动' };

test('展示和存储上限只针对已结束的运行，重启后旧流程仍能确认', async t => {
  const history = Array.from({ length: 52 }, (_, i) => ({ id: 'done' + i, steps: [], status: 'done' }));
  const f = fixture(t, [active, ...history, { ...active, id: 'other', pipe: 'other' }]);
  assert.equal((await f.list()).length, 22);
  assert.ok((await f.list()).some(x => x.id === 'old'));
  await f.post('runs', { id: 'other', action: 'stop' });
  assert.equal(f.saved().length, 41);
  assert.equal(f.saved()[0].id, 'old');
  f.reopen();
  assert.ok(f.api.activeRunIds().has('old'));
  assert.equal((await f.post('runs', { id: 'old', action: 'continue' }))[0], 200);
  await f.api._tick();
  assert.equal(f.jobs.length, 1);
  assert.equal(f.saved().length, 40);
  await assert.rejects(f.api.handle('/flow/runs', 'GET', new URLSearchParams({ id: 'done0' })), /没有这次运行/);
});

test('定义、启动、确认和停止写入失败不切换内存、不发通知、不派单', async t => {
  const f = fixture(t, [active]);
  const b = { name: '示例', action: 'save', steps: [step] };
  const [, p] = await f.post('pipes', b);
  f.blocked = 'pipes.json';
  await assert.rejects(f.post('pipes', { ...b, id: p.id, name: '修改' }), /流程定义保存失败/);
  await assert.rejects(f.post('pipes', { action: 'delete', id: p.id }), /保存失败/);
  assert.equal(f.api.findPipe(p.id).name, b.name);
  f.blocked = 'runs.json';
  await assert.rejects(f.api.start(p.id, { prompt: '执行' }), /运行记录保存失败/);
  for (const action of ['continue', 'stop']) await assert.rejects(f.post('runs', { id: active.id, action }), /保存失败/);
  await f.api._tick();
  assert.deepEqual(f.saved(), [active]);
  assert.deepEqual((await f.list()).map(x => x.status), ['waiting']);
  assert.equal(f.events.length + f.jobs.length, 0);
});

test('后台推进写入失败时先补存，重启读到未完成的派单标记必须人工核对', async t => {
  const f = fixture(t, [{ ...active, status: 'running', wait: null }]);
  f.blocked = 'runs.json';
  await f.api._tick();
  assert.equal(f.jobs.length, 0);
  assert.equal(f.beats.at(-1)[0], false);
  f.blocked = '';
  f.failAfter = true;
  await f.api._tick();
  await f.api._tick();
  assert.equal(f.jobs.length, 1);
  assert.equal(f.saved()[0].dispatching, true);
  const beforeRestart = f.api;
  f.reopen();
  await f.api._tick();
  assert.match(f.api.needs()[0].why, /核对已有任务/);
  assert.equal((await f.post('runs', { id: 'old', action: 'continue' }, false))[0], 403);
  f.blocked = '';
  await beforeRestart._tick();
  assert.equal(f.jobs.length, 1, '重试存盘不重新派单');
  assert.equal(f.saved()[0].status, 'done');
  assert.equal(f.saved()[0].jobs[0].id, 'j0');
  assert.equal(f.beats.at(-1)[0], true);
});
