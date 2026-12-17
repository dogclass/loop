'use strict';
// 回环「定时任务」页：我的 / 模板两栏；搜索、筛选（计划 / 状态 / 来源）、排序（下次运行 / 名称）、新建（和主控一起建 / 手动设置）。
// 数据走 /flow/schedules（和工作流页「定时任务」卡同一份）；时间按北京时间存，界面也按北京时间写。
(() => {
  if (!document.documentElement.hasAttribute('data-loop') || !window.LPT) return;
  const get = (k, d) => { try { return localStorage.getItem(k) ?? d; } catch { return d; } };
  const put = (k, v) => { try { localStorage.setItem(k, v); } catch { /* 存不了就只管这一次 */ } };
  const $id = (x) => document.getElementById(x);
  const svg = (p, w = 18) => `<svg width="${w}" height="${w}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${p}</svg>`;
  const I = {
    search: svg('<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>'),
    filter: svg('<path d="M4 6h16M7 12h10M10 18h4"/>'),
    sort: svg('<path d="M7 4v16M3 8l4-4 4 4M17 20V4M13 16l4 4 4-4"/>'),
    down: svg('<path d="m6 9 6 6 6-6"/>', 14),
    check: svg('<path d="m5 12 5 5 9-10"/>', 16),
    clock: svg('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>', 14),
    chat: svg('<path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z"/>', 16),
    gear: svg('<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>', 16),
    more: svg('<circle cx="5" cy="12" r="1.3"/><circle cx="12" cy="12" r="1.3"/><circle cx="19" cy="12" r="1.3"/>', 16),
    x: svg('<path d="M18 6 6 18M6 6l12 12"/>', 18),
    right: svg('<path d="m9 6 6 6-6 6"/>', 14),
    pulse: svg('<path d="M3 12h4l3-8 4 16 3-8h4"/>'),
    deps: svg('<path d="m21 8-9-5-9 5 9 5 9-5zM3 8v8l9 5 9-5V8"/>'),
    review: svg('<circle cx="6" cy="6" r="2.5"/><circle cx="6" cy="18" r="2.5"/><circle cx="18" cy="18" r="2.5"/><path d="M6 8.5v7M18 15.5V11a3 3 0 0 0-3-3h-4"/>'),
    test: svg('<path d="M9 3h6M10 3v6L4.5 19a1.5 1.5 0 0 0 1.3 2h12.4a1.5 1.5 0 0 0 1.3-2L14 9V3"/><path d="M7 15h10"/>'),
    flaky: svg('<path d="M4 17c3 0 3-10 6-10s3 10 6 10 3-6 4-6"/>'),
    todo: svg('<path d="M9 6h11M9 12h11M9 18h11"/><path d="m3 6 1.5 1.5L7 5M3 12l1.5 1.5L7 11"/>'),
    notes: svg('<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6M8 13h8M8 17h5"/>'),
    docs: svg('<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20V3H6.5A2.5 2.5 0 0 0 4 5.5z"/><path d="M8 7h8M8 11h6"/>'),
  };
  // 手绘感的空状态闹钟
  const CLOCK = `<svg class="lpsc-clock" width="96" height="104" viewBox="0 0 96 104" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M40 6.5h16.5M48.2 7v9"/><path d="M42 14.5c.3 2 13 2.2 12.6-.4"/>
    <path class="f" d="M48 17.5c22.5-.6 41.2 17.6 40.5 40.2-.6 21.6-18.6 39.4-40.7 39-22.2-.4-39.7-18.3-39.3-40.2C8.9 34.8 26.6 18 48 17.5z"/>
    <path d="M47.6 31.5 47.2 57.6l16.3-8.9"/></svg>`;

  // ---- 模板分组（U68：按实际任务命名，文档日常在前，为视频模板预留分组） ----
  const TPL_GROUPS = [
    { id: 'docs', title: '文档与日常' },
    // 预留给 N2 ① 四个一键视频模板（降噪 / 拼接 / 改尺寸 / 加字幕），入口由另一单接入
    { id: 'video', title: '视频处理' },
    { id: 'code', title: '代码与仓库' },
  ];
  // 内置改名检查：和 remote/flow-verify.js 的 RENAME_CHECK 是同一句。后端认出它就不跑命令，改完核对文件数、内容哈希，只许名字变
  const RENAME_CHECK = '内置检查：只改名字';
  const TPL = [
    { id: 'org-docs', group: 'docs', ic: 'docs', name: '整理文档', desc: '按日期和主题梳理文件夹里的文档，标出重复和过时文件，给出整理清单。', when: { at: '09:30', days: [1] }, mode: 'read',
      prompt: '查看这个文件夹里的所有文档，按日期和主题分组列出清单，标出疑似重复、过时或命名混乱的文件，给出整理建议。先不要改动原文件。' },
    // 自带改名检查（F18）：可改文件的定时任务必须有自动检查，这个模板不用你填命令，改完自动核对只动了名字
    { id: 'batch-rename', group: 'docs', ic: 'notes', name: '批量改名', desc: '按统一规则整理新放进来的文件名，改名方案先给你看，同意后再生效。', when: { at: '18:00', days: [5] }, mode: 'write', verify: RENAME_CHECK,
      prompt: '检查这个文件夹里的文件命名，按「日期-主题」的统一格式整理杂乱的文件名；改完列出改名前后的对照表，原文件内容不要动。' },
    { id: 'weekly', group: 'docs', ic: 'review', name: '写周报', desc: '汇总这一周改过的文档、笔记或记录，起草一份直接能发的工作周报。', when: { at: '16:30', days: [5] }, mode: 'read',
      prompt: '查看这个文件夹里最近 7 天新增或修改的内容，按「本周完成、进行中、下周计划、需要协调」四段起草一份简洁的工作周报。不要改原文件。' },
    { id: 'health', group: 'code', ic: 'pulse', name: '检查项目有没有报错', desc: '跑一遍测试和静态检查，有挂的、有新告警的列出来，说明可能的原因。', when: { at: '09:15', days: [1, 2, 3, 4, 5] }, mode: 'read',
      prompt: '在这个仓库里跑一遍测试和静态检查（看 package.json / Makefile 里有哪些命令）。只汇报：哪些挂了、哪些是新出现的告警、最可能的原因和建议先看的文件。都正常就一句话说明。' },
    { id: 'review', group: 'code', ic: 'review', name: '汇总最近改动与风险', desc: '汇总昨天以来的变更，挑出有风险、缺测试、需要你看一眼的改动。', when: { at: '09:45', days: [1, 2, 3, 4, 5] }, mode: 'read',
      prompt: '看这个仓库最近 24 小时的变更记录。按"需要你看一眼 / 可以放心"分两组列出，每条写清改了什么、风险在哪、有没有配测试。' },
    { id: 'deps', group: 'code', ic: 'deps', name: '检查依赖更新与安全问题', desc: '扫描过时的依赖、安全补丁和升级时可能遇到的破坏性变更。', when: { at: '09:20', days: [1] }, mode: 'read',
      prompt: '检查这个仓库的依赖清单，列出：有安全公告的、落后一个大版本以上的、升级会有破坏性变更的。每条给出建议（升 / 先不升 / 换掉）和理由。不要改任何文件。' },
    { id: 'guard', group: 'code', ic: 'test', name: '自动跑测试并修复失败', desc: '每 2 小时跑一次测试：通过就什么都不做，没通过才派单修，改动先给你看。', when: { mins: 120 }, mode: 'write', check: 'npm test',
      prompt: '测试没通过。根据检查命令的输出找到原因并修好，只改必要的地方；修完再跑一遍确认通过。' },
    { id: 'flaky', group: 'code', ic: 'flaky', name: '排查时好时坏的测试', desc: '找出时过时不过的测试，判断是测试本身的问题还是代码的竞态。', when: { at: '10:00', days: [1] }, mode: 'read',
      prompt: '把测试连续跑 3 遍，找出结果不一致的测试。对每一个判断是测试写法问题（时间、顺序、随机数、外部依赖）还是代码里的竞态，给出修法。不要改文件。' },
    { id: 'todo', group: 'code', ic: 'todo', name: '清点遗留待办事项', desc: '收集代码里的待办标记，按紧急程度分好类，标出放了很久的。', when: { at: '17:00', days: [5] }, mode: 'read',
      prompt: '收集仓库里的 TODO / FIXME / HACK 注释（看写了多久）。按"会出错 / 该清理 / 可以先放着"分类，放了超过一个月的标出来。' },
    { id: 'notes', group: 'code', ic: 'notes', name: '起草本周更新说明', desc: '根据这一周合进来的改动，起草一份给用户看的更新说明。', when: { at: '16:30', days: [5] }, mode: 'read',
      prompt: '根据最近 7 天的改动起草一份给用户看的更新说明：新功能、改进、修复三段，用大白话，不写内部实现细节。' },
    { id: 'docs', group: 'code', ic: 'docs', name: '核对说明文档是否过时', desc: '对照当前项目找出过时的说明、注释和示例命令。', when: { at: '10:00', days: [3] }, mode: 'read',
      prompt: '对照当前代码检查 README、docs/ 和关键注释：哪些命令、参数、路径已经对不上了。列出文件和行号，以及应该改成什么。不要改文件。' },
  ];

  // ---- 状态 ----
  const SC = { tab: get('lpsc.tab', 'mine'), list: null, err: '', at: 0, loading: false, request: 0, busy: new Set(), q: '', searching: false,
    plan: get('lpsc.plan', 'all'), st: get('lpsc.st', 'all'), src: get('lpsc.src', 'all'), kind: get('lpsc.kind', 'all'), sort: get('lpsc.sort', 'next'),
    inclOff: get('lpsc.off', '1') === '1', side: get('lpsc.side', '0') === '1', menu: '', rowMenu: '', html: '' };
  const DAY = '日一二三四五六';
  const isAuto = (s) => !s.on && (s.fails || 0) >= 3; // 连续失败后自动停用（后端 SCHED_FAILS = 3）
  const stOf = (s) => (s.on ? 'on' : isAuto(s) ? 'auto' : 'off');
  const ST_NAME = { on: '已启用', off: '已暂停', auto: '已自动关闭' };
  const srcOf = (s) => (s.job && s.job.pipe ? 'pipe' : s.by === 'claude' ? 'claude' : 'page');
  const kindOf = (s) => (s.kind === 'code' ? 'code' : 'job'); // 2a：到点开 Code 会话 / 派单（含流程）
  // Code 会话第一轮的结果（后端 schedCodeDone 记的 turn.status；刚开时记 running）
  const CODE_ST = { running: '进行中', completed: '完成', failed: '失败', stopped: '已停止', disconnected: '节点断开', interrupted: '中断' };
  const PERM_NAME = { auto: '自动', 'auto-edit': '自动改文件', ask: '问我', plan: '计划' };
  const planOf = (s) => (s.when && s.when.kind === 'every' ? 'every' : 'daily');
  function whenText(w) {
    if (!w) return '';
    if (w.mins) return w.mins % 60 === 0 ? `每 ${w.mins / 60} 小时` : `每 ${w.mins} 分钟`;
    const d = w.days || [];
    const k = d.join();
    const day = !d.length || d.length === 7 ? '每天' : k === '1,2,3,4,5' ? '工作日' : k === '0,6' ? '周末' : '每' + d.map((x) => '周' + DAY[x]).join('、');
    return `${day} ${w.at}`;
  }
  // 北京时间的「今天 09:15 / 明天 / 周三 / 12月9日」
  function bjWhen(t) {
    if (!t) return '';
    const bj = (x) => new Date(x + 8 * 3600e3), d = bj(t), n = bj(Date.now());
    const hm = String(d.getUTCHours()).padStart(2, '0') + ':' + String(d.getUTCMinutes()).padStart(2, '0');
    const day = Math.round((Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate())) / 864e5);
    if (day === 0) return '今天 ' + hm;
    if (day === 1) return '明天 ' + hm;
    if (day > 1 && day < 7) return '周' + DAY[d.getUTCDay()] + ' ' + hm;
    return (d.getUTCMonth() + 1) + '月' + d.getUTCDate() + '日 ' + hm;
  }
  const projName = (s) => { const j = s.job || {}; return j.pipe ? '流程' : j.project || (j.cwd ? String(j.cwd).split(/[\\/]/).filter(Boolean).pop() : ''); };

  async function load(force) {
    if (!force && (SC.loading || (SC.list || SC.err) && Date.now() - SC.at < 30e3)) return;
    const request = ++SC.request;
    SC.loading = true;
    try {
      const r = await vps('/flow/schedules');
      if (request !== SC.request) return;
      if (!Array.isArray(r?.list)) throw Error('没有读到完整的任务列表');
      SC.list = r.list; SC.max = r.max; SC.min = r.minEvery; SC.err = '';
    } catch (e) {
      if (request !== SC.request) return;
      SC.err = typeof friendlyErr === 'function' ? friendlyErr(e) : e.message;
    } finally {
      if (request === SC.request) { SC.loading = false; SC.at = Date.now(); }
    }
    repaint(); if (window.lpRender) lpRender();
  }
  const repaint = () => { if (window.LPT && LPT.mode === 'sched') { SC.html = ''; paint($id('lp-pg')); } };

  function shown() {
    const q = SC.q.trim().toLowerCase();
    let L = (SC.list || []).filter((s) => (SC.plan === 'all' || planOf(s) === SC.plan) && (SC.st === 'all' || stOf(s) === SC.st)
      && (SC.src === 'all' || srcOf(s) === SC.src) && (SC.kind === 'all' || kindOf(s) === SC.kind) && (SC.inclOff || SC.st !== 'all' || s.on)
      && (!q || (s.title + ' ' + (s.job && s.job.prompt || '') + ' ' + projName(s)).toLowerCase().includes(q)));
    L = L.slice().sort(SC.sort === 'name' ? (a, b) => a.title.localeCompare(b.title, 'zh')
      : (a, b) => (b.on - a.on) || ((a.on ? a.next : -a.lastAt) || 0) - ((b.on ? b.next : -b.lastAt) || 0));
    return L;
  }
  const filtered = () => SC.plan !== 'all' || SC.st !== 'all' || SC.src !== 'all' || SC.kind !== 'all';

  // ---- 画页面 ----
  function tplCards(list) {
    return `<div class="lpsc-tpls">${list.map((t) => `<button type="button" class="lpsc-tpl" data-sc="tpl" data-id="${t.id}">
      <span class="lpsc-tic">${I[t.ic]}</span><span class="lpsc-tb"><b>${esc(t.name)}</b><span>${esc(t.desc)}</span>
      <small>${I.clock}${esc(whenText(t.when))}${t.mode === 'write' ? ' · 可改文件' : ''}</small></span></button>`).join('')}</div>`;
  }
  function tplGroupedHtml() {
    return TPL_GROUPS.map((g) => {
      const items = TPL.filter((t) => (t.group || 'code') === g.id);
      if (!items.length) {
        // N2 ① 视频模板分组占位（降噪 / 拼接 / 改尺寸 / 加字幕由另一单接入）
        return `<section class="lpsc-tgrp" data-tpl-group="${g.id}" aria-label="${esc(g.title)}" hidden></section>`;
      }
      return `<section class="lpsc-tgrp" data-tpl-group="${g.id}"><h2 class="lpsc-th">${esc(g.title)}</h2>${tplCards(items)}</section>`;
    }).join('');
  }
  function rowHtml(s) {
    const name = esc(s.title), lock = SC.busy.has(s.id) ? ' disabled' : '';
    const st = stOf(s), code = kindOf(s) === 'code', last = code ? s.lastCode : s.lastJob || s.lastRun;
    const lastSt = code ? CODE_ST[s.lastSt] || '' : s.lastSt && typeof FL_ST === 'object' && FL_ST[s.lastSt] ? FL_ST[s.lastSt][0] : s.lastSt === 'check-ok' ? '检查通过' : s.lastSt === 'check-red' ? '检查没过' : '';
    const meta = [whenText(s.when), projName(s), s.on && s.next ? '下次 ' + bjWhen(s.next) : st === 'auto' ? '' : ST_NAME[st]].filter(Boolean); // 自动关闭的标题旁已有红标
    return `<div class="lpsc-row${s.on ? '' : ' off'}" data-id="${esc(s.id)}">
      <button type="button" class="lpsc-main" data-sc="edit" data-id="${esc(s.id)}" title="编辑"${lock}>
        <span class="lpsc-tic">${I[(TPL.find((t) => t.name === s.title) || {}).ic] || I.clock.replace(/14/g, '18')}</span>
        <span class="lpsc-tb"><b>${esc(s.title)}${st === 'auto' ? ' <em class="lpsc-bad">已自动关闭</em>' : ''}${code ? ' <em>Code 会话</em>' : ''}${s.by === 'claude' ? ' <em>Claude 建的</em>' : ''}</b>
        <span>${esc(firstLine(s.job && (s.job.prompt || s.job.pipe) || ''))}</span>
        <small>${I.clock}${meta.map(esc).join(' · ')}${s.note ? ` <i title="${esc(s.note)}">· ${esc(firstLine(s.note).slice(0, 40))}</i>` : ''}</small></span></button>
      ${last ? `<button type="button" class="lpsc-last" aria-label="查看「${name}」上次的结果 ${esc(lastSt)}" data-sc="${code ? 'lastcode' : 'last'}" data-job="${esc(last)}" title="${code ? '打开最近一次开的会话' : '看最近一次'}">${esc(lastSt || '上次')} ${I.right}</button>` : ''}
      <button type="button" class="lpsc-sw" role="switch" aria-label="${s.on ? '暂停' : '启用'}「${name}」"${lock} aria-checked="${Boolean(s.on)}" data-sc="toggle" data-id="${esc(s.id)}" title="${s.on ? '暂停' : '启用'}"><span></span></button>
      <button type="button" class="lp-ib lpsc-more" data-sc="rowmenu" data-id="${esc(s.id)}" aria-label="「${name}」更多操作"${lock} aria-expanded="${SC.rowMenu === s.id}">${I.more}</button>
      ${SC.rowMenu === s.id ? `<div class="lpsc-menu lpsc-rowm" role="menu">
        <button role="menuitem" data-sc="run" data-id="${esc(s.id)}">立即运行一次</button>
        <button role="menuitem" data-sc="edit" data-id="${esc(s.id)}">编辑</button>
        <hr><button role="menuitem" class="danger" data-sc="del" data-id="${esc(s.id)}">删除</button></div>` : ''}
    </div>`;
  }
  const firstLine = (t) => String(t || '').split('\n')[0];
  const opt = (grp, v, label, cur) => `<button type="button" role="menuitemradio" aria-checked="${cur === v}" data-sc="set" data-k="${grp}" data-v="${v}">${label}${cur === v ? I.check : ''}</button>`;
  function menuHtml() {
    if (SC.menu === 'filter') return `<div class="lpsc-menu lpsc-fm" role="menu">
      <div class="lpsc-mh">计划</div>${opt('plan', 'all', '全部', SC.plan)}${opt('plan', 'daily', '定点（每天 / 每周几）', SC.plan)}${opt('plan', 'every', '每隔一段时间', SC.plan)}<hr>
      <div class="lpsc-mh">状态</div>${opt('st', 'all', '全部', SC.st)}${opt('st', 'on', '已启用', SC.st)}${opt('st', 'off', '已暂停', SC.st)}${opt('st', 'auto', '已自动关闭', SC.st)}<hr>
      <div class="lpsc-mh">来源</div>${opt('src', 'all', '全部', SC.src)}${opt('src', 'page', '我建的', SC.src)}${opt('src', 'claude', '由 Claude 创建', SC.src)}${opt('src', 'pipe', '流程', SC.src)}<hr>
      <div class="lpsc-mh">到点做什么</div>${opt('kind', 'all', '全部', SC.kind)}${opt('kind', 'job', '派工作流单', SC.kind)}${opt('kind', 'code', '开 Code 会话', SC.kind)}</div>`;
    if (SC.menu === 'sort') return `<div class="lpsc-menu lpsc-sm" role="menu">${opt('sort', 'next', '下次运行', SC.sort)}${opt('sort', 'name', '名称', SC.sort)}<hr>
      <button type="button" role="menuitemcheckbox" aria-checked="${SC.inclOff}" data-sc="flag" data-k="inclOff">包含已暂停${SC.inclOff ? I.check : ''}</button>
      <button type="button" role="menuitemcheckbox" aria-checked="${SC.side}" data-sc="flag" data-k="side">在侧边栏中显示${SC.side ? I.check : ''}</button></div>`;
    if (SC.menu === 'new') return `<div class="lpsc-menu lpsc-nm" role="menu">
      <button type="button" role="menuitem" data-sc="with-claude"${LPT.chatOn() ? '' : ' disabled title="设置里没开主控对话"'}>${I.chat}与 Claude 一起创建</button>
      <button type="button" role="menuitem" data-sc="manual">${I.gear}手动设置</button></div>`;
    return '';
  }
  function paint(el) {
    if (!el) return;
    if (!SC.list && !SC.err) load();
    const list = shown();
    const head = `<div class="lpsc-top"><h1>定时任务</h1>
      <div class="lpsc-bar"><div class="lpsc-tabs" role="tablist">
        <button role="tab" aria-selected="${SC.tab === 'mine'}" data-sc="tab" data-v="mine">我的</button>
        <button role="tab" aria-selected="${SC.tab === 'tpl'}" data-sc="tab" data-v="tpl">模板</button></div>
      <span class="lp-grow"></span>
      ${SC.searching ? `<input id="lpsc-q" class="lpsc-q" placeholder="搜名称、说明、项目" value="${esc(SC.q)}" aria-label="搜索定时任务">` : ''}
      ${SC.tab === 'mine' ? `<button type="button" class="lp-ib" data-sc="search" aria-pressed="${SC.searching}" aria-label="搜索" title="搜索">${I.search}</button>
      <span class="lpsc-mw"><button type="button" class="lp-ib${filtered() ? ' lpsc-dot' : ''}" data-sc="menu" data-v="filter" aria-expanded="${SC.menu === 'filter'}" aria-label="筛选" title="筛选">${I.filter}</button>${SC.menu === 'filter' ? menuHtml() : ''}</span>
      <span class="lpsc-mw"><button type="button" class="lp-ib" data-sc="menu" data-v="sort" aria-expanded="${SC.menu === 'sort'}" aria-label="排序和显示" title="排序和显示">${I.sort}</button>${SC.menu === 'sort' ? menuHtml() : ''}</span>` : ''}
      <span class="lpsc-mw"><button type="button" class="lpsc-new" data-sc="menu" data-v="new" aria-expanded="${SC.menu === 'new'}">新建任务 ${I.down}</button>${SC.menu === 'new' ? menuHtml() : ''}</span>
      </div></div>`;
    let body;
    const failure = SC.err ? `<p class="lpsc-err" role="status">定时任务没读到。${esc(SC.err)}${SC.list?.length ? ' 下面是上次读到的。' : ''} <button type="button" class="lpsc-link" data-sc="retry"${SC.loading ? ' disabled' : ''}>重新读取</button></p>` : '';
    if (SC.tab === 'tpl') body = `<p class="lpsc-lead">挑一个改改就能用：到点自动按设定执行（时间按北京时间）。只读的只看内容给结论；可改文件的改动先给你看。</p>${tplGroupedHtml()}`;
    else if (failure && !SC.list?.length) body = failure;
    else if (!SC.list || (SC.loading && !SC.list.length)) body = '<p class="lpsc-none">正在读取…</p>';
    else if (!SC.list.length) body = `<div class="lpsc-empty">${CLOCK}<p>暂无定时任务。</p><button type="button" class="lpsc-soft" data-sc="manual">手动设置</button></div>
      <div class="lpsc-wave" aria-hidden="true"></div>${tplCards(TPL.slice(0, 6))}<p class="lpsc-more-t"><button type="button" class="lpsc-link" data-sc="tab" data-v="tpl">全部模板 ${I.right}</button></p>`;
    else body = failure + (list.length ? `<div class="lpsc-list">${list.map(rowHtml).join('')}</div>`
      : `<p class="lpsc-none">没有符合条件的定时任务。<button type="button" class="lpsc-link" data-sc="clear">清除筛选</button></p>`)
      + `<p class="lpsc-foot">开着的 ${SC.list.filter((s) => s.on).length} / ${SC.max || 20} 个 · 间隔至少 ${SC.min || 15} 分钟 · 上一次没跑完（含等你批准）就跳过这次 · 连续失败 3 次自动关闭</p>`;
    const html = `<div class="lpsc">${head}${body}</div>`;
    if (html === SC.html) return;
    if (SC.composing && document.activeElement?.id === 'lpsc-q') return; // 搜索框正在组字：等 compositionend 再画（定时刷新也一样）
    const q = $id('lpsc-q'), hadFocus = q && document.activeElement === q, pos = q && q.selectionStart;
    // 整页重画会换掉按钮：键盘停在哪个按钮上，画完按同样的 data-* 放回去；那个按钮正忙（禁用）就记着，下次画完再放
    const a = document.activeElement, fk = a && a !== el && el.contains(a) ? focusKey(a) : (!a || a === document.body) ? SC.fk : '';
    SC.html = html; el.innerHTML = html; SC.fk = '';
    const q2 = $id('lpsc-q'); if (q2 && (hadFocus || SC.focusQ)) { q2.focus(); if (pos != null) q2.setSelectionRange(pos, pos); SC.focusQ = false; }
    else if (fk) { const t = el.querySelector(fk); if (t && !t.disabled) t.focus({ preventScroll: true }); else if (t) SC.fk = fk; }
  }
  const focusKey = (x) => {
    const k = [...(x.attributes || [])].filter((at) => at.name.startsWith('data-')).map((at) => `[${at.name}="${CSS.escape(at.value)}"]`).join('');
    return k ? x.tagName.toLowerCase() + k : '';
  };

  // ---- 新建 / 编辑弹窗 ----
  // 弹窗只读节点清单，不借用派单表来切目录，避免改掉原来的子目录和验收设置。
  const projOpts = () => (FL.nodes || []).filter(n => n.name !== 'vps').flatMap(n =>
    (n.projects || []).filter(p => !p.parent).map(p => ({
      value: n.name + '/' + p.id, path: p.path, node: n,
      textContent: (n.name === 'local-pc' ? '本机' : n.name) + ' · ' + (p.label || p.id) + (p.path ? ' · ' + p.path : ''),
    })));
  const originalTarget = j => j?.node && j.project ? j.node + '/' + j.project : '';
  function savedExec(job) {
    if (job?.executor !== 'opencode' || !S.features?.loopProviders) return job?.executor || '';
    const provider = String(job.model || '').split('/')[0];
    return 'opencode:' + provider;
  }
  function jobOptions(proj, old) {
    if (!proj) return [];
    const out = [];
    const add = (v, name, provider) => {
      const match = old && savedExec(old) === v;
      const [m, e] = typeof store === 'object' ? store.get('flMdl.' + v, ['', '']) : ['', ''];
      const model = match ? old.model : (provider && !String(m || '').startsWith(provider.provider + '/') ? provider.models?.[0] : m);
      if (provider && !model?.startsWith(provider.provider + '/')) return;
      const effort = match ? old.effort : e;
      const account = match && old.node === proj.node.name ? old.account : '';
      const label = LPUX.pickLabel(name, model, effort) + (account && account !== 'auto' ? ' · 账号 ' + account : '');
      out.push({ value: v, label, model, effort, account });
    };
    for (const ex of proj.node.executors || []) {
      if (ex.id === 'opencode' && S.features?.loopProviders) {
        for (const [id, name] of FL_PAYG) {
          const provider = FL.payg?.providers?.find(p => p.provider === id && p.loggedIn);
          if (provider) add('opencode:' + id, name + ' · 按量', provider);
        }
      } else add(ex.id, ({ codex: 'Codex', agy: '反重力', claude: 'Claude', opencode: 'OpenCode' })[ex.id] || ex.id);
    }
    return out;
  }
  function scheduleDays(freq, old) {
    if (freq === 'custom') return old.days.slice();
    return freq === 'work' ? [1, 2, 3, 4, 5] : freq === 'weekend' ? [0, 6] : /^w[0-6]$/.test(freq) ? [Number(freq.slice(1))] : [];
  }
  function freqOf(w) {
    if (w.mins) return 'every';
    const k = (w.days || []).join();
    return !k || (w.days || []).length === 7 ? 'daily' : k === '1,2,3,4,5' ? 'work' : k === '0,6' ? 'weekend' : (w.days.length === 1 ? 'w' + w.days[0] : 'custom');
  }
  async function openForm(src) {
    const s = src && src.id && (SC.list || []).find((x) => x.id === src.id);
    const t = s ? { name: s.title, prompt: s.job.prompt || '', when: s.when, mode: s.job.mode || 'read', check: s.check || '', verify: s.job.verify || '', appr: s.job.needs_approval !== false, exec: savedExec(s.job), target: originalTarget(s.job), kind: kindOf(s), perm: s.job.permMode || 'ask' }
      : { name: '', prompt: '', when: { at: '09:00', days: [] }, mode: 'read', check: '', verify: '', appr: true, kind: 'job', perm: 'ask', ...(src || {}) };
    const codeOk = typeof S === 'object' && S.features && S.features.codeMode; // Code 会话后端只在回环本机有
    if (s && s.job.pipe) { toast('流程的定时任务到「流程」页里改', 'err'); return; }
    if (!projOpts().length) {
      const ok = await ask('先添加一个本地项目', { text: '先选这台电脑上要处理的文件夹。', ok: '添加本地项目' });
      if (!ok || !window.lpAddProject) return;
      const id = await lpAddProject(); if (!id) return;
      t.target = id.replace(/^t:/, '');
    }
    const w = t.when || {}, freq = freqOf(w);
    // 内置改名检查不当命令显示：验收框留空，权限下面一句话说明改完会自动核对什么
    const builtin = t.verify === RENAME_CHECK;
    if (builtin) t.verify = '';
    const projs = projOpts(), target = t.target || (s ? '' : $id('fl-target')?.value || projs[0]?.value);
    if (!projs.length) return toast('文件夹还没准备好，请等列表里出现后再设置。', 'err');
    const missing = !projs.some(p => p.value === target);
    const dlg = document.createElement('dialog');
    dlg.className = 'lpsc-dlg'; dlg.setAttribute('aria-label', s ? '编辑定时任务' : '新建定时任务');
    const fo = [['daily', '每天'], ['work', '工作日'], ['weekend', '周末'], ...[1, 2, 3, 4, 5, 6, 0].map((d) => ['w' + d, '每周' + DAY[d]])];
    if (freq === 'custom') fo.unshift(['custom', '每' + w.days.map(d => '周' + DAY[d]).join('、')]);
    dlg.innerHTML = `<form method="dialog" class="lpsc-f">
      <div class="lpsc-fh"><h2>${s ? '编辑定时任务' : '新建定时任务'}</h2><button type="button" class="lp-ib" data-f="close" aria-label="关闭">${I.x}</button></div>
      <label class="lpsc-fl">名称<input name="name" required maxlength="60" placeholder="每日代码体检" value="${esc(t.name)}"></label>
      <label class="lpsc-fl">指令<textarea name="prompt" required rows="6" placeholder="说明这个任务每次要做什么、做完怎么汇报">${esc(t.prompt)}</textarea></label>
      <div class="lpsc-fr"><span class="lpsc-fk">到点做什么</span>
        <span class="lpsc-seg" role="radiogroup" aria-label="到点做什么"><label><input type="radio" name="kind" value="job"${t.kind === 'code' ? '' : ' checked'}>派一张工作流单</label><label${codeOk ? '' : ' title="这台的回环没有 Code 会话（要回环本机版）"'}><input type="radio" name="kind" value="code"${t.kind === 'code' ? ' checked' : ''}${codeOk ? '' : ' disabled'}>开一个 Code 会话</label></span></div>
      <div class="lpsc-fm2"><select name="exec" aria-label="交给谁"></select>
        <button type="button" class="lpsc-link" data-f="retry" hidden>重新检测</button></div>
      <div class="lpsc-fr"><span class="lpsc-fk">触发方式</span>
        <select name="freq" aria-label="频率">${fo.map(([v, l]) => `<option value="${v}"${v === freq ? ' selected' : ''}>${l}</option>`).join('')}<option value="every"${freq === 'every' ? ' selected' : ''}>每隔一段时间</option></select>
        <input name="at" type="time" value="${esc(w.at || '09:00')}" aria-label="几点（北京时间）"${freq === 'every' ? ' hidden' : ''}>
        <span class="lpsc-every"${freq === 'every' ? '' : ' hidden'}><input name="mins" type="number" min="${SC.min || 15}" step="1" value="${w.mins || 60}" aria-label="间隔分钟"> 分钟</span>
        <span class="lpsc-bj">北京时间</span></div>
      <div class="lpsc-fr"><span class="lpsc-fk">工作文件夹</span><select name="target" aria-label="工作文件夹">${missing ? `<option value="" selected disabled>原文件夹已不可用，请重选 ${esc(target || '')}</option>` : ''}${projs.map((o) => `<option value="${esc(o.value)}"${o.value === target ? ' selected' : ''}>${esc(o.textContent)}</option>`).join('')}</select></div>
      <p class="lpsc-bj" data-f="folder"></p>
      <div class="lpsc-fr lpsc-j"><span class="lpsc-fk">权限<small>可改文件的改动在副本里做，${''}默认等你批准再合进项目</small></span>
        <span class="lpsc-seg" role="radiogroup" aria-label="权限"><label><input type="radio" name="mode" value="read"${t.mode === 'write' ? '' : ' checked'}>只读</label><label><input type="radio" name="mode" value="write"${t.mode === 'write' ? ' checked' : ''}>可改文件</label></span></div>
      ${builtin ? '<p class="lpsc-bj" data-f="auto">改完自动核对：文件数没变、内容一字没改、只改了名字；对不上就不算完成，并写明是哪几个文件。</p>' : ''}
      <div class="lpsc-fr lpsc-c" title="直接在文件夹里改，不走副本、不等批准；有版本记录的仓库每轮都存底，能在会话里按轮或按文件恢复原样。普通文件夹在定时开的 Code 会话里暂不自动存底，到点自动降成「问我」"><span class="lpsc-fk">权限<small>直接改原文件；普通文件夹暂不自动存底，到点会先问你（要自动存底请选「派一张工作流单」）</small></span>
        <select name="perm" aria-label="Code 会话权限">${['auto', 'auto-edit', 'ask', 'plan'].map((m) => `<option value="${m}"${m === t.perm ? ' selected' : ''}>${PERM_NAME[m]}</option>`).join('')}</select></div>
      <details class="lpsc-adv"${t.check || t.verify ? ' open' : ''}><summary>高级设置 ${I.right}</summary>
        <label class="lpsc-fl">检查命令<small>到点先在仓库里跑它：通过就什么都不做，没通过才派单 / 开会话，把输出交给执行者（盯测试用）</small><input name="check" spellcheck="false" placeholder="例如 npm test" value="${esc(t.check)}"></label>
        <label class="lpsc-fl lpsc-w">验收命令<small>可改文件时，改完用它验收；不填就用检查命令</small><input name="verify" spellcheck="false" placeholder="例如 npm test" value="${esc(t.verify)}"></label>
        <label class="lpsc-ck lpsc-w"><input type="checkbox" name="appr"${t.appr ? ' checked' : ''}> 改动先给我看，批准了再合进项目</label>
      </details>
      <p class="lpsc-ferr" role="alert" hidden></p>
      <div class="lpsc-ff"><button type="button" class="lpsc-soft" data-f="close">取消</button><button type="submit" class="lpsc-new">${s ? '保存' : '创建'}</button></div></form>`;
    document.body.append(dlg);
    const f = dlg.querySelector('form'), err = dlg.querySelector('.lpsc-ferr');
    const isCode = () => f.kind.value === 'code';
    const sync = () => {
      const every = f.freq.value === 'every', write = f.mode.value === 'write', code = isCode();
      f.at.hidden = every; dlg.querySelector('.lpsc-every').hidden = !every; dlg.querySelector('.lpsc-bj').hidden = every;
      f.at.disabled = every; f.mins.disabled = !every; // 藏起来的那项不参加表单校验：不然分钟填小了再切回「每天」，保存点了没反应
      dlg.querySelectorAll('.lpsc-w').forEach((x) => { x.hidden = !write || code; });
      dlg.querySelectorAll('.lpsc-j').forEach((x) => { x.hidden = code; });
      dlg.querySelectorAll('.lpsc-c').forEach((x) => { x.hidden = !code; });
      const auto = dlg.querySelector('[data-f="auto"]');
      if (auto) auto.hidden = !write || code || Boolean(f.verify.value.trim()); // 自己填了验收命令就用你的
    };
    const retry = dlg.querySelector('[data-f="retry"]'), folder = dlg.querySelector('[data-f="folder"]');
    const fail = message => { err.textContent = message; err.hidden = !message; };
    const subdir = () => f.target.value === originalTarget(s?.job) ? s?.job.subdir || '' : '';
    let seq = 0, choices = [], pending = false;
    function fillPerm() {
      const cap = choices.find(x => x.value === f.exec.value);
      for (const o of f.perm.options) {
        const mode = cap?.permModes?.[o.value];
        o.disabled = !mode?.supported; o.title = o.disabled ? mode?.why || '尚未确认能用' : '';
      }
      if (cap) fail(cap.permModes?.[f.perm.value]?.supported ? '' : '原来的权限用不了，请自己选一个合适的权限再保存。');
    }
    async function fillExec(want) {
      const current = ++seq, code = isCode(), proj = projs.find(x => x.value === f.target.value);
      choices = []; retry.hidden = true; f.exec.disabled = true; f.perm.disabled = true;
      f.exec.replaceChildren(new Option('正在检测…', ''));
      folder.textContent = subdir() ? '只处理这个子文件夹：' + subdir() : '';
      if (!proj) return fail('找不到原来的文件夹，请重新选择。');
      if (code && proj.node.name !== 'local-pc') return fail('定时开的 Code 会话只用这台电脑的文件夹。要用别的电脑，请改选「派一张工作流单」。');
      fail('');
      try {
        if (code) {
          const caps = await vps('/flow/code/caps');
          if (current !== seq) return;
          choices = caps.executors.filter(x => x.available).map(x => ({ ...x, value: x.id, label: x.name || x.id }));
        } else {
          if (typeof flLoadPayg === 'function' && S.features?.loopProviders) await flLoadPayg();
          if (current !== seq) return;
          choices = jobOptions(proj, s && s.kind !== 'code' ? s.job : null);
        }
      } catch {
        if (current !== seq) return;
        f.exec.replaceChildren(new Option('没读到 AI 列表', '')); retry.hidden = false;
        return fail('没读到可用的 AI。请重新检测，原来的设置还在。');
      }
      const canFallback = !want || (!s && !t.exec);
      const pick = choices.find(x => x.value === want) || (canFallback && choices[0]);
      f.exec.replaceChildren(...choices.map(x => new Option(x.label, x.value)));
      if (!pick) f.exec.prepend(new Option(choices.length ? '原来的 AI 不可用，请重选' : '没有可用的 AI', ''));
      f.exec.disabled = !choices.length; f.perm.disabled = !code || !choices.length;
      f.exec.value = pick?.value || '';
      if (code) fillPerm();
      if (!pick) { retry.hidden = false; fail(choices.length ? '请重新选择要用的 AI。' : '没有可用的 AI，请到「AI 账号」检查安装和登录。'); }
    }
    const defaultExec = () => t.exec || (typeof store === 'object' ? store.get('flExec', '') : '');
    fillExec(defaultExec());
    f.addEventListener('change', (e) => {
      const n = e.target.name;
      if (n === 'target' || n === 'kind') fillExec(f.exec.value || defaultExec());
      else if (n === 'exec' || n === 'perm') { fail(''); if (isCode()) fillPerm(); }
      sync();
    });
    // 点遮罩关：按下和松开都在遮罩上才算。在框里拖选文字、松手落到框外，click 的目标也是 dialog，不能当成点遮罩
    let downOnMask = false;
    dlg.addEventListener('mousedown', (e) => { downOnMask = e.target === dlg; });
    dlg.addEventListener('click', (e) => {
      if (e.target.closest('[data-f="retry"]')) return fillExec(f.exec.value || defaultExec());
      if (e.target.closest('[data-f="close"]') || (e.target === dlg && downOnMask)) dlg.close();
    });
    dlg.addEventListener('close', () => { seq++; dlg.remove(); });
    f.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (pending) return;
      const proj = projs.find(p => p.value === f.target.value);
      const latest = projOpts().find(p => p.value === f.target.value);
      if (!proj || !latest || proj.path !== latest.path) return fail('文件夹已变动，请重新选择。');
      const v = f.exec.value, [node, project] = proj.value.split('/'), mode = f.mode.value;
      const choice = choices.find(x => x.value === v);
      if (!choice || f.exec.disabled) return fail('请先检测并选好要用的 AI。');
      const body = { action: 'save', id: s ? s.id : undefined, title: f.name.value.trim(), prompt: f.prompt.value.trim(),
        executor: v.split(':')[0], node, project, subdir: subdir(), check: f.check.value.trim() };
      if (body.prompt.length > 20000) return fail('任务说明最多 20000 个字符，请精简后再保存。');
      if (isCode()) {
        if (!codeOk || node !== 'local-pc') return fail('定时 Code 会话只能用本机的文件夹。');
        if (f.perm.disabled || !choice.permModes?.[f.perm.value]?.supported) return fail('请先选择可用的权限，不会自动替你换。');
        Object.assign(body, { kind: 'code', permMode: f.perm.value });
        if (s?.kind === 'code' && s.job.executor === v) Object.assign(body, { model: s.job.model, effort: s.job.effort });
      } else {
        if (!jobOptions(latest, s?.job).some(x => x.value === v)) return fail('选中的 AI 已不可用，请重新选择。');
        Object.assign(body, { mode, model: choice.model, effort: choice.effort, account: choice.account });
        if (s && s.kind !== 'code' && proj.value === originalTarget(s.job)) {
          for (const k of ['lock', 'level', 'retries', 'taint', 'nodeTag']) if (s.job[k] !== undefined) body[k] = s.job[k];
        }
        if (mode === 'write') {
          body.verify = f.verify.value.trim() || (builtin ? RENAME_CHECK : body.check); body.needs_approval = f.appr.checked;
          if (!body.verify) { f.querySelector('.lpsc-adv').open = true; return fail('可改文件的定时任务需要自动检查。请在「高级设置」填好命令，也可以改成只读。'); }
          if (body.verify.length > 500) return fail('验收命令最多 500 个字符，请精简后再保存。');
        }
      }
      if (f.freq.value === 'every') body.every_minutes = Number(f.mins.value);
      else { body.at = f.at.value; body.days = scheduleDays(f.freq.value, w); }
      pending = true; fail('');
      const btn = f.querySelector('[type=submit]'); btn.disabled = true;
      try {
        const r = await vps('/flow/schedules', { method: 'POST', body });
        if (!r?.id || (s && r.id !== s.id)) return fail('没读到保存结果，请先刷新任务列表核对，别重复创建。');
        dlg.close(); toast(`${s ? '已保存' : '已创建'}：${r.whenText}，下次 ${bjWhen(r.next)}`, 'ok');
        SC.tab = 'mine'; put('lpsc.tab', 'mine'); await load(true);
        if (typeof loadSched === 'function') loadSched();
      } catch (x) { err.textContent = typeof friendlyErr === 'function' ? friendlyErr(x) : x.message; err.hidden = false; }
      finally { pending = false; btn.disabled = false; }
    });
    sync(); dlg.showModal(); (s ? f.prompt : f.name).focus();
    // 随手关掉（Esc、点遮罩、×、取消）时写了的留成草稿，下次打开同一个定时任务自动填回
    window.LPUX?.dlgDraft?.(dlg, 'sched:' + (s?.id || 'new'), { closers: '[data-f="close"]' });
  }

  // ---- 操作 ----
  async function act(b) {
    const a = b.dataset.sc, id = b.dataset.id, s = id && (SC.list || []).find((x) => x.id === id);
    const keepMenu = a === 'menu' || a === 'rowmenu' || a === 'set' || a === 'flag';
    if (!keepMenu) { SC.menu = ''; SC.rowMenu = ''; }
    if (a === 'retry') return load(true);
    if (id && SC.busy.has(id)) return;
    if (a === 'tab') { SC.tab = b.dataset.v; put('lpsc.tab', SC.tab); }
    else if (a === 'menu') { SC.menu = SC.menu === b.dataset.v ? '' : b.dataset.v; SC.rowMenu = ''; }
    else if (a === 'rowmenu') { SC.rowMenu = SC.rowMenu === id ? '' : id; SC.menu = ''; }
    else if (a === 'set') { SC[b.dataset.k] = b.dataset.v; put('lpsc.' + b.dataset.k, b.dataset.v); }
    else if (a === 'flag') { const k = b.dataset.k; SC[k] = !SC[k]; put(k === 'side' ? 'lpsc.side' : 'lpsc.off', SC[k] ? '1' : '0'); if (k === 'side' && window.lpRender) lpRender(); }
    else if (a === 'clear') { SC.plan = SC.st = SC.src = SC.kind = 'all'; SC.q = ''; ['plan', 'st', 'src', 'kind'].forEach((k) => put('lpsc.' + k, 'all')); }
    else if (a === 'search') { SC.searching = !SC.searching; if (!SC.searching) SC.q = ''; else SC.focusQ = true; }
    else if (a === 'tpl') return openForm({ ...TPL.find((t) => t.id === id), name: TPL.find((t) => t.id === id).name });
    else if (a === 'manual') return openForm(null);
    else if (a === 'edit') return openForm({ id });
    // 主控对话和工作流单在 Flow 模式里：从 Code 模式的定时任务页过去，先把左栏和模式开关切到 Flow
    else if (a === 'with-claude') { if (window.lpSetApp) lpSetApp('flow'); return LPT.compose('帮我建一个定时任务：', true); }
    else if (a === 'last') { if (window.lpSetApp) lpSetApp('flow'); LPT.open(b.dataset.job); return; }
    else if (a === 'lastcode') { if (window.lpCode) lpCode.openSess(b.dataset.job); return; }
    else if (s && (a === 'toggle' || a === 'run' || a === 'del')) {
      SC.busy.add(id); repaint();
      try {
        if (a === 'del' && !(await ask(`删除定时任务「${s.title}」？`, { text: '已经派出去的任务记录不受影响。', ok: '删除' }))) { repaint(); return; }
        const action = a === 'toggle' ? (s.on ? 'disable' : 'enable') : a === 'del' ? 'delete' : 'run';
        const r = await vps('/flow/schedules', { method: 'POST', body: { action, id } });
        if (a === 'run' && !(r?.checking || r?.code || r?.id)) throw Error('没读到运行结果，请先刷新任务列表核对，别重复运行。');
        if (r.warning) toast(r.warning, 'err');
        else if (a === 'run') toast(r.checking ? `正在跑检查命令：通过就什么都不做，没通过才${kindOf(s) === 'code' ? '开会话' : '派'}` : r.code ? '已开 Code 会话' + (r.permNote ? '（' + r.permNote + '）' : '') : '已派出', 'ok');
        else if (a === 'toggle') toast(s.on ? '已暂停' : `已启用，下次 ${bjWhen(r.next)}`, 'ok');
        if (a === 'run' && r.code && window.lpCode && LPT.mode === 'sched') lpCode.openSess(r.code);
        else if (a === 'run' && r.id && !r.run && !r.checking) loadFlow();
      } catch (x) { toast(typeof friendlyErr === 'function' ? friendlyErr(x) : x.message, 'err'); }
      finally {
        await load(true); SC.busy.delete(id); repaint();
        if (typeof loadSched === 'function') loadSched();
      }
      return;
    }
    repaint();
  }
  document.addEventListener('click', (e) => {
    const b = e.target.closest('#page-lp [data-sc]');
    if (b) { e.preventDefault(); act(b); return; }
    if ((SC.menu || SC.rowMenu) && !e.target.closest('.lpsc-menu') && LPT.mode === 'sched') { SC.menu = ''; SC.rowMenu = ''; repaint(); }
    const side = e.target.closest('[data-lp-sched]'); if (side) LPT.showPage('sched');
    const go = e.target.closest('[data-lp-schedgo]'); if (go) { e.preventDefault(); schedFocus(go.dataset.lpSchedgo); }
  });
  // 搜索框在用输入法组字时不重画：重画会换掉输入框，拼音就断了；组完字再按结果画
  document.addEventListener('compositionstart', (e) => { if (e.target.id === 'lpsc-q') SC.composing = true; });
  document.addEventListener('compositionend', (e) => { if (e.target.id === 'lpsc-q') { SC.composing = false; SC.q = e.target.value; repaint(); } });
  document.addEventListener('input', (e) => { if (e.target.id === 'lpsc-q') { SC.q = e.target.value; repaint(); } });
  document.addEventListener('keydown', (e) => {
    if (LPT.mode !== 'sched' || e.key !== 'Escape' || document.querySelector('dialog[open]')) return;
    if (e.isComposing || e.keyCode === 229) return; // 输入法组字时的 Esc 是取消拼音，不关搜索栏
    if (SC.menu || SC.rowMenu) { SC.menu = ''; SC.rowMenu = ''; repaint(); }
    else if (SC.searching) { SC.searching = false; SC.q = ''; repaint(); }
  });

  // 左栏：排序菜单里勾了「在侧边栏中显示」时，开着的定时任务列在任务下面
  window.lpSchedSide = () => {
    if (!SC.side) return '';
    if (!SC.list) { load(); return ''; }
    const on = SC.list.filter((s) => s.on).sort((a, b) => (a.next || 0) - (b.next || 0));
    if (!on.length) return '';
    return `<div class="lp-group"><span>定时任务</span><span>${on.length}</span></div>` + on.slice(0, 5).map((s) =>
      `<button class="lp-row lp-job" data-lp-sched="${esc(s.id)}" title="${esc(s.title + ' · ' + whenText(s.when))}"><span class="lp-dot ok"></span><span class="t">${esc(s.title)}</span><span class="m">${esc(bjWhen(s.next))}</span></button>`).join('');
  };
  if (SC.side) setTimeout(() => load(), 1500);

  LPT.page('sched', { paint, tick: () => { if (Date.now() - SC.at > 60e3) load(); } });
  // 任务标题旁的定时图标用（AX 批 A2）：按 id 找定时任务；还没读过就先读（任务页轮询重画时带上图标），读不到就不显示
  function schedGet(id) {
    if (!id) return null;
    if (!SC.list) { load(); return null; }
    return SC.list.find((x) => x.id === id) || null;
  }
  // 点图标：跳到定时任务页，清掉筛选，把那一行滚到眼前闪一下
  function schedFocus(id) {
    SC.menu = ''; SC.rowMenu = ''; SC.q = ''; SC.searching = false; SC.st = 'all'; SC.plan = 'all'; SC.src = 'all'; SC.kind = 'all'; SC.inclOff = true;
    LPT.showPage('sched');
    repaint();
    requestAnimationFrame(() => {
      const row = document.querySelector(`.lpsc-row[data-id="${CSS.escape(id)}"]`);
      if (!row) return;
      row.scrollIntoView({ block: 'center' });
      row.classList.add('lpsc-hit');
      setTimeout(() => row.classList.remove('lpsc-hit'), 1600);
    });
  }
  window.lpSched = { open: () => LPT.showPage('sched'), get: schedGet, focus: schedFocus, TPL, whenText, bjWhen,
    // 测试用：塞一份假列表看画法（不发请求；30 秒内不会被刷新盖掉）
    testList: (list) => { SC.list = list; SC.at = Date.now() + 3600e3; SC.err = ''; repaint(); } };
})();
