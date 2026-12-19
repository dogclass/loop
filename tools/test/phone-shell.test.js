'use strict';
// 真实静态脚本、WebCrypto 和文档加载顺序。只模拟 DOM、存储、时间和云端的 HTTP 边界。
const test = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const crypto = require('node:crypto'), vm = require('node:vm'), fs = require('node:fs'), path = require('node:path');
const { seal, unseal } = require('../../remote/phone-relay.js');
const tiers = require('../../remote/phone-tiers.js');

const script = file => fs.readFileSync(path.join(__dirname, '../../product/mobile/shell', file), 'utf8');
const hash = data => crypto.createHash('sha256').update(data).digest('hex');
const key = crypto.randomBytes(32), phone = 'rp_ABCDEFGHIJKL', token = 'test-token', storeKey = 'loop-relay-v1';
const assets = {
  'index.html': '<html lang="zh-CN" data-loop="1"><head><script>window.order = [document.documentElement.dataset.phone]</script><link rel="stylesheet" href="style.css"></head>' +
    '<body><img src="icon.svg"><script type="application/json" id="lp-video-templates">[]</script><script src="app.js"></script></body></html>',
  'app.js': "window.order.push(LoopPhone.can('GET','/flow/job'), LoopPhone.can('POST','/flow/action','node-approve'));",
  'style.css': 'html {font-family:system-ui}',
  'icon.svg': '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
};
const manifest = Object.entries(assets).map(([path, text]) => ({ path, sha256: hash(text), size: Buffer.byteLength(text) }));
const snap = { k: 'snap', needs: [], runs: [{ id: 'job', title: '修排版', status: 'awaiting' }] };
const waitFor = async fn => {
  const end = Date.now() + 5000;
  while (!fn() && Date.now() < end) await delay(10);
  assert.ok(fn(), '没有等到手机界面的变化');
  return fn();
};

