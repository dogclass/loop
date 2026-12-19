'use strict';
if (!require('../../tools/test/need-cloud.js')(__filename)) return; // 要用 cloud/：开源导出版没有云端时整份跳过
// 真实两端协议和云端队列，时钟可调，无需监听端口。只替换 HTTP 和工作流本身。
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { setTimeout: delay } = require('node:timers/promises');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), crypto = require('node:crypto');
const relay = require('../phone-relay.js');
const hub = require('../../cloud/relay.js');
const { PART, WINDOW } = require('../../local/phone-channel.js');
const { PORT } = require('../../local/phone-direct.js');
const http = require('node:http');
const { once } = require('node:events');
const { connect: connectHttp } = require('./fixtures/http-wire.js');
const { deferred, fixture: windowFixture } = require('./helpers/loop-window.js');
const digest = b => crypto.createHash('sha256').update(b).digest('hex');
const rand = () => crypto.randomBytes(16).toString('hex');

function browser() {
  const context = {};
  for (const file of ['m-channel.js', 'm-loader.js']) {
    const js = fs.readFileSync(path.join(__dirname, '../../product/mobile/shell', file), 'utf8');
    new Function('globalThis', 'crypto', js)(context, crypto.webcrypto);
  }
  return context.LoopPhoneShell;
}
function packet(req, rid = rand()) {
  const input = Buffer.from(JSON.stringify([req])), sha256 = digest(input);
  const chunks = [];
  for (let i = 0; i < input.length; i += PART) chunks.push({
    op: 'request', rid, part: i / PART, size: input.length, sha256, data: input.subarray(i, i + PART).toString('base64'),
  });
  return chunks;
}

// app：默认按「用回环 App 扫码」配对（全权）。浏览器配对的限制见文件末尾的审计 C4-1 用例。
async function setup(t, handle, onRevoke, { app = true } = {}) {
  // Windows 的临时目录常带短路径名（RUNNER~1 这类），本机媒体会拿真实路径核对文件夹，先解析掉。
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'phone-m1-')));
  // 手机提醒有自己的测试（phone-push.test.js）。这里先关掉，免得它每轮读一次看板，把「本机被调了几次」算乱。
  fs.writeFileSync(path.join(dir, 'phone-push.json'), JSON.stringify({ on: false }));
  const state = hub.initial(), device = { id: 'desk' }, user = { id: 'user' };
  const history = [], sent = [], received = [];
  let time = Date.now(), desk, seq = 0, phone, key, token, holdPull, intercept, denied = false;
  const tick = () => { time += 400; };
  const cloud = hub.createRelay({ secret: rand(), waitMs: 0, now: () => time, store: {
    state: () => state, append: e => hub.reduce(state, e),
  } });
  async function fetchImpl(url, opts) {
    const response = intercept?.(url, opts);
    if (response) return response;
    const body = JSON.parse(opts.body || '{}');
    if (opts.body) assert.ok(Buffer.byteLength(opts.body) < 1 << 20, '请求体保持在原有上限内');
    let data;
    switch (url.pathname) {
      case '/v1/relay/pair': data = cloud.pair(device, user); break;
      case '/v1/relay/phones': data = { list: cloud.phones(device) }; break;
      case '/v1/relay/pull':
        if (denied) return { ok: false, status: 401, json: async () => ({ error: 'invalid_device' }) };
        data = await cloud.pull(device, '0'); if (holdPull) await holdPull(); break;
      case '/v1/relay/push': {
        history.push(opts.body);
        for (const item of body.items) {
          assert.ok(item.data.length <= hub.DATA_MAX);
          assert.deepEqual(Object.keys(item).sort(), ['data', 'phone']);
        }
        data = cloud.push(device, body.items);
        assert.ok(cloud._boxes.get(phone).bytes <= hub.BUF_BYTES);
        assert.ok(cloud._boxes.get(phone).buf.filter(x => x.seq > seq).length <= WINDOW, '未确认的数据不会挤掉前一批');
        break;
      }
      case '/v1/relay/revoke': data = cloud.revoke(device, body.id); break;
      default: throw Error(url.pathname);
    }
    return { ok: true, json: async () => data };
  }
  function restart(options = {}) {
    desk?.stop();
    desk = relay({ dir, now: () => time, autoRun: false, fetchImpl, handle, onRevoke, cloud: {
      token: () => 'desk-token', loggedIn: () => true, base: () => 'https://test.invalid',
    }, ...options });
  }
  t.after(() => { desk?.stop(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); });
  restart();
  const { url } = await desk.pair({ app });
  const [pairId, code, secret] = new URL(url).hash.slice(1).split('.');
  key = Buffer.from(secret, 'base64url');
  ({ phone, token } = cloud.claim(pairId, code, 'test', 'test'));
  await desk.phones();

  const seal = (obj, dir = 'p2d') => relay.seal(key, phone, dir, { n: rand(), t: time, ...obj });
  async function poll() {
    tick();
    const r = await cloud.feed(token, seq, cloud.epoch, '0');
    assert.ok(!r.more && !r.resync, '单窗口装得下一次补差');
    const items = r.items.map(item => {
      seq = item.seq;
      return relay.unseal(key, phone, 'd2p', item.data);
    });
    received.push(...items);
    return items;
  }
  async function raw(data) {
    tick();
    history.push(data);
    cloud.send(token, data);
    assert.equal(cloud._desks.get(device.id).queue.length, 1);
    await desk.pullOnce('0');
  }
  async function step(obj) {
    sent.push(obj);
    await raw(seal(obj));
    return poll();
  }
  const ref = rand();
  const [hello] = await step({ op: 'hello', ui: 1, ref });
  assert.equal(hello.ref, ref); assert.equal(hello.k, 'welcome');
  const shell = browser();
  function connect(adjust = () => true) {
    const channel = shell.channel({ tiers: hello.tiers, send: async (op, extra) => {
      for (const msg of await step({ op, ...extra })) if (adjust(msg, channel)) channel.take(msg);
    } });
    t.after(() => channel.stop());
    return channel;
  }
  return { dir, key, phone, token, history, cloud, device, shell, connect, seal, raw, step, poll, sent, received, hello, restart,
    pausePull(fn) { holdPull = fn; },
    intercept(fn) { intercept = fn; },
    advance(ms) { time += ms; },
    endLogin() { denied = true; },
    enqueue(m) { tick(); cloud.send(token, seal(m)); },
    get desk() { return desk; }, get time() { return time; } };
}

