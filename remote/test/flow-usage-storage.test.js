'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const usage = require('../flow-usage.js');
const { writeText } = require('../jsonfile.js');

function fixture(t, initial) {
  const CONF_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-storage-'));
  t.after(() => fs.rmSync(CONF_DIR, { recursive: true, force: true, maxRetries: 3 }));
  const dir = path.join(CONF_DIR, 'flow');
  fs.mkdirSync(dir);
  const file = path.join(dir, 'usage.jsonl');
  assert.equal(writeText(file, initial), true);
  const open = () => usage({ CONF_DIR });
  const get = () => fs.readFileSync(file, 'utf8').trim().split('\n');
  const beat = () => require('../flow-beat.js')({ CONF_DIR }).state();
  const fault = { file: '' };
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === fault.file) throw Object.assign(Error('disk'), { code: 'ENOSPC' });
    rename(from, to);
  });
  return { file, dir, open, get, beat, fault, events: path.join(CONF_DIR, 'events.jsonl') };
}

const row = id => ({ id, kind: 'job', executor: 'codex', status: 'done', t: Date.now() });
const line = obj => JSON.stringify(obj) + '\n';
const old = line({ ...row('过期'), t: 1 });
test('机制效果分档和总数同口径：失败、冲突、多轮和被返工都算，没写档位不猜，按每项两组各五单出比例', async t => {
  const job = (id, fields) => ({ ...row(id), files: 1, rounds: 1, les: true, ctx: false, pre: true, ...fields });
  const records = [
    ...Array.from({ length: 10 }, (_, i) => job('轻' + i, { level: 'light', les: i < 5, ctx: i < 4, pre: i >= 5,
      rounds: i === 0 ? 2 : 1, status: i === 5 ? 'conflict' : 'applied' })),
    ...Array.from({ length: 9 }, (_, i) => job('中' + i, { level: 'mid', les: i < 5, ctx: i < 4, pre: i < 5 })),
    job('重', { level: 'heavy', files: 0, status: 'failed' }),
    job('老记录', { model: 'heavy', parent: '轻6' }),
    job('空档', { level: '', les: false, pre: false }),
    job('其他档位', { level: 'vision', status: 'failed' }),
    job('只读', { level: 'light', files: 0 }),
    job('审查', { level: 'heavy', role: 'review' }),
    { ...row('没有对照字段'), level: 'light', files: 1 },
    job('上周的单', { level: 'mid', t: usage._t.weekStart(Date.now()) - 1 }),
  ];
  const f = fixture(t, records.map(line).join(''));
  const [w, previous] = (await f.open().summary(2)).weeks;
  const { mech, mechByLevel: levels } = w.ex;
  assert.deepEqual(levels.light.les, { y: { n: 5, bad: 1 }, n: { n: 5, bad: 2 } });
  assert.deepEqual(levels.mid.ctx, { y: { n: 4, bad: 0 }, n: { n: 5, bad: 0 } });
  assert.deepEqual(levels.heavy.pre, { y: { n: 1, bad: 1 }, n: { n: 0, bad: 0 } });
  assert.deepEqual(levels.unknown.les, { y: { n: 2, bad: 1 }, n: { n: 1, bad: 0 } });
  assert.equal(previous.ex.mechByLevel.mid.pre.y.n, 1);
  assert.match(previous.text, /机制效果：踩坑清单 有 1 单不顺 0%（没有对照），预审 有 1 单不顺 0%（没有对照）\n/);
  for (const name of ['轻档', '中档', '重档', '未分档']) {
    const rowText = previous.text.split('\n').find(s => s.startsWith(name));
    assert.match(rowText, /样本不够/);
    assert.doesNotMatch(rowText, /%/);
  }
  for (const k of ['les', 'ctx', 'pre']) for (const g of ['y', 'n']) for (const count of ['n', 'bad']) {
    assert.equal(Object.values(levels).reduce((sum, level) => sum + level[k][g][count], 0), mech[k][g][count]);
  }
  assert.match(w.text, /机制效果：[^\n]+\n分档看不顺率/);
  assert.match(w.text, /轻档（10 单）：踩坑清单 20% \/ 40%，开工须知 样本不够，预审 40% \/ 20%/);
  for (const name of ['中档', '重档', '未分档']) {
    const text = w.text.split('\n').find(s => s.startsWith(name));
    assert.match(text, /样本不够/);
    assert.doesNotMatch(text, /%/);
  }
  assert.doesNotMatch(w.text, /\b(?:mech|level|light|mid|heavy|unknown|ctx|les|pre)\b/);
});

test('三项机制都没附过的一周，和加分档之前一样整段不出机制效果', async t => {
  const cur = usage._t.weekStart(Date.now());
  const f = fixture(t, line({ ...row('上周'), t: cur - 3600e3, files: 1, pre: false, ctx: false, les: false }));
  await f.open().weekly(cur + 10 * 3600e3);
  const { msg } = JSON.parse(fs.readFileSync(f.events, 'utf8'));
  assert.doesNotMatch(msg, /机制效果|分档看不顺率|样本不够/);
});

