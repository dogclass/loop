'use strict';
// 成本月账：把 flow/usage.jsonl 的记录按北京时间分月汇总，按价目估花费。
// 全是估算（订阅账号实际不按 token 扣钱），不去各家后台抓账单。查不到价的模型记「未知」，绝不当 0。
const { claudeCost } = require('./ai.js');
const { isFreeModel } = require('./flow-model.js');
const { capsOf } = require('./executor-caps.js');

const TZ = 8 * 3600e3;
const HINT = '订阅费还没填：在 VPS 的 ~/.config/vpsc/flow/subs.json 写 {"currency":"¥","subs":{"Codex 团队版":200}}'
  + '（模型价目可另加 "prices":{"模型名":[输入,输出,缓存读]}，美元 / 百万 token）';
const isNum = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;

// txt = subs.json 的内容；没有文件传 null
function parseSubs(txt) {
  const empty = { currency: '', items: [], total: 0, prices: {}, hint: HINT };
  if (txt == null) return empty;
  let o;
  try { o = JSON.parse(String(txt).replace(/^﻿/, '')); } catch { o = null; }
  if (!o || typeof o !== 'object') return { ...empty, hint: 'subs.json 读不懂（JSON 格式不对），订阅费和自填价目这次都没算' };
  let bad = 0;
  const items = [], prices = {};
  for (const [k, v] of Object.entries(o.subs || {})) { if (isNum(v)) items.push([k, v]); else bad++; }
  for (const [k, v] of Object.entries(o.prices || {})) {
    if (Array.isArray(v) && isNum(v[0]) && isNum(v[1]) && (v[2] === undefined || isNum(v[2]))) prices[k] = v; else bad++;
  }
  const hint = bad ? `subs.json 里有 ${bad} 项格式不对，没算` : items.length ? '' : HINT;
  return { currency: String(o.currency || ''), items, total: items.reduce((s, x) => s + x[1], 0), prices, hint };
}

// 一条记录的估算花费（美元）。null = 价目未知；undefined = 执行者没报用量
function costOf(r, prices = {}, tok = r.tok, freeProviders) {
  if (r.segs?.length) {
    // 只用了一个模型：执行者报的实付（V4 Pro、Claude 等）比按价目估准，照旧优先。
    // 换过模型就按段估：OpenCode 付费 Flash 不报金额、免费模型报 0，实报总额会漏掉付费那段。
    const reported = r.ledgerCost ?? r.cost;
    if (isNum(reported) && r.segs.every(s => s.model === r.model)) return reported;
    let total;
    for (const s of r.segs) {
      const { in: input, out, cache } = s.tok;
      if (!(input || out || cache)) continue;
      const usd = isFreeModel(r.executor, s.model, freeProviders) ? 0 :
        costOf({ executor: r.executor, model: s.model, tok: { in: input, out, cached: cache } }, prices);
      if (usd === null) return null;
      total = (total || 0) + usd;
    }
    return total;
  }
  if (r.kind === 'chat' && r.cost > 0) return r.cost; // Claude 自己报的
  if (!tok || !(tok.in || tok.out || tok.cached)) return undefined;
  const cached = tok.cached || 0, out = tok.out || 0;
  // Codex（OpenAI 口径）的输入里已经含缓存命中；Claude / OpenCode 是分开报的
  const fresh = r.executor === 'codex' ? Math.max(0, (tok.in || 0) - cached) : tok.in || 0;
  const key = [`${r.executor}:${r.model || '默认'}`, r.model].find((k) => k && Object.hasOwn(prices, k));
  if (key) { const [i, o, cr = i] = prices[key]; return (fresh * i + cached * cr + out * o) / 1e6; }
  return claudeCost({ model: r.model, in: fresh, out, cr: cached, cw5: 0, cw1: 0 });
}

// 这一单里有多少是返工花掉的
function reworkOf(r, prices, freeProviders) {
  const all = (r.tok && (r.tok.in || 0) + (r.tok.out || 0)) || 0;
  const usd = costOf(r, prices, r.tok, freeProviders);
  const part = (frac, split) => ({ tok: all * frac, usd: typeof usd === 'number' ? usd * frac : 0, split });
  if (r.parent || r.arw) return part(1);
  if (!(r.rounds > 1)) return null;
  if (r.segs?.length) {
    const first = r.segs.filter(s => s.round === 1);
    const tokens = first.reduce((n, s) => n + s.tok.in + s.tok.out, 0);
    const u1 = first.length ? costOf({ executor: r.executor, segs: first }, prices, undefined, freeProviders) : 0;
    return { tok: all - tokens, usd: typeof usd === 'number' ? Math.max(0, usd - (u1 || 0)) : 0 };
  }
  if (!r.tok1) return part((r.rounds - 1) / r.rounds, true); // 旧记录没记首轮用量，按轮数均摊
  const first = (r.tok1.in || 0) + (r.tok1.out || 0), u1 = costOf(r, prices, r.tok1);
  return { tok: Math.max(0, all - first), usd: typeof usd === 'number' ? Math.max(0, usd - (u1 || 0)) : 0 };
}

