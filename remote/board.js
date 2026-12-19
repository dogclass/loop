'use strict';
const { capsOf } = require('./executor-caps.js');
const platform = require('./platform/index.js');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { ymd, TZ } = require('./time.js');
const { passed, lockPaths } = require('./flow-verify.js');
const { repoKey } = require('./flow-repo.js');
const { github, reduceQueue, githubPrefix } = require('./board-github.js');
const store = require('./board-store.js');
const { readResponseJson } = require('./jsonfile.js');
const { classify } = require('./flow-classify.js');
const { LEVELS } = require('./flow-size.js');
const { label, summary } = require('./flow-ledger.js');
const replies = require('./flow-reply.js');

const moves = { triage: ['todo', 'blocked', 'cancelled'], todo: ['doing', 'blocked', 'cancelled'],
  doing: ['review', 'blocked', 'cancelled'], review: ['done', 'todo', 'blocked', 'cancelled'],
  blocked: ['todo', 'cancelled'], done: [], cancelled: [] };
const terminal = new Set(['done', 'applied', 'conflict', 'awaiting', 'failed', 'cancelled', 'rejected', 'batched']);
const fail = (message, status = 400) => { throw Object.assign(Error(message), { status }); };
function transition(from, to) {
  if (!moves[from]?.includes(to)) fail('不能从 ' + from + ' 转到该状态');
}
const desktop = () => fail('请到电脑控制台操作', 403);
const closed = status => ['done', 'cancelled'].includes(status);
const watchOpen = w => ['fixed', 'waiting', 'watching'].includes(w?.state); // 修复验证还没出结果（第 4b 批）
const awaitingImpact = t => !closed(t.status) && currentRun(t)?.status === 'awaiting-impact';
const needsPerson = t => Boolean(awaitingImpact(t) || t.dispatchNeed || t.githubNeed || t.personWake || ['review', 'blocked'].includes(t.status) ||
  t.assignee.kind === 'person' && !closed(t.status));
const needReason = t => (awaitingImpact(t) && '等你确认影响面' || t.dispatchNeed || t.githubNeed || t.personWake || t.lastChange ||
  (t.comments.at(-1)?.t === t.updatedAt && t.comments.at(-1).text) || '更新需求单').slice(0, 160);
const currentRun = t => t.runs.findLast(r => r.mention == null && r.attempt === t.attempt &&
  r.attempt > (t.cutoffAttempt || 0) && !terminal.has(r.status));
const canQueue = t => t.assignee.kind === 'executor' && !t.fused && !closed(t.status) &&
  (Boolean(currentRun(t)) || ['doing', 'review', 'blocked'].includes(t.status));
const wakeKinds = { reply: '等回复', review: '等验收', children: '等子单全完', ci: '等 CI', at: '定时' };
const waiting = t => (t.wakes || []).filter(w => w.status === 'waiting');
const due = w => w.at ?? w.deadline;
const queueSeq = t => t.pending ? t.pendingSeq ?? Infinity : Infinity;
const queueOrder = (a, b) => a.priority - b.priority || queueSeq(a) - queueSeq(b);
const initial = () => ({ last: 0, tickets: {}, members: {} });
const ticketDefaults = { title: '', cwd: '', acceptance: '', verify: '', lock: [], description: '', priority: 1, labels: [],
  waitFor: [], parent: '', level: '', model: '', mode: 'read' };
const signalSources = ['risk', 'errstats', 'appeal', 'wechat', 'patrol'];
const sourcePattern = /^[a-z][a-z0-9-]{1,31}$/;
const levels = ['info', 'warn', 'urgent'];
const sourceDefaults = { enabled: true, dailyCap: 20 };
const urgentExtra = 20;
const defaultGlobalDailyCap = 500;
const defaultSeenRetainDays = 30;
const signalKeys = new Set(['id', 'at', 'source', 'kind', 'severity', 'fingerprint', 'title', 'summary',
  'metrics', 'refs', 'people', 'replied', 'replyHook', 'needsRaw', 'audience', 'retainDays', 'labels', 'repeat']);
