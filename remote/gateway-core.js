'use strict';
const { createHash, timingSafeEqual } = require('node:crypto');
const { PAY_RE, FREE_LIMIT_RE, PLAN_LIMIT_RE } = require('./flow-classify.js');
const { privateOutput } = require('./flow-private-output.js');

const plans = require('./gateway-plan.js');

const HOUR = 3600e3, groups = ['light', 'mid', 'heavy'];
const fields = ['input', 'output', 'cacheRead', 'cacheWrite'];
const finite = n => Number.isFinite(n) && n >= 0;
const hash = value => createHash('sha256').update(value).digest('hex');
const sameSecret = (a, b) => !!a && !!b && timingSafeEqual(Buffer.from(hash(a)), Buffer.from(hash(b)));
function fault(status, message, errKind) { return Object.assign(new Error(message), { status, errKind }); }

function dailyLimit(value) {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      (value.tokens !== undefined && !(finite(value.tokens) && Number.isSafeInteger(value.tokens))) ||
      (value.amount !== undefined && !finite(value.amount))) throw Error();
  return { tokens: value.tokens, amount: value.amount };
}
function reached(limit, used, fraction = 1) {
  if (limit?.tokens != null && (used?.tokens || 0) >= limit.tokens * fraction) return true;
  const amount = used?.amount || 0;
  // 金额带小数。恰好到线时，允许最后一位浮点舍入的误差。
  return limit?.amount != null && limit.amount * fraction - amount <= Number.EPSILON * amount;
}

// keyFile 的读取由调用方完成。只把通过校验的元数据放入路由表。
function parseConfig(raw) {
  if (!Array.isArray(raw?.providers) || !raw.groups || typeof raw.groups !== 'object' || Array.isArray(raw.groups)) throw Error();
  const providers = [], disabled = Object.create(null), ids = new Set();
  for (const [i, p] of raw.providers.entries()) {
    const id = typeof p?.id === 'string' && /^[\w.-]{1,100}$/.test(p.id) && p.id !== 'group' && !(p.id in Object.prototype) ? p.id : null;
    try {
      if (!id || ids.has(id) || !['anthropic', 'openai'].includes(p.kind) || typeof p.keyFile !== 'string' || !p.keyFile ||
          !Array.isArray(p.models) || !p.models.length || !p.models.every(m => typeof m === 'string' && m.trim()) ||
          (p.free !== undefined && typeof p.free !== 'boolean')) throw Error();
      const url = new URL(p.baseURL);
      if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw Error();
      const prices = p.prices ?? {};
      if (typeof prices !== 'object' || Array.isArray(prices)) throw Error();
      for (const rate of Object.values(prices)) {
        if (!rate || typeof rate !== 'object' || Array.isArray(rate) || Object.values(rate).some(n => !finite(n))) throw Error();
      }
      const daily = dailyLimit(p.daily);
      const plan = plans.parsePlan(p.plan, p.models), peak = plans.parsePeak(raw.peaks?.[id]);
      if (p.maxJobs !== undefined && !(Number.isSafeInteger(p.maxJobs) && p.maxJobs > 0) ||
          p.longOnly !== undefined && typeof p.longOnly !== 'boolean') throw Error();
      if (plan && p.plan.account !== undefined) {
        if (typeof p.plan.account !== 'string' || !p.plan.account.trim() || p.plan.account.length > 256) throw Error();
        plan.account = require('./gateway-sync.js').accountId(id, p.plan.account);
        // 可选：控制面只让这些节点参与合账（不写 = 已登记节点都可以，与原来一样）。
        // 格式不对按空名单处理（谁都不收），本机照常使用套餐。
        if (p.plan.nodes !== undefined) {
          plan.nodes = Array.isArray(p.plan.nodes) && p.plan.nodes.every(n => typeof n === 'string' && /^[\w.-]{1,40}$/.test(n))
            ? p.plan.nodes : [];
        }
      }
      if (p.maxJobsTotal !== undefined && !(plan?.account && Number.isSafeInteger(p.maxJobsTotal) && p.maxJobsTotal > 0 && p.maxJobsTotal <= 1024)) throw Error();
      ids.add(id);
      providers.push({ id, origin: url.origin, baseURL: url.href.replace(/\/$/, ''), kind: p.kind, keyFile: p.keyFile,
        models: p.models, free: p.free === true, daily, prices, plan, peak, maxJobs: p.maxJobs, ...(p.maxJobsTotal && { maxJobsTotal: p.maxJobsTotal }), longOnly: p.longOnly });
    } catch { disabled[id || '#' + i] = '上游配置有误'; }
  }
  const routes = {};
  for (const group of groups) {
    const refs = raw.groups[group] ?? [];
    if (!Array.isArray(refs) || refs.some(r => typeof r !== 'string')) throw Error();
    routes[group] = [...new Set(refs)];
  }
  return { providers, disabled, groups: routes, daily: dailyLimit(raw.daily),
    rateWaitMax: plans.number(raw.rateWaitMax, 20), slotWaitMax: plans.number(raw.slotWaitMax, 120),
    longTokens: plans.number(raw.longTokens, 120000),
    metered: raw.rateWaitMax !== undefined || raw.slotWaitMax !== undefined || raw.longTokens !== undefined ||
      providers.some(p => p.peak || p.plan || p.maxJobs || p.longOnly) };
}