test('周报内容很多时，500 字的提醒也放得下四档和完整的有无对照', async t => {
  const cur = usage._t.weekStart(Date.now());
  const records = ['light', 'mid', 'heavy', ''].flatMap(level => Array.from({ length: 10 }, (_, i) => ({
    ...row(level + i), t: cur - 3600e3, files: 1, level, title: '测试任务📄'.repeat(6), secs: 120, executor: 'runner' + i,
    pre: i < 5, ctx: i < 5, les: i < 5, status: i < 5 ? 'failed' : 'done',
  })));
  const f = fixture(t, records.map(line).join('')), u = f.open();
  const report = (await u.summary(2)).weeks[1].text;
  assert.ok(report.length > 500);
  await u.weekly(cur + 10 * 3600e3);
  const { msg } = JSON.parse(fs.readFileSync(f.events, 'utf8'));
  assert.ok(msg.length <= 500);
  assert.equal(Buffer.from(msg).toString(), msg);
  assert.equal(msg.slice(msg.indexOf('机制效果')), report.slice(report.indexOf('机制效果')));
  assert.match(msg, /未分档（10 单）：.*预审 100% \/ 0%/);
});

test('暂停清理时两个实例并发追加，清理结束后按顺序全部保留，查询等候已开始的写入', async t => {
  const f = fixture(t, old + line(row('原有')));
  const open = fs.promises.open;
  let release, pause;
  const ready = new Promise(resolve => { pause = resolve; });
  const wait = new Promise(resolve => { release = resolve; });
  t.mock.method(fs.promises, 'open', async (file, ...args) => {
    const fd = await open(file, ...args);
    if (String(file).startsWith(f.file + '.')) { pause(); await wait; }
    return fd;
  });
  const first = f.open();
  await ready;
  const a = first.record(row('追加一'));
  const second = f.open();
  const b = second.record(row('追加二'));
  const result = second.summary(1);
  assert.deepEqual(f.get().map(x => JSON.parse(x).id), ['过期', '原有']);
  release();
  assert.deepEqual(await Promise.all([a, b]), [true, true]);
  assert.equal((await result).weeks[0].rows[0].n, 3);
  assert.deepEqual(f.get().map(x => JSON.parse(x).id), ['原有', '追加一', '追加二']);
});

test('清理改名失败保留原件，追加报错有失败心跳，后续仍能追加', async t => {
  const f = fixture(t, old + line(row('原有')));
  f.fault.file = f.file;
  const u = f.open();
  await u.summary();
  assert.equal(f.get().length, 2);
  assert.equal(fs.readdirSync(f.dir).filter(x => x.endsWith('.tmp')).length, 0);
  assert.match(f.beat()['usage-store'].note, /清理用量失败/);
  const append = fs.appendFile;
  let fail = true;
  t.mock.method(fs, 'appendFile', (...args) => fail ? args.at(-1)(Object.assign(Error(), { code: 'EIO' })) : append(...args));
  assert.equal(await u.record(row('失败')), false);
  assert.match(f.beat()['usage-store'].note, /追加用量失败.*EIO/);
  fail = false;
  assert.equal(await u.record(row('恢复')), true);
  assert.equal(f.beat()['usage-store'].ok, true);
  assert.deepEqual(f.get().map(x => JSON.parse(x).id), ['过期', '原有', '恢复']);
});

test('日志坏行和半截尾行被跳过保留，过期行仍被清理，且不吞掉下一笔', async t => {
  const f = fixture(t, old + 'bad\n{"t":');
  const u = f.open();
  await u.summary();
  assert.equal(f.beat()['usage-store'].ok, false);
  assert.match(f.beat()['usage-store'].note, /跳过 2 行损坏记录/);
  await u.record(row('新记录'));
  assert.deepEqual(f.get().slice(0, 2), ['bad', '{"t":']);
  assert.equal(JSON.parse(f.get()[2]).id, '新记录');
});

test('周报写出后标记失败，重开实例按事件编号补存，避免重复提醒', async t => {
  const cur = usage._t.weekStart(Date.now());
  const f = fixture(t, line({ ...row('上周'), t: cur - 3600e3 }));
  const marker = path.join(f.dir, 'usage-state.json');
  f.fault.file = marker;
  await f.open().weekly(cur + 10 * 3600e3);
  assert.equal(f.beat().weekly.ok, false);
  assert.match(f.beat().weekly.note, /标记保存失败/);
  assert.equal(fs.existsSync(marker), false);
  const ev = fs.readFileSync(f.events, 'utf8');
  assert.equal(JSON.parse(ev).sid, 'usage-' + cur);
  f.fault.file = '';
  await f.open().weekly(cur + 11 * 3600e3);
  assert.equal(f.beat().weekly.ok, true);
  assert.equal(JSON.parse(fs.readFileSync(marker, 'utf8')).sent, cur);
  assert.equal(fs.readFileSync(f.events, 'utf8'), ev);
});

