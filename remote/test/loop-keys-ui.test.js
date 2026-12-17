'use strict';
// 回环快捷键接线（local/public/loop/loop-keys.js）：Ctrl+数字开左栏第几项、按住 Ctrl 标序号、Alt+J 下一件、Ctrl+/ 一览
const test = require('node:test');
const assert = require('node:assert/strict');
const { fixture } = require('./helpers/loop-window.js');

function setup({ needs = [], rows = [], app = 'flow' } = {}) {
  const h = fixture({ esc: (s) => String(s) });
  h.ctx.document.documentElement.dataset.app = app;
  const classes = new Set();
  h.ctx.document.documentElement.classList = { toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)), contains: (c) => classes.has(c) };
  const clicks = [];
  const btn = (name, extra = {}) => ({ name, hidden: false, disabled: false, dataset: {}, attrs: {}, getAttribute(k) { return this.attrs[k] ?? null; }, click() { clicks.push(name); }, ...extra });
  const needBtns = needs.map((n) => btn(n.name, { dataset: { lpNeed: n.kind, id: n.id || '' }, attrs: { 'aria-current': n.cur ? 'true' : 'false' } }));
  const rowBtns = rows.map((r) => btn(r));
  const list = [...needBtns, ...rowBtns];
  h.add(app === 'code' ? 'lp-code-recent' : 'lp-tasks', { querySelectorAll: () => list });
  h.ctx.document.querySelectorAll = (sel) => (sel.includes('lp-need') ? needBtns : sel.includes('[data-kn]') ? list.filter((b) => b.dataset.kn) : []);
  h.load('keys');
  const key = (o) => {
    const e = { key: '', code: '', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, isComposing: false, keyCode: 0, repeat: false, target: { tagName: 'BODY' }, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...o };
    h.events.keydown.forEach((f) => f(e)); return e;
  };
  return { h, key, clicks, list, classes };
}

test('Ctrl+数字：打开左栏第 N 项（工作流和 Code 各取自己那一栏）；超出范围不拦按键', () => {
  const s = setup({ needs: [{ name: 'need1', kind: 'approve', id: 'j1' }], rows: ['a', 'b'] });
  const e = s.key({ ctrlKey: true, key: '2', code: 'Digit2' });
  assert.deepEqual(s.clicks, ['a']); assert.equal(e.defaultPrevented, true);
  const far = s.key({ ctrlKey: true, key: '9', code: 'Digit9' });
  assert.equal(far.defaultPrevented, false);
  const c = setup({ rows: ['会话1'], app: 'code' });
  c.key({ ctrlKey: true, key: '1', code: 'Digit1' });
  assert.deepEqual(c.clicks, ['会话1']);
});

test('Ctrl+数字按眼前标着的序号点：标序号时请左栏压住不重排，先点那一行再收序号、放开压着的新排序', () => {
  const s = setup({ rows: ['a', 'b', 'c'] });
  const log = [];
  s.h.ctx.lpSideHold = (on) => log.push('hold:' + on);
  for (const b of s.list) { const c = b.click; b.click = function () { log.push('click:' + this.name); c.call(this); }; }
  s.key({ key: 'Control', ctrlKey: true });
  [...s.h.timers.values()].find((x) => x.ms === 450).fn();
  assert.deepEqual(log, ['hold:true']);
  assert.equal(s.list[1].dataset.kn, '2');
  const e = s.key({ ctrlKey: true, key: '2', code: 'Digit2' });
  assert.equal(e.defaultPrevented, true);
  assert.deepEqual(log, ['hold:true', 'click:b', 'hold:false'], '先点标着 2 的那一行，再放开');
  assert.ok(!s.classes.has('lp-khint'));
});

test('按住 Ctrl 一会儿才标序号，接着按别的键或松开就收；中途按了 Ctrl+C 不闪', () => {
  const s = setup({ rows: ['a', 'b', 'c'] });
  s.key({ key: 'Control', ctrlKey: true });
  const t = [...s.h.timers.values()].find((x) => x.ms === 450);
  assert.ok(t, '先等一会儿');
  t.fn();
  assert.ok(s.classes.has('lp-khint'));
  assert.deepEqual(s.list.map((b) => b.dataset.kn), ['1', '2', '3']);
  s.h.events.keyup.forEach((f) => f({ key: 'Control', ctrlKey: false }));
  assert.ok(!s.classes.has('lp-khint'));
  assert.deepEqual(s.list.map((b) => b.dataset.kn), [undefined, undefined, undefined]);
  // Ctrl 后很快按 C：计时器被撤掉
  s.key({ key: 'Control', ctrlKey: true });
  const n = s.h.timers.size;
  s.key({ key: 'c', code: 'KeyC', ctrlKey: true });
  assert.equal(s.h.timers.size, n - 1);
});

test('Alt+J：依次跳到「需要你处理」里的下一件，到头绕回；从当前打开的那件往后数；没有就轻提示', () => {
  const s = setup({ needs: [{ name: 'n1', kind: 'approve', id: 'j1' }, { name: 'n2', kind: 'failed', id: 'j2', cur: true }, { name: 'n3', kind: 'login' }] });
  s.key({ altKey: true, key: 'j', code: 'KeyJ' });
  s.key({ altKey: true, key: 'j', code: 'KeyJ' });
  s.key({ altKey: true, key: 'j', code: 'KeyJ' });
  assert.deepEqual(s.clicks, ['n3', 'n1', 'n2']);
  const none = setup();
  none.key({ altKey: true, key: 'j', code: 'KeyJ' });
  assert.match(none.h.notices.at(-1)[0], /没有要你处理/);
});

test('一览：Ctrl+/ 打开，再按关；? 在输入框里照常打字；有别的弹窗开着时不叠', () => {
  const s = setup();
  let shown = 0, closed = 0;
  const d = { open: false, dataset: {}, setAttribute() {}, append() {}, addEventListener() {}, set innerHTML(v) { this.html = v; }, get innerHTML() { return this.html; },
    querySelector: () => ({ focus() {} }), showModal() { shown++; this.open = true; }, close() { closed++; this.open = false; } };
  s.h.ctx.document.createElement = () => d;
  s.h.ctx.document.getElementById = (id) => (id === 'lp-keys' && d.html ? d : null);
  s.key({ key: '?', target: { tagName: 'TEXTAREA' } });
  assert.equal(shown, 0);
  s.key({ ctrlKey: true, key: '/', code: 'Slash' });
  assert.equal(shown, 1);
  assert.match(d.html, /Ctrl.*K.*搜索任务/s);
  assert.match(d.html, /Alt<\/kbd>\+<kbd>J/);
  s.h.ctx.document.querySelector = (sel) => (sel.includes('dialog[open]') && d.open ? d : null);
  s.key({ ctrlKey: true, key: '/', code: 'Slash' });
  assert.equal(closed, 1);
  // 别的弹窗开着：? 不弹
  const other = {}; s.h.ctx.document.querySelector = (sel) => (sel.includes('dialog[open]') ? other : null);
  s.key({ key: '?' });
  assert.equal(shown, 1);
});
