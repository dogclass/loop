'use strict';
// 外置存底（存底不卡对话 F / E / J1）：不是 Git 的文件夹，回环自己的存底仓库不再建在文件夹里（.git），
// 而是放在文件夹同一块盘的 <盘>:\.loop-store\<id>\（隐藏）；那块盘不能用（不可写、不是 NTFS/ReFS = 建不了硬链接）就退回数据目录 snapstore\。
//   <id> = 文件夹规范路径的 sha256 前 16 位；<id>\git\ 是仓库本体，<id>\meta.json 记 {v, path, createdAt, lastUsed, files, bytes, hybrid, fsmonitor}。
//   用 Git 时一律带环境变量 GIT_DIR / GIT_WORK_TREE（不写 core.worktree），这两个变量绝不进执行者的环境：AI 在文件夹里跑 git 仍是「不是仓库」。
//   数据目录 snapstore\registry.json 记着各个存底在哪（存在别的盘上也能列出来、删掉）。
// 文件夹（或上级）已有 .git 的（旧存底、用户仓库、派单建的）照旧用它：resolve 返回 kind 'folder'。
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { execFile, spawnSync } = require('node:child_process');
const platform = require('./platform/index.js');
const { writeJson, readJson } = require('./jsonfile.js');

const DIR_NAME = '.loop-store';
const ID_RE = /^[0-9a-f]{16}$/;
const GB = 1024 ** 3;
const FSMON_MIN_FILES = 5000; // 已定第 5 条：文件数 > 5000 才开 fsmonitor
const FSMON_IDLE_MS = 30 * 60e3; // 空闲 30 分钟停掉守护进程（它占着文件夹的目录句柄，USB 盘安全弹出会失败）
const MISSING_DAYS = 30, UNUSED_DAYS = 90; // 已定第 1 条：文件夹不在了 30 天后删、90 天没用过删
// 依赖、缓存目录不进存底（与 local/project-map.js 的 SNAP_SKIP 同一份）
const HEAVY = () => { try { return require('../local/project-map.js').SNAP_SKIP; } catch { return ['node_modules', '.venv', '__pycache__']; } };
const NO_GC = ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false'];

const winKey = p => (process.platform === 'win32' ? p.toLowerCase() : p);
function keyOf(dir) { return winKey(platform.canonical(dir)); }
function idOf(dir) { return crypto.createHash('sha256').update(keyOf(dir)).digest('hex').slice(0, 16); }
const storeDir = s => path.dirname(s.gitDir);
const metaFile = s => path.join(storeDir(s), 'meta.json');
const homeDir = dataDir => path.join(dataDir, 'snapstore');
const registryFile = dataDir => path.join(homeDir(dataDir), 'registry.json');
const configFile = dataDir => path.join(homeDir(dataDir), 'config.json');

// ---------------------------------------------------------------- 位置
// 设置页改的位置（空 = 默认：同盘 .loop-store）
function getRoot(dataDir) {
  const r = readJson(configFile(dataDir), {})?.root;
  return typeof r === 'string' && path.isAbsolute(r) ? r : '';
}
function setRoot(dataDir, root) {
  if (root && (typeof root !== 'string' || !path.isAbsolute(root))) throw Object.assign(Error('存底位置要写完整路径'), { status: 400 });
  fs.mkdirSync(homeDir(dataDir), { recursive: true });
  writeJson(configFile(dataDir), root ? { v: 1, root: path.resolve(root) } : { v: 1 });
  probed.clear();
  return getRoot(dataDir);
}

// 文件夹（或上级）里有 .git：照旧用它。父目录里只有一个空的同名目录不算
function gitTopOf(root) {
  let dir = root;
  for (;;) {
    const dot = path.join(dir, '.git');
    let st = null;
    try { st = fs.lstatSync(dot); } catch { /* 没有 */ }
    if (st && (dir === root || !st.isDirectory() || fs.existsSync(path.join(dot, 'HEAD')))) return dir;
    const up = path.dirname(dir);
    if (up === dir) return '';
    dir = up;
  }
}

