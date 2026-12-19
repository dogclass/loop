'use strict';
// ============================================================================
// Code 模式按会话的 Git 隐藏 ref 快照、差异审阅、撤销、回到这里与工作区文件预览（零依赖）
//   - 隐藏 ref 命名空间：refs/vpsc/code/<sessionId>/<tag>（不碰用户 HEAD 与 .git/index）
//   - 路径安全：最多解码一次百分号编码；先 realpath 展开长名再判越界、.git、私密文件与 Windows 8.3 短名
//   - 支持 Git 仓库子目录（diff / 撤销限定在子目录内）与非 Git 目录（列改动与文件树，撤销报不是 git 仓库）
// ============================================================================
const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { AsyncLocalStorage } = require('node:async_hooks');
const { execFile, spawn } = require('node:child_process');
const exec = require('node:util').promisify(execFile);
const platform = require('./platform/index.js');
const flowView = require('./flow-view.js');
const flowFile = require('./flow-file.js');
const actions = require('./actions.js');
const sandbox = require('./sandbox.js');
const snapStore = require('./snap-store.js');
const { redactStyle } = require('./flow-private-output.js');

const CODE_REF_PREFIX = 'refs/vpsc/code/';
const SESSION_ID_RE = /^cs[a-zA-Z0-9_-]{6,64}$/;
const TAG_RE = /^[a-zA-Z0-9_-]{1,40}$/;
const HEX40_RE = /^[0-9a-f]{40}$/i;
const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const ZERO_OID_RE = /^0+$/;
const MAX_REWIND_FILES = 5000;
const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', 'out', '.venv', '__pycache__']);
const FILE_LIMIT_MAX = 2000;
const FILE_TOTAL_CAP = 20000;
const FILE_WALK_TIMEOUT_MS = 5000;

const fault = (status, message, extra) => Object.assign(new Error(message), { status, ...extra });

function toNullProtoRecord(obj) {
  const out = Object.create(null);
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out;
  for (const [k, v] of Object.entries(obj)) {
    Object.defineProperty(out, k, { value: v, enumerable: true, writable: true, configurable: true });
  }
  return out;
}

function hasOwnRec(rec, key) {
  return Boolean(rec && typeof rec === 'object' && Object.prototype.hasOwnProperty.call(rec, key));
}

function sameRealPath(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function isInsideCanonical(realChild, realParent) {
  const c = process.platform === 'win32' ? realChild.toLowerCase() : realChild;
  const p = process.platform === 'win32' ? realParent.toLowerCase() : realParent;
  const rel = path.relative(p, c);
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

// 只有明确的 ENOENT 才算不存在；EBUSY、EPERM、EACCES 等一律抛出，绝不当作文件缺失
async function lstatStrict(p) {
  try {
    return await fsp.lstat(p);
  } catch (e) {
    if (e && e.code === 'ENOENT') return null;
    throw e;
  }
}

// 进程内按真实目录串行锁：使用带失效标记的持锁实例，释放后延迟任务不能继承旧锁
const dirLockAls = new AsyncLocalStorage();
const dirLockChains = new Map();

function dirLockKey(root) {
  let resolved;
  try { resolved = realNativeSync(root); } catch { resolved = path.resolve(String(root || '')); }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

async function withDirLock(rootOrKey, fn, { rawKey = false } = {}) {
  const key = rawKey ? String(rootOrKey) : dirLockKey(rootOrKey);
  const held = dirLockAls.getStore();
  const existing = held && held.get(key);
  if (existing && existing.active) return fn();
  const prev = dirLockChains.get(key) || Promise.resolve();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const tail = prev.then(() => gate, () => gate);
  dirLockChains.set(key, tail);
  const token = { active: true };
  try {
    await prev.catch(() => { /* 前一个操作失败不影响当前排队者获得锁 */ });
    const nextHeld = new Map();
    if (held) {
      for (const [k, tok] of held.entries()) {
        if (tok && tok.active) nextHeld.set(k, tok);
      }
    }
    nextHeld.set(key, token);
    return await dirLockAls.run(nextHeld, fn);
  } finally {
    token.active = false;
    release();
    if (dirLockChains.get(key) === tail) dirLockChains.delete(key);
  }
}

// 百分号编码只解一次（避免二次解码破坏 100%.txt / a%20b 等合法文件名）
function decodeRelPath(raw) {
  if (typeof raw !== 'string') throw fault(400, '文件路径无效');
  if (!/%/.test(raw)) return raw;
  try {
    return decodeURIComponent(raw);
  } catch {
    throw fault(400, '文件路径编码无效');
  }
}

function safeRelPath(raw, { decode = false, platformName = process.platform } = {}) {
  const s = decode ? decodeRelPath(raw) : raw;
  if (typeof s !== 'string' || !s || s.includes('\0') || /[\\:]/.test(s) || s.startsWith('/')) {
    throw fault(400, '文件路径无效');
  }
  const parts = s.split('/');
  for (const part of parts) {
    if (!part || part === '.' || part === '..' || /^\.git$/i.test(part)) {
      throw fault(400, '文件路径无效');
    }
    if (platformName === 'win32') {
      if (/[ .]$/.test(part) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part) || /~\d/.test(part)) {
        throw fault(400, '文件路径无效');
      }
    }
  }
  return s;
}

function checkPrivateRel(rel) {
  if (actions.isPrivatePath(rel)) {
    throw fault(403, '私密或密钥文件禁止访问');
  }
}

function realNativeSync(p) {
  try {
    return fs.realpathSync.native ? fs.realpathSync.native(p) : fs.realpathSync(p);
  } catch {
    return fs.realpathSync(p);
  }
}

async function realNativeAsync(p) {
  try {
    return fsp.realpath.native ? await fsp.realpath.native(p) : await fsp.realpath(p);
  } catch (e) {
    if (e && e.code === 'ENOENT') throw e;
    return fsp.realpath(p);
  }
}

function resolveRealRoot(root) {
  if (typeof root !== 'string' || !root) throw fault(400, '工作目录不存在');
  let realRoot;
  try { realRoot = realNativeSync(root); }
  catch { throw fault(404, '工作目录不存在'); }
  if (!fs.statSync(realRoot, { throwIfNoEntry: false })?.isDirectory()) {
    throw fault(400, '工作目录无效');
  }
  return realRoot;
}

function hasGitSegment(rel) {
  return String(rel || '').split('/').some((p) => /^\.git$/i.test(p));
}

// 解析最深存在祖先并展开真实长路径（覆盖符号链接目录、Windows 8.3 短名、尚未创建的目标文件）
async function resolveCanonicalTarget(realRoot, full) {
  try {
    return await realNativeAsync(full);
  } catch (e) {
    if (!e || (e.code !== 'ENOENT' && e.code !== 'ENOTDIR')) throw e;
  }
  const missing = [];
  let cur = full;
  while (cur !== realRoot) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    missing.unshift(path.basename(cur));
    cur = parent;
    try {
      const realAnc = await realNativeAsync(cur);
      return path.join(realAnc, ...missing);
    } catch (e) {
      if (!e || (e.code !== 'ENOENT' && e.code !== 'ENOTDIR')) throw e;
    }
  }
  return path.join(realRoot, ...missing);
}

// 逐级检查并展开完整真实路径：阻止符号链接跳出、目录软链指向私密目录（如 cfg -> .aws）、Windows 8.3 短名绕过
async function assertPathInside(realRoot, rel, { checkPrivate = false, decode = false, platformName = process.platform } = {}) {
  const clean = safeRelPath(rel, { decode, platformName });
  if (checkPrivate) checkPrivateRel(clean);
  const full = path.resolve(realRoot, clean);
  if (!platform.inside(full, realRoot) || full === realRoot) {
    throw fault(403, '路径超出工作目录');
  }
  const segs = clean.split('/');
  let cur = realRoot;
  for (let i = 0; i < segs.length; i++) {
    cur = path.join(cur, segs[i]);
    const st = await fsp.lstat(cur).catch((e) => {
      if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) return null;
      throw e;
    });
    if (!st) break;
    if (st.isSymbolicLink()) {
      let realTarget;
      try { realTarget = await realNativeAsync(cur); }
      catch { throw fault(403, '符号链接目标无效或超出工作目录'); }
      if (!platform.inside(realTarget, realRoot)) {
        throw fault(403, '路径超出工作目录（符号链接）');
      }
      const relTarget = path.relative(realRoot, realTarget).split(path.sep).join('/');
      if (!relTarget || relTarget.startsWith('..') || hasGitSegment(relTarget)) {
        throw fault(403, '路径禁止访问受保护目录');
      }
      if (checkPrivate && actions.isPrivatePath(relTarget)) {
        throw fault(403, '私密或密钥文件禁止访问');
      }
    }
  }
  // 展开整条真实路径（涵盖目录软链接拼接后缀如 cfg/credentials 以及 Windows 8.3 短名展开）
  const realFull = await resolveCanonicalTarget(realRoot, full);
  if (!platform.inside(realFull, realRoot) || realFull === realRoot) {
    throw fault(403, '路径超出工作目录');
  }
  const realRel = path.relative(realRoot, realFull).split(path.sep).join('/');
  if (!realRel || realRel.startsWith('..') || hasGitSegment(realRel)) {
    throw fault(403, '路径禁止访问受保护目录');
  }
  if (checkPrivate) checkPrivateRel(realRel);
  return { rel: clean, realRel, full, realFull };
}

function gitEnvOf(env) {
  const base = env || (process.platform === 'win32' ? process.env : sandbox.cleanEnv);
  return {
    ...base,
    GIT_NO_LAZY_FETCH: '1',
    GIT_ALLOW_PROTOCOL: '',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
  };
}

function withoutStore(env) {
  if (!env?.GIT_DIR && !env?.GIT_WORK_TREE) return env;
  const { GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE, ...rest } = env;
  return rest;
}
// env 里带着外置存底（snap-store.gitOpts）：还原出存底描述
function storeOfEnv(env) {
  if (!env?.GIT_DIR || !env?.GIT_WORK_TREE) return null;
  return { kind: 'ext', id: path.basename(path.dirname(env.GIT_DIR)), gitDir: env.GIT_DIR, workTree: env.GIT_WORK_TREE };
}

function resolveGitCmd(bin, args) {
  if (bin && typeof bin === 'object' && typeof bin.cmd === 'string') {
    return [bin.cmd, [...(Array.isArray(bin.args) ? bin.args.map(String) : []), ...args]];
  }
  return [bin || 'git', args];
}

function makeGit(root, { bin = 'git', env, indexFile, timeout = 25000, onGitSpawn = null, signal } = {}) {
  const baseEnv = gitEnvOf(env);
  if (indexFile) baseEnv.GIT_INDEX_FILE = indexFile;
  // 外置存底（env 带 GIT_DIR，见 snap-store.gitOpts）是回环自己的仓库：fsmonitor 按存底配置走；用户自己的仓库一律关掉
  const flags = [
    '--no-optional-locks',
    '-c', 'core.quotepath=false',
    ...(baseEnv.GIT_DIR ? [] : ['-c', 'core.fsmonitor=false']),
    '-c', 'core.autocrlf=false',
    '-c', 'core.safecrlf=false',
    '-c', 'diff.autoRefreshIndex=false',
    '-c', 'log.showSignature=false',
  ];
  return async function git(args, input, callOpts = {}) {
    signal?.throwIfAborted();
    if (typeof onGitSpawn === 'function') onGitSpawn(args);
    signal?.throwIfAborted();
    const okCodes = Array.isArray(callOpts.okCodes) ? callOpts.okCodes : [0];
    const [exe, argv] = resolveGitCmd(bin, [...flags, ...args]);
    const opts = {
      cwd: root,
      env: baseEnv,
      windowsHide: true,
      signal,
      timeout,
      maxBuffer: 32 << 20,
      encoding: 'buffer',
    };
    if (input !== undefined) {
      return new Promise((resolve, reject) => {
        const p = spawn(exe, argv, { cwd: root, env: baseEnv, windowsHide: true, signal, stdio: ['pipe', 'pipe', 'pipe'] });
        let settled = false;
        const timer = timeout > 0 ? setTimeout(() => {
          if (settled) return;
          settled = true;
          try { p.kill(); } catch { /* 已退出 */ }
          reject(fault(504, 'Git 命令执行超时'));
        }, timeout) : null;
        timer?.unref?.();
        const out = [], err = [];
        p.stdout.on('data', (d) => out.push(d));
        p.stderr.on('data', (d) => err.push(d));
        p.once('error', (e) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          reject(e);
        });
        p.once('close', (code) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          if (okCodes.includes(code)) resolve(Buffer.concat(out));
          else reject(Object.assign(Error(Buffer.concat(err).toString('utf8').trim() || 'git 退出码 ' + code), { exitCode: code }));
        });
        p.stdin.on('error', () => { /* 子进程可能提前关闭 stdin */ });
        p.stdin.end(input);
      });
    }
    try {
      const { stdout } = await exec(exe, argv, { ...opts, windowsHide: true });
      return stdout;
    } catch (e) {
      signal?.throwIfAborted();
      if (e && okCodes.includes(e.code)) return Buffer.isBuffer(e.stdout) ? e.stdout : Buffer.from(e.stdout || '');
      if (e && e.killed && timeout > 0) throw fault(504, 'Git 命令执行超时'); // 和带输入的那条路一样报 504，上层才认得出是超时、可以放宽再试
      throw e;
    }
  };
}

