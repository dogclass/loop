'use strict';
// 反重力（agy）只读单的提示补充：只用在「没有外层只读沙箱、靠它自己的 plan 模式拦」的地方（Windows 节点 / 回环本机）。
// 12-15 实测（agy 1.5.31，Windows，回环只读单「这个文件夹里有几个 .html 文件」）：
//   - plan 模式下 run_command 一律被拦，拦下的报错还写着「不要换办法绕过」，五个模型（含 Claude 系）都就此收工 → DENIED_MSG；
//   - 反重力没有列目录 / 搜索工具，只有 read_file（读目录报 path is a directory）；
//   - 用 --settings 的 permissions.allow 放行只读命令也走不通：管道、(…).Count 这类写法一律不匹配，plan 模式下连单条 Get-ChildItem 也照拦；
//     要放行就得去掉 plan，那用户自己在反重力里加过的放行规则也会生效，只读就不再可靠。
// 所以命令照旧不放（只读仍由 plan 拦），开跑前由我们把副本的文件清单（只有相对路径，不读内容）附在提示后面，
// 并说明只能用 read_file。附上后同一问题直接答对（neon 数文件、carbon 读文件找内容）。
const fs = require('fs');
const path = require('path');

const MAX_SCAN = 20000;   // 最多数这么多个文件（再多只说「至少」）
const MAX_DEPTH = 12;
const MAX_LIST_CHARS = 8000; // 清单本身最多这么长
const PROMPT_BUDGET = 20000; // 提示连同补充不超过这么长（Windows 命令行总长 32767 字，-p 的提示走命令行）
const MAX_EXT = 15;
const FOLDED = new Set(['node_modules']); // 依赖目录：只写一行，不展开
const HIDDEN = new Set(['.git']);         // 副本自己建的 git 记录，不列

// 列出 root 下的文件（相对路径，/ 分隔，按名字排序）。不跟随链接（链接只按名字列出），读不了的目录跳过。
function listFiles(root, { maxScan = MAX_SCAN, maxDepth = MAX_DEPTH } = {}) {
  const files = [], folded = [];
  let more = false;
  const walk = (dir, rel, depth) => {
    let items;
    try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    items.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const it of items) {
      if (files.length >= maxScan) { more = true; return; }
      const r = rel ? rel + '/' + it.name : it.name;
      if (it.isDirectory()) {
        if (HIDDEN.has(it.name)) continue;
        if (FOLDED.has(it.name)) { folded.push(r + '/'); continue; }
        if (depth >= maxDepth) { folded.push(r + '/'); continue; }
        walk(path.join(dir, it.name), r, depth + 1);
      } else files.push(r);
    }
  };
  if (typeof root === 'string' && path.isAbsolute(root)) walk(root, '', 0);
  return { files, folded, more };
}

function extOf(f) {
  const base = f.slice(f.lastIndexOf('/') + 1), i = base.lastIndexOf('.');
  return i > 0 ? base.slice(i).toLowerCase() : '';
}

// 附在提示后面的说明。root：交给反重力的工作目录（副本）；prompt：原提示（用来控制总长）。
function note(root, prompt = '', opts = {}) {
  const { files, folded, more } = listFiles(root, opts);
  const total = files.length + (more ? '+' : '');
  const counts = new Map();
  for (const f of files) { const e = extOf(f) || '（无扩展名）'; counts.set(e, (counts.get(e) || 0) + 1); }
  const exts = [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, MAX_EXT)
    .map(([e, n]) => `${e} ${n} 个`).join('、');
  const head = '\n\n---\n（只读单说明）这一单只能看、不能改：运行命令会被拦下（不要调用 run_command，被拦后这一轮就作废了），看文件内容请用 read_file。'
    + '不用写实现计划，直接回答上面的问题。';
  const tail = '\n要看内容就用 read_file 打开对应文件（路径相对于当前工作目录）。靠读文件确实查不清的，照实说明哪部分查不到，再给出能确定的结论。';
  if (!files.length && !folded.length) return head + '\n这个文件夹里没有读到文件。' + tail;
  const summary = `\n这个文件夹里共有 ${more ? '至少 ' + files.length : total} 个文件` + (exts ? `，按扩展名：${exts}` : '') + '。'
    + (folded.length ? `\n没有展开的目录（依赖或层级太深）：${folded.slice(0, 20).join('、')}${folded.length > 20 ? ' 等' : ''}` : '');
  const room = Math.min(MAX_LIST_CHARS, PROMPT_BUDGET - String(prompt).length - head.length - summary.length - tail.length - 200);
  const shown = [];
  let used = 0;
  for (const f of files) {
    if (used + f.length + 1 > room) break;
    shown.push(f); used += f.length + 1;
  }
  const list = shown.length ? `\n文件清单（相对路径${shown.length < files.length ? `，只列了前 ${shown.length} 个，数量以上面的「共 ${total} 个」为准` : ''}）：\n` + shown.join('\n') : '';
  return head + summary + list + tail;
}

module.exports = { note, listFiles };
