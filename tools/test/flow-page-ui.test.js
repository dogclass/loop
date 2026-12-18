'use strict';
// 工作流页（经典控制台和回环共用的 flow.js / team.js / rules.js）前端审查修复的回归。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = name => fs.readFileSync(require.resolve('../../local/public/' + name), 'utf8');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function page(vps, extra = {}) {
  const nodes = new Map(), toasts = [], docListeners = {}, listeners = new Map();
  function $(key) {
    if (!nodes.has(key)) nodes.set(key, { id: key, value: '', textContent: '', innerHTML: '', hidden: false, checked: false, disabled: false,
      dataset: {}, style: {}, classList: { contains: () => false, toggle() {}, add() {}, remove() {} },
      contains: () => false, querySelector: () => null, querySelectorAll: () => [], closest: () => null,
      setAttribute() {}, removeAttribute() {}, addEventListener(name, fn) { listeners.set(key + '/' + name, fn); } });
    return nodes.get(key);
  }
  const document = { hidden: false, hasFocus: () => true, addEventListener(name, fn) { (docListeners[name] ||= []).push(fn); },
    documentElement: { hasAttribute: () => false, classList: { contains: () => false } } };
  const ctx = vm.createContext({ $, $$: () => [], S: { page: 'flow', ready: true, st: {} }, document, Element: class {}, ACTS: {}, esc, vps,
    setTimeout() {}, clearTimeout() {}, setInterval() {}, clearInterval() {}, requestAnimationFrame() {},
    store: { get: (_k, d) => d, set() {} }, fmtTime: String, fmtDay: String, friendlyErr: e => e.message,
    toast: (...a) => toasts.push(a), ask: async () => null, ...extra });
  vm.runInContext(source('jobview.js'), ctx);
  vm.runInContext(source('flow.js'), ctx);
  const run = code => vm.runInContext(code, ctx);
  run('var __orig = { renderNodes, renderFlowExec }; renderNodes = renderFlowMap = renderFlowExec = agCounts = agRenderProj = fcJobEvents = rtLoadRuns = rtRenderPal = () => {}; var RT = { named: true, runs: [] };');
  return { ctx, $, run, toasts, docListeners, listeners };
}
const job = (id, extra = {}) => ({ id, title: '任务 ' + id, status: 'done', executor: 'codex', mode: 'read', cwd: '~/repo', createdAt: 1, risk: [], ...extra });

test('轮询读失败：已有列表时保留列表和展开的详情，只在上面提示一行；第一次就失败才占位', async () => {
  let fail = false;
  const w = page(async route => {
    if (fail) throw Error('连不上');
    if (route.startsWith('/flow/status')) return { jobs: [job('j1')], executors: [{ id: 'codex', name: 'Codex' }], verify: {} };
    if (route.startsWith('/flow/nodes')) return { list: [] };
    return {};
  });
  await w.ctx.loadFlow();
  const list = w.$('#fl-jobs').innerHTML;
  assert.match(list, /任务 j1/);
  assert.equal(w.$('#fl-jobs-err').hidden, true);
  fail = true;
  await w.ctx.loadFlow(true);
  assert.equal(w.$('#fl-jobs').innerHTML, list);
  assert.equal(w.$('#fl-jobs').textContent, '');
  assert.equal(w.$('#fl-jobs-err').hidden, false);
  assert.match(w.$('#fl-jobs-err').textContent, /上次读到的内容。连不上/);
  fail = false;
  await w.ctx.loadFlow(true);
  assert.equal(w.$('#fl-jobs-err').hidden, true);

  const first = page(async () => { throw Error('连不上'); });
  await first.ctx.loadFlow();
  assert.equal(first.$('#fl-jobs').textContent, '读取失败，连不上');
});