// .git（包括 worktree 指针）只用来区分普通文件夹和需要提示的情况，不能替 Git 确认仓库。
async function hasGitMarker(root) {
  let dir = root;
  for (;;) {
    const dot = path.join(dir, '.git');
    const st = await lstatStrict(dot);
    // 父目录可能只有一个同名空目录。仓库损坏时 HEAD 和 objects 中可能只剩一个。
    if (st && (dir === root || !st.isDirectory() || await lstatStrict(path.join(dot, 'HEAD')) || await lstatStrict(path.join(dot, 'objects')))) return true;
    const parent = path.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

// Git 的原文可能带本机路径、账户名和改全局配置的建议，只向会话说明原因。
async function gitProbeWarning(root, err) {
  const detail = String(err.stderr || err.message || '');
  const ownership = /dubious ownership|safe\.directory/i.test(detail);
  if (!ownership && !await hasGitMarker(root).catch(() => true)) return;
  let reason = 'Git 没能识别这个文件夹或上级目录里的仓库';
  if (err.code === 'ENOENT') reason = '找不到 Git 程序';
  else if (ownership) reason = 'Git 无法确认仓库所有者，拒绝访问';
  else if (/filesystem boundary|GIT_DISCOVERY_ACROSS_FILESYSTEM/i.test(detail)) reason = 'Git 没有跨文件系统查找上级仓库';
  else if (/permission denied|access is denied/i.test(detail)) reason = 'Git 没有权限读取仓库';
  return reason + '。可以继续聊天，但没有快照，无法一键撤销改动。';
}

// 识别 Git 仓库（单次 rev-parse 拿齐顶层与 common-dir，支持子目录及 worktree）
async function resolveGitRoot(root, opts = {}) {
  let realRoot;
  try { realRoot = resolveRealRoot(root); } catch (e) {
    if (opts.snapshot) throw e;
    return { isGit: false, realRoot: '', gitTop: '', gitCommonDir: '', prefix: '' };
  }
  const git = makeGit(realRoot, opts);
  // --revs-only 让还没提交过的仓库也能正常返回前三项。索引路径相对本次调用目录（含子目录 / worktree）。
  const args = ['rev-parse', '--show-toplevel', '--git-common-dir'];
  if (opts.snapshot) args.push('--git-path', 'index', '--revs-only', 'HEAD');
  let revRaw;
  try {
    revRaw = (await git(args)).toString('utf8').trim();
  } catch (err) {
    opts.signal?.throwIfAborted();
    const ctx = { isGit: false, realRoot, gitTop: '', gitCommonDir: '', prefix: '' };
    if (opts.snapshot) {
      // 同一次 rev-parse 先问顶层再取索引。已经返回顶层、命令超时或 I/O 出错仍按快照失败处理。
      if (err.stdout?.length || (!Number.isInteger(err.code) && err.code !== 'ENOENT')) throw err;
      ctx.gitWarning = await gitProbeWarning(realRoot, err);
      opts.signal?.throwIfAborted();
    }
    return ctx;
  }
  opts.signal?.throwIfAborted();
  if (opts.snapshot && revRaw === '') throw fault(500, 'Git 仓库信息不完整');
  if (!revRaw) return { isGit: false, realRoot, gitTop: '', gitCommonDir: '', prefix: '' };
  const revLines = revRaw.split(/\r?\n/);
  const topRaw = (revLines[0] || '').trim();
  const commonRaw = (revLines[1] || '').trim();
  if (!topRaw) return { isGit: false, realRoot, gitTop: '', gitCommonDir: '', prefix: '' };
  let gitTop;
  try { gitTop = realNativeSync(path.resolve(topRaw)); }
  catch (e) {
    if (opts.snapshot) throw e;
    return { isGit: false, realRoot, gitTop: '', gitCommonDir: '', prefix: '' };
  }
  if (!isInsideCanonical(realRoot, gitTop)) {
    if (opts.snapshot) throw fault(500, '工作目录不在 Git 仓库中');
    return { isGit: false, realRoot, gitTop: '', gitCommonDir: '', prefix: '' };
  }
  const rel = path.relative(gitTop, realRoot).split(path.sep).join('/');
  const prefix = !rel || rel === '.' ? '' : rel;
  if (prefix.startsWith('..') || hasGitSegment(prefix)) {
    return { isGit: false, realRoot, gitTop: '', gitCommonDir: '', prefix: '' };
  }
  let gitCommonDir = '';
  if (commonRaw) {
    const absCommon = path.isAbsolute(commonRaw) ? commonRaw : path.resolve(realRoot, commonRaw);
    try { gitCommonDir = realNativeSync(absCommon); } catch { gitCommonDir = path.resolve(absCommon); }
  }
  const ctx = { isGit: true, realRoot, gitTop, gitCommonDir, prefix };
  if (storeOfEnv(opts.env)) ctx.ext = true; // 外置存底：索引是存底自己的，快照直接 add -A（E）
  if (opts.snapshot) {
    if (!revLines[2] || (revLines[3] && !SHA_RE.test(revLines[3]))) throw fault(500, 'Git 仓库信息不完整');
    ctx.realIndex = path.resolve(realRoot, revLines[2]);
    ctx.head = revLines[3] || '';
  }
  return ctx;
}

async function isGitRepo(root, opts = {}) {
  const ctx = await resolveGitRoot(root, opts);
  return ctx.isGit;
}

function toRepoRel(rel, prefix) {
  return prefix ? prefix + '/' + rel : rel;
}

function fromRepoRel(repoRel, prefix) {
  if (!prefix) return repoRel;
  if (repoRel.startsWith(prefix + '/')) return repoRel.slice(prefix.length + 1);
  return null;
}

async function emptyTreeHash(git) {
  const format = (await git(['rev-parse', '--show-object-format'])).toString('utf8').trim();
  return crypto.createHash(format === 'sha256' ? 'sha256' : 'sha1').update('tree 0\0').digest('hex');
}

// 仅缓存最近几次工作区里的对象号。每轮仍重新列路径、核对真实路径和文件属性。
// 同一个会话只留一份，切目录、切工作树或换会话都不能借用另一份索引。
const snapshotCache = new Map();
function cacheSnapshot(key, value) {
  snapshotCache.delete(key);
  if (value.files.size > FILE_TOTAL_CAP) return;
  snapshotCache.set(key, value);
  if (snapshotCache.size > 16) snapshotCache.delete(snapshotCache.keys().next().value);
}

function sameSnapshotFile(old, file) {
  // 粗粒度文件系统上，同一时间刻内重写相同长度的内容，mtime 可能不动。
  // 所以要看「记下这份缓存那一刻」离 mtime 是否已过 2 秒：记下时文件刚改过，之后再等长改写可能不动 mtime，这份缓存就不能复用。
  return old && Number.isFinite(old.seenAt) && old.seenAt - old.mtimeMs >= 2000 && old.mtimeMs === file.mtimeMs
    && old.size === file.size && old.ino === file.ino && old.statMode === file.statMode
    && old.mode === file.mode && old.ctimeMs === file.ctimeMs;
}

function snapshotStat(st, seenAt) {
  return { size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, ino: st.ino, statMode: st.mode, seenAt };
}

// -t 的 ? 是新文件，C / R 是工作区改动 / 删除，其余索引行也保留模式。
// --exclude 只排除未跟踪文件。依赖目录内已有跟踪项时，照旧补齐这个目录中的新文件。
async function snapshotPaths(git, prefix) {
  const scope = prefix ? ':(top,literal)' + prefix : '.';
  const deps = sandbox.DEP_DIRS.map(d => toRepoRel(d, prefix));
  const excludes = deps.map(d => '--exclude=/' + d.replace(/[*?\\[]/g, '\\$&'));
  const raw = await git(['ls-files', '-t', '--stage', '--cached', '--modified', '--deleted',
    '--others', '--exclude-standard', ...excludes, '-z', '--', scope]);
  const trackedMode = new Map(), candidates = new Set();
  let oidLength;
  for (const row of raw.toString('utf8').split('\0')) {
    if (!row) continue;
    if (row.startsWith('? ')) { candidates.add(row.slice(2)); continue; }
    const tab = row.indexOf('\t');
    const [mode, oid] = row.slice(2, tab).split(' ');
    if (tab < 0 || !SHA_RE.test(oid)) throw fault(500, 'Git 快照索引信息不完整');
    const name = row.slice(tab + 1);
    oidLength = oid.length;
    trackedMode.set(name, mode);
    if (row[0] === 'R' || row[0] === 'C') candidates.add(name);
  }
  const tracked = [...trackedMode.keys()];
  const included = deps.filter(d => tracked.some(f => f === d || f.startsWith(d + '/')));
  if (included.length) {
    const others = await git(['ls-files', '--others', '--exclude-standard', '-z', '--',
      ...included.map(d => ':(top,literal)' + d)]);
    for (const name of others.toString('utf8').split('\0')) if (name) candidates.add(name);
  }
  return { scope, trackedMode, candidates, oidLength };
}

// 索引与工作区字节都没有变化时，沿用上次对换行和过滤器的判断。只记普通文件的属性，
// 不假定 Git 认为「干净」就等于磁盘字节与索引相同（例如 eol=crlf）。
async function checkRawFiles(git, gitTop, paths, previous, startedAt, signal) {
  const { scope, trackedMode, candidates } = paths;
  const clean = [...trackedMode.keys()].filter(f => trackedMode.get(f).startsWith('100') && !candidates.has(f));
  const stats = new Map();
  let check = clean;
  if (clean.length <= FILE_TOTAL_CAP) {
    await runPool(clean, 8, async name => {
      signal?.throwIfAborted();
      const st = await lstatStrict(path.resolve(gitTop, name));
      if (!st?.isFile()) return;
      const item = snapshotStat(st, startedAt);
      stats.set(name, item);
      const old = previous?.get(name);
      if (sameSnapshotFile(old, item)) {
        item.raw = old.raw;
        if (item.raw) candidates.add(name);
      }
    });
    check = clean.filter(name => stats.get(name)?.raw === undefined);
  }
  if (!check.length) return stats;
  const eol = await git(['ls-files', '--eol', '-z', '--', scope]);
  for (const row of eol.toString('utf8').split('\0')) {
    const tab = row.indexOf('\t');
    if (tab < 0) continue;
    const m = /i\/(\S+)\s+w\/(\S+)/.exec(row.slice(0, tab));
    if (m && m[2] !== 'none' && m[1] !== m[2]) candidates.add(row.slice(tab + 1));
  }
  const attrs = check.filter(name => !candidates.has(name));
  if (attrs.length) {
    const keys = ['filter', 'ident', 'working-tree-encoding'];
    const attrTokens = (await git(['check-attr', '--stdin', '-z', ...keys],
      Buffer.from(attrs.join('\0') + '\0'))).toString('utf8').split('\0');
    if (attrTokens.length !== attrs.length * keys.length * 3 + 1) throw fault(500, 'Git 文件属性信息不完整');
    for (let i = 0; i + 2 < attrTokens.length; i += 3) {
      const val = attrTokens[i + 2];
      if (val && val !== 'unspecified' && val !== 'unset') candidates.add(attrTokens[i]);
    }
  }
  for (const [name, item] of stats) item.raw = candidates.has(name);
  return stats;
}

// 引用可能已经被清理，不能把内存里的 oid 当作对象还在的证明。所有候选（含树）只查一遍。
async function checkSnapshotObjects(git, oids) {
  const found = new Set();
  if (!oids.size) return found;
  const lines = (await git(['cat-file', '--batch-check'], Buffer.from([...oids.keys()].join('\n') + '\n'))).toString('utf8').trim().split(/\r?\n/);
  if (lines.length !== oids.size) throw fault(500, 'Git 快照对象核对失败');
  let i = 0;
  for (const [oid, type] of oids) {
    const line = lines[i++];
    if (line === oid + ' missing') continue;
    if (!line?.startsWith(oid + ' ' + type + ' ')) throw fault(500, 'Git 快照对象核对失败');
    found.add(oid);
  }
  return found;
}

async function hashSnapshotFiles(git, entries) {
  const batchable = [], special = [];
  for (const entry of entries) {
    if (entry.oid) continue;
    if (entry.mode === '120000' || /["\r\n\\]/.test(entry.repoRel)) special.push(entry);
    else batchable.push(entry);
  }
  // 用 --no-filters 绕过 autocrlf / .gitattributes / LFS，写入工作区原始字节。
  const BATCH = 500;
  for (let i = 0; i < batchable.length; i += BATCH) {
    const slice = batchable.slice(i, i + BATCH);
    const out = (await git(
      ['hash-object', '--no-filters', '-w', '--stdin-paths'],
      Buffer.from(slice.map((e) => e.repoRel).join('\n') + '\n', 'utf8'),
    )).toString('utf8').trim().split(/\r?\n/);
    for (let j = 0; j < slice.length; j++) slice[j].oid = out[j];
  }
  for (const entry of special) {
    const out = entry.mode === '120000'
      ? await git(['hash-object', '-w', '--stdin'], Buffer.from(entry.linkTarget, 'utf8'))
      : await git(['hash-object', '--no-filters', '-w', '--', entry.repoRel]);
    entry.oid = out.toString('utf8').trim();
  }
  if (entries.some((e) => !SHA_RE.test(e.oid || ''))) throw fault(500, 'Git 写入快照文件失败');
}

async function snapshotTree(root, opts = {}) {
  const startedAt = Date.now();
  const ctx = await resolveGitRoot(root, { ...opts, snapshot: true });
  if (!ctx.isGit) throw fault(400, '不是 git 仓库，git init 后才能快照');
  return writeSnapshotTree(ctx, opts, startedAt);
}

// 在独立临时索引里把当前工作目录写成 Git tree，保留真实索引的 stat 缓存，绝不改用户索引。
async function writeSnapshotTree(ctx, opts, startedAt) {
  if (ctx.ext) return writeStoreTree(ctx, opts);
  const { realRoot, gitTop, prefix, head, realIndex } = ctx;
  const cacheKey = JSON.stringify([gitTop, prefix, opts.sessionId || '']);
  const cached = snapshotCache.get(cacheKey);
  const tmpIndex = path.join(os.tmpdir(), `vpsc-code-idx-${process.pid}-${crypto.randomUUID()}`);
  const git = makeGit(gitTop, { ...opts, indexFile: tmpIndex });
  try {
    const idxStat = await fsp.stat(realIndex).catch((err) => { if (err.code !== 'ENOENT') throw err; });
    if (idxStat && !idxStat.isFile()) throw fault(500, 'Git 索引不是普通文件');
    let indexKey = head;
    if (idxStat?.isFile()) {
      await fsp.copyFile(realIndex, tmpIndex);
      await fsp.utimes(tmpIndex, idxStat.atime, idxStat.mtime).catch(() => { /* 保留原索引时间戳以维持 Git racily-clean 校验 */ });
      // 比整个索引，包含当前会话子目录之外的暂存改动；只看 HEAD 或索引 mtime 都不够。
      indexKey = crypto.createHash('sha256').update(await fsp.readFile(tmpIndex)).digest('hex');
    } else {
      await git(['read-tree', head || '--empty']);
    }
    const paths = await snapshotPaths(git, prefix);
    const { trackedMode, candidates: candidateSet, oidLength } = paths;
    const clean = await checkRawFiles(git, gitTop, paths, cached?.indexKey === indexKey ? cached.clean : null, startedAt, opts.signal);

    const deleted = [], entries = [];
    const candidates = await runPool([...candidateSet], 8, async (repoName) => {
      opts.signal?.throwIfAborted();
      if (!repoName || repoName.endsWith('/')) return;
      const localName = fromRepoRel(repoName, prefix);
      if (!localName) return;
      let valid;
      try { valid = safeRelPath(localName); } catch { return; }
      const full = path.resolve(realRoot, valid);
      const st = await lstatStrict(full); // 只有 ENOENT 才算不存在；EBUSY 等读盘错误整次快照失败
      // 每次都核对真实路径。悬空链接只核对所在目录，仍然跳过无效目标。
      const isLink = st?.isSymbolicLink();
      if (!platform.inside(isLink ? path.dirname(full) : full, realRoot)) return;
      const repoRel = toRepoRel(valid, prefix);
      if (!st) return trackedMode.has(repoRel) ? { deleted: repoRel } : null;
      if (!st.isFile() && !isLink) return;
      const mode = isLink ? '120000' : process.platform === 'win32'
        ? (trackedMode.get(repoRel) === '100755' ? '100755' : '100644')
        : ((st.mode & 0o111) ? '100755' : '100644');
      const entry = { ...snapshotStat(st, startedAt), repoRel, mode };
      if (isLink) {
        const real = await realNativeAsync(full).catch(() => null);
        if (!real || !platform.inside(real, realRoot)) return;
        entry.linkTarget = await fsp.readlink(full);
      }
      return entry;
    });
    const wanted = new Map(), recheck = [];
    let needsGitHash = false;
    for (const entry of candidates) {
      if (!entry) continue;
      if (entry.deleted) { deleted.push(entry.deleted); continue; }
      const old = cached?.files.get(entry.repoRel);
      if (sameSnapshotFile(old, entry) && old.linkTarget === entry.linkTarget) {
        entry.oid = old.oid;
        wanted.set(old.oid, 'blob');
      } else if (!needsGitHash && recheck.length < 32 && old?.mode === entry.mode && entry.mode !== '120000'
          && trackedMode.has(entry.repoRel) && old.size === entry.size && old.mtimeMs === entry.mtimeMs && entry.size <= 256 * 1024) {
        recheck.push({ entry, oid: old.oid });
      } else needsGitHash = true;
      entries.push(entry);
    }
    // 刚检出的 CRLF 文件可能每轮都与索引不同。保护期内要重算原始字节，再批量确认对象还在。
    // 只剩少量小文件时才值得省一次 hash-object，文件多或本来就得写入时交给 Git 批处理。
    if (!needsGitHash && recheck.length) {
      await runPool(recheck, 8, async ({ entry, oid }) => {
        const bytes = await fsp.readFile(path.resolve(gitTop, entry.repoRel), { signal: opts.signal });
        if (hashBlobBuffer(bytes, hashAlgoFromSha(oid)) === oid) {
          entry.oid = oid;
          wanted.set(oid, 'blob');
        }
      });
    }

    // 只有临时索引的输入完全相同，才连 update-index / write-tree 也一起省掉。
    const sameTree = cached && cached.indexKey === indexKey && cached.files.size === entries.length
      && entries.every((e) => e.oid) && deleted.length === cached.deleted.length && deleted.every((d, i) => d === cached.deleted[i]);
    if (sameTree) wanted.set(cached.tree, 'tree');
    const found = await checkSnapshotObjects(git, wanted);
    if (sameTree && found.size === wanted.size) {
      cached.clean = clean;
      // 已经按字节重算过的文件也记下这次检查时间，否则刚检出的文件会一直重复读盘。
      for (const { entry } of recheck) cached.files.set(entry.repoRel, entry);
      return { tree: cached.tree, head, gitTop, prefix };
    }
    for (const entry of entries) if (!found.has(entry.oid)) delete entry.oid;
    await hashSnapshotFiles(git, entries);

    // --index-info 的零模式表示删除，删除排在增加之前，文件与目录互换也只需一个进程。
    const lines = deleted.map((name) => `0 ${'0'.repeat(oidLength)}\t${name}`);
    for (const entry of entries) lines.push(`${entry.mode} ${entry.oid}\t${entry.repoRel}`);
    if (lines.length) await git(['update-index', '-z', '--index-info'], Buffer.from(lines.join('\0') + '\0'));
    const tree = (await git(['write-tree'])).toString('utf8').trim();
    if (!SHA_RE.test(tree)) throw fault(500, 'Git 写入快照树失败');
    cacheSnapshot(cacheKey, { tree, indexKey, deleted, clean, files: new Map(entries.map((e) => [e.repoRel, e])) });
    return { tree, head, gitTop, prefix };
  } finally {
    await fsp.rm(tmpIndex, { force: true }).catch(() => { /* 临时索引已清理 */ });
  }
}

// 外置存底的快照（E）：索引是存底自己的，不复制临时索引、不从头列文件。add -A 只给变了的文件算哈希
// （存底配置开了 untrackedCache，文件多的再开 fsmonitor），然后 write-tree。原样存字节靠存底的 info/attributes。
async function writeStoreTree(ctx, opts) {
  const { gitTop, prefix, head } = ctx;
  const git = makeGit(gitTop, opts);
  await git(['add', '-A']);
  opts.signal?.throwIfAborted();
  const tree = (await git(['write-tree'])).toString('utf8').trim();
  if (!SHA_RE.test(tree)) throw fault(500, 'Git 写入快照树失败');
  const store = storeOfEnv(opts.env);
  try { snapStore.touch(store); snapStore.used(store, { bin: opts.bin }); } catch { /* 只是记使用时间 */ }
  return { tree, head, gitTop, prefix };
}

// 电脑一时很忙（内存紧、杀毒在扫）时 git 会偶尔过 25 秒上限：超时就放宽到 90 秒再拍一次，不让用户的消息白白发不出去（12-16）
const SNAP_RETRY_TIMEOUT = 90000;
async function takeSnapshot(root, sessionId, tag, opts = {}) {
  try { return await takeSnapshotOnce(root, sessionId, tag, opts); }
  catch (e) {
    if (e?.status !== 504 || opts.timeout >= SNAP_RETRY_TIMEOUT) throw e;
    return takeSnapshotOnce(root, sessionId, tag, { ...opts, timeout: SNAP_RETRY_TIMEOUT });
  }
}
async function takeSnapshotOnce(root, sessionId, tag, opts) {
  const startedAt = Date.now();
  const { parentCommit, message, verifyPaths, withBase, step } = opts;
  if (!SESSION_ID_RE.test(sessionId) || !TAG_RE.test(tag)) throw fault(400, '快照标识无效');
  const ctx = await resolveGitRoot(root, { ...opts, snapshot: true });
  if (!ctx.isGit) {
    return { isGit: false, ref: null, commit: null, tree: null, ...(ctx.gitWarning && { gitWarning: ctx.gitWarning }) };
  }
  step?.(withBase ? '拍基线和轮前快照' : '拍轮前快照');
  if (Array.isArray(verifyPaths)) {
    // 存底前核对计划内文件：父目录必须是项目内的真实目录，文件读得到（读不了直接失败，不当作不存在）
    const dirCache = new Map();
    for (const rawRel of verifyPaths) {
      if (typeof rawRel !== 'string' || !rawRel) continue;
      let valid;
      try { valid = safeRelPath(rawRel); } catch { continue; }
      const pCheck = await verifyStrictPath(ctx.realRoot, valid, { requireParentDirsOnly: true, dirCache });
      if (!pCheck.ok) throw fault(409, pCheck.why || '父目录状态异常，无法拍存底');
      if (pCheck.parentsExist) await lstatStrict(path.resolve(ctx.realRoot, valid));
    }
  }
  const { tree, head } = await writeSnapshotTree(ctx, { ...opts, sessionId }, startedAt);
  const git = makeGit(ctx.gitTop, opts);
  const commitTree = async (parent, msg) => {
    const args = ['-c', 'user.name=vpsc-code', '-c', 'user.email=code@vpsc.local', 'commit-tree', tree];
    if (parent) args.push('-p', parent);
    const oid = (await git([...args, '-m', msg])).toString('utf8').trim();
    if (!SHA_RE.test(oid)) throw fault(500, 'Git 创建快照提交失败');
    return oid;
  };
  // 第一条消息直接开会话时，两份快照同一棵树。保留原来的提交链，两个引用一起更新。
  const baseCommit = withBase ? await commitTree(head, 'session base') : '';
  const commit = await commitTree(SHA_RE.test(parentCommit || '') ? parentCommit : baseCommit || head, String(message || tag));
  const ref = CODE_REF_PREFIX + sessionId + '/' + tag;
  if (withBase) {
    const baseRef = CODE_REF_PREFIX + sessionId + '/base';
    await git(['update-ref', '--no-deref', '--stdin'], Buffer.from(`update ${baseRef} ${baseCommit}\nupdate ${ref} ${commit}\n`));
  } else await git(['update-ref', '--no-deref', ref, commit]);
  return { isGit: true, ref, commit, tree, ...(baseCommit && { baseCommit }) };
}

async function promoteUndoRef(root, sessionId, tempTag, commitSha, opts = {}) {
  if (!SESSION_ID_RE.test(sessionId) || !TAG_RE.test(tempTag) || !SHA_RE.test(commitSha || '')) {
    throw fault(400, '存底引用参数无效');
  }
  const ctx = await resolveGitRoot(root, opts);
  if (!ctx.isGit) return false;
  const git = makeGit(ctx.gitTop, opts);
  const mainRef = CODE_REF_PREFIX + sessionId + '/undo';
  const tempRef = CODE_REF_PREFIX + sessionId + '/' + tempTag;
  await git(['update-ref', '--no-deref', mainRef, commitSha]);
  await git(['update-ref', '--no-deref', '-d', tempRef, commitSha]).catch(() => { /* 临时引用可能已清理 */ });
  return true;
}

async function discardTempRef(root, sessionId, tag, commitSha = '', opts = {}) {
  if (!SESSION_ID_RE.test(sessionId) || !TAG_RE.test(tag)) return false;
  const ctx = await resolveGitRoot(root, opts);
  if (!ctx.isGit) return false;
  const git = makeGit(ctx.gitTop, opts);
  const ref = CODE_REF_PREFIX + sessionId + '/' + tag;
  const args = ['update-ref', '--no-deref', '-d', ref];
  if (commitSha && SHA_RE.test(commitSha)) args.push(commitSha);
  await git(args).catch(() => { /* 引用可能已清理 */ });
  return true;
}

async function cleanupSessionRefs(root, sessionId, opts = {}) {
  if (!SESSION_ID_RE.test(sessionId)) return 0;
  const ctx = await resolveGitRoot(root, opts);
  if (!ctx.isGit) return 0;
  const git = makeGit(ctx.gitTop, opts);
  const prefix = CODE_REF_PREFIX + sessionId + '/';
  const out = (await git(['for-each-ref', '--format=%(refname) %(objectname)', prefix])).toString('utf8').trim();
  if (!out) return 0;
  let removed = 0;
  for (const row of out.split('\n')) {
    const [ref, oid] = row.trim().split(' ');
    if (ref && ref.startsWith(prefix) && oid && SHA_RE.test(oid)) {
      await git(['update-ref', '--no-deref', '-d', ref, oid]).catch(() => { /* 引用已被清理 */ });
      removed++;
    }
  }
  return removed;
}

async function cleanupTurnRefs(root, sessionId, turnNumbers = [], opts = {}) {
  if (!SESSION_ID_RE.test(sessionId) || !Array.isArray(turnNumbers) || !turnNumbers.length) return 0;
  const ctx = await resolveGitRoot(root, opts);
  if (!ctx.isGit) return 0;
  const git = makeGit(ctx.gitTop, opts);
  let removed = 0;
  for (const n of turnNumbers) {
    if (!Number.isInteger(n) || n < 1) continue;
    for (const suffix of ['start', 'end']) {
      const ref = `${CODE_REF_PREFIX}${sessionId}/t${n}-${suffix}`;
      const oid = await git(['rev-parse', '--verify', ref]).then((b) => b.toString('utf8').trim(), () => '');
      if (oid && SHA_RE.test(oid)) {
        await git(['update-ref', '--no-deref', '-d', ref, oid]).catch(() => { /* 引用已被清理 */ });
        removed++;
      }
    }
  }
  return removed;
}

function parseRawAndNumstat(headerBuf, prefix = '') {
  const rows = headerBuf.toString('utf8').split('\0');
  const map = new Map();
  let i = 0;
  while (rows[i]?.startsWith(':')) {
    const [, , before, after, status] = rows[i++].split(' ');
    const st = status[0];
    const rawFrom = 'RC'.includes(st) ? rows[i++] : '';
    const rawName = rows[i++];
    map.set(rawName, { file: { st, path: rawName, ...(rawFrom && { from: rawFrom }) }, before, after });
  }
  const result = [];
  while (rows[i]) {
    const m = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(rows[i++]);
    if (!m) continue;
    const [, a, d, name0] = m;
    let name = name0;
    if (!name) {
      i++;
      name = rows[i++];
    }
    const rec = map.get(name);
    if (!rec) continue;
    const relPath = fromRepoRel(rec.file.path, prefix);
    if (!relPath) continue;
    const relFrom = rec.file.from ? fromRepoRel(rec.file.from, prefix) : '';
    result.push({
      st: rec.file.st,
      path: relPath,
      ...(relFrom && { from: relFrom }),
      add: a === '-' ? 0 : Number(a) || 0,
      del: d === '-' ? 0 : Number(d) || 0,
      bin: a === '-',
    });
  }
  return result;
}

// 文件清单来自 Git -z，不按空格拆路径。只回传与公开文本文件唯一对应的 Git 块。
// 节点升级前可能只过滤了清单、没有过滤正文，因此控制面收回结果时也要做同样的核对。
function visibleCodeView(view, { prefix = '', redact = String, sensitive = () => false } = {}) {
  const visible = p => !actions.isPrivatePath(p) && (!prefix || !actions.isPrivatePath(toRepoRel(p, prefix)));
  const { fileList: shown, headers } = flowFile.selectPatch(view.fileList || [], visible);
  const fileList = shown.map(f => ({ ...f, path: redact(f.path), ...(f.from && { from: redact(f.from) }) }));
  const blocks = [];
  // 只有 LF 后的 diff --git 是新块。正文里的 +diff、CR、Unicode 换行符都不是边界。
  for (const block of String(view.patch || '').split(/(?<=\n)(?=diff --git )/)) {
    const end = block.indexOf('\n');
    if (end < 0 || !headers.get(block.slice(0, end)) || /\nGIT binary patch(?:\n|$)/.test(block)) continue;
    blocks.push(block);
  }
  const text = blocks.join('');
  if (/-----BEGIN [^-]*PRIVATE KEY-----/.test(text) || sensitive(text)) throw fault(403, '项目差异含私密字段');
  const { patch, previewCut } = flowView.preview(text);
  return {
    ...view, fileList, patch: redact(patch), previewCut: Boolean(view.previewCut || previewCut),
    ...(Array.isArray(view.untracked) && { untracked: view.untracked.filter(visible).map(p => redact(p)) }),
  };
}

// 一次取清单和正文，避免读工作区的两次 Git 之间发生改名。子目录的文件头与清单同样用相对路径。
async function readCodeDiff(git, prefix, refs, redact, sensitive) {
  const bytes = await git([
    '--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--submodule=short', '-M',
    '--raw', '--no-abbrev', '--numstat', '-z', '-p', '--binary', '--src-prefix=a/', '--dst-prefix=b/',
    ...(prefix ? ['--relative=' + prefix + '/'] : []), ...refs, '--', ...(prefix ? [prefix] : []),
  ]);
  const end = bytes.indexOf('\0\0');
  if (end < 0 && bytes.length) throw fault(409, '无法核对项目差异');
  const patch = end < 0 ? bytes : bytes.subarray(end + 2);
  const fileList = end < 0 ? [] : parseRawAndNumstat(bytes.subarray(0, end));
  const sha256 = crypto.createHash('sha256').update(patch).digest('hex');
  return visibleCodeView({ patch, fileList, sha256 }, { prefix, redact, sensitive });
}

async function diffBetween(root, fromObj, toObj, { bin = 'git', env, redact = redactStyle, sensitive = () => false } = {}) {
  const ctx = await resolveGitRoot(root, { bin, env });
  if (!ctx.isGit) throw fault(400, '不是 git 仓库');
  return readCodeDiff(makeGit(ctx.gitTop, { bin, env }), ctx.prefix, [fromObj, toObj], redact, sensitive);
}

function sessionTrackedFiles(session, turnN = null) {
  const map = new Map();
  const turns = Array.isArray(session?.turns) ? session.turns : [];
  for (const t of turns) {
    if (turnN !== null && t.n !== turnN) continue;
    for (const f of t.changedFiles || []) {
      if (!f || !f.path) continue;
      map.set(f.path, {
        st: f.st || 'M',
        path: f.path,
        ...(f.from && { from: f.from }),
        add: Number(f.add) || 0,
        del: Number(f.del) || 0,
        bin: Boolean(f.bin),
      });
    }
  }
  if (turnN === null && Array.isArray(session?.trackedPaths)) {
    for (const p of session.trackedPaths) {
      if (typeof p === 'string' && p && !map.has(p)) {
        map.set(p, { st: 'M', path: p, add: 0, del: 0, bin: false });
      }
    }
  }
  return [...map.values()];
}

async function readSubdirWorkView(ctx, { bin = 'git', env, redact = redactStyle, sensitive = () => false } = {}) {
  const { gitTop, prefix } = ctx;
  const git = makeGit(gitTop, { bin, env });
  const head = await git(['rev-parse', '--verify', 'HEAD']).then((b) => b.toString('utf8').trim(), () => '');
  const base = head || await emptyTreeHash(git);
  const scopeArgs = prefix ? ['--', prefix] : ['--'];
  const view = await readCodeDiff(git, prefix, [base], redact, sensitive);
  const untrackedRaw = (await git(['ls-files', '--others', '--exclude-standard', '-z', ...scopeArgs]))
    .toString('utf8').split('\0').filter(Boolean);
  const untracked = untrackedRaw
    .filter(p => !actions.isPrivatePath(p))
    .map(p => fromRepoRel(p, prefix)).filter(Boolean).map(p => redact(p));
  return { scope: 'work', isGit: true, canRevert: true, ...view, untracked, commits: [] };
}

async function readSessionView(root, session, { scope = 'session', turn, bin = 'git', env, redact = redactStyle, sensitive = () => false } = {}) {
  if (!['session', 'turn', 'work'].includes(scope)) throw fault(400, '查看范围无效，支持 session / turn / work');
  const realRoot = resolveRealRoot(root);
  const startedAt = Date.now();
  const ctx = await resolveGitRoot(realRoot, { bin, env, snapshot: scope !== 'work' });
  const current = () => writeSnapshotTree(ctx, { bin, env, sessionId: session?.id }, startedAt);
  const turnNum = scope === 'turn' ? Number(turn) : null;
  if (scope === 'turn' && (!Number.isInteger(turnNum) || turnNum < 1)) {
    throw fault(400, '请提供有效的轮次编号');
  }
  const turnObj = scope === 'turn' ? (session?.turns || []).find((t) => t.n === turnNum) : null;
  if (scope === 'turn' && !turnObj) {
    throw fault(404, '没有这一轮记录');
  }
  if (!ctx.isGit) {
    return {
      scope,
      ...(scope === 'turn' && { turn: turnNum }),
      isGit: false,
      canRevert: false,
      hint: '不是 git 仓库，git init 后才能撤销',
      patch: '',
      previewCut: false,
      fileList: visibleCodeView({ fileList: sessionTrackedFiles(session, turnNum) }, { redact }).fileList,
      sha256: '',
      commits: [],
    };
  }
  if (scope === 'work') {
    if (!ctx.prefix && typeof bin === 'string') {
      const view = await flowView.readView(realRoot, 'work', null, { bin, env, redact, sensitive,
        visible: p => !actions.isPrivatePath(p) });
      return { ...view, isGit: true, canRevert: true };
    }
    return readSubdirWorkView(ctx, { bin, env, redact, sensitive });
  }
  const git = makeGit(ctx.gitTop, { bin, env });
  if (scope === 'session') {
    const { tree: liveTree } = await current();
    const base = session?.baseCommit && SHA_RE.test(session.baseCommit)
      ? session.baseCommit
      : ctx.head || await emptyTreeHash(git);
    const diff = await diffBetween(realRoot, base, liveTree, { bin, env, redact, sensitive });
    return { scope: 'session', isGit: true, canRevert: true, ...diff, commits: [] };
  }
  if (!turnObj.startCommit || !SHA_RE.test(turnObj.startCommit)) {
    throw fault(409, '这一轮没有基线快照');
  }
  const target = turnObj.endCommit && SHA_RE.test(turnObj.endCommit)
    ? turnObj.endCommit
    : (await current()).tree;
  const diff = await diffBetween(realRoot, turnObj.startCommit, target, { bin, env, redact, sensitive });
  return { scope: 'turn', turn: turnNum, isGit: true, canRevert: true, ...diff, commits: [] };
}

// 预检还原单文件是否安全（不触盘）：防止父路径为越界软链/普通文件，或快照内软链跳出工作目录
async function precheckRestoreSingleFile(ctx, git, commitSha, relPath, { checkPrivate = false } = {}) {
  const { realRoot, prefix } = ctx;
  const { rel, full } = await assertPathInside(realRoot, relPath, { checkPrivate });
  const repoRel = toRepoRel(rel, prefix);
  const existsInCommit = await git(['cat-file', '-e', commitSha + ':' + repoRel]).then(() => true, () => false);
  if (!existsInCommit) {
    return { rel, repoRel, full, existsInCommit: false };
  }
  const lsOut = (await git(['--literal-pathspecs', 'ls-tree', '-z', commitSha, '--', repoRel])).toString('utf8').replace(/\0$/, '');
  const mode = lsOut ? lsOut.split(' ')[0] : '100644';
  // 检查现有父目录链：不允许越界软链或被普通文件占用
  const dirParts = rel.split('/').slice(0, -1);
  let cur = realRoot;
  for (const part of dirParts) {
    cur = path.join(cur, part);
    const st = await fsp.lstat(cur).catch(() => null);
    if (!st) break;
    if (st.isSymbolicLink()) {
      const real = await realNativeAsync(cur).catch(() => null);
      if (!real || !platform.inside(real, realRoot)) throw fault(403, '路径超出工作目录（符号链接）');
    } else if (!st.isDirectory()) {
      throw fault(409, '父路径被普通文件占用：' + part);
    }
  }
  if (mode === '120000') {
    const linkTarget = (await git(['cat-file', 'blob', commitSha + ':' + repoRel])).toString('utf8');
    const resolvedTarget = path.resolve(path.dirname(full), linkTarget);
    if (!platform.inside(resolvedTarget, realRoot)) throw fault(403, '快照内符号链接超出工作目录');
  }
  return { rel, repoRel, full, existsInCommit: true, mode };
}

// 从指定快照提交按原始字节还原单个工作区文件：直接读取快照 blob 写回工作区（绕过 autocrlf / .gitattributes / LFS），
// 绝不修改用户 .git/index；快照里没有的文件仅从工作区删除。
async function restoreSingleFile(ctx, git, commitSha, relPath, prechecked = null) {
  const plan = prechecked || await precheckRestoreSingleFile(ctx, git, commitSha, relPath);
  const { rel, repoRel, full, existsInCommit, mode } = plan;
  if (!existsInCommit) {
    const st = await fsp.lstat(full).catch(() => null);
    if (st && (st.isSymbolicLink() || st.isFile())) {
      await fsp.unlink(full);
    }
    return { path: rel, action: 'deleted' };
  }
  const blob = await git(['cat-file', 'blob', commitSha + ':' + repoRel]);
  await fsp.mkdir(path.dirname(full), { recursive: true });
  const existing = await fsp.lstat(full).catch(() => null);
  if (existing && existing.isSymbolicLink()) {
    await fsp.unlink(full);
  }
  if (mode === '120000') {
    await fsp.symlink(blob.toString('utf8'), full);
  } else {
    await fsp.writeFile(full, blob); // guard:ok 按快照原始字节还原工作区文件，避免 autocrlf/.gitattributes/LFS 改写换行或内容
    if (process.platform !== 'win32' && mode === '100755') {
      await fsp.chmod(full, 0o755);
    }
  }
  return { path: rel, action: 'restored' };
}

async function restoreToCommit(root, commitSha, { bin = 'git', env } = {}) {
  const ctx = await resolveGitRoot(root, { bin, env });
  if (!ctx.isGit) {
    throw fault(400, '不是 git 仓库，git init 后才能撤销');
  }
  if (!commitSha || !SHA_RE.test(commitSha)) {
    throw fault(409, '缺少可回退的快照');
  }
  const { tree: liveTree } = await snapshotTree(root, { bin, env });
  const git = makeGit(ctx.gitTop, { bin, env });
  const scopeArgs = ctx.prefix ? ['--', ctx.prefix] : ['--'];
  const header = await git([
    '--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames',
    '--raw', '--no-abbrev', '--numstat', '-z',
    commitSha, liveTree, ...scopeArgs,
  ]);
  const files = parseRawAndNumstat(header, ctx.prefix);
  const plans = [];
  for (const f of files) {
    plans.push(await precheckRestoreSingleFile(ctx, git, commitSha, f.path));
  }
  const restored = [];
  for (const plan of plans) {
    restored.push(await restoreSingleFile(ctx, git, commitSha, plan.rel, plan));
  }
  return { ok: true, commit: commitSha, files: restored };
}

async function previewRestore(root, commitSha, { bin = 'git', env, redact = redactStyle } = {}) {
  const ctx = await resolveGitRoot(root, { bin, env });
  if (!ctx.isGit) {
    return { isGit: false, canRevert: false, hint: '不是 git 仓库，git init 后才能撤销', files: [] };
  }
  if (!commitSha || !SHA_RE.test(commitSha)) {
    return { isGit: true, canRevert: false, hint: '没有可回退的快照', files: [] };
  }
  const { tree: liveTree } = await snapshotTree(root, { bin, env });
  const git = makeGit(ctx.gitTop, { bin, env });
  const scopeArgs = ctx.prefix ? ['--', ctx.prefix] : ['--'];
  const header = await git([
    '--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames',
    '--raw', '--no-abbrev', '--numstat', '-z',
    commitSha, liveTree, ...scopeArgs,
  ]);
  // 预览与实际回退清单保持一致：私密文件照样列出（标记 private: true 供界面隐藏内容）
  const files = parseRawAndNumstat(header, ctx.prefix).map((f) => ({
    path: redact(f.path),
    st: f.st,
    add: f.add,
    del: f.del,
    bin: f.bin,
    ...(actions.isPrivatePath(f.path) && { private: true }),
  }));
  return { isGit: true, canRevert: true, files };
}

// 在无 .git / 无 .gitattributes 的隔离临时目录中执行 git apply（反向或正向校验），避免仓库 .gitattributes / autocrlf 改写换行符
async function applyPatchIsolated(ctx, patch, relPaths, { reverse = true, checkOnly = false, bin = 'git', env } = {}) {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'vpsc-code-apply-'));
  try {
    for (const rel of relPaths) {
      const src = path.resolve(ctx.realRoot, rel);
      const st = await fsp.lstat(src).catch(() => null);
      if (!st) continue;
      const dst = path.join(tmpDir, toRepoRel(rel, ctx.prefix));
      await fsp.mkdir(path.dirname(dst), { recursive: true });
      if (st.isSymbolicLink()) {
        const target = await fsp.readlink(src);
        await fsp.symlink(target, dst);
      } else if (st.isFile()) {
        await fsp.copyFile(src, dst);
        if (process.platform !== 'win32' && (st.mode & 0o111)) {
          await fsp.chmod(dst, 0o755);
        }
      }
    }
    // 隔离目录不是仓库：外置存底的 GIT_DIR / GIT_WORK_TREE 不能带进来，否则 apply 会打到用户文件夹上
    const isoGit = makeGit(tmpDir, { bin, env: withoutStore(env) });
    const args = ['apply'];
    if (reverse) args.push('--reverse');
    if (checkOnly) args.push('--check');
    args.push('--whitespace=nowarn');
    await isoGit(args, patch);
    if (checkOnly) return [];
    const outputs = [];
    for (const rel of relPaths) {
      const dst = path.join(tmpDir, toRepoRel(rel, ctx.prefix));
      const full = path.resolve(ctx.realRoot, rel);
      const st = await fsp.lstat(dst).catch(() => null);
      if (!st) {
        outputs.push({ rel, full, exists: false });
      } else if (st.isSymbolicLink()) {
        const linkTarget = await fsp.readlink(dst);
        const resolved = path.resolve(path.dirname(full), linkTarget);
        if (!platform.inside(resolved, ctx.realRoot)) throw fault(403, '补丁内符号链接超出工作目录');
        outputs.push({ rel, full, exists: true, isSymlink: true, linkTarget });
      } else if (st.isFile()) {
        const buf = await fsp.readFile(dst);
        outputs.push({ rel, full, exists: true, isSymlink: false, buf, executable: process.platform !== 'win32' && Boolean(st.mode & 0o111) });
      }
    }
    return outputs;
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => { /* 隔离目录已清理 */ });
  }
}

async function writeIsolatedOutputs(outputs) {
  for (const out of outputs) {
    if (!out.exists) {
      const st = await fsp.lstat(out.full).catch(() => null);
      if (st && (st.isSymbolicLink() || st.isFile())) await fsp.unlink(out.full);
      continue;
    }
    await fsp.mkdir(path.dirname(out.full), { recursive: true });
    const existing = await fsp.lstat(out.full).catch(() => null);
    if (existing && existing.isSymbolicLink()) await fsp.unlink(out.full);
    if (out.isSymlink) {
      await fsp.symlink(out.linkTarget, out.full);
    } else {
      await fsp.writeFile(out.full, out.buf); // guard:ok 按隔离反向补丁结果原始字节写回工作区，保持换行符一致
      if (out.executable) await fsp.chmod(out.full, 0o755);
    }
  }
}

// 预检单个轮次内文件的撤销方案：已还原成起点直接 noop，后续无改动走 restore，后续有改动走隔离反向补丁预检（绝不半撤）
async function planTurnFileRevert(ctx, git, turn, relPath, driftedSet, {
  checkPrivate = false,
  diffFromStartSet = null,
  alreadyRevertedSet = null,
  bin = 'git',
  env,
} = {}) {
  if (diffFromStartSet && !diffFromStartSet.has(relPath)) {
    return { kind: 'noop', path: relPath };
  }
  const repoRel = toRepoRel(relPath, ctx.prefix);
  if (!driftedSet.has(relPath)) {
    const restorePlan = await precheckRestoreSingleFile(ctx, git, turn.startCommit, relPath, { checkPrivate });
    return { kind: 'restore', path: restorePlan.rel, restorePlan };
  }
  await assertPathInside(ctx.realRoot, relPath, { checkPrivate });
  const patch = await git([
    '--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', '--binary',
    '--src-prefix=a/', '--dst-prefix=b/',
    turn.startCommit, turn.endCommit, '--', repoRel,
  ]);
  if (!patch.length) {
    return { kind: 'noop', path: relPath };
  }
  try {
    const outputs = await applyPatchIsolated(ctx, patch, [relPath], { reverse: true, bin, env });
    return { kind: 'reverse-apply', path: relPath, outputs };
  } catch {
    // 若该文件此前已通过按文件撤销反向撤回过，且正向补丁能干净套回当前文件，说明已撤销过，不再报 409
    if (alreadyRevertedSet && alreadyRevertedSet.has(relPath)) {
      const canForward = await applyPatchIsolated(ctx, patch, [relPath], { reverse: false, checkOnly: true, bin, env }).then(() => true, () => false);
      if (canForward) return { kind: 'noop', path: relPath };
    }
    throw fault(409, `文件 ${relPath} 在后续轮次有冲突改动，无法直接撤销第 ${turn.n} 轮`);
  }
}

async function executeTurnFileRevert(ctx, git, turn, item) {
  if (item.kind === 'noop') return { path: item.path, action: 'unchanged' };
  if (item.kind === 'restore') {
    return restoreSingleFile(ctx, git, turn.startCommit, item.path, item.restorePlan);
  }
  await writeIsolatedOutputs(item.outputs);
  return { path: item.path, action: 'reverse-applied' };
}

async function revertTurn(root, session, turnN, { bin = 'git', env } = {}) {
  const ctx = await resolveGitRoot(root, { bin, env });
  if (!ctx.isGit) {
    throw fault(400, '不是 git 仓库，git init 后才能撤销');
  }
  const n = Number(turnN);
  const turn = (session?.turns || []).find((t) => t.n === n);
  if (!turn) throw fault(404, '没有这一轮记录');
  if (!turn.startCommit || !SHA_RE.test(turn.startCommit) || !turn.endCommit || !SHA_RE.test(turn.endCommit)) {
    throw fault(409, '这一轮缺少完整快照，无法撤销');
  }
  const git = makeGit(ctx.gitTop, { bin, env });
  const scopeArgs = ctx.prefix ? ['--', ctx.prefix] : ['--'];
  const header = await git([
    '--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames',
    '--raw', '--no-abbrev', '--numstat', '-z',
    turn.startCommit, turn.endCommit, ...scopeArgs,
  ]);
  const files = parseRawAndNumstat(header, ctx.prefix);
  if (!files.length) return { ok: true, turn: n, files: [] };

  // 整树 diff 后按集合取交集（不把几千个文件路径放进命令行 argv，绕开 Windows 32K 命令行上限）
  const { tree: liveTree } = await snapshotTree(root, { bin, env, sessionId: session?.id });
  const filePathSet = new Set(files.map((f) => f.path));
  const afterHeader = await git([
    '--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames',
    '--raw', '--no-abbrev', '--numstat', '-z',
    turn.endCommit, liveTree, ...scopeArgs,
  ]);
  const drifted = new Set(parseRawAndNumstat(afterHeader, ctx.prefix).map((f) => f.path).filter((p) => filePathSet.has(p)));

  // 比对起点快照与当前工作区：此前已按文件撤销并回到起点状态的文件直接跳过，不算后续改动冲突
  const fromStartHeader = await git([
    '--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames',
    '--raw', '--no-abbrev', '--numstat', '-z',
    turn.startCommit, liveTree, ...scopeArgs,
  ]);
  const diffFromStart = new Set(parseRawAndNumstat(fromStartHeader, ctx.prefix).map((f) => f.path).filter((p) => filePathSet.has(p)));
  const alreadyRevertedSet = new Set(Array.isArray(turn.revertedFiles) ? turn.revertedFiles : []);

  // 全量预检：全部通过才落盘；遇到多个冲突时收齐全部冲突放进 409 错误，不修改任何文件
  const plans = [];
  const conflicts = [];
  let firstConflictMsg = '';
  for (const f of files) {
    try {
      plans.push(await planTurnFileRevert(ctx, git, turn, f.path, drifted, {
        diffFromStartSet: diffFromStart,
        alreadyRevertedSet,
        bin,
        env,
      }));
    } catch (err) {
      if (err && err.status === 409) {
        conflicts.push(f.path);
        if (!firstConflictMsg) firstConflictMsg = err.message;
      } else {
        throw err;
      }
    }
  }
  if (conflicts.length) {
    const shown = conflicts.slice(0, 5);
    const msg = conflicts.length === 1
      ? firstConflictMsg
      : `${conflicts.length} 个文件在后续轮次有冲突改动（${shown.join('、')}${conflicts.length > 5 ? ` 等 ${conflicts.length} 个` : ''}），无法直接撤销第 ${turn.n} 轮`;
    throw fault(409, msg, { conflicts: conflicts.slice(0, 500), conflictsTotal: conflicts.length });
  }
  const results = [];
  for (const item of plans) {
    results.push(await executeTurnFileRevert(ctx, git, turn, item));
  }
  return { ok: true, turn: n, files: results };
}

async function allowedPathsForRevert(ctx, git, session, turnObj) {
  const allowed = new Set();
  if (!turnObj && Array.isArray(session?.trackedPaths)) {
    for (const p of session.trackedPaths) {
      if (typeof p === 'string' && p) allowed.add(p);
    }
  }
  const turns = turnObj ? [turnObj] : (Array.isArray(session?.turns) ? session.turns : []);
  let hasExplicitChangedFiles = !turnObj && allowed.size > 0;
  for (const t of turns) {
    if (Array.isArray(t.changedFiles)) {
      hasExplicitChangedFiles = true;
      for (const f of t.changedFiles) {
        if (!f) continue;
        if (typeof f.path === 'string' && f.path) allowed.add(f.path);
        if (typeof f.from === 'string' && f.from) allowed.add(f.from);
      }
    }
  }
  if (!hasExplicitChangedFiles) {
    // 兼容未填充 changedFiles 的测试对象：按对应轮次的快照差异核定范围（-M 同时保留重命名的旧名与新名）
    const scopeArgs = ctx.prefix ? ['--', ctx.prefix] : ['--'];
    for (const t of turns) {
      if (t.startCommit && SHA_RE.test(t.startCommit) && t.endCommit && SHA_RE.test(t.endCommit)) {
        const hdr = await git([
          '--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', '--no-color', '-M',
          '--raw', '--no-abbrev', '--numstat', '-z',
          t.startCommit, t.endCommit, ...scopeArgs,
        ]);
        for (const f of parseRawAndNumstat(hdr, ctx.prefix)) {
          if (f.path) allowed.add(f.path);
          if (f.from) allowed.add(f.from);
        }
      }
    }
  }
  return allowed;
}

async function findRenamePair(ctx, git, session, rel, { turnObj = null, liveTree = null, allowed = null } = {}) {
  // 重命名配对的两端路径都必须在白名单内，防止把用户自己新建的相似文件当成改名另一半误删
  const pairAllowed = (from, to) => !allowed || (allowed.has(from) && allowed.has(to));
  const turns = turnObj ? [turnObj] : (Array.isArray(session?.turns) ? session.turns : []);
  for (let i = turns.length - 1; i >= 0; i--) {
    for (const f of turns[i]?.changedFiles || []) {
      if (f && f.from && f.path && f.from !== f.path && (f.path === rel || f.from === rel) && pairAllowed(f.from, f.path)) {
        return { from: f.from, to: f.path };
      }
    }
  }
  if (!turnObj && Array.isArray(session?.trackedRenames)) {
    for (let i = session.trackedRenames.length - 1; i >= 0; i--) {
      const r = session.trackedRenames[i];
      if (r && r.from && r.to && r.from !== r.to && (r.to === rel || r.from === rel) && pairAllowed(r.from, r.to)) {
        return { from: r.from, to: r.to };
      }
    }
  }
  const fromObj = turnObj ? turnObj.startCommit : session?.baseCommit;
  const toObj = turnObj ? turnObj.endCommit : liveTree;
  if (fromObj && SHA_RE.test(fromObj) && toObj) {
    const scopeArgs = ctx.prefix ? ['--', ctx.prefix] : ['--'];
    const hdr = await git([
      '--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', '--no-color', '-M',
      '--raw', '--no-abbrev', '--numstat', '-z',
      fromObj, toObj, ...scopeArgs,
    ]);
    for (const f of parseRawAndNumstat(hdr, ctx.prefix)) {
      if (f.st === 'R' && f.from && f.path && f.from !== f.path && (f.path === rel || f.from === rel) && pairAllowed(f.from, f.path)) {
        return { from: f.from, to: f.path };
      }
    }
  }
  return null;
}

function markRevertedInTurn(turn, paths) {
  if (!turn) return;
  turn.revertedFiles = [...new Set([...(Array.isArray(turn.revertedFiles) ? turn.revertedFiles : []), ...paths])];
}

async function revertFile(root, session, rawPath, { turn, bin = 'git', env } = {}) {
  const ctx = await resolveGitRoot(root, { bin, env });
  if (!ctx.isGit) {
    throw fault(400, '不是 git 仓库，git init 后才能撤销');
  }
  const { rel } = await assertPathInside(ctx.realRoot, rawPath, { checkPrivate: true });
  const git = makeGit(ctx.gitTop, { bin, env });

  const hasTurn = turn !== undefined && turn !== null && turn !== '';
  if (hasTurn) {
    const n = Number(turn);
    const t = (session?.turns || []).find((x) => x.n === n);
    if (!t) throw fault(404, '没有这一轮记录');
    if (!t.startCommit || !SHA_RE.test(t.startCommit) || !t.endCommit || !SHA_RE.test(t.endCommit)) {
      throw fault(409, '这一轮缺少完整快照，无法撤销');
    }
    const allowed = await allowedPathsForRevert(ctx, git, session, t);
    if (!allowed.has(rel)) {
      throw fault(403, `文件 ${rel} 不在第 ${n} 轮改动范围内，不能撤销`);
    }
    const { tree: liveTree } = await snapshotTree(root, { bin, env, sessionId: session?.id });
    const pair = await findRenamePair(ctx, git, session, rel, { turnObj: t, liveTree, allowed });
    const targetPaths = pair ? [pair.from, pair.to] : [rel];
    for (const p of targetPaths) {
      await assertPathInside(ctx.realRoot, p, { checkPrivate: true });
    }
    const repoPaths = targetPaths.map((p) => toRepoRel(p, ctx.prefix));
    const afterHeader = await git([
      '--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames',
      '--raw', '--no-abbrev', '--numstat', '-z',
      t.endCommit, liveTree, '--', ...repoPaths,
    ]);
    const drifted = new Set(parseRawAndNumstat(afterHeader, ctx.prefix).map((f) => f.path));
    const fromStartHeader = await git([
      '--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames',
      '--raw', '--no-abbrev', '--numstat', '-z',
      t.startCommit, liveTree, '--', ...repoPaths,
    ]);
    const diffFromStart = new Set(parseRawAndNumstat(fromStartHeader, ctx.prefix).map((f) => f.path));

    if (pair) {
      if (!diffFromStart.has(pair.from) && !diffFromStart.has(pair.to)) {
        return { ok: true, path: rel, action: 'unchanged', turn: n, paired: [pair.from, pair.to] };
      }
      if (!drifted.has(pair.from) && !drifted.has(pair.to)) {
        const plans = [];
        for (const p of targetPaths) {
          plans.push(await precheckRestoreSingleFile(ctx, git, t.startCommit, p, { checkPrivate: true }));
        }
        const results = [];
        for (const plan of plans) {
          results.push(await restoreSingleFile(ctx, git, t.startCommit, plan.rel, plan));
        }
        markRevertedInTurn(t, targetPaths);
        return { ok: true, path: rel, action: 'restored', turn: n, paired: [pair.from, pair.to], files: results };
      }
      const patch = await git([
        '--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', '--binary', '-M',
        '--src-prefix=a/', '--dst-prefix=b/',
        t.startCommit, t.endCommit, '--', ...repoPaths,
      ]);
      try {
        const outputs = await applyPatchIsolated(ctx, patch, targetPaths, { reverse: true, bin, env });
        await writeIsolatedOutputs(outputs);
        markRevertedInTurn(t, targetPaths);
        return { ok: true, path: rel, action: 'reverse-applied', turn: n, paired: [pair.from, pair.to] };
      } catch {
        throw fault(409, `重命名文件 ${pair.from} → ${pair.to} 在后续轮次有冲突改动，无法直接撤销第 ${n} 轮`);
      }
    }

    const alreadyRevertedSet = new Set(Array.isArray(t.revertedFiles) ? t.revertedFiles : []);
    const plan = await planTurnFileRevert(ctx, git, t, rel, drifted, {
      checkPrivate: true,
      diffFromStartSet: diffFromStart,
      alreadyRevertedSet,
      bin,
      env,
    });
    const r = await executeTurnFileRevert(ctx, git, t, plan);
    if (plan.kind !== 'noop') markRevertedInTurn(t, [rel]);
    return { ok: true, ...r, turn: n };
  }

  const allowed = await allowedPathsForRevert(ctx, git, session, null);
  if (!allowed.has(rel)) {
    throw fault(403, `文件 ${rel} 不在本会话改动范围内，不能撤销`);
  }
  const targetCommit = session?.baseCommit;
  if (!targetCommit || !SHA_RE.test(targetCommit)) {
    throw fault(409, '缺少该范围的基线快照');
  }
  const { tree: liveTree } = await snapshotTree(root, { bin, env, sessionId: session?.id });
  const pair = await findRenamePair(ctx, git, session, rel, { liveTree, allowed });
  if (pair) {
    const targetPaths = [pair.from, pair.to];
    const plans = [];
    for (const p of targetPaths) {
      plans.push(await precheckRestoreSingleFile(ctx, git, targetCommit, p, { checkPrivate: true }));
    }
    const results = [];
    for (const plan of plans) {
      results.push(await restoreSingleFile(ctx, git, targetCommit, plan.rel, plan));
    }
    return { ok: true, path: rel, action: 'restored', paired: [pair.from, pair.to], files: results };
  }
  const pre = await precheckRestoreSingleFile(ctx, git, targetCommit, rel, { checkPrivate: true });
  const r = await restoreSingleFile(ctx, git, targetCommit, rel, pre);
  return { ok: true, ...r };
}

// 递归列出非 Git 目录的文件（排除 .git、node_modules、私密文件与越界软链接，带时间上限）
async function walkAllFiles(realRoot, { maxFiles = FILE_TOTAL_CAP, sensitive = () => false, deadline = Date.now() + FILE_WALK_TIMEOUT_MS } = {}) {
  const items = [];
  let truncated = false;
  async function walk(cur, prefix) {
    if (truncated) return;
    if (Date.now() > deadline) { truncated = true; return; }
    let entries;
    try { entries = await fsp.readdir(cur, { withFileTypes: true }); }
    catch { return; /* 无权限子目录跳过 */ }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      if (truncated) return;
      if (Date.now() > deadline) { truncated = true; return; }
      const name = e.name;
      if (!name || name.includes('\0')) continue;
      const rel = prefix ? prefix + '/' + name : name;
      if (e.isSymbolicLink()) {
        const full = path.join(cur, name);
        let realTarget;
        try { realTarget = await realNativeAsync(full); } catch { continue; }
        if (!platform.inside(realTarget, realRoot)) continue;
        const relTarget = path.relative(realRoot, realTarget).split(path.sep).join('/');
        if (hasGitSegment(relTarget) || actions.isPrivatePath(rel) || actions.isPrivatePath(relTarget) || sensitive(rel)) continue;
        const tst = await fsp.stat(realTarget).catch(() => null);
        if (!tst || !tst.isFile()) continue;
        if (items.length >= maxFiles) { truncated = true; return; }
        items.push({ path: rel, size: tst.size, mtime: tst.mtimeMs || 0 });
        continue;
      }
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(name) || name === '.git' || /^\.(?:ssh|gnupg|aws|kube|claude|codex|agy-homes)/i.test(name)) continue;
        await walk(path.join(cur, name), rel);
        continue;
      }
      if (e.isFile()) {
        if (actions.isPrivatePath(rel) || sensitive(rel)) continue;
        const st = await fsp.lstat(path.join(cur, name)).catch(() => null);
        if (!st || !st.isFile()) continue;
        if (items.length >= maxFiles) { truncated = true; return; }
        items.push({ path: rel, size: st.size, mtime: st.mtimeMs || 0 });
      }
    }
  }
  await walk(realRoot, '');
  return { items, truncated };
}

