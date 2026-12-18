'use strict';
const { capsOf } = require('./executor-caps.js');
const { AUTH_RE } = require('./flow-classify.js');
const { rank } = require('./flow-acct.js');
const { readJson, writeJson } = require('./jsonfile.js');
const defaults = { light: 2, mid: 6, heavy: 15, chat: 1 };
const single = { list: async () => [{ slot: 'default', current: true, loggedIn: true }], windows: async () => ({}) };
// 挑号可以直接用的额度缓存年龄：有这么新的读数就先挑、后台重查，没有才当场等查询（agy 8–11 秒、Codex 3–12 秒）。
// 取 5 分钟：是常规缓存（60 秒）的 5 倍，账号页开着时缓存基本总是热的；5 小时窗口在 5 分钟里一般只动几个百分点，
// 本进程自己派的单另有预留顶着，漏算的只有外面直接用这个号的部分；真用光了照样走报错换号、冷却那条路。
const STALE_MS = 5 * 60e3;
// 人在等的会话（Code 会话、主控对话）：有半小时内的额度读数就先用它挑号、后台重查，不让人干等现场查额度
// （12-17 本机实测：反重力查一次额度 15–16 秒、Codex 约 5 秒，读数一过 5 分钟每句话都要先等这一下）
const INTERACTIVE_STALE_MS = 30 * 60e3;
function windowOf(w, hours) {
  const used = w?.percent ?? w?.utilization;
  if (!Number.isFinite(used)) return null;
  const t = w.resetsAt ?? w.resets_at;
  const reset = typeof t === 'number' ? t * (t < 1e12 ? 1000 : 1) : Date.parse(t);
  return { left: Math.min(100, Math.max(0, 100 - used)), reset: reset || 0, length: (w.windowMins || hours * 60) * 60000 };
}
function quotaWindows(data = {}) {
  let five = data.five_hour, week = data.weekly || data.seven_day;
  if (data.reached && ![five, week].some(w => w?.percent >= 100)) {
    if (/week|secondary/i.test(data.reached)) week = { ...week, percent: 100 };
    else five = { ...five, percent: 100 };
  }
  return { five: windowOf(five, 5), week: windowOf(week, 168) };
}
function median(xs, fallback) {
  if (!xs.length) return fallback;
  xs.sort((a, b) => a - b);
  return (xs[(xs.length - 1) >> 1] + xs[xs.length >> 1]) / 2;
}
module.exports = function accounts({ file, getAi, listClaude, usage, state, exists, duplicates, fixedSlot, nodeRows, beat, clock = Date.now }) {
  const samples = readJson(file, {}) || {}, active = new Map(), ended = new Map();
  const removed = new Map();
  let removal = 0;
  const multi = (tool) => ({
    list: async job => (await getAi().list(tool, job.role !== 'master')).accounts,
    windows: async (slot, model, force, role, stale) => {
      const q = await getAi().quota(tool, slot, force, role !== 'master', { includePlan: false, stale }), d = q?.data || {};
      if (tool === 'agy' && q?.error === 'unsupported') return { disabled: q.detail };
      if (q?.error === 'not_logged_in') return { disabled: '账号没登录' };
      if (q?.error) return { bad: tool === 'codex' && q.error === 'query_failed' && AUTH_RE.test(q.detail) };
      // 反重力按家族共用额度：派了模型就只看那一家的 5 小时 + 周窗口；没派模型看各家最紧的
      const g = tool === 'agy' && model && d.groups?.find(x => x.name === getAi().groupForModel?.(model) || x.name === model);
      const windows = !g ? quotaWindows(d) : g.five || g.week ? { five: windowOf(g.five, 5), week: windowOf(g.week, 168) } : { five: windowOf(g, 5), week: null };
      return { ...windows, at: q?.at, cached: q?.cached, shared: q?.shared };
    },
  });
  const adapters = { codex: multi('codex'), agy: multi('agy'), opencode: single, grok: single, cursor: single,
    claude: { list: listClaude, windows: async (slot, model, force, role, stale) => {
      const q = await usage(slot, force, { stale });
      return { five: windowOf(q?.data?.five_hour, 5), week: windowOf(q?.data?.seven_day, 168), at: q?.at, cached: q?.cached, shared: q?.shared };
    } } };
  function estimate(j) {
    const chat = j.role === 'master' || j.executor === 'claude';
    const level = chat ? 'chat' : j.pick?.level || 'mid';
    const key = [j.executor, level, chat ? 'chat' : j.mode || 'write'].join('/');
    const history = Array.isArray(samples[key]) ? samples[key] : [], five = Object.hasOwn(defaults, level) ? defaults[level] : defaults.mid;
    return { key, five: median(history.map((x) => x.five).filter(Number.isFinite), five),
      week: median(history.map((x) => x.week).filter(Number.isFinite), five / 5) };
  }
  async function read(j, slot, force, stale = 0) {
    const rows = nodeRows?.(j);
    if (rows) {
      const row = rows.find(a => a.slot === slot) || {};
      // 节点上报的组窗口已经是该家 5 小时 / 周里先卡住的那个；行上的 week 是各家最紧的，别拿别家的周额度拖累这一家
      if (j.executor === 'agy' && j.model && row.groups)
        return { ...row, five: row.groups[require('./ai.js').groupForModel(j.model)], week: undefined };
      return row;
    }
    try { return await adapters[j.executor].windows(slot, j.model, force, j.role, stale); } catch { return {}; }
  }
  async function select(j, { claim = false, current, preferred, fallback = 'default', keep = false, exclude = [], wait = false, step, stale = STALE_MS } = {}) {
    const adapter = Object.hasOwn(adapters, j.executor) && adapters[j.executor];
    if (!adapter) throw new Error('没有这个执行者');
    const rowsOnNode = nodeRows?.(j);
    const scope = rowsOnNode ? j.node : '';
    const beforeRemoval = removal;
    const requested = j.account && j.account !== 'auto' && j.account;
    const fixed = !requested && fixedSlot?.(j.executor, rowsOnNode);
    const pinned = requested || fixed;
    let list;
    step?.('列账号');
    try { list = rowsOnNode || await adapter.list(j); } catch { list = [{ slot: pinned || current || fallback, loggedIn: true }]; }
    if (pinned) {
      const a = list.find((x) => x.slot === pinned);
      if (!a && (rowsOnNode || j.executor !== 'claude')) throw new Error('没有这个账号：' + pinned);
      list = [a || { slot: pinned }];
    }
    current ||= list.find((a) => a.current)?.slot || 'default';
    const cost = estimate(j), since = clock();
    // 重复添加的号和留下的号是同一份额度：不指定账号时只算留下的那个（11-28 default 与 project4 被两单同时挑中）
    let dup = {};
    if (!pinned && !rowsOnNode) { try { dup = duplicates?.(j.executor) || {}; } catch { /* 查不到按不重复处理 */ } }
    step?.('查额度');
    const rows = await Promise.all(list.map(async (a) => {
      if (a.issue) return { slot: a.slot, disabled: a.issue };
      if (dup[a.slot] && list.some((b) => b.slot === dup[a.slot])) return { slot: a.slot, disabled: '和 ' + dup[a.slot] + ' 是同一个号（重复添加）' };
      const disabled = a.loggedIn === false && !(pinned && j.executor === 'claude') ? '账号没登录' : '';
      // 有 5 分钟内的读数就直接挑（后台重查）；读数旧时 cached 为真，下面按读数时刻判断这单能不能干净地量用量
      return { slot: a.slot, disabled, ...(!disabled && await read(j, a.slot, claim || !!j.exam, stale)) };
    }));
    step?.('预留额度');
    // 查询可以并发；从读取预留到登记新单之间没有 await。
    const now = clock();
    for (const r of rows) {
      if (claim && !rowsOnNode && ((removed.get(j.executor + ':' + r.slot) || 0) > beforeRemoval ||
        (exists && !exists(j.executor, r.slot)))) r.disabled = '账号已移除';
      r.quotaUnknown = (j.executor === 'codex' || j.executor === 'agy') && !r.five && !r.week;
      const saved = state?.(j.executor, r.slot, scope);
      r.until = saved?.until;
      r.bad ||= saved?.bad;
      r.reserved = { five: 0, week: 0 };
      // 本机窗口允许开跑时会复查已经预留的考试单，只扣其他单的预留。
      for (const [job, x] of active) if (!(j.exam && job === j) && !x.released && x.scope === scope && x.tool === j.executor && x.slot === r.slot) {
        r.reserved.five += x.cost.five; r.reserved.week += x.cost.week;
      }
      // 考试只用空闲订阅额度。先过滤再排名，首选号不足时仍可选到另一合格号。
      if (j.exam && !capsOf(j.executor).providerCredentials && !r.disabled) {
        if (r.bad || !Number.isFinite(r.week?.left)) r.disabled = '查不到有效周额度';
        else if (r.week.left - r.reserved.week < 40) r.disabled = '扣除预留后周剩余不足 40%';
      }
      if (exclude.length && (exclude.includes(r.slot) || r.until > now || r.five?.left <= 0 || r.week?.left <= 0)) r.disabled = '本单已试过、额度触顶或在冷却';
    }
    const healthy = rows.some((a) => !a.disabled && !a.bad);
    for (const a of rows) if (!pinned && healthy && a.bad) a.disabled ||= '登录已过期';
    const result = rank(rows, { cost, current, now, wait: j.exam ? true : wait });
    const bound = !fixed && keep && result.ranked.find((a) => a.slot === current);
    const idle = preferred && result.ranked.find(a => a.slot === preferred && a.fit);
    if (idle) { result.slot = idle.slot; result.reason = idle.reason; }
    if (bound && (bound.fit || !result.ranked[0]?.fit)) { result.slot = current; result.reason = bound.reason; }
    if (fixed) {
      result.fixed = fixed;
      if (!result.slot) result.reason = fixed + '：' + (rows[0]?.disabled || '额度不足，' + result.reason);
    }
    if (requested && !result.slot && rows[0]?.disabled) throw new Error(pinned + '：' + rows[0].disabled);
    if (claim && result.slot) {
      const slot = result.slot, key = [scope, j.executor, slot].filter(Boolean).join(':'), before = rows.find((a) => a.slot === slot);
      // 节点额度是最近一次登记时的快照。两张相邻单可能从同一个读数开始。
      // 缓存的、和别人共用的读数，读数时刻是 at，不是这次挑号的时刻。
      const sampledAt = rowsOnNode || before.cached || before.shared ? before.at : since;
      const x = { scope, tool: j.executor, slot, cost, before, key, clean: (ended.get(key) || 0) <= sampledAt };
      // 同一个号上还有单在跑：两边的读数都混了对方的用量，都不学。
      // 剩下的都已结束、正在量结束读数：那次读数也当这一单的起点（前一单的「后」就是这一单的「前」），不用等它量完再派。
      const others = [...active.values()].filter((o) => o.key === key);
      if (others.length && others.every((o) => o.after)) Object.assign(x, { baseline: others.at(-1).after, since: ended.get(key) || 0, clean: true });
      else for (const other of others) other.clean = x.clean = false;
      active.set(j, x);
      beat(true, '挑 ' + slot + '：' + result.reason);
    }
    if (j.exam && result.slot) {
      const r = rows.find(row => row.slot === result.slot);
      if (r?.week) result.weekLeft = r.week.left - r.reserved.week;
    }
    return result;
  }
  // 接手来的起点要是前一单结束之后才读的：缓存的、共用的、节点快照按读数时刻判断
  const takenAfter = (b, x) => !(x.scope || b.cached || b.shared) || x.since <= b.at;
  async function measure(j, x) {
    if (!x.clean || !x.baseline && !(x.before.five || x.before.week)) return null;
    // 结束读数同步发出并挂在 x.after 上：这期间同号新挑的单拿它当起点（见 select）
    x.after = read(j, x.slot, true);
    const [before, after] = await Promise.all([x.baseline ? x.baseline.then((b) => takenAfter(b, x) ? b : {}) : x.before, x.after]);
    const sample = {};
    if (!x.clean || after.cached || after.shared || !(before.five || before.week) ||
      (x.scope ? !(after.at > before.at) : after.at && after.at === before.at)) return null;
    for (const k of ['five', 'week']) {
      const a = before[k], b = after[k];
      if (a && b && (!a.reset || a.reset === b.reset) && a.left >= b.left) sample[k] = a.left - b.left;
    }
    return Object.keys(sample).length ? sample : null;
  }
  const add = (a, b) => (!a ? b : !b ? a : Object.fromEntries(['five', 'week'].filter((k) => k in a || k in b).map((k) => [k, (a[k] || 0) + (b[k] || 0)])));
  // learn：true = 跑完记样本；'exhausted' = 中途把这个号用光要换号，这段用量先记在单子上（j.acctCarry），
  // 换号跑完时加在一起记一条；false = 不记本段，但之前用光的几段照样记（是「至少用了这么多」的下限）。
  // 11-28 ⑥ 那单两个号各用光 39% / 29% 没记下任何样本，重档还按默认 15% 估，就是因为以前用光换号一律不学。
  // 调用方可以不等它：名额和「用量截止时刻」在同步部分就定下，下一轮 / 排队的下一单挑号不用等结束测量。
  async function finish(j, learn = true, meter = false) {
    const x = active.get(j);
    let own = null;
    if (x) {
      const drop = () => { if (active.get(j) === x) active.delete(j); }; // 同一单已重新挑号时别删掉新的那份
      x.released = true;
      ended.set(x.key, clock());
      const measuring = (learn || meter) && (!j.runSlot || j.runSlot === x.slot) ? measure(j, x) : null;
      if (!x.after) drop(); // 不量就马上让出；在量的留着 x.after 给同号新单接手
      try { own = await measuring; } finally { drop(); }
    }
    if (learn === 'exhausted') { if (own) j.acctCarry = add(j.acctCarry, own); return; }
    const measured = add(j.acctCarry, own);
    const total = learn ? measured : j.acctCarry;
    delete j.acctCarry;
    if (!total) return measured;
    const key = x ? x.cost.key : estimate(j).key;
    samples[key] = [...(Array.isArray(samples[key]) ? samples[key] : []), total].slice(-20);
    if (!writeJson(file, samples)) beat(false, '账号用量样本保存失败');
    return measured;
  }
  // 预热：把这单可能用到的号的额度先读进缓存（不等、不占名额），发第一条时挑号就不用当场等查询
  function warm(j) {
    if (!Object.hasOwn(adapters, j.executor) || nodeRows?.(j)) return;
    select(j).catch(() => { /* 预热失败不影响之后挑号 */ });
  }
  // 当前额度窗口（强制刷新），给「报错没写恢复时间」时找真实重置时间用
  const windows = (j, slot) => read(j, slot, true);
  function inUse(tool, slot) {
    for (const [j, x] of active) if (!x.released && !x.scope && x.tool === tool && x.slot === slot) {
      return (j.role === 'master' || tool === 'claude') ? (j.id ? '对话 ' + j.id : '新对话') : '工作流单 ' + j.id;
    }
    return '';
  }
  function forget(tool, slot) {
    const key = tool + ':' + slot;
    ended.delete(key);
    removed.set(key, ++removal);
  }
  function releaseExecution(job) {
    const claim = active.get(job);
    if (claim) claim.released = true;
  }
  return { select, finish, releaseExecution, estimate, windows, warm, inUse, forget, release: job => active.delete(job) };
};
module.exports.quotaWindows = quotaWindows;
module.exports.INTERACTIVE_STALE_MS = INTERACTIVE_STALE_MS;
module.exports.windowOf = windowOf;
