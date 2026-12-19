'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const perfLimit = require('./perf-limit.js'); // 墙钟性能上限只在 VPS 全量里卡
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const board = require('../../remote/board.js');
const source = name => fs.readFileSync(require.resolve('../../local/public/' + name), 'utf8');
const states = ['triage', 'todo', 'doing', 'review', 'done', 'blocked', 'cancelled'];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function windowPage(vps) {
  const nodes = new Map(), toasts = [], timers = [], listeners = new Map();
  function $(key) {
    if (!nodes.has(key)) nodes.set(key, { value: '', textContent: '', innerHTML: '', classList: { contains: () => true },
      dataset: {}, contains: () => false, querySelectorAll: () => [],
      addEventListener(name, fn) { listeners.set(key + '/' + name, fn); },
      showModal() { this.open = true; }, close() { this.open = false; listeners.get(key + '/close')?.(); },
      replaceChildren() { this.innerHTML = ''; } });
    return nodes.get(key);
  }
  const document = { hidden: false, addEventListener() {} }, S = { page: 'flow', ready: true };
  const ctx = vm.createContext({ $, $$: () => [], S, document, Element: class {}, ACTS: {}, esc, vps,
    setTimeout() {}, setInterval(fn, ms) { timers.push({ fn, ms }); }, store: { get: (_k, d) => d, set() {} },
    fmtTime: String, fmtDay: String, friendlyErr: e => e.message, toast: s => toasts.push(s),
    FormData: class { constructor(f) { return Object.entries(f.fields); } } });
  vm.runInContext(source('jobview.js'), ctx);
  vm.runInContext(source('flow.js'), ctx);
  vm.runInContext(source('board.js'), ctx);
  vm.runInContext("FL.st = { executors: [{ id: 'codex', name: 'Codex' }], jobs: [], verify: { '/home/demo/repo': '' } }; fwLoad = async () => {}", ctx);
  $('#fl-cwd').value = '~/repo';
  const form = $('#bd-form'), btn = {};
  form.querySelector = () => btn;
  form.elements = { owner: { addEventListener() {} }, who: { parentElement: {} } };
  const submit = async fields => {
    form.fields = fields;
    await listeners.get('#bd-form/submit')({ preventDefault() {} });
  };
  return { ctx, $, toasts, timers, submit, run: code => vm.runInContext(code, ctx),
    act: (name, dataset = {}) => ctx.ACTS['bd-' + name]({ dataset }), trigger: (id, name) => listeners.get(id + '/' + name)({ preventDefault() {} }) };
}
function fixture(id, status) {
  return { id: 'BD-' + id, title: '标题 ' + id, status, description: '描述 ' + id, acceptance: '', priority: 2,
    cwd: '~/repo', labels: [id % 2 ? '页面' : '接口'], version: 1, createdAt: 1, updatedAt: 2,
    assignee: { kind: 'executor', who: 'codex' }, model: '', runs: [], comments: [] };
}

test('标签入口、空状态、300 张卡首屏分组、搜索和后台停刷，输入和焦点跨刷新保留', async () => {
  const html = source('index.html');
  assert.match(html, /data-agv="board"[^>]*>.*看板<\/button>/);
  assert.match(html, /class="ag-view" data-v="board"/);
  assert.match(html, /src="board.js"/);
  let list = [], calls = 0;
  const w = windowPage(async route => { assert.equal(route, '/board/tickets'); calls++; return { list }; });
  await w.ctx.boardPage();
  assert.equal(w.$('#bd-message').textContent, '还没有需求单');
  assert.match(w.$('#bd-page').innerHTML, /新建需求单/);
  list = Array.from({ length: 300 }, (_, i) => fixture(i + 1, states[i % states.length]));
  list[0].lastRun = { executor: 'codex', model: 'demo', status: 'awaiting', amount: 0.05, hasRisk: true };
  list[0].title = '<b>要审的单</b>';
  const secret = crypto.randomBytes(12).toString('hex');
  list[1].model = 'api_key=' + secret;
  const start = performance.now();
  await w.ctx.bdLoad();
  perfLimit.below(performance.now() - start, 1000, '看板渲染超过 1 秒');
  const lane = s => w.$('#bd-' + s + '-lane');
  for (const [i, s] of states.entries()) {
    if (s === 'cancelled') { assert.equal(lane(s).hidden, true); continue; }
    assert.match(lane(s).innerHTML, new RegExp('data-id="BD-' + (i + 1) + '"'));
    assert.equal((lane(s).innerHTML.match(/data-act="bd-open"/g) || []).length, list.filter(t => t.status === s).length);
  }
  assert.ok(!lane('todo').innerHTML.includes(secret));
  assert.match(lane('todo').innerHTML, /含凭据，已隐藏/);
  for (const word of ['&lt;b&gt;', 'Codex · demo', 'P2', '页面', '等你批准', '$0.05', '有风险项']) assert.ok(lane('triage').innerHTML.includes(word));
  w.$('#bd-cancelled').checked = true; w.trigger('#bd-cancelled', 'change');
  assert.match(lane('cancelled').innerHTML, /data-id="BD-7"/);
  const search = w.$('#bd-search'), root = w.$('#bd-page').innerHTML;
  for (const query of ['要审的单', '描述 1', 'BD-1']) {
    search.value = query; w.trigger('#bd-search', 'input'); assert.match(lane('triage').innerHTML, /data-id="BD-1"/);
  }
  w.$('#bd-label').value = '接口'; w.trigger('#bd-label', 'change');
  assert.doesNotMatch(lane('triage').innerHTML, /data-id="BD-1"/);
  w.ctx.document.activeElement = search;
  const poll = w.timers.find(t => t.ms === 10000);
  poll.fn(); await Promise.resolve();
  assert.equal(search.value, 'BD-1'); assert.equal(w.$('#bd-page').innerHTML, root);
  assert.equal(w.ctx.document.activeElement, search);
  const count = calls;
  w.ctx.document.hidden = true; poll.fn();
  w.ctx.document.hidden = false; w.ctx.S.page = 'overview'; poll.fn();
  assert.equal(calls, count);
});

