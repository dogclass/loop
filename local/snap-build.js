'use strict';
// 首次存底分批、可续（存底不卡对话 J2 + D 的预存入口）。
// 几万到几十万个文件的文件夹，第一次 `git add -A` 在 USB 机械盘上要几分钟（实测约 31 秒 / 1 万个）：
//   - 每 5000 个文件 `git add` 一批，每批都把索引写回盘；中途停了（关回环、关机、点跳过）下次从索引接着加，不从头来；
//   - 认出工程类型就把引擎缓存（Unity 的 Library 等，见 project-map.engineExcludes）写进 info/exclude，不进存底；
//   - 同一个文件夹同时只建一份：后来的等前一个（once），选了文件夹就能在后台先存（prebuild）。
// buildFirst 只管「往一个已经 init 好的仓库里分批加、最后提交」，仓库在文件夹里还是外置由调用方的 run 决定。
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const { AsyncLocalStorage } = require('async_hooks');
const pm = require('./project-map.js');

const BATCH = 5000;
// 回环自己建的存底仓库：提交时不顺带跑 Git 自动整理（node-hybrid 同一份）
const NO_GC = ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false'];
const IDENT = ['-c', 'user.name=回环', '-c', 'user.email=loop@localhost', '-c', 'commit.gpgsign=false'];
const ENGINE_HEAD = '# 回环存底：认出的工程类型，引擎自动生成的目录不进存底（删了会自己重建）';
const STALE_LOCK_MS = 60000;

