'use strict';
// OpenCode 免费模型每日体检（VPS 与各执行节点共用）。
// 每天北京时间 4 点时段在独立空目录用一道小题测试免费模型，没过的记冷却 24 小时；
// 一个都没过多半是网络或体检本身的问题，不冷却。结果和冷却表按节点分开存，互不污染。
const bjt = require('./time.js');
const { readJson, writeJson } = require('./jsonfile.js');
const { isFreeModel } = require('./flow-model.js');
const { privateOutput, sanitizeError } = require('./flow-private-output.js');

const HOUR = 4;
const INTERVAL_MS = 20 * 3600e3;
const COOL_MS = 24 * 3600e3;
const MAX_MODELS = 12;
const PROBE_PROMPT = '用工具读当前目录的 probe.txt，只回复文件里的那个词，别的什么都不说';
const safeModel = id => typeof id === 'string' && /^[\w./:=-]{1,200}$/.test(id) && !id.startsWith('vpsc/') && !privateOutput(id);

function shouldRun(last, now = Date.now(), force = false) {
  if (force) return true;
  return bjt.hour(now) === HOUR && now - (last?.at || 0) >= INTERVAL_MS;
}

function probeArgs(modelId, standalone = false) {
  return ['run', ...(standalone ? ['--standalone'] : []), '--format', 'json', '--agent', 'plan', '-m', modelId, PROBE_PROMPT];
}

function cleanWhy(raw) {
  const s = sanitizeError(raw) || String(raw || '').replace(/\s+/g, ' ').trim();
  const safe = privateOutput(s) ? '' : s;
  return (safe || '没回对').slice(0, 160);
}

async function runFreeHealth({ list, probe, now = Date.now, force = false, last = {}, freeProviders, randomToken }) {
  const t = now();
  if (!shouldRun(last, t, force)) return null;
  const ids = (list || [])
    .map(m => typeof m === 'string' ? m : m?.id)
    .filter(id => safeModel(id) && isFreeModel('opencode', id, freeProviders))
    .slice(0, MAX_MODELS);
  const results = [];
  for (const id of ids) {
    const tok = randomToken ? randomToken(id) : 'pong-' + Math.random().toString(36).slice(2, 8);
    const t0 = now();
    let r;
    try { r = await probe(id, tok, probeArgs(id)); }
    catch (e) { r = { out: '', err: e.message }; }
    const ok = String(r?.out || '').includes(tok);
    const why = ok ? '' : cleanWhy(r?.err || r?.out || '没回对');
    results.push({ id, ok, secs: Math.max(0, Math.round((now() - t0) / 1000)), why });
  }
  const anyOk = results.some(x => x.ok);
  const until = now() + COOL_MS;
  const cooled = anyOk
    ? results.filter(x => !x.ok).map(x => ({ key: 'model:' + x.id, until, why: ('每日体检没过：' + x.why).slice(0, 160) }))
    : [];
  return { at: t, results, anyOk, cooled };
}

function sanitizeReport(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (!Number.isSafeInteger(raw.at) || raw.at < 0 || !Array.isArray(raw.results)) return null;
  const results = [];
  const seen = new Set();
  for (const item of raw.results.slice(0, MAX_MODELS)) {
    if (!item || typeof item !== 'object' || !safeModel(item.id) || seen.has(item.id)) continue;
    seen.add(item.id);
    const ok = Boolean(item.ok);
    const secs = Number.isSafeInteger(item.secs) && item.secs >= 0 ? item.secs : 0;
    const why = ok ? '' : cleanWhy(item.why || '没回对');
    results.push({ id: item.id, ok, secs, why });
  }
  return { at: raw.at, results };
}

function loadNodeTable(file) {
  const data = readJson(file, {});
  return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
}

function saveNodeReport(file, nodeName, report) {
  const clean = sanitizeReport(report);
  if (!clean) return null;
  const all = loadNodeTable(file);
  all[nodeName] = clean;
  writeJson(file, all);
  return clean;
}

function applyLocalCooldown(file, report, now = Date.now()) {
  const clean = sanitizeReport(report);
  if (!clean || !clean.results.some(x => x.ok)) return;
  const rows = Object.fromEntries(Object.entries(loadNodeTable(file)).filter(([, row]) => row?.until > now));
  const until = Math.max(now, clean.at) + COOL_MS;
  for (const r of clean.results) {
    const key = 'model:' + r.id;
    if (r.ok) {
      if (String(rows[key]?.why || '').startsWith('每日体检没过')) delete rows[key];
    } else {
      rows[key] = { until, why: ('每日体检没过：' + r.why).slice(0, 160) };
    }
  }
  writeJson(file, rows);
}

function updateNodeCooldowns(file, nodeName, report, now = Date.now()) {
  const clean = sanitizeReport(report);
  if (!clean || !clean.results.some(x => x.ok)) return;
  const all = loadNodeTable(file);
  const existing = all[nodeName] && typeof all[nodeName] === 'object' ? all[nodeName] : {};
  const rows = Object.fromEntries(Object.entries(existing).filter(([, row]) => row?.until > now));
  const until = Math.max(now, clean.at) + COOL_MS;
  for (const r of clean.results) {
    const key = 'model:' + r.id;
    if (r.ok) delete rows[key];
    else rows[key] = { until, why: ('每日体检没过：' + r.why).slice(0, 160) };
  }
  all[nodeName] = rows;
  writeJson(file, all);
}

function nodeCooldownsOf(file, nodeName, now = Date.now()) {
  const rows = loadNodeTable(file)[nodeName];
  if (!rows || typeof rows !== 'object') return {};
  return Object.fromEntries(Object.entries(rows).filter(([, row]) => row?.until > now));
}

function filterAvailableModels(file, nodeName, catalog, freeProviders, now = Date.now()) {
  if (!nodeName || !Array.isArray(catalog) || !catalog.length) return catalog;
  const cool = nodeCooldownsOf(file, nodeName, now);
  if (!Object.keys(cool).length) return catalog;
  return catalog.filter(m => !(isFreeModel('opencode', m.id, freeProviders) && cool['model:' + m.id]?.until > now));
}

module.exports = {
  HOUR, INTERVAL_MS, COOL_MS, MAX_MODELS, PROBE_PROMPT,
  shouldRun, probeArgs, runFreeHealth, sanitizeReport,
  loadNodeTable, saveNodeReport, applyLocalCooldown,
  updateNodeCooldowns, nodeCooldownsOf, filterAvailableModels,
};
