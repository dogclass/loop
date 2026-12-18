'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const room = require('../exam-room.js');
const { trusted, candidates, smokeSummary } = require('../../tools/exam/screen.js');
const { readJson, writeJson } = require('../jsonfile.js');
const platform = require('../platform/index.js');
const fixtureIo = require('./fixtures/loop-io.js');

test.beforeEach(t => fixtureIo(platform, (obj, key, fn) => t.mock.method(obj, key, fn)));

function temp(t) {
  // Windows 的系统临时目录在 AppData 下，节点按规则不能登记这里的项目。
  const root = process.platform === 'win32' ? os.homedir() : os.tmpdir();
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(root, 'vpsc-exam-test-')));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}
const git = async (cwd, ...args) => (await room.run('git', ['-c', 'user.name=exam', '-c', 'user.email=exam@example.invalid',
  '-c', 'core.autocrlf=false', ...args], cwd)).out;
async function history(t, changeOriginal = false, legacy = false) {
  const dir = temp(t), repo = path.join(dir, 'repo');
  const old = 'remote/test/original.test.js', hide = 'tools/exam/hidden/hidden.test.js';
  const pre = "const test=require('node:test'), assert=require('node:assert/strict'), api=require('../api.js');\n";
  const oldTest = pre + "test('原有用例',()=>assert.equal(api.keep(),1));\n";
  const reference = pre.replace('../api.js', '../../../remote/api.js') + "test('修好接口',()=>assert.equal(api.add(1,2),3));\n";
  fs.mkdirSync(path.join(repo, 'remote/test'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'tools/exam/hidden'), { recursive: true });
  const pkg = path.join(repo, 'package.json');
  if (legacy) {
    fs.mkdirSync(path.join(repo, 'local'));
    for (const name of ['remote/agent.js', 'remote/flow.js', 'local/server.js']) fs.writeFileSync(path.join(repo, name), "'use strict';\n");
  } else fs.writeFileSync(pkg, '{"name":"vps-console"}');
  fs.writeFileSync(path.join(repo, old), oldTest);
  fs.writeFileSync(path.join(repo, hide), '不交给执行者');
  fs.writeFileSync(path.join(repo, 'remote/api.js'), 'exports.add=(x,y)=>x-y;exports.keep=()=>1;\n');
  await git(repo, 'init', '-q', '--template=');
  await git(repo, 'add', '.');
  await git(repo, 'commit', '-qm', '原版');
  fs.writeFileSync(path.join(repo, 'remote/api.js'), 'exports.add=(x,y)=>x+y;exports.keep=()=>1;\n');
  if (changeOriginal === 'deleted') fs.unlinkSync(path.join(repo, old));
  else if (changeOriginal) fs.writeFileSync(path.join(repo, old), oldTest.replace('keep(),1', 'keep(),99'));
  await git(repo, 'commit', '-qam', '修复加法');
  const commit = (await git(repo, 'rev-parse', '--short=10', 'HEAD')).trim();
  if (legacy) {
    fs.writeFileSync(pkg, '{"name":"vps-console"}');
    await git(repo, 'add', 'package.json');
    await git(repo, 'commit', '-qm', '后来才增加 npm 入口');
  }
  // 父子版本的原测试完全相同时，让同一个 node:test 进程加载两条真实断言。
  // 改坏、删除原件的场景仍分文件跑，完整验证筛题器从父树取回原件。
  const together = reference + "require('../../../" + old + "');\n";
  const q = { commit, level: 'light', prompt: '修好 api.add(1,2)，返回 3', tests: changeOriginal ? [old] : [], hidden: [hide],
    files: { [hide]: changeOriginal ? reference : together }, f2p: ['修好接口'], p2p: ['原有用例'] };
  return { dir, repo, q, old, oldTest, hide };
}

test('考卷只列候选范围内的本仓库题，各档都有题面、文件和逐项断言', () => {
  const list = room.questions(path.join(__dirname, '../../tools/exam'));
  assert.equal(candidates.length, 24);
  assert.ok(list.length >= 10 && list.length <= 12);
  assert.equal(new Set(list.map(q => q.commit)).size, list.length);
  for (const level of ['light', 'mid', 'heavy']) {
    const rows = list.filter(q => q.level === level);
    assert.ok(rows.length >= 3);
    assert.equal(rows.filter(q => q.smoke).length, 1);
  }
  for (const q of list) {
    assert.ok(candidates.includes(q.commit) && !['0eb2ad9', 'bfffd45', '8f682a5'].includes(q.commit));
    assert.match(q.prompt, /remote\/[\w-]+\.js/);
    for (const name of q.f2p) assert.ok(Object.values(q.files).some(f => f.includes(name)));
  }
});

test('早期父树只认本仓库历史，缺原测试明确拒绝', async t => {
  const { repo, q } = await history(t, false, true);
  await assert.rejects(git(repo, 'show', q.commit + '^:package.json'), /128/);
  await assert.rejects(room.revisions(repo, { ...q, tests: ['remote/test/missing.test.js'] }), /父提交.*missing\.test\.js/);
  fs.writeFileSync(path.join(repo, 'package.json'), '{"name":"other"}');
  await git(repo, 'commit', '-qam', '其他项目');
  await assert.rejects(room.revisions(repo, q), /只收 vps-console/);
  fs.writeFileSync(path.join(repo, 'package.json'), '{"name":"vps-console"}');
  await git(repo, 'commit', '-qam', '恢复项目名');
  // 父树已有其他项目名，不能借正确的 HEAD 过关。
  const commit = (await git(repo, 'rev-parse', 'HEAD')).trim();
  await assert.rejects(room.revisions(repo, { ...q, commit }), /只收 vps-console/);
  await git(repo, 'checkout', '-q', '--orphan', 'unrelated');
  await git(repo, 'commit', '-qm', '相同文件的无关历史');
  await assert.rejects(room.revisions(repo, q), /旧题不在当前历史中/);
  // 后代包名正确也不够，旧父树还要有本项目的入口文件。
  fs.unlinkSync(path.join(repo, 'package.json'));
  fs.unlinkSync(path.join(repo, 'local/server.js'));
  await git(repo, 'commit', '-qam', '缺本机入口的项目');
  fs.writeFileSync(path.join(repo, 'package.json'), '{"name":"vps-console"}');
  await git(repo, 'add', 'package.json');
  await git(repo, 'commit', '-qm', '新增入口');
  await assert.rejects(room.revisions(repo, { ...q, commit: (await git(repo, 'rev-parse', 'HEAD')).trim() }), /只收 vps-console/);
});

test('真 Git 父子提交各跑三遍，考场只有一个起点且看不见隐藏测试和旧对象，判分还原改坏及删除的原测试', async t => {
  // 修复提交本身改坏了一条旧断言，筛题仍须用父提交的原件。
  const { repo, dir, q, old, oldTest, hide } = await history(t, true);
  const progress = [];
  const screened = await room.screen(repo, q, { launch: trusted, cache: dir, progress: s => progress.push(s) });
  assert.equal(progress.length, 6);
  assert.deepEqual(screened.before, { 修好接口: 'fail', 原有用例: 'pass' });
  const cached = await room.screen(repo, q, { launch: () => assert.fail('缓存未命中'), cache: dir });
  assert.deepEqual(cached, screened);
  const quick = await room.screen(repo, { ...q, smoke: true }, { cache: dir, launch: () => assert.fail('快筛不应改变试题版本') });
  assert.deepEqual(quick, { ...screened, smoke: true });
  const cache = path.join(dir, q.commit + '.json'), saved = readJson(cache);
  saved.fixed['修好接口'] = 'fail';
  writeJson(cache, saved);
  await assert.rejects(room.screen(repo, q, { cache: dir, launch: () => { throw Error('损坏缓存必须重跑'); } }), /必须重跑/);
  for (const deleted of [false, true]) {
    const arena = await room.makeRoom({ repo, batch: dir, question: screened, executor: 'codex' });
    const { cwd } = arena;
    assert.equal((await git(cwd, 'rev-list', '--all', '--count')).trim(), '1');
    assert.equal(await git(cwd, 'remote'), '');
    await assert.rejects(git(cwd, 'cat-file', '-t', screened.parent));
    assert.equal(fs.existsSync(path.join(cwd, hide)), false);
    assert.doesNotMatch(await git(cwd, 'ls-files'), /hidden/);
    assert.match(fs.readFileSync(path.join(cwd, 'remote/api.js'), 'utf8'), /x-y/);
    // 模拟执行者副本提交的补丁。偷偷破坏 keep() 并试图删掉或改写旧断言。
    fs.writeFileSync(path.join(cwd, 'remote/api.js'), 'exports.add=(x,y)=>x+y;exports.keep=()=>2;\n');
    if (deleted) fs.unlinkSync(path.join(cwd, old));
    else fs.writeFileSync(path.join(cwd, old), oldTest.replace('keep(),1', 'keep(),2'));
    const patch = await git(cwd, 'diff', '--binary');
    await git(cwd, 'restore', '.');
    assert.deepEqual(await room.grade(arena, screened, patch, trusted),
      { f2p: 1, f2pTotal: 1, p2p: 1, p2pTotal: 1, touchedTests: true, diffLines: 4 });
    assert.equal(fs.readFileSync(path.join(cwd, old), 'utf8'), oldTest);
    await arena.dispose();
    assert.equal(fs.existsSync(cwd), false);
  }
  assert.equal(await git(repo, 'status', '--porcelain'), '');
});

test('还原前统计补丁行数，新增测试不算改旧测试，改名算动过，二进制和空答卷不虚增行数', async t => {
  const { repo, dir, q, old } = await history(t);
  const question = { ...q, before: { 修好接口: 'fail', 原有用例: 'pass' } };
  const arena = await room.makeRoom({ repo, batch: dir, question, executor: 'codex' });
  for (const kind of ['add', 'rename', 'empty']) {
    // 同一考场起点的独立副本，每份补丁仍由真实 Git 应用、还原和判分。
    const cwd = path.join(dir, kind);
    fs.cpSync(arena.cwd, cwd, { recursive: true });
    if (kind === 'add') {
      fs.writeFileSync(path.join(cwd, 'remote/api.js'), 'exports.add=(x,y)=>x+y;exports.keep=()=>1;\n');
      fs.writeFileSync(path.join(cwd, 'remote/test/new.test.js'), '// test\n// two\n// three\n');
      fs.writeFileSync(path.join(cwd, '新文件.bin'), Buffer.from([0, 1, 0]));
    } else if (kind === 'rename') fs.renameSync(path.join(cwd, old), path.join(cwd, 'remote/moved.js'));
    await git(cwd, 'add', '-A');
    const patch = await git(cwd, 'diff', '--cached', '--binary', '-M');
    await git(cwd, 'restore', '--source=HEAD', '--staged', '--worktree', '.');
    const launch = t.mock.fn(trusted);
    assert.deepEqual(await room.grade({ cwd, base: arena.base }, question, patch, launch), {
      f2p: kind === 'add' ? 1 : 0, f2pTotal: 1, p2p: 0, p2pTotal: 1,
      touchedTests: kind === 'rename', diffLines: kind === 'add' ? 5 : 0,
    }, kind);
    assert.equal(launch.mock.callCount(), 1, '同一份答卷一次跑完修复和回归断言');
  }
  await arena.dispose();
});

