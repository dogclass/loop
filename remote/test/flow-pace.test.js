'use strict';
// N1 ③ 进度说人话：排在第几个、等上一步、同时处理几个、预计还要多久
const { test } = require('node:test');
const assert = require('node:assert/strict');
const pace = require('../flow-pace.js');

const NOW = 1_800_000_000_000, MIN = 60_000;
const job = (id, status, extra = {}) => ({ id, status, node: 'pc', project: 'video', createdAt: NOW - 60 * MIN, ...extra });
const finished = (id, mins) => job(id, 'done', { startedAt: NOW - 200 * MIN, endedAt: NOW - 100 * MIN, execMs: mins * MIN });

test('排队：这台电脑忙就说排第几个；有历史用时再说大约多久轮到；不忙就说马上开跑', () => {
  const run = [job('r1', 'running', { startedAt: NOW - MIN }), job('r2', 'running', { startedAt: NOW - MIN })];
  const q1 = job('q1', 'queued', { createdAt: NOW - 3 * MIN }), q2 = job('q2', 'queued', { createdAt: NOW - 2 * MIN });
  assert.equal(pace.text(q2, [...run, q1, q2], NOW), '这台电脑忙（正在做 2 单），排在第 2 个');
  const hist = [finished('h1', 6), finished('h2', 6), finished('h3', 8)];
  assert.equal(pace.text(q2, [...run, q1, q2, ...hist], NOW), '这台电脑忙（正在做 2 单），排在第 2 个，大约 6 分钟后轮到');
  assert.equal(pace.text(q1, [q1], NOW), '马上开跑');
  assert.equal(pace.text(job('v', 'queued', { node: 'vps' }), [...run, job('v', 'queued', { node: 'vps' })], NOW), '马上开跑', '别的电脑忙不算');
  assert.equal(pace.text(job('h', 'queued', { holdUntil: NOW + MIN }), run, NOW), '');
});

test('等上一步：数还没做完（或等批准）的上游；都好了不说', () => {
  const ups = [job('u1', 'running'), job('u2', 'awaiting'), job('u3', 'done')];
  const down = job('d', 'queued', { waitingPick: {}, waitFor: ['u1', 'u2', 'u3'] });
  assert.equal(pace.text(down, [...ups, down], NOW), '等上一步的 2 单做完（或等你批准）再开跑');
  assert.equal(pace.text({ ...down, waitFor: ['u3'] }, [...ups, down], NOW), '');
});

test('在跑：同一文件夹同时几个、预计还要多久；样本不够不报时间，超时说比平时慢', () => {
  const a = job('a', 'running', { startedAt: NOW - 2 * MIN }), b = job('b', 'running', { startedAt: NOW - MIN }), c = job('c', 'running', { project: 'code', startedAt: NOW });
  const hist = [finished('h1', 6), finished('h2', 6)];
  assert.equal(pace.text(a, [a, b, c, ...hist], NOW), '正在同时处理 2 个，预计还要 4 分钟');
  assert.equal(pace.text(c, [a, b, c, ...hist], NOW), '');
  assert.equal(pace.text(a, [a, b, finished('h1', 6)], NOW), '正在同时处理 2 个');
  assert.equal(pace.text(job('s', 'running', { startedAt: NOW - 30 * MIN, upd: NOW - 2 * MIN }), hist, NOW), '比平时慢，还在做');
  assert.equal(pace.text(job('x', 'failed'), hist, NOW), '');
  assert.equal(pace.minutes(90 * MIN), '1.5 小时');
  assert.equal(pace.minutes(20000), '不到 1 分钟');
});

