#!/usr/bin/env node
'use strict';
// ============================================================================
// 写闸门（存底不卡对话 B，docs/acceptance/loop-snapshot-async.md）：
//   点发送后执行者先开跑，存底和轮前快照在后台做；AI 第一次要改文件时才停下等。
//   本文件两种用法：
//     1. code-session / code-driver 用 createGate() 建每一轮的闸门，用 needsGate() 判断一次工具调用要不要等；
//     2. 作为 Claude 的 PreToolUse 钩子脚本运行：`node code-write-gate.js <配置文件>`，
//        从 stdin 读工具调用，要等的向回环权限桥 POST /gate 长等待；出任何问题一律拦下（退出码 2）。
// 零依赖。
// ============================================================================
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');

// 存底完成前照常放行的只读工具（不等闸门）
const READ_TOOLS = new Set([
  'Read', 'Grep', 'Glob', 'LS', 'WebFetch', 'WebSearch', 'TodoWrite', 'TodoRead', 'AskUserQuestion',
  'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet', 'TaskOutput', 'BashOutput', 'NotebookRead',
  'ExitPlanMode', 'EnterPlanMode', 'ToolSearch', 'ListMcpResourcesTool', 'ReadMcpResourceTool',
  // 开子代理本身不写盘；子代理里的每次工具调用都会再过一次钩子
  'Agent', 'Task',
]);
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);
// 明确只读的命令（不带写盘参数）；其余命令都等存底完成（已定第 4 条）
const READ_CMDS = new Set(['ls', 'dir', 'cat', 'type', 'head', 'tail', 'rg', 'grep', 'find', 'pwd', 'wc',
  'get-childitem', 'get-content', 'gci', 'gc']);
const READ_GIT = new Set(['status', 'log', 'diff', 'show']);
const DENY_REASON = '回环在存底，暂时不能改文件，请稍后重试这一步';
const HOOK_TIMEOUT_S = 3600;

