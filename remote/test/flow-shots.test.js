'use strict';
// M1 拼接补救。真生成、检查、转码、拼接、解码视频，只有 AI 回答和网络传输用夹具。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { Readable } = require('node:stream');
const { setTimeout: delay } = require('node:timers/promises');
const makeFlow = require('../flow.js');
const proto = require('../node-proto.js');
const platform = require('../platform/index.js');
const { testWindow } = require('./fixtures/window.js');
const { runJob } = require('../../local/node-work.js');
const hybrid = require('../../local/node-hybrid.js');
const media = require('../../local/media-run.js');
const { projectMedia } = require('../../local/project-media.js');

const real = ['ffmpeg', 'ffprobe'].every(bin => spawnSync(bin, ['-version'], { windowsHide: true }).status === 0);
async function noTools() {
  const r = await media.run({ ffmpeg: 'loop-missing-ffmpeg', ffprobe: 'loop-missing-ffprobe', recipe: 'denoise',
    files: ['镜头.mp4'], outDir: os.tmpdir() });
  assert.equal(r.ok, false);
  assert.equal(r.aiOk, false);
  assert.match(r.error, /找不到视频工具/);
}
function ff(...args) {
  const r = spawnSync('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-filter_threads', '1', ...args],
    { windowsHide: true, timeout: 60000 });
  assert.equal(r.status, 0, String(r.stderr));
  return r.stdout;
}
const names = [1, 2, 3, 4].map(i => '第' + i + '段.mp4');
// 只有四种固定输入。每种用 ffmpeg 真编码一次，按字节写独立副本，故意损坏某一段不会影响其他用例。
// 成品仍逐次转码、拼接并解码验像素。
const clips = new Map();
function clip(file, n) {
  if (clips.has(n)) return fs.writeFileSync(file, clips.get(n), { flag: 'wx' });
  const gray = (n * 48).toString(16).repeat(3);
  ff('-f', 'lavfi', '-i', 'color=c=0x' + gray + ':s=128x96:r=10', '-t', '0.6', '-c:v', 'libx264', '-threads', '1', '-pix_fmt', 'yuv420p', file);
  clips.set(n, fs.readFileSync(file));
}
// 每段六帧。按实际像素辨认镜头，不能只比派单的文件名或时长。
function order(file) {
  const frames = ff('-threads', '1', '-i', file, '-vf', 'scale=2:2,format=gray', '-threads', '1', '-f', 'rawvideo', '-');
  const result = [];
  for (let i = 0; i < frames.length; i += 4) {
    const n = Math.round(frames[i] / 48);
    if (n !== result.at(-1)) result.push(n);
  }
  assert.ok(frames.length >= result.length * 5 * 4);
  return result;
}
const ok = ([status, body]) => { assert.equal(status, 200, body?.error); return body; };
const denoise = file => ({ id: 'denoise', files: [file], opts: { picture: 'yes' } });
const concat = { id: 'concat', files: [], opts: { fade: 'no' } };
const output = (root, id, file) => path.join(hybrid.outDir(root, id), file);
const fixtureParent = platform => platform === 'win32' ? os.homedir() : os.tmpdir();

test('同一灰度只生成一次，写坏一个镜头不会污染别的镜头和后续用例', t => {
  if (!real) return noTools();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-clips-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const files = names.map(name => path.join(dir, name));
  clip(files[0], 1);
  const bytes = clips.get(1);
  clip(files[1], 1);
  fs.writeFileSync(files[0], '损坏');
  clip(files[2], 1);
  assert.strictEqual(clips.get(1), bytes);
  for (const file of files.slice(1, 3)) assert.deepEqual(fs.readFileSync(file), bytes);
});

test('Windows 的测试项目避开受保护的 AppData，其他系统仍用临时目录', () => {
  assert.equal(fixtureParent('win32'), os.homedir());
  assert.equal(fixtureParent('linux'), os.tmpdir());
});