function page(t, { legacy, broken, failScript, vault = new Map(), old = new Map(), indexedDB, scan = true, base, loseWrite = false,
  online = true, claim, writeReply, holdTimers = new Map(), store, pairError, android } = {}) {
  const els = new Map(), blobs = new Map(), timers = new Set(), hooks = {}, wire = [], sent = [], requests = [], blocked = [];
  const mk = () => ({ hidden: false, children: [], remove() {}, append(...items) { this.children.push(...items); },
    replaceChildren(...items) { this.children = items; }, textContent: '', dataset: {}, className: '' });
  const get = name => els.get(name) || els.set(name, mk()).get(name);
  const document = { hidden: false, getElementById: get, createElement: mk, addEventListener: (k, f) => { hooks[k] = f; },
    documentElement: { replaceWith(root) { document.documentElement = root; } },
    importNode: root => root, body: mk(),
    head: { async append(s) {
      try {
        blocked.push(ctx.fetch !== fetch && typeof ctx.navigator.sendBeacon === 'function');
        const source = await blobs.get(s.src).text();
        if (failScript && source === assets['app.js']) {
          if (failScript === 'runtime') {
            hooks.error({ filename: s.src });
            return s.onload?.(); // 浏览器仍会报告资源已加载
          }
          return s.onerror();
        }
        vm.runInContext(source, ctx); s.onload();
      }
      catch { s.onerror(); }
    } },
  };
  class Parser {
    parseFromString(html) {
      assert.doesNotMatch(html, /(?:src|href)="(?!blob:)/);
      const scripts = [...html.matchAll(/<script([^>]*)>(.*?)<\/script>/g)].map(([, attrs, textContent]) => ({
        src: attrs.match(/src="([^"]+)"/)?.[1], type: attrs.match(/type="([^"]+)"/)?.[1], textContent, remove() {},
      }));
      return { documentElement: { dataset: {}, hasAttribute: name => html.includes(name),
        replaceWith(root) { document.documentElement = root; } }, querySelectorAll: () => scripts };
    }
  }
  class Url extends URL {
    static createObjectURL(blob) { const id = 'blob:' + crypto.randomUUID(); blobs.set(id, blob); return id; }
    static revokeObjectURL(id) { blobs.delete(id); }
  }
  let seq = 0, wake, gone = false, closed = false, now = Date.now(), initial = true;
  const feed = [];
  function post(m) {
    feed.push({ seq: ++seq, data: seal(key, phone, 'd2p', m) });
    wake?.();
  }
  function desktop(m, deliver = post) {
    if (deliver === post) sent.push(m);
    if (m.op === 'hello') {
      if (!online) return;
      if (pairError) return post({ k: 'failed', code: 'pair_required', ref: m.ref, message: '请在电脑上重新配对' });
      if (legacy || !m.ui) return post(snap);
      post({ k: 'welcome', ref: 'unrelated', manifest: [], tiers: {} });
      return post({ k: 'welcome', ref: m.ref, manifest, tiers, direct: android?.grant(m.ref, 0) });
    }
    if (m.op === 'routes') return post({ k: 'routes', ref: m.ref, direct: android.grant(m.session, m.serial) });
    if (m.op === 'open') return post({ k: 'job', id: m.id, detail: {
      id: m.id, title: '修排版', status: 'awaiting', files: [{ path: 'a', add: 1, del: 0 }], mode: 'write',
      phoneBlock: [], sha256: '0'.repeat(64), patch: 'diff --git a/a b/a\n+new\n',
    } });
    if (m.op !== 'request') throw Error(m.op);
    const input = Buffer.from(m.data, 'base64');
    assert.equal(m.sha256, hash(input));
    const batch = JSON.parse(input);
    requests.push(...batch);
    if (loseWrite && batch.some(r => r.method === 'POST')) return;
    const write = batch[0].method === 'POST' && writeReply;
    const response = write && write(batch[0]);
    if (write && !response) return;
    if (response?.k) return deliver({ rid: m.rid, ...response });
    const reply = batch.map(req => {
      if (response) return { id: req.id, ...response };
      const body = req.kind === 'files' ? req.hashes.map(sha256 => {
        const path = manifest.find(x => x.sha256 === sha256).path;
        const value = broken && path === 'app.js' ? 'x' + assets[path].slice(1) : assets[path];
        return { sha256, data: Buffer.from(value).toString('base64') };
      }) : { answer: '电脑的回话', path: req.path, query: req.query };
      return { id: req.id, status: 200, body };
    });
    const packet = Buffer.from(JSON.stringify(reply));
    return deliver({ k: 'response', part: 0, size: packet.length, sha256: hash(packet), rid: m.rid, data: packet.toString('base64') });
  }
  async function fetch(url, o) {
    if (closed) return new Promise(() => {});
    wire.push({ url, body: o.body });
    const path = new URL(url, 'https://cloud.invalid').pathname;
    const ok = json => ({ ok: true, json: async () => json });
    assert.equal(o.redirect, 'error');
    if (path === '/v1/relay/claim') return claim ? claim() : ok({ phone, token });
    assert.equal(o.headers.authorization, 'Bearer ' + token);
    if (path === '/v1/relay/send') {
      desktop(unseal(key, phone, 'p2d', JSON.parse(o.body).data));
      return ok({ desk: { online } });
    }
    assert.equal(path, '/v1/relay/feed');
    if (initial) { initial = false; return ok({ epoch: 'test', seq, resync: true, desk: { online } }); }
    if (!feed.length && !gone) await new Promise(r => { wake = r; });
    if (gone) return { ok: false, status: 401, json: async () => ({ error: 'phone_revoked' }) };
    return ok({ seq, items: feed.splice(0), desk: { online } });
  }
  const location = { pathname: '/m', hash: scan ? '#' + phone + '.test-code.' + key.toString('base64url') : '' };
  const ctx = vm.createContext({
    document, location, history: { replaceState() { location.hash = ''; } }, navigator: { userAgent: 'Android' }, DOMParser: Parser,
    addEventListener(k, f) { hooks[k] = f; }, removeEventListener(k, f) { if (hooks[k] === f) delete hooks[k]; },
    URL: Url, URLSearchParams, crypto: crypto.webcrypto, TextEncoder, TextDecoder, Uint8Array, ArrayBuffer, atob, btoa,
    AbortController, AbortSignal, Headers, Blob, Response, fetch, scrollTo() {}, confirm: () => true, prompt: () => '再改',
    Date: class extends Date { static now() { return now += 450; } },
    setTimeout(fn, ms) {
      // 关闭后的 WebCrypto 回调仍可能从宿主线程回来，浏览器已销毁的页面不能再发起轮询。
      if (closed) return;
      if (holdTimers.has(ms)) { holdTimers.set(ms, fn); return; }
      const timer = setTimeout(fn, ms === 8000 && (legacy || !online) ? 50 : ms);
      timers.add(timer); return timer;
    }, clearTimeout,
    localStorage: { getItem: k => old.get(k), removeItem: k => old.delete(k) },
    LoopPhoneBase: base,
    indexedDB,
    LoopPhoneStore: indexedDB ? undefined : store || { get: async k => structuredClone(vault.get(k)), set: async (k, v) => vault.set(k, structuredClone(v)), delete: async k => vault.delete(k) },
  });
  ctx.window = ctx;
  if (android) {
    ctx.top = ctx;
    Object.assign(location, { pathname: '/index.html', hostname: 'tauri.localhost', protocol: 'https:' });
    document.querySelector = selector => selector === '.lp-head' ? get('header') : selector === '#v-pair .hint' ? get('hint') : null;
    document.createElement = () => ({ ...mk(), setAttribute() {}, style: {} });
    ctx.__TAURI__ = { core: { invoke: (cmd, args) => android.invoke(cmd, args, m => desktop(m, reply => reply)) } };
    vm.runInContext(script('../web/direct.js').replace('__LOOP_DIRECT_BOOT__', android.proof), ctx, { filename: 'direct.js' });
  }
  for (const file of ['m-channel.js', 'm-media.js', 'm-loader.js', 'm.js']) vm.runInContext(script(file), ctx, { filename: file });
  function close() {
    closed = true;
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
  }
  t.after(close);
  return { ctx, sent, requests, vault, wire, get, close, hooks, blobs, blocked, post,
    advance(ms) { now += ms; },
    computer(up, oldVersion) { online = up; legacy = oldVersion; wake?.(); },
    revoke() { gone = true; wake?.(); } };
}

// 模拟原生验签后的地址序号和网络通断，真实运行安卓脚本、WebCrypto、手机壳与分片代码。
function nativePhone() {
  const calls = [], packets = [];
  const state = { proof: crypto.randomBytes(32).toString('hex'), calls, packets,
    enabled: true, online: [false, true, true], slow: null, wrong: null, lost: false,
    grant(session, serial) {
      const list = state.enabled ? '192.168.2.3:43921,10.0.1.2:43921,100.90.20.3:43921' : '';
      return { body: ['loop-direct:v1', phone, session, serial, list].join('|'), key: 'pinned-key', sig: 'test-signature' };
    },
    async invoke(cmd, args, answer) {
      calls.push({ cmd, args });
      if (cmd === 'phone_direct_clear') return;
      if (cmd === 'phone_direct_routes') {
        if (state.deny) return null;
        return state.enabled ? [0, 0, 1] : [];
      }
      const { data, slot, probe } = args;
      const m = unseal(key, phone, 'p2d', data);
      packets.push({ slot, m });
      if (!state.online[slot] || !probe && state.failData?.includes(slot)) throw Error('连接失败');
      if (probe && state.slow?.slot === slot) await state.slow.hold;
      const items = [probe ? { k: 'pong' } : answer(m)];
      if (!probe && state.lost) { state.online.fill(false); throw Error('电脑已执行，回话丢了'); }
      return seal(key, phone, 'd2p', { n: state.wrong === slot ? 'replayed' : m.n, items });
    },
  };
  return state;
}

test('安卓直连启动脚本可以直接追加到原生脚本，只在安装包顶层入口注册', () => {
  const boot = nativePhone().proof;
  function init(changes, frame, proof = boot) {
    const ctx = { location: { protocol: 'http:', hostname: 'tauri.localhost', pathname: '/index.html', ...changes } };
    ctx.window = ctx; ctx.top = frame ? {} : ctx;
    vm.runInNewContext('(()=>{})()' + script('../web/direct.js').replace('__LOOP_DIRECT_BOOT__', proof), ctx);
    return ctx.LoopPhoneDirect;
  }
  const entry = init();
  assert.equal(typeof entry, 'function');
  assert.ok(!entry.toString().includes(boot));
  for (const other of [{ hostname: 'app.invalid' }, { pathname: '/m' }, { port: '3000' }, { protocol: 'file:' }])
    assert.equal(init(other), undefined);
  assert.equal(init({}, true), undefined);
  assert.equal(init({}, false, ''), undefined);
});

test('安卓工程只补家里直连所需的本地网络权限，重复处理不重复声明，不放开明文网页请求', t => {
  const { directPermission } = require('../../product/mobile/overlay.js');
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'loop-direct-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'app/src/main/AndroidManifest.xml');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const internet = '<uses-permission android:name="android.permission.INTERNET" />';
  const original = '<manifest>\n    ' + internet + '\n    <application android:usesCleartextTraffic="false" />\n</manifest>';
  fs.writeFileSync(file, original);
  directPermission(root);
  directPermission(root);
  assert.equal(fs.readFileSync(file, 'utf8'), original.replace(internet,
    internet + '\n    <uses-permission android:name="android.permission.ACCESS_LOCAL_NETWORK" />'));
  fs.writeFileSync(file, '<manifest />');
  assert.throws(() => directPermission(root), /家里直连/);
});

test('安卓只让验密探测竞速，先局域网再 Tailscale，回话丢失回落中继保持批准编号，回家自动切回', async t => {
  const android = nativePhone(), timers = new Map([[15000, null]]);
  let release;
  android.online[0] = true;
  android.slow = { slot: 0, hold: new Promise(r => { release = r; }) };
  const p = page(t, { android, base: 'https://app.invalid/', holdTimers: timers });
  const label = () => p.get('header').children[0]?.textContent;
  await waitFor(() => label() === '家里直连');
  assert.match(p.get('hint').textContent, /家里直连.*云端中转.*加密/);
  assert.equal(p.sent[0].direct, 1);
  assert.equal(p.ctx.LoopPhoneDirect, undefined);
  assert.equal(android.calls[0].args.proof, android.proof);
  assert.ok(android.packets.every(x => x.slot !== 2), '局域网可用就不探测 Tailscale');
  assert.deepEqual(android.packets.filter(x => x.m.op === 'request').map(x => x.slot), [1], '界面下载选延迟低的');
  assert.equal(p.sent.some(m => m.op === 'request'), false);
  release(); android.slow = null;
  const api = p.ctx.LoopPhone;
  android.online[0] = android.online[1] = false;
  const result = await api.request('/flow/job?id=mine');
  assert.equal(result.query, 'id=mine');
  assert.equal(android.packets.at(-1).slot, 2);
  assert.equal(label(), '家里直连');
  android.lost = true;
  const body = { action: 'approve', id: 'j1', sha256: 'b'.repeat(64) };
  await api.request('/flow/action', { method: 'POST', body });
  const first = android.packets.findLast(x => x.m.op === 'request').m;
  const fallback = p.sent.find(m => m.op === 'request');
  assert.equal(first.rid, fallback.rid);
  assert.equal(first.data, fallback.data);
  assert.notEqual(first.n, fallback.n);
  assert.equal(JSON.parse(Buffer.from(first.data, 'base64'))[0].body.action, 'approve');
  assert.equal(p.requests.at(-1).id, p.requests.at(-2).id);
  assert.equal(label(), '云端中转');
  const count = android.packets.length;
  await api.request('/flow/job?id=away');
  assert.equal(android.packets.length, count, '回落后不反复探测');
  android.lost = false;
  android.online[0] = true;
  android.wrong = 0;
  timers.get(15000)();
  await waitFor(() => android.packets.at(-1).slot === 2);
  assert.equal(label(), '云端中转', '旧探测回话不能把线路切回去');
  android.wrong = null;
  timers.get(15000)();
  await waitFor(() => label() === '家里直连');
  assert.equal((await api.request('/flow/job?id=back')).query, 'id=back');
  assert.equal(android.packets.at(-1).slot, 0, '留在前台也会重新探测局域网');
  p.ctx.document.hidden = true; p.hooks.visibilitychange();
  p.ctx.document.hidden = false; p.hooks.visibilitychange();
  await waitFor(() => label() === '家里直连' && android.calls.some(c => c.args.serial === 1));
  assert.equal((await api.request('/flow/job?id=home')).query, 'id=home');
  assert.equal(android.packets.at(-1).slot, 0);
  const registered = () => android.calls.filter(c => c.cmd === 'phone_direct_routes');
  assert.equal(registered().at(-1).args.proof, '', '挂载后不再传启动凭据');
  android.enabled = false;
  p.post({ k: 'routesChanged' });
  await waitFor(() => label() === '云端中转');
  const installs = registered().length;
  p.post({ k: 'routes', ref: 'earlier', direct: android.grant(p.sent[0].ref, 1) });
  await api.request('/flow/job?id=off');
  assert.equal(registered().length, installs);
  for (const c of android.calls.filter(c => c.cmd === 'phone_direct')) {
    assert.deepEqual(Object.keys(c.args).sort(), ['data', 'probe', 'serial', 'session', 'slot']);
    assert.match(c.args.data, /^[\w-]+$/);
  }
  assert.ok(p.wire.every(x => x.url.startsWith('https://app.invalid/v1/relay/')));
  assert.doesNotMatch(JSON.stringify(p.wire), /192\.168\.|100\.90\.|approve|test-signature/);
  p.revoke();
  await waitFor(() => android.calls.some(c => c.cmd === 'phone_direct_clear'));
  await assert.rejects(api.request('/flow/summary'), { code: 'revoked' });
});

test('安卓直连等待期间已取消的请求不会再发去中继，后续请求仍能发送', async t => {
  const android = nativePhone(), p = page(t, { android, base: 'https://app.invalid/' });
  await waitFor(() => p.ctx.order?.length === 3);
  const invoke = android.invoke;
  let release;
  android.invoke = (cmd, args, answer) => {
    if (cmd !== 'phone_direct' || args.probe || release) return invoke(cmd, args, answer);
    return new Promise((_, reject) => { release = () => reject(Error('已断开')); });
  };
  const api = p.ctx.LoopPhone, controller = new AbortController();
  const pending = api.request('/flow/job?id=cancel', { signal: controller.signal });
  await waitFor(() => release);
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  release();
  assert.equal((await api.request('/flow/job?id=next')).query, 'id=next');
  assert.ok(!p.sent.some(m => m.op === 'request'));
  assert.ok(!p.requests.some(r => r.query === 'id=cancel'));
});

test('安卓直连失败后在后台等中继，期间取消的请求回到前台也不能补发', async t => {
  const android = nativePhone(), p = page(t, { android, base: 'https://app.invalid/' });
  await waitFor(() => p.ctx.order?.length === 3);
  const invoke = android.invoke;
  android.invoke = async (cmd, args, answer) => {
    if (cmd !== 'phone_direct' || args.probe) return invoke(cmd, args, answer);
    android.invoke = invoke;
    p.ctx.document.hidden = true;
    p.hooks.visibilitychange();
    throw Error('已断开');
  };
  const controller = new AbortController();
  const pending = p.ctx.LoopPhone.request('/flow/job?id=cancel', { signal: controller.signal });
  await waitFor(() => p.ctx.document.hidden);
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  p.ctx.document.hidden = false;
  p.hooks.visibilitychange();
  assert.equal((await p.ctx.LoopPhone.request('/flow/job?id=next')).query, 'id=next');
  assert.ok(!p.requests.some(r => r.query === 'id=cancel'));
});

test('两个局域网地址能回探测却传不了正文，安卓仍会用同一编号转到 Tailscale', async t => {
  const android = nativePhone();
  const p = page(t, { android, base: 'https://app.invalid/' });
  const label = () => p.get('header').children[0]?.textContent;
  await waitFor(() => label() === '家里直连');
  android.online.fill(true);
  android.failData = [0, 1];
  const at = android.packets.length;
  await p.ctx.LoopPhone.request('/flow/action', { method: 'POST', body: { action: 'approve', id: 'j1', sha256: 'a'.repeat(64) } });
  const attempts = android.packets.slice(at).filter(p => p.m.op === 'request');
  assert.deepEqual(attempts.map(x => x.slot), [1, 0, 2]);
  assert.equal(new Set(attempts.map(x => x.m.rid)).size, 1);
  assert.equal(new Set(attempts.map(x => x.m.data)).size, 1);
  assert.equal(new Set(attempts.map(x => x.m.n)).size, 3);
  assert.ok(!p.sent.some(m => m.op === 'request'));
  assert.equal(label(), '家里直连');
});

test('安卓在家里直连关闭时启动，清单变化通知丢失后仍会按时更新并切回局域网', async t => {
  const android = nativePhone(), timers = new Map([[15000, null]]);
  android.enabled = false;
  const p = page(t, { android, base: 'https://app.invalid/', holdTimers: timers });
  const label = () => p.get('header').children[0]?.textContent;
  await waitFor(() => label() === '云端中转');
  assert.equal(android.packets.length, 0);
  android.enabled = true;
  p.advance(60000);
  timers.get(15000)();
  await waitFor(() => label() === '家里直连');
  assert.ok(p.sent.some(m => m.op === 'routes' && m.session === p.sent[0].ref));
  assert.equal((await p.ctx.LoopPhone.request('/flow/summary')).path, '/flow/summary');
  assert.equal(android.packets.at(-1).slot, 1);
});

test('网页版不请求直连地址，安卓原生拒绝清单时也能正常用中继', async t => {
  const browser = page(t);
  const android = nativePhone();
  android.deny = true;
  const app = page(t, { android, base: 'https://app.invalid/' });
  await waitFor(() => app.ctx.order?.length === 3 && browser.ctx.order?.length === 3);
  assert.equal(browser.sent[0].direct, undefined);
  assert.equal(browser.get('header').children.length, 0);
  assert.equal(app.get('header').children[0].textContent, '云端中转');
  assert.equal(android.packets.length, 0);
  assert.equal((await app.ctx.LoopPhone.request('/flow/summary')).path, '/flow/summary');
  assert.equal(app.sent.at(-1).op, 'request');
});

function filePage(extra) {
  const h = require('../../remote/test/helpers/loop-window.js').fixture({
    location: { hostname: 'vpsc-' + 'a'.repeat(32) + '.localhost' }, fmtBytes: String, listDir() {}, ...extra,
  });
  h.ctx.S.fsPath = '/home/电脑';
  h.add('fs-uploads', { prepend() {} });
  h.add('.st');
  h.add('.fill');
  h.part('app.js', 'async function api(', '// 页面轮询');
  h.part('app.js', 'async function upload(', "$('#fs-file').addEventListener");
  return h;
}

test('主界面经手机壳读 JSON 和二进制，电脑专用上传不发包，加密入口缺失不回退到直连', async t => {
  const p = page(t);
  await waitFor(() => p.ctx.order?.length === 3);
  let direct = 0;
  const h = filePage({ LoopPhone: p.ctx.LoopPhone, location: { hostname: 'cloud.invalid' },
    fetch() { direct++; }, XMLHttpRequest: class { constructor() { direct++; } },
  });
  h.ctx.document.documentElement.dataset.phone = '1';
  const url = '/api/vps/flow/job?id=private-data';
  assert.equal((await h.ctx.api(url)).query, 'id=private-data');
  assert.equal((await (await h.ctx.api(url, { raw: true })).json()).query, 'id=private-data');
  assert.doesNotMatch(JSON.stringify(p.wire), /private-data|电脑的回话/);
  const before = p.requests.length;
  let reads = 0;
  const file = { name: '仅电脑.txt', size: 10, arrayBuffer() { reads++; return new ArrayBuffer(10); } };
  await h.ctx.upload(file);
  assert.match(h.elements.get('.st').textContent, /电脑上做/);
  assert.equal(p.requests.length, before);
  for (const channel of [undefined, {}]) {
    h.ctx.LoopPhone = channel;
    await assert.rejects(h.ctx.api(url), /加密连接/);
    await assert.rejects(h.ctx.api(url, { raw: true }), /加密连接/);
    await h.ctx.upload(file);
    assert.match(h.elements.get('.st').textContent, /加密连接/);
  }
  h.ctx.LoopPhone = { request: p.ctx.LoopPhone.request }; // JSON 通道可用，二进制通道缺失
  await assert.rejects(h.ctx.api(url, { raw: true }), /加密连接/);
  await h.ctx.upload(file);
  assert.match(h.elements.get('.st').textContent, /加密连接/);
  delete h.ctx.LoopPhone;
  delete h.ctx.document.documentElement.dataset.phone;
  await assert.rejects(h.ctx.api(url), /本机程序/);
  await h.ctx.upload(file);
  assert.equal(reads, 0);
  assert.equal(p.requests.length, before);
  assert.equal(direct, 0);
});

test('电脑 api 保留同源 JSON 和原始字节，文件上传显示进度，遇 409 经确认才覆盖', async () => {
  const requests = [], uploads = [], refreshed = [];
  const file = { name: '目录 & 文件.txt', size: 10 };
  let confirm = false;
  const h = filePage({
    fetch: async (url, opts) => { requests.push({ url, opts }); return Response.json({ ok: true }); },
    XMLHttpRequest: class {
      upload = {};
      open(method, url) { uploads.push({ method, url }); this.status = url.includes('&overwrite=1') ? 200 : 409; }
      send(data) {
        uploads.at(-1).data = data;
        if (data.name === '中断') return this.onerror();
        if (data.name === '拒绝') { this.status = 403; this.responseText = '{"error":"只读目录"}'; }
        this.upload.onprogress({ lengthComputable: true, loaded: 4, total: 10 });
        this.onload();
      }
    },
    ask: async () => confirm, listDir: dir => refreshed.push(dir),
  });
  const url = '/api/vps/flow/summary';
  await h.ctx.api(url, { method: 'POST', body: { task: '测试' } });
  assert.equal(requests[0].opts.body, '{"task":"测试"}');
  assert.equal(requests[0].opts.mode, 'same-origin');
  const bytes = new Uint8Array([0, 255]);
  await h.ctx.api('/api/vps/clip/image', { raw: true, body: bytes, method: 'PUT' });
  assert.equal(requests[1].opts.body, bytes);
  await assert.rejects(h.ctx.api('//cloud.invalid/api/state'), /本机程序/);
  await h.ctx.upload(file);
  assert.equal(uploads.length, 1);
  assert.equal(h.elements.get('.fill').style.width, '40%');
  assert.deepEqual(refreshed, []);
  confirm = true;
  await h.ctx.upload(file);
  const target = '/api/vps/fs/upload?dir=' + encodeURIComponent(h.ctx.S.fsPath) + '&name=' + encodeURIComponent(file.name);
  assert.deepEqual(uploads.map(x => x.url), [target, target, target + '&overwrite=1']);
  assert.ok(uploads.every(x => x.method === 'PUT' && x.data === file));
  assert.deepEqual(refreshed, [h.ctx.S.fsPath]);
  assert.equal(h.elements.get('.st').textContent, '完成');
  await h.ctx.upload({ name: '拒绝', size: 1 });
  assert.equal(h.elements.get('.st').textContent, '失败：只读目录');
  await h.ctx.upload({ name: '中断', size: 1 });
  assert.equal(h.elements.get('.st').textContent, '失败：网络中断');
  assert.equal(refreshed.length, 1);
  assert.equal(requests.length, 2);
});

test('第一个窗口脚本运行前封住直接联网，壳仍用原生请求收发密文', async t => {
  const p = page(t);
  await waitFor(() => p.ctx.order?.length === 3);
  assert.deepEqual(p.blocked, [true, true]);
  await assert.rejects(p.ctx.fetch('/flow/job?id=private'), { code: 'pc_only' });
  for (const api of ['XMLHttpRequest', 'WebSocket', 'EventSource'])
    assert.throws(() => new p.ctx[api]('/flow/job?id=private'), { code: 'pc_only' });
  assert.equal(p.ctx.navigator.sendBeacon('/v1/relay/send', 'private'), false);
  const res = await p.ctx.LoopPhone.request('/api/vps/flow/job?id=private');
  assert.equal(res.query, 'id=private');
  assert.ok(p.wire.every(x => x.url.startsWith('/v1/relay/')));
  assert.ok(!JSON.stringify(p.wire).includes('private'));
});

test('手机静态壳扫码、密钥不可导出、先标记再按序启动，断线只收增量，吊销后立即拒绝在途和后续请求', async t => {
  const p = page(t, { base: 'https://app-fixed.invalid', loseWrite: true });
  assert.equal(p.ctx.location.hash, '');
  await waitFor(() => p.ctx.order?.length === 3);
  assert.deepEqual(Array.from(p.ctx.order), ['1', true, false]);
  assert.equal(p.requests.filter(x => x.kind === 'files').length, 1);
  const cred = p.vault.get(storeKey);
  assert.equal(cred.key.extractable, false);
  await assert.rejects(crypto.webcrypto.subtle.exportKey('raw', cred.key));
  const { LoopPhone } = p.ctx;
  const result = await LoopPhone.request('/api/vps/flow/job?id=private-argument');
  assert.equal(result.path, '/flow/job');
  assert.equal(result.query, 'id=private-argument');
  assert.equal(result.answer, '电脑的回话');
  for (const item of p.wire) assert.ok(item.url.startsWith('https://app-fixed.invalid/v1/relay/'));
  const wire = JSON.stringify(p.wire);
  for (const secret of [key.toString('base64url'), 'private-argument', '/flow/job', 'app.js', 'LoopPhone.can', '电脑的回话'])
    assert.equal(wire.includes(secret), false);
  p.hooks.visibilitychange();
  assert.equal(p.sent.filter(m => m.op === 'hello').length, 1);
  const waiting = LoopPhone.request('/flow/jobs', { method: 'POST', body: { prompt: '写入' } });
  await waitFor(() => p.requests.find(r => r.method === 'POST'));
  p.revoke();
  await assert.rejects(waiting, { code: 'revoked' });
  await assert.rejects(LoopPhone.request('/api/state'), { code: 'revoked' });
  assert.equal(LoopPhone.can('GET', '/flow/job'), false);
  assert.equal(p.vault.has(storeKey), false);
  assert.equal(p.vault.has('pending:' + phone), false);
  assert.equal(p.blobs.size, 0);
  await waitFor(() => p.vault.size === 0);
});

test('旧配对无须重扫，重开只读已核对的缓存，重发未收到结果的操作时编号不变、随机数不同', async t => {
  const old = new Map([[storeKey, JSON.stringify({ phone, token, key: key.toString('base64url') })]]);
  const a = page(t, { old, scan: false, loseWrite: true });
  await waitFor(() => a.ctx.order?.length === 3);
  assert.equal(old.size, 0);
  assert.ok(a.wire.every(x => !x.url.includes('claim')));
  const body = { prompt: '不能明文保存的内容' };
  a.ctx.LoopPhone.request('/flow/jobs', { method: 'POST', body }).catch(() => {});
  const first = await waitFor(() => a.requests.find(r => r.method === 'POST'));
  assert.ok(!a.vault.get('pending:' + phone).includes(body.prompt));
  a.close();
  const b = page(t, { scan: false, vault: a.vault });
  const retry = await waitFor(() => b.requests.find(r => r.method === 'POST'));
  assert.deepEqual(retry, first);
  assert.notEqual(a.sent.at(-1).n, b.sent.at(-1).n);
  assert.equal(b.requests.some(r => r.kind === 'files'), false);
  await waitFor(() => !b.vault.has('pending:' + phone));
});

test('写入超时后明确提示，后台用原编号继续核对，核对时换按钮再点不会多派一单', async t => {
  const holdTimers = new Map([[23456, null]]);
  let attempts = 0;
  const p = page(t, { holdTimers, writeReply: () => {
    if (++attempts === 1) return;
    return { status: 201, body: { id: 'job' } };
  } });
  await waitFor(() => p.ctx.order?.length === 3);
  const send = (body, timeout) => p.ctx.LoopPhone.request('/flow/jobs', { method: 'POST', body, timeout });
  const first = send({ prompt: '只派一次', mode: 'read', via: '首页' }, 23456);
  await waitFor(() => attempts === 1);
  const warning = '不确定有没有成功，请先刷新核对';
  holdTimers.get(23456)();
  await assert.rejects(first, { code: 'timeout', message: warning });
  await assert.rejects(send({ mode: 'read', via: '任务页', prompt: '只派一次' }), { code: 'uncertain', message: warning });
  await waitFor(() => p.get('toasts').children.some(x => x.textContent.includes('已完成')));
  const writes = p.requests.filter(r => r.method === 'POST');
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[1], writes[0]);
  assert.equal(p.vault.has('pending:' + phone), false);
});

