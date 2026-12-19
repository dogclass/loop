'use strict';
// 混合存底（N1 ②）：以音视频为主的文件夹（几十上百 GB 素材）派单时——
//   小文件（脚本、字幕、工程文件、配置）照旧存底：进 Git、复制到副本、审阅、可恢复；
//   超过阈值的音视频、压缩包不进存底、不复制，执行者直接读原文件夹里的原片；
//   原片在这一单跑的期间只读：Windows 上给原片加拒绝写入 / 删除 / 改名的权限项（目录加拒绝删除子项），
//   Linux 上去掉写权限（bwrap 隔离时原文件夹只读挂载）。由系统拦，不靠提示词。
//   所有输出写到 输出/<单号>/，几单并行互不覆盖；「恢复原样」= 小文件恢复 + 删掉这一单的输出文件夹。
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const pm = require('./project-map.js');
const { MEDIA } = pm;

const OUT_DIR = '输出';
const ARCHIVE = /\.(?:zip|rar|7z|tar|gz|tgz|bz2|xz|iso|dmg)$/i;
const BIG = 50 * 1024 ** 2; // 其他类型超过 50 MB 也不进存底
const MARK = 'loop-hybrid'; // .git 里有这个文件 = 回环建的混合存底
const HEAVY = new Set(['node_modules', '.venv', 'venv', '__pycache__', '.cache', '.git']);
const SCAN_CAP = 200000;
const WALK_MS = 30000; // 没存过底的文件夹，开聊前那一趟遍历最多走 30 秒，超时按「文件太多」处理
// 回环自己建的存底仓库：提交时不顺带跑 Git 自动整理（1 万个散对象会触发 gc --auto，G 盘实测 commit 78–109 秒 → 1 秒）。
// 只用在回环建的仓库上，不碰用户自己的仓库。
const snapBuild = require('./snap-build.js');
const { NO_GC } = snapBuild;
const HYBRID_BYTES = 2 * 1024 ** 3; // 总量超过 2 GB（大头是大文件）也走混合存底：只存小文件
function noAutoGc(root) {
  fs.appendFileSync(path.join(root, '.git', 'config'), '\n[gc]\n\tauto = 0\n[maintenance]\n\tauto = false\n'); // guard:ok 回环新建存底仓库的本地配置
}

const isMedia = (name, size) => MEDIA.test(name) || ARCHIVE.test(name) || size > BIG;
const posix = rel => rel.split(path.sep).join('/');
const BIG_SPEC = { test: isMedia, skipDirs: HEAVY, outDir: OUT_DIR };

// 找出不进存底的大文件（相对路径，/ 分隔）：音视频、压缩包、超过 50 MB 的；输出文件夹不算
async function bigFiles(root, { signal, deadline } = {}) {
  return (await pm.walkFolder(root, { signal, deadline, cap: SCAN_CAP, describe: false, big: BIG_SPEC })).big;
}

const isHybrid = w => pm.kindOf(w) === 'video' || w.bytes > HYBRID_BYTES;
// 没存过底的文件夹走一趟：项目地图的判断、大文件清单、存底前的数文件一起出（同一次开聊只走一遍）
// 遍历上限放到存底上限的两倍（30 万个文件 + 目录），真正卡住的是 30 秒的截止时间
function walkOnce(root, { signal, deadline = Date.now() + WALK_MS } = {}) {
  return pm.walkFolder(root, { signal, deadline, cap: Math.max(SCAN_CAP, pm.SNAP_FILES * 2), scan: true, big: BIG_SPEC, decide: w => isHybrid(w) ? 'big' : 'scan' });
}

// 这一单该不该走混合存底：回环建过混合存底的直接认；还没存底的，按项目地图的判断（以音视频为主）。
// share 给了就把这一趟的结果放进 share.walk，后面列大文件、node-work 存底前数文件直接用，不再走一遍
async function detect(root, { signal, deadline, share } = {}) {
  if (fs.existsSync(path.join(root, '.git'))) return fs.existsSync(path.join(root, '.git', MARK));
  // 以音视频为主，或大到没法整个存底（大头是大文件）：都只给小文件存底
  const w = await walkOnce(root, { signal, deadline });
  if (share) share.walk = w;
  return isHybrid(w);
}

