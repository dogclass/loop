'use strict';
// N1 Code 补缺口：回环版 Code 页默认在本机跑，选的文件夹常常不是 Git、也没存过底。开聊前自动做两件事：
//   1. 大文件夹（项目地图里认出了子项目）：按第一句话认路（同派单的 flow-place.route），有把握就直接进那个子项目；
//      没把握不猜，留在整个文件夹里聊、不存底，说清怎么点名。
//   2. 落到的文件夹不是 Git：跟派单一样自动存底（视频文件夹只存小文件），之后每轮改动都能「恢复原样」。
// 存底失败不拦对话，只说一句为什么这次不能一键恢复。
const path = require('path');
const platform = require('./platform/index.js');
const placeMod = require('./flow-place.js');

const same = (a, b) => { try { return platform.canonical(a) === platform.canonical(b); } catch { return false; } };

// cwd 正好是项目清单里某个大文件夹（顶层项目）：返回它和它的子项目
function childrenAt(projects, cwd) {
  const list = Array.isArray(projects) ? projects : [];
  const parent = list.find(p => p && typeof p.path === 'string' && !p.parent && same(p.path, cwd));
  if (!parent) return { parent: null, kids: [] };
  return { parent, kids: list.filter(k => k && k.parent === parent.id && typeof k.path === 'string') };
}

// 存底失败的原因换成大白话
function whyNot(e) {
  const m = String(e?.message || e || '');
  if (/装 Git/.test(m)) return '这台电脑没装 Git（到 git-scm.com 下载安装，装好后新开会话就会自动存底）';
  if (/文件太多/.test(m)) return '文件太多（排除依赖和缓存后超过 30 万个或 10 GB），存底会很慢';
  if (/里面有 \d+ 个项目/.test(m)) return '里面套着好几个项目，这次没认出要改哪一个：新开一个会话，在第一句话里点名那一个（比如「改 vps-console 里的…」）';
  if (/受保护|重叠|仓库「/.test(m)) return '这个位置不能存底（系统、账号或主目录这类文件夹）';
  return m.replace(/^给(小文件|文件夹)存(底|快照)失败，文件夹没被改动：/, '') || '未知原因';
}

/**
 * @param {{cwd:string,text?:string,home?:string,projects?:object[],isGit:(dir:string)=>Promise<boolean>,ensure:(dir:string)=>Promise<{hybrid?:boolean}|null>}} o
 * @returns {Promise<{cwd:string,notes:string[],placed?:{label:string,why:string}}>}
 */
