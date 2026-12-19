'use strict';
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { writeText } = require('./jsonfile.js');
const plans = require('./gateway-plan.js');

const LEASE = 90000, WEEK = 7 * 86400000, BATCH = 256;
const MAX_EVENTS = 1024, MAX_REPORT = 256 << 10, MAX_LEDGER = 32 << 20;
const MAX_PER_NODE = 65536, MAX_ROWS = 196608, MAX_EPOCHS = 8, MAX_POINTS = 1e8;
const SKEW = 30000;
const accountId = (id, account) => createHash('sha256').update(JSON.stringify([id, account])).digest('hex');
function stream(state, account) {
  state.planStreams ||= {};
  return state.planStreams[account] ||= { epoch: randomUUID(), seq: 0, pending: [] };
}
function record(state, account, event) {
  const s = stream(state, account);
  s.pending.push({ seq: ++s.seq, ...event });
}
// 第一次给已有的 3a 套餐命名时，将留存的积分行和校准读数接入同一增量流。
function attach(state, providers, rows, now) {
  for (const p of providers) {
    const account = p.plan.account;
    if (!account) continue;
    state.planOwners ||= {};
    const old = state.planOwners[p.id];
    if (old === account) continue;
    state.planOwners[p.id] = account;
    if (old) {
      stream(state, old).local = state.plans?.[p.id];
      state.plans ||= {};
      state.plans[p.id] = stream(state, account).local;
      continue;
    }
    const q = state.plans?.[p.id];
    if (!q || state.planStreams?.[account]) continue;
    const events = [];
    for (const r of rows()) {
      if (r.provider === p.id && !r.planAccount && nonnegative(r.points) && integer(r.sentAt))
        events.push({ at: r.sentAt, points: r.points });
    }
    if (q.window5hStartAt != null) events.push({ at: q.window5hStartAt, points: 0 });
    if (q.calibratedAt != null) {
      const patch = {};
      for (const [used, reset, duration] of [['used5h','window5hResetAt',18000000], ['usedWeek','weekResetAt',WEEK]]) {
        if (q[reset] <= now || q.calibratedAt < q[reset] - duration) continue;
        const after = events.filter(e => e.at > q.calibratedAt && e.at < q[reset]).reduce((sum, e) => sum + e.points, 0);
        patch[used] = Math.max(0, q[used] - after);
        patch[reset] = q[reset];
      }
      if (Object.keys(patch).length) events.push({ at: q.calibratedAt, patch });
    }
    for (const e of events.sort((a, b) => a.at - b.at)) record(state, account, e);
  }
}
function report(state, providers, activeJobs, now) {
  const sharing = providers.filter(p => p.plan?.account);
  const batch = Math.min(BATCH, Math.floor(MAX_EVENTS / sharing.length));
  return sharing.map(p => {
    const account = p.plan.account, s = stream(state, account);
    // 离线过久时跳过已经超出重放窗口的前缀，避免阻塞后续增量。
    let expired = 0;
    while (expired < s.pending.length && s.pending[expired].at < now - 2 * WEEK) expired++;
    if (expired) {
      s.ack = s.pending[expired - 1].seq;
      s.archive = [];
      s.pending.splice(0, expired);
    }
    return { account, epoch: s.epoch, after: s.ack || 0, first: s.archive?.[0]?.seq ?? s.pending[0]?.seq ?? s.seq + 1, events: s.pending.slice(0, batch), ...(p.maxJobsTotal && { maxJobsTotal: p.maxJobsTotal, active: activeJobs(p), waiting: state.slotDemand?.[p.id] > now }) };
  });
}
const nonnegative = n => typeof n === 'number' && Number.isFinite(n) && n >= 0;
const integer = n => Number.isSafeInteger(n) && n >= 0;
const keys = (obj, allowed) => obj && typeof obj === 'object' && !Array.isArray(obj) && Object.keys(obj).every(k => allowed.includes(k));
const need = b => { if (!b) throw Object.assign(Error('套餐同步字段无效'), { status: 400 }); };
const patchFields = ['used5h','usedWeek','window5hResetAt','weekResetAt'];
const points = n => nonnegative(n) && n <= MAX_POINTS;
const totalPoints = n => nonnegative(n) && n <= MAX_POINTS * (MAX_ROWS + 1);
function validEvent(e) {
  if (!integer(e?.seq) || !e.seq || !integer(e.at)) return false;
  if (e.patch === undefined) return points(e.points);
  return e.points === undefined && keys(e.patch, patchFields) && Object.keys(e.patch).length &&
    Object.entries(e.patch).every(([k, v]) => k.endsWith('ResetAt') ? integer(v) && v > e.at && v <= e.at + 2 * WEEK : points(v));
}
function validate(report, now) {
  need(Array.isArray(report) && report.length <= 128);
  const accounts = new Set();
  let count = 0;
  for (const r of report) {
    need(keys(r, ['account','epoch','events','maxJobsTotal','active','waiting','after','first']) && typeof r.account === 'string' && /^[a-f0-9]{64}$/.test(r.account) &&
      !accounts.has(r.account) && typeof r.epoch === 'string' && /^[a-f0-9-]{36}$/.test(r.epoch));
    accounts.add(r.account);
    need(r.after === undefined ? r.first === undefined : integer(r.after) && integer(r.first) && r.first > 0 && r.first <= r.after + 1);
    need(r.maxJobsTotal === undefined || integer(r.maxJobsTotal) && r.maxJobsTotal > 0 && r.maxJobsTotal <= 1024);
    need(r.waiting === undefined || typeof r.waiting === 'boolean');
    need(r.active === undefined || integer(r.active) && r.active <= 1024);
    need(Array.isArray(r.events) && r.events.length <= BATCH);
    count += r.events.length;
    need(count <= MAX_EVENTS);
    for (const e of r.events) {
      need(keys(e, ['seq','at','points','patch']) && validEvent(e));
      if (now !== undefined) need(e.at >= now - 2 * WEEK && e.at <= now + SKEW);
    }
  }
  need(Buffer.byteLength(JSON.stringify(report)) <= MAX_REPORT);
}

