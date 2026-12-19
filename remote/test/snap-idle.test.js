'use strict';
// 后台存底队列 + 空闲刷新（存底不卡对话 D）
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const snapIdle = require('../snap-idle.js');
const snapStore = require('../snap-store.js');
const codeBase = require('../code-base.js');
const codeView = require('../code-view.js');

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(ok, ms = 5000) { const end = Date.now() + ms; while (!ok() && Date.now() < end) await delay(5); return ok(); }
function mkTemp(t, prefix = 'snap-idle-') {
  const base = process.env.VPSC_TEST_TMP || (process.platform === 'win32' ? os.homedir() : os.tmpdir());
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(base, prefix)));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 }));
  return dir;
}
async function extFolder(t) {
  const root = mkTemp(t);
  const work = path.join(root, '素材'), stores = path.join(root, 'stores'), data = path.join(root, 'data');
  for (const d of [work, stores, data]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(work, 'a.txt'), 'a0\n');
  const { store } = await codeBase.ensureLocal(work, data, undefined, { ext: true, storeRoot: stores });
  return { root, work, stores, data, store };
}
const storeGit = (store, args) => cp.execFileSync('git', args, { cwd: store.workTree, encoding: 'utf8', windowsHide: true, env: snapStore.gitOpts(store).env }).trim();

test('队列：同时最多 1 个、同 key 同类只排一份、取消排着的和在跑的', async () => {
  const q = snapIdle.createQueue({ max: 1 });
  let running = 0, peak = 0;
  const job = (ms) => async (signal) => {
    running++; peak = Math.max(peak, running);
    try {
      await new Promise((ok, bad) => {
        const timer = setTimeout(ok, ms);
        signal.addEventListener('abort', () => { clearTimeout(timer); bad(signal.reason); }, { once: true });
      });
      return ms;
    } finally { running--; }
  };
  const a = q.enqueue('k1', 'prestore', job(40));
  const a2 = q.enqueue('k1', 'prestore', job(40));
  assert.equal(a, a2, '同一个只排一份');
  const b = q.enqueue('k2', 'refresh', job(40));
  const c = q.enqueue('k3', 'refresh', job(5000));
  assert.equal(q.list().filter((x) => x.state === 'running').length, 1);
  assert.equal(await a.promise, 40);
  assert.equal(await b.promise, 40);
  assert.ok(await until(() => c.state === 'running'));
  assert.equal(q.cancel((x) => x.key === 'k3'), 1);
  await assert.rejects(c.promise, (e) => e.name === 'AbortError');
  assert.equal(peak, 1, '全局同时最多 1 个');
  const d = q.enqueue('k4', 'refresh', job(5000));
  const e = q.enqueue('k5', 'refresh', job(10));
  q.cancel((x) => x.key === 'k5');
  await assert.rejects(e.promise, (er) => er.name === 'AbortError');
  assert.equal(e.state, 'cancelled', '排着的直接拿掉');
  q.close();
  await assert.rejects(d.promise);
  assert.throws(() => q.enqueue('k6', 'refresh', job(1)), /关闭/);
});