test('在跑但十分钟没新动静（执行者起的命令卡在等输入）：照实说，并给出路；有动静或有新进度就不说（N2 ⑦ 走查）', () => {
  const hist = [finished('h1', 6), finished('h2', 6)];
  const stuck = job('k', 'running', { startedAt: NOW - 15 * MIN, upd: NOW - 13 * MIN });
  assert.equal(pace.text(stuck, [stuck, ...hist], NOW), '已经 13 分钟没有新动静：可能在跑很长的命令，也可能卡住了，不想等可以取消后换一个 AI 重做');
  const two = job('k2', 'running', { startedAt: NOW - 15 * MIN, upd: NOW - 11 * MIN });
  assert.match(pace.text(stuck, [stuck, two], NOW), /^正在同时处理 2 个，已经 13 分钟没有新动静/);
  assert.equal(pace.text({ ...stuck, upd: NOW - 9 * MIN }, [stuck, ...hist], NOW), '比平时慢，还在做');
  assert.equal(pace.text({ ...stuck, status: 'verifying' }, hist, NOW), '比平时慢，还在做', '验收自己有超时，不报');
});
test('排队：前面的单刚派还没开跑（没有在跑的）时不说「忙（正在做 0 单）」', () => {
  const a = job('a', 'queued', { createdAt: NOW - 2 * MIN }), b = job('b', 'queued', { createdAt: NOW - MIN });
  assert.equal(pace.text(b, [a, b], NOW), '前面还有 1 单，排在第 2 个，马上轮到');
  assert.equal(pace.text(a, [a, b], NOW), '马上开跑');
});

// 执行者进度卡：有最近一步摘要（j.act）时分清「活着、只是这一步久」和「进程也不动了」
test('活着 vs 卡住：进程还在就说「仍在运行 · 最近活动 N 分钟前」，CPU 也不动了才说可能卡住', () => {
  const run = (act) => job('a', 'running', { executor: 'codex', startedAt: NOW - 30 * MIN, upd: NOW - 30 * MIN, act });
  assert.equal(pace.text(run({ step: '读 a.js', at: NOW - MIN, seen: NOW - MIN, alive: NOW - 10e3 }), [], NOW), '', '刚有动静：照常');
  assert.equal(pace.text(run({ step: '跑 npm test', at: NOW - 5 * MIN, seen: NOW - 5 * MIN, alive: NOW - 10e3 }), [], NOW), '仍在运行 · 最近活动 5 分钟前');
  assert.equal(pace.text(run({ step: '跑 npm test', at: NOW - 14 * MIN, seen: NOW - 14 * MIN, alive: NOW - 10e3, busy: true }), [], NOW),
    '仍在运行 · 最近活动 14 分钟前（进程在忙，可能在跑很久的命令）', '十几分钟没新的一步但进程在忙：不说卡住');
  assert.equal(pace.text(run({ step: '跑 npm test', at: NOW - 14 * MIN, seen: NOW - 14 * MIN, alive: NOW - 10e3, busy: false }), [], NOW),
    '已经 14 分钟没有新动静，进程也没在用 CPU：可能卡住了，不想等可以取消后换一个 AI 重做');
  assert.equal(pace.text(run({ step: 'x', at: NOW - 14 * MIN, seen: NOW - 14 * MIN, alive: NOW - 8 * MIN }), [], NOW),
    '已经 14 分钟没有新动静：可能在跑很长的命令，也可能卡住了，不想等可以取消后换一个 AI 重做', '执行那边也好久没报「进程还在」');
  // 有新输出（seen）就算有动静，即使最近一步还是那条
  assert.equal(pace.text(run({ step: '跑 npm test', at: NOW - 14 * MIN, seen: NOW - 30e3, alive: NOW - 10e3 }), [], NOW), '');
  // 没有 act 的旧节点：照旧按 upd 判断
  assert.match(pace.text(job('o', 'running', { startedAt: NOW - 15 * MIN, upd: NOW - 13 * MIN }), [], NOW), /^已经 13 分钟没有新动静/);
});
test('反重力看不到过程（-p 不吐过程、transcript 也没读到）：明说跑完才一次性交回；进程也不动了才说卡住', () => {
  const agy = (act) => job('g', 'running', { executor: 'agy', startedAt: NOW - 17 * MIN, upd: NOW - 17 * MIN, act });
  assert.equal(pace.text(agy({ blind: true, seen: NOW - 17 * MIN, alive: NOW - 20e3 }), [], NOW), '仍在运行 · 反重力跑完才一次性交回结果，中途看不到过程');
  assert.equal(pace.text(agy({ blind: true, seen: NOW - 17 * MIN, alive: NOW - 20e3, busy: true }), [], NOW), '仍在运行 · 反重力跑完才一次性交回结果，中途看不到过程');
  assert.equal(pace.text(agy({ blind: true, seen: NOW - 17 * MIN, alive: NOW - 20e3, busy: false }), [], NOW),
    '已经 17 分钟没有新动静，反重力的进程也没在用 CPU：可能卡住了，不想等可以取消后换一个 AI 重做');
});
