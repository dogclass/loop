'use strict';
const { bj } = require('./time.js');

const WINDOW = 5 * 3600000, WEEK = 7 * 86400000;
const nonnegative = n => Number.isFinite(n) && n >= 0;
function number(n, fallback) {
  if (n === undefined && fallback !== undefined) return fallback;
  if (!nonnegative(n)) throw Error();
  return n;
}
function parsePlan(plan, models) {
  if (plan === undefined) return;
  if (!plan || typeof plan.unit !== 'string' || !plan.unit || !plan.rate) throw Error();
  const rate = Object.fromEntries(models.map(m => {
    const r = plan.rate[m];
    return [m, { input: number(r?.input), output: number(r?.output), cacheRead: number(r?.cacheRead) }];
  }));
  return { unit: plan.unit, rate, window5h: number(plan.window5h), weekly: number(plan.weekly),
    perJob: number(plan.perJob, 800), offPeakMult: number(plan.offPeakMult, 1) };
}
function parsePeak(peak) {
  if (peak === undefined) return;
  if (!Array.isArray(peak?.days) || !peak.days.every(n => Number.isInteger(n) && n >= 1 && n <= 7) ||
      !Array.isArray(peak.hours) || !peak.hours.every(h => Array.isArray(h) && h.length === 2 &&
        h.every(Number.isInteger) && h[0] >= 0 && h[0] < h[1] && h[1] <= 24) ||
      (peak.avoid !== undefined && typeof peak.avoid !== 'boolean')) throw Error();
  return { days: peak.days, hours: peak.hours, avoid: peak.avoid === true, mult: number(peak.mult, 1) };
}
function isPeak(peak, at) {
  if (!peak) return false;
  const d = bj(at), hour = d.getUTCHours();
  return peak.days.includes(d.getUTCDay() || 7) && peak.hours.some(([from, to]) => hour >= from && hour < to);
}
function nextOffPeak(peaks, now) {
  const high = at => peaks.some(peak => isPeak(peak, at));
  if (!high(now)) return now;
  const hour = 3600000, start = Math.floor(now / hour) * hour;
  for (let step = 1; step <= 8 * 24; step++) {
    const at = start + step * hour;
    if (!high(at)) return at;
  }
  return null;
}
function points(usage, rate, multiplier) {
  return ((usage.input + usage.cacheWrite) * rate.input + usage.cacheRead * rate.cacheRead + usage.output * rate.output) / 10000 * multiplier;
}
// 控制台抄来的无时区日期按北京解析；API 也接受带时区 ISO 和毫秒时间戳。
function timestamp(value) {
  if (nonnegative(value)) return value;
  if (typeof value !== 'string') return NaN;
  if (/^\d{4}-\d\d-\d\d[ T]\d\d:\d\d(:\d\d)?$/.test(value)) return Date.parse(value.replace(' ', 'T') + '+08:00');
  if (/(?:Z|[+-]\d\d:\d\d)$/i.test(value)) return Date.parse(value);
  return NaN;
}
function quotaReset(value, headers, sample = '') {
  const err = value?.error;
  const inMessage = /(?:重置(?:时间|时刻)?|reset(?:s| time)?(?: at)?)\s*[：:=]?\s*(\d{4}-\d\d-\d\d[ T]\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)?)/i;
  const raw = err?.reset_at ?? err?.resetAt ?? value?.reset_at ?? value?.resetAt ??
    headers['x-ratelimit-reset'] ?? sample.match(inMessage)?.[1];
  if (/^\d{10,13}$/.test(raw)) return Number(raw) * (String(raw).length === 10 ? 1000 : 1);
  return timestamp(raw);
}
function current(state, id, now, open = false) {
  state.plans ||= {};
  const q = state.plans[id] ||= { used5h: 0, usedWeek: 0, window5hStartAt: null, window5hResetAt: null,
    weekResetAt: null, calibratedAt: null, jobs: {} };
  if (q.window5hResetAt !== null && now >= q.window5hResetAt) {
    q.used5h = 0; q.window5hStartAt = null; q.window5hResetAt = null;
  }
  if (q.weekResetAt !== null && now >= q.weekResetAt) {
    q.usedWeek = 0;
    q.weekResetAt += (1 + Math.floor((now - q.weekResetAt) / WEEK)) * WEEK;
  }
  if (open && q.window5hResetAt === null) {
    q.window5hStartAt = now; q.window5hResetAt = now + WINDOW;
  }
  if (open && q.weekResetAt === null) q.weekResetAt = now + WEEK;
  return q;
}
function calibrate(state, id, body, now) {
  const patch = {};
  for (const [key, value] of Object.entries(body)) {
    if (key === 'used5h' || key === 'usedWeek') patch[key] = number(value);
    else if (key === 'weekResetAt' || key === 'window5hResetAt') {
      const at = timestamp(value);
      if (!(at > now) || !Number.isFinite(new Date(at).getTime())) throw Error();
      patch[key] = at;
    } else throw Error();
  }
  if (!Object.keys(patch).length) throw Error();
  const q = current(state, id, now);
  if (patch.used5h !== undefined || patch.window5hResetAt !== undefined) {
    patch.window5hResetAt ??= q.window5hResetAt ?? now + WINDOW;
    patch.window5hStartAt = patch.window5hResetAt - WINDOW;
  }
  if (patch.usedWeek !== undefined) patch.weekResetAt ??= q.weekResetAt ?? now + WEEK;
  Object.assign(q, patch, { calibratedAt: now });
}
// JSONL 是记账提交点。窗口创建和校准先落盘；明细只叠加到发请求所属的窗口。
function applyRow(state, row, job) {
  if (!(row.planSeq > (state.planSeq || 0))) return;
  const q = state.plans?.[row.provider] || current(state, row.provider, row.sentAt, true);
  if (q.window5hResetAt !== null && row.sentAt >= q.window5hStartAt && row.sentAt < q.window5hResetAt) q.used5h += row.points;
  if (row.sentAt >= q.weekResetAt - WEEK && row.sentAt < q.weekResetAt) q.usedWeek += row.points;
  q.jobs[job] = (q.jobs[job] || 0) + row.points;
  if (row.planAccount) require('./gateway-sync.js').record(state, row.planAccount, { at: row.sentAt, points: row.points });
  state.planSeq = row.planSeq;
}
function view(q, plan) {
  const { used5h, usedWeek, window5hStartAt, window5hResetAt, weekResetAt, calibratedAt } = q;
  return { unit: plan.unit, window5h: plan.window5h, weekly: plan.weekly,
    used5h, usedWeek, window5hStartAt, window5hResetAt, weekResetAt, calibratedAt };
}
module.exports = { number, parsePlan, parsePeak, isPeak, nextOffPeak, points, quotaReset, current, calibrate, applyRow, view };
