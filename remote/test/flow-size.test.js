'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeSizer } = require('../flow-size.js');
const makePicker = require('../flow-model.js');

function fixture(opts = {}) {
  const cfg = {}, calls = [], beats = [];
  const b = { prompt: '检查改动', mode: 'read', executor: 'codex', cwd: '/home/user/demo' };
  const answer = async (text, signal, job) => {
    calls.push({ text, signal });
    return JSON.stringify({ level: job.prompt.includes('重构') ? 'heavy' : 'light', action: '查', why: '只需核对' });
  };
  const size = makeSizer({ haiku: answer, free: answer, hasHaiku: () => true, isSensitive: cwd => picker.isSensitive(cwd),
    beat: (...args) => beats.push(args), ...opts });
  const picker = makePicker({ getCfg: () => cfg, size, models: async () => ({ list: [
    { id: 'mini', desc: 'lightweight' }, { id: 'pro', desc: 'most capable' }, { id: 'image', desc: 'visual' },
  ] }) });
  return { b, calls, beats, cfg, pick: (extra, options) => picker.pick({ ...b, ...extra }, options) };
}
test('Haiku 每单一次，输入按字节封顶，便宜模型返回轻、重档并记类别和理由', async () => {
  const f = fixture({ free: assert.fail });
  for (const [prompt, level, model] of [['检查' + '问'.repeat(5000), 'light', 'mini'], ['重构', 'heavy', 'pro']]) {
    const r = await f.pick({ prompt });
    assert.deepEqual([r.level, r.model, r.cls, r.routed], [level, model, 'read|job|查|demo', true]);
    assert.match(r.why, /只需核对/);
  }
  assert.equal(f.calls.length, 2);
  assert.ok(f.calls.every(c => Buffer.byteLength(c.text) <= 1500 && !c.text.endsWith('�')));
});
test('未配置 Haiku 走免费网关；敏感目录的子目录绝不送免费网关', async () => {
  const f = fixture({ hasHaiku: () => false, haiku: assert.fail });
  assert.equal((await f.pick({})).routed, true);
  f.cfg.autoModel = { sensitive: ['private'] };
  assert.equal((await f.pick({ cwd: '/home/user/private/subdir' })).routed, undefined);
  assert.equal(f.calls.length, 1);
});
test('超时中止调用、错误输出走原判档，已经发过请求不再调免费网关', async () => {
  let aborted = false;
  const f = fixture({ timeout: 10, haiku: (_, signal) => new Promise(() => signal.addEventListener('abort', () => { aborted = true; })), free: assert.fail });
  const fallback = await f.pick({ mode: 'write' });
  assert.equal(fallback.level, 'mid'); assert.ok(!fallback.routed && aborted);
  assert.equal(f.beats.at(-1)[0], false);
  for (const bad of ['oops', '{"level":"bad"}']) {
    const g = fixture({ haiku: async () => bad, free: assert.fail });
    assert.equal((await g.pick({})).level, 'light');
    assert.equal(g.beats.at(-1)[0], false);
  }
});
test('有 DeepSeek 先用 DeepSeek；它失败再试 Haiku；都失败时心跳写明各家原因，且不落到免费网关', async () => {
  const used = [];
  const ok = name => async (text, signal, job) => { used.push(name); return JSON.stringify({ level: 'light', action: '查', why: name + ' 判的' }); };
  const f = fixture({ hasPaid: () => true, paid: ok('ds'), haiku: ok('haiku'), free: assert.fail });
  assert.match((await f.pick({})).why, /ds 判的/);
  assert.deepEqual(used, ['ds']);
  assert.deepEqual(f.beats.at(-1), [true, '已判档（DeepSeek）']);

  used.length = 0;
  const g = fixture({ hasPaid: () => true, paid: async () => { used.push('ds'); throw Error('HTTP 402（余额不足）'); }, haiku: ok('haiku'), free: assert.fail });
  assert.match((await g.pick({})).why, /haiku 判的/);
  assert.deepEqual(used, ['ds', 'haiku']);

  const h = fixture({ timeout: 10, hasPaid: () => true, paid: () => new Promise(() => {}), haiku: async () => 'oops', free: assert.fail });
  assert.equal((await h.pick({ mode: 'write' })).routed, undefined);
  const [okFlag, note] = h.beats.at(-1);
  assert.equal(okFlag, false);
  assert.match(note, /DeepSeek：超时/); assert.match(note, /Haiku：回的不是 JSON/);

  const none = fixture({ hasHaiku: () => false, haiku: assert.fail, free: null });
  assert.equal((await none.pick({})).routed, undefined);
  assert.match(none.beats.at(-1)[1], /没有可用的判档模型/);
});
test('手选模型或档位不调用判档器，重做升档和看图也尊重手选档位，关闭路由恢复原判断', async () => {
  const f = fixture();
  assert.equal((await f.pick({ model: 'manual' })).model, 'manual');
  const r = await f.pick({ level: 'light', prompt: '截图' }, { parent: { model: 'mini', pick: { auto: true, level: 'mid' } }, cap: '打回' });
  assert.equal(r.level, 'light');
  f.cfg.autoOpt = { router: false };
  assert.equal((await f.pick({ prompt: '重构' })).level, 'light');
  assert.equal(f.calls.length, 0);
});
