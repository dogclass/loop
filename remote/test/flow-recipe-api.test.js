'use strict';
// N2 ① 一键视频模板（控制面）：模板只发给认得它的节点、进签名；进度百分比进状态行；做成 / 交给 AI 记在单上
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const makeFlow = require('../flow.js');
const proto = require('../node-proto.js');
const pace = require('../flow-pace.js');
const hybrid = require('../../local/node-hybrid.js');
const { step } = require('../../local/node-recipe.js');
const { runJob } = require('../../local/node-work.js');

async function setup(t, hello = {}) {
  const root = fs.mkdtempSync(path.join(process.platform === 'win32' ? os.homedir() : os.tmpdir(), 'recipe-api-'));
  const conf = path.join(root, 'conf'), video = path.join(root, '视频');
  fs.mkdirSync(conf);
  fs.mkdirSync(video);
  const f = makeFlow({ HOME: root, CONF_DIR: conf }, { offlineExecutors: true, noTimers: true });
  t.after(() => { f._t.saveNow(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });
  await f.nodes.register({ action: 'add', name: 'worker' });
  const register = changes => f.nodes.handle('worker', '/node/hello', JSON.parse(JSON.stringify({ v: 1, node: 'worker', version: '1', platform: 'linux', sandboxed: 'bwrap', concurrency: 4,
    requiresApproval: false, executors: [{ id: 'opencode' }], projects: [{ id: 'video', label: '视频', path: video }], outputDrop: true, chainInputs: true, shotRepair: true, ...hello, ...changes })));
  await register();
  const poll = (running = []) => f.nodes.handle('worker', '/node/poll', { v: 1, running });
  const make = (recipe, extra = {}) => f._t.create({ node: 'worker', project: 'video', executor: 'opencode', mode: 'write', prompt: '用模板「降噪」处理 第3集.mp4', recipe, ...extra });
  const report = result => f.nodes.handle('worker', '/node/result', result);
  const detail = async id => (await f.handle('/flow/job', 'GET', new URLSearchParams({ id }), () => ({}), 'console'))[1];
  return { f, poll, make, video, dir: conf, register, report, detail };
}

const R = { id: 'denoise', files: ['第3集.mp4'], opts: { picture: 'yes', strength: 'strong' } };
const concat = { id: 'concat', files: [], opts: { fade: 'no' } };
const reply = (s, fields = {}) => ({ v: 1, id: s.id, attempt: s.attempt, status: 'ok', answer: '', rounds: 0, files: [], verifies: [], ...fields });

test('没有用量回执时仅镜头保留失败类别，普通单的自动分诊不因新字段改变', async t => {
  const { make, poll, report } = await setup(t, { recipes: true });
  const ordinary = await make(undefined), metered = await make(undefined), shot = await make(R);
  await make(concat, { waitFor: [shot.id] });
  const bad = { status: 'failed', error: '处理失败', failure: { kind: 'infra' } };
  for (const s of (await poll()).jobs)
    await report(reply(s, s.id === metered.id ? { ...bad, runUsage: { ms: 1, tokens: 0, warned: false } } : bad));
  assert.equal(ordinary.nodeFailure, undefined);
  assert.equal(ordinary.retryAt, undefined);
  assert.equal(metered.nodeFailure.kind, 'infra', '有用量的普通单仍按原来的失败类别分诊');
  assert.equal(shot.nodeFailure.kind, 'infra');
  assert.equal(shot.retryAt, undefined);
});

for (const accept of [true, false]) test((accept ? '选定部分片' : '全片完成') + '后，同一镜头新发生的失败要单独提醒，旧失败不重报', async t => {
  const { f, merge, ids, take, report } = await fourShots(t);
  const action = (id, action) => f.handle('/flow/action', 'POST', new URLSearchParams(), () => ({ id, action }), 'console');
  const needs = async () => (await f.handle('/flow/summary', 'GET', new URLSearchParams(), () => ({}), 'console'))[1].needs;
  const relay = await take();
  if (accept) {
    await report(reply(relay, { status: 'failed', error: '上次没做成' }));
    assert.deepEqual((await needs()).map(n => n.id), [merge.id]);
    assert.equal((await action(merge.id, 'shot-accept'))[0], 200);
  } else {
    await report(reply(relay, { outputs: [{ path: '补片.mp4', size: 30 }] }));
    await report(reply(await take(), { recipe: { id: 'concat' }, outputs: [{ path: '拼接.mp4', size: 100 }] }));
    assert.ok(merge.concat.full);
  }
  assert.deepEqual(await needs(), []);
  const [code, redo] = await action(ids[1], 'retry');
  assert.equal(code, 200, redo.error);
  await report(reply(await take(), { status: 'failed', error: '这次失败要提醒' }));
  assert.deepEqual((await needs()).map(n => [n.id, n.kind, n.why]), [[redo.id, 'failed', '这次失败要提醒']]);
});

test('重拼还在跑时选定部分片，后来这张重拼单失败也会单独提醒', async t => {
  const { f, merge, take, report } = await fourShots(t);
  await report(reply(await take(), { outputs: [{ path: '补片.mp4', size: 30 }] }));
  const rejoin = await take();
  const [code, selected] = await f.handle('/flow/action', 'POST', new URLSearchParams(),
    () => ({ id: merge.id, action: 'shot-accept', partial: merge.id }), 'console');
  assert.equal(code, 200, selected.error);
  await report(reply(rejoin, { status: 'failed', error: '这次重拼失败' }));
  const [, summary] = await f.handle('/flow/summary', 'GET', new URLSearchParams(), () => ({}), 'console');
  assert.equal(merge.concat.accepted, merge.id);
  assert.deepEqual(summary.needs.map(n => [n.id, n.kind]), [[rejoin.id, 'failed']]);
});

test('已经交过全片，再拼一次失败但没有报坏镜头，只提醒新单失败', async t => {
  const { f, make, poll, report } = await setup(t, { recipes: true });
  const root = await make({ ...concat, files: ['片头.mp4', '片尾.mp4'] });
  const take = async () => (await poll()).jobs[0];
  await report(reply(await take(), { recipe: { id: 'concat' }, outputs: [{ path: '拼接.mp4', size: 30 }] }));
  const [status, redo] = await f.handle('/flow/action', 'POST', new URLSearchParams(),
    () => ({ id: root.id, action: 'retry' }), 'console');
  assert.equal(status, 200, redo.error);
  await report(reply(await take(), { status: 'failed', error: '磁盘已满' }));
  const [, summary] = await f.handle('/flow/summary', 'GET', new URLSearchParams(), () => ({}), 'console');
  assert.deepEqual(summary.needs.map(n => [n.id, n.kind, n.why]), [[redo.id, 'failed', '磁盘已满']]);
  assert.ok(!root.concat.open);
});

test('原拼接单已清走，重拼单仍能按普通模板重做', async t => {
  const { make, poll, report, f } = await setup(t, { recipes: true });
  const files = ['片尾.mp4', '片头.mp4'];
  const root = await make({ ...concat, files, useInputs: false });
  const complete = async () => report(reply((await poll()).jobs[0], { recipe: { id: 'concat' }, outputs: [{ path: '拼接.mp4', size: 22 }] }));
  const action = (id, action) => f.handle('/flow/action', 'POST', new URLSearchParams(), () => ({ id, action }), 'console');
  await complete();
  const [status, full] = await action(root.id, 'retry');
  assert.equal(status, 200, full.error);
  await complete();
  assert.equal((await action(root.id, 'delete'))[0], 200);
  const [code, redo] = await action(full.id, 'retry');
  assert.equal(code, 200, redo.error);
  const [spec] = (await poll()).jobs;
  assert.equal(spec.id, redo.id);
  assert.deepEqual(spec.recipe.files, files);
  assert.equal(redo.reconcatOf, undefined);
});

test('原单清走后重做按新版拼成的全片，沿用实际成品，不能退回选版用的原片名', async t => {
  const { make, poll, report, f } = await setup(t, { recipes: true, executors: [] });
  const root = await make({ ...concat, latest: true }, { subdir: '素材' });
  const takeNames = ['片头.mp4', '片尾.mp4'];
  const complete = async (s, takes) => report(reply(s, { recipe: { id: 'concat', takeNames, takes },
    outputs: [{ path: '拼接.mp4', size: 100 }] }));
  const act = async (id, action) => {
    const [status, body] = await f.handle('/flow/action', 'POST', new URLSearchParams(), () => ({ id, action }), 'console');
    assert.equal(status, 200, body.error);
    return body;
  };
  await complete((await poll()).jobs[0], takeNames);
  const full = await act(root.id, 'retry');
  const [refresh] = (await poll()).jobs;
  assert.equal(refresh.recipe.refreshTakes, true);
  const chosen = ['输出/新版/片头-降噪.mp4', '片尾.mp4'];
  await complete(refresh, chosen);
  await act(root.id, 'delete');
  const again = await act(full.id, 'retry');
  const [spec] = (await poll()).jobs;
  assert.equal(spec.id, again.id);
  assert.equal(again.reconcatOf, undefined);
  assert.deepEqual(spec.recipe.files, chosen);
  assert.equal(spec.subdir, '素材');
  assert.equal(spec.recipe.rootOutputs, true);
});

test('认得模板的节点：spec 带上模板并进签名；协议校验通过', async t => {
  const { poll, make } = await setup(t, { recipes: true });
  const j = await make(R);
  assert.deepEqual(j.recipe, R);
  const [spec] = (await poll()).jobs;
  assert.deepEqual(spec.recipe, R);
  assert.ok(proto.checkSpec(JSON.parse(JSON.stringify(spec))));
  assert.deepEqual(proto.startFields(spec).recipe, R, '模板参数进签名：改了选项就对不上');
});

test('模板单失败后点「重做」：仍走模板、仍用原来选的文件，旧报错不拼进话里（N2 ⑦ 走查）', async t => {
  const { f, poll, make, report } = await setup(t, { recipes: true });
  const j = await make(R);
  const [spec] = (await poll()).jobs;
  await report(reply(spec, { status: 'failed', error: '处理视频文件夹需要本机装 Git' }));
  assert.equal(f._t.jobs().find(x => x.id === j.id).status, 'failed');
  const [status, retry] = await f.handle('/flow/action', 'POST', new URLSearchParams(), () => ({ action: 'retry', id: j.id }), 'console');
  assert.equal(status, 200, retry.error);
  const again = f._t.jobs().find(x => x.id === retry.id);
  assert.deepEqual(again.recipe, R);
  assert.equal(again.waitFor, undefined);
  assert.doesNotMatch(again.prompt, /需要本机装 Git|上一次尝试的结果/);
  const [next] = (await poll()).jobs;
  assert.deepEqual(next.recipe, R, '派给节点的也带着模板');
});

test('模板单卡住超时后的自动重试同「重做」：仍带模板（选的文件、补的要求）派给节点（N2 ⑦ 走查）', async t => {
  const { f, poll, make, report } = await setup(t, { recipes: true });
  const asked = { ...R, extra: '响度统一到 -16 LUFS' };
  const j = await make(asked);
  await report(reply((await poll()).jobs[0], { status: 'failed', error: '连续 15 分钟没有输出，按卡住超时结束' }));
  const up = f._t.jobs().find(x => x.id === j.id);
  assert.ok(up.retryAt, '超时类失败排了自动重试');
  up.retryAt = Date.now() - 1;
  await f._t.retryTick();
  const again = f._t.jobs().find(x => x.id === up.retried);
  assert.ok(again, '派出了重试单');
  assert.deepEqual(again.recipe, asked);
  const [next] = (await poll()).jobs;
  assert.equal(next.id, again.id);
  assert.deepEqual(next.recipe, asked, '派给节点的也带着模板');
});

test('模板做完后只说「把这几个拼起来」：变成接上一步的拼接模板单、可写，不是只读 AI 单（N2 ⑦ 走查）', async t => {
  const { f, poll, make, report } = await setup(t, { recipes: true });
  const ups = [await make(R), await make(R)];
  for (const s of (await poll()).jobs) await report(reply(s, { outputs: [{ path: s.id + '-降噪.mp4', size: 1 }], recipe: { id: 'denoise' } }));
  const j = await f._t.create({ node: 'worker', project: 'video', executor: 'opencode', mode: 'read', prompt: '把这几个拼起来' });
  assert.equal(j.recipe?.id, 'concat');
  assert.equal(j.recipe.useInputs, true);
  assert.equal(j.mode, 'write');
  assert.deepEqual(j.waitFor, ups.map(u => u.id));
  const [spec] = (await poll()).jobs;
  assert.equal(spec.recipe.id, 'concat');
  assert.deepEqual(spec.inputs.map(i => i.job), ups.map(u => u.id));
  const ai = await f._t.create({ node: 'worker', project: 'video', executor: 'opencode', mode: 'read', prompt: '把这几个拼起来，加个转场' });
  assert.equal(ai.recipe, undefined, '多提了要求：仍是 AI 单');
});

test('旧版本节点：直接说要先更新；乱填的模板参数说人话', async t => {
  const { make } = await setup(t);
  await assert.rejects(make(R), /版本太旧.*先更新回环/);
  const { make: make2 } = await setup(t, { recipes: true });
  await assert.rejects(make2({ id: 'denoise', files: ['../外面.mp4'], opts: {} }), /模板参数不对/);
  await assert.rejects(make2({ id: 'rm', files: ['a.mp4'], opts: {} }), /模板参数不对/);
});

test('旧节点回执没有新字段，仍能显示原来的选片说明、失败原因、更新和登录提示', async t => {
  const { make, poll, report, detail } = await setup(t, { recipes: true, executors: [], shotRepair: undefined });
  const latest = await make({ ...concat, latest: true });
  const login = await make(R), other = await make(R);
  for (const s of (await poll()).jobs) {
    assert.equal(s.recipe.templateOnly, true);
    const result = s.id === latest.id
      ? { recipe: { id: 'concat', notes: ['已选新版'] }, outputs: [{ path: '拼接.mp4', size: 20 }] }
      : { status: 'failed', error: s.id === login.id ? '读不出声音。这台电脑还没登录 AI 账号，登录后点重跑' : '找不到视频工具' };
    await report(reply(s, result));
  }
  const film = await detail(latest.id), failure = await detail(login.id);
  assert.equal(film.status, 'done');
  assert.match(film.recipeRun.notes.join(''), /已选新版.*请先更新/);
  assert.match(failure.error, /读不出声音.*请先更新.*登录.*重做/);
  assert.equal(failure.recipeRun.needsLogin, true);
  assert.equal((await detail(other.id)).error, '找不到视频工具');
  assert.equal((await detail(other.id)).recipeRun?.needsLogin, undefined);
});

test('新旧节点分批更新：普通模板和原有接力照跑，旧节点不下发镜头重做的新字段', async t => {
  const { f, make, register, poll, report } = await setup(t, { recipes: true, shotRepair: undefined });
  const hello = await register();
  assert.equal(hello.shotRepair, undefined);
  assert.equal(f.nodes.describe('worker').shotRepair, undefined);
  await assert.rejects(register({ shotRepair: 'yes' }), /shotRepair/);
  const up = await make(undefined, { prompt: '制作片头' });
  const root = await make(concat, { waitFor: [up.id] });
  const take = async () => (await poll()).jobs[0];
  await report(reply(await take(), { status: 'failed', error: '处理失败' }));
  const first = await take();
  assert.equal(first.id, root.id);
  assert.deepEqual(first.recipe.missing.map(s => s.job), [up.id]);
  await report(reply(first, { recipe: { id: 'concat', joined: 0, issues: [{ job: up.id, file: '', reason: '没交出成品' }] } }));
  const relay = await take();
  assert.equal(relay.relayFor, root.id);
  assert.equal(relay.shotOf, undefined);
  await report(reply(relay, { status: 'failed', error: '没做成' }));
  const retry = () => f.handle('/flow/action', 'POST', new URLSearchParams(), () => ({ id: root.id, action: 'shot-retry', num: 1 }), 'console');
  const [code, blocked] = await retry();
  assert.equal(code, 400);
  assert.match(blocked.error, /请先更新/);
  assert.equal(f._t.jobs().length, 3);
  assert.deepEqual((await poll()).jobs, []);
  const welcome = await register({ shotRepair: true });
  assert.equal(welcome.shotRepair, true);
  assert.equal(f.nodes.describe('worker').shotRepair, true);
  const [status, redo] = await retry();
  assert.equal(status, 200, redo.error);
  const s = await take();
  assert.equal(s.shotOf, root.id);
  assert.equal(proto.startFields(s).shotOf, root.id);
});

test('选片后节点回到旧版，含新字段的重拼先提示更新，其它单照常派', async t => {
  const { f, make, register, poll, report } = await setup(t, { recipes: true });
  const root = await make({ ...concat, latest: true }, { subdir: '子目录' });
  await report(reply((await poll()).jobs[0], { recipe: { id: 'concat', takes: ['开头.mp4', '片尾.mp4'] },
    outputs: [{ path: '拼接.mp4', size: 100 }] }));
  const retry = () => f.handle('/flow/action', 'POST', new URLSearchParams(), () => ({ id: root.id, action: 'retry' }), 'console');
  await register({ shotRepair: false });
  const [code, blocked] = await retry();
  assert.equal(code, 400);
  assert.match(blocked.error, /请先更新/);
  await register({ shotRepair: true });
  const [status, full] = await retry();
  assert.equal(status, 200, full.error);
  await register({ shotRepair: undefined });
  const ordinary = await make(R);
  const sent = (await poll()).jobs;
  assert.deepEqual(sent.map(s => s.id), [ordinary.id]);
  assert.deepEqual(sent[0].recipe, R);
  const failed = f._t.jobs().find(j => j.id === full.id);
  const until = Date.now() + 3000;
  while (failed.status !== 'failed' && Date.now() < until) await require('node:timers/promises').setTimeout(10);
  assert.match(failed.error, /请先更新/);
});

test('有上游时自动用上游输出（拼接接上一步）', async t => {
  const { f, make } = await setup(t, { recipes: true });
  const up = await make(R);
  const j = await make({ id: 'concat', files: [], opts: {} }, { waitFor: [up.id], prompt: '用模板「拼接」把上一步拼起来' });
  assert.equal(j.recipe.useInputs, true);
  assert.ok(f._t);
});

test('进度：节点报的百分比进状态行，换状态作废；做完记下模板结果', async t => {
  const { f, poll, make } = await setup(t, { recipes: true });
  const j = await make(R);
  const [spec] = (await poll()).jobs;
  const ev = (items) => f.nodes.handle('worker', '/node/events', { v: 1, id: j.id, attempt: spec.attempt, items: items.map(i => ({ at: Date.now(), ...i })) });
  await ev([{ kind: 'status', status: 'running', percent: 43, etaSec: 130 }]);
  const live = f._t.jobs().find(x => x.id === j.id);
  assert.deepEqual({ ...live.progress, at: 0 }, { status: 'running', percent: 43, etaSec: 130, at: 0 });
  assert.match(pace.text(live, f._t.jobs()), /处理中 43%，还要约 2 分钟/);
  await ev([{ kind: 'status', status: 'settling' }]);
  assert.equal(f._t.jobs().find(x => x.id === j.id).progress, undefined, '换状态作废');
  await f.nodes.handle('worker', '/node/result', { v: 1, id: j.id, attempt: spec.attempt, status: 'ok', answer: '', rounds: 0, files: [], verifies: [],
    outputs: [{ path: '第3集-降噪.mp4', size: 1 << 20 }], recipe: { id: 'denoise', notes: ['只降了声音'] } });
  const done = f._t.jobs().find(x => x.id === j.id);
  assert.deepEqual(done.recipeRun, { id: 'denoise', notes: ['只降了声音'] });
  assert.deepEqual(done.outputs.map(o => o.path), ['第3集-降噪.mp4']);
  const [, d] = await f.handle('/flow/job', 'GET', new URLSearchParams({ id: j.id }), () => ({}), 'console');
  assert.equal(d.byRecipe, true, '模板自己做成：列表写「视频模板」不写 AI 名字');
  const hint = require('../flow-verify.js').hintText;
  assert.match(hint({ noVerify: true }), /没设验收命令/);
  assert.equal(hint({ noVerify: true, recipe: R }), '', '模板单不提验收命令（新手看不懂，也不跑验收）');
});

test('协议：模板结果格式不对就拒收', () => {
  const base = { v: 1, id: 'j1', attempt: 1, status: 'ok', answer: '', rounds: 0, files: [], verifies: [] };
  assert.ok(proto.checkResult({ ...base, recipe: { id: 'concat', handoff: true } }));
  assert.throws(() => proto.checkResult({ ...base, recipe: { id: 'x' } }), /recipe/);
  assert.throws(() => proto.checkResult({ ...base, recipe: { id: 'concat', notes: Array(11).fill('a') } }), /recipe/);
  assert.throws(() => proto.checkEvents({ v: 1, id: 'j1', attempt: 1, items: [{ at: 1, kind: 'status', status: 'running', percent: 101 }] }), /percent/);
});

test('拼接缺失单、接力标记进签名，限制条数和字段，拒绝越界文件和无效回执', async t => {
  const { poll, make } = await setup(t, { recipes: true });
  await make(R);
  const [spec] = (await poll()).jobs;
  const missing = { job: 's1', title: '镜头一' };
  const recipe = { ...concat, useInputs: true, missing: [missing] };
  const check = r => proto.checkSpec({ ...spec, recipe: r });
  assert.notEqual(proto.specHash(check(recipe)), proto.specHash(check({ ...recipe, missing: [] })));
  assert.notEqual(proto.specHash(check(R)), proto.specHash(check({ ...R, handoff: true })));
  assert.notEqual(proto.specHash(check(R)), proto.specHash(check({ ...R, templateOnly: true })));
  assert.throws(() => proto.checkSpec({ ...spec, recipe, inputs: [{ job: missing.job, files: ['a.mp4'] }] }), /recipe/);
  assert.throws(() => proto.checkSpec({ ...spec, recipe: R, relayFor: 'merge' }), /relayFor/);
  assert.throws(() => proto.checkSpec({ ...spec, recipe: { ...R, handoff: true }, relayFor: '../merge' }), /relayFor/);
  for (const row of [{ ...missing, job: '../x' }, { ...missing, title: 'x'.repeat(61) }, { ...missing, extra: 1 }])
    assert.throws(() => check({ ...recipe, missing: [row] }), /recipe/);
  for (const row of [{ ...recipe, missing: Array(21).fill(missing) }, { ...R, missing: [] }, { ...R, handoff: 'yes' },
    { ...R, handoff: true, templateOnly: true }, { ...R, extra: '让 AI 做', templateOnly: true }]) assert.throws(() => check(row), /recipe/);
  const issue = { job: 's2', file: '成品.mp4', reason: '读不出时长' };
  const result = fields => proto.checkResult(reply(spec, { recipe: { id: 'concat', issues: [issue], joined: 1, ...fields } }));
  assert.ok(result());
  for (const patch of [{ job: '../../a' }, { file: '../上级.mp4' }, { file: 'x'.repeat(261) }, { job: '', file: '' },
    { reason: ' ' }, { reason: 'x'.repeat(301) }, { reason: '坏了\n另起一行' }, { extra: true }])
    assert.throws(() => result({ issues: [{ ...issue, ...patch }] }), /recipe/);
  for (const fields of [{ id: 'denoise' }, { issues: Array(221).fill(issue) }, { joined: -1 }, { joined: 201 }])
    assert.throws(() => result(fields), /recipe/);
});

// 真跑到节点模板入口，只替换耗时的转码。每个镜头进到 run 后等测试放行，
// 不靠机器快慢或时间戳判断重叠；五个镜头故意写同名文件，核对目录和内容。
for (const failOne of [false, true]) test('分镜头并发：四个同时做，第五个排队，' +
    (failOne ? '一单失败不影响其他镜头，拼接只取成功的四单' : '五单全做完才拼接'), async t => {
  const { f, poll, video } = await setup(t, { recipes: true });
  async function make(recipe, extra) {
    const body = { node: 'worker', project: 'video', executor: 'opencode', mode: 'write', recipe, ...extra };
    const [status, job] = await f.handle('/flow/jobs', 'POST', new URLSearchParams(), () => body, 'console');
    assert.equal(status, 200, job.error);
    assert.ok(job.id);
    return job;
  }
  const shots = [];
  for (let n = 1; n <= 5; n++) {
    const file = '镜头' + n + '.mp4';
    fs.writeFileSync(path.join(video, file), file);
    shots.push(await make({ ...R, files: [file] }, { prompt: '给' + file + '降噪' }));
  }
  const concat = ids => make({ id: 'concat', files: [], opts: {} }, { waitFor: ids, prompt: '把镜头拼起来' });
  const merge = await concat(shots.map(j => j.id));
  const active = new Map();
  const take = async () => (await poll([...active.values()].map(x => x.key))).jobs;
  const detail = async j => (await f.handle('/flow/job', 'GET', new URLSearchParams({ id: j.id }), () => ({}), 'console'))[1];
  async function start(spec) {
    const key = { id: spec.id, attempt: spec.attempt };
    const n = shots.findIndex(j => j.id === spec.id) + 1;
    assert.deepEqual(spec.recipe, { ...R, files: ['镜头' + n + '.mp4'] });
    let enter, release;
    const ready = new Promise(resolve => { enter = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    const result = step({ spec, hybrid: { root: video }, tools: {
      ensure: async () => ({}),
      async run({ files, outDir }) {
        assert.equal(outDir, path.join(video, '输出', spec.id));
        assert.deepEqual(files, [path.join(video, spec.recipe.files[0])]);
        enter();
        const failed = await gate;
        const out = path.join(outDir, '成品.mp4');
        fs.copyFileSync(files[0], out, fs.constants.COPYFILE_EXCL);
        if (failed) return { ok: false, error: '镜头处理失败' }; // 留下半成品，下游不该拿到
        return { ok: true, outputs: [out] };
      },
    } });
    await Promise.race([ready, result.then(() => assert.fail('没有进入处理步骤'))]);
    active.set(spec.id, { key, release, result });
    await f.nodes.handle('worker', '/node/events', { v: 1, ...key, items: [{ at: Date.now(), kind: 'status', status: 'running', percent: 20 }] });
  }
  async function finish(j, failed = false) {
    const { key, release, result } = active.get(j.id);
    release(failed);
    if (failed) await assert.rejects(result, /镜头处理失败/);
    else assert.equal((await result).ok, true);
    const outputs = await hybrid.outputs(path.join(video, '输出', j.id));
    active.delete(j.id);
    await f.nodes.handle('worker', '/node/result', { v: 1, ...key, answer: '', rounds: 0, files: [], verifies: [], outputs,
      ...(failed ? { status: 'failed', error: '镜头处理失败' } : { status: 'ok', recipe: { id: 'denoise', notes: [] } }) });
    assert.equal((await detail(j)).status, failed ? 'failed' : 'done');
    await f._t.refreshJobDependencies();
  }
  const first = await take();
  assert.deepEqual(first.map(s => s.id), shots.slice(0, 4).map(j => j.id));
  await Promise.all(first.map(start));
  for (const j of shots.slice(0, 4)) {
    const d = await detail(j);
    assert.equal(d.status, 'running');
    assert.match(d.pace, /同时处理 4 个.*20%/);
  }
  const fifth = await detail(shots[4]);
  assert.equal(fifth.status, 'queued');
  assert.match(fifth.pace, /正在做 4 单.*排在第 1 个/);
  assert.match((await detail(merge)).pace, /等上一步的 5 单/);
  assert.deepEqual(await take(), []);

  await finish(shots[1], failOne);
  assert.equal((await detail(merge)).status, 'queued');
  assert.match((await detail(merge)).pace, /等上一步的 4 单/);
  const next = await take();
  assert.deepEqual(next.map(s => s.id), [shots[4].id]);
  await start(next[0]);
  for (const i of [4, 2, 0, 3]) {
    assert.deepEqual(await take(), [], '最后一个镜头结束之前不能发出拼接单');
    await finish(shots[i]);
  }
  const successful = shots.filter(j => !failOne || j !== shots[1]);
  for (const [i, j] of shots.entries()) {
    const name = '镜头' + (i + 1) + '.mp4';
    assert.equal(fs.readFileSync(path.join(video, name), 'utf8'), name);
    assert.equal(fs.readFileSync(path.join(video, '输出', j.id, '成品.mp4'), 'utf8'), name);
  }
  const checkMerge = async j => {
    const specs = await take();
    assert.deepEqual(specs.map(s => s.id), [j.id], (await detail(j)).error);
    const [spec] = specs;
    assert.equal(spec.recipe.useInputs, true);
    assert.deepEqual(spec.recipe.missing, failOne ? [{ job: shots[1].id, title: shots[1].title }] : undefined);
    assert.deepEqual(proto.startFields(spec).recipe, spec.recipe);
    assert.deepEqual(spec.inputs, successful.map(x => ({ job: x.id, files: ['成品.mp4'] })));
    assert.deepEqual(hybrid.inputFiles(video, spec.inputs).map(x => x.rel), successful.map(x => '输出/' + x.id + '/成品.mp4'));
    // 各镜头成品同名：拼接按镜头顺序接，不能按文件名（于是按随机单号）重排
    const ins = hybrid.inputFiles(video, spec.inputs).map(x => x.abs);
    const probeOk = { duration: 1, video: { codec: 'h264', width: 320, height: 180, fps: 24, pixFmt: 'yuv420p' }, audio: null };
    assert.deepEqual(require('../../local/media-recipes.js').plan('concat', ins, ins.map(() => probeOk), {}, video).order, ins);
    assert.ok(proto.checkSpec(JSON.parse(JSON.stringify(spec))));
  };
  await checkMerge(merge);
});

// 成品里的数字直接代表镜头序号。控制面、节点 runJob、产物收集和接力都真走，只替换视频工具和 AI。
async function fourShots(t, { noAI = false, corrupt = false } = {}) {
  const a = await setup(t, { recipes: true, executors: noAI ? [] : [{ id: 'opencode' }, { id: 'codex' }] });
  const { f, make, poll, video, dir, report } = a;
  const shots = [];
  for (let n = 1; n <= 4; n++) {
    const name = '原片' + n + '.mp4';
    fs.writeFileSync(path.join(video, name), String(n));
    shots.push(await make({ ...R, files: [name] }, { executor: n === 2 ? 'codex' : 'opencode', prompt: '处理' + name, title: '第' + n + '段' }));
  }
  const ids = shots.map(j => j.id);
  const merge = await make(concat, { prompt: '按顺序拼起来', waitFor: ids });
  const ordinary = await make({ ...R, files: [] }, { prompt: '再降噪', waitFor: ids });
  const specs = (await poll()).jobs;
  assert.deepEqual(specs.map(s => s.id), ids);
  for (const i of [1, 3, 2, 0]) {
    const s = specs[i], out = hybrid.outDir(video, s.id);
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, '成品.mp4'), i === 1 ? '坏' : String(i + 1));
    const failed = i === 1 && !corrupt;
    await report(reply(s, { outputs: await hybrid.outputs(out), ...(failed && { status: 'failed', error: '降噪时音轨解码失败' }) }));
    if (!i || corrupt) continue;
    assert.equal(merge.status, 'queued');
    assert.equal(ordinary.status, 'cancelled');
    assert.equal(ordinary.error, '上游 ' + ids[1] + ' 没做成，没开跑');
  }
  const take = async () => {
    const specs = (await poll()).jobs;
    assert.equal(specs.length, 1, JSON.stringify(f._t.jobs().map(j => [j.title, j.status, j.error])));
    return specs[0];
  };
  if (corrupt) await f.handle('/flow/action', 'POST', new URLSearchParams(), () => ({ action: 'cancel', id: ordinary.id }), 'console');
  const project = { path: video, id: 'video', copyIgnored: [], verify: [], executors: ['codex', 'opencode'] };
  const run = async (spec, execute = assert.fail) => {
    const result = await runJob({ spec, dir, project, config: { name: 'worker', projects: [project], executors: {} }, execute, recipeTools: {
      ensure: async () => ({}),
      async probe(_, file) {
        if (fs.readFileSync(file, 'utf8') === '坏') throw Error('坏片');
        return { info: { duration: 1, video: { codec: 'h264' } } };
      },
      async run({ files, recipe, partial, outDir }) {
        assert.equal(recipe, 'concat');
        const output = path.join(outDir, partial ? '拼接-部分.mp4' : '拼接.mp4');
        fs.writeFileSync(output, files.map(file => fs.readFileSync(file, 'utf8')).join(''));
        return { ok: true, outputs: [output] };
      },
    } });
    assert.equal(result.status, 'ok', result.error);
    await report(result);
    return result;
  };
  const first = await take();
  assert.equal(first.id, merge.id);
  assert.deepEqual(first.recipe.missing, corrupt ? undefined : [{ job: ids[1], title: '第2段' }]);
  if (noAI) assert.equal(first.recipe.templateOnly, true);
  const partial = await run(first);
  assert.equal(partial.recipe.issues[0].job, ids[1]);
  assert.equal(partial.recipe.issues[0].file, corrupt ? '成品.mp4' : '');
  const output = (j, name) => fs.readFileSync(path.join(hybrid.outDir(video, j.id), name), 'utf8');
  assert.equal(output(merge, '拼接-部分.mp4'), '134');
  assert.equal((await report(partial)).dup, true);
  return { ...a, merge, ids, take, run, output };
}

test('四镜头：第 2 个失败，先拼 1、3、4，Codex 接力一次后按 1、接力、3、4 自动重拼全片', async t => {
  const { f, video, take, ids, merge, run, output, detail, poll } = await fourShots(t);
  const initial = await detail(merge.id);
  assert.match(initial.answer, /镜头 2 没做成.*其余 3 段.*拼接-部分.mp4.*镜头 2 已交给 Codex.*自动重拼全片/);
  assert.equal(initial.concat.relays.length, 1);
  const relay = await take();
  assert.equal(relay.id, initial.concat.relays[0].id);
  assert.equal(relay.executor, 'codex');
  assert.equal(proto.startFields(relay).relayFor, merge.id);
  assert.equal(relay.project, 'video');
  assert.match(relay.prompt, /处理原片2.mp4.*音轨解码失败.*输出写到本单的输出文件夹/s);
  assert.deepEqual(relay.recipe, { ...R, files: ['原片2.mp4'], handoff: true });
  assert.equal(merge.concat.rejoin, undefined, '镜头补齐才派重拼');
  const order = [ids[0], relay.id, ids[2], ids[3]];
  assert.deepEqual((await poll([{ id: relay.id, attempt: relay.attempt }])).jobs, []);
  const ai = await run(relay, async ({ prompt }) => {
    const out = hybrid.outDir(video, relay.id);
    assert.ok(prompt.includes(out));
    fs.copyFileSync(path.join(video, '原片2.mp4'), path.join(out, '接力.mp4'));
    return {};
  });
  assert.equal(ai.recipe.handoff, true);
  const rejoin = await detail(merge.concat.rejoin);
  assert.deepEqual(rejoin.waitFor, order);
  assert.equal(rejoin.reconcatOf, merge.id);
  assert.equal(rejoin.status, 'queued');
  const final = await take();
  assert.equal(final.id, rejoin.id);
  assert.deepEqual(final.inputs.map(i => i.job), order);
  assert.deepEqual(final.recipe, { ...concat, useInputs: true });
  await run(final);
  assert.equal(output(final, '拼接.mp4'), '1234');
  assert.equal(output(merge, '拼接-部分.mp4'), '134');
  assert.match((await detail(final.id)).answer, /全片已重拼好/);
  assert.match((await detail(merge.id)).answer, /全片已重拼好.*重拼单里查看全片/);
  assert.equal(f._t.jobs().filter(j => j.relayFor).length, 1);
  assert.equal(f._t.jobs().filter(j => j.reconcatOf).length, 1);
});

test('坏成品也接力；接力再失败，保留原部分片，标明镜头 2 的两个原因，不能再派单或自动重试', async t => {
  const { f, take, report, merge, output, poll } = await fourShots(t, { corrupt: true });
  const relay = await take();
  assert.match(relay.prompt, /成品.mp4.*读不出文件/);
  await report(reply(relay, { status: 'failed', error: '执行超时', failure: { kind: 'infra' } }));
  assert.equal(merge.concat.partial, merge.id);
  assert.equal(output(merge, '拼接-部分.mp4'), '134');
  assert.match(merge.answer, /镜头 2 仍没做成.*成品.mp4.*读不出文件.*执行超时.*没有再派接力单/);
  assert.equal(merge.shots[1].action, 'retry');
  assert.equal(f._t.jobs().find(j => j.id === relay.id).retryAt, undefined);
  assert.equal(f._t.jobs().filter(j => j.relayFor).length, 1);
  assert.equal(f._t.jobs().filter(j => j.reconcatOf).length, 0);
  assert.deepEqual((await poll()).jobs, []);
});

test('接力报成功但交回坏片，重拼重新检测，仍只出 1、3、4，不能误报全片或再派接力', async t => {
  const { f, video, take, merge, run, output, poll, detail } = await fourShots(t);
  const relay = await take();
  await run(relay, async () => { fs.writeFileSync(path.join(hybrid.outDir(video, relay.id), '补片.mp4'), '坏'); });
  const final = await take();
  assert.equal(final.recipe.missing, undefined);
  const result = await run(final);
  assert.deepEqual(result.recipe.issues, [{ job: relay.id, file: '补片.mp4', reason: '读不出文件，可能已损坏' }]);
  assert.equal(output(final, '拼接-部分.mp4'), '134');
  assert.match(merge.answer, /镜头 2 仍没做成.*没有再派接力单/);
  assert.equal((await detail(final.id)).answer, merge.answer);
  assert.equal(f._t.jobs().filter(j => j.relayFor || j.reconcatOf).length, 2);
  assert.deepEqual((await poll()).jobs, []);
});

test('无 AI 账号的节点照常先拼，提示登录且不派接力，登录后重做镜头保留原顺序并用第一个可用执行者', async t => {
  const { f, make, register, merge, take, report, poll, ids } = await fourShots(t, { noAI: true });
  assert.match(merge.answer, /镜头 2 没做成.*还没登录 AI 账号，登录后点「重做这个镜头」/);
  assert.equal(merge.concat.needsLogin, true);
  assert.deepEqual((await poll()).jobs, []);
  assert.equal(f._t.jobs().some(j => j.relayFor || j.reconcatOf), false);
  await assert.rejects(make(undefined), /executor/);
  await register({ executors: [{ id: 'opencode' }, { id: 'codex' }] });
  const [status, retry] = await f.handle('/flow/action', 'POST', new URLSearchParams(), () => ({ action: 'shot-retry', num: 2, id: merge.id }), 'console');
  assert.equal(status, 200, retry.error);
  const spec = await take();
  assert.equal(spec.id, retry.id);
  assert.equal(spec.executor, 'opencode');
  assert.deepEqual(spec.recipe, { ...R, files: ['原片2.mp4'] });
  await report(reply(spec, { outputs: [{ path: '重做.mp4', size: 30 }] }));
  assert.deepEqual((await take()).inputs.map(i => i.job), [ids[0], retry.id, ids[2], ids[3]]);
});

test('多个镜头缺失：同一单两个坏文件只派一次，纯模板按项目选 AI，普通 AI 保留原执行者，空回执不能算补好', async t => {
  const { f, make, poll, report, register, video, detail } = await setup(t, { recipes: true });
  await register({ executors: [{ id: 'claude' }, { id: 'opencode' }, { id: 'codex' }],
    projects: [{ id: 'video', label: '视频', path: video, allowedExecutors: ['codex', 'opencode'] }] });
  const a = await make(R, { executor: '', prompt: '给第一段降噪' });
  const b = await make(undefined, { executor: 'codex', prompt: '给第二段修音轨' });
  const c = await make(R, { prompt: '第三段' });
  const merge = await make(concat, { waitFor: [a.id, b.id, c.id] });
  const [sa, sb, sc] = (await poll()).jobs;
  assert.equal(sa.recipe.templateOnly, true);
  const outputs = (...paths) => paths.map(path => ({ path, size: 100 }));
  await report(reply(sb, { status: 'failed', error: '执行超时' }));
  assert.equal(b.retryAt, undefined, '由拼接单安排接力，不再另排一次自动重试');
  await report(reply(sc, { outputs: outputs('可用.mp4') }));
  await report(reply(sa, { outputs: outputs('坏1.mp4', '坏2.mp4') }));
  const [first] = (await poll()).jobs;
  const bad = file => ({ job: a.id, file, reason: '读不出时长' });
  const partial = reply(first, { recipe: { id: 'concat', joined: 1, issues: [bad('坏1.mp4'), bad('坏2.mp4'),
    { job: b.id, file: '', reason: '缺少成品' }, { ...bad('无关.mp4'), job: c.id }, { ...bad('坏1.mp4'), job: 'other' }] },
  outputs: outputs('拼接-部分.mp4') });
  const replies = await Promise.all([report(partial), report(partial)]);
  assert.equal(replies.filter(r => r.dup).length, 1);
  assert.match(merge.answer, /镜头 1、2 没做成.*副本/);
  const repairs = (await poll()).jobs;
  assert.deepEqual(repairs.map(s => s.executor), ['opencode', 'codex']);
  assert.equal(repairs[0].recipe.handoff, true);
  assert.match(repairs[0].prompt, /坏1.mp4.*坏2.mp4/);
  assert.equal(repairs[1].recipe, undefined);
  assert.equal(repairs[1].relayFor, merge.id);
  assert.match(repairs[1].prompt, /给第二段修音轨.*执行超时.*本单的输出文件夹/s);
  assert.equal(merge.concat.rejoin, undefined);
  await report(reply(repairs[1], { outputs: [] }));
  const firstShot = (await detail(merge.id)).shots[0];
  assert.equal(firstShot.working, repairs[0].id);
  await report(reply(repairs[0], { status: 'cancelled' }));
  assert.match(merge.answer, /镜头 1、2 仍没做成.*坏1.mp4.*坏2.mp4.*已取消.*没有交出成品.*没有再派接力单/);
  assert.deepEqual(merge.shots.map(s => s.source), [a.id, b.id, c.id]);
  assert.equal(f._t.jobs().filter(j => j.relayFor).length, 2);
  assert.equal(f._t.jobs().filter(j => j.reconcatOf).length, 0);
  assert.deepEqual((await poll()).jobs, []);
  const [code, next] = await f.handle('/flow/action', 'POST', new URLSearchParams(),
    () => ({ id: merge.id, action: 'shot-retry', num: 2 }), 'console');
  assert.equal(code, 200, next.error);
  const [redo] = (await poll()).jobs;
  assert.equal(redo.id, next.id);
  assert.equal(proto.startFields(redo).shotOf, merge.id);
  assert.equal(redo.relayFor, undefined);
  assert.equal(redo.executor, 'codex');
  await report(reply(redo, { answer: '第二段做好了', outputs: outputs('第二段.mp4') }));
  assert.equal(merge.shots[1].source, redo.id);
  assert.deepEqual((await poll()).jobs, [], '还缺另一个位置，先不拼');
  const [ok, generic] = await f.handle('/flow/action', 'POST', new URLSearchParams(),
    () => ({ id: b.id, action: 'retry' }), 'console');
  assert.equal(ok, 200, generic.error);
  const [spec] = (await poll()).jobs;
  assert.equal(spec.shotOf, merge.id, '从原来的普通 AI 单也能重做镜头');
  assert.equal(spec.relayFor, undefined);
});

test('建单前已失败、等待时账号下线：拼接照常派出，失败单留下的半成品不能带上', async t => {
  const { make, poll, report, register } = await setup(t, { recipes: true });
  const a = await make(R), b = await make(R);
  const [sa, sb] = (await poll()).jobs;
  await report(reply(sa, { status: 'failed', error: '损坏', outputs: [{ path: '半成品.mp4', size: 1 }] }));
  const merge = await make(concat, { waitFor: [a.id, b.id] });
  await register({ executors: [] });
  assert.equal(merge.status, 'queued');
  await report(reply(sb, { outputs: [{ path: '成品.mp4', size: 10 }] }));
  const [s] = (await poll()).jobs;
  assert.equal(s.id, merge.id);
  assert.equal(s.recipe.templateOnly, true);
  assert.deepEqual(s.inputs, [{ job: b.id, files: ['成品.mp4'] }]);
  assert.deepEqual(s.recipe.missing, [{ job: a.id, title: a.title }]);
});

test('只有消费上游成品的拼接能继续，手选文件的拼接和普通单仍随上游失败取消', async t => {
  const { make, poll, report } = await setup(t, { recipes: true });
  const up = await make(R);
  const waitFor = [up.id];
  const manual = await make({ ...concat, files: ['1.mp4', '2.mp4'], useInputs: false }, { waitFor });
  const ordinary = await make(undefined, { waitFor });
  await report(reply((await poll()).jobs[0], { status: 'failed', error: '降噪失败' }));
  for (const j of [manual, ordinary]) {
    assert.equal(j.status, 'cancelled');
    assert.match(j.error, /上游.*没做成/);
  }
  assert.deepEqual((await poll()).jobs, []);
});

test('手选拼接显式关闭 useInputs，只等上游做完，不把上游成品带入本单', async t => {
  const { make, poll, report } = await setup(t, { recipes: true });
  const up = await make(R);
  const recipe = { ...concat, files: ['1.mp4', '2.mp4'], useInputs: false };
  const manual = await make(recipe, { waitFor: [up.id] });
  await report(reply((await poll()).jobs[0], { outputs: [{ path: '不拼.mp4', size: 10 }] }));
  const [s] = (await poll()).jobs;
  assert.equal(s.id, manual.id);
  assert.deepEqual(s.recipe, recipe);
  assert.equal(s.inputs, undefined);
});

test('镜头在建拼接单之前已排了普通自动重试，接力期间和接力后都不会额外再派', async t => {
  const { f, make, poll, report } = await setup(t, { recipes: true });
  const up = await make(R);
  await report(reply((await poll()).jobs[0], { status: 'failed', error: '处理超时' }));
  assert.ok(up.retryAt);
  const merge = await make(concat, { waitFor: [up.id] });
  up.retryAt = Date.now() - 1;
  await f._t.retryTick();
  assert.equal(f._t.jobs().length, 2);
  const [first] = (await poll()).jobs;
  assert.equal(first.id, merge.id);
  await report(reply(first, { recipe: { id: 'concat', joined: 0, issues: [{ job: up.id, file: '', reason: '没有交片' }] } }));
  await f._t.retryTick();
  assert.equal(f._t.jobs().length, 3, '只建一张接力，等有片再重拼');
  const [relay] = (await poll()).jobs;
  assert.equal(relay.relayFor, merge.id);
  assert.equal(up.retried, relay.id);
});

test('回环本机没有 AI 账号：已授权的模板不占账号，所有镜头失败也会交回清单', async t => {
  const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'recipe-local-')), CONF_DIR = path.join(HOME, 'conf');
  const f = makeFlow({ HOME, CONF_DIR, edition: 'loop', localControl: true }, { offlineExecutors: true, noTimers: true });
  t.after(() => { f._t.saveNow(); fs.rmSync(HOME, { recursive: true, force: true, maxRetries: 3 }); });
  await f.nodes.register({ action: 'add', name: 'local-pc' });
  const node = (route, body) => f.nodes.handle('local-pc', '/node/' + route, { v: 1, ...body });
  await node('hello', { node: 'local-pc', version: '1', platform: process.platform, concurrency: 2, accountSlots: true, protection: true,
    requiresApproval: true, recipes: true, chainInputs: true, executors: [],
    projects: [{ id: 'video', label: '视频', path: HOME, trusted: true, allowedExecutors: ['claude'] }] });
  const create = (recipe, extra) => f._t.create({ executor: 'codex', project: 'video', prompt: '用视频模板处理镜头', mode: 'write', recipe, ...extra });
  const shot = await create(R);
  const merge = await create(concat, { waitFor: [shot.id], mode: 'read' });
  const take = async () => {
    const { jobs } = await node('poll', { running: [] });
    assert.equal(jobs.length, 1, JSON.stringify(f._t.jobs().map(j => [j.status, j.error])));
    const [spec] = jobs;
    assert.equal(spec.executor, 'claude', '模板仍按文件夹的执行者范围核对');
    assert.equal(spec.recipe.templateOnly, true);
    assert.equal(spec.accountSlot, undefined);
    assert.equal(spec.gateway, undefined);
    return spec;
  };
  await node('result', reply(await take(), { status: 'failed', error: '解码失败' }));
  const spec = await take();
  assert.deepEqual(spec.recipe.missing, [{ job: shot.id, title: shot.title }]);
  await node('result', reply(spec, { recipe: { id: 'concat', joined: 0, issues: [{ job: shot.id, file: '', reason: '缺片' }] }, outputs: [] }));
  assert.equal(merge.status, 'done');
  assert.match(merge.answer, /镜头 1 没做成.*没有出片.*登录.*重做/);
  assert.equal(f._t.jobs().length, 2);
});

