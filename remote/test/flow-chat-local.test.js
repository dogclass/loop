'use strict';
// 回环版的主控对话：本机官方 claude、flow 工具经 --mcp-config 临时带上（不改用户配置）、目录可以是本机节点的项目
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

function harness(t, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-chatl-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = fs.realpathSync(fs.mkdtempSync(path.join(dir, 'home-')));
  const proj = fs.realpathSync(fs.mkdtempSync(path.join(dir, 'proj-')));
  const other = fs.realpathSync(fs.mkdtempSync(path.join(dir, 'other-')));
  const conf = path.join(dir, 'conf');
  fs.mkdirSync(path.join(conf, 'flow'), { recursive: true });
  const runs = [];
  const spawn = (bin, args, opts) => {
    const p = new EventEmitter(); p.stdout = new EventEmitter(); p.stderr = new EventEmitter(); p.kill = () => {}; p.pid = 0;
    runs.push({ bin, args, opts, p });
    return p;
  };
  const local = { env: { VPSC_EDITION: 'loop', VPSC_LOCAL_CONTROL: '1', VPSC_CONF_DIR: conf, VPSC_AGENT_PORT: '37690' }, dirs: () => [proj] };
  const chat = require('../flow-chat.js')({ HOME: home, CONF_DIR: conf, NAME_RE: /^[\w-]+$/, spawn, bin: 'claude-bin', getCfg: () => ({ chatAuto: false }), local, ...extra });
  const post = async (body) => chat.handle('/flow/chat', 'POST', new URLSearchParams(), async () => body);
  return { chat, runs, post, home, proj, other, conf, local };
}
const arg = (args, name) => args[args.indexOf(name) + 1];

test('主控用量落盘只记数值和模型，重开对话仍能读到，没回报输入的轮次不算零命中', async t => {
  const usage = require('../flow-usage.js');
  let store, saved;
  const h = harness(t, { usage: { addTokens: usage.addTokens, record: r => { saved = store.record(r); } } });
  store = usage({ CONF_DIR: h.conf });
  const [status, { id }] = await h.post({ action: 'send', text: '核对这一轮的缓存' });
  assert.strictEqual(status, 200);
  for (const [i, counts] of [{ input_tokens: 3, cached_input_tokens: 6, cache_creation_input_tokens: 1, output_tokens: 50 }, null].entries()) {
    if (i) await h.post({ action: 'send', id, text: '再问一次' });
    const { p } = h.runs[i];
    p.stdout.emit('data', JSON.stringify({ type: 'system', subtype: 'init', model: 'opus[1m]' }) + '\n');
    const modelUsage = counts && { 'opus[1m]': { inputTokens: counts.input_tokens } };
    p.stdout.emit('data', JSON.stringify({ type: 'result', result: '这是回复', modelUsage, usage: counts }) + '\n');
    p.emit('exit', 0);
    assert.strictEqual(await saved, true);
  }
  const log = fs.readFileSync(path.join(h.conf, 'flow', 'usage.jsonl'), 'utf8');
  assert.doesNotMatch(log, /核对这一轮|再问一次|这是回复/);
  const [first, second] = log.trim().split('\n').map(JSON.parse);
  const stats = { inputTotal: 10, cacheRead: 6, cacheHitRate: 0.6 };
  assert.deepStrictEqual(first.byModel, { 'opus[1m]': stats });
  assert.strictEqual(first.channel, 'chat');
  assert.strictEqual(second.cacheHitRate, null);
  await h.chat.handle('/flow/chat', 'POST', null, async () => ({ id, action: 'queue-hold', on: true }), 'console');
  const reopened = require('../flow-chat.js')({ HOME: h.home, CONF_DIR: h.conf, local: h.local });
  const [, detail] = await reopened.handle('/flow/chat', 'GET', new URLSearchParams({ id }));
  assert.deepStrictEqual(detail.cache, { channel: 'chat', ...stats, byModel: first.byModel });
});

