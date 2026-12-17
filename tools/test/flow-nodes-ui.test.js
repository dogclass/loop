'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const page = name => fs.readFileSync(require.resolve('../../local/public/' + name), 'utf8');
function windowFixture() {
  const elements = new Map(), copied = [], requests = [], questions = [], answers = [];
  const $ = id => {
    if (!elements.has(id)) {
      const label = {};
      const el = { value: '', innerHTML: '', textContent: '', options: [], closest: () => label, addEventListener() {} };
      elements.set(id, el);
    }
    return elements.get(id);
  };
  const context = vm.createContext({ $, ACTS: {}, Element: class {}, document: { addEventListener() {} }, store: { get: (_, def) => def },
    setInterval() {}, setTimeout() {}, clearTimeout() {}, esc: String, fmtDay: String, copyText: text => copied.push(text),
    ask: (title, args) => { questions.push([title, args]); return answers.shift()(); },
    vps: async (route, options) => { requests.push([route, options.body]); return { token: 'test-delivery' }; } });
  vm.runInContext(page('jobview.js'), context); vm.runInContext(page('flow.js'), context); vm.runInContext(page('board.js'), context);
  const run = s => vm.runInContext(s, context);
  run("loadFlow = async () => {}; FL.nodes = [{ name:'vps', online:true, executors:[], projects:[] }];");
  return { $, run, act: context.ACTS, requests, copied, questions, answers };
}
test('节点块、目标与徽标，远程派单只提交节点和项目', () => {
  const w = windowFixture();
  w.run('renderNodes()'); assert.equal(w.$('#fl-target-label').hidden, true);
  assert.equal(w.run("nodeBadge({node:'vps'})"), '');
  w.run("FL.nodes.push({ name:'worker', projects:[{id:'app', label:'项目', path:'G:/clone'}], executors:[{id:'codex'}], concurrency:2, running:1, queued:3, requiresApproval:true }); renderNodes()");
  const html = w.$('#fl-nodes').innerHTML;
  for (const text of ['离线','心跳','worker','G:/clone','codex','1 运行','3 排队','并发 2','每单人批准','移除']) assert.ok(html.includes(text));
  assert.equal(w.$('#fl-target-label').hidden, false);
  const sel = w.$('#fl-target'); sel.options = [{value:'worker/app'}]; sel.value = 'worker/app';
  w.run('renderNodes()'); assert.ok(w.$('#fl-cwd').closest('label').hidden);
  w.$('#fl-exec').value = 'codex'; w.$('#fl-prompt').value = '任务';
  const b = w.run('flFormBody()');
  assert.equal(b.node, 'worker'); assert.equal(b.project, 'app'); assert.equal(b.cwd, undefined);
  assert.match(w.run('nodeBadge({node:"worker",project:"app"})'), /worker · app/);
  assert.match(page('index.html'), /在哪跑<select id="fl-target"/);
  assert.match(page('board.js'), /节点<select name="node"/); assert.match(page('board.js'), /项目<input name="project"/);
});
test('令牌弹窗复制、关闭清空，取消移除不发请求', async () => {
  const w = windowFixture(); let close, opened;
  const ready = new Promise(resolve => { opened = resolve; });
  w.answers.push(() => ({name:'worker'}), () => new Promise(resolve => { close = resolve; opened(); }));
  const added = w.act['fl-node-add']();
  await ready;
  assert.match(w.questions[1][0], /只显示这一次/); w.$('#fl-token-copy').onclick();
  assert.deepEqual(w.copied, ['test-delivery']); close(); await added;
  assert.equal(w.$('#fl-token').textContent, ''); assert.equal(w.$('#fl-token-copy').onclick, null);
  for (const yes of [null, {}]) {
    w.answers.push(() => yes); await w.act['fl-node-remove']({dataset:{name:'worker'}});
    assert.match(w.questions.at(-1)[0], /确认移除节点 worker/);
    assert.equal(w.requests.length, yes ? 2 : 1);
  }
});