async function setup(t, ai = true) {
  require('./fixtures/loop-io.js')(platform, (obj, key, fn) => t.mock.method(obj, key, fn));
  const HOME = fs.realpathSync.native(fs.mkdtempSync(path.join(fixtureParent(process.platform), 'loop-shots-')));
  const dir = path.join(HOME, 'state'), root = path.join(HOME, '素材');
  fs.mkdirSync(root); fs.mkdirSync(dir);
  const node = 'local-pc', project = { id: 'movie', path: root, copyIgnored: [], verify: [], executors: ['codex'], trusted: true }; // 手机上的操作要求文件夹已在电脑上允许直接开跑
  const config = { name: node, projects: [project], executors: {} };
  platform.privateWrite(path.join(dir, 'node.json'), JSON.stringify(config));
  const load = () => makeFlow({ HOME, CONF_DIR: dir, edition: 'loop', localControl: true }, { offlineExecutors: true, noTimers: true });
  let f = load();
  t.after(() => { f._t.saveNow(); fs.rmSync(HOME, { recursive: true, force: true, maxRetries: 3 }); });
  await f.nodes.register({ action: 'add', name: node });
  const call = (route, body) => f.nodes.handle(node, '/node/' + route, { v: 1, ...body });
  const hello = (loggedIn = ai, trusted = true) => call('hello', { node, version: '1', platform: process.platform, concurrency: 4,
    requiresApproval: true, recipes: true, chainInputs: true, shotRepair: true, outputDrop: true, executors: loggedIn ? [{ id: 'codex' }] : [],
    projects: [{ id: project.id, path: root, label: '素材', ...(trusted && { trusted }), allowedExecutors: project.executors }] });
  await hello();
  const jobs = () => f._t.jobs();
  const reboot = async change => {
    assert.ok(f._t.saveNow());
    if (change) {
      const file = path.join(dir, 'flow', 'jobs.json');
      const rows = JSON.parse(fs.readFileSync(file, 'utf8'));
      fs.writeFileSync(file, JSON.stringify(change(rows)));
    }
    f = load();
    await hello();
    const end = Date.now() + 5000;
    while (jobs().some(j => j.pendingConcat) && Date.now() < end) await delay(10);
    assert.equal(jobs().some(j => j.pendingConcat), false);
  };
  const app = { app: true }; // 按「用回环 App 扫码」配的手机算（浏览器配对的限制见 phone-tiers 审计 C4-1 用例）
  const get = async (p, id, who = 'console') => ok(await f.handle(p, 'GET', new URLSearchParams(id ? { id } : {}), who === 'phone' ? undefined : () => ({}), who, null, app)); // 手机的读请求不许带正文
  const detail = (id, who) => get('/flow/job', id, who);
  const needs = async who => (await get('/flow/summary', null, who)).needs;
  const post = (p, body, who = 'console') => f.handle(p, 'POST', new URLSearchParams(), () => body, who, null, app);
  const action = (id, action, args = {}, who) => post('/flow/action', { id, action, ...args }, who);
  const request = (recipe, extra) => post('/flow/jobs', { node, project: project.id, mode: 'write', executor: ai ? 'codex' : '',
    prompt: '处理选中的视频', needs_approval: true, recipe, ...extra });
  const make = async (recipe, extra) => ok(await request(recipe, extra));
  const poll = async () => (await call('poll', { running: [] })).jobs;
  const take = async () => {
    const batch = await poll();
    assert.equal(batch.length, 1, JSON.stringify(jobs().map(j => [j.title, j.status, j.error])));
    return batch[0];
  };
  const report = r => call('result', r);
  const run = async (spec, execute = assert.fail) => {
    const r = await runJob({ spec, dir, project, config, execute });
    await report(r);
    return r;
  };
  const fail = (spec, kind, error) => report({ v: 1, id: spec.id, attempt: spec.attempt, status: 'failed', answer: '', rounds: 0,
    files: [], verifies: [], error, ...(kind && { failure: { kind } }) });
  const sign = testWindow(dir);
  const restore = async id => {
    ok(await post('/flow/window-action', sign({ id, action: 'restore' }), 'client'));
    const { outputDrops, jobs } = await call('poll', { running: [] });
    assert.deepEqual(jobs, []);
    assert.equal(outputDrops[0].job, id);
    await call('output-drop', { id: outputDrops[0].id, ok: true });
  };
  const handler = projectMedia({ dir, json: (_, status, body) => [status, body], useShot: async b => {
    const [status, result] = await post('/flow/window-action', sign(b), 'client');
    if (status !== 200) throw Object.assign(Error(result.error), { status });
    return result;
  } });
  const upload = (id, bytes, num = 2, ext = 'mp4') => {
    f._t.saveNow();
    const req = Readable.from([bytes]);
    req.method = 'POST'; req.headers = { 'content-type': 'application/octet-stream' };
    return handler(req, {}, new URL('/api/media/shot?' + new URLSearchParams({ project: project.id, job: id, num, ext }), 'http://localhost'));
  };
  return { root, HOME, jobs, hello, reboot, action, request, make, poll, take, report, run, fail, detail, needs, upload, post, sign, restore };
}

const done = (spec, path, recipe) => ({ v: 1, id: spec.id, attempt: spec.attempt, answer: '', status: 'ok', rounds: 0,
  files: [], verifies: [], outputs: path ? [{ path, size: 200 }] : [], ...(recipe && { recipe }) });

test('升级前做成或已合入的拼接单，上游被清走或恢复原样，连续重启不报缺片也不派接力', async t => {
  const h = await setup(t);
  const a = await h.make(denoise(names[0])), b = await h.make(denoise(names[1]));
  for (const s of await h.poll()) await h.report(done(s, '成品.mp4'));
  // 升级前就另有一次重做，原拼接单选的仍是当时那一张。恢复来源不能触发重拼。
  ok(await h.action(b.id, 'retry'));
  await h.report(done(await h.take(), '另一版.mp4'));
  const waitFor = [a.id, b.id];
  const roots = [await h.make(concat, { waitFor }), await h.make(concat, { waitFor }), await h.make(concat, { waitFor })];
  for (const s of await h.poll()) await h.report(done(s, '拼接.mp4', { id: 'concat' }));
  await h.reboot(rows => {
    rows.find(j => j.id === b.id).outputsDropped = Date.now();
    for (const [i, r] of roots.entries()) {
      const root = rows.find(j => j.id === r.id);
      root.status = i ? 'applied' : 'done';
      if (i === 2) root.pendingConcat = true; // 交回全片后、清掉待核对标记前停机。
      delete root.shots;
      delete root.shotsChecked;
    }
    return rows.filter(j => j.id !== a.id);
  });
  for (let boot = 0; boot < 2; boot++) {
    if (boot) await h.reboot();
    for (const { id } of roots) {
      const root = h.jobs().find(j => j.id === id);
      assert.equal(root.shotsChecked, id);
      assert.deepEqual(root.shots.map(s => s.original), waitFor);
      assert.equal(root.shots.some(s => s.reason), false);
      assert.equal(root.concat, undefined);
    }
    assert.equal((await h.needs()).some(n => n.kind === 'concat-shots'), false);
    assert.equal(h.jobs().length, roots.length + 2);
    assert.deepEqual(await h.poll(), []);
  }
});

