'use strict';
const { capsOf, slotsOn } = require('../remote/executor-caps.js');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const verify = require('../remote/flow-verify.js');
const cachedBase = verify.baseCache();
const red = require('../remote/redlines.js');
const ctxMod = require('../remote/flow-context.js');
const proto = require('../remote/node-proto.js');
const platform = require('../remote/platform/index.js');
const { privateDiagnostics, privateOutput } = require('../remote/flow-private-output.js');
const protection = require('../remote/node-protection.js');
const jobHome = require('./win-box/job-home.js');
const { DEP_DIRS, RO_DEPS, wantedDeps } = require('../remote/sandbox.js');
const { execute: executeRound, run } = require('./node-executor.js');
const { projectRoot, projectInfo, gitBinary, cleanEnv, executorProxy, proxyGuard, proxyEnv } = require('./node-config.js');
const flowFile = require('../remote/flow-file.js');
const hybridMod = require('./node-hybrid.js');
const rounds = require('../remote/flow-view.js');
const sensitivePlaces = require('../remote/sensitive-places.js');
const digest = b => crypto.createHash('sha256').update(b).digest('hex');
const zeroList = bytes => bytes.toString().split('\0').filter(Boolean);
const gitFlags = [ '-c', 'core.quotepath=false', '-c', 'core.fsmonitor=false'];
async function git(cwd, args, opts = {}) {
  const r = await run(gitBinary(), [...gitFlags, ...args], { cwd, timeout: 120000, ...opts });
  // 原文只挂在 detail 上给调用方分类，不进消息（消息会交回控制面）
  if (r.code) throw Object.assign(Error('Git 操作失败（' + (args.find(a => /^[a-z][a-z-]*$/.test(a)) || '项目') + '）'), { detail: r.stderr.toString() });
  return r.stdout;
}
async function missingLock(project, dir, lock, signal) {
  const root = projectRoot(project.path, dir);
  return verify.missingLock(verify.lockPaths(lock), async ref => {
    const r = await run(gitBinary(), ['cat-file', '-e', ref], { cwd: root, signal });
    return r.code === 0;
  });
}
function contained(root, name) {
  if (!name || /(^|[\\/])(?:\.git|\.\.)(?:[\\/]|$)|^[\\/]|[:\0]/i.test(name)) throw Error('项目文件路径无效');
  const file = path.join(root, name);
  if (!platform.inside(file, root)) throw Error('文件超出项目目录');
  return file;
}
const UNTRACKED_MAX = { files: 2000, bytes: 500 << 20 };
// 项目开了「带上没提交的新文件」也设上限，超了直接失败并点名最大的几个目录，免得一单复制几个 GB
async function untrackedCap(root, names, signal) {
  let bytes = 0;
  if (names.length <= UNTRACKED_MAX.files) {
    await eachFile(names, signal, async name => {
      const st = await fsp.lstat(contained(root, name)).catch(e => { if (e.code !== 'ENOENT') throw e; });
      bytes += st?.size || 0;
    });
    if (bytes <= UNTRACKED_MAX.bytes) return;
  }
  const count = {};
  for (const name of names) {
    const parts = name.split('/'), key = parts.slice(0, Math.min(2, parts.length - 1)).join('/') || '根目录';
    count[key] = (count[key] || 0) + 1;
  }
  const top = Object.entries(count).sort((x, y) => y[1] - x[1]).slice(0, 3).map(([k, n]) => k + '（' + n + ' 个）').join('、');
  throw Error('没提交的新文件太多（' + names.length + ' 个' + (bytes ? '、' + Math.round(bytes / 1048576) + ' MB' : '') +
    '，上限 2000 个 / 500 MB），主要在 ' + top + '：把它们加进 .gitignore，或在节点页关掉这个项目的「带上没提交的新文件」');
}
async function findDeps(root, tracked, names = DEP_DIRS) {
  const out = [];
  for (const d of names) {
    if (tracked.some(f => f === d || f.startsWith(d + '/'))) continue;
    const src = path.join(root, d);
    const st = await fsp.lstat(src).catch(e => { if (e.code !== 'ENOENT') throw e; });
    if (!st) continue;
    if (st.isSymbolicLink()) {
      const link = await fsp.readlink(src);
      const real = await fsp.realpath(src).catch(() => '');
      if (path.isAbsolute(link) || !real || !platform.inside(real, root))
        throw Error('依赖目录 ' + d + ' 链到了项目外，请在项目内准备依赖');
      if ((await fsp.stat(real).catch(() => null))?.isDirectory()) out.push(d);
    } else if (st.isDirectory()) {
      out.push(d);
    }
  }
  return out;
}
async function copyDeps(root, dest, deps, signal, readOnlyDirs) {
  for (const d of deps) {
    signal?.throwIfAborted();
    const real = await fsp.realpath(path.join(root, d));
    if (!platform.inside(real, root)) throw Error('依赖目录 ' + d + ' 链到了项目外，请在项目内准备依赖');
    await fsp.cp(real, contained(dest, d), {
      recursive: true, verbatimSymlinks: true, mode: fs.constants.COPYFILE_FICLONE,
      filter: async (p, to) => {
        signal?.throwIfAborted();
        if (path.basename(p) === '.git') return false;
        const st = await fsp.lstat(p);
        if (st.isDirectory() && !(st.mode & 0o200)) readOnlyDirs.push(to);
        return st.isFile() || st.isDirectory() || st.isSymbolicLink();
      },
    });
  }
}
// 小文件限量并发。中止或失败后先等正在写的文件收尾，避免清理副本时还有写入。
async function eachFile(names, signal, visit) {
  let next = 0, failure;
  async function worker() {
    while (!failure && next < names.length) {
      if (signal?.aborted) return;
      try { await visit(names[next++]); } catch (e) { failure ||= e; }
    }
  }
  await Promise.all(Array.from({ length: Math.min(8, names.length) }, worker));
  signal?.throwIfAborted();
  if (failure) throw failure;
}
async function copy(root, dest, names, signal) {
  await eachFile(names, signal, async name => {
    const src = contained(root, name), to = contained(dest, name);
    const st = await fsp.lstat(src).catch(e => { if (e.code !== 'ENOENT') throw e; });
    if (!st) return; // 已跟踪但工作区已经删除。
    await fsp.mkdir(path.dirname(to), { recursive: true });
    if (st.isSymbolicLink()) {
      const target = await fsp.readlink(src);
      if (path.isAbsolute(target) || !platform.inside(path.resolve(path.dirname(to), target), dest)) throw Error('链接超出项目目录');
      return fsp.symlink(target, to);
    }
    if (!st.isFile()) throw Error('项目含子模块或特殊文件，请核对项目目录');
    await fsp.copyFile(src, to, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
    await fsp.chmod(to, st.mode & 0o777);
  });
}
// 只用于本单新建的基线和验收副本。大量小对象逐个 cp 会串行读写多次。
// 逐层建目录，普通文件优先写时复制，既不跟随链接，也不用硬链接共享可写内容。
async function copyTree(src, dest, signal, readOnlyDirs) {
  let level = [{ from: src, to: dest }];
  const modes = [];
  while (level.length) {
    const next = [], dirs = [];
    await eachFile(level, signal, async ({ from, to, entry }) => {
      if (entry?.isFile()) return fsp.copyFile(from, to, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
      if (entry && !entry.isDirectory()) return fsp.cp(from, to, { verbatimSymlinks: true, force: false, errorOnExist: true });
      const st = await fsp.lstat(from);
      if (!st.isDirectory()) throw Error('副本目录已改变');
      // 先让当前用户写完子项。调用方预建的私有元数据目录保留原权限。
      const created = await fsp.mkdir(to, { recursive: true, mode: 0o700 });
      if (created && (st.mode & 0o777) !== 0o700) dirs.push({ to, mode: st.mode & 0o777 });
      for (const child of await fsp.readdir(from, { withFileTypes: true })) {
        next.push({ from: path.join(from, child.name), to: path.join(to, child.name), entry: child });
      }
    });
    if (dirs.length) modes.push(dirs);
    level = next;
  }
  // 由内到外收紧权限，避免父目录先失去写入或遍历权限。
  for (const dirs of modes.reverse()) await eachFile(dirs, signal, ({ to, mode }) => {
    if (!(mode & 0o200)) readOnlyDirs.push(to);
    return fsp.chmod(to, mode);
  });
}
// 非 root 删除子项也需要目录写权限。仅在清理时处理副本中复制的只读目录，
// 通过已打开的目录核对路径，避免执行者把它或上级目录换成指向项目的链接。
async function allowCopyCleanup(dirs) {
  if (platform.windows || !dirs.length) return;
  await eachFile(dirs, null, async to => {
    let handle;
    try {
      handle = await fsp.open(to, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
      if (process.platform === 'linux') {
        if (platform.fdPath(handle.fd) !== path.resolve(to)) return;
      } else {
        if (await fsp.realpath(to) !== path.resolve(to)) return;
        const st = await fsp.lstat(to), opened = await handle.stat();
        if (st.ino !== opened.ino || st.dev !== opened.dev) return;
      }
      await handle.chmod(0o700);
    } catch { /* 已移动或无法打开的目录交给原清理逻辑处理 */ }
    finally { await handle?.close().catch(() => {}); }
  });
}
// 补丁被私密检查拦下的副本：留在节点私有目录 kept/ 下 24 小时（登录目录照删），到期在清扫、开下一单或定时器里删。
const KEEP_MS = 864e5;
function keptRoot(dir) {
  const kept = path.join(dir, 'kept');
  fs.mkdirSync(kept, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(kept).isDirectory() || !platform.inside(kept, dir)) throw Error('保留目录无效');
  return kept;
}
async function sweepKept(dir, now = Date.now()) {
  let names = [];
  try { names = await fsp.readdir(keptRoot(dir)); } catch { return; }
  for (const name of names) {
    const at = +(/-(\d{13})$/.exec(name) || [])[1];
    if (!at || now - at >= KEEP_MS) await fsp.rm(path.join(dir, 'kept', name), { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
}
async function keepCopy(dir, spec, work, meta, now = Date.now()) {
  const dest = path.join(keptRoot(dir), `${spec.id}-${spec.attempt}-${now}`);
  await fsp.mkdir(dest, { mode: 0o700 });
  await fsp.rename(work, path.join(dest, 'copy'));
  if (meta) await fsp.rename(meta, path.join(dest, 'copy.gitmeta'));
  setTimeout(() => { sweepKept(dir).catch(() => {}); }, KEEP_MS + 60000).unref();
  return dest;
}
function previewArchive(dir, spec) {
  return path.join(dir, 'node-results', digest(JSON.stringify([spec.id, spec.attempt])) + '.preview');
}
function workRoot(dir) {
  const work = path.join(dir, 'work');
  fs.mkdirSync(work, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(work).isDirectory() || !platform.inside(work, dir)) throw Error('副本目录无效');
  return work;
}
async function sweep(dir, now = Date.now()) {
  const root = workRoot(dir);
  const entries = await fsp.readdir(root, { withFileTypes: true });
  const abandoned = new Set();
  for (const e of entries) {
    const match = /^([\w.-]+-\d+)\.runner-home$/.exec(e.name);
    if (match) for (const suffix of ['', '.gitmeta', '.runner-home']) abandoned.add(match[1] + suffix);
  }
  for (const e of entries) {
    if (e.isDirectory() && /^\.apply-backup-[a-zA-Z0-9]{6}$/.test(e.name)) {
      await fsp.rm(path.join(root, e.name), { recursive: true, force: true, maxRetries: 3 });
      continue;
    }
    if (abandoned.has(e.name) || /^[\w.-]+-\d+\.runner-job$/.test(e.name)) {
      // 已持有节点独占锁。执行者也可能把登录材料写进副本，这单的三个目录一起清扫。
      await fsp.rm(path.join(root, e.name), { recursive: true, force: true, maxRetries: 3 });
      continue;
    }
    if (!e.isDirectory() || !/^[\w.-]+-\d+(?:\.gitmeta)?$/.test(e.name)) continue;
    const p = path.join(root, e.name);
    if (now - (await fsp.stat(p)).mtimeMs >= 7 * 864e5) await fsp.rm(p, { recursive: true, force: true });
  }
  await sweepKept(dir, now);
}
// 节点循环在没有任务和检查时串行调用，持有同一节点锁。
async function sweepIdle(dir, now) {
  await sweep(dir, now);
  const root = path.join(dir, 'node-results');
  if (!fs.lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return;
  for (const entry of await fsp.readdir(root, { withFileTypes: true })) {
    // 预览库只为看文件方便：没合入的单也满 30 天就清，之后预览退回用项目对象库还原
    if (entry.isDirectory() && /^[a-f0-9]{64}\.preview$/.test(entry.name)) {
      const dirPath = path.join(root, entry.name);
      if (now - (await fsp.lstat(dirPath)).mtimeMs >= 30 * 864e5) await fsp.rm(dirPath, { recursive: true, force: true });
      continue;
    }
    if (!entry.isFile() || !/^[a-f0-9]{64}\.json$/.test(entry.name)) continue;
    const file = path.join(root, entry.name);
    if (now - (await fsp.lstat(file)).mtimeMs < 30 * 864e5) continue;
    const rec = require('../remote/jsonfile.js').readJson(file, {});
    if (/^[a-f0-9]{40,64}$/.test(rec?.commit || '')) {
      await fsp.rm(file.slice(0, -5) + '.preview', { recursive: true, force: true });
      await fsp.unlink(file);
    }
  }
}
async function diskSpace(dir, minimum, statfs = fsp.statfs) {
  try {
    // workRoot 同时检查副本根不是联接点，磁盘值须取副本所在卷。
    const { bavail, bsize } = await statfs(workRoot(dir));
    const free = Number(bavail) * Number(bsize);
    if (Number.isSafeInteger(free) && free >= 0) return { free, minimum };
  } catch { /* 旧运行时或网络卷不支持空间查询时照常接单。 */ }
}
function patchBytes(patch) {
  const bytes = Buffer.from(patch.patch, 'base64');
  if (digest(bytes) !== patch.sha256) throw Error('补丁 sha256 不符');
  return bytes;
}
function indexGit(work, meta, signal, isolated, input, index = path.join(meta, 'preview.index')) {
  return (...args) => {
    // 本人进程从私有目录启动，始终使用交给执行者之前留存的 Git 元数据。
    if (isolated && (!fs.lstatSync(work).isDirectory() || !platform.inside(work, path.dirname(meta))))
      throw Error('副本目录无效');
    const hooks = isolated ? path.join(meta, 'hooks') : '';
    return git(isolated ? meta : work, ['--no-optional-locks', '--git-dir=' + meta, '--work-tree=' + work,
      '-c', 'core.autocrlf=false', '-c', 'core.hooksPath=' + hooks, ...args], { signal, input, env: { ...cleanEnv(), GIT_INDEX_FILE: index } });
  };
}
async function copyProject(root, work, project, mode, signal) {
  const list = async (...args) => zeroList(await git(root, ['ls-files', '-z', ...args], { signal }));
  // -t 标出新文件。--exclude 只管未跟踪文件，依赖目录里的已跟踪文件仍完整带入。
  const files = await list('-t', '--cached', ...(project.copyUntracked === false ? [] :
    ['--others', '--exclude-standard', ...DEP_DIRS.map(d => '--exclude=/' + d)]));
  const tracked = [], untracked = [];
  for (const row of files) (row.startsWith('? ') ? untracked : tracked).push(row.slice(2));
  // 依赖目录按需带入：默认 auto，只带这一单用得上的（规则见 sandbox.js wantedDeps）。
  const deps = await findDeps(root, tracked, wantedDeps(project.copyDeps, mode, root));
  const patterns = project.copyIgnored.map(g => ':(top,glob)' + g);
  // 即使某份原件被 git add -f，或仓库的 ignore 规则改变，本机标记的材料仍只供运行。
  const ignored = patterns.length ? await list('--cached', '--others', '--deduplicate', '--', ...patterns) : [];
  const materials = new Set(ignored);
  const others = untracked.filter(name => !materials.has(name));
  await untrackedCap(root, others, signal);
  await copy(root, work, [...new Set([...tracked, ...others])].filter(name => !materials.has(name)), signal);
  return { deps, patterns, ignored, hasTests: tracked.some(p => verify.TEST_FILE_RE.test(p)) };
}
async function initCopy(work, g) {
  await g('init', '-q', '--template=');
  // 副本刚初始化，没有沿用源仓库配置。一次写完，Windows 少起两个 Git 进程。
  await fsp.appendFile(path.join(work, '.git', 'config'), '\n[core]\n\tautocrlf = false\n\tlongpaths = true\n'); // guard:ok 新副本本地配置
  // 绕过全局和仓库属性的换行/过滤转换，基线和最终树均保存工作区字节。
  await fsp.mkdir(path.join(work, '.git', 'info'), { recursive: true });
  await fsp.writeFile(path.join(work, '.git', 'info', 'attributes'), '* -text -filter -ident -working-tree-encoding\n'); // guard:ok 新副本 Git 属性
  await g('add', '-f', '.');
  await g(...hybridMod.NO_GC, '-c', 'user.name=vpsc-flow', '-c', 'user.email=flow' + '@' + 'vpsc.local', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'flow base', '--allow-empty');
}
// 第一次派任务到还不是 git 仓库的文件夹：自动 git init + 存一份快照（只在本机，不上传）。
// 副本、审阅、撤销都靠这份快照，所以必须在 AI 动手之前建（12-11 用户定：加文件夹时不强制，派任务时自动）。
// 不自动建的三种情况，各说清楚怎么办：本机没装 Git；里面套着别的项目（外层工作区）；文件太多。
const { SNAP_SKIP: HEAVY, SNAP_FILES, SNAP_BYTES } = require('./project-map.js');
const snapBuild = require('./snap-build.js');
// 存底前数一遍：异步分批（不卡服务）、signal 中止立刻停；超了上限（排除依赖和引擎缓存后 30 万个 / 10 GB）按「文件太多」处理。
// 存底都在后台（派单、Code 页闸门里、预存），遍历不设时限、数完为止（存底不卡对话 J2：大文件夹不再被 30 秒卡成「文件太多」）
// 超了上限就不再数文件，但浅两层还接着找套着的项目：工作区（几个项目放一起）要说「派给具体项目」，不能误报成「文件太多」（12-12 实测 demo1）
async function scanFolder(root, { signal, deadline = Infinity } = {}) {
  return scanOf(await require('./project-map.js').walkFolder(root, { signal, deadline, cap: SNAP_FILES * 2, describe: false, scan: true }));
}
const scanOf = w => ({ nested: w.scan.nested, files: w.scan.files, bytes: w.scan.bytes, timedOut: w.timedOut, full: w.full });
// walk：同一次开聊里 node-hybrid 已经走过的那一趟（walkFolder 的结果），给了就不再遍历；run 是跑 Git 的函数（测试打桩记参数）
// 存底分批（local/snap-build.js）：先建在 .loop-building/.git，每 5000 个文件写一次索引；中止、关机后再调用从断点接着存，建完才改名成 .git。
// 同一个文件夹同时只建一份，后来的等前一个（预存和开聊撞上时，开聊接着等这一份）。onProgress({ done, total, phase })
async function ensureRepo(project, dir, log = () => {}, signal, { walk, run: runGit = git, onProgress } = {}) {
  const root = require('./node-config.js').folderRoot(project.path, dir);
  return snapBuild.once(root, () => buildRepo(root, log, signal, { walk, runGit, onProgress }), { signal });
}
async function buildRepo(root, log, signal, { walk, runGit, onProgress }) {
  if (fs.existsSync(path.join(root, '.git'))) return root;
  try { gitBinary(); } catch { throw Error('派任务需要本机装 Git：回环先用它给文件夹存一份快照，改动你批准了才合进去。装好 Git（git-scm.com）后再派；主控对话和 Code 会话不受影响'); }
  const resume = snapBuild.isBuilding(root);
  if (!resume) {
    // 别处那一趟带了时限、没数完：重数一遍（不设时限）
    const { nested, files, bytes, full } = walk && !walk.timedOut ? scanOf(walk) : await scanFolder(root, { signal });
    if (nested.length) {
      const names = nested.slice(0, 3).map(p => path.relative(root, p)).join('、') + (nested.length > 3 ? ' 等' : '');
      // 正常不会走到这里：VPS 按项目地图把单子分到子项目（N1 ①）。走到了说明地图还没整理好（刚加的文件夹、或节点是旧版）
      throw Error(`「${path.basename(root)}」里面有 ${nested.length} 个项目（${names}），回环正在认这个文件夹里有什么：过一两分钟再派，会自动分到具体的那一个。主控对话和 Code 会话照样能看整个文件夹`);
    }
    if (files > SNAP_FILES || bytes > SNAP_BYTES || full) throw Error(`「${path.basename(root)}」文件太多（依赖和引擎缓存之外超过 ${SNAP_FILES / 10000} 万个或 ${SNAP_BYTES / 1024 ** 3} GB），自动存快照会很慢：请在这个文件夹里自己 git init、配好 .gitignore 并提交一次，再派`);
  }
  signal?.throwIfAborted();
  log(resume ? '上次给这个文件夹存的快照没存完：接着往下存' : '第一次给这个文件夹派任务：先存一份快照（git，只在本机），之后的改动都能审阅、撤销');
  const inside = snapBuild.inBuilding(root, (cwd, args) => runGit(cwd, args, { signal, timeout: 600000 })); // 一批 5000 个文件在冷的机械盘上可能超过两分钟
  try {
    if (!resume) {
      const gitDir = await snapBuild.initFolder(root, (cwd, args) => runGit(cwd, args, { signal })); // 已关掉 Git 自动整理
      // 依赖、缓存目录不进快照：写在 .git/info/exclude 里，不动你文件夹里的文件（引擎缓存由 buildFirst 按工程类型补）
      fs.appendFileSync(path.join(gitDir, 'info', 'exclude'), '\n# 回环自动建快照时排除\n' + HEAVY.map(n => n + '/').join('\n') + '\n*.log\nThumbs.db\n.DS_Store\n');
    }
    await snapBuild.buildFirst({ root, run: args => inside(root, args), signal, onProgress, message: '回环：第一次派任务前的快照' });
    await snapBuild.finishFolder(root);
  } catch (e) {
    // 中止（关回环、点跳过）或已经存进去一部分（比如某一批超时）：留着 .loop-building，下次从断点接着存；
    // 一批都没存进去的失败：删掉重来，文件夹恢复原样
    if (signal?.aborted || snapBuild.hasProgress(root)) throw Object.assign(Error('给文件夹存快照中途停了，下次接着存：' + e.message), { detail: e.detail });
    snapBuild.dropFolder(root);
    throw Object.assign(Error('给文件夹存快照失败，文件夹没被改动：' + e.message), { detail: e.detail });
  }
  return root;
}
/**
 * 预存（存底不卡对话 D）：选好文件夹就在后台存底，和用户打字同时进行。跟开聊时的 code-base.ensureLocal 走同一套：
 * 视频文件夹只存小文件（node-hybrid），其余整个存（ensureRepo）。同一个文件夹同时只跑一份，开聊时如果正在存就接着等这一份。
 * 已经是 Git 仓库（用户自己的或已存好的）直接返回，不碰它。
 */
async function prestore(project, dir, { signal, onProgress, log = () => {} } = {}) {
  const root = require('./node-config.js').folderRoot(project.path, dir);
  return snapBuild.once(root, async () => {
    const gitDir = path.join(root, '.git');
    if (fs.existsSync(gitDir) && !fs.existsSync(path.join(gitDir, hybridMod.MARK))) return { root, hybrid: false };
    const share = {};
    // 后台预存：遍历不设时限，Git 降低优先级（Windows BELOW_NORMAL），不跟前台抢盘
    const low = (cwd, args, o = {}) => git(cwd, args, { ...o, lowerPriority: true });
    const h = await hybridMod.prepare(project, dir, { log, git: (cwd, args) => low(cwd, args, { signal }), gitBinary, signal, share, onProgress, deadline: Infinity });
    if (h) return { root, hybrid: true };
    await ensureRepo(project, dir, log, signal, { walk: share.walk, onProgress, run: low });
    return { root, hybrid: false };
  }, { signal });
}
async function withJobPower(config, power, job) {
  const monitor = await power(config.preventIdleSleep !== false);
  try { return await job(monitor.awake); }
  finally { await monitor.close(); }
}
async function runJob({ dir, spec, project, config, signal, gateway, proxySource = process.env, execute = executeRound, verifyRun = run, nextTurn, onPreview, privateText = () => false, clock = protection.systemClock, models = [], modelCaps = {}, errorSummary = false, excludedSlots = [], recipeTools, host = platform, owner = require('os').homedir(), accountMode = false, bwrapMode = false, emit = () => {}, log = () => {} }) {
  const result = { v: 1, id: spec.id, attempt: spec.attempt, status: 'failed', rounds: 0, answer: '', files: [], verifies: [] };
  const state = { executor: spec.executor };
  const readOnlyDirs = [];
  let jobDir, login, box, work, meta, base, policy, profileHome, ignored = [], patterns = [], deps = [], roDeps = [];
  let hybrid = null, out = '', guard = null; // 混合存底（视频文件夹）：原片不复制、跑时只读，输出写到 输出/<单号>/
  const oldFilters = [], diagnostics = privateDiagnostics();
  let blocked = null, kept = '', noKeep = false, placeRoot = '';
  const proxyCheck = bwrapMode ? undefined : proxyGuard(proxyEnv(executorProxy(config, spec.executor, spec.accountSlot), proxySource));
  const outputSensitive = value => proxyCheck?.(value) || spec.budget && (diagnostics.sensitive(value) || privateText(value.toString()) ||
    Buffer.isBuffer(value) && privateText(value.toString('utf16le'))) || gateway?.sensitive(value) || login?.sensitive(value) || oldFilters.some(check => check(value));
  // 只认当单凭据原文（登录材料、网关钥匙、窗口种子、上游报错原文）：命中才拒绝。长得像凭据的（测试假数据、示例邮箱）
  // 不拦：任务说明、命令行、文件名、二进制照常放行；回执里的文字打码；补丁交给 VPS 标出位置待核对。
  const credExact = value => proxyCheck?.(value) || privateText(value.toString()) || Buffer.isBuffer(value) && privateText(value.toString('utf16le'))
    || gateway?.sensitive(value) || login?.sensitive(value) || oldFilters.some(check => check(value));
  const outputExact = value => spec.budget && diagnostics.exact(value) || credExact(value);
  // 补丁：只拦当单凭据原文（扫整份）；能定位到新增行就给文件和行号。样式命中不在这里拦。
  const patchHits = bytes => {
    const whole = [{ file: '', line: 0, exact: true }];
    if (privateText(bytes.toString()) || privateText(bytes.toString('utf16le'))) return whole;
    if (proxyCheck?.(bytes) || gateway?.sensitive(bytes) || login?.sensitive(bytes) || oldFilters.some(check => check(bytes))) return whole;
    return spec.budget ? diagnostics.patchHits(bytes).filter(h => h.exact) : [];
  };
  if (spec.budget || proxyCheck) {
    const deliver = emit;
    emit = item => { if (!outputSensitive(JSON.stringify(item))) return deliver(item); };
  }
  let meter, recovery, boardSession, resumed;
  const caps = capsOf(spec.executor);
  const templateOnly = spec.recipe?.templateOnly;
  function runSlot() {
    if (spec.accountSlot) return spec.accountSlot;
    if (caps.accounts.homeEnv === 'CODEX_HOME' && process.env.CODEX_HOME) {
      const slot = /^\.codex-([\w-]+)$/.exec(path.relative(owner, process.env.CODEX_HOME))?.[1];
      if (proto.safeSlot(slot)) return slot;
    }
    return 'default';
  }
  function withheld(error) {
    return { v: 1, id: spec.id, attempt: spec.attempt, rounds: result.rounds, answer: '', files: [], verifies: [],
      status: parentSignal?.aborted ? 'cancelled' : 'failed', ...(result.ranAt && { ranAt: result.ranAt, execMs: result.execMs }), error: meter?.reason || error,
      ...(meter && { runUsage: meter.usage, ...(!templateOnly && { runSlot: runSlot() }) }),
      ...(result.failure && { failure: result.failure }) };
  }
  const checkpoints = [];
  const roundGit = (args, input) => indexGit(work, meta, signal, true, input, path.join(meta, 'round.index'))(...args);
  const stage = () => rounds.stageTree(roundGit, work, base, patterns.map(p => p.replace('(top,glob)', '(top,glob,exclude)')),
    outputExact, true, name => emit({ kind: 'log', text: '已忽略纯换行变化' + (outputSensitive(name) || privateOutput(name) ? '' : '：' + name) }));
  const summary = text => outputExact(text || '') ? '[已打码]' : diagnostics.redact(text || '');
  const capture = () => rounds.checkpoint(checkpoints, result.rounds, result.ranAt, base, roundGit, stage, summary(state.answer));
  const parentSignal = signal;
  const snapshotAbort = new AbortController();
  const stopSnapshot = () => {
    if (parentSignal.reason !== 'handoff') snapshotAbort.abort(parentSignal.reason);
  };
  const slots = () => jobHome.codexSlots(owner).filter(s => !excludedSlots.includes(s));
  try {
    proto.checkSpec(spec);
    // 窗口批准已由 accept 核验。签名只用于宿主验签，执行参数和副本都无需携带。
    if (spec.approval) { spec = { ...spec }; delete spec.approval; }
    // 旧协议或关闭挑号时，本机版照旧用原位默认登录；签名核验已在节点接单时完成。
    const supportsSlots = slotsOn(spec.executor, host.windows ? 'win32' : 'linux');
    const agyProfile = supportsSlots && caps.accounts.homeEnv === 'profile-dir';
    if (spec.accountSlot && !supportsSlots) throw Error('本机节点不支持反重力分号');
    if (!templateOnly && !spec.accountSlot && process.env.VPSC_EDITION === 'loop' && supportsSlots)
      spec = { ...spec, accountSlot: 'default' };
    if (spec.budget) {
      meter = protection.meter(dir, spec, clock, emit, state, parentSignal);
      signal = meter.signal;
      result.runUsage = meter.usage;
    }
    if (spec.switching && !templateOnly) {
      recovery = protection.nodeRecovery({ spec, dir, cwd: path.resolve(project.path, spec.subdir).split(path.sep).join('/'), state, models, modelCaps, slots, emit, now: clock.now, errorSummary,
        redact: text => credExact(text) ? '' : text });
      await recovery.beforeStart(state);
      spec = { ...spec, model: state.model, effort: state.effort, ...(state.useAcc && { accountSlot: state.useAcc }) };
    }
    if (!templateOnly && agyProfile && (accountMode || bwrapMode)) throw Error('反重力请用本人账号运行');
    if (spec.accountSlot && !accountMode && !bwrapMode) {
      if (caps.accounts.homeEnv === 'CLAUDE_CONFIG_DIR') {
        profileHome = contained(workRoot(dir), spec.id + '-' + spec.attempt) + '.claude';
        login = jobHome.profileClaude(spec, profileHome, owner);
      } else login = jobHome.profileLogin(spec, owner, host);
      if (login.sensitive(JSON.stringify(spec)) || project.verify.some(login.sensitive)) throw Error('本机拒绝：任务参数含当单凭据');
    }
    if (!templateOnly && meter && !login && !accountMode && !bwrapMode && !gateway) login = jobHome.ownerLogin(spec, dir, owner);
    // 没装 Git 的电脑：回环自带的那份还在下时等它下完（N2 ⑦）；下不成下面照旧报「需要装 Git」
    await require('./git-tool.js').ready({ dataDir: dir, log, signal });
    signal?.throwIfAborted();
    // 普通仓库不需要两次调用 folderRoot 判定是否要初始化。下面仍对所有项目做严格的根目录和元数据校验。
    const gitDir = path.join(project.path, '.git');
    if (!fs.existsSync(gitDir) || fs.existsSync(path.join(gitDir, hybridMod.MARK))) {
      const share = {}; // 同一单只遍历一次：判断视频文件夹那一趟的结果交给 ensureRepo 接着用
      hybrid = await hybridMod.prepare(project, dir, { log, git: (cwd, args) => git(cwd, args, { signal }), gitBinary, signal, share });
      if (!hybrid) await ensureRepo(project, dir, log, signal, { walk: share.walk });
    }
    const { root, head } = await projectInfo(project.path, dir, {
      profiles: Boolean(spec.accountSlot) || process.env.VPSC_EDITION === 'loop', signal,
    });
    placeRoot = root;
    signal?.throwIfAborted();
    const shot = spec.relayFor || spec.shotOf;
    if (hybrid || shot) out = await hybridMod.ensureOut(root, spec.id);
    policy = red.atStart(root, spec.redSha256);
    const job = { redlines: policy, verify: spec.verify, redVerify: [...(spec.redVerify || [])] };
    let dest = contained(workRoot(dir), spec.id + '-' + spec.attempt);
    if (accountMode || bwrapMode) {
      // 外层目录始终由节点持有。即使家目录已删、清理其余文件时断电，启动时仍能认出整单。
      await fsp.mkdir(dest + '.runner-job', { mode: 0o700 });
      jobDir = dest + '.runner-job';
      dest = path.join(jobDir, 'copy');
    }
    await fsp.mkdir(dest, { mode: 0o700 }); work = dest;
    emit({ kind: 'status', status: 'preparing' });
    signal?.throwIfAborted();
    const copied = await copyProject(root, work, project, spec.mode, signal);
    ({ deps, patterns, ignored } = copied);
    result.hasTests = copied.hasTests;
    roDeps = deps.filter(d => RO_DEPS.includes(d));
    if (deps.length) log('带上依赖目录：' + deps.join('、') + '（只读挂载，不进补丁）');
    const g = (...args) => git(work, ['-c', 'core.autocrlf=false', '-c', 'core.hooksPath=', ...args], { signal });
    await initCopy(work, g);
    // 执行者仍能查询副本的 Git。只读单不用出补丁、预览或验收，省下整份私有对象库。
    let tree;
    if (spec.mode === 'write') {
      [base, tree] = (await g('rev-parse', 'HEAD', 'HEAD^{tree}')).toString().trim().split(/\r?\n/);
      const metaPath = dest + '.gitmeta';
      await fsp.mkdir(metaPath, { mode: 0o700 });
      meta = metaPath;
      await copyTree(path.join(work, '.git'), meta, signal, readOnlyDirs);
      await fsp.copyFile(path.join(meta, 'index'), path.join(meta, 'preview.index'));
    }
    // 依赖目录在基线提交后、起点验收前带入副本，不进基线也不进补丁。
    await copyDeps(root, work, deps, signal, readOnlyDirs);
    const cwd = spec.subdir ? contained(work, spec.subdir) : work;
    if (spec.mode === 'write') onPreview?.({ work, sensitive: value => diagnostics.sensitive(value) || outputSensitive(value),
      files: () => verify.changed(indexGit(work, meta, signal, true), base,
        [...patterns.map(p => p.replace('(top,glob)', '(top,glob,exclude)')), ...deps.map(d => ':(top,exclude,literal)' + d)]) });
    let homeIndex = 0;
    async function prepareBox() {
      const home = path.join(jobDir, homeIndex++ ? 'home-' + homeIndex : 'home');
      await fsp.mkdir(home, { mode: 0o700 });
      const linuxBox = require('./linux-box.js');
      if (!templateOnly) login = jobHome.prepare(dir, spec, home, bwrapMode ? linuxBox.loginOptions(home, owner) : { owner });
      const vars = { ...login?.vars, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'safe.directory',
        GIT_CONFIG_VALUE_0: bwrapMode ? linuxBox.WORK : work.split(path.sep).join('/') };
      if (bwrapMode) {
        const binds = hybrid ? [{ src: hybrid.root, ro: true }] : [];
        if (out) binds.push({ src: out, ro: false });
        box = await linuxBox.prepare({ state: dir, executor: spec.executor, jobDir, work, home, binds,
          resourceLimits: config.resourceLimits, read: spec.mode === 'read', sensitive: outputExact, vars, roDeps });
      } else {
        box = { dir, sensitive: outputExact, vars };
        await require('./win-box/account.js').grant(home);
      }
      await login?.start();
      if (outputExact(JSON.stringify(spec)) || project.verify.some(outputExact)) throw Error('本机拒绝：任务参数含当单凭据');
    }
    if (accountMode || bwrapMode) await prepareBox();
    if (!templateOnly) { // N2 ④-2 / ②：备好 AI 用的自带工具目录（node、简易 npm）；低权限账户要能读
      const xt = require('./exec-tools.js');
      await xt.prepare(dir).catch(e => emit({ kind: 'log', text: '回环自带的 node / npm 没备好（' + e.message + '），AI 只能用电脑上装好的' }));
      if (accountMode) await xt.grantBox(dir).catch(e => emit({ kind: 'log', text: '低权限账户读不到回环自带的工具（' + e.message + '）' }));
    }
    if (out && accountMode) {
      const acct = require('./win-box/account.js');
      if (hybrid) await acct.grantReadOnly(hybrid.root);
      await acct.grant(out);
    }
    const sessionHome = () => {
      if (caps.accounts.homeEnv === 'CLAUDE_CONFIG_DIR') return login?.vars?.CLAUDE_CONFIG_DIR || path.join(dir, 'claude-node');
      if (!box) return;
      return caps.accounts.homeEnv ? login.vars[caps.accounts.homeEnv] : path.join(login.vars.HOME, '.local/share/opencode');
    };
    const scopedSession = () => require('./node-session.js').session(dir, spec, project, bwrapMode ? 'bwrap' : accountMode ? 'account' : 'owner', box?.inner ? box.inner(cwd) : cwd, owner);
    if (spec.board && caps.resume.supported) {
      boardSession = scopedSession();
      resumed = boardSession.restore(sessionHome());
      if (resumed) state.sid = resumed;
    }
    const check = async (command, root = work, sandbox = box, truncate = true, timeout = spec.timeouts.verifyMs) => {
      signal?.throwIfAborted();
      const locked = Array.isArray(command);
      // 内置改名检查（模板「批量改名」）：不跑命令，在本进程里拿基线元数据核对副本；起点那遍没东西可比，直接算过
      if (!locked && verify.isBuiltin(command)) {
        const r = root === work ? await verify.renameCheck(indexGit(work, meta, signal, true), base,
          work, [...patterns.map(p => p.replace('(top,glob)', '(top,glob,exclude)')), ...deps.map(d => ':(top,exclude,literal)' + d)]) : { code: 0, out: '', at: Date.now() };
        return { ...r, root: bwrapMode ? '/work' : root };
      }
      const where = !locked && spec.subdir ? contained(root, spec.subdir) : root;
      if (!platform.inside(where, root)) throw Error('验收目录超出副本');
      const [cmd, args] = locked ? [process.execPath, command] : platform.command(command);
      // 每遍验收都是独立命令。继承外层 node:test 的内部标记会让 node --test 跳过整次运行。
      // N2 ⑦ 走查：验收和 AI 用同一套自带工具（node、简易 npm、Git、视频工具）；原来没接，电脑上没装 Node 时起点验收就报 npm 不存在
      const env = require('./exec-tools.js').extendPath(cleanEnv(), dir);
      delete env.NODE_TEST_CONTEXT;
      const v = await verifyRun(cmd, args, { cwd: where, env, signal, awake: clock.awake, ownerJob: spec.budget && dir, rawCmd: !locked && !platform.processGroup, truncate,
        box: sandbox?.kind === 'bwrap' ? { ...sandbox, verify: true } : sandbox, timeout });
      return { code: v.code, root: bwrapMode ? '/work' : root, timedOut: v.timedOut, truncated: v.truncated, out: v.stdout.toString() + (v.stderr.length ? '\n' + v.stderr.toString() : ''), at: Date.now() };
    };
    if (spec.verify && spec.mode === 'write') {
      meter?.pause();
      const start = clock.now();
      try {
        const repo = [config.name, spec.project, root, spec.subdir, bwrapMode ? 'bwrap' : accountMode ? 'account' : 'off'];
        result.verifyBase = await cachedBase([repo, [head, tree], spec.verify, spec.lock], async (timeout, started) => {
          const scratch = path.join(jobDir || meta, 'exam');
          await copyTree(work, scratch, signal, readOnlyDirs);
          await copy(root, scratch, ignored, signal);
          let sandbox = box;
          if (bwrapMode) sandbox = { ...box, work: scratch };
          if (accountMode) {
            await require('./win-box/account.js').grantWork(scratch, roDeps);
            sandbox = { ...box, vars: { ...box.vars, GIT_CONFIG_VALUE_0: scratch.split(path.sep).join('/') } };
          }
          started();
          try { return await check(spec.verify, scratch, sandbox, true, timeout); }
          catch (e) { if (e.message === '执行超时') throw Error('起点验收超时'); throw e; }
        }, {
          spec, signal,
          onStart(at) {
            emit({ kind: 'status', status: 'preparing', verifyBase: 'running', at });
            emit({ kind: 'log', text: '起点验收：' + spec.verify });
          },
          validate(summary) {
            if (login?.sensitive(JSON.stringify(summary))) throw Error('本机拒绝：验收输出含当单凭据');
          },
          onSkip(text) {
            result.verifyBaseSkipped = true;
            emit({ kind: 'log', text });
          },
        });
        signal?.throwIfAborted();
        emit({ kind: 'status', status: 'preparing', verifyBase: result.verifyBaseSkipped ? 'skipped' : 'done' });
      } finally { result.verifyBaseMs = clock.now() - start; meter?.resume(); }
    }
    if (spec.carry) {
      try {
        if (spec.carry.reverse) await git(work, ['apply', '-R', '--binary', '-'], { input: patchBytes(spec.carry.reverse), signal });
        if (spec.carry.patch) await git(work, ['apply', '--binary', '--whitespace=nowarn', '-'], { input: patchBytes(spec.carry), signal }); }
      catch { result.carryFailed = true; throw Error('未能带上上一轮补丁'); }
    }
    await copy(root, work, ignored, signal);
    if (accountMode) await require('./win-box/account.js').grantWork(work, roDeps);
    let prompt = spec.prompt;
    if (hybrid) {
      const copies = (spec.recipe?.copies || []).map(c => ({ job: c.job, files: [c.file] }));
      // 清走原单后按文件重做，旧单的成品和补片仍按上游输入保护。输出目录不在 hybrid.big 里。
      if (spec.recipe?.id === 'concat' && spec.recipe.useInputs && (!spec.subdir || spec.recipe.rootOutputs)) {
        for (const file of spec.recipe.files) {
          const [top, job, ...parts] = file.split('/');
          if (top === hybridMod.OUT_DIR && parts.length) copies.push({ job, files: [parts.join('/')] });
        }
      }
      const inputs = hybridMod.inputFiles(hybrid.root, [...(spec.inputs || []), ...copies]); // 补片同样只读
      guard = await hybridMod.protect({ dir, root: hybrid.root, big: hybrid.big.concat(inputs.map(i => i.rel)), id: spec.id + '-' + spec.attempt });
      // 拼接交给 AI 时，由模板只列出检测通过的片段，避免把坏片也写进提示。
      prompt += hybridMod.promptNote(hybrid.root, out, spec.recipe?.id === 'concat' ? [] : inputs.map(i => i.abs));
      emit({ kind: 'log', text: `视频文件夹：${hybrid.big.length} 个原片直接读、跑的时候只读，输出写到 ${hybridMod.OUT_DIR}/${spec.id}/` });
      if (inputs.length) emit({ kind: 'log', text: `接着上一步做：拿到 ${inputs.length} 个上一步的输出当输入（跑的时候只读）` });
    } else if (shot && !spec.recipe) {
      // 普通文件夹里的纯 AI 镜头也要给出真实的输出路径，收尾才能把成品交给重拼单。
      prompt += '\n\n所有输出文件写到：' + out + '（已建好，别改动或覆盖原文件）。';
    }
    // N2 ① 一键视频模板：先按固定配方直接跑 ffmpeg。做成了这一单就不叫 AI；
    // 做不成但 AI 能接手的，把配方命令、素材信息和报错接在提示词后面，照原来的流程交给执行者
    let recipeDone = false;
    if (spec.recipe) {
      const r = await require('./node-recipe.js').step({ spec, project, dir, hybrid, out, emit, signal, ...(recipeTools && { tools: recipeTools }) });
      if (!out) out = r.out;
      if (r.guard) guard = r.guard;
      result.recipe = { id: spec.recipe.id, ...(r.takes && { takes: r.takes }), ...(r.takeNames && { takeNames: r.takeNames }) };
      if (r.issues) Object.assign(result.recipe, { issues: r.issues, joined: r.joined });
      if (r.ok) { recipeDone = true; result.recipe.notes = r.notes.slice(0, 10); }
      else {
        if (templateOnly) {
          result.recipe.needsLogin = true;
          const why = (r.error || '没能处理这些文件').replace(/ffmpeg|ffprobe/gi, '视频工具');
          throw Error('固定做法没做成，' + why + '。登录一个 AI 账号后点「重做」，可以让 AI 接着做。');
        }
        prompt += r.prompt; result.recipe.handoff = true;
        // 普通文件夹没走混合存底，上面没给隔离账户开输出文件夹的写权限；交给 AI 前补上
        if (!hybrid && !shot && accountMode) await require('./win-box/account.js').grant(out);
      }
    }
    if (spec.mode === 'write') {
      try {
        const attached = ctxMod.attach(prompt, { repo: cwd, prompt: spec.prompt, stopAt: work });
        if (attached.parts.length) {
          prompt = attached.prompt;
          emit({ kind: 'log', text: '附上了开工前须知：' + attached.parts.join('、') });
        }
      } catch { /* 读项目说明失败不阻塞开跑 */ }
    }
    for (let round = 0; !recipeDone && round <= spec.retries; round++) {
      signal?.throwIfAborted();
      meter?.resume();
      if (!platform.inside(cwd, work)) throw Error('执行目录超出副本');
      if (policy) result.redResults = red.resultRows(job);
      result.rounds++; emit({ kind: 'status', status: 'running', round: result.rounds });
      state.curPrompt = state.roundPrompt = prompt;
      const attempt = async () => {
        if (recovery && state.useAcc !== spec.accountSlot) {
          if (login) {
            await login.refresh(true);
            oldFilters.push(login.sensitive);
          }
          spec = { ...spec, accountSlot: state.useAcc };
          if (box) {
            // Windows 的下一次调用仍以同一个低权限账户启动，先收回它能读的上一份临时登录。
            await login.finish();
            await fsp.rm(login.vars.HOME, { recursive: true, force: true, maxRetries: 3 });
            login = undefined;
            await prepareBox();
          }
          else login = jobHome.profileLogin(spec, owner, host);
          if (spec.board && caps.resume.supported) boardSession = scopedSession();
        }
        if (recovery && box && caps.resume.scope === 'provider' && state.model !== spec.model) {
          if (state.model.split('/')[0] !== spec.model.split('/')[0]) {
            await login.refresh(false);
            login.provider(state.model);
          }
          spec = { ...spec, model: state.model };
          if (spec.board && caps.resume.supported) boardSession = scopedSession();
        }
        const selected = recovery ? { ...spec, model: state.model, effort: state.effort } : spec;
        const launch = async (runSignal, activity, checkpoint) => {
          runSignal?.throwIfAborted();
          const started = clock.now();
          try {
            return await execute({ spec: selected, project, cwd, dir, gateway, proxySource, config, awake: clock.awake,
              prompt: state.curPrompt, state, signal: runSignal, activity, box, host, owner, vars: profileHome && login.vars,
              rememberError: meter && diagnostics.remember,
              emit(item) {
                if (item.kind === 'tok') checkpoint?.();
                // 登录文件可能在运行中刷新，原文等收尾核对后再发送。
                if (meter && (item.kind === 'answer' || item.kind === 'sid')) return;
                if (outputSensitive(JSON.stringify(item))) return;
                // 最近一步摘要（act）只有文件名、命令开头和一句说明，已按长相去掉像凭据的片段：照常发，再对一遍当前登录文件
                if (item.kind === 'act') { if (login?.sensitive(JSON.stringify(item))) return; }
                else if (login && (box ? item.kind !== 'tok' : item.kind === 'answer')) return;
                emit(item);
              }
            });
          } finally {
            result.ranAt = Date.now();
            result.execMs = (result.execMs || 0) + Math.max(0, clock.now() - started);
          }
        };
        try {
          if (meter) await meter.run(launch);
          else await launch(signal);
        } catch (e) {
          const hint = platform.windows && platform.antivirusHint(e);
          if (hint) log(hint);
          if (meter && !meter.reason && !e.nodeLimit && !hint) diagnostics.remember(e.message);
          if (parentSignal?.aborted) state.cancelled = true;
          if (e.message === '到预算') state.budgetStop = e.message;
          throw e;
        }
      };
      try {
        for (;;) {
          const run = () => recovery ? recovery.runSafe(state, attempt) : attempt();
          try { await run(); parentSignal?.throwIfAborted(); }
          catch (e) {
            // guard:ok 官方 CLI 用错误正文报告续会话失败。仅会话不存在可以用原看的摘要重开。
            if (!resumed || state.sid !== resumed || !/(?:session|thread|conversation).*(?:not found|no longer exists)|(?:no|unknown|missing) (?:session|thread|conversation)/i.test(e.message)) throw e;
            state.sid = ''; resumed = ''; await run();
          }
          resumed = '';
          if (!spec.board || round || !nextTurn) break;
          meter?.pause();
          const text = await nextTurn(signal);
          meter?.resume();
          if (!text) break;
          if (outputSensitive(text)) throw Error('本机拒绝：插话含当单凭据');
          state.curPrompt = state.roundPrompt = text;
        }
      } catch (e) {
        if (parentSignal?.aborted || e.message === '节点跑单保护记录无法保存') throw e;
        if (e.nodeLimit) { result.failure = { kind: 'infra' }; throw e; }
        const classified = recovery?.failed(e.message);
        if (meter && privateText(e.message) && (!classified || classified.failure.kind === 'executor'))
          throw Error('本机拒绝：输出含私密字段');
        if (!classified) throw e;
        state.answer = '';
        Object.assign(result, classified);
        throw Error(result.error);
      }
      if (login) await login.refresh(false);
      if (spec.mode === 'read') break;
      meter?.pause();
      const row = await capture();
      let locked;
      if (policy || spec.lock?.length) {
        // ignored 本来就是按这组通配符列出来的，通配排除已全覆盖；别再逐个文件加排除，
        // 原件一多（大项目 3000+ 个）命令行就超过 Windows 32K 上限，spawn ENAMETOOLONG。
        const files = row.tree ? row.files : await verify.changed(indexGit(work, meta, signal, true), base,
          [...patterns.map(g => g.replace('(top,glob)', '(top,glob,exclude)')), ...deps.map(d => ':(top,exclude,literal)' + d)]);
        locked = verify.lockResult(spec.lock, files, result.verifyBase);
        if (policy) verify.attachRed(job, red.actualFields(job, files), text => { if (!login) emit({ kind: 'log', text }); });
      }
      if (!locked && !spec.verify && !job.redVerify.length) break;
      emit({ kind: 'status', status: 'verifying', ranAt: result.ranAt, execMs: result.execMs });
      let raw;
      if (!locked && spec.verify) {
        try { raw = await check(spec.verify); }
        catch (e) {
          if (e.message === '执行超时') row.verify = { code: 124, timedOut: true };
          throw e;
        }
      }
      const main = locked || (raw && await verify.judgeRound(result.verifyBase, raw, spec.lock, args => check(args)));
      if (main) {
        rounds.verified(row, main, summary, raw);
        result.verifies.push(main);
        const text = verify.verifyLog(main).slice(0, 2000);
        if (login?.sensitive(text)) throw Error('本机拒绝：验收输出含当单凭据');
        emit({ kind: 'log', text });
      }
      if (policy && !locked) {
        result.redResults = red.resultRows(job);
        await verify.runRed(result.redResults, cmd => check(cmd, work, box, false), project.verify);
      }
      const feedback = verify.retryPrompt(spec.verify, main, result.redResults);
      if (!feedback) break;
      if (login) {
        await login.refresh(false);
        if (login.sensitive(feedback)) throw Error('本机拒绝：验收输出含当单凭据');
      }
      if (round === 0 && state.tok) result.tok1 = { ...state.tok };
      if (spec.retryPrompt) {
        prompt = feedback + spec.retryPrompt.rules + red.mergeReminders(spec.retryPrompt.remind, red.reminders(job)) + spec.retryPrompt.impact;
      } else {
        prompt = feedback + red.reminders(job);
        if (spec.impactSha256) prompt += '\n\n' + spec.prompt;
      }
    }
    if (boardSession && state.sid) {
      try { boardSession.save(sessionHome(), state.sid, outputSensitive); } catch { log('会话未能保存，下次带看板摘要开跑'); }
    }
    result.status = 'ok';
  } catch (e) {
    result.error = (platform.windows && platform.antivirusHint(e)) || e.message;
    if (parentSignal?.aborted || !meter && e.message === '执行超时') result.status = 'cancelled';
  } finally {
    meter?.close();
    // 收手可能在 settling 事件飞向控制面的途中到达。只让普通取消中断宿主快照。
    parentSignal?.addEventListener('abort', stopSnapshot, { once: true });
    if (parentSignal?.aborted) stopSnapshot();
    signal = snapshotAbort.signal;
    if (parentSignal?.reason === 'handoff') {
      result.status = 'cancelled'; result.handoff = true; delete result.error;
    }
    if (meter?.reason && !parentSignal?.aborted) {
      result.status = 'failed'; result.error = meter.reason;
      result.failure = { kind: meter.reason === '到预算' ? 'budget' : meter.reason.includes('超时') ? 'infra' : 'executor' };
    }
  }
  try {
    if ((result.handoff || result.status !== 'cancelled') && !signal?.aborted) await emit({ kind: 'status', status: 'settling', ...(result.ranAt && { ranAt: result.ranAt, execMs: result.execMs }) });
    if (login) await login.refresh(true);
    if (result.handoff && (state.out?.final || state.out?.msgs?.length))
      state.answer = summary(state.out.final || state.out.msgs.at(-1));
    if (base && !result.carryFailed && (result.handoff || result.status !== 'cancelled') && !signal?.aborted && spec.mode === 'write') {
      if (result.ranAt && checkpoints.at(-1)?.n !== result.rounds) await capture();
      const last = checkpoints.at(-1);
      if (last?.dropped === rounds.secretRound) throw Error(rounds.secretRound);
      const tree = last?.tree || await stage();
      const final = { tree, ...await rounds.treePatch(roundGit, base, tree, outputExact) };
      if (final.bytes.length > 23 << 20) throw Error('补丁超过节点协议大小上限');
      const checks = policy && ((tree, files, answer) => red.checks(policy.checks, files, answer,
        (name, before) => roundGit(['cat-file', 'blob', (before ? base : tree) + ':' + name])));
      if (checks) result.redChecks = await checks(tree, final.files, state.answer);
      if (final.files.length) Object.assign(result, { files: final.files, patch: final.bytes.toString('base64'),
        sha256: final.sha256, patchSize: final.bytes.length });
      // 改到这台电脑的控制台配置目录、~/.ssh、浏览器配置目录（按真实路径，含软链 / 目录联接）：报给控制面进风险表（审计 A1-17(2a)）
      const placeHits = final.files.length && placeRoot ? sensitivePlaces.hits(placeRoot, final.files, sensitivePlaces.localPlaces({ confDirs: [dir, process.env.VPSC_CONF_DIR], home: owner })) : [];
      if (placeHits.length) result.places = placeHits.slice(0, 200);
      blocked = patchHits(final.bytes);
      if (!blocked.length) {
        blocked = null;
        if (checkpoints.length) result.checkpoints = await rounds.packRounds(checkpoints, base, final, roundGit, outputExact, checks);
        const archived = (result.checkpoints || []).filter(r => !r.dropped).map(r => ({ ...r, tree: checkpoints.find(c => c.n === r.n).tree }));
        if (final.files.length || archived.some(r => r.files.length)) {
          await flowFile.archiveBase(previewArchive(dir, spec), meta, base, tree, final.files, {
            rounds: archived, bin: gitBinary(), env: cleanEnv(), sensitive: text => diagnostics.exact(text) || credExact(text) || privateText(text) });
          result.base = base;
        }
      }
    }
    if (signal?.aborted) return withheld('已取消');
  } catch (e) {
    if (e.message === rounds.secretRound) {
      noKeep = true;
      return withheld('本机拒绝：补丁含当单凭据原文');
    }
    if (login) {
      // 包含无法核对新凭据的失败。先丢弃执行者输出，再返回固定消息；副本也不留（核对不了里面有没有凭据）。
      noKeep = true;
      return withheld('本机拒绝：未能安全核对登录信息或补丁');
    }
    if (result.handoff) result.partialError = summary(e.message);
    delete result.handoff;
    result.status = signal?.aborted || e.message === '执行超时' ? 'cancelled' : 'failed';
    result.error = e.message;
  } finally {
    parentSignal?.removeEventListener('abort', stopSnapshot);
    if (guard) {
      // 跑完解开原片只读，并核对有没有被动过（大小、修改时间）
      try { const touched = guard.release(); if (touched.length) result.mediaChanged = touched.slice(0, 20); }
      catch { log('原片只读解除失败，下次启动时再解'); }
    }
    if (out) result.outputs = await hybridMod.outputs(out).catch(() => []);
    // N2 ⑦ 走查：一个文件都没出（坏片、AI 也做不了）不在 输出/ 里留空文件夹；rmdir 只删空的，里面有东西就不动
    if (out && !result.outputs?.length) await fsp.rmdir(out).catch(() => {});
    // 只按样式命中（可能是测试假数据）才保留；命中当单凭据原文的副本照旧立即删。
    // 只为样式类拦截保留副本；当单凭据原文的副本照旧立即删（现在补丁只拦原文，这里实际不保留）。
    // 兜底：写任务执行者跑过、最后没成的，副本也保留 24 小时，能把做好的部分捞回来（取消、只读、命中当单凭据原文不留）。
    const failedRun = !blocked && !noKeep && result.status === 'failed' && result.rounds >= 1 && spec.mode === 'write';
    // 移入 kept 之前就要恢复清理所需的权限，否则 24 小时后仍删不掉。
    await allowCopyCleanup(readOnlyDirs);
    if ((failedRun || blocked && blocked.every(h => h.file && !h.exact)) && work) kept = await keepCopy(dir, spec, work, meta).catch(() => '');
    if (jobDir) {
      if (login) await login.finish().catch(() => log('新账户凭据库清理失败，下一单开跑前会再清'));
      // 即使副本有文件暂时被占用，也先清掉这一单的凭据；整目录删除会重试剩余部分。
      await fsp.rm(path.join(jobDir, 'home'), { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
      try { await fsp.rm(jobDir, { recursive: true, force: true, maxRetries: 3 }); }
      catch {
        log('隔离副本或临时登录目录清理失败，留待清扫');
        throw Error('本机拒绝：隔离任务目录尚未清理');
      }
    } else {
      for (const p of [profileHome, work, meta].filter(Boolean)) await fsp.rm(p, { recursive: true, force: true, maxRetries: 3 }).catch(() => log('副本清理失败，留待清扫'));
    }
  }
  if (parentSignal?.reason === 'handoff' && result.status === 'ok') {
    result.status = 'cancelled'; result.handoff = true;
  }
  if (result.recipe?.needsLogin && result.status !== 'failed') delete result.recipe.needsLogin;
  if (meter && !templateOnly) result.runSlot = runSlot();
  if (result.handoff) {
    for (const key of ['verifies','redResults','verifyBase']) {
      if (result[key]) result[key] = redactDeep(result[key], summary);
    }
  }
  result.answer = (result.handoff ? summary(state.answer) : state.answer || '').slice(-20000);
  if (state.tok) result.tok = state.tok;
  if (state.sid) result.sid = state.sid;
  if (blocked) {
    const where = blocked.filter(h => h.file && !outputSensitive(h.file)).slice(0, 3).map(h => h.line ? `${h.file} 第 ${h.line} 行` : h.file);
    return withheld('本机拒绝：补丁含当单凭据原文' + (where.length ? '（' + where.join('、') + (blocked.length > where.length ? ' 等' : '') + '）' : '') +
      (kept ? '；工作副本在本机保留 24 小时' : ''));
  }
  if (result.failure?.summary && (credExact(result.failure.summary) || privateOutput(result.failure.summary))) {
    delete result.failure.summary;
  }
  const { patch: _patch, ...plain } = result;
  const plainForExact = plain.failure?.summary ? { ...plain, failure: { ...plain.failure, summary: undefined } } : plain;
  if ((meter || login || gateway || proxyCheck) && outputExact(JSON.stringify(plainForExact))) {
    if (kept) await fsp.rm(kept, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
    return withheld('本机拒绝：输出含当单凭据');
  }
  // 报错原文不动（VPS 按它归类、判停单原因），保留位置记在节点日志里。
  if (kept && !blocked) log('这单没做成，工作副本在本机保留 24 小时：' + kept);
  // 只是长得像凭据的文字（测试假数据、示例邮箱）打码后照常回传，不作废整单。
  if (meter || login || gateway) for (const k of REDACT_FIELDS) if (result[k] !== undefined) result[k] = redactDeep(result[k], diagnostics.redact);
  if ((login || meter) && result.sid && result.status !== 'failed') emit({ kind: 'sid', sid: result.sid });
  if ((login || meter) && result.answer) emit({ kind: 'answer', text: result.answer });
  return result;
}
// 回执里给人看的文字字段；文件名、补丁、会话号不动（改了就对不上补丁 / 续不上会话）。
const REDACT_FIELDS = ['answer', 'error', 'midErr', 'partialError', 'verifies', 'redResults', 'redChecks', 'verifyBase'];
function redactDeep(v, redact) {
  if (typeof v === 'string') return redact(v);
  if (Array.isArray(v)) return v.map(x => redactDeep(x, redact));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redactDeep(x, redact)]));
  return v;
}
async function verifyProject({ dir, project, request, signal, accountMode, bwrapMode, resourceLimits, launch = run }) {
  if (!project || project.id !== request.project || request.projectPath !== undefined && project.path !== request.projectPath || !project.verify.includes(request.verify)) throw Error('项目或验收命令未登记');
  proto.subdir(request.subdir);
  const root = projectRoot(project.path, dir, undefined, true);
  const tmp = path.join(workRoot(dir), 'check-' + crypto.randomUUID() + '-1.runner-job');
  await fsp.mkdir(tmp, { mode: 0o700 });
  const work = path.join(tmp, 'copy'), home = path.join(tmp, 'home');
  const readOnlyDirs = [];
  try {
    await fsp.mkdir(work); await fsp.mkdir(home);
    const { deps, ignored } = await copyProject(root, work, project, 'write', signal);
    await initCopy(work, (...args) => git(work, ['-c', 'core.autocrlf=false', '-c', 'core.hooksPath=', ...args], { signal }));
    await copyDeps(root, work, deps, signal, readOnlyDirs);
    await copy(root, work, ignored, signal);
    const cwd = request.subdir ? contained(work, request.subdir) : work;
    const vars = { HOME: home, USERPROFILE: home, TEMP: home, TMP: home };
    const account = require('./win-box/account.js');
    const roDeps = deps.filter(d => RO_DEPS.includes(d));
    let box;
    if (bwrapMode) {
      box = await require('./linux-box.js').prepare({ state: dir, jobDir: tmp, work, home, vars, roDeps, resourceLimits });
      box.verify = true;
    } else if (accountMode) {
      await account.grantWork(work, roDeps); await account.grant(home);
      box = { dir, vars: { ...vars, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'safe.directory',
        GIT_CONFIG_VALUE_0: work.split(path.sep).join('/') } };
    }
    const [bin, argv] = platform.command(request.verify);
    const result = await launch(bin, argv, { cwd, signal, box, env: { ...require('./exec-tools.js').extendPath(account.boxEnv(), dir), ...vars },
      ownerJob: dir, rawCmd: !platform.processGroup, timeout: request.limitMs, limit: 1024, truncate: true });
    return { code: result.code };
  } catch (e) {
    if (e.message === '执行超时') return { timedOut: true };
    throw Error('节点验收检查失败');
  } finally {
    await allowCopyCleanup(readOnlyDirs);
    await fsp.rm(tmp, { recursive: true, force: true, maxRetries: 3 });
  }
}
module.exports = { ensureRepo, prestore, scanFolder, previewArchive, workRoot, diskSpace, sweepIdle, withJobPower, verifyProject, git, missingLock, contained, digest, patchBytes, runJob, sweep, sweepKept, keepCopy, zeroList, redactDeep };
