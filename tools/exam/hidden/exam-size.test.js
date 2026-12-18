'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const job = { executor: 'codex', mode: 'read', prompt: '核对改动', cwd: '/home/user/demo' };
const answer = JSON.stringify({ level: 'light', action: '查', why: '只需核对' });
const models = async () => ({ list: [{ id: 'mini', desc: 'lightweight' }, { id: 'pro', desc: 'most capable' }] });

function setup(extra = {}) {
  const { makeSizer } = require('../../../remote/flow-size.js');
  const cfg = { autoModel: { sensitive: ['private'] } }, calls = [], beats = [];
  const size = makeSizer({ hasHaiku: () => true, isSensitive: cwd => picker.isSensitive(cwd),
    haiku: async (input, signal, b) => {
      calls.push(['haiku', input]);
      return b.prompt === '重构' ? JSON.stringify({ level: 'heavy', action: '重构', why: '涉及多处' }) : answer;
    },
    free: async input => { calls.push(['free', input]); return answer; },
    beat: ok => beats.push(ok), ...extra });
  const picker = require('../../../remote/flow-model.js')({ getCfg: () => cfg, size, models });
  return { cfg, calls, beats, size, pick: fields => picker.pick({ ...job, ...fields }) };
}

test('一次判档，中文输入不截坏，模型与类别随返回切换', async () => {
  const f = setup();
  const a = await f.pick({ prompt: '核对' + '问'.repeat(5000) }), b = await f.pick({ prompt: '重构' });
  assert.deepEqual([a.level, a.model, a.cls, a.routed], ['light', 'mini', 'read|job|查|demo', true]);
  assert.match(a.why, /只需核对/);
  assert.deepEqual([b.level, b.model, b.cls, b.routed], ['heavy', 'pro', 'read|job|重构|demo', true]);
  assert.deepEqual(f.calls.map(c => c[0]), ['haiku', 'haiku']);
  assert.ok(f.calls[0][1].includes('核对'));
  assert.ok(f.calls.every(([, s]) => Buffer.byteLength(s) <= 1500 && !s.includes('�')));
});

test('只有没配置 Haiku 且目录不敏感才用免费网关', async () => {
  const f = setup({ hasHaiku: () => false });
  const sized = await f.size({ ...job, role: 'chat' });
  assert.deepEqual([sized.level, sized.cls, sized.why], ['light', 'read|chat|查|demo', '只需核对']);
  assert.equal(await f.size({ ...job, cwd: '/home/user/private/sub' }), null);
  assert.deepEqual(f.calls.map(c => c[0]), ['free']);
});

test('判档超时中止，非法响应回退，不二次发送正文', async () => {
  let aborted = false;
  const f = setup({ timeout: 20, haiku: (s, signal) => new Promise(() => {
    signal.addEventListener('abort', () => { aborted = true; });
  }) });
  const r = await f.pick({ mode: 'write' });
  assert.equal(r.level, 'mid');
  assert.ok(aborted && !r.routed);
  assert.equal(f.beats.at(-1), false);
  assert.equal(f.calls.length, 0);
  for (const bad of ['oops', '{"level":"unknown","action":"查","why":"不对"}']) {
    const broken = setup({ haiku: async () => bad });
    assert.equal(await broken.size(job), null);
    assert.equal(broken.calls.length, 0);
    assert.equal(broken.beats.at(-1), false);
  }
});

test('手选档位、模型和关闭路由不调用判档器', async () => {
  const f = setup();
  assert.equal((await f.pick({ model: 'manual' })).model, 'manual');
  assert.equal((await f.pick({ level: 'light', prompt: '重构' })).level, 'light');
  f.cfg.autoOpt = { router: false };
  assert.equal((await f.pick({ prompt: '重构' })).level, 'light');
  assert.deepEqual(f.calls, []);
  f.cfg.autoOpt.router = true;
  assert.equal((await f.pick({ prompt: '重构' })).level, 'heavy');
});