test('原镜头有指定执行者但登录已过期：不把镜头交给其他 AI', async t => {
  const { make, poll, report, register, f } = await setup(t, { recipes: true, executors: [{ id: 'opencode' }, { id: 'codex' }] });
  const up = await make(R, { executor: 'codex' });
  const merge = await make(concat, { waitFor: [up.id] });
  await report(reply((await poll()).jobs[0], { status: 'failed', error: '账号已掉线' }));
  await register({ executors: [{ id: 'opencode' }, { id: 'codex', unavailableSlots: ['default'] }] });
  const [spec] = (await poll()).jobs;
  await report(reply(spec, { recipe: { id: 'concat', joined: 0, issues: [{ job: up.id, file: '', reason: '没有交片' }] } }));
  assert.match(merge.answer, /镜头 1.*Codex 当前不可用.*重做/);
  assert.equal(merge.concat.needsLogin, true);
  assert.equal(f._t.jobs().length, 2);
});

test('重拼单只交回一个空文件时，原单和重拼单都不能报全片已做好', async t => {
  const { merge, take, report, detail } = await fourShots(t);
  await report(reply(await take(), { outputs: [{ path: '补片.mp4', size: 100 }] }));
  const final = await take();
  await report(reply(final, { recipe: { id: 'concat' }, outputs: [{ path: '拼接.mp4', size: 0 }] }));
  assert.match(merge.answer, /全片没能重拼成功/);
  assert.equal((await detail(final.id)).answer, merge.answer);
});