// 在临时空主目录跑真实的提交钩子和工具清单，只发初始化和列工具请求。
function runBridge(home, args, requests, env = {}) {
  const input = path.join(home, 'submit'), output = path.join(home, 'context');
  fs.writeFileSync(input, requests.map(r => JSON.stringify(r) + '\n').join(''));
  const stdin = fs.openSync(input, 'r'), stdout = fs.openSync(output, 'w');
  let r;
  try {
    r = require('node:child_process').spawnSync(process.execPath, args, {
      env: { ...process.env, ...env, HOME: home, USERPROFILE: home }, stdio: [stdin, stdout, 'inherit'], windowsHide: true,
    });
  } finally { fs.closeSync(stdin); fs.closeSync(stdout); }
  assert.ifError(r.error);
  assert.strictEqual(r.status, 0);
  return fs.readFileSync(output);
}
function progress(home, prompt, status) {
  const flow = path.join(home, '.config', 'vpsc', 'flow');
  fs.mkdirSync(flow, { recursive: true });
  const job = { id: 'm-example', cwd: home, chat: 'own', chatSlot: 'default', executor: 'codex', title: '看首页', log: '已读完文件', status, upd: new Date().getTime() + 60000 };
  fs.writeFileSync(path.join(flow, 'jobs.json'), JSON.stringify([job]));
  const { hookSpecificOutput: out } = JSON.parse(runBridge(home, [require.resolve('../flow-hook.js')], [{ session_id: 'same-session', cwd: home, prompt }],
    { VPSC_FLOW_CHAT: 'own', VPSC_FLOW_CHAT_SLOT: 'default', CLAUDE_CONFIG_DIR: '' }));
  assert.strictEqual(out.hookEventName, 'UserPromptSubmit');
  return out.additionalContext;
}

test('钩子按真实目录和派单对话筛选，缺归属不带标题、交接或日志正文', t => {
  const { home, other } = harness(t), dir = path.join(home, '.config', 'vpsc', 'flow');
  fs.mkdirSync(dir, { recursive: true });
  const job = { id: 'private', cwd: home, status: 'running', chat: 'own', executor: 'codex',
    account: 'another-executor', title: '内部项目', log: '不应出现', upd: Date.now() };
  fs.writeFileSync(path.join(dir, 'jobs.json'), JSON.stringify([
    { ...job, cwd: other }, { ...job, cwd: '' }, { ...job, node: 'worker' }, { ...job, chat: 'different' },
    { ...job, chat: '', id: 'shared', status: 'awaiting', risk: ['内部原因'] },
    { ...job, chat: '', id: 'private\n其他交接' },
    { ...job, id: 'mine', chatSlot: 'default', title: '本轮进展', log: 'token=synthetic_example' },
    { ...job, id: 'other-slot', chatSlot: 'work', status: 'awaiting' },
    { ...job, id: 'legacy', status: 'awaiting' },
  ]));
  fs.writeFileSync(path.join(dir, 'handoff.json'), JSON.stringify([{ t: Date.now(), who: '私人账号', text: '其他交接' }]));
  const run = (cwd, chat = 'own', config = '') => runBridge(home, [require.resolve('../flow-hook.js')],
    [{ session_id: 'same', cwd }], { VPSC_FLOW_CHAT: chat, VPSC_FLOW_CHAT_SLOT: 'default', CLAUDE_CONFIG_DIR: config }).toString();
  for (const cwd of [undefined, '.', path.join(home, 'missing')]) assert.doesNotMatch(run(cwd), /shared|mine|private|其他交接|私人账号/);
  const scoped = run(home);
  assert.match(scoped, /shared.*等用户批准/);
  assert.match(scoped, /mine.*本轮进展.*token=\*\*\*/);
  assert.match(scoped, /legacy：等用户批准/);
  assert.match(scoped, /现在 1 个在跑、2 个等批准/);
  assert.doesNotMatch(scoped, /other-slot/);
  assert.doesNotMatch(scoped, /private|内部|不应出现|其他交接|私人账号|synthetic_example/);
  assert.doesNotMatch(run(home, ''), /mine|private|内部|不应出现/);
  const switched = run(home, 'own', path.join(home, '.claude-work'));
  assert.match(switched, /shared.*等用户批准/);
  assert.doesNotMatch(switched, /mine|private|本轮进展|token/);
  const changed = runBridge(home, [require.resolve('../flow-hook.js')], [{ session_id: 'same', cwd: home }],
    { VPSC_FLOW_CHAT: 'own', VPSC_FLOW_CHAT_SLOT: 'work', CLAUDE_CONFIG_DIR: path.join(home, '.claude-work') }).toString();
  assert.match(changed, /other-slot.*内部项目/);
  assert.doesNotMatch(changed, /mine|本轮进展|token/);
});

