'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const path = require('node:path');

const shadow = require('../shadow.js');
const cloudAccount = require('../cloud-account.js');
const pluginSandbox = require('../plugin-sandbox.js');
const { partialWrite } = require('./fixtures/partial-write.js');
const { isolatedModule } = require('./fixtures/isolated-module.js');

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test('影子仓库配置和会话原子替换，失败分别返回调用方和钩子日志', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-state-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = require.resolve('../shadow.js'), dir = path.join(home, '.config/vpsc/shadow');
  const conf = path.join(dir, 'conf.json'), session = path.join(dir, 'sessions/round.json');
  fs.mkdirSync(path.dirname(session), { recursive: true });
  fs.writeFileSync(conf, '{"on":true}\n');
  fs.writeFileSync(session, '{"prompt":"上次"}');
  const mocks = { os: { homedir: () => home }, './sync.js': {
    rest: async () => ({ status: 200, body: [{ id: 'demo', path: home, type: 'sendreceive' }] }),
  } };
  const timer = () => ({ unref() {} });
  const { handle } = isolatedModule(file, mocks, { setTimeout: timer, setInterval: timer })({});
  async function save() {
    let result;
    await handle(null, null, '/shadow/conf', 'POST', null, (_, status, body) => { result = { status, body }; },
      async () => ({ folder: 'demo', extra: ['秘密.txt'] }));
    return result;
  }
  await partialWrite(t, conf, async () => {
    const r = await save();
    assert.equal(r.status, 400);
    assert.match(r.body.error, /配置保存失败/);
  });
  assert.equal((await save()).status, 200);
  assert.equal(fs.readFileSync(conf, 'utf8'), '{"on":true,"extra":{"demo":["秘密.txt"]}}\n');

  // 走真实 hook 命令入口，不连接同步服务，也不启动 git。
  mocks['./sync.js'].rest = async () => ({ status: 200, body: [] });
  const data = { prompt: '新一轮', t: 123, slot: 'demo' };
  const run = () => new Promise(resolve => isolatedModule(file, mocks, { process: {
    argv: ['node', file, 'hook'], exit: resolve, env: {
      VPSC_SHADOW_JOB: JSON.stringify({ ev: 'UserPromptSubmit', cwd: home, sid: 'round', ...data }),
    },
  } }));
  await partialWrite(t, session, run);
  assert.match(fs.readFileSync(path.join(dir, 'shadow.log'), 'utf8'), /会话记录保存失败/);
  await run();
  assert.deepEqual(JSON.parse(fs.readFileSync(session)), data);
  if (process.platform !== 'win32') for (const f of [session, conf]) assert.equal(fs.statSync(f).mode & 0o777, 0o600);
});

test('忽略规则写坏前中止存档，大文件清单写失败可重试且不丢旧清单', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-ignore-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const { snapLocked } = isolatedModule(require.resolve('../shadow.js'), { os: { homedir: () => home } });
  const folder = { id: 'demo', path: home }, calls = [];
  const repo = path.join(home, 'repo'), exclude = path.join(repo, 'info/exclude'), big = path.join(home, 'big.json');
  fs.mkdirSync(path.dirname(exclude), { recursive: true });
  fs.writeFileSync(exclude, '原规则\n');
  fs.writeFileSync(big, '["已删除.bin"]');
  if (process.platform !== 'win32') { fs.chmodSync(exclude, 0o640); fs.chmodSync(big, 0o600); }
  const save = () => snapLocked(folder, 'manual', {}, '', {
    gitDir: () => repo, bigFile: () => big, ensureRepo: async () => {},
    rest: async () => ({ status: 200, body: { ignore: ['*.私有'] } }),
    git: async (_, args) => { calls.push(args[0]); return { code: 0, out: '' }; },
  });
  await partialWrite(t, exclude, () => assert.rejects(save(), /忽略规则保存失败/));
  assert.deepEqual(calls, [], '规则没有换好前不能暂存任何文件');
  await partialWrite(t, big, save);
  assert.ok(calls.includes('add'));
  assert.match(fs.readFileSync(exclude, 'utf8'), /\*\.私有\n/);
  assert.match(fs.readFileSync(path.join(home, '.config/vpsc/shadow/shadow.log'), 'utf8'), /大文件清单保存失败/);
  await save();
  assert.deepEqual(JSON.parse(fs.readFileSync(big)), []);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(exclude).mode & 0o777, 0o640);
    assert.equal(fs.statSync(big).mode & 0o777, 0o600);
  }
});

