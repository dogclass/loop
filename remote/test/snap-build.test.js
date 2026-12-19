'use strict';
// 存底不卡对话 J2 + D：按工程类型排引擎缓存、首次存底分批可续、同一文件夹同时只建一份
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const pm = require('../../local/project-map.js');
const sb = require('../../local/snap-build.js');
const { gitBinary } = require('../../local/node-config.js');

function temp(t) {
  const base = process.env.VPSC_TEST_TMP || (process.platform === 'win32' ? os.homedir() : os.tmpdir());
  fs.mkdirSync(base, { recursive: true });
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(base, 'snap-build-')));
  t.after(() => fs.rmSync(d, { recursive: true, force: true, maxRetries: 5 }));
  return d;
}
function put(root, rel, body = rel) {
  const f = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, body);
}
const git = (cwd, args) => execFileSync(gitBinary(), ['-c', 'core.quotepath=false', '-c', 'core.fsmonitor=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const gitAsync = async (cwd, args) => git(cwd, args);
function repo(root) { fs.mkdirSync(root, { recursive: true }); git(root, ['init', '-q']); git(root, ['config', 'gc.auto', '0']); }
const tracked = root => git(root, ['ls-files', '-z']).split('\0').filter(Boolean).sort();

function unity(root) {
  put(root, 'ProjectSettings/ProjectVersion.txt', 'm_EditorVersion: 2022.3.1f1\n');
  put(root, 'Assets/Player.cs', 'class Player {}');
  put(root, 'Packages/manifest.json', '{}');
  for (const d of ['Library', 'Temp', 'Logs', 'UserSettings', 'Obj']) put(root, d + '/cache.bin', 'x');
}

test('engineExcludes：只在认出标志文件时排，Unity / Unreal / Godot / Rust / .NET 各排各的；子目录一层也认', t => {
  const base = temp(t);
  const u = path.join(base, 'u'); unity(u);
  assert.deepEqual(pm.engineExcludes(u), ['Library', 'Temp', 'Obj', 'Logs', 'UserSettings']);
  const ue = path.join(base, 'ue'); put(ue, 'Game.uproject', '{}');
  assert.deepEqual(pm.engineExcludes(ue), ['Intermediate', 'Saved', 'DerivedDataCache', 'Binaries']);
  const gd = path.join(base, 'gd'); put(gd, 'project.godot', '');
  assert.deepEqual(pm.engineExcludes(gd), ['.godot', '.import']);
  const rs = path.join(base, 'rs'); put(rs, 'Cargo.toml', '');
  assert.deepEqual(pm.engineExcludes(rs), ['target']);
  const cs = path.join(base, 'cs'); put(cs, 'App.csproj', '');
  assert.deepEqual(pm.engineExcludes(cs), ['bin', 'obj']);
  // 没有标志文件：同名目录不排（不猜）
  const plain = path.join(base, 'plain'); put(plain, 'Library/书单.txt'); put(plain, 'target/x.txt');
  assert.deepEqual(pm.engineExcludes(plain), []);
  // 一个文件夹里放着几个工程：往下看一层
  const ws = path.join(base, 'ws'); unity(path.join(ws, '小游戏')); put(ws, '说明.txt');
  assert.deepEqual(pm.engineExcludes(ws), ['小游戏/Library', '小游戏/Temp', '小游戏/Obj', '小游戏/Logs', '小游戏/UserSettings']);
  // 工程本身不拆子项目；遍历时引擎缓存不算进存底的文件数
  return pm.walkFolder(u, { describe: false, scan: true }).then(async w => {
    assert.equal(w.scan.files, 3);
    const p = await pm.walkFolder(plain, { describe: false, scan: true });
    assert.equal(p.scan.files, 2);
    assert.equal(await pm.build(u), null);
  });
});

test('buildFirst：分批 git add（每批写一次索引），进度单调、最后 done = total；引擎缓存不进存底，没有标志文件的同名目录照存', async t => {
  const base = temp(t);
  const root = path.join(base, '工程'); repo(root); unity(root);
  for (let i = 0; i < 10; i++) put(root, `Assets/s${i}.cs`, 'x' + i);
  put(root, 'Assets/[奇怪]名字.txt', '字面匹配');
  const calls = [], seen = [];
  const run = async args => { calls.push(args); return git(root, args); };
  const r = await sb.buildFirst({ root, run, batch: 4, onProgress: p => seen.push(p) });
  assert.equal(r.files, 14);
  assert.equal(r.resumed, false);
  assert.equal(calls.filter(a => a.includes('add')).length, 4, '14 个文件每批 4 个：4 批');
  const adds = seen.filter(p => p.phase === 'add').map(p => p.done);
  assert.deepEqual(adds, [...adds].sort((a, b) => a - b), '进度单调增加');
  assert.deepEqual(seen.at(-1), { done: 14, total: 14, phase: 'done' });
  const files = tracked(root);
  assert.ok(files.includes('Assets/[奇怪]名字.txt'));
  assert.ok(!files.some(f => /^(Library|Temp|Logs|UserSettings|Obj)\//.test(f)), '引擎缓存不进存底');
  assert.match(fs.readFileSync(path.join(root, '.git', 'info', 'exclude'), 'utf8'), /^\/Library\/$/m);
  const commit = calls.find(a => a.includes('commit'));
  assert.deepEqual(commit.slice(0, 4), sb.NO_GC);
  // 已经有提交：再调直接返回，不再加
  const again = await sb.buildFirst({ root, run });
  assert.equal(again.already, true);
  // 不是 Unity 工程：叫 Library 的目录照常存
  const plain = path.join(base, '书房'); repo(plain); put(plain, 'Library/书单.txt'); put(plain, 'a.txt');
  await sb.buildFirst({ root: plain, run: async a => git(plain, a) });
  assert.deepEqual(tracked(plain), ['Library/书单.txt', 'a.txt']);
});

test('buildFirst：中途中止留下已加的批次，再调从断点接着存，不重加已存的；最后的文件集合跟一次存完一样', async t => {
  const base = temp(t);
  const make = name => { const r = path.join(base, name); repo(r); for (let i = 0; i < 20; i++) put(r, `d${i % 3}/f${i}.txt`, 'v' + i); return r; };
  const once = make('一次'), twice = make('两次');
  await sb.buildFirst({ root: once, run: async a => git(once, a), batch: 5 });
  const ac = new AbortController();
  let adds = 0;
  const run = async a => {
    if (a.includes('add') && !a.includes('-u')) { adds++; if (adds === 3) { ac.abort(); throw Error('已取消'); } }
    return git(twice, a);
  };
  await assert.rejects(sb.buildFirst({ root: twice, run, signal: ac.signal, batch: 5 }));
  assert.equal(tracked(twice).length, 10, '前两批已写进索引');
  assert.throws(() => git(twice, ['rev-parse', '-q', '--verify', 'HEAD']), '还没提交');
  // 停下的这段时间改了一个已加进索引的文件、删了一个
  const first = tracked(twice);
  put(twice, first[0], '改过');
  const gone = first[1]; fs.rmSync(path.join(twice, ...gone.split('/')));
  put(once, first[0], '改过'); fs.rmSync(path.join(once, ...gone.split('/')));
  git(once, ['add', '-A']); git(once, ['-c', 'user.name=x', '-c', 'user.email=x@x', 'commit', '-qm', 'x']);
  const calls = [];
  const r = await sb.buildFirst({ root: twice, run: async a => { calls.push(a); return git(twice, a); }, batch: 5 });
  assert.equal(r.resumed, true);
  assert.equal(calls.filter(a => a.some(x => x.startsWith('--pathspec-from-file='))).length, 2, '只加剩下的 10 个：2 批');
  assert.deepEqual(tracked(twice), tracked(once));
  assert.equal(git(twice, ['rev-parse', 'HEAD^{tree}']).trim(), git(once, ['rev-parse', 'HEAD^{tree}']).trim(), '内容逐字一致');
});

test('buildFirst：一批里有文件刚被删掉，去掉它再加，不让整批失败', async t => {
  const root = path.join(temp(t), 'x'); repo(root);
  for (let i = 0; i < 6; i++) put(root, `f${i}.txt`);
  let first = true;
  const run = async a => {
    if (first && a.some(x => x.startsWith('--pathspec-from-file='))) { first = false; fs.rmSync(path.join(root, 'f2.txt')); }
    return git(root, a);
  };
  await sb.buildFirst({ root, run });
  assert.deepEqual(tracked(root), ['f0.txt', 'f1.txt', 'f3.txt', 'f4.txt', 'f5.txt']);
});

test('once / prebuild：同一个文件夹同时只跑一份，后来的等前一个；嵌套调用不自己等自己；等的时候中止立刻返回', async t => {
  const root = path.join(temp(t), '预存'); repo(root);
  for (let i = 0; i < 8; i++) put(root, `f${i}.txt`);
  let live = 0, worst = 0, adds = 0;
  const run = async a => {
    live++; worst = Math.max(worst, live);
    try { for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r)); if (a.some(x => x.startsWith('--pathspec-from-file='))) adds++; return git(root, a); } finally { live--; }
  };
  const seen = [];
  const a = sb.prebuild({ root, run, batch: 2, onProgress: p => seen.push(p) });
  assert.equal(sb.busy(root), true);
  const b = sb.prebuild({ root: root + path.sep, run, batch: 2 });
  const [ra, rb] = await Promise.all([a, b]);
  assert.equal(worst, 1, 'Git 不会两份同时跑');
  assert.equal(ra.files, 8);
  assert.equal(rb.already, true, '后来的等前一个存完，直接用');
  assert.equal(adds, 4);
  assert.equal(sb.progressOf(root), null);
  await new Promise(r => setImmediate(r));
  assert.equal(sb.busy(root), false);
  // 嵌套：外层拿着锁，里面再要同一把锁不会死等
  assert.equal(await sb.once(root, () => sb.once(root, async () => 'ok')), 'ok');
  // 等前一个的时候被中止：立刻返回，不等前一个
  let release;
  const slow = sb.once(root, () => new Promise(r => { release = r; }));
  const ac = new AbortController();
  const waiting = sb.once(root, async () => 'never', { signal: ac.signal });
  const third = sb.once(root, async () => 'third');
  ac.abort();
  await assert.rejects(waiting, { name: 'AbortError' });
  let thirdDone = false; third.then(() => { thirdDone = true; });
  for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r)); // 让出几轮事件循环，第三个仍不该开始
  assert.equal(thirdDone, false, '中止的那个不放行后面的：还得等第一个');
  release('x');
  assert.equal(await slow, 'x');
  assert.equal(await third, 'third');
});

