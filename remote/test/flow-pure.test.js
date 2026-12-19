'use strict';
const { gitRepo } = require('./helpers/git-fixture.js');
const { testWindow } = require('./fixtures/window.js');
// 工作流里最容易悄悄算错的纯函数：北京时间手算（定时、周起点）、风险判定、预算取整、存盘保留、
// 重启接住半截改动、临时副本清扫、额度速度预测、相关段落挑选、审查意见抠取、机制效果统计。
// 跑法：node --test remote/test/*.test.js   （不引任何依赖；需要本机有 git）
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

test('反重力模型列表：同一模型的几档强度合成一项，不带强度的原样留', () => {
  const { agyModels, AGY_EFFORT } = require('../flow-model.js');
  assert.deepEqual(agyModels(['Fetching available models...', 'gemini-4-neon-high\tGemini 4 Neon (High)', 'gemini-4-neon-low\tGemini 4 Neon (Low)', 'gemini-pro-orchestrator\tOrchestrator (Carbon)']), [
    { id: 'gemini-4-neon', name: 'Gemini 4 Neon', desc: '', efforts: ['high', 'low'] },
    { id: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)', desc: '', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  ]);
  assert.ok(AGY_EFFORT.test('claude-opus-5-5-xhigh'));
});

// 12-08 回环新任务页：Gemini 4 Neon / Carbon 都写着「轻快，省额度」——gemini 这个词里带 mini，被当成了轻量档
test('按名字粗分模型档位：要整个词对上，gemini 里的 mini 不算轻量档', () => {
  const { classifyModel } = require('../flow-model.js');
  const lv = (tool, id) => classifyModel(tool, { id })?.lv;
  assert.equal(lv('agy', 'gemini-4-neon'), 'mid');
  assert.equal(lv('agy', 'gemini-4-carbon'), 'mid');
  assert.equal(lv('agy', 'gemini-3-flash'), 'light');
  assert.equal(lv('agy', 'gemini-3-pro'), 'heavy');
  assert.equal(lv('agy', 'gemini-pro-orchestrator'), undefined, '多代理编排模型不自动用');
  assert.equal(lv('cursor', 'gpt-5.1-codex-mini'), 'light');
  assert.equal(lv('cursor', 'o4mini'), 'light', '数字后面直接跟的也算整个词');
  assert.equal(lv('cursor', 'grok-code-fast-1'), 'light');
  assert.equal(lv('cursor', 'claude-4.5-opus-high-thinking'), 'heavy');
  assert.equal(lv('cursor', 'composer-1'), 'mid');
});

// 12-02 试考：指定 deepseek-v4-pro 的单余额不足后被悄悄换成免费模型，代码发给了免费服务、成绩也记错了名下
test('余额不足换免费模型：指定了模型的单不换，自动挑的照旧换', async () => {
  const picker = require('../flow-model.js')({ models: async () => ({ list: [{ id: 'deepseek/deepseek-v4-pro' }, { id: 'opencode/mini-free' }] }), getCfg: () => ({}) });
  const j = (pick) => ({ executor: 'opencode', model: 'deepseek/deepseek-v4-pro', cwd: '/home/dev/work/exam/a', pick });
  assert.strictEqual(await picker.freeAlt(j({ auto: false, why: '指定模型' })), null);
  assert.deepStrictEqual(await picker.freeAlt(j({ auto: true, level: 'mid' })), { model: 'opencode/mini-free', effort: '' });
  assert.deepStrictEqual(await picker.freeAlt(j(undefined)), { model: 'opencode/mini-free', effort: '' }, '老单没有 pick：照旧可换');
});

// 12-03 三家试考 + 账单：Flash 与 V4 Pro 质量打平，Pro 贵约 7 倍、慢几倍 → Pro 只在指定时用，重活用付费 Flash 而不是免费模型
test('选模型：DeepSeek Pro 只在指定时用，OpenCode 重档优先付费模型', async () => {
  const list = [{ id: 'deepseek/deepseek-v4-pro' }, { id: 'deepseek/deepseek-flash' }, { id: 'opencode/mini-free' }];
  let cfg = {};
  const picker = require('../flow-model.js')({ models: async () => ({ list }), getCfg: () => cfg });
  const pick = (more) => picker.pick({ executor: 'opencode', cwd: '/home/dev/work/a', mode: 'write', prompt: '改', ...more });
  assert.strictEqual((await pick({ level: 'heavy' })).model, 'deepseek/deepseek-flash', '重档：付费 Flash，不用 Pro、不用免费');
  // 12-03 用户定：没指定模型默认付费 Flash，免费的只垫后兜底
  assert.strictEqual((await pick({ level: 'light' })).model, 'deepseek/deepseek-flash', '轻档默认付费 Flash');
  const tiers0 = (await picker.tiers('opencode', '/home/dev/work/a')).T;
  assert.deepStrictEqual(tiers0.mid.map((m) => m.id), ['deepseek/deepseek-flash', 'opencode/mini-free'], '免费模型排在付费后面当备用');
  cfg = { autoModel: { autoFree: true } };
  assert.strictEqual((await pick({ level: 'light' })).model, 'opencode/mini-free', '开 autoFree：轻档免费在前（旧行为）');
  cfg = {};
  const pinned = await pick({ model: 'deepseek/deepseek-v4-pro' });
  assert.deepStrictEqual([pinned.model, pinned.auto], ['deepseek/deepseek-v4-pro', false], '指定了照样用 Pro');
  cfg = { autoModel: { tiers: { opencode: { heavy: 'deepseek/deepseek-v4-pro' } } } };
  assert.strictEqual((await pick({ level: 'heavy' })).model, 'deepseek/deepseek-v4-pro', '档位里明确指定也能用');
  cfg = { autoModel: { manualOnly: [] } };
  assert.strictEqual((await pick({ level: 'heavy' })).model, 'deepseek/deepseek-v4-pro', '清空 manualOnly：Pro 回到重档');
  cfg = { autoModel: { sensitive: ['a'] } };
  const T = (await picker.tiers('opencode', '/home/dev/work/a')).T;
  assert.ok(!T.heavy.some((m) => /-free$/.test(m.id)), '敏感目录重档没有免费模型');
});

test('选模型：一个付费模型都没有时用免费兜底，按成绩换也不从付费换成免费', async () => {
  const freeOnly = require('../flow-model.js')({ models: async () => ({ list: [{ id: 'opencode/mini-free' }] }), getCfg: () => ({}) });
  assert.strictEqual((await freeOnly.pick({ executor: 'opencode', cwd: '/home/dev/work/a', level: 'light' })).model, 'opencode/mini-free');
  const bad = new Map([['opencode|deepseek/deepseek-flash|mid', { n: 10, bad: 8 }]]);
  const list = [{ id: 'deepseek/deepseek-flash' }, { id: 'opencode/mini-free' }];
  const picker = require('../flow-model.js')({ models: async () => ({ list }), getCfg: () => ({}), getStats: async () => bad });
  assert.strictEqual((await picker.pick({ executor: 'opencode', cwd: '/home/dev/work/a', level: 'mid' })).model, 'deepseek/deepseek-flash');
});

// 12-03 验收先行试单：Flash 被审查退回后「升到中档」选成了 *-free（中档里付费的只有 Flash 本身），返工 13 分钟
test('升档：上一单是付费模型时不升到免费模型，没有更强的付费模型就留在原模型', async () => {
  const list = [{ id: 'deepseek/deepseek-v4-pro' }, { id: 'deepseek/deepseek-flash' }, { id: 'opencode/deepseek-v4.1-flash-free' }];
  const picker = require('../flow-model.js')({ models: async () => ({ list }), getCfg: () => ({}) });
  const parent = (model, level) => ({ model, effort: '', pick: { auto: true, level } });
  const up = (p) => picker.pick({ executor: 'opencode', cwd: '/home/dev/work/a', mode: 'write', prompt: '改' }, { cap: '被审查退回', parent: p });
  const r = await up(parent('deepseek/deepseek-flash', 'light'));
  assert.strictEqual(r.model, 'deepseek/deepseek-flash'); assert.match(r.why, /最高档/);
  const withPaid = require('../flow-model.js')({ models: async () => ({ list: [...list, { id: 'qwen/qwen-coder' }] }), getCfg: () => ({}) });
  const r2 = await withPaid.pick({ executor: 'opencode', cwd: '/home/dev/work/a', mode: 'write', prompt: '改' }, { cap: '被审查退回', parent: parent('deepseek/deepseek-flash', 'light') });
  assert.strictEqual(r2.model, 'qwen/qwen-coder', '有别的付费模型照样升');
  const r3 = await up(parent('opencode/deepseek-v4.1-flash-free', 'light'));
  assert.strictEqual(r3.model, 'deepseek/deepseek-flash', '免费的退回照旧升到付费');
});

test('重档 + 审查固定（12-11 用户定 Codex 平常用 gpt-6.3-astra max）：重档 / 升到重档 / 审查单用它，中轻档照旧，用不了退到重档下一个用 max', async () => {
  const E6 = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
  const all = [
    { id: 'gpt-6.3-astra', name: 'GPT-6.3-Astra', desc: 'Our most capable and intuitive model.', efforts: [...E6, 'persistent'] },
    { id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol', desc: 'Fast, go-to model for coding and everyday work.', efforts: E6 },
    { id: 'gpt-6.2-astra', name: 'GPT-6.2-Astra', desc: 'Previous generation model for complex coding and professional work.', efforts: E6 },
    { id: 'gpt-6-luna', name: 'GPT-6-Luna', desc: 'Fast and affordable model for easier tasks.', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  ];
  const cfg = { autoModel: { top: { codex: { model: 'gpt-6.3-astra', effort: 'max' } } } };
  const mk = (list, c = cfg) => require('../flow-model.js')({ models: async () => ({ list }), getCfg: () => c });
  const p = mk(all);
  const job = (x) => ({ executor: 'codex', cwd: '/home/dev/work/a', mode: 'write', prompt: '改', ...x });
  const heavy = await p.pick(job({ level: 'heavy' }));
  assert.deepEqual([heavy.model, heavy.effort, heavy.top], ['gpt-6.3-astra', 'max', true]);
  assert.match(heavy.why, /重档固定用 GPT-6\.3-Astra max/);
  const review = await p.pick(job({ level: 'light', mode: 'read' }), { role: 'review' });
  assert.deepEqual([review.model, review.effort], ['gpt-6.3-astra', 'max'], '审查单不管几档都固定');
  assert.match(review.why, /审查单固定用/);
  const mid = await p.pick(job({ level: 'mid' }));
  assert.deepEqual([mid.model, mid.effort, mid.top], ['gpt-6.2-sol', 'medium', undefined], '中档照旧');
  const cascade = await p.pick(job({}), { cascade: true, catalog: null, role: 'job' });
  assert.notEqual(cascade.effort, 'max', '没定档的普通单不受影响');
  const own = await p.pick(job({ level: 'heavy', effort: 'high' }));
  assert.equal(own.effort, 'high', '指定了强度就不固定');
  assert.ok(!own.top);
  const pinned = await p.pick(job({ level: 'heavy', model: 'gpt-6.2-sol' }));
  assert.equal(pinned.model, 'gpt-6.2-sol', '指定了模型就不固定');
  // 升到重档也固定
  const up = await p.pick(job({ prompt: '改' }), { cap: '被审查退回', parent: { model: 'gpt-6.2-sol', effort: 'high', pick: { auto: true, level: 'mid' } } });
  assert.deepEqual([up.model, up.effort, up.level], ['gpt-6.3-astra', 'max', 'heavy']);
  assert.match(up.why, /升到重档，固定用/);
  // 列表里没有 6.3（额度没了 / 这台看不到）：退到重档下一个用 max，写原因
  const miss = await mk(all.filter((m) => m.id !== 'gpt-6.3-astra')).pick(job({ level: 'heavy' }));
  assert.deepEqual([miss.model, miss.effort], ['gpt-6.2-sol', 'max'], '重档里没有新一代的，按原有规则是中档模型垫上（6.2-astra 已标上一代，排在后面）');
  assert.match(miss.why, /固定的 gpt-6\.3-astra 现在用不了，退到 GPT-6\.2-Sol 用 max/);
  // 跑的时候模型报错换模型：固定单换过去用 max，不把 persistent 带过去
  const fb = await p.fallback({ executor: 'codex', cwd: '/home/dev/work/a', model: 'gpt-6.3-astra', effort: 'max', pick: { level: 'heavy', top: true } }, 'model not found');
  assert.equal(fb.effort, 'max');
  assert.notEqual(fb.model, 'gpt-6.3-astra');
  // 档位表给页面看
  const tb = await p.table('codex', '/home/dev/work/a', null);
  assert.deepEqual(tb.top, { model: 'gpt-6.3-astra', name: 'GPT-6.3-Astra', effort: 'max', missing: false, long: 'persistent' });
  assert.equal((await mk(all.slice(1)).table('codex', '/home/dev/work/a', null)).top.missing, true);
  // 没配就完全照旧
  const plain = await mk(all, {}).pick(job({ level: 'heavy' }));
  assert.equal(plain.effort, 'high');

  // 长任务（派单勾的）：中档的单也走固定模型，强度换持续；审查单勾了也不换
  const long = await p.pick(job({ level: 'mid', long: true }));
  assert.deepEqual([long.model, long.effort, long.long], ['gpt-6.3-astra', 'persistent', true]);
  assert.match(long.why, /长任务固定用 GPT-6\.3-Astra max，长任务用 persistent/);
  assert.equal((await p.pick(job({ level: 'heavy', long: true, mode: 'read' }), { role: 'review' })).effort, 'max');
  assert.equal((await p.pick(job({ level: 'heavy', long: true, effort: 'high' }))).effort, 'high', '自己指定了强度就听派单的');
  const noLong = await p.pick(job({ level: 'mid', long: true, model: 'gpt-6.2-sol' }));
  assert.equal(noLong.effort, 'medium');
  assert.match(noLong.why, /长任务但 GPT-6\.2-Sol 没有 persistent 档，按原强度/);
  // 固定模型 max 没过（被退回 / 验收没过 / 跑满截停）：同一模型换持续；派单时定了难度也换
  const parentTop = { model: 'gpt-6.3-astra', effort: 'max', pick: { auto: true, level: 'heavy', top: true } };
  for (const lv of ['', 'heavy']) {
    const re = await p.pick(job({ level: lv }), { cap: '被审查退回', parent: parentTop });
    assert.deepEqual([re.model, re.effort, re.long, re.top], ['gpt-6.3-astra', 'persistent', true, true], 'level=' + lv);
    assert.match(re.why, /上一单被审查退回，同一模型换 persistent/);
  }
  const again = await p.pick(job({}), { cap: '被审查退回', parent: { ...parentTop, effort: 'persistent' } });
  assert.notEqual(again.long, true, '已经是持续了就走原来的升档（到顶）');
  const off = mk(all, { autoModel: { top: { codex: { model: 'gpt-6.3-astra', effort: 'max', long: 'off' } } } });
  assert.equal((await off.pick(job({}), { cap: '被审查退回', parent: parentTop })).effort, 'max', '长任务强度设成不换');
  assert.equal((await off.pick(job({ level: 'mid', long: true }))).effort, 'max');
  const notTop = await p.pick(job({}), { cap: '被审查退回', parent: { model: 'gpt-6.2-sol', effort: 'high', pick: { auto: true, level: 'mid' } } });
  assert.equal(notTop.effort, 'max', '不是固定模型跑的：照常升到重档用固定的 max');
});

test('自动选模三个写入口都要窗口签名，不能篡改档位或夹带清空敏感目录，查表仍可用', async () => {
  const { f, conf } = mkFlow(null, { autoModel: { sensitive: ['secret-repo'] } });
  const sign = testWindow(conf);
  const post = (b, source = 'client', p = '/flow/autopick') => f.handle(p, 'POST', new URLSearchParams(), () => b, source);
  const signed = '/flow/window-action';
  const action = { action: 'autopick', id: 'autopick' };
  const set = { ...action, tool: 'codex', level: 'mid', model: 'example-1', top: { model: 'example-2', effort: 'high' } };
  for (const source of ['client', 'console', 'mcp', 'feishu']) {
    assert.equal((await post({ sensitive: [] }, source))[0], 403);
    assert.equal((await post({ ...action, sensitive: [] }, source))[0], 403);
  }
  for (const altered of [{ sensitive: [] }, { tool: 'agy' }, { level: 'light' }, { model: '' }, { top: { ...set.top, hours: 4 } }]) {
    assert.equal((await post({ ...sign(set), ...altered }, 'client', signed))[0], 403);
  }
  assert.equal((await post({ ...sign({ ...action, sensitive: ['other'] }), sensitive: [] }))[0], 403);
  assert.equal((await post(sign(set), 'mcp', signed))[0], 403);
  assert.deepEqual(f.cfg().autoModel.sensitive, ['secret-repo']);
  const proof = sign(set);
  assert.equal((await post(proof, 'client', signed))[0], 200);
  assert.equal((await post(proof, 'client', signed))[0], 403);
  const [status, view] = await f.handle('/flow/autopick', 'GET', new URLSearchParams(), () => ({}), 'mcp');
  assert.equal(status, 200);
  assert.deepEqual(view.sensitive, ['secret-repo']);
  assert.equal(view.overrides.codex.mid, 'example-1');
  assert.equal(view.top.codex.model, 'example-2');
  assert.equal((await post(sign({ ...action, sensitive: [] }), 'console'))[0], 200);
  assert.deepEqual(f.cfg().autoModel.sensitive, []);
});

test('重档 + 审查固定的设置接口：存、读回、强度不对拒、清空取消', async () => {
  const { f, conf } = mkFlow();
  const sign = testWindow(conf);
  const post = (b) => f.handle('/flow/autopick', 'POST', new URLSearchParams(), () => sign({ action: 'autopick', id: 'autopick', ...b }), 'console');
  await post({ tool: 'codex', top: { model: 'gpt-6.3-astra', effort: 'max', long: 'persistent', hours: '6' } });
  const want = { codex: { model: 'gpt-6.3-astra', effort: 'max', long: 'persistent', hours: 6 } };
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(conf, 'flow/config.json'), 'utf8')).autoModel.top, want);
  const [, got] = await f.handle('/flow/autopick', 'GET', new URLSearchParams(), () => ({}), 'console');
  assert.deepEqual(got.top, want);
  assert.deepEqual(await post({ tool: 'codex', top: { model: 'gpt-6.3-astra', effort: 'max', hours: 30 } }), [400, { error: '限时要在 0 到 24 小时之间' }]);
  assert.deepEqual(await post({ tool: 'codex', top: { model: 'gpt-6.3-astra', effort: 'max', long: 'turbo' } }), [400, { error: '长任务强度不对：turbo' }]);
  assert.deepEqual(await post({ tool: 'codex', top: { model: 'gpt-6.3-astra', effort: 'turbo' } }), [400, { error: '强度不对：turbo' }]);
  assert.deepEqual(await post({ tool: 'codex', top: { model: 'bad model!' } }), [400, { error: '模型名不对' }]);
  await post({ tool: 'codex', top: { model: '' } });
  assert.deepEqual((await f.handle('/flow/autopick', 'GET', new URLSearchParams(), () => ({}), 'console'))[1].top, {});
});

test('持续强度按单限时：提示词写限时，硬上限 = 限时 × 1.1 + 10 分钟，平常强度照旧一小时', async () => {
  const home = tmpDir(), proj = path.join(home, 'p'); fs.mkdirSync(proj, { recursive: true });
  const { f } = mkFlow(home, { autoModel: { top: { codex: { model: 'gpt-6.3-astra', effort: 'max', hours: 2 } } } });
  const spec = (effort) => f._t.makeSpec({ id: 'x' + effort, executor: 'codex', cwd: proj, prompt: '改', title: '改', mode: 'read', role: 'job', model: 'gpt-6.3-astra', effort, opt: [] }, [], true);
  const p = spec('persistent');
  assert.equal(p.timeouts.runMs, Math.round(2 * 3600e3 * 1.1) + 10 * 60e3);
  assert.match(p.prompt, /本单限时 2 小时，截止 .+（UTC）/);
  const m = spec('max');
  assert.equal(m.timeouts.runMs, 60 * 60e3);
  assert.doesNotMatch(m.prompt, /本单限时/);
});

const BJ = (y, mo, d, h, mi = 0) =>Date.UTC(y, mo - 1, d, h - 8, mi); // 北京时间 → 毫秒
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-test-'));
function mkFlow(home, cfg) {
  home = home || tmpDir();
  const conf = path.join(home, '.config', 'vpsc');
  fs.mkdirSync(conf, { recursive: true });
  if (cfg) {
    fs.mkdirSync(path.join(conf, 'flow'), { recursive: true });
    fs.writeFileSync(path.join(conf, 'flow/config.json'), JSON.stringify(cfg));
  }
  return { home, conf, f: require('../flow.js')({ HOME: home, CONF_DIR: conf, getAi: null }, { noTimers: true }) };
}

// ------------------------------------------------------------ 定时：nextAt / parseWhen
test('nextAt：每天 09:00，北京时间早上 8 点算出当天 9 点', () => {
  const { f } = mkFlow();
  assert.strictEqual(f._t.nextAt({ kind: 'daily', at: '09:00', days: [] }, BJ(2026, 11, 28, 8)), BJ(2026, 11, 28, 9));
});
test('nextAt：已过点就排到明天；跨北京时间午夜不错日', () => {
  const { f } = mkFlow();
  assert.strictEqual(f._t.nextAt({ kind: 'daily', at: '07:00', days: [] }, BJ(2026, 11, 28, 8)), BJ(2026, 11, 29, 7));
  assert.strictEqual(f._t.nextAt({ kind: 'daily', at: '00:10', days: [] }, BJ(2026, 11, 28, 23, 30)), BJ(2026, 11, 29, 0, 10));
  // 恰好在点上：不算，排下一次
  assert.strictEqual(f._t.nextAt({ kind: 'daily', at: '09:00', days: [] }, BJ(2026, 11, 28, 9)), BJ(2026, 11, 29, 9));
});
test('nextAt：工作日 —— 周六早上排到周一；星期按北京时间算（UTC 还在周日时北京已是周一）', () => {
  const { f } = mkFlow();
  const wd = { kind: 'daily', at: '09:00', days: [1, 2, 3, 4, 5] };
  assert.strictEqual(f._t.nextAt(wd, BJ(2026, 11, 28, 8)), BJ(2026, 11, 30, 9)); // 11-28 是周六
  const mon1am = { kind: 'daily', at: '01:00', days: [1] };
  assert.strictEqual(f._t.nextAt(mon1am, BJ(2026, 11, 29, 20)), BJ(2026, 11, 30, 1)); // 北京周一 1 点 = UTC 周日 17 点
});
test('nextAt：每 N 分钟', () => {
  const { f } = mkFlow();
  assert.strictEqual(f._t.nextAt({ kind: 'every', mins: 30 }, 1000), 1000 + 30 * 60e3);
});
test('parseWhen：补零、7 天等于每天、非法输入报错', () => {
  const { f } = mkFlow();
  assert.deepStrictEqual(f._t.parseWhen({ at: '9:05' }), { kind: 'daily', at: '09:05', days: [] });
  assert.deepStrictEqual(f._t.parseWhen({ at: '09:00', days: [0, 1, 2, 3, 4, 5, 6] }).days, []);
  assert.deepStrictEqual(f._t.parseWhen({ at: '09:00', days: [5, 1, 1, 9, 'x'] }).days, [1, 5]);
  assert.deepStrictEqual(f._t.parseWhen({ every_minutes: 60 }), { kind: 'every', mins: 60 });
  assert.throws(() => f._t.parseWhen({ at: '24:00' }));
  assert.throws(() => f._t.parseWhen({ every_minutes: 10 })); // 少于 15 分钟
  assert.throws(() => f._t.parseWhen({ every_minutes: 8 * 1440 }));
});

// ------------------------------------------------------------ 风险判定 / 预算
const file = (p, o = {}) => ({ st: 'M', path: p, add: 3, del: 1, ...o });
// 副本 B1 起：没有补丁指纹、没设验收命令或验收没跑过都要等批准，所以「正常单」要带上这三样
const OKJOB = { cwd: '/project', sha256: 'x', verify: 'npm test', verifyResult: { code: 0 } };
const savedVerify = { verify: { [OKJOB.cwd]: OKJOB.verify } };
test('assess：普通小改动没有风险项', () => {
  const { f } = mkFlow(null, savedVerify);
  assert.deepStrictEqual(f._t.assess({ ...OKJOB, files: [file('src/a.js'), file('README.md')] }), []);
  // N1 ④：没设验收命令报成「未自动检查」（大白话，手机照样能批），不再写「验收命令」
  assert.match(f._t.assess({ files: [file('src/a.js')] }).join('；'), /指纹.*未自动检查/, '缺指纹和没自动检查都要报');
});
test('派单按目录选验收：省略沿用、相同算已保存、临时命令保留到合批和重试', () => {
  const { f } = mkFlow(null, savedVerify);
  const resolve = f._t.jobVerification;
  const { cwd, verify } = OKJOB;
  for (const cmd of [undefined, verify]) assert.deepStrictEqual(resolve(cwd, cmd), { verify, verifySource: 'saved' });
  assert.deepStrictEqual(resolve(cwd, ''), { verify: '' });
  assert.deepStrictEqual(resolve('/other', verify), { verify, verifySource: 'dispatch' });
  assert.deepStrictEqual(resolve(cwd, 'true'), { verify: 'true', verifySource: 'dispatch' });
  assert.deepStrictEqual(resolve(cwd, 'true', { saveVerify: true }), { verify: 'true', verifySource: 'saved' });
  assert.deepStrictEqual(resolve(cwd, verify, { temporaryVerify: true }), { verify, verifySource: 'dispatch' });
});
test('assess：临时命令通过或失败都要批准，目录和命令都要匹配', () => {
  const { f } = mkFlow(null, savedVerify);
  const risk = (fields) => f._t.assess({ ...OKJOB, files: [], ...fields });
  const temporary = '验收命令是派单时临时给的，不是这个目录保存过的';
  assert.deepStrictEqual(risk({ verify: 'true' }), [temporary]); // 包括升级前没有来源字段的待批单
  assert.deepStrictEqual(risk({ cwd: '/other' }), [temporary]);
  assert.deepStrictEqual(risk({ verifySource: 'dispatch' }), [temporary], '派单之后才保存，原单仍等批准');
  assert.deepStrictEqual(risk({ verify: 'false', verifyResult: { code: 1 } }), [temporary, '验收没通过']);
  assert.match(risk({ verifySource: 'saved', verify: 'previous' }).join('；'), /目录保存的验收命令已变更/);
});
test('assess：重命名进入或移出保护目录，都在风险项里指出受保护的一端', () => {
  const { f } = mkFlow(null, { ...savedVerify, protectedPaths: ['private/'] });
  for (const [from, to] of [['private/old', 'public/new'], ['public/old', 'private/new']]) {
    const why = f._t.assess({ ...OKJOB, files: [file(to, { st: 'R', from })] });
    assert.deepStrictEqual(why, ['改了受保护的文件：' + (from.startsWith('private/') ? from : to)]);
  }
});
test('assess：密钥 / 依赖清单 / 部署脚本 / 删除 / 二进制 / 大改动 / 验收没过 / 执行者要授权都要等批准', () => {
  const { f } = mkFlow();
  const why = (j) => f._t.assess({ files: [], ...j }).join('；');
  assert.match(why({ files: [file('config/.env.local')] }), /密钥/);
  assert.match(why({ files: [file('package.json')] }), /依赖/);
  assert.match(why({ files: [file('tools/deploy.js')] }), /部署/);
  assert.match(why({ files: [file('a.sh')] }), /脚本/);
  assert.match(why({ files: [file('old.js', { st: 'D' })] }), /删除了 1 个文件/);
  assert.match(why({ files: [file('logo.png', { bin: true })] }), /二进制/);
  assert.match(why({ files: [file('big.js', { add: 380, del: 30 })] }), /410 行/);
  assert.match(why({ files: Array.from({ length: 21 }, (_, i) => file(`f${i}.js`, { add: 1, del: 0 })) }), /21 个文件/);
  assert.match(why({ files: [file('a.js')], verify: 'npm test', verifyResult: { code: 1 } }), /验收没通过/);
  assert.match(why({ files: [file('a.js')], answer: '这一步需要用户授权才能做' }), /授权/);
  assert.match(why({ files: [file('a.js')], needsApproval: true }), /派单时要求/);
});
test('assess：仓库有测试、改了程序逻辑却没动测试 → 等批准；小改动 / 带了测试 / 没测试的仓库不卡', () => {
  const { f } = mkFlow(null, savedVerify);
  const why = (j) => f._t.assess({ ...OKJOB, files: [], ...j }).join('；');
  const big = file('src/flow.js', { add: 30, del: 5 });
  assert.match(why({ hasTests: true, files: [big] }), /改了程序逻辑（1 个文件 35 行）但没改测试/);
  assert.strictEqual(why({ hasTests: true, files: [big, file('src/test/flow.test.js')] }), '改了原有测试：src/test/flow.test.js');
  assert.strictEqual(why({ hasTests: true, files: [big, file('src/list.spec.ts', { st: 'A' })] }), '');
  assert.strictEqual(why({ hasTests: true, files: [file('src/flow.js', { add: 6, del: 4 })] }), '', '改不到 15 行不卡');
  assert.strictEqual(why({ hasTests: true, files: [file('docs/a.md', { add: 200, del: 0 })] }), '', '文档不是程序逻辑');
  assert.strictEqual(why({ hasTests: false, files: [big] }), '', '没有测试的仓库不卡（不然每单都要批）');
});
test('budgetOf：分钟数夹在 5–600，没给就不设', () => {
  const { f } = mkFlow();
  assert.deepStrictEqual(f._t.budgetOf({ budget_mins: 1 }), { mins: 5 });
  assert.deepStrictEqual(f._t.budgetOf({ budget_mins: 1000 }), { mins: 600 });
  assert.deepStrictEqual(f._t.budgetOf({ budget_mins: '45.4', budget_tok: 2e5 }), { mins: 45, tok: 200000 });
  assert.strictEqual(f._t.budgetOf({}), undefined);
  assert.strictEqual(f._t.budgetOf({ budget_mins: -3, budget_tok: 'abc' }), undefined);
});

// ------------------------------------------------------------ 存盘保留：等批准的旧单不能被截掉
test('keepList：只截已结束的；等批准 / 没结束 / 两周内没点知道了的失败都留着', () => {
  const { f } = mkFlow();
  const now = Date.now();
  const old = [
    { id: 'await', status: 'awaiting' },
    { id: 'run', status: 'running' },
    { id: 'fail-new', status: 'failed', endedAt: now - 864e5 },
    { id: 'fail-acked', status: 'failed', endedAt: now - 864e5, ack: true },
    { id: 'fail-old', status: 'failed', endedAt: now - 20 * 864e5 },
    { id: 'conflict', status: 'conflict', endedAt: now },
  ];
  const fresh = Array.from({ length: 100 }, (_, i) => ({ id: 'ok' + i, status: 'applied' }));
  const ids = f._t.keepList([...old, ...fresh]).map((j) => j.id);
  for (const k of ['await', 'run', 'fail-new', 'conflict']) assert.ok(ids.includes(k), k + ' 应该留着');
  for (const k of ['fail-acked', 'fail-old', 'ok0', 'ok19']) assert.ok(!ids.includes(k), k + ' 应该被截掉');
  assert.ok(ids.includes('ok20') && ids.includes('ok99'));
  assert.strictEqual(ids.length, 84);
  assert.deepStrictEqual(ids.slice(0, 4), ['await', 'run', 'fail-new', 'conflict']); // 保持原来的先后
});

// ------------------------------------------------------------ 重启：接住半截改动、清扫临时副本
function hasGit() { try { execFileSync('git', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; } }
// 副本 B3 起，每单的副本在 bwrap 沙箱里（~/.cache/vpsc-flow/job-xxxx/work），算补丁也在沙箱里，所以这条只在有 bwrap 的 Linux 上跑（VPS / CI）。
// 用真的假执行者：「旧服务」跑在子进程里，派单、等执行者改了一半、存盘，然后 SIGKILL 自己（真实崩溃，不走收尾）；
// 再起一个实例当「重启后的服务」，核对：旧执行者已不在（bwrap --die-with-parent 跟着死，或被 recover 停掉）→ 半截改动存成补丁 → 临时目录删掉。
// 取代原来 flow-orphan.test.js 里按 git worktree 手搭现场的那条（副本换了布局后它测不到真实路径）。
const hasBwrap = process.platform === 'linux' && fs.existsSync('/usr/bin/bwrap') && hasGit();
test('重启后：旧执行者已停，临时副本里的半截改动存成补丁，删掉临时目录', { skip: (!hasBwrap && '要 Linux + bwrap') || require('./fixtures/sandbox.js').noSandbox() }, async (t) => {
  const home = tmpDir();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  for (const key of Object.keys(process.env)) if (key.startsWith('GIT_')) delete process.env[key];
  process.env.GIT_CONFIG_GLOBAL = '/dev/null';
  const bin = path.join(home, '.local', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  // 假执行者：改 a.txt、新建 b.txt，然后一直挂着（模拟服务重启时还在干活）
  fs.writeFileSync(path.join(bin, 'cursor-agent'), "#!/bin/sh\n[ \"$1\" = \"-p\" ] || exit 0\nprintf 'one\\ntwo\\n' > a.txt\necho new > b.txt\nexec sleep 60\n", { mode: 0o700 });
  const repo = path.join(home, 'proj');
  fs.mkdirSync(repo);
  gitRepo(repo, { 'a.txt': 'one\n' }, { message: 'init', name: 't', emailUser: 't' });
  const conf = path.join(home, '.config', 'vpsc');
  const r = require('child_process').spawnSync(process.execPath, [path.join(__dirname, 'fixtures', 'flow-crash-child.js'), home, conf, repo], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, HOME: home }, timeout: 60e3 });
  assert.ifError(r.error);
  assert.strictEqual(r.signal, 'SIGKILL', '旧服务应该是被 SIGKILL 结束的：' + r.stderr);
  const { id, tmp, pid, orphan: opid } = JSON.parse(r.stdout.trim().split('\n').pop());
  t.after(() => { try { process.kill(-opid, 'SIGKILL'); } catch { /* 已停 */ } });
  assert.ok(fs.existsSync(tmp), '旧服务崩溃后临时目录还在');
  // 「重启」：新实例读同一份 jobs.json
  const f2 = require('../flow.js')({ HOME: home, CONF_DIR: conf, getAi: null }, { noTimers: true });
  await f2._t.recoverInterrupted();
  const j = f2._t.jobs().find((x) => x.id === id);
  assert.strictEqual(j.status, 'failed');
  assert.match(j.error, /半截改动已存成补丁.*「返工」/, j.log);
  assert.throws(() => process.kill(pid, 0), '沙箱里的执行者应该已经停了：' + j.log);
  assert.match(j.log, /留下的执行者还在跑（\d+ 个进程组），已先停掉再存半截改动/, '逃出来的执行者要先停掉');
  assert.strictEqual(require('../flow-orphan.js').groupAlive(opid), false, '逃出来的执行者已停');
  const patch = fs.readFileSync(path.join(conf, 'flow', id + '.patch'), 'utf8');
  assert.match(patch, /\+two/); assert.match(patch, /b\.txt/);
  assert.ok((patch.match(/^\+line\d+$/gm) || []).length >= 5, '补丁里有它停之前写的内容');
  assert.ok(!fs.existsSync(tmp), '停干净以后临时目录才删');
});
test('清扫：超过 7 天的孤儿临时副本删掉，新的留着', async () => {
  const { home, f } = mkFlow();
  const W = path.join(home, '.cache', 'vpsc-flow');
  fs.mkdirSync(path.join(W, 'old'), { recursive: true });
  fs.mkdirSync(path.join(W, 'new'), { recursive: true });
  const t = (Date.now() - 8 * 864e5) / 1000;
  fs.utimesSync(path.join(W, 'old'), t, t);
  assert.strictEqual(await f._t.sweepWorktrees(), 1);
  assert.ok(!fs.existsSync(path.join(W, 'old')));
  assert.ok(fs.existsSync(path.join(W, 'new')));
});

// ------------------------------------------------------------ 周起点 / 机制效果统计
const usage = require('../flow-usage.js');
test('weekStart：北京时间周一 0 点（UTC 还是周日）', () => {
  const ws = usage._t.weekStart;
  assert.strictEqual(ws(BJ(2026, 11, 28, 8)), BJ(2026, 11, 23, 0)); // 周六 → 本周一
  assert.strictEqual(ws(BJ(2026, 11, 30, 0, 30)), BJ(2026, 11, 30, 0)); // 周一凌晨就是本周
  assert.strictEqual(ws(BJ(2026, 11, 29, 23, 59)), BJ(2026, 11, 23, 0)); // 周日深夜还是上周一起
});
test('机制效果：按有没有附上分组，算不顺比例（失败 / 多轮 / 之后被返工）', () => {
  const { mechInit, mechAdd, mechText } = usage._t;
  const m = mechInit();
  const redone = new Set(['b']);
  mechAdd(m, { id: 'a', files: 2, rounds: 1, status: 'applied', les: true, ctx: true, pre: true }, redone);
  mechAdd(m, { id: 'b', files: 1, rounds: 1, status: 'applied', les: true, ctx: false, pre: true }, redone); // 被返工
  mechAdd(m, { id: 'c', files: 1, rounds: 2, status: 'applied', les: false, ctx: false, pre: false }, redone); // 验收返工
  mechAdd(m, { id: 'd', files: 0, rounds: 1, status: 'done', les: false, ctx: false, pre: false }, redone); // 没改动不算
  assert.deepStrictEqual(m.pre, { y: { n: 2, bad: 1 }, n: { n: 1, bad: 1 } });
  assert.deepStrictEqual(m.ctx, { y: { n: 1, bad: 0 }, n: { n: 2, bad: 2 } });
  assert.match(mechText(m), /预审 有 2 单不顺 50% \/ 没有 1 单 100%/);
  assert.match(mechText(m), /开工须知 有 1 单不顺 0% \/ 没有 2 单 100%/);
  assert.doesNotMatch(mechText(m), /样本不够/);
  // 分档行不足 5 单才报样本不够，总计行仍给百分比。
  const byLevel = { light: mechInit(), mid: mechInit(), heavy: mechInit(), unknown: mechInit() };
  mechAdd(mechInit(), { id: 'a', files: 2, rounds: 1, status: 'applied', level: 'light', les: true, ctx: true, pre: true }, redone, byLevel);
  const withLevels = mechText(m, byLevel);
  assert.match(withLevels.split('\n')[0], /预审 有 2 单不顺 50% \/ 没有 1 单 100%/);
  assert.match(withLevels, /轻档（1 单）：样本不够/);
});
test('你花的时间：中位数、等你点开 / 看单分开、按队形分组，没记录就不写', () => {
  const { meInit, meAdd, meText } = usage._t;
  const me = meInit();
  assert.strictEqual(meText(me), '');
  meAdd(me, { team: '验收先行', total: 3600e3, wait: 3000e3, look: 600e3 });
  meAdd(me, { team: '验收先行', total: 600e3, wait: 300e3, look: 300e3 });
  meAdd(me, { team: '直接派', total: 30e3 }); // 没点开详情就批了
  const t = meText(me);
  assert.match(t, /你处理写单 3 张（从等你到决定中位 10 分钟/);
  assert.match(t, /等你点开中位 28 分钟、点开后看单中位 8 分钟/);
  assert.match(t, /1 张没点开详情就处理了/);
  assert.match(t, /验收先行 2 张中位 35 分钟、直接派 1 张中位 30 秒/);
});

// ------------------------------------------------------------ 额度提醒去重
test('额度提醒：同一个窗口恢复时间每次微秒不同，也只提醒一次（11-28 晚上每 5 分钟连弹 23 次）', () => {
  const qw = require('../quota-watch.js')({ CONF_DIR: tmpDir() });
  const t0 = BJ(2026, 11, 28, 19);
  const r1 = '2026-11-28T12:40:00.767679+00:00', r2 = '2026-11-28T12:40:00.912345+00:00', r3 = '2026-11-28T12:39:59.998+00:00';
  const msgs = [r1, r2, r3, r1].map((resets, i) => qw.judge('claude', 'Claude', 'default', { w: '5h', pct: 99, resets }, [], t0 + i * 5 * 60e3));
  assert.strictEqual(msgs.filter(Boolean).length, 1, JSON.stringify(msgs));
  assert.match(msgs[0], /5 小时额度已用 99%/);
  // 下一个窗口（真的换了恢复时间）再到 80% 以上才再提醒
  assert.ok(qw.judge('claude', 'Claude', 'default', { w: '5h', pct: 85, resets: '2026-11-28T17:40:00.1+00:00' }, [], t0 + 6 * 3600e3));
});
test('额度提醒：恢复时间按北京时间写（VPS 在太平洋时区，曾把 20:40 写成 04:40）', () => {
  const qw = require('../quota-watch.js')({ CONF_DIR: tmpDir() });
  const m = qw.judge('claude', 'Claude', 'default', { w: '5h', pct: 99, resets: '2026-11-28T12:40:00.767679+00:00' }, [], BJ(2026, 11, 28, 19));
  assert.match(m, /约 11-28 20:40 恢复/);
});

// ------------------------------------------------------------ 额度速度预测
test('eta：最近半小时从 10% 涨到 30%，按线性外推什么时候用完', () => {
  const qw = require('../quota-watch.js')({ CONF_DIR: tmpDir() });
  const t0 = BJ(2026, 11, 28, 10), resets = new Date(BJ(2026, 11, 28, 18)).toISOString();
  qw.judge('claude', 'Claude', 'default', { w: '5h', pct: 10, resets }, [], t0);
  const win = { w: '5h', pct: 30, resets };
  qw.judge('claude', 'Claude', 'default', win, [], t0 + 20 * 60e3);
  assert.strictEqual(win.eta, t0 + 20 * 60e3 + 70 * 60e3); // 每 20 分钟 20%，剩 70% 还要 70 分钟
});
test('eta：样本不到 10 分钟 / 没在涨 / 恢复比用完早 → 不预测', () => {
  const qw = require('../quota-watch.js')({ CONF_DIR: tmpDir() });
  const t0 = BJ(2026, 11, 28, 10);
  const far = new Date(t0 + 5 * 3600e3).toISOString(), near = new Date(t0 + 30 * 60e3).toISOString();
  qw.judge('claude', 'C', 'a', { w: '5h', pct: 10, resets: far }, [], t0);
  const w1 = { w: '5h', pct: 20, resets: far }; qw.judge('claude', 'C', 'a', w1, [], t0 + 5 * 60e3);
  assert.strictEqual(w1.eta, 0);
  qw.judge('claude', 'C', 'b', { w: '5h', pct: 40, resets: far }, [], t0);
  const w2 = { w: '5h', pct: 40, resets: far }; qw.judge('claude', 'C', 'b', w2, [], t0 + 20 * 60e3);
  assert.strictEqual(w2.eta, 0);
  qw.judge('claude', 'C', 'c', { w: '5h', pct: 10, resets: near }, [], t0);
  const w3 = { w: '5h', pct: 12, resets: near }; qw.judge('claude', 'C', 'c', w3, [], t0 + 15 * 60e3);
  assert.strictEqual(w3.eta, 0);
});

// ------------------------------------------------------------ 上下文包：相关段落
const ctx = require('../flow-context.js');
test('grams：英文词 + 中文二字组', () => {
  const g = ctx.grams('修复登录页 bug-fix a1');
  for (const w of ['修复', '复登', '登录', '录页', 'bug-fix']) assert.ok(g.has(w), w);
  assert.ok(!g.has('a1')); // 太短
});
test('nextOf：挑和派单最相关的段落，不相关就不附', () => {
  const repo = tmpDir();
  fs.writeFileSync(path.join(repo, 'NEXT_STEPS.md'), [
    '## 登录页', '登录页的验证码倒计时还没做，登录失败提示要改成中文，密码强度校验放到前端。',
    '## 导出', '成绩导出 Excel 的列宽不对，导出文件名要带日期，导出按钮在手机上太小。',
  ].join('\n\n'));
  const t = ctx.nextOf(repo, '把登录页的验证码倒计时做了，登录失败提示改中文');
  assert.match(t, /验证码倒计时/);
  assert.doesNotMatch(t, /导出/);
  assert.strictEqual(ctx.nextOf(repo, '优化数据库索引'), '');
});

test('写单长命令规矩独立兜底，随静默上限变化，只在卡住后说明上一轮的分钟数', () => {
  for (const [mins, previousError, last] of [[9, '', 0], [30, '17 分钟没有任何输出，按卡住超时结束', 17],
    [18, '连续 13 分钟没有输出，按卡住超时结束', 13],
    [18, '连续 13 分钟没有输出，按卡住超时结束（已换 4 次）', 13],
    [20, '15 分钟没有任何输出，按卡住超时结束（已换 4 次）', 15],
    [7, '验收超时', 0], [25, '网络或执行超时', 0]]) {
    const { text, parts } = ctx.build({ idleMs: mins * 60000, previousError });
    assert.deepEqual(parts, ['长命令']);
    assert.ok(text.includes('本单连续 ' + mins + ' 分钟没输出'));
    assert.match(text, /自己设超时.*不要等输入.*timeout 600.*ffmpeg -nostdin.*GIT_TERMINAL_PROMPT=0/);
    assert.match(text, /分段跑.*每段都要有输出.*服务放后台.*限定等待时间/);
    assert.equal(text.split('。').length - 1, 3);
    if (last) assert.ok(text.includes('上一轮是 ' + last + ' 分钟没输出被结束的'));
    else assert.doesNotMatch(text, /上一轮/);
  }
});

test('开工须知 2500 字封顶，VPS 和节点保留完整验收命令和静默规矩，不裁任务正文、影响面或半个字符', t => {
  const repo = tmpDir(), prompt = '登录页验证码倒计时和登录失败提示', verify = 'test '.padEnd(500, 'x');
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  fs.writeFileSync(path.join(repo, 'CLAUDE.md'), '## 红线\n' + '锁🔒'.repeat(1000));
  fs.writeFileSync(path.join(repo, 'NEXT_STEPS.md'), prompt + '📄'.repeat(900));
  const opts = { prompt, verify, idleMs: 12 * 60000, previousError: '连续 7 分钟没有输出，按卡住超时结束' };
  const local = ctx.build({ repo, ...opts, stopAt: repo });
  assert.deepEqual(local.parts, ['项目规矩', '现状说明', '验收命令', '长命令']);
  assert.ok(local.text.length <= 2500 && local.text.length >= 2499, local.text.length);
  assert.ok(local.text.includes(verify));
  assert.match(local.text, /红线[\s\S]*现状[\s\S]*验收[\s\S]*上一轮是 7 分钟没输出被结束的，本单连续 12 分钟没输出/);
  assert.match(local.text, /ffmpeg -nostdin[\s\S]*限定等待时间。$/);
  assert.equal(Buffer.from(local.text).toString(), local.text);
  const before = prompt + '原文'.repeat(3000), after = '\n\n已确认的影响面说明\n' + '原文'.repeat(2000);
  const remote = ctx.attach(before + ctx.build(opts).text + after, { repo, prompt, stopAt: repo });
  assert.deepEqual(remote.parts, ['项目规矩', '现状说明']);
  assert.equal(remote.prompt, before + local.text + after);
  assert.equal(ctx.attach(remote.prompt, { repo, prompt, stopAt: repo }).prompt, remote.prompt);
  for (const comment of ['### 长命令', '## 开工前先看（工作流自动附上）']) {
    const multiline = { ...opts, verify: ('echo ok\n' + comment + '\nnode test.js # ').padEnd(500, 'x') };
    const vps = ctx.build({ repo, stopAt: repo, ...multiline }).text;
    assert.ok(vps.length <= 2500 && vps.includes(multiline.verify));
    const node = ctx.attach(before + ctx.build(multiline).text + after, { repo, prompt, stopAt: repo });
    assert.equal(node.prompt, before + vps + after);
  }
  const oversized = ctx.build({ ...opts, repo, stopAt: repo, verify: 'node ' + 'a'.repeat(3000) });
  assert.ok(oversized.text.length <= 2500);
  assert.match(oversized.text, /完整验收命令[\s\S]*12 分钟没输出[\s\S]*限定等待时间。$/);
  assert.doesNotMatch(oversized.text, /node a/);
});

// ------------------------------------------------------------ 踩坑清单：从审查回复里抠必须改项
test('extract：取列表项、去掉结论行；没有列表取最后几行', () => {
  const L = require('../flow-lessons.js')({ DIR: tmpDir() });
  assert.deepStrictEqual(L.extract('结论：不通过\n1. 缺少空值判断，传 null 会崩\n- 测试没覆盖边界情况\n2、ok'), ['缺少空值判断，传 null 会崩', '测试没覆盖边界情况']);
  assert.deepStrictEqual(L.extract('改动整体可以。\n但是日志里打印了完整令牌，必须去掉。\n**结论：不通过**'), ['改动整体可以。', '但是日志里打印了完整令牌，必须去掉。']);
});

test('快照保留额度查不到的已登录号，排除已登出的号', async t => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const slots = ['hot', 'unknown', 'out'];
  const qw = require('../quota-watch.js')({ CONF_DIR: dir,
    listSlotNames: async () => slots, slotInfo: async slot => ({ loggedIn: slot !== 'out' }),
    usage: async slot => slot === 'hot' && { data: { five_hour: { utilization: 88 } } },
    ai: { list: async () => ({ installed: true, accounts: slots.map(slot => ({ slot, loggedIn: slot !== 'out' })) }),
      quota: async (_, slot) => slot === 'hot' && { data: { five_hour: { percent: 95 } } } } });
  await qw.round();
  const snap = JSON.parse(fs.readFileSync(path.join(dir, 'quota-now.json')));
  assert.deepEqual(snap.loggedIn, { claude: ['hot', 'unknown'], agy: ['hot', 'unknown'] });
  assert.equal(snap.claude.hot.wins[0].pct, 88);
  assert.equal(snap.agy.hot.left, 5);
  assert.ok(!snap.claude.unknown && !snap.agy.unknown);
});

