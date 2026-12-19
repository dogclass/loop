'use strict';
// 回环云端账号（第 4a 批 ④）：只有回环版有。登录走设备码（同 gh auth login），客户端不碰登录方式：
// 点「登录云端」→ 显示 8 位码并打开浏览器 → 用户在网页登录、核对码、点确认 → 这里轮询拿到设备令牌。
// 设备令牌和信号令牌一样存成私密文件（cloud-device.token），不进日志、不进页面；cloud.json 只放邮箱、设备 id、提示记录。
// 登录后看板的信号清单自动指向 <云端>/v1/feed；用户手配过 signalFeed 的不覆盖（flow.js 判断）。
const fs = require('fs');
const os = require('os');
const path = require('path');
const { readResponseJson } = require('./jsonfile.js');

// 和 VPS 版共用默认云端；回环设置页另填的地址（cloud.json 的 base）优先。
const { OFFICIAL_BASE, defaultCloudBase: defaultBase, checkCloudBase: checkBase } = require('./features.js');
const DEFAULT_BASE = defaultBase();
const ID = /^[\w-]{1,40}$/;

function readVersion() { try { return fs.readFileSync(path.join(__dirname, '..', 'VERSION'), 'utf8').trim(); } catch { return ''; } }

function quotaText(q) {
  if (!q) return '';
  if (q.held) return `回环云端本月免费额度已用完，${q.held} 条信号留在云端，下月 1 日或拿到奖励后自动补进来。`;
  return `回环云端本月免费额度已用 ${q.used} / ${q.limit} 条（80% 以上）。超了也照收，只是先留在云端，下月 1 日或拿到奖励后补进看板。`;
}

// 云端的隐私政策有重大变更、还没同意（云端回 428 或 /v1/me 里 pending）时记下的样子：版本、链接、摘要。只认 https 链接、点分数字版本
function policyOf(x) {
  const version = String(x?.policy ?? x?.version ?? '');
  if (!/^\d{1,6}(\.\d{1,6}){0,3}$/.test(version)) return null;
  const url = typeof x.url === 'string' && /^https:\/\/[^\s]{1,300}$/.test(x.url) ? x.url : null;
  return { version, url, summary: typeof x.summary === 'string' ? x.summary.slice(0, 500) : '' };
}

const liveClouds = new Map();
const cloudDirKey = (dir) => {
  const r = path.resolve(dir);
  return process.platform === 'win32' ? r.toLowerCase() : r;
};
function tokensFor(dir, platform = require('./platform/index.js')) {
  if (!dir) return [];
  const key = cloudDirKey(dir);
  const live = liveClouds.get(key);
  if (live) {
    const out = [];
    try { const t = live.token?.(); if (t) out.push(t); } catch { /* 忽略令牌读取异常 */ }
    try { const r = live.relayToken?.(); if (r) out.push(r); } catch { /* 忽略中继令牌读取异常 */ }
    return [...new Set(out)];
  }
  const out = [];
  try {
    const t = String(platform.privateRead(path.join(dir, 'cloud-device.token'), 0o600) || '').trim();
    if (t && !/\s/.test(t)) out.push(t);
  } catch { /* 没有设备令牌 */ }
  try {
    const saved = JSON.parse(platform.privateRead(path.join(dir, 'cloud-relay.token'), 0o600));
    if (typeof saved?.token === 'string' && /^lr1_[\w-]{43}$/.test(saved.token)) out.push(saved.token);
  } catch { /* 没有中继令牌 */ }
  return [...new Set(out)];
}

