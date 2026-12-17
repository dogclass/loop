'use strict';
// N1 ③ 「拼起来 / 合并 / 上一步」自动接上同一文件夹最近一批单的输出（纯函数）
const { test } = require('node:test');
const assert = require('node:assert/strict');
const chain = require('../flow-chain.js');

const NOW = 1_800_000_000_000, MIN = 60_000;
const job = (id, ago, extra = {}) => ({ id, node: 'pc', project: 'video', mode: 'write', status: 'done', createdAt: NOW - ago * MIN,
  outputs: [{ path: id + '.mp4', size: 1 }], ...extra });
const want = (prompt, extra = {}) => ({ node: 'pc', project: 'video', prompt, ...extra });

test('说了拼起来 / 合并 / 上一步：接上最近一批（最新那张往前 30 分钟），按建单先后排', () => {
  const jobs = [job('old', 120), job('s1', 20), job('s2', 15), job('s3', 10, { status: 'running', outputs: undefined })];
  for (const p of ['把第 1–4 个镜头拼起来', '合并成一个片子', '用上一步的结果加片头', '把刚才那几个连成一段']) {
    const r = chain.pick(jobs, want(p), NOW);
    assert.deepEqual(r.ids, ['s1', 's2', 's3'], p);
  }
  const r = chain.pick(jobs, want('拼起来'), NOW);
  assert.match(r.why, /拿 3 单的输出当输入（还有 1 单没做完或等你批准/);
  assert.equal(chain.pick(jobs.slice(0, 3), want('拼起来'), NOW).why, '接着上一步做：拿 2 单的输出当输入');
});

test('不接：没说接着做、别的项目 / 电脑、失败撤销恢复过的、太久以前的、主控 VPS 上的', () => {
  const jobs = [job('a', 5), job('b', 4, { project: 'code' }), job('c', 3, { node: 'other' }), job('d', 2, { status: 'failed' }),
    job('e', 2, { reverted: true }), job('f', 2, { outputsDropped: 1 }), job('g', 1, { status: 'batched' })];
  assert.equal(chain.pick(jobs, want('给第 3 集降噪'), NOW), null);
  assert.deepEqual(chain.pick(jobs, want('拼起来'), NOW).ids, ['a']);
  assert.equal(chain.pick([job('a', 13 * 60)], want('拼起来'), NOW), null);
  assert.equal(chain.pick(jobs, want('拼起来', { node: 'vps' }), NOW), null);
  // 只读单产出过文件也算；没产出、做完的只读单不算
  assert.deepEqual(chain.pick([job('r', 3, { mode: 'read' }), job('q', 2, { mode: 'read', outputs: undefined })], want('合并'), NOW).ids, ['r']);
});

test('文件夹里从没产出过文件（代码项目说「合并」）不接；认出是视频文件夹的，上一步还没出文件也接', () => {
  const coding = [job('x', 3, { status: 'running', outputs: undefined })];
  assert.equal(chain.pick(coding, want('把两个分支合并'), NOW), null);
  assert.deepEqual(chain.pick(coding, want('镜头都好了就拼起来', { media: true }), NOW).ids, ['x']);
});

test('最多接 20 单；带给节点的输入：合批认合进去那张、别处的不带、合计最多 200 个文件', () => {
  const many = Array.from({ length: 25 }, (_, i) => job('m' + i, 25 - i));
  assert.equal(chain.pick(many, want('全部拼起来'), NOW).ids.length, 20);
  const jobs = [job('a', 3), job('b', 2, { status: 'batched', batchedInto: 'c', outputs: undefined }), job('c', 2),
    job('d', 1, { node: 'other' }), job('e', 1, { outputsDropped: 1 }),
    job('big', 1, { outputs: Array.from({ length: 199 }, (_, i) => ({ path: i + '.mp4', size: 1 })) })];
  const down = { node: 'pc', project: 'video', waitFor: ['a', 'b', 'd', 'e', 'big'] };
  const list = chain.inputs(jobs, down);
  assert.deepEqual(list.map(x => x.job), ['a', 'c', 'big']);
  assert.deepEqual(list[0].files, ['a.mp4']);
  assert.equal(list.reduce((n, x) => n + x.files.length, 0), 200);
  assert.deepEqual(chain.inputs(jobs, { node: 'pc', project: 'video' }), []);
});

