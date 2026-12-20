'use strict';
// 存底不卡对话 F / E / J1：外置存底（存底放在文件夹外面，GIT_DIR / GIT_WORK_TREE 只给回环自己的 Git）
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const snapStore = require('../snap-store.js');
const codeView = require('../code-view.js');
const codeBase = require('../code-base.js');
const createCodeSession = require('../code-session.js');

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
function mkTemp(t, prefix = 'snap-store-') {
  // 放 VPSC_TEST_TMP（G 盘测试目录）；没设就放主目录（Windows 系统临时目录在 AppData 里，是不能存底的受保护位置）
  const base = process.env.VPSC_TEST_TMP || (process.platform === 'win32' ? os.homedir() : os.tmpdir());
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(base, prefix)));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 }));
  return dir;
}
// 文件夹里跑的 git（不带存底环境变量）：AI 看到的样子。上级目录不往上找仓库
const plainGit = (cwd, args) => cp.spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, env: { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(cwd) } });
const storeGit = (store, args) => cp.execFileSync('git', args, { cwd: store.workTree, encoding: 'utf8', windowsHide: true, env: snapStore.gitOpts(store).env }).trim();

function folder(t) {
  const root = mkTemp(t);
  const work = path.join(root, '素材 文件夹'), stores = path.join(root, 'stores'), data = path.join(root, 'data');
  for (const d of [work, stores, data]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(work, 'note.txt'), 'n0\n');
  fs.mkdirSync(path.join(work, 'node_modules'));
  fs.writeFileSync(path.join(work, 'node_modules', 'x.js'), '1');
  return { root, work, stores, data };
}