test('写入超时后切到后台，回来时已过五分钟，排队核对不能续期或再派单', async t => {
  const holdTimers = new Map([[23456, null]]);
  const p = page(t, { holdTimers, loseWrite: true });
  await waitFor(() => p.ctx.order?.length === 3);
  const request = p.ctx.LoopPhone.request('/flow/jobs', { method: 'POST', body: { prompt: '只派一次' }, timeout: 23456 });
  await waitFor(() => p.requests.some(r => r.method === 'POST'));
  const original = p.vault.get('pending:' + phone);
  p.ctx.document.hidden = true;
  p.hooks.visibilitychange();
  holdTimers.get(23456)();
  await assert.rejects(request, { code: 'timeout' });
  p.advance(301000);
  p.ctx.document.hidden = false;
  p.hooks.visibilitychange();
  await waitFor(() => p.get('toasts').children.some(x => x.textContent.includes('超过五分钟')));
  assert.equal(p.requests.filter(r => r.method === 'POST').length, 1);
  assert.equal(p.vault.get('pending:' + phone), original);
});

test('重开后核对结果不确定、电脑拒绝或没能拿到结果都会在电脑界面上提示', async t => {
  const a = page(t, { loseWrite: true });
  await waitFor(() => a.ctx.order?.length === 3);
  const opts = { method: 'POST', body: { prompt: '查看说明' } };
  a.ctx.LoopPhone.request('/flow/jobs', opts).catch(() => {});
  const first = await waitFor(() => a.requests.find(r => r.method === 'POST'));
  a.close();
  for (const [reply, expected] of [
    [{ status: 409, body: { code: 'uncertain' } }, '不确定有没有成功，请先刷新核对'],
    [{ status: 422, body: { error: '文件找不到了' } }, '文件找不到了'],
    [{ k: 'failed', message: '没能读取上次的记录' }, '没能读取上次的记录'],
    [{ status: 403, body: { code: 'pc_only', error: '请先在电脑上允许这个文件夹' } }, '请先在电脑上允许这个文件夹'],
  ]) {
    const b = page(t, { scan: false, vault: structuredClone(a.vault), writeReply: () => reply });
    await waitFor(() => b.get('toasts').children.some(x => x.textContent.includes(expected)));
    assert.deepEqual(b.requests.filter(r => r.method === 'POST'), [first]);
    if (reply.body?.code === 'uncertain') {
      await assert.rejects(b.ctx.LoopPhone.request('/flow/jobs', opts), { code: 'uncertain' });
      assert.equal(b.requests.length, 1);
    }
    b.close();
  }
});

