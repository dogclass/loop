'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');

// 真写入一部分再报磁盘满。只拦这一份状态文件，允许同一次操作中的其他文件正常落盘。
async function partialWrite(t, file, attempt) {
  const before = fs.readFileSync(file), write = fs.writeFileSync, paths = [];
  const stub = t.mock.method(fs, 'writeFileSync', (name, data, options) => {
    if (name !== file && !(typeof name === 'string' && name.startsWith(file + '.') && name.endsWith('.tmp')))
      return write(name, data, options);
    const bytes = Buffer.from(data);
    write(name, bytes.subarray(0, Math.ceil(bytes.length / 2)), options);
    paths.push(name);
    throw Object.assign(Error('磁盘满'), { code: 'ENOSPC' });
  });
  try { await attempt(); } finally { stub.mock.restore(); }
  assert.ok(paths.length, '应命中写到一半失败的分支');
  assert.deepEqual(fs.readFileSync(file), before, '原文件逐字节不变');
  for (const tmp of paths) assert.equal(fs.existsSync(tmp), false, '不留半截临时文件');
}

module.exports = { partialWrite };
