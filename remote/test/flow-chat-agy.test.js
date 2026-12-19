'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const cp = require('node:child_process');
const { ID } = require('../flow-chat-agy.js');
const { capsOf } = require('../executor-caps.js');
const flowChat = require('../flow-chat.js');
const { waitFor } = require('./helpers/wait-for.js');
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn) {
  const end = Date.now() + 8000;
  while (Date.now() < end) { const r = await fn(); if (r) return r; await sleep(15); }
  assert.fail('等待 ACP 轮次超时');
}
function harness(t, extra = {}) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'chat-agy-')));
  const home = path.join(tmp, 'home'), conf = path.join(home, 'config'), project = path.join(home, 'project');
  const slotHome = path.join(home, '.agy-homes', 'one'), other = path.join(home, '.agy-homes', 'two');
  for (const dir of [slotHome, other, conf, project]) fs.mkdirSync(dir, { recursive: true });
  const runs = [], usage = [], jobs = [], cleaned = [];
  const state = { slot: 'one', mode: 'plain', fixture: 'agy-plain-reply', env: { VPSC_LOCAL_CONTROL: '1', VPSC_CONF_DIR: conf } };
  const agent = path.join(__dirname, 'helpers/acp-agent.js');
  const chat = flowChat({ HOME: home, CONF_DIR: conf, getCfg: () => ({}), NAME_RE: /^[\w-]+$/,
    accounts: { select: async (j, options) => { jobs.push({ j, options }); return { slot: j.account || state.slot, reason: state.quota }; }, finish: async () => {} },
    local: { get env() { return state.env; }, dirs: () => [project] }, usage: { record: r => usage.push(r) },
    agy: { bin: 'test-agy', cleanUpdater: pid => cleaned.push(pid), loggedIn: () => state.loggedIn !== false, ...extra.agy },
    spawn(command, args, opts) {
      if (extra.spawn && command !== 'test-agy') return extra.spawn(command, args, opts);
      assert.deepEqual(fs.readdirSync(opts.cwd), []);
      const file = path.join(tmp, 'trace-' + runs.length);
      const child = cp.spawn(process.execPath, [agent, state.fixture, state.mode, file],
        { ...opts, env: { ...opts.env, TEST_ACP_CALLS: JSON.stringify(state.calls || []) } });
      runs.push({ command, args, opts, file, child }); return child;
    } });
  const post = async b => {
    const [status, r] = await chat.handle('/flow/chat', 'POST', null, async () => b);
    assert.equal(status, 200, r.error); return r;
  };
  const get = async id => (await chat.handle('/flow/chat', 'GET', new URLSearchParams({ id })))[1];
  const done = id => until(async () => { const c = await get(id); return !c.running && c; });
  const trace = i => fs.existsSync(runs[i].file) ? fs.readFileSync(runs[i].file, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  t.after(async () => {
    await waitFor(() => runs.every(r => r.child.exitCode !== null || r.child.signalCode !== null), { timeout: 5000, step: 10, message: '等待 ACP 子进程退出超时' });
    await fs.promises.rm(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  });
  return { runs, state, usage, cleaned, jobs, project, slotHome, conf, post, get, done, trace, chat };
}
test('主控逐轮 new/resume、会话级 flow、槽位环境和空 cwd；删除只清对话目录', async t => {
  const h = harness(t);
  assert.ok(capsOf(ID).roles.includes('master'));
  const envKeys = ['GEMINI_API_KEY','GOOGLE_API_KEY'];
  const saved = envKeys.map(k => process.env[k]);
  t.after(() => envKeys.forEach((k, i) => { if (saved[i] == null) delete process.env[k]; else process.env[k] = saved[i]; }));
  for (const k of envKeys) process.env[k] = 'fixture';
  h.state.quota = '5 小时剩 82%';
  const [status, { list }] = await h.chat.handle('/flow/masters', 'GET');
  assert.equal(status, 200); assert.equal(list.find(it => it.id === ID).available, true);
  const opts = { action: 'send', master: ID, cwd: h.project, slot: 'one', text: '第一条' };
  const c = await h.post(opts);
  const first = await h.done(c.id);
  assert.ok(first.msgs.some(m => m.role === 'assistant')); assert.ok(first.sid);
  const inputs = 2647 + 9571;
  assert.deepEqual(first.cache.byModel[first.model || 'default'], { inputTotal: inputs, cacheRead: 9571, cacheHitRate: 9571 / inputs });
  assert.equal(first.terminal, process.platform === 'win32');
  const cwd = path.join(h.conf, 'flow/acp-cwd', c.id);
  assert.equal(h.runs[0].opts.cwd, cwd);
  const sentinel = path.join(h.project, 'keep');
  fs.writeFileSync(sentinel, '保留');
  fs.rmSync(cwd, { recursive: true }); fs.symlinkSync(h.project, cwd, 'junction');
  h.state.quota = '5 小时剩 61%';
  h.state.env = Object.fromEntries(Object.entries(h.state.env).reverse());
  await h.post({ action: 'send', id: c.id, master: 'claude', text: '第二条' });
  const second = await h.done(c.id);
  assert.equal(second.master, ID); assert.equal(second.sid, first.sid);
  assert.ok(fs.lstatSync(cwd).isDirectory());
  assert.deepEqual(h.runs.map(({ command, args }) => [command, args]), [['test-agy',['acp']],['test-agy',['acp']]]);
  for (const [index, { opts }] of h.runs.entries()) {
    assert.equal(opts.env.HOME, h.slotHome); assert.equal(opts.env.USERPROFILE, h.slotHome);
    assert.equal(opts.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1');
    for (const k of envKeys) assert.equal(opts.env[k], undefined);
    const [, session, prompt] = h.trace(index);
    assert.equal(session.params.cwd, cwd); assert.equal(session.params.mcpServers.length, 1);
    const bridge = session.params.mcpServers[0];
    assert.deepEqual([bridge.name, bridge.command, bridge.args], ['flow', process.execPath, [path.resolve(__dirname, '../flow-mcp.js')]]);
    assert.deepEqual(Object.fromEntries(bridge.env.map(e => [e.name,e.value])), {
      VPSC_LOCAL_CONTROL: '1', VPSC_CONF_DIR: h.conf, VPSC_AGENT_PORT: process.env.VPSC_AGENT_PORT || '7690', VPSC_FLOW_CHAT: c.id, VPSC_FLOW_VIA: '反重力' });
    const names = bridge.env.map(e => e.name);
    assert.deepEqual(names, [...names].sort());
    if (!index) {
      assert.equal(session.method, 'session/new');
      assert.match(prompt.params.prompt[0].text, /^你在用户本机控制台（回环）[\s\S]*批准只在用户明确说了时[\s\S]*\n本轮工作项目：[^\n]+\n\n第一条\n\n【本轮状态】北京时间 [\d: -]+；本轮额度：5 小时剩 82%$/);
    } else {
      assert.equal(session.method, 'session/resume'); assert.equal(session.params.sessionId, first.sid);
      assert.deepEqual(Buffer.from(JSON.stringify(session.params.mcpServers)), Buffer.from(JSON.stringify(h.trace(0)[1].params.mcpServers)));
      assert.match(prompt.params.prompt[0].text, /^第二条\n\n【本轮状态】北京时间 [\d: -]+；本轮额度：5 小时剩 61%$/);
    }
  }
  assert.deepEqual(fs.readdirSync(h.slotHome), []);
  assert.equal(h.usage.length, 2); assert.ok(h.usage.every(r => r.executor === ID && r.role === 'master' && r.kind === 'chat'));
  assert.deepEqual(h.usage[0].tok, { in: 2647, out: 78, cached: 9571 });
  assert.equal(h.usage[0].channel, 'chat');
  assert.equal(h.usage[0].cacheHitRate, 9571 / inputs);
  assert.equal(second.cache.inputTotal, 2 * inputs);
  assert.equal(h.cleaned.length, 2);
  await h.post({ action: 'delete', id: c.id });
  assert.equal(fs.existsSync(cwd), false); assert.equal(fs.readFileSync(sentinel, 'utf8'), '保留');
});
test('登录状态、跨块脱敏和思考内容在接口与落盘一致', async t => {
  const h = harness(t);
  h.state.loggedIn = false;
  const [, masters] = await h.chat.handle('/flow/masters', 'GET');
  assert.equal(masters.list.find(it => it.id === ID).available, false);
  const send = { action: 'send', master: ID, cwd: h.project, text: '敏感输出测试' };
  assert.equal((await h.chat.handle('/flow/chat', 'POST', null, () => send))[0], 400);
  assert.equal(h.runs.length, 0);
  h.state.loggedIn = true; h.state.mode = 'privacy';
  const c = await h.post(send), result = await h.done(c.id);
  const last = result.msgs.filter(m => m.role === 'assistant').map(m => m.text).join('');
  assert.equal(last, '地址是 [已打码]，任务完成。');
  const file = path.join(h.conf, 'flow/chats.json');
  await until(() => fs.existsSync(file) && !JSON.parse(fs.readFileSync(file))[0].running);
  for (const text of [JSON.stringify(result), fs.readFileSync(file, 'utf8')]) {
    assert.ok(!text.includes('未展示的思考'));
    assert.ok(!text.includes(['reader', 'example.test'].join('@')));
  }
});
test('指定模型：建好会话先发 session/set_model，后面几轮沿用；换不动照会话默认的跑并说明；名字不合规直接拒', async t => {
  const h = harness(t);
  const [, { list }] = await h.chat.handle('/flow/masters', 'GET');
  assert.equal(list.find(it => it.id === ID).setModel, true);
  const c = await h.post({ action: 'send', master: ID, cwd: h.project, slot: 'one', text: '第一条', model: 'gemini-4-neon-xhigh' });
  const first = await h.done(c.id);
  assert.equal(first.pick, 'gemini-4-neon-xhigh'); assert.equal(first.model, 'gemini-4-neon-xhigh');
  assert.deepEqual(h.trace(0).map(m => m.method).slice(0, 4), ['initialize', 'session/new', 'session/set_model', 'session/prompt']);
  assert.deepEqual(h.trace(0)[2].params, { sessionId: first.sid, modelId: 'gemini-4-neon-xhigh' });
  assert.ok(first.msgs.some(m => m.role === 'assistant')); assert.ok(!first.msgs.some(m => /换不了/.test(m.text)));
  // 第二轮没带 model：续接的会话报的还是它自己的默认，照上次指定的再换一次
  await h.post({ action: 'send', id: c.id, text: '第二条' });
  const second = await h.done(c.id);
  assert.equal(h.trace(1).find(m => m.method === 'session/set_model').params.modelId, 'gemini-4-neon-xhigh');
  assert.equal(second.model, 'gemini-4-neon-xhigh');
  // 对方说没有这个模型：这一轮照常答，补一条说明，之后不再试
  const bad = await h.post({ action: 'send', master: ID, cwd: h.project, slot: 'one', text: '另一条', model: 'reject-this' });
  const b = await h.done(bad.id);
  assert.equal(b.pick, ''); assert.notEqual(b.model, 'reject-this');
  assert.ok(b.msgs.some(m => m.role === 'sys' && /换不了指定的模型/.test(m.text))); assert.ok(b.msgs.some(m => m.role === 'assistant'));
  await h.post({ action: 'send', id: bad.id, text: '再来' }); await h.done(bad.id);
  assert.ok(!h.trace(3).some(m => m.method === 'session/set_model'));
  // 不带 model 的照旧不发 set_model；名字带空格 / 引号的不收
  const plain = await h.post({ action: 'send', master: ID, cwd: h.project, slot: 'one', text: '普通' }); await h.done(plain.id);
  assert.ok(!h.trace(4).some(m => m.method === 'session/set_model'));
  const before = h.runs.length;
  for (const model of ['a b', 'x"y', 'm'.repeat(101)]) {
    const [status, r] = await h.chat.handle('/flow/chat', 'POST', null, async () => ({ action: 'send', master: ID, cwd: h.project, slot: 'one', text: '坏名字', model }));
    assert.notEqual(status, 200, model); assert.match(r.error, /模型名无效/);
  }
  assert.equal(h.runs.length, before);
});
test('换号新会话带接手摘要；授权审计、工具卡、停止发 cancel', async t => {
  const h = harness(t); h.state.fixture = 'agy-deny-edit-exec';
  const c = await h.post({ action: 'send', master: ID, text: '查进展', cwd: h.project });
  const first = await h.done(c.id);
  assert.ok(first.msgs.some(m => m.text.includes('规则 3')));
  assert.ok(first.msgs.some(m => m.text.includes('规则 4')));
  assert.doesNotMatch(JSON.stringify(first.msgs), /cmd \/c|Permission test plan/i);
  // 上下文用量环（回环第 6 批 C4）：已用取最近一次 usage_update，窗口取它的 size
  assert.ok(first.ctx > 10000); assert.equal(first.ctxMax, 1048576);
  // 工具卡汇总（C7）：开始 / 结束 / 审计三种行只数开始那行，被拒的单独计数
  const sum = require('../../local/public/jobview.js').jvToolSum(first.msgs.filter(m => m.role === 'tool'));
  const starts = first.msgs.filter(m => m.role === 'tool' && !/ · (完成|已读|失败|已拒绝)$| · 规则 /.test(m.text)).length;
  assert.equal(sum.counted, starts);
  assert.ok(sum.denied >= 1, JSON.stringify(sum));
  assert.doesNotMatch(sum.text, /NaN|undefined/);
  h.state.slot = 'two'; h.state.mode = 'ignore';
  const next = await h.post({ action: 'send', id: c.id, text: '继续' });
  assert.notEqual(next.id, c.id);
  await until(() => h.trace(1).find(m => m.method === 'session/prompt'));
  assert.match(h.trace(1).find(m => m.method === 'session/prompt').params.prompt[0].text, /本轮工作项目：[^\n]+\n\n【接手】[\s\S]+已经派过的单不要重派[\s\S]+查进展[\s\S]*\n\n用户本轮消息：\n继续\n\n【本轮状态】/);
  // 记进新对话的和改前一样是「节选 + 原话」
  const kept = (await h.get(next.id)).msgs.filter(m => m.role === 'user').map(m => m.text);
  assert.equal(kept.length, 1);
  assert.match(kept[0], /^【接手】[\s\S]*\n\n用户本轮消息：\n继续$/);
  assert.ok(h.trace(1).some(m => m.method === 'session/new'));
  await h.post({ action: 'send', id: next.id, text: '等下再发' });
  const stopped = Date.now();
  await h.post({ action: 'stop', id: next.id });
  const paused = await h.done(next.id);
  assert.equal(paused.queueHold, true); assert.deepEqual(paused.queue, ['等下再发']);
  assert.ok(Date.now() - stopped >= 2900);
  assert.equal(h.trace(1).filter(m => m.method === 'session/cancel').length, 1);
  assert.equal(h.usage[1].cacheHitRate, null, '没有最终输入用量时，不能拿上下文占用算命中率');
});
test('反重力停止回包之前排入的下一句保留在草稿箱，不另起一轮', async t => {
  const h = harness(t); h.state.mode = 'hold';
  const { id } = await h.post({ action: 'send', master: ID, text: '看一看', cwd: h.project });
  await until(() => h.trace(0).find(m => m.method === 'session/prompt'));
  h.state.mode = 'plain';
  await h.post({ action: 'stop', id });
  const queued = await h.post({ action: 'send', id, text: '等一下再发' });
  const saved = JSON.parse(fs.readFileSync(path.join(h.conf, 'flow', 'chats.json'), 'utf8')).find(c => c.id === id);
  const d = await h.done(id);
  assert.equal(queued.queueHold, true);
  assert.equal(saved.queueHold, true); assert.equal(saved.queue[0].text, '等一下再发');
  assert.equal(d.queueHold, true); assert.deepEqual(d.queue, ['等一下再发']);
  assert.equal(h.runs.length, 1);
});
test('同一会话里只允许项目根内的路径，外部 MCP 工具没有授权；删除非空 cwd 保留目标', async t => {
  const h = harness(t); h.state.fixture = 'agy-allow-read';
  const c = await h.post({ action: 'send', master: ID, text: '查文件', cwd: h.project });
  const first = await h.done(c.id);
  const replies = h.trace(0).filter(row => row.result?.outcome);
  assert.equal(replies.length, 3);
  const audits = first.msgs.filter(m => m.role === 'tool' && m.text.includes('规则 '));
  assert.equal(audits.length, 3); assert.ok(audits.every(m => m.text.includes('拒绝')));
  const dir = h.runs[0].opts.cwd;
  fs.writeFileSync(path.join(dir, 'old'), '上一轮');
  await h.post({ action: 'send', id: c.id, text: '再来' });
  await h.done(c.id); assert.deepEqual(fs.readdirSync(dir), []);
  fs.rmSync(dir, { recursive: true }); fs.symlinkSync(h.project, dir, 'junction');
  await h.post({ action: 'delete', id: c.id }); assert.ok(fs.existsSync(h.project));
});

test('实际授权回调放行项目读与 jobs，拒配置、账号目录、SSH、OpenCode 和 Git', async t => {
  const h = harness(t), home = path.dirname(h.project);
  const files = [path.join(h.project, 'ok'), path.join(h.conf, 'data'), path.join(h.slotHome, 'data'),
    ...['.ssh/id', '.local/share/opencode/store', 'project/.git/config'].map(p => path.join(home, p))];
  h.state.mode = 'matrix';
  // 第二条是反重力 1.5.x 的 MCP 写法（12-09 实测）：kind=execute、标题「MCP Tool <名>」、rawInput 带服务名和工具名
  h.state.calls = [{ kind: 'other', title: 'Run mcp_flow_jobs' }, { kind: 'execute', title: 'MCP Tool jobs', rawInput: { Arguments: {}, ServerName: 'flow', ToolName: 'jobs' } },
    ...files.map(p => ({ kind: 'read', locations: [{ path: p }] }))];
  const c = await h.post({ action: 'send', master: ID, text: '矩阵', cwd: h.project });
  const result = await h.done(c.id);
  assert.deepEqual(h.trace(0).filter(m => m.result).map(m => m.result.outcome.optionId), ['yes','yes','yes','no','no','no','no','no']);
  assert.deepEqual(result.msgs.filter(m => m.text.includes('规则 ')).map(m => m.text.match(/规则 (\d)/)[1]), ['3','3','1','2','2','2','2','2']);
  // 有一步被拒、整轮一句话没回：补一条说明，不让对话无声结束
  assert.equal(result.msgs.filter(m => m.role === 'sys' && /被本机规则拒了/.test(m.text)).length, 1);
});
test('终端接着聊：只在 Windows、只认控制台窗口；弹窗用同一槽位环境和对话目录、命令行不拼可疑字符', async t => {
  const opened = [];
  const fake = (command, args, opts) => { opened.push({ command, args, opts }); return { on() {}, unref() {} }; };
  const h = harness(t, { agy: { platformName: 'win32' }, spawn: fake });
  const c = await h.post({ action: 'send', master: ID, cwd: h.project, slot: 'one', text: '第一条' });
  const first = await h.done(c.id);
  assert.equal(first.terminal, true);
  const act = (source) => h.chat.handle('/flow/chat', 'POST', null, async () => ({ action: 'terminal', id: c.id }), source);
  assert.equal((await act('client'))[0], 403);
  assert.equal((await act())[0], 403);
  assert.equal(opened.length, 0);
  const [status, r] = await act('console');
  assert.equal(status, 200, r.error);
  assert.equal(opened.length, 1);
  const [{ args, opts }] = opened, dir = path.join(h.conf, 'flow/acp-cwd', c.id);
  assert.deepEqual(args.slice(0, 3), ['/d', '/s', '/c']);
  assert.equal(args[3], `"start "反重力主控" /WAIT /D "${dir}" "test-agy" --conversation ${first.sid}"`);
  assert.equal(opts.cwd, dir); assert.equal(opts.windowsVerbatimArguments, true);
  assert.equal(opts.env.HOME, h.slotHome); assert.equal(opts.env.USERPROFILE, h.slotHome);
  assert.ok(!Object.keys(opts.env).some(k => /^VPSC_/.test(k)));
  assert.ok((await h.get(c.id)).msgs.some(m => m.role === 'sys' && m.text.includes('新终端窗口')));
  // Claude 主控对话不走这里
  const [bad] = await h.chat.handle('/flow/chat', 'POST', null, async () => ({ action: 'terminal', id: 'cnope' }), 'console');
  assert.equal(bad, 400);
});
test('终端接着聊：非 Windows 不给入口也不弹', async t => {
  const h = harness(t, { agy: { platformName: 'linux' }, spawn: () => assert.fail('不该弹窗') });
  const c = await h.post({ action: 'send', master: ID, cwd: h.project, text: '第一条' });
  assert.equal((await h.done(c.id)).terminal, false);
  const [status, r] = await h.chat.handle('/flow/chat', 'POST', null, async () => ({ action: 'terminal', id: c.id }), 'console');
  assert.equal(status, 400); assert.match(r.error, /Windows/);
});