test('钩子不能由家目录外同名配置、未知账号或缺失的会话号取得对话正文', t => {
  const { home, other } = harness(t), dir = path.join(home, '.config', 'vpsc', 'flow');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'jobs.json'), JSON.stringify(['default', 'work'].map(chatSlot => ({
    id: 'job-' + chatSlot, chatSlot, chat: 'own', cwd: home, status: 'running', title: '对话内的标题', upd: Date.now(),
  }))));
  const run = (config, slot, session_id) => runBridge(home, [require.resolve('../flow-hook.js')], [{ session_id, cwd: home }],
    { VPSC_FLOW_CHAT: 'own', VPSC_FLOW_CHAT_SLOT: slot, CLAUDE_CONFIG_DIR: config }).toString();
  assert.doesNotMatch(run(path.join(other, '.claude-work'), 'work', 'one'), /对话内的标题/);
  assert.doesNotMatch(run(path.join(home, 'unknown'), 'default', 'two'), /对话内的标题/);
  assert.doesNotMatch(run(path.join(home, '.claude-default'), 'default', 'three'), /对话内的标题/);
  assert.doesNotMatch(run('', 'default'), /对话内的标题/);
  assert.match(run(path.join(home, '.claude'), 'default', 'four'), /job-default.*对话内的标题/);
});

test('新单的主控账号取派单当时的对话，忽略提交的账号和执行者账号', async t => {
  const h = harness(t);
  const [, { id }] = await h.post({ action: 'send', text: '核对目录' });
  const f = require('../flow.js')({ HOME: h.home, CONF_DIR: h.conf },
    { noTimers: true, offlineExecutors: true, getChat: h.chat.inspect });
  await f.nodes.register({ action: 'add', name: 'worker' });
  await f.nodes.handle('worker', '/node/hello', { v: 1, node: 'worker', version: '1', platform: 'linux', concurrency: 1,
    requiresApproval: false, executors: [{ id: 'cursor' }], projects: [{ id: 'p', label: '项目', path: h.proj }] });
  const args = { node: 'worker', project: 'p', executor: 'cursor', account: 'executor', mode: 'read', model: 'test',
    prompt: '核对目录', chat: id, chatSlot: 'forged' };
  const own = await f._t.create(args);
  assert.equal(own.chatSlot, 'default');
  const unknown = await f._t.create({ ...args, chat: 'nonexistent' });
  assert.equal(unknown.chatSlot, undefined);
  await t.test('其他主控和未知主控即使账号同名，也不能绑定 Claude 钩子的账号', async () => {
    for (const master of ['agy', 'unknown']) {
      f.setChatInspect(chat => ({ id: chat, master, slot: 'default' }));
      assert.strictEqual((await f._t.create(args)).chatSlot, undefined, master);
    }
  });
  f._t.saveNow();
});

test('对话完成事件只存提示与定位字段，不写入用户标题和回复正文', async t => {
  const h = harness(t), events = [];
  const append = fs.appendFile;
  t.mock.method(fs, 'appendFile', (file, data, ...rest) => {
    if (path.basename(file) !== 'events.jsonl') return append(file, data, ...rest);
    events.push(JSON.parse(data));
    rest.at(-1)();
  });
  const [, { id }] = await h.post({ action: 'send', text: '客户提问' });
  const { p } = h.runs[0];
  p.stdout.emit('data', JSON.stringify({ type: 'result', session_id: 'one', result: '内部回复' }) + '\n');
  p.emit('exit', 0);
  await new Promise(setImmediate);
  assert.strictEqual(events.length, 1);
  assert.strictEqual(events[0].ev, 'Chat');
  assert.strictEqual(events[0].sid, id);
  assert.match(events[0].msg, /控制台/);
  assert.doesNotMatch(JSON.stringify(events), /客户提问|内部回复/);
});

