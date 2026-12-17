'use strict';
// 回环第二批「通用交互」的纯函数和小工具（local/public/loop/loop-ux.js 末尾那块）：快捷键总表、禁用原因、弹窗草稿、做完 / 等你确认
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function load(extra = {}) {
  const ctx = vm.createContext({ URL, Event, setTimeout, ...extra });
  vm.runInContext(fs.readFileSync(require.resolve('../../local/public/loop/loop-ux.js'), 'utf8'), ctx);
  return vm.runInContext('LPUX', ctx);
}
const U = load();
const plain = (x) => JSON.parse(JSON.stringify(x));
const mem = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), m }; };

test('快捷键总表：每条都有键、说明、分组，id 不重复；分组按出现顺序', () => {
  const ids = U.KEYS.map((k) => k.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const k of U.KEYS) assert.ok(k.keys && k.label && k.group, k.id);
  assert.deepEqual(plain(U.keyGroups().map((g) => g.group)), ['到处都能用', '输入框', '任务页', 'Code']);
  // 不占开发者工具和输入法切换的键
  assert.ok(!U.KEYS.some((k) => /Ctrl\+Shift\+[JIC]\b|Ctrl\+Space/.test(k.keys)));
  // 第二批各路新加 / 原有没登记的 Code 键也在表里：文件树、行批注、引用浮条
  for (const id of ['c-tree', 'c-note', 'c-quote']) assert.ok(ids.includes(id), id);
  assert.equal(U.KEYS.find((k) => k.id === 'c-tree').keys, 'Ctrl+Shift+Y');
});

test('新加的键：Alt+J 下一件、Ctrl+/ 或 ? 打开一览、Ctrl+数字开左栏第几项；输入法组字、多按修饰键都不认', () => {
  const k = (o) => ({ key: '', code: '', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, isComposing: false, keyCode: 0, ...o });
  assert.equal(U.keyOf(k({ altKey: true, key: 'j', code: 'KeyJ' })).id, 'next-need');
  assert.equal(U.keyOf(k({ altKey: true, key: '∆', code: 'KeyJ' })).id, 'next-need', 'Mac 上 Alt 改了字符也认');
  assert.equal(U.keyOf(k({ altKey: true, shiftKey: true, key: 'J', code: 'KeyJ' })), null);
  assert.equal(U.keyOf(k({ ctrlKey: true, key: '/', code: 'Slash' })).id, 'keys');
  assert.deepEqual(plain(U.keyOf(k({ key: '?', shiftKey: true }))), { id: 'keys', bare: true });
  assert.deepEqual(plain(U.keyOf(k({ ctrlKey: true, key: '3', code: 'Digit3' }))), { id: 'row', n: 3 });
  assert.equal(U.keyOf(k({ ctrlKey: true, key: '0', code: 'Digit0' })), null);
  assert.equal(U.keyOf(k({ ctrlKey: true, shiftKey: true, key: '#', code: 'Digit3' })), null);
  assert.equal(U.keyOf(k({ ctrlKey: true, key: '3', code: 'Digit3', isComposing: true })), null);
  assert.equal(U.keyOf(k({ altKey: true, key: 'j', code: 'KeyJ', keyCode: 229 })), null);
  assert.equal(U.keyOf(k({ ctrlKey: true, key: 'k', code: 'KeyK' })), null, 'Ctrl+K 留给搜索');
});

test('下一件要处理的：当前之后第一件、到头绕回、当前不在就第一件、空就没有', () => {
  assert.equal(U.nextNeed(['a', 'b', 'c'], 'b'), 'c');
  assert.equal(U.nextNeed(['a', 'b', 'c'], 'c'), 'a');
  assert.equal(U.nextNeed(['a', 'b'], 'x'), 'a');
  assert.equal(U.nextNeed(['a'], 'a'), 'a');
  assert.equal(U.nextNeed([], 'a'), '');
});

