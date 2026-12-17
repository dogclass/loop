'use strict';
// N2 ① 模板单在节点上：做成了不叫 AI；做不成交给 AI 接着做；选错文件说人话；跑的时候原片只读
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const fs = require('fs');
const path = require('path');
const { fixture, write } = require('./helpers/home-node.js');
const { runJob } = require('../../local/node-work.js');
const proto = require('../../remote/node-proto.js');
const { throttle, step } = require('../../local/node-recipe.js');

const fakeTools = (run) => ({ ensure: async (onProgress) => { onProgress({ state: 'checking', text: '第一次处理视频，正在准备视频工具' }); return { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' }; }, run });

function setup(t) {
  const a = fixture(t);
  write(a.root, '素材/第1段.mp4', 'video-bytes');
  a.git('add', '-A'); a.git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', '素材');
  const spec = { ...a.spec, id: 'rcp1', verify: '', retries: 0, recipe: { id: 'denoise', files: ['素材/第1段.mp4'], opts: { picture: 'no' } } };
  proto.checkSpec(spec);
  return { a, spec };
}

test('模板单做成了：不叫 AI，输出在 输出/<单号>/，事件里有百分比', async t => {
  const { a, spec } = setup(t);
  const events = [];
  let aiCalled = false;
  const result = await runJob({ ...a, spec, emit: e => events.push(e), execute: async () => { aiCalled = true; return {}; },
    recipeTools: fakeTools(async ({ files, outDir, onProgress }) => {
      assert.equal(path.basename(files[0]), '第1段.mp4');
      for (const percent of [0, 3, 50, 100]) onProgress({ percent, etaSec: 5 });
      fs.writeFileSync(path.join(outDir, '第1段-降噪.mp4'), 'out');
      return { ok: true, outputs: [path.join(outDir, '第1段-降噪.mp4')], notes: ['只降了声音'] };
    }) });
  assert.equal(result.status, 'ok', result.error);
  assert.equal(aiCalled, false);
  assert.deepEqual(result.recipe, { id: 'denoise', notes: ['只降了声音'] });
  assert.deepEqual(result.outputs.map(o => o.path), ['第1段-降噪.mp4']);
  assert.ok(fs.existsSync(path.join(a.root, '输出', 'rcp1', '第1段-降噪.mp4')));
  const pct = events.filter(e => e.kind === 'status' && e.status === 'running' && e.percent !== undefined).map(e => e.percent);
  assert.deepEqual(pct, [0, 50, 100], '3% 被节流掉，100 一定发');
  assert.ok(events.some(e => e.kind === 'log' && /不用 AI/.test(e.text)));
  proto.checkEvents({ v: 1, id: 'rcp1', attempt: 1, items: events.map(e => ({ at: 1, ...e })).filter(e => ['log', 'status'].includes(e.kind)) });
  assert.ok(!result.files?.length && !result.patch, '原文件夹里的小文件没改，没有补丁');
});

test('配方没做成：交给 AI，提示词里带配方命令和报错', async t => {
  const { a, spec } = setup(t);
  let prompt = '';
  const result = await runJob({ ...a, spec, execute: async (o) => { prompt = o.prompt; return {}; },
    recipeTools: fakeTools(async () => ({ ok: false, aiOk: true, error: 'ffmpeg 出错', handoff: { recipe: 'denoise', files: ['第1段.mp4'], commands: ['ffmpeg -i 第1段.mp4 x'], probe: [], stderr: 'Invalid data' } })) });
  assert.match(prompt, /固定配方没做成/);
  assert.match(prompt, /ffmpeg -i 第1段\.mp4 x/);
  assert.match(prompt, /Invalid data/);
  assert.match(prompt, /输出.*rcp1/);
  assert.deepEqual(result.recipe, { id: 'denoise', handoff: true });
});

test('选的文件不在了：直接失败、说人话，不交给 AI', async t => {
  const { a, spec } = setup(t);
  let aiCalled = false;
  const result = await runJob({ ...a, spec: { ...spec, recipe: { ...spec.recipe, files: ['素材/不存在.mp4'] } }, execute: async () => { aiCalled = true; return {}; },
    recipeTools: fakeTools(async () => assert.fail('不该跑')) });
  assert.equal(result.status, 'failed');
  assert.match(result.error, /找不到「素材\/不存在\.mp4」/);
  assert.equal(aiCalled, false);
});

test('拼接逐段检查：已移走、读坏、无时长和没有音视频的分别报回，仅剩一段给副本', async t => {
  const { a, spec } = setup(t);
  const names = ['移走', '损坏', '没时长', '空轨', '音频'];
  spec.recipe = { id: 'concat', files: [], opts: {}, useInputs: true, missing: [{ job: 'gone', title: '没有交片' }] };
  spec.inputs = names.map((name, i) => ({ job: 'shot' + i, files: [name + '.mp4'] }));
  names.slice(1).forEach((name, i) => write(a.root, '输出/shot' + (i + 1) + '/' + name + '.mp4', name));
  const seen = [];
  const result = await runJob({ ...a, spec, execute: assert.fail, recipeTools: {
    ...fakeTools(assert.fail),
    async probe(bin, file) {
      assert.equal(bin, 'ffprobe');
      const name = path.basename(file, '.mp4');
      seen.push(name);
      if (name === '损坏') throw Error('Invalid data');
      return { info: { duration: name === '没时长' ? 0 : 2, audio: name === '空轨' ? null : {} } };
    },
  } });
  assert.equal(result.status, 'ok', result.error);
  assert.deepEqual(seen, names.slice(1));
  assert.equal(result.recipe.joined, 1);
  assert.deepEqual(result.recipe.issues.map(i => [i.job, i.file]), [['gone', ''], ...spec.inputs.slice(0, 4).map(x => [x.job, x.files[0]])]);
  [/没有交出成品/, /找不到/, /读不出文件/, /时长/, /画面或声音/].forEach((re, i) => assert.match(result.recipe.issues[i].reason, re));
  assert.deepEqual(result.outputs.map(o => o.path), ['拼接-部分.mp4']);
  assert.equal(fs.readFileSync(path.join(a.root, '输出', spec.id, result.outputs[0].path), 'utf8'), '音频');
  proto.checkResult(result);
});

test('拼接没有可用片段也交回清单，不调用转码或 AI', async t => {
  const { a, spec } = setup(t);
  spec.recipe = { id: 'concat', files: [], opts: {}, useInputs: true, templateOnly: true, missing: [{ job: 'u', title: '镜头' }] };
  spec.budget = { hardMs: 1200000, warnMs: 600000 };
  const result = await runJob({ ...a, spec, execute: assert.fail, recipeTools: { ensure: assert.fail, run: assert.fail } });
  assert.equal(result.status, 'ok', result.error);
  assert.ok(result.runUsage);
  assert.equal(result.runSlot, undefined, '没用 AI 的纯模板不报账号');
  assert.deepEqual(result.outputs, []);
  assert.equal(result.recipe.joined, 0);
  assert.equal(result.recipe.issues[0].job, 'u');
  proto.checkResult(result);
  assert.ok(!fs.existsSync(path.join(a.root, '输出', spec.id)), '一个文件都没出：不留空的 输出/<单号>/（N2 ⑦ 走查）');
});

test('拼接的手选子目录和上游输出目录都不能通过链接跑出项目', async t => {
  const { a, spec } = setup(t);
  const source = path.join(a.temp, '其他项目');
  write(source, '原片.mp4', '不属于本单');
  fs.mkdirSync(path.join(a.root, '输出'));
  for (const dir of ['链接', '输出/u1']) fs.symlinkSync(source, path.join(a.root, dir), 'junction');
  spec.subdir = '链接';
  spec.recipe = { id: 'concat', files: ['原片.mp4'], useInputs: true, opts: {} };
  spec.inputs = [{ job: 'u1', files: ['原片.mp4'] }];
  const result = await step({ spec, hybrid: { root: a.root }, tools: { ensure: assert.fail, run: assert.fail } });
  assert.deepEqual(result.issues.map(i => [i.job, i.file]), [['', '原片.mp4'], ['u1', '原片.mp4']]);
  assert.deepEqual(result.outputs, []);
});

test('真素材拼接：坏文件跳过，另外两段只探测一次，部分片可以重新读出时长', async t => {
  const { a, spec } = setup(t);
  const media = require('../../local/media-run.js');
  const pair = { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' };
  const real = (await media.runProc(pair.ffprobe, ['-version'])).code === 0 && (await media.runProc(pair.ffmpeg, ['-version'])).code === 0;
  const clip = n => fs.readFileSync(path.join(__dirname, '../../local/assets/playground/clip' + n + '.mp4'));
  for (const [idx, data] of [clip(2), '坏文件', clip(1)].entries()) write(a.root, '输出/u' + idx + '/同名.mp4', data);
  spec.recipe = { id: 'concat', files: [], opts: {}, useInputs: true };
  spec.inputs = [0, 1, 2].map(n => ({ job: 'u' + n, files: ['同名.mp4'] }));
  const seen = [];
  const result = await step({ spec, hybrid: { root: a.root }, tools: {
    ensure: async () => pair,
    async probe(bin, file) {
      seen.push(path.basename(path.dirname(file)));
      if (real) return media.probe(bin, file);
      if (seen.at(-1) === 'u1') throw Error('坏文件');
      return { info: { duration: 2, video: {} } };
    },
    async run(o) {
      assert.deepEqual(o.files.map(f => path.basename(path.dirname(f))), ['u0', 'u2']);
      assert.equal(o.checked.length, 2);
      assert.equal(o.partial, true);
      if (real) return media.run(o);
      return { ok: true, outputs: [path.join(o.outDir, '拼接-部分.mp4')] };
    },
  } });
  assert.deepEqual(seen, ['u0', 'u1', 'u2']);
  assert.equal(result.ok, true, result.error);
  assert.equal(result.issues.length, 1);
  assert.equal(result.issues[0].job, 'u1');
  assert.equal(path.basename(result.outputs[0]), '拼接-部分.mp4');
  if (real) assert.ok(Math.abs((await media.probe(pair.ffprobe, result.outputs[0])).info.duration - 4) < 0.2);
});

test('拼接转码交给 AI 时按原顺序列出同名片段所在目录，坏片不在清单中，写清输出文件名', async t => {
  const { a, spec } = setup(t);
  spec.recipe = { id: 'concat', files: [], opts: {}, useInputs: true, extra: '片尾淡出' };
  spec.inputs = ['u3', 'u2', 'u1'].map(job => ({ job, files: ['同名.mp4'] }));
  for (const { job } of spec.inputs) write(a.root, '输出/' + job + '/同名.mp4', job);
  for (const partial of [true, false]) {
    const result = await step({ spec, hybrid: { root: a.root }, tools: {
      ensure: async () => ({}),
      async probe(_, file) {
        if (partial && path.basename(path.dirname(file)) === 'u2') throw Error('坏片');
        return { info: { duration: 1, video: {} } };
      },
      async run({ recipe, files, planOnly }) {
        assert.equal(planOnly, !partial);
        return { ok: false, aiOk: true, planned: planOnly, error: '转码失败', handoff: { recipe, files } };
      },
    } });
    const expected = (partial ? ['u3', 'u1'] : ['u3', 'u2', 'u1']).map(job => path.join(a.root, '输出', job, '同名.mp4'));
    assert.ok(result.prompt.includes(expected.join('、')), result.prompt);
    if (partial) {
      assert.doesNotMatch(result.prompt, /u2[/\\]同名/);
      assert.match(result.prompt, /拼接-部分\.mp4/);
    } else assert.match(result.prompt, /片尾淡出.*拼接\.mp4/s);
  }
});

test('接力单保留原配方、文件和额外要求，直接交给 AI，不再准备或执行失败的配方', async t => {
  const { a, spec } = setup(t);
  spec.relayFor = 'merge';
  spec.recipe = { ...spec.recipe, handoff: true, extra: '调亮一点' };
  let prompt;
  const result = await runJob({ ...a, spec, execute: async o => { prompt = o.prompt; return {}; },
    recipeTools: { ensure: assert.fail, run: assert.fail } });
  assert.equal(result.status, 'ok', result.error);
  assert.deepEqual(result.recipe, { id: 'denoise', handoff: true });
  assert.match(prompt, /降噪.*素材\/第1段.mp4.*调亮一点.*picture.*输出.*rcp1/s);
});

for (const key of ['relayFor', 'shotOf']) test('普通项目中的纯 AI ' + (key === 'shotOf' ? '手动重做' : '自动接力') + '也提供独立输出目录，并把成品交给重拼单', async t => {
  const { a, spec } = setup(t);
  assert.throws(() => proto.checkSpec({ ...spec, shotOf: 'merge' }), /shotOf/);
  delete spec.recipe;
  const shot = { ...spec, [key]: 'merge' };
  proto.checkSpec(shot);
  assert.throws(() => proto.checkSpec({ ...shot, [key]: '../merge' }), new RegExp(key));
  assert.throws(() => proto.checkSpec({ ...shot, shotOf: 'merge', relayFor: 'merge' }), /shotOf/);
  assert.notEqual(proto.specHash(spec), proto.specHash(shot));
  const result = await runJob({ ...a, spec: shot, execute: async ({ prompt }) => {
    const out = path.join(a.root, '输出', shot.id);
    assert.ok(prompt.includes(out));
    fs.writeFileSync(path.join(out, '补好.mp4'), 'ok');
  } });
  assert.equal(result.status, 'ok', result.error);
  assert.deepEqual(result.outputs, [{ path: '补好.mp4', size: 2 }]);
  proto.checkResult(result);
});

test('没有登录时真实节点只接已授权的纯模板，不能绕过项目范围或偷偷启动 AI', async t => {
  const { a, spec } = setup(t);
  const settings = require('../../local/node-config.js');
  const { agent } = require('../../local/node-agent.js');
  settings.save(a.dir, { ...a.config, projects: [{ ...a.project, trusted: true, executors: ['claude'] }] });
  const recipe = { id: 'concat', files: [], opts: {}, useInputs: true, templateOnly: true, missing: [{ job: 'gone', title: '镜头' }] };
  const specs = [
    { ...spec, executor: 'claude', recipe },
    { ...spec, id: 'noLogin', executor: 'claude', recipe: { ...spec.recipe, handoff: true } },
    { ...spec, id: 'notAllowed', recipe },
  ];
  const results = new Map(), launches = [];
  let hello;
  const worker = agent({ dir: a.dir, owner: a.temp, inspect: () => ({}), selfCheck: async () => [], disk: async () => undefined, power: false,
    post: async (route, body) => {
      if (route === 'hello') { hello = body; return { leaseMs: 90000 }; }
      if (route === 'result') results.set(body.id, body);
      if (route === 'poll') return { jobs: specs.splice(0, 1), cancel: [], apply: [] };
      return { ok: true };
    },
    runJob(args) {
      launches.push(args.spec.id);
      return runJob({ ...args, execute: assert.fail, recipeTools: { ensure: assert.fail, run: assert.fail } });
    },
  });
  t.after(() => worker.stop());
  for (let i = specs.length; i > 0; i--) {
    await worker.step();
    const end = Date.now() + 15000;
    while (worker.running().length && Date.now() < end) { await worker.flush(); await delay(10); }
    assert.deepEqual(worker.running(), []);
  }
  assert.deepEqual(hello.executors, []);
  assert.deepEqual(hello.projects[0].allowedExecutors, ['claude']);
  assert.deepEqual(launches, [spec.id]);
  assert.equal(results.get(spec.id).status, 'ok', results.get(spec.id).error);
  assert.equal(results.get(spec.id).recipe.issues[0].job, 'gone');
  assert.match(results.get('noLogin').error, /执行者未通过检测/);
  assert.match(results.get('notAllowed').error, /项目未允许这个执行者/);
});

for (const supported of [false, true]) test('节点向' + (supported ? '新版' : '旧版') + '控制台交片，按握手决定是否带镜头来源和登录标记', async t => {
  const { a, spec } = setup(t);
  const settings = require('../../local/node-config.js');
  const { agent } = require('../../local/node-agent.js');
  settings.save(a.dir, { ...a.config, projects: [{ ...a.project, trusted: true, executors: ['claude'] }] });
  const jobs = [{ ...spec, executor: 'claude', recipe: { id: 'concat', opts: {}, files: [], latest: true, templateOnly: true } },
    { ...spec, executor: 'claude', id: 'login', recipe: { ...spec.recipe, templateOnly: true } }];
  const results = [];
  let hello;
  const worker = agent({ dir: a.dir, owner: a.temp, inspect: () => ({}), selfCheck: async () => [], disk: async () => undefined, power: false,
    post: async (route, body) => {
      if (route === 'hello') { hello = body; return { leaseMs: 90000, ...(supported && { shotRepair: true }) }; }
      if (route === 'result') results.push(body);
      if (route === 'poll') return { jobs: jobs.splice(0, 1), cancel: [], apply: [] };
      return { ok: true };
    },
    runJob({ spec: s }) {
      const base = { v: 1, id: s.id, attempt: s.attempt, rounds: 0, answer: '', files: [], verifies: [] };
      return s.id === 'login'
        ? { ...base, status: 'failed', error: '固定做法没做成，请登录', recipe: { id: 'denoise', needsLogin: true } }
        : { ...base, status: 'ok', recipe: { id: 'concat', takes: ['输出/上次/片头-降噪.mp4'], takeNames: ['片头.mp4'], notes: ['已拼好'] } };
    },
  });
  t.after(() => worker.stop());
  for (let i = 0; i < 2; i++) {
    await worker.step();
    const end = Date.now() + 5000;
    while (worker.running().length && Date.now() < end) { await worker.flush(); await delay(10); }
    assert.deepEqual(worker.running(), []);
  }
  assert.equal(hello.shotRepair, true);
  assert.equal(results.length, 2);
  const [film, login] = results;
  assert.equal(film.status, 'ok', film.error);
  assert.equal(film.recipe.notes[0], '已拼好');
  assert.match(login.error, /固定做法没做成/);
  if (supported) {
    assert.deepEqual(film.recipe.takes, ['输出/上次/片头-降噪.mp4']);
    assert.deepEqual(film.recipe.takeNames, ['片头.mp4']);
    assert.equal(login.recipe.needsLogin, true);
    assert.doesNotMatch(login.error, /请先更新/);
  } else {
    assert.deepEqual(Object.keys(film.recipe).sort(), ['id', 'notes']);
    assert.deepEqual(login.recipe, { id: 'denoise' });
    assert.match(film.recipe.notes.join(''), /请先更新/);
    assert.match(login.error, /请先更新/);
  }
});

test('纯模板没有账号时，转码错误不能回退到 AI；没装探测工具也不能当成坏片', async t => {
  const { a, spec } = setup(t);
  const stepWith = recipeTools => runJob({ ...a, spec, recipeTools, execute: assert.fail });
  spec.recipe.templateOnly = true;
  const failed = await stepWith(fakeTools(async () => ({ ok: false, error: '转码错误', aiOk: true, handoff: {} })));
  assert.equal(failed.status, 'failed');
  assert.match(failed.error, /固定做法没做成.*转码错误.*登录一个 AI 账号.*重做.*AI 接着做/);
  assert.equal(failed.recipe.needsLogin, true);
  spec.id = 'probeFail';
  spec.recipe = { id: 'concat', files: spec.recipe.files, opts: {}, useInputs: true };
  const missingTool = await stepWith({ ...fakeTools(assert.fail), probe: async () => { throw Object.assign(Error('工具缺失'), { aiOk: false }); } });
  assert.equal(missingTool.status, 'failed');
  assert.match(missingTool.error, /工具缺失/);
  assert.equal(missingTool.recipe?.issues, undefined);
});

test('模板跑的时候原片只读，跑完解开', async t => {
  const { a, spec } = setup(t);
  const orig = path.join(a.root, '素材', '第1段.mp4');
  let blocked = false;
  const result = await runJob({ ...a, spec, execute: async () => ({}),
    recipeTools: fakeTools(async ({ outDir }) => {
      try { fs.appendFileSync(orig, 'x'); } catch { blocked = true; }
      fs.writeFileSync(path.join(outDir, 'o.mp4'), 'o');
      return { ok: true, outputs: [path.join(outDir, 'o.mp4')], notes: [] };
    }) });
  assert.equal(result.status, 'ok', result.error);
  assert.equal(blocked, true, '原片应当写不进去');
  assert.equal(fs.readFileSync(orig, 'utf8'), 'video-bytes');
  fs.appendFileSync(orig, ''); // 跑完能写
});

test('throttle：变化不到 5 且不到 2 秒不发', () => {
  let now = 0; const got = [];
  const f = throttle((p) => got.push(p), { now: () => now });
  f(0); f(2); now = 2500; f(3); f(9); f(10); f(100);
  assert.deepEqual(got, [0, 3, 9, 100]);
});

test('视频工具下载源：只有装好的回环版（随包 update.json + 验签公钥）才有，开发目录 / 非回环为空', (t) => {
  const { releaseSource } = require('../../local/node-recipe.js');
  const os = require('os');
  const app = fs.mkdtempSync(path.join(os.tmpdir(), 'app-'));
  t.after(() => fs.rmSync(app, { recursive: true, force: true }));
  const none = { feed: '', pubkey: '' };
  assert.deepEqual(releaseSource({ VPSC_EDITION: 'loop' }, app), none, '开发目录没有随包文件');
  fs.mkdirSync(path.join(app, 'local'));
  fs.writeFileSync(path.join(app, 'update.json'), JSON.stringify({ feed: 'https://b.example/loop/latest.json' }));
  fs.writeFileSync(path.join(app, 'local', 'release-root.js'), `'use strict';\nmodule.exports = ${JSON.stringify('-----BEGIN PUBLIC KEY-----\nabc\n-----END PUBLIC KEY-----\n')};\n`);
  assert.deepEqual(releaseSource({ VPSC_EDITION: 'loop' }, app), { feed: 'https://b.example/loop/latest.json', pubkey: '-----BEGIN PUBLIC KEY-----\nabc\n-----END PUBLIC KEY-----\n' });
  assert.deepEqual(releaseSource({}, app), none, '不是回环版不下载');
});

test('只说「拼起来」、前面没有单可接：按每个镜头最新的一版拼，Code 页和模板的成品替换原片，别的成品不混进来（N2 ⑦ 走查）', async t => {
  const { a, spec } = setup(t);
  for (const n of ['镜头1', '镜头2', '镜头10', '镜头1-特写']) write(a.root, n + '.mp4', n);
  const old = Date.now() / 1000 - 3600;
  write(a.root, '输出/旧单/镜头1-竖屏.mp4', 'v1'); fs.utimesSync(path.join(a.root, '输出/旧单/镜头1-竖屏.mp4'), old, old);
  write(a.root, '输出/5306525a-1/镜头1_降噪.mp4', 'v2');
  write(a.root, '输出/特写单/镜头1-特写_降噪.mp4', 'v3');
  write(a.root, '输出/拼接单/拼接.mp4', 'x');
  spec.recipe = { id: 'concat', files: [], opts: {}, latest: true, templateOnly: true };
  proto.checkSpec(spec);
  const events = [];
  let got = [];
  const result = await runJob({ ...a, spec, emit: e => events.push(e), execute: assert.fail, recipeTools: {
    ...fakeTools(async ({ files, outDir }) => { got = files; fs.writeFileSync(path.join(outDir, '拼接.mp4'), 'all'); return { ok: true, outputs: [path.join(outDir, '拼接.mp4')] }; }),
    probe: async () => ({ info: { duration: 2, video: {} } }),
  } });
  assert.equal(result.status, 'ok', result.error);
  assert.deepEqual(got.map(f => path.relative(a.root, f).split(path.sep).join('/')),
    ['输出/特写单/镜头1-特写_降噪.mp4', '输出/5306525a-1/镜头1_降噪.mp4', '镜头2.mp4', '镜头10.mp4'], '顺序和模板面板同一套自然排序');
  assert.ok(events.some(e => e.kind === 'log' && /镜头1\.mp4 用 输出\/5306525a-1\/镜头1_降噪\.mp4.*其余用原片/.test(e.text)));
  assert.match(result.recipe.notes[0], /镜头1\.mp4 用 输出\/5306525a-1\/镜头1_降噪\.mp4.*其余用原片/, '结果卡片上也写明');
  proto.checkResult(result);
  // 最上层没有视频：说清楚，不交给 AI
  for (const n of ['镜头1', '镜头2', '镜头10', '镜头1-特写']) fs.rmSync(path.join(a.root, n + '.mp4'));
  const again = await runJob({ ...a, spec: { ...spec, id: 'rcp2' }, execute: assert.fail, recipeTools: { ensure: assert.fail, run: assert.fail } });
  assert.equal(again.status, 'failed');
  assert.match(again.error, /最上层没有视频/);
});

test('子文件夹最新一版的实际清单可以原样重拼，两个补片插回原位，路径和顺序进签名', async t => {
  const { a, spec } = setup(t);
  spec.subdir = '素材';
  for (const i of [2, 3, 4]) write(a.root, '素材/第' + i + '段.mp4', String(i));
  write(a.root, '输出/另一单/第1段-降噪.mp4', '1');
  spec.recipe = { id: 'concat', files: [], opts: {}, latest: true, templateOnly: true };
  const calls = [];
  const processFiles = () => step({ spec, project: a.project, dir: a.dir, hybrid: { root: a.root }, tools: {
    ...fakeTools(async ({ files }) => {
      calls.push(files.map(f => fs.readFileSync(f, 'utf8')).join(''));
      return { ok: true, outputs: [] };
    }),
    probe: async () => ({ info: { duration: 2, video: {} } }),
  } });
  const original = await processFiles();
  assert.deepEqual(original.takes, ['输出/另一单/第1段-降噪.mp4', '第2段.mp4', '第3段.mp4', '第4段.mp4']);
  assert.deepEqual(original.takeNames, ['第1段.mp4', '第2段.mp4', '第3段.mp4', '第4段.mp4']);
  const copies = ['a', 'b'].map((c, i) => ({ job: spec.id, at: i + 1, file: '补片-' + c.repeat(32) + '.mp4' }));
  for (const [i, { job, file }] of copies.entries()) write(a.root, '输出/' + job + '/' + file, i ? '乙' : '甲');
  write(a.root, '素材/第5段.mp4', '不能混进来');
  spec.id = 'again';
  spec.recipe = { id: 'concat', files: [original.takes[0], original.takes[3]], opts: {}, useInputs: true, rootOutputs: true, copies };
  proto.checkSpec(spec);
  const result = await processFiles();
  assert.equal(result.ok, true);
  assert.deepEqual(calls, ['1234', '1甲乙4']);
  const change = recipe => ({ ...spec, recipe: { ...spec.recipe, ...recipe } });
  const patch = update => change({ copies: [copies[0], { ...copies[1], ...update }] });
  assert.notEqual(proto.specHash(spec), proto.specHash(patch({ at: 3 })));
  for (const bad of [patch({ at: 1 }), patch({ at: 4 }), patch({ at: -1 }), patch({ at: 1.2 }), patch({ job: 'other' }),
    patch({ job: '..' }), patch({ file: '/etc/passwd' }), patch({ file: '../坏片.mp4' }), patch({ file: '任意文件.mp4' }),
    change({ id: 'resize' }), change({ files: ['子目录/新片.mp4'] }), change({ useInputs: false }),
    change({ refreshTakes: 'yes' }), change({ refreshTakes: true, handoff: true }), change({ refreshTakes: true, missing: [] })])
    assert.throws(() => proto.checkSpec(bad), /recipe/);
  const receipt = { v: 1, attempt: 1, id: spec.id, status: 'ok', answer: '', files: [], rounds: 0, verifies: [] };
  for (const file of ['../别的目录.mp4', '输出/不该读.txt', '秘密/其它.mp4', '输出/../其它.mp4', '.隐藏.mp4'])
    assert.throws(() => proto.checkResult({ ...receipt, recipe: { id: 'concat', takes: [file] } }), /recipe/);
  assert.throws(() => proto.checkResult({ ...receipt, recipe: { id: 'denoise', needsLogin: true } }), /recipe/);
  for (const takeNames of [['../原片.mp4'], ['输出/别的单/原片.mp4'], ['.隐藏.mp4'], ['1.mp4', '2.mp4']])
    assert.throws(() => proto.checkResult({ ...receipt, recipe: { id: 'concat', takes: ['1.mp4'], takeNames } }), /recipe/);
  assert.throws(() => proto.checkResult({ ...receipt, recipe: { id: 'concat', takeNames: ['原片.mp4'] } }), /recipe/);

  // 旧回执只有上次选到的成品路径，也可以找回原片、按每个位置选新版。
  const old = Date.now() / 1000 - 3600;
  fs.utimesSync(path.join(a.root, original.takes[0]), old, old);
  write(a.root, '输出/新单/第1段-调整.mp4', '新');
  const refresh = change({ refreshTakes: true });
  proto.checkSpec(refresh);
  assert.notEqual(proto.specHash(refresh), proto.specHash(spec));
  spec.recipe = refresh.recipe;
  const newer = await processFiles();
  assert.equal(newer.ok, true);
  assert.deepEqual(newer.takes, ['输出/新单/第1段-调整.mp4', '第4段.mp4']);
  assert.deepEqual(newer.takeNames, ['第1段.mp4', '第4段.mp4']);
  assert.deepEqual(calls, ['1234', '1甲乙4', '新甲乙4']);
});