test('重拼等待中被取消，初次拼接和重拼单都不再预告会自动重拼', async t => {
  const { f, merge, detail, take, report } = await fourShots(t);
  await report(reply(await take(), { outputs: [{ path: '补片.mp4', size: 30 }] }));
  const id = merge.concat.rejoin;
  const [status] = await f.handle('/flow/action', 'POST', new URLSearchParams(), () => ({ action: 'cancel', id }), 'console');
  assert.equal(status, 200);
  assert.match((await detail(id)).concat.message, /重拼单已取消/);
  assert.match(merge.answer, /重拼单已取消/);
  assert.doesNotMatch(merge.answer, /会自动重拼/);
  assert.equal(f._t.jobs().filter(j => j.relayFor).length, 1);
});

test('自动接上的六个镜头能原位重拼，接力仍等项目允许开跑，手填的上限不变', async t => {
  const { make, report, poll, register, video, detail } = await setup(t, { recipes: true });
  const shots = [];
  for (let i = 0; i < 6; i++) shots.push(await make(R, { prompt: '处理第 ' + (i + 1) + ' 段' }));
  const ids = shots.map(j => j.id);
  const success = spec => report(reply(spec, { outputs: [{ path: '片段.mp4', size: 10 }] }));
  const [first, ...others] = (await poll()).jobs;
  await success(first);
  await assert.rejects(make(concat, { waitFor: ids }), /最多填写 5 个/);
  const merge = await make(concat, { prompt: '把这几个镜头拼起来' });
  assert.deepEqual(merge.waitFor, ids);
  for (const spec of others) await success(spec);
  const [a, b] = (await poll()).jobs;
  await report(reply(b, { status: 'failed', error: '读不出最后一段' }));
  await success(a);
  const [spec] = (await poll()).jobs;
  assert.equal(spec.id, merge.id);
  assert.deepEqual(spec.inputs.map(i => i.job), ids.slice(0, -1));
  await register({ requiresApproval: true });
  await report(reply(spec, { recipe: { id: 'concat', joined: 5, issues: [{ job: b.id, file: '', reason: '缺第六段' }] },
    outputs: [{ path: '拼接-部分.mp4', size: 50 }] }));
  const { relays } = merge.concat;
  assert.equal(relays.length, 1);
  const relay = await detail(relays[0].id);
  assert.equal(relay.status, 'awaiting-start');
  assert.equal(relay.start.recipe.handoff, true);
  assert.equal(relay.start.relayFor, merge.id);
  assert.deepEqual((await poll()).jobs, []);
  const order = [...ids.slice(0, -1), relay.id];
  assert.equal(merge.concat.rejoin, undefined);
  await register({ requiresApproval: true, projects: [{ id: 'video', path: video, label: '视频', trusted: true }] });
  const [allowed] = (await poll()).jobs;
  assert.equal(allowed.id, relay.id);
  await success(allowed);
  const { rejoin } = merge.concat;
  assert.deepEqual((await detail(rejoin)).waitFor, order);
  const [final] = (await poll()).jobs;
  assert.equal(final.id, rejoin);
  assert.deepEqual(final.inputs.map(i => i.job), order);
});

