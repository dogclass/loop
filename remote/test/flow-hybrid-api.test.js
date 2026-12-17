'use strict';
// N1 ② 视频文件夹混合存底（VPS 侧）：节点回报这一单的输出和原片核对结果；「恢复原样」让节点删掉 输出/<单号>/
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const makeFlow = require('../flow.js');
const proto = require('../node-proto.js');
const { testWindow } = require('./fixtures/window.js');

async function setup(t, hello = {}) {
  const root = fs.mkdtempSync(path.join(process.platform === 'win32' ? os.homedir() : os.tmpdir(), 'hybrid-api-'));
  const conf = path.join(root, 'conf');
  fs.mkdirSync(conf);
  const f = makeFlow({ HOME: root, CONF_DIR: conf }, { offlineExecutors: true, noTimers: true });
  t.after(() => { f._t.saveNow(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });
  const sign = testWindow(conf);
  await f.nodes.register({ action: 'add', name: 'worker' });
  await f.nodes.handle('worker', '/node/hello', JSON.parse(JSON.stringify({ v: 1, node: 'worker', version: '1', platform: 'linux', sandboxed: 'bwrap', concurrency: 1,
    requiresApproval: false, executors: [{ id: 'opencode' }], projects: [{ id: 'video', label: '视频', path: '/v' }], outputDrop: true, ...hello }))); // 去掉值为 undefined 的字段（旧版本节点不带）
  const poll = () => f.nodes.handle('worker', '/node/poll', { v: 1, running: [] });
  const act = b => f.handle('/flow/action', 'POST', new URLSearchParams(), () => sign(b), 'console');
  const detail = id => f.handle('/flow/job', 'GET', new URLSearchParams({ id }), () => ({}), 'console');
  // 只读单跑完：带输出、可选原片核对结果
  async function finished(extra = {}) {
    const j = await f._t.create({ node: 'worker', project: 'video', executor: 'opencode', mode: 'read', prompt: '给第 3 集降噪' });
    const [spec] = (await poll()).jobs;
    await f.nodes.handle('worker', '/node/result', { v: 1, id: j.id, attempt: spec.attempt, status: 'ok', answer: '降噪完成', rounds: 1, files: [], verifies: [],
      outputs: [{ path: '第3集-降噪.mp4', size: 3 << 20 }, { path: '分镜/镜头1.mp4', size: 2048 }], ...extra });
    return j;
  }
  return { f, poll, act, detail, finished };
}

test('节点回报格式：输出路径只许在这一单的输出文件夹里，原片清单有上限', () => {
  const base = { v: 1, id: 'j1', attempt: 1, status: 'ok', answer: '', rounds: 1, files: [], verifies: [] };
  assert.ok(proto.checkResult({ ...base, outputs: [{ path: '分镜/镜头1.mp4', size: 1 }], mediaChanged: ['a.mp4'] }));
  for (const bad of ['../x.mp4', '/etc/passwd', 'C:/x', 'a/../../b']) assert.throws(() => proto.checkResult({ ...base, outputs: [{ path: bad, size: 1 }] }), /outputs/);
  assert.throws(() => proto.checkResult({ ...base, outputs: [{ path: 'a', size: 1, extra: 1 }] }), /outputs/);
  assert.throws(() => proto.checkResult({ ...base, mediaChanged: Array(21).fill('a') }), /mediaChanged/);
  assert.throws(() => proto.checkHello({ v: 1, node: 'w', version: 't', platform: 'linux', concurrency: 1, requiresApproval: false, executors: [], projects: [], outputDrop: 'yes' }), /outputDrop/);
});

test('跑完记下输出，详情列出来；原片被动过要拦下等你看', async t => {
  const { f, detail, finished } = await setup(t);
  const j = await finished();
  const [, d] = await detail(j.id);
  assert.equal(d.outputs, 2);
  assert.deepEqual(d.outputList.map(o => o.path), ['第3集-降噪.mp4', '分镜/镜头1.mp4']);
  assert.equal(d.mediaChanged, undefined);
  const k = await finished({ mediaChanged: ['第3集/原片.mp4'] });
  const kj = f._t.jobs().find(x => x.id === k.id);
  assert.equal(kj.needsApproval, true);
  assert.ok(/原片被动过（第3集\/原片\.mp4）/.test(String(kj.log)));
});

test('恢复原样：要窗口确认；节点下次轮询收到删输出请求，回执后单上记「已恢复」', async t => {
  const { f, poll, act, finished } = await setup(t);
  const j = await finished();
  const [denied] = await f.handle('/flow/action', 'POST', new URLSearchParams(), () => ({ id: j.id, action: 'restore' }), 'console');
  assert.equal(denied, 403, '没有窗口签名不能删');
  const [code, r] = await act({ id: j.id, action: 'restore' });
  assert.equal(code, 200, r.error);
  const reply = await poll();
  assert.equal(reply.outputDrops.length, 1);
  const drop = reply.outputDrops[0];
  assert.deepEqual({ job: drop.job, project: drop.project }, { job: j.id, project: 'video' });
  assert.equal((await act({ id: j.id, action: 'restore' }))[0] >= 400, false, '回执前再点：请求换新，不报错');
  const again = (await poll()).outputDrops[0];
  await f.nodes.handle('worker', '/node/output-drop', { id: drop.id, ok: true }); // 旧请求号：忽略
  assert.ok(!f._t.jobs().find(x => x.id === j.id).outputsDropped);
  await f.nodes.handle('worker', '/node/output-drop', { id: again.id, ok: true });
  const done = f._t.jobs().find(x => x.id === j.id);
  assert.ok(done.outputsDropped);
  assert.ok(/已删掉这一单的输出/.test(String(done.log)));
  assert.equal((await poll()).outputDrops, undefined);
  const [code2, r2] = await act({ id: j.id, action: 'restore' });
  assert.equal(code2, 400); assert.match(r2.error, /已经恢复过了/);
});

test('删失败写进单子说清怎么办；旧版本节点不支持就提示更新；没有输出的单不给恢复原样', async t => {
  const { f, poll, act, finished } = await setup(t);
  const j = await finished();
  await act({ id: j.id, action: 'restore' });
  const drop = (await poll()).outputDrops[0];
  await f.nodes.handle('worker', '/node/output-drop', { id: drop.id, ok: false, error: '删输出失败：文件被占用' });
  const jj = f._t.jobs().find(x => x.id === j.id);
  assert.ok(!jj.outputsDropped);
  assert.ok(/删输出失败：删输出失败：文件被占用|删输出失败：文件被占用.*再点一次恢复原样/.test(String(jj.log)));
  await act({ id: j.id, action: 'restore' }); // 再点一次重新请求
  const retry = (await poll()).outputDrops[0];
  await assert.rejects(f.nodes.handle('worker', '/node/output-drop', { id: retry.id, ok: 'yes' }), /回执格式无效/);

  const plain = await f._t.create({ node: 'worker', project: 'video', executor: 'opencode', mode: 'read', prompt: '看看' });
  const [code, r] = await act({ id: plain.id, action: 'restore' });
  assert.equal(code, 400); assert.match(r.error, /没有输出文件夹/);

  const old = await setup(t, { outputDrop: undefined });
  const oj = await old.finished();
  const [oc, or] = await old.act({ id: oj.id, action: 'restore' });
  assert.equal(oc, 409); assert.match(or.error, /版本太旧/);
});

test('N1 ③ 说「拼起来」自动接上一步：等没做完的上游，放行后节点拿到上游各单的输出清单', async t => {
  const { f, poll, finished } = await setup(t, { chainInputs: true });
  const done = await finished();
  // 第 4 集还在跑
  const running = await f._t.create({ node: 'worker', project: 'video', executor: 'opencode', mode: 'write', prompt: '给第 4 集降噪' });
  const [runSpec] = (await poll()).jobs;
  assert.equal(runSpec.id, running.id);
  const merge = await f._t.create({ node: 'worker', project: 'video', executor: 'opencode', mode: 'write', prompt: '把第 3、4 集拼起来' });
  const mj = () => f._t.jobs().find(x => x.id === merge.id);
  assert.deepEqual(mj().waitFor, [done.id, running.id]);
  assert.match(mj().chain.why, /拿 2 单的输出当输入（还有 1 单没做完或等你批准/);
  assert.ok(String(mj().log).includes('接着上一步做'));
  assert.deepEqual((await poll()).jobs.map(s => s.id), [], '上游没做完不开跑');
  await f.nodes.handle('worker', '/node/result', { v: 1, id: running.id, attempt: runSpec.attempt, status: 'ok', answer: '好了', rounds: 1, files: [], verifies: [],
    outputs: [{ path: '第4集-降噪.mp4', size: 1 << 20 }] });
  await f._t.refreshJobDependencies();
  let spec;
  for (let i = 0; i < 20 && !spec; i++) { spec = (await poll()).jobs.find(s => s.id === merge.id); if (!spec) await new Promise(r => setTimeout(r, 20)); }
  assert.ok(spec, '上游做完后放行');
  assert.deepEqual(spec.inputs, [{ job: done.id, files: ['第3集-降噪.mp4', '分镜/镜头1.mp4'] }, { job: running.id, files: ['第4集-降噪.mp4'] }]);
  assert.ok(proto.checkSpec(JSON.parse(JSON.stringify(spec))));
  assert.ok(proto.startFields(spec).inputs, '输入清单进签名');
  // 没说接着做的单不接
  const plain = await f._t.create({ node: 'worker', project: 'video', executor: 'opencode', mode: 'write', prompt: '给第 5 集调色' });
  assert.equal(f._t.jobs().find(x => x.id === plain.id).waitFor, undefined);
});

test('N1 ③ 旧版本节点不认输入清单：照样接上一步、等上游，只是 spec 不带 inputs；协议拒绝越界的输入路径', async t => {
  const { f, poll, finished } = await setup(t);
  const done = await finished();
  const merge = await f._t.create({ node: 'worker', project: 'video', executor: 'opencode', mode: 'write', prompt: '合并上一步的结果' });
  assert.deepEqual(f._t.jobs().find(x => x.id === merge.id).waitFor, [done.id]);
  const spec = (await poll()).jobs.find(s => s.id === merge.id);
  assert.ok(spec && spec.inputs === undefined);
  const ok = { ...spec, inputs: [{ job: 'up1', files: ['a.mp4'] }] };
  assert.ok(proto.checkSpec(JSON.parse(JSON.stringify(ok))));
  for (const bad of [[{ job: 'up1', files: ['../a'] }], [{ job: 'up1', files: ['/etc/x'] }], [{ job: 'u/1', files: ['a'] }], [{ job: 'up1', files: [] }], [{ job: 'up1', files: ['a'], x: 1 }],
    Array.from({ length: 21 }, (_, i) => ({ job: 'u' + i, files: ['a'] })), [{ job: 'up1', files: Array(201).fill('a') }]])
    assert.throws(() => proto.checkSpec(JSON.parse(JSON.stringify({ ...spec, inputs: bad }))), /inputs/);
  assert.equal(proto.startFields(spec).inputs, undefined, '普通单签名不变');
});
