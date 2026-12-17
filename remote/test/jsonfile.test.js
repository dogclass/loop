'use strict';
// remote/jsonfile.js：状态文件原子写（守卫规则 raw-write 要求状态文件都走它）
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { writeJson, writeText, readJson } = require('../jsonfile.js');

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
