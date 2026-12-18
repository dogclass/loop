'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { repoKey, normRepo, normDir } = require('../flow-repo.js');

test('仓库键：本机单按规范化目录，节点单按 node:<节点>/<项目>', () => {
  assert.strictEqual(repoKey({ cwd: '/home/u/work/app/' }, 'linux'), '/home/u/work/app');
  assert.strictEqual(repoKey({ cwd: 'G:/My/App\\' }, 'win32'), 'g:\\my\\app');
  assert.strictEqual(repoKey({ cwd: '/srv/a', node: 'vps' }, 'linux'), '/srv/a');
  assert.strictEqual(repoKey({ node: 'flow-worker-01', project: 'demo', cwd: '/x' }, 'linux'), 'node:flow-worker-01/demo');
  assert.strictEqual(repoKey({ node: 'w1' }, 'linux'), '');
  assert.strictEqual(repoKey(null), '');
  assert.strictEqual(normDir('', 'linux'), '');
});

test('旧写法统一：<节点>:<项目> 和目录都认', () => {
  assert.strictEqual(normRepo('flow-worker-01:demo', 'linux'), 'node:flow-worker-01/demo');
  assert.strictEqual(normRepo('node:w1/p', 'linux'), 'node:w1/p');
  assert.strictEqual(normRepo('G:\\A\\b', 'win32'), 'g:\\a\\b');
  assert.strictEqual(normRepo('/srv/a/', 'linux'), '/srv/a');
  assert.strictEqual(normRepo('', 'linux'), '');
});