test('没有单跳记录的周：文字和结构化输出与改之前逐字节相同', async t => {
  const now = Date.UTC(2026, 11, 15, 4, 0); // 2026-12-15 12:00 北京时间（周二）
  t.mock.method(Date, 'now', () => now);
  const cur = usage._t.weekStart(now);
  const baseRow = (id, ts = now) => ({ id, kind: 'job', executor: 'codex', status: 'done', t: ts });
  const job = (id, fields) => ({ ...baseRow(id), files: 1, rounds: 1, les: true, ctx: false, pre: true, ...fields });
  const records = [
    ...Array.from({ length: 10 }, (_, i) => job('轻' + i, { level: 'light', les: i < 5, ctx: i < 4, pre: i >= 5,
      rounds: i === 0 ? 2 : 1, status: i === 5 ? 'conflict' : 'applied' })),
    ...Array.from({ length: 9 }, (_, i) => job('中' + i, { level: 'mid', les: i < 5, ctx: i < 4, pre: i < 5 })),
    job('重', { level: 'heavy', files: 0, status: 'failed' }),
    job('老记录', { model: 'heavy', parent: '轻6' }),
    job('空档', { level: '', les: false, pre: false }),
    job('其他档位', { level: 'vision', status: 'failed' }),
    job('只读', { level: 'light', files: 0 }),
    job('审查', { level: 'heavy', role: 'review' }),
    { ...baseRow('没有对照字段'), level: 'light', files: 1 },
    { kind: 'code', id: 'old-code', executor: 'codex', model: '', secs: 60, tok: null, cost: 0, err: true, t: now },
    job('上周的单', { level: 'mid', t: cur - 1 }),
  ];
  const f = fixture(t, records.map(line).join(''));
  const res = await f.open().summary(2);
  const expected = '{"weeks":[{"spend":{"usd":0,"priced":0,"unknown":0,"nousage":27},"from":1797177600000,"to":1797782400000,"label":"本周","range":"12-14 ~ 12-20","rows":[{"executor":"codex","name":"Codex","n":27,"ok":23,"failed":3,"other":1,"secs":60,"tok":{"in":0,"out":0,"cached":0},"cost":0,"accounts":{}}],"total":{"n":27,"ok":23,"failed":3,"secs":60,"tok":0,"cost":0},"ex":{"top":[{"title":"轻0","executor":"codex","tok":0,"secs":0,"rounds":2},{"title":"轻1","executor":"codex","tok":0,"secs":0,"rounds":1},{"title":"轻2","executor":"codex","tok":0,"secs":0,"rounds":1}],"rework":1,"writes":23,"rv":{"n":1,"pass":0,"fail":0},"cools":{},"mech":{"les":{"y":{"n":13,"bad":3},"n":{"n":10,"bad":2}},"ctx":{"y":{"n":8,"bad":1},"n":{"n":15,"bad":4}},"pre":{"y":{"n":13,"bad":4},"n":{"n":10,"bad":1}}},"mechByLevel":{"light":{"les":{"y":{"n":5,"bad":1},"n":{"n":5,"bad":2}},"ctx":{"y":{"n":4,"bad":1},"n":{"n":6,"bad":2}},"pre":{"y":{"n":5,"bad":2},"n":{"n":5,"bad":1}}},"mid":{"les":{"y":{"n":5,"bad":0},"n":{"n":4,"bad":0}},"ctx":{"y":{"n":4,"bad":0},"n":{"n":5,"bad":0}},"pre":{"y":{"n":5,"bad":0},"n":{"n":4,"bad":0}}},"heavy":{"les":{"y":{"n":1,"bad":1},"n":{"n":0,"bad":0}},"ctx":{"y":{"n":0,"bad":0},"n":{"n":1,"bad":1}},"pre":{"y":{"n":1,"bad":1},"n":{"n":0,"bad":0}}},"unknown":{"les":{"y":{"n":2,"bad":1},"n":{"n":1,"bad":0}},"ctx":{"y":{"n":0,"bad":0},"n":{"n":3,"bad":1}},"pre":{"y":{"n":2,"bad":1},"n":{"n":1,"bad":0}}}},"unk":{"n":0,"eg":""},"batch":{"n":0,"small":0},"arw":{"n":0,"pass":0,"fail":0},"down":{"n":0,"usd":0,"unknown":0},"me":{"n":0,"total":[],"wait":[],"look":[],"unseen":0,"by":{}},"sug":{"n":0,"same":0,"diff":{}}},"text":"本周（12-14 ~ 12-20）：花费估不出（27 条没报用量，没算在内）。Codex 27 单（成功 23、失败 3）· 1 分钟。返工 1/23 单；自动预审 1 次（通过 0）\\n机制效果：踩坑清单 有 13 单不顺 23% / 没有 10 单 20%，开工须知 有 8 单不顺 13% / 没有 15 单 27%，预审 有 13 单不顺 31% / 没有 10 单 10%\\n分档看不顺率（有 / 没有，每组至少 5 单）\\n轻档（10 单）：踩坑清单 20% / 40%，开工须知 样本不够，预审 40% / 20%\\n中档（9 单）：样本不够\\n重档（1 单）：样本不够\\n未分档（3 单）：样本不够"},{"spend":{"usd":0,"priced":0,"unknown":0,"nousage":1},"from":1796572800000,"to":1797177600000,"label":"上周","range":"12-7 ~ 12-13","rows":[{"executor":"codex","name":"Codex","n":1,"ok":1,"failed":0,"other":0,"secs":0,"tok":{"in":0,"out":0,"cached":0},"cost":0,"accounts":{}}],"total":{"n":1,"ok":1,"failed":0,"secs":0,"tok":0,"cost":0},"ex":{"top":[{"title":"上周的单","executor":"codex","tok":0,"secs":0,"rounds":1}],"rework":0,"writes":1,"rv":{"n":0,"pass":0,"fail":0},"cools":{},"mech":{"les":{"y":{"n":1,"bad":0},"n":{"n":0,"bad":0}},"ctx":{"y":{"n":0,"bad":0},"n":{"n":1,"bad":0}},"pre":{"y":{"n":1,"bad":0},"n":{"n":0,"bad":0}}},"mechByLevel":{"light":{"les":{"y":{"n":0,"bad":0},"n":{"n":0,"bad":0}},"ctx":{"y":{"n":0,"bad":0},"n":{"n":0,"bad":0}},"pre":{"y":{"n":0,"bad":0},"n":{"n":0,"bad":0}}},"mid":{"les":{"y":{"n":1,"bad":0},"n":{"n":0,"bad":0}},"ctx":{"y":{"n":0,"bad":0},"n":{"n":1,"bad":0}},"pre":{"y":{"n":1,"bad":0},"n":{"n":0,"bad":0}}},"heavy":{"les":{"y":{"n":0,"bad":0},"n":{"n":0,"bad":0}},"ctx":{"y":{"n":0,"bad":0},"n":{"n":0,"bad":0}},"pre":{"y":{"n":0,"bad":0},"n":{"n":0,"bad":0}}},"unknown":{"les":{"y":{"n":0,"bad":0},"n":{"n":0,"bad":0}},"ctx":{"y":{"n":0,"bad":0},"n":{"n":0,"bad":0}},"pre":{"y":{"n":0,"bad":0},"n":{"n":0,"bad":0}}}},"unk":{"n":0,"eg":""},"batch":{"n":0,"small":0},"arw":{"n":0,"pass":0,"fail":0},"down":{"n":0,"usd":0,"unknown":0},"me":{"n":0,"total":[],"wait":[],"look":[],"unseen":0,"by":{}},"sug":{"n":0,"same":0,"diff":{}}},"text":"上周（12-7 ~ 12-13）：花费估不出（1 条没报用量，没算在内）。Codex 1 单（成功 1）· 1 分钟。返工 0/1 单\\n机制效果：踩坑清单 有 1 单不顺 0%（没有对照），预审 有 1 单不顺 0%（没有对照）\\n分档看不顺率（有 / 没有，每组至少 5 单）\\n轻档（0 单）：样本不够\\n中档（1 单）：样本不够\\n重档（0 单）：样本不够\\n未分档（0 单）：样本不够"}],"months":[{"key":"2026-12","partial":true,"rows":[{"executor":"codex","name":"Codex","model":"","unit":"单","in":0,"out":0,"n":26,"usd":null,"unknown":0,"nousage":26},{"executor":"codex","name":"Codex","model":"heavy","unit":"单","in":0,"out":0,"n":1,"usd":null,"unknown":0,"nousage":1}],"jobs":27,"chats":0,"total":{"usd":0,"priced":0,"unknown":0,"nousage":27},"perJobUsd":null,"perJobN":0,"rework":{"n":2,"split":1,"tokPct":null,"usdPct":null}}],"subs":{"currency":"","total":0,"items":[],"hint":"订阅费还没填：在 VPS 的 ~/.config/vpsc/flow/subs.json 写 {\\"currency\\":\\"¥\\",\\"subs\\":{\\"Codex 团队版\\":200}}（模型价目可另加 \\"prices\\":{\\"模型名\\":[输入,输出,缓存读]}，美元 / 百万 token）"},"monthText":"2026-12（还没过完）：花费估不出（27 条没报用量，没算在内）；派单 27 单；返工 2 单（1 单按轮数均摊）\\n  Codex 默认模型：26 单 · 没报用量\\n  Codex heavy：1 单 · 没报用量\\n订阅费还没填：在 VPS 的 ~/.config/vpsc/flow/subs.json 写 {\\"currency\\":\\"¥\\",\\"subs\\":{\\"Codex 团队版\\":200}}（模型价目可另加 \\"prices\\":{\\"模型名\\":[输入,输出,缓存读]}，美元 / 百万 token）"}';
  assert.equal(JSON.stringify(res), expected);
  assert.equal('solo' in res.weeks[0].ex, false);
  assert.equal('solo' in res.weeks[1].ex, false);
});