module.exports = function cloudAccount({ dir, platform = require('./platform/index.js'), fetchImpl = (...a) => fetch(...a), now = Date.now,
  version = readVersion(), timeout = 15000, autoPoll = true, wait = (ms) => new Promise((r) => setTimeout(r, ms)), quota = () => null,
  policyEvery = 6 * 3600e3 }) {
  const stateFile = path.join(dir, 'cloud.json'), tokenFile = path.join(dir, 'cloud-device.token');
  const relayFile = path.join(dir, 'cloud-relay.token');
  let st = {}; try { st = JSON.parse(fs.readFileSync(stateFile, 'utf8')) || {}; } catch { /* 第一次 */ }
  let tok = null, pending = null, note = '', generation = 0;
  function assertCurrent(id) {
    if (id !== generation) throw Object.assign(Error('云端登录已切换，请刷新后再试'), { status: 409 });
  }
  const save = (next = st) => platform.privateWrite(stateFile, JSON.stringify(next));
  const base = () => st.base || DEFAULT_BASE;
  function token() {
    if (tok !== null) return tok;
    try { tok = String(platform.privateRead(tokenFile, 0o600) || '').trim(); } catch { tok = ''; }
    if (/\s/.test(tok)) tok = '';
    return tok;
  }
  const loggedIn = () => Boolean(st.email && token());

  // 未登录时按需领取，只用于手机接力。令牌连同签发它的站点单独私存，绝不作为账号或信号凭据。
  let guest = null, issuing = null;
  const validGuest = t => typeof t === 'string' && /^lr1_[\w-]{43}$/.test(t);
  function relayToken() {
    if (loggedIn()) return token();
    if (guest === null) {
      guest = '';
      try {
        const saved = JSON.parse(platform.privateRead(relayFile, 0o600));
        if (saved.base === base() && validGuest(saved.token)) guest = saved.token;
      } catch { /* 还没配过手机 */ }
    }
    return guest;
  }
  function forgetRelay() {
    guest = '';
    try { fs.rmSync(relayFile, { force: true }); } catch { /* 已失效，旧站点的令牌也不会发给新站点 */ }
  }
  async function issueRelay() {
    const id = generation;
    let r;
    try { r = await call('POST', '/v1/relay/device', {}, false); }
    catch (e) {
      if (e.status === 404) throw Object.assign(Error('回环云端还没开通免登录扫码，等云端更新后再试'), { status: 404 });
      if (e.code === 'rate_limited' || e.code === 'relay_full') {
        const when = e.code === 'rate_limited' ? '一小时后' : '稍后';
        throw Object.assign(Error('这段时间扫码的电脑太多了，请' + when + '再试。也可以先登录云端账号再扫码。'), { status: 429 });
      }
      if (e.status === 502 && !e.code) throw Object.assign(Error('连不上回环云端，请检查电脑网络，稍后再点「用手机扫码」'), { status: 502 });
      throw e;
    }
    assertCurrent(id);
    if (!validGuest(r.token)) throw Object.assign(Error('云端没能准备好扫码，请稍后重试'), { status: 502 });
    try { platform.privateWrite(relayFile, JSON.stringify({ base: base(), token: r.token })); }
    catch { throw Error('这台电脑没能保存配对信息，请检查磁盘空间和写入权限后再试'); }
    guest = r.token;
  }
  function ensureRelay() {
    if (relayToken()) return;
    // 没有配过手机，登录请求已经发出时，等这一轮结果，避免另外领到一台电脑的身份。
    if (pending?.polling) return pending.polling.then(ensureRelay);
    return issuing ||= issueRelay().finally(() => { issuing = null; });
  }
  function relayExpired(sent, reason) {
    if (!sent) return;
    if (reason === 'relay_expired' && sent === guest) forgetRelay();
    if (reason === 'device_revoked' && loggedIn() && sent === token()) {
      dropLogin('这台电脑已退出云端。接收业务消息要重新登录，用手机扫码不用登录。');
    }
  }
  function dropLogin(why) {
    generation++;
    pending = null;
    try { fs.rmSync(tokenFile, { force: true }); } catch { /* 没有就算了 */ }
    tok = '';
    delete st.email; delete st.deviceId; delete st.at; delete st.space;
    delete st.warned; delete st.firstClose;
    delete st.policy; delete st.policyLater; // 换了身份要重新问云端
    try { save(); } catch { /* 下次再存 */ }
    note = why || '';
  }

  // ---- 隐私政策重新同意（cloud/policy.js）：云端回 428 或 /v1/me 显示 pending 时记下；记着的时候云端功能先停
  // （信号清单、修复验证、信号源、手机接力），本机功能照常。回环窗口弹一次窗（loop-policy.js），选「暂不」就不再弹，只在云端卡片上提示。
  function policyRequired(x) {
    const p = policyOf(x);
    if (!p) return;
    if (JSON.stringify(st.policy) === JSON.stringify(p)) return;
    st.policy = p;
    try { save(); } catch { /* 内存里先记着 */ }
  }
  function policyCleared() {
    if (!st.policy && !st.policyLater) return;
    delete st.policy; delete st.policyLater;
    try { save(); } catch { /* 下次再存 */ }
  }
  const policyBlocked = () => Boolean(st.policy);
  const blockedError = () => Object.assign(Error('云端服务的隐私政策和用户协议有重要更新，同意后才能继续使用云端功能'), { status: 428, code: 'policy_required' });
  async function policyAgree(v) {
    if (!st.policy) return;
    if (String(v || '') !== st.policy.version) throw Object.assign(Error('政策版本对不上，请刷新后再看一遍'), { status: 409 });
    const auth = loggedIn() ? true : relayToken();
    if (!auth) { policyCleared(); return; } // 免登录身份已经没了：下次配对时云端会再问
    try { await call('POST', '/v1/me/consent', { version: st.policy.version }, auth); }
    catch (e) {
      // 云端在这期间又升了版本：换成新版本再给用户看
      if (e.code === 'policy_stale' && e.extra?.policy) { policyRequired({ ...st.policy, policy: e.extra.policy }); delete st.policyLater; }
      throw e;
    }
    policyCleared();
    note = '已同意新版隐私政策和用户协议，云端功能已恢复';
  }
  function policyLater() {
    if (!st.policy) return;
    st.policyLater = st.policy.version;
    try { save(); } catch { /* 只是不再弹窗 */ }
  }
  // 登录了才查：/v1/me 不收免登录身份，免登录的只靠配对、收发时的 428
  async function checkPolicy() {
    if (!loggedIn()) return;
    try {
      const id = generation, me = await call('GET', '/v1/me');
      assertCurrent(id);
      if (me.policy?.pending) policyRequired({ ...me.policy, policy: me.policy.version }); else if (me.policy) policyCleared();
    } catch { /* 连不上下次再查 */ }
  }
  if (autoPoll) {
    const first = setTimeout(checkPolicy, 5000); first.unref?.();
    const every = setInterval(checkPolicy, policyEvery); every.unref?.();
  }

  async function call(method, p, body, auth = true) {
    const id = generation;
    let r;
    const bearerToken = typeof auth === 'string' ? auth : auth ? token() : '';
    try {
      r = await fetchImpl(new URL(p, base()), { method, redirect: 'error', signal: AbortSignal.timeout(timeout),
        headers: { 'x-loop-client': version || '0', ...(body ? { 'content-type': 'application/json' } : {}), ...(bearerToken ? { authorization: 'Bearer ' + bearerToken } : {}) },
        body: body ? JSON.stringify(body) : undefined });
    } catch { assertCurrent(id); throw Object.assign(Error('连不上回环云端（' + base() + '），看看网络'), { status: 502 }); }
    let data;
    try { data = await readResponseJson(r, 4 * 1024 * 1024); }
    catch (e) {
      assertCurrent(id);
      if (r.ok) throw e.status === 502 ? e : Object.assign(Error('读取回环云端响应失败'), { status: 502 });
    }
    assertCurrent(id); // 旧登录的 401 和成功结果都不能影响当前登录
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      if (r.ok) throw Object.assign(Error('回环云端响应格式不对'), { status: 502 });
      data = {};
    }
    if (!r.ok) {
      if (auth === true && r.status === 401) dropLogin('这台电脑的云端登录已失效（可能在网页上让它退出了），重新点「登录云端」');
      else if (typeof auth === 'string' && r.status === 401) relayExpired(bearerToken, data.error === 'device_revoked' ? 'device_revoked' : 'relay_expired');
      if (r.status === 428) policyRequired(data);
      const msg = typeof data.message === 'string' ? data.message.slice(0, 200) : '回环云端返回 HTTP ' + r.status;
      throw Object.assign(Error(msg), { status: [400, 401, 403, 404, 409, 428].includes(r.status) ? r.status : 502, code: data.error, extra: data });
    }
    return data;
  }

  // ---- 设备码登录
  const pendingView = () => pending && { userCode: pending.userCode, verifyUrl: pending.verifyUrl, expiresAt: pending.exp, error: pending.error || '' };
  async function start() {
    if (loggedIn()) throw Object.assign(Error('已经登录了；要换账号先退出'), { status: 409 });
    if (pending && !pending.error && pending.exp > now()) return pendingView();
    const id = ++generation;
    const name = (os.hostname() || '一台电脑').slice(0, 40) + ' · 回环 ' + (version || '');
    const r = await call('POST', '/v1/device/start', { name }, false);
    assertCurrent(id);
    // 打开的网页必须是同一个云端，防止被改过的地址带去别的站
    if (typeof r.verifyUrl !== 'string' || new URL(r.verifyUrl).origin !== base() || typeof r.deviceCode !== 'string' || !/^[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(r.userCode)) {
      throw Object.assign(Error('回环云端返回的登录信息不对'), { status: 502 });
    }
    pending = { deviceCode: r.deviceCode, userCode: r.userCode, verifyUrl: r.verifyUrl, interval: Math.max(1, Number(r.interval) || 5) * 1000,
      exp: now() + Math.max(60, Number(r.expiresIn) || 600) * 1000, error: '' };
    note = '';
    if (autoPoll) loop(pending);
    return pendingView();
  }
  // 返回 true = 这一轮结束了（登上、被拒、过期）
  async function pollOnce() {
    const p = pending;
    if (!p || p.error) return true;
    return p.polling ||= pollPending(p).finally(() => { p.polling = null; });
  }
  async function pollPending(p) {
    if (p.exp <= now()) { p.error = '登录码过期了，重新点「登录云端」'; return true; }
    try {
      if (issuing) await issuing.catch(() => {}); // 同时点了扫码：先等令牌落盘，免得登录漏掉已有配对
      if (pending !== p) return true;
      const relay = relayToken();
      const r = await call('POST', '/v1/device/poll', { deviceCode: p.deviceCode, ...(relay && { relayToken: relay }) }, false);
      if (pending !== p) return true;
      if (typeof r.token !== 'string' || !/^lc1_[\w-]{20,}$/.test(r.token)) throw Object.assign(Error('回环云端返回的令牌不对'), { code: 'bad_token' });
      const next = { ...st, email: String(r.email || '').slice(0, 254), deviceId: String(r.deviceId || '').slice(0, 60), at: now() };
      delete next.space; delete next.warned; delete next.firstClose;
      if (!next.email) throw Error('回环云端未返回登录邮箱，请重新登录');
      try {
        platform.privateWrite(tokenFile, r.token);
        save(next);
      } catch {
        tok = '';
        try { fs.rmSync(tokenFile, { force: true }); } catch { /* 下面提示用户核对设备 */ }
        throw Error('本机保存云端登录失败，请检查磁盘和权限，到云端账号页核对设备后重新登录');
      }
      generation++;
      tok = r.token;
      st = next;
      if (relay) forgetRelay();
      pending = null; note = '已登录回环云端';
      try { await live(); } catch { /* 空间下次打开设置页再取；单空间账号清单不带 space 也能拉 */ }
      return true;
    } catch (e) {
      if (pending !== p) return true;
      if (e.code === 'authorization_pending') return false;
      if (e.code === 'slow_down') { p.interval = Math.max(p.interval + 5000, (Number(e.extra?.interval) || 0) * 1000); return false; }
      if (e.status === 502 && !e.code) return false; // 网断了：接着等，码过期前恢复就行
      p.error = e.message;
      return true;
    }
  }
  async function loop(p) {
    while (pending === p && !p.error) {
      await wait(p.interval);
      if (pending !== p) return;
      if (await pollOnce()) return;
    }
  }
  function cancel() {
    if (loggedIn()) return; // 已过期的取消按钮不能撤销进行中的退出
    generation++; pending = null; note = '';
  }

  async function logout() {
    const id = ++generation;
    pending = null;
    let msg = '已退出回环云端';
    if (loggedIn()) {
      try { await call('POST', '/v1/devices/revoke', {}); }
      catch (e) { if (e.status !== 401) msg = '本机已退出；云端没连上，到云端账号网页上让这台电脑退出更稳妥'; }
    }
    if (id === generation) dropLogin(msg);
  }

  function setBase(raw) {
    if (loggedIn() || pending) throw Object.assign(Error('先退出云端再改地址'), { status: 409 });
    const next = { ...st }, b = raw ? checkBase(raw) : DEFAULT_BASE;
    const changed = b !== base();
    if (b === DEFAULT_BASE) delete next.base; else next.base = b;
    if (changed) { delete next.policy; delete next.policyLater; }
    save(next);
    if (changed) forgetRelay();
    st = next;
    generation++;
  }

  // ---- 登录后：空间、额度、信号源（管理空间的第一个，多空间以后再做）
  async function live() {
    const id = generation;
    const me = await call('GET', '/v1/me');
    assertCurrent(id);
    const sp = (me.spaces || []).find((x) => x.role === 'owner' || x.role === 'admin') || (me.spaces || [])[0] || null;
    const sid = sp ? String(sp.id) : '';
    if (sp && !ID.test(sid)) throw Object.assign(Error('云端返回的空间编号不对'), { status: 502 });
    if ((st.space || '') !== sid) { st.space = sid; delete st.warned; try { save(); } catch { /* 下次再存 */ } }
    const out = { email: me.user && me.user.email, space: sp && { id: sp.id, name: sp.name, role: sp.role, paused: !!sp.paused, quota: sp.quota || null } };
    if (me.policy?.pending) policyRequired({ ...me.policy, policy: me.policy.version }); else if (me.policy) policyCleared();
    if (policyBlocked()) return out; // 信号源要 428，先不拉
    if (sp && sp.role !== 'member') out.sources = (await call('GET', `/v1/spaces/${encodeURIComponent(sp.id)}/sources`)).list.map((x) => ({ ...x, ingestUrl: new URL('/in/' + x.id, base()).href }));
    return out;
  }
  async function source(action, b) {
    const id = generation;
    const me = await live();
    assertCurrent(id);
    if (policyBlocked()) throw blockedError();
    if (!me.space || me.space.role === 'member') throw Object.assign(Error('只有空间管理员能管信号源'), { status: 403 });
    if (action === 'source-create') return call('POST', `/v1/spaces/${encodeURIComponent(me.space.id)}/sources`, { name: String(b.name || '') });
    if (!ID.test(String(b.id || ''))) throw Object.assign(Error('信号源编号不对'), { status: 400 });
    if (action === 'source-rotate') return { ...(await call('POST', `/v1/sources/${b.id}/rotate`, {})), ingestUrl: new URL('/in/' + b.id, base()).href };
    await call('POST', `/v1/sources/${b.id}/delete`, {});
    return { ok: true };
  }

  // ---- 额度提示：80% 或有留在云端的，「需要你处理」里出一条；打开设置页的云端卡片就算看过，这个月这一档不再提
  const warnKey = (q) => q && (q.held ? q.month + ':held' : q.limit && q.used >= q.limit * 0.8 ? q.month + ':80' : '');
  function needs() {
    const q = quota();
    const k = loggedIn() && warnKey(q);
    return k && st.warned !== k ? [{ kind: 'cloud-quota', id: k, title: quotaText(q), at: now() }] : [];
  }
  function seen() { const k = warnKey(quota()); if (k && st.warned !== k) { st.warned = k; try { save(); } catch { /* 下次再提 */ } } }

  // ---- 修复验证（第 4b 批）：信号成的单修好合进了代码 → 报给云端，回云端的盯守状态。
  // 单子上存的是清单项 id（问题 id.序号），从最新的往前试；不是云端来的信号云端回 404，换下一条，全不是回 false（不走修复验证）。
  // 连不上回 null（看板留着下次拉清单后再报）。云端顺带判「第一次闭环」奖励
  async function eachProblem(ids, p) {
    if (!loggedIn() || !Array.isArray(ids)) return false;
    if (policyBlocked()) throw blockedError(); // fixed 收到后回 null，看板留着同意后再报
    const login = generation;
    for (const id of ids.slice(-5).reverse()) {
      assertCurrent(login);
      if (typeof id !== 'string' || !/^[\w.:-]{1,64}$/.test(id)) continue;
      try { return await call('POST', p, { problem: id }); } catch (e) { if (e.status !== 404) throw e; }
    }
    return false;
  }
  async function fixed(ids) {
    const login = generation;
    let r;
    try { r = await eachProblem(ids, '/v1/problems/fixed'); assertCurrent(login); } catch { return null; }
    if (!r) return false;
    if (r.granted) { st.firstClose = { at: now(), granted: true }; try { save(); } catch { /* 只是提示 */ } note = '第一次闭环：回环云端奖励了额度'; }
    return r.watch || null;
  }
  // 单子上点「已发版」：错误原样抛给看板（409 = 已经不在等发版）
  async function markLive(ids) {
    const r = await eachProblem(ids, '/v1/problems/live');
    if (!r) throw Object.assign(Error('回环云端找不到这张单的信号'), { status: 404 });
    return r.watch;
  }
  // 回复只认签名时那张单对应的一个问题。过期或找不到时不能改投到同指纹的旧问题。
  async function reply({ problem, text, mode }) {
    if (!loggedIn()) throw Object.assign(Error('请先登录回环云端'), { status: 401 });
    if (policyBlocked()) throw blockedError();
    return call('POST', '/v1/problems/reply', { problem, text, mode });
  }

  function status() {
    return { base: base(), defaultBase: DEFAULT_BASE, custom: Boolean(st.base), loggedIn: loggedIn(), email: loggedIn() ? st.email : '', at: st.at || null,
      login: pendingView(), note, quota: loggedIn() ? quota() : null,
      // prompt：回环窗口该不该弹窗（同一版本选过「暂不」就不再弹）
      policy: st.policy ? { ...st.policy, prompt: st.policyLater !== st.policy.version } : null };
  }

  // 路由：GET 看状态（live=1 时连云端取空间、额度、信号源；seen=1 记下看过额度提示），POST 带 action
  async function handle(M, q, body0) {
    try {
      if (M === 'GET') {
        if (q.get('seen') === '1') seen();
        let extra = {};
        if (loggedIn() && q.get('live') === '1') { try { extra = await live(); } catch (e) { extra = { liveError: e.message }; } }
        return [200, { ...extra, ...status() }]; // 状态在连过云端之后算：令牌失效时这一次就显示已退出
      }
      const b = await body0();
      switch (b.action) {
        case 'login': return [200, { ...status(), login: await start() }];
        case 'login-poll': await pollOnce(); return [200, status()];
        case 'login-cancel': cancel(); return [200, status()];
        case 'logout': await logout(); return [200, status()];
        case 'base': setBase(b.base); return [200, status()];
        case 'source-create': case 'source-rotate': case 'source-delete': return [200, await source(b.action, b)];
        case 'policy-agree': await policyAgree(b.version); return [200, status()];
        case 'policy-later': policyLater(); return [200, status()];
        default: return [400, { error: '不认识的操作' }];
      }
    } catch (e) { return [e.status || 400, { error: e.message }]; }
  }

  // 待同意新版政策时 feedUrl 给空：看板当作没接云端清单，不去撞 428
  const api = { handle, status, token: () => (loggedIn() ? token() : ''), feedUrl: () => (loggedIn() && !policyBlocked() ? new URL('/v1/feed' + (st.space ? '?space=' + st.space : ''), base()).href : ''),
    loggedIn, base, relayToken, ensureRelay, relayExpired, start, pollOnce, cancel, logout, setBase, live, needs, seen, fixed, markLive, reply,
    policyRequired, policyBlocked, policyAgree, policyLater, checkPolicy };
  if (dir) liveClouds.set(cloudDirKey(dir), api);
  return api;
};
module.exports.DEFAULT_BASE = DEFAULT_BASE;
module.exports.OFFICIAL_BASE = OFFICIAL_BASE;
module.exports.defaultBase = defaultBase;
module.exports.checkBase = checkBase;
module.exports.quotaText = quotaText;
module.exports.tokensFor = tokensFor;
