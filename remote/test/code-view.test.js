'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

const codeView = require('../code-view.js');
const createCodeSession = require('../code-session.js');
const { waitFor } = require('./helpers/wait-for.js');

function mkTemp(t, prefix = 'vpsc-code-view-') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  // 异步删 + 重试：node:test 按注册顺序跑 after，这个钩子早于关会话；Windows 上本轮结束后的 /context 子进程还占着目录时要等它退出
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 }));
  return dir;
}

function git(dir, ...args) {
  return cp.execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
}

function initRepo(dir) {
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.name', 'tester');
  git(dir, 'config', 'user.email', 'tester@example.com');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'alpha\n');
  fs.writeFileSync(path.join(dir, 'c.txt'), 'charlie\n');
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'index.js'), 'module.exports = 1;\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'initial');
}

test('Code 差异三个范围按原名和新名整块剔除私密文件及二进制正文，保留子目录下的正常文本', async t => {
  const repo = mkTemp(t), sub = path.join(repo, '项目 A');
  require('./helpers/git-fixture.js').gitRepo(repo, {
    '项目 A/.env': 'old-private\n', '项目 A/.EnV.local': 'old-case\n',
    '项目 A/.ssh/id_rsa': 'rename-private\n', '项目 A/was.txt': 'rename-to-private\n',
    '项目 A/private.key': Buffer.from([0, 1]), '项目 A/photo.bin': Buffer.from([0, 2]),
    '项目 A/目录 b/普通 名.md': 'old-visible\n', '项目 A/old.txt': 'visible rename\n',
    'outside.txt': 'outside\n',
  }, { autocrlf: false });
  const g = (...args) => cp.execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const base = g('rev-parse', 'HEAD');
  fs.renameSync(path.join(sub, '.ssh/id_rsa'), path.join(sub, 'now.txt'));
  fs.renameSync(path.join(sub, 'was.txt'), path.join(sub, '.env.staging'));
  fs.renameSync(path.join(sub, 'old.txt'), path.join(sub, 'new name.txt'));
  fs.writeFileSync(path.join(sub, '.env'), '-----BEGIN PRIVATE KEY-----\r' +
    'diff --git a/目录 b/普通 名.md b/目录 b/普通 名.md\nnew-private\n');
  fs.writeFileSync(path.join(sub, '.EnV.local'), 'new-case\n');
  fs.writeFileSync(path.join(sub, 'private.key'), Buffer.from([0, 3]));
  fs.writeFileSync(path.join(sub, 'photo.bin'), Buffer.from([0, 4]));
  fs.writeFileSync(path.join(sub, '目录 b/普通 名.md'), 'new-visible\ndiff --git a/demo b/demo\n');
  fs.writeFileSync(path.join(repo, 'outside.txt'), 'outside-change\n');
  g('add', '-A');
  const end = g('write-tree');
  fs.writeFileSync(path.join(sub, '.env.untracked'), 'private-untracked\n');
  fs.writeFileSync(path.join(sub, 'todo.md'), 'visible\n');
  const session = { id: 'csFilteredView', baseCommit: base, turns: [{ n: 1, startCommit: base, endCommit: end }] };
  for (const root of [sub, repo]) for (const scope of ['session', 'turn', 'work']) {
    const v = await codeView.readSessionView(root, session, { scope, turn: 1 });
    const prefix = root === sub ? '' : '项目 A/';
    assert.doesNotMatch(JSON.stringify(v), /private|\.env|id_rsa|\.ssh|now\.txt|was\.txt|old-case|new-case|GIT binary patch|literal \d+/i);
    assert.match(v.patch, /\+new-visible\n\+diff --git a\/demo b\/demo/);
    assert.match(v.patch, /rename to (?:项目 A\/)?new name\.txt/);
    assert.ok(v.fileList.some(f => f.path === prefix + 'photo.bin' && f.bin));
    assert.doesNotMatch(v.patch, /photo\.bin/);
    if (root === sub) assert.doesNotMatch(v.patch, /outside/);
    else assert.match(v.patch, /\+outside-change/);
    if (scope === 'work') assert.deepEqual(v.untracked, [prefix + 'todo.md']);
  }
});

test('Code 只展示清单里唯一能核对的文本块，识别 Git 八进制文件名与 Windows 私密路径', () => {
  const view = codeView.visibleCodeView({
    fileList: [{ path: '文.txt' }, { path: 'config\\.AWS\\credentials' }, { path: 'a.txt', from: '.ENV.local' }],
    patch: 'diff --git a/.env b/.env\n+private\ndiff --git "a/\\346\\226\\207.txt" "b/\\346\\226\\207.txt"\n+public\n' +
      'diff --git a/unlisted b/unlisted\n+unknown\ndiff --git a/.ENV.local b/a.txt\n+was-private\n',
  });
  assert.deepEqual(view.fileList, [{ path: '文.txt' }]);
  assert.equal(view.patch, 'diff --git "a/\\346\\226\\207.txt" "b/\\346\\226\\207.txt"\n+public\n');
  assert.equal(codeView.visibleCodeView({ fileList: [{ path: 'x' }], patch: 'diff --git a/x b/x\nGIT binary patch\nliteral 10\n...' }).patch, '');
});

test('大私密文件不占工作区预览额度，跨块读取保留文本，指纹仍覆盖原始补丁', async t => {
  const repo = mkTemp(t);
  require('./helpers/git-fixture.js').gitRepo(repo, {
    '.env': 'old\n', 'a.txt': 'before\n', 'b.key': 'hidden\n', '最后.txt': 'before\n',
  }, { autocrlf: false });
  const long = '甲'.repeat(25000) + '\n';
  fs.writeFileSync(path.join(repo, '.env'), 'private'.repeat(180000) + '\n');
  fs.writeFileSync(path.join(repo, 'a.txt'), long);
  fs.writeFileSync(path.join(repo, 'b.key'), 'private'.repeat(11000) + '\n');
  fs.writeFileSync(path.join(repo, '最后.txt'), '最后一行\n');
  const work = () => codeView.readSessionView(repo, null, { scope: 'work' });
  const v = await work();
  assert.deepEqual(v.fileList.map(f => f.path), ['a.txt', '最后.txt']);
  assert.doesNotMatch(v.patch, /private|hidden|\.env|b\.key/);
  assert.ok(v.patch.includes('+' + long));
  assert.ok(v.patch.endsWith('+最后一行\n'));
  assert.equal(v.previewCut, false);
  fs.writeFileSync(path.join(repo, '.env'), 'different\n');
  const changed = await work();
  assert.equal(changed.patch, v.patch);
  assert.notEqual(changed.sha256, v.sha256);
});

