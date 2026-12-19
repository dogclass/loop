'use strict';
const { gitRepo } = require('./helpers/git-fixture.js');
const { waitFor } = require('./helpers/wait-for.js');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { testWindow } = require('./fixtures/window.js');
const make = require('../feishu-app.js');
const makeFlow = require('../flow.js');
const SECRET = 'test-only-secret';
function fixture(t, opts = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-phone-')));
  const dir = path.join(home, '.config', 'vpsc');
  fs.mkdirSync(path.join(dir, 'flow'), { recursive: true });
  let now = Date.now(), app, flow, tokens = 0;
  t.after(async () => {
    app?.stop();
    flow?._t.saveNow();
    await fs.promises.rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const run = { id: 'r1', wait: { kind: 'confirm', why: '确认继续', at: Date.now() },
    status: 'waiting', steps: [{ type: 'confirm' }], i: 1, name: '测试流程', log: [], jobs: [] };
  const review = { ...run, id: 'manual', wait: { kind: 'approve', job: 'j1', at: Date.now(), manual: true } };
  fs.writeFileSync(path.join(dir, 'flow/runs.json'), JSON.stringify([run, review]));
  const sign = testWindow(dir), messages = [], chats = [], endpoints = [], sockets = [];
  flow = makeFlow({ CONF_DIR: dir, HOME: home, getFeishu: () => app, ...(opts.loop && { edition: 'loop', localControl: true }) },
    { noTimers: true, offlineExecutors: opts.offlineExecutors });
  const chat = opts.chat || { handle: async (p, m, q, body) => {
    if (m === 'GET') return [200, { id: 'c1', slot: 'one', cwd: opts.chatCwd, msgs: [{ n: 1, role: 'assistant', text: '这次的完整回复' }] }];
    chats.push(await body()); return [200, { id: 'c1' }]; } };
  const fetch = async (url, request) => {
    if (url.endsWith('/callback/ws/endpoint')) {
      endpoints.push(JSON.parse(request.body));
      if (opts.endpoint) return opts.endpoint();
      return { ok: true, json: async () => ({ code: 0, data: { URL: 'wss://fixture.invalid/ws?service_id=17' } }) };
    }
    if (url.includes('/auth/')) { tokens++; return { ok: true, json: async () => ({ code: 0, tenant_access_token: 'token', expire: 7200 }) }; }
    assert.ok(url.includes('/messages?')); messages.push(JSON.parse(request.body));
    if (opts.failSend) throw Error('发送失败');
    return { ok: true, json: async () => ({ code: 0, data: { chat_id: opts.sentChatId } }) };
  };
  const connect = (url, handlers) => {
    const socket = { url, handlers, frames: [], send(bytes) { this.frames.push(bytes); }, close() { this.closed = true; handlers.close(); } };
    sockets.push(socket);
    queueMicrotask(() => opts.failHandshake ? handlers.close() : handlers.open());
    return socket;
  };
  const restart = () => {
    app?.stop();
    app = make({ CONF_DIR: dir, flow, chat, fetch, connect, now: () => now });
    if (opts.loop) app.start();
  };
  restart();
  const call = (method, b, from = 'console', route = 'feishu-app') =>
    flow.handle('/flow/' + route, method, new URLSearchParams(), () => b, from);
  const set = (id, fields = {}) => call('POST', sign({ action: 'feishu-app', id, ...fields }), 'client', 'window-action');
  let seq = 0;
  const msg = (who, text, type = 'p2p', message_id) => app.receive({ header: { event_type: 'im.message.receive_v1', event_id: String(++seq) },
    event: { sender: { sender_type: 'user', sender_id: { open_id: who } },
      message: { message_id, chat_id: type === 'p2p' ? 'oc_' + who : 'oc_group', chat_type: type, message_type: 'text', content: JSON.stringify({ text }) } } });
  const click = (value, who = 'me', chatId = 'oc_' + who) => app.receive({ header: { event_type: 'card.action.trigger', event_id: String(++seq) },
    event: { operator: { open_id: who }, context: { open_chat_id: chatId }, action: { value } } });
  return { dir, home, sign, flow, chat, now: () => now, call, set, msg, click, messages, chats, endpoints, sockets, restart, app: () => app, advance: ms => { now += ms; }, tokens: () => tokens };
}
const creds = { appId: 'cli_test', secret: SECRET };
const flush = () => new Promise(resolve => setImmediate(resolve));
test('回环在未配置或已关闭时不拨号，开启、关闭和重启都沿用窗口签名和同一份绑定', async t => {
  const f = fixture(t, { loop: true });
  f.app().start();
  await f.app().tick(); await f.msg('other', '进展');
  assert.equal((await f.call('GET', {}))[1].enabled, false);
  assert.equal((await f.set('on'))[0], 400);
  assert.deepEqual([f.endpoints.length, f.sockets.length, f.tokens()], [0, 0, 0]);
  for (const id of ['save', 'test', 'on', 'off', 'bind', 'unbind']) {
    const b = { action: 'feishu-app', id, ...creds };
    for (const source of ['client', 'console', 'mcp', 'feishu']) assert.equal((await f.call('POST', b, source))[0], 403);
    assert.equal((await f.call('POST', { ...f.sign(b), id: id === 'off' ? 'on' : 'off' }, 'client', 'window-action'))[0], 403);
  }
  assert.equal(f.endpoints.length, 0);
  await bound(f); await flush();
  assert.deepEqual(f.endpoints, [{ AppID: creds.appId, AppSecret: SECRET }]);
  assert.equal(f.app().status().connected, true);
  const first = f.sockets[0], [, off] = await f.set('off');
  assert.equal(first.closed, true);
  assert.deepEqual([off.enabled, off.configured, off.bound, off.connected], [false, true, true, false]);
  first.handlers.open(); first.handlers.close();
  assert.equal(f.app().status().connected, false);
  f.restart(); await flush();
  await f.msg('me', '派单'); await f.app().notification({ ev: 'Notify', msg: '提醒' }); await f.app().tick();
  assert.deepEqual([f.endpoints.length, f.sockets.length, f.messages.length, f.chats.length], [1, 1, 1, 0]);
  assert.equal((await f.set('on'))[1].enabled, true); await flush();
  assert.equal(f.sockets.length, 2); assert.equal(f.app().status().connected, true);
  await f.msg('me', '风险审批');
  assert.equal(JSON.parse(f.messages.at(-1).content).text, '请到电脑控制台操作');
  f.restart(); await flush();
  assert.equal(f.sockets.length, 3); assert.equal(f.app().status().bound, true);
});
test('回环忽略不完整的旧配置，关闭时丢弃迟到的长连接地址，重复开启不再拨号', async t => {
  let resolve;
  const endpoint = new Promise(done => { resolve = done; });
  const f = fixture(t, { loop: true, endpoint: () => endpoint });
  const file = path.join(f.dir, 'feishu-app.json');
  for (const old of [null, { secret: SECRET }, { appId: creds.appId, secret: '  ' }, { boardCards: false }]) {
    fs.writeFileSync(file, JSON.stringify(old)); f.restart();
    assert.equal(f.app().status().configured, false);
  }
  assert.equal(f.endpoints.length, 0);
  fs.writeFileSync(file, JSON.stringify(creds)); f.restart();
  assert.equal(f.endpoints.length, 1, '没有开关字段的旧版应用照常收信');
  await f.set('off');
  resolve({ ok: true, json: async () => ({ code: 0, data: { URL: 'wss://fixture.invalid/ws?service_id=17' } }) });
  await flush();
  assert.equal(f.sockets.length, 0);
  await f.set('on'); await f.set('on'); await flush();
  assert.equal(f.endpoints.length, 2); assert.equal(f.sockets.length, 1);
});
test('关闭私聊时主控仍在回应，迟到的额度错误不能再派单，没发出的回复不能当作已发', async t => {
  const f = fixture(t, { loop: true, chatCwd: '/repo' });
  await bound(f); await f.msg('me', '读说明');
  const jobs = captureJobs(t, f), before = f.messages.length;
  const handle = f.chat.handle;
  let finish;
  f.chat.handle = () => new Promise(resolve => { finish = resolve; });
  f.app().replyReady({ id: 'c1', slot: 'one' }, { n: 1 });
  const tick = f.app().tick();
  await f.set('off');
  finish([200, { msgs: [{ n: 1, text: '读完了' }] }]); await tick;
  assert.equal(f.messages.length, before);
  await f.set('on'); f.chat.handle = handle;
  await f.app().tick();
  assert.equal(f.messages.length, before + 1);
  f.chat.handle = (p, m, ...args) => m === 'GET' ? handle(p, m, ...args) : new Promise(resolve => { finish = resolve; });
  const msg = f.msg('me', '读文档');
  await flush(); await f.set('off');
  finish([400, { error: 'usage credits' }]); await msg;
  assert.equal(jobs.length, 0); assert.equal(f.messages.length, before + 1);
});
test('回环关闭后马上重开，旧连接排队的消息和迟到的额度错误不能触发新任务', async t => {
  const f = fixture(t, { loop: true, chatCwd: '/repo' });
  await bound(f); await f.msg('me', '查一下进度');
  const jobs = captureJobs(t, f), before = f.messages.length, handle = f.chat.handle;
  let finish;
  f.chat.handle = (p, m, ...args) => m === 'GET' ? handle(p, m, ...args) :
    new Promise(resolve => { finish = resolve; });
  const first = f.msg('me', '查磁盘');
  await flush();
  const queued = f.msg('me', '改好这份文档');
  await f.set('off'); await f.set('on');
  f.chat.handle = handle;
  finish([400, { error: 'usage credits' }]);
  await Promise.all([first, queued]);
  assert.deepEqual([jobs.length, f.chats.length, f.messages.length], [0, 1, before]);
  await f.msg('me', '继续查进度');
  assert.equal(f.chats.at(-1).text, '继续查进度');
});
test('回环绑定码正好 10 分钟失效，10 次猜错作废，重投不多扣，换人须解绑后重新取码', async t => {
  const f = fixture(t, { loop: true });
  await f.set('save', creds);
  const code = async () => (await f.set('bind'))[1].code;
  const old = await code();
  f.advance(600000);
  await f.msg('me', old); await f.msg('me', '绑定 ' + old);
  assert.equal(f.app().status().bound, false);
  const used = await code(), wrong = used === '000000' ? '999999' : '000000';
  await f.msg('other', '绑定 ' + used, 'group');
  const state = () => JSON.parse(fs.readFileSync(path.join(f.dir, 'feishu-app.json')));
  await f.msg('other', wrong, 'p2p', 'retry'); await f.msg('other', wrong, 'p2p', 'retry');
  assert.equal(state().challenge.tries, 9);
  f.restart();
  for (let i = 0; i < 8; i++) await f.msg('other', '绑定 ' + wrong);
  assert.equal(state().challenge.tries, 1);
  await f.msg('other', wrong);
  assert.equal(state().challenge, null);
  await f.msg('me', used); await f.msg('me', '进展');
  assert.equal(f.app().status().bound, false);
  assert.deepEqual([f.tokens(), f.messages.length, f.chats.length], [0, 0, 0]);
  const valid = await code();
  f.advance(599999);
  await Promise.all([f.msg('me', valid), f.msg('stranger', valid)]);
  assert.equal(state().challenge, null); assert.equal(state().owner, 'me');
  f.restart();
  await f.msg('stranger', '进展'); await f.msg('stranger', '派单'); await f.msg('me', '派单', 'group');
  assert.equal(await f.click({ action: 'approve' }, 'stranger'), undefined);
  assert.deepEqual(f.messages.map(m => [m.receive_id, JSON.parse(m.content).text]), [['me', '绑定成功']]);
  assert.equal(f.chats.length, 0);
  assert.equal((await f.set('bind'))[0], 400);
  await f.set('unbind');
  assert.equal(state().p2pHash, undefined);
  await f.msg('stranger', '绑定 ' + valid);
  assert.equal(f.app().status().bound, false);
  const cancelled = await code();
  await f.set('off'); assert.equal((await f.set('bind'))[0], 400); await f.set('on');
  await f.msg('stranger', cancelled);
  assert.equal(f.app().status().bound, false);
  await f.msg('stranger', '绑定 ' + await code());
  assert.equal(state().owner, 'stranger');
});
test('已绑定的旧 VPS 只从本人私聊或给本人发卡的回执补齐会话信息，不采信转发卡片的来源', async t => {
  const opts = {}, f = fixture(t, opts);
  await bound(f);
  const { h, get } = settingsWindow(f);
  const value = { action: 'node-approve' };
  for (const via of ['收到私聊', '发卡回执']) {
    appConfig(f, { p2pHash: undefined });
    await h.ctx.ACTS['fs-status']();
    assert.match(get('fs-pair-hint').textContent, /进展/);
    // 没有会话信息时只提示本人先私聊，不执行，也不采信这次点击的会话
    assert.match((await f.click(value, 'me', 'oc_group')).toast.content, /进展/);
    assert.equal(await f.click(value, 'stranger', 'oc_group'), undefined);
    if (via === '收到私聊') await f.msg('me', '进展');
    else {
      opts.sentChatId = 'oc_me';
      await f.app().notification({ ev: 'Notify', title: '提醒', msg: '待确认' });
    }
    f.restart();
    await h.ctx.ACTS['fs-status']();
    assert.doesNotMatch(get('fs-pair-hint').textContent, /进展/);
    assert.equal(await f.click(value, 'me', 'oc_group'), undefined);
    assert.equal((await f.click(value)).toast.content, '请到电脑控制台操作');
    assert.doesNotMatch(fs.readFileSync(path.join(f.dir, 'feishu-app.json'), 'utf8'), /oc_me|oc_group/);
  }
});
test('测试连接实际完成握手，不写凭据、不收信，失败不回显供应商原文，已连接时不重复拨号', async t => {
  const opts = { loop: true }, f = fixture(t, opts);
  const b = { action: 'feishu-app', id: 'test', ...creds };
  assert.equal((await f.call('POST', { ...f.sign(b), secret: 'changed' }, 'client', 'window-action'))[0], 403);
  assert.equal((await f.set('test', { appId: creds.appId }))[0], 400);
  assert.equal(f.endpoints.length, 0);
  assert.deepEqual(await f.set('test', creds), [200, { ok: true }]);
  assert.equal(f.sockets[0].closed, true);
  assert.equal(f.app().status().configured, false);
  assert.equal(fs.existsSync(path.join(f.dir, 'feishu-app.json')), false);
  assert.equal(fs.existsSync(path.join(f.dir, 'flow/audit.jsonl')), false);
  opts.failHandshake = true;
  assert.match((await f.set('test', creds))[1].error, /长连接失败/);
  opts.failHandshake = false;
  opts.endpoint = () => ({ ok: false, json: async () => ({ code: 123, msg: SECRET }) });
  const [status, failed] = await f.set('test', creds);
  assert.equal(status, 400); assert.match(failed.error, /123/);
  assert.ok(!JSON.stringify(failed).includes(SECRET));
  delete opts.endpoint;
  await bound(f); await flush();
  const count = f.sockets.length;
  assert.deepEqual(await f.set('test', { appId: creds.appId }), [200, { ok: true }]);
  assert.equal(f.sockets.length, count); assert.equal(f.app().status().connected, true);
  assert.equal((await f.set('test', { appId: 'cli_other' }))[0], 400);
  assert.deepEqual(f.endpoints.at(-1), { AppID: creds.appId, AppSecret: SECRET });
});
function settingsWindow(f, read = async () => (await f.call('GET', {}))[1]) {
  const { fixture: windowFixture, source } = require('./helpers/loop-window.js');
  const copied = [], calls = [];
  const h = windowFixture({ AI: {}, ACTS: {}, copyText: s => copied.push(s), api: async () => ({}), nodeApi: async () => ({}),
    vps: async (route, options) => {
      if (route !== '/flow/feishu-app') return {};
      calls.push(options?.body?.id || 'status');
      if (!options?.body) return read();
      assert.equal(options.method, 'POST'); assert.equal(options.body.action, 'feishu-app');
      const [code, r] = await f.call('POST', f.sign(options.body), 'client', 'window-action');
      if (code !== 200) throw Error(r.error);
      return r;
    } });
  const form = source('index.html').match(/<fieldset id="fs-panel"[\s\S]*?<\/fieldset>/)[0];
  assert.match(form, /id="fs-app-secret" type="password"/);
  assert.match(form, /data-act="fs-test">测试连接/);
  for (const [, id] of form.matchAll(/id="([^"]+)"/g)) h.add(id, { defaultValue: '' });
  for (const [, act] of form.matchAll(/data-act="([^"]+)"/g)) h.add('[data-act="' + act + '"]');
  const get = id => h.elements.get(id);
  const toggle = get('fs-enabled');
  toggle.addEventListener = (name, fn) => { toggle[name] = fn; };
  h.ctx.S.page = 'settings';
  h.part('app.js', 'const feishuPanel =', 'function idleRepoRow');
  h.part('app.js', 'for (const [selector, option] of', "$('#set-auto-opt').addEventListener");
  h.run('Object.assign(ACTS, {' + source('app.js').match(/  'fs-copy':[\s\S]*?(?=  'bk-dir':)/)[0] + '});');
  return { h, get, copied, calls, toggle };
}
test('VPS 设置首次读取尚未完成时测试连接，向导照常显示，保留输入且不自动保存', async t => {
  const f = fixture(t), initial = require('./helpers/loop-window.js').deferred();
  const { h, get, calls } = settingsWindow(f, () => initial.promise);
  h.ctx.document.documentElement.hasAttribute = () => false;
  h.ctx.S.st = null;
  h.add('[data-act="idle-save"]');
  h.ctx.showBackups = async () => {};
  h.ctx.showIdleSources = () => {};
  h.part('app.js', 'function renderSettings()', 'for (const [selector, option] of');
  h.ctx.renderSettings();
  get('fs-app-id').value = creds.appId; get('fs-app-secret').value = SECRET;
  await h.ctx.ACTS['fs-test']();
  assert.match(get('fs-result').textContent, /测试通过/);
  initial.resolve(f.app().status()); await flush();
  assert.deepEqual(calls, ['status', 'test']);
  assert.equal(get('fs-guide').open, true);
  assert.match(get('fs-pair-hint').textContent, /发布应用/);
  assert.match(get('fs-steps').innerHTML, /im:message:send_as_bot/);
  assert.equal(get('fs-app-id').value, creds.appId);
  assert.equal(get('fs-app-secret').value, SECRET);
  assert.equal(f.app().status().configured, false);
});
test('两版共用向导：逐项复制三项权限，用页面列出的事件和回调走回环长连接收帧', async t => {
  const { encode, decode } = require('../feishu-frame.js');
  const opts = { loop: true }, f = fixture(t, opts);
  const { h, get, copied, calls, toggle } = settingsWindow(f);
  const page = h.add('page-settings');
  let panel;
  h.add('lps-feishu', { append: el => { panel = el; } });
  h.part('app.js', 'function renderUpdate(', '// ---------------------------------------------------------------- 连接状态');
  const pages = h.load('pages', 'settings, setPaint, P');
  await pages.settings(); await flush();
  assert.equal(panel, get('fs-panel')); assert.equal(get('fs-guide').open, true);
  const steps = get('fs-steps').innerHTML;
  assert.match(steps, /自建应用[\s\S]*机器人[\s\S]*权限[\s\S]*事件和卡片回调，两处都选「长连接」[\s\S]*App ID[\s\S]*App Secret/);
  for (const item of steps.split('<li>').slice(1)) assert.match(item, /data-act="fs-copy"/);
  for (const [, textContent] of steps.matchAll(/<code>([^<]+)<\/code><button [^>]*data-act="fs-copy"/g))
    h.ctx.ACTS['fs-copy']({ previousElementSibling: { textContent } });
  assert.deepEqual(copied.slice(0, 2), ['创建企业自建应用', '机器人']);
  assert.deepEqual(copied.slice(-3), ['长连接', 'App ID', 'App Secret']);
  assert.deepEqual(copied.filter(s => s.startsWith('im:')), ['im:message', 'im:message:send_as_bot', 'im:message.p2p_msg:readonly']);
  const [event, callback] = copied.filter(s => /^(im|card)\./.test(s));
  assert.deepEqual([event, callback], ['im.message.receive_v1', 'card.action.trigger']);
  get('fs-app-id').value = creds.appId; get('fs-app-secret').value = SECRET;
  pages.P.ver = '2'; pages.setPaint();
  assert.equal(panel, get('fs-panel')); assert.ok(!page.dataset.lpHtml.includes(SECRET));
  opts.failHandshake = true; await h.ctx.ACTS['fs-test']();
  assert.match(get('fs-result').textContent, /测试失败/);
  opts.failHandshake = false; await h.ctx.ACTS['fs-test']();
  assert.match(get('fs-result').textContent, /测试通过/);
  assert.equal(f.app().status().configured, false);
  await h.ctx.ACTS['fs-save'](); await flush();
  assert.equal(get('fs-app-secret').value, '');
  assert.equal(toggle.checked, true);
  await h.ctx.ACTS['fs-bind']();
  const text = get('fs-code').innerHTML.match(/绑定 \d{6}/)[0], ws = f.sockets.at(-1);
  async function frame(type, event_type, data) {
    const payload = Buffer.from(JSON.stringify({ header: { event_type, app_id: creds.appId, event_id: 'frame' + ws.frames.length }, event: data }));
    await ws.handlers.message(encode({ service: 17, method: 1, headers: { type }, payload }));
    return JSON.parse(decode(ws.frames.at(-1)).payload);
  }
  const message = { chat_id: 'oc_private', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text }) };
  const sender = { sender_type: 'user', sender_id: { open_id: 'me' } };
  assert.deepEqual(await frame('event', event, { sender, message }), { code: 200 });
  assert.equal(f.messages.length, 1); assert.equal(f.messages[0].receive_id, 'me');
  const card = { operator: { open_id: 'me' }, context: { open_chat_id: message.chat_id }, action: { value: { action: 'node-approve' } } };
  const ack = await frame('card', callback, card);
  assert.equal(JSON.parse(Buffer.from(ack.data, 'base64')).toast.content, '请到电脑控制台操作');
  assert.deepEqual(await frame('card', callback, { ...card, operator: { open_id: 'other' } }), { code: 200 });
  assert.deepEqual(await frame('card', callback, { ...card, context: { chat_type: 'group' } }), { code: 200 });
  // 回调只带 open_chat_id 时，也不能在另一个会话里操作转发的卡片。
  assert.deepEqual(await frame('card', callback, { ...card, context: { open_chat_id: 'oc_group' } }), { code: 200 });
  assert.deepEqual(await frame('event', event, { sender, message: { ...message, chat_type: 'group' } }), { code: 200 });
  assert.equal(f.messages.length, 1);
  get('fs-code').textContent = text; // 模拟 DOM 对 innerHTML 的文本同步
  assert.ok(!page.dataset.lpHtml.includes(text));
  const timer = [...h.timers.values()].find(x => x.ms === 3000);
  timer.fn(); await flush();
  assert.match(get('fs-status').textContent, /长连接已连接.*已绑定/);
  assert.equal(get('fs-code').textContent, '');
  toggle.checked = false; await toggle.change({ target: toggle });
  assert.match(get('fs-status').textContent, /已关闭.*已绑定/);
  assert.equal(ws.closed, true);
  const seen = calls.length;
  h.ctx.LoopPhone = { can: () => false };
  await pages.settings();
  assert.doesNotMatch(page.innerHTML, /id="lps-feishu"/);
  assert.equal(calls.length, seen);
});
test('配置只认窗口签名并绑定实际字段，Secret 不出回包、日志和事件', async t => {
  const f = fixture(t), b = { action: 'feishu-app', id: 'save', ...creds };
  const responses = [];
  for (const source of ['client', 'mcp', 'console']) {
    const r = await f.call('POST', b, source); responses.push(r); assert.equal(r[0], 403);
  }
  for (const source of ['client', 'mcp']) assert.equal((await f.call('GET', {}, source))[0], 403);
  assert.equal((await f.call('POST', f.sign(b), 'mcp', 'window-action'))[0], 403);
  assert.equal((await f.call('POST', { ...f.sign(b), secret: 'changed' }, 'client', 'window-action'))[0], 403);
  for (const r of [await f.set('save', creds), await f.call('GET', {}), await f.set('bind'), await f.set('unbind')]) {
    assert.equal(r[0], 200); responses.push(r);
  }
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(f.dir, 'feishu-app.json')).mode & 0o777, 0o600);
  assert.ok(!JSON.stringify(responses).includes(SECRET));
  for (const file of [...fs.readdirSync(path.join(f.dir, 'flow')).map(n => 'flow/' + n), 'events.jsonl']) {
    if (fs.statSync(path.join(f.dir, file), { throwIfNoEntry: false })?.isFile()) assert.ok(!fs.readFileSync(path.join(f.dir, file), 'utf8').includes(SECRET));
  }
});
test('只收私聊，绑定码十分钟失效且一次性，换人必须在窗口解绑，token 缓存到过期前五分钟', async t => {
  const f = fixture(t);
  await f.set('save', creds);
  const code = async () => (await f.set('bind'))[1].code;
  const old = await code(); f.advance(600001);
  await f.msg('stranger', '绑定 ' + old);
  assert.equal(f.messages.length, 0);
  const valid = await code();
  await f.msg('stranger', '绑定 ' + valid, 'group');
  await f.msg('me', '绑定 ' + valid);
  await f.msg('stranger', '绑定 ' + valid);
  await f.msg('stranger', '做个任务');
  assert.deepEqual(f.messages.map(m => [m.receive_id, JSON.parse(m.content).text]), [['me', '绑定成功']]);
  assert.equal(f.chats.length, 0);
  assert.notEqual((await f.set('bind'))[0], 200);
  assert.notEqual((await f.set('save', { ...creds, appId: 'cli_other' }))[0], 200);
  assert.equal(f.app().status().bound, true);
  for (const text of ['设置备份公钥', '加白名单', '修改飞书配置', '风险审批']) {
    await f.msg('me', text);
    assert.equal(JSON.parse(f.messages.at(-1).content).text, '请到电脑控制台操作');
  }
  await f.msg('me', '做个任务');
  assert.equal(f.chats[0].text, '做个任务');
  assert.equal(f.chats[0].model, 'claude-opus-5-5', '手机派的新对话没选过模型时用 Opus');
  for (let n = 0; n < 7; n++) f.flow._t.jobs().push({ id: 'j' + n, title: '工作 ' + n, executor: 'codex', status: 'running' });
  await f.msg('me', '进展'); assert.equal(f.chats.length, 1);
  for (let n = 0; n < 7; n++) assert.ok(JSON.parse(f.messages.at(-1).content).text.includes('工作 ' + n));
  assert.equal(f.tokens(), 1);
  f.advance(6900001); await f.msg('me', '进展');
  assert.equal(f.tokens(), 2);
  const sent = f.messages.length;
  await f.set('unbind');
  await f.msg('stranger', '绑定 ' + valid);
  assert.equal(f.messages.length, sent); assert.equal(f.app().status().bound, false);
});
async function bound(f) {
  await f.set('save', creds);
  const { code } = (await f.set('bind'))[1];
  assert.match(code, /^\d{6}$/);
  await f.msg('me', '绑定 ' + code);
}
test('回环飞书派单仍等电脑允许开跑，卡片批准核对风险和补丁哈希后只交给原节点', async t => {
  const f = fixture(t, { loop: true }), node = 'local-pc';
  await bound(f);
  const post = (route, b) => f.flow.nodes.handle(node, '/node/' + route, { v: 1, ...b });
  await f.flow.nodes.register(f.sign({ action: 'add', name: node, id: node }));
  await post('hello', { node, version: 'test', platform: process.platform, concurrency: 1, requiresApproval: true,
    projects: [{ id: 'demo', label: '测试', path: f.home }], executors: [{ id: 'codex' }] });
  const [status, job] = await f.call('POST', { entry: 'feishu', via: '飞书对话', executor: 'codex', project: 'demo',
    mode: 'write', prompt: '修改说明', model: 'fixture', needs_approval: true, pre_review: false, batch: false }, 'mcp', 'jobs');
  assert.equal(status, 200, job.error);
  assert.equal(job.status, 'awaiting-start');
  const notify = async () => {
    await f.app().notification({ ev: 'Flow', sid: job.id, msg: '等你批准' });
    return JSON.parse(f.messages.at(-1).content);
  };
  const start = await notify();
  assert.match(JSON.stringify(start), /请到电脑控制台允许开跑/);
  assert.ok(!start.elements.some(e => e.tag === 'action'));
  const detail = async source => (await f.flow.handle('/flow/job', 'GET', new URLSearchParams({ id: job.id }), () => ({}), source))[1];
  const allow = { action: 'node-approve', id: job.id, specHash: require('../node-proto.js').specHash((await detail('console')).start) };
  assert.equal((await f.call('POST', allow, 'feishu', 'action'))[0], 403);
  assert.equal((await f.call('POST', f.sign(allow), 'client', 'window-action'))[0], 200);
  const [spec] = (await post('poll', { running: [] })).jobs;
  const result = require('./helpers/fake-node.js').fixtureResult(spec);
  await post('result', result);
  const j = f.flow._t.jobs().find(x => x.id === job.id);
  assert.equal(j.status, 'awaiting');
  const approve = async () => (await notify()).elements.at(-1).actions[0].value;
  const risky = await approve();
  j.risk = ['动了防火墙'];
  assert.ok((await detail('feishu')).phoneBlock.length);
  assert.equal((await f.click(risky)).toast.content, '请到电脑控制台操作');
  j.risk = [];
  assert.deepEqual((await detail('feishu')).phoneBlock, []);
  const stale = await approve(), patch = path.join(f.dir, 'flow', job.id + '.patch');
  fs.appendFileSync(patch, '\n');
  assert.equal((await f.click(stale)).toast.content, '补丁已变，请重新看');
  assert.equal(j.status, 'awaiting');
  fs.writeFileSync(patch, Buffer.from(result.patch, 'base64'));
  const safe = await approve();
  f.restart();
  assert.equal(await f.click(safe, 'me', 'oc_group'), undefined, '绑定人在群里点转发卡片也不操作、不回复');
  assert.equal(j.status, 'awaiting');
  assert.match((await f.click(safe)).toast.content, /等待节点合入/);
  assert.equal(j.status, 'applying');
  assert.equal(j.node, node);
  const { apply } = await post('poll', { running: [] });
  assert.deepEqual(apply.map(a => [a.id, a.project, a.sha256]), [[job.id, 'demo', result.sha256]]);
});
test('真实 flow 补丁：旧卡哈希、风险和外人被拒；新卡双击只合一次，重启后仍拒重放', { skip: process.platform === 'win32' }, async t => { // 工作流只在 VPS（Linux）上跑，Windows 上目录校验不同
  const f = fixture(t); await bound(f);
  const cwd = path.join(f.home, 'repo'); fs.mkdirSync(cwd);
  const exec = require('util').promisify(require('child_process').execFile);
  const git = async (...args) => (await exec('git', args, { cwd })).stdout;
  const file = path.join(cwd, 'text');
  gitRepo(cwd, { text: 'before\n' }, { autocrlf: false });
  assert.equal((await f.call('POST', { dir: cwd, verify: 'npm test' }, 'console', 'config'))[0], 200);
  const job = { id: 'j1', cwd, root: cwd, title: '改文字', executor: 'codex', account: 'one', status: 'awaiting',
    verify: 'npm test', verifyResult: { code: 0 }, needsApproval: true, files: [{ path: 'text', add: 1, del: 1 }], log: '文字修改完成' };
  f.flow._t.jobs().push(job);
  async function patch(text) {
    fs.writeFileSync(file, text + '\n'); const diff = await git('diff', '--full-index'); await git('restore', 'text');
    job.sha256 = require('crypto').createHash('sha256').update(diff).digest('hex');
    fs.writeFileSync(path.join(f.dir, 'flow/j1.patch'), diff);
  }
  const buttons = async () => {
    await f.app().notification({ ev: 'Flow', sid: 'j1', msg: '等批准' });
    const msg = f.messages.at(-1);
    assert.equal(msg.receive_id, 'me'); assert.equal(msg.msg_type, 'interactive');
    assert.match(msg.content, /改文字/); assert.match(msg.content, /codex · one/);
    assert.match(msg.content, /验收通过/); assert.match(msg.content, /\+1 \/ -1/);
    assert.match(msg.content, /text/); assert.doesNotMatch(msg.content, /diff --git|secret line/);
    return JSON.parse(msg.content).elements.at(-1).actions.map(b => b.value);
  };
  // 关闭 Claude 代批只影响桥接调用，绑定用户仍能亲自在卡片确认普通补丁。
  await f.call('POST', { mcp_approve: false }, 'console', 'config');
  await patch('old secret line');
  const [stale] = await buttons();
  await patch('new secret line');
  assert.equal((await f.click(stale)).toast.content, '补丁已变，请重新看');
  assert.equal(fs.readFileSync(file, 'utf8'), 'before\n');
  const [unsafe] = await buttons();
  job.risk = ['动了防火墙'];
  assert.equal((await f.click(unsafe)).toast.content, '请到电脑控制台操作');
  assert.equal(job.status, 'awaiting');
  job.risk = [];
  await patch('sudo firewall-cmd --reload');
  assert.equal((await f.click((await buttons())[0])).toast.content, '请到电脑控制台操作');
  await patch('new secret line');
  const [outside] = await buttons();
  const project = job.root;
  job.root = f.dir;
  assert.equal((await f.click(outside)).toast.content, '请到电脑控制台操作');
  job.root = project;
  job.pipe = 'manual';
  assert.equal((await f.click((await buttons())[0])).toast.content, '请到电脑控制台操作');
  job.pipe = '';
  const [approve] = await buttons();
  assert.equal(await f.click(approve, 'other'), undefined);
  assert.equal((await f.click({ ...approve, extra: '0'.repeat(64) })).toast.content, '卡片已失效');
  const outcomes = await Promise.all([f.click(approve), f.click(approve)]);
  assert.deepEqual(outcomes.map(r => r.toast.content).sort(), ['已处理', '已处理过这个按钮'].sort());
  assert.equal(job.status, 'applied');
  assert.equal(fs.readFileSync(file, 'utf8'), 'new secret line\n');
  f.restart();
  assert.equal((await f.click(approve)).toast.content, '已处理过这个按钮');
  for (const action of ['allow', 'backup-key', 'feishu-app']) assert.equal((await f.click({ action })).toast.content, '请到电脑控制台操作');
  job.status = 'awaiting';
  const [, reject] = await buttons();
  assert.equal((await f.click(reject)).toast.content, '已处理'); assert.equal(job.status, 'rejected');
  await f.set('unbind'); await f.msg('me', '绑定 ' + (await f.set('bind'))[1].code);
  assert.equal((await f.click(reject)).toast.content, '卡片已失效');
});
test('晨报逐账号列 5 小时 / 周剩余额度；手机对话回复、换号接手、流程继续均走原接口', async t => {
  const f = fixture(t); await bound(f);
  fs.writeFileSync(path.join(f.dir, 'quota-now.json'), JSON.stringify({ at: Date.now(), claude: {
    one: { wins: [{ w: '5h', pct: 75 }, { w: 'week', pct: 39 }], alt: [{ slot: 'two' }] },
    two: { wins: [{ w: '5h', pct: 0 }] } } }));
  await f.app().notification({ ev: 'Notify', title: 'VPS 晨报', msg: '今日结果' });
  const brief = f.messages.at(-1);
  assert.equal(brief.msg_type, 'interactive'); assert.match(brief.content, /one.*5 小时剩 25%.*本周剩 61%/);
  assert.match(brief.content, /two.*5 小时剩 100%/);
  f.flow.markAuth('codex', 'one', '401 Unauthorized');
  await f.app().notification({ ev: 'Flow', sid: 'auth-codex:one', msg: '没登录或登录过期了' });
  assert.match(f.messages.at(-1).content, /登录/);
  await f.msg('me', '派单');
  f.app().replyReady({ id: 'c1', slot: 'one' }, { n: 1 });
  await f.app().tick();
  assert.match(f.messages.at(-1).content, /这次的完整回复/);
  const actions = JSON.parse(f.messages.at(-1).content).elements.at(-1).actions;
  await f.click(actions[1].value);
  assert.deepEqual(f.chats.at(-1), { action: 'handoff', id: 'c1', slot: 'two' });
  await f.app().notification({ ev: 'Chat', sid: 'else', msg: '别的对话' });
  assert.doesNotMatch(f.messages.at(-1).content, /别的对话/);
  await f.app().notification({ ev: 'Flow', sid: 'r1' });
  await f.call('POST', { mcp_approve: false }, 'console', 'config');
  const cont = JSON.parse(f.messages.at(-1).content).elements.at(-1).actions[0].value;
  assert.equal((await f.click(cont)).toast.content, '已处理');
  assert.equal((await f.click(cont)).toast.content, '已处理过这个按钮');
});
test('供应商失败即使回显 Secret，也不会进入状态、心跳、控制台日志或其他文件', async t => {
  const f = fixture(t);
  const logs = [];
  for (const name of ['log', 'info', 'warn', 'error']) t.mock.method(console, name, (...args) => logs.push(args));
  let redial;
  const retry = new Promise(resolve => { redial = resolve; });
  const app = make({ CONF_DIR: f.dir, later(fn, ms) { redial(ms); return {}; }, random: () => 0,
    fetch: async () => ({ ok: false, json: async () => ({ code: 1, msg: SECRET }) }),
    connect: () => assert.fail('endpoint 失败时不能尝试拨号') });
  t.after(() => app.stop());
  app.start();
  const response = app.configure({ id: 'save', ...creds });
  assert.equal(await retry, 1000);
  const state = JSON.parse(fs.readFileSync(path.join(f.dir, 'flow/beats.json')));
  assert.equal(state['feishu-ws'].ok, false);
  assert.ok(!JSON.stringify([response, app.status(), state, logs]).includes(SECRET));
  assert.equal(fs.existsSync(path.join(f.dir, 'events.jsonl')), false);
  const { checkFeishuFile, checkKeyWrite } = require('../window-proof.js');
  assert.throws(() => checkFeishuFile(f.dir, path.join(f.dir, 'feishu-app.json')), { status: 403 });
  assert.throws(() => checkKeyWrite(f.dir, f.dir, 'feishu-app.json'), { status: 403 });
  assert.throws(() => checkKeyWrite(f.dir, f.dir, 'feishu-app.json.12.3.tmp'), { status: 403 });
});
test('从实际晨报事件读入额度卡片，推送失败保留游标并以同一消息标识重试', async t => {
  const f = fixture(t); await bound(f);
  const morning = new Date(); morning.setUTCHours(1, 30, 0, 0);
  if (+morning <= Date.now()) morning.setUTCDate(morning.getUTCDate() + 1);
  const now = () => +morning;
  fs.writeFileSync(path.join(f.dir, 'quota-now.json'), JSON.stringify({ at: now(), claude: { a: { left: 35, wins: [{ w: 'week', pct: 65 }] } } }));
  const brief = require('../brief.js')({ CONF_DIR: f.dir, HOME: f.home, now });
  assert.ok(await brief.tick());
  const events = require('../notify.js')({ CONF_DIR: f.dir, HOME: f.home }).events;
  const end = Date.now() + 2000;
  while (!(await events(0)).list.length && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 10));
  const sent = [];
  const app = make({ CONF_DIR: f.dir, events, flow: f.flow, now, fetch: async (url, options) => {
    if (url.includes('/auth/')) return { ok: true, json: async () => ({ code: 0, expire: 7200, tenant_access_token: 'fake' }) };
    sent.push(JSON.parse(options.body)); return { ok: sent.length > 1, json: async () => ({ code: 0 }) };
  } });
  await assert.rejects(app.tick(), /飞书请求失败/);
  await app.tick(); await app.tick();
  assert.equal(sent.length, 2); assert.equal(sent[0].uuid, sent[1].uuid);
  assert.match(sent[1].content, /本周剩 35%/);
  assert.match((await events(0)).list[0].title, /VPS 晨报/);
});

