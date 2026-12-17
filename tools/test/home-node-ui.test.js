'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

test('开跑窗口展示前四十行和余下全文，按本机验收原文标记并提交所展示的派单', async () => {
  const config = { enabled: true, name: 'home-pc', projects: [{ id: 'demo', verify: ['npm test'] }] };
  const requests = [];
  const context = {
    ACTS: {}, BD: {}, crypto: require('node:crypto'), loadFlow: async () => {}, $: () => ({ contains: () => false }),
    esc: s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;'),
    api(route, options) { assert.equal(route, '/api/local-node'); if (options.body) requests.push(options.body); return { config }; },
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../../local/public/local-node.js'), 'utf8'), context);
  const prompt = Array.from({ length: 41 }, (_, i) => '行' + (i + 1) + '<').join('\n');
  const start = { id: 'j1', executor: 'claude', project: 'demo', model: '模型一', mode: 'write', retries: 1,
    subdir: '', timeouts: { runMs: 1000, verifyMs: 500 }, prompt, verify: 'npm test ', carry: { sha256: 'a'.repeat(64) } };
  const detail = await context.nodeJobDetail({ status: 'awaiting-start', node: 'home-pc', start, carryFiles: 3 });
  const html = context.nodeStartHtml(detail);
  assert.match(html, /节点会拒绝/);
  assert.match(html, /权限白名单/);
  assert.match(html, /行40&lt;<\/pre>/);
  assert.match(html, /展开剩余 1 行/);
  assert.match(html, /行41&lt;<\/pre>/);
  assert.match(html, /3 个文件/);
  const review = html.match(/data-review="([^"]+)"/)[1];
  await assert.rejects(context.ACTS['node-approve']({ dataset: { id: 'j1', view: JSON.stringify({ start }) } }), /重新核对/);
  await context.ACTS['local-node-enable']({ dataset: {} });
  await context.ACTS['node-approve']({ dataset: { id: 'j1', review } });
  assert.deepEqual(JSON.parse(JSON.stringify(requests)), [{ action: 'approve', start, node: 'home-pc' }]);
  start.verify = 'npm test';
  assert.match(context.nodeStartHtml(await context.nodeJobDetail(detail)), /在本机允许清单中/);
  detail.node = 'another';
  assert.match(context.nodeStartHtml(await context.nodeJobDetail(detail)), /disabled>允许在 another 上跑/);
});

test('本机文档只允许运行发行文件中的脚本，每次响应独立；代理文档始终隔离', () => {
  const { windowHtml, proxyPolicy } = require('../../local/window-content.js');
  for (const name of ['index.html', 'login.html', 'setup.html']) {
    const original = fs.readFileSync(require.resolve('../../local/public/' + name));
    const first = windowHtml(original), second = windowHtml(original);
    const nonce = first.policy.match(/script-src 'nonce-([^']+)'/)[1];
    assert.notEqual(first.policy, second.policy);
    assert.equal(first.body.replaceAll(' nonce="' + nonce + '"', ''), original.toString());
    for (const script of first.body.match(/<script[^>]*>/g)) assert.ok(script.includes('nonce="' + nonce + '"'));
    assert.match(first.policy, /base-uri 'none'/);
    const scriptDirective = first.policy.split(';').map(s => s.trim()).find(s => s.startsWith('script-src '));
    assert.equal(scriptDirective, `script-src 'nonce-${nonce}'`);
    assert.doesNotMatch(first.policy, /'unsafe-inline'/);
    assert.match(first.policy, /;\s*frame-src 'self'$/);
  }
  assert.match(proxyPolicy, /(^|;\s*)sandbox;/);
  assert.match(proxyPolicy, /default-src 'none'/);
});