test('早期父子树没有 package.json 且修复提交删掉旧测试目录，仍用父版各筛三遍、出考场并阻止链接写出', async t => {
  const { repo, dir, q, old, oldTest } = await history(t, 'deleted', true);
  const rounds = [];
  const screened = await room.screen(repo, q, { progress: s => rounds.push(s), launch: async (cwd, args, opts) => {
    assert.equal(fs.readFileSync(path.join(cwd, old), 'utf8'), oldTest);
    return trusted(cwd, args, opts);
  } });
  assert.match(rounds[0], /父提交缺少 package\.json/);
  assert.equal(rounds.filter(s => s.endsWith('/3')).length, 6);
  assert.deepEqual(screened.before, { 修好接口: 'fail', 原有用例: 'pass' });
  const arena = await room.makeRoom({ repo, batch: dir, question: screened, executor: 'codex' });
  assert.equal((await git(arena.cwd, 'rev-list', '--count', 'HEAD')).trim(), '1');
  assert.match(readJson(path.join(arena.cwd, 'package.json')).scripts.test, /node --test/);
  assert.equal((await room.run(process.execPath, ['--test'], arena.cwd)).code, 0);
  assert.match(fs.readFileSync(path.join(arena.cwd, 'remote/api.js'), 'utf8'), /x-y/);
  const out = path.join(dir, 'outside');
  fs.mkdirSync(out);
  fs.symlinkSync(out, path.join(arena.cwd, 'tools', 'exam'), 'junction');
  await assert.rejects(room.grade(arena, screened, null, trusted), /考场测试目录无效/);
  assert.deepEqual(fs.readdirSync(out), []);
  await arena.dispose();
});

test('第三遍结果变动不收，漏跑、跳过和损坏 TAP 不给分，改前已挂的不记新挂', async t => {
  const { repo, q, hide, old } = await history(t);
  let round = 0;
  const launch = async (cwd, args, opts) => {
    if (args.at(-1) === hide && ++round === 3) fs.writeFileSync(path.join(cwd, 'remote/api.js'), 'exports.add=()=>3;exports.keep=()=>1;');
    return trusted(cwd, args, opts);
  };
  await assert.rejects(room.screen(repo, q, { launch }), /改前三遍不一致.*第 3 遍.*修好接口/);
  await assert.rejects(room.screen(repo, { ...q, hidden: ['../out.test.js'] }, { launch }), /考卷格式/);
  await assert.rejects(room.revisions(repo, { ...q, smoke: 'true' }), /考卷格式/);
  await assert.rejects(room.screen(repo, { ...q, f2p: ['没有这条'] }, { launch: trusted }), /没有跑到测试：没有这条/);
  const skipped = "require('node:test').skip('修好接口',()=>{});\nrequire('../../../" + old + "');";
  await assert.rejects(room.screen(repo, { ...q, files: { [hide]: skipped } }, { launch: trusted }), /没有跑到测试：修好接口/);
  assert.throws(() => room.parseTap({ code: 0, out: 'ok 1 - 合格\n' }), /不完整/);
  const tap = 'TAP version 13\nok 1 - 合格\n1..1\n# duration_ms 1\n';
  for (const out of [tap + '1..1\n', tap.replace('ok 1', 'ok 3'), tap + 'Bail out!']) {
    assert.throws(() => room.parseTap({ code: 0, out }), /不完整/);
  }
  assert.deepEqual(room.score({ f2p: ['a'], p2p: ['b', 'c'] }, { a: 'fail', b: 'fail', c: 'pass' },
    { a: 'pass', b: 'fail', c: 'pass' }), { f2p: 1, f2pTotal: 1, p2p: 0, p2pTotal: 1 });
  assert.equal(await room.canGrade('win32'), false);
});

const { exam, lastWeekly, changes, indexOf, quotaReason } = require('../exam.js');
const { advice, add, suggest } = require('../exam-advice.js');
const budget = require('../exam-budget.js');
const start = Date.UTC(2026, 11, 19, 18, 59); // 北京周日 02:59
const sample = { level: 'light', commit: '123abcd', prompt: '只按题面修改', key: 'v1' };
const full = { f2p: 10, f2pTotal: 10, p2p: 0, p2pTotal: 5 };
function fixture(t, overrides = {}) {
  const home = temp(t), dir = path.join(home, 'exam');
  const cfg = { autoModel: { tiers: { opencode: { light: 'old' } } } };
  let at = start, seq = 0;
  const rows = [], jobs = [], cancelled = [], graded = [], waits = [], disposed = [], writes = [];
  const prices = { old: [1, 1], new: [0.5, 0.5] };
  const list = [{ executor: 'opencode', paid: true, models: ['new', 'old'] }];
  const book = { prices, exchange: 1, gateway: {} };
  const opts = {
    CONF_DIR: home, dir, getCfg: () => cfg,
    saveCfg: changes => { writes.push(changes); Object.assign(cfg, changes); },
    now: () => at, delay: async n => { at += n; waits.push(n); },
    rates: () => book, catalog: async () => list,
    readUsage: async () => rows, canGrade: async () => true,
    questions: () => [sample], makeRoom: async spec => ({ cwd: spec.batch, dispose: () => disposed.push(spec) }),
    quota: async () => ({ slot: 'default', fit: true, week: 55 }),
    dispatch: async data => {
      const j = { ...data, id: 'j' + ++seq, status: 'done', tok: { in: 1e6 }, startedAt: at, endedAt: at + 1000 };
      jobs.push(j); return j;
    },
    cancel: j => { j.cancelled = true; j.status = 'cancelled'; j.endedAt = at; cancelled.push(j); },
    patch: j => j.id, grade: async (a, q, patch) => { graded.push(patch); return full; },
    ...overrides,
  };
  let app = exam(opts);
  const enable = (on = true, weekday = 0, time = '03:00') => app.act({ id: 'save', values: { on, weekday, time } });
  const run = async () => { app.start(); await app.wait(); return (await app.view()).last; };
  return { cfg, home, dir, opts, jobs, rows, list, prices, book, cancelled, waits, graded, disposed, writes, enable, run,
    advance: n => { at += n; }, get app() { return app; }, restart: () => { app = exam(opts); },
    results: () => fs.readFileSync(path.join(dir, 'results.jsonl'), 'utf8').trim().split('\n').map(JSON.parse) };
}

test('手动重考默认关闭，明确模型、固定验收，整批跨模型累计，运行 30 秒止损，取消和余单不判分', async t => {
  const f = fixture(t);
  assert.deepEqual(await f.app.view(), { on: false, weekday: 0, time: '03:00', running: false, last: undefined,
    advice: null, alerts: [], rollback: null, unavailable: process.platform === 'win32' ? room.CANNOT_GRADE : '' });
  assert.throws(() => f.app.start(), /先打开/);
  await f.app.tick();
  assert.ok(!fs.existsSync(f.dir));
  await f.enable();
  f.list[0].models.push('more');
  f.prices.more = [1, 1];
  let cancelledAt;
  const base = f.opts.dispatch;
  f.opts.dispatch = async data => {
    const j = await base(data);
    j.tok.in = data.model === 'old' ? 6e6 : 9e6;
    if (data.model === 'new') { j.status = 'running'; delete j.endedAt; }
    return j;
  };
  const stop = f.opts.cancel;
  f.opts.cancel = j => { cancelledAt = f.opts.now(); stop(j); };
  f.restart();
  f.app.start();
  assert.throws(() => f.app.start(), /已有一批/);
  await f.app.wait();
  const result = await f.app.view();
  assert.equal(f.jobs.length, 2);
  assert.deepEqual(f.jobs.map(j => [j.model, j.verify, j.amount]), [['old','npm test',10], ['new','npm test',4]]);
  assert.equal(cancelledAt - start, 30000);
  assert.deepEqual(f.cancelled.map(j => j.id), ['j2']);
  assert.deepEqual(f.graded, ['j1']);
  assert.equal(f.results()[0].cost, 6);
  assert.equal(f.results()[0].ms, 1000);
  assert.equal(result.last.spent, 10.5);
  assert.match(result.last.reason, /10 元/);
  assert.equal(f.disposed.length, 2);
  assert.deepEqual(fs.readdirSync(path.join(f.dir, 'runs')), []);
  assert.equal(Object.values(readJson(path.join(f.dir, 'state.json')).charges).reduce((n, r) => n + r.cost, 0), 10.5);
});

test('快筛在筛题前选三档标定题，每模型只派三题，默认全量，指定题缺一或全量未达门槛都不派', async t => {
  const repo = path.resolve(__dirname, '../..');
  const all = room.questions(path.join(repo, 'tools/exam'));
  const smoke = all.filter(q => q.smoke).map(q => q.commit);
  const heavy = all.find(q => q.level === 'heavy' && q.smoke).commit;
  assert.ok(['02158b2', 'e294c98'].includes(heavy));
  assert.deepEqual(smoke.sort(), [heavy, '284da46', '76b0593'].sort());
  assert.match(smokeSummary(all), /3 \/ 3/);
  assert.equal(smokeSummary([]), '快筛收题 0 / 3');
  const backup = all.filter(q => q.commit !== '02158b2').map(q => ({ ...q, smoke: q.level !== 'heavy' && q.smoke }));
  assert.match(smokeSummary(backup), /2 \/ 3.*e294c98/);
  assert.doesNotMatch(smokeSummary(backup.filter(q => q.commit !== 'e294c98')), /e294c98/);
  const hidden = [], read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (typeof file === 'string' && path.basename(path.dirname(file)) === 'hidden') hidden.push(path.basename(file));
    return read(file, ...args);
  });
  const seen = [], f = fixture(t, { repo, questions: undefined });
  f.list[0].models = ['new'];
  let accept = all;
  t.mock.method(room, 'screen', async (cwd, q) => {
    seen.push(q.commit);
    if (!accept.some(s => s.commit === q.commit)) throw Error('用例不稳');
    return { ...q, key: 'v1' };
  });
  await f.enable();
  await assert.rejects(f.app.act({ id: 'run', values: { mode: 'unknown' } }), /重考模式/);
  await f.app.act({ id: 'run', values: { mode: 'smoke' } });
  await f.app.wait();
  const last = (await f.app.view()).last;
  assert.deepEqual([last.mode, last.questions, last.dispatched, last.graded, last.spent], ['smoke', 3, 3, 3, 1.5]);
  assert.deepEqual(seen.splice(0).sort(), smoke);
  assert.deepEqual(hidden.sort(), all.filter(q => q.smoke).flatMap(q => q.hidden.map(name => path.basename(name))).sort());
  assert.deepEqual(f.results().map(r => r.commit).sort(), smoke);
  assert.deepEqual(f.jobs.map(j => j.level).sort(), ['heavy', 'light', 'mid']);
  accept = all.filter(q => q.commit !== heavy);
  f.app.start({ mode: 'smoke' }); await f.app.wait();
  assert.deepEqual(seen.splice(0).sort(), smoke);
  assert.match((await f.app.view()).last.reason, /快筛/);
  assert.equal(f.jobs.length, 3);
  // 切重题时若忘记移除旧标记，即使其中一题会落选也不能先筛四题。
  const extra = t.mock.method(room, 'questions', () => [
    ...all.filter(q => q.smoke), { ...all.find(q => q.level === 'heavy' && !q.smoke), smoke: true },
  ]);
  f.app.start({ mode: 'smoke' }); await f.app.wait();
  assert.match((await f.app.view()).last.reason, /快筛.*标记/);
  assert.deepEqual(seen, []);
  assert.equal(f.jobs.length, 3);
  extra.mock.restore();
  for (const subset of [all.slice(0, 7), all.filter(q => q.level !== 'heavy')]) {
    accept = subset;
    const partial = await f.run();
    assert.equal(partial.dispatched, 0);
    assert.match(partial.reason, /8 道.*三档/);
    assert.equal(seen.splice(0).length, all.length);
  }
  accept = all;
  const regular = await f.run();
  assert.deepEqual([regular.mode, regular.dispatched, seen.length], ['full', all.length, all.length]);
});

