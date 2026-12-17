'use strict';
// 回环「连接 GitHub」弹窗（loop-github.js）：设备码、仓库列表、克隆进度、断开确认、入口挂载。后端用假的 /api/github。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fixture, source } = require('./helpers/loop-window.js');
const tick = async (n = 3) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

function page({ features = { githubConnect: true }, st, repos, ask = async () => true } = {}) {
  const calls = [], opened = [], copied = [];
  const back = {
    st: st || { connected: false, user: null, login: null, note: '', clone: null, defaultParent: 'C:\\Users\\me\\回环项目' },
    repos: repos || { installations: [{ id: 1, account: 'me' }], repos: [], installUrl: 'https://github.com/settings/installations', truncated: false },
    posts: {},
  };
  const api = async (url, o = {}) => {
    calls.push([url, o.method || 'GET', o.body]);
    assert.ok(url.startsWith('/api/github'), '弹窗只调 /api/github：' + url);
    if (url === '/api/github?repos=1') return back.repos;
    if (o.body) {
      const fn = back.posts[o.body.action];
      if (fn) back.st = { ...back.st, ...fn(o.body) };
    }
    return back.st;
  };
  const h = fixture({ api, ask, open: (url, t, f) => opened.push([url, t, f]), navigator: { clipboard: { writeText: async (s) => copied.push(s) } } });
  h.ctx.S.features = features;
  const on = {};
  h.ctx.document.createElement = () => h.add('lp-gh', { open: false, addEventListener: (t, fn) => { on[t] = fn; }, showModal() { this.open = true; }, close() { this.open = false; on.close?.(); } });
  const p = h.load('github', 'G, act, paint, load');
  const dlg = () => h.elements.get('lp-gh');
  const html = () => dlg()?.innerHTML || '';
  const lastTimer = () => [...h.timers.values()].pop();
  return { ...h, ...p, back, calls, opened, copied, dlg, html, lastTimer, gh: h.ctx.lpGithub };
}

test('没连接：说明 → 开始连接 → 显示验证码、复制并打开 GitHub，2 秒一轮等授权，能取消', async () => {
  const h = page();
  h.back.posts.login = () => ({ login: { userCode: 'ABCD-1234', verifyUrl: 'https://github.com/login/device', expiresAt: Date.now() + 9e5, error: '' } });
  h.back.posts['login-cancel'] = () => ({ login: null, note: '已取消' });
  const done = h.gh.connect();
  await tick();
  assert.equal(h.dlg().open, true);
  assert.match(h.html(), /连接 GitHub.*令牌只存在这台电脑上.*data-gh="start"[^>]*>开始连接/s);
  // 如实说明：没开节点隔离时执行者和用户同一个 Windows 账号，能读到授权（用户 12-16 定：不限功能，只说明）
  assert.match(h.html(), /<p class="lp-bug-p">未开节点隔离时，派出的 AI 和你本人权限相同，也能读到这份授权；建议安装 App 时只勾选需要的仓库。<\/p>/);
  await h.act('start');
  assert.match(h.html(), /ABCD-1234.*data-gh="copy-open"[^>]*>复制并打开 GitHub.*data-gh="cancel-login"/s);
  assert.equal(h.lastTimer().ms, 2000, '等授权时 2 秒问一次');
  await h.act('copy-open');
  assert.deepEqual(h.copied, ['ABCD-1234']);
  assert.deepEqual(h.opened, [['https://github.com/login/device', '_blank', 'noopener']]);
  await h.act('cancel-login');
  assert.match(h.html(), /已取消.*开始连接/s);
  h.dlg().close();
  assert.equal(await done, null, '关掉弹窗得到 null');
  assert.deepEqual(h.calls.filter((c) => c[1] === 'POST').map((c) => c[2].action), ['login', 'login-cancel']);
});

test('授权被拒显示原因并可重新获取；授权完成后自动转到仓库列表', async () => {
  const h = page();
  h.back.st = { ...h.back.st, login: { userCode: 'WXYZ-0000', verifyUrl: 'https://github.com/login/device', error: '' } };
  h.gh.connect(); await tick();
  assert.match(h.html(), /WXYZ-0000/);
  h.back.st = { ...h.back.st, login: { error: '你在 GitHub 上点了拒绝，可以重新获取验证码再来。' } };
  await h.lastTimer().fn(); await tick();
  assert.match(h.html(), /role="alert">你在 GitHub 上点了拒绝.*>重新获取</s);
  h.back.st = { ...h.back.st, login: null, connected: true, user: { login: 'octo', avatar: 'https://avatars.githubusercontent.com/u/1?v=4' }, note: '已连接 GitHub：octo' };
  h.add('lp-gh-list');
  await h.load(); await tick();
  assert.match(h.html(), /已连接：<b>octo<\/b>.*data-gh="logout"/s);
  assert.doesNotMatch(h.html(), /已连接 GitHub：octo/, '已连接的提示不重复');
  assert.ok(h.calls.some((c) => c[0] === '/api/github?repos=1'), '连上就读仓库');
});