test('详情重画时保留改了一半的提交信息和光标', () => {
  const w = page(async () => ({}));
  const fresh = () => ({ value: '默认说明', defaultValue: '默认说明', focus() { w.ctx.document.activeElement = this; }, setSelectionRange(a, b) { this.sel = [a, b]; } });
  let input = fresh(), html = '';
  const el = { dataset: { painted: '1' }, querySelectorAll: () => [], contains: n => n === input,
    querySelector: sel => (sel === '#fl-cm-j1' ? input : null),
    get innerHTML() { return html; }, set innerHTML(v) { html = v; input = fresh(); } };
  w.ctx.__el = el;
  w.run('$ = ((orig) => (k) => k === "#fl-d-j1" ? __el : orig(k))($)');
  w.run("FL.detail.j1 = { id: 'j1', title: '任务', status: 'done', executor: 'codex', mode: 'read', cwd: '~/repo', createdAt: 1, risk: [] }; FL.detailHtml.j1 = 'old';");
  input.value = '改了一半'; input.selectionStart = 2; input.selectionEnd = 2; input.focus();
  w.ctx.flPaint('j1');
  assert.notEqual(html, '');
  assert.equal(input.value, '改了一半');
  assert.equal(w.ctx.document.activeElement, input);
  assert.deepEqual(input.sel, [2, 2]);
  // 没改过、也没在输入的，照新内容来
  w.run("FL.detailHtml.j1 = 'old'");
  w.ctx.document.activeElement = null;
  input.value = input.defaultValue;
  w.ctx.flPaint('j1');
  assert.equal(input.value, '默认说明');
  assert.notEqual(w.ctx.document.activeElement, input);
});

test('单子标题行和改动文件标签能用 Tab 停上去，回车 / 空格当点击', () => {
  const w = page(async () => ({}));
  w.run("FL.st = { jobs: [{ id: 'j1', title: '任务', status: 'done', executor: 'codex', mode: 'read', cwd: '~/repo', createdAt: 1, risk: [] }], executors: [] }");
  w.ctx.renderFlowJobs();
  assert.match(w.$('#fl-jobs').innerHTML, /class="fl-jh" data-act="fl-open" data-id="j1" role="button" tabindex="0" aria-expanded="false"/);
  assert.match(source('flow.js'), /data-act="fl-jump"[^>]*role="button" tabindex="0"/);
  const keydown = w.docListeners.keydown.find(fn => /fl-jh/.test(String(fn)));
  let clicks = 0, prevented = 0;
  const target = { dataset: { act: 'fl-jump', id: 'j1' }, isConnected: true, matches: sel => sel.includes('.fl-files .tag[role="button"]'), click() { clicks++; } };
  for (const key of ['Enter', ' ', 'a']) keydown({ key, target, preventDefault() { prevented++; } });
  keydown({ key: 'Enter', isComposing: true, target, preventDefault() { prevented++; } });
  assert.equal(clicks, 2);
  assert.equal(prevented, 2);
});

test('浮窗关闭按钮的提示：回环里没有「工作流页顶上」的打开按钮，就不提它', () => {
  for (const loop of [false, true]) {
    const w = page(async () => ({}));
    w.ctx.document.documentElement.hasAttribute = k => loop && k === 'data-loop';
    w.run('fwDrag = fwKeepIn = () => {}; FW.show = true; FW.open = false; FW.s = { needs: [], items: [], live: 0 };');
    w.ctx.fwRender();
    const title = /data-act="fw-close" title="([^"]*)"/.exec(w.$('#fw').innerHTML)[1];
    assert.match(title, /会再弹出/);
    assert.equal(/工作流页顶上/.test(title), !loop);
  }
});

test('浮窗「还有 N 条」落到派单记录（待处理所在），回环和「打开工作流」不改去向', () => {
  for (const loop of [false, true]) {
    const w = page(async () => ({}));
    w.ctx.document.documentElement.hasAttribute = k => loop && k === 'data-loop';
    const calls = [];
    w.ctx.go = p => calls.push('go:' + p);
    w.run('agView = (v) => __calls.push("view:" + v)');
    w.ctx.__calls = calls;
    w.ctx.ACTS['fw-go']({ dataset: { v: 'jobs' } });
    w.ctx.ACTS['fw-go']({ dataset: {} });
    assert.deepEqual(calls, loop ? ['go:flow', 'go:flow'] : ['go:flow', 'view:jobs', 'go:flow']);
  }
  assert.match(source('flow.js'), /data-act="fw-go" data-v="jobs">还有 /);
});