test('禁用原因：禁用时写进悬停提示和读屏描述，能点了还原原来的提示；禁用期间别处改过提示就不盖回', () => {
  const attrs = {};
  const b = { dataset: {}, title: '发出去', disabled: false, setAttribute: (k, v) => { attrs[k] = v; }, removeAttribute: (k) => { delete attrs[k]; } };
  U.whyOff(b, '先写点什么');
  assert.equal(b.disabled, true); assert.equal(b.title, '先写点什么'); assert.equal(attrs['aria-description'], '先写点什么');
  U.whyOff(b, '正在发送…');
  assert.equal(b.title, '正在发送…');
  U.whyOff(b, '');
  assert.equal(b.disabled, false); assert.equal(b.title, '发出去'); assert.equal(attrs['aria-description'], undefined);
  U.whyOff(b, '没登录'); b.title = '别处新写的';
  U.whyOff(b, null);
  assert.equal(b.title, '别处新写的');
  // 从来没被它禁用过的按钮，启用时不动提示
  const c = { dataset: {}, title: '原样', disabled: true };
  U.whyOff(c, false);
  assert.equal(c.title, '原样'); assert.equal(c.disabled, false);
});

test('弹窗草稿存取：7 天过期、最多 30 份、空的直接删', () => {
  const s = mem(), now = 1e12;
  U.dlgDraftPut('a', { 'n:x': '1' }, now, s);
  assert.deepEqual(plain(U.dlgDraftGet('a', now, s)), { 'n:x': '1' });
  assert.equal(U.dlgDraftGet('a', now + U.DLG_TTL + 1, s), null);
  U.dlgDraftPut('a', {}, now, s);
  assert.equal(s.getItem(U.DLG_KEY), null);
  for (let i = 0; i < 35; i++) U.dlgDraftPut('k' + i, { 'n:x': String(i) }, now + i, s);
  const all = JSON.parse(s.getItem(U.DLG_KEY));
  assert.equal(Object.keys(all).length, U.DLG_MAX);
  assert.ok(!all.k0 && all.k34, '挤掉最旧的');
  s.setItem(U.DLG_KEY, '坏的');
  assert.equal(U.dlgDraftGet('a', now, s), null);
});

// ---- dlgDraft 用的假弹窗 ----
function fakeDialog(fields, rect = { left: 100, right: 500, top: 100, bottom: 400 }) {
  const ls = {};
  const prepended = [];
  const form = { prepend: (x) => prepended.unshift(x) };
  const d = {
    open: true, _lpDraft: null,
    querySelectorAll: () => fields, querySelector: (s) => (s === 'form' ? form : null),
    addEventListener: (t, f) => (ls[t] ||= []).push(f), removeEventListener: (t, f) => { ls[t] = (ls[t] || []).filter((x) => x !== f); },
    getBoundingClientRect: () => rect,
    close() { if (!this.open) return; this.open = false; (ls.close || []).slice().forEach((f) => f({})); },
    fire: (t, e) => (ls[t] || []).slice().forEach((f) => f(e)),
    count: () => Object.values(ls).reduce((n, a) => n + a.length, 0),
    prepended,
  };
  return d;
}
function field(name, value, extra = {}) {
  const f = { name, id: '', tagName: 'INPUT', type: 'text', value, readOnly: false, events: [], closest: () => null, dispatchEvent(e) { this.events.push(e.type); }, focus() {}, ...extra };
  return f;
}
function domCtx() {
  const made = [];
  const document = { createElement: () => { const el = { className: '', innerHTML: '', attrs: {}, setAttribute(k, v) { this.attrs[k] = v; }, removed: false, remove() { this.removed = true; },
    btnClick: null, querySelector() { const self = this; return { addEventListener: (t, f) => { self.btnClick = f; } }; } }; made.push(el); return el; } };
  return { document, made };
}

test('弹窗草稿：Esc 关掉存改过的字，下次打开同一个对象自动填回并出「已恢复草稿 · 清空」；提交成功清掉', () => {
  const s = mem(), { document, made } = domCtx();
  const L = load({ document });
  let a = field('title', '旧标题'), b = field('note', ''), pw = field('pw', '', { type: 'password' }), ck = field('ack', 'on', { type: 'checkbox' });
  let d = fakeDialog([a, b, pw, ck]);
  L.dlgDraft(d, 'rename', { store: s });
  a.value = '新标题'; b.value = '写了一半'; pw.value = 'secret';
  d.fire('cancel', { defaultPrevented: false }); d.close();
  assert.equal(d.count(), 0, '关了就摘监听');
  const saved = JSON.parse(s.getItem(L.DLG_KEY));
  const [key] = Object.keys(saved);
  assert.match(key, /^rename\|/);
  assert.deepEqual(saved[key].v, { 'n:title': '新标题', 'n:note': '写了一半' }, '密码、勾选不存');

  a = field('title', '旧标题'); b = field('note', '');
  d = fakeDialog([a, b]);
  const api = L.dlgDraft(d, 'rename', { store: s });
  assert.equal(a.value, '新标题'); assert.equal(b.value, '写了一半');
  assert.deepEqual(a.events, ['input', 'change'], '填回后让依赖它的界面跟着更新');
  assert.equal(made.length, 1); assert.match(made[0].innerHTML, /已恢复草稿 · <button[^>]*>清空<\/button>/);
  assert.equal(d.prepended[0], made[0]);
  // 清空：回到打开时的样子，草稿删掉
  made[0].btnClick();
  assert.equal(a.value, '旧标题'); assert.equal(b.value, ''); assert.equal(made[0].removed, true);
  assert.equal(s.getItem(L.DLG_KEY), null);
  // 再写、提交成功
  a.value = '又改了'; api.done(); d.close();
  assert.equal(s.getItem(L.DLG_KEY), null);
});

