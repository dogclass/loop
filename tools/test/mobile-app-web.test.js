'use strict';
// 手机 App 装进去的页面（product/mobile/build-web.js）：和网页版手机壳是同一份代码，只多三处差异。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), vm = require('node:vm');
const { build, defaultBase, appCsp, FILES, OFFICIAL_BASE } = require('../../product/mobile/build-web.js');

const ROOT = path.join(__dirname, '..', '..');
const tmp = () => fs.mkdtempSync(path.join(os.homedir(), '.lp-mobile-web-'));

test('装进 App 的页面：启动页 + 一包界面；界面里脚本顺序、换掉网页推送、加扫一扫、手机壳文件原样拷贝', (t) => {
  const root = tmp(); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  build({ out: root });
  const scripts = (html) => [...html.matchAll(/<script src="\/([\w.-]+)"( defer)?><\/script>/g)].map(m => m[1] + (m[2] ? '' : '!'));
  // 启动页：先写死云端地址和版本，再（等页面解析完）由 boot.js 装界面
  assert.deepEqual(scripts(fs.readFileSync(path.join(root, 'index.html'), 'utf8')), ['app-boot.js!', 'boot.js']);
  assert.ok(fs.readFileSync(path.join(root, 'boot.js')).equals(fs.readFileSync(path.join(ROOT, 'product/mobile/web/boot.js'))));
  assert.deepEqual(fs.readdirSync(root).sort(), ['app-boot.js', 'boot.js', 'index.html', 'shell']);
  const out = path.join(root, 'shell');
  const html = fs.readFileSync(path.join(out, 'index.html'), 'utf8');
  assert.deepEqual(scripts(html), ['m-channel.js', 'm-media.js', 'm-loader.js', 'm.js', 'app.js']);
  assert.doesNotMatch(html, /m-push|webmanifest|<!--ICP-->/);
  for (const id of ['b-scan', 'b-cam-settings', 'scan-ui', 'b-scan-cancel']) assert.match(html, new RegExp(`id="${id}"`), id);
  assert.match(html, /href="\/m\.css">\n<link rel="stylesheet" href="\/app\.css">/);
  // 扫码层是 body 的直接子元素（app.css 靠 body > :not(#scan-ui) 把其余都藏掉）
  assert.match(html, /<\/main>\r?\n<div id="scan-ui" hidden>/);
  for (const f of FILES) assert.ok(fs.readFileSync(path.join(out, f)).equals(fs.readFileSync(path.join(ROOT, 'product/mobile/shell', f))), f);
  assert.match(fs.readFileSync(path.join(root, 'app-boot.js'), 'utf8'), /LoopPhoneBase = "https:\/\/loop\.dogclass\.cn\/";\nglobalThis\.LoopAppVersion = "\d+\.\d+\.\d+";/);
  assert.deepEqual(fs.readdirSync(out).sort(), [...FILES, 'app.css', 'app.js', 'index.html', 'manifest.json'].sort());
});

function loadApp(invoke) {
  const els = {};
  const el = (id) => (els[id] ||= { id, textContent: '', disabled: false, hidden: id === 'scan-ui' || id === 'b-cam-settings', on: {}, addEventListener(k, f) { this.on[k] = f; } });
  el('pair-msg').textContent = '在电脑上打开回环 → 设置 → 手机接力 → 配对手机，用手机相机扫二维码。';
  const classes = new Set(), calls = [], loc = { hash: '', reloads: 0, reload() { this.reloads++; } };
  const g = { LoopPhoneBase: 'https://loop.dogclass.cn/', LoopPhonePushLink: { token: () => 't' }, URL, String, location: loc,
    document: { getElementById: el, documentElement: { classList: { toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)) } } },
    MutationObserver: class { observe() {} },
    __TAURI__: invoke && { core: { invoke: async (cmd, args) => { calls.push([cmd, args, classes.has('lp-scanning'), els['scan-ui'].hidden]); return invoke(cmd, args); } } } };
  g.globalThis = g;
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'product/mobile/web/app.js'), 'utf8'), g);
  return { g, els, classes, calls, loc, click: async (id) => { await els[id].on.click(); } };
}

