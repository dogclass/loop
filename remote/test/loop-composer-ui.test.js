'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fixture, deferred } = require('./helpers/loop-window.js');
const pause = () => new Promise(resolve => setImmediate(resolve));
const action = id => ({ id, slash: id, enabled: true, surfaces: { ui: true } });

function composer(vps, extra = {}) {
  const sent = [], opened = [], project = { node: 'local-pc', project: 'photos' };
  const h = fixture({ vps, LPT: { mode: 'new', version: 1, ctx: () => project, open: id => opened.push(id), openNew: fill => opened.push(fill) }, ...extra });
  const host = h.add('composer', { contains: () => true, querySelector: () => ({ click: () => sent.push(input.value) }) });
  const input = h.add('lp-input', { closest: () => host, selectionStart: 0, selectionEnd: 0 });
  const menu = h.add('lp-cm', { hidden: true }), card = h.add('lp-cc', { hidden: true });
  const f = h.load('composer', 'M, K, runTyped, choose, cardClose, onInput, useInit, close, actions');
  const write = text => { input.value = text; input.setSelectionRange(text.length, text.length); };
  input.dispatchEvent = () => f.onInput(input);
  const run = text => { write(text); return f.runTyped(h.ctx.LPUX.typedCmd(text), text); };
  return { ...h, ...f, project, sent, opened, host, input, menu, card, write, run };
}

test('动作清单晚到，任务、项目、输入框或文字任一变化都不发送', async () => {
  for (const change of [h => h.ctx.LPT.version++, h => { h.project.project = 'other'; },
    h => { h.write('下一个任务'); }, h => h.add('lp-input', { value: '/status' })]) {
    const d = deferred(), h = composer(() => d.promise);
    const send = h.run('/status'); change(h); d.resolve({ actions: [] }); await send;
    assert.deepEqual(h.sent, []); assert.equal(h.card.hidden, true);
  }
});
test('断线或回包不全不借上一单的动作表，不把本地命令发给模型，重试成功才清理', async () => {
  let ok = true, malformed = false;
  const h = composer(async url => {
    if (url === '/flow/act') return { running: 1 };
    if (!ok) throw Error('暂时连不上');
    if (malformed) return {};
    return { actions: h.project.project === 'photos' ? [] : [action('status')] };
  });
  await h.actions(); h.project.project = 'notes'; ok = false; await h.run('/status');
  assert.equal(h.input.value, '/status'); assert.match(h.notices.at(-1)[0], /没有发送.*重试/);
  ok = true; malformed = true; await h.run('/status'); assert.equal(h.input.value, '/status');
  malformed = false; await h.run('/status'); assert.deepEqual(h.sent, []); assert.equal(h.input.value, ''); assert.match(h.card.innerHTML, /在跑/);
  await h.run('/ordinary 消息'); assert.deepEqual(h.sent, ['/ordinary 消息']);
});
test('关结果卡片、换任务或改草稿后，审查回执不会强制跳页，连点只执行一次', async () => {
  for (const change of [h => h.cardClose(), h => h.ctx.LPT.version++, h => h.write('新内容')]) {
    const reply = deferred(), calls = [];
    const h = composer(async url => {
      if (url !== '/flow/act') return { actions: [action('review')] };
      calls.push(url); return reply.promise;
    });
    const start = h.run('/review'); await pause(); assert.equal(h.card.hidden, false);
    await h.run('/review'); change(h); const wasClosed = h.card.hidden;
    reply.resolve({ id: 'fresh' }); await start;
    assert.deepEqual(h.opened, []); assert.equal(h.card.hidden, wasClosed); assert.equal(calls.length, 1);
  }
});
test('压缩确认期间换对话不提交；失败的动作保留原文，使用草稿交给新任务页核对', async () => {
  const confirm = deferred(), bodies = [];
  const h = composer(async (url, o) => {
    if (url !== '/flow/act') return { actions: [action('compact'), action('btw'), action('init')] };
    bodies.push(o.body); if (o.body.action === 'btw') throw Error('断开');
    return { draft: '工作说明' };
  }, { ask: () => confirm.promise });
  h.project.chat = 'chat-a';
  const pending = h.run('/compact'); await pause(); h.project.chat = 'chat-b'; confirm.resolve({}); await pending;
  assert.deepEqual(bodies, []); assert.equal(h.input.value, '/compact');
  await h.run('/btw 怎么分组'); assert.equal(h.input.value, '/btw 怎么分组'); assert.match(h.card.innerHTML, /原文已保留/);
  await h.run('/init'); await h.useInit(); assert.equal(h.opened[0].project, 'photos'); assert.match(h.opened[0].prompt, /工作说明/);
});
test('@ 文件只插入当前目录的结果，光标移走或正在选拼音时不接受旧菜单', async () => {
  const d = deferred(), h = composer(() => d.promise);
  h.write('@资'); h.onInput(h.input);
  const pending = h.timers.get(h.M.timer).fn();
  h.project.project = 'other'; d.resolve({ files: [{ path: '资料.md' }] }); await pending;
  assert.equal(h.menu.hidden, true); assert.equal(h.input.value, '@资');
  h.onInput(h.input); await h.timers.get(h.M.timer).fn();
  assert.match(h.menu.innerHTML, /资料.md/);
  let stopped = false;
  const key = { target: h.input, key: 'Enter', preventDefault() { stopped = true; }, stopPropagation() {} };
  h.events.compositionstart[0](key); h.events.keydown[0](key);
  assert.equal(stopped, false); assert.equal(h.input.value, '@资');
  h.events.compositionend[0](key); await h.timers.get(h.M.timer).fn();
  h.input.setSelectionRange(0, 0); h.choose(); assert.equal(h.input.value, '@资');
  h.write('@资'); h.onInput(h.input); await h.timers.get(h.M.timer).fn();
  h.choose(); assert.equal(h.input.value, '@资料.md ');
});

