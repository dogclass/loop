'use strict';
// 反重力（agy）中途进度。它跑 -p 时不往标准输出写过程，只在 HOME 下按步骤记一份：
//   <HOME>/.gemini/antigravity*/brain/<会话>/.system_generated/logs/transcript.jsonl（每行一步，JSON）
// 这里每隔几秒读新增的行：模型的说明（type PLANNER_RESPONSE 的 content，不含 thinking）当中途回答，
// 命令跑完（GENERIC，内容以 Created At 开头且含 "Command exited"）计一次命令。VPS、执行机、本机 / 回环共用这一份。
// 最近一步（exec-act.js fromAgy）：PLANNER_RESPONSE 的 tool_calls（read_file / run_command / invoke_subagent …）和说明。
// 12-16 实测（agy 1.5.32 只读单 --mode plan）：24 条 PLANNER_RESPONSE 只有 7 条带 content，其余只有 thinking + tool_calls，
// 只读单又一条命令都不跑（读文件不算命令）——只认说明和「Command exited」时，界面上十几分钟一点动静都没有。
// 只认开工后写过、且有一条用户输入里带着本轮提示开头的那份：同一个 HOME 里可能有别的会话
// （看板续做共用 HOME、本人身份时用户自己开的反重力），别的会话的内容一律不读进来。
// 执行者能改自己的 HOME：链接、联接、链出 HOME 的文件都不读（防止借进度把宿主文件带出来）。
// 找不到、读不了、格式变了：什么都不做，收尾照旧拿标准输出（优雅降级）。凭据过滤由调用方做（VPS answer()、节点 emit 过滤）。
const fs = require('fs');
const path = require('path');
const platform = require('./platform/index.js');
const actMod = require('./exec-act.js');

const MAX_FILE = 32 << 20; // 比这大的不读（正常一单几百 KB）
const MAX_SAY = 2000;

function inside(root, p) {
  const rel = path.relative(root, p);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}
// 逐级 lstat：路径上任何一级是链接（Windows 联接也算）就不要。
function plainFile(home, f) {
  let p = home;
  for (const part of path.relative(home, f).split(path.sep)) {
    p = path.join(p, part);
    const st = fs.lstatSync(p, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink()) return null;
    if (p === f) return st.isFile() ? st : null;
    if (!st.isDirectory()) return null;
  }
  return null;
}
function candidates(home, since) {
  const out = [];
  const g = path.join(home, '.gemini');
  let tops;
  try { tops = fs.readdirSync(g).filter((n) => /^antigravity/i.test(n)); } catch { return out; }
  for (const t of tops) {
    const brain = path.join(g, t, 'brain');
    let ids;
    try { ids = fs.readdirSync(brain); } catch { continue; }
    for (const id of ids) {
      const f = path.join(brain, id, '.system_generated', 'logs', 'transcript.jsonl');
      const st = plainFile(home, f);
      if (st && st.mtimeMs >= since - 2000 && st.size <= MAX_FILE) out.push({ f, m: st.mtimeMs });
    }
  }
  return out.sort((a, b) => b.m - a.m).map((x) => x.f);
}
// 打开前后都核对：真实路径在 HOME 里、打开的就是 lstat 看到的那个文件（防止检查完被换成链接）。
function readFrom(home, f, pos) {
  const st = plainFile(home, f);
  if (!st || st.size > MAX_FILE) return null;
  const realHome = fs.realpathSync(home);
  if (!inside(realHome, fs.realpathSync(f))) return null;
  const fd = platform.openReadNoFollow(f);
  try {
    const fst = fs.fstatSync(fd);
    if (!fst.isFile() || fst.ino !== st.ino || fst.dev !== st.dev) return null;
    const real = platform.fdPath(fd);
    if (real && !inside(realHome, real)) return null;
    if (fst.size <= pos) return { text: '', size: fst.size };
    const buf = Buffer.alloc(Math.min(fst.size - pos, MAX_FILE));
    const n = fs.readSync(fd, buf, 0, buf.length, pos);
    return { text: buf.subarray(0, n).toString('utf8'), size: pos + n };
  } finally { fs.closeSync(fd); }
}
const squash = (s) => String(s || '').replace(/\s+/g, '');
function userText(o) {
  if (!o || typeof o !== 'object') return '';
  if (o.type !== 'USER_INPUT' && o.source !== 'USER' && o.source !== 'USER_EXPLICIT') return '';
  return typeof o.content === 'string' ? o.content : '';
}