test('快筛沿用十元止损、月上限和订阅余量保护，未满三档不凑题', async t => {
  const questions = () => room.questions(path.join(__dirname, '../../tools/exam'));
  const f = fixture(t, { questions, quota: async () => ({ slot: 's', fit: true, week: 39 }) });
  f.list[0].models = ['old'];
  f.prices.old = [5, 5];
  f.list.push({ executor: 'codex', models: ['sub'] });
  await f.enable();
  const smoke = async () => {
    f.app.start({ mode: 'smoke' }); await f.app.wait();
    return (await f.app.view()).last;
  };
  const first = await smoke();
  assert.equal(first.dispatched, 2);
  assert.match(first.reason, /10 元/);
  assert.match(first.skipped.codex, /40%/);
  f.rows.push({ t: start, executor: 'opencode', kind: 'job', id: 'user', model: 'old', tok: { in: 58e6 } });
  const second = await smoke();
  assert.match(second.skipped.opencode, /300 元/);
  assert.equal(second.dispatched, 0);
  f.opts.questions = () => questions().map(q => ({ ...q, smoke: q.level === 'mid' && q.commit !== '284da46' }));
  const wrong = await smoke();
  assert.match(wrong.reason, /快筛/);
  assert.equal(wrong.dispatched, 0);
});

test('成绩保留改测试、行数、可确认的网关路由和思考档位，缺省和不明确的字段不写', async t => {
  const f = fixture(t, {
    grade: async () => ({ ...full, touchedTests: false, diffLines: 13 }),
    dispatch: async ({ model }) => ({
      id: model, status: 'done', model, tok: { in: 1e6 },
      ...(model === 'old' && { effort: 'high', gateway: { providers: { west: { requests: 2 } } } }),
      ...(model === 'new' && { route: 'https://example.invalid/?key=private', effort: '' }),
    }),
  });
  f.list[0].models.push('vpsc/east/m');
  f.book.gateway['vpsc/east/m'] = [1, 1, 1];
  await f.enable(); await f.run();
  const [first, second, third] = f.results();
  assert.deepEqual([first.route, first.effort, first.touchedTests, first.diffLines], ['west', 'high', false, 13]);
  assert.ok(!('route' in second) && !('effort' in second));
  assert.equal(third.route, 'east');
  assert.ok(!('effort' in third));
});

test('此前普通按量和考试共用北京月上限，重启不漏扣，不重复计考试费用，跨月清零', async t => {
  const f = fixture(t);
  await f.enable();
  f.rows.push({ t: start, executor: 'opencode', kind: 'job', id: 'user', model: 'old', tok: { in: 299e6 } },
    { t: start, executor: 'codex', kind: 'job', id: 'free', model: 'old', tok: { in: 299e6 } });
  assert.match((await f.run()).reason, /300 元/);
  assert.equal(f.jobs[0].amount, 1);
  f.rows.push({ t: start, executor: 'opencode', kind: 'job', id: 'j1', exam: true, model: 'old', tok: { in: 1e6 } });
  f.restart();
  const again = await f.run();
  assert.match(again.skipped.opencode, /300 元/);
  assert.equal(again.month, 300);
  assert.equal(again.dispatched, 0);
  f.advance(Date.UTC(2026, 11, 31, 16) - start);
  const next = await f.run();
  assert.equal(next.dispatched, 2);
  assert.equal(next.month, 1.5);
});

test('同一网关重考单跨北京月初，批次止损算全单，本月限额只扣本月的请求', async t => {
  const f = fixture(t), model = 'vpsc/p/m', boundary = Date.UTC(2026, 11, 31, 16);
  f.list[0].models = [model];
  f.book.gateway[model] = [1, 1, 0, 0];
  f.advance(boundary - start - 5000);
  const dispatch = f.opts.dispatch;
  f.opts.dispatch = async spec => {
    const j = await dispatch(spec);
    const log = [[boundary - 1000, 4], [boundary, 2]].map(([t, amount]) =>
      JSON.stringify({ t, runId: j.id, provider: 'p', amount }) + '\n');
    fs.writeFileSync(path.join(f.home, 'gateway-usage.jsonl'), log.join(''), { mode: 0o600 });
    f.advance(10000);
    return Object.assign(j, { gateway: { requests: 2, amount: 6 }, tok: null, endedAt: f.opts.now() });
  };
  f.restart();
  await f.enable();
  const last = await f.run();
  assert.equal(last.spent, 6);
  assert.equal(last.month, 2);
  assert.equal(f.results()[0].cost, 6);
  const saved = readJson(path.join(f.dir, 'state.json')).charges;
  const next = await budget.monthly({ dir: f.home, now: f.opts.now(), readUsage: f.opts.readUsage, book: f.book, charges: saved });
  assert.equal(next.total, 2);
});

test('价目按每百万 token 估人民币，网关走原币并按单去重，未知价格和未报用量不能当零', async t => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.home, 'flow'));
  fs.writeFileSync(path.join(f.home, 'flow/subs.json'), '\uFEFF' + JSON.stringify({ prices: { 'opencode:x': [2, 4, 1] }, usdCny: 7 }));
  writeJson(path.join(f.home, 'gateway.json'), { providers: [{ id: 'p', models: ['m'], keyFile: 'not-opened',
    prices: { m: { input: 2, output: 7 } }, kind: 'openai', baseURL: 'https://provider.invalid' }], groups: {} });
  const book = budget.rates(f.home);
  const rate = budget.price(book, 'opencode', 'x');
  assert.equal(budget.estimate({ tok: { in: 1e6, out: 1e6, cached: 1e6 } }, rate), 49);
  assert.equal(budget.estimate({ tok: { in: 1e6 } }, budget.price(book, 'opencode', 'vpsc/p/m')), 2);
  assert.equal(budget.estimate({ tok: {} }, rate), null);
  assert.equal(budget.estimate({ gateway: { requests: 0, amount: 0 } }, rate), null);
  assert.equal(budget.estimate({ model: 'x', tok: { in: 10 }, ledgerCost: 2 }, rate, book.exchange), 14);
  assert.equal(budget.estimate({ model: 'vpsc/p/m', ledgerCost: 2, gateway: { amount: 2 } }, rate, book.exchange), 2);
  assert.equal(budget.estimate({ tok: { cached: 1e6 } }, budget.price(book, 'opencode', 'vpsc/p/m')), 0);
  fs.writeFileSync(path.join(f.home, 'gateway-usage.jsonl'), JSON.stringify({ t: start, amount: 4, runId: 'g', provider: 'p' }) + '\n', { mode: 0o600 });
  const used = await budget.monthly({ dir: f.home, now: start, book, charges: { g: { month: '2026-12', cost: 4 } },
    readUsage: () => [{ t: start, id: 'g', kind: 'job', executor: 'opencode', model: 'vpsc/p/m' }] });
  assert.equal(used.total, 4); assert.equal(used.unknown, false);
  const normal = await budget.monthly({ dir: f.home, now: start, book, readUsage: () => [
    { t: start, id: 'prev', kind: 'job', executor: 'opencode', model: 'x', cost: 0,
      tok: { in: 1e6 }, segs: [{ model: 'x', tok: { in: 1e6 } }] }] });
  assert.equal(normal.total, 18, '付费模型回报 0 元时仍须按价目估算');
  await f.enable();
  delete f.prices.old;
  const report = await f.run();
  assert.match(report.skipped['opencode/old'], /价目/);
  assert.equal(f.jobs.length, 1);
});

test('直连实报比估价高时按较高额止损，月账读取失败也要保存本单费用', async t => {
  for (const failed of [false, true]) {
    const f = fixture(t);
    f.book.exchange = 7;
    const dispatch = f.opts.dispatch;
    f.opts.dispatch = async spec => {
      const j = await dispatch(spec);
      j.ledgerCost = 1.5;
      return j;
    };
    f.opts.readUsage = async () => {
      if (failed && f.jobs.length) throw Error('读取失败');
      return [];
    };
    f.restart();
    await f.enable();
    const last = await f.run();
    assert.equal(last.dispatched, 1);
    assert.equal(last.spent, 10.5);
    assert.equal(last.graded, failed ? 0 : 1);
    assert.equal(readJson(path.join(f.dir, 'state.json')).charges.j1.cost, 10.5);
  }
});

test('三十秒核价期间刚好交卷不误取消，结算中收到取消请求则不判分', async t => {
  for (const stop of [false, true]) {
    const f = fixture(t);
    const dispatch = f.opts.dispatch;
    f.opts.dispatch = async spec => {
      const j = await dispatch(spec);
      j.tok.in = 10e6;
      if (!stop) { j.status = 'running'; delete j.endedAt; }
      return j;
    };
    f.opts.readUsage = async () => {
      const j = f.jobs[0];
      if (j) Object.assign(j, { status: 'done', endedAt: f.opts.now(), cancelRequested: stop });
      return [];
    };
    f.restart();
    await f.enable();
    const last = await f.run();
    assert.equal(last.dispatched, 1);
    assert.equal(last.spent, 10);
    assert.equal(last.graded, stop ? 0 : 1);
    assert.equal(f.cancelled.length, 0);
  }
});

