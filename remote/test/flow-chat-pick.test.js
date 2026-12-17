'use strict';
// 十包④ 总调度按活选模型：轻重判断、只有短对话降档、对话模块里的接线和自动重发
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const pick = require('../flow-chat-pick.js');

const CHEAP = 'claude-sonnet-5-5';

test('轻活：查进展、批准指定单、晨报、额度', () => {
  for (const t of ['进展怎么样了', '跑完了吗', '现在有哪些在跑', '等我批准的有哪些', '批准 mx0hm87lt5w9', '帮我拒绝任务 mx0hm87lt5w9。', '批准 mx0hm87lt5w9、mx0jp39mlphz',
    '看下晨报', '额度还剩多少']) assert.strictEqual(pick.classify(t).light, true, t);
  assert.strictEqual(pick.classify('用 jobs 工具看一下工作流现在的任务，简短汇报。', 'jobs').light, true);
});

test('要拍板的和认不出的一律算重活', () => {
  for (const t of ['好的', '继续', '派给 codex 改一下首页', '进展怎么样，没问题就批准', '都批准了吧', '批准那单', '等批准的都批准掉', '看看进度，然后合并',
    '额度不够了换个执行者派', '为什么上一单失败了', '审一下 mx0hm87lt5w9', '@codex 状态', '截图 /tmp/a.png 进展', '【接手】之前的主控对话', '跑一下测试', '设个每天的定时看进度',
    '帮我看看这个仓库', '进展' + '很长'.repeat(40)]) assert.strictEqual(pick.classify(t).light, false, t);
});

test('降档只给短对话；开关、固定、本来就不贵时不动', () => {
  const base = { text: '跑完了吗', auto: true, isNew: true, pick: '' };
  assert.deepStrictEqual([pick.decide(base).cheap, pick.decide(base).model, pick.decide(base).auto], [true, CHEAP, 'cheap']);
  assert.strictEqual(pick.decide({ ...base, isNew: false, ctx: 30000 }).cheap, true);
  const long = pick.decide({ ...base, isNew: false, ctx: 50001 });
  assert.deepStrictEqual([long.cheap, long.auto], [false, 'strong']);
  assert.match(long.why, /对话长了/);
  assert.strictEqual(pick.decide({ ...base, isNew: false }).cheap, false); // 读不到上下文当长对话
  assert.strictEqual(pick.decide({ ...base, isNew: false, ctx: 90000, short: 100000 }).cheap, true);
  assert.deepStrictEqual([pick.decide({ ...base, auto: false }).cheap, pick.decide({ ...base, auto: false }).auto], [false, '']);
  assert.deepStrictEqual([pick.decide({ ...base, fixed: true }).cheap, pick.decide({ ...base, fixed: true }).auto], [false, '']);
  assert.deepStrictEqual([pick.decide({ ...base, pick: 'claude-haiku-5-5' }).cheap, pick.decide({ ...base, pick: 'claude-haiku-5-5' }).auto], [false, '']);
  assert.deepStrictEqual([pick.decide({ ...base, seen: 'claude-sonnet-5-5' }).cheap, pick.decide({ ...base, seen: 'claude-sonnet-5-5' }).auto], [false, '']);
  assert.strictEqual(pick.decide({ ...base, pick: 'claude-opus-5-5' }).cheap, true); // 选的模型是强模型基准，轻活照样降
  assert.strictEqual(pick.decide({ ...base, cheap: 'claude-haiku-5-5' }).model, 'claude-haiku-5-5');
});

test('上下文大小 = 输入 + 缓存读 + 缓存写', () => {
  assert.strictEqual(pick.ctxOf({ input_tokens: 10, cache_read_input_tokens: 2000, cache_creation_input_tokens: 300, output_tokens: 99 }), 2310);
  assert.strictEqual(pick.ctxOf(null), 0);
});