test('扫一扫：先要相机权限；拒了给「去设置」，不开相机', async () => {
  const a = loadApp(async (cmd) => (cmd === 'plugin:barcode-scanner|request_permissions' ? { camera: 'denied' } : null));
  await a.click('b-scan');
  assert.deepEqual(a.calls.map(c => c[0]), ['plugin:barcode-scanner|request_permissions']);
  assert.equal(a.els['b-cam-settings'].hidden, false);
  assert.match(a.els['pair-msg'].textContent, /去设置里允许相机/);
  assert.equal(a.els['b-scan'].disabled, false);
  await a.click('b-cam-settings');
  assert.equal(a.calls.at(-1)[0], 'plugin:barcode-scanner|open_app_settings');
});

test('扫一扫：相机放网页后面（windowed），扫的时候网页透明、只留扫码层，扫完复原并交给手机壳配对', async () => {
  const key = 'A'.repeat(43), content = 'https://loop.dogclass.cn/m#rp_ABCDEFGHIJKL.code123.' + key;
  const a = loadApp(async (cmd) => (cmd.endsWith('request_permissions') ? { camera: 'granted' } : cmd.endsWith('|scan') ? { content } : null));
  await a.click('b-scan');
  const scan = a.calls.find(c => c[0] === 'plugin:barcode-scanner|scan');
  assert.equal(JSON.stringify(scan[1]), JSON.stringify({ windowed: true, formats: ['QR_CODE'] }));
  assert.equal(scan[2], true, '扫的时候 html 要挂 lp-scanning');
  assert.equal(scan[3], false, '扫的时候扫码层要显示');
  assert.equal(a.classes.has('lp-scanning'), false);
  assert.equal(a.els['scan-ui'].hidden, true);
  assert.equal(a.loc.hash, '#rp_ABCDEFGHIJKL.code123.' + key);
  assert.equal(a.loc.reloads, 1);
});

test('扫一扫：点取消就关相机、复原页面；扫到别家的码不配对', async () => {
  let release;
  const a = loadApp((cmd) => {
    if (cmd.endsWith('request_permissions')) return { camera: 'granted' };
    if (cmd.endsWith('|scan')) return new Promise((_, rej) => { release = () => rej('cancelled'); });
    if (cmd.endsWith('|cancel')) { release(); return null; }
    return null;
  });
  const running = a.click('b-scan');
  await new Promise(r => setImmediate(r));
  assert.equal(a.classes.has('lp-scanning'), true);
  await a.click('b-scan-cancel');
  await running;
  assert.equal(a.classes.has('lp-scanning'), false);
  assert.equal(a.els['scan-ui'].hidden, true);
  assert.match(a.els['pair-msg'].textContent, /没扫/);
  assert.equal(a.loc.reloads, 0);

  const b = loadApp(async (cmd) => (cmd.endsWith('request_permissions') ? { camera: 'granted' } : { content: 'https://evil.example.com/m#x' }));
  await b.click('b-scan');
  assert.match(b.els['pair-msg'].textContent, /不是回环官方云端/);
  assert.equal(b.loc.reloads, 0);
});

test('云端地址：只收 https 站点根；换了云端，App 的 CSP 补丁跟着换，别的放行项原样', (t) => {
  const out = tmp(); t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  for (const base of ['http://loop.dogclass.cn', 'https://loop.dogclass.cn/m', 'https://loop.dogclass.cn/?x=1', 'https://u:p@loop.dogclass.cn', '不是网址']) {
    assert.throws(() => build({ base, out }), /https 站点根/, base);
  }
  const official = build({ out, base: OFFICIAL_BASE, version: '1.2.3' }).tauriConf;
  const mine = path.join(out, '..', path.basename(out) + '-tauri.json'); t.after(() => fs.rmSync(mine, { force: true }));
  const r = build({ base: 'https://relay.example.com', out, version: '1.2.3', tauriOut: mine });
  assert.equal(r.base, 'https://relay.example.com');
  assert.deepEqual(JSON.parse(fs.readFileSync(mine, 'utf8')), r.tauriConf);
  assert.equal(r.tauriConf.version, '1.2.3');
  assert.match(fs.readFileSync(path.join(out, 'app-boot.js'), 'utf8'), /LoopPhoneBase = "https:\/\/relay\.example\.com\/";/);
  assert.equal(r.tauriConf.app.security.csp, official.app.security.csp.replace('https://loop.dogclass.cn/v1/relay/', 'https://relay.example.com/v1/relay/'));
  assert.doesNotMatch(r.tauriConf.app.security.csp, /loop\.dogclass\.cn/);
  assert.throws(() => appCsp("default-src 'self'; connect-src 'self'", 'https://x.example.com'), /找不到/);
  const conf = JSON.parse(fs.readFileSync(path.join(ROOT, 'product/mobile/src-tauri/tauri.conf.json'), 'utf8'));
  assert.equal(conf.build.frontendDist, '../dist');
  const csp = conf.app.security.csp;
  assert.equal(official.app.security.csp, csp, '官方地址时 CSP 补丁和 tauri.conf.json 一样');
  // 和云端给 /m 的 CSP 同一套收紧：不放内联脚本、eval、字体、内嵌网页
  assert.doesNotMatch(csp, /unsafe-eval|script-src[^;]*unsafe-inline|\*/);
  assert.match(csp, /connect-src 'self' ipc: http:\/\/ipc\.localhost https:\/\/loop\.dogclass\.cn\/v1\/relay\/ https:\/\/vps-bucket\.oss-cn-beijing\.aliyuncs\.com\/loop\/(;|$)/);
});

