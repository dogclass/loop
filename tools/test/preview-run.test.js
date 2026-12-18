'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const perfLimit = require('./perf-limit.js'); // 墙钟性能上限只在 VPS 全量里卡
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { connect } = require('../../remote/test/fixtures/http-wire.js');
const { windowHtml, frameSources, proxyPolicy } = require('../../local/window-content.js');
const {
  MAX_TICKETS,
  TICKET_TTL_MS,
  MAX_HTML_BYTES,
  PREVIEW_CSP,
  PERMISSIONS_POLICY,
  GUARD_SCRIPT,
  previewHeaders,
  injectGuardScript,
  checkRequestGuard,
  validatePreviewRequest,
  createPreviewRun,
} = require('../../local/preview-run.js');
const featuresMod = require('../../remote/features.js');
const flowFile = require('../../remote/flow-file.js');
const codeView = require('../../remote/code-view.js');

const EXPECTED_PREVIEW_CSP = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-src 'none'; child-src 'none'; worker-src 'none'; object-src 'none'; manifest-src 'none'; webrtc 'block'";

function parseCsp(policy) {
  const map = new Map();
  for (const part of String(policy || '').split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const sp = trimmed.search(/\s/);
    if (sp < 0) map.set(trimmed, []);
    else map.set(trimmed.slice(0, sp), trimmed.slice(sp + 1).trim().split(/\s+/));
  }
  return map;
}

function allowedByFrameSrc(policy, pageOrigin, targetUrl) {
  const list = parseCsp(policy).get('frame-src') || [];
  const u = new URL(targetUrl, pageOrigin);
  if (list.includes("'self'") && u.origin === pageOrigin) return true;
  return list.includes(u.origin);
}