test('流水线日志每 5 秒重画：内容没变不动，变了保住往上翻的位置，原来在底部的继续跟到底', () => {
  const w = page(async () => ({}));
  let pre = null, writes = 0, html = '';
  const box = { get innerHTML() { return html; }, set innerHTML(v) { html = v; writes++; pre = /<pre/.test(v) ? { scrollTop: 0, clientHeight: 100, scrollHeight: 1000 } : null; },
    querySelector: sel => (sel === 'pre' ? pre : null) };
  w.ctx.__box = box;
  w.run('$ = ((orig) => (k) => k === "#pp-runs" ? __box : orig(k))($)');
  const run = { id: 'r1', name: '流程', status: 'running', i: 0, steps: [{}], text: ['1. 写'], jobs: [], startedAt: 1, log: '第一行' };
  w.ctx.__run = run;
  w.run('PP.list = []; PP.runs = [__run]; PP.openRun = "r1";');
  w.ctx.renderPipes();
  assert.equal(writes, 1);
  w.ctx.renderPipes();
  assert.equal(writes, 1);
  pre.scrollTop = 300; // 往上翻到中间
  run.log += '\n第二行';
  w.ctx.renderPipes();
  assert.equal(writes, 2);
  assert.equal(pre.scrollTop, 300);
  pre.scrollTop = 900; // 在底部
  run.log += '\n第三行';
  w.ctx.renderPipes();
  assert.equal(pre.scrollTop, 1000);
});

test('团队页跟着自己的宽度重排（回环拖左栏不发窗口 resize）', () => {
  const ro = {}, timers = [];
  const w = page(async () => ({}), {
    ResizeObserver: class { constructor(cb) { ro.cb = cb; } observe(el) { ro.el = el; } },
    setTimeout: fn => timers.push(fn), window: { addEventListener() {} } });
  const box = w.$('#tm-page');
  box.classList.contains = k => k === 'on';
  box.clientWidth = 900;
  w.run(source('teamview.js') + '\n' + source('team.js'));
  assert.equal(ro.el, box);
  const widths = [];
  w.run('tvLayout = (d, wd) => { __widths.push(wd); return {}; }; tmRender = () => {}; tmAvail = () => $("#tm-page").clientWidth; TM.data = { events: [] };');
  w.ctx.__widths = widths;
  timers.length = 0; // 页面加载时自己挂的定时器不算
  ro.cb(); timers.splice(0).forEach(fn => fn());
  box.clientWidth = 700; ro.cb(); timers.splice(0).forEach(fn => fn());
  ro.cb(); // 宽度没变不重排
  assert.equal(timers.length, 0);
  assert.deepEqual(widths, [900, 700]);
});

test('团队页切范围读失败：保留上次的数据，但明说没读到新的', async () => {
  let fail = false;
  const data = { since: 0, now: 1000, crew: [{ key: 'codex', model: '' }], nodes: [], edges: [], events: [],
    items: [{ id: 'j1', kind: 'job', title: '单 j1', createdAt: 1, timeline: [{ t: 1, s: 'todo' }], cost: null }] };
  const w = page(async () => { if (fail) throw Error('连不上'); return data; }, { window: { addEventListener() {} } });
  w.ctx.document.querySelectorAll = () => [];
  w.ctx.document.querySelector = () => null;
  w.run(source('teamview.js') + '\n' + source('team.js'));
  await w.ctx.tmLoad(true);
  assert.doesNotMatch(w.$('#tm-now').textContent, /没读到/);
  fail = true;
  await w.ctx.tmLoad(true);
  assert.match(w.$('#tm-now').textContent, /^没读到新数据（连不上），下面还是上次的内容。/);
  fail = false;
  await w.ctx.tmLoad(true);
  assert.doesNotMatch(w.$('#tm-now').textContent, /没读到/);
});