test('单跳统计：四种结局、改派单花费归单跳、分母不含被停、零除安全、文字最多加三行', async t => {
  const now = Date.UTC(2026, 11, 15, 4, 0);
  t.mock.method(Date, 'now', () => now);
  const sonnet = 'claude-sonnet-5-5'; // 内置价目：输入 $2 / 1M tokens
  const tok = (usd) => ({ in: usd * 5e5, out: 0, cached: 0 });
  const records = [
    // 四种结局各一条，另加一条相同原因 verify
    { kind: 'solo', id: 's1', chat: 'c1', executor: 'opencode', model: sonnet, outcome: 'done', secs: 30, files: 2, t: now },
    { kind: 'solo', id: 's2', chat: 'c1', executor: 'opencode', model: sonnet, outcome: 'escalated', reason: 'verify', job: 'j-esc', secs: 90, files: 3, t: now },
    { kind: 'solo', id: 's3', chat: 'c1', executor: 'opencode', model: sonnet, outcome: 'escalated', reason: 'verify', job: 'j-esc2', secs: 60, files: 1, t: now },
    { kind: 'solo', id: 's4', chat: 'c1', executor: 'opencode', model: sonnet, outcome: 'stuck', reason: 'conflict', secs: 45, files: 1, t: now },
    { kind: 'solo', id: 's5', chat: 'c1', executor: 'opencode', model: sonnet, outcome: 'stopped', secs: 10, files: 0, t: now },
    // 单跳的 code 记录（lane:'solo'）：$1 + $0.5 = $1.5
    { kind: 'code', id: 's1', lane: 'solo', chat: 'c1', executor: 'opencode', model: sonnet, status: 'completed', tok: tok(1), secs: 30, t: now },
    { kind: 'code', id: 's2', lane: 'solo', chat: 'c1', executor: 'opencode', model: sonnet, status: 'completed', tok: tok(0.5), secs: 40, t: now },
    // 普通 code 记录（无 lane）：不应算进单跳花费
    { kind: 'code', id: 'c-normal', executor: 'opencode', model: sonnet, status: 'completed', tok: tok(10), secs: 50, t: now },
    // 改派出的任务单（带 soloFrom）：$2.5，归单跳花费、不计入拆单
    { kind: 'job', id: 'j-esc', soloFrom: 's2', from: 'claude', role: 'job', les: false, pre: false, executor: 'opencode', model: sonnet, status: 'applied', rounds: 1, tok: tok(2.5), secs: 60, t: now },
    // 拆单：1 张成功（$2），对比用
    { kind: 'job', id: 'j-split', from: 'claude', role: 'job', les: false, pre: false, executor: 'opencode', model: sonnet, status: 'applied', rounds: 1, tok: tok(2), secs: 50, t: now },
  ];
  const f = fixture(t, records.map(line).join(''));
  const [w] = (await f.open().summary(1)).weeks;
  const s = w.ex.solo;
  assert.equal(s.n, 5);
  assert.equal(s.done, 1);
  assert.equal(s.escalated, 2);
  assert.equal(s.stuck, 1);
  assert.equal(s.stopped, 1);
  assert.equal(s.bad, 3);
  assert.equal(s.badRate, 3 / 4); // (2 + 1) / (5 - 1)
  assert.deepEqual(s.reasons, { verify: 2 }); // 只记改派的原因
  assert.deepEqual(s.stuckReasons, { conflict: 1 });
  assert.deepEqual(s.spend, { usd: 4, cny: 0, priced: 3, unknown: 0, nousage: 0 }); // $1 + $0.5 + $2.5
  assert.equal(s.split.n, 1);
  assert.equal(s.split.bad, 0);
  assert.equal(s.split.badRate, 0);
  assert.equal(s.split.spend.usd, 2);
  assert.equal(s.split.avgUsd, 2);
  // 文字版最多加三行，且用大白话
  const addedLines = usage._t.soloText(s).split('\n');
  assert.equal(addedLines.length, 3);
  assert.match(addedLines[0], /单跳 5 次（做成 1、改派 2、卡住 1、被停 1），不顺率 75%，估算花费 \$4\.00/);
  assert.equal(addedLines[1], '改派原因：验收没过 2 次；卡住原因：撤回冲突 1 次');
  assert.match(addedLines[2], /拆单 1 张（不顺 0 张，不顺率 0%），估算花费 \$2\.00，平均每张 \$2\.00/);
  assert.ok(w.text.endsWith('\n' + addedLines.join('\n')));
  assert.doesNotMatch(addedLines.join('\n'), /\b(?:verify|conflict|escalated|stuck|stopped|badRate|avgUsd|NaN|Infinity)\b/);

  // 全是被停（分母为 0）与总数为 0 时都不出现 NaN / Infinity
  const stoppedOnly = fixture(t, [
    { kind: 'solo', id: 's-stop1', chat: 'c1', executor: 'opencode', model: sonnet, outcome: 'stopped', secs: 5, files: 0, t: now },
    { kind: 'solo', id: 's-stop2', chat: 'c1', executor: 'opencode', model: sonnet, outcome: 'stopped', secs: 8, files: 0, t: now },
  ].map(line).join(''));
  const [ws] = (await stoppedOnly.open().summary(1)).weeks;
  assert.equal(ws.ex.solo.n, 2);
  assert.equal(ws.ex.solo.stopped, 2);
  assert.equal(ws.ex.solo.badRate, null);
  assert.equal(ws.ex.solo.split.n, 0);
  assert.equal(ws.ex.solo.split.badRate, null);
  assert.equal(ws.ex.solo.split.avgUsd, null);
  assert.doesNotMatch(ws.text, /NaN|Infinity/);
  assert.match(ws.text, /单跳 2 次（做成 0、改派 0、卡住 0、被停 2），不顺率 无有效样本/);
  assert.match(ws.text, /拆单 0 张/);

  // 总数为 0 的纯函数边界
  const empty = usage._t.soloFinalize(usage._t.soloInit(), { usd: 0, priced: 0, unknown: 0, nousage: 0 }, { spend: { usd: 0, priced: 0, unknown: 0, nousage: 0 }, pricedRecs: 0, pricedUsd: 0 });
  assert.equal(empty.badRate, null);
  assert.equal(empty.split.badRate, null);
  assert.equal(empty.split.avgUsd, null);
  assert.equal(usage._t.soloText(empty), '');
});