test('ensureRepo：建到一半先放在 .loop-building，文件夹里没有半截 .git；中止后再派从断点接着存，建完改名成 .git', async t => {
  const work = require('../../local/node-work.js');
  const base = temp(t);
  const root = path.join(base, '游戏'), state = path.join(base, 'state');
  fs.mkdirSync(state, { recursive: true });
  unity(root);
  for (let i = 0; i < 12; i++) put(root, `Assets/a${i}.cs`, 'c' + i);
  const ac = new AbortController();
  let adds = 0;
  const run = (cwd, args, o) => {
    if (args.some(x => x.startsWith('--pathspec-from-file=')) && ++adds === 2) ac.abort();
    return work.git(cwd, args, o);
  };
  // 每批 5000 个太大，测不出分批：改 buildFirst 的默认批次
  const real = sb.buildFirst;
  t.mock.method(sb, 'buildFirst', o => real({ ...o, batch: 4 }));
  await assert.rejects(work.ensureRepo({ path: root }, state, undefined, ac.signal, { run }), /中途停了/);
  assert.ok(!fs.existsSync(path.join(root, '.git')), '没建完不出现 .git');
  assert.ok(sb.isBuilding(root), '留着没建完的，下次接着存');
  const logs = [], seen = [];
  assert.equal(await work.ensureRepo({ path: root }, state, s => logs.push(s), undefined, { onProgress: p => seen.push(p) }), root);
  assert.match(logs[0], /接着往下存/);
  assert.ok(fs.existsSync(path.join(root, '.git')));
  assert.ok(!fs.existsSync(path.join(root, pm.BUILDING)), '建完收拾干净');
  const files = tracked(root);
  assert.equal(files.length, 15, 'Assets 12 + Player.cs + manifest + ProjectVersion');
  assert.ok(!files.some(f => f.startsWith('Library/')));
  assert.equal(git(root, ['status', '--porcelain']).trim(), '', '建完的仓库照常能用');
  assert.equal(git(root, ['config', '--get', 'gc.auto']).trim(), '0');
  assert.equal(seen.at(-1).phase, 'done');
});

