'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fixture, deferred, source } = require('./helpers/loop-window.js');
const tick = () => new Promise(resolve => setImmediate(resolve));
function page(extra = {}) {
  const h = fixture({ AI: {}, ACTS: {}, fmtTime: String, fmtBytes: String, ...extra });
  h.part('app.js', 'function renderUpdate(', '// ---------------------------------------------------------------- 连接状态');
  const p = h.load('pages', 'A, P, SET, ACT, wins, finding, row, login, load, loadStats, paint, settings, setPaint, relaySec, relayTick, QRD, relayPair, saveNode');
  return { ...h, ...p };
}

function accountPage() {
  const checks = { claude: { installed: false }, codex: { installed: true }, agy: { installed: true }, opencode: { installed: true } };
  const sub = { accounts: [{ slot: 'default', loggedIn: false }] };
  const providers = ['deepseek', 'zhipuai', 'moonshotai-cn'].map(provider => ({ provider, loggedIn: false, defaultModel: '默认' }));
  const replies = { '/accounts': sub, '/ai/accounts?tool=codex': sub, '/ai/accounts?tool=agy': sub,
    '/ai/accounts?tool=opencode': { providers }, '/flow/status': { localExec: false, executors: [] } };
  const h = page({ navigator: { userAgent: 'Windows' }, nodeApi: async () => ({ checks }), vps: async url => replies[url] });
  h.ctx.S.page = 'claude';
  const pane = h.add('page-claude');
  const marked = () => [...pane.innerHTML.matchAll(/<section class="lpa-pc" aria-label="([^"]+)" data-guided="\w+" tabindex="-1">/g)].map(m => m[1]);
  const choose = k => h.ACT.guide({ dataset: { k } });
  return { ...h, pane, marked, choose, replies, checks, providers };
}

test('零账号读完才显示引导，按量和已有账号只高亮所选三家，键盘焦点随选择移动', async () => {
  const h = accountPage(), pending = deferred();
  h.replies['/ai/accounts?tool=opencode'] = pending.promise;
  const done = h.ctx.localAccountPage(); await tick();
  assert.doesNotMatch(h.pane.innerHTML, /先选哪家/);
  pending.resolve({ providers: h.providers }); await done;
  const html = h.pane.innerHTML;
  assert.match(html, /先选哪家.*想最快用上，国内直连、按量充钱.*我本来就有 Claude \/ Codex \/ 反重力账号.*lpa-grid/s);
  assert.deepEqual(h.marked(), []);
  let scroll;
  const card = h.add('page-claude [data-guided]', { dataset: { guided: 'payg' }, scrollIntoView(opt) { scroll = opt.block; } });
  h.choose('payg');
  assert.deepEqual(h.marked(), ['DeepSeek', 'GLM', 'Kimi']);
  assert.match(h.pane.innerHTML, /data-k="payg" aria-pressed="true"/);
  assert.match(h.pane.innerHTML, /充几块钱就能跑几十次，不用海外网络/);
  assert.equal(h.ctx.document.activeElement, card);
  assert.equal(scroll, 'start');
  const refreshed = h.add('再次画出的第一张卡');
  h.pane.querySelector = sel => sel === '[data-guided="payg"]' ? refreshed : null;
  h.checks.claude.installed = true; h.paint();
  assert.equal(h.ctx.document.activeElement, refreshed, '账号状态刷新后仍能从高亮处按 Tab');
  h.checks.claude.installed = false;
  h.choose('subs');
  assert.deepEqual(h.marked(), ['Claude', 'Codex', '反重力']);
  assert.doesNotMatch(h.pane.innerHTML, /充几块钱/);
  assert.match(h.pane.innerHTML, /data-lpa="install" data-tool="claude".*data-lpa="login" data-k="codex:default".*data-lpa="login" data-k="agy:default"/s);
  const css = source('loop/loop.css');
  assert.match(css, /\.lpa-guide > div \{[^}]*flex-wrap: wrap/);
  assert.match(css, /\.lpa-pc\[data-guided\].*border-color: var\(--lp-accent\)/);
  assert.match(css, /\.lpa-pc\[data-guided\].*data-lpa="install".*data-lpa="login"[^{}]*\{[^}]*background:/);
});

test('收起引导后清掉高亮，刷新和重新打开都记得，还能再展开', async () => {
  const h = accountPage();
  await h.load();
  h.choose('payg'); h.ACT['guide-toggle']();
  assert.equal(h.store.get('lp.accountGuideClosed'), '1');
  await h.load();
  assert.deepEqual(h.marked(), []);
  assert.doesNotMatch(h.pane.innerHTML, /想最快用上|充几块钱/);
  const fresh = accountPage();
  fresh.store.set('lp.accountGuideClosed', h.store.get('lp.accountGuideClosed'));
  await fresh.load();
  assert.doesNotMatch(fresh.pane.innerHTML, /想最快用上/);
  assert.match(fresh.pane.innerHTML, /aria-expanded="false">帮我选账号/);
  fresh.ACT['guide-toggle']();
  assert.equal(fresh.store.get('lp.accountGuideClosed'), '0');
  assert.match(fresh.pane.innerHTML, /想最快用上/);
});

test('任一家可用就撤下引导和高亮，只有没装程序的旧登录记录仍需引导', async () => {
  for (const login of [
    h => { h.replies['/ai/accounts?tool=codex'] = { accounts: [{ slot: 'work', loggedIn: true }] }; },
    h => { h.providers[2].loggedIn = true; },
    h => { h.checks.agy.loggedIn = true; },
    h => { h.replies['/flow/status'].executors = [{ id: 'codex', installed: true, loggedIn: true }]; },
  ]) {
    const h = accountPage();
    h.replies['/accounts'] = { accounts: [{ slot: 'old', loggedIn: true }] };
    await h.load();
    assert.match(h.pane.innerHTML, /想最快用上/);
    h.choose('subs');
    login(h); await h.load();
    assert.doesNotMatch(h.pane.innerHTML, /guide-toggle|想最快用上|data-guided/);
  }
});