test('拆单口径：排除审查单、带 soloFrom 的单和别的来源，失败 / 打回 / 冲突 / 返工均计不顺', async t => {
  const now = Date.UTC(2026, 11, 15, 4, 0);
  t.mock.method(Date, 'now', () => now);
  const sonnet = 'claude-sonnet-5-5';
  const tok = (usd) => ({ in: usd * 5e5, out: 0, cached: 0 });
  const records = [
    // 触发本周单跳对比块
    { kind: 'solo', id: 's1', chat: 'c1', executor: 'opencode', model: sonnet, outcome: 'done', secs: 20, files: 1, t: now },
    // 计入拆单（共 6 张：1 顺 + 5 不顺）
    { kind: 'job', id: 'ok1', from: 'claude', role: 'job', les: false, pre: false, executor: 'opencode', model: sonnet, status: 'applied', rounds: 1, tok: tok(1), t: now },
    { kind: 'job', id: 'bad-fail', from: 'claude', role: 'job', les: false, pre: false, executor: 'opencode', model: sonnet, status: 'failed', rounds: 1, tok: tok(2), t: now },
    { kind: 'job', id: 'bad-rej', from: 'claude', role: 'job', les: false, pre: false, executor: 'opencode', model: sonnet, status: 'rejected', rounds: 1, tok: tok(3), t: now },
    { kind: 'job', id: 'bad-conf', from: 'claude', role: 'job', les: false, pre: false, executor: 'opencode', model: sonnet, status: 'conflict', rounds: 1, tok: tok(4), t: now },
    { kind: 'job', id: 'bad-rounds', from: 'claude', role: 'job', les: false, pre: false, executor: 'opencode', model: sonnet, status: 'applied', rounds: 2, tok: tok(2), t: now },
    { kind: 'job', id: 'bad-redone', from: 'claude', role: 'job', les: false, pre: false, executor: 'opencode', model: sonnet, status: 'applied', rounds: 1, tok: tok(6), t: now },
    // 排除项：非 claude 来源、审查单、带 soloFrom 的单
    { kind: 'job', id: 'rework-child', from: 'page', role: 'job', parent: 'bad-redone', executor: 'opencode', model: sonnet, status: 'applied', rounds: 1, tok: tok(50), t: now },
    { kind: 'job', id: 'rev1', from: 'claude', role: 'review', executor: 'opencode', model: sonnet, status: 'failed', rounds: 1, tok: tok(50), t: now },
    { kind: 'job', id: 'esc1', from: 'claude', role: 'job', les: false, pre: false, soloFrom: 's1', executor: 'opencode', model: sonnet, status: 'failed', rounds: 1, tok: tok(5), t: now },
    { kind: 'job', id: 'sched1', from: 'schedule', role: 'job', executor: 'opencode', model: sonnet, status: 'failed', rounds: 1, tok: tok(50), t: now },
    { kind: 'job', id: 'feishu1', from: 'feishu', role: 'job', executor: 'opencode', model: sonnet, status: 'failed', rounds: 1, tok: tok(50), t: now },
    { kind: 'job', id: 'nofrom', role: 'job', executor: 'opencode', model: sonnet, status: 'failed', rounds: 1, tok: tok(50), t: now },
    // 只读单不算拆单（单跳只替代写单）：带 mode 的看 mode；不带的看有没有写单才有的开工须知那几项
    { kind: 'job', id: 'readonly-old', role: 'job', from: 'claude', executor: 'opencode', model: sonnet, status: 'failed', rounds: 1, tok: tok(50), t: now },
    { kind: 'job', id: 'impact1', role: 'job', from: 'claude', files: 0, executor: 'opencode', model: sonnet, status: 'done', rounds: 1, tok: tok(50), t: now },
    { kind: 'job', id: 'readonly1', from: 'claude', role: 'job', mode: 'read', executor: 'opencode', model: sonnet, status: 'failed', rounds: 1, tok: tok(50), t: now },
  ];
  const f = fixture(t, records.map(line).join(''));
  const [w] = (await f.open().summary(1)).weeks;
  const sp = w.ex.solo.split;
  assert.equal(sp.n, 6);
  assert.equal(sp.bad, 5);
  assert.equal(sp.badRate, 5 / 6);
  assert.deepEqual(sp.spend, { usd: 18, cny: 0, priced: 6, unknown: 0, nousage: 0 });
  assert.equal(sp.avgUsd, 3); // 18 / 6
  assert.equal(w.ex.solo.spend.usd, 5); // esc1 归到单跳
  assert.match(w.text, /拆单 6 张（不顺 5 张，不顺率 83%），估算花费 \$18\.00，平均每张 \$3\.00/);
});