test('主控派本机写单时就收到非 git 目录的原因，只读单和仓库子目录照常建单', { skip: process.platform !== 'linux' }, async t => {
  const home = fs.realpathSync(tmpDir()), cwd = path.join(home, '项目'), conf = path.join(home, 'conf');
  fs.mkdirSync(cwd);
  fs.mkdirSync(path.join(home, '.local/bin'), { recursive: true });
  fs.writeFileSync(path.join(home, '.local/bin/codex'), '');
  // 只代替隔离探针；目录检查用真的 git，两张占位单防止启动执行者。
  const file = require.resolve('../flow.js'), load = require('module').createRequire(file), mod = { exports: {} };
  const child = { ...require('child_process'), execFile(cmd, args, opts, cb) {
    assert.strictEqual(cmd, '/usr/bin/bwrap'); assert.strictEqual(args.at(-1), '/bin/true'); cb(null, '');
  } };
  require('vm').compileFunction(fs.readFileSync(file, 'utf8'), ['require', 'module', '__dirname', '__filename'])(
    id => id === 'child_process' ? child : load(id), mod, path.dirname(file), file);
  const f = mod.exports({ HOME: home, CONF_DIR: conf }, { noTimers: true, offlineExecutors: true });
  const jobs = f._t.jobs();
  jobs.push({ id: 'a', status: 'running' }, { id: 'b', status: 'running' });
  t.after(() => { f._t.saveNow(); fs.rmSync(home, { recursive: true, force: true }); });
  const post = (mode, dir = cwd) => f.handle('/flow/jobs', 'POST', new URLSearchParams(), () =>
    ({ executor: 'codex', cwd: dir, prompt: '测试', model: 'demo', level: 'mid', mode, verify: 'node --test' }), 'mcp');
  const [code, body] = await post('write');
  assert.strictEqual(code, 400);
  assert.match(body.error, /「可改文件」要求目录在 git 仓库里/);
  assert.strictEqual(jobs.length, 2);
  assert.strictEqual((await post('read'))[0], 200);
  gitRepo(cwd, {}, { message: null });
  const sub = path.join(cwd, '子目录');
  fs.mkdirSync(sub);
  assert.strictEqual((await post('write', sub))[0], 200);
});

