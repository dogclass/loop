'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const exec = require('node:util').promisify(execFile);
const platform = require('./platform/index.js');
const { privateOutput, redactStyle } = require('./flow-private-output.js');
const sandbox = require('./sandbox.js');

const FILE_LIST_DEFAULT = 50;
const FILE_LIST_MAX = 200;
const FILE_TOTAL_CAP = 20000;
const FILE_CACHE_TTL = 30000;

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', 'out', '.venv', '__pycache__']);
const PRIVATE_DIR_RE = /^(?:\.ssh|\.gnupg|\.aws|\.kube|\.codex(?:-[\w-]+)?|\.claude(?:-[\w-]+)?|\.agy-homes|\.credentials|credentials|secrets)$/i;
const PRIVATE_FILE_RE = /^(?:\.env(?:$|[._-].*)|.*\.pem|.*\.key|.*\.p12|.*\.pfx|id_(?:rsa|ed25519|ecdsa|dsa).*|\.credentials\.json|\.netrc|\.npmrc|\.pypirc)$/i;
const TERMINAL_STATUS = new Set(['done', 'applied', 'awaiting', 'rejected', 'failed', 'cancelled', 'conflict', 'batched']);

const fault = (status, message, extra) => Object.assign(new Error(message), { status, ...extra });

function clampLimit(limit) {
  if (limit === undefined || limit === null || limit === '') return FILE_LIST_DEFAULT;
  const n = Math.trunc(Number(limit));
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(FILE_LIST_MAX, n);
}

function normalizeRelPath(raw) {
  if (typeof raw !== 'string' || !raw || raw.includes('\0')) return '';
  const p = raw.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
  if (!p || /^[A-Za-z]:/.test(p)) return '';
  const parts = p.split('/');
  if (parts.some(seg => !seg || seg === '.' || seg === '..' || /^\.git$/i.test(seg))) return '';
  return p;
}

function isPrivatePath(relPath) {
  const norm = normalizeRelPath(relPath);
  if (!norm) return true;
  if (privateOutput(norm)) return true;
  const parts = norm.split('/');
  const base = parts[parts.length - 1];
  if (PRIVATE_FILE_RE.test(base) || /^\.env/i.test(base)) return true;
  for (let i = 0; i < parts.length - 1; i++) {
    if (PRIVATE_DIR_RE.test(parts[i])) return true;
  }
  return false;
}

// <目录|节点:项目> 解析：兼容 node:worker/demo、worker:demo，且不把 Windows 盘符路径（D:\repo、C:/repo）误判成节点。
function parseTarget(raw) {
  if (typeof raw !== 'string') return {};
  const s = raw.trim();
  if (!s) return {};
  const prefixed = /^node:([\w.-]{1,40})\/([\w.-]{1,40})$/.exec(s);
  if (prefixed) return { node: prefixed[1], project: prefixed[2] };
  if (/^[A-Za-z]:(?:[\\/]|$)/.test(s) || s.includes('/') || s.includes('\\') || s.startsWith('~') || s === '.' || s === '..') {
    return { cwd: s };
  }
  const pair = /^([\w.-]{1,40}):([\w.-]{1,40})$/.exec(s);
  if (pair && pair[1] !== 'vps') return { node: pair[1], project: pair[2] };
  return { cwd: s };
}

function isSubsequence(needle, hay) {
  let j = 0;
  for (let i = 0; i < hay.length && j < needle.length; i++) {
    if (hay[i] === needle[j]) j++;
  }
  return j === needle.length;
}

function matchRank(relPath, query) {
  const lp = relPath.toLowerCase();
  const segments = lp.split('/');
  const base = segments[segments.length - 1];
  if (base === query || lp === query) return 0;
  if (base.startsWith(query)) return 1;
  if (segments.some(seg => seg.startsWith(query)) || lp.startsWith(query) || lp.includes('/' + query)) return 2;
  if (lp.includes(query)) return 3;
  if (isSubsequence(query, lp)) return 4;
  return -1;
}

// 模糊排序：
// q 空 = 最近修改优先（git 最近 200 个改动文件排前；非 git 按 mtime 降序）
// q 非空 = 文件名完全一致 0 > 文件名前缀 1 > 路径分段前缀 2 > 路径包含 3 > 子序列 4；有 rank < 4 时滤掉 rank 4；同 rank 路径短的在前。
function rankFiles(items, q = '', options = {}) {
  const query = String(q || '').trim().replace(/\\/g, '/').toLowerCase();
  const recentOrder = new Map();
  if (Array.isArray(options.recent)) {
    for (let i = 0; i < options.recent.length && recentOrder.size < 200; i++) {
      const p = normalizeRelPath(options.recent[i]);
      if (p && !recentOrder.has(p)) recentOrder.set(p, recentOrder.size);
    }
  }
  const mtimeOf = item => {
    if (typeof item === 'object' && item && Number.isFinite(item.mtime)) return item.mtime;
    const p = typeof item === 'string' ? item : item?.path;
    if (options.mtimes instanceof Map) return options.mtimes.get(p) ?? 0;
    if (options.mtimes && typeof options.mtimes === 'object') return Number(options.mtimes[p]) || 0;
    return 0;
  };
  const entries = [];
  for (const raw of items || []) {
    const p = normalizeRelPath(typeof raw === 'string' ? raw : raw?.path);
    if (!p) continue;
    entries.push({ path: p, mtime: mtimeOf(raw), rec: recentOrder.has(p) ? recentOrder.get(p) : Infinity });
  }
  if (!query) {
    entries.sort((a, b) =>
      (a.rec !== b.rec ? (a.rec < b.rec ? -1 : 1) : 0) ||
      (b.mtime - a.mtime) ||
      (a.path.length - b.path.length) ||
      (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
    );
    return entries.map(e => ({ path: e.path, score: 0 }));
  }
  let matched = [];
  let hasBetterThan4 = false;
  for (const e of entries) {
    const rank = matchRank(e.path, query);
    if (rank < 0) continue;
    if (rank < 4) hasBetterThan4 = true;
    matched.push({ ...e, score: rank });
  }
  if (hasBetterThan4) matched = matched.filter(m => m.score < 4);
  matched.sort((a, b) =>
    (a.score - b.score) ||
    (a.path.length - b.path.length) ||
    (a.rec !== b.rec ? (a.rec < b.rec ? -1 : 1) : 0) ||
    (b.mtime - a.mtime) ||
    (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
  );
  return matched.map(({ path: p, score }) => ({ path: p, score }));
}

function createFileCache({ ttlMs = FILE_CACHE_TTL, now = Date.now } = {}) {
  const map = new Map();
  return {
    get(key) {
      const hit = map.get(key);
      if (!hit) return null;
      if (now() - hit.at >= ttlMs) { map.delete(key); return null; }
      return hit.value;
    },
    set(key, value) {
      if (map.size >= 64) map.delete(map.keys().next().value);
      map.set(key, { at: now(), value });
      return value;
    },
    clear() { map.clear(); },
  };
}

async function safeInsideRoot(realRoot, relPath) {
  const full = path.resolve(realRoot, relPath);
  if (!platform.inside(full, realRoot) || full === realRoot) return null;
  let st;
  try { st = await fs.promises.lstat(full); } catch { return null; }
  if (st.isSymbolicLink()) {
    let target;
    try { target = await fs.promises.realpath(full); } catch { return null; }
    if (!platform.inside(target, realRoot)) return null;
    let tst;
    try { tst = await fs.promises.stat(target); } catch { return null; }
    if (!tst.isFile()) return null;
    return { mtime: tst.mtimeMs || 0 };
  }
  if (!st.isFile()) return null;
  return { mtime: st.mtimeMs || 0 };
}

async function scanGitRepo(realRoot, { bin = 'git', env, maxFiles = FILE_TOTAL_CAP, sensitive = () => false }) {
  const baseEnv = env || (process.platform === 'win32' ? process.env : sandbox.cleanEnv);
  const gitEnv = { ...baseEnv, GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };
  const flags = ['--no-optional-locks', '-c', 'core.quotepath=false', '-c', 'core.fsmonitor=false'];
  const opts = { cwd: realRoot, env: gitEnv, windowsHide: true, timeout: 15000, maxBuffer: 32 << 20 };
  const topOut = await exec(bin, [...flags, 'rev-parse', '--show-toplevel'], { ...opts, windowsHide: true }).then(r => r.stdout.trim(), () => '');
  if (!topOut) return null;
  // git 在 Windows 可能回 C:/...，只需确认在某个 git 仓库内；若 realRoot 是仓库子目录也能按该目录列文件。
  const { stdout } = await exec(bin, [...flags, 'ls-files', '-co', '--exclude-standard', '-z'], { ...opts, windowsHide: true });
  const rawList = stdout.split('\0').filter(Boolean);
  const seen = new Set();
  const files = [];
  let truncated = false;
  for (const raw of rawList) {
    const p = normalizeRelPath(raw);
    if (!p || seen.has(p) || isPrivatePath(p) || sensitive(p)) continue;
    const checked = await safeInsideRoot(realRoot, p);
    if (!checked) continue;
    if (files.length >= maxFiles) { truncated = true; break; }
    seen.add(p);
    files.push({ path: p, mtime: checked.mtime });
  }
  const recent = [];
  const logOut = await exec(bin, [...flags, 'log', '-n', '200', '--name-only', '--pretty=format:', '-z'], { ...opts, windowsHide: true })
    .then(r => r.stdout, () => '');
  if (logOut) {
    const recentSeen = new Set();
    for (const raw of logOut.split('\0')) {
      if (!raw) continue;
      const p = normalizeRelPath(raw);
      if (!p || !seen.has(p) || recentSeen.has(p)) continue;
      recentSeen.add(p);
      recent.push(p);
      if (recent.length >= 200) break;
    }
  }
  return { items: files, recent, truncated, source: 'git' };
}

async function walkDirectory(realRoot, { maxFiles = FILE_TOTAL_CAP, sensitive = () => false }) {
  const items = [];
  let truncated = false;
  async function walk(current, prefix) {
    if (truncated) return;
    let entries;
    try { entries = await fs.promises.readdir(current, { withFileTypes: true }); }
    catch { return; /* 无权限子目录跳过 */ }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (truncated) return;
      const name = entry.name;
      if (!name || name.includes('\0')) continue;
      const rel = normalizeRelPath(prefix ? prefix + '/' + name : name);
      if (!rel) continue;
      if (entry.isSymbolicLink()) {
        // 软链接目录绝不递归进入；软链接文件仅在目标位于项目内且非私密路径时收录。
        if (isPrivatePath(rel) || sensitive(rel)) continue;
        const checked = await safeInsideRoot(realRoot, rel);
        if (!checked) continue;
        if (items.length >= maxFiles) { truncated = true; return; }
        items.push({ path: rel, mtime: checked.mtime });
        continue;
      }
      if (entry.isDirectory()) {
        if (name.startsWith('.') || SKIP_DIRS.has(name) || PRIVATE_DIR_RE.test(name)) continue;
        await walk(path.join(current, name), rel);
        continue;
      }
      if (entry.isFile()) {
        if (isPrivatePath(rel) || sensitive(rel)) continue;
        const full = path.join(current, name);
        let st;
        try { st = await fs.promises.lstat(full); } catch { continue; }
        if (!st.isFile()) continue;
        if (items.length >= maxFiles) { truncated = true; return; }
        items.push({ path: rel, mtime: st.mtimeMs || 0 });
      }
    }
  }
  await walk(realRoot, '');
  return { items, recent: [], truncated, source: 'walk' };
}

const LANG_BY_EXT = {
  '.js': 'JavaScript', '.mjs': 'JavaScript', '.cjs': 'JavaScript', '.jsx': 'JavaScript',
  '.ts': 'TypeScript', '.tsx': 'TypeScript', '.mts': 'TypeScript', '.cts': 'TypeScript',
  '.py': 'Python', '.go': 'Go', '.rs': 'Rust', '.java': 'Java', '.kt': 'Kotlin',
  '.cs': 'C#', '.c': 'C', '.h': 'C/C++', '.cpp': 'C++', '.hpp': 'C++',
  '.rb': 'Ruby', '.php': 'PHP', '.swift': 'Swift', '.dart': 'Dart',
  '.html': 'HTML', '.htm': 'HTML', '.css': 'CSS', '.scss': 'SCSS', '.less': 'Less',
  '.vue': 'Vue', '.svelte': 'Svelte', '.json': 'JSON', '.yaml': 'YAML', '.yml': 'YAML',
  '.toml': 'TOML', '.xml': 'XML', '.sql': 'SQL', '.md': 'Markdown',
  '.sh': 'Shell', '.bash': 'Shell', '.zsh': 'Shell', '.ps1': 'PowerShell', '.bat': 'Batch', '.cmd': 'Batch',
};

function redactPemBlocks(s) {
  return String(s || '').replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/gi, '[已打码]');
}