test('跨周分开：北京时间周一零点前后各一条分别落入上周和本周', async t => {
  const now = Date.UTC(2026, 11, 15, 4, 0); // 2026-12-15 12:00 BJT（周二）
  t.mock.method(Date, 'now', () => now);
  const mon0 = usage._t.weekStart(now); // 2026-12-14 00:00:00.000 BJT（UTC 12-13 16:00）
  const sonnet = 'claude-sonnet-5-5';
  const tok = (usd) => ({ in: usd * 5e5, out: 0, cached: 0 });
  const records = [
    // 上周日 23:59:59.999 BJT
    { kind: 'solo', id: 's-prev', chat: 'c1', executor: 'opencode', model: sonnet, outcome: 'escalated', reason: 'size', job: 'j-prev', secs: 40, files: 21, t: mon0 - 1 },
    { kind: 'code', id: 's-prev', lane: 'solo', executor: 'opencode', model: sonnet, status: 'completed', tok: tok(1), secs: 20, t: mon0 - 1 },
    { kind: 'job', id: 'j-prev', soloFrom: 's-prev', from: 'claude', role: 'job', les: false, pre: false, executor: 'opencode', model: sonnet, status: 'applied', rounds: 1, tok: tok(2), t: mon0 - 1 },
    { kind: 'job', id: 'sp-prev', from: 'claude', role: 'job', les: false, pre: false, executor: 'opencode', model: sonnet, status: 'failed', rounds: 1, tok: tok(4), t: mon0 - 1 },
    // 本周一 00:00:00.000 BJT
    { kind: 'solo', id: 's-cur', chat: 'c1', executor: 'opencode', model: sonnet, outcome: 'done', secs: 15, files: 2, t: mon0 },
    { kind: 'code', id: 's-cur', lane: 'solo', executor: 'opencode', model: sonnet, status: 'completed', tok: tok(0.5), secs: 15, t: mon0 },
    { kind: 'job', id: 'sp-cur', from: 'claude', role: 'job', les: false, pre: false, executor: 'opencode', model: sonnet, status: 'applied', rounds: 1, tok: tok(1.5), t: mon0 },
    // 两周前：没有单跳，只放一张普通写单
    { kind: 'job', id: 'old-job', from: 'claude', role: 'job', les: false, pre: false, executor: 'opencode', model: sonnet, status: 'applied', rounds: 1, tok: tok(1), t: mon0 - 8 * 864e5 },
  ];
  const f = fixture(t, records.map(line).join(''));
  const [curW, prevW, olderW] = (await f.open().summary(3)).weeks;
  assert.equal(curW.ex.solo.n, 1);
  assert.equal(curW.ex.solo.done, 1);
  assert.equal(curW.ex.solo.badRate, 0);
  assert.equal(curW.ex.solo.spend.usd, 0.5);
  assert.equal(curW.ex.solo.split.n, 1);
  assert.equal(curW.ex.solo.split.bad, 0);
  assert.equal(curW.ex.solo.split.spend.usd, 1.5);

  assert.equal(prevW.ex.solo.n, 1);
  assert.equal(prevW.ex.solo.escalated, 1);
  assert.equal(prevW.ex.solo.badRate, 1);
  assert.deepEqual(prevW.ex.solo.reasons, { size: 1 });
  assert.equal(prevW.ex.solo.spend.usd, 3); // $1 + $2
  assert.equal(prevW.ex.solo.split.n, 1);
  assert.equal(prevW.ex.solo.split.bad, 1);
  assert.equal(prevW.ex.solo.split.spend.usd, 4);

  assert.equal('solo' in olderW.ex, false);
  assert.doesNotMatch(olderW.text, /单跳|拆单/);
});