test('混合存底也分批可续：视频文件夹小文件建到一半中止，再调接着存，原片照样不进存底', async t => {
  const hybrid = require('../../local/node-hybrid.js');
  const base = temp(t);
  const root = path.join(base, '视频'), dir = path.join(base, 'state');
  put(root, '第1集/原片.mp4', Buffer.alloc(4096, 1));
  for (let i = 0; i < 9; i++) put(root, `第1集/字幕${i}.srt`, 's' + i);
  const real = sb.buildFirst;
  t.mock.method(sb, 'buildFirst', o => real({ ...o, batch: 3 }));
  const ac = new AbortController();
  let adds = 0;
  const g = async (cwd, args) => {
    if (args.some(x => x.startsWith('--pathspec-from-file=')) && ++adds === 2) { ac.abort(); throw Error('已取消'); }
    return git(cwd, args);
  };
  await assert.rejects(hybrid.prepare({ path: root }, dir, { git: g, gitBinary, signal: ac.signal }), /中途停了/);
  assert.ok(!fs.existsSync(path.join(root, '.git')));
  put(root, '第2集/新原片.mov', 'mov'); // 停下期间又来了新素材
  const r = await hybrid.prepare({ path: root }, dir, { git: gitAsync, gitBinary });
  assert.deepEqual(r.big.sort(), ['第1集/原片.mp4', '第2集/新原片.mov'].sort());
  assert.ok(fs.existsSync(path.join(root, '.git', hybrid.MARK)));
  const files = tracked(root);
  assert.equal(files.length, 9);
  assert.ok(!files.some(f => /\.(mp4|mov)$/.test(f)));
});