// Git 仓库按 .gitignore 列文件（git ls-files -co --exclude-standard），带时间上限
async function listGitFiles(ctx, { maxFiles = FILE_TOTAL_CAP, sensitive = () => false, bin = 'git', env, timeoutMs = FILE_WALK_TIMEOUT_MS } = {}) {
  const { realRoot, gitTop, prefix } = ctx;
  const deadline = Date.now() + timeoutMs;
  const git = makeGit(gitTop, { bin, env, timeout: timeoutMs });
  const raw = (await git(['ls-files', '-co', '--exclude-standard', '-z', '--', prefix || '.']))
    .toString('utf8').split('\0').filter(Boolean);
  const items = [];
  let truncated = false;
  const seen = new Set();
  for (const repoName of raw) {
    if (Date.now() > deadline || items.length >= maxFiles) { truncated = true; break; }
    const rel = fromRepoRel(repoName, prefix);
    if (!rel || seen.has(rel)) continue;
    seen.add(rel);
    if (hasGitSegment(rel) || actions.isPrivatePath(rel) || sensitive(rel)) continue;
    let clean;
    try { clean = safeRelPath(rel); } catch { continue; }
    const full = path.resolve(realRoot, clean);
    if (!platform.inside(full, realRoot)) continue;
    const st = await fsp.lstat(full).catch(() => null);
    if (!st) continue;
    if (st.isSymbolicLink()) {
      const realTarget = await realNativeAsync(full).catch(() => null);
      if (!realTarget || !platform.inside(realTarget, realRoot)) continue;
      const relTarget = path.relative(realRoot, realTarget).split(path.sep).join('/');
      if (hasGitSegment(relTarget) || actions.isPrivatePath(relTarget)) continue;
      const tst = await fsp.stat(realTarget).catch(() => null);
      if (!tst || !tst.isFile()) continue;
      items.push({ path: clean, size: tst.size, mtime: tst.mtimeMs || 0 });
      continue;
    }
    if (!st.isFile()) continue;
    items.push({ path: clean, size: st.size, mtime: st.mtimeMs || 0 });
  }
  return { items, truncated };
}