test('详情按钮与服务端每个合法跳转一致，时间线排序、只记录及运行入口', async () => {
  const job = { id: 'j1', status: 'done', executor: 'codex', cwd: '~/repo', title: '较早的运行' };
  const w = windowPage(async route => {
    if (route === '/flow/job?id=j1' || route === '/flow/job?id=j1&seen=1') return job;
    if (route.startsWith('/flow/job?id=gone')) throw Error('没有这个任务');
    return { list: [] };
  });
  await w.ctx.boardPage();
  for (const s of states) {
    const t = fixture(1, s);
    t.comments = [{ t: 6, by: 'person', type: 'comment', text: '/note 最后', note: true },
      { t: 4, type: 'progress', from: 'doing', status: 'review', text: '运行结束', by: 'system' }];
    t.runs = [{ id: 'j1', startedAt: 2, status: 'done', executor: 'codex' }];
    w.ctx.bdDetail(t);
    const html = w.$('#bd-dialog').innerHTML;
    for (const next of states) {
      let legal = true;
      try { board.transition(s, next); } catch { legal = false; }
      assert.equal(html.includes('data-status="' + next + '"'), legal, s + ' → ' + next);
    }
    assert.equal(html.includes('data-act="bd-assign"'), !['done', 'cancelled'].includes(s));
    assert.match(html, /新建需求单[\s\S]*data-act="bd-run"[\s\S]*进行中 → 待审[\s\S]*class="muted">只记录 · 人 · \/note 最后/);
  }
  await w.act('run', { id: 'gone' }); assert.match(w.$('#bd-notice').textContent, /已清理/);
  w.$('.fl-job.open').scrollIntoView = () => {};
  await w.act('run', { id: 'j1' });
  assert.equal(w.run('FL.open'), 'j1');
  assert.match(w.$('#fl-jobs').innerHTML, /较早的运行[\s\S]*执行者回复/);
});

test('两个窗口用真实版本锁建、改、指派和发评论，409 后取新详情；凭据拒绝不回显，完成走窗口代理', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'board-ui-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const api = board({ dir, projectDir: d => d, executors: ['codex'], jobs: () => [] });
  const calls = [];
  async function vps(route, opts) {
    const url = new URL(route, 'http://localhost'), method = opts?.method || 'GET', b = opts?.body;
    calls.push([method, route, b]);
    const [code, reply] = await api.handle(url.pathname, method, url.searchParams, () => b, 'console');
    if (code !== 200) throw Object.assign(Error(reply.error), { status: code });
    return structuredClone(reply);
  }
  const one = windowPage(vps), two = windowPage(vps);
  await Promise.all([one.ctx.boardPage(), two.ctx.boardPage()]);
  one.act('new');
  for (const name of ['title', 'description', 'acceptance', 'cwd', 'labels', 'waitFor', 'priority', 'mode', 'level', 'model', 'owner'])
    assert.ok(one.$('#bd-dialog').innerHTML.includes('name="' + name + '"'));
  assert.match(one.$('#bd-dialog').innerHTML, /name="cwd"><option value="~\/repo"/);
  const fields = { title: '新需求', description: '说明', acceptance: '核对', cwd: '~/repo', labels: '页面，接口',
    priority: '2', mode: 'read', level: 'mid', model: '', owner: 'none', who: '' };
  await one.submit(fields);
  const version = w => w.run('BD.ticket.version');
  assert.equal(version(one), 1); assert.equal(one.run('BD.ticket.status'), 'triage');
  await two.act('open', { id: 'BD-1' });
  two.act('edit');
  one.act('edit');
  await one.submit({ ...fields, title: '已修改', owner: 'person', who: '小陈' });
  assert.equal(version(one), 3);
  await two.submit({ ...fields, title: '旧窗口的草稿' });
  assert.match(two.$('#bd-notice').textContent, /这张单刚被改过/);
  assert.equal(version(two), 3); assert.equal(two.run('BD.ticket.title'), '已修改');
  const writes = calls.filter(c => c[0] === 'POST').map(c => [c[2].action, c[2].ifVersion]);
  assert.deepEqual(writes, [[undefined, 0], ['update', 1], ['assign', 2], ['update', 1]]);
  two.$('#bd-comment').value = '/note 只存档';
  await two.act('comment');
  assert.match(two.$('#bd-dialog').innerHTML, /只记录/);
  const secret = 'sk-' + crypto.randomBytes(12).toString('hex');
  two.$('#bd-comment').value = secret;
  await two.act('comment');
  assert.match(two.$('#bd-notice').textContent, /请移除正文中的凭据/);
  assert.ok(!two.$('#bd-dialog').innerHTML.includes(secret) && !two.$('#bd-comment').value);
  for (const status of ['todo', 'doing', 'review', 'done']) await two.act('move', { status });
  assert.equal(two.run('BD.ticket.status'), 'review');
  assert.match(two.$('#bd-notice').textContent, /只有窗口能确认完成/);
  const last = calls.at(-1);
  assert.deepEqual(last.slice(0, 2), ['POST', '/board/ticket']);
  assert.deepEqual({ ...last[2] }, { id: 'BD-1', action: 'move', status: 'done', ifVersion: version(two) });
});

