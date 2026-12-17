// ============================================================================
// 工作台增强（agent 的前置代理把它插进 CloudCLI 页面；CloudCLI 本身一个字节不改）
//
//   - 左侧栏底部：当前账号卡片（5 小时 / 本周额度小条），点开列出所有账号的额度，可切换
//   - 输入框下方一行：上下文剩余（当前会话）、当前模型（点一下打开 CloudCLI 自带的模型选择）
//   - 账号卡片上方「反重力」：右侧抽屉里开当前项目的 Antigravity CLI 终端（Alt+G）
//
// 数据：账号 / 额度 / 切换走 /vpsc/api（agent），上下文和模型走 CloudCLI 自己的接口，
// 都带 CloudCLI 的登录 token。找不到挂载点（CloudCLI 改版）时退回成右下角的小浮标，不影响原界面。
// ============================================================================
(() => {
  'use strict';
  if (window.__vpscBar) return;
  window.__vpscBar = true;

  const $ = (s, el = document) => el.querySelector(s);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const store = {
    get(k, d) { try { const v = localStorage.getItem('vpsc-' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem('vpsc-' + k, JSON.stringify(v)); } catch { /* 无痕模式 */ } },
  };
  function token() { try { return localStorage.getItem('auth-token') || ''; } catch { return ''; } }
  async function call(url, opts = {}) {
    const r = await fetch(url, {
      method: opts.method || 'GET',
      headers: { authorization: 'Bearer ' + token(), ...(opts.body ? { 'content-type': 'application/json' } : {}) },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || j.message || 'HTTP ' + r.status);
    return j && j.success === true && 'data' in j ? j.data : j;
  }

  // ---------------------------------------------------------------- 样式（跟随 CloudCLI 的主题变量，深浅色自动）
  const css = `
  .vpsc-agy-btn{margin:6px 8px 0;padding:7px 10px;border:1px solid hsl(var(--border));border-radius:10px;background:hsl(var(--card));
    cursor:pointer;font-size:12px;color:hsl(var(--foreground));display:flex;align-items:center;gap:6px;user-select:none;transition:border-color .15s}
  .vpsc-agy-btn:hover{border-color:#8957e5aa}
  .vpsc-agy-btn .ic{color:#a371f7}
  .vpsc-agy-btn .sub{color:hsl(var(--muted-foreground));font-size:11px;margin-left:auto}
  .vpsc-drawer{position:fixed;top:0;right:0;bottom:0;width:min(46vw,760px);z-index:2147483000;display:flex;flex-direction:column;
    background:#1e1e1e;border-left:1px solid hsl(var(--border));box-shadow:-8px 0 24px rgba(0,0,0,.25)}
  .vpsc-drawer.wide{width:min(80vw,1400px)}
  .vpsc-drawer .hd{display:flex;align-items:center;gap:8px;padding:6px 10px;background:hsl(var(--card));color:hsl(var(--foreground));font-size:13px;border-bottom:1px solid hsl(var(--border))}
  .vpsc-drawer .hd b{color:#a371f7}
  .vpsc-drawer .hd select{max-width:260px;font-size:12px;background:hsl(var(--background));color:hsl(var(--foreground));border:1px solid hsl(var(--border));border-radius:6px;padding:2px 6px}
  .vpsc-drawer .hd .grow{flex:1}
  .vpsc-drawer .hd button{background:none;border:1px solid transparent;color:hsl(var(--muted-foreground));border-radius:6px;padding:2px 8px;cursor:pointer;font-size:13px}
  .vpsc-drawer .hd button:hover{border-color:hsl(var(--border));color:hsl(var(--foreground))}
  .vpsc-drawer .body{flex:1;min-height:0;display:flex}
  .vpsc-drawer iframe{flex:1;border:0;width:100%;height:100%;background:#1e1e1e}
  .vpsc-drawer .msg{margin:auto;padding:24px;color:#bbb;font-size:13px;max-width:420px;line-height:1.6}
  .vpsc-card{margin:6px 8px 8px;padding:8px 10px;border:1px solid hsl(var(--border));border-radius:10px;background:hsl(var(--card));
    cursor:pointer;font-size:12px;color:hsl(var(--foreground));user-select:none;transition:border-color .15s}
  .vpsc-card:hover{border-color:hsl(var(--primary)/.45)}
  .vpsc-card .hd{display:flex;align-items:center;gap:6px;min-width:0}
  .vpsc-card .nm{font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .vpsc-card .sub{color:hsl(var(--muted-foreground));font-size:11px}
  .vpsc-card .sw{margin-left:auto;color:hsl(var(--muted-foreground));font-size:11px;white-space:nowrap}
  .vpsc-dot{width:7px;height:7px;border-radius:50%;background:#22c55e;flex:none}
  .vpsc-dot.off{background:hsl(var(--muted-foreground)/.5)}
  .vpsc-dot.warn{background:#f59e0b}.vpsc-dot.bad{background:#ef4444}
  .vpsc-mini{display:grid;grid-template-columns:auto 1fr auto;gap:3px 6px;align-items:center;margin-top:6px;color:hsl(var(--muted-foreground));font-size:11px}
  .vpsc-bar{height:4px;border-radius:2px;background:hsl(var(--muted));overflow:hidden}
  .vpsc-bar>i{display:block;height:100%;border-radius:2px;background:hsl(var(--primary))}
  .vpsc-bar>i.warn{background:#f59e0b}.vpsc-bar>i.bad{background:#ef4444}
  .vpsc-pop{position:fixed;z-index:2147483000;width:340px;max-width:calc(100vw - 16px);max-height:calc(100vh - 24px);overflow:auto;
    background:hsl(var(--popover, var(--card)));color:hsl(var(--popover-foreground, var(--foreground)));border:1px solid hsl(var(--border));
    border-radius:12px;box-shadow:0 12px 40px rgb(0 0 0/.22);font-size:12.5px;padding:10px}
  .vpsc-pop h4{margin:2px 4px 8px;font-size:13px;font-weight:600;display:flex;align-items:center;gap:8px}
  .vpsc-pop h4 .sp{flex:1}
  .vpsc-acc{border:1px solid hsl(var(--border));border-radius:10px;padding:9px 10px;margin-bottom:8px}
  .vpsc-acc.cur{border-color:hsl(var(--primary)/.6);background:hsl(var(--primary)/.05)}
  .vpsc-acc .top{display:flex;align-items:center;gap:6px;margin-bottom:4px}
  .vpsc-acc .top b{font-weight:600}
  .vpsc-acc .em{color:hsl(var(--muted-foreground));font-size:11.5px;margin-bottom:6px;word-break:break-all}
  .vpsc-row{display:grid;grid-template-columns:72px 1fr 38px;gap:8px;align-items:center;margin:5px 0}
  .vpsc-row .lb{color:hsl(var(--muted-foreground))}
  .vpsc-row .pc{text-align:right;font-variant-numeric:tabular-nums}
  .vpsc-rs{grid-column:2/4;color:hsl(var(--muted-foreground));font-size:11px;margin-top:-3px}
  .vpsc-btn{border:1px solid hsl(var(--border));background:hsl(var(--background));color:inherit;border-radius:7px;padding:3px 9px;font-size:12px;cursor:pointer}
  .vpsc-btn:hover{border-color:hsl(var(--primary)/.5)}
  .vpsc-btn.pri{background:hsl(var(--primary));color:hsl(var(--primary-foreground));border-color:transparent}
  .vpsc-btn[disabled]{opacity:.5;cursor:default}
  .vpsc-tag{font-size:10.5px;padding:1px 6px;border-radius:999px;background:hsl(var(--muted));color:hsl(var(--muted-foreground))}
  .vpsc-tag.cur{background:hsl(var(--primary)/.12);color:hsl(var(--primary))}
  .vpsc-note{color:hsl(var(--muted-foreground));font-size:11px;line-height:1.5;margin:4px 4px 2px}
  .vpsc-err{color:#ef4444;font-size:11.5px}
  .vpsc-ctx{display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin:4px auto 0;padding:0 6px;font-size:11.5px;
    color:hsl(var(--muted-foreground));min-height:18px}
  .vpsc-ctx.in{margin:0;padding:2px 14px 0;justify-content:center}
  .vpsc-ctx.out{margin:0 auto 4px;justify-content:flex-end}
  .vpsc-ctx .it{display:inline-flex;align-items:center;gap:5px;white-space:nowrap}
  .vpsc-ctx .it.click{cursor:pointer;border-radius:6px;padding:1px 4px;margin:-1px -4px}
  .vpsc-ctx .it.click:hover{background:hsl(var(--muted));color:hsl(var(--foreground))}
  .vpsc-ctx .bar{width:64px}
  .vpsc-ctx b{font-weight:600;color:hsl(var(--foreground))}
  .vpsc-ctx b.warn{color:#d97706}.vpsc-ctx b.bad{color:#ef4444}
  .vpsc-float{position:fixed;right:10px;bottom:10px;z-index:2147482000;width:230px;margin:0;box-shadow:0 4px 18px rgb(0 0 0/.15)}
  .vpsc-toast{position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:2147483600;background:hsl(var(--foreground));
    color:hsl(var(--background));padding:8px 14px;border-radius:8px;font-size:12.5px;box-shadow:0 6px 24px rgb(0 0 0/.25)}
  `;
  const st = document.createElement('style'); st.textContent = css; document.head.append(st);

  function toast(msg) {
    const t = document.createElement('div'); t.className = 'vpsc-toast'; t.textContent = msg;
    document.body.append(t); setTimeout(() => t.remove(), 3200);
  }

  // ---------------------------------------------------------------- 格式化
  const sev = (p) => (p >= 90 ? 'bad' : p >= 75 ? 'warn' : '');
  const bar = (p) => `<span class="vpsc-bar"><i class="${sev(p)}" style="width:${Math.max(0, Math.min(100, p))}%"></i></span>`;
  function untilText(iso) {
    const ms = new Date(iso) - Date.now();
    if (!(ms > 0)) return '即将重置';
    const h = Math.floor(ms / 3.6e6), m = Math.round((ms % 3.6e6) / 6e4);
    if (h >= 24) {
      const d = new Date(iso);
      return `周${'日一二三四五六'[d.getDay()]} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')} 重置`;
    }
    return h ? `${h} 小时 ${m} 分后重置` : `${m} 分钟后重置`;
  }
  const maskEmail = (e) => {
    if (!e) return '';
    if (store.get('showEmail', false)) return e;
    const [u, d] = e.split('@'); return (u.length <= 2 ? u[0] + '*' : u.slice(0, 2) + '***') + (d ? '@' + d : '');
  };
  const SUB = { pro: 'Pro', max: 'Max', team: 'Team', enterprise: 'Enterprise', free: 'Free' };
  const subName = (a) => (a.subscription ? SUB[a.subscription] || a.subscription : '');
  const slotName = (s) => (s === 'default' ? '默认账号' : s);

  // 额度：优先新格式 limits[]，没有就用 five_hour / seven_day
  function limitsOf(u) {
    const d = u && u.data; if (!d) return [];
    const out = [];
    if (Array.isArray(d.limits) && d.limits.length) {
      const LB = { session: '5 小时', weekly_all: '本周', weekly_opus: '本周 Opus', weekly_sonnet: '本周 Sonnet' };
      for (const l of d.limits) out.push({ key: l.kind, label: LB[l.kind] || l.kind, pct: Number(l.percent) || 0, resets: l.resets_at, idle: l.is_active === false && !(l.percent > 0) });
    } else {
      for (const [k, lb, key] of [['five_hour', '5 小时', 'session'], ['seven_day', '本周', 'weekly_all'], ['seven_day_opus', '本周 Opus', 'weekly_opus'], ['seven_day_sonnet', '本周 Sonnet', 'weekly_sonnet']]) {
        if (d[k]) out.push({ key, label: lb, pct: Number(d[k].utilization) || 0, resets: d[k].resets_at });
      }
    }
    return out;
  }
  const ERR = { not_logged_in: '未登录', token_expired: '登录已过期（这个账号在终端里用一次 claude 就会自动续上）', token_invalid: '登录失效，需要重新 /login', network: '查询失败（网络）' };
  const errText = (u) => (u && u.error ? ERR[u.error] || u.error : '');

  // ---------------------------------------------------------------- 账号数据
  const S = { accounts: [], current: 'default', usage: {}, loaded: false, err: '' };
  async function loadAccounts() {
    try {
      const r = await call('/vpsc/api/accounts');
      S.accounts = r.accounts || []; S.current = r.current || 'default'; S.loaded = true; S.err = '';
    } catch (e) { S.err = e.message; }
  }
  async function loadUsage(slot, force) {
    try { S.usage[slot] = await call(`/vpsc/api/usage?slot=${encodeURIComponent(slot)}${force ? '&force=1' : ''}`); } catch (e) { S.usage[slot] = { error: e.message }; }
  }
  async function refreshAll(force) {
    await loadAccounts();
    await Promise.all(S.accounts.filter((a) => a.loggedIn).map((a) => loadUsage(a.slot, force)));
    renderCard(); if (pop) renderPop();
  }

  // ---------------------------------------------------------------- 左下角账号卡片
  const card = document.createElement('div');
  card.className = 'vpsc-card';
  card.title = '点开查看各账号额度、切换工作台用的账号';
  card.addEventListener('click', (e) => { e.stopPropagation(); pop ? closePop() : openPop(); });

  function renderCard() {
    const a = S.accounts.find((x) => x.slot === S.current) || { slot: S.current };
    const u = S.usage[S.current];
    const ls = limitsOf(u).filter((l) => l.key === 'session' || l.key === 'weekly_all');
    const worst = Math.max(0, ...ls.map((l) => l.pct));
    const dot = !a.loggedIn ? 'off' : sev(worst);
    let rows = '';
    if (S.err) rows = `<div class="vpsc-err" style="margin-top:4px">${esc(S.err)}</div>`;
    else if (!a.loggedIn && S.loaded) rows = `<div class="sub" style="margin-top:4px">这个账号未登录</div>`;
    else if (u && u.error) rows = `<div class="sub" style="margin-top:4px">${esc(errText(u))}</div>`;
    else if (ls.length) rows = `<div class="vpsc-mini">${ls.map((l) => `<span>${l.label}</span>${bar(l.pct)}<span>${Math.round(l.pct)}%</span>`).join('')}</div>`;
    card.innerHTML = `<div class="hd"><span class="vpsc-dot ${dot}"></span><span class="nm">${esc(slotName(a.slot))}</span>`
      + `<span class="sub">${esc(subName(a))}</span><span class="sw">${S.accounts.length > 1 ? '切换 ▴' : '额度 ▴'}</span></div>${rows}`;
  }

  // 挂到左侧栏底部（「设置」那一组上面）；没找到就做成右下角浮标
  function findSidebarFooter() {
    const cands = [...document.querySelectorAll('button, a')].filter((b) => /^(设置|Settings)$/.test((b.textContent || '').trim()));
    for (const b of cands) {
      const r = b.getBoundingClientRect();
      if (!r.width || r.left > 420 || r.top < window.innerHeight / 2) continue;
      let el = b.parentElement;
      for (let i = 0; i < 4 && el; i++, el = el.parentElement) {
        if (el.querySelectorAll('button, a').length >= 2) return el;
      }
      return b.parentElement;
    }
    return null;
  }
  function mountCard() {
    const footer = findSidebarFooter();
    if (footer) {
      if (card.parentElement !== footer) { card.classList.remove('vpsc-float'); footer.insertBefore(card, footer.firstChild); }
    } else if (!document.body.contains(card) || !card.classList.contains('vpsc-float')) {
      card.classList.add('vpsc-float'); document.body.append(card);
    }
    // 「反重力」按钮跟在账号卡片上面；浮标模式下不放（避免挡住界面），用快捷入口 Alt+G
    if (footer && agyBtn.nextElementSibling !== card) card.before(agyBtn);
    else if (!footer && agyBtn.parentElement) agyBtn.remove();
  }

  // ---------------------------------------------------------------- 反重力（Antigravity CLI）面板
  // CloudCLI 没有 agy 的聊天接口（个人 Google 账号下也不允许把 agy 包进别的应用），
  // 这里是在当前项目目录开一个真终端跑 agy：走控制台的 ttyd 隧道，每个项目固定一个 tmux 会话，关了面板也不断。
  const agyBtn = document.createElement('div');
  agyBtn.className = 'vpsc-agy-btn';
  agyBtn.innerHTML = '<span class="ic">✦</span><span>反重力</span><span class="sub">Antigravity · 终端</span>';
  agyBtn.title = '在右侧打开 Antigravity CLI（当前项目目录）；快捷键 Alt+G';
  agyBtn.addEventListener('click', (e) => { e.stopPropagation(); drawer ? closeAgy() : openAgy(); });
  document.addEventListener('keydown', (e) => { if (e.altKey && !e.ctrlKey && !e.shiftKey && (e.key === 'g' || e.key === 'G')) { e.preventDefault(); drawer ? closeAgy() : openAgy(); } });
  let drawer = null, projects = [];
  const ttydPort = () => { const v = (() => { try { return localStorage.getItem('vpsc-ttyd'); } catch { return null; } })(); return /^\d{2,5}$/.test(v || '') ? v : null; };
  // 同一个项目永远是同一个会话名：重开面板接回原来那个 agy
  function agySession(p) { let h = 5381; for (const c of p) h = ((h * 33) ^ c.charCodeAt(0)) >>> 0; return 'wbag-' + h.toString(36); }
  function agyUrl(p) {
    const q = new URLSearchParams();
    ['agy', agySession(p), p].forEach((a) => q.append('arg', a));
    return `http://${location.hostname}:${ttydPort()}/_vpsc/open/?${q}`;
  }
  async function loadProjects() {
    const r = await call('/api/projects');
    projects = (Array.isArray(r) ? r : r.projects || []).filter((p) => p && p.fullPath);
    const sid = sessionId();
    const cur = sid && projects.find((p) => (p.sessions || []).some((s) => s.id === sid));
    return (cur && cur.fullPath) || store.get('agy-proj', '') || (projects[0] && projects[0].fullPath) || '';
  }
  async function openAgy() {
    drawer = document.createElement('div');
    drawer.className = 'vpsc-drawer';
    drawer.innerHTML = '<div class="hd"><b>✦ 反重力</b><select title="项目目录"></select>'
      + '<span class="grow"></span><button data-a="link" title="复制终端里最新的链接（登录链接被拆成几行、拖不全时用）">复制链接</button>'
      + '<button data-a="max" title="加宽 / 还原">⇔</button><button data-a="close" title="收起（会话在后台继续跑）">✕</button></div>'
      + '<div class="body"><div class="msg">读取项目…</div></div>';
    document.body.append(drawer);
    drawer.addEventListener('click', (e) => {
      const a = e.target.closest('[data-a]'); if (!a) return;
      if (a.dataset.a === 'close') closeAgy();
      else if (a.dataset.a === 'max') drawer.classList.toggle('wide');
      else if (a.dataset.a === 'link') copyAgyLink();
    });
    const sel = $('select', drawer);
    sel.addEventListener('change', () => { store.set('agy-proj', sel.value); showAgy(sel.value); });
    if (!ttydPort()) { $('.body', drawer).innerHTML = '<div class="msg">要从 VPS 控制台的「工作台」页打开（需要知道本机终端隧道的端口）。在控制台里点一下工作台的「刷新」再试。</div>'; return; }
    let p;
    try { p = await loadProjects(); } catch (err) { $('.body', drawer).innerHTML = `<div class="msg">${esc(err.message)}</div>`; return; }
    if (!drawer) return;
    sel.innerHTML = projects.map((x) => `<option value="${esc(x.fullPath)}" ${x.fullPath === p ? 'selected' : ''}>${esc(x.displayName || x.fullPath)}</option>`).join('');
    showAgy(p);
  }
  function showAgy(p) {
    if (!drawer) return;
    if (!p) { $('.body', drawer).innerHTML = '<div class="msg">还没有项目</div>'; return; }
    const f = document.createElement('iframe');
    f.setAttribute('allow', 'clipboard-read; clipboard-write');
    f.src = agyUrl(p);
    $('.body', drawer).replaceChildren(f);
    setTimeout(() => f.focus(), 300);
  }
  function closeAgy() { if (drawer) drawer.remove(); drawer = null; }
  async function copyAgyLink() {
    const sel = drawer && $('select', drawer); if (!sel || !sel.value) return;
    try {
      const r = await call('/vpsc/api/links?name=' + encodeURIComponent(agySession(sel.value)));
      if (!r.links.length) return toast('终端里还没有链接');
      await navigator.clipboard.writeText(r.links[0]);
      toast(`已复制最新的链接（${r.links[0].length} 个字符）`);
    } catch (e) { toast('没复制成功：' + e.message); }
  }

  // ---------------------------------------------------------------- 额度 / 切换弹层
  let pop = null;
  function openPop() {
    pop = document.createElement('div'); pop.className = 'vpsc-pop';
    pop.addEventListener('click', onPopClick);
    document.body.append(pop);
    renderPop(); placePop();
    refreshAll(false);
    setTimeout(() => document.addEventListener('mousedown', outside, true), 0);
    document.addEventListener('keydown', onEsc, true);
  }
  function closePop() {
    if (!pop) return;
    pop.remove(); pop = null;
    document.removeEventListener('mousedown', outside, true);
    document.removeEventListener('keydown', onEsc, true);
  }
  const outside = (e) => { if (pop && !pop.contains(e.target) && !card.contains(e.target)) closePop(); };
  const onEsc = (e) => { if (e.key === 'Escape') closePop(); };
  function placePop() {
    if (!pop) return;
    const r = card.getBoundingClientRect(), w = pop.offsetWidth, h = pop.offsetHeight;
    let left = card.classList.contains('vpsc-float') ? r.right - w : r.left;
    left = Math.max(8, Math.min(left, window.innerWidth - w - 8));
    let top = r.top - h - 8; if (top < 8) top = Math.min(r.bottom + 8, window.innerHeight - h - 8);
    pop.style.left = left + 'px'; pop.style.top = Math.max(8, top) + 'px';
  }
  function renderPop() {
    if (!pop) return;
    const accs = S.accounts.slice().sort((a, b) => (a.slot === S.current ? -1 : b.slot === S.current ? 1 : 0));
    let h = `<h4><span>工作台账号</span><span class="sp"></span>`
      + `<button class="vpsc-btn" data-act="email">${store.get('showEmail', false) ? '隐藏邮箱' : '显示邮箱'}</button>`
      + `<button class="vpsc-btn" data-act="refresh">刷新</button></h4>`;
    if (S.err) h += `<div class="vpsc-err" style="margin:0 4px 8px">${esc(S.err)}</div>`;
    for (const a of accs) {
      const cur = a.slot === S.current, u = S.usage[a.slot];
      h += `<div class="vpsc-acc${cur ? ' cur' : ''}"><div class="top"><span class="vpsc-dot ${a.loggedIn ? '' : 'off'}"></span><b>${esc(slotName(a.slot))}</b>`
        + (subName(a) ? `<span class="vpsc-tag">${esc(subName(a))}</span>` : '')
        + `<span style="flex:1"></span>`
        + (cur ? '<span class="vpsc-tag cur">工作台正在用</span>'
          : `<button class="vpsc-btn pri" data-act="use" data-slot="${esc(a.slot)}" ${a.loggedIn ? '' : 'disabled title="先在控制台「Claude 账号」页登录这个账号"'}>切换到这个</button>`)
        + `</div>`;
      if (a.email) h += `<div class="em">${esc(maskEmail(a.email))}</div>`;
      if (!a.loggedIn) h += `<div class="vpsc-note" style="margin:0">未登录：到控制台「Claude 账号」页登录后再来切换。</div>`;
      else if (!u) h += `<div class="vpsc-note" style="margin:0">正在查询额度…</div>`;
      else if (u.error) h += `<div class="vpsc-err">${esc(errText(u))}</div>`;
      else {
        const ls = limitsOf(u);
        if (!ls.length) h += `<div class="vpsc-note" style="margin:0">这个账号没有返回额度信息</div>`;
        for (const l of ls) {
          h += `<div class="vpsc-row"><span class="lb">${esc(l.label)}</span>${bar(l.pct)}<span class="pc">${Math.round(l.pct)}%</span>`
            + `<span class="vpsc-rs">${l.idle ? '窗口还没开始（发第一条消息起算 5 小时）' : l.resets ? esc(untilText(l.resets)) : ''}</span></div>`;
        }
        const ex = u.data && u.data.extra_usage;
        if (ex && ex.is_enabled) h += `<div class="vpsc-note" style="margin:2px 0 0">额外用量已开启${ex.utilization != null ? ` · 已用 ${Math.round(ex.utilization)}%` : ''}</div>`;
        if (u.at) h += `<div class="vpsc-note" style="margin:4px 0 0;text-align:right">查询于 ${new Date(u.at).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' })}</div>`;
      }
      h += `</div>`;
    }
    h += `<div class="vpsc-note">切换后从<b>下一条消息</b>起用新账号；会话记录各账号共用，额度用完换个账号能接着同一个会话聊。终端里的 claude 不受影响。</div>`;
    pop.innerHTML = h;
    placePop();
  }
  async function onPopClick(e) {
    const b = e.target.closest('[data-act]'); if (!b || b.disabled) return;
    const act = b.dataset.act;
    if (act === 'refresh') { b.disabled = true; b.textContent = '刷新中…'; await refreshAll(true); return; }
    if (act === 'email') { store.set('showEmail', !store.get('showEmail', false)); renderPop(); return; }
    if (act === 'use') {
      b.disabled = true;
      try {
        const r = await call('/vpsc/api/account', { method: 'POST', body: { slot: b.dataset.slot } });
        S.current = r.current; renderCard(); renderPop(); renderCtx();
        toast(`工作台已切换到「${slotName(r.current)}」，下一条消息起生效`);
      } catch (err) { toast('切换失败：' + err.message); b.disabled = false; }
    }
  }

  // ---------------------------------------------------------------- 输入框下方：上下文剩余 + 模型
  const ctx = document.createElement('div');
  ctx.className = 'vpsc-ctx chat-content-width';
  const C = { sid: null, usage: null, model: null, models: null, at: 0 };
  const sessionId = () => { const m = location.pathname.match(/\/session\/([^/?#]+)/); return m ? decodeURIComponent(m[1]) : null; };
  const kfmt = (n) => (n >= 1e6 ? (n / 1e6).toFixed(n >= 1e7 ? 0 : 1) + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'k' : String(n));

  function modelLabel() {
    if (!C.model) return '';
    const opts = (C.models && C.models.OPTIONS) || [];
    const o = opts.find((x) => x.value === C.model.model);
    let lb = o ? o.label : C.model.model;
    lb = lb.replace(/\s*\((recommended|推荐)\)/i, '');
    if (C.model.model === 'default') lb = '默认模型';
    return lb + (C.model.effort ? ' · ' + C.model.effort : '');
  }
  function renderCtx() {
    const a = S.accounts.find((x) => x.slot === S.current);
    let h = '';
    if (C.sid && C.usage && C.usage.total > 0) {
      const used = Number(C.usage.used) || 0, total = Number(C.usage.total);
      const left = Math.max(0, Math.round((1 - used / total) * 100));
      const cls = left <= 10 ? 'bad' : left <= 25 ? 'warn' : '';
      h += `<span class="it" title="当前会话已用 ${used.toLocaleString()} / ${total.toLocaleString()} tokens（上下文窗口按 CloudCLI 的口径）。快满时 Claude 会自动压缩，或点输入框旁的「清空上下文」。">`
        + `上下文剩余 <b class="${cls}">${left}%</b><span class="vpsc-bar bar"><i class="${cls}" style="width:${100 - left}%"></i></span>${kfmt(used)}/${kfmt(total)}</span>`;
    } else {
      h += `<span class="it" title="发出第一条消息后显示">上下文剩余 <b>100%</b></span>`;
    }
    const ml = modelLabel();
    h += `<span class="it click" data-act="model" title="点一下打开模型选择（输入框里自带的那个）">模型 <b>${esc(ml || '—')}</b> ▾</span>`;
    h += `<span class="it click" data-act="acct" title="切换账号 / 看额度">账号 <b>${esc(slotName(S.current))}</b>${a && a.subscription ? ' · ' + esc(subName(a)) : ''}</span>`;
    ctx.innerHTML = h;
  }
  ctx.addEventListener('click', (e) => {
    const it = e.target.closest('[data-act]'); if (!it) return;
    e.stopPropagation();
    if (it.dataset.act === 'acct') { pop ? closePop() : openPop(); return; }
    // 模型：找输入框附近 CloudCLI 自带的模型按钮并点开它（状态由 CloudCLI 自己管，切完下一条消息生效）
    const comp = composerBox();
    const label = (modelLabel().split(' · ')[0] || '').toLowerCase();
    const btns = comp ? [...comp.parentElement.querySelectorAll('button')] : [];
    const opts = ((C.models && C.models.OPTIONS) || []).map((o) => o.label.toLowerCase());
    const target = btns.find((b) => /model|模型/i.test(b.getAttribute('aria-label') || '') && !/select model /i.test(b.getAttribute('aria-label') || ''))
      || btns.find((b) => { const t = (b.textContent || '').trim().toLowerCase(); return t && (opts.some((o) => t.includes(o) || o.includes(t)) || (label && t.includes(label))); });
    if (target) target.click(); else toast('在输入框底部那一排按钮里点模型名就能切换');
    setTimeout(pollCtx, 1500);
  });

  function composerBox() {
    // 主区的输入框（侧栏里的不算；窄屏时侧栏收起，不看位置）
    const tas = [...document.querySelectorAll('textarea')].filter((t) => t.offsetParent && (window.innerWidth < 800 || t.getBoundingClientRect().left > 200));
    if (!tas.length) return null;
    const ta = tas.sort((a, b) => b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom)[0];
    return ta.closest('.chat-content-width') || ta.closest('form') || ta.parentElement;
  }
  // 放进输入框卡片里、「Enter 发送 • Shift+Enter 换行…」提示那一行的上方（放卡片外面时，
  // 窗口矮的话会被挤出可见区域）；找不到提示行就放到输入框卡片上方
  function hintRow(box) {
    const leaf = [...box.querySelectorAll('*')].find((e) => e.children.length === 0 && /Shift\s*\+\s*Enter/i.test(e.textContent || ''));
    if (!leaf) return null;
    let el = leaf;
    // 往上走到「只装着这行提示」的最外层元素，插在它前面 = 按钮栏和提示之间
    const t = (e) => (e.textContent || '').trim();
    while (el.parentElement && el.parentElement !== box && t(el.parentElement) === t(el)) el = el.parentElement;
    return el;
  }
  function mountCtx() {
    const box = composerBox();
    if (!box) { if (ctx.isConnected) ctx.remove(); return; }
    const hint = hintRow(box);
    if (hint) {
      if (ctx.nextElementSibling !== hint) { ctx.className = 'vpsc-ctx in'; hint.before(ctx); }
    } else if (ctx.nextElementSibling !== box) { ctx.className = 'vpsc-ctx out chat-content-width'; box.before(ctx); }
  }

  let ctxBusy = false;
  async function pollCtx() {
    if (ctxBusy || document.hidden) return;
    const sid = sessionId();
    if (sid !== C.sid) { C.sid = sid; C.usage = null; C.model = null; renderCtx(); }
    ctxBusy = true;
    try {
      if (!C.models) C.models = await call('/api/providers/claude/models').then((r) => r.models).catch(() => null);
      if (sid) {
        const [u, m] = await Promise.all([
          call(`/api/providers/sessions/${encodeURIComponent(sid)}/token-usage`).catch(() => null),
          call(`/api/providers/claude/sessions/${encodeURIComponent(sid)}/active-model`).catch(() => null),
        ]);
        if (sid === sessionId()) { C.usage = u; C.model = m; }
      }
    } finally { ctxBusy = false; }
    renderCtx();
  }

  // ---------------------------------------------------------------- 启动
  renderCard(); renderCtx();
  refreshAll(false);
  setInterval(() => { if (!document.hidden) refreshAll(false); }, 90e3);   // 服务端每账号 60 秒才真查一次
  setInterval(pollCtx, 5e3);
  pollCtx();
  // CloudCLI 是单页应用，切页面时会重画：定时检查挂载点
  setInterval(() => { mountCard(); mountCtx(); if (sessionId() !== C.sid) pollCtx(); }, 1000);
  window.addEventListener('resize', placePop);
})();