test('waitFor 重启后保留 VPS 等候队列及旧上游，不占指定账号；启动时重算取消', async t => {
  const { home, conf, f } = mkFlow();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const job = (id, fields) => ({ id, title: id, cwd: home, executor: 'codex', mode: 'read', createdAt: Date.now(),
    from: 'claude', log: '', files: [], ...fields });
  const jobs = f._t.jobs();
  jobs.push(job('old', { status: 'done' }), ...Array.from({ length: 82 }, (_, n) => job('history' + n, { status: 'done' })),
    job('review', { status: 'awaiting' }), job('queued', { status: 'queued', holdUntil: Date.now() + 3600e3 }),
    job('down', { status: 'queued', waitFor: ['old', 'review', 'queued'], waitingPick: {}, account: 'sample' }));
  f._t.saveNow();
  const restarted = mkFlow(home).f;
  await restarted._t.startupDependencies;
  const saved = restarted._t.jobs(), down = saved.find(j => j.id === 'down');
  assert.ok(saved.some(j => j.id === 'old'));
  assert.equal(down.status, 'queued');
  assert.equal(saved.find(j => j.id === 'queued').status, 'queued');
  assert.match(down.log, /等 review、queued 做完/);
  assert.ok(!restarted.accountInUse('codex', 'sample'));
  saved.find(j => j.id === 'review').status = 'rejected';
  restarted._t.saveNow();
  const again = mkFlow(home).f;
  await again._t.startupDependencies;
  const cancelled = again._t.jobs().find(j => j.id === 'down');
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.error, '上游 review 没做成，没开跑');
  const notice = JSON.parse(fs.readFileSync(path.join(conf, 'events.jsonl'), 'utf8'));
  assert.equal(notice.sid, cancelled.id);
  assert.equal(notice.msg, cancelled.title + '：' + cancelled.error);
  again._t.saveNow();
});