test('升级前在拼好全片之后又重做过镜头的老单，连续重启不补派没人要的重拼单', async t => {
  const h = await setup(t);
  const a = await h.make(denoise(names[0])), b = await h.make(denoise(names[1]));
  for (const s of await h.poll()) await h.report(done(s, '成品.mp4'));
  const root = await h.make(concat, { waitFor: [a.id, b.id] });
  await h.report(done(await h.take(), '拼接.mp4', { id: 'concat' }));
  const again = ok(await h.action(b.id, 'retry'));
  await h.report(done(await h.take(), '另一版.mp4'));
  // 旧版不会自动重拼：把新版当场派出的重拼单和镜头表抹掉，还原成升级前的存档。
  await h.reboot(rows => {
    const r = rows.find(j => j.id === root.id);
    for (const k of ['shots', 'shotsChecked', 'concat', 'pendingConcat']) delete r[k];
    return rows.filter(j => j.reconcatOf !== root.id);
  });
  for (let boot = 0; boot < 3; boot++) {
    if (boot) await h.reboot();
    assert.equal(h.jobs().length, 4, '第 ' + (boot + 1) + ' 次启动');
    assert.equal(h.jobs().some(j => j.reconcatOf), false);
    assert.equal((await h.needs()).some(n => n.kind === 'concat-shots'), false);
    assert.deepEqual(await h.poll(), []);
    const r = h.jobs().find(j => j.id === root.id);
    assert.equal(r.shotsChecked, root.id);
    assert.equal(r.shots[1].source, again.id, '来源静默推到升级时的最新成品，之后再重做才算新变化');
  }
});

test('补出全片后再次重拼失败，恢复来源或全片不会把新单的失败变成缺镜头', async t => {
  const h = await setup(t);
  const up = await h.make(denoise(names[0]));
  const root = await h.make(concat, { waitFor: [up.id] });
  await h.report(done(await h.take(), '原片.mp4'));
  await h.report(done(await h.take(), '', { id: 'concat', joined: 0, issues: [{ job: up.id, file: '原片.mp4', reason: '读不出时长' }] }));
  const relay = await h.take();
  await h.report(done(relay, '补好.mp4'));
  const full = await h.take();
  await h.report(done(full, '拼接.mp4', { id: 'concat' }));
  const redo = ok(await h.action(root.id, 'retry'));
  await h.fail(await h.take(), 'executor', '磁盘已满');
  const needs = async () => (await h.needs()).map(n => [n.id, n.kind]);
  assert.deepEqual(await needs(), [[redo.id, 'failed']]);
  await h.restore(relay.id);
  assert.equal((await h.detail(root.id)).concat.full, full.id);
  await h.restore(full.id);
  for (let i = 0; i < 2; i++) {
    if (i) await h.reboot();
    const d = await h.detail(root.id);
    assert.match(d.concat.message, /全片已恢复原样，点重做可以再拼/);
    assert.equal(d.shots[0].reason, undefined);
    assert.deepEqual(await needs(), [[redo.id, 'failed']]);
    assert.deepEqual(await h.poll(), []);
  }
});

test('原单曾交回全片，后来镜头有了新版，停在存表和建单之间重启仍会补派一次', async t => {
  const h = await setup(t);
  const shot = await h.make(denoise(names[0]));
  const root = await h.make(concat, { waitFor: [shot.id] });
  await h.report(done(await h.take(), '旧版.mp4'));
  await h.report(done(await h.take(), '拼接.mp4', { id: 'concat' }));
  const redo = ok(await h.action(shot.id, 'retry'));
  await h.report(done(await h.take(), '新版.mp4'));
  await h.reboot(rows => {
    const first = rows.find(j => j.id === root.id);
    assert.equal(first.shots[0].source, redo.id);
    assert.equal(first.shotsChecked, root.id);
    delete first.concat;
    first.pendingConcat = true;
    return rows.filter(j => j.reconcatOf !== root.id);
  });
  const s = await h.take();
  assert.deepEqual(s.inputs, [{ job: redo.id, files: ['新版.mp4'] }]);
  await h.report(done(s, '拼接.mp4', { id: 'concat' }));
  await h.reboot();
  assert.equal((await h.detail(root.id)).concat.full, s.id);
  assert.equal(h.jobs().filter(j => j.reconcatOf === root.id).length, 1);
  assert.deepEqual(await h.poll(), []);
});

test('旧重拼单已交回全片，接力单已清走，升级时也认这份全片', async t => {
  const h = await setup(t);
  const up = await h.make(denoise(names[0]));
  const root = await h.make(concat, { waitFor: [up.id] });
  await h.report(done(await h.take(), '旧片.mp4'));
  await h.report(done(await h.take(), '', { id: 'concat', joined: 0, issues: [{ job: up.id, file: '旧片.mp4', reason: '读不出时长' }] }));
  const relay = await h.take();
  await h.report(done(relay, '补好.mp4'));
  const full = await h.take();
  await h.report(done(full, '拼接.mp4', { id: 'concat' }));
  await h.reboot(rows => {
    const first = rows.find(j => j.id === root.id), last = rows.find(j => j.id === full.id);
    delete first.shots;
    delete first.shotsChecked;
    first.concat = { rejoin: full.id, relays: [{ num: 1, id: relay.id }], message: first.answer };
    delete last.shotPlan;
    delete last.concat;
    last.pendingConcat = true;
    return rows.filter(j => j.id !== relay.id);
  });
  for (let i = 0; i < 2; i++) {
    if (i) await h.reboot(rows => rows.filter(j => j.id !== up.id));
    const d = await h.detail(root.id);
    assert.equal(d.concat.full, full.id);
    assert.equal(d.shots[0].source, relay.id);
    assert.equal(d.shots[0].reason, undefined);
    assert.equal((await h.detail(full.id)).concat.full, true);
    assert.equal((await h.needs()).some(n => n.kind === 'concat-shots'), false);
    assert.deepEqual(await h.poll(), []);
  }
});

for (const ext of ['mp4', 'mov', 'mkv']) test('原拼接单直接交回的 ' + ext + ' 全片被恢复，立刻说明可以重做，重启后不报缺片', async t => {
  const h = await setup(t, false);
  const files = names.slice(0, 3).map(name => name.replace(/mp4$/, ext));
  const root = await h.make({ ...concat, files, useInputs: false });
  await h.report(done(await h.take(), '拼接.' + ext, { id: 'concat' }));
  await h.restore(root.id);
  for (let i = 0; i < 2; i++) {
    if (i) await h.reboot();
    assert.match((await h.detail(root.id)).concat?.message || '', /全片已恢复原样，点重做可以再拼/);
    assert.equal((await h.needs()).some(n => n.id === root.id), false);
    assert.deepEqual(await h.poll(), []);
  }
  const retry = ok(await h.action(root.id, 'retry'));
  const s = await h.take();
  assert.equal(s.id, retry.id);
  assert.deepEqual(s.recipe.files, files);
});

