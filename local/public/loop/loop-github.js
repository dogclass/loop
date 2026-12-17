'use strict';
// 回环「连接 GitHub」弹窗（docs/acceptance/loop-github-connect.md）：设备码 → 选仓库 → 选父文件夹 → 克隆进度 → 完成后打开这个项目。
// 数据都走本机 /api/github：令牌只在本机服务里，这里只拿到用户名、头像和进度。Flow 项目菜单、Code 文件夹菜单都调 lpGithub.connect()。
(() => {
  const icon = '<svg class="lp-gh-ic" aria-hidden="true" viewBox="0 0 16 16"><path fill="currentColor" stroke="none" d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8"/></svg>';
  const G = { st: null, repos: null, reposErr: '', loading: false, q: '', pick: '', parent: '', busy: false, err: '', timer: 0, seq: 0, open: false, opts: {}, resolve: null, promise: null };
  const call = (body) => api('/api/github', body ? { method: 'POST', body } : {});
  const errText = (e) => (typeof friendlyErr === 'function' ? friendlyErr(e) : String(e?.message || e));
  const sep = () => (/\\/.test(G.st?.defaultParent || '') ? '\\' : '/');
  const parentDir = () => G.parent || G.st?.defaultParent || '';
  const targetOf = (repo) => parentDir().replace(/[\\/]+$/, '') + sep() + repo.split('/')[1];
  function available() {
    if (typeof S !== 'object' || !S.features || S.features.githubConnect !== true) return false;
    if (window.lpPhone) return Boolean(lpPhone.can('POST', '/api/github'));
    return !window.LoopPhone || typeof window.LoopPhone.can !== 'function' || Boolean(window.LoopPhone.can('POST', '/api/github'));
  }
  // 菜单里那一行：Flow 项目菜单、Code 文件夹菜单共用（attr 是各自的 data 属性，如 data-lpt="ghconnect"）
  function menuItem(attr) {
    return available() ? `<button type="button" class="lp-mi lp-gh-mi" role="menuitem" ${attr}>${icon}<span class="lp-mi-t">连接 GitHub<small>从你授权的仓库里克隆一个</small></span></button>` : '';
  }

  function dlg() {
    let d = document.getElementById('lp-gh');
    if (d) return d;
    d = document.createElement('dialog'); d.id = 'lp-gh'; d.className = 'lp-bug lp-gh';
    d.setAttribute('aria-labelledby', 'lp-gh-h');
    d.addEventListener('close', () => finish(null));
    d.addEventListener('click', (e) => { const b = e.target.closest?.('[data-gh]'); if (b && !b.disabled) act(b.dataset.gh, b).catch((x) => { G.err = errText(x); G.busy = false; paint(); }); });
    d.addEventListener('input', (e) => { if (e.target.id === 'lp-gh-q') { G.q = e.target.value; paintList(); } });
    document.body.append(d);
    return d;
  }
  const setHtml = (el, html) => { if (el && el.lpH !== html) { el.lpH = html; el.innerHTML = html; } }; // guard:ok 内容没变不写，搜索框不会被换掉

  // ---- 各步的画面
  function who(u) {
    const face = u.avatar ? `<img class="lp-gh-av" src="${esc(u.avatar)}" alt="" referrerpolicy="no-referrer">` : `<span class="lp-gh-av">${esc(u.login.slice(0, 1).toUpperCase())}</span>`;
    return `<div class="lp-gh-who">${face}<span>已连接：<b>${esc(u.login)}</b></span><span class="lp-grow"></span><button type="button" class="btn sm ghost" data-gh="logout">断开连接</button></div>`;
  }
  function introView(st) {
    const lg = st.login;
    return `<p class="lp-bug-p">用你自己的 GitHub 账号授权回环读写你选给它的仓库，然后把仓库克隆到这台电脑，Code 和 Flow 都能直接用。令牌只存在这台电脑上，不会发给任何 AI 或网页。</p>
      <p class="lp-bug-p">未开节点隔离时，派出的 AI 和你本人权限相同，也能读到这份授权；建议安装 App 时只勾选需要的仓库。</p>
      ${lg?.error ? `<p class="lp-bug-p bad" role="alert">${esc(lg.error)}</p>` : ''}${st.note ? `<p class="lp-bug-p" role="status">${esc(st.note)}</p>` : ''}
      <div class="lp-bug-a"><button type="button" class="btn primary sm" data-gh="start"${G.busy ? ' disabled' : ''}>${lg?.error ? '重新获取' : '开始连接'}</button><span class="lp-grow"></span><button type="button" class="btn sm ghost" data-gh="close">关闭</button></div>`;
  }
  function codeView(lg) {
    return `<p class="lp-bug-p">在打开的 GitHub 网页里粘贴下面这串码，点「Authorize」。授权好了这里会自动接上：</p>
      <p class="lps-ucode mono" aria-label="GitHub 验证码">${esc(lg.userCode)}</p>
      <p class="lp-bug-p" role="status">等你在 GitHub 上确认…（没自动打开就手动访问 <a href="${esc(lg.verifyUrl)}" target="_blank" rel="noopener">${esc(lg.verifyUrl)}</a>）</p>
      <div class="lp-bug-a"><button type="button" class="btn primary sm" data-gh="copy-open">复制并打开 GitHub</button><span class="lp-grow"></span><button type="button" class="btn sm ghost" data-gh="cancel-login">取消</button></div>`;
  }
  function listHtml() {
    const r = G.repos;
    if (G.reposErr) return `<p class="lp-bug-p bad" role="alert">${esc(G.reposErr)}</p>`;
    if (!r) return '<p class="lp-bug-p" role="status">正在读取你授权过的仓库…</p>';
    if (!r.installations.length) return `<p class="lp-bug-p">GitHub App 还没装到你的账号，或者还没选仓库：<a href="${esc(r.installUrl)}" target="_blank" rel="noopener">去安装 / 选仓库</a>，装好回来点「刷新」。</p>`;
    if (!r.repos.length) return `<p class="lp-bug-p">已安装，但没给回环任何仓库：<a href="${esc(r.installUrl)}" target="_blank" rel="noopener">到 GitHub 上选仓库</a>，回来点「刷新」。</p>`;
    const q = G.q.trim().toLowerCase();
    const list = r.repos.filter((x) => !q || x.fullName.toLowerCase().includes(q) || x.description.toLowerCase().includes(q));
    return `<div class="lp-gh-list" role="radiogroup" aria-label="选一个仓库">${list.length ? list.slice(0, 300).map((x) => `<button type="button" class="lp-gh-row" role="radio" data-gh="pick" data-v="${esc(x.fullName)}" aria-checked="${x.fullName === G.pick}">
        <span class="lp-gh-n mono">${esc(x.fullName)}</span>${x.private ? '<span class="lp-gh-tag">私有</span>' : ''}<small class="muted">${esc(x.description)}</small></button>`).join('')
      : '<p class="lp-bug-p">没有名字里带这几个字的仓库。</p>'}</div>
      ${r.truncated ? '<p class="lp-bug-p">仓库太多，只列出了前 2000 个；用搜索找不到的，可以到 GitHub 上少选几个给回环。</p>' : ''}`;
  }
  function paintList() { setHtml(document.getElementById('lp-gh-list'), listHtml()); syncClone(); }
  function syncClone() {
    const b = document.querySelector('#lp-gh [data-gh="clone"]');
    if (b) window.LPUX.whyOff(b, G.busy ? '正在处理，稍等' : !G.pick ? '先在上面选一个仓库' : '');
    const t = document.getElementById('lp-gh-target');
    if (t) t.textContent = G.pick ? targetOf(G.pick) : '先在上面选一个仓库';
  }
  function reposView(st) {
    return `${who(st.user)}${st.note && !/^已连接/.test(st.note) ? `<p class="lp-bug-p" role="status">${esc(st.note)}</p>` : ''}
      <div class="lp-bug-f"><input id="lp-gh-q" class="lps-in" placeholder="搜仓库名" aria-label="搜仓库名" value="${esc(G.q)}"><button type="button" class="btn sm ghost" data-gh="refresh">刷新</button></div>
      <div id="lp-gh-list"></div>
      <p class="lp-bug-p">克隆到：<span class="mono" id="lp-gh-target"></span> <button type="button" class="btn sm ghost" data-gh="parent">换一个文件夹…</button></p>
      ${G.err ? `<p class="lp-bug-p bad" role="alert">${esc(G.err)}</p>` : ''}
      <div class="lp-bug-a"><button type="button" class="btn primary sm" data-gh="clone" disabled>克隆并加成项目</button><span class="lp-grow"></span><button type="button" class="btn sm ghost" data-gh="close">关闭</button></div>`;
  }
  function cloneView(c) {
    if (c.state === 'running') {
      return `<p class="lp-bug-p">正在把 <b class="mono">${esc(c.repo)}</b> 克隆到 <span class="mono">${esc(c.target)}</span></p>
        <p class="lp-bug-p" role="status">${esc(c.stage)}${Number.isFinite(c.percent) ? ' ' + c.percent + '%' : '…'}</p>
        ${Number.isFinite(c.percent) ? `<progress class="lp-gh-bar" max="100" value="${c.percent}"></progress>` : ''}
        <div class="lp-bug-a"><button type="button" class="btn sm ghost" data-gh="clone-cancel">取消克隆</button><span class="lp-grow"></span><button type="button" class="btn sm ghost" data-gh="close">放到后台</button></div>`;
    }
    if (c.state === 'done') {
      const off = c.enabled === false ? '<p class="lp-bug-p">这台电脑还没启用：到「设置 → 这台电脑」打开「让这台电脑干活」后就能在 Flow 里派单。</p>' : '';
      return `<p class="lp-bug-p" role="status">已克隆到 <span class="mono">${esc(c.target)}</span>${c.project ? `，并加成了项目 <b class="mono">${esc(c.project)}</b>` : ''}。</p>
        ${c.warning ? `<p class="lp-bug-p bad" role="alert">${esc(c.warning)}</p>` : ''}${off}
        <div class="lp-bug-a"><button type="button" class="btn primary sm" data-gh="open">打开这个项目</button><span class="lp-grow"></span><button type="button" class="btn sm ghost" data-gh="ack">再克隆一个</button></div>`;
    }
    return `<p class="lp-bug-p bad" role="alert">${esc(c.error || (c.state === 'cancelled' ? '已取消，半截的文件已清理。' : '克隆没成功。'))}</p>
      <div class="lp-bug-a"><button type="button" class="btn sm" data-gh="ack">回到仓库列表</button><span class="lp-grow"></span><button type="button" class="btn sm ghost" data-gh="close">关闭</button></div>`;
  }
  function paint() {
    const d = document.getElementById('lp-gh');
    if (!d || !G.open) return;
    const st = G.st;
    let body;
    if (!st) body = G.err ? `<p class="lp-bug-p bad" role="alert">${esc(G.err)}</p><div class="lp-bug-a"><button type="button" class="btn sm" data-gh="reload">重试</button><span class="lp-grow"></span><button type="button" class="btn sm ghost" data-gh="close">关闭</button></div>`
      : '<p class="lp-bug-p" role="status">正在读取…</p>';
    else if (st.clone) body = cloneView(st.clone);
    else if (st.connected) body = reposView(st);
    else if (st.login && !st.login.error) body = codeView(st.login);
    else body = introView(st);
    setHtml(d, `<h2 id="lp-gh-h">${icon}连接 GitHub</h2>${body}`);
    if (document.getElementById('lp-gh-list')) paintList();
  }

  // ---- 读状态、轮询（等授权 2 秒一次，克隆中 1 秒一次）
  async function load() {
    const seq = ++G.seq;
    try { const st = await call(); if (seq !== G.seq || !G.open) return; G.st = st; G.err = ''; }
    catch (e) { if (seq !== G.seq || !G.open) return; G.err = errText(e); }
    if (G.st?.connected && !G.st.clone && !G.repos && !G.loading) loadRepos();
    paint(); schedule();
  }
  async function loadRepos() {
    G.loading = true; G.reposErr = '';
    try { G.repos = await api('/api/github?repos=1'); }
    catch (e) {
      G.reposErr = errText(e);
      if (e.status === 401) { G.repos = null; G.loading = false; return load(); } // 授权失效：后端已断开，回到开始连接
    }
    finally { G.loading = false; }
    if (G.open) paint();
  }
  function schedule() {
    clearTimeout(G.timer);
    if (!G.open || !G.st) return;
    const st = G.st;
    if (st.clone?.state === 'running') G.timer = setTimeout(load, 1000);
    else if (st.login && !st.login.error && !st.connected) G.timer = setTimeout(load, 2000);
  }
  async function post(body) {
    G.busy = true; G.err = ''; paint();
    try { G.st = await call(body); return G.st; }
    finally { G.busy = false; }
  }

  async function act(k, b) {
    if (k === 'close') return document.getElementById('lp-gh')?.close();
    if (k === 'reload') { G.err = ''; paint(); return load(); }
    if (k === 'start') { await post({ action: 'login' }); paint(); return schedule(); }
    if (k === 'copy-open') {
      const lg = G.st?.login; if (!lg) return;
      try { await navigator.clipboard.writeText(lg.userCode); toast('验证码已复制', 'ok'); } catch { toast('复制不了：请手动抄下验证码', 'warn'); }
      try { window.open(lg.verifyUrl, '_blank', 'noopener'); } catch { /* 打不开就点页面上的链接 */ }
      return;
    }
    if (k === 'cancel-login') { await post({ action: 'login-cancel' }); return paint(); }
    if (k === 'refresh') { G.repos = null; paint(); return loadRepos(); }
    if (k === 'pick') { G.pick = b.dataset.v; return paintList(); }
    if (k === 'parent') {
      const r = await call({ action: 'pick-parent' }).catch((e) => { G.err = errText(e) + '（可以先用默认的文件夹）'; return null; });
      if (r?.path) G.parent = r.path;
      return paint();
    }
    if (k === 'clone') {
      if (!G.pick) return;
      try { await post({ action: 'clone', repo: G.pick, ...(G.parent && { parent: G.parent }) }); }
      catch (e) { G.err = errText(e); }
      paint(); return schedule();
    }
    if (k === 'clone-cancel') { await post({ action: 'clone-cancel' }); paint(); return schedule(); }
    if (k === 'ack') { await post({ action: 'clone-ack' }); G.repos = null; paint(); return loadRepos(); }
    if (k === 'logout') {
      if (!await ask('断开 GitHub？', { text: '这台电脑上存的 GitHub 授权会删掉，已经克隆的项目不受影响。要彻底收回授权，还要到 GitHub 的 Settings → Applications 里撤销。', ok: '断开' })) return;
      const st = await post({ action: 'logout' });
      G.repos = null; G.pick = '';
      toast(st.note || '已断开 GitHub', 'ok');
      return paint();
    }
    if (k === 'open') {
      const c = G.st?.clone;
      if (!c || c.state !== 'done') return;
      const result = { path: c.target, project: c.project || '', repo: c.repo, label: c.label || c.repo };
      await call({ action: 'clone-ack' }).catch(() => null);
      G.st = { ...G.st, clone: null };
      finish(result);
      document.getElementById('lp-gh')?.close();
      if (typeof G.opts.onDone === 'function') return G.opts.onDone(result);
      if (typeof window.lpAddProject === 'function') return window.lpAddProject(result.path); // Flow：已登记的会直接认出来并选中
    }
  }
  function finish(result) {
    if (!G.open) return;
    G.open = false; clearTimeout(G.timer); G.seq++;
    const done = G.resolve; G.resolve = null; G.promise = null;
    if (done) done(result);
  }

  // 打开弹窗；返回 Promise：克隆完点「打开这个项目」得到 { path, project, repo, label }，关掉得到 null。
  // opts.onDone(result)：调用方自己打开（Code 设成当前文件夹）；不给就交给 lpAddProject（Flow 新任务里选中）。
  function connect(opts = {}) {
    if (!available()) { toast('连接 GitHub 要在电脑上的回环窗口里做', 'warn'); return Promise.resolve(null); }
    const d = dlg();
    G.opts = opts || {};
    if (G.open && G.promise) { if (!d.open) d.showModal(); return G.promise; }
    Object.assign(G, { open: true, st: null, repos: null, reposErr: '', q: '', pick: '', err: '', busy: false });
    G.promise = new Promise((r) => { G.resolve = r; });
    paint();
    if (!d.open) d.showModal();
    load();
    return G.promise;
  }
  // 只读状态（设置页、活动面板显示「已连接：用户名」用）
  const status = () => api('/api/github');

  window.lpGithub = { connect, status, available, menuItem, icon };
})();
