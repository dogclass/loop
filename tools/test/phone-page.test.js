'use strict';
if (!require('./need-cloud.js')(__filename)) return; // 要用 cloud/：开源导出版没有云端时整份跳过
// 第 4c 批 ③：手机网页（product/mobile/shell/m.js）。真起一份本地云端 + 电脑端接力（remote/phone-relay.js，工作流用假的 handle），
// m.js 原样跑在一个极简的假 DOM 里（WebCrypto 用 Node 自带的），走：扫码配对 → 看板 → 打开单子看高亮改动 →
// 批准 / 中止 / 打回 → 手机不能批的单显示原因 → 电脑吊销后手机提示重新扫码。
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const vm = require('node:vm');
const { createCloud } = require('../../cloud/server.js');
const phoneRelay = require('../../remote/phone-relay.js');

const PAGE = fs.readFileSync(path.join(__dirname, '../../product/mobile/shell/m.js'), 'utf8');
const CHANNEL = fs.readFileSync(path.join(__dirname, '../../product/mobile/shell/m-channel.js'), 'utf8');
const PATCH = 'diff --git a/src/login.js b/src/login.js\nindex 1..2 100644\n--- a/src/login.js\n+++ b/src/login.js\n@@ -1,2 +1,2 @@\n 不变\n-旧行\n+新行\n';
const SHA = crypto.createHash('sha256').update(PATCH).digest('hex');

