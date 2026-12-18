'use strict';
// 比较同执行者、同档、同批次、同版本考题。缺席、取消、换过题和判不了分的结果都不补零。
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { readJson, writeJson, logLines } = require('./jsonfile.js');
const levels = ['light', 'mid', 'heavy'];
const validModel = id => typeof id === 'string' && /^[\w.:/[\]=,-]{1,80}$/.test(id) && id !== 'auto';
const idOf = fields => createHash('sha256').update(JSON.stringify(fields)).digest('hex').slice(0, 24);

function target(auto, executor, level, defaults) {
  const top = level === 'heavy' && auto.top?.[executor]?.model;
  return { slot: top ? 'top' : 'tiers', from: top || auto.tiers?.[executor]?.[level] || defaults?.[level] || '' };
}
function valid(r) {
  return typeof r?.batch === 'string' && r.batch && r.commit && r.key && levels.includes(r.level) &&
    validModel(r.model) && typeof r.executor === 'string' && /^[a-z][a-z0-9-]{0,39}$/.test(r.executor) &&
    Number.isFinite(r.t) && ['f2p', 'f2pTotal', 'p2p', 'p2pTotal'].every(k => Number.isSafeInteger(r[k]) && r[k] >= 0) &&
    r.f2p <= r.f2pTotal && r.p2p <= r.p2pTotal && r.f2pTotal > 0 && !r.cancelled;
}
// 结果日志按结束时间追加。每组只保留最近三次重考，重复记录只算一次。
function remember(batches, key, r) {
  if (!batches.has(r.batch)) batches.set(r.batch, new Map());
  batches.get(r.batch).set(key, r);
  if (batches.size > 3) batches.delete(batches.keys().next().value);
}
function add(groups, r, trends) {
  if (!valid(r)) return;
  const name = r.executor + '|' + r.level;
  if (!groups.has(name)) groups.set(name, new Map());
  const models = groups.get(name);
  if (!models.has(r.model)) models.set(r.model, new Map());
  const key = r.commit + ':' + r.key;
  remember(models.get(r.model), key, r);
  if (trends) {
    const model = r.executor + '/' + r.model;
    if (!trends.has(model)) trends.set(model, new Map());
    remember(trends.get(model), r.level + ':' + key, r);
  }
}
function sameTotals(row, other) {
  return other && other.f2pTotal === row.f2pTotal && other.p2pTotal === row.p2pTotal;
}
// 同模型跨档合计。全量和快筛混跑时只比较三批都实际判过的同版本题。
function alertsFor(trends) {
  const alerts = [];
  for (const [model, batches] of trends) {
    if (batches.size !== 3) continue;
    const [first, second, latest] = batches.values();
    let a = 0, b = 0, current = 0, total = 0, pairs = 0;
    let cleanHistory = true, touched = false;
    for (const [key, r] of latest) {
      const x = first.get(key), y = second.get(key);
      if (!sameTotals(r, x) || !sameTotals(r, y)) continue;
      a += x.f2p; b += y.f2p; current += r.f2p; total += r.f2pTotal; pairs++;
      // 老日志缺少观测字段，不能据此断言历史上从未修改测试。
      cleanHistory &&= x.touchedTests === false && y.touchedTests === false;
      touched ||= r.touchedTests === true;
    }
    const best = Math.max(a, b);
    const dropped = total > 0 && (best - current) * 5 >= total;
    const newlyTouched = touched && cleanHistory;
    if (!dropped && !newlyTouched) continue;
    const score = dropped ? '修复用例通过数从前两批最好 ' + best + '/' + total + ' 降到 ' + current + '/' + total : '';
    const reason = [score, newlyTouched && '本批首次改动原有测试'].filter(Boolean).join('，');
    alerts.push('检测到 ' + model + ' 疑似降智或路由异常。近三批共有 ' + pairs + ' 道同版题，' + reason + '。');
  }
  return alerts;
}
function totals(rows) {
  const sum = { f2p: 0, f2pTotal: 0, p2p: 0, p2pTotal: 0, cost: 0, ms: 0 };
  for (const r of rows) {
    for (const k of ['f2p', 'f2pTotal', 'p2p', 'p2pTotal']) sum[k] += r[k];
    sum.ms += r.ms || 0;
    if (sum.cost !== null) sum.cost = Number.isFinite(r.cost) && r.cost >= 0 ? sum.cost + r.cost : null;
  }
  return sum;
}
function suggest(groups, auto, catalog, rejected = []) {
  const options = [];
  for (const { executor, models, defaults } of catalog) {
    for (const level of levels) {
      const { slot, from } = target(auto, executor, level, defaults);
      const scores = groups.get(executor + '|' + level), base = scores?.get(from);
      if (!base || !models.includes(from)) continue;
      for (const to of models) {
        const other = scores.get(to);
        if (!other || to === from) continue;
        const id = idOf([executor, slot, level, from, to]);
        if (rejected.includes(id)) continue;
        const old = [], next = [], paired = new Set();
        for (const [batch, tests] of base) for (const [k, r] of tests) {
          const candidate = other.get(batch)?.get(k);
          if (!sameTotals(r, candidate)) continue;
          old.push(r); next.push(candidate); paired.add(batch);
        }
        if (!old.length) continue;
        const a = totals(old), b = totals(next);
        if (b.f2p < a.f2p || b.p2p > a.p2p) continue;
        const cheaper = a.cost !== null && b.cost !== null && a.cost - b.cost > 1e-9;
        const better = (b.f2p - a.f2p) * 10 >= a.f2pTotal || b.p2p < a.p2p;
        if (!cheaper && !better) continue;
        options.push({ id, executor, slot, level, from, to, batches: paired.size, pairs: old.length, old: a, next: b,
          reason: better ? '成绩明显更好' : '成绩不差且花费更低' });
      }
    }
  }
  return options.sort((x, y) => (y.next.f2p - y.old.f2p) / y.old.f2pTotal - (x.next.f2p - x.old.f2p) / x.old.f2pTotal ||
    (y.old.p2p - y.next.p2p) - (x.old.p2p - x.next.p2p) || y.pairs - x.pairs ||
    (y.old.cost - y.next.cost) - (x.old.cost - x.next.cost))[0] || null;
}