test('规则页：执行机上的执行者显示名字不显示代号，读不到时能点重新读取', async () => {
  let fail = true;
  const w = page(async route => { if (fail) throw Error('连不上'); return route === '/flow/rules' ? { drafts: [], rules: [] } : {}; });
  w.run(source('rules.js'));
  w.run("FL.st = { executors: [{ id: 'agy', name: '反重力' }], jobs: [] }; FL.nodes = [{ name: 'pc', executors: [{ id: 'agy' }, { id: 'x1' }] }];");
  assert.deepEqual(JSON.parse(w.run('JSON.stringify(rlExes("pc:demo"))')), [{ id: 'agy', name: '反重力' }, { id: 'x1', name: 'x1' }]);
  await w.ctx.rulesPage();
  assert.match(w.$('#rl-body').innerHTML, /读不到规则：连不上 <button class="btn sm" data-act="rl-retry">重新读取<\/button>/);
  fail = false;
  await w.ctx.ACTS['rl-retry']();
  assert.match(w.$('#rl-body').innerHTML, /等你过目/);
});

test('执行机设备码登录：查进度失败时对话框说清楚，不再一直「等待用户码」', async () => {
  let close;
  const calls = [];
  const w = page(async (route, opt) => {
    calls.push(opt.body.action);
    if (opt.body.action === 'login-status') throw Error('执行机离线');
    return {};
  }, { crypto: globalThis.crypto || require('crypto').webcrypto, btoa, atob, TextDecoder, ask: () => new Promise(r => { close = r; }) });
  const done = w.ctx.ACTS['fl-node-login']({ dataset: { name: 'pc' } });
  while (!close) await new Promise(setImmediate);
  await new Promise(setImmediate);
  assert.deepEqual(calls, ['login-codex', 'login-status']);
  assert.match(w.$('#fl-device').textContent, /查不到登录进度：执行机离线/);
  close(null);
  await done;
});

test('切隔离开关后刷新失败，开关不会一直灰着', async () => {
  let fail = false;
  const w = page(async route => {
    if (fail && route.startsWith('/flow/status')) throw Error('连不上');
    if (route.startsWith('/flow/status')) return { jobs: [], executors: [], verify: {}, isolation: { ok: true } };
    return { list: [] };
  });
  await w.ctx.loadFlow();
  const change = w.docListeners.change.find(fn => /fl-isolation-enable/.test(String(fn)));
  const t = w.$('#fl-isolation-enable');
  t.id = 'fl-isolation-enable'; t.checked = false;
  fail = true;
  await change({ target: t });
  assert.equal(t.disabled, false);
});

test('编辑定时任务能取消，退回新建；正在改的那条删掉也退回', async () => {
  const w = page(async () => ({ list: [] }), { ask: async () => ({}) });
  w.run("flFill = () => {}; loadSched = () => {}; FL_SCH.list = [{ id: 's1', title: '每日检查', job: {} }];");
  w.$('#fl-prompt').scrollIntoView = () => {};
  const btn = w.$('#fl-sch-btn'), cancel = w.$('#fl-sch-cancel');
  cancel.hidden = true;
  w.ctx.ACTS['fl-sch-load']({ dataset: { id: 's1' } });
  assert.equal(btn.textContent, '更新定时任务');
  assert.equal(cancel.hidden, false);
  w.ctx.ACTS['fl-sch-cancel']();
  assert.equal(w.run('FL_SCH.edit'), null);
  assert.equal(btn.textContent, '存成定时任务');
  assert.equal(cancel.hidden, true);
  w.ctx.ACTS['fl-sch-load']({ dataset: { id: 's1' } });
  await w.ctx.ACTS['fl-sch-do']({ dataset: { a: 'delete', id: 's1' } });
  assert.equal(w.run('FL_SCH.edit'), null);
  assert.equal(btn.textContent, '存成定时任务');
  assert.match(source('index.html'), /data-act="fl-sch-cancel" id="fl-sch-cancel" hidden>取消编辑</);
});

