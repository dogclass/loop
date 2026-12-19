'use strict';
const { capsOf } = require('./executor-caps.js');
const path = require('node:path');
const http = require('node:http');
const { privateText } = require('./gateway.js');
const traces = require('./gateway-trace.js');
const core = require('./gateway-core.js');
const { cutSegment } = require('./node-output.js');

const PORT = 7695, RELAY = 17695;
const budgets = { light: 2e6, mid: 5e6, heavy: 10e6 };
const { LEVELS: levels } = require('./flow-size.js');
const usesGateway = j => capsOf(j.executor).gateway && /^vpsc\/(?:group\/(?:light|mid|heavy)|(?!group\/)[\w.-]+\/.+)$/.test(j.model);

// 只读路由元数据。上游 keyFile 只由独立网关打开。
function catalog(dir, sensitive, preferred) {
  try {
    const cfg = core.parseConfig(JSON.parse(privateText(path.join(dir, 'gateway.json'), 20 << 20)));
    const groups = levels.includes(preferred) ? [preferred, ...levels.filter(g => g !== preferred)] : levels;
    return core.allowed({ ...cfg, providers: cfg.providers.filter(p => p.kind === 'openai') }, { sensitive, groups });
  } catch { return new Map(); }
}

function gatewayPolicy(j, cfg, group, sensitive) {
  const cap = cfg.gatewayAmount?.[group] ?? null;
  const requested = j.budget?.amount > 0 ? j.budget.amount : cap;
  return { group, sensitive, mins: Number(j.budget?.mins || cfg.budgetMaxMins || 120),
    long: (j.pick?.level || j.level || group) === levels.at(-1),
    amountBudget: j.exam && cap !== null ? Math.min(cap, requested) : requested,
    tokenBudget: j.budget?.tok ?? cfg.gatewayBudgets?.[group] ?? budgets[group] };
}
function routeMap(groups, sensitive = false, preferred) {
  const routes = new Map();
  for (const group of new Set([preferred, ...levels])) {
    if (!levels.includes(group)) continue;
    const list = (groups?.[group] || []).filter(c => !sensitive || !c.free);
    if (!list.length) continue;
    routes.set('group/' + group, { group, list });
    for (const c of list) if (!routes.has(c.ref)) routes.set(c.ref, { group, list: [c] });
  }
  return routes;
}
function adminHeaders(dir) {
  return { 'x-vpsc-token': privateText(path.join(dir, 'token'), 16384).trim(), 'content-type': 'application/json' };
}
async function request(method, route, headers, body, port = PORT) {
  if (!Number.isInteger(port) || port <= 0) throw Error('网关未运行');
  const res = await fetch('http://127.0.0.1:' + port + route, {
    method, headers, body: body && JSON.stringify(body), signal: AbortSignal.timeout(4000), redirect: 'error'
  });
  if (!res.ok) { await res.body?.cancel(); throw core.fault(res.status, '网关请求失败'); }
  return res.json();
}

