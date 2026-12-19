'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { fixture, source, deferred } = require('./helpers/loop-window.js');
const pause = () => new Promise(resolve => setImmediate(resolve));
const sample = (id, status = 'awaiting') => ({ id, status, executor: 'codex', title: '整理照片', mode: 'write', log: [], risk: [], fileList: [], prompt: '排好日期', cwd: '/我的照片' });
const patch = 'diff --git a/稿子 b/稿子\nnew file mode 100644\n';
const change = { patch, sha256: createHash('sha256').update(patch).digest('hex'), fileList: [{ path: '稿子' }] };
const statusData = jobs => ({ jobs, executors: [{ id: 'codex', name: 'Codex', installed: true }], verify: {}, localExec: false });
function task(extra = {}) {
  const h = fixture({ ACTS: {}, Element: class {}, fmtDay: String, vps: async () => ({}), ...extra });
  h.add('main'); h.add('page-flow'); h.ctx.document.hasFocus = () => true;
  const secOn = {}, make = h.ctx.document.createElement; // 记下任务页 section 上挂的监听，拖放这类没导出的处理也能测
  h.ctx.document.createElement = tag => { const el = make(tag); if (tag === 'section') el.addEventListener = (k, fn) => (secOn[k] ||= []).push(fn); return el; };
  h.run(source('jobview.js'), 'jobview.js'); h.run(source('flow.js'), 'flow.js');
  const page = h.load('task', 'T, C, FL, master, sec, colHtml, wsHtml, jobInfoHtml, composer, updateUnrelated, usePlayground, patchProblem, open, openNew, paint, tick, tabsHtml, obHtml, useExample, openPath, addLocalProject, syncProjects, pickFam, pickAct, send, sendNew, sendFollow, chatCwd, curPick, modelMenu, loadChats, openChat, chatLoad, chatSend, chatAct, chatHtml, dqAct, draftsHtml, SD, sdReset, sideSend, sideLoad, sidePaint, sdLogHtml, attach, attachTarget, PV, pvMount, pvRender, pvHtml, onSecClick, show, leave, openFile, pvEditStart');
  for (const k of ['fl-retries', 'fc-auto', 'fl-jobs', 'fl-isolation', 'fl-isolation-enable', 'fl-nodes']) h.add(k);
  h.run('renderNodes = renderFlowMap = renderFlowJobs = () => {};');
  Object.assign(h.ctx, { agCounts() {}, fcJobEvents() {}, agRenderProj() {}, rtLoadRuns() {}, rtRenderPal() {}, RT: { named: true } });
  page.T.restored = true;
  return { ...h, ...page, secOn, ux: h.ctx.LPUX, act: h.ctx.ACTS };
}
function editor(h) {
  for (const id of ['lp-tabs', 'lp-wf', 'lp-col', 'lp-carry', 'lp-hint', 'lp-ws']) h.add(id);
  return h.add('lp-input');
}
test('走查 12-16：浮窗被 CSS 藏着时改窗口大小，不把它挪到左上角（之前回 Flow 后盖住左栏）', () => {
  const h = task();
  const fw = h.add('fw');
  fw.getClientRects = () => []; fw.getBoundingClientRect = () => ({ left: 0, top: 0, width: 0, height: 0 });
  h.ctx.fwKeepIn();
  assert.equal(fw.style.left, undefined); assert.equal(fw.style.top, undefined);
  // 看得见、真跑出窗口了照旧拉回
  fw.getClientRects = () => [{}]; fw.getBoundingClientRect = () => ({ left: -50, top: 100, width: 200, height: 100 });
  h.ctx.fwKeepIn();
  assert.equal(fw.style.left, '4px');
});
test('保存程序位置或切账号后，旧的检测结果不能把新任务清单勾成已登录', async () => {
  const old = deferred(), next = deferred(), requests = [old, next];
  const h = task({ nodeApi: () => requests.shift().promise });
  h.T.mode = 'task';
  h.obHtml();
  h.events['lp:acct'].forEach(fn => fn());
  h.obHtml();
  next.resolve({ checks: {} }); await pause();
  old.resolve({ checks: { codex: { installed: true, loggedIn: true } } }); await pause();
  h.obHtml();
  assert.ok(!h.ux.obGet().done.includes('model'));
});
test('新手清单：只填了 Key、还没有 OpenCode 时第 2 步给「现在下载 OpenCode」；下载中显示进度；下好了算连上', async () => {
  let node = { checks: { opencode: { installed: false } }, gateway: { state: 'running' }, opencodeDl: { supported: true, state: 'none', size: 132301057, got: 0 } };
  const h = task({ nodeApi: async () => node });
  h.T.mode = 'task';
  h.obHtml(); await pause();
  let html = h.obHtml();
  assert.match(html, /data-lpt="oc-dl">现在下载 OpenCode（约 126 MB）/);
  assert.ok(!h.ux.obGet().done.includes('model'));
  node = { ...node, opencodeDl: { ...node.opencodeDl, state: 'downloading', got: 10 * 1048576 } };
  h.events['lp:acct'].forEach(fn => fn()); h.obHtml(); await pause();
  html = h.obHtml();
  assert.match(html, /正在下载 OpenCode… 10 \/ 126 MB/);
  assert.doesNotMatch(html, /data-lpt="oc-dl"/);
  node = { ...node, opencodeDl: { ...node.opencodeDl, state: 'ready' } };
  h.events['lp:acct'].forEach(fn => fn()); h.obHtml(); await pause();
  h.obHtml();
  assert.ok(h.ux.obGet().done.includes('model'), '自动下载的 OpenCode 下好了，第 2 步算完成（节点重新检测前也算）');
  // 不能自动下载（不是本机回环）：照旧去 AI 账号页
  node = { checks: { opencode: { installed: false } }, gateway: { state: 'running' } };
  h.ux.obSet({ done: [], off: false });
  h.events['lp:acct'].forEach(fn => fn()); h.obHtml(); await pause();
  assert.match(h.obHtml(), /去 AI 账号页连上/);
  clearTimeout(h.T.obOcTimer);
});
test('Flow 列表和电脑列表只接受最新一轮，读取失败时仍保留已有任务并在回环显示重试', async () => {
  const slow = deferred(); let status = slow.promise, nodes = { list: [{ name: '本机' }] }, rendered = 0;
  const h = task({ vps: async k => k === '/flow/status' ? status : nodes, lpRender: () => { rendered++; } });
  h.run('renderFlowExec = () => {}');
  const late = h.ctx.loadFlow();
  status = statusData([sample('j1', 'applied')]); await h.ctx.loadFlow();
  slow.resolve(statusData([sample('j1')])); await late;
  assert.equal(h.FL.st.jobs[0].status, 'applied');
  status = {}; await h.ctx.loadFlow(); assert.ok(rendered); assert.match(h.FL.loadError, /不完整/);
  assert.equal(h.FL.st.jobs[0].status, 'applied');
  status = statusData([sample('j1', 'applied')]); nodes = {}; await h.ctx.loadFlow();
  assert.equal(h.FL.loadError, ''); assert.match(h.FL.nodesError, /不完整/);
  assert.equal(h.FL.nodes[0].name, '本机');
  const shell = source('loop/loop-shell.js'); assert.match(shell, /lp-flow-error/); assert.match(shell, /data-lp="refresh"/);
});
test('任务详情按单独立，旧的开跑确认晚到不覆盖新状态，错号或失败保留原内容并禁用批准', async () => {
  const slow = deferred();
  let result = { ...sample('j1'), start: {} };
  const h = task({ vps: async () => result, nodeJobDetail: () => slow.promise });
  const first = h.ctx.loadFlowJob('j1'); await pause();
  result = sample('j2'); await h.ctx.loadFlowJob('j2');
  result = sample('j1', 'applied'); await h.ctx.loadFlowJob('j1');
  slow.resolve(sample('j1')); await first;
  assert.equal(h.FL.detail.j1.status, 'applied'); assert.equal(h.FL.detail.j2.status, 'awaiting');
  result = sample('j3'); await h.ctx.loadFlowJob('j1');
  const d = h.FL.detail.j1; assert.equal(d.id, 'j1'); assert.match(d.loadError, /单号/);
  const html = h.colHtml('j1', null, d);
  assert.match(html, /重新读取.*整理照片/s); assert.doesNotMatch(html, /data-a="approve"/);
  result = sample('j1'); await h.act['fl-refresh-job']({ dataset: { id: 'j1' } });
  assert.equal(h.FL.detail.j1.loadError, undefined);
  result = { ...sample('j1'), sha256: '版本一', fileList: [null] }; await h.ctx.loadFlowJob('j1');
  assert.match(h.FL.detail.j1.loadError, /不完整/);
});
test('新单先于任务列表返回时保留详情页，直接按新编号读取，不会自动换成新任务', async () => {
  const slow = deferred(), calls = [];
  const h = task({ vps: async url => { calls.push(url); return slow.promise; } });
  h.FL.st = statusData([]); editor(h); h.open('new-job');
  assert.equal(h.T.mode, 'task'); assert.equal(h.T.job, 'new-job');
  assert.equal(calls.length, 1); assert.match(calls[0], /id=new-job/);
  slow.resolve(sample('new-job', 'running')); await pause();
  assert.match(h.elements.get('lp-col').innerHTML, /整理照片/);
  assert.match(h.tabsHtml(), /new-job/);
});
test('单换单时对话区回到开头，不沿用上一单的滚动位置；同一单重开不动', () => {
  const h = task({ vps: () => new Promise(() => {}) });
  h.FL.st = statusData([sample('a', 'done'), sample('b', 'done')]); editor(h);
  const pad = h.add('lp-pad');
  h.open('a'); pad.scrollTop = 900;
  h.open('a'); assert.equal(pad.scrollTop, 900, '同一单不动');
  h.open('b'); assert.equal(pad.scrollTop, 0);
});
test('点开一单就记成看过（左栏「做完了还没看」的小点消掉），只记在本机 lp.seen', () => {
  const h = task({ vps: () => new Promise(() => {}) });
  h.FL.st = statusData([{ ...sample('a', 'done'), endedAt: Date.now() - 1000 }]); editor(h);
  h.store.set('lp.seen', JSON.stringify({ _base: Date.now() - 60e3 }));
  assert.equal(h.ux.sideState(h.FL.st.jobs[0], h.ux.seenGet()).fresh, true);
  h.open('a');
  assert.equal(h.ux.sideState(h.FL.st.jobs[0], h.ux.seenGet()).fresh, false);
});
test('等开跑和等影响确认时停掉忙碌提示，说明下一步由谁操作', () => {
  const h = task();
  for (const s of ['awaiting-start', 'awaiting-impact']) {
    const d = { ...sample('j1', s), ...(s === 'awaiting-start' && { start: { key: 'k' } }) }, html = h.colHtml(d.id, d, d);
    assert.doesNotMatch(html, /lp-spin|正在做|还在做/);
    assert.match(html, /等你.*下方/);
  }
  // 下方还没有确认按钮（开跑确认没读到）：不叫人往下看
  const bare = sample('j2', 'awaiting-start'), html = h.colHtml(bare.id, bare, bare);
  assert.doesNotMatch(html, /请看下方/); assert.match(html, /还在读取/);
});
test('改动读取失败、清单和版本缺失时均有原因和重试，不能批准，不报空白或安全', () => {
  const h = task();
  for (const props of [{ patchError: '读取失败', status: 'done' }, { patchError: '读取失败', sha256: '版本一' },
    { fileList: [{ path: '稿子' }] }, { sha256: '版本一' }, { ...change, sha256: '残缺' }, { ...change, sha256: [change.sha256] },
    { ...change, files: 2 }, { ...change, patch: ' ' }, { ...change, patch: null }]) {
    const d = { ...sample('j1'), ...props }, html = h.colHtml(d.id, d, d);
    assert.match(html, /重新读取/); assert.doesNotMatch(html, /data-a="approve"|这一单没有改动|没有风险项/);
    if (props.patchError) assert.match(html, /读取失败/);
  }
});
test('未自动检查直接解释，没有检查时不宣称没有风险或隐去有效批准入口', () => {
  const h = task(), d = { ...sample('j1'), ...change, noVerify: true };
  const html = h.colHtml(d.id, d, d);
  assert.match(html, /未自动检查.*没有运行项目测试.*先看改了哪些文件/);
  assert.doesNotMatch(html, /没有风险项|自动检查通过/); assert.match(html, /data-a="approve"/);
  d.redVerify = ['项目检查'];
  assert.doesNotMatch(h.colHtml(d.id, d, d), /没有运行项目测试/);
  delete d.redVerify; delete d.noVerify; d.risk = ['未自动检查：没找到项目测试'];
  assert.match(h.colHtml(d.id, d, d), /没有运行项目测试/);
});
test('派单记录和任务页一样提醒未自动检查和冲突，缺版本、清单或有读取错误都不显示批准', () => {
  const h = task();
  const d = h.FL.detail.j1 = { ...sample('j1'), ...change, log: '', basicCheck: { ok: true }, previewCut: true };
  const view = () => [h.ctx.flDetailHtml('j1'), h.colHtml('j1', d, d)].join('\n');
  assert.equal(view().split('没有运行项目测试').length, 3);
  assert.doesNotMatch(view(), /VPS|没有风险项|自动检查通过/);
  d.basicCheck.ok = false;
  assert.equal(view().split('没处理完的冲突').length, 3);
  d.sha256 = '  ';
  assert.doesNotMatch(view(), /data-a="approve"/); assert.match(view(), /重新读取/);
  d.sha256 = change.sha256; d.patch = '';
  assert.doesNotMatch(view(), /data-a="approve"/); assert.match(view(), /改动内容.*重新读取/);
  d.patch = change.patch; d.fileList = [];
  assert.doesNotMatch(view(), /data-a="approve"/);
  d.fileList.push({ path: '稿子' }); d.patchError = '这次读取失败';
  assert.doesNotMatch(view(), /data-a="approve"/); assert.match(view(), /读取失败/);
});
test('已完成的清单能从设置重开，示范不覆盖原稿或自动开放写入', async () => {
  const copied = [], h = task({ copyText: text => copied.push(text) });
  h.ux.obSet({ done: h.ux.OB_STEPS, off: true });
  h.ctx.lpObReset(); assert.match(h.obHtml(), /四步都做完了/);
  h.ux.obSet({ done: [], off: false }); assert.match(h.obHtml(), /data-i="0">填一个只读/);
  const input = editor(h), mode = h.add('lp-c-mode', { value: 'read' });
  input.value = '旧稿'; h.useExample(2); assert.match(input.value, /^旧稿\n.+整理建议/);
  assert.equal(mode.value, 'read'); assert.match(h.notices.at(-1)[0], /只读.*可改文件/);
  assert.equal(input.value.slice(input.selectionStart, input.selectionEnd), '某某');
  await h.openPath('说明', 7); assert.deepEqual(copied, ['说明:7']);
});
test('派单共用回执逐次核对分目录选择，缺编号先查列表', async () => {
  let same = true, calls = 0;
  const h = task({ vps: async () => { calls++; throw Object.assign(Error('选择'), { data: { placeAsk: { choices: [{ id: 'sub', label: '素材' }] } } }); },
    ask: async () => { same = false; return { place: 'sub' }; } });
  assert.equal(await h.ctx.flDispatch({}, () => same), undefined);
  assert.equal(calls, 1); assert.match(h.notices.at(-1)[0], /没有发送/);
  h.ctx.vps = async () => ({ id: ' ' });
  assert.equal(await h.ctx.flDispatch({}, () => true), undefined);
  assert.match(h.notices.at(-1)[0], /刷新任务列表/);
  assert.equal(await h.ctx.flAskVerify('', true), '', '回环交给服务端自动找检查');
});