test('L2-13：影子仓库拉取忽略规则失败时中止且不执行 add/commit；并发遇陈旧锁原子接管只允许一个进入临界区', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-l213-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workDir = path.join(root, 'work');
  const shadowDir = path.join(root, 'shadow');
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(shadowDir, { recursive: true });
  fs.writeFileSync(path.join(workDir, 'note.txt'), 'hello\n');
  const folder = { id: 'demo', path: workDir, label: 'Demo' };
  const gitDirFn = (id) => path.join(shadowDir, id + '.git');
  const bigFileFn = (id) => path.join(shadowDir, id + '.big.json');

  // 1. 正例：取忽略规则返回非 200 或抛错时，中止同步，绝不调用 git add / commit
  const callsFail = [];
  const fakeGitFail = async (_f, args) => {
    callsFail.push(args[0]);
    return { code: 0, out: '', err: '' };
  };
  await assert.rejects(
    () => shadow.snapLocked(folder, 'manual', {}, '', {
      git: fakeGitFail,
      gitDir: gitDirFn,
      bigFile: bigFileFn,
      rest: async () => ({ status: 503, body: {} }),
    }),
    /忽略规则/,
  );
  assert.ok(!callsFail.includes('add') && !callsFail.includes('commit'), '失败时不得执行 add / commit');

  await assert.rejects(
    () => shadow.snapLocked(folder, 'manual', {}, '', {
      git: fakeGitFail,
      gitDir: gitDirFn,
      bigFile: bigFileFn,
      rest: async () => { throw new Error('ECONNREFUSED'); },
    }),
    /ECONNREFUSED/,
  );
  assert.ok(!callsFail.includes('add') && !callsFail.includes('commit'));

  // 2. 反例：取忽略规则返回 200 时正常完成 add / commit
  const callsOk = [];
  const hash = await shadow.snapLocked(folder, 'manual', {}, 'test-snap', {
    git: async (_f, args) => {
      callsOk.push(args[0]);
      if (args[0] === 'rev-parse' && args.includes('--verify')) return { code: 1, out: '', err: '' };
      if (args[0] === 'rev-parse' && args[1] === 'HEAD') return { code: 0, out: 'abcdef1234567\n', err: '' };
      return { code: 0, out: '', err: '' };
    },
    gitDir: gitDirFn,
    bigFile: bigFileFn,
    rest: async () => ({ status: 200, body: { ignore: ['*.tmp'] } }),
  });
  assert.equal(hash, 'abcdef1234567');
  assert.ok(callsOk.includes('add') && callsOk.includes('commit'));

  // 3. 正例：两个并发 withLock 遇到同一个陈旧锁，只有一个进入临界区（第二个必须等第一个释放）
  const lockPath = path.join(shadowDir, 'race.git.lock');
  fs.writeFileSync(lockPath, 'stale-owner');
  const nowMs = 1_700_000_000_000;
  const oldSec = (nowMs - 20 * 60e3) / 1000;
  fs.utimesSync(lockPath, oldSec, oldSec);

  let active = 0;
  let maxActive = 0;
  const order = [];
  let firstWinner = 0;
  const firstEntered = deferred();
  const firstRelease = deferred();
  let released = false;
  let waiters = [];
  let onWait = null;
  const waitForLoser = () => (waiters.length ? Promise.resolve() : new Promise((r) => { onWait = r; }));
  const fakeWait = () => {
    if (released) return new Promise((r) => setImmediate(r));
    return new Promise((r) => {
      waiters.push(r);
      if (onWait) { const cb = onWait; onWait = null; cb(); }
    });
  };
  const wakeAll = () => { const list = waiters; waiters = []; for (const r of list) r(); };

  const makeWorker = (id) => shadow.withLock({ id: 'race' }, async () => {
    active++;
    maxActive = Math.max(maxActive, active);
    order.push('enter:' + id);
    if (!firstWinner) {
      firstWinner = id;
      firstEntered.resolve();
      await firstRelease.promise;
    }
    order.push('exit:' + id);
    active--;
    return 'r' + id;
  }, 90e3, { lockPath, now: () => nowMs, wait: fakeWait });

  const p1 = makeWorker(1);
  const p2 = makeWorker(2);

  await firstEntered.promise;
  // 等竞争落败的一方真正进入等待，唤醒一次再等它重新入队，确认第一个未释放前绝不双进临界区
  await waitForLoser();
  assert.equal(maxActive, 1, '陈旧锁接管不能让两个并发调用同时进入临界区');
  assert.equal(active, 1);
  wakeAll();
  await waitForLoser();
  assert.equal(maxActive, 1, '陈旧锁接管不能让两个并发调用同时进入临界区');
  assert.equal(active, 1);

  released = true;
  firstRelease.resolve();
  const firstP = firstWinner === 1 ? p1 : p2;
  await firstP;
  wakeAll();
  const [res1, res2] = await Promise.all([p1, p2]);
  assert.equal(maxActive, 1);
  assert.equal(order.length, 4);
  assert.equal(order[0].startsWith('enter:'), true);
  assert.equal(order[1].startsWith('exit:'), true);
  assert.equal(order[2].startsWith('enter:'), true);
  assert.equal(order[3].startsWith('exit:'), true);
  assert.deepEqual([res1, res2].sort(), ['r1', 'r2']);
  assert.equal(fs.existsSync(lockPath), false, '退出后锁文件应已释放');

  // 4. 反例：无锁时正常加锁并释放
  const normal = await shadow.withLock({ id: 'clean' }, async () => {
    assert.equal(fs.existsSync(path.join(shadowDir, 'clean.git.lock')), true);
    return 'ok';
  }, 5000, { lockDir: shadowDir });
  assert.equal(normal, 'ok');
  assert.equal(fs.existsSync(path.join(shadowDir, 'clean.git.lock')), false);
});

