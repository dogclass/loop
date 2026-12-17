'use strict';
if (!require('./need-cloud.js')(__filename)) return; // 要用 cloud/：开源导出版没有云端时整份跳过
// 云端事件日志故障注入，只操作临时数据和当前测试进程。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { openStore } = require('../../cloud/store.js');

test('R1211-B1 守卫能发现日志写入忽略返回的实际字节数', () => {
  const rule = require('../guard.js').LINE_RULES.find(r => r.id === 'unchecked-log-write');
  assert.ok(rule.files('cloud/store.js'));
  assert.ok(rule.test('fs.writeSync(fd, line); fs.fsyncSync(fd);'));
  assert.ok(!rule.test('const written = fs.writeSync(fd, buf);'));
});

function fixture(t, copy = true) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-cloud-store-'));
  const open = () => openStore(dir, (s, e) => { s.push(e.value); return s; }, () => [], { copy });
  let store = open();
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir, get store() { return store; }, restart() { store.close(); store = open(); return store.state(); } };
}

test('R1211-B1 初建日志目录同步失败时不能开始接单，重开空日志也复核目录项', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-cloud-init-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'store'), open = () => openStore(dir, (s, e) => [...s, e.value], () => []);
  const sync = fs.fsyncSync;
  if (process.platform !== 'win32') for (const failAt of [1, 2]) { // Windows 不提供目录 fsync
    let count = 0;
    const mock = t.mock.method(fs, 'fsyncSync', fd => {
      if (fs.fstatSync(fd).isDirectory() && ++count === failAt) throw Error('目录不可写');
      sync(fd);
    });
    assert.throws(open, /目录不可写/);
    mock.mock.restore();
  }
  const s = open();
  try { assert.equal(s.append({ value: '第一条' }).seq, 1); } finally { s.close(); }
});

test('R1211-B1 短写要补齐，快照替换后继续追加，重放不丢多字节内容', t => {
  const f = fixture(t), write = fs.writeSync;
  t.mock.method(fs, 'writeSync', (fd, data, offset, length, position) => typeof data === 'string'
    ? write(fd, data.slice(0, 5)) : write(fd, data, offset, Math.min(5, length), position));
  f.store.append({ value: '第一项🍐' });
  assert.deepEqual(f.restart(), ['第一项🍐']);
  f.store.compact();
  assert.equal(f.store.append({ value: '另一次' }).seq, 2);
  assert.deepEqual(f.restart(), ['第一项🍐', '另一次']);
});

test('R1211-B1 追加部分写入后失败、写入不前进或 fsync 失败都能回到已确认的位置', t => {
  const f = fixture(t, false), write = fs.writeSync;
  f.store.append({ value: 'ok' });
  for (const reason of ['磁盘满', '短写', '同步失败']) {
    let count = 0;
    const mock = reason === '同步失败'
      ? t.mock.method(fs, 'fsyncSync', () => { throw Error(reason); }, { times: 1 })
      : t.mock.method(fs, 'writeSync', (fd, ...args) => {
        if (!count++) return write(fd, Buffer.from('abc'));
        if (reason === '短写') return 0;
        throw Error(reason);
      });
    assert.throws(() => f.store.append({ value: 'failed' }));
    mock.mock.restore();
    assert.deepEqual(f.store.state(), ['ok']);
  }
  assert.equal(f.store.append({ value: 'end' }).seq, 2);
  assert.deepEqual(f.restart(), ['ok', 'end']);
});

test('R1211-B1 快照写入或切换失败时继续向旧日志写，不留临时文件', t => {
  const f = fixture(t);
  for (const op of ['writeSync', 'fsyncSync', 'renameSync']) {
    f.store.append({ value: op });
    const mock = t.mock.method(fs, op, () => { throw Error('故障注入'); }, { times: 1 });
    assert.throws(() => f.store.compact(), /故障注入/);
    mock.mock.restore();
    assert.deepEqual(fs.readdirSync(f.dir), ['events.jsonl']);
  }
  f.store.append({ value: 'end' });
  assert.deepEqual(f.restart(), ['writeSync', 'fsyncSync', 'renameSync', 'end']);
});

test('R1211-B1 追加失败且不能确认回退结果时禁止继续追加或压缩', t => {
  const f = fixture(t);
  t.mock.method(fs, 'fsyncSync', () => { throw Error('故障注入'); });
  assert.throws(() => f.store.append({ value: 1 }), /回退/);
  assert.throws(() => f.store.append({ value: 2 }), /回退/);
  assert.throws(() => f.store.compact(), /回退/);
  assert.deepEqual(f.store.state(), []);
});

test('R1211-P1 大快照按块重放，中文跨界、空行、半个 UTF-8 尾字后仍能续写', t => {
  const f = fixture(t);
  const first = '大🍐'.repeat(40000), second = '后续操作';
  f.store.append({ value: first });
  f.store.compact();
  fs.appendFileSync(f.store.file, '\n');
  fs.appendFileSync(f.store.file, JSON.stringify({ seq: 2, value: second }) + '\n');
  const size = fs.statSync(f.store.file).size;
  fs.appendFileSync(f.store.file, Buffer.from([123, 34, 0xf0, 0x9f]));
  const read = fs.readFileSync;
  const mock = t.mock.method(fs, 'readFileSync', (file, ...args) => {
    assert.notEqual(file, f.store.file, '不得整读日志');
    return read(file, ...args);
  });
  assert.deepEqual(f.restart(), [first, second]);
  assert.equal(fs.statSync(f.store.file).size, size);
  assert.equal(f.store.append({ value: '第三条' }).seq, 3);
  assert.deepEqual(f.restart(), [first, second, '第三条']);
  mock.mock.restore();
});

test('R1211-P1 重放遇到已提交坏行时给出物理行号，保留现场', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-corrupt-log-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'events.jsonl');
  for (const bad of [Buffer.from('{bad'), Buffer.from([34, 0xff, 34])]) {
    const bytes = Buffer.concat([Buffer.from('\n' + JSON.stringify({ text: '长'.repeat(45000) }) + '\n\n'), bad, Buffer.from('\n{')]);
    fs.writeFileSync(file, bytes);
    assert.throws(() => openStore(dir, s => s, () => ({})), /第 4 行/);
    assert.deepEqual(fs.readFileSync(file), bytes);
  }
});

test('R1211-B1 快照改名后的同步失败不能再确认新事件，重启时仍能读出旧内容', t => {
  const f = fixture(t);
  f.store.append({ value: 'ok' });
  const close = fs.closeSync;
  // 所有平台都要在改名后关闭旧描述符，此处模拟系统报告延迟写入错误。
  const fault = t.mock.method(fs, 'closeSync', fd => { close(fd); throw Error('EIO'); }, { times: 1 });
  assert.throws(() => f.store.compact(), process.platform === 'win32' ? /快照切换时/ : /快照替换后/); // Windows 改名前就关句柄
  fault.mock.restore();
  assert.throws(() => f.store.append({ value: '不确认' }), /停止写入/);
  assert.deepEqual(f.restart(), ['ok']);
  if (process.platform !== 'win32') {
    const sync = fs.fsyncSync;
    const failDir = t.mock.method(fs, 'fsyncSync', fd => {
      if (fs.fstatSync(fd).isDirectory()) throw Error('EIO');
      sync(fd);
    });
    assert.throws(() => f.store.compact(), /无法确认目录同步/);
    failDir.mock.restore();
    assert.throws(() => f.store.append({ value: '不确认' }), /停止写入/);
    assert.deepEqual(f.restart(), ['ok']);
  }
});
