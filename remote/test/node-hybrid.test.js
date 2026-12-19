'use strict';
// N1 ② 混合存底：视频文件夹只给小文件存底，原片跑的时候只读（由系统拦），输出写 输出/<单号>/
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const hybrid = require('../../local/node-hybrid.js');
const { gitBinary } = require('../../local/node-config.js');

function temp(t) {
  // 系统临时目录在 AppData 下，算受保护目录，登记不了项目：和 home-node 一样建在用户目录
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(process.platform === 'win32' ? os.homedir() : os.tmpdir(), 'loop-hybrid-')));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}
function put(root, rel, body) {
  const f = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, body);
  return f;
}
const git = async (cwd, args) => execFileSync(gitBinary(), ['-c', 'core.quotepath=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

function videoFolder(t) {
  const base = temp(t), root = path.join(base, '视频');
  put(root, '第3集/原片.mp4', Buffer.alloc(2048, 1));
  put(root, '第3集/镜头2.mov', Buffer.alloc(1024, 2));
  put(root, '素材包.zip', 'zip');
  put(root, '第3集/字幕.srt', '1\n00:00:01,000 --> 00:00:02,000\n你好\n');
  put(root, '剪辑脚本.txt', '第 1-4 个镜头拼起来');
  put(root, '输出/旧单/成片.mp4', 'old');
  return { base, root, dir: path.join(base, 'state') };
}

test('认出视频文件夹，只给小文件存底：音视频、压缩包、输出文件夹不进存底', async t => {
  const { root, dir } = videoFolder(t);
  assert.equal(await hybrid.detect(root), true);
  assert.deepEqual((await hybrid.bigFiles(root)).sort(), ['第3集/原片.mp4', '第3集/镜头2.mov', '素材包.zip'].sort());
  const logs = [];
  const r = await hybrid.prepare({ path: root }, dir, { log: s => logs.push(s), git, gitBinary });
  assert.equal(r.root, root);
  assert.equal(r.big.length, 3);
  assert.ok(fs.existsSync(path.join(root, '.git', hybrid.MARK)));
  assert.match(logs[0], /3 个音视频和大文件不复制/);
  const tracked = (await git(root, ['ls-files'])).trim().split('\n').sort();
  assert.deepEqual(tracked, ['剪辑脚本.txt', '第3集/字幕.srt'].sort());
  // 再派一次：认得是回环建的混合存底；新加的素材补进 exclude，不重复写
  put(root, '第4集/新素材.mkv', 'mkv');
  const again = await hybrid.prepare({ path: root }, dir, { log: s => logs.push(s), git, gitBinary });
  assert.equal(again.big.length, 4);
  assert.equal(logs.length, 1);
  const exclude = fs.readFileSync(path.join(root, '.git/info/exclude'), 'utf8');
  assert.match(exclude, /\/第4集\/新素材\.mkv/);
  assert.equal(exclude.split('/第3集/原片.mp4').length, 2);
  assert.equal((await git(root, ['status', '--porcelain'])).trim(), '');
});

test('普通 git 仓库和普通小文件夹不走混合存底', async t => {
  const base = temp(t);
  const repo = path.join(base, 'repo'); put(repo, 'a.mp4', 'x'); await git(repo, ['init', '-q']);
  assert.equal(await hybrid.detect(repo), false);
  const docs = path.join(base, 'docs'); put(docs, 'a.md', '# a'); put(docs, 'b.md', '# b');
  assert.equal(await hybrid.prepare({ path: docs }, path.join(base, 'state'), { git, gitBinary }), null);
  assert.ok(!fs.existsSync(path.join(docs, '.git')));
});

test('输出文件夹按单号分开，单号不合法直接拒', () => {
  assert.equal(hybrid.outDir('/v', 'job-1'), path.join('/v', '输出', 'job-1'));
  assert.throws(() => hybrid.outDir('/v', '../x'), /单号无效/);
});

test('原片只读：改写、追加、删除、改名都被系统拦下，跑完解开；同目录新建文件不受影响', async t => {
  const { root, dir } = videoFolder(t);
  const big = await hybrid.bigFiles(root);
  const g = await hybrid.protect({ dir, root, big, id: 'job-1' });
  let released = false;
  t.after(() => { if (!released) g.release(); });
  const clip = path.join(root, '第3集', '原片.mp4');
  assert.ok(fs.existsSync(path.join(dir, 'hybrid-locks', 'job-1.json')), '锁的记录先落盘');
  assert.throws(() => fs.writeFileSync(clip, 'x'), /EPERM|EACCES/);
  assert.throws(() => fs.appendFileSync(clip, 'x'), /EPERM|EACCES/);
  // 删除、改名看的是所在目录的写权限：Windows 用 icacls 拒绝能拦；Linux 只去掉文件写位拦不住（目录锁了又不能在旁边新建），
  // Linux 节点上靠 bwrap 把整个文件夹只读挂进沙箱拦（node-work.js 混合存底的 binds）
  if (process.platform === 'win32') {
    assert.throws(() => fs.unlinkSync(clip), /EPERM|EACCES/);
    assert.throws(() => fs.renameSync(clip, clip + '.bak'), /EPERM|EACCES/);
  }
  assert.equal(fs.readFileSync(clip).length, 2048, '原片能读');
  fs.writeFileSync(path.join(root, '第3集', '降噪版.mp4'), 'new'); // 读原片写新文件照常
  released = true;
  assert.deepEqual(g.release(), []);
  assert.ok(!fs.existsSync(path.join(dir, 'hybrid-locks', 'job-1.json')));
  fs.writeFileSync(clip, 'x'); // 解开后能改
  fs.renameSync(clip, clip + '.bak');
});

test('跑完核对：原片被动过会报出来；节点中途退出留下的锁下次启动解开', async t => {
  const { root, dir } = videoFolder(t);
  const calls = [];
  const run = (cmd, args) => { calls.push([cmd, ...args].join(' ')); return /whoami/i.test(cmd) ? '"pc\\me","S-1-5-21-1-2-3-1001"\r\n' : ''; };
  const g = await hybrid.protect({ dir, root, big: ['第3集/原片.mp4'], id: 'job-2', platform: 'win32', run });
  assert.ok(calls.some(c => c.includes('/deny *S-1-5-21-1-2-3-1001:(WD,AD,WEA,WA,DE)')));
  assert.ok(calls.some(c => c.endsWith('第3集 /deny *S-1-5-21-1-2-3-1001:(DC) /q')));
  fs.writeFileSync(path.join(root, '第3集', '原片.mp4'), 'changed');
  assert.deepEqual(g.release(), ['第3集/原片.mp4']);
  assert.ok(calls.some(c => c.includes('/remove:d *S-1-5-21-1-2-3-1001')));

  calls.length = 0;
  await hybrid.protect({ dir, root, big: ['素材包.zip'], id: 'job-3', platform: 'win32', run });
  assert.equal(hybrid.recover(dir, run), 1);
  assert.equal(calls.filter(c => c.includes('/remove:d')).length, 2, '文件和所在目录都解开');
  assert.deepEqual(fs.readdirSync(path.join(dir, 'hybrid-locks')), []);

  // 上锁失败：已加的解开，这一单不开跑
  const bad = (cmd, args) => { if (/whoami/i.test(cmd)) return '"pc\\me","S-1-5-21-9"'; if (args.includes('/deny') && args[0].endsWith('镜头2.mov')) throw Object.assign(Error('x'), { stderr: '拒绝访问' }); calls.push(args.join(' ')); return ''; };
  await assert.rejects(hybrid.protect({ dir, root, big: ['第3集/原片.mp4', '第3集/镜头2.mov'], id: 'job-4', platform: 'win32', run: bad }), /原片设为只读失败.*拒绝访问/);
  assert.ok(!fs.existsSync(path.join(dir, 'hybrid-locks', 'job-4.json')));
});

test('列出这一单的输出；提示词写清原片位置、只读和输出位置', async t => {
  const { root } = videoFolder(t);
  const out = hybrid.outDir(root, 'job-5');
  put(out, '镜头1.mp4', 'abc'); put(out, '分镜/镜头2.mp4', 'abcd');
  const list = (await hybrid.outputs(out)).sort((a, b) => a.path.localeCompare(b.path));
  assert.deepEqual(list, [{ path: '分镜/镜头2.mp4', size: 4 }, { path: '镜头1.mp4', size: 3 }]);
  assert.deepEqual(await hybrid.outputs(path.join(root, '输出', '没有')), []);
  const note = hybrid.promptNote(root, out, ['/v/输出/job-4/镜头1.mp4']);
  assert.ok(note.includes(root) && note.includes(out));
  assert.match(note, /只读/);
  assert.match(note, /上一步的输出.*\n- \/v\/输出\/job-4\/镜头1\.mp4/);
});

test('恢复原样删输出：只删这一单的 输出/<单号>/，别的单的输出和原片不动；项目不对就报错', async t => {
  const { root, dir } = videoFolder(t);
  const config = { projects: [{ id: 'video', path: root }] };
  put(root, '输出/job-6/成片.mp4', 'x'); put(root, '输出/job-6/分镜/1.mp4', 'y');
  assert.deepEqual(await hybrid.dropOutputs(dir, config, { id: 'd1', job: 'job-6', project: 'video' }), { id: 'd1', ok: true });
  assert.ok(!fs.existsSync(path.join(root, '输出', 'job-6')));
  assert.ok(fs.existsSync(path.join(root, '输出', '旧单', '成片.mp4')), '别的单的输出还在');
  assert.ok(fs.existsSync(path.join(root, '第3集', '原片.mp4')));
  assert.equal((await hybrid.dropOutputs(dir, config, { id: 'd2', job: 'job-6', project: 'video' })).ok, true, '已经删过了也算成功');
  assert.match((await hybrid.dropOutputs(dir, config, { id: 'd3', job: '../第3集', project: 'video' })).error, /单号无效/);
  assert.match((await hybrid.dropOutputs(dir, config, { id: 'd4', job: 'job-6', project: 'other' })).error, /没有这个项目/);
});

test('N1 ③ 几单并行锁同一批原片：先跑完的不解开别的单还锁着的，最后一单跑完才恢复原来的权限', async t => {
  const { root, dir } = videoFolder(t);
  const targets = [];
  const run = (cmd, args) => { if (/whoami/i.test(cmd)) return '"pc\\me","S-1-5-21-1-2-3-1001"\r\n'; targets.push(args); return ''; };
  const removed = () => targets.filter(a => a[1] === '/remove:d').map(a => path.basename(a[0])).sort();
  const a = await hybrid.protect({ dir, root, big: ['第3集/原片.mp4', '第3集/镜头2.mov'], id: 'p-a', platform: 'win32', run });
  const b = await hybrid.protect({ dir, root, big: ['第3集/原片.mp4'], id: 'p-b', platform: 'win32', run });
  targets.length = 0;
  a.release();
  assert.deepEqual(removed(), ['镜头2.mov'], 'B 还锁着原片和所在目录，A 只解开自己独占的');
  targets.length = 0;
  b.release();
  assert.deepEqual(removed(), ['原片.mp4', '第3集'].sort());

  // 非 Windows：后锁的单记下最早那份原始权限，谁先跑完都不会把原片留成只读
  const f = path.join(root, '素材包.zip');
  const writable = () => Boolean(fs.statSync(f).mode & 0o200);
  assert.ok(writable());
  const c = await hybrid.protect({ dir, root, big: ['素材包.zip'], id: 'p-c', platform: 'linux' });
  const d = await hybrid.protect({ dir, root, big: ['素材包.zip'], id: 'p-d', platform: 'linux' });
  assert.ok(!writable());
  c.release();
  assert.ok(!writable(), 'D 还在跑，原片保持只读');
  d.release();
  assert.ok(writable(), '最后一单跑完恢复可写');
});

test('N1 ③ 下游单的输入：只认 输出/<上游单号>/ 里真实存在的普通文件，路径越界、单号不合法、不存在的都跳过', async t => {
  const { root } = videoFolder(t);
  put(root, '输出/up-1/镜头1.mp4', 'a'); put(root, '输出/up-1/分镜/镜头2.mp4', 'b'); put(root, '输出/up-2/镜头3.mp4', 'c');
  const got = hybrid.inputFiles(root, [
    { job: 'up-1', files: ['镜头1.mp4', '分镜/镜头2.mp4', '../up-2/镜头3.mp4', '没有.mp4', '分镜'] },
    { job: '../x', files: ['a'] }, { job: 'up-2', files: ['镜头3.mp4', '/etc/passwd', '..\\..\\剪辑脚本.txt'] }]);
  assert.deepEqual(got.map(i => i.rel), ['输出/up-1/镜头1.mp4', '输出/up-1/分镜/镜头2.mp4', '输出/up-2/镜头3.mp4']);
  assert.equal(got[0].abs, path.join(root, '输出', 'up-1', '镜头1.mp4'));
  assert.deepEqual(hybrid.inputFiles(root, undefined), []);
});


// ---- 存底不卡对话 A ----
test('存底不卡对话 A：第一次给视频文件夹存底，提交关掉 Git 自动整理，新仓库配置里也写上', async t => {
  const { root, dir } = videoFolder(t);
  const calls = [];
  const rec = async (cwd, args) => { calls.push(args); return git(cwd, args); };
  await hybrid.prepare({ path: root }, dir, { git: rec, gitBinary });
  const commit = calls.find(a => a.includes('commit'));
  assert.deepEqual(commit.slice(0, 4), ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false']);
  assert.equal((await git(root, ['config', '--get', 'gc.auto'])).trim(), '0');
  assert.equal((await git(root, ['config', '--get', 'maintenance.auto'])).trim(), 'false');
});

test('存底不卡对话 A：已有混合存底时开聊不再全量遍历，只 stat 新出现的未跟踪文件；新加的 .mp4 补进 exclude', async t => {
  const { root, dir } = videoFolder(t);
  await hybrid.prepare({ path: root }, dir, { git, gitBinary });
  const pm = require('../../local/project-map.js');
  let walks = 0;
  const walk = pm.walkFolder;
  t.mock.method(pm, 'walkFolder', (...a) => { walks++; return walk(...a); });
  const statted = [];
  const stat = fs.promises.stat;
  t.mock.method(fs.promises, 'stat', (p, ...a) => { statted.push(path.relative(root, String(p)).split(path.sep).join('/')); return stat(p, ...a); });
  put(root, '第5集/新镜头.mp4', 'mp4');
  put(root, '第5集/新字幕.srt', 'srt');
  const r = await hybrid.prepare({ path: root }, dir, { git, gitBinary });
  assert.equal(walks, 0, '不调全量遍历');
  assert.deepEqual(statted, ['第5集/新字幕.srt'], '只 stat 新出现的未跟踪文件（音视频看名字就知道，不用 stat）');
  assert.deepEqual(r.big.sort(), ['第3集/原片.mp4', '第3集/镜头2.mov', '素材包.zip', '第5集/新镜头.mp4'].sort());
  const exclude = fs.readFileSync(path.join(root, '.git/info/exclude'), 'utf8');
  assert.match(exclude, /\/第5集\/新镜头\.mp4/);
  assert.equal((await git(root, ['status', '--porcelain', '--', '第5集/新镜头.mp4'])).trim(), '', '新原片不会进存底');
  // 原片被移走了：要锁的清单里不再有它（锁不存在的文件会失败）
  fs.rmSync(path.join(root, '素材包.zip'));
  assert.ok(!(await hybrid.refreshBig(root, { git })).includes('素材包.zip'));
  assert.equal(walks, 0);
});

test('存底不卡对话 A：没存过底的文件夹只遍历一趟，结果交给后面接着用；中止立刻停', async t => {
  const { root, dir } = videoFolder(t);
  const docs = path.join(path.dirname(root), '文档'); put(docs, 'a.md', '# a'); put(docs, 'sub/b.md', '# b');
  const share = {};
  assert.equal(await hybrid.prepare({ path: docs }, dir, { git, gitBinary, share }), null);
  assert.equal(share.walk.scan.files, 2, '存底前数文件的结论一起出了');
  assert.deepEqual(share.walk.scan.nested, []);
  const ac = new AbortController(); ac.abort();
  await assert.rejects(hybrid.prepare({ path: root }, dir, { git, gitBinary, signal: ac.signal }), { name: 'AbortError' });
  assert.ok(!fs.existsSync(path.join(root, '.git')), '中止了不留半截 .git');
  // 30 秒没数完：按「文件太多」处理，大文件没数全不存底
  const pm = require('../../local/project-map.js');
  const real = await pm.walkFolder(root, { scan: true, big: { test: () => true, skipDirs: new Set(), outDir: '输出' } });
  t.mock.method(pm, 'walkFolder', async () => ({ ...real, timedOut: true }));
  await assert.rejects(hybrid.prepare({ path: root }, dir, { git, gitBinary }), /文件太多/);
  assert.ok(!fs.existsSync(path.join(root, '.git')));
});