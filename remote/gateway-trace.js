'use strict';
const path = require('node:path');
const { writeJson, readJson } = require('./jsonfile.js');
const { privateOutput } = require('./flow-private-output.js');
const { cacheStats } = require('./gateway-core.js');

const limit = 200;
const kinds = ['rate','upstream','timeout','auth','client','budget','cancel','other'];
const numbers = ['t','status','elapsedMs','attempts','switches','input','output','cacheRead','cacheWrite'];
const nullable = ['ttfbMs','amount','points'];
const names = ['provider','model','group'];
const fields = [...numbers, ...nullable, ...names, 'errKind', 'peak', 'cacheHitRate', 'cacheClamped'];
const nonnegative = n => Number.isFinite(n) && n >= 0;
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const only = (v, keys) => object(v) && Object.keys(v).every(k => keys.includes(k));
const provider = /^[\w.-]{1,100}$/;
const model = /^[\w./:=,-]{1,150}$/;
const cacheTotals = rows => rows.reduce((sum, row) => cacheStats(row, sum), cacheStats());
function label(k, v) {
  if (k === 'group') return ['light','mid','heavy'].includes(v);
  return typeof v === 'string' && (k === 'provider' ? provider : model).test(v) && !v.includes('://') && !privateOutput(v);
}

function timeline(records, runId) {
  const rows = [];
  for (const r of records) {
    if (r.runId == null || String(r.runId) !== runId) continue;
    const row = {};
    for (const k of numbers) row[k] = nonnegative(r[k]) ? r[k] : 0;
    for (const k of nullable) row[k] = nonnegative(r[k]) ? r[k] : null;
    for (const k of names) row[k] = label(k, r[k]) ? r[k] : null;
    row.cacheHitRate = cacheStats(row).cacheHitRate;
    row.errKind = kinds.includes(r.errKind) ? r.errKind : null;
    if (typeof r.peak === 'boolean') row.peak = r.peak;
    if (r.cacheClamped === true && row.cacheRead > 0) row.cacheClamped = true;
    rows.push(row);
  }
  rows.sort((a,b) => a.t - b.t);
  const summary = { requests: rows.length, errors: {}, ttfbP50: null, ttfbMax: null, slowest: null,
    busyMs: 0, firstAt: rows[0]?.t ?? null, lastAt: null, ...cacheStats() };
  const latencies = [];
  for (const [i,r] of rows.entries()) {
    Object.assign(summary, cacheStats(r, summary));
    if (r.cacheClamped) summary.cacheClamped = true;
    if (r.errKind) summary.errors[r.errKind] = (summary.errors[r.errKind] || 0) + 1;
    if (r.ttfbMs !== null) latencies.push(r.ttfbMs);
    if (summary.slowest === null || r.elapsedMs > rows[summary.slowest].elapsedMs) summary.slowest = i;
    const end = r.t + r.elapsedMs;
    summary.busyMs += Math.max(0, end - Math.max(summary.lastAt ?? r.t, r.t));
    summary.lastAt = Math.max(summary.lastAt ?? end, end);
  }
  if (latencies.length) {
    latencies.sort((a,b) => a - b);
    summary.ttfbP50 = latencies[Math.ceil(latencies.length / 2) - 1];
    summary.ttfbMax = latencies.at(-1);
  }
  return rows.length > limit ? { rows: rows.slice(-limit), summary, truncated: true, total: rows.length } : { rows, summary };
}

// 网关、节点和磁盘边界共用同一白名单，包括 summary 的所有嵌套字段。
function valid(trace) {
  if (!only(trace, ['rows','summary','truncated','total']) || !Array.isArray(trace.rows) || trace.rows.length > limit) return false;
  const s = trace.summary;
  if (!only(s, ['requests','errors','busyMs','firstAt','lastAt','ttfbP50','ttfbMax','slowest','inputTotal','cacheRead','cacheHitRate','cacheClamped']) ||
      !Number.isSafeInteger(s.requests) || !nonnegative(s.busyMs) || !only(s.errors, kinds) ||
      !Object.values(s.errors).every(n => Number.isSafeInteger(n) && n >= 0) ||
      !['firstAt','lastAt','ttfbP50','ttfbMax','slowest'].every(k => s[k] === null || nonnegative(s[k])) ||
      (Object.hasOwn(s, 'cacheClamped') && s.cacheClamped !== true)) return false;
  // 旧时间线没有这三列。节点只传数字，模型名仍只走原有的逐行校验。
  const hasCache = ['inputTotal','cacheRead','cacheHitRate'].some(k => Object.hasOwn(s, k));
  if (!hasCache && Object.hasOwn(s, 'cacheClamped')) return false;
  if (hasCache &&
      (!nonnegative(s.inputTotal) || !nonnegative(s.cacheRead) || s.cacheRead > s.inputTotal ||
       s.cacheHitRate !== (s.inputTotal ? s.cacheRead / s.inputTotal : null))) return false;
  if (s.requests > limit) {
    if (trace.truncated !== true || trace.total !== s.requests || trace.rows.length !== limit) return false;
  } else if (trace.rows.length !== s.requests || (trace.truncated !== undefined && trace.truncated !== false) ||
      (trace.total !== undefined && trace.total !== s.requests)) return false;
  const ok = trace.rows.every(r => only(r, fields) && numbers.every(k => nonnegative(r[k])) &&
    (!Object.hasOwn(r, 'cacheHitRate') || r.cacheHitRate === cacheStats(r).cacheHitRate) &&
    nullable.every(k => (k === 'points' && r[k] === undefined) || r[k] === null || nonnegative(r[k])) && names.every(k => r[k] === null || label(k, r[k])) &&
    (r.errKind === null || kinds.includes(r.errKind)) && (r.peak == null || typeof r.peak === 'boolean') &&
    (!Object.hasOwn(r, 'cacheClamped') || (hasCache && r.cacheClamped === true && r.cacheRead > 0)));
  if (!ok || !hasCache) return ok;
  const clamped = trace.rows.some(r => r.cacheClamped === true);
  if (clamped && s.cacheClamped !== true) return false;
  if (!trace.truncated && Boolean(s.cacheClamped) !== clamped) return false;
  const visible = cacheTotals(trace.rows);
  if (!trace.truncated) return s.inputTotal === visible.inputTotal && s.cacheRead === visible.cacheRead;
  return s.cacheRead >= visible.cacheRead && s.inputTotal - s.cacheRead >= visible.inputTotal - visible.cacheRead;
}

const file = (dir, id) => path.join(dir, 'flow', id + '.trace.json');
function store(dir, id, trace) {
  if (!valid(trace) || !writeJson(file(dir, id), trace)) throw Error('请求时间线保存失败');
}
function read(dir, id) {
  const trace = readJson(file(dir, id), null);
  if (!valid(trace)) return;
  // 旧文件只在读出时补算。截断的旧记录缺了早期输入，不能拿最后 200 条当作整单。
  for (const row of trace.rows) if (!Object.hasOwn(row, 'cacheHitRate')) row.cacheHitRate = cacheStats(row).cacheHitRate;
  if (!trace.truncated && !Object.hasOwn(trace.summary, 'inputTotal')) Object.assign(trace.summary, cacheTotals(trace.rows));
  return trace;
}
module.exports = { timeline, valid, store, read, file };