test('仓库列表能搜、选中后显示克隆位置；没装 App 给安装链接', async () => {
  const st = { connected: true, user: { login: 'octo', avatar: '' }, login: null, note: '', clone: null, defaultParent: 'C:\\Users\\me\\回环项目' };
  const repos = { installations: [{ id: 1 }], installUrl: 'https://github.com/settings/installations', truncated: false, repos: [
    { fullName: 'octo/site', private: false, description: '个人网站' },
    { fullName: 'octo/notes', private: true, description: '<b>读书</b>笔记' },
  ] };
  const h = page({ st, repos });
  const list = h.add('lp-gh-list'), target = h.add('lp-gh-target'), btn = h.add('lp-gh [data-gh="clone"]', { disabled: true });
  h.gh.connect(); await tick(6);
  assert.match(h.html(), /<span class="lp-gh-av">O<\/span>/, '没头像用首字母');
  assert.match(list.innerHTML, /octo\/site.*octo\/notes.*私有/s);
  assert.match(list.innerHTML, /&lt;b&gt;读书/, '描述要转义');
  assert.equal(target.textContent, '先在上面选一个仓库');
  assert.equal(btn.disabled, true);
  h.G.q = 'NOTE'; h.paint();
  assert.doesNotMatch(list.innerHTML, /octo\/site/);
  assert.match(list.innerHTML, /octo\/notes/);
  h.G.q = 'zzz'; h.paint();
  assert.match(list.innerHTML, /没有名字里带这几个字的仓库/);
  h.G.q = ''; await h.act('pick', { dataset: { v: 'octo/site' } });
  assert.match(list.innerHTML, /data-v="octo\/site" aria-checked="true"/);
  assert.equal(target.textContent, 'C:\\Users\\me\\回环项目\\site');
  assert.equal(btn.disabled, false);

  const none = page({ st, repos: { installations: [], repos: [], installUrl: 'https://github.com/apps/loop/installations/new', truncated: false } });
  const l2 = none.add('lp-gh-list');
  none.gh.connect(); await tick(6);
  assert.match(l2.innerHTML, /还没装到你的账号.*href="https:\/\/github.com\/apps\/loop\/installations\/new".*刷新/s);
});

test('克隆：换父文件夹 → 进度 1 秒刷新 → 完成后打开项目，connect 拿到路径并交给调用方', async () => {
  const st = { connected: true, user: { login: 'octo', avatar: '' }, login: null, note: '', clone: null, defaultParent: 'C:\\Users\\me\\回环项目' };
  const repos = { installations: [{ id: 1 }], installUrl: 'x', truncated: false, repos: [{ fullName: 'octo/site', private: false, description: '' }] };
  const h = page({ st, repos });
  h.add('lp-gh-list'); const target = h.add('lp-gh-target');
  let sent;
  h.back.posts['pick-parent'] = () => ({});
  h.back.posts.clone = (b) => { sent = b; return { clone: { state: 'running', repo: b.repo, target: 'D:\\代码\\site', stage: '接收文件', percent: 42 } }; };
  h.back.posts['clone-ack'] = () => ({ clone: null });
  const got = [];
  const done = h.gh.connect({ onDone: (r) => got.push(r) }); await tick(6);
  await h.act('pick', { dataset: { v: 'octo/site' } });
  h.back.st = { ...h.back.st, path: 'D:\\代码' }; // pick-parent 的回包带 path
  await h.act('parent'); delete h.back.st.path;
  assert.equal(h.G.parent, 'D:\\代码');
  assert.equal(target.textContent, 'D:\\代码\\site');
  await h.act('clone');
  assert.deepEqual({ ...sent }, { action: 'clone', repo: 'octo/site', parent: 'D:\\代码' });
  assert.match(h.html(), /正在把 <b class="mono">octo\/site<\/b>.*接收文件 42%.*<progress[^>]*value="42".*取消克隆/s);
  assert.equal(h.lastTimer().ms, 1000, '克隆中 1 秒刷新一次');
  h.back.st = { ...h.back.st, clone: { state: 'done', repo: 'octo/site', target: 'D:\\代码\\site', project: 'site', label: 'octo/site', enabled: false } };
  await h.lastTimer().fn(); await tick();
  assert.match(h.html(), /已克隆到.*D:\\代码\\site.*加成了项目 <b class="mono">site<\/b>.*让这台电脑干活.*data-gh="open"/s);
  await h.act('open');
  assert.deepEqual({ ...await done }, { path: 'D:\\代码\\site', project: 'site', repo: 'octo/site', label: 'octo/site' });
  assert.deepEqual(got.map((r) => ({ ...r })), [{ path: 'D:\\代码\\site', project: 'site', repo: 'octo/site', label: 'octo/site' }]);
  assert.equal(h.dlg().open, false);
  assert.ok(h.calls.some((c) => c[2]?.action === 'clone-ack'));
});