// 调度只读路由和健康状态。查询出错时不沿用旧的「已满」，下个周期再试。
async function slotStatus({ dir, port = PORT, call = request }) {
  let cfg, status;
  try {
    cfg = core.parseConfig(JSON.parse(privateText(path.join(dir, 'gateway.json'), 20 << 20)));
    if (!cfg.providers.length && !Object.keys(cfg.disabled).length) return null;
    status = await call('GET', '/_vpsc/status', adminHeaders(dir), undefined, port);
  } catch { return null; }
  if (!status?.providers || typeof status.providers !== 'object' || Array.isArray(status.providers) || status.configError) return null;
  const providers = Object.create(null), groups = {};
  const routes = core.allowed({ ...cfg, providers: cfg.providers.filter(p => p.kind === 'openai') }, { groups: levels });
  for (const group of levels) {
    groups[group] = (routes.get('group/' + group)?.list || []).map(c => ({ ref: c.ref, free: c.provider.free }));
  }
  for (const p of cfg.providers) {
    const s = status.providers[p.id];
    providers[p.id] = { limit: s?.loaded && s.available && !s.disabled && !s.cooling ? p.maxJobs ?? null : 0, longOnly: !!p.longOnly,
      ...(p.peak?.mult > 1 && { peak: { days: p.peak.days, hours: p.peak.hours, mult: p.peak.mult } }) };
  }
  return { groups, providers };
}
function cachedSlotStatus(load, now = Date.now) {
  let expires = -Infinity, cached;
  return (fresh = false) => {
    if (now() >= expires || fresh && expires !== Infinity) {
      expires = Infinity;
      cached = Promise.resolve().then(load).catch(() => null).finally(() => { expires = now() + 15000; });
    }
    return cached;
  };
}
// 页面用的网关总览：路由、各家状态、套餐额度。只回白名单元数据，不含 key、报文、keyFile、baseURL。
async function overview({ dir, port, call = request }) {
  let config;
  try { config = core.parseConfig(JSON.parse(privateText(path.join(dir, 'gateway.json'), 20 << 20))); }
  catch (e) { return { state: e.code === 'ENOENT' ? 'unconfigured' : 'error', reason: e.code === 'ENOENT' ? '' : '配置文件读不了或格式不对' }; }
  const groups = {};
  for (const g of levels) groups[g] = config.groups[g] || [];
  const providers = config.providers.map(p => ({ id: p.id, kind: p.kind, free: p.free, models: p.models.slice(0, 20),
    ...(p.maxJobs && { maxJobs: p.maxJobs }), ...(p.longOnly && { longOnly: true }),
    ...(p.daily && Object.values(p.daily).some(Number.isFinite) && { dailyLimit: Object.fromEntries(Object.entries(p.daily).filter(([, n]) => Number.isFinite(n))) }),
    ...(p.peak && { peak: { days: p.peak.days, hours: p.peak.hours, avoid: p.peak.avoid } }),
    ...(p.plan && { plan: { unit: p.plan.unit, perJob: p.plan.perJob, offPeakMult: p.plan.offPeakMult, shared: !!p.plan.account } }) }));
  const base = { groups, providers, disabled: Object.keys(config.disabled) };
  if (!Number.isInteger(port) || port <= 0) return { state: 'error', reason: '网关没在运行', ...base };
  let status, plans;
  try {
    const headers = adminHeaders(dir);
    [status, plans] = await Promise.all([call('GET', '/_vpsc/status', headers, undefined, port), call('GET', '/_vpsc/plan', headers, undefined, port)]);
  } catch { return { state: 'error', reason: '网关没有响应', port, ...base }; }
  for (const p of base.providers) {
    const s = status?.providers?.[p.id];
    if (s) p.status = { loaded: !!s.loaded, available: !!s.available, needsAttention: !!s.needsAttention, disabled: s.disabled ? String(s.disabled).slice(0, 80) : null,
      cooling: !!s.cooling, cooldown: s.cooling && s.cooldown ? { type: String(s.cooldown.type || ''), until: Number(s.cooldown.until) || null } : null,
      lastSuccessAt: Number(s.lastSuccessAt) || null,
      today: { requests: Number(s.daily?.requests) || 0, tokens: Number(s.daily?.tokens) || 0, amount: Number(s.daily?.amount) || 0,
        ...core.cacheStats(s.daily || {}) }, warning80: !!s.warning80 };
    const q = plans?.[p.id];
    if (q && p.plan) Object.assign(p.plan, { window5h: q.window5h, weekly: q.weekly, used5h: q.used5h, usedWeek: q.usedWeek,
      window5hStartAt: q.window5hStartAt, window5hResetAt: q.window5hResetAt, weekResetAt: q.weekResetAt, calibratedAt: q.calibratedAt });
  }
  // 总览只展示原本能看到的模型和数字，不把网关回包里的其他字段透传到页面。
  const daily = status?.daily || {}, byModel = {};
  for (const name of new Set(providers.flatMap(p => p.models))) {
    const m = daily.byModel?.[name];
    if (Number.isFinite(m?.inputTotal) && Number.isFinite(m.cacheRead) && m.inputTotal >= m.cacheRead && m.cacheRead >= 0)
      core.addModelCache(byModel, name, { input: m.inputTotal - m.cacheRead, cacheRead: m.cacheRead });
  }
  return { state: 'running', port, ...base, today: { amount: Number(daily.amount) || 0, channel: 'gateway', ...core.cacheStats(daily), byModel } };
}
const CALIBRATE_KEYS = ['used5h', 'window5hResetAt', 'usedWeek', 'weekResetAt'];
async function calibrate({ dir, port, call = request }, id, values) {
  if (typeof id !== 'string' || !/^[\w.-]{1,100}$/.test(id)) throw Error('套餐名称不对');
  const body = {};
  for (const k of CALIBRATE_KEYS) {
    const v = values?.[k];
    if (v === undefined || v === null || v === '') continue;
    if (k.startsWith('used')) { if (!(typeof v === 'number' && Number.isFinite(v) && v >= 0)) throw Error('已用积分要填不小于 0 的数'); }
    else if (!(typeof v === 'string' && v.length <= 40 || Number.isSafeInteger(v))) throw Error('重置时间格式不对');
    body[k] = v;
  }
  if (!Object.keys(body).length) throw Error('至少填一项');
  if (!Number.isInteger(port) || port <= 0) throw Error('网关没在运行');
  try { await call('POST', '/_vpsc/plan/' + id + '/calibrate', adminHeaders(dir), body, port); }
  catch (e) {
    if (e.status === 404) throw Error('这家没有配置套餐');
    if (e.status === 400) throw Error('校准数值不对：重置时间要晚于现在，格式如 2026-12-12 20:20');
    throw Error('网关没有响应，校准没写进去');
  }
  return overview({ dir, port, call });
}

