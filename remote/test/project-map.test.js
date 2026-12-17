'use strict';
// N1 ① 项目地图：认子项目、定类型、增量更新、同步成子项目
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const map = require('../../local/project-map.js');

function tree(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pmap-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const put = (rel, body = 'x') => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, body); };
  put('app/.git/HEAD', 'ref: refs/heads/master\n'); put('app/README.md', '# app\n\n一个记账小程序。\n'); put('app/index.js');
  put('tool/package.json', '{}'); put('tool/a.js');
  put('宣传视频/第3集/镜头1.mp4', Buffer.alloc(4096)); put('宣传视频/第3集/字幕.srt');
  put('宣传视频/第4集/镜头1.mov', Buffer.alloc(4096));
  put('笔记/一.md'); put('笔记/二.docx');
  put('app/node_modules/x/index.js'); put('.cache/junk'); put('输出/上一单/成片.mp4');
  put('散落.txt');
  return { root, put };
}

test('认出子项目和类型：.git / 项目标记 / 音视频为主 / 文档；只装目录的往下找；依赖、隐藏、输出目录跳过', async (t) => {
  const { root } = tree(t);
  const m = await map.build(root);
  const by = Object.fromEntries(m.places.map(p => [p.rel, p]));
  assert.deepEqual(Object.keys(by).sort(), ['tool', 'app', '宣传视频/第3集', '宣传视频/第4集', '笔记'].sort());
  assert.equal(by.app.kind, 'code'); assert.equal(by.app.git, true); assert.equal(by.app.summary, '一个记账小程序。');
  assert.equal(by.tool.kind, 'code'); assert.equal(by.tool.git, false);
  assert.equal(by['宣传视频/第3集'].kind, 'video'); assert.match(by['宣传视频/第3集'].summary, /^1 个音视频/);
  assert.equal(by['笔记'].kind, 'docs');
  assert.equal(by.app.files, 2, 'node_modules 不算');
});

test('本身是 Git 项目、或小而且没套项目的文件夹不出地图（照旧整个存底）', async (t) => {
  const { root, put } = tree(t);
  fs.rmSync(path.join(root, 'app', '.git'), { recursive: true });
  assert.equal(await map.build(root), null, '没有套着的项目、也不大');
  put('.git/HEAD', 'x');
  assert.equal(await map.build(root), null);
});

test('增量更新：目录没变、不到一天沿用缓存；变了重统计', async (t) => {
  const { root, put } = tree(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pmap-state-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const first = await map.build(root, { dir, id: 'demo1', now: 1000 });
  assert.ok(map.readCache(dir, 'demo1'));
  const again = await map.build(root, { dir, id: 'demo1', now: 2000 });
  assert.equal(again.places.find(p => p.rel === 'tool').at, 1000, '没变 → 沿用');
  put('tool/b.js');
  const old = fs.statSync(path.join(root, 'tool')).mtimeMs;
  fs.utimesSync(path.join(root, 'tool'), new Date(), new Date(old + 5000));
  const third = await map.build(root, { dir, id: 'demo1', now: 3000 });
  assert.equal(third.places.find(p => p.rel === 'tool').files, 3);
  assert.equal(third.places.find(p => p.rel === 'app').at, 1000);
  const day = await map.build(root, { dir, id: 'demo1', now: 3000 + 864e5 });
  assert.ok(day.places.every(p => p.at > 3000), '满一天全部重统计');
  assert.equal(first.places.length, third.places.length);
});

test('同步成子项目：编号稳定、合规，路径对上的沿用原设置，消失的去掉，排在大文件夹后面', async (t) => {
  const { root } = tree(t);
  const m = await map.build(root);
  const parent = { id: 'demo1', label: 'demo1', path: root, verify: [], copyIgnored: [], copyUntracked: true, copyDeps: 'auto', executors: ['codex'] };
  const other = { ...parent, id: 'zzz', path: path.join(os.tmpdir(), 'zzz') };
  let list = map.syncChildren([parent, other], parent, m);
  const kids = list.filter(p => p.parent === 'demo1');
  assert.equal(kids.length, 5);
  assert.deepEqual(list.map(p => p.id).slice(-1), ['zzz'], '子项目紧跟在大文件夹后面');
  for (const k of kids) assert.match(k.id, /^demo1\.[\w-]{1,17}$/);
  const app = kids.find(k => k.label === 'app');
  assert.equal(app.path, path.join(root, 'app')); assert.equal(app.kind, 'code'); assert.deepEqual(app.executors, ['codex']);
  app.verify = ['npm test'];
  const again = map.syncChildren(list, parent, { ...m, places: m.places.filter(p => p.rel !== 'tool') });
  assert.equal(again.find(p => p.label === 'app').id, app.id);
  assert.deepEqual(again.find(p => p.label === 'app').verify, ['npm test'], '自己加过的验收照留');
  assert.ok(!again.some(p => p.label === 'tool'));
  assert.ok(map.sameChildren(again, map.syncChildren(again, parent, { ...m, places: m.places.filter(p => p.rel !== 'tool') })));
  assert.deepEqual(map.syncChildren(again, parent, null).map(p => p.id), ['demo1', 'zzz'], '不再是大文件夹 → 子项目全撤');
});