test('分段取累计用量的增量；超过二十段合并最早的同模型段，保留末段和首轮用量', () => {
  const { cutSegment, syncSegment } = require('../node-output.js');
  const j = { model: '甲', effort: 'high', round: 1, tok: { in: 0, out: 0, cached: 0 } };
  for (let i = 0; i < 24; i++) {
    j.model = i % 2 ? '乙' : '甲';
    j.round = i < 2 ? 1 : 2;
    cutSegment(j, i === 0 ? 'start' : i === 2 ? 'round' : 'unavailable');
    j.tok.in += i + 1; j.tok.out += 2; j.tok.cached += 1;
  }
  syncSegment(j); syncSegment(j);
  assert.equal(j.segs.length, 20);
  assert.deepStrictEqual(Object.keys(j.segs[0]).sort(), ['at', 'effort', 'model', 'round', 'tok', 'why']);
  assert.ok(Number.isFinite(j.segs[0].at));
  assert.equal(j.segs.at(-1).model, '乙');
  assert.equal(j.segs.at(-1).effort, 'high');
  const single = { model: '甲', round: 1 };
  cutSegment(single, 'start', 1);
  for (let i = 2; i <= 21; i++) {
    single.tok = { in: i - 1 };
    cutSegment(single, 'unavailable', i);
  }
  assert.deepStrictEqual([single.segs.length, single.segs[0].why, single.segs[0].tok.in, single.segs.at(-1).at], [20, 'start', 2, 21]);
  assert.equal(j.segs.filter(s => s.round === 1).reduce((n, s) => n + s.tok.in, 0), 3);
  for (const [key, total] of [['in', 300], ['out', 48], ['cache', 24]])
    assert.equal(j.segs.reduce((n, s) => n + s.tok[key], 0), total);
});