for (const local of [false, true]) test((local ? '本机回环' : 'VPS') + '：时间、进展、额度和待批准数只跟本轮走，规矩和工具逐字节稳定', async t => {
  let now = Date.parse('2026-12-01T16:01:02Z'), quota = '5 小时剩 92%';
  t.mock.method(Date, 'now', () => now);
  const accounts = { select: async () => ({ slot: 'default', reason: quota }), finish: async () => {} };
  const h = harness(t, { accounts, ...(!local && { local: null }) });
  const fixed = args => Buffer.from(JSON.stringify(args.slice(args.indexOf('--tools'), args.indexOf('--append-system-prompt') + 2)));
  const tools = ({ args, opts }) => {
    const bridge = args.includes('--mcp-config') ? JSON.parse(arg(args, '--mcp-config')).mcpServers.flow : { args: [require.resolve('../flow-mcp.js')] };
    return runBridge(h.home, bridge.args, [
      { id: 1, method: 'initialize' }, { id: 2, method: 'tools/list' }, { id: 3, method: 'tools/list', params: { cursor: 'nodes' } },
    ], { ...opts.env, ...bridge.env });
  };
  async function finish({ p }) {
    p.stdout.emit('data', JSON.stringify({ type: 'result', session_id: 'same-session', result: '好' }) + '\n');
    p.emit('exit', 0);
    await new Promise(setImmediate);
  }
  const text = '查进展\n保留 “原文” 和 {"2":1,"1":2}';
  const [code, { id }] = await h.post({ action: 'send', text });
  assert.strictEqual(code, 200);
  const detail = async () => (await h.chat.handle('/flow/chat', 'GET', new URLSearchParams({ id })))[1];
  const first = h.runs[0].args, prefix = fixed(first);
  assert.strictEqual(h.runs[0].opts.env.VPSC_FLOW_CHAT_SLOT, 'default');
  const definitions = tools(h.runs[0]);
  assert.match(definitions.toString(), /主控用额度的规矩[\s\S]*"name":"dispatch"[\s\S]*"name":"flow_nodes"/);
  const sys = arg(first, '--append-system-prompt');
  assert.match(sys, /你自己不改文件、不跑命令[\s\S]*批准只在用户明确说了时/);
  assert.strictEqual(arg(first, '-p'), text + '\n\n【本轮状态】北京时间 2026-12-02 00:01:02；本轮额度：5 小时剩 92%');
  const before = progress(h.home, arg(first, '-p'), 'running');
  assert.match(before, /工作流现状[\s\S]*已读完文件[\s\S]*现在 1 个在跑、0 个等批准/);
  await finish(h.runs[0]);
  const history = structuredClone((await detail()).msgs);
  now += 122000; quota = '5 小时剩 47%';
  h.local.env = Object.fromEntries(Object.entries(h.local.env).reverse());
  await h.post({ action: 'send', id, text: '再看一遍' });
  const second = h.runs[1].args;
  assert.deepStrictEqual(fixed(second), prefix);
  assert.ok(tools(h.runs[1]).equals(definitions), '工具说明和两页定义都须逐字节一致');
  assert.doesNotMatch(prefix.toString(), /北京时间|5 小时剩|看首页|已读完文件|等批准/);
  assert.strictEqual(arg(second, '--resume'), 'same-session');
  assert.strictEqual(arg(second, '-p'), '再看一遍\n\n【本轮状态】北京时间 2026-12-02 00:03:04；本轮额度：5 小时剩 47%');
  const after = progress(h.home, arg(second, '-p'), 'awaiting');
  assert.match(after, /工作流进展[\s\S]*看首页[\s\S]*等用户批准[\s\S]*现在 0 个在跑、1 个等批准/);
  assert.doesNotMatch(after, /已读完文件/);
  await finish(h.runs[1]);
  const msgs = (await detail()).msgs;
  assert.deepStrictEqual(msgs.slice(0, history.length), history);
  assert.deepStrictEqual(msgs.filter(m => m.role === 'user').map(m => m.text), [text, '再看一遍']);

  // 切到飞书的审批规矩与工具权限，这时前缀必须跟着变。
  await h.chat.handle('/flow/chat', 'POST', null, async () => ({ action: 'send', id, text: '手机上接着聊' }), 'feishu');
  const third = h.runs[2].args;
  assert.notDeepStrictEqual(fixed(third), prefix);
  const bridge = JSON.parse(arg(third, '--mcp-config')).mcpServers.flow;
  assert.ok(bridge.args.includes('--feishu'));
  assert.deepStrictEqual(bridge.env, local ? { ...h.local.env, VPSC_FLOW_CHAT: id, VPSC_FLOW_VIA: '飞书对话' } : undefined);
  const restricted = tools(h.runs[2]);
  assert.ok(!restricted.equals(definitions));
  assert.doesNotMatch(restricted.toString(), /"name":"control"/);
  assert.strictEqual(arg(third, '--tools'), '');
  assert.strictEqual(arg(third, '--append-system-prompt'), '你是飞书私聊里的工作流主控。用 flow 派单、查进展，按用户原话做。批准请用户点卡片，风险操作请到电脑控制台操作。');
  await finish(h.runs[2]);
});

