'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { writeJson } = require('./jsonfile.js');
const plans = require('./gateway-plan.js');

const LEASE = 90000, WEEK = 7 * 86400000, BATCH = 256;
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
  return providers.filter(p => p.plan?.account).map(p => {
    const account = p.plan.account, s = stream(state, account);
    return { account, epoch: s.epoch, after: s.ack || 0, first: s.archive?.[0]?.seq ?? s.pending[0]?.seq ?? s.seq + 1, events: s.pending.slice(0, BATCH), ...(p.maxJobsTotal && { maxJobsTotal: p.maxJobsTotal, active: activeJobs(p), waiting: state.slotDemand?.[p.id] > now }) };
  });
}
const nonnegative = n => typeof n === 'number' && Number.isFinite(n) && n >= 0;
const integer = n => Number.isSafeInteger(n) && n >= 0;
const keys = (obj, allowed) => obj && typeof obj === 'object' && !Array.isArray(obj) && Object.keys(obj).every(k => allowed.includes(k));
const need = b => { if (!b) throw Error('套餐同步字段无效'); };
const patchFields = ['used5h','usedWeek','window5hResetAt','weekResetAt'];
function validate(report) {
  need(Array.isArray(report) && report.length <= 128);
  const accounts = new Set();
  for (const r of report) {
    need(keys(r, ['account','epoch','events','maxJobsTotal','active','waiting','after','first']) && typeof r.account === 'string' && /^[a-f0-9]{64}$/.test(r.account) &&
      !accounts.has(r.account) && typeof r.epoch === 'string' && /^[a-f0-9-]{36}$/.test(r.epoch));
    accounts.add(r.account);
    need(r.after === undefined || integer(r.after) && integer(r.first) && r.first > 0 && r.first <= r.after + 1);
    need(r.maxJobsTotal === undefined || integer(r.maxJobsTotal) && r.maxJobsTotal > 0 && r.maxJobsTotal <= 1024);
    need(r.waiting === undefined || typeof r.waiting === 'boolean');
    need(r.active === undefined || integer(r.active));
    need(Array.isArray(r.events) && r.events.length <= BATCH);
    for (const e of r.events) {
      need(keys(e, ['seq','at','points','patch']) && integer(e.seq) && e.seq > 0 && integer(e.at));
      if (e.patch === undefined) need(nonnegative(e.points));
      else {
        need(e.points === undefined && keys(e.patch, patchFields) && Object.keys(e.patch).length);
        for (const [k, v] of Object.entries(e.patch)) need(nonnegative(v) && (!k.endsWith('ResetAt') || v > e.at));
      }
    }
  }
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
function allocate(a, source, r, at) {
  const { maxJobsTotal: max, active = 0, waiting = false } = r;
  if (!max) return;
  a.members ||= {}; a.permits ||= [];
  a.members[source] = { at, max, active, waiting };
  const names = Object.keys(a.members).filter(n => a.members[n].at + LEASE > at).sort();
  const count = Math.min(...names.map(n => a.members[n].max));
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
function coordinator(dir, clock = Date.now) {
  const file = path.join(dir, 'gateway-accounts.json');
  function exchange(name, input, authority = false) {
    validate(input);
    const at = clock(), reply = [];
    // 使用内部键，不让节点名落在 Object.prototype 上。
    const source = (authority ? 'control/' : 'node/') + name;
    let ledger;
    try { ledger = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (e) { if (e.code !== 'ENOENT') throw Error('套餐合账无法读取'); ledger = {}; }
    for (const r of input) {
      const a = ledger[r.account] ||= { sources: {}, events: [] };
      const cursor = a.sources[source + '/' + r.epoch] ||= { seq: 0 };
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
        if ((!e.patch || authority) && e.at >= (a.cut || 0)) a.events.push({ ...e, source });
        cursor.seq = e.seq;
      }
      a.events.sort((x, y) => x.at - y.at);
      // 只留可能影响当前额度的明细。滚动周的锚点由压缩前缀继承。
      const cut = Math.max(0, at - WEEK * 2);
      const end = a.events.findIndex(e => e.at >= cut);
      const expired = a.events.splice(0, end < 0 ? a.events.length : end);
      if (expired.length) a.base = replay(a.base, expired, cut);
      a.cut = cut;
      const total = replay(a.base, a.events, at);
      const other = replay(a.base, a.events, at, source);
      const slots = allocate(a, source, r, at);
      reply.push({ account: r.account, epoch: r.epoch, ack: cursor.seq, until: at + LEASE,
        other, local5h: total.used5h - other.used5h, localWeek: total.usedWeek - other.usedWeek,
        ...(slots !== undefined && { slots }) });
    }
    if (input.length && !writeJson(file, ledger)) throw Error('套餐合账保存失败');
    return { accounts: reply };
  }
  return { exchange };
}
function receive(state, body, now) {
  if (body.offline === true) {
    for (const s of Object.values(state.planStreams || {})) delete s.remote;
    return;
  }
  need(Array.isArray(body.accounts));
  for (const r of body.accounts) {
    const s = state.planStreams?.[r.account];
    if (!s || s.epoch !== r.epoch) continue;
    if (r.replayAfter !== undefined) {
      need(integer(r.replayAfter) && r.replayAfter < s.ack);
      s.pending = s.archive.filter(e => e.seq > r.replayAfter).concat(s.pending);
      s.archive = s.archive.filter(e => e.seq <= r.replayAfter);
      s.ack = r.replayAfter; delete s.remote;
      continue;
    }
    if (r.ack < (s.ack || 0)) continue;
    need(integer(r.ack) && r.ack <= s.seq && integer(r.until) && nonnegative(r.local5h) && nonnegative(r.localWeek) &&
      keys(r.other, [...patchFields, 'window5hStartAt','calibratedAt']) &&
      nonnegative(r.other.used5h) && nonnegative(r.other.usedWeek) &&
      ['window5hResetAt','window5hStartAt','weekResetAt','calibratedAt'].every(k => r.other[k] === null || integer(r.other[k])) &&
      (r.slots === undefined || integer(r.slots)));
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