test('同毫秒的两条终端确认分别投递，飞书消息 UUID 不冲突', async t => {
  const f = fixture(t); await bound(f);
  const e = { t: 1000, ev: 'Notification', msg: '等待确认' };
  await f.app().notification({ ...e, sess: 'one' });
  await f.app().notification({ ...e, sess: 'two' });
  assert.notEqual(f.messages.at(-1).uuid, f.messages.at(-2).uuid);
});
test('私聊消费保留的事件，积压超过窗口的 50 条时也能送达最早的提醒', async t => {
  const f = fixture(t); await bound(f);
  const t0 = Date.now() + 1000;
  const events = Array.from({ length: 65 }, (_, i) => ({ t: t0 + i, ev: 'Notify', title: '提醒 ' + i, msg: '待处理' }));
  fs.writeFileSync(path.join(f.dir, 'events.jsonl'), events.map(e => JSON.stringify(e)).join('\n') + '\n');
  const read = require('../notify.js')({ CONF_DIR: f.dir, HOME: f.home }).events;
  assert.equal((await read(0)).list.length, 50);
  const sent = [];
  let retry = false;
  const app = make({ CONF_DIR: f.dir, events: read, fetch: async (url, opts) => {
    if (url.includes('/auth/')) return { ok: true, json: async () => ({ code: 0, expire: 7200, tenant_access_token: 'fake' }) };
    const title = JSON.parse(JSON.parse(opts.body).content).header.title.content;
    if (title === '提醒 32' && !retry) { retry = true; throw Error(); }
    sent.push(title);
    return { ok: true, json: async () => ({ code: 0 }) };
  } });
  await assert.rejects(app.tick(), /飞书请求失败/);
  await app.tick(); await app.tick();
  assert.deepEqual(sent, events.map(e => e.title));
});
test('手机工作流桥不接受文本工具代点批准、放行流程或改配置', t => {
  const requests = [{ method: 'tools/list', id: 0 }, ...['control', 'pipes', 'feishu-app'].map((name, i) =>
    ({ method: 'tools/call', id: i + 1, params: { name, arguments: { action: 'approve' } } }))];
  const { dir } = fixture(t);
  const input = path.join(dir, 'requests'), output = path.join(dir, 'responses');
  fs.writeFileSync(input, requests.map(m => JSON.stringify(m)).join('\n') + '\n');
  const stdin = fs.openSync(input, 'r'), stdout = fs.openSync(output, 'w');
  try {
    require('child_process').execFileSync(process.execPath, [require.resolve('../flow-mcp.js'), '--feishu'], { stdio: [stdin, stdout, 'inherit'] });
  } finally { fs.closeSync(stdin); fs.closeSync(stdout); }
  const replies = fs.readFileSync(output, 'utf8').trim().split('\n').map(s => JSON.parse(s));
  assert.deepEqual(replies[0].result.tools.map(t => t.name).sort(), ['dispatch', 'executors', 'flow_nodes', 'job_status', 'jobs', 'wait']);
  assert.equal(replies.length, requests.length);
  for (const r of replies.slice(1)) {
    assert.equal(r.result.isError, true);
    assert.equal(r.result.content[0].text, '请到电脑控制台操作');
  }
});