test('VPS 主控生成的 Read 规则覆盖控制台目录和 SSH 目录，Bash 禁用，保留项目只读工具和 flow', async t => {
  const h = harness(t, { local: null });
  const [status, c] = await h.post({ action: 'send', text: '只读检查项目' });
  assert.strictEqual(status, 200, c.error);
  const { args, p } = h.runs[0];
  const deny = JSON.parse(arg(args, '--settings')).permissions.deny;
  const abs = dir => '//' + dir.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_, x) => x.toLowerCase()).replace(/^\/+/, '');
  for (const dir of [abs(h.conf), abs(h.home) + '/.ssh', '~/.ssh']) {
    assert.ok(deny.includes('Read(' + dir + ')'), dir);
    assert.ok(deny.includes('Read(' + dir + '/**)'), dir);
  }
  assert.ok(deny.includes('Bash'));
  assert.strictEqual(arg(args, '--tools'), 'Read,Grep,Glob');
  assert.deepStrictEqual(args.slice(args.indexOf('--allowedTools') + 1, args.indexOf('--append-system-prompt')), ['mcp__flow', 'Read', 'Grep', 'Glob']);
  assert.ok(!deny.includes('Read(' + abs(h.home) + '/**)'));
  for (const tool of ['Read', 'Grep', 'Glob', 'mcp__flow']) assert.ok(!deny.includes(tool));
  p.emit('exit', 0);
});

test('本机：只带 flow 一个工具，环境变量给桥，不读用户别的 MCP；控制台数据目录不许读', async t => {
  const h = harness(t);
  const [code, c] = await h.post({ action: 'send', text: '派给 codex 改首页', cwd: h.proj });
  assert.strictEqual(code, 200, JSON.stringify(c));
  const { args, opts } = h.runs[0];
  assert.ok(args.includes('--strict-mcp-config'));
  const mcp = JSON.parse(arg(args, '--mcp-config'));
  assert.deepStrictEqual(Object.keys(mcp.mcpServers), ['flow']);
  const flow = mcp.mcpServers.flow;
  assert.strictEqual(flow.command, process.execPath);
  assert.match(flow.args[0], /flow-mcp\.js$/);
  assert.deepStrictEqual([flow.env.VPSC_LOCAL_CONTROL, flow.env.VPSC_CONF_DIR, flow.env.VPSC_AGENT_PORT, flow.env.VPSC_EDITION, flow.env.VPSC_FLOW_CHAT],
    ['1', h.conf, '37690', 'loop', c.id]);
  assert.strictEqual(arg(args, '--tools'), 'Read,Grep,Glob');
  const deny = JSON.parse(arg(args, '--settings')).permissions.deny;
  // 绝对路径一律写成 //…；家目录的 SSH 目录另用 ~ 写法兜底（审计 A1-7）
  assert.ok(deny.length >= 1 && deny.every((r) => /^Read\(\/\/[^:\\]+\/\*\*\)$/.test(r) || r === 'Read(~/.ssh/**)'), deny.join(' '));
  assert.ok(deny.includes('Read(~/.ssh/**)'), deny.join(' '));
  assert.ok(deny.some((r) => /\/\.ssh\/\*\*\)$/.test(r) && r.startsWith('Read(//')), deny.join(' '));
  assert.ok(!deny.some((r) => r === 'Read(//' + h.home.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_, x) => x.toLowerCase()).replace(/^\/+/, '') + '/**)'), '不能整个家目录都拒读');
  if (process.platform === 'win32') assert.ok(deny.some((r) => r.startsWith('Read(//' + h.conf[0].toLowerCase() + '/')), deny.join(' ')); // C:\… → //c/…
  assert.match(arg(args, '--append-system-prompt'), /本机控制台（回环）/);
  assert.strictEqual(opts.cwd, h.proj);
  assert.strictEqual(opts.windowsHide, true);
  assert.strictEqual(opts.detached, process.platform !== 'win32'); // Windows 不开新进程组（会弹窗）
});

