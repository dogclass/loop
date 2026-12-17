'use strict';
// 程序窗口顶栏（local/public/titlebar.js）：回环里是内嵌式工具栏，经典控制台照旧「应用 / 编辑」菜单。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { source } = require('./helpers/loop-window.js');

function classes(init = []) {
  const s = new Set(init);
  return { add: (...k) => k.forEach((x) => s.add(x)), remove: (...k) => k.forEach((x) => s.delete(x)), contains: (k) => s.has(k),
    toggle: (k, on = !s.has(k)) => { if (on) s.add(k); else s.delete(k); return on; } };
}
// 够 titlebar.js 用的假元素：innerHTML 只存字符串，querySelector 按选择器给一个固定的替身
function stub(name, extra = {}) {
  const el = { name, attrs: {}, dataset: {}, style: {}, hidden: false, innerHTML: '', title: '', className: '', classList: classes(), kids: {}, on: {},
    setAttribute(k, v) { this.attrs[k] = String(v); }, getAttribute(k) { return this.attrs[k] ?? null; }, removeAttribute(k) { delete this.attrs[k]; },
    getBoundingClientRect: () => ({ left: 8, right: 208, top: 4 }), offsetWidth: 180, contains: () => false,
    querySelector(s) { return (this.kids[s] ||= stub(s)); }, querySelectorAll: () => [],
    addEventListener(k, fn) { (this.on[k] ||= []).push(fn); }, ...extra };
  return el;
}
function load({ loop = true, app = 'code', features = {}, theme = 'dark' } = {}) {
  const calls = [], winOn = [];
  let observer = () => {};
  const root = { dataset: { app }, classList: classes(), hasAttribute: (k) => loop && k === 'data-loop' };
  const apps = ['code', 'flow'].map((m) => stub('app-' + m, { dataset: { tbApp: m } }));
  const made = [];
  const document = { documentElement: root, addEventListener() {}, getElementById: () => null, body: { prepend() {}, append() {} },
    createElement: () => { const el = stub('el' + made.length); if (!made.length) el.querySelectorAll = (s) => (s === '[data-tb-app]' ? apps : []); made.push(el); return el; } };
  const ctx = vm.createContext({
    document, vpscWin: {}, ipc: { postMessage: (m) => calls.push(['post', m]) }, innerWidth: 1480, location: { reload: () => calls.push(['reload']) },
    addEventListener: (k, fn, cap) => winOn.push({ k, fn, cap }),
    MutationObserver: class { constructor(fn) { observer = fn; } observe() {} },
    S: { features, st: {} }, go: (p) => calls.push(['go', p]), checkUpdate: async () => calls.push(['check']), toast() {},
    lpSetApp: (m) => calls.push(['app', m]), lpSideOff: (off) => calls.push(['side', off]),
    lpThemeMode: () => theme, lpSetTheme: (m) => calls.push(['theme', m]),
  });
  ctx.window = ctx;
  vm.runInContext(source('titlebar.js'), ctx);
  const bar = made[0];
  const key = (k) => { const e = { key: k, stopped: 0, prevented: 0, stopPropagation() { this.stopped++; }, preventDefault() { this.prevented++; } };
    winOn.filter((x) => x.k === 'keydown').forEach((x) => x.fn(e)); return e; };
  const click = (hit, detail = 1) => bar.on.click.forEach((fn) => fn({ detail, target: { closest: (s) => hit(s) } }));
  const pop = (i) => bar.querySelector('#tbl-pop' + i);
  const labels = (i) => [...pop(i).innerHTML.matchAll(/class="tbl-t">([^<]+)</g)].map((m) => m[1]);
  const index = (i, label) => { const m = new RegExp(`data-i="(\\d+)"[^>]*>(?:<span class="tbl-ck">(?:<svg [^>]*><path [^>]*/></svg>)?</span>)?<span class="tbl-t">${label}<`).exec(pop(i).innerHTML); return m ? +m[1] : -1; };
  const openMenu = (detail = 1) => click((s) => (s === '[data-tb], [data-tb-app]' ? { dataset: { tb: 'menu' } } : null), detail);
  const item = (lv, i) => click((s) => (s === '.tbl-mi' ? { dataset: { lv: String(lv), i: String(i) } } : null));
  return { ctx, root, bar, apps, calls, winOn, key, click, pop, labels, index, openMenu, item, sync: () => observer() };
}