// 已存过混合存底的大文件清单：已写进 exclude 的（文件还在的）+ 这次新出现的未跟踪大文件，新的补进 exclude。
// 不再全量遍历：git ls-files --others --exclude-standard 只列新出现的未跟踪文件，只 stat 这些（存底不卡对话 A）
// gitDir：默认文件夹里的 .git；首次存底没建完时是 .loop-building/.git（git 也要先用 snapBuild.inBuilding 包好）
function excluded(root, gitDir = path.join(root, '.git')) {
  let text = ''; try { text = fs.readFileSync(path.join(gitDir, 'info', 'exclude'), 'utf8'); } catch { return []; }
  return text.split(/\r?\n/).filter(l => l.startsWith('/') && !l.endsWith('/')).map(l => l.slice(1).replace(/\\(.)/g, '$1'));
}
async function refreshBig(root, { git, signal, gitDir } = {}) {
  const run = git || ((dir, args) => require('./node-work.js').git(dir, args, { signal }));
  let out;
  try { out = await run(root, ['ls-files', '--others', '--exclude-standard', '-z']); } catch (e) {
    signal?.throwIfAborted();
    // 存底仓库坏了、Git 跑不起来：退回全量遍历（慢，但原片照样都能锁上），不让这一轮直接失败
    const all = await bigFiles(root, { signal });
    if (all.length) writeExclude(root, all, gitDir);
    return all;
  }
  signal?.throwIfAborted();
  const fresh = [];
  const names = String(out).split('\0').filter(Boolean).slice(0, SCAN_CAP);
  for (let i = 0; i < names.length; i++) {
    if (i % 500 === 499) { await new Promise(resolve => setImmediate(resolve)); signal?.throwIfAborted(); }
    const rel = names[i], name = rel.slice(rel.lastIndexOf('/') + 1);
    if (rel.startsWith(OUT_DIR + '/')) continue;
    if (MEDIA.test(name) || ARCHIVE.test(name)) { fresh.push(rel); continue; } // 看名字就知道，不用 stat
    let size = 0; try { size = (await fsp.stat(path.join(root, ...rel.split('/')))).size; } catch { continue; }
    if (size > BIG) fresh.push(rel);
  }
  const known = (await Promise.all(excluded(root, gitDir).map(rel => fsp.lstat(path.join(root, ...rel.split('/'))).then(s => s.isFile() ? rel : null, () => null))))
    .filter(Boolean);
  if (fresh.length) writeExclude(root, fresh, gitDir);
  return [...new Set([...known, ...fresh])];
}
// 大文件写进 .git/info/exclude（按文件逐条，不动用户文件夹里的 .gitignore）；之后新加的素材每单开跑前补进去
function writeExclude(root, big, gitDir = path.join(root, '.git')) {
  const file = path.join(gitDir, 'info', 'exclude');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const old = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const have = new Set(old.split(/\r?\n/));
  const esc = rel => '/' + rel.replace(/([[\]*?!#\\ ])/g, '\\$1');
  const head = have.has('# 回环混合存底：音视频和大文件不进存底') ? [] : ['', '# 回环混合存底：音视频和大文件不进存底', '/' + OUT_DIR + '/',
    ...[...HEAVY].filter(n => n !== '.git').map(n => n + '/'), '*.log', 'Thumbs.db', '.DS_Store'];
  const add = big.map(esc).filter(line => !have.has(line));
  if (head.length || add.length) fs.appendFileSync(file, [...head, ...add].join('\n') + '\n');
}

// 准备混合存底：没存过底就建（git init + 只提交小文件），存过就补上新出现的大文件。返回 { root, big } 或 null（不是混合存底）
// signal 中止就抛出；share 给了，不是混合存底时把这一趟的遍历结果留在 share.walk，交给 node-work.ensureRepo 接着用
// 小文件分批存（local/snap-build.js）：先建在 .loop-building/.git，每 5000 个写一次索引，中止后再调从断点接着存，建完才改名成 .git。
// 同一个文件夹同时只建一份（和 node-work.ensureRepo、预存共用一把锁）。
// ext（Code 会话，存底不卡对话 F2）：{ dataDir, storeRoot? }——新建的混合存底放到文件夹外面（remote/snap-store.js），
// 混合标记记在存底的 meta.hybrid、exclude 写在存底的 info/exclude；文件夹里已有的旧混合存底（.git/loop-hybrid）照认。
// 派单不传 ext，照旧在文件夹里建 .git。
// deadline：没存过底时那一趟遍历的截止时间（默认 30 秒）；后台存底（Code 页闸门里、预存）传 Infinity，数完为止
async function prepare(project, dir, { log = () => {}, git, gitBinary, signal, share = {}, onProgress, ext = null, deadline } = {}) {
  const root = require('./node-config.js').folderRoot(project.path, dir);
  return snapBuild.once(root, () => prepareIn(root, { log, git, gitBinary, signal, share, onProgress, ext, deadline }), { signal });
}
async function prepareIn(root, { log, git, gitBinary, signal, share, onProgress, ext, deadline }) {
  if (fs.existsSync(path.join(root, '.git'))) {
    if (!fs.existsSync(path.join(root, '.git', MARK))) return null;
    return { root, big: await refreshBig(root, { git, signal }) }; // 已存过：只看新出现的未跟踪文件
  }
  if (ext && !snapBuild.isBuilding(root)) return prepareExt(root, { log, gitBinary, signal, share, onProgress, ext, deadline });
  const building = snapBuild.buildingGitDir(root);
  const resume = snapBuild.isBuilding(root);
  if (resume && !fs.existsSync(path.join(building, MARK))) return null; // 上次没存完的是普通存底：交给 ensureRepo 接着存
  const inside = snapBuild.inBuilding(root, git);
  let big;
  if (resume) {
    // 上次没存完：大文件清单 = 已写进 exclude 的 + 还没加进索引的文件里新认出的（不再全量遍历）
    big = await refreshBig(root, { git: inside, signal, gitDir: building });
    log(`上次给这个视频文件夹的小文件存底没存完：接着往下存（${big.length} 个音视频和大文件不存底）`);
  } else {
    if (!await detect(root, { signal, share, deadline })) return null;
    const w = share.walk;
    // 大文件没数全就存底，漏掉的原片会整个进 Git：宁可不存
    if (w.timedOut) throw Error(`「${path.basename(root)}」文件太多（${WALK_MS / 1000} 秒没数完），给小文件存底会很慢：请把素材分到几个子文件夹，在子文件夹里开聊或派单`);
    big = w.big;
    signal?.throwIfAborted();
    try { gitBinary(); } catch { throw Error('处理视频文件夹需要本机装 Git：回环用它给脚本、字幕这些小文件存底，不满意能恢复原样。装好 Git（git-scm.com）后再派'); }
    log(`第一次处理这个视频文件夹：脚本、字幕这些小文件先存一份底（${big.length} 个音视频和大文件不复制、不存底，直接读原文件，跑的时候只读）`);
  }
  try {
    if (!resume) {
      await snapBuild.initFolder(root, git); // 已关掉 Git 自动整理
      fs.writeFileSync(path.join(building, MARK), 'v1\n'); // guard:ok 混合存底标记，内容固定
      writeExclude(root, big, building);
    }
    await snapBuild.buildFirst({ root, run: args => inside(root, args), signal, onProgress, message: '回环：第一次处理前的存底（只含小文件）' });
    await snapBuild.finishFolder(root);
  } catch (e) {
    // 中止（关回环、点跳过）：留着 .loop-building，下次从断点接着存；别的失败：删掉重来，文件夹恢复原样
    if (signal?.aborted || snapBuild.hasProgress(root)) throw Object.assign(Error('给小文件存底中途停了，下次接着存：' + e.message), { detail: e.detail });
    snapBuild.dropFolder(root);
    throw Object.assign(Error('给小文件存底失败，文件夹没被改动：' + e.message), { detail: e.detail });
  }
  return { root, big };
}

// 视频文件夹的外置存底（F2）：小文件分批存进 <盘>:\.loop-store\<id>\git，大文件不进存底，在旁边 big\ 建硬链接（J3）。
// 上次没存完（meta.building）就接着存；外置存底已经存好的不会走到这里（code-base.ensureLocal 先查过）。
async function prepareExt(root, { log, gitBinary, signal, share, onProgress, ext, deadline }) {
  const snapStore = require('../remote/snap-store.js');
  const store = await snapStore.resolve(root, { dataDir: ext.dataDir, storeRoot: ext.storeRoot });
  if (store.kind !== 'ext') return null;
  if (store.exists) return snapStore.readMeta(store)?.hybrid ? { root, big: [], store: snapStore.brief(store), existing: true } : null;
  const meta = snapStore.readMeta(store);
  const resume = meta?.building === true && fs.existsSync(path.join(store.gitDir, 'HEAD'));
  if (resume && !meta.hybrid) return null; // 上次没存完的是普通存底：交给 createExt 接着存
  let bin;
  try { bin = gitBinary(); } catch { throw Error('处理视频文件夹需要本机装 Git：回环用它给脚本、字幕这些小文件存底，不满意能恢复原样。装好 Git（git-scm.com）后再开聊'); }
  const run = snapStore.runner(store, { bin, signal, timeout: 600000 });
  let big;
  if (resume) {
    big = await refreshBig(root, { git: (_dir, args) => run(args), signal, gitDir: store.gitDir });
    log(`上次给这个视频文件夹的小文件存底没存完：接着往下存（${big.length} 个音视频和大文件不存底）`);
  } else {
    if (!await detect(root, { signal, share, deadline })) return null;
    const w = share.walk;
    if (w.timedOut) throw Error(`「${path.basename(root)}」文件太多（${WALK_MS / 1000} 秒没数完），给小文件存底会很慢：请把素材分到几个子文件夹，在子文件夹里开聊`);
    big = w.big;
    signal?.throwIfAborted();
    const why = await snapStore.checkSpace(store, 0); // 只存小文件，大文件硬链接不占空间：只看那块盘留够余量
    if (why) throw Error(why);
    log(`第一次处理这个视频文件夹：脚本、字幕这些小文件先存一份底（${big.length} 个音视频和大文件不存底，建硬链接兜底）`);
  }
  await snapStore.create(store, {
    run, signal, big, hybrid: true, exclude: ['/' + OUT_DIR + '/'],
    build: g => snapBuild.buildFirst({ root, run: g, signal, onProgress, message: '回环：第一次处理前的存底（只含小文件）' }),
  });
  snapStore.adopt(store, ext.dataDir);
  // 大文件硬链接（J3）：存完底顺手建好，之后每轮开跑前再核一次
  try {
    const snapBig = require('../remote/snap-big.js');
    const g = await snapBig.watch({ dir: snapBig.dirFor(store.gitDir, true), root, files: big });
    if (!g.linked) snapStore.note(store, { bigLinks: false, bigWhy: g.why });
  } catch (e) { log('大文件硬链接没建成（每轮开跑前会再试）：' + e.message); }
  return { root, big, store: snapStore.brief(store) };
}

function outDir(root, id) {
  if (!/^[\w-]{1,80}$/.test(id)) throw Error('单号无效');
  return path.join(root, OUT_DIR, id);
}

// 接力单会把自己的输出目录交给 AI 写，逐层确认没有被链接到别处。
async function ensureOut(root, id) {
  const out = outDir(root, id);
  for (const dir of [path.dirname(out), out]) {
    await fsp.mkdir(dir, { recursive: true });
    if (!(await fsp.lstat(dir)).isDirectory()) throw Error('输出文件夹不能是链接');
  }
  return out;
}

// ---- 原片只读 ----
function lockFile(dir, id) { return path.join(dir, 'hybrid-locks', id + '.json'); }
let sidCache = null;
function userSid(run) {
  if (sidCache && run === defaultRun) return sidCache;
  const out = run(sys('whoami'), ['/user', '/fo', 'csv', '/nh']);
  const sid = /"(S-1-[\d-]+)"/.exec(out)?.[1];
  if (!sid) throw Error('读不到当前用户编号，原片无法设为只读');
  if (run === defaultRun) sidCache = sid;
  return sid;
}
// 用系统自带的 whoami / icacls：PATH 里排在前面的 Git 自带 whoami 不认 /user
const sys = name => path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', name + '.exe');
function defaultRun(cmd, args) {
  return require('child_process').execFileSync(cmd, args, { windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}
const DENY_FILE = '(WD,AD,WEA,WA,DE)', DENY_DIR = '(DC)';
function stampOf(abs) { try { const s = fs.statSync(abs); return s.size + '/' + Math.round(s.mtimeMs); } catch { return 'missing'; } }

// 别的单还锁着的记录（并行时几单读同一批原片）：解锁时跳过它们还占着的文件，原始权限沿用最早那份记录
function heldBy(dir, self) {
  const locks = path.join(dir, 'hybrid-locks');
  let names = []; try { names = fs.readdirSync(locks); } catch { return []; }
  const list = [];
  for (const name of names) {
    if (!name.endsWith('.json') || name === path.basename(self)) continue;
    try { list.push(JSON.parse(fs.readFileSync(path.join(locks, name), 'utf8'))); } catch { /* 记录坏了就不算 */ }
  }
  return list;
}

// 开跑前锁住原片，返回 release()（跑完解锁并核对原片有没有被动过）。锁的记录先落盘，节点中途退出也能在下次启动时解开。
// 几单并行锁同一批文件时按记录计数：最后一单跑完才真正解开（N1 ③）。
async function protect({ dir, root, big, id, platform = process.platform, run = defaultRun }) {
  const files = [...new Set(big.map(rel => path.join(root, ...rel.split('/'))))];
  const dirs = [...new Set(files.map(f => path.dirname(f)))];
  const before = Object.fromEntries(files.map(f => [f, stampOf(f)]));
  const record = { root, files, dirs, platform, modes: {} };
  const others = heldBy(dir, lockFile(dir, id));
  const { writeJson } = require('../remote/jsonfile.js');
  fs.mkdirSync(path.dirname(lockFile(dir, id)), { recursive: true });
  if (platform === 'win32') {
    record.sid = userSid(run);
    if (!writeJson(lockFile(dir, id), record)) throw Error('原片只读记录保存失败');
    try {
      for (const f of files) run(sys('icacls'), [f, '/deny', '*' + record.sid + ':' + DENY_FILE, '/q']);
      for (const d of dirs) run(sys('icacls'), [d, '/deny', '*' + record.sid + ':' + DENY_DIR, '/q']);
    } catch (e) { release(record, run, others); fs.rmSync(lockFile(dir, id), { force: true }); throw Error('原片设为只读失败，这一单没开跑：' + (e.stderr || e.message)); }
  } else {
    const earlier = Object.assign({}, ...others.map(r => r.modes || {}).reverse()); // 已被别的单锁着的，原始权限认那份记录
    for (const f of files) { try { record.modes[f] = earlier[f] ?? (fs.statSync(f).mode & 0o7777); } catch { /* 文件不见了就跳过 */ } }
    if (!writeJson(lockFile(dir, id), record)) throw Error('原片只读记录保存失败');
    for (const f of Object.keys(record.modes)) fs.chmodSync(f, record.modes[f] & ~0o222);
  }
  return {
    files,
    release() {
      release(record, run, heldBy(dir, lockFile(dir, id)));
      fs.rmSync(lockFile(dir, id), { force: true });
      return files.filter(f => stampOf(f) !== before[f]).map(f => posix(path.relative(root, f)));
    },
  };
}
function release(record, run = defaultRun, others = []) {
  const held = new Set(others.flatMap(r => [...(r.files || []), ...(r.dirs || [])]));
  if (record.platform === 'win32') {
    for (const p of [...record.files, ...record.dirs]) { if (held.has(p)) continue; try { run(sys('icacls'), [p, '/remove:d', '*' + record.sid, '/q']); } catch { /* 文件已不在 */ } }
  } else {
    for (const [f, mode] of Object.entries(record.modes || {})) { if (held.has(f)) continue; try { fs.chmodSync(f, mode); } catch { /* 文件已不在 */ } }
  }
}
// 节点启动时调用：上次中途退出没解开的锁全部解开
function recover(dir, run = defaultRun) {
  const locks = path.join(dir, 'hybrid-locks');
  let names = []; try { names = fs.readdirSync(locks); } catch { return 0; }
  let n = 0;
  for (const name of names.filter(x => x.endsWith('.json'))) {
    try { release(JSON.parse(fs.readFileSync(path.join(locks, name), 'utf8')), run); n++; } catch { /* 记录坏了就丢掉 */ }
    fs.rmSync(path.join(locks, name), { force: true });
  }
  return n;
}

// 这一单的产出：输出/<单号>/ 里的文件（相对 输出/<单号>/，带大小），最多列 200 个
async function outputs(out) {
  const list = [];
  async function walk(d) {
    let entries; try { entries = await fsp.readdir(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (list.length >= 200) return;
      const abs = path.join(d, e.name);
      if (e.isDirectory()) await walk(abs);
      else if (e.isFile()) list.push({ path: posix(path.relative(out, abs)), size: (await fsp.stat(abs).catch(() => ({ size: 0 }))).size });
    }
  }
  await walk(out);
  return list;
}

// 「恢复原样」：删掉这一单的 输出/<单号>/。只删回环建的这一层，链接只拆链接不跟进去
async function dropOutputs(dir, config, drop) {
  try {
    if (!drop || typeof drop.id !== 'string' || typeof drop.project !== 'string') throw Error('请求格式无效');
    const project = (config.projects || []).find(p => p.id === drop.project);
    if (!project) throw Error('这台电脑上没有这个项目');
    const root = require('./node-config.js').folderRoot(project.path, dir);
    const out = outDir(root, drop.job);
    const st = fs.lstatSync(out, { throwIfNoEntry: false });
    if (st?.isSymbolicLink()) fs.unlinkSync(out);
    else if (st) await fsp.rm(out, { recursive: true, force: true, maxRetries: 3 });
    return { id: drop.id, ok: true };
  } catch (e) { return { id: drop?.id, ok: false, error: '删输出失败：' + e.message }; }
}

// 从项目根核对整个路径。单独检查文件本身会漏掉中间目录的链接。
function isProjectFile(root, abs) {
  if (!abs.startsWith(root + path.sep)) return false;
  try {
    return fs.lstatSync(abs).isFile() && fs.realpathSync(abs) === path.join(fs.realpathSync(root), path.relative(root, abs));
  } catch { return false; } // 文件已移走或无法读取
}

// 下游单的输入（N1 ③）：上游各单 输出/<上游单号>/ 里列出的文件。只认那一层里真实存在的普通文件，最多 200 个；
// 返回 { rel（相对原文件夹，/ 分隔）, abs }，跑的时候跟原片一起设为只读。
// 拼接核对时用 { job, file, abs }，找不到的文件 abs 为 null，沿用清单顺序。
function inputFiles(root, inputs, { includeMissing = false } = {}) {
  const list = [];
  for (const it of Array.isArray(inputs) ? inputs : []) {
    let base; try { base = outDir(root, it.job); } catch { continue; }
    for (const rel of Array.isArray(it.files) ? it.files : []) {
      if (list.length >= 200) return list;
      if (typeof rel !== 'string' || !rel || path.isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) continue;
      const abs = path.join(base, ...rel.split('/'));
      if (!abs.startsWith(base + path.sep)) continue;
      const file = isProjectFile(root, abs);
      // 普通下游仍只看存在的文件。拼接要逐项核对，保留单号，不能靠同名文件反推来自哪一单。
      if (includeMissing) list.push({ job: it.job, file: rel, abs: file ? abs : null });
      else if (file) list.push({ rel: posix(path.relative(root, abs)), abs });
    }
  }
  return list;
}

function promptNote(root, out, inputs = []) {
  return '\n\n---\n（视频文件夹）这一单在副本里只放了脚本、字幕、工程文件这些小文件；音视频原片没有复制，直接读原文件夹：' + root +
    '\n原片是只读的（改写、删除、改名都会失败），加特效、降噪、剪辑一律读原片、写新文件。' +
    '\n所有输出文件写到：' + out + '（已建好；别写到别处，几单并行时各写各的）。' +
    (inputs.length ? '\n上一步的输出（这一单的输入）在：\n' + inputs.map(p => '- ' + p).join('\n') : '');
}

module.exports = { prepare, detect, isMedia, bigFiles, refreshBig, walkOnce, writeExclude, noAutoGc, NO_GC, outDir, ensureOut, protect, recover, outputs, dropOutputs, isProjectFile, inputFiles, promptNote, OUT_DIR, MARK };
