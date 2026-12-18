'use strict';
// 回环外壳：左栏（字标 + 搜索 / 深浅色、新任务、五项导航、按状态分组的任务、项目、本机节点卡 + AI 账号 / 设置）+ 一张白纸，白纸里放 VPS 版各页。
// 第 2 轮（方向 D 暖纸）去掉了顶栏：位置 #lp-crumb 在白纸左上角一行（任务 / 对话 / 账号 / 设置页有自己的标题，样式里藏起来），搜索在字标右边，连接状态在节点卡。
// 只在回环版加载（server.js 挂在 index.html 末尾），不改 VPS 版任何页面：靠 agView / agCounts 包一层、pageHook 钩子同步左栏。
// 设计稿：docs/loop-ui-design.md 第 3–5 节。
(() => {
  const LP = { flowAt: 0, html: {} };
  const get = (k, d) => { try { return localStorage.getItem(k) ?? d; } catch { return d; } };
  const put = (k, v) => { try { localStorage.setItem(k, v); } catch { /* 存不了就只管这一次 */ } };
  const svg = (d) => `<svg aria-hidden="true" viewBox="0 0 24 24">${d}</svg>`;
  const ICON = {
    plus: svg('<path d="M5 12h14M12 5v14"/>'),
    sidebar: svg('<rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M9 4v16"/>'),
    folder: svg('<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>'),
    dispatch: svg('<path d="M7 4h10M4 9h16M7 14h10M4 19h16"/>'),
    board: svg('<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M8 7v7M12 7v4M16 7v9"/>'),
    team: svg('<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/>'),
    auto: svg('<circle cx="6" cy="6" r="2.5"/><circle cx="18" cy="18" r="2.5"/><path d="M8.5 6H15a3 3 0 0 1 0 6H9a3 3 0 0 0 0 6h6.5"/>'),
    sched: svg('<circle cx="12" cy="13" r="8"/><path d="M12 9v4l2.5 2M10 2h4"/>'),
    tools: svg('<path d="M9 2v6M15 2v6M6 8h12v4a6 6 0 0 1-12 0zM12 18v4"/>'),
    rules: svg('<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6M8 13h8M8 17h5"/>'),
    claude: svg('<path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>'),
    settings: svg('<path d="M20 7h-9M14 17H5"/><circle cx="17" cy="17" r="3"/><circle cx="7" cy="7" r="3"/>'),
    search: svg('<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>'),
    menu: svg('<path d="M4 6h16M4 12h16M4 18h16"/>'),
    code: svg('<path d="m16 18 6-6-6-6M8 6l-6 6 6 6"/>'),
    flow: svg('<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/><path d="M6.5 10v2.5a3 3 0 0 0 3 3H14"/>'),
    chev: svg('<path d="m6 9 6 6 6-6"/>'),
    chat: svg('<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>'),
  };
  // Code / Flow 两种模式（CM，验收 docs/acceptance/code-mode-cm.md §1）：记在 lp.appMode（loop-ux.js），<html data-app> 决定左栏露哪一套
  const MODE_TIP = { code: 'Code · 直接跟 AI 说要做什么', flow: 'Flow · 派单、看板、审批' };
  // 画面出来前就按上次的模式定好左栏（没记过 = 第一次打开进 Code），不先闪一下 Flow 左栏；逻辑同 loop-ux.js appModeGet
  // 手机里没记过时进 Flow（同 appModeGet）
  document.documentElement.dataset.app = (get('lp.appMode', '') || (document.documentElement.dataset.phone === '1' ? 'flow' : 'code')) === 'flow' ? 'flow' : 'code';
  const appMode = () => (document.documentElement.dataset.app === 'code' ? 'code' : 'flow');
  // 导航：工作流类在 VPS 工作流页里切视图（agView），AI 账号 / 设置是单独的页
  const NAV = [
    { id: 'dispatch', name: '工作流', crumb: '工作流 · 派单' }, { id: 'board', name: '看板' }, { id: 'team', name: '队伍' },
    // 定时任务是回环自己的页（loop-sched.js，挂在任务页那块上，lpt）；「自动化」里只剩流程，改叫「流程」
    { id: 'sched', name: '定时任务', lpt: true }, { id: 'auto', name: '流程' }, { id: 'rules', name: '工程记忆' },
    // 技能与工具也是回环自己的页（loop-tools.js）：三家的 MCP 插件和 Skills 对照、同步、从目录 / GitHub 添加
    { id: 'tools', name: '技能与工具', lpt: true },
    { id: 'claude', name: 'AI 账号', page: true }, { id: 'settings', name: '设置', page: true },
  ];
  const VIEW_NAME = { jobs: '派单记录', log: '记录与用量', set: '工作流设置' };
  // 任务分组：和 flow.js 的 FL_ST 状态对上；没列到的都算已结束
  const GROUPS = [
    ['wait', '待我批准', ['awaiting', 'awaiting-impact', 'awaiting-start', 'conflict']], // 合不进去也等你处理（和 LPUX.waiting 一致）
    ['run', '进行中', ['preparing', 'running', 'verifying', 'settling', 'applying']],
    ['queue', '排队', ['queued']],
  ];
  const ENDED_DOT = { done: 'ok', applied: 'ok', 'check-ok': 'ok', failed: 'bad', conflict: 'bad', 'check-red': 'bad' };
  const ENDED_SHOWN = 5, FAM_SHOWN = 3; // 已结束露几行；一个主控对话下面露几单，多的收成「+N」
  LP.famOpen = new Set(); // 点开了「+N」的主控对话（只在这次打开里记）
  // 窗口标题：「(2) 回环」里的数字 = 等你处理 + 做完没看（render 里算）
  const BASE_TITLE = String(document.title || '').replace(/^\(\d+\)\s*/, '') || '回环';

  // ---- 深浅色：沿用 skin.js 的存法（head 里那行脚本画面出来前就套上，不闪），只用极简白 / 玄铁黑两档，配色由 loop.css 换掉 ----
  const SYS = matchMedia('(prefers-color-scheme: dark)');
  const mode = () => (get('vpsc-auto-dark') === '0' ? (get('vpsc-theme') === 'dark' ? 'dark' : 'light') : '');
  function applyTheme() {
    const m = mode(), dark = m === 'dark' || (!m && SYS.matches);
    document.documentElement.dataset.theme = dark ? 'dark' : 'minimal';
    const meta = document.querySelector('meta[name="theme-color"]'); if (meta) meta.content = dark ? '#161718' : '#f7f6f2';
  }
  function setTheme(m) { put('vpsc-theme', m === 'dark' ? 'dark' : 'minimal'); put('vpsc-auto-dark', m ? '0' : '1'); applyTheme(); }
  window.lpSetTheme = setTheme; window.lpThemeMode = mode;
  if (get('vpsc-auto-dark') === null) setTheme(''); // 第一次打开：跟随系统
  SYS.addEventListener('change', () => { if (!mode()) applyTheme(); });
  applyTheme();

  // ---- 骨架：左栏插在 main 前面，main 包进右栏（白纸：左上角位置一行 + main）；原侧栏 .nav 留在页面里给旧代码用，样式藏起来 ----
  const main = document.querySelector('main');
  const side = document.createElement('aside');
  side.id = 'lp-side'; side.className = 'lp-side'; side.setAttribute('aria-label', '任务和导航');
  side.innerHTML = `<div class="lp-brand">
      <button type="button" class="lp-ib lp-menu" data-lp="close-menu" aria-label="收起侧栏">${ICON.sidebar}</button>
      <button type="button" class="lp-ib lp-side-off" data-lp="side-off" aria-label="隐藏侧边栏" title="隐藏侧边栏 Ctrl+Shift+B">${ICON.sidebar}</button><span class="lp-wm">回环</span><span class="lp-grow"></span>
      <div class="lp-modes" role="group" aria-label="模式">${['code', 'flow'].map((m) => `<button type="button" class="lp-mode" data-lp-mode="${m}" aria-pressed="false" title="${MODE_TIP[m]}" aria-label="${MODE_TIP[m]}">${ICON[m]}<span>${m === 'code' ? 'Code' : 'Flow'}</span></button>`).join('')}</div>
      <button type="button" class="lp-ib lp-flow-only" data-lp="search" aria-label="搜索（Ctrl K）" title="搜索 Ctrl K">${ICON.search}</button></div>
    <nav class="lp-nav lp-code-only" aria-label="Code 模式" id="lp-code-nav"></nav>
    <button class="lp-new lp-flow-only" data-lp="new" title="新任务 Ctrl N"><span class="pl">${ICON.plus}</span><span class="t">新任务</span><kbd>Ctrl N</kbd></button>
    <nav class="lp-nav lp-flow-only" aria-label="页面" id="lp-nav"></nav>
    <div class="lp-scroll">
      <div id="lp-node-issues" role="status"></div>
      <div class="lp-code-only" id="lp-code-recent"></div>
      <div class="lp-flow-only"><div id="lp-tasks"></div>
      <div class="lp-group">项目</div><div id="lp-proj"></div></div>
    </div>
    <button type="button" class="lp-upd" id="lp-upd" data-act="upd-show" hidden></button>
    <div class="lp-me"><span class="lp-av" aria-hidden="true">本</span>
      <div class="lp-me-w">这台电脑<div class="conn" id="lp-conn"><span class="dot"></span><span></span></div></div>
      <div class="lp-me-acts"><button class="lp-ib" data-lp-nav="claude" aria-label="AI 账号" title="AI 账号">${ICON.claude}AI 账号</button>
      <button class="lp-ib" data-lp-nav="settings" aria-label="设置" title="设置">${ICON.settings}设置</button></div></div>`;
  const right = document.createElement('div');
  right.className = 'lp-right';
  // 程序窗口里顶栏最左已经有 ☰ 菜单：窄窗口打开抽屉的按钮改用「左栏」图标（和顶栏收起 / 展开左栏那个同一套画法），两个三横线不叠在一起
  const drawerIc = document.documentElement.classList.contains('has-tbar')
    ? '<svg aria-hidden="true" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="5" width="17" height="14" rx="2.5"/><path d="M9.5 5v14M14 10l2 2-2 2"/></svg>'
    : ICON.menu;
  right.innerHTML = `<div class="lp-head">
      <button class="lp-ib lp-menu" data-lp="menu" aria-expanded="false" aria-controls="lp-side" aria-label="打开侧栏">${drawerIc}</button>
      <div class="lp-crumb" id="lp-crumb"></div>
    </div><div id="lp-flow-error" role="status"></div>`;
  const menuButton = right.querySelector('[data-lp="menu"]');
  main.before(side); main.before(right); right.append(main);
  // 隐藏左栏（截图 31）：宽窗口才有；收起后左上角留一个按钮拉回来，记在本机。窄窗口本来就是抽屉，不受影响
  const sideOn = document.createElement('button');
  sideOn.type = 'button'; sideOn.className = 'lp-ib lp-side-on'; sideOn.dataset.lp = 'side-on';
  sideOn.setAttribute('aria-label', '显示侧边栏'); sideOn.title = '显示侧边栏 Ctrl+Shift+B'; sideOn.innerHTML = ICON.sidebar;
  document.body.append(sideOn);
  function sideOff(off) {
    document.documentElement.classList.toggle('lp-side-off', off); put('lp.sideOff', off ? '1' : '');
    const b = off ? sideOn : side.querySelector('[data-lp="side-off"]');
    if (b && document.activeElement && (document.activeElement.closest('.lp-side') || document.activeElement === sideOn)) b.focus();
  }
  window.lpSideOff = sideOff; // 程序窗口顶栏（titlebar.js）的收起 / 展开左栏按钮也走这里
  if (get('lp.sideOff', '') === '1') document.documentElement.classList.add('lp-side-off');
  document.addEventListener('click', (e) => { const b = e.target.closest?.('[data-lp="side-off"], [data-lp="side-on"]'); if (b) sideOff(b.dataset.lp === 'side-off'); });
  const overlay = () => window.lpSearch?.open_ || document.querySelector('#cm-guide, dialog[open]');
  document.addEventListener('keydown', (e) => { if (!overlay() && !e.isComposing && (e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && String(e.key).toLowerCase() === 'b' && innerWidth > 760) { e.preventDefault(); sideOff(!document.documentElement.classList.contains('lp-side-off')); } });

  // 连接状态：app.js 照旧写原侧栏的 #conn，这里照着抄一份到左栏底部的本机节点卡
  const conn = document.getElementById('conn'), mirror = document.getElementById('lp-conn');
  const syncConn = () => { if (!conn) return; mirror.className = conn.className; mirror.lastElementChild.textContent = (document.getElementById('conn-text') || conn).textContent; };
  if (conn) new MutationObserver(syncConn).observe(conn, { attributes: true, childList: true, subtree: true, characterData: true });
  syncConn();
  // 有新版本：app.js 写顶栏的 #upd-pill（回环把那条顶栏藏了），照抄到左栏底部，点了走同一个更新流程
  const pill = document.getElementById('upd-pill'), upd = document.getElementById('lp-upd');
  const syncUpd = () => { if (!pill || !upd) return; upd.hidden = pill.hidden; upd.disabled = pill.disabled; upd.textContent = pill.textContent; };
  if (pill) new MutationObserver(syncUpd).observe(pill, { attributes: true, childList: true, subtree: true, characterData: true });
  syncUpd();

  // ---- 左栏内容 ----
  const view = () => (typeof store === 'object' ? store.get('agView', 'board') : 'board');
  // 换内容前键盘停在里面某一行：换完按同样的 data-* 找回那一行接着聚焦（相对时间每分钟变一次，5 秒的刷新会整块换掉）
  // 悬停冻结排序（借鉴 orca P1-6）：鼠标在单子列表上时新内容先压着不换（数据照常读），移开再换，最长压 HOLD_MAX；
  // 压着的时候只就地改不挪行的：当前打开的是哪一行、点开过的去掉「没看」、「需要你处理」的数字
  const setHtml = (id, html, badge) => {
    if (id === 'lp-tasks') {
      if ((LP.hover || LP.khint) && LP.html[id] !== undefined && LP.html[id] !== html) {
        LP.held ||= { at: Date.now() }; LP.held.html = html; LP.held.badge = badge;
        if (Date.now() - LP.held.at < HOLD_MAX) return patchHeld(badge);
      }
      LP.held = null;
    }
    if (LP.html[id] === html) return;
    const el = document.getElementById(id), a = document.activeElement;
    const key = a && a !== el && el.contains(a) ? [...a.attributes].filter((x) => x.name.startsWith('data-')).map((x) => `[${x.name}="${CSS.escape(x.value)}"]`).join('') : '';
    LP.html[id] = html; el.innerHTML = html;
    if (key) el.querySelector(a.tagName.toLowerCase() + key)?.focus({ preventScroll: true });
  };
  const HOLD_MAX = 8000;
  function patchHeld(badge) {
    const el = document.getElementById('lp-tasks'); if (!el) return;
    const cur = window.LPT && LPT.mode === 'task' ? LPT.job : '', chat = window.LPT && LPT.mode === 'chat' && LPT.ctx ? LPT.ctx().chat || '' : '';
    for (const b of el.querySelectorAll('[data-lp-job], [data-lp-chat], [data-lp-need][data-id]')) {
      const on = b.dataset.lpChat ? b.dataset.lpChat === chat : Boolean(cur) && (b.dataset.lpJob || b.dataset.id) === cur;
      b.setAttribute('aria-current', String(on));
      if (on && b.dataset.lpJob && b.classList.contains('lp-fresh')) { b.classList.remove('lp-fresh'); b.querySelector('.lp-dot.new')?.classList.replace('new', 'ok'); }
    }
    const n = el.querySelector('.lp-needs-n'); if (n && badge) n.textContent = String(badge);
  }
  // 鼠标进出单子列表（离开左栏也算移开）；移开时把压着的那份换上
  const releaseHold = () => { LP.hover = false; if (LP.held && !LP.khint) { const h = LP.held; LP.held = null; setHtml('lp-tasks', h.html, h.badge); tickTimes(); } };
  // 按住 Ctrl 标序号时（loop-keys.js）也压着：Ctrl+数字按眼前标着的那一行算；收序号时鼠标不在列表上就换上压着的
  window.lpSideHold = (on) => { LP.khint = Boolean(on); if (!on && !LP.hover) releaseHold(); };
  side.addEventListener('pointerover', (e) => { if (e.target.closest?.('#lp-tasks')) LP.hover = true; else if (LP.hover) releaseHold(); });
  side.addEventListener('pointerleave', releaseHold);
  // 右边的短时间和在跑的用时：只改字，不进 HTML 比较
  function tickTimes() {
    const el = document.getElementById('lp-tasks'); if (!el || !window.LPUX) return;
    LPUX.tickClocks(el);
    if (document.hidden) return;
    const now = Date.now();
    for (const t of el.querySelectorAll('.lp-ago[data-at]')) { const tx = LPUX.shortAgo(Number(t.dataset.at), now); if (t.textContent !== tx) t.textContent = tx; }
  }
  // 首屏只报真挡路的（N1 ⑤ 干净账号走查：没装的 AI 每家一条「请在节点设置里…」，新手看不懂也不用管）。
  // 没装哪家 AI 由三步条和「AI 账号」页带着装，这里不重复。
  const LOOP_ISSUE = { git: '回环没能自动备好 Git（多半是网络不通）：存底和「恢复原样」要用它。派单时会再试一次；也可以自己到 git-scm.com 装好后重开回环。',
    'git-preparing': '第一次使用，回环正在后台准备 Git（存底和「恢复原样」要用它，只需一次），稍等一两分钟。',
    runtime: '回环自带的运行环境版本不对，请重新下载安装包覆盖安装。', compiler: '系统的 .NET Framework 4.x 有问题，请修复后重开回环。' };
  const loopNodeIssues = (issues) => (issues || []).filter((id) => LOOP_ISSUE[id]).map((id) => `<p class="notice warn">${esc(LOOP_ISSUE[id])}</p>`).join('');
  function render() {
    if (typeof FL === 'undefined') return;
    rememberFlow(); renderMode();
    const why = FL.loadError || FL.nodesError;
    setHtml('lp-flow-error', why ? `<div class="notice warn">${FL.loadError ? '任务列表' : '电脑和文件夹列表'}没更新，显示的内容可能已过期。${esc(why)} <button type="button" data-lp="refresh" class="btn sm">重新读取</button></div>` : '');
    setHtml('lp-node-issues', loopNodeIssues(FL.nodes?.find(n => n.name === 'local-pc')?.issues));
    const jobs = ((FL.st && FL.st.jobs) || []).slice().sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    const label = (j) => ((typeof FL_ST === 'object' && FL_ST[j.status]) || [j.status])[0];
    // 等你处理（UX-A #7）：琥珀三角叹号代替圆点（图标在 loop-task.js 里定义）
    const mark = (dot, need) => (need && window.lpNeedIc ? lpNeedIc : `<span class="lp-dot ${dot}"></span>`);
    // 置顶 / 归档 / 改名（UX-C ④，loop-ux.js 的 lp.meta，只记在这台电脑上）
    const M = window.LPUX ? LPUX.metaGet() : {};
    const nm = (j) => (window.LPUX ? LPUX.showTitle(j.id, j.title ?? '', M) : j.title ?? '');
    // 在跑的单：第二行写最近一步 + 走着的用时（执行者进度卡的缩略版，悬停看全句和活着 / 卡住那句）
    const actOf = (j) => (window.LPUX && j.status === 'running' && !j.byRecipe ? LPUX.actView(j) : null);
    // 统一的状态优先级 + 「做完了还没看」（loop-ux.js sideState / lp.seen）。正开着、窗口在前台的那一单做完就算看过，不闪一下小点
    const curJob = window.LPT && LPT.mode === 'task' ? LPT.job : '';
    let seen = window.LPUX ? LPUX.seenGet() : null;
    const stOf = new Map();
    for (const j of jobs) {
      let st = window.LPUX ? LPUX.sideState(j, seen) : { rank: 5, dot: (GROUPS.find((g) => g[2].includes(j.status)) || [ENDED_DOT[j.status] || 'ok'])[0], fresh: false };
      if (st.fresh && j.id === curJob && !document.hidden) { LPUX.seenMark(j.id); seen = LPUX.seenGet(); st = LPUX.sideState(j, seen); }
      stOf.set(j.id, st);
    }
    // 一行固定几列（借鉴 orca P1-5）：状态点 | 家图标 | 标题 | 模型短签 | 右对齐短时间；在跑的单第二行是最近一步。子行（主控派出的）不放家图标
    // 短时间不进 HTML（tickTimes 填字），每分钟变一次也不用整块换
    const row = (j, kid) => {
      const st = stOf.get(j.id), a = actOf(j);
      const ex = j.executor ? (typeof flExName === 'function' ? flExName(j.executor) : j.executor) : '';
      const md = j.byRecipe ? '视频模板' : j.model && window.LPUX ? LPUX.modelName(j.model) : '';
      const tip = [nm(j), label(j) + (st.fresh ? '（还没看）' : ''), ex, md].filter(Boolean).join(' · ') + (a ? '\n' + a.step + (a.note ? '\n' + a.note : '') : '');
      // 没有家的（视频模板）也占一格，标题对齐
      const ic = kid ? '' : ex && !j.byRecipe && window.LPUX ? `<span class="lp-fam-ic" data-ex="${esc(j.executor)}" aria-hidden="true">${esc(LPUX.actMark(j.executor, ex))}</span>` : '<span class="lp-fam-ic lp-fam-none" aria-hidden="true"></span>';
      const at = a && a.t0 ? '' : window.LPUX ? LPUX.sideAt(j) : '';
      return `<button class="lp-row lp-job${kid ? ' lp-kid' : ''}${st.fresh ? ' lp-fresh' : ''}${a ? ' lp-job-act tone-' + a.tone : ''}" data-lp-job="${esc(j.id)}" aria-current="${Boolean(curJob && curJob === j.id)}" title="${esc(tip)}">${mark(st.dot, st.rank === 0)}`
        + `<span class="lp-l1">${ic}<span class="t">${esc(nm(j))}</span>${md ? `<span class="lp-jmd">${esc(md)}</span>` : ''}<time class="lp-ago" data-at="${Number(at) || ''}"></time></span>`
        + (a ? `<span class="m"><span class="lp-job-step">${esc(a.step)}</span>${a.t0 ? ` · <span class="lp-clock" data-t0="${Number(a.t0)}"></span>` : ''}</span>` : '') + '</button>';
    };
    const taken = new Set();
    // 需要你处理（第 6 批 O2）：/flow/summary 的 needs 放最上面；里面出现过的单不在下面分组里重复
    const needs = (typeof FW === 'object' && FW.s && FW.s.needs) || null;
    let html = '';
    if (needs && needs.length) {
      const urgent = typeof ndUrgent === 'function' ? ndUrgent(needs).length : needs.length;
      html += `<div class="lp-group lp-needs-h"><span>需要你处理</span>${urgent ? `<span class="lp-needs-n">${urgent}</span>` : ''}</div>` + needs.map((n) => {
        const job = needJob(n, jobs); if (job) taken.add(job);
        const [lab, dot] = needLabel(n);
        return `<button class="lp-row lp-job lp-need" data-lp-need="${esc(n.kind)}" data-id="${esc(job || '')}"${n.kind === 'code-approve' ? ` data-code="${esc(n.id || '')}"` : ''} aria-current="${Boolean(job && window.LPT && LPT.mode === 'task' && LPT.job === job)}" title="${esc(lab + ' · ' + (n.title ?? '') + (n.why ? '\n' + n.why : ''))}">${mark(dot, dot !== 'off')}<span class="t">${esc(n.title || n.why || lab)}</span><span class="m">${esc(lab)}${n.node ? ' · ' + esc(n.node) : ''}${n.at && typeof flAgo === 'function' ? ' · ' + esc(flAgo(n.at)) : ''}</span></button>`;
      }).join('');
    }
    const inNeeds = new Set(taken);
    // 置顶的单一组放在分组最上面；归档的不进任何分组（「全部」派单记录里还在）
    if (window.LPUX) {
      const sp = LPUX.sideSplit(jobs.filter((j) => !taken.has(j.id)), M);
      for (const j of jobs) if (M[j.id] && M[j.id].arch && !taken.has(j.id)) taken.add(j.id);
      if (sp.pinned.length) html += `<div class="lp-group"><span>置顶</span><span>${sp.pinned.length}</span></div>` + sp.pinned.map((j) => { taken.add(j.id); return row(j); }).join('');
    }
    // 主控对话派出的单（≥2 单）收成一家：父行是那个主控对话，落在它最急那一单所在的组，一个对话只出现一次（借鉴 orca P1-4）
    const rest = jobs.filter((j) => !taken.has(j.id));
    const { fams, of } = window.LPUX ? LPUX.sideFamilies(rest, stOf) : { fams: new Map(), of: new Map() };
    const grpOf = (j) => { const i = GROUPS.findIndex((g) => g[2].includes(j.status)); return i < 0 ? GROUPS.length : i; };
    const famGrp = (f) => Math.min(...f.kids.map(grpOf));
    const curChat = window.LPT && LPT.mode === 'chat' && LPT.ctx ? LPT.ctx().chat || '' : '';
    const famHtml = (f) => {
      const name = (window.LPT && LPT.chatName ? LPT.chatName(f.chat) : '') || '主控对话';
      const open = LP.famOpen.has(f.chat);
      const shown = open ? f.kids : f.kids.filter((j, i) => i < FAM_SHOWN || j.id === curJob);
      const more = f.kids.length - shown.length;
      const fold = more > 0 ? `<button type="button" class="lp-fam-more" data-lp-fam="${esc(f.chat)}" aria-expanded="false" title="展开这个主控对话派出的其余 ${more} 单">+${more}</button>`
        : open && f.kids.length > FAM_SHOWN ? `<button type="button" class="lp-fam-more" data-lp-fam="${esc(f.chat)}" aria-expanded="true">收起</button>` : '';
      return `<div class="lp-famg" role="group" aria-label="${esc('主控对话：' + name)}"><button class="lp-row lp-job lp-famh${f.fresh ? ' lp-fresh' : ''}" data-lp-chat="${esc(f.chat)}" aria-current="${curChat === f.chat}" title="${esc('主控对话 · ' + name + ' · 派出 ' + f.kids.length + ' 单' + (f.fresh ? '，有做完还没看的' : ''))}">${mark(f.st.dot, f.st.rank === 0)}`
        + `<span class="lp-l1"><span class="lp-fam-ic lp-fam-chat" aria-hidden="true">${ICON.chat}</span><span class="t">${esc(name)}</span><span class="lp-jmd">${f.kids.length} 单</span><time class="lp-ago" data-at="${Number(f.at) || ''}"></time></span></button>`
        + shown.map((j) => row(j, true)).join('') + fold + '</div>';
    };
    // 每组里：单独的单 + 落在这组的家，按状态优先级（做完没看的在前）、再按新旧排；组头数字只数摆在这组、状态也属于这组的单
    const cnt = (gi) => rest.filter((j) => grpOf(j) === gi && (!of.has(j.id) || famGrp(fams.get(of.get(j.id))) === gi)).length;
    const items = (gi) => [
      ...rest.filter((j) => !of.has(j.id) && grpOf(j) === gi).map((j) => ({ rank: stOf.get(j.id).rank, at: j.createdAt || 0, html: () => row(j) })),
      ...[...fams.values()].filter((f) => famGrp(f) === gi).map((f) => ({ rank: f.st.rank, at: f.at, html: () => famHtml(f) })),
    ].sort((a, b) => a.rank - b.rank || b.at - a.at);
    html += GROUPS.map(([, name], gi) => {
      const list = items(gi);
      return list.length ? `<div class="lp-group"><span>${name}</span><span>${cnt(gi)}</span></div>` + list.map((x) => x.html()).join('') : '';
    }).join('');
    const ended = items(GROUPS.length), endedN = rest.filter((j) => grpOf(j) === GROUPS.length).length;
    if (ended.length) html += `<div class="lp-group"><span>已结束</span><button data-lp-view="jobs" title="全部派单记录">全部 ${endedN}</button></div>` +
      ended.slice(0, ENDED_SHOWN).map((x) => x.html()).join('');
    // 窄窗口侧栏收起时：菜单按钮带琥珀小点，提示左栏里有事等你（UX-A #7）
    const urgentN = needs && needs.length ? (typeof ndUrgent === 'function' ? ndUrgent(needs).length : needs.length) : 0;
    menuButton?.classList.toggle('lp-dotted', urgentN > 0);
    menuButton?.setAttribute('aria-label', urgentN ? `打开侧栏（${urgentN} 件事等你处理）` : '打开侧栏');
    // 窗口标题「(2) 回环」：等你处理 + 做完没看（单和 Code 会话；归档的、已在「需要你处理」里的不重复数）。程序窗口标题和任务栏跟着变
    const waitN = needs ? urgentN : jobs.filter((j) => stOf.get(j.id).rank === 0 && !(M[j.id] && M[j.id].arch)).length;
    const freshN = jobs.filter((j) => stOf.get(j.id).fresh && !inNeeds.has(j.id) && !(M[j.id] && M[j.id].arch)).length + (Number(window.lpCode?.freshN?.()) || 0);
    const title = waitN + freshN ? `(${waitN + freshN}) ${BASE_TITLE}` : BASE_TITLE;
    if (document.title !== title) document.title = title;
    if (!jobs.length && !(needs && needs.length)) html = FL.st ? '<p class="lp-none">还没有派过单</p>' : ''; // 还没读到状态时先空着，不闪「还没有」
    setHtml('lp-tasks', html + (window.lpSchedSide ? window.lpSchedSide() : ''), urgentN); // 定时任务页排序菜单里勾了「在侧边栏中显示」
    tickTimes(); // 在跑的单的用时、右边的短时间（时间不进 HTML）

    // 项目：派过单的目录按最近一单排，加上当前派单目录；数字 = 这个目录还没结束的单
    const home = (d) => (typeof agHome === 'function' ? agHome(d) : d);
    // 本机节点的单显示登记时的名字（「宣传视频/第3集」「练习文件夹」），不显示内部编号 proj.3-968f（N2 ⑦ 走查）
    const short = (d) => {
      const m = /^node:([^/]+)\/(.+)$/.exec(d), p = m && (FL.nodes || []).find((n) => n.name === m[1])?.projects?.find((x) => x.id === m[2]);
      return p?.label || (typeof agShort === 'function' ? agShort(d) : d);
    };
    // 回环没有 VPS 目录：派单页表单里默认的 ~/work 不列进来
    const cwd = FL.st?.localExec === false ? '' : home((document.getElementById('fl-cwd') || {}).value || '');
    const dirs = [];
    for (const j of jobs) { const d = home(j.cwd || ''); if (d && !dirs.includes(d)) dirs.push(d); }
    if (cwd && cwd !== '~' && !dirs.includes(cwd)) dirs.unshift(cwd);
    setHtml('lp-proj', dirs.slice(0, 6).map((d) => {
      const n = jobs.filter((j) => home(j.cwd || '') === d && !ENDED_DOT[j.status] && !['cancelled', 'rejected', 'batched'].includes(j.status)).length;
      return `<button class="lp-row" data-lp-proj="${esc(d)}" aria-current="${d === cwd}" title="${esc(d)}">${ICON.folder}<span class="t mono">${esc(short(d))}</span><span class="n">${n || ''}</span></button>`;
    }).join('') || '<p class="lp-none">派过单的目录会列在这里</p>');

    // 导航：当前页、提示数字（打回规则待过目、看板卡住）；队伍 / 流程 / 打回规则收进折叠组
    const rulesN = document.getElementById('ag-rules-n');
    const rulesBadge = !window.LoopPhone && rulesN && !rulesN.hidden && rulesN.textContent.trim() ? '待过目 ' + rulesN.textContent.trim() : '';
    const stuck = typeof BD === 'object' && BD.list && BD.list.length && typeof jvBoardSummary === 'function' ? jvBoardSummary(BD.list).stuck : 0;
    const cur = curNav();
    const FLOW_MORE = ['team', 'auto', 'rules'];
    const navRow = (n) => {
      const badge = n.id === 'rules' ? rulesBadge : n.id === 'board' && stuck ? '卡住 ' + stuck : '';
      return `<button class="lp-row" data-lp-nav="${n.id}" aria-current="${n.id === cur}">${ICON[n.id]}<span class="t">${n.name}</span>${badge ? `<span class="n">${badge}</span>` : ''}</button>`;
    };
    const navList = NAV.filter((n) => (n.id !== 'rules' || !window.LoopPhone) && (n.id !== 'claude' || S.features?.accounts) && (n.id !== 'tools' || (S.features?.toolsSkills !== false && window.lpTools)));
    const mainNav = navList.filter((n) => !FLOW_MORE.includes(n.id));
    const moreNav = navList.filter((n) => FLOW_MORE.includes(n.id));
    const moreOpen = typeof LP.flowMore === 'boolean' ? LP.flowMore : get('lp.flowMore', '') === '1';
    const moreHtml = moreNav.length
      ? `<button type="button" class="lp-group lp-fold lp-nav-fold" data-lp="flow-more" aria-expanded="${moreOpen}" aria-controls="lp-nav-more"><span>队伍与规则</span>${!moreOpen && rulesBadge ? `<span class="n">${rulesBadge}</span>` : ''}${ICON.chev}</button>`
        + (moreOpen ? `<div id="lp-nav-more" class="lp-nav-more">${moreNav.map(navRow).join('')}</div>` : '')
      : '';
    setHtml('lp-nav', mainNav.map(navRow).join('') + moreHtml);

    // 位置（白纸左上角一行）
    const nav = NAV.find((n) => n.id === cur), lpt = window.LPT && LPT.mode;
    const sub = S.page === 'flow' && VIEW_NAME[view()];
    const crumb = lpt === 'code' ? `<b>${esc(window.lpCode ? lpCode.title() : '新会话')}</b>` : lpt === 'home' ? '<b>任务动态</b>' : lpt === 'task' ? `任务 / <b>${esc(LPT.title())}</b>` : lpt === 'chat' ? `主控对话 / <b>${esc(LPT.title())}</b>` : lpt === 'new' ? '<b>新任务</b>' : nav && nav.lpt ? `<b>${esc(nav.name)}</b>` : sub ? (cur === 'settings' ? '设置 / ' : '') + `<b>${sub}</b>` : nav ? `<b>${esc(nav.crumb || nav.name)}</b>` : '';
    setHtml('lp-crumb', crumb);
    if (window.LPT) LPT.tick();
    if (window.lpPhone) lpPhone.sync();
  }
  window.lpRender = render;
  // Code 模式左栏：新建 / 搜索 / 定时任务 / 插件 + 「最近使用」（可折叠，只放 Code 会话）
  function renderMode() {
    const m = appMode();
    document.querySelectorAll('.lp-mode').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.lpMode === m)));
    if (m !== 'code' || !window.LPUX) return;
    const cur = window.LPT ? LPT.mode : '';
    const ic = { new: ICON.plus, search: ICON.search, sched: ICON.sched, tools: ICON.tools };
    setHtml('lp-code-nav', LPUX.CODE_NAV.map((n) => `<button class="lp-row${n.id === 'new' ? ' lp-code-new' : ''}" data-lp-code="${n.id}" aria-current="${n.id === 'new' ? cur === 'code' && !(window.lpCode && lpCode.title() !== '新会话') : n.id === cur}"${n.kbd ? ` title="${n.name} ${n.kbd}"` : ''}>${ic[n.id]}<span class="t">${n.name}</span></button>`).join(''));
    const shut = get('lp.codeRecent', '') === '0';
    setHtml('lp-code-recent', `<button class="lp-group lp-fold" data-lp="recent" aria-expanded="${!shut}"><span>最近使用</span>${ICON.chev}</button>` + (shut ? '' : (window.lpCode ? lpCode.side() : '')));
  }
  // 切模式：Flow 那边停在哪（单 / 主控对话 / 新任务 / 定时 / 工具 / 某页）记在 lp.flowBack，切回来回到那里
  const FLOW_MODES = ['home', 'chat', 'new', 'task', 'sched', 'tools'];
  function rememberFlow(landing) {
    if (appMode() !== 'flow' || S.page !== 'flow' || !window.LPT) return;
    const mode = LPT.mode;
    if (!landing && !FLOW_MODES.includes(mode)) return;
    const mark = JSON.stringify(landing ? { view: landing }
      : { mode, job: mode === 'task' ? LPT.job : '', chat: mode === 'chat' ? LPT.ctx().chat || get('lp.chat', '') : '' });
    if (mark !== LP.flowBack) { LP.flowBack = mark; put('lp.flowBack', mark); }
  }
  // to.job：切回 Flow 时直接落到这一单（flOpenJob 从 Code 模式里点到某单），不先回上次停的地方
  function setApp(m, to = {}) {
    if (!window.LPUX || !window.LPT) return;
    if (m === 'flow' && to.job && appMode() === 'flow') return LPT.open(to.job);
    if (m === appMode() && S.page === 'flow' && (m === 'code' ? LPT.mode === 'code' : !LPT.mode || FLOW_MODES.includes(LPT.mode))) return;
    rememberFlow();
    LPUX.appModeSet(m); document.documentElement.dataset.app = m;
    if (m === 'code') {
      if (window.lpCode) lpCode.open();
    } else {
      let fb = {}; try { fb = JSON.parse(LP.flowBack || get('lp.flowBack', '{}')) || {}; } catch { fb = {}; }
      const cid = fb.chat || get('lp.chat', '');
      const narrow = Boolean(window.lpPhone?.isNarrow());
      if (to.job) LPT.open(to.job);
      else if (fb.mode === 'task' && fb.job) LPT.open(fb.job);
      else if (fb.mode === 'chat' && cid && LPT.chatOn()) LPT.openChat(cid);
      else if (fb.mode === 'sched' || fb.mode === 'tools') LPT.showPage(fb.mode);
      else if (narrow && (!fb.mode || fb.mode === 'home' || fb.mode === 'new') && !fb.view && window.lpPhone) lpPhone.openHome();
      else if (fb.mode === 'new' || fb.mode === 'chat' || fb.mode === 'home') LPT.openNew();
      else openView(fb.view || view());
    }
    render();
  }
  window.lpSetApp = setApp;
  window.lpOpenMemory = () => {
    if (window.LoopPhone) return;
    if (appMode() === 'code') { LPUX.appModeSet('flow'); document.documentElement.dataset.app = 'flow'; }
    openView('rules');
    render();
  };
  // needs 一条对应哪一单（等批准 / 失败 / 冲突的 id 就是单号，流程等你的单号在 job）；对不上就按类型去对应页面
  function needJob(n, jobs) { return [n.job, n.id].find((x) => x && jobs.some((j) => j.id === x)) || ''; }
  const NEED_EXTRA = { 'code-approve': ['Code 等你批准', 'wait'], rules: ['规则草稿', 'wait'], board: ['看板', 'wait'], 'node-away': ['等机器上线', 'off'], 'github-cap': ['GitHub 上限', 'wait'], 'signal-cap': ['信号上限', 'wait'], 'cloud-quota': ['云端额度', 'wait'],
    step: ['外部步骤', 'wait'], notice: ['告知', 'off'] }; // 2e ① B1：点开跳到「进展」里的需要你处理面板（openNeed 缺省去 jobs）
  function needLabel(n) { return NEED_EXTRA[n.kind] || (typeof NEED_TXT === 'object' && NEED_TXT[n.kind]) || [n.kind, 'wait']; }
  const NEED_GO = { rules: 'rules', sched: 'auto', board: 'board', 'github-cap': 'board', 'signal-cap': 'board', pipe: 'jobs' };
  function openNeed(b) {
    if (b.dataset.code && window.lpCode) return lpCode.openSess(b.dataset.code); // Code 会话的待批准：切到 Code 打开那个会话
    if (b.dataset.id) return openJob(b.dataset.id);
    const k = b.dataset.lpNeed;
    if (k === 'login') {
      if (window.LoopPhone && window.lpPhone && !lpPhone.can('POST', '/ai/accounts')) return typeof toast === 'function' && toast('这一步要到电脑上做');
      return go('claude');
    }
    if (k === 'cloud-quota') {
      if (window.LoopPhone && window.lpPhone && !lpPhone.can('POST', '/flow/config')) return typeof toast === 'function' && toast('这一步要到电脑上做');
      return go('settings'); // 云端额度提示：设置页的云端账号卡片
    }
    if (k === 'sched' && window.lpSched) return lpSched.open();
    return openView(NEED_GO[k] || 'jobs');
  }
  window.lpNeedTest = { needJob, needLabel }; // 测试用

  // ---- 拖宽（C6）：左栏 200–420，改动区 320 ~ 白纸宽 − 420；键盘 ←→ 每次 16，双击还原 ----
  const SPLIT = {
    side: { key: 'lp.sideW', css: '--sidebar-width', min: () => 200, max: () => 420, def: 260 },
    ws: { key: 'lp.wsW', css: '--lp-ws-user', min: () => 320, max: () => Math.max(320, ((document.getElementById('lp-wf') || {}).clientWidth || 1200) - 420), def: 0 },
  };
  const clampW = (k, w) => Math.round(Math.min(SPLIT[k].max(), Math.max(SPLIT[k].min(), w)));
  window.lpClampW = clampW;
  function setW(k, w, save = true) {
    const s = SPLIT[k], root = document.documentElement.style;
    if (!w) { root.removeProperty(s.css); if (save) put(s.key, ''); }
    else { w = clampW(k, w); root.setProperty(s.css, w + 'px'); if (save) put(s.key, String(w)); }
    document.querySelectorAll(`.lp-split[data-split="${k}"]`).forEach((el) => el.setAttribute('aria-valuenow', String(curW(k))));
  }
  function curW(k) {
    if (k === 'side') return side.getBoundingClientRect().width || SPLIT.side.def;
    const ws = document.getElementById('lp-ws'); return ws ? Math.round(ws.getBoundingClientRect().width) : 0;
  }
  for (const k of Object.keys(SPLIT)) { const w = Number(get(SPLIT[k].key, '')); if (w > 0) setW(k, w, false); }
  const sideSplit = document.createElement('div');
  sideSplit.className = 'lp-split lp-split-side'; sideSplit.dataset.split = 'side';
  Object.entries({ role: 'separator', tabindex: '0', 'aria-orientation': 'vertical', 'aria-label': '左栏宽度（拖动或按左右方向键，双击还原）', 'aria-valuemin': '200', 'aria-valuemax': '420', title: '拖动调整左栏宽度，双击还原' }).forEach(([a, v]) => sideSplit.setAttribute(a, v));
  side.after(sideSplit);
  document.addEventListener('pointerdown', (e) => {
    const sp = e.target.closest?.('.lp-split'); if (!sp || e.button !== 0) return;
    e.preventDefault();
    const k = sp.dataset.split, wf = document.getElementById('lp-wf');
    sp.setPointerCapture(e.pointerId); document.documentElement.classList.add('lp-dragging');
    const move = (ev) => setW(k, k === 'side' ? ev.clientX : (wf ? wf.getBoundingClientRect().right : innerWidth) - ev.clientX);
    const up = () => { sp.removeEventListener('pointermove', move); document.documentElement.classList.remove('lp-dragging'); };
    sp.addEventListener('pointermove', move);
    sp.addEventListener('pointerup', up, { once: true }); sp.addEventListener('pointercancel', up, { once: true });
  });
  document.addEventListener('dblclick', (e) => { const sp = e.target.closest?.('.lp-split'); if (sp) setW(sp.dataset.split, 0); });
  document.addEventListener('keydown', (e) => {
    const sp = e.target.closest?.('.lp-split'); if (!sp || !['ArrowLeft', 'ArrowRight', 'Home'].includes(e.key)) return;
    e.preventDefault();
    const k = sp.dataset.split;
    if (e.key === 'Home') return setW(k, 0);
    const grow = e.key === 'ArrowRight' ? 16 : -16; // 左栏往右变宽；改动区在右边，往左拖变宽
    setW(k, curW(k) + (k === 'side' ? grow : -grow));
  });
  // 当前高亮哪个导航：设置页、工作流设置、记录与用量都算「设置」；派单记录不高亮（左栏的单子高亮）
  function curNav() {
    if (S.page === 'claude') return 'claude';
    if (S.page === 'settings') return 'settings';
    if (window.LPT && LPT.mode) return NAV.some((n) => n.lpt && n.id === LPT.mode) ? LPT.mode : '';
    if (S.page !== 'flow') return '';
    const v = view();
    if (v === 'set' || v === 'log') return 'settings';
    return NAV.some((n) => n.id === v && !n.page) ? v : '';
  }

  // ---- 跳转 ----
  function openView(v) {
    LPT.leave();
    if (S.page !== 'flow') go('flow');
    agView(v);
    rememberFlow(v);
  }
  // 单子和新任务：对话式页面在 loop-task.js（12-05 定：任务详情不沿用 VPS 版，新任务在输入框里派）
  const openJob = (id) => LPT.open(id);
  const newTask = () => LPT.openNew();
  const small = matchMedia('(max-width: 760px)');
  const isDrawerNarrow = () => Boolean(small.matches || document.documentElement.classList.contains('lp-narrow') || document.documentElement.dataset.phone === '1');
  function closeMenu() {
    if (!document.documentElement.classList.contains('lp-open')) return;
    document.documentElement.classList.remove('lp-open');
    menuButton.setAttribute('aria-expanded', 'false');
    side.removeAttribute('role'); side.removeAttribute('aria-modal');
    if (isDrawerNarrow()) menuButton.focus();
    else if (document.activeElement === side.querySelector('[data-lp="close-menu"]')) {
      (document.documentElement.classList.contains('lp-side-off') ? sideOn : side.querySelector('[data-lp="side-off"]')).focus();
    }
  }
  function openMenu() {
    if (!isDrawerNarrow()) return;
    document.documentElement.classList.add('lp-open');
    menuButton.setAttribute('aria-expanded', 'true');
    side.setAttribute('role', 'dialog'); side.setAttribute('aria-modal', 'true');
    side.querySelector('[data-lp="close-menu"]').focus();
  }
  small.addEventListener('change', closeMenu);
  window.lpCloseMenu = closeMenu;
  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-lp], [data-lp-job], [data-lp-need], [data-lp-proj], [data-lp-nav], [data-lp-view], [data-lp-mode], [data-lp-code], [data-lp-chat], [data-lp-fam]');
    if (!b) { if (!e.target.closest('.lp-side')) closeMenu(); return; }
    if (b.dataset.lp === 'refresh') return loadFlow();
    // 「+N」/「收起」：自己点的，马上换（不等鼠标移开）
    if (b.dataset.lpFam) { const id = b.dataset.lpFam; if (!LP.famOpen.delete(id)) LP.famOpen.add(id); const h = LP.hover; LP.hover = false; render(); LP.hover = h; return; }
    // 主控对话父行：打开那个对话；主控对话没开（功能关着）就当展开 / 收起
    if (b.dataset.lpChat) {
      if (window.LPT && LPT.chatOn && LPT.chatOn()) { closeMenu(); return LPT.openChat(b.dataset.lpChat); }
      const id = b.dataset.lpChat; if (!LP.famOpen.delete(id)) LP.famOpen.add(id); const h = LP.hover; LP.hover = false; render(); LP.hover = h; return;
    }
    if (b.dataset.lp === 'menu') return openMenu();
    if (b.dataset.lpMode) { closeMenu(); return setApp(b.dataset.lpMode); }
    if (b.dataset.lp === 'recent') { put('lp.codeRecent', get('lp.codeRecent', '') === '0' ? '' : '0'); return render(); }
    if (b.dataset.lp === 'flow-more') { const next = !(typeof LP.flowMore === 'boolean' ? LP.flowMore : get('lp.flowMore', '') === '1'); LP.flowMore = next; put('lp.flowMore', next ? '1' : '0'); return render(); }
    closeMenu();
    if (b.dataset.lpCode) {
      const c = b.dataset.lpCode;
      if (c === 'new') return window.lpCode && lpCode.newSession();
      if (c === 'search') return typeof palOpen === 'function' && palOpen();
      return LPT.showPage(c);
    }
    if (b.dataset.lpNeed) return openNeed(b);
    if (b.dataset.lp === 'new') return newTask();
    if (b.dataset.lp === 'search') return typeof palOpen === 'function' && palOpen();
    if (b.dataset.lpJob) return openJob(b.dataset.lpJob);
    if (b.dataset.lpView) {
      if (b.dataset.lpView === 'log') window.flowProducts?.select(!!b.dataset.lpProducts);
      openView(b.dataset.lpView);
      if (b.dataset.lpProducts) document.getElementById('fl-ledger-card')?.scrollIntoView({ block: 'start' });
      return;
    }
    if (b.dataset.lpProj) { if (typeof agSetProj === 'function') agSetProj(b.dataset.lpProj); return openView('dispatch'); }
    const n = NAV.find((x) => x.id === b.dataset.lpNav); if (!n) return;
    if (n.lpt) return LPT.showPage(n.id);
    if (n.page) go(n.id); else openView(n.id);
  });
  document.addEventListener('keydown', (e) => {
    if (overlay() || e.isComposing || e.keyCode === 229) return;
    if (document.documentElement.classList.contains('lp-open')) {
      if (e.key === 'Escape') { e.preventDefault(); closeMenu(); }
      else window.LPUX?.trapTab(e, side);
      return;
    }
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (e.key === 'n' || e.key === 'N')) { e.preventDefault(); if (appMode() === 'code' && window.lpCode) lpCode.newSession(); else newTask(); }
  });

  // ---- 跟着旧代码刷新：切视图、切页、每次读完工作流状态都重画左栏 ----
  const agView0 = agView;
  agView = function (v) { const r = agView0(v); if (window.LPT) LPT.leave(); render(); return r; };
  const agCounts0 = agCounts;
  agCounts = function () { LP.flowAt = Date.now(); const r = agCounts0(); render(); return r; };
  window.pageHook = function (page) {
    if (window.LPT) LPT.leave(); // 切页（包括 go('flow')）都回到 VPS 版页面；任务页自己进的时候先 go 再显示
    render();
    // 设置页是新设计（loop-pages.js）：本机节点 / 挑号 / 外观 / 工作流入口 / 关于
    if (page === 'settings' && window.LPP) LPP.settings();
  };
  // 不在工作流页、或者没有在跑的单时，flow.js 不轮询；左栏要看到 Claude / 定时任务新派的单，5 秒补读一次
  setInterval(() => {
    if (document.hidden) return; // 最小化 / 被挡住时不空转重画；回到前台由 app.js 的 visibilitychange 补读一次
    if (!S.ready || typeof loadFlow !== 'function') return render();
    if (Date.now() - LP.flowAt > 4500) loadFlow(true);
    else render();
  }, 5000);

  // ---- 动效：分段按钮底下的细线游标（Code | Flow、设置外观、AI 账号用量、改动面板页签、预览 / 代码……）----
  // 量出选中项的位置写进 --ink-x / --ink-w，loop.css 用 translateX + scaleX 平滑滑过去（不动布局属性）。
  // 分段整块重画成新节点时按 aria-label 记住上一次的位置，先摆回旧位置再滑到新位置；第一次出现直接落位不滑。
  const INK = { sel: '.lp-modes, .lp-seg, .lp-wstabs', at: new WeakMap(), last: new Map(), q: 0 };
  function inkSync() {
    INK.q = 0;
    if (typeof document.querySelectorAll !== 'function') return;
    try {
      for (const g of document.querySelectorAll(INK.sel)) {
        const on = g.querySelector('[aria-pressed="true"], [aria-selected="true"]');
        const key = g.getAttribute('aria-label') || g.className;
        if (!on) { g.classList.remove('lp-ink'); INK.at.delete(g); continue; }
        if (!on.offsetWidth) continue; // 藏着（窄屏、收起）量不出来：下次显示再量
        const inset = Math.min(10, Math.round(on.offsetWidth / 4)), x = on.offsetLeft + inset, w = Math.max(1, on.offsetWidth - inset * 2);
        const prev = INK.at.get(g);
        if (prev && prev.x === x && prev.w === w) continue;
        const from = prev || INK.last.get(key);
        const put = (p) => { g.style.setProperty('--ink-x', p.x + 'px'); g.style.setProperty('--ink-w', String(p.w)); };
        if (!prev) {
          g.classList.add('lp-ink', 'lp-ink-now');
          put(from || { x, w });
          void g.offsetWidth; // 先落在旧位置（或直接落位），再打开过渡
          g.classList.remove('lp-ink-now');
        }
        put({ x, w });
        INK.at.set(g, { x, w }); INK.last.set(key, { x, w });
      }
    } catch { /* 纯装饰：量不出来就不画线，选中的白底照旧 */ }
  }
  const inkQueue = () => { if (!INK.q && typeof requestAnimationFrame === 'function') INK.q = requestAnimationFrame(inkSync); };
  document.addEventListener('click', (e) => { if (e.target?.closest?.(INK.sel + ', [data-lp-nav], [data-lps], [data-lpt]')) inkQueue(); });
  if (typeof MutationObserver === 'function' && document.documentElement) {
    new MutationObserver(inkQueue).observe(document.documentElement, { subtree: true, attributes: true, attributeFilter: ['aria-pressed', 'aria-selected'] });
  }
  window.addEventListener?.('resize', inkQueue);
  render();
  inkQueue();
})();
