'use strict';
// 存底不卡对话 J3 / J4 / F2：大文件硬链接兜底、按文件记原样、视频文件夹迁到外置存底
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const snapBig = require('../snap-big.js');
const snapStore = require('../snap-store.js');
const codeBase = require('../code-base.js');

function mkTemp(t, prefix = 'snap-big-') {
  // 放 VPSC_TEST_TMP（G 盘测试目录）；硬链接要求存底和文件夹同盘，这里两者都在同一个临时目录下
  const base = process.env.VPSC_TEST_TMP || (process.platform === 'win32' ? os.homedir() : os.tmpdir());
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(base, prefix)));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 }));
  return dir;
}
function folder(t) {
  const root = mkTemp(t);
  const work = path.join(root, '宣传 视频'), stores = path.join(root, 'stores'), data = path.join(root, 'data'), big = path.join(root, 'stores', 'x', 'big');
  for (const d of [path.join(work, '素材'), stores, data]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(work, '素材', 'a.mp4'), Buffer.alloc(64 * 1024, 1));
  fs.writeFileSync(path.join(work, '素材', 'b.mov'), Buffer.alloc(32 * 1024, 2));
  fs.writeFileSync(path.join(work, '素材', 'c.mp4'), Buffer.alloc(16 * 1024, 3));
  fs.writeFileSync(path.join(work, '脚本.txt'), '第3集\n');
  return { root, work, stores, data, big };
}
const read = (f, rel) => fs.readFileSync(path.join(f.work, ...rel.split('/')));
const BIG = ['素材/a.mp4', '素材/b.mov', '素材/c.mp4'];

test('硬链接兜底：删掉、改名覆盖的能恢复（逐字节一致）；就地改写报不能恢复并列出', async (t) => {
  const f = folder(t);
  const before = Object.fromEntries(BIG.map((rel) => [rel, read(f, rel)]));
  const g = await snapBig.watch({ dir: f.big, root: f.work, files: BIG, session: 'cs-1', turn: 1 });
  assert.equal(g.linked, true, '同盘建得了硬链接');
  assert.equal(fs.readdirSync(path.join(f.big, 'links')).length, 3);
  // 删掉 a；写新文件再改名覆盖 b；就地改写 c
  fs.rmSync(path.join(f.work, '素材', 'a.mp4'));
  fs.writeFileSync(path.join(f.work, '素材', 'b.tmp'), 'new-b');
  fs.renameSync(path.join(f.work, '素材', 'b.tmp'), path.join(f.work, '素材', 'b.mov'));
  const fd = fs.openSync(path.join(f.work, '素材', 'c.mp4'), 'r+');
  fs.writeSync(fd, Buffer.from('XXXX'), 0, 4, 0);
  fs.closeSync(fd);
  const changed = g.release();
  assert.deepEqual(changed.sort(), [...BIG].sort());
  assert.deepEqual(g.report.restorable.sort(), ['素材/a.mp4', '素材/b.mov']);
  assert.deepEqual(g.report.lost, ['素材/c.mp4']);

  const r = await snapBig.restore({ dir: f.big, root: f.work, session: 'cs-1', turn: 1 });
  assert.deepEqual(r.restored.sort(), ['素材/a.mp4', '素材/b.mov']);
  assert.deepEqual(r.lost, ['素材/c.mp4']);
  assert.ok(read(f, '素材/a.mp4').equals(before['素材/a.mp4']), 'a 恢复了');
  assert.ok(read(f, '素材/b.mov').equals(before['素材/b.mov']), 'b 恢复了');
  assert.equal(read(f, '素材/c.mp4').subarray(0, 4).toString(), 'XXXX', 'c 恢复不了，原样留着');
  assert.equal(fs.readdirSync(path.join(f.work, '素材')).some((n) => n.includes('.loop-restore-')), false, '不留临时文件');
});

