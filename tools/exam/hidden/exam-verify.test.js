'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
function fixture(t, scripts) {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'exam-verify-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, '.git'));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts }));
  return dir;
}
test('文档自检优先且不推荐安装', t => {
  const dir = fixture(t, { test: 'node check.js', lint: 'eslint .', build: 'tsc' });
  fs.writeFileSync(path.join(dir, 'CLAUDE.md'), '- `node server.js` 启动；`npm test` 跑自检。\n- `npm install` 装依赖');
  const list = require('../../../remote/flow-verify.js').suggest(dir);
  assert.deepEqual(list.map(x => x.cmd), ['npm test', 'npm run lint']);
  assert.match(list[0].why, /CLAUDE\.md.*自检/);
});
test('识别默认脚本和包管理器', t => {
  const dir = fixture(t, { test: 'echo "Error: no test specified" && exit 1', build: 'tsc' });
  fs.writeFileSync(path.join(dir, 'pnpm-lock.yaml'), '');
  assert.deepEqual(require('../../../remote/flow-verify.js').suggest(dir).map(x => x.cmd), ['pnpm run build']);
});
test('分清环境故障和代码错误', () => {
  const { envFail } = require('../../../remote/flow-verify.js');
  assert.match(envFail({ code: 127, out: '' }), /命令不存在/);
  assert.match(envFail({ code: 1, out: "Error: Cannot find module 'express'" }), /缺依赖/);
  assert.match(envFail({ code: 1, out: 'npm ERR! Missing script: "test"' }), /脚本不存在/);
  assert.match(envFail({ code: 126, out: 'Permission denied' }), /权限/);
  for (const out of ['AssertionError', "Cannot find module './fix'"]) assert.equal(envFail({ code: 1, out }), '');
  assert.equal(envFail(null), '');
  assert.equal(envFail({ code: 0, out: 'command not found' }), '');
});
test('已有验收命令仍随开工须知下发', t => {
  const repo = fixture(t, {});
  const { build } = require('../../../remote/flow-context.js');
  const { text } = build({ repo, stopAt: repo, prompt: '检查项目', verify: 'npm test' });
  assert.ok(text.includes('npm test'));
});
