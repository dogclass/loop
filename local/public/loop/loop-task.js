'use strict';
// 回环：新任务（对话式空白页，在输入框里派）和任务详情（标签 + 对话 + 改动卡片 + 右侧改动区 + 底部输入框）。
// 只在回环版加载。派单 / 批准 / 返工 / 取消全走 VPS 版已有的接口和 ACTS，不加后端：
// 列表来自 FL.st.jobs，详情来自 FL.detail（loadFlowJob 拉，flPaint 时这里跟着重画）。
// 显示方式：S.page 仍是 'flow'（工作流的轮询照常跑），只把 #page-flow 换成 #page-lp。设计稿：docs/loop-ui-design.md、docs/loop-ui-mock。
// 主控对话（T.mode === 'chat'）：新任务页「交给」选主控 Claude 时进来，走 /flow/chat（后端 remote/flow-chat.js，
// 本机官方 claude + 用户自己登录的账号）；这个对话派出的单（job.chat）插在对话里，点了进任务详情。
(() => {
  // ff / ffJob：改动页的文件筛选（按单记）；fold：收起的目录（单号\n目录）；emp：没改动的单被点开了改动 / 文件页（UX-C ⑤）
  const T = { mode: null, version: 0, form: {}, job: null, ws: true, tab: 'diff', closed: new Set(), closedStack: [], html: {}, restored: false, fill: null, chat: null, chats: [], compEnd: 0, ff: '', ffJob: '', fold: new Set(), emp: '', edit: null };
  const UX = window.LPUX; // 纯函数（loop-ux.js）：发送键、路径链接、下一个待处理、草稿
  const sendKey = () => UX.sendMode((() => { try { return localStorage.getItem('lp.sendKey'); } catch { return ''; } })());
  const chatAttachments = new Map();
  const C = { seq: 0, id: '', msgs: [], n: 0, running: false, queue: [], qi: [], hold: false, att: [], slot: '', model: '', title: '', cwd: '', poll: 0, tick: 0 };
  const get = (k, d) => { try { return localStorage.getItem(k) ?? d; } catch { return d; } };
  const put = (k, v) => { try { localStorage.setItem(k, v); } catch { /* 存不了就只管这一次 */ } };
  const ic = (d) => `<svg aria-hidden="true" viewBox="0 0 24 24">${d}</svg>`;
  const I = {
    stop: ic('<rect x="7" y="7" width="10" height="10" rx="1.5"/>'),
    x: ic('<path d="M18 6 6 18M6 6l12 12"/>'), panel: ic('<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M15 3v18"/>'),
    clock: ic('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>'),
    up: ic('<path d="m5 12 7-7 7 7M12 19V5"/>'), plus: ic('<path d="M5 12h14M12 5v14"/>'),
    file: ic('<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6M9 14l2 2 4-4"/>'), check: ic('<path d="M20 6 9 17l-5-5"/>'),
    tool: ic('<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>'),
    lock: ic('<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>'),
    clip: ic('<path d="m21.4 11.1-9.2 9.2a6 6 0 0 1-8.5-8.5l9.2-9.2a4 4 0 0 1 5.7 5.7l-9.2 9.2a2 2 0 0 1-2.8-2.8l8.5-8.5"/>'),
    undo: ic('<path d="M3 7v6h6"/><path d="M21 17a9 9 0 0 0-15-6.7L3 13"/>'),
    folder: ic('<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>'),
    chev: ic('<path d="m6 9 6 6 6-6"/>'), right: ic('<path d="m9 6 6 6-6 6"/>'),
    spark: ic('<path d="M12 3.5 13.9 9l5.6 2-5.6 2L12 18.5 10.1 13l-5.6-2 5.6-2z"/><path d="M19 3v3M17.5 4.5h3"/>'),
    dots: ic('<circle cx="5" cy="12" r="1.2"/><circle cx="12" cy="12" r="1.2"/><circle cx="19" cy="12" r="1.2"/>'),
    copy: ic('<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1"/>'),
    edit: ic('<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>'),
    quote: ic('<path d="M7 7h4v4H8a3 3 0 0 0 0 6M15 7h4v4h-3a3 3 0 0 0 0 6"/>'),
    fork: ic('<circle cx="6" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><circle cx="18" cy="7" r="2"/><path d="M6 7v10M18 9a6 6 0 0 1-6 6H6"/>'),
    retry: ic('<path d="M21 12a9 9 0 1 1-3-6.7L21 8"/><path d="M21 3v5h-5"/>'),
    flag: ic('<path d="M4 22V4a1 1 0 0 1 1-1h12l-2 4 2 4H5"/>'),
    pin: ic('<path d="M12 17v5M9 3h6l-1 6 3 3v2H7v-2l3-3z"/>'), arch: ic('<rect x="3" y="4" width="18" height="4" rx="1"/><path d="M5 8v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8M10 12h4"/>'),
    trash: ic('<path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14"/>'),
    now: ic('<path d="M13 3 5 13.5h6L10 21l8-10.5h-6z"/>'),
    grip: ic('<circle cx="9" cy="6" r="1"/><circle cx="15" cy="6" r="1"/><circle cx="9" cy="12" r="1"/><circle cx="15" cy="12" r="1"/><circle cx="9" cy="18" r="1"/><circle cx="15" cy="18" r="1"/>'),
    doc: ic('<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6M8 13h8M8 17h5"/>'),
    diff: ic('<path d="M12 4v8M8 8h8M8 18h8"/>'), list: ic('<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>'),
    search: ic('<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>'),
    tree: ic('<path d="M4 4v13a1 1 0 0 0 1 1h5M4 9h6"/><rect x="13" y="6" width="7" height="5" rx="1"/><rect x="13" y="15" width="7" height="5" rx="1"/>'),
    wrap: ic('<path d="M3 6h18M3 12h14a3 3 0 0 1 0 6h-4M15 16l-2 2 2 2M3 18h5"/>'), guides: ic('<path d="M6 4v16M12 8v12M18 12v8"/>'),
    bg: ic('<rect x="3" y="4" width="18" height="6" rx="1.5"/><rect x="3" y="14" width="18" height="6" rx="1.5"/><path d="M7 7h.01M7 17h.01"/>'),
  };
  // UX-C ④：置顶 / 归档 / 重命名 / 章节只存本机（loop-ux.js 的 lp.meta），不改单子本身
  const meta = () => UX.metaGet();
  const nameOf = (id, t) => UX.showTitle(id, t, meta());
  window.lpNameOf = nameOf; // 外壳左栏、顶栏位置也用
  // 消息悬停操作条要复制 / 填回的原文：画的时候顺手记下（键 = p:单号 / a:单号 / c:消息序号）
  const TXT = new Map();
  const msgActs = (key, text, opts = {}) => {
    TXT.set(key, String(text || ''));
    const b = (a, icon, label, extra = '') => `<button type="button" class="lp-ma" data-lpt="${a}" data-k="${esc(key)}" title="${label}" aria-label="${label}"${extra}>${icon}</button>`;
    return `<div class="lp-acts" role="toolbar" aria-label="这条消息">${opts.time ? `<span class="lp-mt">${esc(opts.time)}</span>` : ''}`
      + b('m-copy', I.copy, '复制')
      + (opts.edit ? b('m-edit', I.edit, opts.edit) : '')
      + (opts.quote ? b('m-quote', I.quote, '引用追问') : '')
      + (opts.retry ? b('m-retry', I.retry, '重试：把上一句再发一次') : '')
      + (opts.fork ? b('m-fork', I.fork, '从此处分叉：留到这一轮开个新对话接着聊，原对话不动') : '')
      + (opts.chap !== undefined ? b('m-chap', I.flag, opts.chap ? '取消章节' : '标记为章节', ` aria-pressed="${Boolean(opts.chap)}"`) : '')
      + '</div>';
  };
  // 等你处理（#7）：琥珀色三角叹号代替圆点，读屏读「等你处理」
  const needIc = '<span class="lp-needic" role="img" aria-label="等你处理"><svg aria-hidden="true" viewBox="0 0 24 24"><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9v4M12 17h.01"/></svg></span>';
  window.lpNeedIc = needIc; // 外壳左栏也用
  const jobs = () => (FL.st && FL.st.jobs) || [];
  const jobOf = (id) => jobs().find((j) => j.id === id);
  const stName = (s) => ((typeof FL_ST === 'object' && FL_ST[s]) || [s])[0];
  const exName = (id) => (typeof flExName === 'function' ? flExName(id) : id);
  const short = (d) => (typeof agShort === 'function' ? agShort(typeof agHome === 'function' ? agHome(d) : d) : d);
  const live = (s) => FL_LIVE.has(s);
  const NARROW = matchMedia('(max-width: 1100px)'); // 和 loop.css 里改动区变抽屉的宽度一致
  const isPhoneDrawer = () => Boolean(NARROW.matches || document.documentElement.classList.contains('lp-narrow') || document.documentElement.dataset.phone === '1');
  // 手机模式权限与拦截（约定 1）：只按 window.LoopPhone.can 和单子里的 phoneBlock，不自判风险
  const pCan = (m, p, a) => (window.lpPhone ? lpPhone.can(m, p, a)
    : (!window.LoopPhone || typeof window.LoopPhone.can !== 'function' ? true : Boolean(a !== undefined ? window.LoopPhone.can(m, p, a) : window.LoopPhone.can(m, p))));
  const pBlock = (x) => (window.lpPhone ? lpPhone.phoneBlockText(x)
    : (Array.isArray(x?.phoneBlock) ? x.phoneBlock.map((v) => String(v || '').trim()).filter(Boolean).join('；') : typeof x?.phoneBlock === 'string' ? x.phoneBlock.trim() : ''));
  // 「手机上不能做」时禁用输入框 / 发送键，并记个号；能做时只解开自己禁用的，别的禁用（发送中）一概不碰。
  // 电脑窗口里恒为能做，所以这里对电脑什么都不改。
  const pGate = (el, ok) => {
    if (!el) return;
    if (!ok) { UX.whyOff(el, '这一步要到电脑上做'); if (el.dataset) el.dataset.lpGate = '1'; } else if (el.dataset?.lpGate) { UX.whyOff(el, ''); delete el.dataset.lpGate; }
  };
  // 输入框锁着时说清是谁锁的：手机上这一步不能做（pGate），还是主控对话的终端开着
  const lockedWhy = (input, what) => (input?.dataset?.lpGate ? '这一步要到电脑上做' : '终端里正在聊，关掉终端窗口回到这里再' + what);
  const pInPhone = () =>(window.lpPhone ? lpPhone.inPhone() : Boolean(window.LoopPhone || document.documentElement?.dataset?.phone === '1'));
  const pNarrow = () => Boolean(window.lpPhone && lpPhone.isNarrow());
  const pProjAllowed = (n, p) => (window.lpPhone ? lpPhone.isProjectAllowed(n, p) : (!pInPhone() || Boolean(n && p && !p.parent && (n.requiresApproval === false || p.trusted === true))));
  const PILL = { awaiting: 'warn', 'awaiting-impact': 'warn', 'awaiting-start': 'warn', conflict: 'bad', failed: 'bad', 'check-red': 'bad', done: 'pos', applied: 'pos', 'check-ok': 'pos' };

  const sec = document.createElement('section');
  // 不用 .page：本机模式 app.js 会删掉白名单外的 .page，go() 也会去切它；显示 / 隐藏由这里和外壳的 pageHook 管
  sec.className = 'lp-page'; sec.id = 'page-lp'; sec.setAttribute('aria-label', '任务');
  document.querySelector('main').append(sec);
  // 你亲手点开 / 收起的折叠块，重画时保住（flRestore 认 data-user）
  document.addEventListener('click', (e) => { const s = e.target.closest?.('#page-lp summary'); if (s) s.parentElement.dataset.user = '1'; }, true);

  // ---- 进出 ----
  function show(mode) {
    if (PK.open) closeMenu(false);
    if (S.page !== 'flow') go('flow'); // go → flowPage → agView → 外壳 leave()，所以先 go 再记模式
    if (mode !== 'chat') { clearTimeout(C.poll); C.poll = 0; }
    pvOff(); // 右栏「文件」的热刷新跟着页走：切回来按新挂上的框重新读、重新起表
    T.version++; T.mode = mode; put('lp.mode', mode);
    document.querySelectorAll('main > .page').forEach((p) => p.classList.remove('on'));
    sec.classList.add('on');
  }
  function leave() {
    if (PK.open) closeMenu(false);
    if (!T.mode) return;
    clearTimeout(C.poll); C.poll = 0; pvOff();
    T.version++; T.mode = null; put('lp.mode', ''); sec.classList.remove('on');
    if (S.page === 'flow') document.getElementById('page-flow').classList.add('on');
    window.lpPhone?.sync?.();
  }
  function open(id) {
    // 右栏在微调（2e ③ I4）：有没存的改动先确认，没改的直接收掉
    if (T.edit && T.edit.id !== id) {
      if (T.edit.text !== T.edit.orig) { pvLeaveOk().then((ok) => { if (ok) open(id); }); return; }
      T.edit = null;
    }
    if (id !== T.job && PK.open) closeMenu(false);
    if (id !== T.job) T.ws = !isPhoneDrawer(); // 窄窗口改动区是盖在对话上的抽屉：换单时先收起
    if (id !== T.job) T.version++;
    // 单换单时对话区不重建，滚动位置会沿用上一单：回到开头，和从别的页进来时一样
    if (id !== T.job && T.mode === 'task') { const pad = $id('lp-pad'); if (pad) pad.scrollTop = 0; }
    T.job = id; put('lp.job', id); T.closed.delete(id);
    UX.seenMark(id); // 点开即算看过：左栏「做完了还没看」的小点消掉（只记在这台电脑）
    if (T.mode !== 'task') { show('task'); build(); }
    FL.open = id;
    loadFlowJob(id);
    paint(); lpRender();
  }
  function openNew(fill, project, toChat) {
    const original = UX.draftGet('new'), version = T.version;
    const enter = () => {
      if (version !== T.version || original !== UX.draftGet('new')) {
        toast('页面或草稿变了，已保留刚写的内容。请重新选择。'); return false;
      }
      if (fill || !original) {
        T.fill = fill || null;
        T.form = {};
      }
      if (fill) {
        put('lp.who', 'direct');
        UX.draftPut('new', fill.prompt || '');
        T.form.project = fill.node && fill.node !== 'vps' ? 't:' + fill.node + '/' + fill.project : 'd:' + (fill.cwd || '');
        T.form.exec = flExecValue(fill.executor, fill.model);
        T.form.mode = fill.mode === 'write' ? 'write' : 'read';
        T.form.pick = [fill.pick?.auto ? '' : fill.model || '', fill.pick?.auto && !fill.pick.effFixed ? '' : fill.effort || ''];
        T.form.account = fill.account || '';
      }
      if (project) selectProject(project);
      if (toChat && chatOn()) put('lp.who', 'chat');
      show('new'); build(); paint(); lpRender();
      const t = $id('lp-input'); if (t) t.focus();
      if (who() === 'chat') loadChats();
      return true;
    };
    if (fill && original && original !== (fill.prompt || '')) {
      return ask('要替换新任务里还没发的草稿吗？', { text: '替换后会用这次选的任务说明和设置。', ok: '替换草稿', cancel: '保留原稿' })
        .then((yes) => Boolean(yes && enter()));
    }
    return enter();
  }
  const lpRender = () => window.lpRender && window.lpRender();
  const chatOn = () => Boolean(S.features && S.features.chat);
  // 主控对话的概况面板：宽窗口记住开合；窄窗口是抽屉，只管这一次
  const chatInfoOn = () => (T.ci ?? (!NARROW.matches && get('lp.chatInfo', '') === '1'));
  function toggleChatInfo() {
    T.ci = !chatInfoOn(); if (!NARROW.matches) put('lp.chatInfo', T.ci ? '1' : '');
    const wf = $id('lp-wf'); if (wf) wf.classList.toggle('closed', !T.ci);
    T.html = {}; paintChat();
  }
  const who = () => (chatOn() && get('lp.who', 'direct') === 'chat' ? 'chat' : 'direct');

  // ---- 骨架：换模式时搭一次，之后只换里面的内容（输入框里写了一半的字不丢） ----
  function build() {
    T.html = {};
    // 动效：从新任务首屏发出后进单子 / 对话——标题留影子淡出、输入框从中间滑到底部落位、首条回复轻浮上移（只动 transform / opacity）
    const fromNew = (T.mode === 'task' || T.mode === 'chat') && sec.querySelector?.('.lp-newpad') ? sec : null;
    const ghost = fromNew && UX.moGhost?.(sec.querySelector('.lp-hello'), sec), box0 = fromNew?.querySelector('.lp-composer .lp-box')?.getBoundingClientRect?.();
    buildHtml();
    if (!fromNew) return;
    ghost?.();
    const comp = sec.querySelector('.lp-composer'), box1 = comp?.querySelector?.('.lp-box')?.getBoundingClientRect?.();
    if (box0 && box1) UX.moFlip?.(comp, { left: comp.getBoundingClientRect().left + box0.left - box1.left, top: comp.getBoundingClientRect().top + box0.top - box1.top });
    UX.moRise?.(sec.querySelector('.lp-pad'), 440, 80, sec.querySelector('.lp-conv'));
  }
  function buildHtml() {
    if (T.mode === 'chat') {
      // 右侧概况面板（UX-C ④）：开合记在 lp.chatInfo
      sec.innerHTML = `<div class="lp-wf${chatInfoOn() ? '' : ' closed'}" id="lp-wf"><div class="lp-conv"><div class="lp-pad" id="lp-pad"><div class="lp-col" id="lp-col"></div></div>${composer('chat')}</div><aside class="lp-ws" id="lp-ws" aria-label="概况"></aside></div>`;
    } else if (T.mode === 'task') {
      sec.innerHTML = `<div class="lp-wf" id="lp-wf"><div class="lp-conv"><div class="lp-pad" id="lp-pad"><div class="lp-tabs" role="tablist" id="lp-tabs" aria-label="打开的单"></div><div class="lp-col" id="lp-col"></div></div>${composer('task')}</div>
        <aside class="lp-ws" id="lp-ws" aria-label="改动"></aside><div class="lp-split lp-split-ws" data-split="ws" role="separator" tabindex="0" aria-orientation="vertical" aria-label="改动区宽度（拖动或按左右方向键，双击还原）" title="拖动调整改动区宽度，双击还原"></div></div>`;
    } else if (PAGES[T.mode]) {
      sec.innerHTML = '<div class="lp-pg" id="lp-pg"></div>';
    } else {
      sec.innerHTML = `<div class="lp-wf closed"><div class="lp-conv"><div class="lp-pad lp-newpad"><div class="lp-col lp-newcol" id="lp-col"></div></div>${composer('new')}</div></div>`;
    }
  }
  function composer(kind) {
    const w = who();
    const chips = kind === 'new'
      // 交给谁 / 项目两个下拉藏起来只当数据源（逻辑照旧），看得见的是输入框下面那行「项目」「模型」两个按钮（pk 菜单）
      ? `<select id="lp-c-exec" aria-label="交给谁" hidden></select><select id="lp-c-proj" aria-label="项目目录" hidden></select>
         <select class="lp-src" id="lp-c-mode" aria-hidden="true" tabindex="-1" ${w === 'chat' ? 'hidden' : ''}><option value="read">只读</option><option value="write">可改文件</option></select>`
      : kind === 'chat' ? '<span class="lp-chip lp-static" id="lp-carry"></span><button class="lp-chip" data-lpt="stop" id="lp-stop" hidden title="停止这一轮 Ctrl+.">停止</button>'
      : '<span class="lp-chip lp-static" id="lp-carry"></span>';
    // 附件（O4）：选文件 = 拖进来 / 粘贴，文本文件插成代码块。新任务 / 单子页收进「+」菜单（附文件、用模板、更多派单选项），主控对话只有附文件
    const more = '';
    const attach = (kind === 'chat'
      ? `<button class="lp-chip lp-plus" data-lpt="attach" title="附上文件（也可以直接拖进输入框或粘贴） Ctrl+U" aria-label="附上文件">${I.clip}</button>`
      : `<button type="button" class="lp-chip lp-plus" data-lpt="pk" data-v="plus" id="lp-pk-plus" aria-haspopup="menu" aria-expanded="false" title="附上文件、${kind === 'new' ? '用模板开始、' : ''}更多派单选项" aria-label="更多">${I.plus}</button>`)
      + '<input type="file" id="lp-file" multiple hidden>';
    const ins = `<button type="button" class="lp-chip lp-cm-btn" data-cm-ins="@" title="引用文件或历史单（@）" aria-label="引用文件">@</button><button type="button" class="lp-chip lp-cm-btn" data-cm-ins="/" title="命令和模板（/）" aria-label="命令和模板">/</button>`;
    const ring = kind === 'chat' ? '<span class="lp-ctx" id="lp-ctx" role="img" hidden></span>' : '';
    const taskHead = kind === 'task'
      ? `<div class="lp-comp-hd"><span class="lp-comp-t">对这一单补充要求（在这一单上接着改）</span><button type="button" class="btn ghost sm" data-lpt="as-new">这是个新任务</button></div>
         <div class="lp-unrelated" id="lp-unrelated" role="status" hidden><span>内容和这一单看起来不太相关，要不要开成新任务？</span><button type="button" class="btn sm" data-lpt="as-new">开成新任务</button></div>`
      : '';
    return `<div class="lp-composer">${taskHead}${kind === 'chat' ? '<div class="lp-drafts" id="lp-drafts" hidden></div>' : ''}<div class="lp-box">
        <div class="lp-dropmask" aria-hidden="true">松手附到${kind === 'task' ? '这一单' : kind === 'chat' ? '对话' : '新任务'}</div>
        <textarea id="lp-input" rows="${kind === 'new' ? 4 : 2}" aria-label="${kind === 'new' ? '任务说明' : kind === 'chat' ? '和主控说' : '对这一单补充要求'}"></textarea>
        <div class="lp-bar">${attach}${ins}${more}
          ${chips}<span class="lp-hint" id="lp-hint"></span>${ring}
          ${kind === 'task' ? `<button type="button" class="lp-send cm-stop" id="lp-task-stop" data-act="fl-do" data-a="cancel" aria-label="停止这一单" title="停止这一单（Ctrl+.）" hidden>${I.stop}</button>` : ''}
          <button class="lp-send" data-lpt="send" aria-label="发送">${I.up}</button></div>
      </div>${kind === 'new' ? `<div class="lp-under">
        <button type="button" class="lp-pick" data-lpt="pk" data-v="proj" id="lp-pk-proj" aria-haspopup="menu" aria-expanded="false" title="在哪个项目里做；没有就在菜单里添加本地项目">${I.folder}<span class="lp-pk-t">项目</span>${I.chev}</button>
        <span class="lp-grow"></span>
        <select class="lp-chip" id="lp-c-acc" aria-label="账号" hidden></select>
        <button type="button" class="lp-pick lp-perm" data-lpt="pk" data-v="perm" id="lp-pk-perm" aria-haspopup="menu" aria-expanded="false" title="这一单能不能改文件">${I.lock}<span class="lp-pk-t">可改文件</span>${I.chev}</button>
        <button type="button" class="lp-pick" data-lpt="pk" data-v="model" id="lp-pk-model" aria-haspopup="menu" aria-expanded="false" title="交给哪家、用哪个模型、思考强度多高">${I.spark}<span class="lp-pk-t">模型</span>${I.chev}</button>
        <button type="button" class="lp-ring" data-lpt="pk" data-v="quota" id="lp-pk-quota" aria-haspopup="menu" aria-expanded="false" hidden><svg viewBox="0 0 20 20" aria-hidden="true"><circle class="bg" cx="10" cy="10" r="7"/><circle class="fg" cx="10" cy="10" r="7" pathLength="100" stroke-dasharray="0 100"/></svg></button>
      </div><div id="lp-locks" class="mem-locks small" hidden></div>` : ''}<div class="lp-pkm" id="lp-pkm" role="menu" hidden></div><div class="lp-pkm lp-pkm2" id="lp-pkm2" role="menu" aria-label="思考强度" hidden></div><p class="lp-fine" id="lp-fine">${kind === 'task' ? '改动先放在单独的副本里，批准后才合进项目目录' : kind === 'chat' ? '主控用你本机登录的账号；它派出的单会出现在对话里和左栏' : '先核对文件夹和权限，再发送。'}</p></div>`;
  }
  // 草稿（#1）：新任务 / 每一单 / 每个主控对话各一份；输入时存，换了对象就换成那一份
  function syncDraft(input) {
    if (!input) return;
    const k = UX.draftKey(T.mode, T.job, T.chat);
    if (input.dataset.dk === k) return;
    input.dataset.dk = k; input.value = UX.draftGet(k);
    input.dispatchEvent(new Event('input', { bubbles: true })); // 示范胶囊跟着显隐
  }
  function clearInput(input) { input.value = ''; UX.draftPut(input.dataset.dk || UX.draftKey(T.mode, T.job, T.chat), ''); input.dispatchEvent(new Event('input', { bubbles: true })); }
  const setHtml = (id, html, keep) => {
    const el = document.getElementById(id); if (!el || T.html[id] === html) return;
    const snap = keep && typeof flSnap === 'function' ? flSnap(el) : null;
    el.innerHTML = html; T.html[id] = html;
    if (snap) flRestore(el, snap);
  };

  // ---- 画 ----
  // 挂在这块上的整页（定时任务，loop-sched.js 用 LPT.page 注册）：{ paint(el), tick?() }
  const PAGES = {};
  function showPage(name) { if (!PAGES[name]) return; show(name); build(); paint(); lpRender(); }
  function paint() {
    if (PAGES[T.mode]) { PAGES[T.mode].paint($id('lp-pg')); window.lpPhone?.sync?.(); return; }
    if (T.mode === 'new') { paintNew(); window.lpPhone?.sync?.(); return; }
    if (T.mode === 'chat') { paintChat(); window.lpPhone?.sync?.(); return; }
    if (T.mode !== 'task') return;
    const id = T.job, j = jobOf(id), d = FL.detail[id];
    // 新编号往往比列表早到，以这张单的详情为准。只有明确删除才离开本页。
    setHtml('lp-tabs', tabsHtml());
    setHtml('lp-col', colHtml(id, j, d), true);
    window.LPMedia?.mount($id('lp-col'));
    const files = (d && d.fileList) || [];
    const wf = document.getElementById('lp-wf');
    // 没改动的单：改动区照旧不出来，除非点了「概况」（或停在验收 / 日志页签上）
    // 也不出来的例外（UX-C ⑤）：从「+」/ 快捷键点开了改动、文件、后台任务——没改动就出空状态；换单不带着
    if (T.emp && T.emp !== id) T.emp = '';
    const side = !d?.loadError && (files.length || (d && d.id && (['info', 'verify', 'log', 'bg', 'ask'].includes(T.tab) || T.emp === id)));
    wf.classList.toggle('closed', !T.ws || !side);
    // 整块重画时保住：筛选框的焦点和光标、代码视图滚到哪
    const ae = document.activeElement, ffSel = ae && ae.id === 'lp-ff' ? [ae.selectionStart, ae.selectionEnd] : null, sdSel = ae && ae.id === 'lp-sd-in' ? [ae.selectionStart, ae.selectionEnd] : null;
    const code = sec.querySelector('#lp-pv > .lp-code'); if (code) PV.top = { k: pvKey($id('lp-pv').dataset.job, $id('lp-pv').dataset.path), y: code.scrollTop, x: code.scrollLeft };
    const edSel = ae && ae.classList && ae.classList.contains('lp-edit') ? [ae.selectionStart, ae.selectionEnd, ae.scrollTop] : null;
    setHtml('lp-ws', side ? wsHtml(id, d) : '', true);
    if (ffSel) { const el = $id('lp-ff'); if (el && document.activeElement !== el) { el.focus({ preventScroll: true }); try { el.setSelectionRange(ffSel[0], ffSel[1]); } catch { /* 搜索框不让设就算了 */ } } }
    pvMount(id, d);
    if (edSel) { const ta = sec.querySelector('#lp-pv > textarea.lp-edit'); if (ta && document.activeElement !== ta) { ta.focus({ preventScroll: true }); ta.setSelectionRange(edSel[0], edSel[1]); ta.scrollTop = edSel[2]; } }
    sideMount(id, d, sdSel && (document.activeElement || {}).id !== 'lp-sd-in' ? sdSel : null);
    clocks();
    // 输入框：跟着这一单的状态说清楚发出去会怎样
    const s = (d && d.status) || (j && j.status) || '';
    const canRework = d && d.mode === 'write' && files.length;
    const busy = live(s);
    const input = document.getElementById('lp-input');
    const canSendFollow = canRework ? pCan('POST', '/flow/action', 'rework') : pCan('POST', '/flow/action', 'retry');
    syncDraft(input);
    pGate(input, canSendFollow);
    const sendBtn = sec.querySelector('[data-lpt="send"]');
    pGate(sendBtn, canSendFollow);
    const stopBtn = $id('lp-task-stop'), stopping = busy && (d?.cancelRequested || j?.cancelRequested);
    const canStop = busy && s !== 'awaiting-impact' && pCan('POST', '/flow/action', 'cancel');
    if (stopBtn) {
      stopBtn.dataset.id = id;
      stopBtn.hidden = !canStop;
      stopBtn.disabled = Boolean(stopping);
    }
    if (sendBtn) sendBtn.hidden = canStop;
    // 在跑也能写（#1）：草稿留在这一单，做完再发；不自动发（发出去就是接着改，会替换还没看的改动）
    input.placeholder = !canSendFollow ? '这一步要到电脑上做' : busy ? '可以先写下一句，草稿留在这一单，做完再发。' : (canRework ? '对这一单补充要求，在这一单上接着改（@ 引用文件，/ 命令）……  ' : '对这一单补充要求，同样的设置再做一次（@ 引用文件，/ 命令）……  ') + UX.keyHint(sendKey());
    document.getElementById('lp-hint').textContent = stopping ? '正在停止…' : busy ? '做完再发' : canRework ? '接着改' : '再做一次';
    if (j || d) { const b = d || j; lockCarry(`${exName(b.executor)}${b.model ? ' · ' + String(b.model).split('/').pop() : ''} · ${b.mode === 'write' ? '可改文件' : '只读'} · ${short(b.cwd || '')}`, busy, b.cwd || ''); }
    updateUnrelated(input, d || j);
    window.lpPhone?.sync?.();
  }
  function updateUnrelated(input, job) {
    const box = $id('lp-unrelated');
    if (!box || !input) return;
    box.hidden = T.mode !== 'task' || !UX.looksUnrelated || !UX.looksUnrelated(input.value, job?.title, job?.prompt);
  }
  function tabsHtml() {
    const M = meta(); // 归档的单不自动占标签（当前打开的除外）
    const list = jobs().filter((j) => (j.status === 'awaiting' || j.status === 'conflict' || live(j.status)) && !T.closed.has(j.id) && !(M[j.id] && M[j.id].arch));
    const cur = jobOf(T.job) || (FL.detail[T.job]?.id && FL.detail[T.job]); if (cur && !list.includes(cur)) list.push(cur);
    const tabs = list.map((j) => {
      const dot = live(j.status) ? (j.status === 'queued' ? 'queue' : 'run') : PILL[j.status] === 'pos' ? 'ok' : PILL[j.status] === 'bad' ? 'bad' : 'wait';
      const mark = UX.waiting(j.status) ? needIc : `<span class="lp-dot ${dot}"></span>`;
      const t = String(UX.showTitle(j.id, j.title ?? '', M));
      return `<div class="lp-tab${UX.waiting(j.status) ? ' need' : ''}" role="tab" aria-selected="${j.id === T.job}"><button data-lp-job="${esc(j.id)}" title="${esc(t)} · ${esc(stName(j.status))}">${mark}${esc(t.length > 18 ? t.slice(0, 18) + '…' : t)}</button><button class="x" data-lpt="close" data-id="${esc(j.id)}" aria-label="关闭标签">${I.x}</button></div>`;
    }).join('');
    // 末尾：恢复刚关的（#6）、N 待处理（#7，当前就是唯一一张时不显示）
    const back = reopenable();
    const waitN = jobs().filter((j) => UX.waiting(j.status)).length, next = UX.nextWaiting(jobs(), T.job);
    return tabs + (back ? `<button class="lp-tabx" data-lpt="reopen" title="重新打开刚关掉的标签（Ctrl+Shift+T）">${I.undo}<span>刚关的</span></button>` : '')
      + (next ? `<button class="lp-tabx lp-waitn" data-lpt="next-wait" title="跳到下一张等你处理的单">${needIc}<span>${waitN} 待处理</span></button>` : '');
  }
  // 刚关掉、记录还在的标签（倒序）
  function reopenable() {
    T.closedStack = T.closedStack.filter((id) => T.closed.has(id) && jobOf(id));
    return T.closedStack[T.closedStack.length - 1] || '';
  }
  function reopen() {
    const id = reopenable(); if (!id) return toast('没有刚关掉的标签');
    T.closedStack.pop(); T.closed.delete(id); open(id);
  }
  // 关标签（#6）：在跑的单问一句「后台继续跑 / 停止并关闭」；等你处理的、已结束的直接关
  async function closeTab(id) {
    const j = jobOf(id), s = (FL.detail[id] && FL.detail[id].status) || (j && j.status) || '';
    if (live(s) && !UX.waiting(s)) {
      const v = await ask('关掉这个标签？', { text: `「${(j && j.title) || id}」还在做。`, ok: '关闭标签', cancel: '先不关',
        fields: [{ name: 'how', label: '这一单', value: 'keep', options: [['keep', '后台继续跑（只关标签）'], ['stop', '停止任务并关闭']] }] });
      if (!v) return;
      if (v.how === 'stop') {
        try { await vps('/flow/action', { method: 'POST', body: { id, action: 'cancel' } }); toast('已停止：' + ((j && j.title) || id), 'ok'); loadFlow(); }
        catch (x) { return toast(friendlyErr(x), 'err'); }
      }
    }
    T.closed.add(id); T.closedStack.push(id);
    if (id !== T.job) return paint();
    const next = jobs().find((x) => (x.status === 'awaiting' || live(x.status)) && !T.closed.has(x.id));
    return next ? open(next.id) : openNew();
  }
  const patchProblem = flPatchProblem;
  function patchNotice(d) {
    return `<div class="notice warn" role="status">改动没读完整。${esc(patchProblem(d))} <button class="btn sm" data-act="fl-refresh-job" data-id="${esc(d.id)}">重新读取</button></div>`;
  }
  function colHtml(id, j, d) {
    if (d?.loadError) {
      return `<div class="notice warn" role="status">单子 ${esc(id)} 没能更新，进展可能已过期。${esc(d.loadError)}
        <button type="button" class="btn sm" data-act="fl-refresh-job" data-id="${esc(id)}">重新读取</button></div>`
        + (d.id ? `<h1>${esc(d.title)}</h1><p class="lp-gap">${esc(d.prompt)}</p>${d.answer ? answerHtml(d.answer) : ''}` : '');
    }
    // 同一版列表可能已带模板或输出。详情仍优先，别把上轮或其他单的结果拼进来。
    const supplement = j && d?.id === j.id && d.upd === j.upd && (j.recipe || j.recipeRun || Array.isArray(j.outputs));
    const b = d?.id ? (supplement ? { ...j, ...d } : d) : j; if (!b) return UX.skel('task', '读取中…');
    const s = b.status, pill = PILL[s] || 'neu';
    const v = d && d.id ? jvVerdict(d, stName) : { head: stName(s), text: '' };
    const files = (d && d.fileList) || [];
    const vr = d && d.verifyResult;
    const checkingBase = s === 'preparing' && (b.verifyBaseAt || j?.verifyBaseAt);
    // 下方确实有确认按钮（本机开跑确认 / 敏感目录放行）才叫人往下看；还没读到时说在读，别让新手对着空白找
    const startUi = d && (d.start || b.sensitiveToolsBlock);
    const waitingForMe = s === 'awaiting-start' ? (startUi ? '等你允许开跑，请看下方的确认说明。' : '等你允许开跑：确认说明还在读取，稍等几秒；一直不出来就点「重新读取」。') :s === 'awaiting-impact' ? '等你确认会改到哪些地方，请看下方说明再决定。' : '';
    const videoJob = b.recipe || b.recipeRun || b.start?.recipe || b.concat || b.node === 'local-pc' && window.LPTemplates?.titled(b.title);
    const pace = b.pace || j?.pace || '', recent = typeof j?.progress === 'string' ? j.progress : typeof b.progress === 'string' ? b.progress : '';
    const progress = videoJob && /local-pc|ffmpeg|ffprobe|spec|recipe/i.test(recent) ? '' : recent;
    const line = waitingForMe || (live(s) ? esc(progress || '还在做，结论出来后写在这里。')
      : `${v.from === 'answer' ? '<span class="muted">执行者说：</span>' : ''}${esc(v.text || '')}`);
    const top = [];
    if (j && j.offPeakAt && typeof flOffPeak === 'function') top.push(`<span class="muted" title="闲时单避开高峰价">已排到 ${esc(flOffPeak(j.offPeakAt))}（低谷价）</span>`);
    if (j && (j.held || j.offPeakAt) && pCan('POST', '/flow/action', 'urgent')) top.push(`<button class="btn sm" data-act="fl-do" data-a="urgent" data-id="${esc(id)}">现在就跑</button>`);
    if (live(s) && s !== 'awaiting-impact' && !b.cancelRequested && !j?.cancelRequested && pCan('POST', '/flow/action', 'cancel')) top.push(`<button class="btn sm" data-act="fl-do" data-a="cancel" data-id="${esc(id)}">取消</button>`);
    // 交棒（第 8 批）：在跑的放顶上（先收手再交），结束了的放底下那排
    const handoff = typeof flCanHandoff === 'function' && flCanHandoff(b) && pCan('POST', '/flow/action', 'handoff') ? `<button class="btn sm" data-act="fl-handoff" data-id="${esc(id)}" title="换一家或换个模型接着做">交棒</button>` : '';
    if (handoff && live(s)) top.push(handoff);
    const marks = typeof flMilestones === 'function' ? flMilestones(b) : [];
    const shown = nameOf(id, b.title || ''), renamed = shown !== (b.title || '');
    const infoOn = T.ws && T.tab === 'info';
    // 定时任务图标（AX 批 A2）：只有这一单真由定时任务创建才显示，彩色表状态；没关联就什么都不放
    const sm = b.sched && window.lpSched && lpSched.get ? UX.schedMark(lpSched.get(b.sched), lpSched.bjWhen) : null;
    const schedIc = sm ? `<button type="button" class="lp-schedmark ${sm.tone}" data-lp-schedgo="${esc(b.sched)}" title="${esc(sm.tip)}" aria-label="${esc(sm.tip)}">${I.clock}</button>` : '';
    // 节点上的单都显示登记名（大文件夹里自动认出的子项目内部编号是 proj.3-968f，新手看不懂；N2 ⑦ 走查）
    const label = b.node && b.node !== 'vps' && b.project ? FL.nodes?.find(n => n.name === b.node)?.projects?.find(p => p.id === b.project)?.label : '';
    const cwd = label || (videoJob && b.node === 'local-pc' ? '这台电脑' : b.cwd || '');
    const direct = videoJob && !b.relayFor && !b.recipeRun?.handoff;
    let c = `<div class="lp-titlerow"><h1 title="${esc(renamed ? `${shown}\n原标题：${b.title || ''}` : shown)}">${meta()[id] && meta()[id].pin ? `<span class="lp-pinmark" title="已置顶">${I.pin}</span>` : ''}${esc(shown)}${schedIc}</h1>
      <div class="lp-meta"><span class="mono" title="${esc(cwd)}">${esc(short(cwd))}</span><span>${direct ? '视频模板' : esc(exName(b.executor)) + (b.model ? ' · ' + esc(String(b.model).split('/').pop()) : '')}</span>${!direct && j?.account ? '<span>账号 <span class="mono">' + esc(j.account) + '</span></span>' : ''}</div>
      <div class="lp-top-acts">${top.join('')}${titleBtns(infoOn)}</div></div>
      <div class="lp-sub"><span class="mono">${esc(id)}</span><span>${b.mode === 'write' ? '可改文件' : '只读'}</span><span>${esc(flAgo(b.createdAt))}${j && j.startedAt ? ' · ' + (j.endedAt ? esc(flDur(j)) : `<span class="lp-clock" data-t0="${Number(j.startedAt)}"></span>`) : ''}</span>${b.round > 1 ? `<span>第 ${b.round} 轮</span>` : ''}${marks.map((m) => `<span class="lp-mile">${esc(m)}</span>`).join('')}</div>`;
    // N1 ① 派给大文件夹自动分到的子项目：写明放在哪、为什么；放错了点「改」换一个重做（拆单的几单互链）
    if (b.place) {
      const sibs = (b.placeSplit || []).filter((x) => x !== id).map((x) => `<button class="btn ghost sm" data-lp-job="${esc(x)}">${esc(((jobOf(x) || {}).title || x).split(' · ').pop())}</button>`);
      const moveBtn = pCan('POST', '/flow/action', 'move') ? '<button class="btn ghost sm" data-lpt="place-move" title="放错了？换到这个文件夹里的另一个子项目重做">改</button>' : '';
      c += `<p class="lp-gap lp-place">已在『${esc(b.place.label || b.project || '')}』里处理（${esc(b.place.why || '')}）${moveBtn}${sibs.length ? ' · 同一句话拆出的另几单：' + sibs.join('') : ''}</p>`;
    }
    // N1 ③ 「拼起来 / 合并」自动接上的上一步：列出上游几单，点了跳过去
    if (b.chain && b.chain.ids) {
      const ups = b.chain.ids.slice(0, 8).map((x) => `<button class="btn ghost sm" data-lp-job="${esc(x)}">${esc(((jobOf(x) || {}).title || x).split(' · ').pop())}</button>`);
      c += `<p class="lp-gap lp-place">${esc(String(b.chain.why || '').replace(/（.*$/, ''))}：${ups.join('')}${b.chain.ids.length > 8 ? ` 等 ${b.chain.ids.length} 单` : ''}</p>`;
    }
    // N1 ② 视频文件夹：输出在 输出/<单号>/；不满意点「恢复原样」= 撤回小文件改动 + 删掉这一单的输出（原片跑的时候只读，没动）
    c += window.LPShots?.render(b) ?? window.LPMedia?.receipt(b) ?? '';
    if (b.outputs !== undefined || b.outputList) {
      const list = b.outputList || (Array.isArray(b.outputs) ? b.outputs : []), count = typeof b.outputs === 'number' ? b.outputs : list.length;
      const media = window.LPMedia?.job(b, list), other = media?.other || list;
      const rows = b.outputsDropped ? '' : other.slice(0, 6).map((o) => `<li><span class="mono">${esc(o.path)}</span> <span class="muted small">${esc(UX.byteText(o.size))}</span></li>`).join('') + (other.length > 6 ? `<li class="muted small">还有 ${other.length - 6} 个</li>` : '');
      // N2 ⑦ 走查：做完了却一个文件都没出（坏片交给 AI 也做不了）不能写「还没有文件」像还在等；空的 输出/<单号>/ 节点已删，不再指过去；也没东西可恢复
      const over = ['done', 'applied', 'failed', 'cancelled', 'rejected', 'conflict'].includes(b.status), changed = Boolean(b.patch) || Number(Array.isArray(b.files) ? b.files.length : b.files) > 0;
      const empty = !count && over;
      const canRestore = !b.outputsDropped && !(empty && !changed) && pCan('POST', '/flow/action', 'restore');
      const restoreSlide = canRestore && pNarrow() && window.lpPhone?.slideHtml
        ? lpPhone.slideHtml({ label: '恢复原样', act: 'lpt:restore', id, tone: 'danger', compact: true, title: '撤回这一单改的脚本、字幕等小文件，并删掉它的输出文件夹；原片没动过' })
        : '';
      const restoreBtn = b.outputsDropped ? ' · 已恢复原样，输出已删'
        : !canRestore || restoreSlide ? ''
        : '<button class="btn ghost sm" data-lpt="restore" title="撤回这一单改的脚本、字幕等小文件，并删掉它的输出文件夹；原片没动过">不满意，恢复原样</button>';
      c += `<div class="lp-gap lp-outs"><p>${empty ? '这一单没有出片，原因看下面的说明' : `输出在 <span class="mono">输出/${esc(id)}/</span>（${count ? count + ' 个文件' : '还没有文件'}）`}${media?.folder || ''}${restoreBtn}</p>${restoreSlide}${media?.html || ''}${rows ? `<ul>${rows}</ul>` : ''}${b.mediaChanged ? `<p class="lp-outs-warn">注意：跑完核对发现原片被动过（${esc(b.mediaChanged.slice(0, 3).join('、'))}${b.mediaChanged.length > 3 ? ' 等' : ''}），这一单不会自动合入，请先看一下。</p>` : ''}
        ${media?.next || ''}</div>`;
    }
    // 交棒前后两单互链
    const hand = [b.handedFrom && `<button class="btn ghost sm" data-lp-job="${esc(b.handedFrom)}">← 接手自 ${esc((jobOf(b.handedFrom) || {}).executor ? exName(jobOf(b.handedFrom).executor) : b.handedFrom)}</button>`,
      b.handedTo && `<button class="btn ghost sm" data-lp-job="${esc(b.handedTo)}">已交棒给 ${esc((jobOf(b.handedTo) || {}).executor ? exName(jobOf(b.handedTo).executor) : b.handedTo)} →</button>`].filter(Boolean);
    if (hand.length) c += `<p class="lp-gap lp-hand">${hand.join('')}</p>`;
    // 结论（状态 + 一句话）：排在你说的和过程记录后面、回答前面；读取中时紧跟标题
    const shownConcat = b.concat?.message && window.LPMedia && b.answer === b.concat.message;
    const fin = shownConcat && s === 'done' ? '' : `<div class="lp-finding"><span class="lp-pill ${pill}">${esc(v.head)}</span> ${line}</div>`;
    if (!d || !d.id) return c + fin + (d && d.error ? `<p class="muted lp-gap">${esc(d.error)}</p>` : UX.skel('task', '读取中…'));
    // 前几轮：顺着 parent 往回找，一轮一行，点了跳过去
    const chain = []; let p = j && j.parent;
    while (p && chain.length < 10) { const x = jobOf(p); chain.unshift(x ? x : { id: p, title: p, status: '' }); p = x && x.parent; }
    if (chain.length) c += `<div class="lp-chain">${chain.map((x, i) => `<button class="lp-round" data-lp-job="${esc(x.id)}"><span class="muted">第 ${i + 1} 轮</span><span class="t">${esc(x.title ?? '')}</span><span class="muted">${esc(x.status ? stName(x.status) : '记录已删')}</span></button>`).join('')}</div>`;
    const steps = jvSteps(d.log);
    const prompt = String(d.prompt || '');
    c += `<div class="lp-ask lp-msg" tabindex="-1"><div class="who">你 · ${esc(flAgo(d.createdAt || b.createdAt))}</div>${prompt.length > 700 ? `<details data-k="prompt"><summary>${esc(prompt.slice(0, 300))}…（展开全文）</summary>${esc(prompt)}</details>` : esc(prompt)}${msgActs('p:' + id, prompt, { edit: '改了再派' })}</div>`;
    c += `<details class="lp-proc" data-k="proc"><summary>${esc(jvProcess(d) || '过程记录')}</summary>${steps.length ? `<ol>${steps.map((x) => `<li><span class="mono">${esc(x.t)}</span><span>${esc(x.x)}</span></li>`).join('')}</ol>` : '<p class="muted">还没有过程记录</p>'}</details>`;
    if (typeof jvTraceHtml === 'function') c += jvTraceHtml(d, esc);
    if (d.taint) c += `<p class="small muted">来源：外部${d.taint.why ? '（' + esc(d.taint.why) + '）' : ''}</p>`;
    if (d.start && typeof nodeStartHtml === 'function') {
      c += nodeStartHtml(d);
      if (pInPhone() && !pCan('POST', '/api/local-node')) c += '<p class="lp-phone-block">首次允许开跑要在电脑上确认</p>';
    }
    if (d.error && String(d.error).trim() && v.from !== 'error') c += `<div class="notice warn">${esc(d.error)}</div>`;
    if (d.verifyBaseSkipped || j?.verifyBaseSkipped) c += '<div class="notice warn">起点验收超时，已跳过，以轮末验收为准</div>';
    c += fin;
    if (d.answer && !shownConcat) c += `<div class="lp-answer lp-msg">${answerHtml(d.answer)}${msgActs('a:' + id, d.answer, { quote: true })}</div>`;
    // 运行状态行（UX-C ④ D）：最近一步 · 用时（每秒走，clocks() 填）· token
    if (live(s) && !waitingForMe) {
      const tk = UX.tokSum(d.tok), t0 = (j && j.startedAt) || b.startedAt || 0;
      const liveText = s === 'queued' ? pace || '排队等开跑' : videoJob || !progress ? pace || '正在处理…' : '正在做 ' + progress;
      // 模板平时显示百分比，起点验收和中止时也要让人看清正在等什么。
      const showStage = !videoJob || b.cancelRequested || j?.cancelRequested || checkingBase;
      if (s !== 'queued' && showStage) c += `<div class="lp-status lp-status-act"><span class="lp-spin" aria-hidden="true"></span>${UX.actCard({ ...b, ...(j || {}), status: s, startedAt: t0 }, { esc, exName })}${tk ? `<span class="lp-act-tok">${UX.kTok(tk)} tokens</span>` : ''}</div>`;
      else c += `<div class="lp-status" role="status"><span class="lp-spin" aria-hidden="true"></span><span class="t">${esc(liveText)}</span>${pace && liveText !== pace ? `<span>${esc(pace)}</span>` : ''}${t0 ? `<span class="lp-clock" data-t0="${t0}" data-pre="用时 "></span>` : ''}${tk ? `<span>${UX.kTok(tk)} tokens</span>` : ''}</div>`;
    } else if (d.answer || files.length) {
      // 完成印章（UX-B #10）：用时 · 花费 · 改了几个文件
      const st = UX.stampText({ ms: b.execMs || (b.endedAt && b.startedAt ? b.endedAt - b.startedAt : 0), cost: d.cost, cur: d.costCur, files: files.length });
      if (st) c += `<p class="lp-stamp">${esc(st)}</p>`;
    }
    if (typeof flRedDetail === 'function') c += flRedDetail(d);
    const pb = pBlock(d) || pBlock(j);
    if (s === 'awaiting-impact') {
      const impActs = [];
      if (pb) impActs.push(`<span class="note lp-phone-block">到电脑上处理：${esc(pb)}</span>`);
      else if (pCan('POST', '/flow/action', 'impact-approve')) {
        if (!pNarrow()) impActs.push(`<button class="btn sm" data-act="fl-do" data-a="impact-approve" data-id="${esc(id)}" data-sha256="${esc(d.impactSha256 || '')}" ${!d.impact ? 'disabled' : ''}>同意，开始改</button>`);
      } else impActs.push('<span class="note lp-phone-block">这一步要到电脑上做</span>');
      if (pCan('POST', '/flow/action', 'impact-rewrite')) impActs.push(`<button class="btn sm" data-act="fl-do" data-a="impact-rewrite" data-id="${esc(id)}" data-sha256="${esc(d.impactSha256 || '')}" ${!d.impact ? 'disabled' : ''}>打回重写</button>`);
      if (pCan('POST', '/flow/action', 'impact-cancel')) impActs.push(`<button class="btn sm" data-act="fl-do" data-a="impact-cancel" data-id="${esc(id)}" data-sha256="${esc(d.impactSha256 || '')}">不做了</button>`);
      c += `<div class="lp-decide"><div class="acts">${impActs.join('')}</div></div>`;
    }
    // 敏感目录里有个人仓库的插件：这一单停着等你点「这次允许」（只放行这一单）
    const stb = b.sensitiveToolsBlock;
    if (s === 'awaiting-start' && stb) {
      const stbAct = pb ? `<span class="note lp-phone-block">到电脑上处理：${esc(pb)}</span>`
        : pCan('POST', '/flow/action', 'allow-sensitive-tools')
          ? (pNarrow() ? '<span class="note">在底部操作栏右滑确认</span>' : `<button class="btn sm primary" data-act="fl-do" data-a="allow-sensitive-tools" data-id="${esc(id)}">这次允许</button>`)
          : '<span class="note lp-phone-block">这一步要到电脑上做</span>';
      c += `<div class="lp-decide"><div class="verify"><span class="badge warn">这个目录标了敏感</span><span class="muted">个人仓库的插件默认不带进敏感目录${(stb.plugins || []).length ? '：' + esc(stb.plugins.join('、')) : '。'}</span></div><div class="acts">${stbAct}</div></div>`;
    }
    // 改动卡片：文件数、验收 / 预审 / 风险、批准
    const chips = [];
    if (d.verify && !checkingBase) {
      if (s === 'verifying') chips.push(`<span class="badge">正在做轮末验收 <code>${esc(d.verify)}</code></span>`);
      else if (!vr) chips.push(`<span class="badge">轮末验收 <code>${esc(d.verify)}</code> 还没跑</span>`);
      else chips.push(vr.code === 0 ? `<span class="badge ok">${I.check}自动检查通过</span><code class="lp-cmd">${esc(d.verify)}</code>` : `<span class="badge off">自动检查没过（退出码 ${esc(vr.code)}），点上面「检查」看哪里报错</span><code class="lp-cmd">${esc(d.verify)}</code>`);
    }
    // N1 ④ 找不到测试：标「未自动检查」，不算风险项；留着冲突标记才算
    if (!d.verify) { const hint = flUnchecked(d); if (hint) chips.push(hint); }
    if (d.verifyAuto && d.verify) chips.push(`<span class="small muted">自动认出：${esc(d.verifyAuto)}</span>`);
    if (d.review) chips.push(d.review.dropped ? '<span class="badge">预审没做成</span>' : !d.review.verdict ? '<span class="badge warn">预审中</span>' : `<span class="badge ${d.review.verdict === '通过' ? 'ok' : 'off'}" title="${esc(d.review.summary || '')}">预审${esc(d.review.verdict)}</span>`);
    const badge = flRiskBadge(d);
    if (badge) chips.push(badge);
    const acts = [], patchError = patchProblem(d);
    if (patchError) c += patchNotice(d);
    if (s === 'awaiting' || s === 'conflict') {
      if (d.hardBlock) acts.push('<span class="note">这份改动触发了保护规则，不能批准。请看上面的原因，联系项目负责人。</span>');
      else if (pb) acts.push(`<span class="note lp-phone-block">到电脑上处理：${esc(pb)}</span>`);
      else if (!patchError && d.windowCanApprove !== false) {
        if (pCan('POST', '/flow/action', 'approve')) {
          if (!pNarrow()) {
            acts.push(`<button class="btn primary sm" data-act="fl-do" data-a="approve" data-id="${esc(id)}" data-sha256="${esc(d.sha256)}">批准并合并</button>`);
            if (d.git && d.files && !pInPhone()) acts.push(`<button class="btn sm" data-act="fl-appc" data-id="${esc(id)}" data-sha256="${esc(d.sha256)}">合并并提交</button>`);
          } else if (d.git && d.files && !pInPhone() && window.lpPhone?.slideHtml) {
            acts.push(lpPhone.slideHtml({ label: '合并并提交', act: 'fl-appc', id, sha256: d.sha256, compact: true }));
          }
        } else {
          acts.push('<span class="note lp-phone-block">这一步要到电脑上做</span>');
        }
      }
      if (pCan('POST', '/flow/action', 'reject')) acts.push(`<button class="btn sm" data-act="fl-do" data-a="reject" data-id="${esc(id)}">拒绝</button>`);
      if (!d.hardBlock && !pb && !patchError && pCan('POST', '/flow/action', 'approve')) acts.push(`<span class="note">${d.windowCanApprove === false ? '流程还没走到批准这一步' : pNarrow() ? '在底部操作栏右滑批准，批准前项目目录不会变' : '批准前项目目录不会变'}</span>`);
    }
    if (typeof flPraiseBtn === 'function') { const pr = flPraiseBtn(d, id); if (pr) acts.push(pr); }
    const chg = jvChange(files);
    const rk = UX.jobRiskLevel ? UX.jobRiskLevel(d) : null;
    const riskLine = rk ? `<p class="lp-risk-line lp-risk-${rk.level}"><span class="lp-risk-tag">${esc(rk.label)}</span><span>${esc(rk.text)}</span></p>` : '';
    // 改动卡片（点了开合右侧面板）+ 回复末尾的批准条（验收 / 预审 / 风险、批准、拒绝）
    if (files.length) c += `<div class="lp-change">
        <button class="lp-art" data-lpt="ws" aria-expanded="${T.ws}"><span class="ic">${I.file}</span><span class="w"><b>改了 ${chg.n} 个文件</b><small>${files.map((f) => esc(String(f.path || '').split('/').pop())).join('、')} · <span class="mono lp-add">+${chg.add}</span> <span class="mono lp-del">−${chg.del}</span></small></span><span class="go">${T.ws ? '收起改动' : '看改动'}</span></button>
        <div class="lp-decide">${riskLine}${chips.length ? `<div class="verify">${chips.join('')}${vr && vr.base && vr.base.code && vr.base.n ? `<span class="muted">起点就挂 ${esc(vr.base.n)} 条</span>` : ''}</div>` : ''}
        ${d.risk && d.risk.length ? `<p class="risk">${d.risk.map(flRisk).join('；')}</p>` : ''}
        ${d.previewCut ? '<p class="notice warn">改动太长，右边只显示了一部分，请看完整改动后再批准。</p>' : ''}
        ${acts.length ? `<div class="acts">${acts.join('')}</div>` : ''}</div>
      </div>`;
    else if (chips.length || acts.length) c += `<div class="lp-decide"><div class="verify">${chips.join('')}</div>${acts.length ? `<div class="acts">${acts.join('')}</div>` : ''}</div>`;
    if (d && d.id && !patchError && !files.length && !live(s) && !['awaiting', 'conflict'].includes(s) && b.outputs === undefined) {
      c += `<div class="lp-empty-card"><p class="lp-empty">这一单没有改任何文件。</p>${T.ackEmpty?.has(id) ? '' : `<button type="button" class="btn sm" data-lpt="ack-empty" data-id="${esc(id)}">知道了</button>`}</div>`;
    }
    if (typeof flCommitHtml === 'function') c += flCommitHtml(d, id) + flRevertHtml(d, id);
    // 有人接着这一单派了新的：指过去
    const kids = jobs().filter((x) => x.parent === id);
    if (kids.length) c += `<p class="lp-gap">${kids.map((x) => `<button class="btn ghost sm" data-lp-job="${esc(x.id)}">接着派的：${esc(x.title)} · ${esc(stName(x.status))} →</button>`).join('')}</p>`;
    if (!live(s)) {
      const m2 = [
        pCan('POST', '/flow/action', 'retry') ? `<button class="btn sm" data-act="fl-retry" data-id="${esc(id)}">重做</button>` : '',
        handoff,
        pCan('POST', '/flow/jobs') ? '<button class="btn sm" data-lpt="again">改了再派</button>' : '',
        // 低频操作收进「更多」（去盒化批）：按钮本身、data-* 和确认流程不变；标题栏 ⋯ 菜单的「删除记录」照样能找到它来点
        pCan('POST', '/flow/action', 'delete') ? `<details class="lp-more2-x" data-k="more2"><summary class="btn sm" title="更多操作">更多</summary><button class="btn sm jv-quiet" data-act="fl-do" data-a="delete" data-id="${esc(id)}">删除记录</button></details>` : '',
      ].filter(Boolean);
      if (m2.length) c += `<div class="row lp-more2">${m2.join('')}</div>`;
    }
    return c;
  }
  // 执行者回复：空行分段，`代码` 标出来；不当 HTML 解析
  function answerHtml(text) {
    return UX.linkPaths(String(text).trim().split(/\n{2,}/).map((p) => `<p>${esc(p).replace(/`([^`\n]+)`/g, '<code>$1</code>')}</p>`).join(''));
  }
  function wsHtml(id, d) {
    const files = d.fileList || [], vr = d.verifyResult, chg = jvChange(files), on = (t) => `aria-selected="${T.tab === t}"`;
    // 没改动的单点开了改动 / 文件页：空状态（F）
    const empty = !files.length && T.emp === id && (T.tab === 'diff' || T.tab === 'file');
    if (T.tab === 'file' && !pvFiles(d).length && !empty) T.tab = 'diff'; // 换到没有可看文件的单
    if (T.tab === 'diff' && !files.length && !empty) T.tab = 'info';
    if (T.tab === 'ask' && !chatOn()) T.tab = 'info';
    if (T.ffJob !== id) { T.ffJob = id; T.ff = ''; }
    let body = '';
    if (T.tab === 'ask') {
      body = '<div class="lp-sdc" id="lp-sdc"></div>'; // 里面由 sideMount 搭，输入框不跟着整块重画
    } else if (T.tab === 'info') {
      body = `<div class="lp-wsbody lp-info">${jobInfoHtml(id, d)}</div>`;
    } else if (empty && patchProblem(d)) {
      body = patchNotice(d);
    } else if (empty) {
      const run = live(d.status);
      body = `<div class="lp-wsbody lp-wsempty"><b>${run ? '还没有改动' : '这一单没有改动'}</b>
        <p class="muted">${run ? '它还在做，改了文件这里会跟着出来。' : d.mode === 'write' ? '它没有改任何文件：可能只是回答了问题，或者没做成。' : '这是只读的单，不会改文件。'}</p>
        <p><button class="btn sm" data-lpt="tab" data-v="log">看日志</button> <button class="btn sm" data-lpt="tab" data-v="info">看概况</button></p></div>`;
    } else if (T.tab === 'diff') {
      body = `<div class="lp-fbar"><span>${chg.n} 个文件</span><span class="mono"><span class="lp-add">+${chg.add}</span> <span class="lp-del">−${chg.del}</span></span>
        ${files.length > 1 ? `<input type="search" class="lp-ff" id="lp-ff" value="${esc(T.ff)}" placeholder="筛选文件" aria-label="筛选改动的文件：空格分开多个词" autocomplete="off" spellcheck="false">` : '<span class="lp-fsp"></span>'}${undoHtml(id, d)}</div>
        ${ftreeHtml(id, d)}
        ${flNoteBar(id, d)}${flDiffBlock(d, id, d.mode === 'write' && !live(d.status), 'lp-diff')}`;
    } else if (T.tab === 'file' && pvFiles(d).length) {
      const L = pvFiles(d), cur = pvPick(id, d), can = pvCan(cur), md = pvMode(id, cur), v = view();
      const E = T.edit && T.edit.k === pvKey(id, cur) ? T.edit : null;
      const canEd = d.fileEdit && EDIT_RE.test(cur) && !(d.revertedFiles || []).includes(cur) && pCan('POST', '/flow/file-edit');
      const ed = !canEd ? '' : E ? `<button type="button" class="btn sm primary" data-lpt="pv-save" title="Ctrl+S"${E.saving ? ' disabled' : ''}>${E.saving ? '保存中…' : '保存'}</button><button type="button" class="btn sm ghost" data-lpt="pv-cancel" title="Esc">取消</button>`
        : d.fileEdit === 'old' ? '<button type="button" class="btn sm ghost" data-lpt="pv-old" aria-disabled="true" title="这台电脑上的回环版本太旧，更新后才能微调">编辑</button>'
        : '<button type="button" class="btn sm ghost" data-lpt="pv-edit" title="直接改项目里的这个文件（改完不会自动提交）">编辑</button>';
      const seg = E ? '' : can === 'both' ? `<span class="lp-seg" role="group" aria-label="怎么看这个文件"><button type="button" data-lpt="pv-mode" data-v="view" aria-pressed="${md === 'view'}">预览</button><button type="button" data-lpt="pv-mode" data-v="code" aria-pressed="${md === 'code'}">代码</button></span>` : '';
      body = `<div class="lp-pvbar">${L.length > 1 ? `<div class="lp-pvfiles" role="tablist" aria-label="看哪个文件">${L.map((f) => `<button class="lp-pvf mono" role="tab" data-lpt="pv-file" data-path="${esc(f.path)}" aria-selected="${f.path === cur}" title="${esc(f.path)}">${esc(f.path.split('/').pop())}</button>`).join('')}</div>` : `<span class="mono lp-pvone" title="${esc(cur)}">${esc(cur)}</span>`}<span class="lp-pvnote" id="lp-pv-note" role="status"></span>${seg}${ed}${E ? '' : `<button type="button" class="btn sm ghost lp-pvd" data-lpt="f-diff" data-path="${esc(cur)}" title="跳到这个文件的改动">看改动</button>`}</div>
        <div class="lp-pv" id="lp-pv" data-job="${esc(id)}" data-path="${esc(cur)}" data-mode="${md}" data-v="${wrapOn() ? 'w' : ''}${v.guides ? 'g' : ''}"></div>`;
    } else if (T.tab === 'bg') {
      body = bgHtml(id);
    } else if (T.tab === 'verify') {
      body = `<div class="lp-wsbody">${d.verify ? `<p><code>${esc(d.verify)}</code> · ${!vr ? '还没跑' : vr.code === 0 ? '通过' : '没过，退出码 ' + esc(vr.code)}</p>${vr ? `<pre class="fl-pre">${esc(vr.out || '')}</pre>` : ''}` : '<p class="muted">这一单没有自动检查：项目里没找到常见的测试入口（npm test、pytest 这类），只查了改动里有没有留下冲突标记。想加的话在「设置 → 这台电脑」里给这个文件夹填一条检查命令。</p>'}
        ${vr?.code && d.similar?.length ? jvRootCauses(d.similar, esc) : ''}
        ${d.sha256 ? `<p class="small muted">完整改动的指纹（SHA-256）<br><code>${esc(d.sha256)}</code></p>` : ''}</div>`;
    } else {
      const steps = jvSteps(d.log);
      body = `<div class="lp-wsbody">${steps.length ? `<ol class="lp-steps">${steps.map((x) => `<li><span class="mono">${esc(x.t)}</span><span>${esc(x.x)}</span></li>`).join('')}</ol>` : '<p class="muted">还没有过程记录</p>'}
        ${d.pick && d.pick.why ? `<p class="small muted">模型：${esc(d.model || '这家的默认')}${d.effort ? ' · ' + esc(d.effort) : ''}（${d.pick.auto ? '自动：' : ''}${esc(d.pick.why)}）</p>` : ''}</div>`;
    }
    const pvTab = pvFiles(d).length || (empty && T.tab === 'file') ? `<button class="lp-tab1" role="tab" data-lpt="tab" data-v="file" ${on('file')}>文件</button>` : '';
    const diffTab = files.length || (empty && T.tab === 'diff') ? `<button class="lp-tab1" role="tab" data-lpt="tab" data-v="diff" ${on('diff')}>改动</button>` : '';
    const bgTab = T.tab === 'bg' ? `<button class="lp-tab1" role="tab" data-lpt="tab" data-v="bg" ${on('bg')}>后台任务</button>` : ''; // 只从「+」进，选中时才占一格
    return `<div class="lp-wsbar"><div class="lp-wstabs" role="tablist" aria-label="改动区">${diffTab}${pvTab}<button class="lp-tab1" role="tab" data-lpt="tab" data-v="verify" ${on('verify')}>验收</button><button class="lp-tab1" role="tab" data-lpt="tab" data-v="log" ${on('log')}>日志</button><button class="lp-tab1" role="tab" data-lpt="tab" data-v="info" ${on('info')}>概况</button>${chatOn() ? `<button class="lp-tab1" role="tab" data-lpt="tab" data-v="ask" ${on('ask')} title="在这里和主控聊这一单，自动带上它的情况">问主控</button>` : ''}${bgTab}</div>
      <span class="lp-wsacts"><button type="button" class="lp-ib" id="lp-am" data-lpt="pk" data-v="add" aria-haspopup="menu" aria-expanded="${PK.open === 'add'}" aria-label="在右栏打开" title="在右栏打开：改动、文件、后台任务…">${I.plus}</button><button type="button" class="lp-ib" id="lp-vm" data-lpt="pk" data-v="view" aria-haspopup="menu" aria-expanded="${PK.open === 'view'}" aria-label="视图设置" title="视图设置：转到文件、文件树、换行、缩进参考线">${I.dots}</button><button class="lp-ib" data-lpt="ws" aria-label="收起右侧面板" title="收起右侧面板（Esc）">${I.x}</button></span></div>${body}`;
  }
  // ---- UX-C ⑤：文件树 / 筛选 / 撤销入口 / 后台任务（验收 docs/acceptance/loop-ux-c5.md） ----
  const view = () => UX.viewGet();
  const wrapOn = () => { const w = flDiffPref().wrap; return w ? w === 'wrap' : true; }; // 和改动工具条的「自动换行」是同一个设置
  const fnum = (f) => (f.bin ? '二进制' : `<span class="lp-add">+${f.add || 0}</span> <span class="lp-del">−${f.del || 0}</span>`);
  function ftreeHtml(id, d) {
    const all = d.fileList || [], seen = flSeenSet(id, flParse(d.patch || '')), q = T.ff.trim(), files = UX.fileFilter(all, q), tree = view().tree && !q;
    // ② 已合并的单：每个文件能单独撤（会先确认），撤过的标「已撤销」
    const undone = new Set(d.revertedFiles || []), canUndo = d.revertFile && !d.reverted && !d.reverting && d.status === 'applied' && pCan('POST', '/flow/action', 'revert');
    const fileUndo = (f) => (undone.has(f.path) || d.reverted ? '<span class="lp-fr">已撤销</span>'
      : canUndo ? `<button type="button" class="lp-fo" data-act="fl-revert-file" data-id="${esc(id)}" data-f="${esc(f.path)}" title="只撤这个文件（会先确认）" aria-label="撤销 ${esc(f.path)}">${I.undo}</button>` : '');
    // 文件行：点了跳到改动；右边「看全文」（删掉的没有）、「撤销」和「已看」
    const row = (f, label, depth) => `<span class="lp-fw${seen.has(f.path) ? ' seen' : ''}${undone.has(f.path) ? ' undone' : ''}"${tree ? ` style="--d:${depth}"` : ''}><button class="lp-file" data-lp-file="${esc(f.path)}" title="${esc(f.path)}：跳到这个文件的改动"><span class="mono"><b class="fl-st ${esc(f.st)}">${esc(f.st)}</b> ${f.from && !tree ? esc(f.from) + ' → ' : ''}${esc(label)}</span><span class="mono">${fnum(f)}</span></button>${f.st !== 'D' ? `<button type="button" class="lp-fo" data-lpt="f-open" data-path="${esc(f.path)}" title="看全文" aria-label="看 ${esc(f.path)} 的全文">${I.doc}</button>` : ''}${fileUndo(f)}${flSeenBtn(id, f.path, seen.has(f.path))}</span>`;
    let inner;
    if (!files.length) inner = '<p class="lp-none">没有对得上的文件</p>';
    else if (!tree) inner = files.map((f) => row(f, f.path, 0)).join('');
    else {
      const shut = (dir) => T.fold.has(id + '\n' + dir);
      inner = UX.fileTree(files).filter((r) => !r.up.some(shut)).map((r) => (r.file ? row(r.file, r.label, r.depth)
        : `<button type="button" class="lp-td" data-lpt="f-dir" data-dir="${esc(r.dir)}" aria-expanded="${!shut(r.dir)}" style="--d:${r.depth}">${I.right}<span class="mono t">${esc(r.label)}</span><span class="mono m">${r.n} 个 · <span class="lp-add">+${r.add}</span> <span class="lp-del">−${r.del}</span></span></button>`)).join('');
    }
    return `<div class="lp-files${tree ? ' tree' : q ? ' flat' : ''}" id="lp-ftree">${inner}</div>`;
  }
  // 只换文件清单这一块（筛选框正在打字、点目录开合）：不动下面的补丁，焦点和滚动都不丢
  function treeRefresh() {
    const id = T.job, d = FL.detail[id], el = $id('lp-ftree'); if (!d || !el) return;
    el.outerHTML = ftreeHtml(id, d);
    T.html['lp-ws'] = wsHtml(id, d); // 和页面上的对齐，下一次 paint 不必整块重画
  }
  // 文件条右边的入口（B）：等你批准 / 有冲突 →「拒绝」；已合并没撤过 →「撤销」（整单，会先确认；按文件撤过的只撤剩下的）
  function undoHtml(id, d) {
    if (d.mode !== 'write') return '';
    if (UX.waiting(d.status) || d.status === 'conflict') return pCan('POST', '/flow/action', 'reject') ? `<button class="btn sm ghost lp-undo" data-act="fl-do" data-a="reject" data-id="${esc(id)}" title="不要这次改动：副本丢掉，项目目录不动">拒绝</button>` : '';
    if (d.status !== 'applied' || !d.files) return '';
    if (d.reverting) return '<span class="lp-undo muted">正在撤销</span>';
    if (d.reverted) return '<span class="lp-undo muted">已撤销</span>';
    if (!pCan('POST', '/flow/action', 'revert')) return '';
    const part = (d.revertedFiles || []).length;
    return `<button class="btn sm ghost lp-undo" data-act="fl-revert" data-id="${esc(id)}" title="${part ? `已撤 ${part} 个文件，把剩下的也撤回（会先确认）` : '把这一单合进项目的改动整单撤回（会先确认）'}">${I.undo}${part ? '撤销剩下的' : '撤销'}</button>`;
  }
  // 后台任务：别的在跑的单和等你处理的单
  const bgJobs = (id) => jobs().filter((x) => x.id !== id && (live(x.status) || UX.waiting(x.status) || x.status === 'conflict'));
  function bgHtml(id) {
    const L = bgJobs(id);
    if (!L.length) return '<div class="lp-wsbody lp-wsempty"><b>没有后台任务</b><p class="muted">现在没有别的单在跑，也没有在等你处理的。</p></div>';
    return `<div class="lp-wsbody lp-bg">${L.map((x) => {
      const need = UX.waiting(x.status) || x.status === 'conflict', t = nameOf(x.id, x.title);
      return `<button type="button" class="lp-bgrow" data-lp-job="${esc(x.id)}" title="${esc(t)}：点了过去"><span class="lp-dot ${need ? 'wait' : x.status === 'queued' ? 'queue' : 'run'}"></span><span class="t">${esc(t)}</span><span class="m">${esc(exName(x.executor))} · ${esc(stName(x.status))}</span>${!need && x.startedAt ? `<span class="lp-clock mono" data-t0="${x.startedAt}"></span>` : ''}</button>`;
    }).join('')}</div>`;
  }

  // ---- 概况（UX-C ④ C）：环境 / 用量 / 连接器；主控对话多一段章节 ----
  const infoRows = (rows) => `<dl class="lp-kv">${rows.filter((r) => r && r[1]).map(([k, v, mono, title]) => `<dt>${k}</dt><dd${mono ? ' class="mono"' : ''}${title ? ` title="${esc(title)}"` : ''}>${v}</dd>`).join('')}</dl>`;
  const infoSec = (name, html) => `<section class="lp-isec"><h3>${name}</h3>${html}</section>`;
  // token 分项：横条按比例分三段，下面写数
  function tokBar(tok) {
    const p = { in: Number(tok && tok.in) || 0, cached: Number(tok && tok.cached) || 0, out: Number(tok && tok.out) || 0 }, sum = p.in + p.cached + p.out;
    if (!sum) return '<p class="muted small">还没有 token 记录（订阅账号的单有的家不报）。</p>';
    const seg = (k, cls) => (p[k] ? `<i class="${cls}" style="width:${(p[k] / sum * 100).toFixed(1)}%"></i>` : '');
    return `<div class="lp-tbar" role="img" aria-label="输入 ${UX.kTok(p.in)}，缓存读 ${UX.kTok(p.cached)}，输出 ${UX.kTok(p.out)}">${seg('cached', 'c')}${seg('in', 'i')}${seg('out', 'o')}</div>
      <ul class="lp-tleg"><li><i class="c"></i>缓存读 <b class="mono">${UX.kTok(p.cached)}</b></li><li><i class="i"></i>输入 <b class="mono">${UX.kTok(p.in)}</b></li><li><i class="o"></i>输出 <b class="mono">${UX.kTok(p.out)}</b></li></ul>`;
  }
  const NO_CONN = '<p class="muted small">「技能与工具」页上线后，这里列出这一家装的插件和 Skills。</p>';
  function jobInfoHtml(id, d) {
    const j = jobOf(id) || {}, b = { ...j, ...d };
    const node = UX.jobSourceLabel ? UX.jobSourceLabel(b, FL.nodes, FL.st?.localExec) : (b.node === 'local-pc' ? '这台电脑' : b.node && b.node !== 'vps' ? b.node : '未记录');
    const env = infoRows([
      ['执行者', esc(exName(b.executor))],
      ['模型', esc(b.model ? UX.modelName(b.model) : '这家的默认') + (b.pick && b.pick.auto ? ' <span class="muted">（自动挑）</span>' : ''), false, b.pick && b.pick.why],
      ['思考强度', b.effort ? esc(UX.effName(b.effort)) : ''],
      ['账号', b.account ? esc(b.account) : '', true],
      ['机器', esc(node)],
      ['目录', esc(short(b.cwd || '')), true, b.cwd],
      ['权限', b.mode === 'write' ? '可改文件（先在副本里改）' : '只读'],
      ['git', b.git ? '是仓库' : b.cwd ? '不是仓库' : ''],
      ['会话', b.sid ? esc(String(b.sid).slice(0, 12)) + (String(b.sid).length > 12 ? '…' : '') : '', true, b.sid],
      ['单号', esc(id), true],
    ]);
    const ms = b.execMs || (b.endedAt && b.startedAt ? b.endedAt - b.startedAt : 0);
    const use = tokBar(d.tok) + infoRows([
      ['花费', d.cost > 0 ? esc(UX.usd(d.cost, d.costCur)) : d.tok ? '<span class="muted">订阅账号按额度算</span>' : ''],
      ['净用时', ms ? esc(UX.durText(ms)) : live(b.status) && b.startedAt ? `<span class="lp-clock" data-t0="${b.startedAt}"></span>` : ''],
      ['轮次', b.round > 1 ? `第 ${b.round} 轮` : ''],
    ]);
    return infoSec('环境', env) + infoSec('用量', use) + infoSec('连接器', NO_CONN);
  }
  function chatInfoHtml() {
    const env = infoRows([
      ['主控', esc(chatHost())],
      ['账号', C.slot ? esc(C.slot) : '', true],
      ['模型', C.model ? esc(fcModel(C.model)) : ''],
      ['项目', C.cwd ? esc(projName(C.cwd)) : '', false, C.cwd],
      ['权限', C.master === 'agy' ? '只读（读、搜项目文件）' : '能派单、批单；改文件走派出的单'],
      ['对话号', esc(C.id), true],
    ]);
    const r = ctxRing(C.ctx, C.ctxMax);
    const use = (r ? `<div class="lp-tbar" role="img" aria-label="${esc(r.title)}"><i class="${r.cls === 'ok' ? 'i' : r.cls}" style="width:${r.pct}%"></i></div><p class="small">${esc(r.title)}</p>` : '<p class="muted small">还没有上下文用量。</p>')
      + infoRows([['累计花费', C.cost > 0 ? esc(UX.usd(C.cost)) + ' <span class="muted">（订阅账号只作参考）</span>' : '']]);
    const conn = C.master === 'agy' ? '<ul class="lp-conn"><li>项目文件（只读）</li></ul>' : '<ul class="lp-conn"><li>工作流<small>派单、看进展、批准 / 拒绝</small></li></ul>';
    const ch = (meta()[C.id] || {}).ch || [];
    const chaps = ch.map((n) => C.msgs.find((m) => m.n === n)).filter(Boolean);
    const chap = chaps.length ? `<ol class="lp-chaps">${chaps.map((m) => `<li><button type="button" data-lpt="m-goto" data-n="${m.n}">${esc(String(m.text).replace(/\s+/g, ' ').slice(0, 40))}</button></li>`).join('')}</ol>`
      : '<p class="muted small">悬停一条消息点旗子，标成章节，这里就能一下跳过去。</p>';
    return `<div class="lp-wsbar"><b class="lp-wst">概况</b><button class="lp-ib" data-lpt="chat-info" aria-label="收起概况" title="收起概况">${I.x}</button></div>
      <div class="lp-wsbody lp-info">${infoSec('环境', env)}${infoSec('上下文', use)}${infoSec('连接器', conn + NO_CONN)}${infoSec('章节', chap)}</div>`;
  }
  // 标题行右侧：概况开关 + 「⋯」菜单（UX-C ④ A）
  const titleBtns = (infoOn) => `<button type="button" class="lp-ib lp-infob" data-lpt="${T.mode === 'chat' ? 'chat-info' : 'info'}" aria-pressed="${infoOn}" aria-label="概况" title="概况：环境、用量、连接器">${I.panel}</button>`
    + `<button type="button" class="lp-ib" data-lpt="pk" data-v="title" id="lp-tm" aria-haspopup="menu" aria-expanded="${PK.open === 'title'}" aria-label="更多操作" title="置顶、重命名、归档、删除">${I.dots}</button>`;
  // 运行中的用时：每秒填一次（不进 setHtml 的比较，免得整块重画）
  // 只在显示的数字变了时才写、窗口隐藏时不走（LPUX.tickClocks）；左栏任务列表的用时也在这里走
  function clocks() { UX.tickClocks(document); }
  setInterval(clocks, 1000);

  // ---- 预览（第 7 批 C9）：Markdown / 图片 / HTML；单子在跑时 2 秒带 since 热刷新，读到半截保留上一版 ----
  const PV_RE = /\.(md|markdown|html?|svg|png|jpe?g|gif|webp)$/i;
  // UX-C ⑤ C：页签改叫「文件」，凡是改过且没删的都能开；md / html / svg 有「预览 | 代码」（按文件记，默认预览），位图只预览，其余只看代码
  const PV = { pick: {}, cache: new Map(), timer: 0, key: '', busy: false, live: false, view: {}, mode: {}, top: null };
  const pvHtml = UX.createHtmlPreview ? UX.createHtmlPreview() : null;
  const CODE_MAX = 4000; // 代码视图最多画这么多行
  function pvFiles(d) { return ((d && d.fileList) || []).filter((f) => f.st !== 'D' && f.path); }
  function pvPick(id, d) { const L = pvFiles(d), p = PV.pick[id]; return L.some((f) => f.path === p) ? p : (L.find((f) => PV_RE.test(f.path)) || L[0] || {}).path || ''; }
  const pvKey = (id, p) => id + '\n' + p;
  const pvCan = (p) => (/\.(md|markdown|html?|svg)$/i.test(p) ? 'both' : PV_RE.test(p) ? 'view' : 'code');
  const pvMode = (id, p) => { const c = pvCan(p); return c === 'both' ? PV.mode[pvKey(id, p)] || 'view' : c; };
  function pvStop() { clearTimeout(PV.timer); PV.timer = 0; }
  function pvOff() { pvStop(); PV.key = ''; pvHtml?.stop(); }
  function pvMount(id, d) {
    const box = $id('lp-pv');
    const closed = !T.ws || Boolean($id('lp-wf')?.classList?.contains?.('closed'));
    if (!box || closed || T.tab !== 'file' || !d) { pvStop(); PV.key = ''; pvHtml?.stop(box); return; }
    const p = box.dataset.path, k = pvKey(id, p), c = PV.cache.get(k);
    if (T.edit && T.edit.k === k) { pvHtml?.stop(box); return pvEditMount(box, k); }
    if (c && box.dataset.sha !== c.sha256) pvRender(box, c);
    else if (!c && !box.childElementCount) { pvHtml?.stop(box); box.innerHTML = '<div class="lp-pvmsg">' + UX.skel('lines', '正在读取文件…') + '</div>'; }
    if (PV.key !== k) { // 换了文件：标签滚到看得见
      const tab = sec.querySelector('.lp-pvf[aria-selected="true"]'); if (tab) tab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      PV.key = k; pvStop(); pvFetch(id, p); return;
    }
    if (PV.live && !live(d.status) && !PV.busy) pvFetch(id, p); // 刚跑完：再拉一次最终版
  }
  async function pvFetch(id, p) {
    const k = pvKey(id, p), old = PV.cache.get(k);
    if (T.mode !== 'task' || T.job !== id || T.tab !== 'file' || PV.key !== k) return;
    pvStop(); PV.busy = true;
    let r = null, err = null;
    try { r = await vps(`/flow/file?id=${encodeURIComponent(id)}&path=${encodeURIComponent(p)}${old && old.sha256 ? '&since=' + encodeURIComponent(old.sha256) : ''}`); }
    catch (e) { err = e; }
    PV.busy = false;
    if (PV.key !== k) return; // 读的时候换了文件 / 单子
    const box = $id('lp-pv'), note = $id('lp-pv-note');
    if (r && !r.same && r.sha256 !== undefined) { PV.cache.set(k, r); if (box && box.dataset.path === p) pvRender(box, r); }
    const d = FL.detail[id], j = jobOf(id), s = (d && d.status) || (j && j.status) || '';
    PV.live = live(s);
    const cur = PV.cache.get(k);
    if (note) {
      const transient = err && (!err.status || [409, 502, 503, 504].includes(err.status));
      note.textContent = err ? (cur ? (transient ? '正在写入，显示的是上一版' : '没读到新版本，显示的是上一版') : '')
        : cur && cur.source === 'live' ? `实时 · ${new Date().toTimeString().slice(0, 8)}` : cur && cur.edited ? '人工微调过 · 显示项目里的现状' : cur && cur.drift ? '项目里的现状（合入后又改过）' : '';
      note.classList.toggle('warn', Boolean(err && cur));
    }
    if (err && !cur && box) { pvHtml?.stop(box); box.innerHTML = `<p class="lp-pvmsg">打不开：${esc(friendlyErr(err))}</p>`; }
    if (PV.live) PV.timer = setTimeout(() => { PV.timer = 0; pvFetch(id, p); }, 2000);
  }
  function pvRender(box, r) {
    box.dataset.sha = r.sha256 || '';
    const p = r.path || box.dataset.path, ext = ((p.match(/\.([^./]+)$/) || [])[1] || '').toLowerCase();
    if (r.kind === 'binary') { pvHtml?.stop(box); box.innerHTML = `<p class="lp-pvmsg">二进制文件${r.size ? `（${Math.ceil(r.size / 1024)} KB）` : ''}，没法显示</p>`; return; }
    if (box.dataset.mode === 'code' && r.kind !== 'image') { pvHtml?.stop(box); return pvCode(box, r, p); }
    if (r.kind === 'image' || ext === 'svg') { // svg 当图片显示：img 里的 svg 不跑脚本
      pvHtml?.stop(box);
      return pvImage(box, r.kind === 'image' ? `data:${r.mime};base64,${r.base64}` : 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(r.text || ''), p);
    }
    if (/^html?$/.test(ext) && pvHtml) {
      const jobId = box.dataset.job || T.job || '';
      pvHtml.render(box, { kind: 'flow', id: jobId, scopeId: jobId, path: p, text: r.text || '', sha: r.sha256 || '', title: `${p} 预览`, frameClass: 'lp-pvframe', hint: '预览不运行脚本，相对路径的样式和图片不会加载', panel: $id('lp-ws') });
      return;
    }
    pvHtml?.stop(box);
    const top = box.scrollTop;
    box.innerHTML = `<article class="lp-mdv">${jvMarkdown(r.text || '')}</article>`; // 不叫 lp-md：那是对话气泡的类
    box.scrollTop = top;
  }
  // 代码视图：行号用 CSS 计数器画（不进复制内容）；本单新增 / 改过的行左侧绿条（做完才标，合入后又改过的对不上就不标）；
  // 缩进参考线画在行首空白的背景上，单位按文件猜
  function pvCode(box, r, p) {
    const id = box.dataset.job, d = FL.detail[id] || {}, k = pvKey(id, p);
    const old = box.querySelector(':scope > .lp-code'), keep = old ? { y: old.scrollTop, x: old.scrollLeft } : PV.top && PV.top.k === k ? PV.top : null;
    const text = String(r.text || '').replace(/\r\n?/g, '\n');
    let lines = text.split('\n'); if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
    const total = lines.length; if (total > CODE_MAX) lines = lines.slice(0, CODE_MAX);
    const guides = view().guides, iu = UX.indentUnit(text);
    const mark = !live(d.status) && !r.drift ? UX.addedLines(flParse(d.patch || ''), p) : new Set();
    const html = lines.map((l, i) => {
      const m = guides && /^[ \t]+/.exec(l);
      return `<span class="l${mark.has(i + 1) ? ' add' : ''}">${m ? `<span class="ig">${m[0]}</span>${esc(l.slice(m[0].length))}` : esc(l)}</span>`;
    }).join('\n');
    box.innerHTML = `<pre class="lp-code${wrapOn() ? ' wrap' : ''}" tabindex="0" aria-label="${esc(p)} 全文${mark.size ? `，本单改了 ${mark.size} 行` : ''}" style="--iu:${iu.n};--lw:${String(lines.length).length}">${html}</pre>`
      + (total > CODE_MAX ? `<p class="lp-pvhint lp-pvcut">文件有 ${total} 行，只画了前 ${CODE_MAX} 行</p>` : '');
    if (keep) { const pre = box.firstElementChild; pre.scrollTop = keep.y; pre.scrollLeft = keep.x; }
    PV.top = null;
  }
  // ---- 就地微调（2e ③ I4，验收 docs/acceptance/loop-2e-edit-needs.md）：已合并的单里这单改过的文本文件，改完只写文件、不提交 ----
  const EDIT_RE = /\.(md|markdown|txt|srt|json)$/i;
  function pvEditMount(box, k) {
    const E = T.edit;
    pvStop(); PV.key = k; // 编辑期间这个文件不热刷新
    let ta = box.querySelector(':scope > textarea.lp-edit');
    if (!ta) {
      box.innerHTML = `<textarea class="lp-edit mono" spellcheck="false" autocomplete="off" aria-label="编辑 ${esc(E.p)}：Ctrl+S 保存，Esc 取消"></textarea>`;
      ta = box.firstElementChild; ta.value = E.text;
    }
    ta.readOnly = E.saving; box.dataset.sha = '';
    const note = $id('lp-pv-note');
    if (note) { note.textContent = E.err || (E.text !== E.orig ? '改了没存 · 保存后不会自动提交' : '编辑中 · 保存后不会自动提交'); note.classList.toggle('warn', Boolean(E.err)); note.title = E.err || ''; }
  }
  async function pvEditStart() {
    const box = $id('lp-pv'); if (!box) return;
    const id = box.dataset.job, p = box.dataset.path, k = pvKey(id, p);
    // 还在改另一个文件（Ctrl+P 等直接换过去的）：先按离开处理，不然这个「编辑」点了没反应
    if (T.edit && (T.edit.k === k || !(await pvLeaveOk()))) return;
    let r;
    try { r = await vps(`/flow/file?id=${encodeURIComponent(id)}&path=${encodeURIComponent(p)}&work=1`); }
    catch (e) { return toast(friendlyErr(e), 'err'); }
    if (typeof r.text !== 'string' || r.kind === 'image' || r.kind === 'binary' || !r.sha256) return toast('这个文件没法当文本改', 'err');
    if (T.job !== id || !$id('lp-pv') || $id('lp-pv').dataset.path !== p) return; // 读的时候换走了
    const text = r.text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
    PV.cache.set(k, r);
    T.edit = { k, id, p, sha: r.sha256, orig: text, text, saving: false, err: '' };
    paint();
    const ta = sec.querySelector('#lp-pv > textarea.lp-edit'); if (ta) { ta.focus({ preventScroll: true }); ta.setSelectionRange(0, 0); }
  }
  async function pvSave() {
    const E = T.edit; if (!E || E.saving) return;
    if (E.text === E.orig) { T.edit = null; paint(); return toast('没有改动', ''); }
    E.saving = true; E.err = ''; paint();
    try {
      const r = await vps('/flow/file-edit', { method: 'POST', body: { id: E.id, path: E.p, sha256: E.sha, text: E.text } });
      if (T.edit === E) T.edit = null;
      PV.cache.delete(E.k); PV.key = '';
      toast(`已保存 ${E.p.split('/').pop()}（+${r.add} −${r.del}），没有自动提交`, 'ok');
      await loadFlowJob(E.id);
      paint();
    } catch (e) {
      E.saving = false;
      E.err = e.status === 409 && /变了/.test(e.message || '') ? '文件在你打开后又变了，没覆盖：你改的还在框里，先复制走，再取消看最新版' : '没保存：' + friendlyErr(e);
      paint();
    }
  }
  // 有没存的改动：先问；返回 true 表示可以离开（编辑状态已收掉）
  async function pvLeaveOk() {
    const E = T.edit; if (!E) return true;
    if (E.saving) return false;
    if (E.text !== E.orig) {
      const v = await ask('放弃这次修改？', { text: `「${E.p}」改的内容还没保存，放弃就没了。`, ok: '放弃修改', cancel: '继续改' });
      if (!v || T.edit !== E) return false;
    }
    T.edit = null; PV.key = ''; return true;
  }
  sec.addEventListener('input', (e) => {
    if (!e.target.classList || !e.target.classList.contains('lp-edit') || !T.edit) return;
    const was = T.edit.text !== T.edit.orig; T.edit.text = e.target.value;
    if (was !== (T.edit.text !== T.edit.orig) || T.edit.err) { T.edit.err = ''; pvEditMount($id('lp-pv'), T.edit.k); }
  });
  sec.addEventListener('keydown', (e) => {
    if (!e.target.classList || !e.target.classList.contains('lp-edit') || !T.edit) return;
    if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 's' || e.key === 'S')) { e.preventDefault(); e.stopPropagation(); pvSave(); }
    else if (e.key === 'Escape' && !e.isComposing) { e.preventDefault(); e.stopPropagation(); pvLeaveOk().then((ok) => { if (ok) paint(); }); }
  }, true);
  addEventListener('beforeunload', (e) => { if (T.edit && T.edit.text !== T.edit.orig) { e.preventDefault(); e.returnValue = ''; } });
  // 图片：适应宽度；滚轮 / 双指缩放（以指针为中心）、拖动平移、双击切换适应 / 100%；缩放状态按文件记，热刷新不丢
  function pvImage(box, src, p) {
    let wrap = box.querySelector('.lp-img');
    if (!wrap) {
      box.innerHTML = `<div class="lp-img" tabindex="0" role="img" aria-label="${esc(p)}：滚轮缩放，拖动平移，双击切换适应和 100%，键盘 + − 0"><img alt="" draggable="false"></div><span class="lp-imgz" aria-live="polite"></span>`;
      wrap = box.querySelector('.lp-img');
    }
    const img = wrap.querySelector('img');
    img.onload = () => { const v = PV.view[p]; if (!v || v.fit) pvFit(wrap, p); else pvApply(wrap, p); };
    if (img.getAttribute('src') !== src) img.src = src;
  }
  function pvFit(wrap, p) {
    const img = wrap.querySelector('img'), W = wrap.clientWidth, H = wrap.clientHeight, w = img.naturalWidth || 1, h = img.naturalHeight || 1;
    const s = Math.min(1, W / w, H / h);
    PV.view[p] = { fit: true, s, x: (W - w * s) / 2, y: Math.max(0, (H - h * s) / 2) };
    pvApply(wrap, p);
  }
  function pvApply(wrap, p) {
    const v = PV.view[p], img = wrap.querySelector('img'); if (!v || !img) return;
    img.style.transform = `translate(${v.x}px, ${v.y}px) scale(${v.s})`;
    const z = wrap.parentElement && wrap.parentElement.querySelector('.lp-imgz');
    if (z) z.textContent = `${v.fit ? '适应 · ' : ''}${Math.round(v.s * 100)}% · ${img.naturalWidth}×${img.naturalHeight}`;
  }
  function pvZoom(wrap, p, s2, cx, cy) {
    const v = PV.view[p]; if (!v) return;
    s2 = Math.min(16, Math.max(0.05, s2));
    v.x = cx - (cx - v.x) * (s2 / v.s); v.y = cy - (cy - v.y) * (s2 / v.s); v.s = s2; v.fit = false;
    pvApply(wrap, p);
  }
  const pvWrapOf = (e) => { const w = e.target.closest && e.target.closest('.lp-img'); return w && sec.contains(w) ? [w, ($id('lp-pv') || {}).dataset?.path || ''] : [null, '']; };
  sec.addEventListener('wheel', (e) => {
    const [w, p] = pvWrapOf(e); if (!w || !PV.view[p]) return;
    e.preventDefault();
    const r = w.getBoundingClientRect();
    pvZoom(w, p, PV.view[p].s * Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015)), e.clientX - r.left, e.clientY - r.top);
  }, { passive: false });
  sec.addEventListener('pointerdown', (e) => {
    const [w, p] = pvWrapOf(e); if (!w || e.button !== 0 || !PV.view[p]) return;
    e.preventDefault(); w.focus({ preventScroll: true });
    w.setPointerCapture(e.pointerId); w.classList.add('panning');
    let lx = e.clientX, ly = e.clientY;
    const move = (ev) => { const v = PV.view[p]; v.x += ev.clientX - lx; v.y += ev.clientY - ly; lx = ev.clientX; ly = ev.clientY; v.fit = false; pvApply(w, p); };
    const up = () => { w.removeEventListener('pointermove', move); w.classList.remove('panning'); };
    w.addEventListener('pointermove', move);
    w.addEventListener('pointerup', up, { once: true }); w.addEventListener('pointercancel', up, { once: true });
  });
  sec.addEventListener('dblclick', (e) => {
    const [w, p] = pvWrapOf(e); if (!w || !PV.view[p]) return;
    const r = w.getBoundingClientRect();
    if (PV.view[p].fit) pvZoom(w, p, 1, e.clientX - r.left, e.clientY - r.top); else pvFit(w, p);
  });
  sec.addEventListener('keydown', (e) => {
    const [w, p] = pvWrapOf(e); if (!w || !PV.view[p] || e.ctrlKey || e.metaKey || e.altKey) return;
    const v = PV.view[p], cx = w.clientWidth / 2, cy = w.clientHeight / 2;
    const act = { '+': () => pvZoom(w, p, v.s * 1.25, cx, cy), '=': () => pvZoom(w, p, v.s * 1.25, cx, cy), '-': () => pvZoom(w, p, v.s / 1.25, cx, cy), 0: () => pvFit(w, p), 1: () => pvZoom(w, p, 1, cx, cy),
      ArrowLeft: () => { v.x += 40; v.fit = false; pvApply(w, p); }, ArrowRight: () => { v.x -= 40; v.fit = false; pvApply(w, p); },
      ArrowUp: () => { v.y += 40; v.fit = false; pvApply(w, p); }, ArrowDown: () => { v.y -= 40; v.fit = false; pvApply(w, p); } }[e.key];
    if (act) { e.preventDefault(); act(); }
  });
  addEventListener('resize', () => { const w = sec.querySelector('.lp-img'), p = ($id('lp-pv') || {}).dataset?.path; if (w && p && PV.view[p]?.fit) pvFit(w, p); });

  // ---- 新任务 ----
  function paintNewIntro() {
    if (T.pend && T.pend.version === T.version) return setHtml('lp-col', pendHtml(T.pend)); // 正在派单：不画介绍页
    const f = T.fill, w = who(), ob = obHtml();
    // 以前的主控对话：置顶的在前、归档的不列（UX-C ④）
    const M = meta(), cs = UX.sideSplit(T.chats, M), chats = [...cs.pinned, ...cs.rest];
    const recent = w === 'chat' && chats.length ? `<div class="lp-recent"><div class="muted small">以前的主控对话</div>${chats.slice(0, 6).map((c) =>
      `<button class="lp-round" data-lpt="chat" data-id="${esc(c.id)}"><span class="t">${M[c.id] && M[c.id].pin ? `<span class="lp-pinmark">${I.pin}</span>` : ''}${c.master === 'agy' ? '<span class="muted">反重力 · </span>' : ''}${esc(UX.showTitle(c.id, c.title, M))}</span><span class="muted">${c.running ? '正在回' : esc(flAgo(c.upd))}</span></button>`).join('')}</div>` : '';
    const history = T.chatError ? `<p class="notice warn" role="status">以前的对话没能更新。${esc(T.chatError)} <button class="btn sm" data-lpt="chats-retry">重新读取</button></p>`
      : !T.chatsReady ? '<p class="muted" role="status">正在读以前的对话…</p>' : !chats.length ? '<p class="muted">还没有最近的主控对话。</p>' : '';
    const chatNote = master() === 'agy'
      ? '说要做什么，主控反重力会先看文件、拆成几单派给执行者，派出的单会出现在对话里和左栏。它只能读、搜项目目录里的文件，不能改文件、不能跑命令；用的是你本机登录的反重力账号。'
      : '说要做什么，主控 Claude 会先看文件、拆成几单派给执行者，派出的单会出现在对话里和左栏。用的是你本机登录的 Claude 账号（订阅或 API key）。';
    setHtml('lp-col', `<h1 class="lp-hello">今天要做什么？</h1>
      <div class="lp-finding">${w === 'chat' ? chatNote
        : (f ? `已带入「${esc(f.title || '')}」的说明。请核对下方的文件夹、权限和模型后再派。` : '处理视频可以直接点模板。也可以写下要做的事，选一个文件夹交给 AI。') + execNote()}</div>
      ${ob ? '' : noProj() ? (!pCan('POST', '/api/local-node') ?'<p class="lp-noproj lp-noproj-phone">还没有允许过的文件夹，请到电脑上允许一次，手机上就能直接派单。</p>' : '<p class="lp-noproj">还没有项目：<button class="btn sm" data-lpt="addproj">添加项目文件夹</button>' + (pCan('POST', '/api/practice-folder') ? ' <button class="btn sm ghost" data-lpt="playground">先拿练习文件夹试试</button>' : '') + (window.lpGithub?.available() ? ' <button class="btn sm ghost" data-lpt="ghconnect">' + lpGithub.icon + '连接 GitHub</button>' : '') + '</p>') : ''}
      ${window.LPTemplates?.chips('lpt') || ''}${egHtml()}${ob}
      ${w === 'chat' ? history + recent : `<p class="muted lp-gap">要串几个执行者（写完换人审查）、填验收命令、等别的单做完再开工，去 <button class="btn ghost sm" data-lpt="more">工作流派单页</button></p>`}`);
  }
  function paintNew() {
    paintNewIntro();
    const w = who(), input = document.getElementById('lp-input');
    const canDispatch = pCan('POST', '/flow/jobs');
    syncDraft(input);
    pGate(input, canDispatch);
    const sendBtn = sec.querySelector('[data-lpt="send"]');
    pGate(sendBtn, canDispatch);
    const ex = document.getElementById('lp-c-exec');
    // 等清单时就显示原来的权限，避免清单先填好执行者后漏掉权限。
    if (ex && !ex.options.length) fillChips();
    if (input) input.placeholder = !canDispatch ? '派新单要到电脑上做' : w === 'chat' ? '比如：看看文件夹里的资料，帮我列一个整理计划……（@ 引用文件，/ 命令和模板）  ' + UX.keyHint(sendKey())
      : '比如：按日期列出这里的文档，标出可能重复的文件……（@ 引用文件，/ 命令和模板）  ' + UX.keyHint(sendKey(), '派单');
    const eg = $id('lp-eg'); if (eg && input) eg.hidden = Boolean(input.value.trim());
    const hint = document.getElementById('lp-hint'); if (hint) hint.textContent = w === 'chat' ? '主控来拆' : '';
    paintPicks();
  }
  // 三分钟跑通第一单（第 10 批 ② C13）：四步按真实状态打勾（loop-ux.js obSteps），本机节点状态 15 秒内不重读
  const OB_TEXT = {
    install: ['装好回环', '已经打开了，这一步不用做。'],
    model: ['连上一家模型', '在「AI 账号」页装好并登录 Claude Code、Codex 或反重力任一家（用你自己的账号）；或者配一家按量 API。'],
    project: ['选一个要处理的文件夹', '代码、文档、视频素材都行。请选要处理的那个文件夹。'],
    first: ['试着发出第一条要求', '先请它列出文件，读完回复就算走通。要它改文件，可以点下方的「只读」切换权限。'],
  };
  let obSeq = 0;
  function obHtml() {
    if (pInPhone()) return '';
    const saved = UX.obGet();
    if (saved.off || (saved.done.length === UX.OB_STEPS.length && !T.obJust)) return '';
    if (typeof nodeApi === 'function' && Date.now() - (T.obAt || 0) > 15000) {
      T.obAt = Date.now();
      const seq = ++obSeq;
      nodeApi().catch(e => ({ failed: friendlyErr(e) })).then(r => {
        if (seq !== obSeq) return;
        T.obNode = r;
        if (T.mode === 'new') paintNewIntro();
      });
    }
    const r = UX.obSteps(T.obNode, !noProj(), jobs(), saved);
    if (r.changed) { UX.obSet({ done: r.done, off: false }); if (r.all) T.obJust = true; }
    const act = (s) => {
      if (s.done) return '';
      if (s.k === 'model' && s.state === 'oc') { // 只填了 Key、还没有 OpenCode：就地下载（进度每 2 秒刷新）
        const d = s.dl, mb = (n) => Math.max(1, Math.round(n / 1048576));
        if (['queued', 'downloading', 'unpacking'].includes(d.state)) {
          clearTimeout(T.obOcTimer); T.obOcTimer = setTimeout(() => { T.obAt = 0; if (T.mode === 'new') paintNewIntro(); }, 2000);
          return `<span class="muted small" role="status">${d.state === 'unpacking' ? '下载好了，正在解开…' : `正在下载 OpenCode… ${mb(d.got)} / ${mb(d.size)} MB`}</span>`;
        }
        return `<button class="btn sm primary" data-lpt="oc-dl">${d.state === 'error' ? '重试下载 OpenCode' : d.state === 'paused' ? '继续下载 OpenCode' : `现在下载 OpenCode（约 ${mb(d.size)} MB）`}</button>`;
      }
      if (s.k === 'model') return s.state === 'loading' ? '<span class="muted small">检测中…</span>' : `${s.state === 'err' ? '<span class="muted small">读不到检测结果</span>' : ''}<button class="btn sm" data-lp-nav="claude" data-lp-todo="1">去 AI 账号页连上</button>`;
      if (s.k === 'project') return '<button class="btn sm" data-lpt="addproj">添加项目文件夹</button> <button class="btn sm ghost" data-lpt="playground">先拿练习文件夹试试</button>';
      if (s.k === 'first') {
        if (s.state === 'wait') {
          const label = { 'awaiting-start': '等你允许开跑', 'awaiting-impact': '等你确认影响', conflict: '去看冲突' }[s.status] || '去看改动';
          return `<button class="btn sm primary" data-lp-job="${esc(s.job)}">${label}</button>`;
        }
        if (s.state === 'run') return `<button class="btn sm" data-lp-job="${esc(s.job)}">${s.status === 'queued' ? '正在排队，去看看' : '在做了，去看看'}</button>`;
        return '<button class="btn sm" data-lpt="eg" data-i="0">填一个只读示范</button>';
      }
      return '';
    };
    return `<section class="lp-ob" aria-label="三分钟跑通第一单"><div class="lp-ob-h"><b>${r.all ? '四步都做完了' : '三分钟跑通第一单'}</b><span class="muted">${r.n} / ${UX.OB_STEPS.length}</span>
      <button class="btn ghost sm" data-lpt="ob-off" title="${r.all ? '收起，以后不再显示' : '收起清单；设置页「关于」里能重新显示'}">${r.all ? '收起' : '不用了'}</button></div>
      <ol>${r.steps.map((s, i) => `<li class="${s.done ? 'done' : 'todo'}"><span class="ck" aria-hidden="true">${s.done ? I.check : i + 1}</span><div class="w"><b>${OB_TEXT[s.k][0]}</b><small>${OB_TEXT[s.k][1]}</small></div><span class="a">${act(s)}</span><span class="lp-sr">${s.done ? '已完成' : '未完成'}</span></li>`).join('')}</ol></section>`;
  }
  window.lpObReset = () => { UX.obSet({ done: UX.obGet().done, off: false }); T.obJust = true; T.obAt = 0; }; // 设置页「重新显示上手清单」
  // 「交给谁」下拉里选了主控 / 执行者：主控自己挑执行者和权限，只留项目
  // 主控有两个：Claude（@chat）和反重力（@chat-agy）；反重力能不能选看 GET /flow/masters（没装 / 没登录就灰掉）
  const CHAT = '@chat', CHAT_AGY = '@chat-agy';
  const isChat = (v) => v === CHAT || v === CHAT_AGY;
  const agyOK = () => Boolean(T.masters && T.masters.agy);
  const master = () => (get('lp.master', 'claude') === 'agy' && T.masters?.agy !== false ? 'agy' : 'claude'); // 反重力确定用不了（没装 / 退出登录）就用 Claude，清单没到时先照记住的
  const chatGroup = () => (chatOn() ? `<optgroup label="主控（先商量，再拆单派出去）"><option value="${CHAT}"${T.masters?.claude === false ? ' disabled' : ''}>Claude 主控${T.masters?.claude === false ? '（请先安装）' : ''}</option><option value="${CHAT_AGY}"${agyOK() ? '' : ' disabled'}>反重力主控${T.masters ? (agyOK() ? '' : '（没装或没登录）') : ''}</option></optgroup>` : '');
  async function loadMasters() {
    if (T.mastersLoading) return; T.mastersLoading = true;
    try { const L = (await vps('/flow/masters')).list || []; T.masters = Object.fromEntries(L.map((m) => [m.id, Boolean(m.available)])); T.mCaps = Object.fromEntries(L.map((m) => [m.id, m])); }
    catch { T.masters = {}; T.mCaps = {}; }
    finally { T.mastersLoading = false; }
    if (T.mode === 'new' && $id('lp-c-proj')) { syncProjects(); T.html = {}; paintNew(); }
  }
  function setWho(v, m) {
    put('lp.who', v);
    if (m) put('lp.master', m);
    $id('lp-c-mode').hidden = v === 'chat';
    syncProjects(true);
    if (v === 'chat') loadChats();
    T.html = {}; paintNew();
  }
  function setAccounts(sel, html, fallback = 'auto') {
    const want = T.form.account || fallback;
    sel.innerHTML = html;
    if (want && !hasOption(sel, want)) sel.innerHTML += '<option value="" disabled>原账号用不了，请重选</option>';
    sel.value = hasOption(sel, want) ? want : '';
  }
  // 异步读取期间如果已经换了模型或项目，不回填旧账号。
  async function chatAcc(sel, seq) {
    if (master() !== 'agy') { sel.hidden = true; return; }
    let list = [];
    try { list = ((await vps('/ai/accounts?tool=agy')).accounts || []).filter((a) => a.loggedIn && !a.issue); } catch { /* 只有没指定过账号才可自动选择 */ }
    if (seq !== T.pickSeq || $id('lp-c-acc') !== sel || who() !== 'chat' || master() !== 'agy') return;
    setAccounts(sel, '<option value="auto">账号自动挑</option>' + list.map((a) => `<option value="${esc(a.slot)}">反重力 · ${esc(a.slot)}</option>`).join(''));
    sel.hidden = list.length < 2 && sel.value === 'auto';
  }
  const execNote = () => {
    const acc = document.getElementById('fl-acc');
    return acc && !document.getElementById('fl-acc-l').hidden && acc.value === 'auto' ? ' 账号默认按额度自动挑。' : '';
  };
  // 项目 / 执行者 / 账号三个下拉都照抄工作流派单页表单（#fl-target / #fl-exec / #fl-acc）：
  // 回环的单派到本机节点的项目（值是「节点/项目」），选了项目执行者列表跟着那个节点变；能直接填目录时（VPS 版）再列派过单的目录。
  const $id = (x) => document.getElementById(x);
  function projOpts(f) {
    // 回环没有 VPS 目录可填：一个项目都没有时不能退回表单里 VPS 版的默认目录（~/work 在 Windows 上不存在）
    const opts = [...$id('fl-target').options], cwdOK = !pInPhone() && FL.st?.localExec !== false && opts.some((o) => !o.value && !o.disabled);
    const many = (FL.nodes || []).filter((n) => n.name !== 'vps').length > 1;
    const out = opts.filter((o) => {
      if (!o.value || o.disabled || /（不可用）$/.test(o.textContent)) return false;
      const p = projectOf('t:' + o.value);
      if (!p) return false;
      const n = (FL.nodes || []).find((x) => x.name === o.value.split('/')[0]);
      return pProjAllowed(n, p);
    }).map((o) => ['t:' + o.value, many ? o.textContent : o.textContent.replace(/^.*?·\s*/, ''), projectOf('t:' + o.value).path || o.value]);
    if (cwdOK) {
      const seen = new Set();
      const add = (d) => { d = String(d || '').trim(); if (d && !seen.has(d)) { seen.add(d); out.push(['d:' + d, short(d), d]); } };
      if (f && (!f.node || f.node === 'vps')) add(f.cwd);
      if (T.form.project?.startsWith('d:')) add(T.form.project.slice(2));
      add($id('fl-cwd').value);
      jobs().slice().sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).forEach((j) => { if (!j.node || j.node === 'vps') add(j.cwd); });
    }
    return { out, cwdOK };
  }
  function projHtml(f) {
    const { out, cwdOK } = projOpts(f);
    return { out, cwdOK, html: out.map(([v, l, t]) => `<option value="${esc(v)}" title="${esc(t)}">${esc(l)}</option>`).join('')
      + (cwdOK ? '<option value="__other">其他目录…</option>' : '') || '<option value="">还没有项目</option>' };
  }
  const hasOption = (el, v) => Boolean(el && [...el.options].some((o) => !o.disabled && o.value === v));
  function projectOf(v) {
    const [name, id, extra] = String(v || '').slice(2).split('/');
    if (!v?.startsWith('t:') || !name || !id || extra != null) return;
    return FL.nodes?.find((n) => n.name === name)?.projects?.find((p) => p.id === id && !p.parent);
  }
  // 同一台电脑可以把原来的项目编号重新登记给另一个文件夹。
  function selectProject(v) {
    T.form.project = v;
    T.form.projectPath = projectOf(v)?.path;
  }
  function sameProject(v) {
    return T.form.project === v && (!T.form.projectPath || T.form.projectPath === projectOf(v)?.path);
  }
  function projectOK(v) {
    if (!FL.st || FL.loadError || !v) return false;
    const sel = $id('fl-target');
    if (v.startsWith('d:')) return Boolean(v.slice(2).trim() && FL.st.localExec !== false && hasOption(sel, ''));
    return Boolean(!FL.nodesError && projectOf(v)
      && [...sel.options].some(o => o.value === v.slice(2) && !o.disabled && !/（不可用）$/.test(o.textContent)));
  }
  function fillChips() {
    const mode = $id('lp-c-mode');
    mode.value = T.form.mode || (FL.mode === 'write' ? 'write' : 'read');
    syncProjects(true);
  }
  // 清单、按量账号和主控可能分别晚到。只更新选择项，不回写输入框，也不替换用户已经选过的项目或服务。
  function syncProjects(force = false) {
    const pj = $id('lp-c-proj'), ex = $id('lp-c-exec');
    if (T.mode !== 'new' || !pj || !ex || !FL.st) return;
    const form = T.form, sel = $id('fl-target'), { out, html } = projHtml(T.fill);
    if (!form.project) {
      const cur = sel.value ? 't:' + sel.value : 'd:' + $id('fl-cwd').value.trim();
      selectProject(codeKey(out) || (out.some(([v]) => v === cur) ? cur : out[0]?.[0] || ''));
    }
    const v = form.project, found = sameProject(v) && out.some(([key]) => key === v);
    if (found && !form.projectPath) form.projectPath = projectOf(v)?.path;
    const markup = html + (v && !found ? '<option value="" disabled>原文件夹不可用，请重选</option>' : '');
    if (pj.dataset.list !== markup) { pj.innerHTML = markup; pj.dataset.list = markup; }
    pj.value = found ? v : '';
    const target = v.startsWith('t:') ? v.slice(2) : '';
    if (found && sel.value !== target) { sel.value = target; sel.dispatchEvent(new Event('change', { bubbles: true })); }
    if (!T.masters && chatOn()) loadMasters();
    const source = $id('fl-exec'), families = (source.innerHTML || '<option value="" disabled>没有可用的执行者</option>') + chatGroup();
    const changed = ex.dataset.families !== families;
    if (changed) {
      ex.innerHTML = families; ex.dataset.families = families;
      for (const o of ex.options) if (o.value && o.textContent === o.value) o.textContent = exName(o.value);
    }
    if (who() === 'chat') ex.value = master() === 'agy' ? CHAT_AGY : CHAT;
    else {
      const saved = store.get('flExec', '');
      if (!form.exec) form.exec = (flExecOf(saved) === 'opencode' && flPaygOn() ? saved : '')
        || (source.value && hasOption(ex, source.value) ? source.value : [...ex.options].find(o => o.value && !o.disabled && !isChat(o.value))?.value || '');
      ex.value = hasOption(ex, form.exec) ? form.exec : '';
    }
    const node = selectedNode(), sig = JSON.stringify([v, ex.value, node?.selectAccount, node?.executors?.find(e => e.id === flExecOf(ex.value))]);
    if (force || changed || sig !== ex.dataset.sig) {
      ex.dataset.sig = sig;
      syncAcc();
    }
    paintPicks();
  }
  // N2 ④-3：Code 页和 Flow 共用「当前文件夹」。Code 页（本机）选过的文件夹，Flow 新任务默认带上：
  // 正好是登记过的项目就选它；是某个大文件夹里的子文件夹，选那个大文件夹（派单时按第一句话自动分到子项目）
  function codeKey(out) {
    const dir = get('lp.codeDir', ''), norm = (x) => String(x || '').replace(/[\\/]+$/, '').toLowerCase();
    if (!dir || get('lp.codeEnv', 'local') !== 'local') return '';
    const d = norm(dir), keys = out.map(([v]) => v);
    const exact = keys.find((v) => norm(projectOf(v)?.path) === d);
    if (exact) return exact;
    const inside = keys.filter((v) => { const p = norm(projectOf(v)?.path); return p && (d.startsWith(p + '\\') || d.startsWith(p + '/')); })
      .sort((a, b) => projectOf(b).path.length - projectOf(a).path.length)[0];
    return inside || (keys.includes('d:' + dir) ? 'd:' + dir : '');
  }
  function applyProj() {
    const pj = $id('lp-c-proj');
    if (pj.value && hasOption(pj, pj.value)) {
      selectProject(pj.value);
      const p = projectOf(pj.value); // 在 Flow 里改选了这台电脑上的文件夹：Code 页新会话也默认用它
      if (p?.path && pj.value.startsWith('t:local-pc/')) put('lp.codeDir', p.path);
    }
    syncProjects(true);
    return T.pickReady;
  }
  // 只有这一次选择的账号列表可以写回；发送也等这次读取结束。
  function syncAcc() {
    const seq = T.pickSeq = (T.pickSeq || 0) + 1;
    const exec = $id('lp-c-exec').value, sel = $id('lp-c-acc');
    if (!sel) return;
    const read = async () => {
      if (who() === 'chat') return chatAcc(sel, seq);
      if (!exec || isChat(exec)) { sel.hidden = true; return; }
      $id('fl-exec').value = exec;
      await flModels(exec);
      if (seq !== T.pickSeq || $id('lp-c-acc') !== sel || $id('lp-c-exec')?.value !== exec || T.mode !== 'new') return;
      sel.hidden = $id('fl-acc-l').hidden;
      if (!sel.hidden) setAccounts(sel, $id('fl-acc').innerHTML);
      else if (T.form.account && T.form.account !== 'auto') {
        setAccounts(sel, '<option value="auto">使用这台电脑的默认账号</option>');
        sel.hidden = false;
      }
    };
    T.pickReady = read().then(() => {
      if (seq === T.pickSeq && T.mode === 'new') paintPicks();
      return true;
    }, () => { if (seq === T.pickSeq) toast('没读到模型或账号，请重新选一次。', 'err'); return false; });
    return T.pickReady;
  }
  function draftNow() {
    const input = $id('lp-input'), value = input.value, version = T.version;
    const key = input.dataset.dk || UX.draftKey(T.mode, T.job, T.chat);
    const here = () => version === T.version && input === $id('lp-input') && key === UX.draftKey(T.mode, T.job, T.chat);
    const same = () => here() && value === input.value;
    const finish = () => {
      const active = $id('lp-input'), current = active && active.dataset.dk === key;
      if ((current ? active.value : UX.draftGet(key)) !== value) return;
      if (current) clearInput(active); else UX.draftPut(key, '');
    };
    return { input, key, value, text: value.trim(), here, same, finish };
  }
  function tooLong(text, max) {
    if (text.length <= max) return false;
    toast(`这里最多 ${max} 个字符，原文已保留。请精简后再发。`, 'err'); return true;
  }
  const accountPick = () => {
    const sel = $id('lp-c-acc');
    return sel && !sel.hidden ? sel.value : '';
  };
  function directOK(v, p) {
    if (!p.v || p.missing || isChat(p.v) || !hasOption($id('fl-exec'), p.v) || $id('fl-exec').value !== p.v) return false;
    const node = selectedNode(), exec = flExecOf(p.v), prov = flProvOf(p.v);
    if ($id('fl-target').value !== (v.startsWith('t:') ? v.slice(2) : '')) return false;
    if (node && !node.executors.some(e => e.id === exec)) return false;
    if (FL.mdlFor !== p.v || FL.modelNode !== node?.name || FL.mdlLoading) return false;
    if (prov && (!FL.payg?.providers?.some(r => r.provider === prov && r.loggedIn) || !p.model.startsWith(prov + '/'))) return false;
    return !p.model || p.list.some(m => m.id === p.model);
  }
  async function sendNew() {
    const box = {}; // 不管怎么结束（报错、取消、选择变了），都收起「正在派单…」
    try { return await dispatchNew(box); } finally { pendEnd(box.pend); }
  }
  function projectTarget(v) {
    if (v?.startsWith('d:')) return { cwd: v.slice(2) };
    if (v?.startsWith('t:')) { const [node, project] = v.slice(2).split('/'); return { node, project }; }
  }
  async function dispatchNew(box) {
    const src = draftNow(), { text } = src, chat = who() === 'chat';
    if (!text) { toast('先写要做什么', 'err'); src.input.focus(); return; }
    if (tooLong(text, chat ? 20000 : 50000)) return;
    const v = $id('lp-c-proj').value;
    if (v === '__other') { if (await askDir()) toast('已选好文件夹。请核对后再点发送。'); return; }
    if (!sameProject(v) || !projectOK(v) || !hasOption($id('lp-c-proj'), v)) return toast('请先选择可用的文件夹。原来的路径变了或找不到时，请重新选择或添加。', 'err');
    if (chat && !chatCwd(v)) return toast('主控只能看这台电脑上的文件夹。要用另一台电脑，请在模型菜单里选一家 AI 直接派单。', 'err');
    const pick = curPick(), mode = $id('lp-c-mode').value, account = accountPick(), path = projectOf(v)?.path;
    const locks = !chat && mode === 'write' && globalThis.flowMemory?.pickLocks($id('lp-locks'), projectTarget(v));
    const same = () => {
      if (locks && !locks.same()) return false;
      if (!src.same() || chat !== (who() === 'chat') || $id('lp-c-proj').value !== v || $id('lp-c-mode').value !== mode || accountPick() !== account) return false;
      const current = curPick();
      return current.v === pick.v && current.model === pick.model && current.effort === pick.effort && path === projectOf(v)?.path;
    };
    const pend = box.pend = chat ? null : pendStart(text);
    if (flProvOf(pick.v)) await flLoadPayg();
    if (T.pickReady && !(await T.pickReady)) return;
    if (!same()) { if (src.here()) toast('内容或选择变了，这次没有发送。请核对后再发。', 'err'); return; }
    if (!$id('lp-c-acc').hidden && !account) return toast('原来的账号用不了，请重新选择账号。', 'err');
    const valid = () => same() && sameProject(v) && projectOK(v) && hasOption($id('lp-c-proj'), v) && hasOption($id('lp-c-exec'), pick.v)
      && ($id('lp-c-acc').hidden || Boolean(account && hasOption($id('lp-c-acc'), account)))
      && (chat ? Boolean(isChat(pick.v) && chatCwd(v)) : directOK(v, curPick()));
    if (!valid()) { syncProjects(true); return toast('文件夹、模型或账号不能用了。请重新选择，或到「AI 账号」检查登录。', 'err'); }
    if (chat) return chatStart(src, v, same);
    // 新手页不读取高级表单里的标签、子目录、验收命令、免批准或排期，保留来源标记。
    const body = { executor: flExecOf(pick.v), prompt: text, mode, model: pick.model, effort: pick.effort };
    Object.assign(body, projectTarget(v), locks && locks.fields);
    if (mode === 'write') { body.needs_approval = true; body.retries = FL.st.retries ?? 1; }
    if (account && !$id('fl-acc-l').hidden) body.account = account;
    if (T.fill?.id) body.resendOf = T.fill.id;
    if (T.fill?.taint) body.taint = T.fill.taint;
    // flDispatch 每次发之前都核对一遍：第 2 次核对 = 服务端问放在哪个子项目、马上弹窗；第 3 次 = 选好了再发
    let checks = 0;
    const guard = () => {
      const ok = valid();
      if (ok) pendPhase(pend, ++checks === 2 ? 'place' : 'send');
      return ok;
    };
    const j = await flDispatch(body, guard);
    if (!j) return;
    const follow = same();
    if (locks) locks.sent();
    pendEnd(pend, follow); // 先解锁输入框再清草稿；要跳到这一单就不重画新任务页
    src.finish();
    if (follow) {
      T.fill = null; T.form = {};
      store.set('flExec', pick.v); if (typeof flSetMode === 'function') flSetMode(mode); else { store.set('flMode', mode); FL.mode = mode; } // 派单页的只读 / 可改按钮和批准框跟着变
      open(j.id);
      if (T.mode === 'new') paintNew(); // 右栏有没存的改动、还在问要不要离开：先把卡片收起
    }
    await loadFlow();
  }
  // 派单在路上（服务端常要好几秒）：新任务页先换成「你说的这句 + 正在派单…」，输入框锁住、字留着；
  // 派出去了就打开这一单；没派出去（失败、取消、选择变了）就回到原来的新任务页，字还在输入框里
  function pendStart(text) {
    const input = $id('lp-input');
    const p = { text, version: T.version, phase: 'send', input };
    T.pend = p;
    if (input) { input.readOnly = true; input.setAttribute?.('aria-busy', 'true'); }
    if (T.mode === 'new') paintNewIntro();
    return p;
  }
  function pendPhase(p, phase) {
    if (!p || T.pend !== p || p.phase === phase) return;
    p.phase = phase;
    if (T.mode === 'new' && p.version === T.version) paintNewIntro();
  }
  function pendEnd(p, quiet) {
    if (!p || T.pend !== p) return;
    T.pend = null;
    if (p.input) { p.input.readOnly = false; p.input.removeAttribute?.('aria-busy'); }
    if (!quiet && T.mode === 'new' && p.version === T.version) paintNew();
  }
  function pendHtml(p) {
    const t = p.text;
    const body = t.length > 700 ? `<details data-k="pend"><summary>${esc(t.slice(0, 300))}…（展开全文）</summary>${esc(t)}</details>` : esc(t);
    const st = p.phase === 'place' ? '这个文件夹里有几个子项目，请在弹出的窗口里选一个' : '正在派单…';
    return `<div class="lp-ask lp-msg lp-pend" data-lp-pend="1" aria-busy="true"><div class="who">你 · 刚刚</div>${body}</div>`
      + `<div class="lp-status lp-pend-st" role="status" aria-live="polite"><span class="lp-spin" aria-hidden="true"></span><span class="t">${st}</span></div>`;
  }
  // 单上「改」：先不带子项目问一次，服务端列出同一文件夹里别的子项目，点一个就取消原单（没跑完的话）在那里重做
  async function restoreJob() {
    const id = T.job, d = (FL.detail || {})[id] || {}, origin = flOrigin(id);
    const ok = await ask('恢复原样？', { html: `这一单改过的脚本、字幕等小文件会撤回，<span class="mono">输出/${esc(id)}/</span> 整个文件夹会删掉。原片跑的时候是只读的，不受影响。`, ok: '恢复原样' });
    if (!ok || !origin.valid()) return;
    await vps('/flow/action', { method: 'POST', body: { id, action: 'restore', ...(d.appliedHash || d.sha256 ? { sha256: d.appliedHash || d.sha256 } : {}) } });
    toast('正在恢复：删完输出会写在这一单的记录里', 'ok');
    await loadFlow();
  }
  async function placeMove() {
    const id = T.job, origin = flOrigin(id), post = (extra) => vps('/flow/action', { method: 'POST', body: { id, action: 'move', ...extra } });
    let r;
    try { r = await post({}); } catch (e) {
      const pa = e.data && e.data.placeAsk; if (!pa) throw e;
      if (!origin.valid()) return;
      const project = await flAskPlace(pa, '换到哪个子项目重做？'); if (!project || !origin.valid()) return;
      r = await post({ project });
    }
    await flAfterJob(origin, r, '已换到「' + (r?.place?.label || r?.project || '所选文件夹') + '」重做');
  }
  async function askDir() {
    const version = T.version, before = $id('lp-c-proj')?.value;
    const v = await ask('派到哪个目录', { fields: [{ name: 'dir', label: '项目目录（不是 git 仓库也行，改之前会自动存底）', placeholder: '例如 D:\\projects\\my-app' }], ok: '用这个目录' });
    const d = v && UX.folderPath(v.dir);
    if (!d || version !== T.version || $id('lp-c-proj')?.value !== before) return '';
    selectProject('d:' + d);
    syncProjects(true);
    return d;
  }
  // 任务详情里接着说：有改动的写单 → 在这版上返工（带上逐行批注）；其余 → 带着补充要求重做一单
  async function sendFollow() {
    const id = T.job, d = FL.detail[id], src = draftNow(), { input, text } = src, origin = flOrigin(id);
    if (d?.id !== id || d.loadError || patchProblem(d)) return toast('请先重新读取任务和改动，草稿还在。', 'err');
    if (live(d.status) || live((jobOf(id) || {}).status)) { toast('这一单还在做，草稿已留着。做完再点发送。'); input.focus(); return; }
    if (!text) { toast('先写要怎么改', 'err'); input.focus(); return; }
    const rework = d.mode === 'write' && d.fileList?.length;
    if (tooLong(text, rework ? 4000 : 8000)) return;
    let r;
    if (rework) {
      if (flNotes(id).some((n) => flIsStale(n, d))) { toast('有批注是对着旧版改动写的，先删掉后重新选行', 'err'); return; }
      r = await flSendNotes(id, { note: text });
      if (!r) return;
    } else r = await vps('/flow/action', { method: 'POST', body: { id, action: 'retry', note: text } });
    if (!flResultId(r)) return;
    if (!src.same()) origin.detail = false;
    src.finish();
    await flAfterJob(origin, r, '已派出新一轮');
  }
  // ---- 主控对话 ----
  // 项目下拉的值换成对话的工作目录：本机节点的项目用它的真实路径（Claude 在那里看代码写任务说明）
  function chatCwd(v) {
    if (v.startsWith('d:')) return v.slice(2);
    if (!v.startsWith('t:')) return '';
    if (v.slice(2).split('/')[0] !== 'local-pc') return '';
    return projectOf(v)?.path || '';
  }
  // 目录显示成项目名：本机节点开放的项目用它的名字，其余用最后一级文件夹名（完整路径放 title）
  function projName(cwd) {
    const norm = (x) => String(x || '').replace(/[\\/]+$/, '').toLowerCase();
    for (const n of FL.nodes || []) if (n.name === 'local-pc') for (const p of n.projects || []) if (p.path && norm(p.path) === norm(cwd)) return p.label || p.id;
    return String(cwd || '').split(/[\\/]/).filter(Boolean).pop() || cwd;
  }
  async function loadChats() {
    const seq = T.chatSeq = (T.chatSeq || 0) + 1;
    try {
      const r = await vps('/flow/chats', { timeout: 15000 });
      if (seq !== T.chatSeq) return;
      if (!Array.isArray(r?.list)) throw Error('对话列表不完整。');
      T.chats = r.list; T.chatsReady = true; T.chatError = '';
    } catch (e) { if (seq !== T.chatSeq) return; T.chatError = friendlyErr(e); }
    if (T.mode === 'new' && who() === 'chat') paintNew();
    lpRender(); // 左栏主控对话父行的标题跟着换
  }
  async function chatStart(src, v, same) {
    const agy = master() === 'agy', acc = $id('lp-c-acc');
    const pick = curPick(), model = isChat(pick.v) && (!agy || agyCanModel()) ? pick.model : '';
    const effort = isChat(pick.v) && (!agy || agyCanModel()) ? pick.effort : '';
    const r = await vps('/flow/chat', { method: 'POST', body: { action: 'send', text: src.text, cwd: chatCwd(v),
      slot: agy && acc && !acc.hidden && acc.value ? acc.value : 'auto', ...(agy ? { master: 'agy' } : {}), ...(model && { model }), ...(effort && { effort }) } });
    if (!flResultId(r, '对话')) return;
    const follow = same();
    src.finish();
    if (follow) openChat(r.id);
    else { toast('已发到主控对话。可从最近的对话里查看。', 'ok'); loadChats(); }
  }
  const onChat = (id, version) => T.mode === 'chat' && T.chat === id && C.id === id && (version == null || T.version === version);
  function setChatAttachments(id, items) {
    if (items.length) chatAttachments.set(id, items); else chatAttachments.delete(id);
    if (C.id === id) C.att = items;
  }
  function openChat(id) {
    if (!id) return;
    clearTimeout(C.poll); C.poll = 0; T.dqDrag = T.dqFocus = undefined;
    if (T.chat !== id) {
      Object.assign(C, { id, msgs: [], n: 0, running: false, queue: [], qi: [], hold: false, att: chatAttachments.get(id) || [],
        slot: '', model: '', title: '', cwd: '', master: '', terminal: false, terminalOpen: false, compactions: [], ctx: 0, ctxMax: 0,
        cost: 0, tick: 0, err: '', loaded: false, next: '' });
      if (NARROW.matches) T.ci = undefined;
    }
    T.chat = id; put('lp.chat', id);
    show('chat'); build(); paint(); lpRender();
    const t = $id('lp-input'); if (t) t.focus();
    return chatLoad();
  }
  async function readChat(id, after) {
    const d = await vps(`/flow/chat?id=${encodeURIComponent(id)}&after=${after}`, { timeout: 15000 });
    if (d?.id !== id || !Array.isArray(d.msgs) || d.msgs.some(m => !Number.isSafeInteger(m?.n)) ||
      (d.autoNext && (d.autoNext === id || !/^[a-zA-Z0-9_-]+$/.test(d.autoNext)))) throw Error('对话编号或内容不完整，请重新读取。');
    return d;
  }
  function chatLater(id, ms) {
    clearTimeout(C.poll);
    C.poll = ms ? setTimeout(() => {
      C.poll = 0;
      if (!onChat(id)) return;
      if (C.running && !C.err && ++C.tick % 3 === 0) loadFlow();
      chatLoad();
    }, ms) : 0;
  }
  async function chatLoad() {
    const id = C.id, version = T.version, seq = ++C.seq;
    if (!id || !onChat(id)) return;
    const current = () => seq === C.seq && onChat(id, version);
    chatLater(id, 0);
    let d;
    try { d = await readChat(id, C.n); }
    catch (e) {
      if (!current()) return;
      C.err = friendlyErr(e); paintChat();
      if (!/没有这个对话/.test(C.err)) chatLater(id, 3500);
      return;
    }
    if (!current()) return;
    C.next = d.autoNext || '';
    // 自动换号时，正在编辑的草稿仍归原对话。等用户主动打开新对话。
    if (C.next && !UX.draftGet('c:' + id) && !C.att.length) return openChat(C.next);
    const was = C.running;
    for (const m of d.msgs) if (m.n > C.n) { C.msgs.push(m); C.n = m.n; }
    Object.assign(C, { loaded: true, err: '', running: Boolean(d.running), queue: d.queue || [], qi: UX.draftRows(d.queueItems, d.queue), hold: Boolean(d.queueHold), slot: d.slot, model: d.model || C.model, title: d.title, cwd: d.cwd,
      master: d.master === 'agy' ? 'agy' : 'claude', terminal: Boolean(d.terminal), terminalOpen: Boolean(d.terminalOpen), ctx: Number(d.ctx) || 0, ctxMax: Number(d.ctxMax) || 0, cost: Number(d.cost) || 0,
      compactions: Array.isArray(d.compactions) ? d.compactions : C.compactions || [] });
    if (!C.running && !C.terminalOpen && C.msgs.length) {
      const last = C.msgs.findLast(m => m.role === 'user' || m.role === 'assistant' || m.err || m.role === 'sys' && /已停止/.test(m.text));
      if (last?.role === 'assistant' && !last.err && last.text?.trim()) UX.obFirstDone();
    }
    paintChat(); lpRender();
    if (!current()) return;
    chatLater(id, C.running ? 1200 : C.terminalOpen ? 3000 : 0);
    if (was && !C.running) loadFlow();
  }
  function paintChat() {
    const pad = $id('lp-pad'), near = !pad || pad.scrollHeight - pad.scrollTop - pad.clientHeight < 120;
    setHtml('lp-col', chatHtml(), true);
    if (pad && near) pad.scrollTop = pad.scrollHeight;
    const wf = $id('lp-wf'); if (wf) wf.classList.toggle('closed', !chatInfoOn());
    setHtml('lp-ws', chatInfoOn() ? chatInfoHtml() : '');
    clocks();
    const input = $id('lp-input');
    syncDraft(input);
    // 终端里接着聊的时候（O1）：两边同时写一个会话会乱，这里先停用，关掉终端窗口后自动补回那边聊的内容
    input.disabled = Boolean(C.terminalOpen);
    UX.whyOff(sec.querySelector('[data-lpt="send"]'), C.terminalOpen ? lockedWhy(input, '发') : !C.loaded ? '对话还在读取' : C.err ? '对话没读出来，先重新读取' : '');
    if ($id('lp-fine')) $id('lp-fine').textContent = C.next ? '主控已换到新对话。这里发送的内容也会交给新对话。' : '主控用这台电脑登录的账号。派出的任务会出现在对话里和左栏。';
    // 反重力终端里聊的不补回这里（12-09 走查：界面原先照搬 Claude 的说法）
    input.placeholder = C.terminalOpen ? (C.master === 'agy' ? '终端里正在聊：关掉终端窗口回到这里再发（反重力终端里聊的不会补进这里）' : '终端里正在聊：关掉终端窗口回到这里，那边聊的内容会自动补进来')
      : C.running ? (C.hold ? '它还在回：现在发的进草稿箱攒着，点「立即发送」才发……' : '它还在回：现在发的进草稿箱，说完自动发……') : '接着说：再派一单、看看进展……（@ 引用文件，/ 命令和模板）  ' + UX.keyHint(sendKey());
    $id('lp-stop').hidden = !C.running || Boolean(C.err);
    $id('lp-hint').textContent = C.att.length ? `带着原来的 ${C.att.length} 个附件` : '';
    paintDrafts();
    lockCarry(`主控 ${chatHost()}${C.slot ? ' · 账号 ' + C.slot : ''}${C.model ? ' · ' + fcModel(C.model) : ''}${C.cwd ? ' · ' + projName(C.cwd) : ''}`, C.running, C.cwd || '');
    const ring = $id('lp-ctx'); if (ring) { const r = ctxRing(C.ctx, C.ctxMax); ring.hidden = !r; if (r) { ring.className = 'lp-ctx ' + r.cls; ring.style.setProperty('--p', r.pct); ring.title = r.title; ring.setAttribute('aria-label', r.title); ring.textContent = r.short; } }
  }
  // 上下文用量环（C4）：70% 起黄、90% 起红；没有数时不显示
  function ctxRing(used, max) {
    if (!(used > 0) || !(max > 0)) return null;
    const pct = Math.min(100, Math.round(used / max * 100));
    const k = (n) => n >= 1e6 ? (n / 1e6).toFixed(n % 1e6 ? 1 : 0) + 'M' : Math.round(n / 1e3) + 'k';
    return { pct, cls: pct >= 90 ? 'bad' : pct >= 70 ? 'warn' : 'ok', short: pct + '%', title: `上下文已用 ${k(used)} / ${k(max)}（${pct}%）${pct >= 90 ? '，快满了：新开一个对话更稳' : pct >= 70 ? '，再聊一阵会变慢、变贵' : ''}` };
  }
  // 运行中锁参数（C5）：参数胶囊加锁形图标，说明发出去的设置不会中途变
  function lockCarry(text, locked, title) {
    const carry = $id('lp-carry'); if (!carry) return;
    const html = (locked ? I.lock : '') + `<span>${esc(text)}</span>`;
    if (carry.innerHTML !== html) carry.innerHTML = html;
    carry.classList.toggle('locked', Boolean(locked));
    carry.title = locked ? '运行中，参数已锁定：这一轮按这些设置跑完' + (title ? '\n' + title : '') : title || '';
  }
  const chatHost = () => (C.master === 'agy' ? '反重力' : 'Claude');
  // 对话里派出的单：执行者进度卡（LPUX.actCard）；同一轮（你的同一句话之后）派出的几单收成一组，画在第一张的位置
  const actJobCard = (j) => `<button class="lp-round lp-jobcard lp-actcard" data-lp-job="${esc(j.id)}" title="${esc(exName(j.executor) + ' · ' + (j.title ?? ''))}">${UX.actCard(j, { esc, exName, stName, title: j.title ?? '' })}</button>`;
  function actGrouper(items) {
    const rounds = UX.actRounds(items), byRound = new Map();
    for (const it of items) if (it.role === 'job') { const r = rounds.get(it.j.id); if (!byRound.has(r)) byRound.set(r, []); byRound.get(r).push(it.j); }
    return (j) => {
      const list = byRound.get(rounds.get(j.id)) || [j];
      if (list[0] !== j) return '';
      if (list.length < 2) return actJobCard(j);
      const head = UX.actGroupHead(list);
      return `<div class="lp-actgroup" role="group" aria-label="${esc(head)}"><div class="lp-actgroup-h">${esc(head)}</div>${list.map(actJobCard).join('')}</div>`;
    };
  }
  function chatHtml() {
    const warning = C.err ? `<div class="notice warn" role="status">没能更新对话，进度可能有变化。${esc(C.err)} <button class="btn sm" data-lpt="chat-retry">重新读取</button></div>` : '';
    if (!C.loaded && !C.msgs.length) return warning || UX.skel('chat', '正在读取对话…');
    const moved = C.next ? `<div class="notice">主控已换到新对话。未发草稿还在这里。<button class="btn sm" data-lpt="chat" data-id="${esc(C.next)}">打开新对话</button></div>` : '';
    const host = chatHost();
    const cards = jobs().filter((j) => j.chat && j.chat === C.id).map((j) => ({ t: j.createdAt, role: 'job', j }));
    const items = [...C.msgs, ...cards].sort((a, b) => a.t - b.t);
    const jobGroup = actGrouper(items);
    const time = (t) => (typeof fcTime === 'function' ? fcTime(t) : '');
    const toolLine = (m) => `<div class="lp-toolline" title="${esc(m.text)}">${I.tool}<span class="t">${esc(m.text)}</span></div>`;
    // 连续的工具调用合成一张折叠卡（C7）：data-k 用这一串第一条的序号，重画时你点开的保持点开
    const toolCard = (run) => {
      if (run.length === 1) return toolLine(run[0]);
      const s = jvToolSum(run);
      return `<details class="lp-tools${s.denied ? ' denied' : ''}" data-k="tools-${esc(run[0].n ?? run[0].t)}"><summary>${I.tool}<span class="t">${esc(s.text || run.length + ' 条记录')}</span>${s.denied ? `<span class="lp-tools-bad">拒绝 ${s.denied} 次</span>` : ''}</summary>${run.map(toolLine).join('')}</details>`;
    };
    const parts = [];
    for (let i = 0; i < items.length; i++) {
      if (items[i].role !== 'tool') { parts.push(items[i]); continue; }
      const run = [];
      while (i < items.length && items[i].role === 'tool') run.push(items[i++]);
      i--; parts.push({ role: 'tools', run });
    }
    // 章节、每轮用时、能重试的那条（最后一条回复，没在回、没排队、终端没开着）
    const ch = new Set((meta()[C.id] || {}).ch || []), turnMs = UX.chatTurnMs(C.msgs);
    const lastA = [...C.msgs].reverse().find((m) => m.role === 'assistant' || m.role === 'user');
    const canRetry = (m) => !C.err && m === lastA && m.role === 'assistant' && !C.running && !C.queue.length && !C.terminalOpen;
    // 从此处分叉（UX-C ①b）：挂在每轮最后一条回复上
    const roundEnd = new Set();
    let lastAns = 0;
    for (const m of C.msgs) { if (m.role === 'assistant') lastAns = m.n; else if (m.role === 'user' && lastAns) { roundEnd.add(lastAns); lastAns = 0; } }
    if (lastAns) roundEnd.add(lastAns);
    const canFork = (m) => !C.err && roundEnd.has(m.n) && !C.running && !C.terminalOpen;
    const chapCls = (m) => (ch.has(m.n) ? ' lp-chap' : '');
    const one = (m) => {
      if (m.role === 'tools') return toolCard(m.run);
      const via = m.via === 'terminal' ? '<span class="lp-via" title="在终端窗口里聊的，关窗后补进来">终端里</span> · ' : '';
      if (m.role === 'user') return `<div class="lp-ask lp-msg${chapCls(m)}" data-n="${m.n}" tabindex="-1"><div class="who">${via}你 · ${esc(time(m.t))}</div><div class="lp-md">${fcMd(m.text)}</div>${msgActs('c:' + m.n, m.text, { edit: '编辑：填回输入框', chap: ch.has(m.n) })}</div>`;
      if (m.role === 'assistant') {
        const ms = turnMs[m.n] && !(C.running && m === lastA) ? ' · 这一轮用时 ' + UX.durText(turnMs[m.n]) : '';
        return `<div class="lp-answer lp-md lp-msg${chapCls(m)}" data-n="${m.n}" tabindex="-1">${UX.linkPaths(fcMd(m.text))}<div class="lp-foot muted">${via}${m.model ? esc(fcModel(m.model)) + (m.why ? ' · ' + esc(m.why) : '') + ' · ' : ''}${esc(time(m.t))}${esc(ms)}</div>${msgActs('c:' + m.n, m.text, { quote: true, retry: canRetry(m), fork: canFork(m), chap: ch.has(m.n) })}</div>`;
      }
      if (m.role === 'job') return jobGroup(m.j);
      return `<div class="lp-sysline${m.err ? ' err' : ''}">${esc(m.text)}</div>`;
    };
    // 压缩分隔线（UX-B §4）：第 k 轮之后压缩过，就在第 k+1 句「你说的」前面画线，点开看摘要；压缩前的内容略淡
    const CP = (C.compactions || []).filter((x) => x && x.turns > 0), lastK = CP.reduce((a, x) => Math.max(a, x.turns), 0);
    const cpLine = (k) => CP.filter((x) => x.turns === k).map((x) => `<details class="lp-compact"><summary><span>已压缩前 ${x.turns} 轮 · ${esc(time(x.at))}</span></summary><div class="lp-md">${fcMd(x.summary || '')}</div></details>`).join('');
    let uc = 0;
    const body = parts.map((m) => {
      const line = m.role === 'user' ? cpLine(uc++) : '';
      const h = one(m);
      return line + (lastK && uc <= lastK ? h.replace('class="', 'class="lp-old ') : h);
    }).join('') + cpLine(uc); // 压缩之后还没说新话：线画在最后
    const waiting = !C.err && !C.running && !C.queue.length && !items.some((m) => m.role === 'assistant' || m.role === 'job');
    // 在回：状态行，用时从你最后一句算（UX-C ④ D）
    const lastU = [...C.msgs].reverse().find((m) => m.role === 'user');
    const tail = (waiting ? `<p class="lp-empty">主控 ${host} 还没有回复。</p>` : '')
      + (!C.err && C.running ? `<div class="lp-status" role="status"><span class="lp-spin" aria-hidden="true"></span><span class="t">主控 ${host} 正在处理</span>${lastU ? `<span class="lp-clock" data-t0="${lastU.t}" data-pre="用时 "></span>` : ''}</div>` : '');
    const shown = nameOf(C.id, C.title || '主控对话'), renamed = shown !== (C.title || '主控对话');
    return `<div class="lp-titlerow"><h1 title="${esc(renamed ? `${shown}\n原标题：${C.title || ''}` : shown)}">${meta()[C.id] && meta()[C.id].pin ? `<span class="lp-pinmark" title="已置顶">${I.pin}</span>` : ''}${esc(shown)}</h1>
        <div class="lp-meta"><span>主控 ${host}</span>${C.slot ? `<span>账号 <span class="mono">${esc(C.slot)}</span></span>` : ''}${C.cwd ? `<span title="${esc(C.cwd)}">项目 ${esc(projName(C.cwd))}</span>` : ''}${C.master === 'agy' ? `<span class="muted" title="只能读、搜项目目录里的文件；改文件、跑命令一律拒绝">只读</span>` : ''}</div>
        ${C.err ? '' : C.terminalOpen ? '<div class="lp-top-acts"><span class="lp-termon" role="status">终端开着 · 关掉窗口回到这里</span></div>' : C.running ? '' : `<div class="lp-top-acts">${C.terminal ? `<button class="btn sm jv-quiet" data-lpt="chat-term" title="${C.master === 'agy' ? '弹一个命令行窗口，用同一个账号接着这个会话。那边是反重力自己的界面：改文件、跑命令它会当面问你，也没有工作流工具。' : '弹一个命令行窗口，用同一个账号、同一个会话接着聊（原始的 Claude Code 界面）。关掉窗口回到这里，那边聊的内容会自动补进来。'}">在终端接着聊</button>` : ''}<button class="btn sm jv-quiet" data-lpt="chat-handoff" title="新开一个对话，换另一家主控（或 Claude 换个账号）接着聊">换个主控接着聊</button><button class="btn sm jv-quiet" data-lpt="chat-del">删除对话</button></div>`}<div class="lp-top-acts">${titleBtns(chatInfoOn())}</div></div>${moved}${body}${tail}${warning}`;
  }
  async function chatSend() {
    const id = C.id, src = draftNow(), { text } = src, att = C.att.slice();
    if (!C.loaded || C.err || C.terminalOpen) return toast('请先刷新对话，确认能继续发送。', 'err');
    if (!text) { toast('先写要说什么', 'err'); src.input.focus(); return; }
    if (tooLong(text, 20000)) return;
    const r = await vps('/flow/chat', { method: 'POST', body: { action: 'send', id, text, ...(att.length && { attachments: att }) } });
    if (!flResultId(r, '对话')) return;
    src.finish();
    const left = (chatAttachments.get(id) || []).slice();
    for (const item of att) { const at = left.indexOf(item); if (at >= 0) left.splice(at, 1); }
    setChatAttachments(id, left);
    if (!onChat(id)) return;
    if (r.queueHold && r.queue?.length) toast('待发内容还在草稿箱，已暂停自动发送。');
    await chatLoad();
  }
  // ---- 发送草稿箱（AX 批 A1）：运行中发的话进这里，在输入框上方一条一行；空时整块不占高度 ----
  // 每行常驻「立即发送 / 编辑 / 删除」，窄栏只剩图标（提示文字在 title 里）；拖动或选中后 Alt+↑/↓ 调序
  function draftsHtml() {
    const rows = C.qi; if (!rows.length && !C.hold) return '';
    if (C.err) return '<p role="status">没能更新草稿箱。请先重新读取对话。</p>';
    const when = C.hold ? '自动发送已暂停，点「立即发送」才发出这条。' : C.running ? UX.DRAFT_MODE.auto.tip : '请先点一条「立即发送」，其余依次自动发。';
    const mode = UX.draftMode(C.hold);
    const seg = ['auto', 'manual'].map((m) => `<button type="button" class="lp-dq-mode" data-lpt="dq-mode" data-v="${m}" aria-pressed="${m === mode}" title="${esc(UX.DRAFT_MODE[m].tip)}">${UX.DRAFT_MODE[m].name}</button>`).join('');
    const btn = (a, ic, name, tip) => `<button type="button" class="lp-dq-b${a === 'dq-del' ? ' del' : ''}" data-lpt="${a}" title="${esc(tip)}" aria-label="${name}">${ic}<span>${name}</span></button>`;
    const sendTip = C.running ? '停掉正在进行的回复，马上发这条' : '马上发这条';
    return `<div class="lp-dq-h"><span class="t">草稿箱 ${rows.length} 条</span><span class="m">${esc(when)}</span><span class="lp-grow"></span>
      <div class="lp-dq-seg" role="group" aria-label="草稿箱发送方式">${seg}</div></div>
      <ol class="lp-dq-list" aria-label="草稿箱：选中一行按 Alt+↑ / Alt+↓ 调序">${rows.map((r) => `<li class="lp-dq" draggable="true" tabindex="0" data-i="${r.i}" data-chat="${esc(C.id)}" data-key="${esc(r.key || '')}" aria-label="草稿 ${r.i + 1}：${esc(r.text.slice(0, 80))}">
        <span class="lp-dq-grip" aria-hidden="true" title="拖动调序（或选中后 Alt+↑ / Alt+↓）">${I.grip}</span><span class="lp-dq-n">${r.i + 1}</span>
        <span class="lp-dq-t" title="${esc(r.text)}">${esc(r.text)}</span>${r.att ? `<span class="lp-dq-att" title="带 ${r.att} 个附件">${I.clip}${r.att}</span>` : ''}
        <span class="lp-dq-acts">${btn('dq-send', I.now, '立即发送', sendTip)}${btn('dq-edit', I.edit, '编辑', '放回输入框改（从草稿箱拿出来）')}${btn('dq-del', I.trash, '删除', '不发了')}</span></li>`).join('')}</ol>`;
  }
  function paintDrafts() {
    const box = $id('lp-drafts'); if (!box) return;
    const html = draftsHtml();
    box.hidden = !html;
    if (box._h === html || T.dqDrag !== undefined) return; // 拖到一半不重画，松手后再画
    const had = box.contains(document.activeElement) && document.activeElement.closest('.lp-dq');
    const focusI = T.dqFocus !== undefined ? T.dqFocus : had ? Number(had.dataset.i) : -1;
    box.innerHTML = html; box._h = html; T.dqFocus = undefined;
    if (focusI >= 0) { const r = box.querySelector(`.lp-dq[data-i="${Math.min(focusI, C.qi.length - 1)}"]`); if (r) r.focus(); }
  }
  // 草稿箱动作：都带 expect（这一行的标识），别的窗口动过同一个队列时后端回 409，这里刷新让你重来
  const dqBusy = new Set();
  async function dq(body) {
    const id = C.id;
    if (!onChat(id) || C.err || dqBusy.has(id)) return;
    dqBusy.add(id);
    try { return await vps('/flow/chat', { method: 'POST', body: { id, ...body } }); }
    catch (e) { if (e.status === 409 && /队列/.test(e.message)) { toast('草稿箱刚在别的窗口改过，已刷新，再点一次', 'err'); return null; } throw e; }
    finally { dqBusy.delete(id); if (onChat(id)) await chatLoad(); }
  }
  async function dqMove(from, to) {
    const r = C.qi[from]; if (!r || to < 0 || to >= C.qi.length || to === from || dqBusy.has(C.id) || C.err) return;
    C.qi = UX.draftMove(C.qi, from, to).map((x, i) => ({ ...x, i })); T.dqFocus = to; paintDrafts();
    await dq({ action: 'queue-move', from, to, ...(r.key !== undefined && { expect: r.key }) });
  }
  async function dqAct(a, b) {
    const id = C.id, version = T.version, running = C.running, rows = JSON.stringify(C.qi);
    const same = () => onChat(id, version) && !C.err && running === C.running && rows === JSON.stringify(C.qi);
    if (!same() || dqBusy.has(id)) return;
    if (a === 'dq-mode') {
      const on = b.dataset.v === 'manual'; if (on === C.hold) return;
      if (!on && C.qi.length && !await ask('恢复自动发送？', UX.draftResume(C.qi.length, running))) return;
      if (!same() || on === C.hold) return toast('待发消息或运行状态变了，请重新核对。', 'warn');
      return dq({ action: 'queue-hold', on });
    }
    const li = b.closest('.lp-dq'), i = li ? Number(li.dataset.i) : -1, r = C.qi[i];
    if (!r || li.dataset.chat !== id || li.dataset.key !== (r.key || '')) return toast('草稿箱有变化，请重新选择。');
    const ex = r.key !== undefined ? { expect: r.key } : {};
    if (a === 'dq-del') return dq({ action: 'unqueue', i, ...ex });
    if (a === 'dq-send') {
      if (UX.draftAskDue(running)) {
        const v = await ask('立即发送这条？', { text: '会停掉正在进行的回复，然后马上发这条。其余草稿保持原顺序。', fields: [{ name: 'no', type: 'checkbox', label: '不再问' }], ok: '停掉并发送' });
        if (!v) return;
        if (!same()) return toast('对话或待发内容有变化，请重新选择。');
        if (v.no) UX.draftAskOff();
      }
      return dq({ action: 'queue-send', i, ...ex });
    }
    if (a === 'dq-edit') {
      const d = await dq({ action: 'queue-take', i, ...ex }); if (!d) return;
      const t = d.taken || d;
      if ((d.id && d.id !== id) || typeof t.text !== 'string') return toast('没有收到原消息，请刷新原对话的草稿箱核对。', 'err');
      const key = 'c:' + id, input = onChat(id) ? $id('lp-input') : null;
      const cur = input ? input.value : UX.draftGet(key), full = cur ? cur + '\n\n' + t.text : t.text;
      setChatAttachments(id, (chatAttachments.get(id) || []).concat(Array.isArray(t.attachments) ? t.attachments : []));
      UX.draftPut(key, full);
      if (!input) { toast('消息和附件已放回原对话的输入框。'); return; }
      input.value = full; input.dispatchEvent(new Event('input', { bubbles: true }));
      if (onChat(id, version)) { input.focus(); input.selectionStart = input.selectionEnd = full.length; }
      paintChat();
      toast(full.length > 20000 ? '已保留两段全文。合起来超过 20000 个字符，请分开发。' : '已放回输入框，改完再发。');
    }
  }
  async function chatAct(a, b) {
    const id = C.id, version = T.version;
    const same = () => onChat(id, version) && !C.err;
    if (!same()) return;
    if (a === 'stop') await vps('/flow/chat', { method: 'POST', body: { action: 'stop', id } });
    if (a === 'unq') await vps('/flow/chat', { method: 'POST', body: { action: 'unqueue', id, i: Number(b.dataset.i) } });
    if (a === 'chat-term') { await vps('/flow/chat', { method: 'POST', body: { action: 'terminal', id } }); toast('终端窗口已打开，聊完回这里再发', 'ok'); }
    if (a === 'chat-handoff') {
      // 换个主控接着聊（第 8 批 T7）：另一家（Claude ↔ 反重力），或 Claude 同家换账号；新开对话、首条带上这里的进展
      if (!T.masters) await loadMasters();
      if (!same()) return;
      const other = C.master === 'agy' ? 'claude' : 'agy';
      const opts = [];
      if (other === 'claude' || agyOK()) opts.push([other + '|', (other === 'agy' ? '反重力' : 'Claude') + ' 主控（换一家）']);
      if (C.master !== 'agy') for (const s of (FL.link || []).map((x) => x.slot).filter((s) => s && s !== C.slot).slice(0, 5)) opts.push(['claude|' + s, `Claude 主控 · 账号 ${s}`]);
      if (!opts.length) return toast(other === 'agy' ? '反重力没装或没登录，也没有别的 Claude 账号可换' : '没有别的主控可换', 'err');
      const v = await ask('换个主控接着聊？', { text: '会新开一个对话，第一条自动带上这里最后几轮和工作流现状，写明之前是谁在主控。已派的单照跑，这个对话留着；之后在这里发的话会转到新对话。', fields: [{ name: 'to', label: '换成', value: opts[0][0], options: opts }], ok: '换过去' });
      if (!v) return;
      if (!same()) return toast('已切换对话，这次换主控没有执行。', 'warn');
      if (C.running || C.terminalOpen) return toast(C.terminalOpen ? '终端里正在聊，请先关掉终端再换主控。' : '主控正在回复中，等这一轮结束或先点停止再换主控。', 'warn');
      const [to, slot] = String(v.to).split('|');
      const r = await vps('/flow/chat', { method: 'POST', body: { action: 'handoff', id, master: to, ...(slot && { slot }) } });
      if (!flResultId(r, '对话')) return;
      toast(`已换成 ${to === 'agy' ? '反重力' : 'Claude'} 主控接着聊`, 'ok');
      loadChats(); if (same()) return openChat(r.id);
      return;
    }
    if (a === 'chat-del') {
      if (!await ask('删除这个主控对话？', { text: '会删掉对话记录和草稿箱，已派出的任务会保留。', ok: '删除', cancel: '保留对话' })) return;
      if (!same()) return toast('已切换对话，这次删除没有执行。', 'warn');
      if (C.running || C.terminalOpen) return toast(C.terminalOpen ? '终端里正在聊，请先关掉终端再删除。' : '主控正在回复中，等这一轮结束或先点停止再删除。', 'warn');
      const r = await vps('/flow/chat', { method: 'POST', body: { action: 'delete', id } });
      if (!r?.ok) return toast('没收到删除结果，请刷新对话列表核对。', 'err');
      chatAttachments.delete(id);
      T.chats = T.chats.filter(c => c.id !== id);
      if (!same()) return;
      ++C.seq; clearTimeout(C.poll);
      T.chat = null; put('lp.chat', ''); return openNew();
    }
    if (same()) return chatLoad();
  }

  const sending = new Set();
  async function send(btn) {
    const key = UX.draftKey(T.mode, T.job, T.chat);
    if (btn.disabled || btn.classList.contains('busy') || sending.has(key)) return;
    sending.add(key);
    btn.classList.add('busy'); btn.disabled = true;
    let retry = null;
    try { await (T.mode === 'new' ? sendNew() : T.mode === 'chat' ? chatSend() : sendFollow()); }
    catch (e) { retry = dirNotOpen(e); if (!retry) toast(typeof friendlyErr === 'function' ? friendlyErr(e) : e.message, 'err'); }
    finally { sending.delete(key); btn.classList.remove('busy'); btn.disabled = false; if (T.mode === 'task' || T.mode === 'chat') paint(); }
    if (retry && await retry) toast('已添加文件夹。请先核对目录和草稿，再点发送。');
  }
  // 选的文件夹不在主目录、也不在本机节点的项目里：不只是一闪而过的报错，弹窗说清楚，一键加成项目。
  // 认出来返回一个 Promise（加成功 → true），认不出返回 null 让调用方照常报错。Code 会话页（loop-code.js）也用它
  const DIR_NOT_OPEN = /(?:这个文件夹还没开放给回环|目录要在主目录或本机节点开放的项目里)：([^\n]+)/;
  function dirNotOpen(e) {
    const m = DIR_NOT_OPEN.exec(String(e && (e.message || e.error) || ''));
    if (!m) return null;
    const dir = m[1].trim();
    return (async () => {
      const ok = await ask('这个文件夹还没开放给回环', { html: `<span class="mono">${esc(dir)}</span><br>请只添加要处理的工作文件夹，不要选系统、账号或配置目录。之后可以到「设置 → 这台电脑」移除。`, ok: '把它加成项目' });
      return !!(ok && await addLocalProject(dir).catch((err) => { toast(friendlyErr(err), 'err'); return ''; }));
    })();
  }
  window.lpDirNotOpen = dirNotOpen;
  // 「更多」：把写了一半的字带到工作流派单页
  // 还没有项目：直接打开本机节点设置、加一行空项目（在工作流派单页「本机节点」卡片里）
  // 添加本地项目（主页项目菜单、空状态、设置页共用）：就地弹系统的选文件夹窗口 → 加成本机节点的项目 → 等它报到后在项目里选上。
  // 弹不出窗口（非 Windows / PowerShell 坏了）退回手填路径；加不上（选了仓库里面的子文件夹、受保护目录）用大白话说清楚怎么办；不是 git 仓库也能加，第一次派任务时自动建快照
  const ADD_HELP = [
    [/仓库最外层|git 仓库|Git 元数据/, '选的是某个 git 仓库里面的子文件夹。改动要按整个仓库审阅、合并，请选仓库最外层那一级（里面有 <code>.git</code> 的那个文件夹）。'],
    [/受保护目录/, '不能选用户目录本身、AppData，或 .claude / .codex 这些放登录信息的地方。换一个存放工作资料的文件夹。'],
    [/绝对路径|完整路径/, '要填完整路径，比如 <code>G:\\work\\my-app</code>。'],
  ];
  async function addLocalProject(preset) {
    const version = T.version, before = T.form.project;
    let dir = typeof preset === 'string' ? UX.folderPath(preset) : ''; // 点按钮时会传进事件对象，只认字符串
    if (!dir) try { dir = (await nodeApi({ action: 'pick-dir' })).path || ''; if (!dir) return ''; }
    catch (e) {
      const v = await ask('添加本地项目', { text: friendlyErr(e) + '\n' + UX.folderHelp,
        fields: [{ name: 'path', label: '文件夹路径', required: true }], ok: '添加' });
      dir = v && UX.folderPath(v.path); if (!dir) return '';
    }
    let r;
    try { r = await nodeApi({ action: 'add-project', path: dir }); }
    catch (e) {
      const m = friendlyErr(e), help = (ADD_HELP.find(([re]) => re.test(m)) || [])[1];
      await ask('没能添加这个文件夹', { html: `<span class="mono">${esc(dir)}</span><br>${help || esc(m)}`, ok: '知道了' }); // guard:ok help 是 ADD_HELP 里的常量 HTML，否则 esc(m)
      return '';
    }
    const p = r?.config?.projects?.find((x) => x.id === r.added);
    if (!p || !r.config.name || p.parent) { toast('没确认文件夹是否添加成功，请到设置里核对。', 'err'); return ''; }
    if (!r.config.enabled) { toast('已保存文件夹，但这台电脑还没启用。请到「设置 → 这台电脑」打开「让这台电脑干活」，再回来选文件夹。', 'warn'); return ''; }
    const want = 't:' + r.config.name + '/' + p.id;
    toast('正在等这台电脑更新文件夹列表…');
    // 只在本次添加的项目确实可选时才报告就绪。上报慢、离线或切走都不能代选别处。
    const until = Date.now() + 10000;
    for (let i = 0; i < 10 && Date.now() < until; i++) {
      if (typeof loadFlow === 'function') await loadFlow().catch(() => {});
      const n = FL.nodes?.find(x => x.name === r.config.name), target = projectOf(want);
      if (n?.online && projectOK(want) && (!p.path || target.path === p.path)) {
        if (T.mode === 'new' && version === T.version && (before === T.form.project || !before && T.form.project === want)) {
          selectProject(want); syncProjects(true); T.html = {}; paintNew();
        }
        toast(`文件夹「${p.label || p.id}」可以用了。请核对选中的目录。`, 'ok');
        return want;
      }
      await new Promise((res) => setTimeout(res, 1000));
    }
    toast('文件夹已保存，但还没在列表里看到它。草稿还在，请稍后刷新，重新选择文件夹。', 'warn');
    return '';
  }
  async function usePlayground() {
    if (T.pgBusy) return '';
    const call = typeof globalThis.api === 'function' ? globalThis.api : null;
    if (!call) { toast('当前环境不支持创建练习文件夹', 'err'); return ''; }
    const version = T.version;
    T.pgBusy = true;
    try {
      const r = await call('/api/practice-folder', { method: 'POST', body: {} });
      if (!r || !r.path) throw Error('没有拿到练习文件夹路径');
      const want = r.added ? 't:local-pc/' + r.added : 'd:' + r.path;
      if (typeof loadFlow === 'function') await loadFlow().catch(() => { /* 列表稍后会自动同步 */ });
      if (T.mode === 'new' && version === T.version) {
        selectProject(projectOK(want) ? want : 'd:' + r.path);
        syncProjects(true);
        T.html = {}; paintNew();
        const inp = $id('lp-input');
        if (inp && r.example && !inp.value.trim()) {
          inp.value = r.example;
          UX.draftPut(inp.dataset.dk || UX.draftKey(T.mode, T.job, T.chat), r.example);
          inp.dispatchEvent(new Event('input', { bubbles: true }));
          inp.focus();
          inp.setSelectionRange(inp.value.length, inp.value.length);
        }
      }
      toast('已备好练习文件夹（含文档、脚本、两段示例视频和字幕），可以直接试试', 'ok');
      return r.path;
    } catch (e) {
      toast(friendlyErr(e), 'err');
      return '';
    } finally {
      T.pgBusy = false;
    }
  }
  window.lpAddProject = addLocalProject;
  const noProj = () => !(FL.nodes || []).some((n) => n.name !== 'vps' && n.projects?.some((p) => !p.parent && pProjAllowed(n, p)));
  function more() {
    const text = (document.getElementById('lp-input') || {}).value || '';
    const d = T.mode === 'task' && FL.detail[T.job];
    leave(); agView('dispatch');
    if (d && d.id) { if (typeof flFill === 'function') flFill(d); }
    const p = document.getElementById('fl-prompt');
    if (text.trim()) p.value = text;
    p.scrollIntoView({ block: 'center' }); p.focus();
    lpRender();
  }

  // ---- 主页输入框下面那行（pk）：左「项目」（底部能直接添加本地项目），右「模型」（先选哪家，再选模型和思考强度） ----
  // 数据都还在藏起来的 #lp-c-exec / #lp-c-proj 和派单表单里；模型、强度按家存在 flMdl.<家>，和派单页记的是同一份
  const PK = { open: '', more: false, tpl: false, sub: null, sheet: null }; // sub：右边开着思考强度二级菜单的那个模型（'' 是「自动」那一行，null 是没开）
  const menuBox = () => (PK.sheet && !PK.sheet.closed ? PK.sheet.bodyEl : $id('lp-pkm'));
  sec.addEventListener('change', (e) => { if (e.target.id === 'lp-c-acc') { T.form.account = e.target.value; paintRing(); } });
  const famOpts = () => [...(($id('lp-c-exec') || {}).options || [])].filter((o) => o.value);
  const famName = (v) => { const o = famOpts().find((x) => x.value === v); return o ? o.textContent.replace(/（.*$/, '').trim() : exName(v); };
  // 主控也能指定模型：Claude 用对话里同一份清单（FC_MODELS）；反重力要控制面报了 setModel 才能换（会话里切模型），否则只用它的默认
  const agyCanModel = () => Boolean(T.mCaps && T.mCaps.agy && T.mCaps.agy.setModel);
  function masterModels(v) {
    // 主控也能选思考强度（AX 批）：Claude 是 claude --effort 的 low…max；反重力用 /flow/models 报的每个模型自己的几档（会话里设 thought_level）
    if (v === CHAT) return UX.claudeModels(typeof FC_MODELS === 'object' ? FC_MODELS : []);
    if (v !== CHAT_AGY || !agyCanModel()) return [];
    // 节点刚连上时反重力的清单常常还没读好（agy models 要 20–30 秒）：读回空清单 30 秒后再读一次，不一直卡在只有「默认」
    const stale = T.agyMdl && !T.agyMdl.length && Date.now() - (T.agyMdlAt || 0) > 30e3;
    if ((!T.agyMdl || stale) && !T.agyMdlBusy) { T.agyMdlBusy = true; modelList('agy').then((L) => { T.agyMdl = L || []; T.agyMdlAt = Date.now(); T.agyMdlBusy = false; if (PK.open === 'model') renderMenu(); paintPicks(); }); }
    return T.agyMdl || [];
  }
  function curPick() {
    const v = ($id('lp-c-exec') || {}).value || '';
    if (!v) return { v, model: '', effort: '', list: [], effs: [] };
    // 反重力的清单还没读回来时先信上次选的（控制面换不动会照默认跑并说一声），免得一打开就发的那一条丢了选择
    if (isChat(v)) {
      const list = masterModels(v), [m, e] = store.get('flMdl.' + v, ['', '']);
      const model = list.some((x) => x.id === m) || (m && v === CHAT_AGY && agyCanModel() && !T.agyMdl) ? m : '';
      const mm = list.find((x) => x.id === model), effs = UX.effSort(mm ? mm.efforts : list.flatMap((x) => x.efforts || []));
      return { v, model, effort: effs.includes(e) || (!list.length && e) ? e || '' : '', list, effs };
    }
    const list = FL.mdlFor === v ? (FL.mdl || []) : [];
    const [m, e] = T.form.pick || store.get('flMdl.' + v, ['', '']);
    const mm = list.find((x) => x.id === m);
    const model = m || (flProvOf(v) ? list[0]?.id || '' : '');
    const effs = UX.effSort(mm ? mm.efforts : list.flatMap((x) => x.efforts || []));
    return { v, model, effort: e || '', list, effs, missing: Boolean((m && !mm && (list.length || flProvOf(v))) || (e && list.length && !effs.includes(e))) };
  }
  // 选好的模型 / 强度写进派单表单（发送时用的是表单的值）；表单还没读到这家的列表时，等 flModels 读完它自己按 flMdl 取
  function applyPick(model, effort) {
    const v = $id('lp-c-exec').value;
    if (!isChat(v)) T.form.pick = [model, effort];
    store.set('flMdl.' + v, [model, effort]);
    if (isChat(v) || FL.mdlFor !== v) return; // 主控的模型发送时直接带上，不进派单表单
    const fm = $id('fl-model'); fm.value = model; if (fm.value !== model) fm.value = '';
    flEfforts();
    const fe = $id('fl-effort'); fe.value = effort; if (fe.value !== effort) fe.value = '';
  }
  function paintPicks() {
    const bp = $id('lp-pk-proj'), bm = $id('lp-pk-model'), pj = $id('lp-c-proj');
    if (!bp || !bm || !pj) return;
    const o = pj.selectedOptions[0], none = !o || !o.value;
    bp.querySelector('.lp-pk-t').textContent = none ? (T.form.project ? '原文件夹不可用，请重选' : pInPhone() ? '到电脑上允许一次' : '添加项目') : o.textContent;
    bp.title = none ? (T.form.project ? '找不到 ' + T.form.project.slice(2) + '，请点这里重新选择' : pInPhone() ? '还没有允许过的文件夹，请到电脑上允许一次' : '还没有项目：点这里添加本地项目文件夹') : '项目：' + (o.title || o.textContent) + '（点开换项目或添加本地项目）';
    bp.classList.toggle('need', none);
    const p = curPick();
    bm.querySelector('.lp-pk-t').textContent = !p.v || p.missing ? (T.form.exec ? '请重选模型' : '选择 AI') : isChat(p.v) ? famName(p.v) + (p.model ? ' · ' + ((p.list.find((x) => x.id === p.model) || {}).name || UX.modelName(p.model)) : '') + (p.effort ? ' · ' + UX.effName(p.effort) : '') : UX.pickLabel(famName(p.v), p.model, p.effort);
    bm.classList.toggle('need', !p.v || Boolean(p.missing));
    const mode = $id('lp-c-mode'), bperm = $id('lp-pk-perm');
    globalThis.flowMemory?.showLocks($id('lp-locks'), !none && !isChat(p.v) && mode?.value === 'write' && projectTarget(pj.value));
    if (mode && bperm) {
      bperm.hidden = mode.hidden;
      const fine = $id('lp-fine');
      if (fine) fine.textContent = mode.hidden ? '主控只能看这台电脑上的文件夹。要用其他电脑，请直接派单。'
        : mode.value === 'read' ? '这一单只看文件，不会修改。要改文件，请点「只读」切换到「可改文件」。'
          : '这一单可以改文件。请看完改动再批准。';
      const [, label, note] = PERMS.find(([v]) => v === mode.value) || PERMS[0];
      bperm.querySelector('.lp-pk-t').textContent = label; bperm.title = '权限：' + note + '（点开切换）';
    }
    paintRing();
    if (PK.open) renderMenu();
  }
  const mItem = (act, val, label, note, on, key) => `<button type="button" class="lp-mi${on ? ' on' : ''}" role="menuitemradio" aria-checked="${on}" data-lpt="${act}" data-v="${esc(val)}"><span class="lp-mi-t">${esc(label)}${note ? `<small>${esc(note)}</small>` : ''}</span>${on ? I.check : key ? `<kbd class="lp-mk">${esc(key)}</kbd>` : ''}</button>`;

  // 权限（这一单）：数据在藏起来的 #lp-c-mode；菜单开着时按 1 / 2 直接选
  const PERMS = [['write', '可改文件', '允许 AI 提出改动，请看完再批准'], ['read', '只读', '只看文件、给结论，不改文件']];
  function permMenu() {
    const cur = $id('lp-c-mode').value;
    return '<div class="lp-mh">权限 · 这一单</div>' + PERMS.map(([v, l, n], i) => mItem('pk-perm', v, l, n, v === cur, String(i + 1))).join('');
  }

  // 额度小圆环：这家下一单会用的号（指定了账号就看那个号，自动挑就问 account-rank），圈的是用得最多的那个窗口；点开看各窗口
  const QC = {}; // 'tool:slot' → { at, slot, w, err }
  const QTOOLS = ['claude', 'codex', 'agy'];
  window.addEventListener('lp:acct', () => {
    for (const k of Object.keys(QC)) delete QC[k];
    ++obSeq; T.obAt = 0; T.obNode = undefined; T.masters = null;
    if (T.mode === 'new') { T.agyMdl = null; syncProjects(true); paintNewIntro(); }
  });
  function quotaFor() {
    const v = ($id('lp-c-exec') || {}).value || '', tool = v.split(':')[0];
    if (!QTOOLS.includes(tool) || v.includes(':') || who() === 'chat' || !(S.features && S.features.quotaProbe)) return null;
    const acc = $id('lp-c-acc'), slot = acc && !acc.hidden && acc.value && acc.value !== 'auto' ? acc.value : '';
    return { tool, slot, key: tool + ':' + (slot || '@auto') };
  }
  async function loadQuota(want) {
    const c = QC[want.key] = { ...(QC[want.key] || {}), loading: true };
    let slot = want.slot;
    if (!slot) { try { slot = (await vps('/flow/account-rank?executor=' + want.tool)).slot || ''; } catch { /* 不挑号的版本：看默认号 */ } }
    slot = slot || 'default';
    const q = await vps(want.tool === 'claude' ? `/usage?slot=${encodeURIComponent(slot)}` : `/ai/quota?tool=${want.tool}&slot=${encodeURIComponent(slot)}`)
      .catch((e) => ({ error: 'query_failed', detail: friendlyErr(e) }));
    const r = window.lpQuotaWins ? window.lpQuotaWins(want.tool, q) : null;
    Object.assign(c, { loading: false, at: Date.now(), slot, auto: !want.slot, w: (r && r.w) || [], err: r ? r.err || '' : '读不到额度', reached: (r && r.reached) || '' });
    paintRing(); if (PK.open === 'quota') renderMenu();
  }
  function paintRing() {
    const b = $id('lp-pk-quota'); if (!b) return;
    const want = quotaFor();
    if (!want) { b.hidden = true; if (PK.open === 'quota') closeMenu(); return; }
    const c = QC[want.key];
    if (!c || (!c.loading && Date.now() - c.at > 60e3)) loadQuota(want);
    const ws = c && c.w ? famWins(want.tool, c.w) : [];
    const worst = ws.reduce((a, x) => (Number.isFinite(x.left) && (!a || x.left < a.left) ? x : a), null);
    b.hidden = !worst && !ws.length && !(c && c.err);
    const used = worst ? 100 - worst.left : 0;
    b.querySelector('.fg').setAttribute('stroke-dasharray', `${used} 100`);
    b.classList.toggle('low', Boolean(worst && worst.left <= 15)); b.classList.toggle('mid', Boolean(worst && worst.left > 15 && worst.left <= 40));
    b.classList.toggle('err', Boolean(!worst && (c?.err || ws.length)));
    const label = worst ? `额度：${worst.name}已用 ${used}%` : '额度读不到';
    b.title = label + '（点开看各窗口）'; b.setAttribute('aria-label', label);
  }
  // 反重力按模型家族各算额度（Gemini / Claude·GPT）：选了哪家的模型，圆环和菜单只看那一家；模型自动就都看
  function famWins(tool, w) {
    const m = curPick().model;
    if (tool !== 'agy' || !m) return w;
    const fam = /^gemini/i.test(m) ? /^gemini/i : /^(claude|gpt)/i;
    const hit = w.filter((x) => fam.test(x.name));
    return hit.length ? hit : w;
  }
  function quotaMenu() {
    const want = quotaFor(), c = want && QC[want.key];
    if (!c || (c.loading && !c.at)) return '<div class="lp-mh">额度</div><p class="lp-mempty">读取中…</p>';
    let h = `<div class="lp-mh lp-qh"><span>额度 · ${esc(famName($id('lp-c-exec').value))} · ${esc(c.slot)}</span><button type="button" class="lp-qall" data-lpt="pk-accounts">查看全部 ${I.right}</button></div>`;
    if (c.auto) h += '<p class="lp-qnote">账号自动挑：下一单会用这个号</p>';
    if (c.err && !c.w.length) return h + `<p class="lp-mempty">${esc(c.err)}</p>`;
    h += famWins(want.tool, c.w).map((x) => {
      if (!Number.isFinite(x.left)) return `<p class="lp-qnote">${esc(x.name)} · 额度未知</p>`;
      const u = 100 - x.left; return `<div class="lp-qr"><div class="lp-ql"><span>${esc(x.name)}</span><span class="muted">${x.reset ? esc(UX.resetText(x.reset)) + ' · ' : ''}已用 ${u}%</span></div>
      <div class="lp-qbar"><i class="${x.left <= 15 ? 'low' : ''}" style="width:${u}%"></i></div></div>`; }).join('');
    if (c.reached) h += `<p class="lp-qnote bad">已触顶：${esc(c.reached)}</p>`;
    return h;
  }

  // 「+」：附上文件或图片（Ctrl+U）、用模板开始（新任务）、更多派单选项（工作流派单页）
  function plusMenu() {
    let h = `<button type="button" class="lp-mi" role="menuitem" data-lpt="pk-file">${I.clip}<span class="lp-mi-t">附上文本文件</span><kbd class="lp-mk">Ctrl+U</kbd></button>`;
    if (T.mode === 'new') {
      h += `<button type="button" class="lp-mi lp-mmore" role="menuitem" data-lpt="pk-tpls" aria-expanded="${PK.tpl}">${I.file}<span class="lp-mi-t">用模板开始</span>${PK.tpl ? I.chev : I.right}</button>`;
      if (PK.tpl) {
        const L = T.tpls;
        h += `<div class="lp-mlist">${!L ? '<p class="lp-mempty">读取中…</p>' : !L.length ? '<p class="lp-mempty">还没有模板。在工作流派单页填好一单，点「存成模板」，下次这里一点就填好。</p>'
          : L.map((t) => mItem('pk-tpl', t.id, t.name, [exName(t.job.executor), t.job.mode === 'read' ? '只读' : '可改文件'].filter(Boolean).join(' · '), false)).join('')}</div>`;
      }
    }
    return h + `<div class="lp-msep"></div><button type="button" class="lp-mi" role="menuitem" data-lpt="pk-moreopts">${I.tool}<span class="lp-mi-t">${T.mode === 'new' ? '更多派单选项<small>串几个执行者、填验收命令、等别的单做完、急 / 闲时跑</small>' : '换执行者或项目重新派<small>去工作流派单页，照这一单填好</small>'}</span>${I.right}</button>`;
  }
  async function loadTpls() {
    try { T.tpls = ((await vps('/flow/templates')).list || []); } catch (e) { T.tpls = []; toast('模板读不到：' + friendlyErr(e), 'err'); }
    if (PK.open === 'plus') renderMenu();
  }
  function projMenu() {
    const pj = $id('lp-c-proj'), opts = [...pj.options].filter((o) => o.value && o.value !== '__other');
    let h = '<div class="lp-mh">在哪个项目里做</div>';
    h += opts.length ? opts.map((o) => mItem('pk-proj', o.value, o.textContent, o.title, o.value === pj.value)).join('')
      : (pInPhone() ? '<p class="lp-mempty">还没有允许过的文件夹，请到电脑上允许一次。</p>' : '<p class="lp-mempty">还没有项目。添加一个放文档、素材或代码的文件夹就能开工。</p>');
    if ([...pj.options].some((o) => o.value === '__other')) h += mItem('pk-proj', '__other', '其他目录…', '临时用一次，填个文件夹路径', false);
    const canAdd = !pInPhone() && pCan('POST', '/api/local-node');
    return h + (canAdd ? `<div class="lp-msep"></div><button type="button" class="lp-mi lp-madd" role="menuitem" data-lpt="addproj">${I.plus}<span class="lp-mi-t">添加本地项目<small>选一个要处理的文件夹</small></span></button>` : '')
      + (canAdd && window.lpGithub ? lpGithub.menuItem('data-lpt="ghconnect"') : ''); // 连接 GitHub：克隆授权仓库，完成后在这里选中（loop-github.js）
  }
  function modelMenu() {
    const p = curPick(), fams = famOpts();
    const tab = (o) => `<button type="button" class="lp-fam${o.value === p.v ? ' on' : ''}" role="menuitemradio" aria-checked="${o.value === p.v}" data-lpt="pk-fam" data-v="${esc(o.value)}"${o.disabled ? ' disabled' : ''} title="${esc(o.textContent)}">${esc(famName(o.value))}</button>`;
    const direct = fams.filter((o) => !isChat(o.value)), chats = fams.filter((o) => isChat(o.value));
    let h = `<div class="lp-mh">交给哪家</div><div class="lp-fams">${direct.map(tab).join('') || '<span class="muted small">还没有能用的执行者，先到「AI 账号」登录一家</span>'}</div>`;
    if (chats.length) h += `<div class="lp-mh">或者交给主控<small>先和你商量，再拆成几单派给上面几家</small></div><div class="lp-fams">${chats.map(tab).join('')}</div>`;
    if (FL.paygError) h += '<button type="button" class="lp-mi" data-lpt="pk-payg" role="menuitem">没有读到按量账号，点这里重试</button>';
    if (!p.v) return h + (T.form.exec ? '<p class="lp-mempty">原来的服务用不了。请重新选择，或到「AI 账号」检查登录。</p>' : '');
    if (p.missing) h += '<p class="lp-mempty">原模型或思考强度用不了，请重新选择。</p>';
    // 下面按 12-09 用户给的样子：模型一列（选中打勾，其余右边写数字键 1…9）→ 分隔线 →「思考强度  中等 ›」→「更多模型 ›」；后两行指上去 / 点一下在旁边开二级菜单
    let top, rest, first;
    if (isChat(p.v)) {
      h += `<div class="lp-msep"></div><div class="lp-mh">模型<small>主控自己用的；拆出去的单还是按活挑执行者和模型</small></div>`;
      if (p.v === CHAT_AGY && !agyCanModel()) return h + '<p class="lp-mempty">反重力主控现在只能用它的默认模型；控制面更新后这里就能选。</p>';
      if (p.v === CHAT_AGY && !T.agyMdl) return h + '<p class="lp-mempty">正在读反重力的模型…</p>';
      top = p.list.slice(0, 5); rest = p.list.slice(5);
      first = { id: '', name: p.v === CHAT ? '账号默认' : '默认', note: p.v === CHAT ? '跟着这个 Claude 账号的默认模型' : '反重力自己的默认模型' };
    } else {
      if (FL.mdlFor !== p.v || FL.mdlLoading) return h + '<p class="lp-mempty">正在读这家的模型…</p>';
      ({ top, rest } = UX.modelGroups(p.list));
      first = flProvOf(p.v) ? null : { id: '', name: '自动', note: '按活的难易挑，拿不准就选这个' };
      h += '<div class="lp-msep"></div><div class="lp-mh">模型</div>';
    }
    let k = 0;
    h += [first, ...top].filter(Boolean).map((x) => mdlRow(p, x, ++k)).join('');
    const effs = effsOf(p, p.model), more = rest.find((x) => x.id === p.model);
    // 这两行钉在菜单底部（菜单长了要滚动时也一直看得见，二级菜单就挨着它开；窄屏抽屉里点一下原地展开）
    if (effs.length || rest.length) {
      const inlineSub = pNarrow();
      h += '<div class="lp-mfoot"><div class="lp-msep"></div>'
        + (effs.length ? subRow('eff', '思考强度', p.effort ? UX.effName(p.effort) : '默认')
          + (inlineSub && PK.sub === 'eff' ? `<div class="lp-sheet-sub" role="group" aria-label="思考强度">${effMenu()}</div>` : '') : '')
        + (rest.length ? subRow('more', '更多模型', more ? (more.name || UX.modelName(more.id)) : '')
          + (inlineSub && PK.sub === 'more' ? `<div class="lp-sheet-sub" role="group" aria-label="更多模型">${moreMenu()}</div>` : '') : '')
        + '</div>';
    }
    return h;
  }
  // 模型一行：选中的打勾，其余前 9 个右边写数字（菜单开着时按数字键直接选）
  function mdlRow(p, x, k) {
    const on = x.id === p.model, name = x.name || UX.modelName(x.id), note = x.note !== undefined ? x.note : UX.modelNote(x);
    return `<button type="button" class="lp-mi lp-mdl${on ? ' on' : ''}" role="menuitemradio" aria-checked="${on}" data-lpt="pk-mdl" data-v="${esc(x.id)}"${k ? ` data-k="${k}"` : ''}><span class="lp-mi-t">${esc(name)}${note ? `<small>${esc(note)}</small>` : ''}</span>${on ? I.check : k && k <= 9 ? `<span class="lp-mi-k" aria-hidden="true">${k}</span>` : ''}</button>`;
  }
  // 「思考强度 / 更多模型」这种开二级菜单的行：右边写现在的值和「›」
  const subRow = (sub, label, val) => `<button type="button" class="lp-mi lp-msub${PK.sub === sub ? ' sub' : ''}" role="menuitem" aria-haspopup="menu" aria-expanded="${PK.sub === sub}" data-lpt="pk-sub" data-v="${sub}" data-sub="${sub}"><span class="lp-mi-t">${esc(label)}</span>${val ? `<span class="lp-mi-e">${esc(val)}</span>` : ''}<span class="lp-mi-go">${I.right}</span></button>`;
  // 某个模型能选哪几档思考强度；「自动 / 默认」那一行给这家所有模型的并集
  const effsOf = (p, id) => { const m = p.list.find((x) => x.id === id); return UX.effSort(id ? (m ? m.efforts : []) : p.list.flatMap((x) => x.efforts || [])); };
  function effMenu() {
    const p = curPick();
    return `<p class="lp-mtip">投入程度越高，回复越详尽，但耗时越长，也会更快用掉额度。</p>`
      + UX.effRows(effsOf(p, p.model)).map((r) => { const on = r.v === p.effort;
        return `<button type="button" class="lp-mi lp-eff${on ? ' on' : ''}" role="menuitemradio" aria-checked="${on}" data-lpt="pk-eff" data-v="${esc(r.v)}"><span class="lp-mi-t">${esc(r.name)}${r.badge ? `<span class="lp-mbadge">${esc(r.badge)}</span>` : ''}${r.warn ? `<span class="lp-mbadge warn">⚠ ${esc(r.warn)}</span>` : ''}</span>${on ? I.check : ''}</button>`; }).join('');
  }
  function moreMenu() {
    const p = curPick(), rest = isChat(p.v) ? p.list.slice(5) : UX.modelGroups(p.list).rest;
    return '<div class="lp-mh">更多模型</div>' + rest.map((x) => mdlRow(p, x, 0)).join('');
  }
  const tbarH = () => { const root = document.documentElement; return root.classList.contains('has-tbar') ? parseFloat(getComputedStyle(root).getPropertyValue('--tbh')) || 0 : 0; };
  // P1 纯函数（不碰 DOM）：判断鼠标从 prev 移到 curr 是否朝二级菜单 rect 走（落在 prev 与 rect 近侧上下两角围成的三角形内）
  function towardSubMenu(prev, curr, rect) {
    if (!prev || !curr || !rect) return false;
    const px = Number(prev.x), py = Number(prev.y);
    const cx = Number(curr.x), cy = Number(curr.y);
    const left = Number(rect.left), top = Number(rect.top);
    const right = rect.right !== undefined ? Number(rect.right) : left + Number(rect.width || 0);
    const bottom = rect.bottom !== undefined ? Number(rect.bottom) : top + Number(rect.height || 0);
    if (![px, py, cx, cy, left, right, top, bottom].every(Number.isFinite)) return false;
    if (right <= left || bottom <= top) return false;
    if (cx >= left && cx <= right && cy >= top && cy <= bottom) return true;
    let b, c;
    if (px < left) {
      if (cx <= px) return false;
      b = { x: left, y: top };
      c = { x: left, y: bottom };
    } else if (px > right) {
      if (cx >= px) return false;
      b = { x: right, y: top };
      c = { x: right, y: bottom };
    } else if (py < top) {
      if (cy <= py) return false;
      b = { x: left, y: top };
      c = { x: right, y: top };
    } else if (py > bottom) {
      if (cy >= py) return false;
      b = { x: left, y: bottom };
      c = { x: right, y: bottom };
    } else {
      return false;
    }
    const cross = (o, u, v) => (u.x - o.x) * (v.y - o.y) - (u.y - o.y) * (v.x - o.x);
    const p = { x: cx, y: cy }, a = { x: px, y: py };
    const d1 = cross(p, a, b), d2 = cross(p, b, c), d3 = cross(p, c, a);
    return !((d1 < 0 || d2 < 0 || d3 < 0) && (d1 > 0 || d2 > 0 || d3 > 0));
  }
  let subT = 0;
  let subWant = null;
  const SUB_STALL_MS = 300;
  const SUB_OPEN_MS = 50;
  // 参考点取 12px 以前的：4px 时坐标取整的 ±1px 就是十几度的角度误差，慢速斜移会被判成不朝二级菜单走。
  // 1px 一步也要留得住 12px 以前的点，所以采样留 16 个。
  const SUB_TRAIL_MAX = 16;
  const SUB_MIN_DIST = 12;
  const subTrail = [];
  function clearSubT() {
    clearTimeout(subT);
    subT = 0;
    subWant = null;
  }
  function pushSubPoint(e) {
    const x = Number(e?.clientX), y = Number(e?.clientY);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    const last = subTrail.length ? subTrail[subTrail.length - 1] : null;
    if (last && last.x === x && last.y === y) return { same: true, prev: last, curr: { x, y } };
    // 慢速斜移可能出现纯竖向 1px 步进：优先取距当前点 ≥ SUB_MIN_DIST 的最近采样，不够远时退到最早采样
    let prev = null;
    for (let i = subTrail.length - 1; i >= 0; i--) {
      const p = subTrail[i];
      if (Math.hypot(x - p.x, y - p.y) >= SUB_MIN_DIST) { prev = p; break; }
    }
    if (!prev && subTrail.length) prev = subTrail[0];
    subTrail.push({ x, y });
    if (subTrail.length > SUB_TRAIL_MAX) subTrail.shift();
    return { same: false, prev, curr: { x, y } };
  }
  function movingTowardSub(pt) {
    if (!pt || !pt.prev) return false;
    const s = $id('lp-pkm2');
    if (!s || s.hidden || typeof s.getBoundingClientRect !== 'function') return false;
    return towardSubMenu(pt.prev, pt.curr, s.getBoundingClientRect());
  }
  const SUB_W = 280; // 思考强度那一层第一行是一句说明，窄了要折成三行
  // 二级菜单跟着主菜单里那一行走：主菜单重画、滚动、窗口变大小都重新摆；那一行不在了（换了家、收起了「更多模型」）就收起
  function renderSub(keepHtml) {
    const s = $id('lp-pkm2'), m = $id('lp-pkm'); if (!s) return;
    if (pNarrow()) { s.hidden = true; return; }
    const rowEl = PK.open === 'model' && PK.sub !== null && m && m.querySelector(`[data-sub="${PK.sub}"]`);
    if (!rowEl) { PK.sub = null; s.hidden = true; s.innerHTML = ''; return; }
    if (!keepHtml) { s.innerHTML = PK.sub === 'more' ? moreMenu() : effMenu(); s.setAttribute('aria-label', PK.sub === 'more' ? '更多模型' : '思考强度'); }
    s.hidden = false;
    const mr = m.getBoundingClientRect(), rr = rowEl.getBoundingClientRect(), w = Math.min(SUB_W, document.documentElement.clientWidth - 16);
    s.style.width = w + 'px'; s.style.maxHeight = 'none';
    const at = UX.subPlace(mr.left, mr.right, Math.max(mr.top, Math.min(rr.top, mr.bottom - rr.height)), w, s.offsetHeight, document.documentElement.clientWidth, innerHeight, tbarH());
    s.style.maxHeight = at.maxH + 'px'; s.style.left = at.left + 'px'; s.style.top = at.top + 'px';
  }
  function setSub(id) {
    clearSubT();
    if (PK.open !== 'model') id = null;
    PK.sub = id;
    if (id === null) subTrail.length = 0;
    if (pNarrow() && PK.sheet && !PK.sheet.closed) { renderMenu(); return; }
    const m = $id('lp-pkm');
    if (m) m.querySelectorAll('[data-sub]').forEach((b) => { const on = id !== null && b.dataset.sub === id; b.classList.toggle('sub', on); b.setAttribute('aria-expanded', String(on)); });
    renderSub();
  }
  // 菜单按按钮定位：下面放得下就往下开，不然往上开；左右不出窗口（窄屏也能用）
  // 每个菜单：[锚按钮, 标题, 内容, 宽度, 靠左对齐]
  const MENUS = {
    proj: ['lp-pk-proj', '项目', () => projMenu(), 320, true], model: ['lp-pk-model', '模型', () => modelMenu(), 360, false],
    perm: ['lp-pk-perm', '权限', () => permMenu(), 340, false], quota: ['lp-pk-quota', '额度', () => quotaMenu(), 340, false],
    plus: ['lp-pk-plus', '更多', () => plusMenu(), 320, true], title: ['lp-tm', '更多操作', () => titleMenu(), 260, false],
    add: ['lp-am', '在右栏打开', () => addMenu(), 290, false], view: ['lp-vm', '视图设置', () => viewMenu(), 290, false], goto: ['lp-vm', '转到文件', () => gotoMenu(), 380, false],
  };
  // ---- UX-C ⑤ D / E：右栏「+」「⋯」和转到文件 ----
  const curDetail = () => (T.mode === 'task' && FL.detail[T.job]) || null;
  function addMenu() {
    const n = bgJobs(T.job).length, chat = chatOn();
    const it = (v, icon, label, key, dis, note) => `<button type="button" class="lp-mi" role="menuitem" data-lpt="pk-add" data-v="${v}"${dis ? ' disabled' : ''}>${icon}<span class="lp-mi-t">${label}${note ? `<small>${note}</small>` : ''}</span>${key ? `<kbd class="lp-mk">${key}</kbd>` : ''}</button>`;
    return '<div class="lp-mh">在右栏打开</div>' + it('diff', I.diff, '改动', 'Ctrl+Shift+D') + it('file', I.doc, '文件', 'Ctrl+Shift+F') + it('verify', I.check, '验收') + it('log', I.list, '日志') + it('info', I.panel, '概况')
      + '<div class="lp-msep"></div>' + it('bg', I.bg, '后台任务', '', false, n ? `${n} 个在跑或等你处理` : '现在没有别的单在跑')
      + it('ask', I.spark, '问主控这一单', '', !chat, chat ? '在右栏和主控聊，自动带上这一单的情况' : '这个版本没开主控对话');
  }
  function viewMenu() {
    const v = view(), d = curDetail(), has = d && (d.fileList || []).length;
    const tg = (k, icon, label, on, note) => `<button type="button" class="lp-mi" role="menuitemcheckbox" aria-checked="${on}" data-lpt="pk-view" data-v="${k}">${icon}<span class="lp-mi-t">${label}<small>${note}</small></span><span class="lp-mck">${on ? I.check : ''}</span></button>`;
    return `<button type="button" class="lp-mi" role="menuitem" data-lpt="pk-view" data-v="goto"${has ? '' : ' disabled'}>${I.search}<span class="lp-mi-t">转到文件…</span><kbd class="lp-mk">Ctrl+P</kbd></button><div class="lp-msep"></div>`
      + tg('tree', I.tree, '显示文件树', v.tree, '关掉就平铺成小标签') + tg('wrap', I.wrap, '自动换行', wrapOn(), '改动和代码视图一起变') + tg('guides', I.guides, '缩进参考线', v.guides, '代码视图里每级缩进一条竖线');
  }
  const GO = { q: '', i: 0 };
  const gotoList = () => { const d = curDetail(); return UX.gotoRank((d && d.fileList) || [], GO.q).slice(0, 60); };
  function gotoItems() {
    const L = gotoList(); GO.i = Math.max(0, Math.min(GO.i, L.length - 1));
    if (!L.length) return '<p class="lp-none">没有对得上的文件</p>';
    return L.map((f, i) => { const at = f.path.lastIndexOf('/'); return `<button type="button" class="lp-mi lp-gi${i === GO.i ? ' on' : ''}" role="option" id="lp-goto-${i}" aria-selected="${i === GO.i}" tabindex="-1" data-lpt="pk-goto" data-v="${esc(f.path)}"><b class="fl-st ${esc(f.st)}">${esc(f.st)}</b><span class="lp-mi-t mono">${esc(f.path.slice(at + 1))}${at > 0 ? `<small>${esc(f.path.slice(0, at))}</small>` : ''}</span></button>`; }).join('');
  }
  function gotoMenu() {
    return `<div class="lp-gq"><input type="text" id="lp-goto-q" value="${esc(GO.q)}" placeholder="文件名或路径的一部分" aria-label="转到文件：↑↓ 选，Enter 打开" role="combobox" aria-expanded="true" aria-controls="lp-goto-l" aria-activedescendant="lp-goto-${GO.i}" autocomplete="off" spellcheck="false"></div><div id="lp-goto-l" role="listbox" aria-label="改动的文件">${gotoItems()}</div>`;
  }
  function gotoPaint() { // 只换列表，输入框不动
    const l = $id('lp-goto-l'), q = $id('lp-goto-q'); if (!l) return;
    l.innerHTML = gotoItems(); if (q) q.setAttribute('aria-activedescendant', 'lp-goto-' + GO.i);
    const on = l.querySelector('.lp-gi.on'); if (on) on.scrollIntoView({ block: 'nearest' });
  }
  function openGoto() {
    const d = curDetail(); if (!d || !(d.fileList || []).length) return toast('这一单没有改动的文件');
    if (PK.open !== 'goto') { GO.q = ''; GO.i = 0; if (!T.ws || $id('lp-wf').classList.contains('closed')) { T.ws = true; T.html = {}; paint(); } openMenu('goto'); }
    const q = $id('lp-goto-q'); if (q) q.focus();
  }
  // 当前在文件页就开全文，否则跳到它的改动；删掉的文件只能跳改动
  function gotoOpen(path) {
    const d = curDetail(), f = d && (d.fileList || []).find((x) => x.path === path); closeMenu();
    if (!f) return;
    if (T.tab === 'file' && f.st !== 'D') openFile(path); else jumpDiff(path);
    const b = document.getElementById('lp-vm'); if (b) b.focus({ preventScroll: true }); // 键盘打开后焦点别掉到页面上
  }
  function openFile(path) {
    if (T.edit && T.edit.k !== pvKey(T.job, path)) return pvLeaveOk().then((ok) => { if (ok) openFile(path); }); // Ctrl+P / 跳转换文件：没存的先问
    PV.pick[T.job] = path; T.ws = true; T.tab = 'file'; paint();
  }
  function jumpDiff(path) {
    if (!T.ws || T.tab !== 'diff') { T.ws = true; T.tab = 'diff'; T.html = {}; paint(); }
    const pre = sec.querySelector('.lp-diff'); if (!pre) return;
    const h = [...pre.querySelectorAll('span.h[data-f]')].find((s) => s.dataset.f === path)
      || [...pre.querySelectorAll('span.h')].find((s) => s.textContent === 'diff --git a/' + path + ' b/' + path);
    if (!h) return toast('这个文件的改动没显示出来（改动太长只显示了前一部分，或是二进制文件）');
    pre.scrollTop += h.getBoundingClientRect().top - pre.getBoundingClientRect().top - 8;
    h.classList.remove('fl-hit'); void h.offsetWidth; h.classList.add('fl-hit');
    sec.querySelectorAll('.lp-file').forEach((x) => x.setAttribute('aria-current', String(x.dataset.lpFile === path)));
  }
  // 打开右栏的某一页；toggle：已经在那一页就收起（快捷键用）。没改动的单开改动 / 文件 → 空状态
  function openTab(v, toggle) {
    const id = T.job, d = FL.detail[id]; if (!d || !d.id) return toast('这一单还在读取，稍等');
    const wf = $id('lp-wf'), shown = T.ws && wf && !wf.classList.contains('closed');
    if (toggle && shown && T.tab === v) { T.ws = false; T.html = {}; return paint(); }
    const files = d.fileList || [];
    if (v === 'file' && files.length && !pvFiles(d).length) { toast('这一单改的文件都删掉了，没有全文可看'); v = 'diff'; }
    T.emp = !files.length && (v === 'diff' || v === 'file') ? id : '';
    T.ws = true; T.tab = v; T.html = {}; paint();
  }
  // 问主控这一单（对应桌面版的侧边对话）：打开右栏「问主控」页签（UX-C ③）
  function askMaster() {
    closeMenu();
    if (!chatOn()) return toast('这个版本没开主控对话');
    openTab('ask');
    const t = $id('lp-sd-in'); if (t) t.focus();
  }
  // ---- UX-C ③ 并排侧边对话（验收 docs/acceptance/loop-ux-c3.md）：右栏「问主控」，一单配一个主控对话 ----
  // 对话号记在本机 lp.side；发的话前面自动带这一单的情况（第一句全量，之后变了才补变的那段）。只在页签开着时轮询
  const sideSending = new Set();
  const SD = { seq: 0, job: '', id: '', msgs: [], n: 0, running: false, was: false, queue: 0, master: '', title: '', loaded: false, err: '', poll: 0, tick: 0, html: '' };
  const sdKey = (id) => 'side:' + id;
  function sdInfo(id, d) {
    const j = jobOf(id) || {}, vr = d.verifyResult, undone = d.revertedFiles || [];
    // 撤过的单状态仍是 applied：把撤销情况写进状态，主控不用自己去翻 git
    const undo = d.reverted ? '（改动已撤销）' : d.reverting ? '（正在撤销）' : undone.length ? `（已按文件撤销：${undone.slice(0, 10).join('、')}${undone.length > 10 ? ` 等 ${undone.length} 个` : ''}）` : '';
    return { id, title: nameOf(id, d.title || j.title || ''), status: stName(d.status || j.status || '') + undo, executor: exName(d.executor || j.executor || ''),
      cwd: d.cwd || '', files: (d.fileList || []).map((f) => f.path), error: d.error || '',
      verify: d.verify ? { cmd: d.verify, code: vr ? vr.code : null, out: vr ? vr.out || '' : '' } : null, log: d.log || '' };
  }
  // 对话目录：单子在本机节点的项目上就用那个项目（主控能直接看代码），否则用默认目录（后端只认本机目录）
  function sdCwd(d) {
    if (d.node !== 'local-pc' || !d.project) return '';
    const n = (FL.nodes || []).find((x) => x.name === 'local-pc'), p = n && (n.projects || []).find((x) => x.id === d.project);
    return (p && p.path) || '';
  }
  const sdShown = () => { const wf = $id('lp-wf'); return T.mode === 'task' && T.ws && T.tab === 'ask' && Boolean($id('lp-sdc')) && Boolean(wf) && !wf.classList.contains('closed'); };
  function sdReset(id) {
    clearTimeout(SD.poll);
    const m = UX.sideGet()[id];
    Object.assign(SD, { seq: SD.seq + 1, loading: false, hold: false, job: id, id: m ? m.id : '', msgs: [], n: 0, running: false, was: false, queue: 0, master: '', title: '', loaded: false, err: '', poll: 0, html: '' });
  }
  function sideMount(id, d, sel) {
    const box = $id('lp-sdc');
    if (!box || T.tab !== 'ask' || !d || !d.id) { clearTimeout(SD.poll); SD.poll = 0; return; }
    if (SD.job !== id) sdReset(id);
    if (sdShown() && SD.id && (SD.running || SD.err || !SD.loaded) && !SD.poll && !SD.loading) sideLoad(); // 切回这个页签：接着跟
    if (!box.firstChild) {
      box.innerHTML = `<div class="lp-sd-top"><span class="lp-sd-who" id="lp-sd-who"></span>
          <button type="button" class="btn ghost sm" data-lpt="sd-new" id="lp-sd-new" title="这一单另开一个侧边对话；原来的还在新任务页「以前的主控对话」里">另开一个</button><button type="button" class="btn ghost sm" data-lpt="sd-open" id="lp-sd-open" title="去对话页：草稿箱、附件、切模型都在那边">到对话页接着聊</button></div>
        <div class="lp-sd-log" id="lp-sd-log"></div>
        <div class="lp-sd-box"><textarea id="lp-sd-in" rows="2" aria-label="问主控这一单"></textarea>
          <div class="lp-sd-bar"><span class="lp-sd-hint" id="lp-sd-hint"></span><button type="button" class="lp-chip" data-lpt="sd-stop" id="lp-sd-stop" hidden title="停止这一轮">停止</button><button type="button" class="lp-send" data-lpt="sd-send" aria-label="发送">${I.up}</button></div></div>`;
      $id('lp-sd-in').value = UX.draftGet(sdKey(id));
      SD.html = '';
    }
    sidePaint(id, d);
    if (sel) { const t = $id('lp-sd-in'); t.focus({ preventScroll: true }); try { t.setSelectionRange(sel[0], sel[1]); } catch { /* 设不了光标就算了 */ } }
  }
  function sidePaint(id, d) {
    const log = $id('lp-sd-log'); if (!log) return;
    const html = sdLogHtml(id, d);
    if (SD.html !== html) {
      const near = log.scrollHeight - log.scrollTop - log.clientHeight < 80, snap = typeof flSnap === 'function' ? flSnap(log) : null;
      log.innerHTML = html; SD.html = html;
      if (snap) flRestore(log, snap);
      if (near) log.scrollTop = log.scrollHeight;
    }
    const host = SD.master === 'agy' ? '反重力' : 'Claude';
    $id('lp-sd-who').textContent = SD.id ? `主控 ${host}${SD.title ? ' · ' + SD.title : ''}` : '还没开始：第一句会带上这一单的情况';
    $id('lp-sd-who').title = SD.title || '';
    $id('lp-sd-open').hidden = !SD.id; $id('lp-sd-new').hidden = !SD.id;
    $id('lp-sd-stop').hidden = !SD.running || Boolean(SD.err);
    $id('lp-sd-hint').textContent = SD.queue ? `${SD.queue} 条待发，${SD.hold ? '已暂停' : SD.running ? '回完自动发' : '请先发送一条'}。点「到对话页接着聊」查看。` : UX.keyHint(sendKey());
    const t = $id('lp-sd-in');
    t.placeholder = !SD.id ? '问这一单的事：为什么没过、下一步怎么改、要不要批准……' : SD.running ? (SD.hold ? '现在发的只放进草稿箱，自动发送已暂停……' : '它还在回：现在发的先排队，回完自动发……') : '接着问……';
  }
  function sdLogHtml(id, d) {
    if (!SD.id) {
      const pre = UX.sideParse(UX.sideFirst(sdInfo(id, d), '')).ctx;
      return `<div class="lp-sd-intro"><p>在这里问主控这一单的事，不用离开这一页。第一句会自动带上这一单的情况；之后这一单有变化（状态、验收、改动的文件），发的时候再补上变了的那部分。</p>
        <details class="lp-sd-ctx" data-k="sd-pre"><summary>看看会带上什么</summary><pre>${esc(pre)}</pre></details></div>`;
    }
    if (!SD.loaded && !SD.err) return UX.skel('chat', '读取中…');
    const time = (t) => (typeof fcTime === 'function' ? fcTime(t) : '');
    const cards = jobs().filter((j) => j.chat && j.chat === SD.id).map((j) => ({ t: j.createdAt, role: 'job', j }));
    const items = [...SD.msgs, ...cards].sort((a, b) => a.t - b.t), out = [], jobGroup = actGrouper(items);
    for (let i = 0; i < items.length; i++) {
      const m = items[i];
      if (m.role === 'tool') { // 连续的工具调用并成一行
        const run = []; while (i < items.length && items[i].role === 'tool') run.push(items[i++]); i--;
        const s = run.length > 1 ? jvToolSum(run) : null;
        out.push(`<div class="lp-toolline" title="${esc(run.map((x) => x.text).join('\n'))}">${I.tool}<span class="t">${esc(s ? s.text || run.length + ' 条记录' : run[0].text)}</span></div>`);
      } else if (m.role === 'user') {
        const p = UX.sideParse(m.text);
        out.push(`<div class="lp-ask lp-sd-u"><div class="who">你 · ${esc(time(m.t))}</div>${p.kind ? `<details class="lp-sd-ctx" data-k="sd-${esc(m.n)}"><summary>${p.kind === 'first' ? '带上了这一单的情况' : '这一单有变化，补上了最新情况'}</summary><pre>${esc(p.ctx)}</pre></details>` : ''}${p.q.trim() ? `<div class="lp-md">${fcMd(p.q)}</div>` : ''}</div>`);
      } else if (m.role === 'assistant') {
        out.push(`<div class="lp-answer lp-md">${UX.linkPaths(fcMd(m.text))}</div>`);
      } else if (m.role === 'job') {
        out.push(jobGroup(m.j));
      } else out.push(`<div class="lp-sysline${m.err ? ' err' : ''}">${esc(m.text)}</div>`);
    }
    const lastU = [...SD.msgs].reverse().find((m) => m.role === 'user');
    if (SD.err) out.push(`<div class="notice warn" role="status">没能更新，进度可能已变化。${esc(SD.err)} <button class="btn sm" data-lpt="sd-retry">重新读取</button></div>`);
    else if (SD.running) out.push(`<div class="lp-status" role="status"><span class="lp-spin" aria-hidden="true"></span><span class="t">主控正在处理</span>${lastU ? `<span class="lp-clock" data-t0="${lastU.t}"></span>` : ''}</div>`);
    else if (!SD.msgs.some((m) => m.role === 'assistant')) out.push('<p class="lp-empty">主控还没有回复。</p>');
    return out.join('');
  }
  const sideRepaint = () => { if (sdShown() && T.job === SD.job) { sidePaint(SD.job, FL.detail[SD.job] || {}); clocks(); } };
  async function sideLoad() {
    const job = SD.job, id = SD.id, seq = ++SD.seq; if (!id) return;
    const same = () => SD.seq === seq && SD.job === job && SD.id === id;
    clearTimeout(SD.poll); SD.poll = 0;
    SD.loading = true;
    let r;
    try { r = await readChat(id, SD.n); }
    catch (e) {
      if (!same()) return;
      if (/没有这个对话/.test(e.message)) { UX.sideSet(job, null); sdReset(job); toast('原来的侧边对话已经删了，下一句会重新开一个'); }
      else {
        SD.err = friendlyErr(e);
        if (sdShown()) SD.poll = setTimeout(() => { if (same() && sdShown()) sideLoad(); }, 3500);
      }
      return sideRepaint();
    } finally { if (same()) SD.loading = false; }
    if (!same()) return;
    if (r.autoNext) { UX.sideSet(job, { id: r.autoNext }); sdReset(job); return sideLoad(); }
    for (const m of r.msgs) if (m.n > SD.n) { SD.msgs.push(m); SD.n = m.n; }
    Object.assign(SD, { running: Boolean(r.running), queue: (r.queue || []).length, hold: Boolean(r.queueHold), master: r.master === 'agy' ? 'agy' : 'claude', title: r.title || '', loaded: true, err: '' });
    sideRepaint();
    if (SD.running && sdShown()) SD.poll = setTimeout(() => { SD.poll = 0; if (same() && sdShown()) { if (++SD.tick % 3 === 0) loadFlow(); sideLoad(); } }, 1200);
    else if (SD.was && !SD.running) loadFlow();
    SD.was = SD.running;
  }
  async function sideSend() {
    const t = $id('lp-sd-in'), value = t?.value, q = value?.trim(), job = SD.job, d = FL.detail[job], id = SD.id;
    if (!t || T.job !== job || sideSending.has(job)) return;
    if (!q) { toast('先写要问什么', 'err'); t.focus(); return; }
    if (!d?.id || d.loadError || SD.err) return toast('请先重新读取这张任务和对话。');
    const info = sdInfo(job, d), m = UX.sideGet()[job], cwd = sdCwd(d);
    if (!id && d.node && d.node !== 'vps' && !cwd) return toast('主控读不到这张任务的文件夹，请在这台电脑重新选择目录，或直接派单到另一台电脑。', 'err');
    const text = id ? UX.sideNext(m?.sig, info, q) : UX.sideFirst(info, q);
    if (tooLong(text, 20000)) return;
    const body = { action: 'send', text, ...(id ? { id } : { slot: 'auto', ...(cwd && { cwd }), ...(master() === 'agy' && { master: 'agy' }) }) };
    sideSending.add(job);
    try {
      const r = await vps('/flow/chat', { method: 'POST', body });
      if (!flResultId(r, '对话')) return;
      const shown = SD.job === job && T.job === job && sdShown(), active = shown && $id('lp-sd-in');
      if ((active ? active.value : UX.draftGet(sdKey(job))) === value) {
        UX.draftPut(sdKey(job), ''); if (active) active.value = '';
      }
      if ((UX.sideGet()[job]?.id || '') !== id) return;
      UX.sideSet(job, { id: r.id, sig: UX.sideSig(info) });
      if (SD.job === job && SD.id === id) {
        if (id !== r.id) sdReset(job);
        SD.running = Boolean(r.running); SD.hold = Boolean(r.queueHold); SD.queue = r.queue?.length || 0;
        sideRepaint(); if (shown) sideLoad();
      }
    } catch (e) { toast(friendlyErr(e), 'err'); }
    finally { sideSending.delete(job); }
  }
  async function sideAct(a) {
    if (a === 'sd-send') return sideSend();
    if (a === 'sd-retry') return sideLoad();
    if (a === 'sd-open') { if (SD.id) openChat(SD.id); return; }
    if (a === 'sd-stop') {
      const id = SD.id; if (!id) return;
      await vps('/flow/chat', { method: 'POST', body: { action: 'stop', id } });
      if (SD.id === id) return sideLoad();
    }
    if (a === 'sd-new') {
      if (SD.running || sideSending.has(SD.job)) return toast('正在发送或回复，请稍后再另开。');
      UX.sideSet(SD.job, null); sdReset(SD.job); sideRepaint();
      toast('下一句会另开一个对话'); const t = $id('lp-sd-in'); if (t) t.focus();
    }
  }
  function viewAct(k) {
    if (k === 'goto') return openGoto();
    if (k === 'wrap') store.set('flDiffWrap', wrapOn() ? 'nowrap' : 'wrap'); else UX.viewSet({ [k]: !view()[k] });
    T.html = {}; paint(); renderMenu(); // 菜单留着，能接着切别的
    const box = menuBox(), b = box && box.querySelector(`[data-v="${k}"]`); if (b) b.focus();
  }
  // 标题「⋯」（UX-C ④ A）：置顶 P / 重命名 R / 复制编号 C / 归档 A / 删除 D；置顶、归档、改名只记在这台电脑上
  const curId = () => (T.mode === 'chat' ? C.id : T.job);
  function titleMenu() {
    const id = curId(), x = meta()[id] || {}, isJob = T.mode === 'task';
    const s = isJob ? ((FL.detail[id] || {}).status || (jobOf(id) || {}).status || '') : '';
    const noDel = isJob ? live(s) : C.running || C.terminalOpen;
    const it = (a, icon, label, key, dis, note) => `<button type="button" class="lp-mi${a === 'delete' ? ' lp-mdanger' : ''}" role="menuitem" data-lpt="pk-tm" data-v="${a}"${dis ? ' disabled' : ''}>${icon}<span class="lp-mi-t">${label}${note ? `<small>${note}</small>` : ''}</span><kbd class="lp-mk">${key}</kbd></button>`;
    return `<div class="lp-mh">${isJob ? '这一单' : '这个对话'}<small>置顶、归档、改名只记在这台电脑上</small></div>`
      + it('pin', I.pin, x.pin ? '取消置顶' : '置顶', 'P')
      + it('rename', I.edit, '重命名', 'R')
      + it('copy', I.copy, isJob ? '复制单号' : '复制对话号', 'C')
      + it('archive', I.arch, x.arch ? '取消归档' : '归档', 'A', false, isJob ? '左栏不再列出，记录还在' : '最近对话里不再列出')
      + '<div class="lp-msep"></div>' + it('delete', I.trash, isJob ? '删除记录' : '删除对话', 'D', noDel, noDel ? (isJob ? '还在做，先取消再删' : '它还在回，先停下') : '');
  }
  async function titleAct(a) {
    const isJob = T.mode === 'task', id = curId(); if (!id) return;
    closeMenu(true);
    const x = meta()[id] || {};
    if (a === 'copy') { try { await navigator.clipboard.writeText(id); toast('已复制 ' + id); } catch { toast('剪贴板不让写：' + id); } return; }
    if (a === 'delete') {
      if (!isJob) return chatAct('chat-del');
      const b = sec.querySelector(`[data-act="fl-do"][data-a="delete"][data-id="${CSS.escape(id)}"]`);
      return b ? b.click() : toast('这一单现在不能删除（还在做的先取消）'); // 走原来的删除按钮，它自己会先确认
    }
    if (a === 'pin') { UX.metaSet(id, { pin: x.pin ? 0 : Date.now() }); toast(x.pin ? '已取消置顶' : '已置顶', 'ok'); }
    if (a === 'archive') { UX.metaSet(id, { arch: x.arch ? 0 : Date.now() }); toast(x.arch ? '已取消归档' : isJob ? '已归档：左栏不再列出，「全部」里还在' : '已归档', 'ok'); }
    if (a === 'rename') {
      const orig = isJob ? ((jobOf(id) || FL.detail[id] || {}).title || '') : (C.title || '');
      const v = await ask('重命名', { text: '只改这台电脑上看到的名字，单子本身和别的窗口不变。留空恢复原名。', fields: [{ name: 'name', label: '名字', value: nameOf(id, orig) }], ok: '保存' });
      if (!v) return;
      const n = String(v.name || '').trim().slice(0, 80);
      UX.metaSet(id, { name: n && n !== orig ? n : '' });
    }
    T.html = {}; paint(); lpRender();
  }
  // 消息悬停操作条（UX-B #11 / UX-C ④ E）
  function fillInput(text, front) {
    const input = $id('lp-input'); if (!input || input.disabled) return toast(lockedWhy(input, '写'));
    const cur = input.value;
    input.value = front ? text + cur : cur.trim() ? cur.replace(/\s+$/, '') + '\n\n' + text : text;
    input.dispatchEvent(new Event('input', { bubbles: true })); input.focus();
    const at = front ? text.length : input.value.length; input.setSelectionRange(at, at);
  }
  async function msgAct(a, b) {
    const k = b.dataset.k || '', text = TXT.get(k) || '';
    if (a === 'm-copy') return copyText(text);
    if (a === 'm-edit') {
      if (k.startsWith('p:')) { const d = FL.detail[T.job]; if (d && d.id) openNew(d); return; } // 单子：改了再派
      return fillInput(text);
    }
    if (a === 'm-quote') {
      const L = text.trim().split('\n');
      return fillInput(L.slice(0, 12).map((l) => '> ' + l).join('\n') + (L.length > 12 ? '\n> …' : '') + '\n\n', true);
    }
    if (a === 'm-retry') {
      const u = [...C.msgs].reverse().find((m) => m.role === 'user'); if (!u) return toast('前面没有你说的话');
      await vps('/flow/chat', { method: 'POST', body: { action: 'send', id: C.id, text: u.text } });
      return chatLoad();
    }
    if (a === 'm-fork') {
      const n = Number(k.slice(2)), id = C.id, version = T.version;
      if (!(await ask('从这一轮分叉？', { text: '会开一个新对话，留到这一轮为止，原对话不动。能原样接上就接上（含工具调用），接不上新对话的第一句会带上前面的对话记录。', ok: '分叉' }))) return;
      if (!onChat(id, version) || C.running || C.terminalOpen || C.err) return;
      try {
        const r = await vps('/flow/chat', { method: 'POST', body: { action: 'fork', id, n } });
        if (!flResultId(r, '对话')) return;
        toast('已分叉，可在对话列表里查看。');
        loadChats(); if (onChat(id, version)) return openChat(r.id);
      } catch (e) { return toast(e.message || '分叉失败', 'err'); }
    }
    if (a === 'm-chap') {
      const n = Number(k.slice(2)), ch = new Set((meta()[C.id] || {}).ch || []);
      if (ch.has(n)) ch.delete(n); else ch.add(n);
      UX.metaSet(C.id, { ch: [...ch].sort((p, q) => p - q) });
      if (!ch.has(n)) toast('已取消章节'); else if (!chatInfoOn()) toast('已标成章节：打开右上「概况」能一下跳回来');
      T.html = {}; return paintChat();
    }
    if (a === 'm-goto') {
      const el = sec.querySelector(`.lp-msg[data-n="${CSS.escape(b.dataset.n)}"]`);
      if (!el) return toast('这条在更早的记录里，页面上没加载');
      el.scrollIntoView({ block: 'start', behavior: 'smooth' }); el.focus({ preventScroll: true });
      el.classList.remove('fl-hit'); void el.offsetWidth; el.classList.add('fl-hit');
    }
  }
  function renderMenu() {
    const spec = MENUS[PK.open], m = $id('lp-pkm'), btn = spec && $id(spec[0]);
    if (!spec || !btn || btn.hidden) return closeMenu();
    if (pNarrow() && window.lpPhone && typeof lpPhone.sheet === 'function') {
      if (m) m.hidden = true;
      const s = $id('lp-pkm2'); if (s) s.hidden = true;
      const html = spec[2]();
      if (!PK.sheet || PK.sheet.closed) {
        PK.sheet = lpPhone.sheet({
          title: spec[1],
          body: html,
          bodyRole: 'menu',
          ariaLabel: spec[1],
          detent: 'auto',
          allowFull: false,
          maxHeight: '70vh',
          className: 'lp-sheet-menu',
          returnFocus: btn,
          onClose: () => { PK.sheet = null; if (PK.open) closeMenu(false); },
        });
        PK.sheet.bodyEl.addEventListener('click', onSecClick);
        PK.sheet.bodyEl.addEventListener('input', onSecInput);
      } else {
        const keep = PK.sheet.bodyEl.scrollTop;
        PK.sheet.setTitle(spec[1]);
        PK.sheet.setBody(html);
        PK.sheet.bodyEl.scrollTop = keep;
      }
      return;
    }
    if (PK.sheet && !PK.sheet.closed) { PK.sheet.close({ restoreFocus: false, silent: true }); PK.sheet = null; }
    if (!m) return closeMenu();
    const keep = m.scrollTop;
    m.innerHTML = spec[2]();
    m.setAttribute('aria-label', spec[1]); m.hidden = false;
    const r = btn.getBoundingClientRect(), vw = document.documentElement.clientWidth, vh = innerHeight;
    const w = Math.min(spec[3], vw - 32);
    m.style.width = w + 'px';
    // 模型菜单右边要开思考强度二级菜单：窗口够宽就先往左让出它的位置，免得二级菜单被挤到左边去
    const spare = PK.open === 'model' && m.querySelector('[data-sub]') && vw - 16 - w - SUB_W - 8 >= 16 ? SUB_W + 8 : 0;
    m.style.left = Math.max(16, Math.min(spec[4] ? r.left : r.right - w, vw - 16 - w - spare)) + 'px';
    // 自己的程序窗口顶上有一条自绘顶栏（固定、层级比菜单高）：往上弹时顶边要落在它下面，不然菜单头几项被盖住
    const at = UX.menuPlace(r.top, r.bottom, vh, m.scrollHeight, tbarH());
    m.style.maxHeight = at.maxH + 'px';
    m.style.top = at.top + 'px';
    m.scrollTop = keep;
    renderSub();
  }
  function openMenu(which) {
    if (PK.open === which) return closeMenu(true);
    clearSubT(); subTrail.length = 0;
    if (PK.sheet && !PK.sheet.closed) { PK.sheet.close({ restoreFocus: false, silent: true }); PK.sheet = null; }
    PK.open = which; PK.more = false; PK.tpl = false; PK.sub = null;
    Object.values(MENUS).forEach(([id]) => { const b = $id(id); if (b) b.setAttribute('aria-expanded', String(b.dataset.v === which)); });
    if (which === 'quota') { const want = quotaFor(); if (want && QC[want.key] && !QC[want.key].loading && Date.now() - QC[want.key].at > 15e3) loadQuota(want); }
    renderMenu();
    const box = menuBox(), first = box && box.querySelector('.lp-mi.on, .lp-fam.on, .lp-mi, .lp-qall'); if (first) first.focus();
  }
  function closeMenu(focus) {
    const was = PK.open, sh = PK.sheet; PK.open = ''; PK.sub = null; PK.sheet = null; clearSubT(); subTrail.length = 0;
    if (sh && !sh.closed) sh.close({ restoreFocus: Boolean(focus), silent: true });
    const m = $id('lp-pkm'); if (m) { m.hidden = true; m.innerHTML = ''; }
    const s = $id('lp-pkm2'); if (s) { s.hidden = true; s.innerHTML = ''; }
    Object.values(MENUS).forEach(([id]) => { const b = $id(id); if (b) b.setAttribute('aria-expanded', 'false'); });
    if (focus && was && !sh) { const b = $id(MENUS[was][0]); if (b) b.focus(); }
  }
  async function pickFam(v) {
    const ex = $id('lp-c-exec');
    if (!v || !hasOption(ex, v)) return toast('这家 AI 现在不能用，请重新选择。', 'err');
    if (v !== ex.value) { T.form.account = ''; T.form.pick = null; }
    ex.value = v;
    if (isChat(v)) { setWho('chat', v === CHAT_AGY ? 'agy' : 'claude'); return paintPicks(); }
    store.set('flExec', v);
    T.form.exec = v;
    if (who() === 'chat') return setWho('direct');
    syncProjects(true);
    await T.pickReady;
    paintPicks();
  }
  function pickAct(a, v) {
    if (a === 'pk') return openMenu(v);
    if (a === 'pk-payg') return flLoadPayg(true);
    if (a === 'pk-fam') { PK.sub = null; return pickFam(v).catch((err) => toast(friendlyErr(err), 'err')); }
    // 点模型：选上它（新模型没有现在这一档就退回默认），收起菜单；点「思考强度 / 更多模型」：开 / 关旁边的二级菜单（触屏没有悬停，靠这一下）
    if (a === 'pk-mdl') {
      const p = curPick(), m = p.list.find((x) => x.id === v), effs = UX.effSort(v ? (m ? m.efforts : []) : p.list.flatMap((x) => x.efforts || []));
      applyPick(v, effs.includes(p.effort) ? p.effort : ''); closeMenu(true); return paintPicks();
    }
    if (a === 'pk-sub') {
      setSub(PK.sub === v ? null : v);
      if (PK.sub) {
        const s = PK.sheet ? PK.sheet.bodyEl.querySelector('.lp-sheet-sub') : $id('lp-pkm2');
        const f = s && (s.querySelector('.lp-mi.on') || s.querySelector('.lp-mi'));
        if (f) f.focus({ focusVisible: false });
      }
      return;
    }
    if (a === 'pk-eff') { applyPick(curPick().model, v); closeMenu(true); return paintPicks(); }
    if (a === 'pk-perm') { T.form.mode = $id('lp-c-mode').value = v; closeMenu(true); return paintPicks(); }
    if (a === 'pk-accounts') { closeMenu(); leave(); return go('claude'); }
    if (a === 'pk-file') { closeMenu(); return chooseFiles(); }
    if (a === 'pk-moreopts') { closeMenu(); return more(); }
    if (a === 'pk-tm') return titleAct(v).catch((err) => toast(friendlyErr(err), 'err'));
    if (a === 'pk-add') { if (v === 'ask') return askMaster(); closeMenu(); return openTab(v); }
    if (a === 'pk-view') return viewAct(v);
    if (a === 'pk-goto') return gotoOpen(v);
    if (a === 'pk-tpls') { PK.tpl = !PK.tpl; if (PK.tpl && !T.tpls) loadTpls(); return renderMenu(); }
    if (a === 'pk-tpl') {
      const t = (T.tpls || []).find((x) => x.id === v); closeMenu(); if (!t) return;
      return Promise.resolve(openNew({ ...t.job, title: t.name })).then((ok) => {
        if (ok) { toast(`已带入模板「${t.name}」，请核对后再派`, 'ok'); T.tpls = null; }
      });
    }
    if (a === 'pk-proj') {
      const pj = $id('lp-c-proj'); closeMenu(true);
      if (v === '__other') return askDir();
      if (!hasOption(pj, v)) return toast('文件夹列表变了，请重新选择。', 'err');
      pj.value = v;
      return Promise.resolve(applyProj()).then(paintPicks);
    }
  }
  // 点菜单外面、按 Esc、窗口变大小：收起
  document.addEventListener('pointerdown', (e) => { if (PK.open && !PK.sheet && !e.target.closest('#lp-pkm, #lp-pkm2, [data-lpt="pk"]')) closeMenu(); }, true);
  // 思考强度二级菜单（P1）：按鼠标去向判断——朝二级菜单三角形内走时不切换（停住 >300ms 才切）；非朝它走（竖移等）立刻切换
  function handleSubAim(e, isOver) {
    if (PK.open !== 'model' || pNarrow()) return;
    if (e.target.closest('#lp-pkm2')) { clearSubT(); subTrail.length = 0; return; }
    const it = e.target.closest('#lp-pkm .lp-mi, #lp-pkm .lp-fam');
    const pt = pushSubPoint(e);
    // Chromium 进入新行先发 mouseover 再紧跟同坐标 mousemove：同坐标直接返回，不清定时器、不重判
    if (pt && pt.same) return;
    if (!it) return;
    const want = it.dataset.sub || null;
    if (want === PK.sub) { clearSubT(); return; }
    if (PK.sub === null) {
      // 二级菜单没开时，mousemove 只采样不清 mouseover 挂的定时器
      if (!isOver) return;
      if (want !== null && subT && subWant === want) return;
      clearSubT();
      if (want !== null) {
        subWant = want;
        subT = setTimeout(() => { subT = 0; subWant = null; setSub(want); }, SUB_OPEN_MS);
      }
      return;
    }
    clearSubT();
    if (movingTowardSub(pt)) {
      subWant = want;
      subT = setTimeout(() => { subT = 0; subWant = null; setSub(want); }, SUB_STALL_MS);
    } else {
      setSub(want);
    }
  }
  sec.addEventListener('mouseover', (e) => handleSubAim(e, true));
  sec.addEventListener('mousemove', (e) => handleSubAim(e, false));
  sec.addEventListener('scroll', (e) => { if (e.target.id === 'lp-pkm' && PK.sub !== null) renderSub(true); }, true);
  document.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229 || e.defaultPrevented || window.lpSearch?.open_ || document.querySelector('dialog[open]')) return;
    if (PK.open && e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeMenu(true); return; }
    const mBox = menuBox();
    // 键盘：模型行上按 → 进右边的思考强度，里面按 ← 回到那一行，↑↓ 在几档之间走
    if (PK.open === 'model' && !PK.sheet && !e.ctrlKey && !e.altKey && !e.metaKey && ['ArrowRight', 'ArrowLeft', 'ArrowUp', 'ArrowDown'].includes(e.key)) {
      const a = document.activeElement, s = $id('lp-pkm2'), inSub = a && s && s.contains(a);
      if (e.key === 'ArrowRight' && a && a.matches('#lp-pkm [data-sub]')) {
        e.preventDefault(); e.stopPropagation(); setSub(a.dataset.sub);
        const f = s.querySelector('.lp-mi.on') || s.querySelector('.lp-mi'); if (f) f.focus();
        return;
      }
      if (inSub) {
        e.preventDefault(); e.stopPropagation();
        if (e.key === 'ArrowLeft') { const b = $id('lp-pkm').querySelector(`[data-sub="${PK.sub}"]`); setSub(null); if (b) b.focus(); return; }
        if (e.key === 'ArrowRight') return;
        const L = [...s.querySelectorAll('.lp-mi')], i = L.indexOf(a);
        L[(i + (e.key === 'ArrowDown' ? 1 : L.length - 1)) % L.length].focus();
        return;
      }
    }
    // 模型菜单开着：按数字键 1…9 直接选那一行的模型（和行右边写的数字对应）
    if (PK.open === 'model' && /^[1-9]$/.test(e.key) && !e.ctrlKey && !e.altKey && !e.metaKey && !e.isComposing) {
      const b = mBox && mBox.querySelector(`.lp-mdl[data-k="${e.key}"]`);
      if (b) { e.preventDefault(); e.stopPropagation(); pickAct('pk-mdl', b.dataset.v); }
      return;
    }
    // 转到文件：↑↓ 选、Enter 打开（输入法上屏的那一下回车不算）
    if (PK.open === 'goto' && !e.isComposing && ['ArrowDown', 'ArrowUp', 'Enter'].includes(e.key)) {
      e.preventDefault(); e.stopPropagation();
      const L = gotoList();
      if (e.key === 'Enter') { if (L[GO.i]) gotoOpen(L[GO.i].path); return; }
      if (L.length) { GO.i = (GO.i + (e.key === 'ArrowDown' ? 1 : L.length - 1)) % L.length; gotoPaint(); }
      return;
    }
    if (PK.open === 'perm' && !e.ctrlKey && !e.altKey && !e.metaKey && PERMS[Number(e.key) - 1]) { e.preventDefault(); pickAct('pk-perm', PERMS[Number(e.key) - 1][0]); return; }
    // 「⋯」菜单开着：单键直接执行（灰掉的不执行）
    const tk = PK.open === 'title' && !e.ctrlKey && !e.altKey && !e.metaKey && UX.MENU_KEYS[String(e.key).toLowerCase()];
    if (tk) {
      e.preventDefault(); e.stopPropagation();
      const it = mBox && mBox.querySelector(`[data-v="${tk}"]`);
      if (it && !it.disabled) titleAct(tk).catch((err) => toast(friendlyErr(err), 'err'));
      return;
    }
    // Ctrl+U 附上文件：输入框在页面上时才接（别的页照浏览器默认）
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (e.key === 'u' || e.key === 'U') && $id('lp-file') && sec.offsetParent) { e.preventDefault(); closeMenu(); chooseFiles(); }
  }, true);
  addEventListener('resize', () => { if (PK.open) renderMenu(); });

  // ---- 交互 ----
  function onSecClick(e) {
    const f = e.target.closest('[data-lp-file]');
    if (f) return jumpDiff(f.dataset.lpFile);
    const b = e.target.closest('[data-lpt]'); if (!b) return;
    const a = b.dataset.lpt;
    if (a === 'send') return send(b);
    if (a === 'chat') return openChat(b.dataset.id);
    if (a === 'chats-retry') return loadChats();
    if (a === 'chat-retry') return chatLoad();
    if (['stop', 'unq', 'chat-del', 'chat-term', 'chat-handoff'].includes(a)) return chatAct(a, b).catch((err) => toast(friendlyErr(err), 'err'));
    if (a.startsWith('sd-')) return sideAct(a).catch((err) => toast(friendlyErr(err), 'err'));
    if (a.startsWith('dq-')) return dqAct(a, b).catch((err) => toast(friendlyErr(err), 'err'));
    if (a === 'more') return more();
    if (a === 'place-move') return placeMove().catch((err) => toast(friendlyErr(err), 'err'));
    if (a === 'restore') return restoreJob().catch((err) => toast(friendlyErr(err), 'err'));
    if (a.startsWith('pk')) return pickAct(a, b.dataset.v);
    if (a === 'addproj') { closeMenu(); return addLocalProject().catch((err) => toast(friendlyErr(err), 'err')); }
    if (a === 'ghconnect') { closeMenu(); return window.lpGithub?.connect().catch((err) => toast(friendlyErr(err), 'err')); }
    if (a === 'playground') { closeMenu(); return usePlayground().catch((err) => toast(friendlyErr(err), 'err')); }
    if (a === 'ws') { T.ws = !T.ws; T.html = {}; return paint(); }
    if (a === 'info') { if (T.ws && T.tab === 'info') T.ws = false; else { T.ws = true; T.tab = 'info'; } T.html = {}; return paint(); }
    if (a === 'chat-info') return toggleChatInfo();
    if (a.startsWith('m-')) return msgAct(a, b).catch((err) => toast(friendlyErr(err), 'err'));
    // 微调中换页签 / 换文件 / 跳改动：有没存的先问，问完再按原按钮的动作走一次
    // （不用 b.click()：等确认时轮询可能重画了右栏，旧按钮已不在页面上，点了事件冒不上来）
    if (T.edit && ['tab', 'pv-file', 'f-open', 'f-diff', 'pv-cancel'].includes(a)) return pvLeaveOk().then((ok) => { if (ok) { if (a === 'pv-cancel') paint(); else onSecClick({ target: b }); } });
    if (a === 'pv-edit') return pvEditStart();
    if (a === 'pv-save') return pvSave();
    if (a === 'pv-old') return toast("这台电脑上的回环版本太旧：到「设置 → 关于」点「检查更新」，更新后就能微调", "err");
    if (a === 'tab') { T.tab = b.dataset.v; return paint(); }
    if (a === 'pv-file') { PV.pick[T.job] = b.dataset.path; return paint(); }
    if (a === 'pv-mode') { const box = $id('lp-pv'); if (box) PV.mode[pvKey(T.job, box.dataset.path)] = b.dataset.v; return paint(); }
    if (a === 'f-open') return openFile(b.dataset.path);
    if (a === 'f-diff') return jumpDiff(b.dataset.path);
    if (a === 'f-dir') { // 目录开合：只换文件清单，焦点留在这一行
      const k = T.job + '\n' + b.dataset.dir; if (T.fold.has(k)) T.fold.delete(k); else T.fold.add(k);
      treeRefresh();
      const again = [...sec.querySelectorAll('.lp-td')].find((x) => x.dataset.dir === b.dataset.dir); if (again) again.focus();
      return;
    }
    if (a === 'again') { const d = FL.detail[T.job]; if (d && d.id) openNew(d); return; }
    if (a === 'as-new') {
      // 写好的话带到新任务的草稿里、文件夹沿用这一单的，带过去了再清这一单的输入框
      const inp = $id('lp-input'), text = inp ? inp.value.trim() : '', version = T.version;
      const d = FL.detail[T.job] || jobOf(T.job);
      const proj = !d ? '' : d.node && d.node !== 'vps' ? (d.project ? 't:' + d.node + '/' + d.project : '') : d.cwd ? 'd:' + d.cwd : '';
      const go = () => {
        if (version !== T.version) { toast('页面变了，刚写的内容还在原来的输入框里。'); return false; }
        if (text) { T.fill = null; T.form = {}; put('lp.who', 'direct'); UX.draftPut('new', text); if (inp) clearInput(inp); }
        return openNew(null, proj);
      };
      const old = UX.draftGet('new');
      if (text && old && old !== text) {
        return ask('要替换新任务里还没发的草稿吗？', { text: '替换后新任务里会是你刚写的这段话。', ok: '替换草稿', cancel: '保留原稿' })
          .then((yes) => Boolean(yes && go()));
      }
      return go();
    }
    // 「知道了」只关这张卡片，留在这一单（12-16 定案 8 / B7：以前会跳到新任务页，正在看的单没了）
    if (a === 'ack-empty') {
      const id = b.dataset.id || T.job;
      (T.ackEmpty ||= new Set()).add(id);
      T.html = {};
      return paint();
    }
    if (a === 'close') { e.stopPropagation(); return closeTab(b.dataset.id).catch((err) => toast(friendlyErr(err), 'err')); }
    if (a === 'reopen') return reopen();
    if (a === 'next-wait') { const n = UX.nextWaiting(jobs(), T.job); return n ? open(n) : toast('没有别的单在等你'); }
    if (a === 'video-next') {
      const { job, v, path } = b.dataset, version = T.version;
      const d = FL.detail[job] || jobOf(job);
      if (d?.node !== 'local-pc' || !d.project || !path) return;
      return window.LPTemplates.open(v, { target: 't:local-pc/' + d.project, prefer: d.executor, output: path, subdir: d.subdir,
        current: () => {
          const now = FL.detail[job] || jobOf(job);
          return T.mode === 'task' && T.version === version && T.job === job && now?.project === d.project && now.node === d.node &&
            !now.loadError && !now.outputsDropped && !now.reverted && !now.reverting && ['done', 'applied'].includes(now.status);
        } });
    }
    if (a === 'video') {
      const target = $id('lp-c-proj')?.value || '', version = T.version;
      if (target ? !sameProject(target) : T.form.project) return toast('原来的文件夹变了，请重新选择。', 'err');
      return window.LPTemplates.open(b.dataset.v, { target, prefer: flExecOf(curPick().v),
        current: () => T.mode === 'new' && T.version === version && (!target || $id('lp-c-proj')?.value === target && sameProject(target)) });
    }
    if (a === 'eg') return useExample(Number(b.dataset.i));
    if (a === 'oc-dl') { // 上手清单「现在下载 OpenCode」：本机回环在后台下，清单每 2 秒刷新进度
      b.disabled = true;
      return nodeApi({ action: 'opencode-dl' }).then(() => { T.obAt = 0; paintNewIntro(); }, (err) => { b.disabled = false; toast(friendlyErr(err), 'err'); });
    }
    if (a === 'ob-off') { UX.obSet({ done: UX.obGet().done, off: true }); T.obJust = false; T.html = {}; return paintNew(); }
    if (a === 'path') return openPath(b.dataset.path, Number(b.dataset.line) || 0);
  }
  sec.addEventListener('click', onSecClick);
  // Esc：收起改动区（下拉框自己的 Esc 由浏览器收，不会走到这里）
  sec.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || e.isComposing || e.keyCode === 229 || e.defaultPrevented || e.target.tagName === 'SELECT') return;
    if (e.target.id === 'lp-sd-in' && e.target.value.trim()) return; // 侧边对话里写了字：Esc 不收面板
    if (e.target.id === 'lp-ff' && T.ff) { e.preventDefault(); T.ff = ''; e.target.value = ''; treeRefresh(); return; } // 筛选框有字：先清掉，再按一次才收面板
    if (T.mode === 'chat' && chatInfoOn() && NARROW.matches) { toggleChatInfo(); const b = sec.querySelector('.lp-infob'); if (b) b.focus(); return; } // 窄窗口的概况抽屉
    if (T.mode !== 'task' || !T.ws) return;
    T.ws = false; T.html = {}; paint();
    const b = sec.querySelector('[data-lpt="ws"]'); if (b) b.focus();
  });
  // 窗口变窄（≤1100，含 960）时改动区自动收起，变宽再展开；收起后随时能再点开
  NARROW.addEventListener('change', (e) => {
    if (T.mode === 'task') { T.ws = !e.matches; T.html = {}; paint(); }
    T.ci = undefined; // 主控概况：变宽按记住的来，变窄先收起（当时不在对话页也要清，不然切回对话抽屉还盖着）
    if (T.mode === 'chat') { T.html = {}; paintChat(); }
  });
  // 发送键（#2）：Enter / Ctrl+Enter 由设置页选；输入法合成中、合成刚结束的那一下回车不发
  sec.addEventListener('compositionend', (e) => { if (e.target.id === 'lp-input' || e.target.id === 'lp-sd-in') T.compEnd = Date.now(); });
  sec.addEventListener('keydown', (e) => {
    if (e.target.id === 'lp-sd-in' && UX.shouldSend(e, sendKey(), T.compEnd)) { e.preventDefault(); sideSend().catch((err) => toast(friendlyErr(err), 'err')); return; }
    if (e.target.id !== 'lp-input' || !UX.shouldSend(e, sendKey(), T.compEnd)) return;
    e.preventDefault(); const b = sec.querySelector('[data-lpt="send"]'); if (b) send(b);
  });
  // 输入时存草稿（#1），示范胶囊有字就藏（#4）
  function onSecInput(e) {
    if (e.target.id === 'lp-ff') { T.ff = e.target.value; return treeRefresh(); } // 筛选改动的文件（UX-C ⑤ A）
    if (e.target.id === 'lp-goto-q') { GO.q = e.target.value; GO.i = 0; return gotoPaint(); }
    if (e.target.id === 'lp-sd-in') { if (SD.job) UX.draftPut(sdKey(SD.job), e.target.value); return; }
    if (e.target.id !== 'lp-input') return;
    if (e.target.dataset.dk) UX.draftPut(e.target.dataset.dk, e.target.value);
    const eg = $id('lp-eg'); if (eg) eg.hidden = Boolean(e.target.value.trim());
    if (T.mode === 'task') updateUnrelated(e.target, FL.detail[T.job] || jobOf(T.job));
  }
  sec.addEventListener('input', onSecInput);
  // 示范胶囊（#4）：填进输入框不发；第三颗选中「某某」好直接改；前两颗是只读活，顺手把权限切成只读
  const EXAMPLES = [
    ['看看文件夹', '请列出这个文件夹里有哪些资料，按种类归纳用途，先不要改文件。', 'read'],
    ['定位报错', '帮我定位这个报错的原因（先别改代码）：\n（把报错贴在这里）', 'read'],
    ['写一份整理清单', '把整理建议写到「某某」这个新文件里，不要移动或覆盖原有文件。', ''],
  ];
  function egHtml() {
    return `<div class="lp-eg" id="lp-eg" role="group" aria-label="不知道怎么写？点一个示范改改再发">${EXAMPLES.map(([t, p], i) => `<button type="button" class="lp-egb" data-lpt="eg" data-i="${i}" title="${esc(p)}">${esc(t)}</button>`).join('')}</div>`;
  }
  function useExample(i) {
    const [, p, mode] = EXAMPLES[i] || []; const input = $id('lp-input'); if (!p || !input) return;
    const before = input.value ? input.value + '\n' : '';
    input.value = before + p; input.dispatchEvent(new Event('input', { bubbles: true })); input.focus();
    const at = p.indexOf('某某'), sel = p.indexOf('（把报错');
    if (at >= 0) input.setSelectionRange(before.length + at, before.length + at + 2);
    else if (sel >= 0) input.setSelectionRange(before.length + sel, input.value.length);
    else input.setSelectionRange(input.value.length, input.value.length);
    const m = $id('lp-c-mode');
    if (m && !m.hidden && who() === 'direct') {
      if (mode) m.value = T.form.mode = mode;
      else if (m.value !== 'write') toast('现在是只读。要让 AI 写入文件，请点「只读」切换到「可改文件」。');
      paintPicks();
    }
  }
  // 回复里的 路径:行号（#9）：本单改动里有 → 打开改动区跳过去；没有 → 复制路径
  async function openPath(p, line) {
    const d = T.mode === 'task' && FL.detail[T.job], file = d && d.id ? UX.matchFile(d.fileList, p) : '';
    if (!file) {
      return copyText(p + (line ? ':' + line : ''));
    }
    T.ws = true; T.tab = 'diff'; T.html = {}; paint();
    const pre = sec.querySelector('.lp-diff'); if (!pre) return;
    const at = UX.lineRow(flParse(d.patch || ''), file, line);
    const el = (at && at.i != null && pre.querySelector(`[data-r="${at.i}"]`)) || [...pre.querySelectorAll('span.h[data-f]')].find((s) => s.dataset.f === file);
    if (!el) return toast('这个文件的改动没显示出来（改动太长只显示了前一部分，或是二进制文件）');
    pre.scrollTop += el.getBoundingClientRect().top - pre.getBoundingClientRect().top - 40;
    el.classList.remove('fl-hit'); void el.offsetWidth; el.classList.add('fl-hit');
    if (line && at && !at.exact) toast(`第 ${line} 行不在改动里，跳到了它前面最近的一行`);
  }
  // 右栏快捷键（UX-C ⑤ E）：Ctrl+Shift+D 改动、Ctrl+Shift+F 文件（已在那一页就收起）、Ctrl+P 转到文件；弹着确认框时不接
  document.addEventListener('keydown', (e) => {
    const k = UX.panelKey(e); if (!k || e.repeat) return;
    if (S.page !== 'flow' || T.mode !== 'task' || !sec.offsetParent || document.querySelector('dialog[open]')) return;
    e.preventDefault();
    if (k === 'goto') return openGoto();
    closeMenu(); openTab(k, true);
  });
  // Ctrl+Shift+T：重新打开刚关掉的标签（#6）
  document.addEventListener('keydown', (e) => {
    if (!(e.ctrlKey || e.metaKey) || !e.shiftKey || e.altKey || (e.key !== 'T' && e.key !== 't')) return;
    // Code 模式没有工作流标签，不把人带到半边 Code 半边 Flow 的页面；有弹窗时也不动
    if (S.page !== 'flow' || !T.mode || document.documentElement.dataset.app === 'code' || document.querySelector('dialog[open]')) return;
    e.preventDefault(); reopen();
  });
  sec.addEventListener('change', (e) => {
    if (e.target.id === 'lp-c-exec') pickFam(e.target.value);
    if (e.target.id === 'lp-c-proj') {
      if (e.target.value === '__other') { e.target.value = T.form.project || ''; askDir(); }
      else applyProj();
    }
  });

  // ---- 附件（O4）：文本文件插成代码块；图片回环版还没有上传接口，说清楚 ----
  const TEXT_EXT = /\.(txt|md|markdown|json|jsonl|ya?ml|toml|ini|cfg|conf|env\.example|csv|tsv|log|xml|html?|css|scss|less|js|mjs|cjs|jsx|ts|tsx|vue|svelte|py|rb|go|rs|java|kt|c|h|cc|cpp|hpp|cs|php|sh|bash|zsh|ps1|psm1|bat|cmd|sql|gradle|properties|lua|r|swift|dart|diff|patch)$/i;
  const ATTACH_MAX = 64 * 1024;
  const isText = (f) => /^text\//.test(f.type) || /json|xml|javascript|yaml|toml|x-sh/.test(f.type) || TEXT_EXT.test(f.name || '');
  function attachTarget() {
    const d = T.mode === 'task' && FL.detail[T.job];
    if (T.mode === 'task' && (!d?.id || d.loadError || patchProblem(d))) return null;
    const max = d ? d.mode === 'write' && d.fileList?.length ? 4000 : 8000 : T.mode === 'chat' || who() === 'chat' ? 20000 : 50000;
    return { max, key: JSON.stringify([T.version, max, LPT.ctx(), who()]) };
  }
  function chooseFiles() {
    const el = $id('lp-file');
    if (el) { el.targetKey = attachTarget()?.key || ''; el.click(); }
  }
  async function attach(files, expected) {
    const input = $id('lp-input'); if (!input || input.disabled) return toast(lockedWhy(input, '附文件'));
    const list = [...files]; if (!list.length) return;
    const target = attachTarget(), src = draftNow();
    const changed = () => !src.same() || input.disabled || target?.key !== attachTarget()?.key;
    const retry = '页面、文字或文件夹变了，这次没附上文件。请回到要发送的位置重新选择。';
    if (!target) return toast('请先重新读取任务和改动，再选择文件。', 'err');
    if (expected != null && expected !== target.key) return toast(retry, 'warn');
    const start = input.selectionStart ?? src.value.length, end = input.selectionEnd ?? start;
    const before = src.value.slice(0, start), after = src.value.slice(end), add = [], skip = [];
    for (const f of list) {
      const name = f.name || '所选文件';
      if (changed()) return toast(retry, 'warn');
      if (!isText(f)) { skip.push(`${name} 不是文本文件。请放进项目文件夹，再写下文件名。`); continue; }
      if (f.size > ATTACH_MAX) { skip.push(`${name} 超过 64 KB。请放进项目文件夹，再写下文件名。`); continue; }
      let text;
      try { text = await f.text(); } catch { /* 和空文件一起给出文件名 */ }
      if (typeof text !== 'string' || !text.length) { skip.push(`没读到「${name}」的内容。请检查文件是否为空，重新选择或放进项目文件夹。`); continue; }
      const lang = (name.match(/\.([a-z0-9]+)$/i) || [])[1] || '';
      const fence = /```/.test(text) ? '````' : '```';
      add.push(`附件：${name}\n${fence}${lang}\n${text.replace(/\n$/, '')}\n${fence}\n`);
    }
    if (changed()) return toast(retry, 'warn');
    if (add.length) {
      const ins = (before && !before.endsWith('\n') ? '\n' : '') + add.join('\n'), value = before + ins + after;
      if (value.trim().length > target.max) return toast(`这些文件和原稿合起来超过 ${target.max} 个字符，未插入。请少选几个，或放进项目文件夹再写下文件名。`, 'err');
      input.value = value;
      input.selectionStart = input.selectionEnd = start + ins.length;
      input.dispatchEvent(new Event('input', { bubbles: true })); input.focus();
      toast(`已附上 ${add.length} 个文件`);
    }
    if (skip.length) toast(skip.join('\n'), add.length ? '' : 'err');
  }
  sec.addEventListener('click', (e) => { if (e.target.closest('[data-lpt="attach"]')) chooseFiles(); });
  sec.addEventListener('change', (e) => {
    if (e.target.id === 'lp-file') { attach(e.target.files, e.target.targetKey).catch((err) => toast(friendlyErr(err), 'err')); e.target.value = ''; }
  });
  sec.addEventListener('paste', (e) => {
    if (e.target.id !== 'lp-input') return;
    const files = [...(e.clipboardData?.files || [])]; if (!files.length) return;
    e.preventDefault(); attach(files).catch((err) => toast(friendlyErr(err), 'err'));
  });
  // 草稿箱拖动调序（A1）：按行的上半 / 下半决定插在前面还是后面；拖文件进来的那套不受影响（那套只认 Files）
  const dqOff = () => sec.querySelectorAll('.lp-dq.drop-before, .lp-dq.drop-after, .lp-dq.dragging').forEach((x) => x.classList.remove('drop-before', 'drop-after', 'dragging'));
  sec.addEventListener('dragstart', (e) => {
    const li = e.target.closest?.('.lp-dq'); if (!li) return;
    if (e.target.closest('button')) { e.preventDefault(); return; }
    T.dqSource = { id: C.id, key: li.dataset.key }; T.dqDrag = Number(li.dataset.i); li.classList.add('dragging');
    e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('application/x-lp-draft', String(T.dqDrag));
  });
  sec.addEventListener('dragover', (e) => {
    if (T.dqDrag === undefined) return;
    const li = e.target.closest?.('.lp-dq'); if (!li) return;
    e.preventDefault(); e.dataTransfer.dropEffect = 'move';
    const r = li.getBoundingClientRect(), before = e.clientY < r.top + r.height / 2;
    sec.querySelectorAll('.lp-dq.drop-before, .lp-dq.drop-after').forEach((x) => { if (x !== li) x.classList.remove('drop-before', 'drop-after'); });
    li.classList.toggle('drop-before', before); li.classList.toggle('drop-after', !before);
  });
  sec.addEventListener('drop', (e) => {
    if (T.dqDrag === undefined) return;
    const li = e.target.closest?.('.lp-dq'), from = T.dqDrag;
    e.preventDefault(); T.dqDrag = undefined; dqOff();
    if (!li || T.dqSource?.id !== C.id || (C.qi[from]?.key || '') !== T.dqSource.key) return paintDrafts();
    const r = li.getBoundingClientRect();
    const to = UX.draftDrop(from, Number(li.dataset.i), e.clientY < r.top + r.height / 2, C.qi.length);
    if (to < 0) return paintDrafts();
    dqMove(from, to).catch((err) => toast(friendlyErr(err), 'err'));
  });
  sec.addEventListener('dragend', () => { if (T.dqDrag === undefined) return; T.dqDrag = undefined; dqOff(); paintDrafts(); });
  sec.addEventListener('keydown', (e) => {
    const li = e.target.classList?.contains('lp-dq') ? e.target : null; if (!li) return;
    const i = Number(li.dataset.i), to = UX.draftKeyMove(e, i, C.qi.length);
    if (to >= 0) { e.preventDefault(); dqMove(i, to).catch((err) => toast(friendlyErr(err), 'err')); return; }
    if (!e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) { // 不按 Alt：在行之间移焦点
      const n = li.parentElement.children[i + (e.key === 'ArrowUp' ? -1 : 1)]; if (n) { e.preventDefault(); n.focus(); }
    }
  });
  // 拖文件（#4）：拖进工作区任何位置，输入框上盖虚线遮罩；松手在哪都附进输入框（不让窗口去打开那个文件）
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  const dropOff = () => sec.classList.remove('lp-filedrag');
  sec.addEventListener('dragover', (e) => {
    if (!hasFiles(e) || !sec.querySelector('.lp-box')) return;
    e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; sec.classList.add('lp-filedrag');
  });
  sec.addEventListener('dragleave', (e) => { if (!e.relatedTarget || !sec.contains(e.relatedTarget)) dropOff(); });
  addEventListener('dragend', dropOff); addEventListener('blur', dropOff);
  sec.addEventListener('drop', (e) => {
    dropOff();
    if (!hasFiles(e) || !e.dataTransfer.files.length) return;
    e.preventDefault();
    // Code 会话也挂在这一页、也有 .lp-box，但输入框是 #cm-input：交给 Code 页附，不然报「终端里正在聊」
    if (T.mode === 'code') return window.lpCode?.dropFiles?.(e.dataTransfer.files);
    attach(e.dataTransfer.files).catch((err) => toast(friendlyErr(err), 'err'));
  });

  // ---- Ctrl+.：停当前这一轮（C5）。主控对话直接停；任务单先确认再取消 ----
  document.addEventListener('keydown', (e) => {
    if (!(e.ctrlKey || e.metaKey) || e.key !== '.' || e.altKey || e.shiftKey) return;
    if (S.page !== 'flow' || !sec.offsetParent || e.isComposing || e.keyCode === 229 || e.defaultPrevented || window.lpSearch?.open_ || document.querySelector('dialog[open]')) return;
    if (T.mode === 'chat') {
      if (!C.running) return toast('主控现在没在回');
      e.preventDefault(); const b = $id('lp-stop'); return chatAct('stop', b).catch((err) => toast(friendlyErr(err), 'err'));
    }
    if (T.mode !== 'task') return;
    const j = jobOf(T.job), d = FL.detail[T.job], s = (d && d.status) || (j && j.status) || '';
    if (!live(s)) return toast('这一单没在跑');
    e.preventDefault();
    const b = sec.querySelector(`[data-act="fl-do"][data-a="cancel"][data-id="${CSS.escape(T.job)}"]`);
    if (b) b.click(); // 走原来的取消按钮，它自己会先确认
    else toast('这一单现在不能取消');
  });

  // ---- 跟着旧代码刷新：详情拉到了（flPaint）、列表读到了（外壳的 render 会调 lpTaskTick） ----
  const flPaint0 = flPaint;
  flPaint = function (id) { const r = flPaint0(id); if (T.mode === 'task' && id === T.job) paint(); return r; };
  function tick() {
    // Code 不依赖看板清单。等 go('flow') 同步切页收尾后再打开，避免被 pageHook 关掉。
    if (!T.restored && S.ready && S.page === 'flow' && document.documentElement.dataset.app === 'code' && PAGES.code) {
      T.restored = true;
      Promise.resolve().then(() => {
        if (!T.mode && S.page === 'flow' && document.documentElement.dataset.app === 'code') showPage('code');
      });
      return;
    }
    // 重开窗口时回到上次的任务页（窄屏默认先看状态卡片流）
    if (!T.restored && S.ready && FL.st && S.page === 'flow') {
      T.restored = true;
      const m = get('lp.mode', ''), id = get('lp.job', ''), cid = get('lp.chat', '');
      if (window.lpPhone?.isNarrow() && PAGES.home && (!m || m === 'new' || m === 'home')) { showPage('home'); return; }
      if (m === 'task' && id) open(id); else if (m === 'chat' && cid && chatOn()) openChat(cid); else if (m === 'new' || m === 'chat' || m === 'home') openNew(); else if (PAGES[m]) showPage(m);
      return;
    }
    if (PAGES[T.mode] && PAGES[T.mode].tick) PAGES[T.mode].tick();
    if (T.mode === 'chat') paintChat(); // 它派的单状态变了，对话里的卡片跟着变
    if (T.mode === 'task') { setHtml('lp-tabs', tabsHtml()); if (!FL.detail[T.job] && !FL.jobBusy?.has(T.job)) loadFlowJob(T.job); }
    if (T.mode === 'new') {
      const ex = document.getElementById('lp-c-exec');
      if (ex && !ex.options.length && FL.st) fillChips();
      paintNewIntro();
    }
  }
  window.LPT = {
    open, openNew, openChat, leave, tick, showPage, syncProjects,
    restore: restoreJob,
    page: (name, def) => { PAGES[name] = def; },
    // 带着一段话去新任务页；toChat = 交给主控商量（没开主控对话就直接派单页）
    compose(text, toChat) {
      openNew(null, '', toChat);
      const t = $id('lp-input'); if (t && text) { t.value = t.value ? t.value + '\n' + text : text; t.dispatchEvent(new Event('input', { bubbles: true })); t.focus(); t.setSelectionRange(t.value.length, t.value.length); }
    },
    chatOn: () => chatOn(),
    // 搜索面板里点了项目：开新任务并选上它（值是「节点/项目」）
    useProject: (v) => openNew(null, 't:' + v),
    repaint: () => { if (T.mode) { T.html = {}; paint(); } }, // 设置页改了发送方式：占位说明跟着换
    get mode() { return T.mode; }, get job() { return T.job; }, get version() { return T.version; },
    deleted(id) {
      T.closed.delete(id); T.closedStack = T.closedStack.filter(x => x !== id);
      if (T.job !== id) return;
      T.job = null; put('lp.job', '');
      if (T.mode === 'task') { T.edit = null; openNew(); }
    },
    // UX-B 菜单用：当前在哪（单 / 主控对话 / 新任务页选的项目），只给 node+project 或 cwd 之一
    ctx() {
      if (T.mode === 'code' && window.lpCode && lpCode.ctx) return lpCode.ctx(); // Code 会话：给工作目录，@ 引用列这个目录的文件
      if (T.mode === 'task') { const d = FL.detail[T.job] || jobOf(T.job) || {}; return { job: T.job, ...(d.node && d.project ? { node: d.node, project: d.project } : { cwd: d.cwd || '' }) }; }
      if (T.mode === 'chat') {
        const norm = (x) => String(x || '').replace(/[\\/]+$/, '').toLowerCase();
        for (const n of FL.nodes || []) if (n.name === 'local-pc') for (const p of n.projects || []) if (C.cwd && p.path && norm(p.path) === norm(C.cwd)) return { chat: C.id, node: n.name, project: p.id };
        return { chat: C.id, cwd: C.cwd || '' };
      }
      if (T.mode === 'new') return projectTarget($id('lp-c-proj')?.value) || {};
      return {};
    },
    chatReload: () => { if (T.mode === 'chat') return chatLoad(); },
    // 左栏主控对话父行的标题（改过名的用新名字）；对话列表还没读过就读一次，读到后左栏自己重画
    chatName(id) {
      if (!T.chatsReady && !T.chatSeq && chatOn()) loadChats();
      const c = (T.chats || []).find((x) => x.id === id);
      return UX.showTitle(id, c ? c.title || '' : C.id === id ? C.title || '' : '', meta());
    },
    title: () => { if (T.mode === 'chat') return nameOf(C.id, C.title || '主控对话'); const j = jobOf(T.job) || FL.detail[T.job]; return j ? nameOf(T.job, j.title) : ''; },
  };
})();
