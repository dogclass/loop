'use strict';
// ============================================================================
// 自动存档（影子仓库）：VPS 上每个「双向」同步文件夹配一个 git 仓库，仓库放在 ~/.config/vpsc/shadow/<文件夹ID>.git，
// 不在项目里、不进同步、和项目自己的 .git 毫无关系（本机的 .git 照旧不同步、本机正式提交）。
//
//   Claude 收到一条消息（UserPromptSubmit）→ 先把「轮间改动」存一档（本机同步过来的、手动改的）
//   Claude 这一轮做完（Stop）            → 把这一轮的改动存一档，标题是那条消息
//   控制台：按轮看改动、撤销某一轮、回到某一轮之前 / 之后（结果写回 VPS 文件夹，Syncthing 自动同步回本机）
//
// 哪些文件夹：Syncthing 里 VPS 这边是 sendreceive 的（= 同步页的「双向」）；Claude 的 cwd 在文件夹里、或文件夹在 cwd 里才存。
// 不存：Syncthing 忽略的、项目 .gitignore 忽略的、node_modules 等、超过 5 MB 的文件（记成「大文件不存档」）。
// 钩子脚本是 shadow-hook.js（只把活交给 `node shadow.js hook`，自己马上退出，不拖慢 Claude）。
// ============================================================================
const fs = require('fs');
const fsp = fs.promises;
const crypto = require('crypto');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { writeJson, writeText } = require('./jsonfile.js');

const HOME = os.homedir();
const DIR = path.join(HOME, '.config', 'vpsc', 'shadow');
const CONF = path.join(DIR, 'conf.json');
const SESS = path.join(DIR, 'sessions');
const LOG = path.join(DIR, 'shadow.log');
const BIG = 5 << 20; // 单个文件超过 5 MB 不存档
const MAX_PATCH = 300 << 10;
const HASH_RE = /^[0-9a-f]{7,40}$/;
const FIXED = ['.git', '.stfolder', '.stversions', '.stignore', '.syncthing.*.tmp', '~syncthing~*', '*.sync-conflict-*', 'node_modules', '.venv', '__pycache__'];

let syncRest = null; // 懒加载：钩子进程也用这个文件，别一启动就拉 sync.js
const rest = (...a) => (syncRest || (syncRest = require('./sync.js').rest))(...a);

function log(msg) {
  try {
    fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
    try { if (fs.statSync(LOG).size > 256e3) fs.renameSync(LOG, LOG + '.1'); } catch { /* 没有 */ }
    fs.appendFileSync(LOG, `${new Date().toISOString()} ${msg}\n`, { mode: 0o600 });
  } catch { /* 忽略 */ }
}

async function conf() {
  try { return { on: true, ...JSON.parse(await fsp.readFile(CONF, 'utf8')) }; } catch { return { on: true }; }
}
async function setConf(c) {
  await fsp.mkdir(DIR, { recursive: true, mode: 0o700 });
  if (!writeText(CONF, JSON.stringify(c) + '\n')) throw new Error('自动存档配置保存失败');
}

// ---------------------------------------------------------------- git
const gitDir = (id) => path.join(DIR, id + '.git');
function git(f, args, { timeout = 180e3, max = 64 << 20, input = null, env = {} } = {}) {
  return new Promise((resolve) => {
    const cp = execFile('git', ['-c', 'core.quotepath=false', '-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false', '-c', 'core.fsmonitor=false',
      '-c', 'user.name=vpsc', '-c', 'user.email=vpsc@localhost', '-c', 'commit.gpgsign=false', '-c', 'gc.autoDetach=false', ...args], { windowsHide: true,
      cwd: f.path, timeout, maxBuffer: max,
      env: { ...process.env, GIT_DIR: gitDir(f.id), GIT_WORK_TREE: f.path, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C.UTF-8', LANG: 'C.UTF-8', ...env },
    }, (err, stdout, stderr) => resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, out: String(stdout), err: String(stderr).trim() }));
    if (input != null) cp.stdin.end(input); else cp.stdin.end();
  });
}
async function gitOk(f, args, opts) {
  const r = await git(f, args, opts);
  if (r.code !== 0) throw new Error(`git ${args[0]} 失败：${(r.err || r.out).split('\n').slice(-3).join(' ').slice(0, 300)}`);
  return r.out;
}
const hasRepo = (f) => fs.existsSync(path.join(gitDir(f.id), 'HEAD'));
async function hasHead(f) { return (await git(f, ['rev-parse', '-q', '--verify', 'HEAD'])).code === 0; }