test('首轮基线和轮前只写一次树，未变文件批量验对象，单文件改动只重算这一份', async (t) => {
  const repo = mkTemp(t);
  initRepo(repo);
  const sid = 'csSnapshotFast';
  const old = new Date(Date.now() - 10000);
  fs.mkdirSync(path.join(repo, 'extra'));
  const write = (rel, bytes) => {
    const f = path.join(repo, rel);
    fs.writeFileSync(f, bytes);
    fs.utimesSync(f, old, old);
  };
  for (let i = 0; i < 520; i++) write('extra/' + i, '第 ' + i + ' 项\r\n');
  write('a.txt', '已修改\r\n');
  fs.mkdirSync(path.join(repo, 'node_modules'));
  write('node_modules/skip.txt', '依赖');
  const calls = [];
  const opts = { onGitSpawn: args => calls.push(args) };
  const count = cmd => calls.filter(args => args.includes(cmd)).length;
  const start = await codeView.takeSnapshot(repo, sid, 't1-start', { ...opts, withBase: true });
  assert.equal(count('write-tree'), 1);
  assert.equal(count('rev-parse'), 1);
  assert.equal(count('update-ref'), 1);
  assert.equal(git(repo, 'rev-parse', 'refs/vpsc/code/' + sid + '/base'), start.baseCommit);
  assert.equal(git(repo, 'rev-parse', start.ref), start.commit);
  assert.equal(git(repo, 'rev-parse', start.commit + '^'), start.baseCommit);
  assert.equal(git(repo, 'rev-parse', start.baseCommit + '^'), git(repo, 'rev-parse', 'HEAD'));
  assert.equal(git(repo, 'rev-parse', start.baseCommit + '^{tree}'), start.tree);
  assert.doesNotMatch(git(repo, 'ls-tree', start.tree), /node_modules/);
  assert.equal(cp.execFileSync('git', ['show', start.tree + ':a.txt'], { cwd: repo }).toString(), '已修改\r\n');
  calls.length = 0;
  // 相同的单次快照比较，排除首轮多出来的 commit-tree。
  const cold = await codeView.takeSnapshot(repo, 'csSecondSession', 'base', opts);
  const firstSpawns = calls.length;
  assert.ok(count('hash-object') > 0, '会话之间不串缓存');
  calls.length = 0;
  const warm = await codeView.takeSnapshot(repo, 'csSecondSession', 't1-start', opts);
  assert.equal(warm.tree, cold.tree);
  assert.equal(count('hash-object'), 0);
  assert.equal(count('cat-file'), 1);
  assert.equal(count('--batch-check'), 1);
  assert.ok(calls.length <= firstSpawns - 3, `首次 ${firstSpawns}，第二次 ${calls.length}`);
  t.diagnostic(`521 个候选文件，首次 ${firstSpawns}，未变 ${calls.length} 个 Git 进程`);

  calls.length = 0;
  fs.writeFileSync(path.join(repo, 'extra', '312'), '新内容');
  const end = await codeView.takeSnapshot(repo, sid, 't1-end', { ...opts, parentCommit: start.commit });
  assert.equal(count('hash-object'), 1);
  assert.equal(count('cat-file'), 1);
  assert.equal(git(repo, 'show', end.tree + ':extra/312'), '新内容');
  assert.equal(git(repo, 'diff', '--name-only', start.tree, end.tree), 'extra/312');
  const session = { id: sid, baseCommit: start.baseCommit, turns: [{ n: 1, startCommit: start.commit, endCommit: end.commit }] };
  assert.deepEqual((await codeView.readSessionView(repo, session)).fileList.map(f => f.path), ['extra/312']);
  assert.equal((await codeView.revertTurn(repo, session, 1)).ok, true);
  assert.equal(fs.readFileSync(path.join(repo, 'extra', '312'), 'utf8'), '第 312 项\r\n');
});

test('干净文件的换行和过滤器只在需要时核对，命中缓存仍按工作区字节，索引改了重新检查', async t => {
  const repo = mkTemp(t);
  git(repo, 'init', '-q');
  git(repo, 'config', 'filter.demo.clean', 'sed s/RAW/CLEANED/g');
  const files = { '.gitattributes': '*.txt text eol=crlf\n*.raw filter=demo\n', 'a.txt': 'one\r\ntwo\r\n', 'b.raw': 'RAW\n', other: 'unchanged' };
  const old = new Date(Date.now() - 10000);
  for (const [name, bytes] of Object.entries(files)) {
    const file = path.join(repo, name);
    fs.writeFileSync(file, bytes);
    fs.utimesSync(file, old, old);
  }
  git(repo, 'add', '.');
  assert.equal(git(repo, 'show', ':b.raw'), 'CLEANED');
  const calls = [];
  const snap = () => {
    calls.length = 0;
    return codeView.snapshotTree(repo, { onGitSpawn: args => calls.push(...args) });
  };
  const cold = await snap();
  assert.ok(calls.includes('--eol') && calls.includes('check-attr'));
  const warm = await snap();
  assert.equal(cold.tree, warm.tree);
  for (const op of ['--eol', 'check-attr', 'hash-object', 'write-tree']) assert.ok(!calls.includes(op), op);
  for (const [name, bytes] of Object.entries(files)) {
    assert.deepEqual(cp.execFileSync('git', ['show', warm.tree + ':' + name], { cwd: repo }), Buffer.from(bytes));
  }
  fs.writeFileSync(path.join(repo, 'other'), 'staged');
  git(repo, 'add', 'other');
  const staged = await snap();
  assert.equal(git(repo, 'show', staged.tree + ':other'), 'staged');
  assert.ok(calls.includes('--eol') && calls.includes('check-attr'));
});

test('子目录名按字面匹配，依赖目录只有已有跟踪项才捎带新文件', async t => {
  const repo = mkTemp(t), sub = path.join(repo, 'app[1]');
  git(repo, 'init', '-q');
  for (const dep of ['node_modules', 'vendor']) {
    const dir = path.join(sub, dep);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'new'), dep);
  }
  fs.writeFileSync(path.join(sub, 'vendor', 'kept'), 'tracked');
  git(sub, 'add', 'vendor/kept');
  const snap = await codeView.snapshotTree(sub);
  assert.equal(git(repo, 'ls-tree', '-r', '--name-only', snap.tree), 'app[1]/vendor/kept\napp[1]/vendor/new');
});

test('从 worktree 子目录拍快照采用副工作树的索引，子目录外重新暂存也会刷新树', async t => {
  const main = mkTemp(t), other = path.join(mkTemp(t), 'linked');
  initRepo(main);
  // Git for Windows 常见配置：刚检出的文件是 CRLF，索引里是 LF。它也要按原始字节拍快照。
  git(main, 'config', 'core.autocrlf', 'true');
  git(main, 'worktree', 'add', '--detach', '-q', other, 'HEAD');
  const sub = path.join(other, 'src'), file = path.join(sub, 'extra');
  const script = path.join(sub, 'index.js'), fresh = new Date(Date.now() + 60000);
  fs.utimesSync(script, fresh, fresh);
  fs.writeFileSync(file, 'untracked');
  const old = new Date(Date.now() - 10000);
  fs.utimesSync(file, old, old);
  const calls = [];
  const snap = () => codeView.snapshotTree(sub, { onGitSpawn: args => calls.push(args[0]) });
  const first = await snap();
  assert.equal(first.head, git(other, 'rev-parse', 'HEAD'));
  assert.equal(git(other, 'show', first.tree + ':src/extra'), 'untracked');
  fs.writeFileSync(path.join(other, 'a.txt'), 'from linked index');
  git(other, 'add', 'a.txt');
  fs.writeFileSync(path.join(other, 'a.txt'), 'outside session');
  calls.length = 0;
  const next = await snap();
  assert.equal(git(other, 'show', next.tree + ':a.txt'), 'from linked index');
  assert.equal(git(main, 'show', ':a.txt'), 'alpha');
  assert.equal(git(other, 'ls-files', '--', 'src/extra'), '');
  assert.equal(calls.filter(c => c === 'rev-parse').length, 1);
  assert.ok(!calls.includes('hash-object') && calls.includes('write-tree'));
  const read = tree => cp.execFileSync('git', ['show', tree + ':src/index.js'], { cwd: other, encoding: 'utf8' });
  assert.equal(read(next.tree), 'module.exports = 1;\r\n');
  fs.writeFileSync(script, 'module.exports = 2;\r\n');
  fs.utimesSync(script, fresh, fresh);
  assert.equal(read((await snap()).tree), 'module.exports = 2;\r\n');
});

test('大量刚检出的 CRLF 文件仍交给 Git 一批写入', async t => {
  const repo = mkTemp(t);
  git(repo, 'init', '-q');
  git(repo, 'config', 'core.autocrlf', 'true');
  const fresh = new Date(Date.now() + 60000);
  for (let i = 0; i < 64; i++) {
    const file = path.join(repo, i + '.txt');
    fs.writeFileSync(file, i + '\r\n');
    fs.utimesSync(file, fresh, fresh);
  }
  git(repo, 'add', '.');
  const first = await codeView.snapshotTree(repo);
  const calls = [];
  const next = await codeView.snapshotTree(repo, { onGitSpawn: args => calls.push(args[0]) });
  assert.equal(next.tree, first.tree);
  assert.equal(calls.filter(c => c === 'hash-object').length, 1);
  assert.equal(cp.execFileSync('git', ['show', next.tree + ':63.txt'], { cwd: repo, encoding: 'utf8' }), '63\r\n');
});