function scrubPublicText(text, sensitive = () => false) {
  const cleaned = redactStyle(redactPemBlocks(text));
  if (!sensitive(cleaned)) return cleaned;
  return cleaned.split(/\r?\n/).map(line => (sensitive(line) ? '[已打码]' : line)).join('\n');
}

function parseGithubOrigin(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  let m = /^(?:git@|ssh:\/\/(?:[^@/\s]+@)?)github\.com[:/]([a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?)\/([a-z0-9_.-]{1,100}?)(?:\.git)?\/?$/i.exec(s);
  if (!m) {
    try {
      const u = new URL(s);
      if ((u.protocol === 'https:' || u.protocol === 'http:') && u.hostname.toLowerCase() === 'github.com') {
        m = /^\/([a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?)\/([a-z0-9_.-]{1,100}?)(?:\.git)?\/?$/i.exec(u.pathname);
      }
    } catch { /* 非 URL 形式 */ }
  }
  if (!m || m[2] === '.' || m[2] === '..') return '';
  return m[1] + '/' + m[2];
}

async function readSafeTextFile(realRoot, relName, maxBytes = 65536) {
  const checked = await safeInsideRoot(realRoot, relName);
  if (!checked) return null;
  const full = path.resolve(realRoot, relName);
  // 软链接（比如 README.md -> .env）按它真正指向的文件判断：指到私密路径的不读，别把密钥文件当文档收进事实
  const real = await fs.promises.realpath(full).catch(() => null);
  if (!real) return null;
  const relReal = path.relative(realRoot, real).split(path.sep).join('/');
  if (!relReal || relReal.startsWith('..') || isPrivatePath(relReal)) return null;
  const fh = await fs.promises.open(full, 'r');
  try {
    const st = await fh.stat();
    if (!st.isFile()) return null;
    const size = Math.min(st.size, maxBytes);
    const buf = Buffer.alloc(size);
    const { bytesRead } = await fh.read(buf, 0, size, 0);
    return buf.subarray(0, bytesRead).toString('utf8');
  } finally {
    await fh.close();
  }
}

async function collectProjectFacts(rootDir, options = {}) {
  if (typeof rootDir !== 'string' || !rootDir) throw fault(400, '项目目录不存在');
  let realRoot;
  try { realRoot = await fs.promises.realpath(rootDir); }
  catch { throw fault(400, '项目目录不存在'); }
  const st = await fs.promises.stat(realRoot).catch(() => null);
  if (!st?.isDirectory()) throw fault(400, '不是文件夹');
  const sensitive = options.sensitive || (() => false);
  const bin = options.bin === undefined ? 'git' : options.bin;
  const baseEnv = options.env || (process.platform === 'win32' ? process.env : sandbox.cleanEnv);

  // 1. 顶层文件清单（≤ 80 项）
  let topEntries = [];
  try { topEntries = await fs.promises.readdir(realRoot, { withFileTypes: true }); }
  catch { topEntries = []; /* 无法读目录时按空列表 */ }
  topEntries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const topLevel = [];
  for (const e of topEntries) {
    if (topLevel.length >= 80) break;
    const name = e.name;
    if (!name || name === '.git' || name.includes('\0')) continue;
    if (PRIVATE_DIR_RE.test(name) || isPrivatePath(name) || sensitive(name)) continue;
    topLevel.push(e.isDirectory() ? name + '/' : name);
  }

  // 2. package.json 的 scripts / engines / dependencies 名字
  let pkg = null;
  try {
    const rawPkg = await readSafeTextFile(realRoot, 'package.json', 256 * 1024);
    if (rawPkg) {
      const parsed = JSON.parse(rawPkg);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const scripts = {};
        if (parsed.scripts && typeof parsed.scripts === 'object' && !Array.isArray(parsed.scripts)) {
          for (const [k, v] of Object.entries(parsed.scripts).slice(0, 30)) {
            if (typeof v === 'string') scripts[String(k).slice(0, 60)] = scrubPublicText(v, sensitive).slice(0, 200);
          }
        }
        const engines = {};
        if (parsed.engines && typeof parsed.engines === 'object' && !Array.isArray(parsed.engines)) {
          for (const [k, v] of Object.entries(parsed.engines).slice(0, 10)) {
            if (typeof v === 'string') engines[String(k).slice(0, 40)] = scrubPublicText(v, sensitive).slice(0, 60);
          }
        }
        const deps = parsed.dependencies && typeof parsed.dependencies === 'object' && !Array.isArray(parsed.dependencies)
          ? Object.keys(parsed.dependencies).filter(k => !sensitive(k)).slice(0, 60)
          : [];
        const devDeps = parsed.devDependencies && typeof parsed.devDependencies === 'object' && !Array.isArray(parsed.devDependencies)
          ? Object.keys(parsed.devDependencies).filter(k => !sensitive(k)).slice(0, 60)
          : [];
        pkg = {
          ...(typeof parsed.name === 'string' && { name: scrubPublicText(parsed.name, sensitive).slice(0, 100) }),
          ...(typeof parsed.description === 'string' && { description: scrubPublicText(parsed.description, sensitive).slice(0, 300) }),
          scripts,
          engines,
          dependencies: deps,
          devDependencies: devDeps,
        };
      }
    }
  } catch { pkg = null; /* package.json 不存在或非合法 JSON */ }

  // 3. README 前 60 行
  let readme = '';
  for (const cand of ['README.md', 'readme.md', 'README.MD', 'README.txt', 'README']) {
    const raw = await readSafeTextFile(realRoot, cand, 64 * 1024).catch(() => null);
    if (raw != null) {
      readme = scrubPublicText(raw.split(/\r?\n/).slice(0, 60).join('\n'), sensitive).slice(0, 6000);
      break;
    }
  }

  // 4. 已有的 AGENTS.md / CLAUDE.md / .cursorrules（只报行数，不读入正文、不覆盖）
  const existingDocs = [];
  for (const docName of ['AGENTS.md', 'CLAUDE.md', '.cursorrules']) {
    const raw = await readSafeTextFile(realRoot, docName, 512 * 1024).catch(() => null);
    if (raw != null) {
      const lineCount = raw ? raw.replace(/\r?\n$/, '').split(/\r?\n/).length : 0;
      existingDocs.push({ file: docName, lines: lineCount });
    }
  }
  const exists = existingDocs.some(d => d.file === 'AGENTS.md');

  // 5. 按扩展名统计的语言
  const scanned = (bin ? await scanGitRepo(realRoot, { bin, env: baseEnv, maxFiles: FILE_TOTAL_CAP, sensitive }).catch(() => null) : null)
    || await walkDirectory(realRoot, { maxFiles: FILE_TOTAL_CAP, sensitive });
  const extCounts = new Map();
  for (const item of scanned.items) {
    const ext = path.posix.extname(item.path).toLowerCase();
    if (!ext || ext.length > 16) continue;
    extCounts.set(ext, (extCounts.get(ext) || 0) + 1);
  }
  const languages = [...extCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 12)
    .map(([ext, count]) => ({ lang: LANG_BY_EXT[ext] || ext, ext, count }));

  // 6. 推荐验收命令
  let verifySuggest = [];
  try {
    verifySuggest = require('./flow-verify.js').suggest(realRoot)
      .filter(x => x && typeof x.cmd === 'string' && x.cmd.trim() && !privateOutput(x.cmd) && !sensitive(x.cmd) && !privateOutput(x.why || '') && !sensitive(x.why || ''))
      .slice(0, 4)
      .map(x => ({ cmd: x.cmd.trim().slice(0, 200), why: String(x.why || '').slice(0, 120) }));
  } catch { verifySuggest = []; /* 扫描推荐验收失败不影响收集其余事实 */ }

  // 7. Git 状态摘要（供节点未提交审查和 ci-rework 解析 github origin，不含凭据原文）
  const git = { isRepo: false, dirty: false, githubRepo: '', hasOrigin: false };
  if (bin) {
    const gitEnv = { ...baseEnv, GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };
    const flags = ['--no-optional-locks', '-c', 'core.quotepath=false', '-c', 'core.fsmonitor=false'];
    const opts = { cwd: realRoot, env: gitEnv, windowsHide: true, timeout: 10000, maxBuffer: 4 << 20 };
    const top = await exec(bin, [...flags, 'rev-parse', '--show-toplevel'], { ...opts, windowsHide: true }).then(r => r.stdout.trim(), () => '');
    if (top) {
      git.isRepo = true;
      const statusOut = await exec(bin, [...flags, 'status', '--porcelain'], { ...opts, windowsHide: true }).then(r => r.stdout, () => '');
      git.dirty = Boolean(statusOut.trim());
      const originOut = await exec(bin, [...flags, 'remote', 'get-url', 'origin'], { ...opts, windowsHide: true }).then(r => r.stdout.trim(), () => '');
      if (originOut) {
        git.hasOrigin = true;
        git.githubRepo = parseGithubOrigin(originOut);
      }
    }
  }

  return { topLevel, pkg, readme, existingDocs, exists, languages, verifySuggest, git };
}

const defaultCache = createFileCache();

async function listProjectFiles(rootDir, options = {}) {
  if (typeof rootDir !== 'string' || !rootDir) throw fault(400, '项目目录不存在');
  let realRoot;
  try { realRoot = await fs.promises.realpath(rootDir); }
  catch { throw fault(400, '项目目录不存在'); }
  const st = await fs.promises.stat(realRoot).catch(() => null);
  if (!st?.isDirectory()) throw fault(400, '不是文件夹');
  const limit = clampLimit(options.limit);
  const q = String(options.q || '').slice(0, 200);
  const maxFiles = Number.isSafeInteger(options.maxFiles) && options.maxFiles > 0 ? options.maxFiles : FILE_TOTAL_CAP;
  const cache = options.cache === false ? null : (options.cache || defaultCache);
  const cacheKey = realRoot + '\0' + maxFiles;
  let scanned = cache?.get(cacheKey);
  if (!scanned) {
    const bin = options.bin === undefined ? 'git' : options.bin;
    scanned = (bin ? await scanGitRepo(realRoot, { bin, env: options.env, maxFiles, sensitive: options.sensitive }).catch(() => null) : null)
      || await walkDirectory(realRoot, { maxFiles, sensitive: options.sensitive });
    cache?.set(cacheKey, scanned);
  }
  const ranked = rankFiles(scanned.items, q, { recent: scanned.recent });
  return {
    files: ranked.slice(0, limit),
    total: ranked.length,
    truncated: Boolean(scanned.truncated),
    source: scanned.source,
  };
}

function isWindowSource(source) {
  return source === 'console' || source === 'window' || source === 'you';
}
function isMasterSource(source) {
  return source === 'mcp' || source === 'master';
}

const SHORTCUTS = [
  { key: '/', desc: '打开动作菜单' },
  { key: '@', desc: '引用项目文件或指定执行者' },
  { key: 'Esc', desc: '关闭弹层或收起改动面板' },
];

function buildActions(deps = {}) {
  const getCfg = () => deps.getCfg?.() || {};
  const textOff = () => getCfg().textModel === 'off';
  const findJobMaybe = id => (id && deps.findJob ? deps.findJob(id, false) : null);
  const findJobStrict = id => {
    if (!id) throw fault(400, '请提供任务单号');
    const j = deps.findJob?.(id, true);
    if (!j) throw fault(404, '没有这个任务');
    return j;
  };
  const findChatMaybe = id => (id && deps.findChat ? deps.findChat(id) : null);
  const jobFrom = (ctx, args) => args?.job || args?.id || ctx?.job || '';
  const chatFrom = (ctx, args) => args?.chat || ctx?.chat || '';

  const delegate = async (ctx, route, method, query, body) => {
    if (!deps.callFlow) throw fault(500, '控制面未就绪');
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(query || {})) {
      if (v !== undefined && v !== null && v !== '') q.set(k, String(v));
    }
    const payload = method === 'POST' && body && typeof body === 'object' && !Array.isArray(body) && ctx?.via && !body.via
      ? { ...body, via: ctx.via } : body;
    const [code, data] = await deps.callFlow(route, method, q, payload, ctx?.source || 'client');
    if (code >= 400) throw fault(code, data?.error || '请求失败');
    return data;
  };

  const controlAction = (actionName) => async (ctx, args = {}) => {
    const id = jobFrom(ctx, args);
    return delegate(ctx, '/flow/action', 'POST', null, { ...args, id, action: actionName });
  };

  let registryRef = null;

  const items = [
    {
      id: 'status', slash: 'status', aliases: [],
      title: '查看状态', desc: '查看任务、主控对话或全局工作流与节点状态', argHint: '[单号]',
      kind: 'panel', readonly: true, scope: ['job', 'chat', 'global'],
      surfaces: { vc: 'status', mcp: 'status', ui: true }, auth: 'any', pinned: 2,
      args: {
        job: { type: 'string', description: '任务单号' },
        chat: { type: 'string', description: '主控对话 ID' },
      },
      run: async (ctx = {}, args = {}) => {
        const jid = jobFrom(ctx, args);
        const cid = chatFrom(ctx, args);
        const now = deps.now ? deps.now() : Date.now();
        if (jid) {
          const j = findJobStrict(jid);
          const usedMs = Number.isFinite(j.execMs) ? j.execMs : (j.startedAt ? Math.max(0, (j.endedAt || now) - j.startedAt) : 0);
          const usedTok = j.tok ? (j.tok.in || 0) + (j.tok.out || 0) : (j.gateway?.tokens ?? null);
          const usedAmount = j.gateway?.amount ?? deps.costOf?.(j) ?? null;
          return {
            scope: 'job', id: j.id, title: j.title, status: j.status,
            node: j.node || 'vps', project: j.project || '', cwd: j.cwd || '',
            executor: j.executor, model: j.model || '', effort: j.effort || '',
            elapsedMs: usedMs, elapsedSecs: Math.round(usedMs / 1000),
            budget: {
              mins: j.budget?.mins ?? null, tok: j.budget?.tok ?? null, amount: j.budget?.amount ?? null,
              usedMs, usedSecs: Math.round(usedMs / 1000), usedTok, usedAmount,
              // D24：网关单的金额（含上限 amount）是人民币；没走网关的是按 API 标价估的美元
              usedCur: j.gateway?.amount != null ? 'CNY' : 'USD',
            },
            round: j.round || 1, rounds: j.rounds?.length || j.round || 1,
          };
        }
        if (cid) {
          const c = findChatMaybe(cid);
          if (!c) throw fault(404, '没有这个对话');
          const ctxUsed = c.ctx || 0;
          const ctxMax = c.ctxMax || 0;
          const ctxPct = ctxMax > 0 ? Math.round(ctxUsed / ctxMax * 1000) / 10 : 0;
          return {
            scope: 'chat', id: c.id, title: c.title || '',
            master: c.master || 'claude', account: c.slot || 'default', slot: c.slot || 'default',
            model: c.model || c.pick || '',
            ctx: ctxUsed, ctxMax, ctxPct,
            cost: c.cost || 0, running: Boolean(c.running),
          };
        }
        const allJobs = deps.getJobs?.() || [];
        const running = allJobs.filter(j => ['preparing', 'running', 'verifying', 'settling', 'applying'].includes(j.status)).length;
        const awaiting = allJobs.filter(j => ['awaiting', 'awaiting-start', 'awaiting-impact', 'conflict'].includes(j.status)).length;
        const queued = allJobs.filter(j => j.status === 'queued').length;
        const nodeList = deps.getNodes?.() || [];
        const nodesOnline = nodeList.filter(n => n.online).length;
        const gatewayToday = await deps.getGatewayToday?.() ?? 0;
        return {
          scope: 'global', running, awaiting, queued,
          nodesOnline, nodesTotal: nodeList.length,
          gatewayToday,
        };
      },
    },
    {
      id: 'cost', slash: 'cost', aliases: [],
      title: '查看花费', desc: '查看任务账本记录、对话累计花费或近两周用量', argHint: '[单号]',
      kind: 'panel', readonly: true, scope: ['job', 'chat', 'global'],
      surfaces: { vc: 'cost', mcp: null, ui: true }, auth: 'any', pinned: 3,
      args: {
        job: { type: 'string', description: '任务单号' },
        chat: { type: 'string', description: '主控对话 ID' },
      },
      run: async (ctx = {}, args = {}) => {
        const jid = jobFrom(ctx, args);
        const cid = chatFrom(ctx, args);
        if (jid) {
          const j = findJobStrict(jid);
          const row = await deps.getLedgerJob?.(j) || null;
          return {
            scope: 'job', id: j.id, title: j.title,
            row,
            // D24：网关单记的是人民币实付，账本里那笔是美元估算，不能拿来标 ¥
            cost: j.gateway?.amount != null ? j.gateway.amount : row?.cost ?? deps.costOf?.(j) ?? null,
            cur: j.gateway?.amount != null ? 'CNY' : 'USD',
            tok: row?.tok ?? j.tok ?? null,
          };
        }
        if (cid) {
          const c = findChatMaybe(cid);
          if (!c) throw fault(404, '没有这个对话');
          return {
            scope: 'chat', id: c.id, title: c.title || '',
            cost: c.cost || 0,
            turns: c.turns ?? (Array.isArray(c.msgs) ? c.msgs.filter(m => m.role === 'user').length : 0),
          };
        }
        const summary = await deps.getUsageSummary?.(2) || { weeks: [], monthText: '' };
        return {
          scope: 'global',
          weeks: summary.weeks || [],
          thisWeek: summary.weeks?.[0] || null,
          lastWeek: summary.weeks?.[1] || null,
          monthText: summary.monthText || '',
        };
      },
    },
    {
      id: 'context', slash: 'context', aliases: [],
      title: '上下文用量', desc: '查看主控对话上下文窗口占用、轮数与上次压缩情况', argHint: '',
      kind: 'panel', readonly: true, scope: ['chat'],
      surfaces: { vc: null, mcp: null, ui: true }, auth: 'any', pinned: 0,
      args: { chat: { type: 'string', description: '主控对话 ID' } },
      check(ctx = {}) {
        if (!ctx.chat) return '请先打开一个主控对话';
        if (deps.findChat && !findChatMaybe(ctx.chat)) return '没有这个对话';
        return '';
      },
      run: async (ctx = {}, args = {}) => {
        const cid = chatFrom(ctx, args);
        if (!cid) throw fault(409, '请先打开一个主控对话');
        const c = findChatMaybe(cid);
        if (!c) throw fault(404, '没有这个对话');
        const ctxUsed = c.ctx || 0;
        const ctxMax = c.ctxMax || 0;
        const turns = c.turns ?? (Array.isArray(c.msgs) ? c.msgs.filter(m => m.role === 'user').length : 0);
        const compactions = Array.isArray(c.compactions) ? c.compactions : [];
        const last = compactions.length ? compactions[compactions.length - 1] : null;
        return {
          scope: 'chat', id: c.id,
          ctx: ctxUsed, ctxMax,
          ctxPct: ctxMax > 0 ? Math.round(ctxUsed / ctxMax * 1000) / 10 : 0,
          turns,
          compactionCount: compactions.length,
          lastCompaction: last ? {
            at: last.at,
            beforeCtx: last.beforeCtx ?? null,
            afterCtx: last.afterCtx ?? ctxUsed,
            turns: last.turns ?? null,
          } : null,
        };
      },
    },
    {
      id: 'compact', slash: 'compact', aliases: [],
      title: '压缩主控对话', desc: '将主控对话历史摘要压缩并开启新的续接上下文', argHint: '',
      kind: 'chat', scope: ['chat'],
      surfaces: { vc: null, mcp: null, ui: true }, auth: 'any', pinned: 4,
      args: { chat: { type: 'string', description: '主控对话 ID' } },
      check(ctx = {}) {
        if (!ctx.chat) return '请先打开一个主控对话';
        const c = findChatMaybe(ctx.chat);
        if (deps.findChat && !c) return '没有这个对话';
        if (c) {
          if (c.running) return '对话正在回复，等这一轮结束再压缩';
          if (c.terminalOpen) return '终端窗口开着，先关终端再压缩';
          const turns = c.turns ?? (Array.isArray(c.msgs) ? c.msgs.filter(m => m.role === 'user').length : 0);
          if (turns < 4) return '对话还短，不用压缩';
        }
        return '';
      },
      run: async (ctx = {}, args = {}) => {
        const cid = chatFrom(ctx, args);
        if (!cid) throw fault(409, '请先打开一个主控对话');
        if (!deps.compactAction) throw fault(500, '控制面未就绪');
        return deps.compactAction(cid, ctx);
      },
    },
    {
      id: 'clear', slash: 'clear', aliases: [],
      title: '开新对话', desc: '清空当前上下文并开启一段新的主控对话', argHint: '',
      kind: 'ui', scope: ['chat', 'global'],
      surfaces: { vc: null, mcp: null, ui: true }, auth: 'any', pinned: 0,
      args: {},
    },
    {
      id: 'btw', slash: 'btw', aliases: [],
      title: '旁路一问', desc: '用轻量模型旁路回答问题，不写入主对话历史与上下文', argHint: '<问题>',
      kind: 'draft', scope: ['job', 'chat', 'global'],
      surfaces: { vc: 'btw', mcp: null, ui: true }, auth: 'any', pinned: 0,
      args: {
        q: { type: 'string', required: true, description: '问题内容（≤ 1000 字）' },
        job: { type: 'string', description: '可选关联单号' },
        chat: { type: 'string', description: '可选关联对话 ID' },
      },
      check() { return textOff() ? '轻量模型已关' : ''; },
      run: async (ctx = {}, args = {}) => {
        if (textOff()) throw fault(409, '轻量模型已关');
        if (!deps.btwAction) throw fault(500, '控制面未就绪');
        return deps.btwAction(ctx, args);
      },
    },
    {
      id: 'review', slash: 'review', aliases: [],
      title: '审查改动', desc: '对任务补丁补做只读审查，或审查项目内尚未提交的改动', argHint: '[单号|目录|节点:项目]',
      kind: 'job', scope: ['job', 'project'],
      surfaces: { vc: 'review', mcp: 'review', ui: true }, auth: 'any', pinned: 1,
      args: {
        target: { type: 'string', description: '单号、目录或节点:项目' },
        job: { type: 'string', description: '任务单号' },
        node: { type: 'string', description: '节点名' },
        project: { type: 'string', description: '节点项目 ID' },
        cwd: { type: 'string', description: 'VPS 工作目录' },
        focus: { type: 'string', description: '本次重点关注的内容（≤ 300 字）' },
        final: { type: 'boolean', description: '是否按终审换第三家执行者' },
        wait: { type: 'boolean', description: '是否等待审查单结束' },
      },
      check(ctx = {}) {
        const j = findJobMaybe(ctx.job);
        if (j && !TERMINAL_STATUS.has(j.status)) return '这单还在跑，跑完再审';
        if (j && deps.liveReviewOf) {
          const live = deps.liveReviewOf(j.id);
          if (live) return { why: '这单已有在跑的审查单：' + live.id, id: live.id, reviewId: live.id };
        }
        return '';
      },
      run: async (ctx = {}, args = {}) => {
        if (!deps.reviewAction) throw fault(500, '控制面未就绪');
        return deps.reviewAction(ctx, args);
      },
    },
    {
      id: 'commit', slash: 'commit', aliases: [],
      title: '提交说明', desc: '起草 Git 提交说明；传入 msg 且来源允许时提交已合并改动', argHint: '<单号> [--msg …]',
      kind: 'draft', scope: ['job'],
      surfaces: { vc: 'commit', mcp: 'draft_text', ui: true }, auth: 'any', pinned: 0,
      args: {
        job: { type: 'string', required: true, description: '任务单号' },
        msg: { type: 'string', description: '提交说明（提供时直接提交到 Git）' },
      },
      run: async (ctx = {}, args = {}) => {
        const id = jobFrom(ctx, args);
        if (!id) throw fault(400, '请提供任务单号');
        if (typeof args.msg === 'string' && args.msg.trim()) {
          return delegate(ctx, '/flow/action', 'POST', null, { id, action: 'commit', msg: args.msg });
        }
        if (!deps.draftCommit) throw fault(500, '控制面未就绪');
        return deps.draftCommit(findJobStrict(id), ctx);
      },
    },
    {
      id: 'pr', slash: 'pr', aliases: [],
      title: '起草 PR 说明', desc: '根据任务改动、验收与结论起草 PR 说明（只起草不建 PR）', argHint: '<单号>',
      kind: 'draft', scope: ['job'],
      surfaces: { vc: 'pr', mcp: 'draft_text', ui: true }, auth: 'any', pinned: 0,
      args: { job: { type: 'string', required: true, description: '任务单号' } },
      check() { return textOff() ? '轻量模型已关' : ''; },
      run: async (ctx = {}, args = {}) => {
        if (textOff()) throw fault(409, '轻量模型已关');
        const id = jobFrom(ctx, args);
        if (!id) throw fault(400, '请提供任务单号');
        if (!deps.draftPr) throw fault(500, '控制面未就绪');
        return deps.draftPr(findJobStrict(id), ctx);
      },
    },
    {
      id: 'ci-rework', slash: null, aliases: [],
      title: 'CI 失败返工', desc: '拉取 GitHub CI 失败日志或 PR 评论并发回原单返工', argHint: '<单号> [--sha …] [--pr …]',
      kind: 'job', scope: ['job'],
      surfaces: { vc: 'ci', mcp: 'ci_rework', ui: true }, auth: 'any', pinned: 0,
      args: {
        job: { type: 'string', required: true, description: '任务单号' },
        sha: { type: 'string', description: '提交号' },
        pr: { type: 'integer', description: 'PR 编号' },
        include: { type: 'array', items: { type: 'string', enum: ['logs', 'comments'] }, description: '包含内容，默认 ["logs","comments"]' },
      },
      run: async (ctx = {}, args = {}) => {
        const id = jobFrom(ctx, args);
        if (!id) throw fault(400, '请提供任务单号');
        if (!deps.ciReworkAction) throw fault(500, '控制面未就绪');
        return deps.ciReworkAction(findJobStrict(id), ctx, args);
      },
    },
    {
      id: 'init', slash: 'init', aliases: [],
      title: '起草项目规矩', desc: '确定性收集项目事实，起草 AGENTS.md 草稿与推荐验收命令', argHint: '<目录|节点:项目>',
      kind: 'draft', scope: ['project'],
      surfaces: { vc: 'init', mcp: 'init_draft', ui: true }, auth: 'any', pinned: 0,
      args: {
        target: { type: 'string', description: '项目目录或节点:项目' },
        node: { type: 'string', description: '可选节点名' },
        project: { type: 'string', description: '可选节点项目 ID' },
        cwd: { type: 'string', description: '可选项目目录' },
      },
      check() { return textOff() ? '轻量模型已关' : ''; },
      run: async (ctx = {}, args = {}) => {
        if (textOff()) throw fault(409, '轻量模型已关');
        if (!deps.initAction) throw fault(500, '控制面未就绪');
        return deps.initAction(ctx, args);
      },
    },
    {
      id: 'doctor', slash: 'doctor', aliases: [],
      title: '诊断检查', desc: '汇总控制面执行者、轻量模型、网关、磁盘及节点自检结果', argHint: '[目录|节点:项目]',
      kind: 'panel', readonly: true, scope: ['project', 'global'],
      surfaces: { vc: 'doctor', mcp: 'doctor', ui: true }, auth: 'any', pinned: 5,
      args: {
        node: { type: 'string', description: '可选节点名' },
        project: { type: 'string', description: '可选节点项目 ID' },
        cwd: { type: 'string', description: '可选项目目录' },
        target: { type: 'string', description: '可选项目目录或节点:项目' },
      },
      run: async (ctx = {}, args = {}) => {
        if (!deps.doctorAction) throw fault(500, '控制面未就绪');
        return deps.doctorAction(ctx, args);
      },
    },
    {
      id: 'memory', slash: 'memory', aliases: [],
      title: '工程记忆', desc: '按仓库查看规矩、教训、验收、红线和根因，导出或导入记忆', argHint: '',
      kind: 'nav', readonly: true, scope: ['project', 'global'],
      surfaces: { vc: null, mcp: null, ui: true }, auth: 'window', pinned: 6,
      args: { repo: { type: 'string', description: '可选仓库标识' } },
      run: async (ctx = {}, args = {}) => {
        const { drafts = [], rules = [] } = deps.getRulesList?.() || {};
        const repo = args.repo || ctx.cwd || '';
        const lessons = deps.getLessonsList?.(repo) || [];
        return {
          nav: 'rules',
          rules: rules.length,
          active: rules.filter(r => r.status === 'active').length,
          landing: rules.filter(r => r.status === 'landing').length,
          retired: rules.filter(r => r.status === 'retired').length,
          drafts: drafts.length,
          pendingDrafts: drafts.filter(d => d.status === 'pending').length,
          lessons: lessons.length,
        };
      },
    },
    {
      id: 'config', slash: 'config', aliases: ['settings'],
      title: '工作流设置', desc: '打开工作流设置页', argHint: '',
      kind: 'nav', scope: ['global'],
      surfaces: { vc: null, mcp: null, ui: true }, auth: 'window', pinned: 0,
      args: {},
    },
    {
      id: 'model', slash: 'model', aliases: [],
      title: '选择执行者与模型', desc: '聚焦执行者与模型选择器', argHint: '',
      kind: 'ui', scope: ['job', 'chat', 'global'],
      surfaces: { vc: null, mcp: null, ui: true }, auth: 'any', pinned: 0,
      args: {},
    },
    {
      id: 'permissions', slash: 'permissions', aliases: [],
      title: '选择读写权限', desc: '聚焦只读 / 可改文件选择', argHint: '',
      kind: 'ui', scope: ['job', 'chat', 'global'],
      surfaces: { vc: null, mcp: null, ui: true }, auth: 'any', pinned: 0,
      args: {},
    },
    {
      id: 'login', slash: 'login', aliases: [],
      title: 'AI 账号管理', desc: '打开 AI 账号页', argHint: '',
      kind: 'nav', scope: ['global'],
      surfaces: { vc: null, mcp: null, ui: true }, auth: 'window', pinned: 0,
      args: {},
    },
    {
      id: 'help', slash: 'help', aliases: [],
      title: '动作与快捷键帮助', desc: '列出当前上下文可用的动作与快捷键', argHint: '',
      kind: 'panel', readonly: true, scope: ['job', 'chat', 'project', 'global'],
      surfaces: { vc: null, mcp: null, ui: true }, auth: 'any', pinned: 0,
      args: {},
      run: async (ctx = {}) => ({
        actions: registryRef.list(ctx),
        shortcuts: SHORTCUTS,
      }),
    },
    {
      id: 'project-files', slash: null, aliases: [],
      title: '项目文件列表', desc: '按关键字模糊匹配并列出已登记项目中的文件路径', argHint: '<目录|节点:项目> [关键字]',
      kind: 'panel', readonly: true, scope: ['project'],
      surfaces: { vc: 'files', mcp: 'project_files', ui: true }, auth: 'any', pinned: 0,
      args: {
        target: { type: 'string', description: '项目目录或节点:项目' },
        q: { type: 'string', description: '模糊匹配关键字' },
        limit: { type: 'integer', description: '最多返回多少条（默认 50，上限 200）' },
        node: { type: 'string', description: '节点名' },
        project: { type: 'string', description: '节点项目 ID' },
        cwd: { type: 'string', description: 'VPS 工作目录' },
      },
      run: async (ctx = {}, args = {}) => {
        const parsed = args.target ? parseTarget(args.target) : {};
        const query = {
          node: args.node ?? parsed.node ?? ctx.node ?? '',
          project: args.project ?? parsed.project ?? ctx.project ?? '',
          cwd: args.cwd ?? parsed.cwd ?? ctx.cwd ?? '',
          q: args.q ?? '',
          limit: args.limit,
        };
        if (deps.projectFiles) return deps.projectFiles(query);
        return delegate(ctx, '/flow/project-files', 'GET', query);
      },
    },
    // ---- 已有的 MCP 工具和 /flow/* 接口：只登记并内部转调，不复制逻辑、不改行为 ----
    {
      id: 'jobs', slash: null, aliases: [], legacy: true,
      title: '任务列表', desc: '列出工作流最近的任务与实时进展', argHint: '[--all]',
      kind: 'panel', readonly: true, scope: ['global'],
      surfaces: { vc: 'jobs', mcp: 'jobs', ui: true }, auth: 'any', pinned: 0,
      args: {
        all: { type: 'boolean', description: '包含已结束任务（最多 50 条）' },
        active_only: { type: 'boolean', description: '仅列出在跑或等批准的任务' },
        limit: { type: 'integer', description: '返回条数上限（默认 15，最多 50）' },
      },
      run: async (ctx = {}, args = {}) => {
        const s = await delegate(ctx, '/flow/status', 'GET');
        let list = s.jobs || [];
        if (args.active_only) list = list.filter(j => !TERMINAL_STATUS.has(j.status) || j.status === 'awaiting');
        const cap = Math.max(1, Math.min(50, Number(args.limit) || (args.all ? 50 : 15)));
        return { jobs: list.slice(0, cap) };
      },
    },
    {
      id: 'job', slash: null, aliases: [], legacy: true,
      title: '任务详情', desc: '查看单张任务的详情、改动文件、补丁哈希与验收结果', argHint: '<单号> [--full]',
      kind: 'panel', readonly: true, scope: ['job'],
      surfaces: { vc: 'job', mcp: 'job_status', ui: true }, auth: 'any', pinned: 0,
      args: {
        id: { type: 'string', required: true, description: '任务单号' },
        full: { type: 'boolean', description: '是否输出完整执行者回复' },
      },
      run: async (ctx = {}, args = {}) => {
        const id = jobFrom(ctx, args);
        return delegate(ctx, '/flow/job', 'GET', { id });
      },
    },
    {
      id: 'dispatch', slash: null, aliases: [], legacy: true,
      title: '派发任务', desc: '将任务派给指定执行者在目标项目运行', argHint: '<执行者> <目录|节点:项目> "<说明>" [--write] [--verify …] [--level …] [--wait]',
      kind: 'job', scope: ['project', 'global'],
      surfaces: { vc: 'dispatch', mcp: 'dispatch', ui: true }, auth: 'any', pinned: 0,
      args: {
        executor: { type: 'string', required: true, description: '执行者 ID' },
        target: { type: 'string', description: '工作目录或节点:项目' },
        prompt: { type: 'string', required: true, description: '任务说明' },
        write: { type: 'boolean', description: '可改文件模式（mode=write）' },
        verify: { type: 'string', description: '验收命令' },
        level: { type: 'string', description: '难度档位（light/mid/heavy）' },
        wait: { type: 'boolean', description: '等待任务完成' },
        mode: { type: 'string', description: 'read 或 write' },
        node: { type: 'string', description: '节点名' },
        project: { type: 'string', description: '节点项目 ID' },
        subdir: { type: 'string', description: '项目内子目录' },
        cwd: { type: 'string', description: 'VPS 工作目录' },
        model: { type: 'string', description: '指定模型' },
        effort: { type: 'string', description: '推理强度' },
        title: { type: 'string', description: '任务标题' },
        needs_approval: { type: 'boolean', description: '完成后先等窗口批准' },
      },
      run: async (ctx = {}, args = {}) => {
        const { target, write, wait: _wait, ...rest } = args;
        const parsed = target ? parseTarget(target) : {};
        const body = {
          ...parsed,
          ...(ctx.node && !rest.node && !parsed.node && { node: ctx.node }),
          ...(ctx.project && !rest.project && !parsed.project && { project: ctx.project }),
          ...(ctx.cwd && !rest.cwd && !parsed.cwd && !parsed.node && { cwd: ctx.cwd }),
          ...rest,
          ...(write && !rest.mode ? { mode: 'write' } : {}),
        };
        return delegate(ctx, '/flow/jobs', 'POST', null, body);
      },
    },
    {
      id: 'approve', slash: null, aliases: [], legacy: true,
      title: '批准并合并', desc: '在控制台窗口核对并批准任务改动合入真目录', argHint: '<单号>',
      kind: 'job', scope: ['job'],
      surfaces: { vc: 'approve', mcp: 'control', ui: true }, auth: 'window', pinned: 0,
      args: {
        id: { type: 'string', required: true, description: '任务单号' },
        sha256: { type: 'string', description: '补丁 SHA-256' },
        commit: { type: 'string', description: '批准后顺便提交的说明' },
      },
      check(ctx = {}) {
        const j = findJobMaybe(ctx.job);
        if (j && !['awaiting', 'conflict'].includes(j.status)) return '这个任务不在等批准';
        return '';
      },
      run: controlAction('approve'),
    },
    {
      id: 'reject', slash: null, aliases: [], legacy: true,
      title: '拒绝改动', desc: '拒绝等批准任务的补丁并记录打回原因', argHint: '<单号> [--note …]',
      kind: 'job', scope: ['job'],
      surfaces: { vc: 'reject', mcp: 'control', ui: true }, auth: 'any', pinned: 0,
      args: {
        id: { type: 'string', required: true, description: '任务单号' },
        note: { type: 'string', description: '打回理由' },
      },
      check(ctx = {}) {
        const j = findJobMaybe(ctx.job);
        if (j && !['awaiting', 'conflict'].includes(j.status)) return '这个任务不在等批准';
        return '';
      },
      run: controlAction('reject'),
    },
    {
      id: 'cancel', slash: null, aliases: [], legacy: true,
      title: '取消任务', desc: '取消排队或运行中的任务', argHint: '<单号>',
      kind: 'job', scope: ['job'],
      surfaces: { vc: 'cancel', mcp: 'control', ui: true }, auth: 'any', pinned: 0,
      args: { id: { type: 'string', required: true, description: '任务单号' } },
      check(ctx = {}) {
        const j = findJobMaybe(ctx.job);
        if (j && TERMINAL_STATUS.has(j.status)) return '任务已经结束';
        return '';
      },
      run: controlAction('cancel'),
    },
    {
      id: 'retry', slash: null, aliases: [], legacy: true,
      title: '重做任务', desc: '按原设置重新派发一张已结束的任务', argHint: '<单号> [--note …]',
      kind: 'job', scope: ['job'],
      surfaces: { vc: 'retry', mcp: 'control', ui: true }, auth: 'any', pinned: 0,
      args: {
        id: { type: 'string', required: true, description: '任务单号' },
        note: { type: 'string', description: '补充要求' },
      },
      check(ctx = {}) {
        const j = findJobMaybe(ctx.job);
        if (j && !TERMINAL_STATUS.has(j.status)) return '任务还在跑，先取消再重做';
        return '';
      },
      run: controlAction('retry'),
    },
    {
      id: 'rework', slash: null, aliases: [], legacy: true,
      title: '按批注返工', desc: '带上已有补丁让原执行者按批注继续修改', argHint: '<单号> [--note …]',
      kind: 'job', scope: ['job'],
      surfaces: { vc: 'rework', mcp: 'control', ui: true }, auth: 'any', pinned: 0,
      args: {
        id: { type: 'string', required: true, description: '任务单号' },
        note: { type: 'string', description: '返工批注' },
        fromRound: { type: 'integer', description: '从指定轮次继续' },
      },
      check(ctx = {}) {
        const j = findJobMaybe(ctx.job);
        if (j && !TERMINAL_STATUS.has(j.status)) return '任务还在跑，等结束后再返工';
        return '';
      },
      run: controlAction('rework'),
    },
    {
      id: 'handoff', slash: null, aliases: [], legacy: true,
      title: '任务交棒', desc: '把现有任务进展与补丁交给指定执行者接手', argHint: '<单号> <执行者> [--note …]',
      kind: 'job', scope: ['job'],
      surfaces: { vc: 'handoff', mcp: 'control', ui: true }, auth: 'any', pinned: 0,
      args: {
        id: { type: 'string', required: true, description: '任务单号' },
        executor: { type: 'string', required: true, description: '接手的执行者 ID' },
        note: { type: 'string', description: '交棒说明' },
        mode: { type: 'string', description: 'read 或 write' },
        fromRound: { type: 'integer', description: '从指定轮次交棒' },
      },
      run: controlAction('handoff'),
    },
    {
      id: 'use-round', slash: null, aliases: [], legacy: true,
      title: '选用轮次', desc: '选用任务某一轮的检查点补丁', argHint: '<单号> <轮次>',
      kind: 'job', scope: ['job'],
      surfaces: { vc: null, mcp: 'control', ui: true }, auth: 'any', pinned: 0,
      args: {
        id: { type: 'string', required: true, description: '任务单号' },
        n: { type: 'integer', required: true, description: '轮次编号' },
      },
      run: controlAction('use-round'),
    },
    {
      id: 'revert', slash: null, aliases: [], legacy: true,
      title: '撤销改动', desc: '在窗口确认撤销已合入真目录的任务改动', argHint: '<单号>',
      kind: 'job', scope: ['job'],
      surfaces: { vc: 'revert', mcp: 'control', ui: true }, auth: 'window', pinned: 0,
      args: {
        id: { type: 'string', required: true, description: '任务单号' },
        sha256: { type: 'string', description: '已合入补丁 SHA-256' },
      },
      run: controlAction('revert'),
    },
    {
      id: 'delete', slash: null, aliases: [], legacy: true,
      title: '删除任务', desc: '删除已结束的任务记录与补丁归档', argHint: '<单号>',
      kind: 'job', scope: ['job'],
      surfaces: { vc: null, mcp: 'control', ui: true }, auth: 'any', pinned: 0,
      args: { id: { type: 'string', required: true, description: '任务单号' } },
      check(ctx = {}) {
        const j = findJobMaybe(ctx.job);
        if (j && !TERMINAL_STATUS.has(j.status)) return '任务还在跑，先取消';
        return '';
      },
      run: controlAction('delete'),
    },
    {
      id: 'patrol', slash: null, aliases: [], legacy: true,
      title: '触发巡检', desc: '在控制台触发一次夜间巡检', argHint: '',
      kind: 'job', scope: ['global'],
      surfaces: { vc: 'patrol', mcp: null, ui: true }, auth: 'window', pinned: 0,
      args: {},
      run: async (ctx = {}) => delegate(ctx, '/flow/patrol', 'POST', null, { action: 'run' }),
    },
    {
      id: 'usage', slash: null, aliases: [], legacy: true,
      title: '每周用量', desc: '查看各执行者近期周用量与成本月账小结', argHint: '[--weeks N]',
      kind: 'panel', readonly: true, scope: ['global'],
      surfaces: { vc: null, mcp: 'usage', ui: true }, auth: 'any', pinned: 0,
      args: { weeks: { type: 'integer', description: '查看最近几周（默认 2）' } },
      run: async (ctx = {}, args = {}) => delegate(ctx, '/flow/usage', 'GET', { weeks: args.weeks || 2 }),
    },
    {
      id: 'rules', slash: null, aliases: [], legacy: true,
      title: '打回规则', desc: '查询候选问题、规则列表或由主控起草与撤回草稿', argHint: '',
      kind: 'panel', scope: ['project', 'global'],
      surfaces: { vc: null, mcp: 'rules', ui: true }, auth: 'any', pinned: 0,
      args: {
        action: { type: 'string', description: 'list / candidates / draft / withdraw' },
        repo: { type: 'string', description: '仓库标识' },
        id: { type: 'string', description: '草稿或规则 ID' },
      },
      run: async (ctx = {}, args = {}) => {
        const act = args.action || 'list';
        if (act === 'list') return delegate(ctx, '/flow/rules', 'GET');
        if (act === 'candidates') return delegate(ctx, '/flow/rules', 'GET', { action: 'candidates', repo: args.repo || '' });
        if (act === 'draft' || act === 'withdraw') return delegate(ctx, '/flow/rule-drafts', 'POST', null, args);
        return delegate(ctx, '/flow/rules', 'POST', null, args);
      },
    },
    {
      id: 'lessons', slash: null, aliases: [], legacy: true,
      title: '踩坑清单', desc: '查看、手记或移除按仓库记录的踩坑条目', argHint: '',
      kind: 'panel', scope: ['project', 'global'],
      surfaces: { vc: null, mcp: 'lessons', ui: true }, auth: 'any', pinned: 0,
      args: {
        action: { type: 'string', description: 'list、add 或 forget' },
        repo: { type: 'string', description: '仓库路径' },
        id: { type: 'string', description: '条目 ID' },
        fp: { type: 'string', description: '条目指纹（forget 时带上，对不上不删）' },
        text: { type: 'string', description: '要记的教训（add，6–300 字）' },
        title: { type: 'string', description: '标题（add，可不填）' },
        scope: { type: 'object', description: '适用的文件后缀、目录或平台（不填就不限）' },
      },
      run: async (ctx = {}, args = {}) => {
        if (args.action === 'forget') return delegate(ctx, '/flow/lessons', 'POST', null, { action: 'forget', id: args.id || '', fp: args.fp || '' });
        if (args.action === 'add') return delegate(ctx, '/flow/lessons', 'POST', null, { action: 'add', repo: args.repo || ctx.cwd || '', text: args.text || '', title: args.title || '', scope: args.scope });
        return delegate(ctx, '/flow/lessons', 'GET', { repo: args.repo || ctx.cwd || '' });
      },
    },
    {
      id: 'steps', slash: null, aliases: [], legacy: true,
      title: '外部步骤卡', desc: '在「需要你处理」里放外部步骤 / 告知卡（2e ① B1），或看现有的卡', argHint: '',
      kind: 'panel', scope: ['global'],
      surfaces: { vc: null, mcp: 'steps', ui: true }, auth: 'any', pinned: 0,
      args: {
        action: { type: 'string', description: 'list 或 add' },
        kind: { type: 'string', description: 'step（外部步骤）或 notice（告知）' },
        title: { type: 'string', description: '标题（≤60 字）' },
        text: { type: 'string', description: '说明（≤300 字）' },
        url: { type: 'string', description: '外链，只认 https://' },
      },
      run: async (ctx = {}, args = {}) => {
        if (args.action === 'add') return delegate(ctx, '/flow/steps', 'POST', null, { action: 'add', kind: args.kind || 'step', title: args.title || '', text: args.text || '', url: args.url || '' });
        return delegate(ctx, '/flow/steps', 'GET');
      },
    },
    {
      id: 'nodes', slash: null, aliases: [], legacy: true,
      title: '节点列表', desc: '列出执行节点、登记项目、执行者与在线并发', argHint: '',
      kind: 'panel', readonly: true, scope: ['global'],
      surfaces: { vc: null, mcp: 'flow_nodes', ui: true }, auth: 'any', pinned: 0,
      args: {},
      run: async (ctx = {}) => delegate(ctx, '/flow/nodes', 'GET'),
    },
    {
      id: 'executors', slash: null, aliases: [], legacy: true,
      title: '执行者与冷却', desc: '列出可用执行者安装登录状态、档位模型与冷却列表', argHint: '',
      kind: 'panel', readonly: true, scope: ['global'],
      surfaces: { vc: null, mcp: 'executors', ui: true }, auth: 'any', pinned: 0,
      args: {},
      run: async (ctx = {}) => {
        const s = await delegate(ctx, '/flow/status', 'GET');
        return { executors: s.executors || [], cooling: s.cooling || [] };
      },
    },
    {
      id: 'wait', slash: null, aliases: [], legacy: true,
      title: '等待任务', desc: '查询一组任务是否已结束', argHint: '',
      kind: 'job', scope: ['job', 'global'],
      surfaces: { vc: null, mcp: 'wait', ui: false }, auth: 'any', pinned: 0,
      args: { ids: { type: 'array', description: '等待的任务单号数组' } },
      run: async (ctx = {}, args = {}) => {
        const s = await delegate(ctx, '/flow/status', 'GET');
        const ids = Array.isArray(args.ids) && args.ids.length ? args.ids.map(String) : [];
        const jobs = ids.length ? (s.jobs || []).filter(j => ids.includes(j.id)) : (s.jobs || []).filter(j => !TERMINAL_STATUS.has(j.status));
        return { jobs, done: jobs.every(j => TERMINAL_STATUS.has(j.status)) };
      },
    },
    {
      id: 'pipes', slash: null, aliases: [], legacy: true,
      title: '多步流程', desc: '列出或启动预设的多步流程及流程运行记录', argHint: '',
      kind: 'job', scope: ['project', 'global'],
      surfaces: { vc: null, mcp: 'pipes', ui: true }, auth: 'any', pinned: 0,
      args: { action: { type: 'string', description: 'list / run / runs / continue / stop' }, id: { type: 'string' }, name: { type: 'string' }, cwd: { type: 'string' }, prompt: { type: 'string' }, verify: { type: 'string' } },
      run: async (ctx = {}, args = {}) => {
        const act = args.action || 'list';
        const via = ctx?.via || 'pipes';
        if (act === 'list') return delegate(ctx, '/flow/pipes', 'GET');
        if (act === 'runs') return delegate(ctx, '/flow/runs', 'GET');
        if (act === 'run') return delegate(ctx, '/flow/pipes', 'POST', null, { ...args, action: 'run', via });
        return delegate(ctx, '/flow/runs', 'POST', null, { action: act, id: args.id, via });
      },
    },
    {
      id: 'templates', slash: null, aliases: [], legacy: true,
      title: '任务模板', desc: '列出、保存、删除或按模板派单', argHint: '',
      kind: 'job', scope: ['project', 'global'],
      surfaces: { vc: null, mcp: 'templates', ui: true }, auth: 'any', pinned: 0,
      args: { action: { type: 'string', description: 'list / run / save / delete' }, id: { type: 'string' }, name: { type: 'string' } },
      run: async (ctx = {}, args = {}) => {
        if ((args.action || 'list') === 'list') return delegate(ctx, '/flow/templates', 'GET');
        return delegate(ctx, '/flow/templates', 'POST', null, args);
      },
    },
    {
      id: 'schedule', slash: null, aliases: [], legacy: true,
      title: '定时任务', desc: '列出或管理定时自动派单任务', argHint: '',
      kind: 'job', scope: ['project', 'global'],
      surfaces: { vc: null, mcp: 'schedule', ui: true }, auth: 'any', pinned: 0,
      args: { action: { type: 'string', description: 'list / save / enable / disable / run / delete' }, id: { type: 'string' } },
      run: async (ctx = {}, args = {}) => {
        if ((args.action || 'list') === 'list') return delegate(ctx, '/flow/schedules', 'GET');
        return delegate(ctx, '/flow/schedules', 'POST', null, args);
      },
    },
    {
      id: 'master-handoff', slash: null, aliases: [], legacy: true,
      title: '主控交接', desc: '读取或留下主控交接备忘说明', argHint: '',
      kind: 'panel', scope: ['chat', 'global'],
      surfaces: { vc: null, mcp: 'handoff', ui: true }, auth: 'any', pinned: 0,
      args: { action: { type: 'string', description: 'read 或 note' }, text: { type: 'string', description: '交接内容' } },
      run: async (ctx = {}, args = {}) => {
        if (args.action === 'note') return delegate(ctx, '/flow/handoff', 'POST', null, { text: args.text || '' });
        return delegate(ctx, '/flow/handoff', 'GET');
      },
    },
    {
      id: 'tools-list', slash: null, aliases: [],
      title: '技能与工具列表', desc: '只读查看三家（Claude / Codex / 反重力）已安装的 MCP 插件与 Skills 对照表', argHint: '[节点名]',
      kind: 'panel', readonly: true, scope: ['global'],
      surfaces: { vc: null, mcp: 'tools_list', ui: true }, auth: 'any', pinned: 0,
      args: {
        node: { type: 'string', description: '可选节点名，不填查当前控制面' },
      },
      run: async (ctx = {}, args = {}) => delegate(ctx, '/flow/tools', 'GET', { node: args.node || ctx.node || '' }),
    },
    {
      id: 'tools-install', slash: null, aliases: [],
      title: '安装技能与工具', desc: '在控制台窗口安装 MCP 插件或 Skill', argHint: '',
      kind: 'panel', scope: ['global'],
      surfaces: { vc: null, mcp: null, ui: true }, auth: 'window', pinned: 0,
      args: {
        node: { type: 'string', description: '目标节点名' },
        to: { type: 'array', description: '目标执行者列表' },
      },
      run: async (ctx = {}, args = {}) => delegate(ctx, '/flow/tools', 'POST', null, { ...args, action: 'tools-install' }),
    },
    {
      id: 'tools-sync', slash: null, aliases: [],
      title: '同步技能与工具', desc: '在控制台窗口跨执行者同步 MCP 插件或 Skill', argHint: '',
      kind: 'panel', scope: ['global'],
      surfaces: { vc: null, mcp: null, ui: true }, auth: 'window', pinned: 0,
      args: {
        node: { type: 'string', description: '目标节点名' },
        key: { type: 'string', description: '条目 key' },
        to: { type: 'array', description: '目标执行者列表' },
      },
      run: async (ctx = {}, args = {}) => delegate(ctx, '/flow/tools', 'POST', null, { ...args, action: 'tools-sync' }),
    },
    {
      id: 'tools-remove', slash: null, aliases: [],
      title: '移除技能与工具', desc: '在控制台窗口移除由回环安装的 MCP 插件或 Skill', argHint: '',
      kind: 'panel', scope: ['global'],
      surfaces: { vc: null, mcp: null, ui: true }, auth: 'window', pinned: 0,
      args: {
        node: { type: 'string', description: '目标节点名' },
        key: { type: 'string', description: '条目 key' },
        to: { type: 'array', description: '目标执行者列表' },
      },
      run: async (ctx = {}, args = {}) => delegate(ctx, '/flow/tools', 'POST', null, { ...args, action: 'tools-remove' }),
    },
    {
      id: 'tools-upgrade', slash: null, aliases: [],
      title: '升级技能与工具', desc: '在控制台窗口升级 MCP 插件或 Skill 版本', argHint: '',
      kind: 'panel', scope: ['global'],
      surfaces: { vc: null, mcp: null, ui: true }, auth: 'window', pinned: 0,
      args: {
        node: { type: 'string', description: '目标节点名' },
        to: { type: 'array', description: '目标执行者列表' },
      },
      run: async (ctx = {}, args = {}) => delegate(ctx, '/flow/tools', 'POST', null, { ...args, action: 'tools-upgrade' }),
    },
    {
      id: 'tools-check', slash: null, aliases: [],
      title: '检查 MCP 服务', desc: '在控制台窗口检查已安装的 MCP 服务是否可用', argHint: '',
      kind: 'panel', scope: ['global'],
      surfaces: { vc: null, mcp: null, ui: true }, auth: 'window', pinned: 0,
      args: {
        node: { type: 'string', description: '目标节点名' },
        tool: { type: 'string', description: '执行者名称' },
        key: { type: 'string', description: '条目 key' },
      },
      run: async (ctx = {}, args = {}) => delegate(ctx, '/flow/tools', 'POST', null, { ...args, action: 'tools-check' }),
    },
  ];

  function authWhy(item, source) {
    if (item.auth === 'window' && !isWindowSource(source)) return '只有窗口能做，命令行请去窗口点';
    if (item.auth === 'master' && !isMasterSource(source)) return '只有主控能调用这个动作';
    return '';
  }

  function evaluate(item, ctx = {}) {
    const aWhy = authWhy(item, ctx.source || 'console');
    if (aWhy) return { enabled: false, why: aWhy, authFailed: true };
    const cRes = item.check ? item.check(ctx) : '';
    if (cRes) {
      if (typeof cRes === 'object') {
        const { why, ...extra } = cRes;
        return { enabled: false, why: why || '', authFailed: false, extra };
      }
      return { enabled: false, why: cRes, authFailed: false };
    }
    return { enabled: true, why: '', authFailed: false };
  }

  function staticFields(item) {
    return {
      id: item.id,
      slash: item.slash,
      aliases: [...item.aliases],
      title: item.title,
      desc: item.desc,
      argHint: item.argHint,
      kind: item.kind,
      ...(item.readonly && { readonly: true }),
      scope: [...item.scope],
      surfaces: { ...item.surfaces },
      auth: item.auth,
      args: item.args,
      pinned: item.pinned,
    };
  }

  function list(ctx = {}) {
    return items.map(item => {
      const { enabled, why } = evaluate(item, ctx);
      return { ...staticFields(item), enabled, why };
    });
  }

  async function act(actionId, ctx = {}, args = {}) {
    const item = items.find(x => x.id === actionId);
    if (!item) throw fault(404, '没有这个动作：' + String(actionId || ''));
    if ((item.kind === 'ui' || item.kind === 'nav') && !item.run) {
      throw fault(400, '这是界面动作', { why: '这是界面动作' });
    }
    const callArgs = args || {};
    const effCtx = { ...ctx };
    for (const key of ['job', 'chat', 'node', 'project', 'cwd']) {
      if (!effCtx[key] && typeof callArgs[key] === 'string' && callArgs[key]) effCtx[key] = callArgs[key];
    }
    // 主控（MCP 来源）只能调表里给了 MCP 工具名的动作：compact / btw 这类不给主控的，绕过工具清单直接打 /flow/act 也不行
    if (isMasterSource(effCtx.source) && !item.surfaces?.mcp) {
      const why = '这个动作不给主控用';
      throw fault(403, why, { why });
    }
    const state = evaluate(item, effCtx);
    if (state.authFailed) throw fault(403, state.why, { why: state.why });
    if (!item.legacy && !state.enabled) throw fault(409, state.why, { why: state.why, ...(state.extra || {}) });
    try {
      return await item.run(effCtx, callArgs);
    } catch (e) {
      if (e.status && !e.why) e.why = e.message;
      throw e;
    }
  }

  registryRef = { items, list, act, evaluate };
  return registryRef;
}

const defaultRegistry = buildActions();

module.exports = {
  ACTIONS: defaultRegistry.items,
  list: defaultRegistry.list,
  createRegistry: buildActions,
  rankFiles,
  isPrivatePath,
  normalizeRelPath,
  parseTarget,
  createFileCache,
  listProjectFiles,
  collectProjectFacts,
  parseGithubOrigin,
  FILE_LIST_DEFAULT,
  FILE_LIST_MAX,
  FILE_TOTAL_CAP,
};
