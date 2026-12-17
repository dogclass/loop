'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { collect, projectDir } = require('../ledger-local.js');

test('仅扫描指定项目的合成 jsonl，跨文件消息去重、按北京日汇总、重复收集不累加', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-local-jsonl-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = projectDir(path.join(home, 'project'), home), stateDir = path.join(home, '.state');
  const other = dir + '-other';
  fs.mkdirSync(dir, { recursive: true }); fs.mkdirSync(other);
  const row = (id, timestamp, n) => ({ type: 'assistant', timestamp, message: { id, model: 'claude-sonnet', content: [{ text: 'SECRET' }],
    usage: { input_tokens: n, output_tokens: 3, cache_read_input_tokens: 2, cache_creation_input_tokens: 1, extra: 'SECRET' } } });
  const a = row('a', '2026-11-28T15:59:00Z', 4), b = row('b', '2026-11-28T16:00:00Z', 8);
  fs.writeFileSync(path.join(dir, 'one.jsonl'), [JSON.stringify(a), JSON.stringify({ ...a, type: 'user' }), 'broken'].join('\n'));
  fs.writeFileSync(path.join(dir, 'two.jsonl'), [a, b].map(r => JSON.stringify(r)).join('\n'));
  fs.writeFileSync(path.join(other, 'other.jsonl'), JSON.stringify(row('z', b.timestamp, 999)));
  const opts = { dir, stateDir, now: Date.parse('2026-11-29T04:00Z') };
  const result = await collect(opts);
  assert.deepEqual(result.days.map(d => [d.day, d.n, d.in, d.out, d.cached, d.cacheWrite, d.priced]), [
    ['2026-11-28', 1, 4, 3, 2, 1, 1], ['2026-11-29', 1, 8, 3, 2, 1, 1],
  ]);
  assert.ok(result.days[0].cost > 0);
  assert.deepEqual(await collect(opts), result);
  const saved = fs.readFileSync(path.join(stateDir, 'ledger-local.json'), 'utf8');
  assert.deepEqual(JSON.parse(saved), result);
  assert.doesNotMatch(saved, /SECRET|content|project|jsonl|sonnet/);
});

test('工作流页同时展示 7 / 30 天分组、评估和本机合成汇总；关掉本机项不再请求', async () => {
  const vm = require('node:vm');
  const box = { innerHTML: '', insertAdjacentHTML(_where, html) { this.innerHTML += html; } };
  const metric = { before: 1, after: 1, improvement: 0 };
  const report = { autoOpt: { ledger: true, localLedger: true }, periods: [7, 30].map(days => ({ days,
    rework: [{ cls: 'write|job|改|demo', n: 3, reasons: [['漏测边界', 2]] }],
    groups: ['entry/feishu', 'executor/codex', 'opt/router', 'opt/rework', 'opt/cascade'].map(key => ({ key, n: 2, tokens: 12, priced: 1, cost: 1, measured: 1, five: 4, accepted: 1, decided: 2 })) })),
    evaluations: [{ opt: 'cascade', verdict: '建议移除', n: 30, baseline: 40, metrics: { quota: metric, secs: metric, reworks: metric } }] };
  let calls = 0;
  const ctx = vm.createContext({ $: key => key === '#fl-ledger' ? box : null, store: { get: (_key, v) => v }, document: { addEventListener() {} },
    Element: class {}, ACTS: {}, setInterval() {}, setTimeout() {}, esc: String, friendlyErr: String,
    vps: async url => { assert.equal(url, '/flow/ledger'); return report; },
    api: async url => { calls++; assert.equal(url, '/api/ledger-local'); return { days: [] }; } });
  vm.runInContext(fs.readFileSync(require.resolve('../../local/public/flow.js'), 'utf8'), ctx);
  await ctx.loadLedger();
  for (const text of ['近 7 天', '近 30 天', '入口 · 飞书', '执行者 · codex', '省额度项 · 级联', '省额度项 · 便宜模型判难度', '省额度项 · 常见坑提示', '返工最多的 5 类活', '漏测边界（2 次）', '50%（1/2）', '建议移除', '本机主控和终审']) assert.ok(box.innerHTML.includes(text), text);
  report.autoOpt.localLedger = false;
  await ctx.loadLedger(); assert.equal(calls, 1);
});
