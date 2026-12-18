'use strict';
const { capsOf } = require('./executor-caps.js');
// 止损用人民币。网关原价为元，直连价沿用 subs.json 的美元/百万 token，仅在这里折算。
const fs = require('node:fs');
const path = require('node:path');
const { monthKey, costOf, parseSubs } = require('./flow-month.js');
const { isFreeModel } = require('./flow-model.js');
const { privateText, usageRows } = require('./gateway.js');
const { parseConfig } = require('./gateway-core.js');

const BATCH = 10, MONTH = 300, USD_CNY = 7.2;
const gatewayDir = dir => process.env.VPSC_GATEWAY_DIR || dir;
const amount = x => Number.isFinite(x) && x >= 0;
function rates(dir, gw = gatewayDir(dir)) {
  let text, exchange = USD_CNY;
  try {
    text = fs.readFileSync(path.join(dir, 'flow', 'subs.json'), 'utf8').replace(/^\uFEFF/, '');
    const v = JSON.parse(text)?.usdCny;
    if (Number.isFinite(v) && v > 0) exchange = v;
  } catch { /* 用户没填或价目无效，直连没有价格就跳过 */ }
  const { prices } = parseSubs(text);
  const gateway = {}, unmetered = new Set();
  try {
    // 只读模型、费率和类别，不读 keyFile。套餐和分组路由不能给单一按量模型记成绩。
    const cfg = parseConfig(JSON.parse(privateText(path.join(gw, 'gateway.json'), 20 << 20)));
    for (const p of cfg.providers) {
      if (p.free || p.plan) { unmetered.add(p.id); continue; }
      if (p.kind !== 'openai') continue;
      for (const m of p.models) {
        const r = p.prices[m];
        if (amount(r?.input) && amount(r.output)) gateway['vpsc/' + p.id + '/' + m] = [r.input, r.output, r.cacheRead ?? 0, r.cacheWrite ?? 0];
      }
    }
  } catch { /* 没有可用的网关价目 */ }
  return { prices, exchange, gateway, unmetered };
}
function price(book, executor, model) {
  if (model.startsWith('vpsc/')) return book.gateway?.[model];
  const row = book.prices[executor + ':' + model] || book.prices[model];
  if (!Array.isArray(row)) return null;
  const [i, o, c = i] = row;
  return [i, o, c].map(v => v * book.exchange);
}
function estimate(job, rate, exchange = USD_CNY) {
  const { in: input = 0, out = 0, cached = 0, cacheWrite = 0 } = job.tok || {};
  // 直连有时只报实付美元，网关的实付则已经是人民币。未报用量的空壳不能按零元放行。
  const measured = job.model?.startsWith('vpsc/') || job.gateway ? job.gateway?.amount :
    amount(job.ledgerCost) ? job.ledgerCost * exchange : null;
  if (!rate || ![input, out, cached, cacheWrite].every(amount) || !(input || out || cached || cacheWrite))
    return amount(measured) && (measured > 0 || job.gateway?.requests > 0) ? measured : null;
  const tokens = input * rate[0] + out * rate[1] + cached * rate[2] + cacheWrite * (rate[3] ?? rate[0]);
  return Math.max(amount(measured) ? measured : 0, tokens / 1e6);
}

// 余额用已发生的普通按量费用 + 所有考试费用（取消和没判分也保留）。同一单的网关、用量及
// 止损检查点按 id 归并，避免重复扣费或在 Flow 记账完成前多派一单。
async function monthly({ dir, readUsage, freeProviders, book, charges, now, active, gw = gatewayDir(dir) }) {
  const month = monthKey(now);
  const runs = new Map(), gateways = new Set();
  let total = 0, unknown = false, earlier = 0;
  for (const r of usageRows(gw)) {
    if (!r.provider) continue;
    if (r.runId) gateways.add(r.runId);
    if (r.free || r.plan || r.planAccount || r.points != null || book.unmetered?.has(r.provider)) continue;
    const key = monthKey(r.t);
    if (key !== month) {
      // 同一个网关单可以跨北京月初。执行者回报和批次花费是累计值，月账按每个请求发生的月份算。
      if (active && r.runId === active && key < month && amount(r.amount)) earlier += r.amount;
      continue;
    }
    if (!amount(r.amount)) { unknown = true; continue; }
    if (!r.runId) total += r.amount;
    else runs.set(r.runId, (runs.get(r.runId) || 0) + r.amount);
  }
  for (const [id, value] of Object.entries(charges || {})) {
    if (value.month === month) runs.set(id, Math.max(runs.get(id) || 0, value.cost));
  }
  for (const r of await readUsage()) {
    if (!capsOf(r.executor).providerCredentials || !['job', 'code', 'chat'].includes(r.kind) || monthKey(r.t) !== month) continue;
    if (gateways.has(r.id) && !r.legacyTok || !r.segs?.length && isFreeModel(r.executor, r.model, freeProviders)) continue;
    if (r.exam && r.id !== active && runs.has(r.id)) continue; // 已按当时的价目结算
    const row = r.legacyTok ? { ...r, tok: r.legacyTok, segs: undefined, cost: undefined } : r;
    // 有些付费模型只回报 token，实付字段固定为零。不能让空金额盖住按量估算。
    const billable = row.cost === 0 ? { ...row, cost: undefined } : row;
    const usd = !billable.segs?.length && amount(billable.cost) ? billable.cost : costOf(billable, book.prices, billable.tok, freeProviders);
    if (amount(usd)) {
      const cny = usd * book.exchange;
      // 快单可能在第一次 30 秒检查前就已经写入 usage。当前单只归到 activeCost。
      if (r.exam && r.id) runs.set(r.id, Math.max(runs.get(r.id) || 0, cny));
      else total += cny;
    } else if (usd === null && !(r.exam && runs.has(r.id))) unknown = true;
  }
  const activeCost = runs.get(active) || 0;
  for (const [id, cost] of runs) if (id !== active) total += cost;
  return { total, activeCost, unknown, ...(earlier && { earlier }) };
}
function limit(spent, used) {
  if (spent >= BATCH - 1e-9) return '本批按量花费已达 10 元，停止重考';
  if (used >= MONTH - 1e-9) return '本月按量花费已达 300 元，停止按量重考';
  return '';
}
module.exports = { BATCH, MONTH, USD_CNY, rates, price, estimate, monthly, limit };