test('子项目的允许提示交代上层文件夹和撤销入口，签名只用原有字段', async () => {
  const cfg = { enabled: true, name: 'local-pc', projects: [{ id: '全部', path: '/资料', label: '工作资料' }, { id: '图片', parent: '全部', verify: [] }] };
  const requests = [];
  const context = { ACTS: {}, BD: {}, crypto: require('node:crypto'), loadFlow: async () => {}, $: () => ({}), esc: String,
    api: async (_, opts) => { if (opts?.body) requests.push(opts.body); return { config: cfg }; } };
  vm.runInNewContext(fs.readFileSync(require.resolve('../../local/public/local-node.js'), 'utf8'), context);
  const detail = await context.nodeJobDetail({ node: 'local-pc', start: { id: '单子', project: '图片', prompt: '整理' } });
  const html = context.nodeStartHtml(detail);
  assert.match(html, /工作资料.*\/资料.*整个上层文件夹/); assert.match(html, /改回每单都问/); assert.match(html, /只允许这一次/);
  await context.ACTS['node-approve']({ dataset: { id: '单子', review: /data-review="([^"]+)"/.exec(html)[1] } });
  assert.equal(requests[0].start.project, '图片'); assert.equal(requests[0].remember, undefined);
  assert.doesNotMatch(JSON.stringify(requests), /工作资料/);
});

test('只允许一次和记住共用一次回答，切换上层文件夹后旧按钮失效，失败可重试', async () => {
  const parent = { id: '大目录', path: '/原资料' };
  const config = { enabled: true, name: '本机', projects: [parent, { id: '图', parent: parent.id, verify: [] }] };
  const requests = [];
  let finish;
  const context = { ACTS: {}, BD: {}, crypto: require('node:crypto'), loadFlow: async () => {}, $: () => ({}), esc: String,
    api: async (_, opts) => {
      if (!opts?.body) return { config };
      requests.push(opts.body);
      if (requests.length === 1) return new Promise(resolve => { finish = resolve; });
      if (requests.length === 2) throw Error('暂时断开');
      return { ok: true };
    } };
  vm.runInNewContext(fs.readFileSync(require.resolve('../../local/public/local-node.js'), 'utf8'), context);
  const start = { id: '甲', project: '图', mode: 'read', prompt: '整理' };
  const show = async () => context.nodeStartHtml(await context.nodeJobDetail({ node: '本机', start }));
  const approve = (html, remember) => context.ACTS['node-approve']({ dataset: { id: start.id, review: /data-review="([^"]+)"/.exec(html)[1], remember } });
  const old = await show(); assert.match(old, /能改文件的任务也能直接开始/);
  parent.path = '/新资料';
  const now = await show(); await assert.rejects(approve(old, '1'), /重新核对/);
  const once = approve(now); await approve(await show(), '1');
  assert.equal(requests.length, 1); assert.equal(requests[0].remember, undefined);
  finish({ ok: true }); await once;
  const next = await show(); await assert.rejects(approve(next, '1'), /暂时断开/);
  await approve(next, '1'); assert.equal(requests.length, 3);
  assert.deepEqual(JSON.parse(JSON.stringify(requests[2])), { action: 'approve', start, node: '本机', remember: true });
  parent.trusted = true;
  const again = await show(); assert.doesNotMatch(again, /data-remember/);
  await assert.rejects(approve(again, '1'), /重新核对/); assert.equal(requests.length, 3);
});

test('确认卡尚未刷新时，两种允许都不能给同编号的新文件夹，停用本机要提示启用入口', async () => {
  const project = { id: '资料', label: '工作资料', path: '/旧目录', verify: [] };
  const config = { enabled: true, name: 'local-pc', projects: [project] };
  const requests = [];
  const context = { ACTS: {}, BD: {}, crypto: require('node:crypto'), $: () => ({}), esc: String, loadFlow: async () => {},
    api: async (_, opts) => { if (opts?.body) requests.push(opts.body); return { config, direct: true }; } };
  vm.runInNewContext(fs.readFileSync(require.resolve('../../local/public/local-node.js'), 'utf8'), context);
  const start = { id: '甲', project: '资料', mode: 'write', prompt: '整理' };
  const show = async () => context.nodeStartHtml(await context.nodeJobDetail({ node: config.name, start }));
  const html = await show();
  const button = { dataset: { id: start.id, review: /data-review="([^"]+)"/.exec(html)[1], remember: '1' } };
  project.path = '/同名的新目录';
  await assert.rejects(context.ACTS['node-approve'](button), /文件夹.*重新核对/);
  delete button.dataset.remember;
  await assert.rejects(context.ACTS['node-approve'](button), /文件夹.*重新核对/);
  assert.equal(requests.length, 0); assert.equal(button.disabled, false);
  config.enabled = false;
  const disabled = await show();
  assert.match(disabled, /设置.*让这台电脑干活/); assert.doesNotMatch(disabled, /data-remember/);
});

test('同一上层文件夹下，开跑卡要分别列出这次选的子项目和记住允许的范围，子项目路径变化需重读', async () => {
  const child = { id: '映像', label: '片头', path: '/工作/片头', parent: '资料', verify: [] };
  const config = { enabled: true, name: '本机', projects: [{ id: '资料', path: '/工作' }, child] };
  const calls = [];
  const ctx = { ACTS: {}, BD: {}, crypto: require('node:crypto'), $: () => ({}), esc: String, loadFlow: async () => {},
    api: async (_, opts) => { if (opts?.body) calls.push(opts.body); return { config }; } };
  vm.runInNewContext(fs.readFileSync(require.resolve('../../local/public/local-node.js'), 'utf8'), ctx);
  const start = { id: '单', project: child.id, mode: 'write', prompt: '给镜头编号' };
  const html = ctx.nodeStartHtml(await ctx.nodeJobDetail({ node: config.name, start }));
  assert.match(html, /这次.*\/工作\/片头/); assert.match(html, /以后不用再问.*\/工作<\/code>.*整个上层文件夹/);
  const review = /data-review="([^"]+)"/.exec(html)[1];
  child.path = '/工作/片尾';
  for (const remember of ['1', undefined]) await assert.rejects(
    ctx.ACTS['node-approve']({ dataset: { id: start.id, review, remember } }), /文件夹.*重新核对/);
  assert.equal(calls.length, 0);
});

