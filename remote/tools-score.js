// score.js —— 纯函数，零依赖：输入 metrics，输出三种排序分（0–100）
//
//   const { scoreAll } = require('./tools-score.js');
//   scoreAll(items) // items: [{ id, group: 'official'|'community', kind: 'mcp'|'skill'|'set', metrics, setup }]
//                   // 返回 { [id]: { hot, rating, default, parts, imputed } }
//
// metrics 字段（缺的给 null）：stars, stars90d, downloads30d, forks, contributors6m, commits6m,
//   openIssues, closedIssues6m, openedIssues6m, issueResolveRate, releases6m, lastRelease, lastCommit,
//   ageMonths, inRegistry, vendorDocs
// setup 字段：needsKey（要填 API key / 令牌）、needsLogin（要 OAuth 登录或命令行登录）、needsApp（要另装软件 / 插件 / 自建服务）
//
// 说明：
// - 官方组与社区组分开归一化（各自组内取 P95 当满分线），两组权重也不同：
//   官方组 star 不主导，更看下载量和维护；社区组更看 star 和口碑。
// - rating 是按公开数据算出来的“口碑分”，不是用户评价。
// - stars90d 目前拿不到（GitHub 已不返回 stargazer 列表），有值就用它，没有就用“star 速度 = stars / 仓库月龄”代替。
// - 某项数据缺失时，该项权重按比例分给其余项；一条数据都没有（无公开仓库、无包的远程服务）时，
//   hot / rating 取本组中位数并标 imputed，避免厂商远程服务被直接埋到底。

const DAY = 86400000;
const clamp = (x, a = 0, b = 1) => Math.max(a, Math.min(b, x));
const has = v => v !== null && v !== undefined && !Number.isNaN(v);
const days = (d, today) => (has(d) && d ? Math.max(0, (Date.parse(today) - Date.parse(d)) / DAY) : null);

const W = {
  hot: {
    official:  { stars: 0.25, velocity: 0.15, downloads: 0.45, commits: 0.15 },
    community: { stars: 0.45, velocity: 0.25, downloads: 0.20, commits: 0.10 },
  },
  rating: {
    official:  { resolve: 0.25, maintain: 0.35, usage: 0.25, people: 0.10, endorse: 0.05 },
    community: { resolve: 0.30, maintain: 0.20, usage: 0.30, people: 0.15, endorse: 0.05 },
  },
  // 默认排序：新手友好 = 0.85 ×（热度与口碑各半）+ 上手分（0–15）
  default: { hot: 0.5, rating: 0.5, scale: 0.85 },
  // 上手分：免密钥免登录免装软件 15 分；要 key / 登录 / 另装软件按最难的一项给分，每多一项再扣 2 分
  // 官方组扣得少（厂商服务大多要登录，不能因此被埋）
  ease: {
    official:  { none: 15, key: 10, login: 11, app: 7 },
    community: { none: 15, key: 6,  login: 8,  app: 3 },
  },
};

function quantile(arr, q) {
  const a = arr.filter(has).sort((x, y) => x - y);
  if (!a.length) return null;
  const i = (a.length - 1) * q, lo = Math.floor(i), hi = Math.ceil(i);
  return a[lo] + (a[hi] - a[lo]) * (i - lo);
}
// 对数归一：log1p(x) / log1p(组内 P95)，封顶 1
function logNorm(x, p95) { if (!has(x)) return null; if (!p95) return 0; return clamp(Math.log1p(x) / Math.log1p(p95)); }
function weighted(parts, weights) {
  let s = 0, w = 0;
  for (const k of Object.keys(weights)) if (has(parts[k])) { s += parts[k] * weights[k]; w += weights[k]; }
  return w > 0 ? { v: s / w, coverage: w } : null;
}

function rawFeatures(it) {
  const m = it.metrics || {};
  const age = has(m.ageMonths) ? Math.max(m.ageMonths, 3) : null;
  const velocity = has(m.stars90d) ? m.stars90d / 3 : (has(m.stars) && age ? m.stars / age : null);
  return { stars: has(m.stars) ? m.stars : null, velocity, downloads: has(m.downloads30d) ? m.downloads30d : null, commits: has(m.commits6m) ? m.commits6m : null };
}

