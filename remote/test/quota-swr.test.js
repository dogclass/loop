'use strict';
// 12-15 实测：发 Code 消息 / 派工作流单要等一次强制额度查询（agy 8–11 秒、Codex 3–12 秒），
// 并发的查询各起各的进程，轮末还要再等一次结束测量。这里核对：有不太旧的缓存时挑号不等、后台重查；
// 没缓存才等；同号并发只查一次；结束测量不挡下一单挑号，前一单的结束读数接着当下一单的起点。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const createAi = require('../ai.js');
const makeAccounts = require('../flow-acct-cost.js');

const MIN = 60e3;
const agyOut = (left) => JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [{ name: 'Gemini Models', buckets: [
  { window: 'weekly', remaining_fraction: 0.9, reset_time: new Date(Date.now() + 864e5).toISOString() },
  { window: '5h', remaining_fraction: left, reset_time: new Date(Date.now() + 3600e3).toISOString() }] }] } } });
const tick = () => new Promise((r) => setImmediate(r));
async function until(fn, ms = 3000) {
  const end = performance.now() + ms;
  while (!fn()) { if (performance.now() > end) throw new Error('等不到条件'); await new Promise((r) => setTimeout(r, 5)); }
}
// 已登录的反重力默认号；agy usage 换成可控的假命令：hold 为真时卡住，直到 release()
function fakeAi(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-swr-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const tokenFile = path.join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
  fs.mkdirSync(path.dirname(tokenFile), { recursive: true });
  fs.writeFileSync(tokenFile, JSON.stringify({ token: { refresh_token: 'fixture' } }));
  const s = { calls: 0, hold: false, waiting: [], left: 0.8 };
  s.release = () => { for (const r of s.waiting.splice(0)) r(); };
  s.ai = createAi({ HOME: home, CONF_DIR: path.join(home, 'conf'), NAME_RE: /^[\w-]{1,40}$/, listSlotNames: () => ['default'],
    slotPaths: () => ({ dir: home }), log() {}, beat() {},
    agyUsageCmd: async () => {
      s.calls++;
      const left = s.left;
      if (s.hold) await new Promise((r) => s.waiting.push(r));
      return { out: agyOut(left) };
    } });
  return s;
}
// 看一个 promise 在查询卡住期间能不能出结果（只读文件，不会等到被卡住的查询）
async function settled(p, ms = 500) {
  let done = false;
  p.then(() => { done = true; }, () => { done = true; });
  const end = performance.now() + ms; // Date.now 在测试里被换掉了
  while (!done && performance.now() < end) await new Promise((r) => setTimeout(r, 5));
  return done;
}

test('同号并发查额度只起一次查询：强制刷新和挑号都共用在跑的那次，标 shared', async (t) => {
  const s = fakeAi(t);
  s.hold = true;
  const first = s.ai.quota('agy', 'default', false);
  const forced = s.ai.quota('agy', 'default', true);
  const pick = s.ai.quota('agy', 'default', true, true, { includePlan: false });
  await until(() => s.calls === 1);
  await tick();
  assert.equal(s.calls, 1, '只跑了一次 agy usage');
  s.release();
  const [a, b, c] = await Promise.all([first, forced, pick]);
  assert.equal(a.shared, undefined);
  assert.equal(b.shared, true);
  assert.equal(c.shared, true);
  assert.equal(b.at, a.at, '共用的读数时刻就是那次查询开始的时刻');
  assert.equal(c.data.five_hour.percent, 20);
  // 查完以后再来：走正常缓存，不再共用
  const again = await s.ai.quota('agy', 'default', true);
  assert.equal(again.cached, true);
  assert.equal(s.calls, 1);
});

test('挑号可用 5 分钟内的旧缓存：先返回不等查询，后台只重查一次；太旧或没有缓存就当场等', async (t) => {
  const s = fakeAi(t), stale = 5 * MIN, base = Date.now();
  await s.ai.quota('agy', 'default', true, true, { includePlan: false, stale });
  assert.equal(s.calls, 1, '没缓存：当场查');
  const now = t.mock.method(Date, 'now', () => base + 2 * MIN);
  s.hold = true; s.left = 0.5;
  const q = s.ai.quota('agy', 'default', true, true, { includePlan: false, stale });
  assert.ok(await settled(q), '有 2 分钟前的读数：不等查询');
  const r = await q;
  assert.equal(r.cached, true);
  assert.equal(r.data.five_hour.percent, 20, '先用旧读数');
  await until(() => s.calls === 2);
  // 后台重查还在跑：再来的挑号照样用旧缓存，不再另起；不带 stale 的调用共用后台那次
  assert.equal((await s.ai.quota('agy', 'default', true, true, { includePlan: false, stale })).cached, true);
  const plain = s.ai.quota('agy', 'default', true, true, { includePlan: false });
  assert.equal(await settled(plain), false, '不接受旧缓存的调用要等查询');
  assert.equal(s.calls, 2);
  s.release();
  assert.equal((await plain).shared, true);
  assert.equal((await plain).data.five_hour.percent, 50);
  // 后台那次已写回缓存
  assert.equal((await s.ai.quota('agy', 'default', false)).data.five_hour.percent, 50);
  // 6 分钟后：缓存太旧，挑号也要当场等
  now.mock.mockImplementation(() => base + 8 * MIN);
  const old = s.ai.quota('agy', 'default', true, true, { includePlan: false, stale });
  assert.equal(await settled(old), false);
  await until(() => s.waiting.length === 1);
  assert.equal(s.calls, 3);
  s.release();
  assert.notEqual((await old).cached, true);
});

