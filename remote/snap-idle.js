'use strict';
// 后台存底（存底不卡对话 D，docs/acceptance/loop-snapshot-async.md）：
//   预存（选了文件夹就后台存底）、空闲刷新（一轮结束、会话空着时把外置存底的索引刷到最新）、空闲整理（散对象多了打包）
//   共用一条队：全局同时最多跑 1 个（USB 机械盘经不起几个任务一起读），可中止；Git 子进程降低优先级（Windows BELOW_NORMAL）。
// 空闲刷新只动外置存底自己的索引（一个缓存），不建提交、不动引用：恢复永远以轮前快照为准，两轮之间用户手改的文件
// 由下一轮的轮前快照（照样 add -A）记下，不会被恢复冲掉。刷新先在临时索引里做，做完且这段时间没人用过这个存底才换上，
// 中途被打断（新的一轮开始、要审阅 / 恢复）直接丢掉临时索引，不留 index.lock、不跟轮前快照抢锁。
// 零依赖。
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const { execFile } = require('node:child_process');

const IDLE_MS = 10000; // 一轮结束后 10 秒内没有新的轮次才刷新
const LOOSE_MAX = 5000; // 散对象超过这么多，空闲时打包一次
const NO_GC = ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false'];

const winKey = p => (process.platform === 'win32' ? String(p).toLowerCase() : String(p));
const storeKey = store => 'store:' + winKey(path.resolve(store.gitDir));
const abortError = reason => Object.assign(Error(String(reason || '已取消')), { name: 'AbortError' });