test('派出接力后控制面重启，只补建缺少的重拼单，原镜头和接力都不重复派', async t => {
  const { f, merge, ids, dir, video } = await fourShots(t);
  const relayId = merge.concat.relays[0].id;
  f._t.saveNow();
  // 模拟存盘刚完成接力、还没写入重拼和结果卡的那个时刻。
  const file = path.join(dir, 'flow', 'jobs.json');
  const rows = JSON.parse(fs.readFileSync(file, 'utf8')).filter(j => !j.reconcatOf);
  const first = rows.find(j => j.id === merge.id);
  first.pendingConcat = true;
  delete first.concat;
  delete first.shots;
  delete first.shotsChecked;
  first.answer = '';
  fs.writeFileSync(file, JSON.stringify(rows));
  const reopened = makeFlow({ HOME: path.dirname(dir), CONF_DIR: dir }, { offlineExecutors: true, noTimers: true });
  const handle = (route, body) => reopened.nodes.handle('worker', '/node/' + route, { v: 1, ...body });
  await handle('hello', { node: 'worker', version: '1', platform: 'linux', sandboxed: 'bwrap', concurrency: 4, requiresApproval: false,
    executors: [{ id: 'opencode' }, { id: 'codex' }], projects: [{ id: 'video', label: '视频', path: video }], recipes: true, chainInputs: true });
  const jobs = reopened._t.jobs();
  const restored = jobs.find(j => j.id === merge.id);
  const until = Date.now() + 5000;
  while (restored.pendingConcat && Date.now() < until) await require('node:timers/promises').setTimeout(10);
  assert.equal(restored.pendingConcat, undefined);
  assert.deepEqual(jobs.filter(j => j.relayFor).map(j => j.id), [relayId]);
  assert.deepEqual(restored.shots.map(s => s.original), ids, '读老单时按 waitFor 建表');
  assert.equal(jobs.filter(j => j.reconcatOf).length, 0);
  const order = [ids[0], relayId, ids[2], ids[3]];
  const [relay] = (await handle('poll', { running: [] })).jobs;
  assert.equal(relay.id, relayId);
  await handle('result', reply(relay, { outputs: [{ path: '接力.mp4', size: 30 }] }));
  assert.deepEqual(jobs.filter(j => j.reconcatOf).map(j => j.id), [restored.concat.rejoin]);
  const [final] = (await handle('poll', { running: [] })).jobs;
  assert.deepEqual(final.inputs.map(i => i.job), order);
  await handle('result', reply(final, { recipe: { id: 'concat' }, outputs: [{ path: '拼接.mp4', size: 90 }] }));
  assert.match(restored.answer, /全片已重拼好/);
  reopened._t.saveNow();
});

