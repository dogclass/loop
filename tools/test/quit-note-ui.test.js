'use strict';
// local/public/quit-note.js：退出 / 在线更新前列出会被打断的单和会错过的定时任务
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function load(api) {
  const context = { esc: (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;'), api };
  vm.runInNewContext(fs.readFileSync(require.resolve('../../local/public/quit-note.js'), 'utf8'), context);
  return context;
}

test('没有在跑的单和定时任务：不加提示', () => {
  const c = load();
  assert.equal(c.quitNoteHtml({ jobs: [], scheds: [] }, 'quit'), '');
  assert.equal(c.quitNoteHtml(null, 'update'), '');
});

test('列出在跑 / 排队的单，标出别的节点，最多 5 条', () => {
  const c = load();
  const jobs = [
    { id: 'j1', title: '修 <登录>', status: 'running', node: 'vps' },
    { id: 'j2', title: '', status: 'verifying', node: 'home-pc' },
    ...Array.from({ length: 6 }, (_, i) => ({ id: 'q' + i, title: '排队' + i, status: 'queued', node: 'vps' })),
  ];
  const html = c.quitNoteHtml({ jobs, scheds: [] }, 'update');
  assert.match(html, /正在跑的单 2 个会被打断/);
  assert.match(html, /重新打开后可以接着做/);
  assert.match(html, /修 &lt;登录>/, '标题转义');
  assert.match(html, /j2<span class="muted">（home-pc）/, '没标题用单号，别的节点标出来');
  assert.match(html, /排队的单 6 个/);
  assert.match(html, /…共 6 个/);
  assert.ok(!html.includes('排队5'), '只列前 5 条');
});

test('定时任务：更新说补跑，退出说错过和登录自启', () => {
  const c = load();
  const scheds = [{ id: 's1', title: '每晚跑测试', whenText: '每天 02:00' }];
  const upd = c.quitNoteHtml({ jobs: [], scheds }, 'update');
  assert.match(upd, /定时任务 1 个：更新期间到点的那次，重新打开后补跑/);
  assert.ok(!upd.includes('每晚跑测试'), '更新只给个数');
  const quit = c.quitNoteHtml({ jobs: [], scheds }, 'quit');
  assert.match(quit, /退出后到点不会跑/);
  assert.match(quit, /一小时内重新打开会补跑一次/);
  assert.match(quit, /登录时自启/);
  assert.match(quit, /每晚跑测试<span class="muted"> · 每天 02:00/);
});

test('本机控制面没回话：照样提醒可能打断', () => {
  const c = load();
  assert.match(c.quitNoteHtml({ jobs: [], scheds: [], unknown: true }, 'quit'), /没查到在跑的单和定时任务/);
});

test('正在克隆 GitHub 仓库：提醒会停下并删掉没下完的文件', () => {
  const c = load();
  const html = c.quitNoteHtml({ jobs: [], scheds: [], clone: 'octo-cat/<demo>' }, 'quit');
  assert.match(html, /正在克隆 GitHub 仓库「octo-cat\/&lt;demo>」<\/b>：退出会停下克隆并删掉没下完的文件，下次打开后要重新克隆/);
  assert.match(c.quitNoteHtml({ jobs: [], scheds: [], clone: 'a/b' }, 'update'), /更新会停下克隆/);
});

test('quitNote 取 /api/quit-check，出错就不加提示', async () => {
  let asked = '';
  const ok = load(async (route) => { asked = route; return { jobs: [{ id: 'j', title: 't', status: 'running' }], scheds: [] }; });
  assert.match(await ok.quitNote('quit'), /正在跑的单 1 个/);
  assert.equal(asked, '/api/quit-check');
  const bad = load(async () => { throw new Error('断了'); });
  assert.equal(await bad.quitNote('update'), '');
});