function allowed(config, key) {
  const catalog = new Map();
  for (const p of config.providers) if (!key.sensitive || !p.free) {
    for (const model of p.models) catalog.set(p.id + '/' + model, { provider: p, model, ref: p.id + '/' + model });
  }
  const routes = new Map();
  for (const group of key.groups) {
    const list = config.groups[group].map(ref => catalog.get(ref)).filter(Boolean);
    if (!list.length) continue;
    routes.set('group/' + group, { group, list });
    for (const c of list) if (!routes.has(c.ref)) routes.set(c.ref, { group, list: [c] });
  }
  return routes;
}
function candidates(list, kind, cooldowns, sticky, now, available = () => true) {
  // 按本组顺序先确定每个上游的账号，再看冷却，余额耗尽不能让同源小号排到首位。
  const origins = new Set();
  const matching = list.filter(c => {
    if (c.provider.kind !== kind || origins.has(c.provider.origin)) return false;
    origins.add(c.provider.origin);
    return available(c.provider);
  });
  const until = c => cooldowns[c.provider.id]?.until || 0;
  const ready = matching.filter(c => until(c) <= now);
  if (!ready.length) return matching.sort((a, b) => until(a) - until(b)).slice(0, 1);
  const i = ready.findIndex(c => c.ref === sticky);
  if (i > 0) ready.unshift(...ready.splice(i, 1));
  return ready;
}

function failureType(status, body = '', plan = false) {
  if (status === 401 || status === 403) return 'auth';
  if (status === 402 || PAY_RE.test(body) || plan && PLAN_LIMIT_RE.test(body)) return 'balance';
  if (status === 429 || FREE_LIMIT_RE.test(body)) return 'rate';
  if (status === 503 || status === 529) return 'overload';
  return [400, 404, 405, 409, 413, 415, 422].includes(status) ? 'client' : 'other';
}
function retryMs(retryAfter, now) {
  if (!retryAfter) return NaN;
  return /^\d+(\.\d+)?$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - now;
}
function cooldown(previous, type, retryAfter, now) {
  const counts = { ...previous?.counts };
  const n = counts[type] || 0;
  let ms;
  if (type === 'balance') ms = [0.5, 2, 8, 24, 72, 168][Math.min(n, 5)] * HOUR;
  else if (type === 'overload') ms = 45000;
  else if (type === 'auth') ms = HOUR;
  else {
    ms = Math.min(2 ** Math.min(n, 5), type === 'rate' ? 30 : 10) * 60000;
    if (type === 'rate' && retryAfter) {
      const wait = retryMs(retryAfter, now);
      if (Number.isFinite(wait)) ms = Math.min(HOUR, Math.max(0, wait));
    }
  }
  if (['balance', 'rate', 'other'].includes(type)) counts[type] = n + 1;
  const deadlines = { ...previous?.deadlines, [type]: now + ms };
  return { type, until: Math.max(...Object.values(deadlines)), counts, deadlines,
    needsAttention: type === 'auth' || !!previous?.needsAttention };
}

// 免费探测（列模型）成功只能证明凭证有效：多数平台余额为 0 时照样列模型。
// 所以只清鉴权冷却；余额冷却要等真请求成功、手动清或 key 文件变了，否则逐级加长的退避会被每 5 分钟的探测打回原形。
function afterProbe(previous) {
  if (!previous) return;
  const { auth, ...deadlines } = previous.deadlines || { [previous.type]: previous.until };
  const counts = { ...previous.counts };
  const type = Object.keys(deadlines).sort((a, b) => deadlines[b] - deadlines[a])[0];
  return type && { type, until: deadlines[type], counts, deadlines, needsAttention: false };
}

const sessionId = (keyId, group, header, messages) => hash(JSON.stringify([keyId, group, header ? ['id', header]
  : ['user', Array.isArray(messages) && messages.find(m => m?.role === 'user')?.content]]));
function remember(cache, id, ref, usage, now, moved = false) {
  cache.delete(id);
  if (!moved && usage.cacheRead + usage.cacheWrite < 1024) return;
  cache.set(id, { ref, at: now, moved });
  if (cache.size > 4096) cache.delete(cache.keys().next().value);
}
function affinity(cache, id, now) {
  const e = cache.get(id);
  return e && now - e.at < HOUR ? e.ref : null;
}

