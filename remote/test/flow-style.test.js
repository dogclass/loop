'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const flow = require('../flow');

// 补丁里只是长得像凭据（测试假数据、示例邮箱）：不作废整单，单上记位置，批准前提示核对；位置不带内容。
test('补丁长得像凭据：单上记文件行号、日志一句、批准前要核对；没有了就清掉', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-style-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const cwd = fs.realpathSync(dir);
  const api = flow({ HOME: cwd, CONF_DIR: path.join(cwd, 'conf') }, { noTimers: true });
  const j = { id: 's1', status: 'awaiting', cwd, files: [], sha256: 'a'.repeat(64), verify: 'npm test', verifyResult: { code: 0 }, log: '' };
  api._t.jobs().push(j);
  const where = Array.from({ length: 25 }, (_, i) => `remote/test/a.test.js 第 ${i + 1} 行`);
  api._t.markStyle(j, where);
  assert.equal(j.styleHits.length, 20);
  assert.match(j.log, /25 处长得像凭据（remote\/test\/a\.test\.js 第 1 行、.*等），多半是测试假数据；合并前请核对/);
  assert.ok(api._t.assess(j).some(s => /补丁里有 20 处长得像凭据.*请核对/.test(s)));
  api._t.markStyle(j, []);
  assert.equal(j.styleHits, undefined);
  assert.ok(!api._t.assess(j).some(s => /长得像凭据/.test(s)));
});
