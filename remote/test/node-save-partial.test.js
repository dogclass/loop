'use strict';
// 回环设置页按项保存（loop-pages.js saveNode）：只发改动的那几个字段，不带节点名。
// 本机直连只认 local-pc：没带名字时沿用原名，带了别的名字才拒。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const settings = require('../../local/node-config.js');
const { controller } = require('../../local/node-console.js');
const { fixture } = require('./helpers/home-node.js');

const ui = (a) => controller(a.dir, () => 17690, async () => { throw Error('不该走控制面'); }, { loop: true });

test('回环设置页只发项目列表也能移除项目，节点名和别的设置不动', async (t) => {
  const a = fixture(t), c = ui(a);
  const extra = path.join(a.temp, '别的项目');
  fs.mkdirSync(extra);
  await c.action({ action: 'add-project', path: extra });
  const before = settings.read(a.dir);
  assert.deepEqual(before.projects.map(p => p.id), ['demo', 'proj']);
  const shown = c.status().config.projects;
  const r = await c.action({ action: 'save', config: { projects: shown.filter(p => p.id !== 'proj') } });
  assert.deepEqual(r.config.projects.map(p => p.id), ['demo']);
  const after = settings.read(a.dir);
  assert.deepEqual(after.projects.map(p => p.id), ['demo']);
  assert.equal(after.name, before.name);
  assert.deepEqual(after.projects[0].verify, before.projects[0].verify, '留下的项目原样保留');
});

test('回环设置页只发并发也能保存；带了别的节点名或隔离方式照旧拒，配置不变', async (t) => {
  const a = fixture(t), c = ui(a);
  await c.action({ action: 'save', config: { concurrency: 2 } });
  assert.equal(settings.read(a.dir).concurrency, 2);
  const before = fs.readFileSync(path.join(a.dir, 'node.json'), 'utf8');
  await assert.rejects(c.action({ action: 'save', config: { name: 'other-pc', concurrency: 3 } }), /本机版只提供本机逐单批准节点/);
  await assert.rejects(c.action({ action: 'save', config: { isolation: 'bwrap' } }), /本机版只提供本机逐单批准节点/);
  assert.equal(fs.readFileSync(path.join(a.dir, 'node.json'), 'utf8'), before);
});