// homes：执行者的 HOME（宿主上的路径）；since：开工时间（毫秒）；prompt：本轮发给它的提示。
// onSay(说明文字)、onCmd() 由调用方接，tick() 读一次新内容，stop() 停下并最后读一次。
// onStep(steps)：最近一步（exec-act.js 的格式），由调用方记进 act 摘要。
// onActivity()：本单 transcript 有任何新内容就调一次（看门狗用：反重力不写标准输出，只看标准输出会把改文件、跑命令的时段误判成卡住）。
function watch({ homes, since, prompt, onSay = () => {}, onCmd = () => {}, onStep = () => {}, onActivity = () => {}, every = 5000 }) {
  const key = squash(prompt).slice(0, 60);
  const roots = [...new Set((homes || []).filter((h) => typeof h === 'string' && path.isAbsolute(h)))];
  let home = '', file = '', pos = 0, rest = '', stopped = false, denied = false;
  function lines(text) {
    const all = (rest + text).split('\n');
    rest = all.pop();
    return all;
  }
  function handle(line) {
    let o;
    try { o = JSON.parse(line); } catch { return; }
    if (!o || typeof o !== 'object') return;
    // 有操作被拦（只读单不让跑命令等）：反重力本该换办法接着做，但有时就此收工，整轮作废、标准输出只剩开头那句说明。
    // 拦下之后它又开口说话就算接着做了；收尾时还停在「被拦」就是整轮作废（12-07 实测 neon-low 只读单）。
    if (o.status === 'ERROR' && typeof o.error === 'string' && /permission check failed|denied permission/i.test(o.error.slice(0, 400))) denied = true;
    const steps = actMod.fromAgy(o);
    if (steps.length) onStep(steps);
    if (o.type === 'PLANNER_RESPONSE' && typeof o.content === 'string' && o.content.trim()) { denied = false; onSay(o.content.trim().slice(0, MAX_SAY)); }
    else if (o.type === 'GENERIC' && typeof o.content === 'string' && /Command exited with code/.test(o.content.slice(0, 400))) onCmd();
  }
  // 找本单那份：第一次读整份，看用户输入里有没有本轮提示开头。
  function find() {
    if (!key) return false;
    for (const h of roots) {
      for (const f of candidates(h, since)) {
        const r = readFrom(h, f, 0);
        if (!r) continue;
        const all = r.text.split('\n');
        const tail = r.text.endsWith('\n') ? '' : all.pop();
        if (!all.some((l) => { try { return squash(userText(JSON.parse(l))).includes(key); } catch { return false; } })) continue;
        home = h; file = f; pos = r.size - Buffer.byteLength(tail); rest = '';
        for (const l of all) handle(l);
        return true;
      }
    }
    return false;
  }
  function tick() {
    try {
      if (!file) { if (find()) onActivity(); return; }
      const r = readFrom(home, file, pos);
      if (!r) return;
      if (r.size > pos) onActivity();
      pos = r.size;
      for (const l of lines(r.text)) handle(l);
    } catch { /* 读不了就算了，收尾照旧 */ }
  }
  const timer = setInterval(() => { if (!stopped) tick(); }, every);
  timer.unref?.();
  return {
    tick,
    stop() { if (stopped) return; stopped = true; clearInterval(timer); tick(); },
    get file() { return file; },
    get denied() { return denied; },
  };
}
// 两条执行路径（VPS、节点）收尾共用的说法；不带命令原文（可能有路径 / 参数）。
// 12-15 实测：被拦后收工跟档位无关（五个模型都一样），所以不再建议调高档位。flow-classify.js 认这句（不记成「没认出的报错」）。
const DENIED_MSG = '反重力要跑的命令被拦下后没有换办法接着做，整轮作废（没有给出结论）。只读单不让反重力跑命令，只能读文件：这个问题要跑命令才查得清的话，换 Claude 或 Codex 再试';
module.exports = { watch, candidates, DENIED_MSG };