// 全局窗口按发出时刻重放。即使排除本机的积分，本机的请求也参与确定首发时刻。
function replay(base, events, now, exclude) {
  const state = { plans: { total: base && { ...base } } };
  for (const e of events) {
    if (e.at > now) break;
    if (e.patch) plans.calibrate(state, 'total', e.patch, e.at);
    else {
      const q = plans.current(state, 'total', e.at, true);
      if (exclude !== e.source || exclude === undefined) {
        q.used5h += e.points; q.usedWeek += e.points;
      }
    }
  }
  const { jobs, ...view } = plans.current(state, 'total', now);
  return view;
}
function allocate(a, source, provider, { active = 0, waiting = false }, at) {
  const count = provider.maxJobsTotal;
  if (!count) return;
  a.members ||= {}; a.permits ||= [];
  // 老版本的 max 和 active 来自节点。换版后只保留控制面核算的在用数及未到期的授予。
  for (const [n, m] of Object.entries(a.members)) {
    if (m.max !== undefined || m.at + LEASE <= at || m.at > at ||
        (n.startsWith('node/') && !nodeAllowed(provider, n.slice(5)))) delete a.members[n];
  }
  a.members[source] = { at, active: Math.min(count, active), waiting };
  const names = Object.keys(a.members).sort();
  // 未到期的授予和实际仍在用的 run 都占名额。收紧分配时允许旧会话收尾。
  // 名额少于机器数时优先续现有会话，其次让有请求等位的机器接手。
  if (count < names.length) {
    const priority = n => a.members[n].active ? 2 : a.members[n].waiting ? 1 : 0;
    names.sort((x, y) => priority(y) - priority(x));
  }
  const occupied = names.filter(n => n !== source).reduce((sum, n) => sum + Math.max(a.members[n].active || 0,
    a.permits.filter(p => p?.source === n && p.until > at).length), 0);
  let slots = 0;
  for (let i = 0; i < count && slots < count - occupied; i++) {
    const permit = a.permits[i];
    if (names[i % names.length] !== source || permit && permit.source !== source && permit.until > at) continue;
    a.permits[i] = { source, until: at + LEASE }; slots++;
  }
  return slots;
}
// 只收控制面自己配置里有的套餐账号；plan.nodes 是可选名单，写了就只认名单里的节点。
const nodeAllowed = (provider, name) => !provider.plan.nodes || provider.plan.nodes.includes(name);
function policy(gatewayDir) {
  try {
    const raw = require('./gateway.js').privateText(path.join(gatewayDir, 'gateway.json'), 20 << 20);
    const { providers, groups } = require('./gateway-core.js').parseConfig(JSON.parse(raw));
    return { groups, byAccount: new Map(providers.filter(p => p.plan?.account).map(p => [p.plan.account, p])) };
  } catch { return { byAccount: new Map() }; }
}
function coordinator(dir, clock = Date.now, { gatewayDir = dir, demand = () => ({}) } = {}) {
  const file = path.join(dir, 'gateway-accounts.json');
  function exchange(name, input, authority = false) {
    const at = clock(), reply = [];
    validate(input, at);
    const { byAccount, groups } = policy(gatewayDir);
    const allowed = input.filter(r => {
      const provider = byAccount.get(r.account);
      return provider && (authority || nodeAllowed(provider, name));
    });
    if (!allowed.length) return { offline: true };
    // 使用内部键，不让节点名落在 Object.prototype 上。
    const source = (authority ? 'control/' : 'node/') + name;
    let ledger;
    try { ledger = JSON.parse(require('./gateway.js').privateText(file, MAX_LEDGER)); }
    catch (e) { if (e.code !== 'ENOENT') throw Error('套餐合账无法读取'); ledger = {}; }
    const cut = Math.max(0, at - WEEK * 2);
    for (const r of allowed) {
      const provider = byAccount.get(r.account);
      const a = ledger[r.account] ||= { sources: {}, events: [] };
      const key = source + '/' + r.epoch;
      for (const [k, c] of Object.entries(a.sources)) {
        if (c.at < cut) delete a.sources[k];
        else if (c.at === undefined) c.at = at;
      }
      if (!a.sources[key]) need(Object.keys(a.sources).filter(k => k.startsWith(source + '/')).length < MAX_EPOCHS);
      const cursor = a.sources[key] ||= { seq: 0 };
      cursor.at = at;
      if (r.after > cursor.seq) {
        cursor.seq = Math.max(cursor.seq, r.first - 1);
        if (r.after > cursor.seq) {
          reply.push({ account: r.account, epoch: r.epoch, replayAfter: cursor.seq });
          continue;
        }
      }
      for (const e of r.events) {
        if (e.seq <= cursor.seq) continue;
        need(e.seq === cursor.seq + 1);
        if ((!e.patch || authority) && e.at >= (a.cut || 0)) a.events.push({ ...e, at: Math.min(e.at, at), source });
        cursor.seq = e.seq;
      }
      // 升级前已写入的异常值不能污染其他节点的新快照。
      a.events = a.events.filter(e => validEvent(e) && e.at <= at && (!e.patch || e.source?.startsWith('control/')));
      if (a.base && (!totalPoints(a.base.used5h) || !totalPoints(a.base.usedWeek))) delete a.base;
      a.events.sort((x, y) => x.at - y.at);
      // 只留可能影响当前额度的明细。滚动周的锚点由压缩前缀继承。
      const end = a.events.findIndex(e => e.at >= cut);
      const expired = a.events.splice(0, end < 0 ? a.events.length : end);
      if (expired.length) a.base = replay(a.base, expired, cut);
      a.cut = cut;
      const total = replay(a.base, a.events, at);
      const other = replay(a.base, a.events, at, source);
      const activity = authority && gatewayDir === dir ? r : demand(name, provider.id, groups);
      const slots = allocate(a, source, provider, activity, at);
      need(totalPoints(total.used5h) && totalPoints(total.usedWeek) && totalPoints(other.used5h) && totalPoints(other.usedWeek));
      reply.push({ account: r.account, epoch: r.epoch, ack: cursor.seq, until: at + LEASE,
        other, local5h: Math.max(0, total.used5h - other.used5h), localWeek: Math.max(0, total.usedWeek - other.usedWeek),
        ...(slots !== undefined && { slots }) });
    }
    let rows = 0, own = 0;
    for (const a of Object.values(ledger)) {
      rows += a.events.length;
      for (const e of a.events) if (e.source === source) own++;
    }
    need(rows <= MAX_ROWS && (authority || own <= MAX_PER_NODE));
    const text = JSON.stringify(ledger);
    need(Buffer.byteLength(text) <= MAX_LEDGER);
    if (!writeText(file, text)) throw Error('套餐合账保存失败');
    return { accounts: reply };
  }
  return { exchange };
}
function receive(state, body, now) {
  if (body.offline === true) {
    for (const s of Object.values(state.planStreams || {})) delete s.remote;
    return;
  }
  need(Array.isArray(body.accounts) && body.accounts.length <= 128);
  const seen = new Set(), updates = [];
  for (const r of body.accounts) {
    need(typeof r?.account === 'string' && /^[a-f0-9]{64}$/.test(r.account) && !seen.has(r.account));
    seen.add(r.account);
    const s = state.planStreams?.[r.account];
    if (!s || s.epoch !== r.epoch) continue;
    if (r.replayAfter !== undefined) {
      need(integer(r.replayAfter) && r.replayAfter < s.ack && Array.isArray(s.archive));
      updates.push({ s, r });
      continue;
    }
    if (r.ack < (s.ack || 0)) continue;
    need(integer(r.ack) && r.ack <= s.seq && integer(r.until) && r.until <= now + LEASE + SKEW &&
      totalPoints(r.local5h) && totalPoints(r.localWeek) &&
      keys(r.other, [...patchFields, 'window5hStartAt','calibratedAt']) &&
      totalPoints(r.other.used5h) && totalPoints(r.other.usedWeek) &&
      totalPoints(r.other.used5h + r.local5h) && totalPoints(r.other.usedWeek + r.localWeek) &&
      ['window5hResetAt','window5hStartAt','weekResetAt','calibratedAt'].every(k => r.other[k] === null ||
        integer(r.other[k]) && r.other[k] <= now + 2 * WEEK + SKEW) &&
      (r.slots === undefined || integer(r.slots) && r.slots <= 1024));
    updates.push({ s, r });
  }
  for (const { s, r } of updates) {
    if (r.replayAfter !== undefined) {
      s.pending = s.archive.filter(e => e.seq > r.replayAfter).concat(s.pending);
      s.archive = s.archive.filter(e => e.seq <= r.replayAfter);
      s.ack = r.replayAfter; delete s.remote;
      continue;
    }
    s.ack = r.ack;
    // 控制面切换或从备份恢复时可重放近期增量。日常心跳只发送未确认尾部。
    s.archive ||= [];
    s.archive.push(...s.pending.filter(e => e.seq <= r.ack));
    const cut = s.archive.findIndex(e => e.at >= now - 2 * WEEK);
    if (cut !== 0) s.archive.splice(0, cut < 0 ? s.archive.length : cut);
    s.pending = s.pending.filter(e => e.seq > r.ack);
    s.remote = { until: r.until, slots: r.slots, base: { ...r.other,
      used5h: r.other.used5h + r.local5h, usedWeek: r.other.usedWeek + r.localWeek } };
  }
}
function effective(state, p, now) {
  const local = plans.current(state, p.id, now);
  const s = state.planStreams?.[p.plan.account];
  if (!s?.remote || s.remote.until <= now) return local;
  const q = { ...s.remote.base };
  // 已确认快照之后在本机发出的请求即时可见；跨窗迟回不能重开旧窗。
  const temp = { plans: { total: q } };
  for (const e of s.pending) {
    if (e.patch) { plans.calibrate(temp, 'total', e.patch, e.at); continue; }
    plans.current(temp, 'total', e.at, true);
    if (e.at >= q.window5hStartAt && e.at < q.window5hResetAt) q.used5h += e.points;
    if (e.at >= q.weekResetAt - WEEK && e.at < q.weekResetAt) q.usedWeek += e.points;
  }
  return { ...plans.current(temp, 'total', now), jobs: local.jobs, slots: s.remote.slots };
}
module.exports = { attach, accountId, record, report, validate, coordinator, receive, effective };
