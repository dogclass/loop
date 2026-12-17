'use strict';
// 只用本次加密握手中的清单寻址。磁盘缓存也逐个验大小和指纹，全部核对完才碰正在显示的页面。
(() => {
  const shell = globalThis.LoopPhoneShell;
  const { sha256, bytes, broken } = shell;
  const cacheKey = hash => 'ui:' + hash;
  // 网页能列出升级前遗留的文件。App 只需 get / set / delete，另存一份文件索引即可。
  async function trimCache(db, hashes = new Map()) {
    try {
      const index = 'ui-index';
      const keys = db.keys ? [...await db.keys()] : await db.get(index) || [];
      const old = keys.filter(k => typeof k === 'string' && /^ui:[a-f0-9]{64}$/.test(k) && !hashes.has(k.slice(3)));
      await Promise.all(old.map(k => db.delete(k)));
      if (!hashes.size) await db.delete(index);
      else if (!db.keys) await db.set(index, [...hashes.keys()].map(cacheKey));
      return true;
    } catch { return false; } // 无法更新索引时不再写新缓存，本次仍可用已核对的内容。
  }
  async function download(manifest, db, channel) {
    if (!Array.isArray(manifest) || !manifest.length || manifest.length > 128) throw broken();
    const paths = new Set(), hashes = new Map(), data = new Map();
    let total = 0;
    for (const file of manifest) {
      if (!file || typeof file.path !== 'string' || paths.has(file.path) ||
          !/^(?:index\.html|(?:loop\/)?[\w-]+\.(?:js|css|svg))$/.test(file.path) ||
          !/^[a-f0-9]{64}$/.test(file.sha256) || !Number.isSafeInteger(file.size) || file.size < 0 ||
          (total += file.size) > 10 * 1024 * 1024) throw broken();
      paths.add(file.path);
      if (hashes.has(file.sha256) && hashes.get(file.sha256) !== file.size) throw broken();
      hashes.set(file.sha256, file.size);
    }
    if (!paths.has('index.html')) throw broken();
    const cacheable = await trimCache(db, hashes);
    async function verify(hash, content) {
      if (content.byteLength !== hashes.get(hash) || await sha256(content) !== hash) throw broken();
      data.set(hash, content);
    }
    await Promise.all([...hashes.keys()].map(async hash => {
      const key = cacheKey(hash);
      let value;
      try { value = await db.get(key); } catch { return; } // 浏览器禁用缓存时本次仍可取新文件
      if (value == null) return;
      try { await verify(hash, value); }
      catch {
        try { await db.delete(key); } catch { /* 存储不可写 */ }
        throw broken();
      }
    }));
    const missing = [...hashes.keys()].filter(h => !data.has(h));
    if (missing.length) {
      const files = await channel.files(missing);
      if (!Array.isArray(files) || files.length !== missing.length) throw broken();
      for (const f of files) {
        if (!f || data.has(f.sha256) || !hashes.has(f.sha256) || typeof f.data !== 'string') throw broken();
        await verify(f.sha256, bytes(f.data));
      }
      if (cacheable) await Promise.all(missing.map(async h => {
        try { await db.set(cacheKey(h), data.get(h)); } catch { /* 空间不足时下次再取 */ }
      }));
    }
    return new Map(manifest.map(f => [f.path, data.get(f.sha256)]));
  }

  // 先换掉地址，解析 HTML 时浏览器也不会向云端请求电脑上的文件。
  function prepare(files) {
    const made = new Set();
    function address(data, type) {
      const url = URL.createObjectURL(new Blob([data], { type }));
      made.add(url);
      return url;
    }
    function release() {
      for (const src of made) URL.revokeObjectURL(src);
      made.clear();
    }
    try { return { ...parse(files, address), release }; }
    catch (e) { release(); throw e; }
  }
  function parse(files, address) {
    const urls = new Map();
    const mime = { js: 'text/javascript', css: 'text/css', svg: 'image/svg+xml' };
    for (const [path, data] of files) {
      if (path === 'index.html') continue;
      const type = mime[path.split('.').pop()];
      urls.set(path, address(data, type));
    }
    const html = new TextDecoder('utf-8', { fatal: true }).decode(files.get('index.html'));
    const source = html.replace(/<(?:script|link|img)\b[^>]*>/gi, tag => tag.replace(/\b(src|href)="([^"]+)"/g, (_, attr, path) => {
      if (!urls.has(path)) throw broken();
      return attr + '="' + urls.get(path) + '"';
    }));
    const doc = new DOMParser().parseFromString(source, 'text/html');
    const scripts = [];
    for (const s of doc.querySelectorAll('script')) {
      if (s.type === 'application/json') continue;
      if (s.src && ![...urls.values()].includes(s.src)) throw broken();
      // 主题初始化脚本是已校验的 index.html 的一部分。始终使用外部脚本加载，不解释字符串。
      scripts.push(s.src || address(s.textContent, mime.js));
      s.remove();
    }
    if (!doc.documentElement.hasAttribute('data-loop') || !scripts.length) throw broken();
    return { root: document.importNode(doc.documentElement, true), scripts };
  }
  function loadScript(src, signal) {
    return new Promise((resolve, reject) => {
      const script = document.createElement('script');
      // 浏览器遇到语法错误或顶层异常时也可能触发 load，异常会先送到 window。
      const runtimeError = e => {
        if (e.filename === src || document.currentScript === script) finish(broken());
      };
      const abort = () => finish(signal.reason);
      function finish(error) {
        script.onload = script.onerror = null;
        window.removeEventListener?.('error', runtimeError);
        signal?.removeEventListener('abort', abort);
        if (error) reject(error); else resolve();
      }
      script.src = src;
      script.async = false;
      script.onload = () => finish();
      script.onerror = () => finish(broken());
      window.addEventListener?.('error', runtimeError);
      signal?.addEventListener('abort', abort, { once: true });
      try { document.head.append(script); } catch (e) { finish(e); }
    });
  }
  // 壳已在 m.js 闭包中留好原生 fetch。界面以后即使漏接手机入口，也不能把电脑请求发到站点。
  function blockNetwork() {
    function deny() { throw Object.assign(Error('这一步要到电脑上做'), { code: 'pc_only', status: 403 }); }
    window.fetch = async () => deny();
    window.XMLHttpRequest = window.WebSocket = window.EventSource = deny;
    navigator.sendBeacon = () => false;
  }
  // 电脑窗口有几个各自计时的后台读，工作流还会串行再读节点和线路。只在手机窗口合成一批，
  // 只复用本次配对、本次前台期间的只读结果。详情、带参数的查询、用户操作都走原通道。
  function windowRequests(channel, signal) {
    const board = ['/flow/status', '/flow/nodes', '/flow/runs', '/flow/summary'].map(p => '/api/vps' + p);
    const live = new Set(['queued', 'preparing', 'running', 'verifying', 'settling', 'applying']);
    let snapshot, state, revision;
    document.addEventListener('click', e => {
      if (e.target?.closest?.('[data-lp="refresh"], .lp-ph-ref')) channel.invalidate();
    }, { capture: true, signal });
    function readBoard() {
      const at = Date.now(), group = { at, until: at + 15000, values: new Map() };
      for (const url of board) if (channel.can('GET', url)) {
        const value = channel.request(url, { timeout: 15000 }).then(data => {
          if (data.jobs?.some(j => live.has(j.status)) || data.list?.some(r => r.status === 'running')) group.live = true;
          return { json: JSON.stringify(data) };
        }).catch(error => { group.until = at + 3000; return { error }; });
        group.values.set(url, value);
      }
      return group;
    }
    return async (url, options = {}) => {
      if (revision !== channel.revision) { revision = channel.revision; snapshot = state = null; }
      if (document.hidden || !channel.can('GET', url) || Object.keys(options).some(k => k !== 'timeout'))
        return channel.request(url, options);
      // phone-local 的本机连接状态是固定值，真正掉线、重连、切后台、写入和电脑推送都会使它失效。
      if (url === '/api/state') {
        if (state) return JSON.parse(state);
        const stamp = revision;
        const data = await channel.request(url, options);
        if (stamp === channel.revision && data.control === 'local' && data.edition === 'loop' && data.tunnel?.ready)
          state = JSON.stringify(data);
        return data;
      }
      if (url === '/api/vps/flow/code/sessions' && snapshot && document.documentElement.dataset.app === 'code') {
        // 列表和工作流是独立的计时器。列表照常实时读，把下一批后台读对齐到它的 15 秒节奏。
        // 刚取过的不用再读，给下次列表留 1 秒余量。出错后的 3 秒重试仍按原时间走。
        const list = channel.request(url, options), at = Date.now();
        if (at - snapshot.at >= 3000) snapshot = readBoard();
        if (snapshot.until > snapshot.at + 3000) snapshot.until = at + 16000;
        return list;
      }
      if (!board.includes(url)) return channel.request(url, options);
      // 数据可能是在 Code 页取的。复用时按此刻的可见页判断，回到工作流就恢复在跑时的刷新频率。
      const now = Date.now();
      if (!snapshot || now < snapshot.at || now >= snapshot.until ||
          snapshot.live && document.documentElement.dataset.app !== 'code' && now - snapshot.at >= 3000) snapshot = readBoard();
      const result = await snapshot.values.get(url);
      if (result.error) throw result.error;
      return JSON.parse(result.json); // 窗口会就地补字段，不能改到下一次读的底稿
    };
  }

  async function mount(files, channel, signal) {
    signal?.throwIfAborted();
    const { root, scripts, release } = prepare(files);
    const old = document.documentElement;
    let ready;
    const gate = new Promise(resolve => { ready = resolve; });
    const request = windowRequests(channel, signal);
    const phone = {
      can: channel.can,
      request: async (...args) => { await gate; return request(...args); },
      fetch: async (...args) => { await gate; return channel.fetch(...args); },
    };
    Object.assign(phone, shell.media(phone.fetch));
    window.LoopPhone = Object.freeze(phone);
    root.dataset.phone = '1';
    old.replaceWith(root);
    signal?.addEventListener('abort', release, { once: true });
    try {
      blockNetwork();
      for (const src of scripts) {
        signal?.throwIfAborted();
        await loadScript(src, signal);
        URL.revokeObjectURL(src);
      }
      signal?.throwIfAborted();
    } catch (e) {
      channel.stop(e);
      release();
      // 某个脚本可能已注册计时器。保持已关闭的手机入口，以免迟到的调用走到当前站点。
      if (!signal?.aborted) root.replaceWith(old);
      throw e;
    } finally { ready(); }
  }
  Object.assign(shell, { download, prepare, mount, clearCache: db => trimCache(db) });
})();