test('App 只有三个存储方法也能按清单清旧文件，下载写入中吊销不会把缓存写回来', async t => {
  const stale = 'ui:' + hash('旧文件');
  const vault = new Map([[stale, '旧文件'], ['ui-index', [stale]], ['other', '保留']]);
  let finish;
  const store = {
    get: async k => vault.get(k), delete: async k => vault.delete(k),
    async set(k, value) {
      if (k === 'ui:' + hash(assets['app.js'])) await new Promise(resolve => { finish = resolve; });
      vault.set(k, value);
    },
  };
  const p = page(t, { store });
  await waitFor(() => finish);
  assert.ok(!vault.has(stale));
  assert.deepEqual([...vault.get('ui-index')].sort(), manifest.map(f => 'ui:' + f.sha256).sort());
  p.revoke();
  await waitFor(() => !vault.has(storeKey));
  finish();
  await waitFor(() => vault.size === 1);
  assert.equal(vault.get('other'), '保留');
  assert.equal(p.ctx.order, undefined);
});

test('简版等到电脑上线时只重试一次新版握手，配对不变，记录出错时直接说明要重新配对', async t => {
  const p = page(t, { online: false });
  await waitFor(() => p.get('simple').textContent.includes('简版'));
  const probes = () => p.sent.filter(m => m.op === 'hello' && m.ui);
  assert.equal(probes().length, 1);
  p.computer(true, false);
  await waitFor(() => p.ctx.order?.length === 3);
  assert.equal(probes().length, 2);
  assert.notEqual(probes()[0].ref, probes()[1].ref);
  assert.equal(p.wire.filter(x => x.url.includes('/claim')).length, 1);
  await p.ctx.LoopPhone.request('/flow/summary');
  assert.equal(probes().length, 2);
  const bad = page(t, { pairError: true });
  await waitFor(() => bad.get('pair-msg').textContent.includes('请在电脑上重新配对'));
  assert.equal(bad.ctx.LoopPhone, undefined);
});