test('L2-14：relay 请求 401 清理过期中继令牌；setBase 先清旧政策再原子保存且写失败不留新地址+旧同意', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-l214-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, 'cloud.json');
  const relayFile = path.join(dir, 'cloud-relay.token');
  const relayTok = 'lr1_' + 'z'.repeat(43);

  fs.writeFileSync(stateFile, JSON.stringify({
    policy: { version: '2', url: 'https://example.test/privacy', summary: 'old policy' },
    policyLater: '2',
  }));
  fs.writeFileSync(relayFile, JSON.stringify({ base: cloudAccount.DEFAULT_BASE, token: relayTok }));

  let failWrite = false;
  const plat = {
    privateRead: (f) => fs.readFileSync(f, 'utf8'),
    privateWrite: (f, v) => {
      if (failWrite && path.basename(f) === 'cloud.json') throw new Error('disk full');
      fs.writeFileSync(f, v);
    },
  };

  // 1. 正例：带 relay token 的请求返回 401 后，relayExpired 被调用并清理本地失效中继令牌
  const a1 = cloudAccount({
    dir, platform: plat, autoPoll: false,
    fetchImpl: async () => new Response(JSON.stringify({ error: 'relay_expired', message: '中继令牌已过期' }), { status: 401 }),
  });
  assert.equal(a1.relayToken(), relayTok);
  await assert.rejects(() => a1.policyAgree('2'), (e) => e.status === 401);
  assert.equal(a1.relayToken(), '', '401 后应清理失效中继令牌');
  assert.equal(fs.existsSync(relayFile), false, '磁盘上的失效 relay 令牌文件应被删除');

  // 2. 正例：setBase 写失败（注入）时，绝不出现「新地址 + 旧同意」
  failWrite = true;
  assert.throws(() => a1.setBase('https://other.example.test'), /disk full/);
  const afterFailDisk = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(afterFailDisk.base, undefined, '写失败后磁盘仍保留旧地址');
  assert.equal(afterFailDisk.policy?.version, '2');
  assert.equal(a1.base(), cloudAccount.DEFAULT_BASE);

  // 3. 正例 & 反例：setBase 正常切换后，磁盘上一次原子写同时写入新地址且清掉旧同意记录
  failWrite = false;
  a1.setBase('https://other.example.test');
  const afterOkDisk = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(afterOkDisk.base, 'https://other.example.test');
  assert.equal(afterOkDisk.policy, undefined, '换地址后磁盘绝不能残留旧政策同意记录');
  assert.equal(afterOkDisk.policyLater, undefined);
  assert.equal(a1.status().policy, null);
});