test('全片交回后恢复镜头不影响成品，恢复全片当场更新结论，重启后相同并能手动再拼', async t => {
  const h = await setup(t);
  const up = await h.make(denoise(names[0]));
  const root = await h.make(concat, { waitFor: [up.id] });
  await h.report(done(await h.take(), '成品.mp4'));
  await h.report(done(await h.take(), '拼接.mp4', { id: 'concat' }));
  const full = ok(await h.action(root.id, 'retry'));
  await h.report(done(await h.take(), '拼接.mp4', { id: 'concat' }));
  await h.restore(up.id);
  for (let i = 0; i < 2; i++) {
    if (i) await h.reboot();
    const d = await h.detail(root.id);
    assert.equal(d.concat.full, full.id);
    assert.equal(d.shots[0].reason, undefined);
    assert.equal((await h.needs()).some(n => n.id === root.id), false);
  }
  await h.restore(full.id);
  for (let i = 0; i < 2; i++) {
    if (i) await h.reboot();
    const d = await h.detail(root.id);
    assert.ok(!d.concat.full);
    assert.match(d.concat.message, /全片已恢复原样，点重做可以再拼/);
    assert.match((await h.detail(full.id)).concat.message, /全片已恢复原样，点重做可以再拼/);
    assert.equal(d.shots[0].reason, undefined);
    assert.equal((await h.needs()).some(n => n.id === root.id), false);
    assert.deepEqual(await h.poll(), []);
  }
  const retry = ok(await h.action(root.id, 'retry'));
  const s = await h.take();
  assert.equal(s.id, retry.id);
  assert.deepEqual(s.recipe.missing.map(m => m.job), [up.id]);
  await h.report(done(s, '', { id: 'concat', joined: 0, issues: [{ job: up.id, file: '', reason: '没找到成品' }] }));
  assert.ok((await h.needs()).some(n => n.id === root.id && n.kind === 'concat-shots'));
});

test('一段都没能拼好时手机可以选不补了，重启保持，可撤回，未授权和过期的选择会被拒绝', async t => {
  const h = await setup(t, false), files = names.slice(0, 2);
  const { id } = await h.make({ ...concat, files, useInputs: false });
  const issues = files.map(file => ({ job: '', file, reason: '读不出时长' }));
  await h.report(done(await h.take(), '', { id: 'concat', joined: 0, issues }));
  const choose = args => h.action(id, 'shot-accept', args, 'phone');
  const needs = async () => (await h.needs('phone')).filter(n => n.id === id).map(n => n.kind);
  assert.deepEqual(await needs(), ['concat-shots']);
  assert.equal((await choose({ partial: id }))[0], 400);
  await h.hello(false, false);
  assert.equal((await choose({ dismiss: true }))[0], 403);
  await h.hello(false);
  ok(await choose({ dismiss: true }));
  assert.deepEqual(await needs(), []);
  await h.reboot();
  const { concat: c } = await h.detail(id);
  assert.equal(c.dismissed, true);
  assert.ok(!c.accepted);
  assert.doesNotMatch(c.message, /定为成品/);
  assert.deepEqual(await needs(), []);
  assert.equal((await h.action(id, 'shot-retry', { num: 1 }, 'phone'))[0], 400);
  ok(await choose({ undo: true }));
  assert.deepEqual(await needs(), ['concat-shots']);
  ok(await h.action(id, 'retry'));
  await h.report(done(await h.take(), '拼接-部分.mp4', { id: 'concat', joined: 1, issues: [issues[0]] }));
  assert.equal((await choose({ dismiss: true }))[0], 400, '出现部分片后不能沿用旧按钮');
  assert.deepEqual(await needs(), ['concat-shots']);
});

async function damaged(t) {
  const h = await setup(t);
  const ids = [];
  for (const [i, name] of names.entries()) {
    clip(path.join(h.root, name), i + 1);
    ids.push((await h.make(denoise(name))).id);
  }
  const { id } = await h.make(concat, { waitFor: ids, title: '四段全片' });
  const batch = await h.poll();
  assert.deepEqual(batch.map(s => s.id), ids);
  for (const s of batch) {
    const result = await h.run(s);
    assert.equal(result.status, 'ok', result.error);
    if (s.id === ids[1]) fs.writeFileSync(output(h.root, s.id, result.outputs[0].path), '故意损坏第二个镜头');
  }
  const part = await h.run(await h.take());
  assert.equal(part.status, 'ok', part.error);
  assert.equal(part.recipe.issues[0].job, ids[1]);
  const partial = output(h.root, id, '拼接-部分.mp4');
  assert.deepEqual(order(partial), [1, 3, 4]);
  const partialBytes = fs.readFileSync(partial);
  const relay = await h.take();
  assert.equal(relay.relayFor, id);
  await h.fail(relay, 'codex_quota', '达到使用上限');
  const j = await h.detail(id);
  assert.deepEqual(j.shots.map(s => s.original), ids);
  assert.match(j.answer, /镜头 2.*第2段-降噪.mp4.*读不出文件.*额度用完/);
  assert.equal(j.shots[1].action, 'quota');
  assert.equal(j.shots[1].last, relay.id);
  for (const source of ['console', 'phone']) {
    const row = (await h.needs(source)).find(n => n.id === id);
    assert.equal(row?.kind, 'concat-shots');
    assert.match(row.why, /镜头 2/);
  }
  assert.deepEqual(await h.poll(), []);
  return { ...h, ids, id, relay, partialBytes };
}
async function finish(h, spec) {
  assert.equal((await h.detail(spec.id)).reconcatOf, h.id);
  assert.ok((await h.needs()).some(n => n.id === h.id), '补齐后到全片交回之间仍提醒');
  const r = await h.run(spec);
  assert.equal(r.status, 'ok', r.error);
  assert.deepEqual(order(output(h.root, spec.id, '拼接.mp4')), [1, 2, 3, 4]);
  // 部分片已逐帧核对。每次重拼后再逐字节确认原片仍在且没有被覆盖。
  assert.deepEqual(fs.readFileSync(output(h.root, h.id, '拼接-部分.mp4')), h.partialBytes);
  assert.equal((await h.detail(h.id)).concat.full, spec.id);
  assert.equal((await h.needs()).some(n => n.id === h.id), false);
  assert.equal(h.jobs().filter(j => j.relayFor === h.id).length, 1);
  assert.deepEqual(await h.poll(), []);
}

