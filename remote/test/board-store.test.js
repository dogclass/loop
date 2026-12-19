'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const open = require('../board-store.js');

function fixture(t, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'board-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let time = Date.UTC(2026, 10, 28, 19, 59);
  let writer;
  const reopen = async () => {
    await writer?.close();
    writer = open({ dir, now: () => time, initial: () => [], reduce: (s, e) => {
      if (e.type === 'item') return [...s, e.value];
      throw Error('未知事件');
    }, ...opts });
    return writer;
  };
  return { dir, reopen, file: path.join(dir, 'events.jsonl'), advance: ms => { time += ms; } };
}
const item = value => ({ type: 'item', by: 'person', value });

test('并行追加按序落盘，追加失败后的写入接着成功', async t => {
  const { reopen, file } = fixture(t), s = await reopen();
  const events = await Promise.all([1, 2, 3].map(n => s.append(item(n))));
  assert.deepEqual(events.map(e => e.seq), [1, 2, 3]);
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  fs.renameSync(file, file + '.saved');
  fs.mkdirSync(file);
  await assert.rejects(s.append(item(4)));
  fs.rmdirSync(file);
  fs.renameSync(file + '.saved', file);
  assert.equal((await s.append(item(5))).seq, 4);
  assert.deepEqual((await reopen()).state(), [1, 2, 3, 5]);
});

test('跳过中间坏行，截断末尾不完整的多字节行，修复说明不带原文', async t => {
  const { reopen, file } = fixture(t);
  await (await reopen()).append(item(1));
  const valid = { type: 'item', v: 1, t: 123, by: 'person', seq: 3, value: 3 };
  fs.appendFileSync(file, 'broken-private-content\n' + JSON.stringify(valid) + '\n{"半截');
  const s = await reopen();
  await s.append(item(4));
  const lines = fs.readFileSync(file, 'utf8').trimEnd().split('\n');
  const repairs = lines.filter(l => l.startsWith('{')).map(JSON.parse).filter(e => e.type === 'system');
  assert.ok(repairs.length);
  assert.ok(repairs.every(e => !JSON.stringify(e).includes('private-content')));
  assert.deepEqual((await reopen()).state(), [1, 3, 4]);
});

test('北京四点生成原子快照，同一天只拍一次，快照损坏可全量重放', async t => {
  const { reopen, dir, advance } = fixture(t), s = await reopen(), snap = path.join(dir, 'snapshot.json');
  await s.append(item(1));
  assert.equal(await s.daily(), false);
  advance(60e3);
  assert.equal(await s.daily(), true);
  assert.equal(JSON.parse(fs.readFileSync(snap)).seq, 1);
  await s.append(item(2));
  assert.equal(await (await reopen()).daily(), false);
  assert.deepEqual((await reopen()).state(), [1, 2]);
  fs.writeFileSync(snap, '{"seq":999,"state":{}}');
  assert.deepEqual((await reopen()).state(), [1, 2]);
});

test('同日多次归档，活动日志的首个事件足以独立恢复', async t => {
  const { dir, file, reopen } = fixture(t, { maxBytes: 200 });
  const s = await reopen(), expected = Array.from({ length: 12 }, (_, i) => '条目' + i);
  for (const value of expected) await s.append(item(value));
  const archives = fs.readdirSync(dir).filter(f => /^events-.*\.jsonl$/.test(f));
  assert.ok(archives.length > 1);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8').split('\n')[0]).type, 'snapshot');
  for (const f of archives) fs.renameSync(path.join(dir, f), path.join(dir, f + '.saved'));
  assert.deepEqual((await reopen()).state(), expected);
});

test('fsync 失败撤回写入，同一目录的另一调用方接着写，不重号不留半笔', async t => {
  const { reopen, file, dir } = fixture(t), s = await reopen();
  await s.append(item(1));
  const other = open({ dir });
  const fault = t.mock.method(fs, 'fsyncSync', () => { throw Error('模拟同步失败'); });
  await assert.rejects(s.append(item(2)), /模拟同步失败/);
  fault.mock.restore();
  assert.equal(fs.readFileSync(file, 'utf8').trimEnd().split('\n').length, 1, '失败的那笔要当场截掉（Windows 也是）');
  const next = await other.append(item(3));
  assert.equal(next.seq, 2);
  assert.equal(fs.readFileSync(file, 'utf8').trimEnd().split('\n').length, 2);
  assert.deepEqual((await reopen()).state(), [1, 3]);
});

test('活动日志的归档快照损坏，利用旧快照和归档恢复所有增量', async t => {
  const { file, reopen } = fixture(t, { maxBytes: 350 });
  const s = await reopen(), values = [];
  for (let n = 0; n < 30; n++) {
    values.push(n);
    await s.append(item(n));
    if (n === 1) await s.snapshot();
  }
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  assert.equal(JSON.parse(lines[0]).type, 'snapshot');
  lines[0] = '坏快照';
  fs.writeFileSync(file, lines.join('\n'));
  assert.deepEqual((await reopen()).state(), values);
});

test('L3-06：board-store 按保留期删除过旧归档事件文件，保留期内文件与当前状态不变', async t => {
  const { dir, reopen, advance } = fixture(t, { maxBytes: 200, retainDays: 5 });
  const s = await reopen();
  for (let n = 0; n < 8; n++) await s.append(item('day0-' + n));
  const oldArchives = fs.readdirSync(dir).filter(f => /^events-.*\.jsonl$/.test(f));
  assert.ok(oldArchives.length >= 1, '应先产生至少一个归档文件');

  // 反例：推进 2 天仍在 5 天保留期内，快照后旧归档保留
  advance(2 * 86400e3);
  await s.append(item('day2'));
  await s.daily();
  for (const f of oldArchives) assert.ok(fs.existsSync(path.join(dir, f)), '保留期内归档不应被删');

  // 正例：推进到第 7 天超过 5 天保留期，触发 daily/snapshot 后旧归档被删除，状态完整
  advance(5 * 86400e3);
  await s.append(item('day7'));
  await s.daily();
  for (const f of oldArchives) assert.ok(!fs.existsSync(path.join(dir, f)), '超过保留期的旧归档应被删除：' + f);
  const reloaded = await reopen();
  assert.equal(reloaded.state().length, 10);
  assert.equal(reloaded.state().at(-1), 'day7');
});