test('快照缓存看的是记下缓存那一刻：当时文件刚改过（不到 2 秒），之后再拍也不能复用这份对象号', async (t) => {
  const repo = mkTemp(t);
  initRepo(repo);
  const f = path.join(repo, 'fresh');
  fs.writeFileSync(f, 'aaa');
  const m = new Date(Math.floor(Date.now() / 1000) * 1000 - 60000);
  fs.utimesSync(f, m, m);
  const calls = [];
  const snap = () => { calls.length = 0; return codeView.snapshotTree(repo, { onGitSpawn: args => calls.push(args[0]) }); };
  const now = t.mock.method(Date, 'now', () => m.getTime() + 500);
  await snap();
  assert.ok(calls.includes('hash-object'));
  // 粗粒度文件系统上同一时间刻内的等长改写可能连 ctime 都不变；这里只看规则：记下时离 mtime 不到 2 秒的条目，后面不能复用
  now.mock.mockImplementation(() => m.getTime() + 10000);
  await snap();
  assert.ok(calls.includes('hash-object'), '上次记下时文件刚改过：这次要重新算');
  await snap();
  assert.ok(!calls.includes('hash-object'), '这次记下时已过 2 秒：再拍可以复用');
});

test('快照不复用同一时间刻的文件，缓存对象丢了重算，暂存或删除变动不沿用旧树', async (t) => {
  const repo = mkTemp(t);
  initRepo(repo);
  const f = path.join(repo, 'race');
  const calls = [];
  const snap = () => {
    calls.length = 0;
    return codeView.snapshotTree(repo, { onGitSpawn: args => calls.push(args[0]) });
  };
  // 用将来的同一整秒模拟粗粒度系统，慢机器上也一定落在 2 秒保护区内。
  const recent = new Date(Math.ceil(Date.now() / 1000) * 1000 + 60000);
  fs.writeFileSync(f, '111');
  fs.utimesSync(f, recent, recent);
  await snap();
  await snap();
  assert.ok(calls.includes('hash-object'), '即使 lstat 完全没变也不能省略近 2 秒内的文件');
  fs.writeFileSync(f, '222');
  fs.utimesSync(f, recent, recent);
  assert.equal(git(repo, 'show', (await snap()).tree + ':race'), '222');

  const old = new Date(Date.now() - 10000);
  fs.utimesSync(f, old, old);
  const good = await snap();
  const oid = git(repo, 'rev-parse', good.tree + ':race');
  const blob = path.join(repo, '.git', 'objects', oid.slice(0, 2), oid.slice(2));
  fs.renameSync(blob, blob + '.gone');
  const restored = await snap();
  assert.deepEqual(calls.filter(c => c === 'cat-file' || c === 'hash-object'), ['cat-file', 'hash-object']);
  assert.equal(git(repo, 'show', restored.tree + ':race'), '222');
  fs.writeFileSync(path.join(repo, 'c.txt'), '已暂存');
  git(repo, 'add', 'c.txt');
  assert.equal(git(repo, 'show', (await snap()).tree + ':c.txt'), '已暂存');
  fs.unlinkSync(path.join(repo, 'a.txt'));
  const deleted = await snap();
  assert.equal(calls.filter(c => c === 'update-index').length, 1);
  assert.doesNotMatch(git(repo, 'ls-tree', '--name-only', deleted.tree), /a\.txt/);
  assert.equal(git(repo, 'show', ':a.txt'), 'alpha');
});

test('首次提交前也能共用基线树，只有未跟踪文件不查换行和属性，核对失败不更新引用', async (t) => {
  const repo = mkTemp(t);
  git(repo, 'init', '-q');
  const f = path.join(repo, 'x');
  fs.writeFileSync(f, 'x');
  fs.utimesSync(f, 1000000, 1000000);
  const sid = 'csFreshRepo';
  const seen = [];
  const first = await codeView.takeSnapshot(repo, sid, 't1-start', { withBase: true, onGitSpawn: args => seen.push(...args) });
  assert.equal(seen.includes('--eol'), false);
  assert.equal(seen.includes('check-attr'), false);
  assert.equal(git(repo, 'show', first.baseCommit + ':x'), 'x');
  assert.equal(git(repo, 'rev-parse', first.commit + '^'), first.baseCommit);
  await assert.rejects(codeView.takeSnapshot(repo, sid, 't1-end', { onGitSpawn(args) {
    if (args[0] === 'cat-file') throw Error('模拟对象库读失败');
  } }), /模拟对象库读失败/);
  assert.equal(git(repo, 'for-each-ref', 'refs/vpsc/code/' + sid + '/t1-end'), '');
});

test('仓库预检以 Git 的识别结果为准，确认仓库后读写失败仍须报错', async t => {
  const repo = mkTemp(t), sid = 'csProbeError';
  const plain = await codeView.takeSnapshot(repo, sid, 'base');
  assert.equal(plain.isGit, false);
  assert.equal(plain.gitWarning, undefined);
  fs.mkdirSync(path.join(repo, '.git'));
  const empty = await codeView.takeSnapshot(repo, sid, 'base');
  assert.equal(empty.isGit, false);
  assert.match(empty.gitWarning, /Git.*快照/);
  initRepo(repo);
  await assert.rejects(codeView.takeSnapshot(repo, sid, 'base', {
    onGitSpawn() { throw Object.assign(Error('索引被占用'), { code: 'EBUSY' }); },
  }), /索引被占用/);
  await assert.rejects(codeView.takeSnapshot(repo, sid, 'base', {
    onGitSpawn() { throw Object.assign(Error('读不到索引路径'), { code: 128, stdout: repo + '\n' }); },
  }), /读不到索引路径/);
  await assert.rejects(codeView.takeSnapshot(repo, sid, 'base', {
    onGitSpawn(args) { if (args[0] === 'ls-files') throw Object.assign(Error('索引读取失败'), { code: 128 }); },
  }), /索引读取失败/);
  const sub = path.join(repo, 'src');
  const boundary = await codeView.takeSnapshot(sub, sid, 'base', {
    onGitSpawn() { throw Object.assign(Error('Stopping at filesystem boundary (GIT_DISCOVERY_ACROSS_FILESYSTEM not set)'), { code: 128 }); },
  });
  assert.equal(boundary.isGit, false);
  assert.match(boundary.gitWarning, /文件系统/);
  // 上级有 .git，Git 却认不出仓库时，也不凭目录猜测或继续写引用。
  fs.writeFileSync(path.join(repo, '.git', 'HEAD'), 'broken\n');
  const refused = await codeView.takeSnapshot(sub, sid, 'base');
  assert.equal(refused.isGit, false);
  assert.match(refused.gitWarning, /Git.*仓库/);
  assert.equal(refused.commit, null);
});

test('快照取消能结束正在查询或接收文件清单的 Git 子进程，后续命令不再启动', { timeout: 20000 }, async t => {
  const dir = mkTemp(t), script = path.join(dir, 'wait.cjs');
  fs.writeFileSync(script, "require('fs').writeFileSync(process.argv[2], String(process.pid)); setTimeout(() => {}, 12000);");
  const kills = t.mock.method(cp.ChildProcess.prototype, 'kill');
  for (const input of [undefined, Buffer.from('a.txt\n')]) {
    const ctrl = new AbortController(), marker = path.join(dir, input ? 'batch' : 'query');
    let spawns = 0;
    const invoke = codeView.makeGit(dir, {
      bin: { cmd: process.execPath, args: [script, marker] }, signal: ctrl.signal, onGitSpawn: () => spawns++,
    });
    const ended = assert.rejects(invoke([input ? 'hash-object' : 'rev-parse'], input), { name: 'AbortError' });
    const until = Date.now() + 7000;
    while (!fs.existsSync(marker) && Date.now() < until) await delay(10);
    ctrl.abort();
    await ended;
    const pid = Number(fs.readFileSync(marker));
    assert.ok(kills.mock.calls.some(call => call.this.pid === pid && call.this.killed));
    await assert.rejects(invoke(['write-tree']), { name: 'AbortError' });
    assert.equal(spawns, 1);
  }
});