test('点开不在最近 50 单里的任务（规则证据、团队、浮窗），详情到了放在派单记录最上面一行展开', async () => {
  const w = page(async route => (route.startsWith('/flow/job?id=old') ? job('old', { title: '更早的单' }) : {}), { window: {} });
  const list = w.$('#fl-jobs');
  w.ctx.__list = list;
  w.run('$ = ((orig) => (k) => k.startsWith("#fl-d-") && !__list.innerHTML.includes(\'id="\' + k.slice(1) + \'"\') ? null : orig(k))($)');
  w.run("FL.st = { jobs: [{ id: 'j1', title: '最近的单', status: 'done', executor: 'codex', mode: 'read', cwd: '~/repo', createdAt: 1, risk: [] }], executors: [] }");
  w.run("FL.open = 'old'");
  w.ctx.renderFlowJobs();
  assert.doesNotMatch(list.innerHTML, /更早的单/);
  await w.ctx.loadFlowJob('old');
  assert.match(list.innerHTML, /data-id="old"[\s\S]*更早的单[\s\S]*id="fl-d-old"[\s\S]*最近的单/);
  // 回环走自己的任务页，旧版列表不加这一行
  w.ctx.document.documentElement.hasAttribute = k => k === 'data-loop';
  w.ctx.renderFlowJobs();
  assert.doesNotMatch(list.innerHTML, /更早的单/);
});

test('整个删掉的文件（+++ /dev/null）：删掉的行带旧路径，能点行批注、有语法高亮', () => {
  const w = page(async () => ({}));
  const patch = ['diff --git a/old.js b/old.js', 'deleted file mode 100644', '--- a/old.js', '+++ /dev/null', '@@ -1,2 +0,0 @@', '-const a = 1;', '-const b = 2;',
    'diff --git a/new.js b/new.js', 'new file mode 100644', '--- /dev/null', '+++ b/new.js', '@@ -0,0 +1 @@', '+x'].join('\n');
  const { rows, files } = w.ctx.jvDiffRows(patch);
  assert.deepEqual([...files.map(f => f.file)], ['old.js', 'new.js']);
  const dels = rows.filter(r => r.c === 'del');
  assert.equal(dels.length, 2);
  for (const r of dels) assert.equal(r.file, 'old.js');
  assert.equal(rows.find(r => r.c === 'add').file, 'new.js');
  assert.equal(w.ctx.jvRange(rows, dels[0].i, dels[1].i).error, undefined);
});

test('确认改动范围阶段点「不做了」先问一句，点「再想想」不提交', async () => {
  const posted = [], asked = [];
  let answer = null;
  const w = page(async (route, opt) => { if (route === '/flow/action') posted.push(opt.body.action); return {}; },
    { ask: async (title, o) => { asked.push([title, o.ok]); return answer; } });
  await w.ctx.ACTS['fl-do']({ dataset: { a: 'impact-cancel', id: 'j1' } });
  assert.deepEqual(asked, [['不做这一单了？', '不做了']]);
  assert.deepEqual(posted, []);
  answer = true;
  await w.ctx.ACTS['fl-do']({ dataset: { a: 'impact-cancel', id: 'j1' } });
  assert.deepEqual(posted, ['impact-cancel']);
});

test('摘要偶尔读失败：留着上一份，「需要你处理」不会一会儿有一会儿没', async () => {
  let fail = false;
  const w = page(async route => { if (fail) throw Error('连不上'); return route === '/flow/summary' ? { needs: [{ kind: 'approve', id: 'j1' }], items: [] } : {}; });
  w.run('fwRender = () => {}; FL.link = []');
  await w.ctx.fwLoad();
  assert.equal(w.run('FW.s.needs.length'), 1);
  fail = true;
  await w.ctx.fwLoad();
  assert.equal(w.run('FW.s && FW.s.needs.length'), 1);
});

