'use strict';
// 内置流程「验收先行」：Codex 写验收测试（不跑验收、等你批准）→ 提交并锁定 → OpenCode 照测试做 → Codex 复查 → 提交
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const pipes = require('../flow-pipe.js');

function harness(t, saved = '', extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-pipe-accept-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const jobs = new Map(), created = [], commits = [], starts = [];
  let n = 0;
  const api = pipes({
    DIR: dir, EXEC: { codex: { name: 'Codex' }, opencode: { name: 'OpenCode' } },
    TERMINAL: new Set(['done', 'failed', 'cancelled', 'awaiting', 'applied', 'rejected', 'conflict']), PATCH_MAX: 1e6, TOO_LONG: '太长',
    risks: (j) => (j.acceptTests ? ['这是验收测试'] : []),
    readPatch: async () => ({ bytes: Buffer.from('diff --git a/x b/x') }), save() {},
    create: async (b, opts = {}) => {
      const j = { id: 'j' + ++n, ...b, status: 'running', files: [], ...(opts.acceptTests && { acceptTests: true }) };
      jobs.set(j.id, j); created.push(j); return j;
    },
    find: (id) => jobs.get(id),
    approve: async (j) => { j.status = 'applied'; return true; },
    reworkJob: async () => { throw new Error('不该返工'); },
    commitJob: async (j) => { j.commit = 'c' + j.id; commits.push(j.id); return 'abcdef0123456'; },
    findTpl: () => null, cancelJob() {}, event() {}, sourceOf: () => null, sourceParent: () => ({}),
    normJob: (b, def) => ({ executor: b.executor, mode: b.mode === 'write' ? 'write' : 'read', verify: b.verify === undefined ? undefined : String(b.verify), model: '', effort: b.effort || '', needs_approval: b.needs_approval ?? def }),
    usable: () => ['codex', 'opencode'], verifyFor: () => saved,
    onStart: (r, p) => { starts.push([r.prompt, p.id]); return { team: 'accept' }; },
    ...extra,
  });
  const post = (p, body) => api.handle(p, 'POST', new URLSearchParams(), async () => body);
  return { api, jobs, created, commits, starts, post, run: async (id) => (await api.handle('/flow/runs', 'GET', new URLSearchParams({ id })))[1] };
}

test('内置「验收先行」：列出来、不能改删；要目录和验收命令才开跑', async (t) => {
  const h = harness(t);
  const [, l] = await h.api.handle('/flow/pipes', 'GET', new URLSearchParams());
  const p = l.list.find((x) => x.name === '验收先行');
  assert.ok(p && p.builtin && p.needPrompt);
  assert.deepEqual(p.text.filter((_, i) => i !== 2), ['1. Codex 写验收测试（你过目）', '2. OpenCode 做（锁定第 1 步的测试）', '4. 提交到 git']);
  assert.match(p.text[2], /^3\. Codex 审查/);
  await assert.rejects(h.post('/flow/pipes', { action: 'delete', id: p.id }), /内置流程不能删/);
  await assert.rejects(h.post('/flow/pipes', { action: 'save', id: p.id, name: 'x', steps: [] }), /内置流程不能改/);
  await assert.rejects(h.post('/flow/pipes', { action: 'run', name: '验收先行', prompt: '加个函数' }), /要给目录/);
  await assert.rejects(h.post('/flow/pipes', { action: 'run', name: '验收先行', prompt: '加个函数', cwd: '/tmp/x' }), /要有验收命令/);
  assert.equal(h.created.length, 0);
});