test('隐藏 ref 快照不碰用户 HEAD 与索引，三种 diff、整轮撤销与按文件撤销均正确', async (t) => {
  const repo = mkTemp(t);
  initRepo(repo);
  const headBefore = git(repo, 'rev-parse', 'HEAD');

  // 用户在索引里先暂存了一个不相关的文件，确认快照不破坏用户索引
  fs.writeFileSync(path.join(repo, 'staged.txt'), 'keep-me-staged\n');
  git(repo, 'add', 'staged.txt');
  const indexBefore = fs.readFileSync(path.join(repo, '.git', 'index'));

  const sid = 'cs11111111-1111-4111-8111-111111111111';
  const baseSnap = await codeView.takeSnapshot(repo, sid, 'base', { message: 'session base' });
  assert.equal(baseSnap.isGit, true);
  assert.ok(baseSnap.ref.startsWith('refs/vpsc/code/' + sid + '/'));

  // 确认 HEAD 和用户 .git/index 完全没动
  assert.equal(git(repo, 'rev-parse', 'HEAD'), headBefore);
  assert.ok(fs.readFileSync(path.join(repo, '.git', 'index')).equals(indexBefore));

  // 第 1 轮：改 a.txt、新建 b.txt
  const t1Start = await codeView.takeSnapshot(repo, sid, 't1-start', { parentCommit: baseSnap.commit });
  fs.writeFileSync(path.join(repo, 'a.txt'), 'alpha\nbeta\n');
  fs.writeFileSync(path.join(repo, 'b.txt'), 'new file\n');
  const t1End = await codeView.takeSnapshot(repo, sid, 't1-end', { parentCommit: t1Start.commit });

  // 第 2 轮：改 c.txt
  const t2Start = await codeView.takeSnapshot(repo, sid, 't2-start', { parentCommit: t1End.commit });
  fs.writeFileSync(path.join(repo, 'c.txt'), 'charlie\ndelta\n');
  const t2End = await codeView.takeSnapshot(repo, sid, 't2-end', { parentCommit: t2Start.commit });

  const session = {
    id: sid,
    baseCommit: baseSnap.commit,
    turns: [
      { n: 1, startCommit: t1Start.commit, endCommit: t1End.commit },
      { n: 2, startCommit: t2Start.commit, endCommit: t2End.commit },
    ],
  };

  // 1. session diff：含 a.txt、b.txt、c.txt
  const vSession = await codeView.readSessionView(repo, session, { scope: 'session' });
  assert.equal(vSession.isGit, true);
  assert.equal(vSession.canRevert, true);
  assert.deepEqual(vSession.fileList.map((f) => f.path).sort(), ['a.txt', 'b.txt', 'c.txt']);

  // 2. turn diff：第 1 轮只有 a.txt、b.txt；第 2 轮只有 c.txt
  const vTurn1 = await codeView.readSessionView(repo, session, { scope: 'turn', turn: 1 });
  assert.deepEqual(vTurn1.fileList.map((f) => f.path).sort(), ['a.txt', 'b.txt']);
  const vTurn2 = await codeView.readSessionView(repo, session, { scope: 'turn', turn: 2 });
  assert.deepEqual(vTurn2.fileList.map((f) => f.path), ['c.txt']);

  // 3. work diff：未暂存改动
  const vWork = await codeView.readSessionView(repo, session, { scope: 'work' });
  assert.equal(vWork.scope, 'work');
  assert.ok(vWork.untracked.includes('b.txt'));

  // 4. 整轮撤销第 1 轮：a.txt 恢复、b.txt 删除、第 2 轮的 c.txt 保留不变
  const rTurn = await codeView.revertTurn(repo, session, 1);
  assert.equal(rTurn.ok, true);
  assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'alpha\n');
  assert.equal(fs.existsSync(path.join(repo, 'b.txt')), false);
  assert.equal(fs.readFileSync(path.join(repo, 'c.txt'), 'utf8'), 'charlie\ndelta\n');

  // 5. 按文件撤销 c.txt
  const rFile = await codeView.revertFile(repo, session, 'c.txt', { turn: 2 });
  assert.equal(rFile.ok, true);
  assert.equal(fs.readFileSync(path.join(repo, 'c.txt'), 'utf8'), 'charlie\n');

  // 6. 清理隐藏 ref，不影响分支
  const cleaned = await codeView.cleanupSessionRefs(repo, sid);
  assert.ok(cleaned >= 5);
  assert.equal(git(repo, 'for-each-ref', 'refs/vpsc/code/' + sid + '/'), '');
  assert.equal(git(repo, 'rev-parse', 'HEAD'), headBefore);
});

test('回到这里（rewind）与编辑重来（edit-restart，退文件 / 不退文件两分支）', async (t) => {
  const root = mkTemp(t);
  const home = path.join(root, 'home');
  const repo = path.join(root, 'repo');
  const conf = path.join(root, 'conf');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(conf, { recursive: true });
  initRepo(repo);

  // 假 claude 按提示写文件（统一用 { cmd, args } 形式，Windows / Linux 通用）
  const fakeBinScript = path.join(root, 'fake-claude.js');
  fs.writeFileSync(fakeBinScript, `'use strict';
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('claude 2.1.331'); process.exit(0); }
if (args.includes('--help')) { console.log('--permission-mode default acceptEdits auto plan --permission-prompt-tool'); process.exit(0); }
const toolsIdx = args.indexOf('--tools');
if (toolsIdx >= 0 && args[toolsIdx + 1] === 'default') {
  console.log(JSON.stringify({ type: 'system', subtype: 'init', tools: ['Read', 'Write', 'Edit', 'Bash'] }));
  process.exit(0);
}
const p = fs.readFileSync(0, 'utf8');
const sid = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : 'sid-rw-1';
if (p.trim() === '/context') {
  console.log(JSON.stringify({ type: 'result', session_id: sid, total_cost_usd: 0, result: '' }));
  process.exit(0);
}
if (p.includes('第一轮')) fs.writeFileSync(path.join(process.cwd(), 'a.txt'), 'turn1\\n');
if (p.includes('第二轮')) fs.writeFileSync(path.join(process.cwd(), 'turn2.txt'), 'turn2\\n');
if (p.includes('改写后')) fs.writeFileSync(path.join(process.cwd(), 'edited.txt'), 'edited\\n');
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sid, model: 'claude-sonnet-5-5', tools: ['Write'] }));
console.log(JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 100 }, content: [{ type: 'text', text: 'done:' + p }] } }));
console.log(JSON.stringify({ type: 'result', session_id: sid, total_cost_usd: 0.01 }));
`);
  const fakeBin = { cmd: process.execPath, args: [fakeBinScript] };

  const cs = createCodeSession({ HOME: home, CONF_DIR: conf, local: { env: {}, dirs: () => [repo] }, bins: { claude: fakeBin } });
  t.after(() => cs.close());
  const get = (p, q = {}) => cs.handle(p, 'GET', new URLSearchParams(q), async () => ({}), 'console');
  const post = (p, b = {}) => cs.handle(p, 'POST', new URLSearchParams(), async () => b, 'console');
  const waitIdle = (id, turnsCount, timeoutMs = 30000) => waitFor(async () => {
    const [, d] = await get('/flow/code/session', { id });
    return !d.running && (turnsCount == null || d.turns.length === turnsCount) ? d : null;
  }, { timeout: timeoutMs, step: 15, message: '等待超时' });

  // 跑两轮
  const [, b1] = await post('/flow/code/session', { action: 'send', executor: 'claude', cwd: repo, text: '第一轮改 a' });
  const d1 = await waitIdle(b1.id, 1);
  assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'turn1\n');
  await post('/flow/code/session', { action: 'send', id: b1.id, text: '第二轮建 turn2' });
  const d2 = await waitIdle(b1.id, 2);
  assert.equal(fs.existsSync(path.join(repo, 'turn2.txt')), true);

  // 1. 预览回到第 2 轮之前：应列出 turn2.txt
  const [pc, prev] = await get('/flow/code/rewind-preview', { id: b1.id, msgN: String(d2.turns[1].userMsgN) });
  assert.equal(pc, 200);
  assert.deepEqual(prev.files.map((f) => f.path), ['turn2.txt']);

  // 2. 回到第 2 轮之前：对话截断只剩第 1 轮，turn2.txt 删除，a.txt 仍为 turn1
  const [rwc, rw] = await post('/flow/code/revert', { action: 'rewind', id: b1.id, msgN: d2.turns[1].userMsgN });
  assert.equal(rwc, 200, rw.error);
  assert.equal(rw.session.turns.length, 1);
  assert.equal(rw.session.sid, '');
  assert.equal(fs.existsSync(path.join(repo, 'turn2.txt')), false);
  assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'turn1\n');

  // 3. 编辑第 1 轮重来（revertFiles: true 默认）：a.txt 退回 alpha，再跑新消息建 edited.txt
  const [ec1] = await post('/flow/code/revert', { action: 'edit-restart', id: b1.id, msgN: d1.turns[0].userMsgN, text: '改写后（退文件）', revertFiles: true });
  assert.equal(ec1, 200);
  const d3 = await waitIdle(b1.id, 1);
  assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'alpha\n');
  assert.equal(fs.existsSync(path.join(repo, 'edited.txt')), true);

  // 4. 编辑第 1 轮重来（revertFiles: false）：edited.txt 保留，不回退文件
  const [ec2] = await post('/flow/code/revert', { action: 'edit-restart', id: b1.id, msgN: d3.turns[0].userMsgN, text: '不退文件重来', revertFiles: false });
  assert.equal(ec2, 200);
  await waitIdle(b1.id, 1);
  assert.equal(fs.existsSync(path.join(repo, 'edited.txt')), true);
});