// 给真实的下拉框逻辑提供浏览器的关键行为：重建选项时自动选首项，写入不存在的值会清空选择。
function select(h, id, initial = '') {
  const el = h.add(id);
  let markup = '', selected;
  Object.defineProperties(el, {
    innerHTML: { get: () => markup, set(html) {
      markup = html;
      el.options = [...html.matchAll(/<option([^>]*)>(.*?)<\/option>/g)].map(([, attrs, textContent]) => ({
        value: attrs.match(/value="([^"]*)"/)?.[1] || '', disabled: attrs.includes('disabled'), textContent,
      }));
      selected = el.options.find(o => !o.disabled);
    } },
    value: { get: () => selected?.value || '', set(v) { selected = el.options.find(o => o.value === v); } },
    selectedOptions: { get: () => selected ? [selected] : [] },
  });
  el.innerHTML = initial;
  return el;
}
function dispatchPage(extra = {}) {
  const sent = [], h = task({ EFFORT_NAME: { low: '低', high: '高' }, vps: async (url, o) => {
    if (o?.body) sent.push(o.body);
    return url === '/flow/jobs' ? { id: 'job-a' } : sample('job-a', 'running');
  }, ...extra });
  const input = editor(h), node = { name: 'local-pc', online: true, projects: [{ id: 'a', path: '/照片', label: '照片' }, { id: 'b', path: '/资料', label: '资料' }],
    executors: [{ id: 'codex', models: ['one', 'two'], modelCaps: { one: { efforts: ['low', 'high'] } } }] };
  input.dispatchEvent = () => h.ux.draftPut(input.dataset.dk, input.value);
  const target = select(h, 'fl-target', '<option value="local-pc/a">照片</option><option value="local-pc/b">资料</option>');
  target.dispatchEvent = () => h.ctx.renderFlowExec();
  const proj = select(h, 'lp-c-proj'), ex = select(h, 'lp-c-exec'), mode = h.add('lp-c-mode', { value: 'read' });
  for (const k of ['fl-exec', 'fl-model', 'fl-effort', 'fl-acc', 'lp-c-acc']) select(h, k);
  for (const k of ['fl-cwd', 'fl-vsug', 'fl-acc-name', 'fl-acc-l', 'lp-fine']) h.add(k);
  for (const k of ['lp-pk-model', 'lp-pk-proj', 'lp-pk-perm']) h.add(k, { querySelector: () => h.add(k + '-label') });
  h.elements.get('lp-c-acc').hidden = true;
  h.FL.st = statusData([]); h.FL.nodes = [node];
  h.run('loadFlow = async () => {}; flPickPreview = () => {}; flSetMode = (v) => { FL.mode = v; store.set("flMode", v); };'); // 派单页表单的 DOM 不在这个夹具里，只留状态部分
  h.ctx.renderFlowExec();
  return { ...h, sent, input, node, target, proj, ex, mode };
}

test('模板先确认，说明只填一次；清单回来时保住后写的字和搜索选的项目', async () => {
  const h = dispatchPage();
  h.FL.st = null;
  h.ux.draftPut('new', '原稿');
  const fill = { ...sample('j1'), node: 'local-pc', project: 'b' };
  assert.equal(await h.openNew(fill), false);
  assert.equal(h.ux.draftGet('new'), '原稿');
  h.ctx.ask = async () => ({});
  assert.equal(await h.openNew(fill), true);
  assert.equal(h.input.value, '排好日期');
  h.input.value += '，只要一月'; h.input.dispatchEvent();
  h.FL.st = statusData([]); h.tick();
  assert.equal(h.proj.value, 't:local-pc/b'); assert.equal(h.input.value, '排好日期，只要一月');
  const other = dispatchPage(); other.FL.st = null;
  other.ctx.LPT.useProject('local-pc/b'); other.FL.st = statusData([]); other.tick();
  assert.equal(other.proj.value, 't:local-pc/b');
});

test('新任务直接向选定文件夹派单，写入保留批准要求和来源，不沿用高级表单的隐藏项', async () => {
  const h = dispatchPage();
  for (const id of ['fl-tag', 'fl-subdir', 'fl-appr', 'fl-urgent', 'fl-verify', 'fl-wait-for', 'fl-prompt']) h.add(id, { value: '以前的选项', checked: false });
  h.openNew({ ...sample('prior'), node: 'local-pc', project: 'b', subdir: '旧目录', verify: '旧命令', taint: { why: '外部内容' } });
  await h.sendNew();
  assert.deepEqual(structuredClone(h.sent), [{ executor: 'codex', model: '', effort: '', mode: 'write', node: 'local-pc', project: 'b', prompt: '排好日期',
    needs_approval: true, retries: 1, resendOf: 'prior', taint: { why: '外部内容' } }]);
  assert.equal(h.elements.get('fl-prompt').value, '以前的选项');
  assert.equal(h.ux.draftGet('new'), ''); assert.equal(h.T.job, 'job-a');
});

test('新任务派出写单后，派单页的只读 / 可改按钮和批准框跟着同步（走 flSetMode，不只改 FL.mode）', async () => {
  const h = dispatchPage();
  h.run('globalThis.__modes = []; flSetMode = (v) => { __modes.push(v); FL.mode = v; };');
  h.openNew({ ...sample('prior'), node: 'local-pc', project: 'b' });
  await h.sendNew();
  assert.deepEqual([...h.ctx.__modes], ['write']);
  assert.equal(h.FL.mode, 'write');
});

test('原地址消失、只剩不可用项或子项目时不改投第一项；提交前再核对项目', async () => {
  const h = dispatchPage();
  h.openNew({ ...sample('prior'), node: 'local-pc', project: 'old' });
  assert.equal(h.proj.value, ''); assert.match(h.elements.get('lp-pk-proj-label').textContent, /重选/);
  await h.sendNew(); assert.equal(h.sent.length, 0);
  await h.pickAct('pk-proj', 't:local-pc/b');
  h.node.projects[1].parent = 'a'; await h.sendNew(); assert.equal(h.sent.length, 0);
  h.syncProjects(); assert.equal(h.proj.value, '');
  delete h.node.projects[1].parent;
  h.target.options[1].disabled = true; h.syncProjects();
  assert.equal(h.proj.value, ''); assert.equal(h.input.value, '排好日期');
});

test('清单晚到也遵守只读选择，不沿用浏览器自动选中的可改文件', async () => {
  const h = dispatchPage(); h.FL.st = null;
  h.mode.value = 'write'; // 下拉原先把可改文件放在了第一项。
  h.openNew({ ...sample('prior'), mode: 'read', node: 'local-pc', project: 'b' });
  h.FL.st = statusData([]); h.syncProjects(); h.tick();
  assert.equal(h.mode.value, 'read');
  assert.match(h.elements.get('lp-fine').textContent, /只看文件/);
  await h.sendNew(); assert.equal(h.sent[0].mode, 'read');
});

test('项目编号没变但换了路径，要看过新路径、重新选择后才能派单', async () => {
  const h = dispatchPage();
  h.openNew(); await h.T.pickReady;
  h.input.value = '列出照片'; h.input.dispatchEvent();
  h.node.projects[0].path = '/别的照片';
  await h.sendNew();
  assert.equal(h.sent.length, 0);
  h.syncProjects(); assert.equal(h.proj.value, '');
  assert.match(h.proj.innerHTML, /别的照片/);
  assert.match(h.elements.get('lp-pk-proj-label').textContent, /重选/);
  assert.equal(h.input.value, '列出照片');
  await h.pickAct('pk-proj', 't:local-pc/a'); await h.sendNew();
  assert.equal(h.sent.length, 1); assert.equal(h.sent[0].project, 'a');
});

test('原来指定了账号，电脑不再支持选号时不能默默改用默认账号', async () => {
  const h = dispatchPage();
  h.openNew({ ...sample('prior'), account: '工作', node: 'local-pc', project: 'a' });
  await h.T.pickReady;
  const acc = h.elements.get('lp-c-acc');
  await h.sendNew(); assert.equal(h.sent.length, 0);
  assert.equal(acc.hidden, false); assert.equal(acc.value, '');
  assert.match(acc.innerHTML, /请重选/);
  assert.match(acc.innerHTML, /默认账号/);
  acc.value = 'auto'; h.T.form.account = 'auto';
  await h.sendNew(); assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].account, undefined);
});

test('留在新任务页时清单跟着排队、等待确认和完成刷新，保留光标和草稿', () => {
  const h = dispatchPage();
  h.T.obNode = { checks: { codex: { installed: true, loggedIn: true } } };
  h.FL.st.jobs = [sample('j', 'queued')]; h.openNew();
  const col = h.elements.get('lp-col');
  assert.match(col.innerHTML, /正在排队/);
  h.input.value = '下一份草稿'; h.input.setSelectionRange(2, 4);
  h.FL.st.jobs = [sample('j', 'awaiting-start')]; h.tick();
  assert.match(col.innerHTML, /等你允许开跑/); assert.doesNotMatch(col.innerHTML, /正在排队/);
  h.FL.st.jobs = [sample('j', 'applied')]; h.tick();
  assert.match(col.innerHTML, /四步都做完了/);
  assert.equal(h.input.value, '下一份草稿'); assert.equal(h.input.selectionStart, 2); assert.equal(h.input.selectionEnd, 4);
});

test('添加目录保留空格和外层引号内的路径，未启用、清单超时与失效都不能报可用', async () => {
  const h = dispatchPage({ setTimeout: fn => fn() });
  h.openNew();
  const proj = { id: 'new', path: 'D:\\视频 拍摄' };
  const config = { name: h.node.name, enabled: false, projects: [proj] };
  let path;
  h.ctx.nodeApi = async opt => {
    if (opt.action === 'pick-dir') throw Error('打不开');
    path = opt.path;
    return { config, added: 'new' };
  };
  h.ctx.ask = async (_, opts) => { assert.match(opts.text, /复制为路径/); return { path: ' "D:\\视频 拍摄" ' }; };
  assert.equal(await h.addLocalProject(), ''); assert.equal(path, proj.path); assert.match(h.notices.at(-1)[0], /还没启用/);
  config.enabled = true;
  assert.equal(await h.addLocalProject(path), ''); assert.match(h.notices.at(-1)[0], /稍后刷新/);
  h.target.innerHTML += '<option value="local-pc/new" disabled>新项目（不可用）</option>';
  h.node.projects.push(proj);
  assert.equal(await h.addLocalProject(path), ''); assert.equal(h.proj.value, 't:local-pc/a');
  h.target.options[2].disabled = false;
  assert.equal(await h.addLocalProject(path), '');
  h.target.options[2].textContent = '新项目';
  assert.equal(await h.addLocalProject(path), 't:local-pc/new');
  assert.equal(h.proj.value, 't:local-pc/new');
});

test('按量列表晚到可补选模型，绝不回落到别家或自动；失效账号亮出重试', async () => {
  const h = dispatchPage();
  h.ctx.S.features = { loopProviders: true, accounts: true };
  h.node.executors = [{ id: 'opencode', models: ['deepseek/demo', 'zhipuai/demo'] }];
  const d = deferred(); h.ctx.vps = async () => d.promise;
  h.ctx.renderFlowExec(); h.openNew();
  assert.equal(h.ex.value, '');
  d.resolve({ providers: [{ provider: 'zhipuai', loggedIn: true, models: ['zhipuai/demo'] }] });
  await h.FL.paygBusy; await h.T.pickReady;
  assert.equal(h.ex.value, 'opencode:zhipuai'); assert.equal(h.curPick().model, 'zhipuai/demo');
  assert.doesNotMatch(h.modelMenu(), /data-lpt="pk-mdl" data-v=""/);
  assert.equal(h.ctx.flExecValue('opencode', 'old/demo'), 'opencode');
  await h.pickFam('opencode:deepseek'); assert.equal(h.ex.value, 'opencode:zhipuai');
  h.ctx.flSetPayg(null);
  assert.equal(h.ex.value, ''); assert.match(h.modelMenu(), /点这里重试/);
  h.ctx.flSetPayg({ providers: [{ provider: 'deepseek', loggedIn: true, models: ['deepseek/demo'] }] });
  assert.equal(h.ex.value, '');
});

test('选择权限、模型、强度或改字时取消旧发送，等待清单期间连点只发一次', async () => {
  for (const change of [h => { h.input.value = '新内容'; }, h => { h.mode.value = 'write'; },
    h => { h.T.form.pick = ['two', '']; }, h => { h.T.form.pick = ['one', 'high']; }]) {
    const h = dispatchPage(); h.openNew(); await h.T.pickReady;
    assert.match(h.elements.get('lp-fine').textContent, /只读.*可改文件/);
    h.input.value = '任务'; h.T.form.pick = ['one', 'low'];
    const d = deferred(); h.T.pickReady = d.promise;
    const pending = h.sendNew(); change(h); d.resolve(true); await pending;
    assert.equal(h.sent.length, 0); assert.match(h.notices.at(-1)[0], /选择变了/);
  }
  const h = dispatchPage(); h.openNew(); h.input.value = '任务';
  const btn = h.add('sender');
  await Promise.all([h.send(btn), h.send(btn)]);
  assert.equal(h.sent.length, 1);
});