test('待处理沿用任务行、计数与空列表；需求单行打开详情', async () => {
  const t = fixture(7, 'blocked'), w = windowPage(async route => route === '/board/tickets' ? { list: [t] } : t);
  await w.ctx.boardPage();
  w.run('FW.s = {needs: []}; renderNeeds()');
  assert.equal(w.$('#fl-needs').innerHTML, ''); assert.equal(w.$('#fl-needs').hidden, true);
  w.run("FW.s.needs = [{kind: 'failed', id: 'j1', title: '任务', why: '失败'}]; renderNeeds()");
  const jobHtml = w.run('needItem(FW.s.needs[0], true)');
  assert.ok(w.$('#fl-needs').innerHTML.endsWith(jobHtml));
  w.run("FW.s.needs.push({kind: 'board', id: 'BD-7', status:'blocked', title: '需求', why: '最新变化'}); renderNeeds()");
  const html = w.$('#fl-needs').innerHTML;
  assert.ok(html.includes(jobHtml)); assert.match(html, /data-act="bd-open" data-id="BD-7"/);
  assert.match(html, /最新变化/); assert.equal(w.$('#ag-wait').textContent, '2');
  await w.act('open', { id: 'BD-7' }); assert.equal(w.run('BD.ticket.id'), t.id);
});

test('评论根据主运行切换发送方式，时间线显示已读与排队，父单进度与熔断标记', async () => {
  const ticket = fixture(1, 'doing'), posted = [];
  const w = windowPage(async (route, opts) => {
    if (opts) { posted.push(opts.body); return ticket; }
    return { list: [ticket] };
  });
  ticket.children = [{ id: 'BD-2', title: '子任务', status: 'done' }, { id: 'BD-3', title: '再核对', status: 'doing' }];
  ticket.comments = [{ type: 'comment', by: 'agent', text: '一', readBy: 'j1' }, { type: 'comment', by: 'person', text: '二', queued: true }];
  await w.ctx.boardPage();
  w.ctx.bdDetail(ticket);
  const html = () => w.$('#bd-dialog').innerHTML;
  assert.match(html(), /子单进度 · 1\/2[\s\S]*<progress[\s\S]*BD-3 再核对[\s\S]*进行中/);
  assert.match(html(), /已读 · j1[\s\S]*排队中/);
  assert.doesNotMatch(html(), /id="bd-trigger"/); assert.match(html(), /只记录<\/button>/);
  w.$('#bd-comment').value = '只存档'; await w.act('comment', { trigger: 'none' });
  assert.equal(posted.at(-1).trigger, 'none');
  ticket.liveRun = 'j1'; ticket.fused = true;
  w.ctx.bdDetail(ticket);
  assert.match(html(), /value="after" selected>结束后处理[\s\S]*加入当前[\s\S]*停掉重来[\s\S]*不触发/);
  w.$('#bd-trigger').value = 'join'; await w.act('comment');
  assert.equal(posted.at(-1).trigger, 'join');
  assert.match(w.ctx.bdCard(ticket), /熔断/);
});