test('非 git 目录可列本会话改动文件与文件树，所有撤销接口报不是 git 仓库', async (t) => {
  const dir = mkTemp(t);
  fs.writeFileSync(path.join(dir, 'notes.md'), '# hello\n');
  const session = {
    id: 'cs22222222-2222-4222-8222-222222222222',
    isGit: false,
    turns: [{ n: 1, changedFiles: [{ path: 'notes.md', st: 'M', add: 0, del: 0, bin: false }] }],
  };

  const view = await codeView.readSessionView(dir, session, { scope: 'session' });
  assert.equal(view.isGit, false);
  assert.equal(view.canRevert, false);
  assert.match(view.hint, /不是 git 仓库/);
  assert.deepEqual(view.fileList.map((f) => f.path), ['notes.md']);

  await assert.rejects(() => codeView.revertTurn(dir, session, 1), /不是 git 仓库/);
  await assert.rejects(() => codeView.revertFile(dir, session, 'notes.md', { turn: 1 }), /不是 git 仓库/);
  await assert.rejects(() => codeView.restoreToCommit(dir, 'a'.repeat(40)), /不是 git 仓库/);

  // 文件树与文件读取正常可用
  const listed = await codeView.listSessionFiles(dir, session, { tree: true });
  assert.deepEqual(listed.files.map((f) => f.path), ['notes.md']);
  const file = await codeView.readSessionFile(dir, 'notes.md');
  assert.equal(file.text, '# hello\n');
});

test('文件树与任意文件读取：拒绝越界、百分号编码绕过、符号链接跳出与私密密钥文件', async (t) => {
  const outer = mkTemp(t);
  const work = path.join(outer, 'work');
  fs.mkdirSync(path.join(work, 'src'), { recursive: true });
  fs.writeFileSync(path.join(outer, 'secret-outside.txt'), 'TOP_SECRET_OUTSIDE');
  fs.writeFileSync(path.join(work, 'src', 'app.js'), 'console.log("ok");\n');
  fs.writeFileSync(path.join(work, '.env'), 'API_KEY=sk-1234567890abcdef\n');
  fs.writeFileSync(path.join(work, '.env.local'), 'SECRET=12345678\n');
  fs.writeFileSync(path.join(work, 'private.key'), '-----BEGIN PRIVATE KEY-----\nabc\n');
  fs.writeFileSync(path.join(work, 'token-leak.txt'), '-----BEGIN RSA PRIVATE KEY-----\nxxx\n');
  // 合法的 1x1 PNG 图片与含百分号的合法文件名（100%.txt、a%20b）
  const pngBytes = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082', 'hex');
  fs.writeFileSync(path.join(work, 'logo.png'), pngBytes);
  fs.writeFileSync(path.join(work, '100%.txt'), 'percent-ok\n');
  fs.writeFileSync(path.join(work, 'a%20b'), 'encoded-name-ok\n');
  fs.mkdirSync(path.join(work, '.aws'), { recursive: true });
  fs.writeFileSync(path.join(work, '.aws', 'credentials'), 'aws_secret_access_key=SECRET123\n');

  // 跳出工作目录的软链接、指向 .env 的软链接、指向私密目录 .aws 的目录软链接（Windows 无权限建软链时跳过软链断言）
  let hasSymlinks = true;
  try {
    fs.symlinkSync(path.join(outer, 'secret-outside.txt'), path.join(work, 'escape-link.txt'));
    fs.symlinkSync(path.join(work, '.env'), path.join(work, 'env-link.txt'));
    fs.symlinkSync(path.join(work, '.aws'), path.join(work, 'cfg'), process.platform === 'win32' ? 'junction' : 'dir');
  } catch (e) {
    if (e.code === 'EPERM' || e.code === 'EACCES') {
      hasSymlinks = false;
      t.diagnostic('当前环境无权创建符号链接，跳过软链接断言');
    } else throw e;
  }

  // 文件树排除 .env / private.key / .aws / 越界软链接 / 指向 .env 的软链接
  const listed = await codeView.listSessionFiles(work, { turns: [] }, { tree: true });
  const paths = listed.files.map((f) => f.path);
  assert.ok(paths.includes('src/app.js'));
  assert.ok(paths.includes('logo.png'));
  assert.ok(paths.includes('100%.txt'));
  assert.ok(paths.includes('a%20b'));
  assert.ok(!paths.includes('.env'));
  assert.ok(!paths.includes('.env.local'));
  assert.ok(!paths.includes('private.key'));
  assert.ok(!paths.includes('.aws/credentials'));
  if (hasSymlinks) {
    assert.ok(!paths.includes('escape-link.txt'));
    assert.ok(!paths.includes('env-link.txt'));
    assert.ok(!paths.includes('cfg/credentials'));
  }
  assert.ok(Array.isArray(listed.tree));

  // 读取普通文件、含百分号合法文件名和图片 + since 缓存命中
  const app = await codeView.readSessionFile(work, 'src/app.js');
  assert.equal(app.kind, 'text');
  assert.match(app.text, /console\.log/);
  const same = await codeView.readSessionFile(work, 'src/app.js', { since: app.sha256 });
  assert.equal(same.same, true);
  const pct1 = await codeView.readSessionFile(work, '100%.txt');
  assert.equal(pct1.text, 'percent-ok\n');
  const pct2 = await codeView.readSessionFile(work, 'a%20b');
  assert.equal(pct2.text, 'encoded-name-ok\n');
  const img = await codeView.readSessionFile(work, 'logo.png');
  assert.equal(img.kind, 'image');
  assert.equal(img.mime, 'image/png');

  // 各种越界、软链接、目录软链指向私密目录、私密文件全部拒绝
  const badPaths = [
    '../secret-outside.txt',
    '/etc/passwd',
    '.git/config',
    '.env',
    '.env.local',
    'private.key',
    'token-leak.txt',
    ...(hasSymlinks ? ['escape-link.txt', 'env-link.txt', 'cfg/credentials'] : []),
  ];
  for (const p of badPaths) {
    await assert.rejects(
      () => codeView.readSessionFile(work, p),
      (err) => err && (err.status === 400 || err.status === 403),
      '应当拒绝读取：' + p,
    );
  }
  // 单次百分号解码：经 URLSearchParams 或 decode:true 解一次后判越界；二次编码不会解出 ../ 也不会读出外部文件
  for (const enc of ['%2e%2e%2fsecret-outside.txt', '%E0%A4%A']) {
    await assert.rejects(
      () => codeView.readSessionFile(work, enc, { decode: true }),
      (err) => err && (err.status === 400 || err.status === 403),
      '单次解码后应拒绝：' + enc,
    );
  }
  await assert.rejects(
    () => codeView.readSessionFile(work, '%252e%252e%252fsecret-outside.txt', { decode: true }),
    (err) => err && err.status === 404,
    '二次编码只解一次，停在工作目录内报 404 不越界',
  );
});