test('真视频：手机选定部分片、重启撤回、连续重做，AI 只接力一次，原单和接力单的后代都能回原位', async t => {
  if (!real) return noTools();
  const h = await damaged(t);
  const { id, ids, relay } = h;
  await h.hello(true, false);
  assert.ok((await h.detail(id, 'phone')).concat.phoneBlock);
  for (const action of ['shot-retry', 'shot-accept'])
    assert.equal((await h.action(id, action, { num: 2 }, 'phone'))[0], 403);
  await h.hello();
  assert.equal((await h.detail(id, 'phone')).concat.phoneBlock, undefined);
  assert.equal((await h.action(id, 'shot-retry', { num: 3 }, 'phone'))[0], 400);
  ok(await h.action(id, 'shot-accept', { partial: id }, 'phone'));
  assert.equal((await h.needs('phone')).some(n => [id, relay.id].includes(n.id)), false);
  await h.reboot();
  assert.equal((await h.detail(id)).concat.accepted, id);
  assert.equal((await h.needs()).some(n => n.id === id), false);
  ok(await h.action(id, 'shot-accept', { undo: true }, 'phone'));
  assert.ok((await h.needs()).some(n => n.id === id));
  const first = ok(await h.action(id, 'shot-retry', { num: 2 }, 'phone'));
  assert.equal((await h.action(id, 'shot-retry', { num: 2 }))[0], 400, '正在做的镜头不能重复派');
  const retry = await h.take();
  assert.equal(retry.id, first.id);
  await h.fail(retry, 'infra', '连续 15 分钟没有输出，按卡住超时结束');
  assert.match((await h.detail(id)).answer, /连续 15 分钟没有输出/);
  assert.deepEqual(await h.poll(), []);
  const second = ok(await h.action(id, 'shot-retry', { num: 2 }));
  const good = await h.run(await h.take());
  assert.equal(good.status, 'ok', good.error);
  const orderIds = [ids[0], second.id, ids[2], ids[3]];
  const spec = await h.take();
  assert.deepEqual(spec.inputs.map(i => i.job), orderIds);
  await finish(h, spec);

  // 在原镜头单上直接点「重做」，随后再重做它的后代。两次都要自动更新原拼接单。
  let parent = ids[1];
  for (let i = 0; i < 2; i++) {
    const redo = ok(await h.action(parent, 'retry'));
    const result = await h.run(await h.take());
    assert.equal(result.id, redo.id);
    assert.equal(result.status, 'ok', result.error);
    orderIds[1] = parent = redo.id;
    const again = await h.take();
    assert.deepEqual(again.inputs.map(i => i.job), orderIds);
    await finish(h, again);
  }
  // 原始 waitFor 仍是旧清单。手动重拼也必须认表里最新做成的那张。
  await h.reboot();
  assert.deepEqual((await h.detail(id)).waitFor, ids);
  const manual = ok(await h.action(id, 'retry'));
  assert.deepEqual(manual.waitFor, orderIds);
  await finish(h, await h.take());

  // 同一批文件手动复检时，重拼前、重拼刚建好这两个时点停电，都应恰好重拼一次。
  const before = h.jobs().filter(j => j.reconcatOf === id).length;
  const interrupt = rows => {
    rows.find(j => j.id === id).pendingConcat = { after: manual.id };
    return rows;
  };
  await h.reboot(interrupt);
  assert.equal(h.jobs().filter(j => j.reconcatOf === id).length, before + 1);
  await h.reboot(interrupt);
  assert.equal(h.jobs().filter(j => j.reconcatOf === id).length, before + 1);
  await finish(h, await h.take());
});

