'use strict';
// N1 ① 自动认路：点名 / 按内容 / 没把握先问 / 拆单
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { route, splitPrompt } = require('../flow-place.js');

const kids = [
  { id: 'demo1.vps-console-1a2b', label: 'vps-console', kind: 'code' },
  { id: 'demo1.shop-site-3c4d', label: 'shop-site', kind: 'code' },
  { id: 'demo1.5e6f', label: '宣传视频/第3集', kind: 'video' },
  { id: 'demo1.7a8b', label: 'xhs-images', kind: 'folder' },
];

test('点名子项目或路径就直接用它，长名优先（vps 不误配 vps-console 之外的）', () => {
  assert.deepEqual(route('修 vps-console 的登录页', kids), { pick: 'demo1.vps-console-1a2b', why: '任务里点名了『vps-console』' });
  assert.equal(route('把 宣传视频/第3集 降噪', kids).pick, 'demo1.5e6f');
  assert.equal(route('给第3集降噪', kids).pick, 'demo1.5e6f', '只写最后一级名字也算点名');
  assert.equal(route('SHOP-SITE 首页改个字', kids).pick, 'demo1.shop-site-3c4d', '不分大小写');
});

test('按内容判断：只有一个同类子项目才直接定，同类有几个就先问', () => {
  const r = route('把开头那段的背景噪音去掉', kids);
  assert.ok(r.ask, '没有命中任何内容词 → 问');
  const v = route('给视频加字幕', kids);
  assert.equal(v.pick, 'demo1.5e6f');
  assert.match(v.why, /按任务内容判断（视频相关/);
  const c = route('修一个登录报错的 bug', kids);
  assert.deepEqual(c.ask, ['demo1.vps-console-1a2b', 'demo1.shop-site-3c4d'], '两个代码项目 → 只在这两个里问');
});

test('看不出来就问全部；只有一个子项目时直接用', () => {
  assert.deepEqual(route('整理一下', kids).ask, kids.map(k => k.id));
  assert.equal(route('整理一下', kids.slice(0, 1)).pick, kids[0].id);
});

test('一个任务涉及几个子项目、每段都认得出 → 拆单；有一段认不出就问', () => {
  const r = route('vps-console 改登录按钮，第3集换片头', kids);
  assert.deepEqual(r.split.map(s => [s.id, s.part]), [['demo1.vps-console-1a2b', 'vps-console 改登录按钮'], ['demo1.5e6f', '第3集换片头']]);
  assert.match(splitPrompt('原话', r.split[1]), /^原话\n\n（自动拆单：这一单只做『宣传视频\/第3集』里的部分——第3集换片头/);
  const vague = route('前端改按钮、视频换片头', kids);
  assert.ok(vague.ask, '「前端」对得上两个代码项目，不能拆，先问');
  const both = route('vps-console 和 shop-site 都升级一下', kids);
  assert.deepEqual(both.ask, ['demo1.vps-console-1a2b', 'demo1.shop-site-3c4d'], '一句里点了两个、分不开 → 在这两个里问');
});

test('新手写法也认得：「第 3 集」带空格、「第三集」中文数字、全角数字都对上「第3集」', () => {
  const eps = [
    { id: 'e1', label: '宣传视频/第1集', kind: 'video' }, { id: 'e3', label: '宣传视频/第3集', kind: 'video' },
    { id: 'e12', label: '宣传视频/第12集', kind: 'video' }, { id: 'c', label: 'vps-console', kind: 'code' },
  ];
  for (const t of ['给第 3 集降噪', '给第三集降噪', '给第３集降噪', '第 3集 去掉底噪']) assert.equal(route(t, eps).pick, 'e3', t);
  assert.equal(route('第十二集加字幕', eps).pick, 'e12');
  assert.equal(route('修 vps - console 的 bug', eps).pick, 'c'); // 去空白后照样认得
  assert.notEqual(route('第十集降噪', eps).pick, 'e1'); // 第10集不会误配第1集
});