test('弹窗草稿：下拉框默认项变了（如新加了项目）照样恢复，下拉框里选过的值也填回', () => {
  const s = mem(), { document } = domCtx();
  const L = load({ document });
  const sel = (v) => field('project', v, { tagName: 'SELECT', type: 'select-one' });
  let t = field('title', ''), p = sel('proj-a'); let d = fakeDialog([t, p]);
  L.dlgDraft(d, 'board-new', { store: s }); t.value = '写了一半'; d.fire('cancel', {}); d.close();
  t = field('title', ''); p = sel('proj-b'); d = fakeDialog([t, p]);
  L.dlgDraft(d, 'board-new', { store: s });
  assert.equal(t.value, '写了一半', '默认项目从 a 变成 b，新单草稿还在');
  assert.equal(p.value, 'proj-b', '没改过的下拉框不动');
});

test('弹窗草稿：不同对象（打开时内容不同）各记各的；代码自己 close() 当成提交成功；什么都没改不存', () => {
  const s = mem(), { document } = domCtx();
  const L = load({ document });
  let a = field('title', 'A 单'); let d = fakeDialog([a]);
  L.dlgDraft(d, 'rename', { store: s }); a.value = 'A 改'; d.fire('cancel', {}); d.close();
  const b = field('title', 'B 单'); d = fakeDialog([b]);
  L.dlgDraft(d, 'rename', { store: s });
  assert.equal(b.value, 'B 单', 'A 的草稿不填进 B');
  b.value = 'B 改'; d.close(); // 没按 Esc、没点遮罩：当成提交成功
  assert.equal(Object.keys(JSON.parse(s.getItem(L.DLG_KEY))).length, 1, '只剩 A 的');
  a = field('title', 'A 单'); d = fakeDialog([a]);
  L.dlgDraft(d, 'rename', { store: s }); d.fire('cancel', {}); a.value = 'A 改'; d.close();
  assert.equal(a.value, 'A 改');
  const c = field('title', 'C 单'); d = fakeDialog([c]);
  L.dlgDraft(d, 'rename', { store: s }); d.fire('cancel', {}); d.close();
  assert.equal(Object.keys(JSON.parse(s.getItem(L.DLG_KEY))).length, 1, '没改的不存');
});

test('弹窗草稿：按下和松开都在框外才当点遮罩并关掉；点关闭类按钮也存；看着像密钥的不存', async () => {
  const s = mem(), { document } = domCtx();
  const L = load({ document });
  const a = field('note', ''); let d = fakeDialog([a]);
  L.dlgDraft(d, 'x', { store: s, closers: '[data-f="close"]' });
  a.value = '写了';
  d.fire('pointerdown', { target: { closest: () => null }, clientX: 200, clientY: 200 }); // 框里按下
  d.fire('click', { target: d, clientX: 50, clientY: 50 }); // 框外松开
  assert.equal(d.open, true, '在框里拖选到框外不关');
  await new Promise((r) => setTimeout(r, 0)); // guard:ok 让出一轮事件循环（等 0ms 定时器先跑），不是按时间等
  d.fire('pointerdown', { target: d, clientX: 50, clientY: 50 });
  d.fire('click', { target: d, clientX: 50, clientY: 50 });
  assert.equal(d.open, false);
  assert.equal(Object.values(JSON.parse(s.getItem(L.DLG_KEY)))[0].v['n:note'], '写了');

  const b = field('note2', ''); d = fakeDialog([b]);
  L.dlgDraft(d, 'y', { store: s, closers: '[data-f="close"]' });
  b.value = 'sk-ant-api03-' + 'x'.repeat(40);
  d.fire('click', { target: { closest: (sel) => (sel === '[data-f="close"]' ? {} : null) } }); d.close();
  assert.ok(!Object.keys(JSON.parse(s.getItem(L.DLG_KEY))).some((k) => k.startsWith('y|')), '密钥不进草稿');
});