// ---------------------------------------------------------------- 文件夹
async function folders() {
  const r = await rest('GET', '/rest/config/folders', null, { timeout: 5e3 });
  if (r.status !== 200) throw new Error('同步服务 HTTP ' + r.status);
  return r.body.filter((x) => x.type === 'sendreceive').map((x) => ({ id: x.id, path: path.resolve(x.path.replace(/^~(?=\/|$)/, HOME)), label: x.label || '' }));
}
async function folderById(id) {
  if (!/^[\w.-]{1,64}$/.test(id || '')) throw new Error('文件夹 ID 不对');
  const f = (await folders()).find((x) => x.id === id);
  if (!f) throw new Error('不是双向同步文件夹：' + id);
  return f;
}
const inside = (a, b) => a === b || a.startsWith(b.endsWith('/') ? b : b + '/'); // a 在 b 里
async function foldersFor(cwd) {
  let c = path.resolve(cwd || HOME);
  try { c = await fsp.realpath(c); } catch { /* 用原样 */ }
  const out = [];
  for (const f of await folders()) {
    let p = f.path; try { p = await fsp.realpath(p); } catch { continue; } // 文件夹还没建出来
    if (inside(c, p) || inside(p, c)) out.push(f);
  }
  return out;
}

// Syncthing 忽略规则 → gitignore：去掉 (?i)/(?d)；Syncthing 是「先匹配的算」、git 是「后匹配的算」，所以倒过来写；
// 白名单（!/a/b 加 *）要把上级目录一层层放出来，git 才会进去找
function gEsc(rel) { return '/' + rel.replace(/[\\*?[\]!#]/g, (c) => '\\' + c).replace(/ $/, '\\ '); }
function toGitignore(lines) {
  const L = [];
  for (const raw of lines || []) {
    let l = String(raw).trim();
    if (!l || l.startsWith('//') || l.startsWith('#')) continue;
    let neg = false;
    for (;;) {
      if (l.startsWith('!')) { neg = true; l = l.slice(1); } else if (/^\(\?[id]\)/.test(l)) l = l.slice(4); else break;
    }
    if (l) L.push({ neg, l });
  }
  const star = L.some((x) => !x.neg && (x.l === '*' || x.l === '**'));
  const out = [];
  for (const { neg, l } of L.reverse()) {
    if (!neg) { out.push(l); continue; }
    if (star && l.startsWith('/')) {
      const parts = l.slice(1).split('/').filter(Boolean);
      for (let i = 0; i < parts.length - 1; i++) { const pre = '/' + parts.slice(0, i + 1).join('/'); out.push('!' + pre + '/', pre + '/*'); }
      out.push('!' + l, '!' + l.replace(/\/$/, '') + '/**');
    } else out.push('!' + l);
  }
  return out;
}

const bigFile = (id) => path.join(DIR, id + '.big.json');
async function readBig(id) { try { return JSON.parse(await fsp.readFile(bigFile(id), 'utf8')); } catch { return []; } }

async function writeExclude(f, big, { restFn = rest, gitDirFn = gitDir } = {}) {
  let r;
  try {
    r = await restFn('GET', '/rest/db/ignores?folder=' + encodeURIComponent(f.id), null, { timeout: 5e3 });
  } catch (e) {
    log(`${f.id} 取忽略规则失败：${e.message}`);
    throw new Error('取同步忽略规则失败：' + (e.message || String(e)));
  }
  if (!r || r.status !== 200) {
    const code = r ? r.status : 'unknown';
    log(`${f.id} 取忽略规则失败：HTTP ${code}`);
    throw new Error('取同步忽略规则失败：HTTP ' + code);
  }
  const ign = r.body?.ignore || [];
  const extra = ((await conf()).extra || {})[f.id] || [];
  const txt = ['# 由 VPS 控制台生成（自动存档），每次存档前重写', ...FIXED, '# 同步忽略规则', ...toGitignore(ign), '# 控制台里设的「不存档」', ...extra, '# 大文件不存档', ...big.map(gEsc), ''].join('\n');
  const file = path.join(gitDirFn(f.id), 'info', 'exclude');
  await fsp.mkdir(path.dirname(file), { recursive: true });
  let old = ''; try { old = await fsp.readFile(file, 'utf8'); } catch { /* 第一次 */ }
  if (old !== txt && !writeText(file, txt, { preserveMode: true })) throw new Error('存档忽略规则保存失败');
}

async function ensureRepo(f) {
  if (hasRepo(f)) return;
  await fsp.mkdir(DIR, { recursive: true, mode: 0o700 });
  await gitOk(f, ['-c', 'init.defaultBranch=main', 'init', '-q', '--template=']);
  log(`${f.id} 建了影子仓库 ${f.path}`);
}

// ---------------------------------------------------------------- 锁（同一个文件夹同一时间只做一件事）
const STALE_LOCK_MS = 15 * 60e3;
async function tryAcquireLockFile(lock, owner) {
  const fh = await fsp.open(lock, 'wx', 0o600);
  try { await fh.write(owner); } finally { await fh.close(); }
}
async function releaseLockFile(lock, owner) {
  try {
    const cur = await fsp.readFile(lock, 'utf8');
    if (cur === owner) await fsp.unlink(lock);
  } catch { /* 锁可能已被释放 */ }
}
async function withLock(f, fn, waitMs = 90e3, {
  lockDir = DIR,
  lockPath = null,
  staleMs = STALE_LOCK_MS,
  now = Date.now,
  wait = (ms) => new Promise((r) => setTimeout(r, ms)),
} = {}) {
  const lock = lockPath || path.join(lockDir, f.id + '.git.lock');
  const reapLock = lock + '.reap';
  const owner = `${process.pid}:${crypto.randomBytes(12).toString('hex')}`;
  await fsp.mkdir(path.dirname(lock), { recursive: true, mode: 0o700 });
  const t0 = now();
  for (;;) {
    try { await tryAcquireLockFile(lock, owner); break; } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let isStale = false;
      try { isStale = now() - (await fsp.stat(lock)).mtimeMs > staleMs; } catch { continue; }
      if (isStale) {
        // 原子接管陈旧锁：先独占抢占 .reap，再在 .reap 内二次核对 mtime 并替换主锁，避免多进程同时删锁双进临界区
        let gotReap = false;
        try {
          await tryAcquireLockFile(reapLock, owner);
          gotReap = true;
        } catch (re) {
          if (re.code === 'EEXIST') {
            try {
              if (now() - (await fsp.stat(reapLock)).mtimeMs > 60e3) {
                const dead = reapLock + '.dead.' + process.pid + '.' + crypto.randomBytes(6).toString('hex');
                await fsp.rename(reapLock, dead);
                await fsp.rm(dead, { recursive: true, force: true }).catch(() => { /* 忽略清理残留失败 */ });
              }
            } catch { /* 另一个进程已在处理 */ }
          }
        }
        if (gotReap) {
          let acquired = false;
          try {
            let stillStale = false;
            try { stillStale = now() - (await fsp.stat(lock)).mtimeMs > staleMs; } catch { stillStale = false; }
            if (stillStale) {
              const stale = lock + '.stale.' + process.pid + '.' + crypto.randomBytes(6).toString('hex');
              await fsp.rename(lock, stale);
              await fsp.rm(stale, { recursive: true, force: true }).catch(() => { /* 忽略清理旧锁失败 */ });
              await tryAcquireLockFile(lock, owner);
              acquired = true;
            }
          } catch { /* 竞争落败，回到外层重试 */ }
          finally { await releaseLockFile(reapLock, owner); }
          if (acquired) break;
          continue;
        }
      }
      if (now() - t0 > waitMs) throw new Error('这个文件夹正在存档，稍后再试');
      await wait(300);
    }
  }
  try { return await fn(); } finally { await releaseLockFile(lock, owner); }
}

// ---------------------------------------------------------------- 存档
const KIND = { base: '初始存档', gap: '轮间改动', round: 'Claude 这一轮', manual: '手动存档', undo: '撤销', restore: '回到', pre: '操作前的改动' };
const oneLine = (s, n = 80) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };

// 不加锁，调用方负责；返回新存档的 hash，没改动返回 ''
async function snapLocked(f, kind, meta = {}, title = '', deps = {}) {
  const runGit = deps.git || git;
  const runGitOk = deps.gitOk || (async (folder, args, opts) => {
    const r = await runGit(folder, args, opts);
    if (r.code !== 0) throw new Error(`git ${args[0]} 失败：${(r.err || r.out).split('\n').slice(-3).join(' ').slice(0, 300)}`);
    return r.out;
  });
  const gitDirFn = deps.gitDir || gitDir;
  const restFn = deps.rest || rest;
  const bigPath = deps.bigFile || bigFile;
  const ensure = deps.ensureRepo || (async (folder) => {
    if (fs.existsSync(path.join(gitDirFn(folder.id), 'HEAD'))) return;
    await fsp.mkdir(path.dirname(gitDirFn(folder.id)), { recursive: true, mode: 0o700 });
    await runGitOk(folder, ['-c', 'init.defaultBranch=main', 'init', '-q', '--template=']);
    log(`${folder.id} 建了影子仓库 ${folder.path}`);
  });
  await ensure(f);
  let savedBig = [];
  try { savedBig = JSON.parse(await fsp.readFile(bigPath(f.id), 'utf8')); } catch { savedBig = []; }
  let big = savedBig.filter((r) => { try { return fs.statSync(path.join(f.path, r)).size > BIG; } catch { return false; } });
  await writeExclude(f, big, { restFn, gitDirFn });
  // 新出现 / 改大了的大文件：记下来、从存档里拿掉
  const ls = await runGitOk(f, ['ls-files', '-z', '-o', '-m', '--exclude-standard']);
  const nb = [];
  for (const r of ls.split('\0').filter(Boolean)) {
    try { const st = await fsp.lstat(path.join(f.path, r)); if (st.isFile() && st.size > BIG && !big.includes(r)) nb.push(r); } catch { /* 删了 */ }
  }
  if (nb.length) {
    big = [...big, ...nb].sort();
    await writeExclude(f, big, { restFn, gitDirFn });
    for (let i = 0; i < nb.length; i += 200) await runGit(f, ['rm', '-q', '--cached', '--ignore-unmatch', '--', ...nb.slice(i, i + 200)]);
  }
  if (!writeJson(bigPath(f.id), big, undefined, { preserveMode: true })) log(f.id + ' 大文件清单保存失败，下次存档重建');
  // 规则改了（同步忽略、「不存档」）以后，原先存过的文件从下一档起不再存（工作区文件不动）
  const ign = (await runGit(f, ['ls-files', '-z', '-c', '-i', '--exclude-standard'])).out.split('\0').filter(Boolean);
  for (let i = 0; i < ign.length; i += 200) await runGit(f, ['rm', '-q', '-r', '--cached', '--ignore-unmatch', '--', ...ign.slice(i, i + 200)]);
  await runGitOk(f, ['add', '-A']);
  const first = (await runGit(f, ['rev-parse', '-q', '--verify', 'HEAD'])).code !== 0;
  if (!first && (await runGit(f, ['diff', '--cached', '--quiet'])).code === 0) return '';
  if (first) kind = 'base';
  const m = { kind, t: Date.now(), ...meta };
  const subject = oneLine(title || (kind === 'round' && meta.prompt ? meta.prompt : KIND[kind] || kind), 100);
  await runGitOk(f, ['commit', '-q', '--no-verify', '--allow-empty', '-m', subject || KIND[kind], '-m', 'vpsc-meta: ' + JSON.stringify(m)]);
  return (await runGitOk(f, ['rev-parse', 'HEAD'])).trim();
}
const snap = (f, kind, meta, title) => withLock(f, () => snapLocked(f, kind, meta, title));

// 钩子进程：node shadow.js hook（输入在环境变量 VPSC_SHADOW_JOB）
async function hook(job) {
  if (!(await conf()).on) return;
  const ev = job.ev;
  if (ev !== 'UserPromptSubmit' && ev !== 'Stop') return;
  const sid = /^[\w-]{1,40}$/.test(job.sid || '') ? job.sid : '';
  const sfile = sid ? path.join(SESS, sid + '.json') : '';
  const targets = await foldersFor(job.cwd);
  if (ev === 'UserPromptSubmit' && sfile) {
    await fsp.mkdir(SESS, { recursive: true, mode: 0o700 });
    if (!writeJson(sfile, { prompt: job.prompt, t: job.t, slot: job.slot })) throw new Error('存档会话记录保存失败');
  }
  if (!targets.length) return;
  let st = {};
  if (ev === 'Stop' && sfile) { try { st = JSON.parse(await fsp.readFile(sfile, 'utf8')); } catch { /* 没有开头那条 */ } }
  for (const f of targets) {
    try {
      const h = ev === 'UserPromptSubmit'
        ? await snap(f, 'gap', { slot: job.slot, sid: sid.slice(0, 8) })
        : await snap(f, 'round', { slot: job.slot, sid: sid.slice(0, 8), prompt: oneLine(st.prompt, 400), started: st.t || 0 });
      if (h) log(`${f.id} ${ev === 'Stop' ? 'round' : 'gap'} ${h.slice(0, 8)}`);
    } catch (e) { log(`${f.id} ${ev} 存档失败：${e.message}`); }
  }
  // 顺手清 7 天前的会话记录
  try { for (const n of await fsp.readdir(SESS)) { const p = path.join(SESS, n); if (Date.now() - (await fsp.stat(p)).mtimeMs > 7 * 864e5) await fsp.unlink(p); } } catch { /* 忽略 */ }
}

// ---------------------------------------------------------------- 查看
function parseMeta(body) {
  const m = /^vpsc-meta: (\{.*\})$/m.exec(body || '');
  try { return m ? JSON.parse(m[1]) : {}; } catch { return {}; }
}
async function repoInfo(f) {
  const o = { id: f.id, path: f.path, label: f.label, repo: hasRepo(f), n: 0, last: null, size: 0, big: (await readBig(f.id)).length, dirty: 0 };
  if (!o.repo || !(await hasHead(f))) return o;
  const [cnt, last, objs, st] = await Promise.all([
    git(f, ['rev-list', '--count', 'HEAD']),
    git(f, ['log', '-1', '--format=%H%x1f%ct%x1f%s%x1f%b']),
    git(f, ['count-objects', '-v']),
    git(f, ['status', '--porcelain', '-z', '--untracked-files=all'], { timeout: 30e3 }),
  ]);
  o.n = Number(cnt.out.trim()) || 0;
  const [h, ct, s, b] = last.out.split('\x1f');
  if (h) o.last = { h: h.trim(), t: Number(ct) * 1000, title: s, meta: parseMeta(b) };
  const kv = Object.fromEntries(objs.out.split('\n').map((l) => l.split(': ')).filter((x) => x.length === 2));
  o.size = ((Number(kv.size) || 0) + (Number(kv['size-pack']) || 0)) * 1024;
  if (st.code === 0) o.dirty = st.out.split('\0').filter((x) => /^.. /.test(x)).length;
  return o;
}
async function list() {
  const c = await conf();
  const list = await Promise.all((await folders()).map(repoInfo));
  for (const f of list) f.extra = (c.extra || {})[f.id] || [];
  return { on: c.on, keepDays: KEEP_DAYS, keepMax: KEEP_MAX, folders: list };
}

async function logOf(f, n = 30, skip = 0) {
  if (!hasRepo(f) || !(await hasHead(f))) return { list: [], more: false };
  const r = await gitOk(f, ['log', '--no-renames', '--shortstat', '-n', String(n + 1), '--skip', String(skip), '--format=%x1e%H%x1f%P%x1f%ct%x1f%s%x1f%b%x1f']);
  const list = r.split('\x1e').filter((x) => x.trim()).map((chunk) => {
    const [h, p, ct, s, b, rest] = chunk.split('\x1f');
    const st = /(\d+) files? changed(?:, (\d+) insertions?\(\+\))?(?:, (\d+) deletions?\(-\))?/.exec(rest || '') || [];
    return { h, parents: p.trim() ? p.trim().split(' ') : [], t: Number(ct) * 1000, title: s, meta: parseMeta(b), files: Number(st[1]) || 0, add: Number(st[2]) || 0, del: Number(st[3]) || 0 };
  });
  return { list: list.slice(0, n), more: list.length > n };
}
async function checkHash(f, c) {
  if (!HASH_RE.test(c || '')) throw new Error('存档编号不对');
  const r = await git(f, ['rev-parse', '-q', '--verify', c + '^{commit}']);
  if (r.code) throw new Error('找不到这个存档');
  return r.out.trim();
}
async function show(f, c) {
  c = await checkHash(f, c);
  const [ns, num] = await Promise.all([
    gitOk(f, ['show', '--root', '--no-renames', '--format=', '--name-status', '-z', c]),
    gitOk(f, ['show', '--root', '--no-renames', '--format=', '--numstat', '-z', c]),
  ]);
  const a = ns.split('\0'); const st = {};
  for (let i = 0; i + 1 < a.length; i += 2) if (a[i]) st[a[i + 1]] = a[i][0];
  const files = [];
  for (const rec of num.split('\0').filter(Boolean)) {
    const m = /^(-|\d+)\t(-|\d+)\t([\s\S]*)$/.exec(rec);
    if (m) files.push({ path: m[3], add: m[1] === '-' ? 0 : Number(m[1]), del: m[2] === '-' ? 0 : Number(m[2]), bin: m[1] === '-', st: st[m[3]] || 'M' });
  }
  // 「删除」里文件其实还在、只是现在被忽略的（改了「不存档」、同步排除、变成大文件）→ 标成「不再存档」
  const gone = files.filter((x) => x.st === 'D' && fs.existsSync(path.join(f.path, x.path))).slice(0, 2000);
  if (gone.length) {
    const ci = await git(f, ['check-ignore', '-z', '--stdin', '--no-index'], { input: gone.map((x) => x.path).join('\0') + '\0' });
    const ig = new Set(ci.out.split('\0').filter(Boolean));
    for (const x of gone) if (ig.has(x.path)) x.st = 'U';
  }
  return { h: c, files: files.slice(0, 3000), total: files.length };
}
async function diff(f, c, rel) {
  c = await checkHash(f, c);
  if (typeof rel !== 'string' || !rel || rel.includes('\0')) throw new Error('文件名不对');
  const r = await gitOk(f, ['show', '--root', '--no-renames', '--no-color', '--format=', '-U3', c, '--', ':(literal)' + rel], { max: 32 << 20 });
  return { patch: r.length > MAX_PATCH ? r.slice(0, MAX_PATCH) : r, cut: r.length > MAX_PATCH };
}

// ---------------------------------------------------------------- 撤销 / 回到
// 先把现在的改动存一档（这样「撤销」本身也能再撤销），然后把工作区从 HEAD 切到目标树：
// read-tree -m -u 会改、加、删文件，忽略的文件和大文件不碰。写回 VPS 文件夹后 Syncthing 会同步回本机。
async function applyTree(f, tree, title, meta) {
  const head = (await gitOk(f, ['rev-parse', 'HEAD'])).trim();
  const ht = (await gitOk(f, ['rev-parse', 'HEAD^{tree}'])).trim();
  if (ht === tree) return { ok: true, same: true, h: head };
  const changed = (await gitOk(f, ['diff-tree', '-r', '--no-renames', '--name-only', '-z', ht, tree])).split('\0').filter(Boolean).length;
  await gitOk(f, ['read-tree', '-m', '-u', head, tree]);
  await gitOk(f, ['commit', '-q', '--no-verify', '--allow-empty', '-m', oneLine(title, 100), '-m', 'vpsc-meta: ' + JSON.stringify({ t: Date.now(), ...meta })]);
  return { ok: true, h: (await gitOk(f, ['rev-parse', 'HEAD'])).trim(), changed };
}
async function titleOf(f, c) { return (await gitOk(f, ['log', '-1', '--format=%s', c])).trim(); }

async function undo(f, c) {
  return withLock(f, async () => {
    c = await checkHash(f, c);
    const parent = (await git(f, ['rev-parse', '-q', '--verify', c + '^'])).out.trim();
    if (!parent) throw new Error('初始存档没有上一档，不能撤销；要整体退回请用「回到这一档」');
    const pre = await snapLocked(f, 'pre');
    const head = (await gitOk(f, ['rev-parse', 'HEAD'])).trim();
    // 把「c 的父 → c」这一步反着做到现在的 HEAD 上（三方合并，不碰工作区）
    const r = await git(f, ['merge-tree', '--write-tree', '-z', '--name-only', '--no-messages', '--merge-base=' + c, head, parent]);
    if (r.code === 1) {
      const parts = r.out.split('\0');
      const conflicts = parts.slice(1).filter(Boolean).slice(0, 30);
      return { ok: false, pre, conflicts, error: '这一轮之后这些文件又被改过，没法单独撤销这一轮（什么都没动）；可以用「回到这一轮之前」整体退回' };
    }
    if (r.code !== 0) throw new Error('计算撤销失败：' + (r.err || r.out).slice(0, 300));
    const tree = r.out.split('\0')[0].trim();
    const res = await applyTree(f, tree, '撤销：' + await titleOf(f, c), { kind: 'undo', ref: c });
    return { ...res, pre };
  });
}
async function restore(f, c, which) {
  return withLock(f, async () => {
    c = await checkHash(f, c);
    let target = c;
    if (which === 'before') {
      target = (await git(f, ['rev-parse', '-q', '--verify', c + '^'])).out.trim();
      if (!target) throw new Error('初始存档之前没有存档');
    }
    const pre = await snapLocked(f, 'pre');
    const tree = (await gitOk(f, ['rev-parse', target + '^{tree}'])).trim();
    const res = await applyTree(f, tree, `回到「${await titleOf(f, c)}」${which === 'before' ? '之前' : '之后'}`, { kind: 'restore', ref: c, which: which === 'before' ? 'before' : 'after' });
    return { ...res, pre };
  });
}

// ---------------------------------------------------------------- 清理旧存档
// 只留最近 KEEP_DAYS 天、最多 KEEP_MAX 档：更早的合成一个新的「初始存档」（内容 = 被清掉的里最新那档），
// 留下的每一档内容不变、重新接在它后面（编号会变），然后 gc 把用不到的文件真正删掉。
const KEEP_DAYS = 30, KEEP_MAX = 300;
async function pruneLocked(f, days = KEEP_DAYS, max = KEEP_MAX) {
  if (!(await hasHead(f))) return { pruned: 0 };
  const raw = await gitOk(f, ['log', '--first-parent', '--format=%x1e%H%x1f%T%x1f%at%x1f%ct%x1f%B']);
  const all = raw.split('\x1e').filter((x) => x.trim()).map((c) => { const [h, T, at, ct, ...b] = c.split('\x1f'); return { h, T, at, ct: Number(ct), msg: b.join('\x1f').replace(/\n+$/, '') }; });
  const cut = Date.now() / 1000 - days * 86400;
  let keep = 0;
  while (keep < all.length && keep < max && all[keep].ct >= cut) keep++;
  if (keep === 0) keep = 1; // 至少留最新一档
  if (keep >= all.length - 1) return { pruned: 0 }; // 最多只能清掉根，不值得
  const top = all[keep]; // 被清掉的里最新的一档 → 新的根
  const env = (c) => ({ GIT_AUTHOR_DATE: c.at + ' +0000', GIT_COMMITTER_DATE: c.ct + ' +0000' });
  const ct = (T, parent, msg, c) => gitOk(f, ['commit-tree', T, ...(parent ? ['-p', parent] : []), '-F', '-'], { input: msg, env: env(c) }).then((x) => x.trim());
  let prev = await ct(top.T, '', '初始存档（更早的存档已清理）\n\nvpsc-meta: ' + JSON.stringify({ kind: 'base', pruned: all.length - keep, t: top.ct * 1000 }) + '\n', top);
  for (let i = keep - 1; i >= 0; i--) prev = await ct(all[i].T, prev, all[i].msg + '\n', all[i]);
  const ref = (await gitOk(f, ['symbolic-ref', 'HEAD'])).trim();
  await gitOk(f, ['update-ref', ref, prev, all[0].h]);
  await git(f, ['reflog', 'expire', '--expire=now', '--all']);
  await git(f, ['gc', '-q', '--prune=now'], { timeout: 600e3 });
  log(`${f.id} 清理了 ${all.length - keep} 档，留 ${keep} 档`);
  return { pruned: all.length - keep, kept: keep };
}
const prune = (f, d, m) => withLock(f, () => pruneLocked(f, d, m), 5e3);

// 同步页里删掉的文件夹：影子仓库没人用了。ID 从同步配置里整个消失（改成只上传 / 只下载不算）
// 先记下时间，7 天后还没回来才删（防同步服务一时读错配置把存档全删了）
const ORPHAN_DAYS = 7;
async function pruneOrphans() {
  const r = await rest('GET', '/rest/config/folders', null, { timeout: 5e3 });
  if (r.status !== 200 || !Array.isArray(r.body)) return { removed: [] };
  const live = new Set(r.body.map((x) => x.id));
  let names = [];
  try { names = await fsp.readdir(DIR); } catch { return { removed: [] }; }
  const ids = new Set(names.map((n) => (n.match(/^(.+?)\.(git|big\.json)$/) || [])[1]).filter(Boolean));
  const c = await conf();
  const orphans = { ...(c.orphans || {}) }, extra = { ...(c.extra || {}) };
  const removed = [];
  for (const id of Object.keys(orphans)) if (live.has(id) || !ids.has(id)) delete orphans[id];
  for (const id of ids) {
    if (live.has(id)) continue;
    if (!orphans[id]) { orphans[id] = Date.now(); log(`${id} 同步里已没有这个文件夹，${ORPHAN_DAYS} 天后删它的存档`); continue; }
    if (Date.now() - orphans[id] < ORPHAN_DAYS * 864e5) continue;
    await fsp.rm(gitDir(id), { recursive: true, force: true });
    await fsp.rm(bigFile(id), { force: true });
    delete orphans[id]; delete extra[id];
    removed.push(id);
    log(`${id} 文件夹已删 ${ORPHAN_DAYS} 天，存档已清掉`);
  }
  const changed = JSON.stringify(orphans) !== JSON.stringify(c.orphans || {}) || removed.length;
  if (changed) await setConf({ ...c, orphans, extra });
  return { removed, pending: Object.keys(orphans) };
}

// 清空存档历史：删掉影子仓库，从现在的样子重新开始
async function reset(f) {
  return withLock(f, async () => {
    await fsp.rm(gitDir(f.id), { recursive: true, force: true });
    await fsp.rm(bigFile(f.id), { force: true });
    const h = await snapLocked(f, 'base');
    return { ok: true, h };
  });
}

// ---------------------------------------------------------------- agent 里用：钩子保持装好、新的双向文件夹先建一个初始存档
module.exports = function shadow({ listSlotNames, slotPaths }) {
  const hooks = require('./hooks.js')({ script: path.join(HOME, 'vps-console', 'shadow-hook.js'), evs: ['UserPromptSubmit', 'Stop'], listSlotNames, slotPaths });
  const S = { at: 0, busy: false, err: '', pruneAt: 0 };
  async function ensure(force) {
    if (S.busy || (!force && Date.now() - S.at < 60e3)) return;
    S.busy = true; S.at = Date.now();
    try {
      const c = await conf();
      const hs = await hooks.status();
      if (c.on ? !hs.all : hs.slots.some((x) => x.on)) await hooks.setup(c.on);
      if (c.on) {
        for (const f of await folders()) {
          if (hasRepo(f) && await hasHead(f)) continue;
          if (!fs.existsSync(f.path)) continue;
          const h = await snap(f, 'base').catch((e) => { log(`${f.id} 初始存档失败：${e.message}`); return ''; });
          if (h) log(`${f.id} base ${h.slice(0, 8)}`);
        }
        if (Date.now() - S.pruneAt > 864e5) {
          S.pruneAt = Date.now();
          for (const f of await folders()) if (hasRepo(f)) await prune(f).catch((e) => log(`${f.id} 清理失败：${e.message}`));
        }
      }
      // 删掉的文件夹的存档：自动存档关着也照样清（每 5 分钟看一次，只是记时间 / 到期才删，很轻）
      await pruneOrphans().catch((e) => log(`清理已删文件夹的存档失败：${e.message}`));
      S.err = '';
    } catch (e) { S.err = e.message; } finally { S.busy = false; }
  }
  setTimeout(() => ensure(true), 8e3).unref();
  setInterval(() => ensure(true), 5 * 60e3).unref();

  async function handle(req, res, p, M, q, send, readBody) {
    if (!p.startsWith('/shadow/')) return false;
    try {
      if (p === '/shadow/list' && M === 'GET') { ensure(false); return send(res, 200, { ...(await list()), hooks: (await hooks.status()).all, err: S.err, busy: S.busy }), true; }
      if (p === '/shadow/log' && M === 'GET') return send(res, 200, await logOf(await folderById(q.get('folder')), Math.min(100, Number(q.get('n')) || 30), Math.max(0, Number(q.get('skip')) || 0))), true;
      if (p === '/shadow/show' && M === 'GET') return send(res, 200, await show(await folderById(q.get('folder')), q.get('c'))), true;
      if (p === '/shadow/diff' && M === 'GET') return send(res, 200, await diff(await folderById(q.get('folder')), q.get('c'), q.get('path'))), true;
      if (M !== 'POST') return false;
      const b = await readBody(req);
      if (p === '/shadow/conf') {
        const c = await conf();
        if (typeof b.on === 'boolean') { c.on = b.on; await setConf(c); await hooks.setup(b.on); ensure(true); }
        if (b.folder && Array.isArray(b.extra)) {
          const f = await folderById(b.folder);
          const lines = b.extra.map((x) => String(x).trim()).filter((x) => x && !/[\r\n]/.test(x)).slice(0, 200);
          c.extra = { ...(c.extra || {}), [f.id]: lines };
          if (!lines.length) delete c.extra[f.id];
          await setConf(c);
        }
        return send(res, 200, { ok: true, ...(await conf()) }), true;
      }
      const f = await folderById(b.folder);
      if (p === '/shadow/snap') { const h = await snap(f, 'manual'); return send(res, 200, { ok: true, h, same: !h }), true; }
      if (p === '/shadow/undo') return send(res, 200, await undo(f, b.c)), true;
      if (p === '/shadow/restore') return send(res, 200, await restore(f, b.c, b.which)), true;
      if (p === '/shadow/reset') return send(res, 200, await reset(f)), true;
      if (p === '/shadow/prune') return send(res, 200, await prune(f, Math.max(0, Number(b.days ?? KEEP_DAYS)), Math.max(1, Number(b.max) || KEEP_MAX))), true;
    } catch (e) { return send(res, 400, { error: e.message }), true; }
    return false;
  }
  return { handle, ensure };
};
module.exports.toGitignore = toGitignore;
module.exports.pruneOrphans = pruneOrphans;
module.exports.withLock = withLock;
module.exports.snapLocked = snapLocked;
module.exports.writeExclude = writeExclude;

if (require.main === module) {
  const cmd = process.argv[2];
  if (cmd === 'hook') {
    let job = {};
    try { job = JSON.parse(process.env.VPSC_SHADOW_JOB || '{}'); } catch { /* 坏了就不做 */ }
    hook(job).catch((e) => log('hook 出错：' + e.message)).finally(() => process.exit(0));
  } else { console.error('用法：node shadow.js hook（由 shadow-hook.js 调）'); process.exit(2); }
}
