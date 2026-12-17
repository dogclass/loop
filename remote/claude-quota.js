'use strict';
// 只读查询官方用量接口（12-10 防封加固）：
//   - 同一个登录同时来的请求合成一次（几个页面 / 轮询一起刷时不重复打官方接口）
//   - 429 冷却 5 → 15 → 60 分钟（Retry-After 更长按它），401 冷却 30 分钟；冷却期间强制刷新也不发请求。
//     按登录令牌记，重新登录 / 官方程序续期换了令牌就自然重来
//   - 不跟随重定向（令牌在请求头里）
//   - 进程环境或账号 settings.json 配了非官方 ANTHROPIC_BASE_URL：不拿这个号去撞官方接口
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const OFFICIAL_HOSTS = new Set(['api.anthropic.com']);
const STEPS = [5, 15, 60].map((m) => m * 60e3);
const AUTH_COOL = 30 * 60e3, MAX_COOL = 6 * 3600e3;
const inflight = new Map(), cooling = new Map();

// 非官方的接口地址（返回主机名，没配或官方返回 ''）。地址写坏了也当非官方：宁可不查
function customEndpoint(env = process.env, configDir) {
  const urls = [env && env.ANTHROPIC_BASE_URL];
  if (configDir) {
    try { urls.push(JSON.parse(fs.readFileSync(path.join(configDir, 'settings.json'), 'utf8'))?.env?.ANTHROPIC_BASE_URL); }
    catch { /* 没有 settings.json 或读不了：当没配 */ }
  }
  for (const u of urls) {
    if (u === undefined || u === null || u === '') continue;
    let host;
    try { host = new URL(String(u)).hostname.toLowerCase(); } catch { return '（地址格式不对）'; }
    if (!OFFICIAL_HOSTS.has(host)) return host;
  }
  return '';
}

// Retry-After：秒数或 HTTP 日期；读不出返回 0
function retryAfter(v, now) {
  if (v === null || v === undefined || String(v).trim() === '') return 0;
  const s = String(v).trim();
  if (/^\d+$/.test(s)) return Number(s) * 1000;
  const t = Date.parse(s);
  return Number.isFinite(t) ? Math.max(0, t - now) : 0;
}

async function probe(accessToken, now) {
  try {
    const r = await fetch('https://api.anthropic.com/api/oauth/usage', {
      headers: { Authorization: 'Bearer ' + accessToken, 'anthropic-beta': 'oauth-2025-04-20', 'user-agent': 'vps-console/1.0' },
      redirect: 'error', signal: AbortSignal.timeout(15e3),
    });
    if (r.status === 401) return { at: now, error: 'token_invalid' };
    if (r.status === 429) return { at: now, error: 'rate_limited', wait: retryAfter(r.headers?.get?.('retry-after'), now) };
    if (!r.ok) return { at: now, error: 'http_' + r.status };
    const j = await r.json();
    return {
      at: now,
      data: {
        limits: Array.isArray(j.limits) ? j.limits : null,
        five_hour: j.five_hour || null,
        seven_day: j.seven_day || null,
        seven_day_opus: j.seven_day_opus || null,
        seven_day_sonnet: j.seven_day_sonnet || null,
        extra_usage: j.extra_usage || null,
      },
    };
  } catch {
    return { at: now, error: 'network' };
  }
}

// opts.configDir：这个号的配置目录（看 settings.json 里的接口地址）；opts.env：默认 process.env
async function claudeQuota(accessToken, now = Date.now(), opts = {}) {
  const host = customEndpoint(opts.env || process.env, opts.configDir);
  if (host) return { at: now, error: 'custom_endpoint', detail: host };
  const key = crypto.createHash('sha256').update(String(accessToken)).digest('hex').slice(0, 32);
  for (const [k, c] of cooling) if (c.until <= now && now - c.until > MAX_COOL) cooling.delete(k);
  const c = cooling.get(key);
  if (c && c.until > now) return { at: now, error: c.error, retryAt: c.until, cooling: true };
  if (inflight.has(key)) return inflight.get(key);
  const p = probe(accessToken, now).then((out) => {
    if (out.error === 'rate_limited') {
      const n = Math.min((c?.strikes || 0) + 1, STEPS.length);
      const until = now + Math.min(MAX_COOL, Math.max(STEPS[n - 1], out.wait || 0));
      cooling.set(key, { until, error: out.error, strikes: n });
      return { at: now, error: out.error, retryAt: until };
    }
    if (out.error === 'token_invalid') cooling.set(key, { until: now + AUTH_COOL, error: out.error, strikes: 0 });
    else if (out.data) cooling.delete(key);
    return out;
  }).finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}
claudeQuota.customEndpoint = customEndpoint;
claudeQuota.retryAfter = retryAfter;
claudeQuota._reset = () => { inflight.clear(); cooling.clear(); };
module.exports = claudeQuota;
