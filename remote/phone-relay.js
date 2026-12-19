'use strict';
// 手机接力 · 电脑端（只有回环版，扫码不需要先登录）。
// 浏览器只走云端（cloud/relay.js）。电脑打开「家里直连」后，安卓可以用同一条加密通道直送分片。
// - 加密：每台手机一把 32 字节密钥，电脑生成、放在二维码网址 # 后面（不发给服务器），两边 AES-256-GCM；
//   附加数据写明手机 id 和方向，防止把消息原样转回去。手机的指令带随机数和时间：超过 5 分钟、10 分钟内重复的一律丢掉。
//   这只防转发的一方：云端看不到密文里的内容，也改不了、重放不了。
// - 谁能批准（审计 C4-1）：浏览器扫码打开的网页本身由云端下发，云端被攻破就能换掉页面，读走二维码里的密钥、
//   借页面里存的密钥发任意指令。所以浏览器配对的手机只给「看 + 批 test / build + 停下 / 拒绝」，
//   派写单、批准合入、Code 会话的新建 / 发送 / 批准都回电脑（local/phone-access.js 的 browserBlock）。
//   安卓 App 的外壳随安装包、在线更新验签，不受云端影响，照旧全权。
//   是不是 App 只看电脑上点的是哪个按钮：pair({ app: true }) 在本机密钥文件里记 app，云端和手机都改不了；
//   没有这个标记的旧配对一律按浏览器算。手机自报的 direct / ui 只用来选通道，不决定权限。
// - 旧页继续收看板、详情和日志增量。新页握手后只按需取界面和调用本机接口，分片、确认和回执见 local/phone-channel.js。
const crypto = require('crypto');
const path = require('path');
const { readResponseJson } = require('./jsonfile.js');

function readVersion() { try { return require('fs').readFileSync(path.join(__dirname, '..', 'VERSION'), 'utf8').trim(); } catch { return ''; } }

const SNAP_EVERY = 2000;
const PULL_TIMEOUT = 35000;
const SKEW = 5 * 60e3;
const NONCE_TTL = 10 * 60e3;
const DIRECT_CHECK = 2000;
const PATCH_MAX = 200 * 1024;
const LOG_TAIL = 30 * 1024;
const DATA_MAX = 360000;
const AAD = (phone, dir) => Buffer.from(`loop-relay:v1:${phone}:${dir}`);

// 消息格式：base64url(iv 12 字节 | 密文 | GCM 标签 16 字节)，和浏览器 WebCrypto 的 AES-GCM 输出（密文后接标签）一致
function seal(key, phone, dir, obj) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(AAD(phone, dir));
  const ct = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
  return Buffer.concat([iv, ct, c.getAuthTag()]).toString('base64url');
}
function unseal(key, phone, dir, data) {
  const raw = Buffer.from(String(data), 'base64url');
  if (raw.length < 29) throw Error('太短');
  const d = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
  d.setAAD(AAD(phone, dir));
  d.setAuthTag(raw.subarray(raw.length - 16));
  return JSON.parse(Buffer.concat([d.update(raw.subarray(12, raw.length - 16)), d.final()]).toString('utf8'));
}

const tail = (s, n) => { s = String(s || ''); return s.length > n ? s.slice(-n) : s; };
const short = (s, n) => String(s || '').slice(0, n);
const err = (msg, status = 400) => Object.assign(Error(msg), { status });