test('kind:code 带 status 时失败和断开计入失败数、完成计入成功数，无 status 老记录照旧算其它', async t => {
  const now = Date.UTC(2026, 11, 15, 4, 0);
  t.mock.method(Date, 'now', () => now);
  const records = [
    { kind: 'code', id: 'c1', executor: 'codex', status: 'completed', secs: 10, t: now },
    { kind: 'code', id: 'c2', executor: 'codex', status: 'failed', err: true, secs: 10, t: now },
    { kind: 'code', id: 'c3', executor: 'codex', status: 'disconnected', err: true, secs: 10, t: now },
    { kind: 'code', id: 'c4', executor: 'codex', status: 'stopped', err: false, secs: 10, t: now },
    // 老记录没有 status，无论 err 真假都照旧进 other
    { kind: 'code', id: 'c-old-err', executor: 'codex', err: true, secs: 10, t: now },
    { kind: 'code', id: 'c-old-ok', executor: 'codex', err: false, secs: 10, t: now },
  ];
  const f = fixture(t, records.map(line).join(''));
  const [w] = (await f.open().summary(1)).weeks;
  assert.equal('solo' in w.ex, false);
  assert.equal(w.rows.length, 1);
  const r = w.rows[0];
  assert.equal(r.n, 6);
  assert.equal(r.ok, 1);
  assert.equal(r.failed, 2);
  assert.equal(r.other, 3);
  assert.equal(w.total.ok, 1);
  assert.equal(w.total.failed, 2);
  assert.match(w.text, /Codex 6 单（成功 1、失败 2）/);
});

test('单跳花费跟着会话走：上周改派、本周才结算的单算回上周；本周别的单跳不受影响；本周没有单跳也不丢', async t => {
  const now = Date.UTC(2026, 11, 15, 4, 0);
  t.mock.method(Date, 'now', () => now);
  const mon0 = usage._t.weekStart(now);
  const sonnet = 'claude-sonnet-5-5';
  const tok = (usd) => ({ in: usd * 5e5, out: 0, cached: 0 });
  const prev = [
    { kind: 'code', id: 's-prev', lane: 'solo', executor: 'opencode', model: sonnet, status: 'completed', tok: tok(1), secs: 20, t: mon0 - 2000 },
    { kind: 'solo', id: 's-prev', chat: 'c1', executor: 'opencode', model: sonnet, outcome: 'escalated', reason: 'verify', job: 'j-late', secs: 40, files: 3, t: mon0 - 1000 },
    // 改派出的单周一才结算
    { kind: 'job', id: 'j-late', soloFrom: 's-prev', from: 'claude', role: 'job', les: false, pre: false, executor: 'opencode', model: sonnet, status: 'applied', rounds: 1, tok: tok(2), t: mon0 + 5 * 60e3 },
  ];
  const cur = [
    { kind: 'code', id: 's-cur', lane: 'solo', executor: 'opencode', model: sonnet, status: 'completed', tok: tok(0.5), secs: 15, t: mon0 + 1000 },
    { kind: 'solo', id: 's-cur', chat: 'c1', executor: 'opencode', model: sonnet, outcome: 'done', secs: 15, files: 2, t: mon0 + 2000 },
  ];
  const both = fixture(t, [...prev, ...cur].map(line).join(''));
  const [curW, prevW] = (await both.open().summary(2)).weeks;
  assert.equal(prevW.ex.solo.spend.usd, 3, '上周：会话 $1 + 它改派出的单 $2');
  assert.equal(curW.ex.solo.spend.usd, 0.5, '本周只算本周那次单跳自己的');
  assert.equal(curW.ex.solo.split.n, 0, '改派出的单不算拆单');
  // 本周没有单跳：改派单的花费仍然算回上周，本周不出对比块
  const only = fixture(t, prev.map(line).join(''));
  const [curOnly, prevOnly] = (await only.open().summary(2)).weeks;
  assert.equal('solo' in curOnly.ex, false);
  assert.equal(prevOnly.ex.solo.spend.usd, 3);
  // 会话那一轮在周日、终态记在周一：跟着终态那一周
  const straddle = fixture(t, [
    { kind: 'code', id: 's-x', lane: 'solo', executor: 'opencode', model: sonnet, status: 'completed', tok: tok(1), secs: 20, t: mon0 - 1000 },
    { kind: 'solo', id: 's-x', chat: 'c1', executor: 'opencode', model: sonnet, outcome: 'done', secs: 600, files: 1, t: mon0 + 1000 },
  ].map(line).join(''));
  const [curX, prevX] = (await straddle.open().summary(2)).weeks;
  assert.equal(curX.ex.solo.spend.usd, 1);
  assert.equal('solo' in prevX.ex, false);
});