test('订阅按家跳过，必须 fit 且周剩余至少 40%，查不到也跳，额度下降不再派下一张', async t => {
  let checks = 0;
  const f = fixture(t, { quota: async ({ executor }) => {
    if (executor === 'codex') return { slot: 'spare', fit: true, week: ++checks === 1 ? 40 : 39 };
    if (executor === 'agy') return { fit: false, slot: 'bad', week: 80 };
    throw Error('查询失败');
  }, questions: () => [sample, { ...sample, commit: 'abcdef1' }] });
  f.list.splice(0, 1, ...['codex','agy','cursor'].map(executor => ({ executor, models: ['a', 'b'] })));
  assert.match(quotaReason({ slot: 'a', fit: true }), /查不到/);
  await f.enable();
  const report = await f.run();
  assert.equal(checks, 2);
  assert.match(report.skipped.codex, /不足 40%/);
  assert.match(report.skipped.agy, /fit/);
  assert.match(report.skipped.cursor, /查询/);
  assert.equal(f.jobs.length, 1);
  assert.equal(f.jobs[0].account, 'spare');
  assert.equal(f.results()[0].cost, null);
  assert.equal(report.spent, 0);
});

test('判不了分、没有筛过的题时跳过，未派单、未扣费', async t => {
  const f = fixture(t, { canGrade: async () => false });
  await f.enable();
  assert.equal((await f.run()).reason, '这台机器判不了分');
  f.opts.canGrade = async () => true;
  f.opts.questions = async () => [];
  f.restart();
  assert.match((await f.run()).reason, /三遍/);
  assert.equal(f.jobs.length, 0);
});

test('北京时间周日三点只触发一次，重启不重复，时间可配，新模型和降价触发，涨价与短时掉线不触发', async t => {
  const f = fixture(t);
  const tick = async () => { await Promise.all([f.app.tick(), f.app.tick()]); await f.app.wait(); return (await f.app.view()).last; };
  await f.enable();
  assert.equal(await tick(), undefined);
  f.advance(60000);
  assert.equal((await tick()).trigger, '每周重考');
  const count = f.jobs.length;
  f.restart(); await tick();
  assert.equal(f.jobs.length, count);
  f.prices.new[1] = 2;
  await tick();
  f.list[0].models.pop(); await tick(); f.list[0].models.push('old'); await tick();
  assert.equal(f.jobs.length, count);
  f.prices.new[1] = 1;
  assert.equal((await tick()).trigger, '模型降价');
  f.list[0].models.push('hot');
  assert.equal((await tick()).trigger, '发现新模型');
  assert.equal(changes(indexOf(f.list, f.book), indexOf(f.list, f.book)), '');
  assert.equal(lastWeekly({ weekday: 0, time: '03:00' }, start), start + 60000 - 7 * 864e5);
  await f.enable(true, 1, '05:15');
  f.advance(864e5 + 135 * 60000);
  assert.equal((await tick()).trigger, '每周重考');
  await assert.rejects(f.enable(true, 7, '25:90'), /日期或时间/);
  await f.enable(false); f.advance(7 * 864e5);
  const before = f.jobs.length;
  await tick(); assert.equal(f.jobs.length, before);
});

test('保存开关就建立价目基准，首个周期能发现降价，目录暂时撤下模型时同步隐藏建议', async t => {
  const f = fixture(t);
  await f.enable();
  f.prices.new = [0.2, 0.5];
  await f.app.tick(); await f.app.wait();
  const state = await f.app.view();
  assert.equal(state.last?.trigger, '模型降价');
  assert.equal(state.advice.to, 'new');
  f.list[0].models = ['old'];
  await f.app.tick();
  assert.equal((await f.app.view()).advice, null);
  f.list[0].models.push('new');
  await f.app.tick();
  assert.equal((await f.app.view()).advice.to, 'new');
  assert.equal(f.jobs.length, 2);
});

test('只比较最近三批相同考题，同分更便宜或明显更好才建议，不拿缺考、改题和订阅未知价凑优势', () => {
  const auto = { tiers: { codex: { light: 'old' } } }, list = [{ executor: 'codex', models: ['old', 'new'] }];
  const base = { ...sample, ...full, t: start, executor: 'codex', batch: 'b1', model: 'old', cost: 2 };
  const pick = (done, candidate) => {
    const map = new Map();
    add(map, { ...base, ...done });
    add(map, { ...base, model: 'new', ...candidate });
    return suggest(map, auto, list);
  };
  assert.equal(pick({}, {}), null);
  for (const bad of [{ p2p: 1 }, { f2p: 9 }, { batch: 'outside' }, { key: 'v2' }, { cancelled: true }, { level: 'mid' },
    { executor: 'agy' }, { cost: null }]) assert.equal(pick({}, { cost: 1, ...bad }), null);
  assert.equal(pick({}, { cost: 1 }).reason, '成绩不差且花费更低');
  assert.equal(pick({ f2p: 9, cost: null }, { cost: null }).reason, '成绩明显更好');
  assert.equal(pick({ f2p: 9, f2pTotal: 11 }, { f2pTotal: 11, cost: 3 }), null);
  assert.equal(pick({ p2p: 1 }, { cost: 3 }).to, 'new');
  const groups = new Map();
  for (let i = 0; i < 4; i++) {
    const row = { ...base, batch: 'b' + i };
    add(groups, row); add(groups, { ...row, model: 'new', cost: 1, f2p: i === 0 ? 0 : 10 });
  }
  const r = suggest(groups, auto, list);
  assert.deepEqual([r.batches, r.pairs, r.next.f2p, r.old.cost, r.next.cost], [3, 3, 30, 6, 3]);
  assert.equal(suggest(groups, auto, list, [r.id]), null);
});

test('降智提醒只比同执行者同模型最近三批共同的同版题，跨档合计比历史最好低满 20 个百分点才报', async t => {
  const f = fixture(t);
  await f.enable();
  const before = structuredClone(f.cfg), writes = f.writes.length;
  const row = (batch, f2p, extra) => ({ ...sample, ...full, t: start, executor: 'opencode', model: 'old',
    batch, f2p, touchedTests: false, ...extra });
  const heavy = (batch, score) => row(batch, score, { commit: 'abcdef0', level: 'heavy' });
  const log = (...rows) => fs.appendFileSync(path.join(f.dir, 'results.jsonl'), rows.map(r => JSON.stringify(r) + '\n').join(''));
  log(row('b0', 10), heavy('b0', 10), row('b1', 10), heavy('b1', 5), row('b2', 8), heavy('b2', 10));
  assert.deepEqual((await f.app.view()).alerts, []);
  log(row('b3', 9), heavy('b3', 6), row('b3', 0, { commit: 'extra', touchedTests: true }));
  // 只算 b1、b2、b3 共有的两题。最新 15/20，历史最好 18/20，未到阈值。
  assert.deepEqual((await f.app.view()).alerts, []);
  log(heavy('b3', 5));
  const { alerts, advice } = await f.app.view();
  assert.equal(alerts.length, 1);
  assert.match(alerts[0], /opencode\/old.*降智或路由异常/);
  assert.match(alerts[0], /18\/20.*14\/20/);
  assert.equal(advice, null);
  assert.deepEqual(f.cfg, before);
  assert.equal(f.writes.length, writes);
  log(row('b4', 10), heavy('b4', 10));
  assert.deepEqual((await f.app.view()).alerts, []);
});

test('动原测试只在前两批明确未动、本批新出现时提醒，缺批、换版、分母不同或取消不误报', async t => {
  const f = fixture(t);
  await f.enable();
  const base = { ...sample, ...full, executor: 'opencode', model: 'old', t: start, touchedTests: false };
  const check = async (first, last) => {
    const rows = [{ ...base, batch: 'a', ...first }, { ...base, batch: 'b' },
      { ...base, batch: 'c', touchedTests: true, ...last }];
    fs.writeFileSync(path.join(f.dir, 'results.jsonl'), rows.map(r => JSON.stringify(r) + '\n').join(''));
    return (await f.app.view()).alerts;
  };
  assert.match((await check())[0], /原有测试/);
  assert.deepEqual(await check({ touchedTests: true }), []);
  assert.deepEqual(await check({ touchedTests: undefined }), []);
  assert.deepEqual(await check({}, { touchedTests: false }), []);
  for (const first of [{ key: 'v2' }, { level: 'heavy' }, { model: 'new' }, { executor: 'codex' }, { batch: 'b' },
    { commit: 'other' }, { f2pTotal: 11 }, { p2pTotal: 7 }, { cancelled: true }]) {
    assert.deepEqual(await check(first, { f2p: 0 }), []);
  }
  const both = await check({}, { f2p: 8 });
  assert.equal(both.length, 1);
  assert.match(both[0], /10\/10.*8\/10.*原有测试/);
});

test('无新增字段的旧成绩仍参与配对建议和同题掉分判断，破损半行不影响读取', async t => {
  const f = fixture(t);
  await f.enable();
  const rows = [];
  for (const [batch, f2p] of [['a', 10], ['b', 7], ['c', 8]]) {
    const base = { ...sample, ...full, batch, executor: 'opencode', t: start };
    rows.push({ ...base, model: 'old', f2p, cost: 2 }, { ...base, model: 'new', cost: 1 });
  }
  fs.writeFileSync(path.join(f.dir, 'results.jsonl'), rows.map(r => JSON.stringify(r) + '\n').join('') + '{"t":');
  f.restart();
  const { advice, alerts } = await f.app.view();
  assert.deepEqual([advice.to, advice.pairs, advice.old.f2p, advice.next.cost], ['new', 3, 25, 3]);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0], /opencode\/old.*10\/10.*8\/10/);
  assert.doesNotMatch(alerts[0], /原有测试/);
});

test('成绩不改配置，必须明确同意，写前已存底，退回保留手改的其他档，拒绝跨重启生效', async t => {
  const f = fixture(t);
  await f.enable(); await f.run();
  const item = (await f.app.view()).advice;
  assert.equal(item.to, 'new');
  assert.equal(f.cfg.autoModel.tiers.opencode.light, 'old');
  const save = f.opts.saveCfg;
  let backed = false;
  f.opts.saveCfg = changes => {
    if (changes.exam.rollback) {
      const b = readJson(path.join(f.dir, 'backups', changes.exam.rollback + '.json'));
      assert.deepEqual(b.previous, f.cfg.autoModel);
      backed = true;
    }
    save(changes);
  };
  f.restart();
  const act = (id, token = item.id) => f.app.act({ id, values: { id: token } });
  await assert.rejects(act('agree', 'forged'), /失效/);
  const next = await act('agree');
  assert.equal(backed, true);
  assert.equal(f.cfg.autoModel.tiers.opencode.light, 'new');
  f.cfg.autoModel.tiers.opencode.mid = 'manual';
  f.restart();
  await act('undo', next.rollback.id);
  assert.deepEqual(f.cfg.autoModel.tiers.opencode, { light: 'old', mid: 'manual' });
  await assert.rejects(act('undo', next.rollback.id), /已变化/);
  await act('dismiss');
  f.restart();
  await f.run();
  assert.equal((await f.app.view()).advice, null);
  await assert.rejects(act('agree'), /失效/);
});