test('ensureRepo：某一批失败（比如超时）但已存进去一部分：留着接着存；一批都没存进去的失败才删掉重来', async t => {
  const work = require('../../local/node-work.js');
  const base = temp(t);
  const root = path.join(base, '文件夹'), state = path.join(base, 'state');
  fs.mkdirSync(state, { recursive: true });
  for (let i = 0; i < 10; i++) put(root, `f${i}.txt`, 'v' + i);
  const real = sb.buildFirst;
  t.mock.method(sb, 'buildFirst', o => real({ ...o, batch: 4 }));
  const failAt = n => { let adds = 0; return (cwd, args, o) => (args.some(x => x.startsWith('--pathspec-from-file=')) && ++adds === n ? Promise.reject(Error('执行超时')) : work.git(cwd, args, o)); };
  await assert.rejects(work.ensureRepo({ path: root }, state, undefined, undefined, { run: failAt(1) }), /存快照失败，文件夹没被改动/);
  assert.ok(!sb.isBuilding(root), '一批都没存进去：删掉重来');
  await assert.rejects(work.ensureRepo({ path: root }, state, undefined, undefined, { run: failAt(2) }), /中途停了，下次接着存/);
  assert.ok(sb.isBuilding(root) && sb.hasProgress(root), '存进去一批了：留着');
  await work.ensureRepo({ path: root }, state);
  assert.equal(tracked(root).length, 10);
});
