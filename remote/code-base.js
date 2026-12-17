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
  if (/文件太多/.test(m)) return '文件太多（超过 2 万个或 2 GB），存底会很慢';
  if (/里面有 \d+ 个项目/.test(m)) return '里面套着好几个项目，这次没认出要改哪一个：新开一个会话，在第一句话里点名那一个（比如「改 vps-console 里的…」）';
  if (/受保护|重叠|仓库「/.test(m)) return '这个位置不能存底（系统、账号或主目录这类文件夹）';
  return m.replace(/^给(小文件|文件夹)存(底|快照)失败，文件夹没被改动：/, '') || '未知原因';
}

/**
 * @param {{cwd:string,text?:string,home?:string,projects?:object[],isGit:(dir:string)=>Promise<boolean>,ensure:(dir:string)=>Promise<{hybrid?:boolean}|null>}} o
 * @returns {Promise<{cwd:string,notes:string[],placed?:{label:string,why:string}}>}
 */
async function prepare({ cwd, text = '', home = '', projects = [], isGit, ensure, scan }) {
  const notes = [];
  if (home && same(cwd, home)) return { cwd, notes }; // 主目录本身从不存底，也不提示（没选文件夹时的默认位置）
  if (await isGit(cwd)) return { cwd, notes };
  let placed;
  let { kids } = childrenAt(projects, cwd);
  // 刚用「选别的文件夹」挑的、没登记过的大文件夹没有现成地图：当场扫一遍子项目（最多 15 秒），第一句话照样能认路（N1 ⑤ 走查实测）
  if (!kids.length && scan) {
    let timer;
    try { kids = await Promise.race([scan(cwd), new Promise((resolve) => { timer = setTimeout(() => resolve([]), 15000); })]) || []; }
    catch { kids = []; } finally { clearTimeout(timer); }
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
  try {
    const r = await ensure(cwd);
    notes.push(r?.hybrid
      ? '第一次在这个文件夹里干活：脚本、字幕这些小文件先存了一份底（音视频原片太大不存底），之后每轮改动不满意都能恢复原样。原片恢复不了，别让 AI 直接改原片，输出另存新文件'
      : '第一次在这个文件夹里干活：先存了一份底（只在这台电脑上），之后每轮改动不满意都能恢复原样');
  } catch (e) {
    notes.push('这个文件夹没能自动存底，这次的改动不能一键恢复：' + whyNot(e));
  }
  return { cwd, notes, ...(placed && { placed }) };
}

// 真正的存底：复用派单的那一套（local/node-hybrid.js 视频文件夹只存小文件，否则 local/node-work.js ensureRepo）。
// 回环版控制端和节点在同一台电脑上，直接调用；用到时才加载
async function ensureLocal(cwd, stateDir, signal) {
  const work = require('../local/node-work.js');
  const hybrid = require('../local/node-hybrid.js');
  const { gitBinary, useOwnGit } = require('../local/node-config.js');
  // 回环本机控制端和节点共用数据目录：节点下好的自带 Git 这里也用；还没有就等它下好（N2 ⑦ 走查：Code 页原来说「没装 Git」不存底）
  useOwnGit(stateDir);
  await require('../local/git-tool.js').ready({ dataDir: stateDir, signal });
  signal?.throwIfAborted();
  const project = { path: cwd };
  const h = await hybrid.prepare(project, stateDir, { git: (dir, args) => work.git(dir, args, { signal }), gitBinary });
  if (h) return { hybrid: true };
  signal?.throwIfAborted();
  await work.ensureRepo(project, stateDir, undefined, signal);
  return { hybrid: false };
}

// 当场扫子项目：跟节点建项目地图同一套（local/project-map.js），不写缓存；不是大文件夹返回空
async function scanLocal(cwd) {
  const pm = require('../local/project-map.js');
  const parent = { id: 'pick', path: cwd };
  const map = await pm.build(cwd);
  return map ? pm.syncChildren([parent], parent, map).filter((p) => p.parent === parent.id) : [];
}

module.exports = { prepare, ensureLocal, scanLocal, childrenAt, whyNot };