function advice({ dir, getCfg, saveCfg, now = Date.now }) {
  const results = path.join(dir, 'results.jsonl'), backupDir = path.join(dir, 'backups');
  async function review(catalog) {
    const groups = new Map(), trends = new Map();
    for await (const line of logLines(results)) {
      if (!line) continue;
      try { add(groups, JSON.parse(line), trends); } catch { /* 掉电留下的半行不作证据 */ }
    }
    const cfg = getCfg();
    return { advice: suggest(groups, cfg.autoModel || {}, catalog, cfg.exam?.dismissed), alerts: alertsFor(trends) };
  }
  const propose = async catalog => (await review(catalog)).advice;
  function backup() {
    const cfg = getCfg(), token = cfg.exam?.rollback;
    if (!/^[a-f0-9-]{36}$/.test(token)) return null;
    const b = readJson(path.join(backupDir, token + '.json'));
    if (!b || b.token !== token) return null;
    const current = target(cfg.autoModel || {}, b.executor, b.level);
    return current.slot === b.slot && current.from === b.to ? b : null;
  }
  function undo(token) {
    const b = backup();
    if (!b || token !== b.token) throw Error('选模型表已变化，不能覆盖后来的设置');
    const cfg = getCfg(), auto = structuredClone(cfg.autoModel);
    const { executor: ex, level, slot, previous } = b;
    const row = auto[slot][ex];
    if (slot === 'top') row.model = previous.top[ex].model;
    else {
      const prior = previous?.tiers?.[ex];
      if (prior && Object.hasOwn(prior, level)) row[level] = prior[level];
      else delete row[level];
      if (!prior && !Object.keys(row).length) delete auto.tiers[ex];
      if (!previous?.tiers && !Object.keys(auto.tiers).length) delete auto.tiers;
    }
    const exam = { ...cfg.exam };
    if (b.earlier) exam.rollback = b.earlier;
    else delete exam.rollback;
    saveCfg({ exam, autoModel: !previous && !Object.keys(auto).length ? undefined : auto });
  }
  function decide(action, id, item, catalog) {
    if (action === 'undo') return undo(id);
    if (!item || item.id !== id) throw Error('这条建议已失效，请刷新');
    const { executor: ex, level, slot, from, to } = item;
    const cfg = getCfg(), exam = { ...cfg.exam }, auto = structuredClone(cfg.autoModel || {});
    if (exam.dismissed?.includes(id)) throw Error('这条建议已失效，请刷新');
    const src = catalog.find(x => x.executor === ex);
    const cur = target(auto, ex, level, src?.defaults);
    if (!src?.models.includes(from) || !src.models.includes(to) || !validModel(to) || cur.slot !== slot || cur.from !== from)
      throw Error('选模型表已变化，请刷新');
    if (action === 'dismiss') {
      exam.dismissed = [...new Set([...(exam.dismissed || []), id])];
      return saveCfg({ exam });
    }
    if (action !== 'agree') throw Error('不支持的建议操作');
    const token = randomUUID();
    fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    const snapshot = { token, t: now(), executor: ex, slot, level, from, to, previous: cfg.autoModel || null,
      earlier: backup()?.token };
    if (!writeJson(path.join(backupDir, token + '.json'), snapshot, 2, { durable: true })) throw Error('选模型表存底失败，未修改');
    if (slot === 'top') auto.top[ex].model = to;
    else ((auto.tiers ||= {})[ex] ||= {})[level] = to;
    saveCfg({ autoModel: auto, exam: { ...exam, rollback: token } });
  }
  function rollback() {
    const b = backup();
    return b && { id: b.token, executor: b.executor, slot: b.slot, level: b.level, from: b.from, to: b.to };
  }
  return { review, propose, decide, rollback };
}
module.exports = { advice, validModel, levels, target, add, suggest };