test('前面没有 Flow 单可接（刚在 Code 页做过）：视频文件夹里只说「把宣传视频第3集拼起来」→ 按每个镜头最新一版的拼接模板单；不是视频文件夹、多提要求仍是 AI 单（N2 ⑦ 走查）', async t => {
  const { f, poll, register } = await setup(t, { recipes: true });
  await register({ projects: [{ id: 'big', label: '大文件夹', path: '/w' }, { id: 'video', label: '宣传视频/第3集', path: '/w/v', parent: 'big', kind: 'video' }, { id: 'docs', label: '笔记', path: '/w/n', parent: 'big', kind: 'docs' }] });
  const j = await f._t.create({ node: 'worker', project: 'video', executor: 'opencode', mode: 'read', prompt: '把宣传视频 第3集拼起来' });
  assert.deepEqual([j.recipe?.id, j.recipe?.latest, j.recipe?.useInputs, j.mode], ['concat', true, undefined, 'write']);
  assert.deepEqual(j.waitFor || [], []);
  const [spec] = (await poll()).jobs;
  assert.deepEqual([spec.recipe.id, spec.recipe.latest, spec.recipe.files], ['concat', true, []]);
  assert.doesNotThrow(() => proto.checkSpec ? proto.checkSpec(spec) : proto.checkRecipe(spec.recipe));
  const ai = await f._t.create({ node: 'worker', project: 'video', executor: 'opencode', mode: 'read', prompt: '把第3集拼起来，加个转场' });
  assert.equal(ai.recipe, undefined, '多提了要求：仍是 AI 单');
  const docs = await f._t.create({ node: 'worker', project: 'docs', executor: 'opencode', mode: 'read', prompt: '把笔记拼起来' });
  assert.equal(docs.recipe, undefined, '不是视频文件夹：仍是 AI 单');
  assert.throws(() => proto.checkRecipe({ id: 'concat', files: ['a.mp4'], opts: {}, latest: true }));
  assert.throws(() => proto.checkRecipe({ id: 'denoise', files: [], opts: {}, latest: true }));
});

