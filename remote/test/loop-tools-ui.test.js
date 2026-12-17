'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fixture, deferred } = require('./helpers/loop-window.js');
const table = node => ({ node, matrix: [{ key: '同名', name: '工具', kind: 'skill', cells: { claude: { status: 'have' } } }] });
function page() {
  const h = fixture({
    FL: { st: { localExec: false }, nodes: [{ name: 'local-pc' }, { name: '另一台' }] },
    LPT: { mode: 'tools', page() {} },
  });
  const p = h.load('tools', 'TL, act, paint, load, rows, syncMachine, curNode, postAck, quickSync');
  p.TL.cat = [];
  return { ...h, ...p, select(name) { p.act({ dataset: { tl: 'node', v: name } }); } };
}
test('电脑列表未到不显示 VPS，选中的电脑消失不改投第一台', async () => {
  const h = page(), calls = [];
  h.ctx.vps = async url => { calls.push(url); return table('local-pc'); };
  const el = h.add('lp-pg');
  h.ctx.FL.st = null; h.ctx.FL.nodes = []; h.paint(el);
  assert.doesNotMatch(el.innerHTML, /VPS/); assert.equal(calls.length, 0);
  h.ctx.FL.nodes = [{ name: 'local-pc' }, { name: '另一台' }]; h.paint(el);
  h.select('另一台'); h.ctx.FL.nodes.pop(); h.paint(el);
  assert.equal(h.curNode(), null); assert.match(el.innerHTML, /找不到原来选的电脑/);
  assert.match(el.innerHTML, /data-tl="node" data-v="local-pc"/);
  assert.equal(h.TL.data, null);
  await h.load(true); assert.equal(calls.length, 2);
});
test('工具对照表绑定电脑，旧回包和标错机器的回复都不能冒充当前结果', async () => {
  const h = page(), first = deferred(), last = deferred();
  h.ctx.vps = url => url.endsWith('local-pc') ? first.promise : last.promise;
  const a = h.load(); h.select('另一台'); const b = h.load();
  last.resolve(table('另一台')); await b; first.resolve(table('local-pc')); await a;
  assert.equal(h.TL.data.node, '另一台');
  h.select('local-pc'); assert.equal(h.rows().length, 0);
  h.ctx.vps = async () => table('另一台'); await h.load();
  assert.equal(h.TL.data, null); assert.match(h.TL.err, /核对/);
});
test('同步等确认时切走又切回、个人仓库再次确认时电脑消失都不继续写', async () => {
  const h = page(), asks = deferred(), posts = [];
  h.ctx.vps = async (url, opts) => {
    if (!opts) return table('local-pc');
    posts.push(opts.body.node); throw Error('个人仓库');
  };
  await h.load();
  h.ctx.ask = () => asks.promise;
  const sync = h.quickSync('同名', 'codex'); h.select('另一台'); h.select('local-pc'); await h.load();
  asks.resolve(true); await sync; assert.deepEqual(posts, []);
  h.ctx.ask = async () => { h.ctx.FL.nodes.shift(); return true; };
  await assert.rejects(h.postAck({ action: 'tools-sync' }, h.TL.target), /电脑已切换/);
  assert.deepEqual(posts, ['local-pc']);
});

test('U68 工具页先给一句结果描述，技术说明收进展开项，点击机器控件可切换电脑', async () => {
  const h = page();
  h.TL.cat = [{ id: 'demo', name: 'feishu-doc', title: '飞书文档', description: '让 AI 直接读取和整理飞书文档', kind: 'mcp', repo: 'owner/feishu-mcp' }];
  h.ctx.vps = async () => ({
    node: 'local-pc',
    matrix: [{ key: 'mcp:feishu-doc', name: 'feishu-doc', kind: 'mcp', command: 'npx', args: ['-y', 'feishu-mcp'], cells: { claude: { status: 'have' } } }],
  });
  const el = h.add('lp-pg');
  await h.load();
  h.paint(el);
  const html = el.innerHTML;
  assert.match(html, /class="lpsc-lead">给 AI 装上额外本领/);
  assert.match(html, /<details class="lptl-tech"><summary>展开查看技术说明/);
  assert.match(html, /让 AI 直接读取和整理飞书文档/);
  assert.match(html, /<details class="lptl-sub-tech"><summary>技术说明<\/summary><small class="mono">npx -y feishu-mcp<\/small><\/details>/);
  // 控件级点击：切换机器按钮并核对当前机器变更
  h.act({ dataset: { tl: 'node', v: '另一台' } });
  assert.equal(h.curNode(), '另一台');
});
test('F5 安装弹窗里上报 / 下架原因框按回车点的是「发送 / 确认下架」，不会隐式提交成安装', () => {
  for (const [flags, name, go] of [[{ nomOn: true, upstream: true }, 'rnote', 'report-go'], [{ pol: true, upstream: false }, 'dreason', 'delist-go']]) {
    const h = fixture({ FL: { st: { localExec: false }, nodes: [{ name: 'local-pc' }] }, LPT: { mode: 'tools', page() {} } });
    const p = h.load('tools', 'TL, syncMachine, openInstall');
    p.TL.cat = []; p.syncMachine(); p.TL.data = {}; Object.assign(p.TL, flags);
    const formOn = {}, clicks = [];
    const form = { addEventListener: (k, fn) => { (formOn[k] ||= []).push(fn); }, querySelectorAll: () => [] };
    const btn = { disabled: false, click: () => clicks.push(go) };
    h.ctx.document.createElement = () => ({ className: '', setAttribute() {}, addEventListener() {}, showModal() {}, close() {},
      querySelector: s => (s === 'form' ? form : s === `[data-f="${go}"]` ? btn : { hidden: true }) });
    p.openInstall({ kind: 'mcp', name: 'demo', id: 'x1', channel: 'stable', status: 'listed', scope: 'catalog', trust: 'official', command: 'npx', args: [] });
    let prevented = 0;
    const press = (target, extra = {}) => formOn.keydown.forEach(fn => fn({ key: 'Enter', target, preventDefault() { prevented++; }, ...extra }));
    press({ name }, { isComposing: true });
    assert.equal(prevented, 0, '组字中的回车留给输入法');
    press({ name });
    assert.equal(prevented, 1); assert.deepEqual(clicks, [go]);
    press({ name: 'env' });
    assert.equal(prevented, 1, '别的框回车照常提交');
  }
});

test('搜索框输入法组字中不改搜索词不重画，选完字（compositionend）再搜', () => {
  const h = page();
  h.TL.v2 = false;
  const box = h.add('lptl-q', { value: 'ni' });
  for (const f of h.events.input) f({ target: box, isComposing: true });
  assert.equal(h.TL.q, '', '组字中不动搜索词');
  box.value = '你';
  for (const f of h.events.compositionend) f({ target: box });
  assert.equal(h.TL.q, '你');
  box.value = '你a';
  for (const f of h.events.input) f({ target: box, isComposing: false });
  assert.equal(h.TL.q, '你a', '普通输入照常');
});