test('挑号：有不太旧的缓存不等查询、后台刷新；没有缓存才等', async (t) => {
  const s = fakeAi(t), base = Date.now();
  const acct = makeAccounts({ file: '', getAi: () => s.ai, beat() {} });
  s.hold = true;
  const job = { executor: 'agy', mode: 'write' };
  const first = acct.select(job, { claim: true });
  assert.equal(await settled(first), false, '没缓存：挑号等查询');
  await until(() => s.calls === 1);
  s.release();
  assert.equal((await first).slot, 'default');
  await acct.finish(job, false);
  t.mock.method(Date, 'now', () => base + 2 * MIN);
  const next = { executor: 'agy', mode: 'write' };
  const second = acct.select(next, { claim: true });
  assert.ok(await settled(second), '有 2 分钟前的读数：挑号不等');
  assert.equal((await second).slot, 'default');
  await until(() => s.calls === 2);
  assert.equal(s.waiting.length, 1, '后台在重查');
  s.release();
  await acct.finish(next, false);
});

test('结束测量不挡同号下一单：名额立刻让出，前一单的结束读数当下一单的起点，两单都记样本', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-handoff-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'acct-cost.json'), reset = Date.now() + 3600e3;
  let used = 10, n = 0, hold = false;
  const waiting = [], reads = [];
  const ai = { list: async () => ({ accounts: [{ slot: 'a', loggedIn: true }] }),
    quota: async (tool, slot, force, importDefault, opts) => {
      reads.push({ force, stale: opts.stale });
      const at = Date.now() * 10 + (++n); // 每次读数的时刻都不同
      if (hold) await new Promise((r) => waiting.push(r));
      return { at, data: { five_hour: { percent: used, resetsAt: reset }, weekly: null } };
    } };
  const acct = makeAccounts({ file, getAi: () => ai, beat() {} });
  const job = () => ({ executor: 'codex', pick: { level: 'heavy' }, mode: 'write' });
  const a = job(), b = job();
  await acct.select(a, { claim: true });
  assert.equal(reads[0].force, true); assert.equal(reads[0].stale, 5 * MIN, '挑号带上可接受的缓存年龄');
  used = 20; hold = true;
  const fa = acct.finish(a);
  assert.equal(acct.inUse('codex', 'a'), '', '结算还没回来，名额已经让出');
  await until(() => waiting.length === 1);
  hold = false;
  const pb = acct.select(b, { claim: true });
  assert.ok(await settled(pb), '同号下一单挑号不等前一单的结束测量');
  assert.equal((await pb).slot, 'a');
  for (const r of waiting.splice(0)) r(); // 前一单的结束读数回来了（20）
  assert.deepEqual(await fa, { five: 10 });
  used = 25;
  assert.deepEqual(await acct.finish(b), { five: 5 }, '下一单从前一单的结束读数量起');
  assert.deepEqual(Object.values(JSON.parse(fs.readFileSync(file)))[0], [{ five: 10 }, { five: 5 }]);
  // 还在跑（没结束）的同号单照旧：两边都不学
  const c = job(), d = job();
  await acct.select(c, { claim: true }); await acct.select(d, { claim: true });
  used = 30; assert.equal(await acct.finish(c), null); assert.equal(await acct.finish(d), null);
});

test('人在等的会话（Code 会话 / 主控对话）用半小时内的读数挑号不等，普通派单过了 5 分钟照旧等', async (t) => {
  const s = fakeAi(t), base = Date.now();
  const acct = makeAccounts({ file: '', getAi: () => s.ai, beat() {} });
  const first = { executor: 'agy', mode: 'write' };
  await acct.select(first, { claim: true });
  await acct.finish(first, false);
  assert.equal(s.calls, 1);
  t.mock.method(Date, 'now', () => base + 20 * MIN);
  s.hold = true;
  const chat = { executor: 'agy', role: 'master' };
  const quick = acct.select(chat, { claim: true, stale: makeAccounts.INTERACTIVE_STALE_MS });
  assert.ok(await settled(quick), '20 分钟前的读数：会话挑号不等');
  assert.equal((await quick).slot, 'default');
  await until(() => s.calls === 2);
  assert.equal(s.waiting.length, 1, '后台在重查');
  await acct.finish(chat, false);
  // 后台那次还卡着：普通派单不接受 20 分钟前的读数，要等这次查询
  const job = { executor: 'agy', mode: 'write' };
  const slow = acct.select(job, { claim: true });
  assert.equal(await settled(slow), false, '普通派单：读数太旧要等');
  s.release();
  assert.equal((await slow).slot, 'default');
  await acct.finish(job, false);
});
