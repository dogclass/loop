'use strict';
// 手机窄屏模式（M1 C 单）：
// 1. 窄屏开关：宽度 ≤ 760px 或 <html data-phone="1"> 时给 <html> 挂 lp-narrow 类，否则移除；宽屏下零样式介入。
// 2. 权限边界（约定 1）：只按 window.LoopPhone.can(method, path, action) 和单子里的 phoneBlock 决定按钮显隐，不在界面里自判风险。
// 3. 手机首屏（U9）：窄屏打开 Flow 默认落状态卡片流（「需要你处理」在前、「正在跑」在后，单多时紧凑显示并收起「正在跑」）。
// 4. 拇指操作坞（U10，M1 Flow 部分）：单子待批时贴底固定大号「批准」「打回」「补一句」，适配安全区和键盘弹起。
(() => {
  const mq = typeof matchMedia === 'function' ? matchMedia('(max-width: 760px)') : null;
  const root = () => document.documentElement;
  const ST = {
    back: { pushed: false, skip: 0, busy: false }, // E2：手机返回键先退一层
    narrow: false,
    runOpen: null, // null = 自动（待处理 ≥ 4 条时收起「正在跑」）；boolean = 用户手动切换
    html: new WeakMap(),
    homeEl: null,
    headEl: null,
    dockEl: null,
    fwAsked: false,
    focusTimer: 0,
    sheet: null,
    sheetSeq: 0,
    lastPage: '',
    cardSlideId: '',
    slideDrag: null,
    kbdGap: 0,
    keepRaf: 0,
  };

  function pageKey() {
    const page = typeof S === 'object' && S ? (S.page || '') : '';
    const app = root()?.dataset?.app || '';
    const mode = window.LPT ? (LPT.mode || '') : '';
    const job = mode === 'task' && window.LPT ? (LPT.job || '') : '';
    const view = (!mode && page === 'flow' && typeof store === 'object' && store?.get) ? (store.get('agView', '') || '') : '';
    return `${app}|${page}|${mode}|${job}|${view}`;
  }

  function syncPageChange() {
    const cur = pageKey();
    if (ST.lastPage && cur !== ST.lastPage) {
      if (ST.sheet && !ST.sheet.closed) ST.sheet.close({ restoreFocus: false });
      if (ST.cardSlideId) ST.cardSlideId = '';
    }
    ST.lastPage = cur;
  }

  function setHtml(el, html) {
    if (!el || ST.html.get(el) === html) return;
    ST.html.set(el, html);
    el.innerHTML = html; // guard:ok 内容没变不重画，避免冲掉滚动和焦点
  }

  // ---- 窄屏开关与手机模式判定 ----
  const isPhoneAttr = () => root()?.dataset?.phone === '1';
  const inPhone = () => Boolean(window.LoopPhone || isPhoneAttr());
  function isNarrow() {
    if (isPhoneAttr()) return true;
    if (mq && mq.matches) return true;
    return typeof innerWidth === 'number' && innerWidth > 0 && innerWidth <= 760;
  }

  // ---- 权限边界（约定 1）：完全服从 window.LoopPhone.can 与 phoneBlock ----
  function can(method, path, action) {
    const lp = window.LoopPhone;
    if (!lp || typeof lp.can !== 'function') return true;
    try {
      return Boolean(action !== undefined ? lp.can(method, path, action) : lp.can(method, path));
    } catch {
      return false;
    }
  }

  function phoneBlockText(item) {
    const pb = item && item.phoneBlock;
    if (Array.isArray(pb)) return pb.map((x) => String(x || '').trim()).filter(Boolean).join('；');
    if (typeof pb === 'string') return pb.trim();
    return '';
  }

  // 手机上派新单只列已允许过的文件夹（电脑窗口拖窄不限制）
  function isProjectAllowed(node, project) {
    if (!inPhone()) return true;
    if (!node || !project || project.parent) return false;
    if (node.requiresApproval === false) return true;
    return project.trusted === true;
  }

  function syncPerms() {
    const r = root();
    if (!r || !r.classList) return;
    const phone = inPhone();
    const hasGate = Boolean(window.LoopPhone && typeof window.LoopPhone.can === 'function');
    r.classList.toggle('lp-phone-mode', phone);
    r.classList.toggle('lp-phone-no-media-open', hasGate && !can('POST', '/api/media/open'));
    r.classList.toggle('lp-phone-no-local-node', hasGate && !can('POST', '/api/local-node'));
    // 抽屉里的入口按 LoopPhone.can 控制显隐（只能电脑做的不露死按钮）
    const side = document.getElementById('lp-side');
    if (side && side.querySelectorAll) {
      const noNew = hasGate && !can('POST', '/flow/jobs');
      const noCodeNew = hasGate && !can('POST', '/flow/code/session', 'create');
      const noAcct = hasGate && !can('POST', '/ai/accounts');
      const noCfg = hasGate && !can('POST', '/flow/config');
      for (const b of side.querySelectorAll('[data-lp="new"]')) b.hidden = noNew;
      for (const b of side.querySelectorAll('[data-lp-code="new"]')) b.hidden = noCodeNew;
      for (const b of side.querySelectorAll('[data-lp-nav="claude"]')) b.hidden = noAcct;
      for (const b of side.querySelectorAll('[data-lp-nav="settings"]')) b.hidden = noCfg;
    }
  }

  // ---- 安全区与虚拟键盘弹起处理 ----
  const isTextControl = (el) => {
    if (!el || !el.tagName) return false;
    const tag = String(el.tagName).toUpperCase();
    if (tag === 'TEXTAREA') return !el.readOnly && !el.disabled;
    if (tag === 'INPUT') {
      const t = String(el.type || 'text').toLowerCase();
      return !['checkbox', 'radio', 'button', 'submit', 'reset', 'file', 'range', 'color', 'hidden'].includes(t) && !el.readOnly && !el.disabled;
    }
    return Boolean(el.isContentEditable);
  };

  // 刘海 / 手势条：手机里把 viewport-fit=cover 补上，env(safe-area-inset-*) 才有值。只在手机壳里做，共用的 index.html 不动。
  function syncSafeArea() {
    if (ST.coverDone || !isPhoneAttr()) return;
    const m = document.querySelector?.('meta[name="viewport"]');
    if (!m || typeof m.getAttribute !== 'function') return;
    const c = m.getAttribute('content') || '';
    if (!c.includes('viewport-fit')) m.setAttribute('content', c + (c ? ', ' : '') + 'viewport-fit=cover');
    ST.coverDone = true;
  }

  function syncViewport() {
    const r = root();
    if (!r || !r.classList) return;
    syncSafeArea();
    if (!ST.narrow) {
      r.classList.remove('lp-kbd-open', 'lp-input-focus');
      r.style?.removeProperty?.('--lp-kbd');
      return;
    }
    const vv = window.visualViewport;
    let gap = 0, kbd = 0;
    // 双指放大时可见区域按比例变小，不是键盘弹起：放大状态下不算键盘（聚焦输入时另有 lp-input-focus 收起审批坞）
    const zoomed = Boolean(vv && typeof vv.scale === 'number' && vv.scale > 1.01);
    if (vv && !zoomed && typeof vv.height === 'number' && typeof innerHeight === 'number' && innerHeight > 0) {
      // 开没开看可见区域比整页矮了多少；iOS 把可见区域往下卷（offsetTop）只是挪位置，键盘还在。
      // 垫高量要扣掉已经卷上来的那段，正好是页面底边被键盘盖住的部分。
      gap = innerHeight - vv.height;
      kbd = Math.max(0, Math.round(gap - (vv.offsetTop || 0)));
    }
    const open = gap > 120;
    const wasOpen = r.classList.contains('lp-kbd-open');
    r.classList.toggle('lp-kbd-open', open);
    if (r.style?.setProperty) {
      if (open) r.style.setProperty('--lp-kbd', kbd + 'px');
      else r.style.removeProperty('--lp-kbd');
    }
    if (wasOpen !== open && window.LPT?.mode === 'code') syncDock();
    // 只在键盘刚弹起或高度变了时卷一次；iOS 平移可见区（scroll）不算，免得和手指拖动抢
    if (open && (!wasOpen || gap !== ST.kbdGap)) queueKeepComposer();
    ST.kbdGap = open ? gap : 0;
  }

  // 新任务页（F20①）：输入框在滚动列中间，iOS 只把光标卷进可见区，下面的发送键和「项目 / 权限 / 模型」那行常被键盘挡住。
  // 键盘弹起后把这一块的底边卷进可见区域；放不下时至少露出发送键那一行。只动新任务页自己的滚动列。
  function keepComposerVisible() {
    const a = document.activeElement;
    if (!ST.narrow || !a || a.id !== 'lp-input' || window.LPT?.mode !== 'new') return;
    const comp = a.closest?.('.lp-composer');
    const scroller = comp?.parentElement || comp?.parentNode;
    if (!scroller || !scroller.classList?.contains('lp-conv') || typeof a.getBoundingClientRect !== 'function') return;
    const vv = window.visualViewport;
    const top = vv ? (vv.offsetTop || 0) : 0;
    const bottom = top + (vv && typeof vv.height === 'number' ? vv.height : innerHeight);
    const bar = comp.querySelector?.('.lp-bar');
    const under = comp.querySelector?.('.lp-under');
    let edge = (bar || a).getBoundingClientRect().bottom;
    const u = under && !under.hidden ? under.getBoundingClientRect() : null;
    if (u && u.height > 0 && u.bottom - a.getBoundingClientRect().top <= bottom - top - 12) edge = u.bottom;
    const over = Math.ceil(edge + 8 - bottom);
    if (over > 0) scroller.scrollTop += over;
  }
  function queueKeepComposer() {
    if (ST.keepRaf || window.LPT?.mode !== 'new') return;
    const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn) => setTimeout(fn, 16);
    ST.keepRaf = 1;
    raf(() => { ST.keepRaf = 0; keepComposerVisible(); });
  }

  document.addEventListener('focusin', (e) => {
    if (!ST.narrow) return;
    clearTimeout(ST.focusTimer);
    if (isTextControl(e.target)) {
      root()?.classList?.add('lp-input-focus');
      if (window.LPT?.mode === 'code') syncDock();
      // 键盘已经开着、焦点从别的框挪过来时没有 resize：这里补一次
      if (root()?.classList?.contains('lp-kbd-open')) queueKeepComposer();
    }
  });
  document.addEventListener('focusout', () => {
    if (!ST.narrow) return;
    clearTimeout(ST.focusTimer);
    ST.focusTimer = setTimeout(() => {
      if (!isTextControl(document.activeElement)) {
        root()?.classList?.remove('lp-input-focus');
        if (window.LPT?.mode === 'code') syncDock();
      }
    }, 80);
  });
  if (window.visualViewport && typeof window.visualViewport.addEventListener === 'function') {
    window.visualViewport.addEventListener('resize', syncViewport);
    window.visualViewport.addEventListener('scroll', syncViewport);
  }

  // ---- 数据辅助（复用左栏同源数据，文案大白话） ----
  const RUN_STATUSES = ['preparing', 'running', 'verifying', 'settling', 'applying'];
  const WAIT_STATUSES = ['awaiting', 'awaiting-impact', 'awaiting-start', 'conflict'];
  const NEED_LABEL = {
    approve: ['等你批准', 'wait'],
    impact: ['等你确认改动范围', 'wait'],
    'node-start': ['等你允许开跑', 'wait'],
    pipe: ['流程等你处理', 'wait'],
    failed: ['出错了', 'bad'],
    conflict: ['合不进去', 'bad'],
    sched: ['定时任务停了', 'bad'],
    login: ['需要登录账号', 'bad'],
    patrol: ['巡检有问题', 'bad'],
    step: ['等你完成一步', 'wait'],
    notice: ['提醒', 'off'],
    'code-approve': ['Code 等你批准', 'wait'],
    rules: ['规则草稿', 'wait'],
    board: ['看板等你处理', 'wait'],
    'node-away': ['等电脑上线', 'off'],
    'github-cap': ['同步达到上限', 'wait'],
    'signal-cap': ['消息达到上限', 'wait'],
    'cloud-quota': ['云端额度提醒', 'wait'],
  };
  const JOB_ST_TXT = {
    preparing: '准备中',
    running: '正在做',
    verifying: '检查中',
    settling: '收尾中',
    applying: '合并中',
    queued: '排队中',
    awaiting: '等你批准',
    'awaiting-impact': '等你确认范围',
    'awaiting-start': '等你允许开跑',
    conflict: '合不进去',
    failed: '出错了',
  };
  const cleanNodeName = (n) => (n === 'local-pc' ? '这台电脑' : n || '');
  const cleanProgress = (j) => {
    const raw = typeof j?.progress === 'string' ? j.progress.trim() : '';
    if (raw && !/local-pc|ffmpeg|ffprobe|\bspec\b|recipe|proj\./i.test(raw)) return raw;
    if (j?.pace) return j.pace;
    return JOB_ST_TXT[j?.status] || '正在处理…';
  };
  const jobsList = () => ((typeof FL === 'object' && FL.st && Array.isArray(FL.st.jobs)) ? FL.st.jobs : []);
  const jobTitle = (j) => (window.LPUX ? LPUX.showTitle(j.id, j.title ?? '', LPUX.metaGet()) : (j.title ?? ''));
  const hasMediaOutput = (j) => Boolean(j && (j.recipe || j.recipeRun || j.concat || (Array.isArray(j.outputs) && j.outputs.length) || (typeof j.outputs === 'number' && j.outputs > 0) || (Array.isArray(j.outputList) && j.outputList.length)));

  function findNeedJob(n, jobs) {
    if (!n) return '';
    const hit = [n.job, n.id].find((x) => x && jobs.some((j) => j.id === x));
    if (hit) return hit;
    if (n.job) return String(n.job);
    if (['approve', 'failed', 'conflict', 'impact', 'node-start'].includes(n.kind) && n.id) return String(n.id);
    return '';
  }

  function labelForNeed(n) {
    if (n && NEED_LABEL[n.kind]) return NEED_LABEL[n.kind];
    if (n && typeof NEED_TXT === 'object' && NEED_TXT[n.kind]) {
      const [txt, tone] = NEED_TXT[n.kind];
      return [txt, tone || 'wait'];
    }
    return [n?.label || '待处理', 'wait'];
  }

  // ---- 手机首屏（U9）：状态卡片流 ----
  function homeData() {
    const jobs = jobsList().slice().sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    const hasSummary = typeof FW === 'object' && FW && FW.s && Array.isArray(FW.s.needs);
    const rawNeeds = hasSummary ? FW.s.needs : [];
    const taken = new Set();
    const needs = [];

    for (const n of rawNeeds) {
      const jid = findNeedJob(n, jobs);
      if (jid) taken.add(jid);
      const j = jid ? jobs.find((x) => x.id === jid) : null;
      const d = jid && typeof FL === 'object' && FL.detail ? FL.detail[jid] : null;
      const [lab, dot] = labelForNeed(n);
      const pb = phoneBlockText(n) || phoneBlockText(d) || phoneBlockText(j);
      needs.push({
        n,
        jid,
        job: j,
        detail: d,
        lab,
        dot,
        pb,
        title: n.title || (j && jobTitle(j)) || n.why || lab,
        why: n.why || (n.kind === 'approve' ? '改动已准备好，等你确认' : ''),
      });
    }

    // /flow/summary 还没回来时，先用本地任务列表里待处理的单垫底，避免首屏空白
    if (!hasSummary) {
      for (const j of jobs) {
        if (!WAIT_STATUSES.includes(j.status) || taken.has(j.id)) continue;
        taken.add(j.id);
        const kind = j.status === 'awaiting' ? 'approve' : j.status === 'awaiting-impact' ? 'impact' : j.status === 'awaiting-start' ? 'node-start' : 'conflict';
        const [lab, dot] = labelForNeed({ kind });
        const d = typeof FL === 'object' && FL.detail ? FL.detail[j.id] : null;
        const pb = phoneBlockText(d) || phoneBlockText(j);
        needs.push({
          n: { kind, id: j.id, title: j.title, executor: j.executor, at: j.upd || j.createdAt },
          jid: j.id,
          job: j,
          detail: d,
          lab,
          dot,
          pb,
          title: jobTitle(j) || lab,
          why: kind === 'approve' ? '改动已准备好，等你确认' : lab,
        });
      }
    }

    // 正在跑 + 排队（按排队时间排顺序，标出排第几个）
    const running = [];
    const queued = [];
    for (const j of jobs) {
      if (taken.has(j.id)) continue;
      if (RUN_STATUSES.includes(j.status)) running.push(j);
      else if (j.status === 'queued') queued.push(j);
    }
    queued.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));

    // 如果任务列表还没到但 summary.items 有在跑项，作为兜底
    if (!jobs.length && typeof FW === 'object' && FW?.s?.items) {
      for (const it of FW.s.items) {
        if (taken.has(it.id)) continue;
        if (RUN_STATUSES.includes(it.status)) running.push(it);
        else if (it.status === 'queued') queued.push(it);
      }
    }

    const urgentN = hasSummary
      ? (typeof ndUrgent === 'function' ? ndUrgent(rawNeeds).length : rawNeeds.length)
      : needs.length;
    return { needs, running, queued, urgentN, loaded: Boolean((typeof FL === 'object' && FL.st) || hasSummary) };
  }

  function renderNeedCard(item) {
    const { n, jid, job, detail, lab, dot, pb, title, why } = item;
    const known = Boolean(NEED_LABEL[n.kind] || (typeof NEED_TXT === 'object' && NEED_TXT[n.kind]));
    const ago = n.at && typeof flAgo === 'function' ? flAgo(n.at) : '';
    const nodeTxt = n.node ? cleanNodeName(n.node) : '';
    const subParts = [lab, why && why !== title ? why : '', nodeTxt, ago].filter(Boolean);
    const sub = subParts.join(' · ');
    const dataAttrs = `data-lpp="open-need" data-kind="${esc(n.kind || '')}" data-job="${esc(jid || '')}" data-id="${esc(n.id || '')}"${n.kind === 'code-approve' ? ` data-code="${esc(n.id || '')}"` : ''}`;

    let acts = '';
    let blockNote = '';
    if (pb) {
      blockNote = `<span class="lp-ph-block">到电脑上处理：${esc(pb)}</span>`;
    }

    if (n.kind === 'approve') {
      const openLabel = hasMediaOutput(detail || job) ? '看预览' : '看改动';
      if (!pb && !n.hardBlock && !detail?.hardBlock && jid && can('POST', '/flow/action', 'approve') && ST.cardSlideId === jid) {
        acts += `<div class="lp-ph-slide-row">${slideHtml({ label: '批准', act: 'nd-approve', id: jid, compact: true })}<button type="button" class="btn sm ghost lp-ph-btn lp-ph-slide-cancel" data-lpp="card-approve-cancel" aria-label="取消批准">取消</button></div>`;
      } else {
        acts += `<button type="button" class="btn sm lp-ph-btn" ${dataAttrs}>${openLabel}</button>`;
        if (!pb && !n.hardBlock && !detail?.hardBlock && jid) {
          if (can('POST', '/flow/action', 'approve')) {
            acts += `<button type="button" class="btn sm primary lp-ph-btn" data-lpp="card-approve" data-id="${esc(jid)}">批准</button>`;
          } else {
            blockNote = '<span class="lp-ph-block">这一步要到电脑上做</span>';
          }
        } else if (!pb && (n.hardBlock || detail?.hardBlock)) {
          blockNote = '<span class="lp-ph-block">触发了保护规则，不能批准</span>';
        }
      }
    } else if (n.kind === 'failed' || n.kind === 'conflict') {
      acts += `<button type="button" class="btn sm lp-ph-btn" ${dataAttrs}>${hasMediaOutput(detail || job) ? '看预览' : '打开'}</button>`;
      if (n.kind === 'failed' && jid && can('POST', '/flow/action', 'retry')) {
        acts += `<button type="button" class="btn sm lp-ph-btn" data-act="fl-retry" data-id="${esc(jid)}">再做一次</button>`;
      }
    } else if (n.kind === 'login' || n.kind === 'cloud-quota') {
      const route = n.kind === 'login' ? '/ai/accounts' : '/flow/config';
      if (window.LoopPhone && !can('POST', route)) {
        acts += '<span class="lp-ph-pc">到电脑上做</span>';
      } else {
        acts += `<button type="button" class="btn sm lp-ph-btn" ${dataAttrs}>打开</button>`;
      }
    } else if (n.kind === 'node-start') {
      acts += `<button type="button" class="btn sm lp-ph-btn" ${dataAttrs}>打开</button>`;
      if (!pb && !can('POST', '/api/local-node')) blockNote = '<span class="lp-ph-block">开跑确认要到电脑上点</span>';
    } else if (!known) {
      // 认不出的新类型（如拼接缺镜头等）：通用卡片（标题 + 一句话 + 打开）
      acts += `<button type="button" class="btn sm lp-ph-btn" ${dataAttrs}>打开</button>`;
    } else {
      acts += `<button type="button" class="btn sm lp-ph-btn" ${dataAttrs}>${hasMediaOutput(detail || job) ? '看预览' : '打开'}</button>`;
    }

    const slideOpen = n.kind === 'approve' && jid && ST.cardSlideId === jid;
    return `<article class="lp-ph-card lp-ph-tone-${esc(dot)}${slideOpen ? ' lp-ph-sliding' : ''}" data-need-kind="${esc(n.kind || '')}"${slideOpen ? ' data-slide-open="1"' : ''}>
      <button type="button" class="lp-ph-main" ${dataAttrs}>
        <span class="lp-dot ${esc(dot)}" aria-hidden="true"></span>
        <span class="lp-ph-body">
          <span class="lp-ph-t">${esc(title)}</span>
          ${sub ? `<span class="lp-ph-why">${esc(sub)}</span>` : ''}
          ${blockNote}
        </span>
      </button>
      <div class="lp-ph-acts">${acts}</div>
    </article>`;
  }

  function renderRunCard(j, queuePos) {
    const dot = queuePos ? 'queue' : 'run';
    // 执行者进度卡（手机版沿用这张卡片）：在跑的写最近一步、活着 / 卡住那句和工具次数
    const a = !queuePos && j.status === 'running' && window.LPUX ? LPUX.actView(j) : null;
    const statusLine = queuePos
      ? `排第 ${queuePos} 个${j.pace ? ' · ' + j.pace : ''}`
      : a ? [a.step, a.note, a.tools ? `工具 ${a.tools} 次` : ''].filter(Boolean).join(' · ') : cleanProgress(j);
    const clock = !queuePos && j.startedAt ? `<span class="lp-clock" data-t0="${j.startedAt}" data-pre="已跑 "></span>` : '';
    return `<button type="button" class="lp-ph-card lp-ph-run-card" data-lp-job="${esc(j.id)}">
      <span class="lp-dot ${dot}" aria-hidden="true"></span>
      <span class="lp-ph-body">
        <span class="lp-ph-t">${esc(jobTitle(j) || j.id)}</span>
        <span class="lp-ph-why">${esc(statusLine)}${clock ? ' · ' + clock : ''}</span>
      </span>
      <span class="lp-ph-go" aria-hidden="true">›</span>
    </button>`;
  }

  function homeHtml() {
    const { needs, running, queued, urgentN, loaded } = homeData();
    const canNew = can('POST', '/flow/jobs');
    const runTotal = running.length + queued.length;
    const compact = needs.length >= 4;
    const runOpen = ST.runOpen !== null ? ST.runOpen : !compact;

    let body = '';
    const loadErr = !loaded && typeof FL === 'object' && FL ? String(FL.loadError || '') : '';
    if (loadErr) {
      // 一次都没读到又读失败了：说清原因和怎么办，别让骨架条一直闪
      body = `<div class="lp-ph-empty lp-ph-loaderr" role="alert">
        <h2>没读到任务</h2>
        <p>${esc(loadErr)}</p>
        <p>请检查手机网络、确认电脑上的回环开着，再点右上角「刷新」。</p>
      </div>`;
    } else if (!loaded) {
      body = '<div class="lp-ph-loading" role="status"><div class="lp-skel lp-skel-a"></div><div class="lp-skel lp-skel-b"></div><div class="lp-skel lp-skel-c"></div></div>';
    } else if (!needs.length && !runTotal) {
      body = `<div class="lp-ph-empty">
        <h2>现在很安静</h2>
        <p>没有等你处理的单，也没有正在跑的任务。历史记录和设置收在左上角菜单里。</p>
        <div class="lp-ph-empty-acts">
          ${canNew ? '<button type="button" class="btn primary lp-ph-cta" data-lp="new">派一个新任务</button>' : ''}
          <button type="button" class="btn lp-ph-cta" data-lp-nav="board">查看看板</button>
        </div>
      </div>`;
    } else {
      if (needs.length) {
        body += `<section class="lp-ph-sec lp-ph-needs${compact ? ' lp-ph-compact' : ''}" aria-label="需要你处理">
          <div class="lp-ph-sech"><h2>需要你处理</h2>${urgentN ? `<span class="lp-ph-cnt lp-ph-cnt-warn">${urgentN}</span>` : ''}</div>
          <div class="lp-ph-list">${needs.map(renderNeedCard).join('')}</div>
        </section>`;
      }
      if (runTotal) {
        const runCards = running.map((j) => renderRunCard(j, 0)).join('')
          + queued.map((j, i) => renderRunCard(j, i + 1)).join('');
        body += `<details class="lp-ph-sec lp-ph-running" data-lpp-run="1"${runOpen ? ' open' : ''}>
          <summary class="lp-ph-sech"><h2>正在跑</h2><span class="lp-ph-cnt">${runTotal}</span><span class="lp-ph-toggle-tip">${runOpen ? '收起' : '展开'}</span></summary>
          <div class="lp-ph-list">${runCards}</div>
        </details>`;
      }
    }

    const bar = canNew
      ? '<div class="lp-ph-foot"><button type="button" class="btn primary lp-ph-newbtn" data-lp="new">+ 新任务</button><button type="button" class="btn lp-ph-boardbtn" data-lp-nav="board">看板</button></div>'
      : '<div class="lp-ph-foot"><button type="button" class="btn lp-ph-boardbtn" data-lp-nav="board">看板</button></div>';

    return `<div class="lp-ph" id="lp-ph">
      <div class="lp-ph-scroll">
        <div class="lp-ph-top">
          <div class="lp-ph-title"><h1>任务动态</h1>${urgentN ? `<span class="lp-ph-pill-n">${urgentN} 待处理</span>` : ''}</div>
          <button type="button" class="btn sm ghost lp-ph-ref" data-lp="refresh" aria-label="刷新任务">刷新</button>
        </div>
        ${body}
        ${window.LoopPush ? '<div class="lp-ph-push" id="lp-ph-push"></div>' : ''}
      </div>
      ${bar}
    </div>`;
  }

  function paintHome(el) {
    if (!el) return;
    ST.homeEl = el;
    if (typeof FW === 'object' && !FW.s && !ST.fwAsked && typeof fwLoad === 'function') {
      ST.fwAsked = true;
      Promise.resolve(fwLoad()).catch(() => { /* 拉取失败走常规提示 */ });
    }
    // 正在首屏卡片上右滑：整块重画会换掉滑块、滑到一半弹回起点。这一轮先不画，松手后下一轮再画
    if (ST.slideDrag && el.contains?.(ST.slideDrag.el)) return;
    // 整块重画会把列表弹回顶部（轮询每 8 秒一次）：记下滚动位置，画完写回
    const top = el.querySelector?.('.lp-ph-scroll')?.scrollTop || 0;
    setHtml(el, homeHtml());
    // 真手机上「开启提醒」的按钮在云端手机壳里（要用手机自己的凭据和浏览器的推送接口），重画后接回来。
    window.LoopPush?.attach?.(el.querySelector?.('#lp-ph-push'));
    const sc = top && el.querySelector?.('.lp-ph-scroll');
    if (sc) sc.scrollTop = top;
  }

  function openHome() {
    if (window.LPT && typeof LPT.showPage === 'function') {
      LPT.showPage('home');
      syncPageChange();
      syncDock();
      syncHead();
      syncBack();
    }
  }

  // ---- 通用底部抽屉（P2）：半屏 ~55vh / 全屏 ~92vh 两段停靠、下滑关闭、焦点圈住与归还、背景锁滚 ----
  function sheetSnapState({ dy = 0, vy = 0, detent = 'half', allowFull = true } = {}) {
    const fastDown = vy > 0.55 && dy > 20;
    const fastUp = vy < -0.55 && dy < -20;
    if (detent === 'full') {
      if (dy > 240 || (vy > 1.1 && dy > 80)) return 'close';
      if (dy > 80 || fastDown) return 'half';
      return 'full';
    }
    if (dy > 80 || fastDown) return 'close';
    if (allowFull && (dy < -60 || fastUp)) return 'full';
    return detent === 'auto' ? 'auto' : 'half';
  }

  const FOCUSABLE_SEL = 'button:not([disabled]):not([hidden]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
  function sheetFocusables(panel) {
    if (!panel || typeof panel.querySelectorAll !== 'function') return [];
    return [...panel.querySelectorAll(FOCUSABLE_SEL)].filter((el) => !el.hidden && !el.disabled);
  }

  function sheet(opts = {}) {
    if (ST.sheet && !ST.sheet.closed) ST.sheet.close({ restoreFocus: false });
    const seq = ++ST.sheetSeq;
    const titleId = `lp-sheet-title-${seq}`;
    const allowFull = opts.allowFull !== undefined ? Boolean(opts.allowFull) : opts.detent !== 'auto';
    const state = {
      detent: opts.detent || (allowFull ? 'half' : 'auto'),
      closed: false,
      drag: null,
      openedAt: Date.now(),
    };
    const prevFocus = opts.returnFocus !== undefined ? opts.returnFocus : document.activeElement;

    const wrap = document.createElement('div');
    wrap.className = 'lp-sheet open' + (opts.className ? ' ' + opts.className : '');
    wrap.dataset.detent = state.detent;
    wrap.setAttribute('data-lp-sheet', String(seq));

    const bg = document.createElement('div');
    bg.className = 'lp-sheet-bg';
    bg.setAttribute('aria-hidden', 'true');

    const panel = document.createElement('div');
    panel.className = 'lp-sheet-panel';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'true');
    panel.setAttribute('tabindex', '-1');
    if (opts.title) panel.setAttribute('aria-labelledby', titleId);
    else panel.setAttribute('aria-label', opts.ariaLabel || '选项');
    if (opts.maxHeight && panel.style?.setProperty) panel.style.setProperty('--lp-sheet-max', opts.maxHeight);

    const head = document.createElement('div');
    head.className = 'lp-sheet-head';

    const bar = document.createElement('div');
    bar.className = 'lp-sheet-bar';
    bar.setAttribute('aria-hidden', 'true');

    const hrow = document.createElement('div');
    hrow.className = 'lp-sheet-hrow';

    const titleEl = document.createElement('h2');
    titleEl.id = titleId;
    titleEl.className = 'lp-sheet-title';
    titleEl.textContent = opts.title || '';

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'lp-sheet-x';
    closeBtn.setAttribute('aria-label', '关闭');
    closeBtn.textContent = '×';

    hrow.append(titleEl, closeBtn);
    head.append(bar, hrow);

    const bodyEl = document.createElement('div');
    bodyEl.className = 'lp-sheet-body';
    if (opts.bodyRole) bodyEl.setAttribute('role', opts.bodyRole);
    if (opts.ariaLabel || opts.title) bodyEl.setAttribute('aria-label', opts.ariaLabel || opts.title);

    panel.append(head, bodyEl);
    wrap.append(bg, panel);

    function setTitle(t) {
      titleEl.textContent = t || '';
    }
    function setBody(content) {
      if (typeof content === 'string') {
        setHtml(bodyEl, content);
      } else if (content) {
        ST.html.delete(bodyEl);
        if (typeof bodyEl.replaceChildren === 'function') bodyEl.replaceChildren(content);
        else bodyEl.append(content);
      }
    }
    function setDetent(next) {
      const d = next === 'full' && !allowFull ? (state.detent === 'auto' ? 'auto' : 'half') : next;
      state.detent = d;
      wrap.dataset.detent = d;
      panel.setAttribute('data-detent', d);
    }

    if (opts.body !== undefined) setBody(opts.body);
    setDetent(state.detent);

    function onDragStart(e) {
      if (state.closed) return;
      if (typeof e.button === 'number' && e.button > 0) return;
      if (e.target && e.target.closest && e.target.closest('.lp-sheet-x')) return;
      const y = Number(e.clientY);
      if (!Number.isFinite(y)) return;
      const t = Number.isFinite(e.timeStamp) && e.timeStamp > 0 ? e.timeStamp : Date.now();
      state.drag = { id: e.pointerId, startY: y, lastY: y, lastT: t, dy: 0, vy: 0 };
      panel.classList?.add('dragging');
      try { head.setPointerCapture?.(e.pointerId); } catch { /* 非真实指针事件无需捕获 */ }
    }
    function onDragMove(e) {
      const dg = state.drag;
      if (!dg || state.closed) return;
      if (e.pointerId !== undefined && dg.id !== undefined && e.pointerId !== dg.id) return;
      if (e.pointerType === 'mouse' && typeof e.buttons === 'number' && e.buttons === 0) {
        onDragEnd(e, true);
        return;
      }
      const y = Number(e.clientY);
      if (!Number.isFinite(y)) return;
      const t = Number.isFinite(e.timeStamp) && e.timeStamp > 0 ? e.timeStamp : Date.now();
      const dt = Math.max(1, t - dg.lastT);
      dg.vy = (y - dg.lastY) / dt;
      dg.lastY = y;
      dg.lastT = t;
      dg.dy = y - dg.startY;
      e.preventDefault?.();
      if (panel.style) {
        panel.style.transform = dg.dy > 0 ? `translateY(${Math.round(dg.dy)}px)` : '';
      }
    }
    function onDragEnd(e, cancelled) {
      const dg = state.drag;
      if (!dg) return;
      if (e && e.pointerId !== undefined && dg.id !== undefined && e.pointerId !== dg.id) return;
      state.drag = null;
      panel.classList?.remove('dragging');
      if (panel.style) panel.style.transform = '';
      try { head.releasePointerCapture?.(dg.id); } catch { /* 指针可能已释放 */ }
      if (cancelled || state.closed) return;
      const next = sheetSnapState({ dy: dg.dy, vy: dg.vy, detent: state.detent, allowFull });
      if (next === 'close') close({ restoreFocus: true });
      else setDetent(next);
    }

    const onDocMove = (e) => onDragMove(e);
    const onDocUp = (e) => onDragEnd(e, false);
    const onDocCancel = (e) => onDragEnd(e, true);

    function onKeyDown(e) {
      if (state.closed || ST.sheet !== api) return;
      if (e.key === 'Escape') {
        e.preventDefault?.();
        e.stopPropagation?.();
        close({ restoreFocus: true });
        return;
      }
      if (e.key === 'Tab') {
        const list = sheetFocusables(panel);
        if (!list.length) {
          e.preventDefault?.();
          panel.focus?.();
          return;
        }
        const first = list[0], last = list[list.length - 1], cur = document.activeElement;
        if (e.shiftKey) {
          if (cur === first || cur === panel || !panel.contains?.(cur)) {
            e.preventDefault?.();
            last.focus?.();
          }
        } else if (cur === last || !panel.contains?.(cur)) {
          e.preventDefault?.();
          first.focus?.();
        }
      }
    }
    function onFocusIn(e) {
      if (state.closed || ST.sheet !== api) return;
      if (e.target && panel.contains && !panel.contains(e.target)) {
        const list = sheetFocusables(panel);
        (list[0] || panel).focus?.();
      }
    }

    function close({ restoreFocus = true, silent = false } = {}) {
      if (state.closed) return;
      state.closed = true;
      state.drag = null;
      document.removeEventListener?.('keydown', onKeyDown, true);
      document.removeEventListener?.('focusin', onFocusIn, true);
      document.removeEventListener?.('pointermove', onDocMove);
      document.removeEventListener?.('pointerup', onDocUp);
      document.removeEventListener?.('pointercancel', onDocCancel);
      wrap.remove?.();
      if (ST.sheet === api) {
        ST.sheet = null;
        root()?.classList?.remove('lp-sheet-open');
      }
      if (!silent && typeof opts.onClose === 'function') opts.onClose();
      if (restoreFocus && prevFocus && typeof prevFocus.focus === 'function') prevFocus.focus();
    }

    bg.addEventListener('click', () => {
      if (Date.now() - state.openedAt < 250) return;
      close({ restoreFocus: true });
    });
    closeBtn.addEventListener('click', () => close({ restoreFocus: true }));
    // 只在 head 绑 pointerdown，move/up/cancel 统一由 document 接管（避免冒泡到 document 时同事件跑两次把速度清零）
    head.addEventListener('pointerdown', onDragStart);

    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('focusin', onFocusIn, true);
    document.addEventListener('pointermove', onDocMove);
    document.addEventListener('pointerup', onDocUp);
    document.addEventListener('pointercancel', onDocCancel);

    document.body.append(wrap);
    root()?.classList?.add('lp-sheet-open');
    ST.lastPage = pageKey();
    const api = {
      el: wrap,
      bgEl: bg,
      panelEl: panel,
      headEl: head,
      bodyEl,
      close,
      setBody,
      setTitle,
      setDetent,
      get detent() { return state.detent; },
      get closed() { return state.closed; },
    };
    ST.sheet = api;

    const firstFocus = bodyEl.querySelector?.('.lp-mi.on, .lp-fam.on, input, button:not([disabled])') || sheetFocusables(panel)[0] || panel;
    firstFocus.focus?.();
    return api;
  }

  // ---- 通用右滑确认（P3 / P4）：≥85% 放行一次、防连滑、竖滑让位滚动、键盘/读屏两步确认 ----
  const SLIDE_THRESHOLD = 0.85;
  const SLIDE_ARM_MS = 3000;
  const SLIDE_BUSY = new Set();
  const SLIDE_FN = new WeakMap();
  const SLIDE_ARM = new WeakMap();
  const SLIDE_JUST_DRAGGED = new WeakMap();
  const SLIDE_JUST_KEY = new WeakMap();
  const SLIDE_BOUND = new WeakSet();
  // 滑过以后还要弹确认框的动作：确认前滑轨显示「等你确认…」，点了确定才换成「正在提交…」（E13）
  const SLIDE_ASKS = new Set(['nd-approve']);
  const SLIDE_WAIT = new Set();
  let slideSeq = 0;

  function slideLabel(text) {
    const t = String(text || '批准').trim();
    if (!t) return '右滑批准 →';
    if (t.startsWith('右滑')) return t;
    return `右滑${t} →`;
  }

  function slideKeyOf(el) {
    if (!el || !el.dataset) return '';
    return el.dataset.slideKey || [el.dataset.slideAct, el.dataset.slideA, el.dataset.slideId].filter(Boolean).join(':');
  }

  function slideIdleAria(el) {
    return `${el?.dataset?.slideText || '右滑批准 →'}，或按两次回车确认`;
  }

  function isSlideConnected(el) {
    if (!el) return false;
    if (typeof el.isConnected === 'boolean') return el.isConnected;
    if (typeof document.contains === 'function') return document.contains(el);
    return true;
  }

  function slideHtml({ label, act = '', a = '', id = '', sha256 = '', disabled = false, tone = 'primary', compact = false, title = '', key = '' } = {}) {
    const text = slideLabel(label);
    const k = key || [act, a, id].filter(Boolean).join(':');
    const busy = Boolean(k && SLIDE_BUSY.has(k));
    const busyText = k && SLIDE_WAIT.has(k) ? '等你确认…' : '正在提交…';
    const isDis = Boolean(disabled) || busy;
    const aria = busy ? busyText : `${text}，或按两次回车确认`;
    return `<div class="lp-slide lp-slide-${esc(tone)}${compact ? ' lp-slide-compact' : ''}${busy ? ' busy' : ''}${disabled ? ' disabled' : ''}" role="button" tabindex="${disabled ? '-1' : '0'}" aria-label="${esc(aria)}" aria-disabled="${isDis ? 'true' : 'false'}"${busy ? ' aria-busy="true"' : ''}${title ? ` title="${esc(title)}"` : ''} data-lp-slide="1" data-slide-text="${esc(text)}"${act ? ` data-slide-act="${esc(act)}"` : ''}${a ? ` data-slide-a="${esc(a)}"` : ''}${id ? ` data-slide-id="${esc(id)}"` : ''}${sha256 ? ` data-slide-sha256="${esc(sha256)}"` : ''}${k ? ` data-slide-key="${esc(k)}"` : ''}${disabled ? ' data-slide-disabled="1"' : ''}>`
      + '<span class="lp-slide-fill" aria-hidden="true"></span>'
      + `<span class="lp-slide-label">${esc(busy ? busyText : text)}</span>`
      + '<span class="lp-slide-live" role="status" aria-live="polite"></span>'
      + `<span class="lp-slide-knob" aria-hidden="true">${busy ? '…' : '→'}</span>`
      + '</div>';
  }

  function slideIsDisabled(el) {
    if (!el) return true;
    const k = slideKeyOf(el);
    return el.dataset?.slideDisabled === '1' || el.classList?.contains('disabled') || el.classList?.contains('busy') || Boolean(k && SLIDE_BUSY.has(k));
  }

  function slideMaxTravel(el) {
    const tr = el.getBoundingClientRect?.();
    const knob = el.querySelector?.('.lp-slide-knob');
    const kr = knob?.getBoundingClientRect?.();
    const tw = (tr && tr.width > 0) ? tr.width : (el.clientWidth || el.offsetWidth || 240);
    const kw = (kr && kr.width > 0) ? kr.width : (knob?.offsetWidth || 44);
    return Math.max(40, tw - kw - 4);
  }

  function setSlideProgress(el, ratio, max) {
    const r = Math.max(0, Math.min(1, ratio));
    const px = Math.round(r * max);
    const pct = Math.round(r * 100);
    el.dataset.progress = String(pct);
    el.style?.setProperty?.('--lp-sx', px + 'px');
    el.style?.setProperty?.('--lp-sp', pct + '%');
    el.classList?.toggle('ready', r >= SLIDE_THRESHOLD);
  }

  function setSlideText(el, label, live, knob) {
    const l = el.querySelector?.('.lp-slide-label');
    if (l && label !== undefined) l.textContent = label;
    const s = el.querySelector?.('.lp-slide-live');
    if (s && live !== undefined) s.textContent = live;
    const k = el.querySelector?.('.lp-slide-knob');
    if (k && knob !== undefined) k.textContent = knob;
  }

  function disarmSlide(el) {
    const arm = SLIDE_ARM.get(el);
    if (arm) {
      clearTimeout(arm.timer);
      SLIDE_ARM.delete(el);
    }
    el.classList?.remove('armed');
    if (!el.classList?.contains('busy')) {
      el.setAttribute?.('aria-label', slideIdleAria(el));
      setSlideText(el, el.dataset?.slideText || '右滑批准 →', '');
    }
  }

  function nudgeSlide(el) {
    setSlideText(el, undefined, '请向右滑到底');
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches) return;
    // 用脚本动画：这份样式表的规则全部挂在 html.lp-narrow 下，关键帧挂不上。
    el.querySelector?.('.lp-slide-knob')?.animate?.(
      [{ translate: '0 0' }, { translate: '14px 0', offset: 0.35 }, { translate: '4px 0', offset: 0.7 }, { translate: '0 0' }],
      { duration: 400, easing: 'ease-out' });
  }

  function resetSlide(el) {
    disarmSlide(el);
    SLIDE_JUST_KEY.delete(el);
    el.classList?.remove('dragging', 'ready', 'busy');
    el.removeAttribute?.('aria-busy');
    const hardDis = el.dataset?.slideDisabled === '1' || el.classList?.contains('disabled');
    el.setAttribute?.('aria-disabled', hardDis ? 'true' : 'false');
    el.setAttribute?.('aria-label', slideIdleAria(el));
    setSlideProgress(el, 0, 1);
    setSlideText(el, el.dataset?.slideText || '右滑批准 →', undefined, '→');
  }

  function runSlideAction(el) {
    if (typeof ACT_FROM === 'object' && ACT_FROM && typeof actWhere === 'function') {
      ACT_FROM.w = actWhere(el);
      ACT_FROM.t = Date.now();
    }
    const fn = SLIDE_FN.get(el);
    if (typeof fn === 'function') return fn(el);
    const act = el.dataset?.slideAct || '';
    if (act === 'lpt:restore') {
      if (window.LPT && typeof LPT.restore === 'function') return LPT.restore();
      return Promise.reject(new Error('暂时无法恢复原样'));
    }
    if (act && typeof ACTS === 'object' && ACTS && typeof ACTS[act] === 'function') {
      const proxy = {
        dataset: {
          act,
          slide: '1', // 告诉动作这是右滑过来的（手机确认框换成一句人话）
          ...(el.dataset.slideA ? { a: el.dataset.slideA } : {}),
          ...(el.dataset.slideId ? { id: el.dataset.slideId } : {}),
          ...(el.dataset.slideSha256 !== undefined ? { sha256: el.dataset.slideSha256 } : {}),
        },
        classList: el.classList || { add() {}, remove() {}, contains: () => false },
        disabled: false,
        setAttribute() {},
        removeAttribute() {},
        confirmed() { markSlideSubmitting(el); },
      };
      return ACTS[act](proxy);
    }
    return Promise.resolve();
  }

  function markSlideSubmitting(el) {
    const k = slideKeyOf(el);
    if (k) SLIDE_WAIT.delete(k);
    el.setAttribute?.('aria-label', '正在提交…');
    setSlideText(el, '正在提交…', '正在提交', '…');
    // 等确认期间首屏定时重画换掉了这根滑轨：重画一次，新滑轨也跟着显示「正在提交…」
    if (!isSlideConnected(el) && ST.homeEl && window.LPT?.mode === 'home') paintHome(ST.homeEl);
  }

  function commitSlide(el) {
    // 操作坞清空时只是整块 hidden，节点还在文档里：看不见的滑轨不提交。
    if (!isSlideConnected(el) || el.closest?.('[hidden]') || slideIsDisabled(el)) return Promise.resolve(false);
    const k = slideKeyOf(el);
    if (k && SLIDE_BUSY.has(k)) return Promise.resolve(false);
    disarmSlide(el);
    const asks = SLIDE_ASKS.has(el.dataset?.slideAct || '') && !SLIDE_FN.get(el);
    if (k) SLIDE_BUSY.add(k);
    if (k && asks) SLIDE_WAIT.add(k);
    el.classList?.add('busy');
    el.classList?.remove('ready', 'dragging');
    el.setAttribute?.('aria-busy', 'true');
    el.setAttribute?.('aria-disabled', 'true');
    setSlideProgress(el, 1, slideMaxTravel(el));
    if (asks) {
      el.setAttribute?.('aria-label', '等你确认…');
      setSlideText(el, '等你确认…', '等你确认', '…');
    } else markSlideSubmitting(el);
    let failed = false;
    return Promise.resolve()
      .then(() => runSlideAction(el))
      .catch((err) => {
        failed = true;
        if (typeof toast === 'function') {
          toast(typeof friendlyErr === 'function' ? friendlyErr(err) : String(err?.message || err), 'err');
        }
        setSlideText(el, undefined, '提交失败，可重新右滑');
      })
      .finally(() => {
        if (k) { SLIDE_BUSY.delete(k); SLIDE_WAIT.delete(k); }
        if (!failed && ST.cardSlideId && el.dataset?.slideId && ST.cardSlideId === el.dataset.slideId) {
          ST.cardSlideId = '';
        }
        resetSlide(el);
        syncDock();
        if (ST.homeEl && window.LPT?.mode === 'home') paintHome(ST.homeEl);
      });
  }

  function armOrConfirmSlide(el) {
    if (!isSlideConnected(el) || slideIsDisabled(el)) return;
    if (SLIDE_ARM.has(el)) {
      commitSlide(el);
      return;
    }
    el.classList?.add('armed');
    el.setAttribute?.('aria-label', '再按一次确认');
    setSlideText(el, '再按一次确认', '再按一次确认');
    const timer = setTimeout(() => disarmSlide(el), SLIDE_ARM_MS);
    SLIDE_ARM.set(el, { timer });
  }

  let slideTouchBound = false;
  function onSlideTouchMove(e) {
    if (ST.slideDrag && ST.slideDrag.locked === 'x') e.preventDefault?.();
  }
  function attachSlideTouchMove() {
    if (slideTouchBound) return;
    slideTouchBound = true;
    document.addEventListener('touchmove', onSlideTouchMove, { passive: false });
  }
  function detachSlideTouchMove() {
    if (!slideTouchBound) return;
    slideTouchBound = false;
    document.removeEventListener?.('touchmove', onSlideTouchMove);
  }

  function cancelSlideDrag() {
    const dg = ST.slideDrag;
    if (!dg) return;
    ST.slideDrag = null;
    detachSlideTouchMove();
    dg.el.classList?.remove('dragging');
    root()?.classList?.remove('lp-sliding');
    try { dg.el.releasePointerCapture?.(dg.id); } catch { /* 指针可能已释放 */ }
    resetSlide(dg.el);
  }

  function handleSlidePointerDown(el, e) {
    if (typeof e.button === 'number' && e.button > 0) return;
    if (ST.slideDrag) cancelSlideDrag();
    if (!isSlideConnected(el) || slideIsDisabled(el)) return;
    const x = Number(e.clientX), y = Number(e.clientY);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    disarmSlide(el);
    ST.slideDrag = {
      el,
      id: e.pointerId,
      startX: x,
      startY: y,
      max: slideMaxTravel(el),
      locked: null,
      ratio: 0,
      moved: false,
    };
    attachSlideTouchMove();
  }

  function handleSlidePointerMove(e) {
    const dg = ST.slideDrag;
    if (!dg) return;
    if (e.pointerId !== undefined && dg.id !== undefined && e.pointerId !== dg.id) return;
    if (!isSlideConnected(dg.el)) {
      cancelSlideDrag();
      return;
    }
    if (e.pointerType === 'mouse' && typeof e.buttons === 'number' && e.buttons === 0) {
      handleSlidePointerEnd(e, true);
      return;
    }
    const x = Number(e.clientX), y = Number(e.clientY);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    const dx = x - dg.startX;
    const dy = y - dg.startY;
    if (dg.locked === null) {
      if (Math.abs(dx) < 6 && Math.abs(dy) < 6) return;
      if (Math.abs(dy) > Math.abs(dx)) {
        dg.locked = 'y';
        setSlideProgress(dg.el, 0, dg.max);
        return;
      }
      if (dx > 0) {
        dg.locked = 'x';
        dg.moved = true;
        dg.el.classList?.add('dragging');
        root()?.classList?.add('lp-sliding');
        try { dg.el.setPointerCapture?.(e.pointerId); } catch { /* 合成事件跳过捕获 */ }
      } else {
        return;
      }
    }
    if (dg.locked === 'x') {
      e.preventDefault?.();
      dg.ratio = Math.max(0, Math.min(1, dx / dg.max));
      setSlideProgress(dg.el, dg.ratio, dg.max);
    }
  }

  function handleSlidePointerEnd(e, cancelled) {
    const dg = ST.slideDrag;
    if (!dg) return;
    if (e && e.pointerId !== undefined && dg.id !== undefined && e.pointerId !== dg.id) return;
    ST.slideDrag = null;
    detachSlideTouchMove();
    const { el, locked, ratio, moved, id } = dg;
    el.classList?.remove('dragging');
    root()?.classList?.remove('lp-sliding');
    try { el.releasePointerCapture?.(id); } catch { /* 指针可能已释放 */ }
    if (!isSlideConnected(el)) {
      resetSlide(el);
      return;
    }
    if (moved) SLIDE_JUST_DRAGGED.set(el, Date.now());
    if (cancelled || locked !== 'x' || ratio < SLIDE_THRESHOLD) {
      resetSlide(el);
      // 只点了一下没滑：不提交，但要让人知道该怎么做（读屏听得到，滑块轻晃一下）。
      if (!cancelled && !moved && !slideIsDisabled(el)) nudgeSlide(el);
      return;
    }
    commitSlide(el);
  }

  function handleSlideKeyDown(el, e) {
    if (!el) return;
    if (e.key === 'Escape') {
      if (SLIDE_ARM.has(el)) {
        e.preventDefault?.();
        e.stopPropagation?.();
        disarmSlide(el);
      }
      return;
    }
    if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
      e.preventDefault?.();
      e.stopPropagation?.();
      if (e.repeat) return;
      SLIDE_JUST_KEY.set(el, Date.now());
      armOrConfirmSlide(el);
    }
  }

  function handleSlideClick(el, e) {
    if (!el) return;
    const now = Date.now();
    if (now - (SLIDE_JUST_DRAGGED.get(el) || 0) < 350) return;
    if (now - (SLIDE_JUST_KEY.get(el) || 0) < 100) return;
    // 只接受读屏 / 键盘的激活点击（detail === 0）；旧内核 click 没有 pointerType，避免轻点两次误触发
    if (e.detail === 0) {
      e.preventDefault?.();
      e.stopPropagation?.();
      armOrConfirmSlide(el);
    }
  }

  function bindSlideEl(el) {
    if (!el || SLIDE_BOUND.has(el)) return el;
    SLIDE_BOUND.add(el);
    el.addEventListener('pointerdown', (e) => { e._lpSlide = true; handleSlidePointerDown(el, e); });
    el.addEventListener('pointermove', (e) => { e._lpSlide = true; handleSlidePointerMove(e); });
    el.addEventListener('pointerup', (e) => { e._lpSlide = true; handleSlidePointerEnd(e, false); });
    el.addEventListener('pointercancel', (e) => { e._lpSlide = true; handleSlidePointerEnd(e, true); });
    el.addEventListener('keydown', (e) => { e._lpSlide = true; handleSlideKeyDown(el, e); });
    el.addEventListener('click', (e) => { e._lpSlide = true; handleSlideClick(el, e); });
    el.addEventListener('blur', () => disarmSlide(el));
    return el;
  }

  function slider({ label = '批准', onConfirm, disabled = false, tone = 'primary', compact = false, title = '' } = {}) {
    const text = slideLabel(label);
    const key = `custom:${++slideSeq}`;
    const el = document.createElement('div');
    el.className = `lp-slide lp-slide-${tone}${compact ? ' lp-slide-compact' : ''}${disabled ? ' disabled' : ''}`;
    el.setAttribute('role', 'button');
    el.setAttribute('tabindex', disabled ? '-1' : '0');
    el.setAttribute('aria-label', `${text}，或按两次回车确认`);
    el.setAttribute('aria-disabled', disabled ? 'true' : 'false');
    if (title) el.setAttribute('title', title);
    el.dataset.lpSlide = '1';
    el.dataset.slideText = text;
    el.dataset.slideKey = key;
    if (disabled) el.dataset.slideDisabled = '1';

    const fill = document.createElement('span');
    fill.className = 'lp-slide-fill';
    fill.setAttribute('aria-hidden', 'true');
    const lbl = document.createElement('span');
    lbl.className = 'lp-slide-label';
    lbl.textContent = text;
    const live = document.createElement('span');
    live.className = 'lp-slide-live';
    live.setAttribute('role', 'status');
    live.setAttribute('aria-live', 'polite');
    const knob = document.createElement('span');
    knob.className = 'lp-slide-knob';
    knob.setAttribute('aria-hidden', 'true');
    knob.textContent = '→';

    el.append(fill, lbl, live, knob);
    if (typeof onConfirm === 'function') SLIDE_FN.set(el, onConfirm);
    return bindSlideEl(el);
  }

  document.addEventListener('pointerdown', (e) => {
    if (e._lpSlide) return;
    const el = e.target?.closest?.('[data-lp-slide="1"]');
    if (el) handleSlidePointerDown(el, e);
  });
  document.addEventListener('pointermove', (e) => { if (!e._lpSlide) handleSlidePointerMove(e); });
  document.addEventListener('pointerup', (e) => { if (!e._lpSlide) handleSlidePointerEnd(e, false); });
  document.addEventListener('pointercancel', (e) => { if (!e._lpSlide) handleSlidePointerEnd(e, true); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && ST.cardSlideId) {
      ST.cardSlideId = '';
      if (ST.homeEl && window.LPT?.mode === 'home') paintHome(ST.homeEl);
    }
    if (e._lpSlide) return;
    const el = e.target?.closest?.('[data-lp-slide="1"]');
    if (el) handleSlideKeyDown(el, e);
  });
  document.addEventListener('click', (e) => {
    if (e._lpSlide) return;
    const el = e.target?.closest?.('[data-lp-slide="1"]');
    if (el) handleSlideClick(el, e);
  });
  document.addEventListener('focusout', (e) => {
    const el = e.target?.closest?.('[data-lp-slide="1"]');
    if (el && SLIDE_ARM.has(el)) disarmSlide(el);
  });

  // ---- 拇指操作坞（U10，M1 Flow 待批单；P3 批准改右滑确认） ----
  function ensureDock() {
    if (ST.dockEl && ST.dockEl.isConnected) return ST.dockEl;
    const d = document.createElement('div');
    d.id = 'lp-thumb-dock';
    d.className = 'lp-thumb-dock';
    d.setAttribute('role', 'region');
    d.setAttribute('aria-label', '快捷审批操作');
    d.hidden = true;
    document.body.append(d);
    ST.dockEl = d;
    return d;
  }

  function dockHtmlFor(id, j, d) {
    const b = d?.id ? d : j;
    if (!b) return '';
    const s = b.status || '';
    if (!WAIT_STATUSES.includes(s)) return '';

    const pb = phoneBlockText(d) || phoneBlockText(j);
    const canReworkOrRetry = can('POST', '/flow/action', 'rework') || can('POST', '/flow/action', 'retry');

    if (s === 'awaiting' || s === 'conflict') {
      const patchErr = d && typeof flPatchProblem === 'function' ? flPatchProblem(d) : '';
      let msg = '';
      let slide = '';
      const btns = [];

      if (pb) {
        msg = `到电脑上处理：${pb}`;
      } else if (d?.hardBlock) {
        msg = '触发了保护规则，不能批准';
      } else if (patchErr) {
        msg = '改动还没读完整，先重新读取';
        btns.push(`<button type="button" class="btn primary lp-dock-btn" data-act="fl-refresh-job" data-id="${esc(id)}">重新读取</button>`);
      } else if (d && d.windowCanApprove === false) {
        msg = '流程还没走到批准这一步';
      } else if (!can('POST', '/flow/action', 'approve')) {
        msg = '这一步要到电脑上做';
      } else {
        const ready = Boolean(d && d.id && d.sha256);
        slide = slideHtml({ label: '批准', act: 'fl-do', a: 'approve', id, sha256: d?.sha256 || '', disabled: !ready });
      }

      if (!patchErr) {
        if (can('POST', '/flow/action', 'reject')) {
          btns.push(`<button type="button" class="btn lp-dock-btn lp-dock-reject" data-act="fl-do" data-a="reject" data-id="${esc(id)}">拒绝</button>`);
        }
        if (canReworkOrRetry) {
          btns.push('<button type="button" class="btn lp-dock-btn lp-dock-note" data-lpp="dock-note">补一句</button>');
        }
      }

      if (!msg && !slide && !btns.length) return '';
      return `${msg ? `<div class="lp-dock-msg" role="status">${esc(msg)}</div>` : ''}${slide ? `<div class="lp-dock-slide">${slide}</div>` : ''}${btns.length ? `<div class="lp-dock-acts">${btns.join('')}</div>` : ''}`;
    }

    if (s === 'awaiting-impact') {
      let msg = pb ? `到电脑上处理：${pb}` : '';
      let slide = '';
      const btns = [];
      if (!pb) {
        if (can('POST', '/flow/action', 'impact-approve')) {
          slide = slideHtml({ label: '同意，开始改', act: 'fl-do', a: 'impact-approve', id, sha256: d?.impactSha256 || '', disabled: !d?.impact });
        } else {
          msg = '这一步要到电脑上做';
        }
      }
      if (can('POST', '/flow/action', 'impact-rewrite')) {
        btns.push(`<button type="button" class="btn lp-dock-btn" data-act="fl-do" data-a="impact-rewrite" data-id="${esc(id)}" data-sha256="${esc(d?.impactSha256 || '')}"${d?.impact ? '' : ' disabled'}>打回重写</button>`);
      }
      if (can('POST', '/flow/action', 'impact-cancel')) {
        btns.push(`<button type="button" class="btn lp-dock-btn" data-act="fl-do" data-a="impact-cancel" data-id="${esc(id)}">不做了</button>`);
      }
      if (!msg && !slide && !btns.length) return '';
      return `${msg ? `<div class="lp-dock-msg" role="status">${esc(msg)}</div>` : ''}${slide ? `<div class="lp-dock-slide">${slide}</div>` : ''}${btns.length ? `<div class="lp-dock-acts">${btns.join('')}</div>` : ''}`;
    }

    if (s === 'awaiting-start') {
      const stb = b.sensitiveToolsBlock;
      let msg = pb ? `到电脑上处理：${pb}` : '';
      let slide = '';
      const btns = [];
      if (!pb && stb) {
        if (can('POST', '/flow/action', 'allow-sensitive-tools')) {
          slide = slideHtml({ label: '这次允许', act: 'fl-do', a: 'allow-sensitive-tools', id });
        } else {
          msg = '这一步要到电脑上做';
        }
      } else if (!pb && !can('POST', '/api/local-node')) {
        msg = '首次允许开跑要到电脑上确认';
      }
      if (can('POST', '/flow/action', 'cancel')) {
        btns.push(`<button type="button" class="btn lp-dock-btn" data-act="fl-do" data-a="cancel" data-id="${esc(id)}">取消</button>`);
      }
      if (!msg && !slide && !btns.length) return '';
      return `${msg ? `<div class="lp-dock-msg" role="status">${esc(msg)}</div>` : ''}${slide ? `<div class="lp-dock-slide">${slide}</div>` : ''}${btns.length ? `<div class="lp-dock-acts">${btns.join('')}</div>` : ''}`;
    }

    return '';
  }

  function codeDockHtml(st, typing = false) {
    if (!st || !st.inChat) return null;
    const s = st.sess;
    const a = st.pendingApproval;
    const showInput = Boolean(typing && st.canInput);

    if (a && s && !showInput) {
      if (!can('POST', '/flow/code/session', 'approve')) {
        return { mode: 'code-approve', label: '快捷审批操作', html: '<div class="lp-dock-msg" role="status">这一步要到电脑上做</div>' };
      }
      const pb = inPhone() ? phoneBlockText(a) : '';
      const attrs = `data-lpp="code-approve" data-id="${esc(s.id)}" data-request="${esc(a.aid)}"`;
      if (pb) {
        return {
          mode: 'code-approve',
          label: '快捷审批操作',
          html: `<div class="lp-dock-msg" role="status">到电脑上处理：${esc(pb)}</div><div class="lp-dock-acts"><button type="button" class="btn lp-dock-btn lp-dock-reject" ${attrs} data-v="reject">拒绝</button></div>`,
        };
      }
      return {
        mode: 'code-approve',
        label: '快捷审批操作',
        html: `<div class="lp-dock-acts"><button type="button" class="btn primary lp-dock-btn lp-dock-approve" ${attrs} data-v="allow">允许一次</button><button type="button" class="btn lp-dock-btn lp-dock-reject" ${attrs} data-v="reject">拒绝</button></div>`,
      };
    }

    if (showInput) {
      const chips = [];
      const hasFiles = Array.isArray(st.files) && st.files.length > 0;
      if (!inPhone() || hasFiles) {
        chips.push('<button type="button" class="btn sm lp-dock-chip lp-dock-chip-at" data-cm-ins="@" aria-label="引用文件">@文件</button>');
      }
      chips.push('<button type="button" class="btn sm lp-dock-chip lp-dock-chip-slash" data-cm-ins="/" aria-label="打开命令和模板">/模板</button>');
      if (st.running && can('POST', '/flow/code/session', 'stop')) {
        chips.push('<button type="button" class="btn sm lp-dock-chip lp-dock-chip-stop" data-lpp="code-chip-stop" aria-label="停止这一轮">停下</button>');
      }
      if (!chips.length) return null;
      return {
        mode: 'code-input',
        label: '快捷输入操作',
        html: `<div class="lp-dock-chips" role="toolbar" aria-label="快捷输入">${chips.join('')}</div>`,
      };
    }

    return null;
  }

  function hideDock(r, dock) {
    dock.hidden = true;
    delete dock.dataset.dockMode;
    r?.classList?.remove('lp-has-dock');
    if (r?.dataset) delete r.dataset.dockMode;
    r?.style?.removeProperty?.('--lp-dock-h');
  }

  // Code 权限坞刚冒出来 / 换了内容时会顶掉输入框原来的位置：这一小段时间里的点击多半是冲着输入框去的，不算数。
  const DOCK_GUARD_MS = 600;
  function showDock(r, dock, mode, label, html) {
    if (mode === 'code-approve' && (dock.hidden || ST.html.get(dock) !== html)) ST.dockAt = Date.now();
    dock.dataset.dockMode = mode;
    dock.setAttribute('aria-label', label);
    setHtml(dock, html);
    dock.hidden = false;
    r?.classList?.add('lp-has-dock');
    if (r?.dataset) r.dataset.dockMode = mode;
    if (dock.offsetHeight > 0 && r?.style?.setProperty) {
      r.style.setProperty('--lp-dock-h', dock.offsetHeight + 'px');
    }
  }

  function syncDock() {
    const r = root();
    const dock = ensureDock();
    const onTask = ST.narrow && typeof S === 'object' && S.page === 'flow' && window.LPT && LPT.mode === 'task' && LPT.job;
    if (onTask) {
      const id = LPT.job;
      const j = jobsList().find((x) => x.id === id) || null;
      const d = (typeof FL === 'object' && FL.detail && FL.detail[id]) || null;
      const html = dockHtmlFor(id, j, d);
      if (!html) return hideDock(r, dock);
      return showDock(r, dock, 'flow', '快捷审批操作', html);
    }
    const onCodePage = ST.narrow && typeof S === 'object' && S.page === 'flow' && window.LPT && LPT.mode === 'code' && typeof window.lpCode?.dockState === 'function';
    if (onCodePage) {
      const activeEl = document.activeElement;
      const focusedMain = Boolean(activeEl && activeEl.id === 'cm-input');
      const focusedOtherText = Boolean(activeEl && isTextControl(activeEl) && activeEl.id !== 'cm-input');
      const kbdOrFocus = Boolean(r?.classList?.contains('lp-input-focus') || r?.classList?.contains('lp-kbd-open'));
      const typing = focusedMain || (kbdOrFocus && !focusedOtherText);
      const res = codeDockHtml(window.lpCode.dockState(), typing);
      if (!res || !res.html) return hideDock(r, dock);
      return showDock(r, dock, res.mode, res.label, res.html);
    }
    hideDock(r, dock);
  }

  // ---- 窄屏顶栏快捷按钮（首页返回 + 新任务，仅窄屏显示） ----
  function ensureHead() {
    if (ST.headEl && ST.headEl.isConnected) return ST.headEl;
    const head = document.querySelector('.lp-head');
    if (!head) return null;
    const box = document.createElement('div');
    box.id = 'lp-phone-head';
    box.className = 'lp-phone-head';
    box.hidden = true;
    head.append(box);
    ST.headEl = box;
    return box;
  }

  function syncHead() {
    const box = ensureHead();
    if (!box) return;
    const inFlow = root()?.dataset?.app !== 'code';
    if (!ST.narrow || !inFlow) {
      box.hidden = true;
      return;
    }
    const mode = window.LPT ? LPT.mode : '';
    const onHome = typeof S === 'object' && S.page === 'flow' && mode === 'home';
    const onNew = typeof S === 'object' && S.page === 'flow' && mode === 'new';
    const canNew = can('POST', '/flow/jobs');
    const html = `${onHome ? '' : '<button type="button" class="btn sm ghost lp-ph-hbtn" data-lpp="home">动态</button>'}${!onNew && canNew ? '<button type="button" class="btn sm lp-ph-hbtn lp-ph-hnew" data-lp="new">+ 新任务</button>' : ''}`;
    box.hidden = !html;
    setHtml(box, html);
  }

  // ---- 窄屏开关同步 ----
  function syncNarrow() {
    const was = ST.narrow;
    ST.narrow = isNarrow();
    root()?.classList?.toggle('lp-narrow', ST.narrow);
    syncPerms();
    syncViewport();
    // 从窄屏拉宽到桌面（≥761px）：收起底部抽屉和卡片滑轨；如果正停在手机首屏，切回桌面默认页
    if (was && !ST.narrow) {
      if (ST.sheet && !ST.sheet.closed) ST.sheet.close({ restoreFocus: false });
      ST.cardSlideId = '';
      if (window.LPT && LPT.mode === 'home') LPT.openNew();
    }
    if (was !== ST.narrow) {
      if (window.LPT && LPT.mode === 'code' && typeof window.lpCode?.onNarrowChange === 'function') {
        window.lpCode.onNarrowChange(ST.narrow);
      } else if (window.LPT && LPT.mode === 'task' && typeof LPT.repaint === 'function' && document.getElementById('lp-wf') && document.getElementById('lp-col')) {
        LPT.repaint();
      } else if (typeof FL === 'object' && FL && FL.open && typeof flPaint === 'function') {
        if (FL.detailHtml) delete FL.detailHtml[FL.open];
        flPaint(FL.open);
      }
    }
    syncHead();
    syncDock();
    if (ST.narrow && window.LPT && LPT.mode === 'home' && ST.homeEl) {
      paintHome(ST.homeEl);
    }
  }

  // ---- 交互事件 ----
  function openNeedItem(btn) {
    const code = btn.dataset.code;
    if (code && window.lpCode) return lpCode.openSess(code);
    const kind = btn.dataset.kind || '';
    const jid = btn.dataset.job || '';
    const id = btn.dataset.id || '';
    const jobs = jobsList();
    if (jid && window.LPT) return LPT.open(jid);
    if (id && jobs.some((j) => j.id === id) && window.LPT) return LPT.open(id);
    if (kind === 'login') {
      if (window.LoopPhone && !can('POST', '/ai/accounts')) return typeof toast === 'function' && toast('这一步要到电脑上做');
      return typeof go === 'function' && go('claude');
    }
    if (kind === 'cloud-quota') {
      if (window.LoopPhone && !can('POST', '/flow/config')) return typeof toast === 'function' && toast('这一步要到电脑上做');
      return typeof go === 'function' && go('settings');
    }
    if (kind === 'sched' && window.lpSched) return lpSched.open();
    if (kind === 'board' || kind === 'github-cap' || kind === 'signal-cap') {
      if (window.LPT) LPT.leave();
      if (typeof S === 'object' && S.page !== 'flow' && typeof go === 'function') go('flow');
      if (typeof agView === 'function') agView('board');
      return;
    }
    if (kind === 'rules') {
      if (window.LPT) LPT.leave();
      if (typeof S === 'object' && S.page !== 'flow' && typeof go === 'function') go('flow');
      if (typeof agView === 'function') agView('rules');
      return;
    }
    // 认不出的类型且没有对应单号：去任务列表查看
    if (window.LPT) LPT.leave();
    if (typeof S === 'object' && S.page !== 'flow' && typeof go === 'function') go('flow');
    if (typeof agView === 'function') agView('jobs');
  }

  function focusNoteComposer() {
    const wf = document.getElementById('lp-wf');
    if (wf && !wf.classList.contains('closed')) {
      const wsBtn = document.querySelector('#page-lp [data-lpt="ws"]');
      if (wsBtn) wsBtn.click();
    }
    const input = document.getElementById('lp-input');
    if (!input) return;
    if (typeof input.scrollIntoView === 'function') input.scrollIntoView({ block: 'center' });
    input.focus();
  }

  document.addEventListener('click', (e) => {
    const outsideCardSlide = Boolean(ST.cardSlideId && !e.target?.closest?.('.lp-ph-card[data-slide-open="1"] .lp-ph-acts, [data-lpp="card-approve"]'));
    if (outsideCardSlide) ST.cardSlideId = '';
    const repaintCollapsed = () => {
      if (outsideCardSlide && ST.homeEl && window.LPT?.mode === 'home') paintHome(ST.homeEl);
    };
    // 只管手机首屏自己那颗刷新；左栏原有的「重新读取」也带 data-lp="refresh"，不能让它在电脑上多发一次请求
    const ref = e.target?.closest?.('.lp-ph-ref');
    if (ref && typeof fwLoad === 'function') Promise.resolve(fwLoad()).catch(() => { /* 刷新失败交由常规提示 */ });
    const b = e.target?.closest?.('[data-lpp]');
    if (!b) { repaintCollapsed(); return; }
    const act = b.dataset.lpp;
    if (act === 'home') { openHome(); return; }
    if (act === 'open-need') { openNeedItem(b); repaintCollapsed(); return; }
    if (act === 'dock-note') { focusNoteComposer(); repaintCollapsed(); return; }
    if (act === 'code-approve') {
      e.stopPropagation?.();
      if (ST.dockAt && Date.now() - ST.dockAt < DOCK_GUARD_MS) return;
      window.lpCode?.decideApproval?.(b.dataset.id, b.dataset.request, b.dataset.v);
      return;
    }
    if (act === 'code-chip-stop') {
      e.stopPropagation?.();
      window.lpCode?.stop?.();
      return;
    }
    if (act === 'card-approve') {
      e.stopPropagation?.();
      ST.cardSlideId = b.dataset.id || '';
      if (ST.homeEl) paintHome(ST.homeEl);
      const sl = ST.homeEl?.querySelector?.('.lp-ph-card[data-slide-open="1"] [data-lp-slide="1"]');
      sl?.focus?.();
      return;
    }
    if (act === 'card-approve-cancel') {
      e.stopPropagation?.();
      ST.cardSlideId = '';
      if (ST.homeEl) paintHome(ST.homeEl);
      return;
    }
    repaintCollapsed();
  });

  document.addEventListener('mousedown', (e) => {
    if (e.target?.closest?.('.lp-dock-chip')) e.preventDefault?.();
  });

  document.addEventListener('toggle', (e) => {
    const d = e.target;
    if (d && d.dataset && d.dataset.lppRun === '1') {
      ST.runOpen = Boolean(d.open);
      const tip = d.querySelector?.('.lp-ph-toggle-tip');
      if (tip) tip.textContent = ST.runOpen ? '收起' : '展开';
    }
  }, true);

  // ---- 系统返回键（E2）：真手机上进了详情 / 抽屉 / 底部抽屉 / 弹窗就在历史里垫一层 ----
  // 返回键先关最上面那层、再回首屏，到了首屏再按才离开手机页。界面上自己关掉的，悄悄把垫的那层退掉，
  // 免得下一次返回「按了没反应」。只在手机壳里做，电脑窗口拖窄不碰浏览器历史。
  const backOn = () => ST.narrow && inPhone() && typeof history === 'object' && history && typeof history.pushState === 'function';
  const openDialog = () => {
    const list = document.querySelectorAll?.('dialog[open]') || [];
    return list.length ? list[list.length - 1] : null;
  };
  const offHome = () => Boolean(window.LPT && root()?.dataset?.app !== 'code' && typeof S === 'object' && S && S.ready
    && LPT.mode !== 'home');
  function hasLayer() {
    return Boolean(openDialog() || (ST.sheet && !ST.sheet.closed) || root()?.classList?.contains('lp-open') || offHome());
  }
  function syncBack() {
    const B = ST.back;
    if (!backOn() || B.busy || B.skip > 0) return;
    const layered = hasLayer();
    if (layered && !B.pushed) {
      try { history.pushState({ lpBack: 1 }, ''); B.pushed = true; } catch { /* 浏览器不让改历史就照旧 */ }
    } else if (!layered && B.pushed) {
      B.pushed = false; B.skip++;
      try { history.back(); } catch { B.skip--; }
    }
  }
  function closeTopLayer() {
    const dlg = openDialog();
    if (dlg) {
      // 和按 Esc 一样：弹窗自己拦了（比如有没存的内容）就不关
      let go = true;
      try { go = dlg.dispatchEvent(new Event('cancel', { cancelable: true })); } catch { /* 老内核没有可取消事件 */ }
      if (go && dlg.open) dlg.close?.();
      return;
    }
    if (ST.sheet && !ST.sheet.closed) { ST.sheet.close({ restoreFocus: true }); return; }
    if (root()?.classList?.contains('lp-open')) { window.lpCloseMenu?.(); return; }
    if (!offHome()) return;
    // 单子页先收起盖在对话上的改动区，再按一次才回首屏
    const wf = document.getElementById('lp-wf');
    if (LPT.mode === 'task' && wf && !wf.classList?.contains('closed')) {
      const ws = document.querySelector('#page-lp [data-lpt="ws"]');
      if (ws) { ws.click(); return; }
    }
    if (ST.cardSlideId) ST.cardSlideId = '';
    openHome();
  }
  addEventListener('popstate', (e) => {
    const B = ST.back;
    if (B.skip > 0) { B.skip--; syncBack(); return; } // 自己退掉的那一层
    if (e && e.state && e.state.lpBack) { B.pushed = true; syncBack(); return; } // 前进回到垫的那层
    if (!B.pushed) return; // 不是我们垫的，浏览器照常离开
    B.pushed = false;
    if (!backOn()) return;
    B.busy = true;
    try { closeTopLayer(); } finally { B.busy = false; }
    syncBack(); // 还有层（比如关了抽屉还在详情里）就再垫一层
  });
  // 抽屉（html.lp-open）、底部抽屉（html.lp-sheet-open）、弹窗（dialog[open]）开合都不经过 lpPhone.sync，在这里盯着
  if (typeof MutationObserver === 'function' && root()) {
    try {
      new MutationObserver(() => syncBack()).observe(root(), { attributes: true, attributeFilter: ['class'] });
      new MutationObserver(() => syncBack()).observe(document.body || root(), { attributes: true, subtree: true, attributeFilter: ['open'] });
    } catch { /* 测试环境根元素非真实 Node 时略过 */ }
  }

  // 注册手机首屏页到 LPT
  if (window.LPT && typeof LPT.page === 'function') {
    LPT.page('home', {
      paint: paintHome,
      tick: () => { if (ST.homeEl) paintHome(ST.homeEl); },
    });
  }

  // 监听宽度与 data-phone 变化
  if (mq && typeof mq.addEventListener === 'function') mq.addEventListener('change', syncNarrow);
  addEventListener('resize', syncNarrow);
  if (typeof MutationObserver === 'function' && root()) {
    try {
      new MutationObserver(syncNarrow).observe(root(), { attributes: true, attributeFilter: ['data-phone'] });
    } catch { /* 测试环境根元素非真实 Node 时略过 */ }
  }

  // 同步入口供 loop-shell.js / loop-task.js / flow.js 调用
  window.lpPhone = {
    isNarrow,
    inPhone,
    can,
    phoneBlockText,
    isProjectAllowed,
    openHome,
    sync: () => { syncPageChange(); syncPerms(); syncHead(); syncDock(); syncBack(); },
    syncNarrow,
    syncDock,
    syncHead,
    homeHtml,
    dockHtmlFor,
    codeDockHtml,
    sheet,
    sheetSnapState,
    slider,
    slideHtml,
    slideLabel,
  };

  syncNarrow();
})();