test('手机按实际字节限制云端回包，长度头缺失或虚报时也会中止超出 2 MiB 的读取', async t => {
  for (const headers of [{}, { 'content-length': '32' }, { 'content-length': String((2 << 20) + 1) }]) {
    let cancelled = false, chunks = 0;
    const p = page(t, { claim: () => new Response(new ReadableStream({
      pull(c) { chunks++; c.enqueue(Buffer.alloc(512 * 1024)); },
      cancel() { cancelled = true; },
    }), { headers }) });
    await waitFor(() => p.get('pair-msg').textContent.includes('太大'));
    assert.ok(cancelled && chunks <= 6);
    assert.equal(p.vault.size, 0);
  }
});

test('网页默认存储等事务完成再清旧配对，重开可用，记录操作失败时不能发出写请求', async t => {
  const old = new Map([[storeKey, JSON.stringify({ phone, token, key: key.toString('base64url') })]]);
  const stale = 'ui:' + '1'.repeat(64);
  const data = new Map([[stale, '升级前的旧文件']]);
  let first = true, commit;
  // 只模拟 IndexedDB 的异步事务边界，走真实的网页版存取、密钥迁移和缓存代码。
  const indexedDB = { open() {
    const r = { result: {
      createObjectStore(name) { assert.equal(name, 'local'); },
      transaction(name, mode) {
        assert.equal(name, 'local');
        const tx = { objectStore: () => ({
          getAllKeys() {
            assert.equal(mode, 'readonly');
            setImmediate(() => tx.oncomplete());
            return { result: [...data.keys()] };
          },
          get(k) {
            assert.equal(mode, 'readonly');
            setImmediate(() => tx.oncomplete());
            return { result: structuredClone(data.get(k)) };
          },
          put(value, k) {
            assert.equal(mode, 'readwrite');
            const copy = structuredClone(value);
            const save = () => { data.set(k, copy); tx.oncomplete(); };
            if (k === storeKey) commit = save;
            else if (k.startsWith('pending:')) setImmediate(() => tx.onabort());
            else setImmediate(save);
            return { result: k };
          },
          delete(k) { setImmediate(() => { data.delete(k); tx.oncomplete(); }); return {}; },
        }) };
        return tx;
      },
    } };
    setImmediate(() => { if (first) r.onupgradeneeded(); first = false; r.onsuccess(); });
    return r;
  } };
  const p = page(t, { scan: false, old, indexedDB });
  await waitFor(() => commit);
  assert.ok(old.has(storeKey));
  assert.equal(data.has(storeKey), false);
  commit();
  await waitFor(() => p.ctx.order?.length === 3);
  assert.equal(old.has(storeKey), false);
  assert.equal(data.has(stale), false);
  assert.equal(data.size, manifest.length + 1);
  await assert.rejects(crypto.webcrypto.subtle.exportKey('raw', data.get(storeKey).key));
  p.close();
  const reopened = page(t, { scan: false, old, indexedDB });
  await waitFor(() => reopened.ctx.order?.length === 3);
  assert.equal(reopened.requests.length, 0);
  await assert.rejects(reopened.ctx.LoopPhone.request('/flow/jobs', { method: 'POST', body: { prompt: '改一下' } }), /没有发出/);
  assert.equal(reopened.requests.length, 0);
  reopened.revoke();
  await waitFor(() => data.size === 0);
});