// ------------------------------------------------------------ 对话模块接线（假的 claude 进程）
function harness(cfg = {}, quota, hooks = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-pick-'));
  fs.mkdirSync(path.join(dir, 'flow'), { recursive: true });
  const home = fs.realpathSync(dir);
  const runs = [], records = [];
  let accounts;
  if (quota) {
    fs.mkdirSync(path.join(home, '.claude-b'));
    accounts = require('../flow-acct-cost.js')({ file: path.join(dir, 'flow', 'acct-cost.json'),
      listClaude: async () => Object.keys(quota).map((slot) => ({ slot, loggedIn: true })),
      usage: async (slot) => ({ data: { five_hour: { utilization: 100 - quota[slot] }, seven_day: { utilization: 10 } } }), beat() {} });
  }
  const spawn = (bin, args, { env }) => {
    const p = new EventEmitter(); p.stdout = new EventEmitter(); p.stderr = new EventEmitter(); p.kill = () => {};
    const i = args.indexOf('--model');
    runs.push({ env, args, text: args[1], model: i >= 0 ? args[i + 1] : '', p });
    return p;
  };
  const chat = require('../flow-chat.js')({ HOME: home, CONF_DIR: dir, NAME_RE: /^[\w-]+$/, spawn, bin: 'claude', getCfg: () => cfg, accounts, ...hooks,
    usage: { record: (r) => records.push(r), addTokens: require('../flow-usage.js').addTokens } });
  const post = async (body, source) => (await chat.handle('/flow/chat', 'POST', new URLSearchParams(), async () => body, source))[1];
  const get = async (id) => (await chat.handle('/flow/chat', 'GET', new URLSearchParams({ id }), null))[1];
  // 让第 n 个假进程按 events 输出后退出
  const reply = (n, events, code = 0) => {
    for (const e of events) runs[n].p.stdout.emit('data', Buffer.from(JSON.stringify(e) + '\n'));
    runs[n].p.emit('exit', code);
  };
  const ok = (model, ctx = 1000) => [{ type: 'system', subtype: 'init', model, session_id: 's1' },
    { type: 'assistant', message: { content: [{ type: 'text', text: '好' }], usage: { input_tokens: ctx } } }, { type: 'result', session_id: 's1', result: '好' }];
  return { chat, runs, records, post, get, reply, ok };
}

test('主控用量按模型累计缓存读、写和普通输入，分叉另算', async () => {
  const h = harness();
  const c = await h.post({ action: 'send', text: '看看仓库' });
  const events = h.ok('opus');
  Object.assign(events.at(-1), {
    usage: { input_tokens: 28, cache_read_input_tokens: 60, cache_creation_input_tokens: 12, output_tokens: 500 },
    modelUsage: {
      opus: { inputTokens: 18, cacheReadInputTokens: 50, cacheCreationInputTokens: 12 },
      sonnet: { inputTokens: 10, cacheReadInputTokens: 10, cacheCreationInputTokens: 0 },
    },
  });
  h.reply(0, events);
  const r = h.records[0];
  assert.deepStrictEqual([r.channel, r.inputTotal, r.cacheRead, r.cacheHitRate], ['chat', 100, 60, 0.6]);
  assert.deepStrictEqual(r.byModel.opus, { inputTotal: 80, cacheRead: 50, cacheHitRate: 50 / 80 });
  assert.deepStrictEqual(r.byModel.sonnet, { inputTotal: 20, cacheRead: 10, cacheHitRate: 0.5 });
  assert.deepStrictEqual(r.tok, { in: 28, cached: 60, out: 500 });
  await h.post({ action: 'send', id: c.id, text: '再查一遍' });
  h.reply(1, [{ type: 'result', session_id: 's1', result: '已查', usage: { input_tokens: 20, output_tokens: 900 } }]);
  assert.strictEqual(h.records[1].cacheHitRate, 0);
  const d = await h.get(c.id);
  assert.strictEqual(d.cache.cacheHitRate, 60 / 120);
  assert.deepStrictEqual(d.cache.byModel.opus, { inputTotal: 100, cacheRead: 50, cacheHitRate: 0.5 });
  assert.strictEqual(r.byModel.opus.inputTotal, 80);
  const fork = await h.post({ action: 'fork', id: c.id, n: d.msgs.at(-1).n }, 'console');
  assert.ok(fork.id, fork.error);
  assert.strictEqual((await h.get(fork.id)).cache, undefined);
  assert.strictEqual((await h.get(c.id)).cache.inputTotal, 120);
});