test('锁住验收后只改代码不报缺测试，改名任一端和目录内增删改都点名', () => {
  const { f } = mkFlow(null, savedVerify);
  const assess = files => f._t.assess({ ...OKJOB, hasTests: true, lock: ['checks'], files });
  assert.deepEqual(assess([file('checks-old/a.js', { add: 30 })]), []);
  for (const st of ['A', 'M', 'D', 'R']) {
    assert.ok(assess([file('checks/a', { st, from: st === 'R' ? 'before' : '' })]).includes('改了锁定的验收文件：checks/a'));
  }
  assert.deepEqual(assess([file('after', { st: 'R', from: 'checks/a' })]), ['改了锁定的验收文件：checks/a']);
});

test('常驻踩坑跨月、超过三十条还在，单独成段附在最前面，不占审查类五条', t => {
  const DIR = tmpDir(), repo = '/repo', file = path.join(DIR, 'lessons.json');
  t.after(() => fs.rmSync(DIR, { recursive: true, force: true }));
  let L = require('../flow-lessons.js')({ DIR });
  L.pin(repo, { id: 'r1', title: '注意空值', text: '常驻' + '字'.repeat(590), external: true });
  const db = JSON.parse(fs.readFileSync(file)); db[repo][0].t -= 31 * 864e5;
  fs.writeFileSync(file, JSON.stringify(db));
  L = require('../flow-lessons.js')({ DIR });
  // 各条内容互不相似（拿不同的词编号），不会被合并
  const word = i => ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel'][i % 8] + Math.floor(i / 8) + 'zz';
  for (let i = 0; i < 32; i++) L.add(repo, { answer: `${word(i)} must handle ${word(i)}_case in ${word(i)}.js` });
  assert.equal(L.list(repo).length, 31);
  const sections = L.attach(repo).split('## ').slice(1);
  assert.match(sections[0], /定下的规矩[\s\S]*常驻/);
  const lines = sections[1].split('\n').filter(s => s.startsWith('- '));
  assert.match(sections[1], /审查没过/); assert.equal(lines.length, 5);
  assert.ok(L.forget('r1')); assert.equal(L.list(repo).filter(x => x.pinned).length, 0);
});