// ---------------------------------------------------------------- 低优先级的 Git
// 跟 snap-store.runner 同样的约定：run(args, { okCodes, env }) → stdout Buffer；退出码不在 okCodes 里就抛出（detail 带 stderr）
function lower(pid) {
  if (!pid) return;
  try { os.setPriority(pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* 进程已退出或系统不让改 */ }
}
const binOf = bin => (bin && typeof bin === 'object' && typeof bin.cmd === 'string' ? [bin.cmd, (bin.args || []).map(String)] : [bin || 'git', []]);
/**
 * @param {{bin?:string|object, cwd?:string, env?:object, signal?:AbortSignal, timeout?:number, low?:boolean}} o
 */
function gitRunner({ bin = 'git', cwd, env, signal, timeout = 600000, low = true } = {}) {
  const [cmd, pre] = binOf(bin);
  return (args, { okCodes = [0], env: extra } = {}) => new Promise((ok, bad) => {
    if (signal?.aborted) return bad(signal.reason || abortError());
    const child = execFile(cmd, [...pre, '-c', 'core.quotepath=false', ...args], {
      cwd, env: extra ? { ...(env || process.env), ...extra } : env, windowsHide: true, signal, timeout, maxBuffer: 32 << 20, encoding: 'buffer',
    }, (err, stdout, stderr) => {
      const code = err ? (Number.isInteger(err.code) ? err.code : -1) : 0;
      if (okCodes.includes(code)) return ok(stdout);
      if (signal?.aborted) return bad(signal.reason || abortError());
      bad(Object.assign(Error('Git 操作失败（' + (args.find(a => /^[a-z][a-z-]*$/.test(a)) || 'git') + '）'), { detail: String(stderr || err?.message || ''), exitCode: code }));
    });
    if (low) lower(child.pid);
  });
}
// 外置存底的低优先级 Git（环境变量 GIT_DIR / GIT_WORK_TREE 由 snap-store.gitOpts 给）
function runner(store, { bin, signal, timeout, low = true } = {}) {
  const { cwd, env } = require('./snap-store.js').gitOpts(store);
  return gitRunner({ bin, cwd, env, signal, timeout, low });
}

// ---------------------------------------------------------------- 队列
/**
 * 后台任务队列：同时最多 max 个；同一个 key + kind 只排一份（再排返回同一个任务）。
 * job(signal, task) 要认 signal：被取消时尽快结束，结束了才让出位置。
 */
function createQueue({ max = 1 } = {}) {
  const waiting = [];
  const running = new Set();
  let closed = false;
  const all = () => [...running, ...waiting];
  function find(key, kind) { return all().find(t => t.key === key && (!kind || t.kind === kind)) || null; }
  function enqueue(key, kind, job) {
    if (closed) throw abortError('回环已关闭');
    const old = find(key, kind);
    if (old) return old;
    const t = { key, kind, ctrl: new AbortController(), state: 'queued', queuedAt: Date.now(), startedAt: 0, job };
    t.signal = t.ctrl.signal;
    t.promise = new Promise((resolve, reject) => { t.resolve = resolve; t.reject = reject; });
    t.promise.catch(() => { /* 调用方各自处理 */ });
    waiting.push(t);
    pump();
    return t;
  }
  function pump() {
    while (!closed && running.size < max && waiting.length) {
      const t = waiting.shift();
      running.add(t);
      t.state = 'running';
      t.startedAt = Date.now();
      Promise.resolve().then(() => t.job(t.signal, t)).then(t.resolve, t.reject).finally(() => {
        running.delete(t);
        t.state = 'done';
        pump();
      });
    }
  }
  /** 取消满足条件的任务：排着的直接拿掉，在跑的发中止（跑完才让位）。返回取消了几个 */
  function cancel(pred, reason = '已取消') {
    let n = 0;
    for (let i = waiting.length - 1; i >= 0; i--) {
      if (!pred(waiting[i])) continue;
      const [t] = waiting.splice(i, 1);
      t.state = 'cancelled';
      t.ctrl.abort(abortError(reason));
      t.reject(abortError(reason));
      n++;
    }
    for (const t of running) if (pred(t) && !t.signal.aborted) { t.ctrl.abort(abortError(reason)); n++; }
    return n;
  }
  function close(reason = '回环已关闭') { cancel(() => true, reason); closed = true; }
  const list = () => all().map(t => ({ key: t.key, kind: t.kind, state: t.state, startedAt: t.startedAt }));
  return { enqueue, cancel, find, close, list };
}

// ---------------------------------------------------------------- 空闲刷新
async function statOf(p) { try { return await fsp.stat(p); } catch { return null; } }
const sameStat = (a, b) => Boolean(a && b && a.mtimeMs === b.mtimeMs && a.size === b.size && a.ino === b.ino);

/**
 * 刷新外置存底的索引（只是缓存：让下一轮的轮前快照只用处理刷新之后变了的文件）。
 *   1. 存底的 index 复制成临时索引（保留修改时间，Git 的「刚改过」判断照旧可靠）；
 *   2. 低优先级 `git add -A` 写临时索引；
 *   3. 这段时间 index 没被别人改过、没有 index.lock、guard() 也说没人用过这个存底，才把临时索引换上去；否则丢掉。
 * 存到一半（meta.building）、还没有索引的存底不刷。之后散对象超过 looseMax 就低优先级打包一次。
 * @returns {Promise<{refreshed:boolean, why?:string, packed?:boolean}>}
 */
async function refreshStore(store, { bin, signal, guard = () => true, looseMax = LOOSE_MAX, run, low = true, timeout = 600000 } = {}) {
  const snapStore = require('./snap-store.js');
  if (!snapStore.isExt(store)) return { refreshed: false, why: 'not-ext' };
  if (snapStore.readMeta(store)?.building === true) return { refreshed: false, why: 'building' };
  const index = path.join(store.gitDir, 'index');
  const st0 = await statOf(index);
  if (!st0?.isFile()) return { refreshed: false, why: 'no-index' };
  if (fs.existsSync(index + '.lock')) return { refreshed: false, why: 'busy' };
  const g = run || runner(store, { bin, signal, timeout, low });
  const tmp = path.join(store.gitDir, 'index.loop-idle');
  let refreshed = false, why = '';
  try {
    await fsp.copyFile(index, tmp);
    await fsp.utimes(tmp, st0.atime, st0.mtime).catch(() => { /* 保留修改时间失败：只是多算几个文件 */ });
    signal?.throwIfAborted();
    await g(['add', '-A'], { env: { GIT_INDEX_FILE: tmp } });
    signal?.throwIfAborted();
    // 换上之前同步核对一遍（这几行之间不会插进别的 JS）：期间有人拍了快照 / 恢复过，就以他们的为准
    const st1 = fs.statSync(index, { throwIfNoEntry: false });
    if (!sameStat(st0, st1)) why = 'changed';
    else if (fs.existsSync(index + '.lock')) why = 'busy';
    else if (!guard()) why = 'used';
    else { fs.renameSync(tmp, index); refreshed = true; }
  } catch (e) {
    if (signal?.aborted) throw signal.reason || e;
    why = 'failed';
  } finally {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    await fsp.rm(tmp + '.lock', { force: true }).catch(() => {});
  }
  if (refreshed) { try { snapStore.used(store, { bin }); } catch { /* 只是记一下守护进程用过 */ } }
  let packed = false;
  if (!signal?.aborted && looseMax > 0) {
    try {
      const out = String(await g(['count-objects', '-v']));
      const loose = Number(/^count:\s*(\d+)/m.exec(out)?.[1] || 0);
      if (loose > looseMax) { await g([...NO_GC, 'repack', '-d', '-q']); packed = true; }
    } catch (e) { if (signal?.aborted) throw signal.reason || e; }
  }
  return { refreshed, ...(why && { why }), ...(packed && { packed }) };
}

/**
 * 空闲刷新的调度：一轮结束 schedule(store)；delayMs 内这个存底没被用过（touch）、也没有会话在跑（busy）才排进队列。
 * touch(store) 在每次要用这个存底时调：中止在跑 / 排着的刷新（它只写临时索引，中止不留痕），还没到点的往后推 delayMs；
 * cancel: true 连没到点的也取消（新的一轮开始了：这一轮结束会重新排）。
 */
function createIdleRefresher({ queue, delayMs = IDLE_MS, busy = () => false, refresh = refreshStore, bin, now = Date.now, log = () => {} } = {}) {
  const timers = new Map();
  const lastUse = new Map();
  function touch(store, { cancel = false } = {}) {
    if (!store?.gitDir) return;
    const key = storeKey(store);
    lastUse.set(key, now());
    const t = timers.get(key);
    if (t && cancel) { clearTimeout(t); timers.delete(key); }
    queue.cancel(task => task.key === key, '存底又要用了');
  }
  function schedule(store, wait = delayMs) {
    if (!require('./snap-store.js').isExt(store)) return false;
    const key = storeKey(store);
    const old = timers.get(key);
    if (old) clearTimeout(old);
    const timer = setTimeout(() => fire(store, key), Math.max(0, wait));
    timer.unref?.();
    timers.set(key, timer);
    return true;
  }
  function fire(store, key) {
    timers.delete(key);
    if (busy(store)) return;
    const quiet = now() - (lastUse.get(key) || 0);
    if (quiet < delayMs) { schedule(store, delayMs - quiet); return; }
    const task = queue.enqueue(key, 'refresh', (signal, t) => refresh(store, {
      bin, signal, guard: () => (lastUse.get(key) || 0) < t.startedAt && !busy(store),
    }));
    task.promise.then((r) => log('refresh', store, r), (e) => { if (e?.name !== 'AbortError') log('refresh-failed', store, e); });
  }
  function close() { for (const t of timers.values()) clearTimeout(t); timers.clear(); }
  return { touch, schedule, close, pending: store => timers.has(storeKey(store)) };
}

module.exports = { createQueue, createIdleRefresher, refreshStore, gitRunner, runner, storeKey, IDLE_MS, LOOSE_MAX };