test('账号「⋯」菜单点了一项后先收起：确认框取消后菜单不再挂着', async () => {
  const h = accountPage();
  await h.ctx.localAccountPage();
  let removed = 0; h.ctx.removeAiAccounts = async () => { removed++; }; // 确认框里点了「取消」：什么也不做
  h.A.menu = 'codex:default'; h.paint();
  assert.match(h.pane.innerHTML, /class="lpa-pop"/);
  const onClick = h.events.click.find(fn => String(fn).includes('#page-claude [data-lpa]'));
  const b = { dataset: { lpa: 'remove', k: 'codex:default' }, disabled: false };
  b.closest = s => (s.includes('[data-lpa]') ? b : null);
  await onClick({ target: b });
  assert.equal(removed, 1); assert.equal(h.A.menu, '');
  assert.doesNotMatch(h.pane.innerHTML, /class="lpa-pop"/);
});

test('确认框标题按纯文本放名字：带撇号和 & 的名字原样显示，不露出 HTML 实体', async () => {
  const h = page(), titles = [];
  h.ctx.ask = async title => { titles.push(title); return null; };
  await h.SET['relay-revoke']({ dataset: { n: "Bert's iPhone", i: '1' } });
  h.P.cloud = { sources: [{ id: 's1', name: '构建 & 测试' }] };
  await h.SET['cloud-rotate']({ dataset: { i: 's1' } });
  await h.SET['cloud-del']({ dataset: { i: 's1' } });
  assert.deepEqual(titles, ['吊销「Bert\'s iPhone」？', '给「构建 & 测试」换密钥？', '删除信号源「构建 & 测试」？']);
});

test('账号读取失败不误报零账号', async () => {
  const h = accountPage();
  h.replies['/ai/accounts?tool=codex'] = { failed: '连接断开' };
  await h.load();
  assert.match(h.pane.innerHTML, /连接断开/);
  assert.doesNotMatch(h.pane.innerHTML, /想最快用上/);
});

test('额度有效零值照常，空值、越界或查失败单列未知，摘要不误报全都够', () => {
  const h = page(); h.ctx.S.features.quotaProbe = true;
  const a = { loggedIn: true, slot: '默认' };
  h.A.lists.codex = { accounts: [a] };
  for (const bad of [null, undefined, '', '   ', -1, 111, false, '未知']) {
    const q = h.A.q['codex:默认'] = h.wins('codex', { data: { five_hour: { percent: bad }, weekly: { percent: 0 } } });
    assert.equal(q.w[0].left, null); assert.equal(q.w[1].left, 100);
    assert.match(h.row('codex', a), /额度未知.*100%/s); assert.match(h.finding(), /额度未知/);
  }
  h.A.q['codex:默认'] = h.wins('codex', { data: { weekly: { percent: '91' } } });
  h.A.lists.claude = { accounts: [a] }; h.A.q['claude:默认'] = h.wins('claude', { error: 'network' });
  assert.match(h.finding(), /9%.*额度未知.*Claude/); assert.doesNotMatch(h.finding(), /都还够/);
});
test('没有 installed 的 Claude 和不在已安装列表的 OpenCode 仍有安装指引，检测针对指定工具', async () => {
  const calls = [], pg = deferred();
  const h = page({ nodeApi: async b => {
    if (!b) return { checks: { claude: { installed: false } } };
    if (b.action === 'payg-keys') return { providers: [], models: [] }; // 自带 Key 读一遍，跟检测无关
    calls.push(b.executor); return { installed: true };
  }, vps: async url => {
    if (url.includes('opencode')) return pg.promise;
    if (url === '/flow/status') return { localExec: false, executors: [] };
    return { accounts: [{ slot: 'default' }] };
  } });
  h.ctx.S.page = 'claude'; const el = h.add('page-claude');
  const done = h.load(); await tick();
  assert.match(el.innerHTML, /data-lpa="detect" data-tool="claude"/);
  assert.match(el.innerHTML, /怎么装 OpenCode/); assert.doesNotMatch(el.innerHTML, /data-lpa="payg-login"/);
  pg.resolve({ providers: [] }); await done;
  await h.ACT.detect({ dataset: { tool: 'claude' } });
  assert.deepEqual(calls, ['claude']); assert.match(el.innerHTML, /data-k="claude:default"/);
  assert.doesNotMatch(el.innerHTML, /data-lpa="detect" data-tool="claude"/);
  await h.ACT.refresh();
  assert.match(el.innerHTML, /data-lpa="detect" data-tool="claude"/);
  assert.doesNotMatch(el.innerHTML, /data-k="claude:default"/);
});
test('只找到登录脚本或账号读取失败时仍能定位程序位置，只聚焦所选工具，不自动写入', async () => {
  const calls = [], h = page({ nodeApi: async b => {
    if (b?.action === 'payg-keys') return { providers: [], models: [] };
    assert.equal(b, undefined); return { checks: { claude: { installed: false }, codex: { installed: false } } };
  }, vps: async url => {
    if (url === '/accounts') throw Error('暂时不可用');
    if (url === '/flow/status') return { localExec: false, executors: [] };
    return { installed: true, accounts: [{ slot: 'default' }] };
  }, LPT: { leave() {} }, go(name) { h.ctx.S.page = name; }, agView(name) { calls.push(name); } });
  h.ctx.S.page = 'claude'; const el = h.add('page-claude');
  await h.load();
  for (const id of ['claude', 'codex', 'opencode']) assert.ok(el.innerHTML.includes(`data-lpa="locate" data-tool="${id}"`));
  assert.match(el.innerHTML, /codex\.exe/); assert.match(el.innerHTML, /保存设置/);
  assert.doesNotMatch(el.innerHTML, /data-k="codex:default"/);
  h.ctx.ACTS['local-node-open'] = async () => { calls.push('打开'); };
  const input = h.add('node-bin-codex', { value: '原位置', scrollIntoView() {}, select() { calls.push('选中'); } });
  await h.ACT.locate({ dataset: { tool: 'codex' } });
  assert.equal(h.ctx.document.activeElement, input); assert.equal(input.value, '原位置');
  assert.deepEqual(calls, ['dispatch', '打开', '选中']);
  assert.match(h.notices.at(-1)[0], /保存设置/);
  h.ctx.ACTS['local-node-open'] = async () => { h.ctx.S.page = 'settings'; };
  h.ctx.document.activeElement = null;
  await h.ACT.locate({ dataset: { tool: 'codex' } });
  assert.equal(h.ctx.document.activeElement, null);
});
test('登录在官方流程结束前只报正在打开，同一个账号只提交一次，拒绝时不报成功', async () => {
  const pending = deferred(), calls = [];
  const h = page({ localLogin: slot => { calls.push(slot); return pending.promise; } });
  const a = h.login('codex', '默认'); await h.login('codex', '默认');
  assert.deepEqual(calls, ['默认']); assert.match(h.notices[0][0], /正在打开/);
  pending.reject(Error('打不开登录窗口')); await a;
  assert.match(h.notices.at(-1)[0], /打不开/); assert.ok(h.notices.every(([, kind]) => kind !== 'ok'));
});