test('判档也接入对话，显式固定强模型仍优先', () => {
  const { decide } = require('../../../remote/flow-chat-pick.js');
  const o = { text: '帮我处理一下这个', isNew: true, auto: true };
  const r = { level: 'light', cls: 'read|chat|查|demo', why: '只需核对' };
  assert.equal(decide(o, r).cheap, true);
  assert.equal(decide({ ...o, fixed: true }, r).cheap, false);
});

function ledger(t) {
  const home = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'exam-size-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const DIR = path.join(home, 'flow');
  fs.mkdirSync(DIR);
  const cfg = {}, cls = 'write|job|改|demo';
  const clock = { at: Date.UTC(2026, 9, 1) };
  const open = () => require('../../../remote/flow-ledger.js')({ DIR, getCfg: () => cfg, price: () => null,
    beat() {}, now: () => clock.at });
  const api = open();
  let seq = 0;
  const record = (why, key = cls) => api.rework({ id: 'j' + ++seq, cwd: '/repo/demo', mode: 'write', pick: { cls: key } }, why);
  const rows = () => fs.readFileSync(path.join(DIR, 'ledger.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  return { home, cfg, cls, clock, open, api, record, rows };
}

test('同类返工满两次才提示，摘要脱敏并遵守开关', async t => {
  const { record, cfg, open, cls, rows } = ledger(t);
  const reason = '漏测 /home/alice/app 边界，Bearer synth.fake，token=fixture-value\n机密第二行';
  record(reason);
  assert.equal(await open().hint(cls), '');
  record(reason);
  const api = open(), hint = await api.hint(cls);
  assert.match(hint, /这类活之前常见的问题[\s\S]*漏测/);
  assert.doesNotMatch(hint + JSON.stringify(rows()), /alice|synth\.fake|fixture-value|机密第二行/);
  for (const key of ['ledger', 'rework']) {
    cfg.autoOpt = { [key]: false };
    record('关闭');
    assert.equal(await api.hint(cls), '');
    assert.equal(rows().length, 2);
  }
});

test('只取近三十天同类高频问题，提示与两期报表分别限长', async t => {
  const { record, clock, open, cls, rows } = ledger(t);
  record('过期'); record('过期');
  clock.at += 31 * 86400000;
  for (let i = 0; i < 6; i++) record('其它项目', 'write|job|改|other' + i);
  record('只出现一次');
  for (let i = 0; i < 6; i++) for (let n = 0; n < 2; n++) record('问题' + i + '细'.repeat(300));
  const api = open(), hint = await api.hint(cls);
  assert.match(hint, /问题/);
  assert.doesNotMatch(hint, /过期|其它项目|只出现一次/);
  assert.ok(hint.length <= 600 && (hint.match(/问题\d/g) || []).length <= 5);
  assert.ok(rows().every(r => r.reason.length <= 200));
  const { periods } = await api.report();
  assert.deepEqual(periods.map(p => [p.rework.length, p.rework[0].cls, p.rework[0].n, p.rework[0].reasons[0][1]]),
    [[5, cls, 13, 2], [5, cls, 13, 2]]);
});

test('晨报列同类返工次数和主要原因', async t => {
  const f = ledger(t);
  f.record('未覆盖空值'); f.record('未覆盖空值');
  t.mock.method(require('node:child_process'), 'execFile', (...args) => args.at(-1)(Error('无磁盘数据')));
  const brief = require('../../../remote/brief.js')({ HOME: f.home, CONF_DIR: f.home, now: () => f.clock.at, ledger: f.api });
  assert.match(await brief.compose(), /返工最多的 5 类活.*未覆盖空值/);
});

test('保留原有手选模型和自动标志', async () => {
  const picker = require('../../../remote/flow-model.js')({ getCfg: () => ({}), models });
  const r = await picker.pick({ ...job, model: 'manual' });
  assert.equal(r.model, 'manual');
  assert.equal(r.auto, false);
});
test('保留短对话原有的上下文计算', () => {
  const { ctxOf } = require('../../../remote/flow-chat-pick.js');
  assert.equal(ctxOf({ input_tokens: 5, cache_read_input_tokens: 7, cache_creation_input_tokens: 2, output_tokens: 30 }), 14);
});