test('程序位置能直接粘贴带引号的路径，检测和保存一致，旧检测不能替新路径报通过', async () => {
  const els = new Map(), calls = [];
  const $ = id => {
    if (id === '#node-isolation') return null;
    if (!els.has(id)) els.set(id, { value: '', contains: () => true });
    return els.get(id);
  };
  const ctx = vm.createContext({ $, $$: () => [], ACTS: {}, esc: String, URL,
    api: (_, opts) => new Promise(resolve => calls.push({ bin: opts.body.bin, resolve })) });
  for (const file of ['loop/loop-ux.js', 'local-node.js'])
    vm.runInContext(fs.readFileSync(require.resolve('../../local/public/' + file), 'utf8'), ctx);
  const input = $('#node-bin-codex'), result = $('#node-check-codex');
  const check = () => ctx.ACTS['local-node-check']({ dataset: { id: 'codex' } });
  input.value = '  "C:\\安装 目录\\codex.exe" ';
  const first = check();
  calls[0].resolve({ installed: true, loggedIn: false }); await first;
  assert.equal(calls[0].bin, 'C:\\安装 目录\\codex.exe');
  assert.equal(ctx.nodeForm().executors.codex.bin, calls[0].bin);
  assert.match(result.textContent, /检测通过.*未登录.*保存设置.*AI 账号/);
  const second = check(); input.value = 'D:\\codex.exe';
  calls[1].resolve({ installed: true, loggedIn: true }); await second;
  assert.match(result.textContent, /位置.*重新检测/);
  assert.doesNotMatch(result.textContent, /已登录|通过/);
  const slow = check(), latest = check();
  calls[3].resolve({ installed: false }); await latest;
  calls[2].resolve({ installed: true, loggedIn: true }); await slow;
  assert.match(result.textContent, /检测未通过/);
});

