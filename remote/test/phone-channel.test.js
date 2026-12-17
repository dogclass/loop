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

async function setup(t, handle, onRevoke) {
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
  const { url } = await desk.pair();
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
  const queued = { phone: s.phone, data: s.seal(half[1]) };
  s.cloud._desks.get(s.device.id).queue.push(queued);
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
  return { id, send, feed };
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

async function pairedWindow(t) {
  let flow, code;
  const s = await setup(t, (...args) => flow.handle(...args), id => code.revokePhone(id));
  const home = s.dir, dir = path.join(home, 'control'), root = path.join(home, 'media');
  fs.mkdirSync(dir); fs.mkdirSync(root);
  const projects = [{ id: 'mine', label: '视频', path: root, trusted: true }, { id: 'other', label: '其他', path: path.join(home, 'other') }];
  require('../platform/index.js').privateWrite(path.join(dir, 'node.json'), JSON.stringify({ projects }));
  const options = { HOME: home, CONF_DIR: dir, localControl: true, edition: 'loop' };
  flow = require('../flow.js')({ ...options, phoneSession: () => code }, { noTimers: true });
  code = require('../code-session.js')({ ...options, nodes: flow.nodes, isPhonePaired: id => s.desk.isPaired(id),
    onPhoneChange: except => s.desk.changed(except),
    cliCaps: { codex: { appServer: true } } });
  flow.setCodeNeeds(code.pendingApprovals);
  t.after(() => code.close());
  await flow.nodes.register({ action: 'add', name: 'local-pc' });
  await flow.nodes.handle('local-pc', '/node/hello', { v: 1, node: 'local-pc', requiresApproval: true,
    concurrency: 2, platform: process.platform, version: 'test', executors: [{ id: 'codex' }], codeSession: true, projects });
  const phone = s.connect();
  const h = require('./helpers/loop-window.js').fixture({ LoopPhone: phone, fetch() { assert.fail('不能直连'); } });
  h.part('app.js', 'async function api(', '// 页面轮询');
  return { s, home, dir, root, flow, code, phone, h };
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
  const { s, code, phone } = await pairedWindow(t);
  const log = t.mock.method(console, 'error', () => {});
  const p = '/flow/code/session';
  const [, session] = await code.handle(p, 'POST', new URLSearchParams(), () => ({
    action: 'create', env: 'node:local-pc', project: 'mine', executor: 'codex',
  }), 'console');
  const body = { action: 'send', id: session.id, text: '注意保密\n不能记录', messageKey: rand() };
  assert.ok((await phone.request(p, { method: 'POST', body })).running);
  assert.equal(log.mock.callCount(), 1);
  const [line] = log.mock.calls[0].arguments;
  assert.match(line, /^\[phone-send\](?: [\u4e00-\u9fff]+=\d+ms)+ 合计=\d+ms$/);
  assert.match(line, /解密验重.*解包排队.*登记请求.*通道校验.*核对会话参数.*读取会话.*准备节点任务.*记下消息.*保存会话.*通知节点.*保存回执/);
  for (const text of [session.id, body.messageKey, '保密', '不能记录', s.phone, 'mine', 'codex']) assert.ok(!line.includes(text));
  assert.equal((await code.handle(p, 'POST', new URLSearchParams(), () => ({ ...body, messageKey: rand() }), 'console'))[0], 200);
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
  const { s, code, phone } = await pairedWindow(t);
  const [id, pairCode, key] = new URL((await s.desk.pair()).url).hash.slice(1).split('.');
  const { token } = s.cloud.claim(id, pairCode, 'test2', 'test2');
  await s.desk.phones();
  const secret = Buffer.from(key, 'base64url');
  s.cloud.send(token, relay.seal(secret, id, 'p2d', { n: rand(), t: s.time, op: 'hello', ui: 1, ref: rand() }));
  await s.desk.pullOnce('0');
  const joined = await s.cloud.feed(token, 0, s.cloud.epoch, '0');
  assert.equal(relay.unseal(secret, id, 'd2p', joined.items[0].data).k, 'welcome');
  const path = '/flow/code/session';
  const [, session] = await code.handle(path, 'POST', new URLSearchParams(), () => ({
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
  const { s, root, home, flow, code, phone, h } = await pairedWindow(t);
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
  const [status, first] = await code.handle(p, 'POST', new URLSearchParams(), () => ({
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

test('手机 Code 配对编号来自通道，本机吊销和云端移除都清掉会话授权并拦住待发消息', async t => {
  for (const via of ['电脑吊销', '断网吊销', '云端列表', '云端轮询']) {
    const { s, dir, flow, code, phone } = await pairedWindow(t);
    const p = '/flow/code/session';
    const [status, first] = await code.handle(p, 'POST', new URLSearchParams(), () => ({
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