function tmpDir(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-preview-run-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('windowHtml 保留原有 CSP 的每一个字符，并按版本、功能与实际配置端口生成精确 frame-src', () => {
  const sample = Buffer.from('<!doctype html><html><head><script src="app.js"></script></head><body></body></html>');
  const base = windowHtml(sample);
  const m = base.policy.match(/^script-src 'nonce-([A-Za-z0-9+/=]+)'; base-uri 'none'; object-src 'none'; form-action 'none'; frame-ancestors 'none'; frame-src 'self'$/);
  assert.ok(m, '基础 CSP 与既有指令必须一字不差：' + base.policy);
  assert.ok(base.body.includes(`<script nonce="${m[1]}" src="app.js"></script>`));
  assert.match(proxyPolicy, /^sandbox; default-src 'none'; form-action 'none'; frame-ancestors 'none'$/);

  const host = 'vpsc-0123456789abcdef0123456789abcdef.localhost';
  const loopOrigin = `http://${host}:3920`;
  const loopFrames = frameSources({
    loop: true,
    localControl: true,
    features: featuresMod.enabled('loop'),
    localPorts: { agent: 37690, ttyd: 17681, stream: 16081, novnc: 16080, workbench: 13001 },
    host,
  });
  assert.deepEqual(loopFrames, ["'self'"]);
  const loopDoc = windowHtml(sample, { frameSrc: loopFrames });
  assert.ok(allowedByFrameSrc(loopDoc.policy, loopOrigin, `${loopOrigin}/preview-run/${'a'.repeat(64)}`), '回环放行同源试运行框');
  assert.equal(allowedByFrameSrc(loopDoc.policy, loopOrigin, `http://${host}:17681/_vpsc/open/`), false, '回环不放行终端端口');
  assert.equal(allowedByFrameSrc(loopDoc.policy, loopOrigin, 'https://example.invalid/'), false, '回环拦截外站');
  assert.doesNotMatch(loopDoc.policy, /\b(?:blob:|data:)\b/, '回环不放开 blob:/data:');

  // 3900 个人控制台默认端口：逐个核对盘点出来的 4 个现有框（终端、视频桌面、兼容桌面、工作台）
  const p3900Origin = `http://${host}:3900`;
  const p3900Ports = { agent: 17690, ttyd: 17681, stream: 16081, novnc: 16080, workbench: 13001 };
  const p3900Frames = frameSources({
    loop: false,
    localControl: false,
    features: featuresMod.enabled('personal'),
    localPorts: p3900Ports,
    host,
  });
  assert.deepEqual(p3900Frames, [
    "'self'",
    `http://${host}:17681`,
    `http://${host}:16081`,
    `http://${host}:16080`,
    `http://${host}:13001`,
  ]);
  const p3900Doc = windowHtml(sample, { frameSrc: p3900Frames });
  const existing3900Frames = [
    ['3900 终端', `http://${host}:17681/_vpsc/open/?arg=shell`],
    ['3900 视频桌面', `http://${host}:16081/_vpsc/open/`],
    ['3900 兼容桌面', `http://${host}:16080/_vpsc/open/viewer.html?v=3#pw=x`],
    ['3900 工作台（带登录）', `http://${host}:13001/vpsc-login.html#t=tok&tp=17681`],
    ['3900 工作台（根路径）', `http://${host}:13001/`],
    ['主服务试运行框', `${p3900Origin}/preview-run/${'b'.repeat(64)}`],
  ];
  for (const [label, url] of existing3900Frames) {
    assert.equal(allowedByFrameSrc(p3900Doc.policy, p3900Origin, url), true, `${label} 必须在 frame-src 名单内`);
  }
  for (const blocked of [
    `http://${host}:17690/`,
    `http://${host}:9999/`,
    'http://127.0.0.1:17681/',
    'https://example.invalid/',
  ]) {
    assert.equal(allowedByFrameSrc(p3900Doc.policy, p3900Origin, blocked), false, `未登记来源应被拦截：${blocked}`);
  }

  // 自定义端口：从实际配置算，不写死
  const customPorts = { ttyd: 18681, stream: 18081, novnc: 18080, workbench: 18001 };
  const customDoc = windowHtml(sample, {
    frameSrc: frameSources({ loop: false, localControl: false, features: featuresMod.enabled('personal'), localPorts: customPorts, host }),
  });
  for (const port of [18681, 18081, 18080, 18001]) {
    assert.equal(allowedByFrameSrc(customDoc.policy, p3900Origin, `http://${host}:${port}/`), true);
  }
  for (const oldPort of [17681, 16081, 16080, 13001]) {
    assert.equal(allowedByFrameSrc(customDoc.policy, p3900Origin, `http://${host}:${oldPort}/`), false);
  }

  // 3910 发行版端口
  const prodPorts = { ttyd: 27681, stream: 26081, novnc: 26080, workbench: 23001 };
  const prodFrames = frameSources({ loop: false, localControl: false, features: featuresMod.enabled('product'), localPorts: prodPorts, host });
  assert.deepEqual(prodFrames, [
    "'self'",
    `http://${host}:27681`,
    `http://${host}:26081`,
    `http://${host}:26080`,
    `http://${host}:23001`,
  ]);

  // 功能开关控制：未启用桌面时不加桌面端口；未启用终端时不加终端和工作台端口；localControl 时只留 'self'
  assert.deepEqual(
    frameSources({ loop: false, localControl: false, features: { term: true, desktop: false }, localPorts: p3900Ports, host }),
    ["'self'", `http://${host}:17681`, `http://${host}:13001`],
  );
  assert.deepEqual(
    frameSources({ loop: false, localControl: false, features: { term: false, desktop: true }, localPorts: p3900Ports, host }),
    ["'self'", `http://${host}:16081`, `http://${host}:16080`],
  );
  assert.deepEqual(
    frameSources({ loop: false, localControl: true, features: { term: true, desktop: true }, localPorts: p3900Ports, host }),
    ["'self'"],
  );

  // 非法 host / 注入字符串不能混进 CSP
  const injected = windowHtml(sample, {
    frameSrc: ["'self'", "https://evil.invalid", "http://127.0.0.1:80; script-src 'unsafe-inline'", 'blob:', 'data:'],
  });
  assert.match(injected.policy, /;\s*frame-src 'self'$/);
  assert.deepEqual(
    frameSources({ loop: false, localControl: false, features: { term: true, desktop: true }, localPorts: p3900Ports, host: 'bad host;x' }),
    ["'self'"],
  );
});

test('开票参数校验：支持 Flow/Code 的 .html/.htm，拒绝非法路径、非 HTML 后缀与不支持的类型', () => {
  const flowOk = validatePreviewRequest({ kind: 'flow', id: 'j_100', path: 'pages/Demo.HTML' });
  assert.equal(flowOk.ok, true);
  assert.equal(flowOk.agentPath, '/flow/file?id=j_100&path=pages%2FDemo.HTML');

  const codeOk = validatePreviewRequest({ kind: 'code', id: 'cs_abc12345', path: 'index.htm' });
  assert.equal(codeOk.ok, true);
  assert.equal(codeOk.agentPath, '/flow/code/file?id=cs_abc12345&path=index.htm');

  for (const badKind of ['chat', 'markdown', 'snippet', 'media', '', null, 123]) {
    const r = validatePreviewRequest({ kind: badKind, id: 'j1', path: 'a.html' });
    assert.equal(r.ok, false);
    assert.equal(r.status, 400);
    assert.match(r.error, /这类文件不支持试运行/);
    assert.equal(r.code, 'UNSUPPORTED_TYPE');
  }

  for (const badExt of ['a.svg', 'a.md', 'a.js', 'a.png', 'a.txt', 'a.xhtml', 'a.html.txt', '.html', 'dir/.htm', 'README']) {
    const r = validatePreviewRequest({ kind: 'flow', id: 'j1', path: badExt });
    assert.equal(r.ok, false, badExt);
    assert.equal(r.status, 400);
    assert.match(r.error, /这类文件不支持试运行/);
    assert.equal(r.code, 'UNSUPPORTED_TYPE');
  }

  for (const badPath of ['', '../a.html', 'a/../b.html', '/etc/a.html', 'a\\b.html', 'C:/a.html', 'a/./b.html', '.git/a.html', 'a//b.html', 'a\0b.html']) {
    const r = validatePreviewRequest({ kind: 'code', id: 'cs123456', path: badPath });
    assert.equal(r.ok, false, badPath);
    assert.equal(r.status, 400);
    assert.match(r.error, /文件路径无效/);
  }
  assert.equal(validatePreviewRequest({ kind: 'code', id: 'cs123456', path: 'con/a.html' }, { platformName: 'win32' }).ok, false);
  assert.equal(validatePreviewRequest({ kind: 'code', id: 'cs123456', path: 'nul.html' }, { platformName: 'win32' }).ok, false);
  assert.equal(validatePreviewRequest({ kind: 'code', id: '', path: 'a.html' }).ok, false);
  assert.equal(validatePreviewRequest({ kind: 'code', id: ' bad ', path: 'a.html' }).ok, false);
  assert.equal(validatePreviewRequest(null).ok, false);
});

test('票据存储：256 位随机票据、1 MiB 上限、5 分钟不用作废、同文件新票作废旧票、最多 8 张 LRU 淘汰', async () => {
  let clock = 1_700_000_000_000;
  const store = createPreviewRun({ now: () => clock });
  assert.equal(store.maxTickets, 8);
  assert.equal(store.ttlMs, 5 * 60 * 1000);
  assert.equal(store.maxBytes, 1 << 20);

  // 1 MiB 边界（精确 1,048,576 字节通过，多 1 字节返回 413）
  const exactHtml = 'a'.repeat(MAX_HTML_BYTES);
  const okMax = await store.issue(
    { kind: 'flow', id: 'j1', path: 'big.html' },
    { readFile: async () => ({ path: 'big.html', kind: 'text', mime: 'text/html', sha256: '1'.repeat(64), text: exactHtml }) },
  );
  assert.equal(okMax.status, 200);
  assert.match(okMax.body.ticket, /^[0-9a-f]{64}$/, '随机票据应为 256 位十六进制（>= 128 位）');
  assert.equal(okMax.body.url, '/preview-run/' + okMax.body.ticket);

  const overMax = await store.issue(
    { kind: 'flow', id: 'j1', path: 'too-big.html' },
    { readFile: async () => ({ path: 'too-big.html', kind: 'text', mime: 'text/html', sha256: '2'.repeat(64), text: exactHtml + 'x' }) },
  );
  assert.equal(overMax.status, 413);

  // 非文本内容（例如伪装成 .html 的二进制或图片）返回「这类文件不支持试运行」
  const binary = await store.issue(
    { kind: 'flow', id: 'j1', path: 'fake.html' },
    { readFile: async () => ({ path: 'fake.html', kind: 'binary', mime: 'application/octet-stream', size: 12 }) },
  );
  assert.equal(binary.status, 400);
  assert.match(binary.body.error, /这类文件不支持试运行/);

  // 同一文件开新票，旧票立即作废；不同 kind（flow vs code）同名文件互不顶掉
  const codeSame = await store.issue(
    { kind: 'code', id: 'j1', path: 'big.html' },
    { readFile: async () => ({ path: 'big.html', kind: 'text', mime: 'text/html', sha256: '3'.repeat(64), text: '<p>code</p>' }) },
  );
  assert.equal(codeSame.status, 200);
  assert.notEqual(codeSame.body.ticket, okMax.body.ticket);
  assert.ok(store.get(okMax.body.ticket), '不同来源类型的同名文件不应互相作废');

  const flowRenew = await store.issue(
    { kind: 'flow', id: 'j1', path: 'big.html' },
    { readFile: async () => ({ path: 'big.html', kind: 'text', mime: 'text/html', sha256: '4'.repeat(64), text: '<p>v2</p>' }) },
  );
  assert.equal(flowRenew.status, 200);
  assert.equal(store.get(okMax.body.ticket), null, '同一文件旧票必须立即作废');
  assert.ok(store.get(flowRenew.body.ticket), '新票可用');

  // 5 分钟不用作废；中途使用刷新闲置计时
  clock += TICKET_TTL_MS - 1;
  assert.ok(store.get(flowRenew.body.ticket), '未满 5 分钟仍可用并刷新使用时间');
  assert.ok(store.get(codeSame.body.ticket), '未满 5 分钟仍可用');
  clock += 1000;
  assert.ok(store.get(flowRenew.body.ticket), '刚使用过的票据在 1 秒后仍可用');
  clock += TICKET_TTL_MS;
  assert.equal(store.get(flowRenew.body.ticket), null, '满 5 分钟未用自动作废');
  assert.equal(store.get(codeSame.body.ticket), null);
  assert.equal(store.size(), 0);

  // 同时最多 8 张票：第 9 张淘汰最久未使用的；刷新第 1 张后再开第 9 张则淘汰第 2 张
  store.clear();
  const issued = [];
  for (let i = 1; i <= MAX_TICKETS; i++) {
    clock += 10;
    const r = await store.issue(
      { kind: 'flow', id: 'j' + i, path: `p${i}.html` },
      { readFile: async () => ({ path: `p${i}.html`, kind: 'text', mime: 'text/html', text: `<p>${i}</p>` }) },
    );
    assert.equal(r.status, 200);
    issued.push(r.body.ticket);
  }
  assert.equal(store.size(), 8);
  // 访问第 1 张，使其变为最近使用
  clock += 10;
  assert.ok(store.get(issued[0]));
  // 重开第 3 张（同一文件），不应挤掉其他任何票
  clock += 10;
  const renewed3 = await store.issue(
    { kind: 'flow', id: 'j3', path: 'p3.html' },
    { readFile: async () => ({ path: 'p3.html', kind: 'text', mime: 'text/html', text: '<p>3b</p>' }) },
  );
  assert.equal(store.size(), 8);
  assert.equal(store.get(issued[2]), null);
  assert.ok(store.get(issued[1]), '同文件重开不应误淘汰第 2 张');
  // 此时 issued[3] 是最久未使用的（issued[0]、issued[1]、renewed3 都在其后被访问或签发）
  // 让我们再按顺序确认：最老的是 issued[3]（index 3，即 j4）
  clock += 10;
  const ninth = await store.issue(
    { kind: 'flow', id: 'j9', path: 'p9.html' },
    { readFile: async () => ({ path: 'p9.html', kind: 'text', mime: 'text/html', text: '<p>9</p>' }) },
  );
  assert.equal(ninth.status, 200);
  assert.equal(store.size(), 8);
  assert.equal(store.get(issued[3]), null, '超过 8 张时淘汰最久未使用的票');
  assert.ok(store.get(issued[0]), '刚访问过的票保留');
  assert.ok(store.get(renewed3.body.ticket));
  assert.ok(store.get(ninth.body.ticket));
});

test('取页响应头逐条匹配验收标准，前置防线脚本位于页面内容之前且保留标准模式并封禁全局接口', () => {
  const h = previewHeaders();
  assert.equal(h['content-security-policy'], EXPECTED_PREVIEW_CSP);
  assert.equal(PREVIEW_CSP, EXPECTED_PREVIEW_CSP);
  assert.ok(h['content-security-policy'].startsWith('sandbox allow-scripts; '));
  assert.doesNotMatch(h['content-security-policy'], /allow-same-origin|allow-top-navigation|allow-popups|allow-forms|unsafe-eval/);
  assert.equal(h['content-type'], 'text/html; charset=utf-8');
  assert.equal(h['x-content-type-options'], 'nosniff');
  assert.equal(h['cache-control'], 'no-store');
  assert.equal(h['referrer-policy'], 'no-referrer');
  assert.equal(h['cross-origin-resource-policy'], 'same-origin');
  for (const cap of ['camera', 'microphone', 'geolocation', 'clipboard-read', 'clipboard-write', 'fullscreen', 'payment', 'usb']) {
    assert.ok(h['permissions-policy'].includes(`${cap}=()`), `Permissions-Policy 缺少关闭 ${cap}`);
  }
  assert.equal(h['permissions-policy'], PERMISSIONS_POLICY);

  // 标准文档：DOCTYPE 仍在第 0 位（不落入怪异模式），防护脚本紧跟 DOCTYPE 并在页面任何内容之前
  const withDoctype = injectGuardScript('<!DOCTYPE html>\n<html><head><script>window.x=1</script></head></html>');
  assert.ok(withDoctype.startsWith('<!DOCTYPE html>' + GUARD_SCRIPT));
  assert.ok(withDoctype.indexOf(GUARD_SCRIPT) < withDoctype.indexOf('<html'));
  assert.ok(withDoctype.indexOf(GUARD_SCRIPT) < withDoctype.indexOf('window.x=1'));

  // 无 DOCTYPE：防护脚本直接在第 0 位
  const noDoctype = injectGuardScript('<script>evil()</script><div>hi</div>');
  assert.ok(noDoctype.startsWith(GUARD_SCRIPT + '<script>evil()</script>'));

  // 畸形假 DOCTYPE 里夹带标签：不被匹配，脚本依然排在最前
  const sneaky = injectGuardScript('<!doctype html <script>evil()</script>><p>hi</p>');
  assert.ok(sneaky.startsWith(GUARD_SCRIPT));

  // 在隔离 VM 中真跑前置脚本：RTCPeerConnection / webkitRTCPeerConnection / RTCDataChannel / sendBeacon / serviceWorker / window.open 全部失效
  const scriptBody = GUARD_SCRIPT.replace(/^<script>/, '').replace(/<\/script>$/, '');
  function FakeNavigator() {}
  FakeNavigator.prototype.sendBeacon = () => true;
  Object.defineProperty(FakeNavigator.prototype, 'serviceWorker', {
    get() { return { register() {} }; },
    configurable: true,
  });
  const nav = new FakeNavigator();
  const sandbox = {
    RTCPeerConnection: function RealRTC() {},
    webkitRTCPeerConnection: function RealWebkitRTC() {},
    RTCDataChannel: function RealDC() {},
    open: () => ({}),
    navigator: nav,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(scriptBody, sandbox);
  assert.throws(() => new sandbox.RTCPeerConnection(), /已禁用/);
  assert.throws(() => new sandbox.webkitRTCPeerConnection(), /已禁用/);
  assert.throws(() => new sandbox.RTCDataChannel(), /已禁用/);
  assert.throws(() => sandbox.open('https://example.invalid'), /已禁用/);
  assert.throws(() => sandbox.navigator.sendBeacon('https://example.invalid', 'x'), /已禁用/);
  assert.equal(sandbox.navigator.serviceWorker, undefined);
  assert.equal(Object.prototype.sendBeacon, undefined, '不能污染 Object.prototype');
});

test('主服务请求守卫：Host / Origin: null / Sec-Fetch-Site / 框内加载白名单（Sec-Fetch-Dest）', () => {
  const host = 'vpsc-test.localhost:3920';
  const okHosts = [host, '127.0.0.1:3920', 'localhost:3920'];
  const validPreviewPath = '/preview-run/' + 'a'.repeat(64);

  assert.equal(checkRequestGuard({ method: 'GET', headers: { host: 'evil.invalid:3920' } }, '/', { okHosts }).status, 403);
  assert.equal(checkRequestGuard({ method: 'POST', headers: { host, origin: 'null' } }, '/api/preview-run', { okHosts }).status, 403);
  assert.equal(checkRequestGuard({ method: 'GET', headers: { host, origin: 'null' } }, '/api/state', { okHosts }).status, 403);
  assert.equal(checkRequestGuard({ method: 'POST', headers: { host, origin: 'http://evil.invalid' } }, '/api/preview-run', { okHosts }).status, 403);
  assert.equal(checkRequestGuard({ method: 'POST', headers: { host, 'sec-fetch-site': 'cross-site' } }, '/api/preview-run', { okHosts }).status, 403);
  assert.equal(checkRequestGuard({ method: 'GET', headers: { host, 'sec-fetch-site': 'cross-site' } }, '/api/state', { okHosts }).status, 403);
  assert.equal(checkRequestGuard({ method: 'GET', headers: { host, 'sec-fetch-site': 'same-site' } }, '/api/state', { okHosts }).status, 403);
  assert.equal(checkRequestGuard({ method: 'GET', headers: { host, 'sec-fetch-site': 'cross-site', 'sec-fetch-dest': 'iframe' } }, validPreviewPath, { okHosts }).status, 403);

  // Sec-Fetch-Dest 为 iframe / frame / embed / object：非白名单路径一律 403
  for (const dest of ['iframe', 'frame', 'embed', 'object', 'IFRAME']) {
    for (const p of ['/', '/index.html', '/login.html', '/launch', '/api/state', '/api/preview-run', '/app.js', '/preview-run', '/preview-run/', validPreviewPath + '/extra']) {
      assert.equal(
        checkRequestGuard({ method: 'GET', headers: { host, 'sec-fetch-dest': dest, 'sec-fetch-site': 'same-origin' } }, p, { okHosts })?.status,
        403,
        `${dest} -> ${p} 应返回 403`,
      );
    }
    assert.equal(
      checkRequestGuard({ method: 'POST', headers: { host, 'sec-fetch-dest': dest, 'sec-fetch-site': 'same-origin' } }, validPreviewPath, { okHosts })?.status,
      403,
      `${dest} POST -> preview-run 应返回 403`,
    );
    assert.equal(
      checkRequestGuard({ method: 'GET', headers: { host, 'sec-fetch-dest': dest, 'sec-fetch-site': 'same-origin' } }, validPreviewPath, { okHosts }),
      null,
      `${dest} GET -> preview-run 白名单应放行`,
    );
  }
  // 正常页面导航、脚本、同源 API 请求、地址栏直开预览页均放行
  assert.equal(checkRequestGuard({ method: 'GET', headers: { host, 'sec-fetch-dest': 'document', 'sec-fetch-site': 'none' } }, '/', { okHosts }), null);
  assert.equal(checkRequestGuard({ method: 'GET', headers: { host, 'sec-fetch-dest': 'document', 'sec-fetch-site': 'none' } }, validPreviewPath, { okHosts }), null);
  assert.equal(checkRequestGuard({ method: 'POST', headers: { host, origin: 'http://' + host, 'sec-fetch-site': 'same-origin', 'sec-fetch-dest': 'empty' } }, '/api/preview-run', { okHosts }), null);
});

// 在内存 HTTP 管道里驱动真实的 local/server.js（不监听真实端口，沙箱无 EPERM）
async function bootServer(t, { edition, config = {}, upstreamHandler }) {
  const dir = tmpDir(t);
  const loop = edition === 'loop';
  const product = edition === 'product';
  const control = path.join(dir, 'control');
  const state = path.join(dir, 'state');
  fs.mkdirSync(control, { recursive: true });
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(config));
  if (loop) {
    fs.writeFileSync(path.join(control, 'local.json'), JSON.stringify({ token: 'local-agent-tok' }));
  }

  let uiServer, started, sshProc;
  const upstreamCalls = [];
  const upstreamServer = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/ping') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end('{}');
    }
    upstreamCalls.push({ method: req.method, path: u.pathname, query: Object.fromEntries(u.searchParams), headers: req.headers });
    upstreamHandler(req, res, u);
  });

  const file = require.resolve('../../local/server.js');
  const realRequire = require('node:module').createRequire(file);
  let capturedAuth;
  const realCaller = realRequire('./caller-auth.js');
  const mockHttp = {
    ...http,
    createServer(fn) {
      uiServer = http.createServer(fn);
      uiServer.listen = (_port, _host, cb) => { started = cb(); };
      return uiServer;
    },
    request(opts, cb) {
      return http.request({ ...opts, agent: undefined, createConnection: () => connect(upstreamServer) }, cb);
    },
  };
  const ed = {
    loop,
    product,
    EDITION: edition,
    ROOT: path.resolve(__dirname, '../..'),
    DATA_DIR: dir,
    STATE_DIR: state,
    CONTROL_DIR: control,
    CONFIG_FILE: path.join(dir, 'config.json'),
    KEY_FILE: path.join(dir, 'key'),
    APP_VERSION: 'test',
    UPDATE: { feed: '', pubkey: '' },
    DEFAULTS: loop ? { control: 'local', uiPort: 3920, local: { agent: 37690 } }
      : product ? { uiPort: 3910, local: { agent: 27690, ttyd: 27681, novnc: 26080, bulk: 27691, workbench: 23001, stream: 26081 } }
      : {},
  };
  const platform = require('../../remote/platform/index.js');
  t.mock.method(platform, 'privateDir', (d) => fs.mkdirSync(d, { recursive: true }));
  t.mock.method(platform, 'privateRead', (f) => fs.readFileSync(f, 'utf8'));

  const mocks = {
    http: mockHttp,
    './edition.js': ed,
    './caller-auth.js': { ...realCaller, callerAuth: (...args) => (capturedAuth = realCaller.callerAuth(...args)) },
    './window-sign.js': { windowSigner: () => ({ sign: () => ({}), install: '' }) },
    './node-console.js': { controller: () => ({ bootstrap() {}, ensure() {}, stop() {}, status: () => ({}) }) },
    './ops.js': () => Object.assign(() => false, { migrateRules() {}, selectRules() {}, disconnect: async () => {} }),
    './stream.js': () => ({ state: () => ({ fec: 'off' }), stopFec: async () => {} }),
    './sync.js': () => ({ stop() {} }),
    './update.js': () => null,
    './browser-proxy.js': () => ({ server: Object.assign(new EventEmitter(), { listen(_p, _h, cb) { cb(); }, close() {} }), disconnect() {} }),
    child_process: {
      spawn(_exe, args) {
        const proc = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), unref() {}, kill() {} });
        if (args.some((a) => String(a).includes('agent.js'))) {
          setImmediate(() => proc.emit('message', { ready: true }));
        } else if (args.some((a) => String(a).includes('local.json'))) {
          sshProc = proc;
          setImmediate(() => proc.stdout.write('{"token":"ssh-agent-tok"}\n'));
        }
        return proc;
      },
      execFile() {},
    },
  };
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
    __dirname: path.dirname(file),
    require: (id) => (Object.hasOwn(mocks, id) ? mocks[id] : realRequire(id)),
    URL,
    Buffer,
    console: { log() {}, error() {} },
    setTimeout: (...args) => setTimeout(...args).unref(),
    clearTimeout,
    setInterval: () => ({ unref() {} }),
    process: { env: process.env, argv: ['node', file, '--no-open'], platform: process.platform, hrtime: process.hrtime, on() {}, exit() {} },
  }, { filename: file });
  await started;
  // 等待 mock 控制面/SSH 握手就绪
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));

  const uiPort = config.uiPort || ed.DEFAULTS.uiPort || 3900;
  const host = capturedAuth.hostname + ':' + uiPort;
  const cookie = capturedAuth.cookie().split(';')[0];

  function req(urlPath, { method = 'GET', headers = {}, body, rawBody } = {}) {
    return new Promise((resolve, reject) => {
      const payload = rawBody !== undefined ? rawBody : body !== undefined ? JSON.stringify(body) : undefined;
      const h = {
        host,
        ...(payload !== undefined && !('content-type' in headers) ? { 'content-type': 'application/json' } : {}),
        ...headers,
      };
      const r = http.request({ createConnection: () => connect(uiServer), path: urlPath, method, headers: h }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let data = null;
          if (res.headers['content-type']?.startsWith('application/json')) {
            try { data = JSON.parse(text); } catch { data = null; }
          }
          resolve({ status: res.statusCode, headers: res.headers, text, data });
        });
        res.on('error', reject);
      });
      r.on('error', reject);
      r.end(payload);
    });
  }

  return { req, host, hostname: capturedAuth.hostname, uiPort, cookie, upstreamCalls, sshProc };
}