test('回环里顶栏是内嵌式工具栏：☰、左栏开关、Code / Flow、AI 账号、窗口三键，图标按钮都有 aria-label 和 title', () => {
  const h = load();
  assert.match(h.bar.className, /\btb-loop\b/);
  const html = h.bar.innerHTML;
  for (const s of ['data-tb="menu"', 'data-tb="side"', 'data-tb-app="code"', 'data-tb-app="flow"', 'data-tb="acct"', 'data-w="min"', 'data-w="max"', 'data-w="close"']) assert.ok(html.includes(s), s);
  assert.doesNotMatch(html, /data-m="app"|>应用<|>编辑</, '回环里没有老式文字菜单');
  assert.match(html, /<div class="tb-seg">[\s\S]*data-tb="menu"[\s\S]*data-tb="side"[\s\S]*<div class="tb-drag"><\/div>\s*<div class="tb-apps"[\s\S]*data-tb-app[\s\S]*<\/div><\/div>\s*<div class="tb-drag">/, '左段：☰、左栏开关、可拖动的空白、模式切换（贴左栏右边；左栏收起时空白缩没，紧跟开关），后面是可拖动的空白');
  const buttons = html.match(/<button [^>]*>/g);
  assert.equal(buttons.length, 8);
  for (const b of buttons) { assert.match(b, /aria-label="[^"]+"/, b); assert.match(b, /title="[^"]+"/, b); }
  assert.match(html, /title="收起左栏 Ctrl\+Shift\+B"/);
  assert.match(html, /width="18" height="18" fill="none" stroke="currentColor" stroke-width="2"/, '图标 18px、currentColor，线宽 2/24×18 = 1.5px');
  for (const w of ['min', 'max', 'close']) {
    assert.match(html, new RegExp(`data-w="${w}"[^>]*><svg aria-hidden="true" viewBox="0 0 10 10" width="10" height="10" fill="none" stroke="currentColor" stroke-width="1">`), w + '：窗口键和 Windows 一样 1px');
  }
});

test('经典控制台（没有 data-loop）顶栏照旧：图标 +「应用」「编辑」文字菜单', () => {
  const h = load({ loop: false });
  assert.doesNotMatch(h.bar.className, /tb-loop/);
  assert.match(h.bar.innerHTML, /data-m="app"[^>]*>应用</); assert.match(h.bar.innerHTML, /data-m="edit"[^>]*>编辑</);
  assert.doesNotMatch(h.bar.innerHTML, /data-tb=/);
});

test('☰ 菜单：刷新 / 深浅色 / 检查更新 / 设置 / 编辑 / 窗口操作，没有「皮肤」；子菜单项齐全、当前主题打勾', () => {
  const h = load();
  h.openMenu();
  assert.equal(h.pop(0).hidden, false);
  assert.deepEqual(h.labels(0), ['刷新', '深浅色', '检查更新', '设置', '编辑', '最小化', '最大化', '关闭窗口']);
  assert.doesNotMatch(h.pop(0).innerHTML, /皮肤/);
  h.item(0, h.index(0, '深浅色'));
  assert.equal(h.pop(1).hidden, false);
  assert.deepEqual(h.labels(1), ['跟随系统', '浅色', '深色']);
  assert.match(h.pop(1).innerHTML, /aria-checked="true"[^>]*><span class="tbl-ck"><svg[\s\S]*?<span class="tbl-t">深色</);
  assert.equal((h.pop(1).innerHTML.match(/aria-checked="true"/g) || []).length, 1);
  h.item(1, h.index(1, '浅色'));
  assert.deepEqual(h.calls.at(-1), ['theme', 'light']); assert.equal(h.pop(0).hidden, true, '选完收起菜单');
  h.openMenu(); h.item(0, h.index(0, '编辑'));
  assert.deepEqual(h.labels(1), ['撤销', '重做', '剪切', '复制', '粘贴', '全选']);
  h.item(0, h.index(0, '设置'));
  assert.deepEqual(h.calls.at(-1), ['go', 'settings']);
  h.root.classList.add('tb-max'); h.openMenu(); assert.ok(h.labels(0).includes('还原'));
  const off = load({ features: { productUpdate: false } }); off.openMenu();
  assert.ok(!off.labels(0).includes('检查更新'), '没有在线更新的版本不列检查更新');
});

test('Code / Flow 切换调 lpSetApp，选中态跟着 <html data-app>；左栏开关调 lpSideOff，状态和图标跟着变', () => {
  const h = load({ app: 'code' });
  const pressed = () => h.apps.map((b) => b.dataset.tbApp + ':' + b.getAttribute('aria-pressed')).join(' ');
  assert.equal(pressed(), 'code:true flow:false');
  h.click((s) => (s === '[data-tb], [data-tb-app]' ? { dataset: { tbApp: 'flow' } } : null));
  assert.deepEqual(h.calls.at(-1), ['app', 'flow']);
  h.root.dataset.app = 'flow'; h.sync(); // 切换也可能来自左栏或别处
  assert.equal(pressed(), 'code:false flow:true');
  const side = h.bar.querySelector('[data-tb="side"]');
  h.click((s) => (s === '[data-tb], [data-tb-app]' ? { dataset: { tb: 'side' } } : null));
  assert.deepEqual(h.calls.at(-1), ['side', true]);
  h.root.classList.add('lp-side-off'); h.sync();
  assert.equal(side.getAttribute('aria-pressed'), 'false'); assert.equal(side.title, '展开左栏 Ctrl+Shift+B');
  h.click((s) => (s === '[data-tb], [data-tb-app]' ? { dataset: { tb: 'side' } } : null));
  assert.deepEqual(h.calls.at(-1), ['side', false]);
  h.click((s) => (s === '[data-tb], [data-tb-app]' ? { dataset: { tb: 'acct' } } : null));
  assert.deepEqual(h.calls.at(-1), ['go', 'claude']);
  h.click((s) => (s === '.tb-w' ? { dataset: { w: 'close' } } : null));
  assert.deepEqual(h.calls.at(-1), ['post', 'close']);
});