test('原目标被移除时保留远程派单地址，节点提交号显示在详情', () => {
  const w = windowFixture();
  w.$('#fl-target').value = 'removed/demo';
  w.$('#fl-cwd').value = '/home/local';
  w.$('#fl-prompt').value = '任务';
  w.$('#fl-subdir').value = 'src';
  w.run('renderNodes()');
  assert.match(w.$('#fl-target').innerHTML, /removed\/demo（不可用）/);
  const body = w.run('flFormBody()');
  assert.equal(body.node, 'removed'); assert.equal(body.subdir, 'src'); assert.equal(body.cwd, undefined);
  const job = "{node:'worker',files:1,mode:'write',status:'applied',commit:'abcdef0123456'}";
  assert.match(w.run('flCommitHtml(' + job + ')'), /abcdef01/);
  // 第 5 批起节点单也能在窗口里恢复；恢复中、已恢复各有状态（N2 ④-7 改说人话）
  assert.match(w.run('flRevertHtml(' + job + ', "j1")'), /data-act="fl-revert"[^>]*data-id="j1"[^>]*>恢复到这一单之前</);
  assert.match(w.run("flRevertHtml({node:'worker',files:1,mode:'write',status:'applied',reverting:{at:Date.now()}}, 'j1')"), /正在恢复/);
  assert.match(w.run("flRevertHtml({node:'worker',files:1,mode:'write',status:'applied',reverted:{at:Date.now(),how:'撤销提交 1234567'}}, 'j1')"), /已恢复/);
});

test('改动审阅：整轮撤销按钮按同目标已合并单数出现，看别的范围时不能批注', () => {
  const w = windowFixture();
  w.run(`FL.st = { jobs: [
    { id: 'a', mode: 'write', status: 'applied', node: 'worker' },
    { id: 'b', mode: 'write', status: 'applied', node: 'worker', parent: 'a' },
    { id: 'c', mode: 'write', status: 'applied', node: 'other', parent: 'b' },
    { id: 'd', mode: 'write', status: 'applied', node: 'worker', parent: 'b', reverted: { at: 1 } },
    { id: 'x', mode: 'write', status: 'applied', node: 'worker' } ] }`);
  const html = (id) => w.run(`flRevertHtml({ node: 'worker', files: 1, mode: 'write', status: 'applied' }, '${id}')`);
  assert.match(html('b'), /恢复这一轮（2 单）/);
  assert.doesNotMatch(html('x'), /恢复这一轮/);
  const patch = 'diff --git a/x.js b/x.js\\n--- a/x.js\\n+++ b/x.js\\n@@ -1 +1 @@\\n-a\\n+b\\n';
  w.run(`FL.detail.b = { id: 'b', node: 'worker', mode: 'write', status: 'applied', files: ['x.js'], patch: '${patch}', sha256: 'f'.repeat(64) }`);
  const job = w.run("flDiffBlock(FL.detail.b, 'b', true)");
  assert.match(job, /data-act="fl-scope"[^>]*data-v="job" aria-pressed="true"/);
  assert.match(job, /data-act="fl-note"/);
  w.run(`FL.scope.b = { scope: 'commit', sha: 'abc1234', commits: [{ sha: 'abc1234def', subject: '修好 <b>' }], view: { patch: '${patch}', fileList: [{ st: 'M', path: 'x.js', add: 1, del: 1 }], untracked: [] } }`);
  const other = w.run("flDiffBlock(FL.detail.b, 'b', true)");
  assert.match(other, /data-v="commit" aria-pressed="true"/);
  assert.match(other, /abc1234 修好/);
  assert.doesNotMatch(other, /data-act="fl-note"/);
  assert.match(other, /只能看/);
});

test('第 12 条：周用量 / 月账合计分币种写「$x + ¥y」，只有一种只写那种；旧服务端没有 cny 照旧美元', () => {
  const w = windowFixture();
  assert.equal(w.run('flSpend({ usd: 1.2, cny: 5, priced: 3, unknown: 0, nousage: 0 })'), ' · 估算 $1.20 + ¥5.00');
  assert.equal(w.run('flSpend({ usd: 0, cny: 5, priced: 2, unknown: 1, nousage: 0 })'), ' · 估算 ¥5.00（1 条价目未知）');
  assert.equal(w.run('flSpend({ usd: 2, priced: 1, unknown: 0, nousage: 0 })'), ' · 估算 $2.00');
  const html = w.run(`flMonths({ subs: { items: [] }, months: [{ key: '2026-12', partial: true, jobs: 2, chats: 0, perJobUsd: 0.5, perJobCny: 3, perJobN: 2,
    rework: { tokPct: null }, total: { usd: 1, cny: 6, priced: 3, unknown: 0, nousage: 0 },
    rows: [{ name: 'OpenCode', model: 'vpsc/g/mid', n: 1, unit: '单', in: 0, out: 0, usd: null, cny: 6 }, { name: 'Codex', model: 'gpt-x', n: 1, unit: '单', in: 0, out: 0, usd: 1 }] }] })`);
  assert.match(html, /每单估算 \$0\.50 \+ ¥3\.00 · 估算 \$1\.00 \+ ¥6\.00/);
  assert.match(html, /vpsc\/g\/mid[\s\S]*<td class="r">¥6\.00<\/td>[\s\S]*gpt-x[\s\S]*<td class="r">\$1\.00<\/td>/);
});