async function prepare({ cwd, text = '', home = '', projects = [], isGit, ensure, scan, signal, scanMs = 15000 }) {
  const notes = [];
  if (home && same(cwd, home)) return { cwd, notes }; // 主目录本身从不存底，也不提示（没选文件夹时的默认位置）
  if (await isGit(cwd)) return { cwd, notes };
  let placed;
  let { kids } = childrenAt(projects, cwd);
  // 刚用「选别的文件夹」挑的、没登记过的大文件夹没有现成地图：当场扫一遍子项目（最多 15 秒），第一句话照样能认路（N1 ⑤ 走查实测）。
  // 到点不只是不等了，底下的遍历也真的中止，不再抢磁盘（存底不卡对话 A）；会话被取消时同样中止
  if (!kids.length && scan) {
    const stop = new AbortController();
    const onAbort = () => stop.abort(signal.reason);
    if (signal?.aborted) onAbort(); else signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => stop.abort(Error('查找子项目超时')), scanMs);
    try {
      const run = Promise.resolve().then(() => scan(cwd, stop.signal));
      run.catch(() => { /* 中止后的拒绝在这里收掉 */ });
      const gave = new Promise((resolve) => { stop.signal.addEventListener('abort', () => resolve([]), { once: true }); });
      kids = await Promise.race([run, gave]) || [];
    } catch { kids = []; } finally { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); }
  }
  if (kids.length) {
    const r = String(text).trim() ? placeMod.route(text, kids) : { why: '还没说要做什么' };
    const kid = r.pick && kids.find(k => k.id === r.pick);
    if (!kid) {
      const list = kids.slice(0, 6).map(k => '『' + k.label + '』').join('、') + (kids.length > 6 ? ' 等' : '');
      notes.push(`「${path.basename(cwd)}」里有 ${kids.length} 个子项目，${r.split ? '这句话涉及好几个' : r.why}：这次在整个文件夹里聊，能看也能改，但改动不能一键恢复。` +
        `想能恢复，就新开一个会话、在第一句话里点名一个（${list}）`);
      return { cwd, notes };
    }
    cwd = kid.path;
    placed = { label: kid.label, why: r.why };
    notes.push(`已在『${kid.label}』里处理（${r.why}）。不对的话新开一个会话，在第一句话里点名要改的那一个`);
    if (await isGit(cwd)) return { cwd, notes, placed };
  }
  let store;
  try {
    const r = await ensure(cwd);
    store = r?.store;
    if (r?.existing) return { cwd, notes, ...(placed && { placed }), ...(store && { store }) }; // 外置存底早就建好了：不用再说「第一次」
    notes.push(r?.hybrid
      ? '第一次在这个文件夹里干活：脚本、字幕这些小文件先存了一份底（音视频原片太大不存底），之后每轮改动不满意都能恢复原样。原片恢复不了，别让 AI 直接改原片，输出另存新文件'
      : '第一次在这个文件夹里干活：先存了一份底（只在这台电脑上），之后每轮改动不满意都能恢复原样');
  } catch (e) {
    notes.push('这个文件夹没能自动存底，这次的改动不能一键恢复：' + whyNot(e));
  }
  return { cwd, notes, ...(placed && { placed }), ...(store && { store }) };
}

// 真正的存底：复用派单的那一套（local/node-hybrid.js 视频文件夹只存小文件，否则 local/node-work.js ensureRepo）。
// 回环版控制端和节点在同一台电脑上，直接调用；用到时才加载
// ext：新存底放到文件夹外面（存底不卡对话 F / J1，见 remote/snap-store.js），Code 页传 true；不传照旧在文件夹里建 .git。
// 返回 { hybrid, store?, existing? }：store 是外置存底（会话记下，以后一直用它），existing 表示早就建好了
async function ensureLocal(cwd, stateDir, signal, { ext = false, storeRoot, onProgress } = {}) {
  const work = require('../local/node-work.js');
  const hybrid = require('../local/node-hybrid.js');
  const { gitBinary, useOwnGit, folderRoot } = require('../local/node-config.js');
  const project = { path: cwd };
  if (ext) {
    const snapStore = require('./snap-store.js');
    const root = folderRoot(cwd, stateDir); // 受保护位置、在别的仓库里面：照旧拒绝
    const have = snapStore.find(root, { dataDir: stateDir, storeRoot });
    if (have) { snapStore.touch(have); return { hybrid: Boolean(snapStore.readMeta(have)?.hybrid), store: snapStore.brief(have), existing: true }; }
    prune(stateDir);
  }
  // 回环本机控制端和节点共用数据目录：节点下好的自带 Git 这里也用；还没有就等它下好（N2 ⑦ 走查：Code 页原来说「没装 Git」不存底）
  useOwnGit(stateDir);
  await require('../local/git-tool.js').ready({ dataDir: stateDir, signal });
  signal?.throwIfAborted();
  const share = {}; // 判断视频文件夹那一趟遍历的结果交给 ensureRepo 接着用：同一次开聊只走一遍
  // 后台存底（闸门里、预存）：遍历不设 30 秒时限，按 30 万个 / 10 GB 上限数完；Git 降低优先级，不跟前台抢盘（存底不卡对话 J2 / D）
  const h = await hybrid.prepare(project, stateDir, { git: (dir, args) => work.git(dir, args, { signal, timeout: 600000, lowerPriority: true }), gitBinary, signal, share, onProgress, deadline: Infinity,
    ...(ext && { ext: { dataDir: stateDir, storeRoot } }) });
  // 视频文件夹（混合存底）：Code 页新建的也放外置存底（F2）；文件夹里已有的旧混合存底照认（没有 store）
  if (h) return { hybrid: true, ...(h.store && { store: h.store }), ...(h.existing && { existing: true }) };
  signal?.throwIfAborted();
  if (!ext) {
    await work.ensureRepo(project, stateDir, undefined, signal, { walk: share.walk, onProgress, run: (dir, args, o = {}) => work.git(dir, args, { ...o, lowerPriority: true }) });
    return { hybrid: false };
  }
  return { hybrid: false, store: await createExt(folderRoot(cwd, stateDir), stateDir, signal, share.walk, storeRoot, onProgress) };
}