test('真视频：电脑换片先检测再复制，原片不动，重启仅补派一次未建的重拼', async t => {
  if (!real) return noTools();
  const h = await damaged(t);
  const { id, root, ids } = h;
  const picked = path.join(h.HOME, '自己的视频.mp4');
  clip(picked, 2);
  const bytes = fs.readFileSync(picked);
  const name = '补片-' + 'a'.repeat(32) + '.mp4';
  const b = { action: 'shot-file', id, file: name, num: 2, project: 'movie' };
  for (const who of ['phone', 'console', 'client', 'mcp']) assert.equal((await h.post('/flow/action', b, who))[0], 403);
  assert.equal((await h.post('/flow/window-action', { ...h.sign(b), num: 1 }, 'client'))[0], 403);
  assert.equal((await h.post('/flow/window-action', h.sign({ ...b, file: '../原片.mp4' }), 'client'))[0], 400);
  const dir = hybrid.outDir(root, id);
  const before = fs.readdirSync(dir);
  const [status, bad] = await h.upload(id, Buffer.from('不是视频'));
  assert.equal(status, 400);
  assert.match(bad.error, /读不出这个视频/);
  assert.deepEqual(fs.readdirSync(dir), before);
  assert.equal((await h.detail(id)).shots[1].file, undefined);
  assert.equal((await h.upload(id, bytes, 1))[0], 409);
  assert.equal((await h.upload(id, bytes, 2, '../mp4'))[0], 400);
  ok(await h.upload(id, bytes));
  const d = await h.detail(id);
  const file = d.shots[1].file;
  assert.ok(proto.shotFile(file));
  assert.deepEqual(fs.readFileSync(picked), bytes);
  assert.deepEqual(fs.readFileSync(path.join(dir, file)), bytes);
  fs.writeFileSync(picked, '用户后来换掉了自己的原片');
  assert.deepEqual(fs.readFileSync(path.join(dir, file)), bytes);
  await h.reboot(rows => {
    const j = rows.find(j => j.id === id);
    delete j.concat.rejoin;
    return rows.filter(j => j.reconcatOf !== id); // 模拟选片已落盘、创建重拼单之前中断
  });
  const spec = await h.take();
  assert.deepEqual(spec.inputs.map(i => i.job), [ids[0], ids[2], ids[3]]);
  assert.deepEqual(spec.recipe.copies, [{ at: 1, file, job: id }]);
  assert.deepEqual(proto.startFields(spec).recipe.copies, spec.recipe.copies);
  assert.equal(h.jobs().filter(j => j.reconcatOf === id).length, 1);
  await finish(h, spec);
  await h.reboot();
  assert.equal((await h.detail(id)).shots[1].file, file);
  assert.equal((await h.detail(id)).concat.full, spec.id);
  assert.deepEqual(await h.poll(), []);
  // 用户换过后，旧来源的后代稍晚做好，也不能把用户选的文件顶掉。
  ok(await h.action(ids[1], 'retry'));
  const late = await h.run(await h.take());
  assert.equal(late.status, 'ok', late.error);
  assert.equal((await h.detail(id)).shots[1].file, file);
  assert.equal((await h.detail(id)).concat.full, spec.id);
  assert.deepEqual(await h.poll(), []);
  // 原拼接单的记录被清走，重拼单的片单里仍有第 2 位用户换的文件。
  ok(await h.action(id, 'delete'));
  const again = ok(await h.action(spec.id, 'retry'));
  assert.equal(again.reconcatOf, undefined);
  const repeat = await h.take(), protect = t.mock.method(hybrid, 'protect');
  const rerun = await h.run(repeat);
  assert.equal(rerun.status, 'ok', rerun.error);
  assert.equal(repeat.recipe.files[1], '输出/' + id + '/' + file);
  const locked = protect.mock.calls.flatMap(call => call.arguments[0].big);
  for (const input of repeat.recipe.files) assert.ok(locked.includes(input), input + ' 应当只读');
  assert.deepEqual(fs.readFileSync(path.join(dir, file)), bytes);
  assert.deepEqual(order(output(root, again.id, '拼接.mp4')), [1, 2, 3, 4]);
});

test('真视频：子目录里手选的镜头换过一段，清走原单再重做仍从项目输出目录取补片', async t => {
  if (!real) return noTools();
  const h = await setup(t, false), subdir = '片段', dir = path.join(h.root, subdir);
  fs.mkdirSync(dir);
  clip(path.join(dir, names[0]), 1);
  fs.writeFileSync(path.join(dir, names[1]), '坏片');
  clip(path.join(dir, names[2]), 3);
  const root = await h.make({ ...concat, files: names.slice(0, 3), useInputs: false }, { subdir });
  const first = await h.run(await h.take());
  assert.equal(first.recipe.issues[0].file, names[1]);
  const picked = path.join(h.HOME, '补第二段.mp4');
  clip(picked, 2);
  ok(await h.upload(root.id, fs.readFileSync(picked)));
  const full = await h.take();
  assert.equal((await h.run(full)).status, 'ok');
  assert.deepEqual(order(output(h.root, full.id, '拼接.mp4')), [1, 2, 3]);
  ok(await h.action(root.id, 'delete'));
  const again = ok(await h.action(full.id, 'retry'));
  const spec = await h.take();
  assert.equal(spec.id, again.id);
  assert.equal(spec.subdir, subdir);
  const result = await h.run(spec);
  assert.equal(result.status, 'ok', result.error);
  assert.equal(result.recipe.issues, undefined);
  assert.deepEqual(order(output(h.root, again.id, '拼接.mp4')), [1, 2, 3]);
});

test('真视频：没登录也能从派单接口跑完四个固定模板，自由输入和直接要求 AI 处理仍被拦', async t => {
  if (!real) return noTools();
  const h = await setup(t, false);
  clip(path.join(h.root, names[0]), 1); clip(path.join(h.root, names[1]), 2);
  fs.writeFileSync(path.join(h.root, '字幕.srt'), '1\n00:00:00,000 --> 00:00:00,500\nHello\n');
  const recipes = [denoise(names[0]), { ...concat, files: names.slice(0, 2) },
    { id: 'resize', files: [names[0]], opts: { size: '1:1' } }, { id: 'subtitle', files: [names[0]], subtitle: '字幕.srt', opts: {} }];
  for (const recipe of recipes) {
    const extra = recipe.id === 'denoise' ? { deferredExtra: '把最后一帧调亮' } : {};
    const j = await h.make(recipe, extra);
    const s = await h.take();
    assert.equal(s.id, j.id);
    assert.equal(s.recipe.templateOnly, true);
    assert.equal(s.accountSlot, undefined);
    assert.equal(s.recipe.extra, undefined);
    const r = await h.run(s);
    assert.equal(r.status, 'ok', r.error);
    assert.equal(r.recipe.handoff, undefined);
    const film = output(h.root, j.id, r.outputs[0].path);
    assert.ok((await media.probe('ffprobe', film)).info.video);
    assert.equal((await h.detail(j.id)).deferredExtra, extra.deferredExtra);
  }
  for (const prompt of ['帮我改一段文字', '把这几个拼起来']) for (const executor of ['', 'codex'])
    assert.equal((await h.request(undefined, { prompt, executor }))[0], 400);
  assert.equal((await h.request({ ...recipes[0], extra: '处理片尾' }, { executor: 'codex' }))[0], 400);
  assert.deepEqual(await h.poll(), []);
  const first = h.jobs()[0];
  await h.hello(true);
  ok(await h.action(first.id, 'retry'));
  const redo = await h.take();
  assert.equal(redo.recipe.extra, first.deferredExtra);
  const asked = await h.run(redo, async ({ prompt }) => { assert.match(prompt, /把最后一帧调亮/); return {}; });
  assert.equal(asked.recipe.handoff, true);
  assert.equal(asked.status, 'ok', asked.error);
});

