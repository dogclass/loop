'use strict';
// 存底不卡对话 F 第二波己：外置存底（文件夹里没有 .git）的会话也能分叉、带回（含冲突 / 先检查）、删分叉清理，
// 结果和文件夹里 .git 的一样；执行者环境里始终没有 GIT_DIR / GIT_WORK_TREE。单跳见 flow-solo.test.js 末尾。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const snapStore = require('../snap-store.js');
const createCodeSession = require('../code-session.js');

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
function mkTemp(t, prefix = 'snap-fork-') {
  // 放 VPSC_TEST_TMP；没设就放主目录（Windows 系统临时目录在 AppData 里，是不能存底的受保护位置）
  const base = process.env.VPSC_TEST_TMP || (process.platform === 'win32' ? os.homedir() : os.tmpdir());
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(base, prefix)));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 }));
  return dir;
}
const key = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));

// 假 Claude：每次把自己的工作目录和 GIT_* 环境记进 probes.jsonl。分叉没接上对话时下一句会带前面的记录，所以先认分叉里的口令
function makeFakeClaude(root) {
  const script = path.join(root, 'fake-claude.js');
  fs.writeFileSync(script, `'use strict';
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('claude 2.1.331'); process.exit(0); }
if (args.includes('--help')) { console.log('--permission-mode default acceptEdits auto plan --permission-prompt-tool'); process.exit(0); }
const toolsIdx = args.indexOf('--tools');
if (toolsIdx >= 0 && args[toolsIdx + 1] === 'default') { console.log(JSON.stringify({ type: 'system', subtype: 'init', tools: ['Read', 'Write'] })); process.exit(0); }
const p = fs.readFileSync(0, 'utf8');
const sid = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : 'sid-' + Date.now();
if (p.trim() === '/context') { console.log(JSON.stringify({ type: 'result', session_id: sid, total_cost_usd: 0, result: '' })); process.exit(0); }
const cwd = process.cwd();
fs.appendFileSync(${JSON.stringify(path.join(root, 'probes.jsonl'))}, JSON.stringify({ cwd, gitDir: process.env.GIT_DIR || null, workTree: process.env.GIT_WORK_TREE || null }) + '\\n');
if (p.includes('副本改')) {
  fs.writeFileSync(path.join(cwd, 'note.txt'), 'fork\\n');
  fs.writeFileSync(path.join(cwd, 'add.txt'), 'a\\n');
} else if (p.includes('第一轮')) {
  fs.writeFileSync(path.join(cwd, 'note.txt'), 'n1\\n');
}
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sid, model: 'claude-sonnet-5-5', tools: ['Write'] }));
console.log(JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 50 }, content: [{ type: 'text', text: 'ok' }] } }));
console.log(JSON.stringify({ type: 'result', session_id: sid, total_cost_usd: 0.001 }));
`);
  return { cmd: process.execPath, args: [script] };
}