test('手选原片没有上游单：按原顺序复检同名文件，连续复检仍坏不自动循环，修好才关闭提醒', async t => {
  const { make, poll, report, detail, f } = await setup(t, { recipes: true, executors: [] });
  const files = ['片尾.mp4', '第二段.mp4', '片头.mp4'];
  const root = await make({ ...concat, files });
  const problems = { id: 'concat', joined: 2, issues: [{ job: '', file: files[1], reason: '读不出时长' }] };
  const part = { recipe: problems, outputs: [{ path: '拼接-部分.mp4', size: 99 }] };
  await report(reply((await poll()).jobs[0], part));
  assert.deepEqual(root.shots.map(s => s.path), files);
  assert.equal(root.shots[1].action, 'file');
  assert.match(root.answer, /镜头 2.*第二段.mp4.*读不出时长/);
  assert.deepEqual(root.concat.relays, []);
  for (let i = 0; i < 2; i++) {
    const [status, result] = await f.handle('/flow/action', 'POST', new URLSearchParams(),
      () => ({ id: root.id, action: 'shot-retry', num: 2 }), 'console');
    assert.equal(status, 200, result.error);
    const [again] = (await poll()).jobs;
    assert.equal(again.id, root.concat.rejoin);
    assert.deepEqual(again.recipe.files, files);
    assert.equal(again.recipe.templateOnly, true);
    await report(reply(again, i ? { recipe: { id: 'concat' }, outputs: [{ path: '拼接.mp4', size: 999 }] } : part));
    assert.equal(root.concat.open, i === 0);
    assert.deepEqual((await poll()).jobs, []);
  }
  assert.ok((await detail(root.id)).concat.full);
  assert.equal(root.shots.some(s => s.reason), false);
  assert.equal(f._t.jobs().filter(j => j.reconcatOf).length, 2);
});