test('刷新额度时保留上次查到的数直到新结果回来，不闪「额度未知」；退出登录的账号才丢掉', async () => {
  const hold = deferred();
  let accounts = [{ loggedIn: true, slot: 'a' }, { loggedIn: true, slot: 'b' }];
  const h = page({ vps: async url => url.startsWith('/ai/quota') ? hold.promise : url.startsWith('/ai/accounts?tool=codex') ? { accounts } : url === '/flow/status' ? {} : { accounts: [] } });
  h.ctx.S.features.quotaProbe = true;
  h.A.q['codex:a'] = h.wins('codex', { data: { weekly: { percent: 40 } } });
  h.A.q['codex:b'] = h.wins('codex', { data: { weekly: { percent: 70 } } });
  accounts = [{ loggedIn: true, slot: 'a' }, { loggedIn: false, slot: 'b' }];
  const run = h.load(true); await tick(); await tick();
  assert.equal(h.A.q['codex:a'].w[0].left, 60, '查询还没回来：保留旧数');
  assert.equal(h.A.q['codex:b'], undefined, '退出登录的账号不留旧额度');
  assert.doesNotMatch(h.finding(), /额度未知/);
  hold.resolve({ data: { weekly: { percent: 10 } } }); await run;
  assert.equal(h.A.q['codex:a'].w[0].left, 90);
});

test('切换用量的账号类型后，迟到的查询不能贴到另一家名下', async () => {
  const pending = deferred(), h = page({ vps: url => url.includes('codex') ? pending.promise : { tokens: 2 } });
  const old = h.loadStats(); h.A.usage = 'claude'; await h.loadStats(); pending.resolve({ tokens: 1 }); await old;
  assert.equal(h.A.stats.tool, 'claude'); assert.equal(h.A.stats.tokens, 2);
});

const local = { config: { enabled: true, projects: [{ id: '资料', path: '/资料', trusted: true }], concurrency: 1 }, running: [], today: 2 };
test('回环和 VPS 设置都只链接到所用云端的浏览器列表，地址不带登录材料', () => {
  const h = page({ feishuSettings: async () => {}, showBackups: async () => {}, STATE_TEXT: {}, pvIp: String });
  const settings = h.add('page-settings');
  h.ctx.S.page = 'settings'; h.P.st = local;
  for (const loggedIn of [false, true]) {
    h.P.cloud = { loggedIn, base: 'https://my-cloud.example.org', email: 'a@example.org' };
    h.setPaint();
    assert.match(settings.innerHTML, /id="lps-cloud"[\s\S]*href="https:\/\/my-cloud\.example\.org\/account#sessions" target="_blank" rel="noopener noreferrer">登录过的浏览器/);
  }
  for (const base of ['javascript:alert(1)', 'https://user:pass@example.org', 'http://example.org']) {
    assert.equal(h.ctx.cloudSessionsLink(base), '');
  }
  assert.equal(h.ctx.cloudSessionsLink('https://my-cloud.example.org/path?code=secret#token'),
    h.ctx.cloudSessionsLink('https://my-cloud.example.org'), '只取源站，路径、查询参数和片段都不带过去');

  h.part('app.js', 'function renderSettings()', 'for (const [selector, option]');
  for (const id of ['[data-act="idle-save"]', 'set-chat-switch', 'set-workdir']) h.add(id);
  const connection = h.add('set-conn');
  h.ctx.S = { ready: false, st: { local: {}, tunnel: {} }, connection: { cloudBase: 'http://127.0.0.1:3910' } };
  h.ctx.renderSettings();
  assert.match(connection.innerHTML, /云端账号.*href="http:\/\/127\.0\.0\.1:3910\/account#sessions".*登录过的浏览器/);
});