test('L2-15：插件沙箱复制限大小/文件数、复制中途 abort 清暂存、启动清理超时残留，Win/Linux 均正常加载', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-l215-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data');
  const smallWork = path.join(root, 'small-work');
  const bigBytesWork = path.join(root, 'big-bytes-work');
  const bigCountWork = path.join(root, 'big-count-work');
  for (const d of [dataDir, path.join(smallWork, 'node_modules', 'pkg'), bigBytesWork, bigCountWork]) {
    fs.mkdirSync(d, { recursive: true });
  }
  fs.writeFileSync(path.join(smallWork, 'hello.txt'), 'ok');
  fs.writeFileSync(path.join(smallWork, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;\n');
  fs.writeFileSync(path.join(bigBytesWork, 'blob.bin'), Buffer.alloc(4096, 0x41));
  for (let i = 0; i < 6; i++) fs.writeFileSync(path.join(bigCountWork, `f${i}.txt`), 'x');

  const manifest = {
    id: 'demo.verifier', type: 'verifier', entry: 'index.js',
    permissions: { fs: 'workdir-read', net: [], secrets: [] },
  };
  const files = new Map([['index.js', Buffer.from('module.exports = {};\n')]]);
  const fakeWinBox = {
    account: {
      changing: () => 'ready',
      passed: () => true,
      compile: async () => {},
      helper: () => 'fake-helper.exe',
    },
    readConfig: () => ({}),
    maintenance: () => ({ status: () => ({ phase: 'ready', health: {} }) }),
  };

  // 1. 正例：启动时清理超过 1 小时的 .plugin-* 残留，保留 1 小时内的新残留（含 runSandbox 首次自动触发）
  const staleDir = path.join(dataDir, '.plugin-old');
  const freshDir = path.join(dataDir, '.plugin-new');
  fs.mkdirSync(staleDir);
  fs.mkdirSync(freshDir);
  const nowMs = 1_700_000_000_000;
  const oldSec = (nowMs - 2 * 3600e3) / 1000;
  const freshSec = (nowMs - 10 * 60e3) / 1000;
  fs.utimesSync(staleDir, oldSec, oldSec);
  fs.utimesSync(freshDir, freshSec, freshSec);

  const bootRes = await pluginSandbox.runSandbox(manifest, files, { cwd: smallWork, files: [], job: { id: 'j0' } }, {
    dataDir, platformName: 'linux', linuxModeImpl: async () => 'outer', now: () => nowMs,
    invokeImpl: async () => ({ ok: true, side: 'boot' }),
  });
  assert.deepEqual(bootRes, { ok: true, side: 'boot' });
  assert.equal(fs.existsSync(staleDir), false, 'runSandbox 首次启动时必须自动清理超过 1 小时的残留目录');
  assert.equal(fs.existsSync(freshDir), true, '1 小时内的暂存目录必须保留');
  fs.rmSync(freshDir, { recursive: true, force: true });

  // 2. 正例：Windows 分支超过字节上限 / 文件数上限被拒，且不留任何 .plugin-* 残留
  await assert.rejects(
    () => pluginSandbox.runSandbox(manifest, files, { cwd: bigBytesWork, files: [], job: { id: 'j1' } }, {
      dataDir, platformName: 'win32', maxBytes: 1024, maxFiles: 100, winBox: fakeWinBox,
      invokeImpl: async () => ({ ok: true }),
    }),
    /大小超过/,
  );
  assert.deepEqual(fs.readdirSync(dataDir).filter(n => n.startsWith('.plugin-')), [], '超字节上限拒后不应有暂存残留');

  await assert.rejects(
    () => pluginSandbox.runSandbox(manifest, files, { cwd: bigCountWork, files: [], job: { id: 'j2' } }, {
      dataDir, platformName: 'win32', maxBytes: 1024 * 1024, maxFiles: 3, winBox: fakeWinBox,
      invokeImpl: async () => ({ ok: true }),
    }),
    /文件数超过/,
  );
  assert.deepEqual(fs.readdirSync(dataDir).filter(n => n.startsWith('.plugin-')), [], '超文件数上限拒后不应有暂存残留');

  // 3. 正例：复制中途 abort 后抛出取消错误且删除暂存目录
  const ac = new AbortController();
  const origCopy = fsp.copyFile;
  let copyCalls = 0;
  const mockCopy = t.mock.method(fsp, 'copyFile', async (src, dst) => {
    copyCalls++;
    const r = await origCopy.call(fsp, src, dst);
    if (copyCalls === 2) ac.abort();
    return r;
  });
  await assert.rejects(
    () => pluginSandbox.runSandbox(manifest, files, { cwd: bigCountWork, files: [], job: { id: 'j3' } }, {
      dataDir, platformName: 'win32', maxBytes: 1024 * 1024, maxFiles: 100, signal: ac.signal, winBox: fakeWinBox,
      invokeImpl: async () => ({ ok: true }),
    }),
    /取消/,
  );
  mockCopy.mock.restore();
  assert.deepEqual(fs.readdirSync(dataDir).filter(n => n.startsWith('.plugin-')), [], '中途 abort 后暂存目录必须被清理');

  // 4. 反例：普通小插件在 Windows 分支（保留 node_modules）和 Linux 分支都正常复制 / 加载
  const winFlags = new Set(['--permission', '--allow-fs-read', '--allow-worker']);
  let winWorkFiles = [];
  const winRes = await pluginSandbox.runSandbox(manifest, files, { cwd: smallWork, files: [], job: { id: 'j4' } }, {
    dataDir, platformName: 'win32', winBox: fakeWinBox, nodeFlags: winFlags,
    invokeImpl: async (launch, req) => {
      assert.ok(fs.existsSync(path.join(req.cwd, 'hello.txt')));
      assert.ok(fs.existsSync(path.join(req.cwd, 'node_modules', 'pkg', 'index.js')), 'Windows 不应单独排除 node_modules');
      winWorkFiles.push(launch.work);
      return { ok: true, side: 'win' };
    },
  });
  assert.deepEqual(winRes, { ok: true, side: 'win' });
  assert.equal(winWorkFiles.length, 1);

  const linuxRes = await pluginSandbox.runSandbox(manifest, files, { cwd: smallWork, files: [], job: { id: 'j5' } }, {
    dataDir, platformName: 'linux', linuxModeImpl: async () => 'outer',
    invokeImpl: async (launch, req) => {
      assert.equal(req.cwd, '/work');
      assert.ok(launch.args.includes('--ro-bind'));
      return { ok: true, side: 'linux' };
    },
  });
  assert.deepEqual(linuxRes, { ok: true, side: 'linux' });
  assert.deepEqual(fs.readdirSync(dataDir).filter(n => n.startsWith('.plugin-')), []);
});