const esc = rel => '/' + rel.replace(/([[\]*?!#\\ ])/g, '\\$1');
const breathe = () => new Promise(resolve => setImmediate(resolve));
const zero = out => String(out ?? '').split('\0').filter(Boolean);

// 把 --git-dir / --work-tree 插在子命令前面（前面的 -c 键值照旧排最前，调用方记的参数还认得出 NO_GC）
function withGlobals(args, globals) {
  let i = 0;
  while (i < args.length && args[i].startsWith('-')) i += args[i] === '-c' || args[i] === '-C' ? 2 : 1;
  return [...args.slice(0, i), ...globals, ...args.slice(i)];
}

/**
 * 往已经 init 好的仓库里分批存底（幂等：已经有提交就直接返回）。
 * @param {object} o
 * @param {string} o.root 文件夹（工作区顶层）；run 的当前目录也应是它，ls-files 列出的路径按它算
 * @param {(args:string[]) => Promise<Buffer|string>} o.run 跑一条 Git，退出码非 0 要抛出；中止由调用方把 signal 接到 run 上
 * @param {AbortSignal} [o.signal]
 * @param {(p:{done:number,total:number,phase:string}) => void} [o.onProgress] phase：list / refresh / add / commit / done
 * @param {number} [o.batch] 每批多少个文件，默认 5000
 * @param {string} [o.message] 提交说明
 * @returns {Promise<{files:number, resumed:boolean, already:boolean}>}
 */
async function buildFirst({ root, run, signal, onProgress = () => {}, batch = BATCH, message = '回环：第一次存底' }) {
  const tell = p => { try { onProgress(p); } catch { /* 进度回调出错不影响存底 */ } };
  signal?.throwIfAborted();
  tell({ done: 0, total: 0, phase: 'list' });
  const [exclude, lock, index] = String(await run(['rev-parse', '--git-path', 'info/exclude', '--git-path', 'index.lock', '--git-path', 'index']))
    .split(/\r?\n/).filter(Boolean).map(p => path.resolve(root, p));
  let head = false;
  try { head = Boolean(String(await run(['rev-parse', '-q', '--verify', 'HEAD^{commit}'])).trim()); } catch { signal?.throwIfAborted(); }
  if (head) { tell({ done: 0, total: 0, phase: 'done' }); return { files: 0, resumed: false, already: true }; }
  await writeEngineExcludes(root, exclude);
  // 上次被强行停下（关机、进程被杀）留下的锁：一分钟以前的就是没人用了
  await dropLock(lock, STALE_LOCK_MS);
  const resumed = fs.existsSync(index);
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'loop-snap-'));
  try {
    let done = 0;
    if (resumed) {
      done = zero(await run(['ls-files', '-z'])).length;
      tell({ done, total: done, phase: 'refresh' });
      await run(['add', '-u']); // 已经加进索引的文件，停下的这段时间可能又改了、删了
    }
    signal?.throwIfAborted();
    const rest = zero(await run(['ls-files', '--others', '--exclude-standard', '-z']));
    const total = done + rest.length;
    tell({ done, total, phase: 'add' });
    const list = path.join(tmp, 'paths');
    for (let i = 0; i < rest.length; i += batch) {
      signal?.throwIfAborted();
      const chunk = rest.slice(i, i + batch);
      await addBatch({ root, run, chunk, list, signal });
      done += chunk.length;
      tell({ done, total, phase: 'add' });
      await breathe();
    }
    signal?.throwIfAborted();
    tell({ done, total, phase: 'commit' });
    await run([...NO_GC, ...IDENT, 'commit', '-q', '--allow-empty', '--no-verify', '-m', message]);
    tell({ done: total, total, phase: 'done' });
    return { files: total, resumed, already: false };
  } catch (e) {
    // 中止时 Git 进程已被结束（run 等进程退出才返回），它来不及删的索引锁这里删掉，下次能立刻接着存
    if (signal?.aborted) await dropLock(lock, 0);
    throw e;
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

// 一批文件交给 git add：路径写进文件（命令行装不下 5000 个路径），按字面匹配（文件名里的 * [ 不当通配符）
async function addBatch({ root, run, chunk, list, signal }) {
  const add = async names => {
    await fsp.writeFile(list, names.join('\0') + '\0'); // guard:ok 临时路径清单，用完即删
    await run(['--literal-pathspecs', 'add', '--pathspec-from-file=' + list, '--pathspec-file-nul']);
  };
  try { await add(chunk); } catch (e) {
    if (signal?.aborted) throw e;
    // 列出来之后又被删掉的文件会让整批失败：去掉不在了的再试一次
    const still = [];
    for (const rel of chunk) if (await fsp.lstat(path.join(root, ...rel.split('/'))).then(() => true, () => false)) still.push(rel);
    if (still.length === chunk.length) throw e;
    if (still.length) await add(still);
  }
}

async function dropLock(lock, age) {
  try {
    const st = await fsp.stat(lock);
    if (Date.now() - st.mtimeMs >= age) await fsp.rm(lock, { force: true });
  } catch { /* 没有锁 */ }
}

// 认出的引擎缓存目录、建到一半的 .loop-building 写进 info/exclude（只写一次）
async function writeEngineExcludes(root, file) {
  let old = ''; try { old = await fsp.readFile(file, 'utf8'); } catch { /* 还没有 */ }
  if (old.includes(ENGINE_HEAD)) return;
  const lines = ['', ENGINE_HEAD, '/' + pm.BUILDING + '/', ...pm.engineExcludes(root).map(rel => esc(rel) + '/')];
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.appendFile(file, lines.join('\n') + '\n');
}

// ---- 文件夹里的存底（派单、旧版 Code 会话）：先建在 .loop-building/.git，建完才改名成 .git ----
// 这样建到一半时文件夹里没有 .git，别处（开聊判断、派单、项目地图）不会把半截仓库当成已存好的底。
const buildingTop = root => path.join(root, pm.BUILDING);
const buildingGitDir = root => path.join(buildingTop(root), '.git');
const gitDirArgs = root => ['--git-dir=' + buildingGitDir(root), '--work-tree=' + root];
// git(cwd, args) 风格的函数包一层：在文件夹里跑、操作建到一半的仓库
const inBuilding = (root, git) => (cwd, args) => git(cwd, withGlobals(args, gitDirArgs(root)));
const isBuilding = root => fs.existsSync(buildingGitDir(root));
// 建到一半的仓库里已经有索引 = 至少存进去一批：失败了也留着，下次接着存
const hasProgress = root => fs.existsSync(path.join(buildingGitDir(root), 'index'));

async function initFolder(root, git) {
  fs.mkdirSync(buildingTop(root), { recursive: true });
  await git(buildingTop(root), ['init', '-q']);
  const gitDir = buildingGitDir(root);
  fs.appendFileSync(path.join(gitDir, 'config'), '\n[gc]\n\tauto = 0\n[maintenance]\n\tauto = false\n'); // guard:ok 回环新建存底仓库的本地配置
  fs.mkdirSync(path.join(gitDir, 'info'), { recursive: true });
  return gitDir;
}

async function finishFolder(root) {
  const to = path.join(root, '.git');
  if (fs.existsSync(to)) throw Error('文件夹里已经有 .git 了（存底期间有人建了仓库）');
  for (let i = 0; ; i++) {
    try { fs.renameSync(buildingGitDir(root), to); break; } catch (e) {
      // 杀毒软件刚好开着里面的文件：等一下再试
      if (i >= 9 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e;
      await new Promise(resolve => setTimeout(resolve, 200 * (i + 1)));
    }
  }
  fs.rmSync(buildingTop(root), { recursive: true, force: true, maxRetries: 3 });
}

function dropFolder(root) {
  try { fs.rmSync(buildingTop(root), { recursive: true, force: true, maxRetries: 3 }); } catch { /* 删不掉就留着，下次接着用 */ }
}

// ---- 同一个文件夹同时只建一份 ----
// 后来的等前一个做完（或失败、中止）再跑自己的：那时多半已经存好，buildFirst 直接返回。
// 同一条调用链里嵌套（prestore → node-hybrid.prepare → ensureRepo）不会自己等自己。
const held = new AsyncLocalStorage();
const tails = new Map();
const progress = new Map();
const keyOf = root => { const p = path.resolve(root); return process.platform === 'win32' ? p.toLowerCase() : p; };

function waitFor(p, signal) {
  if (!signal) return p;
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(resolve, resolve).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

function once(root, job, { signal } = {}) {
  const key = keyOf(root);
  const mine = held.getStore();
  if (mine?.has(key)) return job();
  const prev = tails.get(key);
  const result = (async () => {
    if (prev) await waitFor(prev, signal);
    signal?.throwIfAborted();
    return held.run(new Set([...(mine || []), key]), job);
  })();
  const tail = Promise.allSettled([prev, result]).then(() => {});
  tails.set(key, tail);
  tail.then(() => { if (tails.get(key) === tail) tails.delete(key); });
  return result;
}
const busy = root => tails.has(keyOf(root));

/**
 * 预存入口（D：选了文件夹就后台存）：同 buildFirst 的参数，同一文件夹同时只跑一份，后跑的等前一个。
 * 进度也记一份，等着的人用 progressOf(root) 看。
 */
function prebuild(opts) {
  const key = keyOf(opts.root);
  const onProgress = p => { progress.set(key, p); opts.onProgress?.(p); };
  return once(opts.root, async () => {
    try { return await buildFirst({ ...opts, onProgress }); } finally { progress.delete(key); }
  }, { signal: opts.signal });
}
const progressOf = root => progress.get(keyOf(root)) || null;

module.exports = {
  buildFirst, prebuild, once, busy, progressOf, withGlobals,
  initFolder, finishFolder, dropFolder, isBuilding, hasProgress, inBuilding, buildingGitDir, gitDirArgs,
  NO_GC, IDENT, BATCH,
};