test('文件校验不通过不执行任何界面脚本，回到简版只允许查看，包含已有普通待批单', async t => {
  const p = page(t, { broken: true });
  await waitFor(() => p.get('simple').textContent.includes('只能查看') && p.get('runs').children.length);
  assert.equal(p.ctx.order, undefined);
  assert.equal(p.ctx.LoopPhone, undefined);
  assert.match(p.get('simple').textContent, /对不上/);
  assert.equal(p.sent.filter(m => m.op === 'hello').at(-1).ui, undefined);
  p.get('runs').children[0].children[0].onclick();
  await waitFor(() => p.get('j-status').textContent.includes('等你批准'));
  for (const action of ['b-approve', 'b-rework', 'b-cancel']) {
    assert.ok(p.get(action).hidden);
    p.get(action).onclick();
  }
  assert.deepEqual(p.sent.map(m => m.op), ['hello', 'request', 'hello', 'open']);
  p.computer(false);
  await waitFor(() => p.get('board-at').textContent.includes('不在线'));
  p.computer(true);
  await waitFor(() => !p.get('board-at').textContent);
  assert.equal(p.sent.filter(m => m.op === 'hello' && m.ui).length, 1);
  assert.equal(p.ctx.order, undefined);
});

test('老电脑只回旧看板时自动用简版，保留原有操作，不重新配对', async t => {
  const p = page(t, { legacy: true });
  await waitFor(() => p.get('simple').textContent.includes('简版') && p.get('runs').children.length);
  assert.equal(p.ctx.LoopPhone, undefined);
  p.get('runs').children[0].children[0].onclick();
  await waitFor(() => p.get('j-status').textContent.includes('等你批准'));
  assert.equal(p.get('b-approve').hidden, false);
  assert.equal(p.wire.filter(i => i.url.includes('claim')).length, 1);
  assert.ok(p.vault.get(storeKey).key);
});

test('简版顶部提示带「重新连接完整版」：点了重新走带 ui 的握手、不重新配对；挂载跑过一半时整页重开（E3）', async t => {
  const p = page(t, { legacy: true });
  await waitFor(() => p.get('simple').textContent.includes('简版') && p.get('runs').children.length);
  const retry = () => p.get('simple').children.find(c => c.className === 'retry');
  assert.equal(retry()?.textContent, '重新连接完整版');
  assert.equal(retry().type, 'button');
  const probes = () => p.sent.filter(m => m.op === 'hello' && m.ui);
  assert.equal(probes().length, 1);
  p.computer(true, false); // 电脑一直在线（不会触发「重新上线」那条自动重连），只是这次送来了新版界面
  retry().onclick();
  assert.equal(p.get('simple').hidden, true, '重连期间收起简版提示');
  assert.match(p.get('pair-msg').textContent, /正在重新连接/);
  await waitFor(() => p.ctx.order?.length === 3);
  assert.equal(probes().length, 2);
  assert.notEqual(probes()[0].ref, probes()[1].ref);
  assert.equal(p.wire.filter(x => x.url.includes('/claim')).length, 1, '不重新配对');

  // 完整界面的脚本已经跑过一半才失败：旧计时器可能还在，按钮改成整页重开
  const f = page(t, { failScript: true });
  await waitFor(() => f.get('simple').textContent.includes('只能查看') && f.get('runs').children.length);
  let reloaded = 0;
  f.ctx.location.reload = () => { reloaded++; };
  const before = f.sent.length;
  f.get('simple').children.find(c => c.className === 'retry').onclick();
  assert.equal(reloaded, 1);
  assert.equal(f.sent.length, before, '整页重开前不在旧页面上再握手');
});