function buildFileTree(paths) {
  const root = [];
  const dirMap = new Map();
  const ensureDir = (dirPath) => {
    if (!dirPath) return root;
    if (dirMap.has(dirPath)) return dirMap.get(dirPath).children;
    const slash = dirPath.lastIndexOf('/');
    const parentPath = slash >= 0 ? dirPath.slice(0, slash) : '';
    const name = slash >= 0 ? dirPath.slice(slash + 1) : dirPath;
    const parentArr = ensureDir(parentPath);
    const node = { name, path: dirPath, type: 'dir', children: [] };
    parentArr.push(node);
    dirMap.set(dirPath, node);
    return node.children;
  };
  for (const item of paths) {
    const p = typeof item === 'string' ? item : item.path;
    const slash = p.lastIndexOf('/');
    const parentPath = slash >= 0 ? p.slice(0, slash) : '';
    const name = slash >= 0 ? p.slice(slash + 1) : p;
    ensureDir(parentPath).push({ name, path: p, type: 'file', ...(typeof item === 'object' && item.changed && { changed: true }) });
  }
  const sortNodes = (arr) => {
    arr.sort((a, b) => (a.type === b.type ? (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) : a.type === 'dir' ? -1 : 1));
    for (const n of arr) if (n.children) sortNodes(n.children);
  };
  sortNodes(root);
  return root;
}