test('验收先行走一遍：测试单不验收等批准 → 提交后锁定给 OpenCode → 复查通过 → 提交', async (t) => {
  const h = harness(t, 'npm test');
  const [, r0] = await h.post('/flow/pipes', { action: 'run', name: '验收先行', prompt: '加 add(a,b) 到 src/m.js', cwd: '/tmp/x' });
  await h.api._tick();
  const [tj] = h.created;
  assert.equal(tj.executor, 'codex'); assert.equal(tj.mode, 'write'); assert.equal(tj.verify, ''); assert.equal(tj.acceptTests, true);
  assert.equal(tj.needs_approval, true); assert.match(tj.prompt, /只写验收测试/); assert.equal(tj.lock, undefined);
  // 写完：等你批准（风险里有「这是验收测试」）
  tj.status = 'awaiting'; tj.files = [{ st: 'A', path: 'test/m.test.js' }, { st: 'D', path: 'old.txt' }];
  await h.api._tick();
  let r = await h.run(r0.id);
  assert.equal(r.status, 'waiting'); assert.equal(r.wait.kind, 'approve'); assert.equal(r.wait.job, tj.id);
  assert.ok(tj.waitAt > 0, '停下来等你时记下起点（你花的时间从这里算）');
  assert.deepEqual(h.starts, [['加 add(a,b) 到 src/m.js', 'b-accept']]); assert.equal(h.api.runSug(r0.id), 'accept');
  assert.equal(h.created.length, 1, '没批准之前不派下一单');
  tj.status = 'applied';
  await h.api._tick();
  const ij = h.created[1];
  assert.deepEqual(h.commits, [tj.id], '先提交测试再锁定');
  assert.equal(ij.executor, 'opencode'); assert.deepEqual(ij.lock, ['test/m.test.js']); assert.equal(ij.verify, undefined, '没给 verify 用目录保存的');
  assert.match(ij.prompt, /已经提交并锁定/);
  ij.status = 'awaiting'; ij.files = [{ st: 'M', path: 'src/m.js' }];
  await h.api._tick();
  const rv = h.created[2];
  assert.equal(rv.executor, 'codex'); assert.equal(rv.role, 'review'); assert.match(rv.prompt, /钻空子/);
  rv.status = 'done'; rv.answer = '没问题\n结论：通过';
  await h.api._tick();
  r = await h.run(r0.id);
  assert.equal(r.status, 'done'); assert.equal(ij.status, 'applied'); assert.deepEqual(h.commits, [tj.id, ij.id]);
});

test('这次给的验收命令填进照测试做那一环；测试一个没写就停下并带上回答', async (t) => {
  const h = harness(t);
  const [, r0] = await h.post('/flow/pipes', { action: 'run', name: '验收先行', prompt: '做点什么', cwd: '/tmp/x', verify: 'node --test' });
  await h.api._tick();
  const [tj] = h.created;
  assert.equal(tj.verify, '', '写测试那一环不跑验收');
  tj.status = 'done'; tj.answer = '需求要补：没说函数放哪个文件、叫什么';
  await h.api._tick();
  const r = await h.run(r0.id);
  assert.equal(r.status, 'failed'); assert.match(r.why, /没写出验收测试.*需求要补/);
  assert.equal(h.created.length, 1);
  assert.equal(r.steps[1].job.verify, 'node --test');
});

test('自己存的流程：lockFrom 只能指向前面「写验收测试」的那一环', async (t) => {
  const h = harness(t);
  const job = (x) => ({ type: 'job', job: { executor: 'opencode', mode: 'write' }, ...x });
  await assert.rejects(h.post('/flow/pipes', { action: 'save', name: 'a', steps: [job({}), job({ lockFrom: 0 })] }), /只能锁定/);
  await assert.rejects(h.post('/flow/pipes', { action: 'save', name: 'a', steps: [job({ tests: true }), job({ lockFrom: 0, job: { executor: 'opencode', mode: 'write', verify: '' } })] }), /要跑验收命令/);
  const [, p] = await h.post('/flow/pipes', { action: 'save', name: 'a', steps: [job({ tests: true, job: { executor: 'codex', mode: 'write', verify: 'npm test' } }), job({ lockFrom: 0 })] });
  assert.equal(p.steps[0].job.verify, '', '写测试那一环不带验收'); assert.equal(p.steps[1].lockFrom, 0);
});

test('定时任务还在用的流程不能删（防删了流程留下每次都失败的幽灵定时）', async (t) => {
  const using = new Map();
  const h = harness(t, '', { schedsUsing: (id) => using.get(id) || [] });
  const job = (x) => ({ type: 'job', job: { executor: 'opencode', mode: 'write' }, ...x });
  const [, p] = await h.post('/flow/pipes', { action: 'save', name: '每晚整理', steps: [job({})] });
  using.set(p.id, ['夜间整理', '周末整理']);
  await assert.rejects(h.post('/flow/pipes', { action: 'delete', id: p.id }), /定时任务还在用这个流程：夜间整理、周末整理/);
  const [, l1] = await h.api.handle('/flow/pipes', 'GET', new URLSearchParams());
  assert.ok(l1.list.some((x) => x.id === p.id), '没删掉');
  using.delete(p.id);
  const [code] = await h.post('/flow/pipes', { action: 'delete', id: p.id });
  assert.equal(code, 200);
  const [, l2] = await h.api.handle('/flow/pipes', 'GET', new URLSearchParams());
  assert.ok(!l2.list.some((x) => x.id === p.id));
});