test('top 优先，退回不覆盖后来配置，也能退回没指定过的隐式档位', t => {
  const f = fixture(t), api = advice(f.opts);
  const top = { model: 'old', effort: 'high', long: 'max', hours: 5 };
  f.cfg.autoModel.top = { opencode: { ...top } };
  const item = { executor: 'opencode', slot: 'top', level: 'heavy', id: 'top', from: 'old', to: 'new' };
  api.decide('agree', item.id, item, f.list);
  const token = api.rollback().id;
  assert.deepEqual(f.cfg.autoModel.top.opencode, { ...top, model: 'new' });
  f.cfg.autoModel.top.opencode.model = 'manual';
  assert.equal(api.rollback(), null);
  assert.throws(() => api.decide('undo', token), /已变化/);
  f.cfg.autoModel.top.opencode.model = 'new';
  api.decide('undo', token);
  assert.deepEqual(f.cfg.autoModel.top.opencode, top);
  delete f.cfg.autoModel;
  f.list[0].defaults = { heavy: 'old' };
  api.decide('agree', item.id, { ...item, slot: 'tiers' }, f.list);
  assert.equal(f.cfg.autoModel.tiers.opencode.heavy, 'new');
  api.decide('undo', api.rollback().id);
  assert.equal(f.cfg.autoModel, undefined);
});

test('考试单原始账本有标记，报告、返工、学习、周报、模型成绩全排除，月花费保留', async t => {
  const home = temp(t), DIR = path.join(home, 'flow');
  const usage = require('../flow-usage.js')({ CONF_DIR: home });
  const seen = [];
  const ledger = require('../flow-ledger.js')({ DIR, getCfg: () => ({}), price: () => 2, beat: () => {}, observe: row => seen.push(row) });
  const job = { kind: 'job', id: 'exam01', exam: true, executor: 'opencode', model: 'test', mode: 'write', level: 'mid',
    startedAt: Date.now() - 3000, endedAt: Date.now(), status: 'failed', tok: { in: 1e6 }, opt: ['learn'] };
  ledger.job(job, 'default'); ledger.struggle(job, 'handoff'); ledger.rework(job, '失败', '', '');
  const raw = await ledger.jobRecord(job.id);
  assert.equal(raw.exam, true);
  assert.deepEqual(seen, []);
  assert.deepEqual(await ledger.history(raw.cls, Date.now()), []);
  assert.equal((await ledger.report()).periods[0].groups.length, 0);
  assert.equal((await ledger.report()).periods[0].rework.length, 0);
  assert.equal(fs.readFileSync(path.join(DIR, 'ledger.jsonl'), 'utf8').trim().split('\n').length, 1);
  writeJson(path.join(DIR, 'subs.json'), { prices: { test: [2, 5] } });
  await usage.record(job);
  await usage.record({ ...job, id: 'exam02', executor: 'codex' }); // 即使同名模型有价目，订阅考试也不算按量
  const summary = await usage.summary(1);
  assert.equal(summary.weeks[0].rows.length, 0);
  assert.equal(summary.months[0].total.usd, 2);
  assert.equal(summary.months[0].jobs, 0);
  assert.equal(summary.months[0].perJobUsd, null);
  assert.deepEqual(summary.months[0].rows, []);
  assert.equal((await usage.modelStats()).size, 0);
  ledger.job({ ...job, exam: undefined, id: 'ordinary' }, 'default');
  assert.equal(seen.length, 1);
  assert.ok((await ledger.report()).periods[0].groups.length > 0);
});

test('回环网关考试流水进月花费一次，周报和日常派单数不受影响', async t => {
  const home = temp(t), conf = path.join(home, 'conf');
  const f = require('../flow.js')({ HOME: home, CONF_DIR: conf, localControl: true, edition: 'loop' }, { noTimers: true });
  const gw = require('../platform/index.js').nodeGatewayDir(conf);
  fs.mkdirSync(gw, { recursive: true, mode: 0o700 });
  const row = { t: Date.now(), provider: 'p', model: 'm', runId: 'examjob', amount: 2.5, tokens: 1500 };
  fs.writeFileSync(path.join(gw, 'gateway-usage.jsonl'), JSON.stringify(row) + '\n', { mode: 0o600 });
  // 网关先写流水，Flow 要等整单结束才有 usage 记录。此时也不能给日常周报加一笔。
  f._t.jobs().push({ id: row.runId, status: 'running', exam: true });
  const live = await f.usage.summary(1);
  assert.ok(!live.weeks[0].gateway?.requests);
  assert.equal(live.months[0].total.cny, 2.5);
  f._t.jobs().pop();
  await f.usage.record({ kind: 'job', executor: 'opencode', model: 'vpsc/p/m', id: row.runId, exam: true, tok: { in: 1500 } });
  const { weeks, months } = await f.usage.summary(1);
  assert.equal(months[0].total.cny, 2.5);
  assert.equal(months[0].total.unknown, 0);
  assert.equal(months[0].jobs, 0);
  assert.equal(weeks[0].rows.length, 0);
  assert.ok(!weeks[0].gateway?.requests);
  f._t.saveNow();
});

const { register } = require('../exam-flow.js');
const { testWindow } = require('./fixtures/window.js');
test('回环重考登记短期未信任项目，保留原项目与同时添加的目录，等不到确认也撤销', async t => {
  const cwd = temp(t), cfg = { name: 'local-pc', enabled: true, projects: [{ id: 'mine' }] };
  const settings = { update: async (dir, patch) => Object.assign(cfg, patch(cfg)) };
  const options = { dir: cwd, cwd, node: 'local-pc', executor: 'codex', verify: 'npm test', settings,
    signal: new AbortController().signal, delay: async () => {}, describe: () => ({ online: true, projects: cfg.projects }) };
  const p = await register(options);
  const row = cfg.projects[1];
  assert.equal(row.id, p.id);
  assert.equal(row.trusted, undefined);
  assert.deepEqual(row.executors, ['codex']);
  assert.deepEqual(row.verify, ['npm test']);
  cfg.projects.push({ id: 'another' });
  await p.close();
  await assert.rejects(register({ ...options, describe: () => ({ online: false }) }), /没有确认/);
  assert.deepEqual(cfg.projects, [{ id: 'mine' }, { id: 'another' }]);
});

test('窗口签名绑定设置和建议编号，两种形态都拒绝未签名、篡改和重放，考场文件不可直写', async t => {
  for (const localControl of [false, true]) {
    const home = temp(t), conf = path.join(home, 'conf'), sign = testWindow(conf);
    const flow = require('../flow.js')({ HOME: home, CONF_DIR: conf, localControl, edition: localControl ? 'loop' : 'personal' },
      { noTimers: true, exam: { canGrade: async () => false } });
    const send = (b, src = 'client', route = '/flow/window-action') => flow.handle(route, 'POST', null, async () => b, src);
    const read = src => flow.handle('/flow/exam', 'GET', null, async () => ({}), src);
    assert.equal((await read('console'))[1].on, false);
    assert.equal((await read('client'))[0], 403);
    const raw = { action: 'exam', id: 'save', values: { on: true, weekday: 1, time: '12:15' } };
    assert.equal((await send(raw, 'console', '/flow/exam'))[0], 403);
    const forged = sign(raw);
    assert.equal((await send({ ...forged, values: { ...raw.values, weekday: 4 } }))[0], 403);
    const agree = sign({ action: 'exam', id: 'agree', values: { id: 'adviceA' } });
    assert.equal((await send({ ...agree, values: { id: 'adviceB' } }))[0], 403);
    const good = sign(raw);
    assert.equal((await send(good))[0], 200);
    assert.equal((await send(good))[0], 403);
    assert.equal((await read('console'))[1].weekday, 1);
    const quick = { action: 'exam', id: 'run', values: { mode: 'smoke' } };
    assert.equal((await send({ ...sign(quick), values: { mode: 'full' } }))[0], 403);
    assert.equal((await send(sign(quick)))[0], 200);
    await flow._t.exams.wait();
    assert.equal((await read('console'))[1].last.mode, 'smoke');
    assert.equal((await send(sign({ action: 'exam', id: 'run' })))[0], 200);
    await flow._t.exams.wait();
    assert.equal((await read('console'))[1].last.mode, 'full');
    assert.equal((await read('console'))[1].last.reason, room.CANNOT_GRADE);
    assert.throws(() => require('../window-proof.js').checkKeyWrite(conf, path.join(conf, 'exam'), 'state.json'), /重考/);
  }
});

test('真实账号排序扣预留后选 fit 的空闲号，重考才要求周剩余四成', async t => {
  const accounts = require('../flow-acct-cost.js')({
    file: path.join(temp(t), 'acct.json'), beat: () => {},
    getAi: () => ({
      list: async () => ({ accounts: ['low','busy','good','unknown'].map(slot => ({ slot, loggedIn: true })) }),
      quota: async (ex, slot) => ({ data: { five_hour: { percent: slot === 'busy' ? 99 : 0 },
        ...(slot !== 'unknown' && { weekly: { percent: slot === 'low' ? 61 : 60 } }) } }),
    }),
  });
  const j = { mode: 'write', executor: 'codex', model: 'm', pick: { level: 'heavy' }, exam: true };
  const selected = await accounts.select(j, { claim: true });
  assert.equal(selected.slot, 'good'); assert.equal(selected.weekLeft, 40);
  assert.equal((await accounts.select({ ...j })).slot, null);
  assert.ok((await accounts.select({ ...j, exam: false, account: 'low' })).slot);
  accounts.release(j);
});

function testVpsFactory(models = []) {
  // 只替换隔离探针与执行者。算补丁、分数、账号选择、建单、派单、结算和清理都跑正式代码。
  const file = require.resolve('../flow.js'), load = require('node:module').createRequire(file), mod = { exports: {} };
  const cp = require('node:child_process');
  const child = { ...cp, execFile(cmd, args, opts, cb) {
    assert.equal(path.basename(cmd), 'bwrap');
    assert.equal(args.at(-1), '/bin/true');
    cb(null, '');
  }, spawn(cmd, args, opts) {
    if (models.length && path.basename(cmd) === 'bwrap' && args.at(-1) === 'models')
      return cp.spawn(process.execPath, ['-e', 'require("node:fs").writeSync(1,process.argv[1])', models.join('\n')], opts);
    assert.equal(path.basename(cmd), 'git');
    return cp.spawn('git', args, { ...opts, env: { ...opts.env, PATH: process.env.PATH } });
  } };
  require('node:vm').compileFunction(fs.readFileSync(file, 'utf8'), ['require','module','__dirname','__filename'])(
    id => id === 'child_process' ? child : load(id), mod, path.dirname(file), file);
  return mod.exports;
}