test('相似的教训并成一条记次数；派单按相关度挑，有文件范围取两条，没有仍取五条', t => {
  const DIR = tmpDir(), repo = '/repo';
  t.after(() => fs.rmSync(DIR, { recursive: true, force: true }));
  const L = require('../flow-lessons.js')({ DIR });
  assert.equal(L.add(repo, { answer: '- 缺少空值判断，传 null 会崩' }), 1);
  assert.equal(L.add(repo, { answer: '- 缺少空值判断，传入 null 会崩溃' }), 1);
  assert.equal(L.list(repo).length, 1); assert.equal(L.list(repo)[0].n, 2);
  // 验收类和审查类分开合并
  L.add(repo, { kind: 'verify', items: ['缺少空值判断，传 null 会崩'] });
  assert.equal(L.list(repo).length, 2);
  for (let i = 0; i < 7; i++) L.add(repo, { kind: 'verify', items: [`验收「npm test」曾挂在：not ok ${i} - module${'abcdefg'[i]}xx 出错`], files: [`lib/module${'abcdefg'[i]}xx.js`], cmd: 'npm test' });
  const text = L.attach(repo, undefined, undefined, { text: '改一下 modulegxx 的参数', verify: 'npm test' });
  const verify = text.split('## ').find(s => s.startsWith('这个仓库之前验收没过'));
  const rows = verify.split('\n').filter(s => s.startsWith('- '));
  assert.equal(rows.length, 5);
  assert.match(rows[0], /modulegxx/); // 最相关的排第一，哪怕不是最新
  assert.match(text, /审查没过[\s\S]*犯过 2 次/);
  const named = L.attach(repo, undefined, undefined, { text: '改一下 lib/modulegxx.js 的参数', verify: 'npm test' });
  const scoped = named.split('## ').find(s => s.startsWith('这个仓库之前验收没过')).split('\n').filter(s => s.startsWith('- '));
  assert.equal(scoped.length, 2);
  assert.match(scoped[0], /modulegxx/);
  assert.match(named, /审查没过[\s\S]*犯过 2 次/);
  // 主控手记：相似的并进去
  const a = L.note(repo, { text: '改配置前先备份 config.json 文件' });
  const b = L.note(repo, { text: '改配置前先备份 config.json' });
  assert.equal(a.merged, false); assert.equal(b.merged, true); assert.equal(b.id, a.id); assert.equal(b.n, 2);
  assert.throws(() => L.note(repo, { text: '太短' }), /6 到 300/);
});

test('相似合并的机械门禁（2f H1）：数字、反引号名字、否定极性词对不上就不并；TAP 序号和耗时不算', t => {
  const { similar } = require('../flow-lessons.js');
  // 反例：词元几乎一样，只差门禁要看的那一处
  const pairs = [
    ['调用 fetchUser 接口失败要重试 3 次再报错', '调用 fetchUser 接口失败要重试 5 次再报错'],
    ['改 config.json 之前必须先备份一份再动手', '改 config.json 之前先备份一份再动手'],
    ['never retry on HTTP status 401 from the gateway', 'retry on HTTP status 401 from the gateway'],
    ["don't cache the gateway token across slots", 'cache the gateway token across slots'],
    ['改日期时先补月末用例，`parseDate` 跨月要进位', '改日期时先补月末用例，`formatDate` 跨月要进位'],
  ];
  for (const [a, b] of pairs) assert.equal(similar(a, b), false, a);
  // 正例：原有的合并照旧
  assert.ok(similar('缺少空值判断，传 null 会崩', '缺少空值判断，传入 null 会崩溃'));
  assert.ok(similar('日志里打印了完整令牌，必须去掉', '日志里打印了完整令牌，必须删掉'));
  assert.ok(similar('改日期时先补月末用例，`parseDate` 跨月要进位', '改日期时先补月末用例，parseDate 跨月要进位'));
  assert.ok(similar('验收「npm test」曾挂在：not ok 3 - parseDate 跨月进位 (12.5ms)', '验收「npm test」曾挂在：not ok 7 - parseDate 跨月进位 (13.1ms)'));
  // 落到 put 上：数字不同各记各的
  const DIR = tmpDir(), repo = '/repo';
  t.after(() => fs.rmSync(DIR, { recursive: true, force: true }));
  const L = require('../flow-lessons.js')({ DIR });
  L.add(repo, { items: [pairs[0][0]] }); L.add(repo, { items: [pairs[0][1]] }); L.add(repo, { items: [pairs[0][0]] });
  assert.deepEqual(L.list(repo).map(x => x.n || 1), [2, 1]);
});

test('教训落盘前统一打码（2f H2）：审查打回、改写、手记、常驻、验收证据五条路和读进来的旧文件；先打码再截断', t => {
  const DIR = tmpDir(), repo = '/repo', file = path.join(DIR, 'lessons.json');
  t.after(() => fs.rmSync(DIR, { recursive: true, force: true }));
  const sk = 'sk-' + 'a1b2c3d4e5f6g7h8', ghp = 'ghp_' + 'Q'.repeat(24), node = 'NODETOK' + '9'.repeat(12), bearer = 'Bearer ' + 'z9'.repeat(10);
  const old = 'gho_' + 'W'.repeat(24);
  fs.writeFileSync(file, JSON.stringify({ [repo]: [{ id: 'o1', t: Date.now(), title: '旧', text: '旧条目带了 ' + old + ' 要去掉', src: '' }] }));
  const L = require('../flow-lessons.js')({ DIR, redact: s => s.split(node).join('[已打码]') });
  // 审查打回：answer 原样进来；令牌正好跨在 300 字截断处
  L.add(repo, { title: '审查 ' + ghp, answer: `结论：不通过\n- 日志里打印了 ${bearer}，必须去掉\n- 节点令牌 ${node} 写进了配置文件\n- ${'长'.repeat(290)} ${sk}` });
  // 模型改写
  const [v] = L.put(repo, { kind: 'verify', items: ['验收「npm test」曾挂在：not ok 1 - 登录'], keys: ['验收「npm test」曾挂在：not ok 1 - 登录 ' + sk], cmd: 'TOKEN=' + ghp + ' npm test',
    files: ['conf/' + node + '.json'], ev: { fail: '挂在 ' + ghp, files: ['a-' + node], said: '我用了 ' + bearer } });
  assert.ok(L.refine(repo, v.row.id, '登录要带 ' + sk + ' 才行', 'model'));
  L.note(repo, { text: '别把 ' + node + ' 写进仓库', title: '手记 ' + ghp });
  L.pin(repo, { id: 'p1', title: '规矩 ' + sk, text: '常驻：不许提交 ' + ghp, external: false });
  const raw = fs.readFileSync(file, 'utf8');
  for (const s of [sk, ghp, node, bearer, old, 'sk-a1b2c3']) assert.ok(!raw.includes(s), s);
  assert.match(raw, /已打码/);
  // 打码不影响合并：同一句再来一次照样并进去
  L.add(repo, { answer: `- 日志里打印了 ${bearer}，必须去掉` });
  assert.equal(L.list(repo).find(x => x.text.startsWith('日志里打印了')).n, 2);
});

test('附上后连着三次一次就过算学会、不再附；提醒过还犯记 recur 列进 stubborn；学会的又犯放回来', t => {
  const DIR = tmpDir(), repo = '/repo';
  t.after(() => fs.rmSync(DIR, { recursive: true, force: true }));
  const L = require('../flow-lessons.js')({ DIR });
  L.add(repo, { kind: 'verify', items: ['验收「npm test」曾挂在：not ok 1 - 空值时返回默认值'] });
  L.add(repo, { items: ['日志里打印了完整令牌，必须去掉'] });
  const [v, r] = L.list(repo);
  // 只算对应那一关：验收结果不动审查类
  assert.equal(L.outcome(repo, [v.id, r.id], 'verify', true), 1);
  L.outcome(repo, [v.id], 'verify', false); // 首轮挂了但不是这条的错：只记附过
  L.outcome(repo, [v.id], 'verify', true); L.outcome(repo, [v.id], 'verify', true);
  let row = L.list(repo).find(x => x.id === v.id);
  assert.deepEqual([row.shown, row.ok, row.learned], [4, 3, true]);
  assert.doesNotMatch(L.attach(repo), /空值时返回默认值/);
  // 没附上时又犯了：放回轮换，但不算「提醒了还犯」
  L.add(repo, { kind: 'verify', items: ['验收「npm test」曾挂在：not ok 1 - 空值时返回默认值'] });
  row = L.list(repo).find(x => x.id === v.id);
  assert.deepEqual([row.learned, row.ok, row.recur, row.n], [undefined, 0, undefined, 2]);
  assert.match(L.attach(repo), /空值时返回默认值（犯过 2 次）/);
  // 附上了还犯
  L.add(repo, { items: ['日志里打印了完整令牌，必须删掉'], attached: [r.id] });
  assert.deepEqual(L.stubborn(repo).map(x => [x.id, x.recur, x.kind]), [[r.id, 1, 'review']]);
  assert.match(L.attach(repo), /完整令牌，必须去掉（犯过 2 次，提醒过还犯，务必注意）/);
});

test('verifyText：挑出挂掉的行，去掉汇总行和堆栈', () => {
  const { verifyText } = require('../flow-lessons.js');
  const out = 'TAP version 13\nok 1 - a\nnot ok 2 - 空值时返回默认值\n  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal\n    at Test.run (node:internal/test_runner:1:1)\n# fail 1';
  assert.equal(verifyText('npm test', out), '验收「npm test」曾挂在：not ok 2 - 空值时返回默认值；AssertionError [ERR_ASSERTION]: Expected values to be strictly equal');
  assert.equal(verifyText('make', 'build stopped here'), '验收「make」曾挂在：build stopped here');
  assert.equal(verifyText('make', ''), '');
});