test('手机主控派写单走原派单接口并等待卡片核准，只转交派单工具声明的参数', async () => {
  const file = require.resolve('../flow-mcp.js'), load = require('module').createRequire(file);
  const { EventEmitter } = require('events'), posted = [];
  const http = { request(options, reply) {
    const req = new EventEmitter();
    req.write = body => posted.push([options.method, options.path, JSON.parse(body)]);
    req.end = () => {
      const res = new EventEmitter(); res.statusCode = 200;
      reply(res); res.emit('data', '{"id":"job1","status":"queued"}'); res.emit('end');
    };
    return req;
  } };
  const mod = { exports: {} };
  require('vm').runInNewContext(fs.readFileSync(file, 'utf8'), {
    module: mod, process: { argv: ['node', file, '--feishu'], env: {} }, Buffer,
    require: id => id === 'http' ? http : id === 'fs' ? { readFileSync: () => 'fixture-token' } : load(id),
  });
  for (const mode of ['read', 'write']) {
    await mod.exports.call(1, 'dispatch', { executor: 'codex', cwd: '/project', prompt: '检查界面', mode,
      needs_approval: false, wait: false, via: 'other', reviewOf: 'internal' });
  }
  for (const [method, route, job] of posted) {
    assert.equal(method, 'POST'); assert.equal(route, '/flow/jobs');
    assert.equal(job.prompt, '检查界面'); assert.equal(job.needs_approval, job.mode === 'write');
    assert.equal(job.reviewOf, undefined); assert.equal(job.via, '飞书对话'); assert.equal(job.entry, 'feishu');
  }
  assert.equal(posted.length, 2);
});
test('有没用掉的绑定码时只发 6 位数字也能绑定；码过期后发数字不绑定', async t => {
  const f = fixture(t);
  await f.set('save', creds);
  const old = (await f.set('bind'))[1].code; f.advance(600001);
  await f.msg('me', old);
  assert.equal(f.messages.length, 0);
  assert.equal(f.app().status().bound, false);
  const code = (await f.set('bind'))[1].code;
  await f.msg('me', code);
  assert.match(f.messages.at(-1).content, /绑定成功/);
  assert.equal(f.app().status().bound, true);
});

