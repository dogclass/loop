'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fixture, deferred } = require('./helpers/loop-window.js');

function page() {
  const h = fixture({
    FL: { nodes: [{ name: 'local-pc', projects: [{ id: 'a', path: '/原处' }, { id: 'b', path: '/另一处' }], executors: [{ id: 'codex' }] }] },
    LPT: { mode: 'sched', page() {} }, Option: class { constructor(label, value) { Object.assign(this, { label, value }); } },
    vps: async () => ({ list: [] }), loadFlow() {},
  });
  h.ctx.S.features.codeMode = true;
  const p = h.load('sched', 'SC, rowHtml, paint, load, act, openForm, jobOptions, projOpts');
  const item = { title: '周报', id: 'one', when: { days: [1, 3, 5], at: '09:00' }, on: true, lastJob: 'old',
    job: { prompt: '整理', node: 'local-pc', project: 'a', executor: 'codex', model: '选好的模型', effort: 'high', account: '同事', subdir: '报告', mode: 'read' } };
  return { ...h, ...p, item, el: h.add('lp-pg') };
}
test('定时任务首读失败先让人重试，保留已有列表，早发晚到的响应作废', async () => {
  const h = page(), old = deferred();
  h.ctx.vps = async () => { throw Error('断开'); };
  await h.load(); assert.match(h.el.innerHTML, /重新读取/); assert.doesNotMatch(h.el.innerHTML, /暂无定时任务|每日代码体检/);
  h.ctx.vps = () => old.promise; const early = h.load(true);
  h.ctx.vps = async () => ({ list: [h.item] });
  await h.act({ dataset: { sc: 'retry' } }); old.resolve({ list: [] }); await early;
  h.ctx.vps = async () => ({}); await h.load(true);
  assert.match(h.el.innerHTML, /上次读到的/);
  for (const label of ['暂停「周报」', '「周报」更多操作', '查看「周报」上次的结果']) assert.ok(h.el.innerHTML.includes(label));
});
test('立即运行重复点击、同时点暂停只提交一次，返回前切页不抢走焦点', async () => {
  const h = page(), pending = deferred(), calls = [];
  h.SC.list = [h.item]; h.ctx.lpCode = { openSess: () => calls.push('跳走') };
  h.ctx.vps = (url, opts) => { if (opts) { calls.push(opts.body.action); return pending.promise; } return { list: [h.item] }; };
  const run = sc => h.act({ dataset: { sc, id: h.item.id } });
  const first = run('run'); await run('run'); await run('toggle');
  assert.match(h.el.innerHTML, /role="switch"[^>]*disabled/);
  h.ctx.LPT.mode = 'chat'; pending.resolve({ code: '新会话' }); await first;
  assert.deepEqual(calls, ['run']); assert.equal(h.SC.busy.size, 0);
});
test('Code 模式的定时任务页点「上次」或「与 Claude 一起创建」，先切到 Flow 再打开', async () => {
  const h = page(), calls = [];
  h.ctx.lpSetApp = m => calls.push('切到 ' + m);
  Object.assign(h.ctx.LPT, { open: id => calls.push('打开 ' + id), compose: () => calls.push('主控对话') });
  await h.act({ dataset: { sc: 'last', job: 'old' } });
  await h.act({ dataset: { sc: 'with-claude' } });
  assert.deepEqual(calls, ['切到 flow', '打开 old', '切到 flow', '主控对话']);
});
test('定时任务页重画后键盘焦点回到同一个按钮；按钮正忙时等忙完再放回去', async () => {
  const h = page(), doc = h.ctx.document, asked = [], pending = deferred();
  h.SC.list = [h.item]; h.SC.at = Date.now();
  const btn = (disabled) => { const b = { disabled, focus() { doc.activeElement = b; } }; return b; };
  let next = btn(false);
  const old = { tagName: 'BUTTON', attributes: [{ name: 'type', value: 'button' }, { name: 'data-sc', value: 'menu' }, { name: 'data-v', value: 'filter' }] };
  h.el.contains = x => x === old; h.el.querySelector = sel => { asked.push(sel); return next; };
  doc.activeElement = old;
  await h.act({ dataset: { sc: 'menu', v: 'filter' } });
  assert.equal(asked.at(-1), 'button[data-sc="menu"][data-v="filter"]');
  assert.equal(doc.activeElement, next, '打开筛选菜单后焦点还在筛选按钮上，Tab 能进菜单');

  const sw = { tagName: 'BUTTON', attributes: [{ name: 'data-sc', value: 'toggle' }, { name: 'data-id', value: 'one' }] };
  h.el.contains = x => x === sw; doc.activeElement = sw; next = btn(true);
  h.ctx.vps = (url, opts) => (opts ? pending.promise : { list: [h.item] });
  const busy = h.act({ dataset: { sc: 'toggle', id: 'one' } });
  assert.equal(doc.activeElement, sw, '开关忙着（禁用）时不硬放焦点');
  doc.activeElement = doc.body; next = btn(false);
  pending.resolve({ next: 0 }); await busy;
  assert.equal(asked.at(-1), 'button[data-sc="toggle"][data-id="one"]');
  assert.equal(doc.activeElement, next, '忙完放回开关上');
});
test('搜索框用输入法组字时不重画（不换掉输入框），组完字再按结果筛', () => {
  const h = page(), fire = (k, target) => h.events[k].forEach(fn => fn({ target }));
  h.SC.list = [h.item]; h.SC.at = Date.now(); h.SC.searching = true; h.SC.q = '';
  h.SC.html = ''; h.paint(h.el);
  const q = h.add('lpsc-q'); q.focus();
  const before = h.el.innerHTML;
  fire('compositionstart', q);
  q.value = 'zhou'; fire('input', q);
  assert.equal(h.el.innerHTML, before, '组字中不换掉搜索框');
  q.value = '周报'; fire('compositionend', q);
  assert.equal(h.SC.composing, false);
  assert.match(h.el.innerHTML, /value="周报"/);
  q.value = '周报x'; fire('input', q);
  assert.match(h.el.innerHTML, /value="周报x"/, '不用输入法时照常跟着打字筛');
  const esc = extra => h.events.keydown.forEach(fn => fn({ key: 'Escape', target: q, ...extra }));
  esc({ isComposing: true }); esc({ keyCode: 229 });
  assert.equal(h.SC.searching, true, '组字时按 Esc 只取消拼音，不关搜索栏');
  esc({}); assert.equal(h.SC.searching, false);
});
async function dialog(h) {
  const events = {}, parts = { form: h.add('form') }, f = parts.form;
  const dlg = h.add('dialog', { addEventListener(k, fn) { events[k] = fn; }, showModal() {}, close() { events.close(); },
    querySelector(k) { return parts[k] ||= h.add(k); } });
  h.ctx.document.createElement = () => dlg;
  const j = h.item.job;
  for (const [k, value] of Object.entries({ name: '周报新标题', prompt: j.prompt, mode: 'read', check: '', exec: '', target: j.node + '/' + j.project,
    freq: 'custom', at: '08:00', mins: '60', kind: h.item.kind || 'job', perm: 'ask' })) f[k] = h.add(k, { value });
  f.perm.options = ['auto', 'ask', 'plan'].map(value => ({ value }));
  f.exec.replaceChildren = (...opts) => { f.exec.options = opts; f.exec.value = opts[0]?.value || ''; };
  f.exec.prepend = opt => f.exec.options.unshift(opt);
  f.querySelector = dlg.querySelector; f.addEventListener = (k, fn) => { events[k] = fn; };
  const original = h.add('fl-target', { value: 'local-pc/b' }); h.SC.list = [h.item];
  await h.openForm({ id: 'one' });
  return { f, dlg, events, original, parts, change: name => events.change({ target: { name } }), submit: () => events.submit({ preventDefault() {} }),
    retry: () => events.click({ target: { closest: s => s.includes('retry') } }) };
}
test('定时改标题留住日期、子目录、模型和账号，不修改派单目录，保存前重新核对', async () => {
  const h = page(), saves = [];
  h.ctx.vps = async (_, opts) => { if (!opts) return { list: [] }; saves.push(opts.body); return { id: 'one' }; };
  const { dlg, submit, original, parts } = await dialog(h);
  assert.match(dlg.innerHTML, /value="custom" selected>每周一、周三、周五/);
  assert.equal(original.value, 'local-pc/b');
  h.ctx.FL.nodes[0].projects[0].path = '/移动后'; await submit(); assert.match(parts['.lpsc-ferr'].textContent, /文件夹已变动/);
  h.ctx.FL.nodes[0].projects[0].path = '/原处'; await submit();
  assert.equal(saves.length, 1); const body = saves[0];
  assert.equal(body.account, '同事'); assert.equal(body.model, '选好的模型'); assert.equal(body.effort, 'high');
  assert.equal(body.project, 'a'); assert.equal(body.subdir, '报告'); assert.deepEqual([...body.days], [1, 3, 5]);
});
test('移除原目录不能回落到另一个，改选后不复用子路径', async () => {
  const h = page(), saves = []; h.ctx.FL.nodes[0].projects.shift();
  h.ctx.vps = async (_, opts) => { if (opts) saves.push(opts.body); return { list: [] }; };
  const { f, submit, change, dlg } = await dialog(h);
  assert.match(dlg.innerHTML, /原文件夹已不可用/); await submit(); assert.equal(saves.length, 0);
  f.target.value = 'local-pc/b'; change('target'); await submit(); assert.equal(saves[0].subdir, '');
});
test('弹窗里拖选文字、松手落到框外不关弹窗；按下松开都在遮罩上才关', async () => {
  const h = page(); h.ctx.vps = async () => ({ list: [] });
  const { dlg, events } = await dialog(h);
  let closed = 0; events.close = () => { closed++; };
  const inside = { closest: () => null };
  events.mousedown({ target: inside }); events.click({ target: dlg });
  assert.equal(closed, 0, '从框里拖出来松手不算点遮罩');
  events.mousedown({ target: dlg }); events.click({ target: dlg });
  assert.equal(closed, 1);
});
test('间隔分钟填小了再切回定点，藏起来的分钟框不再挡住保存', async () => {
  const h = page(); h.ctx.vps = async () => ({ list: [] });
  const { f, change } = await dialog(h);
  assert.equal(f.mins.disabled, true); assert.equal(f.at.disabled, false);
  f.freq.value = 'every'; change('freq');
  assert.equal(f.mins.disabled, false); assert.equal(f.at.disabled, true);
  f.mins.value = '5'; f.freq.value = 'daily'; change('freq');
  assert.equal(f.mins.disabled, true, '隐藏的分钟框不参加表单校验'); assert.equal(f.at.disabled, false);
});
test('定时 Code 检测失败可重读，问我不可用不能改成自动，另一台电脑的路径不传给本机', async () => {
  const h = page(), saves = []; let reads = 0;
  h.item.kind = 'code'; h.item.job.permMode = 'ask';
  h.ctx.FL.nodes.push({ name: '另一台', projects: [{ id: 'a', path: '/原处' }] });
  h.ctx.vps = async (url, opts) => {
    if (opts) { saves.push(opts.body); return { id: 'one' }; }
    if (!url.includes('caps')) return { list: [] };
    if (++reads === 1) throw Error();
    return { executors: [{ id: 'codex', available: true, permModes: { auto: { supported: true }, ask: { supported: false }, plan: { supported: true } } }] };
  };
  const { retry, submit, change, f, parts } = await dialog(h);
  assert.equal(f.exec.disabled, true); await submit(); assert.equal(saves.length, 0);
  await retry(); assert.equal(reads, 2); assert.equal(f.perm.value, 'ask'); await submit();
  assert.match(parts['.lpsc-ferr'].textContent, /权限/); assert.equal(saves.length, 0);
  f.target.value = '另一台/a'; change('target'); await submit(); assert.equal(saves.length, 0);
  f.target.value = 'local-pc/a'; change('target'); await new Promise(resolve => setImmediate(resolve));
  f.perm.value = 'plan'; change('perm'); await submit();
  assert.equal(saves[0].permMode, 'plan'); assert.equal(saves[0].model, '选好的模型');
});