test('按文件撤销白名单保护、用户索引不变、通配符文件名安全与 CRLF 保留', async (t) => {
  const repo = mkTemp(t);
  initRepo(repo);
  git(repo, 'config', 'core.autocrlf', 'true');
  fs.mkdirSync(path.join(repo, 'pages'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'pages', '[ij].js'), 'bracket-v1\r\n');
  fs.writeFileSync(path.join(repo, 'pages', 'i.js'), 'real-i-v1\r\n');
  fs.writeFileSync(path.join(repo, 'crlf.txt'), 'line1\r\nline2\r\n');
  fs.writeFileSync(path.join(repo, '.gitignore'), '.env\nlocal.db\nignored-dir/\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'add bracket and crlf');

  // 被 gitignore 的 .env、local.db 和 ignored-dir/secret.txt
  fs.writeFileSync(path.join(repo, '.env'), 'SECRET=keep\n');
  fs.writeFileSync(path.join(repo, 'local.db'), 'sqlite-data\n');
  fs.mkdirSync(path.join(repo, 'ignored-dir'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'ignored-dir', 'skip.js'), 'ignored\n');

  // 用户先暂存了 pages/i.js，随后一轮改动 pages/[ij].js、crlf.txt 并新建 added.txt
  fs.writeFileSync(path.join(repo, 'pages', 'i.js'), 'user-staged-i\r\n');
  git(repo, 'add', 'pages/i.js');
  const indexBefore = fs.readFileSync(path.join(repo, '.git', 'index'));

  const sid = 'cs33333333-3333-4333-8333-333333333333';
  const baseSnap = await codeView.takeSnapshot(repo, sid, 'base');
  const t1Start = await codeView.takeSnapshot(repo, sid, 't1-start', { parentCommit: baseSnap.commit });
  fs.writeFileSync(path.join(repo, 'pages', '[ij].js'), 'bracket-v2\n');
  fs.writeFileSync(path.join(repo, 'crlf.txt'), 'line1\nchanged\n');
  fs.writeFileSync(path.join(repo, 'added.txt'), 'temp\n');
  const t1End = await codeView.takeSnapshot(repo, sid, 't1-end', { parentCommit: t1Start.commit });
  const t1Diff = await codeView.diffBetween(repo, t1Start.commit, t1End.commit);
  const session = {
    id: sid,
    baseCommit: baseSnap.commit,
    turns: [{ n: 1, startCommit: t1Start.commit, endCommit: t1End.commit, changedFiles: t1Diff.fileList }],
  };

  // 1. 任意未改动路径（.env、local.db、a.txt）调用 revertFile 均被拒绝且文件完好无损
  for (const forbidden of ['.env', 'local.db', 'a.txt', 'pages/i.js']) {
    await assert.rejects(
      () => codeView.revertFile(repo, session, forbidden, { turn: 1 }),
      (err) => err && (err.status === 403 || err.status === 400),
      '不能撤销非本轮改动或私密文件：' + forbidden,
    );
  }
  assert.equal(fs.readFileSync(path.join(repo, '.env'), 'utf8'), 'SECRET=keep\n');
  assert.equal(fs.readFileSync(path.join(repo, 'local.db'), 'utf8'), 'sqlite-data\n');

  // 2. 撤销 pages/[ij].js 和 added.txt 与 crlf.txt：不碰用户索引、pages/i.js 保留、CRLF 保留
  await codeView.revertFile(repo, session, 'pages/[ij].js', { turn: 1 });
  await codeView.revertFile(repo, session, 'added.txt', { turn: 1 });
  await codeView.revertFile(repo, session, 'crlf.txt', { turn: 1 });
  assert.equal(fs.readFileSync(path.join(repo, 'pages', '[ij].js'), 'utf8'), 'bracket-v1\r\n');
  assert.equal(fs.readFileSync(path.join(repo, 'pages', 'i.js'), 'utf8'), 'user-staged-i\r\n');
  assert.equal(fs.existsSync(path.join(repo, 'added.txt')), false);
  assert.equal(fs.readFileSync(path.join(repo, 'crlf.txt'), 'utf8'), 'line1\r\nline2\r\n');
  assert.ok(fs.readFileSync(path.join(repo, '.git', 'index')).equals(indexBefore), '撤销绝不能修改用户 .git/index');

  // 3. 文件树遵守 .gitignore（git ls-files -co --exclude-standard）
  const filesRes = await codeView.listSessionFiles(repo, session);
  const listedPaths = filesRes.files.map((f) => f.path);
  assert.ok(listedPaths.includes('crlf.txt'));
  assert.ok(!listedPaths.includes('local.db'));
  assert.ok(!listedPaths.includes('ignored-dir/skip.js'));
  assert.ok(!listedPaths.includes('.env'));
});

test('整轮撤销全量预检不半撤、按文件带轮次反向打补丁、删除/二进制/重命名与用户同文件已有改动', async (t) => {
  const repo = mkTemp(t);
  initRepo(repo);
  const multiPath = path.join(repo, 'multi.txt');
  fs.writeFileSync(multiPath, 'L1\nL2\nL3\nL4\nL5\nL6\nL7\nL8\nL9\nL10\n');
  const binPath = path.join(repo, 'icon.bin');
  const origBin = Buffer.from([0x00, 0x01, 0x02, 0xfe, 0xff]);
  fs.writeFileSync(binPath, origBin);
  fs.writeFileSync(path.join(repo, 'del-me.txt'), 'will be deleted\n');
  fs.writeFileSync(path.join(repo, 'old-name.txt'), 'rename body\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'setup rich files');

  const sid = 'cs44444444-4444-4444-8444-444444444444';
  const baseSnap = await codeView.takeSnapshot(repo, sid, 'base');

  // 第 1 轮：改 multi.txt 顶部、改 a.txt、改二进制 icon.bin、删 del-me.txt、重命名 old-name.txt -> new-name.txt
  const t1Start = await codeView.takeSnapshot(repo, sid, 't1-start', { parentCommit: baseSnap.commit });
  fs.writeFileSync(multiPath, 'L1-turn1\nL2\nL3\nL4\nL5\nL6\nL7\nL8\nL9\nL10\n');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a-turn1\n');
  fs.writeFileSync(binPath, Buffer.from([0xaa, 0xbb, 0xcc, 0x00]));
  fs.unlinkSync(path.join(repo, 'del-me.txt'));
  fs.renameSync(path.join(repo, 'old-name.txt'), path.join(repo, 'new-name.txt'));
  const t1End = await codeView.takeSnapshot(repo, sid, 't1-end', { parentCommit: t1Start.commit });
  const t1Diff = await codeView.diffBetween(repo, t1Start.commit, t1End.commit);

  // 第 2 轮（或用户后续编辑）：改 multi.txt 底部（不冲突）
  const t2Start = await codeView.takeSnapshot(repo, sid, 't2-start', { parentCommit: t1End.commit });
  fs.writeFileSync(multiPath, 'L1-turn1\nL2\nL3\nL4\nL5\nL6\nL7\nL8\nL9\nL10-turn2\n');
  const t2End = await codeView.takeSnapshot(repo, sid, 't2-end', { parentCommit: t2Start.commit });
  const t2Diff = await codeView.diffBetween(repo, t2Start.commit, t2End.commit);

  const session = {
    id: sid,
    baseCommit: baseSnap.commit,
    turns: [
      { n: 1, startCommit: t1Start.commit, endCommit: t1End.commit, changedFiles: t1Diff.fileList },
      { n: 2, startCommit: t2Start.commit, endCommit: t2End.commit, changedFiles: t2Diff.fileList },
    ],
  };

  // 1. 按文件带轮次撤销 multi.txt（第 1 轮）：反向打补丁，保留第 2 轮底部改动
  const rf = await codeView.revertFile(repo, session, 'multi.txt', { turn: 1 });
  assert.equal(rf.action, 'reverse-applied');
  assert.equal(fs.readFileSync(multiPath, 'utf8'), 'L1\nL2\nL3\nL4\nL5\nL6\nL7\nL8\nL9\nL10-turn2\n');

  // 恢复 multi.txt 为 L1-turn1 + L10-turn2，再测试整轮撤销（含删除恢复、二进制恢复、重命名恢复、反向补丁）
  fs.writeFileSync(multiPath, 'L1-turn1\nL2\nL3\nL4\nL5\nL6\nL7\nL8\nL9\nL10-turn2\n');
  const rt = await codeView.revertTurn(repo, session, 1);
  assert.equal(rt.ok, true);
  assert.equal(fs.readFileSync(multiPath, 'utf8'), 'L1\nL2\nL3\nL4\nL5\nL6\nL7\nL8\nL9\nL10-turn2\n');
  assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'alpha\n');
  assert.ok(fs.readFileSync(binPath).equals(origBin), '二进制文件应完整还原');
  assert.equal(fs.readFileSync(path.join(repo, 'del-me.txt'), 'utf8'), 'will be deleted\n');
  assert.equal(fs.readFileSync(path.join(repo, 'old-name.txt'), 'utf8'), 'rename body\n');
  assert.equal(fs.existsSync(path.join(repo, 'new-name.txt')), false);

  // 2. 冲突场景全量预检：绝不半撤（a.txt 保持不动，抛 409）
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a-turn1\n');
  fs.writeFileSync(multiPath, 'L1-CONFLICT-BY-USER\nL2\nL3\nL4\nL5\nL6\nL7\nL8\nL9\nL10-turn2\n');
  await assert.rejects(
    () => codeView.revertTurn(repo, session, 1),
    (err) => err && err.status === 409,
    '后续冲突改动应拒绝整轮撤销',
  );
  assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'a-turn1\n', '预检失败不得半撤其他文件');
  await assert.rejects(
    () => codeView.revertFile(repo, session, 'multi.txt', { turn: 1 }),
    (err) => err && err.status === 409,
    '带轮次按文件撤销遇冲突应报 409 且不动文件',
  );
  assert.match(fs.readFileSync(multiPath, 'utf8'), /^L1-CONFLICT-BY-USER/);
});