test('拆单平均每张：分子分母用同一批整张算得出价的单；网关费用按整张单归集', () => {
  const sonnet = 'claude-sonnet-5-5';
  const recs = [
    { kind: 'job', id: 'full', executor: 'opencode', model: sonnet, tok: { in: 1e6, out: 0, cached: 0 } }, // $2，整张有价
    { kind: 'job', id: 'gw-part', executor: 'opencode', model: sonnet }, // 网关实付 $3，另有一次请求没有价目
    { kind: 'job', id: 'gw-full', executor: 'opencode', model: sonnet }, // 网关实付 $4（两周各 $2，已按整张归集）
  ];
  const runs = new Map([['gw-part', { amount: 3, priced: 1, unknown: 1 }], ['gw-full', { amount: 4, priced: 2, unknown: 0 }]]);
  const g = usage._t.groupSpend(recs, {}, new Set(), runs, new Set(runs.keys()));
  // 网关实付是人民币（第 12 条）：另记在 cny，不和美元估算相加
  assert.deepEqual([g.spend.usd, g.spend.cny], [2, 7]);
  assert.equal(g.pricedRecs, 2, '有请求没价目的那张不参与平均');
  assert.deepEqual([g.pricedUsd, g.pricedCny], [2, 4]);
  const s = usage._t.soloFinalize(usage._t.soloInit(), { usd: 0, priced: 0, unknown: 0, nousage: 0 }, g);
  assert.deepEqual([s.split.avgUsd, s.split.avgCny], [1, 2], '分币种各除以同一批 2 张：$2 / 2、¥4 / 2，不是 (2 + 4) / 2');
  s.n = 1; s.split.n = 3;
  assert.match(usage._t.soloText(s), /估算花费 \$2\.00 \+ ¥7\.00.*平均每张 \$1\.00 \+ ¥2\.00/);
});

test('L1-10(b,c) me.by 免疫原型污染，用量清理跳过坏行并计数，支持定时/注入时钟清理', async (t) => {
  // (b) 原型污染正例 + 普通团队名反例
  const me = usage._t.meInit();
  for (const name of ['__proto__', 'toString', 'constructor', '直接派', '审改队']) {
    usage._t.meAdd(me, { team: name, total: 10000, wait: 2000, look: 8000 });
  }
  assert.equal(({}).polluted, undefined);
  assert.equal(Object.getPrototypeOf(me.by), null);
  assert.equal(me.by['__proto__'].n, 1);
  assert.equal(me.by['toString'].n, 1);
  assert.equal(me.by['constructor'].n, 1);
  assert.equal(me.by['审改队'].n, 1);
  assert.match(usage._t.meText(me), /审改队 1 张/);

  // (c) 含一行坏 JSON 的用量文件清理后过期行被删、坏行计数 1，未过期保留；推进时钟后再清
  let clock = Date.UTC(2026, 11, 1, 0, 0, 0);
  const keepRow = { ...row('未过期'), t: clock - 10 * 864e5 };
  const expRow = { ...row('已过期'), t: clock - 130 * 864e5 };
  const CONF_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-l110-'));
  t.after(() => fs.rmSync(CONF_DIR, { recursive: true, force: true, maxRetries: 3 }));
  const dir = path.join(CONF_DIR, 'flow');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'usage.jsonl');
  writeText(file, line(expRow) + '{corrupt-json\n' + line(keepRow));
  const u = usage({ CONF_DIR, now: () => clock });
  const res1 = await u.prune(clock);
  assert.equal(res1.badLines, 1);
  const lines1 = fs.readFileSync(file, 'utf8').trim().split('\n');
  assert.equal(lines1.length, 2, '过期行应被删除，坏行与未过期行保留');
  assert.equal(lines1[0], '{corrupt-json');
  assert.equal(JSON.parse(lines1[1]).id, '未过期');
  // 推进时钟 130 天后再次定时清理：原先未过期行也应被清理
  clock += 130 * 864e5;
  const res2 = await u.prune(clock);
  assert.equal(res2.removed, 1);
  assert.equal(res2.badLines, 1);
  assert.deepEqual(fs.readFileSync(file, 'utf8').trim().split('\n'), ['{corrupt-json']);
});