test('只派节点时单个节点也能选项目，列表没有 VPS', () => {
  const w = windowFixture();
  w.run("FL.st = {localExec:false, defaultNode:'local-pc'}; FL.nodes = [{name:'local-pc',projects:[{id:'demo',path:'X',label:'项目'}],executors:[]}]; renderNodes()");
  assert.doesNotMatch(w.$('#fl-target').innerHTML, />VPS</);
  assert.match(w.$('#fl-target').innerHTML, /local-pc\/demo/);
  assert.equal(w.$('#fl-target-label').hidden, false);
});

test('本机工作流空闲时也刷新唯一节点的在线状态、执行者和项目', () => {
  const w = windowFixture();
  w.run(`const S = {page:'flow', st:{control:'local'}};
    FL.st = {localExec:false, jobs:[]}; FL.nodes = []; const RT = {runs:[]};
    let refreshed = 0, chats = 0, timer;
    loadFlow = () => refreshed++; setInterval = fn => { timer = fn };
    const clearInterval = () => {};
    const rtRender = () => {};
    flSetMode = agView = agRenderProj = loadSched = loadUsage = loadAudit = () => {};
    fcInit = () => chats++;
    loadFlowLink = loadTpl = loadPipes = async () => {};
    flowPage(); refreshed = 0; timer();`);
  assert.equal(w.run('refreshed'), 1);
  assert.equal(w.run('chats'), 0);
});

test('本机窗口刷新状态和切换焦点时不会轮询 VPS 通知或 SSH 密钥', async () => {
  const src = page('app.js'), requests = [];
  const context = vm.createContext({
    S: {}, $: () => ({}), $$: () => [], document: { querySelectorAll: () => [], hasFocus: () => true },
    go() {}, onNotify() {}, clearTimeout() {}, setTimeout: fn => fn(),
    api: async url => {
      requests.push(url);
      if (url === '/api/state') return { control: 'local', loggedIn: true, edition: 'product', tunnel: { state: 'up', ready: true } };
      return {};
    },
  });
  for (const [from, to] of [['let focusT', 'window.addEventListener'], ['function loadKeyInfo', '// ---'], ['async function refreshState', 'function onReady']]) {
    const start = src.indexOf(from);
    vm.runInContext(src.slice(start, src.indexOf(to, start)), context);
  }
  await vm.runInContext('refreshState()', context);
  vm.runInContext('reportFocus()', context);
  assert.deepEqual(requests.sort(), ['/api/connection', '/api/state', '/api/update/state']);
});

test('本机 Claude 可手选账号，关闭挑号时窗口不建议按额度挑选', async () => {
  const w = windowFixture();
  w.run("const S = {features:{accounts:true}}; FL.nodes = [{name:'local-pc',selectAccount:true}]; vps = async () => ({accounts:[{slot:'two',loggedIn:true}]})");
  w.$('#fl-target').value = 'local-pc/demo';
  w.$('#fl-acc').dataset = {};
  await w.run("flAccounts('claude')");
  assert.equal(w.$('#fl-acc-name').textContent, 'Claude 账号');
  assert.match(w.$('#fl-acc').innerHTML, /two/);
  assert.doesNotMatch(w.$('#fl-acc').innerHTML + w.$('#fl-acc-l').title, /自动挑|额度/);
  w.run("S.features.quotaProbe = S.features.acctPick = true");
  await w.run("flAccounts('codex')");
  assert.equal(w.$('#fl-acc-name').textContent, 'Codex 账号');
  assert.match(w.$('#fl-acc').innerHTML, /自动挑/);
});

