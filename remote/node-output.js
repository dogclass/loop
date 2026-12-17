'use strict';
const { capsOf } = require('./executor-caps.js');
const actMod = require('./exec-act.js');
function addTokens(acc, e) {
  if (!e || typeof e !== 'object') return acc;
  const u = e.usage && typeof e.usage === 'object' ? e.usage : e.part && e.part.tokens && typeof e.part.tokens === 'object' ? e.part.tokens : null;
  if (!u) return acc;
  const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const cache = u.cache && typeof u.cache === 'object' ? n(u.cache.read) : 0;
  const a = acc || { in: 0, out: 0, cached: 0 };
  a.in += n(u.input_tokens ?? u.input ?? u.prompt_tokens);
  a.out += n(u.output_tokens ?? u.output ?? u.completion_tokens) + n(u.reasoning_output_tokens ?? u.reasoning);
  a.cached += n(u.cached_input_tokens ?? u.cache_read_input_tokens) + cache;
  return a;
}

// 累计值沿用执行者的 cached 字段，段内统一叫 cache。已关段之和即本段的起点，重启后也能接着算。
function syncSegment(j) {
  const last = j.segs?.at(-1);
  if (!last) return;
  const tok = { in: j.tok?.in || 0, out: j.tok?.out || 0, cache: j.tok?.cached || 0 };
  for (const s of j.segs.slice(0, -1)) {
    tok.in -= s.tok.in; tok.out -= s.tok.out; tok.cache -= s.tok.cache;
  }
  last.tok = tok;
}
function cutSegment(j, why, at = Date.now()) {
  syncSegment(j);
  const segs = j.segs ||= [];
  j.modelReq ??= j.model || '';
  segs.push({ model: j.model || '', effort: j.effort || '', why, round: why === 'start' ? 1 : j.round || 1, at, tok: { in: 0, out: 0, cache: 0 } });
  if (segs.length <= 20) return;
  // 保留当前模型和首轮计费边界，优先并最早的同模型段。
  for (const [i, a] of segs.entries()) {
    const k = segs.findIndex((s, k) => k > i && s.model === a.model && (s.round === 1) === (a.round === 1));
    if (k < 0) continue;
    const keepLast = k === segs.length - 1;
    const keep = keepLast ? segs[k] : a;
    const [merged] = segs.splice(keepLast ? i : k, 1);
    for (const field of ['in', 'out', 'cache']) keep.tok[field] += merged.tok[field];
    return;
  }
  // 冷却等原因可能留下空段，派单模型已另存；没有同模型可并时先收掉最早的空段。
  const empty = segs.findIndex((s, i) => i < segs.length - 1 && !(s.tok.in || s.tok.out || s.tok.cache));
  if (empty !== -1) segs.splice(empty, 1);
}

function parseLine(j, line, ledger = true, rememberError) {
  let e; try { e = JSON.parse(line); } catch { if (line.trim()) j.out.text.push(line); return; }
  if (!e || typeof e !== 'object') return;
  // 最近一步摘要（exec-act.js）：只记在 j.out 里（不落盘），由调用方节流后发给界面
  const steps = actMod.fromEvent(e);
  if (steps.length) actMod.note(j.out.act ||= actMod.fresh(), steps);
  if (e.type !== 'assistant') {
    j.tok = addTokens(j.tok, e);
    if (e.usage || e.part?.tokens) syncSegment(j);
  }
  const cost = e.type === 'result' ? e.total_cost_usd : e.part?.cost;
  if (ledger && Number.isFinite(cost) && cost >= 0) j.ledgerCost = (j.ledgerCost || 0) + cost;
  const sid = e.thread_id || e.session_id || e.sessionID || e.sessionId || e.chatId || (e.part && e.part.sessionID);
  if (sid && typeof sid === 'string' && sid.length < 80) j.sid = sid;
  // Codex
  if (e.type === 'item.completed' && e.item) {
    if (e.item.type === 'agent_message' && e.item.text) j.out.msgs.push(e.item.text);
    else if (e.item.type === 'command_execution') j.out.cmds++;
    return;
  }
  if (e.type === 'turn.completed' && e.usage) return;
  if (e.type === 'turn.failed' || e.type === 'error') {
    const x = e.error && typeof e.error === 'object' ? e.error : {};
    const d = x.data && typeof x.data === 'object' ? x.data : {};
    if (rememberError) {
      for (const value of [line, e.error, e.message, x.message, d.message, d.responseBody])
        if (typeof value === 'string') rememberError(value);
    }
    j.out.err = String(x.message || d.message || e.message || (typeof e.error === 'string' ? e.error : '') || x.name || '').slice(0, 1000)
      + (d.statusCode ? ` (HTTP ${d.statusCode})` : '') + (x.codex_error_info ? ` [${x.codex_error_info}]` : '');
    if (!j.out.err.trim()) j.out.err = JSON.stringify(e).slice(0, 300);
    return;
  }
  // Cursor / Grok：result 事件带最终回复
  if (capsOf(j.executor).claudeEvents && e.type === 'result' && (e.is_error || String(e.subtype).startsWith('error'))) {
    if (rememberError) for (const value of [e.result, ...(Array.isArray(e.errors) ? e.errors : [])])
      if (typeof value === 'string') rememberError(value);
    j.out.err = [e.result, ...(Array.isArray(e.errors) ? e.errors : []), e.subtype]
      .filter(x => typeof x === 'string' && x.trim()).join('\n').slice(0, 1000) || 'Claude 执行失败';
    return;
  }
  if (e.type === 'result' && typeof e.result === 'string') {
    j.out.final = e.result;
    if (e.is_error) { rememberError?.(e.result); j.out.err = e.result; }
    return;
  }
  if (e.type === 'assistant' && e.message && Array.isArray(e.message.content)) {
    if (capsOf(j.executor).claudeEvents) j.out.cmds += e.message.content.filter(c => c.type === 'tool_use').length;
    const t = e.message.content.filter((c) => c.type === 'text').map((c) => c.text).join('');
    if (t) j.out.msgs.push(t);
    return;
  }
  // OpenCode：part.type === 'text'
  if (e.part && e.part.type === 'text' && e.part.text) { j.out.msgs.push(e.part.text); return; }
  // OpenCode 的命令要人工确认时，后台跑没人点同意，会被当成拒绝、整个任务直接结束（退出码还是 0）
  if (e.part && e.part.type === 'tool' && e.part.state && e.part.state.status === 'error' && /rejected permission/i.test(String(e.part.state.error || ''))) {
    const cmd = e.part.state.input && (e.part.state.input.command || e.part.state.input.filePath) || e.part.tool || '';
    j.out.denied = true;
    j.out.err = `有一步要人工确认（${String(cmd).replace(/\s+/g, ' ').slice(0, 80)}），后台跑没人点同意被自动拒绝，任务就停了`;
    return;
  }
  if (typeof e.text === 'string' && e.text && !e.type) j.out.msgs.push(e.text);
  if (typeof e.content === 'string' && e.role === 'assistant') j.out.msgs.push(e.content);
}
// 纯文本审查也要检查整份答复，截掉前面的行可能把两条相反结论变成一条。
const answer = (j) => j.out.final || j.out.msgs[j.out.msgs.length - 1] || (j.role === 'review' ? j.out.text : j.out.text.slice(-40)).join('\n');

module.exports = { parseLine, answer, addTokens, cutSegment, syncSegment };
