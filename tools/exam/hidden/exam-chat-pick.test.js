'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const CHEAP = 'claude-sonnet-5-5', ID = 'mx0hm87lt5w9';
const pick = () => require('../../../remote/flow-chat-pick.js');

test('进展、指定单、晨报、额度和 jobs 才算轻活', () => {
  const { classify } = pick();
  for (const text of ['进展怎么样了', '等我批准的有哪些', '批准 ' + ID + '、mx0jp39mlphz',
    '帮我拒绝任务 ' + ID + '。', '看下晨报', '额度还剩多少']) assert.equal(classify(text).light, true, text);
  assert.equal(classify('列出所有单', 'jobs').light, true);
});

test('轻活字眼不能掩盖有条件批准、派单和审查', () => {
  const { classify } = pick();
  for (const text of ['进展怎么样，没问题就批准', '等批准的都批准掉', '批准那单', '看看进度，然后合并',
    '额度不够了换个执行者派', '审一下 ' + ID, '为什么进度慢', '看晨报顺便改首页']) {
    assert.equal(classify(text).light, false, text);
  }
});

test('长消息、接手、图片、点名和不明确的回复都用强模型', () => {
  const { classify } = pick();
  for (const text of ['@codex 状态', '截图 /tmp/a.png 进展', '【接手】看看进度', '好的', '继续', '跑一下测试',
    '进展' + '啊'.repeat(59)]) assert.equal(classify(text).light, false, text);
  assert.equal(classify('进展' + '啊'.repeat(58)).light, true);
});

test('短对话门槛算输入与两种缓存，不算输出', () => {
  const { ctxOf } = pick();
  assert.equal(ctxOf({ input_tokens: 10, cache_read_input_tokens: 2000, cache_creation_input_tokens: 300, output_tokens: 99 }), 2310);
  assert.equal(ctxOf(null), 0);
});

test('五万上下文含边界，未知用强模型，可指定短对话阈值', () => {
  const { decide } = pick(), base = { auto: true, text: '跑完了吗', isNew: false };
  const at = decide({ ...base, ctx: 50000 });
  assert.deepEqual([at.cheap, at.model, at.auto], [true, CHEAP, 'cheap']);
  for (const ctx of [undefined, 0, 50001]) {
    const d = decide({ ...base, ctx });
    assert.deepEqual([d.cheap, d.model, d.auto], [false, '', 'strong']);
    assert.match(d.why, /对话长了/);
  }
  assert.equal(decide({ ...base, short: 90000, ctx: 90000 }).cheap, true);
});

test('关开关、固定或基准不贵就不降，选 Opus 仍可降', () => {
  const { decide } = pick(), base = { text: '看下晨报', auto: true, isNew: true };
  for (const props of [{ auto: false }, { fixed: true }, { pick: 'claude-haiku-5-5' }, { seen: CHEAP }]) {
    const d = decide({ ...base, ...props });
    assert.deepEqual([d.cheap, d.auto, d.model], [false, '', '']);
  }
  const d = decide({ ...base, pick: 'claude-opus-5-5', cheap: 'claude-haiku-5-5' });
  assert.deepEqual([d.cheap, d.model, d.auto], [true, 'claude-haiku-5-5', 'cheap']);
});

// 不启动 CLI。用原来的 spawn 注入点把流式事件逐行交给对话模块。
function harness(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'exam-chat-')));
  fs.mkdirSync(path.join(dir, 'flow'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  // 退出后后台写通知会与临时目录清理竞跑。只截住通知，不碰会话存盘和记账。
  const append = fs.appendFile;
  t.mock.method(fs, 'appendFile', (file, ...args) => file === path.join(dir, 'events.jsonl')
    ? args.at(-1)(null) : append(file, ...args));
  const runs = [], records = [];
  function spawn(bin, args) {
    const p = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill() {} });
    const i = args.indexOf('--model');
    runs.push({ p, model: i < 0 ? '' : args[i + 1] });
    return p;
  }
  const chat = require('../../../remote/flow-chat.js')({ HOME: dir, CONF_DIR: dir, NAME_RE: /^[\w-]+$/, bin: 'claude', spawn,
    getCfg: () => ({}), usage: { record: r => records.push(r), addTokens: acc => acc } });
  const send = async (text, id) => (await chat.handle('/flow/chat', 'POST', new URLSearchParams(), async () => ({ action: 'send', text, id })))[1];
  const detail = async id => (await chat.handle('/flow/chat', 'GET', new URLSearchParams({ id }), null))[1];
  function finish(events, code = 0) {
    const { p } = runs.at(-1);
    for (const e of events) p.stdout.emit('data', Buffer.from(JSON.stringify(e) + '\n'));
    p.emit('exit', code);
  }
  return { send, detail, finish, runs, records, chat };
}
const limit = { type: 'result', is_error: true, result: 'API Error: rate limit reached', session_id: 's1' };
const ok = model => [{ type: 'system', subtype: 'init', model, session_id: 's1' },
  { type: 'assistant', message: { content: [{ type: 'text', text: '好' }], usage: { input_tokens: 1000 } } },
  { type: 'result', session_id: 's1', result: '好' }];

