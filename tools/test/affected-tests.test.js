'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { affected } = require('../affected-tests.js');

function repo(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-aff-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [f, src] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    fs.writeFileSync(path.join(root, f), src);
  }
  return root;
}
const tree = {
  'remote/a.js': "require('./b.js');",
  'remote/b.js': "require('./platform');",
  'remote/platform/index.js': "require('./win32.js');",
  'remote/platform/win32.js': "const ps = path.join(__dirname, 'private-file.ps1');",
  'remote/platform/private-file.ps1': 'param()',
  'remote/c.js': '',
  'local/server.js': "require('../remote/c.js');",
  'remote/test/a.test.js': "require('../a.js');",
  'remote/test/c.test.js': "require('../c');",
  'remote/test/spawn.test.js': "spawn(process.execPath, [path.join(ROOT, 'local', 'server.js')]);",
  'remote/test/alone.test.js': "require('node:assert');",
  'tools/test/tool.test.js': "require('../t.js');",
  'tools/t.js': '',
};

test('沿 require 链往上找，含 ./x 省略扩展名和目录 index', t => {
  const root = repo(t, tree);
  assert.deepEqual(affected(root, ['remote/platform/win32.js']).tests, ['remote/test/a.test.js']);
  assert.deepEqual(affected(root, ['remote/c.js']).tests, ['remote/test/c.test.js', 'remote/test/spawn.test.js']);
});

test('测试源码提到改动文件名也算（子进程启动脚本）；非 JS 文件经提到它的模块往上找', t => {
  const root = repo(t, tree);
  assert.deepEqual(affected(root, ['local/server.js']).tests, ['remote/test/spawn.test.js']);
  assert.deepEqual(affected(root, ['remote/platform/private-file.ps1']).tests, ['remote/test/a.test.js']);
});

test('只改文档不跑测试；改测试文件本身只跑它；Windows 反斜杠路径也认', t => {
  const root = repo(t, tree);
  assert.deepEqual(affected(root, ['docs/x.md', 'README.md']).tests, []);
  assert.deepEqual(affected(root, ['remote\\test\\alone.test.js']).tests, ['remote/test/alone.test.js']);
  assert.deepEqual(affected(root, ['tools/t.js']).tests, ['tools/test/tool.test.js']);
});

test('改到测试运行方式要求全量；已删除的文件按名字仍能找到测试', t => {
  const root = repo(t, tree);
  for (const f of ['package.json', 'tools/run-tests.js', 'tools/test/win-rm-preload.js', 'tools/test/run-files.js', 'tools/test/time-reporter.js', 'tools/affected-tests.js']) {
    assert.equal(affected(root, [f]).full, true, f);
  }
  assert.deepEqual(affected(root, ['local/gone.js', 'local/server.js']).tests, ['remote/test/spawn.test.js']);
});