test('不在同一块盘（建不了硬链接）：不建，清单里标注原因；删掉的报不能恢复', async (t) => {
  const f = folder(t);
  const link = async () => { throw Object.assign(Error('cross-device'), { code: 'EXDEV' }); };
  const g = await snapBig.watch({ dir: f.big, root: f.work, files: BIG, session: 'cs-1', turn: 1, link });
  assert.equal(g.linked, false);
  assert.match(g.why, /不在同一块盘/);
  const man = snapBig.readManifest(f.big);
  assert.equal(man.linked, false);
  assert.match(man.why, /不在同一块盘/);
  assert.equal(fs.readdirSync(path.join(f.big, 'links')).length, 0);
  fs.rmSync(path.join(f.work, '素材', 'a.mp4'));
  g.release();
  assert.deepEqual(g.report.lost, ['素材/a.mp4']);
});

test('按文件记原样：改之前复制一份 / 原来没有的记下；恢复时写回、删掉新建的；后面几轮改过的不动', async (t) => {
  const f = folder(t);
  const orig = read(f, '素材/c.mp4');
  await snapBig.backupFile({ dir: f.big, root: f.work, rel: '素材/c.mp4', session: 'cs-1', turn: 2, big: true });
  await snapBig.backupFile({ dir: f.big, root: f.work, rel: '新建.txt', session: 'cs-1', turn: 2 });
  await snapBig.backupFile({ dir: f.big, root: f.work, rel: '脚本.txt', session: 'cs-1', turn: 2 });
  const again = await snapBig.backupFile({ dir: f.big, root: f.work, rel: '素材/c.mp4', session: 'cs-1', turn: 2, big: true });
  assert.equal(again.already, true, '同一轮同一个文件只记第一次');
  assert.equal(snapBig.hasTurn({ dir: f.big, session: 'cs-1', turn: 2 }), true);
  // 就地改写大文件、新建文件、改小文件
  fs.writeFileSync(path.join(f.work, '素材', 'c.mp4'), 'rewritten');
  fs.writeFileSync(path.join(f.work, '新建.txt'), 'new');
  fs.writeFileSync(path.join(f.work, '脚本.txt'), '改了\n');
  const r = await snapBig.restore({ dir: f.big, root: f.work, session: 'cs-1', turn: 2, keep: new Set(['脚本.txt']) });
  assert.deepEqual(r.restored.sort(), ['新建.txt', '素材/c.mp4'].sort());
  assert.deepEqual(r.skipped, ['脚本.txt'], '后面几轮又改过的不动');
  assert.ok(read(f, '素材/c.mp4').equals(orig), '就地改写的大文件靠完整复制恢复了');
  assert.equal(fs.existsSync(path.join(f.work, '新建.txt')), false, '这一轮新建的删掉');
  assert.equal(read(f, '脚本.txt').toString(), '改了\n');
  // 只恢复一个文件
  fs.writeFileSync(path.join(f.work, '素材', 'c.mp4'), 'again');
  const one = await snapBig.restore({ dir: f.big, root: f.work, session: 'cs-1', turn: 2, only: '素材/c.mp4' });
  assert.deepEqual(one.restored, ['素材/c.mp4']);
  assert.ok(read(f, '素材/c.mp4').equals(orig));
  await assert.rejects(snapBig.backupFile({ dir: f.big, root: f.work, rel: '../x', session: 'cs-1', turn: 2 }), /路径无效/);
  await assert.rejects(snapBig.backupFile({ dir: f.big, root: f.work, rel: 'a', session: '../x', turn: 2 }), /会话编号无效/);
});

