'use strict';
const { gitRepo } = require('./helpers/git-fixture.js');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const execFile = require('node:util').promisify(require('node:child_process').execFile);
const { setTimeout: delay } = require('node:timers/promises');
const flow = require('../flow');

// 要真的 bwrap 沙箱和 /usr/bin/git：只在 Linux 上跑（VPS / CI），本机 Windows 跳过
const { noSandbox } = require('./fixtures/sandbox.js');
test('工作流只提交和撤销本单的补丁', { skip: noSandbox() }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-flow-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // 测试进程只认临时仓库的配置和假执行者，避免使用机器上的账号、钩子或仓库。
  for (const key of Object.keys(process.env)) if (key.startsWith('GIT_')) delete process.env[key];
  process.env.GIT_CONFIG_GLOBAL = '/dev/null';
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  const bin = path.join(dir, '.local/bin');
  fs.mkdirSync(bin, { recursive: true });
  const conf = path.join(dir, 'conf');
  const api = flow({ HOME: dir, CONF_DIR: conf }, { offlineExecutors: true });
  const sign = require('./fixtures/window.js').testWindow(conf);
  const call = (url, body, id) => api.handle('/flow/' + url, body ? 'POST' : 'GET', new URLSearchParams({ id }), () => body?.action === 'approve' ? sign(body) : body, 'console');
  const name = '同一文件.txt';
  const base = Array.from({ length: 50 }, (_, i) => 'line ' + i + '\n').join('');
  async function prepare(staged, dirty, edit = "sed -i 's/^line 30$/task/' '同一文件.txt'") {
    fs.writeFileSync(path.join(bin, 'cursor-agent'), '#!/bin/sh\n[ "$1" = "-p" ] || exit 0\nset -e\n' + edit + '\n', { mode: 0o700 });
    const repo = fs.mkdtempSync(path.join(dir, 'repo-'));
    const git = async (...args) => (await execFile('git', args, { cwd: repo })).stdout;
    const file = path.join(repo, name);
    const write = (s) => fs.writeFileSync(file, s);
    const read = () => fs.readFileSync(file, 'utf8');
    gitRepo(repo, { [name]: base, other: 'base\n' }, { localAuthor: true });
    write(staged);
    await git('add', '--', name);
    write(dirty);
    const [code, job] = await call('jobs', { executor: 'cursor', mode: 'write', cwd: repo, prompt: '测试', needs_approval: true });
    assert.equal(code, 200, job.error);
    const detail = async () => (await call('job', null, job.id))[1];
    const until = Date.now() + 15000;
    let j;
    do { await delay(20); j = await detail(); }
    while (!['awaiting', 'failed', 'done'].includes(j.status) && Date.now() < until);
    assert.equal(j.status, 'awaiting', j.log);
    const action = (action, fields) => call('action', { id: job.id, action, ...fields });
    const approve = (fields) => action('approve', { sha256: j.sha256, ...fields });
    return { id: job.id, repo, git, read, write, action, approve, detail };
  }

  const staged = base.replace('line 3\n', 'already staged\n');
  const dirty = staged.replace('line 12\n', 'local edit\n');
  const task = (s) => s.replace('line 30\n', 'task\n');

  await t.test('同文件的已暂存、未暂存修改和其它文件各自保留', async () => {
    const r = await prepare(staged, dirty);
    assert.equal((await r.approve())[1].status, 'applied');
    assert.equal(r.read(), task(dirty));
    fs.writeFileSync(path.join(r.repo, 'other'), 'staged elsewhere\n');
    await r.git('add', 'other');
    const [code, j] = await r.action('commit', { msg: '本单' });
    assert.equal(code, 200, j.error);
    assert.equal(await r.git('diff-tree', '--no-commit-id', '--name-only', '-z', '-r', j.commit), name + '\0');
    assert.equal(await r.git('show', 'HEAD:' + name), task(base));
    assert.equal(await r.git('show', ':' + name), task(staged));
    assert.equal(r.read(), task(dirty));
    // 提交之后同文件又有一处独立修改，撤销时也得留住。
    const later = dirty.replace('line 43', 'later');
    r.write(task(later));
    const [rc, undone] = await r.action('revert');
    assert.equal(rc, 200, undone.error);
    assert.equal((await r.git('rev-parse', 'HEAD^')).trim(), j.commit);
    assert.equal(await r.git('diff', 'HEAD^^', 'HEAD'), '');
    assert.equal(await r.git('show', ':' + name), staged);
    assert.equal(await r.git('show', ':other'), 'staged elsewhere\n');
    assert.equal(r.read(), later);
  });

  await t.test('合并后工作区或暂存区改变均拒绝，恢复后可重试', async () => {
    const r = await prepare(base, dirty);
    await r.approve();
    const head = await r.git('rev-parse', 'HEAD');
    const merged = r.read();
    r.write(merged + '别人追加\n');
    for (let i = 0; i < 2; i++) {
      const index = await r.git('write-tree');
      const [code, result] = await r.action('commit', { msg: '本单' });
      assert.equal(code, 400);
      assert.ok(result.error.includes(name));
      assert.ok((await r.detail()).log.includes(result.error));
      assert.equal(await r.git('rev-parse', 'HEAD'), head);
      assert.equal(await r.git('write-tree'), index);
      if (!i) { await r.git('add', '--', name); r.write(merged); }
    }
    await r.git('restore', '--staged', '--', name);
    assert.equal((await r.action('commit', { msg: '重试' }))[0], 200);
  });

  await t.test('依赖本地上下文的补丁只合并，HEAD 对不上时不提交', async () => {
    const r = await prepare(base, base.replace('line 29', 'local context'));
    const head = await r.git('rev-parse', 'HEAD'), index = await r.git('write-tree');
    const [code, j] = await r.approve({ commit: '本单' });
    assert.equal(code, 200);
    assert.equal(j.status, 'applied');
    assert.ok(j.commitError.includes(name));
    assert.equal(await r.git('rev-parse', 'HEAD'), head);
    assert.equal(await r.git('write-tree'), index);
    assert.equal(r.read(), task(base.replace('line 29', 'local context')));
    assert.equal((await r.action('revert'))[0], 200);
    assert.equal(r.read(), base.replace('line 29', 'local context'));
    assert.equal((await r.action('commit', { msg: '本单' }))[0], 400);
  });

  await t.test('撤销冲突保留 HEAD、暂存区和工作区', async () => {
    const r = await prepare(base, dirty);
    const [, j] = await r.approve({ commit: '本单' });
    assert.ok(j.commit, j.commitError);
    const conflicting = dirty.replace('line 30', 'later on same line');
    r.write(conflicting);
    const index = await r.git('write-tree');
    const [code, result] = await r.action('revert');
    assert.equal(code, 400);
    assert.ok(result.error.includes(name));
    assert.ok((await r.detail()).log.includes(result.error));
    assert.equal((await r.git('rev-parse', 'HEAD')).trim(), j.commit);
    assert.equal(await r.git('write-tree'), index);
    assert.equal(r.read(), conflicting);
    assert.equal(fs.existsSync(path.join(r.repo, '.git', 'index.lock')), false);
  });
  await t.test('撤销时原位置冲突，不改另一段恰好匹配的内容', async () => {
    const r = await prepare(base, base);
    const [, j] = await r.approve({ commit: '本单' });
    assert.ok(j.commit, j.commitError);
    const duplicate = task(base).split('\n').slice(27, 34).join('\n') + '\n';
    const conflict = base.replace('line 30', '他人新改的内容') + duplicate;
    r.write(conflict);
    const [code, error] = await r.action('revert');
    assert.equal(code, 400);
    assert.ok(error.error.includes(name));
    assert.equal(r.read(), conflict);
    assert.equal((await r.git('rev-parse', 'HEAD')).trim(), j.commit);
    assert.equal(await r.git('diff', '--cached'), '');
  });

  await t.test('重命名两端、增删和二进制文件按同一份补丁处理', async () => {
    const renamed = '改名.txt';
    const edit = `git mv '同一文件.txt' '改名.txt'
git rm -q other
printf '\\000hello' > binary`;
    const r = await prepare(staged, dirty, edit);
    // 派单后、合并前的独立编辑要算进合并快照，仍属于用户。
    const beforeMerge = dirty + '改名前的编辑\n';
    r.write(beforeMerge);
    assert.equal((await r.approve())[1].status, 'applied');
    r.write('又出现的旧路径');
    const [code, error] = await r.action('commit', { msg: '本单' });
    assert.equal(code, 400);
    assert.ok(error.error.includes(name));
    fs.unlinkSync(path.join(r.repo, name));
    const lock = path.join(r.repo, '.git', 'index.lock');
    fs.writeFileSync(lock, '其它 Git 进程');
    assert.equal((await r.action('commit', { msg: '本单' }))[0], 400);
    assert.equal(fs.readFileSync(lock, 'utf8'), '其它 Git 进程');
    fs.unlinkSync(lock);
    const [rc, j] = await r.action('commit', { msg: '本单' });
    assert.equal(rc, 200, j.error);
    assert.equal(await r.git('show', 'HEAD:' + renamed), base);
    assert.equal(await r.git('show', ':' + renamed), staged);
    assert.equal(await r.git('show', 'HEAD:binary'), '\0hello');
    assert.equal(fs.readFileSync(path.join(r.repo, renamed), 'utf8'), beforeMerge);
    const [rr, undone] = await r.action('revert');
    assert.equal(rr, 200, undone.error);
    assert.equal(await r.git('diff', 'HEAD^^', 'HEAD'), '');
    assert.equal(await r.git('show', ':' + name), staged);
    assert.equal(r.read(), beforeMerge);
    assert.equal(fs.existsSync(path.join(r.repo, renamed)), false);
    assert.equal(fs.existsSync(path.join(r.repo, 'binary')), false);
    assert.equal(fs.readFileSync(path.join(r.repo, 'other'), 'utf8'), 'base\n');
  });

  await t.test('升级前按整文件提交的旧任务遇到夹带修改时停止撤销', async () => {
    const r = await prepare(base, dirty);
    await r.approve();
    await r.git('commit', '-qm', '旧版整文件提交', '--', name);
    const head = (await r.git('rev-parse', 'HEAD')).trim();
    // 从独立的旧格式记录启动，和升级后第一次打开历史任务走同一条路径。
    const legacy = fs.mkdtempSync(path.join(dir, 'legacy-'));
    const store = path.join(legacy, 'flow');
    fs.mkdirSync(store);
    const j = await r.detail();
    fs.copyFileSync(path.join(conf, 'flow', r.id + '.patch'), path.join(store, r.id + '.patch'));
    fs.writeFileSync(path.join(store, 'jobs.json'), JSON.stringify([{ ...j, files: j.fileList, commit: head }]));
    const old = flow({ HOME: dir, CONF_DIR: legacy });
    const [code, error] = await old.handle('/flow/action', 'POST', new URLSearchParams(), () => ({ id: r.id, action: 'revert' }), 'console');
    assert.equal(code, 400);
    assert.match(error.error, /原提交与批准补丁不一致/);
    assert.ok(error.error.includes(name));
    assert.equal((await r.git('rev-parse', 'HEAD')).trim(), head);
    assert.equal(r.read(), task(dirty));
    assert.equal(await r.git('status', '--porcelain'), '');
  });

});