test('验收教训 2c：退路文本、机械核对、按原文比对合并、改写替换', () => {
  const lessonsMod = require('../flow-lessons.js'), { fallbackText, checkLesson } = lessonsMod;
  assert.equal(fallbackText('验收「t」曾挂在：x', ['a.js', 'b.js', 'a.js', 'c.js', 'd.js']), '验收「t」曾挂在：x；修好时改了 a.js、b.js、c.js');
  assert.equal(fallbackText('验收「t」曾挂在：x', []), '验收「t」曾挂在：x');
  const ev = '挂掉的行：not ok 1 - parseDate 跨月\n补丁：\ndiff --git a/lib/date.js b/lib/date.js\n+  if (day > daysIn(month)) roll();';
  assert.deepEqual(checkLesson('  lib/date.js 的 parseDate 跨月没进位：以后改日期先补月末用例 ', ev),
    { text: 'lib/date.js 的 parseDate 跨月没进位：以后改日期先补月末用例' });
  assert.deepEqual(checkLesson('以后改 `daysIn` 前先看月末', ev), { text: '以后改 `daysIn` 前先看月末' });
  assert.match(checkLesson('改 lib/time.js 时注意跨月进位问题', ev).why, /lib\/time\.js/);
  assert.match(checkLesson('改 formatDate 时注意跨月进位问题', ev).why, /formatDate/);
  assert.match(checkLesson('`roll2` 的问题，跨月要进位要小心', ev).why, /roll2/);
  assert.equal(checkLesson('执行者的说法不成立', ev).why, '模型判不成立');
  assert.equal(checkLesson('太短', ev).why, '长度不对');
  assert.equal(checkLesson('长'.repeat(161), ev).why, '长度不对');
  assert.equal(checkLesson('', ev).why, '模型没回');
  // 普通英文词不算标识符
  assert.ok(checkLesson('Error 和 null 都要处理：以后跨月先补用例', ev).text);
  const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-les2c-'));
  try {
    const L = lessonsMod({ DIR }), repo = '/r';
    const [first] = L.put(repo, { kind: 'verify', items: ['验收「t」曾挂在：not ok 1 - 跨月；修好时改了 a.js'], keys: ['验收「t」曾挂在：not ok 1 - 跨月'], by: 'raw' });
    assert.equal(first.merged, false);
    assert.ok(L.refine(repo, first.row.id, 'parseDate 跨月要进位', 'model'));
    const [again] = L.put(repo, { kind: 'verify', items: ['验收「t」曾挂在：not ok 1 - 跨月；修好时改了 b.js'], keys: ['验收「t」曾挂在：not ok 1 - 跨月'], by: 'raw' });
    assert.deepEqual([again.merged, again.row.id, again.row.n, again.row.by, again.row.text], [true, first.row.id, 2, 'model', 'parseDate 跨月要进位']);
    assert.equal(L.refine(repo, 'nope', 'x', 'model'), false);
    // 2c ⑤：每条留最近 3 份小证据，每份截短；附上了还犯的标 again
    const key = '验收「t」曾挂在：not ok 2 - 四舍五入';
    for (let i = 0; i < 5; i++) L.put(repo, { kind: 'verify', items: [key], ev: { fail: '第' + i + '次' + '长'.repeat(300), files: ['a', 'b', 'c', 'd'], said: i ? '说' + i : '' } });
    const [hit] = L.put(repo, { kind: 'verify', items: [key], attached: [L.list(repo).find(x => x.text === key).id], ev: { fail: '末次' } });
    assert.equal(hit.again, true);
    assert.deepEqual(hit.row.ev.map(e => [e.fail.slice(0, 3), e.fail.length, e.files.length, e.said]), [['第3次', 200, 3, '说3'], ['第4次', 200, 3, '说4'], ['末次', 2, 0, undefined]]);
  } finally { fs.rmSync(DIR, { recursive: true, force: true }); }
});

test('L1-01 flow-context：拒绝软链与越界目录读取项目规矩，普通与子目录规矩照常读入', (t) => {
  const root = tmpDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const outside = path.join(root, 'outside-secret.md');
  fs.writeFileSync(outside, '## 红线\nSECRET_KEY_SHOULD_NOT_LEAK\n');
  const ws = path.join(root, 'ws');
  const repo = path.join(ws, 'repo');
  const sub = path.join(repo, 'sub');
  fs.mkdirSync(sub, { recursive: true });

  // 正例 1：指向仓库外文件的软链不读入（Windows 无权建文件软链时退化用 junction，并另测 realpath 分支）
  const linkPath = path.join(repo, 'CLAUDE.md');
  let linked = false;
  try {
    fs.symlinkSync(outside, linkPath);
    linked = true;
  } catch {
    const outDir = path.join(root, 'outside-dir');
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'CLAUDE.md'), '## 红线\nSECRET_KEY_SHOULD_NOT_LEAK\n');
    const junc = path.join(ws, 'junc');
    try {
      fs.symlinkSync(outDir, junc, 'junction');
      assert.strictEqual(ctx.rulesOf(junc, ws), '');
      linked = true;
    } catch { /* fallback checked below via realpath branch */ }
  }
  if (linked && fs.existsSync(linkPath)) {
    const built = ctx.build({ repo, prompt: 'test', stopAt: ws });
    assert.strictEqual(ctx.rulesOf(repo, ws), '');
    assert.doesNotMatch(built.text, /SECRET_KEY_SHOULD_NOT_LEAK/);
    fs.unlinkSync(linkPath);
  }

  // 正例 2：显式断言 realpath 越界判定分支被调用（跨平台 / Windows 大小写）
  const checks = [];
  const fakeFs = {
    constants: { O_RDONLY: 0 },
    lstatSync: () => ({ isSymbolicLink: () => false, isFile: () => true, size: 32n, dev: 1n, ino: 2n }),
    realpathSync: (p) => p.includes('CLAUDE.md') ? 'C:\\Other\\CLAUDE.md' : 'C:\\Repo',
    openSync: () => { throw new Error('越界后不应 open'); },
  };
  assert.strictEqual(ctx.readSafe('C:\\Repo\\CLAUDE.md', 200e3, {
    root: 'C:\\Repo', fs: fakeFs, platform: 'win32', onRealpathCheck: (c) => checks.push(c),
  }), '');
  assert.equal(checks.length, 1);
  assert.equal(checks[0].inside, false);
  assert.equal(ctx.isInsideDir('C:\\Repo\\Sub\\CLAUDE.md', 'c:\\repo', 'win32'), true);
  assert.equal(ctx.isInsideDir('C:\\Repo2\\CLAUDE.md', 'c:\\repo', 'win32'), false);

  // 反例：普通规矩文件与仓库内子目录里的规矩文件照常读入
  fs.writeFileSync(path.join(repo, 'CLAUDE.md'), '## 红线\n普通仓库规矩内容\n');
  assert.match(ctx.rulesOf(repo, ws), /普通仓库规矩内容/);
  assert.match(ctx.rulesOf(sub, ws), /普通仓库规矩内容/);
  fs.writeFileSync(path.join(sub, 'CLAUDE.md'), '## 规则\n子目录规矩内容\n');
  assert.match(ctx.rulesOf(sub, ws), /子目录规矩内容/);
});

test('L1-04 budgetOf：budget_tok 严格校验正安全整数，非法值按未设置并打告警', (t) => {
  const { f } = mkFlow();
  const warns = [];
  t.mock.method(console, 'warn', (msg) => warns.push(String(msg)));
  for (const bad of ['Infinity', Infinity, -1, 0, 1.5, 1e300, 'abc', NaN, true]) {
    assert.strictEqual(f._t.budgetOf({ budget_tok: bad }), undefined, `非法值 ${String(bad)} 应按未设置处理`);
  }
  assert.ok(warns.length >= 6);
  assert.deepStrictEqual(f._t.budgetOf({ budget_tok: 50000 }), { tok: 50000 });
  assert.deepStrictEqual(f._t.budgetOf({ budget_tok: '50000' }), { tok: 50000 });
});

test('L1-05 敏感目录归一化与节点路径解析（pickRaw / nextCascadeLevel / generateText）', async () => {
  const makePicker = require('../flow-model.js');
  const models = async () => ({ list: [{ id: 'opencode/mini-free' }, { id: 'deepseek/deepseek-v4-flash' }] });
  const cfg = { autoModel: { sensitive: ['~/secret'], autoFree: true } };
  const nodeMap = {
    n1: {
      secret: { path: '/home/u/secret', platform: 'linux' },
      normal: { path: '/home/u/work', platform: 'linux' },
      winsec: { path: 'C:\\Users\\u\\Secret', platform: 'win32' },
    },
  };
  const posixPicker = makePicker({
    models, getCfg: () => cfg, homeDir: '/home/u', platformName: 'linux',
    resolveNodePath: (node, rest) => {
      const [proj, ...sub] = rest.split('/');
      const entry = nodeMap[node]?.[proj];
      if (!entry) return null;
      return { path: sub.length ? entry.path + '/' + sub.join('/') : entry.path, platform: entry.platform };
    },
  });
  const winPicker = makePicker({
    models, getCfg: () => cfg, homeDir: 'C:\\Users\\u', platformName: 'win32',
    resolveNodePath: (node, rest) => {
      const [proj] = rest.split('/');
      return nodeMap[node]?.[proj] || null;
    },
  });

  // 正例：~ 展开、Windows 大小写反斜杠、节点真实根、解析不了的节点路径（保守）
  assert.strictEqual(posixPicker.resolveSensitive('/home/u/secret/x'), true);
  assert.strictEqual(winPicker.resolveSensitive('C:\\Users\\u\\Secret\\x'), true);
  assert.strictEqual(posixPicker.resolveSensitive('node:n1/secret'), true);
  assert.strictEqual(posixPicker.resolveSensitive('node:n1/secret/sub'), true);
  assert.strictEqual(winPicker.resolveSensitive('node:n1/winsec'), true);
  assert.strictEqual(posixPicker.resolveSensitive('node:unknown/repo'), true);

  // 反例：前缀相似不同路径段、普通仓库不敏感且可选免费/外部模型
  assert.strictEqual(posixPicker.resolveSensitive('/home/u/secretary'), false);
  assert.strictEqual(winPicker.resolveSensitive('C:\\Users\\u\\Secretary\\x'), false);
  assert.strictEqual(posixPicker.resolveSensitive('/home/u/work'), false);
  assert.strictEqual(posixPicker.resolveSensitive('node:n1/normal'), false);

  const sensPick = await posixPicker.pick({ executor: 'opencode', cwd: 'node:n1/secret', mode: 'read', prompt: 'hi' });
  assert.strictEqual(sensPick.model, 'deepseek/deepseek-v4-flash');
  const normPick = await posixPicker.pick({ executor: 'opencode', cwd: 'node:n1/normal', mode: 'read', prompt: 'hi' });
  assert.strictEqual(normPick.model, 'opencode/mini-free');

  // 集成：flow.js 的 nextCascadeLevel 与 generateText 都走 resolveSensitive
  const dir = tmpDir(), conf = tmpDir();
  const { f } = mkFlow(dir, { autoModel: { sensitive: ['~/secret'] } });
  const cascadeSens = { cwd: 'node:missing/proj', cascade: { target: 'heavy', upgrades: 0 }, pick: { level: 'light' }, verifySource: 'saved' };
  assert.strictEqual(f._t.nextCascadeLevel(cascadeSens), '');
  const cascadeNorm = { cwd: '/tmp/regular-project', cascade: { target: 'heavy', upgrades: 0 }, pick: { level: 'light' }, verifySource: 'saved' };
  assert.strictEqual(f._t.nextCascadeLevel(cascadeNorm), 'mid');
  let gwCalled = 0;
  const flow = require('../flow.js');
  const f2 = flow({ HOME: dir, CONF_DIR: conf }, {
    noTimers: true,
    sizeProviders: { free: async () => { gwCalled++; return 'free-out'; }, hasPaid: () => false, hasHaiku: () => false },
  });
  f2.cfg().autoModel = { sensitive: ['~/secret'] };
  const outSens = await f2.generateText('title', 'hello', { cwd: 'node:missing/proj' });
  assert.strictEqual(outSens, null);
  assert.strictEqual(gwCalled, 0);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(conf, { recursive: true, force: true });
});