test('默认云端地址：环境变量 VPSC_CLOUD_BASE（和电脑端同一个）→ 官方地址（和电脑端同一处）', (t) => {
  assert.equal(OFFICIAL_BASE, 'https://loop.dogclass.cn');
  assert.equal(OFFICIAL_BASE, require('../../remote/cloud-account.js').OFFICIAL_BASE, '默认值只有 remote/cloud-account.js 一处');
  assert.equal(defaultBase({ env: {} }), OFFICIAL_BASE, '不配就是官方地址');
  assert.equal(defaultBase({ env: { VPSC_CLOUD_BASE: ' https://env.example.com ' } }), 'https://env.example.com');
  assert.equal(defaultBase({ env: { VPSC_CLOUD_BASE: '   ' } }), OFFICIAL_BASE, '空串当没配');
  assert.equal(defaultBase({ env: { LOOP_CLOUD_BASE: 'https://old.example.com' } }), OFFICIAL_BASE, '旧名字 LOOP_CLOUD_BASE 不再认');
  // 格式不对不悄悄退回官方：打包时直接报错
  const root = tmp(); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.throws(() => build({ base: defaultBase({ env: { VPSC_CLOUD_BASE: 'http://cloud.example.org' } }), out: root }), /https 站点根地址/);
  assert.ok(!fs.existsSync(path.join(ROOT, 'product/mobile/mobile.config.json')), '不再有第二份默认值');
});
test('扫一扫：只认打包时的云端和完整的配对码；换提示语；收走提醒令牌入口', () => {
  const els = {};
  const el = (id) => (els[id] ||= { id, textContent: '', disabled: false, on: {}, addEventListener(k, f) { this.on[k] = f; } });
  el('pair-msg').textContent = '在电脑上打开回环 → 设置 → 手机接力 → 配对手机，用手机相机扫二维码。';
  const g = { LoopPhoneBase: 'https://loop.dogclass.cn/', LoopPhonePushLink: { token: () => 't' }, URL,
    document: { getElementById: el }, MutationObserver: class { observe() {} }, location: {} };
  g.globalThis = g;
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'product/mobile/web/app.js'), 'utf8'), g);
  assert.equal(g.LoopPhonePushLink, undefined);
  assert.match(els['pair-msg'].textContent, /点下面的「扫一扫」/);
  const key = 'A'.repeat(43), ok = 'https://loop.dogclass.cn/m#rp_ABCDEFGHIJKL.code123.' + key;
  assert.equal(g.LoopPhoneApp.pairHash(ok), '#rp_ABCDEFGHIJKL.code123.' + key);
  assert.equal(g.LoopPhoneApp.pairHash('  ' + ok + '\n'), '#rp_ABCDEFGHIJKL.code123.' + key);
  for (const bad of [ok.replace('loop.dogclass.cn', 'evil.example.com'), ok.replace('https:', 'http:'), ok.replace('/m#', '/x#'),
    ok.replace('/m#', '/m?a=1#'), 'https://loop.dogclass.cn/m#rp_SHORT.c.' + key, ok.slice(0, -1), 'https://loop.dogclass.cn/m', '随便的字', '']) {
    assert.equal(g.LoopPhoneApp.pairHash(bad), '', bad);
  }
});
