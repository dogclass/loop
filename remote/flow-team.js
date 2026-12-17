'use strict';
// 队伍视图的时间线：把看板单（评论里带时间的状态变化）和派单（派单 / 开工 / 结束 / 合入时间）
// 拼成「卡片 + 状态时间线 + 通讯事件」，给窗口回放。只读，不改任何东西。
// 测试：remote/test/flow-team.test.js

const { passed } = require('./flow-verify.js');
const BOARD_STATE = { triage: 'todo', todo: 'todo', doing: 'run', review: 'wait', blocked: 'wait', done: 'done', cancelled: 'cancel' };
const OPEN = new Set(['todo', 'run', 'wait']);
const REVIEW_RE = /^(预审|终审|复查|审查)|只读(审查|复查)/;
const KINDS = { assign: 1, report: 1, review: 1, dm: 1, sys: 1 };
const MAX_ITEMS = 120, MAX_EVENTS = 600, TEXT = 160; // 本月范围也装得下（一个月一百来张）
const KEEP_OPEN = 7 * 86400e3; // 窗口外还开着的单，最多往回带 7 天

const clip = (s, n = TEXT) => {
  const a = Array.from(String(s ?? '').replace(/\s+/g, ' ').trim());
  return a.length > n ? a.slice(0, n - 1).join('') + '…' : a.join('');
};
// 通讯里点开看的原话（派单任务、执行者回复、打回 / 返工意见）：保留换行，封顶，免得每 20 秒的数据太大；全文在单子详情里
const BODY = 600;
// 太长时留开头和结尾（验收输出的失败原因一般在最后几行），去掉 ``` 这类只是排版用的行
const cap = (t) => {
  const a = Array.from(String(t).split('\n').filter((l) => !/^\s*```\w*\s*$/.test(l)).join('\n').trim());
  return a.length > BODY ? a.slice(0, 150).join('') + '\n…\n' + a.slice(-(BODY - 160)).join('') : a.join('');
};
const fits = (s) => Array.from(String(s ?? '').replace(/\s+/g, ' ').trim()).length <= TEXT; // 摘要里放得下就不用展开
// 复查单：按角色认（预审 / 终审都是 role=review、带 reviewOf），老单没角色的再看标题
const isReview = (j) => j.role === 'review' || Boolean(j.reviewOf) || (j.mode === 'read' && REVIEW_RE.test(j.title || ''));
const num = (x) => (Number.isFinite(x) ? x : null);

// 派单的结束状态：结束时那一刻算什么
function jobEnd(j) {
  if (j.status === 'done') return 'done';
  if (j.status === 'applied') return j.appliedAt ? 'wait' : 'done';
  if (['awaiting', 'awaiting-impact', 'conflict'].includes(j.status)) return 'wait';
  if (j.status === 'failed') return 'fail';
  if (['cancelled', 'rejected'].includes(j.status)) return 'cancel';
  return null;
}
function jobNow(j) {
  if (j.status === 'queued') return 'todo';
  if (['preparing', 'running', 'verifying', 'settling'].includes(j.status)) return 'run';
  return null;
}
const reportText = (j) => ({
  done: '做完了' + (j.mode === 'read' ? '（只读）' : ''),
  applied: '交单，后来合入了', awaiting: '做完了，等批准', 'awaiting-impact': '做完了，等你确认影响面',
  conflict: '做完了，但和现有改动冲突', failed: '没做成' + (j.error ? '：' + j.error : ''),
  cancelled: '取消了', rejected: '交单，后来被拒',
})[j.status] || j.status;
const remote = (j) => Boolean(j.node && j.node !== 'vps');
// 谁派的：主控 Claude / 你（页面、飞书）/ 系统（定时、自动）
const sender = (j) => (j.from === 'claude' ? 'lead' : ['page', 'feishu'].includes(j.from) ? 'me' : 'sys');

// 结束时间：老单可能没记 endedAt，退到最后更新时间 / 开工时间，至少让终态出现
const endAt = (j) => num(j.endedAt) ?? num(j.upd) ?? num(j.updatedAt) ?? num(j.startedAt) ?? num(j.createdAt);

function jobTimeline(j) {
  const tl = [{ t: j.createdAt, s: 'todo', who: j.executor }];
  if (num(j.startedAt)) tl.push({ t: j.startedAt, s: 'run', who: j.executor, node: remote(j) ? j.node : '' });
  const end = jobEnd(j);
  if (end) tl.push({ t: Math.max(endAt(j), tl.at(-1).t), s: end, who: j.executor });
  if (j.status === 'applied' && num(j.appliedAt)) tl.push({ t: j.appliedAt, s: 'done', who: j.executor });
  if (!end) { const s = jobNow(j); if (s && tl.at(-1).s !== s) tl.push({ t: j.startedAt || j.createdAt, s, who: j.executor, node: remote(j) ? j.node : '' }); }
  return tl.sort((a, b) => a.t - b.t);
}

function jobEvents(j, item) {
  const out = [], to = j.executor, boss = sender(j), review = isReview(j);
  // 指派只显示标题，任务原文都放进展开（和标题一样的不放）
  const task = String(j.prompt || '').trim();
  // 每条消息带固定的 k（单号 + 是哪一句），界面靠它记住哪条展开着；时间会变（老单汇报时间取 upd）不能拿来当 key
  out.push({ k: j.id + ':a', t: j.createdAt, kind: 'assign', from: boss, to, item, text: clip(j.title), ...(task && task !== String(j.title || '').trim() && { body: cap(task) }) });
  // 中间来回的话（flow.js 的 say：验收打回、升档续做、你 / 主控的打回和返工意见）
  for (const m of j.msgs || []) {
    if (!num(m.t) || !m.text) continue;
    out.push({ k: j.id + ':m' + m.t, t: m.t, kind: Object.hasOwn(KINDS, m.kind) ? m.kind : 'dm', from: m.from || '', to: m.to || '', item, text: clip(m.text), ...(!fits(m.text) && { body: cap(m.text) }) });
  }
  if (jobEnd(j)) {
    const at = endAt(j);
    if (j.verifyOk ?? passed(j)) {
      const base = j.verifyResult?.base;
      const note = base?.code && base.n ? '（起点就挂 ' + base.n + ' 条）' : '';
      out.push({ k: j.id + ':v', t: at - 1, kind: 'sys', from: 'worker', to: '', item, text: item + ' 验收命令通过' + note });
    }
    const head = review && j.verdict ? (j.finalOf ? '终审' : '预审') + '：' + j.verdict : reportText(j);
    const failed = j.status === 'failed', said = String(j.answer || '').trim();
    const line = said && !failed ? head + ' · ' + said : head;
    // 没做成：摘要是错误开头，展开看错误全文 + 执行者最后说的话
    const full = failed ? [String(j.error || '').trim() && '错误：' + String(j.error).trim(), said && '它最后说：' + said].filter(Boolean).join('\n\n') : said;
    out.push({ k: j.id + ':r', t: at, kind: review ? 'review' : 'report', from: to, to: boss === 'sys' ? 'lead' : boss, item, text: clip(line), ...(full && !fits(failed ? full : line) && { body: cap(full) }) });
  }
  if (j.status === 'applied' && num(j.appliedAt)) out.push({ k: j.id + ':ok', t: j.appliedAt, kind: 'sys', from: '', to: '', item, text: item + ' 已合入' });
  return out;
}

// 看板单在某个时刻归谁：那之前最近派出的单的执行者，否则看指派
const jobAt = (jobsOf, at) => jobsOf.filter((x) => x.createdAt <= at).at(-1);
function ticketWho(t, jobsOf, at) {
  const j = jobAt(jobsOf, at);
  if (j) return j.executor;
  const a = t.assignee || {};
  return a.kind === 'executor' ? a.who : a.kind === 'master' ? 'lead' : a.kind === 'person' ? 'me' : '';
}
// 看板单状态点：执行中时带上那张派单跑在哪台执行机（画绿线、执行机显示忙）
function ticketPoint(t, jobsOf, at, s) {
  const j = jobAt(jobsOf, at);
  return { t: at, s, who: ticketWho(t, jobsOf, at), ...(s === 'run' && j && remote(j) ? { node: j.node } : {}) };
}

function ticketTimeline(t, jobsOf) {
  // 第一个状态点：第一条状态变化评论的「从」，没有就当待办
  const tl = [ticketPoint(t, jobsOf, t.createdAt, BOARD_STATE[t.comments?.find((c) => c.from)?.from] || 'todo')];
  for (const c of t.comments || []) {
    if (!c.status || !num(c.t)) continue;
    const s = BOARD_STATE[c.status];
    if (s) tl.push(ticketPoint(t, jobsOf, c.t, s));
  }
  tl.sort((a, b) => a.t - b.t);
  // 评论里的状态变化缺了（老单）：至少让终态对上，而且排在最后
  const last = tl.at(-1), now = BOARD_STATE[t.status];
  if (now && last.s !== now) tl.push(ticketPoint(t, jobsOf, Math.max(num(t.updatedAt) ?? 0, last.t), now));
  return tl;
}

function ticketEvents(t, jobsOf) {
  const out = [{ t: t.createdAt, kind: 'sys', from: '', to: '', item: t.id, text: t.id + ' 建单：' + clip(t.title, 60) }];
  for (const c of t.comments || []) {
    if (!num(c.t) || c.type === 'progress') continue; // 进度评论和派单事件重复
    const who = ticketWho(t, jobsOf, c.t);
    if (c.status === 'done') out.push({ t: c.t, kind: 'sys', from: '', to: '', item: t.id, text: t.id + ' 完成' });
    else if (c.status === 'review') out.push({ t: c.t, kind: 'report', from: who || 'lead', to: 'me', item: t.id, text: clip(c.text) });
    else if (c.type === 'status' && /指派给/.test(c.text || '')) out.push({ t: c.t, kind: 'assign', from: c.by === 'person' ? 'me' : 'lead', to: who, item: t.id, text: clip(c.text) });
    else if (c.type === 'comment') {
      // 你写的 → 发给当时负责的人；执行者写的 → 发给主控；其余算主控
      const from = c.by === 'person' ? 'me' : c.by === 'agent' && who && who !== 'lead' && who !== 'me' ? who : 'lead';
      out.push({ t: c.t, kind: 'dm', from, to: from === 'me' ? who || 'lead' : from === 'lead' ? who || 'me' : 'lead', item: t.id, text: clip(c.text) });
    }
    else if (c.type === 'system' || c.type === 'status') out.push({ t: c.t, kind: 'sys', from: '', to: '', item: t.id, text: t.id + ' ' + clip(c.text, 120) });
  }
  return out;
}

function build({ tickets = [], jobs = [], costOf = () => null, now = Date.now(), since }) {
  since = Number.isFinite(since) ? since : now - 86400e3;
  const byId = new Map(jobs.map((j) => [j.id, j]));
  const owner = new Map(); // 派单 id → 卡片 id（挂看板单的折进看板单）
  const items = [], events = [];
  const jobCost = (j) => num(j.gateway?.amount) ?? num(costOf(j));
  const jobCny = (j) => num(j.gateway?.amount) ?? 0; // D24：网关单的金额是人民币，cost 里这一部分另记在 cny，界面分开写

  for (const t of tickets) {
    if (!num(t.createdAt)) continue;
    const jobsOf = jobs.filter((j) => j.ticket === t.id).sort((a, b) => a.createdAt - b.createdAt);
    for (const j of jobsOf) owner.set(j.id, t.id);
    const costs = jobsOf.map(jobCost).filter((x) => x !== null);
    items.push({ id: t.id, kind: 'ticket', title: clip(t.title, 60), createdAt: t.createdAt, parent: t.parent || '', blocks: t.blocks || [],
      timeline: ticketTimeline(t, jobsOf),
      cost: num(t.cost?.amount) || (costs.length ? costs.reduce((a, b) => a + b, 0) : null),
      cny: num(t.cost?.amount) ? num(t.cost?.cny) ?? 0 : jobsOf.reduce((a, j) => a + jobCny(j), 0),
      events: [...ticketEvents(t, jobsOf), ...jobsOf.flatMap((j) => jobEvents(j, t.id))] });
  }
  for (const j of jobs) {
    if (owner.has(j.id) || !num(j.createdAt)) continue;
    // role：这张单里执行者当的角色（复核 / 执行）。同一个执行者今天干活明天预审，所以角色跟单走，不跟人走
    const role = isReview(j) ? 'review' : 'do';
    items.push({ id: j.id, kind: 'job', role, title: clip(j.title, 60), createdAt: j.createdAt, executor: j.executor, model: j.model || '',
      node: remote(j) ? j.node : '', parent: j.parent || '', blocks: [], timeline: jobTimeline(j), cost: jobCost(j), cny: jobCny(j), events: jobEvents(j, j.id) });
  }

  // 只留窗口里动过的，或者还开着（7 天内建的）
  const lastAt = (it) => it.timeline.at(-1).t;
  let keep = items.filter((it) => lastAt(it) >= since || (OPEN.has(it.timeline.at(-1).s) && it.createdAt >= now - KEEP_OPEN));
  const open = (it) => OPEN.has(it.timeline.at(-1).s);
  keep.sort((a, b) => open(b) - open(a) || lastAt(b) - lastAt(a)); // 超出上限时先保还开着的
  keep = keep.slice(0, MAX_ITEMS).sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
  const ids = new Set(keep.map((it) => it.id));

  // 依赖边：上游 → 下游。子单 → 父单（父单等子单全完）；blocks：本单 → 被它挡住的单；派单 parent → 返工 / 预审
  const edges = [], seen = new Set();
  const card = (id) => owner.get(id) || id;
  const edge = (a, b) => {
    a = card(a); b = card(b);
    const k = a + '>' + b;
    if (a && b && a !== b && ids.has(a) && ids.has(b) && !seen.has(k)) { seen.add(k); edges.push({ from: a, to: b }); }
  };
  const explicit = new Set(tickets.filter(t => t.waitFor).map(t => t.id));
  for (const it of keep) {
    if (it.kind === 'ticket' && it.parent) edge(it.id, it.parent);
    if (it.kind === 'job' && it.parent && byId.has(it.parent)) edge(it.parent, it.id);
    for (const b of it.blocks) if (!explicit.has(b)) edge(it.id, b);
  }

  for (const t of tickets) for (const up of t.waitFor || []) edge(up, t.id);
  for (const j of jobs) for (const up of j.waitFor || []) edge(up, j.id);

  for (const it of keep) for (const e of it.events) if (e.t >= since && e.t <= now) events.push(e);
  events.sort((a, b) => a.t - b.t);
  const dropped = Math.max(0, events.length - MAX_EVENTS);
  const ev = events.slice(dropped);

  // 队员：常驻三位 + 窗口里出现过的执行者；模型取最近一张单
  const crew = ['codex', 'opencode', 'agy'];
  for (const it of keep) for (const p of it.timeline) if (p.who && !['lead', 'me', 'sys', 'worker'].includes(p.who) && !crew.includes(p.who)) crew.push(p.who);
  const model = {};
  for (const j of [...jobs].sort((a, b) => a.createdAt - b.createdAt)) if (j.model && j.createdAt >= since - KEEP_OPEN) model[j.executor] = j.model;
  const nodes = [...new Set(keep.flatMap((it) => it.timeline.map((p) => p.node)).filter(Boolean))];

  return {
    since, now, dropped,
    crew: crew.map((key) => ({ key, model: model[key] || '' })),
    nodes,
    items: keep.map(({ events: _e, blocks: _b, ...it }) => it),
    edges, events: ev,
  };
}

module.exports = { build, jobTimeline, ticketTimeline, BOARD_STATE };