test('本机设置先显示，云端读完不抹掉源名称和光标；更改并发只提交这一项', async () => {
  const cloud = deferred(), patches = [];
  const h = page({
    nodeApi: async b => { if (b) patches.push(b); return b?.action === 'trust' ? { config: { projects: [{ id: '资料', path: '/资料' }] } } : local; },
    vps: url => url.startsWith('/flow/cloud') ? cloud.promise : Promise.resolve({}),
    api: async () => ({ version: '1' }),
  });
  h.ctx.S.page = 'settings';
  const el = h.add('page-settings');
  await h.settings(); assert.match(el.innerHTML, /资料/); assert.match(el.innerHTML, /改回每单都问/);
  assert.match(el.innerHTML, /不用登录云端/); assert.doesNotMatch(el.innerHTML, /200 条/);
  const old = h.add('lps-cloud-src', { value: '新写的名称', defaultValue: '', selectionStart: 2, selectionEnd: 4, closest() { return this; } });
  old.focus();
  let selection;
  const current = h.add('lps-cloud-src', { defaultValue: '', setSelectionRange(a, b) { selection = [a, b]; } });
  el.querySelectorAll = sel => sel === 'input.lps-in' ? [old] : [];
  cloud.resolve({ loggedIn: false }); await tick();
  assert.equal(current.value, '新写的名称'); assert.deepEqual(selection, [2, 4]);
  await h.saveNode(() => ({ concurrency: 2 }));
  assert.deepEqual(Object.keys(patches[0].config), ['concurrency']);
  assert.match(el.innerHTML, /data-lps="untrust" data-project="资料" data-path="\/资料"/);
  assert.equal(await h.SET.untrust({ dataset: { project: '资料', path: '/资料' } }), true);
  assert.equal(patches[1].action, 'trust'); assert.equal(patches[1].on, false); assert.equal(patches[1].project, '资料');
  assert.doesNotMatch(el.innerHTML, /data-lps="untrust"/);
});
test('存底不卡对话 G：设置页高级里列外置存底，删前确认、取消不删，删完重读；手机上不显示', async () => {
  const calls = [];
  let stores = [{ id: 'a1', path: 'G:\\视频<1>', bytes: 2048, files: 30, lastUsed: 1, sessions: 2, missing: true }];
  const h = page({
    nodeApi: async () => local, api: async () => ({ version: '1' }), agoText: () => '3 天前',
    vps: async (url, o) => { calls.push([url, o?.body]); return url === '/flow/code/snap-stores' ? { root: '', defaultRoot: '<盘>:\\.loop-store', stores } : {}; },
  });
  h.ctx.S.page = 'settings';
  const el = h.add('page-settings');
  await h.settings(); await tick();
  assert.match(el.innerHTML, /<h2>存底<\/h2>/);
  assert.ok(el.innerHTML.includes('G:\\视频&lt;1&gt;'), '路径转义');
  assert.match(el.innerHTML, /30 个文件 · 3 天前用过 · 2 个会话在用/);
  assert.match(el.innerHTML, /文件夹不在了/);
  assert.match(el.innerHTML, /&lt;盘&gt;:\\.loop-store/);
  const asked = [];
  h.ctx.ask = async (title, o) => { asked.push([title, o.html]); return null; };
  await h.SET['snap-del']({ dataset: { id: 'a1' } });
  assert.match(asked[0][1], /不能再一键恢复（现在有 2 个会话在用）/);
  assert.ok(!calls.some(([, b]) => b?.action === 'remove'), '取消就不删');
  h.ctx.ask = async () => true;
  await h.SET['snap-del']({ dataset: { id: 'a1' } });
  assert.equal(JSON.stringify(calls.find(([, b]) => b?.action === 'remove')), JSON.stringify(['/flow/code/snap-stores', { action: 'remove', id: 'a1' }]));
  stores = []; await h.SET['snap-load']();
  assert.match(el.innerHTML, /还没有：在 Code 页/);
  // 手机：不读也不画
  const ph = page({ nodeApi: async () => local, api: async () => ({}), vps: async (url) => { calls.push([url]); return {}; }, LoopPhone: {} });
  ph.ctx.S.page = 'settings'; const pel = ph.add('page-settings'); calls.length = 0;
  await ph.settings(); await tick();
  assert.doesNotMatch(pel.innerHTML, /<h2>存底<\/h2>/);
  assert.ok(!calls.some(([u]) => u === '/flow/code/snap-stores'));
});
test('改回每单都问只作用于显示的原文件夹，路径变了、返回时仍记住均不提示成功', async () => {
  const calls = [], h = page({ nodeApi: async b => { if (b) calls.push(b); return local; } });
  h.P.st = local;
  assert.equal(await h.SET.untrust({ dataset: { project: '资料', path: '/旧资料' } }), false);
  assert.equal(calls.length, 0); assert.match(h.P.note, /变动/);
  assert.equal(await h.SET.untrust({ dataset: { project: '资料', path: '/资料' } }), false);
  assert.equal(calls.length, 1); assert.match(h.P.note, /没能确认/);
});

test('配对计时不等联网，旧手机、过期或已关闭弹窗的结果均不报新增', async () => {
  const pending = deferred(), h = page({
    LoopQR: { svg: () => '模拟二维码' },
    vps: (_, b) => b ? Promise.resolve({ url: '示例', expiresAt: Date.now() + 30000, pairId: '新手机' }) : pending.promise,
  });
  h.ctx.S.page = 'settings'; h.ctx.S.features.phoneRelay = true;
  const parts = {}, dialog = h.add('lp-qr', { open: false, showModal() { this.open = true; },
    querySelector(k) { return parts[k] ||= h.add(k); }, close() { this.open = false; } });
  const next = () => h.timers.get(h.QRD.timer).fn();
  await h.relayPair();
  assert.match(dialog.innerHTML, /role="timer" aria-live="off"/); assert.doesNotMatch(dialog.innerHTML, /lp-qr-left" role="status/);
  next(); next(); next(); assert.ok(h.QRD.pending); h.QRD.exp = 0; next();
  assert.match(parts['#lp-qr-note'].textContent, /过期/); assert.equal(parts['[data-qr="again"]'].hidden, false);
  pending.resolve({ phones: [{ id: '新手机' }] }); await tick(); assert.equal(h.notices.length, 0);
  await h.relayPair(); const late = deferred(); h.ctx.vps = () => late.promise;
  next(); next(); next(); dialog.close(); late.resolve({ phones: [{ id: '新手机' }] }); await tick();
  assert.equal(h.notices.length, 0);
  h.ctx.vps = async (_, b) => b ? { url: '示例', expiresAt: Date.now() + 30000, pairId: '新手机' } : { phones: [{ id: '旧手机' }] };
  await h.relayPair(); next(); next(); next(); await tick(); assert.equal(h.notices.length, 0);
  h.ctx.vps = async () => ({ phones: [{ id: '新手机', name: '新手机' }] });
  next(); next(); next(); await tick(); assert.equal(h.notices.length, 1); assert.match(h.notices[0][0], /已配对.*新手机/);
  h.P.relay = { loggedIn: true, phones: [{}, {}, {}] }; assert.match(h.relaySec(), /请先吊销一台/);
});

