'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { fixture, source } = require('./helpers/loop-window.js');

const patch = 'diff --git a/a.txt b/a.txt\n+新一行\n';
const sha = createHash('sha256').update(patch).digest('hex');

function makeClassList(initial = []) {
  const set = new Set(initial);
  return {
    add: (...ks) => ks.forEach((k) => set.add(k)),
    remove: (...ks) => ks.forEach((k) => set.delete(k)),
    contains: (k) => set.has(k),
    toggle: (k, force) => {
      if (force === undefined) { if (set.has(k)) { set.delete(k); return false; } set.add(k); return true; }
      if (force) set.add(k); else set.delete(k);
      return Boolean(force);
    },
    _set: set,
  };
}

function makeStyle() {
  const map = new Map();
  return {
    setProperty: (k, v) => map.set(k, String(v)),
    removeProperty: (k) => map.delete(k),
    getPropertyValue: (k) => map.get(k) || '',
    _map: map,
  };
}

function matchesSimple(el, part) {
  const s = part.trim();
  if (!s || !el) return false;
  // Support basic comma-separated or compound selectors used by sheet/slider/menu code
  let rest = s;
  const notRe = /:not\(([^)]+)\)/g;
  const nots = [];
  rest = rest.replace(notRe, (_, inner) => { nots.push(inner); return ''; });
  for (const n of nots) if (matchesSimple(el, n)) return false;

  const attrs = [];
  rest = rest.replace(/\[([^\]=]+)(?:="([^"]*)")?\]/g, (_, k, v) => { attrs.push([k.trim(), v]); return ''; });
  const classes = [];
  rest = rest.replace(/\.([A-Za-z0-9_-]+)/g, (_, c) => { classes.push(c); return ''; });
  let id = '';
  rest = rest.replace(/#([A-Za-z0-9_-]+)/g, (_, i) => { id = i; return ''; });
  const tag = rest.trim().toUpperCase();

  if (tag && el.tagName !== tag) return false;
  if (id && el.id !== id) return false;
  for (const c of classes) if (!el.classList?.contains(c)) return false;
  for (const [k, v] of attrs) {
    const val = el.getAttribute ? el.getAttribute(k) : undefined;
    if (v === undefined) {
      if (val === null || val === undefined) return false;
      if (k === 'disabled' && !el.disabled) return false;
      if (k === 'hidden' && !el.hidden) return false;
    } else if (String(val) !== v) {
      return false;
    }
  }
  return true;
}

function matchesSelector(el, sel) {
  return sel.split(',').some((group) => {
    const parts = group.trim().split(/\s+/);
    if (!matchesSimple(el, parts[parts.length - 1])) return false;
    let cur = el.parentNode;
    for (let i = parts.length - 2; i >= 0; i--) {
      while (cur && !matchesSimple(cur, parts[i])) cur = cur.parentNode;
      if (!cur) return false;
      cur = cur.parentNode;
    }
    return true;
  });
}

function setConnected(node, val) {
  if (!node || typeof node !== 'object') return;
  node.isConnected = Boolean(val);
  if (Array.isArray(node.children)) {
    for (const c of node.children) setConnected(c, val);
  }
}

function makeNode(tag, doc, h) {
  const attrs = new Map();
  const listeners = {};
  const classList = makeClassList();
  const style = makeStyle();
  const children = [];
  const el = {
    tagName: String(tag || 'DIV').toUpperCase(),
    id: '',
    dataset: {},
    style,
    classList,
    children,
    parentNode: null,
    value: '',
    textContent: '',
    innerHTML: '',
    hidden: false,
    disabled: false,
    isConnected: false,
    scrollTop: 0,
    scrollHeight: 200,
    clientWidth: 260,
    offsetWidth: 260,
    offsetHeight: 84,
    options: [],
    get className() { return [...classList._set].join(' '); },
    set className(v) { classList._set.clear(); String(v || '').split(/\s+/).filter(Boolean).forEach((c) => classList.add(c)); },
    setAttribute(k, v) {
      attrs.set(k, String(v));
      if (k === 'id') el.id = String(v);
      if (k === 'disabled') el.disabled = true;
      if (k === 'hidden') el.hidden = true;
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        el.dataset[camel] = String(v);
      }
    },
    getAttribute(k) {
      if (k === 'disabled') return el.disabled ? '' : null;
      if (k === 'hidden') return el.hidden ? '' : null;
      if (attrs.has(k)) return attrs.get(k);
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        return camel in el.dataset ? String(el.dataset[camel]) : null;
      }
      return null;
    },
    removeAttribute(k) {
      attrs.delete(k);
      if (k === 'disabled') el.disabled = false;
      if (k === 'hidden') el.hidden = false;
    },
    append(...nodes) {
      for (const n of nodes) {
        if (!n || typeof n !== 'object') continue;
        n.parentNode = el;
        setConnected(n, el.isConnected);
        children.push(n);
      }
    },
    replaceChildren(...nodes) {
      children.forEach((c) => { c.parentNode = null; setConnected(c, false); });
      children.length = 0;
      el.append(...nodes);
    },
    remove() {
      if (el.parentNode && Array.isArray(el.parentNode.children)) {
        const idx = el.parentNode.children.indexOf(el);
        if (idx >= 0) el.parentNode.children.splice(idx, 1);
      }
      el.parentNode = null;
      setConnected(el, false);
      if (el.id) h.elements.delete(el.id);
    },
    contains(target) {
      let cur = target;
      while (cur) {
        if (cur === el) return true;
        cur = cur.parentNode;
      }
      return false;
    },
    closest(sel) {
      let cur = el;
      while (cur) {
        if (matchesSelector(cur, sel)) return cur;
        cur = cur.parentNode;
      }
      return null;
    },
    querySelectorAll(sel) {
      const out = [];
      const walk = (node) => {
        for (const c of node.children || []) {
          if (matchesSelector(c, sel)) out.push(c);
          walk(c);
        }
      };
      walk(el);
      return out;
    },
    querySelector(sel) { return el.querySelectorAll(sel)[0] || null; },
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
    removeEventListener(type, fn) {
      const L = listeners[type];
      if (!L) return;
      const i = L.indexOf(fn);
      if (i >= 0) L.splice(i, 1);
    },
    fire(type, ev = {}) {
      const bubbles = ev.bubbles !== undefined ? Boolean(ev.bubbles) : !['blur', 'focus'].includes(type);
      const e = {
        type,
        target: el,
        bubbles,
        defaultPrevented: false,
        stopped: false,
        preventDefault() { this.defaultPrevented = true; },
        stopPropagation() { this.stopped = true; },
        ...ev,
      };
      let cur = el;
      while (cur) {
        if (cur._listeners && cur._listeners[type]) {
          cur._listeners[type].slice().forEach((fn) => fn(e));
        }
        if (!e.bubbles || e.stopped) break;
        cur = cur.parentNode;
      }
      if (e.bubbles && !e.stopped && el.isConnected && h.events[type]) {
        h.events[type].slice().forEach((fn) => fn(e));
      }
      return e;
    },
    focus() { doc.activeElement = el; },
    getBoundingClientRect() { return { left: 0, top: 0, width: el.clientWidth, height: el.offsetHeight, right: el.clientWidth, bottom: el.offsetHeight }; },
    setSelectionRange(start, end) { el.selectionStart = start; el.selectionEnd = end; },
    select() {},
    dispatchEvent() {},
    _listeners: listeners,
  };
  return el;
}

// 将 slideHtml() 输出的 HTML 字符串解析成带完整属性与子节点的 DOM 节点（不绑定 slider() 直绑监听，专门测 document 委托路径）
function parseSlideHtml(h, html) {
  const m = /<div\b([^>]*)>/.exec(html);
  assert.ok(m, 'slideHtml 应输出外层 div');
  const el = h.ctx.document.createElement('div');
  for (const attr of m[1].matchAll(/([a-zA-Z0-9_-]+)="([^"]*)"/g)) {
    const [, k, raw] = attr;
    const v = raw.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
    if (k === 'class') el.className = v;
    else el.setAttribute(k, v);
  }
  const fill = h.ctx.document.createElement('span');
  fill.className = 'lp-slide-fill';
  const lbl = h.ctx.document.createElement('span');
  lbl.className = 'lp-slide-label';
  lbl.textContent = (/<span class="lp-slide-label">([^<]*)<\/span>/.exec(html) || [])[1] || '';
  const live = h.ctx.document.createElement('span');
  live.className = 'lp-slide-live';
  const knob = h.ctx.document.createElement('span');
  knob.className = 'lp-slide-knob';
  knob.textContent = (/<span class="lp-slide-knob"[^>]*>([^<]*)<\/span>/.exec(html) || [])[1] || '→';
  knob.clientWidth = 44;
  knob.offsetWidth = 44;
  el.clientWidth = 248;
  el.offsetWidth = 248;
  el.append(fill, lbl, live, knob);
  return el;
}

function phoneEnv(extra = {}) {
  const mqListeners = [];
  const mq = {
    matches: Boolean(extra.mqMatches),
    addEventListener(type, fn) { if (type === 'change') mqListeners.push(fn); },
  };
  const bodyChildren = [];
  const headChildren = [];
  const docEl = {
    clientWidth: extra.innerWidth ?? 1200,
    dataset: { app: extra.app || 'flow', ...(extra.dataPhone ? { phone: '1' } : {}) },
    hasAttribute: (k) => k === 'data-loop',
    classList: makeClassList(),
    style: makeStyle(),
  };
  const h = fixture({
    ACTS: {},
    Element: class {},
    fmtDay: String,
    fmtTime: String,
    vps: async () => ({}),
    matchMedia: () => mq,
    innerWidth: extra.innerWidth ?? 1200,
    innerHeight: extra.innerHeight ?? 800,
    ...extra.ctx,
  });
  h.ctx.document.documentElement = docEl;
  h.ctx.document.removeEventListener = (type, fn) => {
    const L = h.events[type];
    if (!L) return;
    const i = L.indexOf(fn);
    if (i >= 0) L.splice(i, 1);
  };
  h.ctx.document.body = {
    isConnected: true,
    children: bodyChildren,
    append: (...nodes) => {
      for (const el of nodes) {
        if (!el || typeof el !== 'object') continue;
        el.parentNode = h.ctx.document.body;
        setConnected(el, true);
        bodyChildren.push(el);
        h.elements.set(el.id || el.tagName, el);
      }
    },
  };
  let nowOffset = 0;
  const vmDate = h.run('Date');
  const realNow = vmDate.now;
  vmDate.now = () => realNow() + nowOffset;
  const advanceNow = (ms) => { nowOffset += ms; };
  const headEl = h.add('lp-head', {
    append: (el) => { el.isConnected = true; headChildren.push(el); h.elements.set(el.id, el); },
  });
  const baseQS = h.ctx.document.querySelector;
  h.ctx.document.querySelector = (sel) => {
    if (sel === '.lp-head') return headEl;
    return baseQS(sel);
  };
  h.ctx.document.createElement = (tag) => makeNode(tag, h.ctx.document, h);
  h.add('main', { append() {} });
  h.add('page-flow');
  h.ctx.document.hasFocus = () => true;
  h.run(source('jobview.js'), 'jobview.js');
  h.run(source('flow.js'), 'flow.js');
  h.run('renderNodes = renderFlowMap = renderFlowJobs = () => {};');
  Object.assign(h.ctx, { agCounts() {}, fcJobEvents() {}, agRenderProj() {}, rtLoadRuns() {}, rtRenderPal() {}, RT: { named: true } });
  const task = h.load('task', 'PK, T, FL, sec, colHtml, wsHtml, paint, paintNew, paintNewIntro, projOpts, projMenu, modelMenu, openMenu, closeMenu, renderMenu, setSub, pickAct, paintPicks, open, openNew, leave, tick, showPage, restoreJob');
  const phone = h.load('phone', 'ST, isNarrow, inPhone, can, phoneBlockText, isProjectAllowed, homeData, homeHtml, dockHtmlFor, syncNarrow, syncDock, syncHead, syncPerms, syncViewport, openHome, paintHome, openNeedItem, focusNoteComposer, sheet, sheetSnapState, slider, slideHtml, slideLabel, commitSlide, SLIDE_BUSY');
  return {
    ...h,
    docEl,
    mq,
    mqListeners,
    bodyChildren,
    headChildren,
    task,
    phone,
    advanceNow,
  };
}