test('重做最新一版沿用原位置并重新选版，追加要求在没账号时先说明，登录后保留', async t => {
  const { make, poll, report, f, register, video } = await setup(t, { recipes: true, executors: [] });
  const root = await make({ ...concat, latest: true }, { subdir: '素材', deferredExtra: '统一亮度' });
  const [chosen] = (await poll()).jobs;
  const takes = ['输出/旧单/第1段-降噪.mp4', '第2段.mp4'];
  await report(reply(chosen, { recipe: { id: 'concat', takes }, outputs: [{ path: '拼接.mp4', size: 99 }] }));
  assert.deepEqual(root.shots.map(s => s.path), takes);
  const retry = () => f.handle('/flow/action', 'POST', new URLSearchParams(), () => ({ id: root.id, action: 'retry', note: '片尾调暗' }), 'console');
  const [bad, reason] = await retry();
  assert.equal(bad, 400);
  assert.match(reason.error, /额外要求需要 AI 账号/);
  assert.deepEqual((await poll()).jobs, []);
  await register({ executors: [{ id: 'opencode' }], projects: [{ id: 'video', path: video, label: '视频' }] });
  const [status, result] = await retry();
  assert.equal(status, 200, result.error);
  const [again] = (await poll()).jobs;
  assert.equal(again.recipe.latest, undefined);
  assert.equal(again.recipe.refreshTakes, true);
  assert.equal(again.recipe.rootOutputs, true);
  assert.equal(again.recipe.extra, '统一亮度\n片尾调暗');
  assert.equal(again.subdir, '素材');
  assert.deepEqual(again.recipe.files, takes);
});

test('两位分别重做，最后一个成功才重拼；重拼中又有新成品，较早的回执不能覆盖新顺序', async t => {
  const { make, poll, report, f } = await setup(t, { recipes: true });
  const shots = [await make(R), await make(R), await make(R)];
  const ids = shots.map(j => j.id);
  const root = await make(concat, { waitFor: ids });
  const success = (s, path = '成品.mp4') => report(reply(s, { outputs: [{ path, size: 100 }] }));
  const [a, b, c] = (await poll()).jobs;
  await success(c);
  for (const s of [a, b]) await report(reply(s, { status: 'failed', error: '没有交片' }));
  await report(reply((await poll()).jobs[0], { recipe: { id: 'concat', joined: 1,
    issues: [a, b].map(({ id: job }) => ({ job, file: '', reason: '没有交片' })) }, outputs: [{ path: '拼接-部分.mp4', size: 1 }] }));
  const fixes = (await poll()).jobs;
  assert.equal(fixes.length, 2);
  await Promise.all(fixes.map(s => report(reply(s, { status: 'failed', error: '尚未做成' }))));
  const act = async (action, id, num) => {
    const [status, body] = await f.handle('/flow/action', 'POST', new URLSearchParams(), () => ({ id, action, num }), 'console');
    assert.equal(status, 200, body.error);
    return body.id;
  };
  const left = await act('shot-retry', root.id, 1);
  const right = await act('retry', fixes[1].id);
  const [x, y] = (await poll()).jobs;
  assert.deepEqual([x.id, y.id], [left, right]);
  assert.deepEqual(y.recipe.files, R.files, '从接力单点重做也带上原来的文件');
  assert.equal(y.recipe.handoff, undefined, '人工重做按模板处理，不再自动接力');
  assert.equal(y.relayFor, undefined);
  await success(y);
  assert.equal(root.concat.rejoin, undefined);
  await success(x);
  const [old] = (await poll()).jobs;
  assert.deepEqual(old.inputs.map(i => i.job), [left, right, ids[2]]);
  const latest = await act('retry', right);
  const [z] = (await poll([{ id: old.id, attempt: old.attempt }])).jobs;
  assert.equal(z.id, latest);
  await success(z);
  assert.equal(root.shots[1].source, latest);
  assert.equal(f._t.jobs().filter(j => j.reconcatOf).length, 1, '不并发派两张重拼');
  await report(reply(old, { recipe: { id: 'concat', joined: 2, issues: [{ job: right, file: '成品.mp4', reason: '旧版的坏片' }] },
    outputs: [{ path: '拼接-部分.mp4', size: 200 }] }));
  const [current] = (await poll()).jobs;
  assert.deepEqual(current.inputs.map(i => i.job), [left, latest, ids[2]]);
  assert.equal(root.shots[1].reason, undefined);
  await success(current, '拼接.mp4');
  assert.equal(root.concat.full, current.id);
  assert.equal(f._t.jobs().filter(j => j.relayFor).length, 2);
  assert.deepEqual((await poll()).jobs, []);
});

