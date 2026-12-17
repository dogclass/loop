'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');

test('启动不扫描 remote，搭建向导首次读取摘要沿用原算法并缓存', t => {
  const file = require.resolve('../../local/edition');
  const root = path.resolve(__dirname, '../..');
  const remote = path.join(root, 'remote');
  const readDir = fs.readdirSync, readFile = fs.readFileSync;
  let scans = 0;
  t.mock.method(fs, 'readdirSync', (dir, opts) => {
    if (dir !== remote) return readDir(dir, opts);
    scans++;
    return [{ name: 'a.js', isDirectory: () => false }];
  });
  t.mock.method(fs, 'readFileSync', (name, opts) => name === path.join(remote, 'a.js') ? '内容\r\n' : readFile(name, opts));
  const previous = require.cache[file];
  delete require.cache[file];
  t.after(() => { if (previous) require.cache[file] = previous; else delete require.cache[file]; });
  const edition = require(file);
  assert.ok(edition.APP_VERSION);
  assert.equal(scans, 0);
  const expected = crypto.createHash('sha1').update('remote/a.js').update('内容\n').digest('hex').slice(0, 12);
  assert.equal(edition.REMOTE_BUILD, expected);
  assert.equal(edition.REMOTE_BUILD, expected);
  assert.equal(scans, 1);
});