test('html 清单登记 loop-phone 样式与脚本；loop-phone.css 规则全部挂在 html.lp-narrow 下确保宽屏零变化', () => {
  const html = require('../../local/loop-html.js').loopIndex(source('index.html'), { title: '回环' });
  assert.match(html, /<link rel="stylesheet" href="loop\/loop-phone\.css">/);
  assert.match(html, /<script src="loop\/loop-phone\.js"><\/script>/);

  const omitted = require('../../local/loop-html.js').loopIndex(source('index.html'), { title: '回环', omitted: new Set(['local/public/loop/loop-phone.js']) });
  assert.doesNotMatch(omitted, /loop-phone\.js/);

  const css = source('loop/loop-phone.css').replace(/\/\*[\s\S]*?\*\//g, '');
  // 拆出所有非 @media 的规则选择器（忽略 :is(...) / :not(...) 括号里的逗号），验证每一条都以 html.lp-narrow 开头
  const stripped = css.replace(/@media[^{]*\{([\s\S]*?)\}\s*\}/g, '$1}');
  const splitTopComma = (str) => {
    const out = []; let depth = 0, cur = '';
    for (const ch of str) {
      if (ch === '(') depth++; else if (ch === ')') depth = Math.max(0, depth - 1);
      if (ch === ',' && depth === 0) { if (cur.trim()) out.push(cur.trim()); cur = ''; } else cur += ch;
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
  };
  const selectors = [];
  for (const m of stripped.matchAll(/([^{}@]+)\{[^{}]*\}/g)) {
    for (const s of splitTopComma(m[1])) selectors.push(s);
  }
  assert.ok(selectors.length > 40, 'loop-phone.css 应包含完整窄屏规则');
  for (const s of selectors) {
    assert.ok(s.startsWith('html.lp-narrow'), `宽屏安全守卫失败，发现未限定 html.lp-narrow 的选择器：${s}`);
  }
  // 安全区、减弱动效、横屏、触控目标 ≥44px、单列看板、全宽媒体卡、通用卡片容器、Code 保底防横滚
  assert.match(css, /env\(safe-area-inset-bottom/);
  assert.match(css, /env\(safe-area-inset-top/);
  assert.match(css, /prefers-reduced-motion:\s*reduce/);
  assert.match(css, /orientation:\s*landscape/);
  assert.match(css, /min-height:\s*44px/);
  assert.match(css, /html\.lp-narrow \.bd-grid\s*\{[^}]*minmax\(0,\s*1fr\)/);
  assert.match(css, /html\.lp-narrow \.lp-media-card,\s*html\.lp-narrow \.lp-media-card:only-child\s*\{[^}]*width:\s*100%/);
  assert.match(css, /html\.lp-narrow \.lp-shots-card/);
  assert.match(css, /html\.lp-narrow \.cm/);
  // Code 侧面板 / 活动面板整屏盖住手机顶栏：四边都要避让安全区
  for (const side of ['top', 'right', 'bottom', 'left']) {
    assert.match(css, new RegExp('html\\.lp-narrow \\.cm\\[data-side="1"\\]\\[data-pos\\] \\.cm-side\\s*\\{[^}]*env\\(safe-area-inset-' + side), `侧面板缺 ${side} 安全区`);
    assert.match(css, new RegExp('html\\.lp-narrow \\.cm \\.cm-act\\s*\\{[^}]*env\\(safe-area-inset-' + side), `活动面板缺 ${side} 安全区`);
  }
});

test('窄屏开关：≤760px 或 data-phone="1" 挂 lp-narrow；≥761px 去掉并退出手机首屏', () => {
  // 宽屏 761px，无 data-phone：不挂 lp-narrow，不显示拇指坞与窄屏顶栏按钮
  const wide = phoneEnv({ innerWidth: 761, mqMatches: false });
  assert.equal(wide.docEl.classList.contains('lp-narrow'), false);
  assert.equal(wide.elements.get('lp-thumb-dock').hidden, true);
  assert.equal(wide.elements.get('lp-phone-head').hidden, true);

  // 360 / 390 / 430 / 760 均挂 lp-narrow
  for (const w of [360, 390, 430, 760]) {
    const narrow = phoneEnv({ innerWidth: w, mqMatches: true });
    assert.equal(narrow.docEl.classList.contains('lp-narrow'), true, `宽度 ${w} 应挂 lp-narrow`);
  }

  // 宽屏 1280px 但有 <html data-phone="1">：依然挂 lp-narrow
  const appMode = phoneEnv({ innerWidth: 1280, mqMatches: false, dataPhone: true });
  assert.equal(appMode.docEl.classList.contains('lp-narrow'), true);

  // 监听宽度变化：从 390 拉宽到 1024，去掉 lp-narrow，并从手机首屏切回桌面
  const dyn = phoneEnv({ innerWidth: 390, mqMatches: true });
  dyn.task.FL.st = { jobs: [], executors: [], verify: {}, localExec: false };
  dyn.add('lp-pg'); dyn.add('lp-col'); dyn.add('lp-input'); dyn.add('lp-c-exec'); dyn.add('lp-c-proj'); dyn.add('lp-c-mode'); dyn.add('lp-c-acc'); dyn.add('fl-target'); dyn.add('fl-exec'); dyn.add('fl-cwd'); dyn.add('fl-acc'); dyn.add('fl-acc-l');
  dyn.phone.openHome();
  assert.equal(dyn.task.T.mode, 'home');
  dyn.ctx.innerWidth = 1024;
  dyn.mq.matches = false;
  dyn.events.resize.forEach((fn) => fn());
  assert.equal(dyn.docEl.classList.contains('lp-narrow'), false);
  assert.equal(dyn.task.T.mode, 'new');
});

test('手机首屏（U9）：窄屏开 Flow 默认落状态卡片流，「需要你处理」在前、「正在跑」在后，认不出的类型按通用卡渲染', () => {
  const h = phoneEnv({ innerWidth: 390, mqMatches: true });
  h.add('lp-pg');
  const now = Date.now();
  h.task.FL.st = {
    jobs: [
      { id: 'j1', title: '降噪第 1 集', status: 'awaiting', executor: 'codex', createdAt: now - 3000, outputs: 1, recipe: { id: 'denoise' } },
      { id: 'j2', title: '拼接成片', status: 'failed', executor: 'codex', createdAt: now - 2000 },
      { id: 'j3', title: '加字幕中', status: 'running', executor: 'codex', progress: '正在识别语音', startedAt: now - 5000, createdAt: now - 1500 },
      { id: 'j4', title: '转竖屏', status: 'queued', executor: 'codex', createdAt: now - 1000 },
      { id: 'j5', title: '导出封面', status: 'queued', executor: 'codex', createdAt: now - 500 },
    ],
    executors: [{ id: 'codex', name: 'Codex', installed: true }],
    verify: {},
    localExec: false,
  };
  const FW = h.run('FW');
  FW.s = {
    needs: [
      { kind: 'approve', id: 'j1', title: '降噪第 1 集', why: '改好了，等你确认', at: now - 1000 },
      { kind: 'concat-missing', id: 'j2', job: 'j2', title: '拼接第 3 集缺 2 号镜头', why: '镜头 2 原片打不开，点开补救', at: now - 900 },
      { kind: 'node-away', id: 'away1', title: '离线提醒', node: 'local-pc', at: now - 800 },
    ],
  };

  // 窄屏恢复时默认落首屏卡片流，而不是空输入框
  h.task.tick();
  assert.equal(h.task.T.mode, 'home');
  const html = h.elements.get('lp-pg').innerHTML;

  // 「需要你处理」在前、「正在跑」在后
  const idxNeed = html.indexOf('需要你处理');
  const idxRun = html.indexOf('正在跑');
  assert.ok(idxNeed > 0 && idxRun > idxNeed, '需要你处理应在正在跑之前');

  // 计数走 ndUrgent（排除 node-away），2 条紧急待处理
  assert.match(html, /2 待处理/);
  // 视频待批单带「看预览」和两步批准入口（一点换滑轨，不再一点就批）
  assert.match(html, /看预览/);
  assert.match(html, /data-lpp="card-approve" data-id="j1">批准</);
  assert.doesNotMatch(html, /data-act="nd-approve"/);
  // 认不出的新类型（concat-missing）按通用卡片渲染：标题 + 一句话 + 打开
  assert.match(html, /拼接第 3 集缺 2 号镜头/);
  assert.match(html, /镜头 2 原片打不开，点开补救/);
  assert.match(html, /data-kind="concat-missing" data-job="j2"[^>]*>打开</);
  // 正在跑显示进度，排队显示排第几个
  assert.match(html, /正在识别语音/);
  assert.match(html, /排第 1 个/);
  assert.match(html, /排第 2 个/);
  // 固定新任务入口
  assert.match(html, /data-lp="new">\+ 新任务</);
  // 大白话检查：不出现禁止技术词（文案区域）
  const textOnly = html.replace(/<[^>]+>/g, ' ');
  assert.doesNotMatch(textOnly, /\blocal-pc\b|proj\.\w+|\brecipe\b|\bspec\b|补丁|验收|沙箱|\brelay\b|\bRPC\b|\btier\b/i);

  // 点击未知类型的「打开」能直达对应单子
  let openedJob = '';
  h.ctx.LPT.open = (id) => { openedJob = id; };
  h.phone.openNeedItem({ dataset: { kind: 'concat-missing', job: 'j2', id: 'j2' } });
  assert.equal(openedJob, 'j2');

  // 无单号的未知类型回退到任务列表，不误按无效单号打开
  let viewed = '';
  h.ctx.agView = (v) => { viewed = v; };
  h.ctx.LPT.leave = () => {};
  h.phone.openNeedItem({ dataset: { kind: 'future-unknown', job: '', id: 'not-a-job' } });
  assert.equal(viewed, 'jobs');
});

test('手机首屏（U9）单多时切紧凑行并自动收起「正在跑」，保障第一屏不滚即可看完待处理', () => {
  const h = phoneEnv({ innerWidth: 360, mqMatches: true });
  h.task.FL.st = {
    jobs: [
      { id: 'r1', title: '在跑任务', status: 'running', executor: 'codex', createdAt: 100 },
    ],
    executors: [],
    verify: {},
    localExec: false,
  };
  // 2 条待处理：普通模式，「正在跑」默认展开
  const FW = h.run('FW');
  FW.s = {
    needs: [
      { kind: 'approve', id: 'n1', title: '单 1', why: '等你确认' },
      { kind: 'failed', id: 'n2', title: '单 2', why: '失败了' },
    ],
  };
  const html2 = h.phone.homeHtml();
  assert.doesNotMatch(html2, /lp-ph-compact/);
  assert.match(html2, /data-lpp-run="1" open/);

  // 5 条待处理：切紧凑行，「正在跑」默认收起
  FW.s.needs = Array.from({ length: 5 }, (_, i) => ({
    kind: 'approve', id: 'n' + i, title: '待处理单 ' + (i + 1), why: '等你确认',
  }));
  const html5 = h.phone.homeHtml();
  assert.match(html5, /lp-ph-compact/);
  assert.doesNotMatch(html5, /data-lpp-run="1" open/);
  assert.match(html5, /展开/);
  // 紧凑行展开滑轨时要换行（同特异性的紧凑 nowrap 写在后面，需单独再写一条）
  assert.match(source('loop/loop-phone.css'), /html\.lp-narrow \.lp-ph-compact \.lp-ph-card\.lp-ph-sliding\s*\{\s*flex-wrap:\s*wrap;/);
});

test('手机首屏一次都没读到又读失败：不再只闪骨架条，说清原因并指向刷新；读到后恢复正常', () => {
  const h = phoneEnv({ innerWidth: 360, mqMatches: true });
  const FL = h.task.FL;
  delete FL.st;
  FL.loadError = '';
  assert.match(h.phone.homeHtml(), /lp-ph-loading/, '还在读时照旧显示骨架');
  FL.loadError = '连不上电脑';
  const err = h.phone.homeHtml();
  assert.doesNotMatch(err, /lp-ph-loading/);
  assert.match(err, /role="alert"[\s\S]*没读到任务[\s\S]*连不上电脑[\s\S]*「刷新」/);
  FL.st = { jobs: [], executors: [], verify: {}, localExec: false };
  assert.doesNotMatch(h.phone.homeHtml(), /没读到任务/);
});

test('首屏卡片上正在右滑时定时重画先跳过，松手后下一轮照常画', () => {
  const h = phoneEnv({ innerWidth: 360, mqMatches: true });
  h.task.FL.st = { jobs: [{ id: 'a1', title: '单 A', status: 'awaiting', executor: 'codex', createdAt: 1 }], executors: [], verify: {}, localExec: false };
  const knob = { id: 'knob' };
  const home = h.add('lp-pg', { contains: (x) => x === knob });
  h.phone.paintHome(home);
  const before = home.innerHTML;
  assert.match(before, /单 A/);
  h.task.FL.st.jobs.push({ id: 'r1', title: '在跑 B', status: 'running', executor: 'codex', createdAt: 2 });
  h.phone.ST.slideDrag = { el: knob };
  h.phone.paintHome(home);
  assert.equal(home.innerHTML, before, '拖动中不应整块换掉滑块');
  h.phone.ST.slideDrag = null;
  h.phone.paintHome(home);
  assert.match(home.innerHTML, /在跑 B/);
});

test('拇指操作坞（U10）：待批单固定大号批准/拒绝/补一句，宽屏不出，键盘弹起或聚焦输入时避让', () => {
  const h = phoneEnv({ innerWidth: 390, mqMatches: true });
  const job = { id: 'j1', title: '改标题', status: 'awaiting', executor: 'codex', mode: 'write', sha256: sha, patch, fileList: [{ path: 'a.txt', add: 1, del: 0 }] };
  h.task.FL.st = { jobs: [job], executors: [{ id: 'codex', name: 'Codex', installed: true }], verify: {}, localExec: false };
  h.task.FL.detail.j1 = job;
  h.task.T.mode = 'task';
  h.task.T.job = 'j1';

  h.phone.syncDock();
  const dock = h.elements.get('lp-thumb-dock');
  assert.equal(dock.hidden, false);
  assert.equal(h.docEl.classList.contains('lp-has-dock'), true);
  assert.match(dock.innerHTML, /data-lp-slide="1"[^>]*data-slide-act="fl-do" data-slide-a="approve"/);
  assert.match(dock.innerHTML, /右滑批准 →/);
  assert.doesNotMatch(dock.innerHTML, /data-act="fl-do" data-a="approve"/);
  assert.match(dock.innerHTML, /data-a="reject"[^>]*>拒绝</);
  assert.match(dock.innerHTML, /data-lpp="dock-note">补一句</);

  // 点击「补一句」自动收起改动抽屉并聚焦输入框
  let wsClicked = 0, scrolled = 0, focused = 0;
  const wf = h.add('lp-wf', { classList: makeClassList() });
  const input = h.add('lp-input', { scrollIntoView() { scrolled++; }, focus() { focused++; h.ctx.document.activeElement = input; } });
  const wsBtn = { click() { wsClicked++; } };
  const prevQS = h.ctx.document.querySelector;
  h.ctx.document.querySelector = (sel) => (sel === '#page-lp [data-lpt="ws"]' ? wsBtn : prevQS(sel));
  h.phone.focusNoteComposer();
  assert.equal(wsClicked, 1);
  assert.equal(scrolled, 1);
  assert.equal(focused, 1);

  // 聚焦文本框与虚拟键盘弹起时打上避让标记
  h.events.focusin.forEach((fn) => fn({ target: { tagName: 'TEXTAREA', readOnly: false, disabled: false } }));
  assert.equal(h.docEl.classList.contains('lp-input-focus'), true);
  h.ctx.visualViewport = { height: 420, offsetTop: 0 };
  h.phone.syncViewport();
  assert.equal(h.docEl.classList.contains('lp-kbd-open'), true);
  assert.equal(h.docEl.style.getPropertyValue('--lp-kbd'), '380px');

  // iOS 键盘开着时把可见区域往下卷：仍算键盘开着，垫高量扣掉已卷上来的部分
  h.ctx.visualViewport = { height: 420, offsetTop: 300, scale: 1 };
  h.phone.syncViewport();
  assert.equal(h.docEl.classList.contains('lp-kbd-open'), true, '可见区域卷动不应被当成键盘收起');
  assert.equal(h.docEl.style.getPropertyValue('--lp-kbd'), '80px');

  // 键盘收起后恢复
  h.ctx.visualViewport = { height: 800, offsetTop: 0 };
  h.phone.syncViewport();
  assert.equal(h.docEl.classList.contains('lp-kbd-open'), false);

  // 双指放大到 1.6 倍：可见区域变小但不是键盘，不切 lp-kbd-open、不垫高
  h.ctx.visualViewport = { height: 500, offsetTop: 120, scale: 1.6 };
  h.phone.syncViewport();
  assert.equal(h.docEl.classList.contains('lp-kbd-open'), false, '放大不应被当成键盘弹起');
  assert.equal(h.docEl.style.getPropertyValue('--lp-kbd'), '');
  h.ctx.visualViewport = { height: 800, offsetTop: 0, scale: 1 };
  h.phone.syncViewport();

  // 单子已合并后拇指坞自动隐藏、底边距类移除
  job.status = 'applied';
  h.phone.syncDock();
  assert.equal(dock.hidden, true);
  assert.equal(h.docEl.classList.contains('lp-has-dock'), false);

  // 宽屏下即使单子待批也不显示拇指坞
  job.status = 'awaiting';
  h.ctx.innerWidth = 1024;
  h.mq.matches = false;
  h.phone.syncNarrow();
  assert.equal(dock.hidden, true);
  assert.equal(h.docEl.classList.contains('lp-has-dock'), false);
});

test('不自判权限（约定 1）：phoneBlock 隐藏所有「批准」改显「到电脑上处理」，LoopPhone.can 决定按钮显隐，无 LoopPhone 全部可用', async () => {
  const denied = new Set(['POST /flow/action#approve', 'POST /flow/jobs', 'POST /ai/accounts', 'POST /flow/config', 'POST /api/media/open', 'POST /api/local-node']);
  const h = phoneEnv({
    innerWidth: 390,
    mqMatches: true,
    dataPhone: true,
    ctx: {
      LoopPhone: {
        can(method, path, action) {
          const key = `${method} ${path}${action ? '#' + action : ''}`;
          return !denied.has(key);
        },
      },
    },
  });

  // 1) 带 phoneBlock 的单子：首屏、任务详情、Flow 详情、拇指操作坞均不出「批准」，改显「到电脑上处理：<原因>」
  const blockedJob = {
    id: 'jb1', title: '改防火墙脚本', status: 'awaiting', executor: 'codex', mode: 'write',
    sha256: sha, patch, fileList: [{ path: 'a.txt', add: 1, del: 0 }],
    phoneBlock: ['涉及受保护配置', '包含高危命令'],
  };
  h.task.FL.st = { jobs: [blockedJob], executors: [{ id: 'codex', name: 'Codex', installed: true }], verify: {}, localExec: false };
  h.task.FL.detail.jb1 = blockedJob;
  const FW = h.run('FW');
  FW.s = { needs: [{ kind: 'approve', id: 'jb1', title: '改防火墙脚本', phoneBlock: blockedJob.phoneBlock }] };

  const homeHtml = h.phone.homeHtml();
  assert.doesNotMatch(homeHtml, /data-act="nd-approve"|data-lpp="card-approve"|data-lp-slide="1"/);
  assert.match(homeHtml, /到电脑上处理：涉及受保护配置；包含高危命令/);

  const colHtml = h.task.colHtml('jb1', blockedJob, blockedJob);
  assert.doesNotMatch(colHtml, /data-a="approve"|data-slide-a="approve"/);
  assert.match(colHtml, /到电脑上处理：涉及受保护配置；包含高危命令/);
  assert.match(colHtml, /data-a="reject"/);

  const flHtml = h.ctx.flDetailHtml('jb1');
  assert.doesNotMatch(flHtml, /data-a="approve"|data-slide-a="approve"/);
  assert.match(flHtml, /到电脑上处理：涉及受保护配置；包含高危命令/);

  const dockBlocked = h.phone.dockHtmlFor('jb1', blockedJob, blockedJob);
  assert.doesNotMatch(dockBlocked, /data-a="approve"|data-slide-a="approve"|data-lp-slide="1"/);
  assert.match(dockBlocked, /到电脑上处理：涉及受保护配置；包含高危命令/);
  assert.match(dockBlocked, /data-a="reject"/);
  assert.match(dockBlocked, /data-lpp="dock-note"/);

  // nd-approve 拉回带 phoneBlock 的单子也拦截并提示
  h.ctx.vps = async () => blockedJob;
  await h.ctx.ACTS['nd-approve']({ dataset: { id: 'jb1' } });
  assert.ok(h.notices.some(([msg]) => /到电脑上处理：涉及受保护配置/.test(msg)));

  // 2) 无 phoneBlock，但 LoopPhone.can 拒绝 approve / dispatch / media-open / local-node
  const normalJob = { ...blockedJob, id: 'jn1', phoneBlock: [] };
  h.task.FL.detail.jn1 = normalJob;
  const dockDenied = h.phone.dockHtmlFor('jn1', normalJob, normalJob);
  assert.doesNotMatch(dockDenied, /data-a="approve"|data-slide-a="approve"|data-lp-slide="1"/);
  assert.match(dockDenied, /这一步要到电脑上做/);
  assert.doesNotMatch(dockDenied, /到电脑上处理：这一步/);
  assert.equal(h.docEl.classList.contains('lp-phone-no-media-open'), true);
  assert.equal(h.docEl.classList.contains('lp-phone-no-local-node'), true);
  assert.doesNotMatch(h.phone.homeHtml(), /data-lp="new"/);

  // 允许 approve 后，拇指坞立刻出右滑批准滑轨
  denied.delete('POST /flow/action#approve');
  const dockAllowed = h.phone.dockHtmlFor('jn1', normalJob, normalJob);
  assert.match(dockAllowed, /data-lp-slide="1"[^>]*data-slide-act="fl-do" data-slide-a="approve"/);
  assert.match(dockAllowed, /右滑批准 →/);

  // 3) 电脑窗口拖窄（没有 window.LoopPhone 且无 data-phone）：全部能力开放
  const deskNarrow = phoneEnv({ innerWidth: 390, mqMatches: true });
  assert.equal(deskNarrow.phone.can('POST', '/flow/action', 'approve'), true);
  assert.equal(deskNarrow.phone.can('POST', '/flow/config'), true);
  assert.equal(deskNarrow.phone.can('POST', '/api/local-node'), true);
  assert.equal(deskNarrow.docEl.classList.contains('lp-phone-no-media-open'), false);
});

test('新任务在手机模式下只列已经允许过的文件夹，没有时提示「到电脑上允许一次」；电脑拖窄不限', () => {
  const setupProj = (env, projects, requiresApproval = true) => {
    env.task.FL.st = { jobs: [], executors: [{ id: 'codex', name: 'Codex', installed: true }], verify: {}, localExec: false };
    env.task.FL.nodes = [{
      name: 'local-pc',
      online: true,
      requiresApproval,
      projects,
      executors: [{ id: 'codex' }],
    }];
    const target = env.add('fl-target', {
      options: projects.map((p) => ({ value: 'local-pc/' + p.id, textContent: 'local-pc · ' + p.label, disabled: false })),
    });
    env.add('fl-cwd');
    env.add('fl-exec');
    env.add('lp-col');
    const cproj = env.add('lp-c-proj', { options: [], selectedOptions: [] });
    return { target, cproj };
  };

  // 手机模式：1 个已允许 + 1 个未允许 -> 只列已允许的
  const phone1 = phoneEnv({ innerWidth: 390, mqMatches: true, dataPhone: true, ctx: { LoopPhone: { can: (m, p) => p !== '/api/local-node' } } });
  setupProj(phone1, [
    { id: 'p-ok', label: '剪辑目录', path: '/v/ok', trusted: true },
    { id: 'p-no', label: '未授权目录', path: '/v/no', trusted: false },
  ]);
  const res1 = phone1.task.projOpts();
  assert.deepEqual(Array.from(res1.out, (x) => x[0]), ['t:local-pc/p-ok']);
  assert.equal(res1.cwdOK, false);

  // 手机模式：全部未允许 -> 列表为空，新任务页与项目菜单提示「到电脑上允许一次」，不出添加本地项目按钮
  const phone0 = phoneEnv({ innerWidth: 390, mqMatches: true, dataPhone: true, ctx: { LoopPhone: { can: (m, p) => p !== '/api/local-node' } } });
  setupProj(phone0, [{ id: 'p-no', label: '未授权目录', path: '/v/no' }]);
  assert.equal(phone0.task.projOpts().out.length, 0);
  phone0.task.paintNewIntro();
  const intro = phone0.elements.get('lp-col').innerHTML;
  assert.match(intro, /到电脑上允许一次/);
  assert.doesNotMatch(intro, /data-lpt="addproj"/);
  const menu = phone0.task.projMenu();
  assert.match(menu, /到电脑上允许一次/);
  assert.doesNotMatch(menu, /data-lpt="addproj"/);

  // 电脑窗口拖窄（无 LoopPhone / 无 data-phone）：两个文件夹都列出来，允许添加本地项目
  const desk = phoneEnv({ innerWidth: 390, mqMatches: true });
  setupProj(desk, [
    { id: 'p-ok', label: '剪辑目录', path: '/v/ok', trusted: true },
    { id: 'p-no', label: '未授权目录', path: '/v/no' },
  ]);
  assert.equal(desk.task.projOpts().out.length, 2);
  assert.match(desk.task.projMenu(), /data-lpt="addproj"/);
});

test('看板按 LoopPhone.can 隐藏电脑端写操作，无 LoopPhone 时保持完整交互', () => {
  const h = fixture({
    ACTS: {},
    fmtTime: String,
    flAgo: () => '刚刚',
    flBj: () => '12:00',
    flUsd: () => '$0',
    flExName: (x) => x,
    nodeBadge: () => '',
    FL_ST: { running: ['执行中', 'warn'] },
    FL: { st: { executors: [] }, nodes: [] },
    LoopPhone: {
      can: (m, p) => !(m === 'POST' && ['/board/tickets', '/board/ticket'].includes(p)),
    },
  });
  h.run(source('jobview.js'), 'jobview.js');
  h.run(source('board.js'), 'board.js');

  const newBtn = h.add('bd-new-btn');
  h.add('bd-search');
  h.add('bd-label');
  h.add('bd-cancelled', { checked: false });
  h.add('bd-message');
  h.add('bd-sum');
  h.add('bd-crew');
  for (const s of ['triage', 'todo', 'doing', 'review', 'done', 'blocked', 'cancelled']) h.add('bd-' + s + '-lane');
  const dlg = h.add('bd-dialog', { showModal() { this.open = true; }, open: false, replaceChildren() {} });
  const baseQS = h.ctx.document.querySelector;
  h.ctx.document.querySelector = (sel) => (sel === '#bd-tickets [data-act="bd-new"]' ? newBtn : baseQS(sel));
  h.ctx.$ = h.ctx.document.querySelector;

  const BD = h.run('BD');
  BD.list = [{ id: 'T1', title: '手机看看板', description: '说明', status: 'todo', priority: 1, labels: [], assignee: { kind: 'none' }, comments: [], runs: [], wakes: [] }];
  h.ctx.bdRender();
  assert.equal(newBtn.hidden, true);

  h.ctx.bdDetail(BD.list[0]);
  assert.match(dlg.innerHTML, /到电脑上做/);
  assert.doesNotMatch(dlg.innerHTML, /data-act="bd-edit"/);
  assert.doesNotMatch(dlg.innerHTML, /data-act="bd-move"/);
  assert.doesNotMatch(dlg.innerHTML, /id="bd-comment"/);

  // 去掉 LoopPhone 后（电脑拖窄）全部恢复
  delete h.ctx.LoopPhone;
  h.ctx.bdRender();
  assert.equal(newBtn.hidden, false);
  h.ctx.bdDetail(BD.list[0]);
  assert.match(dlg.innerHTML, /data-act="bd-edit"/);
  assert.match(dlg.innerHTML, /id="bd-comment"/);
});

test('窄屏任务详情默认折叠改动区，批注返工、再做一次、恢复原样与抽屉菜单均服从 LoopPhone.can', () => {
  const h = phoneEnv({
    innerWidth: 390,
    mqMatches: true,
    dataPhone: true,
    ctx: {
      LoopPhone: {
        can(m, p, a) {
          if (m === 'POST' && p === '/flow/action' && ['rework', 'retry', 'restore'].includes(a)) return true;
          if (m === 'POST' && p === '/flow/action' && a === 'delete') return false;
          return true;
        },
      },
    },
  });
  for (const id of ['lp-tabs', 'lp-wf', 'lp-col', 'lp-carry', 'lp-hint', 'lp-ws', 'lp-input']) h.add(id);
  const job = {
    id: 'j9', title: '修视频字幕', status: 'done', executor: 'codex', mode: 'write',
    sha256: sha, patch, fileList: [{ path: 'a.txt', add: 1, del: 0 }],
    outputs: [{ path: 'out.mp4', size: 1024 }], node: 'local-pc', project: 'p1',
  };
  h.task.FL.st = { jobs: [job], executors: [{ id: 'codex', name: 'Codex', installed: true }], verify: {}, localExec: false };
  h.task.FL.detail.j9 = job;
  h.task.open('j9');
  // 窄屏下打开单子默认收起改动区（可折叠）
  assert.equal(h.task.T.ws, false);
  const col = h.task.colHtml('j9', job, job);
  assert.match(col, /data-lpt="ws"[^>]*aria-expanded="false"/);
  assert.match(col, /data-lp-slide="1"[^>]*data-slide-act="lpt:restore"/);
  assert.match(col, /右滑恢复原样 →/);
  assert.doesNotMatch(col, /data-lpt="restore"/);
  assert.match(col, /data-act="fl-retry"[^>]*>重做</);
  // delete 被 LoopPhone.can 拒绝，不出删除按钮
  assert.doesNotMatch(col, /data-a="delete"/);

  // 点改动行写批注并检查批注栏（flNoteBar）
  h.run(`FL.notes = { j9: [{ i: 1, i2: 1, file: 'a.txt', line: 1, end: 1, code: '+新一行', sha: '${sha}', text: '改短一点' }] };`);
  const ws = h.task.wsHtml('j9', job);
  assert.match(ws, /data-act="fl-rework"[^>]*>带着批注返工</);
});

test('Code 切 Flow 在窄屏进手机首屏，大屏 data-phone="1" 抽屉照常可开合且隐藏电脑端入口', () => {
  const h = fixture({
    agView() {},
    agCounts() {},
    FL: { st: { jobs: [] }, nodes: [] },
    LoopPhone: {
      can: (m, p) => !(m === 'POST' && ['/ai/accounts', '/flow/config'].includes(p)),
    },
  });
  const marks = new Set();
  h.ctx.document.documentElement.dataset = { app: 'code', phone: '1' };
  h.ctx.document.documentElement.classList = {
    add: (k) => marks.add(k),
    remove: (k) => marks.delete(k),
    contains: (k) => marks.has(k),
    toggle: (k, on) => (on ? marks.add(k) : marks.delete(k)),
  };
  h.add('main', { before() {} });
  const create = h.ctx.document.createElement;
  const launch = h.add('launch'), hide = h.add('hide');
  const navBtns = [
    Object.assign(h.add('btn-claude'), { dataset: { lpNav: 'claude' } }),
    Object.assign(h.add('btn-settings'), { dataset: { lpNav: 'settings' } }),
  ];
  for (const id of ['lp-flow-error', 'lp-node-issues', 'lp-tasks', 'lp-proj', 'lp-nav', 'lp-crumb', 'lp-code-nav', 'lp-code-recent']) h.add(id);
  h.ctx.document.createElement = (tag) => Object.assign(create(tag), {
    after() {},
    querySelector: () => (tag === 'aside' ? hide : launch),
    querySelectorAll: (sel) => (sel.includes('claude') ? [navBtns[0]] : sel.includes('settings') ? [navBtns[1]] : []),
  });
  h.ctx.document.querySelector = (s) => h.elements.get(s) || null;
  let homeOpened = 0;
  h.ctx.LPT = { mode: 'code', ctx: () => ({}), chatOn: () => false, openNew() {}, leave() {}, tick() {}, page() {}, showPage: (p) => { if (p === 'home') homeOpened++; } };
  h.ctx.lpCode = { open() {}, side: () => '', title: () => '新会话' };
  h.ctx.matchMedia = () => ({ matches: false, addEventListener() {} });

  const sh = h.load('shell', 'setApp, openMenu, closeMenu, side');
  h.elements.set('lp-side', sh.side);
  h.load('phone', 'syncPerms');
  sh.setApp('flow');
  assert.equal(homeOpened, 1);
  assert.equal(marks.has('lp-narrow'), true);
  assert.equal(navBtns[0].hidden, true);
  assert.equal(navBtns[1].hidden, true);
  // 即使 matchMedia 为 false（宽屏 data-phone="1"），抽屉依然能打开和关闭
  sh.openMenu();
  assert.equal(marks.has('lp-open'), true);
  sh.closeMenu();
  assert.equal(marks.has('lp-open'), false);
});

test('P2 通用底部抽屉：两段停靠（半屏 55vh ↔ 全屏 92vh）、下滑超 80px / 快甩 / 点底 / Esc 关闭、焦点圈住并归还、锁背景滚', () => {
  const h = phoneEnv({ innerWidth: 390, mqMatches: true });
  const trigger = h.add('trigger-btn');
  trigger.focus();

  let closedCount = 0;
  const bodyBtn1 = h.ctx.document.createElement('button');
  bodyBtn1.textContent = '选项一';
  const bodyBtn2 = h.ctx.document.createElement('button');
  bodyBtn2.textContent = '选项二';
  const holder = h.ctx.document.createElement('div');
  holder.append(bodyBtn1, bodyBtn2);

  const sh = h.phone.sheet({
    title: '改动预览',
    body: holder,
    returnFocus: trigger,
    onClose: () => { closedCount++; },
  });

  // 默认半屏停靠，<html> 挂锁滚类，焦点进入抽屉内
  assert.equal(sh.detent, 'half');
  assert.equal(sh.el.dataset.detent, 'half');
  assert.equal(h.docEl.classList.contains('lp-sheet-open'), true);
  assert.equal(sh.panelEl.contains(h.ctx.document.activeElement), true);

  // 焦点圈住：在最后一个按钮上按 Tab 回到抽屉第一个可聚焦项；Shift+Tab 绕回最后一项
  bodyBtn2.focus();
  (h.events.keydown || []).forEach((fn) => fn({ key: 'Tab', shiftKey: false, target: bodyBtn2, preventDefault() {}, stopPropagation() {} }));
  assert.equal(sh.panelEl.contains(h.ctx.document.activeElement), true);
  const firstInSheet = sh.panelEl.querySelector('button');
  assert.equal(h.ctx.document.activeElement, firstInSheet);
  (h.events.keydown || []).forEach((fn) => fn({ key: 'Tab', shiftKey: true, target: firstInSheet, preventDefault() {}, stopPropagation() {} }));
  assert.equal(h.ctx.document.activeElement, bodyBtn2);

  // 焦点逃到抽屉外面时拉回抽屉内
  (h.events.focusin || []).forEach((fn) => fn({ target: trigger }));
  assert.equal(sh.panelEl.contains(h.ctx.document.activeElement), true);

  // 往上拖超过 60px：吸到全屏 92vh（pointermove 经 headEl 冒泡到 document，只触发一次）
  sh.headEl.fire('pointerdown', { pointerId: 1, button: 0, clientY: 400, timeStamp: 100 });
  sh.headEl.fire('pointermove', { pointerId: 1, clientY: 310, timeStamp: 260 });
  sh.headEl.fire('pointerup', { pointerId: 1, clientY: 310, timeStamp: 280 });
  assert.equal(sh.detent, 'full', '往上拖应吸到全屏停靠');
  assert.equal(sh.el.dataset.detent, 'full');
  assert.equal(sh.closed, false);

  // 全屏时往下慢拖 110px：先回到半屏，不直接关
  sh.headEl.fire('pointerdown', { pointerId: 2, button: 0, clientY: 120, timeStamp: 400 });
  sh.headEl.fire('pointermove', { pointerId: 2, clientY: 230, timeStamp: 700 });
  sh.headEl.fire('pointerup', { pointerId: 2, clientY: 230, timeStamp: 720 });
  assert.equal(sh.detent, 'half', '全屏往下拖 110px 应先落回半屏');
  assert.equal(sh.closed, false);

  // 半屏时快速上甩（距离 35px < 60px，但速度 vy < -0.55 px/ms）：经冒泡到 document 应正常吸到全屏（若 head+document 双绑会把 vy 清零而失败）
  sh.headEl.fire('pointerdown', { pointerId: 21, button: 0, clientY: 400, timeStamp: 750 });
  sh.headEl.fire('pointermove', { pointerId: 21, clientY: 365, timeStamp: 775 });
  sh.headEl.fire('pointerup', { pointerId: 21, clientY: 365, timeStamp: 780 });
  assert.equal(sh.detent, 'full', '快速上甩应吸到全屏停靠');
  // 回到半屏继续测试
  sh.setDetent('half');

  // 半屏时往下拖 50px（≤80px 且不快）：弹回半屏不关闭
  sh.headEl.fire('pointerdown', { pointerId: 3, button: 0, clientY: 400, timeStamp: 800 });
  sh.headEl.fire('pointermove', { pointerId: 3, clientY: 450, timeStamp: 1100 });
  sh.headEl.fire('pointerup', { pointerId: 3, clientY: 450, timeStamp: 1120 });
  assert.equal(sh.closed, false);
  assert.equal(sh.detent, 'half');

  // 半屏时往下拖超过 80px（95px）：关闭并回调 onClose，焦点归还触发按钮，背景解除锁滚
  sh.headEl.fire('pointerdown', { pointerId: 4, button: 0, clientY: 400, timeStamp: 1200 });
  sh.headEl.fire('pointermove', { pointerId: 4, clientY: 495, timeStamp: 1500 });
  sh.headEl.fire('pointerup', { pointerId: 4, clientY: 495, timeStamp: 1520 });
  assert.equal(sh.closed, true);
  assert.equal(closedCount, 1);
  assert.equal(h.docEl.classList.contains('lp-sheet-open'), false);
  assert.equal(h.ctx.document.activeElement, trigger);

  // 快速下甩（距离 35px 但速度 > 0.55 px/ms）经 headEl 冒泡到 document 正常关闭
  const sh2 = h.phone.sheet({ title: '快甩测试', body: '<p>内容</p>', returnFocus: trigger });
  sh2.headEl.fire('pointerdown', { pointerId: 5, button: 0, clientY: 400, timeStamp: 2000 });
  sh2.headEl.fire('pointermove', { pointerId: 5, clientY: 435, timeStamp: 2030 });
  sh2.headEl.fire('pointerup', { pointerId: 5, clientY: 435, timeStamp: 2035 });
  assert.equal(sh2.closed, true, '快速下甩应关闭抽屉');
  assert.equal(h.ctx.document.activeElement, trigger);

  // 打开后 250ms 内点半透明底应忽略；超过 250ms 再点才关闭
  const sh3 = h.phone.sheet({ title: '点底测试', body: '<p>内容</p>', returnFocus: trigger });
  sh3.bgEl.fire('click');
  assert.equal(sh3.closed, false, '打开后 250ms 内点半透明底不应误关抽屉');
  h.advanceNow(260);
  sh3.bgEl.fire('click');
  assert.equal(sh3.closed, true, '超过 250ms 后点半透明底应关闭抽屉');
  assert.equal(h.ctx.document.activeElement, trigger);

  // 按 Esc 关闭
  const sh4 = h.phone.sheet({ title: 'Esc 测试', body: '<p>内容</p>', returnFocus: trigger });
  (h.events.keydown || []).forEach((fn) => fn({ key: 'Escape', target: sh4.panelEl, preventDefault() {}, stopPropagation() {} }));
  assert.equal(sh4.closed, true, '按 Esc 应关闭抽屉');
  assert.equal(h.ctx.document.activeElement, trigger);

  // 换页时自动关闭抽屉
  h.ctx.S.page = 'flow';
  h.task.T.mode = 'home';
  const shNav = h.phone.sheet({ title: '换页测试', body: '<p>内容</p>', returnFocus: trigger });
  assert.equal(shNav.closed, false);
  h.ctx.S.page = 'settings';
  h.ctx.lpPhone.sync();
  assert.equal(shNav.closed, true, '换页时应自动关闭已打开的抽屉');

  // CSS 规则包含 55vh 半屏、92vh 全屏、70vh 菜单上限、键盘避让 --lp-kbd、底部安全区、行高 ≥44px，且抽屉 z-index < 50（不盖住 toast）
  const css = source('loop/loop-phone.css');
  assert.match(css, /data-detent="half"[\s\S]*?55vh/);
  assert.match(css, /data-detent="full"[\s\S]*?92vh/);
  assert.match(css, /--lp-sheet-max,\s*70vh/);
  assert.match(css, /padding-bottom:\s*var\(--lp-kbd/);
  assert.match(css, /\.lp-sheet-body \.lp-mi[\s\S]*?min-height:\s*44px/);
  const sheetZ = /html\.lp-narrow \.lp-sheet\s*\{[^}]*z-index:\s*(\d+)/.exec(css);
  assert.ok(sheetZ && Number(sheetZ[1]) < 50, `抽屉 z-index 应小于 toast 的 50，当前为 ${sheetZ?.[1]}`);
});

test('P2 窄屏下 #lp-pkm 菜单走底部抽屉且行内展开二级选项，宽屏保持原浮层不变', () => {
  const h = phoneEnv({ innerWidth: 390, mqMatches: true, ctx: { EFFORT_NAME: { low: '低', medium: '中', high: '高' } } });
  const pkm = h.add('lp-pkm', { hidden: true, style: {} });
  const pkm2 = h.add('lp-pkm2', { hidden: true, style: {} });
  const modelBtn = h.add('lp-pk-model', {
    hidden: false,
    dataset: { v: 'model' },
    getBoundingClientRect: () => ({ left: 20, right: 160, top: 400, bottom: 440 }),
  });
  h.add('lp-c-exec', {
    value: 'codex',
    options: [{ value: 'codex', textContent: 'Codex', disabled: false }],
  });
  h.add('fl-model');
  h.add('fl-effort');
  h.task.FL.mdlFor = 'codex';
  h.task.FL.mdl = [
    { id: 'm1', name: '主力模型', efforts: ['low', 'medium', 'high'] },
    { id: 'm2', name: '备选二', efforts: ['low'] },
    { id: 'm3', name: '备选三', efforts: ['low'] },
    { id: 'm4', name: '备选四', efforts: ['low'] },
    { id: 'm5', name: '备选五', efforts: ['low'] },
    { id: 'm6', name: '扩展模型六', efforts: ['low'] },
  ];

  // 窄屏打开模型菜单：走底部抽屉（最高 70vh、不升全屏），桌面浮层 #lp-pkm/#lp-pkm2 保持隐藏
  h.task.openMenu('model');
  assert.equal(pkm.hidden, true, '窄屏下不显示桌面浮层 #lp-pkm');
  assert.equal(pkm2.hidden, true);
  assert.ok(h.task.PK.sheet && !h.task.PK.sheet.closed, '窄屏下应打开底部抽屉');
  assert.equal(h.task.PK.sheet.panelEl.style.getPropertyValue('--lp-sheet-max'), '70vh');
  assert.match(h.task.PK.sheet.bodyEl.innerHTML, /data-sub="eff"/);
  assert.doesNotMatch(h.task.PK.sheet.bodyEl.innerHTML, /lp-sheet-sub/);

  // 菜单抽屉为自适应高度：点一下标题栏（位移 0）和上拖都不应改成 55vh 固定高或全屏
  assert.equal(h.task.PK.sheet.detent, 'auto');
  h.task.PK.sheet.headEl.fire('pointerdown', { pointerId: 9, button: 0, clientY: 500, timeStamp: 1 });
  h.task.PK.sheet.headEl.fire('pointerup', { pointerId: 9, clientY: 500, timeStamp: 5 });
  assert.equal(h.task.PK.sheet.detent, 'auto', '自适应菜单抽屉点标题栏（位移 0）应保持 auto，不能撑成 55vh');
  h.task.PK.sheet.headEl.fire('pointerdown', { pointerId: 1, button: 0, clientY: 500, timeStamp: 10 });
  h.task.PK.sheet.headEl.fire('pointermove', { pointerId: 1, clientY: 360, timeStamp: 100 });
  h.task.PK.sheet.headEl.fire('pointerup', { pointerId: 1, clientY: 360, timeStamp: 120 });
  assert.equal(h.task.PK.sheet.detent, 'auto', '自适应菜单抽屉不允许上拖到全屏，应保持 auto');

  // 点「更多模型」行：原地展开扩展模型，再点「思考强度」原地切换到思考强度几档
  h.task.pickAct('pk-sub', 'more');
  assert.equal(pkm2.hidden, true);
  assert.match(h.task.PK.sheet.bodyEl.innerHTML, /class="lp-sheet-sub"[^>]*aria-label="更多模型"/);
  assert.match(h.task.PK.sheet.bodyEl.innerHTML, /扩展模型六/);

  h.task.pickAct('pk-sub', 'eff');
  assert.equal(pkm2.hidden, true);
  assert.match(h.task.PK.sheet.bodyEl.innerHTML, /class="lp-sheet-sub"[^>]*aria-label="思考强度"/);
  assert.match(h.task.PK.sheet.bodyEl.innerHTML, /data-lpt="pk-eff" data-v="high"/);

  // 选定一档后抽屉自动关闭，焦点回到触发按钮
  h.task.pickAct('pk-eff', 'high');
  assert.equal(h.task.PK.open, '');
  assert.equal(h.task.PK.sheet, null);
  assert.equal(h.ctx.document.activeElement, modelBtn);

  // 拉宽到桌面（1200px，非手机模式）：菜单恢复桌面浮层，不开底部抽屉
  h.ctx.innerWidth = 1200;
  h.docEl.clientWidth = 1200;
  h.mq.matches = false;
  h.phone.syncNarrow();
  h.task.openMenu('model');
  assert.equal(h.task.PK.sheet, null, '宽屏下不应开底部抽屉');
  assert.equal(pkm.hidden, false, '宽屏下应照旧弹出 #lp-pkm 浮层');
  assert.doesNotMatch(pkm.innerHTML, /lp-sheet-sub/);
});

test('P3 右滑批准滑轨：84% 不提交、86% 提交一次走原逻辑、进行中连滑不多发、失败回起点可再滑、竖向斜划让位滚动', async () => {
  const { deferred } = require('./helpers/loop-window.js');
  const calls = [];
  let pending = null;
  const h = phoneEnv({
    innerWidth: 390,
    mqMatches: true,
    ctx: {
      vps: async (url, opts) => {
        calls.push({ url, body: opts?.body });
        if (pending) return pending.promise;
        return { ok: true, status: 'applied' };
      },
    },
  });
  h.ctx.loadFlow = async () => {};

  // 用真实 ACTS['fl-do'] 测试右滑调用原处理逻辑（不另写请求）
  const job = { id: 'j1', title: '改文案', status: 'awaiting', executor: 'codex', mode: 'write', sha256: sha, patch, fileList: [{ path: 'a.txt', add: 1, del: 0 }] };
  h.task.FL.st = { jobs: [job], executors: [{ id: 'codex', name: 'Codex', installed: true }], verify: {}, localExec: false };
  h.task.FL.detail.j1 = job;
  h.task.T.mode = 'task';
  h.task.T.job = 'j1';

  // 滑轨宽 248px，滑块宽 44px，padding 4px → maxTravel = 200px（84% = 168px，86% = 172px）
  const mkSlide = (opts) => {
    const sl = h.phone.slider(opts);
    sl.clientWidth = 248;
    sl.offsetWidth = 248;
    const knob = sl.querySelector('.lp-slide-knob');
    knob.clientWidth = 44;
    knob.offsetWidth = 44;
    h.ctx.document.body.append(sl);
    return sl;
  };

  // 平时 document 不应常驻非被动 touchmove 监听
  assert.equal((h.events.touchmove || []).length, 0, '未拖动时不应常驻 document touchmove');

  let customCount = 0;
  const sl = mkSlide({
    label: '批准并合并',
    onConfirm: () => {
      customCount++;
      return h.ctx.ACTS['fl-do']({ dataset: { act: 'fl-do', a: 'approve', id: 'j1', sha256: sha } });
    },
  });
  assert.equal(sl.querySelector('.lp-slide-label').textContent, '右滑批准并合并 →');

  // 1) 拖到 84%（168 / 200）松手：滑块回起点，不提交，touchmove 拖动后自动摘除
  sl.fire('pointerdown', { pointerId: 1, button: 0, clientX: 10, clientY: 100 });
  assert.equal((h.events.touchmove || []).length, 1, '拖动期间应临时挂载 touchmove');
  sl.fire('pointermove', { pointerId: 1, clientX: 178, clientY: 102 });
  assert.equal(sl.dataset.progress, '84');
  sl.fire('pointerup', { pointerId: 1, clientX: 178, clientY: 102 });
  assert.equal((h.events.touchmove || []).length, 0, '拖动结束后应摘除 touchmove');
  assert.equal(customCount, 0, '拖到 84% 松手不应提交');
  assert.equal(calls.length, 0);
  assert.equal(sl.dataset.progress, '0', '没过阈值松手滑块应弹回起点');

  // 1b) pointercancel（即使已拖到 90%）：不提交、复位、移除 lp-sliding
  sl.fire('pointerdown', { pointerId: 11, button: 0, clientX: 10, clientY: 100 });
  sl.fire('pointermove', { pointerId: 11, clientX: 190, clientY: 100 });
  assert.equal(h.docEl.classList.contains('lp-sliding'), true);
  sl.fire('pointercancel', { pointerId: 11, clientX: 190, clientY: 100 });
  assert.equal(customCount, 0, 'pointercancel 不能提交');
  assert.equal(h.docEl.classList.contains('lp-sliding'), false);
  assert.equal(sl.dataset.progress, '0');
  assert.equal((h.events.touchmove || []).length, 0);

  // 1c) 鼠标拖动中途在窗外松开（pointermove 时 pointerType='mouse' 且 buttons===0）：按取消处理
  sl.fire('pointerdown', { pointerId: 12, button: 0, pointerType: 'mouse', buttons: 1, clientX: 10, clientY: 100 });
  sl.fire('pointermove', { pointerId: 12, pointerType: 'mouse', buttons: 1, clientX: 190, clientY: 100 });
  assert.equal(sl.dataset.progress, '90');
  sl.fire('pointermove', { pointerId: 12, pointerType: 'mouse', buttons: 0, clientX: 195, clientY: 100 });
  assert.equal(customCount, 0, '鼠标 move 时 buttons===0 应按取消处理');
  assert.equal(sl.dataset.progress, '0');
  assert.equal(h.docEl.classList.contains('lp-sliding'), false);

  // 1d) pointerdown 时已有进行中的拖动：先把旧的复位
  const slOther = mkSlide({ label: '批准', onConfirm: () => { customCount++; } });
  sl.fire('pointerdown', { pointerId: 13, button: 0, clientX: 10, clientY: 100 });
  sl.fire('pointermove', { pointerId: 13, clientX: 150, clientY: 100 });
  assert.equal(sl.dataset.progress, '70');
  slOther.fire('pointerdown', { pointerId: 14, button: 0, clientX: 10, clientY: 100 });
  assert.equal(sl.dataset.progress, '0', '新 pointerdown 应先把旧的进行中拖动复位');
  slOther.fire('pointerup', { pointerId: 14, clientX: 10, clientY: 100 });
  slOther.remove();

  // 1e) 拖动中途节点被重画替换（脱离文档）：Move / End 取消并去掉 lp-sliding，绝不提交；直接 commitSlide 也拒绝
  const slDetached = mkSlide({ label: '批准', onConfirm: () => { customCount++; } });
  slDetached.fire('pointerdown', { pointerId: 15, button: 0, clientX: 10, clientY: 100 });
  slDetached.fire('pointermove', { pointerId: 15, clientX: 190, clientY: 100 });
  assert.equal(slDetached.dataset.progress, '90');
  assert.equal(h.docEl.classList.contains('lp-sliding'), true);
  slDetached.remove(); // 模拟 8 秒轮询重画替换掉了旧节点
  (h.events.pointermove || []).slice().forEach((fn) => fn({ pointerId: 15, clientX: 195, clientY: 100, preventDefault() {} }));
  (h.events.pointerup || []).slice().forEach((fn) => fn({ pointerId: 15, clientX: 195, clientY: 100 }));
  assert.equal(customCount, 0, '拖动中节点脱离文档后松手绝不能提交');
  assert.equal(h.docEl.classList.contains('lp-sliding'), false, '脱离文档取消拖动后应去掉 lp-sliding');
  assert.equal((h.events.touchmove || []).length, 0);
  const resDetached = await h.phone.commitSlide(slDetached);
  assert.equal(resDetached, false, 'commitSlide 也应拒绝已脱离文档的节点');
  assert.equal(customCount, 0);

  // 2) 手指竖向斜划（dy=45 > dx=18）：当作滚页面，不锁定横向拖动、不提交
  sl.fire('pointerdown', { pointerId: 2, button: 0, clientX: 10, clientY: 100 });
  const vEv = sl.fire('pointermove', { pointerId: 2, clientX: 28, clientY: 145 });
  assert.equal(Boolean(vEv.defaultPrevented), false, '竖向为主斜划不应拦截页面滚动');
  assert.equal(h.docEl.classList.contains('lp-sliding'), false);
  sl.fire('pointermove', { pointerId: 2, clientX: 220, clientY: 160 });
  sl.fire('pointerup', { pointerId: 2, clientX: 220, clientY: 160 });
  assert.equal(customCount, 0, '已判定为竖滚后不再误触发滑动提交');

  // 3) 横向拖到 86%（172 / 200）松手：锁滚、提交一次、进入进行中（含 aria-label 同步）；期间连滑不再发第二次请求
  pending = deferred();
  sl.fire('pointerdown', { pointerId: 3, button: 0, clientX: 10, clientY: 100 });
  const hEv = sl.fire('pointermove', { pointerId: 3, clientX: 182, clientY: 104 });
  assert.equal(Boolean(hEv.defaultPrevented), true, '横向拖动时应阻止页面上下滚');
  assert.equal(h.docEl.classList.contains('lp-sliding'), true);
  assert.equal(sl.dataset.progress, '86');
  sl.fire('pointerup', { pointerId: 3, clientX: 182, clientY: 104 });
  assert.equal(h.docEl.classList.contains('lp-sliding'), false);
  assert.equal(sl.classList.contains('busy'), true, '提交过程中滑轨应进入进行中状态');
  assert.equal(sl.querySelector('.lp-slide-label').textContent, '正在提交…');
  assert.equal(sl.getAttribute('aria-label'), '正在提交…', '进入进行中时 aria-label 应同步更新');

  // 进行中再滑一次：不发第二次请求
  sl.fire('pointerdown', { pointerId: 4, button: 0, clientX: 10, clientY: 100 });
  sl.fire('pointermove', { pointerId: 4, clientX: 220, clientY: 100 });
  sl.fire('pointerup', { pointerId: 4, clientX: 220, clientY: 100 });
  await Promise.resolve();
  assert.equal(customCount, 1, '提交过程中连滑不能触发第二次');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/flow/action');
  assert.equal(calls[0].body.action, 'approve');
  assert.equal(calls[0].body.id, 'j1');

  // 4) 请求失败：滑块回到起点、aria-label 恢复、显示错误提示，可以再滑并成功
  pending.reject(new Error('网络断开'));
  await pending.promise.catch(() => { /* 测试主动触发拒绝 */ });
  await new Promise((r) => setImmediate(r));
  assert.equal(sl.classList.contains('busy'), false, '失败后应退出进行中状态');
  assert.equal(sl.dataset.progress, '0', '失败后滑块应回到起点');
  assert.equal(sl.querySelector('.lp-slide-label').textContent, '右滑批准并合并 →');
  assert.match(sl.getAttribute('aria-label'), /右滑批准并合并 →/);
  assert.ok(h.notices.some(([msg, tone]) => /网络断开/.test(msg) && tone === 'err'), '失败应照旧提示错误');

  // 失败后再次滑到 90%：可以再次提交并成功
  pending = null;
  sl.fire('pointerdown', { pointerId: 5, button: 0, clientX: 10, clientY: 100 });
  sl.fire('pointermove', { pointerId: 5, clientX: 190, clientY: 100 });
  sl.fire('pointerup', { pointerId: 5, clientX: 190, clientY: 100 });
  await new Promise((r) => setImmediate(r));
  assert.equal(customCount, 2);
  assert.equal(calls.length, 2);

  // 5) slideHtml 产出的节点走 document 委托路径完整拖动（不经 slider() 绑定）：
  //    经 runSlideAction 代理后 fl-do 的 action/id/sha256 原样进请求体，ACT_FROM 来源位置同步更新，且失败后操作坞重画不卡「正在提交…」
  const actFrom = { w: '旧位置', t: 0 };
  h.ctx.ACT_FROM = actFrom;
  h.ctx.actWhere = (el) => (el?.closest?.('#fl-needs') ? '需要你处理' : '单子页');
  const needsWrap = h.ctx.document.createElement('div');
  needsWrap.id = 'fl-needs';
  h.ctx.document.body.append(needsWrap);
  const delegatedHtml = h.phone.slideHtml({ label: '批准并合并', act: 'fl-do', a: 'approve', id: 'j1', sha256: sha });
  const delegatedEl = parseSlideHtml(h, delegatedHtml);
  needsWrap.append(delegatedEl);

  pending = deferred();
  delegatedEl.fire('pointerdown', { pointerId: 20, button: 0, clientX: 10, clientY: 100 });
  delegatedEl.fire('pointermove', { pointerId: 20, clientX: 182, clientY: 100 });
  assert.equal(delegatedEl.dataset.progress, '86');
  delegatedEl.fire('pointerup', { pointerId: 20, clientX: 182, clientY: 100 });
  await Promise.resolve();
  assert.equal(calls.length, 3, 'slideHtml 节点经 document 委托拖动过 85% 应触发提交');
  assert.equal(calls[2].url, '/flow/action');
  assert.equal(calls[2].body.action, 'approve', '经 runSlideAction 代理后 action 应原样进请求体');
  assert.equal(calls[2].body.id, 'j1', '经 runSlideAction 代理后单号应原样进请求体');
  assert.equal(calls[2].body.sha256, sha, '经 runSlideAction 代理后 sha256 应原样进请求体');
  assert.equal(actFrom.w, '需要你处理', '滑轨提交应通过 actWhere(el) 更新 ACT_FROM.w');
  assert.ok(actFrom.t > 0, '滑轨提交应更新 ACT_FROM.t');

  // 提交期间轮询重画操作坞成「正在提交…」，失败后 finally 必须重画操作坞以免卡在「正在提交…」
  h.phone.syncDock();
  const dock = h.elements.get('lp-thumb-dock');
  assert.match(dock.innerHTML, /正在提交…/, '提交期间重画操作坞应显示进行中');
  pending.reject(new Error('服务繁忙'));
  await pending.promise.catch(() => {});
  await new Promise((r) => setImmediate(r));
  assert.doesNotMatch(dock.innerHTML, /正在提交…/, '提交失败后应重画操作坞，不能卡在「正在提交…」');
  assert.match(dock.innerHTML, /右滑批准 →/);
});

test('P3 键盘 / 读屏两步确认（3 秒超时重置）与窄屏「恢复原样」右滑走原 restoreJob', async () => {
  const calls = [];
  const h = phoneEnv({
    innerWidth: 390,
    mqMatches: true,
    ctx: {
      ask: async () => true,
      vps: async (url, opts) => { calls.push({ url, body: opts?.body }); return { ok: true }; },
    },
  });
  h.ctx.loadFlow = async () => {};

  let hits = 0;
  const sl = h.phone.slider({ label: '批准', onConfirm: () => { hits++; } });
  h.ctx.document.body.append(sl);
  assert.equal(sl.getAttribute('tabindex'), '0');
  assert.equal(sl.getAttribute('role'), 'button');

  // 普通触屏/鼠标单击（含旧内核没有 pointerType、仅 detail: 1 的轻点）：两次都不提交也不进入第二步
  sl.fire('click', { detail: 1, pointerType: 'touch' });
  sl.fire('click', { detail: 1 });
  sl.fire('click', { detail: 1 });
  assert.equal(hits, 0, '旧内核无 pointerType 的普通轻点不能进入确认或提交');
  assert.equal(sl.classList.contains('armed'), false);

  // 按一次回车：变成「再按一次确认」，aria-label 同步变化，挂 3000ms 超时定时器，不提交
  h.timers.clear();
  sl.fire('keydown', { key: 'Enter', repeat: false });
  assert.equal(hits, 0);
  assert.equal(sl.classList.contains('armed'), true);
  assert.equal(sl.querySelector('.lp-slide-label').textContent, '再按一次确认');
  assert.equal(sl.querySelector('.lp-slide-live').textContent, '再按一次确认');
  assert.equal(sl.getAttribute('aria-label'), '再按一次确认', '进入第二步时 aria-label 应同步改成「再按一次确认」');
  const armTimer = [...h.timers.values()].at(-1);
  assert.equal(armTimer.ms, 3000, '两步确认超时应为 3 秒');

  // 长按回车（自动重复 repeat: true）：阻止默认行为但绝不算第二次确认、不提交
  const repEv = sl.fire('keydown', { key: 'Enter', repeat: true });
  assert.equal(repEv.defaultPrevented, true);
  assert.equal(hits, 0, '长按回车的自动重复 keydown 不能提交');
  assert.equal(sl.classList.contains('armed'), true);

  // 3 秒超时：自动变回原文字和原 aria-label，再按一次只重新进入第一步
  armTimer.fn();
  assert.equal(sl.classList.contains('armed'), false);
  assert.equal(sl.querySelector('.lp-slide-label').textContent, '右滑批准 →');
  assert.match(sl.getAttribute('aria-label'), /右滑批准 →/);

  // 3 秒内按两次空格（长按 repeat 仍被忽略，松手再按才提交）
  sl.fire('keydown', { key: ' ', repeat: false });
  sl.fire('keydown', { key: ' ', repeat: true });
  assert.equal(hits, 0, '长按空格不能提交');
  assert.equal(sl.classList.contains('armed'), true);
  sl.fire('keydown', { key: ' ', repeat: false });
  await new Promise((r) => setImmediate(r));
  assert.equal(hits, 1, '3 秒内再按一次应提交一次');

  // 读屏「激活」（detail === 0）：同样两步确认
  sl.fire('click', { detail: 0, pointerType: '' });
  assert.equal(hits, 1);
  assert.equal(sl.classList.contains('armed'), true);
  sl.fire('click', { detail: 0, pointerType: '' });
  await new Promise((r) => setImmediate(r));
  assert.equal(hits, 2);

  // 「恢复原样」：窄屏走滑轨，放行时调用原 restoreJob()；宽屏仍是按钮
  const job = { id: 'jv1', title: '加字幕', status: 'done', executor: 'codex', mode: 'write', sha256: sha, outputs: [{ path: 'out.mp4', size: 100 }] };
  h.task.FL.st = { jobs: [job], executors: [], verify: {}, localExec: false };
  h.task.FL.detail.jv1 = job;
  h.task.T.mode = 'task';
  h.task.T.job = 'jv1';
  const colNarrow = h.task.colHtml('jv1', job, job);
  assert.match(colNarrow, /data-lp-slide="1"[^>]*data-slide-act="lpt:restore"/);
  assert.match(colNarrow, /右滑恢复原样 →/);
  assert.doesNotMatch(colNarrow, /data-lpt="restore"/);

  // 通过滑轨提交 restore：走原 restoreJob → vps('/flow/action', { action: 'restore' })
  const restoreEl = h.ctx.document.createElement('div');
  restoreEl.dataset.slideAct = 'lpt:restore';
  restoreEl.dataset.slideId = 'jv1';
  restoreEl.dataset.slideKey = 'lpt:restore:jv1';
  h.ctx.document.body.append(restoreEl);
  await h.phone.commitSlide(restoreEl);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/flow/action');
  assert.equal(calls[0].body.action, 'restore');
  assert.equal(calls[0].body.id, 'jv1');

  // 宽屏恢复按钮保持原样
  h.ctx.innerWidth = 1200;
  h.mq.matches = false;
  h.phone.syncNarrow();
  const colWide = h.task.colHtml('jv1', job, job);
  assert.match(colWide, /data-lpt="restore"[^>]*>不满意，恢复原样</);
  assert.doesNotMatch(colWide, /data-lp-slide="1"/);
});

test('P4 首屏卡片一点换滑轨并可收回、详情不重复内联批准、flow.js 走滑轨、窄屏零一点即批入口审计', async () => {
  const calls = [];
  const h = phoneEnv({
    innerWidth: 390,
    mqMatches: true,
    ctx: {
      ask: async () => true,
      vps: async (url, opts) => {
        calls.push({ url, body: opts?.body });
        if (url.startsWith('/flow/job?id=')) return { id: 'j1', title: '测试单', sha256: sha, risk: [] };
        return { ok: true, status: 'applied' };
      },
    },
  });
  h.ctx.fwLoad = async () => {};
  h.ctx.loadFlow = async () => {};
  const homeEl = h.add('lp-pg');
  const jobWait = { id: 'j1', title: '待批单', status: 'awaiting', executor: 'codex', mode: 'write', git: true, files: 1, sha256: sha, patch, fileList: [{ path: 'a.txt', add: 1, del: 0 }] };
  const jobImpact = { id: 'j2', title: '影响面单', status: 'awaiting-impact', executor: 'codex', mode: 'write', impact: { text: '改 a.txt' }, impactSha256: sha };
  const jobSens = { id: 'j3', title: '敏感目录单', status: 'awaiting-start', executor: 'codex', mode: 'write', sensitiveToolsBlock: { plugins: ['p1'] } };
  const jobOut = { id: 'j4', title: '视频单', status: 'done', executor: 'codex', mode: 'write', sha256: sha, outputs: [{ path: 'a.mp4', size: 100 }] };
  h.task.FL.st = { jobs: [jobWait, jobImpact, jobSens, jobOut], executors: [{ id: 'codex', name: 'Codex', installed: true }], verify: {}, localExec: false };
  h.task.FL.detail = { j1: jobWait, j2: jobImpact, j3: jobSens, j4: jobOut };
  const FW = h.run('FW');
  FW.s = {
    needs: [
      { kind: 'approve', id: 'j1', title: '待批单', why: '等你确认' },
      { kind: 'pipe', id: 'p1', job: 'j1', wait: 'approve', title: '流水线待批', why: '等你确认' },
    ],
  };

  // 1) 首屏卡片：点「批准」原地换成滑轨，不直接发请求；点别处收回；滑过 85% 走原 ACTS['nd-approve']
  h.phone.openHome();
  const initialHome = homeEl.innerHTML;
  assert.match(initialHome, /data-lpp="card-approve" data-id="j1"/);
  assert.doesNotMatch(initialHome, /data-act="nd-approve"/);

  const cardBtn = { dataset: { lpp: 'card-approve', id: 'j1' }, closest: (s) => (s === '[data-lpp]' ? cardBtn : null) };
  (h.events.click || []).forEach((fn) => fn({ target: cardBtn, stopPropagation() {} }));
  assert.equal(calls.length, 0, '首屏卡片点一下「批准」不能直接发请求');
  assert.equal(h.phone.ST.cardSlideId, 'j1');
  const expandedHome = homeEl.innerHTML;
  assert.match(expandedHome, /data-slide-open="1"/);
  assert.match(expandedHome, /data-lp-slide="1"[^>]*data-slide-act="nd-approve" data-slide-id="j1"/);

  // 点卡片外面：pointerdown 不提前重画（不吞点击），到 click 阶段再收回滑轨
  (h.events.pointerdown || []).forEach((fn) => fn({ target: { closest: () => null } }));
  assert.equal(h.phone.ST.cardSlideId, 'j1', 'pointerdown 不应提前重画吞掉点击');
  (h.events.click || []).forEach((fn) => fn({ target: { closest: () => null } }));
  assert.equal(h.phone.ST.cardSlideId, '');
  assert.doesNotMatch(homeEl.innerHTML, /data-slide-open="1"/);

  // 展开后走滑轨提交：调用原 ACTS['nd-approve']
  (h.events.click || []).forEach((fn) => fn({ target: cardBtn, stopPropagation() {} }));
  const ndSlide = h.ctx.document.createElement('div');
  ndSlide.dataset.slideAct = 'nd-approve';
  ndSlide.dataset.slideId = 'j1';
  ndSlide.dataset.slideKey = 'nd-approve:j1';
  h.ctx.document.body.append(ndSlide);
  await h.phone.commitSlide(ndSlide);
  assert.ok(calls.some((c) => c.url === '/flow/action' && c.body?.action === 'approve' && c.body?.id === 'j1'), '首屏滑轨应通过原 nd-approve 发出批准请求');

  // 2) 窄屏全面审计：首屏、拇指操作坞、任务详情（含各待批状态与输出恢复）、flow.js 详情与待处理列表
  //    都不允许出现任何「点一下就发出批准/恢复请求」的入口
  const surfaces = [
    ['首屏卡片（收起态）', h.phone.homeHtml()],
    ['拇指坞 awaiting', h.phone.dockHtmlFor('j1', jobWait, jobWait)],
    ['拇指坞 awaiting-impact', h.phone.dockHtmlFor('j2', jobImpact, jobImpact)],
    ['拇指坞 awaiting-start', h.phone.dockHtmlFor('j3', jobSens, jobSens)],
    ['任务详情 awaiting', h.task.colHtml('j1', jobWait, jobWait)],
    ['任务详情 awaiting-impact', h.task.colHtml('j2', jobImpact, jobImpact)],
    ['任务详情 awaiting-start', h.task.colHtml('j3', jobSens, jobSens)],
    ['任务详情 输出恢复', h.task.colHtml('j4', jobOut, jobOut)],
    ['flow.js 详情 awaiting', h.ctx.flDetailHtml('j1')],
    ['flow.js 详情 awaiting-impact', h.ctx.flDetailHtml('j2')],
    ['flow.js 详情 awaiting-start', h.ctx.flDetailHtml('j3')],
    ['flow.js 待处理 approve', h.ctx.needItem(FW.s.needs[0], true)],
    ['flow.js 待处理 pipe approve', h.ctx.needItem(FW.s.needs[1], true)],
  ];
  const ONE_CLICK_APPROVE_RE = /data-act="nd-approve"|data-act="fl-appc"|data-act="fl-do"[^>]*data-a="(?:approve|impact-approve|allow-sensitive-tools)"|data-lpt="restore"/;
  for (const [name, html] of surfaces) {
    assert.doesNotMatch(html, ONE_CLICK_APPROVE_RE, `窄屏「${name}」不得存在点一下就批准/恢复的入口`);
  }
  // 确认 flow.js 窄屏里确实换成了滑轨，文案跟着原按钮走
  assert.match(h.ctx.flDetailHtml('j1'), /右滑批准并合并 →/);
  assert.match(h.ctx.flDetailHtml('j1'), /右滑合并并提交 →/);
  assert.match(h.ctx.flDetailHtml('j2'), /右滑同意，开始改 →/);
  assert.match(h.ctx.flDetailHtml('j3'), /右滑这次允许带个人仓库的插件 →/);
  assert.match(h.ctx.needItem(FW.s.needs[0], true), /右滑批准 →/);
  assert.match(h.ctx.needItem(FW.s.needs[1], true), /右滑批准改动 →/);

  // 3) 跨 760px 时重画单子页：窄屏切宽屏自动恢复普通按钮，宽屏切窄屏自动收起内联一键批准
  for (const id of ['lp-tabs', 'lp-wf', 'lp-col', 'lp-carry', 'lp-hint', 'lp-ws', 'lp-input']) h.add(id);
  h.task.T.mode = 'task';
  h.task.T.job = 'j1';
  h.task.paint();
  assert.doesNotMatch(h.elements.get('lp-col').innerHTML, /data-act="fl-do" data-a="approve"/);

  h.ctx.innerWidth = 1200;
  h.mq.matches = false;
  h.phone.syncNarrow();
  assert.match(h.elements.get('lp-col').innerHTML, /data-act="fl-do" data-a="approve"/, '跨 760px 拉宽后应自动重画单子页恢复普通按钮');
  assert.match(h.ctx.flDetailHtml('j1'), /data-act="fl-do" data-a="approve"/);
  assert.match(h.ctx.needItem(FW.s.needs[0], true), /data-act="nd-approve"/);
  assert.doesNotMatch(h.ctx.flDetailHtml('j1'), /data-lp-slide="1"/);

  h.ctx.innerWidth = 390;
  h.mq.matches = true;
  h.phone.syncNarrow();
  assert.doesNotMatch(h.elements.get('lp-col').innerHTML, /data-act="fl-do" data-a="approve"/, '跨 760px 缩窄后应自动重画单子页隐藏内联一键批准');
});

test('终审补：只点一下滑轨不提交，但提示「请向右滑到底」并轻晃；整块被隐藏的滑轨不提交', async () => {
  const h = phoneEnv({ innerWidth: 390, mqMatches: true, ctx: { vps: async () => ({ ok: true }) } });
  let n = 0;
  const mk = () => {
    const sl = h.phone.slider({ label: '批准', onConfirm: () => { n++; } });
    sl.clientWidth = 248; sl.offsetWidth = 248;
    const knob = sl.querySelector('.lp-slide-knob');
    knob.clientWidth = 44; knob.offsetWidth = 44;
    knob.animate = (frames, opts) => { shakes.push([frames.length, opts.duration]); };
    return sl;
  };
  const shakes = [];
  // 假环境的 matchMedia 对什么都说「是」（为了进窄屏）；这里要让「减弱动效」是关着的
  const mm = h.ctx.matchMedia;
  h.ctx.matchMedia = q => (/reduced-motion/.test(q) ? { matches: false } : mm(q));
  const sl = mk();
  h.ctx.document.body.append(sl);
  sl.fire('pointerdown', { pointerId: 1, button: 0, clientX: 10, clientY: 100 });
  sl.fire('pointerup', { pointerId: 1, clientX: 10, clientY: 100 });
  assert.equal(n, 0, '轻点不提交');
  assert.equal(sl.querySelector('.lp-slide-live').textContent, '请向右滑到底');
  assert.deepEqual(shakes, [[4, 400]], '滑块轻晃一下');
  // 滑了但没到头：弹回去就够了，不再多一句提示
  sl.fire('pointerdown', { pointerId: 2, button: 0, clientX: 10, clientY: 100 });
  sl.fire('pointermove', { pointerId: 2, clientX: 110, clientY: 101 });
  sl.fire('pointerup', { pointerId: 2, clientX: 110, clientY: 101 });
  assert.equal(n, 0);
  assert.equal(shakes.length, 1);
  assert.equal(sl.querySelector('.lp-slide-live').textContent, '');

  // 操作坞清空时只是整块 hidden，滑轨节点还在文档里
  const hid = mk();
  h.ctx.document.body.append(hid);
  const real = hid.closest.bind(hid);
  hid.closest = sel => (sel === '[hidden]' ? h.ctx.document.body : real(sel));
  assert.equal(await h.phone.commitSlide(hid), false);
  assert.equal(n, 0, '看不见的滑轨不提交');
  hid.closest = real;
  await h.phone.commitSlide(hid);
  assert.equal(n, 1, '重新显示后照常提交');
});

test('真手机上首屏给「开启提醒」留位置并在每次画完后接回按钮；电脑拖窄时没有这一块', () => {
  const h = phoneEnv({ innerWidth: 390, mqMatches: true });
  assert.doesNotMatch(h.phone.homeHtml(), /lp-ph-push/);
  h.ctx.LoopPush = { attach() { return true; } };
  assert.match(h.phone.homeHtml(), /<div class="lp-ph-push" id="lp-ph-push"><\/div>\s*<\/div>/);
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '../../local/public/loop/loop-phone.js'), 'utf8');
  assert.match(src, /setHtml\(el, homeHtml\(\)\);[\s\S]{0,160}window\.LoopPush\?\.attach\?\.\(el\.querySelector\?\.\('#lp-ph-push'\)\)/);
});

test('手机上不出 Code 首开 3 步条：本机检测接口不对手机开放，显示了只会一直「没检测到结果，重试」（12-14 真机）', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '../../local/public/loop/loop-code.js'), 'utf8');
  const body = src.slice(src.indexOf('function obBar()'), src.indexOf('function paintPad()'));
  const guard = body.indexOf("window.LoopPhone.can('GET', '/api/local-node')) return '';");
  assert.ok(guard > 0, '3 步条开头要按 LoopPhone.can 判断');
  assert.ok(guard < body.indexOf('nodeApi()'), '要在调本机检测之前就返回');
  // 手机不放行本机检测接口，所以上面的判断在真手机上一定成立
  assert.ok(!['view', 'act'].includes(require('../../remote/phone-tiers.js')['GET /api/local-node']));
});

test('M2 G 拇指操作坞（Code 部分）：输入态芯片横滑、无文件不出 @文件、待批卡允许一次/拒绝与 phoneBlock 只留拒绝、离开消失', () => {
  const denied = new Set();
  const calls = [];
  const h = phoneEnv({
    innerWidth: 390,
    mqMatches: true,
    dataPhone: true,
    ctx: {
      LoopPhone: {
        can(m, p, a) {
          const k = `${m} ${p}${a ? '#' + a : ''}`;
          return !denied.has(k);
        },
      },
    },
  });
  h.task.T.mode = 'code';
  let state = {
    inChat: true,
    sess: { id: 'cs123456', running: true },
    pendingApproval: null,
    running: true,
    canInput: true,
    files: [],
  };
  h.ctx.lpCode = {
    dockState: () => state,
    decideApproval: (id, aid, dec) => calls.push(['approve', id, aid, dec]),
    stop: () => calls.push(['stop']),
  };

  // 1) 未聚焦输入且无待批卡：坞隐藏
  h.phone.syncDock();
  const dock = h.elements.get('lp-thumb-dock');
  assert.equal(dock.hidden, true);
  assert.equal(h.docEl.classList.contains('lp-has-dock'), false);

  // 2) 聚焦 #cm-input，手机上会话里没有出现过文件：不出 @文件，只出 /模板 和 停下
  const cmInput = h.add('cm-input', { tagName: 'TEXTAREA', readOnly: false, disabled: false });
  cmInput.focus();
  h.events.focusin.forEach((fn) => fn({ target: cmInput }));
  assert.equal(dock.hidden, false);
  assert.equal(dock.dataset.dockMode, 'code-input');
  assert.equal(h.docEl.classList.contains('lp-has-dock'), true);
  assert.doesNotMatch(dock.innerHTML, /@文件/, '手机上会话无文件时不应出 @文件 芯片');
  assert.match(dock.innerHTML, /data-cm-ins="\/"[^>]*>\/模板</);
  assert.match(dock.innerHTML, /data-lpp="code-chip-stop"[^>]*>停下</);

  // 点「停下」调用 lpCode.stop()
  const stopBtn = { dataset: { lpp: 'code-chip-stop' }, closest: (s) => (s === '[data-lpp]' ? stopBtn : null) };
  (h.events.click || []).forEach((fn) => fn({ target: stopBtn, stopPropagation() {} }));
  assert.deepEqual(calls[0], ['stop']);

  // 3) 会话出现过文件后：出现 @文件 芯片；stop 不可用时隐藏「停下」
  state.files = ['src/app.js'];
  denied.add('POST /flow/code/session#stop');
  h.phone.syncDock();
  assert.match(dock.innerHTML, /data-cm-ins="@"[^>]*>@文件</);
  assert.doesNotMatch(dock.innerHTML, /code-chip-stop/);

  // 4) 失焦后且无待批卡：坞消失
  h.ctx.document.activeElement = null;
  h.events.focusout.forEach((fn) => fn({ target: cmInput }));
  const focusTimer = [...h.timers.values()].at(-1);
  focusTimer.fn();
  assert.equal(dock.hidden, true);
  assert.equal(h.docEl.classList.contains('lp-has-dock'), false);

  // 5) 有普通待批权限卡：固定「允许一次」「拒绝」两个大按钮
  state.pendingApproval = { aid: 'ap1', title: '运行测试' };
  h.phone.syncDock();
  assert.equal(dock.hidden, false);
  assert.equal(dock.dataset.dockMode, 'code-approve');
  assert.match(dock.innerHTML, /data-lpp="code-approve"[^>]*data-v="allow">允许一次</);
  assert.match(dock.innerHTML, /data-lpp="code-approve"[^>]*data-v="reject">拒绝</);

  const allowBtn = { dataset: { lpp: 'code-approve', id: 'cs123456', request: 'ap1', v: 'allow' }, closest: (s) => (s === '[data-lpp]' ? allowBtn : null) };
  // 坞刚顶上来时那一下多半是冲着输入框去的：不算数
  (h.events.click || []).forEach((fn) => fn({ target: allowBtn, stopPropagation() {} }));
  assert.equal(calls.length, 1, '坞刚出现 600ms 内的点击不应放行');
  h.advanceNow(700);
  h.phone.syncDock();
  (h.events.click || []).forEach((fn) => fn({ target: allowBtn, stopPropagation() {} }));
  assert.deepEqual(calls[1], ['approve', 'cs123456', 'ap1', 'allow']);
  // 同一张卡重画内容不变：不重新计时
  h.phone.syncDock();
  (h.events.click || []).forEach((fn) => fn({ target: allowBtn, stopPropagation() {} }));
  assert.equal(calls.length, 3, '内容没变的重画不应再拦点击');
  calls.pop();

  // 6) 带 phoneBlock 的权限卡：只有「拒绝」和「到电脑上处理：<原因>」，不出「允许一次」
  state.pendingApproval = { aid: 'ap2', title: '删除目录', phoneBlock: '涉及高危删除命令' };
  h.phone.syncDock();
  assert.match(dock.innerHTML, /到电脑上处理：涉及高危删除命令/);
  assert.match(dock.innerHTML, /data-v="reject">拒绝</);
  assert.doesNotMatch(dock.innerHTML, /允许一次|data-v="allow"/);

  // 7) can('POST', '/flow/code/session', 'approve') 返回否：不出任何审批按钮
  denied.add('POST /flow/code/session#approve');
  h.phone.syncDock();
  assert.match(dock.innerHTML, /这一步要到电脑上做/);
  assert.doesNotMatch(dock.innerHTML, /data-lpp="code-approve"/);

  // 8) 电脑窄窗口（无 LoopPhone 且无 data-phone）：即使卡片带 phoneBlock，坞仍出「允许一次」「拒绝」
  const pcNarrow = phoneEnv({ innerWidth: 390, mqMatches: true, dataPhone: false });
  pcNarrow.task.T.mode = 'code';
  pcNarrow.ctx.lpCode = {
    dockState: () => ({
      inChat: true,
      sess: { id: 'cs123456', running: false },
      pendingApproval: { aid: 'ap-pc', title: '删除目录', phoneBlock: '涉及高危删除命令' },
      running: false,
      canInput: true,
      files: [],
    }),
  };
  pcNarrow.phone.syncDock();
  const pcDock = pcNarrow.elements.get('lp-thumb-dock');
  assert.equal(pcDock.hidden, false);
  assert.match(pcDock.innerHTML, /data-v="allow">允许一次</, '电脑窄窗口带 phoneBlock 卡片坞仍应有允许一次');
  assert.match(pcDock.innerHTML, /data-v="reject">拒绝</);
  assert.doesNotMatch(pcDock.innerHTML, /到电脑上处理：/);

  // 9) 退回列表屏（inChat = false）或拉宽屏幕：坞消失
  denied.delete('POST /flow/code/session#approve');
  state.inChat = false;
  h.phone.syncDock();
  assert.equal(dock.hidden, true);
  state.inChat = true;
  h.ctx.innerWidth = 1200;
  h.mq.matches = false;
  delete h.docEl.dataset.phone;
  h.phone.syncNarrow();
  assert.equal(dock.hidden, true);
  assert.equal(h.docEl.classList.contains('lp-has-dock'), false);
});

test('M2 G 窄屏样式与按钮差异感：+ / @ / / 三键样式各异、不隐藏 +、[hidden] 覆盖 .lp-send、全部选择器逐条限定在 html.lp-narrow 下', () => {
  const css = source('loop/loop-phone.css');
  const plusMatch = css.match(/html\.lp-narrow \.lp-bar \.lp-chip\.lp-plus\s*\{([^}]*)\}/);
  const atMatch = css.match(/html\.lp-narrow \.lp-bar \.lp-cm-btn\[data-cm-ins="\\40"\]\s*\{([^}]*)\}/);
  const slashMatch = css.match(/html\.lp-narrow \.lp-bar \.lp-cm-btn\[data-cm-ins="\/"\]\s*\{([^}]*)\}/);
  assert.ok(plusMatch && atMatch && slashMatch, '+ / @ / / 三个按钮应有各自独立的窄屏样式规则');
  assert.notEqual(plusMatch[1].trim(), atMatch[1].trim(), '+ 与 @ 样式应有差异感');
  assert.notEqual(atMatch[1].trim(), slashMatch[1].trim(), '@ 与 / 样式应有差异感');
  assert.notEqual(plusMatch[1].trim(), slashMatch[1].trim(), '+ 与 / 样式应有差异感');
  assert.doesNotMatch(css, /\[data-cm="attach"\][^}]*display:\s*none/, '手机上不应整颗隐藏 + 按钮');
  assert.match(css, /html\.lp-narrow \[hidden\]\s*\{\s*display:\s*none !important;/, '窄屏应补 [hidden]{display:none !important} 压过 .lp-send{display:grid}');
  assert.match(css, /html\.lp-narrow \.cm\[data-narrow-view="list"\] \.cm-main\s*\{\s*display:\s*none;/);
  assert.match(css, /html\.lp-narrow #cm-request:not\(:empty\)\s*\{[^}]*position:\s*sticky;[^}]*bottom:\s*0;/);
  assert.match(css, /html\.lp-narrow \.cm-plan\[data-ready="1"\]\s*\{[^}]*position:\s*sticky;[^}]*bottom:\s*0;/);

  // 逐条解析 loop-phone.css 所有选择器（含 @media / @supports 内部），确保每一条都限定在 html.lp-narrow 下
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const splitSels = (head) => {
    const out = [];
    let cur = '', p = 0, b = 0;
    for (const ch of head) {
      if (ch === '(') p++;
      else if (ch === ')') p = Math.max(0, p - 1);
      else if (ch === '[') b++;
      else if (ch === ']') b = Math.max(0, b - 1);
      if (ch === ',' && p === 0 && b === 0) {
        if (cur.trim()) out.push(cur.trim());
        cur = '';
      } else cur += ch;
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
  };
  const collectSelectors = (str) => {
    let buf = '';
    const sels = [];
    for (let idx = 0; idx < str.length; idx++) {
      const ch = str[idx];
      if (ch === '{') {
        const head = buf.trim();
        buf = '';
        let d = 1, j = idx + 1;
        while (j < str.length && d > 0) {
          if (str[j] === '{') d++;
          else if (str[j] === '}') d--;
          j++;
        }
        if (/^@(media|supports|layer|container)\b/.test(head)) sels.push(...collectSelectors(str.slice(idx + 1, j - 1)));
        else if (!head.startsWith('@keyframes')) sels.push(...splitSels(head));
        idx = j - 1;
      } else if (ch === ';') {
        buf = '';
      } else {
        buf += ch;
      }
    }
    return sels;
  };
  const allSelectors = collectSelectors(clean);
  assert.ok(allSelectors.length > 300, '应解析出全部窄屏样式选择器');
  const escaped = allSelectors.filter((sel) => !/^html\.lp-narrow(?![a-zA-Z0-9_-])/.test(sel));
  assert.deepEqual(escaped, [], 'loop-phone.css 中所有选择器必须逐条限定在 html.lp-narrow 下');
});

test('M2 补修 I 坞上拒绝仍一下就拒、聚焦拒绝理由输入框时审批坞收起、新增窄屏样式与 44px 触控高度到位', () => {
  const calls = [];
  const h = phoneEnv({
    innerWidth: 390,
    mqMatches: true,
    dataPhone: true,
    ctx: { LoopPhone: { can: () => true } },
  });
  h.task.T.mode = 'code';
  const state = {
    inChat: true,
    sess: { id: 'cs123456', running: false },
    pendingApproval: { aid: 'ap-fast', title: '运行命令', command: 'npm test' },
    running: false,
    canInput: true,
    files: [],
  };
  h.ctx.lpCode = {
    dockState: () => state,
    decideApproval: (id, aid, dec) => calls.push([id, aid, dec]),
  };

  h.phone.syncDock();
  const dock = h.elements.get('lp-thumb-dock');
  assert.equal(dock.hidden, false);
  assert.equal(dock.dataset.dockMode, 'code-approve');
  assert.doesNotMatch(dock.innerHTML, /说明原因|cm-rej-reason/, '坞上不塞输入框，拒绝仍是一下就拒');
  const rejBtn = { dataset: { lpp: 'code-approve', id: 'cs123456', request: 'ap-fast', v: 'reject' }, closest: (s) => (s === '[data-lpp]' ? rejBtn : null) };
  h.advanceNow(700); // 过了坞刚出现的防误触时段
  (h.events.click || []).forEach((fn) => fn({ target: rejBtn, stopPropagation() {} }));
  assert.deepEqual(calls, [['cs123456', 'ap-fast', 'reject']], '坞上点拒绝应一下直发 reject');

  // 在卡片的拒绝原因输入框里打字时，审批坞收起且不切到主输入芯片坞
  const rejInput = h.add('cm-rej-reason', { tagName: 'INPUT', type: 'text', readOnly: false, disabled: false });
  rejInput.focus();
  h.events.focusin.forEach((fn) => fn({ target: rejInput }));
  assert.equal(h.docEl.classList.contains('lp-input-focus'), true);
  assert.equal(dock.dataset.dockMode, 'code-approve', '聚焦拒绝理由输入框时不切为 code-input，由 lp-input-focus 隐藏审批坞');

  // 新增窄屏样式：发送中气泡、文件夹不可用、拒绝原因输入、模型返回按钮均存在且按钮 ≥ 44px
  const css = source('loop/loop-phone.css');
  assert.match(css, /html\.lp-narrow \.cm-sending\s*\{/);
  assert.match(css, /html\.lp-narrow \.cm-tip-warn\s*\{/);
  assert.match(css, /html\.lp-narrow #cm-pkm \.lp-mi\[data-dir-blocked="1"\]\s*\{/);
  assert.match(css, /html\.lp-narrow \.cm-rej-why-btn\s*\{[^}]*min-height:\s*44px;/);
  assert.match(css, /html\.lp-narrow \.cm-rej-input\s*\{[^}]*min-height:\s*44px;/);
  assert.match(css, /html\.lp-narrow \.cm-mback\s*\{[^}]*min-height:\s*44px;/);
  assert.match(css, /html\.lp-narrow \.cm-toast-go-btn\s*\{[^}]*min-height:\s*44px;/);
  // 顶栏快捷按钮和任务页签也要够拇指点（原来 36px）
  assert.match(css, /html\.lp-narrow \.lp-ph-hbtn\s*\{[^}]*min-height:\s*44px;/);
  assert.match(css, /html\.lp-narrow \.lp-tab\s*\{[^}]*height:\s*44px;/);
  assert.match(css, /html\.lp-narrow \.lp-tab button\s*\{[^}]*height:\s*44px;/);
});

const ticks = async (n = 20) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

test('E13 首屏右滑批准：确认框留着，只问一句人话和要改什么、不出指纹；确认前滑轨显示「等你确认…」，点了确定才「正在提交…」；电脑上点按钮照旧', async () => {
  const asks = [];
  const calls = [];
  let answer, release;
  const h = phoneEnv({
    innerWidth: 390,
    mqMatches: true,
    ctx: {
      ask: (title, opts) => new Promise((resolve) => { asks.push({ title, opts }); answer = resolve; }),
      vps: async (url, opts) => {
        calls.push({ url, body: opts?.body });
        if (url.startsWith('/flow/job?id=')) return { id: 'j1', title: '改排版', sha256: sha, risk: [], project: 'notes', fileList: [{ path: 'a.txt' }, { path: 'b.txt' }] };
        await new Promise((r) => { release = r; });
        return { ok: true, status: 'applied' };
      },
    },
  });
  h.ctx.fwLoad = async () => {};
  h.ctx.loadFlow = async () => {};
  const mkSlide = () => {
    const sl = h.ctx.document.createElement('div');
    sl.dataset.slideAct = 'nd-approve'; sl.dataset.slideId = 'j1'; sl.dataset.slideKey = 'nd-approve:j1';
    const lbl = h.ctx.document.createElement('span');
    lbl.className = 'lp-slide-label';
    sl.append(lbl);
    h.ctx.document.body.append(sl);
    return [sl, lbl];
  };

  // 1) 滑到底：先等确认，滑轨说「等你确认…」，定时重画也这么说；还没发批准
  const [sl, lbl] = mkSlide();
  const done = h.phone.commitSlide(sl);
  await ticks();
  assert.equal(asks.length, 1);
  assert.equal(lbl.textContent, '等你确认…');
  assert.match(h.phone.slideHtml({ label: '批准', act: 'nd-approve', id: 'j1' }), /等你确认…/);
  assert.equal(asks[0].title, '确定让它改文件吗？');
  assert.equal(asks[0].opts.html, '「改排版」改 2 个文件，合进 notes');
  assert.doesNotMatch(asks[0].opts.html + asks[0].opts.title, /指纹|SHA-256|[0-9a-f]{64}/);
  assert.equal(calls.filter((c) => c.url === '/flow/action').length, 0, '没点确定不发批准');

  // 2) 点确定：这时才换成「正在提交…」，请求带的还是确认前读到的那版指纹
  answer(true);
  await ticks();
  assert.equal(lbl.textContent, '正在提交…');
  assert.match(h.phone.slideHtml({ label: '批准', act: 'nd-approve', id: 'j1' }), /正在提交…/);
  assert.deepEqual(JSON.parse(JSON.stringify(calls.find((c) => c.url === '/flow/action').body)), { id: 'j1', action: 'approve', sha256: sha });
  release();
  await done;
  assert.doesNotMatch(h.phone.slideHtml({ label: '批准', act: 'nd-approve', id: 'j1' }), /等你确认|正在提交/);

  // 3) 点「再看看」：不发批准，滑轨回到起点
  const [sl2, lbl2] = mkSlide();
  const done2 = h.phone.commitSlide(sl2);
  await ticks();
  answer(false);
  await done2;
  assert.equal(calls.filter((c) => c.url === '/flow/action').length, 1);
  assert.match(lbl2.textContent, /右滑/);

  // 4) 电脑上点按钮（不是滑过来的）：确认框照旧带完整补丁指纹
  const desk = h.ctx.ACTS['nd-approve']({ dataset: { id: 'j1' } });
  await ticks();
  assert.equal(asks.at(-1).title, '把这版改动合并到真目录？');
  assert.match(asks.at(-1).opts.html, new RegExp('SHA-256.*' + sha));
  answer(false);
  await desk;
});

test('F20① 新任务页键盘弹起：把发送键和「项目 / 权限 / 模型」那行卷到键盘上方，矮屏至少露出发送键；iOS 平移可见区不重复卷；别的页不动', () => {
  const h = phoneEnv({ innerWidth: 375, innerHeight: 667, mqMatches: true });
  h.task.T.mode = 'new';
  const mk = (tag, cls, rect) => {
    const el = h.ctx.document.createElement(tag);
    if (cls) el.className = cls;
    if (rect) el.getBoundingClientRect = () => ({ top: rect[0], bottom: rect[1], height: rect[1] - rect[0], left: 0, right: 375, width: 375 });
    return el;
  };
  const scroller = mk('div', 'lp-conv');
  const comp = mk('div', 'lp-composer');
  const box = mk('div', 'lp-box');
  const input = mk('textarea', '', [200, 300]);
  input.id = 'lp-input';
  const bar = mk('div', 'lp-bar', [300, 344]);
  const under = mk('div', 'lp-under', [350, 394]);
  box.append(input, bar);
  comp.append(box, under);
  scroller.append(comp);
  h.ctx.document.body.append(scroller);
  input.focus();

  // iPhone SE：键盘弹起后可见区只剩 330px，整块（输入框顶到「模型」那行底）放得下 → 卷到「模型」那行露出来
  h.ctx.visualViewport = { height: 330, offsetTop: 0, scale: 1 };
  h.phone.syncViewport();
  assert.equal(h.docEl.classList.contains('lp-kbd-open'), true);
  assert.equal(scroller.scrollTop, 394 + 8 - 330);
  // iOS 只是平移可见区（高度没变）：不再卷，免得和手指拖动抢
  h.ctx.visualViewport = { height: 330, offsetTop: 40, scale: 1 };
  h.phone.syncViewport();
  assert.equal(scroller.scrollTop, 72);

  // 更矮（横屏 / 候选栏很高）：整块放不下，至少露出发送键那一行；可见区下边按平移后的位置算
  scroller.scrollTop = 0;
  h.ctx.visualViewport = { height: 180, offsetTop: 100, scale: 1 };
  h.phone.syncViewport();
  assert.equal(scroller.scrollTop, 344 + 8 - 280);

  // 键盘收起后再弹起：重新卷一次；不在新任务页（单子页）不碰滚动
  h.ctx.visualViewport = { height: 667, offsetTop: 0, scale: 1 };
  h.phone.syncViewport();
  assert.equal(h.docEl.classList.contains('lp-kbd-open'), false);
  h.task.T.mode = 'task';
  scroller.scrollTop = 0;
  h.ctx.visualViewport = { height: 330, offsetTop: 0, scale: 1 };
  h.phone.syncViewport();
  assert.equal(scroller.scrollTop, 0);

  // 样式：新任务页的滚动列在键盘弹起时底部垫出键盘高度，才有地方往上卷
  const css = source('loop/loop-phone.css');
  assert.match(css, /html\.lp-narrow\.lp-kbd-open \.lp-conv:has\(> \.lp-newpad\)\s*\{\s*padding-bottom:\s*calc\(20px \+ var\(--lp-kbd, 0px\)\);/);
});

test('E2 安卓返回键：手机上进详情 / 抽屉 / 底部抽屉 / 弹窗时垫一层历史，返回先关最上面那层、再回首屏，到首屏再按才离开；界面上自己关的悄悄退掉垫层；电脑窗口拖窄不碰历史', () => {
  const pushes = [];
  let backs = 0;
  const history = { pushState(state) { pushes.push(state); }, back() { backs++; } };
  const h = phoneEnv({ innerWidth: 390, mqMatches: true, dataPhone: true, ctx: { history } });
  const pop = (state = null) => (h.events.popstate || []).forEach((fn) => fn({ state }));
  const dialogs = [];
  const baseQSA = h.ctx.document.querySelectorAll;
  h.ctx.document.querySelectorAll = (sel) => (sel === 'dialog[open]' ? dialogs.filter((d) => d.open) : baseQSA(sel));
  const sync = () => h.ctx.lpPhone.sync();
  const B = h.phone.ST.back;

  // 首屏：没有层，不垫
  h.phone.openHome();
  assert.equal(h.ctx.LPT.mode, 'home');
  assert.equal(pushes.length, 0);

  // 1) 打开一单 → 垫一层（重复同步不多垫）；按返回 → 回首屏，不再垫
  h.task.T.mode = 'task'; h.task.T.job = 'j1';
  sync(); sync();
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].lpBack, 1);
  pop();
  assert.equal(h.ctx.LPT.mode, 'home');
  assert.equal(pushes.length, 1);
  assert.equal(B.pushed, false);
  // 到了首屏再按返回：不是我们垫的层，浏览器照常离开
  pop();
  assert.equal(h.ctx.LPT.mode, 'home');
  assert.equal(backs, 0);

  // 2) 详情里又开了侧栏抽屉：返回先关抽屉、留在详情并重新垫一层；再按才回首屏
  h.task.T.mode = 'task';
  sync();
  h.docEl.classList.add('lp-open');
  h.ctx.lpCloseMenu = () => h.docEl.classList.remove('lp-open');
  sync();
  assert.equal(pushes.length, 2, '抽屉叠在详情上，同一层垫层不重复');
  pop();
  assert.equal(h.docEl.classList.contains('lp-open'), false);
  assert.equal(h.ctx.LPT.mode, 'task');
  assert.equal(pushes.length, 3, '还在详情里，再垫一层');
  pop();
  assert.equal(h.ctx.LPT.mode, 'home');

  // 3) 首屏的底部抽屉：返回关掉抽屉
  const sh = h.phone.sheet({ title: '选模型', body: '<p>x</p>' });
  sync();
  assert.equal(pushes.length, 4);
  pop();
  assert.equal(sh.closed, true);
  assert.equal(pushes.length, 4);

  // 4) 弹窗：返回等于按 Esc；弹窗自己拦下（有没存的内容）就不关、继续垫着
  let block = false;
  const dlg = { open: true, cancels: 0, dispatchEvent(ev) { this.cancels++; return !(block && ev.cancelable); }, close() { this.open = false; } };
  dialogs.push(dlg);
  sync();
  assert.equal(pushes.length, 5);
  block = true;
  pop();
  assert.equal(dlg.open, true);
  assert.equal(pushes.length, 6);
  block = false;
  pop();
  assert.equal(dlg.open, false);
  assert.equal(dlg.cancels, 2);
  assert.equal(pushes.length, 6);

  // 5) 界面上自己回首屏（点「动态」）：悄悄退掉垫的那层，退回来的 popstate 不再关任何东西
  h.task.T.mode = 'task';
  sync();
  assert.equal(pushes.length, 7);
  h.phone.openHome();
  assert.equal(backs, 1);
  h.task.T.mode = 'task'; // 退层的 popstate 到达前又进了详情：等它到了再垫
  sync();
  assert.equal(pushes.length, 7);
  pop();
  assert.equal(h.ctx.LPT.mode, 'task', '自己退掉的那层不当成用户按了返回');
  assert.equal(pushes.length, 8);

  // 6) 电脑窗口拖窄（不是手机壳）：不碰浏览器历史
  const pcPushes = [];
  const pc = phoneEnv({ innerWidth: 390, mqMatches: true, ctx: { history: { pushState(s) { pcPushes.push(s); }, back() {} } } });
  pc.task.T.mode = 'task'; pc.task.T.job = 'j1';
  pc.ctx.lpPhone.sync();
  assert.equal(pcPushes.length, 0);
});

test('E9：「不做了」(impact-cancel) 先问一次，点「先留着」不发请求；E8：摘要读失败保留上一份', async () => {
  const calls = [], asked = [];
  let answer = false, fail = false;
  const h = phoneEnv({ innerWidth: 390, mqMatches: true, ctx: {
    vps: async (url, opts) => { calls.push({ url, body: opts?.body }); if (fail) throw Error('网络断了'); return { ok: true }; },
  } });
  h.ctx.loadFlow = async () => {};
  h.ctx.ask = async (title, o) => { asked.push([title, o.ok, o.cancel]); return answer; };
  const btn = { dataset: { act: 'fl-do', a: 'impact-cancel', id: 'j1', sha256: '' } };
  await h.ctx.ACTS['fl-do'](btn);
  assert.deepEqual(asked, [['不做这一单了？', '不做了', '先留着']]);
  assert.equal(calls.filter((c) => c.url === '/flow/action').length, 0, '点「先留着」不取消');
  answer = true;
  await h.ctx.ACTS['fl-do'](btn);
  assert.deepEqual(calls.filter((c) => c.url === '/flow/action').map((c) => c.body.action), ['impact-cancel']);

  h.add('fw');
  h.run("FW.s = { needs: [{ id: 'j9', kind: 'code', at: 1 }], recent: [] }; FW.busy = false;");
  fail = true;
  await h.ctx.fwLoad();
  assert.equal(h.run('FW.s && FW.s.needs.length'), 1, '偶尔一次读失败，「需要你处理」不整块消失');
  assert.equal(h.run('FW.stale'), true);
  fail = false;
  await h.ctx.fwLoad();
  assert.equal(h.run('FW.s.needs'), undefined, '读到了就换新');
  assert.equal(h.run('FW.stale'), false);
});
