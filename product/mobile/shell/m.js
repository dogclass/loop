'use strict';
// 手机接力（第 4c 批 ③）：手机浏览器打开的网页。扫码进来时网址 # 后面是「配对编号.配对码.密钥」：
// 配对编号和配对码换一张手机凭据，密钥作为不可导出的 CryptoKey 留在手机，不发给服务器。
// 和电脑之间的消息全部 AES-256-GCM 加密（格式、附加数据和 remote/phone-relay.js 一致），云端只转发看不到内容。
(function () {
  const $ = (id) => document.getElementById(id);
  const STORE = 'loop-relay-v1';
  const shell = globalThis.LoopPhoneShell;
  const db = typeof LoopPhoneStore !== 'undefined' ? LoopPhoneStore : webStore();
  const base = globalThis.LoopPhoneBase; // App 打包时指定固定地址。网页版始终用当前站点，不从网址接收地址。
  const makeDirect = base && globalThis.LoopPhoneDirect;
  delete globalThis.LoopPhoneDirect;
  if (makeDirect) {
    const hint = document.querySelector('#v-pair .hint');
    if (hint) hint.textContent = '在电脑的「手机接力」里开启「家里直连」后，App 会优先直连。直连和云端中转都全程加密。';
  }
  let direct;
  const fetchRelay = globalThis.LoopPhoneFetch || fetch.bind(globalThis);
  let channel, probe, probeTimer, loadAbort, downloading, deskOnline, readOnly = false, launched = false, mountTried = false, mode = 'old';
  const ST = {
    'awaiting-impact': '等你在电脑确认影响范围', 'awaiting-start': '等你在电脑允许开始', queued: '排队', preparing: '准备副本', running: '执行中', verifying: '检查中',
    settling: '结算中', applying: '合入中', done: '完成', applied: '已合并', awaiting: '等你批准', rejected: '已拒绝',
    failed: '失败', cancelled: '已取消', batched: '已合批', conflict: '合不进去', 'check-ok': '检查通过', 'check-red': '检查一直不过',
  };
  const TICKET = { triage: '待分配', todo: '待做', doing: '进行中', review: '待审核', blocked: '遇到阻碍', done: '已完成', cancelled: '已取消' };
  const statusText = (key) => ST[key] || TICKET[key] || '状态待确认';
  const TERMINAL = new Set(['done', 'applied', 'awaiting', 'rejected', 'failed', 'cancelled', 'conflict', 'batched']);
  const enc = new TextEncoder(), dec = new TextDecoder();

  let cred = null;      // { phone, token, key }
  let aes = null;       // CryptoKey
  let seq = null, epoch = '';
  let snap = null, job = null, log = '', openId = '';
  let polling = false, stopped = false, pollAbort = null, needHello = false;
  // 提醒脚本（m-push.js）只需要手机凭据里的令牌。它加载时把这个对象取走并从 window 上删掉，之后挂上的电脑界面看不到；
  // 配对存好或失效时回头叫它刷新按钮。
  const pushLink = globalThis.LoopPhonePushLink = {
    token: () => (stopped ? '' : cred?.token || ''), changed: null,
    pace, rateLimited, revoked: () => invalid(),
  };
  const credChanged = () => { try { pushLink.changed?.(); } catch { /* 提醒按钮不影响看单 */ } };
  const pending = new Map(); // 发出前登记，回执和超时都只影响原任务
  const latePending = new Map(); // 30 秒超时后保留最近 20 条，收到迟到回执时提醒用户
  const notes = new Map();
  let readTimer, readVersion = 0;
  const actions = ['b-approve', 'b-rework', 'b-cancel'];
  const missed = { n: 0 };

  // ---- 小工具
  const b64u = {
    enc(bytes) { let s = ''; for (let i = 0; i < bytes.length; i += 32768) s += String.fromCharCode(...bytes.subarray(i, i + 32768)); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); },
    dec(str) { const s = atob(String(str).replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((String(str).length + 3) % 4)); const a = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) a[i] = s.charCodeAt(i); return a; },
  };
  const rand = (n) => b64u.enc(crypto.getRandomValues(new Uint8Array(n)));
  const aad = (dir) => enc.encode(`loop-relay:v1:${cred.phone}:${dir}`);
  async function seal(obj, dir = 'p2d') {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad(dir) }, aes, enc.encode(JSON.stringify(obj))));
    const out = new Uint8Array(12 + ct.length); out.set(iv); out.set(ct, 12);
    return b64u.enc(out);
  }
  async function unseal(data, dir = 'd2p') {
    const raw = b64u.dec(data);
    if (raw.length < 29) throw Error('太短');
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: raw.subarray(0, 12), additionalData: aad(dir) }, aes, raw.subarray(12));
    return JSON.parse(dec.decode(pt));
  }
  function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
  function show(id) { for (const v of ['v-pair', 'v-board', 'v-job']) $(v).hidden = v !== id; $('b-back').hidden = id !== 'v-job'; }
  let toastT = 0;
  function toast(text, ms = 3500) { if (launched) return; const t = $('toast'); t.textContent = text; t.hidden = false; clearTimeout(toastT); toastT = setTimeout(() => { t.hidden = true; }, ms); }
  function banner(text) { if (launched) return; const b = $('banner'); b.textContent = text || ''; b.hidden = !text; }
  function dot(state, title) { if (launched) return; const d = $('dot'); d.className = 'dot ' + (state || ''); d.title = title || ''; if ($('connection').textContent !== title) $('connection').textContent = title || ''; }
  const ago = (t) => { const s = Math.max(0, Math.round((Date.now() - t) / 1000)); return s < 60 ? '刚刚' : s < 3600 ? Math.round(s / 60) + ' 分钟前' : Math.round(s / 3600) + ' 小时前'; };

  // ---- 凭据
  // App 可替换 get / set / delete。网页端用结构化克隆保存 CryptoKey，写入完成后再清旧版明文。
  function webStore() {
    let opened;
    async function run(action, key, value) {
      opened ||= new Promise((resolve, reject) => {
        const r = indexedDB.open('loop-phone', 1);
        r.onupgradeneeded = () => r.result.createObjectStore('local');
        r.onsuccess = () => resolve(r.result);
        r.onerror = r.onblocked = () => reject(Error('无法打开手机存储'));
      });
      const db = await opened;
      return new Promise((resolve, reject) => {
        const tx = db.transaction('local', action.startsWith('get') ? 'readonly' : 'readwrite');
        const store = tx.objectStore('local');
        const r = action === 'set' ? store.put(value, key) : action === 'getAllKeys' ? store.getAllKeys() : store[action](key);
        tx.oncomplete = () => resolve(r.result);
        tx.onerror = tx.onabort = () => reject(tx.error || Error('手机没有存下数据'));
      });
    }
    return { get: k => run('get', k), set: (k, v) => run('set', k, v), delete: k => run('delete', k), keys: () => run('getAllKeys') };
  }
  const importKey = key => crypto.subtle.importKey('raw', b64u.dec(key), 'AES-GCM', false, ['encrypt', 'decrypt']);
  const clearOld = () => { try { localStorage.removeItem(STORE); } catch { /* 禁用了旧存储 */ } };
  async function save(c) {
    try { await db.set(STORE, c); clearOld(); }
    catch { toast('浏览器无法保存配对，关闭本页后需要重新扫码。', 8000); }
  }
  async function load() {
    try {
      const c = await db.get(STORE);
      if (c?.phone && c.token && c.key?.extractable === false) { clearOld(); return c; }
    } catch { /* 仍能迁移旧版配对 */ }
    try {
      const c = JSON.parse(localStorage.getItem(STORE) || 'null');
      if (!c?.phone || !c.token || !c.key) return null;
      c.key = await importKey(c.key);
      await save(c);
      return c;
    } catch { return null; }
  }
  const invalid = () => forget('这台手机的配对已失效，请在电脑上重新扫码。');
  const waitingForPage = new Set();
  function wakePage() {
    for (const wake of waitingForPage) wake();
    waitingForPage.clear();
  }
  function forget(msg) {
    if (stopped) return;
    stopped = true;
    wakePage();
    clearTimeout(probeTimer);
    clearTimeout(readTimer);
    clearTimeout(toastT);
    pollAbort?.abort();
    loadAbort?.abort();
    direct?.stop(); direct = null;
    channel?.stop();
    let cleared;
    if (cred) {
      clearOld();
      cleared = Promise.allSettled([db.delete(STORE), db.delete('pending:' + cred.phone)]);
      // 已发起的缓存写入可能还在提交。等它结束再清理，避免吊销后又写回文件。
      const cache = Promise.resolve(downloading).catch(() => {}).then(() => shell?.clearCache?.(db));
      cleared = Promise.allSettled([cleared, cache]);
    }
    cred = null; aes = null;
    credChanged();
    if (launched) {
      // 窗口脚本有常驻定时器和事件监听。保留它们依赖的节点直至卸载，整页重开到原来的配对屏。
      // 标记只放本页历史，不放进扫码地址，也不依赖本地存储还能写入。
      document.documentElement.hidden = true;
      void Promise.resolve(cleared).then(() => {
        try { history.replaceState({ loopUnpaired: true }, '', location.pathname); }
        catch { /* 禁用了历史记录时，重载后仍会进重新扫码页。 */ }
        location.reload?.();
      });
      return;
    }
    $('loading').hidden = true;
    $('pair-msg').textContent = msg || '请在电脑上重新扫码。';
    $('title').textContent = '回环'; dot('off', '未配对'); banner(''); show('v-pair');
  }
  // 云端每个凭据每秒最多 3 次（拉取和发指令一起算）：自己先排队，任意 1.1 秒里最多发 3 个，不去撞 429
  const recent = [];
  let retryAt = 0;
  function rateLimited(seconds) {
    const delay = Number.isFinite(+seconds) && +seconds > 0 ? +seconds : 1;
    retryAt = Math.max(retryAt, Date.now() + delay * 1000 + 100 + Math.floor(Math.random() * 250));
  }
  async function pace(signal) {
    for (;;) {
      if (stopped) throw Object.assign(Error('配对已失效'), { status: 401 });
      signal?.throwIfAborted();
      if (document.hidden) { await new Promise(ok => waitingForPage.add(ok)); continue; }
      const t = Date.now();
      while (recent.length && recent[0] <= t - 1100) recent.shift();
      const next = Math.max(retryAt, recent.length >= 3 ? recent[0] + 1100 : 0);
      if (t >= next) { recent.push(t); return; }
      await new Promise(ok => setTimeout(ok, next - t));
    }
  }
  async function readReply(r) {
    const max = 2 << 20;
    const large = () => Error('收到的内容太大，请稍后再试。');
    if (Number(r.headers?.get?.('content-length')) > max) {
      await r.body?.cancel().catch(() => {});
      throw large();
    }
    if (!('body' in r)) { // App 注入的传输也可能直接给出已解析的对象
      const value = await r.json();
      if (enc.encode(JSON.stringify(value)).length > max) throw large();
      return value;
    }
    if (!r.body) return {};
    const reader = r.body.getReader();
    let buf = new Uint8Array(4096), length = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const next = length + value.byteLength; // 按实际解压后的字节数计，不信任长度头
        if (next > max) { await reader.cancel().catch(() => {}); throw large(); }
        if (next > buf.length) {
          const bigger = new Uint8Array(Math.min(max, Math.max(next, buf.length * 2)));
          bigger.set(buf); buf = bigger;
        }
        buf.set(value, length); length = next;
      }
    } finally { reader.releaseLock(); }
    return JSON.parse(dec.decode(buf.subarray(0, length)));
  }
  async function api(method, path, body, signal) {
    await pace(signal);
    if (stopped) throw Object.assign(Error('配对已失效'), { status: 401 });
    const payload = typeof body === 'function' ? await body() : body;
    if (stopped) throw Object.assign(Error('配对已失效'), { status: 401 });
    const r = await fetchRelay(base ? new URL(path, base).href : path, { method, signal: signal || AbortSignal.timeout(20000), redirect: 'error', cache: 'no-store', headers: { 'content-type': 'application/json', ...(cred && { authorization: 'Bearer ' + cred.token }) }, ...(payload && { body: JSON.stringify(payload) }) });
    let j = {};
    try { j = await readReply(r) || {}; } catch (e) { if (r.ok) throw e; } // 错误正文损坏仍按状态处理吊销和限流
    if (!r.ok) {
      const e = Error(j.message || '出错了（' + r.status + '）');
      e.status = r.status; e.code = j.error;
      e.retryAfter = Number.isFinite(+j.retryAfter) && +j.retryAfter > 0 ? +j.retryAfter : 0;
      // 发送、长轮询和网页提醒共用云端名额。任意一路碰到限流，已经在排队的请求也要等。
      if (e.status === 429) rateLimited(e.retryAfter);
      throw e;
    }
    return j;
  }
  function deviceName() {
    const ua = navigator.userAgent;
    return /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /HarmonyOS/i.test(ua) ? '鸿蒙手机' : /Android/.test(ua) ? '安卓手机' : '手机';
  }

  async function start() {
    const frag = location.hash.slice(1);
    if (!frag && history.state?.loopUnpaired) {
      history.replaceState(null, '', location.pathname);
      return invalid();
    }
    if (frag) {
      history.replaceState(null, '', location.pathname); // 密钥不留在地址栏和历史记录里
      const [pairId, code, key] = frag.split('.');
      if (!/^rp_[\w-]{12}$/.test(pairId || '') || !code || !/^[\w-]{43}$/.test(key || '')) return forget('二维码内容不完整，请在电脑上重新生成。');
      show('v-pair'); $('pair-msg').textContent = '正在配对…';
      try {
        const secret = await importKey(key);
        const r = await api('POST', '/v1/relay/claim', { pairId, code, name: deviceName() });
        if (r.phone !== pairId || !r.token) throw Error('电脑没有认出这台手机。');
        cred = { phone: r.phone, token: r.token, key: secret };
        await save(cred);
      } catch (e) {
        const old = await load();
        if (!old) return forget(e.message);
        cred = old; toast(e.message + '（继续用之前的配对）', 5000);
      }
    } else cred = await load();
    if (!cred) return forget('在电脑上打开回环 → 设置 → 手机接力 → 配对手机，用手机相机扫二维码。');
    aes = cred.key;
    credChanged();
    if (shell?.mount && shell.media) {
      mode = 'checking';
      show('v-pair');
      $('pair-msg').textContent = '正在连接电脑…';
    } else { show('v-board'); renderBoard(); }
    stopped = false; poll();
  }

  // 只有发起这次握手的页面才接收清单。4c 电脑不认识 ui，仍然只回看板。
  // retry：简版提示末尾带「重新连接完整版」（E3）。电脑要求重新配对时重连也没用，不给按钮。
  function simple(message, locked, retry = true) {
    if (stopped || launched) return;
    clearTimeout(probeTimer);
    direct?.stop(); direct = null;
    channel?.stop(); channel = null;
    mode = 'old'; readOnly = locked;
    $('loading').hidden = true;
    const s = $('simple');
    s.hidden = false; s.textContent = message;
    if (retry && shell?.mount && shell.media) {
      const b = el('button', 'retry', '重新连接完整版');
      b.type = 'button'; b.onclick = retryFull;
      s.append(b);
    }
    show('v-board'); renderBoard();
    quiet(send('hello', {}, true));
  }
  // 重新走一遍带 ui 的握手，和电脑重新上线时一样；不用刷新页面。完整界面的脚本已经跑过一半（挂载失败）时，
  // 旧脚本可能还留着计时器，这种情况整页重开最干净。
  function recheck(text) {
    mode = 'checking'; probe = null; needHello = true;
    $('simple').hidden = true;
    show('v-pair'); $('pair-msg').textContent = text;
  }
  function retryFull() {
    if (stopped || launched || mode !== 'old' || !cred) return;
    if (mountTried) { location.reload(); return; }
    readOnly = false;
    recheck('正在重新连接电脑…');
    if (pollAbort) pollAbort.abort(); // 正在等的长轮询停掉，下一轮先发握手
    else if (!polling) poll();
  }
  async function hello() {
    if (mode === 'checking') {
      probe = rand(18);
      clearTimeout(probeTimer);
      await send('hello', { ui: 1, ...(makeDirect && { direct: 1 }) }, true, probe);
      if (stopped || document.hidden) return;
      probeTimer = setTimeout(() => {
        if (mode === 'checking' && !document.hidden) simple('电脑还没送来新版界面，已打开简版。', false);
      }, 8000);
    } else if (mode === 'old') {
      await send('hello', {}, true);
      if (openId) await send('open', { id: openId }, true);
    }
  }
  // 只把尚未回话的写请求加密留在手机。重开时在原来的五分钟内用同一编号取回结果。
  async function pendingWrites(phone) {
    const key = 'pending:' + phone, list = new Map();
    const valid = (item, now) => item && Math.abs(now - item.t) <= 300000;
    try {
      const packed = await db.get(key);
      if (packed) for (const item of await unseal(packed, 'pending')) {
        if (valid(item, Date.now())) list.set(item.req.id, item);
      }
    } catch { /* 损坏或换过配对的记录不执行 */ }
    async function save() {
      if (stopped) return;
      if (!list.size) return db.delete(key);
      const packed = await seal([...list.values()], 'pending');
      if (!stopped) await db.set(key, packed);
    }
    // 页面回到任务列表后再点一次，按钮位置和字段顺序可能变了。只拿操作本身来核对。
    function actionKey({ method, path, query, body }) {
      const content = body && typeof body === 'object' ? { ...body, via: undefined } : body;
      return JSON.stringify([method, path, query, content], (_, v) => v && typeof v === 'object' && !Array.isArray(v)
        ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
    }
    function duplicate(req) {
      if (!list.size || list.has(req.id)) return false;
      const action = actionKey(req), now = Date.now();
      return [...list.values()].some(item => valid(item, now) && actionKey(item.req) === action);
    }
    function notice(text, kind = 'err') {
      if (stopped) return;
      const note = el('div', 'toast ' + kind, text);
      ($('toasts') || document.body).append(note);
      setTimeout(() => note.remove(), 10000);
    }
    async function recover(req, warned = false) {
      if (stopped || !valid(list.get(req.id), Date.now())) return;
      try {
        const r = await channel.recover(req);
        if (r.body?.code === 'uncertain') notice(shell.uncertain);
        else if (r.status < 200 || r.status >= 300) notice('上次的操作没完成。' + (r.body?.error || '请刷新核对。'));
        else notice('上次的操作已完成，请刷新查看。', 'ok');
      } catch (e) {
        if (stopped || e.code === 'revoked') return;
        if (e.code === 'offline' || e.code === 'timeout') {
          if (!warned) notice(shell.uncertain);
          setTimeout(() => recover(req, true), 10000);
        } else notice('没能确认上次的操作。' + (e.message || '请刷新核对。'));
      }
    }
    return {
      saved: [...list.values()].map(x => x.req), recover, duplicate,
      async remember(writes, recovery) {
        const now = Date.now();
        for (const [id, item] of list) if (!valid(item, now)) list.delete(id);
        const fresh = writes.filter(req => !list.has(req.id));
        if (recovery) { // 在后台排队也算时间，过期的操作不能重新记为刚刚点击。
          if (fresh.length) throw Error('操作已超过五分钟，请先刷新核对。');
          return;
        }
        if (list.size + fresh.length > 16) throw Error('还有操作没收到回复，请先到电脑上核对。');
        if (fresh.some(duplicate)) throw Object.assign(Error(shell.uncertain), { code: 'uncertain' });
        for (const req of fresh) list.set(req.id, { t: now, req });
        try { await save(); }
        catch {
          for (const req of fresh) list.delete(req.id);
          throw Error('手机没能保存这次操作，暂时没有发出。请检查可用空间。');
        }
      },
      async received(writes) {
        for (const req of writes) list.delete(req.id);
        try { await save(); } catch { /* 下次仍用原编号向电脑核对 */ }
      },
    };
  }
  let needsRefresh = false;
  function changed() {
    if (stopped) return;
    needsRefresh = document.hidden || mode !== 'ready';
    if (needsRefresh) return;
    // 先发可见会话的增量，列表和待办一并取。提示本身不能改页面上的决定或状态。
    globalThis.lpCodeNotice?.();
    globalThis.fwLoad?.();
  }
  async function launch(m) {
    clearTimeout(probeTimer);
    mode = 'loading';
    $('pair-msg').textContent = '正在核对电脑上的界面…';
    $('loading').hidden = false;
    try {
      if (!m.tiers || typeof m.tiers !== 'object' || Array.isArray(m.tiers)) throw shell.broken();
      const writes = await pendingWrites(cred.phone);
      if (stopped) return;
      if (makeDirect) {
        try {
          direct = makeDirect({ phone: cred.phone, session: probe, rand, seal, unseal, invalid,
            refresh: (fields, ref) => send('routes', fields, true, ref) });
          await direct.start(m.direct);
        } catch { direct?.stop(); direct = null; } // 旧安装包或直连不可用，继续用中继
        if (stopped) return;
      }
      channel = shell.channel({
        tiers: m.tiers, onRevoke: invalid, onChange: changed,
        async send(op, fields, check) {
          if (!direct) return send(op, fields, true);
          const items = await direct.send(op, fields, check);
          if (!items) { check?.(); return send(op, fields, true, undefined, check); }
          for (const item of items) channel?.take(item);
        },
        remember: writes.remember, received: writes.received, duplicate: writes.duplicate, onWriteTimeout: req => writes.recover(req, true),
        progress(received, total) {
          const n = Math.floor(received * 100 / total);
          $('pair-msg').textContent = '正在取电脑上的界面… ' + n + '%';
          $('loading').value = n;
        },
      });
      channel.pause(document.hidden);
      downloading = shell.download(m.manifest, db, channel);
      let files;
      try { files = await downloading; } finally { downloading = null; }
      if (stopped) return;
      $('pair-msg').textContent = '正在打开回环…';
      launched = true; mountTried = true;
      loadAbort = new AbortController();
      await shell.mount(files, channel, loadAbort.signal);
      if (stopped) return;
      mode = 'ready';
      direct?.show();
      if (needsRefresh) changed();
      for (const req of writes.saved) void writes.recover(req);
    } catch (e) {
      launched = false;
      if (e.status === 401) return invalid();
      if (e.code === 'pair_required') return simple(e.message, true, false);
      simple(e.code === 'integrity' ? '界面和电脑上的内容对不上，已停止加载，现在只能查看。'
        : '没能取到完整界面，现在只能查看。网络好了可以再试：', true);
    }
  }

  // ---- 发给电脑
  let lastView = Promise.resolve();
  function send(op, ...args) {
    if (op !== 'open' && op !== 'close') return sendNow(op, ...args);
    // 简版的 close 不带编号。加密或限流重试慢一步，就会关掉刚打开的新单。
    const next = lastView.then(() => sendNow(op, ...args));
    lastView = next.catch(() => {}); // 原调用者仍收到错误，下一次换单可以继续
    return next;
  }
  async function sendNow(op, extra = {}, silent = false, ref = rand(9), check) {
    if (!cred || stopped) throw Object.assign(Error('配对已失效'), { status: 401, code: 'revoked' });
    const n = rand(18);
    // 轮到发送时再加密并取时间戳，避免页面在后台排队超过 5 分钟后带着旧时间戳发出被电脑按过期丢掉。
    const pack = async () => {
      if (!cred || !aes || stopped) throw Object.assign(Error('配对已失效'), { status: 401, code: 'revoked' });
      const data = await seal({ op, n, t: Date.now(), ref, ...extra });
      check?.(); // 直连切回中继时，等前台或限流、加密期间也可能已经取消。
      return { data };
    };
    // 云端每台手机每秒 3 次（拉取也算）：连着点碰上限流就按它说的等一下再发，最多三次
    let r;
    for (let i = 0; ; i++) {
      try { r = await api('POST', '/v1/relay/send', pack); break; }
      catch (e) { if (!['hello', 'open', 'close', 'request', 'next', 'routes'].includes(op) || e.status !== 429 || i >= 2) throw e; }
    }
    if (r.desk) channel?.link(r.desk.online);
    if (!silent && r.desk && !r.desk.online) toast('电脑现在不在线：5 分钟内连上才会处理，超过就作废，到时请重新操作', 6000); // 电脑只收 5 分钟内发出的消息（remote/phone-relay.js SKEW）
    return ref;
  }
  const quiet = (p) => p.catch((e) => { if (e.status === 401) forget('这台手机的配对已失效，请在电脑上重新扫码。'); else toast('连接失败，请检查手机网络，并确认电脑上的回环还开着。', 6000); });

  // ---- 收消息（长轮询）
  async function poll() {
    if (polling) return;
    polling = true;
    let backoff = 2000, lastFeed = 0;
    while (!stopped && cred && !document.hidden) {
      // 两次拉取至少隔 0.4 秒：日志推得勤时给点按钮留出余量（总量由 pace 管）
      const gap = 400 - (Date.now() - lastFeed);
      if (gap > 0) await new Promise((ok) => setTimeout(ok, gap));
      if (stopped || !cred || document.hidden) break;
      lastFeed = Date.now();
      pollAbort = new AbortController();
      const limit = setTimeout(() => pollAbort?.abort(), 40000);
      try {
        if (needHello) { await hello(); needHello = pollAbort.signal.aborted; }
        const q = new URLSearchParams({ since: seq == null ? '' : String(seq), epoch, wait: '1' });
        const r = await api('GET', '/v1/relay/feed?' + q, null, pollAbort.signal);
        backoff = 2000;
        deskState(r.desk);
        if (r.resync) {
          const first = seq == null;
          seq = r.seq; epoch = r.epoch;
          if (!first) { banner('重新同步中…'); setTimeout(() => banner(''), 2500); }
          if (channel) { channel.invalidate(); channel.resume(); changed(); }
          else needHello = true;
          continue;
        }
        let got = 0, refresh = false;
        for (const it of r.items) {
          if (!Number.isSafeInteger(it?.seq) || it.seq <= seq) continue;
          seq = it.seq;
          let m;
          try { m = await unseal(it.data); } catch { continue; } // 不是这把钥匙加的，或者被改过：丢掉
          got++;
          // 切回前台可能一起收到好几次变化。逐条验密、接序号，只需补读一次当前状态。
          if (m?.k === 'changed') refresh = true;
          else take(m);
        }
        if (refresh) take({ k: 'changed' });
        if (missed.n && got) { banner('已同步切走期间的变化'); setTimeout(() => banner(''), 2500); missed.n = 0; }
        if (document.hidden) break; // 切到后台就停，回来再接着拉
      } catch (e) {
        if (e.name === 'AbortError') break;
        if (e.status === 401) { forget('这台手机的配对已失效，请在电脑上重新扫码。'); break; }
        if (e.status === 429) continue; // pace 按两路共用的时间退避
        dot('off', '连不上云端，请检查手机网络');
        await new Promise((ok) => setTimeout(ok, e.retryAfter ? e.retryAfter * 1000 : backoff));
        backoff = Math.min(backoff * 2, 30000);
      } finally { clearTimeout(limit); }
    }
    polling = false; pollAbort = null;
    if (!document.hidden && !stopped && cred) poll();
  }
  function deskState(d) {
    if (!d) return;
    const back = d.online && deskOnline === false;
    deskOnline = d.online;
    channel?.link(d.online, d.seenAt);
    if (launched) return;
    if (back && mode === 'old' && !readOnly && shell?.mount && shell.media) recheck('电脑已上线，正在重新连接…');
    if (d.online) dot('on', makeDirect ? '电脑在线 · 云端中转' : '电脑在线');
    else dot('off', '电脑不在线' + (d.seenAt ? '（' + ago(d.seenAt) + '在线过）' : ''));
    $('board-at').textContent = d.online ? '' : '电脑不在线，看到的是' + (snap ? ago(snap.at) : '之前') + '的内容。';
  }
  document.addEventListener('visibilitychange', () => {
    channel?.pause(document.hidden);
    direct?.visibility();
    if (document.hidden) {
      // 不再拉取时，也不能因等不到电脑给的界面而误退回简版。
      if (mode === 'checking' && probe) { clearTimeout(probeTimer); needHello = true; }
      pollAbort?.abort();
      return;
    }
    wakePage();
    if (!cred) return;
    if (needsRefresh) changed();
    missed.n = 1; // 回来以后第一批算「补上的」
    if (mode === 'old') needHello = true;
    if (pollAbort && needHello) pollAbort.abort();
    if (!polling) poll();
  });

  function take(m) {
    if (stopped || !m) return;
    if (m.k === 'routes' || m.k === 'routesChanged') { direct?.take(m); return; }
    if (m.k === 'failed' && m.code === 'pair_required') {
      if (mode === 'checking' && m.ref === probe) {
        clearTimeout(probeTimer);
        $('pair-msg').textContent = m.message;
        return;
      }
      if (mode === 'old') return toast(m.message, 8000);
    }
    if (mode === 'checking' && m.k === 'welcome' && m.ref === probe) { void launch(m); return; }
    if (mode === 'ready' || mode === 'loading') { channel?.take(m); return; }
    if (mode === 'checking') { if (m.k === 'snap') snap = m; return; }
    if (m.k === 'snap') { snap = m; renderBoard(); }
    else if (m.k === 'job' && m.id === openId) {
      clearTimeout(readTimer);
      if (m.gone) return readFailed(m.msg || '电脑找不到这一单，请回看板核对。');
      const d = m.detail;
      if (!d || d.id !== openId || !Object.hasOwn(ST, d.status) || !Array.isArray(d.files) ||
          d.files.some(f => !f || typeof f.path !== 'string' || !f.path.trim() || !Number.isFinite(f.add) || !Number.isFinite(f.del)) ||
          (d.fileCount != null && (!Number.isSafeInteger(d.fileCount) || d.fileCount < d.files.length)) ||
          (d.patch != null && typeof d.patch !== 'string') ||
          (d.status === 'awaiting' && !d.files.length) ||
          ((d.phoneBlock != null || d.status === 'awaiting') && (!Array.isArray(d.phoneBlock) || d.phoneBlock.some(v => typeof v !== 'string' || !v.trim()))))
        return readFailed('收到的任务详情不完整，无法核对改动。');
      job = d; renderJob();
    } else if (m.k === 'log' && m.id === openId) {
      log = m.full != null ? m.full : (log + m.add).slice(-60000);
      const pre = $('j-log'), atEnd = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 8;
      pre.textContent = log || '（还没有日志）';
      if (atEnd) pre.scrollTop = pre.scrollHeight;
    } else if (m.k === 'reply') {
      const entry = pending.get(m.ref);
      if (entry) {
        clearTimeout(entry.timer); pending.delete(m.ref);
        if (entry.op === 'rework' && m.ok) notes.delete(entry.id);
        if (openId === entry.id) {
          if (m.ok && job === entry.job) readFailed('电脑已收到操作，等最新进度。');
          else syncPending();
        }
        toast((openId === entry.id ? '' : '「' + entry.title + '」') + (m.ok ? '✓ ' : '') + m.msg, m.ok ? 3500 : 6000);
        return;
      }
      const late = latePending.get(m.ref);
      if (!late) return;
      latePending.delete(m.ref);
      if (late.op === 'rework' && m.ok) notes.delete(late.id);
      toast('「' + late.title + '」收到迟到的回执：' + (m.ok ? '✓ ' : '') + m.msg, 6000);
      if (openId === late.id) quiet(send('open', { id: openId }, true));
    }
  }

  // ---- 看板
  function item(list, title, sub, onClick) {
    const li = el('li'), b = el('button');
    b.type = 'button'; b.append(el('span', 't', title), el('span', 's', sub)); b.onclick = onClick;
    li.append(b); list.append(li);
  }
  function renderBoard() {
    if (!snap) { $('needs').replaceChildren(el('li', 'empty', '等电脑发来最新情况…')); $('runs').replaceChildren(); $('needs-n').textContent = ''; $('runs-n').textContent = ''; return; }
    if (!openId) $('title').textContent = '回环' + (snap.awaiting ? ' · ' + snap.awaiting + ' 单等批准' : '');
    const needs = $('needs'); needs.replaceChildren();
    for (const n of snap.needs) item(needs, n.title || n.id, n.why || '', () => (n.kind === 'approve' || n.kind === 'impact' || snap.runs.some((r) => r.id === n.id) ? openJob(n.id, n.title) : toast('这一项请到电脑上处理')));
    if (!snap.needs.length) needs.append(el('li', 'empty', '没有要你处理的'));
    $('needs-n').textContent = snap.needs.length ? snap.needs.length + ' 项' : '';
    const runs = $('runs'); runs.replaceChildren();
    for (const r of snap.runs) item(runs, r.title || r.id, [statusText(r.status), r.executor, r.progress].filter(Boolean).join(' · '), () => openJob(r.id, r.title));
    if (!snap.runs.length) runs.append(el('li', 'empty', '没有单子'));
    $('runs-n').textContent = snap.live ? snap.live + ' 单在跑' : '';
    const tk = $('tickets'); tk.replaceChildren();
    $('tickets-wrap').hidden = !(snap.board && snap.board.tickets.length);
    if (snap.board) for (const t of snap.board.tickets) item(tk, t.title, statusText(t.status) + (t.run ? ' · ' + statusText(t.run.status) : ''), () => (t.run ? openJob(t.run.id, t.title) : toast('这张工单还没派单')));
  }

  // ---- 单子详情
  function clearJob() {
    job = null; log = ''; clearTimeout(readTimer);
    for (const x of ['j-error', 'j-block', 'j-check', 'j-verify-box', 'j-answer-box', 'j-cut', 'j-pending', 'b-retry', ...actions]) $(x).hidden = true;
    $('j-files-h').textContent = '改动';
    $('j-diff').replaceChildren(); $('j-log').textContent = '';
    for (const id of ['j-verify-box', 'j-answer-box', 'j-log-box']) $(id).open = false;
  }
  function readFailed(why) {
    clearJob();
    $('j-status').textContent = why + ' 请重新读取，或返回看板。';
    $('b-retry').hidden = false;
  }
  function openJob(id, title) {
    const version = ++readVersion;
    clearJob(); openId = id;
    $('title').textContent = title || id;
    $('j-status').textContent = '正在向电脑要这一单的详情…';
    show('v-job'); scrollTo(0, 0);
    const fail = () => {
      if (version === readVersion && !job) readFailed('还没读到。请检查手机网络，确认电脑联网、回环还开着。');
    };
    readTimer = setTimeout(fail, 20000);
    send('open', { id }).catch(e => {
      if (e.status === 401) forget('这台手机的配对已失效，请在电脑上重新扫码。');
      else fail();
    });
  }
  $('b-retry').onclick = () => { if (openId) openJob(openId, $('title').textContent); };
  function back() {
    if (openId) quiet(send('close'));
    ++readVersion; openId = ''; clearJob();
    show('v-board'); renderBoard();
  }
  $('b-back').onclick = back;

  function renderJob() {
    const j = job;
    $('title').textContent = j.title || j.id;
    $('j-status').textContent = [statusText(j.status), j.executor, j.model, j.progress].filter(Boolean).join(' · ');
    $('j-error').hidden = !j.error; $('j-error').textContent = j.error || '';
    const blocks = (j.phoneBlock || []).filter(Boolean);
    // 「未自动检查」只提示、不拦：能不能批以电脑发来的 phoneBlock 为准（同 remote/flow.js phoneBlockOf，U8；N1 ⑤ 走查实测手机被这里多拦了一道）
    const unchecked = j.noVerify && !j.verifyResult;
    const patch = j.patch?.trim() ? j.patch : '';
    const versionOK = typeof j.sha256 === 'string' && /^[0-9a-f]{64}$/.test(j.sha256);
    const problem = j.patchError || (!patch ? '还没收到改动内容' : !versionOK ? '无法核对改动的版本' : '');
    if (j.status === 'awaiting' && problem) blocks.push(problem + '，请重新读取或到电脑上核对。');
    $('b-retry').hidden = j.status !== 'awaiting' || !problem;
    const canApprove = j.status === 'awaiting' && !blocks.length;
    $('b-approve').hidden = readOnly || !canApprove;
    $('b-cancel').hidden = readOnly || TERMINAL.has(j.status) || ['done', 'check-ok', 'check-red'].includes(j.status);
    $('b-rework').hidden = readOnly || !(TERMINAL.has(j.status) && j.mode === 'write' && j.files.length && !['applied', 'batched', 'cancelled'].includes(j.status));
    const why = j.status === 'awaiting' ? blocks : [];
    const desktop = {
      'awaiting-start': '请在电脑打开这一单，核对文件夹和权限后允许开始。',
      'awaiting-impact': '请在电脑打开这一单，先确认会影响哪些内容。',
      conflict: '改动和现在的文件有冲突，请在电脑上核对并处理。'
    };
    $('j-block').textContent = desktop[j.status] || (why.length ? '这一单要到电脑上批：' + why.join('；') : '');
    $('j-block').hidden = !$('j-block').textContent;
    $('j-check').hidden = !unchecked;
    $('j-check').textContent = j.conflictLeft ? '未自动检查，文件里还有没处理完的冲突，请回电脑核对。' : '未自动检查。没有运行项目测试，请自己核对结果。';
    $('j-verify-box').hidden = !j.verifyResult;
    if (j.verifyResult) { $('j-verify-sum').textContent = '检查' + (j.verifyResult.code === 0 ? '通过' : '没过（退出码 ' + j.verifyResult.code + '）'); $('j-verify').textContent = j.verifyResult.out || ''; }
    $('j-answer-box').hidden = !j.answer; $('j-answer').textContent = j.answer || '';
    const count = j.fileCount || j.files.length;
    $('j-files-h').textContent = count ? '改动（' + count + ' 个文件）' : '改动';
    const warnings = [];
    if (j.fileCount > j.files.length) warnings.push('手机只收到前 ' + j.files.length + ' 个文件的清单。');
    if (j.patchCut || !patch && count) warnings.push('手机上看不全改动。');
    if (j.patchError) warnings.push('读取改动失败：' + j.patchError);
    if (renderDiff(patch, j.files, j.patchError)) warnings.push('图片等二进制文件不能在这里预览。');
    $('j-cut').hidden = !warnings.length;
    $('j-cut').textContent = warnings.length ? warnings.join('') + '完整内容请到电脑上看。' : '';
    syncPending();
  }

  // 按文件折叠的统一 diff：加行绿、删行红、@@ 段头浅蓝
  // Git 会把中文路径写成带双引号的八进制 UTF-8 字节串。
  function gitPath(path) {
    if (!path.startsWith('"')) return path;
    return path.slice(1, -1).replace(/(?:\\[0-7]{3})+|\\./g, s => {
      if (s.length === 2) return ({ t: '\t', n: '\n', r: '\r' })[s[1]] || s[1];
      return dec.decode(Uint8Array.from(s.match(/[0-7]{3}/g), n => parseInt(n, 8)));
    });
  }
  function renderDiff(patch, files, error) {
    const box = $('j-diff'); box.replaceChildren();
    if (!patch) { box.append(el('p', 'hint', error || (files.length ? '手机没收到改动内容，请到电脑上看。' : '还没有改动'))); return false; }
    const parts = String(patch).split(/^(?=diff --git )/m).filter((p) => p.trim());
    const byPath = new Map(files.map(f => [f.path, f]));
    let binary = false;
    const meta = { 'new file mode': '新建文件，权限', 'deleted file mode': '删除文件，原权限', 'old mode': '原权限', 'new mode': '新权限',
      'rename from': '改名前', 'rename to': '改名后', 'copy from': '复制自', 'copy to': '复制到' };
    for (const [i, part] of parts.entries()) {
      const lines = part.split('\n');
      const m = /^diff --git (?:"(?:\\.|[^"\\])*"|a\/.+?) ("b\/(?:\\.|[^"\\])*"|b\/.+)$/.exec(lines[0]);
      let name = m ? gitPath(m[1]).slice(2) : '';
      if (!byPath.has(name) && files[i] && (!name || lines[0].endsWith(' b/' + files[i].path))) name = files[i].path;
      const f = byPath.get(name);
      const d = el('details', 'file'); d.open = parts.length <= 3 || i === 0;
      const s = el('summary', null, name || '改动 ' + (i + 1));
      if (f) s.append(el('span', 'n', '+' + f.add + ' −' + f.del));
      const body = el('div', 'diff');
      let hunk = false;
      for (const line of lines) {
        if (line.startsWith('@@')) hunk = true;
        if (!hunk) {
          if (/^(diff --git|index |--- |\+\+\+ |similarity index)/.test(line)) continue;
          if (/^(GIT binary patch|Binary files )/.test(line)) {
            binary = true; body.append(el('div', 'meta', '二进制文件，请到电脑上看。')); break;
          }
          const key = Object.keys(meta).find(k => line.startsWith(k + ' '));
          if (key) { body.append(el('div', 'meta', meta[key] + '：' + gitPath(line.slice(key.length + 1)))); continue; }
        }
        const c = line.startsWith('@@') ? 'hunk' : line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : line.startsWith('\\') ? 'meta' : '';
        body.append(el('div', c, line));
      }
      d.append(s, body); box.append(d);
    }
    return binary;
  }

  function busy() { return [...pending.values()].some(entry => entry.id === openId); }
  function syncPending() {
    const wait = busy();
    for (const id of actions) $(id).disabled = wait;
    $('j-pending').hidden = !wait;
    $('j-pending').textContent = wait ? '已发出请求，等电脑回话，请勿重复操作。' : '';
  }
  async function act(btn, op, extra) {
    if (readOnly || !job || btn.hidden || btn.disabled || busy() || job.id !== openId) return;
    const id = openId, ref = rand(9), title = job.title || id;
    const unknown = (timedOut = false) => {
      if (!pending.delete(ref)) return;
      if (timedOut) {
        latePending.set(ref, { id, title, op });
        if (latePending.size > 20) latePending.delete(latePending.keys().next().value);
      }
      const msg = '还不能确定有没有成功，请先核对这一单的进度，不要重复提交。';
      if (id === openId) readFailed(msg);
      else toast('「' + title + '」' + msg, 6000);
    };
    const timer = setTimeout(() => unknown(true), 30000);
    pending.set(ref, { id, title, job, op, timer });
    syncPending();
    try { await send(op, { id, ...extra }, false, ref); }
    catch (e) {
      clearTimeout(timer);
      if (e.status === 401) { pending.delete(ref); forget('这台手机的配对已失效，请在电脑上重新扫码。'); }
      else if (e.status === 429) { pending.delete(ref); syncPending(); toast('操作太快了，这次没有发出去，请等几秒再试。', 6000); }
      else unknown(false);
    }
  }
  $('b-approve').onclick = () => {
    if (!job || busy() || $('b-approve').hidden) return;
    const hints = ['j-cut', 'j-check'].filter(id => !$(id).hidden).map(id => $(id).textContent + '\n').join('');
    if (confirm(hints + '批准合入「' + (job.title || job.id) + '」？')) act($('b-approve'), 'approve', { sha256: job.sha256 });
  };
  $('b-cancel').onclick = () => { if (job && !busy() && confirm('中止这一单？')) act($('b-cancel'), 'cancel'); };
  $('b-rework').onclick = () => {
    if (!job || busy()) return;
    const note = (prompt('打回：写一句话告诉它怎么改（最多 2000 字）', notes.get(openId) || '') || '').trim();
    if (!note) return;
    notes.set(openId, note);
    if (note.length > 2000) return toast('超过 2000 字，没发出去。再点「打回」精简原文。', 6000);
    act($('b-rework'), 'rework', { note });
  };

  start();
})();