function keyPolicy(body) {
  const { name, tokenBudget = null, amountBudget = null, sensitive = false, runId = null, issueId = null } = body;
  const expiresAt = typeof body.expiresAt === 'string' ? Date.parse(body.expiresAt) : body.expiresAt ?? null;
  if (typeof name !== 'string' || !name.trim() || !Array.isArray(body.groups) || !body.groups.length ||
      !body.groups.every(g => groups.includes(g)) || typeof sensitive !== 'boolean' || (body.long !== undefined && typeof body.long !== 'boolean') ||
      (expiresAt !== null && !finite(expiresAt)) || (tokenBudget !== null && !(finite(tokenBudget) && Number.isSafeInteger(tokenBudget))) ||
      (amountBudget !== null && !finite(amountBudget)) || [runId, issueId].some(id => id !== null && typeof id !== 'string' && !Number.isSafeInteger(id))) {
    throw fault(400, '网关 key 参数有误');
  }
  return { name, ...(body.long !== undefined && { long: body.long }), groups: [...new Set(body.groups)], sensitive, expiresAt, tokenBudget, amountBudget, runId, issueId,
    usedTokens: 0, usedAmount: 0 };
}
function validateKey(key, now, dailyExhausted = false) {
  if (!key) throw fault(401, '网关 key 无效');
  if (key.revoked) throw fault(401, '网关 key 已吊销', 'cancel');
  if (key.expiresAt !== null && now >= key.expiresAt) throw fault(401, '网关 key 已过期');
  if (dailyExhausted) throw fault(429, '今日预算已用完', 'budget');
  if (reached({ tokens: key.tokenBudget, amount: key.amountBudget }, { tokens: key.usedTokens, amount: key.usedAmount })) {
    throw fault(429, '网关 key 预算已用完', 'budget');
  }
}
const blankUsage = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
function extractUsage(value, usage) {
  const u = value?.message?.usage || value?.usage;
  if (!u) return;
  const cached = u.prompt_tokens_details?.cached_tokens ?? u.prompt_cache_hit_tokens ?? u.cached_tokens;
  // OpenAI 的 prompt_tokens 包含缓存读；四列互斥，预算和差别定价都只算一次。
  const input = finite(u.prompt_tokens) ? u.prompt_tokens - (finite(cached) ? cached : 0) : u.input_tokens;
  const values = [input, u.completion_tokens ?? u.output_tokens, cached ?? u.cache_read_input_tokens, u.cache_creation_input_tokens];
  fields.forEach((f, i) => { if (finite(values[i])) usage[f] = values[i]; });
}
function charge(usage, prices) {
  return { tokens: fields.reduce((sum, f) => sum + usage[f], 0),
    amount: prices ? fields.reduce((sum, f) => sum + usage[f] * (prices[f] ?? 0), 0) / 1e6 : null };
}
// 普通输入、缓存读、缓存写三列互斥。跨请求按 token 加总，不能平均各次的百分比。
function cacheStats({ input = 0, cacheRead = 0, cacheWrite = 0 } = {}, previous) {
  let inputTotal = previous?.inputTotal || 0, read = previous?.cacheRead || 0;
  if ([input, cacheRead, cacheWrite].every(finite)) {
    inputTotal += input + cacheRead + cacheWrite;
    read += cacheRead;
  }
  if (!finite(inputTotal) || !finite(read) || read > inputTotal) return { inputTotal: 0, cacheRead: 0, cacheHitRate: null };
  return { inputTotal, cacheRead: read, cacheHitRate: inputTotal ? read / inputTotal : null };
}
function addModelCache(byModel, model, usage) {
  // 对话保存再读后字典会恢复普通原型。只允许模型名，避免把任意字符串当成属性名。
  if (typeof model !== 'string' || !/^[\w./:=,\[\]-]{1,150}$/.test(model) || model in Object.prototype || model.includes('://') || privateOutput(model)) return;
  byModel[model] = cacheStats(usage, byModel[model]);
}
const totals = () => ({ requests: 0, ...blankUsage(), inputTotal: 0, cacheHitRate: null, tokens: 0, amount: 0, priced: 0, points: 0, switches: 0 });
const summary = () => ({ ...totals(), providers: Object.create(null), channel: 'gateway', byModel: Object.create(null) });
function addRow(sum, row) {
  function add(to, requests = 1) {
    to.requests += requests;
    to.points += row.points || 0;
    to.switches += row.switches || 0;
    for (const f of fields) { to[f] += row[f] || 0; to.tokens += row[f] || 0; }
    const stats = cacheStats(to);
    to.inputTotal = stats.inputTotal;
    to.cacheHitRate = stats.cacheHitRate;
    if (finite(row.amount)) { to.amount += row.amount; to.priced++; }
  }
  add(sum);
  addModelCache(sum.byModel, row.model, row);
  if (row.provider) add(sum.providers[row.provider] ||= totals(), row.attemptsByProvider?.[row.provider] || 1);
  for (const [id, requests] of Object.entries(row.attemptsByProvider || {})) {
    if (id !== row.provider) (sum.providers[id] ||= totals()).requests += requests;
  }
  return sum;
}
function parseJSON(text) { try { return JSON.parse(text); } catch { return null; } }