test('U68 模板页按实际任务命名并前置文档日常例子，预留视频分组且不加四个视频模板', () => {
  const h = page();
  h.SC.tab = 'tpl';
  h.SC.list = [];
  h.paint(h.el);
  const html = h.el.innerHTML;
  assert.match(html, /data-tpl-group="docs"[\s\S]*整理文档[\s\S]*批量改名[\s\S]*写周报/);
  assert.match(html, /data-tpl-group="video"[^>]*hidden/);
  assert.doesNotMatch(html, /降噪|拼接|改尺寸|加字幕/);
  assert.doesNotMatch(html, /每日代码体检|TODO 清点/);
  // 文档分组排在代码分组之前
  assert.ok(html.indexOf('data-tpl-group="docs"') < html.indexOf('data-tpl-group="code"'));
});

test('⑥-1 新建定时任务记住的执行者不可用时自动换第一项，权限提示更新为暂不自动存底', async () => {
  const h = page();
  h.ctx.store = { get: (k) => (k === 'flExec' ? 'opencode:deepseek' : '') };
  const events = {}, parts = { form: h.add('form') }, f = parts.form;
  const dlg = h.add('dialog', {
    addEventListener(k, fn) { events[k] = fn; }, showModal() {}, close() { events.close?.(); },
    querySelector(k) { return parts[k] ||= h.add(k); },
  });
  h.ctx.document.createElement = () => dlg;
  for (const [k, value] of Object.entries({ name: '', prompt: '', mode: 'read', check: '', exec: '', target: 'local-pc/a',
    freq: 'daily', at: '09:00', mins: '60', kind: 'job', perm: 'ask' })) f[k] = h.add(k, { value });
  f.perm.options = ['auto', 'ask', 'plan'].map(value => ({ value }));
  f.exec.replaceChildren = (...opts) => { f.exec.options = opts; f.exec.value = opts[0]?.value || ''; };
  f.exec.prepend = opt => f.exec.options.unshift(opt);
  f.querySelector = dlg.querySelector; f.addEventListener = (k, fn) => { events[k] = fn; };
  await h.openForm();
  assert.equal(f.exec.value, 'codex', '新建任务记住的按量执行者不适用时自动换第一个可用项');
  assert.match(dlg.innerHTML, /暂不自动存底/);
  assert.doesNotMatch(dlg.innerHTML, /普通文件夹不能撤销/);
});
