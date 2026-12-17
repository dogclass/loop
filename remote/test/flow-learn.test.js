'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const learner = require('../flow-learn.js');
const ledger = require('../flow-ledger.js');
const DAY = 864e5, start = Date.UTC(2026, 10, 20);
function fixture(t) {
  const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-learn-'));
  t.after(() => fs.promises.rm(DIR, { recursive: true, force: true }));
  let at = start, seq = 0;
  const cfg = {}, beats = [], cls = 'write|job|改|demo', modelAt = lv => ({ light: 'mini', mid: 'standard', heavy: 'pro' })[lv];
  const open = () => learner({ DIR, history: l.history, enabled: () => cfg.autoOpt?.learn !== false, now: () => at, beat: (...args) => beats.push(args) });
  const l = ledger({ DIR, price: () => 1, getCfg: () => cfg, beat: (...args) => beats.push(args), now: () => at, observe: r => learn.observe(r) });
  let learn = open();
  function row(level, extra = {}) {
    const j = { id: 'j' + ++seq, model: modelAt(level), pick: { cls, level }, createdAt: at - 10000, startedAt: at - 10000, endedAt: at,
      mode: 'write', status: 'applied', round: 1, tok: { in: 50, out: 5 }, files: [{ add: 2, del: 1 }], ...extra };
    l.job(j, 'a'); return j;
  }
  const adjust = fields => learn.adjust({ cls, level: 'mid', modelAt, prompt: '补测试', ...fields });
  return { DIR, cls, l, cfg, beats, adjust, row, modelAt, clock: t => { at = t; }, restart: () => { learn = open(); }, learn: () => learn };
}
test('近 30 天按类别、档位、模型去重，满足 8 条及低档中位数才降；审查、发布部署、敏感目录、重做永不降', async t => {
  const f = fixture(t);
  f.clock(start - 31 * DAY); f.row('mid'); f.clock(start);
  for (let i = 0; i < 7; i++) f.row('mid');
  f.row('mid', { model: 'different' }); f.row('mid', { pick: { cls: 'other', level: 'mid' } });
  const same = f.row('light'); f.l.job(same, 'a');
  assert.equal(await f.adjust(), null);
  f.row('mid', { files: [{ add: 9, del: 5 }] });
  for (const opts of [{ prompt: '审查改动' }, { prompt: '部署服务' }, { prompt: '发布应用' }, { sensitive: true }, { redo: true }]) assert.equal(await f.adjust(opts), null);
  const down = await f.adjust();
  assert.deepEqual([down.level, down.trial], ['light', start]);
  assert.equal(f.learn().list()[0].n, 8);
  assert.match(down.why, /7 单一次通过/);
  f.restart();
  for (const opts of [{ prompt: '审查' }, { sensitive: true }, { redo: true }]) assert.equal(await f.adjust(opts), null);
  assert.equal((await f.adjust()).level, 'light');
  assert.equal(await f.adjust({ modelAt: () => 'other' }), null);
  f.cfg.autoOpt = { learn: false }; assert.equal(await f.adjust(), null);
});
test('降档后前五条有两条吃力立即回升；迟到打回按单去重，锁 14 天，恢复默认及清空后重新积累', async t => {
  const f = fixture(t);
  f.row('light'); for (let i = 0; i < 8; i++) f.row('mid');
  const { trial } = await f.adjust(); f.clock(start + 1000);
  const run = extra => f.row('light', { learnTrial: trial, opt: ['learn'], ...extra });
  run({}); const revised = run({}); run({ round: 2 }); run({});
  f.restart(); assert.equal((await f.adjust()).level, 'light');
  f.l.struggle(revised); f.l.struggle(revised);
  const recovery = f.learn().list()[0];
  assert.equal(recovery.target, 'mid'); assert.equal(recovery.n, 4); assert.equal(recovery.lockUntil, start + 1000 + 14 * DAY);
  run({ status: 'failed' }); f.clock(start + DAY);
  for (let i = 0; i < 8; i++) f.row('mid', { status: 'failed' });
  f.clock(recovery.lockUntil - 1); assert.equal(await f.adjust(), null);
  f.clock(recovery.lockUntil); assert.equal((await f.adjust()).level, 'heavy');
  f.learn().reset(f.cls); f.restart(); assert.equal(await f.adjust(), null);
  assert.deepEqual(f.learn().list(), []);
  f.clock(recovery.lockUntil + 1); for (let i = 0; i < 8; i++) f.row('mid', { status: 'failed' });
  assert.equal((await f.adjust()).level, 'heavy');
  f.learn().reset('all'); assert.deepEqual(f.learn().list(), []); assert.equal(await f.adjust(), null);
});
test('每类 7 天最多一次，近 50 条，上限 500 类；用量缺测、文件坏或写失败时沿用原档', async t => {
  const f = fixture(t);
  for (let i = 0; i < 60; i++) f.row('mid', { status: 'failed' });
  assert.equal((await f.adjust()).level, 'heavy'); assert.equal(f.learn().list()[0].n, 50);
  f.clock(start + DAY);
  for (let i = 0; i < 8; i++) f.row('heavy');
  f.row('mid');
  f.clock(start + 7 * DAY - 1); assert.equal((await f.adjust()).level, 'heavy');
  f.clock(start + 7 * DAY); assert.equal((await f.adjust()).monitorOnly, true);
  const file = path.join(f.DIR, 'learn.json');
  const s = JSON.parse(fs.readFileSync(file));
  s.classes = Array.from({ length: 500 }, (_, i) => ({ ...s.classes[0], cls: 'c' + i }));
  fs.writeFileSync(file, JSON.stringify(s)); await f.adjust();
  assert.equal(f.learn().list().length, 500); assert.ok(!f.learn().list().some(c => c.cls === 'c0'));
  fs.writeFileSync(file, 'broken');
  assert.equal(await f.adjust(), null); assert.equal(f.beats.at(-1)[0], false);
  fs.rmSync(file); fs.mkdirSync(file); assert.equal(await f.adjust(), null);
  const g = fixture(t);
  for (let i = 0; i < 8; i++) g.row('mid');
  assert.equal(await g.adjust(), null);
  g.row('light', { tok: null }); assert.equal(await g.adjust(), null);
});
test('吃力信号和大材小用比例边界；低档中位数须同时满足改动量、token 和耗时', async t => {
  const f = fixture(t);
  f.row('light');
  for (const extra of [{ status: 'failed' }, { round: 2 }, { review: { verdict: '不通过' } }, { verifyResult: { code: 1 } },
    { status: 'rejected' }, { struggled: true }, {}, {}, {}, {}]) f.row('mid', extra);
  assert.match((await f.adjust()).why, /10 单中 6 单吃力/);
  const g = fixture(t);
  g.row('light'); for (let i = 0; i < 5; i++) g.row('mid');
  for (const extra of [{ tok: { in: 51, out: 5 } }, { startedAt: start - 11000 }, { files: [{ add: 4, del: 0 }] }, { status: 'failed' }]) g.row('mid', extra);
  assert.equal(await g.adjust(), null); g.row('mid'); assert.equal((await g.adjust()).level, 'light');
});

