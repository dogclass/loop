'use strict';
// remote/jsonfile.js：状态文件原子写（守卫规则 raw-write 要求状态文件都走它）
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { writeJson, writeText, readJson } = require('../jsonfile.js');
const { isolatedModule } = require('./fixtures/isolated-module.js');

const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-jf-'));

test('写进去读得回来，不留临时文件', () => {
  const d = dir(), f = path.join(d, 'a.json');
  assert.strictEqual(writeJson(f, { a: 1, 中: '文' }, 2), true);
  assert.deepStrictEqual(readJson(f, null), { a: 1, 中: '文' });
  assert.deepStrictEqual(fs.readdirSync(d), ['a.json']);
  assert.strictEqual(writeText(path.join(d, 'b.md'), '# 交接\n'), true);
  assert.strictEqual(fs.readFileSync(path.join(d, 'b.md'), 'utf8'), '# 交接\n');
});
test('写不进去（目录不存在）返回 false，原文件不动', () => {
  const d = dir(), f = path.join(d, 'a.json');
  writeJson(f, { v: 1 });
  assert.strictEqual(writeJson(path.join(d, 'nope', 'x.json'), { v: 2 }), false);
  assert.strictEqual(writeJson(f, { toJSON() { throw new Error('序列化失败'); } }), false);
  assert.deepStrictEqual(readJson(f, null), { v: 1 }, '序列化失败也不能把旧文件写坏');
  assert.deepStrictEqual(fs.readdirSync(d), ['a.json'], '失败时临时文件要清掉');
});
test('读：文件不存在或坏了给默认值', () => {
  const d = dir(), f = path.join(d, 'bad.json');
  fs.writeFileSync(f, '{"a":');
  assert.deepStrictEqual(readJson(f, { def: 1 }), { def: 1 });
  assert.deepStrictEqual(readJson(path.join(d, 'none.json'), []), []);
});
test('同一进程连写多次：临时文件名不撞', () => {
  const d = dir(), f = path.join(d, 'c.json');
  for (let i = 0; i < 50; i++) writeJson(f, { i });
  assert.deepStrictEqual(readJson(f, null), { i: 49 });
  assert.deepStrictEqual(fs.readdirSync(d), ['c.json']);
});
test('默认私有，按需保留普通文件权限，二进制和 UTF-8 内容完整', t => {
  const d = dir(), file = path.join(d, '记录');
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  const mode = () => fs.statSync(file).mode & 0o777;
  const bytes = Buffer.from([0, 255, 13, 10]);
  assert.strictEqual(writeText(file, bytes, { preserveMode: true }), true);
  assert.deepStrictEqual(fs.readFileSync(file), bytes);
  if (process.platform !== 'win32') {
    assert.strictEqual(mode(), 0o666 & ~process.umask());
    fs.chmodSync(file, 0o660);
  }
  for (const durable of [false, true]) {
    assert.strictEqual(writeJson(file, { 你好: durable }, undefined, { preserveMode: true, durable }), true);
    assert.deepStrictEqual(readJson(file), { 你好: durable });
    if (process.platform !== 'win32') assert.strictEqual(mode(), 0o660);
  }
  assert.strictEqual(writeText(file, '私有'), true);
  if (process.platform !== 'win32') assert.strictEqual(mode(), 0o600);
});
test('同名临时文件已存在时不截断、不误删，重试另用新名', t => {
  const d = dir(), file = path.join(d, '配置');
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  const jf = isolatedModule(require.resolve('../jsonfile.js'));
  const occupied = file + '.' + process.pid + '.1.tmp';
  fs.writeFileSync(file, '旧配置');
  fs.writeFileSync(occupied, '已有内容');
  assert.strictEqual(jf.writeText(file, '新配置'), false);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), '旧配置');
  assert.strictEqual(jf.writeText(file, '新配置'), true);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), '新配置');
  assert.strictEqual(fs.readFileSync(occupied, 'utf8'), '已有内容');
});
test('Windows 改名遇短暂占用仍覆盖已有文件，持续占用保留旧文件并清理临时文件', t => {
  const d = dir(), file = path.join(d, '状态.json');
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  fs.writeFileSync(file, '{"n":1}');
  let busy = 2, waits = 0;
  const win = isolatedModule(require.resolve('../platform/win32.js'), {}, { Atomics: { wait() { waits++; } } });
  const jf = isolatedModule(require.resolve('../jsonfile.js'), {
    './platform/index.js': { rename: (src, dst) => win.rename(src, dst, (a, b) => {
      if (busy-- > 0) throw Object.assign(Error('占用'), { code: 'EPERM' });
      fs.renameSync(a, b);
    }) },
  }, { process: { platform: 'win32', pid: process.pid } });
  assert.strictEqual(jf.writeJson(file, { n: 2 }), true);
  assert.strictEqual(waits, 2);
  assert.deepStrictEqual(readJson(file), { n: 2 });
  busy = Infinity;
  assert.strictEqual(jf.writeText(file, '失败', { preserveMode: true }), false);
  assert.deepStrictEqual(readJson(file), { n: 2 });
  assert.deepStrictEqual(fs.readdirSync(d), ['状态.json']);
});
