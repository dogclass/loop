'use strict';
// 回环的搜索面板（Ctrl+K / 左栏「搜索」）：一个框搜单子、项目、模板、定时任务和常用操作。
// 上面一排按类型切（← → 也能切，框里没字时），↑↓ 选，Enter 打开，Esc 关。数据全走已有接口，不加后端。
(function () {
  if (!document.documentElement.hasAttribute('data-loop')) return;
  const svg = (p) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${p}</svg>`;
  const IC = {
    job: svg('<path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12Z"/>'),
    proj: svg('<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>'),
    tpl: svg('<rect x="4" y="3" width="16" height="18" rx="2"/><path d="M8 8h8M8 12h8M8 16h5"/>'),
    sched: svg('<circle cx="12" cy="13" r="8"/><path d="M12 9v4l2.5 2M10 2h4"/>'),
    act: svg('<path d="M13 3 4 14h7l-1 7 9-11h-7z"/>'),
    cond: svg('<path d="M3 5h18l-7 8v6l-4-2v-4z"/>'),
    x: svg('<path d="M18 6 6 18M6 6l12 12"/>'),
    enter: svg('<path d="M20 5v7a3 3 0 0 1-3 3H6"/><path d="m10 11-4 4 4 4"/>'),
  };
  // 类型只留四个（用户 12-07 定）：Code = 派出的单；模板不单列，在「全部」里照样搜得到
  const TABS = [['all', '全部'], ['job', 'Code'], ['proj', '项目'], ['sched', '定时任务']];
  const KIND = { job: 'Code', proj: '项目', tpl: '模板', sched: '定时任务', act: '操作' };
  const LS = { open: false, tab: 'all', i: 0, view: [], tpls: null, scheds: null, at: 0 };
  const $ = (id) => document.getElementById(id);
  const ago = (t) => (typeof flAgo === 'function' && t ? flAgo(t) : '');
  const stName = (s) => ((typeof FL_ST === 'object' && FL_ST[s]) || [s])[0];
  const exName = (id) => (typeof flExName === 'function' ? flExName(id) : id);
  const run = (fn) => { try { const r = fn(); if (r && r.catch) r.catch((e) => toast(friendlyErr(e), 'err')); } catch (e) { toast(friendlyErr(e), 'err'); } };
  // Code 模式（左上角切到 Code）：Ctrl+K 只搜 Code 会话，标题 + 消息正文都搜（后端 /flow/code/sessions?q=）
  const isCode = () => document.documentElement.dataset.app === 'code' && Boolean(window.lpCode);
  const CS = { q: null, want: null, list: [], request: 0, t: 0 };
  function codeFilter() {
    const qq = $('lps-q').value.trim();
    if (CS.want !== qq) {
      clearTimeout(CS.t);
      const request = ++CS.request;
      CS.want = qq; CS.busy = true; CS.failed = false;
      CS.t = setTimeout(async () => {
        try {
          const r = await vps('/flow/code/sessions' + (qq ? '?q=' + encodeURIComponent(qq) : ''));
          if (request !== CS.request) return;
          if (!Array.isArray(r?.list)) throw Error();
          CS.list = r.list; CS.q = qq;
        } catch { if (request === CS.request) CS.failed = true; }
        if (request !== CS.request) return;
        CS.busy = false;
        if (LS.open && isCode()) codeFilter();
      }, qq ? 200 : 0);
    }
    const st = (b) => (window.LPUX ? LPUX.codeState(b).text : '');
    LS.view = CS.q === qq ? CS.list.slice(0, 80).map((b) => ({ k: 'job', label: b.title || b.id, hint: [st(b), ago(b.upd)].filter(Boolean).join(' · '), go: () => lpCode.openSess(b.id) })) : [];
    LS.i = Math.min(LS.i, Math.max(0, LS.view.length - 1));
    paint(Boolean(qq), qq ? 'Code 会话（标题和消息）' : '最近的 Code 会话');
  }
  function toView(v) { if (window.LPT) LPT.leave(); if (S.page !== 'flow') go('flow'); agView(v); }

  function items() {
    const jobs = ((FL.st && FL.st.jobs) || []).slice().sort((a, b) => (b.upd || b.createdAt || 0) - (a.upd || a.createdAt || 0));
    const out = jobs.slice(0, 80).map((j) => ({ k: 'job', j, label: j.title || j.id, hint: [stName(j.status), exName(j.executor), ago(j.upd || j.createdAt)].filter(Boolean).join(' · '), go: () => LPT.open(j.id) }));
    const tgt = $('fl-target');
    if (tgt) for (const o of tgt.options) if (o.value && !o.disabled && !/（不可用）$/.test(o.textContent)) out.push({ k: 'proj', label: o.textContent.replace(/^.*?·\s*/, ''), hint: o.value.split('/')[0] === 'local-pc' ? '本机' : o.value.split('/')[0], go: () => LPT.useProject(o.value) });
    for (const t of LS.tpls || []) out.push({ k: 'tpl', label: t.name, hint: [exName(t.job.executor), t.job.mode === 'read' ? '只读' : '可改文件'].join(' · '), go: async () => { if (await LPT.openNew({ ...t.job, title: t.name })) toast(`已按模板「${t.name}」填好，改完再派`, 'ok'); } });
    for (const s of LS.scheds || []) out.push({ k: 'sched', label: s.title, hint: (s.whenText || '') + (s.on ? '' : ' · 停用'), go: () => { if (window.lpSched) lpSched.open(); else toView('auto'); } });
    const A = (label, hint, fn, key) => out.push({ k: 'act', label, hint, key, go: fn });
    A('新任务', '在输入框里说要做什么', () => LPT.openNew(), 'Ctrl+N');
    if (window.lpAddProject) A('添加本地项目', '弹出窗口，选要处理的文件夹', () => window.lpAddProject());
    A('工作流派单页', '串几个执行者、填验收命令', () => toView('dispatch'));
    A('看板', '', () => toView('board')); A('队伍', '', () => toView('team')); A('定时任务', '到点自动派单', () => (window.lpSched ? lpSched.open() : toView('auto'))); A('流程', '派单 → 审查 → 确认', () => toView('auto')); if (window.lpTools) A('技能与工具', '三家的插件和 Skills：对照、同步、添加', () => lpTools.open());
    A('AI 账号', '登录、额度、挑号', () => go('claude')); A('设置', '', () => go('settings'));
    if (window.lpSetTheme) A('切换深浅色', '', () => window.lpSetTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'));
    return out;
  }
  // 筛选条件（按 / 唤出）：只筛单子。状态几组和左栏分组一致，另有执行者、今天
  const ST = {
    待我批准: ['awaiting', 'awaiting-impact', 'awaiting-start'], 进行中: ['preparing', 'running', 'verifying', 'settling', 'applying'],
    排队: ['queued'], 完成: ['done', 'applied', 'check-ok'], 失败: ['failed', 'conflict', 'check-red'],
  };
  function conds() {
    const jobs = (FL.st && FL.st.jobs) || [], out = Object.entries(ST).map(([n, s]) => ({ n, note: '状态', ok: (j) => s.includes(j.status) }));
    out.push({ n: '今天', note: '时间', ok: (j) => new Date(j.createdAt || 0).toDateString() === new Date().toDateString() });
    for (const ex of [...new Set(jobs.map((j) => j.executor).filter(Boolean))]) out.push({ n: exName(ex), note: '执行者', ok: (j) => j.executor === ex });
    return out;
  }
  // 框里最后一个词正以 / 开头：返回它（还没打完的筛选条件），列条件供挑
  const partial = () => { const m = /(?:^|\s)\/(\S*)$/.exec($('lps-q').value); return m ? m[1] : null; };
  // 没打字：「全部」页列最近 8 单 + 操作；其他类型列全部。打了字：每个词都要命中，标题开头命中的排前面
  function filter() {
    if (isCode()) return codeFilter();
    const p = partial();
    if (p !== null && conds().some(c => c.n.toLowerCase().includes(p.toLowerCase()))) {
      LS.view = conds().filter((c) => c.n.toLowerCase().includes(p.toLowerCase())).map((c) => ({ k: 'cond', label: '/' + c.n, hint: c.note, cond: c.n }));
      LS.i = Math.min(LS.i, Math.max(0, LS.view.length - 1));
      return paint(true, '筛选条件');
    }
    const raw = $('lps-q').value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const cs = conds(), want = raw.filter((w) => w.startsWith('/')).map((w) => cs.find((c) => c.n.toLowerCase() === w.slice(1))).filter(Boolean);
    const words = raw.filter(w => !want.some(c => '/' + c.n.toLowerCase() === w));
    let all = items().filter((it) => LS.tab === 'all' || it.k === LS.tab);
    if (want.length) all = all.filter((it) => it.k === 'job' && want.every((c) => c.ok(it.j)));
    if (words.length || want.length) {
      all = all.filter((it) => { const s = (it.label + ' ' + (it.hint || '') + ' ' + KIND[it.k]).toLowerCase(); return words.every((w) => s.includes(w)); })
        .sort((a, b) => (words.length ? Number(!a.label.toLowerCase().startsWith(words[0])) - Number(!b.label.toLowerCase().startsWith(words[0])) : 0));
    } else if (LS.tab === 'all') all = all.filter((it) => it.k === 'job').slice(0, 8).concat(all.filter((it) => it.k === 'act'));
    LS.view = all.slice(0, 80); LS.i = Math.min(LS.i, Math.max(0, LS.view.length - 1));
    paint(words.length > 0 || want.length > 0);
  }
  // 选了一个筛选条件：把框里打了一半的 /xx 换成完整的 /条件，接着可以再打字
  function useCond(n) {
    const q = $('lps-q'); q.value = q.value.replace(/\/\S*$/, '/' + n + ' '); LS.i = 0; filter(); q.focus();
  }
  // 只去掉确实生效的筛选词。路径、空格以及原来没发的草稿都要留下。
  function composeText() {
    const words = isCode() ? [] : conds().map(c => '/' + c.n.toLowerCase());
    return $('lps-q').value.replace(/(^|\s)(\/\S+)/g, (s, space, w) => words.includes(w.toLowerCase()) ? '' : s).trim();
  }
  function compose() {
    const text = composeText(), code = isCode();
    if (!text) { $('lps-q').focus(); return; }
    close();
    if (code) lpCode.newSession(); else LPT.openNew();
    const t = $(code ? 'cm-input' : 'lp-input');
    if (!t) return;
    t.value = (t.value ? t.value + '\n' : '') + text;
    t.dispatchEvent(new Event('input', { bubbles: true }));
    t.focus(); t.setSelectionRange(t.value.length, t.value.length);
  }
  function paint(searching, only) {
    LS.last = [searching, only]; // 上下键 / 鼠标移动只换高亮，分组标题照上次的画（见 move）
    $('lps-tabs').hidden = isCode(); $('lps').querySelector('[data-lps="cond"]').hidden = isCode();
    const tabKey = isCode() ? 'code' : LS.tab;
    if ($('lps-tabs').dataset.tab !== tabKey) $('lps-tabs').innerHTML = TABS.map(([v, l]) => `<button type="button" role="tab" class="lps-tab${v === LS.tab ? ' on' : ''}" aria-selected="${v === LS.tab}" data-tab="${v}">${l}</button>`).join('');
    $('lps-tabs').dataset.tab = tabKey;
    const failed = isCode() ? (CS.failed ? 'Code 会话' : '') : LS.errors?.join('、');
    const loading = isCode() ? CS.busy : LS.loading;
    $('lps-status').hidden = !failed;
    $('lps-err').textContent = failed ? '没读到' + failed + '，结果可能不全或是上次的。' : '';
    let h = '', last = '';
    LS.view.forEach((it, i) => {
      const sec = only || (searching || LS.tab !== 'all' ? (LS.tab === 'all' ? KIND[it.k] : '') : it.k === 'job' ? '最近的单' : '操作');
      if (sec && sec !== last) { h += `<li class="lps-sec" role="presentation">${sec}</li>`; last = sec; }
      h += `<li role="option" id="lps-o${i}" class="lps-it${i === LS.i ? ' on' : ''}" aria-selected="${i === LS.i}" data-i="${i}">${IC[it.k]}<span class="lps-l">${esc(it.label)}${it.hint ? `<span class="lps-h"> · ${esc(it.hint)}</span>` : ''}</span>${it.key ? `<kbd class="lp-mk">${esc(it.key)}</kbd>` : ''}<span class="lps-go">${IC.enter}</span></li>`;
    });
    const empty = { job: '还没有派过单', proj: '还没有项目：在「全部」的操作里添加本地项目', sched: LS.scheds ? '还没有定时任务' : '读取中…' };
    const none = isCode() ? (searching ? '没有对得上的 Code 会话（标题和消息都搜过了）' : '还没有 Code 会话')
      : searching ? '没有匹配的。换个词试试，或者切到别的类型' : empty[LS.tab] || '没有内容';
    $('lps-list').innerHTML = h || `<li class="lps-empty">${loading ? '搜索中…' : failed ? '请重新读取后再试' : none}</li>`;
    $('lps-q').setAttribute('aria-activedescendant', LS.view.length ? 'lps-o' + LS.i : '');
    const on = $('lps-list').querySelector('.on'); if (on) on.scrollIntoView({ block: 'nearest' });
  }
  const move = () => paint(...(LS.last || []));
  async function load(force = false) {
    if (isCode() || (!force && Date.now() - LS.at < 30e3)) return;
    LS.loading = true; LS.errors = [];
    const at = LS.request = (LS.request || 0) + 1;
    filter();
    await Promise.all([['tpls', 'templates', '模板'], ['scheds', 'schedules', '定时任务']].map(async ([name, url, label]) => {
      try {
        const r = await vps('/flow/' + url);
        if (!Array.isArray(r?.list)) throw Error();
        if (LS.request === at) LS[name] = r.list;
      } catch { if (LS.request === at) LS.errors.push(label); }
    }));
    if (LS.request !== at) return;
    LS.loading = false; LS.at = LS.errors.length ? 0 : Date.now();
    if (LS.open && !isCode()) filter();
  }
  function build() {
    const d = document.createElement('div');
    d.id = 'lps'; d.hidden = true;
    d.innerHTML = `<div class="lps-box" role="dialog" aria-modal="true" aria-label="搜索">
      <div class="lps-top"><input id="lps-q" aria-label="搜索" placeholder="搜索" autocomplete="off" spellcheck="false" role="combobox" aria-controls="lps-list" aria-expanded="true">
        <button type="button" class="lps-x" data-lps="close" aria-label="关闭">${IC.x}</button></div>
      <div class="lps-tabs" id="lps-tabs" role="tablist" aria-label="类型"></div>
      <div id="lps-status" hidden><span role="status" id="lps-err"></span><button type="button" class="btn sm" id="lps-retry" data-lps="retry">重新读取</button></div>
      <ul class="lps-list" id="lps-list" role="listbox" aria-label="结果"></ul>
      <div class="lps-foot"><span>关闭 <kbd class="lp-mk">Esc</kbd></span><span>切换类型 <kbd class="lp-mk">←</kbd><kbd class="lp-mk">→</kbd></span><button type="button" data-lps="cond" title="按状态、执行者、今天筛单子">筛选条件 <kbd class="lp-mk">/</kbd></button><span class="lps-grow"></span><button type="button" data-lps="compose" title="把搜索文字加到新草稿末尾，不会自动发送">撰写 <kbd class="lp-mk">Tab</kbd></button></div>
    </div>`;
    document.body.append(d);
    d.addEventListener('mousedown', (e) => { if (e.target === d) close(); });
    d.addEventListener('click', (e) => {
      if (e.target.closest('[data-lps="retry"]')) {
        $('lps-q').focus();
        if (isCode()) { CS.want = null; return filter(); }
        return load(true);
      }
      if (e.target.closest('[data-lps="close"]')) return close();
      if (e.target.closest('[data-lps="compose"]')) return compose();
      if (e.target.closest('[data-lps="cond"]')) { const q = $('lps-q'); if (partial() === null) q.value = (q.value.trim() ? q.value.trimEnd() + ' ' : '') + '/'; LS.i = 0; filter(); q.focus(); return; }
      const t = e.target.closest('[data-tab]'); if (t) { LS.tab = t.dataset.tab; LS.i = 0; filter(); $('lps-q').focus(); return; }
      const li = e.target.closest('li[data-i]'); if (li) pick(Number(li.dataset.i));
    });
    d.addEventListener('mousemove', (e) => { const li = e.target.closest('li[data-i]'); if (li && Number(li.dataset.i) !== LS.i) { LS.i = Number(li.dataset.i); move(); } });
    $('lps-q').addEventListener('input', () => { LS.i = 0; filter(); });
  }
  function open() {
    if (document.querySelector('#cm-guide, dialog[open]')) return;
    window.lpCloseMenu?.();
    if (!$('lps')) build();
    if (LS.open) return close();
    LS.open = true; LS.i = 0; LS.tab = 'all'; LS.back = document.activeElement; CS.want = null;
    $('lps').hidden = false; $('lps-q').value = '';
    filter(); $('lps-q').focus(); load();
  }
  function close() {
    LS.open = false; clearTimeout(CS.t); CS.request++; const d = $('lps'); if (d) d.hidden = true;
    if (LS.back && LS.back.isConnected) LS.back.focus();
  }
  function pick(i) { const it = LS.view[i]; if (!it) return; if (it.k === 'cond') return useCond(it.cond); close(); run(it.go); }
  document.addEventListener('keydown', (e) => {
    if (!LS.open || e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Tab') {
      if (e.target === $('lps-q') && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
        if (LS.view[LS.i]?.k === 'cond') { e.preventDefault(); return pick(LS.i); }
        if (composeText()) { e.preventDefault(); return compose(); }
      }
      return LPUX.trapTab(e, $('lps'));
    }
    if (e.target !== $('lps-q') && e.key !== 'Escape') return;
    const n = LS.view.length, empty = !$('lps-q').value;
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
    else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); if (n) { LS.i = (LS.i + (e.key === 'ArrowDown' ? 1 : -1) + n) % n; move(); } }
    else if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && empty && !isCode()) {
      e.preventDefault(); const k = TABS.findIndex(([v]) => v === LS.tab);
      LS.tab = TABS[(k + (e.key === 'ArrowRight' ? 1 : -1) + TABS.length) % TABS.length][0]; LS.i = 0; filter();
    } else if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); pick(LS.i); }
  }, true);
  // 接管旧的快速跳转：Ctrl+K 和左栏「搜索」都走这里（palette.js 的处理函数调的是全局 palOpen）
  window.palOpen = open; window.palClose = close;
  window.lpSearch = { open, close, get open_() { return LS.open; } };
})();