test('按量 API 的设置说明直连不受此上限约束，读取失败保留入口，迟到结果作废', async () => {
  const a = deferred(), h = page({ vps: () => a.promise, nodeApi: async () => ({ state: 'unconfigured' }), friendlyErr: e => e.message });
  h.run(source('gateway.js'), 'gateway.js');
  const first = h.ctx.gwLoopLoad();
  h.ctx.vps = async () => { throw Error('断开'); }; await h.ctx.gwLoopLoad();
  a.resolve({ caps: { tokens: {}, amount: {} } }); await first;
  const text = h.ctx.gwLoopPanel();
  assert.match(text, /直连和订阅账号不受/); assert.match(text, /去 AI 账号/);
  assert.match(text, /没读到每单上限/); assert.match(text, /gw-loop-refresh/); assert.doesNotMatch(text, /gateway\.json|>修改</);
});
function emptyCaps() {
  return { tokens: { light: null, mid: null, heavy: null, defaults: { light: 2e6, mid: 5e6, heavy: 1e7 } },
    amount: { light: null, mid: null, heavy: null } };
}
test('每单上限支持分，过小的金额和小数 token 不发送，空值按默认', async () => {
  const caps = emptyCaps(), pushed = [];
  const h = page({ vps: async (url, opts) => {
    if (!opts) return { caps };
    pushed.push(opts.body.values); return { caps: opts.body.values };
  }, nodeApi: async () => ({}) });
  h.run(source('gateway.js'), 'gateway.js'); await h.ctx.gwLoopLoad();
  let amount = '0.001', tokens = '';
  h.ctx.ask = async (_, { fields }) => {
    const money = fields.find(f => f.name === 'amount_light'), qty = fields.find(f => f.name === 'tokens_light');
    assert.equal(money.step, '0.01'); assert.equal(money.min, 0.01); assert.equal(money.max, 10000);
    assert.equal(qty.min, 1); assert.equal(qty.max, 1e9);
    return { ...Object.fromEntries(fields.map(f => [f.name, ''])), amount_light: amount, tokens_light: tokens };
  };
  await assert.rejects(h.ctx.ACTS['gw-caps'](), /金额/);
  amount = '0.32'; tokens = '1.5'; await assert.rejects(h.ctx.ACTS['gw-caps'](), /整数/);
  tokens = '1200'; await h.ctx.ACTS['gw-caps']();
  assert.equal(pushed.length, 1); assert.equal(pushed[0].amount.light, 0.32);
  assert.equal(pushed[0].tokens.light, 1200); assert.equal(pushed[0].tokens.mid, null);
  assert.match(h.ctx.gwLoopPanel(), /¥0.32/); assert.match(h.notices.at(-1)[0], /已保存/);
});
test('上限缺档时不能误清空，旧值为零可纠正，连点和不符的回执不报保存成功', async () => {
  let caps = emptyCaps(), posts = 0;
  delete caps.amount.heavy;
  const pending = deferred();
  const h = page({ vps: async (url, opts) => {
    if (!opts) return { caps };
    posts++; return pending.promise;
  }, nodeApi: async () => ({ state: 'unconfigured' }) });
  h.run(source('gateway.js'), 'gateway.js'); await h.ctx.gwLoopLoad();
  assert.match(h.ctx.gwLoopPanel(), /没读到每单上限/); assert.doesNotMatch(h.ctx.gwLoopPanel(), /gw-caps/);
  await assert.rejects(h.ctx.ACTS['gw-caps'](), /完整/);
  caps = emptyCaps(); caps.amount.light = 0; await h.ctx.gwLoopLoad();
  assert.match(h.ctx.gwLoopPanel(), /请修改或清空/);
  h.ctx.ask = async (_, { fields }) => ({ ...Object.fromEntries(fields.map(f => [f.name, ''])), amount_light: '0.25' });
  const first = h.ctx.ACTS['gw-caps'](); await tick();
  await h.ctx.ACTS['gw-caps'](); assert.equal(posts, 1);
  pending.resolve({ caps }); await assert.rejects(first, /重新读取后核对/);
  assert.ok(!h.notices.some(([s]) => s.includes('已保存'))); assert.doesNotMatch(h.ctx.gwLoopPanel(), /¥0.25/);
  await assert.rejects(h.ctx.ACTS['gw-caps'](), /重新读取后核对/); assert.equal(posts, 2);
});

test('回环设置在记录与用量旁打开产品页，重绘时沿用同一份产品归组控件', async () => {
  const h = page({ nodeApi: async () => local, api: async () => ({ version: '1' }),
    vps: async route => route === '/flow/products?settings=1'
      ? { repos: [{ repo: 'node:local-pc/api', name: 'api', product: '' }] } : {} });
  h.ctx.S.page = 'settings';
  const el = h.add('page-settings'), panel = h.add('product-settings'), mounted = [];
  h.add('lps-products', { append: child => mounted.push(child) });
  h.run(source('products.js'), 'products.js');
  await h.settings();
  assert.match(el.innerHTML, /data-lp-view="log">记录与用量<\/button>\s*<button [^>]*data-lp-view="log" data-lp-products="1">产品/);
  assert.match(el.innerHTML, /<h2>产品归组<\/h2>/);
  assert.match(panel.innerHTML, /node:local-pc\/api/);
  el.dataset.lpHtml = '';
  h.setPaint();
  assert.ok(mounted.length >= 2 && mounted.every(child => child === panel));
  assert.ok(!el.innerHTML.includes('node:local-pc/api'));
});

test('回环产品入口选中共用账本的产品页签，点记录与用量能切回原页签', async () => {
  const html = source('index.html');
  for (const page of [html, require('../../local/loop-html.js').loopIndex(html, { title: '回环' })]) {
    assert.match(page, /src="app\.js"[\s\S]*src="products\.js"/);
    for (const id of ['product-settings', 'fl-ledger-card', 'fl-ledger-tabs', 'fl-ledger', 'fl-products'])
      assert.equal(page.split('id="' + id + '"').length, 2, id);
  }
  const calls = [];
  const h = fixture({ ACTS: {}, loadLedger: () => calls.push('ledger'), agCounts() {}, agRenderChats() {}, AG_VIEWS: new Set(['log']),
    vps: async route => { calls.push(route); return { current: { quarter: '2026-Q4', rows: [], at: Date.now() }, previousQuarter: '2026-Q3' }; },
    go: page => { h.ctx.S.page = page; }, LPT: { leave() {} }, store: { get() {}, set() {} } });
  const box = h.add('fl-products', { hidden: true }), ledger = h.add('fl-ledger'), doc = h.ctx.document;
  h.add('product-settings');
  h.add('fl-ledger-card', { scrollIntoView: () => calls.push('card') });
  h.add('main', { before() {} });
  const create = doc.createElement;
  doc.createElement = tag => Object.assign(create(tag), { after() {}, querySelector: () => h.add(tag + '-button') });
  h.ctx.S.page = 'settings';
  h.run(source('products.js'), 'products.js');
  h.part('flow.js', 'function agView(v)', "document.addEventListener('click'");
  h.load('shell');
  const click = h.events.click.find(fn => fn.toString().includes('dataset.lpView'));
  click({ target: { closest: () => ({ dataset: { lpView: 'log', lpProducts: '1' } }) } });
  await tick();
  assert.deepEqual([h.ctx.S.page, box.hidden, ledger.hidden, ...calls], ['flow', false, true, '/flow/products', 'card']);
  assert.match(box.innerHTML, /还没有产品/);
  click({ target: { closest: () => ({ dataset: { lpView: 'log' } }) } });
  assert.deepEqual([box.hidden, ledger.hidden, calls.at(-1)], [true, false, 'ledger']);
});