test('真实对话先降后升，显式恢复默认模型并按轮记账', async t => {
  const h = harness(t), { id } = await h.send('跑完了吗');
  assert.equal(h.runs[0].model, CHEAP);
  h.finish(ok(CHEAP));
  await h.send('派给 codex 改首页', id);
  assert.equal(h.runs[1].model, 'default');
  h.finish(ok('claude-opus-5-5'));
  const said = (await h.detail(id)).msgs.filter(m => m.role === 'assistant');
  assert.match(said[0].why, /轻活/);
  assert.ok(said[1].why);
  assert.deepEqual(h.records.map(r => r.auto), ['cheap', 'strong']);
  const stats = h.chat.pickStats();
  assert.deepEqual([stats.n, stats.cheap], [2, 1]);
});

test('便宜模型限流仅重发一次且不重复记用户消息', async t => {
  const h = harness(t), { id } = await h.send('批准 ' + ID);
  h.finish([limit], 1);
  assert.deepEqual(h.runs.map(r => r.model), [CHEAP, 'default']);
  h.finish([limit], 1);
  assert.equal(h.runs.length, 2);
  const d = await h.detail(id);
  assert.equal(d.msgs.filter(m => m.role === 'user').length, 1);
  assert.equal(d.running, false);
});

test('执行过工具再限流不能重发', async t => {
  const h = harness(t);
  await h.send('批准 ' + ID);
  assert.equal(h.runs[0].model, CHEAP);
  h.finish([{ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'mcp__flow__control',
    input: { action: 'approve', id: ID } }] } }, limit], 1);
  assert.equal(h.runs.length, 1);
});

test('对话模型不可用与普通错误分开识别', () => {
  const { CHAT_MODEL_RE } = require('../../../remote/flow-classify.js');
  for (const msg of [limit.result, 'switch to another model', 'usage credits']) assert.ok(CHAT_MODEL_RE.test(msg));
  assert.ok(!CHAT_MODEL_RE.test('目录不存在：/home/dev/x'));
});

test('心跳只在一周至少十轮全未降档时报告', () => {
  const { judge } = require('../../../remote/flow-beat.js'), now = Date.UTC(2026, 11, 1);
  const find = (n, cheap) => judge({}, { now, startedAt: now, chatPick: { n, cheap, why: { 对话长了: 8, 判断不了: 2 } } })
    .find(x => x.id === 'chat-pick');
  assert.equal(find(9, 0), undefined);
  assert.equal(find(20, 1), undefined);
  assert.match(find(10, 0).why, /对话长了 8/);
});

test('对话选模不改变登录错误和普通错误的分类', () => {
  const { classify } = require('../../../remote/flow-classify.js');
  assert.equal(classify('Error: 401 Unauthorized', { executor: 'grok' }), 'auth');
  assert.equal(classify('TypeError: bad argument', { executor: 'codex' }), '');
});
test('对话心跳保留原有的重试逾期提示', () => {
  const { judge } = require('../../../remote/flow-beat.js'), now = Date.UTC(2026, 11, 1);
  const list = judge({}, { now, startedAt: now, jobs: [{ id: 'j1', retryAt: now - 11 * 60000 }] });
  assert.ok(list.some(x => x.id === 'retry' && x.why.includes('j1')));
});