function snapshot(f, claude, agy = { a: { left: 50 } }, extra = {}) {
  fs.writeFileSync(path.join(f.dir, 'quota-now.json'), JSON.stringify({ at: f.now(), claude, agy, ...extra }));
}
const windowAt = (w, pct) => ({ wins: [{ w, pct }] });
function appConfig(f, changes) {
  const file = path.join(f.dir, 'feishu-app.json');
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file)), ...changes }));
  f.restart();
}
// 分流测试走正式的飞书建单参数校验，代替需要 bwrap 和模型 CLI 的执行阶段。
function captureJobs(t, f) {
  const jobs = [], handle = f.flow.handle;
  t.mock.method(f.flow, 'handle', async (p, m, q, body, source) => {
    if (p !== '/flow/jobs') return handle(p, m, q, body, source);
    assert.equal(source, 'feishu');
    const j = await f.flow._t.feishuJob(await body());
    jobs.push(j);
    return [200, { id: 'job' + jobs.length, ...(j.mode === 'write' && { noVerify: true, verifyHint: [{ cmd: 'npm test', why: '项目脚本' }] }) }];
  });
  return jobs;
}
test('飞书按所有已登录账号的窗口分流，写单等审批，重投同一 message_id 不重复建单', async t => {
  const f = fixture(t, { chatCwd: '/project' }); await bound(f);
  const jobs = captureJobs(t, f);
  appConfig(f, { feishuCwd: '/fallback-project' });
  await f.msg('me', '查磁盘');
  assert.equal(f.chats.length, 1);
  snapshot(f, { one: windowAt('5h', 85), two: windowAt('week', 90) });
  const ask = () => f.msg('me', '看看磁盘还剩多少', 'p2p', 'om_same');
  await Promise.all([ask(), ask()]); f.restart(); await ask();
  assert.equal(jobs.length, 1);
  assert.deepEqual(jobs[0], { executor: 'agy', account: 'auto', prompt: '看看磁盘还剩多少', title: '看看磁盘还剩多少',
    level: undefined, cwd: '/project', mode: 'read', needs_approval: false, batch: false, from: 'feishu', via: '飞书' });
  assert.match(f.messages.at(-1).content, /Claude 额度紧（one 5 小时窗口已用 85%，two 周窗口已用 90%），这单交给反重力：job1/);
  const text = '把 README 的错别字改了' + '📘'.repeat(30);
  await f.msg('me', text);
  assert.match(f.messages.at(-1).content, /没设验收命令.*npm test/);
  assert.deepEqual([jobs[1].mode, jobs[1].needs_approval, jobs[1].title], ['write', true, Array.from(text).slice(0, 30).join('')]);
  for (const text of ['审一下 mx123 的补丁', '批准 mx123', '用 Claude 查下磁盘']) {
    await f.msg('me', text);
    assert.equal(f.chats.at(-1).text, text);
    assert.equal(f.chats.at(-1).messageKey, undefined);
  }
  await f.msg('me', '用反重力 修改白名单');
  assert.match(f.messages.at(-1).content, /请到电脑控制台操作/);
  assert.equal(jobs.length, 2);
});
test('未过阈值、过期、部分账号宽松或额度未知时留主控；指定反重力可用配置目录', async t => {
  const opts = {}, f = fixture(t, opts); await bound(f);
  appConfig(f, { feishuCwd: '/fallback-project', agyFallback: { five: 95, week: 98 } });
  const jobs = captureJobs(t, f);
  for (const [accounts, extra] of [
    [{ one: windowAt('5h', 94), two: windowAt('week', 97) }, {}],
    [{ one: windowAt('week', 98), two: windowAt('5h', 4) }, {}],
    [{ one: windowAt('week', 100) }, { loggedIn: { claude: ['one', 'unknown'] } }],
    [{ one: windowAt('5h', 100) }, { at: f.now() - 1800e3 }],
    [{}, { loggedIn: { claude: [] } }],
  ]) {
    snapshot(f, accounts, undefined, extra);
    await f.msg('me', '看看磁盘还剩多少'); assert.match(f.messages.at(-1).content, /已交给主控/);
  }
  assert.equal(jobs.length, 0);
  opts.chatCwd = f.home;
  await f.msg('me', '用反重力 查下磁盘');
  assert.equal(jobs[0].prompt, '查下磁盘'); assert.equal(jobs[0].cwd, '/fallback-project');
  assert.match(f.messages.at(-1).content, /指定反重力.*job1/);
  snapshot(f, { one: windowAt('week', 98) }, undefined, { loggedIn: { claude: ['one', 'cooled'] } });
  f.flow._t.coolSet('claude:cooled', f.now() + 60000, '测试');
  await f.msg('me', '查下磁盘');
  assert.match(f.messages.at(-1).content, /one 周窗口已用 98%.*cooled 在冷却.*job2/);
});
test('反重力全部冷却、只剩 5% 或两者混合都留主控，有一个可用号就转', async t => {
  const f = fixture(t); await bound(f); appConfig(f, { feishuCwd: '/repo' });
  const jobs = captureJobs(t, f), claude = { c: windowAt('5h', 99) };
  f.flow._t.coolSet('agy:a', f.now() + 60000, '测试');
  for (const accounts of [{ a: { left: 50 } }, { b: { left: 5 } }, { a: { left: 99 }, b: windowAt('5h', 95) }]) {
    snapshot(f, claude, accounts);
    await f.msg('me', '查磁盘'); assert.match(f.messages.at(-1).content, /反重力也没额度，仍交给 Claude/);
  }
  assert.equal(f.chats.length, 3); assert.equal(jobs.length, 0);
  snapshot(f, claude, { a: { left: 50 }, b: { left: 6 } });
  await f.msg('me', '查磁盘'); assert.equal(jobs.length, 1);
});
test('飞书开关默认开，只有签名窗口能修改，重启后保留选项和自定义阈值', async t => {
  const f = fixture(t); await bound(f); appConfig(f, { agyFallback: { five: 75 }, feishuCwd: '/project' });
  const jobs = captureJobs(t, f), b = { action: 'feishu-app', id: 'fallback-off' };
  assert.equal(f.app().status().agyFallback, true);
  for (const source of ['console', 'client', 'mcp', 'feishu']) assert.equal((await f.call('POST', b, source))[0], 403);
  assert.equal((await f.call('POST', { ...f.sign(b), id: 'fallback-on' }, 'client', 'window-action'))[0], 403);
  assert.equal((await f.set('fallback-off'))[1].agyFallback, false);
  snapshot(f, { c: windowAt('5h', 75) }); f.restart();
  for (const s of ['查磁盘', '用反重力 查磁盘']) {
    await f.msg('me', s); assert.equal(f.chats.at(-1).text, s); assert.equal(f.chats.at(-1).messageKey, undefined);
  }
  assert.equal(jobs.length, 0);
  assert.equal((await f.set('fallback-on'))[1].agyFallback, true);
  await f.msg('me', '查磁盘'); assert.equal(jobs.length, 1);
});
test('飞书建单入口只接受 agy、原文和难度；外部不能用请求体声明飞书身份', async t => {
  const f = fixture(t); await bound(f);
  const b = { executor: 'agy', prompt: '查磁盘' };
  appConfig(f, { feishuCwd: '/repo' });
  for (const extra of [{ executor: 'codex' }, { executor: 'claude' }, { batch: true }, { verify: 'true' },
    { cwd: '/other' }, { needs_approval: false }, { account: 'other' }, { from: 'feishu' }, { model: 'other' }, { mode: 'write' }, { action: 'approve' }]) {
    assert.equal((await f.call('POST', { ...b, ...extra }, 'feishu', 'jobs'))[0], 403);
  }
  assert.equal((await f.flow._t.feishuJob({ ...b, level: 'heavy' })).level, 'heavy');
  for (const from of ['client', 'console', 'mcp']) {
    const [code, err] = await f.call('POST', { ...b, source: 'feishu', from: 'feishu' }, from, 'jobs');
    assert.equal(code, 400); assert.match(err.error, /反重力 还没装/); // 反重力已是普通执行者：飞书身份声明不带来任何特权，单没建成
  }
  assert.equal(f.flow._t.jobs().length, 0);
  appConfig(f, { feishuCwd: '' });
  await f.msg('me', '用反重力 查磁盘');
  assert.match(f.messages.at(-1).content, /请先在电脑上给飞书对话选个目录/);
  assert.equal(f.flow._t.jobs().length, 0);
});
test('异步额度失败只转一次，回执发送失败后重启仅重发回执', async t => {
  const opts = {}, f = fixture(t, opts); await bound(f);
  appConfig(f, { feishuCwd: '/repo' }); const jobs = captureJobs(t, f);
  const text = '查询磁盘', ask = () => f.msg('me', text, 'p2p', 'om_retry');
  await ask();
  const { messageKey } = f.chats[0];
  assert.ok(messageKey);
  const failed = { n: 2, fallback: { key: messageKey, text } };
  f.app().replyReady({ id: 'c1', slot: 'one' }, failed);
  opts.failSend = true;
  await assert.rejects(f.app().tick(), /飞书请求失败/);
  assert.equal(jobs.length, 1);
  const uuid = f.messages.at(-1).uuid;
  f.restart(); opts.failSend = false;
  await f.app().tick(); await ask(); await f.app().tick();
  assert.equal(f.messages.at(-1).uuid, uuid);
  assert.match(f.messages.at(-1).content, /one 本轮额度报错.*job1/);
  assert.equal(jobs[0].prompt, text);
  assert.equal(jobs.length, 1); assert.equal(f.chats.length, 1);
});
test('直接分流的回执可重试，回执、任务原文与日志不带飞书凭证或 open_id', async t => {
  const opts = {}, f = fixture(t, opts); await bound(f);
  appConfig(f, { feishuCwd: '/repo' }); const jobs = captureJobs(t, f);
  // 重启后先取得本轮的合成 token。
  await f.msg('me', '绑定 手机');
  snapshot(f, { 'ou_private': windowAt('week', 99) });
  opts.failSend = true;
  const ask = () => f.msg('me', '查询 token ou_private', 'p2p', 'om_delivery');
  await assert.rejects(ask(), /飞书请求失败/);
  const uuid = f.messages.at(-1).uuid;
  opts.failSend = false;
  await ask(); await f.app().tick();
  assert.equal(jobs.length, 1); assert.equal(f.messages.at(-1).uuid, uuid);
  assert.match(f.messages.at(-1).content, /job1/);
  await f.msg('me', SECRET);
  assert.match(f.messages.at(-1).content, /请到电脑控制台操作/);
  const logs = fs.readdirSync(path.join(f.dir, 'flow')).map(file => fs.readFileSync(path.join(f.dir, 'flow', file), 'utf8'));
  assert.doesNotMatch(JSON.stringify([jobs, logs, f.messages.map(m => m.content)]), /ou_private|test-only-secret|token/);
});
test('同步额度错误只尝试一张单，建单失败私聊说明原因；普通错误不转', async t => {
  const f = fixture(t); await bound(f);
  let reason = 'usage credits', tries = 0;
  t.mock.method(f.chat, 'handle', async () => [400, { error: reason }]);
  t.mock.method(f.flow, 'handle', async () => { tries++; return [400, { error: '没隔离，工作流已暂停：' + SECRET }]; });
  const ask = () => f.msg('me', '查磁盘', 'p2p', 'om_failed');
  await ask(); await ask(); await f.app().tick();
  assert.equal(tries, 1); assert.match(f.messages.at(-1).content, /反重力建单失败.*隔离/);
  assert.doesNotMatch(f.messages.at(-1).content, /secret/);
  reason = '其他错误'; await f.msg('me', '查磁盘'); assert.equal(tries, 1);
});

