'use strict';
// local/node-events.js：本机节点进度事件缓冲有界、截断不切开代理对、批次过得了 node-proto.checkEvents
const test = require('node:test');
const assert = require('node:assert/strict');
const { createEventQueue, clipEvent, clipHead, clipTail } = require('../../local/node-events.js');
const proto = require('../node-proto.js');

const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const key = { id: 'j1', attempt: 1 };
const check = (items) => proto.checkEvents({ v: 1, ...key, items });

test('截断不切开代理对：留头 / 留尾两种都不出现落单的半个字符', () => {
  const s = '中😀'.repeat(1000); // 每个 😀 占两个 UTF-16 单元
  for (let max = 5; max < 40; max++) {
    const h = clipHead(s, max), t = clipTail(s, max);
    assert.ok(h.length <= max && t.length <= max, `max=${max}`);
    assert.ok(!lone.test(h), `头部截断 max=${max}`);
    assert.ok(!lone.test(t), `尾部截断 max=${max}`);
    assert.ok(h.endsWith('…') && t.startsWith('…'));
  }
  assert.equal(clipHead('短', 10), '短');
  assert.equal(clipTail('\uDE00后半', 10), '后半', '上游 slice 留下的落单低位也去掉');
});

test('日志 / 回答按协议上限截断，过得了 checkEvents', () => {
  const log = clipEvent({ kind: 'log', text: '日'.repeat(5000), at: 1 });
  const answer = clipEvent({ kind: 'answer', text: 'x'.repeat(30000) + '结尾', at: 1 });
  assert.equal(log.text.length, proto.EVENT_TEXT_MAX.log);
  assert.ok(answer.text.endsWith('结尾'), '回答留最新的结尾');
  assert.doesNotThrow(() => check([log, answer]));
  const status = { kind: 'status', status: 'running', at: 1 };
  assert.equal(clipEvent(status), status);
});

test('缓冲有界：满了丢日志 / 回答 / 用量并计数，状态不丢；发出时补一句略去几条', () => {
  const q = createEventQueue({ maxItems: 3, now: () => 7 });
  for (let i = 0; i < 5; i++) q.push({ kind: 'log', text: 'l' + i, at: i });
  assert.equal(q.length, 3);
  assert.equal(q.dropped, 2);
  assert.equal(q.push({ kind: 'answer', text: 'a', at: 9 }), false);
  assert.equal(q.push({ kind: 'status', status: 'verifying', at: 9 }), true, '状态不丢');
  assert.equal(q.push({ kind: 'sid', sid: 's', at: 9 }), true, '会话号不丢');
  const items = q.batch();
  assert.equal(q.dropped, 0);
  assert.deepEqual(items.map((e) => e.kind), ['log', 'log', 'log', 'status', 'sid', 'log']);
  assert.match(items.at(-1).text, /略去 3 条/);
  assert.doesNotThrow(() => check(items));
  q.ack(items.length);
  assert.equal(q.length, 0);
  assert.equal(q.bytes, 0);
});

test('字节上限：大回答攒多了也不涨内存', () => {
  const q = createEventQueue({ maxBytes: 100 << 10 });
  for (let i = 0; i < 50; i++) q.push({ kind: 'answer', text: '答'.repeat(20000), at: i });
  assert.ok(q.bytes <= 100 << 10);
  assert.ok(q.dropped > 40);
});

test('分批：每批过得了协议的条数 / 字节上限，ack 后余下的接着发', () => {
  const q = createEventQueue({ maxItems: 10000, maxBytes: 64 << 20 });
  for (let i = 0; i < 450; i++) q.push({ kind: 'log', text: 'x'.repeat(10) + i, at: i });
  for (let i = 0; i < 30; i++) q.push({ kind: 'answer', text: '答'.repeat(20000), at: i });
  let sent = 0, batches = 0;
  while (q.length) {
    const items = q.batch();
    assert.ok(items.length >= 1);
    assert.doesNotThrow(() => check(items), `第 ${batches + 1} 批`);
    q.ack(items.length); sent += items.length; batches++;
  }
  assert.equal(sent, 480);
  assert.ok(batches >= 4);
  assert.equal(q.bytes, 0);
});

test('clear 清空计数', () => {
  const q = createEventQueue({ maxItems: 1 });
  q.push({ kind: 'log', text: 'a', at: 1 }); q.push({ kind: 'log', text: 'b', at: 1 });
  q.clear();
  assert.equal(q.length, 0); assert.equal(q.dropped, 0); assert.equal(q.bytes, 0);
  assert.deepEqual(q.batch(), []);
});

test('最近一步（act）：队尾还没发出去的 act 换成新的，不攒一堆；已取走在发的那条不动；过得了 checkEvents', () => {
  const q = createEventQueue();
  const a = (step, tools) => ({ kind: 'act', act: { step, kind: 'run', tools, stepAgo: 0, quietMs: 0, alive: true }, at: 1 });
  q.push({ kind: 'log', text: 'x', at: 1 });
  q.push(a('跑 npm test', 1)); q.push(a('读 a.js', 2)); q.push(a('改 a.js', 3));
  assert.equal(q.length, 2);
  const batch = q.batch();
  assert.deepEqual(batch.map((e) => e.act?.step), [undefined, '改 a.js']);
  check(batch);
  q.push(a('跑 lint', 4)); // 上一批还没 ack：新的另排一条
  assert.equal(q.length, 3);
  q.ack(batch.length);
  assert.deepEqual(q.batch().map((e) => e.act.step), ['跑 lint']);
  assert.throws(() => check([{ kind: 'act', act: { step: 'x', secret: 'y' }, at: 1 }]), /act/);
  assert.throws(() => check([{ kind: 'act', act: { step: 'x', tools: -1 }, at: 1 }]), /act/);
  check([{ kind: 'act', act: { quietMs: 5, alive: false, blind: true }, at: 1 }]);
});