// 只认最简单的一段命令：不许重定向、命令替换、串命令；管道两边都得是只读命令
function isReadOnlyCommand(cmd) {
  const s = String(cmd || '').trim();
  if (!s || s.length > 2000) return false;
  if (/[;&<>`\n\r]|\$\(|\|\|/.test(s)) return false;
  return s.split('|').every((part) => {
    const words = part.trim().split(/\s+/).filter(Boolean);
    if (!words.length) return false;
    const head = words[0].replace(/^.*[\\/]/, '').replace(/\.exe$/i, '').toLowerCase();
    const rest = words.slice(1).map((w) => w.toLowerCase());
    if (head === 'git') {
      const sub = rest.find((w) => !w.startsWith('-'));
      if (!READ_GIT.has(sub) || rest.some((w) => w.startsWith('--output') || w === '-c' || w.startsWith('--exec'))) return false;
      return true;
    }
    if (!READ_CMDS.has(head)) return false;
    if (head === 'find' && rest.some((w) => /^-(delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)$/.test(w))) return false;
    if (head === 'rg' && rest.some((w) => w.startsWith('--pre'))) return false;
    return true;
  });
}

// 这次工具调用要不要等存底完成：只读白名单放行，Bash 只放只读命令，MCP 工具和其余一律等
function needsGate(toolName, input) {
  const name = String(toolName || '');
  if (!name) return true;
  if (READ_TOOLS.has(name)) return false;
  if (SHELL_TOOLS.has(name)) return !isReadOnlyCommand(input?.command);
  return true;
}

// 这次调用要写的文件（看得到路径的才有：Edit / Write / MultiEdit / NotebookEdit）。闸门按文件记原样（J4）、大文件先复制（J3）用；
// 命令行（Bash 等）看不到会写哪些文件，返回空
function pathOf(toolName, input) {
  if (SHELL_TOOLS.has(String(toolName || '')) || !input || typeof input !== 'object') return '';
  const p = input.file_path ?? input.notebook_path;
  return typeof p === 'string' && p.length <= 4096 ? p : '';
}

// 反重力（ACP）批准请求的 kind：读、搜、取网页、思考不写盘
function acpNeedsGate(kind) {
  return !['read', 'search', 'fetch', 'think'].includes(String(kind || ''));
}

/**
 * 每一轮一个闸门。state：pending（存底中）| open（存好了）| skipped（这一轮先不存底）| failed（存底失败 / 超时）| aborted（本轮停了）
 * 除了 aborted，其余三种结束状态都放行；只有 open 这一轮能一键恢复。
 * @param {{onChange?:(g:object, why:string)=>void, timeoutMs?:number, now?:()=>number}} o
 */
function createGate({ onChange = null, timeoutMs = 10 * 60 * 1000, now = Date.now } = {}) {
  const ctrl = new AbortController();
  let settle;
  const settled = new Promise((resolve) => { settle = resolve; });
  const fire = (why) => { try { onChange?.(g, why); } catch { /* 监听出错不影响闸门 */ } };
  let timer = null;
  const g = {
    state: 'pending',
    code: '', // 不放行时的原因编号：skipped / failed / timeout / folder / hook / stopped
    reason: '',
    phase: '',
    done: 0,
    total: 0,
    startedAt: now(),
    waiting: 0, // 正卡在闸门上的工具调用数
    calls: 0, // 本轮一共有多少次要等的调用（含闸门开了以后的）
    // AI 本轮第一次要改文件：{ at, waited, how, ms, state }。how：wait 等了闸门 / open 闸门已开 / backup 按文件记原样后放行（J4）。
    // ms 落定时 fire('first')，控制面 / 节点各自用 recordWait 记一行，攒「闸门等待中位数」
    first: null,
    signal: ctrl.signal,
    settled,
    get pending() { return g.state === 'pending'; },
    progress(p = {}) {
      if (!g.pending) return;
      // 同一阶段里「已存」只增不减；换阶段从头数
      const same = !p.phase || p.phase === g.phase;
      if (typeof p.phase === 'string' && p.phase) g.phase = p.phase;
      if (Number.isFinite(p.total) && p.total >= 0) g.total = Math.floor(p.total);
      if (Number.isFinite(p.done) && p.done >= 0) g.done = Math.max(same ? g.done : 0, Math.floor(p.done));
      else if (!same) g.done = 0;
      if (g.total && g.done > g.total) g.total = g.done;
      fire('progress');
    },
    open() { finish('open', '', ''); },
    fail(reason, code = 'failed') { finish('failed', code, reason); },
    skip(reason = '这一轮先不存底', code = 'skipped') { finish('skipped', code, reason); },
    // 本轮停了 / 会话删了：等着的一律不放行，后台的 Git 由 signal 中止
    abort(reason = '本轮已停止') { finish('aborted', 'stopped', reason); },
    /** 第一次写没走 wait()（按文件记原样后直接放行）：记下这次花的时间 */
    noteFirst(ms, how = 'backup') {
      if (g.first) return;
      g.first = { at: now(), waited: true, how, ms: Math.max(0, Math.round(ms) || 0), state: g.state };
      fire('first');
    },
    /** 等闸门结束：放行回 {go:true}；本轮停了回 {go:false}。signal 中止也回 {go:false}。 */
    wait(signal) {
      g.calls++;
      const t0 = now(), first = !g.first;
      if (first) g.first = { at: t0, waited: g.pending, how: g.pending ? 'wait' : 'open' };
      const landed = (v) => {
        if (first) { g.first.ms = Math.max(0, now() - t0); g.first.state = g.state; fire('first'); }
        return v;
      };
      if (!g.pending) return Promise.resolve(landed(verdict()));
      if (signal?.aborted) return Promise.resolve(landed({ go: false, state: g.state, reason: '已取消' }));
      g.waiting++;
      fire('wait');
      return new Promise((resolve) => {
        const onAbort = () => resolve({ go: false, state: g.state, reason: '已取消' });
        signal?.addEventListener('abort', onAbort, { once: true });
        settled.then(() => { signal?.removeEventListener('abort', onAbort); resolve(verdict()); });
      }).then(landed).finally(() => { g.waiting--; fire('release'); });
    },
    view() {
      return { state: g.state, phase: g.phase, done: g.done, total: g.total, startedAt: g.startedAt, waiting: g.waiting, ...(g.code && { code: g.code, reason: g.reason }) };
    },
  };
  function verdict() {
    return g.state === 'aborted' ? { go: false, state: g.state, reason: g.reason } : { go: true, state: g.state, ...(g.code && { code: g.code, reason: g.reason }) };
  }
  function finish(state, code, reason) {
    if (!g.pending) return;
    g.state = state;
    g.code = code;
    g.reason = String(reason || '');
    if (timer) clearTimeout(timer);
    if (state !== 'open') ctrl.abort(Object.assign(Error(g.reason || state), { gate: state }));
    settle(state);
    fire('state');
  }
  if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
    timer = setTimeout(() => finish('failed', 'timeout', `存底超过 ${Math.round(timeoutMs / 60000)} 分钟还没完成`), timeoutMs);
    timer.unref?.();
  }
  return g;
}

// ---------------------------------------------------------------- 闸门等待记录（每轮第一次写一行，不记路径）
const WAIT_LOG_MAX = 512 * 1024; // 超过就把旧的挪成 .1，只留两份
/** 把 g.first 追加成一行 JSON；没有第一次写、还没落定、写不进去都只回 false */
function recordWait(file, g, extra = {}) {
  const f = g?.first;
  if (!file || !f || !Number.isFinite(f.ms)) return false;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try { if (fs.statSync(file).size > WAIT_LOG_MAX) fs.renameSync(file, file + '.1'); } catch { /* 还没有这个文件 */ }
    const row = { at: new Date(f.at).toISOString(), ms: f.ms, waited: Boolean(f.waited), how: f.how, state: f.state || g.state, total: g.total || 0, ...extra };
    fs.appendFileSync(file, JSON.stringify(row) + '\n');
    return true;
  } catch { return false; }
}
/** 汇总：rows 是 recordWait 写的行。中位数按「每轮第一次写」算，没等的算 0 */
function waitStats(rows) {
  const ok = (rows || []).filter((r) => r && Number.isFinite(r.ms));
  const pick = (a, q) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(s.length * q))]; };
  const all = ok.map((r) => (r.waited ? r.ms : 0));
  const waited = ok.filter((r) => r.waited).map((r) => r.ms);
  const how = {};
  for (const r of ok) how[r.how || '?'] = (how[r.how || '?'] || 0) + 1;
  return { turns: ok.length, waitedTurns: waited.length, how, medianMs: pick(all, 0.5), p90Ms: pick(all, 0.9), maxMs: all.length ? Math.max(...all) : null, waitedMedianMs: pick(waited, 0.5) };
}

// ---------------------------------------------------------------- Claude PreToolUse 钩子
// 命令行引号：Windows 上 Claude 用 Git Bash 跑钩子（cmd 也认），用双引号 + 正斜杠；其余系统用单引号
function quoteArg(p, win = process.platform === 'win32') {
  const s = String(p);
  if (win) return '"' + s.replace(/\\/g, '/').replace(/"/g, '') + '"';
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

/** `--settings` 要带的内容：所有工具调用前先跑本脚本（脚本自己放行只读工具） */
function hookSettings({ node = process.execPath, script = __filename, cfgFile, win } = {}) {
  return {
    hooks: {
      PreToolUse: [{
        matcher: '*',
        hooks: [{ type: 'command', command: [node, script, cfgFile].map((x) => quoteArg(x, win)).join(' '), timeout: HOOK_TIMEOUT_S }],
      }],
    },
  };
}

function postGate(url, token, payload) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const body = Buffer.from(JSON.stringify(payload));
    const req = http.request({
      host: u.hostname, port: Number(u.port), path: u.pathname, method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': body.length, 'x-code-gate-token': token },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let parsed = null;
        try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* 非 JSON */ }
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.setTimeout(0);
    req.on('error', reject);
    req.end(body);
  });
}

async function hookMain({
  argv = process.argv.slice(2), stdin = process.stdin, stderr = process.stderr,
  exit = (c) => { process.exitCode = c; }, exitNow = (c) => process.exit(c),
} = {}) {
  const deny = (why) => { stderr.write(DENY_REASON + (why ? `（${why}）` : '') + '\n'); exit(2); };
  let raw = '';
  try { for await (const c of stdin) { raw += c; if (raw.length > 4 * 1024 * 1024) break; } } catch { /* 读不全按空处理 */ }
  let ev = {};
  try { ev = JSON.parse(raw) || {}; } catch { /* 读不懂就按要等处理 */ }
  if (!needsGate(ev.tool_name, ev.tool_input)) return exit(0);
  let cfg;
  try { cfg = JSON.parse(fs.readFileSync(argv[0], 'utf8')); } catch { return deny('读不到闸门配置'); }
  // 钩子自己的上限比 Claude 的钩子超时短：到点前先拦下，不让超时变成放行
  const timer = setTimeout(() => { deny('等存底超时'); exitNow(2); }, (HOOK_TIMEOUT_S - 60) * 1000);
  timer.unref?.();
  try {
    const file = pathOf(ev.tool_name, ev.tool_input); // 只带要写的文件路径，不带内容
    const r = await postGate(cfg.url, cfg.token, { tool_name: String(ev.tool_name || ''), tool_use_id: String(ev.tool_use_id || ''), ...(file && { path: file }) });
    if (r.status === 200 && r.body?.go === true) exit(0);
    else deny(r.body?.reason || '');
  } catch {
    deny('连不上回环');
  } finally { clearTimeout(timer); }
}

if (require.main === module) {
  hookMain().then(() => { /* 退出码已设 */ }, () => { process.stderr.write(DENY_REASON + '\n'); process.exitCode = 2; });
}

module.exports = { createGate, recordWait, waitStats, WAIT_LOG_MAX, needsGate, pathOf, acpNeedsGate, isReadOnlyCommand, hookSettings, hookMain, quoteArg, DENY_REASON, READ_TOOLS };