async function listSessionFiles(root, session, { q = '', limit = 500, tree = false, sensitive = () => false, bin = 'git', env, timeoutMs = FILE_WALK_TIMEOUT_MS } = {}) {
  const realRoot = resolveRealRoot(root);
  const cap = Math.max(1, Math.min(FILE_LIMIT_MAX, Math.trunc(Number(limit) || 500)));
  const ctx = await resolveGitRoot(realRoot, { bin, env });
  let listed;
  if (ctx.isGit) {
    listed = await listGitFiles(ctx, { maxFiles: FILE_TOTAL_CAP, sensitive, bin, env, timeoutMs });
  } else {
    listed = await walkAllFiles(realRoot, { maxFiles: FILE_TOTAL_CAP, sensitive, deadline: Date.now() + timeoutMs });
  }
  const { items, truncated } = listed;
  const ranked = actions.rankFiles(items, q);
  const changedSet = new Set(sessionTrackedFiles(session).map((f) => f.path));
  const sliced = ranked.slice(0, cap).map((r) => ({
    path: r.path,
    score: r.score,
    ...(changedSet.has(r.path) && { changed: true }),
  }));
  return {
    files: sliced,
    total: ranked.length,
    truncated: truncated || ranked.length > sliced.length,
    changedPaths: [...changedSet],
    ...(tree && { tree: buildFileTree(sliced) }),
  };
}

// 读取工作目录内任意允许的文件（沿用 flow-file.js 的私密内容检查、大小限制、图片魔数与防竞态打开）
async function readSessionFile(root, rawPath, { since, sensitive = () => false, decode = false, platformName = process.platform } = {}) {
  const realRoot = resolveRealRoot(root);
  const { rel } = await assertPathInside(realRoot, rawPath, { checkPrivate: true, decode, platformName });
  const req = {
    path: rel,
    entry: { path: rel, st: 'M', bin: false },
    source: 'live',
    since: since || undefined,
  };
  return flowFile.read(req, { work: realRoot, sensitive });
}

// ============================================================================
// 安全撤回 v3（只做能证明安全的事：逐文件状态链核对，绝不合并）
// ============================================================================
function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function modeToType(mode) {
  if (!mode || mode === '000000') return 'absent';
  if (mode === '100644') return 'file';
  if (mode === '100755') return 'exec';
  if (mode === '120000') return 'symlink';
  if (mode === '160000') return 'submodule';
  return 'other';
}

function makeState(mode, oid) {
  const type = modeToType(mode);
  if (type === 'absent') return { type: 'absent', oid: '' };
  const cleanOid = oid && !ZERO_OID_RE.test(oid) ? String(oid).toLowerCase() : '';
  return { type, oid: cleanOid };
}

function isValidState(st) {
  if (!st || typeof st !== 'object' || Array.isArray(st)) return false;
  if (st.type === 'absent') return st.oid === '';
  if (st.type === 'file' || st.type === 'exec') return typeof st.oid === 'string' && SHA_RE.test(st.oid);
  if (st.type === 'symlink' || st.type === 'submodule' || st.type === 'other' || st.type === 'unreadable') {
    return typeof st.oid === 'string';
  }
  return false;
}

function isRestorableState(st) {
  return Boolean(st && (st.type === 'absent' || st.type === 'file' || st.type === 'exec'));
}

function sameWorkState(diskState, snapState, { win32 = process.platform === 'win32' } = {}) {
  if (!diskState || !snapState) return false;
  if (diskState.type === 'absent' && snapState.type === 'absent') return true;
  if (win32 && (diskState.type === 'file' || diskState.type === 'exec') && (snapState.type === 'file' || snapState.type === 'exec')) {
    return diskState.oid === snapState.oid;
  }
  return diskState.type === snapState.type && diskState.oid === snapState.oid;
}

function hashBlobBuffer(buf, hashAlgo = 'sha1') {
  return crypto.createHash(hashAlgo)
    .update(`blob ${buf.length}\0`)
    .update(buf)
    .digest('hex');
}

function hashAlgoFromSha(sha) {
  return typeof sha === 'string' && sha.length === 64 ? 'sha256' : 'sha1';
}

// 严格逐级核对父目录：每一级必须是真实目录，非符号链接 / Windows 目录联接，且真实路径在项目根内
async function verifyStrictPath(realRoot, relPath, { requireParentDirsOnly = false, dirCache = null } = {}) {
  let clean;
  try {
    clean = safeRelPath(relPath);
  } catch (e) {
    return { ok: false, why: e.message || '文件路径无效', unsafeLink: true };
  }
  const full = path.resolve(realRoot, clean);
  if (!isInsideCanonical(full, realRoot) || sameRealPath(full, realRoot)) {
    return { ok: false, why: '路径超出项目目录', unsafeLink: true };
  }
  const segs = clean.split('/');
  let parentsExist = true;
  let relCur = '';
  let cur = realRoot;
  for (let i = 0; i < segs.length - 1; i++) {
    const part = segs[i];
    relCur = relCur ? relCur + '/' + part : part;
    cur = path.join(cur, part);
    if (dirCache && dirCache.has(relCur)) {
      const cached = dirCache.get(relCur);
      if (!cached.ok) return cached;
      if (cached.missing) {
        parentsExist = false;
        break;
      }
      continue;
    }
    const st = await lstatStrict(cur);
    if (!st) {
      parentsExist = false;
      if (dirCache) dirCache.set(relCur, { ok: true, missing: true });
      break;
    }
    if (st.isSymbolicLink()) {
      const res = { ok: false, why: `父目录 ${relCur} 是符号链接或目录联接，不会穿过链接改动文件`, unsafeLink: true };
      if (dirCache) dirCache.set(relCur, res);
      return res;
    }
    if (!st.isDirectory()) {
      const res = { ok: false, why: `父路径 ${relCur} 被普通文件占用，无法自动处理`, unsafeLink: true };
      if (dirCache) dirCache.set(relCur, res);
      return res;
    }
    let realCur;
    try {
      realCur = await realNativeAsync(cur);
    } catch {
      const res = { ok: false, why: `父目录 ${relCur} 无法解析真实路径`, unsafeLink: true };
      if (dirCache) dirCache.set(relCur, res);
      return res;
    }
    if (!isInsideCanonical(realCur, realRoot) || !sameRealPath(realCur, cur)) {
      const res = { ok: false, why: `父目录 ${relCur} 解析后的真实路径不在原位置或超出项目目录`, unsafeLink: true };
      if (dirCache) dirCache.set(relCur, res);
      return res;
    }
    if (dirCache) dirCache.set(relCur, { ok: true, missing: false });
  }
  if (!requireParentDirsOnly && parentsExist) {
    const curSt = await lstatStrict(full);
    if (curSt && !curSt.isFile() && !curSt.isSymbolicLink()) {
      return { ok: false, why: `目标路径不是普通文件：${clean}`, unsafeLink: false };
    }
  }
  return { ok: true, rel: clean, full, parentsExist };
}

async function ensureRealParentDirs(realRoot, rel) {
  const dirParts = rel.split('/').slice(0, -1);
  let cur = realRoot;
  let relCur = '';
  for (const part of dirParts) {
    relCur = relCur ? relCur + '/' + part : part;
    cur = path.join(cur, part);
    let st = await lstatStrict(cur);
    if (!st) {
      try {
        await fsp.mkdir(cur);
      } catch (e) {
        if (!e || e.code !== 'EEXIST') throw e;
      }
      st = await lstatStrict(cur);
    }
    if (!st || st.isSymbolicLink() || !st.isDirectory()) {
      throw fault(409, `父目录 ${relCur} 不是真实目录，拒绝写入`, { unsafeLink: true });
    }
    const realCur = await realNativeAsync(cur);
    if (!isInsideCanonical(realCur, realRoot) || !sameRealPath(realCur, cur)) {
      throw fault(409, `父目录 ${relCur} 解析后的真实路径不在项目目录内，拒绝写入`, { unsafeLink: true });
    }
  }
}

// 按命令行长度给路径参数分批：Windows 整条命令行上限约 32767 字符，按 30000 算，再给 git 本身和其余参数留 1500
const CMDLINE_MAX_CHARS = 30000;
function chunkArgsByLength(list, budget = CMDLINE_MAX_CHARS - 1500) {
  const chunks = [];
  let cur = [];
  let len = 0;
  for (const s of list) {
    const n = String(s).length + 3; // 空格 + 可能加上的一对引号
    if (cur.length && len + n > budget) {
      chunks.push(cur);
      cur = [];
      len = 0;
    }
    cur.push(s);
    len += n;
  }
  if (cur.length) chunks.push(cur);
  return chunks;
}

async function runPool(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  const count = Math.min(limit, items.length);
  await Promise.all(Array.from({ length: count }, async () => {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await worker(items[idx], idx);
    }
  }));
  return results;
}

function parseRawDiffNoRenames(buf, prefix = '') {
  const tokens = buf.toString('utf8').split('\0');
  const map = new Map();
  let i = 0;
  while (i < tokens.length) {
    const hdr = tokens[i++];
    if (!hdr || !hdr.startsWith(':')) continue;
    const parts = hdr.slice(1).split(' ');
    const srcMode = parts[0] || '000000';
    const dstMode = parts[1] || '000000';
    const srcOid = parts[2] || '';
    const dstOid = parts[3] || '';
    const status = (parts[4] || 'M')[0];
    const repoPath = tokens[i++];
    if (!repoPath) continue;
    const rel = fromRepoRel(repoPath, prefix);
    if (!rel) continue;
    map.set(rel, {
      src: makeState(srcMode, srcOid),
      dst: makeState(dstMode, dstOid),
      st: status,
    });
  }
  return map;
}

async function batchCheckCommits(git, shas) {
  const unique = [...new Set(shas.filter((s) => typeof s === 'string' && SHA_RE.test(s)))];
  const valid = new Set();
  if (!unique.length) return valid;
  const out = (await git(['cat-file', '--batch-check'], Buffer.from(unique.join('\n') + '\n', 'utf8'))).toString('utf8');
  for (const line of out.split(/\r?\n/)) {
    if (!line) continue;
    const parts = line.split(' ');
    if (parts.length >= 2 && (parts[1] === 'commit' || parts[1] === 'tree') && SHA_RE.test(parts[0])) {
      valid.add(parts[0].toLowerCase());
    }
  }
  return valid;
}

async function lsTreeMap(ctx, git, commitSha, relSubset = null) {
  const scopeArgs = ctx.prefix ? ['--', ctx.prefix] : ['--'];
  const map = new Map();
  if (Array.isArray(relSubset)) {
    const cleanSubset = [...new Set(relSubset.filter((p) => typeof p === 'string' && p))];
    for (const slice of chunkArgsByLength(cleanSubset.map((p) => toRepoRel(p, ctx.prefix)), CMDLINE_MAX_CHARS - 1500 - commitSha.length)) {
      const out = (await git(['--literal-pathspecs', 'ls-tree', '-z', commitSha, '--', ...slice])).toString('utf8');
      for (const row of out.split('\0')) {
        if (!row) continue;
        const tab = row.indexOf('\t');
        if (tab < 0) continue;
        const [mode, , oid] = row.slice(0, tab).split(' ');
        const rel = fromRepoRel(row.slice(tab + 1), ctx.prefix);
        if (rel) map.set(rel, makeState(mode, oid));
      }
    }
    return map;
  }
  const out = (await git(['--literal-pathspecs', 'ls-tree', '-r', '-z', commitSha, ...scopeArgs])).toString('utf8');
  for (const row of out.split('\0')) {
    if (!row) continue;
    const tab = row.indexOf('\t');
    if (tab < 0) continue;
    const [mode, , oid] = row.slice(0, tab).split(' ');
    const rel = fromRepoRel(row.slice(tab + 1), ctx.prefix);
    if (rel) map.set(rel, makeState(mode, oid));
  }
  return map;
}

async function catFileBlobsBatch(git, oids, hashAlgo = 'sha1') {
  const unique = [...new Set(oids.filter((o) => typeof o === 'string' && SHA_RE.test(o)).map((o) => o.toLowerCase()))];
  const blobs = new Map();
  if (!unique.length) return blobs;
  const CHUNK = 500;
  for (let start = 0; start < unique.length; start += CHUNK) {
    const slice = unique.slice(start, start + CHUNK);
    const raw = await git(['cat-file', '--batch'], Buffer.from(slice.join('\n') + '\n', 'utf8'));
    let pos = 0;
    for (const expectedOid of slice) {
      const nl = raw.indexOf(0x0a, pos);
      if (nl < 0) throw fault(500, '读取快照对象失败：输出不完整');
      const header = raw.slice(pos, nl).toString('utf8').trim();
      pos = nl + 1;
      const parts = header.split(' ');
      if (parts[1] === 'missing' || parts.length < 3) {
        throw fault(409, '快照对象缺失：' + expectedOid.slice(0, 12));
      }
      const [gotOid, objType, sizeStr] = parts;
      if (objType !== 'blob') throw fault(409, '快照对象类型不是普通文件');
      const size = Number(sizeStr);
      if (!Number.isSafeInteger(size) || size < 0 || pos + size > raw.length) {
        throw fault(500, '读取快照对象失败：长度异常');
      }
      const content = raw.subarray(pos, pos + size);
      pos += size;
      if (pos < raw.length && raw[pos] === 0x0a) pos++;
      if (gotOid.toLowerCase() !== expectedOid || hashBlobBuffer(content, hashAlgo) !== expectedOid) {
        throw fault(500, '快照对象内容校验失败');
      }
      blobs.set(expectedOid, Buffer.from(content));
    }
  }
  return blobs;
}