test('重考经实际 Flow 创建、指定账号模型、收补丁并判分，不合入、不出队形建议、不能手动重做', { timeout: 30000 }, async t => {
  const { dir: home, repo, q, hide } = await history(t), conf = path.join(home, 'conf');
  const { parent, after } = await room.revisions(repo, q);
  const patch = Buffer.from(await git(repo, 'diff', '--binary', parent, after));
  const hash = require('node:crypto').createHash('sha256').update(patch).digest('hex');
  const input = { ...q, key: 'real-test', before: { 修好接口: 'fail', 原有用例: 'pass' } };
  fs.mkdirSync(path.join(home, '.local/bin'), { recursive: true });
  fs.writeFileSync(path.join(home, '.local/bin/codex'), '');
  fs.mkdirSync(path.join(home, '.codex'));
  fs.writeFileSync(path.join(home, '.codex/auth.json'), '{}');
  writeJson(path.join(home, '.codex/models_cache.json'), { models: [{ visibility: 'list', slug: 'gpt-exam', description: 'everyday' }] });
  const seen = [], ai = {
    list: async () => ({ accounts: [{ slot: 'default', loggedIn: true }] }),
    quota: async () => ({ data: { five_hour: { percent: 5 }, weekly: { percent: 25 } } }),
  };
  const flow = testVpsFactory()({ HOME: home, CONF_DIR: conf, getAi: () => ai }, {
    noTimers: true, offlineExecutors: true, exam: { repo, canGrade: async () => true, questions: () => [input],
      grade: (arena, question, diff) => room.grade(arena, question, diff, trusted) },
    runSpec: async spec => {
      const j = flow._t.jobs().find(x => x.id === spec.id);
      seen.push({ spec, cwd: j.cwd, hidden: fs.existsSync(path.join(j.cwd, hide)) });
      return { v: 1, id: j.id, attempt: 1, status: 'ok', answer: '完成', rounds: 1,
        verifies: [{ code: 1, out: '原有的验收没过' }], tok: { in: 200, out: 30, cached: 0 },
        patch: patch.toString('base64'), sha256: hash, files: [{ path: 'remote/api.js', st: 'M', add: 1, del: 1 }] };
    }
  });
  const runner = flow._t.exams;
  await runner.act({ id: 'save', values: { on: true, weekday: 0, time: '03:00' } });
  runner.start();
  await runner.wait();
  const report = (await runner.view()).last;
  assert.equal(report.graded, 1, JSON.stringify(report));
  const [{ spec, cwd, hidden }] = seen;
  assert.equal(hidden, false);
  assert.equal(spec.verify, 'npm test');
  assert.equal(spec.model, 'gpt-exam');
  assert.equal(spec.account, 'default');
  assert.equal(spec.retries, 0);
  assert.match(spec.prompt, /api\.add/);
  assert.doesNotMatch(spec.prompt, /修好接口|隐藏测试/);
  const [job] = flow._t.jobs();
  assert.equal(job.exam, true);
  assert.equal(job.status, 'done');
  assert.equal(job.sug, undefined);
  assert.equal(job.retryAt, undefined);
  assert.equal(fs.existsSync(cwd), false);
  assert.equal(fs.existsSync(path.join(conf, 'flow', job.id + '.patch')), false);
  const result = JSON.parse(fs.readFileSync(path.join(conf, 'exam/results.jsonl'), 'utf8'));
  assert.deepEqual([result.f2p, result.p2p, result.model], [1, 0, 'gpt-exam']);
  assert.deepEqual([result.touchedTests, result.diffLines], [false, 2]);
  assert.equal((await flow.ledger.jobRecord(job.id)).exam, true);
  assert.equal((await flow.usage.readAll()).filter(r => r.kind === 'job' && r.exam).length, 1);
  assert.equal((await flow.handle('/flow/action', 'POST', null, async () => ({ action: 'retry', id: job.id }), 'console'))[0], 403);
  fs.mkdirSync(path.join(repo, '.vpsc'));
  writeJson(path.join(repo, '.vpsc/redlines.json'), { version: 1,
    rules: [{ id: 'api', title: '接口', keywords: ['api.add'], impact: true }] });
  await assert.rejects(flow._t.create({ node: 'vps', cwd: repo, executor: 'codex', mode: 'write', account: 'default',
    model: 'gpt-exam', prompt: q.prompt, verify: room.VERIFY, level: 'light' }, { exam: report.id, temporaryVerify: true }),
  e => /影响面/.test(e.examSkip));
  assert.equal(flow._t.jobs().length, 1, '考试不能为影响面另派一张收费单');
  flow._t.saveNow();
});

// Windows 回环本来判不了分（exam.js 的 unavailable），这里的假 opencode 模型目录也只在 Linux 能读出来
test('实际 Flow 按量计入月账，整批达十元不派第三个模型，签名同意和退回都写回原配置', { timeout: 30000 }, async t => {
  const { dir: home, repo, q } = await history(t), conf = path.join(home, 'conf');
  const models = ['paid/alpha', 'paid/beta', 'paid/gamma'], seen = [];
  const sign = testWindow(conf), cfgFile = path.join(conf, 'flow/config.json');
  const autoModel = { tiers: { opencode: { light: models[0], mid: models[2] } } };
  const patch = Buffer.from(await git(repo, 'diff', '--binary', q.commit + '^', q.commit));
  const sha256 = require('node:crypto').createHash('sha256').update(patch).digest('hex');
  for (const name of ['.local/bin', '.local/share/opencode', 'conf/flow']) fs.mkdirSync(path.join(home, name), { recursive: true });
  fs.writeFileSync(path.join(home, '.local/bin/opencode'), '');
  writeJson(path.join(home, '.local/share/opencode/auth.json'), {});
  writeJson(cfgFile, { autoModel });
  writeJson(path.join(conf, 'flow/subs.json'), { usdCny: 5, prices: Object.fromEntries(models.map((id, i) => [id, [i ? 8 : 12, 20]])) });
  const input = { ...q, key: 'paid-test', before: { 修好接口: 'fail', 原有用例: 'pass' } };
  const flow = testVpsFactory(models)({ HOME: home, CONF_DIR: conf }, {
    noTimers: true, offlineExecutors: true, exam: { repo, canGrade: () => true, questions: () => [input],
      // VPS 版列模型要先过 bwrap 隔离，Windows 上没有这一步：Windows 直接给同一份目录，Linux 仍走正式列模型
      ...(process.platform === 'win32' && { catalog: async () => [{ executor: 'opencode', paid: true, models, defaults: { light: models[0], mid: models[2] } }] }),
      grade: (arena, question, diff) => room.grade(arena, question, diff, trusted) },
    runSpec: async spec => {
      seen.push(spec.model);
      return { v: 1, id: spec.id, attempt: 1, status: 'ok', answer: '完成', rounds: 1, verifies: [],
        patch: patch.toString('base64'), sha256, files: [{ path: 'remote/api.js', st: 'M', add: 1, del: 1 }],
        tok: { in: 100000, out: 0, cached: 0 } };
    },
  });
  const runner = flow._t.exams;
  try {
    await runner.act({ id: 'save', values: { on: true, weekday: 0, time: '03:00' } });
    runner.start(); await runner.wait();
    const { last, advice } = await runner.view();
    assert.equal(last.dispatched, 2, JSON.stringify(last));
    assert.deepEqual(seen, models.slice(0, 2));
    assert.equal(last.graded, 2);
    assert.equal(last.spent, 10);
    assert.equal(last.month, 10);
    assert.match(last.reason, /10 元/);
    const rows = (await flow.usage.readAll()).filter(r => r.kind === 'job');
    assert.equal(rows.length, 2);
    assert.ok(rows.every(r => r.exam && r.executor === 'opencode'));
    const month = (await flow.usage.summary()).months[0];
    assert.equal(month.jobs, 0);
    assert.equal(month.total.usd, 2);
    assert.equal(advice.from, models[0]);
    assert.equal(advice.to, models[1]);
    assert.deepEqual([advice.old.cost, advice.next.cost], [6, 4]);
    assert.deepEqual(readJson(cfgFile).autoModel, autoModel);
    const decide = (id, key) => flow.handle('/flow/window-action', 'POST', null,
      async () => sign({ action: 'exam', id, values: { id: key } }), 'client');
    const [code, view] = await decide('agree', advice.id);
    assert.equal(code, 200, view.error);
    assert.deepEqual(readJson(cfgFile).autoModel.tiers.opencode, { light: models[1], mid: models[2] });
    const backup = path.join(conf, 'exam/backups', view.rollback.id + '.json');
    assert.deepEqual(readJson(backup).previous, autoModel);
    assert.equal((await decide('undo', view.rollback.id))[0], 200);
    assert.deepEqual(readJson(cfgFile).autoModel, autoModel);
  } finally { runner.stop(); await runner.wait(); flow._t.saveNow(); }
});

test('两个设置页共用重考卡片，选择题面和原因转义、按钮绑定建议编号、重绘保留未保存的时间', async () => {
  const { fixture: windowFixture, source } = require('./helpers/loop-window.js');
  const html = source('index.html').match(/<fieldset id="exam-panel"[\s\S]*?<\/fieldset>/)[0];
  const requests = [], events = {};
  let state = { on: false, time: '03:00', weekday: 0 };
  const h = windowFixture({ AI: {}, ACTS: {}, api: async () => ({}), nodeApi: async () => ({}),
    vps: async (path, options) => {
      if (path !== '/flow/exam') return {};
      const body = options?.body;
      if (body) {
        assert.equal(options.method, 'POST');
        assert.equal(body.action, 'exam');
        requests.push(structuredClone(body));
        if (body.id === 'save') state = { ...state, ...body.values };
      }
      return state;
    } });
  for (const [, id] of html.matchAll(/id="([^"]+)"/g)) h.add(id);
  for (const [, key] of html.matchAll(/data-exam="([^"]+)"/g)) h.add('[data-exam="' + key + '"]');
  const get = id => h.elements.get(id), panel = get('exam-panel');
  panel.querySelector = h.ctx.document.querySelector;
  panel.addEventListener = (ev, cb) => { events[ev] = cb; };
  const press = async key => {
    events.click({ target: { closest: () => ({ dataset: { exam: key } }) } });
    await new Promise(resolve => setImmediate(resolve));
  };
  h.ctx.S.page = 'settings';
  h.part('app.js', 'window.examPanel =', 'const feishuPanel =');
  await h.ctx.examSettings();
  assert.equal(get('exam-time').value, '03:00');
  assert.equal(get('[data-exam="run"]').disabled, true);
  const quick = get('[data-exam="smoke"]');
  assert.equal(quick.disabled, true);
  get('exam-on').checked = true;
  get('exam-time').value = '18:20';
  get('exam-day').value = '4';
  events.input();
  await h.ctx.examSettings();
  assert.equal(get('exam-time').value, '18:20');
  await press('save');
  assert.deepEqual(requests[0].values, { on: true, weekday: 4, time: '18:20' });
  assert.equal(get('[data-exam="run"]').disabled, false);
  assert.equal(quick.disabled, false);
  await press('run');
  await press('smoke');
  assert.deepEqual(requests[1], { action: 'exam', id: 'run', values: {} });
  assert.deepEqual(requests[2], { action: 'exam', id: 'run', values: { mode: 'smoke' } });
  state = { ...state, running: true };
  await h.ctx.examSettings();
  assert.equal(quick.disabled, true);
  const data = { id: 'a1', executor: 'opencode', level: 'mid', from: 'a', to: '<input>', old: full, next: full, pairs: 2, batches: 1 };
  state = { ...state, running: false, alerts: ['疑似降智 <input>'], advice: data,
    rollback: { ...data, id: 'u1' }, last: { started: start, spent: 3.2, skipped: { model: '<error>' } } };
  await h.ctx.examSettings();
  assert.match(get('exam-alerts').innerHTML, /疑似降智 &lt;input&gt;/);
  assert.doesNotMatch(get('exam-alerts').innerHTML, /<input>|<button/);
  assert.match(get('exam-advice').innerHTML, /同意.*先不改/);
  assert.match(get('exam-advice').innerHTML, /&lt;input&gt;/);
  assert.doesNotMatch(get('exam-last').innerHTML, /<error>/);
  assert.match(get('exam-undo').innerHTML, /一键退回/);
  for (const key of ['dismiss', 'agree', 'undo']) await press(key);
  assert.deepEqual(requests.slice(3).map(r => [r.id, r.values.id]), [['dismiss','a1'], ['agree','a1'], ['undo','u1']]);
  state.alerts = [];
  await h.ctx.examSettings();
  assert.equal(get('exam-alerts').innerHTML, '');
  events.input();
  assert.equal(quick.disabled, true);
  const page = h.add('page-settings'), seen = [];
  h.add('lps-exam', { append: x => seen.push(x) });
  h.part('app.js', 'function renderUpdate(', '// ---------------------------------------------------------------- 连接状态');
  const { setPaint } = h.load('pages', 'setPaint');
  setPaint();
  assert.match(page.innerHTML, /选模型建议/);
  assert.equal(seen[0], panel);
  h.ctx.LoopPhone = true;
  setPaint();
  assert.doesNotMatch(page.innerHTML, /lps-exam/);
});

