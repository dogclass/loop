'use strict';
// 手机 App 的启动页脚本。它跟着安装包走、在线更新换不掉，所以只做最少的事，任何一步不对就退回随包的界面：
//   1. 挑界面：本机存着在线更新下来的一包界面，签名对、每个文件的 sha256 对、比随包的新、这版安装包够用 → 用它；
//      否则用随包的 /shell/（build-web.js 生成）。
//   2. 装界面：样式、页面、脚本按界面 index.html 里的顺序装进本页（脚本一个接一个跑，和原来 defer 的顺序一样）。
//      新界面的脚本一装就报错 → 记下这个版本不再用，重开一次退回随包的界面。
//   3. 界面装完才在后台查更新，不拖慢打开：
//      loop/mobile/shell.json    新界面：文件按 sha256 存在 loop/mobile/shell/<sha256>，下载到本机，下次打开生效
//      loop/android/latest.json  新安装包：底部出一条「下载安装」，点了用系统浏览器下载（装新包要用户自己点）
//   两份清单都是 {body, sig}：body 是清单 JSON 原文，sig 是电脑版在线更新那把发布私钥对 body 的 Ed25519 签名，
//   由安装包里的 Rust（verify_release）核。发布：tools/publish-mobile.js。
(function () {
  const FEED = 'https://vps-bucket.oss-cn-beijing.aliyuncs.com/loop/';
  const APP = String(globalThis.LoopAppVersion || '0');
  const VER = /^\d+(\.\d+){2,3}$/;
  const NAME = /^[\w-]+(\.[\w-]+)*$/;
  const MAX_FILE = 4 * 1024 * 1024;
  const BAD = 'lp-shell-bad', LATER = 'lp-apk-later';
  const T = globalThis.LoopAppBootTest; // 只有单元测试会设

  // 挂上电脑界面后 m-loader 会把 fetch 换成一律拒绝，这里先留原生的
  const fetch0 = globalThis.fetch?.bind(globalThis);
  const io = T?.io || {
    fetch: fetch0,
    invoke: (cmd, args) => globalThis.__TAURI__.core.invoke(cmd, args),
    store: idbStore(),
    sha256: async (buf) => hex(await crypto.subtle.digest('SHA-256', buf)),
    ls: (() => { try { return globalThis.localStorage; } catch { return null; } })(),
  };
  const lsGet = (k) => { try { return io.ls?.getItem(k) ?? null; } catch { return null; } };
  const lsSet = (k, v) => { try { io.ls?.setItem(k, v); } catch { /* 存不下只是下次多提醒一次 */ } };

  function hex(buf) { return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join(''); }
  // 1.2.20 < 1.2.20.1 < 1.2.21（界面在两次安装包之间单独发时用第四段）
  function vcmp(a, b) {
    const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number);
    for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0) ? 1 : -1;
    return 0;
  }

  function idbStore() {
    let dbp;
    const open = () => (dbp ||= new Promise((res, rej) => {
      const q = indexedDB.open('loop-app-shell', 1);
      q.onupgradeneeded = () => q.result.createObjectStore('kv');
      q.onsuccess = () => res(q.result);
      q.onerror = () => rej(q.error);
    }));
    const op = async (mode, fn) => {
      const db = await open();
      return new Promise((res, rej) => {
        const t = db.transaction('kv', mode);
        const q = fn(t.objectStore('kv'));
        t.oncomplete = () => res(q.result);
        t.onerror = t.onabort = () => rej(t.error);
      });
    };
    return {
      get: (k) => op('readonly', s => s.get(k)),
      put: (k, v) => op('readwrite', s => s.put(v, k)),
      del: (k) => op('readwrite', s => s.delete(k)),
      keys: () => op('readonly', s => s.getAllKeys()),
    };
  }

  // ---------------------------------------------------------------- 清单
  async function signedBody(body, sig, kind) {
    if (typeof body !== 'string' || typeof sig !== 'string' || (await io.invoke('verify_release', { body, sig })) !== true) throw Error('签名不对');
    const m = JSON.parse(body);
    if (m?.kind !== kind || !VER.test(m.version)) throw Error('清单不对');
    return m;
  }
  async function readSigned(url, kind) {
    const r = await io.fetch(url, { cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(20000) });
    if (r.status === 404) return null;
    if (!r.ok) throw Error('HTTP ' + r.status);
    const { body, sig } = await r.json();
    return { m: await signedBody(body, sig, kind), body, sig };
  }
  function shellOk(m) {
    const f = m.files;
    if (!VER.test(m.minApp) || !Array.isArray(f) || !f.length || f.length > 50) return false;
    const seen = new Set();
    for (const x of f) {
      if (!NAME.test(x?.path) || seen.has(x.path) || !/^[0-9a-f]{64}$/.test(x.sha256) || !Number.isSafeInteger(x.size) || x.size < 0 || x.size > MAX_FILE) return false;
      seen.add(x.path);
    }
    return seen.has('index.html');
  }
  // 这包界面在这台手机上能不能用（比随包的新、安装包够新、没被记成坏的）
  const usable = (m) => shellOk(m) && vcmp(m.version, APP) > 0 && vcmp(m.minApp, APP) <= 0 && lsGet(BAD) !== m.version;

  async function clearCache() {
    for (const k of await io.store.keys()) await io.store.del(k);
  }
  // 本机存的新界面：每次打开都重新核签名和文件，不对就整个清掉、用随包的
  async function loadCached() {
    const rec = await io.store.get('shell');
    if (!rec) return null;
    try {
      const m = await signedBody(rec.body, rec.sig, 'loop-mobile-shell');
      if (!usable(m)) throw Error('不用');
      const files = {};
      for (const f of m.files) {
        const buf = await io.store.get('f:' + f.sha256);
        if (!buf || buf.byteLength !== f.size || (await io.sha256(buf)) !== f.sha256) throw Error('文件不全：' + f.path);
        files[f.path] = buf;
      }
      return { version: m.version, files };
    } catch {
      await clearCache();
      return null;
    }
  }
  // 查新界面并下载（下次打开生效）。返回下载好的版本号，没有就返回 ''
  async function checkShell(running) {
    const got = await readSigned(FEED + 'mobile/shell.json', 'loop-mobile-shell');
    if (!got) return '';
    const { m, body, sig } = got;
    if (!usable(m) || vcmp(m.version, running) <= 0) return '';
    const have = await io.store.get('shell');
    if (have && VER.test(have.version) && vcmp(have.version, m.version) >= 0) return '';
    for (const f of m.files) {
      const old = await io.store.get('f:' + f.sha256);
      if (old && old.byteLength === f.size && (await io.sha256(old)) === f.sha256) continue;
      const r = await io.fetch(FEED + 'mobile/shell/' + f.sha256, { redirect: 'error', signal: AbortSignal.timeout(60000) });
      if (!r.ok) throw Error('下载 ' + f.path + ' 失败：HTTP ' + r.status);
      const buf = await r.arrayBuffer();
      if (buf.byteLength !== f.size || (await io.sha256(buf)) !== f.sha256) throw Error('下载的 ' + f.path + ' 对不上');
      await io.store.put('f:' + f.sha256, buf);
    }
    await io.store.put('shell', { version: m.version, body, sig }); // 文件都在了才写清单
    const keep = new Set(['shell', ...m.files.map(f => 'f:' + f.sha256)]);
    for (const k of await io.store.keys()) if (!keep.has(k)) await io.store.del(k);
    return m.version;
  }
  // 查新安装包。下载地址只认发布桶里 loop/android/ 下面的（App 的打开网址权限也只放行这里）
  async function checkApk() {
    const got = await readSigned(FEED + 'android/latest.json', 'loop-android');
    const m = got?.m;
    if (!m || vcmp(m.version, APP) <= 0) return null;
    if (typeof m.url !== 'string' || !m.url.startsWith(FEED + 'android/') || /[?#\\]|\.\./.test(m.url)) return null;
    return m;
  }

  // ---------------------------------------------------------------- 装界面
  const TYPES = { js: 'text/javascript', css: 'text/css', html: 'text/html' };
  function bundledSource() {
    return io.fetch('/shell/index.html', { cache: 'no-store' }).then(async (r) => {
      if (!r.ok) throw Error('随包的界面读不到：HTTP ' + r.status);
      return { html: await r.text(), url: (p) => '/shell/' + p };
    });
  }
  function cachedSource(files) {
    const urls = {};
    return {
      html: new TextDecoder().decode(files['index.html']),
      url: (p) => {
        if (!files[p]) throw Error('新界面缺文件：' + p);
        return (urls[p] ||= URL.createObjectURL(new Blob([files[p]], { type: TYPES[p.split('.').pop()] || 'application/octet-stream' })));
      },
    };
  }
  function attach(el) {
    return new Promise((res, rej) => {
      const src = el.src || el.href;
      const off = () => { removeEventListener('error', onError); el.onload = el.onerror = null; };
      const onError = (e) => { if (e.filename === src) { off(); rej(e.error || Error(e.message)); } };
      addEventListener('error', onError); // 脚本跑的时候抛错：先于 onload 到这里
      el.onload = () => { off(); res(); };
      el.onerror = () => { off(); rej(Error('装不上 ' + src)); };
      document.head.append(el);
    });
  }
  async function mount(src) {
    const doc = new DOMParser().parseFromString(src.html, 'text/html');
    const ref = (v) => {
      const p = String(v || '').replace(/^\//, '');
      if (!NAME.test(p)) throw Error('界面引用了认不出的文件：' + v);
      return src.url(p);
    };
    const scripts = [...doc.querySelectorAll('script')].map((s) => {
      if (!s.getAttribute('src')) throw Error('界面里不该有内联脚本');
      return ref(s.getAttribute('src'));
    });
    const sheets = [...doc.querySelectorAll('link[rel="stylesheet"]')].map(l => ref(l.getAttribute('href')));
    for (const s of doc.querySelectorAll('script, link')) s.remove();
    if (doc.title) document.title = doc.title;
    await Promise.all(sheets.map(href => attach(Object.assign(document.createElement('link'), { rel: 'stylesheet', href }))));
    document.body.replaceWith(document.importNode(doc.body, true));
    for (const s of scripts) await attach(Object.assign(document.createElement('script'), { src: s, async: false }));
  }

  // ---------------------------------------------------------------- 新安装包提示条
  function banner(m) {
    let gone = false;
    const bar = document.createElement('div');
    bar.id = 'lp-apk-update';
    bar.setAttribute('role', 'status');
    Object.assign(bar.style, { position: 'fixed', left: '12px', right: '12px', bottom: 'calc(12px + env(safe-area-inset-bottom, 0px))',
      zIndex: '2147483647', display: 'flex', gap: '8px', alignItems: 'center', padding: '10px 12px', borderRadius: '12px',
      background: '#1f2937', color: '#fff', font: '14px/1.4 system-ui, sans-serif', boxShadow: '0 4px 16px rgba(0,0,0,.25)' });
    const text = document.createElement('span');
    text.style.flex = '1';
    text.textContent = '回环有新版本 ' + m.version + '，装上才有新功能';
    const btn = (label, primary) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = label;
      Object.assign(b.style, { border: '0', borderRadius: '8px', padding: '6px 10px', font: 'inherit', whiteSpace: 'nowrap',
        background: primary ? '#3b82f6' : 'transparent', color: primary ? '#fff' : '#cbd5e1' });
      bar.append(b);
      return b;
    };
    bar.append(text);
    btn('下载安装', true).addEventListener('click', () => {
      io.invoke('plugin:opener|open_url', { url: m.url })
        .then(() => { text.textContent = '已在浏览器里下载，下载完点通知栏里的安装包安装'; })
        .catch(e => { text.textContent = '打不开浏览器：' + (e?.message || e); });
    });
    const put = () => { if (!gone && !bar.isConnected && document.body) document.body.append(bar); };
    // 挂上电脑界面时整个页面会被换掉（m-loader），换完再贴回去
    const watch = new MutationObserver(put);
    btn('以后再说', false).addEventListener('click', () => { gone = true; lsSet(LATER, m.version); watch.disconnect(); bar.remove(); });
    watch.observe(document, { childList: true });
    put();
  }

  // ---------------------------------------------------------------- 启动
  function fatal(e) {
    const p = document.createElement('p');
    p.style.padding = '24px';
    p.textContent = '回环打不开界面（' + (e?.message || e) + '）。请重新安装回环。';
    document.body.replaceChildren(p);
  }
  function later(running) {
    checkShell(running).catch(() => { /* 下次打开再查 */ });
    checkApk().then(m => { if (m && lsGet(LATER) !== m.version) banner(m); }).catch(() => {});
  }
  async function main() {
    // m.js 装入时会清除这个一次性标记。吊销后的重载只显示重扫提示，不再向外查更新。
    const unpaired = !location.hash && history.state?.loopUnpaired === true;
    let cached = null;
    try { cached = await loadCached(); } catch { /* 本机存储打不开就用随包的 */ }
    try {
      await mount(cached ? cachedSource(cached.files) : await bundledSource());
    } catch (e) {
      if (!cached) return fatal(e);
      lsSet(BAD, cached.version);
      return location.reload();
    }
    if (!unpaired) later(cached ? cached.version : APP);
  }

  if (T) T.api = { vcmp, shellOk, loadCached, checkShell, checkApk, clearCache, FEED };
  else main();
})();