test('O4/U9 设置页分常用与高级，高级默认折叠并记住展开状态，折叠不改设置读写', async () => {
  const h = page({ nodeApi: async () => local, vps: async () => ({}), api: async () => ({ version: '1' }) });
  h.ctx.S.page = 'settings';
  const el = h.add('page-settings');
  await h.settings();
  assert.match(el.innerHTML, /class="lps-grp-h">常用</);
  assert.match(el.innerHTML, /<details id="lps-adv" class="lps-adv">/);
  assert.doesNotMatch(el.innerHTML, /<details id="lps-adv" class="lps-adv" open>/);
  // 模拟用户展开高级设置控件，触发 toggle 事件并记住偏好
  h.events.toggle.forEach(fn => fn({ target: { id: 'lps-adv', open: true } }));
  assert.equal(h.store.get('lp.setAdv'), '1');
  el.dataset.lpHtml = ''; h.setPaint();
  assert.match(el.innerHTML, /<details id="lps-adv" class="lps-adv" open>/);
  // 升级/重新加载后已经展开过的仍保持展开
  const h2 = page({ nodeApi: async () => local, vps: async () => ({}), api: async () => ({ version: '2' }) });
  h2.store.set('lp.setAdv', '1'); h2.ctx.S.page = 'settings';
  const el2 = h2.add('page-settings');
  await h2.settings();
  assert.match(el2.innerHTML, /<details id="lps-adv" class="lps-adv" open>/);
});

test('⑥-1 按量 API 上限有一项不合规时仍展示卡片并允许点修改纠正，缺档仍拦住', async () => {
  const caps = emptyCaps();
  caps.amount.light = -2;
  caps.tokens.mid = 1.5;
  const pushed = [];
  const h = page({
    vps: async (_, opts) => opts ? (pushed.push(opts.body.values), { caps: opts.body.values }) : { caps },
    nodeApi: async () => ({ state: 'unconfigured' }),
  });
  h.run(source('gateway.js'), 'gateway.js');
  await h.ctx.gwLoopLoad();
  const panel = h.ctx.gwLoopPanel();
  assert.match(panel, /data-act="gw-caps"/);
  assert.match(panel, /格式不合规/);
  let receivedFields;
  h.ctx.ask = async (_, { fields }) => {
    receivedFields = fields;
    return { ...Object.fromEntries(fields.map(f => [f.name, ''])), amount_light: '0.50', tokens_mid: '1000' };
  };
  await h.ctx.ACTS['gw-caps']();
  assert.equal(receivedFields.find(f => f.name === 'amount_light').value, '');
  assert.equal(pushed.length, 1);
  assert.equal(pushed[0].amount.light, 0.5);
  assert.equal(pushed[0].tokens.mid, 1000);
});

test('N2 ④-1：Windows 上没装 Claude 给「一键安装」；装不上说原因并展开 npm 后备；装好重新读一遍', async () => {
  const calls = [], res = [{ ok: false, error: '连不上 Claude 官网，换个网络再试', hint: 'npm' }, { ok: true, installed: true }];
  let installed = false;
  const h = page({ navigator: { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }, nodeApi: async b => {
    if (!b) return { checks: { claude: { installed } } };
    if (b.action === 'payg-keys') return { providers: [], models: [] };
    calls.push(b); const r = res.shift(); if (r.installed) installed = true; return r;
  }, vps: async url => (url === '/flow/status' ? { localExec: false, executors: [] } : { accounts: [{ slot: 'default' }] }), toast() {} });
  h.ctx.S.page = 'claude'; const el = h.add('page-claude');
  await h.load(); await tick();
  assert.match(el.innerHTML, /data-lpa="install" data-tool="claude">一键安装 Claude/);
  assert.match(el.innerHTML, /<details class="lpa-how" data-help="npm-claude">/, '没出错时 npm 后备收着');
  await h.ACT.install({ dataset: { tool: 'claude' } }); await tick();
  assert.equal(JSON.stringify(calls[0]), JSON.stringify({ action: 'install', executor: 'claude' }));
  assert.match(el.innerHTML, /role="alert">连不上 Claude 官网/);
  assert.match(el.innerHTML, /data-help="npm-claude" open/, '出错了把 npm 后备展开');
  await h.ACT.install({ dataset: { tool: 'claude' } }); await tick(); await tick();
  assert.doesNotMatch(el.innerHTML, /一键安装 Claude/, '装好后不再显示安装卡');
});

