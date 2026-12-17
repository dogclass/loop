'use strict';
// 执行者「最近一步」摘要（act）：派出去的单在跑时，界面上能看到它正在干什么，不再像卡住。
// 三家的事件 → 一句话的最近一步 + 工具次数 + 改了几个文件：
//   Codex --json：item.started / item.completed 的 command_execution、file_change、agent_message、mcp_tool_call、web_search
//   Claude（及同格式的 Cursor / Grok）stream-json：assistant 里的 tool_use（Read / Edit / Bash …）和文字
//   OpenCode：part.type === 'tool' / 'text'
//   反重力：transcript.jsonl 的 PLANNER_RESPONSE（tool_calls、content），由 agy-progress.js 读来交给 fromAgy
// 只给界面看进度，不进任何判定。步骤只取文件名、命令开头几个词、中途说明的第一句，再按长相去掉像凭据的片段；
// 调用方照旧过各自的凭据过滤（VPS privateRun、节点 outputSensitive / 登录文件）。VPS、执行机、本机 / 回环共用这一份。
const STEP_MAX = 60;
const SEEN_MAX = 400;

// 像凭据的片段：常见前缀的令牌、Bearer、xxx_TOKEN=…、--token …、URL 里的账号密码、很长的不透明串
const SECRET_RES = [
  [/\b(?:sk|pk|rk|ghp|gho|ghu|ghs|ghr|github_pat|glpat|xox[abpr]|AKIA|AIza|ya29)[-_A-Za-z0-9.]{8,}/g, '***'],
  [/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '$1 ***'],
  [/\b([A-Za-z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASS|PWD|AUTH|CREDENTIALS?|COOKIE)[A-Za-z0-9_]*)\s*([=:])\s*(?:"[^"]*"|'[^']*'|\S+)/gi, '$1$2***'],
  [/(--?(?:api[-_]?key|key|token|password|passwd|pass|secret|auth|cookie|header|H)\b)(?:\s*=\s*|\s+)(?:"[^"]*"|'[^']*'|\S+)/gi, '$1 ***'],
  [/(\/\/)[^/\s:@]+:[^/\s@]+@/g, '$1***@'],
  [/[A-Za-z0-9+_=-]{32,}/g, '***'], // 不含 /：长路径不误伤
];
function scrub(text) {
  let s = String(text || '');
  for (const [re, to] of SECRET_RES) s = s.replace(re, to);
  return s;
}
const squash = (s) => String(s || '').replace(/\s+/g, ' ').trim();
function cut(s, max = STEP_MAX) {
  const t = squash(s);
  return t.length <= max ? t : t.slice(0, max - 1) + '…';
}
// 路径只留文件名（目录可能带用户名 / 私密目录名）
function base(p) {
  const s = String(unquote(p) || '').replace(/[\\/]+$/, '');
  return s.split(/[\\/]/).pop() || '';
}
function unquote(v) {
  if (typeof v !== 'string') return v;
  const t = v.trim();
  if (/^"[\s\S]*"$/.test(t)) { try { const x = JSON.parse(t); if (typeof x === 'string') return x; } catch { /* 原样 */ } }
  return t;
}
// 命令只留开头几个词：去掉 bash -lc / powershell -Command 外壳、开头的 cd 和环境变量赋值，取第一段
function cmdHead(cmd) {
  let s = Array.isArray(cmd) ? cmd.map(String).join(' ') : String(cmd || '');
  s = s.trim();
  for (let i = 0; i < 3; i++) {
    const m = /^(?:\S*[\\/])?(?:ba|z|da)?sh(?:\.exe)?\s+(?:-\w+\s+)*-l?c\s+(['"])([\s\S]*)\1\s*$/.exec(s)
      || /^(?:\S*[\\/])?(?:powershell|pwsh)(?:\.exe)?\s+(?:-\w+\s+)*-(?:Command|c)\s+(['"]?)([\s\S]*?)\1\s*$/i.exec(s)
      || /^(?:\S*[\\/])?cmd(?:\.exe)?\s+\/[cs]\s+(['"]?)([\s\S]*?)\1\s*$/i.exec(s);
    if (!m) break;
    s = m[2].trim();
  }
  const parts = s.split(/\s*(?:&&|\|\||;|\||\r?\n)\s*/).filter(Boolean);
  let first = parts.find((p) => !/^(?:cd|set|export|Set-Location|pushd)\b/i.test(p)) || parts[0] || '';
  first = first.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+)+/, '');
  const words = scrub(first).split(/\s+/).filter(Boolean);
  // 取前三个词；路径参数只留文件名
  return cut(words.slice(0, 3).map((w) => (/[\\/]/.test(w) && w.length > 20 ? base(w) : w)).join(' '), 40);
}
// 中途说明：第一句（第一行、到第一个句号为止）
function sayLine(text) {
  const first = String(text || '').split(/\r?\n/).map((l) => l.replace(/^[#>*\-\s`]+/, '').trim()).find(Boolean) || '';
  const end = first.search(/[。！？!?]|\.\s/);
  return cut(scrub(end > 8 ? first.slice(0, end + 1) : first));
}

const READ_TOOLS = /^(?:read|read_?file|view_?file|view|cat|open_?file|notebook_?read)$/i;
const EDIT_TOOLS = /^(?:edit|multi_?edit|write|write_?to_?file|replace_?file_?content|multi_?replace_?file_?content|apply_?patch|patch|create_?file|str_?replace(?:_based_edit_tool|_editor)?|notebook_?edit)$/i;
const RUN_TOOLS = /^(?:bash|shell|run_?command|run_?terminal_?cmd|exec(?:_command)?|terminal|powershell|local_shell)$/i; // guard:ok 工具名，不起进程
const SEARCH_TOOLS = /^(?:grep|grep_?search|glob|find_?by_?name|list|ls|list_?dir|codebase_?search|search|find)$/i;
const WEB_TOOLS = /^(?:web_?fetch|web_?search|search_?web|read_?url_?content|fetch)$/i;
const AGENT_TOOLS = /^(?:task|agent|invoke_?subagent|manage_?subagents|spawn_?agent)$/i;
const TODO_TOOLS = /^(?:todo_?write|todo|update_?plan|todo_list)$/i;
function pick(input, keys) {
  if (!input || typeof input !== 'object') return '';
  for (const k of keys) {
    const v = unquote(input[k]);
    if (typeof v === 'string' && v.trim()) return v;
    if (Array.isArray(v) && v.length) return v;
  }
  return '';
}
const FILE_KEYS = ['file_path', 'filePath', 'path', 'Path', 'AbsolutePath', 'TargetFile', 'notebook_path', 'file', 'target_file', 'filename'];
// 一次工具调用 → 一步
function toolStep(name, input, id) {
  const n = String(name || '').replace(/^mcp__[^_]+__/, '');
  const file = pick(input, FILE_KEYS);
  if (READ_TOOLS.test(n)) return { step: '读 ' + (base(file) || '文件'), kind: 'read', tool: true, id };
  if (EDIT_TOOLS.test(n)) {
    const f = typeof file === 'string' ? file : '';
    return { step: (/^(?:write|write_?to_?file|create_?file)$/i.test(n) ? '写 ' : '改 ') + (base(f) || '文件'), kind: 'edit', tool: true, files: f ? [f] : [], id };
  }
  if (RUN_TOOLS.test(n)) return { step: '跑 ' + (cmdHead(pick(input, ['command', 'CommandLine', 'cmd', 'commandLine', 'script'])) || '命令'), kind: 'run', tool: true, id };
  if (SEARCH_TOOLS.test(n)) {
    const dir = pick(input, ['DirectoryPath', 'SearchPath']);
    return { step: /^(?:list|ls|list_?dir)$/i.test(n) ? '看目录 ' + base(dir || file) : '搜 ' + cut(scrub(pick(input, ['pattern', 'Query', 'query', 'Pattern', 'glob']) || ''), 24), kind: 'search', tool: true, id };
  }
  if (WEB_TOOLS.test(n)) return { step: '查资料', kind: 'web', tool: true, id };
  if (AGENT_TOOLS.test(n)) return { step: /manage/i.test(n) ? '等子任务' : '派子任务', kind: 'agent', tool: true, id };
  if (TODO_TOOLS.test(n)) return { step: '更新待办', kind: 'todo', tool: false, id };
  return { step: '用工具 ' + cut(scrub(n), 30), kind: 'tool', tool: true, id };
}

// Codex / Claude / OpenCode 的一行事件 → 0 到多步
function fromEvent(e) {
  if (!e || typeof e !== 'object') return [];
  // Codex
  if ((e.type === 'item.started' || e.type === 'item.completed' || e.type === 'item.updated') && e.item && typeof e.item === 'object') {
    const it = e.item, id = typeof it.id === 'string' ? it.id : undefined, done = e.type === 'item.completed';
    if (it.type === 'command_execution') return [{ step: '跑 ' + (cmdHead(it.command) || '命令'), kind: 'run', tool: true, id }];
    if (it.type === 'file_change' && done) {
      const files = (Array.isArray(it.changes) ? it.changes : []).map((c) => c && typeof c.path === 'string' ? c.path : '').filter(Boolean);
      return [{ step: files.length > 1 ? `改 ${files.length} 个文件` : '改 ' + (base(files[0]) || '文件'), kind: 'edit', tool: true, files, id }];
    }
    if (it.type === 'agent_message' && done && it.text) return [{ step: sayLine(it.text), kind: 'say' }];
    if (it.type === 'mcp_tool_call') return [{ step: '用工具 ' + cut(scrub(it.tool || it.server || ''), 30), kind: 'tool', tool: true, id }];
    if (it.type === 'web_search') return [{ step: '查资料', kind: 'web', tool: true, id }];
    if (it.type === 'todo_list' && done) return [{ step: '更新待办', kind: 'todo' }];
    return [];
  }
  // Claude（Cursor / Grok 同格式）
  if (e.type === 'assistant' && e.message && Array.isArray(e.message.content)) {
    const out = [];
    for (const c of e.message.content) {
      if (!c || typeof c !== 'object') continue;
      if (c.type === 'tool_use') out.push(toolStep(c.name, c.input, typeof c.id === 'string' ? c.id : undefined));
      else if (c.type === 'text' && typeof c.text === 'string' && c.text.trim()) out.push({ step: sayLine(c.text), kind: 'say' });
    }
    return out;
  }
  // OpenCode
  if (e.part && typeof e.part === 'object') {
    if (e.part.type === 'tool' && e.part.tool) return [toolStep(e.part.tool, e.part.state?.input, String(e.part.callID || e.part.id || '') || undefined)];
    if (e.part.type === 'text' && typeof e.part.text === 'string' && e.part.text.trim()) return [{ step: sayLine(e.part.text), kind: 'say' }];
  }
  return [];
}
// 反重力 transcript 的一行（已解析）→ 0 到多步
function fromAgy(o) {
  if (!o || typeof o !== 'object' || o.type !== 'PLANNER_RESPONSE') return [];
  const out = [];
  if (typeof o.content === 'string' && o.content.trim()) out.push({ step: sayLine(o.content), kind: 'say' });
  for (const c of Array.isArray(o.tool_calls) ? o.tool_calls : []) if (c && typeof c === 'object' && c.name) out.push(toolStep(c.name, c.args));
  return out;
}

// 累计状态（只在内存里，不落盘）：最近一步、什么时候、工具次数、改过的文件
function fresh() { return { step: '', kind: '', at: 0, tools: 0, files: new Set(), seen: new Set(), v: 0 }; }
function note(raw, steps, now = Date.now()) {
  let changed = false;
  for (const s of steps || []) {
    if (!s || !s.step) continue;
    // 同一个调用（Codex 先 started 再 completed）只数一次
    const again = s.id && raw.seen.has(s.id);
    if (s.id && !again) { if (raw.seen.size >= SEEN_MAX) raw.seen.clear(); raw.seen.add(s.id); }
    if (s.tool && !again) raw.tools++;
    for (const f of s.files || []) if (raw.files.size < 1000) raw.files.add(f);
    raw.step = s.step; raw.kind = s.kind || ''; raw.at = now; changed = true;
  }
  if (changed) raw.v++;
  return changed;
}
function view(raw) {
  if (!raw || !raw.at) return null;
  return { step: raw.step, kind: raw.kind, at: raw.at, tools: raw.tools, files: raw.files.size };
}
// 节流：同一单 every 毫秒内最多调一次 fn；中间来的合并成最后一次（尾巴照样送出去）
function throttle(fn, every = 2000, { now = Date.now, timers = { setTimeout, clearTimeout } } = {}) {
  let last = -Infinity, timer = null;
  const fire = () => { timer = null; last = now(); fn(); };
  return {
    poke() {
      if (timer) return;
      const wait = last + every - now();
      if (wait <= 0) fire();
      else { timer = timers.setTimeout(fire, wait); timer?.unref?.(); }
    },
    flush() { if (timer) { timers.clearTimeout(timer); fire(); } },
    stop() { if (timer) timers.clearTimeout(timer); timer = null; },
  };
}
// 活着 vs 卡住：两次采样之间执行者进程树的 CPU 时间涨没涨（null = 量不到）
function busy(prev, cur) {
  if (!Number.isFinite(prev) || !Number.isFinite(cur)) return null;
  return cur > prev;
}
const KINDS = ['say', 'read', 'edit', 'run', 'search', 'web', 'agent', 'todo', 'tool', ''];
module.exports = { fromEvent, fromAgy, toolStep, cmdHead, sayLine, scrub, base, fresh, note, view, throttle, busy, KINDS, STEP_MAX };