test('空闲刷新：只换外置存底的索引，下一轮快照照样记下手改；索引期间被人动过就不换', async (t) => {
  const f = await extFolder(t);
  const opts = { env: snapStore.gitOpts(f.store).env };
  const snap1 = await codeView.takeSnapshot(f.work, 'cs-snapidle-1', 't1-start', { ...opts, message: 't1' });
  // 两轮之间：用户手改 + 新建
  fs.writeFileSync(path.join(f.work, 'a.txt'), 'a1 手改\n');
  fs.writeFileSync(path.join(f.work, 'b.txt'), 'b\n');
  const refs0 = storeGit(f.store, ['for-each-ref']);
  const r = await snapIdle.refreshStore(f.store, { looseMax: 0 });
  assert.equal(r.refreshed, true, JSON.stringify(r));
  assert.match(storeGit(f.store, ['ls-files']), /b\.txt/, '刷新后索引里有新文件');
  assert.equal(storeGit(f.store, ['for-each-ref']), refs0, '刷新不建提交、不动引用');
  assert.ok(!fs.existsSync(path.join(f.store.gitDir, 'index.loop-idle')), '临时索引清掉了');
  // 下一轮轮前快照记下手改；恢复第 2 轮（回到 t2-start）不会冲掉手改
  const snap2 = await codeView.takeSnapshot(f.work, 'cs-snapidle-1', 't2-start', { ...opts, message: 't2', parentCommit: snap1.commit });
  assert.notEqual(snap2.tree, snap1.tree);
  assert.equal(storeGit(f.store, ['show', snap2.commit + ':a.txt']), 'a1 手改');
  assert.equal(storeGit(f.store, ['show', snap1.commit + ':a.txt']), 'a0');

  // 刷新期间索引被别人换了（轮前快照抢先）：不换
  fs.writeFileSync(path.join(f.work, 'c.txt'), 'c\n');
  const real = snapIdle.runner(f.store);
  const r2 = await snapIdle.refreshStore(f.store, {
    looseMax: 0,
    run: async (args, o) => {
      const out = await real(args, o);
      if (args[0] === 'add') { storeGit(f.store, ['add', 'a.txt']); fs.utimesSync(path.join(f.store.gitDir, 'index'), new Date(), new Date(Date.now() + 5000)); }
      return out;
    },
  });
  assert.deepEqual([r2.refreshed, r2.why], [false, 'changed']);
  assert.doesNotMatch(storeGit(f.store, ['ls-files']), /c\.txt/);
  // guard 说这段时间存底被用过：不换
  const r3 = await snapIdle.refreshStore(f.store, { looseMax: 0, guard: () => false });
  assert.deepEqual([r3.refreshed, r3.why], [false, 'used']);
  // 中止：抛出、不留临时文件
  const ctrl = new AbortController();
  ctrl.abort(Object.assign(Error('又要用了'), { name: 'AbortError' }));
  await assert.rejects(snapIdle.refreshStore(f.store, { signal: ctrl.signal }));
  assert.ok(!fs.existsSync(path.join(f.store.gitDir, 'index.loop-idle')));
  assert.ok(!fs.existsSync(path.join(f.store.gitDir, 'index.lock')));
  // 存到一半的不刷
  const meta = snapStore.readMeta(f.store);
  t.mock.method(snapStore, 'readMeta', () => ({ ...meta, building: true }));
  assert.equal((await snapIdle.refreshStore(f.store)).why, 'building');
});

test('空闲刷新：散对象多了顺手打包', async (t) => {
  const f = await extFolder(t);
  for (let i = 0; i < 12; i++) fs.writeFileSync(path.join(f.work, `f${i}.txt`), 'x' + i);
  const r = await snapIdle.refreshStore(f.store, { looseMax: 5 });
  assert.equal(r.refreshed, true);
  assert.equal(r.packed, true);
  assert.match(storeGit(f.store, ['count-objects', '-v']), /^count: 0$/m);
});

test('空闲刷新调度：到点且没人用才排队；touch 取消到点前的、中止在跑的', async (t) => {
  const q = snapIdle.createQueue();
  t.after(() => q.close());
  const store = { kind: 'ext', id: '0123456789abcdef', gitDir: path.join(os.tmpdir(), 'nope-git'), workTree: os.tmpdir() };
  const calls = [];
  let busy = false;
  let release;
  const refresh = async (s, { signal, guard }) => {
    calls.push(guard());
    await new Promise((ok, bad) => { release = ok; signal.addEventListener('abort', () => bad(signal.reason), { once: true }); });
    return { refreshed: guard() };
  };
  const r = snapIdle.createIdleRefresher({ queue: q, delayMs: 30, busy: () => busy, refresh });
  t.after(() => r.close());
  assert.equal(r.schedule(store), true);
  assert.equal(r.schedule({ kind: 'folder' }), false, '文件夹自己的 .git 不刷');
  r.touch(store, { cancel: true }); // 新的一轮开始：取消
  assert.equal(r.pending(store), false);
  const t0 = Date.now();
  r.schedule(store); r.touch(store); // 到点前审阅了一下：往后推，不取消
  assert.equal(r.pending(store), true);
  assert.ok(await until(() => calls.length > 0));
  assert.ok(Date.now() - t0 >= 25, '推后了');
  release(); calls.length = 0;
  await until(() => q.list().length === 0);
  assert.equal(calls.length, 0);
  busy = true; r.schedule(store); await until(() => !r.pending(store));
  assert.equal(calls.length, 0, '有会话在跑不刷');
  busy = false; r.schedule(store); await until(() => calls.length > 0);
  assert.deepEqual(calls, [true]);
  const task = q.find(snapIdle.storeKey(store));
  r.touch(store); // 刷到一半新的一轮开始
  await assert.rejects(task.promise, (e) => e.name === 'AbortError');
  assert.equal(q.list().length, 0);
});

