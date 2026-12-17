'use strict';
// 回环「做完了 / 等你确认」提醒（local/public/loop/loop-notify.js）：第一次只当基线、前台轻提示、后台系统通知、开关和手机页
const test = require('node:test');
const assert = require('node:assert/strict');
const { fixture } = require('./helpers/loop-window.js');

function setup({ front = false, shown = true, extra = {} } = {}) {
  const data = { '/flow/status': { jobs: [] }, '/flow/summary': { needs: [] }, '/flow/code/sessions': { list: [] } };
  const reads = [], posts = [], made = [];
  const h = fixture({
    vps: async (p) => { reads.push(p); return JSON.parse(JSON.stringify(data[p])); },
    api: async (p, o) => { posts.push([p, o]); return { shown }; },
    ...extra,
  });
  h.ctx.document.visibilityState = front ? 'visible' : 'hidden';
  h.ctx.document.hasFocus = () => front;
  h.ctx.Notification = class { constructor(t, o) { made.push([t, o.body]); } };
  h.ctx.Notification.permission = 'granted';
  h.load('notify');
  const tick = async () => {
    const [id, t] = [...h.timers.entries()].find(([, x]) => x.ms === 3000 || x.ms === 8000);
    h.timers.delete(id); await t.fn();
  };
  return { h, data, reads, posts, made, tick };
}

test('第一次读只当基线；单子做完、冒出等你确认的事合成一条系统通知（窗口在后台）', async () => {
  const s = setup();
  s.data['/flow/status'].jobs = [{ id: 'j1', status: 'running', title: '修登录页' }];
  s.data['/flow/code/sessions'].list = [{ id: 'c1', running: true, title: '查日志' }];
  await s.tick();
  assert.equal(s.posts.length, 0);
  s.data['/flow/status'].jobs = [{ id: 'j1', status: 'done', title: '修登录页' }];
  s.data['/flow/code/sessions'].list = [{ id: 'c1', running: false, title: '查日志' }];
  s.data['/flow/summary'].needs = [{ kind: 'approve', id: 'j2', job: 'j2', title: '加缓存' }, { kind: 'notice', id: 'x' }];
  await s.tick();
  assert.equal(s.posts.length, 1);
  const [p, o] = s.posts[0];
  assert.equal(p, '/api/loop-notify'); assert.equal(o.method, 'POST');
  assert.equal(o.body.title, '回环 · 3 件事');
  assert.match(o.body.body, /做完了：修登录页/); assert.match(o.body.body, /这一轮做完了：查日志/); assert.match(o.body.body, /加缓存/);
  assert.doesNotMatch(o.body.body, /告知/);
  assert.equal(s.h.notices.length, 0, '后台不弹页内提示');
  // 没变化不再提醒
  await s.tick();
  assert.equal(s.posts.length, 1);
});

test('窗口在前台：只在页内轻提示，正开着看的那一单不提醒', async () => {
  const s = setup({ front: true, extra: { LPT: { mode: 'task', job: 'j1' } } });
  s.data['/flow/status'].jobs = [{ id: 'j1', status: 'running', title: 'A' }, { id: 'j2', status: 'running', title: 'B' }];
  await s.tick();
  s.data['/flow/status'].jobs = [{ id: 'j1', status: 'done', title: 'A' }, { id: 'j2', status: 'failed', title: 'B' }];
  await s.tick();
  assert.equal(s.posts.length, 0);
  assert.deepEqual(s.h.notices, [['没做成：B', 'err']]);
});

test('开关：两项都关就不读；关掉一项只读需要的；刚打开的那一轮只当基线；手机页不管', async () => {
  const s = setup();
  s.h.store.set('lp.notify.done', '0'); s.h.store.set('lp.notify.wait', '0');
  await s.tick();
  assert.equal(s.reads.length, 0);
  s.h.store.set('lp.notify.wait', '1');
  await s.tick();
  assert.deepEqual(s.reads, ['/flow/summary']);
  s.h.store.set('lp.notify.done', '1');
  s.data['/flow/summary'].needs = [{ kind: 'approve', id: 'j9', job: 'j9', title: 'X' }];
  await s.tick();
  assert.equal(s.posts.length, 0, '开关刚改过这一轮不提醒');
  const ph = setup({ extra: { LoopPhone: {} } });
  await ph.tick();
  assert.equal(ph.reads.length, 0);
});

test('系统通知没弹出来（不是 Windows）：用户允许过就退回浏览器通知', async () => {
  const s = setup({ shown: false });
  await s.tick();
  s.data['/flow/summary'].needs = [{ kind: 'approve', id: 'j2', job: 'j2', title: '加缓存' }];
  await s.tick();
  assert.equal(s.made.length, 1);
  assert.equal(s.made[0][0], '回环 · 等你确认');
});