test('新对话的轻活用便宜模型；下一轮重活明确换回强模型', async () => {
  const h = harness();
  const c = await h.post({ action: 'send', text: '跑完了吗' });
  assert.strictEqual(h.runs[0].model, CHEAP);
  h.reply(0, h.ok(CHEAP));
  await h.post({ action: 'send', id: c.id, text: '派给 codex 改首页' });
  assert.strictEqual(h.runs[1].model, 'default'); // 降过档就不能靠续会话的默认值
  h.reply(1, h.ok('claude-opus-5-5'));
  const d = await h.get(c.id);
  const said = d.msgs.filter((m) => m.role === 'assistant');
  assert.match(said[0].why, /轻活/);
  assert.ok(said[1].why);
  assert.deepStrictEqual(h.records.map((r) => r.auto), ['cheap', 'strong']);
  assert.deepStrictEqual([h.chat.pickStats().n, h.chat.pickStats().cheap], [2, 1]);
});

test('对话详情带上下文用量（回环第 6 批 C4）：已用取最近一轮主会话，窗口 Claude 默认 20 万、带 [1m] 的 100 万', async () => {
  const h = harness();
  const c = await h.post({ action: 'send', text: '派给 codex 改首页', model: 'claude-opus-5-5' });
  h.reply(0, h.ok('claude-opus-5-5', 54321));
  let d = await h.get(c.id);
  assert.strictEqual(d.ctx, 54321); assert.strictEqual(d.ctxMax, 200000);
  await h.post({ action: 'send', id: c.id, text: '再派给 codex 改首页', model: 'claude-opus-5-5[1m]' });
  h.reply(1, h.ok('claude-opus-5-5[1m]', 300000));
  d = await h.get(c.id);
  assert.strictEqual(d.ctx, 300000); assert.strictEqual(d.ctxMax, 1000000);
});

test('没降过档的对话照旧不传 --model；长对话不换', async () => {
  const h = harness();
  const c = await h.post({ action: 'send', text: '帮我看看这个仓库' });
  assert.strictEqual(h.runs[0].model, '');
  h.reply(0, h.ok('claude-opus-5-5', 120000));
  await h.post({ action: 'send', id: c.id, text: '跑完了吗' });
  assert.strictEqual(h.runs[1].model, '');
});

test('固定用强模型和总开关都能关掉降档', async () => {
  const h = harness();
  await h.post({ action: 'send', text: '跑完了吗', fixed: true });
  assert.strictEqual(h.runs[0].model, '');
  const off = harness({ chatAuto: false });
  await off.post({ action: 'send', text: '跑完了吗' });
  assert.strictEqual(off.runs[0].model, '');
});

const QUOTA = [{ type: 'result', is_error: true, result: 'API Error: rate limit reached', session_id: 's1' }];