const record = x => x != null && typeof x === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(x));
const own = (map, key) => map && Object.hasOwn(map, key) ? map[key] : undefined;
const required = ok => { if (!ok) fail('信号格式无效'); };
// ymd 先加北京时间偏移再取四位年份。只验原始 Date 可构造，靠近上界时仍可能在 toISOString 抛错。
const signalTime = ms => Number.isSafeInteger(ms) && ms >= 0 && ms < Date.UTC(10000, 0, 1) - TZ;
function signalText(value, max = 4000) {
  str(value, max, true);
  const email = /[\w.%+-]@(?:[\w-]+\.)+[a-z]{2,}/i;
  // 手机号允许 3-4-4 空格 / 横线分组（和 cloud/redact.js 同一条），身份证照旧
  const phoneOrId = /(?<!\d-?)(?:\+?86[ -]?)?1[3-9]\d([ -]?)\d{4}\1\d{4}(?!-?\d)|(?<!\d)\d{17}[\dxX](?!\d)/;
  const ipv4 = /(?<!\d)(?:(?:25[0-5]|2[0-4]\d|1\d\d|0?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|0?\d?\d)(?!\d)/;
  const activation = /\b(?:[a-z\d]{4}-){3,}[a-z\d]{4}\b|\b(?:[a-z\d]{5}-){3,}[a-z\d]{5}\b|(?:激活码|activation\s*code)\s*[:：=]?\s*[a-z\d]{8,}\b/i;
  required(![email, phoneOrId, ipv4, activation, /rr_[\w-]{16,}/].some(re => re.test(value)));
}
function validateCounts(x) {
  const count = (n, max) => Number.isSafeInteger(n) && n >= 0 && n <= max;
  required(count(x.refs, 500));
  required(!('people' in x) || count(x.people, 2000));
  required(!('replied' in x) || count(x.replied, x.refs));
  required(!('replyHook' in x) || typeof x.replyHook === 'boolean');
}
function validateSignal(x) {
  required(record(x) && Object.keys(x).every(k => signalKeys.has(k)));
  signalText(x.id, 64); required(/^[\w.:-]+$/.test(x.id));
  signalText(x.source, 32); required(sourcePattern.test(x.source));
  signalText(x.kind, 64); signalText(x.fingerprint, 128);
  signalText(x.title, 120); signalText(x.summary, 2000);
  required(signalTime(x.at));
  required(levels.includes(x.severity) && ['tech', 'person'].includes(x.audience) && typeof x.needsRaw === 'boolean');
  required(!('retainDays' in x) || Number.isSafeInteger(x.retainDays) && x.retainDays > 0);
  // repeat：云端把一小时内同一问题的重复攒成一条（第 4a 批），计数一次加 N
  required(!('repeat' in x) || Number.isSafeInteger(x.repeat) && x.repeat >= 1 && x.repeat <= 1e6);
  required(record(x.metrics) && Object.keys(x.metrics).length <= 20);
  for (const [key, n] of Object.entries(x.metrics)) { signalText(key, 64); required(Number.isFinite(n)); }
  required(Array.isArray(x.labels) && x.labels.length <= 10);
  if (Array.isArray(x.refs)) {
    // 旧清单和本机巡检的 refs 是详情指引，始终不计入可回复人数。
    required(x.refs.length <= 5 && !('replied' in x) && !('replyHook' in x));
    if ('people' in x) validateCounts({ refs: 0, people: x.people });
    for (const r of x.refs) {
      required(record(r) && Object.keys(r).every(k => k === 'label' || k === 'how'));
      signalText(r.label, 80); signalText(r.how, 500);
    }
  } else {
    validateCounts(x);
  }
  for (const l of x.labels) signalText(l, 64);
}
function signalStats(signals, source, day) {
  const s = own(signals?.sources, source) || sourceDefaults;
  return s.day === day ? s : { enabled: s.enabled, dailyCap: s.dailyCap, day, created: 0, skipped: 0, capped: 0 };
}
function capMessage(source, s) {
  if (s.urgentLimit !== undefined) return `信号 ${source} 今天紧急信号也到上限 ${s.urgentLimit} 张，其余 ${s.capped} 条已跳过`;
  return `信号 ${source} 今天已到上限 ${s.limit} 张，其余 ${s.capped} 条已跳过`;
}
// 去重索引随快照重放，按散列前缀分桶，避免每条事件都复制所有历史 id。
// 只存清单摘要。老版本只有最后一个游标记了清单，没有归属的收据、单据和回执不得猜测所属空间。
const feedKey = u => crypto.createHash('sha256').update(String(u)).digest('hex').slice(0, 16);
const receiptKey = (x, local = false) => crypto.createHash('sha256').update((local ? 'local/' : '') + x.source + ':' + x.id).digest('hex');
function feedState(all = {}, feed) {
  if (!feed) return all; // 本机巡检，独立于远端清单
  if (all.feeds?.[feed]) return all.feeds[feed];
  if (all.feed === feed) return { cursor: all.cursor, sources: all.sources };
  return {};
}
function cutoffDay(dayStr, retainDays) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dayStr || ''));
  if (!m) return '';
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) - Math.max(0, retainDays - 1) * 86400e3;
  return new Date(ms).toISOString().slice(0, 10);
}
function hasSeen(signals, key) {
  const bucket = key.slice(0, 3);
  if (signals?.seen?.[bucket]?.[key]) return true;
  const byDay = signals?.seenByDay;
  if (byDay && typeof byDay === 'object') {
    for (const d of Object.values(byDay)) {
      if (d?.[bucket]?.[key]) return true;
    }
  }
  return false;
}
function reduceSignal(state, e, seenRetainDays = defaultSeenRetainDays) {
  const feed = e.scope || e.received?.feed || e.setting?.feed;
  const signals = { ...feedState(state.signals, feed) };
  if (e.type === 'cursor') { signals.cursor = e.cursor; if (e.feed) signals.feed = e.feed; }
  if (e.type === 'pull') signals.pull = e.pull;
  if (e.setting || e.received) {
    const { source, day, key, outcome } = e.setting || e.received;
    const s = { ...signalStats(signals, source, day) };
    if (e.setting) Object.assign(s, e.setting.settings);
    let skipNewSource = false;
    if (e.received) {
      const bucket = key.slice(0, 3);
      const cut = cutoffDay(day, seenRetainDays);
      const prevByDay = signals.seenByDay && typeof signals.seenByDay === 'object' ? signals.seenByDay : {};
      const nextByDay = {};
      for (const [d, buckets] of Object.entries(prevByDay)) {
        if (!cut || d >= cut) nextByDay[d] = buckets;
      }
      const dayBuckets = nextByDay[day] || {};
      nextByDay[day] = { ...dayBuckets, [bucket]: { ...dayBuckets[bucket], [key]: true } };
      signals.seenByDay = nextByDay;
      if (signals.seen) {
        signals.seenLegacyDay ??= day;
        if (cut && signals.seenLegacyDay < cut) {
          delete signals.seen;
          delete signals.seenLegacyDay;
        }
      }
      const prevDaily = signals.daily?.day === day ? signals.daily : { day, created: 0, capped: 0 };
      const daily = { ...prevDaily };
      if (outcome === 'created') { s.created++; daily.created++; }
      if (outcome === 'disabled' || outcome === 'cap') s.skipped++;
      if (outcome === 'cap') {
        daily.capped++;
        if (e.received.globalCap) {
          daily.limit = e.received.globalLimit;
          daily.capAt ??= e.t;
          if (!own(signals.sources, source)) skipNewSource = true;
        } else {
          s.capped++;
          s.limit = s.dailyCap;
          if (e.received.urgent) s.urgentLimit = s.dailyCap + urgentExtra;
          s.capAt ??= e.t;
        }
      }
      signals.daily = daily;
    }
    if (!skipNewSource) signals.sources = { ...signals.sources, [source]: s };
  }
  if (!feed) return { ...state, signals };
  return { ...state, signals: { ...state.signals, feeds: { ...state.signals?.feeds, [feed]: signals } } };
}
function reduce(state, e, seenRetainDays = defaultSeenRetainDays) {
  state = reduceQueue(state, e);
  if (e.type === 'github-ack') return state;
  if (['cursor', 'pull', 'signal-setting', 'signal-skip'].includes(e.type)) return reduceSignal(state, e, seenRetainDays);
  if (e.received) state = reduceSignal(state, e, seenRetainDays);
  if (e.type === 'member') {
    const members = { ...state.members, [e.name]: e.member };
    if (!e.member) delete members[e.name];
    return { ...state, members };
  }
  if (!/^BD-[1-9]\d*$/.test(e.id)) throw Error('单号损坏');
  let t = state.tickets[e.id];
  if (e.type === 'created' && !t && typeof e.fields?.title === 'string' && typeof e.fields.cwd === 'string') {
    t = { ...e.fields, id: e.id, createdAt: e.t, version: 0, attempt: 0, retries: 0,
      runs: [], comments: [], wakes: [], cost: { tokens: 0, amount: 0 } };
  } else if (e.type !== 'changed' || !t) throw Error('需求单事件损坏');
  const signal = t.signal;
  const previous = t.status;
  t = { ...t, ...e.changes, version: t.version + 1, updatedAt: e.t };
  if (t.signal && !t.signal.audience && (e.fields || e.received)) {
    const audience = t.labels.includes('对外沟通') ? 'person' : signal?.audience || (e.fields ? 'tech' : '');
    if (audience) t.signal = { ...t.signal, audience };
  }
  if (e.wakeUpdates) {
    const updates = new Map(e.wakeUpdates.map(w => [w.id, w]));
    t.wakes = t.wakes.map(w => updates.has(w.id) ? { ...w, ...updates.get(w.id) } : w);
  }
  if (e.newWake) t.wakes = [...(t.wakes || []), { ...e.newWake, createdSeq: e.seq, createdAt: e.t }];
  if (t.pending && t.assignee.member && (e.changes?.pending || e.changes?.assignee)) t.pendingSeq = e.seq;
  if (e.comment) t.comments = [...t.comments, { ...e.comment, by: e.by, t: e.t,
    ...(previous !== t.status ? { from: previous, status: t.status, seq: e.seq, title: t.title } : {}) }];
  if (e.wakeComments) t.comments = [...t.comments, ...e.wakeComments.map(c => ({ ...c, by: 'system', seq: e.seq, t: e.t }))];
  if (e.receipts?.length) {
    const updates = new Map(e.receipts.map(({ index, ...fields }) => [index, fields]));
    t.comments = t.comments.map((c, i) => updates.has(i) ? { ...c, ...updates.get(i) } : c);
  }
  if (e.fields?.assignee || e.changes?.assignee) { t.assignedSeq = e.seq; t.assignedAt = e.t; }
  t.lastChange = e.wakeComments?.at(-1)?.text.slice(0, 160) || e.changes?.queueReason || e.comment?.text.slice(0, 160) || (e.run ? e.run.id + ' · ' + e.run.status :
    e.changes?.assignee ? '指派给 ' + (t.assignee.who || '未指派') : e.type === 'created' ? '新建需求单' : e.receipts?.length ? (e.received && e.receipts[0]?.text || t.lastChange) : '更新需求单');
  if (e.run) {
    const old = t.runs.find(r => r.id === e.run.id);
    const run = { ...old, ...e.run, queuedAt: old?.queuedAt ?? old?.startedAt ?? e.t };
    t.runs = old ? t.runs.map(r => r === old ? run : r) : [...t.runs, run];
    // D24：amount 是总数（老数据只有它）；cny 是其中网关单（gatewayAmount 有值，人民币）的部分，其余是美元估算
    const cny = (r, amount) => r?.gatewayAmount != null ? amount || 0 : 0;
    t.cost = { tokens: t.cost.tokens + (e.run.tokens || 0) - (old?.tokens || 0),
      amount: t.cost.amount + ((e.run.amount || 0) - (old?.amount || 0)),
      cny: (t.cost.cny || 0) + cny(run, e.run.amount) - cny(old, old?.amount) };
  }
  return { ...state, last: Math.max(state.last, Number(e.id.slice(3))), tickets: { ...state.tickets, [e.id]: t } };
}
function str(s, max, required = false) {
  if (typeof s !== 'string' || s.length > max || required && !s.trim()) fail('文字为空、过长或格式不对');
  // 末两条：连接串里的 user:pass@（任意协议，密码段不跨 / ? # @），Cookie / Set-Cookie 头带 name= 的键值
  if (/\b(?:Bearer|Basic)\s+\S+|(?:sk-|github_pat_|gh[pousr]_|glpat-|xox[baprs]-|AIza|AKIA|ASIA)[\w-]{8,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+|-----BEGIN .*PRIVATE KEY-----|(?:api[_-]?key|token|password|secret)["']?\s*[:=]\s*["']?[^\s*]+|(?<![\w+.-])[a-z][\w+.-]{0,31}:\/\/[^\s/?#@:]{0,128}:[^\s/?#@]{1,256}@|\b(?:set-)?cookie["']?\s*[:=]\s*["']?[^\s=;"']+=/i.test(s)) fail('请移除正文中的凭据');
  return s;
}
function list(v, size = 80) {
  if (!Array.isArray(v) || v.length > 100) fail('列表格式不对或过长');
  return [...new Set(v.map(s => str(s, size, true)))];
}
function checkVersion(ifVersion, version) {
  if (!Number.isSafeInteger(ifVersion)) fail('需要整数 ifVersion');
  if (ifVersion !== version) fail('需求单版本已变，请刷新', 409);
}
// 旧版 CI 唤醒只记录了 GitHub 前缀，仍可能被后续的 after 派单选中。
function promptComment(c) {
  if (c.source === 'wake' && !c.taint && c.text.startsWith(githubPrefix)) return { ...c, taint: { why: '来自 GitHub CI' } };
  return c;
}
// 邮件主题和摘要只在看板展示。派单、返工和 @ 提问共用固定标题，题面只带人写的描述、验收项和评论。
const jobTitle = t => t.signal?.source === 'mail' && t.signal.kind === 'mail' && !t.signal.feed ? '邮件信号 ' + t.id : t.title;
const promptTitle = t => (t.importRepo ? githubPrefix : '') + jobTitle(t);
function dispatchPrompt(t, previous) {
  const comments = t.comments.map((c, index) => ({ ...c, index })).filter(c =>
    (c.type === 'comment' || c.source === 'wake' && c.target === 'executor') && !c.note && c.trigger !== 'none');
  const base = [promptTitle(t), t.description, t.acceptance].filter(Boolean).join('\n\n');
  const queued = comments.filter(c => c.queued);
  if (!previous) {
    const recent = comments.slice(-10);
    const selected = comments.filter(c => c.queued || recent.includes(c));
    const perComment = Math.min(800, Math.floor((50000 - base.length) / (selected.length || 1)) - 2);
    return { text: [base, ...selected.map(c => c.text.slice(0, Math.max(1, perComment)))].join('\n\n'),
      included: selected.map(promptComment), read: selected.map(c => c.index) };
  }
  const since = comments.filter(c => c.queued || c.index >= (previous.commentCount ?? 0));
  const heading = '上次以来 · ' + previous.status + '\n';
  const result = [previous.result, ...since.map(c => c.text)].filter(Boolean).join('\n');
  const context = heading + result.slice(-(4000 - heading.length));
  // 队列可能超过十条。被上下文长度挤掉的待办意见仍在本次任务正文中各占一份。
  const missing = queued.filter(c => !context.includes(c.text));
  const room = Math.floor((50000 - context.length - base.length - 4) / (missing.length || 1)) - 1;
  const more = missing.map(c => c.text.slice(0, Math.max(1, room))).join('\n');
  let remaining = 4000 - heading.length;
  const included = since.filter(c => c.text).reverse().filter(c => {
    const visible = remaining > 0;
    remaining -= c.text.length + 1;
    return visible || c.queued;
  });
  return { included: included.map(promptComment), text: [context, base, more].filter(Boolean).join('\n\n'),
    read: since.filter(c => c.queued || context.includes(c.text)).map(c => c.index) };
}
const runDone = j => [...new Set(j.redlines?.rules.filter(r => j.redlines.actual.includes(r.id)).flatMap(r => r.done || []) || [])];
function runSummary(j) {
  return { ...(j.sourceChecked && { sourceChecked: true }), ...(j.taint && { taint: j.taint }), ...(j.node && j.node !== 'vps' ? { node: j.node, project: j.project } : {}), id: j.id, ticket: j.ticket, attempt: j.attempt, executor: label(j.executor), model: label(j.model),
    status: j.status, startedAt: j.startedAt ?? null, endedAt: j.endedAt ?? null,
    tokens: j.gateway?.tokens ?? (j.tok ? (j.tok.in || 0) + (j.tok.out || 0) : null),
    gatewayAmount: j.gateway?.amount ?? null, amount: j.gateway?.amount ?? j.ledgerCost ?? null,
    ...(runDone(j).length ? { doneChecks: runDone(j) } : {}),
    files: j.files?.length || 0, ...(j.mention != null ? { mention: j.mention } : {}) };
}
function runChecks(j) {
  return { verifyOk: passed(j),
    ...(Array.isArray(j.files) && { add: j.files.reduce((n, f) => n + (f.add || 0), 0),
      del: j.files.reduce((n, f) => n + (f.del || 0), 0) }) };
}
const reasons = { config: '模型配置不可用', infra: '网络、超时或服务暂不可用', env: '验收环境或配置错误', auth: '鉴权失败',
  pay: '余额或额度不足', free_limit: '免费额度不足', codex_quota: '账号额度不足', agy_quota: '账号额度不足', budget: '超出运行预算' };

module.exports = function board({ dir, create, checkQueued = () => {}, destination = fields => fields, projectDir, executors, jobs, members = async () => [], routesFor = () => null, nodeTarget, notify = () => {}, verifyWindow, rootCause,
  dependencyBeat = () => {}, continueRun = () => false, cancelRun, defaultPerson = () => '我',
  generateTextDetailed, redactForText, onSignalReply,
  request, githubApiBase, githubBeat, signalFeed = () => '', signalToken = () => '', signalFetch, onQuota = () => {}, onSignalFixed = () => false, onSignalLive = async () => { throw Error('没登录回环云端'); }, signalTimeout = 15000, signalBeat = () => {},
  signalGlobalDailyCap = defaultGlobalDailyCap, seenRetainDays = defaultSeenRetainDays, eventRetainDays = 90,
  containsSecret = () => false, saveJobs = () => {}, risk = j => j.risk || [], phoneBlock = j => risk(j), isFree = () => false, now = Date.now, beat = () => {} }) {
  const started = now();
  let db, stopped = false;
  const storage = () => db ??= store({ dir, now, initial, retainDays: eventRetainDays, reduce: (s, e) => reduce(s, e, seenRetainDays), valid: s => Number.isSafeInteger(s?.last) && !!s.tickets });
  const gh = github({ dir, now, request, apiBase: githubApiBase, beat: githubBeat || beat, state: () => storage().state(), transaction, change,
    checkVersion, verifyWindow, str, publicText: publicSignalText, privateText: text => secretIn(text, configuredToken()),
    defaults: ticketDefaults, person: personAssignee, rollup, terminal, jobs });
  // 历史运行可能已清理；刚交付的运行也可能还在等看板回执。
  function doneList(t) {
    return [...new Set([...t.runs.flatMap(r => r.doneChecks || []), ...jobs().filter(j => j.ticket === t.id).flatMap(runDone)])];
  }
  const tickets = () => storage().state().tickets;
  const active = () => db ? !!db.state().signals || db.state().last > 0 || Object.keys(db.state().members || {}).length > 0 : fs.existsSync(path.join(dir, 'events.jsonl'));
  function get(id) {
    const t = /^BD-[1-9]\d*$/.test(id) && tickets()[id];
    if (!t) fail('没有这张需求单', 404);
    return t;
  }
  // 旧单把下游写在上游的 blocks 里。首次编辑下游后，以显式列表（包括空列表）为准。
  function upstream(t) {
    return t.waitFor ?? Object.values(tickets()).filter(other => other.blocks?.includes(t.id)).map(other => other.id);
  }
  function dependencies(t) {
    const waitFor = upstream(t), missing = waitFor.filter(id => tickets()[id]?.status !== 'done');
    return { waitFor, missing, cancelled: missing.find(id => tickets()[id]?.status === 'cancelled') };
  }
  function dependencyView(t) {
    const { waitFor, missing } = dependencies(t);
    return { waitFor, dependencyText: waitFor.length ? (missing.length ? '等 ' + missing.join('、') : '上游齐了') : '' };
  }
  function fields(b, id) {
    const result = {};
    for (const [k, n] of Object.entries({ title: 200, description: 20000, acceptance: 20000, verify: 500 }))
      if (k in b) result[k] = str(b[k], n, k === 'title');
    if ('lock' in b) result.lock = lockPaths(b.lock);
    if ('cwd' in b) result.cwd = projectDir(str(b.cwd, 4096, true));
    if ('priority' in b) {
      if (!Number.isInteger(b.priority) || b.priority < 0 || b.priority > 3) fail('优先级须为 0–3');
      result.priority = b.priority;
    }
    if ('labels' in b) result.labels = list(b.labels);
    if ('parent' in b) result.parent = str(b.parent, 40);
    if ('blocks' in b) fail('blocks 只读，请在下游填写 waitFor');
    if (result.parent === id) fail('不能引用自己');
    if (result.parent) get(result.parent);
    if ('waitFor' in b) {
      if (!Array.isArray(b.waitFor) || b.waitFor.length > 10) fail('最多填写 10 个上游单号');
      result.waitFor = list(b.waitFor, 40);
      const visited = new Set(), path = [id];
      function check(ref) {
        const start = path.indexOf(ref);
        if (start >= 0) fail('依赖成环：' + [...path.slice(start), ref].join(' → '));
        if (visited.has(ref)) return;
        visited.add(ref);
        path.push(ref);
        for (const up of upstream(get(ref))) check(up);
        path.pop();
      }
      result.waitFor.forEach(check);
    }
    if ('mode' in b) {
      if (!['read', 'write'].includes(b.mode)) fail('运行模式无效');
      result.mode = b.mode;
    }
    if ('model' in b) {
      if (b.model !== '' && !label(b.model)) fail('模型名无效');
      result.model = b.model;
    }
    if ('level' in b) {
      if (b.level !== '' && !LEVELS.includes(b.level)) fail('档位无效');
      result.level = b.level;
    }
    return result;
  }
  const team = () => storage().state().members || {};
  const memberOf = name => typeof name === 'string' && Object.hasOwn(team(), name) ? team()[name] : null;
  function saveMember(append, b) {
    const name = str(b.name, 40, true).trim(), old = memberOf(name);
    if (b.action === 'create' && old) fail('队员名已存在', 409);
    if (b.action !== 'create' && !old) fail('没有这位队员', 404);
    if (!['create', 'update', 'disable', 'delete'].includes(b.action)) fail('未知队员操作');
    const used = Object.values(tickets()).some(t => !closed(t.status) && t.assignee.member === name);
    let member = null;
    if (b.action === 'delete') {
      if (used) fail('还有未关闭的需求单，请先改指派或停用队员', 409);
    } else {
      const m = { model: '', skills: [], concurrency: 1, enabled: true, ...old, ...b };
      if (!(m.node && m.node !== 'vps' && ['agy', 'claude'].includes(m.executor)) && !executors.includes(m.executor)) fail('未知执行者');
      if (used && old.executor !== m.executor) fail('请先改指派再改执行者', 409);
      if (m.model !== '' && !label(str(m.model, 100))) fail('模型名无效');
      const group = m.model.replace(/^vpsc\//, '');
      const enabled = b.action !== 'disable' && m.enabled;
      const checkModel = enabled || m.model !== old?.model || m.executor !== old?.executor;
      if (group.startsWith('group/') && checkModel && (!capsOf(m.executor).gateway || !routesFor(m.executor, m.node)?.has(group))) fail('网关路由组不可用');
      if (!Number.isInteger(m.concurrency) || m.concurrency < 1 || m.concurrency > 5) fail('并发须为 1–5');
      if (typeof m.enabled !== 'boolean') fail('启用值无效');
      if (m.skills?.length > 20) fail('技能最多 20 个');
      const node = str(m.node || '', 40), project = str(m.project || '', 40);
      if (node === 'vps') destination({ node });
      if (node && node !== 'vps') {
        if (enabled || node !== old?.node || project !== old?.project) {
          if (!nodeTarget) fail('node 未登记');
          nodeTarget(node, project, m.executor, '');
        }
      } else if (project) fail('请为项目选择远程节点');
      member = { ...(node && node !== 'vps' ? { node, project } : {}), name, executor: m.executor, model: m.model, skills: list(m.skills), concurrency: m.concurrency,
        enabled, updatedAt: now() };
    }
    append({ type: 'member', by: 'person', name, member });
    return { member };
  }
  function assign(a) {
    if (!['person', 'executor', 'master', 'none'].includes(a?.kind)) fail('指派类型无效');
    if (a.kind === 'executor' && !a.member && !executors.includes(a.who)) fail('未知执行者');
    if ('member' in a) {
      const m = memberOf(str(a.member, 40, true));
      if (a.kind !== 'executor' || !m?.enabled || m.executor !== a.who) fail('队员未启用或执行者不一致');
      return { kind: a.kind, who: a.who, member: m.name };
    }
    return { kind: a.kind, who: a.kind === 'none' ? '' : str(a.who, 80, true) };
  }
  function newWake(t, b, by) {
    const time = now();
    if (closed(t.status)) fail('需求单已关闭');
    const { kind, who = '', at = null, deadline = null, wake = 'assignee', note = '' } = b;
    if (typeof kind !== 'string' || !Object.hasOwn(wakeKinds, kind) || !['assignee', 'master', 'person'].includes(wake)) fail('唤醒规则无效');
    if (kind === 'reply' ? !['person', 'master', ...executors].includes(who) : who !== '') fail('等候的回复方无效');
    if (kind === 'ci' && !gh.validCI(b.repo, b.sha)) fail('等 CI 需要已开同步的仓库和 40 位提交号');
    if (kind === 'children' && !children(t.id).length) fail('没有子单');
    if (kind === 'at') {
      if ('deadline' in b || !Number.isSafeInteger(at) || at <= time || at > time + 30 * 86400e3) fail('时间必须在未来 30 天内');
    } else if ('at' in b || !Number.isSafeInteger(deadline) || deadline < time + 300000 || deadline > time + 7 * 86400e3)
      fail('deadline 必须在 5 分钟到 7 天内');
    if (waiting(t).length >= 5 || Object.values(tickets()).reduce((n, item) => n + waiting(item).length, 0) >= 200)
      fail('等待规则达到上限（每单 5 条，全局 200 条）');
    return { id: 'W-' + (t.version + 1), kind, who, ...(kind === 'ci' && { repo: b.repo, sha: b.sha.toLowerCase() }), at, deadline, wake, note: str(note, 500), by,
      status: 'waiting', firedAt: null, reason: '' };
  }
  function wakeEffects(t, changes, extra, signal) {
    const rules = waiting(t);
    if (!rules.length) return;
    const c = extra.comment, run = extra.run;
    const reply = c?.source === 'console' || c?.type === 'comment' && c.source === 'feishu' || c?.source === 'github' && c.trusted ? 'person' : c?.source === 'mcp' ? 'master' :
      c?.source === 'executor' ? c.executor : run && terminal.has(run.status) &&
        t.runs.find(r => r.id === run.id)?.status !== run.status ? run.executor : '';
    const next = { ...t, ...changes }, status = next.status, time = now();
    const comments = [], updates = [];
    for (const w of rules) {
      const satisfied = w.kind === 'reply' && w.who === reply && (c?.githubAt == null || c.githubAt >= w.createdAt) || w.kind === 'review' && t.status === 'review' && status !== 'review' ||
        w.kind === 'children' && signal === 'children' || w.kind === 'ci' && signal?.ci === w.id;
      const timed = signal === 'clock' && time >= due(w) || satisfied && time > due(w);
      if (!satisfied && !timed) {
        if (closed(status)) updates.push({ id: w.id, status: 'cancelled', reason: 'closed' });
        continue;
      }
      const reason = timed ? (w.kind === 'at' ? 'at' : 'timeout') : 'met';
      const late = timed && due(w) < started ? Math.floor((time - due(w)) / 60000) : null;
      const target = w.wake === 'assignee' ? next.assignee.kind : w.wake;
      const text = (signal?.ci === w.id && target === 'executor' ? githubPrefix : '') + '唤醒（' + wakeKinds[w.kind] + ' · ' + ({ met: '已满足', at: '到点', timeout: '超时：等的事没发生' })[reason] +
        '）' + (signal?.ci === w.id ? ' ' + signal.message : '') + (w.note ? '：' + w.note : '') + (late !== null ? '，晚了 ' + late + ' 分钟（服务停机）' : '');
      const trigger = target === 'executor' && !next.fused && !closed(status) ? 'after' : 'none';
      comments.push({ ...comment('system', text), source: 'wake', ...(signal?.ci === w.id && { taint: { why: '来自 GitHub CI' } }), wakeId: w.id, target, trigger,
        queued: trigger === 'after' && canQueue(next) });
      if (target === 'person') changes.personWake = text;
      updates.push({ id: w.id, status: 'fired', reason, firedAt: time });
    }
    if (updates.some(w => w.status === 'cancelled')) comments.push(comment('system', '需求单已关闭，唤醒规则取消'));
    if (updates.length) { extra.wakeUpdates = updates; extra.wakeComments = comments; }
  }
  function change(append, id, by, changes, extra = {}, signal) {
    const t = get(id);
    if (t.wakes?.length) wakeEffects(t, changes, extra, signal);
    // 所有进入 done 的路径都在同一笔记录里留下起草意图。模型在写队列外跑，重启时由 maintain 接手。
    const s = changes.signal || t.signal;
    const draft = changes.status === 'done' && t.status !== 'done' && replies.shouldDraft(s);
    if (draft) changes.signal = { ...s, drafting: t.version + 1, reply: null };
    // 钩子只读本次追加的记录，无需重新读整张单或调用服务。
    const entered = ['review', 'blocked'].includes(changes.status) && changes.status !== t.status;
    const e = append({ type: 'changed', id, by, changes, ...extra, ...(entered ? { attention: { title: t.title } } : {}) });
    if (draft) queueDraft(id, changes.signal.drafting);
    return e;
  }
  const comment = (type, text) => ({ type, text, mentions: [], note: false });
  const safeReason = e => secretIn(String(e || ''), configuredToken()) ? '详细错误含凭据，已隐藏' : summary(e);
  function safeOutput(value, hidden = '（含凭据，已隐藏）') {
    const raw = String(value || '');
    if (secretIn(raw, configuredToken())) return hidden;
    try { str(raw, Infinity); return raw; } catch { return hidden; }
  }
  function runResult(job) {
    const files = (job.files || []).flatMap(f => [f.from, f.path].filter(Boolean)).join('、');
    return [safeOutput(files).slice(0, 1200), safeOutput(job.answer).split('\n').slice(-20).join('\n').slice(-4000)]
      .filter(Boolean).join('\n');
  }
  function children(id) {
    return Object.values(tickets()).filter(t => t.parent === id).map(({ id, title, status }) => ({ id, title, status }));
  }
  function detail(id) {
    const t = get(id), run = currentRun(t), job = run && jobs().find(j => j.id === run.id);
    const syncing = gh.syncing(), githubRepo = gh.match(t.cwd, syncing);
    return { wakes: [], verify: '', lock: [], ...t, ...dependencyView(t), doneChecks: doneList(t), ...(githubRepo && { githubRepo }), ...(syncing.length && { ciRepos: syncing.map(r => r.repo) }), liveRun: run && !terminal.has(job?.status) ? run.id : null, children: children(id) };
  }
  // 只装饰窗口的详情副本。新信号还没选项目时按摘要跨仓库查，选好后使用派单时的目的地。
  function withSimilar(t, source) {
    t = withReply(t, source);
    if (!rootCause || source !== 'console' || !t?.signal) return t;
    const prev = t.runs.findLast(r => r.mention == null);
    let repo = '';
    if (t.cwd || t.assignee?.member) {
      try { repo = repoKey(jobFields(t)); } catch { /* 节点已移除时仍能查看上次运行 */ }
    }
    if (!repo) repo = repoKey(prev) || repoKey(t);
    const own = new Set(t.runs.map(r => r.id));
    return { ...t, similar: rootCause.similar({ repo, q: t.signal.summary, include: r => !own.has(r.job) }) };
  }
  function rollup(append, id, kids) {
    if (!id) return;
    const p = get(id);
    kids ??= children(id);
    if (closed(p.status) || !kids.length || !kids.every(k => closed(k.status))) return;
    const results = kids.map(k => k.id + ' ' + k.status).join('、');
    if (p.fused || results === p.childResults) {
      if (waiting(p).some(w => w.kind === 'children')) change(append, id, 'system', {}, {}, 'children');
      return;
    }
    change(append, id, 'system', { status: 'review', childResults: results },
      { comment: comment('system', '子单已全部结束：' + results) }, 'children');
  }
  // 轮次只看不同参与方的连续发言。24 小时窗口只记由 agent 引起的指派变化和运行。
  function activity(t, actor, event = '', spoke = true) {
    const at = now(), turns = [...(t.activity?.turns || [])];
    if (spoke && turns.at(-1) !== actor) turns.push(actor);
    const events = (t.activity?.events || []).filter(e => e.at > at - 86400e3);
    if (event) events.push({ at, actor, event });
    return { turns: turns.slice(-6), events };
  }
  function undoRunCount(t, event) {
    if (!t.activity?.events.some(e => e.event === event)) return {};
    return { activity: { ...t.activity, events: t.activity.events.filter(e => e.event !== event) } };
  }
  function personAssignee() {
    const p = defaultPerson();
    return { kind: 'person', who: (typeof p === 'string' ? p : p?.who) || '我' };
  }
  function checkFuse(append, t) {
    const a = t.activity;
    if (t.fused || !a) return t.fused;
    const reason = a.turns.length >= 6 ? 'agent 连续 3 轮来回无人插手' :
      a.events.length >= 20 ? '24 小时内 agent 引起运行和指派变化达 20 次' : '';
    if (!reason) return false;
    const recent = (a.turns.length >= 6 ? a.turns : a.events.slice(-6).map(e => e.actor)).join(' → ');
    const receipts = t.comments.flatMap((c, index) => c.queued || c.asks?.length ? [{ index, queued: false, asks: [] }] : []);
    change(append, t.id, 'system', { fused: true, cutoffAttempt: t.attempt, pending: false, status: 'blocked',
      assignee: personAssignee() },
      { receipts, comment: comment('system', '熔断：' + reason + '。最近参与者：' + recent) });
    return true;
  }
  function jobFields(t) {
    const member = memberOf(t.assignee.member);
    const model = t.model || (!t.level && member?.model) || '';
    return destination({ ...(member?.node ? { node: member.node, project: member.project } : {}), title: jobTitle(t), cwd: t.cwd, executor: t.assignee.who, mode: t.mode, model: model.startsWith('group/') && !t.model ? 'vpsc/' + model : model,
      ...(t.verify?.trim() && { verify: t.verify }), ...(t.lock?.length && { lock: t.lock }),
      level: t.level, batch: false, autoGen: 1, from: t.source === 'master' ? 'claude' : 'page' });
  }
  function liveCounts() {
    // create 已把 job 落盘，但派单回执可能尚未追加。重启时也必须占住这一席。
    const owners = tickets(), counts = new Map();
    const add = (name, status) => {
      if (name && !terminal.has(status)) counts.set(name, (counts.get(name) || 0) + 1);
    };
    const liveJobs = new Set();
    for (const j of jobs()) {
      liveJobs.add(j.id);
      add(owners[j.ticket]?.assignee.member, j.status);
    }
    for (const t of Object.values(owners)) if (t.assignee.member) {
      for (const r of t.runs) if (!liveJobs.has(r.id)) add(t.assignee.member, r.status);
    }
    return counts;
  }
  function memberQueue(t) {
    const name = t.assignee.member, m = memberOf(name);
    if (!m?.enabled) return '队员已停用';
    const live = liveCounts().get(name) || 0;
    if (live >= m.concurrency) return '排队：' + name + ' 并发已满（' + live + '/' + m.concurrency + '）';
    if (Object.values(tickets()).some(other => other.pending && other.assignee.member === name && queueOrder(other, t) < 0))
      return '排队：等待优先级更高或先入队的需求单';
    return '';
  }
  async function dispatchOrQueue(append, t, reason, fields, link) {
    if (!reason) return create(fields, link);
    await checkQueued(fields, link);
    if (reason !== t.lastChange) change(append, t.id, 'system', { queueReason: reason });
  }
  async function dispatch(append, t) {
    if (checkFuse(append, t)) return;
    let j = jobs().find(j => j.ticket === t.id && j.attempt === t.attempt && j.mention == null);
    if (!j && dependencies(t).missing.length) {
      change(append, t.id, 'system', { ...schedule(t, ''), pendingActor: '' });
      return;
    }
    const reason = !j && t.assignee.member && memberQueue(t);
    if (!j && !reason && t.pendingActor) {
      change(append, t.id, 'system', { pendingActor: '', activity: activity(t, t.pendingActor, '运行' + t.attempt, false) });
      t = get(t.id);
      if (checkFuse(append, t)) return;
    }
    const last = t.runs.findLast(r => r.mention == null && r.executor === t.assignee.who && r.attempt < t.attempt);
    const previous = last && jobs().find(j => j.id === last.id);
    const instruction = dispatchPrompt(t, last && { ...last,
      commentCount: last.commentCount ?? t.comments.filter(c => c.t < last.queuedAt).length,
      result: last.result ?? (previous && runResult(previous)) });
    if (!j) {
      try {
        const parent = last?.id, fields = jobFields(t);
        let carry = '';
        if (last && last.status !== 'applied' && last.node === fields.node && last.project === fields.project && (!last.cwd || last.cwd === t.cwd)) {
          if (last.files) carry = parent;
          else if ((last.mode === 'read' || last.status !== 'done') && last.carry &&
              t.runs.some(r => r.id === last.carry && r.status !== 'applied')) carry = last.carry;
        }
        j = await dispatchOrQueue(append, t, reason, { ...fields, prompt: instruction.text, parent, carry },
          { entry: 'schedule', ticket: t.id, boardTicket: t, comments: instruction.included, lastRun: last, attempt: t.attempt, boardText: t.labels.join(' '), previous, step: last ? 'rework' : undefined });
        if (reason) return;
      } catch (e) {
        await change(append, t.id, 'system', { pending: false, status: 'blocked', ...(e.boardReason && { dispatchNeed: e.boardReason, queueReason: '' }), ...undoRunCount(t, '运行' + t.attempt) },
          { receipts: e.boardReason ? [] : t.comments.flatMap((c, index) => c.queued ? [{ index, queued: false }] : []),
            comment: comment('system', e.boardReason || '开运行失败：' + (safeReason(e.message) || '请核对执行者配置')) });
        return;
      }
    }
    await change(append, t.id, 'system', { pending: false, ...(t.queueReason ? { queueReason: '' } : {}) }, {
      receipts: instruction.read.filter(i => !t.comments[i].readBy).map(index => ({ index, queued: false, readBy: j.id })),
      run: { ...runSummary(j), ...(t.assignee.member ? { member: t.assignee.member } : {}), status: ['awaiting-start','awaiting-impact'].includes(j.status) ? j.status : 'queued', endedAt: null, commentCount: t.comments.length, cwd: t.cwd, mode: t.mode, carry: j.carry || '' } });
  }
  async function mentions(append, t, index) {
    const c = t.comments[index];
    for (const who of c.asks || []) {
      t = get(t.id);
      if (checkFuse(append, t) || t.assignee.kind === 'master' || dependencies(t).missing.length) return;
      const mark = '@' + who + '/' + index;
      let j = jobs().find(j => j.ticket === t.id && j.mention === index && j.executor === who);
      const remaining = t.comments[index].asks.filter(name => name !== who);
      const reason = !j && t.assignee.member && memberQueue(t);
      if (!j) {
        if (!reason && c.by === 'agent' && t.comments[index].reserved !== who) {
          change(append, t.id, 'system', { activity: activity(t, '主控', mark, false) },
            { receipts: [{ index, reserved: who }] });
          if (checkFuse(append, get(t.id))) return;
        }
        try {
          // 只读提问：带上最近一次待审的补丁，让被 @ 的执行者看得到「这个改法」；说明写清只答评论，不去做需求单本身
          const pending = t.runs.findLast(r => r.mention == null && r.files > 0 && r.status === 'awaiting');
          const prompt = ['只读提问：只回答最后这条评论，不要改文件，也不要试着完成需求单本身。' +
            (pending ? '工作区里已经带上这张单最近一次待审的改动（运行 ' + pending.id + '），可以直接看 git diff。' : ''),
          '需求单：' + promptTitle(t), t.description, '评论：' + c.text].filter(Boolean).join('\n\n');
          j = await dispatchOrQueue(append, t, reason, { ...jobFields(t), executor: who, prompt, carry: pending?.id || '',
            mode: 'read', model: '', level: '' }, { ticket: t.id, boardTicket: t, comments: [c], lastRun: pending, mention: index, boardText: t.labels.join(' ') });
          if (reason) return;
        } catch (e) {
          change(append, t.id, 'system', { ...undoRunCount(get(t.id), mark), ...(e.boardReason && { dispatchNeed: e.boardReason, status: 'blocked' }) }, { comment: comment('system', e.boardReason || '@' + who + ' 开运行失败：' + safeReason(e.message)),
            receipts: [{ index, reserved: null, asks: remaining }] });
          continue;
        }
      }
      change(append, t.id, 'system', {}, { run: { ...runSummary(j), ...(t.assignee.member ? { member: t.assignee.member } : {}), status: ['awaiting-start','awaiting-impact'].includes(j.status) ? j.status : 'queued' },
        receipts: [{ index, reserved: null, asks: remaining, readBy: t.comments[index].readBy || j.id }] });
    }
  }
  function parseComment(b, t, source) {
    const text = str(b.text, 20000, true), note = text.startsWith('/note');
    const trigger = note ? 'none' : b.trigger ?? 'after';
    if (!['after', 'join', 'restart', 'none'].includes(trigger)) fail('评论触发方式无效');
    const explicit = list(b.mentions ?? []);
    const names = [...new Set([...text.matchAll(/(?<![\w@])@([a-zA-Z][\w-]*|[\p{L}\p{N}_-]+)/gu)].map(m => m[1].toLowerCase())
      .concat(explicit.filter(n => n.startsWith('@') || executors.includes(n)).map(n => n.replace(/^@/, '').toLowerCase())))];
    const asked = names.filter(n => executors.includes(n));
    if (trigger !== 'none' && asked.length > 2) fail('一条评论最多 @ 两个执行者');
    const enabled = ['console', 'mcp'].includes(source) && trigger !== 'none' && !t.fused && t.assignee.kind !== 'master';
    return { type: 'comment', text, note, trigger, source, mentions: list([...explicit, ...names]),
      ...(enabled && asked.length ? { asks: asked } : {}),
      queued: enabled && !asked.length && canQueue(t) };
  }
  function waitingActor(waiting) {
    if (waiting.some(c => c.source === 'wake')) return '唤醒';
    return waiting.length && waiting.every(c => c.by === 'agent') ? '主控' : '';
  }
  function schedule(t, actor) {
    const { missing } = dependencies(t);
    if (missing.length) return { status: 'todo', pending: false, queueReason: '等 ' + missing.join('、') + ' 做完' };
    const next = { status: 'doing', attempt: t.attempt + 1, pending: true };
    // 队员可能等过 24 小时；拿到并发名额才预记这次运行。
    if (t.assignee.member) next.pendingActor = actor;
    else if (actor) next.activity = activity(t, actor, '运行' + next.attempt, false);
    return next;
  }
  async function receive(append, t, index) {
    const c = t.comments[index];
    if (!c.queued || t.dispatchNeed || checkFuse(append, t) || t.assignee.kind !== 'executor' || closed(t.status)) return;
    const run = currentRun(t);
    if (!run) {
      if (!t.pending) {
        const next = schedule(t, waitingActor(t.comments.filter(c => c.queued)));
        if (next.pending || next.queueReason !== t.queueReason) change(append, t.id, 'system', next);
      }
      if (get(t.id).pending) return dispatch(append, get(t.id));
      return;
    }
    const job = jobs().find(j => j.id === run.id);
    if (job && terminal.has(job.status)) {
      if (!job.startedAt || job.endedAt || job.status !== 'cancelled') await finish(append, job);
      return;
    }
    if (c.trigger === 'join') {
      const cleanJoin = !job?.node || job.node === 'vps' || job.taint ||
        !require('./node-proto.js').externalText({ from: 'page' }, { ticket: t, comments: [promptComment(c)] });
      const joined = cleanJoin && job && await continueRun(job, c.text, index);
      change(append, t.id, 'system', {}, joined ? { receipts: [{ index, queued: false, readBy: job.id }] } :
        { receipts: [{ index, trigger: 'after' }], comment: comment('system', '执行者不支持中途加入，已改为结束后处理') });
    }
    if (c.trigger === 'restart' && job) {
      // 取消已排队任务时不得在持有看板写队列期间递归等待 onRun。
      let stopped;
      try { stopped = await cancelRun(job); }
      catch (e) {
        if (!terminal.has(job.status) && !/已经结束/.test(e.message)) throw e;
        stopped = false;
      }
      if (stopped === false) change(append, t.id, 'system', {}, { receipts: [{ index, trigger: 'after' }] });
      if (terminal.has(job.status) && (!job.startedAt || job.endedAt || job.status !== 'cancelled')) await finish(append, job);
    }
  }
  async function write(append, route, b, source) {
    const phone = source === 'feishu';
    const by = source === 'console' || phone ? 'person' : 'agent';
    if (!b || typeof b !== 'object' || Array.isArray(b)) fail('需要请求对象');
    if (route === '/board/signals') return configureSignal(append, b);
    if (route === '/board/members') return saveMember(append, b);
    if (route === '/board/tickets') {
      checkVersion(b.ifVersion, 0);
      if ('status' in b && b.status !== 'triage') fail('建单从 triage 开始');
      const id = 'BD-' + (storage().state().last + 1);
      const f = fields({ ...ticketDefaults, ...b }, id);
      const reservedSources = ['page', 'master', 'feishu', 'auto', 'signal'];
      let sourceName;
      if (source === 'client') sourceName = 'auto';
      else if (source === 'mcp') {
        sourceName = 'master';
        if (typeof b.source === 'string' && b.source.trim() && !reservedSources.includes(b.source.trim())) {
          const tag = 'source:' + str(b.source.trim(), 40, true);
          if (!f.labels.includes(tag) && f.labels.length < 100) f.labels = [...f.labels, tag];
        }
      } else {
        sourceName = b.source ?? (by === 'person' ? 'page' : 'auto');
        if (!['page', 'master', 'feishu', 'auto'].includes(sourceName)) fail('来源无效');
      }
      const assignee = assign(b.assignee ?? { kind: 'none' });
      await append({ type: 'created', id, by, fields: { ...f, status: 'triage', assignee, source: sourceName,
        ...(by === 'agent' && assignee.kind !== 'none' ? { activity: activity({}, source === 'mcp' ? '主控' : '执行者', '指派') } : {}) } });
      return id;
    }
    const settingWake = b.action === 'wait' || b.action === 'unwait';
    if (settingWake && !['mcp', 'console'].includes(source)) fail('只有窗口和主控能设置唤醒', 403);
    let t = get(b.id);
    // 回复指向整张单，按写队列里的当前状态追加；卡片按钮必须核对发卡时看到的版本。
    const needsVersion = !(phone && b.action === 'comment' && b.ifVersion === undefined);
    if (needsVersion) checkVersion(b.ifVersion, t.version);
    if (t.pending && (!t.assignee.member || jobs().some(j => j.ticket === t.id && j.attempt === t.attempt && j.mention == null))) {
      await dispatch(append, t);
      t = get(b.id);
      if (needsVersion) checkVersion(b.ifVersion, t.version);
    }
    if (phone && b.action === 'move' && (t.fused || t.status !== 'triage' || b.status !== 'todo')) desktop();
    if (phone && b.action === 'assign') {
      if (closed(t.status) || t.fused) desktop();
      if (b.assignee?.kind === 'person') {
        if (t.assignee.kind === 'person') desktop();
      } else if (b.assignee?.kind !== 'executor' ||
          !(await phoneCandidates(t)).some(m => m.name === b.assignee.member && m.executor === b.assignee.who)) desktop();
    }
    if (settingWake) {
      if (b.action === 'wait') {
        const w = newWake(t, b, by);
        change(append, t.id, by, source === 'mcp' && !t.fused ? { activity: activity(t, '主控') } : {}, { newWake: w });
        if (w.kind === 'children') rollup(append, t.id);
        checkFuse(append, get(t.id));
      } else {
        if (!waiting(t).some(w => w.id === b.wakeId)) fail('没有这条等待中的规则');
        change(append, t.id, by, {}, { wakeUpdates: [{ id: b.wakeId, status: 'cancelled', reason: 'manual' }] });
      }
      return t.id;
    }
    let changes = {}, c, author = by;
    if (b.action === 'update') {
      if ('status' in b || 'assignee' in b) fail('请使用 move 或 assign');
      changes = fields(b, t.id);
      if (source === 'client' && ['title', 'description', 'acceptance', 'verify', 'lock', 'labels'].some(k => k in changes)) changes.source = 'auto';
      if (!Object.keys(changes).length) fail('没有可更新的字段');
    } else if (b.action === 'comment') {
      if (phone) {
        if (closed(t.status)) fail(t.id + ' 已结束，请到电脑查看');
        if (typeof b.text === 'string' && Array.from(b.text).length > 2000) fail('评论最多 2000 字');
        const text = str(b.text, Infinity, true);
        if (secretIn(text, configuredToken())) fail('请移除正文中的凭据');
        c = { ...comment('comment', text), trigger: 'none', queued: false };
      } else c = parseComment(b, t, source);
    } else if (b.action === 'assign') {
      if (['done', 'cancelled'].includes(t.status)) fail('需求单已结束');
      changes.assignee = phone && b.assignee.kind === 'person' ? personAssignee() : assign(b.assignee);
    } else if (b.action === 'move' || b.action === 'cancel') {
      const status = b.action === 'cancel' ? 'cancelled' : b.status;
      if (status === 'doing') {
        const { missing } = dependencies(t);
        if (missing.length) fail('等 ' + missing.join('、') + ' 做完');
      }
      if (status === 'done') {
        if (source === 'mcp' || !verifyWindow) fail('只有窗口能确认完成', 403);
        try { verifyWindow(b); } catch { fail('完成需求单需要有效的窗口签名', 403); }
        const expected = doneList(t), got = b.doneChecks ?? [];
        const missing = expected.filter(item => !Array.isArray(got) || !got.includes(item));
        if (missing.length) fail('还有确认项没勾：' + missing.join('、'), 403);
        if (!Array.isArray(got) || got.length !== expected.length || got.some(item => !expected.includes(item))) fail('完成确认清单不符', 403);
        author = 'person';
      }
      if (!(t.fused && by === 'person' && t.status === 'blocked' && status === 'doing')) transition(t.status, status);
      if (t.fused && by === 'person' && ['todo', 'doing'].includes(status)) changes.fused = false;
      changes.status = status;
      c = comment('status', t.status + ' → ' + status + (status === 'done' && doneList(t).length ? '\n完成前确认：' + doneList(t).map(item => item + ' ✓').join('、') : ''));
    } else fail('未知操作');
    const agent = source === 'mcp' ? '主控' : '执行者';
    if (t.fused && by !== 'person' && ['assign', 'move', 'cancel'].includes(b.action)) fail('需求单已熔断，请人处理');
    const human = author === 'person' && ['move', 'assign', 'comment', 'cancel'].includes(b.action);
    if (human && t.githubNeed && (closed(changes.status) || t.issue?.state !== 'closed')) changes.githubNeed = '';
    if (human && t.personWake) changes.personWake = '';
    if (human && t.activity) changes.activity = null;
    const assigned = changes.assignee && (changes.assignee.kind !== t.assignee.kind || changes.assignee.who !== t.assignee.who || changes.assignee.member !== t.assignee.member);
    if (!human && !t.fused && (assigned || b.action === 'comment')) changes.activity = activity(t, agent, assigned ? '指派' : '');
    const next = { ...t, ...changes };
    if (t.dispatchNeed && (assigned || changes.status)) changes.dispatchNeed = '';
    if (['assign', 'move'].includes(b.action) && (next.status === 'todo' || assigned && t.dispatchNeed && next.status === 'blocked') && next.assignee.kind === 'executor' && !next.fused) {
      if (next.signal && !next.cwd) fail('请先编辑信号单，选择运行目录');
      Object.assign(changes, schedule(next, human ? '' : agent));
      c = comment('status', changes.queueReason || (t.status === 'todo' ? 'todo' : t.status + ' → todo') + ' → doing，指派给 ' + next.assignee.who);
    }
    const release = closed(changes.status) || (assigned && next.assignee.kind !== 'executor');
    if (t.pending && (release || b.action === 'move' && !changes.pending)) Object.assign(changes, { pending: false, pendingActor: '', queueReason: '' });
    const receipts = release ? t.comments.flatMap((v, index) =>
      v.queued || v.asks?.length ? [{ index, queued: false, asks: [] }] : []) : undefined;
    if (phone && b.action === 'assign') c ??= comment('status', '指派给 ' + (changes.assignee.member || changes.assignee.who));
    if (phone) c.source = source;
    await change(append, t.id, author, changes, { comment: c, receipts, ...(phone && { source }) });
    const updated = get(t.id);
    if (!checkFuse(append, updated)) {
      if (updated.pending && (changes.pending || assigned)) await dispatch(append, updated);
      if (c?.asks?.length) await mentions(append, updated, t.comments.length);
      if (c?.queued) await receive(append, updated, t.comments.length);
    }
    if (closed(changes.status) || 'parent' in changes) {
      rollup(append, t.parent);
      if (changes.parent !== t.parent) rollup(append, changes.parent);
    }
    return t.id;
  }
  async function finish(append, j) {
    let t = get(j.ticket);
    if (t.pending && t.attempt === j.attempt && !t.runs.some(r => r.id === j.id)) {
      await dispatch(append, t);
      t = get(j.ticket);
    }
    const run = runSummary(j);
    const old = t.runs.find(r => r.id === j.id);
    // 风险标记是展示字段。升级时重放第一批运行不能凭空多出进展评论或版本。
    const { hasRisk, verifyOk, add, del, member, impactReady, queuedAt, commentCount, result, cwd, mode, carry, ...oldSummary } = old || {};
    // 新增的清单字段可能在旧回执之后追加，比较记录时字段排列顺序没有意义。
    const keys = [...new Set([...Object.keys(oldSummary), ...Object.keys(run)])].sort();
    if (JSON.stringify(oldSummary, keys) === JSON.stringify(run, keys)) return;
    run.hasRisk = ['applied', 'awaiting', 'conflict'].includes(j.status) && Array.isArray(j.files)
      ? Boolean(risk(j).length) : Boolean(j.risk?.length);
    Object.assign(run, runChecks(j));
    run.result = runResult(j);
    const githubResult = {};
    if ((t.issue || t.githubOpening) && j.status === 'applied' && /^[a-f0-9]{7,40}$/i.test(j.commit || ''))
      githubResult.githubCommit = j.commit.slice(0, 7);
    if (j.mention != null) {
      const changes = !t.fused && !closed(t.status) && old?.status !== j.status ? { activity: activity(t, j.executor) } : {};
      const asked = t.comments[j.mention];
      const receipts = asked?.asks?.includes(j.executor) ? [{ index: j.mention, readBy: asked.readBy || j.id,
        reserved: null, asks: asked.asks.filter(name => name !== j.executor) }] : undefined;
      const reply = safeOutput(j.answer).slice(0, 20000) || ('只读运行 ' + j.id + '：' + j.status);
      change(append, t.id, 'agent', changes, { ...githubResult, run, receipts, ...(old?.status === j.status ? {} :
        { comment: { ...comment('comment', reply), executor: j.executor, source: 'executor', taint: j.taint || false } }) });
      checkFuse(append, get(t.id));
      return;
    }
    let changes = t.pending && t.attempt === j.attempt ? { pending: false } : {}, reason = '';
    const latest = !t.fused && j.attempt > (t.cutoffAttempt || 0) && t.attempt === j.attempt && !['cancelled', 'done'].includes(t.status);
    if (latest && old?.status !== run.status) {
      if (!['cancelled', 'rejected'].includes(j.status) && !terminal.has(old?.status)) changes.activity = activity(t, j.executor);
      let status = 'review';
      if (j.status === 'applied' && !j.boardManual && !risk(j).length && !run.doneChecks?.length && !doneList(t).length) status = 'done';
      if (['cancelled', 'rejected'].includes(j.status)) status = 'todo'; // 拒绝 = 打回
      if (j.status === 'failed') {
        const kind = j.budgetStop ? 'budget' : j.triage || classify(j.error, { executor: j.executor, free: isFree(j.executor, j.model), distinguishConfig: true });
        reason = reasons[kind] || ('能力或配置问题：' + (safeReason(j.error) || '执行未成功'));
        status = 'blocked';
        if (kind === 'infra' && t.retries < 2 && t.assignee.kind === 'executor') {
          changes = { ...schedule({ ...t, ...changes }, j.executor), retries: t.retries + 1 };
          reason += '，自动重试 ' + changes.retries + '/2';
        }
      }
      changes.status ??= status;
    }
    const text = [j.id + ' ' + run.status, run.files + ' 个文件', '花费 ' + (run.amount ?? '未知'), reason].filter(Boolean).join('，');
    // 已接受但执行者中断前还没取走的插话退回队列。终态回执与下一次派单意图同笔落盘。
    const inbox = new Set((j.joinInbox || []).map(c => c.index)), receipts = [];
    for (const index of j.boardJoins || []) {
      const c = t.comments[index];
      if (latest && inbox.has(index) && c?.readBy === j.id)
        receipts.push({ index, readBy: null, queued: true, trigger: 'after' });
      else if (!inbox.has(index) && c?.queued && c.trigger === 'join')
        receipts.push({ index, readBy: j.id, queued: false });
    }
    if (latest && !changes.pending && t.assignee.kind === 'executor') {
      const pending = new Map(receipts.map(r => [r.index, r.queued]));
      const waiting = t.comments.filter((c, i) => pending.get(i) ?? c.queued);
      if (waiting.length) Object.assign(changes, schedule({ ...t, ...changes }, waitingActor(waiting)));
    }
    if (j.status === 'applied' && (t.issue || t.githubOpening) && old?.status !== 'applied') {
      changes.lastMergeRun = j.id;
      changes.lastMerge = githubResult.githubCommit || '';
    }
    // 信号成的单修好合进了代码：修复验证（第 4b 批）从这里起步，先记 fixed，事务外异步报给回环云端；
    // 报不上的留着 fixed，下次拉清单成功后重报（reportFixed）。顺带领「第一次闭环」奖励（云端判）
    if (j.status === 'applied' && old?.status !== 'applied' && t.signal) changes.lastMergeRun = j.id;
    if (j.status === 'applied' && old?.status !== 'applied' && t.signal?.feed && t.signal.ids?.length) {
      // 看板补写和云端重报都可能晚于合入。记下这一轮对应的合入单，不能按派单顺序猜。
      const fixAt = Number.isSafeInteger(j.appliedAt) && j.appliedAt >= 0 ? j.appliedAt : now();
      changes.signal = { ...t.signal, watch: { state: 'fixed', round: (t.signal.watch?.round || 0) + 1, fixAt } };
      const id = t.id;
      setImmediate(() => { reportFixed(id).catch(() => {}); });
    }
    if (j.status === 'failed' && (t.issue || t.githubOpening)) githubResult.githubReason = safeReason(reason || j.error);
    await change(append, t.id, 'system', changes, { ...githubResult, run, receipts, comment: comment('progress', text) });
    if (j.status === 'applied' && old?.status !== 'applied' && t.signal)
      rootCause?.signal(j, t.signal, changes.signal?.watch?.fixAt ?? j.appliedAt ?? now());
    const updated = get(t.id);
    if (checkFuse(append, updated)) return;
    if (updated.pending) await dispatch(append, updated);
    if (closed(get(t.id).status)) rollup(append, t.parent);
  }
  function currentFeed(address = signalFeed()) {
    if (!address) return '';
    // 只有账号模块提供的空间编号有明确含义。手配地址里的同名参数不能证明租户相同。
    const scoped = signalToken() && /[?&]space=[\w-]+(?:&|$)/.test(address);
    const token = scoped ? '' : readToken();
    return feedKey(token ? address + '\0' + token : address);
  }
  const signalState = (feed = currentFeed()) => feedState(storage().state().signals, feed);
  // 每条信号、每次查评论都要比对令牌；Windows 上安全读取要起 PowerShell（秒级），
  // 文件没变（卷号、文件号、大小、修改和状态变更时间都相同）就用上次的结果，改权限也会换 ctime 而重读。
  let tokenCache = null;
  // signalToken：登录了回环云端时由云端账号给设备令牌（第 4a 批 ④）；没给就读令牌文件
  function readToken() {
    const given = signalToken();
    if (given) return /\s/.test(given) ? '' : given;
    const file = path.join(path.dirname(dir), 'signal-feed.token');
    try {
      const st = fs.lstatSync(file, { bigint: true });
      const stamp = [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(':');
      if (tokenCache?.stamp === stamp) return tokenCache.token;
      const raw = platform.privateRead(file, 0o600).trim();
      const token = /\s/.test(raw) ? '' : raw;
      tokenCache = { stamp, token };
      return token;
    } catch { tokenCache = null; return ''; }
  }
  const configuredToken = () => signalFeed() ? readToken() : '';
  function secretIn(value, token) {
    return containsSecret(value) || gh.hasToken(value) || Boolean(token && (value.includes(token) || value.includes(JSON.stringify(token).slice(1, -1))));
  }
  function publicSignalText(text) {
    try { signalText(text); return !secretIn(text, configuredToken()); } catch { return false; }
  }
  function signalReport() {
    const signals = signalState(), day = ymd(now());
    const sources = [...new Set([...signalSources, ...Object.keys(signals.sources || {})])];
    return { configured: Boolean(configuredToken()), cursor: signals.cursor || '', lastAt: null,
      lastResult: '', lastError: '', ...signals.pull, sources: Object.fromEntries(sources.map(s => [s, signalStats(signals, s, day)])) };
  }
  function configureSignal(append, b) {
    if (!verifyWindow) fail('修改信号配置需要窗口签名', 403);
    try { verifyWindow({ ...b, action: 'signals', id: b.source }); } catch { fail('修改信号配置需要有效的窗口签名', 403); }
    signalText(b.source);
    const settings = {};
    if (!sourcePattern.test(b.source)) fail('信号来源无效');
    if ('enabled' in b) {
      if (typeof b.enabled !== 'boolean') fail('启用值无效');
      settings.enabled = b.enabled;
    }
    if ('dailyCap' in b) {
      if (!Number.isSafeInteger(b.dailyCap) || b.dailyCap < 0) fail('每日上限须为非负整数');
      settings.dailyCap = b.dailyCap;
    }
    if (!Object.keys(settings).length) fail('缺少信号配置');
    append({ type: 'signal-setting', by: 'person', setting: { source: b.source, day: ymd(now()), settings, feed: currentFeed() } });
    return signalReport();
  }
  const descriptionOf = (x, reopenOf) => [
    reopenOf && '曾在 ' + reopenOf + ' 处理过，又出现了', x.summary,
    ['指标 | 数值', '--- | ---', ...Object.entries(x.metrics).map(([k, v]) => k + ' | ' + v)].join('\n'),
    Array.isArray(x.refs) && ['去哪儿看详情', ...x.refs.map(r => r.label + '：' + r.how)].join('\n'),
  ].filter(Boolean).join('\n\n');
  const replyFields = (x, fromFeed) => ({
    refs: Array.isArray(x.refs) && !x.refs.length ? 0 : x.refs, people: x.people || null,
    replied: x.replied || 0, replyHook: !!fromFeed && x.replyHook === true,
  });
  function acceptSignal(append, x, token, batch) {
    try {
      validateSignal(x);
      required(!secretIn(JSON.stringify(x), token));
    } catch {
      if (batch) batch.invalid++;
      else signalBeat(false, '信号格式、凭据或隐私检查未通过，已丢弃');
      return 'invalid';
    }
    // 本机巡检沿用当前配置和日限额，但不得与外部单据合并或向云端上报。
    const feed = batch?.feed || currentFeed(), ticketFeed = batch ? feed : '';
    const state = signalState(feed), key = receiptKey(x, !batch && feed), day = ymd(now()), source = x.source;
    if (hasSeen(state, key)) return 'duplicate';
    const stats = signalStats(state, source, day), received = { source, key, day, feed };
    const globalDaily = state.daily?.day === day ? state.daily : { day, created: 0, capped: 0 };
    const old = Object.values(tickets()).findLast(t => t.signal?.feed === ticketFeed && t.signal.source === source && t.signal.fingerprint === x.fingerprint);
    // 修好了、在等发版或盯守中的单关着也合进原单：没升级的老版本还会报，算不算没修好由云端判（verify 项）
    const fresh = !old || closed(old.status) && !watchOpen(old.signal.watch);
    const urgent = x.severity === 'urgent';
    const globalHit = fresh && globalDaily.created >= signalGlobalDailyCap;
    if (!stats.enabled || globalHit || fresh && stats.created >= stats.dailyCap + (urgent ? urgentExtra : 0)) {
      const outcome = !stats.enabled ? 'disabled' : 'cap';
      if (outcome === 'cap' && urgent && !globalHit) received.urgent = true;
      if (globalHit) { received.globalCap = true; received.globalLimit = signalGlobalDailyCap; }
      append({ type: 'signal-skip', by: 'system', received: { ...received, outcome } });
      if (outcome === 'cap') {
        if (globalHit) {
          const curDaily = signalState(feed).daily || {};
          const note = `信号今天全局已到上限 ${signalGlobalDailyCap} 张，其余 ${curDaily.capped || 1} 条已跳过`;
          const first = !globalDaily.capped;
          if (batch && (first || batch.caps.has('__global__'))) batch.caps.set('__global__', note);
          else if (first) signalBeat(false, note);
        } else {
          const note = capMessage(source, signalState(feed).sources[source]);
          const first = !stats.capped || urgent && stats.urgentLimit === undefined;
          if (batch && (first || batch.caps.has(source))) batch.caps.set(source, note);
          else if (first) signalBeat(false, note);
        }
      }
      return outcome;
    }
    const { kind, fingerprint, severity, metrics, summary, retainDays = 365 } = x;
    const mail = !batch && source === 'mail' && kind === 'mail';
    const tags = [];
    if (x.needsRaw) tags.push('需要原始文件');
    if (x.audience === 'person') tags.push('对外沟通');
    if (fresh) {
      const labels = [...new Set(['信号', 'signal:' + source, ...x.labels, ...tags])];
      const assignee = tags.length ? personAssignee() : { kind: 'none', who: '' };
      const id = 'BD-' + (storage().state().last + 1);
      append({ type: 'created', by: 'system', id, received: { ...received, outcome: 'created' }, fields: {
        ...ticketDefaults, title: x.title, description: mail ? '' : descriptionOf(x, old?.id), labels, status: 'triage', source: 'signal', assignee,
        ...(old ? { reopenOf: old.id } : {}), signal: { feed: ticketFeed, source, kind, audience: x.audience, fingerprint, severity, count: x.repeat || 1, firstAt: x.at,
          lastAt: x.at, ids: [x.id], title: x.title, summary, metrics, ...replyFields(x, batch), retainDays } } });
      return 'created';
    }
    const prev = old.signal, count = prev.count + (x.repeat || 1);
    const latest = x.at >= prev.lastAt;
    const signal = { ...prev, ...(x.audience === 'person' && { audience: 'person' }), count, ids: [...prev.ids.slice(-19), x.id], firstAt: Math.min(prev.firstAt, x.at),
      lastAt: Math.max(prev.lastAt, x.at), severity: levels[Math.max(levels.indexOf(prev.severity), levels.indexOf(severity))],
      ...(latest ? { title: x.title, metrics, summary, ...replyFields(x, batch) } : {}) };
    const changes = { signal };
    // 重复事件首次提出人工处理要求时转交给人。后续同样的信号保留人的分拣结果。
    if (tags.some(tag => !old.labels.includes(tag))) {
      changes.labels = [...new Set([...old.labels, ...tags])];
      changes.assignee = personAssignee();
      if (old.pending) Object.assign(changes, { pending: false, pendingActor: '', queueReason: '' });
    }
    if (latest && !mail && old.description === descriptionOf(prev, old.reopenOf)) changes.description = descriptionOf(x, old.reopenOf);
    const index = old.comments.findLastIndex(c => c.source === 'signal');
    const text = '再次出现（第 ' + count + ' 次）';
    const last = old.comments[index];
    const merge = last && now() - last.t < 3600e3 && Math.abs(x.at - last.occurredAt) < 3600e3;
    const extra = merge ? { receipts: [{ index, text }] } :
      { comment: { ...comment('system', text), source: 'signal', occurredAt: x.at } };
    if (changes.assignee) {
      const release = old.comments.flatMap((c, index) => c.queued || c.asks?.length ? [{ index, queued: false, asks: [] }] : []);
      if (release.length) extra.receipts = [...(extra.receipts || []), ...release];
    }
    change(append, old.id, 'system', changes, { ...extra, received: { ...received, outcome: 'repeat' } });
    return 'repeat';
  }
  const signal = x => transaction(append => ({ outcome: acceptSignal(append, x, configuredToken()) }));

  // ---- 回复闭环。起草和投递都不占用看板写队列。起草按关单版本隔离，发送只认这次签过的单和清单。
  const drafting = new Set(), sending = new Set();
  function queueDraft(id, version) {
    const key = id + ':' + version;
    if (stopped || drafting.has(key)) return;
    drafting.add(key);
    setImmediate(async () => {
      const current = () => !stopped && tickets()[id]?.status === 'done' && tickets()[id].signal?.drafting === version;
      try {
        if (!current()) return;
        const t = get(id);
        const job = jobs().find(j => j.ticket === id && j.id === t.lastMergeRun && j.status === 'applied');
        const reply = await replies.draftReply(t, job, { generateTextDetailed, publicSignalText, redactForText });
        if (!current()) return;
        await transaction(append => {
          if (!current()) return;
          const { drafting: was, followup, ...s } = get(id).signal;
          change(append, id, 'system', { signal: { ...s, reply } });
        });
      } catch { if (!stopped) signalBeat(false, '回复草稿保存失败，稍后重试'); }
      finally { drafting.delete(key); }
    });
  }
  const problem = s => replies.problemId(s.ids?.at(-1));
  function replySender(s) {
    if (!s.feed || s.feed !== currentFeed() || !configuredToken()) return null;
    return signalToken() && onSignalReply ? onSignalReply : replies.manualSender(signalFeed(), configuredToken(), signalFetch, signalTimeout);
  }
  function sendable(t) {
    const s = t?.signal, r = s?.reply;
    return t?.status === 'done' && s?.replyHook && r?.draft && !r.dismissed && !r.pending &&
      !(r.mode === 'followup' && r.delivered) && replies.targets(s) > 0 && !sending.has(t.id);
  }
  function withReply(t, source) {
    if (!t?.signal) return t;
    const canReply = !!(source === 'console' && sendable(t) && replySender(t.signal));
    // replyVerified：没经过 gone 验证就关的单，界面在「发送」旁注明「还没验证修好」
    return { ...t, signal: { ...t.signal, canReply, replyCount: canReply ? replies.targets(t.signal) : 0, replyVerified: t.signal.watch?.state === 'gone' } };
  }
  function mergeReply(s, result, n) {
    const next = { ...s, replied: n };
    // 首次回复晚于 still 判定才送达：同样算「已回复过又复发」。followup 本身送达不再置位
    if (n && s.watch?.state === 'still' && result.mode !== 'followup') next.followup = true;
    if (result.sentAt != null && (s.lastReplyAt == null || result.sentAt >= s.lastReplyAt)) {
      if (s.reply?.mode === result.mode && (s.reply.sentAt === result.sentAt || s.lastReplyAt !== result.sentAt))
        next.reply = { ...s.reply, ...result };
      next.lastReplyAt = result.sentAt;
    }
    return next;
  }
  async function signalReply(b, source) {
    if (source !== 'console' || !verifyWindow) desktop();
    const start = await transaction(append => {
      const t = get(b.id), s = t.signal;
      checkVersion(b.ifVersion, t.version);
      try { verifyWindow(b); } catch { fail('回复需要有效的窗口签名', 403); }
      if (!s?.replyHook || !replies.targets(s)) fail('没有可投递的回复，请复制草稿', 409);
      if (!sendable(t)) fail('当前不能发送，请刷新后核对回复状态', 409);
      const send = replySender(s);
      if (!send) fail('请先切回这张单原来的云端空间', 409);
      if (b.action === 'signal-no-reply') {
        change(append, t.id, 'person', { signal: { ...s, reply: { ...s.reply, dismissed: true } } });
        return null;
      }
      const mode = s.reply.mode, text = b.text === undefined ? s.reply.draft : b.text;
      if (b.mode !== undefined && b.mode !== mode) fail('回复方式已变更，请刷新', 409);
      if (typeof text !== 'string' || !text.trim() || [...text.trim()].length > 500 || !publicSignalText(text))
        fail('请核对回复正文，不能含隐私或凭据，最多 500 字');
      sending.add(t.id);
      return { send, s, token: configuredToken(), body: { problem: problem(s), mode, text } };
    });
    if (!start) return withSimilar(detail(b.id), source);
    try {
      const current = () => start.s.feed === currentFeed() && start.token === configuredToken() && problem(get(b.id).signal) === start.body.problem;
      if (!current()) fail('信号清单已切换，请重新核对', 409);
      let raw;
      try { raw = await start.send(start.body); }
      catch (e) {
        const message = e.status && publicSignalText(e.message) ? e.message.slice(0, 200) : '连接回环云端失败，请刷新后核对投递结果';
        fail(message, e.status || 502);
      }
      const result = replies.resultOf(raw, publicSignalText);
      if (!result || result.mode !== start.body.mode || !Number.isSafeInteger(raw.replied) || raw.replied < 0 || raw.replied > 500)
        fail('云端返回的回复状态不对', 502);
      await transaction(append => {
        if (!current()) fail('信号清单已切换，请重新核对', 409);
        const s = get(b.id).signal;
        change(append, b.id, 'person', { signal: mergeReply(s, result, raw.replied) });
      });
    } finally { sending.delete(b.id); }
    return withSimilar(detail(b.id), source);
  }

  // ---- 修复验证（第 4b 批）：fixed（修好了、还没报上云端）→ waiting（等发版）→ watching（盯守中）→ gone（修好了）/ still（没修好）
  // 云端说了算：本机只记云端回的状态；verify 项（清单 v=2）按来源 + 指纹找单，轮次旧的、状态没往前走的丢掉
  const watchStates = ['fixed', 'waiting', 'watching', 'gone', 'still'];
  const watchRank = s => (s === 'gone' || s === 'still' ? 3 : watchStates.indexOf(s));
  function cleanWatch(w, mergedAt) {
    if (!record(w) || !['waiting', 'watching', 'gone', 'still'].includes(w.state) || !Number.isSafeInteger(w.round) || w.round < 1) return null;
    if ([w.fixAt, w.liveAt, w.until, w.endAt].some(v => v != null && !signalTime(v))) return null;
    if (w.state !== 'waiting' && !(signalTime(w.liveAt) && signalTime(w.until))) return null;
    if (w.version != null && !(typeof w.version === 'string' && w.version.length <= 64 && publicSignalText(w.version))) return null;
    return { state: w.state, round: w.round, ...(['release', 'merge', 'manual'].includes(w.mode) ? { mode: w.mode } : {}),
      fixAt: signalTime(mergedAt) ? mergedAt : w.fixAt ?? undefined, ...(w.liveAt != null && { liveAt: w.liveAt }), ...(w.until != null && { until: w.until }),
      ...(w.endAt != null && { endAt: w.endAt }),
      ...(w.version ? { version: w.version } : {}), old: Number.isSafeInteger(w.old) && w.old >= 0 ? w.old : 0 };
  }
  const reporting = new Set();
  // 运行摘要随看板保留，即使 jobs.json 已淘汰了这一单也能找到上次合入。只处理已接受的云端回执。
  function markGone(t, watch, at) {
    if (!rootCause || watch?.state !== 'gone') return;
    const run = t.runs.findLast(r => r.mention == null && r.status === 'applied');
    if (run) rootCause.gone(run.id, Number.isSafeInteger(at) && at >= 0 ? at : now());
  }
  // onSignalFixed 回：对象 = 云端的盯守状态；false = 不走修复验证（没登录云端、手配了清单、不是云端来的信号）；null / 抛错 = 下次再报
  async function reportFixed(id) {
    const t = tickets()[id];
    if (reporting.has(id) || t?.signal?.watch?.state !== 'fixed' || !t.signal.feed || t.signal.feed !== currentFeed()) return;
    const token = configuredToken();
    reporting.add(id);
    let w = null;
    try { w = await onSignalFixed([...t.signal.ids], t.id); } catch { w = null; } finally { reporting.delete(id); }
    if (w == null) return;
    await transaction(append => {
      const cur = tickets()[id];
      if (cur?.signal?.watch?.state !== 'fixed' || cur.signal.watch.round !== t.signal.watch.round ||
          cur.signal.feed !== currentFeed() || token !== configuredToken()) return;
      const { watch: was, ...rest } = cur.signal;
      const watch = w && cleanWatch(w, was.fixAt);
      if (w && !watch) return; // 坏回执不抹掉本机等待上报的状态
      change(append, id, 'system', { signal: watch ? { ...rest, watch } : rest }, watch ? { comment: comment('system', watchText(watch)) } : {});
      markGone(cur, watch, w.endAt);
    });
  }
  function retryFixed() {
    const feed = currentFeed();
    for (const t of Object.values(tickets()).filter(t => t.signal?.watch?.state === 'fixed' && t.signal.feed === feed).slice(0, 3)) reportFixed(t.id).catch(() => {});
  }
  const day = ms => Math.round(ms / 864e5 * 10) / 10;
  function watchText(w) {
    const ver = w.version ? w.version + ' ' : '';
    if (w.state === 'waiting') return '修复验证：' + ({ manual: '等你在单子上点「已发版」', merge: '合进代码即上线' }[w.mode] || '等发版通知') + '，上线后开始盯守';
    if (w.state === 'watching') return '修复验证：' + ver + '已上线，盯守 ' + day(w.until - w.liveAt) + ' 天（到 ' + ymd(w.until) + '），这期间再出现就重开';
    if (w.state === 'gone') return '修复验证通过：' + ver + '上线后 ' + day(w.until - w.liveAt) + ' 天没再出现' + (w.old ? '（没升级的老版本报了 ' + w.old + ' 次，不算）' : '');
    return '修复没生效：' + ver + '上线后又出现了（第 ' + w.round + ' 轮修复）';
  }
  function verdictOf(x) {
    const v = x?.verify;
    required(record(x) && record(v) && typeof x.id === 'string' && /^[\w.:-]{1,64}$/.test(x.id) && sourcePattern.test(x.source) &&
      typeof x.fingerprint === 'string' && x.fingerprint.length <= 128 && signalTime(x.at) && ['watching', 'still', 'gone'].includes(v.result));
    const w = cleanWatch({ ...v, state: v.result });
    required(w);
    // 云端 v2 清单把判定时刻放在事件 at。不能用本机拉取时间或计划盯守截止时间代替。
    if (v.endAt == null && (w.state === 'gone' || w.state === 'still')) w.endAt = x.at;
    return w;
  }
  function acceptVerdict(append, x, token, batch) {
    let w;
    try { w = verdictOf(x); required(!secretIn(JSON.stringify(x), token)); }
    catch { if (batch) batch.invalid++; return 'invalid'; }
    const feed = batch.feed, state = signalState(feed), key = receiptKey(x);
    if (hasSeen(state, key)) return 'duplicate';
    const t = Object.values(tickets()).findLast(t => t.signal?.feed === feed && t.signal.source === x.source && t.signal.fingerprint === x.fingerprint);
    const prev = t?.signal?.watch;
    // 没有这张单、本机没走修复验证、轮次旧了、状态没往前走：不动（也不记 seen，免得以后对不上）
    if (!prev || w.round < prev.round || w.round === prev.round && watchRank(w.state) <= watchRank(prev.state) && prev.state !== 'fixed') return 'stale';
    const watch = { ...w, fixAt: prev.fixAt ?? w.fixAt, ...(prev.mode && !w.mode ? { mode: prev.mode } : {}) };
    const changes = { signal: { ...t.signal, watch } };
    let text = watchText(watch);
    if (w.state === 'gone' && t.status === 'review') {
      // 合进代码后等人确认的单：确认清单是空的才自动关，有确认项的留给人勾
      if (doneList(t).length) text += '；还有确认项没勾，等你确认完成';
      else { changes.status = 'done'; text += '，自动关单'; }
    }
    // 已经告诉过反馈人修好了：卡片提示复发，下次关单起草 followup（只发给回复过的人）
    if (w.state === 'still' && t.signal.replied > 0) changes.signal.followup = true;
    if (w.state === 'still' && t.status !== 'cancelled') {
      changes.labels = [...new Set([...t.labels, '修复未生效'])];
      if (t.status === 'done') { changes.status = 'triage'; text += '，重开这张单'; }
    }
    const extra = { comment: comment('system', text), received: { feed, source: x.source, key, day: ymd(now()), outcome: 'verify' } };
    if (closed(changes.status)) extra.receipts = t.comments.flatMap((c, index) => c.queued || c.asks?.length ? [{ index, queued: false, asks: [] }] : []);
    change(append, t.id, 'system', changes, extra);
    markGone(t, watch, x.verify.endAt ?? x.at);
    if ('status' in changes) rollup(append, t.parent);
    return 'verify';
  }
  // 清单 v3 的投递结果项（{id, source, at, reply, refs, replied}）：云端重试完成后补记到原单。只认数量和短错误
  function acceptReply(append, x, token, batch) {
    let result;
    try {
      required(record(x) && typeof x.id === 'string' && /^[\w.:-]{1,64}$/.test(x.id) && sourcePattern.test(x.source) &&
        signalTime(x.at) && !secretIn(JSON.stringify(x), token));
      validateCounts({ refs: x.refs, replied: x.replied, ...('people' in x && { people: x.people }) });
      result = replies.resultOf(x.reply, publicSignalText);
      required(result);
    } catch { if (batch) batch.invalid++; return 'invalid'; }
    const pid = replies.problemId(x.id);
    const t = Object.values(tickets()).findLast(t => t.signal?.feed === batch.feed && t.signal.source === x.source &&
      t.signal.ids?.some(id => replies.problemId(id) === pid));
    if (!t) return 'stale';
    const s = mergeReply(t.signal, result, x.replied);
    change(append, t.id, 'system', { signal: { ...s, refs: x.refs, ...(x.people ? { people: x.people } : {}) } });
    return 'reply';
  }
  // 单子上的「已发版」（上线方式 manual）：事务外连云端，回来再记
  async function signalLive(b, source) {
    if (source !== 'console') fail('只有窗口能标已发版', 403);
    const t = get(b.id);
    if (t.signal?.watch?.state !== 'waiting') fail('这张单现在不在等发版');
    if (!t.signal.feed || t.signal.feed !== currentFeed()) fail('这张单的原信号清单与当前清单不符，请切回原空间核对', 409);
    const token = configuredToken();
    let reply;
    try { reply = await onSignalLive([...t.signal.ids], t.id); } catch (e) { fail(e.message || '连不上回环云端'); }
    const w = cleanWatch(reply, t.signal.watch.fixAt);
    if (!w) fail('回环云端返回的状态不对');
    await transaction(append => {
      const cur = get(t.id);
      if (cur.signal?.feed !== currentFeed() || token !== configuredToken()) fail('信号清单已切换，请重新核对', 409);
      if (watchRank(cur.signal?.watch?.state) > watchRank(w.state)) return;
      change(append, t.id, 'person', { signal: { ...cur.signal, watch: w } }, { comment: comment('system', watchText(w)) });
      markGone(cur, w, reply.endAt);
    });
    return withSimilar(detail(t.id), source);
  }

  // 云端清单带的本月额度（第 4a 批 ③）：只留认得的数字，别的丢掉
  function cleanQuota(q) {
    const n = v => Number.isSafeInteger(v) && v >= 0;
    if (!record(q) || !/^\d{4}-\d{2}$/.test(q.month) || ![q.used, q.limit, q.held, q.resetAt].every(n)) return null;
    return { month: q.month, used: q.used, limit: q.limit, held: q.held, resetAt: q.resetAt };
  }
  let pulling = false, nextPoll = 0, lastFeed = '';
  async function pullSignals() {
    const address = signalFeed(), feed = currentFeed(address);
    if (!address || pulling || lastFeed === feed && now() < nextPoll) return;
    const token = readToken();
    if (!token) return;
    const current = () => signalFeed() === address && readToken() === token;
    pulling = true;
    const batch = { feed, invalid: 0, caps: new Map() };
    let read = 0, created = 0, reason = '看板记录读取失败', delay = 300000, quota = null;
    try {
      const state = signalState(feed);
      if (now() < (state.pull?.nextAt || 0)) return;
      reason = '信号清单地址无效';
      const url = new URL(address);
      if (url.username || url.password || url.href.includes(token) || url.protocol !== 'https:' &&
          !(signalFetch && url.protocol === 'http:' && url.hostname === '127.0.0.1')) throw Error();
      reason = '清单游标无效或过长';
      let cursor = str(state.cursor || '', 2048);
      const timeout = AbortSignal.timeout(signalTimeout);
      for (let page = 0; page < 5; page++) {
        if (!current()) return;
        // v3 还能认回执计数和投递结果。旧清单服务照旧回 v1 或 v2 的项。
        url.searchParams.set('after', cursor); url.searchParams.set('limit', '100'); url.searchParams.set('v', '3');
        reason = '连接失败或请求超时';
        const response = await (signalFetch || fetch)(url, { headers: { Authorization: 'Bearer ' + token }, redirect: 'error', signal: timeout });
        if (!response.ok) {
          reason = '清单服务返回 HTTP ' + Number(response.status);
          await response.body?.cancel();
          throw Error();
        }
        reason = '清单格式错误或读取超时';
        const data = await readResponseJson(response, 4 * 1024 * 1024);
        if (!current()) return;
        if (data?.v !== 1 || !Array.isArray(data.items) || data.items.length > 100 ||
            typeof data.next !== 'string' || data.next.length > 2048 || secretIn(data.next, token) ||
            (data.items.length ? data.next === cursor : data.next !== cursor)) throw Error();
        str(data.next, 2048);
        quota = cleanQuota(data.quota) || quota;
        if (!data.items.length) break;
        reason = '看板记录写入失败';
        await transaction(append => {
          if (!current()) return;
          for (const x of data.items) {
            read++;
            if (record(x) && 'verify' in x) acceptVerdict(append, x, token, batch);
            else if (record(x) && 'reply' in x && !('title' in x)) acceptReply(append, x, token, batch);
            else if (acceptSignal(append, x, token, batch) === 'created') created++;
          }
          append({ type: 'cursor', by: 'system', cursor: data.next, feed, scope: feed });
        });
        cursor = data.next;
      }
      reason = '';
    } catch {
      delay = Math.min(3600000, (feedState(db?.state().signals, feed).pull?.backoff || 150000) * 2);
    } finally { pulling = false; }
    if (!current()) return;
    const lastResult = '拉到 ' + read + ' 条，成单 ' + created + ' 张' + (batch.invalid ? '，校验丢弃 ' + batch.invalid + ' 条' : '');
    lastFeed = feed; nextPoll = now() + delay;
    const pull = { lastAt: now(), lastResult, lastError: reason, nextAt: nextPoll, backoff: reason ? delay : 0, ...(quota ? { quota } : {}) };
    if (quota) try { onQuota(quota); } catch { /* 提示失败不影响拉取 */ }
    try { await storage().append({ type: 'pull', by: 'system', scope: feed, pull }); }
    catch { reason = '看板记录写入失败'; }
    if (!current()) return;
    signalBeat(!reason && !batch.invalid && !batch.caps.size, [lastResult, reason, ...batch.caps.values()].filter(Boolean).join('，'));
    if (!reason) retryFixed(); // 云端连得上：之前没报上的修好上报再报一次
  }
  function needs() {
    const limits = Object.entries(signalState().sources || {}).filter(([, s]) => s.day === ymd(now()) && s.capped)
      .map(([source, s]) => ({ kind: 'signal-cap', id: source, title: capMessage(source, s), at: s.capAt }));
    return Object.values(tickets()).filter(needsPerson)
      .map(t => ({ kind: 'board', id: t.id, title: t.title, status: t.status, at: t.updatedAt,
        why: needReason(t) })).concat(limits, gh.limits());
  }
  async function refreshDependencies(append, t) {
    if (closed(t.status) || t.fused) return;
    const { missing, cancelled } = dependencies(t);
    if (cancelled) {
      const reason = '上游 ' + cancelled + ' 取消了，要不要去掉这条依赖';
      if (t.status !== 'blocked' || t.dispatchNeed !== reason) {
        const from = t.dependencyFrom || { status: t.pending ? 'todo' : t.status, need: t.dispatchNeed || '' };
        change(append, t.id, 'system', { status: 'blocked', dependencyFrom: from,
          pending: false, dispatchNeed: reason, queueReason: '' }, { comment: comment('status', reason) });
        dependencyBeat(true, t.id + ' ' + reason);
      }
      return;
    }
    if (t.pending && missing.length) {
      await dispatch(append, t);
      return;
    }
    // 解除依赖阻塞和登记下一次开跑意图同笔落盘，中途重启由 maintain 接手。
    const from = t.dependencyFrom;
    const changes = from ? { status: from.status, dispatchNeed: from.need, dependencyFrom: null } : {};
    let note = from ? '已调整上游依赖' : '';
    if ((from?.status ?? t.status) === 'todo' && !(from?.need ?? t.dispatchNeed) && !currentRun(t)) {
      const reason = missing.length ? '等 ' + missing.join('、') + ' 做完' : '';
      if (reason !== (t.queueReason || '')) changes.queueReason = reason;
      if (!missing.length && (from || t.queueReason?.startsWith('等 ')) && t.assignee.kind === 'executor') {
        Object.assign(changes, schedule(t, '唤醒'));
        note = '上游齐了，指派给 ' + t.assignee.who;
      }
    }
    if (!Object.keys(changes).length) return;
    change(append, t.id, 'system', changes, note ? { comment: comment('status', note) } : {});
    if (changes.pending) {
      await dispatch(append, get(t.id));
      const updated = get(t.id);
      dependencyBeat(updated.status !== 'blocked', t.id + ' ' + (updated.dispatchNeed || updated.lastChange));
    }
  }
  // 同一写队列里消费新增唤醒。源事件已把回执意图和评论一起落盘，中途退出时 maintain 接手。
  function transaction(work) {
    return storage().transaction(async persist => {
      const awakened = new Set(), changed = new Set(), ended = new Set();
      const append = fields => {
        gh.prepare(fields);
        const event = persist(fields);
        if (event.fields || event.changes?.waitFor || event.changes?.status || event.changes?.assignee) changed.add(event.id);
        if (closed(event.changes?.status)) ended.add(event.id);
        for (const c of event.wakeComments || []) {
          if (c.queued) awakened.add(event.id);
          if (c.target === 'person') notify(get(event.id), event.id + ' ' + c.text);
        }
        return event;
      };
      const result = await work(append);
      if (ended.size) for (const t of Object.values(tickets())) {
        if (upstream(t).some(id => ended.has(id))) changed.add(t.id);
      }
      for (const id of changed) await refreshDependencies(append, get(id));
      for (const id of awakened) {
        const t = get(id), index = t.comments.findIndex(c => c.source === 'wake' && c.queued);
        if (index >= 0 && !currentRun(t)) await receive(append, t, index);
      }
      return typeof result === 'string' ? detail(result) : result;
    });
  }
  function waitingRules() {
    if (!active()) return [];
    return Object.values(tickets()).flatMap(t => waiting(t).map(w => ({ ...w, ticket: t.id, ifVersion: t.version,
      target: w.wake === 'assignee' ? t.assignee.member || t.assignee.who || '未指派' : w.wake }))).sort((a, b) => due(a) - due(b));
  }
  async function teamReport() {
    const configured = Object.values(team()), index = new Map();
    for (const t of Object.values(tickets())) for (const r of t.runs)
      if (r.member) index.set(r.id, { name: r.member, labels: t.labels, ...(r.gatewayAmount != null && { cny: r.gatewayAmount }) }); // 网关单按人民币算平均
    let list = [], stats = null;
    try {
      const report = await members(now(), index);
      list = Array.isArray(report) ? report : report.list;
      stats = report.stats;
    } catch { /* 账本不可读时，队员配置和实时并发仍然可用 */ }
    const counts = liveCounts();
    return { list, members: configured.map(m => ({ ...m, live: counts.get(m.name) || 0,
      stats: stats ? stats.get(m.name) || { count: 0, passRate: null, avgCost: null, byLabel: {} } : null })) };
  }
  async function phoneCandidates(t) {
    if (t.fused || closed(t.status) || !Object.keys(team()).length) return [];
    const report = await teamReport();
    return report.members.filter(m => m.enabled).map(m => {
      const rates = t.labels.map(tag => m.stats?.byLabel?.[tag]?.passRate).filter(Number.isFinite);
      // 多个标签各占一票，无统计的队员排在已知通过率之后，同分保留配置顺序。
      const score = rates.length ? rates.reduce((a, b) => a + b, 0) / rates.length : -1;
      return { name: m.name, executor: m.executor, score };
    }).sort((a, b) => b.score - a.score).slice(0, 3);
  }
  async function phoneTicket(id) {
    const t = get(id), run = t.runs.findLast(r => r.mention == null);
    const job = run && jobs().find(j => j.id === run.id);
    const candidates = await phoneCandidates(t);
    return { id, version: t.version, title: t.title, status: t.status, why: needReason(t), needsPerson: needsPerson(t),
      ...dependencyView(t), description: safeOutput(t.description, ''), assignee: t.assignee,
      fused: t.fused, issue: t.issue, candidates,
      // 回复草稿手机上只给看和复制（M1：手机不放大权限），发送按钮只在电脑窗口
      ...(t.signal?.reply?.draft && { reply: { draft: t.signal.reply.draft, draftBy: t.signal.reply.draftBy, mode: t.signal.reply.mode,
        sentAt: t.signal.reply.sentAt ?? null, delivered: t.signal.reply.delivered || 0, failed: t.signal.reply.failed || 0, canSend: false } }),
      lastRun: job ? { ...run, ...runSummary(job),
        ...runChecks(job), sha256: job.sha256, phoneBlock: phoneBlock(job).slice(0, 3) } : run };
  }
  function checkPhoneRun(b) {
    const t = get(b.ticket);
    checkVersion(b.ifVersion, t.version);
    const j = jobs().find(job => job.id === b.id);
    if (!j || closed(t.status) || j.ticket !== t.id || t.runs.findLast(r => r.mention == null)?.id !== j.id ||
        !j.sha256 || b.sha256 !== j.sha256) fail('需求单版本已变，请刷新', 409);
  }
  async function handle(p, method, q, body, source) {
    const paired = source === 'phone' || source === 'relay';
    if (!paired && !['console', 'client', 'mcp', 'feishu'].includes(source)) return [403, { error: '未知调用方' }];
    if (paired && method !== 'GET') return [403, { code: 'pc_only', error: '这一步要到电脑上做' }];
    try {
      const phone = source === 'feishu' || source === 'relay';
      if (phone && !(method === 'GET' && ['/board/needs', '/board/ticket', '/board/tickets'].includes(p) ||
          method === 'POST' && p === '/board/ticket')) desktop();
      if (method === 'GET') {
        if (p === '/board/needs') {
          if (!phone && !paired && source !== 'console') desktop();
          const enabled = active();
          return [200, { active: enabled, needs: enabled ? needs() : [] }];
        }
        if (p === '/board/github') return [200, gh.report()];
        if (p === '/board/signals') return [200, signalReport()];
        if (p === '/board/members') return [200, await teamReport()];
        if (p === '/board/ticket') return [200, phone ? await phoneTicket(q.get('id')) : withSimilar(detail(q.get('id')), source)];
        if (p === '/board/tickets') {
          const query = (q.get('q') || '').toLowerCase();
          const all = Object.values(tickets()).filter(t => (!q.get('status') || t.status === q.get('status')) &&
            (!q.get('label') || t.labels.includes(q.get('label'))) &&
            [t.id, t.title, t.description, t.acceptance].some(s => s.toLowerCase().includes(query)));
          if (q.get('sort') === 'people') all.sort((a, b) => (b.signal?.people || 0) - (a.signal?.people || 0) ||
            (b.signal?.count || 0) - (a.signal?.count || 0));
          const syncing = gh.syncing(), live = new Map(jobs().map(j => [j.id, j]));
          return [200, { list: all.map(({ runs, comments, ...t }) => {
            const last = runs.findLast(r => r.mention == null), job = live.get(last?.id);
            const lastRun = job ? { ...last, ...runSummary(job), hasRisk: Boolean(job.risk?.length || last.hasRisk) } : last;
            const githubRepo = gh.match(t.cwd, syncing);
            return { wakes: [], verify: '', lock: [], ...t, ...dependencyView(t), ...(githubRepo && { githubRepo }), ...(t.assignee.member ? { memberModel: memberOf(t.assignee.member)?.model } : {}), lastRun: lastRun || null };
          }) }];
        }
      }
      if (method === 'POST' && p === '/board/github' && source !== 'console') fail('只有窗口能修改 GitHub 同步设置', 403);
      if (method === 'POST' && p === '/board/signals' && source !== 'console') fail('只有窗口能修改信号配置', 403);
      if (method === 'POST' && p === '/board/members' && source !== 'console') fail('只有窗口能修改队员', 403);
      if (method === 'POST' && ['/board/ticket', '/board/tickets', '/board/members', '/board/signals', '/board/github'].includes(p)) {
        let b;
        try { b = await body(); } catch { fail('请求格式不对'); }
        if (phone && (!['comment', 'move', 'assign'].includes(b?.action) || b.action === 'move' && b.status !== 'todo')) desktop();
        if (secretIn(JSON.stringify(b) || '', configuredToken())) fail('请移除请求中的凭据');
        if (p === '/board/github') return [200, gh.configure(b)];
        if (p === '/board/ticket' && b?.action === 'link') return [200, withSimilar(await gh.link(b, source), source)];
        if (p === '/board/ticket' && b?.action === 'signal-live') return [200, await signalLive(b, source)];
        if (p === '/board/ticket' && ['signal-reply', 'signal-no-reply'].includes(b?.action)) return [200, await signalReply(b, source)];
        return [200, withSimilar(await transaction(append => write(append, p, b, source)), source)];
      }
      return [source === 'mcp' ? 403 : 404, { error: '未知看板接口' }];
    } catch (e) { return [e.status || (e.code ? 500 : 400), { error: e.code ? '看板读写失败' : e.message }]; }
  }
  const impactUpdate = j => j.impactChild && ['awaiting-impact','queued','awaiting-start'].includes(j.status);
  const receipt = j => [j.status, j.endedAt || 0, j.gateway?.amount, j.gateway?.tokens, j.ledgerCost].join('/') +
    (impactUpdate(j) ? '/' + (j.impact?.by || '') : '');
  const unsynced = j => j.ticket && (j.boardPending || j.boardStatus !== receipt(j));
  async function onRun(j) {
    if (!j.ticket || !terminal.has(j.status) && !impactUpdate(j)) return;
    const stamp = receipt(j), result = { ...j };
    await transaction(append => impactUpdate(result) ? impactStatus(append, result) : finish(append, result));
    if (j.boardPending || j.boardStatus !== stamp) {
      j.boardStatus = stamp;
      delete j.boardPending;
      saveJobs();
    }
  }
  async function reconcile(report, replay = false) {
    for (const j of jobs()) {
      if (j.ticket && (impactUpdate(j) || terminal.has(j.status)) && (replay || unsynced(j) && (j.endedAt || !j.startedAt))) await report(j);
    }
    try { await maintain(); } catch { beat(false, '看板恢复失败，稍后重试'); }
  }
  async function maintain() {
    if (!active()) return gh.tick();
    await transaction(async append => {
      const parents = new Map();
      const all = Object.values(tickets());
      for (const t of all) if (t.parent) {
        if (!parents.has(t.parent)) parents.set(t.parent, []);
        parents.get(t.parent).push(t.id);
      }
      // 先按原顺序恢复；队员的等待队列单独按优先级和入队 seq 排序。
      const queued = all.filter(t => t.pending && t.assignee.member).sort(queueOrder);
      const ordered = [...all.filter(t => !(t.pending && t.assignee.member)), ...queued];
      for (const { id } of ordered) {
        await refreshDependencies(append, get(id));
        let t = get(id);
        if (waiting(t).some(w => due(w) <= now())) {
          change(append, id, 'system', {}, {}, 'clock');
          t = get(id);
        }
        if (checkFuse(append, t)) continue;
        if (t.pending) await dispatch(append, t);
        else if (t.assignee.kind === 'executor' && !closed(t.status)) {
          const running = currentRun(t);
          const index = t.comments.findIndex(c => c.queued && (!running || c.trigger !== 'after'));
          if (index >= 0) await receive(append, t, index);
        }
        for (const [i, c] of t.comments.entries()) if (c.asks?.length) await mentions(append, get(t.id), i);
      }
      for (const [id, kids] of parents) rollup(append, id, kids.map(get));
    });
    // 关单时记下的起草意图，进程重启或上次保存失败后在这里接着起草
    for (const t of Object.values(tickets())) if (t.status === 'done' && Number.isSafeInteger(t.signal?.drafting)) queueDraft(t.id, t.signal.drafting);
    try { if (await storage().daily()) beat(true, '已保存快照'); }
    catch { beat(false, '看板快照写入失败'); }
    await gh.tick();
  }
  function impactStatus(append, j) {
    const t = get(j.ticket), run = t.runs.find(r => r.id === j.id);
    if (!run || closed(t.status) || t.attempt !== j.attempt) return;
    const ready = j.status === 'awaiting-impact' && j.impact?.by || '';
    if (run.status === j.status && (run.impactReady || '') === ready) return;
    change(append, t.id, 'system', {}, { run: { ...run, status: j.status, impactReady: ready },
      ...(ready ? { attention: { title: t.title }, comment: comment('system', '影响面说明待你确认') } : {}) });
  }
  const privateAnswer = text => safeOutput(text, null) === null;
  const fused = id => Boolean(id && tickets()[id]?.fused);
  function legacyInputs(j) {
    const ticket = tickets()[j.ticket];
    if (!ticket) return { ticket: { id: j.ticket } };
    const run = ticket.runs.find(r => r.id === j.id);
    // 用建单时的评论边界和已读回执；之后进时间线的外部评论不能污染旧单。
    const atCreation = ticket.comments.filter((c, i) => run?.commentCount != null ? i < run.commentCount : c.t <= j.createdAt);
    const last = ticket.runs.find(r => r.id === j.parent);
    const selected = j.mention != null ? [ticket.comments[j.mention]].filter(Boolean) :
      dispatchPrompt({ ...ticket, comments: atCreation }, last).included;
    return { ticket, comments: [...selected, ...ticket.comments.filter(c => c.readBy === j.id).map(promptComment)], lastRun: last };
  }
  // 队伍视图只读用：没建过看板就不打开存储（免得建出空目录）
  const allTickets = () => (active() ? Object.values(tickets()) : []);
  return { legacyInputs, handle, privateAnswer, allTickets, checkPhoneRun, signal, publicSignalText, githubEnabled: gh.enabled, ciLogs: gh.ciLogs, prComments: gh.prComments, pullSignals, feedConfigured: () => Boolean(configuredToken()), signalQuota: () => { try { return signalState().pull?.quota || null; } catch { return null; } }, active, fused, needs, waitingRules, maintain, reconcile, onRun, unsynced, close: () => { stopped = true; return db?.close(); } };
};
module.exports.transition = transition;
// 回环云端（cloud/）的测试拿它核对：云端发出的每条信号客户端都收得下
module.exports.validateSignal = validateSignal;