// 几条记录合起来花了多少（周报用）
function spend(recs, prices, freeProviders) {
  const s = { usd: 0, priced: 0, unknown: 0, nousage: 0 };
  for (const r of recs) {
    const c = costOf(r, prices, r.tok, freeProviders);
    if (c === undefined) s.nousage++; else if (c === null) s.unknown++; else { s.usd += c; s.priced++; }
  }
  return s;
}
const usdText = (n) => '$' + (n >= 100 ? n.toFixed(0) : n >= 0.01 || n === 0 ? n.toFixed(2) : n.toFixed(4));
// 币种（D24 / 12-16 第 12 条）：网关按人民币计价（s.cny），其余按 API 标价估成美元（s.usd）。分开累计、分开写「$x + ¥y」，
// 不按汇率折算；只有一种时只写那种
const moneyText = (usd, cny) => [usd > 1e-9 || !(cny > 1e-9) ? usdText(Math.max(0, usd || 0)) : '', cny > 1e-9 ? '¥' + usdText(cny).slice(1) : ''].filter(Boolean).join(' + ');
function missText(s) {
  const miss = [s.unknown ? `${s.unknown} 条价目未知` : '', s.nousage ? `${s.nousage} 条没报用量` : ''].filter(Boolean).join('、');
  return miss ? `（${miss}，没算在内）` : '';
}
function spendText(s) {
  if (!s || !(s.priced + s.unknown + s.nousage)) return '';
  return (s.priced ? `估算花费 ${moneyText(s.usd, s.cny)}` : '花费估不出') + missText(s);
}

// 一单可多次用到同一模型。组内保留各段供 costOf 计价，每个模型只出一条。
function modelRows(r) {
  if (!r.segs?.length || r.segs.every(s => s.model === r.model)) return [r];
  const by = new Map();
  for (const s of r.segs) {
    if (!by.has(s.model)) by.set(s.model, { ...r, model: s.model, cost: undefined, ledgerCost: undefined, segs: [], tok: { in: 0, out: 0, cached: 0 } });
    const part = by.get(s.model);
    part.segs.push(s);
    part.tok.in += s.tok.in || 0; part.tok.out += s.tok.out || 0; part.tok.cached += s.tok.cache || 0;
  }
  return [...by.values()];
}