// 这块盘能不能放存底：可写，且（同盘默认位置时）能建硬链接（NTFS / ReFS 才行，FAT / exFAT 不行；J3 也要靠硬链接）
const probed = new Map();
async function usable(loc, { hardlink, hide }) {
  const key = winKey(loc) + (hardlink ? '\0h' : '');
  if (probed.has(key)) return probed.get(key);
  let ok = false;
  const a = path.join(loc, '.probe-' + process.pid + '-' + crypto.randomUUID().slice(0, 8));
  try {
    const fresh = !fs.existsSync(loc);
    await fsp.mkdir(loc, { recursive: true });
    if (fresh && hide && process.platform === 'win32') await hideDir(loc);
    await fsp.writeFile(a, 'probe'); // guard:ok 可写探针，立刻删
    if (hardlink) await fsp.link(a, a + '.l');
    ok = true;
  } catch { ok = false; }
  finally {
    await fsp.rm(a, { force: true }).catch(() => {});
    await fsp.rm(a + '.l', { force: true }).catch(() => {});
  }
  probed.set(key, ok);
  return ok;
}
function hideDir(dir) {
  return new Promise(resolve => execFile('attrib', ['+h', dir], { windowsHide: true, timeout: 10000 }, () => resolve()));
}
const isUnc = p => /^\\\\/.test(p);
const driveOf = p => (/^[a-z]:[\\/]/i.test(p) ? p.slice(0, 1).toUpperCase() : '');