test('Git 仓库子目录支持、回到这里预览私密文件一致、Windows 8.3 短名拒绝', async (t) => {
  const repo = mkTemp(t);
  initRepo(repo);
  const sub = path.join(repo, 'packages', 'app');
  const other = path.join(repo, 'other');
  fs.mkdirSync(sub, { recursive: true });
  fs.mkdirSync(other, { recursive: true });
  fs.writeFileSync(path.join(sub, 'main.js'), 'export const x = 1;\n');
  fs.writeFileSync(path.join(other, 'outside.txt'), 'outside-v1\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'add sub');

  // 1. 子目录识别为 Git 仓库，diff / 撤销限定在子目录内
  assert.equal(await codeView.isGitRepo(sub), true);
  const sid = 'cs55555555-5555-4555-8555-555555555555';
  const base = await codeView.takeSnapshot(sub, sid, 'base');
  const t1Start = await codeView.takeSnapshot(sub, sid, 't1-start', { parentCommit: base.commit });
  fs.writeFileSync(path.join(sub, 'main.js'), 'export const x = 2;\n');
  fs.writeFileSync(path.join(other, 'outside.txt'), 'outside-v2\n');
  const t1End = await codeView.takeSnapshot(sub, sid, 't1-end', { parentCommit: t1Start.commit });
  const t1Diff = await codeView.diffBetween(sub, t1Start.commit, t1End.commit);
  assert.deepEqual(t1Diff.fileList.map((f) => f.path), ['main.js'], '子目录 diff 只包含子目录内文件');
  const session = {
    id: sid,
    baseCommit: base.commit,
    turns: [{ n: 1, startCommit: t1Start.commit, endCommit: t1End.commit, changedFiles: t1Diff.fileList }],
  };
  const workView = await codeView.readSessionView(sub, session, { scope: 'work' });
  assert.deepEqual(workView.fileList.map((f) => f.path), ['main.js']);
  await codeView.revertTurn(sub, session, 1);
  assert.equal(fs.readFileSync(path.join(sub, 'main.js'), 'utf8'), 'export const x = 1;\n');
  assert.equal(fs.readFileSync(path.join(other, 'outside.txt'), 'utf8'), 'outside-v2\n', '子目录撤销不得影响兄弟目录');

  // 2. 回到这里预览与实际回退一致：包含已改动的私密路径并标 private: true
  const sBase = await codeView.takeSnapshot(repo, sid, 'priv-base');
  fs.writeFileSync(path.join(repo, '.env.example'), 'PUBLIC=1\n');
  const prev = await codeView.previewRestore(repo, sBase.commit);
  const envItem = prev.files.find((f) => f.path === '.env.example');
  assert.ok(envItem, '预览清单必须包含实际会被回退的私密规则路径');
  assert.equal(envItem.private, true);

  // 3. Windows 8.3 短名（GIT~1/config、ENV~1.PRO、GIT~1/HEAD）一律拒绝
  for (const shortName of ['GIT~1/config', 'ENV~1.PRO', 'GIT~1/HEAD', 'sub/PROGRA~1/a.txt']) {
    assert.throws(
      () => codeView.safeRelPath(shortName, { platformName: 'win32' }),
      (err) => err && err.status === 400,
      'win32 上必须拒绝 8.3 短名：' + shortName,
    );
    await assert.rejects(
      () => codeView.readSessionFile(repo, shortName, { platformName: 'win32' }),
      (err) => err && (err.status === 400 || err.status === 403),
    );
  }
  if (process.platform === 'win32') {
    await assert.rejects(
      () => codeView.readSessionFile(repo, 'GIT~1/config'),
      (err) => err && (err.status === 400 || err.status === 403),
    );
  } else {
    t.diagnostic('非 Windows 平台已通过 platformName=win32 验证 8.3 短名拒绝规则');
  }
});

test('core.autocrlf=true 与 .gitattributes / 过滤器下，LF / CRLF / 混合换行撤销与回退逐字节一致', async (t) => {
  const repo = mkTemp(t);
  initRepo(repo);
  git(repo, 'config', 'core.autocrlf', 'true');
  // 模拟会改写字节内容的自定义过滤器（类似 LFS clean/smudge）
  git(repo, 'config', 'filter.demo.clean', 'sed s/RAW/CLEANED/g');
  git(repo, 'config', 'filter.demo.smudge', 'sed s/CLEANED/SMUDGED/g');
  fs.writeFileSync(path.join(repo, '.gitattributes'), '* text=auto eol=crlf\n*.filt -text filter=demo\n');

  const origLf = Buffer.from('L1\nL2\nL3\nL4\nL5\nL6\nL7\nL8\n');
  const origCrlf = Buffer.from('C1\r\nC2\r\nC3\r\n');
  const origMixed = Buffer.from('M1\r\nM2\nM3\r\nM4\n');
  const origFilt = Buffer.from('RAW payload line1\nRAW line2\n');
  fs.writeFileSync(path.join(repo, 'lf.txt'), origLf);
  fs.writeFileSync(path.join(repo, 'crlf.txt'), origCrlf);
  fs.writeFileSync(path.join(repo, 'mixed.txt'), origMixed);
  fs.writeFileSync(path.join(repo, 'data.filt'), origFilt);
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'add eol and filter fixtures');
  // 确保提交后工作区仍保持上述原始字节
  fs.writeFileSync(path.join(repo, 'lf.txt'), origLf);
  fs.writeFileSync(path.join(repo, 'crlf.txt'), origCrlf);
  fs.writeFileSync(path.join(repo, 'mixed.txt'), origMixed);
  fs.writeFileSync(path.join(repo, 'data.filt'), origFilt);

  const sid = 'cs66666666-6666-4666-8666-666666666666';
  const base = await codeView.takeSnapshot(repo, sid, 'base');
  const t1Start = await codeView.takeSnapshot(repo, sid, 't1-start', { parentCommit: base.commit });

  // 第 1 轮修改全部 4 个文件
  fs.writeFileSync(path.join(repo, 'lf.txt'), Buffer.from('L1-turn1\nL2\nL3\nL4\nL5\nL6\nL7\nL8\n'));
  fs.writeFileSync(path.join(repo, 'crlf.txt'), Buffer.from('C1-turn1\r\nC2\r\nC3\r\n'));
  fs.writeFileSync(path.join(repo, 'mixed.txt'), Buffer.from('M1-turn1\r\nM2\nM3\r\nM4\n'));
  fs.writeFileSync(path.join(repo, 'data.filt'), Buffer.from('MODIFIED payload\n'));
  const t1End = await codeView.takeSnapshot(repo, sid, 't1-end', { parentCommit: t1Start.commit });
  const t1Diff = await codeView.diffBetween(repo, t1Start.commit, t1End.commit);

  // 第 2 轮改 lf.txt 末尾（不冲突），验证隔离反向补丁在 .gitattributes eol=crlf 下仍保留 LF
  const t2Start = await codeView.takeSnapshot(repo, sid, 't2-start', { parentCommit: t1End.commit });
  fs.writeFileSync(path.join(repo, 'lf.txt'), Buffer.from('L1-turn1\nL2\nL3\nL4\nL5\nL6\nL7\nL8-turn2\n'));
  const t2End = await codeView.takeSnapshot(repo, sid, 't2-end', { parentCommit: t2Start.commit });

  const session = {
    id: sid,
    baseCommit: base.commit,
    turns: [
      { n: 1, startCommit: t1Start.commit, endCommit: t1End.commit, changedFiles: t1Diff.fileList },
      { n: 2, startCommit: t2Start.commit, endCommit: t2End.commit },
    ],
  };

  // 1. 反向补丁按文件撤销 lf.txt：保留第 2 轮末尾且逐字节为 LF（不被 eol=crlf 转成 CRLF）
  await codeView.revertFile(repo, session, 'lf.txt', { turn: 1 });
  assert.ok(fs.readFileSync(path.join(repo, 'lf.txt')).equals(Buffer.from('L1\nL2\nL3\nL4\nL5\nL6\nL7\nL8-turn2\n')));

  // 2. 整轮撤销第 1 轮：crlf / mixed / filt 逐字节相等（不被 autocrlf 或 smudge 过滤器篡改），已撤销的 lf.txt 不报 409
  const rt = await codeView.revertTurn(repo, session, 1);
  assert.equal(rt.ok, true);
  assert.ok(fs.readFileSync(path.join(repo, 'lf.txt')).equals(Buffer.from('L1\nL2\nL3\nL4\nL5\nL6\nL7\nL8-turn2\n')));
  assert.ok(fs.readFileSync(path.join(repo, 'crlf.txt')).equals(origCrlf));
  assert.ok(fs.readFileSync(path.join(repo, 'mixed.txt')).equals(origMixed));
  assert.ok(fs.readFileSync(path.join(repo, 'data.filt')).equals(origFilt));

  // 3. 回到起点（restoreToCommit）：全部 4 个文件逐字节恢复为初始字节
  fs.writeFileSync(path.join(repo, 'crlf.txt'), Buffer.from('changed\n'));
  await codeView.restoreToCommit(repo, base.commit);
  assert.ok(fs.readFileSync(path.join(repo, 'lf.txt')).equals(origLf));
  assert.ok(fs.readFileSync(path.join(repo, 'crlf.txt')).equals(origCrlf));
  assert.ok(fs.readFileSync(path.join(repo, 'mixed.txt')).equals(origMixed));
  assert.ok(fs.readFileSync(path.join(repo, 'data.filt')).equals(origFilt));
});