test('回环的 Windows 节点风险提示就地说明外部单被拒，自用文案照旧', () => {
  const w = windowFixture();
  w.run("const S = {features:{},st:{}}; FL.nodes = [{name:'local-pc',platform:'win32',projects:[],executors:[]}]; renderNodes()");
  assert.doesNotMatch(w.$('#fl-nodes').innerHTML, /VPS/);
  assert.match(w.$('#fl-nodes').innerHTML, /本机版只接/);
  w.run("S.features.vpsOps = true; renderNodes()");
  assert.match(w.$('#fl-nodes').innerHTML, /VPS/);
});

test('额度关掉后展开工作流小窗，不渲染额度操作和提示', () => {
  const w = windowFixture();
  w.$('#fw').classList = {toggle() {}};
  w.run("const S={features:{accounts:true}}; FW.s={}; FW.open=true; renderNeeds=fwShowBtn=fwDrag=()=>{}; fwVisible=()=>true; fwState=()=>['on','空闲']; fwRender()");
  assert.doesNotMatch(w.$('#fw').innerHTML, /额度|fw-quota/);
});

test('切换派单目标后只显示目标节点账号，迟到的 VPS 列表不覆盖', async () => {
  const w = windowFixture();
  w.run("const S = {features:{accounts:true,acctPick:true,quotaProbe:true}}; let finish; vps = () => new Promise(r => { finish = r });");
  w.$('#fl-acc').dataset = {};
  const pending = w.run("flAccounts('codex')");
  w.run("FL.nodes.push({name:'worker',selectAccount:true,executors:[{id:'codex',accounts:[{slot:'on-worker'}]}]})");
  w.$('#fl-target').value = 'worker/demo';
  await w.run("flAccounts('codex')");
  w.run("finish({accounts:[{slot:'on-vps',loggedIn:true}]})");
  await pending;
  assert.match(w.$('#fl-acc').innerHTML, /on-worker/);
  assert.doesNotMatch(w.$('#fl-acc').innerHTML, /on-vps/);
});
test('第 4 批界面：常离线徽标、档位下拉只给 Linux 沙箱节点、记住做法按钮、等机器上线不计数', async () => {
  const w = windowFixture();
  w.run(`FL.nodes.push(
    { name:'box', platform:'linux', sandboxed:'bwrap', weight:'less', oftenOffline:true, presence:{ days:[{ day:'2026-12-06', online:3600e3*20, observed:3600e3*24 }] }, projects:[], executors:[], concurrency:1, running:0, queued:0 },
    { name:'pc', platform:'win32', weight:'normal', oftenOffline:false, projects:[], executors:[], concurrency:1, running:0, queued:0 }); renderNodes()`);
  const html = w.$('#fl-nodes').innerHTML;
  assert.match(html, /常离线/); assert.match(html, /12-06 在线 20 \/ 24 小时/);
  assert.equal((html.match(/data-fl-weight=/g) || []).length, 1, '只有 Linux 沙箱节点有档位下拉');
  assert.match(html, /data-fl-weight="box"[\s\S]*value="less" selected/);
  assert.equal(w.run("flPraiseBtn({ status:'awaiting' }, 'j1')"), '');
  assert.match(w.run("flPraiseBtn({ status:'applied' }, 'j1')"), /data-act="fl-praise"/);
  assert.match(w.run("flPraiseBtn({ status:'done', praised:true }, 'j1')"), /disabled[^>]*>已记住做法/);
  w.run('globalThis.toast = () => {}');
  w.answers.push(() => ({ note: ' 先写测试再改 ' }));
  await w.act['fl-praise']({ dataset: { id: 'j1' } });
  assert.equal(JSON.stringify(w.requests.at(-1)), JSON.stringify(['/flow/jobs', { action: 'praise', id: 'j1', note: '先写测试再改' }]));
  const away = { kind:'node-away', id:'box', node:'box', count:2, title:'2 张单等 box 上线' };
  assert.equal(w.run('ndUrgent')([away, { kind:'approve' }]).length, 1);
  assert.match(w.run('needItem')(away, true), /等机器上线[\s\S]*不用处理/);
  assert.doesNotMatch(w.run('needItem')(away, true), /<button/);
});