test('最新那单是模板单：「上一步」只认紧挨着的同一个模板那一串；AI 单照旧接 30 分钟内一批（N2 ⑦ 走查）', () => {
  const dn = { recipe: { id: 'denoise' } }, rs = { recipe: { id: 'resize' } };
  const jobs = [job('d1', 20, dn), job('d2', 18, dn), job('r1', 10, rs), job('r2', 8, rs)];
  assert.deepEqual(chain.pick(jobs, want('把这几个拼起来'), NOW).ids, ['r1', 'r2']);
  assert.deepEqual(chain.pick([...jobs, job('ai', 5)], want('拼起来'), NOW).ids, ['d1', 'd2', 'r1', 'r2', 'ai'], '最新是 AI 单：规则不变');
  assert.deepEqual(chain.pick([job('ai', 25), job('r1', 10, rs)], want('拼起来'), NOW).ids, ['r1']);
});

test('只说「拼起来」才直接用拼接模板；多提了要求交给 AI；上一步得全是视频（N2 ⑦ 走查）', () => {
  for (const p of ['把这几个拼起来', '拼接', '把刚才的视频拼起来。', '请帮我把这些镜头按顺序拼成一个视频', '合并起来吧', '把上一步的成品接起来！'])
    assert.equal(chain.plainConcat(p), true, p);
  for (const p of ['把这几个拼起来，加个转场', '拼起来再配乐', '用上一步的结果加片头', '给第 3 集降噪', ''])
    assert.equal(chain.plainConcat(p), false, p);
  const jobs = [job('t', 9, { recipe: { id: 'resize' }, status: 'running', outputs: undefined }), job('v', 8),
    job('doc', 7, { outputs: [{ path: '总结.md', size: 1 }] }), job('run', 6, { status: 'running', outputs: undefined })];
  assert.equal(chain.videoSteps(jobs, ['t', 'v']), true, '模板单没做完也算视频');
  assert.equal(chain.videoSteps(jobs, ['v', 'doc']), false);
  assert.equal(chain.videoSteps(jobs, ['v', 'run']), false, '没做完的 AI 单不知道会出什么');
  assert.equal(chain.videoSteps(jobs, []), false);
});

test('plainConcat：句子里点名这一单的文件夹不算额外要求，别的话照样算（N2 ⑦ 走查）', () => {
  const { plainConcat } = require('../flow-chain.js');
  const names = ['宣传视频/第3集'];
  for (const p of ['把宣传视频第3集拼起来', '把 宣传视频 第3集 拼起来', '把第3集拼起来', '把第3集里的镜头拼起来', '宣传视频第3集拼接一下', '把这几个拼起来']) assert.equal(plainConcat(p, names), true, p);
  for (const p of ['把第3集拼起来，加转场', '把第5集拼起来', '把宣传视频第3集拼起来再配音']) assert.equal(plainConcat(p, names), false, p);
  assert.equal(plainConcat('把宣传视频第3集拼起来'), false, '不给文件夹名时照旧');
});

test('镜头表优先于 waitFor，回执只认实际派出的镜头、文件和补片目录', () => {
  const a = job('one', 10, { outputs: [{ path: '前.mp4', size: 4 }, { path: '后.mp4', size: 4 }] });
  const old = job('old', 9), redo = job('new', 2);
  const jobs = [a, old, redo];
  const recipe = { id: 'concat', files: ['开头.mp4'], opts: {}, useInputs: true };
  const root = job('mix', 8, { waitFor: ['one', 'old'], recipe });
  const shots = root.shots = chain.initialShots(jobs, root);
  assert.deepEqual(shots, [{ path: '开头.mp4' }, { original: 'one', source: 'one' }, { original: 'old', source: 'old' }]);
  shots[2].source = 'new';
  assert.deepEqual(chain.inputs(jobs, root).map(i => i.job), ['one', 'new']);
  const file = '补片-' + '1'.repeat(32) + '.mp4', second = '补片-' + '2'.repeat(32) + '.mp4';
  shots[0].file = file;
  shots[2].file = second;
  const plan = chain.shotPlan(shots);
  const rejoin = job('full', 1, { recipe: { ...recipe, files: [] }, shotPlan: plan, reconcatOf: root.id, waitFor: ['old'] });
  const list = chain.inputs(jobs, rejoin);
  assert.deepEqual(list, [{ job: 'one', files: ['前.mp4', '后.mp4'] }]);
  assert.deepEqual(chain.copies(rejoin, list), [{ at: 0, job: root.id, file }, { at: 3, job: root.id, file: second }]);
  assert.deepEqual(chain.missingShots(jobs, rejoin, list), []);
  rejoin.recipeRun = { issues: [{ job: 'old', file: 'old.mp4', reason: '旧单不能影响新片单' },
    { job: 'other', file, reason: '冒名' }, { job: 'one', file: '前.mp4', reason: '没有画面或声音' },
    { job: root.id, file: second, reason: '读不出时长' }] };
  assert.deepEqual(chain.problemShots(jobs, rejoin).map(s => [s.num, s.reason]), [
    [2, '「前.mp4」没有画面或声音'], [3, '「' + second + '」读不出时长'],
  ]);
});

