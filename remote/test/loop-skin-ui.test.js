'use strict';
// skin.js 的「长说明收成一行」：经典控制台照旧收；回环里不收、也不挂全页 MutationObserver（定案 C2）
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC = fs.readFileSync(path.join(__dirname, '../../local/public/skin.js'), 'utf8');

function run(loop) {
  const hint = {
    dataset: {}, id: '', attrs: {}, classList: { set: new Set(), add(...c) { c.forEach(x => this.set.add(x)); }, remove() {}, toggle() {}, contains: () => false },
    textContent: '这是一段很长的说明文字，用来确认会不会被收成一行显示，超过三十六个字才会收起来。',
    querySelector: () => null, closest: () => null, setAttribute(k, v) { this.attrs[k] = v; }, removeAttribute() {},
  };
  const wrap = {
    className: '', innerHTML: '',
    querySelector: (s) => ({ checked: false, hidden: true, addEventListener() {}, setAttribute() {}, focus() {}, querySelector: () => null, s }),
    querySelectorAll: () => [], contains: () => false,
  };
  let observers = 0;
  const document = {
    documentElement: { dataset: {}, hasAttribute: (a) => a === 'data-loop' && loop },
    querySelector: (s) => (s === '.nav .brand' ? { append() {} } : s === 'main' ? {} : null),
    querySelectorAll: (s) => (s.includes('.page p.small') ? [hint] : []),
    createElement: () => wrap,
    addEventListener() {},
    body: {},
  };
  const ctx = vm.createContext({
    document, localStorage: { getItem: () => null, setItem() {} },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    MutationObserver: class { constructor() { observers++; } observe() {} },
    setTimeout, clearTimeout,
  });
  vm.runInContext(SRC, ctx);
  return { folded: hint.dataset.fold === '1', observers };
}

test('经典控制台：长说明照旧收成一行，并监听新内容', () => {
  const r = run(false);
  assert.equal(r.folded, true);
  assert.equal(r.observers, 1);
});

test('回环：长说明不收，也不挂全页 MutationObserver', () => {
  const r = run(true);
  assert.equal(r.folded, false);
  assert.equal(r.observers, 0);
});