// 逐步扩容，不能为每个极小的网络分块永久保留一份对象。
function responseBuffer(limit) {
  let buf = Buffer.alloc(0), n = 0;
  return {
    append(part) {
      const end = n + part.length;
      if (end > limit) throw fault(502, '上游单次回复过大', 'upstream');
      if (end > buf.length) {
        const next = Buffer.allocUnsafe(Math.min(limit, Math.max(end, buf.length * 2, 4096)));
        buf.copy(next, 0, 0, n);
        buf = next;
      }
      buf.set(part, n);
      n = end;
    },
    blankLine() { return n >= 2 && buf[n - (buf[n - 2] === 13 ? 3 : 2)] === 10; },
    take() {
      const out = buf.subarray(0, n);
      n = 0;
      return out; // 下一次 append 之前消费
    },
  };
}

// SSE 的网络分块可以落在 UTF-8 字符、行或事件中间。只保留当前未完成的事件。
function sseUsage(usage, kind, plan) {
  const pending = responseBuffer(4 * 1024 * 1024);
  let failure = null, resetAt, seen = false, lines = 0;
  let reply = false, finalUsage = false, stopped = false;
  function frame(raw) {
    if (failure) return '';
    const lines = raw.split(/\r?\n/);
    const data = lines.filter(l => l.startsWith('data:')).map(l => l.slice(5).replace(/^ /, '')).join('\n');
    const event = parseJSON(data);
    if (event || data === '[DONE]') seen = true;
    extractUsage(event, usage);
    if (event?.error || event?.type === 'error' || lines.some(l => /^event:\s*error\s*$/.test(l))) {
      failure = failureType(502, data, plan);
      if (plan) resetAt = plans.quotaReset(event, {}, data);
      const error = { type: 'gateway_error', message: '上游回复中断' };
      return (kind === 'anthropic' ? 'event: error\ndata: ' + JSON.stringify({ type: 'error', error })
        : 'data: ' + JSON.stringify({ error })) + '\n\n';
    }
    const u = event?.message?.usage || event?.usage;
    if (data === '[DONE]' || event?.type === 'message_stop') stopped = true;
    else if (data && event?.type !== 'message_start' && event?.type !== 'ping') {
      // 有的兼容上游先报一次零用量，随后才发正文。旧用量不能替后来的输出结账。
      if (!u || event.choices?.length || event.delta || event.content) {
        reply = true;
        finalUsage = false;
      }
      if (finite(u?.completion_tokens ?? u?.output_tokens)) finalUsage = true;
    }
    return raw;
  }
  function push(chunk) {
    let send = '', start = 0;
    // 只扫描新字节，遇到空行再整帧解码。空行的 CR、LF 可能分在不同块。
    while (start < chunk.length) {
      const lf = chunk.indexOf(10, start);
      if (lf < 0) { pending.append(chunk.subarray(start)); break; }
      pending.append(chunk.subarray(start, lf + 1));
      start = lf + 1;
      if (++lines > 65536) throw fault(502, '上游单个事件行数过多', 'upstream');
      if (pending.blankLine()) {
        send += frame(pending.take().toString('utf8'));
        lines = 0;
      }
    }
    return send;
  }
  // 仅断流且已交付回复、没等到最终用量时兜底。缓存读写已计入输入，不能重复扣。
  function estimate(inputBytes, sentBytes, interrupted) {
    if (!sentBytes || !reply || finalUsage || (stopped && !interrupted)) return false;
    usage.input = Math.max(usage.input, Math.ceil(inputBytes / 4) - usage.cacheRead - usage.cacheWrite);
    usage.output = Math.max(usage.output, Math.ceil(sentBytes / 4));
    return true;
  }
  return { push, estimate, end() {
    const rest = pending.take();
    const tail = rest.length ? frame(rest.toString('utf8')) : '';
    return { failure, resetAt, seen, tail };
  } };
}
module.exports = { parseConfig, allowed, candidates, retryMs, failureType, cooldown, afterProbe, remember, affinity, sessionId, hash,
  sameSecret, keyPolicy, validateKey, blankUsage, extractUsage, sseUsage, responseBuffer, charge, parseJSON, fault, reached, summary, addRow,
  cacheStats, addModelCache };