test('回环（--loop）端到端：开票鉴权/同源/真实读文件入口、取页头与 404、框内白名单、frame-src', async (t) => {
  const workspace = tmpDir(t);
  const outside = tmpDir(t);
  fs.writeFileSync(path.join(workspace, 'demo.html'), '<!DOCTYPE html><html><body><button onclick="1">点我</button></body></html>');
  fs.writeFileSync(path.join(workspace, 'huge.html'), 'x'.repeat(MAX_HTML_BYTES + 1));
  fs.writeFileSync(path.join(workspace, 'fake.html'), Buffer.from('89504e470d0a1a0a0000000d', 'hex'));
  fs.writeFileSync(path.join(outside, 'leak.html'), '<p>secret</p>');
  // Windows 普通权限建不了符号链接（EPERM）：建不了就只少测「符号链接逃出工作目录」这一项，其余照跑
  let linked = true;
  try { fs.symlinkSync(path.join(outside, 'leak.html'), path.join(workspace, 'escape.html')); } catch (e) { if (e.code !== 'EPERM') throw e; linked = false; }

  const s = await bootServer(t, {
    edition: 'loop',
    upstreamHandler: async (_req, res, u) => {
      try {
        if (u.pathname === '/flow/file') {
          const rel = u.searchParams.get('path');
          const data = await flowFile.read({ path: rel, entry: { path: rel, st: 'M', bin: false }, source: 'live' }, { work: workspace, sensitive: () => false });
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify(data));
        }
        if (u.pathname === '/flow/code/file') {
          const data = await codeView.readSessionFile(workspace, u.searchParams.get('path') || '');
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify(data));
        }
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'not found' }));
      } catch (e) {
        res.writeHead(e.status || 500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    },
  });

  // 1. 回环主页 CSP：其余指令一字不少，frame-src 只有 'self'
  const index = await s.req('/', { headers: { cookie: s.cookie } });
  assert.equal(index.status, 200);
  assert.match(index.headers['content-security-policy'], /^script-src 'nonce-[^']+'; base-uri 'none'; object-src 'none'; form-action 'none'; frame-ancestors 'none'; frame-src 'self'$/);

  // 2. 登录校验 / 同源 / 方法 / 格式检查
  assert.equal((await s.req('/api/preview-run', { method: 'POST', body: { kind: 'flow', id: 'j1', path: 'demo.html' } })).status, 401);
  assert.equal((await s.req('/api/preview-run', { method: 'GET', headers: { cookie: s.cookie } })).status, 405);
  assert.equal((await s.req('/api/preview-run', { method: 'POST', headers: { cookie: s.cookie, 'content-type': 'text/plain' }, rawBody: '{}' })).status, 415);
  assert.equal((await s.req('/api/preview-run', { method: 'POST', headers: { cookie: s.cookie, origin: 'null' }, body: { kind: 'flow', id: 'j1', path: 'demo.html' } })).status, 403);
  assert.equal((await s.req('/api/preview-run', { method: 'POST', headers: { cookie: s.cookie, 'sec-fetch-site': 'cross-site' }, body: { kind: 'flow', id: 'j1', path: 'demo.html' } })).status, 403);
  assert.equal((await s.req('/api/state', { headers: { cookie: s.cookie, origin: 'null' } })).status, 403);
  assert.equal((await s.req('/api/state', { headers: { cookie: s.cookie, 'sec-fetch-site': 'cross-site' } })).status, 403);

  // 3. Flow 单开票 + Code 会话开票（真实走 /flow/file 与 /flow/code/file）
  const authHeaders = { cookie: s.cookie, origin: 'http://' + s.host, 'sec-fetch-site': 'same-origin' };
  const flowIssue = await s.req('/api/preview-run', { method: 'POST', headers: authHeaders, body: { kind: 'flow', id: 'job-1', path: 'demo.html' } });
  assert.equal(flowIssue.status, 200, flowIssue.text);
  assert.match(flowIssue.data.ticket, /^[0-9a-f]{64}$/);
  assert.equal(flowIssue.data.url, '/preview-run/' + flowIssue.data.ticket);
  assert.equal(s.upstreamCalls.at(-1).path, '/flow/file');
  assert.equal(s.upstreamCalls.at(-1).headers['x-vpsc-window'], '1');

  const codeIssue = await s.req('/api/preview-run', { method: 'POST', headers: authHeaders, body: { kind: 'code', id: 'cs-1', path: 'demo.html' } });
  assert.equal(codeIssue.status, 200, codeIssue.text);
  assert.equal(s.upstreamCalls.at(-1).path, '/flow/code/file');

  // 4. 上游路径安全（软链越界 403）、大小限制（>1 MiB 413）、伪装图片（400 不支持）、非法后缀（400 不支持）
  if (linked) assert.equal((await s.req('/api/preview-run', { method: 'POST', headers: authHeaders, body: { kind: 'code', id: 'cs-1', path: 'escape.html' } })).status, 403);
  assert.equal((await s.req('/api/preview-run', { method: 'POST', headers: authHeaders, body: { kind: 'flow', id: 'job-1', path: 'huge.html' } })).status, 413);
  const fakeRes = await s.req('/api/preview-run', { method: 'POST', headers: authHeaders, body: { kind: 'flow', id: 'job-1', path: 'fake.html' } });
  assert.equal(fakeRes.status, 400);
  assert.match(fakeRes.data.error, /这类文件不支持试运行/);
  const svgRes = await s.req('/api/preview-run', { method: 'POST', headers: authHeaders, body: { kind: 'flow', id: 'job-1', path: 'pic.svg' } });
  assert.equal(svgRes.status, 400);
  assert.match(svgRes.data.error, /这类文件不支持试运行/);

  // 节点单读文件校验（flowFile.fromNode）与 preview-run 无落盘/无日志核对
  const nodeHtml = '<p>from-node</p>';
  const nodeSha = require('node:crypto').createHash('sha256').update(nodeHtml).digest('hex');
  const nodeParsed = await flowFile.fromNode(
    { path: 'node.html', entry: { path: 'node.html', st: 'M', bin: false }, source: 'live' },
    { path: 'node.html', source: 'live', kind: 'text', text: nodeHtml, size: Buffer.byteLength(nodeHtml), sha256: nodeSha },
    () => false,
  );
  const memStore = createPreviewRun();
  const nodeIssued = await memStore.issue({ kind: 'flow', id: 'node-job', path: 'node.html' }, { readFile: async () => nodeParsed });
  assert.equal(nodeIssued.status, 200);
  assert.ok(memStore.get(nodeIssued.body.ticket).html.includes('<p>from-node</p>'));
  const previewSrc = fs.readFileSync(require.resolve('../../local/preview-run.js'), 'utf8');
  assert.doesNotMatch(previewSrc, /require\(\s*['"](?:node:)?fs['"]\s*\)/, 'preview-run 模块不能落盘');
  assert.doesNotMatch(previewSrc, /\bconsole\.(?:log|info|warn|error)\b/, 'preview-run 模块不能把票据或内容写进日志');

  // 5. 取页（不带 cookie、带 Sec-Fetch-Dest: iframe + Sec-Fetch-Site: same-origin）：200 + 全部响应头 + 前置脚本
  const page = await s.req(flowIssue.data.url, { headers: { 'sec-fetch-dest': 'iframe', 'sec-fetch-site': 'same-origin' } });
  assert.equal(page.status, 200);
  assert.equal(page.headers['content-security-policy'], EXPECTED_PREVIEW_CSP);
  assert.equal(page.headers['content-type'], 'text/html; charset=utf-8');
  assert.equal(page.headers['x-content-type-options'], 'nosniff');
  assert.equal(page.headers['cache-control'], 'no-store');
  assert.equal(page.headers['referrer-policy'], 'no-referrer');
  assert.equal(page.headers['cross-origin-resource-policy'], 'same-origin');
  assert.equal(page.headers['permissions-policy'], PERMISSIONS_POLICY);
  assert.ok(page.text.startsWith('<!DOCTYPE html>' + GUARD_SCRIPT));
  assert.ok(page.text.includes('<button onclick="1">点我</button>'));

  // 直接在地址栏打开（Sec-Fetch-Dest: document, Sec-Fetch-Site: none）仍带 sandbox allow-scripts
  const direct = await s.req(codeIssue.data.url, { headers: { 'sec-fetch-dest': 'document', 'sec-fetch-site': 'none' } });
  assert.equal(direct.status, 200);
  assert.equal(direct.headers['content-security-policy'], EXPECTED_PREVIEW_CSP);

  // 隔离框内尝试跳到别的有效票据（浏览器发 Sec-Fetch-Site: cross-site）被 403 拦下
  const jumpOther = await s.req(codeIssue.data.url, { headers: { 'sec-fetch-dest': 'iframe', 'sec-fetch-site': 'cross-site' } });
  assert.equal(jumpOther.status, 403);

  // 6. 坏票、不认识的票、已作废旧票均统一返回 404
  const flowIssue2 = await s.req('/api/preview-run', { method: 'POST', headers: authHeaders, body: { kind: 'flow', id: 'job-1', path: 'demo.html' } });
  assert.equal(flowIssue2.status, 200);
  const oldTicket = await s.req(flowIssue.data.url, { headers: { 'sec-fetch-dest': 'iframe', 'sec-fetch-site': 'same-origin' } });
  const unknownTicket = await s.req('/preview-run/' + 'f'.repeat(64), { headers: { 'sec-fetch-dest': 'iframe', 'sec-fetch-site': 'same-origin' } });
  const badTicket = await s.req('/preview-run/not-a-ticket', { headers: { 'sec-fetch-dest': 'iframe', 'sec-fetch-site': 'same-origin' } });
  assert.equal(oldTicket.status, 404);
  assert.equal(unknownTicket.status, 404);
  assert.equal(badTicket.status, 404);
  assert.equal(oldTicket.text, unknownTicket.text);
  assert.equal(unknownTicket.text, badTicket.text);

  // 7. 框内加载白名单：Sec-Fetch-Dest: iframe/frame/embed/object 打非白名单一律 403
  for (const dest of ['iframe', 'frame', 'embed', 'object']) {
    for (const blockedPath of ['/', '/index.html', '/api/state', '/api/preview-run', '/launch', '/app.js', '/preview-run/']) {
      const r = await s.req(blockedPath, { headers: { cookie: s.cookie, 'sec-fetch-dest': dest, 'sec-fetch-site': 'same-origin' } });
      assert.equal(r.status, 403, `${dest} ${blockedPath} 必须 403`);
    }
  }
});

test('3900 个人控制台与 3910 发行版端到端：现有四个框（终端、视频桌面、兼容桌面、工作台）全部在 frame-src 名单里', async (t) => {
  // 3900 个人版带自定义端口
  const custom = { ttyd: 18681, stream: 18081, novnc: 18080, workbench: 18001 };
  const s3900 = await bootServer(t, {
    edition: 'personal',
    config: { host: '192.0.2.10', local: custom },
    upstreamHandler: (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ path: 'a.html', kind: 'text', mime: 'text/html', sha256: 'a'.repeat(64), text: '<p>ok</p>' }));
    },
  });
  const home = await s3900.req('/', { headers: { cookie: s3900.cookie } });
  assert.equal(home.status, 200);
  const csp3900 = home.headers['content-security-policy'];
  assert.match(csp3900, /^script-src 'nonce-[^']+'; base-uri 'none'; object-src 'none'; form-action 'none'; frame-ancestors 'none'; frame-src /);
  const origin3900 = `http://${s3900.host}`;
  for (const [name, url] of [
    ['终端 ttyd', `http://${s3900.hostname}:18681/_vpsc/open/?arg=shell`],
    ['视频桌面 stream', `http://${s3900.hostname}:18081/_vpsc/open/`],
    ['兼容桌面 novnc', `http://${s3900.hostname}:18080/_vpsc/open/viewer.html?v=3`],
    ['工作台 workbench', `http://${s3900.hostname}:18001/vpsc-login.html`],
    ['本机试运行框', `${origin3900}/preview-run/${'1'.repeat(64)}`],
  ]) {
    assert.equal(allowedByFrameSrc(csp3900, origin3900, url), true, `3900 ${name} 不能被 frame-src 拦掉`);
  }
  assert.equal(allowedByFrameSrc(csp3900, origin3900, `http://${s3900.hostname}:17681/`), false, '未使用的默认端口不放行');
  assert.equal(allowedByFrameSrc(csp3900, origin3900, 'https://evil.invalid/'), false, '外站必须拦截');
  assert.equal((await s3900.req('/', { headers: { cookie: s3900.cookie, 'sec-fetch-dest': 'iframe', 'sec-fetch-site': 'same-origin' } })).status, 403);

  // 3910 发行版：登录页只给 'self'，主页给 3910 四个默认端口
  const s3910 = await bootServer(t, {
    edition: 'product',
    config: {},
    upstreamHandler: (_req, res) => { res.writeHead(200); res.end('{}'); },
  });
  const login = await s3910.req('/login.html', { headers: { cookie: s3910.cookie } });
  assert.equal(login.status, 200);
  assert.match(login.headers['content-security-policy'], /;\s*frame-src 'self'$/);
  const prodHome = await s3910.req('/', { headers: { cookie: s3910.cookie } });
  assert.equal(prodHome.status, 200);
  const csp3910 = prodHome.headers['content-security-policy'];
  const origin3910 = `http://${s3910.host}`;
  for (const port of [27681, 26081, 26080, 23001]) {
    assert.equal(allowedByFrameSrc(csp3910, origin3910, `http://${s3910.hostname}:${port}/`), true, `3910 端口 ${port} 必须在 frame-src 内`);
  }
});

