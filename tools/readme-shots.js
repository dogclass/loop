#!/usr/bin/env node
'use strict';
// README 截图（第 10 批 ⑤ O8，验收 docs/acceptance/release-pack-10.md ⑤）：
//   node tools/readme-shots.js            截全部，存到 docs/product/img/
//   node tools/readme-shots.js --walk     浏览器走查：验收里要点一遍的逐条断言（不截图）
//   node tools/readme-shots.js --probe    只打开页面，列出页面要了哪些接口、哪些没有假数据（补假数据用）
//   node tools/readme-shots.js --only new,chat   只截这几张
//   node tools/readme-shots.js --size 390x844 --peek out.png [--phone] [--js "页面里先跑的一句"]
//       按给定尺寸打开看一眼（手机窄屏走查用）：打印有没有横向滚动、挂没挂窄屏类、当前页文字，并截一张到 out.png；
//       --phone 额外在页面加载前设 <html data-phone="1">（模拟手机壳）
// 隔离：不启动真的本机服务、不读写任何数据目录、不连 VPS、不碰真实账号——脚本自己在随机端口起一个小服务，
// 页面文件照原样从 local/public 读（回环首页和本机服务一样用 local/loop-html.js 拼），/api/** 全部用下面的假数据应答；
// 浏览器用无头 Edge（临时用户目录，退出即删），经 CDP 控制，截固定 1280×800。动图是几帧 PNG 拼成的 APNG（零依赖）。
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const cp = require('child_process');
const { loopIndex } = require('../local/loop-html.js');
const { loopBrand } = require('../remote/features.js');
const FAKE = require('./readme-shots-data.js');

const ROOT = path.resolve(__dirname, '..');
const PUB = path.join(ROOT, 'local', 'public');
const OUT = path.join(ROOT, 'docs', 'product', 'img');
const argOf = (k) => (process.argv.includes(k) ? process.argv[process.argv.indexOf(k) + 1] : '');
const [W, H] = /^\d+x\d+$/.test(argOf('--size')) ? argOf('--size').split('x').map(Number) : [1280, 800];
const args = process.argv.slice(2);
const PROBE = args.includes('--probe');
const WALK = args.includes('--walk');
const PEEK = argOf('--peek'), PEEK_JS = argOf('--js'), PHONE = args.includes('--phone');
const ONLY = (args[args.indexOf('--only') + 1] || '').split(',').filter((s) => args.includes('--only') && s);
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.ico': 'image/x-icon', '.json': 'application/json' };

// ---------------------------------------------------------------- 假服务
const missing = new Map();
function serve(state) {
  return http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      if (u.pathname.startsWith('/api/')) {
        if (state.log) state.log.push(req.method + ' ' + u.pathname);
        let payload = null;
        try { payload = body ? JSON.parse(body) : null; } catch { payload = body; }
        const r = FAKE.route(state, req.method, u.pathname, u.searchParams, payload);
        if (r === undefined) {
          missing.set(req.method + ' ' + u.pathname, (missing.get(req.method + ' ' + u.pathname) || 0) + 1);
          res.writeHead(404, { 'content-type': 'application/json' }); return res.end('{"error":"截图假数据里没有这个接口"}');
        }
        if (r && r.__stream) { res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' }); return r.__stream(res); }
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(JSON.stringify(r));
      }
      const f = path.normalize(path.join(PUB, u.pathname === '/' ? 'index.html' : decodeURIComponent(u.pathname)));
      if (!f.startsWith(PUB + path.sep)) { res.writeHead(403); return res.end(); }
      fs.readFile(f, (err, buf) => {
        if (err) { res.writeHead(404); return res.end(); }
        if (path.basename(f) === 'index.html') buf = Buffer.from(loopIndex(buf.toString('utf8'), { title: loopBrand.title }));
        res.writeHead(200, { 'content-type': MIME[path.extname(f)] || 'application/octet-stream', 'cache-control': 'no-cache' });
        res.end(buf);
      });
    });
  });
}