test('便宜模型撞额度、还没调工具：换强模型重发一次，只重发一次', async () => {
  const rows = [], h = harness({}, null, { ledger: { chat: r => rows.push(r) } });
  const c = await h.post({ action: 'send', text: '批准 mx0hm87lt5w9' });
  const metered = QUOTA.map(r => ({ ...r, usage: { input_tokens: 10 }, total_cost_usd: 0.2 }));
  h.reply(0, metered, 1);
  assert.equal(rows.length, 0);
  assert.strictEqual(h.runs.length, 2);
  assert.match(h.runs[1].text, /^批准 mx0hm87lt5w9\n\n【本轮状态】北京时间 \d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
  assert.strictEqual(h.runs[1].model, 'default');
  h.reply(1, metered, 1);
  assert.deepEqual(rows.map(r => [r.cost, r.tok.in, r.result]), [[0.4, 20, 'failed']]);
  assert.strictEqual(h.runs.length, 2);
  const d = await h.get(c.id);
  assert.strictEqual(d.msgs.filter((m) => m.role === 'user').length, 1); // 用户的话不重复
  assert.strictEqual(d.running, false);
});

test('调过工具后撞额度：不自动重发', async () => {
  const h = harness();
  await h.post({ action: 'send', text: '批准 mx0hm87lt5w9' });
  h.reply(0, [{ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'mcp__flow__control', input: { action: 'approve', id: 'mx0hm87lt5w9' } }] } }, ...QUOTA], 1);
  assert.strictEqual(h.runs.length, 1);
});

test('心跳：一周 ≥ 10 轮一次没降档才报', () => {
  const { judge } = require('../flow-beat.js');
  const run = (chatPick) => judge({}, { startedAt: Date.now(), chatPick }).filter((x) => x.id === 'chat-pick');
  assert.strictEqual(run({ n: 9, cheap: 0, why: {} }).length, 0);
  assert.strictEqual(run({ n: 20, cheap: 1, why: {} }).length, 0);
  assert.match(run({ n: 10, cheap: 0, why: { 对话长了: 8, 判断不了: 2 } })[0].why, /对话长了 8/);
});

test('Claude 自动选新号，手动指定照用；续聊只在当前号放不下时接手', async () => {
  const quota = { default: 10, b: 82 }, cfg = {};
  const h = harness(cfg, quota);
  const auto = await h.post({ action: 'send', text: '自动挑' });
  assert.equal(auto.slot, 'b'); assert.match(h.runs[0].env.CLAUDE_CONFIG_DIR, /\.claude-b$/);
  h.reply(0, h.ok('opus')); await new Promise(setImmediate);
  const manual = await h.post({ action: 'send', slot: 'default', fixed: true, text: '手选默认' });
  assert.equal(manual.slot, 'default');
  h.reply(1, h.ok('opus')); await new Promise(setImmediate);
  const send = (text) => h.post({ action: 'send', id: manual.id, text });
  assert.equal((await send('够用就续聊')).id, manual.id); assert.ok(h.runs[2].args.includes('--resume'));
  h.reply(2, h.ok('opus')); await new Promise(setImmediate);
  quota.default = 1; cfg.chatAutoSwitch = false;
  assert.equal((await send('关了开关')).id, manual.id);
  h.reply(3, h.ok('opus')); await new Promise(setImmediate);
  cfg.chatAutoSwitch = true;
  const next = await send('这条原话要交给新号');
  assert.notEqual(next.id, manual.id); assert.equal(next.slot, 'b'); assert.equal(next.fixed, true);
  assert.ok(!h.runs[4].args.includes('--resume'));
  assert.match(h.runs[4].text, /^【接手】[\s\S]*已经派过的单不要重派[\s\S]*关了开关[\s\S]*\n\n用户本轮消息：\n这条原话要交给新号\n\n【本轮状态】/);
  // 记进新对话的和改前一样是「节选 + 原话」：首轮失败重发、再次接手都靠这条带上文
  const kept = (await h.get(next.id)).msgs.filter(m => m.role === 'user').map(m => m.text);
  assert.equal(kept.length, 1);
  assert.match(kept[0], /^【接手】[\s\S]*\n\n用户本轮消息：\n这条原话要交给新号$/);
  assert.match((await h.get(manual.id)).msgs.at(-1).text, /自动接手到 b/);
  assert.ok((await h.get(next.id)).msgs.some((m) => m.role === 'sys' && /接手到账号 b/.test(m.text)));
  h.reply(4, h.ok('opus'));
});

test('已排队的两条在上一轮结束后检查额度，接手后按顺序各发一次', async () => {
  const quota = { default: 90, b: 20 }, h = harness({}, quota);
  const c = await h.post({ action: 'send', text: '第一条' });
  await h.post({ action: 'send', id: c.id, text: '第二条' });
  await h.post({ action: 'send', id: c.id, text: '第三条' });
  quota.default = 0; quota.b = 100; h.reply(0, h.ok('opus')); await new Promise(setImmediate);
  const next = (await h.get(c.id)).autoNext;
  assert.ok(next); assert.match(h.runs[1].text, /^【接手】[\s\S]*第一条[\s\S]*\n\n用户本轮消息：\n第二条\n\n【本轮状态】[\s\S]*另有 1 条消息待发送$/);
  assert.doesNotMatch(h.runs[1].text, /第三条/);
  assert.deepEqual((await h.get(next)).queue, ['第三条']);
  h.reply(1, h.ok('opus')); await new Promise(setImmediate);
  assert.match(h.runs[2].text, /^第三条\n\n【本轮状态】北京时间 [\d: -]+；本轮额度：5 小时剩 \d+%[^\n]*$/);
  h.reply(2, h.ok('opus')); await new Promise(setImmediate);
  assert.equal(h.runs.length, 3);
});

test('手机连发两句，主控逐轮通知正文位置，敏感值在事件落盘前遮蔽', async () => {
  const replies = [];
  const secret = 'synthetic-test-secret';
  const h = harness({}, null, { onReply: (c, m) => replies.push([c.id, m.n, m.text]), redact: s => s.split(secret).join('***') });
  const c = await h.post({ action: 'send', text: '第一单' }, 'feishu');
  await h.post({ action: 'send', id: c.id, text: '第二单' }, 'feishu');
  h.reply(0, [{ type: 'assistant', message: { content: [{ type: 'text', text: '第一部分' }, { type: 'text', text: '第一条结果 ' + secret }] } }]);
  h.reply(1, [{ type: 'result', result: '第二条结果' }]);
  const got = await h.get(c.id);
  assert.deepStrictEqual(replies.map(([id, n, text]) => [id, got.msgs.find(m => m.n === n).text, text]), [
    [c.id, '第一部分', '第一部分'], [c.id, '第一条结果 ***', '第一条结果 ***'], [c.id, '第二条结果', '第二条结果'],
  ]);
  assert.ok(!JSON.stringify(got).includes(secret));
});

test('手机主控登录失败时，账号状态记录也只收到脱敏错误', async () => {
  const errors = [], secret = 'synthetic-secret';
  const h = harness({}, null, { auth: { mark: (_tool, _slot, msg) => errors.push(msg) }, redact: s => s.replaceAll(secret, '***') });
  const c = await h.post({ action: 'send', text: '派一单' }, 'feishu');
  h.runs[0].p.stderr.emit('data', Buffer.from('login failed: ' + secret));
  h.reply(0, [{ type: 'result', is_error: true, result: 'login failed: ' + secret }], 1);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /login failed/);
  assert.ok(!JSON.stringify([errors, await h.get(c.id)]).includes(secret));
});

test('飞书主控只使用派单和查询桥，排队续聊和换号继承同一限制', async () => {
  const h = harness({}, { default: 98, b: 55 });
  const c = await h.post({ action: 'send', text: '查项目' }, 'feishu');
  await h.post({ action: 'send', id: c.id, text: '接着做' }, 'feishu');
  h.reply(0, h.ok('opus')); await new Promise(setImmediate);
  h.reply(1, h.ok('opus')); await new Promise(setImmediate);
  await h.post({ action: 'handoff', id: c.id, slot: 'b' }, 'feishu');
  for (const { args } of h.runs) {
    assert.ok(args.includes('--strict-mcp-config'));
    assert.equal(args[args.indexOf('--tools') + 1], '');
    const bridge = JSON.parse(args[args.indexOf('--mcp-config') + 1]).mcpServers;
    assert.deepEqual(Object.keys(bridge), ['flow']);
    assert.ok(bridge.flow.args.includes('--feishu'));
  }
  assert.equal(h.runs.length, 3);
  h.reply(2, h.ok('opus'));
});

test('飞书 DECIDE 包含拍板类词，普通查写分析整理仍可分流', () => {
  for (const word of ['拍板', '审一下', '批准', '拒绝', '合并', '部署', '发布', '方案', '计划', '评估']) assert.ok(pick.DECIDE.test(word), word);
  for (const word of ['查询', '写文档', '排查原因', '修改', '分析', '整理']) assert.ok(!pick.DECIDE.test(word), word);
});

test('飞书队列和轻活升档保留本轮原话；额度失败只通知一次回退', async () => {
  const replies = [], h = harness({}, null, { onReply: (c, m) => replies.push(m) });
  const c = await h.post({ action: 'send', text: '先查文件' }, 'feishu');
  const text = '额度还剩多少';
  await h.post({ action: 'send', id: c.id, text, messageKey: 'second' }, 'feishu');
  h.reply(0, h.ok('opus'));
  assert.equal(h.runs[1].model, CHEAP);
  const error = require('./fixtures/errors.json').chatModel[0];
  const failed = [{ type: 'result', is_error: true, result: error }];
  h.reply(1, failed, 1);
  assert.equal(replies.filter(m => m.fallback).length, 0);
  h.reply(2, failed, 1);
  assert.deepEqual(replies.filter(m => m.fallback).map(m => m.fallback), [{ text, key: 'second' }]);
  assert.equal(h.runs.length, 3);
});

test('只有飞书本轮失败才回退，查询后撞限额仍转，已经派过单则保留原结果', async () => {
  for (const [source, tool, error, expect] of [
    ['feishu', 'jobs', 'rate limit exceeded', true], ['feishu', '', '账号冷却中', true],
    ['feishu', 'dispatch', 'usage credits', false], ['feishu', '', '认证错误', false], ['client', '', 'usage credits', false],
  ]) {
    const replies = [], h = harness({}, null, { onReply: (c, m) => replies.push(m) });
    await h.post({ action: 'send', text: '读取文件', messageKey: 'this-turn' }, source);
    const events = tool ? [{ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'mcp__flow__' + tool }] } }] : [];
    h.reply(0, [...events, { type: 'result', is_error: true, errors: [error] }], 1);
    assert.equal(replies.filter(m => m.fallback).length, Number(expect));
  }
});

test('排队消息启动时账号冷却，每条原话各通知一次回退，后面的消息继续处理', async () => {
  let cooled = false;
  const replies = [], accounts = { select: async () => cooled ? { reason: '额度冷却中' } : { slot: 'default' }, finish: async () => {} };
  const h = harness({}, null, { accounts, onReply: (c, m) => { if (m.fallback) replies.push(m.fallback); } });
  const c = await h.post({ action: 'send', text: '第一条' }, 'feishu');
  for (const text of ['第二条', '第三条']) await h.post({ action: 'send', id: c.id, text, messageKey: text }, 'feishu');
  cooled = true; h.reply(0, h.ok('opus')); await new Promise(setImmediate);
  assert.deepEqual(replies, ['第二条', '第三条'].map(text => ({ key: text, text })));
  assert.deepEqual((await h.get(c.id)).queue, []);
});

test('每轮对话把实际用量、退出结果和飞书入口交给账本', async () => {
  const rows = [], h = harness({}, null, { ledger: { chat: r => rows.push(r) } });
  const c = await h.post({ action: 'send', text: '合成消息' }, 'feishu');
  h.reply(0, [{ type: 'result', total_cost_usd: 0.5, usage: { input_tokens: 9, output_tokens: 2 }, result: '合成正文' }]);
  await h.post({ action: 'send', id: c.id, text: '第二轮' }, 'feishu');
  h.reply(1, [{ type: 'result', is_error: true, result: '失败正文' }], 1);
  assert.deepEqual(rows.map(r => [r.phone, r.cost, r.result]), [[true, 0.5, 'completed'], [true, null, 'failed']]);
  assert.deepEqual(rows[0].tok, { in: 9, out: 2, cached: 0 });
  assert.doesNotMatch(JSON.stringify(rows), /正文|合成消息/);
});