test('新任务提交后再编辑、切走或回执缺编号，保留当前页和草稿；超过五万字不发', async () => {
  const d = deferred(), h = dispatchPage({ vps: () => d.promise });
  h.openNew(); h.input.value = '任务';
  const pending = h.sendNew(); await pause(); h.input.value = '下一个任务'; h.input.dispatchEvent();
  d.resolve({ id: 'older' }); await pending;
  assert.equal(h.T.mode, 'new'); assert.equal(h.ux.draftGet('new'), '下一个任务');
  h.ctx.vps = async () => ({});
  await h.sendNew(); assert.match(h.notices.at(-1)[0], /先刷新/); assert.equal(h.input.value, '下一个任务');
  h.input.value = '字'.repeat(50001); await h.sendNew();
  assert.match(h.notices.at(-1)[0], /50000/); assert.equal(h.input.value.length, 50001);
  h.input.value = '再发'; h.input.dispatchEvent();
  const later = deferred(); h.ctx.vps = () => later.promise;
  const p = h.sendNew(); await pause(); h.ctx.LPT.leave();
  later.resolve({ id: 'newer' }); await p;
  assert.equal(h.T.mode, null); assert.equal(h.ux.draftGet('new'), '');
});

test('新任务点派单立刻换成「你说的这句 + 正在派单…」，成功打开这一单；失败或没选子项目回到原页、字还在', async () => {
  // 1) 派单请求在路上：介绍页换成待派卡片，输入框锁住但字留着；回来后打开真正的单
  const d = deferred(), sent = [];
  const h = dispatchPage({ vps: (url, o) => { if (o?.body) sent.push(o.body); return url === '/flow/jobs' ? d.promise : Promise.resolve(sample('job-a', 'running')); } });
  h.openNew(); await h.T.pickReady;
  const col = h.elements.get('lp-col'), btn = h.add('sender');
  assert.match(col.innerHTML, /今天要做什么/);
  h.input.value = '整理一月的照片'; h.input.dispatchEvent();
  const p = h.send(btn);
  assert.match(col.innerHTML, /data-lp-pend="1"/, '点了立刻出待派卡片');
  assert.match(col.innerHTML, /整理一月的照片/);
  assert.match(col.innerHTML, /正在派单…/);
  assert.doesNotMatch(col.innerHTML, /今天要做什么/, '不再停在原来的页面');
  assert.equal(h.input.readOnly, true, '派单时输入框锁住');
  assert.equal(h.input.value, '整理一月的照片', '字先留着，没派出去就不用找回');
  h.tick(); assert.match(col.innerHTML, /正在派单…/, '轮询重画不把卡片冲掉');
  d.resolve({ id: 'job-a' }); await p;
  assert.equal(h.T.mode, 'task'); assert.equal(h.T.job, 'job-a');
  assert.equal(h.ux.draftGet('new'), ''); assert.equal(h.T.pend, null);

  // 2) 派单失败：回到新任务页，字在输入框里、可再改，照旧报错
  const f = dispatchPage({ vps: (url) => url === '/flow/jobs' ? Promise.reject(Error('网络断了')) : Promise.resolve({}) });
  f.openNew(); await f.T.pickReady;
  f.input.value = '会失败的任务'; f.input.dispatchEvent();
  await f.send(f.add('sender'));
  const fcol = f.elements.get('lp-col');
  assert.equal(f.T.mode, 'new');
  assert.doesNotMatch(fcol.innerHTML, /data-lp-pend="1"/); assert.match(fcol.innerHTML, /今天要做什么/);
  assert.equal(f.input.value, '会失败的任务'); assert.equal(f.input.readOnly, false);
  assert.equal(f.ux.draftGet('new'), '会失败的任务');
  assert.match(f.notices.at(-1)[0], /网络断了/);

  // 3) 服务端问放哪个子项目：卡片改说在等你选；取消就回原页留字，选了就带上选择再派
  let asked = null, calls = 0;
  const placeErr = () => Object.assign(Error('选择'), { data: { placeAsk: { choices: [{ id: 'sub', label: '素材' }] } } });
  const q = dispatchPage({ vps: (url, o) => {
    if (url !== '/flow/jobs') return Promise.resolve(sample('job-b', 'running'));
    calls++; return o.body.place ? Promise.resolve({ id: 'job-b' }) : Promise.reject(placeErr());
  }, ask: () => { asked = deferred(); return asked.promise; } });
  q.openNew(); await q.T.pickReady;
  const qcol = q.elements.get('lp-col');
  q.input.value = '剪一段预告'; q.input.dispatchEvent();
  let qp = q.send(q.add('sender')); await pause();
  assert.ok(asked, '弹出了选子项目的窗口');
  assert.match(qcol.innerHTML, /请在弹出的窗口里选一个/);
  asked.resolve(null); await qp;
  assert.equal(q.T.mode, 'new'); assert.match(qcol.innerHTML, /今天要做什么/);
  assert.equal(q.input.value, '剪一段预告'); assert.equal(q.input.readOnly, false);
  asked = null; qp = q.send(q.add('sender2')); await pause();
  assert.match(qcol.innerHTML, /请在弹出的窗口里选一个/);
  asked.resolve({ place: 'sub' }); await pause();
  await qp;
  assert.equal(calls, 3, '取消那次只问了一遍；这次问一遍 + 带选择再派一遍'); assert.equal(q.T.mode, 'task'); assert.equal(q.T.job, 'job-b');
});

test('和主控商量从定时页进入，接在旧稿后；拒绝把另一台电脑的同名路径交给本机', async () => {
  const h = dispatchPage(); h.ctx.S.features.chat = true; h.T.mode = 'sched'; h.T.masters = { claude: true };
  h.ux.draftPut('new', '别删'); h.ctx.LPT.compose('帮我建一个定时任务', true);
  assert.equal(h.ex.value, '@chat'); assert.equal(h.input.value, '别删\n帮我建一个定时任务');
  assert.equal(h.chatCwd('t:local-pc/a'), '/照片');
  h.FL.nodes.push({ ...h.node, name: 'other' }); h.target.innerHTML += '<option value="other/a">另一台电脑</option>';
  h.syncProjects(); await h.pickAct('pk-proj', 't:other/a');
  await h.sendNew(); assert.equal(h.sent.length, 0); assert.match(h.notices.at(-1)[0], /直接派单/);
  h.ctx.LPT.compose('', true); assert.equal(h.input.value, '别删\n帮我建一个定时任务');
});

function onJob(extra = {}) {
  const h = dispatchPage(extra), job = { ...sample('original', 'done'), node: h.node.name, project: 'a', mode: 'read' };
  h.FL.open = h.T.job = job.id; h.T.mode = 'task';
  h.FL.detail[job.id] = job; h.FL.st.jobs = [job];
  h.input.dataset.dk = 't:' + job.id;
  return { ...h, job, button: { dataset: { id: job.id, a: 'delete', n: '1' } } };
}

test('Flow 输入框准备副本起就能中止，走取消确认，换单与结束后不留旧按钮', async () => {
  let ok = false;
  const posts = [], h = onJob({ ask: async () => ok, vps: async (url, o) => { posts.push([url, o.body.id, o.body.action]); return {}; } });
  h.run('loadFlow = async () => {}');
  const markup = h.composer('task');
  assert.match(markup, /class="lp-send cm-stop" id="lp-task-stop" data-act="fl-do" data-a="cancel"[^>]*>.*<rect/);
  assert.doesNotMatch(h.composer('new'), /lp-task-stop/);
  const stop = h.add('lp-task-stop'), send = h.add('task-send');
  stop.dataset.a = 'cancel';
  h.sec.querySelector = sel => sel === '[data-lpt="send"]' ? send : null;
  h.input.value = '待补充';
  for (const status of ['queued', 'preparing', 'running', 'verifying']) {
    h.job.status = status; h.paint();
    assert.equal(stop.hidden, false); assert.equal(stop.disabled, false);
    assert.equal(stop.dataset.id, h.job.id); assert.equal(send.hidden, true);
    assert.doesNotMatch(h.input.placeholder, /右上/);
  }
  h.job.status = 'preparing'; h.paint();
  await h.act['fl-do'](stop); assert.equal(posts.length, 0);
  ok = true; await h.act['fl-do'](stop);
  assert.deepEqual(posts, [['/flow/action', 'original', 'cancel']]); assert.equal(h.input.value, '待补充');
  h.job.cancelRequested = true; h.paint();
  assert.equal(stop.disabled, true); assert.match(h.elements.get('lp-hint').textContent, /正在停止/);
  h.T.job = 'other'; h.FL.detail.other = sample('other','running'); h.paint();
  assert.equal(stop.dataset.id, 'other'); assert.equal(stop.disabled, false);
  h.FL.detail.other.status = 'cancelled'; h.paint();
  assert.equal(stop.hidden, true); assert.equal(send.hidden, false);
});

test('起点验收卡片按命令实际开跑时间走钟，跳过说明在进入执行阶段后仍可见', () => {
  const h = task(), job = { ...sample('check', 'preparing'), startedAt: 1000, verifyBaseAt: 47000,
    verify: 'npm test && echo <检查>', verifyAuto: '来自 package.json' };
  const html = h.colHtml(job.id, job, job);
  assert.match(html, /起点验收：npm test .*&lt;检查&gt;/);
  assert.doesNotMatch(html, /还没跑/);
  assert.match(html, /data-t0="47000"/);
  assert.match(html, /最多跑 3 分钟/);
  h.FL.detail[job.id] = job;
  const detail = h.ctx.flDetailHtml(job.id);
  assert.match(detail, /起点验收 <code>npm test .*&lt;检查&gt;<\/code> · .*秒（最多 3 分钟）/);
  assert.doesNotMatch(detail, /还没跑/);
  const recipe = { ...job, recipe: { id: 'video' } };
  assert.match(h.colHtml(job.id, recipe, recipe), /起点验收：npm test .*&lt;检查&gt;/);
  delete job.verifyAuto;
  assert.doesNotMatch(h.colHtml(job.id, job, job), /最多跑 3 分钟/);
  Object.assign(job, { status: 'running', verifyBaseSkipped: true });
  const next = h.colHtml(job.id, job, job);
  assert.doesNotMatch(next, /data-t0="47000"/);
  assert.match(next, /起点验收超时，已跳过，以轮末验收为准/);
  assert.match(h.ctx.flDetailHtml(job.id), /起点验收超时，已跳过，以轮末验收为准/);
  job.status = 'verifying';
  for (const page of [h.colHtml(job.id, job, job), h.ctx.flDetailHtml(job.id)]) {
    assert.match(page, /轮末验收/);
    assert.doesNotMatch(page, /还没跑/);
  }
});

test('这单在手机或别的窗口被删（读详情说没有这个任务）：离开这页回新任务，不留在读不到的报错页', async () => {
  const h = task({ vps: async url => { if (url.startsWith('/flow/job?')) throw Object.assign(Error('没有这个任务'), { status: 400 }); return {}; } });
  editor(h);
  h.T.mode = 'task'; h.T.job = 'gone';
  await h.ctx.loadFlowJob('gone');
  assert.equal(h.T.job, null); assert.equal(h.T.mode, 'new'); assert.equal(h.FL.detail.gone, undefined);
});

test('记住的主控是反重力但它确定用不了（没装 / 退出登录）时用 Claude；清单还没到先照记住的', () => {
  const h = task();
  h.store.set('lp.master', 'agy');
  h.T.masters = null; assert.equal(h.master(), 'agy');
  h.T.masters = { claude: true, agy: false }; assert.equal(h.master(), 'claude');
  h.T.masters = { claude: true, agy: true }; assert.equal(h.master(), 'agy');
});

test('删除记录先解释影响，取消不动，切走不代删，成功后退出并作废这个编号的旧查询', async () => {
  const pending = deferred(), q = [], requests = [];
  const h = onJob({ ask: async (title, info) => { q.push(info); return null; }, vps: async (url, opts) => {
    if (url.startsWith('/flow/job?')) return pending.promise;
    requests.push(opts.body); return { ok: true };
  } });
  const action = () => h.act['fl-do'](h.button);
  await action();
  assert.match(q[0].text, /恢复.*消失.*文件会保留.*归档/); assert.equal(q[0].cancel, '保留记录'); assert.equal(requests.length, 0);
  h.ctx.ask = async () => { h.T.job = 'other'; return {}; };
  await action(); assert.equal(requests.length, 0);
  h.T.job = h.job.id; h.ctx.ask = async () => ({});
  const oldRead = h.ctx.loadFlowJob(h.job.id); await action(); pending.resolve(h.job); await oldRead;
  assert.equal(requests.length, 1); assert.equal(h.T.mode, 'new'); assert.equal(h.T.job, null); assert.equal(h.FL.open, null);
  assert.equal(h.FL.detail.original, undefined); assert.deepEqual(h.FL.st.jobs.map(x => x.id), []);
});

test('重做、按轮返工、交棒、批注返工的回执都只从原详情跳转，迟到时不抢页', async () => {
  for (const action of ['fl-round-rework', 'fl-handoff', 'fl-retry', 'fl-rework']) {
    const later = deferred(), results = [], h = onJob({ ask: async () => ({ who: 'codex|one', note: '好' }), vps: async (url, opts) => {
      if (url !== '/flow/action') return sample('next');
      results.push(opts.body); return later.promise;
    } });
    const pending = h.act[action](h.button); await pause();
    assert.equal(results[0].id, 'original', action);
    h.FL.open = h.T.job = 'other';
    later.resolve({ id: 'next' }); await pending;
    assert.equal(h.FL.open, 'other'); assert.equal(h.T.job, 'other');
    h.FL.open = h.T.job = 'original'; await h.act[action](h.button);
    assert.equal(h.T.job, 'next'); assert.equal(h.FL.open, 'next');
  }
});