// ---------------------------------------------------------------- 无头 Edge + CDP
function edgePath() {
  const c = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA].filter(Boolean)
    .map((d) => path.join(d, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
  const hit = c.find((p) => fs.existsSync(p));
  if (!hit) throw new Error('没找到 Edge（msedge.exe）');
  return hit;
}
async function launch() {
  const prof = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-shots-'));
  const child = cp.spawn(edgePath(), ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${prof}`, '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--disable-sync', '--hide-scrollbars', '--force-device-scale-factor=1', `--window-size=${W},${H}`, '--lang=zh-CN', 'about:blank'],
  { stdio: 'ignore', windowsHide: true });
  const portFile = path.join(prof, 'DevToolsActivePort');
  const end = Date.now() + 20000;
  while (!fs.existsSync(portFile) && Date.now() < end) await wait(100);
  if (!fs.existsSync(portFile)) throw new Error('Edge 没起来');
  const port = fs.readFileSync(portFile, 'utf8').split('\n')[0].trim();
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const page = list.find((t) => t.type === 'page');
  const cdp = await connect(page.webSocketDebuggerUrl);
  const close = async () => {
    try { await cdp.send('Browser.close'); } catch { /* 已经关了 */ }
    child.kill();
    for (let i = 0; i < 20; i++) { try { fs.rmSync(prof, { recursive: true, force: true }); break; } catch { await wait(200); } }
  };
  return { cdp, close };
}
function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    let id = 0;
    const pending = new Map(), handlers = new Map();
    ws.onopen = () => resolve({
      send: (method, params = {}) => new Promise((ok, no) => { const i = ++id; pending.set(i, { ok, no, method }); ws.send(JSON.stringify({ id: i, method, params })); }),
      on: (ev, fn) => handlers.set(ev, fn),
    });
    ws.onerror = (e) => reject(new Error('CDP 连不上：' + (e.message || e.type)));
    ws.onmessage = (m) => {
      const d = JSON.parse(m.data);
      if (d.id && pending.has(d.id)) { const p = pending.get(d.id); pending.delete(d.id); return d.error ? p.no(new Error(p.method + '：' + d.error.message)) : p.ok(d.result); }
      if (d.method && handlers.has(d.method)) handlers.get(d.method)(d.params);
    };
  });
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// 在页面里跑一段脚本，取返回值（出错带页面里的报错）
async function run(cdp, fn, ...a) {
  const r = await cdp.send('Runtime.evaluate', { expression: `(${fn})(...${JSON.stringify(a)})`, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error('页面脚本出错：' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
  return r.result.value;
}
// 等页面里某个条件成立
async function until(cdp, fn, what, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await run(cdp, fn).catch(() => false)) return; await wait(100); }
  throw new Error('等不到：' + what);
}
async function shot(cdp, name, scale = 1) {
  await wait(250);
  const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: W, height: H, scale } });
  const buf = Buffer.from(data, 'base64');
  if (name) { fs.mkdirSync(OUT, { recursive: true }); fs.writeFileSync(path.join(OUT, name + '.png'), buf); console.log(`  ${name}.png  ${(buf.length / 1024).toFixed(0)} KB`); }
  return buf;
}

// ---------------------------------------------------------------- APNG（几帧同尺寸 PNG 拼成动图）
const CRC = (() => { const t = new Int32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c; } return t; })();
const crc32 = (buf) => { let c = -1; for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ -1) >>> 0; };
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function chunks(png) {
  const out = [];
  for (let at = 8; at < png.length;) { const n = png.readUInt32BE(at), type = png.toString('latin1', at + 4, at + 8); out.push({ type, data: png.subarray(at + 8, at + 8 + n) }); at += 12 + n; }
  return out;
}
// frames: [{ png, ms }]；每帧整张图（偏移 0,0），播完从头循环
function apng(frames) {
  const first = chunks(frames[0].png), ihdr = first.find((c) => c.type === 'IHDR').data;
  const w = ihdr.readUInt32BE(0), h = ihdr.readUInt32BE(4);
  const parts = [Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr)];
  const actl = Buffer.alloc(8); actl.writeUInt32BE(frames.length); actl.writeUInt32BE(0, 4); parts.push(chunk('acTL', actl));
  let seq = 0;
  frames.forEach((f, i) => {
    const fc = Buffer.alloc(26);
    fc.writeUInt32BE(seq++, 0); fc.writeUInt32BE(w, 4); fc.writeUInt32BE(h, 8); fc.writeUInt32BE(0, 12); fc.writeUInt32BE(0, 16);
    fc.writeUInt16BE(f.ms, 20); fc.writeUInt16BE(1000, 22); fc[24] = 0; fc[25] = 0;
    parts.push(chunk('fcTL', fc));
    const idat = Buffer.concat(chunks(f.png).filter((c) => c.type === 'IDAT').map((c) => c.data));
    if (i === 0) parts.push(chunk('IDAT', idat));
    else { const s = Buffer.alloc(4); s.writeUInt32BE(seq++); parts.push(chunk('fdAT', Buffer.concat([s, idat]))); }
  });
  parts.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

module.exports = { apng, crc32 };

// ---------------------------------------------------------------- 主流程
async function main() {
  const state = FAKE.initial();
  const srv = serve(state);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  console.log('假服务：' + base);
  const { cdp, close } = await launch();
  const errors = [];
  try {
    cdp.on('Runtime.exceptionThrown', (p) => errors.push(p.exceptionDetails.exception?.description || p.exceptionDetails.text));
    cdp.on('Runtime.consoleAPICalled', (p) => { if (p.type === 'error') errors.push(p.args.map((a) => a.value ?? a.description).join(' ')); });
    await cdp.send('Runtime.enable'); await cdp.send('Page.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 1, mobile: W < 761 });
    await cdp.send('Emulation.setTimezoneOverride', { timezoneId: 'Asia/Shanghai' });
    await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }, { name: 'prefers-reduced-motion', value: 'reduce' }] });
    // 无头窗口默认不算「有焦点」：额度圈 / 额度状态栏只在窗口有焦点时才去查，不开这个会一直停在「读取中」
    await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    // 冻住时间：相对时间（「3 分钟前」）每次截都一样
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => { const T = ${FAKE.NOW}; const D = Date; class FD extends D { constructor(...a) { super(...(a.length ? a : [FD.now()])); } static now() { return T + (performance.now() | 0); } } window.Date = FD; })();` });
    if (PHONE) await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: "(() => { const set = () => { if (!document.documentElement) return false; document.documentElement.dataset.phone = '1'; return true; }; if (!set()) new MutationObserver((_, o) => { if (set()) o.disconnect(); }).observe(document, { childList: true }); })();" });
    await cdp.send('Page.navigate', { url: base + '/' });
    if (PROBE) {
      await wait(5000);
      console.log('界面：', await run(cdp, () => ({ hidden: document.body.hidden, on: [...document.querySelectorAll('.page.on, [id^=page-].on')].map((e) => e.id), text: document.body.innerText.slice(0, 300) })));
      console.log('页面报错：', errors.length ? errors : '无');
      console.log('没有假数据的接口：', [...missing].map(([k, n]) => `${k} ×${n}`));
      return;
    }
    await until(cdp, () => !document.body.hidden && document.querySelector('#page-lp.on'), '回环界面出来');
    const ctx = { cdp, run: (fn, ...a) => run(cdp, fn, ...a), until: (fn, what, ms) => until(cdp, fn, what, ms), wait, shot: (name, scale) => shot(cdp, name, scale), state, base, apng, OUT };
    if (PEEK) {
      if (PEEK_JS) await cdp.send('Runtime.evaluate', { expression: PEEK_JS, awaitPromise: true });
      await wait(1200);
      console.log(JSON.stringify(await run(cdp, () => ({ narrow: document.documentElement.classList.contains('lp-narrow'), app: document.documentElement.dataset.app,
        overflowX: document.documentElement.scrollWidth - innerWidth, wide: [...document.querySelectorAll('body *')].filter((e) => e.offsetParent && e.getBoundingClientRect().right > innerWidth + 1).slice(0, 6).map((e) => e.tagName + '.' + String(e.className).slice(0, 40)),
        text: document.body.innerText.replace(/\s+/g, ' ').slice(0, 400) })), null, 1));
      const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(PEEK, Buffer.from(data, 'base64'));
      if (errors.length) console.log('页面报错：', errors);
      return;
    }
    if (WALK) {
      let bad = 0;
      for (const [name, fn] of FAKE.WALK) {
        try { await fn(ctx); console.log('  ✔ ' + name); } catch (e) { bad++; console.log('  ✘ ' + name + '：' + e.message); }
      }
      if (errors.length) { bad++; console.log('页面报错：', errors); }
      if (bad) process.exitCode = 1;
      return;
    }
    const want = (k) => !ONLY.length || ONLY.includes(k);
    for (const s of FAKE.SHOTS) {
      if (!want(s.name)) continue;
      await s.go(ctx);
    }
    if (errors.length) console.log('页面报错：', errors);
    if (missing.size) console.log('没有假数据的接口：', [...missing.keys()]);
    const total = fs.readdirSync(OUT).reduce((n, f) => n + fs.statSync(path.join(OUT, f)).size, 0);
    console.log(`图片合计 ${(total / 1024 / 1024).toFixed(2)} MB`);
    if (total > 3 * 1024 * 1024) { console.error('超过 3 MB'); process.exitCode = 1; }
  } finally {
    await close();
    srv.close();
  }
}
if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });
