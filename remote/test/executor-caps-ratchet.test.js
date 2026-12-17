'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const baseline = require('./fixtures/executor-name-baseline.json');
const root = path.resolve(__dirname, '../..');

test('执行者名称特判逐文件只减不增，新文件默认上限为零', () => {
  function scan(dir) {
    for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const file = dir + '/' + entry.name;
      if (entry.isDirectory()) {
        if (!['test', 'public', 'node_modules'].includes(entry.name)) scan(file);
      } else if (entry.isFile() && file !== 'remote/executor-caps.js') {
        const source = fs.readFileSync(path.join(root, file), 'utf8');
        const count = (source.match(/[!=]==\s*'(codex|claude|agy|opencode|cursor|grok)'/g) || []).length
          + (source.match(/\.includes\((j|x|job)\.executor\)/g) || []).length;
        assert.ok(count <= (baseline[file] || 0), file + ' 命中 ' + count + ' 次，上限 ' + (baseline[file] || 0));
      }
    }
  }
  scan('remote');
  scan('local');
});