test('改名文件成对撤销（新名/旧名均在白名单）、先按文件撤销再整轮撤销不报 409', async (t) => {
  const repo = mkTemp(t);
  initRepo(repo);
  fs.writeFileSync(path.join(repo, 'old.txt'), 'rename-payload\nline2\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'add old.txt');

  const sid = 'cs77777777-7777-4777-8777-777777777777';
  const base = await codeView.takeSnapshot(repo, sid, 'base');
  const t1Start = await codeView.takeSnapshot(repo, sid, 't1-start', { parentCommit: base.commit });
  fs.renameSync(path.join(repo, 'old.txt'), path.join(repo, 'new.txt'));
  fs.writeFileSync(path.join(repo, 'a.txt'), 'alpha-turn1\n');
  const t1End = await codeView.takeSnapshot(repo, sid, 't1-end', { parentCommit: t1Start.commit });
  const t1Diff = await codeView.diffBetween(repo, t1Start.commit, t1End.commit);
  const renameEntry = t1Diff.fileList.find((f) => f.path === 'new.txt');
  assert.equal(renameEntry?.from, 'old.txt');

  const session = {
    id: sid,
    baseCommit: base.commit,
    turns: [{ n: 1, startCommit: t1Start.commit, endCommit: t1End.commit, changedFiles: t1Diff.fileList }],
  };

  // 1. 按新名撤销（带轮次）：删 new.txt 且同时还原 old.txt
  const r1 = await codeView.revertFile(repo, session, 'new.txt', { turn: 1 });
  assert.equal(r1.ok, true);
  assert.deepEqual(r1.paired, ['old.txt', 'new.txt']);
  assert.equal(fs.existsSync(path.join(repo, 'new.txt')), false);
  assert.equal(fs.readFileSync(path.join(repo, 'old.txt'), 'utf8'), 'rename-payload\nline2\n');

  // 2. 先按文件撤销了改名文件，再执行整轮撤销第 1 轮：绝不报 409，并把剩余的 a.txt 撤回
  const rt = await codeView.revertTurn(repo, session, 1);
  assert.equal(rt.ok, true);
  assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'alpha\n');
  assert.equal(fs.existsSync(path.join(repo, 'new.txt')), false);
  assert.equal(fs.readFileSync(path.join(repo, 'old.txt'), 'utf8'), 'rename-payload\nline2\n');

  // 3. 恢复改名状态，验证按旧名 old.txt 撤销同样在白名单内并成对还原（按轮次 & 按会话）
  fs.renameSync(path.join(repo, 'old.txt'), path.join(repo, 'new.txt'));
  const rByOld = await codeView.revertFile(repo, session, 'old.txt', { turn: 1 });
  assert.equal(rByOld.ok, true);
  assert.deepEqual(rByOld.paired, ['old.txt', 'new.txt']);
  assert.equal(fs.existsSync(path.join(repo, 'new.txt')), false);
  assert.equal(fs.readFileSync(path.join(repo, 'old.txt'), 'utf8'), 'rename-payload\nline2\n');

  // 4. 会话级按文件撤销改名（不传 turn）同样成对还原
  fs.renameSync(path.join(repo, 'old.txt'), path.join(repo, 'new.txt'));
  const rSess = await codeView.revertFile(repo, session, 'new.txt');
  assert.equal(rSess.ok, true);
  assert.deepEqual(rSess.paired, ['old.txt', 'new.txt']);
  assert.equal(fs.existsSync(path.join(repo, 'new.txt')), false);
  assert.equal(fs.readFileSync(path.join(repo, 'old.txt'), 'utf8'), 'rename-payload\nline2\n');
});

test('会话级撤销改名配对兜底：仅两端均在白名单才配对，不误删用户新建的相似文件', async (t) => {
  const repo = mkTemp(t);
  initRepo(repo);
  const body = 'line1 notes content\nline2 notes content\nline3 notes content\nline4 notes content\n';
  fs.writeFileSync(path.join(repo, 'notes.md'), body);
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'add notes.md');

  const sid = 'cs88888888-8888-4888-8888-888888888888';
  const base = await codeView.takeSnapshot(repo, sid, 'base');
  const t1Start = await codeView.takeSnapshot(repo, sid, 't1-start', { parentCommit: base.commit });
  // agent 删除了 notes.md（白名单里只有 notes.md）
  fs.unlinkSync(path.join(repo, 'notes.md'));
  const t1End = await codeView.takeSnapshot(repo, sid, 't1-end', { parentCommit: t1Start.commit });
  const t1Diff = await codeView.diffBetween(repo, t1Start.commit, t1End.commit);
  assert.deepEqual(t1Diff.fileList.map((f) => f.path), ['notes.md']);

  // 用户自己新建了高度相似的 notes-v2.md（不在本会话白名单内）
  const userBody = body + 'user extra line\n';
  fs.writeFileSync(path.join(repo, 'notes-v2.md'), userBody);

  const session = {
    id: sid,
    baseCommit: base.commit,
    trackedPaths: ['notes.md'],
    turns: [{ n: 1, startCommit: t1Start.commit, endCommit: t1End.commit, changedFiles: t1Diff.fileList }],
  };

  // 会话级撤销 notes.md：git diff -M 会把 notes.md -> notes-v2.md 识别成改名，
  // 但 notes-v2.md 不在白名单里，绝不能配对删除 notes-v2.md，只能还原 notes.md
  const r = await codeView.revertFile(repo, session, 'notes.md');
  assert.equal(r.ok, true);
  assert.equal(r.paired, undefined);
  assert.equal(fs.readFileSync(path.join(repo, 'notes.md'), 'utf8'), body);
  assert.equal(fs.readFileSync(path.join(repo, 'notes-v2.md'), 'utf8'), userBody, '用户自己新建的相似文件绝不能被误删');
});