test('降档后第五条出现第二次返工就回升，第六条不混入前五条', async t => {
  for (const fifthHard of [true, false]) {
    const f = fixture(t);
    f.row('light'); for (let i = 0; i < 8; i++) f.row('mid');
    const { trial } = await f.adjust(); f.clock(start + 2);
    for (let i = 1; i <= 6; i++) f.row('light', { learnTrial: trial, round: i === 2 || i === 5 && fifthHard || i === 6 ? 2 : 1 });
    const state = f.learn().list()[0];
    assert.equal(state.target, fifthHard ? 'mid' : 'light');
    if (fifthHard) assert.equal(state.n, 5);
  }
});

test('学习按账本的最后模型取样，换走的派单模型凑不够八单', async t => {
  const f = fixture(t);
  for (let i = 0; i < 7; i++) f.row('mid', { status: 'failed' });
  const tok = { in: 0, out: 0, cache: 0 };
  f.row('mid', { modelReq: 'standard', model: '备用', status: 'failed', segs: [
    { model: 'standard', round: 1, why: 'start', tok }, { model: '备用', round: 1, why: 'unavailable', tok }] });
  assert.equal((await f.l.history(f.cls, start)).at(-1).model, '备用');
  assert.equal(await f.adjust(), null);
  f.row('mid', { status: 'failed' });
  assert.equal((await f.adjust()).level, 'heavy');
});