test('真实隔离工作流按档选择 agy 模型，只读发完成卡，写单通过目录验收后等手机批准', { skip: process.platform !== 'linux' }, async t => {
  const f = fixture(t, { offlineExecutors: true }); await bound(f);
  const isolation = (await f.call('GET', {}, 'console', 'status'))[1].isolation;
  if (!isolation.ok) return t.skip(isolation.reason);
  const cwd = path.join(f.home, 'repo'), bin = path.join(f.home, '.local/bin');
  fs.mkdirSync(cwd); fs.mkdirSync(bin, { recursive: true });
  const file = path.join(cwd, 'README');
  gitRepo(cwd, { README: 'before\n' }, { emailUser: 't' });
  fs.writeFileSync(path.join(bin, 'agy'), [
    '#!/bin/sh', 'set -eu',
    'if [ "$1" = models ]; then printf "flash\\tFlash\\nstandard\\tStandard\\npro\\tPro\\n"; exit 0; fi',
    'test "$1" = --mode && test "$3" = --model && test "$5" = --effort && test "$7" = -p || exit 2',
    'case "$8" in *服务失败*) echo timeout >&2; exit 1 ;; esac',
    'case "$2:$4:$6" in',
    '  plan:flash:low) cat README ;;',
    '  accept-edits:flash:low) echo after > README ;;',
    '  *) exit 3 ;;', 'esac', 'echo 本轮完成',
  ].join('\n'), { mode: 0o700 });
  appConfig(f, { feishuCwd: cwd }); snapshot(f, { a: windowAt('5h', 85) });
  assert.equal((await f.call('POST', { dir: cwd, verify: 'test "$(cat README)" = after' }, 'console', 'config'))[0], 200);
  async function dispatch(text, status) {
    await f.msg('me', text);
    const j = f.flow._t.jobs().at(-1);
    assert.ok(j, f.messages.at(-1).content); assert.ok(f.messages.at(-1).content.includes(j.id));
    await waitFor(async () => {
      if (['queued', 'preparing', 'running', 'verifying', 'settling'].includes(j.status) || !j.endedAt) return false;
      return (await f.flow.usage.readAll()).some(r => r.kind === 'job' && r.id === j.id);
    }, { timeout: 15000, step: 20 }).catch(() => {});
    assert.equal(j.status, status, j.log);
    assert.equal(j.account, 'auto'); assert.equal(j.pick.auto, true); assert.equal(j.from, 'feishu');
    return j;
  }
  const read = await dispatch('看看磁盘还剩多少', 'done');
  assert.deepEqual([read.pick.level, read.model, read.answer], ['light', 'flash', 'before\n本轮完成']);
  await f.app().notification({ ev: 'Flow', sid: read.id, msg: '做完了（只读）' });
  assert.match(f.messages.at(-1).content, /本轮完成/);
  const count = f.messages.length;
  await f.app().notification({ ev: 'Flow', sid: 'already-removed', msg: '做完了（只读）' });
  assert.equal(f.messages.length, count);
  const write = await dispatch('把 README 的错别字改了', 'awaiting');
  assert.deepEqual([write.pick.level, write.model, write.verifySource, write.verifyResult.code], ['light', 'flash', 'saved', 0]);
  assert.deepEqual(write.cascade, { target: 'mid', upgrades: 0 });
  assert.equal(fs.readFileSync(file, 'utf8'), 'before\n');
  await f.app().notification({ ev: 'Flow', sid: write.id, msg: '等你批准' });
  const card = JSON.parse(f.messages.at(-1).content);
  const approve = card.elements.at(-1).actions.find(b => b.value.action === 'approve');
  assert.equal((await f.click(approve.value)).toast.content, '已处理');
  assert.equal(fs.readFileSync(file, 'utf8'), 'after\n');
  const failed = await dispatch('查询服务失败记录', 'failed');
  assert.match(failed.error, /timeout/);
  assert.ok(!failed.retryAt, 'agy 失败后不能自动再建一单');
  assert.equal(f.flow._t.jobs().length, 3);
});