async function boot(t) {
  await require('../../remote/test/fixtures/loopback.js').loopbackFetch(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-mpage-'));
  let h = null;
  const srv = http.createServer((q, r) => { r.setHeader('connection', 'close'); h(q, r); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`, sent = [];
  const clk = { off: 0 };
  const cloud = createCloud({ now: () => Date.now() + clk.off, conf: { base, dataDir: path.join(dir, 'cloud'), relayWaitMs: 1500 }, mail: { async send(m) { sent.push(m); } }, log: () => {}, alert: () => {} });
  h = cloud.handler;
  const call = async (method, p, body, headers = {}) => {
    const r = await fetch(base + p, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, json: await r.json().catch(() => null), headers: r.headers };
  };
  await call('POST', '/v1/auth/email/start', { email: 'a@x.cn' });
  const code = /(\d{6})/.exec(sent.at(-1).subject)[1];
  const vr = await fetch(base + '/v1/auth/email/verify', { method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify({ email: 'a@x.cn', code }) });
  const cookie = vr.headers.get('set-cookie').split(';')[0];
  const st = await call('POST', '/v1/device/start', { name: '电脑' });
  await call('POST', '/v1/device/approve', { userCode: st.json.userCode }, { origin: base, cookie });
  clk.off += 6000; // 设备轮询有最短间隔：云端时钟往前拨
  const token = (await call('POST', '/v1/device/poll', { deviceCode: st.json.deviceCode })).json.token;
  assert.ok(token, '电脑登录拿到设备令牌');

  const jobs = {
    j1: { id: 'j1', title: '修登录', status: 'awaiting', mode: 'write', patch: PATCH, sha256: SHA, fileList: [{ path: 'src/login.js', add: 1, del: 1 }], phoneBlock: [], log: '[10:00] 开始\n' },
    j2: { id: 'j2', title: '改防火墙', status: 'awaiting', mode: 'write', patch: PATCH, sha256: SHA, fileList: [{ path: 'src/login.js', add: 1, del: 1 }], phoneBlock: ['补丁里有 sudo / 防火墙相关内容'], log: '' },
    j3: { id: 'j3', title: '跑测试', status: 'running', mode: 'write', patch: '', fileList: [], log: '' },
    j4: { id: 'j4', title: '修样式', status: 'failed', mode: 'write', patch: PATCH, sha256: SHA, fileList: [{ path: 'src/login.js', add: 1, del: 1 }], error: '验收没过', log: '' },
  };
  const actions = [], statusReads = [];
  let round = 0;
  const handle = async (p, M, q, body0, source) => {
    if (p === '/flow/status') { // 电脑自己的提醒只读最近一批任务的完成状态
      statusReads.push({ round, source, M, query: q?.toString(), body0 });
      return [200, { jobs: Object.values(jobs) }];
    }
    assert.equal(source, 'relay');
    if (p === '/flow/summary') return [200, { needs: [{ kind: 'approve', id: 'j1', title: '修登录', why: '改完了，等你批准' }], items: Object.values(jobs).map((j) => ({ id: j.id, title: j.title, status: j.status })), live: 1, awaiting: 2 }];
    if (p === '/board/needs') return [200, { active: false }];
    if (p === '/flow/job') { const j = jobs[q.get('id')]; return j ? [200, j] : [404, { error: '没有这个任务' }]; }
    if (p === '/flow/action') {
      const b = await body0(); actions.push(b);
      if (b.action === 'approve') { jobs[b.id].status = 'applied'; return [200, { id: b.id, status: 'applied' }]; }
      if (b.action === 'cancel') { jobs[b.id].status = 'cancelled'; return [200, { id: b.id, status: 'cancelled' }]; }
      if (b.action === 'rework') return [200, { id: 'j5', status: 'queued' }];
    }
    return [404, { error: '没有' }];
  };
  const conf = path.join(dir, 'conf'); fs.mkdirSync(conf);
  const relay = phoneRelay({ dir: conf, cloud: { loggedIn: () => true, token: () => token, base: () => base }, handle, autoRun: false, version: '1.2.14' });
  let alive = true;
  (async () => { while (alive) { round++; await relay.pullOnce('0').catch(() => {}); await new Promise((r) => setTimeout(r, 120)); } })();
  t.after(() => { alive = false; relay.stop(); srv.close(); cloud.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  // 读数失败会被提醒模块捕获，断言放在轮询外，避免一并被吞。
  t.after(() => {
    const checked = new Set();
    for (const entry of statusReads) {
      assert.deepEqual(entry, { round: entry.round, source: 'client', M: 'GET', query: '', body0: null });
      assert.ok(!checked.has(entry.round), '每轮最多读取一次 /flow/status');
      checked.add(entry.round);
    }
  });
  return { base, relay, jobs, actions, call };
}

// 极简假 DOM：getElementById 按需造元素；元素只记 textContent / hidden / className / 子元素 / onclick
function page(base, hash, { store = new Map(), answers = {}, direct } = {}) {
  const els = new Map();
  const mk = (tag) => ({ tag, children: [], hidden: false, textContent: '', className: '', disabled: false, open: false, title: '', type: '', scrollTop: 0, clientHeight: 0, scrollHeight: 0,
    append(...c) { this.children.push(...c); }, replaceChildren(...c) { this.children = c; } });
  const document = { hidden: false, getElementById: (id) => els.get(id) || els.set(id, mk('#' + id)).get(id), createElement: mk, addEventListener() {} };
  const old = new Map();
  const localStorage = { getItem: k => old.get(k) || null, setItem: (k, v) => old.set(k, String(v)), removeItem: k => old.delete(k) };
  const location = { hash, pathname: '/m' };
  const history = { replaceState(_s, _t, u) { location.hash = ''; history.last = u; } };
  let closed = false;
  const ff = (p, o) => (closed ? new Promise(() => {}) : fetch(base + p, o));
  const timer = (fn, ms) => { const x = setTimeout(fn, ms); x.unref(); return x; };
  // 单测直接给页面投递推送，能精确控制回执和请求完成的先后顺序。
  const src = direct ? PAGE.replace('  start();', '  send = document.hooks.send; Object.assign(document.hooks, { take, openJob, deskState });') : PAGE;
  document.hooks = direct;
  const run = new Function('document', 'localStorage', 'location', 'history', 'navigator', 'fetch', 'confirm', 'prompt', 'scrollTo', 'setTimeout', 'crypto', 'LoopPhoneStore', src);
  const vault = { get: async k => store.get(k), set: async (k, v) => store.set(k, structuredClone(v)), delete: async k => store.delete(k) };
  run(document, localStorage, location, history, { userAgent: 'Mozilla/5.0 (iPhone)' }, ff, answers.confirm || (() => true), answers.ask || (() => answers.prompt || ''), () => {}, direct?.timer || timer, crypto.webcrypto, vault);
  const $ = (id) => document.getElementById(id);
  const text = (e) => (typeof e === 'string' ? e : (e.textContent || '') + e.children.map(text).join(''));
  const find = (e, pred) => { if (pred(e)) return e; for (const c of e.children || []) { const r = typeof c === 'object' && find(c, pred); if (r) return r; } return null; };
  return { $, text, find, store, history, location, close: () => { closed = true; } };
}
async function until(cond, what, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) { const v = await cond(); if (v) return v; if (Date.now() > end) throw Error('等不到：' + what); await new Promise((r) => setTimeout(r, 50)); }
}

test('手机网页全流程：扫码配对、看板、高亮改动、批准 / 中止 / 打回、不能批的原因、吊销后提示重扫', { timeout: 90000 }, async (t) => {
  const s = await boot(t);
  // 页面同一份（App 也加载它）；要走批准，按「用回环 App 扫码」配对（审计 C4-1）
  const { url } = await s.relay.pair({ app: true });
  const p = page(s.base, new URL(url).hash, { answers: { prompt: '按钮颜色改回蓝色' } });
  t.after(p.close);
  // 提醒脚本从这个入口拿令牌（凭据不在 localStorage 里了），配对存好时会被叫一次。
  const pushLink = globalThis.LoopPhonePushLink; delete globalThis.LoopPhonePushLink;
  let pushRefresh = 0; pushLink.changed = () => { pushRefresh++; };
  assert.equal(pushLink.token(), '', '配对前没有令牌');

  assert.equal(p.location.hash, '', '密钥马上从地址栏抹掉');
  await until(() => p.store.size, '配对成功存下凭据');
  const cred = [...p.store.values()][0];
  await until(() => pushRefresh && pushLink.token() === cred.token, '提醒脚本拿得到新凭据');
  assert.match(cred.token, /^lp1_/); assert.equal(cred.key.extractable, false, '手机只存不可导出的密钥');
  await assert.rejects(crypto.webcrypto.subtle.exportKey('raw', cred.key));
  await until(() => p.text(p.$('needs')).includes('修登录'), '看板收到待办');
  assert.equal(p.$('v-board').hidden, false);
  assert.match(p.text(p.$('runs')), /跑测试执行中/);
  assert.match(p.$('title').textContent, /2 单等批准/);
  await until(() => p.$('dot').className.includes('on'), '电脑在线');

  // 打开 j1：高亮改动、能批
  p.find(p.$('needs'), (e) => e.tag === 'button').onclick();
  assert.equal(p.$('v-job').hidden, false);
  await until(() => p.$('b-approve').hidden === false, '可批准按钮出现');
  const add = p.find(p.$('j-diff'), (e) => e.className === 'add');
  const del = p.find(p.$('j-diff'), (e) => e.className === 'del');
  assert.equal(add.textContent, '+新行'); assert.equal(del.textContent, '-旧行');
  assert.match(p.text(p.$('j-diff')), /src\/login\.js\+1 −1/);
  assert.equal(p.$('b-cancel').hidden, true, '等批准的单不显示中止');
  await until(() => p.$('j-log').textContent.includes('[10:00] 开始'), '日志');
  s.jobs.j1.log += '[10:01] 跑验收\n';
  await until(() => p.$('j-log').textContent.endsWith('[10:01] 跑验收\n'), '日志增量接上');

  p.$('b-approve').onclick();
  await until(() => s.actions.length === 1, '批准指令到了电脑');
  assert.deepEqual(s.actions[0], { action: 'approve', sha256: SHA, id: 'j1', via: '手机' });
  await until(() => p.$('toast').textContent.includes('已合入'), '回话提示已合入');
  await until(() => p.$('j-status').textContent.startsWith('已合并'), '状态刷新');
  assert.equal(p.$('b-approve').hidden, true);

  // j2：有风险，不给批，说原因
  p.$('b-back').onclick();
  assert.equal(p.$('v-board').hidden, false);
  p.find(p.$('runs'), (e) => e.tag === 'button' && p.text(e).startsWith('改防火墙')).onclick();
  await until(() => p.$('j-block').hidden === false, '显示不能批的原因');
  assert.match(p.$('j-block').textContent, /到电脑上批.*sudo/);
  assert.equal(p.$('b-approve').hidden, true);

  // j3：在跑，可以中止
  p.$('b-back').onclick();
  p.find(p.$('runs'), (e) => e.tag === 'button' && p.text(e).startsWith('跑测试')).onclick();
  await until(() => p.$('b-cancel').hidden === false, '中止按钮');
  assert.equal(p.$('b-rework').hidden, true, '在跑的单不能打回');
  p.$('b-cancel').onclick();
  await until(() => s.actions.length === 2, '中止指令');
  assert.deepEqual(s.actions[1], { action: 'cancel', id: 'j3', via: '手机' });

  // j4：失败的单，打回附一句话
  p.$('b-back').onclick();
  p.find(p.$('runs'), (e) => e.tag === 'button' && p.text(e).startsWith('修样式')).onclick();
  await until(() => p.$('b-rework').hidden === false, '打回按钮');
  assert.equal(p.$('j-error').textContent, '验收没过');
  p.$('b-rework').onclick();
  await until(() => s.actions.length === 3, '打回指令');
  assert.deepEqual(s.actions[2], { action: 'rework', note: '按钮颜色改回蓝色', id: 'j4', via: '手机' });
  await until(() => p.$('toast').textContent.includes('已打回，新任务 j5'), '打回回话');

  // 电脑吊销：手机下一次拉取 401，清掉凭据并提示重扫
  await s.relay.revoke(cred.phone);
  await until(() => p.$('v-pair').hidden === false, '回到配对页', 20000);
  assert.match(p.$('pair-msg').textContent, /重新扫码/);
  assert.equal(p.store.size, 0, '凭据清掉');
});

test('手机网页：二维码内容不完整、配对码用过的都不存凭据；页面带安全头', { timeout: 60000 }, async (t) => {
  const s = await boot(t);
  const bad = page(s.base, '#rp_abc.x.y');
  t.after(bad.close);
  await until(() => bad.$('v-pair').hidden === false, '配对页');
  assert.match(bad.$('pair-msg').textContent, /不完整/);
  assert.equal(bad.store.size, 0);

  const { url } = await s.relay.pair();
  const hash = new URL(url).hash;
  const first = page(s.base, hash);
  t.after(first.close);
  await until(() => first.store.size, '第一次配对成功');
  const again = page(s.base, hash);
  t.after(again.close);
  await until(() => again.$('pair-msg').textContent.includes('用过'), '同一个码第二次被拒');
  assert.equal(again.store.size, 0);

  const r = await fetch(s.base + '/m');
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
  assert.match(r.headers.get('content-security-policy'), /default-src 'self'/);
  const csp = r.headers.get('content-security-policy');
  assert.match(csp, /script-src 'self' blob:;/);
  assert.match(csp, /frame-src 'none';/);
  assert.deepEqual(csp.split(';').map(x => x.trim()).filter(x => x.startsWith('connect-src')), ['connect-src ' + s.base + '/v1/relay/']);
  assert.doesNotMatch(csp, /unsafe-eval|script-src[^;]*unsafe-inline|\*/);
  const account = await fetch(s.base + '/account');
  assert.doesNotMatch(account.headers.get('content-security-policy'), /blob:|unsafe-/);
  const html = await r.text();
  assert.ok(!html.includes('<!--ICP-->'), '备案号占位被替换');
  assert.match(html, /src="\/m\.js"/);
  assert.equal((await fetch(s.base + '/m.js')).status, 200);
  assert.equal((await fetch(s.base + '/m.css')).status, 200);
  for (const file of ['/m-channel.js', '/m-loader.js', '/m-media.js']) {
    assert.ok(html.includes('src="' + file + '"'));
    assert.equal((await fetch(s.base + file)).status, 200);
  }
});

// 只接管启动时机、时钟和浏览器卸载。重载会销毁旧窗口的计时器，单换 body 不会。
function mobileClock(pathname, responses = []) {
  const timers = new Map(), errors = [], requests = [], store = new Map(), hooks = {};
  let time = 1000000, serial = 0, reloads = 0, page, options, ticks = 0;
  const schedule = (fn, ms, interval = false) => {
    const id = ++serial;
    timers.set(id, { fn, at: time + ms, repeat: interval && ms });
    return id;
  };
  const history = { replaceState(state, _, path) { assert.equal(path, pathname); history.state = state; } };
  const location = { hash: '', pathname, reload() {
    reloads++;
    timers.clear();
    open().start().catch(e => errors.push(e));
  } };
  const shell = {
    download: async () => new Map(), media() {}, clearCache() { store.delete('ui:one'); },
    async mount() {
      schedule(() => {
        ticks++;
        if (page.document.body.removed) throw Error('找不到旧窗口的元素');
      }, 1000, true);
    },
  };
  const db = { async get(k) { return store.get(k); }, async delete(k) { store.delete(k); }, async set(k, v) { store.set(k, v); } };
  const fetch = async (url, opts) => {
    requests.push({ at: time, url, body: opts.body });
    const response = responses.shift() || { status: 200, data: {} };
    return { ok: response.status === 200, status: response.status, json: async () => response.data };
  };
  function open() {
    const els = new Map(), document = {
      hidden: false, documentElement: {}, body: { replaceChildren() { this.removed = true; } },
      getElementById(id) { if (!els.has(id)) els.set(id, {}); return els.get(id); },
      createElement() { return {}; }, addEventListener(k, fn) { hooks[k] = fn; },
    };
    page = vm.createContext({ document, location, history, crypto: crypto.webcrypto, LoopPhoneStore: db, LoopPhoneShell: shell,
      Date: class extends Date { static now() { return time; } }, TextEncoder, TextDecoder, atob, btoa, fetch,
      AbortController, AbortSignal, URLSearchParams, URL, navigator: { userAgent: 'Android' },
      setTimeout: schedule, clearTimeout: id => timers.delete(id),
      localStorage: { removeItem() {}, getItem() { return null; } } });
    vm.runInContext(CHANNEL, page);
    const channel = page.LoopPhoneShell.channel;
    Object.assign(page.LoopPhoneShell, shell, { channel(opts) { options = opts; return channel(opts); } });
    vm.runInContext(PAGE.replace('  start();', `
      Object.assign(globalThis, { start, api, poll, take, launch, send, connect(c) { cred = c; aes = c.key; } });
    `), page);
    return page;
  }
  const settle = () => new Promise(resolve => setImmediate(resolve));
  async function advance(ms) {
    const end = time + ms;
    await settle();
    for (;;) {
      const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
      if (!next || next[1].at > end) break;
      const [id, timer] = next;
      time = timer.at;
      if (timer.repeat) timer.at += timer.repeat; else timers.delete(id);
      try { await timer.fn(); } catch (e) { errors.push(e); }
      await settle();
    }
    time = end;
  }
  open();
  return { get page() { return page; }, get ticks() { return ticks; }, get reloads() { return reloads; },
    store, hooks, advance, requests, errors, revoke: () => options.onRevoke() };
}

test('新版手机页和安卓壳吊销后重开到原失效提示，推进 30 秒没有旧脚本、异常或请求', async () => {
  for (const pathname of ['/m', '/']) {
    const clock = mobileClock(pathname);
    const cred = { phone: 'rp_ABCDEFGHIJKL', token: 'test', key: { extractable: false } };
    clock.store.set('loop-relay-v1', cred);
    clock.store.set('pending:' + cred.phone, '旧记录');
    clock.store.set('ui:one', '缓存');
    clock.page.connect(cred);
    await clock.page.launch({ tiers: {} });
    await clock.advance(2000);
    assert.equal(clock.ticks, 2, '吊销前窗口定时器确实在跑');
    const before = clock.page;
    clock.revoke();
    await clock.advance(0);
    assert.equal(clock.reloads, 1);
    assert.notEqual(clock.page, before);
    assert.equal(clock.store.size, 0);
    const el = id => clock.page.document.getElementById(id);
    assert.equal(el('pair-msg').textContent, '这台手机的配对已失效，请在电脑上重新扫码。');
    assert.equal(el('v-pair').hidden, false);
    assert.equal(clock.page.history.state, null);
    await clock.advance(30000);
    assert.equal(clock.ticks, 2);
    assert.deepEqual(clock.errors, []);
    assert.deepEqual(clock.requests, []);
  }
});

test('完整界面已打开时长轮询收到 401，重载后不再握手或请求，旧窗口的计时器也停下', async () => {
  const clock = mobileClock('/m', [{ status: 401, data: { error: 'revoked' } }]);
  const page = clock.page;
  page.connect({ phone: 'rp_ABCDEFGHIJKL', token: 'test', key: { extractable: false } });
  await page.launch({ tiers: {} });
  await clock.advance(1000);
  await page.poll();
  await clock.advance(0);
  assert.equal(clock.reloads, 1);
  assert.match(clock.page.document.getElementById('pair-msg').textContent, /配对已失效.*重新扫码/);
  assert.equal(clock.requests.length, 1);
  assert.match(clock.requests[0].url, /^\/v1\/relay\/feed\?/);
  await clock.advance(30000);
  assert.equal(clock.ticks, 1);
  assert.equal(clock.requests.length, 1);
  assert.deepEqual(clock.errors, []);
});

test('安卓启动页只在吊销触发的重载中不联网查更新，正常启动和重新扫码仍查两份清单', async () => {
  const boot = fs.readFileSync(path.join(__dirname, '../../product/mobile/web/boot.js'), 'utf8');
  for (const [revoked, hash, quiet] of [[true, '', true], [false, '', false], [true, '#new-scan', false]]) {
    const requests = [], history = { state: revoked ? { loopUnpaired: true } : null };
    let loaded = 0;
    const page = vm.createContext({
      location: { hash }, history, AbortSignal,
      // 模拟随安装包提供的本地页面。装入界面时 m.js 会消费一次性标记。
      document: {
        importNode: x => x, body: { replaceWith() { loaded++; history.state = null; } },
      },
      DOMParser: class { parseFromString() { return { body: {}, querySelectorAll: () => [] }; } },
      async fetch(url) {
        if (url === '/shell/index.html') return { ok: true, text: async () => '<body></body>' };
        requests.push(new URL(url).pathname);
        return { status: 404 };
      },
    });
    vm.runInContext(boot, page);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(loaded, 1);
    assert.deepEqual(requests.sort(), quiet ? [] : ['/loop/android/latest.json', '/loop/mobile/shell.json']);
  }
});

test('手机页只在前台响应加密提示，重复序号、错误密钥不触发补读，切回仍接着原序号', async () => {
  const key = crypto.randomBytes(32), phone = 'rp_ABCDEFGHIJKL';
  const hint = k => phoneRelay.seal(k, phone, 'd2p', { k: 'changed' });
  const clock = mobileClock('/m', [
    { status: 200, data: { items: [{ seq: 1, data: hint(crypto.randomBytes(32)) }, { seq: 1, data: hint(key) }] } },
    { status: 200, data: { items: [{ seq: 2, data: hint(key) }, { seq: 3, data: hint(key) }] } },
    { status: 200, data: { items: [] } },
  ]);
  const reads = [], p = clock.page;
  p.connect({ phone, token: 'test', key: await crypto.webcrypto.subtle.importKey('raw', key, 'AES-GCM', false, ['decrypt']) });
  p.lpCodeNotice = () => reads.push('会话');
  p.fwLoad = () => reads.push('待办');
  await p.launch({ tiers: {} });
  const poll = p.poll();
  await clock.advance(400);
  await until(() => reads.length, '加密提示触发补读', 1500);
  p.document.hidden = true; clock.hooks.visibilitychange();
  await clock.advance(30000); await poll;
  assert.deepEqual(reads, ['会话', '待办'], '同一批多次变化只补读一次');
  assert.equal(clock.requests.length, 2);
  assert.match(clock.requests[1].url, /since=1&epoch=&wait=1/);
  p.take({ k: 'changed' });
  assert.equal(reads.length, 2, '隐藏时已到达的提示留到回来再刷新');
  p.document.hidden = false; clock.hooks.visibilitychange(); await clock.advance(0);
  assert.deepEqual(reads, ['会话', '待办', '会话', '待办']);
  assert.match(clock.requests[2].url, /since=3&epoch=&wait=1/);
  clock.revoke(); await clock.advance(30000);
  assert.equal(clock.requests.length, 3);
  assert.deepEqual(clock.errors, []);
});

test('新版手机页等电脑回应时隐藏半分钟，回来重新握手，不会因在后台错过回应而切到简版', async () => {
  const key = crypto.randomBytes(32), phone = 'rp_ABCDEFGHIJKL';
  const clock = mobileClock('/m', [
    { status: 200, data: { resync: true, epoch: 'first', seq: 0 } },
    { status: 200, data: {} }, { status: 200, data: { items: [] } },
    { status: 200, data: {} }, { status: 200, data: { items: [] } },
  ]);
  const { page, requests } = clock;
  clock.store.set('loop-relay-v1', { phone, token: 'test',
    key: await crypto.webcrypto.subtle.importKey('raw', key, 'AES-GCM', false, ['encrypt', 'decrypt']) });
  await page.start();
  await clock.advance(400);
  await until(() => requests.length === 3, '第一次请求电脑界面', 1500);
  page.document.hidden = true; clock.hooks.visibilitychange();
  await clock.advance(30000);
  assert.equal(requests.length, 3);
  assert.notEqual(page.document.getElementById('simple').hidden, false, '隐藏时间不能算进等电脑回应的 8 秒');
  assert.deepEqual(clock.errors, []);
  page.document.hidden = false; clock.hooks.visibilitychange();
  await clock.advance(0);
  await until(() => requests.length >= 5, '回到前台重新请求界面', 1500);
  const sent = requests.filter(r => r.body).map(r => phoneRelay.unseal(key, phone, 'p2d', JSON.parse(r.body).data));
  assert.deepEqual(sent.map(m => [m.op, m.ui]), [['hello', 1], ['hello', 1]]);
  assert.notEqual(sent[0].n, sent[1].n);
  assert.notEqual(sent[0].ref, sent[1].ref);
  page.document.hidden = true; clock.hooks.visibilitychange();
  await clock.advance(30000);
  assert.equal(requests.length, 5);
  assert.deepEqual(clock.errors, []);
});

test('手机简版快速换单，关闭旧单收到 429 后重试也不能把刚打开的新单关掉', async () => {
  const key = crypto.randomBytes(32), phone = 'rp_ABCDEFGHIJKL';
  let release;
  const delayed = new Promise(ok => { release = ok; });
  const clock = mobileClock('/m', [{ status: 429, data: delayed }]);
  const { page, requests } = clock;
  page.connect({ phone, token: 'test', key: await crypto.webcrypto.subtle.importKey('raw', key, 'AES-GCM', false, ['encrypt']) });
  const closing = page.send('close');
  await until(() => requests.length, '关掉旧单', 1500);
  const opening = page.send('open', { id: 'j4' });
  await clock.advance(100);
  release({ retryAfter: 2 });
  await clock.advance(2350);
  await Promise.all([closing, opening]);
  const sent = requests.map(r => phoneRelay.unseal(key, phone, 'p2d', JSON.parse(r.body).data));
  assert.deepEqual(sent.map(m => m.op), ['close', 'close', 'open']);
  assert.equal(sent[2].id, 'j4');
  assert.ok(requests[1].at - requests[0].at >= 2100);
  assert.deepEqual(clock.errors, []);
});

test('手机页发送与长轮询共用 429 退避，过了 retryAfter 还有随机余量，等候期间隐藏不发', async () => {
  const clock = mobileClock('/m', [{ status: 429, data: { retryAfter: 5 } }, { status: 429, data: { retryAfter: 2 } }]);
  const { api, document } = clock.page;
  const send = () => api('POST', '/v1/relay/send', { data: '密文' });
  const feed = () => api('GET', '/v1/relay/feed?wait=1');
  await assert.rejects(send(), { status: 429, retryAfter: 5 });
  const poll = assert.rejects(feed(), { status: 429, retryAfter: 2 });
  await clock.advance(5000);
  assert.equal(clock.requests.length, 1);
  await clock.advance(350); await poll;
  const waited = clock.requests[1].at - clock.requests[0].at;
  assert.ok(waited >= 5100 && waited < 5350);
  const next = send();
  await clock.advance(500);
  document.hidden = true; clock.hooks.visibilitychange();
  await clock.advance(30000);
  assert.equal(clock.requests.length, 2);
  document.hidden = false; clock.hooks.visibilitychange();
  await next;
  assert.equal(clock.requests.length, 3);
  assert.deepEqual(clock.errors, []);
});

test('网页提醒收到的限流也会延后手机读写，隐藏时提醒和读写一起等', async () => {
  const clock = mobileClock('/m');
  const { LoopPhonePushLink: link, api, document } = clock.page;
  link.rateLimited(4);
  const send = api('POST', '/v1/relay/send', { data: '密文' });
  let ready = false;
  const push = link.pace().then(() => { ready = true; });
  await clock.advance(4000);
  assert.equal(ready, false);
  assert.deepEqual(clock.requests, []);
  document.hidden = true; clock.hooks.visibilitychange();
  await clock.advance(30000);
  assert.equal(ready, false);
  assert.deepEqual(clock.requests, []);
  document.hidden = false; clock.hooks.visibilitychange();
  await Promise.all([send, push]);
  assert.equal(ready, true);
  assert.equal(clock.requests.length, 1);
  assert.deepEqual(clock.errors, []);
});

test('H2 ⑭：手机发送在后台排队超过 5 分钟后切回前台，轮到发送时才加密，时间戳不过期', async () => {
  const key = crypto.randomBytes(32), phone = 'rp_ABCDEFGHIJKL';
  const clock = mobileClock('/m', [{ status: 200, data: {} }]);
  const { page, requests, hooks } = clock;
  page.connect({
    phone,
    token: 'test',
    key: await crypto.webcrypto.subtle.importKey('raw', key, 'AES-GCM', false, ['encrypt', 'decrypt']),
  });
  page.document.hidden = true;
  const sending = page.send('approve', { id: 'j1', sha256: SHA });
  await clock.advance(360000); // 在后台等满 6 分钟（超过 5 分钟窗口）
  assert.equal(requests.length, 0, '后台期间不发出请求');
  page.document.hidden = false;
  hooks.visibilitychange();
  await clock.advance(0);
  await sending;
  const sent = requests
    .filter(r => r.url === '/v1/relay/send' && r.body)
    .map(r => phoneRelay.unseal(key, phone, 'p2d', JSON.parse(r.body).data));
  const approve = sent.find(m => m.op === 'approve');
  assert.ok(approve, '切回前台后应发出审批指令');
  assert.equal(approve.id, 'j1');
  assert.equal(approve.t, 1360000, '按真正发送时的时间加密，而不是 6 分钟前排队时的时间');
  page.document.hidden = true;
  hooks.visibilitychange();
  await clock.advance(0);
  assert.deepEqual(clock.errors, []);
});

function directPage(answers, sendOverride) {
  const sent = [], timers = new Map();
  const direct = { send: sendOverride || (async (op, extra, silent, ref) => { sent.push({ op, ...extra, ref }); }),
    timer: (fn, ms) => { timers.set(ms, fn); } };
  const p = page('', '', { direct, answers });
  const detail = (id, data) => direct.take({ k: 'job', id, detail: { id, title: '任务' + id, status: 'awaiting', mode: 'write',
    files: [{ path: 'src/login.js', add: 1, del: 1 }], phoneBlock: [], patch: PATCH, sha256: SHA, ...data } });
  return { ...p, sent, timers, ...direct, detail };
}

test('手机换单、断线和推送时标题、文件数、恢复入口和操作只跟着当前详情', () => {
  const p = directPage();
  p.openJob('甲'); p.detail('甲'); p.deskState({ online: false });
  assert.match(p.$('connection').textContent, /电脑不在线/);
  p.take({ k: 'snap', needs: [], runs: [], board: { tickets: [{ title: '稿件', status: 'review' }] } });
  assert.equal(p.$('title').textContent, '任务甲');
  assert.match(p.text(p.$('tickets')), /待审核/);
  p.openJob('乙'); p.detail('甲');
  assert.equal(p.$('j-files-h').textContent, '改动');
  p.timers.get(20000)();
  assert.equal(p.$('b-retry').hidden, false); p.$('b-retry').onclick();
  for (const data of [{ id: '甲' }, { files: null }, { files: [{}] }, { fileCount: 0 }, { patch: {} }, { phoneBlock: null }, { phoneBlock: [''] }]) {
    p.detail('乙', data);
    assert.equal(p.$('b-approve').hidden, true);
    assert.match(p.$('j-status').textContent, /重新读取/);
  }
  for (const status of ['awaiting-impact', 'awaiting-start', 'conflict']) {
    p.detail('乙', { status }); assert.match(p.$('j-block').textContent, /电脑/);
  }
});

test('手机只收到清单、改动没读到或版本号残缺时不让盲批，读完整后可再操作', () => {
  const p = directPage();
  p.openJob('甲');
  for (const data of [{ patch: '' }, { patch: '  ', patchCut: true }, { patchError: '文件读取失败' }, { sha256: '残缺' }, { sha256: [SHA] }]) {
    p.detail('甲', data);
    assert.equal(p.$('b-approve').hidden, true);
    assert.equal(p.$('b-retry').hidden, false);
    assert.match(p.$('j-block').textContent, /电脑.*(改动|失败|版本)/);
    p.$('b-approve').onclick();
  }
  assert.ok(!p.sent.some(s => s.op === 'approve'));
  p.detail('甲');
  assert.equal(p.$('b-retry').hidden, true); assert.equal(p.$('b-approve').hidden, false);
});

test('手机操作先记回执，连点和交叉回包互不干扰，超时后迟到回执提醒核对、无归属回执不误报', () => {
  const p = directPage();
  const approve = () => p.$('b-approve').onclick();
  p.openJob('甲'); p.detail('甲'); approve(); approve();
  const a = p.sent.at(-1);
  assert.equal(p.sent.filter(s => s.op === 'approve').length, 1);
  assert.ok(p.$('b-rework').disabled && p.$('b-cancel').disabled);
  p.openJob('乙'); p.detail('乙'); assert.equal(p.$('b-approve').disabled, false);
  approve(); const b = p.sent.at(-1);
  p.take({ k: 'reply', ref: a.ref, ok: true, msg: '已处理' });
  assert.match(p.$('toast').textContent, /任务甲/);
  assert.equal(p.$('b-approve').disabled, true);
  p.timers.get(30000)();
  p.take({ k: 'reply', ref: 'unrelated', ok: true, msg: '无归属成功' });
  assert.doesNotMatch(p.$('toast').textContent, /无归属成功/);
  p.take({ k: 'reply', ref: b.ref, ok: true, msg: '已合入' });
  assert.match(p.$('toast').textContent, /任务乙.*迟到的回执.*已合入/);
  assert.match(p.$('j-status').textContent, /核对/);
});

test('手机操作遇到 429 限流不误报「不确定有没有成功」，保留当前详情并提示稍后重试', async () => {
  const p = directPage(undefined, async (op) => {
    if (op === 'approve') throw Object.assign(new Error('Too Many Requests'), { status: 429 });
  });
  p.openJob('甲'); p.detail('甲');
  p.$('b-approve').onclick();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(p.$('toast').textContent, /太快|没有发出去/);
  assert.doesNotMatch(p.$('j-status').textContent, /不确定有没有成功/);
  assert.equal(p.$('b-approve').disabled, false);
});

test('手机保留改动正文、中文文件名、移动和权限，二进制与截断在批准前说明，长批注可取回', () => {
  let question, prev;
  const p = directPage({ confirm: q => { question = q; return false; }, ask: (_, value) => { prev = value; return '字'.repeat(2001); } });
  p.openJob('甲');
  p.detail('甲', { fileCount: 205, patchCut: true, patch: [
    'diff --git "a/\\344\\270\\255" "b/\\344\\270\\255"', '--- a/旧', '+++ b/新', '@@ -1 +1 @@', '--- 保留', '+++ 也保留',
    'diff --git a/a b/b', 'old mode 100644', 'new mode 100755', 'rename from a', 'rename to b', 'GIT binary patch', 'literal 500',
    'diff --git a/c b/c', 'deleted file mode 100644',
  ].join('\n') });
  const diff = p.text(p.$('j-diff'));
  assert.match(diff, /中.*--- 保留.*\+\+\+ 也保留.*新权限.*改名前.*二进制.*删除文件/);
  assert.doesNotMatch(diff, /literal|--- a/);
  assert.match(p.$('j-files-h').textContent, /205/);
  p.$('b-approve').onclick(); assert.match(question, /清单.*不全.*二进制.*\n批准合入/);
  p.$('b-rework').onclick(); p.$('b-rework').onclick();
  assert.equal(prev.length, 2001);
  assert.ok(!p.sent.some(s => s.op === 'rework'));
});

test('未自动检查的普通单：手机上提示自己核对，但电脑没拦（phoneBlock 空）就能直接批；电脑拦了才回电脑', () => {
  const p = directPage();
  p.openJob('甲'); p.detail('甲', { noVerify: true });
  assert.equal(p.$('j-check').hidden, false);
  assert.match(p.$('j-check').textContent, /未自动检查.*没有运行项目测试/);
  assert.equal(p.$('j-block').hidden, true);
  assert.equal(p.$('b-approve').hidden, false);
  p.detail('甲', { noVerify: true, conflictLeft: true, phoneBlock: ['还有冲突标记'] });
  assert.equal(p.$('b-approve').hidden, true);
  assert.match(p.$('j-block').textContent, /冲突标记/);
  p.detail('甲', { verifyResult: { code: 0, out: '通过' } });
  assert.equal(p.$('j-check').hidden, true);
  assert.equal(p.$('b-approve').hidden, false);
});