test('镜头缺失超过三天、后面已派出 90 单仍可从需要处理打开，重启保留镜头和失败原因', async t => {
  const { f, merge, ids, take, report, dir } = await fourShots(t);
  const relay = await take();
  await report(reply(relay, { status: 'failed', error: '未识别的转码错误 X973' }));
  const at = Date.now() - 5 * 864e5;
  merge.endedAt = merge.upd = at;
  const jobs = f._t.jobs();
  for (let i = 0; i < 90; i++) jobs.push({ ...jobs[0], id: 'new' + i, status: 'failed', endedAt: Date.now(), error: '其他错误' });
  const view = async (flow, name) => (await flow.handle('/flow/' + name, 'GET',
    new URLSearchParams(name === 'job' ? { id: merge.id } : {}), () => ({}), 'console'))[1];
  assert.ok((await view(f, 'summary')).needs.some(n => n.kind === 'concat-shots' && n.id === merge.id));
  assert.ok((await view(f, 'status')).jobs.some(j => j.id === merge.id));
  f._t.saveNow();
  const reopened = makeFlow({ HOME: path.dirname(dir), CONF_DIR: dir }, { offlineExecutors: true, noTimers: true });
  const d = await view(reopened, 'job');
  assert.deepEqual(d.shots.map(s => s.source), ids);
  assert.equal(d.shots[1].reason, '未识别的转码错误 X973');
  assert.ok((await view(reopened, 'summary')).needs.some(n => n.kind === 'concat-shots' && n.id === merge.id));
  reopened._t.saveNow();
});

test('先查出坏镜头、剩余片段也转码失败时仍按位提醒，不能选一份不存在的部分片', async t => {
  const { make, poll, report, f } = await setup(t, { recipes: true, executors: [] });
  const files = ['片头.mp4', '坏了.mp4', '片尾.mp4'];
  const root = await make({ ...concat, files });
  const action = body => f.handle('/flow/action', 'POST', new URLSearchParams(), () => ({ id: root.id, ...body }), 'console');
  const needs = async () => (await f.handle('/flow/summary', 'GET', new URLSearchParams(), () => ({}), 'console'))[1].needs.filter(n => n.id === root.id);
  const result = { status: 'failed', error: '固定做法没做成，没能合并', recipe: { id: 'concat', needsLogin: true, joined: 2,
    issues: [{ job: '', file: files[1], reason: '读不出时长' }] } };
  await report(reply((await poll()).jobs[0], result));
  assert.equal(root.status, 'failed');
  assert.deepEqual((await needs()).map(n => n.kind), ['concat-shots']);
  assert.match(root.shots[1].reason, /坏了.mp4.*读不出时长/);
  assert.equal((await action({ action: 'shot-accept' }))[0], 400);
  assert.equal((await action({ action: 'shot-accept', dismiss: true }))[0], 200);
  assert.deepEqual(await needs(), [], '不补了也不应另报一张失败单');
  assert.equal((await action({ action: 'shot-accept', undo: true }))[0], 200);
  assert.deepEqual((await needs()).map(n => n.kind), ['concat-shots']);
  for (let i = 0; i < 2; i++) {
    const [code, body] = await action({ action: 'shot-retry', num: 2 });
    assert.equal(code, 200, body.error);
    const [again] = (await poll()).jobs;
    assert.deepEqual(again.recipe.files, files);
    await report(reply(again, i ? { recipe: { id: 'concat' }, outputs: [{ path: '拼接.mp4', size: 88 }] } : result));
    assert.equal((await needs()).length, i === 0 ? 1 : 0);
    assert.deepEqual((await poll()).jobs, []);
  }
  assert.ok(root.concat.full);
});

test('从原拼接单手动复检仍是同一份坏文件，保留上次接力失败的原因和按钮', async t => {
  const { f, take, report, merge, run, poll } = await fourShots(t, { corrupt: true });
  const relay = await take();
  await report(reply(relay, { status: 'failed', error: '额度用完', failure: { kind: 'codex_quota' } }));
  const [code, body] = await f.handle('/flow/action', 'POST', new URLSearchParams(),
    () => ({ action: 'retry', id: merge.id }), 'console');
  assert.equal(code, 200, body.error);
  const again = await take();
  await run(again);
  assert.match(merge.shots[1].reason, /成品.mp4.*读不出文件.*额度用完/);
  assert.equal(merge.shots[1].action, 'quota');
  assert.equal(merge.concat.partial, again.id);
  assert.equal(f._t.jobs().filter(j => j.relayFor).length, 1);
  assert.deepEqual((await poll()).jobs, []);
});

test('镜头失败后账号才下线，用户不登录也能手动补好，交片后不能再触发先前排队的自动重试', async t => {
  const { f, make, poll, register, report } = await setup(t, { recipes: true });
  const up = await make(R);
  await report(reply((await poll()).jobs[0], { status: 'failed', error: '处理超时' }));
  assert.ok(up.retryAt);
  up.retryAt = Date.now() - 1;
  await register({ executors: [] });
  const root = await make(concat, { waitFor: [up.id] });
  const [first] = (await poll()).jobs;
  await report(reply(first, { recipe: { id: 'concat', joined: 0, issues: [{ job: up.id, file: '', reason: '没能处理' }] } }));
  assert.equal(root.shots[0].action, 'login');
  assert.match(root.shots[0].reason, /也可以不登录，直接按固定做法重做/);
  assert.equal(up.retryAt, undefined);
  const [code, next] = await f.handle('/flow/action', 'POST', new URLSearchParams(),
    () => ({ id: root.id, action: 'shot-retry', num: 1 }), 'console');
  assert.equal(code, 200, next.error);
  const [redo] = (await poll()).jobs;
  assert.equal(redo.recipe.templateOnly, true);
  await report(reply(redo, { outputs: [{ path: '成品.mp4', size: 42 }] }));
  const [full] = (await poll()).jobs;
  assert.equal(full.recipe.templateOnly, true);
  assert.deepEqual(full.inputs.map(i => i.job), [redo.id]);
  await report(reply(full, { recipe: { id: 'concat' }, outputs: [{ path: '拼接.mp4', size: 42 }] }));
  assert.equal(root.concat.full, full.id);
  await register({ executors: [{ id: 'opencode' }] });
  await f._t.retryTick();
  assert.equal(f._t.jobs().length, 4);
  assert.deepEqual((await poll()).jobs, []);
});

test('补片时拼接用的账号掉线，重拼不能丢掉额外要求，登录后按原要求和新片单重做', async t => {
  const { make, poll, report, register, f } = await setup(t, { recipes: true });
  const up = await make(R);
  const root = await make({ ...concat, extra: '开头留一秒黑屏' }, { waitFor: [up.id] });
  const action = (a, num) => f.handle('/flow/action', 'POST', new URLSearchParams(), () => ({ action: a, id: root.id, num }), 'console');
  const take = async () => (await poll()).jobs[0];
  await report(reply(await take(), { status: 'failed', error: '处理超时' }));
  await report(reply(await take(), { recipe: { id: 'concat', joined: 0, issues: [{ job: up.id, file: '', reason: '没交片' }] } }));
  const relay = await take();
  assert.equal(relay.relayFor, root.id);
  await report(reply(relay, { status: 'failed', error: '账号掉线', failure: { kind: 'auth' } }));
  await register({ executors: [] });
  assert.equal((await action('shot-retry', 1))[0], 200);
  const redo = await take();
  assert.equal(redo.recipe.templateOnly, true);
  await report(reply(redo, { outputs: [{ path: '补好了.mp4', size: 20 }] }));
  assert.equal(root.shots[0].source, redo.id);
  assert.equal(root.concat.needsLogin, true);
  assert.match(root.concat.message, /额外要求.*登录一个 AI 账号.*重做/);
  assert.doesNotMatch(root.concat.message, /executor|local-pc/);
  assert.deepEqual((await poll()).jobs, []);
  assert.equal((await action('retry'))[0], 400);
  await register({ executors: [{ id: 'opencode' }] });
  const [code, full] = await action('retry');
  assert.equal(code, 200, full.error);
  const spec = await take();
  assert.equal(spec.id, full.id);
  assert.equal(spec.recipe.extra, root.recipe.extra);
  assert.deepEqual(spec.inputs.map(i => i.job), [redo.id]);
});