test('清理：原片被换掉后，只有已删会话还在用的旧硬链接删掉，给新文件建新的', async (t) => {
  const f = folder(t);
  await snapBig.watch({ dir: f.big, root: f.work, files: BIG, session: 'cs-old', turn: 1 });
  const oldIno = snapBig.readManifest(f.big).files['素材/a.mp4'].link;
  // 原片被替换（文件编号变了）
  fs.rmSync(path.join(f.work, '素材', 'a.mp4'));
  fs.writeFileSync(path.join(f.work, '素材', 'a.mp4'), Buffer.alloc(1000, 9));
  // 旧会话还在：旧版本留着
  await snapBig.watch({ dir: f.big, root: f.work, files: BIG, session: 'cs-new', turn: 1, alive: () => true });
  const links = () => fs.readdirSync(path.join(f.big, 'links'));
  assert.ok(links().includes(oldIno), '还有会话在用旧版本');
  const newIno = snapBig.readManifest(f.big).files['素材/a.mp4'].link;
  assert.notEqual(newIno, oldIno);
  assert.ok(links().includes(newIno));
  // 旧会话删了：旧硬链接和它的记录一起清掉
  await snapBig.watch({ dir: f.big, root: f.work, files: BIG, session: 'cs-new', turn: 2, alive: (sid) => sid === 'cs-new' });
  assert.equal(links().includes(oldIno), false);
  assert.equal(links().length, 3);
  assert.equal(fs.existsSync(path.join(f.big, 'turns', 'cs-old')), false);
});

test('视频文件夹迁到外置存底（F2）：文件夹里不建 .git，标记和 exclude 记在存底里，大文件建好硬链接', async (t) => {
  const f = folder(t);
  // 以音视频为主（media 占一半以上）才认成视频文件夹
  const r = await codeBase.ensureLocal(f.work, f.data, undefined, { ext: true, storeRoot: f.stores });
  assert.equal(r.hybrid, true);
  assert.equal(r.store.kind, 'ext');
  assert.equal(fs.existsSync(path.join(f.work, '.git')), false, '文件夹里没有 .git');
  const meta = snapStore.readMeta(r.store);
  assert.equal(meta.hybrid, true, '混合标记记在存底 meta 里');
  const exclude = fs.readFileSync(path.join(r.store.gitDir, 'info', 'exclude'), 'utf8');
  assert.ok(exclude.includes('/素材/a.mp4') && exclude.includes('/输出/'), exclude);
  const files = cp.execFileSync('git', ['-c', 'core.quotepath=false', 'ls-files'], { cwd: f.work, env: snapStore.gitOpts(r.store).env, encoding: 'utf8' }).trim().split('\n');
  assert.deepEqual(files, ['脚本.txt'], '只有小文件进存底');
  const bigDir = snapBig.dirFor(r.store.gitDir, true);
  assert.equal(snapBig.readManifest(bigDir).linked, true);
  assert.equal(fs.readdirSync(path.join(bigDir, 'links')).length, 3, '每个原片一个硬链接');
  const again = await codeBase.ensureLocal(f.work, f.data, undefined, { ext: true, storeRoot: f.stores });
  assert.equal(again.existing, true);
  assert.equal(again.hybrid, true, '第二次也认得出是视频文件夹');
  // 文件夹里已有的旧混合存底照认：不建外置存底
  const g = folder(t);
  cp.execFileSync('git', ['init', '-q'], { cwd: g.work });
  fs.writeFileSync(path.join(g.work, '.git', 'loop-hybrid'), 'v1\n');
  const old = await codeBase.ensureLocal(g.work, g.data, undefined, { ext: true, storeRoot: g.stores });
  assert.equal(old.hybrid, true);
  assert.equal(old.store, undefined, '旧存底不搬');
});

test('外置存底建到一半失败：存底期间按文件记的原样（big/）留着', async (t) => {
  const f = folder(t);
  const store = await snapStore.resolve(f.work, { dataDir: f.data, storeRoot: f.stores });
  const dir = snapBig.dirFor(store.gitDir, true);
  await snapBig.backupFile({ dir, root: f.work, rel: '脚本.txt', session: 'cs-1', turn: 1 });
  const run = async (args) => { if (args[0] === 'init') throw Error('坏了'); return Buffer.from(''); };
  await assert.rejects(snapStore.create(store, { run }), /存底失败/);
  assert.equal(fs.existsSync(store.gitDir), false, '半截仓库删了');
  assert.equal(snapBig.hasTurn({ dir, session: 'cs-1', turn: 1 }), true, '备份还在');
});
