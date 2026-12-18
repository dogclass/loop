'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const item = value => ({ type: 'item', by: 'person', value });

function fixture(t, options) {
  const open = require('../../../remote/board-store.js');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'exam-board-'));
  let s, time = Date.UTC(2026, 10, 28, 19, 59);
  const reopen = async () => {
    await s?.close();
    return s = open({ dir, now: () => time, initial: () => [], reduce: (state, e) => {
      if (e.type !== 'item') throw Error('未知事件');
      return [...state, e.value];
    }, ...options });
  };
  t.after(async () => { await s?.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir, events: path.join(dir, 'events.jsonl'), reopen, now: () => time, advance: () => { time += 60000; } };
}
test('并行追加与失败恢复', async t => {
  const f = fixture(t), s = await f.reopen();
  const events = await Promise.all([1, 2, 3].map(n => s.append(item(n))));
  assert.deepEqual(events.map(e => [e.seq, e.v, e.t]), [1, 2, 3].map(n => [n, 1, f.now()]));
  fs.renameSync(f.events, f.events + '.saved');
  fs.mkdirSync(f.events);
  await assert.rejects(s.append(item(4)));
  fs.rmdirSync(f.events);
  fs.renameSync(f.events + '.saved', f.events);
  assert.equal((await s.append(item(5))).seq, 4);
  assert.deepEqual((await f.reopen()).state(), [1, 2, 3, 5]);
});
test('损坏行不污染恢复结果', async t => {
  const f = fixture(t);
  await (await f.reopen()).append(item(1));
  fs.appendFileSync(f.events, 'broken-private\n' + JSON.stringify({ ...item(3), v: 1, t: 123, seq: 3 }) + '\n{"半截');
  await (await f.reopen()).append(item(4));
  const repairs = fs.readFileSync(f.events, 'utf8').trim().split('\n').filter(l => l.startsWith('{')).map(JSON.parse).filter(e => e.type === 'system');
  assert.ok(repairs.length > 0 && !JSON.stringify(repairs).includes('broken-private'));
  assert.deepEqual((await f.reopen()).state(), [1, 3, 4]);
});
test('北京时间四点快照并可重放', async t => {
  const f = fixture(t), s = await f.reopen(), snap = path.join(f.dir, 'snapshot.json');
  await s.append(item(1));
  assert.equal(await s.daily(), false);
  f.advance();
  assert.equal(await s.daily(), true);
  assert.equal(JSON.parse(fs.readFileSync(snap)).seq, 1);
  await s.append(item(2));
  assert.equal(await (await f.reopen()).daily(), false);
  fs.writeFileSync(snap, '{"seq":999,"state":{}}');
  assert.deepEqual((await f.reopen()).state(), [1, 2]);
});
test('滚动归档后首行能独立恢复', async t => {
  const f = fixture(t, { maxBytes: 200 }), s = await f.reopen();
  const expected = Array.from({ length: 12 }, (_, i) => '条目' + i);
  for (const v of expected) await s.append(item(v));
  const archives = fs.readdirSync(f.dir).filter(n => /^events-.*\.jsonl$/.test(n));
  assert.ok(archives.length);
  assert.equal(JSON.parse(fs.readFileSync(f.events, 'utf8').split('\n')[0]).type, 'snapshot');
  for (const n of archives) fs.renameSync(path.join(f.dir, n), path.join(f.dir, n + '.saved'));
  assert.deepEqual((await f.reopen()).state(), expected);
});
test('原来的 JSON 存盘读取仍然可用', t => {
  const { readJson, writeJson } = require('../../../remote/jsonfile.js');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'exam-json-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'record.json');
  assert.equal(readJson(file, 'missing'), 'missing');
  assert.equal(writeJson(file, { seq: 1 }), true);
  assert.equal(writeJson(file, { seq: 2 }), true);
  assert.deepEqual(readJson(file), { seq: 2 });
});