test('队员子页、指派队员优先与卡片提示，唤醒表单和定时任务分组共用取消入口', async () => {
  const at = Date.UTC(2026, 10, 30, 1, 20), ticket = fixture(2, 'doing');
  const member = { name: '文:甲', executor: 'codex', model: 'demo', skills: ['文档'], enabled: true, live: 1, concurrency: 2,
    stats: { count: 4, passRate: 0.75, avgCost: 0.5, byLabel: { 文档: { count: 3, passRate: 1, avgCost: 1, avgCny: 2 } } } };
  const posts = [];
  ticket.wakes = [{ id: 'W-2', kind: 'at', at, wake: 'person', status: 'waiting' }];
  ticket.assignee.member = member.name; ticket.memberModel = member.model;
  const w = windowPage(async (route, opts) => {
    if (opts) { posts.push(opts.body); return ticket; }
    if (route === '/board/members') return { members: [member, { ...member, name: '停用者', enabled: false, stats: { count: 1, passRate: null, avgCost: 0, avgCny: 3, byLabel: {} } }, { ...member, name: '没账本', stats: null }] };
    if (route === '/flow/schedules') return { list: [], wakes: [{ ...ticket.wakes[0], ticket: ticket.id, target: 'person', ifVersion: 1 }] };
    return { list: [ticket] };
  });
  await w.ctx.boardPage();
  assert.match(w.$('#bd-doing-lane').innerHTML, /title="Codex · demo">文:甲[\s\S]*◷ 11-30 09:20 北京时间/);
  await w.act('tab', { tab: 'members' });
  assert.match(w.$('#bd-team').innerHTML, /新增队员[\s\S]*文:甲[\s\S]*按标签[\s\S]*文档 · 3 单 · 100%[\s\S]*1\/2[\s\S]*75%[\s\S]*停用者/);
  // 平均花费分币种（第 12 条）：$ 和 ¥ 分开写不相加；只有网关单的只写 ¥；没账本写 —
  assert.match(w.$('#bd-team').innerHTML, /文档 · 3 单 · 100% · \$1\.00 \+ ¥2\.00/);
  assert.match(w.$('#bd-team').innerHTML, /75%<\/td><td>\$0\.50<\/td>[\s\S]*停用者[\s\S]*<td>¥3\.00<\/td>[\s\S]*没账本[\s\S]*<td>—<\/td><td>—<\/td>/);
  w.act('member', { name: member.name });
  assert.match(w.$('#bd-dialog').innerHTML, /编辑队员[\s\S]*name="name"[^>]*readonly/);
  const edit = w.$('#bd-member-form');
  edit.fields = { name: member.name, executor: 'codex', model: 'other', skills: '文档，界面', concurrency: '3' };
  edit.querySelector = () => ({});
  await w.trigger('#bd-member-form', 'submit');
  assert.equal(posts.at(-1).action, 'update'); assert.equal(posts.at(-1).concurrency, 3);
  assert.deepEqual([...posts.at(-1).skills], ['文档', '界面']);
  w.act('member');
  assert.match(w.$('#bd-dialog').innerHTML, /新增队员/);
  w.$('#bd-dialog').close();
  await w.act('toggle-member', { name: member.name });
  assert.deepEqual({ ...posts.at(-1) }, { action: 'update', name: member.name, enabled: false });
  await w.act('tab', { tab: 'tickets' });
  w.ctx.bdDetail(ticket); w.act('assign');
  const dialog = w.$('#bd-dialog');
  assert.match(dialog.innerHTML, /member:文:甲" selected>文:甲 · 文档 · 1\/2[\s\S]*value="executor:codex"/);
  assert.doesNotMatch(dialog.innerHTML, /停用者/);
  w.ctx.bdDetail(ticket);
  assert.match(dialog.innerHTML, /<h3>唤醒[\s\S]*等待中[\s\S]*bd-unwait[\s\S]*加唤醒/);
  await w.act('unwait', { id: 'W-2' });
  assert.deepEqual({ ...posts.at(-1) }, { id: ticket.id, ifVersion: 1, action: 'unwait', wakeId: 'W-2' });
  const form = w.$('#bd-wait-form');
  form.elements = { kind: { value: 'at', addEventListener() {} }, who: { parentElement: {} } };
  w.act('wait');
  assert.match(dialog.innerHTML, /等回复[\s\S]*等离开待审[\s\S]*等子单全完[\s\S]*到点/);
  form.fields = { kind: 'at', time: '2026-11-30T09:20', wake: 'master', note: '验收' };
  await w.trigger('#bd-wait-form', 'submit');
  assert.equal(posts.at(-1).at, at); assert.equal(posts.at(-1).action, 'wait');
  await w.ctx.loadSched();
  assert.match(w.$('#fl-sch').innerHTML, /需求单唤醒[\s\S]*BD-2 · 到点 · 叫人[\s\S]*09:20 北京时间[\s\S]*取消/);
  await w.act('sched-unwait', { ticket: ticket.id, version: '1', wake: 'W-2' });
  assert.equal(posts.at(-1).wakeId, 'W-2'); assert.equal(posts.at(-1).ifVersion, 1);
});

test('信号卡片、来源开关、每日上限、详情指标与重新开单链接', async () => {
  const ticket = fixture(2, 'triage'), posts = [], secret = crypto.randomBytes(16).toString('hex');
  Object.assign(ticket, { labels: ['信号', '需要原始文件', '对外沟通'], reopenOf: 'BD-1',
    signal: { source: 'appeal', severity: 'urgent', lastAt: 123456, count: 8, summary: '评分第 12 套',
      metrics: { '<count>': 7 }, refs: [{ label: '汇总', how: '打开汇总页' }] } });
  const sources = { appeal: { enabled: true, dailyCap: 20, created: 3, skipped: 1 } };
  const w = windowPage(async (route, opts) => {
    if (route === '/board/signals') {
      if (opts) { posts.push(opts.body); Object.assign(sources.appeal, opts.body); }
      return { sources, configured: true, lastAt: 1234, lastResult: '拉到 5 条', lastError: 'Bearer ' + secret, cursor: 'page1' };
    }
    return route === '/board/tickets' ? { list: [ticket] } : ticket;
  });
  await w.ctx.boardPage();
  assert.match(w.$('#bd-triage-lane').innerHTML, /appeal[\s\S]*badge bad">● 紧急[\s\S]*×8 次[\s\S]*最近[\s\S]*badge wait">需要原始文件[\s\S]*badge wait">对外沟通/);
  await w.act('open', { id: ticket.id });
  assert.match(w.$('#bd-dialog').innerHTML, /data-act="bd-open" data-id="BD-1"[\s\S]*<table>[\s\S]*&lt;count&gt;[\s\S]*<td>7[\s\S]*去哪儿看详情[\s\S]*打开汇总页/);
  w.act('close'); await w.act('tab', { tab: 'signals' });
  const html = () => w.$('#bd-signals').innerHTML;
  assert.match(html(), /清单已配置[\s\S]*上次拉取[\s\S]*上次错误[\s\S]*page1[\s\S]*今天已建[\s\S]*今天已跳过/);
  assert.ok(!html().includes(secret)); await w.act('signal-toggle', { source: 'appeal' });
  assert.deepEqual({ ...posts[0] }, { source: 'appeal', enabled: false });
  w.act('signal-limit', { source: 'appeal' });
  w.$('#bd-limit-form').elements = { dailyCap: { value: '1' } };
  await w.trigger('#bd-limit-form', 'submit');
  assert.deepEqual({ ...posts[1] }, { source: 'appeal', dailyCap: 1 });
  const notice = w.run("needItem({kind:'signal-cap',title:'信号 appeal 今天已到上限 1 张，其余 2 条已跳过'}, true)");
  assert.match(notice, /上限 1 张，其余 2 条已跳过/); assert.doesNotMatch(notice, /重做/);
});

test('修复验证（4b）：卡片「盯守中 · 第几天 / 共几天」小标，详情写规则；等发版时给「已发版」按钮', async () => {
  const ticket = fixture(3, 'done'), posts = [], day = 864e5;
  const base = { source: 'shop', severity: 'warn', lastAt: 123456, count: 2, summary: '下单失败', metrics: {}, refs: [] };
  ticket.signal = { ...base, watch: { state: 'watching', round: 1, mode: 'release', liveAt: Date.now() - 1.5 * day, until: Date.now() + 5.5 * day, version: '1.1', old: 2 } };
  const w = windowPage(async (route, opts) => {
    if (opts) posts.push({ route, ...opts.body });
    return route === '/board/tickets' ? { list: [ticket] } : ticket;
  });
  await w.ctx.boardPage();
  assert.match(w.$('#bd-done-lane').innerHTML, /×2 次 · 影响人数 — <span class="badge wait">盯守中 · 第 2 天 \/ 共 7 天<\/span>/);
  await w.act('open', { id: ticket.id });
  assert.match(w.$('#bd-dialog').innerHTML, /修复验证 <span class="badge wait">盯守中[\s\S]*1\.1 已上线，[\s\S]*前再出现就重开这张单；没升级的老版本报的不算（已报 2 次）/);
  assert.doesNotMatch(w.$('#bd-dialog').innerHTML, /bd-signal-live/, '盯守中不给「已发版」');

  w.act('close');
  ticket.signal = { ...base, watch: { state: 'waiting', round: 2, mode: 'manual', fixAt: 1, old: 0 } };
  await w.ctx.boardPage();
  assert.match(w.$('#bd-done-lane').innerHTML, /badge wait">等发版</);
  await w.act('open', { id: ticket.id });
  assert.match(w.$('#bd-dialog').innerHTML, /上线后在这里点「已发版」[\s\S]*data-act="bd-signal-live" >已发版/);
  await w.act('signal-live');
  assert.deepEqual(posts.map(p => [p.route, p.action, p.id]), [['/board/ticket', 'signal-live', ticket.id]]);

  for (const [watch, re] of [[{ state: 'gone', round: 1, liveAt: 0, until: 3 * day, old: 0 }, /badge ok">已验证/], [{ state: 'still', round: 2, old: 0 }, /badge bad">修复未生效/]]) {
    w.act('close'); ticket.signal = { ...base, watch }; await w.ctx.boardPage();
    assert.match(w.$('#bd-done-lane').innerHTML, re);
  }
});

test('waitFor 表单拆分中英文逗号和空格，卡片、详情显示等候，派单成功后清空', async () => {
  const down = { ...fixture(4, 'todo'), waitFor: ['BD-1', 'BD-2', 'BD-3'], dependencyText: '等 BD-2、BD-3' };
  const requests = [];
  const w = windowPage(async (route, options) => {
    if (options) requests.push([route, structuredClone(options.body)]);
    if (route === '/board/tickets' && !options) return { list: [down] };
    if (route === '/board/members') return { members: [] };
    return down;
  });
  await w.ctx.boardPage();
  assert.match(w.$('#bd-todo-lane').innerHTML, /等 BD-2、BD-3/);
  w.act('new');
  await w.submit({ title: '等上游', priority: '1', labels: '', waitFor: ' BD-1，BD-2, BD-3 ' });
  assert.deepEqual(requests[0][1].waitFor, down.waitFor);
  assert.match(w.$('#bd-dialog').innerHTML, /等 BD-2、BD-3/);
  w.act('edit');
  assert.match(w.$('#bd-dialog').innerHTML, /name="waitFor"[^>]*BD-1，BD-2，BD-3/);
  assert.match(source('index.html'), /等这些单做完[^<]*<input id="fl-wait-for"/);
  w.run('loadFlow = async () => {}');
  w.$('#fl-exec').value = 'codex'; w.$('#fl-prompt').value = '检查上游产物';
  w.$('#fl-wait-for').value = 'mxa，mxb mxc';
  await w.ctx.ACTS['fl-send']();
  assert.deepEqual(requests.at(-1)[1].waitFor, ['mxa', 'mxb', 'mxc']);
  assert.equal(w.$('#fl-wait-for').value, '');
});

test('没有评论框（手机 / 只读端）时打开的单被更新，照常刷新详情、状态栏不报错', async () => {
  const t = fixture(1, 'todo');
  let version = 1;
  const w = windowPage(async route => (route === '/board/tickets' ? { list: [{ ...t, version }] } : { ...t, version }));
  await w.ctx.boardPage();
  const $0 = w.ctx.$;
  w.ctx.$ = k => (k === '#bd-comment' ? null : $0(k));
  await w.ctx.bdRead('BD-1');
  assert.equal(w.run('BD.ticket.version'), 1);
  version = 2;
  await w.ctx.bdLoad();
  assert.equal(w.$('#bd-message').textContent, '');
  assert.equal(w.run('BD.ticket.version'), 2);
});

test('对话框里写了没保存的内容，按 Esc 或「关闭」先问一句；没写东西照常直接关', async () => {
  const w = windowPage(async () => ({ list: [] }));
  const asked = [];
  let answer = null;
  w.ctx.ask = async title => { asked.push(title); return answer; };
  await w.ctx.boardPage();
  const dialog = w.$('#bd-dialog'), field = { value: '', defaultValue: '' };
  dialog.querySelectorAll = sel => (sel.includes('form textarea') ? [field] : []);
  w.ctx.bdDialog('new', '新建需求单', '<form id="bd-form"></form>');
  w.act('close');
  assert.equal(dialog.open, false);
  assert.deepEqual(asked, []);

  w.ctx.bdDialog('new', '新建需求单', '<form id="bd-form"></form>');
  field.value = '写了一半的需求';
  w.trigger('#bd-dialog', 'cancel'); // Esc
  await new Promise(setImmediate);
  await w.act('close');
  assert.equal(dialog.open, true);
  assert.deepEqual(asked, ['放弃没保存的内容？', '放弃没保存的内容？']);
  answer = {};
  await w.act('close');
  assert.equal(dialog.open, false);
});

test('回环里不问：写了一半也直接关，交给弹窗草稿；换屏前先存、交上去后清（定案 10）', async () => {
  const w = windowPage(async () => ({ list: [] }));
  const asked = [], drafts = [], log = [];
  w.ctx.ask = async title => { asked.push(title); return null; };
  w.ctx.LPUX = { dlgDraft(d, prefix, opts) { drafts.push([prefix, opts.closers]); d._lpDraft = { park: () => log.push('park ' + prefix), done: () => log.push('done ' + prefix) }; } };
  await w.ctx.boardPage();
  const dialog = w.$('#bd-dialog'), field = { value: '写了一半的需求', defaultValue: '' };
  dialog.querySelectorAll = sel => (sel.includes('form textarea') ? [field] : []);
  w.ctx.bdDialog('new', '新建需求单', '<form id="bd-form"></form>');
  assert.deepEqual(drafts, [['board:new:新建需求单', '[data-act="bd-close"]']]);
  w.trigger('#bd-dialog', 'cancel'); // Esc：不拦，浏览器照常关
  await w.act('close');
  assert.equal(dialog.open, false);
  assert.deepEqual(asked, []);
  w.ctx.bdDialog('new', '新建需求单', '<form id="bd-form"></form>');
  assert.deepEqual(log, ['park board:new:新建需求单']);
  await w.ctx.bdWrite({}, async () => ({ id: 'BD-1' }));
  assert.equal(log.at(-1), 'done board:new:新建需求单');
});

test('看板顶上分栏标出当前在哪一栏', async () => {
  const w = windowPage(async () => ({ list: [], members: [], sources: {}, signals: [] }));
  await w.ctx.boardPage();
  const html = w.$('#bd-page').innerHTML;
  assert.match(html, /data-tab="tickets" aria-pressed="true"/);
  assert.match(html, /data-tab="members" aria-pressed="false"/);
  const tabs = ['tickets', 'members', 'signals', 'github'].map(tab => ({ dataset: { tab }, attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } }));
  w.ctx.$$ = sel => (sel === '#bd-page [data-act="bd-tab"]' ? tabs : []);
  w.act('tab', { tab: 'members' });
  assert.deepEqual(tabs.map(t => t.attrs['aria-pressed']), ['false', 'true', 'false', 'false']);
  assert.match(source('style.css'), /nav\.bd-bar \.btn\[aria-pressed="true"\]/);
});

test('回环（本机控制）建单：目录列本机节点开放的项目并默认选中，不再只剩 ~', () => {
  const w = windowPage(async () => ({ members: [] }));
  w.run("S.st = { control: 'local' }; FL.st.defaultNode = 'local-pc'; FL.nodes = [{ name: 'local-pc', projects: [{ id: 'demo', label: '演示', path: 'C:\\\\work\\\\demo' }, { id: 'site', path: 'D:\\\\site' }] }, { name: 'other', projects: [{ id: 'x', path: '/srv/x' }] }]");
  w.$('#fl-cwd').value = '~';
  w.act('new');
  const html = () => w.$('#bd-dialog').innerHTML;
  assert.match(html(), /name="cwd"><option value="C:\\work\\demo" selected>演示 · C:\\work\\demo<\/option><option value="D:\\site">site · D:\\site<\/option><\/select>/);
  assert.doesNotMatch(html(), /value="~"|\/srv\/x/);
  // 派单页填的正好是其中一个项目（斜杠写法不同）就默认选它
  w.$('#fl-cwd').value = 'd:/site/';
  w.act('new');
  assert.match(html(), /<option value="D:\\site" selected>/);
  // 经典控制台照旧
  w.run("S.st = { control: 'vps' }");
  w.$('#fl-cwd').value = '~/repo';
  w.act('new');
  assert.match(html(), /name="cwd"><option value="~\/repo" selected>/);
});

test('回环切到任务 / Code 页（S.page 还是 flow、#bd-page 还挂着 on）：看板不再 10 秒一拉', async () => {
  let calls = 0, flowOn = true;
  const w = windowPage(async () => { calls++; return { list: [] }; });
  w.$('#page-flow').classList = { contains: () => flowOn };
  await w.ctx.boardPage();
  assert.equal(calls, 1);
  const tick = w.timers.find(t => t.ms === 10000).fn;
  flowOn = false; tick(); await Promise.resolve();
  assert.equal(calls, 1);
  flowOn = true; tick(); await Promise.resolve();
  assert.equal(calls, 2);
});

// ---- 第 7 批：回复反馈人（A）、影响多少人（D）
function replyTicket(signal, status = 'done') {
  return { ...fixture(7, status), labels: ['信号'], signal: { source: 'shop', severity: 'warn', lastAt: 123456, count: 5,
    summary: '下单失败', metrics: {}, refs: 3, people: 2, replied: 0, replyHook: true, feed: 'https://cloud.example/v1/feed', ...signal } };
}
const draft = (extra = {}) => ({ draft: '下单问题已经修好了<img src=x onerror=alert(1)>', draftBy: 'model', mode: 'fixed',
  sentAt: null, delivered: 0, failed: 0, pending: 0, error: '', ...extra });

test('回复卡片（第 7 批 A）：电脑窗口可改正文后「发送给 N 人」，没验证修好要标出来；确认框不带草稿；外来文字转义', async () => {
  let ticket = replyTicket({ canReply: true, replyCount: 3, replyVerified: false, reply: draft() });
  const posts = [], asked = [];
  const w = windowPage(async (route, opts) => {
    if (opts) {
      posts.push({ route, ...opts.body });
      ticket = replyTicket({ canReply: false, replyCount: 0, replyVerified: false, replied: 3,
        reply: draft({ sentAt: Date.UTC(2026, 11, 18, 2), delivered: 2, failed: 1, error: '<b>来源超时</b>' }) });
      ticket.version = 2;
    }
    return route === '/board/tickets' ? { list: [ticket] } : ticket;
  });
  let answer = {};
  w.ctx.ask = async (title, o) => { asked.push([title, o.text]); return answer; };
  const copied = [];
  w.ctx.copyText = async text => { copied.push(text); return true; };
  await w.ctx.boardPage();
  assert.match(w.$('#bd-done-lane').innerHTML, /×5 次 · 影响 2 人/);
  await w.act('open', { id: ticket.id });
  const html = w.$('#bd-dialog').innerHTML;
  assert.match(html, /影响 2 人 · ×5 次 · 3 位反馈人留了回执码/);
  assert.match(html, /回复反馈人 <span class="badge">AI 起草<\/span>/);
  assert.match(html, /<textarea id="bd-reply-text" rows="4" maxlength="500">下单问题已经修好了&lt;img src=x onerror=alert\(1\)&gt;<\/textarea>/);
  assert.match(html, /data-act="bd-reply-send" >发送给 3 人<\/button> <span class="badge wait">还没验证修好<\/span>[\s\S]*data-act="bd-reply-copy"[\s\S]*data-act="bd-reply-skip" >不回复/);
  assert.ok(!html.includes('<img'), '草稿不能当 HTML 插进页面');

  w.$('#bd-reply-text').value = '你反馈的下单问题已经修好，谢谢。';
  await w.act('reply-copy');
  assert.deepEqual(copied, ['你反馈的下单问题已经修好，谢谢。'], '复制的是改过的正文');
  answer = null;
  await w.act('reply-send');
  assert.equal(posts.length, 0, '确认框点取消就不发');
  answer = {};
  await w.act('reply-send');
  assert.deepEqual(posts, [{ route: '/board/ticket', id: ticket.id, ifVersion: 1, action: 'signal-reply', mode: 'fixed', text: '你反馈的下单问题已经修好，谢谢。' }]);
  assert.equal(asked[1][0], '发送给 3 人？');
  assert.match(asked[1][1], /由来源方用自己的渠道发给 3 位反馈人[\s\S]*还没经过上线验证/);
  assert.ok(asked.every(([title, text]) => !(title + text).includes('<img') && !(title + text).includes('下单问题已经修好')), '确认框只放固定文字和人数');

  const after = w.$('#bd-dialog').innerHTML;
  assert.match(after, /已发送 · [\s\S]*北京时间 · 送达 2 人 · 失败 1 人/);
  assert.match(after, /最后一次错误 · &lt;b&gt;来源超时&lt;\/b&gt;/);
  assert.doesNotMatch(after, /bd-reply-send|bd-reply-skip|bd-reply-text/, '发过以后只剩复制');
  assert.match(after, /id="bd-reply-draft">下单问题已经修好了&lt;img/);
});

test('回复卡片：正文空着或超过 500 字不发；「不回复」要确认后才记', async () => {
  const ticket = replyTicket({ canReply: true, replyCount: 2, replyVerified: true, reply: draft() });
  const posts = [];
  const w = windowPage(async (route, opts) => {
    if (opts) posts.push({ route, ...opts.body });
    return route === '/board/tickets' ? { list: [ticket] } : ticket;
  });
  let answer = {};
  const asked = [];
  w.ctx.ask = async (title, o) => { asked.push([title, o.text]); return answer; };
  await w.ctx.boardPage();
  await w.act('open', { id: ticket.id });
  assert.doesNotMatch(w.$('#bd-dialog').innerHTML, /还没验证修好/, '验证过的单不加提示');
  w.$('#bd-reply-text').value = '   ';
  await w.act('reply-send');
  assert.match(w.$('#bd-notice').textContent, /不能空着/);
  w.$('#bd-reply-text').value = '修'.repeat(501);
  await w.act('reply-send');
  assert.match(w.$('#bd-notice').textContent, /最多 500 字/);
  assert.equal(posts.length, 0);
  answer = null;
  await w.act('reply-skip');
  assert.equal(posts.length, 0);
  answer = {};
  await w.act('reply-skip');
  assert.deepEqual(posts, [{ route: '/board/ticket', id: ticket.id, ifVersion: 1, action: 'signal-no-reply', mode: 'fixed' }]);
  assert.equal(asked.at(-1)[0], '不回复这张单？');
});

test('回复卡片：没设回调或没有回执码只给「复制」；手机上只看和复制，写「到电脑上发送」；复发、起草中、更正回复都有提示', async () => {
  const w = windowPage(async () => ({ list: [] }));
  await w.ctx.boardPage();
  const render = t => { w.ctx.bdDetail(w.ctx.bdPublicData(t)); return w.$('#bd-dialog').innerHTML; };

  for (const signal of [{ replyHook: false }, { refs: 0, people: 0, audience: 'person' }]) {
    const html = render(replyTicket({ ...signal, canReply: false, reply: draft({ draftBy: 'template' }) }));
    assert.match(html, /固定模板[\s\S]*data-act="bd-reply-copy" >复制<\/button> <span class="muted">来源没接回复回调，复制后用你自己的渠道发。/);
    assert.doesNotMatch(html, /bd-reply-send|bd-reply-skip|bd-reply-text/);
  }
  assert.match(render(replyTicket({ refs: 0, people: 0 })), /影响人数 — · ×5 次<\/p>/, '没带 who 显示「—」，不按次数猜');
  const mail = render({ ...replyTicket({ source: 'mail', kind: 'mail', feed: undefined, refs: [], replyHook: false, reply: draft({ draftBy: 'template' }) }) });
  assert.match(mail, /邮件来的信号没有回执码，复制后自己回邮件/);

  w.ctx.window = { LoopPhone: { can: m => m === 'GET' } };
  // 手机端：就算接口误给了 canReply，也不露发送按钮
  const phone = render(replyTicket({ canReply: true, replyCount: 3, reply: draft() }));
  assert.match(phone, /id="bd-reply-draft">下单问题已经修好了&lt;img[\s\S]*data-act="bd-reply-copy" >复制<\/button> <span class="muted">到电脑上发送<\/span>/);
  assert.doesNotMatch(phone, /bd-reply-send|bd-reply-skip|bd-reply-text/);
  assert.match(phone, /改单子、挪状态要到电脑上做/);
  const $0 = w.ctx.$, copied = [];
  w.ctx.$ = k => (k === '#bd-reply-text' ? null : $0(k));
  w.ctx.copyText = async text => { copied.push(text); };
  await w.act('reply-copy');
  assert.deepEqual(copied, ['下单问题已经修好了<img src=x onerror=alert(1)>'], '手机上复制原文（剪贴板里是纯文本）');
  w.ctx.$ = $0;
  delete w.ctx.window;

  const relapse = render(replyTicket({ replied: 2, watch: { state: 'still', round: 2, old: 0 }, reply: draft({ sentAt: 5, delivered: 2 }) }, 'todo'));
  assert.match(relapse, /问题复发<\/span> 已回复过 2 人，问题复发/);
  assert.match(render(replyTicket({ drafting: 4 })), /正在起草回复…/);
  assert.match(render(replyTicket({}, 'triage')), /有 3 位反馈人留了回执码，修好关单后回环会起草回复，你点发送才会发出/);
  assert.match(render(replyTicket({ followup: true, canReply: true, replyCount: 2, replyVerified: true, reply: draft({ mode: 'followup' }) })),
    /<span class="badge wait">复发后更正<\/span>[\s\S]*发送给 2 人/);
  assert.match(render(replyTicket({ canReply: false, reply: draft() }, 'todo')), /单子重开了，修好关单后再发/);
  assert.match(render(replyTicket({ canReply: false, reply: draft({ dismissed: true }) })), /已选不回复/);
});

test('影响多少人（第 7 批 D）：看板可按「影响人数 → 次数」排序，没带人数的排在后面', async () => {
  const mk = (n, people, count) => ({ ...fixture(n, 'triage'), signal: { source: 'shop', severity: 'info', lastAt: 1, count, summary: '', metrics: {}, refs: 0, ...(people == null ? {} : { people }) } });
  const list = [mk(1, null, 9), mk(2, 5, 1), mk(3, 5, 3), { ...fixture(4, 'triage') }, mk(5, 1, 1)];
  const w = windowPage(async () => ({ list }));
  await w.ctx.boardPage();
  assert.match(w.$('#bd-page').innerHTML, /<select id="bd-sort" aria-label="排序">[\s\S]*按影响人数 → 次数/);
  const order = () => [...w.$('#bd-triage-lane').innerHTML.matchAll(/data-id="(BD-\d+)"/g)].map(m => m[1]);
  assert.deepEqual(order(), ['BD-1', 'BD-2', 'BD-3', 'BD-4', 'BD-5']);
  assert.match(w.$('#bd-triage-lane').innerHTML, /data-id="BD-1"[\s\S]*×9 次 · 影响人数 —[\s\S]*data-id="BD-2"[\s\S]*×1 次 · 影响 5 人/);
  w.$('#bd-sort').value = 'people'; w.trigger('#bd-sort', 'change');
  assert.deepEqual(order(), ['BD-3', 'BD-2', 'BD-5', 'BD-1', 'BD-4']);
  w.$('#bd-sort').value = ''; w.trigger('#bd-sort', 'change');
  assert.deepEqual(order(), ['BD-1', 'BD-2', 'BD-3', 'BD-4', 'BD-5']);
});