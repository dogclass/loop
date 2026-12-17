'use strict';
// 提醒独立于看板。配对、密钥和页面请求仍由手机页管理，提醒只用手机凭据。
(() => {
  // 手机凭据由手机页（m.js）管，存在 IndexedDB 里，不再留在 localStorage。手机页先加载，留下一个只给提醒用的入口；
  // 这里取走后立刻从 window 上删掉，之后挂上的电脑界面看不到。
  const link = window.LoopPhonePushLink;
  try { delete window.LoopPhonePushLink; } catch { /* 删不掉也只是多留一个读令牌的入口 */ }
  const button = document.getElementById('b-push');
  if (!button) return;
  // 壳挂上电脑界面后会封掉页面的直接联网（m-loader.js blockNetwork），提醒只连本站 /v1/relay/，先把原生入口留好。
  const nativeFetch = window.fetch.bind(window);
  const manifest = document.createElement('link');
  manifest.rel = 'manifest'; manifest.href = '/m.webmanifest'; document.head.append(manifest);
  // iPhone「添加到主屏幕」不读清单里的图标，只认这一条
  const touchIcon = document.createElement('link');
  touchIcon.rel = 'apple-touch-icon'; touchIcon.href = '/m-icons/apple-touch-icon.png'; document.head.append(touchIcon);
  const note = document.createElement('p');
  note.className = 'hint'; note.setAttribute('role', 'status'); note.hidden = true;
  button.parentElement.after(note);
  const say = text => { note.textContent = text; note.hidden = !text; };
  // 第一次开提醒前单独征求同意（隐私政策「手机提醒与境外推送服务」一节）：推送地址要交给手机系统或浏览器的推送服务。
  // 同意了才申请通知权限、去订阅；不同意就不开，手机页其他功能照常。同意记录（政策版本号和时间）存在这台手机上，
  // 订阅时一起报给云端。申请权限要在「同意并开启」这一下点击里直接发生，所以同意框是页面里的一块，不用系统对话框。
  const CONSENT = 'loop-push-consent-v1';
  const consentText = '开启提醒前请确认：提醒要经过手机系统或浏览器自带的推送服务（谷歌、苹果、微软或 Mozilla，服务器可能在境外）。' +
    '回环云端会把这台手机的推送地址交给它们；提醒内容是加密的，只有类别和数量（等你处理、做完、出错各几单），不含单子标题、文件和代码。' +
    '不同意就不开提醒，手机页的其他功能照常用。';
  const ask = document.createElement('div');
  ask.className = 'push-consent'; ask.hidden = true;
  ask.setAttribute('role', 'group'); ask.setAttribute('aria-label', '开启提醒前的同意');
  const askText = document.createElement('p');
  askText.className = 'hint'; askText.textContent = consentText;
  const askLink = document.createElement('a');
  askLink.target = '_blank'; askLink.rel = 'noopener'; askLink.textContent = '查看隐私政策'; askLink.hidden = true;
  const yes = document.createElement('button');
  yes.type = 'button'; yes.textContent = '同意并开启';
  const no = document.createElement('button');
  no.type = 'button'; no.className = 'ghost'; no.textContent = '不同意';
  ask.append(askText, askLink, yes, no);
  note.after?.(ask);
  let policy = { version: null, url: null };
  function consented() {
    try {
      const c = JSON.parse(localStorage.getItem(CONSENT));
      return c && Number.isSafeInteger(c.at) ? { version: typeof c.version === 'string' ? c.version : null, at: c.at } : null;
    } catch { return null; }
  }
  function remember() {
    const c = { version: policy.version, at: Date.now() };
    try { localStorage.setItem(CONSENT, JSON.stringify(c)); } catch { /* 存不了：这次照样开，下次再问 */ }
    return c;
  }
  // 同意框上显示的政策链接和版本号：读本站公开的 /v1/policy，读不到也能同意（版本号记空）
  async function loadPolicy() {
    try {
      const r = await nativeFetch('/v1/policy', { credentials: 'omit', redirect: 'error', cache: 'no-store' });
      const p = r.ok ? await r.json() : null;
      if (p && typeof p.version === 'string' && /^\d{1,6}(\.\d{1,6}){0,3}$/.test(p.version)) policy.version = p.version;
      if (p && typeof p.url === 'string' && /^https:\/\//.test(p.url)) { policy.url = p.url; askLink.href = p.url; askLink.hidden = false; }
    } catch { /* 没网也能先同意，开提醒那一步会再提示 */ }
  }
  const ua = navigator.userAgent;
  const ios = /iPhone|iPad|iPod/i.test(ua) || /Macintosh/.test(ua) && navigator.maxTouchPoints > 1;
  const installed = navigator.standalone || window.matchMedia?.('(display-mode: standalone)').matches;
  const embedded = /MicroMessenger|\bQQ\/|Qzone\/|QQBrowser/i.test(ua);
  const supported = window.isSecureContext && navigator.serviceWorker && window.PushManager && window.Notification;
  const denied = '通知已被关闭。请在系统或浏览器设置里允许回环发送通知，再来开启。';
  const unsupported = '这里不能接收网页提醒。请用系统浏览器打开，如果仍不支持，请更新系统和浏览器。';
  const home = '① 用 Safari 打开手机页，点「分享」。② 选「添加到主屏幕」，点「添加」。③ 从主屏幕打开回环，按提示配对后点「开启提醒」。';
  const copy = '主屏幕里的回环需要单独配对。在电脑点「用手机扫码」，用手机相机对准新码，按住识别出的链接，选「复制」，不要打开。回到这里点「粘贴配对链接」。链接能用来连接你的电脑，请别发给别人。';
  let owner, stale = false, enabled = false, busy = false, revision = 0;

  function token() {
    try {
      const t = typeof link?.token === 'function' ? link.token() : JSON.parse(localStorage.getItem('loop-relay-v1'))?.token;
      return typeof t === 'string' && /^lp1_[\w-]{43}$/.test(t) ? t : '';
    } catch { return ''; }
  }
  function display() {
    button.disabled = busy;
    button.textContent = !owner && ios && installed && !embedded ? '粘贴配对链接' : enabled ? '关闭提醒' : '开启提醒';
  }
  // iOS 主屏幕应用可能没有复制 Safari 的本地存储。只接受本站新二维码，仍交给原配对流程。
  function pastePair() {
    const input = window.prompt(copy);
    if (!input) return;
    let u;
    try { u = new URL(input.trim()); } catch { /* 下面统一提示 */ }
    if (!u || u.origin !== location.origin || u.username || u.password || u.pathname !== '/m' || u.search ||
        !/^#rp_[\w-]{12}\.[\w-]{43}\.[\w-]{43}$/.test(u.hash)) return say('没认出这个链接，请复制电脑上新生成的二维码链接。');
    // 换查询串让手机页重新加载；配对码和密钥始终在 # 后面，页面启动时立即抹去。
    location.replace('/m?pair=1' + u.hash);
  }
  function userError(text) { return Object.assign(Error(text), { userMessage: text }); }
  function bounded(promise) {
    let timer;
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(Error()), 20000); });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
  }
  function check(who) {
    if (!who || who !== token()) throw userError('这台手机的配对已变化，请重新打开手机页。');
  }
  async function api(who, action, body) {
    for (let attempt = 0; ; attempt++) {
      check(who);
      // 提醒与看单共用这部手机的名额。等前台或退避期间可能已经重新配过。
      if (link?.pace) { await link.pace(); check(who); }
      let seconds = 1;
      const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 10000);
      try {
        const r = await nativeFetch('/v1/relay/' + action, { method: body ? 'POST' : 'GET', signal: controller.signal,
          credentials: 'omit', redirect: 'error', cache: 'no-store',
          headers: { authorization: 'Bearer ' + who, ...(body && { 'content-type': 'application/json' }) },
          ...(body && { body: JSON.stringify(body) }) });
        if (r.status === 401) {
          check(who);
          link?.revoked?.();
          throw userError('这台手机的配对已失效，请在电脑上重新扫码。');
        }
        if (r.status === 404) throw userError('云端还没开通手机提醒，等云端更新后再试。');
        if (r.status === 428) throw userError('隐私政策和用户协议有重要更新，请先在电脑上的回环里同意，再来开启提醒。');
        if (r.status === 400) throw userError('这个浏览器的提醒地址不受支持，请用系统浏览器打开。');
        if (r.ok) { const data = await r.json(); check(who); return data; }
        if (r.status === 429) {
          try {
            const n = Number((await r.json()).retryAfter);
            if (Number.isFinite(n) && n > 0) seconds = n;
          } catch { /* 限流回包损坏也至少等一秒 */ }
          link?.rateLimited?.(seconds);
        }
        if (r.status !== 429 || attempt) throw userError('暂时没能更改提醒，请稍后重试。');
      } finally { clearTimeout(timer); }
      // 旧页面尚未提供共用的计时器。
      if (!link?.rateLimited || !link?.pace) await new Promise(resolve => setTimeout(resolve, seconds * 1000 + 100 + Math.floor(Math.random() * 250)));
    }
  }
  function keyBytes(key) {
    const raw = atob(key.replace(/-/g, '+').replace(/_/g, '/'));
    if (raw.length !== 65 || raw.charCodeAt(0) !== 4) throw Error();
    return Uint8Array.from(raw, c => c.charCodeAt(0));
  }
  async function subscribe(who) {
    // 请求权限必须在点击中直接发生，之前不等网络、不弹其他对话框。
    const permission = Notification.permission === 'default' ? await Notification.requestPermission() : Notification.permission;
    if (permission !== 'granted') return say(permission === 'denied' ? denied : '还没允许通知。需要时再点「开启提醒」。');
    const config = await api(who, 'subscription');
    const key = keyBytes(config.publicKey);
    await bounded(navigator.serviceWorker.register('/sw.js', { scope: '/m' }));
    const reg = await bounded(navigator.serviceWorker.ready);
    let sub = await bounded(reg.pushManager.getSubscription());
    check(who);
    // 这部手机重新配过，不能把上一次配对的提醒交给新的配对。
    if (sub && !config.subscribed) { await bounded(sub.unsubscribe()); sub = null; }
    check(who);
    if (!sub) {
      try { sub = await bounded(reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key })); }
      catch (e) {
        if (Notification.permission === 'denied' || e?.name === 'NotAllowedError') throw userError(denied);
        if (/Android/i.test(ua)) throw userError('这台手机暂时收不到网页提醒，可以稍后再试；一直不行就等安卓 App。手机页仍然可以照常用。');
        throw e;
      }
    }
    const { endpoint, keys } = sub.toJSON();
    const consent = consented();
    const r = await api(who, 'subscribe', { endpoint, keys: { auth: keys.auth, p256dh: keys.p256dh }, ...(consent && { consent }) });
    if (r.subscribed !== true) throw Error();
    enabled = true;
    say('提醒已开启。只显示等你处理、做完和出错的单数。电脑上的回环要开着，设置里的「手机提醒」也要打开。');
  }
  async function unsubscribe(who) {
    const r = await api(who, 'unsubscribe', {});
    if (r.subscribed !== false) throw Error();
    enabled = false;
    try {
      const reg = await bounded(navigator.serviceWorker.getRegistration('/m'));
      const sub = await bounded(reg?.pushManager.getSubscription());
      if (who === token()) await bounded(sub?.unsubscribe());
    } catch { /* 云端已停止向这台手机推送 */ }
    say('这台手机的提醒已关闭。');
  }
  // 能不能开 / 关：不能就给出提示并返回假
  function ready() {
    if (embedded) return say('微信或 QQ 里不能接收提醒，请用系统浏览器打开。配对码用过了就回电脑重新生成，再用手机相机扫码。'), false;
    if (ios && !installed) return say(home), false;
    if (ios && installed && !token()) return pastePair(), false;
    if (!supported) return say(unsupported), false;
    if (!token()) return say('请先用手机相机扫电脑上的二维码，配好后再开启提醒。'), false;
    return true;
  }
  button.addEventListener('click', async () => {
    if (busy || !ready()) return;
    // 第一次开：先在页面里问同意，点「同意并开启」才申请权限
    if (!enabled && !consented()) {
      say(''); ask.hidden = false; askText.focus?.();
      return loadPolicy();
    }
    return toggle();
  });
  yes.addEventListener('click', () => {
    if (busy || !ready()) return;
    remember(); ask.hidden = true;
    return toggle();
  });
  no.addEventListener('click', () => {
    ask.hidden = true;
    say('没有开启提醒。手机页的其他功能照常用，需要时再点「开启提醒」。');
  });
  // 这里到 subscribe 里申请权限之间不能有等待，否则浏览器不认这次点击
  async function toggle() {
    const who = token();
    revision++; stale = false; busy = true; display(); say(enabled ? '正在关闭提醒…' : '正在开启提醒…');
    try {
      if (enabled) await unsubscribe(who); else await subscribe(who);
    } catch (e) {
      say(e.userMessage || (Notification.permission === 'denied' ? denied : '暂时连不上提醒服务，请检查网络后重试。手机页仍然可以照常用。'));
    } finally { busy = false; display(); }
  }

  // 不在加载时申请权限、注册或订阅。只在已经授权且有本机订阅时核对云端状态。
  async function refresh() {
    const who = token();
    if (owner === who && !stale) return;
    const stamp = ++revision;
    owner = who; stale = false; enabled = false;
    button.hidden = !who && !embedded && !ios;
    say(!who && ios && installed && !embedded ? copy : '');
    display();
    if (!who || embedded || ios && !installed || !supported || Notification.permission !== 'granted') return;
    try {
      const reg = await navigator.serviceWorker.getRegistration('/m');
      if (!(await reg?.pushManager.getSubscription())) return;
      const r = await api(who, 'subscription');
      if (stamp === revision && !busy) { enabled = r.subscribed === true; display(); }
    } catch {
      // 离线时仍可以看单子，点按钮再提示。没查成就别记成已核对，下次重画首屏或配对变化时再查。
      if (stamp === revision) stale = true;
    }
  }
  // 壳把整页换成电脑界面时，按钮、说明和主屏幕清单跟着旧页面一起被摘掉。电脑界面的手机首屏每次画完调 attach，
  // 把它们接到留好的位置上；点击逻辑还是上面这一份。
  window.LoopPush = Object.freeze({
    attach(host) {
      if (!host || typeof host.append !== 'function') return false;
      if (button.parentNode === host) return true;
      if (!manifest.isConnected) document.head.append(manifest);
      if (!touchIcon.isConnected) document.head.append(touchIcon);
      button.className = 'btn sm'; note.className = 'muted';
      yes.className = 'btn sm'; no.className = 'btn sm ghost'; askText.className = 'muted';
      host.append(button, note, ask);
      display();
      void refresh();
      return true;
    },
  });
  const pair = document.getElementById('v-pair');
  if (pair) new MutationObserver(refresh).observe(pair, { attributes: true, attributeFilter: ['hidden'] });
  window.addEventListener('storage', refresh);
  if (link) link.changed = refresh;
  refresh();
})();