function ratingParts(it, isSkill, today) {
  const m = it.metrics || {};
  const p = {};
  // 1) issue 处理：近 6 个月 关闭数 / 新开数，带平滑（先验 0.5，权重 5 条），封顶 1；没开 issue 区的给 null
  if (has(m.openedIssues6m) && has(m.closedIssues6m)) p.resolve = clamp((m.closedIssues6m + 2.5) / (m.openedIssues6m + 5));
  // 2) 维护节奏：最后提交距今（≤30 天满分，≥180 天 0 分）+ 近 6 个月发版数 + 近 6 个月提交数
  const rec = days(m.lastCommit, today) !== null ? clamp(1 - (days(m.lastCommit, today) - 30) / 150) : null;
  if (rec !== null) {
    p.maintain = isSkill
      ? 0.5 * rec + 0.5 * clamp((m.commits6m || 0) / 30)
      : 0.5 * rec + 0.25 * clamp((m.releases6m || 0) / 6) + 0.25 * clamp((m.commits6m || 0) / 50);
  } else if (has(m.lastRelease)) {
    p.maintain = clamp(1 - (days(m.lastRelease, today) - 30) / 150);
  }
  // 3) 使用比（防刷 star）：有下载量看 月下载 / star，没有下载量（Skill）看 fork / star
  if (has(m.downloads30d) && has(m.stars)) {
    const r = m.downloads30d / Math.max(m.stars, 50);
    p.usage = clamp((Math.log10(r) + 1.5) / 2.5);          // 0.03 → 0 分，10 → 满分
  } else if (has(m.downloads30d) && !has(m.stars)) {
    p.usage = clamp((Math.log10(m.downloads30d + 1) - 2) / 3); // 无仓库：100 → 0，10 万 → 满分
  } else if (has(m.forks) && has(m.stars) && m.stars > 0) {
    const r = m.forks / m.stars;
    p.usage = clamp((Math.log10(r) + 2.3) / 1.3);          // 0.005 → 0 分，0.1 → 满分
  }
  // 4) 参与人数：近 6 个月提交作者（去机器人）
  if (has(m.contributors6m)) p.people = clamp(Math.log1p(m.contributors6m) / Math.log1p(15));
  // 5) 背书：进了官方 MCP 注册表 / 被厂商文档引用
  if (has(m.inRegistry) || has(m.vendorDocs)) p.endorse = (m.inRegistry ? 0.5 : 0) + (m.vendorDocs ? 0.5 : 0);
  return p;
}

function scoreAll(items, opts = {}) {
  const today = opts.today || new Date().toISOString();
  const out = {};
  // 归一化池：官方 / 社区 × MCP / Skill（含套装）分开，共 4 个池
  for (const pool of ['official|mcp', 'official|skill', 'community|mcp', 'community|skill']) {
    const [group, kc] = pool.split('|');
    const G = items.filter(x => (x.channel ? (x.channel === 'official' ? 'official' : 'community') : x.group) === group && (x.kind === 'mcp' ? 'mcp' : 'skill') === kc);
    if (!G.length) continue;
    const F = G.map(rawFeatures);
    const p95 = {};
    for (const k of ['stars', 'velocity', 'downloads', 'commits']) p95[k] = quantile(F.map(f => f[k]), 0.95);
    const tmp = [];
    G.forEach((it, i) => {
      const f = F[i];
      const hp = { stars: logNorm(f.stars, p95.stars), velocity: logNorm(f.velocity, p95.velocity), downloads: logNorm(f.downloads, p95.downloads), commits: logNorm(f.commits, p95.commits) };
      const isSkill = it.kind === 'skill' || it.kind === 'set';
      const rp = ratingParts(it, isSkill, today);
      const h = weighted(hp, W.hot[group]);
      // 口碑：只有背书一项时不算（太单薄）
      const r = Object.keys(rp).some(k => k !== 'endorse') ? weighted(rp, W.rating[group]) : null;
      tmp.push({ it, hp, rp, hot: h ? 100 * h.v : null, rating: r ? 100 * r.v : null, hotCov: h ? h.coverage : 0, ratingCov: r ? r.coverage : 0 });
    });
    const medHot = quantile(tmp.map(t => t.hot), 0.5) ?? 50, medRating = quantile(tmp.map(t => t.rating), 0.5) ?? 50;
    for (const t of tmp) {
      const imputed = [];
      let hot = t.hot, rating = t.rating;
      if (!has(hot)) { hot = medHot; imputed.push('hot'); }
      if (!has(rating)) { rating = medRating; imputed.push('rating'); }
      const s = t.it.setup || {};
      const e = W.ease[group];
      const need = ['key', 'login', 'app'].filter(k => s['needs' + k[0].toUpperCase() + k.slice(1)]);
      const ease = need.length ? Math.min(...need.map(k => e[k])) - 2 * (need.length - 1) : e.none;
      const def = clamp(W.default.scale * (W.default.hot * hot + W.default.rating * rating) + ease, 0, 100);
      const r1 = x => Math.round(x * 10) / 10;
      out[t.it.id] = {
        hot: r1(hot), rating: r1(rating), default: r1(def), ease,
        parts: { hot: roundObj(t.hp), rating: roundObj(t.rp) },
        coverage: { hot: r1(t.hotCov), rating: r1(t.ratingCov) },
        imputed,
      };
    }
  }
  return out;
}
function roundObj(o) { const r = {}; for (const [k, v] of Object.entries(o)) r[k] = has(v) ? Math.round(v * 1000) / 1000 : null; return r; }

function byScore(sort = 'default') {
  return (a, b) => b.scores[sort] - a.scores[sort] || (a.id < b.id ? -1 : Number(a.id > b.id));
}
module.exports = { scoreAll, ratingParts, byScore, W };