function flowGateway({ dir, getCfg, picker, save, log, beat, openProxy, call = request, offline, port = () => PORT, traceTarget = () => ({ dir, port: port() }), storeTrace = (id, trace) => traces.store(dir, id, trace), loopback = false, now = Date.now, node = false }) {
  const active = new WeakMap(), opening = new WeakMap(), closing = new WeakMap();
  const beforeFallback = new WeakMap();
  const routes = (sensitive, preferred) => offline ? new Map() : catalog(dir, sensitive, preferred);
  const send = (method, route, headers, body) => call(method, route, headers, body, port());
  const admin = (method, route) => send(method, route, adminHeaders(dir));

  async function release(j) {
    const lease = active.get(j);
    active.delete(j);
    if (lease) await lease.proxy.close();
    if (!j.gatewayLease) return;
    try {
      // POST 已发而响应丢失（或 agent 在两次落盘之间退出）：按 runId 找回本单的 key。
      let ids = [j.gatewayLease];
      if (j.gatewayLease === 'issuing') {
        const keys = await admin('GET', '/_vpsc/keys');
        const owned = keys.filter(k => k.runId === j.id);
        ids = owned.filter(k => !k.revoked).map(k => k.id);
      }
      for (const id of ids) {
        try { await admin('DELETE', '/_vpsc/keys/' + encodeURIComponent(id)); }
        catch (e) { if (e.status !== 404) throw e; } // 七天前失效的 key 已由网关清理，仍需结算。
      }
      beat('gateway-revoke', true, '本单网关 key 已回收');
      j.gatewayLease = 'usage';
      save();
    } catch {
      beat('gateway-revoke', false, '本单网关 key 吊销失败，等待重试');
      return;
    }
  }
  const live = new WeakMap();
  async function fetchTrace(j) {
    const target = traceTarget();
    const trace = await call('GET', '/_vpsc/trace?runId=' + encodeURIComponent(j.id), adminHeaders(target.dir), undefined, target.port);
    if (!traces.valid(trace)) throw Error('请求时间线无效');
    return trace;
  }
  async function detail(j, canFetch) {
    const running = ['running','verifying'].includes(j.status);
    let trace;
    if (running && canFetch && usesGateway(j)) {
      let cached = live.get(j);
      if (!cached || now() >= cached.expires) {
        cached = { expires: Infinity };
        cached.result = fetchTrace(j).catch(() => undefined).finally(() => { cached.expires = now() + 5000; });
        live.set(j, cached);
      }
      trace = await cached.result;
      if (trace) trace = { ...trace, live: true };
    } else if (!running && (usesGateway(j) || j.gateway)) trace = traces.read(dir, j.id);
    if (!trace) return {};
    // 只在控制面按已核对过的行分组。截断时逐模型只覆盖最近 200 条，整单比例看 trace.summary。
    const gatewayCache = { channel: 'gateway', byModel: {}, ...(trace.truncated && { truncated: true }) };
    for (const row of trace.rows) core.addModelCache(gatewayCache.byModel, row.model, row);
    const duration = (j.endedAt ?? now()) - j.startedAt;
    return { gatewayTrace: trace, gatewayCache, gatewayShare: duration > 0 ? Number(Math.min(1, trace.summary.busyMs / duration).toFixed(2)) : 0 };
  }
  async function settleTrace(j) {
    const retry = j.gatewayTracePending;
    j.gatewayTracePending = true;
    try {
      const trace = await fetchTrace(j);
      if (node) j.gateway = { ...j.gateway, trace };
      else storeTrace(j.id, trace);
      delete j.gatewayTracePending;
    } catch {
      if (!retry) log(j, '请求时间线暂未取到');
    }
    save();
  }
  async function settle(j) {
    if (!j.gatewayLease && j.gatewayTracePending) return settleTrace(j);
    if (j.gatewayLease !== 'usage') await release(j);
    if (j.gatewayLease !== 'usage') return;
    try {
      const { requests, tokens, amount, providers, switches } = await admin('GET', '/_vpsc/usage?runId=' + encodeURIComponent(j.id));
      if (![requests, tokens, amount].every(Number.isFinite)) throw Error();
      j.gateway = { requests, tokens, amount };
      if (providers) {
        j.gateway.providers = Object.fromEntries(Object.entries(providers).map(([id, p]) =>
          [id, { requests: p.requests, amount: p.amount, points: p.points || 0 }]));
        j.gateway.switches = switches || 0;
      }
      delete j.gatewayLease;
    } catch { log(j, '网关用量暂未取到，稍后补记'); return; }
    await settleTrace(j);
  }
  function finish(j) {
    if (closing.has(j)) return closing.get(j);
    if (!j.gatewayLease && !j.gatewayTracePending && !opening.has(j)) return;
    // 取消可以和签发交错。无论启动最终是否成功，都等签发拿到 id 后再收尾。
    const done = Promise.resolve(opening.get(j)).then(() => settle(j), () => settle(j)).finally(() => closing.delete(j));
    closing.set(j, done);
    return done;
  }
  async function issue(j) {
    const sensitive = j.policy?.sensitive ?? (picker().resolveSensitive ? picker().resolveSensitive(j.cwd) : picker().isSensitive(j.cwd)), model = j.model.slice(5);
    const route = routes(sensitive, j.policy?.group || j.pick?.level).get(model);
    if (!route) throw Error();
    const { group, sensitive: restricted, mins, ...limits } = j.policy || gatewayPolicy(j, getCfg(), route.group, sensitive);
    if (group !== route.group) throw Error();
    const headers = adminHeaders(dir);
    j.gatewayLease = 'issuing';
    if (!save()) { delete j.gatewayLease; throw Error(); }
    const policy = { name: 'OpenCode ' + j.id, runId: j.id, groups: [group], sensitive: restricted,
      expiresAt: (j.startedAt || now()) + (mins + 10) * 60000, ...limits };
    let issued;
    try { issued = await send('POST', '/_vpsc/keys', headers, policy); } catch (e) {
      // 明确拒绝或未连接时没有签出 key。其余断线保留签发记录，供恢复核对。
      if (e.status || e.cause?.code === 'ECONNREFUSED') { delete j.gatewayLease; save(); }
      const err = Error('网关签发失败' + (e.status ? `（HTTP ${e.status}）` : ''));
      if (e.status) err.status = e.status;
      if (e.cause) err.cause = e.cause;
      throw err;
    }
    const { id, key } = issued;
    if (!id || typeof key !== 'string' || !key) throw Error();
    j.gatewayLease = id;
    beat('gateway-key', true, '本单网关 key 已签发');
    if (!save() || j.cancelled) throw Error();
    // 本地只看元数据；以网关实际装入的上游为准。混合组可能只剩 Anthropic 可用。
    const models = async () => {
      const { data } = await send('GET', '/v1/models', { authorization: 'Bearer ' + key });
      const ids = new Set(data.map(m => m.id));
      if (!ids.has(model) || !route.list.some(c => ids.has(c.ref))) throw Error();
      return data;
    };
    const data = await models();
    if (j.cancelled) throw Error();

    // socket 是本单私有的能力。OpenCode 读环境引用，真正的 bearer 只在宿主发往网关时加上，
    // 即使执行者把自己的环境、配置写回工作树或输出，也拿不到可复用的 key。
    const alias = 'socket-' + (node || loopback ? require('node:crypto').randomUUID() : id);
    const proxyPort = port();
    const proxy = openProxy(proxyPort, (options, cb) => {
      options.port = port(); options.headers.host = '127.0.0.1:' + options.port;
      options.headers.authorization = 'Bearer ' + key;
      delete options.headers['x-api-key'];
      return http.request(options, cb);
    }, loopback ? 0 : RELAY, headers => port() > 0 && headers.authorization === 'Bearer ' + alias);
    const socket = loopback ? undefined : path.join(j.tmp, 'gateway.sock');
    const sensitiveOutput = value => [alias, key, headers['x-vpsc-token']].some(s =>
      value.includes(s) || Buffer.isBuffer(value) && value.includes(Buffer.from(s, 'utf16le')));
    const lease = { proxy, socket, alias, probe: models, sensitiveOutput };
    active.set(j, lease);
    await proxy.listen(loopback ? { host: '127.0.0.1', port: 0 } : socket);
    const relay = loopback ? proxy.server.address().port : RELAY;
    const config = JSON.stringify({ provider: { vpsc: {
      npm: '@ai-sdk/openai-compatible', options: { baseURL: 'http://127.0.0.1:' + relay + '/v1', apiKey: '{env:VPSC_GATEWAY_AUTH}' },
      models: Object.fromEntries(data.map(m => [m.id, { name: m.id }]))
    } } });
    lease.config = config;
    if (j.cancelled) throw Error();
  }
  async function fallback(j) {
    if (j.exam) throw Error('重考指定的网关模型不可用');
    const level = j.model.match(/^vpsc\/group\/(light|mid|heavy)$/)?.[1] || j.pick?.level;
    const legacy = await picker().pick({ ...j, model: '', level }, { role: j.role, legacy: true });
    const isSens = picker().resolveSensitive ? picker().resolveSensitive(j.cwd) : picker().isSensitive(j.cwd);
    if (!legacy.model && isSens) throw Error('网关不可用，敏感目录没有可用的付费备用模型');
    j.model = legacy.model; j.effort = legacy.effort;
    if (j.segs?.length) cutSegment(j, 'unavailable');
    log(j, '网关不可用，沿用原选模型逻辑' + (j.model ? '：' + j.model : ''));
  }
  async function retryUnavailable(j) {
    const lease = active.get(j);
    if (!lease) return false;
    try { await lease.probe(); return false; }
    catch (e) {
      // 到期、吊销、预算等策略拒绝必须生效。只有服务离线或明确未配置才走旧路。
      if (e.status && e.status !== 503) return false;
      await finish(j);
      if (j.cancelled) return false;
      beforeFallback.set(j, { ...j.tok });
      await fallback(j);
      return true;
    }
  }
  function start(j) {
    if (opening.has(j)) return opening.get(j);
    if (!usesGateway(j) || active.has(j) || j.cancelled) return;
    const pending = issue(j).catch(async e => {
      if (!j.cancelled && (!j.gatewayLease || j.gatewayLease === 'issuing')) beat('gateway-key', false, '网关签发失败');
      await settle(j);
      if (e.status === 429) throw Error('网关预算已用完（429）');
      if (e.status === 401 || e.status === 403) throw Error(`本单网关 key 已失效或未授权（${e.status}）`);
      if (node) throw Error('本机网关无法签发本单');
      if (!j.cancelled) await fallback(j);
    }).finally(() => opening.delete(j));
    opening.set(j, pending);
    return pending;
  }
  function mount(j, mounts, fds) {
    const lease = active.get(j);
    if (!lease || !usesGateway(j)) return;
    mounts.push('--ro-bind', lease.socket, '/run/vpsc-gateway.sock', '--setenv', 'VPSC_GATEWAY_PORT', String(RELAY),
      '--setenv', 'VPSC_GATEWAY_AUTH', lease.alias, '--ro-bind-data', String(3 + fds.length), '/home/worker/.config/opencode/opencode.jsonc');
    return { data: lease.config };
  }
  function usageFields(j) {
    const before = beforeFallback.get(j);
    if (!before) return {};
    const tok = {};
    for (const f of ['in', 'out', 'cached']) tok[f] = Math.max(0, (j.tok?.[f] || 0) - (before[f] || 0));
    return { legacyTok: tok };
  }
  function connection(j) {
    const lease = active.get(j);
    if (lease?.config) return { alias: lease.alias, config: lease.config, sensitive: lease.sensitiveOutput, ...(lease.socket && { socket: lease.socket, relay: RELAY }) };
  }
  async function syncVps(center) {
    if (offline) return;
    let config;
    try { config = JSON.parse(privateText(path.join(dir, 'gateway.json'), 20 << 20)); }
    catch { return; }
    if (!config.providers?.some(p => p.plan?.account)) return;
    const report = await admin('GET', '/_vpsc/sync');
    if (report.length) await send('POST', '/_vpsc/sync', adminHeaders(dir), center.exchange('vps', report, true));
  }
  return { routes, start, finish, detail, connection, syncVps, mount, retryUnavailable, usageFields,
    slotStatus: () => offline ? null : slotStatus({ dir, port: port(), call }),
    overview: () => offline ? { state: 'unconfigured' } : overview({ dir, port: port(), call }),
    calibrate: (id, values) => calibrate({ dir, port: port(), call }, id, values) };
}
module.exports = { slotStatus, cachedSlotStatus, flowGateway, usesGateway, gatewayPolicy, routeMap, request, adminHeaders, overview, calibrate, budgets };