test('界面中途被浏览器拦截后回到只读简版，已启动的脚本不能改走明文请求', async t => {
  const p = page(t, { failScript: true });
  await waitFor(() => p.get('simple').textContent.includes('只能查看') && p.get('runs').children.length);
  assert.deepEqual(Array.from(p.ctx.order), ['1']);
  assert.equal(p.blobs.size, 0);
  await assert.rejects(p.ctx.LoopPhone.request('/api/vps/flow/status'));
  assert.ok(p.wire.every(x => x.url.startsWith('/v1/relay/')));
});

test('脚本顶层异常仍触发加载完成时也要停下，缺清单文件时不保留任何临时地址', async t => {
  const p = page(t, { failScript: 'runtime' });
  await waitFor(() => p.get('simple').textContent.includes('只能查看'));
  assert.deepEqual(Array.from(p.ctx.order), ['1']);
  assert.equal(p.hooks.error, undefined);
  const files = new Map([['index.html', Buffer.from(assets['index.html'])], ['app.js', Buffer.from(assets['app.js'])]]);
  assert.throws(() => p.ctx.LoopPhoneShell.prepare(files), { code: 'integrity' });
  assert.equal(p.blobs.size, 0);
  assert.ok(p.wire.every(x => x.url.startsWith('/v1/relay/')));
});

test('大视频用 Range 逐段播放，首段可用时不用等最后一段，换文件或关预览会停，卡住能报错', async () => {
  const CHUNK = 384 * 1024;
  const file = Buffer.alloc(CHUNK * 7 + 33);
  Buffer.from('ftyp....moov....mvex....avcC\x01\x64\x00\x1f....mp4a....moof', 'latin1').copy(file);
  let ms, watch, url, err;
  const starts = [], pieces = [];
  const events = {};
  class Source {
    constructor() { ms = this; this.readyState = 'open'; }
    static isTypeSupported(type) { return type === 'video/mp4; codecs="avc1.64001f, mp4a.40.2"'; }
    addEventListener(k, f) { events[k] = f; }
    addSourceBuffer() {
      return { addEventListener(k, f) { events[k] = f; }, buffered: { length: 0 }, appendBuffer(b) { pieces.push(Buffer.from(b)); } };
    }
    endOfStream() { this.readyState = 'ended'; }
  }
  const ctx = vm.createContext({ MediaSource: Source, LoopPhoneShell: {}, TextDecoder, Uint8Array, Blob,
    URL: { createObjectURL(obj) { assert.equal(obj, ms); url = 'blob:phone'; return url; }, revokeObjectURL(s) { if (url === s) url = null; } },
    setTimeout(f) { watch = f; }, clearTimeout() { watch = null; },
  });
  vm.runInContext(script('m-media.js'), ctx);
  let tag = 'one';
  const { mediaURL } = ctx.LoopPhoneShell.media(async (path, { headers, signal, timeout }) => {
    assert.equal(signal.aborted, false);
    assert.equal(path, '/api/media/file?project=x&path=test.mp4');
    assert.ok(timeout > 0 && timeout <= 30000);
    const [, a, b] = /bytes=(\d+)-(\d+)/.exec(headers.range);
    const start = Number(a), end = Math.min(file.length, Number(b) + 1);
    starts.push(start);
    return new Response(file.subarray(start, end), { status: 206, headers: { etag: tag, 'content-type': 'video/mp4',
      'content-range': 'bytes ' + start + '-' + (end - 1) + '/' + file.length } });
  });
  const open = signal => mediaURL('/api/media/file?project=x&path=test.mp4', 'video', { signal, fail: e => { err = e; } });
  const c = new AbortController();
  assert.equal(await open(c.signal), 'blob:phone');
  assert.deepEqual(starts, [0]);
  events.sourceopen();
  assert.equal(pieces.length, 1);
  assert.ok(pieces[0].length < file.length);
  for (let i = 0; i < 8; i++) await events.updateend();
  assert.deepEqual(starts, Array.from({ length: 8 }, (_, i) => i * CHUNK));
  assert.equal(ms.readyState, 'ended');
  assert.deepEqual(Buffer.concat(pieces), file);
  assert.equal(watch, null);
  c.abort();
  assert.equal(url, null);

  const close = new AbortController();
  await open(close.signal); events.sourceopen();
  close.abort(); const n = starts.length;
  await events.updateend();
  assert.equal(starts.length, n);
  assert.equal(err, undefined);
  await open(new AbortController().signal); events.sourceopen();
  tag = 'different'; await events.updateend();
  assert.match(err.message, /打不开/);
  err = null;
  await open(new AbortController().signal);
  watch();
  assert.match(err.message, /网络/);
});

test('长视频前段丢掉后往回拖或播完重播，清空缓冲从头再拉，不会卡死', async () => {
  const CHUNK = 384 * 1024;
  const file = Buffer.alloc(CHUNK * 4 + 33);
  Buffer.from('ftyp....moov....mvex....avcC\x01\x64\x00\x1f....mp4a....moof', 'latin1').copy(file);
  let ms, err, aborts = 0;
  const starts = [], pieces = [], removed = [], bev = {}, eev = {};
  let ranges = [];
  const buffer = {
    updating: false,
    get buffered() { return { length: ranges.length, start: i => ranges[i][0], end: i => ranges[i][1] }; },
    addEventListener(k, f) { bev[k] = f; },
    appendBuffer(b) { pieces.push(Buffer.from(b)); },
    remove(a, b) { removed.push([a, b]); if (ms.readyState === 'ended') ms.readyState = 'open'; },
    abort() { aborts++; },
  };
  class Source {
    constructor() { ms = this; this.readyState = 'open'; }
    static isTypeSupported() { return true; }
    addEventListener(k, f) { bev[k] = f; }
    addSourceBuffer() { return buffer; }
    endOfStream() { this.readyState = 'ended'; }
  }
  const element = { currentTime: 0, paused: false, autoplay: true,
    addEventListener(k, f) { eev[k] = f; }, removeEventListener(k) { delete eev[k]; } };
  const ctx = vm.createContext({ MediaSource: Source, LoopPhoneShell: {}, TextDecoder, Uint8Array, Blob,
    URL: { createObjectURL() { return 'blob:phone'; }, revokeObjectURL() {} },
    setTimeout() { return 1; }, clearTimeout() {},
  });
  vm.runInContext(script('m-media.js'), ctx);
  const { mediaURL } = ctx.LoopPhoneShell.media(async (path, { headers }) => {
    const [, a, b] = /bytes=(\d+)-(\d+)/.exec(headers.range);
    const start = Number(a), end = Math.min(file.length, Number(b) + 1);
    starts.push(start);
    return new Response(file.subarray(start, end), { status: 206, headers: { etag: 'one', 'content-type': 'video/mp4',
      'content-range': 'bytes ' + start + '-' + (end - 1) + '/' + file.length } });
  });
  const ctl = new AbortController();
  await mediaURL('/api/media/file?path=long.mp4', 'video', { element, signal: ctl.signal, fail: e => { err = e; } });
  bev.sourceopen();
  await bev.updateend();
  assert.deepEqual(starts, [0, CHUNK]);

  // 在已缓冲的范围里拖动：不重拉
  ranges = [[30, 70]]; element.currentTime = 31;
  eev.seeking();
  assert.equal(removed.length, 0);

  // 拖回已丢掉的前段：解析器复位、清空缓冲、从文件开头再拉
  element.currentTime = 5;
  eev.seeking();
  assert.equal(aborts, 1);
  assert.deepEqual(removed, [[0, 70]]);
  ranges = [];
  await bev.updateend();
  assert.equal(starts.at(-1), 0);
  assert.deepEqual(pieces.at(-1), file.subarray(0, CHUNK));

  // 读完收尾后，播完重播：媒体源从 ended 回到 open 再接着拉
  while (ms.readyState !== 'ended') await bev.updateend();
  assert.equal(starts.at(-1), CHUNK * 4);
  ranges = [[30, 90]]; element.currentTime = 0;
  eev.seeking();
  assert.equal(aborts, 1, '读完时解析器在文件末尾，不用复位');
  assert.equal(ms.readyState, 'open');
  ranges = [];
  await bev.updateend();
  assert.equal(starts.at(-1), 0);
  assert.equal(err, undefined);

  ctl.abort();
  assert.equal(eev.seeking, undefined, '关预览后不再听拖动');
});