test('插防护脚本不被畸形文档头拖慢：1 MiB 的 doctype + 空格 + < 也要立刻返回，且脚本仍在最前面', () => {
  // 审查实测：原正则 (?:\s+[^<>]*)? 对这种输入回溯，30 万空格要 93 秒，期间本机服务整个不响应
  const evil = '<!doctype html' + ' '.repeat(MAX_HTML_BYTES - 64) + '<script>evil()</script>';
  const t0 = Date.now();
  const out = injectGuardScript(evil);
  perfLimit.below(Date.now() - t0, 1000, '插脚本耗时 ' + (Date.now() - t0) + ' 毫秒');
  assert.ok(out.indexOf(GUARD_SCRIPT) >= 0 && out.indexOf(GUARD_SCRIPT) < out.indexOf('evil()'));
  for (const ok of ['<!DOCTYPE html>', '<!doctype html >', '<!DOCTYPE html SYSTEM "about:legacy-compat">']) {
    assert.ok(injectGuardScript(ok + '<p>x</p>').startsWith(ok + GUARD_SCRIPT), ok);
  }
});

test('防护脚本的删除清单和验收一致，预览响应带关 DNS 预取的头', () => {
  for (const k of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel', 'RTCIceTransport', 'RTCDtlsTransport', 'RTCSctpTransport', 'WebTransport']) {
    assert.ok(GUARD_SCRIPT.includes('"' + k + '"'), k);
  }
  assert.equal(previewHeaders()['x-dns-prefetch-control'], 'off');
  assert.ok(require('../../local/preview-run.js').FRAME_DESTS.has('fencedframe'));
});