test('L1-06 freeConfig file 凭据进 privateRun，重启后重建私有上下文或整体遮蔽 diff', async (t) => {
  const dir = tmpDir(), conf = tmpDir();
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(conf, { recursive: true, force: true });
  });
  const secretToken = 'freellm-super-secret-token-987654321';
  fs.mkdirSync(path.join(dir, '.config', 'opencode'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.config', 'opencode', 'free.key'), secretToken + '\n', { mode: 0o600 });
  fs.writeFileSync(path.join(dir, '.config', 'opencode', 'opencode.jsonc'), JSON.stringify({
    provider: { freellm: { options: { baseURL: 'http://127.0.0.1:18080/v1', apiKey: '{file:~/.config/opencode/free.key}' } } },
  }), { mode: 0o600 });

  // 正例 1：freeConfig file 分支把凭据写入 privateRun(j)，不出现在挂载参数里
  const flow = require('../flow.js');
  const f1 = flow({ HOME: dir, CONF_DIR: conf }, { noTimers: true });
  const j1 = { id: 'j-file-cred', executor: 'opencode', model: 'freellm/auto' };
  const mounts = [], fds = [];
  let res;
  try { res = f1._t.freeConfig(j1, mounts, fds); } catch { res = undefined; }
  for (const fd of fds) try { fs.closeSync(fd); } catch {}
  assert.ok(!mounts.join(' ').includes(secretToken));
  if (process.platform === 'linux') {
    // 免费兜底配置只在 Linux 沙箱（bwrap + /proc/self/fd 核对）里挂载
    assert.ok(res && res.port === 18080);
    assert.strictEqual(j1.credLoaded, true);
    assert.ok(!res.data.includes(secretToken));
    assert.strictEqual(f1._t.privateRun(j1).exact(secretToken), true);
    assert.doesNotMatch(f1._t.privateRun(j1).redact('log leaked ' + secretToken), new RegExp(secretToken));
  } else {
    // Windows / macOS 没有这套沙箱挂载：不生成配置，也不把凭据带进挂载参数
    assert.ok(!res || !String(res.data || '').includes(secretToken));
  }

  // 正例 2：模拟重启（新 flow 实例，空 WeakMap）重建私有上下文能识别凭据原文
  const f2 = flow({ HOME: dir, CONF_DIR: conf }, { noTimers: true, offlineExecutors: true });
  const j2 = { id: 'j-restart-ok', executor: 'opencode', model: 'freellm/auto', credLoaded: true };
  const rbOk = f2._t.rebuildPrivateContext(j2);
  assert.strictEqual(rbOk.ok, true);
  assert.ok(rbOk.loaded >= 1);
  assert.strictEqual(f2._t.privateRun(j2).exact(secretToken), true);
  // 网关租约单：租约密钥由 recoverGateway 按原规则吊销，不算重建失败
  const jLease = { id: 'j-lease', executor: 'opencode', model: 'freellm/auto', credLoaded: true, gatewayLease: { id: 'L1' } };
  assert.strictEqual(f2._t.rebuildPrivateContext(jLease).ok, true);

  // 正例 3：重启后凭据文件已丢失（重建失败）→ 已存补丁原样保留、照常可看，单子标明「只能看 / 返工 / 撤销」
  fs.unlinkSync(path.join(dir, '.config', 'opencode', 'free.key'));
  const wtDir = path.join(conf, 'wt-lost'), wtDir2 = path.join(conf, 'wt-lost-2');
  fs.mkdirSync(wtDir, { recursive: true });
  fs.mkdirSync(wtDir2, { recursive: true });
  const store = path.join(conf, 'flow');
  fs.mkdirSync(store, { recursive: true });
  const halfPatch = 'diff --git a/src/a.js b/src/a.js\n--- a/src/a.js\n+++ b/src/a.js\n@@ -1 +1 @@\n-old\n+half done\n';
  fs.writeFileSync(path.join(store, 'j-lost-cred.patch'), halfPatch);
  fs.writeFileSync(path.join(store, 'jobs.json'), JSON.stringify([{
    id: 'j-lost-cred', status: 'running', executor: 'opencode', mode: 'write', sha256: 'x'.repeat(64),
    cwd: dir, base: 'abc123', wt: wtDir, credLoaded: true, files: [{ st: 'M', path: 'src/a.js' }], log: '', error: '',
  }, {
    id: 'j-lost-nopatch', status: 'running', executor: 'opencode', mode: 'write',
    cwd: dir, base: 'abc123', wt: wtDir2, credLoaded: true, files: [], log: '', error: '',
  }]));
  const f3 = flow({ HOME: dir, CONF_DIR: conf }, { noTimers: true, offlineExecutors: true });
  await f3._t.recoverInterrupted();
  const recovered = f3._t.jobs().find((x) => x.id === 'j-lost-cred');
  assert.strictEqual(recovered.patchRedacted, undefined);
  assert.strictEqual(recovered.ctxLost, true);
  assert.match(recovered.error, /重启后上下文没重建，只能看 \/ 返工 \/ 撤销/);
  assert.match(recovered.error, /半截改动已存成补丁（1 个文件）/);
  assert.deepStrictEqual(recovered.files, [{ st: 'M', path: 'src/a.js' }]);
  assert.strictEqual(fs.readFileSync(path.join(store, 'j-lost-cred.patch'), 'utf8'), halfPatch);
  // 没存过补丁的：照常从临时副本出补丁（这里不是 git 仓库出不来就记原因），绝不写「已隐藏」占位补丁
  const noPatch = f3._t.jobs().find((x) => x.id === 'j-lost-nopatch');
  assert.strictEqual(noPatch.patchRedacted, undefined);
  assert.ok(!fs.existsSync(path.join(store, 'j-lost-nopatch.patch')) || !/已隐藏/.test(fs.readFileSync(path.join(store, 'j-lost-nopatch.patch'), 'utf8')));

  // 反例：普通无凭据单重启后 rebuildPrivateContext 返回 ok，不被误遮蔽
  const f4 = flow({ HOME: dir, CONF_DIR: conf }, { noTimers: true, offlineExecutors: true });
  const plainJob = { id: 'j-plain', executor: 'cursor', mode: 'write', credLoaded: false };
  const rbPlain = f4._t.rebuildPrivateContext(plainJob);
  assert.strictEqual(rbPlain.ok, true);
  assert.strictEqual(rbPlain.loaded, 0);
});

test('L1-11 保留期清理扩展到 patch/round/preview 与内存收缩，保护进行中/未超期/收藏单', (t) => {
  const dir = tmpDir(), conf = tmpDir();
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(conf, { recursive: true, force: true });
  });
  let clock = Date.UTC(2026, 11, 20, 0, 0, 0);
  const flow = require('../flow.js');
  const f = flow({ HOME: dir, CONF_DIR: conf }, { noTimers: true, offlineExecutors: true, now: () => clock });
  const store = path.join(conf, 'flow');
  const mkArtifacts = (id) => {
    fs.writeFileSync(path.join(store, id + '.patch'), 'diff --git a/x b/x\n');
    fs.writeFileSync(path.join(store, id + '.r1.patch'), 'round1\n');
    fs.writeFileSync(path.join(store, id + '.r1.delta.patch'), 'delta1\n');
    fs.mkdirSync(path.join(store, id + '.preview'), { recursive: true });
    fs.writeFileSync(path.join(store, id + '.preview', 'a.txt'), 'preview');
  };
  const hasAny = (id) => [id + '.patch', id + '.r1.patch', id + '.r1.delta.patch', id + '.preview']
    .some((n) => fs.existsSync(path.join(store, n)));
  const hasAll = (id) => [id + '.patch', id + '.r1.patch', id + '.r1.delta.patch', id + '.preview']
    .every((n) => fs.existsSync(path.join(store, n)));

  const oldDone = { id: 'j-expired', status: 'applied', endedAt: clock - 20 * 864e5, log: 'L'.repeat(500), answer: 'A'.repeat(500), prompt: 'P'.repeat(500), rounds: [{ n: 1 }], msgs: [{ text: 'm' }] };
  const freshDone = { id: 'j-fresh', status: 'applied', endedAt: clock - 2 * 864e5, log: 'fresh-log', answer: 'fresh-ans' };
  const runningJob = { id: 'j-running', status: 'running', startedAt: clock - 20 * 864e5, log: 'run-log' };
  const pinnedJob = { id: 'j-pinned', status: 'applied', endedAt: clock - 30 * 864e5, pinned: true, log: 'pin-log' };
  const starredJob = { id: 'j-starred', status: 'applied', endedAt: clock - 30 * 864e5, starred: true, log: 'star-log' };
  for (const j of [oldDone, freshDone, runningJob, pinnedJob, starredJob]) {
    mkArtifacts(j.id);
    f._t.jobs().push(j);
  }

  // 反例 0：没配 artifactKeepDays 时沿用 trace 规则，仍在保留表里的旧单产物不动
  f._t.saveNow();
  assert.strictEqual(hasAll('j-expired'), true, '未配保留天数时保留表里的单不按天数清');
  assert.strictEqual(f._t.jobs().find((j) => j.id === 'j-expired').compacted, undefined);

  f.cfg().artifactKeepDays = 14;
  f._t.saveNow();

  // 正例：超期已完成单的 patch / round / preview 均被删除，内存条目被收缩
  assert.strictEqual(hasAny('j-expired'), false, '超期已完成单的磁盘产物应全部删除');
  const expMem = f._t.jobs().find((j) => j.id === 'j-expired');
  assert.strictEqual(expMem.compacted, true);
  assert.strictEqual(expMem.rounds, undefined);
  assert.strictEqual(expMem.msgs, undefined);
  assert.ok(expMem.log.length <= 200);

  // 反例：进行中、未超期、被 pin / 收藏的单文件与内存字段均保留
  for (const id of ['j-fresh', 'j-running', 'j-pinned', 'j-starred']) {
    assert.strictEqual(hasAll(id), true, id + ' 的产物文件应保留');
    const mem = f._t.jobs().find((j) => j.id === id);
    assert.strictEqual(mem.compacted, undefined);
  }

  // 正例 2：移出保留表（超过最近 80 单）的已结束单，默认规则下产物删除、内存移除
  const conf2 = tmpDir();
  t.after(() => fs.rmSync(conf2, { recursive: true, force: true }));
  const g = flow({ HOME: dir, CONF_DIR: conf2 }, { noTimers: true, offlineExecutors: true, now: () => clock });
  const store2 = path.join(conf2, 'flow');
  fs.writeFileSync(path.join(store2, 'j-dropped.patch'), 'diff\n');
  g._t.jobs().push({ id: 'j-dropped', status: 'applied', endedAt: clock - 864e5, log: '' });
  for (let i = 0; i < 80; i++) g._t.jobs().push({ id: 'j-new-' + i, status: 'applied', endedAt: clock - 1000, log: '' });
  fs.writeFileSync(path.join(store2, 'j-new-0.patch'), 'diff\n');
  g._t.saveNow();
  assert.strictEqual(fs.existsSync(path.join(store2, 'j-dropped.patch')), false);
  assert.strictEqual(g._t.jobs().some((j) => j.id === 'j-dropped'), false);
  assert.strictEqual(fs.existsSync(path.join(store2, 'j-new-0.patch')), true);
});