test('握手和界面文件全程只有密文，按窗口确认，手机重新核对缓存，只请求有变化的文件', async t => {
  let calls = 0;
  const s = await setup(t, () => { calls++; return [200, {}]; });
  const c = s.connect();
  assert.equal(c.can('POST', '/api/vps/flow/action', 'approve'), true);
  assert.equal(c.can('POST', '/flow/action', 'node-approve'), false);
  assert.equal(c.can('GET', '/api/media/file?project=test&path=x'), true);
  const { manifest } = s.hello;
  assert.ok(manifest.some(x => x.path === 'loop/loop-task.js'));
  assert.ok(!manifest.some(x => x.path.includes('font')));
  const db = new Map();
  const files = await s.shell.download(manifest, db, c);
  assert.equal(files.size, manifest.length);
  const text = path => Buffer.from(files.get(path)).toString();
  assert.match(text('index.html'), /data-loop="1"/);
  assert.match(text('index.html'), /lp-video-templates/);
  assert.doesNotMatch(text('loop/loop.css'), /@import|\.woff/);
  assert.match(text('loop/loop.css'), /--serif: system-ui/);
  const full = require('../phone-tiers.js');
  assert.deepEqual(s.hello.tiers, Object.fromEntries(Object.entries(full).filter(([, v]) => ['view', 'act'].includes(v))));
  assert.ok(!JSON.stringify(s.hello.tiers).includes('/flow/cloud'));
  const routes = new Set(Object.keys(full).map(k => k.split(' ')[1].split('#')[0]));
  for (const { path } of manifest.filter(f => f.path.endsWith('.js'))) {
    const js = text(path).replace(/^\s*\/\/.*$/gm, '');
    for (const [, p] of js.matchAll(/['"\x60](\/api\/[\w.-]+(?:\/[\w.-]+)*)(?=['"\x60?#])/g))
      if (p !== '/api/vps') assert.ok(routes.has(p.replace(/^\/api\/vps\//, '/')), path + ' ' + p);
    for (const [, p] of js.matchAll(/\bvps\(\s*['"\x60](\/[\w.-]+(?:\/[\w.-]+)*)(?=['"\x60?#])/g))
      assert.ok(routes.has(p), path + ' ' + p);
    for (const [, p, method] of js.matchAll(/\b(?:vps|api|fetch)\(\s*['"\x60](\/[\w.-]+(?:\/[\w.-]+)*)['"\x60]\s*(?:,\s*\{\s*method:\s*['"]([A-Z]+)['"]|\))/g)) {
      const route = p.replace(/^\/api\/vps\//, '/');
      const key = (method || 'GET') + ' ' + route;
      assert.ok(full[key] || Object.keys(full).some(k => k.startsWith(key + '#')), path + ' ' + p);
    }
  }
  assert.ok(s.sent.filter(x => x.op === 'next').length >= 3);
  for (const x of manifest) {
    assert.equal(files.get(x.path).length, x.size);
    assert.equal(digest(files.get(x.path)), x.sha256);
  }
  const count = s.sent.length;
  assert.deepEqual(await s.shell.download(manifest, db, c), files);
  assert.equal(s.sent.length, count);
  const changed = manifest.find(x => x.path === 'icon.svg');
  db.delete('ui:' + changed.sha256);
  assert.deepEqual(await s.shell.download(manifest, db, c), files);
  const req = JSON.parse(Buffer.from(s.sent.at(-1).data, 'base64'));
  assert.deepEqual(req[0].hashes, [changed.sha256]);
  db.set('ui:' + changed.sha256, Buffer.alloc(changed.size));
  await assert.rejects(s.shell.download(manifest, db, c), { code: 'integrity' });
  assert.equal(db.has('ui:' + changed.sha256), false, '坏缓存不能继续使用');
  await assert.rejects(s.shell.download(manifest, db, { files: async () => [{ sha256: changed.sha256, data: Buffer.alloc(changed.size).toString('base64') }] }), { code: 'integrity' });
  await assert.rejects(c.files(['0'.repeat(64)]), { code: 'pc_only' });
  for (let i = 0; i < 3; i++) await s.desk.flush();
  assert.equal(calls, 0, '新界面不推送旧看板');
  s.restart(); await s.desk.pullOnce('0');
  assert.equal(calls, 0, '重启后也按需拉取');
  assert.deepEqual((await c.files([changed.sha256]))[0].data, Buffer.from(files.get(changed.path)).toString('base64'));
  const wire = s.history.join('');
  for (const hidden of ['loop/loop-task.js', 'index.html', changed.sha256, '/flow/jobs', 'lp-video-templates', '回环', s.key.toString('base64url'),
    files.get('app.js').slice(0, 72), Buffer.from(files.get('app.js')).subarray(0, 72).toString('base64')])
    assert.ok(!wire.includes(String(hidden)));
});

test('运行中换过界面只重取变动文件，握手后的变化留到下次打开，缺文件也不会被误当作老电脑', async t => {
  const s = await setup(t, () => [200, {}]), cache = new Map(), c = s.connect();
  const ui = require('../../local/loop-html.js').phoneUI(require('../features.js').enabled('loop'));
  for (const f of s.hello.manifest) cache.set('ui:' + f.sha256, ui.file(f.sha256));
  const read = fs.readFileSync, target = path.resolve(__dirname, '../../local/public/icon.svg');
  const changed = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><title>图标第二版</title></svg>');
  let icon = changed;
  t.mock.method(fs, 'readFileSync', (p, ...args) => {
    if (p !== target) return read(p, ...args);
    if (!icon) throw Error('缺少图标');
    return icon;
  });
  const refresh = async () => (await s.step({ op: 'hello', ui: 1, ref: rand() }))[0];
  const second = await refresh();
  icon = Buffer.from('<svg></svg>');
  const count = s.sent.length;
  const files = await s.shell.download(second.manifest, cache, c);
  const oldIcon = s.hello.manifest.find(x => x.path === 'icon.svg').sha256;
  assert.ok(!cache.has('ui:' + oldIcon));
  assert.ok(cache.has('ui:' + digest(changed)));
  assert.equal(count + 1, s.sent.length);
  assert.deepEqual(unpack(s.sent.at(-1)).hashes, [digest(changed)]);
  assert.deepEqual(Buffer.from(files.get('icon.svg')), changed);
  const third = await refresh();
  assert.equal(third.manifest.find(f => f.path === 'icon.svg').sha256, digest(icon));
  icon = null;
  const unavailable = await refresh();
  assert.equal(unavailable.k, 'welcome');
  await assert.rejects(s.shell.download(unavailable.manifest, cache, c), { code: 'integrity' });
});

test('从电脑实取整套回环脚本，在同一窗口依次运行并走加密通道启动 Flow', async t => {
  let flow, showRunning = false;
  const paths = [], direct = [], intervals = new Set();
  const s = await setup(t, (...args) => {
    paths.push(args[0]);
    if (args[0] === '/flow/status' && showRunning) return [200, { jobs: [{ id: 'jActive', status: 'running' }] }];
    if (args[0] === '/flow/job' && args[2].get('id') === 'jPrevious') return [200, { id: 'jPrevious', status: 'done' }];
    return flow.handle(...args);
  });
  const code = require('../code-session.js')({ HOME: s.dir, CONF_DIR: s.dir, cliCaps: { codex: {} } });
  t.after(() => code.close());
  const cwd = path.join(s.dir, 'project');
  fs.mkdirSync(cwd);
  const [created, session] = await code.handle('/flow/code/session', 'POST', new URLSearchParams(), () => ({
    action: 'create', executor: 'codex', cwd,
  }), 'console');
  assert.equal(created, 200);
  const file = path.join(s.dir, 'flow/code-sessions', session.id + '.json');
  const saved = JSON.parse(fs.readFileSync(file));
  const content = '会话内容'.repeat(1600);
  saved.msgs.push({ role: 'assistant', text: content, n: ++saved.n, t: Date.now() });
  fs.writeFileSync(file, JSON.stringify(saved));
  flow = require('../flow.js')({ HOME: s.dir, CONF_DIR: s.dir, localControl: true, edition: 'loop',
    phoneSession: () => code }, { noTimers: true });
  const c = s.connect(), files = await s.shell.download(s.hello.manifest, new Map(), c);
  let now = Date.now(), pending = 0;
  const request = c.request;
  c.request = async (...args) => { pending++; try { return await request(...args); } finally { pending--; } };
  async function settle() {
    const limit = Date.now() + 15000; // Code 首次加载的 sessions / caps / envs 要探测执行程序，单跑约 0.5 秒、全量并发时约 4 秒，5 秒会偶发不够
    do { await delay(1); } while (pending && Date.now() < limit);
    assert.equal(pending, 0);
  }
  // 只模拟元素、存储和定时器，不拼接或改写电脑脚本，也不预置任何窗口 API。
  const blobs = new Map(), elements = new Map(), store = new Map([['lp.appMode', 'flow']]);
  const noop = () => {}, none = () => [];
  function element(tag) {
    return { tagName: tag.toUpperCase(), lastElementChild: {}, firstElementChild: {}, dataset: {}, children: [],
      style: { setProperty: noop, removeProperty: noop }, options: [], selectedOptions: [], value: '', innerHTML: '', textContent: '',
      classList: { add: noop, remove: noop, contains: () => false, toggle: noop },
      close: noop, focus: noop, dispatchEvent: noop,
      addEventListener: noop, removeEventListener: noop, append: noop, prepend: noop, appendChild: noop, replaceChildren: noop,
      insertAdjacentHTML: noop, before: noop, after: noop, replaceWith: noop, getAttribute: () => null, hasAttribute: () => false,
      setAttribute: noop, removeAttribute: noop, closest: () => element('label'), remove() { elements.delete('#' + this.id); },
      querySelector: get, querySelectorAll: none, contains: () => false, getBoundingClientRect: () => ({ width: 0, height: 0 }) };
  }
  function get(key) {
    if (!elements.has(key)) elements.set(key, { ...element('div'), id: key.slice(1) });
    return elements.get(key);
  }
  class Url extends URL {
    static createObjectURL(data) { const key = 'blob:' + rand(); blobs.set(key, data); return key; }
    static revokeObjectURL(key) { blobs.delete(key); }
  }
  class Parser {
    parseFromString(html) {
      assert.doesNotMatch(html, /<(?:img|script|link)\b[^>]*(?:src|href)="(?!blob:)/);
      const scripts = [...html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/g)].map(([, attrs, textContent]) => ({
        src: attrs.match(/src="([^"]+)"/)?.[1], type: attrs.match(/type="([^"]+)"/)?.[1], textContent, remove: noop,
      }));
      get('#lp-video-templates').textContent = scripts.find(x => x.type === 'application/json').textContent;
      const root = { ...element('html'), dataset: { loop: '1' }, hasAttribute: k => k === 'data-loop' };
      return { documentElement: root, querySelectorAll: () => scripts };
    }
  }
  const loaded = [], errors = [];
  const document = { hidden: false, hasFocus: () => true, readyState: 'complete', documentElement: { replaceWith(root) { document.documentElement = root; } },
    body: element('body'), importNode: x => x, createElement: element, createTextNode: textContent => ({ textContent }),
    getElementById: id => get('#' + id), querySelector: get, querySelectorAll: none, addEventListener: noop, removeEventListener: noop,
    head: { async append(script) {
      const source = await blobs.get(script.src).text();
      const name = s.hello.manifest.find(f => f.sha256 === digest(source))?.path || 'theme';
      try {
        assert.equal(document.documentElement.dataset.phone, '1');
        assert.ok(ctx.LoopPhone && !paths.length, '加载完成前不发请求');
        vm.runInContext(source, ctx, { filename: name });
        loaded.push(name); script.onload();
      } catch (e) { errors.push(e); script.onerror(); }
    } },
  };
  const storage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k) };
  const ctx = vm.createContext({ LoopPhoneShell: s.shell, document, DOMParser: Parser, URL: Url, AbortController, AbortSignal,
    crypto: crypto.webcrypto, URLSearchParams, Event, Blob, Headers, Response, Uint8Array, ArrayBuffer, TextEncoder, TextDecoder, atob, btoa,
    innerWidth: 375, innerHeight: 760, performance, CSS: { escape: String }, Element: class { scrollIntoView() {} },
    MutationObserver: class { observe() {} disconnect() {} }, ResizeObserver: class { observe() {} },
    matchMedia: () => ({ matches: false, addEventListener: noop }), addEventListener: noop, removeEventListener: noop, dispatchEvent: noop,
    location: { protocol: 'https:', pathname: '/m', hash: '' }, navigator: { userAgent: 'Android' }, localStorage: storage, sessionStorage: storage,
    Date: class extends Date { static now() { return now; } },
    requestAnimationFrame: noop, setTimeout: noop, clearTimeout: noop,
    setInterval(fn, ms) { const timer = { fn, ms }; intervals.add(timer); return timer; },
    clearInterval: timer => intervals.delete(timer),
    fetch: url => { direct.push(url); throw Error('不能直连'); } });
  ctx.window = ctx;
  for (const file of ['m-media.js', 'm-loader.js'])
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../../product/mobile/shell', file), 'utf8'), ctx, { filename: file });
  const ctl = new AbortController();
  t.after(() => ctl.abort());
  try { await s.shell.mount(files, c, ctl.signal); } catch (e) { throw errors[0] || e; }
  assert.deepEqual(loaded, ['theme', ...s.hello.manifest.map(f => f.path).filter(p => p.endsWith('.js'))]);
  const until = Date.now() + 5000;
  while (!vm.runInContext('S.ready && S.page === "flow" && FL.st', ctx) && Date.now() < until) await delay(15);
  assert.ok(vm.runInContext('S.ready && S.page === "flow" && FL.st', ctx));
  assert.equal(elements.has('#lp-boot'), false);
  for (const p of ['/api/features', '/api/state', '/api/connection', '/flow/status', '/flow/nodes']) assert.ok(paths.includes(p), p);
  await settle();
  async function advance(ms, offsets = {}) {
    const start = s.sent.length;
    for (let tick = 1000; tick <= ms; tick += 1000) {
      now += 1000; s.advance(1000);
      for (const timer of intervals) if ((tick + (offsets[timer.ms] || 0)) % timer.ms === 0) timer.fn();
      await settle();
    }
    return s.sent.slice(start);
  }
  // 同一窗口挂着 app.js 的连接、flow.js 的工作流和待办、左栏、会话列表各自的定时器。
  for (const ms of [2000, 3000, 5000, 8000, 15000]) assert.ok([...intervals].some(i => i.ms === ms), ms);
  // 从一张工作流单切到 Code。原单由 LPT.job / lp.flowBack 记住，但不能再每 3 秒读一次标成已看。
  vm.runInContext('FL.open = "jPrevious"', ctx);
  await ctx.loadFlow(true);
  await settle();
  assert.equal(paths.filter(p => p === '/flow/job').length, 1);
  document.documentElement.dataset.app = 'code';
  Object.defineProperty(ctx.LPT, 'mode', { value: 'code' });
  ctx.lpCode.refresh(); await settle();
  await advance(15000); // 进入列表，等第一次加载模型和环境结束
  const reads = await advance(60000);
  const groups = reads.map(m => JSON.parse(Buffer.from(m.data, 'base64')).map(x => x.path));
  assert.ok(groups.some(g => g.includes('/flow/code/sessions')));
  assert.equal(paths.filter(p => p === '/flow/job').length, 1, '不可见的旧单不再刷新');
  assert.ok(groups.some(g => ['/flow/status', '/flow/nodes', '/flow/runs', '/flow/summary'].every(p => g.includes(p))));
  assert.ok(reads.length <= 6, '空闲一分钟实际发出 ' + reads.length + ' 批：' + JSON.stringify(groups));
  // 各处定时器可能在不同时间开始，不能靠恰好同一秒一起发才达标。
  const offsets = { 5000: 2000, 8000: 3000, 15000: 1000 };
  const staggered = await advance(60000, offsets);
  assert.ok(staggered.length <= 6, '错开计时后列表每分钟实际发出 ' + staggered.length + ' 批');
  const shifted = await advance(60000, { 3000: 2000, 5000: 1000, 8000: 6000, 15000: 7000 });
  const batches = shifted.map(m => JSON.parse(Buffer.from(m.data, 'base64')).map(x => x.path));
  assert.ok(batches.length <= 6 && batches.some(b => b.includes('/flow/code/sessions') && b.includes('/flow/status')),
    '列表仍实时取，后台读尽量和它合在一起：' + JSON.stringify(batches));
  // 会话详情不参加后台复用。两次实时查询各有来回，前台待办刷新用同一批新数据。
  const phone = ctx.LoopPhone, getBoard = () => phone.request('/api/vps/flow/status');
  const loadedBoard = await getBoard(), count = s.sent.length;
  loadedBoard.jobs.push({ id: '窗口临时值' });
  assert.ok(!(await getBoard()).jobs.some(x => x.id === '窗口临时值'));
  assert.equal(s.sent.length, count);
  c.take({ k: 'changed' });
  await getBoard();
  assert.equal(s.sent.length, count + 1);
  for (let i = 0; i < 2; i++) {
    const begun = s.time;
    const detail = await phone.request('/api/vps/flow/code/session?id=' + session.id);
    assert.equal(detail.msgs[0].text, content);
    assert.ok(s.time - begun < 1500, '约 19 KB 的会话详情走一次加密往返');
  }
  assert.equal(s.sent.length, count + 3);
  await assert.rejects(phone.request('/api/vps/flow/code/session', { method: 'POST', body: { id: 'csNone11', action: 'stop' } }));
  await getBoard();
  assert.equal(s.sent.length, count + 5, '写操作前的旧数据不能复用');
  ctx.lpCode.openSess(session.id); await settle();
  assert.equal(ctx.lpCode.dockState().sess.id, session.id);
  const idle = await advance(60000);
  assert.ok(idle.length <= 6, '空闲会话每分钟实际发出 ' + idle.length + ' 批');
  assert.equal(idle.some(m => JSON.parse(Buffer.from(m.data, 'base64')).some(r => r.path.startsWith('/flow/code/session'))), false);
  assert.ok((await advance(60000, offsets)).length <= 6, '错开计时后空闲会话仍然达标');
  showRunning = true;
  c.invalidate();
  assert.equal((await getBoard()).jobs[0].status, 'running');
  now += 3000; s.advance(3000);
  showRunning = false;
  document.documentElement.dataset.app = 'flow';
  assert.ok(!(await getBoard()).jobs.some(j => j.id === 'jActive'), '从 Code 切回工作流时，在跑的单不能继续用空闲缓存');
  vm.runInContext('FL.open = "jPrevious"', ctx);
  await ctx.loadFlow(true); await settle();
  assert.equal(paths.filter(p => p === '/flow/job').length, 2, '回到原单，详情仍然实时读');
  document.hidden = true;
  assert.equal((await advance(60000)).length, 0, '隐藏时所有窗口定时器都不发请求');
  assert.deepEqual(direct, []);
});

test('双向超过队列和缓冲容量的二进制，HEAD、Range、并行小请求，云端没有路径、参数和文件内容', async t => {
  const payload = crypto.randomBytes(4 << 20);
  const calls = [];
  const s = await setup(t, async (path, method, q, read, source, _, request) => {
    calls.push({ path, method, source });
    if (method === 'POST') return [201, { hash: digest(await read()) }];
    if (path === '/api/media/file') {
      const headers = { etag: '"file-tag"', 'content-type': 'video/mp4', 'content-length': String(payload.length) };
      if (method === 'HEAD') return [200, Buffer.alloc(0), headers];
      assert.equal(q.get('project'), '私人项目');
      assert.equal(request.headers.range, 'bytes=0-4194303');
      return [206, payload, { ...headers, 'content-range': 'bytes 0-4194303/4194304' }];
    }
    return [200, { path, value: q.get('id'), hidden: '财务文件里的内容' }];
  });
  const c = s.connect();
  const file = '/api/media/file?project=' + encodeURIComponent('私人项目') + '&path=private-source.mp4';
  // 代替 M2 才开放的附件写入处理器，验证通用原始字节通路，实际的 Code / 文件管理仍然锁住。
  const r = await c.fetch('/api/vps/flow/jobs', { method: 'POST', body: new Blob([payload]) });
  assert.equal(r.status, 201); assert.equal((await r.json()).hash, digest(payload));
  assert.ok(s.received.filter(x => x.k === 'ack').length > hub.DESK_QUEUE);
  const head = await c.fetch(file, { method: 'HEAD' });
  assert.equal(head.headers.get('etag'), '"file-tag"');
  assert.equal((await head.arrayBuffer()).byteLength, 0);
  const data = await c.fetch(file, { headers: { Range: 'bytes=0-4194303' } });
  assert.equal(data.status, 206);
  assert.equal(data.headers.get('content-range'), 'bytes 0-4194303/4194304');
  assert.deepEqual(Buffer.from(await data.arrayBuffer()), payload);
  const n = s.sent.length;
  const [a, b, d] = await Promise.all(['/api/vps/flow/job?id=private-job-number', '/api/vps/board/tickets', '/api/state'].map(p => c.request(p)));
  assert.equal(s.sent.length, n + 1, '同批小请求共用一次收发');
  assert.equal(a.value, 'private-job-number'); assert.equal(b.path, '/board/tickets'); assert.equal(d.path, '/api/state');
  assert.ok(calls.every(x => x.source === 'phone'));
  const wire = s.history.join('');
  for (const hidden of ['private-job-number', '/flow/job', '私人项目', 'private-source.mp4', 'bytes=0-4194303', '/board/tickets',
    '财务文件里的内容', encodeURIComponent('私人项目'), payload.subarray(0, 64).toString('base64')]) assert.ok(!wire.includes(hidden));
  await assert.rejects(c.fetch('/api/vps/flow/code/attach', { method: 'POST', body: new Blob(['x']) }), { code: 'pc_only' });
  await assert.rejects(c.request('/api/vps/flow/unknown'), { code: 'pc_only' });
});

test('手机和电脑重启后防重放和按编号返回原结果，失败也不重复处理，换内容不能冒用编号', async t => {
  let runs = 0;
  const s = await setup(t, async (_p, _m, _q, read) => {
    const b = await read();
    return [b.bad ? 400 : 200, { run: ++runs, detail: b.title }];
  });
  const id = rand(), body = { title: '不能出现在回执日志的秘密' };
  const req = { id, path: '/flow/jobs', method: 'POST', query: '', body };
  const [first] = packet(req), n = rand(), data = s.seal({ ...first, n });
  await s.raw(data);
  assert.equal((await s.poll()).length, 1);
  await s.raw(data); assert.deepEqual(await s.poll(), []);
  s.restart();
  await s.raw(data); assert.deepEqual(await s.poll(), []);
  for (const t of [s.time - 301000, s.time + 310000]) await s.raw(s.seal({ ...first, rid: rand(), t }));
  const fake = s.seal({ ...first, rid: rand() });
  await s.raw(fake.slice(0, 25) + (fake[25] === 'x' ? 'y' : 'x') + fake.slice(26));
  await s.raw(s.seal(first, 'd2p'));
  await s.raw(s.seal({ ...first, rid: rand(), n }));
  assert.deepEqual(await s.poll(), []);
  assert.equal(runs, 1);
  const phone = s.connect();
  const submit = (requestId, value) => phone.request('/flow/jobs', { requestId, method: 'POST', body: value });
  assert.deepEqual(await submit(id, body), { run: 1, detail: body.title });
  await assert.rejects(submit(id, { title: '另一份内容' }), { status: 409, code: 'id_conflict' });
  const bad = rand();
  for (let i = 0; i < 2; i++) await assert.rejects(submit(bad, { bad: true }), e => e.status === 400 && e.data.run === 2);
  assert.equal(runs, 2);
  for (const file of fs.readdirSync(s.dir).filter(name => name.endsWith('.log')))
    assert.ok(!fs.readFileSync(path.join(s.dir, file), 'utf8').includes(body.title));
});

test('乱序、缺片、重复和篡改都不会拼出请求，掉线从收到的位置补，错误的应答指纹不交给界面', async t => {
  let runs = 0;
  const big = '独有内容'.repeat(80000);
  const s = await setup(t, async () => [200, { run: ++runs, big }]);
  const chunks = packet({ id: rand(), method: 'POST', path: '/flow/jobs', body: { prompt: big } });
  assert.equal((await s.step(chunks[1]))[0].k, 'reset');
  assert.equal((await s.step(chunks[0]))[0].next, 1);
  assert.equal((await s.step(chunks[0]))[0].next, 1);
  assert.equal((await s.step(chunks[2]))[0].next, 1);
  const wrong = Buffer.from(chunks[1].data, 'base64');
  wrong[0] ^= 1;
  await s.step({ ...chunks[1], data: wrong.toString('base64') });
  for (const x of chunks.slice(2, -1)) await s.step(x);
  assert.equal((await s.step(chunks.at(-1)))[0].k, 'reset');
  assert.equal(runs, 0);
  let lost = false;
  const c = s.connect((m, channel) => {
    if (!lost && m.k === 'response' && m.part === 1) {
      lost = true; setImmediate(() => channel.resume()); return false;
    }
    return true;
  });
  assert.equal((await c.request('/flow/summary')).big, big);
  assert.equal(runs, 1);
  assert.ok(s.sent.some(x => x.op === 'next' && x.next === 1));
  const forged = s.connect(m => {
    if (m.k === 'response' && m.part === 0) m.data = (m.data[0] === 'B' ? 'A' : 'B') + m.data.slice(1);
    return true;
  });
  await assert.rejects(forged.request('/flow/summary'), { code: 'integrity' });
});

test('吊销时中断正在做的操作，丢弃半截请求和已经排队的密文，旧手机不能再拉取或发送', async t => {
  let start, finish, calls = 0;
  const entered = new Promise(r => { start = r; });
  const held = new Promise(r => { finish = r; });
  const s = await setup(t, async (_p, _m, _q, _b, _source, _, { signal }) => {
    start(signal); await held;
    if (!signal.aborted) calls++;
    return [200, { private: '不许再发' }];
  });
  const half = packet({ id: rand(), method: 'POST', path: '/flow/jobs', body: { prompt: '长'.repeat(PART) } });
  const [write] = packet({ id: rand(), method: 'POST', path: '/flow/jobs', body: { prompt: '写入' } });
  const running = s.raw(s.seal(write));
  const signal = await entered;
  assert.equal((await s.step(half[0]))[0].k, 'ack');
  // 走手机真实的发送接口排进云端队列（带账号份额记账），别直接塞半成品条目
  const queued = { phone: s.phone, data: s.seal(half[1]) };
  s.advance(1000); // 手机接口每秒限 3 次，前面握手已用过
  s.cloud.send(s.token, queued.data);
  assert.equal(s.cloud._desks.get(s.device.id).queue.filter(x => x.phone === s.phone && x.data === queued.data).length, 1);
  await s.desk.revoke(s.phone);
  assert.equal(signal.aborted, true);
  finish(); await running;
  assert.equal(calls, 0);
  assert.equal(s.cloud._boxes.has(s.phone), false);
  assert.equal(fs.readdirSync(s.dir).filter(f => f.endsWith('.log')).length, 0);
  await assert.rejects(s.poll(), { status: 401 });
  assert.throws(() => s.cloud.send(s.token, queued.data), { status: 401 });
  s.restart();
  await s.desk.pullOnce('0');
  assert.equal(s.desk.status().paired, 0);
  assert.equal(calls, 0);
});

const unpack = m => JSON.parse(Buffer.from(m.data, 'base64').toString('utf8'))[0];

// 只替换网卡和建连。绝不在测试机的真实局域网开放端口，两端仍是 Node HTTP 解析器。
async function directFixture(t, handle) {
  const lan = '192.168.20.5', tail = '100.100.30.9', servers = new Map(), occupied = new Set();
  const interfaces = {
    wifi: [{ address: lan }, { address: lan }, { address: 'fd00::1' }, { address: '8.8.8.8' }],
    other: [{ address: '0.0.0.0' }, { address: '127.0.0.1' }, { address: '10.0.0.6', internal: true }, { address: '100.72.3.1' }],
    Tailscale: [{ address: tail }],
  };
  t.mock.method(os, 'networkInterfaces', () => interfaces);
  const listen = t.mock.method(http.Server.prototype, 'listen', function (port, ip, cb) {
    assert.equal(port, PORT);
    assert.ok(!servers.has(ip), '同一地址只监听一次');
    Object.defineProperty(this, 'listening', { get: () => servers.get(ip) === this });
    this.close = () => { servers.delete(ip); this.emit('close'); };
    if (occupied.has(ip)) {
      process.nextTick(() => this.emit('error', Object.assign(Error('端口被占用'), { code: 'EADDRINUSE' })));
      return this;
    }
    servers.set(ip, this);
    this.once('listening', cb);
    process.nextTick(() => this.emit('listening'));
    return this;
  });
  const s = await setup(t, handle);
  const toggle = on => s.desk.route('POST', null, () => ({ action: 'direct', on }));
  async function post(data, { phone = s.phone, method = 'POST', path = '/phone/direct', host = lan, type = 'application/json' } = {}) {
    const server = servers.get(host);
    assert.ok(server, '只往正在监听的地址发');
    const body = JSON.stringify({ phone, data });
    const req = http.request({ createConnection() {
      const client = connectHttp(server);
      // 内存流没有 TCP 的对端关闭通知。关监听强断连接时，客户端也应立即收到 EOF。
      client.peer.once('close', () => { if (!client.peer.writableFinished) client.push(null); });
      return client;
    }, method, path,
      headers: { 'content-type': type, 'content-length': Buffer.byteLength(body), connection: 'close' } });
    const response = once(req, 'response');
    req.end(body);
    const [res] = await response;
    let text = '';
    for await (const chunk of res) text += chunk;
    assert.equal(res.headers['access-control-allow-origin'], undefined);
    return [res.statusCode, text];
  }
  async function direct(m, options) {
    const n = rand(), [code, text] = await post(s.seal({ ...m, n }), options);
    assert.equal(code, 200);
    assert.match(text, /^[\w-]+$/);
    const answer = relay.unseal(s.key, s.phone, 'd2p', text);
    assert.equal(answer.n, n);
    return answer.items;
  }
  return { s, toggle, listen, servers, interfaces, occupied, lan, tail, post, direct };
}

test('家里直连只有回环窗口能开关，设置标出端口和防火墙提示，保存失败恢复原值', async t => {
  const { dir } = await setup(t, () => [200, {}]);
  const local = path.join(dir, 'local');
  fs.mkdirSync(local);
  t.mock.method(os, 'networkInterfaces', () => ({}));
  const flow = require('../flow.js')({ HOME: dir, CONF_DIR: local, localControl: true, edition: 'loop',
    features: require('../features.js').enabled('loop') }, { noTimers: true });
  const post = (source, on) => flow.handle('/flow/relay', 'POST', new URLSearchParams(), () => ({ action: 'direct', on }), source);
  for (const source of ['phone', 'relay', 'mcp', 'feishu', 'client']) assert.equal((await post(source, true))[0], 403);
  const calls = [];
  const h = windowFixture({ AI: {}, ACTS: {}, vps: async (url, opts) => {
    calls.push([url, opts.method, { ...opts.body }]);
    if (calls.length === 2) throw Error('没有存好');
    return (await post('console', opts.body.on))[1];
  } });
  h.part('app.js', 'function renderUpdate(', '// ---------------------------------------------------------------- 连接状态');
  const page = h.load('pages', 'P, relaySec, setPhoneDirect');
  h.ctx.S.features.phoneRelay = true;
  page.P.relay = (await flow.handle('/flow/relay', 'GET', new URLSearchParams(), null, 'console'))[1];
  assert.equal(page.P.relay.directOn, false);
  assert.match(page.relaySec(), /家里直连[\s\S]*局域网[\s\S]*43921[\s\S]*Windows[\s\S]*防火墙/);
  const box = { checked: true };
  await page.setPhoneDirect(box);
  assert.deepEqual(calls, [['/flow/relay', 'POST', { action: 'direct', on: true }]]);
  assert.match(page.relaySec(), /aria-label="家里直连" checked/);
  assert.match(page.relaySec(), /暂时没有可用的直连地址/);
  box.checked = false; await page.setPhoneDirect(box);
  assert.equal(box.checked, true); assert.equal(box.disabled, false);
  box.checked = false; await page.setPhoneDirect(box);
  assert.equal(page.P.relay.directOn, false);
  h.ctx.LoopPhone = { can: () => false };
  assert.equal(page.relaySec(), '');
  await page.setPhoneDirect(box); assert.equal(calls.length, 3);
});

test('家里直连默认不监听，开关持久保存，只在局域网和 Tailscale 网卡开专口，地址只在安卓加密握手中出现', async t => {
  const { s, toggle, servers, listen, lan, tail, post, direct } = await directFixture(t, () => [200, {}]);
  assert.equal(s.desk.status().directOn, false);
  assert.equal((await toggle('true'))[0], 400);
  assert.equal(listen.mock.callCount(), 0);
  assert.equal((await toggle(true))[1].directReady, true);
  assert.deepEqual([...servers.keys()], [lan, tail]);
  const routes = [lan + ':' + PORT, tail + ':' + PORT];
  const hello = fields => s.step({ op: 'hello', ui: 1, ref: rand(), ...fields });
  assert.equal((await hello())[0].direct, undefined);
  const [{ ref: session, direct: offer }] = await hello({ direct: 1 });
  const key = crypto.createPublicKey({ format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(offer.key, 'hex').toString('base64url') } });
  const check = (grant, serial) => {
    assert.equal(grant.body, ['loop-direct:v1', s.phone, session, serial, routes.join(',')].join('|'));
    assert.ok(crypto.verify(null, Buffer.from(grant.body), key, Buffer.from(grant.sig, 'hex')));
    assert.ok(!crypto.verify(null, Buffer.from(grant.body.replace(lan, '10.0.0.1')), key, Buffer.from(grant.sig, 'hex')));
  };
  check(offer, 0);
  const ref = rand();
  const [update] = await s.step({ op: 'routes', ref, session, serial: 1 });
  assert.equal(update.k, 'routes'); assert.equal(update.ref, ref);
  check(update.direct, 1);
  assert.ok(!s.history.join('').includes(lan) && !s.history.join('').includes(tail));
  assert.deepEqual(await direct({ op: 'ping' }, { host: tail }), [{ k: 'pong' }]);
  for (const opts of [{ method: 'GET' }, { method: 'OPTIONS' }, { path: '/' }, { path: '/flow/relay' },
    { path: '/phone/direct?a=1' }, { path: '/api/vps/flow/action' }, { type: 'text/plain' }])
    assert.deepEqual(await post(s.seal({ op: 'ping' }), opts), [404, '']);
  assert.deepEqual(await post('a'.repeat(360001)), [404, '']);
  s.restart();
  await new Promise(setImmediate);
  assert.equal(s.desk.status().directReady, true);
  assert.equal((await toggle(false))[1].directOn, false);
  assert.equal(servers.size, 0);
  s.restart();
  assert.equal(servers.size, 0);
  const [off] = await hello({ direct: 1 });
  assert.equal(off.direct.body, ['loop-direct:v1', s.phone, off.ref, 0, ''].join('|'));
  assert.equal(off.direct.key, offer.key);
});

test('家里直连保存设置失败时不能擅自开启，关掉照样立即停监听并提示重试', async t => {
  const { s, servers, toggle } = await directFixture(t, () => [200, {}]);
  const platform = require('../platform/index.js');
  let writable = false;
  s.restart({ platform: { ...platform, privateWrite(file, value) {
    if (!writable && path.basename(file) === 'phone-direct.json') throw Error('只读');
    return platform.privateWrite(file, value);
  } } });
  assert.equal((await toggle(true))[0], 502);
  assert.equal(servers.size, 0);
  writable = true;
  assert.equal((await toggle(true))[1].directReady, true);
  writable = false;
  const [status, body] = await toggle(false);
  assert.equal(status, 502);
  assert.match(body.error, /本次已停止.*重试/);
  assert.equal(s.desk.status().directOn, false);
  assert.equal(servers.size, 0);
  writable = true;
  assert.equal((await toggle(false))[0], 200);
  s.restart();
  assert.equal(servers.size, 0);
});

test('家里直连拒绝隧道、协议升级和预检正文，不能绕过受限入口或得到额外回话', async t => {
  const { toggle, servers, lan } = await directFixture(t, () => assert.fail('不能分发'));
  await toggle(true);
  for (const head of [
    'CONNECT example.invalid:80 HTTP/1.1',
    'GET / HTTP/1.1\r\nConnection: Upgrade\r\nUpgrade: websocket',
    'POST /other HTTP/1.1\r\nExpect: anything',
    'POST /phone/direct HTTP/1.1\r\nExpect: 100-continue\r\nContent-Type: application/json\r\nContent-Length: 30',
  ]) {
    const client = connectHttp(servers.get(lan));
    client.peer.once('close', () => client.push(null));
    client.write(head + '\r\nHost: ' + lan + '\r\n\r\n');
    let response = '';
    for await (const chunk of client) response += chunk;
    assert.match(response, /^HTTP\/1\.1 404 [^\r]+\r\n/i, head);
    assert.equal(response.split('\r\n\r\n')[1], '');
  }
});

test('家里直连只下发已绑定的地址，端口占用时重试、换网时关闭旧地址并通过中继提醒安卓更新', async t => {
  const { s, toggle, servers, interfaces, occupied, lan, tail } = await directFixture(t, () => [200, {}]);
  let refresh;
  const interval = global.setInterval;
  t.mock.method(global, 'setInterval', (fn, ms, ...args) => {
    if (ms === 15000) refresh = fn;
    return interval(fn, ms, ...args);
  });
  occupied.add(lan);
  await toggle(true);
  assert.deepEqual([...servers.keys()], [tail]);
  const session = rand();
  const [first] = await s.step({ op: 'hello', ui: 1, ref: session, direct: 1 });
  const targets = m => m.direct.body.split('|').at(-1).split(',').filter(Boolean).sort();
  assert.deepEqual(targets(first), [tail + ':' + PORT]);
  let serial = 0;
  async function update(expected) {
    await refresh();
    await s.desk.flush();
    assert.deepEqual(await s.poll(), [{ k: 'routesChanged' }]);
    const [m] = await s.step({ op: 'routes', ref: rand(), session, serial: ++serial });
    assert.deepEqual(targets(m), expected.map(ip => ip + ':' + PORT).sort());
    assert.deepEqual([...servers.keys()].sort(), expected.sort());
  }
  occupied.clear();
  await update([lan, tail]);
  const next = '172.16.1.11';
  interfaces.wifi = [{ address: next }];
  delete interfaces.Tailscale;
  await update([next]);
  assert.ok(!s.history.join('').includes(next));
  delete interfaces.wifi;
  await update([]);
  assert.equal(s.desk.status().directReady, false);
  await toggle(false);
  interfaces.wifi = [{ address: lan }];
  await refresh();
  assert.equal(servers.size, 0, '关闭后旧定时器也不能重开');
});

test('家里直连的清单没法签名时不下发裸地址，安卓仍然能用加密中继', async t => {
  const { s, toggle, lan, tail } = await directFixture(t, () => [200, { ok: true }]);
  await toggle(true);
  t.mock.method(crypto, 'sign', () => { throw Error('签名不可用'); });
  const ref = rand();
  const [hello] = await s.step({ op: 'hello', ui: 1, direct: 1, ref });
  assert.equal(hello.k, 'welcome');
  assert.equal(hello.ref, ref);
  assert.equal(hello.direct, undefined);
  assert.ok(!JSON.stringify(hello).includes(lan) && !JSON.stringify(hello).includes(tail));
  assert.equal((await s.connect().request('/flow/summary')).ok, true);
});

test('家里直连用现有配对密钥核对方向、手机编号、五分钟时间窗；两路共用十分钟随机数记录，重启仍有效', async t => {
  let calls = 0;
  const { s, toggle, post } = await directFixture(t, () => [200, { calls: ++calls }]);
  await toggle(true);
  const [request] = packet({ id: rand(), method: 'GET', path: '/flow/summary' });
  const n = rand(), clear = { ...request, n, t: s.time };
  const other = 'rp_123456789ABC';
  for (const data of [relay.seal(crypto.randomBytes(32), s.phone, 'p2d', clear), relay.seal(s.key, other, 'p2d', clear),
    s.seal(clear, 'd2p'), s.seal({ ...clear, t: s.time - 300001 }), s.seal({ ...clear, t: s.time + 300001 }),
    s.seal({ ...clear, n: 'short' }), s.seal({ ...clear, op: 'approve' }), 'x'])
    assert.deepEqual(await post(data), [404, '']);
  assert.deepEqual(await post(s.seal(clear), { phone: other }), [404, '']);
  assert.equal(calls, 0);
  const data = s.seal({ ...clear, t: s.time + 300000 });
  assert.equal((await post(data))[0], 200);
  assert.deepEqual(await post(s.seal(clear)), [404, '']);
  await s.raw(data);
  assert.deepEqual(await s.poll(), []);
  const second = rand();
  assert.equal((await s.step({ ...packet({ id: rand(), method: 'GET', path: '/flow/summary' })[0], n: second }))[0].k, 'response');
  s.restart();
  await new Promise(setImmediate);
  for (const nonce of [n, second]) assert.deepEqual(await post(s.seal({ ...request, n: nonce })), [404, '']);
  assert.equal(calls, 2);
  s.advance(600001);
  assert.equal((await post(s.seal({ ...request, n, t: s.time - 300000 })))[0], 200);
  assert.equal(calls, 3);
});

test('家里直连和中继之间重建传输号也按请求编号返回同一次读取，手机不能经直连改开关', async t => {
  let reads = 0;
  const { s, toggle, direct } = await directFixture(t, () => [200, { value: ++reads }]);
  await toggle(true);
  const id = rand(), read = { id, method: 'GET', path: '/flow/summary' };
  const first = unpack((await s.step(packet(read)[0]))[0]);
  const viaLan = async req => unpack((await direct(packet(req)[0]))[0]);
  assert.deepEqual(await viaLan({ path: read.path, method: 'GET', id }), first);
  assert.equal((await viaLan({ ...read, path: '/flow/job' })).body.code, 'id_conflict');
  const other = { ...read, id: rand() };
  const second = await viaLan(other);
  assert.deepEqual(unpack((await s.step(packet(other)[0]))[0]), second);
  const denied = await viaLan({ id: rand(), method: 'POST', path: '/flow/relay', body: { action: 'direct', on: false } });
  assert.equal(denied.body.code, 'pc_only');
  assert.equal(s.desk.status().directOn, true);
  assert.equal(reads, 2);
});

test('换路重试中间即使夹着别的请求和握手，同一编号仍只执行一次，也不能把读改成批准', async t => {
  let runs = 0;
  const { s, toggle, direct } = await directFixture(t, () => [200, { value: ++runs }]);
  await toggle(true);
  const a = { id: rand(), method: 'GET', path: '/flow/summary' }, b = { ...a, id: rand() };
  const first = unpack((await direct(packet(a)[0]))[0]);
  const other = unpack((await s.step(packet(b)[0]))[0]);
  await s.step({ op: 'hello', ui: 1, direct: 1, ref: rand() });
  assert.deepEqual(unpack((await s.step(packet(a)[0]))[0]), first);
  assert.deepEqual(unpack((await direct(packet(b)[0]))[0]), other);
  const action = { id: a.id, method: 'POST', path: '/flow/action', body: { action: 'approve', id: 'j1', sha256: 'a'.repeat(64) } };
  assert.equal(unpack((await s.step(packet(action)[0]))[0]).body.code, 'id_conflict');
  assert.equal(runs, 2);
});

test('家里直连批准在执行中切回中继，同一片和更换传输编号都只执行一次，另一路先到也一样', async t => {
  const start = deferred(), hold = deferred();
  let runs = 0;
  const { s, toggle, direct } = await directFixture(t, async (p, m, _q, body, source, _node, { phoneId }) => {
    assert.equal(source, 'phone'); assert.equal(phoneId, s.phone);
    assert.equal(p, '/flow/action'); assert.equal((await body()).action, 'approve');
    runs++; start.resolve(); await hold.promise;
    return [200, { run: runs }];
  });
  await toggle(true);
  const req = { id: rand(), method: 'POST', path: '/flow/action', body: { action: 'approve', id: 'j1', sha256: 'a'.repeat(64) } };
  const [msg] = packet(req);
  const running = direct(msg);
  await start.promise;
  const fallback = s.step(msg);
  await new Promise(setImmediate);
  hold.resolve();
  const first = unpack((await running)[0]);
  assert.deepEqual(first.body, { run: 1 });
  assert.deepEqual(unpack((await fallback)[0]), first);
  s.restart();
  await new Promise(setImmediate);
  assert.deepEqual(unpack((await s.step(packet(req)[0]))[0]), first);
  const other = { ...req, id: rand() };
  assert.equal(unpack((await s.step(packet(other)[0]))[0]).body.run, 2);
  assert.equal(unpack((await direct(packet(other)[0]))[0]).body.run, 2);
  assert.equal(unpack((await direct(packet({ ...other, body: { ...other.body, id: 'j2' } })[0]))[0]).body.code, 'id_conflict');
  assert.equal(runs, 2);
});

test('家里直连用安卓选路器接真实电脑和中继，丢掉首个批准回话或下载的第二个窗口，原样续传', async t => {
  for (const drop of ['request', 'next']) await t.test(drop, async t => {
    const approval = drop === 'request', id = rand(), value = approval ? '批准成功' : 'x'.repeat(PART * 4);
    let runs = 0, lost, maxReply = 0;
    const { s, toggle, post, lan, tail } = await directFixture(t, (p, m, q, read, source) => {
      assert.equal(source, 'phone');
      if (approval) assert.equal(read().action, 'approve');
      return [200, { run: ++runs, value }];
    });
    await toggle(true);
    const session = rand();
    const [hello] = await s.step({ op: 'hello', ui: 1, direct: 1, ref: session });
    // 原生边界只替换实际建连。电脑在断线前已处理完这一片，丢失的是整个加密回话。
    async function invoke(cmd, args) {
      if (cmd === 'phone_direct_clear') return;
      if (cmd === 'phone_direct_routes') {
        assert.equal(args.body, hello.direct.body);
        return [0, 1];
      }
      if (lost) throw Error('已离开局域网');
      const msg = relay.unseal(s.key, s.phone, 'p2d', args.data);
      const [status, text] = await post(args.data, { host: [lan, tail][args.slot] });
      assert.equal(status, 200);
      maxReply = Math.max(maxReply, text.length);
      if (msg.op === drop) { lost = msg; throw Error('回话途中断网'); }
      return text;
    }
    const ctx = { setTimeout, clearTimeout, document: {}, __TAURI__: { core: { invoke } },
      location: { hostname: 'tauri.localhost', protocol: 'http:', pathname: '/index.html' } };
    ctx.window = ctx.top = ctx;
    const js = fs.readFileSync(require.resolve('../../product/mobile/web/direct.js'), 'utf8');
    vm.runInNewContext(js.replace('__LOOP_DIRECT_BOOT__', rand() + rand()), ctx);
    const direct = ctx.LoopPhoneDirect({ phone: s.phone, session, rand, seal: s.seal, unseal: data => relay.unseal(s.key, s.phone, 'd2p', data) });
    t.after(() => direct.stop());
    await direct.start(hello.direct);
    const phone = s.shell.channel({ tiers: hello.tiers, async send(op, fields) {
      const items = await direct.send(op, fields) || await s.step({ op, ...fields });
      for (const item of items) phone.take(item);
    } });
    t.after(() => phone.stop());
    const reply = approval ? await phone.request('/flow/action', { requestId: id, method: 'POST',
      body: { action: 'approve', id: 'j1', sha256: 'a'.repeat(64) } }) : await phone.request('/flow/summary', { requestId: id });
    assert.equal(reply.value, value);
    assert.equal(reply.run, 1); assert.equal(runs, 1);
    const retry = s.sent.filter(m => ['request', 'next'].includes(m.op));
    assert.equal(retry.length, 1); assert.equal(retry[0].op, drop);
    assert.equal(retry[0].rid, lost.rid);
    assert.equal(retry[0].sha256, lost.sha256);
    if (approval) {
      assert.equal(unpack(lost).id, id);
      assert.equal(lost.data, retry[0].data);
    } else {
      assert.equal(retry[0].next, WINDOW);
      assert.ok(maxReply > 360000 && maxReply <= 1 << 20, '三个分片经一次加密后仍在原生回话上限内');
    }
  });
});

test('家里直连每次核对当前配对，长时间离线、列表不全、过期、吊销或密钥删除时都拒绝', async t => {
  for (const why of ['断网', '缺到期时间', '到期', '本机吊销', '云端吊销', '密钥已删', '身份失效', '重复记录', '列表损坏']) await t.test(why, async t => {
    let runs = 0;
    const { s, toggle, post } = await directFixture(t, () => [200, { run: ++runs }]);
    await toggle(true);
    const request = () => post(s.seal(packet({ id: rand(), path: '/flow/jobs', method: 'POST' })[0]));
    assert.equal((await request())[0], 200);
    if (why === '本机吊销') await s.desk.revoke(s.phone);
    if (why === '云端吊销') s.cloud.revoke(s.device, s.phone); // 还没等到下一轮 pull
    if (why === '密钥已删') fs.unlinkSync(path.join(s.dir, 'relay-keys.json'));
    if (why === '身份失效') s.intercept(() => new Response('{}', { status: 401 }));
    if (why === '断网') { s.advance(180000); s.intercept(() => new Response('{}', { status: 503 })); }
    if (why === '到期' || why === '缺到期时间')
      s.intercept(() => Response.json({ list: [{ id: s.phone, exp: why === '到期' ? s.time : undefined }] }));
    if (why === '重复记录') s.intercept(() => Response.json({ list: Array(2).fill({ id: s.phone, exp: s.time + 60000 }) }));
    if (why === '列表损坏') s.intercept(() => Response.json({ list: [{ id: [s.phone] }, { id: s.phone, exp: s.time + 60000 }] }));
    assert.deepEqual(await request(), [404, ''], why);
    assert.equal(runs, 1, why);
  });
});

test('家里直连等配对名单时关开关、切账号、吊销、删密钥或超时，迟到的有效名单也不能触发批准', async t => {
  for (const why of ['关开关', '切账号', '吊销', '删密钥', '超时']) await t.test(why, async t => {
    let runs = 0;
    const { s, toggle, post, servers } = await directFixture(t, () => [200, { run: ++runs }]);
    await toggle(true);
    const checking = deferred(), release = deferred();
    s.intercept((url, opts) => {
      if (url.pathname !== '/v1/relay/phones') return;
      checking.resolve(opts);
      return release.promise;
    });
    const [msg] = packet({ id: rand(), method: 'POST', path: '/flow/action', body: { action: 'approve', id: 'j1', sha256: 'a'.repeat(64) } });
    const pending = post(s.seal(msg));
    const check = await checking.promise;
    assert.equal(check.method, 'GET'); assert.equal(check.body, undefined);
    const list = s.cloud.phones(s.device);
    if (why === '关开关') {
      const closed = assert.rejects(pending, { code: 'ECONNRESET' });
      await toggle(false); assert.equal(servers.size, 0);
      await closed;
    }
    if (why === '切账号') s.desk.accountChanged();
    if (why === '吊销') await s.desk.revoke(s.phone);
    if (why === '删密钥') fs.unlinkSync(path.join(s.dir, 'relay-keys.json'));
    if (why === '超时') s.advance(2001);
    release.resolve(Response.json({ list }));
    if (why !== '关开关') assert.deepEqual(await pending, [404, '']);
    else await new Promise(setImmediate);
    assert.equal(runs, 0);
  });
});

test('本机吊销立即中断已分发的直连操作，迟到的回话不能发回手机或重建记录', async t => {
  const entered = deferred(), finish = deferred();
  const { s, toggle, post } = await directFixture(t, async (_p, _m, _q, _b, _source, _, { signal }) => {
    entered.resolve(signal);
    await finish.promise;
    return [200, { result: '不再可读' }];
  });
  await toggle(true);
  const [msg] = packet({ id: rand(), path: '/flow/jobs', method: 'POST' });
  const pending = post(s.seal(msg));
  const signal = await entered.promise;
  await s.desk.revoke(s.phone);
  assert.equal(signal.aborted, true);
  finish.resolve();
  assert.deepEqual(await pending, [404, '']);
  assert.deepEqual(await post(s.seal(msg)), [404, '']);
  assert.ok(!fs.readdirSync(s.dir).some(file => file.startsWith('relay-' + s.phone + '-')));
});

test('家里直连不能趁凭据到期前把多项操作排进同一个包，到期后的批准不得分发', async t => {
  const paths = [];
  const { s, toggle, post } = await directFixture(t, async p => {
    paths.push(p);
    s.advance(2000);
    return [200, {}];
  });
  await toggle(true);
  s.intercept(() => Response.json({ list: [{ id: s.phone, exp: s.time + 1000 }] }));
  const input = Buffer.from(JSON.stringify([{ id: rand(), method: 'GET', path: '/flow/summary' },
    { id: rand(), method: 'POST', path: '/flow/action', body: { action: 'approve', id: 'j1', sha256: 'a'.repeat(64) } }]));
  assert.deepEqual(await post(s.seal({ op: 'request', rid: rand(), part: 0, size: input.length,
    sha256: digest(input), data: input.toString('base64') })), [404, '']);
  assert.deepEqual(paths, ['/flow/summary']);
});

test('家里直连同一批的前一项还在等待时，云端已吊销或无法复核，下一项不能沿用旧名单批准', async t => {
  for (const reason of ['云端吊销', '云端不可达']) await t.test(reason, async t => {
    const paths = [], ready = deferred(), release = deferred();
    const { s, toggle, post } = await directFixture(t, async p => {
      paths.push(p);
      ready.resolve();
      await release.promise;
      return [200, {}];
    });
    await toggle(true);
    const input = Buffer.from(JSON.stringify([{ id: rand(), method: 'GET', path: '/flow/summary' },
      { id: rand(), method: 'POST', path: '/flow/action', body: { action: 'approve', id: 'j1', sha256: 'a'.repeat(64) } }]));
    const result = post(s.seal({ op: 'request', rid: rand(), part: 0, size: input.length,
      sha256: digest(input), data: input.toString('base64') }));
    await ready.promise;
    if (reason === '云端吊销') s.cloud.revoke(s.device, s.phone);
    else s.intercept(() => new Response('{}', { status: 503 }));
    release.resolve();
    assert.deepEqual(await result, [404, '']);
    assert.deepEqual(paths, ['/flow/summary']);
  });
});

test('家里直连的本地密钥已删除，再给其他手机配对也不会把旧密钥写回去', async t => {
  const { s, toggle, post } = await directFixture(t, () => [200, {}]);
  await toggle(true);
  const file = path.join(s.dir, 'relay-keys.json');
  fs.unlinkSync(file);
  const { pairId } = await s.desk.pair();
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.ok(saved.pending[pairId]);
  assert.equal(saved.phones[s.phone], undefined);
  assert.equal(s.desk.isPaired(s.phone), false);
  assert.deepEqual(await post(s.seal({ op: 'ping' })), [404, '']);
});

test('家里直连失败到回落中继之间删掉本机密钥，重传不能凭内存里的旧配对继续批准', async t => {
  let runs = 0;
  const { s, toggle, post } = await directFixture(t, () => [200, { run: ++runs }]);
  await toggle(true);
  await s.step({ op: 'hello', ui: 1, direct: 1, ref: rand() });
  const [msg] = packet({ id: rand(), method: 'POST', path: '/flow/action', body: { action: 'approve', id: 'j1', sha256: 'b'.repeat(64) } });
  s.intercept(url => url.pathname === '/v1/relay/phones' ? new Response('{}', { status: 503 }) : null);
  assert.deepEqual(await post(s.seal(msg)), [404, '']);
  fs.unlinkSync(path.join(s.dir, 'relay-keys.json'));
  assert.deepEqual(await s.step(msg), []);
  assert.equal(s.desk.isPaired(s.phone), false);
  assert.equal(runs, 0);
});

test('家里直连按手机隔离密钥、随机数和回执，吊销其中一部不会影响另一部', async t => {
  const owners = [];
  const { s, toggle, post } = await directFixture(t, (_p, _m, _q, _read, _source, _node, { phoneId }) => {
    owners.push(phoneId);
    return [200, { phoneId }];
  });
  const other = await anotherPhone(s);
  await toggle(true);
  const [msg] = packet({ id: rand(), method: 'POST', path: '/flow/jobs', body: { title: '同一编号' } });
  const clear = { ...msg, t: s.time, n: rand() };
  const send = (phone, key, body) => post(relay.seal(key, phone, 'p2d', body), { phone });
  assert.deepEqual(await send(other.id, s.key, clear), [404, '']);
  for (const [phone, key] of [[s.phone, s.key], [other.id, other.key]]) {
    const [status, reply] = await send(phone, key, clear);
    assert.equal(status, 200);
    assert.equal(unpack(relay.unseal(key, phone, 'd2p', reply).items[0]).body.phoneId, phone);
  }
  await s.desk.revoke(s.phone);
  const again = { ...clear, n: rand() };
  assert.deepEqual(await send(s.phone, s.key, again), [404, '']);
  assert.equal((await send(other.id, other.key, again))[0], 200);
  assert.deepEqual(owners, [s.phone, other.id]);
});

test('家里直连不能向本机已删除密钥的手机下发地址，配对文件损坏时重启也拒绝直连', async t => {
  const { s, toggle, post } = await directFixture(t, () => [200, {}]);
  await toggle(true);
  const file = path.join(s.dir, 'relay-keys.json');
  const session = rand();
  const [hello] = await s.step({ op: 'hello', ui: 1, direct: 1, ref: session });
  assert.ok(hello.direct);
  fs.writeFileSync(file, '{"phones":{}}');
  assert.deepEqual(await s.step({ op: 'routes', session, ref: rand(), serial: 1 }), []);
  assert.equal(s.desk.isPaired(s.phone), false);
  fs.writeFileSync(file, '{"phones":null}');
  s.restart();
  await new Promise(setImmediate);
  assert.deepEqual(await post(s.seal({ op: 'ping' })), [404, '']);
});

test('重启只截掉残缺尾行，完整的随机数、回执和未完成的占号仍有效', async t => {
  let runs = 0;
  const s = await setup(t, () => [201, { runs: ++runs }]);
  const req = { id: rand(), path: '/flow/jobs', method: 'POST', body: { title: '完整记录' } };
  const msg = s.seal(packet(req)[0]);
  await s.raw(msg);
  const original = unpack((await s.poll())[0]);
  const logs = ['seen', 'receipts'].map(k => path.join(s.dir, 'relay-' + s.phone + '-' + k + '.log'));
  const intact = logs.map(f => fs.readFileSync(f, 'utf8'));
  for (const file of logs) fs.appendFileSync(file, '半条写入');
  s.restart();
  await s.raw(msg);
  assert.deepEqual(await s.poll(), []);
  assert.deepEqual(logs.map(f => fs.readFileSync(f, 'utf8')), intact);
  assert.deepEqual(unpack((await s.step(packet(req)[0]))[0]), original);
  fs.truncateSync(logs[1], intact[1].length - 5);
  s.restart();
  assert.equal(unpack((await s.step(packet(req)[0]))[0]).body.code, 'uncertain');
  assert.equal(runs, 1);
  assert.equal(fs.readFileSync(logs[1], 'utf8'), intact[1].split('\n')[0] + '\n');
});

test('完整回执的密文损坏时保留占号，提示重新配对，不执行第二次', async t => {
  let runs = 0;
  const s = await setup(t, () => [201, { runs: ++runs }]);
  const req = { id: rand(), path: '/flow/jobs', method: 'POST' };
  assert.equal(unpack((await s.step(packet(req)[0]))[0]).body.runs, 1);
  const file = path.join(s.dir, 'relay-' + s.phone + '-receipts.log');
  const original = fs.readFileSync(file, 'utf8');
  const at = original.lastIndexOf(' ') + 1;
  const damaged = original.slice(0, at) + (original[at] === 'A' ? 'B' : 'A') + original.slice(at + 1);
  fs.writeFileSync(file, damaged);
  s.restart();
  const [reply] = await s.step(packet(req)[0]);
  assert.equal(reply.code, 'pair_required');
  assert.equal(reply.message, '请在电脑上重新配对');
  assert.equal(runs, 1);
  assert.equal(fs.readFileSync(file, 'utf8'), damaged);
});

async function anotherPhone(s) {
  const [id, code, secret] = new URL((await s.desk.pair()).url).hash.slice(1).split('.');
  const { token } = s.cloud.claim(id, code, '另一部手机', 'test');
  const key = Buffer.from(secret, 'base64url');
  await s.desk.phones();
  let seq = 0;
  const send = m => { s.advance(400); s.cloud.send(token, relay.seal(key, id, 'p2d', { t: s.time, n: rand(), ...m })); };
  async function feed() {
    s.advance(400);
    const r = await s.cloud.feed(token, seq, s.cloud.epoch, '0');
    seq = r.seq;
    return r.items.map(i => relay.unseal(key, id, 'd2p', i.data));
  }
  send({ op: 'hello', ui: 1, ref: rand() });
  await s.desk.pullOnce('0');
  assert.equal((await feed())[0].k, 'welcome');
  return { id, key, send, feed };
}

test('同一批里一部手机记录损坏、占用或追加失败，只回它重新配对，另一部照常收发', async t => {
  const titles = [];
  const s = await setup(t, async (_p, _m, _q, read) => {
    const { title } = await read(); titles.push(title); return [201, { title }];
  });
  const { send, feed } = await anotherPhone(s);
  const platform = require('../platform/index.js');
  const ask = title => packet({ id: rand(), path: '/flow/jobs', method: 'POST', body: { title } })[0];
  const file = path.join(s.dir, 'relay-' + s.phone + '-seen.log');
  fs.appendFileSync(file, '残缺的尾行');
  s.restart();
  s.enqueue(ask('尾行修复后')); send(ask('另一部也收到'));
  await s.desk.pullOnce('0');
  assert.equal(unpack((await s.poll())[0]).body.title, '尾行修复后');
  assert.equal(unpack((await feed())[0]).body.title, '另一部也收到');
  for (const failure of ['open', 'seen', 'receipts', 'corrupt']) {
    if (failure === 'corrupt') fs.appendFileSync(file, '中间整行损坏\n');
    s.restart({ platform: { ...platform,
      openNoFollow(f, flags) {
        if (failure === 'open' && f === file) throw Error('EBUSY 私密路径');
        return platform.openNoFollow(f, flags);
      },
      privateAppendFd(f) {
        if (f.endsWith(s.phone + '-' + failure + '.log')) throw Error('ENOSPC 私密路径');
        return platform.privateAppendFd(f);
      },
    } });
    const bad = ask('不能执行');
    s.enqueue(bad); send(ask(failure));
    await s.desk.pullOnce('0');
    const [reply] = await s.poll();
    assert.equal(reply.rid, bad.rid);
    assert.equal(reply.k, 'failed');
    assert.equal(reply.code, 'pair_required');
    assert.equal(reply.message, '请在电脑上重新配对');
    assert.ok(!JSON.stringify(reply).includes('私密路径'));
    assert.equal(unpack((await feed())[0]).body.title, failure);
    assert.equal(s.desk.status().error, '');
  }
  assert.deepEqual(titles, ['尾行修复后', '另一部也收到', 'open', 'seen', 'receipts', 'corrupt']);
});

test('自动收发时一部手机已经执行却写不下回执，同批另一部仍有结果，重开也不重复执行', async t => {
  let runs = 0, appends = 0;
  const s = await setup(t, () => [201, { n: ++runs }]);
  const other = await anotherPhone(s);
  const platform = require('../platform/index.js');
  s.intercept(url => url.pathname.endsWith('/pull') && !url.search ? new Promise(() => {}) : null);
  s.restart({ autoRun: true, platform: { ...platform, privateAppendFd(f) {
    if (f.endsWith(s.phone + '-receipts.log') && ++appends === 2) throw Error('ENOSPC');
    return platform.privateAppendFd(f);
  } } });
  const req = { id: rand(), path: '/flow/jobs', method: 'POST' };
  const bad = packet(req)[0], good = packet(req)[0];
  s.enqueue(bad); other.send(good);
  await s.desk.pullOnce('0');
  await new Promise(setImmediate);
  const [err] = await s.poll();
  assert.equal(err.rid, bad.rid);
  assert.equal(err.message, '请在电脑上重新配对');
  assert.equal(unpack((await other.feed())[0]).status, 201);
  assert.equal(s.desk.status().error, '');
  s.restart();
  assert.equal(unpack((await s.step(bad))[0]).body.code, 'uncertain');
  assert.equal(runs, 2);
});

test('电脑给回执记时间，加载时只清七天前的记录，旧格式先补时间再参与清理', async t => {
  let runs = 0;
  const s = await setup(t, () => [201, { runs: ++runs }]);
  const make = () => ({ id: rand(), path: '/flow/jobs', method: 'POST', body: { title: '重发也要同一份' } });
  const submit = async req => unpack((await s.step(packet(req)[0]))[0]).body.runs;
  const file = path.join(s.dir, 'relay-' + s.phone + '-receipts.log');
  const first = make(), second = make();
  assert.equal(await submit(first), 1);
  const original = fs.readFileSync(file, 'utf8');
  assert.match(original, /^\d{13} /);
  fs.writeFileSync(file, original.replace(/^\d+ /gm, '')); // 升级前的占号和结果没有日期
  s.restart();
  assert.equal(await submit(first), 1);
  assert.match(fs.readFileSync(file, 'utf8'), /^\d{13} /);
  s.advance(6 * 864e5);
  s.restart();
  assert.equal(await submit(first), 1);
  assert.equal(await submit(second), 2);
  s.advance(2 * 864e5);
  s.restart();
  assert.equal(await submit(second), 2);
  const pruned = fs.readFileSync(file, 'utf8');
  assert.ok(!pruned.includes(first.id) && pruned.includes(second.id));
  assert.equal(runs, 2);
});

test('自动收发时每部手机最多两批在执行，新编号、重握手、分片过期都不能抢名额，完成后能再进', async t => {
  const started = [], finish = [];
  const s = await setup(t, async (_p, _m, _q, read) => {
    const { title } = await read();
    started.push(title);
    await new Promise(resolve => finish.push(resolve));
    return [200, { title }];
  });
  // 只停住常驻的长轮询，手动触发的 pullOnce('0') 仍走 autoRun 的并行处理分支。
  s.intercept(url => url.pathname.endsWith('/pull') && !url.search ? new Promise(() => {}) : null);
  s.restart({ autoRun: true });
  const [a, b, c] = ['一', '二', '三'].map(title => packet({ id: rand(), method: 'POST', path: '/flow/jobs', body: { title } })[0]);
  s.enqueue(a); s.enqueue(b); s.enqueue(c);
  await s.desk.pullOnce('0');
  assert.deepEqual(started, ['一', '二']);
  assert.deepEqual(await s.poll(), [{ k: 'working', rid: c.rid }]);
  assert.deepEqual(await s.step(a), [{ k: 'working', rid: a.rid }]);
  s.advance(181000);
  await s.step({ op: 'hello', ui: 1, ref: rand() });
  assert.deepEqual(await s.step(c), [{ k: 'working', rid: c.rid }]);
  assert.deepEqual(started, ['一', '二']);
  finish.shift()(); await new Promise(setImmediate);
  assert.deepEqual(await s.step(c), []);
  assert.deepEqual(started, ['一', '二', '三']);
  for (const done of finish) done();
  await new Promise(setImmediate);
  assert.equal(unpack((await s.poll())[0]).body.title, '三');
});

test('电脑拉取与推送共用 429 退避，按 retryAfter 加随机余量，留住密文应答', async t => {
  const s = await setup(t, () => [200, { ok: true }]);
  const waits = [];
  s.restart({ wait: async ms => { waits.push(ms); s.advance(ms); } });
  let fail = 'push';
  s.intercept(url => {
    if (fail && url.pathname.endsWith('/' + fail)) {
      fail = '';
      return new Response(JSON.stringify({ retryAfter: 5 }), { status: 429 });
    }
  });
  const m = packet({ id: rand(), method: 'GET', path: '/flow/summary' })[0];
  assert.deepEqual(await s.step(m), []);
  fail = 'pull';
  await assert.rejects(s.desk.pullOnce('0'), { status: 429 });
  await s.desk.flush();
  assert.equal(waits.length, 2);
  assert.ok(waits[0] >= 4700 && waits[0] < 4950, '手机读空队列时已走过 400ms');
  assert.ok(waits[1] >= 5100 && waits[1] < 5350);
  const [reply] = await s.poll();
  assert.equal(reply.rid, m.rid);
  assert.deepEqual(unpack(reply).body, { ok: true });
});

test('在线新界面不靠心跳，电脑待办变化只送加密提醒，关闭系统通知也能收到，没变不重复', async t => {
  const s = await setup(t, () => [200, {}]);
  const ids = [];
  s.restart({ waiting: () => ids });
  await s.desk.pullOnce('0');
  assert.deepEqual(await s.poll(), []);
  const sent = s.sent.length, at = s.time;
  ids.push('不应出现在云端的编号');
  s.advance(2000);
  await s.desk.flush();
  assert.deepEqual(await s.poll(), [{ k: 'changed' }]);
  assert.ok(s.time - at <= 3000);
  await s.desk.flush();
  assert.deepEqual(await s.poll(), []);
  assert.equal(s.sent.length, sent);
  assert.doesNotMatch(s.history.join(''), /不应出现在云端的编号|"changed"/);
});

test('电脑用工作流的实际待办唤醒手机，进度文字不触发，读不到待办也不能挡住应答', async t => {
  const s = await setup(t, () => [200, { ok: true }]);
  let waiting, broken = false;
  // 用这台电脑的真实任务状态，替换云端连接和时钟。
  t.mock.method(require.cache[require.resolve('../phone-relay.js')], 'exports', options => {
    waiting = options.waiting;
    return relay(options);
  });
  const flow = require('../flow.js')({ HOME: s.dir, CONF_DIR: s.dir, localControl: true, edition: 'loop' }, { noTimers: true });
  const job = { id: 'jPrivate', title: '本机私有任务', status: 'running' };
  flow._t.jobs().push(job);
  assert.equal(typeof waiting, 'function');
  s.restart({ waiting() { if (broken) throw Error('暂时取不到'); return waiting(); } });
  await s.desk.pullOnce('0');
  const check = async (patch, change) => {
    Object.assign(job, patch);
    const at = s.time;
    s.advance(2000);
    await s.desk.flush();
    assert.deepEqual(await s.poll(), change ? [{ k: 'changed' }] : [], JSON.stringify(patch));
    assert.ok(s.time - at <= 3000);
  };
  await check({ upd: s.time, title: '进度更新' }, false);
  await check({ status: 'awaiting' }, true);
  await check({ upd: s.time }, false);
  await check({ status: 'running' }, true);
  await check({ status: 'failed' }, true);
  await check({ ack: true }, true);
  await check({ shots: [], concat: { open: true } }, true);
  await check({ concat: { open: false } }, true);
  assert.doesNotMatch(s.history.join(''), /jPrivate|本机私有任务|进度更新/);
  broken = true;
  const req = packet({ id: rand(), method: 'GET', path: '/flow/summary' })[0];
  const [reply] = await s.step(req);
  assert.equal(reply?.rid, req.rid);
  assert.deepEqual(unpack(reply).body, { ok: true });
});

test('云端 503 和 429 时留住已执行的应答，下一轮再发，成功后不再发，吊销不会重发', async t => {
  let runs = 0, attempts = 0;
  const s = await setup(t, () => [201, { runs: ++runs }]);
  const fail = [503, 429];
  s.intercept(url => {
    if (url.pathname.endsWith('/push')) {
      attempts++;
      if (fail.length) return new Response('稍后再试', { status: fail.shift() });
    }
  });
  const ask = () => packet({ id: rand(), method: 'POST', path: '/flow/jobs' })[0];
  const first = ask();
  assert.deepEqual(await s.step(first), []);
  assert.equal(attempts, 1);
  await s.desk.flush();
  assert.equal(attempts, 2); assert.deepEqual(await s.poll(), []);
  await s.desk.flush();
  const [m] = await s.poll();
  assert.equal(m.rid, first.rid); assert.equal(unpack(m).body.runs, 1);
  await s.desk.flush();
  assert.equal(attempts, 3);
  assert.equal(runs, 1);
  fail.push(503);
  await s.step(ask());
  await s.desk.revoke(s.phone);
  await s.desk.flush();
  assert.equal(attempts, 4);
});

test('同一轮分两次推送，后一次限流只重发未确认的那部分', async t => {
  let calls = 0;
  const s = await setup(t, () => [200, { text: 'x'.repeat(PART * 4) }]);
  const other = await anotherPhone(s);
  const sent = [];
  s.intercept((url, opts) => {
    if (!url.pathname.endsWith('/push')) return;
    sent.push(JSON.parse(opts.body).items.map(it => it.phone));
    if (++calls === 2) return new Response('', { status: 429 });
  });
  const request = () => packet({ id: rand(), path: '/flow/summary', method: 'GET' })[0];
  s.enqueue(request()); other.send(request());
  await s.desk.pullOnce('0');
  assert.deepEqual((await s.poll()).map(x => x.part), [0, 1, 2]);
  assert.deepEqual(await other.feed(), []);
  await s.desk.flush();
  assert.deepEqual((await other.feed()).map(x => x.part), [0, 1, 2]);
  assert.deepEqual(await s.poll(), []);
  assert.deepEqual(sent, [s.phone, other.id, other.id].map(id => Array(WINDOW).fill(id)));
});

test('电脑限制云端实际回复为 2 MiB，过大就停止读取，401 和切换账号都会断开在途请求', async t => {
  let signal, finish;
  const s = await setup(t, async (_p, _m, _q, _read, _src, _node, req) => {
    signal = req.signal;
    await new Promise(r => { finish = r; });
    return [200, {}];
  });
  let cancelled = false;
  s.intercept(() => new Response(new ReadableStream({
    pull(c) { c.enqueue(Buffer.alloc(512 * 1024)); },
    cancel() { cancelled = true; },
  }), { headers: { 'content-length': '20' } }));
  await assert.rejects(s.desk.pullOnce('0'), /大小限制/);
  assert.ok(cancelled);
  s.intercept(null);
  for (const reason of ['account', '401']) {
    const waiting = s.raw(s.seal(packet({ id: rand(), method: 'GET', path: '/flow/status' })[0]));
    await new Promise(setImmediate);
    assert.equal(signal.aborted, false);
    if (reason === 'account') s.desk.accountChanged();
    else {
      s.intercept(() => new Response('已失效', { status: 401 }));
      await assert.rejects(s.desk.phones(), { status: 401 });
    }
    assert.equal(signal.aborted, true);
    finish(); await waiting;
    assert.deepEqual(await s.poll(), []);
  }
});

test('同一轮轮询中重复确认、局部补发只占一个下行窗口，不挤掉缺失片', async t => {
  const s = await setup(t, async () => [200, { data: 'x'.repeat(PART * 8) }]);
  const [req] = packet({ id: rand(), method: 'GET', path: '/flow/job' });
  const [first] = await s.step(req);
  assert.equal(first.part, 0);
  for (const next of [1, 1, 1, 1]) s.enqueue({ op: 'next', rid: req.rid, sha256: first.sha256, next });
  await s.desk.pullOnce('0');
  const parts = await s.poll();
  assert.deepEqual(parts.map(x => x.part), [1, 2, 3]);
});

test('电脑登录失效会结束正处理的请求，迟到的结果不再发送', async t => {
  let start, finish;
  const entered = new Promise(r => { start = r; }), held = new Promise(r => { finish = r; });
  const s = await setup(t, async (_p, _m, _q, _b, _source, _, { signal }) => {
    start(signal); await held;
    return [200, { result: '这份回复不能再发' }];
  });
  const [req] = packet({ id: rand(), method: 'POST', path: '/flow/jobs', body: { prompt: '处理' } });
  const running = s.raw(s.seal(req));
  const signal = await entered;
  s.endLogin();
  await assert.rejects(s.desk.pullOnce('0'), { status: 401 });
  assert.equal(signal.aborted, true);
  assert.equal(s.desk.status().connected, false);
  finish(); await running;
  assert.deepEqual(await s.poll(), []);
});

test('方法、参数、编码和二进制格式都先核对，额外的权限字段和异常输入进不了本机', async t => {
  let runs = 0;
  const s = await setup(t, () => { runs++; return [200, {}]; });
  for (const bad of [{ path: '/flow/missing' }, { path: '/flow/window-action' }, { path: '/flow/jobs?mode=auto' },
    { method: 'PUT' }, { mode: 'auto' }, { encoding: 'text' }, { headers: { authorization: 'console' } },
    { encoding: 'base64', body: {} }, { query: {} }, { headers: { range: ['bytes=0-8'] } }]) {
    const [req] = packet({ id: rand(), method: 'POST', path: '/flow/jobs', ...bad });
    const answer = unpack((await s.step(req))[0]);
    assert.equal(answer.body.code, 'pc_only');
  }
  const [req] = packet({ id: rand(), method: 'POST', path: '/flow/jobs', encoding: 'base64', body: 'abc!!' });
  assert.equal(unpack((await s.step(req))[0]).body.code, 'integrity');
  assert.equal(runs, 0);
});

test('第一份还没处理完时重发同一个编号只进一次，换传输编号、重排对象字段不影响回执', async t => {
  let runs = 0, start, finish;
  const entered = new Promise(r => { start = r; }), held = new Promise(r => { finish = r; });
  const s = await setup(t, async () => {
    runs++; start(); await held;
    return [201, { job: '结果只有这一份' }];
  });
  const req = { id: rand(), method: 'POST', path: '/flow/jobs', body: { prompt: '继续', node: 'demo' } };
  const [first] = packet(req);
  const running = s.raw(s.seal(first));
  await entered;
  assert.equal((await s.step(first))[0].k, 'working');
  const [other] = packet({ ...req, body: { node: 'demo', prompt: '继续' } });
  const again = s.raw(s.seal(other));
  await new Promise(setImmediate);
  assert.equal(runs, 1);
  finish();
  await Promise.all([running, again]);
  const result = await s.poll();
  assert.equal(result.length, 1);
  assert.equal(result[0].rid, other.rid);
  assert.deepEqual(unpack(result[0]), { id: req.id, status: 201, body: { job: '结果只有这一份' } });
  assert.equal(runs, 1);
});

test('占号后电脑意外重启，不确定的操作不会重做，重启后吊销也会清理历史记录', async t => {
  let runs = 0, start, finish;
  const entered = new Promise(r => { start = r; }), held = new Promise(r => { finish = r; });
  const s = await setup(t, async () => {
    runs++; start(); await held;
    return [200, {}];
  });
  const req = { id: rand(), method: 'POST', path: '/flow/jobs', body: { prompt: '执行一次' } };
  const running = s.raw(s.seal(packet(req)[0]));
  await entered;
  s.restart();
  finish(); await running;
  const [m] = await s.step(packet(req)[0]);
  assert.equal(unpack(m).body.code, 'uncertain');
  assert.equal(runs, 1);
  s.restart();
  assert.ok(fs.readdirSync(s.dir).some(f => f.endsWith('.log')));
  await s.desk.revoke(s.phone);
  assert.ok(!fs.readdirSync(s.dir).some(f => f.endsWith('.log')));
});

test('4c 的按钮回执也能在电脑重启后去重，旧页握手仍可切回看板', async t => {
  let runs = 0;
  const s = await setup(t, async (p, method, q, read, source) => {
    assert.equal(source, 'relay');
    if (method === 'GET') return [200, p === '/flow/summary' ? { items: [{ id: 'j1' }] } : { active: false }];
    runs++;
    assert.equal((await read()).action, 'cancel');
    return [200, { id: 'j1', status: 'cancelled' }];
  });
  const op = { op: 'cancel', ref: 'old-button', id: 'j1' };
  assert.ok((await s.step({ op: 'hello' })).some(m => m.k === 'snap'));
  const first = (await s.step(op)).find(m => m.k === 'reply');
  assert.ok(first.ok);
  s.restart();
  assert.deepEqual((await s.step(op)).find(m => m.k === 'reply'), first);
  assert.equal(runs, 1);
});

test('旧长轮询返回晚了不会误删刚配好的手机，云端已吊销的旧手机仍立即断开', async t => {
  const s = await setup(t, () => [200, {}]);
  let release, start;
  const entered = new Promise(r => { start = r; }), held = new Promise(r => { release = r; });
  s.pausePull(() => { start(); return held; });
  const running = s.desk.pullOnce('0');
  await entered;
  const { url } = await s.desk.pair();
  const [id, code] = new URL(url).hash.slice(1).split('.');
  s.cloud.claim(id, code, 'new', 'test');
  await s.desk.phones();
  release(); await running;
  assert.equal(s.desk.status().paired, 2);
  s.cloud.revoke(s.device, s.phone);
  await s.desk.pullOnce('0');
  assert.deepEqual(Object.keys(s.desk._keys().phones), [id]);
});

async function pairedWindow(t, { app = true } = {}) {
  let flow, code;
  const s = await setup(t, (...args) => flow.handle(...args), id => code.revokePhone(id), { app });
  const home = s.dir, dir = path.join(home, 'control'), root = path.join(home, 'media');
  fs.mkdirSync(dir); fs.mkdirSync(root);
  const projects = [{ id: 'mine', label: '视频', path: root, trusted: true }, { id: 'other', label: '其他', path: path.join(home, 'other') }];
  require('../platform/index.js').privateWrite(path.join(dir, 'node.json'), JSON.stringify({ projects }));
  const options = { HOME: home, CONF_DIR: dir, localControl: true, edition: 'loop' };
  // local-pc 是逐单批准的节点：电脑上的 Code 请求要带窗口签名，同本机窗口转发时一样。
  const { codeWindow, windowSigner } = require('../../local/window-sign.js');
  const signer = windowSigner(dir), signed = b => ({ ...b, windowProof: signer.sign(require('../window-proof.js').codeAction('code-request', '/flow/code/session', b)) });
  flow = require('../flow.js')({ ...options, phoneSession: () => code }, { noTimers: true });
  code = require('../code-session.js')({ ...options, nodes: flow.nodes, codeWindow: codeWindow(dir), isPhonePaired: id => s.desk.isPaired(id),
    isPhoneApp: id => s.desk.isApp(id), onPhoneChange: except => s.desk.changed(except),
    cliCaps: { codex: { appServer: true } } });
  flow.setCodeNeeds(code.pendingApprovals);
  t.after(() => code.close());
  await flow.nodes.register({ action: 'add', name: 'local-pc' });
  await flow.nodes.handle('local-pc', '/node/hello', { v: 1, node: 'local-pc', requiresApproval: true,
    concurrency: 2, platform: process.platform, version: 'test', executors: [{ id: 'codex' }], codeSession: true, projects });
  const phone = s.connect();
  const h = require('./helpers/loop-window.js').fixture({ LoopPhone: phone, fetch() { assert.fail('不能直连'); } });
  h.part('app.js', 'async function api(', '// 页面轮询');
  return { s, home, dir, root, flow, code, phone, h, signed };
}

test('手机 Code 列表和新建都取本机登记与在线节点允许的交集，点新建时重查授权', async t => {
  const { root, dir, phone, flow } = await pairedWindow(t);
  const project = { id: 'mine', label: '视频', path: root, trusted: true };
  const register = executors => require('../platform/index.js').privateWrite(path.join(dir, 'node.json'),
    JSON.stringify({ projects: [{ ...project, executors }] }));
  register(['codex', 'agy']);
  await flow.nodes.handle('local-pc', '/node/hello', { v: 1, node: 'local-pc', requiresApproval: true,
    concurrency: 2, platform: process.platform, version: 'test', executors: [{ id: 'codex' }], codeSession: true,
    projects: [{ ...project, allowedExecutors: ['claude', 'codex'] }] });
  const dirs = async () => (await phone.request('/flow/code/sessions')).phoneDirs;
  const create = executor => phone.request('/flow/code/session',
    { method: 'POST', body: { action: 'create', cwd: root, executor } });
  assert.deepEqual(await dirs(), [{ dir: root, name: path.basename(root), executors: ['codex'] }]);
  for (const executor of ['claude', 'agy']) await assert.rejects(create(executor), error => {
    assert.equal(error.code, 'pc_only');
    assert.deepEqual(error.data.usable, ['codex']);
    return true;
  });
  register(['agy']);
  await assert.rejects(create('codex'), { code: 'pc_only' });
  assert.deepEqual(await dirs(), []);
  register(['codex']);
  assert.equal((await create('codex')).executor, 'codex');
});

test('手机 Code 发送经加密通道分段计时，一条消息一行，电脑发送不记，内容和标识不入日志', async t => {
  const { s, code, phone, signed } = await pairedWindow(t);
  const log = t.mock.method(console, 'error', () => {});
  const p = '/flow/code/session';
  const [, session] = await code.handle(p, 'POST', new URLSearchParams(), () => signed({
    action: 'create', env: 'node:local-pc', project: 'mine', executor: 'codex',
  }), 'console');
  const body = { action: 'send', id: session.id, text: '注意保密\n不能记录', messageKey: rand() };
  assert.ok((await phone.request(p, { method: 'POST', body })).running);
  assert.equal(log.mock.callCount(), 1);
  const [line] = log.mock.calls[0].arguments;
  assert.match(line, /^\[phone-send\](?: [\u4e00-\u9fff]+=\d+ms)+ 合计=\d+ms$/);
  assert.match(line, /解密验重.*解包排队.*登记请求.*通道校验.*核对会话参数.*读取会话.*准备节点任务.*记下消息.*保存会话.*通知节点.*保存回执/);
  for (const text of [session.id, body.messageKey, '保密', '不能记录', s.phone, 'mine', 'codex']) assert.ok(!line.includes(text));
  assert.equal((await code.handle(p, 'POST', new URLSearchParams(), () => signed({ ...body, messageKey: rand() }), 'console'))[0], 200);
  assert.equal(log.mock.callCount(), 1);
});

test('手机 Code 分片发送从第一片收下开始计时，不把等分片的时间算给本机处理', async t => {
  const s = await setup(t, () => [200, { running: true }]);
  const log = t.mock.method(console, 'error', () => {});
  t.mock.method(performance, 'now', () => s.time);
  const chunks = packet({ id: rand(), method: 'POST', path: '/flow/code/session',
    body: { action: 'send', text: '分片'.repeat(PART / 6) } });
  assert.equal(chunks.length, 2);
  assert.equal((await s.step(chunks[0]))[0].k, 'ack');
  assert.equal(log.mock.callCount(), 0);
  s.advance(200); // 加上收到确认和发出下一片各 400 毫秒，分片间隔正好一秒
  assert.equal((await s.step(chunks[1]))[0].k, 'response');
  assert.equal(log.mock.callCount(), 1);
  const [line] = log.mock.calls[0].arguments;
  const times = /解密验重=\d+ms 收齐分片=(\d+)ms 解包排队=.* 合计=(\d+)ms$/.exec(line);
  assert.ok(times && +times[1] === 1000 && +times[2] === 1000, line);
  assert.ok(!line.includes('分片分片'));
});

test('一部手机发起执行时，另一部看着空闲会话的手机也会收到加密提示，发送方不重复补读', async t => {
  const { s, code, phone, signed } = await pairedWindow(t);
  const [id, pairCode, key] = new URL((await s.desk.pair()).url).hash.slice(1).split('.');
  const { token } = s.cloud.claim(id, pairCode, 'test2', 'test2');
  await s.desk.phones();
  const secret = Buffer.from(key, 'base64url');
  s.cloud.send(token, relay.seal(secret, id, 'p2d', { n: rand(), t: s.time, op: 'hello', ui: 1, ref: rand() }));
  await s.desk.pullOnce('0');
  const joined = await s.cloud.feed(token, 0, s.cloud.epoch, '0');
  assert.equal(relay.unseal(secret, id, 'd2p', joined.items[0].data).k, 'welcome');
  const path = '/flow/code/session';
  const [, session] = await code.handle(path, 'POST', new URLSearchParams(), () => signed({
    action: 'create', env: 'node:local-pc', project: 'mine', executor: 'codex',
  }), 'console');
  const before = s.time;
  const sent = await phone.request(path, { method: 'POST', body: {
    action: 'send', id: session.id, text: '测试手机之间的通知', messageKey: rand(),
  } });
  assert.equal(sent.running, true);
  await s.desk.flush();
  const result = await s.cloud.feed(token, joined.seq, s.cloud.epoch, '0');
  assert.deepEqual(result.items.map(m => relay.unseal(secret, id, 'd2p', m.data)), [{ k: 'changed' }]);
  assert.ok(s.time - before < 3000);
  assert.equal(s.received.some(m => m.k === 'changed'), false);
  assert.doesNotMatch(s.history.join(''), /测试手机之间的通知|"changed"/);
});

test('手机 Code 经配对通道按动作分级，只在已允许的本机目录新建，重连发一句只排一次，风险原因留在密文里', async t => {
  const { s, root, home, flow, code, phone, h, signed } = await pairedWindow(t);
  const p = '/flow/code/session';
  for (const [key, value] of Object.entries(require('../phone-tiers.js'))) {
    if (!key.startsWith('POST /flow/code/')) continue;
    const [route, action] = key.slice(5).split('#');
    assert.equal(phone.can('POST', '/api/vps' + route, action), value !== 'pc', key);
  }
  assert.ok(phone.can('GET', p + '?id=cs1'));
  assert.equal(phone.can('POST', p), false);
  assert.equal(phone.can('POST', p, 'unknown'), false);
  assert.equal(phone.can('POST', '/flow/code/revert', 'send'), false);
  const post = (body, requestId = rand()) => {
    h.ctx.opts = { method: 'POST', body, requestId };
    return h.run("vps('/flow/code/session', opts)");
  };
  const create = { action: 'create', env: 'local', executor: 'codex', cwd: root };
  const other = path.join(home, 'other');
  fs.mkdirSync(other);
  await assert.rejects(post({ ...create, cwd: other }), { code: 'pc_only', message: /电脑上允许一次/ });
  const [, made] = await code.handle(p, 'POST', new URLSearchParams(), () => ({
    action: 'create', executor: 'agy', cwd: other,
  }), 'console');
  assert.equal(made.executor, 'agy');
  const { phoneDirs } = await phone.request('/flow/code/sessions');
  assert.deepEqual(phoneDirs.find(x => x.dir === other), { dir: other, name: 'other', executors: ['agy'] });
  assert.ok(phoneDirs.find(x => x.dir === root).executors.includes('codex'));
  await assert.rejects(post({ ...create, cwd: other, executor: 'claude' }), e => {
    assert.equal(e.code, 'pc_only');
    assert.equal(e.status, 403);
    assert.deepEqual(e.data.usable, ['agy']);
    assert.match(e.message, /换成 反重力.*电脑上用 Claude/);
    assert.ok(!e.message.includes(other));
    return true;
  });
  await assert.rejects(post({ ...create, cwd: other }), { code: 'pc_only', message: /电脑上用 Codex/ });
  await assert.rejects(post({ ...create, env: 'node:local-pc' }), { code: 'pc_only' });
  const local = await post(create);
  assert.equal(local.permMode, 'ask');
  await assert.rejects(post({ action: 'set', id: local.id, permMode: 'auto' }), { code: 'pc_only' });
  await assert.rejects(post({ action: 'send', id: local.id, text: '附图', images: [] }), { code: 'pc_only' });
  const [status, first] = await code.handle(p, 'POST', new URLSearchParams(), () => signed({
    action: 'send', env: 'node:local-pc', project: 'mine', executor: 'codex', text: '电脑开的会话',
  }), 'console');
  assert.equal(status, 200, first.error);
  const id = first.id;
  await flow.nodes.handle('local-pc', '/node/poll', { v: 1, running: [] });
  const detail = p + '?id=' + id, before = await phone.request(detail);
  const send = { action: 'send', id, text: '把标题改短一些', messageKey: rand() };
  const rid = rand(), queued = await post(send, rid);
  assert.ok(queued.queued && queued.qid);
  s.restart();
  assert.deepEqual(await post(send, rid), queued);
  assert.equal((await post(send)).qid, queued.qid);
  const delta = await phone.request(detail + '&since=' + before.cursor);
  assert.equal(delta.since, before.cursor);
  assert.equal(delta.delta.set.queue.length, 1);
  const aid = 'card1', command = 'sudo ls';
  const seenAt = s.time;
  await flow.nodes.handle('local-pc', '/node/events', {
    v: 1, kind: 'code', sessionId: id, turnN: 1, seq: 1, items: [{
      evSeq: 1, at: Date.now(), op: 'approval', approval: {
        aid, turnN: 1, tool: 'Bash', kind: 'execute', title: '运行命令', detail: command, command,
        options: ['allow', 'allow_session', 'reject'], createdAt: Date.now(),
      },
    }],
  });
  await s.desk.flush();
  const notices = await s.poll();
  assert.deepEqual(notices, [{ k: 'changed' }]);
  assert.ok(s.time - seenAt < 3000, '节点权限卡出来即推送，无需手机先读一次');
  phone.take(notices[0]);
  const { pendingApproval: card } = await phone.request(detail);
  assert.ok(card.phoneBlock);
  const { needs } = await phone.request('/flow/summary');
  assert.equal(needs.find(x => x.kind === 'code-approve' && x.aid === aid).phoneBlock, card.phoneBlock);
  const approve = { action: 'approve', id, aid, decision: 'allow' };
  await assert.rejects(post(approve), { code: 'pc_only' });
  await post({ ...approve, decision: 'reject', reason: '不要提权' });
  assert.equal((await phone.request(detail)).pendingApproval, null);
  assert.equal((await phone.request('/flow/summary')).needs.some(x => x.aid === aid), false);
  for (const hidden of [p, root, id, send.text, command, card.phoneBlock, '不要提权']) {
    assert.ok(!s.history.join('').includes(hidden));
  }
});

test('逐单批准节点的 Code 会话：浏览器配对手机放行检查命令和追问都回电脑、只能拒绝，App 配对手机由控制面代签', async t => {
  for (const app of [false, true]) {
    const { flow, code, phone, signed } = await pairedWindow(t, { app });
    const p = '/flow/code/session';
    const [status, first] = await code.handle(p, 'POST', new URLSearchParams(), () => signed({
      action: 'send', env: 'node:local-pc', project: 'mine', executor: 'codex', text: '开始',
    }), 'console');
    assert.equal(status, 200, first.error);
    const { id } = first, run = { sessionId: id, turnN: 1, seq: 1 };
    const node = (route, body) => flow.nodes.handle('local-pc', '/node/' + route, { v: 1, ...body });
    await node('poll', { running: [] });
    const card = (aid, evSeq) => node('events', { ...run, kind: 'code', items: [{ evSeq, at: Date.now(), op: 'approval', approval: {
      aid, turnN: 1, tool: 'commandExecution', kind: 'execute', title: '运行命令', detail: 'npm test', command: 'npm test',
      options: ['allow', 'reject'], createdAt: Date.now(),
    } }] });
    const post = body => phone.request(p, { method: 'POST', body: { id, ...body } });
    const decided = async aid => (await node('poll', { running: [], codeRunning: [{ ...run, waitingId: aid }] }))
      .codeDecisions.find(d => d.id === aid);
    await card('a1', 1);
    if (app) {
      await post({ action: 'approve', aid: 'a1', decision: 'allow' });
      const item = await decided('a1');
      assert.equal(item.decision, 'allow');
      assert.ok(item.windowProof?.signature);
      assert.ok((await post({ action: 'send', text: '再跑一遍', messageKey: rand() })).queued);
    } else {
      await assert.rejects(post({ action: 'approve', aid: 'a1', decision: 'allow' }),
        { code: 'pc_only', message: require('../../local/phone-access.js').BROWSER });
      await assert.rejects(post({ action: 'send', text: '再跑一遍', messageKey: rand() }), { code: 'pc_only' });
      await post({ action: 'approve', aid: 'a1', decision: 'reject', reason: '先别跑' });
      const item = await decided('a1');
      assert.equal(item.decision, 'reject');
      assert.ok(item.windowProof?.signature);
    }
  }
});

test('手机 Code 配对编号来自通道，本机吊销和云端移除都清掉会话授权并拦住待发消息', async t => {
  for (const via of ['电脑吊销', '断网吊销', '云端列表', '云端轮询']) {
    const { s, dir, flow, code, phone, signed } = await pairedWindow(t);
    const p = '/flow/code/session';
    const [status, first] = await code.handle(p, 'POST', new URLSearchParams(), () => signed({
      action: 'send', env: 'node:local-pc', project: 'mine', executor: 'codex', text: '开始',
    }), 'console');
    assert.equal(status, 200, first.error);
    const { id } = first, key = { kind: 'code', sessionId: id, turnN: 1, seq: 1 };
    const post = body => phone.request(p, { method: 'POST', body: { id, ...body } });
    const node = (route, body) => flow.nodes.handle('local-pc', '/node/' + route, { v: 1, ...body });
    const desk = async () => (await code.handle(p, 'GET', new URLSearchParams({ id }), null, 'console'))[1];
    await node('poll', { running: [] });
    const aid = 'first';
    await node('events', { ...key, items: [{ evSeq: 1, at: Date.now(), op: 'approval', approval: {
      aid, turnN: 1, tool: 'commandExecution', kind: 'execute', title: '运行命令', detail: 'pwd', command: 'pwd',
      options: ['allow', 'allow_session', 'reject'], createdAt: Date.now(),
    } }] });
    const grant = { action: 'approve', aid, decision: 'allow_session' };
    await assert.rejects(post({ ...grant, phoneId: 'rp_bbbbbbbbbbbb' }), { code: 'pc_only' });
    await post(grant);
    await assert.rejects(post({ action: 'clear-phone-allows' }), { code: 'pc_only' });
    assert.equal((await desk()).phoneAllows[0].phoneId, s.phone);
    assert.equal((await phone.request(p + '?id=' + id)).phoneAllows, undefined);
    const queued = await post({ action: 'send', text: '还没发的内容' });
    assert.equal(JSON.stringify(queued).includes(s.phone), false);
    s.restart({ cloud: { token: () => '' } });
    assert.equal(s.desk.isPaired(s.phone), false, '电脑身份已失效，旧配对记录不能单独作为授权');
    assert.deepEqual((await desk()).phoneAllows, []);
    s.restart();
    assert.ok(s.desk.isPaired(s.phone));
    assert.equal((await desk()).phoneAllows.length, 1);
    if (via === '电脑吊销') await s.desk.revoke(s.phone);
    else if (via === '断网吊销') {
      s.intercept(() => new Response('{}', { status: 503 }));
      await assert.rejects(s.desk.revoke(s.phone), { status: 503 });
    } else {
      s.cloud.revoke(s.device, s.phone);
      if (via === '云端列表') await s.desk.phones();
      else await s.desk.pullOnce('0');
    }
    assert.equal(s.desk.isPaired(s.phone), false);
    assert.deepEqual((await desk()).phoneAllows, []);
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'flow/code-sessions', id + '.json')));
    assert.deepEqual(saved.phoneAllows, []);
    await node('result', { ...key, status: 'completed', changedFiles: [] });
    const d = await desk();
    assert.equal(d.queueHold, true, via);
    assert.equal(d.queue[0].qid, queued.qid);
    assert.equal(d.turns.length, 1);
    assert.match(d.msgs.at(-1).text, /配对/);
  }
});

test('回环窗口经真实云端队列进入本机分发，派单、看会话、取媒体分段，断线重发不重复派单', async t => {
  const { s, root, flow, phone, h } = await pairedWindow(t);
  const [features, state, nodes, envs, sessions] = await Promise.all([
    "api('/api/features')", "api('/api/state')", "vps('/flow/nodes')", "vps('/flow/code/envs')", "vps('/flow/code/sessions')",
  ].map(src => h.run(src)));
  assert.ok(features.loopShell && !features.vpsOps);
  assert.ok(state.control === 'local' && state.tunnel.ready);
  assert.deepEqual(nodes.list[0].projects.map(x => x.id), ['mine']);
  assert.deepEqual(envs.list.find(x => x.node === 'local-pc').projects.map(x => x.id), ['mine']);
  assert.deepEqual(sessions.list, []);
  const requestId = rand();
  h.ctx.opts = { requestId, method: 'POST', body: { node: 'local-pc', project: 'mine', mode: 'write',
    executor: 'codex', model: 'fixture', needs_approval: true, prompt: '看看这一行并改好' } };
  const job = await h.run("vps('/flow/jobs', opts)");
  assert.equal(job.status, 'queued');
  s.restart();
  assert.deepEqual(await h.run("vps('/flow/jobs', opts)"), job);
  assert.equal(flow._t.jobs().length, 1);
  const jobs = await h.run("vps('/flow/status')");
  assert.equal(jobs.jobs[0].id, job.id);
  assert.equal(jobs.jobs[0].phoneBlock, '');
  await assert.rejects(h.run("vps('/flow/jobs', {method:'POST',body:{...opts.body, project:'other'}})"), {
    code: 'pc_only', message: '这个文件夹还不能直接开跑，请先在电脑上允许 AI 在这里干活。',
  });
  await assert.rejects(h.run("vps('/flow/jobs', {method:'POST',body:{...opts.body, needs_approval:false}})"), { code: 'pc_only' });
  assert.equal(flow._t.jobs().length, 1);
  const bytes = crypto.randomBytes(812344), url = '/api/media/file?project=mine&path=mine.mp4';
  fs.writeFileSync(path.join(root, 'mine.mp4'), bytes);
  const head = await phone.fetch(url, { method: 'HEAD' });
  const part = await phone.fetch(url, { headers: { range: 'bytes=255-410000' } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('etag'), head.headers.get('etag'));
  assert.deepEqual(Buffer.from(await part.arrayBuffer()), bytes.subarray(255, 410001));
  await phone.request('/flow/action', { method: 'POST', body: { action: 'cancel', id: job.id } });
  assert.equal(flow._t.jobs()[0].status, 'cancelled');
  flow._t.saveNow();
  for (const hidden of ['看看这一行并改好', '/flow/jobs', 'mine.mp4', job.id, root]) assert.ok(!s.history.join('').includes(hidden));
});

test('浏览器扫码配对的手机：握手清单降档，Code 只能单次批 test / build，新建、发送和别的批准回电脑，旧页批准也拦（审计 C4-1）', async t => {
  const access = require('../../local/phone-access.js');
  const { s, root, flow, code, phone, signed } = await pairedWindow(t, { app: false });
  assert.equal(s.desk.isApp(s.phone), false);
  assert.equal((await s.desk.phones()).find(x => x.id === s.phone).app, false);
  assert.deepEqual(s.hello.tiers, access.browserTiers);
  assert.equal(phone.can('POST', '/flow/action', 'approve'), false);
  assert.equal(phone.can('POST', '/flow/code/session', 'create'), false);
  assert.equal(phone.can('POST', '/flow/code/session', 'approve'), true);
  assert.equal(phone.can('POST', '/flow/action', 'cancel'), true);
  // 绕过界面直接发密文，电脑照样拦
  const ask = async req => unpack((await s.step(packet({ id: rand(), method: 'POST', ...req })[0])).find(m => m.k === 'response'));
  const job = { node: 'local-pc', project: 'mine', executor: 'codex', model: 'fixture', needs_approval: true, prompt: '看看这一行并改好' };
  let r = await ask({ path: '/flow/jobs', body: { ...job, mode: 'write' } });
  assert.deepEqual([r.status, r.body.code, r.body.error], [403, 'pc_only', access.BROWSER]);
  assert.equal(flow._t.jobs().length, 0);
  const read = await phone.request('/flow/jobs', { method: 'POST', body: { ...job, mode: 'read' } });
  assert.equal(read.status, 'queued');
  r = await ask({ path: '/flow/action', body: { action: 'approve', id: read.id, sha256: 'a'.repeat(64) } });
  assert.equal(r.body.error, access.BROWSER);
  // 4c 旧页的批准走另一条路，也要拦；中止照常
  const legacy = async op => (await s.step({ ref: rand(), id: read.id, ...op })).find(m => m.k === 'reply');
  assert.deepEqual(await legacy({ op: 'approve', sha256: 'a'.repeat(64) }), { k: 'reply', ref: s.sent.at(-1).ref, ok: false, msg: access.BROWSER });
  assert.equal((await legacy({ op: 'rework', note: '再改' })).msg, access.BROWSER);
  const p = '/flow/code/session';
  r = await ask({ path: p, body: { action: 'create', env: 'local', executor: 'codex', cwd: root } });
  assert.equal(r.body.error, access.BROWSER);
  const [status, first] = await code.handle(p, 'POST', new URLSearchParams(), () => signed({
    action: 'send', env: 'node:local-pc', project: 'mine', executor: 'codex', text: '电脑开的会话',
  }), 'console');
  assert.equal(status, 200, first.error);
  const { id } = first, key = { kind: 'code', sessionId: id, turnN: 1, seq: 1 };
  const node = (route, body) => flow.nodes.handle('local-pc', '/node/' + route, { v: 1, ...body });
  await node('poll', { running: [] });
  r = await ask({ path: p, body: { action: 'send', id, text: '再改一处', messageKey: rand() } });
  assert.equal(r.body.error, access.BROWSER);
  const card = (aid, command, evSeq) => node('events', { ...key, items: [{ evSeq, at: Date.now(), op: 'approval', approval: {
    aid, turnN: 1, tool: 'commandExecution', kind: 'execute', title: '运行命令', detail: command, command,
    options: ['allow', 'allow_session', 'reject'], createdAt: Date.now(),
  } }] });
  const detail = async () => (await phone.request(p + '?id=' + id)).pendingApproval;
  const need = async aid => (await phone.request('/flow/summary')).needs.find(x => x.aid === aid);
  const post = body => phone.request(p, { method: 'POST', body: { id, ...body } });
  await card('c1', 'pwd', 1);
  assert.equal((await code.handle(p, 'GET', new URLSearchParams({ id }), null, 'console'))[1].pendingApproval.phoneBlock, '', 'App 手机能批的 pwd');
  assert.equal((await detail()).phoneBlock, access.BROWSER_NOTE);
  assert.deepEqual((await detail()).options, ['allow', 'reject']);
  assert.equal((await need('c1')).phoneBlock, access.BROWSER_NOTE);
  assert.equal('checkCmd' in await need('c1'), false);
  await assert.rejects(post({ action: 'approve', aid: 'c1', decision: 'allow' }), { code: 'pc_only', message: access.BROWSER });
  await post({ action: 'approve', aid: 'c1', decision: 'reject' });
  await card('c2', 'npm test', 2);
  const c2 = await detail();
  assert.equal(c2.aid, 'c2');
  assert.ok(!c2.phoneBlock);
  assert.deepEqual(c2.options, ['allow', 'reject']);
  assert.ok(!(await need('c2')).phoneBlock);
  await assert.rejects(post({ action: 'approve', aid: 'c2', decision: 'allow_session' }), { code: 'pc_only', message: access.BROWSER });
  // local-pc 是逐单批准节点：放行要控制面代签，只给 App 配对的手机（审计 A2-1），浏览器手机连检查命令也回电脑；拒绝照常。
  await assert.rejects(post({ action: 'approve', aid: 'c2', decision: 'allow' }), { code: 'pc_only' });
  assert.equal((await detail()).aid, 'c2');
  await post({ action: 'approve', aid: 'c2', decision: 'reject' });
  assert.equal(await detail(), null);
  assert.deepEqual((await code.handle(p, 'GET', new URLSearchParams({ id }), null, 'console'))[1].phoneAllows, []);
});

test('旧配对没有 App 标记一律按浏览器算，手机自报改不了，云端重复发编号也顶不掉本机记录（审计 C4-1）', async t => {
  const access = require('../../local/phone-access.js');
  const platform = require('../platform/index.js');
  const s = await setup(t, () => [200, {}]);
  assert.equal(s.desk.isApp(s.phone), true);
  const file = path.join(s.dir, 'relay-keys.json'), keys = JSON.parse(platform.privateRead(file));
  assert.equal(keys.phones[s.phone].app, true);
  delete keys.phones[s.phone].app;
  platform.privateWrite(file, JSON.stringify(keys));
  s.restart();
  assert.equal(s.desk.isApp(s.phone), false);
  const welcome = (await s.step({ op: 'hello', ui: 1, ref: rand(), app: true })).find(m => m.k === 'welcome');
  assert.deepEqual(welcome.tiers, access.browserTiers);
  assert.equal(s.desk.isApp(s.phone), false, '手机自报 app 不算');
  assert.equal((await s.desk.phones()).find(x => x.id === s.phone).app, false);
  s.intercept(url => url.pathname === '/v1/relay/pair' &&
    new Response(JSON.stringify({ pairId: s.phone, code: 'c'.repeat(24), expiresIn: 300 }), { status: 200 }));
  await assert.rejects(s.desk.pair({ app: true }), { status: 502 });
  assert.equal(JSON.parse(platform.privateRead(file)).phones[s.phone].key, keys.phones[s.phone].key);
  assert.equal(s.desk.isApp(s.phone), false);
});