test('菜单开着时 Esc 在 window 捕获阶段只收菜单（先收子菜单），方向键 / 回车在菜单里走', () => {
  const h = load();
  const keydown = h.winOn.filter((x) => x.k === 'keydown');
  assert.equal(keydown.length, 1); assert.equal(keydown[0].cap, true);
  assert.equal(h.key('Escape').stopped, 0, '菜单没开时 Esc 照常给页面');
  assert.equal(h.key('ArrowDown').stopped, 0);
  h.openMenu();
  h.item(0, h.index(0, '编辑')); assert.equal(h.pop(1).hidden, false);
  let e = h.key('Escape');
  assert.equal(e.stopped, 1); assert.equal(e.prevented, 1);
  assert.equal(h.pop(1).hidden, true, '第一下只收子菜单'); assert.equal(h.pop(0).hidden, false);
  assert.equal(h.pop(0).getAttribute('aria-activedescendant'), 'tbl-0-' + h.index(0, '编辑'), '高亮回到「编辑」');
  e = h.key('Escape');
  assert.equal(e.stopped, 1); assert.equal(h.pop(0).hidden, true);
  assert.equal(h.bar.querySelector('[data-tb="menu"]').getAttribute('aria-expanded'), 'false');
  // 键盘打开（click 的 detail 为 0）先高亮第一项；上下键跳过分隔线，回车执行
  h.openMenu(0);
  assert.equal(h.pop(0).getAttribute('aria-activedescendant'), 'tbl-0-0');
  assert.equal(h.key('ArrowUp').prevented, 1);
  assert.equal(h.pop(0).getAttribute('aria-activedescendant'), 'tbl-0-' + h.index(0, '关闭窗口'));
  h.key('Home'); h.key('ArrowDown'); h.key('ArrowRight');
  assert.equal(h.pop(1).hidden, false); assert.equal(h.pop(1).getAttribute('aria-activedescendant'), 'tbl-1-0', '→ 打开子菜单并高亮第一项');
  h.key('ArrowLeft'); assert.equal(h.pop(1).hidden, true);
  h.key('End'); h.key('Enter');
  assert.deepEqual(h.calls.at(-1), ['post', 'close']); assert.equal(h.pop(0).hidden, true);
  assert.equal(h.key('Escape').stopped, 0, '收起后 Esc 又归页面');
});

test('有程序窗口顶栏时左栏不再重复 Code / Flow 胶囊；没有顶栏的场合（Edge 窗口、浏览器、手机）照旧留着', () => {
  const css = source('loop/loop.css');
  assert.match(css, /html\[data-loop\]\.has-tbar \.lp-brand \.lp-modes \{ display: none; \}/);
  assert.doesNotMatch(css, /^\s*\.lp-brand \.lp-modes \{[^}]*display: none/m, '不能不分场合藏掉');
  assert.match(source('loop/loop-shell.js'), /class="lp-modes"/, '左栏里的胶囊还在，只靠样式在有顶栏时藏起来');
});

test('窄窗口打开抽屉的按钮：程序窗口里用「左栏」图标，不和顶栏的 ☰ 叠成两个三横线；没有顶栏时照旧 ☰', () => {
  const { fixture } = require('./helpers/loop-window.js');
  const head = (tbar) => {
    const h = fixture({ agView() {}, agCounts() {} });
    h.add('main', { before() {} });
    const doc = h.ctx.document, create = doc.createElement, btn = h.add('btn');
    doc.querySelector = (s) => h.elements.get(s) || null;
    doc.documentElement.classList = { add() {}, remove() {}, contains: (k) => tbar && k === 'has-tbar', toggle() {} };
    doc.createElement = (tag) => Object.assign(create(tag), { after() {}, querySelector: () => btn });
    const p = h.load('shell', 'right');
    return /<button class="lp-ib lp-menu" data-lp="menu"[^>]*>(<svg[\s\S]*?<\/svg>)/.exec(p.right.innerHTML)[1];
  };
  const withBar = head(true), plain = head(false);
  assert.match(withBar, /<rect x="3\.5" y="5" width="17" height="14" rx="2\.5"\/><path d="M9\.5 5v14/, '左栏图标，和顶栏收起 / 展开左栏同一套画法');
  assert.match(plain, /M4 6h16M4 12h16M4 18h16/, '浏览器 / 手机里照旧三横线');
  assert.match(source('loop/loop.css'), /html\[data-loop\]\.has-tbar \.lp-head \.lp-menu svg \{ width: 18px; height: 18px; stroke-width: 2; \}/);
});
