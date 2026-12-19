'use strict';
// 派单上下文包：写单开跑前，按仓库自动附上执行者第一次就该知道的东西（只读文件，不调模型）：
//   ① 项目规矩：仓库根的 CLAUDE.md 里「红线 / 规矩 / 规则 / 注意 / 禁止 / 陷阱 / 约定」这类小节。
//      仓库已有 AGENTS.md 就不附（Codex / OpenCode / Cursor 都会自己读 AGENTS.md，再附是重复）。
//   ② 现状说明：NEXT_STEPS.md 里和这单需求字面最相关的 2 段（按共同的词 / 二字组打分，太不相关就不附）。
//   ③ 验收命令：告诉执行者合并前会跑哪条命令，让它自己先跑过。
//   ④ 长命令：写单的静默上限和防止命令卡住的做法。
// 总长不超过 2500 字，先留足验收和长命令的篇幅，再放项目规矩和现状说明。
const fs = require('fs');
const path = require('path');
const platform = require('./platform/index.js');

const MAX_RULES = 1500, MAX_NEXT = 900, MAX_TOTAL = 2500;
const RULE_TAIL = '\n…（其余见仓库根的 CLAUDE.md）';
const clip = (s, max, tail = '…') => s.length <= max ? s : s.slice(0, max - tail.length).replace(/[\uD800-\uDBFF]$/, '') + tail;
const RULE_HEAD = /红线|规矩|规则|注意|禁止|陷阱|约定|铁律|rules?\b|don'?t|must/i;

