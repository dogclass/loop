'use strict';
// D6：派单区 3 秒重画时，拿在手上的下拉框（有焦点 = 可能正展开着）不整个换节点
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC = fs.readFileSync(path.join(__dirname, '../../local/public/flow.js'), 'utf8');
const AT = SRC.indexOf('function flSetHtml(');
const FN = SRC.slice(AT, SRC.indexOf('\n}', AT) + 2);

function parse(html) {
  return [...html.matchAll(/<option([^>]*)>([^<]*)<\/option>/g)].map(([, attrs, text]) => ({
    value: (attrs.match(/value="([^"]*)"/) || [, ''])[1], disabled: /\bdisabled\b/.test(attrs), textContent: text,
  }));
}
function select() {
  const ls = {};
  const el = {
    tagName: 'SELECT', options: [], value: '', writes: 0,
    get innerHTML() { return this.options.map(o => `<option value="${o.value}"${o.disabled ? ' disabled' : ''}>${o.textContent}</option>`).join(''); },
    set innerHTML(h) { this.writes++; this.options = parse(h); if (!this.options.some(o => o.value === this.value)) this.value = this.options[0]?.value ?? ''; },
    addEventListener(t, f) { (ls[t] ||= []).push(f); },
    removeEventListener(t, f) { ls[t] = (ls[t] || []).filter(x => x !== f); },
    fire(t) { [...(ls[t] || [])].forEach(f => f()); },
    count: (t) => (ls[t] || []).length,
  };
  return el;
}
function env() {
  const document = { activeElement: null, createElement: () => select() };
  const ctx = vm.createContext({ document });
  vm.runInContext(FN, ctx);
  return { ctx, document };
}
const opt = (v, t, d) => `<option value="${v}"${d ? ' disabled' : ''}>${t}</option>`;

test('没拿在手上：内容变了照常重写，没变不重写', () => {
  const { ctx } = env(); const el = select();
  assert.equal(ctx.flSetHtml(el, opt('a', 'A') + opt('b', 'B')), true);
  assert.equal(ctx.flSetHtml(el, opt('a', 'A') + opt('b', 'B')), false);
  assert.equal(el.writes, 1);
});

test('拿在手上、选项没变只改了字：原地改字和可选状态，节点不换，选择不丢', () => {
  const { ctx, document } = env(); const el = select();
  ctx.flSetHtml(el, opt('codex', 'Codex') + opt('claude', 'Claude'));
  const first = el.options[0];
  el.value = 'claude'; document.activeElement = el;
  assert.equal(ctx.flSetHtml(el, opt('codex', 'Codex（可能没登录）') + opt('claude', 'Claude', true)), false);
  assert.equal(el.writes, 1);
  assert.equal(el.options[0], first);
  assert.equal(el.options[0].textContent, 'Codex（可能没登录）');
  assert.equal(el.options[1].disabled, true);
  assert.equal(el.value, 'claude');
  // 之后同样内容再来不算变化
  assert.equal(ctx.flSetHtml(el, opt('codex', 'Codex（可能没登录）') + opt('claude', 'Claude', true)), false);
});

test('拿在手上、选项变了：先记着，选完或离开再换，手上的选择还在就留住', () => {
  const { ctx, document } = env(); const el = select();
  ctx.flSetHtml(el, opt('codex', 'Codex') + opt('claude', 'Claude'));
  el.value = 'claude'; document.activeElement = el;
  assert.equal(ctx.flSetHtml(el, opt('codex', 'Codex') + opt('claude', 'Claude') + opt('agy', '反重力')), false);
  assert.equal(ctx.flSetHtml(el, opt('codex', 'Codex') + opt('claude', 'Claude') + opt('agy', '反重力') + opt('opencode', 'OpenCode')), false);
  assert.equal(el.writes, 1);
  assert.equal(el.count('blur'), 1, '只挂一次');
  el.fire('change');
  assert.equal(el.writes, 2);
  assert.deepEqual(el.options.map(o => o.value), ['codex', 'claude', 'agy', 'opencode'], '换成最后一次的内容');
  assert.equal(el.value, 'claude');
  assert.equal(el.count('blur') + el.count('change'), 0, '换完摘掉监听');
});

test('等着换的时候被别处直接写过：不再用旧的待换内容', () => {
  const { ctx, document } = env(); const el = select();
  ctx.flSetHtml(el, opt('a', 'A'));
  document.activeElement = el;
  ctx.flSetHtml(el, opt('a', 'A') + opt('b', 'B'));
  document.activeElement = null;
  ctx.flSetHtml(el, opt('c', 'C'));
  el.fire('blur');
  assert.deepEqual(el.options.map(o => o.value), ['c']);
});
