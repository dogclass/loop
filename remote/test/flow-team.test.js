'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { build } = require('../flow-team.js');

const H = 3600e3, NOW = 100 * H;
const job = (id, over = {}) => ({ id, title: '单 ' + id, executor: 'codex', from: 'claude', mode: 'write', status: 'done',
  createdAt: NOW - 5 * H, startedAt: NOW - 5 * H + 60e3, endedAt: NOW - 4 * H, ...over });
const ticket = (id, over = {}) => ({ id, title: '需求 ' + id, status: 'doing', createdAt: NOW - 6 * H, updatedAt: NOW - 3 * H,
  assignee: { kind: 'executor', who: 'opencode' }, parent: '', blocks: [], cost: { tokens: 0, amount: 0 }, runs: [],
  comments: [{ type: 'status', by: 'agent', t: NOW - 6 * H + 1000, from: 'triage', status: 'doing', text: 'triage → todo → doing，指派给 opencode' }], ...over });

test('派单：时间线按派单 / 开工 / 结束走，结束状态说人话；验收过了执行机报一声', () => {
  const r = build({ jobs: [job('mxa', { status: 'awaiting', verifyOk: true })], now: NOW, since: NOW - 24 * H });
  assert.equal(r.items.length, 1);
  assert.deepEqual(r.items[0].timeline.map((p) => p.s), ['todo', 'run', 'wait']);
  assert.deepEqual(r.events.map((e) => [e.kind, e.from, e.to]), [['assign', 'lead', 'codex'], ['sys', 'worker', ''], ['report', 'codex', 'lead']]);
  assert.match(r.events.at(-1).text, /等批准/);
});

test('合入的单：结束时等批准，合入时才算完成；只读审查算预审', () => {
  const r = build({ jobs: [job('mxa', { status: 'applied', appliedAt: NOW - 3 * H }), job('mxb', { mode: 'read', title: '预审 · 看一眼' })], now: NOW, since: NOW - 24 * H });
  const a = r.items.find((i) => i.id === 'mxa');
  assert.deepEqual(a.timeline.map((p) => p.s), ['todo', 'run', 'wait', 'done']);
  assert.ok(r.events.some((e) => e.kind === 'sys' && /已合入/.test(e.text)));
  assert.equal(r.events.find((e) => e.item === 'mxb' && e.from === 'codex').kind, 'review');
});

test('通讯带原话：指派带任务原文、汇报带回复，中间来回的话（验收打回 / 打回意见）按时间插进去；终审按角色认', () => {
  const long = '第一行\n' + '很长的说明'.repeat(80);
  const a = job('mxa', { prompt: long, answer: '改好了。\n' + '细节'.repeat(200), status: 'rejected',
    msgs: [{ t: NOW - 4.5 * H, kind: 'dm', from: 'sys', to: 'codex', text: '验收没过，打回重做（第 2 轮）：\nnpm test 退出码 1' },
      { t: NOW - 4.2 * H, kind: 'dm', from: 'me', to: 'codex', text: '打回：' + '别动接口'.repeat(60) }, { t: 'bad', text: 'x' }] });
  const fin = job('mxf', { mode: 'read', role: 'review', reviewOf: 'mxa', finalOf: 'mxa', title: '终审 · 单 mxa', verdict: '不通过', answer: '结论：不通过，少了测试' });
  const r = build({ jobs: [a, fin], now: NOW, since: NOW - 24 * H });
  const ev = r.events.filter((e) => e.item === 'mxa');
  assert.deepEqual(ev.map((e) => [e.kind, e.from, e.to]), [['assign', 'lead', 'codex'], ['dm', 'sys', 'codex'], ['dm', 'me', 'codex'], ['report', 'codex', 'lead']]);
  assert.ok(ev[0].body.startsWith('第一行\n') && Array.from(ev[0].body).length <= 600);
  assert.equal(ev[1].body, undefined); // 短的不用展开
  assert.ok(ev[2].body.startsWith('打回：'));
  assert.match(ev[3].text, /^交单，后来被拒 · 改好了。/);
  assert.ok(ev[3].body.startsWith('改好了。\n'));
  assert.ok(r.events.every((e) => Array.from(e.text).length <= 160));
  assert.equal(r.items.find((i) => i.id === 'mxf').role, 'review');
  const f = r.events.find((e) => e.item === 'mxf' && e.from === 'codex');
  assert.equal(f.kind, 'review'); assert.match(f.text, /^终审：不通过 · 结论/);
});