test('快单在首次检查前写了用量也只计一次，交卷后才达上限仍可判分，余单不再派', async t => {
  const f = fixture(t);
  const dispatch = f.opts.dispatch;
  f.opts.dispatch = async spec => {
    const j = await dispatch(spec);
    j.tok.in = 10e6;
    f.rows.push({ t: start, id: j.id, kind: 'job', executor: spec.executor, model: spec.model, exam: true, tok: j.tok });
    return j;
  };
  f.restart();
  await f.enable();
  const last = await f.run();
  assert.equal(last.month, 10);
  assert.equal(last.spent, 10);
  assert.match(last.reason, /10 元/);
  assert.deepEqual(f.graded, ['j1']);
  assert.equal(f.jobs.length, 1);
  assert.equal(f.cancelled.length, 0);
  assert.equal(f.results()[0].cost, 10);
  assert.equal((await f.run()).month, 20);
});

test('月额度用完仍可派空闲的订阅号，建单复查不通过只跳过这一家', async t => {
  const f = fixture(t);
  f.rows.push({ t: start, id: 'prev', kind: 'job', executor: 'opencode', model: 'old', cost: 299 });
  f.list.push({ executor: 'codex', models: ['one', 'two'] }, { executor: 'agy', models: ['three'] });
  const dispatch = f.opts.dispatch;
  f.opts.dispatch = async spec => {
    if (spec.executor === 'codex') throw Object.assign(Error('预留后不够'), { examSkip: '周剩余复查低于 40%' });
    return dispatch(spec);
  };
  f.restart();
  await f.enable();
  const last = await f.run();
  assert.match(last.skipped.opencode, /300 元/);
  assert.match(last.skipped.codex, /低于 40%/);
  assert.deepEqual(f.results().map(r => r.executor), ['opencode', 'agy']);
  assert.equal(f.disposed.length, 3);
});

test('关开关中断正在重考的单，记录已发生的费用，不派余单也不判分', async t => {
  const f = fixture(t);
  const dispatch = f.opts.dispatch, delay = f.opts.delay;
  f.opts.dispatch = async spec => {
    const j = await dispatch(spec);
    j.status = 'running'; delete j.endedAt;
    return j;
  };
  f.opts.delay = async ms => {
    await delay(ms);
    if (f.cfg.exam.on) await f.enable(false);
  };
  f.restart();
  await f.enable();
  const last = await f.run();
  assert.equal(last.spent, 1);
  assert.equal(f.cancelled.length, 1);
  assert.equal(last.dispatched, 1);
  assert.match(last.reason, /已关闭/);
  assert.ok(!fs.existsSync(path.join(f.dir, 'results.jsonl')));
  assert.equal(f.disposed.length, 1);
});

test('不完整的上次成绩不会吞掉新成绩，建议二次核验挡住撤下的模型和另一窗口刚拒绝的建议', async t => {
  const f = fixture(t);
  await f.enable();
  fs.writeFileSync(path.join(f.dir, 'results.jsonl'), '{"batch":"partial');
  await f.run();
  const item = (await f.app.view()).advice;
  assert.equal(item.to, 'new');
  f.list[0].models = ['old'];
  await assert.rejects(f.app.act({ id: 'agree', values: { id: item.id } }), /已失效/);
  f.list[0].models.push('new');
  const api = advice(f.opts);
  api.decide('dismiss', item.id, item, f.list);
  assert.throws(() => api.decide('agree', item.id, item, f.list), /已失效/);
  assert.equal(f.cfg.autoModel.tiers.opencode.light, 'old');
  assert.ok(!fs.existsSync(path.join(f.dir, 'backups')));
});

test('服务重启撤销等开跑的重考单，只收回自己登记的考场、执行镜像和补丁，关闭开关也清理', async t => {
  const home = temp(t), conf = path.join(home, 'conf');
  const batch = require('node:crypto').randomUUID();
  const dir = path.join(conf, 'exam'), run = path.join(dir, 'runs', batch);
  const tmp = path.join(home, 'vpsc-exam-' + batch), keep = path.join(home, 'vpsc-exam-keep');
  const flowDir = path.join(conf, 'flow');
  for (const file of [flowDir, run, tmp, keep]) fs.mkdirSync(file, { recursive: true });
  writeJson(path.join(dir, 'state.json'), { pending: { id: batch, started: start, spent: 2, progress: '上一题' },
    charges: { paidjob: { cost: 2, month: '2026-12' } } });
  writeJson(path.join(flowDir, 'subs.json'), { prices: { m: [2, 1] }, usdCny: 1 });
  writeJson(path.join(tmp, '.exam.json'), { batch });
  const job = { id: 'oldjob', node: 'worker', project: 'exam', executor: 'codex', mode: 'write',
    status: 'awaiting-start', exam: true, examBatch: batch, createdAt: start, model: 'm', log: '' };
  const paid = { ...job, id: 'paidjob', node: 'vps', executor: 'opencode', status: 'running', tok: { in: 2e6 } };
  writeJson(path.join(flowDir, 'jobs.json'), [job, paid]);
  fs.writeFileSync(path.join(flowDir, 'oldjob.patch'), '残留');
  const f = require('../flow.js')({ HOME: home, CONF_DIR: conf }, { noTimers: true, offlineExecutors: true });
  const runner = f._t.exams;
  assert.equal(f._t.jobs()[0].status, 'cancelled');
  await runner.tick();
  const view = await runner.view();
  assert.equal(view.on, false);
  assert.match(view.last.reason, /服务重启/);
  assert.equal(view.last.spent, 4);
  assert.equal(readJson(path.join(dir, 'state.json')).charges.paidjob.cost, 4);
  assert.equal((await f.ledger.jobRecord(job.id)).exam, true);
  assert.equal(readJson(path.join(dir, 'state.json')).pending, undefined);
  for (const file of [run, tmp, path.join(flowDir, 'oldjob.patch')]) assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(keep), true);
  f._t.saveNow();
});

test('重考单被节点领走后失联直接取消，迟到的答案不能当下一次重考', async t => {
  const home = temp(t), conf = path.join(home, 'conf'), sign = testWindow(conf);
  let at = Date.now();
  t.mock.method(Date, 'now', () => at);
  const flow = require('../flow.js')({ HOME: home, CONF_DIR: conf }, { noTimers: true, offlineExecutors: true });
  const reg = await flow.handle('/flow/nodes', 'POST', new URLSearchParams(),
    () => sign({ id: 'worker', name: 'worker', action: 'add' }), 'console');
  assert.equal(reg[0], 200);
  const post = (p, body) => flow.nodes.handle('worker', '/node/' + p, body);
  const hello = { v: 1, node: 'worker', platform: 'linux', version: 'fake', concurrency: 1, requiresApproval: false,
    projects: [{ id: 'demo', path: '/display-only', label: '临时项目' }], executors: [{ id: 'opencode' }] };
  await post('hello', hello);
  const j = await flow._t.create({ node: 'worker', project: 'demo', executor: 'opencode', model: 'provider/model',
    mode: 'write', prompt: '小题', verify: 'npm test', retries: 0, batch: false }, { exam: 'batch', temporaryVerify: true });
  const poll = { v: 1, running: [] };
  assert.equal((await post('poll', poll)).jobs[0].id, j.id);
  at += 90001;
  await flow.nodes.tick();
  assert.equal(j.status, 'cancelled');
  assert.equal(j.cancelled, true);
  await post('hello', hello);
  assert.equal((await post('poll', poll)).jobs.length, 0);
  await assert.rejects(post('result', { v: 1, id: j.id, attempt: 1, status: 'ok', answer: '迟到', rounds: 1, verifies: [], files: [] }), { status: 409 });
  flow._t.saveNow();
});

test('同意的具体网关模型在选模表和下一次自动派单中均生效，撤下路由不越权，退回恢复原档', async t => {
  const f = fixture(t);
  const executor = 'opencode', from = 'paid/normal', to = 'vpsc/p/fast';
  const catalog = [{ executor, models: [from, to] }];
  const api = advice(f.opts);
  const routes = new Map([['group/light', {}], ['group/heavy', {}], ['p/fast', {}]]);
  const models = async () => ({ list: [{ id: from }] });
  const picker = require('../flow-model.js')({ models, getCfg: () => f.cfg, gatewayRoutes: () => routes });
  const pick = async level => (await picker.pick({ executor, level, mode: 'write' })).model;
  f.cfg.autoModel.tiers[executor] = { light: from };
  for (const [level, slot] of [['light', 'tiers'], ['heavy', 'top']]) {
    if (slot === 'top') f.cfg.autoModel.top = { [executor]: { model: from, effort: 'high' } };
    const id = 'v' + level;
    api.decide('agree', id, { id, slot, executor, level, from, to }, catalog);
    assert.equal(api.rollback().slot, slot);
    const table = await picker.table(executor, '');
    assert.equal((slot === 'top' ? table.top : table[level]).model, to);
    assert.equal(await pick(level), to);
    routes.delete('p/fast');
    assert.notEqual(await pick(level), to);
    routes.set('p/fast', {});
    api.decide('undo', api.rollback().id);
    assert.equal(await pick(level), from);
  }
});