function isInsideDir(target, base, platformName = process.platform) {
  const p = platformName === 'win32' ? path.win32 : path.posix;
  const norm = (s) => (platformName === 'win32' ? String(s).toLowerCase() : String(s));
  const rel = p.relative(norm(base), norm(target));
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + p.sep) && !p.isAbsolute(rel));
}
function read(f, max = 200e3, opts = {}) {
  const fsys = opts.fs || fs;
  const plat = opts.platform || process.platform;
  let fd;
  try {
    const lst = fsys.lstatSync(f, { bigint: true });
    if (lst.isSymbolicLink() || !lst.isFile() || lst.size > BigInt(max)) return '';
    const realFile = fsys.realpathSync(f);
    const roots = [];
    const base = opts.root || path.dirname(path.resolve(f));
    if (base) roots.push(base);
    if (opts.boundary && path.resolve(opts.boundary) !== path.resolve(base)) roots.push(opts.boundary);
    for (const r of roots) {
      const realRoot = fsys.realpathSync(r);
      const inside = isInsideDir(realFile, realRoot, plat);
      if (typeof opts.onRealpathCheck === 'function') opts.onRealpathCheck({ file: f, realFile, realRoot, inside });
      if (!inside) return '';
    }
    fd = opts.fs ? fsys.openSync(f, 'r') : platform.openNoFollow(f, fs.constants.O_RDONLY);
    const fst = fsys.fstatSync(fd, { bigint: true });
    if (!fst.isFile() || fst.size > BigInt(max)) return '';
    if (lst.ino !== 0n && (fst.dev !== lst.dev || fst.ino !== lst.ino)) return '';
    const cap = Math.min(Number(fst.size) + 1, max + 1);
    const buf = Buffer.allocUnsafe(cap);
    let total = 0;
    while (total < buf.length) {
      const n = fsys.readSync(fd, buf, total, buf.length - total, null);
      if (n <= 0) break;
      total += n;
    }
    if (total > max) return '';
    return buf.subarray(0, total).toString('utf8');
  } catch { return ''; } finally {
    if (fd !== undefined) try { fsys.closeSync(fd); } catch { /* 关闭已打开的文件描述符失败可忽略 */ }
  }
}
function isPlainFile(f, fsys = fs) {
  try { const st = fsys.lstatSync(f); return !st.isSymbolicLink() && st.isFile(); } catch { return false; }
}
// 按 markdown 标题切段：[{ head, body }]
function sections(md) {
  const out = []; let cur = null;
  for (const line of md.split('\n')) {
    const m = /^(#{1,4})\s+(.*)$/.exec(line);
    if (m) { cur = { head: m[2].trim(), level: m[1].length, body: [] }; out.push(cur); } else if (cur) cur.body.push(line);
  }
  return out.map((s) => ({ ...s, body: s.body.join('\n').trim() }));
}
function rulesOf(repo, stopAt, opts = {}) {
  // 仓库根没有就往上找两级（例如规矩写在工作区根的 CLAUDE.md），到止步目录或家目录为止
  let md = '', dir = path.resolve(repo);
  const limit = stopAt ? path.resolve(stopAt) : require('os').homedir();
  const hasStop = Boolean(stopAt);
  for (let i = 0; i < 3 && !md; i++) {
    if (isPlainFile(path.join(dir, 'AGENTS.md'), opts.fs)) return '';
    const boundary = hasStop && isInsideDir(dir, limit, opts.platform) ? limit : '';
    md = read(path.join(dir, 'CLAUDE.md'), 200e3, { ...opts, root: dir, boundary });
    const up = path.dirname(dir);
    if (dir === limit || up === dir) break;
    dir = up;
  }
  if (!md) return '';
  const picked = sections(md).filter((s) => RULE_HEAD.test(s.head) && s.body);
  return clip(picked.map((s) => `### ${s.head}\n${s.body}`).join('\n\n'), MAX_RULES, RULE_TAIL);
}
// 词：英文 / 数字串 + 中文二字组
function grams(s) {
  const g = new Set();
  for (const w of String(s).toLowerCase().match(/[a-z0-9_.-]{3,}/g) || []) g.add(w);
  const cjk = String(s).replace(/[^一-鿿]+/g, ' ');
  for (const run of cjk.split(' ')) for (let i = 0; i + 1 < run.length; i++) g.add(run.slice(i, i + 2));
  return g;
}
const STOP = new Set(['一个', '这个', '可以', '需要', '然后', '如果', '没有', '时候', '我们', '用户', '现在', '已经', '进行', '问题', '功能', '修改', '文件']);
function nextOf(repo, prompt, stopAt, opts = {}) {
  const repoDir = path.resolve(repo);
  const stopDir = stopAt ? path.resolve(stopAt) : '';
  const boundary = stopDir && isInsideDir(repoDir, stopDir, opts.platform) ? stopDir : '';
  let md = read(path.join(repoDir, 'NEXT_STEPS.md'), 200e3, { ...opts, root: repoDir, boundary });
  if (!md && stopDir && repoDir !== stopDir) md = read(path.join(stopDir, 'NEXT_STEPS.md'), 200e3, { ...opts, root: stopDir });
  if (!md) return '';
  const want = grams(prompt);
  for (const w of STOP) want.delete(w);
  if (want.size < 2) return '';
  const paras = md.split(/\n\s*\n/).map((p) => p.trim()).filter((p) => p.length >= 20 && p.length <= 2000);
  const scored = paras.map((p, i) => { const g = grams(p); let n = 0; for (const w of want) if (g.has(w)) n++; return { p, i, n }; })
    .filter((x) => x.n >= 3).sort((a, b) => b.n - a.n).slice(0, 2).sort((a, b) => a.i - b.i);
  if (!scored.length) return '';
  return clip(scored.map((x) => x.p).join('\n\n'), MAX_NEXT);
}

const HEADER = '## 开工前先看（工作流自动附上）\n';
const PREFIX = '\n\n' + HEADER;
const VERIFY_HEAD = '### 验收\n';
const COMMAND_HEAD = '### 长命令\n';
const COMMAND_END = '长任务分段跑，每段都要有输出，起服务放后台并限定等待时间。';

// VPS 和节点的结束语稍有不同。只带回分钟数，不把上轮的错误原文拼进下一单。
function commandRule(idleMs, previousError) {
  if (!(idleMs > 0)) return '';
  const idle = /^(?:连续 )?(\d{1,8}) 分钟没有(?:任何)?输出，按卡住超时结束/.exec(String(previousError || '').trim());
  const reason = idle ? `上一轮是 ${idle[1]} 分钟没输出被结束的，` : '';
  const minutes = Number((idleMs / 60000).toFixed(2));
  return reason + `本单连续 ${minutes} 分钟没输出就会被结束。`
    + '可能跑很久或等输入的命令要自己设超时，并加上不要等输入的参数（如 `timeout 600 …`、`ffmpeg -nostdin`、`GIT_TERMINAL_PROMPT=0 git …`）。'
    + COMMAND_END;
}

// 返回 { text, parts: ['项目规矩', …] }；没东西可附时 text 为空
function build({ repo, prompt, verify, stopAt, idleMs, previousError }) {
  const parts = [], L = [];
  const rule = commandRule(idleMs, previousError);
  if (verify) {
    const block = VERIFY_HEAD + `合并前会在副本里跑 \`${verify}\`，退出码不是 0 会退回让你改。做完请自己先跑一遍。`;
    const space = MAX_TOTAL - PREFIX.length - (rule ? COMMAND_HEAD.length + rule.length + 2 : 0);
    // 正常派单的命令最多 500 字。即使碰到超长的旧数据也不能让执行者跑半截命令。
    parts.push('验收命令');
    L.push(block.length <= space ? block : VERIFY_HEAD + '命令太长，请按任务单里的完整验收命令检查。');
  }
  if (rule) { parts.push('长命令'); L.push(COMMAND_HEAD + rule); }
  const fixed = L.join('\n\n');
  const project = projectParts({ repo, prompt, stopAt }, fixed.length);
  const body = [project.block, fixed].filter(Boolean).join('\n\n');
  return { text: body ? PREFIX + body : '', parts: [...project.parts, ...parts] };
}

// 两端共用字数预算。优先放项目规矩，剩下的篇幅再放现状说明。
function projectParts({ repo, prompt, stopAt }, fixed, text = '') {
  if (!repo) return { block: '', parts: [] };
  const parts = [], L = [];
  let space = MAX_TOTAL - PREFIX.length - (fixed ? fixed + 2 : 0);
  function add(name, head, body, tail = '…') {
    if (!body || space <= head.length + tail.length) return;
    const block = head + clip(body, space - head.length, tail);
    parts.push(name); L.push(block); space -= block.length + 2;
  }
  if (!text.includes('### 这个项目的规矩（摘自 CLAUDE.md')) {
    add('项目规矩', '### 这个项目的规矩（摘自 CLAUDE.md，必须遵守）\n', rulesOf(repo, stopAt), RULE_TAIL);
  }
  if (!text.includes('### 和这单相关的现状（摘自 NEXT_STEPS.md')) {
    add('现状说明', '### 和这单相关的现状（摘自 NEXT_STEPS.md）\n', nextOf(repo, prompt ?? text, stopAt));
  }
  return { block: L.join('\n\n'), parts };
}

// 节点在副本里补齐前两段。只算开工须知，不裁任务正文、后面的影响面说明等。
function attach(basePrompt, options) {
  const text = String(basePrompt || '');
  // 多行验收命令的注释也可能有同名标题。认完整开头和规矩结尾，不能把项目说明插进命令。
  const start = Math.max(text.lastIndexOf(HEADER + VERIFY_HEAD), text.lastIndexOf(HEADER + COMMAND_HEAD));
  const idx = start < 0 ? text.lastIndexOf(HEADER) : start, pos = idx + HEADER.length;
  const end = text.lastIndexOf(COMMAND_END);
  const fixed = idx < 0 ? 0 : (end < pos ? text.length : end + COMMAND_END.length) - pos;
  const { block, parts } = projectParts(options, fixed, text);
  if (!block) return { prompt: text, parts };
  if (idx >= 0) {
    return { prompt: text.slice(0, pos) + block + '\n\n' + text.slice(pos), parts };
  }
  return { prompt: text + PREFIX + block, parts };
}

module.exports = { build, attach, commandRule, rulesOf, nextOf, sections, grams, readSafe: read, isInsideDir };