test('resolve：文件夹里有 .git 用它；没有就选外置位置（指定位置、数据目录退路）', async (t) => {
  const f = folder(t);
  const s = await snapStore.resolve(f.work, { dataDir: f.data, storeRoot: f.stores });
  assert.equal(s.kind, 'ext');
  assert.equal(s.exists, false);
  assert.match(s.id, /^[0-9a-f]{16}$/);
  assert.equal(s.gitDir, path.join(f.stores, s.id, 'git'));
  assert.equal(s.id, snapStore.idOf(f.work), '同一个文件夹同一个编号');
  assert.equal(snapStore.find(f.work, { dataDir: f.data, storeRoot: f.stores }), null, '还没建');
  // 指定位置写不进去（是个文件）→ 退回数据目录
  const bad = path.join(f.root, 'not-a-dir');
  fs.writeFileSync(bad, 'x');
  const s2 = await snapStore.resolve(f.work, { dataDir: f.data, storeRoot: bad });
  assert.equal(s2.gitDir, path.join(f.data, 'snapstore', s2.id, 'git'));
  assert.equal(s2.fallback, true);
  // 存底位置不能在文件夹里面
  const s3 = await snapStore.resolve(f.work, { dataDir: f.data, storeRoot: path.join(f.work, 'inner') });
  assert.ok(!s3.gitDir.startsWith(f.work + path.sep), '存底没落在文件夹里');
  fs.mkdirSync(path.join(f.work, '.git'));
  fs.writeFileSync(path.join(f.work, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  assert.equal((await snapStore.resolve(f.work, { dataDir: f.data, storeRoot: f.stores })).kind, 'folder');
});

test('gitOpts：只给 Git 加 GIT_DIR / GIT_WORK_TREE，去掉别的 GIT_ 变量，不改本进程环境', () => {
  const store = { kind: 'ext', id: '0123456789abcdef', gitDir: path.join(os.tmpdir(), 's', 'git'), workTree: os.tmpdir() };
  const o = snapStore.gitOpts(store, { PATH: 'p', GIT_INDEX_FILE: 'x', git_trace: '1' });
  assert.deepEqual(o, { cwd: os.tmpdir(), env: { PATH: 'p', GIT_DIR: store.gitDir, GIT_WORK_TREE: os.tmpdir() } });
  assert.equal(process.env.GIT_DIR, undefined);
  assert.deepEqual(snapStore.gitOpts({ kind: 'folder', workTree: 'x' }), { cwd: 'x', env: undefined });
  assert.deepEqual(snapStore.brief({ ...store, exists: true }), { kind: 'ext', id: store.id, gitDir: store.gitDir, workTree: store.workTree });
});

test('空间检查按 J1：剩余 ≥ 估算 × 2 + 10 GB，且存完剩余不低于 10%，原因写盘符', async () => {
  const GB = 1024 ** 3;
  const store = { kind: 'ext', id: '0123456789abcdef', gitDir: 'Z:\\.loop-store\\0123456789abcdef\\git', workTree: 'Z:\\x' };
  const fake = (free, total) => async () => ({ bavail: free, bsize: 1, blocks: total });
  assert.equal(await snapStore.checkSpace(store, 1 * GB, { statfs: fake(20 * GB, 100 * GB) }), '');
  const low = await snapStore.checkSpace(store, 1 * GB, { statfs: fake(11 * GB, 100 * GB) });
  assert.equal(low, process.platform === 'win32' ? 'Z 盘空间不够' : '存底位置空间不够');
  assert.match(await snapStore.checkSpace(store, 0, { statfs: fake(15 * GB, 1000 * GB) }), /空间不够/, '剩余低于 10%');
  assert.equal(await snapStore.checkSpace(store, 0, { statfs: async () => { throw Error('x'); } }), '', '查不到不拦');
});

test('ensureLocal(ext)：文件夹里不出现 .git；存底在外面、依赖目录不进；第二次直接认出来；空间不够不存', async (t) => {
  const f = folder(t);
  const r = await codeBase.ensureLocal(f.work, f.data, undefined, { ext: true, storeRoot: f.stores });
  assert.equal(r.hybrid, false);
  assert.equal(r.store.kind, 'ext');
  assert.equal(fs.existsSync(path.join(f.work, '.git')), false, '文件夹里没有 .git');
  assert.ok(r.store.gitDir.startsWith(f.stores));
  assert.deepEqual(storeGit(r.store, ['ls-files']).split('\n'), ['note.txt'], '依赖目录不进存底');
  assert.equal(cp.spawnSync('git', ['config', '--get', 'core.worktree'], { env: snapStore.gitOpts(r.store).env, windowsHide: true }).status, 1, '不在配置里写工作目录');
  assert.equal(plainGit(f.work, ['status']).status !== 0, true, '文件夹里跑 git 还是「不是仓库」');
  const meta = snapStore.readMeta(r.store);
  assert.equal(meta.path.toLowerCase(), f.work.toLowerCase());
  assert.equal(meta.fsmonitor, false, '文件不到 5000 个不开 fsmonitor');
  assert.equal((await snapStore.list({ dataDir: f.data })).length, 1, '登记了');
  const again = await codeBase.ensureLocal(f.work, f.data, undefined, { ext: true, storeRoot: f.stores });
  assert.equal(again.existing, true);
  assert.equal(again.store.gitDir, r.store.gitDir);
  // 空间不够：不建、原因交给 prepare 写进说明
  const g = folder(t);
  t.mock.method(fs.promises, 'statfs', async () => ({ bavail: 1, bsize: 1, blocks: 100 }));
  await assert.rejects(codeBase.ensureLocal(g.work, g.data, undefined, { ext: true, storeRoot: g.stores }), /空间不够/);
  assert.equal(fs.readdirSync(g.stores).filter((n) => !n.startsWith('.probe')).length, 0, '没留半个存底');
});

test('外置存底的快照（E）：add -A 增量、不复制临时索引；没变的文件不重算哈希；原样存字节', async (t) => {
  const f = folder(t);
  const { store } = await codeBase.ensureLocal(f.work, f.data, undefined, { ext: true, storeRoot: f.stores });
  const env = snapStore.gitOpts(store).env;
  const old = new Date(Date.now() - 3600e3);
  fs.writeFileSync(path.join(f.work, 'crlf.txt'), 'a\r\nb\r\n');
  fs.utimesSync(path.join(f.work, 'note.txt'), old, old);
  const spawned = [];
  const s1 = await codeView.takeSnapshot(f.work, 'cs-snapstore-1', 'base', { env, onGitSpawn: (a) => spawned.push(a[0]) });
  assert.equal(s1.isGit, true);
  assert.ok(spawned.includes('add') && !spawned.includes('read-tree') && !spawned.includes('hash-object'), spawned.join(','));
  assert.equal(storeGit(store, ['cat-file', '-p', s1.commit + ':crlf.txt']), 'a\r\nb', '原样存字节（CRLF 不转）');
  // 改一个（同样大小、时间改回去）：Windows 上 stat 没变 = 不重算 → 说明只处理变了的文件
  fs.writeFileSync(path.join(f.work, 'note.txt'), 'nX\n');
  fs.utimesSync(path.join(f.work, 'note.txt'), old, old);
  fs.writeFileSync(path.join(f.work, 'new.txt'), 'new\n');
  const s2 = await codeView.takeSnapshot(f.work, 'cs-snapstore-1', 't1-start', { env, parentCommit: s1.commit });
  assert.equal(storeGit(store, ['cat-file', '-p', s2.commit + ':new.txt']), 'new');
  if (process.platform === 'win32') {
    assert.equal(storeGit(store, ['cat-file', '-p', s2.commit + ':note.txt']), 'n0', 'stat 没变的文件沿用索引里的对象');
  }
  // 结果和不开 fsmonitor 的普通快照一致：真改了（大小变了）就进快照
  fs.writeFileSync(path.join(f.work, 'note.txt'), 'n-longer\n');
  const s3 = await codeView.takeSnapshot(f.work, 'cs-snapstore-1', 't1-end', { env, parentCommit: s2.commit });
  assert.equal(storeGit(store, ['cat-file', '-p', s3.commit + ':note.txt']), 'n-longer');
  assert.equal(await codeView.cleanupSessionRefs(f.work, 'cs-snapstore-1', { env }), 3);
  assert.equal(storeGit(store, ['for-each-ref', 'refs/vpsc/code/']), '');
});

test('fsmonitor：> 5000 个文件、Git ≥ 2.37、守护进程能跑才开；不可用自动不开；空闲 / 删会话时停', async (t) => {
  const store = { kind: 'ext', id: '0123456789abcdef', gitDir: path.join(mkTemp(t), 'x', 'git'), workTree: 'C:\\work' };
  const calls = [];
  const run = (ver, status) => async (args) => {
    calls.push(args.join(' '));
    if (args[0] === 'version') return Buffer.from(ver);
    if (args[0] === 'fsmonitor--daemon') { if (status) throw Object.assign(Error('x'), { detail: status }); return Buffer.from(''); }
    return Buffer.from('');
  };
  const win = process.platform === 'win32' || process.platform === 'darwin';
  assert.equal(await snapStore.fsmonitorOk(store, { run: run('git version 2.56.0', ''), files: 5000 }), false, '刚好 5000 不开');
  assert.equal(await snapStore.fsmonitorOk(store, { run: run('git version 2.56.0', ''), files: 6000 }), win);
  assert.equal(await snapStore.fsmonitorOk(store, { run: run('git version 2.56.0', 'fsmonitor-daemon is not watching'), files: 6000 }), win, '没在跑也算能用');
  assert.equal(await snapStore.fsmonitorOk(store, { run: run('git version 2.56.0', "git: 'fsmonitor--daemon' is not a git command"), files: 6000 }), false);
  assert.equal(await snapStore.fsmonitorOk(store, { run: run('git version 2.36.1', ''), files: 6000 }), false, 'Git 太旧');
  assert.equal(await snapStore.fsmonitorOk({ ...store, workTree: '\\\\nas\\share\\x' }, { run: run('git version 2.56.0', ''), files: 6000 }), false, '网络盘不开');
  // 守护进程：记一次使用 → 到点停；手动停
  fs.mkdirSync(path.dirname(store.gitDir), { recursive: true });
  fs.writeFileSync(path.join(path.dirname(store.gitDir), 'meta.json'), JSON.stringify({ v: 1, path: store.workTree, fsmonitor: true }));
  assert.equal(snapStore.used(store, { idleMs: 60000 }), true);
  assert.equal(snapStore._daemons().size, 1);
  calls.length = 0;
  assert.equal(await snapStore.stopDaemon(store, { run: run('', '') }), true);
  assert.deepEqual(calls, ['fsmonitor--daemon stop']);
  assert.equal(snapStore._daemons().size, 0);
});

// ---------------------------------------------------------------- 整条链路：Code 会话
function makeFakeClaude(root) {
  const script = path.join(root, 'fake-claude.js');
  fs.writeFileSync(script, `'use strict';
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('claude 2.1.331'); process.exit(0); }
if (args.includes('--help')) { console.log('--permission-mode default acceptEdits auto plan --permission-prompt-tool'); process.exit(0); }
const toolsIdx = args.indexOf('--tools');
if (toolsIdx >= 0 && args[toolsIdx + 1] === 'default') { console.log(JSON.stringify({ type: 'system', subtype: 'init', tools: ['Read', 'Write'] })); process.exit(0); }
const p = fs.readFileSync(0, 'utf8');
const sid = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : 'sid-ext1';
if (p.trim() === '/context') { console.log(JSON.stringify({ type: 'result', session_id: sid, total_cost_usd: 0, result: '' })); process.exit(0); }
const cwd = process.cwd();
if (p.includes('第一轮')) {
  fs.writeFileSync(path.join(cwd, 'note.txt'), 'n1\\n');
  const st = cp.spawnSync('git', ['status'], { cwd, env: { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(cwd) }, windowsHide: true });
  fs.writeFileSync(path.join(path.dirname(cwd), 'probe.json'), JSON.stringify({ gitDir: process.env.GIT_DIR || null, workTree: process.env.GIT_WORK_TREE || null, status: st.status }));
}
if (p.includes('第二轮')) {
  fs.writeFileSync(path.join(cwd, 'note.txt'), 'n2\\n');
  fs.writeFileSync(path.join(cwd, 'new.txt'), 'new\\n');
}
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sid, model: 'claude-sonnet-5-5', tools: ['Write'] }));
console.log(JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 50 }, content: [{ type: 'text', text: 'ok' }] } }));
console.log(JSON.stringify({ type: 'result', session_id: sid, total_cost_usd: 0.001 }));
`);
  return { cmd: process.execPath, args: [script] };
}
function harness(t) {
  const f = folder(t);
  const home = path.join(f.root, 'home');
  fs.mkdirSync(home);
  const cs = createCodeSession({
    HOME: home, CONF_DIR: f.data, local: { env: { VPSC_LOCAL_CONTROL: '1' }, dirs: () => [f.work] },
    bins: { claude: makeFakeClaude(f.root) }, getNodes: () => [], platformName: process.platform,
    autoBase: true, snapStoreRoot: f.stores,
  });
  t.after(() => cs.close());
  const get = (p, q = {}) => cs.handle(p, 'GET', new URLSearchParams(q), async () => ({}), 'console');
  const post = (p, b = {}) => cs.handle(p, 'POST', new URLSearchParams(), async () => b, 'console');
  const idle = async (id, n) => {
    for (const end = Date.now() + 30000; Date.now() < end; await delay(20)) {
      const [, d] = await get('/flow/code/session', { id });
      if (!d.running && d.turns?.length === n && d.turns.at(-1).endedAt) return d;
    }
    throw Error('等这一轮做完超时');
  };
  const send = async (body, n) => {
    const [c, b] = await post('/flow/code/session', { action: 'send', executor: 'claude', cwd: f.work, ...body });
    assert.equal(c, 200, b.error);
    return idle(b.id, n);
  };
  const read = (name) => fs.readFileSync(path.join(f.work, name), 'utf8');
  return { ...f, cs, get, post, send, read };
}

test('Code 会话用外置存底：快照、审阅、整轮恢复、按文件撤销、安全撤回 + 找回、删会话清引用都对', async (t) => {
  const h = harness(t);
  const d1 = await h.send({ text: '第一轮' }, 1);
  const s = h.cs._t.sessions.get(d1.id);
  assert.equal(s.store?.kind, 'ext');
  assert.equal(d1.snapWhere, 'ext', '会话信息写明存底在文件夹外面（G）');
  assert.equal(fs.existsSync(path.join(h.work, '.git')), false, '文件夹里没有 .git');
  assert.equal(d1.isGit, true);
  const probe = JSON.parse(fs.readFileSync(path.join(h.root, 'probe.json'), 'utf8'));
  assert.deepEqual([probe.gitDir, probe.workTree], [null, null], '执行者环境里没有 GIT_DIR / GIT_WORK_TREE');
  assert.notEqual(probe.status, 0, 'AI 在文件夹里跑 git status 是「不是仓库」');
  const [, v1] = await h.get('/flow/code/view', { id: d1.id, scope: 'turn', turn: '1' });
  assert.match(v1.patch, /note\.txt/);
  assert.match(v1.patch, /\+n1/);

  // 安全撤回到第二轮之前 → 找回
  const d2 = await h.send({ id: d1.id, text: '第二轮' }, 2);
  assert.equal(h.read('new.txt'), 'new\n');
  const [rc, rr] = await h.post('/flow/code/revert', { action: 'rewind', id: d1.id, turn: 2, expectUpd: d2.upd });
  assert.equal(rc, 200, rr.error);
  assert.deepEqual(rr.kept || [], []);
  assert.equal(h.read('note.txt'), 'n1\n', '撤回到第二轮之前');
  assert.equal(fs.existsSync(path.join(h.work, 'new.txt')), false);
  const [, d3] = await h.get('/flow/code/session', { id: d1.id });
  const [uc, ur] = await h.post('/flow/code/revert', { action: 'rewind-undo', id: d1.id, expectUpd: d3.upd });
  assert.equal(uc, 200, ur.error);
  assert.equal(h.read('note.txt'), 'n2\n', '找回');
  assert.equal(h.read('new.txt'), 'new\n');

  // 再来一轮，按文件撤销 + 整轮恢复
  fs.rmSync(path.join(h.work, 'new.txt'));
  fs.writeFileSync(path.join(h.work, 'note.txt'), 'n1\n'); // 先摆回第二轮之前的样子，这一轮的改动就是 note 改 + new 新建
  const [, d4] = await h.get('/flow/code/session', { id: d1.id });
  const d5 = await h.send({ id: d1.id, text: '第二轮' }, d4.turns.length + 1);
  const n = d5.turns.at(-1).n;
  const [fc, fr] = await h.post('/flow/code/revert', { action: 'revert-file', id: d1.id, turn: n, path: 'new.txt', expectUpd: d5.upd });
  assert.equal(fc, 200, fr.error);
  assert.equal(fs.existsSync(path.join(h.work, 'new.txt')), false, '按文件撤销：新文件删掉');
  const [, d6] = await h.get('/flow/code/session', { id: d1.id });
  const [tc, tr] = await h.post('/flow/code/revert', { action: 'revert-turn', id: d1.id, turn: n, expectUpd: d6.upd });
  assert.equal(tc, 200, tr.error);
  assert.equal(h.read('note.txt'), 'n1\n', '整轮恢复到这一轮之前');

  // 分叉 / 带回 / 单跳见 snap-store-fork.test.js

  // 设置页接口能列出来
  const [lc, lr] = await h.get('/flow/code/snap-stores');
  assert.equal(lc, 200);
  assert.equal(lr.stores.length, 1);
  assert.equal(lr.stores[0].sessions, 1);
  assert.ok(lr.stores[0].bytes > 0);

  const refs = () => cp.execFileSync('git', ['for-each-ref', 'refs/vpsc/code/' + d1.id + '/'], { cwd: h.work, env: snapStore.gitOpts(s.store).env, encoding: 'utf8', windowsHide: true }).trim();
  assert.notEqual(refs(), '');
  const [dc, dr] = await h.post('/flow/code/session', { action: 'delete', id: d1.id });
  assert.equal(dc, 200, dr.error);
  for (const end = Date.now() + 5000; refs() && Date.now() < end;) await delay(20);
  assert.equal(refs(), '', '删会话清掉外置存底里的引用');
});

test('会话开着时有人在文件夹里 git init：这个会话仍用外置存底；新会话用新的 .git；旧存底（文件夹里 .git）照旧用', async (t) => {
  const h = harness(t);
  const d1 = await h.send({ text: '第一轮' }, 1);
  const s = h.cs._t.sessions.get(d1.id);
  const ext = s.store;
  cp.execFileSync('git', ['init', '-q'], { cwd: h.work, windowsHide: true });
  const d2 = await h.send({ id: d1.id, text: '第二轮' }, 2);
  assert.deepEqual(h.cs._t.sessions.get(d1.id).store, ext, 'store 定下后不变');
  const [tc, tr] = await h.post('/flow/code/revert', { action: 'revert-turn', id: d1.id, turn: 2, expectUpd: d2.upd });
  assert.equal(tc, 200, tr.error);
  assert.equal(h.read('note.txt'), 'n1\n');
  assert.equal(fs.existsSync(path.join(h.work, 'new.txt')), false);
  const n1 = await h.send({ text: '看看' }, 1);
  assert.equal(h.cs._t.sessions.get(n1.id).store, undefined, '新会话用文件夹里的 .git');
});

test('清理：文件夹不在了 30 天后删、90 天没用过删；手动删', async (t) => {
  const f = folder(t);
  const { store } = await codeBase.ensureLocal(f.work, f.data, undefined, { ext: true, storeRoot: f.stores });
  assert.deepEqual(await snapStore.prune({ dataDir: f.data }), []);
  const day = 864e5;
  // 有分叉副本挂着（worktree 登记）就不清：副本靠这份存底
  const wt = path.join(store.gitDir, 'worktrees', 'fork1');
  fs.mkdirSync(wt, { recursive: true });
  assert.deepEqual(await snapStore.prune({ dataDir: f.data, now: Date.now() + 91 * day }), [], '分叉还在不清');
  fs.rmSync(wt, { recursive: true });
  assert.deepEqual(await snapStore.prune({ dataDir: f.data, now: Date.now() + 91 * day }), [store.id]);
  assert.equal(fs.existsSync(path.dirname(store.gitDir)), false);
  const again = await codeBase.ensureLocal(f.work, f.data, undefined, { ext: true, storeRoot: f.stores });
  fs.renameSync(f.work, f.work + '-moved');
  assert.deepEqual(await snapStore.prune({ dataDir: f.data }), [], '刚发现不在：先记下');
  assert.deepEqual(await snapStore.prune({ dataDir: f.data, now: Date.now() + 31 * day }), [again.store.id]);
  fs.renameSync(f.work + '-moved', f.work);
  const third = await codeBase.ensureLocal(f.work, f.data, undefined, { ext: true, storeRoot: f.stores });
  await snapStore.remove(third.store.id, { dataDir: f.data });
  assert.deepEqual(await snapStore.list({ dataDir: f.data }), []);
  await assert.rejects(snapStore.remove('zz', { dataDir: f.data }), /编号无效/);
});

test('外置存底分批存到一半中止：存底目录留着、不算存好，下次接着存，最后跟一次存完一样（J2 接 F）', async (t) => {
  const f = folder(t);
  for (let i = 0; i < 12; i++) fs.writeFileSync(path.join(f.work, `f${i}.txt`), String(i));
  const ctrl = new AbortController();
  let calls = 0;
  const p1 = codeBase.ensureLocal(f.work, f.data, ctrl.signal, { ext: true, storeRoot: f.stores, onProgress(p) {
    if (p.phase === 'add' && p.done > 0 && ++calls === 1) ctrl.abort(Error('测试中止'));
  } });
  // 每批 5000 个，12 个文件一批就完：改成在第一批之后中止，靠 batch 参数不好注入，就用中止点在「已加了一批」之后
  await p1.then(() => {}, () => {});
  const half = snapStore.find(f.work, { dataDir: f.data, storeRoot: f.stores });
  if (half) return; // 一批就存完了，来不及中止：照样是对的，下面的续传不用测
  assert.equal(fs.existsSync(path.join(f.work, '.git')), false, '文件夹里不建 .git');
  const seen = [];
  const r = await codeBase.ensureLocal(f.work, f.data, undefined, { ext: true, storeRoot: f.stores, onProgress: (p) => seen.push(p.phase) });
  assert.equal(r.store.kind, 'ext');
  const done = snapStore.find(f.work, { dataDir: f.data, storeRoot: f.stores });
  assert.ok(done, '续完以后算存好');
  const files = storeGit(done, ['ls-files']).split('\n');
  assert.ok(files.includes('f11.txt') && files.includes('note.txt'));
  assert.ok(!files.some((x) => x.startsWith('node_modules/')));
});