test('弹窗草稿：同一个弹窗换内容前 park 存下改动，done 之后 park 不再存', () => {
  const s = mem(), { document } = domCtx();
  const L = load({ document });
  const a = field('c', ''); const d = fakeDialog([a]);
  let api = L.dlgDraft(d, 'board:detail:1', { store: s });
  a.value = '评论写了一半'; api.park();
  assert.equal(d.count(), 0);
  assert.equal(Object.keys(JSON.parse(s.getItem(L.DLG_KEY))).length, 1);
  const a2 = field('c', ''); const d2 = fakeDialog([a2]);
  api = L.dlgDraft(d2, 'board:detail:1', { store: s });
  assert.equal(a2.value, '评论写了一半');
  api.done(); api.park();
  assert.equal(s.getItem(L.DLG_KEY), null);
});

test('做完了 / 等你确认：单变成合入 / 做完 / 失败、Code 停下、新的需要你处理；读失败那类不比；告知类不提醒', () => {
  const p = U.noteSnap({
    jobs: [{ id: 'j1', status: 'running', title: '修登录' }, { id: 'j2', status: 'running', title: '写文档' }, { id: 'j3', status: 'awaiting' }],
    sessions: [{ id: 's1', running: true, title: '重构' }],
    needs: [{ kind: 'approve', id: 'j3', title: '等批准' }],
  });
  const c = U.noteSnap({
    jobs: [{ id: 'j1', status: 'done', title: '修登录' }, { id: 'j2', status: 'failed', title: '写文档' }, { id: 'j3', status: 'applied' }, { id: 'j4', status: 'running' }],
    sessions: [{ id: 's1', running: false, title: '重构' }],
    needs: [{ kind: 'approve', id: 'j3' }, { kind: 'code-approve', id: 's9', title: '要跑命令' }, { kind: 'failed', id: 'j2' }, { kind: 'notice', id: 'n1' }, { kind: 'pipe', id: 'p1', job: 'j5', title: '流程等你' }],
  });
  const ev = plain(U.noteDiff(p, c));
  assert.deepEqual(ev.map((e) => [e.cat, e.kind, e.id]), [
    ['done', 'job', 'j1'], ['done', 'job', 'j2'], ['done', 'job', 'j3'], ['done', 'code', 's1'], ['wait', 'code-approve', 's9'], ['wait', 'pipe', 'j5'],
  ]);
  assert.equal(ev[1].bad, true);
  assert.equal(ev[4].code, true);
  // 第一次读到（没有上一份）不提醒；这一次某类没读到也不提醒
  assert.deepEqual(plain(U.noteDiff(null, c)), []);
  assert.deepEqual(plain(U.noteDiff(p, U.noteSnap({ needs: [] })).filter((e) => e.cat === 'done')), [], '这次没读到单和会话：不算它们变了');
});

test('提醒文字：一件说清是什么，好几件合成一条、最多列 6 行', () => {
  const one = U.noteText([{ cat: 'done', what: '做完了', title: '修登录' }]);
  assert.deepEqual(plain(one), { title: '回环 · 做完了', body: '做完了：修登录' });
  const bad = U.noteText([{ cat: 'done', what: '没做成', bad: true, title: '写文档' }]);
  assert.equal(bad.title, '回环 · 没做成');
  const w = U.noteText([{ cat: 'wait', kind: 'approve', title: '修登录' }], (k) => (k === 'approve' ? '等你批准' : ''));
  assert.deepEqual(plain(w), { title: '回环 · 等你确认', body: '等你批准：修登录' });
  const many = U.noteText(Array.from({ length: 8 }, (_, i) => ({ cat: 'done', what: '做完了', title: 't' + i })));
  assert.equal(many.title, '回环 · 8 件事');
  assert.equal(many.body.split('\n').length, 7);
  assert.match(many.body, /还有 2 件$/);
});