// 建外置存底：上限和派单存底同一套（套着项目、文件太多就不存），再看那块盘空间够不够（J1）
async function createExt(root, stateDir, signal, walk, storeRoot, onProgress) {
  const snapStore = require('./snap-store.js');
  const { gitBinary } = require('../local/node-config.js');
  const { SNAP_FILES, SNAP_BYTES } = require('../local/project-map.js');
  let bin;
  try { bin = gitBinary(); } catch { throw Error('存底需要本机装 Git'); }
  // 不设时限（后台存底）；给的那一趟没数完（别处带了时限）就重数一遍。只有超过上限才算文件太多
  const w = walk && !walk.timedOut ? walk : await require('../local/project-map.js').walkFolder(root, { signal, cap: SNAP_FILES * 2, describe: false, scan: true });
  const { nested = [], files = 0, bytes = 0 } = w.scan || {};
  if (nested.length) throw Error(`「${path.basename(root)}」里面有 ${nested.length} 个项目`);
  if (files > SNAP_FILES || bytes > SNAP_BYTES || w.full) throw Error(`「${path.basename(root)}」文件太多`);
  signal?.throwIfAborted();
  const store = await snapStore.resolve(root, { dataDir: stateDir, storeRoot });
  if (store.kind !== 'ext') throw Error('文件夹里已经有 .git');
  const why = await snapStore.checkSpace(store, bytes);
  if (why) throw Error(why);
  // 分批存、可续（J2）：每批 5000 个文件；冷的 USB 机械盘上一批可能超过两分钟，单条 Git 放宽到 10 分钟（进度在走、能跳过、超时了下次接着存）
  const run = require('./snap-idle.js').runner(store, { bin, signal, timeout: 600000 }); // 低优先级（Windows BELOW_NORMAL）
  const snapBuild = require('../local/snap-build.js');
  await snapBuild.once(root, () => snapStore.create(store, { run, signal, files, bytes,
    build: (g) => snapBuild.buildFirst({ root, run: g, signal, onProgress, message: '回环：第一次在这个文件夹里干活前的存底' }) }), { signal });
  snapStore.adopt(store, stateDir);
  await snapStore.enableFsmonitor(store, { run, files }).catch(() => false); // 文件多（> 5000）才开；开不了照样增量
  return snapStore.brief(store);
}

// 外置存底清理：一天最多查一次（文件夹不在了 30 天、90 天没用过的删掉）
const pruned = new Map();
function prune(stateDir) {
  const last = pruned.get(stateDir) || 0;
  if (Date.now() - last < 864e5) return;
  pruned.set(stateDir, Date.now());
  void require('./snap-store.js').prune({ dataDir: stateDir }).catch(() => { /* 下次再清 */ });
}

// 当场扫子项目：跟节点建项目地图同一套（local/project-map.js），不写缓存；不是大文件夹返回空。signal 中止就停下遍历
async function scanLocal(cwd, signal) {
  const pm = require('../local/project-map.js');
  const parent = { id: 'pick', path: cwd };
  const map = await pm.build(cwd, { signal });
  return map ? pm.syncChildren([parent], parent, map).filter((p) => p.parent === parent.id) : [];
}

module.exports = { prepare, ensureLocal, scanLocal, childrenAt, whyNot };