// 新存底放哪：指定位置（测试 / 设置页）→ 文件夹所在盘的 .loop-store → 数据目录
async function pickLocation(root, { dataDir, storeRoot } = {}) {
  const tries = [];
  const fixed = storeRoot || (dataDir ? getRoot(dataDir) : '');
  if (fixed) tries.push({ loc: path.resolve(fixed), hardlink: false, hide: false });
  else if (process.platform === 'win32' && driveOf(root) && !isUnc(root)) {
    tries.push({ loc: path.join(path.parse(root).root, DIR_NAME), hardlink: true, hide: true });
  }
  if (dataDir) tries.push({ loc: homeDir(dataDir), hardlink: false, hide: false, fallback: true });
  for (const t of tries) {
    // 存底不能落在文件夹自己里面（比如在盘根目录开聊），也不能把文件夹包进存底目录
    if (insideKey(t.loc, root) || insideKey(root, t.loc)) continue;
    if (await usable(t.loc, t)) return t;
  }
  throw Error('找不到能放存底的位置（文件夹所在的盘和回环数据目录都写不进去）');
}
function insideKey(child, parent) {
  const rel = path.relative(winKey(path.resolve(parent)), winKey(path.resolve(child)));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

// ---------------------------------------------------------------- 登记
function readRegistry(dataDir) {
  const r = readJson(registryFile(dataDir), null);
  return r && r.v === 1 && r.stores && typeof r.stores === 'object' ? r : { v: 1, stores: {} };
}
function register(dataDir, store) {
  if (!dataDir) return;
  const r = readRegistry(dataDir);
  r.stores[store.id] = { dir: storeDir(store), path: store.workTree };
  fs.mkdirSync(homeDir(dataDir), { recursive: true });
  writeJson(registryFile(dataDir), r);
}
function unregister(dataDir, id) {
  const r = readRegistry(dataDir);
  if (!r.stores[id]) return;
  delete r.stores[id];
  writeJson(registryFile(dataDir), r);
}
function readMeta(store) { return readJson(metaFile(store), null); }
function writeMeta(store, patch) {
  const meta = { ...(readMeta(store) || { v: 1, path: store.workTree, createdAt: Date.now() }), ...patch };
  writeJson(metaFile(store), meta);
  return meta;
}
// 这个目录真是这个文件夹的存底：meta 里记的路径对得上、仓库在
function validAt(dir, root, id) {
  const meta = readJson(path.join(dir, 'meta.json'), null);
  if (!meta || typeof meta.path !== 'string' || winKey(meta.path) !== winKey(root)) return false;
  // 分批存到一半（meta.building）的不算存好：下次 resolve 到同一个位置接着存
  return meta.building !== true && fs.existsSync(path.join(dir, 'git', 'HEAD')) && path.basename(dir) === id;
}

// ---------------------------------------------------------------- 对外：定存底
/**
 * 这个文件夹用哪个存底。
 * @returns {Promise<{kind:'folder'|'ext', id?:string, gitDir:string, workTree:string, exists?:boolean}>}
 *   folder：文件夹（或上级）里的 .git；ext：外置存底，exists=false 表示还没建（位置已选好）
 */
async function resolve(cwd, { dataDir, storeRoot, create = true } = {}) {
  const root = platform.canonical(cwd);
  const top = gitTopOf(root);
  if (top) return { kind: 'folder', gitDir: path.join(top, '.git'), workTree: top };
  const found = find(root, { dataDir, storeRoot });
  if (found) return found;
  if (!create) return null;
  const id = idOf(root);
  const loc = await pickLocation(root, { dataDir, storeRoot });
  return { kind: 'ext', id, gitDir: path.join(loc.loc, id, 'git'), workTree: root, exists: false, ...(loc.fallback && { fallback: true }) };
}
// 只查已有的外置存底（同步、不建目录）：登记表 → 指定位置 → 同盘 .loop-store → 数据目录
function find(cwd, { dataDir, storeRoot } = {}) {
  let root;
  try { root = platform.canonical(cwd); } catch { return null; }
  const id = idOf(root);
  const dirs = [];
  if (dataDir) { const r = readRegistry(dataDir).stores[id]; if (r?.dir) dirs.push(r.dir); }
  const fixed = storeRoot || (dataDir ? getRoot(dataDir) : '');
  if (fixed) dirs.push(path.join(path.resolve(fixed), id));
  if (process.platform === 'win32' && driveOf(root)) dirs.push(path.join(path.parse(root).root, DIR_NAME, id));
  if (dataDir) dirs.push(path.join(homeDir(dataDir), id));
  for (const dir of dirs) {
    if (validAt(dir, root, id)) return { kind: 'ext', id, gitDir: path.join(dir, 'git'), workTree: root, exists: true };
  }
  return null;
}
// 存进会话的样子（不带临时字段）
function brief(store) {
  if (!store || store.kind !== 'ext') return { kind: 'folder' };
  return { kind: 'ext', id: store.id, gitDir: store.gitDir, workTree: store.workTree };
}
const isExt = s => Boolean(s && s.kind === 'ext' && ID_RE.test(s.id || '') && typeof s.gitDir === 'string' && typeof s.workTree === 'string');

/**
 * 跑 Git 用的目录和环境。外置存底：{ cwd: 文件夹, env: 去掉 GIT_* 的环境 + GIT_DIR + GIT_WORK_TREE }；
 * 文件夹内 .git：{ cwd: 文件夹, env: undefined }（调用方用自己的默认环境）。
 */
function gitOpts(store, base = process.env) {
  if (!isExt(store)) return { cwd: store?.workTree, env: undefined };
  const env = {};
  for (const [k, v] of Object.entries(base || {})) if (!/^GIT_/i.test(k)) env[k] = v;
  env.GIT_DIR = store.gitDir;
  env.GIT_WORK_TREE = store.workTree;
  return { cwd: store.workTree, env };
}

// bin 可以是路径，也可以是 { cmd, args }（同 code-view）
const binOf = bin => (bin && typeof bin === 'object' && typeof bin.cmd === 'string' ? [bin.cmd, (bin.args || []).map(String)] : [bin || 'git', []]);
// 自带的 Git 调用：run(args, { okCodes }) → stdout Buffer
function runner(store, { bin = 'git', signal, timeout = 120000 } = {}) {
  const { cwd, env } = gitOpts(store);
  const [cmd, pre] = binOf(bin);
  return (args, { okCodes = [0] } = {}) => new Promise((ok, bad) => {
    execFile(cmd, [...pre, '-c', 'core.quotepath=false', ...args], { cwd, env, windowsHide: true, signal, timeout, maxBuffer: 32 << 20, encoding: 'buffer' }, (err, stdout, stderr) => {
      const code = err ? (Number.isInteger(err.code) ? err.code : -1) : 0;
      if (okCodes.includes(code)) return ok(stdout);
      bad(Object.assign(Error('Git 操作失败（' + (args.find(a => /^[a-z][a-z-]*$/.test(a)) || 'git') + '）'), { detail: String(stderr || err?.message || ''), exitCode: code }));
    });
  });
}

// ---------------------------------------------------------------- 空间（J1）
// 那块盘剩余 ≥ 估算 × 2 + 10 GB，且存完后剩余不低于 10%。不够返回原因，够返回 ''
async function checkSpace(store, estimate, { statfs = fsp.statfs } = {}) {
  const at = fs.existsSync(storeDir(store)) ? storeDir(store) : path.dirname(storeDir(store));
  let st;
  try { st = await statfs(at); } catch { return ''; } // 查不到空间（旧运行时、网络卷）不拦
  const free = Number(st.bavail) * Number(st.bsize), total = Number(st.blocks) * Number(st.bsize);
  const need = Math.max(0, Number(estimate) || 0);
  if (!Number.isFinite(free)) return '';
  const tooLow = free < need * 2 + 10 * GB || (Number.isFinite(total) && total > 0 && free - need < total * 0.1);
  if (!tooLow) return '';
  const d = driveOf(at);
  return (d ? d + ' 盘' : '存底位置') + '空间不够';
}

// ---------------------------------------------------------------- 新建
function excludeLines(big = [], extra = []) {
  const esc = rel => '/' + rel.replace(/([[\]*?!#\\ ])/g, '\\$1');
  return ['', '# 回环外置存底：依赖、缓存目录不进存底', ...HEAVY().map(n => n + '/'), '/' + DIR_NAME + '/', '*.log', 'Thumbs.db', '.DS_Store', ...extra,
    ...(big.length ? ['# 音视频和大文件不进存底', ...big.map(esc)] : []), ''].join('\n');
}
/**
 * 建外置存底：git init（仓库在存底目录）→ 配置 → 排除 → 全部 add → 提交第一次存底。
 * 建到一半失败：删掉这个存底目录，文件夹本身从头到尾没被动过。
 * @param {object} store resolve 返回的 ext 存底
 * @param {{run?:Function, bin?:string|object, signal?:AbortSignal, files?:number, bytes?:number, big?:string[], hybrid?:boolean, exclude?:string[], build?:Function}} o
 *   build(run) 可替换「全部 add」这一步（首次存底分批可续，丙路 snap-build.buildFirst）
 *   hybrid：视频文件夹（混合存底，F2）——大文件不进存底、meta.hybrid 记下；exclude：另外要排除的行（如输出文件夹）
 */
async function create(store, { run, bin, signal, files = 0, bytes = 0, big = [], hybrid, exclude = [], build } = {}) {
  if (!isExt(store)) throw Error('不是外置存底');
  const g = run || runner(store, { bin, signal });
  const dir = storeDir(store);
  // 存底目录里只有 big/（存底期间按文件记的原样，J4）不算「已经有了」
  const existed = fs.existsSync(store.gitDir) || fs.existsSync(metaFile(store));
  // 上次分批存到一半（J2）：仓库、配置都在，直接接着往里加
  const resume = Boolean(build) && existed && readMeta(store)?.building === true && fs.existsSync(path.join(store.gitDir, 'HEAD'));
  try {
    if (resume) {
      signal?.throwIfAborted();
      await build(g);
      writeMeta(store, { building: false, lastUsed: Date.now() });
      delete store.exists;
      return store;
    }
    await fsp.mkdir(dir, { recursive: true });
    await g(['init', '-q']);
    await g(['config', '--unset', 'core.worktree'], { okCodes: [0, 5] }); // 不在配置里记工作目录：只有带环境变量时才认文件夹
    const cfg = path.join(store.gitDir, 'config');
    // 回环自己的存底：不顺带跑自动整理，原样存字节，记住未跟踪文件的目录缓存
    await fsp.appendFile(cfg, '\n[core]\n\tautocrlf = false\n\tlongpaths = true\n\tuntrackedCache = true\n[gc]\n\tauto = 0\n[maintenance]\n\tauto = false\n'); // guard:ok 新建存底仓库的本地配置
    await fsp.mkdir(path.join(store.gitDir, 'info'), { recursive: true });
    await fsp.writeFile(path.join(store.gitDir, 'info', 'attributes'), '* -text -filter -ident -working-tree-encoding\n'); // guard:ok 新存底 Git 属性
    await fsp.appendFile(path.join(store.gitDir, 'info', 'exclude'), excludeLines(big, exclude)); // guard:ok 新存底排除清单
    writeMeta(store, { v: 1, path: store.workTree, createdAt: Date.now(), lastUsed: Date.now(), files, bytes, hybrid: hybrid ?? big.length > 0, fsmonitor: false, ...(build && { building: true }) });
    signal?.throwIfAborted();
    if (build) { await build(g); writeMeta(store, { building: false }); } // 分批存底自己提交（snap-build.buildFirst）
    else {
      await g(['add', '-A']);
      signal?.throwIfAborted();
      await g([...NO_GC, '-c', 'user.name=回环', '-c', 'user.email=loop@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '--no-verify', '-m', '回环：第一次在这个文件夹里干活前的存底']);
    }
  } catch (e) {
    // 分批存底已经存进去一部分（有索引）：留着，下次接着存；别的情况删掉刚建的，不留半截
    const partial = Boolean(build) && fs.existsSync(path.join(store.gitDir, 'index'));
    if (!existed && !partial) {
      // 存底期间已经按文件记了原样（big/，J4）：那些备份留着，恢复要用；只删仓库和 meta
      if (fs.existsSync(path.join(dir, 'big'))) {
        await fsp.rm(store.gitDir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
        await fsp.rm(metaFile(store), { force: true }).catch(() => {});
      } else await fsp.rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
    }
    throw Object.assign(Error('给文件夹存底失败，文件夹没被改动：' + (e.message || e)), { detail: e.detail });
  }
  delete store.exists;
  return store;
}
// 建好以后登记（数据目录里记着它在哪）
function adopt(store, dataDir) { register(dataDir, store); return store; }
// 往 meta 里补字段（如大文件硬链接建不了的标注 bigLinks / bigWhy，J3）
function note(store, patch) {
  if (!isExt(store) || !fs.existsSync(metaFile(store))) return null;
  try { return writeMeta(store, patch); } catch { return null; }
}

// 最后使用时间：一小时内只写一次
function touch(store) {
  if (!isExt(store)) return;
  const meta = readMeta(store);
  if (!meta || Date.now() - (meta.lastUsed || 0) < 3600e3) return;
  try { writeMeta(store, { lastUsed: Date.now(), missingSince: undefined }); } catch { /* 存底目录被删了：下次开聊会重建 */ }
}

// ---------------------------------------------------------------- fsmonitor（E）
const versionOk = out => {
  const m = /(\d+)\.(\d+)/.exec(String(out));
  return Boolean(m && (Number(m[1]) > 2 || (Number(m[1]) === 2 && Number(m[2]) >= 37)));
};
/**
 * 能不能给这个外置存底开 fsmonitor：文件数 > 5000、Git ≥ 2.37、`fsmonitor--daemon status` 能跑、文件夹不在网络盘上。
 * @param {{run:Function, files:number}} o run 同 create
 */
async function fsmonitorOk(store, { run, files = 0 } = {}) {
  if (!isExt(store) || files <= FSMON_MIN_FILES) return false;
  if (process.platform !== 'win32' && process.platform !== 'darwin') return false; // Git 内置 fsmonitor 只有 Windows / macOS
  if (isUnc(store.workTree)) return false;
  try { if (!versionOk(await run(['version']))) return false; } catch { return false; }
  try { await run(['fsmonitor--daemon', 'status'], { okCodes: [0, 1] }); }
  catch (e) { return /not watching|没有监视/i.test(String(e.detail || e.message)); }
  return true;
}
// 满足条件就在存底配置里打开（之后 add / status 会自己拉起守护进程）
async function enableFsmonitor(store, { run, files } = {}) {
  const g = run || runner(store);
  if (!await fsmonitorOk(store, { run: g, files })) return false;
  await g(['config', 'core.fsmonitor', 'true']);
  writeMeta(store, { fsmonitor: true });
  return true;
}
// 守护进程：用过就记一下，空闲 30 分钟、会话删除、回环退出时停
const daemons = new Map(); // gitDir 键 → { store, stop, timer }
let exitHooked = false;
function fsmonOn(store) { return Boolean(readMeta(store)?.fsmonitor); }
function used(store, { bin = 'git', idleMs = FSMON_IDLE_MS } = {}) {
  if (!isExt(store) || !fsmonOn(store)) return false;
  const key = winKey(store.gitDir);
  const old = daemons.get(key);
  if (old) clearTimeout(old.timer);
  const item = { store, bin, timer: setTimeout(() => { void stopDaemon(store, { bin }); }, idleMs) };
  item.timer.unref?.();
  daemons.set(key, item);
  if (!exitHooked) { exitHooked = true; process.once('exit', stopAllSync); }
  return true;
}
async function stopDaemon(store, { bin, run } = {}) {
  if (!isExt(store)) return false;
  const key = winKey(store.gitDir);
  const item = daemons.get(key);
  if (item) { clearTimeout(item.timer); daemons.delete(key); }
  if (!item && !fsmonOn(store)) return false;
  const g = run || runner(store, { bin: bin || item?.bin, timeout: 15000 });
  await g(['fsmonitor--daemon', 'stop'], { okCodes: [0, 1] }).catch(() => {}); // 本来就没在跑也行
  return true;
}
function stopAllSync() {
  for (const { store, bin } of daemons.values()) {
    const { cwd, env } = gitOpts(store);
    const [cmd, args] = binOf(bin);
    try { spawnSync(cmd, [...args, 'fsmonitor--daemon', 'stop'], { cwd, env, windowsHide: true, timeout: 5000 }); } catch { /* 退出时尽力而为 */ }
  }
  daemons.clear();
}
const _daemons = () => daemons;

// ---------------------------------------------------------------- 设置页：列出 / 删除 / 清理
async function dirBytes(dir, cap = 200000) {
  let n = 0, seen = 0;
  const stack = [dir];
  while (stack.length && seen < cap) {
    const d = stack.pop();
    let list = [];
    try { list = await fsp.readdir(d, { withFileTypes: true }); } catch { continue; }
    for (const e of list) {
      seen++;
      const p = path.join(d, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (e.isFile()) { try { n += (await fsp.stat(p)).size; } catch { /* 刚被删 */ } }
    }
  }
  return n;
}
/** 设置页列表：[{ id, path, location, bytes, files, createdAt, lastUsed, missing, fsmonitor }] */
async function list({ dataDir, sizes = true } = {}) {
  const r = readRegistry(dataDir);
  const out = [];
  for (const [id, it] of Object.entries(r.stores)) {
    if (!ID_RE.test(id) || !it?.dir) continue;
    const meta = readJson(path.join(it.dir, 'meta.json'), null);
    if (!meta) continue;
    out.push({
      id, path: meta.path, location: it.dir,
      bytes: sizes ? await dirBytes(path.join(it.dir, 'git')) : null,
      files: meta.files || 0, createdAt: meta.createdAt || 0, lastUsed: meta.lastUsed || 0,
      missing: !fs.existsSync(meta.path), fsmonitor: Boolean(meta.fsmonitor),
    });
  }
  return out.sort((a, b) => b.lastUsed - a.lastUsed);
}
/** 手动删一个外置存底（用到它的会话从此不能再恢复，界面先提示） */
async function remove(id, { dataDir, bin } = {}) {
  if (!ID_RE.test(String(id))) throw Object.assign(Error('存底编号无效'), { status: 400 });
  const it = readRegistry(dataDir).stores[id];
  if (!it?.dir) throw Object.assign(Error('没有这个存底'), { status: 404 });
  const meta = readJson(path.join(it.dir, 'meta.json'), null);
  if (meta && path.basename(it.dir) !== id) throw Object.assign(Error('存底目录对不上，没删'), { status: 409 });
  const store = { kind: 'ext', id, gitDir: path.join(it.dir, 'git'), workTree: meta?.path || it.path };
  if (fs.existsSync(store.workTree)) await stopDaemon(store, { bin });
  else { const k = winKey(store.gitDir); const d = daemons.get(k); if (d) { clearTimeout(d.timer); daemons.delete(k); } }
  await fsp.rm(it.dir, { recursive: true, force: true, maxRetries: 3 });
  unregister(dataDir, id);
  return true;
}
/** 清理：文件夹不在了 30 天后删、90 天没用过删；keep(id) 为真的不删（还有会话开着） */
function hasWorktrees(dir) {
  try { return fs.readdirSync(path.join(dir, 'git', 'worktrees')).length > 0; } catch { return false; }
}
async function prune({ dataDir, now = Date.now(), keep = () => false, bin } = {}) {
  const removed = [];
  for (const [id, it] of Object.entries(readRegistry(dataDir).stores)) {
    if (!ID_RE.test(id) || keep(id)) continue;
    // 还有分叉 / 单跳副本挂在这份存底上（git worktree 登记）：副本靠它，不清
    if (hasWorktrees(it.dir)) continue;
    const meta = readJson(path.join(it.dir, 'meta.json'), null);
    if (!meta) { unregister(dataDir, id); continue; }
    let gone = false;
    if (!fs.existsSync(meta.path)) {
      if (!meta.missingSince) writeJson(path.join(it.dir, 'meta.json'), { ...meta, missingSince: now });
      else gone = now - meta.missingSince > MISSING_DAYS * 864e5;
    }
    if (gone || now - (meta.lastUsed || meta.createdAt || now) > UNUSED_DAYS * 864e5) {
      await remove(id, { dataDir, bin }).then(() => removed.push(id), () => {});
    }
  }
  return removed;
}

module.exports = {
  resolve, find, brief, gitOpts, isExt, idOf, create, adopt, note, touch, checkSpace, runner,
  fsmonitorOk, enableFsmonitor, used, stopDaemon, stopAllSync, list, remove, prune, getRoot, setRoot, readMeta,
  DIR_NAME, FSMON_MIN_FILES, FSMON_IDLE_MS, _daemons,
};