test('返工与重做检查不同上限，空回执不清稿，成功只清理已送出的批注', async () => {
  const h = onJob(); h.input.value = '字'.repeat(8001); await h.sendFollow();
  assert.equal(h.sent.length, 0); assert.match(h.notices.at(-1)[0], /8000/);
  h.job.mode = 'write'; h.job.fileList = [{ path: '资料' }];
  h.input.value = '字'.repeat(4001); await h.sendFollow();
  assert.match(h.notices.at(-1)[0], /4000/);
  const note = { i: 1, i2: 1, text: '旧批注', file: '资料' };
  h.input.value = '说明'; h.FL.notes.original = Array(101).fill(note);
  await h.sendFollow(); assert.equal(h.sent.length, 0); assert.match(h.notices.at(-1)[0], /100 条/);
  h.FL.notes.original = [{ ...note, text: '字'.repeat(2001) }];
  await h.sendFollow(); assert.equal(h.sent.length, 0); assert.match(h.notices.at(-1)[0], /2000/);
  h.ctx.vps = async () => ({}); h.FL.notes.original = [note]; await h.sendFollow();
  assert.equal(h.input.value, '说明'); assert.equal(h.FL.notes.original.length, 1);
  const d = deferred(); h.ctx.vps = () => d.promise;
  const pending = h.sendFollow();
  h.FL.notes.original = [note, { ...note, text: '新批注' }]; h.input.value = '后写的';
  d.resolve({ id: 'later' }); await pending;
  assert.equal(h.input.value, '后写的'); assert.equal(h.T.job, 'original');
  assert.equal(h.FL.notes.original.length, 1); assert.equal(h.FL.notes.original[0].text, '新批注');
});

const chatData = (id, props = {}) => ({ id, msgs: [], title: '整理资料', cwd: '/资料', running: false, queue: [], queueItems: [], ...props });
function chatting(extra = {}) {
  const h = dispatchPage(extra);
  h.ctx.S.features.chat = true; h.T.masters = { claude: true, agy: true };
  for (const id of ['lp-stop', 'lp-drafts', 'lp-chat-send']) h.add(id);
  h.sec.querySelector = sel => sel === '[data-lpt="send"]' ? h.elements.get('lp-chat-send') : null;
  return h;
}

test('主控进度失败保留对话、重试并去重，旧回包不能倒退或误记第一轮已完成，空闲停刷', async () => {
  const old = deferred(); let result = old.promise;
  const h = chatting({ vps: async () => result });
  const a = h.openChat('c1');
  const messages = [{ n: 1, role: 'user', text: '请列出文件' }, { n: 2, role: 'assistant', text: '第一份文件' }];
  result = chatData('c1', { msgs: messages, running: true });
  await h.chatLoad(); old.resolve(chatData('c1')); await a;
  assert.equal(h.C.running, true); assert.equal(h.C.msgs.length, 2); assert.equal(h.ux.obGet().done.includes('first'), false);
  result = chatData('other'); await h.chatLoad();
  assert.match(h.chatHtml(), /第一份文件.*进度可能已变化|第一份文件.*进度可能有变化/s);
  assert.match(h.chatHtml(), /重新读取/); assert.doesNotMatch(h.chatHtml(), /正在处理/);
  assert.equal(h.timers.get(h.C.poll).ms, 3500);
  result = chatData('c1', { msgs: messages }); await h.chatLoad();
  assert.equal(h.C.msgs.length, 2); assert.equal(h.C.err, ''); assert.equal(h.C.poll, 0);
  assert.equal(h.ux.obGet().done.includes('first'), true);
});

test('对话历史失败仍保留上次列表，重试读空后才说没有对话', async () => {
  let result = { list: [chatData('c1')] };
  const h = chatting({ vps: async () => result });
  h.ctx.LPT.compose('', true); await pause();
  const col = h.elements.get('lp-col'); assert.match(col.innerHTML, /整理资料/);
  result = {}; await h.loadChats();
  assert.match(col.innerHTML, /没能更新.*重新读取.*整理资料/s); assert.doesNotMatch(col.innerHTML, /还没有最近的/);
  result = { list: [] }; await h.loadChats();
  assert.match(col.innerHTML, /还没有最近的/); assert.doesNotMatch(col.innerHTML, /没能更新/);
});

test('主控从队列取回 2 万字符与附件，切走也只追加到原稿，发送后只清原附件', async () => {
  const reply = deferred(), sent = [];
  const queued = { queueItems: [{ text: '摘要', t: 8, attachments: ['资料.md'] }], running: true, queueHold: true };
  const h = chatting({ vps: async (url, o) => {
    if (o?.body) { sent.push(o.body); if (o.body.action === 'queue-take') return reply.promise; return { id: o.body.id }; }
    return url.includes('id=c1') ? chatData('c1', !sent.length ? queued : {}) : chatData('c2');
  } });
  await h.openChat('c1'); h.input.value = '原'.repeat(20000); h.input.dispatchEvent();
  assert.match(h.draftsHtml(), /自动发送已暂停/);
  const li = { dataset: { i: '0', key: '8', chat: 'c1' } };
  const pending = h.dqAct('dq-edit', { closest: () => li });
  assert.equal(sent[0].id, 'c1'); assert.equal(sent[0].expect, '8');
  await h.openChat('c2'); h.input.value = '第二段'; h.input.dispatchEvent();
  reply.resolve({ id: 'c1', taken: { text: '长'.repeat(19999) + '尾', attachments: ['资料.md'] } }); await pending;
  assert.equal(h.input.value, '第二段'); assert.equal(h.C.att.length, 0);
  await h.chatSend(); assert.equal(sent[1].attachments, undefined);
  await h.openChat('c1'); assert.equal(h.input.value.length, 40002); assert.ok(h.input.value.endsWith('尾'));
  assert.deepEqual([...h.C.att], ['资料.md']); await h.chatSend(); assert.equal(sent.length, 2);
  h.input.value = '精简后'; h.input.dispatchEvent(); await h.chatSend();
  assert.deepEqual([...sent[2].attachments], ['资料.md']); assert.equal(h.input.value, ''); assert.equal(h.C.att.length, 0);
});

test('主控确认删除、换人、恢复自动发送或插队时自动换号，旧操作不会落到新对话', async () => {
  for (const act of ['chat-del', 'chat-handoff', 'dq-mode', 'dq-send']) {
    const reply = deferred(), sent = [], labels = [];
    const h = chatting({ ask: async (q, opts) => { labels.push(opts.text); return reply.promise; }, vps: async (url, o) => {
      if (o?.body) sent.push(o.body);
      return url.includes('id=c1') ? chatData('c1', { running: act === 'dq-send', queueItems: [{ text: '一', t: 8 }], queueHold: true }) : chatData('c2');
    } });
    await h.openChat('c1');
    const pending = act.startsWith('chat') ? h.chatAct(act) : h.dqAct(act, { dataset: { v: 'auto' }, closest: () => ({ dataset: { i: '0', key: '8', chat: 'c1' } }) });
    if (act === 'dq-mode') assert.match(labels[0], /1 条.*先点.*立即发送/);
    assert.equal(labels.length, 1, act);
    await h.openChat('c2'); reply.resolve({ to: 'agy|' }); await pending;
    assert.equal(sent.length, 0); assert.equal(h.C.id, 'c2');
  }
});

test('主控发送缺少有效编号保留草稿，自动接手时只在没有草稿时跟过去', async () => {
  let next = '';
  const h = chatting({ vps: async (url, o) => o?.body ? {} : url.includes('id=c1') ? chatData('c1', { autoNext: next }) : chatData('c2') });
  await h.openChat('c1');
  h.input.value = '别清掉'; h.input.dispatchEvent(); await h.chatSend();
  assert.equal(h.input.value, '别清掉'); assert.match(h.notices.at(-1)[0], /对话编号/);
  next = 'c2'; await h.chatLoad();
  assert.equal(h.C.id, 'c1'); assert.match(h.chatHtml(), /打开新对话/);
  h.input.value = ''; h.input.dispatchEvent(); await h.chatLoad(); assert.equal(h.C.id, 'c2');
});

test('侧栏暂停时显示待发条数和入口，慢返回不清新稿，断线保留旧进展和刷新', async () => {
  const reply = deferred();
  let data = chatData('c1', { running: true, queueHold: true, queue: ['待发'], msgs: [{ role: 'assistant', n: 1, text: '已找到文件' }] });
  const h = onJob({ vps: async (_, o) => o?.body ? reply.promise : data });
  for (const id of ['lp-sdc', 'lp-sd-log', 'lp-sd-in', 'lp-sd-hint', 'lp-sd-new', 'lp-sd-open', 'lp-sd-stop', 'lp-sd-who']) h.add(id);
  h.T.tab = 'ask'; h.ux.sideSet('original', { id: 'c1' }); h.sdReset('original'); await h.sideLoad();
  const hint = h.elements.get('lp-sd-hint'), input = h.elements.get('lp-sd-in');
  assert.match(hint.textContent, /1 条待发.*已暂停.*到对话页/); assert.match(input.placeholder, /暂停/);
  input.value = '能改吗'; const send = h.sideSend(); input.value = '后写的新稿'; h.ux.draftPut('side:original', input.value);
  reply.resolve({ id: 'c1', running: true }); await send; await pause();
  assert.equal(h.ux.draftGet('side:original'), '后写的新稿'); assert.equal(input.value, '后写的新稿');
  data = {}; await h.sideLoad();
  assert.match(h.sdLogHtml('original', h.job), /已找到文件.*重新读取/s); assert.equal(h.timers.get(h.SD.poll).ms, 3500);
  data = chatData('c1'); await h.sideLoad(); assert.equal(h.SD.poll, 0);
});

test('附件按入口计算合并上限；读取失败报出名字，换任务或改字后不插入', async () => {
  const h = onJob();
  const file = { name: '说明.txt', type: 'text/plain', size: 0, text: async () => { throw Error('失败'); } };
  h.input.value = '原稿'; await h.attach([file]); assert.match(h.notices.at(-1)[0], /没读到.*说明.txt.*重新选择/);
  file.text = async () => '字'.repeat(3999); await h.attach([file, file]);
  assert.match(h.notices.at(-1)[0], /8000/);
  Object.assign(h.job, { mode: 'write', fileList: [{ path: '说明' }] });
  await h.attach([file]); assert.match(h.notices.at(-1)[0], /4000/);
  assert.equal(h.input.value, '原稿');
  const d = deferred(); file.text = () => d.promise;
  const pending = h.attach([file]); h.T.job = 'other'; h.input.value = '另一单';
  d.resolve('内容'); await pending; assert.equal(h.input.value, '另一单'); assert.match(h.notices.at(-1)[0], /重新选择/);
  h.T.job = h.job.id; const edit = h.attach([file]); h.input.value = '刚写的'; await edit;
  assert.equal(h.input.value, '刚写的');
  h.T.mode = 'new'; h.input.dataset.dk = 'new'; assert.equal(h.attachTarget().max, 50000);
  await h.attach([file]); assert.match(h.input.value, /刚写的.*说明.txt.*内容/s);
  h.T.mode = 'chat'; assert.equal(h.attachTarget().max, 20000);
});

test('Flow 清单区分等允许、确认影响和排队，先带用户去需要处理的单', () => {
  for (const [status, label] of [['awaiting-start', '等你允许开跑'], ['awaiting-impact', '等你确认影响'], ['conflict', '去看冲突'], ['queued', '正在排队']]) {
    const h = task();
    h.FL.st = statusData([...(status === 'queued' ? [] : [sample('别的单', 'running')]), sample('我的单', status)]);
    assert.match(h.obHtml(), new RegExp('data-lp-job="我的单">' + label));
    assert.doesNotMatch(h.obHtml(), /在做了/);
  }
});
test('启动时工作流清单未到、浏览器不能存偏好也能进入 Code，一旦主动切页不抢回来', async () => {
  for (const move of [false, true]) {
    const h = task({ localStorage: { getItem() { throw Error('不让读取'); }, setItem() { throw Error('不让保存'); } } });
    h.T.restored = false; h.FL.st = null;
    let painted = 0;
    h.ctx.LPT.page('code', { paint() { painted++; } });
    h.tick(); h.ctx.LPT.leave(); h.tick();
    if (move) h.ctx.S.page = 'claude';
    await pause(); assert.equal(painted, move ? 0 : 1);
    h.FL.st = statusData([]); h.tick(); assert.equal(painted, move ? 0 : 1);
    assert.equal(h.T.mode, move ? null : 'code');
  }
});

test('N2 ④-3：Code 页选过的文件夹，Flow 新任务默认带上；在 Flow 改选这台电脑的文件夹，Code 页也跟着', async () => {
  const h = dispatchPage();
  h.ctx.localStorage.setItem('lp.codeDir', '/资料');
  h.openNew();
  assert.equal(h.proj.value, 't:local-pc/b', '正好是登记过的项目');
  const h2 = dispatchPage();
  h2.ctx.localStorage.setItem('lp.codeDir', '/资料/第3集');
  h2.openNew();
  assert.equal(h2.proj.value, 't:local-pc/b', '子文件夹：选它所在的大文件夹');
  const h3 = dispatchPage();
  h3.ctx.localStorage.setItem('lp.codeDir', '/资料');
  h3.ctx.localStorage.setItem('lp.codeEnv', 'node:worker');
  h3.openNew();
  assert.equal(h3.proj.value, 't:local-pc/a', 'Code 页用的是别的电脑：不带');
  await h3.pickAct('pk-proj', 't:local-pc/b');
  assert.equal(h3.ctx.localStorage.getItem('lp.codeDir'), '/资料');
});

test('U69 任务概况旧记录来源：缺节点与本机不冒充 VPS，明确远端才显远端', () => {
  const h = task();
  h.FL.st = statusData([]);
  h.FL.nodes = [{ name: 'local-pc', local: true }, { name: 'office-mac', local: false }];
  assert.match(h.jobInfoHtml('j1', { ...sample('j1'), node: '' }), /未记录/);
  assert.match(h.jobInfoHtml('j2', { ...sample('j2'), node: 'vps' }), /未记录/);
  assert.match(h.jobInfoHtml('j3', { ...sample('j3'), node: 'local-pc' }), /这台电脑/);
  assert.doesNotMatch(h.jobInfoHtml('j3', { ...sample('j3'), node: 'local-pc' }), /local-pc|VPS/);
  assert.match(h.jobInfoHtml('j4', { ...sample('j4'), node: 'office-mac' }), /远端 · office-mac/);
});

