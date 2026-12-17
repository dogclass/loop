'use strict';
// N3 C 单 · O5：工具页「按场景找」——大众说法按现有分类拼，不给 412 条逐个打标签；目录接口一次收几个分类
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { seed, listing } = require('../tools-directory.js');
const { taxonomy } = require('../tools-taxonomy.js');
const { fixture, source } = require('./helpers/loop-window.js');

test('场景只引用现有分类，查询把 scn:<id> 换成逗号隔开的分类', () => {
  const U = fixture().ctx.LPUX;
  const ids = new Set(taxonomy.map(t => t.id));
  assert.ok(U.CAT_SCENES.length >= 6);
  assert.equal(U.CAT_SCENES.map(s => s[1]).slice(0, 4).join(), '整理文件,文档表格,图片音视频,写代码');
  for (const [, , cats] of U.CAT_SCENES) assert.ok(cats.length && cats.every(c => ids.has(c)), cats.join());
  assert.match(U.catQuery({ cat: 'scn:office', sort: 'default' }), /(^|&)cat=docs%2Cdata%2Cwork(&|$)/);
  assert.match(U.catQuery({ cat: 'dev', sort: 'default' }), /(^|&)cat=dev(&|$)/, '普通分类照旧');
  assert.equal(U.sceneOf('scn:nope'), null);
});

test('场景相关性：写文章不混开发套装，生活出行不混专业金融', () => {
  const U = fixture().ctx.LPUX;
  assert.equal(U.sceneOf('scn:life')[2].join(), 'maps');
  assert.equal(U.sceneOf('scn:money')[2].join(), 'finance');
  const write = new Set(seed.filter(e => e.cats.includes('write')).map(e => e.id));
  for (const id of ['trailofbits-skills', 'addyosmani-agent-skills', 'superpowers', 'dotnet-skills', 'ecc']) assert.ok(!write.has(id), id + ' 不该在写作');
  for (const id of ['oh-story-claudecode', 'drama-skills', 'academic-research-skills']) assert.ok(write.has(id), id + ' 应在写作');
});

test('线上快照迁移：种子里有的条目套用新分类，种子里没有的不动', () => {
  const { recat } = require('../tools-refresh/recat-seed.js');
  const tob = seed.find(e => e.id === 'trailofbits-skills');
  const stale = { ...tob, cats: ['dev', 'write'], members: tob.members.map(m => ({ ...m, cat: 'write' })) };
  const extra = { ...tob, id: 'not-in-seed', cats: ['dev', 'write'] };
  const { snapshot, changed } = recat({ items: [stale, extra], updatedAt: 'x' });
  assert.equal(snapshot.items[0].cats.join(), tob.cats.join());
  assert.ok(!snapshot.items[0].cats.includes('write'));
  assert.equal(snapshot.items[0].members[0].cat, tob.members[0].cat);
  assert.equal(snapshot.items[1], extra);
  assert.equal(changed.length, 1);
});

test('guessCat：写测试、代码编辑器不算写作，写文章、论文算', () => {
  const { guessCat } = require('../tools-taxonomy.js');
  assert.notEqual(guessCat('Writes, reviews, and debugs property-based tests', 'dev'), 'write');
  assert.notEqual(guessCat('writing-plans Use when you have a spec, before writing implementation', 'method'), 'write');
  assert.equal(guessCat('Write a blog article in your voice', 'misc'), 'write');
  assert.equal(guessCat('academic paper writing with citations', 'misc'), 'write');
});

test('目录接口：几个分类取并集，认不出的分类什么也不出', () => {
  const snap = { items: seed, updatedAt: 'fixture' };
  const one = c => listing(snap, { cat: c, limit: 999 });
  const both = listing(snap, { cat: 'docs,media', limit: 999 });
  const expected = seed.filter(e => e.status === 'listed' && (e.cats.includes('docs') || e.cats.includes('media'))).length;
  assert.equal(both.total, expected);
  assert.ok(both.total >= one('docs').total && both.total >= one('media').total);
  assert.equal(listing(snap, { cat: 'nope' }).total, 0);
  assert.equal(listing(snap, { cat: 'docs,nope' }).total, one('docs').total);
});

test('工具页把场景胶囊放在分类列表上方，选中后标题换成场景名；深浅色都用主题变量', () => {
  const js = source('loop/loop-tools.js'), css = source('loop/loop.css');
  assert.match(js, /class="lptl-scn" role="group" aria-label="按场景找"/);
  assert.match(js, /data-tl="cat" data-v="scn:\$\{id\}"/);
  assert.match(js, /scene \? scene\[1\]/);
  const rule = css.match(/\.lptl-scn button\[aria-pressed="true"\] \{[^}]*\}/)[0];
  assert.match(rule, /var\(--lp-accent\)/);
  assert.doesNotMatch(css.match(/\.lptl-scn button \{[^}]*\}/)[0], /#[0-9a-f]{3,6}\b/i, '不写死颜色');
});