test('大文件夹不被 30 秒卡住（J2）：Code 页后台存底的遍历都不设时限，用户改动照样进存底', async (t) => {
  const pm = require('../../local/project-map.js');
  const real = pm.walkFolder;
  const deadlines = [];
  t.mock.method(pm, 'walkFolder', (root, o = {}) => { deadlines.push(o.deadline); return real(root, o); });
  const f = await extFolder(t);
  assert.ok(deadlines.length >= 1);
  assert.ok(deadlines.every((d) => d === undefined || d === Infinity), '没有截止时间：' + deadlines.join(','));
  assert.equal(snapStore.readMeta(f.store).building, false);
  assert.equal(codeBase.whyNot(Error('「x」文件太多')), '文件太多（排除依赖和缓存后超过 30 万个或 10 GB），存底会很慢');
});

// ---------------------------------------------------------------- 接进 Code 会话：预存 + 空闲刷新
const createCodeSession = require('../code-session.js');
const { waitFor } = require('./helpers/wait-for.js');
function later() { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; }
const plain = (dir, ...args) => cp.execFileSync('git', args, { cwd: dir, stdio: 'ignore', windowsHide: true });
function fakeClaude(dir) {
  const file = path.join(dir, 'idle-claude.js');
  fs.writeFileSync(file, `
const fs = require('node:fs'), path = require('node:path');
const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const prompt = fs.readFileSync(0, 'utf8');
emit({ type: 'system', subtype: 'init', session_id: 'idle-sid', model: 'claude-sonnet-5-5', cwd: process.cwd(), tools: ['Write'] });
if (prompt.includes('[WRITE]')) fs.writeFileSync(path.join(process.cwd(), 'out.txt'), prompt.length + '\\n');
emit({ type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } });
emit({ type: 'result', session_id: 'idle-sid', total_cost_usd: 0 });
`);
  return { cmd: process.execPath, args: [file] };
}
function sessionHarness(t, { ensure = 'manual', idleMs = 60000 } = {}) {
  const root = mkTemp(t, 'snap-idle-cs-');
  const home = path.join(root, 'home'), conf = path.join(root, 'conf'), bins = path.join(root, 'bins'), stores = path.join(root, 'stores');
  const proj = path.join(home, 'proj'), other = path.join(home, 'other');
  for (const d of [home, conf, bins, proj, other, stores]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(proj, 'a.txt'), 'hello\n');
  fs.writeFileSync(path.join(other, 'b.txt'), 'b\n');
  const baseCalls = [];
  const ensureBase = ensure === 'manual' ? (dir, { signal, onProgress } = {}) => {
    const d = later();
    baseCalls.push({ dir, d, signal, onProgress });
    signal?.addEventListener('abort', () => d.reject(signal.reason), { once: true });
    return d.promise.then(() => {
      plain(dir, 'init', '-q'); plain(dir, 'add', '-A');
      plain(dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'base', '--allow-empty');
      return { hybrid: false };
    });
  } : null;
  const cs = createCodeSession({
    HOME: home, CONF_DIR: conf,
    local: { env: { VPSC_LOCAL_CONTROL: '1' }, dirs: () => [proj, other] },
    bins: { claude: fakeClaude(bins) },
    getNodes: () => [],
    sideChatAsk: async () => ({ answer: '', model: '', cost: 0 }),
    cliCaps: { claude: { supportsAuto: true, supportsPromptTool: true, supportsSettings: true, defaultTools: ['Write'], probed: true } },
    platformName: process.platform,
    autoBase: true,
    ...(ensureBase && { ensureBase }),
    snapStoreRoot: stores,
    snapIdleMs: idleMs,
    gateGraceMs: 60000,
  });
  t.after(() => cs.close());
  const get = (p, q = {}) => cs.handle(p, 'GET', new URLSearchParams(q), async () => ({}), 'console');
  const post = (p, b = {}) => cs.handle(p, 'POST', new URLSearchParams(), async () => b, 'console');
  const detail = async (id) => (await get('/flow/code/session', { id }))[1];
  const idle = (id) => waitFor(async () => { const d = await detail(id); return !d.running ? d : null; }, { timeout: 60000, message: '这一轮没结束' });
  return { root, proj, other, conf, stores, cs, post, detail, idle, baseCalls };
}