module.exports = function phoneRelay({ dir, cloud, handle, onRevoke, waiting, features = require('./features.js').enabled('loop'), platform = require('./platform/index.js'), fetchImpl = (...a) => fetch(...a),
  now = Date.now, autoRun = true, version = readVersion(), every = SNAP_EVERY, pullTimeout = PULL_TIMEOUT, wait = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const keyFile = path.join(dir, 'relay-keys.json');
  // 每条中继消息、每次直连都要核对磁盘上的密钥。Windows 的受保护读取要同步起 PowerShell，
  // 所以按文件身份、大小、修改时间缓存，文件一变（含被删、被改写）就重新读取。
  const readKeyText = 'cachedPrivateRead' in platform ? platform.cachedPrivateRead() : () => platform.privateRead(keyFile, 0o600);
  function readKeys() {
    let data;
    try { data = { phones: {}, pending: {}, ...JSON.parse(readKeyText(keyFile) || '{}') }; }
    catch (e) { if (e.code === 'ENOENT') return { phones: {}, pending: {} }; throw e; }
    if ([data.phones, data.pending].some(v => !v || typeof v !== 'object' || Array.isArray(v))) throw Error('手机配对记录不完整');
    return data;
  }
  let keys = { phones: {}, pending: {} };
  try { keys = readKeys(); } catch { /* 本机无法读到密钥，不启用旧配对 */ }
  const keyIds = () => [...Object.keys(keys.phones), ...Object.keys(keys.pending)];
  let savedIds = keyIds();
  function saveKeys() {
    // 不能因另一台手机扫码或握手，把本机已经删掉的密钥从内存写回去。
    if (savedIds.length) {
      const disk = readKeys();
      for (const id of savedIds) {
        const entry = keys.phones[id] || keys.pending[id];
        if (entry && (disk.phones[id] || disk.pending[id])?.key !== entry.key) drop(id);
      }
    }
    platform.privateWrite(keyFile, JSON.stringify(keys));
    savedIds = keyIds();
  }
  const per = new Map(); // phoneId → { snap: 上次推的快照哈希, open, sent: { sig, logLen, logEnd } }
  let online = new Set(), running = false, timer = null, lastOk = 0, lastErr = '', pushing = null, stopped = false;

  const keyOf = (id) => (Object.hasOwn(keys.phones, id) ? Buffer.from(keys.phones[id].key, 'base64url') : null);
  // 只认本机记下的 true。旧配对、标记被改成别的值，都按浏览器算。
  const isApp = (id) => typeof id === 'string' && Object.hasOwn(keys.phones, id) && keys.phones[id].app === true;
  const paired = () => Object.keys(keys.phones).length > 0;
  const relayToken = () => cloud.relayToken ? cloud.relayToken() : cloud.token();
  // 云端政策有重大变更、还没同意时先不连（cloud-account.js 记着，同意后设置页或弹窗再叫 ensure）
  const eligible = () => paired() && Boolean(relayToken()) && !stopped && !cloud.policyBlocked?.();
  const isPaired = id => typeof id === 'string' && Object.hasOwn(keys.phones, id) && eligible();
  const reminders = require('./phone-push.js')({ dir, platform, handle, call, now, token: relayToken });
  let remindedAt = -Infinity;
  const st = (id) => { let x = per.get(id); if (!x) per.set(id, x = { snap: '', open: '', sent: null }); return x; };
  const outbox = new Map();
  const queue = (id, m, newWindow = false) => {
    if (!eligible() || !keys.phones[id]) return;
    let a = outbox.get(id) || [];
    // 同一轮拉取可能拿到掉线前后的多次确认。只保留最后一个窗口，不让重试挤掉手机没收到的片。
    if (newWindow) a = a.filter(x => x.k !== 'response');
    if (m.k === 'ack' || m.k === 'working') a = a.filter(x => x.rid !== m.rid || x.k !== m.k);
    if (m.k === 'welcome') a = a.filter(x => !['welcome', 'response', 'ack', 'working'].includes(x.k));
    if (['counts', 'changed', 'routes', 'routesChanged'].includes(m.k)) a = a.filter(x => x.k !== m.k); // 离线积压时各留一条
    a.push(m); outbox.set(id, a);
  };
  // 只经原有加密队列唤醒新版前台，不带会话信息或操作结果。手机按自己的权限补读。
  function changed(except) {
    if (!eligible()) return;
    for (const id of online) if (id !== except && keys.phones[id]?.ui) queue(id, { k: 'changed' });
    if (outbox.size) void flush();
  }
  const access = require('../local/phone-access.js');
  let generation = 0, retryAt = 0;
  const direct = require('../local/phone-direct.js').phoneDirect({ dir, platform, exchange: directExchange, changed() {
    for (const id of online) if (per.get(id)?.android) queue(id, { k: 'routesChanged' });
    if (outbox.size) void flush();
  } });
  const channel = require('../local/phone-channel.js').channel({ dir, platform, now, handle, features, seal, unseal, keyOf, queue, isApp,
    directReady: () => direct.status().directReady });
  function disconnect() {
    generation++;
    retryAt = 0;
    lastOk = 0;
    online.clear();
    outbox.clear();
    channel.stop();
  }
  let localRoutes;
  function drop(id) {
    delete keys.phones[id]; delete keys.pending[id];
    per.delete(id); online.delete(id); outbox.delete(id);
    channel.remove(id);
  }
  // 密钥文件也可能在程序运行期间被清除。两路都核对磁盘，防止切回中继时仍信任内存里的旧配对。
  function localKeyPresent(phone) {
    const key = keys.phones[phone]?.key;
    if (key && readKeys().phones[phone]?.key === key) return true;
    drop(phone);
    return false;
  }
  // 先把吊销写实，再清除防重放记录。即使中途关机，磁盘上也不会留下没有记录的旧密钥。
  async function saveRemoved(ids) {
    saveKeys();
    for (const id of ids) {
      try { channel.forget(id); } catch { lastErr = '没能清理这台手机的记录'; }
      try { await onRevoke?.(id); } catch { lastErr = '没能清理这台手机在会话里的授权'; }
    }
  }

  async function call(method, p, body, timeout = 15000) {
    const token = relayToken(), base = cloud.base(), start = generation;
    if (!token) throw err('手机连接已失效，请再点一次「用手机扫码」', 401);
    // 另一条并行请求也可能刚收到 429。已装好的密文不能带着等，下轮要重新核对配对。
    const shared = /^\/v1\/relay\/(push|pull|counts)\b/.test(p);
    if (shared && retryAt > now()) throw err('请求太频繁，请稍后再试', 429);
    let r;
    try {
      r = await fetchImpl(new URL(p, base), { method, redirect: 'error', signal: AbortSignal.timeout(timeout),
        headers: { 'x-loop-client': version || '0', authorization: 'Bearer ' + token, ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined });
    } catch { throw err('连不上回环云端，请检查电脑网络，稍后再试', 502); }
    // 等回复期间换了身份或云端地址（登录、退出、重领设备身份、断开重连）：这次的结果作废，旧令牌的 401 也不能断开新连接。
    const sameCloud = () => token === relayToken() && base === cloud.base();
    const stale = start !== generation || !sameCloud();
    if (r.status === 401 && !stale) disconnect();
    let data;
    try { data = await readResponseJson(r, 2 << 20); }
    catch (e) {
      if (r.ok) throw e.status === 502 ? e : err('没能读完回环云端的回复', 502);
      data = {}; // 错误正文不完整也保留 HTTP 状态，尤其是吊销和限流。
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) data = {};
    if (stale || !sameCloud() || r.ok && start !== generation) throw err('云端连接已切换，请刷新后再试', 409);
    if (!r.ok) {
      if (r.status === 429 && shared) {
        const seconds = Number.isFinite(+data.retryAfter) && +data.retryAfter > 0 ? +data.retryAfter : 1;
        retryAt = Math.max(retryAt, now() + seconds * 1000 + crypto.randomInt(100, 350));
      }
      if (r.status === 401) {
        cloud.relayExpired?.(token, data.error);
        if (data.error === 'device_revoked') data.message = '这台电脑已退出云端。要再连接手机，请点「用手机扫码」';
      }
      if (r.status === 428) cloud.policyRequired?.(data); // 没同意新版隐私政策：交给云端账号记下，回环窗口弹窗问
      if (r.status === 404 && data.error === 'not_found') throw err('回环云端还没开通手机接力，等云端更新后再试', 404);
      throw Object.assign(err(typeof data.message === 'string' ? data.message.slice(0, 200) : '回环云端暂时用不了，请检查电脑网络，稍后再试', r.status), { code: data.error });
    }
    return data;
  }

  // ---- 配对、列表、吊销（只许回环窗口调，flow.js 的 /flow/relay 把门）
  // app：电脑上点的是「用回环 App 扫码」。二维码格式两种一样（App 不用改），区别只记在本机这张码的密钥旁边。
  async function pair({ app = false } = {}) {
    if (!relayToken()) await cloud.ensureRelay();
    let r;
    try { r = await call('POST', '/v1/relay/pair', {}); }
    catch (e) {
      // 只有人点扫码时才续领过期身份，后台轮询收到 401 仍然停下。
      if (e.status !== 401 || !['relay_expired', 'device_revoked'].includes(e.code) || cloud.loggedIn()) throw e;
      await cloud.ensureRelay();
      r = await call('POST', '/v1/relay/pair', {});
    }
    if (typeof r.pairId !== 'string' || !/^rp_[\w-]{12}$/.test(r.pairId) || typeof r.code !== 'string' || !/^[\w-]{20,}$/.test(r.code)) throw err('回环云端返回的配对码不对', 502);
    // 编号由云端发。重复的编号不能顶掉已有的密钥和 App 标记（比如把一张 App 码换成浏览器码）。
    if (Object.hasOwn(keys.phones, r.pairId) || Object.hasOwn(keys.pending, r.pairId)) throw err('回环云端返回的配对码不对', 502);
    const key = crypto.randomBytes(32).toString('base64url');
    const exp = now() + Math.max(60, Number(r.expiresIn) || 300) * 1000;
    for (const [id, x] of Object.entries(keys.pending)) if (x.exp <= now()) delete keys.pending[id];
    // 云端只认最新一张码，但上一张可能刚被扫过、还没转正：没过期的都留着，取列表时转正或清掉
    keys.pending[r.pairId] = { key, exp, ...(app === true && { app: true }) };
    try { saveKeys(); }
    catch {
      delete keys.pending[r.pairId];
      throw err('这台电脑没能保存配对信息，请检查磁盘空间和写入权限后再试', 502);
    }
    return { url: new URL('/m#' + [r.pairId, r.code, key].join('.'), cloud.base()).href, expiresAt: exp, pairId: r.pairId, app: app === true };
  }
  // 直连核对配对：同一时刻并发的请求共用一次云端查询（云端按电脑每秒限额计，别和 pull/push 抢）。
  // 只合并“正在路上”的那一次，返回就清掉，不跨请求缓存结果。
  let phoneListInflight = null;
  function directPhoneList() {
    if (phoneListInflight) return phoneListInflight;
    const q = { at: now(), p: null };
    q.p = call('GET', '/v1/relay/phones', null, DIRECT_CHECK).finally(() => { if (phoneListInflight === q) phoneListInflight = null; });
    return (phoneListInflight = q);
  }
  // 从云端拿手机列表：配上了的把待配的密钥转正，云端已经没有的（吊销、过期、电脑退出）把密钥删掉
  async function phones() {
    const known = Object.keys(keys.phones);
    const { list } = await call('GET', '/v1/relay/phones');
    const ids = new Set(list.map((p) => p.id));
    let dirty = false;
    for (const id of ids) if (!keys.phones[id] && keys.pending[id]) {
      keys.phones[id] = { key: keys.pending[id].key, ...(keys.pending[id].app === true && { app: true }) };
      delete keys.pending[id]; dirty = true;
    }
    const removed = known.filter(id => !ids.has(id));
    for (const id of removed) drop(id);
    for (const [id, x] of Object.entries(keys.pending)) if (x.exp <= now() - 60e3) { delete keys.pending[id]; dirty = true; }
    if (dirty || removed.length) await saveRemoved(removed);
    if (paired()) ensure();
    return list.map((p) => ({ id: p.id, name: short(p.name, 60), at: p.at, exp: p.exp, seenAt: p.seenAt, online: Boolean(p.online), known: Boolean(keys.phones[p.id]), app: isApp(p.id) }));
  }
  async function revoke(id) {
    if (typeof id !== 'string' || !/^rp_[\w-]{12}$/.test(id)) throw err('手机编号不对');
    // 先断开本机，包括已经收到一半的操作。即使云端暂时连不上，旧密文也不能再执行。
    drop(id);
    await saveRemoved([id]);
    try { await call('POST', '/v1/relay/revoke', { id }); } catch (e) { if (e.status !== 404) throw e; }
    return { ok: true };
  }

  // ---- 手机发来的指令
  function fresh(phone, msg) {
    if (!msg || typeof msg !== 'object' || typeof msg.n !== 'string' || !/^[\w-]{16,64}$/.test(msg.n) || !Number.isFinite(msg.t)) return false;
    if (Math.abs(now() - msg.t) > SKEW) return false;
    return channel.fresh(phone, msg.n, NONCE_TTL);
  }

  // 云端吊销可能先于长轮询返回。通过验密和验重后再向云端实时核对名单，不把直连正文带过去。
  // 不缓存跨请求的授权。断网、过期、换身份、关监听或本机密钥消失，都不能凭上次的状态继续。
  async function directExchange(phone, data, alive) {
    const receivedAt = performance.now(), start = generation;
    if (!isPaired(phone) || !alive()) return;
    const pair = keys.phones[phone], key = keyOf(phone);
    const msg = unseal(key, phone, 'p2d', data);
    if (!['ping', 'request', 'next'].includes(msg?.op)) return;
    const valid = () => start === generation && isPaired(phone) && keys.phones[phone] === pair && alive() && localKeyPresent(phone);
    if (!valid() || !fresh(phone, msg)) return;
    // 仅在这一个 HTTP 包内共用核对结果。后续写入和耗时较长的操作需要再次向云端确认。
    let checkedAt, exp = 0;
    async function confirm() {
      exp = 0; // 复核异常也不能再用上一次的有效期发回答案
      const q = directPhoneList();
      checkedAt = q.at; // 按实际发出核对的时刻算时效，共用的请求也不会被当成更新的结果
      const { list } = await q.p;
      if (!valid() || now() < checkedAt || now() - checkedAt > DIRECT_CHECK || !Array.isArray(list) ||
          !list.every(p => typeof p?.id === 'string' && /^rp_[\w-]{12}$/.test(p.id))) return false;
      const matches = list.filter(p => p.id === phone);
      if (!matches.length) { drop(phone); await saveRemoved([phone]); return false; }
      if (matches.length !== 1 || !Number.isSafeInteger(matches[0].exp) || matches[0].exp <= now() ||
          Math.abs(now() - msg.t) > SKEW) return false;
      exp = matches[0].exp;
      return true;
    }
    function check(force) {
      if (!valid() || now() < checkedAt || now() >= exp || Math.abs(now() - msg.t) > SKEW) return false;
      return !force && now() - checkedAt <= DIRECT_CHECK || confirm();
    }
    if (!await confirm()) return;
    const items = [];
    if (msg.op === 'ping') items.push({ k: 'pong' });
    else await channel.receive(phone, msg, receivedAt, {
      check,
      reply: (_, item) => items.push(item),
    });
    if (items.length && await check(false)) return seal(key, phone, 'd2p', { n: msg.n, items });
  }

  async function act(phone, msg) {
    const id = short(msg.id, 40), ref = short(msg.ref, 40);
    const reply = (ok, text) => queue(phone, { k: 'reply', ref, ok, msg: short(text, 300) });
    const call2 = (b) => channel.legacy(phone, ref, { ...b, id, via: '手机' });
    let code, r;
    if (msg.op === 'approve') {
      if (typeof msg.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(msg.sha256)) return reply(false, '没能核对这次改动，请重新打开这一单');
      [code, r] = await call2({ action: 'approve', sha256: msg.sha256 });
      if (code === 200) return reply(true, r.status === 'applied' ? '已合入' : r.status === 'applying' ? '已批准，等节点合入' : '已批准，合入没完成，请到电脑查看');
    } else if (msg.op === 'cancel') {
      [code, r] = await call2({ action: 'cancel' });
      if (code === 200) return reply(true, '已中止');
    } else if (msg.op === 'rework') {
      const note = String(msg.note || '').trim().slice(0, 2000);
      if (!note) return reply(false, '打回要写一句话，告诉它怎么改');
      [code, r] = await call2({ action: 'rework', note });
      if (code === 200) return reply(true, '已打回，新任务 ' + short(r.id, 40) + (r.status === 'awaiting-start' ? '，请到电脑允许开跑' : ''));
    } else return reply(false, '不认识的操作');
    const e = String(r?.error || '');
    reply(false, /补丁.*(变|不一致)/.test(e) ? '改动已经变了，请重新看' : e || '操作没完成，请到电脑查看');
  }

  async function receive(items) {
    const start = generation;
    for (const it of items || []) {
      const receivedAt = performance.now();
      if (!eligible() || start !== generation) return;
      const phone = it?.phone;
      if (typeof phone !== 'string') continue;
      let msg;
      const failed = () => {
        if (start !== generation || !msg) return;
        const message = '请在电脑上重新配对';
        const ref = typeof msg.ref === 'string' ? msg.ref.slice(0, 40) : '';
        if (['approve', 'cancel', 'rework'].includes(msg.op)) queue(phone, { k: 'reply', ref, ok: false, msg: message });
        else queue(phone, { k: 'failed', rid: typeof msg.rid === 'string' ? msg.rid.slice(0, 64) : '', ref, code: 'pair_required', message });
      };
      // 云端拉取会一次取走整批。一台手机的记录读写失败，不能让后面的消息也丢失。
      try {
        const key = keyOf(phone);
        if (!key) continue;
        try { msg = unseal(key, phone, 'p2d', it.data); } catch { continue; } // 被改过 / 别的方向转回来的
        if (!localKeyPresent(phone) || !fresh(phone, msg)) continue;
        const s = st(phone);
        if (msg.op === 'hello') {
          const ui = channel.hello(phone, msg, msg.direct === 1 ? direct.offer(key, phone, msg.ref, 0) : undefined);
          s.android = ui && msg.direct === 1;
          if (Boolean(keys.phones[phone].ui) !== ui) { keys.phones[phone].ui = ui; saveKeys(); }
          s.snap = ''; s.sent = null;
          if (ui) s.open = '';
          continue;
        }
        if (msg.op === 'routes') {
          if (keys.phones[phone].ui && typeof msg.ref === 'string' && /^[\w-]{16,64}$/.test(msg.ref) && msg.serial > 0) {
            s.android = true;
            queue(phone, { k: 'routes', ref: msg.ref, direct: direct.offer(key, phone, msg.session, msg.serial) });
          }
          continue;
        }
        if (msg.op === 'request' || msg.op === 'next') {
          const done = channel.receive(phone, msg, receivedAt);
          if (autoRun) done.catch(failed).then(flush).catch(e => { lastErr = e.message; });
          else await done;
          continue;
        }
        if (msg.op === 'open') { s.open = short(msg.id, 40); s.sent = null; continue; }
        if (msg.op === 'close') { s.open = ''; s.sent = null; continue; }
        await act(phone, msg);
        s.snap = ''; s.sent = null;
      } catch { failed(); }
    }
  }

  // ---- 推给手机的内容
  async function snapshot() {
    const q = new URLSearchParams();
    const [, sum] = await handle('/flow/summary', 'GET', q, null, 'relay');
    let board = null;
    try {
      const [c1, nb] = await handle('/board/needs', 'GET', q, null, 'relay');
      if (c1 === 200 && nb.active) {
        const [c2, tk] = await handle('/board/tickets', 'GET', q, null, 'relay');
        board = { needs: (nb.needs || []).slice(0, 30).map((n) => ({ id: short(n.id, 40), title: short(n.title, 120), why: short(n.why, 160), status: n.status || '' })),
          tickets: (c2 === 200 ? tk.list : []).filter((t) => !['done', 'cancelled'].includes(t.status)).slice(0, 80)
            .map((t) => ({ id: t.id, title: short(t.title, 120), status: t.status, run: t.lastRun ? { id: t.lastRun.id, status: t.lastRun.status || '' } : null })) };
      }
    } catch { /* 看板没开 */ }
    return { k: 'snap', at: now(),
      needs: (sum?.needs || []).slice(0, 40).map((n) => ({ kind: n.kind, id: short(n.id, 60), title: short(n.title, 120), why: short(n.why, 200), at: n.at || 0 })),
      runs: (sum?.items || []).slice(0, 40).map((j) => ({ id: j.id, title: short(j.title, 120), status: j.status, executor: j.executor || '', progress: short(j.progress, 160) })),
      live: sum?.live || 0, awaiting: sum?.awaiting || 0, board };
  }
  async function jobView(id) {
    const [code, j] = await handle('/flow/job', 'GET', new URLSearchParams({ id }), null, 'relay');
    if (code !== 200) return { k: 'job', id, gone: true, msg: short(j?.error, 200) || '这一单找不到了' };
    let patch = typeof j.patch === 'string' ? j.patch : '', cut = Boolean(j.previewCut);
    // 派单时的 noVerify 可能已被后来实际触发的项目检查取代，旧单也可能仅有风险提示。
    const unchecked = !j.verify?.trim() && !j.redVerify?.length && (j.noVerify || j.basicCheck || j.risk?.some(r => /^未自动检查/.test(r)));
    if (patch.length > PATCH_MAX) { patch = patch.slice(0, PATCH_MAX); cut = true; }
    return { k: 'job', id, detail: { id: j.id, title: short(j.title, 200), status: j.status, executor: j.executor || '', model: j.model || '', mode: j.mode || '',
      progress: short(j.progress, 200), error: short(j.error, 2000), verify: short(j.verify, 300),
      ...(unchecked ? { noVerify: true, conflictLeft: j.basicCheck?.ok === false } : {}),
      ...(j.fileList?.length > 200 ? { fileCount: j.fileList.length } : {}),
      verifyResult: j.verifyResult ? { code: j.verifyResult.code, out: tail(j.verifyResult.out, 4000) } : null,
      answer: tail(j.answer, 6000), files: (j.fileList || []).slice(0, 200).map((f) => ({ path: short(f.path, 300), add: f.add || 0, del: f.del || 0 })),
      patch, patchCut: cut, patchError: short(j.patchError, 300), sha256: j.sha256 || '',
      phoneBlock: Array.isArray(j.phoneBlock) ? j.phoneBlock.slice(0, 5).map((x) => short(x, 160)) : null,
      ticket: j.ticket || '' }, log: String(j.log || '') };
  }
  const sigOf = (o) => crypto.createHash('sha256').update(JSON.stringify(o)).digest('base64url');

  // 拉取和推送共用电脑的限额。等完再取当下的配对和发件箱，不能带着吊销前的消息等重试。
  async function backoff() {
    while (retryAt > now()) {
      const until = retryAt;
      await wait(until - now());
      if (retryAt === until) retryAt = 0;
    }
  }

  // 一轮：给每台在线手机算要推的东西，加密后一次推走
  async function cycle() {
    if (retryAt) await backoff();
    if (!eligible()) return;
    channel.expire();
    const start = generation;
    // 快照和数字只推给旧手机页；用新界面的手机自己经通道取数。
    const ids = [...online].filter((id) => keys.phones[id] && !keys.phones[id].ui);
    // Flow 待办在电脑端比较，只在集合变化时叫醒手机，和是否开启系统通知无关。
    if (waiting && online.size > ids.length) {
      let signature;
      try { signature = sigOf(waiting()); } catch { /* 下次再比，不耽误已经排好的回话 */ }
      if (signature) for (const id of online) if (keys.phones[id]?.ui) {
        const s = st(id);
        if (s.waiting && s.waiting !== signature) queue(id, { k: 'changed' });
        s.waiting = signature;
      }
    }
    // 提醒要报给云端的数字不看有没有手机在线，所以不能放进下面的 if (ids.length)。
    // 读数要过一遍待办和改动，不放在每次给手机回话的路上：最多 2 秒读一次，刚连上的旧页手机除外。
    const fresh = id => !st(id).snap;
    if (now() - remindedAt >= 2000 || now() < remindedAt || ids.some(fresh)) {
      remindedAt = now();
      await reminders.cycle(ids, queue, fresh);
    }
    if (start !== generation || !eligible()) return;
    const out = new Map([...outbox].map(([id, messages]) => [id, messages.slice()]));
    if (ids.length) {
      let snap = null;
      for (const id of ids) {
        const s = st(id);
        snap ||= await snapshot();
        const h = sigOf({ ...snap, at: 0 });
        if (s.snap !== h) { s.snap = h; (out.get(id) || out.set(id, []).get(id)).push(snap); }
        if (!s.open) continue;
        const v = await jobView(s.open);
        const list = out.get(id) || out.set(id, []).get(id);
        if (v.gone) { if (s.sent?.sig !== 'gone') list.push(v); s.sent = { sig: 'gone' }; continue; }
        const log = v.log; delete v.log;
        // 旧网页只按 phoneBlock 藏「批准」。浏览器配对的手机在这里补一句原因，真正把门的是 flow.js 的 browserBlock。
        if (!isApp(id) && v.detail.status === 'awaiting') v.detail = { ...v.detail, phoneBlock: [...(v.detail.phoneBlock || []), access.BROWSER_NOTE] };
        const sig = sigOf(v.detail);
        if (!s.sent || s.sent.sig !== sig) list.push(v);
        // 日志按长度往后接；前面被截过（对不上）就整段重发尾巴
        const prev = s.sent;
        if (prev && prev.logLen <= log.length && log.slice(Math.max(0, prev.logLen - 64), prev.logLen) === prev.logEnd) {
          if (log.length > prev.logLen) list.push({ k: 'log', id: s.open, add: tail(log.slice(prev.logLen), LOG_TAIL) });
        } else list.push({ k: 'log', id: s.open, full: tail(log, LOG_TAIL) });
        s.sent = { sig, logLen: log.length, logEnd: log.slice(Math.max(0, log.length - 64)) };
      }
    }
    let items = [], sent = new Set(), bytes = 0;
    async function push() {
      const live = items.filter(it => keys.phones[it.phone]);
      if (live.length && eligible() && start === generation) {
        await call('POST', '/v1/relay/push', { items: live });
        // 只删本次确认成功的消息。等待期间新来的应答、替换过的窗口都留给下一轮。
        for (const [id, messages] of outbox) {
          const left = messages.filter(m => !sent.has(m));
          if (left.length) outbox.set(id, left); else outbox.delete(id);
        }
      }
      items = []; sent = new Set(); bytes = 0;
    }
    for (const [id, msgs] of out) {
      const key = keyOf(id);
      if (!key) continue;
      for (const m of msgs) {
        let data = seal(key, id, 'd2p', m);
        if (data.length > DATA_MAX && m.k === 'job') data = seal(key, id, 'd2p', { ...m, detail: { ...m.detail, patch: '', patchCut: true } });
        if (data.length > DATA_MAX) { // 仅旧页快照。新协议在加密前已按字节分片。放不下的不留在发件箱，否则每轮都原地重来。
          const left = outbox.get(id)?.filter(x => x !== m);
          if (left?.length) outbox.set(id, left); else if (left) outbox.delete(id);
          continue;
        }
        if (items.length >= 20 || bytes + data.length > 1000000) await push();
        items.push({ phone: id, data }); sent.add(m); bytes += data.length;
      }
    }
    await push();
  }
  async function flush() {
    if (pushing) return pushing;
    let failed = false;
    pushing = cycle().catch((e) => {
      failed = true; lastErr = e.message;
      for (const id of online) { const s = per.get(id); if (s) { s.snap = ''; s.sent = null; } }
    }).finally(() => {
      pushing = null;
      if (!failed && eligible() && outbox.size) void flush(); // 失败等下一轮，不能原地撞限流。
    });
    return pushing;
  }

  // ---- 长轮询取手机消息；断了按 5 秒到 60 秒拉长重试
  async function pullOnce(waitParam = '') {
    if (retryAt) await backoff();
    if (stopped) return;
    // 列表可能比设置页新完成的配对更早。只对发出本次长轮询时就存在的手机作差。
    const start = generation;
    const known = Object.keys(keys.phones);
    const r = await call('GET', '/v1/relay/pull' + (waitParam ? '?wait=' + waitParam : ''), null, pullTimeout);
    if (start !== generation) return;
    lastOk = now(); lastErr = '';
    if (Array.isArray(r.phones)) {
      const removed = known.filter(id => !r.phones.includes(id));
      for (const id of removed) drop(id);
      if (removed.length) await saveRemoved(removed);
    }
    if (Array.isArray(r.phones) && r.phones.some((id) => keys.pending[id])) { try { await phones(); } catch { /* 下次 */ } }
    if (start !== generation) return;
    const was = online;
    online = new Set((r.online || []).filter((id) => keys.phones[id]));
    for (const id of online) if (!was.has(id)) { const s = st(id); s.snap = ''; s.sent = null; } // 刚上线：整页重推
    await receive(r.items);
    await flush();
    return r;
  }
  async function loop() {
    let backoff = 5000;
    while (eligible()) {
      try { await pullOnce(); backoff = 5000; } catch (e) {
        lastErr = e.message;
        if (e.status === 401) break; // 电脑登录失效：等云端卡片重新登录后再起
        if (e.status === 428) break; // 没同意新版隐私政策：同意后再起，本机功能不受影响
        if (e.status === 429) continue; // 下一轮由 pullOnce 等待云端指定的时间
        await wait(backoff); backoff = Math.min(60000, backoff * 2);
      }
    }
    running = false;
  }
  function ensure() {
    if (!autoRun || running || !eligible()) return;
    running = true;
    loop();
    if (!timer) { timer = setInterval(() => { if (online.size) flush(); }, every); timer.unref?.(); }
  }
  function stop() { stopped = true; direct.stop(); disconnect(); if (timer) clearInterval(timer); timer = null; }

  function status() {
    const ready = Boolean(relayToken());
    return { loggedIn: cloud.loggedIn(), paired: ready ? Object.keys(keys.phones).length : 0, connected: Boolean(ready && lastOk && now() - lastOk < 90e3), online: ready ? online.size : 0,
      pushOn: reminders.enabled(), ...direct.status(), error: lastErr, pending: Object.values(keys.pending).some((x) => x.exp > now()) };
  }

  // /flow/relay：GET 看状态（live=1 连云端取手机列表），POST action = pair / revoke / push / direct
  async function route(M, q, body0) {
    try {
      if (M === 'GET') {
        ensure(); // 刚登录云端、或断了以后打开设置页：把连接接上
        let list = null, listError = '';
        if (q.get('live') === '1') { try { list = relayToken() ? await phones() : []; } catch (e) { listError = e.message; } }
        return [200, { ...status(), ...(list && { phones: list }), ...(listError && { listError }) }];
      }
      const b = await body0();
      if (b.action === 'pair') return [200, await pair({ app: b.app === true })];
      if (b.action === 'revoke') return [200, await revoke(b.id)];
      if (M === 'POST' && b.action === 'direct') return [200, await direct.set(b.on)];
      if (b.action === 'push') { remindedAt = -Infinity; return [200, reminders.set(b.on)]; } // 刚改开关，下一轮马上读数
      return [400, { error: '不认识的操作' }];
    } catch (e) { return [e.status && e.status < 500 ? e.status : 502, { error: e.message }]; }
  }

  ensure();
  return { route, status, pair, phones, revoke, isPaired, isApp, ensure, stop, pullOnce, flush, changed, access,
    accountChanged: disconnect,
    get local() { return localRoutes ||= require('../local/phone-local.js')({ dir, version, features }); },
    _keys: () => keys, _online: () => online };
};
module.exports.seal = seal;
module.exports.unseal = unseal;