test('N2V U11/U12：账号网格自适应不低于 290px 且上限 3 列；账号状态与用量图表加载用骨架、报错仍用文字；设置页保留深浅色切换', async () => {
  const css = source('loop/loop.css');
  assert.match(css, /\.lpa-grid\s*\{[^}]*grid-template-columns:\s*repeat\(auto-fit,\s*minmax\(290px,\s*1fr\)\)/);
  assert.match(css, /\.lpa-grid\s*\{[^}]*max-width:\s*1180px/);
  assert.doesNotMatch(css, /\.lpa-grid\s*\{\s*grid-template-columns:\s*repeat\(2/);
  assert.doesNotMatch(css, /\.lpa-grid\s*\{\s*grid-template-columns:\s*1fr;/);

  const h = page();
  h.ctx.S.page = 'claude';
  h.ctx.S.features.quotaProbe = true;
  h.ctx.S.features.usageLocal = true;
  const el = h.add('page-claude');
  // 账号、按量、用量均在读取中：显示骨架且带 aria-busy 与读屏文字
  h.paint();
  assert.match(el.innerHTML, /class="lp-skel-g[^"]*" role="status" aria-busy="true"/);
  assert.match(el.innerHTML, /lp-skel-bars/);
  assert.match(el.innerHTML, /class="lp-sr">用量读取中/);
  assert.match(el.innerHTML, /class="lp-sr">读取中/);

  // 单个账号额度读取中显示骨架
  h.A.lists.claude = { accounts: [{ slot: 'default', loggedIn: true }] };
  assert.match(h.row('claude', { slot: 'default', loggedIn: true }), /aria-busy="true"[\s\S]*额度读取中/);

  // 读取失败照旧是纯文字报错，不出骨架
  h.A.lists.claude = { failed: '连不上本机' };
  h.A.payg = { failed: '超时', providers: [] };
  h.A.stats = { tool: h.A.usage, failed: '没读到用量' };
  h.paint();
  assert.match(el.innerHTML, /读取失败：连不上本机/);
  assert.match(el.innerHTML, /没读到登录状态，请刷新/);
  assert.match(el.innerHTML, /读取失败：没读到用量/);

  // 设置页仍保留外观深浅色切换（跟随系统 / 浅色 / 深色）
  h.ctx.S.page = 'settings';
  const setEl = h.add('page-settings');
  h.setPaint();
  assert.match(setEl.innerHTML, /aria-label="深浅色"[\s\S]*跟随系统[\s\S]*浅色[\s\S]*深色/);
});

// ---- N3 C 单 · O2：没装命令行的三件套、没装 OpenCode 也能「已有 API Key？直接填」、新手清单跳过来高亮没就绪的卡片 ----
function bareAccount() {
  const KEY = 'sk-live-0123456789abcdefQRST';
  const keys = { providers: ['deepseek', 'kimi', 'zhipu', 'custom'].map(id => ({ id, name: id, hasKey: false, tail: '' })), models: [], names: {} };
  const posts = [];
  const checks = { claude: { installed: false }, codex: { installed: false }, agy: { installed: false }, opencode: { installed: false } };
  const h = page({ navigator: { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }, toast() {},
    nodeApi: async b => {
      if (!b) return { checks };
      posts.push(b);
      if (b.action === 'payg-keys') return keys;
      if (b.action === 'payg-key-save') {
        const k = keys.providers.find(p => p.id === b.provider); k.hasKey = true; k.tail = b.key.slice(-4);
        k.test = { ok: true, code: 'ok', text: '连通了，Key 可用' };
        keys.models = ['vpsc/deepseek/deepseek-flash'];
        return { ...keys, test: k.test };
      }
      throw Error('没想到的调用');
    },
    vps: async url => (url === '/flow/status' ? { localExec: false, executors: [] } : url.includes('opencode') ? { providers: [] } : { accounts: [] }) });
  h.ctx.S.page = 'claude';
  const pane = h.add('page-claude');
  return { ...h, pane, posts, KEY, keys, checks };
}

test('O2：没装的命令行卡片都有官方安装命令 + 复制、官方说明外链、「重新检测」', async () => {
  const h = bareAccount();
  await h.load();
  const html = h.pane.innerHTML;
  for (const [tool, cmd, url] of [
    ['codex', 'powershell -ExecutionPolicy ByPass -c &quot;irm https://chatgpt.com/codex/install.ps1 | iex&quot;', 'https://github.com/openai/codex'],
    ['agy', 'irm https://antigravity.google/cli/install.ps1 | iex', 'https://antigravity.google/docs/cli/getting-started'],
  ]) {
    assert.ok(html.includes(`data-lpa="copy" data-t="${cmd}"`), tool + ' 有复制命令');
    assert.ok(html.includes(`href="${url}"`), tool + ' 有官方说明');
    assert.ok(html.includes(`data-lpa="detect" data-tool="${tool}"`), tool + ' 有重新检测');
  }
  assert.ok(html.includes('href="https://code.claude.com/docs/en/setup"'));
  assert.ok(html.includes('data-t="irm https://claude.ai/install.ps1 | iex"'), 'Claude 的后备里也有官方一行命令');
  assert.ok(html.includes('data-t="npm install -g @opencode/cli"') && html.includes('data-lpa="detect" data-tool="opencode"'));
  assert.doesNotMatch(html, /网关/, '界面不出现「网关」');
});

test('O2：没装 OpenCode 也给「已有 API Key？直接填」，填完只显示尾号并提示还差装 OpenCode', async () => {
  const h = bareAccount(), asked = [];
  h.ctx.ask = async (title, opt) => { asked.push({ title, opt }); return { key: h.KEY }; };
  await h.load();
  for (const k of ['deepseek', 'zhipu', 'kimi', 'custom']) assert.ok(h.pane.innerHTML.includes(`data-lpa="key-fill" data-k="${k}"`), k + ' 有填 Key 按钮');
  assert.match(h.pane.innerHTML, /已有 API Key？直接填/);
  await h.ACT['key-fill']({ dataset: { k: 'deepseek' } });
  assert.equal(asked[0].opt.fields.find(f => f.name === 'key').type, 'password');
  assert.equal(JSON.stringify(h.posts.find(b => b.action === 'payg-key-save')), JSON.stringify({ action: 'payg-key-save', provider: 'deepseek', key: h.KEY }));
  const html = h.pane.innerHTML;
  assert.ok(!html.includes(h.KEY), '页面里没有完整 Key');
  assert.match(html, /尾号 <span class="mono">QRST<\/span>/);
  assert.match(html, /连通了，Key 可用/);
  assert.match(html, /还差一步：装 OpenCode/);
  assert.match(html, /按量 <b>0<\/b>\/4 已就绪/, '没装 OpenCode 时顶上的计数和卡片同口径，不算就绪');
  assert.ok(html.includes('data-lpa="key-test" data-k="deepseek"') && html.includes('data-lpa="key-del" data-k="deepseek"'));
  assert.doesNotMatch(html, /网关/);
  // 自定义要地址和模型
  await h.ACT['key-fill']({ dataset: { k: 'custom' } });
  assert.equal(asked[1].opt.fields.map(f => f.name).join(), 'name,baseURL,model,key');
});

test('O2：Key 没存成时重开弹窗，带回地址和模型、写上原因，Key 不带回来；取消就停', async () => {
  const h = bareAccount(), asked = [];
  const answers = [{ name: '内网', baseURL: 'https://llm.example.com/v1', model: 'm-1', key: h.KEY }, null];
  h.ctx.ask = async (title, opt) => { asked.push(opt); return answers.shift(); };
  const api = h.ctx.nodeApi;
  h.ctx.nodeApi = async b => (b?.action === 'payg-key-save' ? Promise.reject(Error('Key 不对或还没开通（服务商回 401），没有保存')) : api(b));
  await h.load();
  await h.ACT['key-fill']({ dataset: { k: 'custom' } });
  assert.equal(asked.length, 2, '失败后重开一次，取消后不再开');
  const v = Object.fromEntries(asked[1].fields.map(f => [f.name, f.value]));
  assert.equal([v.name, v.baseURL, v.model].join('|'), '内网|https://llm.example.com/v1|m-1');
  assert.ok(!v.key, 'Key 不回填');
  assert.match(asked[1].html, /class="lpa-key-err" role="alert">Key 不对或还没开通/);
  assert.ok(!asked[1].html.includes(h.KEY));
});

test('O2：新手清单第 2 步跳过来，高亮还没就绪的卡片，已就绪的不高亮', async () => {
  const h = bareAccount();
  h.checks.codex = { installed: true, loggedIn: true };
  const capture = h.events.click.find(fn => String(fn).includes('data-lp-todo'));
  assert.ok(capture, '有抓清单按钮的监听');
  capture({ target: { closest: s => (s === '[data-lp-todo]' ? {} : null) } });
  await h.ctx.localAccountPage();
  const marked = [...h.pane.innerHTML.matchAll(/aria-label="([^"]+)" data-guided="todo"/g)].map(m => m[1]);
  assert.deepEqual(marked, ['Claude', '反重力', 'DeepSeek', 'GLM', 'Kimi', '自定义 OpenAI 兼容']);
  assert.match(source('loop/loop-task.js'), /data-lp-nav="claude" data-lp-todo="1">去 AI 账号页连上/);
  // 下次正常进账号页不再高亮
  await h.ctx.localAccountPage();
  assert.doesNotMatch(h.pane.innerHTML, /data-guided="todo"/);
});

test('O2 追加：本机回环能自动下载 OpenCode 时，「还差一步」换成「首次使用会自动下载」+ 现在下载 / 进度 / 暂停，手动装收进「高级」', async () => {
  const h = bareAccount();
  let dl = { version: '2.4.3', supported: true, state: 'none', size: 132301057, got: 0, manual: { url: 'https://github.com/anomalyco/opencode/releases', dir: 'C:\\x\\tools\\opencode-2.4.3\\bin' } };
  const api = h.ctx.nodeApi;
  h.ctx.nodeApi = async b => {
    if (!b) return { checks: h.checks, opencodeDl: dl };
    if (b.action === 'opencode-dl') { h.posts.push(b); dl = { ...dl, state: b.cancel ? 'paused' : 'downloading', got: 40 * 1048576 }; return dl; }
    return api(b);
  };
  h.ctx.ask = async () => ({ key: h.KEY });
  await h.load();
  let html = h.pane.innerHTML;
  assert.match(html, /首次使用会自动下载 OpenCode（约 126 MB），填好 Key 就开始/);
  assert.match(html, /<summary>高级 \/ 我想自己装<\/summary>/);
  assert.ok(html.includes('data-t="npm install -g @opencode/cli"'), '手动装的官方命令还在「高级」里');
  await h.ACT['key-fill']({ dataset: { k: 'deepseek' } });
  html = h.pane.innerHTML;
  assert.doesNotMatch(html, /还差一步：装 OpenCode/);
  assert.match(html, /<b>首次使用会自动下载 OpenCode（约 126 MB）<\/b>/);
  assert.ok(html.includes('data-lpa="oc-dl">现在下载</button>'));
  assert.match(html, /不用装 Node\.js/);
  await h.ACT['oc-dl']({ dataset: {} });
  html = h.pane.innerHTML;
  assert.match(html, /<progress max="132301057" value="41943040"/);
  assert.match(html, /正在下载 OpenCode… 40 \/ 126 MB/);
  await h.ACT['oc-dl-stop']({ dataset: {} });
  assert.equal(JSON.stringify(h.posts.filter(b => b.action === 'opencode-dl')), JSON.stringify([{ action: 'opencode-dl' }, { action: 'opencode-dl', cancel: true }]));
  assert.ok(h.pane.innerHTML.includes('data-lpa="oc-dl">继续下载</button>'));
  // 下载失败：说明里带手动地址和文件夹，给「重试」「重新检测」
  dl = { ...dl, state: 'error', err: '下载失败。也可以自己下载 https://github.com/x（约 126 MB），放到 C:\\x\\tools\\opencode-2.4.3\\bin' };
  await h.load();
  html = h.pane.innerHTML;
  assert.match(html, /role="alert">下载失败。也可以自己下载/);
  assert.ok(html.includes('data-lpa="oc-dl">重试</button>') && html.includes('data-lpa="detect" data-tool="opencode">重新检测'));
  assert.doesNotMatch(html, /网关/);
  assert.ok(!html.includes(h.KEY));
});
test('信号源列表标出回复回调和回调映射（第 7 批 A / C），链到云端账号页设置；回调地址转义，密钥不经本机', () => {
  const h = page({ feishuSettings: async () => {}, showBackups: async () => {}, STATE_TEXT: {}, pvIp: String });
  const settings = h.add('page-settings');
  h.ctx.S.page = 'settings'; h.P.st = local;
  const sources = [
    { id: 's1', name: 'shop', ingestUrl: 'https://my-cloud.example.org/in/s1', replyHook: 'https://shop.example/<b>loop</b>/…', mapping: { title: '支付异常：{{event}}' } },
    { id: 's2', name: 'app', ingestUrl: 'https://my-cloud.example.org/in/s2', replyHook: null, mapping: null },
  ];
  h.P.cloud = { loggedIn: true, base: 'https://my-cloud.example.org/x?y=1', email: 'a@example.org', space: { name: '我的空间' }, sources };
  h.setPaint();
  const html = settings.innerHTML;
  assert.match(html, /data-i="s1">删除<\/button><\/span><span class="lpa-note lps-hooks">回复回调：已设 <span class="mono">https:\/\/shop\.example\/&lt;b&gt;loop&lt;\/b&gt;\/…<\/span> · 回调映射：已设 · <a href="https:\/\/my-cloud\.example\.org\/account" target="_blank" rel="noopener noreferrer">到网页设置 ↗<\/a>/);
  assert.match(html, /data-i="s2">删除<\/button><\/span><span class="lpa-note lps-hooks">回复回调：没设（修好后只出草稿，你复制去发） · 回调映射：没设（按默认格式收）/);
  assert.ok(!html.includes('<b>loop'), '回调地址按文字显示');
  for (const base of ['javascript:alert(1)', 'https://user:pass@example.org', 'http://example.org']) {
    h.P.cloud = { ...h.P.cloud, base }; h.setPaint();
    assert.doesNotMatch(settings.innerHTML, /到网页设置/, base + ' 不给链接');
  }
  assert.match(source('loop/loop.css'), /\.lps-li \.lps-hooks \{[^}]*flex: 1 0 100%/);
});