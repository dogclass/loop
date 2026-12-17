'use strict';
// 回环萌宠浮窗接线（验收 docs/acceptance/loop-pet-1.md P1 第 4、5 项）：脚本挂进回环首页、手机页清单不带、功能表登记文件、默认关、petBridge 接口齐全。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('窗口接线：萌宠脚本挂进回环首页（核心在前），手机页清单不带，功能表登记了文件，偏好默认关', () => {
  const { LOOP_SCRIPTS, loopIndex, phoneUI } = require('../../local/loop-html.js');
  const i = LOOP_SCRIPTS.indexOf('pet/pet-core'), z = LOOP_SCRIPTS.indexOf('pet/pet-zip'), p = LOOP_SCRIPTS.indexOf('pet/pet');
  assert.ok(i >= 0 && i < z && z < p, '先 pet-core、再 pet-zip、最后 pet');
  const index = fs.readFileSync(path.join(__dirname, '../../local/public/index.html'), 'utf8');
  assert.match(loopIndex(index, { title: '回环' }), /<script src="loop\/pet\/pet\.js"><\/script>/);
  // 关了萌宠功能的版本不挂（features.excluded 按功能表的文件名去掉）
  const { table, enabled, excluded } = require('../features.js');
  const off = new Set(excluded({ ...enabled('loop'), loopPet: false }));
  assert.doesNotMatch(loopIndex(index, { title: '回环', omitted: off }), /loop\/pet\//);
  for (const f of ['local/public/loop/pet/pet.js', 'local/public/loop/pet/pet.css', 'local/public/loop/pet/pet-core.js', 'local/public/loop/pet/pet-zip.js', 'local/pet.js']) {
    assert.ok(table.loopPet.files.includes(f), f);
    if (!f.endsWith('/packs')) assert.ok(fs.existsSync(path.join(__dirname, '../..', f)), f);
  }
  // 手机页：功能全开也不带萌宠
  const ui = phoneUI(enabled('loop'));
  assert.ok(ui.manifest.length > 3);
  assert.equal(ui.manifest.some((x) => /pet/.test(x.path)), false);
  // 前端：默认关（P.on 只认 true）、只走 api()（不直接 fetch）、手机标记时不初始化
  const src = fs.readFileSync(path.join(__dirname, '../../local/public/loop/pet/pet.js'), 'utf8');
  assert.match(src, /on: p\.on === true/);
  assert.doesNotMatch(src, /\bfetch\(|XMLHttpRequest/);
  assert.match(src, /dataset\.phone === '1' \|\| window\.LoopPhone\) return/);
  assert.match(src, /if \(!S\.features\.loopPet\) return/);
  for (const k of ['open', 'close', 'toggle', 'setModel', 'setState', 'say']) assert.match(src, new RegExp('\\b' + k + '\\b[(,]'), k);
});