test('F7 节点会话开在项目子目录：@ 找文件带上 subdir；本机目录不带', async () => {
  const urls = [];
  const h = composer(async url => { urls.push(url); return { files: [{ path: 'main.js' }] }; });
  h.project.subdir = 'app/ui';
  h.write('@ma'); h.onInput(h.input); await h.timers.get(h.M.timer).fn();
  assert.match(urls.at(-1), /^\/flow\/project-files\?node=local-pc&project=photos&subdir=app%2Fui&q=ma/);
  delete h.project.node; delete h.project.project; h.project.cwd = 'D:/proj';
  h.write('@mb'); h.onInput(h.input); await h.timers.get(h.M.timer).fn();
  assert.doesNotMatch(urls.at(-1), /subdir/);
});

test('Code 的 /rename 取消、保存失败与超长 /btw 都保留输入，改名成功才清空', async () => {
  let ok = false, calls = 0;
  const h = composer(null, { lpCode: { cmds: () => ({ acts: ['btw', 'rename'].map(id => ({ ...action(id), local: async () => { calls++; return ok; } })) }) } });
  h.input.id = 'cm-input';
  await h.run('/rename 长标题'); assert.equal(h.input.value, '/rename 长标题');
  ok = true; await h.run('/rename 短标题'); assert.equal(h.input.value, '');
  const long = '/btw ' + '问'.repeat(1001);
  await h.run(long); assert.equal(calls, 2); assert.equal(h.input.value, long);
  assert.match(h.notices.at(-1)[0], /1000/);
});

test('Code 里手打和回环动作同名的 CLI 命令（claude:review）：发出去还原成 /review，别的命令原样发', async () => {
  const h = composer(null, { lpCode: { cmds: () => ({ acts: [action('review')], cli: [{ slash: 'claude:review', send: '/review' }, { slash: 'init', send: '/init' }] }) } });
  h.input.id = 'cm-input';
  await h.run('/claude:review 看下改动'); assert.deepEqual(h.sent, ['/review 看下改动']);
  await h.run('/init'); assert.deepEqual(h.sent, ['/review 看下改动', '/init']);
});

test('F4 / 菜单选中和回环动作重名的 CLI 命令（claude:rename）：填进去带家名，回车发给 CLI，不跑回环的改名', async () => {
  let renamed = 0;
  const h = composer(null, { lpCode: { cmds: () => ({ acts: [{ ...action('rename'), local: async () => { renamed++; return true; } }], cli: [{ id: 'cli:rename', slash: 'claude:rename', send: '/rename', enabled: true, group: 'cli', surfaces: { ui: true } }] }) } });
  h.input.id = 'cm-input';
  h.write('/'); h.onInput(h.input);
  h.M.i = h.M.flat.findIndex(x => x.a.slash === 'claude:rename'); h.choose();
  assert.equal(h.input.value, '/claude:rename ');
  await h.run('/claude:rename 新名字');
  assert.equal(renamed, 0); assert.deepEqual(h.sent, ['/rename 新名字']);
});

test('F3 鼠标点 / 菜单里的 /model：当场执行且这次点击不再往下传（不被 Code 页的点外面就关收掉）', () => {
  let opened = 0;
  const h = composer(null, { lpCode: { cmds: () => ({ acts: [{ ...action('model'), local: () => { opened++; } }], cli: [] }) } });
  h.input.id = 'cm-input';
  h.write('/'); h.onInput(h.input);
  assert.equal(h.M.on, true);
  const row = { dataset: { i: '0' } };
  let stopped = 0, prevented = 0;
  h.events.click.forEach(fn => fn({
    preventDefault() { prevented++; }, stopPropagation() { stopped++; },
    target: { closest: s => s === '#lp-cm .lp-cm-r' ? row : null },
  }));
  assert.equal(opened, 1);
  assert.equal(stopped, 1); assert.equal(prevented, 1);
});

test('O5/U10 点击可点的 @ 和 / 按钮插入触发符并打开菜单，再点收起', async () => {
  const h = composer(async url => url.includes('project-files')
    ? { files: [{ path: '文档/计划.md' }] }
    : { actions: [action('status')] });
  const clickBtn = ch => {
    const btn = { dataset: { cmIns: ch }, closest: s => s === '.lp-composer' ? h.host : null };
    h.host.querySelector = () => h.input;
    h.events.click.forEach(fn => fn({
      preventDefault() {},
      target: { closest: s => s === '[data-cm-ins]' ? btn : null },
    }));
  };
  clickBtn('@');
  assert.equal(h.input.value, '@');
  assert.equal(h.M.on, true); assert.equal(h.M.ch, '@');
  await h.timers.get(h.M.timer).fn();
  assert.match(h.menu.innerHTML, /计划\.md/);
  // 再点一次 @ 按钮收起菜单
  clickBtn('@');
  assert.equal(h.M.on, false);
  // 已有文字时点 / 自动补空格并打开命令菜单
  h.write('检查一下');
  clickBtn('/');
  assert.equal(h.input.value, '检查一下 /');
  assert.equal(h.M.on, true); assert.equal(h.M.ch, '/');
});