test('确认框标题按纯文本显示（app.js 用 textContent），名字不再套 esc，含 & 或撇号时不露实体', () => {
  for (const name of ['flow.js', 'board.js', 'team.js', 'teamview.js', 'rules.js']) {
    assert.doesNotMatch(source(name), /\b(?:ask|ppWhen)\(\s*(?:`[^`]*\$\{\s*esc\(|'[^']*'\s*\+\s*esc\()/, name);
  }
  assert.match(source('app.js'), /\$\('#dlg-title'\)\.textContent = title/);
});

test('规则页直接打开：执行机列表还没读到就先读一份；本机 C:\\ 路径不当成执行机', async () => {
  const draft = (id, repo) => ({ id, repo, status: 'pending', form: 'redline', title: '规则 ' + id, text: 't', why: 'w', keywords: [], evidence: [], t: 1 });
  const w = page(async route => route === '/flow/rules' ? { drafts: [draft('d1', 'pc:demo'), draft('d2', 'C:\\Users\\me\\demo'), draft('d3', 'gone:demo')], rules: [] }
    : route === '/flow/status' ? { executors: [{ id: 'codex', name: 'Codex', installed: true, loggedIn: true }], jobs: [] }
    : route === '/flow/nodes' ? { list: [{ name: 'pc', executors: [{ id: 'codex' }] }] } : {}, { flAgo: String });
  w.run(source('rules.js'));
  await w.ctx.rulesPage();
  const html = w.$('#rl-body').innerHTML;
  assert.doesNotMatch(html, /执行者读取中/);
  assert.equal((html.match(/data-rl-exe=/g) || []).length, 2); // 执行机 pc 和本机 C:\ 都有下拉
  assert.match(html, /C:\\Users\\me\\demo/);
  assert.doesNotMatch(html, /C · /);
  assert.match(html, /没有能用的执行者/); // 已移除的执行机
});

test('回环切到任务 / Code 页（S.page 还是 flow）：流水线、队伍页的轮询和回放都停，切回来接上', async () => {
  const timers = [], ivs = [];
  let calls = 0, flowOn = false, autoOn = true;
  const w = page(async route => { calls++; return route === '/flow/runs' ? { list: [{ id: 'r1', status: 'running' }] } : { list: [] }; },
    { setTimeout: fn => timers.push(fn), setInterval: fn => ivs.push(fn), window: { addEventListener() {} } });
  w.$('#page-flow').classList = { contains: () => flowOn };
  w.$('#page-flow .ag-view[data-v="auto"]').classList = { contains: () => autoOn };
  w.$('#tm-page').classList = { contains: k => k === 'on' };
  w.run('renderPipes = () => {}');
  await w.ctx.loadPipes();
  assert.equal(calls, 2);
  timers.at(-1)(); // 在任务页
  flowOn = true; autoOn = false; timers.at(-1)(); // 回到工作流页，但在别的块
  assert.equal(calls, 2);
  autoOn = true; timers.at(-1)();
  await new Promise(r => setImmediate(r));
  assert.equal(calls, 4);

  w.run(source('teamview.js') + '\n' + source('team.js'));
  w.run('tmRender = () => {}; TM.data = { events: Array(10).fill({}) }; TM.step = 9; var __loads = 0; tmLoad = () => { __loads++; }');
  flowOn = false;
  w.ctx.tmPoll(); ivs.at(-1)();
  assert.equal(w.run('__loads'), 0);
  flowOn = true; ivs.at(-1)();
  assert.equal(w.run('__loads'), 1);
  w.run('TM.step = 0');
  w.ctx.tmStart(); ivs.at(-1)();
  assert.equal(w.run('TM.step'), 1);
  flowOn = false; ivs.at(-1)();
  assert.equal(w.run('TM.playing'), false);
  assert.equal(w.run('TM.step'), 1);
});

test('3 秒轮询重画派单区：内容没变不重写下拉框和红线；同一目录不再每次问验收命令推荐', async () => {
  const timers = [], asked = [];
  let fail = false;
  const w = page(async route => { if (route.startsWith('/flow/verify-suggest')) { asked.push(route); if (fail) throw Object.assign(Error('目录不存在'), { status: 400 }); return { dir: '~/repo', list: [{ cmd: 'npm test', why: 'package.json' }] }; } return {}; },
    { setTimeout: fn => timers.push(fn) });
  const writes = {};
  for (const id of ['#fl-nodes', '#fl-target', '#fl-tag', '#fl-exec', '#fl-vsug']) {
    let v = ''; writes[id] = 0;
    Object.defineProperty(w.$(id), 'innerHTML', { get: () => v, set: x => { v = x; writes[id]++; } });
  }
  w.$('#fl-cwd').closest = () => ({});
  w.$('#fl-cwd').value = '~/repo';
  Object.assign(w.$('#fl-exec'), { options: [{ value: 'codex', disabled: false }], selectedOptions: [] });
  w.run("flModels = () => {}; FL.mode = 'write'; FL.st = { executors: [{ id: 'codex', name: 'Codex', installed: true, loggedIn: true }], jobs: [], verify: {} };"
    + "FL.nodes = [{ name: 'pc', online: true, projects: [{ id: 'demo', path: '/x' }], executors: [{ id: 'codex' }], tags: [] }]");
  timers.length = 0; // 页面加载时自己挂的定时器不算
  const round = async () => {
    w.run('__orig.renderNodes(); __orig.renderFlowExec()');
    timers.splice(0).forEach(fn => fn());
    await new Promise(r => setImmediate(r));
  };
  await round();
  assert.deepEqual({ ...writes }, { '#fl-nodes': 1, '#fl-target': 1, '#fl-tag': 1, '#fl-exec': 1, '#fl-vsug': 1 });
  assert.match(w.$('#fl-vsug').innerHTML, /npm test/);
  await round();
  assert.deepEqual({ ...writes }, { '#fl-nodes': 1, '#fl-target': 1, '#fl-tag': 1, '#fl-exec': 1, '#fl-vsug': 1 });
  assert.equal(asked.length, 1);
  // 节点状态变了才重写那一块；换目录再问
  w.run('FL.nodes[0].online = false');
  w.$('#fl-cwd').value = '~/other';
  await round();
  assert.equal(writes['#fl-nodes'], 2);
  assert.equal(writes['#fl-target'], 1);
  assert.equal(asked.length, 2);
  // 问失败（如目录不存在回 400）也记 1 分钟，不再每 3 秒重问
  fail = true;
  w.$('#fl-cwd').value = '~/missing';
  await round(); await round();
  assert.equal(asked.length, 3);
  assert.equal(w.$('#fl-vsug').hidden, true);
  // 派单区没显示（在 Code 页 / 别的视图）就不问
  w.$('#fl-cwd').value = '~/hidden';
  w.$('#fl-cwd').offsetParent = null;
  await round();
  assert.equal(asked.length, 3);
});

test('两版共用的账本产品页：对照快照、少样本、决定覆盖率和缺数，原样提交上线和撤销涉及的仓库', async () => {
  const at = Date.parse('2026-10-01T00:00:00+08:00'), writes = [];
  const row = { id: 'group:甲', name: '甲<img>', repos: ['node:pc/api', '/web<script>'], samples: 2, merged: 3,
    timed: 2, untimed: 1, medianMs: 120000, meanMs: 150000, waitMs: 300000, fixMs: 7200000, fixSamples: 2,
    goneMs: null, goneSamples: 0, opening: { firstJobAt: at, days: 1, activeDays: 1, userMs: 300000, launchedAt: null } };
  const current = { quarter: '2026-Q4', at, rows: [row] };
  const previous = { quarter: '2026-Q3', rows: [{ ...row, repos: [row.repos[0]], untimed: 0, medianMs: 180000, fixMs: 3600000 }] };
  let previousDamaged = false;
  const w = page(async (route, opts) => {
    assert.equal(route, '/flow/products');
    if (opts) {
      writes.push(JSON.parse(JSON.stringify(opts.body)));
      row.opening.launchedAt = opts.body.values.launched ? at : null;
    }
    return { current, previous: previousDamaged ? null : previous, previousDamaged, previousQuarter: previous.quarter };
  });
  w.ctx.window = w.ctx;
  vm.runInContext(source('products.js'), w.ctx);
  const box = w.$('#fl-products');
  await w.ctx.ACTS['ledger-view']({ dataset: { view: 'products' } });
  assert.equal(box.hidden, false);
  assert.equal(w.$('#fl-ledger').hidden, true);
  const text = box.innerHTML.replace(/<[^>]*>/g, '');
  for (const value of ['2026-Q4', '2026-Q3', '↓ 1 分钟', '↑ 1 小时', '样本少', '决定计时覆盖率 67%（2/3）',
    '上季覆盖率 100%（2/2）', '归组已变化', '每合入一个改动，你花的时间',
    '没计时的决定 1 次', '等你多久（中位） 5 分钟', '云端确认消失 —', '还在开，已 1 天', '甲&lt;img&gt;', '/web&lt;script&gt;'])
    assert.ok(text.includes(value), value);
  const launch = () => w.ctx.ACTS['product-launch']({ dataset: { i: '0' } });
  await launch();
  assert.match(box.innerHTML, /撤销上线/);
  assert.match(box.innerHTML, /上线 2026-10-01/);
  await launch();
  assert.deepEqual(writes, [true, false].map(launched => ({
    action: 'product-launch', id: row.id, values: { repos: row.repos, launched }
  })));
  previous.rows[0].id = 'group:其他产品';
  previous.damaged = true;
  await w.ctx.ACTS['product-refresh']();
  assert.match(box.innerHTML, /上季快照有部分账本记录缺失/);
  assert.match(box.innerHTML, /上季没有这个产品的记录/);
  assert.doesNotMatch(box.innerHTML, /↓ 1 分钟|上季覆盖率/);
  previousDamaged = true;
  await w.ctx.ACTS['product-refresh']();
  assert.match(box.innerHTML, /上季 2026-Q3（快照读不出）/);
  assert.match(box.innerHTML, /没计时的决定 1 次/);
  assert.doesNotMatch(box.innerHTML, /↓ 1 分钟/);
  w.ctx.flowProducts.select(false);
  assert.equal(box.hidden, true);
  assert.equal(w.$('#fl-ledger').hidden, false);
});

test('产品归组可以直接选已有的独立产品，名称相同的仓库不会被自动归入', async () => {
  const repos = ['/srv/shop', 'node:pc/api', '/srv/api'].map(repo => ({ repo, name: repo.split('/').at(-1), product: '' }));
  const fields = repos.map(() => ({ value: '' }));
  const w = page(async (route, opts) => {
    if (!opts) return { repos };
    assert.deepEqual(JSON.parse(JSON.stringify(opts.body.values)), { shop: ['/srv/shop', 'node:pc/api'] });
    return { repos };
  }, { $$: s => s === 'select' ? fields : [] });
  w.ctx.window = w.ctx;
  vm.runInContext(source('products.js'), w.ctx);
  const { panel, settings } = w.ctx.flowProducts;
  await settings();
  assert.match(panel.innerHTML, /<option value="shop">/);
  assert.doesNotMatch(panel.innerHTML, /<option value="api">/);
  fields[1].value = 'shop';
  w.listeners.get('#product-settings/change')({ target: fields[1] });
  assert.deepEqual(fields.map(f => f.value), ['shop', 'shop', '']);
  await w.ctx.ACTS['product-save']();
});

test('产品归组：新建名字供其余仓库选择，设置重绘不丢草稿，保存后可改回单独统计', async () => {
  const fields = [0, 1].map(() => ({ value: '', options: [], add(option) { this.options.push(option); } }));
  const repos = [{ repo: '/web<1>', name: 'web<1>', product: '' }, { repo: 'node:worker/api', name: 'api', product: '' }];
  const writes = [];
  let reads = 0;
  const w = page(async (route, opts) => {
    if (route === '/flow/products?settings=1') { reads++; return { repos }; }
    assert.equal(route, '/flow/products');
    writes.push(JSON.parse(JSON.stringify(opts.body)));
    return { repos: repos.map(r => ({ ...r, product: opts.body.values['商店&']?.includes(r.repo) ? '商店&' : '' })) };
  }, { $$: s => s === 'select' ? fields : [], ask: async () => ({ name: ' 商店& ' }),
    Option: class { constructor(text, value) { this.text = text; this.value = value; } } });
  w.ctx.window = w.ctx;
  vm.runInContext(source('products.js'), w.ctx);
  const { panel, settings } = w.ctx.flowProducts;
  await settings();
  assert.match(panel.innerHTML, /web&lt;1&gt;/);
  await w.ctx.ACTS['product-new']({ dataset: { i: '0' }, isConnected: true });
  assert.equal(fields[0].value, '商店&');
  fields[1].value = fields[1].options[0].value;
  await settings();
  assert.equal(reads, 1);
  await w.ctx.ACTS['product-save']();
  assert.equal(panel.disabled, false);
  assert.equal((panel.innerHTML.match(/value="商店&amp;" selected/g) || []).length, 2);
  fields[1].value = '';
  await w.ctx.ACTS['product-save']();
  assert.deepEqual(writes, [['/web<1>', 'node:worker/api'], ['/web<1>']].map(keys => ({
    action: 'product-groups', id: 'groups', values: { '商店&': keys }
  })));
});