test('④-6 认路弹窗不预选第一项且展示摘要与猜测原因；④-7 撤销确认框说人话', async () => {
  const asks = [];
  const h = task({ ask: async (title, opts) => { asks.push({ title, opts }); return { place: 'sub2' }; } });
  const chosen = await h.ctx.flAskPlace({
    why: '任务里提到两个文件夹',
    choices: [
      { id: 'sub1', label: '短视频', kind: 'video', summary: '3 个 mp4' },
      { id: 'sub2', label: '文案', kind: 'docs', summary: '5 篇草稿' },
    ],
  });
  assert.equal(chosen, 'sub2');
  const f = asks[0].opts.fields[0];
  assert.equal(f.type, 'radio');
  assert.equal(f.required, true);
  assert.equal(f.value, '', '不默认预选第一项');
  assert.match(f.options[0][2], /3 个 mp4/);
  assert.match(f.options[0][3], /猜测原因/);

  // ④-7 撤销确认框说人话
  asks.length = 0;
  h.FL.detail.j1 = { ...sample('j1', 'applied'), node: 'local-pc', files: 1, fileList: [{ path: 'a.md' }], title: '改标题' };
  const revHtml = h.ctx.flRevertHtml(h.FL.detail.j1, 'j1');
  assert.match(revHtml, /恢复到这一单之前/);
  assert.doesNotMatch(revHtml, /补丁|撤销提交/);
  h.ctx.ask = async (title, opts) => { asks.push({ title, opts }); return null; };
  await h.act['fl-revert']({ dataset: { id: 'j1' } });
  assert.match(asks[0].title, /恢复到这一单之前/);
  assert.match(asks[0].opts.html, /这台电脑[\s\S]*你后来自己改的内容会保留/);
  assert.doesNotMatch(asks[0].opts.html, /local-pc|撤销提交|没提交的改动/);
});

test('④-8 详情页底部补充框带标题与开新任务入口，输入无关内容提示开新任务；O5/U10 带可点 @ 和 /', () => {
  const h = task();
  const compHtml = h.composer('task');
  assert.match(compHtml, /对这一单补充要求（在这一单上接着改）/);
  assert.match(compHtml, /data-lpt="as-new">这是个新任务</);
  assert.match(compHtml, /data-cm-ins="@"/);
  assert.match(compHtml, /data-cm-ins="\/"/);
  h.T.mode = 'task';
  const box = h.add('lp-unrelated', { hidden: true });
  const input = h.add('lp-input', { value: '再把声音降轻一点' });
  h.updateUnrelated(input, { title: '给视频降噪', prompt: '处理镜头01背景噪声' });
  assert.equal(box.hidden, true);
  input.value = '帮我写一份下个月团建预算方案和报名表';
  h.updateUnrelated(input, { title: '给视频降噪', prompt: '处理镜头01背景噪声' });
  assert.equal(box.hidden, false);
});

test('「这是个新任务」把写好的话和这一单的文件夹带到新任务；新任务有别的草稿时先问，不替换就两边都不动', async () => {
  const h = dispatchPage();
  const click = lpt => h.onSecClick({ target: { closest: s => (s === '[data-lpt]' ? { dataset: { lpt } } : null) } });
  const onJob = (text) => {
    h.T.mode = 'task'; h.T.job = 'j1'; h.T.version++;
    h.input.dataset.dk = 't:j1'; h.input.value = text; h.ux.draftPut('t:j1', text);
  };
  h.FL.detail.j1 = { ...sample('j1', 'done'), node: 'local-pc', project: 'b' };
  onJob('另外帮我把发票按月份分好');
  assert.equal(await click('as-new'), true);
  assert.equal(h.T.mode, 'new');
  assert.equal(h.ux.draftGet('new'), '另外帮我把发票按月份分好');
  assert.equal(h.input.value, '另外帮我把发票按月份分好');
  assert.equal(h.ux.draftGet('t:j1'), '');
  assert.equal(h.T.form.project, 't:local-pc/b');
  assert.equal(h.T.fill, null);

  onJob('再做一份目录');
  assert.equal(await click('as-new'), false);
  assert.equal(h.T.mode, 'task');
  assert.equal(h.ux.draftGet('new'), '另外帮我把发票按月份分好');
  assert.equal(h.ux.draftGet('t:j1'), '再做一份目录');
});

test('Ctrl+Shift+T 只在 Flow 模式、没有弹窗时重开刚关的单；Code 模式下不把人带去工作流单', () => {
  const h = task();
  const key = h.events.keydown.find(fn => String(fn).includes('reopen()'));
  const press = () => { let handled = false; key({ ctrlKey: true, shiftKey: true, key: 'T', preventDefault() { handled = true; } }); return handled; };
  h.T.mode = 'code'; h.ctx.document.documentElement.dataset.app = 'code';
  assert.equal(press(), false, 'Code 模式不响应');
  h.T.mode = 'task'; h.ctx.document.documentElement.dataset.app = 'flow';
  h.add('dialog[open]');
  assert.equal(press(), false, '有弹窗时不响应');
  h.elements.delete('dialog[open]');
  assert.equal(press(), true);
  assert.match(String(h.notices.at(-1)?.[0]), /没有刚关掉的标签/, 'Flow 模式照常处理');
});

test('输入框被手机权限锁住时附文件提示要到电脑上做，不说终端里正在聊', async () => {
  const h = task(), input = editor(h);
  input.disabled = true; input.dataset.lpGate = '1';
  await h.attach([{ name: 'a.txt' }]);
  assert.equal(h.notices.at(-1)[0], '这一步要到电脑上做');
  delete input.dataset.lpGate;
  await h.attach([{ name: 'a.txt' }]);
  assert.match(h.notices.at(-1)[0], /终端里正在聊/);
});