test('对话路由覆盖旧正则并记本轮账；显式 level、固定模型和关闭开关跳过判档，选过的模型照样判', async () => {
  const rows = [], calls = [], cfg = {};
  const h = harness(cfg, null, { ledger: { chat: r => rows.push(r) }, size: async b => {
    calls.push(b);
    return { level: 'light', cls: 'read|chat|查|demo', why: '只需查询' };
  } });
  for (const [fields, model] of [[{}, CHEAP], [{ model: 'opus' }, CHEAP], [{ level: 'heavy' }, ''], [{ fixed: true }, '']]) {
    await h.post({ action: 'send', text: '帮我处理一下这个', ...fields });
    const i = h.runs.length - 1;
    assert.equal(h.runs[i].model, model);
    h.reply(i, h.ok(model));
  }
  cfg.autoOpt = { router: false };
  await h.post({ action: 'send', text: '帮我处理一下这个' });
  assert.equal(h.runs[4].model, ''); h.reply(4, h.ok('opus'));
  assert.equal(calls.length, 2);
  assert.deepEqual(rows.map(r => r.routed), [true, true, false, false, false]);
  assert.deepEqual([rows[0].level, rows[0].cls], ['light', 'read|chat|查|demo']);
});

test('关键词已能判的（要拍板 / 明显轻活）不调便宜模型，省掉等待', async () => {
  const calls = [];
  const h = harness({}, null, { ledger: { chat() {} }, size: async b => { calls.push(b); return { level: 'light', cls: 'read|chat|查|demo', why: '只需查询' }; } });
  await h.post({ action: 'send', text: '分析变化' });
  assert.equal(h.runs[0].model, '');
  assert.equal(calls.length, 0);
});

test('对话在判档后才应用学习；固定、指定级别和模型、关学习都跳过，实际轮次记账', async () => {
  const rows = [], guesses = [], cfg = {};
  const h = harness(cfg, null, { ledger: { chat: r => rows.push(r) }, learn: async guess => {
    guesses.push(guess); return { level: 'light', why: '8 次一次过的小改', trial: 123 };
  }, size: async () => ({ level: 'mid', cls: 'read|chat|查|demo', why: '常规任务' }) });
  for (const options of [{}, { model: 'chosen' }, { level: 'heavy' }, { fixed: true }]) {
    await h.post({ action: 'send', text: '帮我处理一下这个', ...options });
    const i = h.runs.length - 1; h.reply(i, h.ok(h.runs[i].model));
  }
  cfg.autoOpt = { learn: false };
  await h.post({ action: 'send', text: '帮我处理一下这个' }); h.reply(4, h.ok('opus'));
  assert.equal(guesses.length, 1); assert.equal(guesses[0].level, 'mid');
  assert.deepEqual(h.runs.map(r => r.model), [CHEAP, 'chosen', '', '', '']);
  assert.deepEqual(rows.map(r => r.learned), [true, false, false, false, false]);
  assert.equal(rows[0].trial, 123); assert.equal(rows[0].level, 'light');
});

test('同一轮原话手动换更强模型重发，修正上一轮学习结果时只传类别和标识', async () => {
  const resends = [];
  const h = harness({}, null, { ledger: { chat() {}, strongerResend: c => resends.push(c) } });
  const c = await h.post({ action: 'send', text: '解释这个算法', model: 'haiku', fixed: true });
  h.reply(0, h.ok('haiku'));
  await h.post({ action: 'send', id: c.id, text: '解释这个算法', model: 'opus', fixed: true });
  assert.equal(resends.length, 1); assert.equal(resends[0].model, 'haiku');
  assert.ok(!JSON.stringify(resends).includes('解释这个算法'));
  h.reply(1, h.ok('opus'));
});
