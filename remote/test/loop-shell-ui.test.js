'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fixture, source, deferred } = require('./helpers/loop-window.js');

test('回环连接前保留标题栏，功能读取失败留在重试页，重新连接只刷新工作数据', async () => {
  const html = require('../../local/loop-html.js').loopIndex(source('index.html'), { title: '回环' });
  assert.match(html, /class="lp-starting".*lp-boot-status/);
  assert.match(html, /titlebar\.js/); assert.doesNotMatch(html, /<body hidden/);
  // 标签页图标换成回环定稿图标（控制台的 icon.svg 留给经典页和 exe）
  assert.match(html, /<link rel="icon" href="loop\/loop-icon\.svg" type="image\/svg\+xml">/);
  assert.match(source('loop/loop-icon.svg'), /^<svg [^>]*viewBox="0 0 32 32"[^>]*><image [^>]*href="data:image\/png;base64,/);
  assert.match(source('index.html'), /<link rel="icon" href="icon\.svg"/, '经典控制台不变');
  const h = fixture({ api: async () => { throw Error('无法连接'); } });
  h.add('lp-boot'); const status = h.add('lp-boot-status'), retry = h.add('lp-boot-retry', { hidden: true });
  await h.part('app.js', '(async function init()');
  assert.match(status.textContent, /无法连接.*重试/);
  assert.equal(retry.hidden, false);
  let reloaded = 0; h.ctx.location.reload = () => reloaded++; retry.onclick(); assert.equal(reloaded, 1);
  const hits = [];
  Object.assign(h.ctx, { loadFlow: () => hits.push('flow'), LPT: { mode: 'chat', chatReload: () => hits.push('chat') } });
  h.part('app.js', 'function refreshLoopWork()', 'function toast(');
  h.ctx.refreshLoopWork(); assert.deepEqual(hits, ['flow', 'chat']);
});

test('本机断线、窗口失效、超时说清下一步，保留服务的具体错误', async () => {
  const h = fixture({ location: { hostname: 'localhost' } }); h.part('app.js', 'async function api(', '// 操作记录');
  assert.match(h.ctx.friendlyErr('请从启动器打开窗口', 401), /重新打开回环/);
  assert.match(h.ctx.friendlyErr('ECONNREFUSED', 502), /这台电脑/);
  assert.doesNotMatch(h.ctx.friendlyErr('timeout'), /VPS/);
  assert.equal(h.ctx.friendlyErr('项目被移除', 502), '项目被移除');
  h.ctx.fetch = async () => ({ ok: true, json: async () => { throw Error('缺内容'); } });
  await assert.rejects(h.ctx.api('/api/features'), /不完整/);
});

test('C12 状态轮询不叠发：上一个没回来定时那一路不再发，慢回来的旧结果不盖新状态', async () => {
  const calls = [];
  const h = fixture({ api: (u) => { const d = deferred(); calls.push({ u, d }); return d.promise; }, readUpdate() {}, refreshLoopWork() {} });
  for (const id of ['conn', 'conn-text', 'host-label']) h.add(id);
  h.part('app.js', 'const STATE_TEXT =', 'function onReady()');
  const st = (rev, state) => ({ loggedIn: true, edition: 'loop', control: 'local', connectionRevision: rev, tunnel: { state, ready: state === 'up' } });
  const states = () => calls.filter(c => c.u === '/api/state');
  const first = h.ctx.refreshState();
  h.ctx.pollState(); h.ctx.pollState();
  assert.equal(states().length, 1, '上一个没回来，2 秒定时不再叠发');
  const second = h.ctx.refreshState(); // 主动刷新照发，作废旧的
  assert.equal(states().length, 2);
  states()[1].d.resolve(st(2, 'up')); await new Promise(r => setImmediate(r));
  calls.find(c => c.u === '/api/connection').d.resolve({}); await second;
  assert.equal(h.ctx.S.st.connectionRevision, 2);
  states()[0].d.resolve(st(1, 'down')); await first;
  assert.equal(h.ctx.S.st.connectionRevision, 2, '慢回来的旧结果丢掉');
  assert.equal(calls.filter(c => c.u === '/api/connection').length, 1, '旧结果也不再接着发后续请求');
  h.ctx.pollState(); assert.equal(states().length, 3, '都回来了，定时照常发');
});

test('剪贴板被拒且备用复制返回 false 时给可手动复制的原文', async () => {
  const h = fixture();
  h.part('app.js', 'async function copyText(', 'const S =');
  let manual; h.ctx.prompt = (_, text) => { manual = text; };
  h.ctx.document.execCommand = () => false;
  assert.equal(await h.ctx.copyText('安装说明'), false);
  assert.equal(manual, '安装说明'); assert.equal(h.notices.length, 0);
  h.ctx.document.execCommand = () => true;
  assert.equal(await h.ctx.copyText('说明'), true); assert.equal(h.notices.length, 1);
});

const latest = () => ({ enabled: true, available: true, latest: { version: '2.0.1' }, current: '2.0.0' });
function updates() {
  const h = fixture({ quitNote: async () => '', fmtBytes: String, fmtTime: String });
  const pill = h.add('upd-pill');
  h.part('app.js', 'function renderUpdate(', '// ---------------------------------------------------------------- 连接状态');
  const page = h.load('pages', 'P, SET, updRow, BUG, bugMake');
  h.ctx.updateState(latest());
  return { ...h, page, pill };
}
test('检查失败、读取失败、没有更新器与回退各自显示正确入口，不误报最新', async () => {
  const { ctx, page, notices } = updates();
  ctx.api = async () => { throw Error('网络断开'); };
  await page.SET['upd-check']();
  assert.match(page.updRow(), /检查更新失败/); assert.doesNotMatch(page.updRow(), /disabled/);
  await ctx.readUpdate(); assert.match(page.updRow(), /重新读取/);
  ctx.api = async () => { throw Object.assign(Error('没有'), { status: 404 }); };
  await ctx.readUpdate(); assert.equal(page.updRow(), '');
  ctx.api = async () => ({ ...latest(), available: false, failed: { version: '2.0.1' } });
  await ctx.checkUpdate(); assert.match(page.updRow(), /退回/);
  assert.ok(notices.every(([t]) => !t.includes('已是最新')));
});
test('侧栏、设置只开一个更新确认，换版不能安装，进度未知时不显示假百分比，退回停止等待', async () => {
  const { ctx, page, pill, timers } = updates(), gate = deferred(), req = [];
  let confirms = 0;
  ctx.ask = async () => { confirms++; return gate.promise; };
  ctx.api = async path => { req.push(path); return { ...latest(), latest: { version: '2.0.2' } }; };
  const first = page.SET['upd-install'](); await ctx.doUpdate(); gate.resolve(true); await first;
  assert.equal(confirms, 1); assert.deepEqual(req, ['/api/update/state']);
  ctx.updateState({ ...latest(), dl: { state: 'downloading' } });
  assert.equal(pill.disabled, true); assert.match(pill.textContent, /下载/); assert.doesNotMatch(pill.textContent, /%/);
  assert.match(page.updRow(), /disabled/);
  ctx.api = async () => ({ ...latest(), available: false, failed: { version: '2.0.1' } });
  ctx.waitForUpdate('2.0.0', '2.0.1');
  const [{ fn }] = timers.values(); timers.clear(); await fn();
  assert.equal(timers.size, 0); assert.match(page.updRow(), /已退回/);
});

test('报障包再生成失败时收起旧预览的复制和下载', async () => {
  const { ctx, page, add } = updates();
  const els = new Map(), dlg = { open: true, contains: () => true, querySelector(k) { if (!els.has(k)) els.set(k, add(k)); return els.get(k); } };
  page.BUG.open = {}; page.BUG.json = '旧报告';
  ctx.vps = async () => { throw Error('连接失败'); };
  ctx.friendlyErr = e => e.message;
  await page.bugMake(dlg);
  assert.equal(page.BUG.json, '');
  for (const k of ['copy', 'save']) assert.equal(dlg.querySelector('[data-bug="' + k + '"]').hidden, true);
});

test('账号和设置点原模式回工作页，Code 来回切保留正在看的主控对话', () => {
  const h = fixture({ agView() {}, agCounts() {} });
  const calls = [];
  h.add('main', { before() {} }); const doc = h.ctx.document;
  doc.querySelector = s => h.elements.get(s) || null;
  const create = doc.createElement, launch = h.add('launch'), hide = h.add('hide'), marks = new Set();
  doc.documentElement.classList = { add: k => marks.add(k), remove: k => marks.delete(k), contains: k => marks.has(k), toggle: (k, on) => (on ? marks.add(k) : marks.delete(k)) };
  doc.createElement = tag => Object.assign(create(tag), { after() {}, querySelector: () => tag === 'aside' ? hide : launch });
  const attrs = {}; launch.setAttribute = (k, v) => { attrs[k] = v; };
  h.ctx.matchMedia = () => ({ matches: true, addEventListener() {} });
  h.ctx.LPT = { mode: 'chat', ctx: () => ({ chat: '原对话' }), chatOn: () => true, openChat(id) { calls.push(id); } };
  h.ctx.lpCode = { open: () => calls.push('code') };
  h.store.set('lp.appMode', 'flow');
  const p = h.load('shell', 'setApp, openMenu, closeMenu, side');
  assert.match(p.side.innerHTML, /<button[^>]+data-lp="search"/);
  assert.match(p.side.innerHTML, /<\/svg>AI 账号/);
  assert.match(p.side.innerHTML, /<div class="lp-me-acts"><button[^>]+data-lp-nav="claude"[\s\S]*data-lp-nav="settings"[^>]*>[\s\S]*?<\/button><\/div><\/div>/, '两个键包在一行里，不占头像那一列');
  p.setApp('code');
  h.ctx.S.page = 'settings'; h.ctx.LPT.mode = null;
  p.setApp('code'); p.setApp('flow');
  h.ctx.S.page = 'claude'; p.setApp('flow');
  assert.deepEqual(calls, ['code', 'code', '原对话', '原对话']);
  p.openMenu(); assert.equal(attrs['aria-expanded'], 'true'); assert.equal(doc.activeElement, hide);
  p.closeMenu(); assert.equal(attrs['aria-expanded'], 'false'); assert.equal(doc.activeElement, launch);
});

test('顶栏高度只在有自绘顶栏时是 34px，浏览器和手机里为 0，侧面板顶上不空一截', () => {
  const css = source('style.css');
  assert.match(css, /:root \{[^}]*--tbh: 0px/); assert.match(css, /html\.has-tbar \{ --tbh: 34px; \}/);
  assert.doesNotMatch(css, /:root \{[^}]*--tbh: 34px/);
});

test('动画名不重名：后定义的同名 @keyframes 不会把忙碌圆点的对比度修复盖掉', () => {
  const css = source('loop/loop.css');
  const names = [...css.matchAll(/@keyframes ([\w-]+)/g)].map(m => m[1]);
  assert.deepEqual(names.filter((n, i) => names.indexOf(n) !== i), []);
  assert.match(css, /@keyframes lp-pulse \{ 50% \{ opacity: \.85; \} \}/);
});

test('AI 账号卡片窄时额度条一行一条，文字不冲出卡片', () => {
  const css = source('loop/loop.css');
  assert.doesNotMatch(css, /\.lpa-mm \{[^}]*grid-template-columns: 1fr 1fr/);
  assert.match(css, /\.lpa-mm \{[^}]*minmax\(min\(200px, 100%\), 1fr\)/);
  assert.match(css, /\.lpa-ql > span:last-child \{[^}]*text-overflow: ellipsis/);
});

test('Code「文件」页签树放左侧时，窄窗口照样上下堆叠', () => {
  const css = source('loop/loop.css');
  const left = css.indexOf('.cm-files[data-tree="left"] { grid-template-columns: 220px');
  const narrow = css.slice(left).match(/@media \(max-width: 1100px\) \{\s*\.cm-files\[data-tree="left"\] \{ grid-template-columns: minmax\(0, 1fr\); \}/);
  assert.ok(left > 0 && narrow, '窄屏单列规则写在「树放左侧」之后才压得住');
});

test('A7 1280 宽及以下、侧面板放不下「预览 320 + 树 220」时上下堆叠，宽窗口不动；树可一键收起并记住', () => {
  const css = source('loop/loop.css');
  assert.match(css, /\.cm-side \{ container: cmside \/ inline-size; \}/);
  const left = css.indexOf('.cm-files[data-tree="left"] { grid-template-columns: 220px');
  const rule = css.slice(left).match(/@media \(max-width: 1280px\) \{\s*@container cmside \(max-width: 559px\) \{\s*\.cm-files, \.cm-files\[data-tree="left"\] \{ grid-template-columns: minmax\(0, 1fr\); \}/);
  assert.ok(left > 0 && rule, '只在 ≤1280 的窗口、面板窄于 560 时单列，且写在「树放左侧」之后');
  const js = source('loop/loop-code.js');
  assert.match(js, /btn\('f-tree', I\.tree, \(FP\.tree \? '隐藏' : '显示'\) \+ '文件树 Ctrl\+Shift\+Y'/, '预览栏有收起 / 展开文件树的按钮');
  assert.match(js, /if \(k === 'f-tree'\) return fset\(\{ tree: !fpref\(\)\.tree \}\)/);
  assert.match(js, /put\('lp\.codeFilesPref'/, '选择记在本机');
});

test('窗口最小化时左栏的 5 秒补读不空转重画，回到前台照常', () => {
  const h = fixture({ agView() {}, agCounts() {}, FL: {} });
  h.add('main', { before() {} }); const doc = h.ctx.document;
  doc.querySelector = s => h.elements.get(s) || null; doc.getElementById = k => h.elements.get(k) || (k === 'conn' ? null : h.add(k)); // 左栏各块都当已画好
  const create = doc.createElement, launch = h.add('launch'), hide = h.add('hide');
  doc.documentElement.classList = { add() {}, remove() {}, contains: () => false, toggle() {} };
  doc.createElement = tag => Object.assign(create(tag), { after() {}, querySelector: () => tag === 'aside' ? hide : launch });
  let ticks = 0, loads = 0; const loops = [];
  Object.assign(h.ctx, { LPT: { mode: null, tick: () => ticks++ }, loadFlow: () => loads++, setInterval: (fn, ms) => { if (ms === 5000) loops.push(fn); } });
  h.load('shell', 'render');
  assert.equal(loops.length, 1);
  doc.hidden = true; ticks = 0; loops[0]();
  assert.equal(ticks, 0); assert.equal(loads, 0);
  doc.hidden = false; loops[0]();
  assert.equal(loads + ticks > 0, true);
});

function search(code = false) {
  const h = fixture({ FL: { st: {} }, LPT: { openNew() {} }, lpCode: { newSession() {} } });
  if (!code) h.ctx.document.documentElement.dataset.app = 'flow';
  const cond = h.add('cond');
  h.add('lps', { querySelector: () => cond });
  for (const id of ['lps-list', 'lps-status', 'lps-err', 'lps-tabs']) h.add(id);
  const q = h.add('lps-q');
  const p = h.load('search', 'LS, CS, filter, load, composeText, compose');
  p.LS.open = true;
  return { ...h, ...p, q };
}
test('搜索只去掉生效筛选词，撰写保留路径、原稿与另一个模式的输入', () => {
  for (const code of [true, false]) {
    const h = search(code);
    const calls = [], fields = { value: '原稿', setSelectionRange() {}, dispatchEvent(e) { calls.push(e.type); } };
    const t = h.add('lp-input', fields), c = h.add('cm-input', fields);
    h.q.value = '/今天 /作品/定稿  看一下'; h.filter();
    const key = { key: 'Tab', target: h.q, preventDefault() {} };
    h.events.keydown[0]({ ...key, isComposing: true }); assert.equal(h.LS.open, true);
    h.events.keydown[0](key);
    assert.equal((code ? c : t).value, '原稿\n' + (code ? '/今天 ' : '') + '/作品/定稿  看一下');
    assert.equal((code ? t : c).value, '原稿'); assert.deepEqual(calls, ['input']);
  }
});
test('搜索面板按上下键换高亮时分组标题不变（Code 会话、筛选条件）', () => {
  const down = h => h.events.keydown[0]({ target: h.q, key: 'ArrowDown', preventDefault() {}, stopPropagation() {} });
  const h = search(true), list = h.elements.get('lps-list');
  Object.assign(h.CS, { q: '', want: '', list: [{ id: 'a', title: '一' }, { id: 'b', title: '二' }] });
  h.q.value = ''; h.filter();
  assert.match(list.innerHTML, /最近的 Code 会话/);
  down(h);
  assert.equal(h.LS.i, 1);
  assert.match(list.innerHTML, /最近的 Code 会话/); assert.doesNotMatch(list.innerHTML, /最近的单/);
  const f = search(); f.ctx.FL.st = { jobs: [{ id: 'j', executor: 'codex', status: 'done' }, { id: 'k', executor: 'claude', status: 'done' }] };
  f.q.value = '/'; f.filter();
  assert.match(f.elements.get('lps-list').innerHTML, /筛选条件/);
  down(f);
  assert.match(f.elements.get('lps-list').innerHTML, /筛选条件/);
});
test('查找条 / 跳点器不因每秒走的用时重算，对话真变了才重算', () => {
  const watchers = [];
  const h = fixture({ MutationObserver: class { constructor(fn) { watchers.push(fn); } observe() {} } });
  h.add('page-lp');
  let syncs = 0; h.ctx.requestAnimationFrame = fn => { syncs++; fn(); return 0; };
  h.load('find');
  const start = syncs;
  const el = cls => ({ nodeType: 1, closest: sel => (sel.split(', ').includes('.' + cls) ? {} : null) });
  watchers[0]([{ target: el('lp-clock') }, { target: el('cm-clock') }]);
  assert.equal(syncs, start, '用时每秒变不触发重算');
  watchers[0]([{ target: el('lp-msg') }]);
  assert.equal(syncs, start + 1);
});
test('Ctrl+F 打完字马上回车按新词搜、停在第一处；输入法组字时 Esc 和上下键不归查找条', () => {
  const h = fixture({ NodeFilter: { SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2 }, getSelection: () => ({ removeAllRanges() {}, addRange() {} }) });
  h.add('page-lp');
  Object.assign(h.ctx.document, { createTreeWalker: () => ({ nextNode: () => null }),
    createRange: () => ({ setStart() {}, setEnd() {}, startContainer: {}, getBoundingClientRect: () => ({ top: 100, bottom: 120 }) }) });
  h.ctx.LPUX.findHits = (segs, q) => ({ hits: Array.from({ length: q === 'abc' ? 2 : 3 }, () => ({})), more: false });
  const { F } = h.load('find', 'F');
  const input = { tagName: 'INPUT', value: '' };
  F.el = { contains: t => t === input, querySelector: () => null, remove() {}, isConnected: true };
  F.pad = { isConnected: true, clientHeight: 500, scrollTop: 0, getBoundingClientRect: () => ({ top: 0, bottom: 500 }) };
  const onInput = h.events.input.find(fn => String(fn).includes('F.timer = setTimeout'));
  const onKey = h.events.keydown.find(fn => String(fn).includes('findOpen'));
  const type = v => { input.value = v; onInput({ target: input }); };
  const key = (k, extra = {}) => onKey({ key: k, target: input, preventDefault() {}, stopPropagation() {}, ...extra });
  type('ab'); key('Enter');
  assert.equal(F.searched, 'ab'); assert.equal(F.cur, 0, '第一次在 120ms 内回车停在第 1 处，不跳过');
  type('abc'); key('Enter');
  assert.equal(F.searched, 'abc'); assert.equal(F.ranges.length, 2); assert.equal(F.cur, 0, '补打的字按新词搜');
  key('Enter'); assert.equal(F.cur, 1);
  key('ArrowDown', { isComposing: true }); assert.equal(F.cur, 1, '翻候选词不跳命中');
  key('Escape', { keyCode: 229 }); assert.ok(F.el, '取消拼音不关查找条');
  key('Escape'); assert.equal(F.el, null);
});

test('搜索内 Tab 和反向 Tab 按可用控件循环，按钮回车不误触结果，关闭回到原按钮', () => {
  const h = search(), d = h.ctx.document;
  const list = [h.q, h.add('disabled', { disabled: true }), h.add('last')];
  for (const item of list) Object.assign(item, { tabIndex: 0, getClientRects: () => [1] });
  h.elements.get('lps').querySelectorAll = () => list;
  const key = (target, key, shiftKey) => h.events.keydown[0]({ target, key, shiftKey, preventDefault() {}, stopPropagation() {} });
  h.q.focus(); key(h.q, 'Tab', true); assert.equal(d.activeElement, list[2]);
  key(list[2], 'Enter'); assert.equal(h.LS.open, true);
  key(list[2], 'Tab'); assert.equal(d.activeElement, h.q);
  const back = h.add('back', { isConnected: true }); h.LS.back = back;
  key(h.q, 'Escape'); assert.equal(d.activeElement, back);
});
test('搜索迟到的旧查询不覆盖新结果，失败保留同一查询的上次结果并给重试', async () => {
  const h = search(true), old = deferred(), now = deferred();
  h.ctx.vps = url => url.endsWith('old') ? old.promise : now.promise;
  const run = v => { h.q.value = v; h.filter(); return h.timers.get(h.CS.t).fn(); };
  const a = run('old'), b = run('new');
  now.resolve({ list: [{ id: '新结果' }] }); await b;
  old.resolve({ list: [{ id: '旧结果' }] }); await a;
  assert.equal(h.LS.view[0].label, '新结果');
  h.ctx.vps = async () => { throw Error(); };
  h.CS.want = null; await run('new');
  assert.equal(h.LS.view[0].label, '新结果'); assert.equal(h.elements.get('lps-status').hidden, false);
  await run('nothing');
  assert.match(h.elements.get('lps-list').innerHTML, /重新读取/);
  const f = search();
  f.ctx.vps = async url => url.includes('schedules') ? null : { list: [] };
  f.LS.tab = 'sched'; await f.load();
  assert.match(f.elements.get('lps-err').textContent, /定时任务/);
  f.ctx.vps = async () => ({ list: [] }); await f.load();
  assert.match(f.elements.get('lps-list').innerHTML, /还没有定时任务/);
});
test('深浅主题的按钮和说明文字有可读的对比，设置与搜索样式互不占位', () => {
  const css = source('loop/loop.css');
  const lum = hex => hex.match(/../g).map(x => parseInt(x, 16) / 255)
    .map(v => v < 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4).reduce((a, v, i) => a + v * [0.2126, 0.7152, 0.0722][i], 0);
  for (const theme of ['', '[data-theme="dark"]']) {
    const block = css.split('html[data-loop]' + theme + ' {')[1].split('}')[0];
    const brightness = name => lum(block.split('--' + name + ': #')[1].slice(0, 6));
    for (const pair of [['lp-accent', 'on-accent'], ['text', 'on-accent'], ['bad', 'on-accent'], ['muted', 'hover'], ['lp-link', 'hover']]) {
      const [a, b] = pair.map(brightness).sort((a, b) => a - b);
      assert.ok((b + 0.05) / (a + 0.05) >= 4.5, pair.join(' vs '));
    }
  }
  assert.match(css, /#lps-list \{[^}]*min-height/); assert.doesNotMatch(css, /\.lps-list \{[^}]*min-height/);
  assert.match(css, /any-pointer: coarse/); assert.match(css, /\.lp-ib\.lp-menu \{ display: none/);
});

test('批注超长时原文留在弹窗供编辑，删除确认默认聚焦保留', async () => {
  const h = fixture();
  h.part('app.js', 'function ask(', 'const fmtBytes =');
  let close, onInput, problem;
  const dlg = h.add('dlg', { showModal() {}, addEventListener(name, fn) { if (name === 'close') close = fn; } });
  for (const id of ['dlg-title', 'dlg-ok', 'dlg-cancel', 'dlg-body']) h.add(id);
  const field = h.add('[name="text"]', { setCustomValidity(s) { problem = s; }, addEventListener(_, fn) { onInput = fn; } });
  h.elements.set('input,select,textarea', field);
  const pending = h.ctx.ask('写意见', { fields: [{ type: 'textarea', name: 'text', maxChars: 2000 }] });
  assert.doesNotMatch(h.elements.get('dlg-body').innerHTML, /maxlength/i);
  field.value = '字'.repeat(2001); onInput(); assert.match(problem, /2000/); assert.equal(field.value.length, 2001);
  field.value = '第一行\n第二行'; onInput(); assert.equal(problem, '');
  dlg.returnValue = 'ok'; close(); assert.equal((await pending).text, field.value);
  const money = h.ctx.ask('每单上限', { fields: [{ name: 'text', type: 'number', min: 0.01, max: 10000, step: '0.01' }] });
  assert.match(h.elements.get('dlg-body').innerHTML, /min="0.01" max="10000" step="0.01"/);
  close(); assert.equal(await money, null);
  h.elements.delete('input,select,textarea');
  const ask = h.ctx.ask('要删除吗', { cancel: '保留' });
  assert.equal(h.ctx.document.activeElement.id, 'dlg-cancel'); close(); assert.equal(await ask, null);
});

test('确认框输入框里按回车算「确定」：取消键不当表单默认按钮，点它才算取消', async () => {
  const cancelTag = source('index.html').match(/<button[^>]*id="dlg-cancel"[^>]*>/)[0];
  assert.match(cancelTag, /type="button"/);
  const h = fixture();
  h.part('app.js', 'function ask(', 'const fmtBytes =');
  let close;
  const dlg = h.add('dlg', { showModal() {}, addEventListener(name, fn) { if (name === 'close') close = fn; }, close(v) { this.returnValue = v; close(); } });
  for (const id of ['dlg-title', 'dlg-ok', 'dlg-cancel', 'dlg-body']) h.add(id);
  h.add('[name="name"]', { value: '新名字' });
  const pending = h.ctx.ask('改名', { fields: [{ name: 'name' }] });
  assert.equal(typeof h.elements.get('dlg-cancel').onclick, 'function');
  h.elements.get('dlg-cancel').onclick(); assert.equal(dlg.returnValue, 'cancel'); assert.equal(await pending, null);
});

test('两个异步操作争用同一个确认框时，只能确认眼前这一件，关闭后才能再问', async () => {
  const h = fixture(), closes = [];
  h.part('app.js', 'function ask(', 'const fmtBytes =');
  const dlg = h.add('dlg', { showModal() { this.open = true; }, addEventListener(name, f) { if (name === 'close') closes.push(f); } });
  for (const id of ['dlg-title', 'dlg-ok', 'dlg-cancel', 'dlg-body']) h.add(id);
  const pending = h.ctx.ask('带回副本');
  assert.equal(await h.ctx.ask('删除会话'), null);
  dlg.open = false; dlg.returnValue = 'ok';
  assert.equal(await h.ctx.ask('删除会话'), null);
  assert.equal(h.elements.get('dlg-title').textContent, '带回副本'); assert.equal(closes.length, 1);
  closes.shift()(); assert.ok(await pending);
  const next = h.ctx.ask('删除会话');
  assert.equal(h.elements.get('dlg-title').textContent, '删除会话'); closes.shift()(); assert.equal(await next, null);
});

test('12-19 确认框正文 text 按纯文本显示、换行保留；要排版的显式传 html', async () => {
  const h = fixture(), closes = [];
  h.part('app.js', 'function ask(', 'const fmtBytes =');
  h.add('dlg', { showModal() {}, addEventListener(name, f) { if (name === 'close') closes.push(f); } });
  for (const id of ['dlg-title', 'dlg-ok', 'dlg-cancel', 'dlg-body']) h.add(id);
  const body = () => h.elements.get('dlg-body').innerHTML;
  const plain = h.ctx.ask('恢复？', { text: '它因为 <img src=x onerror=alert(1)> 被停用 & 备份\n第二行' });
  assert.equal(body(), '<p>它因为 &lt;img src=x onerror=alert(1)&gt; 被停用 &amp; 备份<br>第二行</p>');
  closes.shift()(); await plain;
  const rich = h.ctx.ask('结束会话', { html: '结束 <b>甲</b>？' });
  assert.equal(body(), '<p>结束 <b>甲</b>？</p>');
  closes.shift()(); await rich;
  const none = h.ctx.ask('改名');
  assert.equal(body(), '');
  closes.shift()(); await none;
});

test('首屏只报真挡路的问题：没装的 AI 不报「节点设置」，没装 Git 说人话', () => {
  const h = fixture({ agView() {}, agCounts() {} });
  h.add('main', { before() {} }); const doc = h.ctx.document;
  doc.querySelector = s => h.elements.get(s) || null;
  const create = doc.createElement, launch = h.add('launch'), hide = h.add('hide');
  doc.documentElement.classList = { add() {}, remove() {}, contains: () => false };
  doc.createElement = tag => Object.assign(create(tag), { after() {}, querySelector: () => tag === 'aside' ? hide : launch });
  launch.setAttribute = () => {};
  h.ctx.matchMedia = () => ({ matches: true, addEventListener() {} });
  const p = h.load('shell', 'loopNodeIssues');
  assert.equal(p.loopNodeIssues(['claude', 'opencode']), '');
  const html = p.loopNodeIssues(['claude', 'git']);
  assert.doesNotMatch(html, /节点|claude/); assert.match(html, /没能自动备好 Git/);
  assert.match(p.loopNodeIssues(['git-preparing']), /正在后台准备 Git/); // N2 ⑦：先自动下回环自带的 Git，下不成才叫人装
});

test('O4/U9 Flow 左栏折叠队伍/流程/打回规则并记忆展开状态；⑥-1 切回 Flow 恢复定时/工具页', () => {
  const calls = [];
  const h = fixture({ agView() {}, agCounts() {}, FL: { st: { jobs: [] }, nodes: [] } });
  h.add('main', { before() {} });
  const doc = h.ctx.document;
  doc.querySelector = s => h.elements.get(s) || null;
  const create = doc.createElement, launch = h.add('launch'), hide = h.add('hide'), marks = new Set();
  doc.documentElement.classList = { add: k => marks.add(k), remove: k => marks.delete(k), contains: k => marks.has(k), toggle: (k, on) => (on ? marks.add(k) : marks.delete(k)) };
  doc.createElement = tag => Object.assign(create(tag), { after() {}, querySelector: () => tag === 'aside' ? hide : launch });
  launch.setAttribute = () => {};
  h.ctx.matchMedia = () => ({ matches: false, addEventListener() {} });
  for (const id of ['lp-flow-error', 'lp-node-issues', 'lp-tasks', 'lp-proj', 'lp-nav', 'lp-crumb', 'lp-code-nav', 'lp-code-recent']) h.add(id);
  h.ctx.LPT = { mode: 'sched', ctx: () => ({}), chatOn: () => false, tick() {}, showPage(m) { this.mode = m; calls.push('show:' + m); } };
  h.ctx.lpCode = { open() { calls.push('code'); }, side: () => '', title: () => '新会话' };
  h.store.set('lp.appMode', 'flow');
  const p = h.load('shell', 'render, setApp, LP');
  p.render();
  const nav = h.elements.get('lp-nav');
  assert.match(nav.innerHTML, /data-lp="flow-more" aria-expanded="false"/);
  assert.doesNotMatch(nav.innerHTML, /data-lp-nav="team"|data-lp-nav="auto"|data-lp-nav="rules"/);
  // 点击折叠按钮控件展开分组
  const foldBtn = { dataset: { lp: 'flow-more' } };
  h.events.click.forEach(fn => fn({ target: { closest: s => s.includes('[data-lp]') ? foldBtn : null } }));
  assert.equal(h.store.get('lp.flowMore'), '1');
  assert.match(nav.innerHTML, /data-lp="flow-more" aria-expanded="true"/);
  assert.match(nav.innerHTML, /data-lp-nav="team"/);
  assert.match(nav.innerHTML, /data-lp-nav="auto"/);
  assert.match(nav.innerHTML, /data-lp-nav="rules"/);
  // 从定时任务切到 Code 再切回 Flow，回到定时任务页
  p.setApp('code');
  h.ctx.LPT.mode = 'code';
  p.setApp('flow');
  assert.deepEqual(calls, ['code', 'show:sched']);
});

test('④-6 ask() 必选单选组在未点选时禁用确定按钮，选完才返回所选值', async () => {
  const h = fixture();
  h.part('app.js', 'function ask(', 'const fmtBytes =');
  let onClose, onChange, checked = null;
  const dlg = h.add('dlg', {
    showModal() {},
    addEventListener(name, fn) { if (name === 'close') onClose = fn; if (name === 'change') onChange = fn; },
    removeEventListener() {},
  });
  for (const id of ['dlg-title', 'dlg-ok', 'dlg-cancel', 'dlg-body']) h.add(id);
  const okBtn = h.elements.get('dlg-ok');
  h.ctx.$ = (sel) => {
    if (sel === '[name="place"]:checked') return checked;
    if (sel.startsWith('#')) return h.elements.get(sel.slice(1)) || null;
    return h.elements.get(sel) || null;
  };
  const pending = h.ctx.ask('选子项目', {
    fields: [{ name: 'place', type: 'radio', required: true, label: '子项目', value: '', options: [['a', '子项目A', '视频', '猜测原因'], ['b', '子项目B', '文档', '猜测原因']] }],
    ok: '就放这里',
  });
  assert.equal(okBtn.disabled, true, '未点选前禁用确定按钮');
  assert.doesNotMatch(h.elements.get('dlg-body').innerHTML, /checked/);
  checked = { value: 'b' };
  onChange();
  assert.equal(okBtn.disabled, false, '点选后启用确定按钮');
  dlg.returnValue = 'ok';
  onClose();
  assert.equal((await pending).place, 'b');
});

test('侧栏项目：本机节点的单显示登记名（不是 proj.3-968f），回环不列派单页默认的 ~/work（N2 ⑦ 走查）', () => {
  const FL = { st: { localExec: false, jobs: [{ id: 'a', cwd: 'node:local-pc/proj.3-968f', status: 'running', createdAt: 2 }, { id: 'b', cwd: 'node:local-pc/gone', status: 'done', createdAt: 1 }] },
    nodes: [{ name: 'local-pc', projects: [{ id: 'proj.3-968f', label: '宣传视频/第3集' }] }] };
  const h = fixture({ agView() {}, agCounts() {}, FL });
  h.add('main', { before() {} });
  const doc = h.ctx.document;
  doc.querySelector = s => h.elements.get(s) || null;
  const create = doc.createElement, launch = h.add('launch'), hide = h.add('hide'), marks = new Set();
  doc.documentElement.classList = { add: k => marks.add(k), remove: k => marks.delete(k), contains: k => marks.has(k), toggle: (k, on) => (on ? marks.add(k) : marks.delete(k)) };
  doc.createElement = tag => Object.assign(create(tag), { after() {}, querySelector: () => tag === 'aside' ? hide : launch });
  launch.setAttribute = () => {};
  h.ctx.matchMedia = () => ({ matches: false, addEventListener() {} });
  for (const id of ['lp-flow-error', 'lp-node-issues', 'lp-tasks', 'lp-proj', 'lp-nav', 'lp-crumb', 'lp-code-nav', 'lp-code-recent']) h.add(id);
  h.add('fl-cwd', { value: '~/work' });
  h.ctx.LPT = { mode: 'new', ctx: () => ({}), chatOn: () => false, tick() {}, showPage() {} };
  h.ctx.lpCode = { open() {}, side: () => '', title: () => '新会话' };
  h.store.set('lp.appMode', 'flow');
  h.load('shell', 'render, setApp, LP').render();
  const html = h.elements.get('lp-proj').innerHTML;
  assert.match(html, /<span class="t mono">宣传视频\/第3集<\/span><span class="n">1<\/span>/);
  assert.doesNotMatch(html, /proj\.3-968f<\/span>|work/);
  assert.match(html, /data-lp-proj="node:local-pc\/gone"/, '登记已删的目录照旧列出');
});

test('左栏定时刷新换了内容时，键盘停着的那一行还拿着焦点', () => {
  const FL = { st: { jobs: [{ id: 'a', title: '整理照片', status: 'running', createdAt: 2 }] }, nodes: [] };
  const h = fixture({ agView() {}, agCounts() {}, FL });
  h.add('main', { before() {} });
  const doc = h.ctx.document;
  doc.querySelector = s => h.elements.get(s) || null;
  const create = doc.createElement, launch = h.add('launch'), hide = h.add('hide');
  doc.documentElement.classList = { add() {}, remove() {}, contains: () => false, toggle() {} };
  doc.createElement = tag => Object.assign(create(tag), { after() {}, querySelector: () => tag === 'aside' ? hide : launch });
  launch.setAttribute = () => {};
  for (const id of ['lp-flow-error', 'lp-node-issues', 'lp-tasks', 'lp-proj', 'lp-nav', 'lp-crumb', 'lp-code-nav', 'lp-code-recent']) h.add(id);
  h.ctx.LPT = { mode: 'new', ctx: () => ({}), chatOn: () => false, tick() {}, showPage() {} };
  h.ctx.lpCode = { open() {}, side: () => '', title: () => '新会话' };
  const p = h.load('shell', 'render');
  p.render();
  const tasks = h.elements.get('lp-tasks');
  const old = { tagName: 'BUTTON', attributes: [{ name: 'class', value: 'lp-row lp-job' }, { name: 'data-lp-job', value: 'a' }] };
  const fresh = { focus() { doc.activeElement = fresh; } }, asked = [];
  tasks.contains = x => x === old; tasks.querySelector = sel => { asked.push(sel); return fresh; };
  doc.activeElement = old;
  FL.st.jobs[0].title = '整理照片（改名）'; p.render();
  assert.deepEqual(asked, ['button[data-lp-job="a"]']);
  assert.equal(doc.activeElement, fresh);
});

test('N2V U11/U12：左栏顶栏不折行并去掉深浅色按钮、待批点与骨架样式符合规范', () => {
  const h = fixture({ agView() {}, agCounts() {} });
  h.add('main', { before() {} });
  const doc = h.ctx.document;
  doc.querySelector = s => h.elements.get(s) || null;
  const create = doc.createElement, btn = h.add('btn');
  doc.documentElement.classList = { add() {}, remove() {}, contains: () => false, toggle() {} };
  doc.createElement = tag => Object.assign(create(tag), { after() {}, querySelector: () => btn });
  h.ctx.matchMedia = () => ({ matches: false, addEventListener() {} });
  const p = h.load('shell', 'side');
  assert.doesNotMatch(p.side.innerHTML, /data-lp="theme"/, '深浅色切换已收进设置页，左栏顶栏不再放');
  assert.match(p.side.innerHTML, /class="lp-wm">回环<\/span>/);
  assert.match(p.side.innerHTML, /class="lp-modes"/);
  assert.match(p.side.innerHTML, /data-lp="search"/);
  assert.match(p.side.innerHTML, /data-lp="side-off"/);

  const css = source('loop/loop.css');
  assert.match(css, /\.lp-brand\s*\{[^}]*flex-wrap:\s*nowrap/);
  assert.doesNotMatch(css, /\.lp-modes\s*\{[^}]*width:\s*100%/);
  assert.match(css, /\.lp-dot\.wait::after\s*\{[^}]*background:\s*var\(--warn\)/);
  assert.match(css, /\.lp-side \.lp-job:has\([^)]*\.lp-dot\.wait[^)]*\)::before\s*\{[^}]*width:\s*2px[^}]*background:\s*var\(--warn\)/);
  assert.match(css, /@keyframes lp-skel-breathe\s*\{[\s\S]*?var\(--panel2\)[\s\S]*?var\(--hover\)/);
  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{\s*\.lp-skel\s*\{\s*animation:\s*none;/);
});

test('系统是深色时，第一次打开回环在画面出来前就是深色；经典控制台没选过照旧是极简白', () => {
  const vm = require('node:vm');
  const head = source('index.html').match(/<script>(try\{var t=localStorage[\s\S]*?)<\/script>/)[1];
  const run = (loop, store, dark = true) => {
    const root = { dataset: {}, hasAttribute: k => loop && k === 'data-loop' };
    vm.runInNewContext(head, { document: { documentElement: root }, localStorage: { getItem: k => store[k] ?? null }, matchMedia: () => ({ matches: dark }) });
    return root.dataset.theme;
  };
  assert.equal(run(true, {}), 'dark');
  assert.equal(run(true, {}, false), 'minimal');
  assert.equal(run(true, { 'vpsc-auto-dark': '0', 'vpsc-theme': 'minimal' }), 'minimal', '回环里自己选了浅色就不跟系统');
  assert.equal(run(false, {}), 'minimal');
  assert.equal(run(false, { 'vpsc-auto-dark': '1' }), 'dark');
});

test('F12 自绘顶栏菜单开着时按 Esc 只收菜单，不再往下传给页面（Code 页不会被停掉）', () => {
  const vm = require('node:vm');
  const winOn = [], barOn = {};
  const cls = { add() {}, remove() {}, toggle() {} };
  const btn = { dataset: { m: 'app' }, offsetLeft: 0, classList: cls, setAttribute() {} };
  const pop = { hidden: true, style: {}, innerHTML: '' };
  const bar = { innerHTML: '', addEventListener: (k, fn) => { barOn[k] = fn; }, contains: () => false,
    querySelector: s => (s === '.tb-pop' ? pop : s.startsWith('.tb-m') ? btn : null), querySelectorAll: () => [btn] };
  let made = 0;
  const document = { documentElement: { classList: cls, hasAttribute: () => false }, addEventListener() {}, getElementById: () => null,
    createElement: () => (made++ ? { innerHTML: '', addEventListener() {} } : bar), body: { prepend() {}, append() {} } };
  const ctx = vm.createContext({ document, vpscWin: {}, ipc: { postMessage() {} }, addEventListener: (k, fn, cap) => winOn.push({ k, fn, cap }) });
  ctx.window = ctx;
  vm.runInContext(source('titlebar.js'), ctx);
  const esc = () => { const e = { key: 'Escape', stopped: 0, prevented: 0, stopPropagation() { this.stopped++; }, preventDefault() { this.prevented++; } };
    winOn.filter(x => x.k === 'keydown').forEach(x => x.fn(e)); return e; };
  const key = winOn.find(x => x.k === 'keydown');
  assert.equal(key.cap, true, '挂在 window 捕获阶段，比页面的监听先拿到');
  assert.equal(esc().stopped, 0, '菜单没开时 Esc 照常给页面');
  barOn.click({ target: { closest: s => (s === '.tb-m' ? btn : null) } });
  assert.equal(pop.hidden, false);
  const e = esc();
  assert.equal(e.stopped, 1); assert.equal(e.prevented, 1); assert.equal(pop.hidden, true);
});

// 左栏单子列表（第二批 12-16）：画一次左栏，LPT / 主控对话 / 指针事件都由测试给
function sideList(FL, lpt = {}) {
  const h = fixture({ agView() {}, agCounts() {}, FL });
  h.add('main', { before() {} });
  const doc = h.ctx.document, sideOn = {};
  doc.querySelector = s => h.elements.get(s) || null;
  const create = doc.createElement, launch = h.add('launch'), hide = h.add('hide');
  doc.documentElement.classList = { add() {}, remove() {}, contains: () => false, toggle() {} };
  doc.createElement = tag => Object.assign(create(tag), { after() {}, querySelector: () => tag === 'aside' ? hide : launch,
    ...(tag === 'aside' && { addEventListener: (k, fn) => { sideOn[k] = fn; } }) });
  launch.setAttribute = () => {};
  for (const id of ['lp-flow-error', 'lp-node-issues', 'lp-tasks', 'lp-proj', 'lp-nav', 'lp-crumb', 'lp-code-nav', 'lp-code-recent']) h.add(id);
  const opened = [];
  h.ctx.LPT = { mode: 'new', job: null, ctx: () => ({}), chatOn: () => true, tick() {}, showPage() {}, openChat: id => opened.push(id), title: () => '', chatName: id => (id === 'c1' ? '整理相册' : ''), ...lpt };
  h.ctx.lpCode = { open() {}, side: () => '', title: () => '新会话', freshN: () => 0 };
  h.store.set('lp.appMode', 'flow');
  const p = h.load('shell', 'render, LP');
  const tasks = () => h.elements.get('lp-tasks').innerHTML;
  const click = (attr, dataset) => h.events.click.forEach(fn => fn({ target: { closest: s => (s.includes(attr) ? { dataset, closest: () => null } : null) } }));
  return { ...h, ...p, doc, sideOn, opened, tasks, click };
}
const ago = (min) => Date.now() - min * 60e3;
test('左栏「做完了还没看」：绿点 + 加粗，点开即清；统一优先级排序；窗口标题写等你处理 + 没看的数；升级前做完的不冒小点', () => {
  const jobs = [
    { id: 'old', title: '升级前做完的', status: 'done', executor: 'codex', createdAt: ago(300), endedAt: ago(200) },
    { id: 'ok1', title: '刚做完', status: 'done', executor: 'codex', model: 'gpt-6.2-sol', createdAt: ago(50), endedAt: ago(5) },
    { id: 'bad1', title: '出错了', status: 'failed', executor: 'claude', createdAt: ago(40), endedAt: ago(4) },
    { id: 'run1', title: '在跑', status: 'preparing', executor: 'codex', createdAt: ago(3), startedAt: ago(3) },
    { id: 'wait1', title: '等批准', status: 'awaiting', executor: 'codex', createdAt: ago(60), endedAt: ago(30) },
  ];
  const FL = { st: { jobs }, nodes: [] };
  const h = sideList(FL);
  h.store.set('lp.seen', JSON.stringify({ _base: ago(100) }));
  h.render();
  let html = h.tasks();
  const rowOf = id => html.match(new RegExp(`<button class="[^"]*" data-lp-job="${id}"[\\s\\S]*?</button>`))[0];
  assert.match(rowOf('ok1'), /class="lp-row lp-job lp-fresh"/); assert.match(rowOf('ok1'), /lp-dot new/);
  assert.match(rowOf('bad1'), /lp-fresh/); assert.match(rowOf('bad1'), /lp-dot bad/);
  assert.doesNotMatch(rowOf('old'), /lp-fresh|lp-dot new/, '升级（第一次用）之前做完的算看过');
  assert.ok(html.indexOf('data-lp-job="bad1"') < html.indexOf('data-lp-job="ok1"') && html.indexOf('data-lp-job="ok1"') < html.indexOf('data-lp-job="old"'), '已结束里：出错没看 > 做完没看 > 其余');
  // 固定列：家图标 + 标题 + 模型短签 + 右对齐短时间（时间由 tickTimes 填字，不进 HTML）
  assert.match(rowOf('ok1'), /<span class="lp-l1"><span class="lp-fam-ic" data-ex="codex" aria-hidden="true">Cx<\/span><span class="t">刚做完<\/span><span class="lp-jmd">GPT-6.2 Sol<\/span><time class="lp-ago" data-at="\d+"><\/time><\/span>/);
  assert.equal(h.ctx.LPUX.shortAgo(ago(5)), '5分'); assert.equal(h.ctx.LPUX.shortAgo(Date.now() - 3 * 36e5), '3小时'); assert.equal(h.ctx.LPUX.shortAgo(Date.now() - 10e3), '刚刚');
  assert.equal(h.doc.title, '(3) 回环', '等批准 1 + 做完没看 2');
  // 点开（任务页打开这一单）就清：小点消掉、标题数字跟着减
  h.ctx.LPT.mode = 'task'; h.ctx.LPT.job = 'ok1';
  h.render(); html = h.tasks();
  assert.doesNotMatch(rowOf('ok1'), /lp-fresh|lp-dot new/); assert.match(rowOf('ok1'), /aria-current="true"/);
  assert.equal(h.doc.title, '(2) 回环');
  assert.ok(JSON.parse(h.store.get('lp.seen')).ok1 > 0, '看过记在本机 lp.seen');
  // 都处理完：标题回到「回环」
  FL.st.jobs = jobs.filter(j => ['old', 'ok1'].includes(j.id)); h.render();
  assert.equal(h.doc.title, '回环');
});
test('左栏父子行：主控对话派出的单收在父行下，超过 3 单收成「+N」可展开；只有 1 单的不成家；父行点开对话', () => {
  const kid = (id, status, min) => ({ id, title: '子单' + id, status, executor: 'codex', chat: 'c1', createdAt: ago(min), endedAt: status === 'done' ? ago(min - 1) : undefined, startedAt: ago(min) });
  const FL = { st: { jobs: [kid('k1', 'done', 50), kid('k2', 'done', 40), kid('k3', 'running', 30), kid('k4', 'done', 20), kid('k5', 'queued', 10),
    { id: 'solo', title: '只派了一单', status: 'done', executor: 'codex', chat: 'c2', createdAt: ago(5), endedAt: ago(4) }] }, nodes: [] };
  const h = sideList(FL);
  h.store.set('lp.seen', JSON.stringify({ _base: Date.now() + 1 }));
  h.render(); let html = h.tasks();
  assert.equal(html.split('data-lp-chat="c1"').length, 2, '一个对话只出现一次');
  assert.match(html, /<div class="lp-group"><span>进行中<\/span><span>1<\/span><\/div><div class="lp-famg" role="group" aria-label="主控对话：整理相册">/, '落在最急那单（在跑）的组，组头只数状态属于这组的');
  // 走查 12-16：外框以前叫 lp-fam，撞上选模型菜单里 28px 高的圆角药丸（loop.css .lp-fam），父子行被压成一条框、后面的行叠上来
  const css = require('node:fs').readFileSync(require('node:path').join(__dirname, '../../local/public/loop/loop.css'), 'utf8');
  assert.match(css, /^\.lp-fam \{[^}]*height: 28px/m, '药丸样式还在'); assert.doesNotMatch(css, /\.lp-famg\b[^{]*\{[^}]*height/, '左栏父子行外框不定高');
  const fam = html.slice(html.indexOf('<div class="lp-famg"'), html.indexOf('</div>', html.indexOf('lp-fam-more')) + 6);
  assert.equal((fam.match(/class="lp-row lp-job lp-kid/g) || []).length, 3); assert.match(fam, /data-lp-fam="c1" aria-expanded="false"[^>]*>\+2</);
  assert.ok(fam.indexOf('data-lp-job="k3"') < fam.indexOf('data-lp-job="k5"') && fam.indexOf('data-lp-job="k5"') < fam.indexOf('data-lp-job="k4"'), '子单按优先级：在跑 > 排队 > 其余（新的在前）');
  assert.doesNotMatch(fam, /data-ex=/, '子行不放家图标'); assert.match(fam, /lp-fam-ic lp-fam-chat/);
  assert.doesNotMatch(html, /data-lp-chat="c2"/); assert.doesNotMatch(html.match(/<button class="[^"]*" data-lp-job="solo"/)[0], /lp-kid/);
  h.click('data-lp-fam', { lpFam: 'c1' }); html = h.tasks();
  assert.equal((html.match(/lp-kid/g) || []).length, 5); assert.match(html, /aria-expanded="true">收起</);
  h.click('data-lp-chat', { lpChat: 'c1' });
  assert.deepEqual(h.opened, ['c1']);
});
test('鼠标在单子列表上时不重排（数据照常读、标题照常变），移开或压满 8 秒才换', () => {
  const FL = { st: { jobs: [{ id: 'a', title: '甲', status: 'running', executor: 'codex', createdAt: ago(5), startedAt: ago(5) },
    { id: 'b', title: '乙', status: 'running', executor: 'codex', createdAt: ago(3), startedAt: ago(3) }] }, nodes: [] };
  const h = sideList(FL);
  h.render(); const before = h.tasks();
  h.sideOn.pointerover({ target: { closest: s => (s === '#lp-tasks' ? {} : null) } });
  FL.st.jobs[0].status = 'awaiting'; FL.st.jobs[0].endedAt = Date.now(); h.render();
  assert.equal(h.tasks(), before, '悬停时不换');
  assert.equal(h.doc.title, '(1) 回环', '标题照常变');
  h.sideOn.pointerleave();
  assert.notEqual(h.tasks(), before); assert.match(h.tasks(), /待我批准/);
  // 一直悬停：压满 8 秒强制换
  h.sideOn.pointerover({ target: { closest: s => (s === '#lp-tasks' ? {} : null) } });
  const held = h.tasks(); FL.st.jobs[1].status = 'done'; FL.st.jobs[1].endedAt = Date.now(); h.render();
  assert.equal(h.tasks(), held); h.LP.held.at -= 9000; h.render();
  assert.notEqual(h.tasks(), held);
});
test('按住 Ctrl 标序号时左栏也压着不重排，收序号时（鼠标不在列表上）再换；鼠标还在列表上就继续压', () => {
  const FL = { st: { jobs: [{ id: 'a', title: '甲', status: 'running', executor: 'codex', createdAt: ago(5), startedAt: ago(5) },
    { id: 'b', title: '乙', status: 'running', executor: 'codex', createdAt: ago(3), startedAt: ago(3) }] }, nodes: [] };
  const h = sideList(FL);
  h.render(); const before = h.tasks();
  h.ctx.lpSideHold(true);
  FL.st.jobs[0].status = 'awaiting'; FL.st.jobs[0].endedAt = Date.now(); h.render();
  assert.equal(h.tasks(), before, '标着序号时不换');
  h.sideOn.pointerleave(); assert.equal(h.tasks(), before, '鼠标离开也不换：序号还标着');
  h.ctx.lpSideHold(false); assert.match(h.tasks(), /待我批准/, '收序号就换上');
  const now = h.tasks();
  h.sideOn.pointerover({ target: { closest: s => (s === '#lp-tasks' ? {} : null) } });
  h.ctx.lpSideHold(true); FL.st.jobs[1].status = 'done'; FL.st.jobs[1].endedAt = Date.now(); h.render();
  h.ctx.lpSideHold(false); assert.equal(h.tasks(), now, '鼠标还在列表上：照旧压着');
});

test('对话正文的 .lp-md 不能被别处的样式藏掉（12-16：左栏小标签撞名 .lp-md { display: none }，1.2.26 所有消息正文都不显示）', () => {
  const fsx = require('node:fs'), px = require('node:path');
  const dir = px.join(__dirname, '../../local/public');
  const css = ['loop/loop.css', 'loop/loop-phone.css', 'style.css', 'polish.css'].map((f) => { try { return fsx.readFileSync(px.join(dir, f), 'utf8'); } catch { return ''; } }).join('\n');
  // 找所有选择器里单独以 .lp-md 结尾（不是 .lp-md 里的子元素）且设了 display: none 的规则
  const bad = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(([, sel, body]) => /display\s*:\s*none/.test(body) && sel.split(',').some((x) => /\.lp-md\s*$/.test(x.trim()) && !/\bhtml\.lp-narrow\b.*:not/.test(x)));
  assert.deepEqual(bad.map(([, sel]) => sel.trim()), [], '有样式会把对话正文藏掉');
});