test('本机：目录要在主目录或本机节点开放的项目里，报错说清怎么加', async t => {
  const h = harness(t);
  const [bad, e] = await h.post({ action: 'send', text: '看看进展', cwd: h.other });
  assert.strictEqual(bad, 400);
  assert.match(e.error, /^这个文件夹还没开放给回环：.+\n在「设置 → 这台电脑」把它添加成项目/);
  assert.strictEqual(h.runs.length, 0);
  const [ok, c] = await h.post({ action: 'send', text: '看看进展' }); // 不填 = 主目录
  assert.strictEqual(ok, 200);
  assert.strictEqual(c.cwd, h.home);
  const sub = path.join(h.proj, 'src'); fs.mkdirSync(sub);
  assert.strictEqual((await h.post({ action: 'send', text: '看看进展', cwd: sub }))[0], 200);
});

test('本机：没装 Claude Code 时说清楚要自己装、自己登录', async t => {
  const h = harness(t, { bin: undefined });
  // 找 claude 的位置全指到空目录（Windows 看 PATH / 用户目录 / LOCALAPPDATA，Linux 看主目录和 /usr/local/bin）
  const keys = ['PATH', 'LOCALAPPDATA', 'USERPROFILE', 'HOME'], saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  t.after(() => { for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });
  process.env.PATH = ''; process.env.LOCALAPPDATA = path.join(h.home, 'none'); process.env.USERPROFILE = h.home; process.env.HOME = h.home;
  const [code, e] = await h.post({ action: 'send', text: '看看进展' });
  if (process.platform !== 'win32' && fs.existsSync('/usr/local/bin/claude')) assert.strictEqual(code, 200); // 机器上真装在系统位置
  else { assert.strictEqual(code, 400); assert.match(e.error, /本机没找到 Claude Code.*登录自己的账号/); }
});

test('VPS（不传 local）照旧：目录只认主目录，不带 --mcp-config', async t => {
  const h = harness(t, { local: null });
  const [bad] = await h.post({ action: 'send', text: '看看进展', cwd: h.proj });
  assert.strictEqual(bad, 400);
  const [ok] = await h.post({ action: 'send', text: '看看进展' });
  assert.strictEqual(ok, 200);
  assert.ok(!h.runs[0].args.includes('--mcp-config'));
  assert.ok(!h.runs[0].args.includes('--strict-mcp-config'));
});

