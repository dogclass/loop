'use strict';
if (!require('../../tools/test/need-cloud.js')(__filename)) return; // 要用 cloud/：开源导出版没有云端时整份跳过
// 第 4a 批 ④：回环客户端登录云端、自动接上信号。真起一份本地云端（cloud/server.js），时钟是假的。
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createCloud } = require('../../cloud/server.js');
const cloudAccount = require('../cloud-account.js');
const board = require('../board.js');

async function bootCloud(t) {
  await require('./fixtures/loopback.js').loopbackFetch(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-client-'));
  let h = null;
  // 不复用连接：全量测试满负载时，空闲长连接被服务端关掉的那一刻再用会报 fetch failed（12-11 全量跑挂过一次）
  const srv = http.createServer((q, r) => { r.setHeader('connection', 'close'); h(q, r); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`, sent = [];
  const c = { base, dir, clock: { t: Date.parse('2026-12-11T02:00:00Z') } };
  c.cloud = createCloud({ conf: { base, dataDir: path.join(dir, 'cloud'), adminKey: 'k'.repeat(32) }, now: () => c.clock.t,
    mail: { async send(m) { sent.push(m); } }, log: () => {}, alert: () => {} });
  h = c.cloud.handler;
  t.after(() => { srv.close(); c.cloud.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  c.call = async (method, p, body, headers = {}) => {
    const r = await fetch(base + p, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* 不是 JSON */ }
    return { status: r.status, json, text };
  };
  c.web = async (email) => {
    await c.call('POST', '/v1/auth/email/start', { email });
    const code = /(\d{6})/.exec(sent.at(-1).subject)[1];
    const r = await fetch(base + '/v1/auth/email/verify', { method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify({ email, code }) });
    return { origin: base, cookie: r.headers.get('set-cookie').split(';')[0] };
  };
  // 网页那一侧：登录、核对码、点确认
  c.approve = async (email, userCode) => {
    const w = await c.web(email);
    const r = await c.call('POST', '/v1/device/approve', { userCode }, w);
    assert.equal(r.status, 200, r.text);
    return w;
  };
  return c;
}
const act = (a, body) => a.handle('POST', new URLSearchParams(), async () => body);

test('设备码登录 → 两条同样的问题只成一单、计数 2；额度、信号源、第一次闭环、退出', async (t) => {
  const c = await bootCloud(t);
  const conf = path.join(c.dir, 'client');
  fs.mkdirSync(conf);
  const a = cloudAccount({ dir: conf, autoPoll: false, now: () => c.clock.t, version: '9.9.9' });
  assert.equal(a.status().base, cloudAccount.DEFAULT_BASE, '默认是我们的云端');
  for (const bad of ['http://example.com', 'ftp://127.0.0.1', 'https://u:p@x.cn', 'not a url']) assert.throws(() => a.setBase(bad), /云端地址/);
  a.setBase(c.base + '/whatever');
  assert.equal(a.status().base, c.base, '只留源站');
  assert.equal(a.feedUrl(), '', '没登录不接清单');

  const [code, started] = await act(a, { action: 'login' });
  assert.equal(code, 200, JSON.stringify(started));
  const { userCode, verifyUrl } = started.login;
  assert.match(userCode, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  assert.equal(verifyUrl, c.base + '/account?code=' + userCode);
  c.clock.t += 6000;
  assert.equal(await a.pollOnce(), false, '网页还没确认，接着等');
  assert.equal((await act(a, { action: 'base', base: c.base }))[0], 409, '登录中不许改地址');
  const w = await c.approve('boss@x.cn', userCode);
  c.clock.t += 6000;
  assert.equal(await a.pollOnce(), true);
  let st = a.status();
  assert.equal(st.loggedIn, true); assert.equal(st.email, 'boss@x.cn'); assert.equal(st.login, null);
  const token = a.token();
  assert.match(token, /^lc1_/);
  const files = fs.readdirSync(conf).map((f) => fs.readFileSync(path.join(conf, f), 'utf8'));
  assert.equal(files.filter((x) => x.includes(token)).length, 1, '令牌只在私密令牌文件里');
  assert.match(a.feedUrl(), new RegExp('^' + c.base + '/v1/feed\\?space=[\\w-]+$'));

  // 管理信号源：建源时给一次密钥
  const [mc, made] = await act(a, { action: 'source-create', name: 'shop' });
  assert.equal(mc, 200, JSON.stringify(made));
  const src = { id: made.source.id, key: made.key };
  let live = await a.live();
  assert.equal(live.email, 'boss@x.cn'); assert.equal(live.space.role, 'owner');
  assert.deepEqual(live.sources.map((x) => [x.id, x.ingestUrl]), [[src.id, c.base + '/in/' + src.id]]);
  assert.ok(!JSON.stringify(live).includes(src.key), '源列表不回显密钥');

  // 看板接上云端清单
  const bdir = path.join(conf, 'board'), jobs = [];
  const api = board({ dir: bdir, now: () => c.clock.t, projectDir: (d) => d, executors: ['codex'], jobs: () => jobs,
    create: (fields, link) => { const j = { ...fields, ...link, id: 'job', status: 'queued' }; jobs.push(j); return j; },
    defaultPerson: () => '值班人', verifyWindow() {}, signalFeed: a.feedUrl, signalToken: a.token, signalFetch: fetch });
  t.after(() => api.close());
  const send = (body) => c.call('POST', '/in/' + src.id, body, { authorization: 'Bearer ' + src.key });
  for (let i = 0; i < 2; i++) assert.equal((await send({ title: '支付回调超时', fingerprint: 'pay-timeout', severity: 'warn' })).status, 200);
  await api.pullSignals();
  let list = (await api.handle('/board/tickets', 'GET', new URLSearchParams(), null, 'console'))[1].list;
  assert.equal(list.length, 1);
  c.clock.t += 3600e3 + 1000; // 重复的攒一小时合成一条 repeat
  await api.pullSignals();
  list = (await api.handle('/board/tickets', 'GET', new URLSearchParams(), null, 'console'))[1].list;
  assert.equal(list.length, 1, '同一问题只成一单');
  const ticket = (await api.handle('/board/ticket', 'GET', new URLSearchParams({ id: list[0].id }), null, 'console'))[1];
  assert.equal(ticket.signal.count, 2);
  assert.deepEqual(api.signalQuota(), { month: '2026-12', used: 1, limit: 200, held: 0, resetAt: Date.parse('2026-12-31T16:00:00Z') });
  assert.ok(!fs.readFileSync(path.join(bdir, 'events.jsonl'), 'utf8').includes(token), '设备令牌不进看板记录');

  // 换密钥：新密钥只这一次给
  const [, rot] = await act(a, { action: 'source-rotate', id: src.id });
  assert.ok(rot.key && rot.key !== src.key); assert.equal(rot.ingestUrl, c.base + '/in/' + src.id);

  // 第一次闭环：信号单修好合进代码（4b 起走修好上报）→ 奖励 200 条，只给一次；回云端的盯守状态
  assert.equal((await a.fixed(ticket.signal.ids)).state, 'waiting');
  assert.equal((await a.live()).space.quota.limit, 400);
  assert.equal(a.status().note, '第一次闭环：回环云端奖励了额度');
  assert.equal((await a.fixed(ticket.signal.ids)).round, 1, '重复上报不开新一轮');
  assert.equal((await a.live()).space.quota.limit, 400);
  assert.equal(await a.fixed(['p_not-here.3']), false, '不是云端来的信号：不走修复验证');

  // 80% 提示：「需要你处理」里出一条，看过就不再提
  let q = { month: '2026-12', used: 170, limit: 200, held: 0 };
  const b = cloudAccount({ dir: conf, autoPoll: false, now: () => c.clock.t, quota: () => q });
  assert.equal(b.needs().length, 1); assert.match(b.needs()[0].title, /170 \/ 200/);
  b.seen(); assert.equal(b.needs().length, 0);
  q = { ...q, used: 200, held: 3 };
  assert.match(b.needs()[0].title, /3 条信号留在云端，下月 1 日或拿到奖励后自动补进来/);

  // 退出：吊销这台设备的令牌、删本地令牌
  const [, out] = await act(a, { action: 'logout' });
  assert.equal(out.loggedIn, false); assert.equal(out.note, '已退出回环云端');
  assert.equal(a.feedUrl(), ''); assert.equal(a.token(), '');
  assert.equal((await c.call('GET', '/v1/me', null, { authorization: 'Bearer ' + token })).status, 401);
  assert.ok(!fs.readdirSync(conf).some((f) => f.endsWith('.token')));
  void w;
});

test('网页上让这台电脑退出后：客户端认出失效、清掉登录；登录码被拒或过期有话说', async (t) => {
  const c = await bootCloud(t);
  const conf = path.join(c.dir, 'client'); fs.mkdirSync(conf);
  const a = cloudAccount({ dir: conf, autoPoll: false, now: () => c.clock.t });
  a.setBase(c.base);
  let { userCode } = await a.start();
  c.clock.t += 6000;
  const w = await c.approve('x@x.cn', userCode);
  c.clock.t += 6000; await a.pollOnce();
  const me = (await c.call('GET', '/v1/me', null, w)).json;
  assert.equal(me.devices.length, 1);
  assert.equal((await c.call('POST', '/v1/devices/revoke', { id: me.devices[0].id }, w)).status, 200);
  const [code, st] = await a.handle('GET', new URLSearchParams('live=1'), null);
  assert.equal(code, 200);
  assert.equal(st.loggedIn, false, '失效了');
  assert.match(st.note, /登录已失效/);
  assert.equal(a.feedUrl(), '');

  // 网页上点了拒绝
  ({ userCode } = await a.start());
  c.clock.t += 6000;
  assert.equal((await c.call('POST', '/v1/device/deny', { userCode }, w)).status, 200);
  assert.equal(await a.pollOnce(), true);
  assert.match(a.status().login.error, /拒绝/);
  // 过期
  a.cancel();
  await a.start();
  c.clock.t += 11 * 60e3;
  assert.equal(await a.pollOnce(), true);
  assert.match(a.status().login.error, /过期/);
});

test('工作流接线：只有回环版有 /flow/cloud、只许回环窗口操作；登录后看板自动接云端清单，手配的 signalFeed 不被覆盖', async (t) => {
  const c = await bootCloud(t);
  const home = path.join(c.dir, 'home'); fs.mkdirSync(home);
  const make = (edition) => {
    const conf = fs.mkdtempSync(path.join(c.dir, 'flow-'));
    const f = require('../flow.js')({ HOME: home, CONF_DIR: conf, localControl: true, edition, features: require('../features.js').enabled(edition) },
      { noTimers: true, cloudFetch: fetch, signalFetch: fetch });
    t.after(() => f._t?.saveNow?.());
    return f;
  };
  const personal = make('personal');
  assert.equal((await personal.handle('/flow/cloud', 'GET', new URLSearchParams(), () => ({}), 'console'))[0], 404);

  assert.equal((await personal.handle('/flow/relay', 'GET', new URLSearchParams(), null, 'console'))[0], 404);
  const f = make('loop');
  // 4c 漏过的：handle 里同名变量遮住接力模块，真窗口读 /flow/relay 永远 404（测试都用假 handle，没走到这里）
  const [rc, rs] = await f.handle('/flow/relay', 'GET', new URLSearchParams(), null, 'console');
  assert.equal(rc, 200, '回环窗口能读手机接力状态：' + JSON.stringify(rs));
  const call = (M, body, source = 'console', qs = '') => f.handle('/flow/cloud', M, new URLSearchParams(qs), async () => body, source);
  for (const who of ['client', 'mcp', 'feishu']) assert.equal((await call('POST', { action: 'logout' }, who))[0], 403, who);
  assert.equal((await call('POST', { action: 'base', base: c.base }))[0], 200);
  let [, st] = await call('GET');
  assert.equal(st.loggedIn, false); assert.equal(st.manualFeed, false);
  let signals = (await f.handle('/board/signals', 'GET', new URLSearchParams(), null, 'console'))[1];
  assert.equal(signals.configured, false, '没登录：信号功能未接上（界面写「登录云端后可用」）');

  const { login } = (await call('POST', { action: 'login' }))[1];
  c.clock.t += 6000; await c.approve('loop@x.cn', login.userCode); c.clock.t += 6000;
  [, st] = await call('POST', { action: 'login-poll' });
  assert.equal(st.loggedIn, true);
  signals = (await f.handle('/board/signals', 'GET', new URLSearchParams(), null, 'console'))[1];
  assert.equal(signals.configured, true, '登录后自动接上云端清单');

  // 手配了 signalFeed：用手配的，云端额度提示也不出
  f.cfg().signalFeed = 'https://feed.example.invalid/v1/items';
  [, st] = await call('GET');
  assert.equal(st.manualFeed, true); assert.equal(st.loggedIn, true, '云端账号还在，只是清单用手配的');
});

test('修复验证（4b）：合进代码 → 报云端等发版 → 发版后盯守 → 老版本只计数、新版本又出现重开原单 → 再修、手动已发版 → 窗口到了自动关单', async (t) => {
  const c = await bootCloud(t);
  const conf = path.join(c.dir, 'client'); fs.mkdirSync(conf);
  const a = cloudAccount({ dir: conf, autoPoll: false, now: () => c.clock.t });
  a.setBase(c.base);
  const { userCode } = await a.start(); c.clock.t += 6000;
  await c.approve('v@x.cn', userCode); c.clock.t += 6000; await a.pollOnce();
  const [, made] = await act(a, { action: 'source-create', name: 'shop' });
  const src = { id: made.source.id, key: made.key };
  const send = async (body) => assert.equal((await c.call('POST', '/in/' + src.id, body, { authorization: 'Bearer ' + src.key })).status, 200);
  const jobs = [];
  const api = board({ dir: path.join(conf, 'board'), now: () => c.clock.t, projectDir: (d) => d, executors: ['codex'], jobs: () => jobs,
    create: (fields, link) => { const j = { ...fields, ...link, id: 'job' + jobs.length, status: 'queued' }; jobs.push(j); return j; },
    defaultPerson: () => '值班人', verifyWindow() {}, signalFeed: a.feedUrl, signalToken: a.token, signalFetch: fetch,
    onSignalFixed: (ids) => a.fixed(ids), onSignalLive: (ids) => a.markLive(ids) });
  t.after(() => api.close());
  const call = (route, body) => { const u = new URL('/board/' + route, 'https://x.invalid'); return api.handle(u.pathname, body ? 'POST' : 'GET', u.searchParams, () => body, 'console'); };
  const get = async (n = 1) => (await call('ticket?id=BD-' + n))[1];
  const count = async () => (await call('tickets'))[1].list.length;
  const pull = async () => { c.clock.t += 3600e3 + 1000; await api.pullSignals(); };
  const until = async (ok) => { for (let i = 0; i < 20000 && !(await ok()); i++) await new Promise((r) => setImmediate(r)); assert.ok(await ok()); };
  const lastText = async () => (await get()).comments.at(-1).text;
  async function fixRun(more = {}) {
    let tk = await get();
    const edit = async (b) => { const [st, r] = await call('ticket', { id: tk.id, ifVersion: tk.version, ...b }); assert.equal(st, 200, JSON.stringify(r)); tk = await get(); };
    if (!tk.cwd) await edit({ action: 'update', cwd: path.join(conf, 'repo') });
    if (tk.assignee.kind !== 'executor') await edit({ action: 'assign', assignee: { kind: 'executor', who: 'codex' } });
    await edit({ action: 'move', status: 'todo' });
    const j = jobs.at(-1);
    await api.onRun(Object.assign(j, { status: 'applied', endedAt: c.clock.t, ...more }));
  }

  await send({ title: '下单失败', fingerprint: 'order', release: '1.0' });
  await pull();
  assert.equal((await get()).status, 'triage');

  // 第 1 轮：合进代码 → 等发版 → 发版 1.1 → 盯守 7 天（修好前只出现过 1 次）
  await fixRun();
  await until(async () => (await get()).signal.watch.state === 'waiting');
  assert.equal((await get()).status, 'done');
  assert.match(await lastText(), /等发版通知/);
  await send({ kind: 'release', version: '1.1' });
  await pull();
  let w = (await get()).signal.watch;
  assert.deepEqual([w.state, w.round, w.version, w.until - w.liveAt], ['watching', 1, '1.1', 7 * 864e5]);
  assert.match(await lastText(), /1\.1 已上线，盯守 7 天/);

  // 没升级的 1.0 又报：合进原单计数，不开新单，也不算没修好
  await send({ title: '下单失败', fingerprint: 'order', release: '1.0' });
  await pull(); await pull();
  assert.equal(await count(), 1, '盯守中的关单再来信号也合进原单');
  assert.equal((await get()).signal.count, 2);
  assert.equal((await get()).status, 'done');

  // 1.1 又出现：重开原单
  const stillAt = c.clock.t;
  await send({ title: '下单失败', fingerprint: 'order', release: '1.1' });
  await pull();
  let tk = await get();
  assert.equal(await count(), 1);
  assert.deepEqual([tk.status, tk.signal.watch.state], ['triage', 'still']);
  assert.equal(tk.signal.watch.endAt, stillAt);
  assert.ok(tk.labels.includes('修复未生效'));
  assert.ok(tk.comments.some((x) => /修复没生效：1\.1 上线后又出现了（第 1 轮修复），重开这张单/.test(x.text)));

  // 第 2 轮：合进代码后要人确认（review），手动「已发版」，窗口到了没再出现 → 修复验证通过、自动关单
  await fixRun({ boardManual: true });
  await until(async () => (await get()).signal.watch.state === 'waiting');
  tk = await get();
  assert.deepEqual([tk.status, tk.signal.watch.round], ['review', 2]);
  const [st, r] = await call('ticket', { action: 'signal-live', id: 'BD-1' });
  assert.equal(st, 200, JSON.stringify(r));
  w = (await get()).signal.watch;
  assert.equal(w.state, 'watching');
  assert.equal((await call('ticket', { action: 'signal-live', id: 'BD-1' }))[0], 400, '已经在盯守了不能再点');
  // 盯守期限、云端确认消失、窗口拉取是三个不同时间。
  const goneAt = w.until + 60000;
  c.clock.t = goneAt; c.cloud.tick();
  await pull();
  tk = await get();
  assert.deepEqual([tk.status, tk.signal.watch.state], ['done', 'gone']);
  assert.equal(tk.signal.watch.endAt, goneAt);
  assert.match(await lastText(), /修复验证通过：上线后 [\d.]+ 天没再出现/);
  assert.match(await lastText(), /自动关单/);
  await pull();
  assert.equal((await get()).comments.length, tk.comments.length, '同一结果不重复记');
});