test('复查意见：原话留头留尾去掉 ``` 行；没做成的展开看错误全文；每条消息有固定 k；只读复查也算审查', () => {
  const out = Array.from({ length: 200 }, (_, i) => 'ok ' + i).join('\n') + '\nFAIL 断言不相等';
  const a = job('mxa', { msgs: [{ t: NOW - 4.5 * H, kind: 'sys', from: 'sys', to: 'codex', text: '验收没过，打回重做（第 2 轮）：\n验收命令 `npm test` 没通过（退出码 1），输出最后部分：\n```\n' + out + '\n```\n请修好，让它通过。' }] });
  const b = job('mxb', { status: 'failed', error: '错'.repeat(300) + '真正的原因', answer: '我改了 a.js' });
  const c = job('mxc', { mode: 'read', title: '只读复查：看下 a.js' });
  const r = build({ jobs: [a, b, c], now: NOW, since: NOW - 24 * H });
  const m = r.events.find((e) => e.k === 'mxa:m' + (NOW - 4.5 * H));
  assert.match(m.body, /^验收没过/); assert.match(m.body, /FAIL 断言不相等/); assert.doesNotMatch(m.body, /```/);
  const f = r.events.find((e) => e.k === 'mxb:r');
  assert.match(f.text, /^没做成/); assert.match(f.body, /真正的原因[\s\S]*它最后说：我改了 a\.js/);
  assert.equal(r.events.find((e) => e.k === 'mxc:r').kind, 'review');
  assert.equal(new Set(r.events.map((e) => e.k)).size, r.events.filter((e) => e.k).length);
});

test('还在跑的单：时间线停在执行；在执行机上的记下节点', () => {
  const r = build({ jobs: [job('mxa', { status: 'running', endedAt: undefined, node: 'flow-worker-01' })], now: NOW, since: NOW - 24 * H });
  const tl = r.items[0].timeline;
  assert.equal(tl.at(-1).s, 'run');
  assert.equal(tl.at(-1).node, 'flow-worker-01');
  assert.deepEqual(r.nodes, ['flow-worker-01']);
});

test('挂在看板单上的派单折进看板单；看板状态从评论里的状态变化来', () => {
  const t = ticket('BD-1', { status: 'done', comments: [
    { type: 'status', by: 'agent', t: NOW - 6 * H + 1000, from: 'triage', status: 'doing', text: 'triage → todo → doing，指派给 opencode' },
    { type: 'comment', by: 'person', t: NOW - 5 * H, text: '顺便看看空行' },
    { type: 'progress', by: 'system', t: NOW - 4 * H, text: 'mxa done' },
    { type: 'status', by: 'person', t: NOW - 3 * H, from: 'doing', status: 'done', text: 'doing → done' }] });
  const r = build({ tickets: [t], jobs: [job('mxa', { ticket: 'BD-1', executor: 'opencode' })], now: NOW, since: NOW - 24 * H });
  assert.deepEqual(r.items.map((i) => i.id), ['BD-1']);
  assert.deepEqual(r.items[0].timeline.map((p) => p.s), ['todo', 'run', 'done']);
  const kinds = r.events.map((e) => e.kind + ':' + e.item);
  assert.ok(kinds.includes('assign:BD-1') && kinds.includes('dm:BD-1') && kinds.includes('report:BD-1'), kinds.join(' '));
  assert.ok(!r.events.some((e) => e.text === 'mxa done'), '进度评论不重复出现');
  assert.equal(r.events.find((e) => e.kind === 'dm').from, 'me');
});

test('上下游：子单 → 父单、blocks、派单 parent（挂看板的换成看板单号）；窗口外的不连', () => {
  const tickets = [ticket('BD-1'), ticket('BD-2', { parent: 'BD-1' }), ticket('BD-3', { blocks: ['BD-1', 'BD-9'] })];
  const jobs = [job('mxa', { ticket: 'BD-3' }), job('mxb', { parent: 'mxa' }), job('mxc', { parent: 'mx-gone' })];
  const r = build({ tickets, jobs, now: NOW, since: NOW - 24 * H });
  const e = r.edges.map((x) => x.from + '>' + x.to).sort();
  assert.deepEqual(e, ['BD-2>BD-1', 'BD-3>BD-1', 'BD-3>mxb']);
});

test('范围：窗口外已结束的单不要；窗口外还开着的（7 天内）留着；事件只要窗口里的', () => {
  const jobs = [job('old', { createdAt: NOW - 50 * H, startedAt: NOW - 50 * H, endedAt: NOW - 49 * H }),
    job('open', { status: 'queued', createdAt: NOW - 30 * H, startedAt: undefined, endedAt: undefined }),
    job('new')];
  const r = build({ jobs, now: NOW, since: NOW - 24 * H });
  assert.deepEqual(r.items.map((i) => i.id), ['open', 'new']);
  assert.ok(r.events.every((x) => x.t >= NOW - 24 * H));
});

test('队员：常驻 Codex / OpenCode / 反重力，窗口里出现的执行者补上；模型取最近一张', () => {
  const r = build({ jobs: [job('a', { executor: 'claude' }), job('b', { model: 'gpt-x', createdAt: NOW - 2 * H, startedAt: NOW - 2 * H, endedAt: NOW - H })], now: NOW, since: NOW - 24 * H });
  assert.deepEqual(r.crew.map((c) => c.key), ['codex', 'opencode', 'agy', 'claude']);
  assert.equal(r.crew[0].model, 'gpt-x');
});

test('花费：网关金额优先，其次按账本估；文字截断不超过 160 字', () => {
  const r = build({ jobs: [job('a', { gateway: { amount: 0.5 } }), job('b', { error: '长'.repeat(500), status: 'failed' })], costOf: () => 0.1, now: NOW, since: NOW - 24 * H });
  assert.equal(r.items.find((i) => i.id === 'a').cost, 0.5);
  assert.equal(r.items.find((i) => i.id === 'b').cost, 0.1);
  assert.deepEqual(['a', 'b'].map((id) => r.items.find((i) => i.id === id).cny), [0.5, 0], 'D24：网关单的金额是人民币，另记 cny');
  assert.ok(r.events.every((e) => Array.from(e.text).length <= 160));
});

test('复查意见：缺 endedAt 的结束单也有终态和汇报；看板单执行中带执行机；超上限先保还开着的', () => {
  const r = build({ jobs: [job('mxa', { endedAt: undefined, upd: NOW - 4 * H })], now: NOW, since: NOW - 24 * H });
  assert.deepEqual(r.items[0].timeline.map((p) => p.s), ['todo', 'run', 'done']);
  assert.ok(r.events.some((e) => e.kind === 'report' && e.item === 'mxa'));
  const t = build({ tickets: [ticket('BD-1')], jobs: [job('mxb', { ticket: 'BD-1', status: 'running', endedAt: undefined, node: 'flow-worker-01', createdAt: NOW - 6 * H })], now: NOW, since: NOW - 24 * H });
  assert.equal(t.items[0].timeline.at(-1).node, 'flow-worker-01');
  assert.deepEqual(t.nodes, ['flow-worker-01']);
  const many = Array.from({ length: 121 },(_, n) => job('mxd' + n, { createdAt: NOW - 3 * H + n, startedAt: NOW - 3 * H + n, endedAt: NOW - H + n }));
  const old = job('mxopen', { status: 'queued', startedAt: undefined, endedAt: undefined, createdAt: NOW - 30 * H });
  assert.ok(build({ jobs: [old, ...many], now: NOW, since: NOW - 24 * H }).items.some((i) => i.id === 'mxopen'));
});

test('复查意见：执行者在看板上写的评论算它发给主控，不算主控私信', () => {
  const tk = ticket('BD-1', { comments: [...ticket('BD-1').comments, { type: 'comment', by: 'agent', t: NOW - 2 * H, text: '我先看下测试' }] });
  const r = build({ tickets: [tk], jobs: [job('mxb', { ticket: 'BD-1', createdAt: NOW - 5 * H })], now: NOW, since: NOW - 24 * H });
  const dm = r.events.find((e) => e.kind === 'dm');
  assert.deepEqual([dm.from, dm.to], ['codex', 'lead']);
});

test('waitFor 从上游连到下游，派单两端都按看板归并、去重', () => {
  const tickets = [ticket('BD-1'), ticket('BD-2', { waitFor: ['BD-1'] })];
  const jobs = [job('a', { ticket: 'BD-1' }), job('b', { ticket: 'BD-2', waitFor: ['a', 'c'] }),
    job('c', { waitFor: ['a'] }), job('d', { waitFor: ['c', 'gone'] })];
  assert.deepEqual(build({ tickets, jobs, now: NOW }).edges.map(e => e.from + '>' + e.to).sort(),
    ['BD-1>BD-2', 'BD-1>c', 'c>BD-2', 'c>d']);
});

test('通讯验收通过时带上起点失败数', () => {
  const r = build({ jobs:[job('test',{ verifyResult:{code:0,base:{code:1,n:2}} })], now:NOW, since:NOW-24*H });
  assert.ok(r.events.some(e => /验收命令通过.*起点就挂 2 条/.test(e.text)));
});