test('没登录时固定做法失败写清原因和下一步，登录后点重做把同一原片交给 AI', async t => {
  if (!real) return noTools();
  const h = await setup(t, false);
  fs.writeFileSync(path.join(h.root, names[0]), '损坏');
  const j = await h.make(denoise(names[0]));
  const r = await h.run(await h.take());
  assert.equal(r.status, 'failed');
  const d = await h.detail(j.id);
  assert.match(d.error, /固定做法没做成.*读不出.*第1段.mp4.*登录一个 AI 账号.*重做.*AI 接着做/);
  assert.equal(d.recipeRun.needsLogin, true);
  await h.hello(true);
  ok(await h.action(j.id, 'retry'));
  const redo = await h.take();
  assert.equal(redo.recipe.templateOnly, undefined);
  let calls = 0;
  const again = await h.run(redo, async ({ prompt }) => {
    assert.match(prompt, /第1段.mp4/);
    calls++;
    return {};
  });
  assert.equal(again.status, 'ok', again.error);
  assert.equal(again.recipe.handoff, true);
  assert.equal(calls, 1);
});

test('真视频：无账号手选片，先换第 3 位再换第 2 位，重启和文件名都不能改变用户排好的顺序', async t => {
  if (!real) return noTools();
  const h = await setup(t, false);
  const files = ['片段9.mp4', '片段7.mp4', '片段4.mp4', '片段1.mp4'];
  for (const [i, name] of files.entries()) {
    if (i === 0 || i === 3) clip(path.join(h.root, name), i + 1);
    else fs.writeFileSync(path.join(h.root, name), '坏片' + (i + 1));
  }
  const { id } = await h.make({ ...concat, files, useInputs: false });
  const part = await h.run(await h.take());
  assert.equal(part.status, 'ok', part.error);
  assert.deepEqual(order(output(h.root, id, '拼接-部分.mp4')), [1, 4]);
  assert.deepEqual((await h.detail(id)).shots.map(s => s.path), files);
  // 部分片换成了重拼单那一版。模拟此版回执附有原片变动的风险，不能仅凭原单可操作就在手机上放行。
  const second = ok(await h.action(id, 'retry'));
  const another = await h.run(await h.take());
  assert.equal(another.id, second.id);
  assert.equal(another.status, 'ok', another.error);
  assert.equal((await h.detail(id, 'phone')).concat.partial, second.id);
  assert.equal((await h.detail(id, 'phone')).concat.partialBlock, undefined);
  await h.reboot(rows => {
    rows.find(j => j.id === second.id).mediaChanged = [files[0]];
    return rows;
  });
  assert.match((await h.detail(id, 'phone')).concat.partialBlock, /电脑/);
  assert.equal((await h.action(id, 'shot-accept', { partial: second.id }, 'phone'))[0], 403);
  assert.equal((await h.action(id, 'shot-accept', { partial: id }))[0], 400, '电脑上的旧按钮不能选错版本');
  const copies = [];
  for (const num of [3, 2]) {
    const source = path.join(h.HOME, '自己的片段' + num + '.mp4');
    clip(source, num);
    ok(await h.upload(id, fs.readFileSync(source), num));
    const row = (await h.detail(id)).shots[num - 1];
    copies.unshift({ job: id, file: row.file, at: num - 1 });
    assert.equal(fs.readFileSync(path.join(h.root, files[num - 1]), 'utf8'), '坏片' + num);
    if (num === 3) {
      await h.reboot();
      assert.deepEqual(await h.poll(), [], '第 2 位还没补，不能再出一份部分片');
      assert.equal((await h.detail(id)).shots[2].file, row.file);
      assert.ok((await h.needs()).some(n => n.kind === 'concat-shots' && n.id === id));
    }
  }
  const full = await h.take();
  assert.equal(full.recipe.templateOnly, true);
  assert.deepEqual(full.recipe.files, [files[0], files[3]]);
  assert.deepEqual(full.recipe.copies, copies);
  assert.equal(full.inputs, undefined);
  const result = await h.run(full);
  assert.equal(result.status, 'ok', result.error);
  assert.deepEqual(order(output(h.root, full.id, '拼接.mp4')), [1, 2, 3, 4]);
  assert.equal((await h.detail(id)).concat.full, full.id);
  assert.equal((await h.needs()).some(n => n.id === id), false);
  assert.equal(h.jobs().some(j => j.relayFor), false);
  assert.deepEqual(await h.poll(), []);
});

test('真视频：两段手选原片同时损坏，重做其中一段立刻复检，收到结果后才更新这一位', async t => {
  if (!real) return noTools();
  const h = await setup(t, false);
  clip(path.join(h.root, names[0]), 1);
  clip(path.join(h.root, names[3]), 4);
  for (const i of [1, 2]) fs.writeFileSync(path.join(h.root, names[i]), '损坏');
  const { id } = await h.make({ ...concat, files: names, useInputs: false });
  const check = async () => (await h.detail(id)).shots.flatMap((s, i) => s.reason ? [i + 1] : []);
  await h.run(await h.take());
  assert.deepEqual(await check(), [2, 3]);
  for (const repaired of [false, true]) {
    if (repaired) {
      const fixed = path.join(h.HOME, '修好.mp4');
      clip(fixed, 2);
      fs.copyFileSync(fixed, path.join(h.root, names[1]));
    }
    ok(await h.action(id, 'shot-retry', { num: 2 }, 'phone'));
    assert.deepEqual(await check(), [2, 3], '复检前保留原来的错误');
    const again = await h.take();
    assert.deepEqual(again.recipe.files, names);
    assert.equal((await h.action(id, 'shot-retry', { num: 2 }))[0], 400, '复检中不能再派一张');
    const r = await h.run(again);
    assert.equal(r.status, 'ok', r.error);
    assert.deepEqual(order(output(h.root, again.id, '拼接-部分.mp4')), repaired ? [1, 2, 4] : [1, 4]);
    assert.deepEqual(await check(), repaired ? [3] : [2, 3]);
    await h.reboot();
    assert.deepEqual(await check(), repaired ? [3] : [2, 3]);
    assert.deepEqual(await h.poll(), []);
  }
});