// ext=true：文件夹里没有 .git，会话建外置存底；ext=false：文件夹里先 git init（旧做法）
function harness(t, ext) {
  const root = mkTemp(t);
  const work = path.join(root, '素材 文件夹'), stores = path.join(root, 'stores'), data = path.join(root, 'data'), home = path.join(root, 'home');
  for (const d of [work, stores, data, home]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(work, 'note.txt'), 'n0\n');
  fs.writeFileSync(path.join(work, 'keep.txt'), 'k\n');
  if (!ext) {
    const g = (args) => cp.execFileSync('git', args, { cwd: work, windowsHide: true });
    g(['init', '-q']);
    g(['config', 'core.autocrlf', 'false']);
    g(['add', '-A']);
    g(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init']);
  }
  const cs = createCodeSession({
    HOME: home, CONF_DIR: data, local: { env: { VPSC_LOCAL_CONTROL: '1' }, dirs: () => [work] },
    bins: { claude: makeFakeClaude(root) }, getNodes: () => [], platformName: process.platform,
    autoBase: true, snapStoreRoot: stores,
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
    const [c, b] = await post('/flow/code/session', { action: 'send', executor: 'claude', cwd: work, ...body });
    assert.equal(c, 200, b.error);
    return idle(b.id, n);
  };
  const read = (name) => fs.readFileSync(path.join(work, name), 'utf8');
  const probes = () => fs.readFileSync(path.join(root, 'probes.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  return { root, work, stores, data, cs, get, post, send, read, probes };
}

// 原目录那一侧的 Git（外置存底带环境变量，文件夹里的 .git 不带）
function origGit(h, store, args) {
  const env = snapStore.isExt(store) ? snapStore.gitOpts(store).env : process.env;
  return cp.execFileSync('git', args, { cwd: h.work, env, encoding: 'utf8', windowsHide: true }).trim();
}

async function scenario(t, ext) {
  const h = harness(t, ext);
  const d1 = await h.send({ text: '第一轮' }, 1);
  const src = h.cs._t.sessions.get(d1.id);
  const store = src.store;
  assert.equal(snapStore.isExt(store), ext, ext ? '用外置存底' : '用文件夹里的 .git');
  assert.equal(fs.existsSync(path.join(h.work, '.git')), !ext);

  // 分叉：从第 1 轮结束的快照检出独立副本
  const [fc, fk] = await h.post('/flow/code/session', { action: 'fork', id: d1.id, turn: 1 });
  assert.equal(fc, 200, fk.error);
  const ns = h.cs._t.sessions.get(fk.id);
  assert.equal(ns.forkOf.copy ?? Boolean(ns.forkOf.commit), true);
  const forkRoot = ns.forkOf.root;
  assert.ok(key(forkRoot).startsWith(key(path.join(h.data, 'flow', 'code-forks'))), '副本目录照旧在数据目录下');
  assert.equal(ns.store, undefined, '副本带 .git 文件，按文件夹里的 .git 用');
  if (ext) assert.equal(ns.forkOf.store?.gitDir, store.gitDir, '记下原目录的外置存底');
  else assert.equal(ns.forkOf.store, undefined);
  assert.equal(fs.readFileSync(path.join(ns.cwd, 'note.txt'), 'utf8'), 'n1\n');
  assert.equal(fs.existsSync(path.join(h.work, '.git')), !ext, '分叉不在原目录里建 .git');
  const forkRefs = () => origGit(h, store, ['for-each-ref', '--format=%(refname)', 'refs/vpsc/code/' + ns.id + '/']).split('\n').filter(Boolean).map((r) => r.split('/').pop()).sort();
  assert.deepEqual(forkRefs(), ['base', 't1-end', 't1-start'], '快照引用复制给分叉');

  // 在副本里做一轮：原目录不动；副本的快照 / 审阅照常
  const d2 = await h.send({ id: ns.id, text: '副本改' }, 2);
  assert.equal(h.read('note.txt'), 'n1\n', '原目录不动');
  assert.equal(fs.existsSync(path.join(h.work, 'add.txt')), false);
  const [, v2] = await h.get('/flow/code/view', { id: ns.id, scope: 'turn', turn: String(d2.turns.at(-1).n) });
  assert.match(v2.patch, /add\.txt/);
  assert.match(v2.patch, /\+fork/);

  // 先检查（不写）
  const [dc, dry] = await h.post('/flow/code/session', { action: 'bring-back', id: ns.id, dryRun: true });
  assert.equal(dc, 200, dry.error);
  assert.equal(h.read('note.txt'), 'n1\n', '先检查不写');
  // 冲突：原目录的 note.txt 被别处改了 → 一个都不写
  fs.writeFileSync(path.join(h.work, 'note.txt'), 'user\n');
  const [cc, clash] = await h.post('/flow/code/session', { action: 'bring-back', id: ns.id });
  assert.equal(cc, 200, clash.error);
  assert.equal(h.read('note.txt'), 'user\n');
  assert.equal(fs.existsSync(path.join(h.work, 'add.txt')), false, '有冲突就一个都不写');
  // 摆回去再带回
  fs.writeFileSync(path.join(h.work, 'note.txt'), 'n1\n');
  const [bc, back] = await h.post('/flow/code/session', { action: 'bring-back', id: ns.id });
  assert.equal(bc, 200, back.error);
  const after = { note: h.read('note.txt'), add: h.read('add.txt'), keep: h.read('keep.txt') };

  // 删分叉：副本目录删掉、存底的 worktree 登记清掉、分叉的快照引用清掉；原会话的引用还在
  const [xc, xr] = await h.post('/flow/code/session', { action: 'delete', id: ns.id });
  assert.equal(xc, 200, xr.error);
  for (const end = Date.now() + 5000; (fs.existsSync(forkRoot) || forkRefs().length) && Date.now() < end;) await delay(20);
  assert.equal(fs.existsSync(forkRoot), false, '副本目录删掉');
  assert.deepEqual(forkRefs(), [], '分叉的快照引用清掉');
  const worktrees = origGit(h, store, ['worktree', 'list', '--porcelain']).split(/\r?\n/).filter((l) => l.startsWith('worktree '));
  assert.equal(worktrees.length, 1, '存底的 worktree 登记清掉');
  assert.notEqual(origGit(h, store, ['for-each-ref', 'refs/vpsc/code/' + d1.id + '/']), '', '原会话的引用还在');
  assert.equal(fs.existsSync(path.join(h.work, '.git')), !ext, '外置存底的文件夹从头到尾没有 .git');

  // 执行者环境里始终没有存底的环境变量；第 2 次是在副本里跑的
  const ps = h.probes();
  assert.equal(ps.length, 2);
  for (const p of ps) assert.deepEqual([p.gitDir, p.workTree], [null, null], '执行者环境里没有 GIT_DIR / GIT_WORK_TREE');
  assert.ok(key(ps[1].cwd).startsWith(key(forkRoot)), '分叉那一轮在副本里跑');

  const strip = (r) => ({ ok: r.ok, ...(r.empty && { empty: true }), ...(r.conflict && { conflict: true, conflicts: [...r.conflicts].sort() }), files: r.files.map((f) => f.path).sort() });
  return { dry: strip(dry), clash: strip(clash), back: strip(back), after };
}

test('外置存底会话分叉、带回（先检查 / 冲突 / 带回）、删分叉清理：和文件夹里 .git 的结果一样', async (t) => {
  const folder = await scenario(t, false);
  const ext = await scenario(t, true);
  assert.deepEqual(folder.dry, { ok: true, files: ['add.txt', 'note.txt'] });
  assert.equal(folder.clash.ok, false);
  assert.deepEqual(folder.clash.conflicts, ['note.txt']);
  assert.deepEqual(folder.after, { note: 'fork\n', add: 'a\n', keep: 'k\n' });
  assert.deepEqual(ext, folder);
});