test('克隆失败显示原因、可回到列表；没给 onDone 时交给 lpAddProject（Flow）', async () => {
  const st = { connected: true, user: { login: 'octo', avatar: '' }, login: null, note: '', defaultParent: 'C:\\p',
    clone: { state: 'failed', repo: 'octo/site', target: 'C:\\p\\site', error: '目标文件夹已经有东西了，换个位置或先清空它。' } };
  const h = page({ st });
  h.back.posts['clone-ack'] = () => ({ clone: null });
  h.gh.connect(); await tick(6);
  assert.match(h.html(), /role="alert">目标文件夹已经有东西了.*data-gh="ack"[^>]*>回到仓库列表/s);
  await h.act('ack');
  assert.doesNotMatch(h.html(), /目标文件夹已经有东西了/);

  const added = [];
  const f = page({ st: { ...st, clone: { state: 'done', repo: 'octo/site', target: 'C:\\p\\site', project: 'site' } } });
  f.ctx.lpAddProject = (p) => added.push(p);
  f.gh.connect(); await tick(6);
  await f.act('open');
  assert.deepEqual(added, ['C:\\p\\site']);
});

test('断开连接要先确认；页面上不出现令牌字段', async () => {
  const st = { connected: true, user: { login: 'octo', avatar: '' }, login: null, note: '', clone: null, defaultParent: 'C:\\p' };
  let answer = null;
  const h = page({ st, ask: async () => answer });
  h.back.posts.logout = () => ({ connected: false, user: null, note: '已断开。要彻底收回授权，到 GitHub 设置里撤销。' });
  h.add('lp-gh-list');
  h.gh.connect(); await tick(6);
  await h.act('logout');
  assert.ok(!h.calls.some((c) => c[2]?.action === 'logout'), '没确认不断开');
  answer = true;
  await h.act('logout');
  assert.ok(h.calls.some((c) => c[2]?.action === 'logout'));
  assert.match(h.html(), /开始连接/);
  assert.ok(h.notices.some((n) => /已断开/.test(n[0])));
  assert.doesNotMatch(source('loop/loop-github.js'), /token|access_token|Bearer/i, '前端不碰令牌');
});

test('入口：功能关掉或手机端不显示；Flow 项目菜单、Code 文件夹菜单、页面脚本清单都挂上了', async () => {
  const off = page({ features: {} });
  assert.equal(off.gh.menuItem('data-x'), '');
  assert.equal(await off.gh.connect(), null);
  assert.ok(off.notices.some((n) => /电脑上的回环窗口/.test(n[0])));
  const phone = page();
  phone.ctx.lpPhone = { can: () => false };
  assert.equal(phone.gh.available(), false);
  const on = page();
  assert.match(on.gh.menuItem('data-lpt="ghconnect"'), /role="menuitem" data-lpt="ghconnect"><svg[^>]*lp-gh-ic.*连接 GitHub/s);

  const task = source('loop/loop-task.js'), code = source('loop/loop-code.js');
  assert.match(task, /lpGithub\.menuItem\('data-lpt="ghconnect"'\)/);
  assert.match(task, /a === 'ghconnect'.*lpGithub\?\.connect\(\)/);
  assert.match(code, /lpGithub\.menuItem\('data-cm="gh-connect"'\)/);
  assert.match(code, /k === 'gh-connect'.*lpGithub\?\.connect\(\{ onDone/);
  const { LOOP_SCRIPTS } = require('../../local/loop-html.js');
  assert.ok(LOOP_SCRIPTS.includes('loop-github'));
  assert.match(source('loop/loop.css'), /\.lp-gh-row\[aria-checked="true"\]/);
});