test('预存（D）：选了文件夹没发消息就开始存；重复点只回进度；开聊接着等这一份；换文件夹让位', async (t) => {
  const h = sessionHarness(t);
  const [c, r] = await h.post('/flow/code/session', { action: 'prestore', cwd: h.proj });
  assert.equal(c, 200, r.error);
  assert.ok(['queued', 'scanning', 'storing'].includes(r.state), r.state);
  await waitFor(() => h.baseCalls.length === 1, '没发消息存底就该开始了');
  h.baseCalls[0].onProgress({ phase: 'store', done: 3, total: 10 });
  const [, again] = await h.post('/flow/code/session', { action: 'prestore', cwd: h.proj });
  assert.deepEqual([again.state, again.phase, again.done, again.total], ['storing', 'store', 3, 10]);
  assert.equal(h.baseCalls.length, 1, '重复点不重开');
  // 开聊：这一轮的闸门接着等预存那一份
  const [c2, b2] = await h.post('/flow/code/session', { action: 'send', executor: 'claude', cwd: h.proj, permMode: 'auto-edit', text: '[WRITE] 改一下' });
  assert.equal(c2, 200, b2.error);
  h.baseCalls[0].d.resolve();
  const done = await h.idle(b2.id);
  assert.equal(h.baseCalls.length, 1, '开聊没另起一份存底');
  assert.equal(done.turns.at(-1).canRevert, true);
  assert.equal((await h.post('/flow/code/session', { action: 'prestore', cwd: h.proj }))[1].state, 'ready');
  // 单独建会话（不发消息）也在后台存；换了文件夹，前一个没人等的让位
  const [c3, s3] = await h.post('/flow/code/session', { action: 'create', executor: 'claude', cwd: h.other });
  assert.equal(c3, 200, s3.error);
  await waitFor(() => h.baseCalls.length === 2, '建会话就该开始存底');
  assert.equal(s3.isGit, false, '建会话不等存底');
  const p3 = h.cs._t.sessions.get(s3.id);
  assert.equal(p3.baseWanted, true);
});

test('预存让位：换了文件夹，前一个没人等的预存中止（分批存底下次接着存）', async (t) => {
  const h = sessionHarness(t);
  await h.post('/flow/code/session', { action: 'prestore', cwd: h.proj });
  await waitFor(() => h.baseCalls.length === 1);
  await h.post('/flow/code/session', { action: 'prestore', cwd: h.other });
  await waitFor(() => h.baseCalls[0].signal.aborted, '前一个没中止');
  await waitFor(() => h.baseCalls.length === 2, '后一个没开始');
  assert.equal(h.baseCalls[1].dir, h.other);
  assert.equal((await h.post('/flow/code/session', { action: 'prestore', cwd: h.proj }))[1].state, 'queued', '再选回来接着排');
});

test('空闲刷新接进会话：一轮结束空下来刷新外置存底；两轮之间手改的文件，恢复下一轮不会冲掉', async (t) => {
  const h = sessionHarness(t, { ensure: 'real', idleMs: 50 });
  const [c, b] = await h.post('/flow/code/session', { action: 'send', executor: 'claude', cwd: h.proj, permMode: 'auto-edit', text: '[WRITE] 第一轮' });
  assert.equal(c, 200, b.error);
  await h.idle(b.id);
  const s = h.cs._t.sessions.get(b.id);
  assert.equal(s.store?.kind, 'ext', '建了外置存底');
  assert.equal(fs.existsSync(path.join(h.proj, '.git')), false);
  fs.writeFileSync(path.join(h.proj, 'hand.txt'), '手改\n');
  await waitFor(() => storeGit(s.store, ['ls-files']).includes('hand.txt'), { timeout: 30000, message: '空闲刷新没把手改的文件记进存底索引' });
  const [c2] = await h.post('/flow/code/session', { action: 'send', id: b.id, text: '[WRITE] 第二轮，长一点' });
  assert.equal(c2, 200);
  const d2 = await h.idle(b.id);
  const turn = d2.turns.at(-1);
  assert.equal(turn.canRevert, true);
  const [rc, rr] = await h.post('/flow/code/revert', { action: 'revert-turn', id: b.id, turn: turn.n });
  assert.equal(rc, 200, rr.error);
  assert.equal(fs.readFileSync(path.join(h.proj, 'hand.txt'), 'utf8'), '手改\n', '手改的文件还在');
});
