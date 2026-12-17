'use strict';
// 运行真实页面脚本。测试自行提供接口、元素和时钟，不访问本机服务。
const fs = require('node:fs');
const vm = require('node:vm');
const source = name => fs.readFileSync(require.resolve('../../../local/public/' + name), 'utf8');
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function fixture(extra = {}) {
  const elements = new Map(), store = new Map(), events = {}, notices = [], timers = new Map();
  const on = (key, fn) => (events[key] ||= []).push(fn);
  const document = {
    documentElement: { dataset: { app: 'code' }, hasAttribute: k => k === 'data-loop', classList: { contains: () => false } },
    addEventListener: on, getElementById: k => elements.get(k) || null, querySelector: sel => elements.get(sel.startsWith('#') ? sel.slice(1) : sel) || null,
    querySelectorAll: () => [], body: { append() {} },
  };
  const add = (id, fields = {}) => {
    const el = { id, dataset: {}, style: {}, value: '', textContent: '', hidden: false, innerHTML: '', options: [],
      classList: { add() {}, remove() {}, toggle() {}, contains: () => false }, setAttribute() {}, removeAttribute() {},
      contains: () => false, querySelector: () => null, querySelectorAll: () => [], closest: () => null, addEventListener() {}, append() {},
      dispatchEvent() {}, setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; }, select() {}, focus() { document.activeElement = this; }, remove() { elements.delete(id); }, ...fields };
    elements.set(id, el); return el;
  };
  document.createElement = tag => add(tag);
  let n = 0;
  const ctx = vm.createContext({
    document, addEventListener: on, dispatchEvent() {}, MutationObserver: class { observe() {} }, CSS: { escape: String },
    setTimeout(fn, ms) { timers.set(++n, { fn, ms }); return n; }, clearTimeout: id => timers.delete(id),
    setInterval() {}, clearInterval() {}, requestAnimationFrame: fn => fn(), matchMedia: () => ({ matches: false, addEventListener() {} }),
    URL, URLSearchParams, Event, AbortSignal, navigator: {}, location: {}, innerWidth: 1200, innerHeight: 800,
    localStorage: { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k) },
    toast: (...a) => notices.push(a), ask: async () => null, localAccountPage() {}, S: { st: { edition: 'loop' }, features: {}, page: 'flow', ready: true },
    $: document.querySelector, $$: document.querySelectorAll, ...extra,
  });
  ctx.window = ctx;
  ctx.sessionStorage ||= ctx.localStorage;
  ctx.friendlyErr ||= e => String(e?.message || e);
  const run = (script, filename) => vm.runInContext(script, ctx, { filename });
  const part = (name, from, to) => {
    const s = source(name), a = s.indexOf(from), b = to ? s.indexOf(to, a + 1) : s.length;
    if (a < 0 || b < 0) throw Error('找不到 ' + name + ' 的 ' + from + ' 或 ' + to);
    return run(s.slice(a, b), name);
  };
  // 测试才暴露闭包内的函数，不给产品增加调试接口。
  const load = (name, refs) => {
    const src = source('loop/loop-' + name + '.js');
    run(refs ? src.replace(/\}\)\(\);\s*$/, 'window.testPage = { ' + refs + ' };\n})();') : src, name);
    return ctx.testPage;
  };
  part('app.js', 'const esc =', 'async function api(');
  load('ux');
  return { ctx, run, part, load, add, elements, events, store, notices, timers };
}
module.exports = { fixture, source, deferred };