const monthKey = (t) => new Date(t + TZ).toISOString().slice(0, 7);
// 最近 n 个月，新的在前。记录算在它结束的那个月（记录时间就是结束时间）
// gateway（可空，和周报同一口径）：runs = 单号 → 这单网关实付 { amount, priced, unknown }（人民币）；
// byMonth = 月份 → 这个月网关请求合计（按请求发生的月入账）。走网关的单不再按价目估一遍美元，只算回退前直连那段（legacyTok）
const legacyOf = (r) => ({ ...r, tok: r.legacyTok, segs: r.segs?.filter((s) => !s.model.startsWith('vpsc/')) });
function monthly(all, { now = Date.now(), months = 3, prices = {}, names = {}, freeProviders, gateway } = {}) {
  const d = new Date(now + TZ);
  const out = [];
  const gwRuns = gateway?.runs || new Map(), gwMonth = gateway?.byMonth || new Map();
  for (let i = 0; i < months; i++) {
    const key = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - i, 1)).toISOString().slice(0, 7);
    const recs = all.filter((r) => (r.kind === 'job' || r.kind === 'chat') && monthKey(r.t) === key);
    if (!recs.length && !gwMonth.has(key)) continue;
    const by = new Map(), priced = []; // priced：按价目估美元的记录（网关单换成回退前那段，没有就不估）
    let jobs = 0, chats = 0, jobUsd = 0, jobCny = 0, jobPriced = 0, jobUnknown = 0, jobTok = 0, reTok = 0, reUsd = 0, reN = 0, split = 0;
    const row = (r, part) => {
      const id = `${r.executor}|${part.model || ''}`;
      if (!by.has(id)) by.set(id, { executor: r.executor || '?', name: names[r.executor] || r.executor || '?', model: part.model || '', unit: r.kind === 'chat' ? '轮' : '单', recs: [], in: 0, out: 0, n: 0, cny: 0 });
      return by.get(id);
    };
    for (const r of recs) {
      if (r.exam && !capsOf(r.executor).providerCredentials) continue;
      const last = r.segs?.at(-1)?.model ?? r.model;
      const gw = r.kind === 'job' ? gwRuns.get(r.id) : undefined;
      const fr = !gw ? r : r.legacyTok ? legacyOf(r) : null;
      if (fr) priced.push(fr);
      // 考试只计入本月总花费，不改变普通模型行、派单数、单均成本和返工率。
      if (r.exam) continue;
      for (const part of modelRows(r)) {
        const x = row(r, part);
        if (!gw) x.recs.push(part);
        if (part.model === last) { x.n++; if (gw) x.cny += gw.amount; }
        if (part.tok) { x.in += part.tok.in || 0; x.out += part.tok.out || 0; }
      }
      if (gw && fr) for (const part of modelRows(fr)) row(r, part).recs.push(part);
      if (r.kind === 'chat') { chats++; continue; }
      jobs++;
      let usd = 0, ok = false, bad = false;
      if (fr) { const c = costOf(fr, prices, fr.tok, freeProviders); if (typeof c === 'number') { usd = c; ok = true; } else if (c === null) bad = true; }
      if (gw) { if (gw.priced) ok = true; if (gw.unknown) bad = true; }
      if (ok && !bad) { jobUsd += usd; jobCny += gw?.amount || 0; jobPriced++; } else if (bad) jobUnknown++;
      if (r.tok) jobTok += (r.tok.in || 0) + (r.tok.out || 0);
      const re = reworkOf(r, prices, freeProviders);
      if (re && gw) re.usd = 0; // 网关单的钱是人民币，不往美元返工占比里算
      if (re) { reN++; reTok += re.tok; reUsd += re.usd; if (re.split) split++; }
    }
    const rows = [...by.values()].map(({ recs: rs, cny, ...x }) => {
      const s = spend(rs, prices, freeProviders);
      return { ...x, usd: s.priced ? s.usd : null, ...(cny > 0 && { cny }), unknown: s.unknown, nousage: s.nousage };
    }).sort((a, b) => b.n - a.n);
    const total = spend(priced, prices, freeProviders), g = gwMonth.get(key);
    if (g) { total.cny = g.amount; total.priced += g.priced; total.unknown += g.unknown; }
    out.push({
      key, partial: i === 0, rows, jobs, chats, total,
      perJobUsd: jobPriced ? jobUsd / jobPriced : null, ...(jobCny > 0 && { perJobCny: jobCny / jobPriced }), perJobN: jobPriced,
      rework: { n: reN, split, tokPct: jobTok ? Math.round((reTok / jobTok) * 100) : null, usdPct: jobUsd && !jobUnknown ? Math.round((reUsd / jobUsd) * 100) : null },
    });
  }
  return out;
}

const fmtTok = (n) => (n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'k' : String(Math.round(n)));
function monthText(m, subs) {
  const L = [`${m.key}${m.partial ? '（还没过完）' : ''}：${spendText(m.total)}`, `派单 ${m.jobs} 单${m.chats ? `、对话 ${m.chats} 轮` : ''}`];
  if (m.perJobUsd !== null) L.push(`每单估算 ${moneyText(m.perJobUsd, m.perJobCny)}` +(m.perJobN < m.jobs ? `（只算查得到价的 ${m.perJobN} 单）` : ''));
  if (m.jobs) {
    const re = m.rework;
    L.push(`返工 ${re.n} 单` + (re.tokPct !== null ? `，占派单 token ${re.tokPct}%` : '') + (re.usdPct !== null ? `、花费 ${re.usdPct}%` : '') + (re.split ? `（${re.split} 单按轮数均摊）` : ''));
  }
  if (subs && subs.items.length) L.push(`订阅费 ${subs.currency}${subs.total}（现在填的数）` + (m.jobs ? `，摊到每单 ${subs.currency}${(subs.total / m.jobs).toFixed(1)}` : ''));
  const rows = m.rows.map((x) => `  ${x.name} ${x.model || '默认模型'}：${x.n} ${x.unit}${x.in + x.out ? ' · ' + fmtTok(x.in + x.out) + ' tokens' : ''} · ${x.usd !== null || x.cny ? moneyText(x.usd || 0, x.cny) : x.unknown ? '价目未知' : '没报用量'}`);
  return L.join('；') + '\n' + rows.join('\n');
}

module.exports = { HINT, parseSubs, costOf, modelRows, reworkOf, spend, spendText, moneyText, monthKey, monthly, monthText };