test('自动接手首条消息按「节选 → 用户原话 → 本轮状态」拼接，续接第 2、3 轮前缀不变仅末尾变化', async t => {
  let now = Date.parse('2026-12-01T16:10:00Z'), slot = 'default', reason = '5 小时剩 90%';
  t.mock.method(Date, 'now', () => now);
  const accounts = { select: async () => ({ slot, reason }), finish: async () => {} };
  const h = harness(t, { accounts });
  fs.mkdirSync(path.join(h.home, '.claude-b'));
  const fixed = args => Buffer.from(JSON.stringify(args.slice(args.indexOf('--tools'), args.indexOf('--append-system-prompt') + 2)));
  const endTurn = async (run, sid, text = '收到') => {
    run.p.stdout.emit('data', JSON.stringify({ type: 'result', session_id: sid, result: text }) + '\n');
    run.p.emit('exit', 0);
    await new Promise(setImmediate);
  };
  const [, c0] = await h.post({ action: 'send', text: '旧账号的第一句' });
  await endTurn(h.runs[0], 'sid-old', '旧回复');
  slot = 'b'; reason = '5 小时剩 88%'; now += 60000;
  const [, c1] = await h.post({ action: 'send', id: c0.id, text: '换号后的问题' });
  assert.notStrictEqual(c1.id, c0.id);
  const firstArgs = h.runs[1].args;
  assert.ok(!firstArgs.includes('--resume'));
  const p1 = arg(firstArgs, '-p');
  assert.match(p1, /^【接手】[\s\S]*旧账号的第一句[\s\S]*\n\n用户本轮消息：\n换号后的问题\n\n【本轮状态】北京时间 2026-12-02 00:11:00；本轮额度：5 小时剩 88%$/);
  const prefix = fixed(firstArgs);
  await endTurn(h.runs[1], 'sid-new', '新号首答');

  now += 61000; reason = '5 小时剩 75%';
  await h.post({ action: 'send', id: c1.id, text: '第二轮追问' });
  const secondArgs = h.runs[2].args;
  assert.strictEqual(arg(secondArgs, '--resume'), 'sid-new');
  assert.deepStrictEqual(fixed(secondArgs), prefix);
  assert.strictEqual(arg(secondArgs, '-p'), '第二轮追问\n\n【本轮状态】北京时间 2026-12-02 00:12:01；本轮额度：5 小时剩 75%');
  await endTurn(h.runs[2], 'sid-new', '二答');

  now += 62000; reason = '5 小时剩 60%';
  await h.post({ action: 'send', id: c1.id, text: '第三轮追问' });
  const thirdArgs = h.runs[3].args;
  assert.strictEqual(arg(thirdArgs, '--resume'), 'sid-new');
  assert.deepStrictEqual(fixed(thirdArgs), prefix);
  assert.strictEqual(arg(thirdArgs, '-p'), '第三轮追问\n\n【本轮状态】北京时间 2026-12-02 00:13:03；本轮额度：5 小时剩 60%');
  await endTurn(h.runs[3], 'sid-new', '三答');
});

test('压缩后首条消息按「摘要 → 用户原话 → 本轮状态」拼接，续接第 2、3 轮前缀不变仅末尾变化', async t => {
  let now = Date.parse('2026-12-01T16:20:00Z');
  t.mock.method(Date, 'now', () => now);
  const h = harness(t);
  const fixed = args => Buffer.from(JSON.stringify(args.slice(args.indexOf('--tools'), args.indexOf('--append-system-prompt') + 2)));
  const endTurn = async (run, sid, text = '好') => {
    run.p.stdout.emit('data', JSON.stringify({ type: 'result', session_id: sid, result: text }) + '\n');
    run.p.emit('exit', 0);
    await new Promise(setImmediate);
  };
  let id;
  for (let i = 1; i <= 4; i++) {
    const [, c] = await h.post({ action: 'send', ...(id && { id }), text: '第' + i + '轮' });
    id = c.id;
    await endTurn(h.runs.at(-1), 'sid-before');
  }
  await h.chat.compact(id, async () => ({ summary: '前四轮压缩摘要内容' }));
  now += 60000;
  await h.post({ action: 'send', id, text: '压缩后的问题' });
  const firstArgs = h.runs.at(-1).args;
  assert.ok(!firstArgs.includes('--resume'));
  assert.strictEqual(
    arg(firstArgs, '-p'),
    '之前的对话摘要：\n前四轮压缩摘要内容\n\n用户本轮消息：\n压缩后的问题\n\n【本轮状态】北京时间 2026-12-02 00:21:00',
  );
  const prefix = fixed(firstArgs);
  await endTurn(h.runs.at(-1), 'sid-after');

  now += 61000;
  await h.post({ action: 'send', id, text: '压缩后第二轮' });
  const secondArgs = h.runs.at(-1).args;
  assert.strictEqual(arg(secondArgs, '--resume'), 'sid-after');
  assert.deepStrictEqual(fixed(secondArgs), prefix);
  assert.strictEqual(arg(secondArgs, '-p'), '压缩后第二轮\n\n【本轮状态】北京时间 2026-12-02 00:22:01');
  await endTurn(h.runs.at(-1), 'sid-after');

  now += 62000;
  await h.post({ action: 'send', id, text: '压缩后第三轮' });
  const thirdArgs = h.runs.at(-1).args;
  assert.strictEqual(arg(thirdArgs, '--resume'), 'sid-after');
  assert.deepStrictEqual(fixed(thirdArgs), prefix);
  assert.strictEqual(arg(thirdArgs, '-p'), '压缩后第三轮\n\n【本轮状态】北京时间 2026-12-02 00:23:03');
  await endTurn(h.runs.at(-1), 'sid-after');
});

