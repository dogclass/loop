'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { classify, track } = require('../node-presence.js');
const H = 3600e3, DAY = H * 24;
test('两个已结束的有效日决定分类，今天、无效日、两小时边界', () => {
  for (const [rows, expected] of [
    [[], false], [[[24, 0]], false], [[[12, 9], [11, 11], [24, 21]], true],
    [[[24, 21], [12, 10]], false], [[[24, 22], [24, 0]], false],
    [[[24, 0], [24, 0], [11, 11]], true], [[[24, 0], [24, 0], [24, 22]], false]
  ]) {
    const days = rows.map(([observed, online], i) => ({ day: '2026-12-0' + (i + 1), observed: observed * H, online: online * H })).reverse();
    days.push({ day: '2026-12-07', observed: 24 * H, online: 24 * H });
    assert.equal(classify(days, '2026-12-07'), expected);
  }
});
test('跨北京零点拆分，长轮询缺口不计，tick 封顶，重启不补停机', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'presence-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let at = Date.parse('2026-12-06T15:59:30Z');
  const open = () => track(dir, () => at);
  let p = open();
  p.register('w'); at += 60000;
  p.seen('w', at - 60000, at, 90000); p.tick(['w'], 'vps');
  assert.deepEqual(p.describe('w').presence.days, ['2026-12-06','2026-12-07'].map(day => ({ day, observed: 30000, online: 30000 })));
  at += H; p.seen('w', at - H, at, 90000); p.tick(['w'], 'vps');
  assert.equal(p.describe('w').presence.days[1].observed, 150000);
  assert.equal(p.describe('w').presence.days[1].online, 30000);
  assert.equal(p.describe('vps', true).presence.days[1].online, 150000);
  p.flush(); at += DAY; p = open(); at += 60000; p.tick(['w'], 'vps');
  assert.equal(p.describe('w').presence.days.at(-1).observed, 60000);
  p.flush();
});
test('14 天落盘、7 天展示、登记前不计、同机豁免、删除与损坏恢复', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'presence-history-')), file = path.join(dir, 'node-presence.json');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const at = Date.parse('2026-12-17T00:00Z');
  const observed = Object.fromEntries(Array.from({ length: 17 }, (_, i) => ['2026-12-' + String(i + 1).padStart(2, '0'), 23 * H]));
  fs.writeFileSync(file, JSON.stringify({ observed, nodes: { w: { since: '2026-12-01', online: {} } } }));
  const p = track(dir, () => at); p.tick(['w','new'], null);
  assert.equal(p.describe('w').oftenOffline, true); assert.equal(p.describe('w', true).oftenOffline, false);
  assert.equal(p.describe('new').oftenOffline, false);
  assert.equal(p.describe('w').presence.days.length, 7);
  p.flush(); assert.equal(Object.keys(JSON.parse(fs.readFileSync(file)).observed).length, 14);
  p.remove('w'); assert.equal(JSON.parse(fs.readFileSync(file)).nodes.w, undefined);
  for (const bad of ['broken', '{"observed":[]}', '{"observed":{},"nodes":{"w":null}}']) {
    fs.writeFileSync(file, bad); assert.deepEqual(track(dir, () => at).describe('w'), { oftenOffline: false, presence: { days: [] } });
  }
});

test('深夜新登记的节点，首日只计算登记以后控制面的观测时间', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'presence-enroll-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'node-presence.json');
  let at = Date.parse('2026-12-07T23:58:00+08:00');
  fs.writeFileSync(file, JSON.stringify({ observed: { '2026-12-07': 23 * H }, nodes: {} }));
  const p = track(dir, () => at);
  p.register('late'); at += 120000; p.tick(['late'], null);
  assert.equal(p.describe('late').presence.days[0].observed, 120000);
  p.flush();
});