test('真视频：重做最新一版只更新原位置，新加的片段不插队，手选副本始终优先，坏新版也能按位重做', async t => {
  if (!real) return noTools();
  const h = await setup(t, false);
  const version = (dir, n, value) => {
    const rel = '输出/' + dir + '/第' + n + '段-调整.mp4', file = path.join(h.root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (value) clip(file, value);
    else fs.writeFileSync(file, '坏片');
    return rel;
  };
  clip(path.join(h.root, names[0]), 4);
  fs.writeFileSync(path.join(h.root, names[1]), '损坏');
  clip(path.join(h.root, names[2]), 3);
  clip(path.join(h.root, names[3]), 1);
  const old = version('旧单', 1, 3);
  fs.utimesSync(path.join(h.root, old), 1000, 1000);
  const { id } = await h.make({ ...concat, latest: true });
  const first = await h.run(await h.take());
  assert.equal(first.status, 'ok', first.error);
  assert.deepEqual(first.recipe.takes, [old, ...names.slice(1)]);
  assert.deepEqual(first.recipe.takeNames, names);
  const picked = path.join(h.HOME, '补第二段.mp4');
  clip(picked, 2);
  ok(await h.upload(id, fs.readFileSync(picked)));
  const auto = await h.take();
  assert.equal(auto.recipe.refreshTakes, undefined, '自动重拼按表使用当时选好的文件');
  assert.deepEqual(auto.recipe.files, [old, names[2], names[3]]);
  assert.equal((await h.run(auto)).status, 'ok');
  assert.deepEqual(order(output(h.root, auto.id, '拼接.mp4')), [3, 2, 3, 1]);
  const file = (await h.detail(id)).shots[1].file;
  const one = version('新单', 1, 1), four = version('新单', 4, 4);
  version('新单', 2, 4);
  clip(path.join(h.root, '第0段.mp4'), 4);
  await h.reboot();
  ok(await h.action(id, 'retry'));
  const manual = await h.take();
  assert.equal(manual.recipe.refreshTakes, true);
  assert.deepEqual(manual.recipe.files, [names[0], names[2], names[3]]);
  assert.deepEqual(manual.recipe.copies, [{ job: id, at: 1, file }]);
  const r = await h.run(manual);
  assert.equal(r.status, 'ok', r.error);
  assert.deepEqual(r.recipe.takes, [one, names[2], four]);
  assert.deepEqual(order(output(h.root, manual.id, '拼接.mp4')), [1, 2, 3, 4]);
  await h.reboot();
  const d = await h.detail(id);
  assert.deepEqual(d.shots.map(s => s.file || s.path), [one, file, names[2], four]);
  assert.equal(d.concat.full, manual.id);
  assert.deepEqual(await h.poll(), []);
  const bad = version('损坏', 3, 0);
  fs.utimesSync(path.join(h.root, bad), 1000, 1000);
  ok(await h.action(manual.id, 'retry'));
  const broken = await h.run(await h.take());
  assert.equal(broken.recipe.issues[0].file, bad);
  const after = await h.detail(id);
  assert.equal(after.shots[2].path, bad);
  assert.match(after.shots[2].reason, /读不出文件/);
  assert.equal(after.shots[1].file, file);
  assert.deepEqual(await h.poll(), []);
  const fixed = version('修好了', 3, 3);
  ok(await h.action(id, 'shot-retry', { num: 3 }));
  const last = await h.run(await h.take());
  assert.equal(last.status, 'ok', last.error);
  assert.deepEqual(order(output(h.root, last.id, '拼接.mp4')), [1, 2, 3, 4]);
  assert.equal((await h.detail(id)).shots[2].path, fixed);
  assert.equal((await h.needs()).some(n => n.id === id), false);
  assert.deepEqual(await h.poll(), []);
});

test('手机在拼接单上点重做：新的重拼单一律先给你看；原片有变动的单手机上不能重拼也不能定版', async t => {
  const h = await setup(t, false), files = names.slice(0, 2);
  const { id } = await h.make({ ...concat, files, useInputs: false }, { needs_approval: false });
  const issues = files.map(file => ({ job: '', file, reason: '读不出时长' }));
  const row = x => h.jobs().find(j => j.id === x);
  await h.report(done(await h.take(), '', { id: 'concat', joined: 0, issues }));
  assert.ok(!row(id).needsApproval, '电脑上派的这张单本来不用先看');
  const redo = ok(await h.action(id, 'retry', {}, 'phone'));
  assert.equal(row(redo.id).reconcatOf, id);
  assert.equal(row(redo.id).needsApproval, true, '手机发起的重拼和普通重做一个口径，新单必须先给你看');
  await h.report(done(await h.take(), '', { id: 'concat', joined: 0, issues }));
  const pc = ok(await h.action(id, 'retry'));
  assert.ok(!row(pc.id).needsApproval, '电脑上重做沿用原单设置');
  await h.report(done(await h.take(), '', { id: 'concat', joined: 0, issues }));
  await h.reboot(rows => {
    rows.find(j => j.id === id).mediaChanged = [files[0]];
    return rows;
  });
  const before = h.jobs().length;
  for (const [name, args] of [['retry', {}], ['shot-accept', { dismiss: true }], ['shot-retry', { num: 1 }]]) {
    const [status, body] = await h.action(id, name, args, 'phone');
    assert.equal(status, 403, name);
    assert.equal(body.code, 'pc_only', name);
  }
  assert.equal(h.jobs().length, before, '被拒时不留下新单');
  assert.match((await h.detail(id, 'phone')).concat.phoneBlock, /电脑/);
  ok(await h.action(id, 'retry'));
});