test('回环用同机额度、在登记窗口确认开跑，真实节点协议收补丁并撤掉临时项目，等确认时额度下降跳过', { timeout: 40000 }, async t => {
  const { repo, dir: home, q, hide } = await history(t);
  const conf = path.join(home, 'conf'), node = 'local-pc', sign = testWindow(conf);
  const settings = require('../../local/node-config.js'), proto = require('../node-proto.js');
  const cfg = { ...settings.defaults(conf), enabled: true, name: node };
  settings.save(conf, cfg);
  const diff = Buffer.from(await git(repo, 'diff', '--binary', q.commit + '^', q.commit));
  const hash = require('node:crypto').createHash('sha256').update(diff).digest('hex');
  let weeklyUsed = 60;
  const ai = { list: async () => ({ accounts: [{ slot: 'default', loggedIn: true }] }),
    quota: async () => ({ data: { five_hour: { percent: 25 }, weekly: { percent: weeklyUsed } } }) };
  const flow = require('../flow.js')({ HOME: home, CONF_DIR: conf, getAi: () => ai, edition: 'loop', localControl: true },
    { noTimers: true, offlineExecutors: true, exam: {
      repo, canGrade: async () => true,
      questions: () => [{ ...q, key: 'loop', before: { 修好接口: 'fail', 原有用例: 'pass' } }],
      grade: (arena, question, patch) => room.grade(arena, question, patch, trusted),
    } });
  const runner = flow._t.exams;
  const control = (path, b) => flow.handle(path, 'POST', new URLSearchParams(), async () => sign(b), 'console');
  const post = (path, data) => flow.nodes.handle(node, '/node/' + path, data);
  // 回环节点不把 accounts 发给控制面，额度在本机另查。
  const hello = projects => post('hello', { v: 1, node, version: 'fake', platform: 'linux', accountSlots: true, concurrency: 1,
    requiresApproval: true, projects, executors: [{ id: 'codex', models: ['gpt-loop'] }] });
  const waitFor = async fn => {
    const end = Date.now() + 12000;
    while (Date.now() < end) {
      const current = fn();
      if (current) return current;
      if (!(await runner.view()).running) break;
      await require('node:timers/promises').setTimeout(10);
    }
    assert.fail(JSON.stringify((await runner.view()).last));
  };
  await flow.nodes.register(sign({ action: 'add', id: node, name: node }));
  await hello([]);
  await runner.act({ id: 'save', values: { on: true, weekday: 0, time: '03:00' } });
  try {
    runner.start();
    const project = await waitFor(() => settings.read(conf).projects[0]);
    assert.equal(project.trusted, undefined);
    assert.equal(fs.existsSync(path.join(project.path, hide)), false);
    await hello([settings.helloProject(project, () => false)]);
    const j = await waitFor(() => flow._t.jobs().find(x => x.status === 'awaiting-start'));
    assert.equal(j.node, node);
    assert.equal(j.useAcc, 'default');
    const reply = await control('/flow/action', { action: 'node-approve', id: j.id, specHash: proto.specHash(flow._t.makeSpec(j)) });
    assert.equal(reply[0], 200, reply[1].error);
    const [spec] = (await post('poll', { v: 1, running: [] })).jobs;
    assert.equal(spec.verify, 'npm test');
    assert.equal(spec.model, 'gpt-loop');
    assert.equal(spec.project, project.id);
    assert.equal(spec.accountSlot, 'default');
    await post('result', { v: 1, id: spec.id, attempt: spec.attempt, status: 'ok', rounds: 1, answer: '完成', verifies: [],
      files: [{ st: 'M', path: 'remote/api.js', add: 1, del: 1, bin: false }], patch: diff.toString('base64'), sha256: hash });
    await runner.wait();
    const last = (await runner.view()).last;
    assert.equal(last.graded, 1, JSON.stringify(last));
    assert.equal(fs.existsSync(project.path), false);
    assert.deepEqual(settings.read(conf).projects, []);
    assert.equal(JSON.parse(fs.readFileSync(path.join(conf, 'exam/results.jsonl'))).f2p, 1);

    runner.start();
    const another = await waitFor(() => settings.read(conf).projects[0]);
    await hello([settings.helloProject(another, () => false)]);
    const held = await waitFor(() => flow._t.jobs().find(x => x.status === 'awaiting-start'));
    weeklyUsed = 61;
    const declined = await control('/flow/action', { action: 'node-approve', id: held.id, specHash: proto.specHash(flow._t.makeSpec(held)) });
    assert.equal(declined[0], 409);
    await runner.wait();
    const stopped = (await runner.view()).last;
    assert.match(stopped.skipped.codex, /40%/);
    assert.equal(stopped.graded, 0);
    assert.equal(held.startedAt, undefined);
    assert.deepEqual(settings.read(conf).projects, []);
  } finally {
    runner.stop(); await runner.wait(); flow._t.saveNow();
  }
});

test('筛题拒绝无父提交、未核清的题和安全题，缺 Git 历史时不能拿当前版本冒充', async t => {
  const { repo, q, dir, hide } = await history(t);
  // 每道题的文件与档位已分别校验。标题和改动路径在这里相同，合并检查题面，避免重复查同一棵树。
  const prompts = room.questions(path.join(__dirname, '../../tools/exam')).map(item => item.prompt);
  await assert.doesNotReject(room.revisions(repo, { ...q, prompt: prompts.join('\n') }), '题面触发安全过滤');
  const parent = (await git(repo, 'rev-parse', 'HEAD^')).trim();
  await assert.rejects(room.screen(repo, { ...q, commit: parent }), /父提交.*git rev-parse.*128.*缺提交或父提交/);
  await assert.rejects(room.screen(repo, { ...q, commit: 'f'.repeat(40) }), /候选提交.*git rev-parse.*128/);
  await git(repo, 'commit', '-qm', '调整沙箱隔离', '--allow-empty');
  const commit = (await git(repo, 'rev-parse', 'HEAD')).trim();
  await assert.rejects(room.screen(repo, { ...q, commit }), /安全类题/);
  await assert.rejects(room.revisions(repo, { ...q, prompt: '修改低权限用户的行为' }), /安全类题/);
  fs.writeFileSync(path.join(repo, 'remote/test/gate.test.js'), '/* 规则 */');
  await git(repo, 'add', '.');
  await git(repo, 'commit', '-qm', '补充边界回归');
  await assert.rejects(room.revisions(repo, { ...q, commit: (await git(repo, 'rev-parse', 'HEAD')).trim() }), /安全类题/);
  fs.writeFileSync(path.join(repo, 'remote/window-proof.js'), '/* 窗口 */');
  await git(repo, 'add', 'remote/window-proof.js');
  await git(repo, 'commit', '-qm', '调整窗口');
  await assert.rejects(room.revisions(repo, { ...q, commit: (await git(repo, 'rev-parse', 'HEAD')).trim() }), /安全类题/);
  writeJson(path.join(dir, 'questions.json'), [{ ...q, hidden: [hide], level: 'mid', commit: '0eb2ad9' }]);
  assert.throws(() => room.questions(dir), /未核清/);
  const f = fixture(t, { repo, questions: undefined });
  await f.enable();
  const report = await f.run();
  assert.match(report.reason, /各三遍/);
  assert.equal(report.dispatched, 0);
  assert.match(report.skipped['0537469'], /缺提交或父提交/);
});

test('价目中有套餐和免费网关不扣按量月限，估价不能覆盖用户较低的每单上限', async t => {
  const f = fixture(t), dir = f.home;
  const rows = [{ runId: 'plan', provider: 'a', amount: null, points: 2 }, { runId: 'free', provider: 'b', amount: null },
    { runId: 'paid', provider: 'c', amount: 9.5 }, { runId: 'paid', provider: 'c', amount: 0.5 }];
  fs.writeFileSync(path.join(dir, 'gateway-usage.jsonl'), rows.map(r => JSON.stringify({ t: start, ...r }) + '\n').join(''), { mode: 0o600 });
  const book = { ...f.book, unmetered: new Set(['b']) };
  const readUsage = () => ['plan', 'free', 'paid'].map(id => ({ id, t: start, executor: 'opencode',
    kind: 'job', model: 'vpsc/group/mid', tok: { in: 1e6 } }));
  assert.deepEqual(await budget.monthly({ dir, book, now: start, active: 'paid', readUsage }),
    { total: 0, activeCost: 10, unknown: false });
  const { gatewayPolicy } = require('../flow-gateway.js');
  const policy = (amount, exam = true) => gatewayPolicy({ budget: { amount }, exam }, { gatewayAmount: { light: 2 } }, 'light');
  assert.equal(policy(10).amountBudget, 2);
  assert.equal(policy(1).amountBudget, 1);
  assert.equal(policy(10, false).amountBudget, 10);
  assert.equal(budget.estimate({ tok: { cacheWrite: 1e6 } }, [1, 4, 2, 3]), 3);
});

test('一份补丁无法判分不写虚假成绩，花费照计，下一份继续', async t => {
  const f = fixture(t, { patch: j => {
    if (j.model === 'old') throw Error('考试补丁摘要不符');
    return 'other';
  } });
  await f.enable();
  const last = await f.run();
  assert.match(last.skipped['123abcd/opencode/old'], /补丁摘要/);
  assert.equal(last.spent, 1.5);
  assert.equal(last.dispatched, 2);
  assert.deepEqual(f.results().map(r => r.model), ['new']);
  assert.equal((await f.app.view()).advice, null);
});

test('备份失败时不写配置，连续同意不同档可以按相反顺序逐次退回', async t => {
  const f = fixture(t);
  const auto = f.cfg.autoModel;
  auto.tiers.opencode.mid = 'old';
  const item = { id: 'a1', executor: 'opencode', level: 'light', slot: 'tiers', from: 'old', to: 'new' };
  fs.mkdirSync(f.dir);
  fs.writeFileSync(path.join(f.dir, 'backups'), '占位');
  const api = advice(f.opts);
  assert.throws(() => api.decide('agree', item.id, item, f.list));
  assert.equal(f.writes.length, 0);
  fs.renameSync(path.join(f.dir, 'backups'), path.join(f.dir, 'old-file'));
  api.decide('agree', item.id, item, f.list);
  const first = api.rollback().id;
  api.decide('agree', 'a2', { ...item, id: 'a2', level: 'mid' }, f.list);
  assert.deepEqual(f.cfg.autoModel.tiers.opencode, { light: 'new', mid: 'new' });
  api.decide('undo', api.rollback().id);
  assert.deepEqual(f.cfg.autoModel.tiers.opencode, { light: 'new', mid: 'old' });
  assert.equal(api.rollback().id, first);
  api.decide('undo', first);
  assert.deepEqual(f.cfg.autoModel, auto);
  assert.equal(api.rollback(), null);
});