// 缺快照且右侧已到当前工作区时，只读比对 commitSha 与当前工作区差异，不向对象库写任何 blob
async function diffCommitToWorktree(ctx, gitBase, commitSha, opts = {}) {
  const tmpIndex = path.join(os.tmpdir(), `vpsc-code-ro-${process.pid}-${crypto.randomUUID()}`);
  const tmpGit = makeGit(ctx.gitTop, { ...opts, indexFile: tmpIndex });
  const scopeArgs = ctx.prefix ? ['--', ctx.prefix] : ['--'];
  const changed = new Set();
  try {
    await tmpGit(['read-tree', commitSha]);
    const diffBuf = await tmpGit(['--literal-pathspecs', 'diff-files', '--raw', '--no-abbrev', '-z', ...scopeArgs]);
    const diffMap = parseRawDiffNoRenames(diffBuf, ctx.prefix);
    // 临时索引没有文件时间缓存，没改过的文件也会被 diff-files 报成 M；对这类项按原始字节算对象号复核，一样的排除
    const recheck = [];
    for (const [rel, ch] of diffMap.entries()) {
      const repoRel = toRepoRel(rel, ctx.prefix);
      if (ch.st === 'M' && !ch.dst.oid && (ch.src.type === 'file' || ch.src.type === 'exec') && ch.src.oid &&
          !/["\r\n\\]/.test(repoRel)) {
        recheck.push({ rel, repoRel, src: ch.src });
      } else {
        changed.add(rel);
      }
    }
    const hashable = [];
    for (const item of recheck) {
      let st = null;
      try { st = await lstatStrict(path.resolve(ctx.realRoot, item.rel)); } catch { st = null; }
      if (!st || !st.isFile()) { changed.add(item.rel); continue; }
      if (process.platform !== 'win32' && ((st.mode & 0o111) ? 'exec' : 'file') !== item.src.type) { changed.add(item.rel); continue; }
      hashable.push(item);
    }
    if (hashable.length) {
      let lines = [];
      try {
        const out = await tmpGit(['hash-object', '--no-filters', '--stdin-paths'],
          Buffer.from(hashable.map((h) => h.repoRel).join('\n') + '\n', 'utf8'));
        lines = out.toString('utf8').trim().split(/\r?\n/);
      } catch { lines = []; }
      for (let i = 0; i < hashable.length; i++) {
        const oid = (lines.length === hashable.length ? lines[i] : '').trim().toLowerCase();
        if (!oid || oid !== hashable[i].src.oid) changed.add(hashable[i].rel);
      }
    }
    const trackedRaw = (await tmpGit(['ls-files', '-z', '--', ctx.prefix || '.'])).toString('utf8').split('\0').filter(Boolean);
    const deps = sandbox.DEP_DIRS.filter((d) => {
      const fullDep = ctx.prefix ? ctx.prefix + '/' + d : d;
      return !trackedRaw.some((f) => f === fullDep || f.startsWith(fullDep + '/'));
    });
    const pathArgs = ['--', ctx.prefix || '.', ...deps.map((d) => ':(top,exclude,literal)' + (ctx.prefix ? ctx.prefix + '/' + d : d))];
    const othersRaw = (await tmpGit(['ls-files', '--others', '--exclude-standard', '-z', ...pathArgs])).toString('utf8').split('\0').filter(Boolean);
    for (const repoRel of othersRaw) {
      const rel = fromRepoRel(repoRel, ctx.prefix);
      if (rel) changed.add(rel);
    }
  } finally {
    await fsp.rm(tmpIndex, { force: true }).catch(() => { /* 临时索引已清理 */ });
  }
  return changed;
}

async function detectCaseAliases(realRoot, relPaths, { caseInsensitive = false } = {}) {
  const aliases = new Map();
  if (!caseInsensitive || !relPaths.length) return aliases;
  const byLower = new Map();
  for (const rel of relPaths) {
    const low = rel.toLowerCase();
    const list = byLower.get(low) || [];
    list.push(rel);
    byLower.set(low, list);
  }
  for (const list of byLower.values()) {
    if (list.length > 1) {
      for (const p of list) aliases.set(p, '存在仅大小写不同的同名路径，不自动撤回');
    }
  }
  const dirEntriesCache = new Map();
  async function readDirInfo(dirPath) {
    if (dirEntriesCache.has(dirPath)) return dirEntriesCache.get(dirPath);
    let names;
    try {
      names = await fsp.readdir(dirPath);
    } catch (e) {
      const info = { missing: Boolean(e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) };
      dirEntriesCache.set(dirPath, info);
      return info;
    }
    const exact = new Set(names);
    const lower = new Map();
    for (const n of names) {
      const low = n.toLowerCase();
      const arr = lower.get(low) || [];
      arr.push(n);
      lower.set(low, arr);
    }
    const info = { missing: false, exact, lower };
    dirEntriesCache.set(dirPath, info);
    return info;
  }
  for (const rel of relPaths) {
    if (aliases.has(rel)) continue;
    const segs = rel.split('/');
    let curDir = realRoot;
    for (const seg of segs) {
      const info = await readDirInfo(curDir);
      if (info.missing || !info.lower) break;
      const matches = info.lower.get(seg.toLowerCase());
      if (matches && (matches.length > 1 || !info.exact.has(seg))) {
        aliases.set(rel, '磁盘上存在仅大小写不同的同名文件，不自动撤回');
        break;
      }
      if (!info.exact.has(seg)) break;
      curDir = path.join(curDir, seg);
    }
  }
  return aliases;
}

// 批量核对工作区状态：严格父目录校验 + lstatStrict + 单次批量 git hash-object --no-filters --stdin-paths
async function inspectWorktreeStates(ctx, git, relPaths, { platformName = process.platform, caseInsensitive = (platformName === 'win32' || platformName === 'darwin') } = {}) {
  const states = Object.create(null);
  const unreadable = new Map();
  const unsafeLinks = new Map();
  const caseAliases = await detectCaseAliases(ctx.realRoot, relPaths, { caseInsensitive });
  const dirCache = new Map();
  const toHash = [];

  for (const rel of relPaths) {
    let pCheck;
    try {
      pCheck = await verifyStrictPath(ctx.realRoot, rel, { requireParentDirsOnly: true, dirCache });
    } catch {
      Object.defineProperty(states, rel, { value: { type: 'unreadable', oid: '' }, enumerable: true, writable: true, configurable: true });
      unreadable.set(rel, '读不了这个文件');
      continue;
    }
    if (!pCheck.ok) {
      Object.defineProperty(states, rel, { value: { type: 'other', oid: '' }, enumerable: true, writable: true, configurable: true });
      unsafeLinks.set(rel, pCheck.why || '父目录状态异常');
      continue;
    }
    if (!pCheck.parentsExist) {
      Object.defineProperty(states, rel, { value: { type: 'absent', oid: '' }, enumerable: true, writable: true, configurable: true });
      continue;
    }
    let st;
    try {
      st = await lstatStrict(pCheck.full);
    } catch {
      Object.defineProperty(states, rel, { value: { type: 'unreadable', oid: '' }, enumerable: true, writable: true, configurable: true });
      unreadable.set(rel, '读不了这个文件');
      continue;
    }
    if (!st) {
      Object.defineProperty(states, rel, { value: { type: 'absent', oid: '' }, enumerable: true, writable: true, configurable: true });
      continue;
    }
    if (st.isSymbolicLink()) {
      Object.defineProperty(states, rel, { value: { type: 'symlink', oid: '' }, enumerable: true, writable: true, configurable: true });
      continue;
    }
    if (!st.isFile()) {
      Object.defineProperty(states, rel, { value: { type: 'other', oid: '' }, enumerable: true, writable: true, configurable: true });
      continue;
    }
    const type = process.platform === 'win32' ? 'file' : ((st.mode & 0o111) ? 'exec' : 'file');
    toHash.push({ rel, full: pCheck.full, repoRel: toRepoRel(rel, ctx.prefix), type });
  }

  const setState = (rel, val) => Object.defineProperty(states, rel, { value: val, enumerable: true, writable: true, configurable: true });
  const batchable = [];
  const special = [];
  for (const entry of toHash) {
    if (/["\r\n\\]/.test(entry.repoRel)) special.push(entry);
    else batchable.push(entry);
  }

  async function hashBatchSlice(slice) {
    if (!slice.length) return;
    try {
      const outBuf = await git(
        ['hash-object', '--no-filters', '--stdin-paths'],
        Buffer.from(slice.map((e) => e.repoRel).join('\n') + '\n', 'utf8'),
      );
      const lines = outBuf.toString('utf8').trim().split(/\r?\n/).filter(Boolean);
      if (lines.length === slice.length && lines.every((l) => SHA_RE.test(l.trim()))) {
        for (let i = 0; i < slice.length; i++) {
          setState(slice[i].rel, { type: slice[i].type, oid: lines[i].trim().toLowerCase() });
        }
        return;
      }
      throw Error('hash-object 输出行数不匹配');
    } catch {
      if (slice.length === 1) {
        const one = slice[0];
        try {
          const stNow = await lstatStrict(one.full);
          if (!stNow) {
            setState(one.rel, { type: 'absent', oid: '' });
            return;
          }
        } catch { /* 仍读不了 */ }
        setState(one.rel, { type: 'unreadable', oid: '' });
        unreadable.set(one.rel, '读不了这个文件');
        return;
      }
      const mid = Math.floor(slice.length / 2);
      await hashBatchSlice(slice.slice(0, mid));
      await hashBatchSlice(slice.slice(mid));
    }
  }

  await hashBatchSlice(batchable);
  for (const entry of special) {
    try {
      const oid = (await git(['hash-object', '--no-filters', '--', entry.repoRel])).toString('utf8').trim();
      if (SHA_RE.test(oid)) {
        setState(entry.rel, { type: entry.type, oid: oid.toLowerCase() });
      } else {
        setState(entry.rel, { type: 'unreadable', oid: '' });
        unreadable.set(entry.rel, '读不了这个文件');
      }
    } catch {
      try {
        const stNow = await lstatStrict(entry.full);
        if (!stNow) { setState(entry.rel, { type: 'absent', oid: '' }); continue; }
      } catch { /* 仍读不了 */ }
      setState(entry.rel, { type: 'unreadable', oid: '' });
      unreadable.set(entry.rel, '读不了这个文件');
    }
  }

  return { states, unreadable, unsafeLinks, caseAliases };
}

// 检查被 .gitignore 或未跟踪依赖目录挡住的现有计划内文件（绝不强制拍进对象库）
async function findIgnoredExistingPaths(ctx, git, existingRelPaths) {
  const ignored = new Set();
  if (!existingRelPaths.length) return ignored;
  const repoRels = existingRelPaths.map((p) => toRepoRel(p, ctx.prefix));
  const outBuf = await git(['check-ignore', '--stdin', '-z'], Buffer.from(repoRels.join('\0') + '\0', 'utf8'), { okCodes: [0, 1] });
  for (const repoPath of outBuf.toString('utf8').split('\0')) {
    if (!repoPath) continue;
    const rel = fromRepoRel(repoPath, ctx.prefix);
    if (rel) ignored.add(rel);
  }
  const depCandidates = existingRelPaths.filter((rel) => {
    if (ignored.has(rel)) return false;
    const first = rel.split('/')[0];
    return sandbox.DEP_DIRS.includes(first);
  });
  if (depCandidates.length) {
    const depRepoPaths = depCandidates.map((p) => toRepoRel(p, ctx.prefix));
    const trackedSet = new Set();
    for (const slice of chunkArgsByLength(depRepoPaths)) {
      const trackedBuf = await git(['--literal-pathspecs', 'ls-files', '-z', '--', ...slice]);
      for (const rp of trackedBuf.toString('utf8').split('\0')) {
        const rel = rp ? fromRepoRel(rp, ctx.prefix) : null;
        if (rel) trackedSet.add(rel);
      }
    }
    for (const rel of depCandidates) {
      if (!trackedSet.has(rel)) ignored.add(rel);
    }
  }
  return ignored;
}

function displayStatusFor(expectedState, targetState) {
  const curExists = expectedState && expectedState.type !== 'absent';
  const tgtExists = targetState && targetState.type !== 'absent';
  if (!curExists && tgtExists) return 'A';
  if (curExists && !tgtExists) return 'D';
  return 'M';
}

// 状态链计划器：只比较不合并。对被截掉的轮 t_k ... t_1 逐文件核对：
//   当前工作区 === t_k 结束快照，且每对相邻轮之间 t_i 开始快照 === t_{i-1} 结束快照。
async function planRewind(root, session, targetTurnN, {
  bin = 'git',
  env,
  redact = redactStyle,
  platformName = process.platform,
  caseInsensitive = (platformName === 'win32' || platformName === 'darwin'),
  onGitSpawn = null,
} = {}) {
  const ctx = await resolveGitRoot(root, { bin, env, onGitSpawn });
  if (!ctx.isGit) {
    return {
      isGit: false,
      canRevert: false,
      hint: '不是 git 仓库，git init 后才能撤销',
      realRoot: ctx.realRoot || '',
      targetCommit: '',
      items: [],
      conflicts: [],
      files: [],
      publicConflicts: [],
    };
  }
  const n = Number(targetTurnN);
  const allTurns = Array.isArray(session?.turns)
    ? [...session.turns].filter((t) => t && Number.isInteger(Number(t.n))).sort((a, b) => Number(a.n) - Number(b.n))
    : [];
  const removedTurns = allTurns.filter((t) => Number(t.n) >= n);
  if (!removedTurns.length || Number(removedTurns[0].n) !== n) {
    throw fault(404, '没有这一轮记录');
  }
  const priorTurns = allTurns.filter((t) => Number(t.n) < n);
  const git = makeGit(ctx.gitTop, { bin, env, onGitSpawn });

  const candidateShas = [];
  if (session?.baseCommit) candidateShas.push(session.baseCommit);
  for (const t of allTurns) {
    if (t.startCommit) candidateShas.push(t.startCommit);
    if (t.endCommit) candidateShas.push(t.endCommit);
  }
  const validCommits = await batchCheckCommits(git, candidateShas);
  const hasCommit = (sha) => typeof sha === 'string' && SHA_RE.test(sha) && validCommits.has(sha.toLowerCase());
  const normSha = (sha) => (hasCommit(sha) ? sha.toLowerCase() : '');

  const t1 = removedTurns[0];
  const t1Start = normSha(t1.startCommit);
  let prevAnchor = '';
  for (let i = priorTurns.length - 1; i >= 0; i--) {
    if (hasCommit(priorTurns[i].endCommit)) { prevAnchor = normSha(priorTurns[i].endCommit); break; }
    if (hasCommit(priorTurns[i].startCommit)) { prevAnchor = normSha(priorTurns[i].startCommit); break; }
  }
  if (!prevAnchor && hasCommit(session?.baseCommit)) prevAnchor = normSha(session.baseCommit);
  if (!t1Start && !prevAnchor) {
    return {
      isGit: true,
      canRevert: false,
      hint: '没有可回退的快照',
      realRoot: ctx.realRoot,
      targetCommit: '',
      items: [],
      conflicts: [],
      files: [],
      publicConflicts: [],
    };
  }

  const k = removedTurns.length;
  const starts = removedTurns.map((t) => normSha(t.startCommit));
  const ends = removedTurns.map((t) => normSha(t.endCommit));
  const complete = removedTurns.map((_, i) => Boolean(starts[i] && ends[i]));

  // 收集所有需要运行的 commit-to-commit diff 对（去重、跳过相同 SHA）
  const diffPairMap = new Map();
  const addDiffPair = (fromSha, toSha) => {
    if (!fromSha || !toSha || fromSha === toSha) return '';
    const key = fromSha + '\0' + toSha;
    if (!diffPairMap.has(key)) diffPairMap.set(key, { from: fromSha, to: toSha });
    return key;
  };

  const turnDiffKeys = new Array(k).fill('');
  const gapDiffKeys = new Array(k).fill('');
  for (let i = 0; i < k; i++) {
    if (complete[i]) turnDiffKeys[i] = addDiffPair(starts[i], ends[i]);
    if (i > 0 && ends[i - 1] && starts[i]) {
      gapDiffKeys[i] = addDiffPair(ends[i - 1], starts[i]);
    }
  }

  // 对缺开始或结束快照的轮，定位相邻可用快照（左锚点 → 右锚点 / WORKTREE）
  const incompleteRanges = [];
  for (let i = 0; i < k; i++) {
    if (complete[i]) continue;
    let leftAnchor = starts[i];
    if (!leftAnchor) {
      for (let j = i - 1; j >= 0; j--) {
        if (ends[j]) { leftAnchor = ends[j]; break; }
        if (starts[j]) { leftAnchor = starts[j]; break; }
      }
      if (!leftAnchor) leftAnchor = prevAnchor;
    }
    let rightAnchor = ends[i];
    if (!rightAnchor) {
      for (let j = i + 1; j < k; j++) {
        if (starts[j]) { rightAnchor = starts[j]; break; }
        if (ends[j]) { rightAnchor = ends[j]; break; }
      }
    }
    const diffKey = (leftAnchor && rightAnchor) ? addDiffPair(leftAnchor, rightAnchor) : '';
    incompleteRanges.push({
      index: i,
      turnN: Number(removedTurns[i].n),
      leftAnchor,
      rightAnchor, // '' 表示到当前工作区 WORKTREE
      diffKey,
      changedFiles: Array.isArray(removedTurns[i].changedFiles) ? removedTurns[i].changedFiles : [],
    });
  }

  // 并发跑所有 commit-to-commit diff（并发度 6）
  const scopeArgs = ctx.prefix ? ['--', ctx.prefix] : ['--'];
  const pairEntries = [...diffPairMap.entries()];
  const diffResults = new Map();
  await runPool(pairEntries, 6, async ([key, pair]) => {
    const buf = await git([
      '--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames',
      '--raw', '--no-abbrev', '-z',
      pair.from, pair.to, ...scopeArgs,
    ]);
    diffResults.set(key, parseRawDiffNoRenames(buf, ctx.prefix));
  });
  const getDiff = (key) => (key ? (diffResults.get(key) || new Map()) : new Map());

  // 缺快照且右侧直达工作区的情况，做只读工作区差异扫描（按 leftAnchor 缓存）
  const wtDiffCache = new Map();
  for (const r of incompleteRanges) {
    if (r.leftAnchor && !r.rightAnchor && !wtDiffCache.has(r.leftAnchor)) {
      wtDiffCache.set(r.leftAnchor, await diffCommitToWorktree(ctx, git, r.leftAnchor, { bin, env, onGitSpawn }));
    }
  }

  // 构造候选路径全集 U：只包含被截掉的轮里变过的文件（含不完整轮相邻可用快照之间的全部变化 + 其 changedFiles 兜底）
  const universe = new Set();
  for (let i = 0; i < k; i++) {
    for (const rel of getDiff(turnDiffKeys[i]).keys()) universe.add(rel);
  }
  const incompleteConflictByPath = new Map(); // rel -> turnN（最早或最晚不完整轮号）
  // 有快照差异作依据的路径；只出现在步骤记录 changedFiles 里的路径没有可靠归属，只能判冲突、不许强行退回
  const snapshotBacked = new Set(universe);
  for (const r of incompleteRanges) {
    const affected = new Set();
    if (r.diffKey) {
      for (const rel of getDiff(r.diffKey).keys()) { affected.add(rel); snapshotBacked.add(rel); }
    } else if (r.leftAnchor && !r.rightAnchor) {
      for (const rel of (wtDiffCache.get(r.leftAnchor) || [])) { affected.add(rel); snapshotBacked.add(rel); }
    }
    for (const cf of r.changedFiles) {
      for (const raw of [cf?.path, cf?.from]) {
        if (typeof raw === 'string' && raw) {
          try { affected.add(safeRelPath(raw)); } catch { /* 忽略非法路径 */ }
        }
      }
    }
    for (const rel of affected) {
      universe.add(rel);
      if (!incompleteConflictByPath.has(rel)) incompleteConflictByPath.set(rel, r.turnN);
    }
  }

  const allPaths = [...universe].sort();
  if (!allPaths.length) {
    return {
      isGit: true,
      canRevert: true,
      realRoot: ctx.realRoot,
      targetCommit: t1Start,
      items: [],
      conflicts: [],
      files: [],
      publicConflicts: [],
    };
  }

  // 收集重命名边（两端均在 U 中时连成无向图，任意一端冲突则整组冲突）
  const renameAdj = new Map();
  const addRenameEdge = (a, b) => {
    if (!a || !b || a === b || !universe.has(a) || !universe.has(b)) return;
    if (!renameAdj.has(a)) renameAdj.set(a, new Set());
    if (!renameAdj.has(b)) renameAdj.set(b, new Set());
    renameAdj.get(a).add(b);
    renameAdj.get(b).add(a);
  };
  for (const t of removedTurns) {
    for (const f of t.changedFiles || []) {
      if (f && typeof f.from === 'string' && typeof f.path === 'string' && f.from && f.path) {
        addRenameEdge(f.from, f.path);
      }
    }
  }
  for (const r of session?.trackedRenames || []) {
    if (r && typeof r.from === 'string' && typeof r.to === 'string') addRenameEdge(r.from, r.to);
  }
  for (let i = 0; i < k; i++) {
    const td = getDiff(turnDiffKeys[i]);
    const deletedByOid = new Map();
    const addedByOid = new Map();
    for (const [rel, ch] of td.entries()) {
      if (ch.dst.type === 'absent' && ch.src.type !== 'absent' && ch.src.oid) {
        const arr = deletedByOid.get(ch.src.oid) || [];
        arr.push(rel);
        deletedByOid.set(ch.src.oid, arr);
      } else if (ch.src.type === 'absent' && ch.dst.type !== 'absent' && ch.dst.oid) {
        const arr = addedByOid.get(ch.dst.oid) || [];
        arr.push(rel);
        addedByOid.set(ch.dst.oid, arr);
      }
    }
    for (const [oid, dels] of deletedByOid.entries()) {
      const adds = addedByOid.get(oid);
      if (!adds) continue;
      if (dels.length === 1 && adds.length === 1) {
        addRenameEdge(dels[0], adds[0]);
      } else if (dels.length * adds.length <= 16) {
        for (const d of dels) for (const a of adds) addRenameEdge(d, a);
      }
    }
  }
  // 一轮里既删了文件又加了文件，但没法可靠配对（比如改名同时改了内容、步骤记录里没有 from）：
  // 这一轮里没配上对的增删全部连成一组，任何一个冲突，整组都不动（宁可多拦，不能只撤一头）
  const guessedRenamePaths = new Set();
  for (let i = 0; i < k; i++) {
    const td = getDiff(turnDiffKeys[i]);
    const loose = [];
    let hasDel = false;
    let hasAdd = false;
    for (const [rel, ch] of td.entries()) {
      if (renameAdj.has(rel)) continue;
      if (ch.dst.type === 'absent' && ch.src.type !== 'absent') { loose.push(rel); hasDel = true; }
      else if (ch.src.type === 'absent' && ch.dst.type !== 'absent') { loose.push(rel); hasAdd = true; }
    }
    if (!hasDel || !hasAdd) continue;
    for (let j = 1; j < loose.length; j++) addRenameEdge(loose[0], loose[j]);
    for (const rel of loose) guessedRenamePaths.add(rel);
  }

  // 批量核对工作区状态与 .gitignore（1 次 hash-object + 1 次 check-ignore）
  // 跳过已判父目录软链接/不可读/非普通文件的路径，避免 git check-ignore 遇父目录软链接报 exit 128
  const wt = await inspectWorktreeStates(ctx, git, allPaths, { platformName, caseInsensitive });
  const existingPaths = allPaths.filter((p) => {
    if (wt.unsafeLinks.has(p) || wt.unreadable.has(p) || wt.caseAliases.has(p)) return false;
    const st = wt.states[p];
    return st && (st.type === 'file' || st.type === 'exec');
  });
  const ignoredSet = await findIgnoredExistingPaths(ctx, git, existingPaths);

  // 按顺序构造完整边序列（用于提取 S_1[p] 与 E_k[p] 及检查链接/子模块）
  const orderedEdges = [];
  for (let i = 0; i < k; i++) {
    if (i > 0 && gapDiffKeys[i]) {
      orderedEdges.push({ kind: 'gap', turnIdx: i, diff: getDiff(gapDiffKeys[i]) });
    }
    if (turnDiffKeys[i]) {
      orderedEdges.push({ kind: 'turn', turnIdx: i, diff: getDiff(turnDiffKeys[i]) });
    }
  }
  const hasAnyIncomplete = incompleteRanges.length > 0;
  const firstIncompleteIdx = hasAnyIncomplete ? incompleteRanges[0].index : k;
  const lastIncompleteIdx = hasAnyIncomplete ? incompleteRanges[incompleteRanges.length - 1].index : -1;

  // 逐文件按状态链判定
  const evalMap = new Map();
  const needT1Lookup = [];
  for (const rel of allPaths) {
    const workState = wt.states[rel] || { type: 'absent', oid: '' };
    let firstState = null;
    let firstEdgeTurnIdx = k;
    let lastState = null;
    let lastEdgeTurnIdx = -1;
    let sawSymlink = workState.type === 'symlink';
    let sawSubmodule = workState.type === 'submodule';
    let gapConflictWhy = '';

    for (const edge of orderedEdges) {
      const ch = edge.diff.get(rel);
      if (!ch) continue;
      if (ch.src.type === 'symlink' || ch.dst.type === 'symlink') sawSymlink = true;
      if (ch.src.type === 'submodule' || ch.dst.type === 'submodule') sawSubmodule = true;
      if (!firstState) {
        firstState = ch.src;
        firstEdgeTurnIdx = edge.turnIdx;
      }
      lastState = ch.dst;
      lastEdgeTurnIdx = edge.turnIdx;
    }
    // 也检查不完整轮相邻可用快照之间的差异是否出现软链接/子模块
    for (const r of incompleteRanges) {
      if (!r.diffKey) continue;
      const ch = getDiff(r.diffKey).get(rel);
      if (!ch) continue;
      if (ch.src.type === 'symlink' || ch.dst.type === 'symlink') sawSymlink = true;
      if (ch.src.type === 'submodule' || ch.dst.type === 'submodule') sawSubmodule = true;
    }

    // 倒序找最近一处两轮之间被改的间隔
    for (let i = k - 1; i >= 1; i--) {
      const gd = getDiff(gapDiffKeys[i]);
      if (gd.has(rel)) {
        gapConflictWhy = `第 ${removedTurns[i].n} 轮和第 ${removedTurns[i - 1].n} 轮之间被别处改过`;
        break;
      }
    }

    // 当不完整轮出现在首次变化之前，或没有完整边时，需查 T_1.startCommit 确认目标状态
    let targetState = (t1Start && firstState && firstEdgeTurnIdx <= firstIncompleteIdx && !incompleteConflictByPath.has(rel))
      ? firstState
      : null;
    if (t1Start && !targetState) needT1Lookup.push(rel);

    let how = 'restore';
    let why = '';
    let noOverwrite = false;

    if (wt.unreadable.has(rel)) {
      how = 'conflict'; why = wt.unreadable.get(rel); noOverwrite = true;
    } else if (wt.unsafeLinks.has(rel)) {
      how = 'conflict'; why = wt.unsafeLinks.get(rel); noOverwrite = true;
    } else if (wt.caseAliases.has(rel)) {
      how = 'conflict'; why = wt.caseAliases.get(rel); noOverwrite = true;
    } else if (sawSymlink) {
      how = 'conflict'; why = '符号链接不自动撤回'; noOverwrite = true;
    } else if (sawSubmodule) {
      how = 'conflict'; why = '子模块不自动撤回'; noOverwrite = true;
    } else if (workState.type === 'other') {
      how = 'conflict'; why = '目标路径不是普通文件'; noOverwrite = true;
    } else if (ignoredSet.has(rel)) {
      how = 'conflict'; why = '这个文件被忽略规则挡着，存不了底'; noOverwrite = true;
    } else if (!t1Start) {
      how = 'conflict'; why = `第 ${t1.n} 轮的快照不完整`; noOverwrite = true;
    } else if (incompleteConflictByPath.has(rel)) {
      how = 'conflict'; why = `第 ${incompleteConflictByPath.get(rel)} 轮的快照不完整`;
    } else if (!lastState || lastEdgeTurnIdx < lastIncompleteIdx && incompleteConflictByPath.has(rel)) {
      how = 'conflict'; why = `第 ${removedTurns[lastIncompleteIdx]?.n || t1.n} 轮的快照不完整`;
    } else if (!sameWorkState(workState, lastState)) {
      how = 'conflict'; why = '这一轮之后被别处改过';
    } else if (gapConflictWhy) {
      how = 'conflict'; why = gapConflictWhy;
    } else if (targetState && sameWorkState(workState, targetState)) {
      how = 'noop';
    }
    if (how === 'conflict' && !snapshotBacked.has(rel)) noOverwrite = true;

    evalMap.set(rel, {
      path: rel,
      how,
      why,
      noOverwrite,
      expectedState: workState,
      targetState,
      renameGroup: '',
    });
  }

  // 对尚未确定 T_1.startCommit 状态的冲突文件，一次批量 ls-tree 补齐目标状态（用于准确展示 st 与 overwrite）
  if (t1Start && needT1Lookup.length) {
    const t1Map = await lsTreeMap(ctx, git, t1Start, needT1Lookup);
    for (const rel of needT1Lookup) {
      const rec = evalMap.get(rel);
      if (!rec) continue;
      const st = t1Map.get(rel) || { type: 'absent', oid: '' };
      rec.targetState = st;
      if (st.type === 'symlink') {
        rec.how = 'conflict';
        rec.why = '符号链接不自动撤回';
        rec.noOverwrite = true;
      } else if (st.type === 'submodule') {
        rec.how = 'conflict';
        rec.why = '子模块不自动撤回';
        rec.noOverwrite = true;
      }
    }
  }

  // 重命名连通分量：任意一端冲突，同组全部冲突（并记录组号供执行阶段成对处理）
  const visitedRename = new Set();
  let groupSeq = 0;
  for (const startPath of renameAdj.keys()) {
    if (visitedRename.has(startPath)) continue;
    const comp = [];
    const queue = [startPath];
    visitedRename.add(startPath);
    while (queue.length) {
      const cur = queue.shift();
      comp.push(cur);
      for (const nxt of renameAdj.get(cur) || []) {
        if (!visitedRename.has(nxt)) {
          visitedRename.add(nxt);
          queue.push(nxt);
        }
      }
    }
    const gid = 'rg-' + (++groupSeq);
    let conflictedPeer = '';
    let groupNoOverwrite = false;
    for (const p of comp) {
      const rec = evalMap.get(p);
      if (!rec) continue;
      rec.renameGroup = gid;
      if (rec.how === 'conflict') {
        if (!conflictedPeer) conflictedPeer = p;
        if (rec.noOverwrite) groupNoOverwrite = true;
      }
    }
    if (conflictedPeer) {
      const guessed = comp.some((p) => guessedRenamePaths.has(p));
      for (const p of comp) {
        const rec = evalMap.get(p);
        if (!rec) continue;
        if (rec.how !== 'conflict') {
          rec.how = 'conflict';
          rec.why = guessed
            ? `同一轮里有删有加（可能是改名），${conflictedPeer} 有冲突，这几个一起不动`
            : `重命名的另一端 ${conflictedPeer} 存在冲突，两端均不动`;
        }
        if (groupNoOverwrite) rec.noOverwrite = true;
      }
    }
  }

  const items = [];
  const conflicts = [];
  for (const rel of allPaths) {
    const rec = evalMap.get(rel);
    if (!rec || rec.how === 'noop') continue;
    const st = displayStatusFor(rec.expectedState, rec.targetState);
    if (rec.how === 'restore') {
      items.push({
        path: rec.path,
        st,
        how: 'restore',
        expectedState: rec.expectedState,
        targetState: rec.targetState,
        ...(rec.renameGroup && { renameGroup: rec.renameGroup }),
      });
    } else {
      conflicts.push({
        path: rec.path,
        st,
        how: 'conflict',
        why: rec.why || '存在冲突，默认不动',
        ...(rec.noOverwrite && { noOverwrite: true }),
        expectedState: rec.expectedState,
        targetState: rec.targetState,
        ...(rec.renameGroup && { renameGroup: rec.renameGroup }),
      });
    }
  }

  const files = items.map((i) => ({
    path: redact(i.path),
    st: i.st,
    how: 'restore',
    ...(actions.isPrivatePath(i.path) && { private: true }),
  }));
  const publicConflicts = conflicts.map((c) => ({
    path: redact(c.path),
    st: c.st,
    how: 'conflict',
    why: c.why,
    ...(c.noOverwrite && { noOverwrite: true }),
    ...(actions.isPrivatePath(c.path) && { private: true }),
  }));

  return {
    isGit: true,
    canRevert: true,
    realRoot: ctx.realRoot,
    targetCommit: t1Start,
    items,
    conflicts,
    files,
    publicConflicts,
  };
}

async function previewRewind(root, session, targetTurnN, opts = {}) {
  const plan = await planRewind(root, session, targetTurnN, opts);
  return {
    isGit: plan.isGit,
    canRevert: plan.canRevert,
    ...(plan.hint && { hint: plan.hint }),
    files: plan.files,
    conflicts: plan.publicConflicts,
  };
}

// 解析单文件当前磁盘状态（执行阶段在写前 / 改名前 / 重试前 / 删前做零进程即时复核）
async function readDiskFileState(realRoot, rel, hashAlgo = 'sha1') {
  let pCheck;
  try {
    pCheck = await verifyStrictPath(realRoot, rel, { requireParentDirsOnly: true });
  } catch {
    return { ok: false, why: '读不了这个文件', state: { type: 'unreadable', oid: '' } };
  }
  if (!pCheck.ok) {
    return { ok: false, why: pCheck.why || '父目录状态异常', state: { type: 'other', oid: '' } };
  }
  if (!pCheck.parentsExist) {
    return { ok: true, state: { type: 'absent', oid: '' } };
  }
  let st;
  try {
    st = await lstatStrict(pCheck.full);
  } catch {
    return { ok: false, why: '读不了这个文件', state: { type: 'unreadable', oid: '' } };
  }
  if (!st) return { ok: true, state: { type: 'absent', oid: '' } };
  if (st.isSymbolicLink()) return { ok: true, state: { type: 'symlink', oid: '' } };
  if (!st.isFile()) return { ok: true, state: { type: 'other', oid: '' } };
  let buf;
  try {
    buf = await fsp.readFile(pCheck.full);
  } catch (e) {
    if (e && e.code === 'ENOENT') return { ok: true, state: { type: 'absent', oid: '' } };
    return { ok: false, why: '读不了这个文件', state: { type: 'unreadable', oid: '' } };
  }
  let stAfter;
  try {
    stAfter = await lstatStrict(pCheck.full);
  } catch {
    return { ok: false, why: '读不了这个文件', state: { type: 'unreadable', oid: '' } };
  }
  if (!stAfter || stAfter.isSymbolicLink() || !stAfter.isFile()) {
    return { ok: false, why: '文件在读取期间发生变化', state: { type: 'other', oid: '' } };
  }
  const type = process.platform === 'win32' ? 'file' : ((stAfter.mode & 0o111) ? 'exec' : 'file');
  return { ok: true, state: { type, oid: hashBlobBuffer(buf, hashAlgo) } };
}

// 替换文件用的权限：原文件在就沿用它的读写位，只按目标状态加减执行位（有读权限的那几类才给执行）；
// 新建文件按进程默认权限（受 umask 约束），和普通新建文件一样
async function replacementMode(full, wantExec) {
  let st = null;
  try { st = await lstatStrict(full); } catch { st = null; }
  let base;
  if (st && st.isFile()) {
    base = st.mode & 0o777;
  } else {
    let um = 0o022;
    try { um = process.umask(); } catch { /* 拿不到 umask 就按 022 */ }
    base = 0o666 & ~um;
  }
  return wantExec ? (base | ((base & 0o444) >> 2)) : (base & ~0o111);
}

// 逐文件安全落盘（绝不先删旧文件再改名；写前 / 改名前 / Windows 重试前 / 删前逐次核对状态）
async function writeOrDeleteChecked(realRoot, item, blobBuf, hashAlgo, { platformName = process.platform } = {}) {
  const clean = safeRelPath(item.path);
  const full = path.resolve(realRoot, clean);
  if (!isInsideCanonical(full, realRoot) || sameRealPath(full, realRoot)) {
    throw fault(403, '路径超出项目目录');
  }
  const c1 = await readDiskFileState(realRoot, clean, hashAlgo);
  if (!c1.ok) return { written: false, keptWhy: c1.why || '读不了这个文件' };
  if (!sameWorkState(c1.state, item.expectedState)) {
    return { written: false, keptWhy: '刚被别处改过' };
  }

  if (item.targetState.type === 'absent') {
    const c2 = await readDiskFileState(realRoot, clean, hashAlgo);
    if (!c2.ok) return { written: false, keptWhy: c2.why || '读不了这个文件' };
    if (!sameWorkState(c2.state, item.expectedState)) {
      return { written: false, keptWhy: '刚被别处改过' };
    }
    if (c2.state.type === 'absent') {
      return { written: false, keptWhy: '刚被别处改过' };
    }
    await fsp.unlink(full);
    return { written: true, action: 'deleted', beforeState: item.expectedState, afterState: item.targetState };
  }

  await ensureRealParentDirs(realRoot, clean);
  const dir = path.dirname(full);
  const tmp = path.join(dir, `.vpsc-rw-${process.pid}-${crypto.randomUUID().slice(0, 12)}.tmp`);
  const mode = await replacementMode(full, item.targetState.type === 'exec');
  let renamed = false;
  try {
    // 临时文件先只给自己读写，写完再按原文件权限（只调执行位）放开，替换后不会比原来更宽
    const fh = await fsp.open(tmp, 'wx', 0o600);
    try {
      await fh.writeFile(blobBuf);
      if (process.platform !== 'win32') await fh.chmod(mode);
    } finally {
      await fh.close();
    }
    const maxAttempts = 3;
    for (let attempt = 0; ; attempt++) {
      if (attempt > 0) await sleepMs(20 * attempt);
      const curCheck = await readDiskFileState(realRoot, clean, hashAlgo);
      if (!curCheck.ok) return { written: false, keptWhy: curCheck.why || '读不了这个文件' };
      if (!sameWorkState(curCheck.state, item.expectedState)) {
        return { written: false, keptWhy: '刚被别处改过' };
      }
      try {
        await fsp.rename(tmp, full);
        renamed = true;
        break;
      } catch (e) {
        const retryable = Boolean(e && (
          e.code === 'EBUSY' || (platformName === 'win32' && (e.code === 'EPERM' || e.code === 'EACCES'))
        ));
        if (!retryable || attempt + 1 >= maxAttempts) throw e;
      }
    }
  } finally {
    if (!renamed) await fsp.rm(tmp, { force: true }).catch(() => { /* 临时文件已清理 */ });
  }
  return { written: true, action: 'restored', beforeState: item.expectedState, afterState: item.targetState };
}

// 中途失败回滚：只把「当前状态仍等于本次写下的状态」的文件退回存底，退不回去的如实列出
async function rollbackTouchedFromCommit(ctx, git, undoCommit, touched, hashAlgo, { platformName = process.platform } = {}) {
  const restored = [];
  const skipped = [];
  const failed = [];
  if (!touched.length) {
    return { rollback: { ok: true, restored, skipped, failed }, unrolled: [] };
  }
  const neededOids = touched
    .filter((t) => t.beforeState && t.beforeState.type !== 'absent' && t.beforeState.oid)
    .map((t) => t.beforeState.oid);
  let blobs = new Map();
  let blobErr = null;
  if (neededOids.length) {
    try {
      blobs = await catFileBlobsBatch(git, neededOids, hashAlgo);
    } catch (e) {
      blobErr = e;
    }
  }
  const restoredSet = new Set();
  for (let i = touched.length - 1; i >= 0; i--) {
    const entry = touched[i];
    if (blobErr && entry.beforeState.type !== 'absent') {
      failed.push({ path: entry.path, why: blobErr.message || '读取存底对象失败' });
      continue;
    }
    try {
      const rbItem = {
        path: entry.path,
        expectedState: entry.afterState,
        targetState: entry.beforeState,
      };
      const buf = entry.beforeState.type !== 'absent' ? blobs.get(entry.beforeState.oid) : null;
      if (entry.beforeState.type !== 'absent' && !buf) {
        failed.push({ path: entry.path, why: '存底中缺少该文件内容' });
        continue;
      }
      const res = await writeOrDeleteChecked(ctx.realRoot, rbItem, buf, hashAlgo, { platformName });
      if (res.written) {
        restored.push(entry.path);
        restoredSet.add(entry.path);
      } else {
        skipped.push({ path: entry.path, why: res.keptWhy === '刚被别处改过' ? '回滚前已被别处改过' : (res.keptWhy || '回滚跳过') });
      }
    } catch (e) {
      failed.push({ path: entry.path, why: e?.message || '回滚写入失败' });
    }
  }
  const unrolled = touched.filter((t) => !restoredSet.has(t.path));
  return {
    rollback: { ok: failed.length === 0 && skipped.length === 0, restored, skipped, failed },
    unrolled,
  };
}

// 阶段 1（本机与节点共用）：算计划 + 解析 overwrite + 拍临时存底并逐项核对存底完整（零工作区写入）
async function prepareRewind(root, session, targetTurnN, {
  sessionId,
  overwrite = [],
  bin = 'git',
  env,
  platformName = process.platform,
  caseInsensitive = (platformName === 'win32' || platformName === 'darwin'),
  onGitSpawn = null,
} = {}) {
  return withDirLock(root, async () => {
    const plan = await planRewind(root, session, targetTurnN, { bin, env, platformName, caseInsensitive, onGitSpawn });
    if (!plan.isGit) throw fault(400, plan.hint || '不是 git 仓库，git init 后才能撤销');
    if (!plan.canRevert) throw fault(409, plan.hint || '没有可回退的快照');

    const overwriteSet = new Set(Array.isArray(overwrite) ? overwrite.filter((p) => typeof p === 'string' && p) : []);
    if (overwriteSet.size > MAX_REWIND_FILES) throw fault(400, `强行退回清单超过上限（最多 ${MAX_REWIND_FILES} 个文件）`);

    // 统计重命名组：强行退回重命名时必须整组全部勾选且全部可覆盖
    const groupMembers = new Map();
    for (const c of plan.conflicts) {
      if (c.renameGroup) {
        const arr = groupMembers.get(c.renameGroup) || [];
        arr.push(c);
        groupMembers.set(c.renameGroup, arr);
      }
    }

    const execItems = [...plan.items];
    const kept = [];
    for (const c of plan.conflicts) {
      if (!overwriteSet.has(c.path)) {
        kept.push({ path: c.path, why: c.why });
        continue;
      }
      if (c.noOverwrite || !isRestorableState(c.expectedState) || !isRestorableState(c.targetState)) {
        kept.push({ path: c.path, why: c.why });
        continue;
      }
      if (c.renameGroup) {
        const members = groupMembers.get(c.renameGroup) || [];
        const allAllowed = members.every((m) => overwriteSet.has(m.path) && !m.noOverwrite && isRestorableState(m.expectedState) && isRestorableState(m.targetState));
        if (!allAllowed) {
          kept.push({ path: c.path, why: '重命名文件必须两端一起强行退回' });
          continue;
        }
      }
      if (sameWorkState(c.expectedState, c.targetState)) {
        continue;
      }
      execItems.push({
        path: c.path,
        st: c.st,
        how: 'restore',
        expectedState: c.expectedState,
        targetState: c.targetState,
        ...(c.renameGroup && { renameGroup: c.renameGroup }),
      });
    }

    if (execItems.length > MAX_REWIND_FILES) {
      throw fault(400, `本次需撤回 ${execItems.length} 个文件，超过单次安全上限（${MAX_REWIND_FILES} 个）`);
    }

    if (!execItems.length) {
      return {
        ok: true,
        action: 'rewind-prepare',
        realCwd: plan.realRoot,
        targetCommit: plan.targetCommit,
        undoCommit: '',
        tempTag: '',
        items: [],
        kept,
      };
    }

    const sid = String(sessionId || session?.id || '');
    if (!SESSION_ID_RE.test(sid)) throw fault(400, '会话号无效');
    const tempTag = 'undo-tmp-' + crypto.randomUUID().replace(/-/g, '').slice(0, 12);
    const snap = await takeSnapshot(plan.realRoot, sid, tempTag, {
      message: 'rewind undo backup',
      verifyPaths: execItems.map((i) => i.path),
      bin,
      env,
      onGitSpawn,
    });
    if (!snap.isGit || !snap.commit || !SHA_RE.test(snap.commit)) {
      throw fault(500, '撤回前拍存底失败，未改动任何文件');
    }

    // 核对存底提交里是否完整包含计划中每一个要动的文件
    const ctx = await resolveGitRoot(plan.realRoot, { bin, env, onGitSpawn });
    const git = makeGit(ctx.gitTop, { bin, env, onGitSpawn });
    const undoTree = await lsTreeMap(ctx, git, snap.commit);
    for (const item of execItems) {
      const backed = undoTree.get(item.path) || { type: 'absent', oid: '' };
      if (!sameWorkState(item.expectedState, backed)) {
        await discardTempRef(plan.realRoot, sid, tempTag, snap.commit, { bin, env });
        throw fault(409, `存底未能记录 ${item.path} 的当前内容，已取消撤回，未改动任何文件`);
      }
    }

    return {
      ok: true,
      action: 'rewind-prepare',
      realCwd: plan.realRoot,
      targetCommit: plan.targetCommit,
      undoCommit: snap.commit.toLowerCase(),
      tempTag,
      items: execItems.map((i) => ({
        path: i.path,
        expectedState: i.expectedState,
        targetState: i.targetState,
        ...(i.renameGroup && { renameGroup: i.renameGroup }),
      })),
      kept,
    };
  });
}

// 阶段 2（本机与节点共用，节点无台账）：按既定计划逐文件落盘，失败自动回滚
async function applyPreparedRewind(root, {
  targetCommit = '',
  undoCommit = '',
  tempTag = '',
  realCwd = '',
  items = [],
  bin = 'git',
  env,
  platformName = process.platform,
  onGitSpawn = null,
} = {}) {
  return withDirLock(root, async () => {
    const ctx = await resolveGitRoot(root, { bin, env, onGitSpawn });
    if (!ctx.isGit) throw fault(400, '不是 git 仓库，git init 后才能撤销');
    if (realCwd && !sameRealPath(realCwd, ctx.realRoot)) {
      throw fault(409, '工作目录与撤回计划不符，未改动任何文件');
    }
    if (!Array.isArray(items) || items.length > MAX_REWIND_FILES) {
      throw fault(400, `撤回计划清单无效或超过上限（${MAX_REWIND_FILES}）`);
    }
    if (!items.length) {
      return {
        ok: true,
        action: 'rewind-apply',
        undoCommit: '',
        tempTag: '',
        realCwd: ctx.realRoot,
        files: [],
        kept: [],
        after: Object.create(null),
        before: Object.create(null),
      };
    }
    if (!SHA_RE.test(undoCommit)) throw fault(400, '存底提交号无效');
    if (targetCommit && !SHA_RE.test(targetCommit)) throw fault(400, '目标提交号无效');

    const seenPaths = new Set();
    const cleanItems = [];
    for (const raw of items) {
      if (!raw || typeof raw !== 'object') throw fault(400, '计划项无效');
      const p = safeRelPath(raw.path);
      if (seenPaths.has(p)) throw fault(400, '计划中存在重复路径：' + p);
      seenPaths.add(p);
      if (!isValidState(raw.expectedState) || !isRestorableState(raw.expectedState) ||
          !isValidState(raw.targetState) || !isRestorableState(raw.targetState)) {
        throw fault(400, '计划项状态无效：' + p);
      }
      cleanItems.push({
        path: p,
        expectedState: raw.expectedState,
        targetState: raw.targetState,
        ...(typeof raw.renameGroup === 'string' && raw.renameGroup && { renameGroup: raw.renameGroup }),
      });
    }

    const git = makeGit(ctx.gitTop, { bin, env, onGitSpawn });
    const hashAlgo = hashAlgoFromSha(undoCommit);
    const valid = await batchCheckCommits(git, [undoCommit, ...(targetCommit ? [targetCommit] : [])]);
    if (!valid.has(undoCommit.toLowerCase())) throw fault(409, '存底提交不存在，未改动任何文件');

    const neededOids = cleanItems
      .filter((i) => i.targetState.type !== 'absent')
      .map((i) => i.targetState.oid);
    const targetBlobs = await catFileBlobsBatch(git, neededOids, hashAlgo);

    // 将重命名组打包成原子执行单元，其他文件逐条执行
    const units = [];
    const grouped = new Map();
    for (const item of cleanItems) {
      if (item.renameGroup) {
        if (!grouped.has(item.renameGroup)) {
          const arr = [];
          grouped.set(item.renameGroup, arr);
          units.push({ kind: 'rename', members: arr });
        }
        grouped.get(item.renameGroup).push(item);
      } else {
        units.push({ kind: 'single', item });
      }
    }

    const touched = [];
    const kept = [];
    try {
      for (const unit of units) {
        if (unit.kind === 'single') {
          const item = unit.item;
          const buf = item.targetState.type !== 'absent' ? targetBlobs.get(item.targetState.oid) : null;
          const res = await writeOrDeleteChecked(ctx.realRoot, item, buf, hashAlgo, { platformName });
          if (res.written) {
            touched.push({ path: item.path, action: res.action, beforeState: res.beforeState, afterState: res.afterState });
          } else {
            kept.push({ path: item.path, why: res.keptWhy || '刚被别处改过' });
          }
        } else {
          // 重命名组：先复核整组状态；先写恢复项再删旧项，若后一端刚被改过则回滚前一端、整组进 kept
          const members = [...unit.members].sort((a, b) => (a.targetState.type === 'absent' ? 1 : 0) - (b.targetState.type === 'absent' ? 1 : 0));
          let preFailedWhy = '';
          for (const m of members) {
            const c = await readDiskFileState(ctx.realRoot, m.path, hashAlgo);
            if (!c.ok || !sameWorkState(c.state, m.expectedState)) {
              preFailedWhy = c.ok ? '刚被别处改过' : (c.why || '读不了这个文件');
              break;
            }
          }
          if (preFailedWhy) {
            for (const m of members) kept.push({ path: m.path, why: preFailedWhy });
            continue;
          }
          const groupTouched = [];
          let groupSkippedWhy = '';
          for (const m of members) {
            const buf = m.targetState.type !== 'absent' ? targetBlobs.get(m.targetState.oid) : null;
            const res = await writeOrDeleteChecked(ctx.realRoot, m, buf, hashAlgo, { platformName });
            if (res.written) {
              const rec = { path: m.path, action: res.action, beforeState: res.beforeState, afterState: res.afterState };
              groupTouched.push(rec);
              touched.push(rec);
            } else {
              groupSkippedWhy = res.keptWhy || '刚被别处改过';
              break;
            }
          }
          if (groupSkippedWhy) {
            // 回滚本组已写的一端
            if (groupTouched.length) {
              const rb = await rollbackTouchedFromCommit(ctx, git, undoCommit, groupTouched, hashAlgo, { platformName });
              if (!rb.rollback.ok) {
                throw fault(500, '重命名另一端刚被改过，且已写一端回滚未完全成功');
              }
              const gtSet = new Set(groupTouched.map((g) => g.path));
              for (let idx = touched.length - 1; idx >= 0; idx--) {
                if (gtSet.has(touched[idx].path)) touched.splice(idx, 1);
              }
            }
            for (const m of members) kept.push({ path: m.path, why: groupSkippedWhy });
          }
        }
      }
    } catch (writeErr) {
      const { rollback, unrolled } = await rollbackTouchedFromCommit(ctx, git, undoCommit, touched, hashAlgo, { platformName });
      const unrolledFiles = unrolled.map((u) => ({
        path: u.path,
        beforeState: u.beforeState,
        afterState: u.afterState,
      }));
      throw fault(writeErr?.status || 500, writeErr?.message || '撤回写入文件失败', {
        rollback,
        unrolledFiles,
        undoCommit: undoCommit.toLowerCase(),
        tempTag,
        realCwd: ctx.realRoot,
      });
    }

    const after = Object.create(null);
    const before = Object.create(null);
    for (const t of touched) {
      Object.defineProperty(after, t.path, { value: t.afterState, enumerable: true, writable: true, configurable: true });
      Object.defineProperty(before, t.path, { value: t.beforeState, enumerable: true, writable: true, configurable: true });
    }
    return {
      ok: true,
      action: 'rewind-apply',
      undoCommit: undoCommit.toLowerCase(),
      tempTag,
      realCwd: ctx.realRoot,
      files: touched.map((t) => ({
        path: t.path,
        action: t.action,
        beforeState: t.beforeState,
        afterState: t.afterState,
      })),
      kept,
      after,
      before,
    };
  });
}

// 本机一步撤回（在同一把目录锁内完成 prepare + apply）
async function executeRewind(root, session, targetTurnN, opts = {}) {
  return withDirLock(root, async () => {
    const prep = await prepareRewind(root, session, targetTurnN, opts);
    if (!prep.items.length) {
      return {
        ok: true,
        realCwd: prep.realCwd,
        undoCommit: '',
        tempTag: '',
        files: [],
        kept: prep.kept,
        after: Object.create(null),
        before: Object.create(null),
      };
    }
    const res = await applyPreparedRewind(prep.realCwd, {
      targetCommit: prep.targetCommit,
      undoCommit: prep.undoCommit,
      tempTag: prep.tempTag,
      realCwd: prep.realCwd,
      items: prep.items,
      bin: opts.bin,
      env: opts.env,
      platformName: opts.platformName,
      onGitSpawn: opts.onGitSpawn,
    });
    return {
      ...res,
      kept: [...prep.kept, ...res.kept],
    };
  });
}

// 找回上次撤回前的文件（只恢复当前状态仍等于那次撤回写下状态的文件，其余进 kept）
async function undoRewind(root, undoRecord, {
  sessionId,
  bin = 'git',
  env,
  platformName = process.platform,
  onGitSpawn = null,
} = {}) {
  return withDirLock(root, async () => {
    const ctx = await resolveGitRoot(root, { bin, env, onGitSpawn });
    if (!ctx.isGit) throw fault(400, '不是 git 仓库，无法找回');
    if (!undoRecord || typeof undoRecord !== 'object' || Array.isArray(undoRecord)) {
      throw fault(409, '没有可找回的撤回存底');
    }
    const sid = String(sessionId || '');
    if (!SESSION_ID_RE.test(sid) || typeof undoRecord.sessionId !== 'string' || undoRecord.sessionId !== sid) {
      throw fault(409, '存底记录缺少会话归属信息或会话号不匹配，不能自动找回');
    }
    if (typeof undoRecord.realCwd !== 'string' || !undoRecord.realCwd || !sameRealPath(undoRecord.realCwd, ctx.realRoot)) {
      throw fault(409, '存底记录缺少目录归属信息或工作目录不匹配，不能自动找回');
    }
    if (typeof undoRecord.commit !== 'string' || !SHA_RE.test(undoRecord.commit)) {
      throw fault(409, '存底提交号无效，不能自动找回');
    }
    if (!Array.isArray(undoRecord.files) || undoRecord.files.length > MAX_REWIND_FILES) {
      throw fault(400, '存底文件清单无效或超过上限');
    }
    if (!undoRecord.after || typeof undoRecord.after !== 'object' || Array.isArray(undoRecord.after)) {
      throw fault(409, '存底缺少撤回后的文件状态记录，不能自动找回');
    }
    const afterMap = toNullProtoRecord(undoRecord.after);
    const beforeMap = undoRecord.before && typeof undoRecord.before === 'object' && !Array.isArray(undoRecord.before)
      ? toNullProtoRecord(undoRecord.before)
      : null;

    const git = makeGit(ctx.gitTop, { bin, env, onGitSpawn });
    const undoCommit = undoRecord.commit.toLowerCase();
    const hashAlgo = hashAlgoFromSha(undoCommit);
    const valid = await batchCheckCommits(git, [undoCommit]);
    if (!valid.has(undoCommit)) throw fault(409, '存底快照已不存在，无法找回');

    const cleanPaths = [];
    const seen = new Set();
    for (const raw of undoRecord.files) {
      const p = safeRelPath(raw);
      if (seen.has(p)) continue;
      seen.add(p);
      cleanPaths.push(p);
    }
    if (!cleanPaths.length) {
      return { ok: true, action: 'rewind-undo', realCwd: ctx.realRoot, files: [], kept: [] };
    }

    const undoTree = await lsTreeMap(ctx, git, undoCommit, cleanPaths);
    const wt = await inspectWorktreeStates(ctx, git, cleanPaths, { platformName });
    const execItems = [];
    const kept = [];

    for (const p of cleanPaths) {
      if (!hasOwnRec(afterMap, p) || !isValidState(afterMap[p]) || !isRestorableState(afterMap[p])) {
        kept.push({ path: p, why: '存底缺少该文件的撤回后指纹，未改动' });
        continue;
      }
      if (wt.unreadable.has(p)) {
        kept.push({ path: p, why: wt.unreadable.get(p) });
        continue;
      }
      if (wt.unsafeLinks.has(p)) {
        kept.push({ path: p, why: wt.unsafeLinks.get(p) });
        continue;
      }
      if (wt.caseAliases.has(p)) {
        kept.push({ path: p, why: wt.caseAliases.get(p) });
        continue;
      }
      const curState = wt.states[p] || { type: 'absent', oid: '' };
      if (!sameWorkState(curState, afterMap[p])) {
        kept.push({ path: p, why: '撤回后又被别处改过' });
        continue;
      }
      const targetState = undoTree.get(p) || { type: 'absent', oid: '' };
      if (beforeMap && hasOwnRec(beforeMap, p) && isValidState(beforeMap[p])) {
        if (!sameWorkState(beforeMap[p], targetState)) {
          kept.push({ path: p, why: '存底内容与记录不符，未改动' });
          continue;
        }
      }
      if (!isRestorableState(targetState)) {
        kept.push({ path: p, why: '存底中的该项不是普通文件，未改动' });
        continue;
      }
      execItems.push({ path: p, expectedState: afterMap[p], targetState });
    }

    if (!execItems.length) {
      return { ok: true, action: 'rewind-undo', realCwd: ctx.realRoot, files: [], kept };
    }

    // 落盘前拍严格临时存底并逐项验证，保证找回中途失败也能完整回滚
    const preTag = 'pre-undo-' + crypto.randomUUID().replace(/-/g, '').slice(0, 12);
    const preSnap = await takeSnapshot(ctx.realRoot, sid, preTag, {
      message: 'pre-undo backup',
      verifyPaths: execItems.map((i) => i.path),
      bin,
      env,
      onGitSpawn,
    });
    if (!preSnap.isGit || !preSnap.commit || !SHA_RE.test(preSnap.commit)) {
      throw fault(500, '找回前拍保护存底失败，未改动任何文件');
    }
    const preCommit = preSnap.commit.toLowerCase();
    const preTree = await lsTreeMap(ctx, git, preCommit, execItems.map((i) => i.path));
    for (const item of execItems) {
      const backed = preTree.get(item.path) || { type: 'absent', oid: '' };
      if (!sameWorkState(item.expectedState, backed)) {
        await discardTempRef(ctx.realRoot, sid, preTag, preCommit, { bin, env });
        throw fault(409, `保护存底未能记录 ${item.path}，已取消找回，未改动任何文件`);
      }
    }

    const neededOids = execItems.filter((i) => i.targetState.type !== 'absent').map((i) => i.targetState.oid);
    const targetBlobs = await catFileBlobsBatch(git, neededOids, hashAlgo);
    const touched = [];
    try {
      for (const item of execItems) {
        const buf = item.targetState.type !== 'absent' ? targetBlobs.get(item.targetState.oid) : null;
        const res = await writeOrDeleteChecked(ctx.realRoot, item, buf, hashAlgo, { platformName });
        if (res.written) {
          touched.push({ path: item.path, action: res.action, beforeState: res.beforeState, afterState: res.afterState });
        } else {
          kept.push({ path: item.path, why: res.keptWhy === '刚被别处改过' ? '撤回后又被别处改过' : (res.keptWhy || '未改动') });
        }
      }
    } catch (writeErr) {
      const { rollback } = await rollbackTouchedFromCommit(ctx, git, preCommit, touched, hashAlgo, { platformName });
      if (rollback.ok) {
        await discardTempRef(ctx.realRoot, sid, preTag, preCommit, { bin, env });
      }
      throw fault(writeErr?.status || 500, writeErr?.message || '找回文件写入失败', { rollback });
    }
    await discardTempRef(ctx.realRoot, sid, preTag, preCommit, { bin, env });
    return {
      ok: true,
      action: 'rewind-undo',
      realCwd: ctx.realRoot,
      files: touched.map((t) => ({ path: t.path, action: t.action })),
      kept,
    };
  });
}

// 节点核对专用：只读汇报指定路径当前磁盘状态（在目录锁内执行，自动等待正在收尾的写入完成）
async function inspectPaths(root, paths, {
  realCwd = '',
  bin = 'git',
  env,
  platformName = process.platform,
  onGitSpawn = null,
} = {}) {
  return withDirLock(root, async () => {
    const ctx = await resolveGitRoot(root, { bin, env, onGitSpawn });
    if (!ctx.isGit) throw fault(400, '不是 git 仓库');
    if (realCwd && !sameRealPath(realCwd, ctx.realRoot)) {
      throw fault(409, '工作目录与核对计划不符');
    }
    if (!Array.isArray(paths) || paths.length > MAX_REWIND_FILES) {
      throw fault(400, '核对路径清单无效或超过上限');
    }
    const clean = [];
    const seen = new Set();
    for (const raw of paths) {
      const p = safeRelPath(raw);
      if (seen.has(p)) continue;
      seen.add(p);
      clean.push(p);
    }
    const git = makeGit(ctx.gitTop, { bin, env, onGitSpawn });
    const { states } = await inspectWorktreeStates(ctx, git, clean, { platformName });
    return {
      ok: true,
      action: 'rewind-inspect',
      realCwd: ctx.realRoot,
      states,
    };
  });
}

// 控制面保存会话失败时调用：按存底提交回滚本次写入的文件（只回滚当前状态仍等于本次写下状态的文件）
async function rollbackRewindFiles(root, undoCommit, filesWithStates, { bin = 'git', env, platformName = process.platform } = {}) {
  return withDirLock(root, async () => {
    const ctx = await resolveGitRoot(root, { bin, env });
    if (!ctx.isGit) {
      return {
        rollback: { ok: false, restored: [], skipped: [], failed: filesWithStates.map((f) => ({ path: f.path, why: '工作目录不是 git 仓库' })) },
        unrolled: filesWithStates,
      };
    }
    const git = makeGit(ctx.gitTop, { bin, env });
    const hashAlgo = hashAlgoFromSha(undoCommit);
    return rollbackTouchedFromCommit(ctx, git, undoCommit, filesWithStates, hashAlgo, { platformName });
  });
}

module.exports = {
  CODE_REF_PREFIX,
  MAX_REWIND_FILES,
  HEX40_RE,
  SHA_RE,
  makeGit,
  decodeRelPath,
  safeRelPath,
  assertPathInside,
  resolveGitRoot,
  isGitRepo,
  snapshotTree,
  takeSnapshot,
  promoteUndoRef,
  discardTempRef,
  cleanupSessionRefs,
  cleanupTurnRefs,
  diffBetween,
  readSessionView,
  visibleCodeView,
  restoreToCommit,
  previewRestore,
  revertTurn,
  revertFile,
  listSessionFiles,
  readSessionFile,
  buildFileTree,
  sessionTrackedFiles,
  lstatStrict,
  sameRealPath,
  isInsideCanonical,
  withDirLock,
  dirLockKey,
  toNullProtoRecord,
  isValidState,
  isRestorableState,
  sameWorkState,
  planRewind,
  previewRewind,
  prepareRewind,
  applyPreparedRewind,
  executeRewind,
  undoRewind,
  inspectPaths,
  rollbackTouchedFromCommit,
  rollbackRewindFiles,
};