test('安装引导打开的本机设置也解释按量 API 的范围，保存成功才通知模型和清单重新检测', async () => {
  const events = [], els = new Map();
  const $ = id => {
    if (!els.has(id)) els.set(id, { value: '', contains: () => true });
    return els.get(id);
  };
  let fail = true;
  const ctx = vm.createContext({ $, $$: () => [], ACTS: {}, esc: String, Event,
    nodeIssues: () => '', friendlyErr: e => e.message, dispatchEvent: e => events.push(e.type),
    api: async (_, opts) => {
      if (fail) throw Error('未保存');
      return { config: opts.body.config, running: [], checks: {}, logs: [], profileLogin: true };
    } });
  for (const file of ['loop/loop-ux.js', 'local-node.js'])
    vm.runInContext(fs.readFileSync(require.resolve('../../local/public/' + file), 'utf8'), ctx);
  const save = () => ctx.ACTS['local-node-save']({});
  await save(); assert.deepEqual(events, []); assert.match($('#node-notice').textContent, /未保存/);
  fail = false; await save();
  assert.equal($('#node-notice').textContent, '已保存');
  assert.deepEqual(events, ['lp:acct']);
  assert.match($('#local-node').innerHTML, /按量 API.*直连/);
  assert.doesNotMatch($('#local-node').innerHTML, /网关|gateway\.json/);
});

test('④-5 开跑确认卡说人话并把技术细节收进详细；⑥-1 登录 Claude 去掉路径引号', async () => {
  const calls = [], els = new Map();
  const $ = id => {
    if (!els.has(id)) els.set(id, { value: '', contains: () => true });
    return els.get(id);
  };
  const cfg = { enabled: true, name: 'local-pc', projects: [{ id: 'proj.v1', label: '剪辑素材', kind: 'video', path: '/视频素材', verify: [] }] };
  const ctx = vm.createContext({
    $, $$: () => [], ACTS: {}, BD: {}, crypto: require('node:crypto'), loadFlow: async () => {}, esc: String,
    api: async (_, opts) => { if (opts?.body) calls.push(opts.body); return { config: cfg }; },
  });
  for (const file of ['loop/loop-ux.js', 'local-node.js'])
    vm.runInContext(fs.readFileSync(require.resolve('../../local/public/' + file), 'utf8'), ctx);
  const detail = await ctx.nodeJobDetail({
    node: 'local-pc',
    start: { id: 'j9', executor: 'agy', project: 'proj.v1', mode: 'write', retries: 2, prompt: '给视频降噪', verify: '' },
  });
  const html = ctx.nodeStartHtml(detail);
  const head = html.split('<details class="node-detail">')[0];
  assert.match(head, /允许 AI 在这台电脑上干活吗/);
  assert.match(head, /AI 会在『剪辑素材』文件夹里读写文件；原始视频只读；改坏了能恢复原样/);
  assert.doesNotMatch(head, /local-pc|proj\.v1|沙箱|写单|验收|返工|补丁/);
  assert.match(html, /<details class="node-detail"><summary>详细<\/summary>/);
  const template = ctx.nodeStartHtml({ ...detail, nodePlatform: 'win32',
    start: { ...detail.start, recipe: { id: 'concat', templateOnly: true } } });
  assert.match(template, /只用视频模板处理『剪辑素材』.*不会启动 AI.*成品另存/);
  assert.doesNotMatch(template, /默认模型|反重力|AI 会在/);
  const relay = ctx.nodeStartHtml({ ...detail, start: { ...detail.start, relayFor: 'first' } });
  assert.match(relay, /允许 AI 接着做这个镜头吗/);
  assert.match(relay, /反重力/);
  // 登录 Claude 去掉路径两边的成对引号
  $('#node-bin-claude').value = ' "C:\\Program Files\\Claude\\claude.exe" ';
  await ctx.ACTS['local-node-login']();
  assert.deepEqual(JSON.parse(JSON.stringify(calls.at(-1))), { action: 'login', executor: 'claude', bin: 'C:\\Program Files\\Claude\\claude.exe' });
});