test('已出全片的旧单和重拼单不按今天的镜头状态倒推缺片，下一次开跑仍检查是否缺片', () => {
  const source = job('a', 4, { outputsDropped: 1 });
  const jobs = [source];
  const recipe = { id: 'concat', files: [], opts: {}, useInputs: true };
  for (const extra of [{}, { reconcatOf: 'first', pendingConcat: true }]) {
    const j = job('movie', 1, { recipe, waitFor: ['a', 'gone'], outputs: [{ path: '拼接.mp4', size: 5 }], ...extra });
    assert.deepEqual(chain.problemShots(jobs, j), []);
    assert.deepEqual(chain.missingShots(jobs, j, chain.inputs(jobs, j)).map(s => s.job), ['a', 'gone']);
  }
});

test('后代只认控制面核对过的关系和原文件夹，忽略伪造的 parent 和没有成品的后代', () => {
  const a = job('src', 12), root = job('film', 10, { shots: [{ original: 'src', source: 'src' }] });
  const child = (id, parent, more) => job(id, 5, { parent, ledgerParent: parent, ledgerStep: 'redo', ...more });
  const relay = child('relay', 'src', { relayFor: root.id, ledgerStep: 'handoff', status: 'failed' });
  const good = child('good', 'relay');
  const jobs = [a, root, relay, good, child('later', 'good', { outputs: [] }),
    child('zero', 'good', { outputs: [{ path: '空.mp4', size: 0 }] }), job('spoof', 2, { parent: 'src' }),
    child('alien', 'src', { project: 'other' }), child('distant', 'src', { node: 'elsewhere' })];
  const members = new Set();
  const [f] = chain.shotFamilies(jobs, root, members);
  assert.equal(f.success, good);
  assert.equal(f.relay, relay);
  assert.equal(f.last.id, 'zero');
  assert.deepEqual([...members].map(j => j.id), ['src', 'relay', 'good', 'later', 'zero']);
  root.shots[0].source = good.id;
  good.outputsDropped = true;
  assert.equal(chain.shotFamilies(jobs, root)[0].success, null, '不回退到已坏的原片');
});

test('镜头失败原因按节点分类给出下一步，保留不认识的错误、具体超时和未授权提示', () => {
  const message = '媒体处理工具返回了新的错误 13';
  for (const [kind, action, reason] of [
    ['codex_quota', 'quota', /额度用完/], ['agy_quota', 'quota', /额度用完/],
    ['free_limit', 'quota', /免费额度用完/], ['pay', 'quota', /余额不足/], ['auth', 'login', /登录/],
    ['budget', 'retry', /预算/], ['executor', 'retry', /报错/], ['infra', 'retry', /网络.*超时/],
  ]) {
    const raw = kind === 'executor' ? '执行者失败' : kind === 'infra' ? '网络或执行超时' : message;
    const result = chain.shotFailure({ nodeFailure: { kind } }, raw);
    assert.equal(result.action, action);
    assert.match(result.reason, reason);
  }
  for (const kind of ['', 'config', 'unclassified', 'executor'])
    assert.deepEqual(chain.shotFailure({ nodeFailure: { kind } }, message), { reason: message, action: 'retry' });
  const stuck = '连续 15 分钟没有输出，按卡住超时结束';
  assert.equal(chain.shotFailure({ nodeFailure: { kind: 'infra' } }, stuck).reason, stuck);
  assert.equal(chain.shotFailure({}, '项目未允许这个执行者').action, 'authorize');
  assert.equal(chain.shotFailure({}, '执行者未通过检测').action, 'login');
  assert.equal(chain.shotFailure({ nodeFailure: { kind: 'pay' } }, '执行者未通过检测').action, 'quota');
  assert.deepEqual(chain.shotFailure({ nodeFailure: { kind: 'other' } }, '未开放项目 X97'), { action: 'retry', reason: '未开放项目 X97' });
});