test('分叉带记录首条消息按「摘要 → 用户原话 → 本轮状态」拼接，续接第 2、3 轮前缀不变仅末尾变化', async t => {
  let now = Date.parse('2026-12-01T16:30:00Z');
  t.mock.method(Date, 'now', () => now);
  const h = harness(t);
  const fixed = args => Buffer.from(JSON.stringify(args.slice(args.indexOf('--tools'), args.indexOf('--append-system-prompt') + 2)));
  const endTurn = async (run, sid, text = '答复') => {
    run.p.stdout.emit('data', JSON.stringify({ type: 'result', session_id: sid, result: text }) + '\n');
    run.p.emit('exit', 0);
    await new Promise(setImmediate);
  };
  const [, c0] = await h.post({ action: 'send', text: '原对话第一问' });
  await endTurn(h.runs[0], 'sid-src', '原对话第一答');
  const [, detail0] = await h.chat.handle('/flow/chat', 'GET', new URLSearchParams({ id: c0.id }));
  const ansN = detail0.msgs.find(m => m.role === 'assistant').n;
  const [fCode, forked] = await h.post({ action: 'fork', id: c0.id, n: ansN });
  assert.strictEqual(fCode, 200);
  assert.strictEqual(forked.sid, '');

  now += 60000;
  await h.post({ action: 'send', id: forked.id, text: '分叉后的问题' });
  const firstArgs = h.runs.at(-1).args;
  assert.ok(!firstArgs.includes('--resume'));
  assert.match(
    arg(firstArgs, '-p'),
    /^之前的对话摘要：\n[\s\S]*分叉前的对话记录[\s\S]*原对话第一问[\s\S]*\n\n用户本轮消息：\n分叉后的问题\n\n【本轮状态】北京时间 2026-12-02 00:31:00$/,
  );
  const prefix = fixed(firstArgs);
  await endTurn(h.runs.at(-1), 'sid-fork');

  now += 61000;
  await h.post({ action: 'send', id: forked.id, text: '分叉第二轮' });
  const secondArgs = h.runs.at(-1).args;
  assert.strictEqual(arg(secondArgs, '--resume'), 'sid-fork');
  assert.deepStrictEqual(fixed(secondArgs), prefix);
  assert.strictEqual(arg(secondArgs, '-p'), '分叉第二轮\n\n【本轮状态】北京时间 2026-12-02 00:32:01');
  await endTurn(h.runs.at(-1), 'sid-fork');

  now += 62000;
  await h.post({ action: 'send', id: forked.id, text: '分叉第三轮' });
  const thirdArgs = h.runs.at(-1).args;
  assert.strictEqual(arg(thirdArgs, '--resume'), 'sid-fork');
  assert.deepStrictEqual(fixed(thirdArgs), prefix);
  assert.strictEqual(arg(thirdArgs, '-p'), '分叉第三轮\n\n【本轮状态】北京时间 2026-12-02 00:33:03');
  await endTurn(h.runs.at(-1), 'sid-fork');
});