test('电脑离线和反复取消下载时不会让请求占满中转队列，重新上线后恢复', async t => {
  const ctx = vm.createContext({ TextEncoder, TextDecoder, crypto: crypto.webcrypto, Uint8Array, ArrayBuffer, Blob, btoa, atob, Headers,
    setTimeout, clearTimeout });
  vm.runInContext(script('m-channel.js'), ctx);
  let sends = 0;
  const c = ctx.LoopPhoneShell.channel({ tiers, send: async () => { sends++; } });
  t.after(() => c.stop());
  c.link(false);
  await assert.rejects(c.request('/flow/job?id=first'), { code: 'offline' });
  assert.equal(sends, 0);
  c.link(true);
  for (let i = 0; i < 2; i++) {
    const ctl = new AbortController();
    const req = c.request('/flow/job?id=' + i, { signal: ctl.signal });
    await waitFor(() => sends > i);
    ctl.abort(); await assert.rejects(req, { name: 'AbortError' });
  }
  await assert.rejects(c.request('/flow/job?id=last'), { code: 'offline' });
  assert.equal(sends, 2);
  c.link(false); c.link(true);
  const last = c.request('/flow/job?id=back');
  await waitFor(() => sends === 3);
  c.stop(); await assert.rejects(last, { code: 'revoked' });
});

test('大图片分段取完再显示，普通长视频只读片头取封面，播放器不回应时有提示', async () => {
  const file = crypto.randomBytes(3 << 20);
  file.write('ftyp....moov....mdat', 'latin1');
  let next, blob, failure;
  const ctx = vm.createContext({ LoopPhoneShell: {}, TextDecoder, Uint8Array, Blob,
    URL: { createObjectURL(value) { blob = value; return 'blob:local'; }, revokeObjectURL() { blob = null; } },
    setTimeout(fn) { next = fn; return 1; }, clearTimeout() { next = null; },
  });
  vm.runInContext(script('m-media.js'), ctx);
  let count = 0;
  const { mediaURL } = ctx.LoopPhoneShell.media(async (path, opts) => {
    if (!opts.headers) return new Response('', { status: 413 });
    const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(opts.headers.range);
    const start = Number(a), end = Math.min(file.length, Number(b) + 1);
    count++;
    return new Response(file.subarray(start, end), { status: 206, headers: { etag: 'first',
      'content-type': path === 'image' ? 'image/jpeg' : 'video/mp4', 'content-range': 'bytes ' + a + '-' + (end - 1) + '/' + file.length } });
  });
  const ctl = new AbortController(), element = new EventTarget();
  assert.equal(await mediaURL('image', 'image', { element, signal: ctl.signal, fail: e => { failure = e; } }), 'blob:local');
  assert.ok(count > 1);
  assert.deepEqual(Buffer.from(await blob.arrayBuffer()), file);
  assert.equal(blob.type, 'image/jpeg');
  assert.ok(next); next();
  assert.match(failure.message, /打不开/);
  ctl.abort();
  assert.equal(blob, null); assert.equal(next, null);
  count = 0;
  await mediaURL('video', 'video', { thumbnail: true });
  assert.equal(count, 1);
  assert.ok(blob.size < file.length);
  await assert.rejects(mediaURL('video', 'video'), /打不开/);
});

test('切到后台不抢发新请求，回来续收原编号，写操作前后的两次读不能合并', async t => {
  const ctx = vm.createContext({ TextEncoder, TextDecoder, crypto: crypto.webcrypto, Uint8Array, ArrayBuffer, Blob, btoa, atob, Headers,
    setTimeout, clearTimeout });
  vm.runInContext(script('m-channel.js'), ctx);
  const sent = [];
  const c = ctx.LoopPhoneShell.channel({ tiers, send: async (_, m) => sent.push(m) });
  t.after(() => c.stop());
  const answer = (i, body) => {
    const { data, rid } = sent[i], [{ id }] = JSON.parse(Buffer.from(data, 'base64'));
    const out = Buffer.from(JSON.stringify([{ id, status: 200, body }]));
    c.take({ k: 'response', rid, part: 0, size: out.length, sha256: hash(out), data: out.toString('base64') });
  };
  const old = c.request('/flow/summary');
  const same = c.request('/flow/summary');
  const write = c.request('/flow/jobs', { method: 'POST', body: { prompt: '看看' } });
  const fresh = c.request('/flow/summary');
  await waitFor(() => sent.length === 1);
  c.pause(true);
  await new Promise(setImmediate);
  assert.equal(sent.length, 1);
  answer(0, 1);
  assert.equal(await old, 1);
  assert.equal(await same, 1);
  assert.equal(sent.length, 1);
  c.pause(false);
  await waitFor(() => sent.length === 2);
  c.pause(true);
  c.pause(false);
  await new Promise(setImmediate);
  assert.equal(sent.length, 2);
  answer(1, '已派单');
  assert.equal(await write, '已派单');
  await waitFor(() => sent.length === 3);
  answer(2, 2);
  assert.equal(await fresh, 2);
});

test('排队的写入保留点击时的正文，过大的操作不落入待重发记录，没收到回复时能靠电脑再次取件恢复', async t => {
  const ctx = vm.createContext({ TextEncoder, TextDecoder, crypto: crypto.webcrypto, Uint8Array, ArrayBuffer, Blob, btoa, atob, Headers,
    setTimeout, clearTimeout });
  vm.runInContext(script('m-channel.js'), ctx);
  const sent = [], saved = [];
  const c = ctx.LoopPhoneShell.channel({ tiers, send: async (op, x) => sent.push(x), remember: rows => saved.push(...rows) });
  t.after(() => c.stop());
  await assert.rejects(c.fetch('/flow/jobs', { method: 'POST', body: new Blob([Buffer.alloc(13 << 20)]) }), { code: 'too_large' });
  assert.equal(saved.length, 0);
  const body = { prompt: '首先', recipe: { files: ['第一个'] } };
  c.link(true, 10000);
  for (let i = 0; i < 2; i++) {
    const abort = new AbortController();
    const op = c.request('/flow/jobs', { method: 'POST', body, signal: abort.signal });
    body.prompt = '变了'; body.recipe.files[0] = '第二个';
    await waitFor(() => sent.length > i);
    abort.abort(); await assert.rejects(op, { name: 'AbortError' });
  }
  assert.equal(saved[0].body.prompt, '首先');
  assert.equal(saved[0].body.recipe.files[0], '第一个');
  await assert.rejects(c.request('/flow/job?id=no-space'), { code: 'offline' });
  c.link(true, 12345);
  const resumed = c.request('/flow/job?id=retry');
  await waitFor(() => sent.length === 3);
  c.stop();
  await assert.rejects(resumed, { code: 'revoked' });
});