test('④-9没改动的单不提示看改动再批准，显示知道了；视频输出单不提批准；空改动单不能批准', async () => {
  const posts = [];
  const h = task({ vps: async (u, o) => { posts.push({ u, o }); return {}; } });
  const emptyDone = { ...sample('j1', 'done'), noVerify: true, fileList: [], files: 0 };
  const html = h.colHtml('j1', emptyDone, emptyDone);
  assert.doesNotMatch(html, /先看改了哪些文件|决定是否批准|data-a="approve"/);
  assert.match(html, /这一单没有改任何文件/);
  assert.match(html, /data-lpt="ack-empty"[^>]*>知道了</);

  const videoDone = { ...sample('j2', 'done'), noVerify: true, fileList: [], files: 0, outputs: 1, outputList: [{ path: 'out.mp4', size: 12000 }] };
  const vhtml = h.colHtml('j2', videoDone, videoDone);
  assert.doesNotMatch(vhtml, /先看改了哪些文件|决定是否批准|这一单没有改任何文件/);
  assert.match(vhtml, /输出\/j2\//);
  assert.match(vhtml, /不满意，恢复原样/);

  // 改动单有真实改动时带 O5 风险说明
  const withFile = { ...sample('j3', 'awaiting'), ...change, noVerify: true };
  assert.match(h.colHtml('j3', withFile, withFile), /class="lp-risk-line lp-risk-write"/);

  // 空 fileList 无法触发批准提交
  h.FL.detail.j4 = { ...sample('j4', 'awaiting'), fileList: [], files: 0 };
  await h.act['fl-do']({ dataset: { a: 'approve', id: 'j4', sha256: 'x' } });
  assert.equal(posts.length, 0);
  assert.match(h.notices.at(-1)[0], /没有改任何文件/);
});

test('D2 悬浮窗 / 规则 / 流程 / 节点卡片点单号都进对话式任务页（flOpenJob），不在最近 50 单里的老单也能开；Code 模式里点到先切回 Flow 落到这一单', async () => {
  const asked = [];
  const h = task({ vps: async (u) => { asked.push(u); const id = new URL(u, 'http://x').searchParams.get('id'); return id ? { ...sample(id, 'done'), title: '老单' + id } : {}; } });
  h.FL.st = statusData([sample('new1', 'running')]); editor(h);
  for (const [act, id] of [['fw-job', 'old1'], ['fc-job', 'old2'], ['nd-open', 'old3'], ['pp-job', 'old4']]) {
    await h.act[act]({ dataset: { id } }); await pause();
    assert.equal(h.T.mode, 'task', act); assert.equal(h.T.job, id, act);
    assert.ok(asked.some(u => u.startsWith('/flow/job?id=' + id)), act + ' 单独拉详情');
    assert.match(h.colHtml(id, null, h.FL.detail[id]), new RegExp('老单' + id), act);
  }
  const to = [];
  h.ctx.lpSetApp = (m, o) => to.push([m, o.job]);
  h.ctx.document.documentElement.dataset.app = 'code';
  h.act['fw-job']({ dataset: { id: 'old5' } });
  assert.deepEqual(to, [['flow', 'old5']]);
});
test('定案 8 / B7：没改动单点「知道了」只关这张卡片，留在这一单，不跳新任务页', () => {
  const h = task({ vps: () => new Promise(() => {}) });
  const emptyDone = { ...sample('j1', 'done'), noVerify: true, fileList: [], files: 0 };
  h.FL.st = statusData([emptyDone]); editor(h); h.open('j1');
  h.onSecClick({ target: { closest: s => (s === '[data-lpt]' ? { dataset: { lpt: 'ack-empty', id: 'j1' } } : null) } });
  assert.equal(h.T.mode, 'task'); assert.equal(h.T.job, 'j1');
  assert.doesNotMatch(h.colHtml('j1', emptyDone, emptyDone), /data-lpt="ack-empty"/);
  assert.match(h.colHtml('j1', emptyDone, emptyDone), /这一单没有改任何文件/);
});
test('⑥-1 交棒与删除确认后若主控进入运行中，给明确提示而不是静默返回', async () => {
  const h = task({ ask: async () => ({ to: 'agy|' }) });
  h.T.mode = 'chat'; h.T.chat = 'c1'; h.C.id = 'c1'; h.C.master = 'claude'; h.T.masters = { claude: true, agy: { installed: true, loggedIn: true } };
  h.ctx.ask = async () => { h.C.running = true; return { to: 'agy|' }; };
  await h.chatAct('chat-handoff');
  assert.match(h.notices.at(-1)[0], /正在回复中/);
  h.C.running = false;
  h.ctx.ask = async () => { h.C.terminalOpen = true; return true; };
  await h.chatAct('chat-del');
  assert.match(h.notices.at(-1)[0], /终端/);
});

test('⑥-1 按量列表未到时执行者下拉带正在检测占位，避免短暂空白；O6 练习文件夹按钮可创建并填示范', async () => {
  const h = task({
    api: async (url) => url === '/api/practice-folder' ? { path: '/home/u/loop-playground', label: '练习文件夹', example: '先看看练习文件夹' } : {},
  });
  h.ctx.S.features = { loopProviders: true, accounts: true };
  const optsHtml = h.ctx.flExecHtml([{ id: 'opencode', name: 'OpenCode', ok: true }]);
  assert.match(optsHtml, /正在检测按量账号/);
  // O6 一键练习文件夹
  h.T.mode = 'new';
  const input = editor(h);
  h.add('lp-c-proj'); h.add('lp-c-exec'); h.add('lp-c-mode', { value: 'read' });
  const path = await h.usePlayground();
  assert.equal(path, '/home/u/loop-playground');
  assert.equal(input.value, '先看看练习文件夹');
});

function previewDom(h) {
  const roList = [];
  const moList = [];
  function makeNode(tag) {
    let htmlVal = '';
    const attrs = new Map(), listeners = new Map(), classes = new Set();
    const node = {
      tagName: String(tag).toUpperCase(), id: '', className: '', textContent: '', value: '',
      hidden: false, title: '', type: '', srcdoc: '', scrollTop: 0, scrollLeft: 0,
      clientWidth: 620, clientHeight: 500, isConnected: true,
      dataset: {}, style: {}, children: [], parentNode: null,
      get innerHTML() { return htmlVal; },
      set innerHTML(v) { htmlVal = String(v || ''); node.children = []; },
      classList: {
        add(...cs) { cs.forEach((c) => classes.add(c)); },
        remove(...cs) { cs.forEach((c) => classes.delete(c)); },
        toggle(c, on) { const v = on === undefined ? !classes.has(c) : Boolean(on); if (v) classes.add(c); else classes.delete(c); return v; },
        contains: (c) => classes.has(c),
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      removeAttribute(k) { attrs.delete(k); },
      addEventListener(ev, fn) { if (!listeners.has(ev)) listeners.set(ev, []); listeners.get(ev).push(fn); },
      dispatch(ev, payload = {}) { for (const fn of (listeners.get(ev) || []).slice()) fn({ target: node, preventDefault() {}, stopPropagation() {}, ...payload }); },
      append(...kids) {
        for (const k of kids) {
          if (typeof k === 'string') node.children.push({ textContent: k, className: '', dataset: {}, children: [] });
          else if (k) { k.parentNode = node; node.children.push(k); }
        }
      },
      replaceChildren(...kids) { node.children = []; node.append(...kids); },
      focus() { h.ctx.document.activeElement = node; },
      closest: () => null,
      querySelector: () => null,
      get childElementCount() { return node.children.length; },
    };
    return node;
  }
  const allOf = (root, pred, out = []) => {
    if (!root) return out;
    if (pred(root)) out.push(root);
    for (const c of root.children || []) allOf(c, pred, out);
    return out;
  };
  const visibleText = (root) => {
    if (!root || root.hidden) return '';
    if (!root.children || !root.children.length) return root.textContent || '';
    return (root.textContent || '') + root.children.map(visibleText).join(' ');
  };
  h.ctx.document.createElement = (tag) => makeNode(tag);
  h.ctx.ResizeObserver = class {
    constructor(cb) { this.cb = cb; this.targets = []; roList.push(this); }
    observe(el) { this.targets.push(el); }
    disconnect() { this.disconnected = true; }
    fire(width, height) {
      if (this.disconnected) return;
      for (const el of this.targets) { el.clientWidth = width; el.clientHeight = height; }
      // 模拟真实浏览器：contentRect 不含左右/上下各 16px 内边距
      this.cb([{ contentRect: { width: Math.max(0, width - 32), height: Math.max(0, height - 32) } }]);
    }
  };
  h.ctx.MutationObserver = class {
    constructor(cb) { this.cb = cb; this.targets = []; moList.push(this); }
    observe(el) { this.targets.push(el); }
    disconnect() { this.disconnected = true; }
    fire() { if (!this.disconnected) this.cb([]); }
  };
  return { makeNode, allOf, visibleText, roList, moList };
}

test('K 单（Flow 预览）：W2 视口切换 + 同宽度点按钮与 resize 一致 + 热刷新保选择与滚动，不落存储', async () => {
  let fileRes = { path: 'demo.html', sha256: 'sha1', text: '<h1>第一版</h1>' };
  const h = task({ vps: async () => fileRes });
  const dom = previewDom(h);
  const ws = dom.makeNode('aside'); ws.id = 'lp-ws'; h.elements.set('lp-ws', ws);
  const box = dom.makeNode('div'); box.id = 'lp-pv'; box.dataset = { job: 'j1', path: 'demo.html', mode: 'view' };
  h.elements.set('lp-pv', box);
  h.T.mode = 'task'; h.T.job = 'j1'; h.T.tab = 'file'; h.T.ws = true;
  h.FL.detail.j1 = { ...sample('j1', 'running'), fileList: [{ path: 'demo.html', st: 'M' }, { path: 'other.html', st: 'M' }, { path: 'doc.md', st: 'M' }] };

  h.pvRender(box, fileRes);
  const vpBtns = dom.allOf(box, (n) => n.tagName === 'BUTTON' && n.dataset.vp);
  assert.deepEqual(vpBtns.map((b) => b.textContent), ['自适应', '手机 375', '桌面 1280']);
  assert.equal(vpBtns[0].getAttribute('aria-pressed'), 'true');
  assert.equal(vpBtns[1].getAttribute('aria-pressed'), 'false');
  assert.equal(vpBtns[2].getAttribute('aria-pressed'), 'false');
  // 自适应档保留 Flow 原有提示语和 lp-pvframe 类，不写死宽高与缩放
  const hintEl = dom.allOf(box, (n) => n.className === 'lp-pvhint')[0];
  assert.equal(hintEl.textContent, '预览不运行脚本，相对路径的样式和图片不会加载');
  let frame = dom.allOf(box, (n) => n.tagName === 'IFRAME')[0];
  let screen = dom.allOf(box, (n) => n.className === 'lp-pvscreen')[0];
  assert.equal(frame.getAttribute('sandbox'), '');
  assert.match(frame.className, /\blp-pvframe\b/);
  assert.equal(frame.style.width, '');
  assert.equal(frame.style.transform, '');
  assert.equal(screen.style.width, '');

  // 切到手机 375：定宽 375px、右栏足够宽不缩放；右栏变窄到 320px 后等比缩小
  vpBtns[1].dispatch('click');
  assert.equal(vpBtns[1].getAttribute('aria-pressed'), 'true');
  assert.equal(frame.style.width, '375px');
  assert.equal(screen.style.width, '375px');
  assert.equal(frame.style.transform, '');
  dom.roList.at(-1).fire(320, 500);
  assert.equal(frame.style.width, '375px');
  assert.equal(screen.style.width, '288px');
  assert.match(frame.style.transform, /^scale\(0\.768/);

  // 同一宽度（700x500）下：点按钮切到「桌面 1280」与触发 ResizeObserver（contentRect 已扣 padding）得到的宽度、缩放比完全一致
  const stage = dom.allOf(box, (n) => n.className === 'lp-pvstage')[0];
  const zoom = dom.allOf(box, (n) => n.className.includes('lp-pvzoom'))[0];
  stage.clientWidth = 700;
  stage.clientHeight = 500;
  vpBtns[2].dispatch('click');
  const clickW = screen.style.width;
  const clickH = screen.style.height;
  const clickZoom = zoom.textContent;
  const clickTransform = frame.style.transform;
  assert.equal(clickW, '668px');
  assert.equal(clickZoom, '52%');
  dom.roList.at(-1).fire(700, 500);
  assert.equal(screen.style.width, clickW, '同宽度 resize 后宽度必须与点按钮一致，不得二次扣 padding');
  assert.equal(screen.style.height, clickH);
  assert.equal(zoom.textContent, clickZoom, '同宽度 resize 后缩放比必须与点按钮一致');
  assert.equal(frame.style.transform, clickTransform);

  // 右栏变宽用 ResizeObserver 重算
  dom.roList.at(-1).fire(900, 600);
  assert.equal(frame.style.width, '1280px');
  assert.equal(screen.style.width, '868px');
  assert.equal(zoom.hidden, false);
  assert.equal(zoom.textContent, '68%');

  // 2 秒热刷新不冲掉视口选择和滚动位置
  stage.scrollTop = 180;
  h.pvRender(box, { path: 'demo.html', sha256: 'sha2', text: '<h1>第二版</h1>' });
  assert.equal(h.pvHtml.state().viewport, 'desktop');
  assert.equal(stage.scrollTop, 180);
  frame = dom.allOf(box, (n) => n.tagName === 'IFRAME')[0];
  assert.equal(frame.srcdoc, '<h1>第二版</h1>');
  assert.equal(frame.getAttribute('sandbox'), '');

  // 同一单内切到另一个 HTML 文件：视口选择保留；切到另一张单：回到自适应
  box.dataset.path = 'other.html';
  h.pvRender(box, { path: 'other.html', sha256: 'sha3', text: '<p>另一个</p>' });
  assert.equal(h.pvHtml.state().viewport, 'desktop');
  box.dataset.job = 'j2'; box.dataset.path = 'demo.html';
  h.FL.detail.j2 = { ...sample('j2', 'done'), fileList: [{ path: 'demo.html', st: 'M' }] };
  h.pvRender(box, { path: 'demo.html', sha256: 'sha4', text: '<p>新单</p>' });
  assert.equal(h.pvHtml.state().viewport, 'auto');

  // Markdown / SVG 不出视口切换
  box.dataset.path = 'doc.md';
  h.pvRender(box, { path: 'doc.md', sha256: 'md1', text: '# 标题' });
  assert.equal(h.pvHtml.state(), null);
  assert.equal(dom.allOf(box, (n) => n.className === 'lp-pvtools').length, 0);

  // 没有任何视口状态写入 localStorage / sessionStorage
  assert.equal(h.store.size, 0);
});

test('K 单（Flow 预览）：静态 sandbox 仅有空串且无试运行开关、窄屏/手机隐藏工具条、关闭/切文件/重建断开 ResizeObserver', () => {
  const h = task();
  const dom = previewDom(h);
  const wf = dom.makeNode('div'); wf.id = 'lp-wf'; wf.className = 'lp-wf'; h.elements.set('lp-wf', wf);
  const ws = dom.makeNode('aside'); ws.id = 'lp-ws'; ws.closest = (sel) => (sel === '.lp-wf' ? wf : null); h.elements.set('lp-ws', ws);
  const box = dom.makeNode('div'); box.id = 'lp-pv'; box.dataset = { job: 'j1', path: 'app.html', mode: 'view' };
  h.elements.set('lp-pv', box);
  h.T.mode = 'task'; h.T.job = 'j1'; h.T.tab = 'file'; h.T.ws = true;
  h.FL.detail.j1 = { ...sample('j1', 'running'), fileList: [{ path: 'app.html', st: 'M' }, { path: 'b.html', st: 'M' }, { path: 'note.md', st: 'M' }] };

  const html1 = '<!doctype html><script>window.x=1</script>';
  h.pvRender(box, { path: 'app.html', sha256: 'v1', text: html1 });

  // 仅有空串 sandbox，无试运行脚本开关与确认条，无技术行话
  const frame = dom.allOf(box, (n) => n.tagName === 'IFRAME')[0];
  assert.equal(frame.getAttribute('sandbox'), '');
  assert.equal(frame.srcdoc, html1);
  assert.equal(dom.allOf(box, (n) => n.dataset.pv === 'script').length, 0);
  assert.equal(dom.allOf(box, (n) => n.className === 'lp-pvconfirm').length, 0);
  assert.doesNotMatch(dom.visibleText(box), /试运行脚本|脚本运行中|sandbox|CSP|iframe|viewport|srcdoc/i);

  // 1) 切文件（HTML -> 另一 HTML）：旧 ResizeObserver 必须断开
  const ro1 = dom.roList.at(-1);
  assert.equal(Boolean(ro1.disconnected), false);
  box.dataset.path = 'b.html';
  h.pvRender(box, { path: 'b.html', sha256: 'b1', text: '<p>b</p>' });
  assert.equal(ro1.disconnected, true, '切到另一个 HTML 文件时旧 ResizeObserver 应断开');
  const ro2 = dom.roList.at(-1);
  assert.notEqual(ro2, ro1);
  assert.equal(Boolean(ro2.disconnected), false);

  // 2) 切文件（HTML -> 非 HTML）：ResizeObserver 断开且不新建
  const roCountBeforeMd = dom.roList.length;
  box.dataset.path = 'note.md';
  h.pvRender(box, { path: 'note.md', sha256: 'm1', text: '# md' });
  assert.equal(ro2.disconnected, true, '切到 Markdown 文件时 ResizeObserver 应断开');
  assert.equal(dom.roList.length, roCountBeforeMd);

  // 3) 预览关闭（T.ws = false -> pvMount，以及 lp-wf.closed -> MutationObserver）：ResizeObserver 断开
  box.dataset.path = 'app.html';
  h.pvRender(box, { path: 'app.html', sha256: 'v1', text: html1 });
  const ro3 = dom.roList.at(-1);
  h.T.ws = false;
  h.pvMount('j1', h.FL.detail.j1);
  assert.equal(ro3.disconnected, true, '关闭右栏后 pvMount 应断开 ResizeObserver');
  assert.equal(h.pvHtml.state(), null);

  h.T.ws = true;
  h.pvRender(box, { path: 'app.html', sha256: 'v1', text: html1 });
  const ro4 = dom.roList.at(-1);
  box.isConnected = false;
  dom.moList.at(-1).fire();
  assert.equal(ro4.disconnected, true, '预览容器移出 DOM 时 MutationObserver 应断开 ResizeObserver');
  assert.equal(h.pvHtml.state(), null);
  box.isConnected = true;

  // 4) 重建（新容器节点 / 窄屏切宽屏）：旧 ResizeObserver 必须断开
  h.pvRender(box, { path: 'app.html', sha256: 'v1', text: html1 });
  const ro5 = dom.roList.at(-1);
  const box2 = dom.makeNode('div'); box2.id = 'lp-pv'; box2.dataset = { job: 'j1', path: 'app.html', mode: 'view' };
  h.elements.set('lp-pv', box2);
  h.pvRender(box2, { path: 'app.html', sha256: 'v1', text: html1 });
  assert.equal(ro5.disconnected, true, '容器节点重建时旧 ResizeObserver 应断开');
  const ro6 = dom.roList.at(-1);

  // 窄屏（html.lp-narrow）和手机（window.LoopPhone）：不出视口切换且保持 sandbox=""，切换重建时旧 ResizeObserver 断开
  h.ctx.document.documentElement.classList.contains = (c) => c === 'lp-narrow';
  h.pvRender(box2, { path: 'app.html', sha256: 'v2', text: '<p>narrow</p>' });
  assert.equal(ro6.disconnected, true, '宽窄屏重建时旧 ResizeObserver 应断开');
  assert.equal(dom.allOf(box2, (n) => n.className === 'lp-pvtools').length, 0);
  assert.equal(dom.allOf(box2, (n) => n.tagName === 'IFRAME')[0].getAttribute('sandbox'), '');

  h.ctx.document.documentElement.classList.contains = () => false;
  h.ctx.LoopPhone = { can: () => true };
  h.pvRender(box2, { path: 'app.html', sha256: 'v3', text: '<p>phone</p>' });
  assert.equal(dom.allOf(box2, (n) => n.className === 'lp-pvtools').length, 0);
  assert.equal(dom.allOf(box2, (n) => n.tagName === 'IFRAME')[0].getAttribute('sandbox'), '');
  assert.equal(h.store.size, 0);
});

test('O 单（Flow 预览）：试运行脚本开关条件、就地确认、开票挂载、视口切换不重建、热刷新、重新加载、停止与回到关、报错和非法地址处理', async () => {
  const mkTicket = (ch) => ch.repeat(64);
  const ticketCalls = [];
  let nextResp = () => ({ ticket: mkTicket('a'), url: '/preview-run/' + mkTicket('a'), path: 'demo.html', sha256: 's1', expiresIn: 300000 });
  const h = task({
    api: async (url, opts) => {
      ticketCalls.push({ url, opts: JSON.parse(JSON.stringify(opts)) });
      return nextResp(url, opts);
    },
    ask: async () => { throw new Error('不得弹出系统对话框'); },
  });
  const dom = previewDom(h);
  // 校验 iframe 插入页面之前就已经设好 sandbox / referrerpolicy / src，且运行中 iframe 无 srcdoc
  const origCreate = h.ctx.document.createElement;
  const mountSnapshots = [];
  h.ctx.document.createElement = (tag) => {
    const node = origCreate(tag);
    const origAppend = node.append.bind(node);
    node.append = (...kids) => {
      for (const k of kids) {
        if (k && k.tagName === 'IFRAME') {
          mountSnapshots.push({
            sandbox: k.getAttribute('sandbox'),
            referrerpolicy: k.getAttribute('referrerpolicy'),
            src: k.getAttribute('src'),
            srcdoc: k.srcdoc,
          });
        }
      }
      return origAppend(...kids);
    };
    return node;
  };
  const page = dom.makeNode('section'); page.id = 'page-lp'; page.classList.add('lp-page', 'on');
  const wf = dom.makeNode('div'); wf.id = 'lp-wf'; wf.className = 'lp-wf'; wf.closest = (sel) => (sel === '#page-lp' ? page : null);
  const ws = dom.makeNode('aside'); ws.id = 'lp-ws'; ws.closest = (sel) => (sel === '.lp-wf' ? wf : sel === '#page-lp' ? page : null);
  h.elements.set('lp-wf', wf);
  h.elements.set('lp-ws', ws);
  const box = dom.makeNode('div'); box.id = 'lp-pv'; box.dataset = { job: 'j1', path: 'demo.html', mode: 'view' };
  h.elements.set('lp-pv', box);
  h.T.mode = 'task'; h.T.job = 'j1'; h.T.tab = 'file'; h.T.ws = true;
  h.FL.detail.j1 = { ...sample('j1', 'running'), fileList: [{ path: 'demo.html', st: 'M' }, { path: 'other.htm', st: 'M' }, { path: 'doc.md', st: 'M' }] };
  const findPv = (root, name) => dom.allOf(root, (n) => n.dataset && n.dataset.pv === name)[0];

  // 1) 无 vpscWin / runPreview !== 1 / 窄屏 / LoopPhone / 非 HTML：一律不出开关、不调开票接口
  for (const badWin of [undefined, { v: 1 }, { v: 2, runPreview: 0 }, { v: 2, runPreview: 2 }, { v: 2, runPreview: true }, { v: 2, runPreview: '1' }]) {
    if (badWin === undefined) delete h.ctx.vpscWin; else h.ctx.vpscWin = badWin;
    h.pvRender(box, { path: 'demo.html', sha256: 's1', text: '<h1>v1</h1>' });
    assert.equal(findPv(box, 'script'), undefined, '条件不满足不得出开关：' + JSON.stringify(badWin));
    assert.equal(dom.allOf(box, (n) => n.tagName === 'IFRAME')[0].getAttribute('sandbox'), '');
  }
  h.ctx.vpscWin = { v: 2, runPreview: 1 };
  h.ctx.document.documentElement.classList.contains = (c) => c === 'lp-narrow';
  h.pvRender(box, { path: 'demo.html', sha256: 's1', text: '<h1>v1</h1>' });
  assert.equal(findPv(box, 'script'), undefined, '窄屏不出开关');
  h.ctx.document.documentElement.classList.contains = () => false;
  h.ctx.LoopPhone = { can: () => true };
  h.pvRender(box, { path: 'demo.html', sha256: 's1', text: '<h1>v1</h1>' });
  assert.equal(findPv(box, 'script'), undefined, '手机 LoopPhone 不出开关');
  delete h.ctx.LoopPhone;
  box.dataset.path = 'doc.md';
  h.pvRender(box, { path: 'doc.md', sha256: 'm1', text: '# hi' });
  assert.equal(findPv(box, 'script'), undefined, '非 HTML 文件不出开关');
  assert.equal(ticketCalls.length, 0, '未满足条件及未确认前不得调开票接口');

  // 2) 满足条件：默认关（sandbox="" + srcdoc），工具条出「试运行脚本」开关
  box.dataset.path = 'demo.html';
  mountSnapshots.length = 0;
  h.pvRender(box, { path: 'demo.html', sha256: 's1', text: '<h1>v1</h1><script>1</script>' });
  const swBtn = findPv(box, 'script');
  assert.ok(swBtn, '满足条件应出现试运行脚本开关');
  assert.equal(swBtn.textContent, '试运行脚本');
  assert.equal(swBtn.getAttribute('role'), 'switch');
  assert.equal(swBtn.getAttribute('aria-checked'), 'false');
  assert.equal(h.pvHtml.state().running, false);
  const staticFrame1 = dom.allOf(box, (n) => n.tagName === 'IFRAME')[0];
  assert.equal(staticFrame1.getAttribute('sandbox'), '');
  assert.equal(staticFrame1.srcdoc, '<h1>v1</h1><script>1</script>');
  assert.equal(staticFrame1.getAttribute('src'), null);
  assert.equal(ticketCalls.length, 0);

  // 3) 点开关 → 就地说明（不弹系统对话框）→ 取消 / Esc 都不开票；确认后调一次开票并新建 iframe
  swBtn.dispatch('click');
  const confirmEl = dom.allOf(box, (n) => n.className === 'lp-pvconfirm')[0];
  assert.equal(confirmEl.hidden, false);
  assert.match(dom.visibleText(confirmEl), /页面里的脚本会在隔离的框里运行：读不到这台电脑上的文件和回环的数据，发不出网络请求。只对当前这个文件有效。/);
  assert.equal(ticketCalls.length, 0, '展开说明前不得调接口');
  findPv(box, 'cancel').dispatch('click');
  assert.equal(confirmEl.hidden, true);
  assert.equal(h.ctx.document.activeElement, swBtn, '取消后焦点回到开关');
  swBtn.dispatch('click');
  confirmEl.dispatch('keydown', { key: 'Escape' });
  assert.equal(confirmEl.hidden, true);
  assert.equal(ticketCalls.length, 0);

  swBtn.dispatch('click');
  mountSnapshots.length = 0;
  findPv(box, 'confirm').dispatch('click');
  await pause();
  assert.equal(ticketCalls.length, 1);
  assert.deepEqual(ticketCalls[0], { url: '/api/preview-run', opts: { method: 'POST', body: { kind: 'flow', id: 'j1', path: 'demo.html' } } });
  const runFrame1 = dom.allOf(box, (n) => n.tagName === 'IFRAME')[0];
  assert.notEqual(runFrame1, staticFrame1, '确认后必须新建 iframe');
  assert.equal(runFrame1.getAttribute('sandbox'), 'allow-scripts');
  assert.equal(runFrame1.getAttribute('referrerpolicy'), 'no-referrer');
  assert.equal(runFrame1.getAttribute('src'), '/preview-run/' + mkTicket('a'));
  assert.equal(runFrame1.getAttribute('srcdoc'), null);
  assert.equal(runFrame1.srcdoc, '');
  assert.deepEqual(mountSnapshots.at(-1), {
    sandbox: 'allow-scripts',
    referrerpolicy: 'no-referrer',
    src: '/preview-run/' + mkTicket('a'),
    srcdoc: '',
  }, '属性必须在插入页面之前就设好');
  assert.equal(h.pvHtml.state().running, true);
  assert.equal(swBtn.getAttribute('aria-checked'), 'true');
  const visRunning = dom.visibleText(box);
  assert.match(visRunning, /脚本运行中 · 隔离/);
  assert.match(visRunning, /页面要是刷新了自己会变成报错页，点「重新加载」即可/);
  assert.doesNotMatch(visRunning, /点这里/, '可见的提示是一行字，点不了，不能说「点这里」');
  assert.match(visRunning, /重新加载/);
  assert.match(visRunning, /停止/);
  assert.doesNotMatch(visRunning, /sandbox|CSP|iframe|srcdoc|票据/i, '可见文案不得出现技术词');
  assert.doesNotMatch(visRunning, new RegExp(mkTicket('a')), '界面上不得显示票据');
  const liveEl = dom.allOf(box, (n) => n.getAttribute('aria-live') === 'polite' && n.getAttribute('role') === 'status')[0];
  assert.match(liveEl.textContent, /脚本运行中/);

  // 4) 试运行时切三档视口与拖宽：不重新要票、不重建 iframe
  const vpBtns = dom.allOf(box, (n) => n.tagName === 'BUTTON' && n.dataset.vp);
  const stage = dom.allOf(box, (n) => n.className === 'lp-pvstage')[0];
  stage.clientWidth = 700; stage.clientHeight = 500;
  vpBtns[1].dispatch('click');
  assert.equal(runFrame1.style.width, '375px');
  vpBtns[2].dispatch('click');
  assert.equal(runFrame1.style.width, '1280px');
  dom.roList.at(-1).fire(900, 600);
  vpBtns[0].dispatch('click');
  assert.equal(ticketCalls.length, 1, '切视口档位和缩放不得重新要票');
  assert.equal(dom.allOf(box, (n) => n.tagName === 'IFRAME')[0], runFrame1, '切视口档位不得重建 iframe');

  // 5) 点「重新加载」：重新要票、重建新 iframe
  nextResp = () => ({ ticket: mkTicket('b'), url: '/preview-run/' + mkTicket('b'), path: 'demo.html', sha256: 's1', expiresIn: 300000 });
  findPv(box, 'reload').dispatch('click');
  await pause();
  assert.equal(ticketCalls.length, 2);
  const runFrame2 = dom.allOf(box, (n) => n.tagName === 'IFRAME')[0];
  assert.notEqual(runFrame2, runFrame1);
  assert.equal(runFrame2.getAttribute('src'), '/preview-run/' + mkTicket('b'));
  assert.equal(dom.allOf(box, (n) => n === runFrame1).length, 0, '旧 iframe 必须已从页面移除');

  // 6) 热刷新：内容未变不再要票、iframe 不变；内容变了重新要票、换新 iframe 且保留滚动位置与视口
  vpBtns[2].dispatch('click');
  stage.scrollTop = 140;
  h.pvRender(box, { path: 'demo.html', sha256: 's1', text: '<h1>v1</h1><script>1</script>' });
  await pause();
  assert.equal(ticketCalls.length, 2, '热刷新内容未变不得重新要票');
  assert.equal(dom.allOf(box, (n) => n.tagName === 'IFRAME')[0], runFrame2, '内容未变不得重建 iframe');

  nextResp = () => ({ ticket: mkTicket('c'), url: '/preview-run/' + mkTicket('c'), path: 'demo.html', sha256: 's2', expiresIn: 300000 });
  h.pvRender(box, { path: 'demo.html', sha256: 's2', text: '<h1>v2</h1><script>2</script>' });
  await pause();
  assert.equal(ticketCalls.length, 3, '内容变了应重新要票');
  const runFrame3 = dom.allOf(box, (n) => n.tagName === 'IFRAME')[0];
  assert.notEqual(runFrame3, runFrame2);
  assert.equal(runFrame3.getAttribute('src'), '/preview-run/' + mkTicket('c'));
  assert.equal(runFrame3.getAttribute('sandbox'), 'allow-scripts');
  assert.equal(h.pvHtml.state().viewport, 'desktop');
  assert.equal(stage.scrollTop, 140);

  // 7) 点「停止」：真正拿掉运行中 iframe，换回新建的静态 iframe（sandbox="" + srcdoc）
  findPv(box, 'stop').dispatch('click');
  const staticAfterStop = dom.allOf(box, (n) => n.tagName === 'IFRAME')[0];
  assert.notEqual(staticAfterStop, runFrame3);
  assert.equal(dom.allOf(box, (n) => n === runFrame3).length, 0, '停止后原 iframe 必须不在页面里');
  assert.equal(staticAfterStop.getAttribute('sandbox'), '');
  assert.equal(staticAfterStop.srcdoc, '<h1>v2</h1><script>2</script>');
  assert.equal(staticAfterStop.getAttribute('src'), null);
  assert.equal(h.pvHtml.state().running, false);
  assert.equal(swBtn.hidden, false);
  assert.equal(swBtn.getAttribute('aria-checked'), 'false');
  assert.equal(h.ctx.document.activeElement, swBtn);
  assert.match(liveEl.textContent, /已停止/);

  // 8) 各种「回到关」：切文件再切回、切代码视图、切单、关预览（T.ws=false 与 #page-lp 去 .on）、窄屏、在途竞态
  const turnOn = async (ch) => {
    nextResp = () => ({ ticket: mkTicket(ch), url: '/preview-run/' + mkTicket(ch), path: box.dataset.path, sha256: 'sx', expiresIn: 300000 });
    findPv(box, 'script').dispatch('click');
    findPv(box, 'confirm').dispatch('click');
    await pause();
    assert.equal(dom.allOf(box, (n) => n.tagName === 'IFRAME')[0].getAttribute('sandbox'), 'allow-scripts');
  };
  // 8a) 切文件再切回同一个文件：回到关，不按文件记忆
  await turnOn('d');
  const oldRunA = dom.allOf(box, (n) => n.tagName === 'IFRAME')[0];
  box.dataset.path = 'other.htm';
  h.pvRender(box, { path: 'other.htm', sha256: 'o1', text: '<p>other</p>' });
  assert.equal(h.pvHtml.state().running, false);
  assert.equal(dom.allOf(box, (n) => n === oldRunA).length, 0);
  assert.equal(dom.allOf(box, (n) => n.tagName === 'IFRAME')[0].getAttribute('sandbox'), '');
  box.dataset.path = 'demo.html';
  h.pvRender(box, { path: 'demo.html', sha256: 's2', text: '<h1>v2</h1>' });
  assert.equal(h.pvHtml.state().running, false, '再打开同一个文件仍是关');
  assert.equal(dom.allOf(box, (n) => n.tagName === 'IFRAME')[0].getAttribute('sandbox'), '');

  // 8b) 从预览切到代码视图：回到关并拿掉运行中 iframe
  await turnOn('e');
  box.dataset.mode = 'code';
  h.pvRender(box, { path: 'demo.html', sha256: 's2', text: '<h1>v2</h1>' });
  assert.equal(h.pvHtml.state(), null);
  assert.equal(dom.allOf(box, (n) => n.tagName === 'IFRAME').length, 0);
  box.dataset.mode = 'view';
  h.pvRender(box, { path: 'demo.html', sha256: 's2', text: '<h1>v2</h1>' });

  // 8c) 切单（同路径 demo.html）：回到关
  await turnOn('f');
  box.dataset.job = 'j2';
  h.FL.detail.j2 = { ...sample('j2', 'done'), fileList: [{ path: 'demo.html', st: 'M' }] };
  h.pvRender(box, { path: 'demo.html', sha256: 's2', text: '<h1>v2</h1>' });
  assert.equal(h.pvHtml.state().running, false);
  assert.equal(dom.allOf(box, (n) => n.tagName === 'IFRAME')[0].getAttribute('sandbox'), '');
  box.dataset.job = 'j1';
  h.pvRender(box, { path: 'demo.html', sha256: 's2', text: '<h1>v2</h1>' });

  // 8d) 关预览（T.ws = false -> pvMount）：回到关并把运行中 iframe 拿掉
  await turnOn('1');
  h.T.ws = false;
  h.pvMount('j1', h.FL.detail.j1);
  assert.equal(h.pvHtml.state(), null);
  assert.equal(dom.allOf(box, (n) => n.tagName === 'IFRAME').length, 0, '关预览后页面上不得残留运行中 iframe');
  h.T.ws = true;
  h.pvRender(box, { path: 'demo.html', sha256: 's2', text: '<h1>v2</h1>' });

  // 8e) 离开 #page-lp（去 .on）触发 MutationObserver：立刻拿掉运行中 iframe 并回到关
  await turnOn('2');
  page.classList.remove('on');
  dom.moList.at(-1).fire();
  assert.equal(h.pvHtml.state().running, false);
  assert.equal(dom.allOf(box, (n) => n.tagName === 'IFRAME')[0].getAttribute('sandbox'), '');
  page.classList.add('on');
  dom.moList.at(-1).fire();

  // 8e-2) 运行中窗口变窄（html.lp-narrow）触发 MutationObserver：立刻拿掉运行中 iframe 并回到关
  await turnOn('5');
  h.ctx.document.documentElement.classList.contains = (c) => c === 'lp-narrow';
  dom.moList.at(-1).fire();
  assert.equal(h.pvHtml.state().running, false);
  assert.equal(dom.allOf(box, (n) => n.tagName === 'IFRAME')[0].getAttribute('sandbox'), '');
  h.ctx.document.documentElement.classList.contains = () => false;
  h.pvRender(box, { path: 'demo.html', sha256: 's2', text: '<h1>v2</h1>' });

  // 8f) 在途开票期间切文件：迟到回包被丢弃，绝不挂上 allow-scripts
  const lateTicket = deferred();
  nextResp = () => lateTicket.promise;
  findPv(box, 'script').dispatch('click');
  findPv(box, 'confirm').dispatch('click');
  box.dataset.path = 'other.htm';
  h.pvRender(box, { path: 'other.htm', sha256: 'o1', text: '<p>other</p>' });
  lateTicket.resolve({ ticket: mkTicket('3'), url: '/preview-run/' + mkTicket('3') });
  await pause();
  assert.equal(h.pvHtml.state().running, false);
  assert.equal(dom.allOf(box, (n) => n.tagName === 'IFRAME')[0].getAttribute('sandbox'), '');

  // 9) 开票失败（401 / 403 / 409 / 413 / 502 / 503 / 504 / 网络错）与非法 url：原样提示、回到关、无 allow-scripts
  box.dataset.path = 'demo.html';
  h.pvRender(box, { path: 'demo.html', sha256: 's2', text: '<h1>v2</h1>' });
  const errs = [
    Object.assign(new Error('请先登录窗口'), { status: 401, data: { error: '请先登录窗口' } }),
    Object.assign(new Error('不允许读取这个路径'), { status: 403, data: { error: '不允许读取这个路径' } }),
    Object.assign(new Error('文件正在写入，请稍后重试'), { status: 409, data: { error: '文件正在写入，请稍后重试' } }),
    Object.assign(new Error('文件超过 1 MiB 上限，不支持试运行'), { status: 413, data: { error: '文件超过 1 MiB 上限，不支持试运行' } }),
    Object.assign(new Error('读取到的文件与请求不一致，请重试'), { status: 502, data: { error: '读取到的文件与请求不一致，请重试' } }),
    Object.assign(new Error('后台服务还没连上，请稍后再试'), { status: 503, data: { error: '后台服务还没连上，请稍后再试' } }),
    Object.assign(new Error('读取文件超时，请重试'), { status: 504, data: { error: '读取文件超时，请重试' } }),
    new Error('连不上本机程序'),
  ];
  for (const err of errs) {
    nextResp = () => Promise.reject(err);
    findPv(box, 'script').dispatch('click');
    findPv(box, 'confirm').dispatch('click');
    await pause();
    const expected = err.message; // 界面层已经把接口报错翻成大白话放在 message 里，提示用它
    const errEl = dom.allOf(box, (n) => n.className === 'lp-pverr')[0];
    assert.equal(errEl.hidden, false);
    assert.match(dom.visibleText(errEl), new RegExp(expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.equal(h.pvHtml.state().running, false);
    assert.equal(dom.allOf(box, (n) => n.tagName === 'IFRAME' && n.getAttribute('sandbox') === 'allow-scripts').length, 0);
  }
  // 运行中点击「重新加载」遇到 409：提示出来、回到关并把原 allow-scripts iframe 拿掉
  await turnOn('4');
  nextResp = () => Promise.reject(Object.assign(new Error('服务器已切换，请刷新后重试'), { status: 409, data: { error: '服务器已切换，请刷新后重试' } }));
  findPv(box, 'reload').dispatch('click');
  await pause();
  assert.equal(h.pvHtml.state().running, false);
  assert.match(dom.visibleText(dom.allOf(box, (n) => n.className === 'lp-pverr')[0]), /服务器已切换，请刷新后重试/);
  assert.equal(dom.allOf(box, (n) => n.tagName === 'IFRAME')[0].getAttribute('sandbox'), '');

  // 运行中热刷新内容变化但开票失败（413）：提示出来、回到关、移除 allow-scripts iframe 并显示新版静态预览
  await turnOn('6');
  nextResp = () => Promise.reject(Object.assign(new Error('文件超过 1 MiB 上限，不支持试运行'), { status: 413, data: { error: '文件超过 1 MiB 上限，不支持试运行' } }));
  h.pvRender(box, { path: 'demo.html', sha256: 's3', text: '<h1>v3-big</h1>' });
  await pause();
  assert.equal(h.pvHtml.state().running, false);
  assert.match(dom.visibleText(dom.allOf(box, (n) => n.className === 'lp-pverr')[0]), /文件超过 1 MiB 上限，不支持试运行/);
  const staticAfterErr = dom.allOf(box, (n) => n.tagName === 'IFRAME')[0];
  assert.equal(staticAfterErr.getAttribute('sandbox'), '');
  assert.equal(staticAfterErr.srcdoc, '<h1>v3-big</h1>');

  // 票还没回来时内容变了、随后开票失败：回到关，静态框已经是最新内容，不停在点确认时的旧内容
  let failLate;
  nextResp = () => new Promise((_, no) => { failLate = no; });
  findPv(box, 'script').dispatch('click');
  assert.equal(h.ctx.document.activeElement, findPv(box, 'cancel'), '说明展开后焦点落在「取消」，连发的回车不会直接确认');
  findPv(box, 'confirm').dispatch('click');
  await pause();
  h.pvRender(box, { path: 'demo.html', sha256: 's4', text: '<h1>v4-late</h1>' });
  await pause();
  failLate(Object.assign(new Error('读取文件超时，请重试'), { status: 504, data: { error: '读取文件超时，请重试' } }));
  await pause();
  assert.equal(h.pvHtml.state().running, false);
  assert.equal(dom.allOf(box, (n) => n.tagName === 'IFRAME' && n.getAttribute('sandbox') === 'allow-scripts').length, 0);
  const staticLate = dom.allOf(box, (n) => n.tagName === 'IFRAME')[0];
  assert.equal(staticLate.getAttribute('sandbox'), '');
  assert.equal(staticLate.srcdoc, '<h1>v4-late</h1>');
  // 点关闭按钮可收起错误提示
  findPv(box, 'err-close').dispatch('click');
  assert.equal(dom.allOf(box, (n) => n.className === 'lp-pverr')[0].hidden, true);

  // 非法 url（非 /preview-run/ + 64 位小写十六进制）：当失败处理、回到关、无 allow-scripts
  for (const badUrl of ['https://evil.test/preview-run/' + mkTicket('a'), '/preview-run/abc', '/preview-run/' + 'A'.repeat(64), '/other/' + mkTicket('a'), '']) {
    nextResp = () => ({ ticket: mkTicket('a'), url: badUrl });
    findPv(box, 'script').dispatch('click');
    findPv(box, 'confirm').dispatch('click');
    await pause();
    assert.equal(h.pvHtml.state().running, false, '非法 url 必须当失败处理: ' + badUrl);
    assert.equal(dom.allOf(box, (n) => n.className === 'lp-pverr')[0].hidden, false);
    assert.equal(dom.allOf(box, (n) => n.tagName === 'IFRAME' && n.getAttribute('sandbox') === 'allow-scripts').length, 0);
  }

  // 全程零存储写入
  assert.equal(h.store.size, 0, '试运行状态绝不写入任何存储');
});

test('O 单安全源码扫描：sandbox 仅有空串与 allow-scripts、无 allow-same-origin、无 srcdoc 混用、无 contentWindow/Document、无新 message 监听、不落存储', () => {
  const fs = require('node:fs'), path = require('node:path');
  const root = path.resolve(__dirname, '../../local/public');
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    return e.isDirectory() ? walk(full) : /\.(js|html)$/.test(e.name) ? [full] : [];
  });
  const files = walk(root);
  const msgFiles = [];
  const allowScriptsFiles = [];
  for (const file of files) {
    const rel = path.relative(root, file).replace(/\\/g, '/');
    const text = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(text, /allow-same-origin/i, `${rel} 不得出现 allow-same-origin`);
    assert.doesNotMatch(text, /allow-(?:top-navigation|forms|popups|modals|downloads|pointer-lock|presentation)/i, `${rel} 不得放宽其他 sandbox 权限`);
    if (/allow-scripts/i.test(text)) allowScriptsFiles.push(rel);
    for (const m of text.matchAll(/sandbox\s*=\s*["']([^"']*)["']/g)) {
      const allowed = rel === 'loop/loop-ux.js' ? ['', 'allow-scripts'] : [''];
      assert.ok(allowed.includes(m[1]), `${rel} 的 sandbox 属性值越界：${m[1]}`);
    }
    for (const m of text.matchAll(/setAttribute\(\s*['"]sandbox['"]\s*,\s*([^)]+)\)/g)) {
      const expr = m[1].trim();
      const lits = [...expr.matchAll(/['"]([^'"]*)['"]/g)].map((x) => x[1]);
      assert.ok(lits.length > 0, `${rel} 的 setAttribute('sandbox', ...) 必须使用字面量取值`);
      const allowed = rel === 'loop/loop-ux.js' ? ['', 'allow-scripts'] : [''];
      for (const v of lits) assert.ok(allowed.includes(v), `${rel} 的 sandbox 取值越界：${v}`);
    }
    if (/addEventListener\(\s*['"]message['"]|\bonmessage\b/.test(text)) msgFiles.push(rel);
  }
  assert.deepEqual(allowScriptsFiles, ['loop/loop-ux.js'], '只有共用预览模块允许出现 allow-scripts');
  assert.deepEqual(msgFiles, ['app.js'], '除既有远程桌面监听外，不得新增 message 监听');

  // 细查 loop-ux.js 的 HTML 预览段：不混用 allow-scripts 与 srcdoc、不读预览框内部对象、不写存储
  const uxSrc = fs.readFileSync(path.join(root, 'loop/loop-ux.js'), 'utf8');
  const pvIdx = uxSrc.indexOf('const PV_VIEWPORTS =');
  assert.ok(pvIdx > 0);
  const pvSec = uxSrc.slice(pvIdx);
  assert.doesNotMatch(pvSec, /contentWindow|contentDocument/, '预览段不得读取 iframe 内部对象');
  assert.doesNotMatch(pvSec, /localStorage|sessionStorage/, '预览段不得读写本地或会话存储');
  const runFn = pvSec.match(/function mountRunFrame\b[\s\S]*?\n\s{4}\}/);
  assert.ok(runFn, '应存在独立的 mountRunFrame');
  assert.match(runFn[0], /pvValidRunUrl\(url\)/, 'mountRunFrame 必须先核对 /preview-run/<64位十六进制>');
  assert.match(runFn[0], /setAttribute\(\s*'sandbox'\s*,\s*'allow-scripts'\s*\)/);
  assert.match(runFn[0], /setAttribute\(\s*'referrerpolicy'\s*,\s*'no-referrer'\s*\)/);
  assert.match(runFn[0], /setAttribute\(\s*'src'\s*,\s*url\s*\)/);
  assert.doesNotMatch(runFn[0], /srcdoc/i, 'allow-scripts 的 iframe 绝不能和 srcdoc 同时出现');

  const appSrc = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
  assert.match(appSrc, /e\.origin\s*!==\s*viewerOrigin\(\)\s*\|\|\s*!f\s*\|\|\s*e\.source\s*!==\s*f\.contentWindow/);
});

test('右栏「文件」切到别的页再回来：热刷新的表停掉、记的文件清空，回来按新框重新读', () => {
  const h = task();
  Object.assign(h.T, { mode: 'task', job: 'j1', tab: 'file', ws: true });
  const timer = h.PV.timer = h.ctx.setTimeout(() => {}, 2000); h.PV.key = 'j1\na.md';
  h.show('new');
  assert.equal(h.PV.key, ''); assert.equal(h.PV.timer, 0); assert.equal(h.timers.has(timer), false);
  h.T.mode = 'task'; h.PV.key = 'j1\na.md';
  h.leave();
  assert.equal(h.PV.key, '');
});

test('微调一个文件时用 Ctrl+P 换到别的文件：没改就直接换，再点「编辑」能改新文件；改了先问', async () => {
  const h = task({ vps: async () => ({ text: '新内容', sha256: 's2' }) });
  Object.assign(h.T, { job: 'j1', tab: 'file', ws: true });
  h.T.edit = { k: 'j1\na.md', id: 'j1', p: 'a.md', sha: 's1', orig: '旧', text: '旧', saving: false, err: '' };
  await h.openFile('b.md');
  assert.equal(h.PV.pick.j1, 'b.md'); assert.equal(h.T.edit, null);
  h.T.edit = { k: 'j1\na.md', id: 'j1', p: 'a.md', sha: 's1', orig: '旧', text: '旧', saving: false, err: '' };
  h.add('lp-pv', { dataset: { job: 'j1', path: 'b.md' } });
  await h.pvEditStart();
  assert.equal(h.T.edit.p, 'b.md'); assert.equal(h.T.edit.text, '新内容');
  let asked = 0; h.ctx.ask = async () => { asked++; return null; };
  h.T.edit = { k: 'j1\na.md', id: 'j1', p: 'a.md', sha: 's1', orig: '旧', text: '改了', saving: false, err: '' };
  await h.pvEditStart();
  assert.equal(asked, 1); assert.equal(h.T.edit.p, 'a.md'); assert.equal(h.T.edit.text, '改了');
  await h.openFile('c.md');
  assert.equal(asked, 2); assert.equal(h.PV.pick.j1, 'b.md');
});

test('Code 会话里拖文件进来交给 Code 页附，不报「终端里正在聊」', () => {
  const h = task(); let got = null;
  h.ctx.lpCode = { dropFiles: files => { got = files; } };
  h.T.mode = 'code';
  const files = [{ name: 'a.txt' }];
  const drop = h.secOn.drop.find(fn => String(fn).includes('hasFiles'));
  drop({ dataTransfer: { types: ['Files'], files }, preventDefault() {} });
  assert.equal(got, files); assert.equal(h.notices.length, 0);
});

test('微调时点别的页签、确认期间右栏被重画：放弃后照样按原按钮的动作走', async () => {
  const h = task(); let ok;
  h.ctx.ask = () => new Promise((r) => { ok = r; });
  Object.assign(h.T, { job: 'j1', tab: 'file', ws: true });
  h.T.edit = { k: 'j1\na.md', id: 'j1', p: 'a.md', sha: 's1', orig: '旧', text: '改了', saving: false, err: '' };
  const b = { dataset: { lpt: 'tab', v: 'diff' }, click() { throw Error('旧按钮已不在页面上'); } };
  b.closest = (s) => (s === '[data-lpt]' ? b : null);
  const done = h.onSecClick({ target: b });
  ok({}); await done;
  assert.equal(h.T.edit, null); assert.equal(h.T.tab, 'diff');
});
