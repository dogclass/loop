'use strict';
// 回环 Code 模式（CM）：直接对话写代码，不建单、不进看板。验收 docs/acceptance/code-mode-cm.md，截图 docs/acceptance/code-mode-refs/。
// 后端是 CM-A 的 /flow/code/*（字段表 docs/acceptance/code-mode-cm-a-delivery.md；CM-B 节点会话只加不改）。
// 左上角 Code / Flow 切换由 loop-shell.js 管。这里是 Code 页：
//   - 没有会话：只有中间一张环境卡 + 底部输入框，没有右栏（截图 12）
//   - 有会话：对话流（§6b）+ 右上角「活动面板」（环境 / 上下文 / 连接器，截图 14–15）和「显示侧面板」Ctrl+.（标签栏 + 入口菜单：更改 / 文件 / 侧边对话 / 后台任务，截图 3、13、16），默认都收起
//   - 输入框底下：左边环境，右边「模型 强度」、权限、用量环（截图 17）
// 左栏「最近使用」（side()）只放 Code 会话；Flow 左栏「需要你处理」收 Code 会话的待批准（后端并进 /flow/summary 的 needs）。
(() => {
  if (!window.LPT || !window.LPUX) return;
  const UX = window.LPUX;
  // 开窗口时在 Code 模式：让 loop-task 的「回到上次的页」回到 Code 页；Flow 那边原来停在哪记进 lp.flowBack，切回 Flow 时回去
  if (UX.appModeGet() === 'code') {
    let m = ''; try { m = localStorage.getItem('lp.mode') || ''; } catch { m = ''; }
    if (m !== 'code') {
      try {
        if (['task', 'chat', 'new'].includes(m)) localStorage.setItem('lp.flowBack', JSON.stringify({ mode: m, job: localStorage.getItem('lp.job') || '', chat: localStorage.getItem('lp.chat') || '' }));
        localStorage.setItem('lp.mode', 'code');
      } catch { /* 存不了就按默认 */ }
    }
  }
  const get = (k, d) => { try { return localStorage.getItem(k) ?? d; } catch { return d; } };
  const put = (k, v) => { try { localStorage.setItem(k, v); } catch { /* 存不了就只管这一次 */ } };
  const $id = (id) => document.getElementById(id);
  const svg = (d) => `<svg aria-hidden="true" viewBox="0 0 24 24">${d}</svg>`;
  const I = {
    clock: svg('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>'),
    plus: svg('<path d="M5 12h14M12 5v14"/>'),
    up: svg('<path d="M12 19V5M5 12l7-7 7 7"/>'),
    stop: svg('<rect x="7" y="7" width="10" height="10" rx="1.5"/>'),
    chev: svg('<path d="m6 9 6 6 6-6"/>'),
    right: svg('<path d="m9 6 6 6-6 6"/>'),
    check: svg('<path d="M20 6 9 17l-5-5"/>'),
    x: svg('<path d="M18 6 6 18M6 6l12 12"/>'),
    cloud: svg('<path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/>'),
    pc: svg('<rect x="2" y="4" width="20" height="13" rx="2"/><path d="M8 21h8M12 17v4"/>'),
    folder: svg('<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>'),
    gear: svg('<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-2.8 1.2V21a2 2 0 1 1-4 0v-.1A1.7 1.7 0 0 0 9 19.4a1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0-1.2-2.8H3a2 2 0 1 1 0-4h.1A1.7 1.7 0 0 0 4.6 9a1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 2.8-1.2V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 2.8 1.2l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0 1.2 2.8H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1Z"/>'),
    book: svg('<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20V3H6.5A2.5 2.5 0 0 0 4 5.5z"/><path d="M4 19.5A2.5 2.5 0 0 0 6.5 22H20v-5"/>'),
    list: svg('<path d="M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01"/>'),
    panel: svg('<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M15 4v16"/>'),
    diff: svg('<rect x="4" y="4" width="16" height="16" rx="3"/><path d="M12 8v6M9 11h6M9 17h6"/>'),
    file: svg('<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6"/>'),
    side: svg('<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>'),
    fork: svg('<circle cx="6" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><circle cx="18" cy="7" r="2"/><path d="M6 7v10M18 9a6 6 0 0 1-6 6H6"/>'),
    bg: svg('<path d="m12 3 9 9-9 9-9-9z"/><path d="m8 12 4 4 4-4"/>'),
    copy: svg('<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1"/>'),
    edit: svg('<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>'),
    back: svg('<path d="M3 7v6h6"/><path d="M21 17a9 9 0 0 0-15-6.7L3 13"/>'),
    pin: svg('<path d="M12 17v5M9 3h6l-1 6 3 3v2H7v-2l3-3z"/>'),
    speak: svg('<path d="M11 5 6 9H2v6h4l5 4z"/><path d="M15.5 8.5a5 5 0 0 1 0 7M19 5a10 10 0 0 1 0 14"/>'),
    dots: svg('<circle cx="5" cy="12" r="1.2"/><circle cx="12" cy="12" r="1.2"/><circle cx="19" cy="12" r="1.2"/>'),
    term: svg('<rect x="3" y="4" width="18" height="16" rx="2"/><path d="m7 9 3 3-3 3M13 15h4"/>'),
    read: svg('<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>'),
    run: svg('<path d="m5 7 5 5-5 5M12 19h7"/>'),
    plug: svg('<path d="M9 2v6M15 2v6M6 8h12v4a6 6 0 0 1-12 0zM12 18v4"/>'),
    todo: svg('<path d="M9 6h11M9 12h11M9 18h11"/><path d="m3 6 1.5 1.5L7 5M3 12l1.5 1.5L7 11"/>'),
    eye: svg('<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>'),
    code: svg('<path d="m16 18 6-6-6-6M8 6l-6 6 6 6"/>'),
    dup: svg('<rect x="8" y="8" width="13" height="13" rx="2"/><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3"/>'),
    fold: svg('<path d="M12 3v6M9 6l3 3 3-3M12 21v-6M9 18l3-3 3 3M4 12h16"/>'),
    tree: svg('<path d="M10 6h10M10 12h10M10 18h10M4 6h2M4 12h2M4 18h2"/>'),
    max: svg('<path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/>'),
    min: svg('<path d="M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7"/>'),
    zoom: svg('<circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3M11 8v6M8 11h6"/>'),
    clip: svg('<path d="m21.4 11.1-9.2 9.2a6 6 0 0 1-8.5-8.5l9.2-9.2a4 4 0 0 1 5.7 5.7l-9.2 9.2a2 2 0 0 1-2.8-2.8l8.5-8.5"/>'),
    slash: svg('<rect x="3" y="3" width="18" height="18" rx="3"/><path d="m15 7-6 10"/>'),
    ext: svg('<path d="M7 17 17 7M8 7h9v9"/>'),
    chap: svg('<path d="M6 3h12v18l-6-4-6 4z"/>'),
    globe: svg('<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>'),
    pm: svg('<path d="M12 4v8M8 8h8M8 19h8"/>'),
    refresh: svg('<path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/>'),
    alert: svg('<path d="M12 4 2.5 20h19z"/><path d="M12 10v4M12 17h.01"/>'),
  };
  // 状态栏额度：每家一个小图标（自己画的简笔：Claude 光芒、Codex 六角、反重力上升的弧）
  const FAM_IC = {
    claude: svg('<path d="M12 3v18M3 12h18M5.6 5.6l12.8 12.8M18.4 5.6 5.6 18.4"/>'),
    codex: svg('<path d="m12 3 7.8 4.5v9L12 21l-7.8-4.5v-9z"/><path d="m9.5 10 2.5 2-2.5 2M13 14.5h2"/>'),
    agy: svg('<path d="M4 19a8 8 0 0 1 16 0"/><path d="M12 15V4M8.5 7.5 12 4l3.5 3.5"/>'),
  };
  const STEP_IC = { create: I.file, edit: I.edit, read: I.read, run: I.run, mcp: I.plug, todo: I.todo, other: I.gear };
  const PANEL_IC = { changes: I.diff, files: I.file, side: I.side, bg: I.bg };
  const EXECS = [{ id: 'claude', name: 'Claude' }, { id: 'agy', name: '反重力' }, { id: 'codex', name: 'Codex' }];
  const PERMS = UX.CODE_PERMS;
  const exName = (id) => (EXECS.find((x) => x.id === id) || { name: id || '' }).name;
  let mdl = {}; try { mdl = JSON.parse(get('lp.codeModel', '{}')) || {}; } catch { mdl = {}; }
  // dir：工作目录的完整路径（早先存过「节点/项目」，读出来时按项目换成路径）
  const newView = () => ({ scope: 'session', turn: '', key: '', data: null, err: '', at: 0 });
  const newFiles = () => ({ key: '', list: null, q: '', path: '', file: null, mode: {}, fold: new Set(), at: 0 });
  const CM = {
    get pend() { return attachments(dk()); }, imgCache: new Map(),
    env: get('lp.codeEnv', 'local'), dir: get('lp.codeDir', ''), exec: mdl.exec || 'claude', model: mdl.model || '', effort: mdl.effort || '', perm: UX.codePermId(get('lp.codePerm', 'ask')),
    id: get('lp.codeSess', ''), sess: null, list: null, phoneDirs: null, caps: null, envs: null, menu: null, models: {}, html: {}, err: '',
    tabs: [], tab: '', view: newView(), files: newFiles(), version: 0, modelChosen: Boolean(mdl.exec),
    side: {}, sideMsgN: 0, editN: 0, imgs: new Map(), speaking: 0, narrowView: '', narrowAct: false, narrowSide: false,
    rejectWhyAid: '', rejectWhyText: '',
  };
  try { const t = JSON.parse(get('lp.codeTabs', '[]')); if (Array.isArray(t)) CM.tabs = t.filter((x) => UX.CODE_PANEL.some((p) => p.id === x)); } catch { /* 坏了就空着 */ }
  CM.tab = CM.tabs.includes(get('lp.codeTab', '')) ? get('lp.codeTab', '') : CM.tabs[0] || '';
  const ready = () => Boolean(typeof S === 'object' && S.features && S.features.codeMode); // 后端 CM-A：回环本机才有
  const onCode = () => LPT.mode === 'code';
  const nodes = () => typeof FL !== 'undefined' && Array.isArray(FL.nodes) ? FL.nodes : [];
  // 环境行：按节点名排好（loop-ux envRows），再套上后端 /flow/code/envs 说的能不能跑（节点会话 CM-B 之前不支持，写原因灰掉）
  function envs() {
    const rows = UX.envRows(nodes(), { cloud: Boolean(window.LP_CLOUD_IN) }), E = (CM.envs && CM.envs.list) || [];
    return rows.map((r) => {
      const e = E.find((x) => x.id === r.id);
      if (e?.supported === false) return { ...r, on: false, why: e.unsupportedReason || '还不能在这里跑' };
      if (!r.hint && (e?.online === false || !r.on)) return { ...r, on: false, why: '这台电脑已离线，请等它上线或重新选择' };
      return r;
    });
  }
  const envOf = (id) => envs().find((r) => r.id === id) || { id, name: String(id).replace(/^node:/, '') + '（找不到）', on: false, why: '找不到原来的电脑，请重新选择电脑和文件夹' };
  const envIc = (id) => (id === 'local' ? I.pc : I.cloud);
  // 选中的环境下有哪些项目（本机 = local-pc 节点的项目）：值是完整路径
  function projects(envId) {
    const name = envId === 'local' ? 'local-pc' : envId.startsWith('node:') ? envId.slice(5) : '';
    const n = nodes().find((x) => x.name === name);
    return ((n && n.projects) || []).filter((p) => p.path && !p.parent).map((p) => ({ v: p.path, id: name + '/' + p.id, name: p.label || p.id }));
  }
  const norm = (p) => {
    const v = String(p || '').replace(/[\\/]+$/, '');
    return /^(?:[a-z]:|\\\\)/i.test(v) ? v.replace(/\\/g, '/').toLowerCase() : v;
  };
  const base = (p) => String(p || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || p;
  function dirName(env, dir) { const p = projects(env).find((x) => norm(x.v) === norm(dir) || x.id === dir); return p ? p.name : dir ? base(dir) : ''; }
  function fixDir() { // 「节点/项目」→ 路径（老存法）；项目还没读到就先留着
    if (!CM.dir || /[\\/]/.test(CM.dir.replace(/^[^/]+\//, ''))) return;
    const p = projects(CM.env).find((x) => x.id === CM.dir); if (p) { CM.dir = p.v; put('lp.codeDir', p.v); }
  }
  function dirReady() {
    if (!envOf(CM.env).on || !/^(?:[a-z]:[\\/]|[\\/]|~(?:[\\/]|$))/i.test(CM.dir)) return false;
    return CM.env === 'local' || projects(CM.env).some((p) => norm(p.v) === norm(CM.dir));
  }
  const S0 = () => CM.sess; // 当前打开的会话（SessionDetail）
  const curEnv = () => (S0() ? S0().env || 'local' : CM.env);
  const envText = () => { const s = S0(), e = envOf(curEnv()), d = s ? base(s.cwd) : dirName(CM.env, CM.dir); return e.name + (d ? ' · ' + d : ''); };
  const time = (t) => (typeof fcTime === 'function' ? fcTime(t) : '');
  const ago = (t) => (t && typeof flAgo === 'function' ? flAgo(t) : '');
  const md = (t) => (typeof fcMd === 'function' ? fcMd(t || '') : esc(t || ''));
  const fail = (e) => {
    if (e && e.code === 'pc_only') {
      const m = String(e.message || '').trim();
      return toast(m && !/^HTTP\s+\d+$/i.test(m) ? m : '这一步要到电脑上做', 'warn');
    }
    // 文件夹没开放给回环：弹窗一键加成项目（loop-task.js），加好了提示再发一次
    const added = window.lpDirNotOpen && window.lpDirNotOpen(e);
    if (added) return added.then((ok) => { if (ok) toast('加好了，再发一次就行', 'ok'); });
    toast(typeof friendlyErr === 'function' ? friendlyErr(e) : e.message, 'err');
  };
  // 会话没读到时右栏各页签显示这句，不能一直挂着会动的骨架条
  const NO_SESS = '<p class="muted">没读到会话</p>';
  const setH = (el, h, keep) => {
    if (!el || el.dataset.h === h) return;
    const snap = keep && typeof flSnap === 'function' ? flSnap(el) : null;
    el.dataset.h = h; el.innerHTML = h;
    if (snap) flRestore(el, snap);
    if (h.includes('cm-clock')) clocks(); // 用时标签是空的，画完马上填上，不等下一秒
  };
  // 跳到收在折叠块里的消息（置顶、章节）：先把外面那几层折叠块打开
  const openAround = (el) => { for (let d = el.closest?.('details:not([open])'); d; d = d.parentElement?.closest?.('details:not([open])')) { d.open = true; d.dataset.user = '1'; } };
  // 你亲手点开 / 收起的折叠块，重画时保住（flRestore 认 data-user）
  document.addEventListener('click', (e) => { const s = e.target.closest?.('#cm summary'); if (s) s.parentElement.dataset.user = '1'; }, true);

  // ---- 接口 ----
  const api = (p, body) => {
    const version = CM.version;
    const result = vps('/flow/code/' + p, body ? { method: 'POST', body } : { timeout: 15000 });
    if (p !== 'session' || body?.action !== 'stop') return result;
    return result.then(r => {
      // 只用当前会话的应答。先撤下运行提示，再由 act 补读详情。增量底稿仍只认上次详情。
      if (body.startKey && deskStartup()?.startKey !== body.startKey) return r;
      if (version === CM.version && CM.id === body.id && CM.sess?.id === body.id && r?.id === body.id && r.running === false) {
        clearTimeout(P.t); P.t = 0; P.seq++; P.busy = false; P.tail = 3;
        if (P.listBusy) { P.list++; P.listBusy = P.listAgain = false; P.listAt = undefined; }
        CM.sess = { ...CM.sess, ...r, pendingApproval: null, pendingQuestion: null,
          backgroundTasks: (CM.sess.backgroundTasks || []).filter(t => t.kind !== 'turn') };
        CM.list = CM.list?.map(s => s.id === r.id ? { ...s, ...r } : s);
        redrawCode();
      }
      return r;
    });
  };
  const q = (o) => Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== '').map(([k, v]) => k + '=' + encodeURIComponent(v)).join('&');
  const P = { t: 0, tail: 0, seq: 0, list: 0, caps: 0 };
  const pickWrites = new Map();
  const phoneMode = () => document.documentElement.dataset.phone === '1';
  const PHONE_LIST_MS = 15000, PHONE_RUN_MS = 3000;
  function phoneScreen() {
    if (document.hidden || !onCode() || S.page !== 'flow' || document.documentElement.dataset.app !== 'code') return '';
    // Code 也挂在工作流页。停止旧单的详情轮询和「已看」标记，切回时 LPT.open 会按 lp.flowBack 恢复。
    if (phoneMode() && typeof FL !== 'undefined' && FL.open) FL.open = null;
    if (document.documentElement.classList.contains('lp-open')) return get('lp.codeRecent', '') === '0' ? '' : 'list';
    // 窄屏两屏（G 单）：在会话列表屏时只轮询列表，哪怕还记着上次打开的会话
    if (CM.narrowView === 'list' && document.documentElement.classList.contains('lp-narrow')) return 'list';
    if (P.screenVersion === CM.version) return P.screen;
    return CM.id ? 'session' : 'list';
  }
  // 与电脑的 rowDelta 对应。数组里的 [起点, 行数] 复用原行，其余是新行，不能按步骤 id 去重（同一工具可能重用 id）。
  function mergeRows(old, rows, read = x => x) {
    if (rows === undefined) return old;
    const result = [];
    for (const row of rows) {
      if (!Array.isArray(row)) { result.push(read(row)); continue; }
      const [i, n] = row;
      if (row.length !== 2 || !Number.isSafeInteger(i) || !Number.isSafeInteger(n) || i < 0 || n < 1 || i + n > old.length)
        throw Error('收到的会话内容不完整');
      result.push(...old.slice(i, i + n));
    }
    return result;
  }
  function mergeSession(base, reply) {
    if (!reply?.delta) return reply;
    if (!base || base.id !== reply.id || !reply.cursor || reply.since !== base.cursor) throw Error('会话有变化，请重新读取');
    const { set, unset, msgs, turns } = reply.delta;
    const d = { ...base, ...set, cursor: reply.cursor };
    for (const k of unset || []) delete d[k];
    d.msgs = mergeRows(base.msgs, msgs);
    d.turns = mergeRows(base.turns, turns, t => {
      const old = base.turns.find(prev => prev.n === t.n);
      return { ...t, steps: mergeRows(old?.steps || [], t.steps) };
    });
    return d;
  }
  // 电脑随详情刷新授权提示，独立于待批卡和正在填写的答案。
  function showPhoneAllows() {
    const s = S0(), box = $id('cm-request'), version = CM.version;
    let row = $id('cm-phone-allows');
    if (!box || !s?.phoneAllows?.length) return row?.remove();
    const follow = feed.before();
    if (!row) {
      row = document.createElement('div');
      row.id = 'cm-phone-allows'; row.className = 'notice cm-banner';
      box.append(row);
    }
    const kind = { execute: '运行命令', edit: '改文件', read: '读文件', delete: '删文件' };
    const list = s.phoneAllows.map(a => (kind[a.kind] || '工具') + '（' + a.tool + '，配对编号末四位 ' + a.phoneId.slice(-4) + '）');
    setH(row, '<span>手机已为本会话允许' + esc(list.join('、')) + '</span> <button type="button" class="btn sm">清除手机授权</button>');
    if (follow) feed.jumpToBottom(false);
    const clear = row.querySelector('button');
    clear.disabled = Boolean(CM.err);
    clear.onclick = () => {
      if (CM.id !== s.id || CM.version !== version || clear.disabled) return;
      clear.disabled = true;
      return act({ action: 'clear-phone-allows' }, '已清除这个会话的手机授权');
    };
  }
  // G 单切屏后调用 lpCodeRedraw('list' | 'session' | 'new')，不传参只按合并好的数据重画。
  function redrawCode(screen) {
    if (phoneMode() && screen) {
      P.screen = screen; P.screenVersion = CM.version;
      if (screen !== 'session') { clearTimeout(P.t); P.t = 0; P.seq++; P.busy = false; }
      if (screen === 'list' || screen === 'new' && !CM.list) loadList();
      if (screen === 'session' && CM.id && !P.busy) loadSess();
    }
    if (onCode() && (!phoneMode() || !document.hidden)) {
      paint();
      if (!phoneMode()) showPhoneAllows();
    }
  }
  window.lpCodeRedraw = redrawCode;
  if (phoneMode()) window.lpCodeNotice = () => {
    const screen = phoneScreen();
    if (screen === 'session') {
      // 提示不废弃已经在路上的增量。先合入它，再用新游标补读一次。
      if (P.busy) P.again = P.seq;
      else loadSess();
    }
    if (screen === 'list') {
      if (P.listBusy) P.listAgain = true;
      else loadList(true);
    }
  };
  function later(id, ms, started) {
    clearTimeout(P.t);
    if (phoneMode()) {
      P.t = 0;
      if (!ms || phoneScreen() !== 'session') return;
      // 按两次发起的间隔算，别每轮额外等一趟网络。上一读回来才约下一读。
      ms = started == null ? Math.max(PHONE_RUN_MS, ms)
        : Math.max(200, PHONE_RUN_MS - Math.max(0, Date.now() - started));
    }
    if (ms) P.t = setTimeout(() => {
      if (CM.id !== id || !onCode() || document.hidden) return;
      P.t = 0;
      loadSess();
    }, ms);
  }
  async function loadSess() {
    const id = CM.id; if (!id || !ready()) return;
    const mobile = phoneMode();
    if (mobile && phoneScreen() !== 'session') return;
    clearTimeout(P.t);
    const seq = ++P.seq, started = mobile ? Date.now() : null;
    // 电脑也走增量（12-16）：第一次带空的 since 拿游标，之后只收变了的字段、消息和步骤（没变的行回包里只是 [起点, 行数]）
    const base = CM.sess?.id === id && P.base?.id === id ? P.base : null;
    let d, received = false;
    P.busy = true;
    try {
      const reply = await api('session?' + q({ id, limit: 200, since: base?.cursor }) + (!mobile && !base?.cursor ? '&since=' : ''));
      if (CM.id !== id || seq !== P.seq) return;
      received = true;
      d = mergeSession(base, reply);
      if (!d || d.id !== id || !Array.isArray(d.msgs) || d.msgs.some(m => !m || typeof m !== 'object') ||
          !Array.isArray(d.turns) || d.turns.some(t => !t || typeof t !== 'object')) throw Error('收到的会话内容不完整');
    } catch (e) {
      if (CM.id !== id || seq !== P.seq) return;
      if (received || e.status === 404) P.base = null; // 合不上就下次整份重读；断线后仍可从上次收到的位置续读
      // 会话被别的窗口删了 / 过期清掉：回到新会话，不卡在报错上（新手不知道要点「新建」）
      if (e.status === 404) { CM.id = ''; CM.sess = null; CM.err = ''; P.screenVersion = null; put('lp.codeSess', ''); redrawCode(); loadList(); return; }
      CM.err = friendlyErr(e);
      later(id, 3500);
      redrawCode();
      return;
    } finally {
      if (seq === P.seq) {
        P.busy = false;
        if (P.again === seq) Promise.resolve().then(() => { if (seq === P.seq) loadSess(); });
      }
    }
    if (CM.id !== id || seq !== P.seq) return;
    if (CM.sess?.upd > d.upd) return later(id, 1200);
    const first = !CM.sess, was = CM.sess?.running;
    P.base = d.cursor ? { ...d } : null; // 保存模型回包会就地改 CM.sess 顶层字段，不能改到下次增量的底稿；旧版回环不给游标就每次整份读
    if (mobile) {
      // 回到列表时先画缓存。让同一行的运行和待处理提示跟上详情，不把消息或步骤塞进列表。
      const row = CM.list?.find(s => s.id === id);
      if (row && !(row.upd > d.upd)) {
        for (const k of ['running', 'status', 'activity', 'hasPendingApproval', 'hasPendingQuestion', 'hasPendingPlan', 'hasCompletedTurn'])
          if (k in d) row[k] = d[k];
      }
    }
    CM.sess = d; CM.err = '';
    CM.voice?.vm?.onSess(d); // 语音模式：回复做完就念，要确认时暂停听
    if (first || ((!was || !d.running) && !pickWrites.has(id))) syncPicks(d);
    redrawCode();
    if (was && !d.running && !mobile) loadList();
    if (was && !d.running) quotaTurnEnd(d);
    const live = d.running || d.terminalOpen;
    if (was && !live) P.tail = mobile ? 3 : 12; // 一轮刚结束：/context 用量分项在后台补，再看半分钟，之后空闲停读
    later(id, live ? 1200 : P.tail > 0 && P.tail-- ? (mobile ? 10000 : 2500) : 0, live ? started : null);
  }
  // 会话开着时，输入框底下的胶囊跟会话走（换会话 / 别的窗口改了）
  function syncPicks(d) {
    CM.exec = d.executor || CM.exec; CM.model = d.pick || ''; CM.effort = d.effort || ''; CM.perm = UX.codePermId(d.permMode);
  }
  async function loadList(force = false) {
    if (!ready() || (P.listBusy && !force)) return;
    if (phoneMode()) {
      // 恢复旧会话后可能还没读过列表。新建页只在缺数据时取一次文件夹，不常驻轮询。
      const screen = phoneScreen();
      if (screen !== 'list' && !(screen === 'new' && !CM.list)) return;
      if (P.listBusy || !force && Date.now() - P.listAt < PHONE_LIST_MS) return;
      P.listAt = Date.now();
    }
    const seq = ++P.list;
    P.listBusy = true;
    let gotPhoneDirs = false;
    try {
      const r = await api('sessions');
      if (seq !== P.list) return;
      const validRows = rows => Array.isArray(rows) && rows.every(b => validSessionId(b?.id));
      if (!validRows(r?.list) || (r.corrupt != null && !validRows(r.corrupt))) throw Error('会话列表不完整');
      CM.list = r.list; CM.corrupt = r.corrupt || []; CM.listErr = '';
      if (phoneMode()) { CM.phoneDirs = Array.isArray(r.phoneDirs) ? r.phoneDirs : undefined; gotPhoneDirs = true; }
      if (CM.list.some(b => b.hasCompletedTurn === true)) UX.obFirstDone();
    } catch (e) { if (seq === P.list) CM.listErr = friendlyErr(e); }
    finally { if (seq === P.list) P.listBusy = false; }
    if (seq === P.list && gotPhoneDirs && phoneScreen() === 'new') {
      redrawCode();
      if (CM.menu === 'env') renderMenu();
    }
    if (seq === P.list && window.lpRender) lpRender();
    if (seq === P.list && P.listAgain) { P.listAgain = false; loadList(true); }
  }
  function chooseExec() {
    if (CM.id || CM.modelChosen || !CM.caps) return;
    const available = EXECS.filter((x) => CM.caps.executors.some((e) => e.id === x.id && e.available));
    const ready = available.filter((x) => UX.codePermCap(CM.caps, x.id, CM.perm).ok);
    const first = (CM.env === 'local' && ready.find((x) => CM.obNode?.checks?.[x.id]?.loggedIn)) || ready[0] || available[0];
    if (first) CM.exec = first.id;
  }
  function loadCaps(force = false) {
    if (!ready()) return;
    const ce = curEnv();
    if (!force && P.loading && CM.capsEnv === ce) return P.loading;
    const seq = ++P.caps, switched = CM.capsEnv !== ce;
    CM.capsEnv = ce;
    if (switched) CM.caps = null;
    CM.capsErr = '';
    const path = 'caps' + (ce.startsWith('node:') ? '?' + q({ env: ce }) : '');
    P.loading = Promise.all([api(path), api('envs')]).then(([caps, env]) => {
      if (seq !== P.caps || ce !== curEnv()) return;
      if (!Array.isArray(caps?.executors) || !Array.isArray(env?.list)) throw Error('模型或电脑列表不完整');
      CM.caps = caps; CM.envs = env; CM.capsAt = Date.now(); chooseExec();
    }).catch((e) => {
      if (seq === P.caps && ce === curEnv()) CM.capsErr = friendlyErr(e);
    }).finally(() => {
      if (seq !== P.caps) return;
      P.loading = null;
      if (onCode()) {
        paintPicks(); if (!CM.id) paintPad();
        if (CM.menu) renderMenu();
      }
    });
    return P.loading;
  }
  // 手机只轮询可见页。电脑有会话在跑或上次读失败时每 3 秒更新列表，空闲时每 9 秒一次。
  let tickN = 0;
  setInterval(() => {
    if (document.hidden || !ready() || document.documentElement.dataset.app !== 'code') return;
    if (phoneMode()) {
      const screen = phoneScreen();
      if (!screen) return;
      if (screen === 'list') loadList();
      // 侧栏曾挡住会话，超时回调没有再约下一次。收起后补回当前会话的轮询。
      if (screen === 'session' && CM.id && !P.busy && !P.t && (CM.sess?.running || CM.sess?.terminalOpen || P.tail || CM.err)) loadSess();
    } else {
      tickN++;
      if (CM.listErr || (CM.list || []).some((b) => b.running) || tickN % 3 === 0) loadList();
    }
    if (onCode() && CM.capsEnv !== curEnv()) loadCaps();
  }, phoneMode() ? PHONE_LIST_MS : 3000);
  document.addEventListener('visibilitychange', () => {
    if (!phoneMode()) return;
    if (document.hidden) {
      if (P.listBusy) P.listAt = undefined;
      clearTimeout(P.t); P.t = 0; P.seq++; P.list++; P.busy = P.listBusy = P.listAgain = false;
    } else if (phoneScreen() === 'session' && !P.busy) loadSess();
    else loadList();
  });

  // ---- 手机与窄屏辅助（M2 G 单）：完全服从 LoopPhone.can 与 phoneBlock，不自判风险 ----
  const inPhone = () => Boolean(window.lpPhone?.inPhone?.() || window.LoopPhone || document.documentElement?.dataset?.phone === '1');
  const isNarrow = () => Boolean(window.lpPhone ? window.lpPhone.isNarrow() : document.documentElement?.classList?.contains('lp-narrow'));
  function pCan(method, path, action) {
    if (window.lpPhone && typeof window.lpPhone.can === 'function') return window.lpPhone.can(method, path, action);
    const lp = window.LoopPhone;
    if (!lp || typeof lp.can !== 'function') return true;
    try { return Boolean(action !== undefined ? lp.can(method, path, action) : lp.can(method, path)); }
    catch { return false; }
  }
  function phoneBlockText(item) {
    if (window.lpPhone && typeof window.lpPhone.phoneBlockText === 'function') return window.lpPhone.phoneBlockText(item);
    const pb = item && item.phoneBlock;
    if (Array.isArray(pb)) return pb.map((x) => String(x || '').trim()).filter(Boolean).join('；');
    return typeof pb === 'string' ? pb.trim() : '';
  }
  const canAttach = () => pCan('POST', '/flow/code/attach');
  function panelOpen(k) {
    if (isNarrow()) {
      if (CM.narrowView === 'list') return false;
      return k === 'act' ? Boolean(CM.narrowAct) : Boolean(CM.narrowSide);
    }
    return get(k === 'act' ? 'lp.codeAct' : 'lp.codeSide', '') === '1';
  }
  function setPanelOpen(k, on) {
    const v = Boolean(on);
    if (isNarrow()) {
      if (k === 'act') CM.narrowAct = v;
      else CM.narrowSide = v;
      return;
    }
    put(k === 'act' ? 'lp.codeAct' : 'lp.codeSide', v ? '1' : '');
  }
  function panelState(hasSess) {
    if (!hasSess) return { act: false, side: false, buttons: false };
    if (isNarrow()) {
      if (CM.narrowView === 'list') return { act: false, side: false, buttons: false };
      return { act: Boolean(CM.narrowAct), side: Boolean(CM.narrowSide), buttons: true };
    }
    return UX.codePanels(true);
  }
  function phoneAllowedDirs() {
    const out = [], seen = new Set();
    const add = (v, name) => {
      const k = norm(v);
      if (!v || !k || seen.has(k)) return;
      seen.add(k);
      out.push({ v, name: name || base(v) });
    };
    const localNode = nodes().find((x) => x.name === 'local-pc');
    for (const p of ((localNode && localNode.projects) || [])) {
      if (!p || !p.path || p.parent) continue;
      const ok = window.lpPhone?.isProjectAllowed ? window.lpPhone.isProjectAllowed(localNode, p) : (localNode.requiresApproval === false || p.trusted === true);
      if (ok) add(p.path, p.label || p.id);
    }
    for (const b of CM.list || []) {
      if (b && (!b.env || b.env === 'local') && b.cwd) add(b.cwd, dirName('local', b.cwd));
    }
    return out;
  }
  function phoneDirEntries(execId = CM.exec) {
    if (!Array.isArray(CM.phoneDirs)) {
      return phoneAllowedDirs().map((p) => ({ ...p, executors: null, usable: true, why: '' }));
    }
    const usableList = [], blockedList = [], seen = new Set();
    for (const raw of CM.phoneDirs) {
      if (!raw || typeof raw.dir !== 'string' || !raw.dir.trim()) continue;
      const k = norm(raw.dir);
      if (!k || seen.has(k)) continue;
      seen.add(k);
      const name = raw.name || dirName('local', raw.dir) || base(raw.dir);
      const validExecs = Array.isArray(raw.executors) && raw.executors.every((x) => typeof x === 'string' && x.trim());
      if (!validExecs) {
        // 形状不对（非数组或元素不是字符串）按「不知道」处理：不灰、不拦，交给电脑判断
        usableList.push({ v: raw.dir, name, executors: null, usable: true, why: '' });
        continue;
      }
      const execs = raw.executors;
      const usable = execs.includes(execId);
      let why = '';
      if (!usable) {
        if (execs.length) {
          const names = [...new Set(execs.map(exName).filter(Boolean))].join(' 或 ');
          why = `换成 ${names} 才能在这里开`;
        } else {
          why = `请先到电脑上用 ${exName(execId)} 在这里开一次`;
        }
      }
      const entry = { v: raw.dir, name, executors: execs, usable, why };
      (usable ? usableList : blockedList).push(entry);
    }
    return [...usableList, ...blockedList];
  }
  function phoneDirBlock(dir = CM.dir, execId = CM.exec) {
    if (!inPhone() || !Array.isArray(CM.phoneDirs) || !dir) return '';
    const list = phoneDirEntries(execId);
    const hit = list.find((p) => norm(p.v) === norm(dir));
    if (hit) return hit.usable ? '' : hit.why;
    if (!list.length) return '还没有在电脑上用过的文件夹，请先到电脑上允许一次。';
    return `这个文件夹还不能用 ${exName(execId)} 在手机上开，请换一个文件夹或到电脑上开一次。`;
  }
  function rowMenuActions(b) {
    if (!b) return [];
    const acts = [];
    if (pCan('POST', '/flow/code/session', 'rename')) acts.push('重命名');
    if (pCan('POST', '/flow/code/session', 'pin')) acts.push('置顶');
    if (b.sched && window.lpSched) acts.push('看定时任务');
    if (pCan('POST', '/flow/code/session', 'delete')) acts.push('删除');
    return acts;
  }
  function rowMenuTitle(b) {
    return rowMenuActions(b).join('、') || '更多';
  }
  function canRowMenu(b) {
    return rowMenuActions(b).length > 0;
  }
  function narrowListParts() {
    const canNew = pCan('POST', '/flow/code/session', 'create');
    const warn = CM.listErr ? `<p class="notice warn cm-nl-warn">会话列表没更新。${esc(CM.listErr)} <button type="button" data-cm="reload-list" class="btn sm">重试</button></p>` : '';
    if (!ready()) return { canNew, warn: '', body: '<p class="lp-none">这台的回环没有 Code 会话后端（要回环本机版）</p>', isList: false };
    if (!CM.list && !warn) { loadList(); return { canNew, warn: '', body: UX.skel('list', '正在读取会话…'), isList: false }; }
    if (!CM.list?.length && !CM.corrupt?.length) {
      return { canNew, warn, body: warn ? '' : `<div class="cm-nl-empty"><p>还没有 Code 会话</p>${canNew ? '<button type="button" class="btn primary" data-cm="narrow-new">+ 新建会话</button>' : ''}</div>`, isList: false };
    }
    const rows = (CM.list || []).map((b) => {
      const st = UX.codeState(b), mark = st.need && window.lpNeedIc ? lpNeedIc : `<span class="lp-dot ${st.dot}"></span>`;
      const sm = b.sched ? (window.lpSched && UX.schedMark(lpSched.get(b.sched), lpSched.bjWhen)) || { tone: 'off', tip: '由定时任务开的' } : null;
      const smark = sm ? `<span class="cm-envmark cm-schedm ${sm.tone}" title="${esc(sm.tip)}" aria-label="${esc(sm.tip)}">${I.clock}</span>` : '';
      const sub = [st.text || ago(b.upd), b.cwd ? base(b.cwd) : '', b.env && b.env !== 'local' ? envOf(b.env).name : ''].filter(Boolean).join(' · ');
      const more = canRowMenu(b) ? `<button type="button" class="cm-nl-more" data-cm="row-menu" data-v="${esc(b.id)}" aria-label="更多：${esc(b.title || '会话')}" title="${esc(rowMenuTitle(b))}">${I.dots}</button>` : '';
      return `<div class="cm-nl-item${st.need ? ' need' : ''}${b.id === CM.id ? ' cur' : ''}" role="listitem">`
        + `<button type="button" class="cm-nl-btn" data-cm="open" data-v="${esc(b.id)}" aria-current="${b.id === CM.id}">${mark}<span class="cm-nl-info"><span class="cm-nl-t">${smark}${b.pinned ? `<span class="cm-pinm" aria-label="已置顶">${I.pin}</span>` : ''}${esc(b.title || '新会话')}</span>${sub ? `<span class="cm-nl-sub">${esc(sub)}</span>` : ''}</span><span class="cm-nl-go" aria-hidden="true">›</span></button>${more}</div>`;
    }).join('');
    const corrupt = (CM.corrupt || []).length ? `<p class="lp-none">${CM.corrupt.length} 个会话文件坏了，先不动它们</p>` : '';
    return { canNew, warn, body: `${rows}${corrupt}`, isList: true };
  }
  function narrowListHtml() {
    const p = narrowListParts();
    const head = `<div class="cm-nl-head"><h1>Code 会话</h1><div class="cm-nl-acts"><button type="button" class="btn sm ghost" data-cm="reload-list" aria-label="刷新会话列表">刷新</button>${p.canNew ? '<button type="button" class="btn sm primary" id="cm-nl-new" data-cm="narrow-new">+ 新会话</button>' : ''}</div></div>`;
    const status = `<div class="cm-nl-status" id="cm-nl-status" role="status" aria-live="polite" aria-atomic="true">${p.warn}</div>`;
    return `${head}${status}<div class="cm-nl-body" id="cm-nl-body"${p.isList ? ' role="list" aria-label="Code 会话列表"' : ''}>${p.body}</div>`;
  }
  function restoreFocusKey(container, focusKey) {
    if (!container || !focusKey) return;
    const all = [...(container.querySelectorAll?.('[data-cm]') || [])];
    const same = all.find((b) => (b.dataset?.cm || '') === focusKey.cm && (b.dataset?.v || '') === focusKey.v);
    const sameRow = !same && focusKey.v ? all.find((b) => b.dataset?.cm === 'open' && (b.dataset?.v || '') === focusKey.v) : null;
    (same || sameRow || container.querySelector?.('.cm-nl-btn, .cm-nl-head button'))?.focus?.({ preventScroll: true });
  }
  function paintNarrowList() {
    const cm = $id('cm'), listEl = $id('cm-narrow-list');
    if (!cm || !listEl) return;
    const narrow = isNarrow();
    if (!narrow) {
      cm.dataset.narrowView = '';
      listEl.hidden = true;
      return;
    }
    if (!CM.narrowView) CM.narrowView = CM.id ? 'chat' : 'list';
    cm.dataset.narrowView = CM.narrowView;
    const showList = CM.narrowView === 'list';
    listEl.hidden = !showList;
    if (!showList) return;
    const p = narrowListParts();
    const qList = (id) => listEl.querySelector?.('#' + id) || $id(id);
    if (listEl.dataset.mode !== 'narrow') {
      listEl.dataset.mode = 'narrow';
      listEl.dataset.h = '';
      setH(listEl, `<div class="cm-nl-head"><h1>Code 会话</h1><div class="cm-nl-acts"><button type="button" class="btn sm ghost" data-cm="reload-list" aria-label="刷新会话列表">刷新</button><button type="button" class="btn sm primary" id="cm-nl-new" data-cm="narrow-new"${p.canNew ? '' : ' hidden'}>+ 新会话</button></div></div>`
        + '<div class="cm-nl-status" id="cm-nl-status" role="status" aria-live="polite" aria-atomic="true"></div>'
        + '<div class="cm-nl-body" id="cm-nl-body"></div>');
    }
    const statusEl = qList('cm-nl-status');
    const bodyEl = qList('cm-nl-body');
    const newBtn = qList('cm-nl-new');
    if (statusEl && bodyEl) {
      if (newBtn) newBtn.hidden = !p.canNew;
      setH(statusEl, p.warn);
      if (p.isList) {
        bodyEl.setAttribute('role', 'list');
        bodyEl.setAttribute('aria-label', 'Code 会话列表');
      } else {
        bodyEl.removeAttribute('role');
        bodyEl.removeAttribute('aria-label');
      }
      if (bodyEl.dataset.h === p.body) return;
      const ae = document.activeElement;
      const focusKey = ae && bodyEl.contains?.(ae) && ae.dataset ? { cm: ae.dataset.cm || '', v: ae.dataset.v || '' } : null;
      setH(bodyEl, p.body);
      restoreFocusKey(bodyEl, focusKey);
      return;
    }
    // 轻量测试环境（无子 DOM 解析）回退：内容没变不重画，变了保住焦点行
    const html = narrowListHtml();
    if (listEl.dataset.h === html) return;
    const ae = document.activeElement;
    const focusKey = ae && listEl.contains?.(ae) && ae.dataset ? { cm: ae.dataset.cm || '', v: ae.dataset.v || '' } : null;
    setH(listEl, html);
    restoreFocusKey(listEl, focusKey);
  }
  function focusChatScreen() {
    const target = $id('cm-nb-back')
      || $id('cm-top')?.querySelector?.('[data-cm="narrow-back"]')
      || $id('cm-top')
      || $id('cm-pad');
    if (!target) return;
    if (target.id === 'cm-top' || target.id === 'cm-pad') target.tabIndex = -1;
    target.focus?.({ preventScroll: true });
  }
  function narrowBack() {
    CM.narrowView = 'list';
    CM.narrowAct = false;
    CM.narrowSide = false;
    closeMenu(); rowMenuClose(); if (popOpen()) popClose();
    paintNarrowList();
    paintPanels();
    window.lpPhone?.syncDock?.();
    loadList(true); // 回到列表立刻刷新一次，不等手机列表的 15 秒间隔
    const target = $id('cm-narrow-list')?.querySelector?.('[aria-current="true"], .cm-nl-btn, .cm-nl-head button');
    target?.focus?.();
  }

  // ---- 进出 ----
  function changeSession(id) {
    commitRemovedImgs(dk());
    feed.reset();
    clearTimeout(CM.files.timer);
    CM.imgCache.clear(); CM.imgs.clear(); CM.imgSeq = (CM.imgSeq || 0) + 1;
    document.querySelector('.cm-lightbox')?.close();
    if (CM.speaking) { window.speechSynthesis?.cancel(); CM.speaking = 0; }
    clearTimeout(P.t); P.seq++; P.busy = false; P.tail = 0;
    closeMenu(); rowMenuClose(); if (popOpen()) popClose();
    Object.assign(CM, { id, sess: null, view: newView(), files: newFiles(), editN: 0, sideMsgN: 0,
      err: '', jump: true, version: CM.version + 1, narrowAct: false, narrowSide: false, rejectWhyAid: '', rejectWhyText: '' });
    put('lp.codeSess', id); TXT.clear();
  }
  function openSess(id) {
    UX.seenMark(id); // 点开即算看过（左栏小点）
    const fromList = isNarrow() && CM.narrowView === 'list';
    CM.narrowView = 'chat';
    if (CM.id !== id) changeSession(id);
    if (window.lpSetApp && document.documentElement.dataset.app !== 'code') return lpSetApp('code');
    LPT.showPage('code');
    if (fromList) {
      paintNarrowList();
      paintPanels();
      focusChatScreen();
    }
    if (!P.busy) loadSess();
  }
  function newSession(show = true) {
    if (show) CM.narrowView = 'chat';
    changeSession('');
    mdl = {}; try { mdl = JSON.parse(get('lp.codeModel', '{}')) || {}; } catch { mdl = {}; }
    Object.assign(CM, { modelChosen: Boolean(mdl.exec), exec: mdl.exec || 'claude', model: mdl.model || '', effort: mdl.effort || '', perm: UX.codePermId(get('lp.codePerm', 'ask')) });
    if (CM.capsEnv === CM.env) chooseExec();
    if (!show) return;
    LPT.showPage('code');
    $id('cm-input')?.focus();
  }
  function refresh() {
    loadList(true);
    if (onCode()) { if (CM.id) loadSess(); CM.obAt = 0; loadCaps(true); }
  }

  // ---- 骨架 ----
  function build(el) {
    CM.html = {};
    el.innerHTML = `<div class="cm" id="cm">
      <section class="cm-narrow-list" id="cm-narrow-list" aria-label="Code 会话列表" hidden></section>
      <div class="cm-main">
        <div class="cm-top" id="cm-top"></div>
        <div class="notice cm-banner" id="cm-stale" role="alert" hidden></div>
        <div class="cm-pad" id="cm-pad"></div>
        <div class="lp-newpill-anchor"><button type="button" class="lp-newpill" id="cm-newpill" aria-live="polite" aria-atomic="true" hidden></button></div>
        <div class="lp-composer cm-composer"><div class="cm-queue" id="cm-queue" hidden></div><div class="lp-box"><div class="cm-imgs" id="cm-imgs" hidden></div><span class="lp-sr" id="cm-imgs-sr" role="status" aria-live="polite" aria-atomic="true"></span>
          <textarea id="cm-input" rows="2" aria-label="描述任务或提出问题" placeholder="描述任务或提出问题（@ 引用文件，/ 命令和模板）"></textarea>
          <div class="lp-bar"><button type="button" class="lp-chip lp-plus" data-cm="attach" title="附上文件" aria-label="附上文件">${I.plus}</button>
            <button type="button" class="lp-chip lp-cm-btn" data-cm-ins="@" title="引用文件（@）" aria-label="引用文件">@</button>
            <button type="button" class="lp-chip lp-cm-btn" data-cm-ins="/" title="命令和模板（/）" aria-label="命令和模板">/</button>
            <span class="lp-hint" id="cm-hint" role="status" aria-live="polite" aria-atomic="true"></span><span class="lp-grow"></span>
            <span id="cm-voice" hidden></span>
            <button type="button" class="lp-send cm-stop" data-cm="stop" id="cm-stop" aria-label="停止这一轮（Esc）" title="停止这一轮（Esc）" hidden>${I.stop}</button>
            <button class="lp-send" data-cm="send" id="cm-send" aria-label="发送">${I.up}</button></div>
        </div>
        <div class="lp-under">
          <button type="button" class="lp-pick" data-cm="menu" data-v="env" id="cm-pk-env" aria-haspopup="menu" aria-expanded="false" title="在哪台机器、哪个文件夹里跑"></button>
          <span class="lp-grow"></span>
          <button type="button" class="lp-pick cm-pk-plain" data-cm="menu" data-v="model" id="cm-pk-model" aria-haspopup="menu" aria-expanded="false" title="交给哪家、用哪个模型、思考强度多高"></button>
          <button type="button" class="lp-pick cm-pk-plain" data-cm="menu" data-v="perm" id="cm-pk-perm" aria-haspopup="menu" aria-expanded="false" title="它能不能自己改文件、跑命令"></button>
          <button type="button" class="lp-pick cm-pk-plain cm-ctxu" data-cm="menu" data-v="ctx" id="cm-ctxu" aria-haspopup="menu" aria-expanded="false" title="上下文用量" hidden><svg viewBox="0 0 20 20" aria-hidden="true"><circle class="bg" cx="10" cy="10" r="7"/><circle class="fg" cx="10" cy="10" r="7" pathLength="100" stroke-dasharray="0 100"/></svg><span class="lp-pk-t"></span></button>
          <button type="button" class="lp-ring" data-cm="menu" data-v="quota" id="cm-quota" aria-haspopup="menu" aria-expanded="false" title="额度" hidden><svg viewBox="0 0 20 20" aria-hidden="true"><circle class="bg" cx="10" cy="10" r="7"/><circle class="fg" cx="10" cy="10" r="7" pathLength="100" stroke-dasharray="0 100"/></svg></button>
        </div></div>
      </div>
      <aside class="cm-act" id="cm-act" aria-label="活动面板" hidden></aside>
      <aside class="cm-side" id="cm-side" aria-label="侧面板" hidden></aside>
      <div class="cm-qbar" id="cm-qbar" role="group" aria-label="各家额度" hidden></div>
      <div class="lp-pkm" id="cm-pkm" role="menu" hidden></div>
      <div class="lp-pkm" id="cm-pkm2" role="menu" hidden></div>
    </div>`;
    const t = $id('cm-input');
    feed.bind($id('cm-pad'), $id('cm-newpill'));
    bindImgsBar($id('cm-imgs'));
    t.addEventListener('input', () => { UX.draftPut(t.dataset.dk || dk(), t.value); paintSend(); });
    t.addEventListener('compositionstart', () => { CM.composing = t; });
    t.addEventListener('compositionend', () => { CM.compEnd = Date.now(); CM.composing = null; });
    t.addEventListener('blur', () => { CM.composing = null; });
    t.addEventListener('keydown', (e) => {
      if (UX.shouldSend(e, UX.sendMode(get('lp.sendKey', '')), CM.compEnd || 0, Date.now())) { e.preventDefault(); send(); }
    });
    // 听写 + 语音模式（只在本机窗口显示；voice.js 没加载 = 这个版本不带语音）
    CM.voice = window.LPV?.mount($id('cm-voice'), {
      input: () => $id('cm-input'),
      hints: () => { const d = String(CM.dir || '').replace(/[\\/]+$/, ''); return d ? [d.split(/[\\/]/).pop()] : []; },
      bar: () => $id('cm-voice')?.closest('.lp-composer'),
      mode: { send: voiceSend, sess: S0, active: onCode },
    }) || null;
  }
  // 语音模式说完一句：当一条消息发出去，输入框里原来的草稿留着
  async function voiceSend(text) {
    const t = $id('cm-input');
    if (!t || t.disabled) return false;
    const prev = t.value;
    t.value = text;
    await send();
    const cur = $id('cm-input'), ok = !cur || cur.value !== text;
    if (cur && (!ok || prev)) { cur.value = prev; UX.draftPut(dk(), prev); paintSend(); }
    return ok;
  }
  // 草稿：新会话一份、每个会话一份（切过去再回来还在）
  const dk = () => 'code:' + (CM.id || 'new');
  const pending = new Map(), sending = new Map();
  const PHONE_RETRY_PFX = 'lp.codePhoneRetry.';
  const phoneSending = new Map(), phoneConfirmed = new Map(), phoneRetryKeys = new Map();
  let phoneMsgSeq = 0, phoneCreating = null;
  function phoneRetryRead(key) {
    if (phoneRetryKeys.has(key)) return phoneRetryKeys.get(key);
    try {
      const raw = sessionStorage.getItem(PHONE_RETRY_PFX + key);
      if (!raw) return null;
      const obj = JSON.parse(raw);
      if (obj && typeof obj.messageKey === 'string' && obj.messageKey) {
        phoneRetryKeys.set(key, obj);
        return obj;
      }
    } catch { /* 存读失败只用内存 */ }
    return null;
  }
  function phoneRetryWrite(key, rec) {
    if (!rec) {
      phoneRetryKeys.delete(key);
      try { sessionStorage.removeItem(PHONE_RETRY_PFX + key); } catch { /* 忽略 */ }
      return;
    }
    phoneRetryKeys.set(key, rec);
    try { sessionStorage.setItem(PHONE_RETRY_PFX + key, JSON.stringify(rec)); } catch { /* 忽略 */ }
  }
  function phoneMessageKeyFor(key, text) {
    const prev = phoneRetryRead(key);
    if (prev && prev.text === text && prev.messageKey) return prev.messageKey;
    const mk = 'pm_' + Date.now().toString(36) + '_' + (++phoneMsgSeq).toString(36) + '_' + Math.random().toString(36).slice(2, 8);
    phoneRetryWrite(key, { text, messageKey: mk, inflight: false });
    return mk;
  }
  function phoneMergeDraft(orig, cur) {
    if (!cur || cur === orig) return orig;
    return orig + '\n\n' + cur;
  }
  function phoneRecoverInflight(key) {
    if (phoneSending.has(key)) return false; // 电脑窗口发送中刷新了页面，也把那句找回到输入框
    if (phoneCreating && (key === 'code:new' || (phoneCreating.id && key === 'code:' + phoneCreating.id))) return false;
    const rec = phoneRetryRead(key);
    if (!rec || !rec.inflight || !rec.value) return false;
    if (rec.createdId && key !== 'code:' + rec.createdId) {
      // 新建会话已建好：只在已建会话里恢复并沿用原 key，新建页不恢复，避免重发再建会话
      const targetKey = 'code:' + rec.createdId;
      if (!phoneRetryRead(targetKey)) {
        phoneRetryWrite(targetKey, { text: rec.text, value: rec.value, messageKey: rec.messageKey, inflight: true, createdId: rec.createdId });
      }
      phoneRetryWrite(key, null);
      return false;
    }
    const merged = phoneMergeDraft(rec.value, UX.draftGet(key));
    UX.draftPut(key, merged);
    phoneRetryWrite(key, { text: rec.text, value: rec.value, messageKey: rec.messageKey, inflight: false });
    if (rec.createdId) {
      const newRec = phoneRetryRead('code:new');
      if (newRec && newRec.createdId === rec.createdId) phoneRetryWrite('code:new', null);
    }
    return true;
  }
  function toastOpenSess(id, msg, actionLabel = '打开会话 ›') {
    const box = $id('toasts');
    if (box && typeof document.createElement === 'function') {
      const el = document.createElement('div');
      el.className = 'toast err cm-toast-go';
      el.setAttribute('role', 'status');
      setH(el, `<button type="button" class="cm-toast-go-btn" data-cm="toast-open" data-v="${esc(id)}">`
        + `<span class="cm-toast-go-msg">${esc(msg)}</span>`
        + `<span class="cm-toast-go-act">${esc(actionLabel)}</span>`
        + '</button>');
      let done = false;
      const goSess = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        el.remove?.();
        openSess(id);
      };
      el.addEventListener('click', (ev) => { ev?.stopPropagation?.(); goSess(); });
      const btn = el.querySelector?.('[data-cm="toast-open"]');
      if (btn) btn.addEventListener?.('click', (ev) => { ev?.stopPropagation?.(); goSess(); });
      box.append(el);
      const timer = setTimeout(() => { done = true; el.remove?.(); }, 10000);
      return el;
    }
    toast(msg, 'err');
    return null;
  }
  function phoneOptInSession(s, opt) {
    if (!s || !opt) return false;
    const mk = opt.messageKey;
    const txt = String(opt.text || '').trim();
    const txt200 = txt.slice(0, 200).trim();
    const msgs = Array.isArray(s.msgs) ? s.msgs : [];
    if (msgs.some((m) => m && m.role === 'user' && ((mk && m.messageKey && m.messageKey === mk)
      || (opt.baseMsgN != null && Number(m.n) > opt.baseMsgN && txt && shownText(m).trim() === txt)))) return true;
    const queue = Array.isArray(s.queue) ? s.queue : [];
    return queue.some((q) => {
      if (!q) return false;
      if (typeof q === 'string') return Boolean(txt && (q.trim() === txt || q.trim() === txt200));
      if (mk && q.messageKey && q.messageKey === mk) return true;
      const qt = typeof q.text === 'string' ? shownText(q).trim() : '';
      return Boolean(txt && qt && (qt === txt || qt === txt200));
    });
  }
  function phoneConfirmedAdd(key, item) {
    const list = (phoneConfirmed.get(key) || []).filter((x) => x.messageKey !== item.messageKey);
    list.push(item);
    phoneConfirmed.set(key, list.slice(-10));
  }
  function phoneConfirmedFor(s, key) {
    const list = phoneConfirmed.get(key);
    if (!list || !list.length) return [];
    if (!s) return list;
    const rest = list.filter((x) => !phoneOptInSession(s, x));
    if (rest.length) phoneConfirmed.set(key, rest); else phoneConfirmed.delete(key);
    return rest;
  }
  function deskStartup() {
    const opt = phoneSending.get(dk());
    return opt?.startKey ? opt : null;
  }
  function startupHtml(label, startedAt, stopped = false) {
    // 秒数别写进 HTML：setH 按整段字符串比较，秒数一变就整块重画（对话流重放进场动画、圆点重新起圈 → 屏幕一闪）；数字由 clocks() 每秒填
    const elapsed = startedAt && !stopped ? `<span class="cm-clock" data-t0="${Number(startedAt)}"></span>` : '';
    return `<div class="lp-status cm-sending-run" role="status" aria-live="polite">${stopped ? '' : '<span class="lp-spin" aria-hidden="true"></span>'}<span class="t">${esc(label)}</span>${elapsed}</div>`;
  }
  async function readStartup() {
    const opt = deskStartup();
    if (!opt?.dispatched || opt.stopping || opt.reading) return;
    opt.reading = true;
    try {
      const r = await api('session?' + q({ startKey: opt.startKey }));
      if (deskStartup() !== opt || opt.stopping || !r?.label || !onCode()) return;
      opt.received = true;
      if (opt.label !== r.label) { opt.label = r.label; paintPad(); }
    } catch { /* 进度是旁路；正式发送请求仍在等待 */ }
    finally { opt.reading = false; }
  }
  // 电脑窗口也用这套「发送中」气泡（opt.desk）：点发送就先画出你说的那句，下面一行说正在启动；正式会话读回来再换掉
  function phoneSendingHtml(opt) {
    if (opt.desk) {
      const imgs = opt.imgs ? `<p class="muted small">附 ${Number(opt.imgs)} 张图片</p>` : '';
      return `<div class="lp-ask lp-msg cm-sending cm-sending-desk" data-cm-sending="1" data-mkey="${esc(opt.messageKey)}" aria-busy="true"><div class="who">你</div>${opt.text ? `<div class="lp-md">${md(opt.text)}</div>` : ''}${imgs}</div>`
        + startupHtml(opt.label || '发送中…', opt.startedAt, opt.stopped);
    }
    return `<div class="lp-ask lp-msg cm-sending" data-cm-sending="1" data-mkey="${esc(opt.messageKey)}" aria-busy="true"><div class="who">你 · <span class="cm-sending-st" role="status" aria-live="polite"><span class="lp-spin" aria-hidden="true"></span>发送中…</span></div><div class="lp-md">${md(opt.text)}</div></div>`;
  }
  function phoneConfirmedHtml(c) {
    return `<div class="lp-ask lp-msg" data-cm-confirmed="1" data-mkey="${esc(c.messageKey)}"><div class="who">你 · ${esc(time(c.t))}</div><div class="lp-md">${md(c.text)}</div></div>`;
  }
  const feed = UX.followScroll({ threshold: 80, onJump: () => $id('cm-input')?.focus?.() });
  const removedImgs = new Map(), boundImgsBars = new WeakSet();
  let rmImgSeq = 0, imgsHover = false;
  const isRemovedImg = (it) => removedImgs.has(it);
  const activePend = (k = dk()) => attachments(k).filter((x) => !isRemovedImg(x));
  const reducedMotion = () => Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  function attachments(k) {
    if (!pending.has(k)) pending.set(k, []);
    return pending.get(k);
  }
  function syncDraft() {
    const t = $id('cm-input'); if (!t) return;
    const k = dk();
    const recovered = phoneRecoverInflight(k);
    if (t.dataset.dk === k) {
      if (recovered) { t.value = UX.draftGet(k); paintSend(); }
      return;
    }
    if (!t.dataset.dk && !CM.id && get('lp.codeDraft', '')) { UX.draftPut(k, get('lp.codeDraft', '')); put('lp.codeDraft', ''); } // 早先的草稿存法
    t.dataset.dk = k; t.value = UX.draftGet(k); hint(''); paintImgs();
  }
  function paint(el) {
    el = el || $id('lp-pg'); if (!el) return;
    if (!el.querySelector('#cm')) build(el);
    fixDir(); syncDraft();
    if (CM.id && !CM.sess && !CM.err && ready() && !P.busy) loadSess();
    if (!CM.id || CM.sess) { if (CM.capsEnv !== curEnv()) loadCaps(); }
    const stale = $id('cm-stale');
    if (stale) {
      stale.hidden = !CM.err;
      setH(stale, CM.err ? `<span>没能更新会话，进展可能已过期。${esc(CM.err)}</span> <button type="button" class="btn sm" data-cm="reload">重新读取</button>` : '');
    }
    paintNarrowList(); paintPad(); paintPicks(); paintPanels(); paintComposer(); paintQBar();
    window.lpPhone?.syncDock?.();
    if (UX.guideDue('code')) guide();
  }

  // ---- 中间：没有会话时的小卡；有会话时的对话流 ----
  // 首开 3 步条（N1 ④d O1）：状态跟 Flow 的「三分钟跑通第一单」是同一份（UX.obSteps），做完自动不显示
  function obBar() {
    const saved = UX.obGet(); if (saved.off) return '';
    // 手机上不显示：装模型、登录、选文件夹都只能在电脑上做，本机检测接口也不对手机开放（phone-local.js），
    // 显示了只会一直「没检测到结果，重试」（12-14 真机）
    if (typeof window !== 'undefined' && window.LoopPhone && !window.LoopPhone.can('GET', '/api/local-node')) return '';
    if (CM.env === 'local' && typeof nodeApi === 'function' && Date.now() - (CM.obAt || 0) > 15000) {
      CM.obAt = Date.now();
      const seq = CM.obSeq = (CM.obSeq || 0) + 1;
      nodeApi().catch((e) => ({ failed: friendlyErr(e) })).then((r) => {
        if (seq !== CM.obSeq || CM.env !== 'local') return;
        CM.obNode = r; chooseExec();
        if (!CM.id && onCode()) { paintPad(); paintPicks(); }
      });
    }
    const ex = CM.caps?.executors?.find((e) => e.id === CM.exec);
    const failed = CM.capsErr || (CM.env === 'local' && CM.obNode?.failed);
    const model = failed ? { failed } : !CM.caps || (CM.env === 'local' && CM.obNode === undefined) ? undefined
      : { checks: { [CM.exec]: { installed: ex?.available, loggedIn: CM.env !== 'local' || CM.obNode?.checks?.[CM.exec]?.loggedIn } } };
    const r = UX.obCode(model, dirReady(), saved); if (!r.show) return '';
    const act = failed ? '<button type="button" class="btn sm" data-cm="reload">没检测到结果，重试</button>'
      : r.steps[0].done ? '' : r.steps[0].state === 'loading' ? '<span class="muted small">检测中…</span>'
      : CM.env === 'local' ? '<button type="button" class="btn sm" data-lp-nav="claude" data-lp-todo="1">去 AI 账号安装或登录</button>' : '<span>请检查所选电脑和模型</span>';
    return `<ol class="cm-ob" aria-label="上手三步">${r.steps.map((x, i) => `<li class="${x.done ? 'done' : ''}"><span class="ck" aria-label="${x.done ? '已完成' : '第 ' + (i + 1) + ' 步'}" role="img">${x.done ? I.check : i + 1}</span>${esc(x.t)}</li>`).join('')}${act ? `<li class="a">${act}</li>` : ''}</ol>`;
  }
  function paintPad() {
    const pad = $id('cm-pad'); if (!pad) return;
    feed.bind(pad, $id('cm-newpill'));
    const s = S0();
    // 动效：从「今天处理什么？」首屏进会话（发出第一条 / 点开会话）——标题留影子淡出；对话流的上浮淡入在 loop.css（.cm-pad.has > #cm-stream）
    if (CM.id && !pad.classList?.contains?.('has')) UX.moGhost?.(pad.querySelector?.('.cm-hello'), pad.closest?.('.cm'))?.();
    pad.classList.toggle('has', Boolean(CM.id));
    if (!CM.id) {
      feed.reset();
      const optNew = phoneSending.get('code:new');
      if (optNew) {
        pad.classList.add('has');
        return setH(pad, `<div class="lp-col cm-col" id="cm-stream" data-id="new">${phoneSendingHtml(optNew)}</div><div class="lp-col cm-col" id="cm-request"></div>`);
      }
      const e = envOf(CM.env), tpl = window.LPTemplates?.chips('cm') || '';
      const canPg = pCan('POST', '/api/practice-folder');
      const phoneDirsList = inPhone() ? phoneDirEntries(CM.exec) : [];
      const phoneNoDir = inPhone() && !phoneDirsList.length;
      const dirBlock = inPhone() ? phoneDirBlock(CM.dir, CM.exec) : '';
      const tipTxt = !e.on ? e.why
        : phoneNoDir ? '还没有在电脑上用过的文件夹，请先到电脑上允许一次。'
        : dirBlock ? dirBlock
        : CM.dir && !dirReady() ? '找不到以前的文件夹，请重新选择。'
        : '点示范可填到输入框，改好再发。普通文件夹开聊前会自动存底，不满意能恢复。';
      const tipWarn = Boolean(dirBlock);
      return setH(pad, `<div class="cm-empty"><h1 class="cm-hello">今天处理什么？</h1>${obBar()}<div class="cm-envcard" role="group" aria-label="环境">
        <div class="cm-env-cur">${envIc(e.id)}<span class="t" title="${esc(CM.dir)}">${esc(envText())}</span><span class="ck">${dirReady() && !dirBlock ? I.check : ''}</span></div>
        <div class="cm-env-acts">${canPg ? `<button type="button" class="btn sm ghost" data-cm="playground"${CM.pgBusy ? ' disabled' : ''}>${CM.pgBusy ? '准备中…' : '先拿练习文件夹试试'}</button>` : ''}
        <button type="button" class="cm-env-pick" id="cm-env-pick" data-cm="menu" data-v="env" aria-haspopup="menu" aria-expanded="false" title="在哪台机器、哪个文件夹里跑">${dirReady() ? '换电脑或文件夹' : '选择文件夹'}${I.chev}</button></div>
      </div>${tpl ? `<div class="cm-grp cm-grp-tpl"><div class="cm-grp-h">快捷处理</div>${tpl}</div>` : ''}<div class="cm-grp cm-grp-eg"><div class="cm-grp-h">随便问问</div><div class="lp-eg cm-eg" role="group" aria-label="不知道怎么说？点一个示范改改再发">${UX.CODE_EXAMPLES.map(([t, p], i) => `<button type="button" class="lp-egb" data-cm="eg" data-i="${i}" title="${esc(p)}">${esc(t)}</button>`).join('')}</div></div>
      <p class="cm-tip${tipWarn ? ' cm-tip-warn' : ''}"${tipWarn ? ' role="status" aria-live="polite" aria-atomic="true"' : ''}>${esc(tipTxt)}</p>
      <p class="cm-tip" id="cm-tip" role="status" aria-live="polite" aria-atomic="true" hidden></p></div>`);
    }
    if (s?.turns?.some((t) => t.status === 'completed')) UX.obFirstDone(); // 跑完过一轮：上手清单「跑通第一单」打勾
    if (!s) {
      feed.reset();
      const optCur = phoneSending.get('code:' + CM.id);
      const confCur = inPhone() ? phoneConfirmedFor(null, 'code:' + CM.id) : [];
      if (optCur || confCur.length) {
        return setH(pad, `<div class="lp-col cm-col" id="cm-stream" data-id="${esc(CM.id)}">${confCur.map(phoneConfirmedHtml).join('')}${optCur ? phoneSendingHtml(optCur) : ''}</div><div class="lp-col cm-col" id="cm-request"></div>`);
      }
      return setH(pad, `<div class="lp-col cm-col">${CM.err ? '<p class="muted">请重新读取会话，草稿还在</p>' : UX.skel('chat', '正在读取会话…')}</div>`);
    }
    const wasBottom = feed.before();
    // 进度和提问分别更新。问的还是同一题时，保留原来的选择、输入法和焦点。
    setH(pad, `<div class="lp-col cm-col" id="cm-stream" data-id="${esc(s.id)}"></div><div class="lp-col cm-col" id="cm-request"></div>`);
    // 按轮增量更新：没变的轮、没变的回复节点原样留着（选中的字、点开的折叠块、图片都在），通常只换最后一轮里变了的那几块
    const stream = $id('cm-stream');
    UX.patchKeyed(stream, streamParts(s), { norm: AGO_NORM });
    // 动效：正在流式输出的那一轮挂 .lp-live（末尾柔和羽化，见 loop.css），这一轮结束就摘；只改类名，不进 patchKeyed 的比对
    const lastT = (s.turns || [])[(s.turns || []).length - 1], liveN = s.running && lastT && !lastT.endedAt ? String(lastT.n) : '';
    for (const el of Array.from(stream?.querySelectorAll?.('.cm-turn.lp-live') || [])) if (el.dataset?.turn !== liveN) el.classList.remove('lp-live');
    if (liveN) stream?.querySelector?.(`.cm-turn[data-turn="${liveN}"]`)?.classList?.add('lp-live');
    agos(stream);
    setH($id('cm-request'), pendingHtml(s));
    const optSend = phoneSending.get('code:' + s.id);
    const confList = inPhone() ? phoneConfirmedFor(s, 'code:' + s.id) : [];
    const feedKeys = UX.codeFeedKeys(s);
    for (const c of confList) feedKeys.push('confirmed:' + c.messageKey);
    if (optSend && !phoneOptInSession(s, optSend)) feedKeys.push('sending:' + optSend.messageKey);
    feed.after(feedKeys, wasBottom, Boolean(CM.jump));
    CM.jump = false;
    loadImgs(pad);
    window.LPMedia?.mount(pad);
    pad.querySelectorAll('details.cm-step[open] [data-file]:not([data-ok])').forEach(loadSrc); // 重画后还开着的步骤
    clocks();
  }
  // 章节（截图 43）：右键「标记为章节」，记在本机（lp.meta 的 cchaps），顶部导航条里能跳
  const chaps = () => new Set((UX.metaGet()[CM.id] || {}).cchaps || []);
  const TXT = new Map(); // 悬停操作条要复制 / 朗读的原文：画的时候记下（键 = 消息序号）
  const ma = (a, ic, label, n, extra = '') => `<button type="button" class="lp-ma" data-cm="${a}" data-n="${n}" title="${label}" aria-label="${label}"${extra}>${ic}</button>`;
  // 相对时间（「3 分钟前」）：画的时候写上，比对时抹掉（AGO_NORM），之后由 agos() 单独刷新，不让整块因为它重画
  const AGO_NORM = (h) => h.replace(/(data-ago="\d*">)[^<]*/g, '$1');
  const agoSpan = (t) => `<span data-ago="${Number(t) || ''}">${esc(ago(t))}</span>`;
  function agos(root) {
    root?.querySelectorAll?.('[data-ago]').forEach((el) => { const tx = ago(Number(el.dataset.ago)); if (el.textContent !== tx) el.textContent = tx; });
  }
  // 回复的 Markdown：同一段字只渲染一次（每 1.2 秒拼一遍对话流，长会话里几百条回复不用反复解析）
  const MDC = new Map();
  const mdReply = (t) => {
    const k = String(t || ''); let h = MDC.get(k);
    if (h === undefined) { h = UX.linkPaths(md(k)); MDC.set(k, h); if (MDC.size > 400) MDC.delete(MDC.keys().next().value); }
    return h;
  };
  // 整段 HTML（测试、旧调用方用）；页面上走 streamParts + UX.patchKeyed 按块更新
  function streamHtml(s) { return UX.partsHtml(streamParts(s)); }
  // 对话流拆成带稳定键的块：标题、横幅、每一轮（键 = 轮号，轮里再按「你的话 / 步骤 / 每条回复 / 卡片」分块）、末尾状态行
  function streamParts(s) {
    const running = Boolean(s.running), M = UX.metaGet()[s.id] || {}, pins = new Set(M.cpins || []), ch = new Set(M.cchaps || []);
    const blocks = UX.codeTimeline(s.msgs || [], s.turns || []);
    const turns = s.turns || [], lastTurn = turns[turns.length - 1];
    // 任务清单只画一张（§6d）：挂在最后一次更新清单的那一轮，清单变了原地刷新
    const todoTurn = (s.todos || []).length ? ([...turns].reverse().find((t) => t.summary && t.summary.todos > 0) || lastTurn || {}).n : null;
    const editable = !CM.err && !running && !s.dirMissing && !s.terminalOpen;
    // 从此处分叉（UX-C ①b）：挂在每轮最后一条回复上
    const lastAns = new Map(), turnOf = new Map(turns.map((t) => [t.n, t]));
    for (const m of s.msgs || []) if (m.role === 'assistant' && m.turnN) lastAns.set(m.turnN, m.n);
    const canFork = pCan('POST', '/flow/code/session', 'fork');
    const canRewind = pCan('POST', '/flow/code/revert', 'rewind');
    const canEdit = pCan('POST', '/flow/code/revert', 'edit-restart');
    const canSide = pCan('POST', '/flow/code/side-chat');
    const canTerm = pCan('POST', '/flow/code/session', 'terminal');
    const forkBtn = (m) => {
      if (!canFork) return '';
      const t = editable && lastAns.get(m.turnN) === m.n ? turnOf.get(m.turnN) : null;
      if (!t || !t.fork) return '';
      return ma('fork', I.fork, '从此处分叉，开一个新会话接着聊。' + (t.forkCopy ? '在独立副本里改。' : '可能共用原文件夹。'), m.n);
    };
    const userHtml = (m) => {
      const shown = shownText(m); // 附图的文字版（A2）只给模型看，气泡 / 复制 / 编辑都用显示的部分
      TXT.set(m.n, shown);
      if (CM.editN === m.n) {
        return `<div class="lp-ask lp-msg cm-editing" data-n="${m.n}"><textarea class="cm-edit" id="cm-edit" rows="3" aria-label="改这条消息">${esc(shown)}</textarea>
          <p class="cm-edit-tip">保存后，此内容将作为您的最新消息发送，并从此处重新开始</p>
          <div class="cm-edit-a"><button type="button" class="btn sm" data-cm="edit-cancel">取消</button><button type="button" class="btn sm primary" data-cm="edit-save" data-n="${m.n}">保存</button></div></div>`;
      }
      const via = m.via === 'terminal' ? '<span class="lp-via" title="在终端窗口里聊的，关窗后补进来">终端里</span> · ' : '';
      const imgs = Array.isArray(m.images) && m.images.length ? `<div class="cm-uimgs">${m.images.map((r) => `<button type="button" class="cm-uimg" data-cm="uimg" title="${esc(r.name)}${UX.byteText(r.size) ? ' · ' + UX.byteText(r.size) : ''}（点一下放大）"><img alt="${esc(r.name)}" data-aid="${esc(r.aid)}"${CM.imgCache.has(r.aid) ? ` src="${CM.imgCache.get(r.aid)}"` : ''}></button>`).join('')}</div>` : '';
      const editActs = editable ? (canRewind ? ma('rewind', I.back, '回到这条消息之前，先查看哪些文件能退回', m.n) : '') + (canEdit ? ma('edit', I.edit, '编辑：从这里重新开始', m.n) : '') : '';
      return `<div class="lp-ask lp-msg${ch.has(m.n) ? ' lp-chap' : ''}" data-n="${m.n}" tabindex="-1"><div class="who">${via}你 · ${esc(time(m.t))}</div>${imgs}<div class="lp-md">${md(shown)}</div>
        <div class="lp-acts" role="toolbar" aria-label="这条消息"><span class="lp-mt" title="${esc(time(m.t))}">${agoSpan(m.t)}</span>${editActs}${ma('copy', I.copy, '复制', m.n)}</div></div>`;
    };
    const replyHtml = (m) => {
      TXT.set(m.n, m.text || '');
      if (m.role === 'qa') return qaHtml(m);
      if (m.role === 'tool') return `<div class="lp-toolline" title="${esc(m.text)}"><span class="t">${esc(m.text)}</span></div>`;
      if (m.role !== 'assistant') return `<div class="lp-sysline${m.err ? ' err' : ''}${m.interrupted ? ' warn' : ''}">${esc(m.text)}</div>`;
      const pinned = pins.has(m.n);
      return `<div class="lp-answer lp-md lp-msg${pinned ? ' cm-pinned' : ''}${ch.has(m.n) ? ' lp-chap' : ''}" data-n="${m.n}" tabindex="-1">${mdReply(m.text)}
        <div class="lp-acts" role="toolbar" aria-label="这条回复">${ma('copy', I.copy, '复制', m.n)}${ma('pin', I.pin, pinned ? '取消置顶' : '置顶：收进会话顶部', m.n, ` aria-pressed="${pinned}"`)}${ma('speak', I.speak, CM.speaking === m.n ? '停止朗读' : '朗读', m.n, ` aria-pressed="${CM.speaking === m.n}"`)}${canSide ? ma('side-ask', I.side, '带着这条回复开侧边对话', m.n) : ''}${forkBtn(m)}<span class="lp-mt" title="${esc(time(m.t))}">${agoSpan(m.t)}${m.model ? ' · ' + esc(UX.modelName(m.model)) : ''}</span></div></div>`;
    };
    // 做完的一轮（Orca 式折叠）：一行「干了 1 分 12 秒 · 步骤汇总 ›」收起步骤和中途的叙述；最后一条回复、问答、出错留在外面
    const foldHtml = (t, f) => {
      const steps = t.steps || [], sum = t.summary || {};
      const rows = stepTree(t, steps), imgs = (sum.images || []).slice(0, 3).map(thumb).join('');
      const stepsBox = steps.length || sum.text ? `<div class="cm-steps-b">${rows || '<p class="muted">步骤太多，只留了汇总</p>'}</div>` : '';
      return `<details class="cm-worked" data-k="worked-${t.n}"><summary><span class="t">${esc(f.label)}</span>${sum.text ? `<span class="s">· ${esc(sum.text)}</span>` : ''}${sum.add ? `<span class="lp-add">+${sum.add}</span>` : ''}${imgs ? `<span class="cm-thumbs">${imgs}</span>` : ''}${I.right}</summary><div class="cm-worked-b">${stepsBox}${f.inner.map(replyHtml).join('')}</div></details>`;
    };
    const turnPart = (b) => {
      const t = b.turn, live = running && t === lastTurn && !t.endedAt;
      const items = b.items.filter((m) => m.role !== 'user');
      const fold = live ? null : UX.codeTurnFold(t, items, Boolean((t.steps || []).length || (t.summary && t.summary.text)));
      const kids = [{ k: 'u', h: b.user ? userHtml(b.user) : '' }];
      if (fold) kids.push({ k: 'fold', h: foldHtml(t, fold) });
      else kids.push({ k: 'steps', h: stepsHtml(s, t, live) });
      for (const m of fold ? fold.outer : items) kids.push({ k: 'm:' + m.n, h: replyHtml(m) });
      if (t.n === todoTurn) kids.push({ k: 'todo', h: todosHtml(s.todos) });
      if (t.plan) kids.push({ k: 'plan', h: planHtml(s, t) });
      if (!live) kids.push({ k: 'media', h: window.LPMedia?.code(s, t) || '' }, { k: 'chg', h: changesHtml(s, t) }, { k: 'stamp', h: stampHtml(t, Boolean(fold && fold.ms)) });
      return { k: 't:' + t.n, h: `<section class="cm-turn" data-turn="${t.n}"></section>`, kids };
    };
    const body = blocks.map((b) => (b.kind === 'turn' ? turnPart(b) : { k: 'm:' + b.msg.n, h: b.msg.role === 'user' ? userHtml(b.msg) : replyHtml(b.msg) }));
    const find = (n) => (s.msgs || []).find((m) => m.n === n);
    const chip = (m) => `<button type="button" class="cm-pinchip" data-cm="goto" data-n="${m.n}" title="${esc(String(shownText(m) || (m.items || []).map((x) => x.question).join('\n')).slice(0, 300))}">${esc(String(shownText(m) || (m.items && m.items[0] && m.items[0].question) || '').replace(/[#*`>\s]+/g, ' ').trim().slice(0, 36))}</button>`;
    const pinRow = [...pins].map(find).filter(Boolean), chRow = [...ch].sort((a, b) => a - b).map(find).filter(Boolean);
    const pinBar = pinRow.length || chRow.length ? `<div class="cm-pins" role="navigation" aria-label="章节和置顶">${chRow.length ? `<span class="h">${I.chap}章节</span>${chRow.map(chip).join('')}` : ''}${pinRow.length ? `<span class="h">${I.pin}置顶</span>${pinRow.map(chip).join('')}` : ''}</div>` : '';
    const more = s.hasMoreMsgs ? `<p class="cm-more-msgs">更早的 ${Math.max(0, (s.totalMsgs || 0) - (s.msgs || []).length)} 条消息没显示（会话里都还在）</p>` : '';
    const st = UX.codeState(s);
    const warn = s.dirMissing ? `<p class="notice warn cm-banner">工作目录不在了（<span class="mono">${esc(s.cwd)}</span>）：这个会话只能看历史。要接着做就新开一个会话。</p>`
      : s.nodeTerm ? nodeTermBanner(s)
      : s.terminalOpen ? '<p class="notice cm-banner">终端里正在聊：关掉终端窗口回到这里，那边聊的内容会自动补进来。</p>'
      : s.status === 'disconnected' || (s.node && s.nodeOnline === false) ? `<p class="notice warn cm-banner">节点 <b>${esc(s.node || '')}</b> ${s.nodeOnline === false ? '现在离线' : '刚才断开了'}：这一轮停在断开的地方，历史都在。节点回来后接着发消息就能继续${s.status === 'disconnected' ? '，不会重复执行上一条' : ''}。</p>`
      : s.status === 'interrupted' && !running ? '<p class="notice warn cm-banner">上一轮被打断了（回环重启或进程退出）。接着发消息会用同一个会话续上，不会重复执行上一条。</p>' : '';
    const termTip = !s.node ? '弹一个命令行窗口，用同一个账号、同一个会话接着聊。关掉窗口回到这里，那边聊的内容会自动补进来。'
      : s.node === 'local-pc' ? '在这台电脑上弹一个命令行窗口接着聊（点了才弹）。聊完回来点「聊完了，补回来」。'
      : '给一行命令，到节点 ' + s.node + ' 上运行接着聊（不会往那台机器的桌面弹窗）。聊完回来点「聊完了，补回来」。';
    const acts = !running && !s.terminalOpen ? `${s.terminal && canTerm ? `<button class="btn sm jv-quiet" data-cm="term" title="${esc(termTip)}">${I.term}在终端接着聊</button>` : ''}` : '';
    const optSend = phoneSending.get('code:' + s.id);
    const confList = inPhone() ? phoneConfirmedFor(s, 'code:' + s.id) : [];
    const showOptSend = Boolean(optSend && !phoneOptInSession(s, optSend));
    const tailOptHtml = confList.map(phoneConfirmedHtml).join('') + (showOptSend ? phoneSendingHtml(optSend) : '');
    const title = `<div class="lp-titlerow cm-title"><h1 title="${esc(s.title)}">${s.pinned ? `<span class="lp-pinmark" title="已置顶">${I.pin}</span>` : ''}${esc(s.title || '新会话')}</h1>
        <div class="lp-meta"><span>${esc(exName(s.executor))}</span>${s.env && s.env !== 'local' ? `<span>${esc(envOf(s.env).name)}</span>` : ''}<span class="mono" title="${esc(s.cwd)}">${esc(base(s.cwd))}</span>${(s.refDirs || []).length ? `<span title="${esc(s.refDirs.join('\n'))}">参考目录 ${s.refDirs.length} 个</span>` : ''}${s.slot && s.slot !== 'default' ? `<span>账号 <span class="mono">${esc(s.slot)}</span></span>` : ''}${st.text && !running ? `<span class="cm-st ${st.dot}">${esc(st.text)}</span>` : ''}${s.cost ? `<span>${esc(UX.usd(s.cost))}</span>` : ''}</div>
        ${acts ? `<div class="lp-top-acts">${acts}</div>` : ''}</div>`;
    return [{ k: 'title', h: title }, { k: 'warn', h: warn }, { k: 'fork', h: forkBar(s) }, { k: 'pins', h: pinBar }, { k: 'more', h: more }, { k: 'init', h: initHtml(s) },
      ...body, { k: 'opt', h: tailOptHtml },
      { k: 'starting', h: running && !showOptSend && !s.pendingApproval && !s.pendingQuestion && !(lastTurn && !lastTurn.endedAt)
        ? startupHtml(s.activity?.label || '正在启动…', s.activity?.startedAt) : '' },
      { k: 'snap', h: snapHtml(s) },
      { k: 'empty', h: !blocks.length && !running && !showOptSend && !confList.length ? '<p class="lp-empty">还没有消息：在下面说要做什么。</p>' : '' }];
  }
  // 存底不卡对话 C：这一轮还在给文件夹存底时，一行进度 +「这一轮先不存底」；文件夹设了不存底时常驻一行，能撤回。
  // 只放数字和进度条，不放走着的秒数（setH 整串比较，秒数一变会整块重画 → 闪）；用时交给 cm-clock
  const SNAP_PHASE = { scan: '正在数文件', store: '正在存文件', snapshot: '正在记下这一轮的起点' };
  function snapHtml(s) {
    const canSkip = pCan('POST', '/flow/code/session', 'skip-snap'), canFolder = pCan('POST', '/flow/code/session', 'folder-nosnap');
    if (s.folderNoSnap) {
      return `<p class="cm-snap off" role="note">这个文件夹设了「不存底」：每一轮的改动都不能一键恢复原样。${canFolder ? '<button type="button" class="btn sm ghost" data-cm="folder-nosnap" data-v="0">恢复存底</button>' : ''}</p>`;
    }
    const p = s.snapProgress; if (!p || !s.running) return '';
    const total = Number(p.total) || 0, done = Math.min(Number(p.done) || 0, total || Infinity);
    const nums = total ? `已存 ${done.toLocaleString()} / 共 ${total.toLocaleString()} 个文件` : '';
    const what = p.waiting ? 'AI 要改文件了，等存底完成' : '正在给文件夹存底，AI 可以先看文件';
    return `<div class="cm-snap${p.waiting ? ' wait' : ''}" role="status"><div class="cm-snap-t"><span>${esc(what)}</span><span class="muted">${esc(SNAP_PHASE[p.phase] || '')}${nums ? ' · ' + esc(nums) : ''}</span>${p.startedAt ? `<span class="cm-clock" data-t0="${Number(p.startedAt)}"></span>` : ''}</div>
      ${total ? `<progress class="cm-snap-bar" max="${total}" value="${done}" aria-label="存底进度"></progress>` : '<progress class="cm-snap-bar" aria-label="存底进度"></progress>'}
      <div class="cm-snap-a">${canSkip ? '<button type="button" class="btn sm" data-cm="skip-snap" title="AI 马上能改文件；这一轮的改动不能一键恢复，下一轮还会照常存底">这一轮先不存底</button>' : ''}${canFolder ? '<button type="button" class="btn sm ghost" data-cm="folder-nosnap" data-v="1" title="以后在这个文件夹里聊都不存底，随时能改回来">这个文件夹以后都不存底</button>' : ''}</div></div>`;
  }
  // 会话开头一行「已初始化会话 ›」：这次加载了哪些工具、MCP、Skills、工作目录（会话启动事件）
  function initHtml(s) {
    const it = s.init; if (!it) return '';
    const list = (a, f) => (a && a.length ? a.map(f).join('') : '<span class="muted">没有</span>');
    return `<details class="cm-init" data-k="init"><summary>${I.right}<span>已初始化会话</span></summary><dl class="lp-kv">
      <dt>工作目录</dt><dd class="mono">${esc(it.cwd || s.cwd)}</dd>
      ${s.snapWhere ? `<dt>存底</dt><dd>${s.snapWhere === 'ext' ? '存在文件夹外面，文件夹里不放 .git（设置 › 高级 › 存底 能看占用）' : '用文件夹里的 .git'}</dd>` : ''}
      ${it.model ? `<dt>模型</dt><dd>${esc(UX.modelName(it.model))}</dd>` : ''}
      <dt>工具</dt><dd class="cm-tags">${list(it.tools, (x) => `<span class="cm-tag mono">${esc(x)}</span>`)}</dd>
      <dt>MCP</dt><dd class="cm-tags">${list(it.mcpServers, (x) => `<span class="cm-tag${x.ok === false ? ' bad' : ''}" title="${esc(x.status || '')}">${esc(x.name)}${x.ok === false ? ' · 连不上' : ''}</span>`)}</dd>
      <dt>Skills</dt><dd class="cm-tags">${list(it.skills, (x) => `<span class="cm-tag" title="${esc(x.desc || '')}">${esc(x.name)}</span>`)}</dd></dl></details>`;
  }
  // 一轮的工具调用收成一行汇总（截图 6）；进行中是橙点 + 状态词 + 走着的秒数，下面实时追加步骤（截图 9、10）
  function stepsHtml(s, t, live) {
    const steps = t.steps || [], sum = t.summary || {};
    const rows = stepTree(t, steps);
    if (live && (s.pendingApproval || s.pendingQuestion)) {
      const stepWrap = rows ? (isNarrow() ? `<details class="cm-steps" data-k="steps-${t.n}"><summary><span class="t">${esc(sum.text || steps.length + ' 个步骤')}</span>${I.right}</summary><div class="cm-steps-b">${rows}</div></details>` : `<div class="cm-steps-b">${rows}</div>`) : '';
      return `<div class="lp-status" role="status">${s.pendingApproval ? '等你确认操作' : '等你回答问题'}，请看下方的卡片。</div>${stepWrap}`;
    }
    if (live) {
      const a = s.activity || {}, think = a.state === 'thinking';
      const t0 = a.startedAt || t.startedAt;
      if (a.state === 'starting' && !rows) return startupHtml(a.label || '正在启动…', t0);
      const openAttr = isNarrow() ? '' : ' open';
      return `<details class="cm-run" data-k="run-${t.n}"${openAttr}><summary role="status">${think ? '<span class="cm-think" aria-hidden="true"><i></i><i></i><i></i></span>' : '<span class="cm-odot" aria-hidden="true"></span>'}<span class="t">${esc(a.label || (t.status === 'starting' ? '正在启动' : '正在处理'))}</span>${t0 ? `<span class="cm-clock" data-t0="${t0}"></span>` : ''}${I.chev}</summary>${rows ? `<div class="cm-steps-b">${rows}</div>` : ''}${a.detail ? `<p class="cm-act-d mono">${esc(a.detail)}</p>` : ''}</details>`;
    }
    if (!steps.length && !sum.text) return '';
    const imgs = (sum.images || []).slice(0, 3).map(thumb).join('');
    return `<details class="cm-steps" data-k="steps-${t.n}"><summary><span class="t">${esc(sum.text || steps.length + ' 个步骤')}</span>${sum.add ? `<span class="lp-add">+${sum.add}</span>` : ''}${imgs ? `<span class="cm-thumbs">${imgs}</span>` : ''}${I.right}</summary><div class="cm-steps-b">${rows || '<p class="muted">步骤太多，只留了汇总</p>'}</div></details>`;
  }
  const thumb = (p) => `<button type="button" class="cm-thumb" data-cm="img" data-v="${esc(p)}" title="${esc(p)}" aria-label="看大图：${esc(p)}"><img alt="" data-src="${esc(p)}"></button>`;
  // 每个步骤能点开（截图 44–47）：已读取 → 路径 + 图片 / 文件内容；已运行 → 命令；已使用 → MCP 工具。
  // 后端 CM-A 只记了文件、命令前 200 字和图片路径：命令输出、MCP 的输入 / 输出、读了哪几行都没记，点开写明
  const VERB = { read: ['正在读取', '已读取'], edit: ['正在编辑', '已编辑'], create: ['正在创建', '已创建'], run: ['正在运行', '已运行'], mcp: ['正在使用', '已使用'], todo: ['正在更新任务清单', '已更新任务清单'], other: ['', ''] };
  const IMG_RE = /\.(png|jpe?g|gif|webp|bmp|svg)$/i;
  // 子代理里的步骤（带 parent）收到父步骤底下；父步骤不在了（超上限被挤掉）就照旧平铺
  function stepTree(t, steps) {
    const ids = new Set(steps.map((x) => x.id)), kids = new Map();
    const under = (x) => x.parent && x.parent !== x.id && ids.has(x.parent);
    for (const x of steps) if (under(x)) { if (!kids.has(x.parent)) kids.set(x.parent, []); kids.get(x.parent).push(x); }
    const row = (x, d) => { const k = kids.get(x.id) || []; return stepRow(t, x, d < 4 ? k.map((c) => row(c, d + 1)).join('') : '', k.length); };
    return steps.filter((x) => !under(x)).map((x) => row(x, 0)).join('');
  }
  function stepRow(t, x, sub = '', nSub = 0) {
    const bad = x.status === 'failed' || x.status === 'error', v = (VERB[x.kind] || VERB.other)[x.status === 'running' ? 0 : 1];
    const name = x.kind === 'mcp' ? (x.mcpServer ? x.mcpServer + ': ' : '') + (x.label || x.tool) : x.kind === 'todo' ? '' : x.file ? base(x.file) : x.kind === 'run' ? x.detail || x.label : x.label || x.tool;
    const key = t.n + ':' + x.id;
    return `<details class="cm-step${bad ? ' bad' : ''}" data-k="st-${esc(key)}"><summary>${STEP_IC[x.kind] || I.gear}${v ? `<span class="v">${esc(v)}</span>` : ''}<span class="t${x.kind === 'run' || x.file ? ' mono' : ''}" title="${esc(x.file || x.detail || x.label || '')}">${esc(name)}</span>${bad ? '<span class="cm-tag bad">出错</span>' : ''}${x.background ? '<span class="cm-tag" title="命令放到后台运行">后台</span>' : ''}${nSub ? `<span class="cm-tag" title="子代理里做的步骤">${nSub} 步</span>` : ''}${I.chev}</summary><div class="cm-step-b">${sub ? `<div class="cm-steps-sub">${sub}</div>` : ''}${stepBody(t, x)}</div></details>`;
  }
  // 命令 / MCP 的输出：后端打码、掐头留尾截短后存的；老会话、旧节点没有这个字段
  function outHtml(x, head) {
    if (typeof x.output === 'string') return `${head ? `<p class="cm-step-h">${esc(head)}</p>` : ''}<pre class="cm-cmd cm-out">${esc(x.output) || '<span class="muted">（没有输出）</span>'}</pre>${x.outLen ? `<p class="cm-none">输出共 ${x.outLen} 字${x.output ? '，只存了开头和结尾' : '，这一轮输出太多没有存'}</p>` : ''}`;
    if (x.status === 'running') return '<p class="cm-none">还在运行，结束后显示输出</p>';
    return x.outLen ? `<p class="cm-none">输出共 ${x.outLen} 字，这一轮输出太多没有存</p>` : '<p class="cm-none">没有记录到输出（老会话或节点版本较旧）</p>';
  }
  function stepBody(t, x) {
    let h = x.file ? `<p class="cm-step-p mono">${esc(x.file)}</p>` : '';
    const imgs = [...new Set([...(x.images || []), ...(x.file && IMG_RE.test(x.file) ? [x.file] : [])])];
    h += imgs.map((p) => `<button type="button" class="cm-zoom" data-cm="img" data-v="${esc(p)}" aria-label="放大看：${esc(p)}"><img alt="${esc(p)}" data-src="${esc(p)}"><span class="cm-mag" aria-hidden="true">${I.zoom}</span></button>`).join('');
    if (x.kind === 'read' && x.file && !imgs.length) {
      const c = SRC.get(srcKey(x.file));
      const rg = x.range && x.range.from ? x.range : null;
      h += c ? srcHtml(c, x.file, rg) : `<div class="cm-step-src" data-file="${esc(x.file)}"${rg ? ` data-from="${rg.from}" data-to="${rg.to || ''}"` : ''}><p class="muted">展开后读取…</p></div>`;
      h += `<p class="cm-none">${rg ? `当时读的是第 ${rg.from}${rg.to ? '–' + rg.to : ' 行起的一段'}${rg.to ? ' 行' : ''}；` : ''}这里显示的是文件现在的内容</p>`;
    }
    if ((x.kind === 'edit' || x.kind === 'create') && x.file) h += `<button type="button" class="btn sm ghost" data-cm="chg-open" data-v="${esc(x.file)}" data-turn="${t.n}">在「更改」里看这一轮的改动</button>`;
    if (x.kind === 'run') h += `<pre class="cm-cmd"><span class="muted">$ </span>${esc(x.detail || x.label || '')}</pre>${(x.detail || '').length >= 200 ? '<p class="cm-none">命令太长，只记了前 200 个字</p>' : ''}${x.background ? '<p class="cm-none">这条命令放到后台运行了：这里是它启动时的输出，后续输出要让模型去读</p>' : ''}${outHtml(x)}`;
    if (x.kind === 'mcp') h += `<dl class="lp-kv"><dt>服务器</dt><dd class="mono">${esc(x.mcpServer || '')}</dd><dt>工具</dt><dd class="mono">${esc(x.tool)}</dd></dl>${x.input ? `<p class="cm-step-h">输入</p><pre class="cm-cmd cm-out">${esc(x.input)}</pre>` : ''}${outHtml(x, '输出')}`;
    if (x.kind === 'other' && x.detail) h += `<pre class="cm-cmd">${esc(x.detail)}</pre>`;
    if (x.endedAt && x.startedAt) h += `<p class="cm-none">用时 ${esc(UX.durText(x.endedAt - x.startedAt))}</p>`;
    return h || '<p class="cm-none">没有更多内容</p>';
  }
  // 读过的文本文件：展开时按需读（同一会话记住），带行号，最多 400 行
  const SRC = new Map();
  // 会话又跑了一轮（文件可能改过）就不用旧的，免得标着「现在的内容」显示的却是早先读的
  const srcKey = (p) => CM.id + '\n' + (S0()?.turnsCount ?? '') + '\n' + p;
  const srcHtml = (c, p, rg) => {
    if (c.err) return `<p class="notice warn">${esc(c.err)}</p>`;
    if (c.kind !== 'text') return `<p class="cm-none">${c.kind === 'image' ? '图片' : '二进制文件'}，不预览</p>`;
    // 有行范围（后端记了当时读的哪几行）就只显示那一段，行号对上原文件
    const all = String(c.text).split('\n'), o = rg ? Math.max(0, Math.min(all.length - 1, rg.from - 1)) : 0;
    const L = rg ? all.slice(o, rg.to ? Math.max(o + 1, rg.to) : undefined) : all, cut = L.length > 400;
    return `<pre class="cm-src mono cm-step-code">${L.slice(0, 400).map((l, i) => `<span class="ln">${o + i + 1}</span>${typeof jvHl === 'function' ? jvHl(l, p) : esc(l)}`).join('\n')}</pre>${cut ? `<p class="cm-none">只显示前 400 行（共 ${L.length} 行），整份到侧面板「文件」里看</p>` : ''}`;
  };
  async function loadSrc(el) {
    const p = el.dataset.file, k = srcKey(p); if (el.dataset.ok) return; el.dataset.ok = '1';
    let c = SRC.get(k);
    if (!c) {
      // 读失败不记住：留着占位，收起再展开就重读
      try { c = await api('file?' + q({ id: CM.id, path: p })); } catch (e) { if (el.isConnected) { delete el.dataset.ok; el.innerHTML = `<p class="notice warn">没读到这个文件：${esc(friendlyErr(e))}（收起再展开重试）</p>`; } return; }
      SRC.set(k, c); if (SRC.size > 40) SRC.delete(SRC.keys().next().value);
    }
    if (el.isConnected) el.outerHTML = srcHtml(c, p, el.dataset.from ? { from: Number(el.dataset.from), to: Number(el.dataset.to) || 0 } : null);
  }
  document.addEventListener('toggle', (e) => {
    const d = e.target; if (!d.matches || !d.matches('#cm details.cm-step') || !d.open) return;
    d.querySelectorAll(':scope > .cm-step-b > [data-file]:not([data-ok])').forEach(loadSrc);
    loadImgs(d);
  }, true);
  // 模型中途问的选择题，答完收成问答卡：灰字问题 + 黑字答案
  function qaHtml(m) {
    const items = Array.isArray(m.items) && m.items.length ? m.items : [{ question: '', answer: m.text }];
    return `<div class="cm-qa lp-msg${chaps().has(m.n) ? ' lp-chap' : ''}" data-n="${m.n}" tabindex="-1" role="group" aria-label="问答">${items.map((x) => `<div class="cm-qa-i"><div class="q">${esc(x.question)}</div><div class="a">${esc(Array.isArray(x.answer) ? x.answer.join('、') : x.answer)}</div></div>`).join('')}</div>`;
  }
  function todosHtml(todos) {
    const L = todos || []; if (!L.length) return '';
    const done = L.filter((x) => UX.codeTodoMark(x.status) === 'done').length;
    return `<div class="cm-todos" role="group" aria-label="任务清单"><div class="h">${I.todo}<span>任务清单</span><span class="n">${done} / ${L.length}</span></div><ul>${L.map((x) => {
      const k = UX.codeTodoMark(x.status);
      return `<li class="${k}"><span class="mk" aria-label="${k === 'done' ? '已完成' : k === 'doing' ? '进行中' : '未开始'}">${k === 'done' ? I.check : ''}</span><span class="t">${esc(k === 'doing' && x.activeForm ? x.activeForm : x.subject)}</span></li>`;
    }).join('')}</ul></div>`;
  }
  // 计划卡（计划档）：「按计划执行」选用哪档接着跑 /「改计划」继续聊 / 放弃
  function planHtml(s, t) {
    const pp = s.pendingPlan && s.pendingPlan.turnN === t.n ? s.pendingPlan : t.plan, ready = pp.status === 'ready' && !s.running;
    const ST = { executed: '已按计划执行', revising: '在改计划', discarded: '已放弃' };
    const opts = PERMS.filter((p) => p.id !== 'plan').map((p) => { const c = UX.codePermCap(CM.caps, s.executor, p.id); return `<option value="${p.id}"${c.ok ? '' : ' disabled'}>${esc(p.name)}${c.ok ? '' : '（不支持）'}</option>`; }).join('');
    const canExec = pCan('POST', '/flow/code/session', 'plan-execute');
    const canRev = pCan('POST', '/flow/code/session', 'plan-revise');
    const canDrop = pCan('POST', '/flow/code/session', 'plan-discard');
    let planActs = '';
    if (ready) {
      const bits = [];
      if (canExec) bits.push(`<label class="cm-plan-perm">接着用<select id="cm-plan-perm" aria-label="按计划执行时用哪档权限">${opts}</select></label><button type="button" class="btn sm primary" data-cm="plan-go">按计划执行</button>`);
      if (canRev) bits.push('<button type="button" class="btn sm" data-cm="plan-revise" title="在下面输入框里说哪里要改，会接着用计划档聊">改计划</button>');
      if (canDrop) bits.push('<button type="button" class="btn sm ghost" data-cm="plan-drop">放弃</button>');
      planActs = `<div class="cm-plan-a">${bits.length ? bits.join('') : '<p class="lp-phone-block">这一步要到电脑上做</p>'}</div>`;
    }
    return `<details class="cm-plan" data-k="plan-${t.n}"${ready ? ' data-ready="1" open' : ''}><summary>${I.list}<span class="t">计划</span>${ST[pp.status] ? `<span class="muted">${ST[pp.status]}</span>` : ''}</summary><div class="lp-md">${md(pp.text)}</div>${planActs}</details>`;
  }
  const NOSNAP_WHY = { skipped: '你点了「这一轮先不存底」', failed: '存底失败', timeout: '存底太久没完成', hook: 'AI 改文件时没经过回环的拦截', folder: '这个文件夹设了不存底', unfinished: '这一轮结束时存底还没完成' };
  // 一轮结束后的改动条（截图 7）：文件、+增行，右边「撤销」撤这一轮这个文件；不是 git 目录不显示撤销
  function changesHtml(s, t) {
    const L = t.changedFiles || []; if (!L.length) return '';
    const can = !CM.err && s.canRevert && t.canRevert !== false && !s.running && !s.dirMissing && pCan('POST', '/flow/code/revert', 'revert-file');
    return `<div class="cm-chg" role="group" aria-label="这一轮改的文件">${L.map((f) => `<div class="cm-chg-r">${extBadge(f.path)}<button type="button" class="cm-chg-f mono" data-cm="chg-open" data-v="${esc(f.path)}" data-turn="${t.n}" title="${esc((f.from ? f.from + ' → ' : '') + f.path)}：在右栏「更改」里看">${esc(f.path.split('/').pop())}</button>${f.bin ? '<span class="muted">二进制</span>' : `<span class="lp-add">+${f.add || 0}</span>${f.del ? `<span class="lp-del">−${f.del}</span>` : ''}`}<span class="lp-grow"></span>${can ? `<button type="button" class="btn sm ghost" data-cm="revert-file" data-v="${esc(f.path)}" data-turn="${t.n}" ${restoreAttrs(s)} aria-label="撤销第 ${t.n} 轮对 ${esc(f.path)} 的改动" title="把这个文件退回这一轮开始前">撤销</button>` : ''}</div>`).join('')}
      ${s.isGit && t.noSnap ? `<p class="cm-none">这一轮没存上底，改动不能一键恢复：${esc(t.noSnap.text || NOSNAP_WHY[t.noSnap.reason] || '原因没记下')}</p>` : ''}
      ${!s.isGit ? '<p class="cm-none">这个文件夹没存底：能看到改了哪些文件，但不能一键恢复原样。原因写在对话最上面那一行；照那里说的新开一个会话，回环会自动存底，之后就能恢复。</p>' : ''}</div>`;
  }
  // 改动文件前的类型小标（截图 58）：CSS / JS / MD…；没扩展名用文件图标
  // 只认文件名里点后面的扩展名；Makefile、README 这类没扩展名的用文件图标
  const extBadge = (p) => { const m = /\.([a-z0-9]{1,5})$/i.exec(String(p || '').split('/').pop()); return m ? `<span class="cm-ext mono" aria-hidden="true">${esc(m[1].toUpperCase())}</span>` : I.file; };
  // noMs：这一轮已经折叠，用时写在折叠条上了，印章不再重复
  function stampHtml(t, noMs = false) {
    const st = t.stamp;
    if (t.status === 'interrupted') return '<div class="lp-foot muted cm-stamp">这一轮被打断了</div>';
    if (t.status === 'stopped') return '<div class="lp-foot muted cm-stamp">这一轮停掉了</div>';
    if (!st) return '';
    const txt = UX.stampText({ ms: noMs ? 0 : st.durationMs, cost: st.costUsd, files: st.filesChanged });
    const tok = Number(st.tok) > 0 ? ' · ' + Number(st.tok).toLocaleString('en-US') + ' 个 token' : '';
    return txt || tok ? `<div class="lp-foot muted cm-stamp">${I.check}${esc(txt + tok)}${st.model ? ' · ' + esc(UX.modelName(st.model)) : ''}</div>` : '';
  }
  // 等你的：批准卡、选择题；不超时自动放行，停在这里
  function pendingHtml(s) {
    let h = '';
    const a = s.pendingApproval;
    const bind = (request) => `data-id="${esc(s.id)}" data-request="${esc(request)}" data-version="${CM.version}"`;
    if (a) {
      if (CM.rejectWhyAid && CM.rejectWhyAid !== a.aid) { CM.rejectWhyAid = ''; CM.rejectWhyText = ''; }
      const rk = UX.approvalRisk ? UX.approvalRisk(a) : null;
      const riskLine = rk ? `<p class="lp-risk-line lp-risk-${rk.level}"><span class="lp-risk-tag">${esc(rk.label)}</span><span>${esc(rk.text)}</span></p>` : '';
      const canApprove = pCan('POST', '/flow/code/session', 'approve');
      const phone = inPhone();
      const pb = phone ? phoneBlockText(a) : '';
      const reasonOpen = Boolean(phone && canApprove && CM.rejectWhyAid === a.aid);
      const reasonBtn = phone ? `<button type="button" class="btn sm ghost cm-rej-why-btn" data-cm="reject-reason-toggle" ${bind(a.aid)} aria-expanded="${reasonOpen}" aria-controls="cm-rej-why">说明原因</button>` : '';
      const reasonBox = reasonOpen
        ? `<div class="cm-rej-why" id="cm-rej-why"><label class="lp-sr" for="cm-rej-reason">拒绝原因（可不写）</label><input type="text" id="cm-rej-reason" class="cm-rej-input" maxlength="200" placeholder="写一句拒绝原因（可不写）" aria-label="拒绝原因（可不写）"><div class="cm-rej-acts"><button type="button" class="btn sm ghost" data-cm="reject-reason-cancel" ${bind(a.aid)}>收起</button><button type="button" class="btn sm primary" data-cm="approve" ${bind(a.aid)} data-v="reject" data-with-reason="1">拒绝并发送</button></div></div>`
        : '';
      let acts = '';
      if (!canApprove) {
        acts = '<p class="lp-phone-block">这一步要到电脑上做</p>';
      } else if (pb) {
        acts = `<p class="lp-phone-block">到电脑上处理：${esc(pb)}</p><div class="cm-card-a"><button type="button" class="btn sm ghost" data-cm="approve" ${bind(a.aid)} data-v="reject">拒绝</button>${reasonBtn}</div>${reasonBox}`;
      } else {
        // 只能允许一次的卡（手机拿到的 options 已去掉 allow_session）不出「本会话都允许」，免得一点就报「要到电脑上做」
        const sessOk = !a.phoneOnceOnly && (!Array.isArray(a.options) || a.options.includes('allow_session'));
        acts = `<div class="cm-card-a"><button type="button" class="btn sm primary" data-cm="approve" ${bind(a.aid)} data-v="allow">批准</button>${sessOk ? `<button type="button" class="btn sm" data-cm="approve" ${bind(a.aid)} data-v="allow_session" title="这个会话里同类的操作都不再问">本会话都允许</button>` : ''}<button type="button" class="btn sm ghost" data-cm="approve" ${bind(a.aid)} data-v="reject">拒绝</button>${reasonBtn}</div>${reasonBox}`;
      }
      h += `<div class="cm-card cm-approve" role="alertdialog" aria-labelledby="cm-ap-h"><div class="h" id="cm-ap-h">${window.lpNeedIc || ''}<b>${esc(a.title || '要你批准')}</b><span class="muted">${esc(a.tool || '')}</span></div>
        ${riskLine}${a.command ? `<pre class="cm-cmd">${esc(a.command)}</pre>` : ''}${a.file ? `<p class="mono">${esc(a.file)}</p>` : ''}${a.detail && a.detail !== a.command ? `<pre class="cm-detail">${esc(a.detail)}</pre>` : ''}
        ${acts}</div>`;
    }
    const qq = s.pendingQuestion;
    if (qq) {
      const canAnswer = pCan('POST', '/flow/code/session', 'answer');
      h += `<form class="cm-card cm-ask" data-cm-form="answer" ${bind(qq.qid)} aria-label="它在问你">${(qq.questions || []).map((x, i) => `<fieldset><legend>${x.header ? `<span class="cm-tag">${esc(x.header)}</span>` : ''}${esc(x.question)}</legend>
        ${(x.options || []).map((o) => `<label class="cm-opt"><input type="${x.multiSelect ? 'checkbox' : 'radio'}" name="q${i}" value="${esc(o.label)}"><span><b>${esc(o.label)}</b>${o.description ? `<small>${esc(o.description)}</small>` : ''}</span></label>`).join('')}
        <label class="cm-opt cm-other"><input type="${x.multiSelect ? 'checkbox' : 'radio'}" name="q${i}" value="__other"><input type="text" name="o${i}" placeholder="其他（自己写）" aria-label="其他答案"></label></fieldset>`).join('')}
        <div class="cm-card-a">${canAnswer ? '<button type="submit" class="btn sm primary">回答</button>' : '<p class="lp-phone-block">这一步要到电脑上做</p>'}</div></form>`;
    }
    return h;
  }
  const decisions = new Set();
  function currentCard(el, which) {
    const { id, request, version } = el.dataset, s = S0();
    const current = which === 'approve' ? s?.pendingApproval?.aid : s?.pendingQuestion?.qid;
    return onCode() && !CM.err && s && id === s.id && request && request === current && Number(version) === CM.version;
  }
  async function decide(el, action, data) {
    if (!currentCard(el, action)) return toast('这张卡片已过期，请刷新后核对。', 'warn');
    if (action === 'approve' && data?.decision !== 'reject' && inPhone()) {
      const pb = phoneBlockText(S0()?.pendingApproval);
      if (pb) return toast('到电脑上处理：' + pb, 'warn');
    }
    const { id, request } = el.dataset, key = [id, action, request].join('|');
    if (decisions.has(key)) return;
    decisions.add(key);
    const controls = el.closest?.('.cm-card')?.querySelectorAll('button') || [];
    controls.forEach((x) => { x.disabled = true; });
    const r = await act({ action, [action === 'approve' ? 'aid' : 'qid']: request, ...data });
    if (!r || r.id !== id) {
      decisions.delete(key);
      controls.forEach((x) => { x.disabled = false; });
    } else {
      if (action === 'approve' && CM.rejectWhyAid === request) { CM.rejectWhyAid = ''; CM.rejectWhyText = ''; }
      if (decisions.size > 100) decisions.delete(decisions.values().next().value);
    }
    window.lpPhone?.syncDock?.();
  }
  function decideApproval(id, aid, decision) {
    const s = S0();
    if (!s || s.id !== id || s.pendingApproval?.aid !== aid) return toast('这张卡片已过期，请刷新后核对。', 'warn');
    if (!pCan('POST', '/flow/code/session', 'approve')) return toast('这一步要到电脑上做', 'warn');
    const proxy = { dataset: { id, request: aid, version: String(CM.version) } };
    return decide(proxy, 'approve', { decision });
  }
  // 运行中的秒数：每秒刷一次
  function clocks() {
    const now = Date.now();
    document.querySelectorAll('#cm .cm-clock[data-t0], #cm-side .cm-clock[data-t0]').forEach((el) => {
      const ms = now - Number(el.dataset.t0);
      const tx = el.closest?.('.cm-sending-run') ? '已等 ' + Math.max(0, Math.floor(ms / 1000)) + ' 秒' : UX.durText(ms);
      if (el.textContent !== tx) el.textContent = tx;
    });
  }
  let agoN = 0;
  setInterval(() => { if (onCode() && !document.hidden) { clocks(); void readStartup(); if (++agoN % 20 === 0) agos($id('cm-stream')); } }, 1000);
  // 读过 / 生成的图片缩略图：按需读文件，同一会话里记住
  async function imgUrl(p) {
    const k = CM.id + '\n' + p;
    if (CM.imgs.has(k)) return CM.imgs.get(k);
    const pr = api('file?' + q({ id: CM.id, path: p })).then((r) => (r.path === p && r.kind === 'image' && r.base64 ? `data:${r.mime};base64,${r.base64}` : '')).catch(() => '');
    pr.then((u) => { if (!u && CM.imgs.get(k) === pr) CM.imgs.delete(k); });
    CM.imgs.set(k, pr);
    if (CM.imgs.size > 60) CM.imgs.delete(CM.imgs.keys().next().value);
    return pr;
  }
  function loadImgs(root) {
    root.querySelectorAll('img[data-src]:not([src])').forEach(async (im) => {
      if (im.closest('details.cm-step:not([open])')) return; // 收着的步骤里的图，展开时再读
      const u = await imgUrl(im.dataset.src);
      const b = im.closest('.cm-thumb');
      if (u) { im.src = u; b?.classList.remove('none'); }
      else { b?.classList.add('none'); b?.setAttribute('aria-label', '图片没读到，点击重试 ' + im.dataset.src); }
    });
    // 你发的图片：按会话取回，缓存成 data URL，重画不再读
    root.querySelectorAll('img[data-aid]:not([src])').forEach(loadAttachment);
  }
  async function loadAttachment(im) {
    const aid = im.dataset.aid, sid = CM.id, version = CM.version;
    if (!sid) return '';
    if (!CM.imgCache.has(aid)) {
      try {
        const r = await api('attach?' + q({ id: sid, aid }));
        if (CM.version !== version || !r?.base64) return '';
        CM.imgCache.set(aid, 'data:' + r.mime + ';base64,' + r.base64);
      } catch { im.closest('.cm-uimg')?.classList.add('none'); return ''; }
    }
    im.closest('.cm-uimg')?.classList.remove('none');
    im.src = CM.imgCache.get(aid);
    return im.src;
  }
  async function bigImg(p, im) {
    const version = CM.version, seq = CM.imgSeq = (CM.imgSeq || 0) + 1;
    const u = im ? im.src || await loadAttachment(im) : await imgUrl(p);
    if (!onCode() || version !== CM.version || seq !== CM.imgSeq || document.querySelector('dialog[open]')) return;
    if (!u) return toast('图片没读到，再点一次可以重试。', 'err');
    const d = document.createElement('dialog');
    d.className = 'cm-guide cm-lightbox'; d.setAttribute('aria-label', p);
    d.innerHTML = `<div class="cm-panel-close"><button type="button" class="btn sm">关闭大图</button><button type="button" class="btn sm" data-zoom>放大图片</button></div><figure><img src="${esc(u)}" alt="${esc(p)}" title="点一下放大 / 缩回"><figcaption class="mono">${esc(p)}<span> · 点图放大，按 Esc 关闭</span></figcaption></figure>`;
    const zoom = d.querySelector('[data-zoom]');
    d.addEventListener('click', (e) => {
      if (e.target === zoom || e.target.tagName === 'IMG') {
        zoom.textContent = d.classList.toggle('big') ? '适应窗口' : '放大图片';
      } else if (e.target === d || e.target === d.querySelector('button')) d.close();
    });
    d.addEventListener('close', () => d.remove(), { once: true });
    document.body.append(d); d.showModal(); d.querySelector('button').focus();
  }

  // ---- 输入框底下的胶囊 ----
  function paintPicks() {
    const s = S0(), e = envOf(curEnv()), ex = EXECS.find((x) => x.id === CM.exec) || EXECS[0];
    const envB = $id('cm-pk-env'); if (!envB) return;
    envB.hidden = !CM.id;
    setH(envB, `${envIc(e.id)}<span class="lp-pk-t">${esc(envText())}</span>${s ? '' : I.chev}`);
    envB.title = s ? `运行位置：${e.name}，目录 ${s.cwd}\n会话开了以后不能换运行位置，换就新开会话` : '在哪台机器、哪个文件夹里跑';
    envB.classList.toggle('cm-locked', Boolean(s));
    const mBtn = $id('cm-pk-model'), pBtn = $id('cm-pk-perm');
    const canSet = !s || pCan('POST', '/flow/code/session', 'set');
    if (mBtn) mBtn.hidden = !canSet;
    if (pBtn) pBtn.hidden = !canSet;
    const permLocked = Boolean(inPhone() && s && s.running);
    if (permLocked) {
      CM.perm = UX.codePermId(s.permMode);
      if (CM.menu === 'perm') closeMenu();
    }
    const pmNow = PERMS.find((x) => x.id === CM.perm) || PERMS[0];
    setH(mBtn, `<span class="lp-pk-t">${esc(UX.codeModelLabel(ex.name, CM.model, CM.effort))}</span>`);
    const off = CM.caps && !CM.caps.executors.some((x) => x.id === CM.exec && x.available);
    const cap = UX.codePermCap(CM.caps, CM.exec, CM.perm);
    if (off) setH(mBtn, `<span class="lp-pk-t">${esc(ex.name)}（不可用）</span>`);
    if (pBtn) {
      pBtn.classList.toggle('cm-locked', permLocked);
      pBtn.title = permLocked ? '这一轮结束再换' : '它能不能自己改文件、跑命令';
    }
    setH(pBtn, `<span class="lp-pk-t">${esc(pmNow.name)}</span>${cap.ok || off ? '' : '<span class="cm-warn" aria-label="这家不支持这一档">!</span>'}`);
    paintCtxU(); paintQuota();
  }
  // 额度圆圈（12-10 用户定）：没有会话时输入框下面的圈看额度；有会话时（12-16）挪到页面最底下的额度状态栏（paintQBar），窄屏 / 手机仍用圈。
  // 跟着选的家走（Claude / Codex / 反重力），看这家这次会用的号：会话开了看会话的号，没开看账号页的当前号（开了按额度挑号就看挑中的）；只圈 5 小时和本周，圈的是用得多的那个。
  // 额度数走共享缓存（UX.quotaCache，window.lpQuotaCache）：同一个号 15 分钟内只真查一次，窗口失焦 / 隐藏不查，状态栏的刷新键强制重查
  const QR = {}; // 家 → { at, slot, on }（这次会用哪个号）
  const QTOOLS = ['claude', 'codex', 'agy'];
  const QS = window.lpQuotaCache ||= UX.quotaCache({
    load: (tool, slot, force) => vps((tool === 'claude' ? '/usage?slot=' + encodeURIComponent(slot) : '/ai/quota?tool=' + tool + '&slot=' + encodeURIComponent(slot)) + (force ? '&force=1' : '')),
    wins: (tool, q) => (window.lpQuotaWins ? window.lpQuotaWins(tool, q) : null),
    awake: () => !document.hidden && (typeof document.hasFocus !== 'function' || document.hasFocus()),
  });
  QS.on(() => { if (!onCode()) return; paintQuota(); paintQBar(); if (CM.menu === 'quota') renderMenu(); });
  // 回到前台 / 窗口拿回焦点：补查过期的，倒计时补走一次
  const qWake = () => { if (onCode() && !document.hidden) { paintQuota(); paintQBar(); } };
  document.addEventListener('visibilitychange', qWake); window.addEventListener('focus', qWake);
  const quotaWant = () => quotaWantFor(CM.exec);
  // Code 会话一轮结束：这一轮用掉了额度，共享缓存里这家这个号刷新一次（不等 15 分钟节流；窗口不在前台就等回来再查）
  function quotaTurnEnd(s) {
    const want = s && quotaWantFor(s.executor);
    if (want) QS.stale(want.tool, want.slot);
  }
  // rankTtl：输入框下的圈 15 秒重问一次这次会用哪个号；状态栏里别的家 15 分钟问一次（账号页切号会发 lp:acct 清掉）
  function quotaWantFor(tool, rankTtl = 15e3) {
    if (!QTOOLS.includes(tool) || !ready() || !S.features.quotaProbe || !window.lpQuotaWins) return null;
    const s = S0();
    if (s && s.executor === tool) return { tool, slot: s.slot || 'default', sess: true };
    const r = QR[tool];
    if (!r || (!r.loading && Date.now() - r.at > rankTtl)) loadRank(tool);
    return r && r.slot ? { tool, slot: r.slot, auto: r.on } : null;
  }
  async function loadRank(tool) {
    const r = QR[tool] = { ...(QR[tool] || {}), loading: true, at: Date.now() };
    let x = {}; try { x = await vps('/flow/account-rank?executor=' + tool); } catch { /* 不挑号的版本：看默认号 */ }
    Object.assign(r, { loading: false, at: Date.now(), slot: x.slot || x.current || 'default', on: Boolean(x.on) });
    paintQuota(); paintQBar(); if (CM.menu === 'quota') renderMenu();
  }
  // 反重力按模型家族各算（Gemini / Claude·GPT），选了哪家的模型只看那家；Claude 的 Opus / Sonnet 分项不圈，只看 5 小时和本周。all：状态栏点开的详情，列全部窗口
  function quotaWins(tool, w, all = false) {
    if (all) return w;
    let L = w;
    if (tool === 'agy' && CM.model) { const fam = /^gemini/i.test(CM.model) ? /^gemini/i : /^(claude|gpt)/i, hit = L.filter((x) => fam.test(x.name)); if (hit.length) L = hit; }
    const two = L.filter((x) => /(5 小时|本周)$/.test(x.name));
    return two.length ? two : L;
  }
  function quotaNow(tool = CM.exec, all = false) {
    const want = quotaWantFor(tool), c = want ? QS.want(want.tool, want.slot) : null;
    return { want, c, ws: want && c && c.w ? quotaWins(want.tool, c.w, all) : [] };
  }
  function paintQuota() {
    const b = $id('cm-quota'); if (!b) return;
    if (qbarOn()) { b.hidden = true; if (CM.menu === 'quota' && !CM.qTool) closeMenu(); return; } // 有会话：额度在最底下的状态栏
    const { want, c, ws } = quotaNow();
    const worst = ws.reduce((a, x) => (Number.isFinite(x.left) && (!a || x.left < a.left) ? x : a), null);
    b.hidden = !want || (!worst && !ws.length && !(c && c.err));
    if (b.hidden) { if (CM.menu === 'quota') closeMenu(); return; }
    const used = worst ? 100 - worst.left : 0;
    b.querySelector('.fg').setAttribute('stroke-dasharray', used + ' 100');
    b.classList.toggle('low', Boolean(worst && worst.left <= 15)); b.classList.toggle('mid', Boolean(worst && worst.left > 15 && worst.left <= 40));
    b.classList.toggle('err', Boolean(!worst && (c?.err || ws.length)));
    const label = worst ? `额度：${want.slot} 的 ${worst.name} 已用 ${used}%` : '额度读不到';
    b.title = label + '（点开看 5 小时和本周）'; b.setAttribute('aria-label', label);
  }
  // 额度详情：输入框下的圈点开看当前选的家；状态栏点某一格看那一家的全部窗口。条按已用 80% / 90% 两档上色（底栏常驻的条不上色）
  function quotaMenu() {
    const tool = CM.qTool || CM.exec, { want, c, ws } = quotaNow(tool, Boolean(CM.qTool));
    const canAcct = pCan('POST', '/ai/accounts');
    let h = `<div class="lp-mh lp-qh"><span>额度 · ${esc(exName(tool))} · ${esc(want ? want.slot : '')}${c && c.plan ? ' · ' + esc(c.plan) : ''}</span>${canAcct ? `<button type="button" class="lp-qall" data-cm="q-all" title="在账号页看全部号、切换当前号">查看全部 ${I.right}</button>` : ''}</div>`;
    if (!want || !c || (c.loading && !c.at)) return h + '<p class="lp-mempty">读取中…</p>';
    h += `<p class="lp-qnote">${want.sess ? '这个会话用的号' : want.auto ? '按额度自动挑号：下个会话会用这个号' : '当前号：在账号页「设为当前」切换'}</p>`;
    if (c.err && !c.w.length) return h + `<p class="lp-mempty">${esc(c.err)}</p>`;
    if (c.err) h += `<p class="lp-qnote bad">刚才没查到：${esc(c.err)}。下面是${c.okAt ? ' ' + esc(ago(c.okAt) || '之前') + ' ' : '之前'}查到的数</p>`;
    h += ws.map((x) => {
      if (!Number.isFinite(x.left)) return `<p class="lp-qnote">${esc(x.name)} · 额度未知</p>`;
      const u = 100 - x.left, left = UX.untilText(x.reset);
      return `<div class="lp-qr"><div class="lp-ql"><span>${esc(x.name)}</span><span class="muted">${x.reset ? esc((left ? left + ' 后 · ' : '') + UX.resetText(x.reset)) + ' · ' : ''}已用 ${u}%</span></div>
      <div class="lp-qbar"><i class="${u >= 90 ? 'low' : u >= 80 ? 'mid' : ''}" style="width:${u}%"></i></div></div>`; }).join('');
    if (c.reached) h += `<p class="lp-qnote bad">已触顶：${esc(c.reached)}</p>`;
    return h;
  }
  // 额度状态栏（12-16 参考 Orca）：有会话时贴在页面最底下，每家一格：图标 + 灰色细进度（剩得最少的窗口）+「剩 % 多久重置 · 剩 % 多久重置」（5 小时 · 本周），最紧张的排前；
  // 点一格弹出那家的详情；右边刷新（强制重查）。列哪几家：这台机器上能用的（caps），会话那家一定在；窄屏 / 手机不显示（保持输入框下的圈）
  const qbarOn = () => Boolean(CM.id && S0() && !isNarrow() && !inPhone() && ready() && S.features.quotaProbe && window.lpQuotaWins);
  const QB_RANK_TTL = 15 * 60e3, QB_STALE = 30 * 60e3;
  let qbT = 0, qbRO = null;
  function qbarTools() {
    const s = S0(), on = new Set(s && QTOOLS.includes(s.executor) ? [s.executor] : []);
    for (const e of (CM.caps && CM.caps.executors) || []) if (e.available && QTOOLS.includes(e.id)) on.add(e.id);
    return EXECS.map((x) => x.id).filter((id) => on.has(id));
  }
  function qbarCells() {
    return qbarTools().map((tool) => {
      const want = quotaWantFor(tool, QB_RANK_TTL), c = want ? QS.want(want.tool, want.slot) : null;
      const P = c && c.w && c.w.length ? UX.quotaPair(c.w) : { five: null, week: null };
      const ws = [P.five, P.week].filter(Boolean);
      return { tool, want, c, P, ws, worst: ws.reduce((a, x) => (!a || x.left < a.left ? x : a), null) };
    }).sort((a, b) => (a.worst ? a.worst.left : 101) - (b.worst ? b.worst.left : 101)); // 最紧张的在前，没数的垫底
  }
  function qbarHtml(L) {
    const s = S0();
    const cell = ({ tool, want, c, P, ws, worst }) => {
      const say = (x, n) => `${n}剩 ${x.left}%${x.reset ? '，' + UX.resetText(x.reset) : ''}`;
      const part = (x) => { const u = UX.untilText(x.reset); return `<span class="cm-qb-p">${x.left}%</span>${u ? `<span class="cm-qb-u"> ${u}</span>` : ''}`; };
      let body, tip;
      if (worst) {
        const stale = c.err && Date.now() - (c.okAt || 0) > QB_STALE; // 读失败但有旧数：照常显示，旧了半小时以上加个淡色警示
        body = ws.map(part).join('<span class="cm-qb-dot"> · </span>') + (stale ? `<span class="cm-qb-warn faint">${I.alert}</span>` : '');
        tip = [P.five && say(P.five, '5 小时'), P.week && say(P.week, '本周')].filter(Boolean).join('；') + (c.err ? `（刚才没查到：${c.err}）` : '');
      } else if (c && c.err && !c.loading) {
        body = c.calm ? '--' : `<span class="cm-qb-warn">${I.alert}</span>`; tip = c.err; // 没登录这类不是故障：「--」；真读失败：警示图标
      } else { body = '···'; tip = '读取中…'; }
      const name = exName(tool) + (want ? ' · ' + want.slot : '');
      return `<button type="button" class="cm-qb-i${s && s.executor === tool ? ' cur' : ''}" data-cm="menu" data-v="quota" data-tool="${tool}" data-left="${worst ? worst.left : ''}" aria-haspopup="menu" aria-expanded="${CM.menu === 'quota' && CM.qTool === tool}" title="${esc(name + '：' + tip)}" aria-label="${esc(exName(tool) + ' 额度：' + tip)}">`
        + `${FAM_IC[tool] || ''}<span class="cm-qb-m" aria-hidden="true"><i style="width:${worst ? worst.left : 0}%"></i></span><span class="cm-qb-t" aria-hidden="true">${body}</span></button>`;
    };
    return '<span class="cm-qb-unit" title="百分比是剩下的额度，后面是离重置还有多久">剩余</span>' + L.map(cell).join('')
      + '<span class="cm-qb-more" hidden></span>'
      + `<button type="button" class="lp-ib cm-qb-r${QS.busy() ? ' busy' : ''}" data-cm="qb-refresh" title="刷新额度" aria-label="刷新额度">${I.refresh}</button>`;
  }
  // 放不下时逐级收：先省倒计时（fit=1），再省百分比（fit=2），最后从末尾（最不紧张的）开始把整格收进「+N」
  function qbarFit(bar) {
    if (!bar.clientWidth) return; // 还没布局（隐藏 / 测试）
    const cells = [...bar.querySelectorAll('.cm-qb-i')], more = bar.querySelector('.cm-qb-more');
    cells.forEach((x) => { x.hidden = false; }); if (more) more.hidden = true;
    bar.dataset.fit = '';
    const over = () => bar.scrollWidth > bar.clientWidth + 1;
    if (over()) bar.dataset.fit = '1';
    if (over()) bar.dataset.fit = '2';
    let n = 0;
    while (over() && more && n < cells.length - 1) {
      const x = cells[cells.length - 1 - n++]; x.hidden = true;
      more.hidden = false; more.textContent = '+' + n;
      more.title = cells.slice(cells.length - n).map((c) => c.title).join('\n');
    }
  }
  function paintQBar() {
    const bar = $id('cm-qbar'), cm = $id('cm'); if (!bar) return;
    clearTimeout(qbT); qbT = 0;
    const on = qbarOn();
    if (cm) cm.dataset.qbar = on ? '1' : '';
    bar.hidden = !on;
    if (!on) { setH(bar, ''); return; }
    const L = qbarCells(), before = bar.dataset.h;
    const refocus = document.activeElement?.closest?.('#cm-qbar') ? document.activeElement.dataset : null; // 重画后焦点留在原来那一格 / 刷新键上
    setH(bar, qbarHtml(L));
    if (bar.dataset.h !== before) {
      qbarFit(bar);
      if (refocus && !bar.contains(document.activeElement)) bar.querySelector?.(refocus.tool ? `[data-tool="${refocus.tool}"]` : '.cm-qb-r')?.focus({ preventScroll: true });
    }
    if (!qbRO && typeof ResizeObserver === 'function') { qbRO = new ResizeObserver(() => qbarFit(bar)); qbRO.observe(bar); }
    // 倒计时只在显示的字要变时重画（不每秒走）；窗口隐藏就停，回到前台由 qWake 补一次
    if (!document.hidden) {
      const next = Math.min(Infinity, ...L.flatMap((x) => x.ws.map((w) => UX.untilNext(w.reset))));
      qbT = setTimeout(paintQBar, Math.min(next, QB_RANK_TTL)); // 没有倒计时要走也隔 15 分钟看一眼缓存
    }
  }
  function qbarRefresh() {
    for (const r of Object.values(QR)) r.at = 0; // 这次会用哪个号也重问（先按手上的号强制重查）
    for (const x of qbarCells()) if (x.want) QS.want(x.want.tool, x.want.slot, true);
    paintQBar();
  }
  // 账号页切了当前号 / 挑号开关：下次画圈重新问
  window.addEventListener('lp:acct', () => {
    for (const k of Object.keys(QR)) delete QR[k];
    QS.clear(); // 换了号：额度重查（共享缓存，别的页面也跟着重查）
    CM.obNode = undefined; CM.obAt = 0; CM.obSeq = (CM.obSeq || 0) + 1; CM.models = {}; loadCaps(true);
    if (onCode()) { paintQuota(); paintQBar(); }
  });
  function canComposeNow(s) {
    if (s) return s.hasPendingPlan && !s.running ? pCan('POST', '/flow/code/session', 'plan-revise') : pCan('POST', '/flow/code/session', 'send');
    return pCan('POST', '/flow/code/session', 'create') && pCan('POST', '/flow/code/session', 'send');
  }
  function paintSend() {
    const t = $id('cm-input'), b = $id('cm-send'); if (!t || !b) return;
    const allow = canComposeNow(S0());
    const k = dk();
    const waitNew = Boolean(inPhone() && phoneCreating && (!CM.id || CM.id === phoneCreating.id));
    const busy = waitNew ? Boolean(phoneCreating.queued) : sending.has(k);
    const stopBtn = $id('cm-stop'), start = deskStartup();
    if (stopBtn) {
      stopBtn.hidden = !(S0()?.running || start) || !pCan('POST', '/flow/code/session', 'stop');
      stopBtn.disabled = Boolean(start?.stopping);
    }
    b.hidden = !allow;
    // 点不了时悬停说清为什么（输入框锁着的原因已经写在占位文字里）；挂着行批注时没写字也能发（批注随这一句发出）
    UX.whyOff(b, !allow ? '这一步要到电脑上做' : busy ? '正在发送…' : CM.err ? '会话没读出来，先重新读取' : t.disabled ? t.placeholder || '现在不能发'
      : !(t.value.trim() || activePend().length || vnList(CM.id).length) ? '先写要说的话，或附上文件' : '');
    paintVNotes();
  }
  function paintComposer() {
    const s = S0(), t = $id('cm-input'); if (!t) return;
    const allow = canComposeNow(s);
    const lock = !allow || Boolean(s && (s.dirMissing || s.terminalOpen));
    t.disabled = lock;
    t.placeholder = !allow ? '这一步要到电脑上做' : !s ? (CM.id ? '读取中…' : '描述任务或提出问题（@ 引用文件，/ 命令和模板）') : s.dirMissing ? '工作目录不在了：这个会话只能看历史' : s.nodeTerm ? '终端里正在聊：聊完点上面的「聊完了，补回来」再在这里发' : s.terminalOpen ? '终端里正在聊：关掉终端窗口再回来发'
      : s.hasPendingPlan ? '说说计划哪里要改（还是计划档，不会动文件）……' : s.running && s.queueHold ? '发送后会留在待发列表，已暂停自动发送' : s.running ? '它还在做，发出的消息会排队，做完自动发' : '接着说……（@ 引用文件，/ 命令和模板）  ' + UX.keyHint(UX.sendMode(get('lp.sendKey', '')));
    const attBtn = $id('cm')?.querySelector?.('[data-cm="attach"]');
    if (attBtn) {
      attBtn.hidden = false;
      const lbl = canAttach() ? '附上文件' : '命令和更多';
      attBtn.title = lbl;
      attBtn.setAttribute?.('aria-label', lbl);
    }
    paintSend();
    const qb = $id('cm-queue'), Q = s ? UX.draftRows(s.queue) : [];
    if (qb) {
      qb.hidden = !Q.length && !s?.queueHold;
      const hold = s?.queueHold, run = s?.running;
      const when = hold ? '已暂停自动发送' : run ? '这一轮做完依次自动发' : '先发送一条，其余依次自动发';
      const canHold = pCan('POST', '/flow/code/session', 'queue-hold');
      const canQSend = pCan('POST', '/flow/code/session', 'queue-send');
      const canQTake = pCan('POST', '/flow/code/session', 'queue-take');
      const toggle = canHold ? `<button type="button" class="btn sm ghost" data-cm="q-hold" data-id="${esc(s?.id)}" data-on="${hold ? '0' : '1'}">${hold ? '恢复自动发送' : '暂停自动发送'}</button>` : '';
      setH(qb, qb.hidden ? '' : `<div class="cm-queue-h">待发 ${Q.length} 条 <span class="muted">${when}</span>${toggle}</div>` + Q.map((r) => {
        const attrs = `data-id="${esc(s.id)}" data-i="${r.i}" data-v="${esc(r.key || '')}"`;
        const rt = splitTables(r.text, r.img > 0).shown;
        return `<div class="cm-queue-r"><span class="t" title="${esc(rt)}">${r.img ? `<span class="muted">附 ${r.img} 张图 · </span>` : ''}${esc(rt)}</span>${canQSend ? `<button type="button" class="btn sm ghost" data-cm="q-send" ${attrs}>${run ? '停止本轮并发送' : '立即发送'}</button>` : ''}${canQTake ? `<button type="button" class="btn sm ghost" data-cm="unq" ${attrs}>取回编辑</button>` : ''}</div>`;
      }).join(''));
    }
  }
  const queueBusy = new Set();
  async function queueAct(k, b) {
    const s = S0(), version = CM.version, { id, v, on } = b.dataset, i = Number(b.dataset.i);
    if (!s || id !== s.id || CM.err || queueBusy.has(id)) return;
    const current = () => onCode() && !CM.err && CM.version === version && S0()?.id === id;
    queueBusy.add(id);
    try {
      if (k === 'q-hold') {
        if (Boolean(s.queueHold) === (on === '1')) return;
        const rows = UX.draftRows(s.queue), run = s.running;
        if (on !== '1' && rows.length) {
          if (!await ask('恢复自动发送？', UX.draftResume(rows.length, run))) return;
          if (!current() || !S0().queueHold || S0().running !== run || JSON.stringify(UX.draftRows(S0().queue)) !== JSON.stringify(rows))
            return toast('待发消息或运行状态变了，请核对后再选。', 'warn');
        }
        await act({ action: 'queue-hold', on: on === '1' });
        return;
      }
      const match = () => current() && v && UX.draftRows(S0().queue)[i]?.key === v;
      if (!match()) return hint('待发列表有变化，请刷新再选一次。');
      if (k === 'q-send') {
        if (UX.draftAskDue(s.running)) {
          const ans = await ask('停止本轮并发送？', { text: '正在进行的回复会停下来，马上发你选的这条。其他待发消息保留。', fields: [{ name: 'no', type: 'checkbox', label: '不再问' }], ok: '停掉并发送' });
          if (!ans) return;
          if (ans.no) UX.draftAskOff();
        }
        if (!match() || s.running !== S0().running || s.turnsCount !== S0().turnsCount) return toast('会话已更新，请重新选择待发消息。', 'warn');
        return await act({ action: 'queue-send', i, expect: v });
      }
      const key = dk(), r = await act({ action: 'queue-take', i, expect: v });
      if (!r) return;
      const taken = r.taken;
      if (r.id !== id || typeof taken?.text !== 'string' || UX.draftRows([taken])[0].key !== v) return toast('取回的内容不完整，请刷新核对待发列表。', 'err');
      const t = dk() === key && onCode() ? $id('cm-input') : null;
      // 附图的文字版（A2）不放回输入框，挂回对应的图片上，再发时照样附上
      const split = splitTables(taken.text, Boolean(taken.images?.length));
      const raw = split.shown === '（见图片）' && taken.images?.length ? '' : split.shown;
      const text = [t ? t.value : UX.draftGet(key), raw].filter(Boolean).join('\n\n');
      UX.draftPut(key, text);
      restoreImgs(taken.images || [], key, split.blocks);
      if (t) { t.value = text; t.focus(); paintSend(); }
      toast(t ? '已取回，原来写的内容也保留了。' : '已取回到原会话的输入框。', 'ok');
    } finally { queueBusy.delete(id); }
  }

  // ---- 右上角按钮和两块面板：没会话时整块不出现 ----
  function narrowTopSkeleton() {
    return '<button type="button" class="btn sm ghost cm-nb-back" id="cm-nb-back" data-cm="narrow-back" aria-label="返回会话列表">‹ 返回</button>'
      + '<div class="cm-nb-mid"><span class="cm-nb-title" id="cm-nb-title"></span>'
      + '<span class="cm-nb-st" id="cm-nb-st" role="status" aria-live="polite" aria-atomic="true" data-empty="1"><span class="lp-dot" id="cm-nb-dot" aria-hidden="true" hidden></span><span id="cm-nb-st-t"></span></span>'
      + '</div>'
      + '<div class="cm-nb-acts">'
      + '<button type="button" class="btn sm cm-nb-stop" id="cm-nb-stop" data-cm="stop" aria-label="停止这一轮" hidden>停止</button>'
      + '<button type="button" class="btn sm ghost cm-nb-chg" id="cm-nb-chg" data-cm="narrow-changes" aria-pressed="false" aria-label="查看改动" hidden>改动</button>'
      + `<button type="button" class="lp-ib" id="cm-nb-act" data-cm="act" aria-pressed="false" aria-controls="cm-act" title="活动面板" aria-label="活动面板" hidden>${I.list}</button>`
      + '</div>';
  }
  function narrowTopHtml(P2) {
    const s = S0();
    const title = s ? (s.title || '新会话') : CM.id ? '读取中…' : '新会话';
    const st = s ? UX.codeState(s) : null;
    const stText = s?.running ? '正在运行' : st?.text || '';
    const stCls = s?.running ? 'run' : st?.dot || '';
    const canStop = Boolean(s && s.running && pCan('POST', '/flow/code/session', 'stop'));
    const hasSess = Boolean(s);
    const P = P2 || panelState(hasSess);
    return '<button type="button" class="btn sm ghost cm-nb-back" id="cm-nb-back" data-cm="narrow-back" aria-label="返回会话列表">‹ 返回</button>'
      + `<div class="cm-nb-mid"><span class="cm-nb-title" id="cm-nb-title" title="${esc(title)}">${esc(title)}</span>`
      + `<span class="cm-nb-st${stCls ? ' ' + esc(stCls) : ''}" id="cm-nb-st" role="status" aria-live="polite" aria-atomic="true" data-empty="${stText ? '0' : '1'}"><span class="lp-dot${stCls ? ' ' + esc(stCls) : ''}" id="cm-nb-dot" aria-hidden="true"${stText ? '' : ' hidden'}></span><span id="cm-nb-st-t">${esc(stText)}</span></span>`
      + '</div>'
      + '<div class="cm-nb-acts">'
      + (canStop ? '<button type="button" class="btn sm cm-nb-stop" id="cm-nb-stop" data-cm="stop" aria-label="停止这一轮">停止</button>' : '')
      + (hasSess ? `<button type="button" class="btn sm ghost cm-nb-chg" id="cm-nb-chg" data-cm="narrow-changes" aria-pressed="${P.side && CM.tab === 'changes'}" aria-label="查看改动">改动</button>` : '')
      + (P.buttons ? `<button type="button" class="lp-ib" id="cm-nb-act" data-cm="act" aria-pressed="${P.act}" aria-controls="cm-act" title="活动面板" aria-label="活动面板">${I.list}</button>` : '')
      + '</div>';
  }
  function paintNarrowTop(top, P2) {
    const s = S0();
    const title = s ? (s.title || '新会话') : CM.id ? '读取中…' : '新会话';
    const st = s ? UX.codeState(s) : null;
    const stText = s?.running ? '正在运行' : st?.text || '';
    const stCls = s?.running ? 'run' : st?.dot || '';
    const canStop = Boolean(s && s.running && pCan('POST', '/flow/code/session', 'stop'));
    const hasSess = Boolean(s);
    if (top.dataset.mode !== 'narrow') {
      top.dataset.mode = 'narrow';
      top.dataset.h = '';
      setH(top, narrowTopSkeleton());
    }
    const qTop = (id) => top.querySelector?.('#' + id) || $id(id);
    const titleEl = qTop('cm-nb-title');
    const stEl = qTop('cm-nb-st');
    const dotEl = qTop('cm-nb-dot');
    const stTxtEl = qTop('cm-nb-st-t');
    const stopEl = qTop('cm-nb-stop');
    const chgEl = qTop('cm-nb-chg');
    const actEl = qTop('cm-nb-act');
    if (titleEl && stEl && stTxtEl) {
      if (titleEl.textContent !== title) { titleEl.textContent = title; titleEl.title = title; }
      const nextStCls = 'cm-nb-st' + (stCls ? ' ' + stCls : '');
      if (stEl.className !== nextStCls) stEl.className = nextStCls;
      if (stEl.dataset) stEl.dataset.empty = stText ? '0' : '1';
      if (dotEl) {
        dotEl.hidden = !stText;
        const nextDotCls = 'lp-dot' + (stCls ? ' ' + stCls : '');
        if (dotEl.className !== nextDotCls) dotEl.className = nextDotCls;
      }
      if (stTxtEl.textContent !== stText) stTxtEl.textContent = stText;
      if (stopEl) stopEl.hidden = !canStop;
      if (chgEl) {
        chgEl.hidden = !hasSess;
        chgEl.setAttribute('aria-pressed', String(P2.side && CM.tab === 'changes'));
      }
      if (actEl) {
        actEl.hidden = !P2.buttons;
        actEl.setAttribute('aria-pressed', String(P2.act));
      }
      return;
    }
    setH(top, narrowTopHtml(P2));
  }
  function paintPanels() {
    const P2 = panelState(Boolean(CM.sess));
    const top = $id('cm-top'), act = $id('cm-act'), side = $id('cm-side'), cm = $id('cm');
    if (!top) return;
    const narrow = isNarrow();
    if (narrow) {
      paintNarrowTop(top, P2);
      top.hidden = CM.narrowView === 'list';
    } else {
      if (top.dataset.mode === 'narrow') { delete top.dataset.mode; top.dataset.h = ''; }
      setH(top, P2.buttons ? `<span class="lp-grow"></span>
      <button type="button" class="lp-ib" data-cm="act" aria-pressed="${P2.act}" aria-controls="cm-act" title="活动面板" aria-label="活动面板">${I.list}</button>
      <button type="button" class="lp-ib" data-cm="side-toggle" aria-pressed="${P2.side}" aria-controls="cm-side" title="${P2.side ? '收起' : '显示'}侧面板 Ctrl+." aria-label="${P2.side ? '收起' : '显示'}侧面板">${I.panel}</button>` : '');
      top.hidden = !P2.buttons;
    }
    act.hidden = !P2.act; side.hidden = !P2.side;
    // 侧面板开着时活动面板浮在按钮底下（截图 36），没开时是靠右的一栏（截图 37）
    cm.dataset.act = P2.act ? (P2.side ? 'pop' : '1') : ''; cm.dataset.side = P2.side ? '1' : ''; cm.dataset.pos = sidePos(); cm.dataset.max = P2.side && sideMax() ? '1' : '';
    act.setAttribute('role', P2.act && P2.side ? 'dialog' : 'complementary'); act.setAttribute('aria-label', '活动面板');
    sizeSide();
    if (!CM.sess) { setH(act, ''); setH(side, ''); }
    if (P2.act) setH(act, `<button type="button" class="btn sm ghost cm-panel-close" data-cm="act" aria-label="收起活动面板">${I.x}收起</button>` + actHtml(), true);
    if (!P2.side || CM.tab !== 'files') { clearTimeout(CM.files.timer); CM.files.timer = 0; }
    if (P2.side) paintSide();
  }
  // 活动面板（12-16 参考图）：周边环境 / 结果 / 变更 三节，下面是上下文（和输入框旁的弹层同一份 ctxHtml），放不进的连接器收进最下面的折叠。
  // 「变更」右边的「发布到 GitHub」先不放：Code 会话还没有提交 / 推送 / 开 PR 的接口
  const ACT_MAXF = 6;
  function actHtml() {
    const s = S0() || {}, e = envOf(s.env || CM.env);
    const ctx = s.context, conns = (ctx && ctx.connectors) || [];
    const canCfg = pCan('POST', '/flow/config');
    const canAddDir = pCan('POST', '/flow/code/session', 'add-dir');
    const env = `<section class="cm-act-env"><h3>周边环境</h3>
        <div class="cm-act-row">${envIc(e.id)}<span class="t">${esc(e.name)}</span><span class="s">${esc(e.on ? '已连接' : '离线')}</span>${canCfg ? `<button type="button" class="lp-ib" data-cm="env-set" title="本机节点设置" aria-label="本机节点设置">${I.gear}</button>` : ''}</div>
        <div class="cm-act-row" title="${esc(s.cwd || '')}">${I.folder}<span class="t mono">${esc(s.cwd || '')}</span></div>
        ${(s.refDirs || []).map((d) => `<div class="cm-act-row" title="只读参考目录：${esc(d)}">${I.book}<span class="t mono">${esc(d)}</span><span class="s">只读</span></div>`).join('')}
        ${s.dirMissing || !canAddDir ? '' : `<button type="button" class="cm-act-row cm-act-btn" data-cm="add-repo" title="${s.turnsCount ? '选一个文件夹或已加的项目，作为只读参考目录' : '还没开始：可以换工作目录'}">${I.book}<span class="t">${s.turnsCount ? '添加存储库…' : '换工作目录…'}</span></button>`}
        ${s.dirMissing || !canAddDir || s.node || (s.env && s.env !== 'local') || !window.lpGithub?.available() ? '' : `<button type="button" class="cm-act-row cm-act-btn" data-cm="add-gh" title="克隆一个已授权的 GitHub 仓库到本机，${s.turnsCount ? '加成只读参考目录' : '换成工作目录'}">${lpGithub.icon}<span class="t">从 GitHub 克隆…</span></button>`}</section>`;
    // 结果：最近一轮做出来、能直接预览的成品（网页、文档、图片），点开在侧面板「文件」里预览
    const R = UX.codeResults(s);
    const res = `<section class="cm-act-res"><h3>结果${R.turn ? `<span class="cm-srcl">第 ${R.turn} 轮</span>` : ''}</h3>${R.files.length
      ? R.files.map((f) => `<button type="button" class="cm-act-row cm-act-btn cm-act-f" data-cm="f-open" data-v="${esc(f.path)}" title="${esc(f.path)}：在侧面板预览">${/\.html?$/i.test(f.path) ? I.globe : I.file}<span class="t">${esc(base(f.path))}</span>${f.path.includes('/') ? `<span class="s mono">${esc(f.path.slice(0, f.path.lastIndexOf('/')))}</span>` : ''}</button>`).join('')
      : `<p class="cm-none">${R.turn ? '最近一轮没有能直接预览的成品（网页、文档、图片）' : '做出来的网页、文档、图片会列在这里'}</p>`}</section>`;
    // 变更：整个会话改过的文件汇总，点汇总看整个会话的改动，点文件跳到那个文件
    const C = UX.codeChanged(s);
    const chg = `<section class="cm-act-chg"><h3>变更</h3>${C.length
      ? `<button type="button" class="cm-act-row cm-act-btn cm-act-sum" data-cm="act-chg" title="在侧面板「更改」看整个会话的改动">${I.pm}<span class="t">${C.length} 个文件改过</span>${I.right}</button>`
        + C.slice(0, ACT_MAXF).map((f) => `<button type="button" class="cm-act-row cm-act-btn cm-act-f" data-cm="act-chg" data-v="${esc(f.path)}" title="${esc(f.path)}：看改动"><b class="fl-st ${esc(f.st || 'M')}">${esc(f.st || 'M')}</b><span class="t mono">${esc(f.path)}</span></button>`).join('')
        + (C.length > ACT_MAXF ? `<p class="cm-none">还有 ${C.length - ACT_MAXF} 个，点上面的汇总看全部</p>` : '')
      : '<p class="cm-none">这个会话还没改文件</p>'}</section>`;
    const bad = conns.filter((x) => x.ok === false).length; // 有连不上的就默认展开，别藏起来
    const more = `<section class="cm-act-fold"><details class="cm-act-more" data-k="act-conn"${bad ? ' open' : ''}><summary>${I.plug}<span class="t">连接器</span><span class="s${bad ? ' bad' : ''}">${bad ? bad + ' 个连不上' : conns.length ? conns.length + ' 个' : '无'}</span></summary>${conns.length ? conns.map((x) => `<div class="cm-act-row">${I.plug}<span class="t">${esc(x.name)}</span>${x.ok === false ? `<span class="s bad" title="${esc(x.status || '')}">连不上</span>` : '<span class="s">已连接</span>'}</div>`).join('') : `<p class="cm-none">${s.init ? '这个会话没有加载 MCP 服务器' : '会话开始后列出这次加载的 MCP 服务器'}</p>`}</details></section>`;
    // 上下文：和输入框旁的弹层同一份内容（ctxHtml），放在三节下面
    const c = UX.codeCtx(ctx), cx = `<section class="cm-act-ctx"><h3>上下文${c.src ? `<span class="cm-srcl">${esc(c.src)}</span>` : ''}</h3>${ctxHtml(s)}</section>`;
    return env + res + chg + cx + more;
  }
  // 上下文用量（12-16 参考图）：输入框右下角一个小指示，点开是这张卡：总量、按分项分色的横条、分项明细、可展开的分组。
  // 分项、分组都只用 CLI 报的数（Claude 的 /context、会话启动时报的工具和 Skills）；拿不到就只给总量，不估算
  const CTX_COL = ['#7c6cf0', '#3fa7d6', '#59c3a0', '#f2b134', '#ee6c4d', '#a0a4ab', '#c084fc', '#94a3b8', '#e2e8f0'];
  const kTok1 = (n) => { n = Number(n) || 0; return n >= 1e6 ? (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1).replace(/\.0$/, '') + 'k' : String(n); };
  function paintCtxU() {
    const b = $id('cm-ctxu'); if (!b) return;
    const s = S0(), c = s ? UX.codeCtx(s.context) : null;
    b.hidden = !c || !(c.used > 0); // 会话没开、或这家还没报用量：不显示，不报错
    if (b.hidden) { if (CM.menu === 'ctx') closeMenu(); return; }
    const big = c.pct == null ? kTok1(c.used) : c.pct + '%';
    b.querySelector?.('.fg')?.setAttribute('stroke-dasharray', (c.pct || 0) + ' 100');
    const t = b.querySelector?.('.lp-pk-t'); if (t && t.textContent !== big) t.textContent = big;
    // 和详情弹层的条同一套门槛：已用 80% 起一档（黄），90% 起一档（红）
    b.classList.toggle('hi', c.pct != null && c.pct >= 80 && c.pct < 90);
    b.classList.toggle('full', c.pct != null && c.pct >= 90);
    const label = `上下文已使用 ${big}${c.max > 0 ? `（${kTok1(c.used)} / ${kTok1(c.max)}）` : ''}`;
    b.title = label + '，点开看分项'; b.setAttribute('aria-label', label);
    if (CM.menu === 'ctx') renderMenu();
  }
  // 上下文明细：活动面板的「上下文」一节和输入框旁的弹层共用这一份（12-10 用户定过放活动面板，12-16 又要弹层）
  const ctxMenu = () => { const s = S0() || {}, src = UX.codeCtx(s.context).src; return `<div class="cm-mh cm-ctx-hd"><span>上下文</span>${src ? `<span class="cm-srcl">${esc(src)}</span>` : ''}</div><div class="cm-ctx-card">${ctxHtml(s)}</div>`; };
  function ctxHtml(s) {
    const c = UX.codeCtx(s.context);
    const G = UX.codeCtxGroups(c.rows), den = Math.max(1, c.max || c.used);
    const share = (r) => (r.pct == null ? r.tokens / den * 100 : r.pct);
    const w = (r) => Math.max(0, Math.min(100, share(r)));
    G.used.forEach((r, i) => { r.col = CTX_COL[i % CTX_COL.length]; });
    // 已用的分项一组，下面灰色的「自动压缩缓冲区 / 可用空间」一组，延后加载的（工具名单之类）写「—」
    const li = (r) => `<li${r.reserve || r.deferred ? ' class="g"' : ''}><span class="sw" style="--c:${r.reserve ? 'var(--line-2)' : r.deferred ? 'transparent' : r.col}"></span><span class="t">${esc(r.name)}</span><span class="n">${r.deferred ? '—' : esc(kTok1(r.tokens))}</span><span class="p">${r.deferred ? '—' : c.used || r.pct != null ? Math.round(share(r) * 10) / 10 + '%' : '—'}</span></li>`;
    const rows = G.used.length || G.rest.length ? G.used.map(li).join('') + (G.used.length && G.rest.length ? '<li class="cm-ctx-gap" aria-hidden="true"></li>' : '') + G.rest.map(li).join('') : '';
    // 横条：已用的分项按色排在左边，自动压缩缓冲区灰色贴最右，中间空着的就是可用空间
    const auto = G.rest.find((r) => r.reserve && /压缩|autocompact/i.test(r.name));
    const bar = (G.used.length ? G.used.map((r) => `<span style="width:${w(r)}%;background:${r.col}" title="${esc(r.name)} ${esc(kTok1(r.tokens))}"></span>`).join('') : `<span style="width:${c.pct || 0}%"></span>`)
      + (auto ? `<span class="rsv" style="width:${w(auto)}%" title="${esc(auto.name)} ${esc(kTok1(auto.tokens))}"></span>` : '');
    const amount = c.max > 0 ? `${kTok1(c.used)} / ${kTok1(c.max)}` : c.used ? kTok1(c.used) : '发送消息后显示';
    return `<div class="cm-ctx-h"><span><b>${c.pct == null ? '—' : c.pct + '%'}</b> 已使用</span><span class="s mono">${esc(amount)}</span></div>
      <div class="cm-ctx-bar" role="img" aria-label="上下文已使用 ${c.pct == null ? '未知' : c.pct + '%'}">${bar}</div>
      ${auto ? `<div class="cm-ctx-auto"><span>触及时自动压缩</span><span class="s">预留 ${esc(kTok1(auto.tokens))}</span></div>` : ''}
      ${rows ? `<ul class="cm-ctx-list">${rows}</ul>` : `<p class="cm-none">${c.why ? esc('分项拿不到：' + c.why) : '分项在发送消息后显示'}</p>`}
      ${ctxGroupsHtml(s, den)}
      ${c.at ? `<p class="cm-none">上次更新：${esc(ago(c.at))}。发送消息即可刷新。</p>` : ''}`;
  }
  // 卡片底部可展开的分组：MCP 工具（有 /context 明细就带每个的占用）、技能、系统工具（会话启动时 CLI 报的名单，只有名字没有占用）
  function ctxGroupsHtml(s, den) {
    const ctx = s.context || {}, init = s.init || {};
    const tools = Array.isArray(init.tools) ? init.tools.map(String) : [], skills = Array.isArray(init.skills) ? init.skills : [];
    const mcpNames = tools.filter((t) => /^mcp__/.test(t)), sysNames = tools.filter((t) => !/^mcp__/.test(t));
    const det = (k, title, n, body) => `<details class="cm-ctx-mcp" data-k="ctx-${k}"><summary>${esc(title)} · ${n} 个</summary>${body}</details>`;
    const names = (L) => `<ul class="cm-ctx-names">${L.map((x) => `<li title="${esc(x.title || x.name)}"><span class="t">${esc(x.name)}</span>${x.sub ? ` <small>${esc(x.sub)}</small>` : ''}</li>`).join('')}</ul>`;
    const hasTable = Array.isArray(ctx.mcpTools) && ctx.mcpTools.length;
    let h = mcpToolsHtml(ctx, den);
    if (!hasTable && mcpNames.length) h += det('mcp', 'MCP 工具', mcpNames.length, names(mcpNames.map((t) => ({ name: t.replace(/^mcp__.+?__/, ''), sub: (/^mcp__(.+?)__/.exec(t) || [])[1] || '', title: t }))));
    if (skills.length) h += det('skills', '技能', skills.length, names(skills.map((x) => ({ name: String((x && x.name) || x), title: (x && x.desc) || '' }))));
    if (sysNames.length) h += det('tools', '系统工具', sysNames.length, names(sysNames.map((t) => ({ name: t }))));
    return h;
  }
  // 每个 MCP 工具占多少上下文（Claude /context 的明细表）；MCP 工具那项有占用却没明细时说明原因
  function mcpToolsHtml(ctx, den) {
    const L = ctx && Array.isArray(ctx.mcpTools) ? ctx.mcpTools : null;
    if (!L || !L.length) {
      const has = ((ctx && ctx.breakdown) || []).some((r) => r.id === 'mcpTools' && r.tokens > 0);
      return has && ctx.mcpToolsReason ? `<p class="cm-none">MCP 工具明细：${esc(ctx.mcpToolsReason)}</p>` : '';
    }
    const li = (r) => {
      const srv = r.server || '', nm = r.tool ? r.tool.replace(/^mcp__.+?__/, '') : srv;
      return `<li title="${esc(r.tool || srv)}"><span class="sw" style="--c:transparent"></span><span class="t">${esc(nm)}${r.tool && srv ? ` <small>${esc(srv)}</small>` : ''}</span><span class="n">${esc(kTok1(r.tokens))}</span><span class="p">${Math.round(r.tokens / den * 1000) / 10}%</span></li>`;
    };
    return `<details class="cm-ctx-mcp" data-k="ctx-mcp"><summary>MCP 工具 · ${L.length} 个</summary><ul class="cm-ctx-list">${L.map(li).join('')}</ul></details>`;
  }
  function togglePanel(k) {
    if (!CM.id) return hint('开始会话后才有' + (k === 'act' ? '活动面板' : '侧面板'));
    const on = !panelOpen(k);
    setPanelOpen(k, on);
    if (k === 'side' && on) setPanelOpen('act', false); // 打开侧面板时，原来那栏活动面板收起来，不然会直接变成浮层盖住对话
    if (k === 'act' && on && isNarrow()) setPanelOpen('side', false);
    paintPanels();
    if (k === 'act' && on && panelOpen('side')) $id('cm-act')?.focus();
  }
  const actPop = () => { const c = $id('cm'); return Boolean(c && c.dataset.act === 'pop'); };
  // 侧面板宽度（左 / 右）或高度（上 / 下）：拖分隔条、键盘 ←→ / ↑↓、双击恢复默认
  const vert = () => ['top', 'bottom'].includes(sidePos());
  function sideLimit() {
    const c = $id('cm'), r = c ? c.getBoundingClientRect() : { width: innerWidth, height: innerHeight };
    return vert() ? [160, Math.max(160, r.height - 220)] : [320, Math.max(320, r.width - 380)];
  }
  function sizeSide(v) {
    const c = $id('cm'); if (!c) return;
    const key = vert() ? 'lp.codeSideH' : 'lp.codeSideW', [lo, hi] = sideLimit();
    if (v === null) put(key, '');
    else if (v !== undefined) put(key, String(Math.round(Math.max(lo, Math.min(hi, v)))));
    const n = Number(get(key, '')) || 0;
    c.style.setProperty(vert() ? '--cm-sh' : '--cm-sw', n ? Math.max(lo, Math.min(hi, n)) + 'px' : '');
    const h = $id('cm-rsz'); if (h) { const cur = $id('cm-side').getBoundingClientRect(); h.setAttribute('aria-orientation', vert() ? 'horizontal' : 'vertical'); h.setAttribute('aria-valuemin', lo); h.setAttribute('aria-valuemax', hi); h.setAttribute('aria-valuenow', Math.round(vert() ? cur.height : cur.width)); }
  }
  function sideCur() { const r = $id('cm-side').getBoundingClientRect(); return vert() ? r.height : r.width; }
  // 拖的方向：侧面板在右 / 下时往左 / 上拖变大
  const grow = () => (['right', 'bottom'].includes(sidePos()) ? -1 : 1);
  function dragSide(e) {
    if (e.button !== 0) return; e.preventDefault();
    const h = e.target, x0 = vert() ? e.clientY : e.clientX, w0 = sideCur();
    h.setPointerCapture(e.pointerId); document.body.classList.add('cm-dragging');
    const mv = (ev) => sizeSide(w0 + ((vert() ? ev.clientY : ev.clientX) - x0) * grow());
    const up = () => { h.removeEventListener('pointermove', mv); h.removeEventListener('pointerup', up); h.removeEventListener('pointercancel', up); document.body.classList.remove('cm-dragging'); };
    h.addEventListener('pointermove', mv); h.addEventListener('pointerup', up); h.addEventListener('pointercancel', up);
  }
  function keySide(e) {
    const d = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -1, ArrowDown: 1 }[e.key];
    if (e.key === 'Home' || e.key === 'End') { e.preventDefault(); const [lo, hi] = sideLimit(); return sizeSide((e.key === 'Home') === (grow() < 0) ? hi : lo); }
    if (!d || vert() !== (e.key === 'ArrowUp' || e.key === 'ArrowDown')) return;
    e.preventDefault(); sizeSide(sideCur() + d * grow() * (e.shiftKey ? 80 : 20));
  }
  addEventListener('resize', () => { if ($id('cm') && !$id('cm-side').hidden) sizeSide(); });

  // ---- 侧面板：标签栏 + 入口菜单（更改 / 文件 / 侧边对话 / 后台任务）----
  function openTab(id) {
    if (!CM.id) return hint('开始会话后才能打开侧面板的「' + (UX.CODE_PANEL.find((x) => x.id === id) || {}).name + '」');
    if (id === 'files' && !pCan('GET', '/flow/code/files')) return toast('这一步要到电脑上做', 'warn');
    if (id === 'side' && !pCan('POST', '/flow/code/side-chat')) return toast('这一步要到电脑上做', 'warn');
    if (!CM.tabs.includes(id)) CM.tabs.push(id);
    CM.tab = id; put('lp.codeTabs', JSON.stringify(CM.tabs)); put('lp.codeTab', id);
    if (isNarrow()) setPanelOpen('act', false);
    setPanelOpen('side', true); paintPanels();
  }
  function closeTab(id) {
    CM.tabs = CM.tabs.filter((x) => x !== id);
    if (CM.tab === id) CM.tab = CM.tabs[CM.tabs.length - 1] || '';
    put('lp.codeTabs', JSON.stringify(CM.tabs)); put('lp.codeTab', CM.tab); paintPanels();
  }
  function paintSide() {
    const side = $id('cm-side'); if (!side) return;
    const name = (id) => (UX.CODE_PANEL.find((x) => x.id === id) || {}).name || id;
    const tabs = `<div class="cm-side-tabs" role="tablist" aria-label="侧面板"><button type="button" class="lp-ib cm-panel-close" data-cm="side-toggle" title="收起侧面板" aria-label="收起侧面板">${I.x}</button>${CM.tabs.map((id) => `<span class="cm-tabw"><button type="button" class="cm-tab" role="tab" data-cm="tab" data-v="${id}" aria-selected="${CM.tab === id}">${PANEL_IC[id]}<span>${esc(name(id))}</span></button><button type="button" class="cm-tabx" data-cm="tab-x" data-v="${id}" aria-label="关掉「${esc(name(id))}」" title="关掉">${I.x}</button></span>`).join('')}
      <button type="button" class="lp-ib" data-cm="tab-new" title="在侧面板打开" aria-label="在侧面板打开" aria-haspopup="menu" aria-expanded="false">${I.plus}</button><span class="lp-grow"></span>${sideMax() ? `<button type="button" class="btn sm ghost cm-maxb" data-cm="side-max" aria-pressed="true" title="收回侧面板，恢复对话">${I.min}收回</button>` : `<button type="button" class="btn sm ghost cm-maxb" data-cm="side-max" aria-pressed="false" title="展宽侧面板（暂时收起对话）">${I.max}展宽</button>`}</div>`;
    const rsz = `<div class="cm-rsz" id="cm-rsz" role="separator" tabindex="0" aria-label="调整侧面板${vert() ? '高度' : '宽度'}" title="拖动调整${vert() ? '高度' : '宽度'}，双击恢复默认"></div>`;
    let body;
    if (!CM.tab) body = `<div class="cm-side-body"><p class="cm-none">点上面的 + 打开「更改」「文件」「侧边对话」或「后台任务」</p></div>`;
    else if (CM.tab === 'changes') body = `<div class="cm-side-body cm-sb">${changesTab()}</div>`;
    else if (CM.tab === 'files') body = `<div class="cm-side-body cm-sb cm-files" data-tree="${fpref().tree ? fpref().pos : 'off'}">${filesTab()}</div>`;
    else if (CM.tab === 'side') body = `<div class="cm-side-body cm-sb cm-sc">${sideTab()}</div>`;
    else body = `<div class="cm-side-body cm-sb">${bgTab()}</div>`;
    const prev = $id('cm-sc-in'), focusSc = prev && prev === document.activeElement;
    const ffSel = document.activeElement && document.activeElement.id === 'cm-ff' ? [document.activeElement.selectionStart, document.activeElement.selectionEnd] : null;
    // 「更改」运行中会反复重画：同一会话同一标签时保住往下滚到的位置
    const sbFor = CM.id + '|' + CM.tab, sb = CM.tab === 'changes' && side.dataset.sbFor === sbFor ? side.querySelector('.cm-side-body') : null, sbTop = sb ? sb.scrollTop : 0;
    setH(side, rsz + tabs + body, true);
    side.dataset.sbFor = sbFor;
    if (sbTop) { const nb = side.querySelector('.cm-side-body'); if (nb && nb !== sb) nb.scrollTop = sbTop; }
    sizeSide();
    const input = $id('cm-sc-in');
    if (input && input !== prev) {
      input.value = UX.draftGet('code-side:' + CM.id);
      if (focusSc) { input.focus({ preventScroll: true }); input.setSelectionRange(prev.selectionStart, prev.selectionEnd); }
    }
    if (ffSel) { const el = $id('cm-ff'); if (el && document.activeElement !== el) { el.focus({ preventScroll: true }); try { el.setSelectionRange(ffSel[0], ffSel[1]); } catch { /* 不让设就算了 */ } } }
    if (CM.tab === 'files') {
      mountFile();
      if (CM.files.path && !CM.files.timer && !CM.files.reading && CM.files.file && !side.hidden) readFile(false);
    }
    if (CM.tab === 'changes' && CM.view.want) afterView(); // 「在『更改』里看」：画好（改动读到）后滚到那个文件
    clocks();
  }
  // 更改（复用 ✅5 的补丁渲染）：整个会话 / 某一轮 / 未暂存；整轮撤销、按文件撤销
  const viewKey = (s, v) => [s.id, v.scope, v.turn, s.upd, s.turnsCount].join('|');
  // 同一会话、同一范围：运行中重新读时先留着上次的内容，不闪成「正在读取」（撤销只认刚读到的那份）
  const viewBase = (s, v) => [s.id, v.scope, v.turn].join('|');
  const restoreAttrs = (s) => `data-id="${esc(s.id)}" data-version="${CM.version}" data-upd="${esc(s.upd)}"`;
  function changesTab() {
    const s = S0(); if (!s) return CM.err ? NO_SESS : UX.skel('panel', '正在读取改动…');
    const V = CM.view, turns = (s.turns || []).filter((t) => (t.changedFiles || []).length);
    if (V.scope === 'turn' && !V.turn && turns.length) V.turn = String(turns[turns.length - 1].n);
    const key = viewKey(s, V);
    if (V.key !== key && (!V.key || !s.running || Date.now() - V.at > 3000)) loadView(key);
    const d = V.key === key || V.dataBase === viewBase(s, V) ? V.data : null, on = (v) => `aria-pressed="${V.scope === v}"`;
    const can = !CM.err && s.canRevert && !s.running && !s.dirMissing && V.key === key && !V.stale;
    const canRevTurn = can && pCan('POST', '/flow/code/revert', 'revert-turn');
    const undoN = undoCount(s.undo);
    const undoAtRaw = undoAtKey(s.undo);
    const undoAt = s.undo?.at ? (ago(s.undo.at) || time(s.undo.at)) : '';
    // 节点会话这一版不开安全撤回（找回会回 501），不露入口
    const showUndo = !CM.err && !s.node && s.canRevert !== false && !s.dirMissing && !s.terminalOpen && hasUndo(s.undo) && pCan('POST', '/flow/code/revert', 'rewind-undo');
    const undoBar = showUndo
      ? `<div class="notice cm-banner cm-undo-bar"><span>上次撤回前留了底${undoAt ? '（' + esc(undoAt) + '）' : ''}，只找回文件，不恢复对话记录。${s.running ? '先停止或等这一轮做完再找回。' : ''}</span> <button type="button" class="btn sm" data-cm="rewind-undo" ${restoreAttrs(s)} data-undo-at="${esc(undoAtRaw)}"${s.running ? ' disabled' : ''}>${I.back}找回上次撤回前的文件${undoN ? `（${undoN} 个）` : ''}</button></div>`
      : '';
    const bar = `<div class="cm-vbar"><span class="fl-seg" role="group" aria-label="看哪份改动"><button class="btn sm" data-cm="vscope" data-v="session" ${on('session')}>整个会话</button><button class="btn sm" data-cm="vscope" data-v="turn" ${on('turn')}${turns.length ? '' : ' disabled'}>某一轮</button><button class="btn sm" data-cm="vscope" data-v="work" ${on('work')} title="工作目录里还没提交的改动">未暂存</button></span>
      ${V.scope === 'turn' && turns.length ? `<select id="cm-vturn" aria-label="哪一轮">${turns.map((t) => `<option value="${t.n}"${String(t.n) === V.turn ? ' selected' : ''}>第 ${t.n} 轮 · ${t.changedFiles.length} 个文件</option>`).join('')}</select>${canRevTurn && d && d.canRevert ? `<button class="btn sm ghost cm-rev-turn" data-cm="revert-turn" ${restoreAttrs(s)} data-scope="turn" aria-label="撤销第 ${esc(V.turn)} 轮改动的全部文件" data-v="${esc(V.turn)}" title="把这一轮改的文件都退回这一轮开始前（会先确认）">${I.back}撤销这一轮</button>` : ''}` : ''}</div>${undoBar}`;
    if (V.err && V.key === key) return bar + `<p class="notice warn">没能读取改动。${esc(V.err)} <button type="button" class="btn sm" data-cm="view-retry">重新读取</button></p>`;
    if (!d) return bar + UX.skel('panel', '正在读取改动…');
    const L = d.fileList || [], c = typeof jvChange === 'function' ? jvChange(L) : { n: L.length, add: 0, del: 0 };
    const fileCan = can && d.canRevert && V.scope !== 'work' && pCan('POST', '/flow/code/revert', 'revert-file');
    const sum = `<p class="small muted">${V.scope === 'work' ? '工作目录里还没提交的改动' : V.scope === 'turn' ? `第 ${esc(V.turn)} 轮改的` : '这个会话改的'}：${c.n} 个文件 <span class="lp-add">+${c.add}</span> <span class="lp-del">−${c.del}</span>${d.previewCut ? ' · 太长，只显示了前一部分' : ''}</p>${d.hint || !d.isGit ? `<p class="cm-none">${esc(!d.isGit ? '这个会话能查看改动，不能一键恢复文件。' : d.hint)}</p>` : ''}`;
    const narrow = isNarrow();
    if (!L.length) {
      const whole = d.patch && typeof flDiffHtml === 'function' ? `<pre class="fl-diff lp-diff fl-wrap">${flDiffHtml(d.patch, '', { job: '', split: false })}</pre>` : '<p class="muted">没有改动。</p>';
      return bar + sum + whole;
    }
    // 按文件一张卡（借鉴 t3code P1-6）：收起的不画 diff；想跳过去的那个文件（CM.view.want）先展开
    const byFile = vfChunks(d.patch), fold = vfMap();
    if (V.want) for (const f of L) if (f.path === V.want || f.from === V.want) fold[f.path] = true;
    const pv = typeof flDiffPref === 'function' ? flDiffPref() : {}, wrap = narrow || (pv.wrap ? pv.wrap === 'wrap' : true);
    const anyOpen = L.some((f) => vfOpen(f));
    const allBtn = L.length > 1 ? `<button type="button" class="btn sm ghost cm-vf-all" data-cm="vfold-all" data-v="${anyOpen ? '' : '1'}">${anyOpen ? '全部收起' : '全部展开'}</button>` : '';
    const cards = L.map((f) => {
      const open = vfOpen(f), whose = V.scope === 'turn' ? '第 ' + esc(V.turn) + ' 轮' : '整个会话';
      const revAttrs = `data-cm="revert-file" data-v="${esc(f.path)}" data-turn="${V.scope === 'turn' ? esc(V.turn) : ''}" ${restoreAttrs(s)} data-scope="${V.scope}" aria-label="撤销${whose}对 ${esc(f.path)} 的改动"`;
      const revIcon = fileCan && !narrow ? `<button type="button" class="lp-ib cm-vf-revi" ${revAttrs} title="撤销这个文件${V.scope === 'turn' ? '在这一轮' : '在本会话'}的改动">${I.back}</button>` : '';
      const cnt = f.bin ? '<span class="muted">二进制</span>' : `<span class="mono cm-vf-cnt"><span class="lp-add">+${f.add || 0}</span> <span class="lp-del">−${f.del || 0}</span></span>`;
      const head = `<div class="cm-vf-head"><button type="button" class="cm-vf-sum" data-cm="vfold" data-v="${esc(f.path)}" aria-expanded="${open}" title="${esc((f.from ? f.from + ' → ' : '') + f.path)}"><b class="fl-st ${esc(f.st)}">${esc(f.st)}</b><span class="mono t">${esc(f.path)}</span>${cnt}${I.chev}</button>${revIcon}</div>`;
      let body = '';
      if (open) {
        const chunk = byFile.get(f.path) || (f.from && byFile.get(f.from)) || '';
        const diff = chunk && typeof flDiffHtml === 'function'
          ? `<pre class="fl-diff lp-diff ${wrap ? 'fl-wrap' : 'fl-nowrap'}" data-vf="${esc(f.path)}">${flDiffHtml(chunk, '', { job: '', split: false })}</pre>`
          : `<p class="cm-none">${f.bin ? '二进制文件，不显示行级差异' : d.previewCut ? '改动太长，这个文件没显示出来' : '这个文件没有可显示的文字差异'}</p>`;
        const revBtn = fileCan && narrow ? `<div class="cm-vf-acts"><button type="button" class="btn sm ghost cm-vf-rev" ${revAttrs}>${I.back}撤销</button></div>` : '';
        body = `<div class="cm-vf-body">${revBtn}${diff}</div>`;
      }
      return `<div class="cm-vf-card${open ? ' open' : ''}" data-f="${esc(f.path)}"${f.from ? ` data-from="${esc(f.from)}"` : ''}>${head}${body}</div>`;
    }).join('');
    return bar + (allBtn ? sum.replace('</p>', allBtn + '</p>') : sum) + `<div class="cm-vfiles${narrow ? ' cm-vfiles-narrow' : ''}">${cards}</div>`;
  }
  async function loadView(key) {
    const s = S0(), V = CM.view; if (!s) return;
    const base = viewBase(s, V);
    V.key = key; V.at = Date.now(); V.err = '';
    if (V.dataBase !== base) V.data = null; else V.stale = true;
    const seq = V.seq = (V.seq || 0) + 1;
    // 运行中会话一直在变：同一范围读回来的照样换上（比旧的新），只是不算「当前这份」，过 3 秒再读
    const mine = () => CM.view === V && V.seq === seq && V.key === key && S0() && viewBase(S0(), V) === base;
    const current = () => mine() && viewKey(S0(), V) === key;
    try {
      const d = await api('view?' + q({ id: s.id, scope: V.scope, turn: V.scope === 'turn' ? V.turn : '' }));
      if (!mine()) return;
      if (d?.scope !== V.scope || (V.scope === 'turn' && String(d.turn) !== V.turn) || !Array.isArray(d.fileList)) throw Error('收到的改动范围不符或清单不完整');
      V.data = d; V.dataBase = base; V.stale = !current();
    } catch (e) { if (current()) V.err = friendlyErr(e); }
    if (mine() && CM.tab === 'changes' && onCode()) paintSide();
  }
  function jumpDiff(p, turn) {
    if (turn) { CM.view.scope = 'turn'; CM.view.turn = String(turn); CM.view.key = ''; CM.view.data = null; }
    CM.view.want = p;
    openTab('changes');
  }
  // 更改标签画好后：想看的那个文件滚过去（画的时候已展开那张卡）
  const afterView = () => {
    const V = CM.view, p = V.want; if (!p || !V.data) return;
    const el = [...document.querySelectorAll('#cm-side [data-f]')].find((x) => x.dataset.f === p || x.dataset.from === p);
    if (el) { el.scrollIntoView({ block: 'start' }); V.want = ''; return; }
    // 定案 13（F6）：读到的已是最新一份、里面还是没有这个文件，就别一直挂着，清掉并轻提示一句
    const s = S0();
    if (s && V.key === viewKey(s, V) && !V.stale && !V.err && !(V.data.fileList || []).some((f) => f.path === p || f.from === p)) {
      V.want = ''; toast('这个文件已不在改动里');
    }
  };
  // ---- 「更改」按文件折叠（借鉴 t3code P1-6）----
  // 新文件、超过 400 行的、锁文件、二进制默认收起，其余展开（窄屏一律先收起，和原来一样）。
  // 你点过的按会话记在内存（CM.vfold[会话][路径]），按轮重读、切范围都不丢；后来新出现的文件照默认规则
  const VF_LOCK = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Cargo\.lock|composer\.lock|Gemfile\.lock|poetry\.lock|Pipfile\.lock|go\.sum)$/;
  const vfDefaultOpen = (f) => !isNarrow() && !f.bin && !/^[A?]/.test(f.st || '') && (f.add || 0) + (f.del || 0) <= 400 && !VF_LOCK.test(f.path);
  const vfMap = () => ((CM.vfold ||= {})[CM.id] ||= {});
  const vfOpen = (f) => { const m = vfMap(); return f.path in m ? m[f.path] : vfDefaultOpen(f); };
  // 补丁按文件切开，路径按 git 头还原（中文路径在头里是带引号的八进制），和 fileList 对得上；同一份补丁只切一次
  function vfChunks(patch) {
    const c = CM.vfChunks; if (c && c.patch === patch) return c.map;
    let map = new Map();
    if (typeof jvDiffRows === 'function') {
      for (const part of String(patch || '').split(/(?=^diff --git )/m)) {
        if (!part.trim()) continue;
        const f = jvDiffRows(part, typeof flGitPath === 'function' ? flGitPath : undefined, 12).files[0];
        if (f && f.file) map.set(f.file, (map.get(f.file) || '') + part);
      }
    } else if (UX.splitPatchByFile) map = UX.splitPatchByFile(patch);
    CM.vfChunks = { patch, map };
    return map;
  }
  function vfToggle(path) {
    const f = (CM.view.data?.fileList || []).find((x) => x.path === path); if (!f) return;
    vfMap()[path] = !vfOpen(f); paintSide();
  }
  function vfAll(open) {
    const m = vfMap(); for (const f of CM.view.data?.fileList || []) m[f.path] = open;
    paintSide();
  }
  // ---- 「更改」行批注（借鉴 orca P1-8 / t3code P2-9）----
  // 悬停某一行才出一个小 +；点了写一句（按住 Shift 再点同一段里另一行、或先选中几行，就批一段）。
  // 批注挂在输入框上方，随下一句一起发：「文件:行号 + 原来的行 + 批注」，行号按 @@ 换算成文件行号（只批删掉的行时用改动前的行号）。
  // 送达后才从输入框上方清掉（没发出去就还在）；可单条删。按会话存在本机（刷新窗口不丢）
  const VN_MAX = 20;
  const vnKey = (sid) => 'lp.vnotes.' + sid;
  function vnList(sid) {
    if (!sid) return [];
    const M = CM.vnotes ||= {};
    if (!M[sid]) {
      let v = [];
      try { v = JSON.parse(get(vnKey(sid), '[]')); } catch { /* 坏了就当没有 */ }
      M[sid] = Array.isArray(v) ? v.filter((n) => n && typeof n.id === 'string' && typeof n.file === 'string' && typeof n.text === 'string' && n.text) : [];
    }
    return M[sid];
  }
  function vnSave(sid, L) {
    (CM.vnotes ||= {})[sid] = L;
    if (L.length) put(vnKey(sid), JSON.stringify(L));
    else { try { localStorage.removeItem(vnKey(sid)); } catch { /* 存不了就只管这一次 */ } }
    paintSend();
  }
  const vnLines = (n) => n.line + (n.end && n.end !== n.line ? '-' + n.end : '');
  const vnLabel = (n) => n.file + ':' + vnLines(n);
  // 发给执行者的那段字：放在这一句前面
  function vnText(L) {
    return '我在改动里批注了下面几处，请一并处理：\n\n' + L.map((n, i) => {
      const code = String(n.code || '');
      let fence = '```'; while (code.includes(fence)) fence += '`';
      return `${i + 1}. ${vnLabel(n)}${n.del ? '（改动前的行号，这几行已删掉）' : ''}\n${fence}\n${code}\n${fence}\n批注：${n.text}`;
    }).join('\n\n');
  }
  // 送达后清掉发出去的那几条（发送途中新加的留着）；没送达就一条不动
  function vnDrop(sid, sent) { const ids = new Set(sent.map((n) => n.id)); vnSave(sid, vnList(sid).filter((n) => !ids.has(n.id))); }
  function vnDel(id) { const sid = CM.id; vnSave(sid, vnList(sid).filter((n) => n.id !== id)); $id('cm-input')?.focus?.(); }
  function vnGo(id) {
    const n = vnList(CM.id).find((x) => x.id === id); if (!n) return;
    if (CM.view.scope !== 'session') { CM.view.scope = 'session'; CM.view.key = ''; CM.view.data = null; }
    jumpDiff(n.file);
  }
  // 输入框上方那一排小标签：容器第一次要用时才插到输入框前面（不改输入区的骨架）
  function paintVNotes() {
    const t = $id('cm-input'); if (!t) return;
    const L = CM.id ? vnList(CM.id) : [];
    let el = $id('cm-vnotes');
    if (!el) {
      if (!L.length || !t.parentElement) return;
      el = document.createElement('div'); el.id = 'cm-vnotes'; el.className = 'cm-vnotes';
      el.setAttribute('role', 'group'); el.setAttribute('aria-label', '待发的改动批注，随下一句一起发');
      t.parentElement.insertBefore(el, t);
    }
    const base = (p) => String(p).split('/').pop();
    const h = L.map((n) => `<span class="cm-vn" title="${esc(vnLabel(n) + '\n' + n.text + '\n（随下一句一起发）')}"><button type="button" class="cm-vn-go" data-cm="vn-go" data-v="${esc(n.id)}" aria-label="批注 ${esc(vnLabel(n))}：${esc(n.text)}。点一下到「更改」里看"><span class="mono">${esc(base(n.file) + ':' + vnLines(n))}</span><span class="cm-vn-t">${esc(n.text)}</span></button><button type="button" class="cm-vn-x" data-cm="vn-x" data-v="${esc(n.id)}" aria-label="删掉批注 ${esc(vnLabel(n))}" title="删掉这条批注">${I.x}</button></span>`).join('');
    const was = el.dataset.h === undefined ? true : el.hidden;
    el.hidden = !L.length;
    if (el.dataset.h !== h) { el.dataset.h = h; el.innerHTML = h; } // guard:ok 自己比过内容，没变不写
    if (was !== el.hidden) toastLift(); // 批注排在输入框里、把输入框往上撑：正露着的提示条（C11 抬升）跟着再抬一次，不压批注
  }
  // 一个 diff 块解析一次：块 → { 路径, 行 }（侧面板重画换了块就重算）
  const vnPre = new WeakMap();
  function vnRows(pre) {
    let c = vnPre.get(pre);
    if (!c) {
      const d = CM.view.data, path = pre?.dataset?.vf;
      if (!d || !path || typeof flParse !== 'function') return null;
      const f = (d.fileList || []).find((x) => x.path === path), byFile = vfChunks(d.patch);
      const chunk = byFile.get(path) || (f?.from && byFile.get(f.from)) || '';
      if (!chunk) return null;
      c = { path, rows: flParse(chunk).rows }; vnPre.set(pre, c);
    }
    return c;
  }
  const vnRowIdx = (pre, row) => Array.prototype.indexOf.call(pre.children, row);
  function vnHide() { const b = $id('cm-vn-add'); if (b && !b.hidden) b.hidden = true; }
  function vnHover(row) {
    if (!onCode() || CM.tab !== 'changes' || !CM.id) return vnHide();
    const pre = row.parentElement, c = vnRows(pre); if (!c) return vnHide();
    const i = vnRowIdx(pre, row), r = c.rows[i];
    if (!r || !['add', 'del', 'ctx'].includes(r.c)) return vnHide();
    let b = $id('cm-vn-add');
    if (!b) {
      b = document.createElement('button'); b.type = 'button'; b.id = 'cm-vn-add'; b.className = 'cm-vn-add'; b.dataset.cm = 'vn-add';
      b.setAttribute('aria-label', '给这一行写批注');
      b.title = '写批注，随你下一句一起发给它（按住 Shift 再点另一行连成一段，或先选中几行）';
      b.innerHTML = I.plus; // guard:ok 新建按钮只写一次图标
      b.addEventListener('mousedown', (e) => e.preventDefault()); // 点 + 时不丢掉选中的几行
      document.body.append(b);
    }
    CM.vnHover = { pre, i };
    const rr = row.getClientRects()[0] || row.getBoundingClientRect(), pr = pre.getBoundingClientRect();
    b.style.left = Math.max(rr.left, pr.left) + 2 + 'px';
    b.style.top = rr.top + Math.max(0, (Math.min(rr.height, 22) - 16) / 2) + 'px';
    b.hidden = false;
  }
  function vnStart(shift) {
    const H = CM.vnHover, s = S0(); vnHide();
    if (!H || !s || !H.pre.isConnected) return;
    const c = vnRows(H.pre); if (!c || typeof jvRange !== 'function') return;
    let a = H.i, z = H.i;
    // 先选中了同一块里的几行、点的那行也在里面：批这一段
    const sel = typeof getSelection === 'function' ? getSelection() : null;
    const rowOf = (nd) => { const el = (nd && nd.nodeType === 1 ? nd : nd?.parentElement)?.closest?.('pre.fl-diff > span'); return el && el.parentElement === H.pre ? vnRowIdx(H.pre, el) : -1; };
    const x = sel && !sel.isCollapsed ? rowOf(sel.anchorNode) : -1, y = sel && !sel.isCollapsed ? rowOf(sel.focusNode) : -1;
    if (x >= 0 && y >= 0 && x !== y && H.i >= Math.min(x, y) && H.i <= Math.max(x, y)) { a = Math.min(x, y); z = Math.max(x, y); }
    else if (shift && CM.vnAnchor && CM.vnAnchor.pre === H.pre) a = CM.vnAnchor.i;
    CM.vnAnchor = { pre: H.pre, i: H.i };
    // 块已经换了（运行中重画）就不批，免得行号对不上
    const lo = Math.min(a, z), hi = Math.max(a, z);
    // 比对前统一换行：CRLF 文件的行尾 \r 写进 innerHTML 后浏览器会换成 \n，不统一就每行都对不上
    const same = (el, raw) => (el?.textContent ?? '').replace(/\r\n?/g, '\n') === String(raw ?? '').replace(/\r\n?/g, '\n');
    if (!same(H.pre.children[lo], c.rows[lo]?.raw) || !same(H.pre.children[hi], c.rows[hi]?.raw)) return toast('改动刚更新了，再点一次', 'warn');
    const pick = jvRange(c.rows, lo, hi);
    if (pick.error) return toast(pick.error, 'warn');
    const n = { sid: s.id, file: c.path, line: pick.line, end: pick.end, del: Boolean(pick.del), code: pick.code };
    vnOpen(n, H.pre.children[hi]);
  }
  const vnSame = (a, b) => a.file === b.file && a.line === b.line && (a.end || a.line) === (b.end || b.line) && Boolean(a.del) === Boolean(b.del);
  const vnDraftKey = (n) => [n.sid, n.file, n.line, n.end, n.del ? 1 : 0].join('|');
  function vnOpen(n, anchor) {
    let p = $id('cm-vn-pop');
    if (!p) {
      p = document.createElement('div'); p.id = 'cm-vn-pop'; p.className = 'cm-vn-pop';
      p.setAttribute('role', 'dialog');
      // 键在这里先接住：Esc 只收起这个小框（不停这一轮），Ctrl / ⌘+Enter 加上
      p.addEventListener('keydown', (e) => {
        if (e.isComposing || e.keyCode === 229) return;
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); vnClose(); return; }
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); e.stopPropagation(); vnCommit(); }
      });
      p.addEventListener('input', (e) => { if (CM.vnEdit && e.target.id === 'cm-vn-in') (CM.vnDrafts ||= {})[vnDraftKey(CM.vnEdit)] = e.target.value; });
      document.body.append(p);
    }
    const had = vnList(n.sid).find((x) => vnSame(x, n));
    const mod = /Mac|iP/.test(navigator.platform || '') ? '⌘' : 'Ctrl';
    CM.vnEdit = n;
    p.setAttribute('aria-label', '给 ' + vnLabel(n) + ' 写批注');
    p.innerHTML = `<div class="cm-vn-ph"><span class="mono">${esc(vnLabel(n))}</span>${n.del ? '<span class="muted">（已删掉的行）</span>' : ''}</div>` // guard:ok 每次打开批注框按这一行重建一次
      + `<textarea id="cm-vn-in" rows="3" maxlength="2000" aria-label="批注" placeholder="想让它这里怎么改？"></textarea>`
      + `<div class="cm-vn-acts"><span class="small muted">${mod}+Enter 加上 · 随下一句一起发</span><span class="lp-grow"></span><button type="button" class="btn sm ghost" data-cm="vn-cancel">取消</button><button type="button" class="btn sm primary" data-cm="vn-ok">${had ? '改好' : '加上'}</button></div>`;
    const ta = $id('cm-vn-in');
    ta.value = (CM.vnDrafts || {})[vnDraftKey(n)] ?? (had ? had.text : '');
    p.hidden = false;
    const r = anchor.getBoundingClientRect(), w = Math.min(320, innerWidth - 16), h = p.offsetHeight || 150;
    p.style.width = w + 'px';
    p.style.left = Math.max(8, Math.min(r.left + 16, innerWidth - w - 8)) + 'px';
    p.style.top = (r.bottom + 6 + h > innerHeight - 8 ? Math.max(8, r.top - h - 6) : r.bottom + 6) + 'px';
    ta.focus({ preventScroll: true }); ta.setSelectionRange(ta.value.length, ta.value.length);
  }
  // 收起：写了一半的留着，下次点同一处接着写
  function vnClose() {
    const p = $id('cm-vn-pop'); if (!p || p.hidden) return;
    p.hidden = true; CM.vnEdit = null;
  }
  function vnCommit() {
    const n = CM.vnEdit, ta = $id('cm-vn-in'); if (!n || !ta) return vnClose();
    const text = ta.value.trim().slice(0, 2000);
    delete (CM.vnDrafts || {})[vnDraftKey(n)];
    vnClose(); CM.vnAnchor = null;
    if (n.sid !== CM.id) return;
    const rest = vnList(n.sid).filter((x) => !vnSame(x, n));
    if (!text) return vnSave(n.sid, rest); // 改成空 = 删掉这条
    if (rest.length >= VN_MAX) return toast('批注最多 ' + VN_MAX + ' 条，先发出去或删几条', 'warn');
    const old = vnList(n.sid).find((x) => vnSame(x, n));
    const it = { id: old?.id || Date.now().toString(36) + Math.random().toString(36).slice(2, 6), file: n.file, line: n.line, end: n.end, del: n.del, code: n.code, text };
    vnSave(n.sid, old ? vnList(n.sid).map((x) => (x === old ? it : x)) : [...rest, it]);
    try { getSelection()?.removeAllRanges?.(); } catch { /* 没有选区 */ }
  }
  document.addEventListener('mouseover', (e) => {
    const t = e.target; if (t.closest?.('#cm-vn-add')) return;
    const row = t.closest?.('#cm-side .cm-vf-body pre.fl-diff > span');
    if (row) vnHover(row); else vnHide();
  });
  document.addEventListener('scroll', vnHide, true);
  // 点小框外面：收起（写的留着）
  document.addEventListener('mousedown', (e) => { if (CM.vnEdit && !e.target.closest?.('#cm-vn-pop, #cm-vn-add')) vnClose(); }, true);
  // 文件预览（截图 4）：面包屑、预览 / 源码切换、右侧整个工作目录的文件树（筛选），文件改了自动刷新
  function filesTab() {
    const s = S0(); if (!s) return CM.err ? NO_SESS : UX.skel('list', '正在读取文件…');
    const F = CM.files, key = s.id + '|' + (s.turnsCount || 0) + '|' + (s.running ? 'r' : '');
    if (F.key !== key) loadFiles(key);
    const all = F.list || [], qx = F.q.trim(), shown = UX.fileFilter(all, qx), changed = new Set(F.changed || []);
    let tree;
    if (F.err) tree = `<p class="notice warn">文件清单没读到。${esc(F.err)} <button type="button" class="btn sm" data-cm="files-retry">重试</button></p>`;
    else if (!F.list) tree = UX.skel('list', '正在读取文件列表…');
    else if (!shown.length) tree = `<p class="lp-none">${all.length ? '没有对得上的文件' : '这个目录是空的'}</p>`;
    else if (qx) tree = shown.slice(0, 300).map((f) => fileRow(f, f.path, 0, changed)).join('');
    else {
      const shut = (dir) => F.fold.has(dir);
      tree = UX.fileTree(shown).filter((r) => !r.up.some(shut)).slice(0, 1500).map((r) => (r.file ? fileRow(r.file, r.label, r.depth, changed)
        : `<button type="button" class="lp-td" data-cm="f-dir" data-v="${esc(r.dir)}" aria-expanded="${!shut(r.dir)}" style="--d:${r.depth}">${I.right}<span class="mono t">${esc(r.label)}</span><span class="mono m">${r.n}</span></button>`)).join('');
    }
    const p = F.path, f = F.file, can = /\.(md|markdown|html?|svg)$/i.test(p) ? 'both' : 'one', mode = F.mode[p] || 'view';
    const crumbs = p ? p.split('/').map((x, i, a) => `<span${i === a.length - 1 ? ' class="cur"' : ''}>${esc(x)}</span>`).join('<span class="sep">/</span>') : '';
    const FP = fpref(), btn = (k, ic, label, extra = '') => `<button type="button" class="lp-ib" data-cm="${k}" title="${esc(label)}" aria-label="${esc(label)}" ${extra}>${ic}</button>`;
    const head = `<div class="cm-pvbar"><nav class="cm-crumb mono" aria-label="位置">${crumbs || '<span class="muted">没选文件</span>'}</nav><span class="lp-grow"></span>`
      + (p && can === 'both' ? `<span class="cm-seg" role="group" aria-label="怎么看">${btn('pv-mode', I.eye, '预览', `data-v="view" aria-pressed="${mode === 'view'}"`)}${btn('pv-mode', I.code, '源码', `data-v="code" aria-pressed="${mode === 'code'}"`)}</span>` : '')
      + (p && changed.has(p) ? `<button type="button" class="btn sm ghost" data-cm="vjump" data-v="${esc(p)}">看改动</button>` : '')
      + (p ? btn('f-copy', I.dup, '复制文件内容') : '') + '<span class="cm-vsep" aria-hidden="true"></span>'
      + btn('f-foldall', I.fold, '折叠所有文件夹') + btn('f-tree', I.tree, (FP.tree ? '隐藏' : '显示') + '文件树 Ctrl+Shift+Y', `aria-pressed="${FP.tree}"`)
      + btn('f-more', I.dots, '更多', 'aria-haspopup="menu" aria-expanded="false"') + '</div>';
    return `<div class="cm-pvwrap">${head}<div class="cm-pv" id="cm-pv" data-path="${esc(p)}">${p ? (f ? '' : UX.skel('lines', '正在读取文件…')) : `<p class="lp-none">${fpref().tree ? '在文件树里选一个文件' : '打开文件树后选一个文件'}</p>`}</div></div>
      <div class="cm-tree"><input type="search" id="cm-ff" class="lp-ff" value="${esc(F.q)}" placeholder="筛选文件…" aria-label="筛选文件：空格分开多个词" autocomplete="off" spellcheck="false">
      <div class="lp-files tree cm-ftree" id="cm-ftree">${tree}</div>${F.truncated ? `<p class="cm-none">文件太多，只列了前 ${all.length} 个</p>` : ''}</div>`;
  }
  const fileRow = (f, label, depth, changed) => `<button type="button" class="lp-file cm-fr${CM.files.path === f.path ? ' on' : ''}" data-cm="f-open" data-v="${esc(f.path)}" style="--d:${depth}" title="${esc(f.path)}"><span class="mono">${esc(label)}</span>${changed.has(f.path) ? '<span class="cm-dotc" title="本会话改过" aria-label="本会话改过"></span>' : ''}</button>`;
  async function loadFiles(key) {
    const s = S0(), F = CM.files; if (!s) return;
    F.key = key; F.err = '';
    const seq = F.seq = (F.seq || 0) + 1;
    const current = () => CM.files === F && F.seq === seq && F.key === key && CM.id === s.id;
    try {
      const r = await api('files?' + q({ id: s.id, limit: 3000 }));
      if (!current()) return;
      if (!Array.isArray(r?.files)) throw Error('文件列表不完整');
      F.list = r.files; F.changed = r.changedPaths || []; F.truncated = r.truncated;
    } catch (e) { if (current()) F.err = friendlyErr(e); }
    if (current() && CM.tab === 'files' && onCode()) paintSide();
  }
  const cmPvHtml = UX.createHtmlPreview ? UX.createHtmlPreview() : null;
  async function openFile(p) {
    cmPvHtml?.stop();
    const F = CM.files; F.path = p; F.file = null; F.sha = '';
    if (CM.tab !== 'files') openTab('files'); else paintSide();
    await readFile(true);
  }
  async function readFile(first) {
    const F = CM.files, s = S0(), p = F.path; if (!s || !p) return;
    clearTimeout(F.timer); F.timer = 0;
    const seq = F.reading = (F.readSeq || 0) + 1; F.readSeq = seq;
    const current = () => CM.files === F && CM.id === s.id && F.path === p && F.readSeq === seq;
    try {
      const r = await api('file?' + q({ id: s.id, path: p, since: first ? '' : F.sha }));
      if (!current()) return;
      if (r?.path !== p || (!r.same && !r.kind)) throw Error('收到的文件与所选文件不符，请重试。');
      if (!r.same) { F.file = r; F.sha = r.sha256 || ''; }
    } catch (e) {
      if (!current()) return;
      F.file = { kind: 'err', text: friendlyErr(e) }; F.sha = '';
    } finally { if (current()) F.reading = 0; }
    if (current() && CM.tab === 'files' && onCode() && !$id('cm-side')?.hidden) {
      mountFile();
      F.timer = setTimeout(() => {
        F.timer = 0;
        if (current() && CM.tab === 'files' && onCode() && !document.hidden && !$id('cm-side')?.hidden) readFile(false);
      }, 2000);
    }
  }
  function mountFile() {
    const box = $id('cm-pv'), F = CM.files, f = F.file; if (!box || !f) return;
    const p = F.path, mode = /\.(md|markdown|html?|svg)$/i.test(p) ? F.mode[p] || 'view' : 'code', tag = (f.sha256 || f.text || '').slice(0, 64) + mode;
    if (box.dataset.at === tag) return;
    box.dataset.at = tag;
    if (f.kind === 'err') { cmPvHtml?.stop(box); box.innerHTML = `<p class="notice warn">${esc(f.text)}</p>`; return; }
    if (f.kind === 'image') { cmPvHtml?.stop(box); box.innerHTML = `<img class="cm-pvimg" src="data:${esc(f.mime)};base64,${f.base64}" alt="${esc(p)}">`; return; }
    if (f.kind !== 'text') { cmPvHtml?.stop(box); box.innerHTML = `<p class="lp-none">二进制文件（${esc(f.mime || '')}，${Math.round((f.size || 0) / 1024)} KB），不预览</p>`; return; }
    if (mode === 'view' && /\.(md|markdown)$/i.test(p)) { cmPvHtml?.stop(box); box.innerHTML = `<div class="lp-md cm-pvmd">${md(f.text)}</div>`; return; }
    if (mode === 'view' && /\.html?$/i.test(p) && cmPvHtml) {
      const sid = S0()?.id || CM.id || '';
      cmPvHtml.render(box, { kind: 'code', id: sid, scopeId: CM.id || sid, path: p, text: f.text || '', sha: f.sha256 || '', title: p, frameClass: 'cm-pvframe', panel: $id('cm-side') });
      return;
    }
    if (mode === 'view' && /\.svg$/i.test(p)) {
      cmPvHtml?.stop(box);
      const fr = document.createElement('iframe'); fr.className = 'cm-pvframe'; fr.setAttribute('sandbox', ''); fr.title = p; fr.srcdoc = f.text;
      box.replaceChildren(fr); return;
    }
    cmPvHtml?.stop(box);
    const lines = String(f.text).split('\n'), FP = fpref(), sw = /\.(css|scss|sass|less|html?|svg|vue|jsx?|tsx?)$/i.test(p);
    box.innerHTML = `<pre class="cm-code mono ${FP.wrap ? 'wrap' : 'nowrap'}" style="tab-size:${FP.tab}">${lines.map((l, i) => `<span class="l"><span class="ln">${i + 1}</span><span class="c">${swatch(typeof jvHl === 'function' ? jvHl(l, p) : esc(l), sw) || ' '}</span></span>`).join('')}</pre>`;
  }
  // 侧边对话：带当前会话最近内容只读问答，不写进主会话、不改文件
  function sideTab() {
    const s = S0(); if (!s) return CM.err ? NO_SESS : UX.skel('chat', '正在读取侧边对话…');
    const L = CM.side[s.id] || [], ref = CM.sideMsgN ? (s.msgs || []).find((m) => m.n === CM.sideMsgN) : null;
    const canSide = pCan('POST', '/flow/code/side-chat');
    return `<p class="cm-none">只读问答：带着这个会话最近的内容回答，不写进会话、不改文件。</p>
      <div class="cm-sc-list" aria-live="polite">${L.map((x) => `<div class="lp-ask"><div class="lp-md">${esc(x.q)}</div></div>${x.busy ? '<div class="lp-status"><span class="lp-spin" aria-hidden="true"></span><span class="t">在想…</span></div>' : x.err ? `<div class="lp-sysline err">${esc(x.err)}</div>` : `<div class="lp-answer lp-md">${md(x.a)}<div class="lp-foot muted">${esc(UX.modelName(x.model || ''))}${x.cost ? ' · ' + esc(UX.usd(x.cost)) : ''}</div></div>`}`).join('') || '<p class="lp-none">问点什么：比如「刚才那个报错是什么意思」</p>'}</div>
      ${ref ? `<div class="cm-sc-ref"><span class="t">带着这条回复：${esc(String(ref.text || '').slice(0, 60))}</span><button type="button" class="lp-ib" data-cm="sc-unref" aria-label="不带了" title="不带了">${I.x}</button></div>` : ''}
      ${canSide ? `<form class="cm-sc-f" data-cm-form="side" data-id="${esc(s.id)}"><input id="cm-sc-in" type="text" placeholder="问一句（Enter 发送）" aria-label="侧边对话" autocomplete="off"><button type="submit" class="btn sm">问</button></form>` : '<p class="lp-phone-block">这一步要到电脑上做</p>'}`;
  }
  async function sideAsk(value, fromInput = false) {
    const s = S0(), text = value.trim(); if (!s || !text) return;
    const L = (CM.side[s.id] ||= []), it = { q: text, busy: true }, key = 'code-side:' + s.id;
    const input = () => CM.id === s.id && onCode() && $id('cm-sc-in');
    // 侧边输入先留在原处，收到答案才清。用 /btw 提问时不覆盖栏里已有的草稿。
    const field = input(), ownDraft = fromInput || !(field?.value || UX.draftGet(key));
    if (ownDraft) {
      UX.draftPut(key, value);
      if (field) field.value = value;
    }
    if ([...text].length > 1000) return toast('侧边提问最多 1000 字，请精简或分几次问。', 'warn');
    if (L.some(x => x.busy && x.q === text)) return toast('这一句正在等回答，无需重复发送。', 'warn');
    L.push(it); const msgN = CM.sideMsgN || undefined;
    paintSide();
    try {
      const r = await api('side-chat', { id: s.id, q: text, ...(msgN && { msgN }) });
      if (typeof r?.answer !== 'string' || !r.answer.trim()) throw Error('没收到回答，请再试一次。');
      Object.assign(it, { a: r.answer, model: r.model, cost: r.cost });
      const current = input();
      if (CM.id === s.id && CM.sideMsgN === msgN) CM.sideMsgN = 0;
      if (ownDraft && UX.draftGet(key) === value && (!current || current.value === value)) {
        UX.draftPut(key, '');
        if (current) current.value = '';
      }
    } catch (e) { it.err = e.status === 409 ? '轻量模型没开（设置里打开后才有侧边对话）' : e.status === 429 ? '问得太快了，等一分钟再问' : friendlyErr(e); }
    it.busy = false;
    if (CM.side[s.id].length > 30) CM.side[s.id].shift();
    if (onCode() && CM.tab === 'side' && CM.id === s.id) paintSide();
  }
  function bgTab() {
    const s = S0(); if (!s) return CM.err ? NO_SESS : UX.skel(2, '正在读取后台任务…');
    const L = s.backgroundTasks || [];
    if (!L.length) return '<div class="lp-wsempty"><b>没有后台任务</b><p class="muted">这个会话现在没有在跑的一轮，也没有开着的终端窗口。会话里起的后台命令拿不到，不列。</p></div>';
    return `<div class="lp-bg">${L.map((x) => `<div class="lp-bgrow"><span class="lp-dot run"></span><span class="t">${esc(x.label || (x.kind === 'terminal' ? '终端窗口' : '这一轮'))}</span><span class="m">${x.kind === 'terminal' ? '终端' : '这一轮'}</span>${x.startedAt ? `<span class="cm-clock mono" data-t0="${x.startedAt}"></span>` : ''}</div>`).join('')}</div>`;
  }

  // ---- 菜单（环境 / 模型 / 权限）----
  async function openMenu(b) {
    if (!b) return;
    const m = $id('cm-pkm'), v = b.dataset.v, qTool = v === 'quota' ? b.dataset.tool || '' : ''; // qTool：状态栏点的是哪一家
    if (CM.menu === v && !m.hidden && (v !== 'quota' || CM.qTool === qTool)) return closeMenu();
    if (v === 'env' && CM.id) return hint('会话开了以后不能换运行位置：要换就新开一个会话（Ctrl+N）');
    if (v === 'perm' && inPhone() && S0()?.running) return hint('这一轮结束再换');
    closeMenu(); CM.menu = v; CM.qTool = qTool; CM.anchor = b; b.setAttribute('aria-expanded', 'true');
    if (!CM.caps && ready()) loadCaps();
    renderMenu(true);
    // Claude 的 CLI 不报模型清单（/flow/models 给空）：用和主控对话同一份 FC_MODELS，强度按 claude --effort 支持的几档
    if (v === 'model' && !CM.models.claude) CM.models.claude = UX.claudeModels(typeof FC_MODELS === 'object' ? FC_MODELS : []);
    if (v === 'model') for (const x of EXECS) if (!CM.models[x.id] || CM.models[x.id] === 'failed') loadModels(x.id);
  }
  async function loadModels(id) {
    const models = CM.models;
    if (!id || typeof modelList !== 'function' || models[id] === 'loading') return;
    models[id] = 'loading';
    try { models[id] = await modelList(id, { strict: true }); }
    catch { models[id] = 'failed'; }
    if (CM.models === models && CM.menu === 'model' && CM.fam === id && onCode()) renderSub();
  }
  const barHeight = () => {
    const root = document.documentElement;
    return root.classList.contains('has-tbar') ? parseFloat(getComputedStyle(root).getPropertyValue('--tbh')) || 0 : 0;
  };
  function fillMenu(m, h, label, focus, keep = false) {
    const active = document.activeElement, old = m.contains(active) && active.dataset;
    setH(m, h, keep); m.setAttribute('aria-label', label); m.hidden = false; // keep：上下文卡重画时保住展开的分组
    if (focus) m.querySelector('[aria-checked="true"]:not([aria-disabled="true"]), .lp-mi:not([aria-disabled="true"]), .cm-ctx-card summary')?.focus({ preventScroll: true });
    else if (old && !m.contains(active)) {
      const same = [...m.querySelectorAll('[data-cm]')].find((b) => b.dataset.cm === old.cm && b.dataset.v === old.v && b.dataset.ex === old.ex);
      (same || m.querySelector('.lp-mi:not([aria-disabled="true"])'))?.focus({ preventScroll: true });
    }
  }
  function fitMenu(m, r, width, second) {
    const bar = barHeight(), topMin = bar + 8, full = Math.max(1, innerHeight - topMin - 8), maxW = Math.max(1, innerWidth - 16);
    m.style.minWidth = Math.min(width, maxW) + 'px'; m.style.maxWidth = maxW + 'px';
    const at = second ? UX.subPlace(r.left, r.right, r.top, m.offsetWidth, m.scrollHeight, innerWidth, innerHeight, bar)
      : UX.menuPlace(r.top, r.bottom, innerHeight, m.scrollHeight, bar);
    m.style.maxHeight = Math.min(full, at.maxH) + 'px';
    m.style.left = Math.max(8, Math.min(at.left ?? r.left, innerWidth - m.offsetWidth - 8)) + 'px';
    m.style.top = Math.max(topMin, Math.min(at.top, innerHeight - m.offsetHeight - 8)) + 'px';
  }
  function renderMenu(focus = false) {
    const m = $id('cm-pkm'), b = CM.anchor, v = CM.menu; if (!m || !b || !v) return;
    const item = (kind, id, name, desc, cur, dis, extra = '') => `<button type="button" class="lp-mi" role="menuitemradio" data-cm="${kind}" data-v="${esc(id)}"${extra} aria-checked="${cur}"${dis ? ' aria-disabled="true"' : ''}><span class="lp-mi-t">${esc(name)}${desc ? `<small>${esc(desc)}</small>` : ''}</span>${cur ? I.check : ''}</button>`;
    const s = S0();
    let h = '';
    if (v === 'env') {
      const phone = inPhone();
      const envList = phone ? envs().filter((r) => r.id === 'local') : envs();
      h = '<div class="cm-mh">环境</div>' + envList.map((r) => item('env', r.id, r.name, r.why || r.sub, r.id === CM.env, !r.on && !r.hint)).join('');
      const ps = phone ? phoneDirEntries(CM.exec) : projects(CM.env);
      h += '<div class="cm-sep"></div><div class="cm-mh">文件夹</div>' + (ps.length ? ps.map((p) => {
        if (phone && p.usable === false) {
          const extra = ` data-dir-blocked="1" data-why="${esc(p.why)}" title="${esc(p.v + '\n' + p.why)}"`;
          return item('dir', p.v, p.name, p.why, false, true, extra);
        }
        return item('dir', p.v, p.name, p.v, norm(p.v) === norm(CM.dir));
      }).join('')
        : `<p class="cm-none">${phone ? '还没有在电脑上用过的文件夹，请先到电脑上允许一次' : CM.env === 'local' ? '本机还没有登记项目文件夹' : '这台节点还没有登记项目'}</p>`);
      if (CM.env === 'local' && !phone) {
        const other = CM.dir && !ps.some((p) => norm(p.v) === norm(CM.dir));
        if (other) h += item('dir', CM.dir, base(CM.dir), CM.dir, true);
        if (pCan('POST', '/api/local-node')) {
          h += `<button type="button" class="lp-mi" role="menuitem" data-cm="pick-dir">${I.folder}<span class="lp-mi-t">选别的文件夹…<small>系统、账号和配置目录不能用</small></span></button>`;
          if (window.lpGithub) h += lpGithub.menuItem('data-cm="gh-connect"'); // 连接 GitHub：克隆授权仓库，完成后设成当前文件夹（loop-github.js）
        }
      }
    } else if (v === 'model') {
      if (isNarrow() && CM.fam) return renderSub(focus);
      // 两层（12-08 用户定）：这一层只列三家，当前用哪家打勾；点或悬停展开第二层选模型和强度。会话开了以后不能换家
      h = EXECS.map((x) => {
        const cap = CM.caps && (CM.caps.executors || []).find((e) => e.id === x.id), off = CM.caps && !cap?.available, lock = s && s.executor !== x.id;
        const why = lock ? '会话开了以后不能换家，换就新开会话' : off ? cap?.unavailableReason || '没装或用不了' : CM.exec === x.id ? UX.codeModelLabel(x.name, CM.model, CM.effort) : '';
        return `<button type="button" class="lp-mi cm-fam" role="menuitem" data-cm="fam" data-v="${x.id}" aria-haspopup="menu" aria-expanded="${!isNarrow() && CM.fam === x.id}"${lock || off ? ' aria-disabled="true"' : ''}><span class="lp-mi-t">${esc(x.name)}<small>${esc(why)}</small></span>${CM.exec === x.id ? I.check : ''}<span class="cm-more" aria-hidden="true">›</span></button>`;
      }).join('') + '<p class="cm-none">按量 API 请在「AI 账号」连接 OpenCode，再到 Flow 派单。</p>';
    } else if (v === 'quota') {
      h = quotaMenu();
    } else if (v === 'ctx') {
      h = ctxMenu();
    } else {
      const phone = inPhone();
      const basePerm = s ? s.permMode : 'ask';
      h = PERMS.map((x) => {
        const c = UX.codePermCap(CM.caps, CM.exec, x.id);
        const wider = phone && c.ok && UX.codePermWider && UX.codePermWider(x.id, basePerm);
        const desc = !c.ok ? c.why : wider ? '往宽切需到电脑上做 · ' + x.desc : x.desc;
        const extra = (c.ok ? '' : ` title="${esc(c.why)}"`) + (wider ? ' data-perm-wider="1"' : '');
        return item('perm', x.id, x.name, desc, x.id === CM.perm, !c.ok, extra);
      }).join('')
        + '<p class="cm-none">不提供「全部放开」（跳过所有检查）</p>';
    }
    fillMenu(m, h, v === 'ctx' ? '上下文用量' : b.title, focus, v === 'ctx');
    const fallback = v === 'env' && !CM.id ? $id('cm-env-pick') || $id('cm-pk-env')
      : v === 'quota' && CM.qTool ? document.querySelector(`#cm-qbar [data-tool="${CM.qTool}"]`) : $id('cm-pk-' + v); // 状态栏重画过：贴到新的那一格
    const anchor = b.isConnected === false ? fallback || b : b;
    if (anchor !== b) CM.anchor = anchor;
    const r = anchor.getBoundingClientRect();
    fitMenu(m, r, v === 'ctx' ? 340 : Math.max(260, r.width), false);
    if (isNarrow()) {
      const m2 = $id('cm-pkm2');
      if (m2) m2.hidden = true;
    } else if (CM.fam) renderSub();
  }
  function famDisabled(id) {
    const s = S0();
    if (s && s.executor !== id) return true;
    const cap = CM.caps && (CM.caps.executors || []).find((e) => e.id === id);
    return Boolean(CM.caps && !cap?.available);
  }
  // 第二层：某一家的模型 + 思考强度；宽屏贴在第一层那一行的右边（放不下就放左边），窄屏整块替换第一层并带「‹ 返回」不遮挡
  function renderSub(focus = false) {
    const m = $id('cm-pkm'), m2 = $id('cm-pkm2');
    if (isNarrow()) {
      if (m2) m2.hidden = true;
      if (!m || !CM.fam || famDisabled(CM.fam)) { CM.fam = null; return; }
      const x = EXECS.find((e) => e.id === CM.fam);
      if (!x) { CM.fam = null; return; }
      const L = CM.models[x.id], list = Array.isArray(L) ? L.filter((mm) => mm && mm.id && !mm.old) : [];
      const it = (id, name, desc) => { const cur = CM.exec === x.id && CM.model === id; return `<button type="button" class="lp-mi" role="menuitemradio" data-cm="model" data-ex="${x.id}" data-v="${esc(id)}" aria-checked="${cur}"><span class="lp-mi-t">${esc(name)}${desc ? `<small>${esc(desc)}</small>` : ''}</span>${cur ? I.check : ''}</button>`; };
      let h = `<div class="cm-mback-row"><button type="button" class="lp-mi cm-mback" role="menuitem" data-cm="fam-back" aria-label="返回选择执行者">‹ 返回</button><span class="cm-mh cm-mback-t">${esc(x.name)}</span></div>`
        + it('', '默认', '这家自己的默认模型')
        + (L === 'failed' ? '<button class="btn sm" data-cm="model-retry">没读到模型，点此重试</button>' : L === 'loading' ? '<p class="cm-none">读取模型…</p>' : list.length ? list.map((mm) => it(mm.id, UX.modelName(mm.id), mm.note || '')).join('') : '<p class="cm-none">没读到模型列表，用默认</p>');
      const cur = CM.exec === x.id && list.find((mm) => mm.id === CM.model);
      const effs = UX.effSort(cur ? cur.efforts : []);
      if (effs.length) h += `<div class="cm-sep"></div><div class="cm-mh">思考强度</div><div class="cm-effs">${['', ...effs].map((e) => `<button type="button" class="lp-chip" data-cm="effort" data-v="${e}" aria-pressed="${CM.effort === e}">${esc(UX.effName(e))}</button>`).join('')}</div>`;
      fillMenu(m, h, x.name + ' 的模型', false);
      const b = CM.anchor;
      const anchor = b && b.isConnected !== false ? b : ($id('cm-pk-model') || b);
      if (anchor) {
        const r = anchor.getBoundingClientRect();
        fitMenu(m, r, Math.max(260, r.width), false);
      }
      if (focus) m.querySelector?.('[data-cm="model"][aria-checked="true"], [data-cm="model"], .cm-mback')?.focus?.({ preventScroll: true });
      return;
    }
    const row = document.querySelector(`#cm-pkm [data-cm="fam"][data-v="${CM.fam}"]`); if (!m2) return;
    if (!CM.fam || !row || row.getAttribute('aria-disabled') === 'true') { m2.hidden = true; CM.fam = null; return; }
    const x = EXECS.find((e) => e.id === CM.fam), L = CM.models[x.id], list = Array.isArray(L) ? L.filter((mm) => mm && mm.id && !mm.old) : [];
    const it = (id, name, desc) => { const cur = CM.exec === x.id && CM.model === id; return `<button type="button" class="lp-mi" role="menuitemradio" data-cm="model" data-ex="${x.id}" data-v="${esc(id)}" aria-checked="${cur}"><span class="lp-mi-t">${esc(name)}${desc ? `<small>${esc(desc)}</small>` : ''}</span>${cur ? I.check : ''}</button>`; };
    let h = `<div class="cm-mh">${esc(x.name)}</div>` + it('', '默认', '这家自己的默认模型')
      + (L === 'failed' ? '<button class="btn sm" data-cm="model-retry">没读到模型，点此重试</button>' : L === 'loading' ? '<p class="cm-none">读取模型…</p>' : list.length ? list.map((mm) => it(mm.id, UX.modelName(mm.id), mm.note || '')).join('') : '<p class="cm-none">没读到模型列表，用默认</p>');
    const cur = CM.exec === x.id && list.find((mm) => mm.id === CM.model);
    const effs = UX.effSort(cur ? cur.efforts : []);
    if (effs.length) h += `<div class="cm-sep"></div><div class="cm-mh">思考强度</div><div class="cm-effs">${['', ...effs].map((e) => `<button type="button" class="lp-chip" data-cm="effort" data-v="${e}" aria-pressed="${CM.effort === e}">${esc(UX.effName(e))}</button>`).join('')}</div>`;
    fillMenu(m2, h, x.name + ' 的模型', false);
    fitMenu(m2, row.getBoundingClientRect(), 240, true);
  }
  function openFam(id, focus) {
    const row = document.querySelector(`#cm-pkm [data-cm="fam"][data-v="${id}"]`);
    if ((row && row.getAttribute('aria-disabled') === 'true') || (!row && famDisabled(id))) { CM.fam = null; renderSub(); return; }
    CM.fam = id;
    if (isNarrow()) {
      renderSub(Boolean(focus));
      return;
    }
    document.querySelectorAll('#cm-pkm [data-cm="fam"]').forEach((b) => b.setAttribute('aria-expanded', String(b.dataset.v === id)));
    renderSub();
    if (focus) $id('cm-pkm2')?.querySelector('[aria-checked="true"], .lp-mi')?.focus();
  }
  function closeMenu() {
    const m = $id('cm-pkm'); if (m) m.hidden = true;
    const m2 = $id('cm-pkm2'); if (m2) m2.hidden = true; CM.fam = null;
    document.querySelectorAll('#cm [data-cm="menu"]').forEach((b) => b.setAttribute('aria-expanded', 'false'));
    CM.menu = null;
  }
  function saveModel() { if (!CM.id) { CM.modelChosen = true; put('lp.codeModel', JSON.stringify({ exec: CM.exec, model: CM.model, effort: CM.effort })); } }
  // 会话开着、没在跑：改模型 / 强度 / 权限马上记到会话上；在跑的话随下一条消息带过去（排队那条出队时才生效，不改正在跑的这一轮）
  function setSess(body) {
    const s = S0(); if (!s || s.running) return;
    // 同一个会话的选择按点击顺序保存。旧回包不能把另一会话的选择、队列或运行状态覆盖掉。
    const id = s.id, prev = pickWrites.get(id);
    const task = (prev || Promise.resolve()).then(async () => {
      try {
        const r = await api('session', { action: 'set', id, ...body });
        if (r?.id !== id) throw Error('没能核对保存的会话，请重新读取。');
        const cur = S0();
        if (cur?.id === id && !(cur.upd > r.upd)) {
          for (const field of ['pick', 'effort', 'permMode', 'upd']) if (field in r) cur[field] = r[field];
        }
        return true;
      } catch (e) {
        if (onCode() && CM.id === id) fail(e);
        else toast('上一个会话的选择没有保存。' + friendlyErr(e), 'warn');
        return false;
      } finally {
        if (pickWrites.get(id) === task) {
          pickWrites.delete(id);
          if (S0()?.id === id && !S0().running) { syncPicks(S0()); if (onCode()) paintPicks(); }
        }
      }
    });
    pickWrites.set(id, task);
    return task;
  }
  function pick(kind, v, b) {
    if (kind === 'env') {
      const r = envOf(v);
      if (r.hint) { closeMenu(); return tip('VPS 要先接成节点（和接一台执行机一样），接好后会出现在这里，就能把会话放到 VPS 上跑。'); }
      if (!r.on) { closeMenu(); return tip(r.why ? `${r.name}：${r.why}` : `${r.name} 现在离线，上线后才能选它。`); }
      if (CM.env !== r.id) { CM.env = r.id; put('lp.codeEnv', r.id); CM.dir = ''; put('lp.codeDir', ''); CM.models = {}; loadCaps(true); }
      tip(''); paintPad(); paintPicks(); return renderMenu(); // 换了环境接着选文件夹，菜单不关
    }
    if (kind === 'dir') {
      if (inPhone()) {
        const why = b?.dataset?.dirBlocked === '1' ? (b.dataset.why || phoneDirBlock(v, CM.exec)) : phoneDirBlock(v, CM.exec);
        if (why) {
          tip(why);
          hint(why);
          toast(why, 'warn');
          return;
        }
      }
      CM.dir = v; put('lp.codeDir', v);
    }
    if (kind === 'model') {
      const ex = b.dataset.ex;
      if (ex !== CM.exec) CM.effort = '';
      CM.exec = ex; CM.model = v;
      const cur = Array.isArray(CM.models[ex]) ? CM.models[ex].find((x) => x.id === v) : null;
      if (CM.effort && !UX.effSort(cur ? cur.efforts : []).includes(CM.effort)) CM.effort = '';
      saveModel(); setSess({ model: CM.model, effort: CM.effort });
      if (!CM.id) {
        const dirBlock = inPhone() ? phoneDirBlock(CM.dir, CM.exec) : '';
        if (dirBlock) hint(dirBlock);
        else if (inPhone()) hint('');
        paintPad();
      }
      paintPicks();
      if (isNarrow()) { closeMenu(); CM.anchor?.focus?.(); return; }
      renderMenu(); return renderSub(); // 留着菜单选强度
    }
    if (kind === 'effort') {
      CM.effort = v; saveModel(); setSess({ effort: v }); paintPicks();
      if (isNarrow()) { closeMenu(); CM.anchor?.focus?.(); return; }
      renderMenu(); return renderSub();
    }
    if (kind === 'perm') {
      if (inPhone() && S0()?.running) { closeMenu(); return hint('这一轮结束再换'); }
      CM.perm = v; if (!S0()) put('lp.codePerm', v); setSess({ permMode: v });
    }
    tip(''); closeMenu(); paintPad(); paintPicks();
  }
  async function pickDir() {
    closeMenu();
    const version = CM.version, env = CM.env, before = CM.dir;
    const here = () => onCode() && version === CM.version && env === CM.env && before === CM.dir;
    let dir = '';
    try { dir = (await nodeApi({ action: 'pick-dir' })).path || ''; }
    catch (e) {
      if (!here()) return '';
      const v = await ask('选一个文件夹', { text: friendlyErr(e) + '\n' + UX.folderHelp, fields: [{ name: 'path', label: '文件夹路径', required: true }], ok: '用这个' });
      dir = UX.folderPath(v?.path);
    }
    const got = here() && dir || '';
    // N2 ⑦ 走查：本机挑的文件夹顺手登记给本机节点，Flow 新任务才能直接用它，不用再选一遍。
    // 受保护目录（系统、账号）、已登记过的都会被拒：不提示，Code 页照常能聊
    if (got && CM.env === 'local') nodeApi({ action: 'add-project', path: got }).then(() => typeof loadFlow === 'function' && loadFlow()).catch(() => {});
    return got;
  }
  function tip(text) { const p = $id('cm-tip'); if (p) { p.textContent = text; p.hidden = !text; } else hint(text); }
  function hint(text) { const h = $id('cm-hint'); if (h) h.textContent = text; }

  // ---- 发送 / 停止 ----
  const CODE_MAX = 40000;
  // A2：从 Excel / Word 复制，剪贴板同时有图片和文字。界面照旧只显示图片附件；发出去的消息末尾按图附上一段「文字版」，
  // 模型读数更准、表格小时几乎不占地方。气泡、待发列表、编辑框里把这段收起来，观感和只发图片一样。
  const TBL_HEAD = '\n\n〔附图的文字版：', TBL_MAX = 8000;
  function tableBlock(name, plain) {
    let body = String(plain || '').replace(/\r\n?/g, '\n').replace(/\n+$/, '');
    if (!body.trim()) return '';
    const total = body.split('\n').length, tsv = body.includes('\t');
    let note = '';
    if (body.length > TBL_MAX) {
      const cut = body.slice(0, TBL_MAX), nl = cut.lastIndexOf('\n');
      body = nl > 0 ? cut.slice(0, nl) : cut;
      note = `\n（太长，只附了前 ${body.split('\n').length} 行，共 ${total} 行）`;
    }
    const fence = body.includes('```') ? '````' : '```';
    return `${TBL_HEAD}${String(name || '截图.png').replace(/[〕\n]/g, ' ')}〕${tsv ? '同一块表格的纯文字（制表符分隔），读数以这里为准' : '同一块内容的纯文字'}：\n${fence}${tsv ? 'tsv' : ''}\n${body}\n${fence}${note}`;
  }
  // 消息正文 → 显示的部分 + 附在末尾的文字版（只有带图的消息才会有）
  function splitTables(text, hasImgs = true) {
    const t = String(text || ''), i = hasImgs ? t.indexOf(TBL_HEAD) : -1;
    if (i < 0) return { shown: t, blocks: [] };
    return { shown: t.slice(0, i), blocks: t.slice(i).split(TBL_HEAD).filter(Boolean).map((b) => TBL_HEAD + b) };
  }
  const shownText = (m) => splitTables(m?.text, Array.isArray(m?.images) && m.images.length > 0).shown;
  // 发送用的正文：图片带着文字版就接在后面；空话照服务端的说法补「（见图片）」；超长就只发图（不截用户的话）
  function wireText(text, imgs) {
    const tbl = (imgs || []).map((x) => x.tbl || '').join('');
    if (!tbl) return text;
    const head = text || '（见图片）';
    return head.length + tbl.length <= CODE_MAX ? head + tbl : text;
  }
  const validSessionId = (id) => typeof id === 'string' && /^cs[a-zA-Z0-9_-]{6,64}$/.test(id);
  async function send() {
    const t = $id('cm-input'), key = dk(), actImgs = activePend(key);
    const phone = inPhone();
    if (phone && phoneCreating && (!CM.id || CM.id === phoneCreating.id)) {
      if (!t || !(t.value.trim() || actImgs.length) || t.disabled) return;
      if (phoneCreating.queued) return;
      phoneCreating.queued = true;
      paintSend();
      hint('等新会话建好后发送…');
      const res = await phoneCreating.done;
      if (res && res.ok && onCode() && CM.id === res.id) return send();
      return;
    }
    if (!t || !(t.value.trim() || actImgs.length || vnList(CM.id).length) || sending.has(key) || t.disabled) return;
    if (actImgs.some((x) => !x.aid)) return hint('图片还在上传，稍等再发');
    if (!ready()) return hint('请在本机版回环里打开 Code。你写的字留着。');
    const s = S0(), version = CM.version;
    if (!canComposeNow(s)) return toast('这一步要到电脑上做', 'warn');
    if (CM.err || (CM.id && !s)) return hint('请先重新读取会话，草稿还在。');
    if (!s && !envOf(CM.env).on) return hint(envOf(CM.env).why);
    if (!s && !dirReady()) {
      hint('先选一个可用的文件夹');
      const target = $id('cm-env-pick') || ($id('cm-pk-env') && !$id('cm-pk-env').hidden ? $id('cm-pk-env') : null);
      if (target) {
        target.focus?.();
        target.closest?.('.cm-envcard')?.classList.add('cm-env-need');
        return openMenu(target);
      }
      return;
    }
    if (!s && phone) {
      const dirBlock = phoneDirBlock(CM.dir, CM.exec);
      if (dirBlock) {
        hint(dirBlock);
        tip(dirBlock);
        toast(dirBlock, 'warn');
        const target = $id('cm-env-pick') || ($id('cm-pk-env') && !$id('cm-pk-env').hidden ? $id('cm-pk-env') : null);
        target?.closest?.('.cm-envcard')?.classList.add('cm-env-need');
        loadList(true);
        return;
      }
    }
    const ex = s?.executor || CM.exec, value = t.value, sent = actImgs.slice();
    const said = value.trim().replace(new RegExp('^/' + ex + ':(?=[A-Za-z])'), '/');
    // 「更改」里写的行批注放在这一句前面一起发（/ 命令不带，批注留着下一句再发）；送达后才从输入框上方清掉
    const vnSent = s && !said.startsWith('/') ? vnList(s.id).slice() : [];
    const text = vnSent.length ? vnText(vnSent) + (said ? '\n\n' + said : '') : said;
    if (text.length > CODE_MAX) return hint('这条消息超过 40000 字符，请分几次发。');
    const opts = { model: CM.model, effort: CM.effort, permMode: CM.perm };
    const dir = CM.dir, env = curEnv();
    const here = () => onCode() && version === CM.version && t === $id('cm-input') && key === dk();
    const unchanged = () => {
      const cur = activePend(key);
      // 点发送时输入框已清空（手机、电脑都一样），之后再写的是下一句，不算改了这一句
      return here() && sent.length === cur.length && sent.every((x, i) => x === cur[i])
        && CM.dir === dir && env === curEnv() && ex === CM.exec && CM.model === opts.model && CM.effort === opts.effort && CM.perm === opts.permMode;
    };
    // 草稿编号可以沿用，桌面每次启动另给一个新编号，迟到的停止请求不能碰到重发的新轮。
    const mKey = phoneMessageKeyFor(key, text);
    const baseMsgN = s && Array.isArray(s.msgs) ? s.msgs.reduce((mx, m) => Math.max(mx, Number(m?.n) || 0), 0) : 0;
    let optKey = '', createdOptKey = '', myCreating = null, createdOkId = '', delivered = false;
    const dropPhoneOpt = () => {
      let dropped = false;
      if (optKey) { phoneSending.delete(optKey); optKey = ''; dropped = true; }
      if (createdOptKey) { phoneSending.delete(createdOptKey); createdOptKey = ''; dropped = true; }
      return dropped;
    };
    const restorePhoneDraft = (targetKey, targetInput) => {
      const curVal = targetInput ? targetInput.value : UX.draftGet(targetKey);
      const merged = phoneMergeDraft(value, curVal);
      UX.draftPut(targetKey, merged);
      if (targetInput) targetInput.value = merged;
    };
    const clearPhoneOpt = (restore) => {
      if (!dropPhoneOpt()) return;
      if (restore) {
        const curIn = key === dk() && onCode() ? $id('cm-input') : null;
        restorePhoneDraft(key, curIn);
        phoneRetryWrite(key, { text, value, messageKey: mKey, inflight: false });
      }
      if (onCode()) paintPad();
      paintSend();
    };
    if (phone && !s) {
      let resolveCreate;
      const done = new Promise((res) => { resolveCreate = res; });
      myCreating = { id: '', queued: false, done, resolve: resolveCreate };
      phoneCreating = myCreating;
    }
    // 点下去就先把这句画出来（手机、电脑同一套）：后面的模型清单检查和服务端启动可能要好几秒，屏幕不能干等。
    // 等待中的那句单独存到 phoneRetry，不放进草稿（切走再切回不会被输入框读回）；失败时并回输入框。
    UX.draftPut(key, '');
    t.value = '';
    phoneRetryWrite(key, { text, value, messageKey: mKey, inflight: true });
    optKey = key;
    const opt = phone
      ? { key: optKey, text, value, messageKey: mKey, phase: s ? 'sending' : 'creating', baseMsgN }
      : { key: optKey, text, value, messageKey: mKey, phase: 'sending', baseMsgN, desk: true, imgs: sent.length, label: s?.running ? '发送中…' : s && pickWrites.has(s.id) ? '保存选择' : '核对模型' };
    sending.set(key, opt);
    if (!phone && !s?.running) {
      opt.startKey = window.crypto?.randomUUID?.() || 'start_' + Date.now().toString(36) + '_' + (++phoneMsgSeq) + '_' + Math.random().toString(36).slice(2);
      opt.startedAt = Date.now();
      opt.cancelLocal = () => {
        opt.stopped = true;
        sending.delete(key);
        clearPhoneOpt(true);
        if (here()) hint('已停止，消息留在输入框里。');
      };
    }
    phoneSending.set(optKey, opt);
    CM.jump = true;
    paintSend();
    if (onCode()) paintPad();
    hint(phone ? '发送中…' : '');
    try {
      const saving = s && pickWrites.get(s.id);
      if (saving && !await saving && !opt.stopped) {
        clearPhoneOpt(true);
        if (here()) hint('选择没保存好，草稿还在，请重新核对后再发。');
        return;
      }
      if (opt.stopped) return;
      if (!CM.caps || CM.capsEnv !== env || (!s && Date.now() - CM.capsAt > 30000)) {
        if (opt.startKey && opt.label !== '核对模型') { opt.label = '核对模型'; if (here()) paintPad(); }
        await loadCaps();
      }
      // 窗口刚打开时本机控制面常常还没连上，模型清单读不到（12-16 实测一开窗就发，整句被撤回、要用户自己重发）：
      // 这句留在屏幕上标「正在连接…」，每 1.5 秒重读一次，连上了接着发；最多等 30 秒，内容或选择变了就不等。
      // 只等「还没连上」这一种；清单不完整等别的错照旧立刻说明。
      const notYet = () => !CM.caps && (!CM.capsErr || /没连上|连不上/.test(CM.capsErr));
      for (const until = Date.now() + 30e3; !opt.stopped && notYet() && Date.now() < until && unchanged() && !CM.err;) {
        const cur = optKey && phoneSending.get(optKey);
        if (cur?.desk) { if (cur.label !== '正在连接回环…') { cur.label = '正在连接回环…'; if (onCode()) paintPad(); } } else if (here()) hint('正在连接回环…');
        await new Promise((r) => setTimeout(r, 1500));
        if (opt.stopped) return;
        await loadCaps(true);
      }
      if (opt.stopped) return;
      if (!unchanged() || CM.err || pickWrites.has(CM.id) || s?.hasPendingPlan !== S0()?.hasPendingPlan || s?.pendingPlan?.turnN !== S0()?.pendingPlan?.turnN) {
        clearPhoneOpt(true);
        if (here()) hint('内容或选择已变化，请确认后再发送。');
        return;
      }
      if (!CM.caps) { clearPhoneOpt(true); return hint('没读到模型列表，请再试一次。' + (CM.capsErr || '')); }
      if (!s && (!dirReady() || (env !== 'local' && !CM.envs?.list?.some((x) => x.id === env && x.online && x.supported)))) { clearPhoneOpt(true); return hint('原来的电脑或文件夹不可用，请重新选择。'); }
      const chosen = CM.caps.executors.find((x) => x.id === ex);
      if (!chosen?.available) { clearPhoneOpt(true); return hint(exName(ex) + ' 现在用不了。请到「AI 账号」安装或登录，或换一个可用的模型。按量 API 请到 Flow 派单。'); }
      const cap = UX.codePermCap(CM.caps, ex, opts.permMode);
      if (!cap.ok) { clearPhoneOpt(true); return hint(`${exName(ex)} 不支持「${PERMS.find((x) => x.id === opts.permMode)?.name}」，请点输入框下方的权限按钮重新选。${cap.why}`); }
      const images = canAttach() ? sent.map((x) => x.aid) : [];
      const sendOpts = phone ? { model: opts.model, effort: opts.effort } : opts;
      let r;
      if (phone && !s) {
        const created = await api('session', { action: 'create', executor: ex, env, cwd: dir, model: opts.model, effort: opts.effort });
        if (!validSessionId(created?.id)) {
          clearPhoneOpt(true);
          loadList(true); return toast('没收到有效的会话编号，草稿已保留。请先刷新核对，避免重复发送。', 'warn');
        }
        const createdKey = 'code:' + created.id;
        if (myCreating) myCreating.id = created.id;
        const optObj = optKey ? phoneSending.get(optKey) : null;
        if (optObj) {
          optObj.phase = 'sending';
          optObj.sessionId = created.id;
          phoneSending.set(createdKey, optObj);
          createdOptKey = createdKey;
        }
        phoneRetryWrite(createdKey, { text, value, messageKey: mKey, inflight: true, createdId: created.id });
        phoneRetryWrite(key, { text, value, messageKey: mKey, inflight: true, createdId: created.id });
        const createdPerm = UX.codePermId(created.permMode);
        // 会话已建好、后面一步失败：草稿挪到这个会话并切过去（已离开也落到新会话），重试沿用同一个 messageKey、不再建空会话
        const adopt = (err, perm) => {
          dropPhoneOpt();
          const targetKey = 'code:' + created.id;
          phoneRetryWrite(targetKey, { text, value, messageKey: mKey, inflight: false, createdId: created.id });
          phoneRetryWrite(key, null);
          const stillHere = here();
          const onTarget = !stillHere && CM.id === created.id && onCode();
          if (stillHere) {
            const merged = phoneMergeDraft(value, t.value);
            UX.draftPut(targetKey, merged);
            UX.draftPut(key, '');
            changeSession(created.id);
            CM.perm = perm;
            syncDraft();
            paintPad();
            paintPicks();
            paintSend();
          } else if (onTarget) {
            restorePhoneDraft(targetKey, $id('cm-input'));
            if (UX.draftGet(key) === value) UX.draftPut(key, '');
            paintPad();
            paintSend();
          } else {
            restorePhoneDraft(targetKey, null);
            if (UX.draftGet(key) === value) UX.draftPut(key, '');
          }
          loadList(true);
          if (CM.id === created.id && onCode()) loadSess();
          const errMsg = err && err.code === 'pc_only' ? (String(err.message || '').trim() || '这一步要到电脑上做') : friendlyErr(err);
          if (stillHere || onTarget) {
            hint('发送失败：' + errMsg);
            fail(err);
          } else {
            const sessName = String(
              created.title
              || CM.list?.find((x) => x.id === created.id)?.title
              || (created.cwd ? base(created.cwd) : '')
              || (dir ? base(dir) : '')
              || '新会话'
            ).trim() || '新会话';
            toastOpenSess(
              created.id,
              `会话「${sessName}」已建好，那句话没发出，已放进这个会话的输入框。${errMsg ? errMsg + ' ' : ''}`,
              '打开会话 ›'
            );
          }
        };
        if (opts.permMode && opts.permMode !== createdPerm) {
          try {
            const sr = await api('session', { action: 'set', id: created.id, permMode: opts.permMode });
            if (sr?.id !== created.id) throw Error('没能核对保存的会话，请重新读取。');
          } catch (se) { adopt(se, createdPerm); return; }
        }
        try {
          r = await api('session', { action: 'send', id: created.id, text, model: opts.model, effort: opts.effort, messageKey: mKey });
        } catch (se) { adopt(se, opts.permMode || createdPerm); return; }
      } else {
        let body = { action: 'send', text: images.length ? wireText(text, sent) : text, ...(s ? { id: s.id } : { executor: ex, env, cwd: dir }), ...sendOpts, ...(phone ? { messageKey: mKey } : {}), ...(images.length && { images }) };
        if (s?.hasPendingPlan && !s.running) {
          if (images.length) { clearPhoneOpt(true); return hint('改计划时不能附图片，先去掉图片'); }
          body = { action: 'plan-revise', id: s.id, text };
        }
        if (opt.startKey) {
          body.startKey = opt.startKey;
          opt.dispatched = true;
          opt.label = '等待接收';
          if (here()) paintPad();
        }
        r = await api('session', body);
        opt.received = true;
      }
      if (sending.get(key) !== opt) return; // 中止已还原草稿，旧请求不能碰到刚重发的下一轮。
      if (opt.desk && r?.unsent && r.status === 'stopped') {
        clearPhoneOpt(true);
        if (here()) hint('已停止，消息留在输入框里。');
        if (s && here()) loadSess();
        loadList(true);
        return;
      }
      if (!validSessionId(r?.id) || (s && r.id !== s.id)) {
        clearPhoneOpt(true);
        loadList(true); return toast('没收到有效的会话编号，草稿已保留。请先刷新核对，避免重复发送。', 'warn');
      }
      const targetKey = 'code:' + r.id;
      delivered = true;
      if (vnSent.length) vnDrop(s.id, vnSent);
      phoneRetryWrite(key, null);
      phoneRetryWrite(targetKey, null);
      const follow = unchanged();
      const input = key === dk() && onCode() ? $id('cm-input') : null;
      let carriedNew = '';
      if (!s && follow) {
        // 等待时又写的下一句跟着带到新会话
        const liveVal = input ? input.value : UX.draftGet(key);
        carriedNew = liveVal && liveVal !== value ? liveVal : '';
        UX.draftPut(key, '');
        if (input && input.value === value) input.value = '';
      } else {
        if (UX.draftGet(key) === value) UX.draftPut(key, '');
        if (input && input.value === value) input.value = '';
      }
      if (targetKey !== key) {
        if (UX.draftGet(targetKey) === value) UX.draftPut(targetKey, '');
        const targetInput = targetKey === dk() && onCode() ? $id('cm-input') : null;
        if (targetInput && targetInput.value === value) targetInput.value = '';
      }
      for (const it of sent) dropImg(it, key);
      commitRemovedImgs(key);
      if (here() || (phone && (key === dk() || targetKey === dk()) && onCode())) hint(r.queued ? (r.queueHold ? '已加入待发，自动发送已暂停。' : '在排队，这一轮做完自动发。') : '');
      if (phone) {
        dropPhoneOpt();
        if (!r.queued) {
          const rMsg = (r && typeof r.msg === 'object' && r.msg)
            || (Array.isArray(r?.msgs) ? [...r.msgs].reverse().find((m) => m && m.role === 'user') : null);
          // 服务端回的是发出去的整段：附图的文字版（A2）只给模型看，手机「已发出」气泡和电脑气泡一样只露用户写的
          const confirmedText = splitTables((rMsg && typeof rMsg.text === 'string' && rMsg.text)
            || (typeof r?.text === 'string' && r.text) || text, images.length > 0 || Boolean(rMsg?.images?.length)).shown;
          const confirmedT = (rMsg && rMsg.t) || r?.t || Date.now();
          phoneConfirmedAdd(targetKey, { messageKey: mKey, text: confirmedText, t: confirmedT, baseMsgN });
        }
        if (!s) {
          createdOkId = r.id;
          if (myCreating) myCreating.id = r.id;
        }
      } else if (!s && follow && optKey) {
        // 电脑：气泡跟着搬进新会话，留到正式内容读回来再撤（中间不闪「正在读取会话」，也不会两条重复）
        const optObj = phoneSending.get(optKey);
        if (optObj) { phoneSending.delete(optKey); phoneSending.set(targetKey, optObj); optKey = targetKey; }
      }
      if (!s && follow) {
        if (carriedNew) UX.draftPut(targetKey, carriedNew);
        changeSession(r.id); syncDraft();
      } else if (!s && CM.id !== r.id) toast('已发到新会话，可在左栏查看。当前草稿已保留。', 'ok');
      if ((phone || (!s && follow)) && onCode()) paintPad();
      loadList(true);
      if (CM.id === r.id && onCode()) { CM.jump = follow || phone; await loadSess(); }
    } catch (e) {
      if (sending.get(key) !== opt) return;
      if (e.status === 410) for (const it of sent) dropImg(it, key);
      if (phone) {
        clearPhoneOpt(true);
        const errMsg = e && e.code === 'pc_only' ? (String(e.message || '').trim() || '这一步要到电脑上做') : friendlyErr(e);
        if (here() || (key === dk() && onCode())) { hint('发送失败：' + errMsg); fail(e); } else toast('上一份草稿没发出。' + errMsg, 'err');
      } else {
        if (!delivered) clearPhoneOpt(true); // 撤掉气泡，那句话并回输入框（已经发出去的不放回，免得重发）
        if (here()) { hint(''); fail(e); } else toast('上一份草稿没发出。' + friendlyErr(e), 'err');
      }
    } finally {
      if (dropPhoneOpt() && onCode()) paintPad();
      const pcResult = createdOkId ? { ok: true, id: createdOkId } : { ok: false };
      if (myCreating && phoneCreating === myCreating) phoneCreating = null;
      if (sending.get(key) === opt) sending.delete(key);
      paintSend();
      if (myCreating) myCreating.resolve(pcResult);
    }
  }
  // 从此处分叉（UX-C ①b）：分出来的会话顶上一行说从哪来，带独立副本的可以「带回原目录」
  function forkBar(s) {
    const f = s.forkOf; if (!f) return '';
    const back = f.copy && !s.running && pCan('POST', '/flow/code/session', 'bring-back') ? `<button class="btn sm jv-quiet" data-cm="fork-back" title="把独立副本里的改动打回原目录：先整体检查，有一个文件打不上就一个都不写">带回原目录</button>` : '';
    const done = f.broughtAt ? ` · 已带回过（${agoSpan(f.broughtAt)}）` : '';
    return `<div class="notice cm-banner cm-fork"><span>从 <button type="button" class="cm-link" data-cm="fork-src" data-v="${esc(f.id)}">「${esc(f.title || '原会话')}」</button> 第 ${Number(f.turn) || ''} 轮分叉${f.copy ? '，文件在独立副本里改' : ''}${done}</span>${back}</div>`;
  }
  async function forkAt(n) {
    const s = S0(); if (!s) return;
    const m = (s.msgs || []).find((x) => x.n === n), t = m && (s.turns || []).find((x) => x.n === m.turnN);
    const valid = checkRevision(s);
    if (!t?.fork || !valid()) return;
    const how = t.fork === 'exact' ? '会尽量接上原对话，接不上就带上前面的对话记录。' : '新会话的第一句会带上前面的对话记录。';
    const files = t.forkCopy ? '在这一轮结束时的独立副本里改，原文件夹不动。做完点「带回原目录」。'
      : '这一轮没有确认可用的独立副本。请按共用原文件夹处理，改动可能直接写入原文件夹。';
    if (!(await ask('从第 ' + t.n + ' 轮分叉？', { text: '开一个新会话，保留第 1～' + t.n + ' 轮。\n' + how + '\n' + files, ok: '分叉' })) || !valid()) return;
    try {
      const r = await api('session', { id: s.id, action: 'fork', turn: t.n, expectUpd: s.upd });
      loadList(true);
      if (!validSessionId(r?.id) || r.id === s.id || r.forkOf?.id !== s.id || r.forkOf.turn !== t.n) {
        return toast('没能确认新会话，请先在会话列表核对，避免重复分叉。', 'warn');
      }
      if (!valid(false)) return toast('已分叉，可在左边的会话列表里查看。', 'ok');
      toast(r.forkOf.copy ? '已分叉，在独立副本里改。' : '已分叉，两个会话共用文件夹。', 'ok');
      openSess(r.id);
    } catch (e) { fail(e); }
  }
  async function bringBack() {
    const s = S0(); if (!s?.forkOf?.copy) return;
    const valid = checkRevision(s), body = { id: s.id, action: 'bring-back', expectUpd: s.upd };
    if (!valid()) return;
    let dry; try { dry = await api('session', { ...body, dryRun: true }); } catch (e) { return fail(e); }
    if (!valid()) return;
    if (dry?.ok && dry.empty) return toast('副本里没有要带回的改动', 'ok');
    if (typeof dry?.ok !== 'boolean' || !Array.isArray(dry.files) || !dry.files.length || dry.files.some(f => !f?.path)) {
      return toast('没读到完整的改动清单，未写入原文件夹，请刷新后重试。', 'err');
    }
    const where = s.forkOf.origin || '原目录';
    if (!dry.ok) return ask('带不回去', { html: `原目录里这些文件和副本改的地方冲突了，一个都没写：${fileList((dry.conflicts || []).map((p) => ({ path: p })))}在原目录处理掉冲突（或在这边改成一致）再试。`, ok: '知道了', cancel: '' });
    if (!(await ask('带回原目录？', { html: `把这些改动写到 <span class="mono">${esc(where)}</span>${fileList(dry.files)}`, ok: '带回' })) || !valid()) return;
    try {
      const r = await api('session', body);
      if (r?.ok && r.empty) toast('副本里没有要带回的改动', 'ok');
      else if (r?.ok && Array.isArray(r.files) && r.files.length) toast('已带回 ' + r.files.length + ' 个文件', 'ok');
      else if (r?.conflict && valid(false)) ask('带不回去', { html: `原文件夹刚有改动，这些文件冲突，一个都没写。${fileList((r.conflicts || []).map((p) => ({ path: p })))}`, ok: '知道了', cancel: '' });
      else toast('没能确认带回结果，请先核对原文件夹。', 'warn');
    } catch (e) { fail(e); }
    if (onCode() && CM.id === s.id) loadSess();
  }
  // 节点会话终端互切（UX-C ①a）：本机节点开了窗口 / 别的节点给命令；两种都要点「聊完了，补回来」
  function nodeTermBanner(s) {
    const t = s.nodeTerm || {};
    const how = t.opened ? '终端窗口已在这台电脑上打开：聊完关掉窗口，' : `到节点 <b>${esc(s.node)}</b> 上打开命令行，运行下面这行接着聊；聊完`;
    const cmd = !t.opened && t.cmd ? `<div class="cm-term-cmd"><code class="mono">${esc(t.cmd)}</code><button class="btn sm jv-quiet" data-cm="term-copy">复制</button></div>` : '';
    const imp = pCan('POST', '/flow/code/session', 'terminal-import') ? '<button class="btn sm" data-cm="term-import">聊完了，补回来</button>' : '';
    return `<div class="notice cm-banner cm-term"><p>${how}回来点「聊完了，补回来」，那边聊的会补进这里。补回来之前这里不能发。</p>${cmd}${imp}</div>`;
  }
  async function act(body, okMsg) {
    const s = S0(); if (!s || !onCode() || (CM.err && body.action !== 'stop')) return null;
    try { const r = await api('session', { id: s.id, ...body }); if (okMsg) toast(okMsg, 'ok'); return r; }
    catch (e) { fail(e); return null; }
    finally {
      if (CM.id === s.id && onCode()) loadSess();
      if (body.action === 'stop' || body.action.startsWith('queue-')) loadList(true);
    }
  }
  async function stop() {
    const opt = deskStartup();
    if (!opt) return act({ action: 'stop' });
    if (opt.stopping || !pCan('POST', '/flow/code/session', 'stop')) return;
    if (!opt.dispatched) return opt.cancelLocal();
    const label = opt.label;
    opt.stopping = true;
    opt.label = '正在停止…';
    paintSend(); paintPad();
    try {
      const body = { action: 'stop', startKey: opt.startKey, ...(CM.id && { id: CM.id }) };
      let r;
      // 连着点发送和停止时，较小的停止请求可能先到。只在还没确认接收时短暂重试原编号。
      for (let n = 0; ; n++) {
        try { r = await api('session', body); break; }
        catch (e) {
          if (e.status !== 409 || opt.received || n >= 3) throw e;
          await new Promise(resolve => setTimeout(resolve, 100 * 2 ** n));
          if (deskStartup() !== opt) return;
        }
      }
      if (deskStartup() !== opt) return;
      if (r?.unsent) opt.cancelLocal();
      else {
        opt.label = '已停止';
        opt.stopped = true;
        if (onCode()) { paintPad(); hint('已停止'); }
      }
      if (r?.id === CM.id) loadSess();
      loadList(true);
      return r;
    } catch (err) {
      if (deskStartup() !== opt) return;
      opt.stopping = false;
      opt.label = label;
      paintSend(); paintPad(); fail(err);
    }
  }

  // ---- 你发的消息：↺ 回到这里 / ✎ 编辑重来 ----
  const nonNegInt = (v) => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : 0);
  const listLen = (v) => (Array.isArray(v) ? v.length : (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null));
  const undoCount = (u) => (u ? listLen(u.files) || 0 : 0);
  const undoAtKey = (u) => (u?.at == null ? '' : String(u.at));
  const hasUndo = (u) => Boolean(u && (u.files == null || undoCount(u) > 0));
  const isFullDetail = (d, id) => Boolean(d && d.id === id && Array.isArray(d.msgs) && Array.isArray(d.turns));
  const fileList = (L) => `<ul class="cm-dlg-files">${L.slice(0, 12).map((f) => `<li class="mono">${esc(f?.st || '')} ${esc(f?.path || '')}${f?.private ? '（私密文件，按规则不显示内容）' : ''}${f?.how === 'merge' ? '（别处也改过，只撤本会话的改动）' : ''}</li>`).join('')}${L.length > 12 ? `<li>…还有 ${L.length - 12} 个</li>` : ''}</ul>`;
  const conflictList = (L) => `<ul class="cm-dlg-files">${L.map((c) => {
    const p = typeof c === 'string' ? c : typeof c?.path === 'string' ? c.path : '';
    const st = typeof c === 'string' ? '' : typeof c?.st === 'string' ? c.st : '';
    const why = typeof c === 'string' ? '' : typeof c?.why === 'string' ? c.why : '';
    const note = [why, c?.noOverwrite === true ? '不能强行退回' : ''].filter(Boolean).join('，');
    return `<li class="mono">${st ? esc(st) + ' ' : ''}${esc(p)}${note ? '（' + esc(note) + '）' : ''}</li>`;
  }).join('')}</ul>`;
  const conflictPaths = (L) => L.map((c) => (typeof c === 'string' ? c : typeof c?.path === 'string' ? c.path : '')).filter(Boolean);
  // 软链接、子模块、被忽略、缺快照等冲突后端标了 noOverwrite，勾了也不会退，不给勾也不往 overwrite 里放
  const overwritable = (C) => C.filter((c) => c?.noOverwrite !== true);
  const conflictBlock = (C, phone) => `<br>这几个文件之后被别处改过，和本会话的改动分不开，默认不动：${conflictList(C)}${phone && overwritable(C).length ? '要强行退回请到电脑上操作。' : ''}`;
  // kept / rollback 里的文件：新接口是 { path, why }，老的假数据是纯路径
  const pathWhy = (L, max) => {
    const A = (Array.isArray(L) ? L : []).map((x) => (typeof x === 'string' ? { path: x, why: '' } : { path: typeof x?.path === 'string' ? x.path : '', why: typeof x?.why === 'string' ? x.why : '' })).filter((x) => x.path);
    return A.slice(0, max).map((x) => x.path + (x.why ? '（' + x.why + '）' : '')).join('、') + (A.length > max ? ` 等 ${A.length} 个` : '');
  };
  // 撤回 / 编辑重来 / 找回出错时，把回包里的结构化结果说成人话；没有可说的就照常 fail
  function rewindFail(e) {
    const d = e?.data && typeof e.data === 'object' ? e.data : {};
    const rb = d.rollback && typeof d.rollback === 'object' ? d.rollback : null;
    const left = rb ? [...(Array.isArray(rb.failed) ? rb.failed : []), ...(Array.isArray(rb.skipped) ? rb.skipped : [])] : [];
    let tail = '';
    if (Array.isArray(d.restoredFiles) && e?.status >= 500) {
      const keptN = Array.isArray(d.kept) ? d.kept.length : 0;
      tail = `已找回 ${d.restoredFiles.length} 个文件${keptN ? `，${keptN} 个没动` : ''}；会话没存上，找回入口还留着，可以稍后再点一次把它清掉。`;
    } else if (d.undoSaveFailed === true) {
      tail = `对话记录没截。${left.length ? `这些文件没能退回原样，请自己核对：${pathWhy(left, 5)}。` : ''}`;
    } else if (rb && rb.ok === false) {
      tail = `对话记录没截。${left.length ? `这些文件没能退回原样：${pathWhy(left, 5)}。` : ''}${hasUndo(d.undo) ? '可以在改动面板点「找回上次撤回前的文件」把它们找回来。' : ''}`;
    } else if (rb && rb.ok === true) {
      tail = '已经改过的文件都退回了原样，对话记录没截，可以重试。';
    }
    if (!tail) return fail(e);
    const m = String(e?.message || '').trim();
    toast((m ? m.replace(/[。.]?$/, '。') : '') + tail, 'err');
  }
  const OVERWRITE_FIELD = { name: 'overwrite', type: 'checkbox', label: '这几个也强行退回（会丢掉别处的改动）', value: false };
  const dismissUndoToast = (el) => {
    if (!el) return;
    el._done = true;
    if (el._timer) clearTimeout(el._timer);
    el.remove?.();
  };
  function toastRewindResult(sId, baseMsg, r) {
    const keptN = Array.isArray(r?.kept) ? r.kept.length : 0;
    const undo = hasUndo(r?.undo) ? r.undo : null;
    if (!baseMsg && !keptN && !undo) return null;
    const msg = (baseMsg || '') + (keptN ? `${keptN} 个文件没动：${pathWhy(r.kept, 3)}。` : '')
      + (undo && r?.refFinalizeFailed === true ? '（存底引用没整理好，不影响找回文件。）' : '');
    if (!undo) { toast(msg, 'ok'); return null; }
    const canUndo = pCan('POST', '/flow/code/revert', 'rewind-undo');
    const box = $id('toasts');
    if (canUndo && box && typeof document.createElement === 'function') {
      const undoAt = undoAtKey(undo);
      const el = document.createElement('div');
      el.className = 'toast ok nd-undo cm-toast-undo';
      el.setAttribute('role', 'status');
      setH(el, `<span>${esc(msg)}</span><button type="button" class="link" data-cm="rewind-undo" data-id="${esc(sId)}" data-undo-at="${esc(undoAt)}">撤错了？把文件找回来</button>`);
      const timer = setTimeout(() => { el._done = true; el.remove?.(); }, 12000);
      el._timer = timer;
      const btn = el.querySelector?.('[data-cm="rewind-undo"]');
      if (btn) btn.addEventListener?.('click', (ev) => {
        ev?.stopPropagation?.();
        if (el._done) return;
        rewindUndo(btn, el);
      });
      box.append(el);
      return el;
    }
    toast(msg + (canUndo ? ' 撤错了？可以在改动面板把文件找回来。' : ''), 'ok');
    return null;
  }
  // 确认框打开前和点确定后都核对同一份记录。会话切走又回来也算发生变化。
  const revision = (s) => s && [s.id, s.upd, s.turnsCount, s.totalMsgs, s.msgs?.at(-1)?.n, s.running, s.terminalOpen, s.dirMissing].join('|');
  function checkRevision(s, extra = () => true) {
    const rev = revision(s), version = CM.version, page = LPT.version;
    return (notify = true) => {
      if (onCode() && LPT.version === page && !CM.err && !s.running && !s.terminalOpen && !s.dirMissing && CM.version === version && rev === revision(S0()) && extra()) return true;
      if (notify) toast('会话、内容或改动已经变化，请重新核对。', 'warn');
      return false;
    };
  }
  function previewOk(pv, n) {
    if (pv?.userMsgN === n && Array.isArray(pv.files) && typeof pv.canRevert === 'boolean') return true;
    toast('没能核对要退回的消息和文件，请刷新后再试。', 'err'); return false;
  }
  async function rewind(n) {
    const s = S0(); if (!s) return;
    const input = $id('cm-input'), value = input?.value;
    const check = checkRevision(s, () => input === $id('cm-input') && value === input?.value && s.msgs.some((m) => m.n === n && m.role === 'user'));
    if (!check()) return;
    let pv; try { pv = await api('rewind-preview?' + q({ id: s.id, msgN: n })); } catch (e) { return fail(e); }
    if (!check() || !previewOk(pv, n)) return;
    const F = pv.files, C = pv.canRevert && Array.isArray(pv.conflicts) ? pv.conflicts : [], phone = inPhone();
    const removedMsgs = nonNegInt(pv.removedMsgs), removedTurns = nonNegInt(pv.removedTurns);
    const files = !pv.canRevert ? '只能退回对话记录，文件会保持现在的样子。'
      : F.length ? `这些文件会退回到这条消息发出之前：${fileList(F)}`
      : C.length ? '文件都不会动，只退对话记录。'
      : '这之后没有改文件。';
    const text = `会从会话里去掉这条及之后的 ${removedMsgs} 条消息（${removedTurns} 轮）。<br>${files}${C.length ? conflictBlock(C, phone) : ''}`;
    const OW = overwritable(C);
    const askOpts = OW.length && !phone ? { html: text, fields: [OVERWRITE_FIELD], ok: '回到这里' } : { html: text, ok: '回到这里' };
    const v = await ask('回到这里？', askOpts);
    if (!v || !check()) return;
    const ow = OW.length && !phone && v.overwrite ? conflictPaths(OW) : [];
    const revertFiles = Boolean(pv.canRevert && (F.length || !C.length || ow.length));
    const extra = ow.length ? { overwrite: ow } : null;
    try {
      const r = await api('revert', { action: 'rewind', id: s.id, expectUpd: s.upd, msgN: n, revertFiles, ...extra });
      if (!onCode() || CM.id !== s.id) { loadList(true); return; }
      if (isFullDetail(r?.session, s.id)) {
        CM.sess = hasUndo(r.session.undo) || !hasUndo(r?.undo) ? r.session : { ...r.session, undo: r.undo };
        redrawCode();
      } else if (hasUndo(r?.undo) && CM.sess?.id === s.id) {
        CM.sess = { ...CM.sess, undo: r.undo };
      }
      const t = $id('cm-input'), m = (s.msgs || []).find((x) => x.n === n);
      if (t && m && !t.value.trim()) { t.value = shownText(m); UX.draftPut(dk(), t.value); paintSend(); t.focus(); }
      toastRewindResult(s.id, '已回到这条消息之前。', r);
    } catch (e) { rewindFail(e); }
    if (onCode() && CM.id === s.id) loadSess(); loadList(true);
  }
  async function editSave(n) {
    const s = S0(), ta = $id('cm-edit'); if (!s || !ta) return;
    const raw = ta.value, text = raw.trim(); if (!text) return toast('不能是空的', 'err');
    if (text.length > CODE_MAX) return toast('超过 40000 字符，请缩短再发。', 'err');
    const check = checkRevision(s, () => CM.editN === n && ta === $id('cm-edit') && ta.value === raw);
    if (!check()) return;
    let pv; try { pv = await api('rewind-preview?' + q({ id: s.id, msgN: n })); } catch (e) { return fail(e); }
    if (!check() || !previewOk(pv, n)) return;
    const F = pv.files, C = pv.canRevert && Array.isArray(pv.conflicts) ? pv.conflicts : [], phone = inPhone();
    const OW = overwritable(C);
    const removedMsgs = nonNegInt(pv.removedMsgs);
    let revertFiles = false, ow = [];
    if (F.length && pv.canRevert) {
      const fields = [{ name: 'rf', type: 'checkbox', label: '文件也恢复原样（回到这条消息发出时存的底）', value: true }];
      if (OW.length && !phone) fields.push(OVERWRITE_FIELD);
      const dlgText = `这条之后改过这些文件：${fileList(F)}${C.length ? conflictBlock(C, phone) : ''}`;
      const v = await ask('文件也退回到这条之前吗？', { html: dlgText, fields, ok: '保存并重新开始' });
      if (!v) return;
      revertFiles = Boolean(v.rf);
      if (revertFiles && OW.length && !phone && v.overwrite) ow = conflictPaths(OW);
    } else if (C.length && pv.canRevert) {
      const dlgText = `这条之后的 ${removedMsgs} 条消息会从会话里去掉，改后的内容当最新消息发出。<br>文件都不会动，只退对话记录。${conflictBlock(C, phone)}`;
      const askOpts = OW.length && !phone ? { html: dlgText, fields: [OVERWRITE_FIELD], ok: '保存并重新开始' } : { html: dlgText, ok: '保存并重新开始' };
      const v = await ask('从这里重新开始？', askOpts);
      if (!v) return;
      if (OW.length && !phone && v.overwrite) ow = conflictPaths(OW);
      revertFiles = ow.length > 0;
    } else if (!(await ask('从这里重新开始？', { text: `这条之后的 ${removedMsgs} 条消息会从会话里去掉，改后的内容当最新消息发出。${!pv.canRevert ? '\n只重开对话，文件会保持现在的样子。' : ''}`, ok: '保存并重新开始' }))) return;
    if (!check()) return;
    const extra = ow.length ? { overwrite: ow } : null;
    try {
      const r = await api('revert', { action: 'edit-restart', id: s.id, expectUpd: s.upd, msgN: n, text, revertFiles, ...extra });
      if (CM.id === s.id && ta === $id('cm-edit') && ta.value === raw) { CM.editN = 0; CM.jump = true; }
      if (onCode() && CM.id === s.id) {
        if (CM.sess?.id === s.id) {
          const patch = {};
          const nextUndo = hasUndo(r?.undo) ? r.undo : hasUndo(r?.session?.undo) ? r.session.undo : null;
          if (nextUndo) patch.undo = nextUndo;
          // 回包是简报，不能拿它的 upd 顶替详情的（别的动作还要靠旧 upd 发现「界面是旧的」）；
          // 只给「找回这一份存底」单独记一个新 upd，刷新详情失败时点找回也不会带旧的 expectUpd
          const briefUpd = r?.session?.id === s.id ? r.session.upd : undefined;
          if (nextUndo && (typeof briefUpd === 'number' || typeof briefUpd === 'string')) patch.undoUpd = { at: undoAtKey(nextUndo), upd: briefUpd };
          if (r?.session?.id === s.id && typeof r.session.running === 'boolean') patch.running = r.session.running;
          if (Object.keys(patch).length) CM.sess = { ...CM.sess, ...patch };
        }
        if (r && ((Array.isArray(r.kept) && r.kept.length) || hasUndo(r.undo))) toastRewindResult(s.id, '已从这里重新开始。', r);
      }
    } catch (e) { rewindFail(e); }
    if (onCode() && CM.id === s.id) loadSess(); loadList(true);
  }
  async function rewindUndo(b, toastEl = null) {
    const s = S0(); if (!s) return;
    if (!pCan('POST', '/flow/code/revert', 'rewind-undo')) return toast('这一步要到电脑上做', 'warn');
    const targetId = b?.dataset?.id || '';
    if (targetId && targetId !== s.id) return toast('会话已切换，请回到原会话再找回文件。', 'warn');
    const targetUndoAt = b?.dataset?.undoAt ?? '';
    const isStale = (cur) => Boolean(targetUndoAt && (!hasUndo(cur?.undo) || undoAtKey(cur.undo) !== targetUndoAt));
    if (isStale(s)) {
      dismissUndoToast(toastEl);
      return toast('这份存底已经被后一次撤回覆盖', 'warn');
    }
    if (!hasUndo(s.undo)) {
      dismissUndoToast(toastEl);
      return toast('没有可找回的存底。', 'warn');
    }
    if (s.running) return toast('先停止或等这一轮做完再找回', 'warn');
    const targetUpd = b?.dataset?.upd;
    const check = checkRevision(s, () => (!targetId || targetId === s.id)
      && (targetUpd === undefined || String(s.upd ?? '') === targetUpd)
      && hasUndo(S0()?.undo)
      && (!targetUndoAt || undoAtKey(S0()?.undo) === targetUndoAt));
    if (!check()) return;
    dismissUndoToast(toastEl);
    const totalUndo = undoCount(s.undo);
    const what = totalUndo ? `上次撤回前存底的 ${totalUndo} 个文件` : '上次撤回前存底的文件';
    if (!(await ask('找回上次撤回前的文件？', { text: `会把${what}恢复成撤回前的样子；之后又被别处改过的文件会留着不动。\n只找回文件，不恢复对话记录。`, ok: '找回文件' }))) return;
    const cur = S0();
    if (cur?.id === s.id && isStale(cur)) return toast('这份存底已经被后一次撤回覆盖', 'warn');
    if (cur?.id === s.id && cur.running) return toast('先停止或等这一轮做完再找回', 'warn');
    if (!check()) return;
    try {
      const now = S0()?.id === s.id ? S0() : s;
      const expectUpd = now.undoUpd && now.undoUpd.at === undoAtKey(now.undo) ? now.undoUpd.upd : now.upd;
      const r = await api('revert', { action: 'rewind-undo', id: s.id, expectUpd });
      if (CM.id === s.id) {
        if (isFullDetail(r?.session, s.id)) CM.sess = r.session;
        else if (CM.sess?.id === s.id && CM.sess.undo) CM.sess = { ...CM.sess, undo: null };
      }
      const keptN = listLen(r?.kept) ?? 0;
      const restoredN = Array.isArray(r?.restoredFiles) ? r.restoredFiles.length : Math.max(0, totalUndo - keptN);
      const keptWhy = Array.isArray(r?.kept) ? pathWhy(r.kept, 3) : '';
      toast(`已找回 ${restoredN} 个文件${keptN ? `，${keptN} 个文件没动${keptWhy ? '：' + keptWhy : '（撤回后又被改过）'}` : ''}。`, 'ok');
    } catch (e) { rewindFail(e); }
    refreshChanges(s);
  }

  // ---- 撤销 ----
  function restoreCheck(s, b, turn, path) {
    const { id, upd, version, scope } = b.dataset, v = CM.view, data = v.data;
    return checkRevision(s, () => {
      if (!s.canRevert || id !== s.id || String(s.upd ?? '') !== upd || Number(version) !== CM.version) return false;
      if (!scope) {
        const t = s.turns.find((x) => String(x.n) === String(turn));
        return t && t.canRevert !== false && t.changedFiles?.some((f) => f.path === path);
      }
      return CM.tab === 'changes' && CM.view === v && v.key === viewKey(s, v) && !v.stale && !v.err && v.data === data && data?.canRevert
        && scope === v.scope && (scope === 'turn' ? v.turn === turn : scope === 'session' && !turn)
        && (!path || data.fileList.some((f) => f.path === path));
    });
  }
  function refreshChanges(s) {
    if (!onCode() || CM.id !== s.id) return;
    CM.view.key = ''; CM.view.data = null; CM.files.key = ''; paintPanels(); loadSess();
  }
  // 审计 L2-05：撤销不拦终端，后端见 checkTerminal 只回「终端还在跑」不动文件；这里问一声：先停掉再撤销 / 照样撤销 / 取消。返回 null 表示取消。
  async function revertAskTerminal(send) {
    const r = await send({ checkTerminal: true });
    if (!r?.terminalBusy) return r;
    const where = r.where === 'node' ? `终端开在节点 ${r.node || ''} 上，这里停不了；要停请到节点上关掉终端窗口、点「聊完了，补回来」。` : '';
    const options = [...(r.canStop ? [['stop', '先停掉再撤销', '关掉终端窗口，那边聊的会补进来，然后撤销']] : []), ['go', '照样撤销', '终端接着跑，之后它还可能改回这些文件']];
    const v = await ask('终端还有命令在跑', {
      text: `撤销后它可能又改文件，要先停掉吗？${where ? '\n' + where : ''}`,
      fields: [{ type: 'radio', name: 'how', label: '怎么办', options, value: options[0][0], required: true }], ok: '继续', cancel: '取消',
    });
    if (!v?.how) return null;
    return send(v.how === 'stop' ? { stopTerminal: true } : {});
  }
  async function revertFile(p, turn, b) {
    const s = S0(); if (!s) return;
    const check = restoreCheck(s, b, turn, p); if (!check()) return;
    if (!(await ask('撤销这个文件？', { html: `<span class="mono">${esc(p)}</span><br>${turn ? `退回到第 ${esc(turn)} 轮开始前的样子。` : '退回到这个会话开始前的样子。'}`, ok: '撤销' }))) return;
    if (!check()) return;
    try {
      const r = await revertAskTerminal((more) => api('revert', { action: 'revert-file', id: s.id, expectUpd: s.upd, path: p, ...(turn && { turn: Number(turn) }), ...more }));
      if (!r) return;
      toast(r.action === 'unchanged' ? '这个文件已经是原样了' : r.paired ? `已撤销（改名的两头一起退回：${r.paired.join(' → ')}）` : '已撤销', 'ok');
    } catch (e) { fail(e); }
    refreshChanges(s);
  }
  async function revertTurn(turn, b) {
    const s = S0(), t = s?.turns.find((x) => String(x.n) === String(turn)); if (!t) return;
    const check = restoreCheck(s, b, turn); if (!check()) return;
    if (!(await ask(`撤销第 ${turn} 轮？`, { html: `这一轮改的文件都退回到这一轮开始前：${fileList(t.changedFiles || [])}别处也改过的文件会尽量只撤这一轮的改动；分不开的会提示冲突，这时一个都不动。`, ok: '撤销这一轮' }))) return;
    if (!check()) return;
    try {
      const r = await revertAskTerminal((more) => api('revert', { action: 'revert-turn', id: s.id, expectUpd: s.upd, turn: Number(turn), ...more }));
      if (!r) return;
      toast(`已撤销第 ${turn} 轮（${(r.files || []).length} 个文件）`, 'ok');
    }
    catch (e) {
      const raw = e?.status === 409 ? (Array.isArray(e.data?.conflicts) ? e.data.conflicts : Array.isArray(e.conflicts) ? e.conflicts : null) : null;
      const list = raw ? conflictPaths(raw) : [];
      if (list.length) {
        // 后端最多回 500 条，真实总数在 conflictsTotal
        const tot = e.data?.conflictsTotal, total = Number.isSafeInteger(tot) && tot > list.length ? tot : list.length;
        const shown = list.slice(0, 5).join('、') + (total > 5 ? ` 等 ${total} 个` : '');
        toast(`这些文件之后被别处改过，和这一轮的改动分不开，一个都没动：${shown}`, 'err');
      } else fail(e);
    }
    refreshChanges(s);
  }

  // ---- 左栏「最近使用」：只放 Code 会话；右键 / 「⋯」：重命名、置顶、删除 ----
  // 「做完了还没看」：不等你、也不在跑，最近一次更新晚于在这台电脑上点开它的时间（lp.seen，loop-ux.js）
  const codeFresh = (b, seen) => { const st = UX.codeState(b); return !st.need && st.dot !== 'run' && UX.seenFresh(b.id, b.upd, seen); };
  function sideHtml() {
    if (!ready()) return '<p class="lp-none">这台的回环没有 Code 会话后端（要回环本机版）</p>';
    const warn = CM.listErr ? `<p class="lp-none" role="status">会话列表没更新。${esc(CM.listErr)} <button type="button" data-cm="reload-list" class="btn sm">重试</button></p>` : '';
    if (!CM.list && !warn) { loadList(); return UX.skel('lines', '正在读取会话…'); }
    if (!CM.list?.length && !CM.corrupt?.length) return warn || '<p class="lp-none">还没有 Code 会话，点「新建」开始</p>';
    const cur = onCode() ? CM.id : '';
    let seen = UX.seenGet();
    return warn + (CM.list || []).map((b) => {
      const st = UX.codeState(b);
      // 做完了还没看（12-16，同 Flow 左栏）：绿点 + 标题加粗，点开就消；正看着的会话做完直接算看过
      let fresh = codeFresh(b, seen);
      if (fresh && b.id === cur && !document.hidden) { UX.seenMark(b.id); seen = UX.seenGet(); fresh = false; }
      const mark = st.need && window.lpNeedIc ? lpNeedIc : `<span class="lp-dot ${fresh && st.dot !== 'bad' ? 'new' : st.dot}"></span>`;
      // 定时任务开的会话（2a）：标题左边带闹钟，和普通会话一眼分开；颜色跟定时任务状态走；右键菜单「看定时任务」跳过去
      const sm = b.sched ? (window.lpSched && UX.schedMark(lpSched.get(b.sched), lpSched.bjWhen)) || { tone: 'off', tip: '由定时任务开的' } : null;
      const smark = sm ? `<span class="cm-envmark cm-schedm ${sm.tone}" title="${esc(sm.tip)}" aria-label="${esc(sm.tip)}">${I.clock}</span>` : '';
      const where = (b.env && b.env !== 'local' ? `<span class="cm-envmark" title="在 ${esc(envOf(b.env).name)} 上跑" aria-label="在 ${esc(envOf(b.env).name)} 上跑">${I.cloud}</span>` : '');
      const more = canRowMenu(b) ? `<button type="button" class="cm-rmore" data-cm="row-menu" data-v="${esc(b.id)}" aria-label="更多：${esc(b.title)}" title="${esc(rowMenuTitle(b))}">${I.dots}</button>` : '';
      return `<div class="cm-srow"><button class="lp-row lp-job${fresh ? ' lp-fresh' : ''}" data-cm="open" data-v="${esc(b.id)}" aria-current="${b.id === cur}" title="${esc(b.title)}${st.text ? ' · ' + esc(st.text) : ''}${fresh ? '（还没看）' : ''}\n${esc(b.cwd || '')}">${mark}<span class="t">${smark}${b.pinned ? `<span class="cm-pinm" aria-label="已置顶">${I.pin}</span>` : ''}${esc(b.title)}</span><span class="m">${esc(st.text || ago(b.upd))}</span>${where}</button>${more}</div>`;
    }).join('') + ((CM.corrupt || []).length ? `<p class="lp-none" title="${esc(CM.corrupt.map((x) => x.id + '：' + x.error).join('\n'))}">${CM.corrupt.length} 个会话文件坏了，先不动它们</p>` : '');
  }
  function rowMenu(id, x, y) {
    const b = (CM.list || []).find((r) => r.id === id); if (!b) return;
    const canRename = pCan('POST', '/flow/code/session', 'rename');
    const canPin = pCan('POST', '/flow/code/session', 'pin');
    const canDel = pCan('POST', '/flow/code/session', 'delete');
    const items = [];
    if (canRename) items.push('<button type="button" class="lp-mi" role="menuitem" data-cm="row-rename"><span class="lp-mi-t">重命名</span></button>');
    if (canPin) items.push(`<button type="button" class="lp-mi" role="menuitem" data-cm="row-pin"><span class="lp-mi-t">${b.pinned ? '取消置顶' : '置顶'}</span></button>`);
    if (b.sched && window.lpSched) items.push('<button type="button" class="lp-mi" role="menuitem" data-cm="row-sched"><span class="lp-mi-t">看定时任务</span></button>');
    if (canDel) {
      if (items.length) items.push('<div class="cm-sep"></div>');
      items.push(`<button type="button" class="lp-mi cm-danger" role="menuitem" data-cm="row-del"${b.running ? ' aria-disabled="true" title="在跑，先停下来再删"' : ''}><span class="lp-mi-t">删除</span></button>`);
    }
    if (!items.length) return;
    let m = $id('cm-rowm');
    if (!m) { m = document.createElement('div'); m.id = 'cm-rowm'; m.className = 'lp-pkm'; m.setAttribute('role', 'menu'); document.body.append(m); }
    m.dataset.v = id;
    setH(m, items.join(''));
    place(m, { x, y });
    m.querySelector('.lp-mi')?.focus();
  }
  const rowMenuClose = () => { const m = $id('cm-rowm'); if (m) m.hidden = true; };
  async function askName(value) {
    const v = await ask('重命名会话', { fields: [{ name: 'title', label: '名字（最多 80 个字符）', value, maxChars: 80, required: true }], ok: '改名' });
    return v?.title.trim() || '';
  }
  async function rowAct(k) {
    const m = $id('cm-rowm'), id = m && m.dataset.v, b = (CM.list || []).find((r) => r.id === id); rowMenuClose(); if (!b) return;
    if (k === 'row-sched') return b.sched && window.lpSched && lpSched.focus(b.sched);
    try {
      if (k === 'row-rename') {
        const title = await askName(b.title);
        if (!title) return;
        if (CM.list?.find(x => x.id === id)?.title !== b.title) return toast('会话名称已变化，请核对后再改。', 'warn');
        await api('session', { action: 'rename', id, title });
      }
      if (k === 'row-pin') await api('session', { action: 'pin', id, pinned: !b.pinned });
      if (k === 'row-del') {
        if (b.running) return toast('在跑，先停下来再删', 'err');
        if (b.terminalOpen) return toast('请先关掉终端窗口，回到这里再删。', 'warn');
        const version = CM.version, page = LPT.version, upd = b.upd;
        const queue = b.queue?.length ? `和 ${b.queue.length} 条待发消息` : '';
        const files = b.forkOf?.copy ? '独立副本也会删掉，还没带回的改动会丢。请先把需要的改动带回原目录。' : '工作文件夹里的文件不动。';
        if (!(await ask('删除这个会话？', { text: `「${b.title}」的对话记录${queue}会删掉。未发送的草稿也无法再打开。\n${files}`, ok: b.forkOf?.copy ? '删除会话和副本' : '删除会话', cancel: '保留' }))) return;
        const cur = CM.list?.find(x => x.id === id);
        if (version !== CM.version || page !== LPT.version || !cur || cur.upd !== upd || cur.running || cur.terminalOpen || (S0()?.id === id && S0().upd !== upd)) {
          loadList(true); return toast('会话已变化，请重新核对后再删。', 'warn');
        }
        const r = await api('session', { action: 'delete', id, expectUpd: upd });
        if (!r?.ok) throw Error('没能确认是否删除，请刷新会话列表核对。');
        if (CM.id === id) newSession(onCode());
        const key = 'code:' + id;
        for (const it of (pending.get(key) || []).slice()) dropImg(it, key);
        pending.delete(key);
        UX.draftPut(key, ''); UX.draftPut('code-side:' + id, '');
      }
    } catch (e) { fail(e); }
    loadList(true); if (CM.id === id && onCode()) loadSess();
  }

  // ---- 一次性引导 ----
  function guide() {
    if ($id('cm-guide')) return;
    const d = document.createElement('dialog');
    d.className = 'cm-guide'; d.id = 'cm-guide'; d.setAttribute('role', 'dialog'); d.setAttribute('aria-modal', 'true'); d.setAttribute('aria-labelledby', 'cm-guide-h');
    d.innerHTML = `<div class="cm-guide-box"><h2 id="cm-guide-h">Code 模式</h2>
      <p>在 Code 里，AI 可以直接改你选的文件夹。第一次试用可以先让它只看不改。</p>
      <ol>${UX.GUIDE_STEPS.map((x) => `<li>${esc(x)}</li>`).join('')}</ol>
      <p class="cm-guide-f">普通文件夹开聊前会自动存底，不满意能在「更改」里恢复。想看完改动、逐行批注再决定要不要合进去，或只有按量 API 密钥，请在左上角切到 <b>Flow</b>，点「新任务」。</p>
      <div class="cm-guide-a"><button type="button" class="btn sm" data-cm="playground">先拿练习文件夹试试</button><button type="button" class="lp-send cm-guide-ok" data-cm="guide-ok">知道了</button></div></div>`;
    d.addEventListener('cancel', (e) => { e.preventDefault(); guideClose(); });
    document.body.append(d); d.showModal();
    d.querySelector('.cm-guide-ok').focus();
  }
  async function usePlayground() {
    if (CM.pgBusy) return;
    const call = typeof globalThis.api === 'function' ? globalThis.api : null;
    if (!call) return toast('当前环境不支持创建练习文件夹', 'err');
    CM.pgBusy = true;
    paintPad();
    try {
      const r = await call('/api/practice-folder', { method: 'POST', body: {} });
      if (!r || !r.path) throw Error('没有拿到练习文件夹路径');
      guideClose();
      CM.env = 'local';
      CM.dir = r.path;
      put('lp.codeEnv', 'local');
      put('lp.codeDir', r.path);
      if (typeof loadFlow === 'function') loadFlow().catch(() => { /* 列表稍后会自动同步 */ });
      const t = $id('cm-input');
      if (t && r.example && !t.value.trim()) {
        t.value = r.example;
        t.dispatchEvent(new Event('input', { bubbles: true }));
        t.focus();
        t.setSelectionRange(t.value.length, t.value.length);
      }
      tip('已备好练习文件夹（含示例文档、脚本、两段短视频和字幕），可以直接发送或试试视频模板。');
      toast('已选中练习文件夹，可以直接发送试试', 'ok');
    } catch (e) {
      toast(friendlyErr(e), 'err');
    } finally {
      CM.pgBusy = false;
      paintPad(); paintPicks();
    }
  }
  function guideClose() { UX.guideDone(); const g = $id('cm-guide'); if (g) { g.close(); g.remove(); } $id('cm-input')?.focus(); }

  // ---- 弹出菜单（右键、「+」）：最多两层，↑↓ 选、→ 展开、← / Esc 退回 ----
  // 项：{ label, ic?, keys?, desc?, act?, dis?, why?, check?, sub?（项数组或返回数组的函数）, subHtml?/subInit?（自定义第二层）, sep?, head? }
  const MN = { L: [[], []], subOf: null, back: null, anchor: null };
  function itemsHtml(items, lvl) {
    return items.map((it, i) => (it.sep ? '<div class="cm-sep" role="separator"></div>' : it.head ? `<div class="cm-mh">${esc(it.head)}</div>`
      : `<button type="button" class="lp-mi" role="${it.check !== undefined ? 'menuitemradio' : 'menuitem'}" data-pop="${lvl}:${i}"${it.check !== undefined ? ` aria-checked="${Boolean(it.check)}"` : ''}${it.dis ? ' aria-disabled="true"' : ''}${it.sub || it.subHtml ? ' aria-haspopup="menu" aria-expanded="false"' : ''}${it.why || it.tip ? ` title="${esc(it.why || it.tip)}"` : ''}>${it.ic || ''}<span class="lp-mi-t">${esc(it.label)}${it.desc ? `<small>${esc(it.desc)}</small>` : ''}</span>${it.keys ? `<kbd>${esc(it.keys)}</kbd>` : ''}${it.check ? I.check : ''}${it.sub || it.subHtml ? '<span class="cm-more" aria-hidden="true">›</span>' : ''}</button>`)).join('');
  }
  function popEl(lvl) {
    const id = lvl ? 'cm-pop2' : 'cm-pop';
    let m = $id(id);
    if (!m) { m = document.createElement('div'); m.id = id; m.className = 'lp-pkm cm-pop'; m.setAttribute('role', 'menu'); m.hidden = true; document.body.append(m); }
    return m;
  }
  function place(m, at) {
    m.hidden = false; m.style.left = '0px'; m.style.top = '0px';
    const topMin = barHeight() + 8;
    m.style.maxHeight = Math.max(1, innerHeight - topMin - 8) + 'px';
    const w = m.offsetWidth, h = m.offsetHeight;
    let x, y;
    if (at.rect) {
      const r = at.rect;
      if (at.side) { x = r.right + 4 + w < innerWidth ? r.right + 4 : r.left - w - 4; y = r.top - 6; }
      else { x = at.alignRight ? r.right - w : r.left; y = !at.up && r.bottom + 6 + h < innerHeight ? r.bottom + 6 : r.top - h - 6; }
    } else { x = at.x; y = at.y + h > innerHeight - 8 ? at.y - h : at.y; }
    m.style.left = Math.max(8, Math.min(x, innerWidth - w - 8)) + 'px';
    m.style.top = Math.max(topMin, Math.min(y, innerHeight - h - 8)) + 'px';
  }
  function popMenu(items, at, label, anchor) {
    const back = document.activeElement && !document.activeElement.closest('.cm-pop') ? document.activeElement : MN.back;
    popClose(); closeMenu(); rowMenuClose();
    const m = popEl(0); MN.L[0] = items; MN.back = back; MN.anchor = anchor || null;
    m.setAttribute('aria-label', label || '菜单'); m.innerHTML = itemsHtml(items, 0);
    if (anchor) anchor.setAttribute('aria-expanded', 'true');
    place(m, at);
    m.querySelector('.lp-mi:not([aria-disabled="true"])')?.focus();
  }
  function popSub(row, focus) {
    const m2 = popEl(1), it = row ? MN.L[0][Number(row.dataset.pop.split(':')[1])] : null;
    document.querySelectorAll('#cm-pop [aria-haspopup]').forEach((b) => b.setAttribute('aria-expanded', String(b === row)));
    if (!it || !(it.sub || it.subHtml) || it.dis) { m2.hidden = true; MN.subOf = null; return; }
    if (MN.subOf !== row || m2.hidden) {
      MN.subOf = row; m2.setAttribute('aria-label', it.label);
      if (it.subHtml) { MN.L[1] = []; m2.innerHTML = it.subHtml(); } else { MN.L[1] = typeof it.sub === 'function' ? it.sub() : it.sub; m2.innerHTML = itemsHtml(MN.L[1], 1); }
      place(m2, { rect: row.getBoundingClientRect(), side: true });
      if (it.subInit) it.subInit(m2);
    }
    if (focus) m2.querySelector('input, .lp-mi:not([aria-disabled="true"])')?.focus();
  }
  function popClose(refocus) {
    let was = false;
    for (const id of ['cm-pop', 'cm-pop2']) { const m = $id(id); if (m && !m.hidden) { m.hidden = true; was = true; } }
    if (MN.anchor) { MN.anchor.setAttribute('aria-expanded', 'false'); MN.anchor = null; }
    MN.subOf = null;
    if (was && refocus && MN.back && MN.back.isConnected) MN.back.focus();
  }
  const popOpen = () => { const m = $id('cm-pop'); return Boolean(m && !m.hidden); };
  function popPick(b) {
    const [lvl, i] = b.dataset.pop.split(':').map(Number), it = MN.L[lvl] && MN.L[lvl][i]; if (!it) return;
    if (it.sub || it.subHtml) return popSub(b, true);
    if (it.dis) { if (it.why) hint(it.why); return; }
    popClose(true); if (it.act) it.act();
  }
  function subBack() { const r = MN.subOf; $id('cm-pop2').hidden = true; MN.subOf = null; if (r) { r.setAttribute('aria-expanded', 'false'); r.focus(); } }
  function popKey(e) {
    const inSub = Boolean(e.target.closest('#cm-pop2')), box = $id(inSub ? 'cm-pop2' : 'cm-pop');
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); return inSub ? subBack() : popClose(true); }
    if (e.target.tagName === 'INPUT' && !['ArrowDown', 'ArrowUp'].includes(e.key)) return;
    const L = [...box.querySelectorAll('.lp-mi')], k = L.indexOf(document.activeElement);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); e.stopPropagation(); if (L.length) L[(k + (e.key === 'ArrowDown' ? 1 : -1) + L.length) % L.length].focus(); }
    else if (e.key === 'ArrowRight' && !inSub && document.activeElement && document.activeElement.getAttribute('aria-haspopup')) { e.preventDefault(); popSub(document.activeElement, true); }
    else if (e.key === 'ArrowLeft' && inSub) { e.preventDefault(); subBack(); }
    else if (e.key === 'Tab') e.preventDefault(); // 焦点留在菜单里，Esc 出去
  }
  const atEl = (b, o) => ({ rect: b.getBoundingClientRect(), ...o });

  // 文件标签的偏好（截图 49–53）：文件树显示 / 位置、自动换行、制表符宽度，记在本机
  function fpref() {
    let o = {}; try { o = JSON.parse(get('lp.codeFilesPref', '{}')) || {}; } catch { /* 坏了就用默认 */ }
    return { tree: o.tree !== false, pos: ['auto', 'left', 'right'].includes(o.pos) ? o.pos : 'auto', wrap: o.wrap !== false, tab: [2, 4, 8].includes(o.tab) ? o.tab : 4 };
  }
  function fset(o) { put('lp.codeFilesPref', JSON.stringify({ ...fpref(), ...o })); const box = $id('cm-pv'); if (box) box.dataset.at = ''; paintSide(); }
  // 代码里的 #rgb / #rrggbb 前面画个小色块（截图 59）；跳过 &#123; 这种实体
  const swatch = (h, on) => (on ? h.replace(/(?<![&\w])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})(?![\w])/g, (m) => `<i class="cm-sw" style="background:${m}" aria-hidden="true"></i>${m}`) : h);
  const sideMax = () => get('lp.codeSideMax', '') === '1';
  function foldAll() {
    const F = CM.files, dirs = UX.fileTree(F.list || []).filter((r) => !r.file).map((r) => r.dir);
    const all = dirs.length && dirs.every((d) => F.fold.has(d));
    F.fold = all ? new Set() : new Set(dirs); paintSide();
    hint(all ? '文件夹都展开了' : '文件夹都折叠了');
  }
  function gotoFile() { if (!fpref().tree) fset({ tree: true }); if (CM.tab !== 'files') openTab('files'); setTimeout(() => { const i = $id('cm-ff'); if (i) { i.focus(); i.select(); } }, 0); }
  function filesMore(b) {
    const P = fpref();
    popMenu([
      { label: '转到文件或搜索', keys: 'Ctrl+P', act: gotoFile },
      { sep: 1 },
      { label: '显示文件树', keys: 'Ctrl+Shift+Y', check: P.tree, act: () => fset({ tree: !P.tree }) },
      { label: '文件树位置', desc: { auto: '自动', left: '左侧', right: '右侧' }[P.pos], sub: () => [['auto', '自动'], ['left', '左侧'], ['right', '右侧']].map(([v, l]) => ({ label: l, check: P.pos === v, act: () => fset({ pos: v, tree: true }) })) },
      { sep: 1 },
      { label: '折叠所有文件夹', act: foldAll },
      { sep: 1 },
      { label: '自动换行', check: P.wrap, act: () => fset({ wrap: !P.wrap }) },
      { label: '制表符宽度', desc: String(P.tab), sub: () => [2, 4, 8].map((n) => ({ label: String(n), check: P.tab === n, act: () => fset({ tab: n }) })) },
    ], atEl(b, { alignRight: true }), '文件查看设置', b);
  }
  async function copyOpen() { const f = CM.files.file; if (f && f.kind === 'text') return copy(f.text); toast('不是文本文件，复制不了内容', 'err'); }

  // 侧面板「+」（截图 48）：更改 / 文件 ┊ 侧边对话 / 后台任务
  function panelMenu(b) {
    const items = [];
    const allowed = UX.CODE_PANEL.filter((p) => (p.id !== 'files' || pCan('GET', '/flow/code/files')) && (p.id !== 'side' || pCan('POST', '/flow/code/side-chat')));
    allowed.forEach((p, i) => { if (i && p.grp !== allowed[i - 1].grp) items.push({ sep: 1 }); items.push({ label: p.name, ic: PANEL_IC[p.id], keys: p.keys, act: () => openTab(p.id) }); });
    popMenu(items, atEl(b), '在侧面板打开', b);
  }
  // 标签右键（截图 38–41）：关闭几种、重新排序、整个侧面板移到左 / 右 / 上 / 下
  const sidePos = () => (['left', 'right', 'top', 'bottom'].includes(get('lp.codeSidePos', '')) ? get('lp.codeSidePos', '') : 'right');
  function tabsOp(id, op) {
    const r = UX.codeTabsOp(CM.tabs, CM.tab, id, op);
    CM.tabs = r.tabs; CM.tab = r.cur || '';
    put('lp.codeTabs', JSON.stringify(CM.tabs)); put('lp.codeTab', CM.tab); paintPanels();
    if (op === 'left' || op === 'rightward') document.querySelector(`#cm-side .cm-tab[data-v="${id}"]`)?.focus();
  }
  function tabMenu(id, at) {
    const i = CM.tabs.indexOf(id), n = CM.tabs.length, pos = sidePos(), op = (o) => () => tabsOp(id, o);
    popMenu([
      { label: '关闭标签页', act: op('close') }, { label: '关闭其他标签页', act: op('others'), dis: n < 2 },
      { label: '关闭右侧标签页', act: op('right'), dis: i === n - 1 }, { label: '关闭所有标签页', act: op('all') },
      { sep: 1 },
      { label: '重新排序', sub: () => [{ label: '左移', act: op('left'), dis: i === 0 }, { label: '右移', act: op('rightward'), dis: i === n - 1 }] },
      { label: '移动到', sub: () => [['left', '左侧'], ['right', '右侧'], ['top', '顶部'], ['bottom', '底部']].map(([v, l]) => ({ label: l, check: pos === v, act: () => { put('lp.codeSidePos', v); paintPanels(); } })) },
    ], at, '标签页');
  }
  // 文件右键（截图 42）：作为上下文附加（@ 引用）、复制、下载
  const fullPath = (p) => { const c = (S0() || {}).cwd || CM.dir || '', win = /\\/.test(c); return c ? c.replace(/[\\/]+$/, '') + (win ? '\\' : '/') + (win ? p.replace(/\//g, '\\') : p) : p; };
  function attachRef(p) {
    const t = $id('cm-input'); if (!t || t.disabled) return hint('现在不能往输入框里加');
    const at = t.selectionStart ?? t.value.length, before = t.value.slice(0, at), ins = (before && !/\s$/.test(before) ? ' ' : '') + '@' + p + ' ';
    t.value = before + ins + t.value.slice(at); t.selectionStart = t.selectionEnd = at + ins.length;
    t.dispatchEvent(new Event('input', { bubbles: true })); t.focus();
  }
  async function fileGet(p) {
    const version = CM.version, page = LPT.version;
    const r = await api('file?' + q({ id: CM.id, path: p }));
    if (!onCode() || page !== LPT.version || version !== CM.version) throw Error('已切换页面，取消上一个文件的操作。');
    if (r?.path !== p) throw Error('收到的文件和所选文件不符，请重新选择。');
    if (r.kind === 'binary') throw Error('这里只能看到这个文件的大小，请到工作文件夹里打开原文件。');
    if (r.kind === 'text' ? typeof r.text !== 'string' : r.kind !== 'image' || !r.base64) throw Error('没读到文件内容，请重试。');
    return r;
  }
  async function copyContent(p) {
    try { const r = await fileGet(p); if (r.kind !== 'text') return toast('不是文本文件，复制不了内容', 'err'); copy(r.text); } catch (e) { fail(e); }
  }
  async function download(p) {
    try {
      const r = await fileGet(p);
      const blob = r.kind === 'text' ? new Blob([r.text], { type: r.mime || 'text/plain' }) : new Blob([Uint8Array.from(atob(r.base64), (c) => c.charCodeAt(0))], { type: r.mime || 'application/octet-stream' });
      const a = document.createElement('a'), u = URL.createObjectURL(blob);
      a.href = u; a.download = base(p); document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(u), 1000);
    } catch (e) { fail(e); }
  }
  function fileMenu(p, at) {
    if (!CM.id) return;
    const canReadFile = pCan('GET', '/flow/code/file');
    const items = [
      { label: '作为上下文附加', ic: I.clip, desc: '在输入框里 @ 引用这个文件', act: () => attachRef(p) },
      { label: '复制', sub: () => [{ label: '相对路径', desc: p, act: () => copy(p) }, { label: '完整路径', desc: fullPath(p), act: () => copy(fullPath(p)) }, { label: '文件名', act: () => copy(base(p)) }, ...(canReadFile ? [{ label: '文件内容', act: () => copyContent(p) }] : [])] },
    ];
    if (canReadFile) {
      items.push({ label: '在「文件」里打开', ic: I.file, act: () => openFile(p) }, { sep: 1 }, { label: '下载文件', act: () => download(p) });
    }
    popMenu(items, at, p);
  }
  // 消息右键（截图 43）：标记为章节 / 取消；复制；带去侧边对话
  function toggleChap(n) {
    const cur = chaps(); if (cur.has(n)) cur.delete(n); else cur.add(n);
    UX.metaSet(CM.id, { cchaps: [...cur].sort((a, b) => a - b) }); paintPad();
  }
  function msgMenu(el, at) {
    const n = Number(el.dataset.n), m = ((S0() || {}).msgs || []).find((x) => x.n === n); if (!m) return;
    const text = m.role === 'qa' ? (m.items || []).map((x) => x.question + '\n' + (Array.isArray(x.answer) ? x.answer.join('、') : x.answer)).join('\n\n') : shownText(m); // 附图的文字版不进复制（和气泡上的复制键一致）
    popMenu([
      { label: chaps().has(n) ? '取消章节' : '标记为章节', ic: I.chap, act: () => toggleChap(n) },
      { label: '复制', ic: I.copy, act: () => copy(text) },
      ...(m.role === 'assistant' && pCan('POST', '/flow/code/side-chat') ? [{ label: '带着这条开侧边对话', ic: I.side, act: () => { CM.sideMsgN = n; openTab('side'); setTimeout(() => $id('cm-sc-in')?.focus(), 0); } }] : []),
    ], at, '这条消息');
  }

  // ---- 输入框左下「+」（截图 33、35）：添加文件或照片 Ctrl+U、斜杠命令、插件 ----
  const TEXT_EXT = /\.(txt|md|markdown|json|jsonc|ya?ml|toml|ini|cfg|conf|env\.example|csv|tsv|log|xml|html?|css|scss|less|js|mjs|cjs|jsx|ts|tsx|vue|svelte|py|rb|go|rs|java|kt|c|h|cc|cpp|hpp|cs|php|sh|bash|ps1|bat|cmd|sql|gradle|properties|gitignore|dockerfile)$/i;
  function pickFiles() {
    if (!canAttach()) return toast('这一步要到电脑上做', 'warn');
    const t = $id('cm-input'); if (!t || t.disabled) return hint('现在不能附文件');
    const f = document.createElement('input'); f.type = 'file'; f.multiple = true;
    const version = CM.version;
    f.addEventListener('change', () => { if (version === CM.version && onCode()) attachFiles(f.files); });
    f.click();
  }
  // 文本文件直接贴进消息（和主控对话一样，64 KB 以内）；图片和其他二进制后端还收不了，说清楚怎么办
  // ---- 图片附件：先按原始字节上传拿 aid，发送时只带 aid ----
  const IMG_TYPES = /^image\/(png|jpeg|gif|webp)$/;
  function imgWhy(f) {
    if (!IMG_TYPES.test(f.type)) return '只能附 PNG / JPEG / GIF / WebP 图片';
    if (f.size > 5 * 1024 * 1024) return '超过 5 MB，缩小后再附';
    return '';
  }
  function announceImgs(text) {
    const sr = $id('cm-imgs-sr');
    if (sr) sr.textContent = text;
  }
  function bindImgsBar(el) {
    if (!el || boundImgsBars.has(el) || typeof el.addEventListener !== 'function') return;
    boundImgsBars.add(el);
    imgsHover = false;
    el.addEventListener('pointerenter', (e) => {
      if (e && e.pointerType === 'touch') return;
      imgsHover = true;
    });
    el.addEventListener('pointerleave', () => {
      imgsHover = false;
      flushDueImgs();
    });
  }
  function flushDueImgs() {
    for (const [it, rm] of [...removedImgs.entries()]) {
      if (rm.due && !rm.collapsing) startCollapseImg(it);
    }
  }
  function uploadImg(it, f, key) {
    it._file = f;
    it._err = '';
    return (window.LoopPhone ? window.LoopPhone.fetch : fetch)('/api/vps/flow/code/attach?' + q({ name: it.name }), { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: f })
      .then(async (r) => { const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || 'HTTP ' + r.status); return j; })
      .then((j) => {
        if (!j?.aid) throw Error('图片没上传成功，请再试一次');
        it.aid = j.aid;
        delete it._file;
        delete it._err;
        if (attachments(key).includes(it) && key === dk()) paintImgs();
      })
      .catch((e) => {
        const msg = friendlyErr(e);
        if (!attachments(key).includes(it)) return;
        if (isRemovedImg(it)) { it._err = msg; return; }
        dropImg(it, key);
        toast(it.name + '：' + msg, 'err');
      });
  }
  function addImg(f, key = dk(), plain = '') {
    const it = { aid: '', name: f.name || '截图.png', size: f.size, url: URL.createObjectURL(f) };
    const tbl = plain ? tableBlock(it.name, plain) : ''; if (tbl) it.tbl = tbl;
    attachments(key).push(it); if (key === dk()) paintImgs();
    uploadImg(it, f, key);
  }
  function restoreImgs(list, key, blocks = []) {
    const left = blocks.slice();
    for (const x of list) {
      const it = { aid: x.aid, name: x.name, size: x.size, url: '' };
      let bi = left.findIndex((b) => b.startsWith(TBL_HEAD + String(x.name || '').replace(/[〕\n]/g, ' ') + '〕'));
      if (bi < 0 && left.length && list.length === blocks.length) bi = 0; // 名字被服务端改过：一图一段时按顺序挂
      if (bi >= 0) it.tbl = left.splice(bi, 1)[0];
      attachments(key).push(it);
      api('attach?' + q({ aid: x.aid })).then((r) => { it.url = 'data:' + r.mime + ';base64,' + r.base64; if (attachments(key).includes(it) && key === dk()) paintImgs(); }, () => { /* 缩略图读不到不影响发送 */ });
    }
    if (key === dk()) paintImgs();
  }
  function softRemoveImg(it, key = dk(), srcBtn = null) {
    const L = attachments(key);
    if (!it || !L.includes(it) || isRemovedImg(it)) return;
    const card = srcBtn?.closest?.('.cm-img');
    const rectW = card && typeof card.getBoundingClientRect === 'function' ? Math.round(card.getBoundingClientRect().width) : 0;
    const rm = { key, id: ++rmImgSeq, due: false, collapsing: false, timer: 0, collapseTimer: 0, width: rectW > 0 ? rectW : 0 };
    removedImgs.set(it, rm);
    rm.timer = setTimeout(() => {
      rm.timer = 0;
      rm.due = true;
      if (!imgsHover || rm.key !== dk()) startCollapseImg(it);
    }, 4000);
    announceImgs(`已移除 ${it.name || '附件'}，可以撤销`);
    if (key === dk()) paintImgs(rm.id);
  }
  function startCollapseImg(it) {
    const rm = removedImgs.get(it);
    if (!rm || rm.collapsing) return;
    if (rm.key !== dk() || reducedMotion()) return commitRemoveImg(it);
    rm.collapsing = true;
    paintImgs();
    rm.collapseTimer = setTimeout(() => {
      rm.collapseTimer = 0;
      commitRemoveImg(it);
    }, 180);
  }
  function commitRemoveImg(it, { restoreFocus = true } = {}) {
    const rm = removedImgs.get(it);
    if (!rm) return;
    clearTimeout(rm.timer); clearTimeout(rm.collapseTimer);
    removedImgs.delete(it);
    const ae = document.activeElement;
    const wasOnUndo = Boolean(ae && (ae.dataset?.rm === String(rm.id) || ae.closest?.(`[data-rm="${rm.id}"]`)));
    dropImg(it, rm.key);
    if (restoreFocus && rm.key === dk() && wasOnUndo) $id('cm-input')?.focus();
  }
  function commitRemovedImgs(key) {
    for (const [it, rm] of [...removedImgs.entries()]) {
      if (key === undefined || rm.key === key) commitRemoveImg(it, { restoreFocus: false });
    }
    imgsHover = false;
  }
  function undoImg(rmId) {
    let found = null, rm = null;
    for (const [it, st] of removedImgs.entries()) {
      if (String(st.id) === String(rmId)) { found = it; rm = st; break; }
    }
    if (!found || !rm) return;
    clearTimeout(rm.timer); clearTimeout(rm.collapseTimer);
    removedImgs.delete(found);
    if (found._err && found._file && !found.aid) uploadImg(found, found._file, rm.key);
    announceImgs(`已恢复 ${found.name || '附件'}`);
    if (rm.key === dk()) {
      paintImgs();
      const idx = attachments(rm.key).indexOf(found);
      const btn = $id('cm-imgs')?.querySelector?.(`[data-cm="img-x"][data-i="${idx}"]`);
      (btn || $id('cm-input'))?.focus?.();
    }
  }
  function dropImg(it, key = dk()) {
    const rm = removedImgs.get(it);
    if (rm) { clearTimeout(rm.timer); clearTimeout(rm.collapseTimer); removedImgs.delete(it); }
    delete it._file; delete it._err;
    const L = attachments(key), i = L.indexOf(it); if (i < 0) return;
    if (it.url?.startsWith('blob:')) URL.revokeObjectURL(it.url);
    L.splice(i, 1); if (key === dk()) paintImgs();
  }
  function paintImgs(focusRmId = 0) {
    const el = $id('cm-imgs'); if (!el) return;
    if (!canAttach()) { el.hidden = true; paintSend(); return; }
    bindImgsBar(el);
    const ae = document.activeElement;
    const keepRm = focusRmId || (ae?.dataset?.rm ? Number(ae.dataset.rm) : 0);
    el.hidden = !CM.pend.length;
    const html = CM.pend.map((x, i) => {
      const rm = removedImgs.get(x);
      if (rm) {
        const wStyle = rm.width ? ` style="width:${rm.width}px"` : '';
        return `<span class="cm-img cm-img-rm${rm.collapsing ? ' collapsing' : ''}" data-rm-slot="${rm.id}"${wStyle}><button type="button" class="cm-img-undo" data-cm="img-undo" data-rm="${rm.id}" aria-label="已移除 ${esc(x.name || '附件')}，可以撤销"><span class="cm-img-rm-t">已移除</span><span class="cm-img-rm-sep" aria-hidden="true"> · </span><span class="cm-img-rm-u">撤销</span></button></span>`;
      }
      const sz = UX.byteText(x.size);
      return `<span class="cm-img${x.aid ? '' : ' up'}" data-i="${i}" title="${esc(x.name)}${sz ? ' · ' + sz : ''}"><img src="${esc(x.url)}" alt="${esc(x.name)}">${sz && x.aid ? `<span class="cm-img-s">${sz}</span>` : ''}<button type="button" class="cm-img-x" data-cm="img-x" data-i="${i}" aria-label="去掉 ${esc(x.name)}">×</button></span>`;
    }).join('');
    setH(el, html);
    if (keepRm) el.querySelector?.(`[data-rm="${keepRm}"]`)?.focus?.();
    paintSend();
  }
  // plain：粘贴时剪贴板里和图片一起来的文字（A2），挂在第一张收下的图上
  async function attachFiles(files, plain = '') {
    const t = $id('cm-input'); if (!t || t.disabled) return;
    const key = dk(), version = CM.version, page = LPT.version;
    const value = t.value, start = t.selectionStart, end = t.selectionEnd;
    const here = () => key === dk() && onCode() && t === $id('cm-input') && version === CM.version && page === LPT.version;
    const add = [], skip = [];
    for (const f of [...files]) {
      if (/^image\//.test(f.type)) { const why = imgWhy(f); if (why) skip.push(`${f.name || '截图'}：${why}`); else { addImg(f, key, plain); plain = ''; } continue; }
      if (!/^text\//.test(f.type) && !TEXT_EXT.test(f.name || '')) { skip.push(`${f.name}：只能附文本文件；别的放进工作目录后用 @ 引用`); continue; }
      if (f.size > 64 * 1024) { skip.push(`${f.name}：超过 64 KB，放进工作目录后用 @ 引用，让它自己读`); continue; }
      let text;
      try { text = await f.text(); } catch { skip.push(f.name + '：没读到，重新选一次'); }
      if (!here()) return toast('已切换会话，未读完的文件没有添加，请回原会话重新选择。', 'warn');
      if (t.disabled || value !== t.value || start !== t.selectionStart || end !== t.selectionEnd) return toast('输入框或选中的文字变了，未插入文本附件，请重新选文件。', 'warn');
      if (text === undefined) continue;
      const lang = (String(f.name).match(/\.([a-z0-9]+)$/i) || [])[1] || '', fence = /```/.test(text) ? '````' : '```';
      add.push(`附件：${f.name}\n${fence}${lang}\n${text.replace(/\n$/, '')}\n${fence}\n`);
    }
    if (add.length) {
      const s = t.selectionStart ?? t.value.length, before = t.value.slice(0, s), ins = (before && !before.endsWith('\n') ? '\n' : '') + add.join('\n');
      const full = before + ins + t.value.slice(t.selectionEnd ?? s);
      if (full.length > CODE_MAX) return toast('加上附件会超过 40000 字符，未加入文本。请分开发，或把文件放到工作目录后用 @ 引用。', 'err');
      t.value = full; t.selectionStart = t.selectionEnd = s + ins.length;
      t.dispatchEvent(new Event('input', { bubbles: true })); t.focus();
      toast(`已附上 ${add.length} 个文件`, 'ok');
    }
    if (skip.length) toast(skip.join('\n'), 'err');
  }
  function slashStart() {
    const t = $id('cm-input'); if (!t || t.disabled) return;
    if (!t.value.startsWith('/')) t.value = '/' + t.value;
    t.focus(); t.setSelectionRange(1, 1);
    t.dispatchEvent(new Event('input', { bubbles: true }));
  }
  // 插件（截图 35）：这家装了哪些插件 / Skills / MCP，可搜；每条带开关（停用 / 启用，走 tools-disable / tools-enable）；装卸在插件页
  const TOOL_KIND = { skill: 'Skill', mcp: 'MCP', plugin: '插件', cmd: '命令' };
  // 插件清单跟着会话所在的机器走：本机 = local-pc 节点，节点环境 = 那台节点
  const toolsNode = () => { const e = curEnv(); return e === 'local' ? 'local-pc' : e.startsWith('node:') ? e.slice(5) : ''; };
  async function loadTools() {
    if (CM.toolsBusy) return; CM.toolsBusy = true;
    const node = toolsNode();
    try { CM.tools = await vps('/flow/tools' + (node ? '?' + q({ node }) : '')); CM.tools.node = node; } catch (e) { CM.tools = { err: '读不到插件清单：' + friendlyErr(e), node }; }
    CM.toolsBusy = false;
    plugPaint();
  }
  // 重画插件列表；键盘切过的那个开关（CM.plugFocus）画好后把焦点放回去
  function plugPaint() {
    const l = $id('cm-plug-l'); if (!l) return;
    l.innerHTML = pluginRows(($id('cm-plug-q') || {}).value || '');
    const k = CM.plugFocus; if (!k || CM.plugBusy) return;
    const b = [...l.querySelectorAll('[data-cm="plug-sw"]')].find((x) => x.dataset.key === k);
    CM.plugFocus = ''; b?.focus();
  }
  function pluginRows(qx) {
    if (!CM.tools || CM.tools.node !== toolsNode()) { CM.tools = null; loadTools(); return '<p class="cm-none">读取中…</p>'; }
    if (CM.tools.err) return `<p class="cm-none">${esc(CM.tools.err)}</p><button type="button" class="btn sm" data-cm="plug-retry">重新读取</button>`;
    const ex = CM.exec, have = (CM.tools.matrix || []).filter((r) => ['have', 'login', 'off'].includes(((r.cells || {})[ex] || {}).status));
    const L = have.filter((r) => !qx || String(r.name || r.key).toLowerCase().includes(qx.trim().toLowerCase()));
    if (!L.length) return `<p class="cm-none">${have.length ? '没有对得上的' : exName(ex) + ' 还没装插件、Skills 或 MCP'}</p>`;
    // 单条开关：claude.ai 账号连接器（login）开关在 claude.ai，只显示不给开关
    return L.slice(0, 80).map((r) => {
      const c = (r.cells || {})[ex] || {}, on = c.status !== 'off', busy = CM.plugBusy === r.key;
      const sw = c.status === 'login' ? '<span class="s">账号自带</span>'
        : `<button type="button" class="cm-psw" role="switch" aria-checked="${on}" aria-label="${on ? '停用' : '启用'} ${esc(r.name || r.key)}" data-cm="plug-sw" data-key="${esc(r.key)}"${busy || CM.plugBusy ? ' disabled' : ''}><i></i></button>`;
      return `<div class="cm-plug-r${on ? '' : ' off'}" title="${esc(r.key || r.name)}${(c.offSlots || []).length ? ' · 停用了 ' + esc(c.offSlots.join('、')) : ''}">${I.plug}<span class="t">${esc(r.name || r.key)}</span>${r.kind ? `<span class="cm-tag">${esc(TOOL_KIND[r.kind] || r.kind)}</span>` : ''}${sw}</div>`;
    }).join('');
  }
  // 开关一条：停用 / 启用都要窗口签名（服务端照插件页的规矩），改完重读清单；新开的会话才生效
  async function plugToggle(key) {
    const r = ((CM.tools && CM.tools.matrix) || []).find((x) => x.key === key); if (!r || CM.plugBusy) return;
    const c = (r.cells || {})[CM.exec] || {}, action = c.status === 'off' ? 'tools-enable' : 'tools-disable', node = toolsNode();
    const l0 = $id('cm-plug-l'); CM.plugFocus = l0 && l0.contains(document.activeElement) ? key : '';
    CM.plugBusy = key; plugPaint();
    try {
      const res = await vps('/flow/tools', { method: 'POST', body: { ...(node && { node }), action, key, to: [CM.exec] } });
      if (!res.ok) toast(((res.errors || [])[0] || {}).error || '没改成', 'err');
      else if (!(res.applied || []).length) toast(((res.skipped || [])[0] || {}).why || '这家没有可改的', 'err');
      else toast(`已${action === 'tools-enable' ? '启用' : '停用'} ${r.name || key}：新开的会话生效`);
    } catch (e) { fail(e); }
    CM.plugBusy = ''; CM.tools = null; loadTools();
  }
  const pluginHtml = () => {
    if (CM.tools?.err) CM.tools = null; // 上次没读到：重新打开就重读
    return `<div class="cm-plug"><input type="search" class="lp-ff" id="cm-plug-q" placeholder="搜索插件" aria-label="搜索插件" autocomplete="off" spellcheck="false">
    <div class="cm-plug-l" id="cm-plug-l">${pluginRows('')}</div><div class="cm-sep"></div>
    <button type="button" class="lp-mi" data-cm="plug-manage">${I.plug}<span class="lp-mi-t">管理插件<small>装、卸、同步到别家在插件页</small></span>${I.ext}</button></div>`;
  };
  const pluginInit = (m2) => { const i = m2.querySelector('#cm-plug-q'); if (i) i.addEventListener('input', () => { $id('cm-plug-l').innerHTML = pluginRows(i.value); }); };
  function plusMenu(b, sub) {
    const items = [];
    if (canAttach()) items.push({ label: '添加文件或照片', ic: I.clip, keys: 'Ctrl+U', act: pickFiles });
    items.push({ label: '斜杠命令', ic: I.slash, act: slashStart });
    if (pCan('POST', '/flow/tools')) items.push({ label: '插件', ic: I.plug, subHtml: pluginHtml, subInit: pluginInit });
    popMenu(items, atEl(b, { up: true }), '添加', b);
    if (sub === 'plugin') {
      const idx = items.findIndex((it) => it.label === '插件');
      if (idx >= 0) popSub(document.querySelector(`#cm-pop [data-pop="0:${idx}"]`), true);
    }
  }

  // ---- 输入框的 / 菜单（loop-composer.js 来取）：回环动作 + 这家 CLI 的命令 ----
  // §6c：/ 菜单里这家 CLI 的命令以它自己报的清单为准；会话开始前也能拿（后端缓存或空跑探一次）
  function cmdList() {
    const s = S0(), key = s ? 'id:' + s.id + ':' + (s.init ? s.init.at || 1 : 0) : [CM.exec, curEnv(), CM.dir].join('|');
    // 读失败的只记 10 秒：过后再打开 / 菜单就重读（重读期间先照旧显示失败原因）
    const had = CM.cmdL && CM.cmdL.key === key ? CM.cmdL : null;
    if (had && !(had.failAt != null && Date.now() - had.failAt > 10000)) return had.v;
    if (CM.cmdQ !== key) {
      CM.cmdQ = key;
      const qp = s ? { id: s.id } : { executor: CM.exec, env: curEnv(), ...(CM.dir && { cwd: CM.dir }) };
      api('commands?' + q(qp)).then((v) => { CM.cmdL = { key, v }; }, (e) => { CM.cmdL = { key, failAt: Date.now(), v: { executor: CM.exec, commands: [], termCommands: [], why: '命令清单读不到：' + friendlyErr(e) } }; })
        .finally(() => { if (CM.cmdQ === key) CM.cmdQ = ''; document.dispatchEvent(new CustomEvent('lp-code-cmds')); });
    }
    return had ? had.v : null; // 还在读：菜单先写「正在读…」，到了再重画
  }
  function cmds() {
    const s = S0(), C = UX.codeCmds(CM.exec, CM.caps, s, Boolean(window.lpBug), cmdList(), Boolean(window.flowMemory) && !inPhone());
    const lastUser = () => [...((s && s.msgs) || [])].reverse().find((m) => m.role === 'user');
    const version = CM.version;
    const L = {
      btw: (arg) => { openTab('side'); if (arg) sideAsk(arg); else setTimeout(() => $id('cm-sc-in')?.focus(), 0); },
      rewind: () => { const m = lastUser(); if (m) rewind(m.n); },
      model: () => openMenu($id('cm-pk-model')),
      effort: () => { openMenu($id('cm-pk-model')); openFam(CM.exec, true); },
      permissions: () => openMenu($id('cm-pk-perm')),
      plan: () => { if (inPhone() && S0()?.running) return hint('这一轮结束再换'); pick('perm', 'plan'); hint('已切到计划档：先只读、出计划'); },
      diff: () => openTab('changes'), files: () => openTab('files'),
      context: () => { const b = $id('cm-ctxu'); if (b && !b.hidden) { if (CM.menu !== 'ctx') openMenu(b); } else hint('这个会话还没有上下文用量：发一条消息后再看'); },
      plugin: () => plusMenu($id('cm').querySelector('[data-cm="attach"]'), 'plugin'),
      skills: () => {
        const sk = ((s && s.init && s.init.skills) || []);
        popMenu(sk.length ? sk.map((x) => ({ label: '/' + x.name, desc: x.desc || '', act: () => { const t = $id('cm-input'); t.value = '/' + x.name + ' '; t.dispatchEvent(new Event('input', { bubbles: true })); t.focus(); } }))
          : [{ label: '这次会话没加载 Skills', dis: true }], atEl($id('cm-input'), { up: true }), 'Skills');
      },
      rename: async (arg) => {
        let title = String(arg || '').trim();
        if (!title || title.length > 80) title = await askName(title || s?.title || '');
        if (!title || !s?.id || !onCode() || version !== CM.version || s.id !== S0()?.id) return false;
        const r = await act({ action: 'rename', title });
        loadList(true);
        return r?.id === s.id;
      },
      terminal: () => act({ action: 'terminal' }, '终端窗口已打开，聊完关掉窗口回这里'),
      stop: () => stop(), new: () => newSession(), feedback: () => window.lpBug && lpBug.open(),
    };
    const gate = {
      btw: () => pCan('POST', '/flow/code/side-chat'),
      rewind: () => pCan('POST', '/flow/code/revert', 'rewind'),
      model: () => !s || pCan('POST', '/flow/code/session', 'set'),
      effort: () => !s || pCan('POST', '/flow/code/session', 'set'),
      permissions: () => !s || pCan('POST', '/flow/code/session', 'set'),
      plan: () => !s || pCan('POST', '/flow/code/session', 'set'),
      files: () => pCan('GET', '/flow/code/files'),
      plugin: () => pCan('POST', '/flow/tools'),
      rename: () => pCan('POST', '/flow/code/session', 'rename'),
      terminal: () => pCan('POST', '/flow/code/session', 'terminal'),
      stop: () => pCan('POST', '/flow/code/session', 'stop'),
      new: () => pCan('POST', '/flow/code/session', 'create'),
    };
    for (const a of C.acts) {
      a.local = L[a.id];
      if (a.enabled && gate[a.id] && !gate[a.id]()) { a.enabled = false; a.why = '这一步要到电脑上做'; }
    }
    return { ...C, name: exName(CM.exec) };
  }

  // ---- 事件 ----
  const copy = (text) => copyText(text || '');
  function speak(n) {
    const ss = window.speechSynthesis; if (!ss) return toast('这个浏览器不能朗读', 'err');
    ss.cancel();
    if (CM.speaking === n) { CM.speaking = 0; return paintPad(); }
    const tmp = document.createElement('div'); tmp.innerHTML = md(TXT.get(n) || '');
    const u = new SpeechSynthesisUtterance(tmp.textContent || ''); u.lang = 'zh-CN';
    u.onend = u.onerror = () => { if (CM.speaking === n) { CM.speaking = 0; paintPad(); } };
    CM.speaking = n; ss.speak(u); paintPad();
  }
  function pinReply(n) {
    const s = S0(); if (!s) return;
    const cur = new Set((UX.metaGet()[s.id] || {}).cpins || []);
    if (cur.has(n)) cur.delete(n); else cur.add(n);
    UX.metaSet(s.id, { cpins: [...cur].sort((a, b) => a - b) }); CM.html = {}; paintPad();
  }
  async function addRepo() {
    const s = S0(); if (!s) return;
    const dir = await pickDir(); if (!dir) return;
    const r = await act({ action: 'add-dir', cwd: dir });
    if (r) toast(s.turnsCount ? '已加成只读参考目录' : '已换工作目录', 'ok');
  }
  document.addEventListener('click', (e) => {
    const pb = e.target.closest?.('#cm-pop [data-pop], #cm-pop2 [data-pop]'); if (pb) return popPick(pb);
    if (popOpen() && !e.target.closest?.('#cm-pop, #cm-pop2') && !(MN.anchor && MN.anchor.contains(e.target))) popClose();
    // 浮着的活动面板：点外面就收（点按钮本身交给下面的开合）
    if (actPop() && !e.target.closest?.('#cm-act, [data-cm="act"], .cm-pop, #dlg')) { setPanelOpen('act', false); paintPanels(); }
    const b = e.target.closest?.('[data-cm]');
    if (!e.target.closest?.('#cm-rowm')) rowMenuClose();
    if (!b) { if (CM.menu && !e.target.closest?.('#cm-pkm, #cm-pkm2')) closeMenu(); return; }
    const k = b.dataset.cm, n = Number(b.dataset.n) || 0;
    if (k === 'guide-ok') return guideClose();
    if (k === 'playground') return usePlayground();
    if (k === 'reload-list') return loadList(true);
    if (k === 'reload') return refresh();
    if (k === 'add-media') {
      const s = S0();
      if (s?.cwd && !s.node && (!s.env || s.env === 'local')) window.lpAddProject(s.cwd).then(v => {
        if (v && onCode() && CM.id === s.id) paintPad();
      });
      return;
    }
    if (k === 'video') {
      const { env, dir, exec } = CM;
      return window.LPTemplates.open(b.dataset.v, { env, dir, prefer: exec,
        current: () => onCode() && !CM.id && CM.env === env && CM.dir === dir });
    }
    if (k === 'eg') { // 示范胶囊：只填草稿，不直接发
      const ex = UX.CODE_EXAMPLES[Number(b.dataset.i)], t = $id('cm-input'); if (!ex || !t) return;
      t.value = (t.value ? t.value + '\n\n' : '') + ex[1]; t.dispatchEvent(new Event('input', { bubbles: true })); t.focus();
      const placeholder = '（把报错贴在这里）';
      t.setSelectionRange(t.value.length - (ex[1].endsWith(placeholder) ? placeholder.length : 0), t.value.length); return;
    }
    if (b.getAttribute('aria-disabled') === 'true' && k !== 'env' && k !== 'dir') return;
    if (k === 'narrow-back') return narrowBack();
    if (k === 'narrow-new') { if (!pCan('POST', '/flow/code/session', 'create')) return toast('这一步要到电脑上做', 'warn'); return newSession(true); }
    if (k === 'narrow-changes') { if (panelOpen('side') && CM.tab === 'changes') { setPanelOpen('side', false); return paintPanels(); } return openTab('changes'); }
    if (k === 'open') return openSess(b.dataset.v);
    if (k === 'toast-open') { b.closest?.('.cm-toast-go')?.remove?.(); return openSess(b.dataset.v); }
    if (k === 'row-menu') { e.stopPropagation(); const r = b.getBoundingClientRect(); return rowMenu(b.dataset.v, r.right - 4, r.bottom + 2); }
    if (k.startsWith('row-')) return rowAct(k);
    if (k === 'menu') return openMenu(b);
    if (k === 'q-all') { closeMenu(); return go('claude'); }
    if (k === 'qb-refresh') return qbarRefresh();
    if (k === 'model-retry') { loadModels(CM.fam); return renderSub(); }
    if (k === 'fam') return openFam(b.dataset.v, true);
    if (k === 'fam-back') { const prev = CM.fam; CM.fam = null; renderMenu(false); return document.querySelector(`#cm-pkm [data-cm="fam"][data-v="${prev}"]`)?.focus?.(); }
    if (k === 'pick-dir') return pickDir().then((d) => { if (d) { CM.dir = d; put('lp.codeDir', d); tip(''); paintPad(); paintPicks(); } });
    if (k === 'gh-connect') { closeMenu(); return window.lpGithub?.connect({ onDone: (r) => { if (CM.env !== 'local' || S0()) return; CM.dir = r.path; put('lp.codeDir', r.path); tip(''); paintPad(); paintPicks(); if (typeof loadFlow === 'function') loadFlow(); } }); }
    if (['env', 'dir', 'model', 'effort', 'perm'].includes(k)) return pick(k, b.dataset.v, b);
    if (k === 'act') return togglePanel('act');
    if (k === 'side-toggle') return togglePanel('side');
    if (k === 'send') return send();
    if (k === 'stop') return stop();
    if (k === 'attach') { if (MN.anchor === b) return popClose(true); return plusMenu(b); }
    if (k === 'img-x') { const it = CM.pend[Number(b.dataset.i)]; if (it) softRemoveImg(it, dk(), b); return; }
    if (k === 'img-undo') { if (e.detail > 1) return; return undoImg(b.dataset.rm); }
    if (k === 'uimg') { const im = b.querySelector('img'); if (im) bigImg(im.alt, im); return; }
    if (k === 'plug-manage') { popClose(); return window.lpTools ? lpTools.open() : hint('插件页还没加载'); }
    if (k === 'plug-sw') return plugToggle(b.dataset.key);
    if (k === 'plug-retry') { CM.tools = null; plugPaint(); return $id('cm-plug-q')?.focus(); }
    if (k === 'term') { const s = S0(); return act({ action: 'terminal' }, !s?.node ? '终端窗口已打开，聊完关掉窗口回这里' : s.node === 'local-pc' ? '终端窗口已打开，聊完回来点「聊完了，补回来」' : '命令在上面，复制到节点上运行'); }
    if (k === 'term-copy') return copy((S0()?.nodeTerm || {}).cmd);
    if (k === 'term-import') return act({ action: 'terminal-import' }, '终端里聊的已补进来');
    if (k === 'reject-reason-toggle') {
      const aid = b.dataset.request || '';
      const open = CM.rejectWhyAid !== aid;
      CM.rejectWhyAid = open ? aid : '';
      if (!open) CM.rejectWhyText = '';
      paintPad();
      if (open) {
        const inp = $id('cm-rej-reason');
        if (inp) { inp.value = CM.rejectWhyText || ''; inp.focus?.(); }
      } else {
        document.querySelector('#cm-request [data-cm="reject-reason-toggle"]')?.focus?.();
      }
      return;
    }
    if (k === 'reject-reason-cancel') {
      CM.rejectWhyAid = ''; CM.rejectWhyText = '';
      paintPad();
      document.querySelector('#cm-request [data-cm="reject-reason-toggle"]')?.focus?.();
      return;
    }
    if (k === 'approve') {
      const dec = b.dataset.v;
      if (dec === 'reject' && inPhone()) {
        const rEl = $id('cm-rej-reason');
        const reason = String(rEl ? rEl.value : CM.rejectWhyText || '').trim().slice(0, 200);
        return decide(b, 'approve', { decision: dec, ...(reason ? { reason } : {}) });
      }
      return decide(b, 'approve', { decision: dec });
    }
    if (k === 'plan-go') return act({ action: 'plan-execute', permMode: ($id('cm-plan-perm') || {}).value || 'ask' });
    if (k === 'plan-revise') { const t = $id('cm-input'); if (t) t.focus(); return hint('在这里说哪里要改，发出去还是计划档'); }
    if (k === 'plan-drop') return act({ action: 'plan-discard' });
    if (['unq', 'q-send', 'q-hold'].includes(k)) return queueAct(k, b);
    if (k === 'copy') return copy(TXT.get(n));
    if (k === 'pin') return pinReply(n);
    if (k === 'speak') return speak(n);
    if (k === 'side-ask') { CM.sideMsgN = n; openTab('side'); return setTimeout(() => $id('cm-sc-in')?.focus(), 0); }
    if (k === 'sc-unref') { CM.sideMsgN = 0; return paintSide(); }
    if (k === 'goto') { const el = document.querySelector(`#cm-pad .lp-msg[data-n="${n}"]`); if (el) { openAround(el); el.scrollIntoView({ block: 'center', behavior: 'smooth' }); el.focus({ preventScroll: true }); } return; }
    if (k === 'rewind') return rewind(n);
    if (k === 'rewind-undo') { const t = b.closest?.('.cm-toast-undo') || null; if (t?._done) return; return rewindUndo(b, t); }
    if (k === 'fork') return forkAt(n);
    if (k === 'fork-src') return openSess(b.dataset.v);
    if (k === 'fork-back') return bringBack();
    if (k === 'edit') { CM.editN = n; paintPad(); const ta = $id('cm-edit'); if (ta) { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); } return; }
    if (k === 'edit-cancel') { CM.editN = 0; return paintPad(); }
    if (k === 'edit-save') return editSave(n);
    if (k === 'img') return bigImg(b.dataset.v);
    if (k === 'chg-open') return jumpDiff(b.dataset.v, b.dataset.turn);
    if (k === 'revert-file') return revertFile(b.dataset.v, b.dataset.turn || '', b);
    if (k === 'revert-turn') return revertTurn(b.dataset.v, b);
    if (k === 'skip-snap') { b.disabled = true; return act({ action: 'skip-snap' }, '这一轮先不存底：AI 可以直接改文件，这一轮的改动不能一键恢复'); }
    if (k === 'folder-nosnap') { b.disabled = true; const on = b.dataset.v === '1'; return act({ action: 'folder-nosnap', on }, on ? '这个文件夹以后都不存底；想改回来，点会话里的「恢复存底」' : '已恢复存底：下一轮开始照常存底'); }
    if (k === 'add-repo') return addRepo();
    if (k === 'add-gh') { // 活动面板「从 GitHub 克隆…」：克隆完照「添加存储库」加进当前会话（会话换了就只留在项目里）
      const s = S0(); if (!s) return;
      return window.lpGithub?.connect({ onDone: async (r) => {
        if (!r?.path || CM.id !== s.id) return;
        if (await act({ action: 'add-dir', cwd: r.path })) toast(s.turnsCount ? '已加成只读参考目录' : '已换工作目录', 'ok');
      } });
    }
    if (k === 'env-set') { LPT.leave(); return typeof go === 'function' && go('settings'); }
    if (k === 'panel' || k === 'tab') return openTab(b.dataset.v);
    if (k === 'tab-x') return closeTab(b.dataset.v);
    if (k === 'tab-new') { if (MN.anchor === b) return popClose(true); return panelMenu(b); }
    if (k === 'view-retry') { CM.view.key = ''; return paintSide(); }
    if (k === 'files-retry') { CM.files.key = ''; CM.files.err = ''; return paintSide(); }
    if (k === 'vscope') { CM.view.scope = b.dataset.v; CM.view.key = ''; CM.view.data = null; return paintSide(); }
    if (k === 'act-chg') { // 活动面板「变更」：看整个会话的改动（点的是文件就滚到那个文件）
      if (CM.view.scope !== 'session') { CM.view.scope = 'session'; CM.view.key = ''; CM.view.data = null; }
      CM.view.want = b.dataset.v || '';
      return openTab('changes');
    }
    if (k === 'vjump') { CM.view.want = b.dataset.v; if (CM.tab !== 'changes') return openTab('changes'); return paintSide(); }
    if (k === 'vfold') return vfToggle(b.dataset.v);
    if (k === 'vfold-all') return vfAll(Boolean(b.dataset.v));
    if (k === 'vn-add') return vnStart(e.shiftKey);
    if (k === 'vn-ok') return vnCommit();
    if (k === 'vn-cancel') return vnClose();
    if (k === 'vn-x') return vnDel(b.dataset.v);
    if (k === 'vn-go') return vnGo(b.dataset.v);
    if (k === 'f-open') return openFile(b.dataset.v);
    if (k === 'f-dir') { const F = CM.files; if (F.fold.has(b.dataset.v)) F.fold.delete(b.dataset.v); else F.fold.add(b.dataset.v); return paintSide(); }
    if (k === 'f-more') { if (MN.anchor === b) return popClose(true); return filesMore(b); }
    if (k === 'f-tree') return fset({ tree: !fpref().tree });
    if (k === 'f-foldall') return foldAll();
    if (k === 'f-copy') return copyOpen();
    if (k === 'side-max') { put('lp.codeSideMax', sideMax() ? '' : '1'); return paintPanels(); }
    if (k === 'pv-mode') { CM.files.mode[CM.files.path] = b.dataset.v; paintSide(); return; }
  });
  // 右键：左栏会话行、侧面板标签、改动的文件、对话里的消息（选了文字时留给浏览器自己的菜单，好复制）
  document.addEventListener('contextmenu', (e) => {
    const at = { x: e.clientX, y: e.clientY }, t = e.target;
    const r = t.closest?.('.cm-srow [data-cm="open"]'); if (r) { e.preventDefault(); return rowMenu(r.dataset.v, e.clientX, e.clientY); }
    if (!t.closest?.('#cm')) return;
    const tab = t.closest('.cm-tab[data-v]'); if (tab) { e.preventDefault(); return tabMenu(tab.dataset.v, at); }
    const fb = t.closest('[data-cm="chg-open"], [data-cm="vjump"], [data-cm="vfold"], [data-cm="f-open"]'); if (fb) { e.preventDefault(); return fileMenu(fb.dataset.v, at); }
    const sel = String(getSelection() || '').trim();
    const m = t.closest('#cm-pad .lp-msg[data-n]'); if (m && !sel && !t.closest('a, input, textarea, .cm-editing')) { e.preventDefault(); return msgMenu(m, at); }
  });
  document.addEventListener('pointerdown', (e) => { if (e.target.id === 'cm-rsz') dragSide(e); });
  document.addEventListener('dblclick', (e) => { if (e.target.id === 'cm-rsz') sizeSide(null); });
  // 截图、文件直接粘贴进输入框：文本文件贴内容，图片说明为什么还不行
  document.addEventListener('paste', (e) => {
    if (e.target.id !== 'cm-input') return;
    const cd = e.clipboardData, fs2 = cd && cd.files;
    if (fs2 && fs2.length) {
      e.preventDefault();
      if (!canAttach()) return toast('这一步要到电脑上做', 'warn');
      // A2：Excel / Word 复制时剪贴板同时带 text/plain、text/html 和一张 png（WebView2 把 png 放进 files）。
      // 照旧当图片附上（观感不变），文字版跟着这张图，发送时接在消息末尾给模型；纯截图没有文字，不受影响
      let plain = '';
      if ([...fs2].every((f) => /^image\//.test(f.type))) { try { plain = String(cd.getData('text/plain') || ''); } catch { plain = ''; } }
      attachFiles(fs2, plain.trim() ? plain : '');
    }
  });

  // 选中文字浮出小条「引用到输入框」（借鉴 t3 P1-5，只做引用）：对话里、文件预览里选中一段，松开鼠标后在选区上方（放不下就下方）
  // 浮出一个按钮，点了把这段以「> 」引用块插进输入框光标处。不挡选区；Esc、点别处、选区没了、滚动、换页都收起。手机上不出。
  const QUOTE_MAX = 4000;
  // 超过 QUOTE_MAX 字只取前面这段，引用末尾注一行「已截断，原文共 N 字」（不置灰挡住，也不弹框）
  function quoteText(sel, src = '') {
    let body = String(sel || '').replace(/\r\n?/g, '\n').replace(/^\n+|\s+$/g, '');
    if (!body) return '';
    const total = body.length;
    if (total > QUOTE_MAX) {
      let cut = QUOTE_MAX; const c = body.charCodeAt(cut - 1);
      if (c >= 0xd800 && c <= 0xdbff) cut--; // 别把一个表情 / 生僻字劈成两半
      body = body.slice(0, cut).replace(/\s+$/, '') + `\n……（已截断，原文共 ${total} 字）`;
    }
    return (src ? `引自 ${src}：\n` : '') + body.split('\n').map((l) => (l ? '> ' + l : '>')).join('\n') + '\n\n';
  }
  function quoteInto(sel, src) {
    const t = $id('cm-input'); if (!t || t.disabled) return hint('现在不能往输入框里加');
    const block = quoteText(sel, src); if (!block) return;
    const at = t.selectionStart ?? t.value.length, before = t.value.slice(0, at), after = t.value.slice(t.selectionEnd ?? at);
    const ins = (before && !before.endsWith('\n\n') ? (before.endsWith('\n') ? '\n' : '\n\n') : '') + block;
    if ((before + ins + after).length > CODE_MAX) return toast('加上这段会超过 40000 字符，请少选一些。', 'warn');
    t.value = before + ins + after; t.selectionStart = t.selectionEnd = at + ins.length;
    t.dispatchEvent(new Event('input', { bubbles: true })); t.focus();
  }
  const SB = { el: null, text: '', src: '' };
  function selBarHide() { if (SB.el) SB.el.hidden = true; SB.text = ''; SB.src = ''; }
  // 选区落在哪：对话（#cm-pad，不含编辑框）或文件预览（#cm-pv，带上文件路径当来源）
  function selWhere(range) {
    let n = range && range.commonAncestorContainer; if (n && n.nodeType === 3) n = n.parentNode;
    if (!n || !n.closest || n.closest('textarea, input, .cm-editing, .cm-selbar')) return null;
    if (n.closest('#cm-pad')) return { src: '' };
    if (n.closest('#cm-pv')) return { src: CM.files?.path ? '`' + CM.files.path + '`' : '' };
    return null;
  }
  function selBarShow() {
    if (!onCode() || inPhone()) return selBarHide();
    const sel = window.getSelection?.(); if (!sel || sel.isCollapsed || !sel.rangeCount) return selBarHide();
    const range = sel.getRangeAt(0), where = selWhere(range), text = String(sel);
    if (!where || !text.trim()) return selBarHide();
    if (!SB.el) {
      SB.el = document.createElement('div');
      SB.el.className = 'cm-selbar'; SB.el.setAttribute('role', 'toolbar'); SB.el.setAttribute('aria-label', '选中的文字');
      SB.el.addEventListener('mousedown', (e) => e.preventDefault()); // 点按钮不丢选区
      SB.el.addEventListener('click', (e) => {
        if (!e.target.closest?.('[data-cm="sel-quote"]') || !SB.text) return;
        const { text: tx, src } = SB; selBarHide(); window.getSelection?.()?.removeAllRanges?.(); quoteInto(tx, src);
      });
      document.body.append(SB.el);
    }
    SB.text = text; SB.src = where.src;
    const tip = text.length > QUOTE_MAX ? `选中的超过 ${QUOTE_MAX} 字，只引用前 ${QUOTE_MAX} 字` : '把选中的这段以引用块插进输入框';
    SB.el.innerHTML = `<button type="button" class="btn sm ghost" data-cm="sel-quote" title="${tip}">引用到输入框</button>`; // guard:ok 每次选中重摆浮条，内容固定（tip 只含数字常量）
    SB.el.hidden = false;
    // 放在选区外：上方放得下就放上方，否则放下方；左右按选区中间对齐、夹在窗口里
    const r = range.getBoundingClientRect(), bw = SB.el.offsetWidth || 120, bh = SB.el.offsetHeight || 32, gap = 8;
    const topMin = (parseFloat(window.getComputedStyle?.(document.documentElement)?.getPropertyValue('--tbh')) || 0) + gap;
    const top = r.top - bh - gap >= topMin ? r.top - bh - gap : Math.min(r.bottom + gap, innerHeight - bh - gap);
    const left = Math.max(gap, Math.min(innerWidth - bw - gap, r.left + r.width / 2 - bw / 2));
    SB.el.style.top = Math.round(top) + 'px'; SB.el.style.left = Math.round(left) + 'px';
  }
  document.addEventListener('mouseup', (e) => {
    if (e.button !== 0 || SB.el?.contains(e.target)) return;
    setTimeout(selBarShow, 0); // 等浏览器把选区定下来
  });
  document.addEventListener('mousedown', (e) => { if (SB.el && !SB.el.hidden && !SB.el.contains(e.target)) selBarHide(); });
  document.addEventListener('selectionchange', () => { if (SB.el && !SB.el.hidden && window.getSelection?.()?.isCollapsed) selBarHide(); });
  document.addEventListener('scroll', () => { if (SB.el && !SB.el.hidden) selBarHide(); }, true);
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !SB.el || SB.el.hidden) return;
    e.preventDefault(); e.stopImmediatePropagation(); selBarHide(); // 只收小条，不往下传（不停这一轮、不关面板）
  }, true);

  // C11：电脑端提示条在右下角（bottom 18px、最宽 420），窗口不到约 1800 宽时正好压在居中输入框的右半边和发送键上
  // （实测 1100 / 1280 / 1480 都盖住发送键）。每来一条提示，看当前露着的输入框：横向会撞上就把提示条整体抬到输入框上方，
  // 不撞（宽窗口）、没有输入框、手机窄屏（提示条在顶部）都照旧
  function toastLift() {
    const de = document.documentElement, st = de?.style; if (!st?.setProperty) return;
    if (inPhone() || de.classList?.contains('lp-narrow')) return st.removeProperty('--lp-toast-b');
    const comp = [...document.querySelectorAll('.lp-composer .lp-box')].find((el) => el.getClientRects?.().length);
    const r = comp?.getBoundingClientRect();
    if (!r || r.right <= innerWidth - 18 - 420) return st.removeProperty('--lp-toast-b');
    // 语音模式的语音条排在输入框上方（voice.js 插在 .lp-composer 最前面）：露着就从它上沿再往上抬，不压住「结束语音模式」
    const vb = comp.parentElement?.querySelector?.('.lpv-bar');
    const top = vb && vb.getClientRects?.().length ? Math.min(r.top, vb.getBoundingClientRect().top) : r.top;
    st.setProperty('--lp-toast-b', Math.round(Math.max(18, Math.min(innerHeight - top + 8, innerHeight - 160))) + 'px');
  }
  { const tb = $id('toasts'); if (tb && typeof MutationObserver === 'function') new MutationObserver(toastLift).observe(tb, { childList: true }); }

  document.addEventListener('submit', (e) => {
    const f = e.target.closest?.('[data-cm-form]'); if (!f) return;
    e.preventDefault();
    if (f.dataset.cmForm === 'side') {
      const i = $id('cm-sc-in');
      if (!i?.value.trim() || !onCode() || f.dataset.id !== S0()?.id) return;
      return sideAsk(i.value, true);
    }
    if (!currentCard(f, 'answer')) return toast('问题已经变化，请核对现在的问题。', 'warn');
    const qq = S0().pendingQuestion;
    const answers = {};
    (qq.questions || []).forEach((x, i) => {
      const picked = [...f.querySelectorAll(`input[name="q${i}"]:checked`)].map((el) => (el.value === '__other' ? (f.querySelector(`input[name="o${i}"]`) || {}).value || '' : el.value)).filter((v) => v.trim());
      if (picked.length) answers[x.id || x.question] = x.multiSelect ? picked : picked[0];
    });
    if (Object.keys(answers).length < (qq.questions || []).length) return toast('每道题都选一个（或在「其他」里写）', 'err');
    return decide(f, 'answer', { answers });
  });
  document.addEventListener('input', (e) => {
    if (e.target.id === 'cm-sc-in') UX.draftPut('code-side:' + CM.id, e.target.value);
    else if (e.target.id === 'cm-rej-reason') CM.rejectWhyText = e.target.value;
    else if (e.target.id === 'cm-ff') { if (!e.isComposing) { CM.files.q = e.target.value; paintSide(); } } // 输入法组字中整段重画会打断组字，选完字（compositionend）再筛
    else if (e.target.closest?.('.cm-other') && e.target.type === 'text') { const r = e.target.parentElement.querySelector('input[value="__other"]'); if (r) r.checked = Boolean(e.target.value); }
  });
  document.addEventListener('compositionend', (e) => { if (e.target.id === 'cm-ff') { CM.files.q = e.target.value; paintSide(); } });
  document.addEventListener('change', (e) => { if (e.target.id === 'cm-vturn') { CM.view.turn = e.target.value; CM.view.key = ''; CM.view.data = null; paintSide(); } });
  // 悬停第一层那一行就展开第二层；第二层里按 ← 回第一层，第一层按 → 展开（窄屏点击进入第二层，不靠悬停覆盖）
  document.addEventListener('mouseover', (e) => {
    const b = e.target.closest?.('#cm-pkm [data-cm="fam"]'); if (b && !isNarrow() && CM.fam !== b.dataset.v) openFam(b.dataset.v, false);
    const p = e.target.closest?.('#cm-pop .lp-mi'); if (p && p !== MN.subOf) popSub(p.getAttribute('aria-haspopup') ? p : null, false);
  });
  document.addEventListener('keydown', (e) => {
    // 原生 dialog[open]（含 #cm-guide）由浏览器模态焦点与 cancel 事件兜底，这里直接放过。
    if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || (CM.composing && CM.composing === e.target) || window.lpSearch?.open_ || document.documentElement.classList.contains('lp-open') || document.querySelector('dialog[open]')) return;
    if (e.target.closest?.('.cm-pop')) return popKey(e);
    if (e.target.id === 'cm-rsz' && e.key !== 'Escape') return keySide(e);
    if (e.key === 'Escape' && popOpen()) { e.preventDefault(); e.stopPropagation(); return popClose(true); }
    if (e.target.id === 'cm-input' && (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'u') { e.preventDefault(); return pickFiles(); }
    if (e.target.id === 'cm-rej-reason') {
      if (e.key === 'Escape') {
        e.preventDefault(); e.stopPropagation();
        CM.rejectWhyAid = ''; CM.rejectWhyText = '';
        paintPad();
        return document.querySelector('#cm-request [data-cm="reject-reason-toggle"]')?.focus?.();
      }
      if (e.key === 'Enter') {
        e.preventDefault(); e.stopPropagation();
        const card = e.target.closest?.('.cm-card');
        const btn = card?.querySelector?.('[data-cm="approve"][data-v="reject"][data-with-reason="1"]') || card?.querySelector?.('[data-cm="approve"][data-v="reject"]');
        if (btn) {
          const reason = String(e.target.value || '').trim().slice(0, 200);
          return decide(btn, 'approve', { decision: 'reject', ...(reason ? { reason } : {}) });
        }
      }
      return;
    }
    if (e.key === 'Escape') {
      if (actPop()) { e.preventDefault(); e.stopPropagation(); setPanelOpen('act', false); paintPanels(); return document.querySelector('#cm-top [data-cm="act"]')?.focus(); }
      if ($id('cm-rowm') && !$id('cm-rowm').hidden) return rowMenuClose();
      if (CM.fam) { e.preventDefault(); const id = CM.fam; CM.fam = null; if (isNarrow()) renderMenu(false); else renderSub(); return document.querySelector(`#cm-pkm [data-cm="fam"][data-v="${id}"]`)?.focus(); }
      if (CM.menu) { e.preventDefault(); closeMenu(); return CM.anchor?.focus(); }
      if (CM.editN && e.target.id === 'cm-edit') { CM.editN = 0; return paintPad(); }
    }
    if (CM.menu && e.key === 'Tab' && !(CM.menu === 'ctx' && e.target.closest?.('#cm-pkm'))) { closeMenu(); CM.anchor?.focus(); return; } // 上下文卡里 Tab 在分组之间走
    const menu = CM.menu && e.target.closest?.('#cm-pkm, #cm-pkm2');
    if (menu && ['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) {
      e.preventDefault();
      const items = [...menu.querySelectorAll('button:not([aria-disabled="true"]):not([disabled]), summary')];
      const i = items.indexOf(e.target), n = items.length;
      items[e.key === 'Home' ? 0 : e.key === 'End' ? n - 1 : (i + (e.key === 'ArrowUp' ? -1 : 1) + n) % n]?.focus();
      return;
    }
    if (CM.menu === 'model' && e.key === 'ArrowRight') { const b = e.target.closest?.('[data-cm="fam"]'); if (b) { e.preventDefault(); return openFam(b.dataset.v, true); } }
    if (CM.fam && e.key === 'ArrowLeft' && (e.target.closest?.('#cm-pkm2') || (isNarrow() && e.target.closest?.('#cm-pkm')))) {
      e.preventDefault();
      const id = CM.fam;
      if (isNarrow()) { CM.fam = null; renderMenu(false); }
      return document.querySelector(`#cm-pkm [data-cm="fam"][data-v="${id}"]`)?.focus();
    }
    if (!onCode()) return;
    if (e.key === 'Escape' && (innerWidth <= 1100 || isNarrow() || sideMax())) {
      const pane = $id('cm-act')?.hidden === false && (innerWidth <= 1100 || isNarrow()) ? 'act' : $id('cm-side')?.hidden === false ? 'side' : '';
      if (pane) {
        e.preventDefault(); e.stopPropagation(); setPanelOpen(pane, false); paintPanels();
        const backSel = pane === 'act' ? '#cm-top [data-cm="act"]' : isNarrow() ? '#cm-top [data-cm="narrow-changes"]' : '#cm-top [data-cm="side-toggle"]';
        return document.querySelector(backSel)?.focus();
      }
    }
    // 停止这一轮：Esc（输入框里 / 页面上，没有弹窗、菜单、/ 菜单开着时）。焦点在侧面板或别的输入控件里时留给那个控件（清空筛选框等），不停这一轮
    const escT = e.target, escOther = escT.id !== 'cm-input' && (escT.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(escT.tagName || '') || escT.closest?.('#cm-side'));
    if (e.key === 'Escape' && !escOther && !e.defaultPrevented && (S0()?.running || deskStartup()) && pCan('POST', '/flow/code/session', 'stop') && !document.querySelector('#dlg[open], #lp-cm:not([hidden]), #lp-cc:not([hidden])')) { e.preventDefault(); return stop(); }
    if (e.target.id === 'cm-edit' && (e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); return editSave(CM.editN); }
    if ((e.ctrlKey || e.metaKey) && !e.altKey && $id('cm-side') && !$id('cm-side').hidden && CM.tab === 'files') {
      const kk = String(e.key).toLowerCase();
      if (e.shiftKey && kk === 'y') { e.preventDefault(); return fset({ tree: !fpref().tree }); }
      if (!e.shiftKey && kk === 'p') { e.preventDefault(); return gotoFile(); }
    }
    const p = UX.codePanelKey(e); if (!p) return;
    e.preventDefault(); e.stopPropagation();
    if (p === 'toggle') return togglePanel('side');
    openTab(p);
  }, true);

  function sessionFiles() {
    const s = S0();
    const viewData = s && CM.view?.data && CM.view.key?.startsWith(s.id + '|') ? CM.view.data : null;
    return UX.codeSessionFiles ? UX.codeSessionFiles(s, viewData) : [];
  }
  function dockState() {
    const s = S0();
    const inChat = !isNarrow() || CM.narrowView !== 'list';
    const input = $id('cm-input');
    const canInput = inChat && Boolean(input) && !input.disabled && canComposeNow(s);
    const hasPending = inChat && Boolean(s && s.pendingApproval);
    const files = sessionFiles();
    return {
      inChat,
      sess: s,
      pendingApproval: hasPending ? s.pendingApproval : null,
      running: Boolean(s && s.running),
      canInput,
      files,
    };
  }
  function onNarrowChange(narrow) {
    if (!onCode()) return;
    CM.narrowAct = false;
    CM.narrowSide = false;
    CM.narrowView = narrow ? (CM.id ? 'chat' : 'list') : '';
    paintNarrowList();
    paintPanels();
    paintPad();
    paintComposer();
    paintQuota(); paintQBar(); // 窄屏不要底下的额度状态栏，额度回到输入框下的圈
  }

  LPT.page('code', { paint, tick: () => { if (!onCode()) return; if (CM.id && !CM.sess && !CM.err && ready() && !P.busy) loadSess(); if (isNarrow() && CM.narrowView === 'list') paintNarrowList(); paintPicks(); if (!CM.id) paintPad(); window.lpPhone?.syncDock?.(); } }); // 功能开关是异步读的：第一次画时还没到，这里补读
  window.lpCode = {
    open: () => {
      if (isNarrow() && (!CM.narrowView || CM.narrowView === 'list')) {
        CM.narrowView = 'list';
        if (!CM.list) loadList();
        return LPT.showPage('code');
      }
      return CM.id ? openSess(CM.id) : LPT.showPage('code');
    },
    openSess, newSession, refresh,
    title: () => (CM.id ? (S0() && S0().title) || '会话' : '新会话'),
    side: sideHtml,
    // 做完没看的会话数（窗口标题「(2) 回环」用；会话列表还没读过就是 0）
    freshN: () => { const seen = UX.seenGet(), cur = onCode() ? CM.id : ''; return (CM.list || []).filter((b) => b.id !== cur && codeFresh(b, seen)).length; },
    // @ 引用、/ 菜单（loop-composer.js）要的上下文：这个会话的工作目录；节点上的会话 / 选了节点项目的新会话再带上节点和项目，
    // 否则 @ 找文件、/review /commit /pr 会拿远端路径在本机查
    ctx: () => {
      const s = S0();
      if (s) return { code: s.id, cwd: s.cwd, ...(s.node && s.project && { node: s.node, project: s.project, ...(s.subdir && { subdir: s.subdir }) }) };
      if (!CM.dir) return {};
      const p = CM.env.startsWith('node:') && projects(CM.env).find((x) => norm(x.v) === norm(CM.dir));
      return p ? { cwd: CM.dir, node: CM.env.slice(5), project: p.id.slice(p.id.indexOf('/') + 1) } : { cwd: CM.dir };
    },
    composerKey: () => [CM.version, CM.exec, curEnv(), CM.dir, CM.model, CM.effort, CM.perm],
    cmds,
    sessionFiles,
    dockState,
    decideApproval,
    stop,
    narrowBack,
    onNarrowChange,
    // 拖进 Code 会话的文件：loop-task.js 的拖放接住后交到这里，和粘贴一样附进输入框
    dropFiles: (files) => { if (!canAttach()) return toast('这一步要到电脑上做', 'warn'); attachFiles(files); },
  };
})();
