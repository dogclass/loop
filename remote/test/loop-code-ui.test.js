'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fixture, deferred, source } = require('./helpers/loop-window.js');
const pause = () => new Promise((resolve) => setImmediate(resolve));
const caps = { executors: [{ id: 'claude', available: false }, { id: 'codex', available: true }] };
const envs = { list: [{ id: 'local', supported: true, online: true }] };
const s1 = 'csFirst1', s2 = 'csNext22';
const detail = (id, props = {}) => ({ id, msgs: [], turns: [], queue: [], executor: 'codex', ...props });
function code(handler, extra = {}, phone = false) {
  const h = fixture({ LPT: { mode: 'code', page() {}, showPage() {} },
    vps: (url, opt) => {
      const key = url.slice('/flow/code/'.length);
      return Promise.resolve(handler?.(key, opt?.body) ?? ({ envs, caps, sessions: { list: [] } }[key]));
    }, ...extra });
  h.ctx.S.features.codeMode = true;
  if (phone) h.ctx.document.documentElement.dataset.phone = '1';
  h.run('const FL = { nodes: [] }');
  h.store.set(h.ctx.LPUX.GUIDE_KEY, '1');
  const p = h.load('code', 'CM, P, stop, narrowTopHtml, build, usePlayground, changeSession, refresh, loadSess, loadList, loadCaps, projects, envOf, fixDir, dirReady, sideHtml, obBar, paintPad, paintPicks, paintPanels, paintComposer, openMenu, renderMenu, sizeSide, pick, pickDir, streamHtml, guide, guideClose, send, syncDraft, dk, attachments, queueAct, attachFiles, paintImgs, addImg, decide, pendingHtml, sideTab, paintSide, loadView, changesTab, changesHtml, loadFiles, filesTab, readFile, rewind, editSave, rewindUndo, revertFile, revertTurn, viewKey, imgUrl, bigImg, loadModels, fitMenu, fillMenu, setSess, forkAt, bringBack, rowMenu, rowAct, sideAsk, copyContent, download, cmds, plusMenu, paintNarrowList, openFile, mountFile, cmPvHtml, renderSub, openFam, closeMenu, phoneDirEntries, phoneDirBlock, rowMenuTitle, loadSrc, stepBody, loadTools, pluginHtml, plugToggle, cmdList, actHtml, ctxMenu, paintCtxU, paintQuota, paintQBar, qbarRefresh');
  return { ...h, ...p, ux: h.ctx.LPUX };
}

test('手机只轮询可见的列表或当前会话，切屏、隐藏和迟到的回包都不串会话，电脑保持原节奏', async () => {
  for (const phone of [true, false]) {
    let time = 0, slow;
    const intervals = [], calls = [];
    const h = code(k => {
      calls.push(k);
      if (k === 'sessions') return { list: [{ id: s2, running: true }] };
      if (k.startsWith('session?')) {
        const q = new URLSearchParams(k.split('?')[1]);
        return slow?.promise || detail(q.get('id'), { running: true, cursor: 'v1' });
      }
    }, { Date: class extends Date { static now() { return time; } }, setInterval(fn, ms) { intervals.push({ fn, ms }); } }, phone);
    h.CM.capsEnv = 'local';
    const list = intervals.find(t => t.ms !== 1000);
    assert.equal(list.ms, phone ? 15000 : 3000);
    const tick = async ms => { time += ms; list.fn(); await pause(); };
    await h.loadList();
    if (phone) {
      await tick(14999); assert.equal(calls.length, 1);
      await tick(1); assert.equal(calls.length, 2);
    } else {
      await tick(3000); assert.equal(calls.length, 2);
      h.CM.list = [];
      await tick(3000); assert.equal(calls.length, 2);
      await tick(3000); assert.equal(calls.length, 3);
    }
    h.changeSession(s1); await h.loadSess();
    const count = calls.length, timer = h.timers.get(h.P.t);
    assert.equal(timer.ms, phone ? 3000 : 1200);
    assert.equal(calls.at(-1), 'session?id=' + s1 + '&limit=200' + (phone ? '' : '&since='), '电脑第一次带空 since 拿游标');
    timer.fn(); await pause();
    assert.equal(calls.at(-1), 'session?id=' + s1 + '&limit=200&since=v1', '电脑也走增量');
    if (!phone) continue;
    await tick(15000); await h.loadList(true);
    assert.equal(calls.length, count + 1, '对话页不读侧栏列表');
    slow = deferred();
    const late = h.loadSess();
    h.changeSession(s2); const old = slow; slow = null;
    await h.loadSess();
    assert.equal(calls.at(-1), 'session?id=' + s2 + '&limit=200');
    old.resolve(detail(s1)); await late;
    assert.equal(h.CM.sess.id, s2);
    const doc = h.ctx.document;
    const visibility = () => h.events.visibilitychange.forEach(f => f());
    const beforeHide = calls.length;
    doc.hidden = true; visibility(); timer.fn(); await tick(15000); await h.loadSess(); await h.loadList(true);
    assert.equal(calls.length, beforeHide); assert.equal(h.timers.has(h.P.t), false);
    doc.hidden = false; visibility(); await pause();
    assert.equal(calls.at(-1), 'session?id=' + s2 + '&limit=200&since=v1');
    h.ctx.lpCodeRedraw('list'); await pause();
    assert.equal(calls.at(-1), 'sessions');
    assert.equal(h.timers.has(h.P.t), false);
    const onList = calls.length;
    await h.loadSess(); assert.equal(calls.length, onList);
    await tick(15000); assert.equal(calls.length, onList + 1);
    h.ctx.lpCodeRedraw('new'); await tick(15000);
    assert.equal(calls.length, onList + 1, '新建页不拉列表或旧会话');
    h.ctx.lpCodeRedraw('session'); await pause();
    assert.equal(h.CM.sess.id, s2);
    let drawer = true;
    doc.documentElement.classList.contains = name => drawer && name === 'lp-open';
    const beforeDrawer = calls.length;
    h.timers.get(h.P.t).fn(); await tick(15000);
    assert.deepEqual(calls.slice(beforeDrawer), ['sessions']);
    h.store.set('lp.codeRecent', '0');
    await tick(15000); assert.equal(calls.length, beforeDrawer + 1, '收起的最近使用不轮询');
    drawer = false;
    await tick(15000);
    assert.equal(calls.at(-1), 'session?id=' + s2 + '&limit=200&since=v1');
    // 窄屏两屏（G 单）：在会话里点「返回」回到列表屏，立刻刷新列表，之后只轮询列表、不再拉还记着的会话
    doc.documentElement.classList.contains = name => name === 'lp-narrow';
    const beforeBack = calls.length;
    h.ctx.lpCode.narrowBack(); await pause();
    assert.deepEqual(calls.slice(beforeBack), ['sessions'], '回到列表屏立刻读一次列表');
    await h.loadSess(); h.timers.get(h.P.t)?.fn(); await pause();
    assert.equal(calls.length, beforeBack + 1, '列表屏不再拉会话详情');
    await tick(15000);
    assert.deepEqual(calls.slice(beforeBack), ['sessions', 'sessions']);
    doc.documentElement.classList.contains = () => false; h.CM.narrowView = 'chat';
    await h.loadSess();
    h.ctx.LPT.mode = 'home';
    const gone = calls.length;
    h.timers.get(h.P.t).fn(); await tick(15000); assert.equal(calls.length, gone);
  }
});

test('手机收到电脑提示后只补读可见页，列表在途时合并提示，空闲会话也能立即取到批准卡', async () => {
  const initial = deferred(), calls = [];
  const h = code(k => {
    calls.push(k);
    if (k === 'sessions') return calls.length === 1 ? initial.promise : { list: [{ id: s1, hasPendingApproval: true }] };
    if (k.includes('since=')) return { id: s1, since: 'v1', cursor: 'v2', delta: { set: {
      running: true, status: 'waiting_approval', pendingApproval: { aid: 'a1', command: 'ls | sort' },
    } } };
    return detail(s1, { running: false, cursor: 'v1' });
  }, {}, true);
  const first = h.loadList();
  h.ctx.lpCodeNotice(); h.ctx.lpCodeNotice();
  assert.deepEqual(calls, ['sessions']);
  initial.resolve({ list: [] }); await first; await pause();
  assert.deepEqual(calls, ['sessions', 'sessions']);
  assert.ok(h.CM.list[0].hasPendingApproval);
  h.changeSession(s1);
  await h.loadSess();
  assert.equal(h.P.t, 0);
  h.ctx.lpCodeNotice(); await pause();
  assert.equal(calls.at(-1), 'session?id=' + s1 + '&limit=200&since=v1');
  assert.equal(h.CM.sess.pendingApproval.aid, 'a1');
  h.ctx.document.hidden = true;
  h.ctx.lpCodeNotice(); await pause();
  assert.equal(calls.length, 4);
  assert.equal(code().ctx.lpCodeNotice, undefined);
});

test('手机一趟 1.1 秒时 3 秒发起下一读，结束增量合入就撤下顶栏的运行提示', async () => {
  let clock = 0;
  const h = code(k => {
    clock += 1100;
    if (k.includes('since=')) return { id: s1, since: 'v1', cursor: 'v2',
      delta: { set: { running: false, status: 'idle', activity: null }, turns: [{ n: 1, endedAt: 1, status: 'completed' }] } };
    return detail(s1, { cursor: 'v1', status: 'running', running: true, turns: [{ n: 1, status: 'running' }] });
  }, { Date: class extends Date { static now() { return clock; } } }, true);
  h.CM.list = [{ id: s1, running: true, status: 'running' }];
  h.changeSession(s1);
  await h.loadSess();
  assert.match(h.narrowTopHtml(), /正在运行/);
  const next = h.timers.get(h.P.t);
  assert.equal(next.ms, 1900);
  clock += next.ms;
  next.fn(); await pause();
  assert.equal(clock, 4100);
  assert.equal(h.CM.sess.running, false);
  assert.equal(h.CM.list[0].running, false);
  assert.equal(h.CM.list[0].status, 'idle');
  assert.doesNotMatch(h.narrowTopHtml(), /正在运行|停止这一轮/);
});

test('手机增量在途时收到多条提示，先显示本次结束再用新游标补读一次，切屏放弃补读', async () => {
  for (const leave of [false, true]) {
    const delta = deferred(), next = deferred(), reads = [];
    const h = code(k => {
      if (!k.startsWith('session?')) return;
      reads.push(k);
      if (k.includes('since=v1')) return delta.promise;
      if (k.includes('since=v2')) return next.promise;
      return detail(s1, { cursor: 'v1', status: 'running', running: true });
    }, {}, true);
    h.changeSession(s1);
    await h.loadSess();
    const pending = h.loadSess();
    h.ctx.lpCodeNotice(); h.ctx.lpCodeNotice(); h.ctx.lpCodeNotice();
    assert.equal(reads.length, 2);
    if (leave) h.ctx.lpCodeRedraw('list');
    delta.resolve({ id: s1, since: 'v1', cursor: 'v2', delta: { set: { running: false, status: 'idle' } } });
    await pending; await pause();
    if (leave) { assert.equal(reads.length, 2); continue; }
    assert.doesNotMatch(h.narrowTopHtml(), /正在运行/);
    assert.equal(reads.length, 3);
    assert.match(reads[2], /since=v2$/);
    next.resolve({ id: s1, since: 'v2', cursor: 'v3', delta: { set: {
      running: true, status: 'waiting_approval', pendingApproval: { aid: 'a2' },
    } } });
    await pause();
    assert.equal(h.CM.sess.pendingApproval.aid, 'a2');
    assert.equal(reads.length, 3);
  }
});

test('手机停止应答一到立刻更新顶栏，不等补读，旧的运行中回包也不能覆盖或串会话', async () => {
  for (const change of [false, true]) {
    const prior = deferred(), previousList = deferred(), ack = deferred(), after = deferred();
    let reads = 0;
    const live = id => detail(id, { running: true, status: 'running', cursor: 'v1', msgs: [{ n: 1, text: '内容保留' }] });
    const h = code((k, body) => {
      if (body?.action === 'stop') return ack.promise;
      if (k === 'sessions') return previousList.promise;
      if (k.includes(s2)) return live(s2);
      if (++reads === 1) return live(s1);
      return reads === 2 ? prior.promise : after.promise;
    }, {}, true);
    h.CM.list = [{ id: s1, running: true }];
    const listing = h.loadList(true);
    h.changeSession(s1);
    await h.loadSess();
    const late = h.loadSess(), stopping = h.stop();
    assert.match(h.narrowTopHtml(), /正在运行/);
    if (change) { h.changeSession(s2); await h.loadSess(); }
    ack.resolve({ id: s1, status: 'stopped', running: false });
    await stopping;
    if (change) {
      assert.equal(h.CM.sess.id, s2);
      assert.match(h.narrowTopHtml(), /正在运行/);
    } else {
      assert.equal(reads, 3);
      assert.equal(h.CM.sess.msgs[0].text, '内容保留');
      assert.match(h.narrowTopHtml(), /已停止/);
      assert.doesNotMatch(h.narrowTopHtml(), /正在运行|停止这一轮/);
      assert.equal(h.P.base.running, true, '增量底稿没变');
      assert.equal(h.CM.list[0].running, false);
    }
    previousList.resolve({ list: [{ id: s1, running: true }] });
    await listing;
    if (!change) assert.equal(h.CM.list[0].running, false, '停止前发出的列表回包也不能盖掉停止应答');
    prior.resolve(live(s1));
    await late;
    assert.equal(h.CM.sess.running, change);
    after.resolve({ id: s1, since: 'v1', cursor: 'v2', delta: { set: { running: false, status: 'stopped' } } });
    await pause();
    assert.equal(h.CM.sess.running, change);
  }
});

test('手机列表把文件夹和执行者交给新建页，空数组和老版未提供可区分', async () => {
  const dirs = [{ dir: '/demo', name: 'demo', executors: ['agy'] }];
  let reply = { list: [], phoneDirs: dirs };
  const h = code(k => k === 'sessions' ? reply : undefined, {}, true);
  await h.loadList(true);
  assert.deepEqual(h.CM.phoneDirs, dirs);
  reply = { list: [], phoneDirs: [] };
  await h.loadList(true);
  assert.deepEqual(h.CM.phoneDirs, []);
  reply = { list: [] };
  await h.loadList(true);
  assert.equal(h.CM.phoneDirs, undefined);
});

test('手机从旧会话直接进新建页时补一次目录，已有列表便不再重复请求', async () => {
  const calls = [], dirs = [{ dir: '/demo', name: 'demo', executors: ['codex'] }];
  const h = code(k => {
    if (k === 'sessions') { calls.push(k); return { list: [], phoneDirs: dirs }; }
  }, {}, true);
  h.changeSession(s1);
  h.changeSession('');
  h.ctx.lpCodeRedraw('new'); await pause();
  assert.deepEqual(h.CM.phoneDirs, dirs);
  h.ctx.lpCodeRedraw('new'); await pause();
  await h.loadList(true);
  assert.deepEqual(calls, ['sessions']);
});

test('H2 ⑫：手机直接进新建页时，会话列表带回 phoneDirs 后自动重画新建页环境卡', async () => {
  const pending = deferred();
  const dirs = [{ dir: '/demo', name: 'demo', executors: ['codex'] }];
  const h = code(k => (k === 'sessions' ? pending.promise : undefined), {}, true);
  const pad = h.add('cm-pad');
  const pg = h.add('lp-pg', { querySelector: sel => (sel === '#cm' ? {} : h.elements.get(sel.slice(1)) || null) });
  assert.ok(pg);
  h.CM.capsEnv = 'local';
  h.changeSession('');
  h.ctx.lpCodeRedraw('new');
  assert.match(pad.innerHTML, /还没有在电脑上用过的文件夹/, '列表未回来前先按旧数据画');
  pending.resolve({ list: [{ id: s1, cwd: '/demo', env: 'local' }], phoneDirs: dirs });
  await pause(); await pause();
  assert.deepEqual(h.CM.phoneDirs, dirs);
  assert.doesNotMatch(pad.innerHTML, /还没有在电脑上用过的文件夹/, 'phoneDirs 回来后无需点击即自动重画新建页');
});

test('电脑详情列出手机授权并可一键清掉，旧会话按钮不生效，手机不出入口', async () => {
  for (const mobile of [true, false]) {
    const sent = [];
    let phoneAllows = [{ phoneId: 'rp_aaaaaaaa1234', kind: 'execute', tool: 'Bash' },
      { phoneId: 'rp_bbbbbbbb5678', kind: 'edit', tool: '<Edit>' }];
    const h = code((k, body) => {
      if (body) { sent.push(body); phoneAllows = []; return { id: s1 }; }
      if (k.startsWith('session?')) return detail(s1, { phoneAllows });
    }, {}, mobile);
    h.CM.capsEnv = 'local';
    const clear = {}, request = h.add('cm-request', { innerHTML: '正在填写的答案',
      append(el) { h.elements.set(el.id, el); el.querySelector = () => clear; el.remove = () => h.elements.delete(el.id); } });
    h.changeSession(s1);
    await h.loadSess();
    const row = h.elements.get('cm-phone-allows');
    assert.equal(request.innerHTML, '正在填写的答案');
    if (mobile) { assert.equal(row, undefined); continue; }
    assert.match(row.innerHTML, /运行命令.*Bash.*1234.*改文件.*&lt;Edit&gt;.*5678.*清除手机授权/);
    assert.doesNotMatch(row.innerHTML, /<Edit>/);
    const stale = clear.onclick;
    h.changeSession(s2); await stale();
    assert.equal(sent.length, 0);
    h.changeSession(s1); await h.loadSess();
    await clear.onclick(); await pause();
    assert.deepEqual(JSON.parse(JSON.stringify(sent)), [{ id: s1, action: 'clear-phone-allows' }]);
    assert.equal(h.elements.has('cm-phone-allows'), false);
  }
});

test('手机增量合并逐步等于完整详情和显示结果，含工具折叠、问题、权限、计划、裁剪、回退和失效游标', async t => {
  const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-code-delta-'));
  const cs = require('../code-session.js')({ HOME: dir, CONF_DIR: dir, cliCaps: { codex: {} }, now: () => 100 });
  t.after(async () => { await cs.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const s = detail(s1, { cwd: dir, running: true, upd: 100, permMode: 'plan', draft: '草稿', status: 'running' });
  cs._t.sessions.set(s.id, s);
  const turn = { n: 1, status: 'running', userMsgN: 1, startedAt: 100, steps: [
    { id: 'parent', tool: 'Agent', kind: 'other', status: 'running', label: '助手' },
    { id: 'child', parent: 'parent', kind: 'run', tool: 'Bash', status: 'done', output: '旧输出'.repeat(800) },
  ] };
  s.msgs.push({ n: 1, turnN: 1, role: 'user', text: '先列计划', t: 100 });
  s.turns.push(turn);
  const json = x => JSON.parse(JSON.stringify(x));
  async function get(query) {
    const [status, r] = await cs.handle('/flow/code/session', 'GET', new URLSearchParams(query), null, 'phone');
    assert.equal(status, 200, r.error);
    return json(r);
  }
  let last, q, bad = false, offline = false;
  const h = code(async k => {
    if (offline) throw Error('暂时断线');
    q = new URLSearchParams(k.split('?')[1]);
    last = await get(q);
    if (bad) last.since = '错的';
    return last;
  }, { Date: class extends Date { static now() { return 100; } } }, true);
  h.changeSession(s1);
  async function compare(full = false) {
    await h.loadSess();
    assert.equal(h.CM.err, '');
    const all = await get({ id: s.id, limit: 200 });
    assert.deepEqual(json(h.CM.sess), all);
    assert.equal(h.streamHtml(h.CM.sess), h.streamHtml(all));
    assert.equal(h.pendingHtml(h.CM.sess), h.pendingHtml(all));
    if (!full) {
      assert.equal(q.get('since'), last.since);
      assert.ok(last.delta);
      assert.doesNotMatch(JSON.stringify(last), /旧输出|先列计划/);
    }
  }
  await compare(true);
  const initialSize = Buffer.byteLength(JSON.stringify(last));
  const original = last.cursor;
  await compare(); assert.deepEqual(last.delta, {});
  assert.ok(Buffer.byteLength(JSON.stringify(last)) < initialSize / 10);
  h.CM.sess.pick = '界面暂存值';
  offline = true;
  await h.loadSess();
  assert.match(h.CM.err, /断线/);
  offline = false;
  await compare(); assert.equal(q.get('since'), original);
  const step = { id: 'child2', parent: 'parent', kind: 'run', tool: 'Bash', status: 'running', detail: 'npm test' };
  turn.steps.push(step);
  s.pendingApproval = { aid: 'a1', title: '运行测试', command: 'npm test', phoneBlock: '' };
  await compare();
  assert.match(h.streamHtml(h.CM.sess), /cm-step/);
  step.status = 'done'; step.output = '通过';
  s.pendingApproval = null; delete s.draft;
  s.pendingQuestion = { qid: 'q1', questions: [{ question: '继续吗', options: [{ label: '好' }] }] };
  await compare();
  assert.equal(h.CM.sess.pendingApproval, null);
  assert.ok(!Object.hasOwn(h.CM.sess, 'draft'));
  s.pendingQuestion = null; s.running = false; turn.endedAt = 120; turn.status = 'completed';
  turn.plan = { status: 'ready', text: '做两步' };
  s.pendingPlan = { ...turn.plan, turnN: 1 };
  s.msgs.push({ n: 2, turnN: 1, t: 120, role: 'assistant', text: '做两步' });
  await compare();
  assert.match(h.streamHtml(h.CM.sess), /做两步/);
  assert.equal(h.timers.get(h.P.t).ms, 10000);
  turn.plan.status = 'discarded'; s.pendingPlan = null;
  s.msgs.push(...Array.from({ length: 200 }, (_, i) => ({ n: i + 3, role: 'sys', text: '旧行' + i, t: 123 })));
  await compare();
  s.msgs.push({ n: 203, role: 'sys', text: '新行', t: 124 });
  await compare();
  assert.doesNotMatch(JSON.stringify(last), /旧行/);
  assert.equal(h.CM.sess.hasMoreMsgs, true);
  s.msgs.length = 0; s.turns.length = 0;
  await compare();
  assert.equal(h.CM.sess.hasMoreMsgs, false);
  assert.equal(h.timers.has(h.P.t), false);
  const reset = await get({ id: s.id, since: '过期' });
  assert.deepEqual(reset.msgs, []); assert.ok(reset.cursor && !reset.delta);
  bad = true; await h.loadSess(); assert.match(h.CM.err, /重新读取/);
  bad = false; await compare(true); assert.equal(q.has('since'), false);
  const prior = last.cursor;
  cs._t.sessions.set(s2, detail(s2, { cwd: dir, upd: 100 }));
  const other = await get({ id: s2, since: prior });
  assert.equal(other.id, s2); assert.ok(other.cursor && !other.delta);
  for (let i = 1; i <= 15; i++) { s.title = '改名 ' + i; await get({ id: s1 }); }
  await compare(true);
  assert.equal(q.get('since'), prior);
  assert.ok(last.cursor && !last.delta, '电脑没有旧指纹时自动补回完整会话');
});

test('Code 从脚本顶层 FL 取项目，隐藏子项目，转换旧项目名，失联的电脑不显示成本机', () => {
  const h = code();
  h.run("FL.nodes.push({ name: 'local-pc', projects: [{id:'docs',path:'/本机/个人资料'},{id:'sub',parent:'docs',path:'/子目录'}] })");
  assert.equal(h.projects('local').length, 1);
  h.CM.dir = 'local-pc/docs'; h.fixDir();
  assert.equal(h.CM.dir, '/本机/个人资料'); assert.equal(h.dirReady(), true);
  h.CM.env = 'node:gone';
  assert.match(h.envOf(h.CM.env).name, /gone.*找不到/);
  assert.equal(h.dirReady(), false);
  assert.doesNotMatch(h.obBar(), /class="done"/);
  h.CM.env = 'local'; h.CM.dir = 'local-pc/missing'; h.fixDir();
  assert.equal(h.dirReady(), false);
});
test('本机选取器失败时说明复制方法，成对引号可用，迟到的选取不换到新会话', async () => {
  const reply = deferred();
  const h = code(null, { nodeApi: async () => { throw Error('不能打开'); }, ask: async (title, opt) => {
    assert.match(opt.text, /文件管理器.*复制.*配置目录/); return { path: '"D:\\项目 文件"' };
  } });
  assert.equal(await h.pickDir(), 'D:\\项目 文件');
  h.ctx.nodeApi = () => reply.promise;
  const first = h.pickDir(); h.changeSession(s2); reply.resolve({ path: '/目录' });
  assert.equal(await first, '');
});
test('本机挑的文件夹顺手登记给本机节点，Flow 新任务直接能用；登记失败不打扰（N2 ⑦ 走查）', async () => {
  const calls = [];
  const h = code(null, { nodeApi: async (b) => { calls.push(b); if (b.action === 'pick-dir') return { path: 'D:\\大文件夹' }; throw Error('受保护目录'); } });
  h.CM.env = 'local';
  assert.equal(await h.pickDir(), 'D:\\大文件夹');
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(calls.map((c) => c.action + ':' + (c.path || '')), ['pick-dir:', 'add-project:D:\\大文件夹']);
  calls.length = 0;
  h.CM.env = 'node:worker1';
  await h.pickDir();
  assert.deepEqual(calls.map((c) => c.action), ['pick-dir'], '别的电脑不往本机登记');
});
test('新会话优先可用工具，尊重手选模型和权限，账号变动可检测回来', async () => {
  const h = code();
  h.CM.perm = 'plan';
  await h.loadCaps(); assert.equal(h.CM.exec, 'codex');
  h.pick('model', '版本甲', { dataset: { ex: 'claude' } });
  assert.equal(h.CM.perm, 'plan');
  h.events['lp:acct'][0](); await pause();
  assert.equal(h.CM.exec, 'claude'); assert.equal(h.CM.model, '版本甲');
  assert.equal(h.CM.perm, 'plan'); assert.equal(h.CM.caps.executors.length, 2);
});
test('电脑切换后丢弃旧工具清单，读取失败后可重新检测', async () => {
  const old = deferred();
  let bad = true;
  const h = code((k) => {
    if (k === 'caps') return old.promise;
    if (k.startsWith('caps?') && bad) return Promise.reject(Error('断线'));
    if (k.startsWith('caps?')) return caps;
  });
  const a = h.loadCaps(); h.CM.env = 'node:second'; await h.loadCaps();
  assert.match(h.CM.capsErr, /断线/); assert.match(h.obBar(), /重试/);
  bad = false; await h.loadCaps();
  old.resolve({ executors: [{ id: 'agy', available: true }] }); await a;
  assert.equal(h.CM.exec, 'codex');
});
test('三步条只认 Code 所选工具、有效文件夹和完成的轮次，示范追加到原稿，绝不自动发送', async () => {
  const h = code(); await h.loadCaps();
  const pad = h.add('cm-pad');
  h.CM.obNode = { checks: { opencode: { installed: true, loggedIn: true } }, gateway: { state: 'running' } };
  h.paintPad(); assert.match(pad.innerHTML, /去 AI 账号/);
  h.CM.obNode.checks.codex = { installed: true, loggedIn: true };
  h.CM.dir = '/文件夹'; h.paintPad();
  assert.equal((pad.innerHTML.match(/class="done"/g) || []).length, 2);
  const t = h.add('cm-input', { value: '原稿', dispatchEvent(e) { assert.equal(e.type, 'input'); } });
  for (const f of h.events.click) f({ target: { closest: x => x === '[data-cm]' ? { dataset: { cm: 'eg', i: 0 } } : null } });
  assert.match(t.value, /^原稿\n\n先只看/);
  for (const f of h.events.click) f({ target: { closest: x => x === '[data-cm]' ? { dataset: { cm: 'eg', i: 3 } } : null } });
  assert.equal(t.value.slice(t.selectionStart, t.selectionEnd), '（把报错贴在这里）');
  h.CM.id = s1; h.CM.sess = detail(s1, { turnsCount: 1, turns: [{ n: 1, status: 'failed' }] });
  h.paintPad(); assert.equal(h.ux.obGet().done.includes('first'), false);
  h.CM.sess.turns[0].status = 'completed'; h.paintPad();
  assert.equal(h.ux.obGet().done.includes('first'), true);
});
test('切换到没登录的 AI 时，三步条立刻取消勾选并给出登录入口', async () => {
  const h = code(k => k === 'caps' ? { executors: ['codex', 'claude'].map(id => ({ id, available: true })) } : null);
  h.CM.obNode = { checks: { codex: { installed: true, loggedIn: true }, claude: { installed: true, loggedIn: false } } };
  const pad = h.add('cm-pad');
  await h.loadCaps();
  assert.equal(h.CM.exec, 'codex'); assert.doesNotMatch(pad.innerHTML, /去 AI 账号/);
  h.pick('model', '', { dataset: { ex: 'claude' } });
  assert.match(pad.innerHTML, /data-lp-todo="1">去 AI 账号安装或登录/, '跳过去时高亮没就绪的卡片（N3 C 单）');
  h.pick('model', '', { dataset: { ex: 'codex' } });
  assert.doesNotMatch(pad.innerHTML, /去 AI 账号/);
});
test('离开对话后完成的首轮也能通过会话清单打勾，失败、停止和旧版仅有轮数时不猜测', async () => {
  const row = { id: s1, turnsCount: 1, status: 'failed' };
  const h = code(k => k === 'sessions' ? { list: [row] } : null);
  for (const status of ['failed', 'stopped', 'idle']) {
    row.status = status; await h.loadList();
    assert.equal(h.ux.obGet().done.includes('first'), false);
  }
  row.hasCompletedTurn = 'false'; await h.loadList();
  assert.equal(h.ux.obGet().done.includes('first'), false);
  row.hasCompletedTurn = true; await h.loadList();
  assert.equal(h.ux.obGet().done.includes('first'), true);
});
test('浏览器能读却存不下偏好时，关掉的引导不会反复弹，清单进度和收起状态在窗口内保留', () => {
  const h = code(null, { localStorage: { getItem: () => null, setItem() { throw Error('存储空间已满'); } } });
  assert.equal(h.ux.guideDue('code'), true);
  h.ux.guideDone();
  assert.equal(h.ux.guideDue('code'), false);
  h.ux.obSet({ done: ['model'], off: true });
  h.ux.obFirstDone();
  assert.equal(h.obBar(), '');
  assert.deepEqual(Array.from(h.ux.obGet().done), ['model', 'first']);
  h.ux.obSet({ done: h.ux.obGet().done, off: false });
  assert.match(h.obBar(), /上手三步/);
  assert.equal(h.ux.obFirstDone(), false);
});
test('会话只接收最后一次详情。失败或错号保留原内容并安排重读，空闲和暂停队列不常驻刷新', async () => {
  const a = deferred();
  let next = a.promise;
  const h = code(k => k.startsWith('session?') ? next : null);
  h.changeSession(s1); const first = h.loadSess();
  next = detail(s1); await h.loadSess(); a.reject(Error('旧错误')); await first;
  assert.equal(h.CM.err, ''); assert.equal(h.timers.size, 0);
  next = detail(s2); await h.loadSess();
  assert.equal(h.CM.sess.id, s1); assert.match(h.CM.err, /不完整/); assert.equal(h.timers.size, 1);
  next = detail(s1, { turns: [null] }); await h.loadSess();
  assert.match(h.CM.err, /不完整/); assert.equal(h.CM.sess.turns.length, 0);
  next = detail(s1, { queueHold: true, queue: [{ text: '等我' }] }); await h.loadSess();
  assert.equal(h.CM.err, ''); assert.equal(h.timers.size, 0);
  next = { id: s1 }; await h.loadSess(); assert.match(h.CM.err, /不完整/);
  h.changeSession(s2); assert.equal(h.timers.size, 0); assert.equal(h.CM.sess, null);
});

test('打开的会话被别处删掉（404）：回到新会话、清掉记住的编号，不卡在报错上', async () => {
  const gone = Object.assign(Error('找不到'), { status: 404 });
  const h = code(k => k.startsWith('session?') ? Promise.reject(gone) : null);
  h.changeSession(s1); h.store.set('lp.codeSess', s1);
  await h.loadSess();
  assert.equal(h.CM.id, ''); assert.equal(h.CM.sess, null); assert.equal(h.CM.err, '');
  assert.equal(h.store.get('lp.codeSess', 'x'), '');
});
test('会话列表区分读取中、失败与空，慢回包不抹掉新结果，保留可用列表', async () => {
  const slow = deferred();
  let value = slow.promise;
  const h = code((k) => k === 'sessions' ? value : null);
  assert.match(h.sideHtml(), /正在读取/);
  value = { list: [detail(s1, { title: '前天整理照片', queueHold: true, queue: [{}] })] };
  await h.loadList(true); slow.resolve({ list: [] }); await pause();
  assert.match(h.sideHtml(), /前天整理照片.*待发/);
  for (value of [{}, { list: [null] }, { list: [{}] }, { list: [], corrupt: [null] }]) {
    await h.loadList(); assert.match(h.sideHtml(), /重试.*前天整理照片/);
  }
  value = { list: [] }; await h.loadList(); assert.match(h.sideHtml(), /还没有 Code/);
});
test('Code 会话做完了还没看：绿点 + 加粗，在跑 / 等你批准的不算，窗口标题数得到；点开即清', async () => {
  const now = Date.now();
  const h = code((k) => k === 'sessions' ? { list: [detail(s1, { title: '刚跑完', upd: now - 1000 }), detail(s2, { title: '还在跑', status: 'running', upd: now - 500 }), detail('csOld333', { title: '早就看过', upd: now - 90e3 })] } : null);
  h.store.set('lp.seen', JSON.stringify({ _base: now - 60e3 }));
  await h.loadList(true);
  const row = (id) => h.sideHtml().match(new RegExp(`<button class="[^"]*" data-cm="open" data-v="${id}"[^>]*>[\\s\\S]*?</button>`))[0];
  assert.match(row(s1), /lp-fresh/); assert.match(row(s1), /lp-dot new/);
  assert.doesNotMatch(row(s2), /lp-fresh/); assert.doesNotMatch(row('csOld333'), /lp-fresh/);
  assert.equal(h.ctx.lpCode.freshN(), 1);
  h.ctx.lpCode.openSess(s1);
  assert.doesNotMatch(row(s1), /lp-fresh/); assert.equal(h.ctx.lpCode.freshN(), 0);
});

function editor(h, id = '', value = '原稿') {
  const t = h.add('cm-input', { dispatchEvent() { h.ux.draftPut(h.dk(), t.value); } });
  h.add('cm-send'); h.add('cm-stop'); h.add('cm-queue'); h.add('cm-hint'); h.add('cm-imgs');
  h.changeSession(id); h.CM.dir = '/文稿'; h.CM.exec = 'codex';
  if (id) h.CM.sess = detail(id);
  h.ux.draftPut(h.dk(), value); h.syncDraft(); return t;
}
test('提交前检测慢时，同家换型号、改强度、换目录、换会话、增图都不会提交旧操作；点发送后再写的是下一句', async () => {
  {
    // 点发送时输入框已清空：等检测时再写的字是下一句，不拦这一句，也不会被清掉
    const slow = deferred(), calls = [];
    const h = code((k, b) => { if (b) { calls.push(b); return { id: s1 }; } if (k === 'caps') return slow.promise; if (k.startsWith('session?')) return detail(s1); });
    const t = editor(h); const p = h.send(); assert.equal(t.value, '');
    t.value = '下一句'; t.dispatchEvent(); slow.resolve(caps); await p;
    assert.equal(calls.length, 1); assert.equal(calls[0].text, '原稿');
    assert.equal(h.CM.id, s1); assert.equal(h.ux.draftGet('code:' + s1), '下一句');
  }
  for (const change of [
    h => { h.CM.model = '乙'; }, h => { h.CM.effort = 'high'; },
    h => { h.CM.dir += '/下一本'; }, h => h.changeSession(s2), h => h.CM.pend.push({ aid: '新图' }),
  ]) {
    const slow = deferred(), calls = [];
    const h = code((k, b) => { if (b) calls.push(b); if (k === 'caps') return slow.promise; });
    const t = editor(h); const p = h.send(); change(h, t); slow.resolve(caps); await p;
    assert.equal(calls.length, 0);
    assert.equal(h.ux.draftGet('code:new'), '原稿');
  }
});
test('缺模型、权限不支持和清单失败分别解释，均保留原稿，超长文本整条拦住', async () => {
  for (const [result, warning] of [
    [{ executors: [] }, /AI 账号.*按量 API/],
    [{ executors: [{ id: 'codex', available: true, permModes: { ask: { supported: false } } }] }, /权限按钮/],
    [{}, /没读到模型列表/],
  ]) {
    const h = code(k => k === 'caps' ? result : null); const t = editor(h);
    await h.send(); assert.match(h.elements.get('cm-hint').textContent, warning);
    assert.equal(t.value, '原稿');
    t.value = '字'.repeat(40001); await h.send(); assert.match(h.elements.get('cm-hint').textContent, /40000/);
  }
});
test('会话编号为空、错号、类型错误时保留原文和图片', async () => {
  for (const result of [{}, { id: 7 }, { id: ' ' }, { id: s2 }]) {
    const h = code((k, b) => b ? result : null);
    const t = editor(h, s1); h.CM.pend.push({ aid: '图片一', url: '' });
    await h.send(); assert.equal(t.value, '原稿'); assert.equal(h.CM.pend.length, 1); assert.equal(h.CM.id, s1);
    assert.match(h.notices[0][0], /核对/);
  }
});
test('新会话发送后回包时不抢页，只回收发出去的那张图，保留后来写的草稿', async () => {
  const response = deferred(), calls = [], revoked = [];
  const h = code((k, b) => { if (b) { calls.push(b); return response.promise; } }, { URL: { revokeObjectURL: x => revoked.push(x) } });
  const t = editor(h); await h.loadCaps();
  h.CM.pend.push({ aid: '图甲', url: 'blob:甲' });
  const request = h.send(); await h.send();
  h.CM.pend.push({ aid: '图乙', url: 'blob:乙' }); t.value = '后来写的'; t.dispatchEvent();
  h.changeSession(s2); h.syncDraft(); assert.equal(h.CM.pend.length, 0);
  t.value = '第二份'; t.dispatchEvent(); h.CM.pend.push({ aid: '图丙', url: 'blob:丙' });
  response.resolve({ id: s1 }); await request;
  assert.equal(h.CM.id, s2); assert.equal(t.value, '第二份'); assert.equal(h.CM.pend[0].aid, '图丙');
  assert.deepEqual(revoked, ['blob:甲']); assert.equal(calls.length, 1); assert.deepEqual([...calls[0].images], ['图甲']);
  h.changeSession(''); h.syncDraft();
  assert.equal(t.value, '后来写的'); assert.equal(h.CM.pend[0].aid, '图乙');
  assert.match(h.elements.get('cm-imgs').innerHTML, /blob:乙/);
});
test('新会话送达并未再编辑时只清已发草稿并进入真实会话，排队暂停时不会宣称自动发', async () => {
  const h = code((k, b) => b ? { id: s1, queued: !!b.id, queueHold: true } : k.startsWith('session?') ? detail(s1) : null);
  const t = editor(h);
  await h.send(); assert.equal(h.CM.id, s1); assert.equal(t.value, ''); assert.equal(h.ux.draftGet('code:new'), '');
  t.value = '再说'; await h.send(); assert.equal(t.value, ''); assert.match(h.elements.get('cm-hint').textContent, /暂停/);
  Object.assign(h.CM.sess, { running: true, queue: [{ qid: 'q1', text: '等' }], queueHold: true });
  h.paintComposer();
  assert.match(h.elements.get('cm-queue').innerHTML, /已暂停.*停止本轮并发送.*取回编辑/);
  assert.match(t.placeholder, /暂停/);
});
test('队列取回完整消息和图片，保留原稿。切换会话也只写回原会话', async () => {
  const reply = deferred(); let body;
  const h = code((k, b) => { if (b) { body = b; return reply.promise; } if (k.startsWith('attach')) return { mime: 'image/png', base64: '' }; });
  const t = editor(h, s1, '原'.repeat(30000));
  h.CM.sess.queue = [{ text: '摘要', qid: 'q1' }];
  const b = { dataset: { id: s1, i: '0', v: 'q1' } };
  const req = h.queueAct('unq', b); assert.equal(body.action, 'queue-take'); assert.equal(body.expect, 'q1');
  h.changeSession(s2); h.syncDraft(); t.value = '别的会话';
  reply.resolve({ id: s1, taken: { qid: 'q1', text: '长'.repeat(35000) + '结尾', images: [{ name: '草图.png', aid: '图一' }] } });
  await req;
  assert.equal(t.value, '别的会话'); assert.equal(h.CM.pend.length, 0);
  h.changeSession(s1); h.syncDraft(); assert.equal(h.CM.pend[0].name, '草图.png');
  assert.equal(t.value, '原'.repeat(30000) + '\n\n' + '长'.repeat(35000) + '结尾');
});
test('队列立即发送先确认中断，不向换过的会话或新队列发请求', async () => {
  const calls = [], confirm = deferred();
  const h = code((k, b) => { if (b) calls.push(b); }, { ask: (q, opt) => { assert.match(opt.text, /停下来/); return confirm.promise; } });
  editor(h, s1); h.CM.sess.running = true; h.CM.sess.queue = [{ qid: 'q1' }];
  const b = { dataset: { id: s1, i: '0', v: 'q1' } };
  const req = h.queueAct('q-send', b); h.CM.sess.queue = [{ qid: 'q2' }]; confirm.resolve({}); await req;
  h.changeSession(s2); await h.queueAct('q-send', b);
  assert.equal(calls.length, 0);
});
test('读取 Code 附件遇到异常、累计超限、切换会话或上传失败，不写错草稿', async () => {
  const img = deferred(), h = code(null, { fetch: () => img.promise, URL: { createObjectURL: () => 'blob:一', revokeObjectURL() {} } });
  const t = editor(h, s1);
  const file = { type: 'text/plain', size: 1, name: '甲.txt', text: async () => { throw Error('读取失败'); } };
  await h.attachFiles([file]); assert.match(h.notices.at(-1)[0], /没读到/);
  file.text = async () => '文'.repeat(22000);
  await h.attachFiles([file, file]); assert.match(h.notices.at(-1)[0], /40000/); assert.equal(t.value, '原稿');
  const read = h.attachFiles([file]); h.addImg({ name: '图.png', size: 5 });
  h.changeSession(s2); h.syncDraft(); await read; img.reject(Error('断了')); await pause();
  assert.equal(t.value, ''); assert.equal(h.CM.pend.length, 0); assert.equal(h.attachments('code:' + s1).length, 0);
});

test('选中文字浮出「引用到输入框」：在选区上方不挡字，放不下改到下方；点了插成引用块；Esc / 点别处 / 选区没了都收起；手机不出', async () => {
  const h = code();
  const t = editor(h, s1, '先写的');
  t.selectionStart = t.selectionEnd = t.value.length;
  let bar;
  const qb = { dataset: {}, title: '', attrs: {}, setAttribute(k, v) { this.attrs[k] = v; }, removeAttribute(k) { delete this.attrs[k]; } };
  h.ctx.document.createElement = () => (bar = h.add('selbar', { on: {}, addEventListener(k, fn) { this.on[k] = fn; }, contains: (x) => x === bar, offsetWidth: 120, offsetHeight: 30, querySelector: (s) => (s === '[data-cm="sel-quote"]' ? qb : null) }));
  let rect = { top: 300, bottom: 340, left: 400, width: 200 }, inPad = '#cm-pad', text = '第一行\n第二行', removed = 0;
  const node = { nodeType: 1, closest: (s) => (s === inPad ? {} : null) };
  h.ctx.getSelection = () => ({ isCollapsed: !text, rangeCount: 1, getRangeAt: () => ({ commonAncestorContainer: node, getBoundingClientRect: () => rect }), toString: () => text, removeAllRanges() { removed++; } });
  const up = () => { h.events.mouseup.forEach((fn) => fn({ button: 0, target: {} })); [...h.timers.values()].at(-1).fn(); };
  up();
  assert.equal(bar.hidden, false); assert.match(bar.innerHTML, /引用到输入框/);
  assert.equal(bar.style.top, (300 - 30 - 8) + 'px', '放在选区上方，不挡字');
  assert.equal(bar.style.left, (400 + 100 - 60) + 'px');
  // 点按钮：插成引用块，接在原来的字后面空一行
  bar.on.click({ target: { closest: (s) => (s === '[data-cm="sel-quote"]' ? {} : null) } });
  assert.equal(t.value, '先写的\n\n> 第一行\n> 第二行\n\n'); assert.equal(bar.hidden, true); assert.equal(removed, 1);
  // 选区贴着顶：改放下方
  rect = { top: 10, bottom: 40, left: 0, width: 50 }; up();
  assert.equal(bar.style.top, '48px'); assert.equal(bar.style.left, '8px');
  // Esc 只收小条，不往下传
  let stopped = 0; const esc = { key: 'Escape', target: { closest: () => null }, preventDefault() { this.defaultPrevented = true; }, stopImmediatePropagation() { stopped++; } };
  h.events.keydown.forEach((fn) => fn(esc)); assert.equal(bar.hidden, true); assert.equal(stopped, 1);
  h.events.keydown.forEach((fn) => fn(esc)); assert.equal(stopped, 1, '小条收了以后 Esc 不再被小条拦');
  // 点别处、选区没了都收起
  up(); h.events.mousedown.forEach((fn) => fn({ target: { closest: () => null } })); assert.equal(bar.hidden, true);
  up(); text = ''; h.events.selectionchange.forEach((fn) => fn()); assert.equal(bar.hidden, true);
  // 文件预览里选：带上文件路径当来源
  text = 'const a = 1;'; inPad = '#cm-pv'; h.CM.files.path = 'src/a.js'; up();
  t.value = ''; t.selectionStart = t.selectionEnd = 0;
  bar.on.click({ target: { closest: (s) => (s === '[data-cm="sel-quote"]' ? {} : null) } });
  assert.equal(t.value, '引自 `src/a.js`：\n> const a = 1;\n\n');
  // 输入框里、别的区域选中不出
  inPad = 'textarea, input, .cm-editing, .cm-selbar'; up(); assert.equal(bar.hidden, true);
  // 超过 4000 字：不置灰，照样能点，只引前 4000 字并注明原文多长
  inPad = '#cm-pad'; text = '长'.repeat(3999) + '\n' + '尾'.repeat(1000); up();
  assert.equal(bar.hidden, false); assert.equal(qb.disabled, undefined, '不再置灰');
  assert.match(bar.innerHTML, /只引用前 4000 字/); assert.doesNotMatch(bar.innerHTML, /太长了|disabled/);
  t.value = ''; t.selectionStart = t.selectionEnd = 0;
  bar.on.click({ target: { closest: (s) => (s === '[data-cm="sel-quote"]' ? {} : null) } });
  assert.equal(t.value, '> ' + '长'.repeat(3999) + '\n> ……（已截断，原文共 5000 字）\n\n', '截在 4000 字处，切口的换行不留空引用行');
  // 切口落在代理对中间：退一格，不留半个字
  text = 'a'.repeat(3999) + '😀' + 'b'; up();
  t.value = ''; t.selectionStart = t.selectionEnd = 0;
  bar.on.click({ target: { closest: (s) => (s === '[data-cm="sel-quote"]' ? {} : null) } });
  assert.equal(t.value, '> ' + 'a'.repeat(3999) + '\n> ……（已截断，原文共 4002 字）\n\n');
  text = '短的'; up(); assert.match(bar.innerHTML, /以引用块插进输入框/, '短的照旧');
  // 手机不出
  h.ctx.document.documentElement.dataset.phone = '1'; text = '短'; up(); assert.equal(bar.hidden, true);
});

test('C11 提示条横向会撞上输入框时抬到输入框上方；宽窗口、没有输入框、手机照旧右下 / 顶部', () => {
  let obs, watched;
  const h = fixture({ LPT: { mode: 'code', page() {}, showPage() {} }, vps: () => Promise.resolve({ envs, caps, sessions: { list: [] } }),
    MutationObserver: class { constructor(fn) { this.fn = fn; } observe(el) { if (el.id === 'toasts') { obs = this.fn; watched = el; } } } });
  h.ctx.S.features.codeMode = true; h.run('const FL = { nodes: [] }'); h.store.set(h.ctx.LPUX.GUIDE_KEY, '1');
  h.add('toasts');
  h.load('code', 'CM');
  assert.equal(watched?.id, 'toasts', '盯住 #toasts 的新提示');
  const vars = new Map(), de = h.ctx.document.documentElement;
  de.style = { setProperty: (k, v) => vars.set(k, v), removeProperty: (k) => vars.delete(k) };
  let rect = { top: 646, right: 1110 }, boxes = [];
  const box = { getClientRects: () => [1], getBoundingClientRect: () => rect };
  h.ctx.document.querySelectorAll = (s) => (s === '.lp-composer .lp-box' ? boxes : []);
  h.ctx.innerWidth = 1280; h.ctx.innerHeight = 800;
  boxes = [box]; obs(); assert.equal(vars.get('--lp-toast-b'), (800 - 646 + 8) + 'px', '1280 宽：抬到输入框上方 8px');
  // 语音模式的语音条在输入框上方露着：从语音条上沿再往上抬；收起了照旧按输入框
  let vbar = { getClientRects: () => [1], getBoundingClientRect: () => ({ top: 600 }) };
  box.parentElement = { querySelector: (s) => (s === '.lpv-bar' ? vbar : null) };
  obs(); assert.equal(vars.get('--lp-toast-b'), (800 - 600 + 8) + 'px', '不压住语音条');
  vbar = null; obs(); assert.equal(vars.get('--lp-toast-b'), (800 - 646 + 8) + 'px');
  delete box.parentElement;
  h.ctx.innerWidth = 1920; rect = { top: 646, right: 1430 }; obs(); assert.equal(vars.has('--lp-toast-b'), false, '1920 宽不撞，照旧');
  h.ctx.innerWidth = 1280; rect = { top: 100, right: 1110 }; obs(); assert.equal(vars.get('--lp-toast-b'), '640px', '输入框拉得很高时最多抬到离顶 160');
  boxes = [{ getClientRects: () => [] }]; obs(); assert.equal(vars.has('--lp-toast-b'), false, '输入框没露出来不抬');
  boxes = [box]; de.dataset.phone = '1'; obs(); assert.equal(vars.has('--lp-toast-b'), false, '手机照旧（提示条在顶部）');
  const css = source('loop/loop.css');
  assert.match(css, /html\[data-loop\]:not\(\.lp-narrow\) #toasts \{ bottom: var\(--lp-toast-b, 18px\); \}/);
});

test('A2 从 Excel 粘贴：照旧显示成图片附件，发出去的消息末尾带表格文字版；气泡、待发、取回都不露出来', async () => {
  const bodies = [], never = new Promise(() => {});
  const h = code((k, b) => { if (b) { bodies.push(b); return { id: s1 }; } }, { fetch: () => never, URL: { createObjectURL: () => 'blob:表', revokeObjectURL() {} } });
  const t = editor(h, s1, ''); await h.loadCaps();
  let prevented = false;
  const clip = { files: [{ name: 'image.png', type: 'image/png', size: 2048 }], getData: (ty) => (ty === 'text/plain' ? '姓名\t分数\r\n张三\t90\r\n' : '<table></table>') };
  h.events.paste.forEach((fn) => fn({ target: { id: 'cm-input' }, clipboardData: clip, preventDefault() { prevented = true; } }));
  await pause();
  assert.equal(prevented, true); assert.equal(t.value, '', '文字不进输入框');
  assert.equal(h.CM.pend.length, 1); assert.match(h.elements.get('cm-imgs').innerHTML, /blob:表/);
  const tbl = h.CM.pend[0].tbl;
  assert.match(tbl, /〔附图的文字版：image\.png〕[^\n]*制表符分隔[^\n]*：\n```tsv\n姓名\t分数\n张三\t90\n```$/);
  // 纯截图（剪贴板没有文字）不带文字版
  h.events.paste.forEach((fn) => fn({ target: { id: 'cm-input' }, clipboardData: { files: [{ name: 's.png', type: 'image/png', size: 9 }], getData: () => '' }, preventDefault() {} }));
  await pause();
  assert.equal(h.CM.pend[1].tbl, undefined);
  h.CM.pend.splice(1); h.CM.pend[0].aid = 'a1';
  await h.send();
  assert.equal(bodies.at(-1).text, '（见图片）' + tbl, '没写字：照服务端说法补「（见图片）」再接文字版');
  // 写了字：字在前，文字版接在后
  {
    const b2 = [], h2 = code((k, b) => { if (b) { b2.push(b); return { id: s1 }; } });
    const t2 = editor(h2, s1, '看下这个表'); await h2.loadCaps();
    h2.CM.pend.push({ aid: 'a2', name: 'image.png', url: '', tbl });
    await h2.send();
    assert.equal(b2.at(-1).text, '看下这个表' + tbl); assert.equal(t2.value, '');
  }
  // 气泡只显示用户写的字和图片
  const stream = h.streamHtml(detail(s1, { msgs: [{ n: 1, role: 'user', text: '看下这个表' + tbl, images: [{ aid: 'a2', name: 'image.png' }], t: 1 }] }));
  assert.match(stream, /看下这个表/); assert.doesNotMatch(stream, /附图的文字版|张三/);
  // 钉住 / 章节小签的悬停字也只用显示的部分
  {
    const um = { n: 1, role: 'user', text: '看下这个表' + tbl, images: [{ aid: 'a2', name: 'image.png' }], t: 1 };
    h.store.set('lp.meta', JSON.stringify({ [s1]: { cchaps: [1] } }));
    const pinned = h.streamHtml(detail(s1, { msgs: [um] }));
    assert.match(pinned, /cm-pinchip[^>]*title="看下这个表"/); assert.doesNotMatch(pinned, /附图的文字版|张三/);
  }
  // 待发列表不露；取回时文字版挂回图片、不进输入框
  {
    const queued = '先看表' + tbl, imgs = [{ name: 'image.png', aid: 'a1' }];
    const h3 = code((k, b) => {
      if (b) return { id: s1, taken: { qid: 'q1', text: queued, images: imgs } };
      if (k.startsWith('attach')) return { mime: 'image/png', base64: '' };
    });
    const t3 = editor(h3, s1, '');
    Object.assign(h3.CM.sess, { running: true, queue: [{ qid: 'q1', text: queued, images: imgs }] });
    h3.paintComposer();
    assert.match(h3.elements.get('cm-queue').innerHTML, /先看表/); assert.doesNotMatch(h3.elements.get('cm-queue').innerHTML, /张三/);
    await h3.queueAct('unq', { dataset: { id: s1, i: '0', v: 'q1' } });
    assert.equal(t3.value, '先看表'); assert.equal(h3.CM.pend.at(-1).tbl, tbl);
  }
  // 太大：截到 8000 字以内并注明
  const big = Array.from({ length: 3000 }, (_, i) => 'r' + i + '\t' + i).join('\n');
  h.events.paste.forEach((fn) => fn({ target: { id: 'cm-input' }, clipboardData: { files: [{ name: 'b.png', type: 'image/png', size: 9 }], getData: () => big }, preventDefault() {} }));
  await pause();
  const bigTbl = h.CM.pend.at(-1).tbl;
  assert.ok(bigTbl.length < 8300); assert.match(bigTbl, /（太长，只附了前 \d+ 行，共 3000 行）$/);
});

test('同一个问题的控件不会被进度重绘替换，换问题重置。旧表单不能代答，同一张卡只发一次', async () => {
  const req = deferred(), calls = [];
  const h = code((k, body) => { if (body) { calls.push(body); return req.promise; } if (k.startsWith('session?')) return detail(s1); });
  editor(h, s1); h.add('cm-pad'); h.add('cm-stream');
  const card = h.add('cm-request'), question = { qid: '问一', questions: [{ question: '颜色？' }] };
  Object.assign(h.CM.sess, { pendingQuestion: question, running: true });
  h.paintPad(); assert.match(card.innerHTML, /data-request="问一"/);
  card.innerHTML = '已写的答案'; h.CM.sess.title = '正在刷新'; h.paintPad();
  assert.equal(card.innerHTML, '已写的答案');
  const f = { dataset: { id: s1, version: String(h.CM.version), request: '问一', cmForm: 'answer' },
    closest: sel => sel === '[data-cm-form]' ? f : null, querySelectorAll: () => [{ value: '红色' }] };
  const submit = () => h.events.submit[0]({ target: f, preventDefault() {} });
  h.CM.sess.pendingQuestion = { ...question, qid: '问二' }; h.paintPad();
  assert.match(card.innerHTML, /data-request="问二"/);
  await submit(); assert.equal(calls.length, 0);
  f.dataset.request = '问二'; const p = submit(); await submit();
  assert.equal(calls.length, 1); assert.equal(calls[0].qid, '问二'); assert.equal(calls[0].answers['颜色？'], '红色');
  req.resolve({ id: s1 }); await p;
});
test('批准绑定当前会话和卡片请求号，跳过旧按钮、连击和读取失败时的动作', async () => {
  const calls = [], reply = deferred();
  const h = code((k, body) => { if (body) { calls.push(body); return reply.promise; } if (k.startsWith('session?')) return detail(s1); });
  editor(h, s1); h.CM.sess.pendingApproval = { aid: '确认二' };
  const card = h.pendingHtml(h.CM.sess); assert.equal(card.match(/data-request="确认二"/g).length, 3);
  const b = { dataset: { version: String(h.CM.version), id: s1, request: '确认一' } };
  const send = () => h.decide(b, 'approve', { decision: 'allow' });
  await send(); b.dataset.request = '确认二'; b.dataset.id = s2; await send();
  b.dataset.id = s1; h.CM.err = '断开'; await send(); h.CM.err = '';
  assert.equal(calls.length, 0);
  const pending = send(); await send(); assert.equal(calls.length, 1); assert.equal(calls[0].aid, '确认二');
  reply.resolve({ id: s1 }); await pending;
});
test('侧边对话未发的提问按会话保存，收起再打开恢复', () => {
  const h = code(); editor(h, s1);
  for (const f of h.events.input) f({ target: { id: 'cm-sc-in', value: '我想问一下' } });
  assert.equal(h.ux.draftGet('code-side:' + s1), '我想问一下');
  h.changeSession(s2); h.CM.sess = detail(s2);
  assert.equal(h.ux.draftGet('code-side:' + s2), '');
  assert.match(h.sideTab(), /data-id="csNext22"/);
});

function editable(h) {
  editor(h, s1);
  const s = h.CM.sess;
  Object.assign(s, { canRevert: true, upd: 9, title: '甲', msgs: [{ n: 1, role: 'user', text: '原话' }], turnsCount: 1,
    turns: [{ n: 1, userMsgN: 1, changedFiles: [{ path: '目录/同名.txt' }] }] });
  return { dataset: { id: s1, upd: String(s.upd), version: String(h.CM.version) } };
}
test('切换会话清空文件、预览、轮次和旧操作，迟到的相同路径不会污染新视图', async () => {
  const pending = deferred(), h = code(() => pending.promise);
  const button = editable(h);
  const V = h.CM.view, F = h.CM.files;
  V.scope = 'turn'; V.turn = '1'; F.path = '目录/同名.txt'; F.list = [{ path: '旧名' }];
  const old = [h.loadView(h.viewKey(h.CM.sess, V)), h.loadFiles('旧会话'), h.readFile(true)];
  h.changeSession(s2); h.CM.sess = detail(s2, { canRevert: true, upd: 9 }); h.CM.files.path = F.path;
  pending.resolve({ files: [{ path: '旧文件' }], path: F.path, kind: 'text', text: '旧内容', scope: 'turn', turn: 1, fileList: [] });
  await Promise.all(old); await h.revertFile(F.path, '1', button);
  assert.equal(h.CM.files.list, null); assert.equal(h.CM.files.file, null); assert.equal(h.CM.view.data, null);
  assert.equal(h.CM.view.turn, ''); assert.equal(h.timers.size, 0);
  assert.match(h.notices.at(-1)[0], /重新核对/);
});
test('更改与文件列表错号、缺数据时给出重试，不显示撤销或空目录', async () => {
  const h = code(() => ({ scope: 'turn', turn: 2, fileList: [], canRevert: true }));
  editable(h);
  const V = h.CM.view; V.scope = 'turn'; V.turn = '1';
  await h.loadView(h.viewKey(h.CM.sess, V)); await h.loadFiles(s1 + '|1|');
  assert.match(h.changesTab(), /重新读取/); assert.doesNotMatch(h.changesTab(), /revert-|没有改动/);
  assert.match(h.filesTab(), /重试/); assert.doesNotMatch(h.filesTab(), /目录是空/);
});
test('运行中「更改」重新读取时留着上次内容不闪成读取中，迟到的同范围结果照样换上，撤销只认最新那份', async () => {
  let time = 0, next = deferred();
  const h = code((k) => (k.startsWith('view?') ? next.promise : undefined), { Date: class extends Date { static now() { return time; } } });
  editable(h);
  const s = h.CM.sess, V = h.CM.view; h.CM.tab = 'changes'; V.scope = 'session';
  const res = (p) => ({ scope: 'session', isGit: true, canRevert: true, fileList: [{ path: p }], patch: '' });
  const first = h.loadView(h.viewKey(s, V)); next.resolve(res('旧.txt')); await first;
  assert.match(h.changesTab(), /旧\.txt/);
  s.running = true; s.upd = 10; next = deferred();
  time = 1000; assert.match(h.changesTab(), /旧\.txt/, '3 秒内不重读，旧内容还在');
  time = 4000; const html = h.changesTab();
  assert.match(html, /旧\.txt/, '重读时不闪成正在读取'); assert.doesNotMatch(html, /正在读取改动/);
  s.upd = 11; next.resolve(res('新.txt')); await pause(); await pause();
  assert.equal(V.data.fileList[0].path, '新.txt', '会话又变了，同范围读回来的也换上');
  s.running = false; next = deferred();
  const after = h.changesTab();
  assert.match(after, /新\.txt/); assert.doesNotMatch(after, /data-cm="revert-file"/, '停下后的新一份没读回来前不给撤销');
  next.resolve(res('新.txt')); await pause(); await pause();
  assert.match(h.changesTab(), /data-cm="revert-file"/);
});
test('F26 改动条的扩展名徽标只认文件名里点后面的部分：Makefile、README 用文件图标，不出 EFILE', () => {
  const h = code();
  const s = detail(s1, { isGit: true });
  const html = h.changesHtml(s, { n: 1, changedFiles: [{ path: 'Makefile' }, { path: 'docs/README' }, { path: 'a.b/LICENSE' }, { path: 'src/app.js' }] });
  const badges = [...html.matchAll(/class="cm-ext mono"[^>]*>([^<]*)</g)].map((m) => m[1]);
  assert.deepEqual(badges, ['JS']);
});
test('E5 只能允许一次的权限卡（phoneOnceOnly 或 options 里没有 allow_session）不出「本会话都允许」', () => {
  const h = code();
  const card = (extra) => h.pendingHtml(detail(s1, { pendingApproval: { aid: 'a1', title: '执行命令', tool: 'bash', command: 'npm test', ...extra } }));
  assert.match(card({}), /data-v="allow_session"/, '没带 options 的老卡照旧');
  assert.match(card({ options: ['allow', 'allow_session', 'reject'] }), /data-v="allow_session"/);
  for (const extra of [{ phoneOnceOnly: true }, { options: ['allow', 'reject'] }]) {
    const html = card(extra);
    assert.doesNotMatch(html, /allow_session|本会话都允许/);
    assert.match(html, /data-v="allow"[^>]*>批准</); assert.match(html, /data-v="reject"/);
  }
});
test('「文件」筛选框输入法组字中不改筛选词不重画，选完字（compositionend）再筛', () => {
  const h = code();
  const box = { id: 'cm-ff', value: 'ni', closest: () => null };
  for (const f of h.events.input) f({ target: box, isComposing: true });
  assert.equal(h.CM.files.q, '', '组字中不动筛选词');
  box.value = '你';
  for (const f of h.events.compositionend) f({ target: box });
  assert.equal(h.CM.files.q, '你');
  box.value = '你a';
  for (const f of h.events.input) f({ target: box, isComposing: false });
  assert.equal(h.CM.files.q, '你a', '普通输入照常');
});
test('F7 给 @ 引用和 / 动作的上下文：节点会话、选了节点项目的新会话带上节点和项目，本机只给目录', () => {
  const h = code();
  h.run("FL.nodes.push({ name: 'build-box', online: true, projects: [{ id: 'web', path: '/srv/web', label: '网站' }] })");
  const ctx = () => ({ ...h.ctx.lpCode.ctx() });
  h.CM.env = 'local'; h.CM.dir = 'D:/proj';
  assert.deepEqual(ctx(), { cwd: 'D:/proj' });
  h.CM.env = 'node:build-box'; h.CM.dir = '/srv/web';
  assert.deepEqual(ctx(), { cwd: '/srv/web', node: 'build-box', project: 'web' });
  h.CM.sess = detail(s1, { env: 'node:build-box', node: 'build-box', project: 'web', cwd: '/srv/web' });
  assert.deepEqual(ctx(), { code: s1, cwd: '/srv/web', node: 'build-box', project: 'web' });
  // 开在项目子目录的节点会话：带上 subdir，@ 按子目录列文件
  h.CM.sess = detail(s1, { env: 'node:build-box', node: 'build-box', project: 'web', subdir: 'app/ui', cwd: '/srv/web/app/ui' });
  assert.deepEqual(ctx(), { code: s1, cwd: '/srv/web/app/ui', node: 'build-box', project: 'web', subdir: 'app/ui' });
  h.CM.sess = detail(s1, { cwd: 'D:/proj' });
  assert.deepEqual(ctx(), { code: s1, cwd: 'D:/proj' });
});
test('F6 跳到「更改」里的某个文件：改动读到、侧面板画好后滚过去并展开，只滚一次', async () => {
  const next = deferred();
  const h = code((k) => (k.startsWith('view?') ? next.promise : undefined));
  editable(h);
  const V = h.CM.view; h.CM.tab = 'changes'; V.scope = 'session'; V.want = 'b.js';
  h.add('cm-side', { hidden: false });
  const scrolled = [];
  const rows = [{ dataset: { f: 'a.js' }, scrollIntoView: () => scrolled.push('a.js') },
    { dataset: { f: 'b.js' }, scrollIntoView: () => scrolled.push('b.js') }];
  h.ctx.document.querySelectorAll = (sel) => (sel === '#cm-side [data-f]' ? rows : []);
  const load = h.loadView(h.viewKey(h.CM.sess, V));
  // b.js 是新文件、默认收起：要跳过去的那张卡画的时候先展开
  next.resolve({ scope: 'session', isGit: true, canRevert: true, fileList: [{ path: 'a.js', st: 'M' }, { path: 'b.js', st: 'A' }], patch: '' }); await load;
  assert.deepEqual(scrolled, ['b.js']); assert.equal(V.want, '');
  assert.match(h.changesTab(), /data-cm="vfold" data-v="b\.js" aria-expanded="true"/);
  h.paintSide(); assert.deepEqual(scrolled, ['b.js'], '之后重画不再拽着滚');
});
// 第二批「更改区」：按文件折叠、行批注、F6 跳转清理。只露这几项要用的闭包函数，不动上面共用的 code() 清单
function codeV(handler) {
  const h = fixture({ LPT: { mode: 'code', page() {}, showPage() {} },
    vps: (url, opt) => Promise.resolve(handler?.(url.slice('/flow/code/'.length), opt?.body) ?? ({ envs, caps, sessions: { list: [] } }[url.slice('/flow/code/'.length)])) });
  h.ctx.S.features.codeMode = true;
  h.run('const FL = { nodes: [] }');
  h.run(source('jobview.js'));
  h.run('function flParse(p) { return jvDiffRows(p); }');
  h.store.set(h.ctx.LPUX.GUIDE_KEY, '1');
  const p = h.load('code', 'CM, changeSession, syncDraft, dk, send, loadView, viewKey, changesTab, paintSide, afterView, vfToggle, vfAll, vfChunks, vnList, vnText, vnStart, vnCommit, vnDel, paintVNotes');
  return { ...h, ...p, ux: h.ctx.LPUX };
}
function vSess(h, data) {
  editor(h, s1, '');
  Object.assign(h.CM.sess, { canRevert: true, isGit: true, upd: 3, turnsCount: 1 });
  const V = h.CM.view; h.CM.tab = 'changes'; V.scope = 'session'; V.key = h.viewKey(h.CM.sess, V); V.data = data;
  return V;
}
test('「更改」按文件折叠：新文件、大文件、锁文件、二进制默认收起，收起的不画 diff；点过的按会话记住，按轮重读后新文件照默认', () => {
  const h = codeV();
  const V = vSess(h, { isGit: true, canRevert: true, patch: '', fileList: [
    { path: 'src/a.js', st: 'M', add: 3, del: 1 }, { path: 'src/new.js', st: 'A', add: 5 }, { path: 'src/big.js', st: 'M', add: 380, del: 30 },
    { path: 'package-lock.json', st: 'M', add: 2, del: 2 }, { path: 'logo.png', st: 'M', bin: true }] });
  const open = (html, p) => new RegExp(`data-v="${p.replace(/[./]/g, '\\$&')}" aria-expanded="true"`).test(html);
  let html = h.changesTab();
  assert.deepEqual(['src/a.js', 'src/new.js', 'src/big.js', 'package-lock.json', 'logo.png'].map((p) => open(html, p)), [true, false, false, false, false]);
  assert.equal((html.match(/class="cm-vf-body"/g) || []).length, 1, '只有展开的那张卡画 diff');
  assert.match(html, /data-cm="vfold-all" data-v="">全部收起/);
  h.vfToggle('src/new.js'); h.vfToggle('src/a.js');
  html = h.changesTab();
  assert.equal(open(html, 'src/new.js'), true); assert.equal(open(html, 'src/a.js'), false);
  // 下一轮重读：同一会话、文件多了一个新文件 —— 点过的照旧，新冒出来的按默认
  h.CM.sess.upd = 4; V.key = h.viewKey(h.CM.sess, V);
  V.data = { ...V.data, fileList: [...V.data.fileList, { path: 'src/c.js', st: 'M', add: 1 }, { path: 'src/d.js', st: 'A', add: 9 }] };
  html = h.changesTab();
  assert.deepEqual(['src/new.js', 'src/a.js', 'src/c.js', 'src/d.js'].map((p) => open(html, p)), [true, false, true, false]);
  h.vfAll(false); assert.doesNotMatch(h.changesTab(), /aria-expanded="true"/); assert.match(h.changesTab(), /data-v="1">全部展开/);
  h.vfAll(true); assert.doesNotMatch(h.changesTab(), /aria-expanded="false"/);
  // 换会话：另一套记法，回来还在
  const mine = h.CM.vfold[s1];
  h.changeSession(s2); assert.equal(h.CM.vfold[s1], mine);
  // 走查 12-16：卡头贴顶要抵掉滚动区 .cm-sb 的上内边距，不然停在离顶 12px 处，上面露出一条往上滚的 diff
  const css = require('node:fs').readFileSync(require('node:path').join(__dirname, '../../local/public/loop/loop.css'), 'utf8');
  const pad = /\.cm-side-body\.cm-sb \{[^}]*padding: (\d+)px/.exec(css), top = /\.cm-sb \.cm-vf-head \{ top: (-?\d+)px/.exec(css);
  assert.ok(pad && top, '滚动区内边距和卡头贴顶位置都在'); assert.equal(Number(top[1]), -Number(pad[1]));
});
test('「更改」补丁按文件切开时还原 git 头里的中文路径，删除和改名都对得上', () => {
  const h = codeV();
  const patch = 'diff --git "a/\\347\\233\\256.txt" "b/\\347\\233\\256.txt"\n--- "a/\\347\\233\\256.txt"\n+++ "b/\\347\\233\\256.txt"\n@@ -1 +1 @@\n-x\n+y\n'
    + 'diff --git a/gone.js b/gone.js\n--- a/gone.js\n+++ /dev/null\n@@ -1 +0,0 @@\n-old\n'
    + 'diff --git a/old.js b/new.js\nsimilarity index 90%\nrename from old.js\nrename to new.js\n--- a/old.js\n+++ b/new.js\n@@ -1 +1 @@\n-a\n+b\n';
  h.run('function flGitPath(s) { s = String(s || ""); return /^".*"$/.test(s) ? decodeURIComponent(s.slice(1, -1).replace(/\\\\([0-7]{3})/g, (m, o) => "%" + parseInt(o, 8).toString(16))) : s; }');
  const m = h.vfChunks(patch);
  assert.deepEqual([...m.keys()], ['目.txt', 'gone.js', 'new.js']);
  assert.match(m.get('gone.js'), /^diff --git a\/gone\.js/);
});
test('「更改」行批注：行号换算成文件行号，挂在输入框上方，随下一句一起发、送达后清掉，没送达留着；可单条删', async () => {
  let fail = false;
  const calls = [];
  const h = codeV((k, b) => {
    if (b) { calls.push(b); return fail ? Promise.reject(Error('断了')) : { id: s1 }; }
    if (k === 'caps') return caps;
    if (k.startsWith('session?')) return detail(s1);
  });
  const patch = 'diff --git a/src/a.js b/src/a.js\n--- a/src/a.js\n+++ b/src/a.js\n@@ -10,3 +10,4 @@ function f() {\n const a = 1;\n-const b = 2;\n+const b = 3;\n+const c = 4;\n return a;\n';
  vSess(h, { isGit: true, canRevert: true, patch, fileList: [{ path: 'src/a.js', st: 'M', add: 2, del: 1 }] });
  const chips = h.add('cm-vnotes'); h.add('cm-vn-pop'); const ta = h.add('cm-vn-in');
  const rows = patch.split('\n');
  const pre = { isConnected: true, dataset: { vf: 'src/a.js' }, children: rows.map((raw) => ({ textContent: raw, getBoundingClientRect: () => ({ left: 0, top: 0, bottom: 10 }) })) };
  // 单行：第 7 行补丁「+const c = 4;」是新文件第 12 行
  h.CM.vnHover = { pre, i: 7 }; h.vnStart(false);
  assert.equal(h.CM.vnEdit.line, 12); assert.equal(h.CM.vnEdit.file, 'src/a.js');
  ta.value = '常量别写死'; h.vnCommit();
  // 一段：先点补丁第 4 行（上下文），再按住 Shift 点第 7 行 → 新文件 10–12 行，删掉的那行原文标出来
  h.CM.vnHover = { pre, i: 4 }; h.vnStart(false);
  h.CM.vnHover = { pre, i: 7 }; h.vnStart(true);
  assert.deepEqual([h.CM.vnEdit.line, h.CM.vnEdit.end], [10, 12]);
  ta.value = '这三行合成一个对象'; h.vnCommit();
  const L = h.vnList(s1);
  assert.equal(L.length, 2);
  assert.match(chips.innerHTML, /a\.js:12<\/span><span class="cm-vn-t">常量别写死/);
  assert.match(chips.innerHTML, /a\.js:10-12/); assert.match(chips.innerHTML, /data-cm="vn-x"/);
  assert.equal(chips.hidden, false);
  const text = h.vnText(L);
  assert.match(text, /1\. src\/a\.js:12\n```\nconst c = 4;\n```\n批注：常量别写死/);
  assert.match(text, /2\. src\/a\.js:10-12\n```\nconst a = 1;\n（删掉的行）const b = 2;\nconst b = 3;\nconst c = 4;\n```\n批注：这三行合成一个对象/);
  // 发送失败：批注留着
  fail = true; h.CM.capsEnv = 'local';
  const t = h.ctx.document.getElementById('cm-input'); t.value = '顺便跑下测试';
  await h.send();
  assert.equal(h.vnList(s1).length, 2, '没送达不清');
  assert.match(calls.at(-1).text, /^我在改动里批注了下面几处[\s\S]*批注：这三行合成一个对象\n\n顺便跑下测试$/);
  // 只发批注（输入框空着）也能发；送达后清掉、本机存的也删
  fail = false; t.value = '';
  await h.send();
  assert.match(calls.at(-1).text, /批注：常量别写死[\s\S]*批注：这三行合成一个对象$/);
  assert.equal(h.vnList(s1).length, 0); assert.equal(h.store.has('lp.vnotes.' + s1), false); assert.equal(chips.hidden, true);
  // / 命令不带批注，批注留给下一句；单条删
  h.CM.vnHover = { pre, i: 7 }; h.vnStart(false); ta.value = '再看看'; h.vnCommit();
  t.value = '/review'; await h.send();
  assert.equal(calls.at(-1).text, '/review'); assert.equal(h.vnList(s1).length, 1);
  h.vnDel(h.vnList(s1)[0].id); assert.equal(h.vnList(s1).length, 0);
  // 走查 12-16：CRLF 文件补丁行尾带 \r，写进页面后浏览器换成 \n；以前每行都提示「改动刚更新了」批不了
  const crlf = 'diff --git a/w.txt b/w.txt\n--- a/w.txt\n+++ b/w.txt\n@@ -1 +1,2 @@\n hi\r\n+hello\r\n';
  vSess(h, { isGit: true, canRevert: true, patch: crlf, fileList: [{ path: 'w.txt', st: 'M', add: 1, del: 0 }] });
  const pre2 = { isConnected: true, dataset: { vf: 'w.txt' }, children: crlf.split('\n').map((raw) => ({ textContent: raw.replace(/\r/g, '\n'), getBoundingClientRect: () => ({ left: 0, top: 0, bottom: 10 }) })) };
  h.CM.vnEdit = null; h.CM.vnHover = { pre: pre2, i: 5 }; h.vnStart(false);
  assert.equal(h.CM.vnEdit?.file, 'w.txt', 'CRLF 行也能批'); assert.equal(h.CM.vnEdit.line, 2);
});
test('定案 13（F6）要跳的文件已不在改动里：读到最新一份还没有就清掉并轻提示，还在重读时先等', () => {
  const h = codeV();
  const V = vSess(h, { isGit: true, canRevert: true, patch: '', fileList: [{ path: 'a.js', st: 'M' }] });
  h.add('cm-side', { hidden: false });
  V.want = 'gone.js'; V.stale = true;
  h.afterView(); assert.equal(V.want, 'gone.js', '旧的一份里没有不算数');
  V.stale = false; h.afterView();
  assert.equal(V.want, ''); assert.match(h.notices.at(-1)[0], /这个文件已不在改动里/);
  V.want = 'a.js'; h.afterView(); assert.equal(V.want, 'a.js', '在改动里的等画好再滚，不提示');
});
test('预览同一文件短暂失败后不用旧校验值重读，路径不符时不展示别处正文', async () => {
  let result;
  const calls = [], h = code(k => { calls.push(k); return result; }); editable(h);
  const f = h.CM.files; f.path = '一.txt'; f.sha = '旧版本';
  result = { kind: 'text', path: '二.txt', text: '不能显示' }; await h.readFile(false);
  assert.equal(f.file.kind, 'err'); assert.equal(f.sha, '');
  result = { kind: 'text', path: f.path, text: '恢复' }; await h.readFile(false);
  assert.doesNotMatch(calls[1], /since=/); assert.equal(f.file.text, '恢复');
});
test('撤销按钮读出文件和范围，确认时切换范围后不再应用', async () => {
  const confirm = deferred(), calls = [];
  const h = code((k, b) => { if (b) calls.push(b); }, { ask: () => confirm.promise });
  const b = editable(h), V = h.CM.view, s = h.CM.sess;
  h.CM.tab = 'changes'; V.scope = b.dataset.scope = 'turn'; V.turn = '1'; V.key = h.viewKey(s, V);
  V.data = { isGit: true, canRevert: true, fileList: s.turns[0].changedFiles };
  assert.match(h.changesHtml(s, s.turns[0]), /aria-label="撤销第 1 轮对 目录\/同名.txt/);
  assert.match(h.changesTab(), /aria-label="撤销第 1 轮改动的全部文件"/);
  const p = h.revertTurn('1', b); V.scope = 'session'; V.key = h.viewKey(s, V); confirm.resolve({}); await p;
  assert.equal(calls.length, 0); assert.match(h.changesTab(), /aria-label="撤销整个会话对 目录\/同名.txt/);
});
test('回到消息、编辑和撤销都重新核对版本、页面、文字。正确撤销送出原版本', async () => {
  for (const what of ['rewind', 'edit', 'undo', 'ok']) {
    const confirm = deferred(), calls = [];
    const h = code((k, b) => {
      if (k.startsWith('rewind-preview')) return { files: [], canRevert: false, userMsgN: 1 };
      if (b) { calls.push(b); return { ok: true }; }
      if (k.startsWith('session?')) return detail(s1);
    }, { ask: () => confirm.promise });
    const b = editable(h); h.CM.editN = 1;
    const input = h.add('cm-edit', { value: '改过的' });
    const result = what === 'edit' ? h.editSave(1) : what === 'rewind' ? h.rewind(1) : h.revertFile('目录/同名.txt', '1', b);
    await pause();
    if (what === 'edit') input.value = '新的说法';
    if (what === 'rewind') h.CM.sess.upd++;
    if (what === 'undo') h.changeSession(s2);
    confirm.resolve({}); await result;
    if (what === 'ok') { assert.equal(calls.length, 1); assert.equal(calls[0].expectUpd, 9); }
    else { assert.equal(calls.length, 0); assert.match(h.notices.at(-1)[0], /重新核对/); }
  }
});

test('大图读不到可重试，换会话后不会弹出迟到的图片', async () => {
  const slow = deferred(); let n = 0;
  const h = code(() => {
    n++;
    if (n === 1) return Promise.reject(Error('稍后重试'));
    if (n === 2) return { path: '小图', kind: 'image', mime: 'image/png', base64: 'AQ==' };
    return slow.promise;
  });
  editor(h, s1);
  assert.equal(await h.imgUrl('小图'), '');
  assert.match(await h.imgUrl('小图'), /^data:image\/png/);
  await h.imgUrl('小图'); assert.equal(n, 2);
  const p = h.bigImg('下一张'); h.changeSession(s2);
  slow.resolve({ path: '下一张', kind: 'image', mime: 'image/png', base64: 'AQ==' }); await p;
  assert.equal(h.elements.has('dialog'), false);
});
test('大图和引导使用模态框，打开后焦点落到关闭按钮，Esc 关引导不会停止正在跑的一轮', async () => {
  const h = code(), clicks = {}, close = h.add('关闭'), zoom = h.add('缩放');
  editor(h, s1);
  h.ctx.document.createElement = name => h.add(name, { addEventListener(k, f) { clicks[k] = f; }, querySelector(q) { return q === '[data-zoom]' ? zoom : close; },
    showModal() { this.open = true; }, close() { this.open = false; clicks.close?.(); } });
  await h.bigImg('原图', { src: 'data:image/png;base64,AQ==' });
  const d = h.elements.get('dialog');
  assert.ok(d.open); assert.match(d.innerHTML, /关闭大图/); assert.equal(h.ctx.document.activeElement, close);
  assert.match(d.innerHTML, /<button [^>]*data-zoom[^>]*>放大图片/);
  let big = false;
  d.classList.toggle = key => { assert.equal(key, 'big'); return big = !big; };
  zoom.focus(); clicks.click({ target: zoom });
  assert.equal(big, true); assert.equal(zoom.textContent, '适应窗口'); assert.equal(d.open, true);
  assert.equal(h.ctx.document.activeElement, zoom);
  clicks.click({ target: { tagName: 'IMG' } });
  assert.equal(big, false); assert.equal(zoom.textContent, '放大图片');
  clicks.click({ target: close }); assert.equal(d.open, false);
  h.guide(); const g = h.elements.get('dialog'); h.elements.set('cm-guide', g);
  assert.ok(g.open); assert.match(g.innerHTML, /普通文件夹/);
  clicks.cancel({ preventDefault() {} }); assert.equal(g.open, false); assert.equal(h.ux.guideDue('code'), false);
});
test('矮窗口菜单避开顶栏，重画只恢复原菜单内的焦点，不从输入框抢焦点', () => {
  const h = code(null, { innerWidth: 220, innerHeight: 180, getComputedStyle: () => ({ getPropertyValue: () => '36px' }) });
  h.ctx.document.documentElement.classList.contains = x => x === 'has-tbar';
  const t = h.add('cm-input'), first = h.add('item');
  const m = h.add('cm-pkm', { contains: () => false, querySelector: () => first, offsetHeight: 900, scrollHeight: 900, offsetWidth: 300 });
  t.focus(); h.fillMenu(m, '甲', '模型', false); assert.equal(h.ctx.document.activeElement, t);
  for (const second of [false, true]) {
    h.fitMenu(m, { top: 90, bottom: 110, left: 5, right: 175 }, 260, second);
    assert.ok(parseInt(m.style.top) >= 44); assert.ok(parseInt(m.style.maxHeight) <= 128);
    assert.ok(parseInt(m.style.left) >= 8); assert.ok(parseInt(m.style.minWidth) <= 204);
  }
  h.fillMenu(m, '乙', '模型', true); assert.equal(h.ctx.document.activeElement, first);
});
test('安装或换账号后旧模型查询不能重新填回缓存，失败的查询下一次能恢复', async () => {
  const h = code();
  h.part('app.js', 'const MODELS =', '// 下拉框里模型说明');
  const slow = deferred(); h.ctx.vps = () => slow.promise;
  const old = h.loadModels('codex'); h.events['lp:acct'].forEach(f => f());
  slow.resolve({ list: [{ id: '旧' }] }); await old;
  assert.equal(h.CM.models.codex, undefined);
  h.ctx.vps = async () => { throw Error('暂时断开'); };
  await h.loadModels('codex'); assert.equal(h.CM.models.codex, 'failed');
  h.ctx.vps = async () => ({ list: [{ id: '新' }] });
  await h.loadModels('codex'); assert.equal(h.CM.models.codex[0].id, '新');
});

test('恢复自动发送说清数量和时机，待发清单变化后不执行；空闲队列不会常驻轮询', async () => {
  const prompts = [], calls = [], d = deferred();
  const info = detail(s1, { queue: [{ qid: '1', text: '第一条' }], running: false });
  const h = code((k, body) => { if (body) calls.push(body); if (k.startsWith('session?')) return info; },
    { ask: (_, o) => { prompts.push(o); return d.promise; } });
  editor(h, s1); await h.loadSess();
  assert.equal([...h.timers.values()].some(t => t.ms === 1200), false);
  h.CM.sess.queueHold = true;
  const b = { dataset: { id: s1, on: '0' } };
  const wait = h.queueAct('q-hold', b);
  h.CM.sess.queue.push({ qid: '2' }); d.resolve({}); await wait;
  assert.match(prompts[0].text, /1 条.*先点.*立即发送/); assert.equal(calls.length, 0);
  h.CM.sess.running = true; await h.queueAct('q-hold', b);
  assert.match(prompts[1].text, /2 条.*这一轮结束/); assert.equal(calls[0].on, false);
});

test('保存模型和权限按同一会话的点击顺序处理，轮询和旧回包不覆盖队列或新选择', async () => {
  const first = deferred(), second = deferred(), calls = [];
  const h = code((k, b) => {
    if (k.startsWith('session?')) return detail(s1, { upd: 2, pick: '旧', queue: [{ text: '待发' }] });
    if (b) { calls.push(b); return calls.length === 1 ? first.promise : second.promise; }
  });
  editor(h, s1); h.CM.model = '甲';
  const p1 = h.setSess({ model: '甲' });
  h.CM.model = '乙';
  const p2 = h.setSess({ model: '乙' });
  await h.loadSess();
  assert.equal(h.CM.model, '乙'); assert.equal(calls.length, 1);
  first.resolve({ id: s1, upd: 3, pick: '甲', queue: [] }); await p1;
  assert.equal(h.CM.model, '乙'); assert.equal(calls.length, 2);
  second.resolve({ id: s1, upd: 4, pick: '乙', queue: [] }); await p2;
  assert.equal(h.CM.model, '乙'); assert.equal(h.CM.sess.queue[0].text, '待发');
  await h.loadSess(); assert.equal(h.CM.sess.upd, 4);
});
test('保存权限失败不能改变另一会话，也不把尚未保存的选择直接发出去', async () => {
  for (const move of [true, false]) {
    const wait = deferred(), calls = [];
    const h = code((k, b) => { if (b) { calls.push(b); return wait.promise; } });
    const t = editor(h, s1); h.CM.perm = 'plan';
    const saving = h.setSess({ permMode: 'plan' }), p = h.send();
    if (move) { h.changeSession(s2); h.CM.sess = detail(s2); h.CM.model = '乙'; }
    wait.reject(Error('保存失败')); await saving; await p;
    assert.equal(calls.length, 1); assert.equal(calls[0].action, 'set');
    if (move) assert.equal(h.CM.model, '乙');
    else { assert.equal(h.CM.perm, 'ask'); assert.equal(t.value, '原稿'); }
  }
});
function forkSource(h, copy) {
  editor(h, s1);
  h.CM.sess = detail(s1, { isGit: true, upd: 7, msgs: [{ n: 1, turnN: 2 }], turns: [{ n: 2, fork: 'exact', forkCopy: copy }] });
}
test('分叉按这一轮的存底说明共用或独立，确认前换页或回包里原会话不符时不跳转', async () => {
  for (const copy of [true, false]) {
    let dlg, sent;
    const h = code((k, b) => { if (b) { sent = b; return { id: s2, forkOf: { id: '别的会话', turn: 2 } }; } },
      { ask: async (title, opt) => { dlg = opt; if (copy) h.ctx.LPT.version = 2; return {}; } });
    forkSource(h, copy); await h.forkAt(1);
    assert.match(dlg.text, copy ? /独立副本里改/ : /共用原文件夹/);
    if (copy) assert.equal(sent, undefined);
    else { assert.equal(sent.expectUpd, 7); assert.match(h.notices.at(-1)[0], /没能确认新会话/); }
    assert.equal(h.CM.id, s1);
  }
});
test('分叉已经发出时切走，创建成功也不抢走正在看的会话', async () => {
  const slow = deferred(), h = code((k, b) => b && slow.promise, { ask: async () => ({}) });
  forkSource(h, true);
  const p = h.forkAt(1); await pause();
  h.changeSession('csThird3'); slow.resolve({ id: s2, forkOf: { id: s1, turn: 2 } }); await p;
  assert.equal(h.CM.id, 'csThird3'); assert.match(h.notices.at(-1)[0], /会话列表/);
});
test('带回改动必须有清单，预览和确认之间变了会话或版本时也不写原目录', async () => {
  for (const step of ['empty', 'preview', 'confirm', 'apply']) {
    const calls = [], dlg = [];
    const h = code((k, b) => {
      if (!b) return;
      calls.push(b);
      if (step === 'empty') return { ok: true, files: [] };
      if (step === 'preview') h.changeSession(s2);
      return { ok: true, files: [{ path: '一.txt' }] };
    }, { ask: async (title, opt) => { dlg.push(opt); if (step === 'confirm') h.CM.sess.upd++; return {}; } });
    editor(h, s1); h.CM.sess.forkOf = { id: s2, copy: true, origin: '/原处' }; h.CM.sess.upd = 7;
    await h.bringBack();
    assert.equal(calls.length, step === 'apply' ? 2 : 1); assert.equal(calls[0].dryRun, true);
    assert.ok(calls.every(b => b.expectUpd === 7));
    if (['empty', 'preview'].includes(step)) assert.equal(dlg.length, 0);
    else assert.match(dlg[0].html, /原处.*一.txt/);
    if (step === 'empty') assert.match(h.notices.at(-1)[0], /清单/);
  }
});
test('删会话提醒独立副本和待发消息，取消、列表变化和错误回包都保留草稿', async () => {
  for (const mode of ['cancel', 'stale', 'error', 'ok']) {
    let dlg, sent;
    const h = code((k, b) => { if (b) { sent = b; return { ok: mode === 'ok' }; } return k.startsWith('session?') ? detail(s1) : undefined; },
      { ask: async (title, opt) => { dlg = opt; if (mode === 'stale') h.CM.list[0].upd++; return mode === 'cancel' ? null : {}; } });
    editor(h, s1); h.CM.sess.upd = 1;
    h.CM.list = [detail(s1, { title: '<稿>', upd: 1, queue: [{ text: '勿丢' }], forkOf: { copy: true } })];
    h.add('cm-rowm', { dataset: { v: s1 } });
    h.ux.draftPut('code:' + s2, '另一份');
    await h.rowAct('row-del');
    assert.match(dlg.text, /「<稿>」.*1 条待发[^]*独立副本.*改动会丢/); assert.equal(dlg.html, undefined, '标题按纯文本交给 ask 转义'); assert.equal(dlg.cancel, '保留');
    if (mode === 'stale' || mode === 'cancel') assert.equal(sent, undefined);
    else assert.equal(sent.expectUpd, 1);
    assert.equal(h.CM.id, mode === 'ok' ? '' : s1);
    assert.equal(h.ux.draftGet('code:' + s1), mode === 'ok' ? '' : '原稿');
    assert.equal(h.ux.draftGet('code:' + s2), '另一份');
  }
});
test('窄窗口按 Esc 先关活动或侧边抽屉，不会停止会话', () => {
  for (const pane of ['act', 'side']) {
    const calls = [], h = code((k, b) => { if (b) calls.push(b); }, { innerWidth: 700 });
    const target = editor(h, s1); h.CM.sess.running = true;
    const key = pane === 'act' ? 'lp.codeAct' : 'lp.codeSide';
    h.store.set(key, '1'); h.add('cm-' + pane);
    const e = { target, key: 'Escape', preventDefault() { this.defaultPrevented = true; }, stopPropagation() {} };
    for (const f of h.events.keydown) f(e);
    assert.equal(e.defaultPrevented, true); assert.equal(h.store.get(key), ''); assert.equal(calls.length, 0);
  }
});
test('宽窗口在侧面板或别的输入框里按 Esc 留给那个控件，只有主输入框里按 Esc 才停止这一轮', () => {
  for (const where of ['side-chat', 'filter', 'other', 'side-btn', 'main']) {
    const calls = [], h = code((k, b) => { if (b) calls.push(b); });
    const main = editor(h, s1); h.CM.sess.running = true;
    const inSide = sel => sel === '#cm-side';
    const target = {
      'side-chat': () => h.add('cm-sc-in', { tagName: 'INPUT', closest: inSide }),
      filter: () => h.add('cm-ff', { tagName: 'INPUT', type: 'search', closest: inSide }),
      other: () => h.add('o0', { tagName: 'INPUT', type: 'text' }),
      'side-btn': () => h.add('side-tab', { tagName: 'BUTTON', closest: inSide }),
      main: () => main,
    }[where]();
    const e = { target, key: 'Escape', preventDefault() { this.defaultPrevented = true; }, stopPropagation() {} };
    for (const f of h.events.keydown) f(e);
    if (where === 'main') { assert.equal(e.defaultPrevented, true); assert.equal(calls.at(-1)?.action, 'stop'); }
    else { assert.ok(!e.defaultPrevented, where); assert.equal(calls.length, 0, where); }
  }
});

test('读附件时又选了一段文字，或后一份读取失败时已换会话，均不覆盖输入框', async () => {
  for (const change of ['input', 'selection', 'switch']) {
    const read = deferred(), h = code(), t = editor(h, s1);
    t.setSelectionRange(0, 0);
    const file = { type: 'text/plain', name: '说明.txt', text: () => read.promise };
    const p = h.attachFiles([{ ...file, text: async () => '前一份' }, file]); await pause();
    if (change === 'switch') {
      h.changeSession(s2); h.syncDraft(); read.reject(Error('未读到'));
    } else {
      if (change === 'input') t.value = '刚写的';
      else t.setSelectionRange(0, 2);
      read.resolve('慢文件内容');
    }
    await p;
    assert.equal(t.value, { input: '刚写的', selection: '原稿', switch: '' }[change]);
    assert.equal(h.ux.draftGet('code:' + s1), '原稿');
  }
});
test('侧边提问保留超长、断线和空回包的原稿，重复点击只发一次，成功不抹掉后来输入', async () => {
  const key = 'code-side:' + s1;
  for (const mode of ['long', 'failed', 'empty', 'edit', 'ok', 'other']) {
    const req = deferred(), calls = [];
    const h = code((k, b) => { calls.push(b); return req.promise; });
    editor(h, s1); h.CM.tab = 'side'; h.CM.sideMsgN = 3;
    const form = { dataset: { cmForm: 'side', id: s1 } }, value = mode === 'long' ? '问'.repeat(1001) : '问题';
    const t = h.add('cm-sc-in', { value, closest: () => form });
    const submit = () => h.events.submit[0]({ target: t, preventDefault() {} });
    const p = submit();
    if (mode === 'long') {
      await p; assert.equal(calls.length, 0); assert.equal(t.value, value); assert.match(h.notices.at(-1)[0], /1000/);
      continue;
    }
    await submit();
    assert.equal(calls.length, 1); assert.equal(calls[0].msgN, 3);
    if (mode === 'edit') { t.value = '新问题'; h.ux.draftPut(key, t.value); }
    if (mode === 'other') { h.changeSession(s2); t.value = '另一份'; }
    if (mode === 'failed') req.reject(Error('暂时断开'));
    else req.resolve(mode === 'empty' ? {} : { answer: '有了' });
    await p;
    assert.equal(t.value, { edit: '新问题', ok: '', other: '另一份' }[mode] ?? value);
    assert.equal(h.ux.draftGet(key), mode === 'edit' ? '新问题' : ['ok', 'other'].includes(mode) ? '' : value);
    if (['failed', 'empty'].includes(mode)) assert.equal(h.CM.sideMsgN, 3);
  }
});
test('改名菜单和 /rename 都保留超长内容，先让用户精简，取消不改名', async () => {
  const request = [], dialogs = [];
  const h = code((k, b) => { if (b) request.push(b); }, { ask: async (name, opt) => { dialogs.push(opt.fields[0]); return null; } });
  editor(h, s1); h.CM.list = [detail(s1, { title: '旧名' })]; h.add('cm-rowm', { dataset: { v: s1 } });
  h.CM.cmdL = { key: 'id:' + s1 + ':0', v: {} };
  await h.rowAct('row-rename');
  const name = '字'.repeat(81);
  assert.equal(await h.cmds().acts.find(a => a.id === 'rename').local(name), false);
  assert.equal(request.length, 0); assert.deepEqual(dialogs.map(d => d.maxChars), [80, 80]);
  assert.equal(dialogs[1].value, name);
});
test('只有大小的文件不产生空下载，内容不符或换会话不复制，完整的空文本仍能下载', async () => {
  const path = '项目/一.txt', copies = [], downloads = [], blobs = [];
  let result;
  const h = code(() => result, { Blob, copyText: t => copies.push(t), URL: { createObjectURL(b) { blobs.push(b); return 'blob:文件'; } } });
  h.ctx.document.createElement = tag => h.add(tag, { click() { downloads.push(this.download); } });
  editor(h, s1); result = { path, kind: 'binary', size: 73 };
  await h.download(path); assert.deepEqual(blobs, []); assert.match(h.notices.at(-1)[0], /工作文件夹/);
  result = { path, kind: 'image' }; await h.download(path); assert.deepEqual(blobs, []);
  result = { path, kind: 'text', text: '' }; await h.download(path);
  assert.deepEqual(downloads, ['一.txt']); assert.equal(blobs[0].size, 0);
  result = { path: '另一个.txt', kind: 'text', text: '不是我选的' }; await h.copyContent(path);
  const slow = deferred(); result = slow.promise;
  const p = h.copyContent(path); h.changeSession(s2); slow.resolve({ path, kind: 'text', text: '旧稿' }); await p;
  assert.deepEqual(copies, []);
  result = { path, kind: 'text', text: '新稿' }; await h.copyContent(path); assert.deepEqual(copies, ['新稿']);
});

test('O5/U10 Code 审批卡带纯规则风险说明，输入框带可点 @ 和 / 按钮及占位提示', () => {
  const h = code();
  const root = h.add('cm-root');
  h.add('cm-input');
  h.build(root);
  assert.match(root.innerHTML, /data-cm-ins="@"/);
  assert.match(root.innerHTML, /data-cm-ins="\/"/);
  assert.match(root.innerHTML, /@ 引用文件，\/ 命令和模板/);
  const high = h.pendingHtml(detail(s1, { pendingApproval: { aid: 'a1', title: '执行命令', tool: 'bash', command: 'rm -rf dist/' } }));
  assert.match(high, /lp-risk-high[\s\S]*高影响/);
  const ro = h.pendingHtml(detail(s1, { pendingApproval: { aid: 'a2', title: '读文件', tool: 'read_file' } }));
  assert.match(ro, /lp-risk-read[\s\S]*只读/);
});

test('O6/U12 Code 空白页与引导有练习文件夹入口，点击后自动选中并填示范', async () => {
  const called = [];
  const h = code(null, {
    api: async (url, opts) => {
      called.push({ url, opts });
      return { path: '/home/u/loop-playground', label: '练习文件夹', example: '先看看练习文件夹' };
    },
  });
  const pad = h.add('cm-pad'), input = h.add('cm-input');
  h.CM.id = ''; h.paintPad();
  assert.match(pad.innerHTML, /data-cm="playground"[^>]*>先拿练习文件夹试试</);
  await h.usePlayground();
  assert.equal(called[0].url, '/api/practice-folder');
  assert.equal(h.CM.dir, '/home/u/loop-playground');
  assert.equal(input.value, '先看看练习文件夹');
});

test('⑥-1 切回窗口刷新能力时同环境保留旧 caps 不闪检测中；/btw 在侧栏有草稿时也清引用', async () => {
  const slowCaps = deferred();
  const h = code((k, b) => {
    if (k === 'caps') return slowCaps.promise;
    if (k === 'side-chat') return { answer: '这是回答', model: 'haiku' };
  });
  h.CM.env = 'local'; h.CM.capsEnv = 'local';
  h.CM.caps = { executors: [{ id: 'claude', available: true }] };
  h.CM.obNode = { checks: { claude: { installed: true, loggedIn: true } } };
  h.CM.exec = 'claude'; h.CM.dir = '/tmp/proj';
  const req = h.loadCaps(true);
  assert.ok(h.CM.caps, '同环境刷新时保留旧 caps');
  assert.doesNotMatch(h.obBar(), /检测中/);
  slowCaps.resolve(caps); await req;

  // /btw 在侧栏已有草稿时保留草稿但清掉已带走的引用 sideMsgN
  editor(h, s1);
  h.CM.sideMsgN = 3;
  const scIn = h.add('cm-sc-in', { value: '还没发完的草稿' });
  h.ux.draftPut('code-side:' + s1, '还没发完的草稿');
  await h.sideAsk('顺便问一句', false);
  assert.equal(scIn.value, '还没发完的草稿', '保留原有草稿');
  assert.equal(h.CM.sideMsgN, 0, '清掉已带走的引用');
});

test('读文件步骤的预览：读失败不记住、说人话、再展开重读；会话又跑了一轮就不用旧内容', async () => {
  let fail = true; const calls = [];
  const h = code((k) => { if (k.startsWith('file?')) { calls.push(k); if (fail) throw Error('ECONNRESET'); return { kind: 'text', text: '第一版' }; } }, { friendlyErr: () => '连接断了，稍后再试' });
  editor(h, s1); h.CM.sess.turnsCount = 1;
  const step = { kind: 'read', file: 'a.txt' };
  const el = { dataset: { file: 'a.txt' }, isConnected: true, innerHTML: '', outerHTML: '' };
  await h.loadSrc(el);
  assert.match(el.innerHTML, /没读到这个文件：连接断了，稍后再试/); assert.equal(el.dataset.ok, undefined, '还能再展开重读');
  assert.match(h.stepBody({ n: 1 }, step), /展开后读取/, '失败不进缓存');
  fail = false; await h.loadSrc(el);
  assert.equal(calls.length, 2); assert.match(el.outerHTML, /第一版/);
  assert.match(h.stepBody({ n: 1 }, step), /第一版/);
  h.CM.sess.turnsCount = 2;
  assert.match(h.stepBody({ n: 1 }, step), /展开后读取/, '新一轮后重读');
});
test('插件清单读失败说人话、给重试，重新打开会重读；键盘切换开关后焦点回到同一个开关', async () => {
  let fail = true; const gets = [];
  const matrix = [{ key: 'k1', name: '甲', cells: { codex: { status: 'have' } } }, { key: 'k2', name: '乙', cells: { codex: { status: 'have' } } }];
  const h = code(null, { friendlyErr: () => '网络断了', vps: async (url, opt) => {
    if (url.startsWith('/flow/tools')) { if (opt?.method === 'POST') return { ok: true, applied: ['codex'] }; gets.push(url); if (fail) throw Error('ECONNRESET'); return { matrix }; }
    return { envs, caps, sessions: { list: [] } }[url.slice('/flow/code/'.length)];
  } });
  editor(h, s1);
  const sws = new Map(), focused = [];
  const list = h.add('cm-plug-l', { contains: (el) => [...sws.values()].includes(el), querySelectorAll: () => [...sws.values()] });
  Object.defineProperty(list, 'innerHTML', { get: () => list._h || '', set(v) {
    list._h = v; sws.clear();
    for (const m of v.matchAll(/data-cm="plug-sw" data-key="([^"]+)"/g)) sws.set(m[1], { dataset: { key: m[1] }, focus() { focused.push(m[1]); h.ctx.document.activeElement = this; } });
  } });
  await h.loadTools();
  assert.match(list.innerHTML, /读不到插件清单：网络断了/); assert.match(list.innerHTML, /data-cm="plug-retry"/);
  fail = false; h.pluginHtml(); await pause();
  assert.equal(gets.length, 2, '重新打开就重读'); assert.match(list.innerHTML, /data-key="k2"/);
  h.ctx.document.activeElement = sws.get('k2');
  await h.plugToggle('k2'); await pause();
  assert.deepEqual(focused, ['k2']); assert.equal(h.ctx.document.activeElement, sws.get('k2'));
});
test('「/」菜单命令清单读失败只记一会儿，过后再打开会重读，报错说人话', async () => {
  let time = 0, fail = true; const calls = [];
  const h = code((k) => { if (k.startsWith('commands?')) { calls.push(k); if (fail) return Promise.reject(Error('ECONNRESET')); return { executor: 'codex', commands: [{ name: 'x' }] }; } },
    { friendlyErr: () => '网络断了', CustomEvent: class { constructor(type) { this.type = type; } }, Date: class extends Date { static now() { return time; } } });
  editor(h, s1); h.ctx.document.dispatchEvent = () => {};
  assert.equal(h.cmdList(), null); await pause(); await pause();
  assert.equal(h.cmdList().why, '命令清单读不到：网络断了'); assert.equal(calls.length, 1);
  time = 5000; h.cmdList(); await pause(); assert.equal(calls.length, 1, '10 秒内不重读');
  fail = false; time = 11000;
  assert.match(h.cmdList().why, /读不到/, '重读期间照旧显示原因'); await pause(); await pause();
  assert.equal(calls.length, 2); assert.equal(h.cmdList().commands[0].name, 'x');
});
test('触屏上附件缩略图的 × 点击区扩到 36px', () => {
  const css = source('loop/loop.css');
  const coarse = css.slice(css.indexOf('@media (hover: none), (any-pointer: coarse)'), css.indexOf('.cm-thumb { cursor'));
  assert.match(coarse, /\.cm-img-x::before \{[^}]*position: absolute;[^}]*width: 36px; height: 36px;/);
});
test('761-1100px 窗口点「展宽」：侧面板铺满对话区，不再是右边一条抽屉', () => {
  const css = source('loop/loop.css');
  const mq = css.slice(css.indexOf('.cm, .cm[data-act], .cm[data-side="1"]'), css.indexOf('.cm-top[hidden]'));
  // 媒体查询里的抽屉规则是 .cm[data-side="1"][data-pos] .cm-side（0,4,0），展宽规则要更具体才压得住
  assert.match(mq, /\.cm\[data-max="1"\]\[data-side="1"\]\[data-pos\] \.cm-side \{[^}]*position: relative;[^}]*width: auto;/);
});
test('N2V U3/U4：空白页放宽到 560px、衬线标题与两排分组；空白态藏底栏环境键、未选目录发送指到中间卡', async () => {
  const css = source('loop/loop.css');
  assert.match(css, /\.cm-empty\s*\{\s*width:\s*min\(560px,\s*100%\)/);
  assert.match(css, /\.cm-hello\s*\{[^}]*var\(--serif\)/);
  assert.match(css, /\.lp-pick\[hidden\]\s*\{\s*display:\s*none;/);

  const h = code(null, {
    LPTemplates: { chips: () => '<div class="lp-video-chips"><button class="lp-egb" data-cm="video" data-v="denoise">降噪</button></div>' },
  });
  const pad = h.add('cm-pad');
  const envB = h.add('cm-pk-env', { dataset: { v: 'env' }, getBoundingClientRect: () => ({ left: 0, top: 0, bottom: 0, width: 0 }) });
  h.add('cm-pk-model'); h.add('cm-pk-perm'); h.add('cm-quota');
  const pkm = h.add('cm-pkm', { offsetWidth: 260, offsetHeight: 160, scrollHeight: 160 });
  h.CM.id = ''; h.CM.dir = '';
  h.paintPad(); h.paintPicks();
  assert.match(pad.innerHTML, /<h1 class="cm-hello">今天处理什么？<\/h1>/);
  assert.match(pad.innerHTML, /cm-grp-tpl[\s\S]*快捷处理[\s\S]*data-cm="video"/);
  assert.match(pad.innerHTML, /cm-grp-eg[\s\S]*随便问问[\s\S]*cm-eg/);
  assert.match(pad.innerHTML, /id="cm-env-pick"/);
  assert.doesNotMatch(pad.innerHTML, /local-pc|proj\.|recipe|spec|补丁|验收|沙箱/);
  assert.equal(envB.hidden, true, '空白态有中间环境卡时隐藏底栏 #cm-pk-env');

  // 未选文件夹就发送：聚焦并高亮中间卡按钮，菜单锚定到中间卡而非隐藏的底栏按钮
  const cardClasses = new Set();
  const card = { classList: { add: c => cardClasses.add(c), remove: c => cardClasses.delete(c) } };
  const cardBtn = h.add('cm-env-pick', {
    dataset: { v: 'env' }, title: '选文件夹',
    closest: sel => (sel === '.cm-envcard' ? card : null),
    getBoundingClientRect: () => ({ left: 320, top: 240, bottom: 272, width: 120 }),
  });
  const t = editor(h, '', '帮我看看这里');
  h.CM.dir = '';
  await h.send();
  assert.match(h.elements.get('cm-hint').textContent, /先选一个可用的文件夹/);
  assert.equal(h.CM.anchor, cardBtn);
  assert.equal(pkm.hidden, false);
  assert.ok(cardClasses.has('cm-env-need'));
  assert.equal(t.value, '帮我看看这里');

  // 切到对话态后底栏 #cm-pk-env 接管显示
  h.CM.id = s1; h.CM.sess = detail(s1);
  h.paintPicks();
  assert.equal(envB.hidden, false, '进入对话后底栏 #cm-pk-env 出现');
});

test('N2V U12：会话切换骨架与报错、右栏默认宽度及全文预览 / 视频对比「展宽 / 收回」', () => {
  const css = source('loop/loop.css');
  assert.match(css, /var\(--cm-sw,\s*clamp\(340px,\s*38%,\s*520px\)\)/);
  assert.match(css, /\.lp-wf[\s\S]*clamp\(340px,\s*38%,\s*520px\)/);

  // 会话切换读取中显示骨架 + aria-busy + 读屏文字；报错照旧是文字
  const h = code();
  const pad = h.add('cm-pad');
  h.CM.id = s1; h.CM.sess = null; h.CM.err = '';
  h.paintPad();
  assert.match(pad.innerHTML, /class="lp-skel-g[^"]*" role="status" aria-busy="true"/);
  assert.match(pad.innerHTML, /class="lp-sr">正在读取会话/);
  h.CM.err = '网络超时';
  h.paintPad();
  assert.doesNotMatch(pad.innerHTML, /lp-skel/);
  assert.match(pad.innerHTML, /请重新读取会话，草稿还在/);

  // 侧面板拖宽 --cm-sw 仍优先；展宽 / 收回切换更新文案和 aria-pressed
  const props = {};
  const cm = h.add('cm', {
    getBoundingClientRect: () => ({ width: 1200, height: 800 }),
    style: { setProperty: (k, v) => { props[k] = v; } },
  });
  h.add('cm-top'); h.add('cm-act');
  const side = h.add('cm-side', { getBoundingClientRect: () => ({ width: 420, height: 800 }) });
  h.CM.sess = detail(s1); h.CM.err = ''; h.CM.tabs = ['files']; h.CM.tab = 'files';
  h.store.set('lp.codeSide', '1'); h.store.set('lp.codeSideW', '460');
  h.paintPanels();
  assert.equal(props['--cm-sw'], '460px', '用户拖过的 --cm-sw 优先');
  assert.match(side.innerHTML, /data-cm="side-max"[^>]*aria-pressed="false"[^>]*>[\s\S]*展宽<\/button>/);
  h.store.set('lp.codeSideMax', '1');
  h.paintPanels();
  assert.equal(cm.dataset.max, '1');
  assert.match(side.innerHTML, /data-cm="side-max"[^>]*aria-pressed="true"[^>]*>[\s\S]*收回<\/button>/);
  h.store.set('lp.codeSideMax', '');
  h.paintPanels();
  assert.equal(cm.dataset.max, '');
  assert.equal(props['--cm-sw'], '460px', '收回后保留用户拖过的宽度');

  // 视频对比弹窗：展宽 / 收回切换
  const mh = fixture({ FL: { nodes: [] }, AbortController });
  const parts = {};
  const classes = new Set();
  const part = sel => (parts[sel] ||= mh.add(sel, {
    setAttribute(k, v) { this.attrs ||= {}; this.attrs[k] = v; },
    replaceChildren() {},
  }));
  const dlg = mh.add('dialog', {
    classList: { toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)) },
    querySelector: part,
    showModal() { this.open = true; },
    close() { this.open = false; this.onclose?.(); },
  });
  const origCreate = mh.ctx.document.createElement;
  mh.ctx.document.createElement = tag => (tag === 'dialog' ? dlg : origCreate(tag));
  const media = mh.load('media', 'view');
  media.view({ project: 'movie', path: '输出/j1/成品.mp4', job: 'j1' }, ['原片.mp4']);
  assert.match(dlg.innerHTML, /data-view="wide"[^>]*aria-pressed="false">展宽<\/button>/);
  dlg.onclick({ target: { closest: () => ({ dataset: { view: 'wide' } }) } });
  assert.ok(classes.has('lp-viewer-wide'));
  assert.equal(part('[data-view="wide"]').textContent, '收回');
  assert.equal(part('[data-view="wide"]').attrs['aria-pressed'], 'true');
  dlg.onclick({ target: { closest: () => ({ dataset: { view: 'wide' } }) } });
  assert.ok(!classes.has('lp-viewer-wide'));
  assert.equal(part('[data-view="wide"]').textContent, '展宽');
  assert.equal(part('[data-view="wide"]').attrs['aria-pressed'], 'false');
});

test('M2 G Code 窄屏两屏切换、面板临时态与焦点保活、顶栏 status 节点复用、工具默认折叠、单栏按文件折叠改动；电脑宽屏与窄窗口不变', async () => {
  let narrow = true;
  const sent = [];
  const sessTurns = [{
    n: 1,
    startedAt: Date.now() - 1000,
    steps: [{ id: 'st1', kind: 'run', status: 'running', detail: 'npm test -- --very-long-command-line-path/foo/bar/baz.js' }],
    changedFiles: [{ path: 'src/a.js', st: 'M', add: 3, del: 1 }],
  }];
  const h = code((k, body) => {
    if (body) { sent.push(body); return { id: s1 }; }
    if (k === 'sessions') return { list: [detail(s1, { title: '修导航栏', running: true, cwd: '/work/demo' })] };
    if (k.startsWith('session?')) return detail(s1, { title: '修导航栏', running: true, canRevert: true, isGit: true, cwd: '/work/demo', turns: sessTurns });
  }, {
    lpPhone: { isNarrow: () => narrow, inPhone: () => false, can: () => true, syncDock() {} },
    flDiffHtml: (p) => '<span class="cl">' + p.slice(0, 40) + '</span>',
  });
  h.CM.list = [detail(s1, { title: '修导航栏', running: true, cwd: '/work/demo' })];
  const attBtn = h.add('cm-attach-btn', { getBoundingClientRect: () => ({ left: 10, top: 400, bottom: 440, right: 54, width: 44 }) });
  const cm = h.add('cm', {
    getBoundingClientRect: () => ({ width: narrow ? 390 : 1200, height: 800 }),
    style: { setProperty() {} },
    querySelector: (sel) => (sel === '[data-cm="attach"]' ? attBtn : null),
  });
  // 为列表屏和顶栏构造带子节点的轻量容器，验证「内容没变不重画、变了保住焦点、role=status 同节点只改文字」
  let listBodyWrites = 0;
  let focusedRowBtn = null;
  let listButtons = [];
  const nlNew = h.add('cm-nl-new', { dataset: { cm: 'narrow-new' } });
  const nlStatus = h.add('cm-nl-status', { attrs: { role: 'status', 'aria-live': 'polite' } });
  const nlBody = h.add('cm-nl-body', {
    contains: (el) => Boolean(el && listButtons.includes(el)),
    querySelectorAll: (sel) => (sel === '[data-cm]' ? listButtons : []),
    querySelector: () => listButtons[0] || null,
  });
  let nlBodyHtmlVal = '';
  Object.defineProperty(nlBody, 'innerHTML', {
    get: () => nlBodyHtmlVal,
    set: (v) => {
      listBodyWrites++;
      nlBodyHtmlVal = v;
      listButtons = [];
      for (const m of String(v).matchAll(/data-cm="([^"]+)"[^>]*data-v="([^"]+)"/g)) {
        const btn = { dataset: { cm: m[1], v: m[2] }, closest: () => null, focus() { h.ctx.document.activeElement = this; focusedRowBtn = this; } };
        listButtons.push(btn);
      }
    },
  });
  const listEl = h.add('cm-narrow-list', {
    querySelector: (sel) => ({ '#cm-nl-new': nlNew, '#cm-nl-status': nlStatus, '#cm-nl-body': nlBody }[sel] || listButtons[0] || null),
  });

  let topHtmlWrites = 0;
  const nbBack = h.add('cm-nb-back', { dataset: { cm: 'narrow-back' } });
  const nbTitle = h.add('cm-nb-title');
  const nbSt = h.add('cm-nb-st', { attrs: { role: 'status', 'aria-live': 'polite' } });
  const nbDot = h.add('cm-nb-dot');
  const nbStT = h.add('cm-nb-st-t');
  const nbStop = h.add('cm-nb-stop', { dataset: { cm: 'stop' } });
  const nbChg = h.add('cm-nb-chg', { dataset: { cm: 'narrow-changes' } });
  const nbAct = h.add('cm-nb-act', { dataset: { cm: 'act' } });
  let topHtmlVal = '';
  const top = h.add('cm-top', {
    querySelector: (sel) => ({
      '#cm-nb-back': nbBack, '[data-cm="narrow-back"]': nbBack, '#cm-nb-title': nbTitle,
      '#cm-nb-st': nbSt, '#cm-nb-dot': nbDot, '#cm-nb-st-t': nbStT,
      '#cm-nb-stop': nbStop, '#cm-nb-chg': nbChg, '#cm-nb-act': nbAct,
    }[sel] || null),
  });
  Object.defineProperty(top, 'innerHTML', {
    get: () => topHtmlVal,
    set: (v) => { topHtmlWrites++; topHtmlVal = v; },
  });

  const actEl = h.add('cm-act');
  const sideEl = h.add('cm-side');
  h.add('cm-pad');
  h.add('cm-stream');
  h.add('cm-request');
  h.add('cm-input');
  const sendBtn = h.add('cm-send');
  h.add('cm-stop');
  h.add('cm-queue');
  h.add('cm-hint');
  h.add('cm-imgs');
  h.add('cm-pk-env');
  h.add('cm-pk-model');
  h.add('cm-pk-perm');
  h.add('cm-quota');

  // 1) 窄屏首次打开默认落列表屏；即使本地存了宽屏偏好 lp.codeAct/lp.codeSide，列表屏强制隐藏 act/side
  h.store.set('lp.codeAct', '1');
  h.store.set('lp.codeSide', '1');
  h.CM.id = s1;
  h.CM.sess = detail(s1, { title: '修导航栏', running: true, cwd: '/work/demo' });
  h.ctx.lpCode.open();
  assert.equal(h.CM.narrowView, 'list', '窄屏首次 open 应落列表屏');
  // 已是 list 时再次调用 open() 不能经 openSess 强制进 chat
  h.ctx.lpCode.open();
  assert.equal(h.CM.narrowView, 'list', '已在列表屏时再调 open 应停在列表屏');
  h.paintNarrowList();
  h.paintPanels();
  assert.equal(cm.dataset.narrowView, 'list');
  assert.equal(listEl.hidden, false);
  assert.equal(top.hidden, true);
  assert.equal(actEl.hidden, true, '列表屏应强制隐藏活动面板');
  assert.equal(sideEl.hidden, true, '列表屏应强制隐藏侧面板');
  assert.equal(cm.dataset.act, '');
  assert.equal(cm.dataset.side, '');
  assert.match(nlBody.innerHTML, /修导航栏/);
  assert.equal(nlNew.hidden, false);

  // 2) 列表屏 tick 重画：内容没变不重画；变了保住焦点行，status 保持同一节点
  const writesBefore = listBodyWrites;
  h.paintNarrowList();
  assert.equal(listBodyWrites, writesBefore, '列表内容未变不应重画');
  const firstOpenBtn = listButtons.find((b) => b.dataset.cm === 'open' && b.dataset.v === s1);
  assert.ok(firstOpenBtn, '列表应包含会话打开按钮');
  firstOpenBtn.focus();
  assert.equal(h.ctx.document.activeElement, firstOpenBtn);
  h.CM.list = [detail(s1, { title: '修导航栏（已更新）', running: false, cwd: '/work/demo' })];
  h.paintNarrowList();
  assert.equal(listBodyWrites, writesBefore + 1, '内容变化后应更新列表');
  assert.equal(h.ctx.document.activeElement, focusedRowBtn, '列表更新后应保住焦点行');
  assert.equal(h.ctx.document.activeElement.dataset.cm, 'open');
  assert.equal(h.ctx.document.activeElement.dataset.v, s1);

  // 3) 从列表进会话：切到对话屏，焦点移到对话屏，顶栏同节点更新状态不重建 live 区域
  h.ctx.lpCode.openSess(s1);
  assert.equal(h.CM.narrowView, 'chat');
  assert.equal(cm.dataset.narrowView, 'chat');
  assert.equal(listEl.hidden, true);
  assert.equal(top.hidden, false);
  assert.equal(h.ctx.document.activeElement, nbBack, '从列表进会话后焦点应移到对话屏');
  h.CM.sess = detail(s1, {
    title: '修导航栏',
    running: true,
    canRevert: true,
    isGit: true,
    cwd: '/work/demo',
    turns: [{
      n: 1,
      startedAt: Date.now() - 1000,
      steps: [{ id: 'st1', kind: 'run', status: 'running', detail: 'npm test -- --very-long-command-line-path/foo/bar/baz.js' }],
      changedFiles: [{ path: 'src/a.js', st: 'M', add: 3, del: 1 }],
    }],
  });
  h.paintPanels();
  const topWritesAfterInit = topHtmlWrites;
  const stNodeRef = nbSt;
  assert.equal(nbTitle.textContent, '修导航栏');
  assert.equal(nbStT.textContent, '正在运行');
  assert.equal(nbStop.hidden, false);
  // 再次 tick 改状态：不重画 top.innerHTML，role=status 仍是同一个节点只改文字，焦点不丢
  nbStop.focus();
  h.CM.sess.running = false;
  h.CM.sess.hasPendingApproval = true;
  h.CM.sess.pendingApproval = { aid: 'ap-pc', title: '执行命令', command: 'rm -rf /tmp/x', phoneBlock: '包含高危删除命令' };
  h.paintPanels();
  assert.equal(topHtmlWrites, topWritesAfterInit, '窄屏顶栏状态变化不应重建 DOM');
  assert.equal(nbSt, stNodeRef, 'role=status 应保持同一节点');
  assert.equal(nbStT.textContent, '等你批准');
  assert.equal(nbStop.hidden, true);
  assert.equal(h.ctx.document.activeElement, nbStop, '顶栏更新不应丢失焦点');

  // 4) 电脑窄窗口（无 LoopPhone / 无 data-phone）收到带 phoneBlock 的卡：仍有「批准」「本会话都允许」且能发 allow
  const narrowPcCard = h.pendingHtml(h.CM.sess);
  assert.match(narrowPcCard, /data-v="allow">批准</, '电脑窄窗口带 phoneBlock 卡仍应有批准');
  assert.match(narrowPcCard, /data-v="allow_session"[^>]*>本会话都允许</, '电脑窄窗口带 phoneBlock 卡仍应有本会话都允许');
  assert.doesNotMatch(narrowPcCard, /到电脑上处理：/);
  sent.length = 0;
  await h.decide({ dataset: { id: s1, request: 'ap-pc', version: String(h.CM.version) } }, 'approve', { decision: 'allow' });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].action, 'approve');
  assert.equal(sent[0].decision, 'allow');

  // 5) 窄屏下运行中工具调用默认折叠（不带 open）
  h.CM.sess.running = true;
  h.CM.sess.pendingApproval = null;
  const narrowStream = h.streamHtml(h.CM.sess);
  assert.match(narrowStream, /<details class="cm-run" data-k="run-1">/);
  assert.doesNotMatch(narrowStream, /<details class="cm-run" data-k="run-1" open>/);

  // 6) 窄屏改动视图单栏按文件折叠，含大号撤销按钮；窄屏开合面板用临时态，narrowBack 不清宽屏 lp.codeAct/lp.codeSide
  h.CM.sess.running = false;
  h.CM.tab = 'changes';
  const V = h.CM.view;
  V.scope = 'session';
  V.key = h.viewKey(h.CM.sess, V);
  V.data = {
    isGit: true,
    canRevert: true,
    fileList: [{ path: 'src/a.js', st: 'M', add: 3, del: 1 }, { path: 'src/b.js', st: 'A', add: 5, del: 0 }],
    patch: 'diff --git a/src/a.js b/src/a.js\n--- a/src/a.js\n+++ b/src/a.js\n@@ -1 +1 @@\n+hello\ndiff --git a/src/b.js b/src/b.js\n--- /dev/null\n+++ b/src/b.js\n@@ -0,0 +1 @@\n+world\n',
  };
  const chgNarrow = h.changesTab();
  assert.match(chgNarrow, /cm-vfiles-narrow/);
  // 窄屏照旧一律先收起：卡头在、diff 不画
  assert.match(chgNarrow, /data-cm="vfold" data-v="src\/a\.js" aria-expanded="false"/);
  assert.match(chgNarrow, /data-cm="vfold" data-v="src\/b\.js" aria-expanded="false"/);
  assert.doesNotMatch(chgNarrow, /cm-vf-body/);
  h.CM.vfold[h.CM.id]['src/a.js'] = true;
  assert.match(h.changesTab(), /cm-vf-rev[^>]*data-cm="revert-file"[^>]*data-v="src\/a\.js"/);
  delete h.CM.vfold[h.CM.id]['src/a.js'];

  h.CM.narrowSide = true;
  h.paintPanels();
  assert.equal(sideEl.hidden, false);
  h.ctx.lpCode.narrowBack();
  assert.equal(cm.dataset.narrowView, 'list');
  assert.equal(listEl.hidden, false);
  assert.equal(actEl.hidden, true);
  assert.equal(sideEl.hidden, true);
  assert.equal(h.store.get('lp.codeAct'), '1', 'narrowBack 不应清掉宽屏 lp.codeAct 偏好');
  assert.equal(h.store.get('lp.codeSide'), '1', 'narrowBack 不应清掉宽屏 lp.codeSide 偏好');

  // 7) 电脑宽屏结构完全不变：宽屏偏好恢复、无列表屏、顶栏双按钮、运行中步骤展开、改动原结构、批准卡（含 phoneBlock）、行菜单、输入栏不变
  narrow = false;
  h.CM.sess.running = true;
  h.CM.sess.pendingApproval = { aid: 'ap-pc2', title: '删目录', command: 'rm -rf /tmp/y', phoneBlock: '包含高危删除命令' };
  h.ctx.lpCode.onNarrowChange(false);
  assert.equal(cm.dataset.narrowView, '');
  assert.equal(listEl.hidden, true);
  assert.equal(actEl.hidden, false, '回到宽屏应恢复保存的 lp.codeAct');
  assert.equal(sideEl.hidden, false, '回到宽屏应恢复保存的 lp.codeSide');
  assert.doesNotMatch(top.innerHTML, /narrow-back/);
  assert.match(top.innerHTML, /data-cm="act"/);
  assert.match(top.innerHTML, /data-cm="side-toggle"/);
  // 批准卡（含 phoneBlock）电脑宽屏照常有批准与本会话都允许
  const widePcCard = h.pendingHtml(h.CM.sess);
  assert.match(widePcCard, /data-v="allow">批准</);
  assert.match(widePcCard, /data-v="allow_session"[^>]*>本会话都允许</);
  assert.doesNotMatch(widePcCard, /到电脑上处理：/);
  // 行菜单照常含重命名 / 置顶 / 删除
  assert.match(h.sideHtml(), /data-cm="row-menu"/);
  const rowm = h.add('cm-rowm', { offsetWidth: 180, offsetHeight: 160 });
  h.rowMenu(s1, 20, 20);
  assert.match(rowm.innerHTML, /data-cm="row-rename"/);
  assert.match(rowm.innerHTML, /data-cm="row-pin"/);
  assert.match(rowm.innerHTML, /data-cm="row-del"/);
  // 输入栏照常：+ 按钮可见且包含添加文件/斜杠命令/插件，发送键可见
  h.paintComposer();
  assert.equal(attBtn.hidden, false);
  assert.equal(sendBtn.hidden, false);
  const pop = h.add('cm-pop', { offsetWidth: 220, offsetHeight: 160 });
  h.plusMenu(attBtn);
  assert.match(pop.innerHTML, /添加文件或照片/);
  assert.match(pop.innerHTML, /斜杠命令/);
  assert.match(pop.innerHTML, /插件/);
  // 运行中步骤默认展开、改动视图原结构
  h.CM.sess.pendingApproval = null;
  assert.match(h.streamHtml(h.CM.sess), /<details class="cm-run" data-k="run-1" open>/);
  h.CM.sess.running = false;
  const chgWide = h.changesTab();
  assert.doesNotMatch(chgWide, /cm-vfiles-narrow/);
  assert.match(chgWide, /class="cm-vfiles"/);
  // 宽屏按规则：改的小文件展开、新文件收起；撤销是卡头上的小图标
  assert.match(chgWide, /data-cm="vfold" data-v="src\/a\.js" aria-expanded="true"/);
  assert.match(chgWide, /data-cm="vfold" data-v="src\/b\.js" aria-expanded="false"/);
});

test('M2 G 权限服从 LoopPhone.can、phoneBlock 仅手机生效、+ 仅滤掉添加文件、模式锁定与新建即 set、点灰掉更宽模式真发 set', async () => {
  const denied = new Set([
    'POST /flow/code/attach',
    'POST /flow/code/side-chat',
    'GET /flow/code/files',
    'GET /flow/code/file',
    'POST /flow/code/session#fork',
    'POST /flow/code/session#bring-back',
    'POST /flow/code/session#delete',
    'POST /flow/code/session#add-dir',
    'POST /flow/code/session#terminal',
    'POST /flow/code/session#terminal-import',
    'POST /flow/code/revert#edit-restart',
    'POST /api/practice-folder',
    'POST /api/local-node',
  ]);
  const sentBodies = [];
  let failSend = false;
  const h = code((k, body) => {
    if (body) {
      sentBodies.push(body);
      if (body.action === 'send' && failSend) return Promise.reject(Object.assign(new Error('连接断开了'), { status: 502 }));
      if (body.action === 'create') return detail(s2, { permMode: 'ask', cwd: body.cwd });
      if (body.action === 'set' && body.permMode === 'auto') {
        return Promise.reject(Object.assign(new Error('这一步要到电脑上做'), { code: 'pc_only', status: 403 }));
      }
      if (body.action === 'set') return detail(body.id, { permMode: body.permMode, upd: Date.now() });
      if (body.action === 'send') return { id: body.id || s1 };
    }
    if (k === 'caps') return { executors: [{ id: 'codex', available: true }] };
    if (k === 'envs') return envs;
    if (k.startsWith('session?')) return detail(k.includes(s2) ? s2 : s1, { permMode: 'plan' });
  }, {
    LoopPhone: {
      can(m, p, a) {
        return !denied.has(`${m} ${p}${a ? '#' + a : ''}`);
      },
    },
  });
  h.ctx.document.documentElement.dataset.phone = '1';

  const attBtn = h.add('cm-attach-btn', { getBoundingClientRect: () => ({ left: 10, top: 400, bottom: 440, right: 54, width: 44 }) });
  const pop = h.add('cm-pop', { offsetWidth: 220, offsetHeight: 160 });
  h.add('cm', { querySelector: (sel) => (sel === '[data-cm="attach"]' ? attBtn : null) });
  const t = editor(h, s1, '你好');
  const s = h.CM.sess;
  Object.assign(s, {
    cwd: '/work/demo',
    permMode: 'ask',
    canRevert: true,
    isGit: true,
    terminal: true,
    forkOf: { id: s2, title: '原会话', turn: 1, copy: true },
    msgs: [
      { n: 1, role: 'user', turnN: 1, text: '改一下' },
      { n: 2, role: 'assistant', turnN: 1, text: '改好了' },
    ],
    turns: [{
      n: 1,
      userMsgN: 1,
      fork: 'exact',
      forkCopy: true,
      changedFiles: [{ path: 'src/a.js', st: 'M', add: 2, del: 0 }],
      plan: { status: 'ready', text: '1. 改 a.js' },
    }],
    pendingPlan: { turnN: 1, status: 'ready', text: '1. 改 a.js' },
    pendingApproval: { aid: 'ap-risk', title: '执行 rm -rf', command: 'rm -rf /tmp/x', phoneBlock: '包含高危删除命令' },
  });

  // 1) 手机上保留「+」按钮，只滤掉「添加文件或照片」，保留斜杠命令 / 插件；粘贴文件被拦住；canAttach 按 pCan 判断
  h.paintComposer();
  assert.equal(attBtn.hidden, false, '手机上不应隐藏整个 + 按钮');
  h.plusMenu(attBtn);
  assert.doesNotMatch(pop.innerHTML, /添加文件或照片/, 'attach 被禁时 + 菜单应滤掉添加文件');
  assert.match(pop.innerHTML, /斜杠命令/, '+ 菜单应保留斜杠命令');
  assert.match(pop.innerHTML, /插件/, '+ 菜单在 tools 允许时应保留插件');
  // pCan 放行 attach 时，即使在手机模式下也应恢复添加文件项（不靠 !inPhone 硬拦）
  denied.delete('POST /flow/code/attach');
  h.plusMenu(attBtn);
  assert.match(pop.innerHTML, /添加文件或照片/, 'canAttach 应服从 pCan 而非 !inPhone 硬拦');
  denied.add('POST /flow/code/attach');
  let prevented = false;
  h.events.paste.forEach((fn) => fn({ target: { id: 'cm-input' }, clipboardData: { files: [{ name: 'a.png', type: 'image/png' }] }, preventDefault() { prevented = true; } }));
  assert.equal(prevented, true);
  assert.ok(h.notices.some(([msg]) => /这一步要到电脑上做/.test(msg)));

  // 2) 只能电脑的按钮（fork / edit / side-ask / terminal / bring-back）均不出；允许的 rewind / revert-file 照常出
  const stream = h.streamHtml(s);
  assert.doesNotMatch(stream, /data-cm="fork"|data-cm="edit"|data-cm="side-ask"|data-cm="term"|data-cm="fork-back"/);
  assert.match(stream, /data-cm="rewind"/);
  assert.match(stream, /data-cm="revert-file"/);
  assert.match(stream, /data-cm="plan-go"/);

  // 3) 手机下带 phoneBlock 的权限卡：不出「批准」「本会话都允许」，只显示「到电脑上处理：<原因>」+「拒绝」，decide 拒发 allow
  const card = h.pendingHtml(s);
  assert.match(card, /到电脑上处理：包含高危删除命令/);
  assert.match(card, /data-v="reject">拒绝</);
  assert.doesNotMatch(card, /data-v="allow"|data-v="allow_session"/);
  assert.doesNotMatch(card.replace(/<[^>]+>/g, ' '), /phoneBlock|\btier\b|\brelay\b|local-pc/i);
  sentBodies.length = 0;
  await h.decide({ dataset: { id: s1, request: 'ap-risk', version: String(h.CM.version) } }, 'approve', { decision: 'allow' });
  assert.equal(sentBodies.length, 0, '手机端 decide 不得发出 phoneBlock 卡的 allow');

  // 4) can() 对 approve / plan-execute / revert-file / send 返回否时对应按钮不出，且窄屏 CSS 保证 [hidden] 胜过 .lp-send{display:grid}
  denied.add('POST /flow/code/session#approve');
  denied.add('POST /flow/code/session#plan-execute');
  denied.add('POST /flow/code/revert#revert-file');
  denied.add('POST /flow/code/session#send');
  denied.add('POST /flow/code/session#plan-revise');
  const cardDenied = h.pendingHtml(s);
  assert.match(cardDenied, /这一步要到电脑上做/);
  assert.doesNotMatch(cardDenied, /data-cm="approve"/);
  assert.doesNotMatch(h.streamHtml(s), /data-cm="plan-go"|data-cm="revert-file"/);
  h.paintComposer();
  const sendEl = h.elements.get('cm-send');
  assert.equal(sendEl.hidden, true);
  assert.equal(t.disabled, true);
  const phoneCss = source('loop/loop-phone.css');
  assert.match(phoneCss, /html\.lp-narrow\s+\[hidden\]\s*\{[^}]*display:\s*none\s*!important;/, '窄屏必须用 [hidden]{display:none !important} 压过 .lp-send{display:grid} 才能真正隐藏 #cm-send');

  // 5) 点灰掉的更宽模式项（data-perm-wider="1"）真发 set 给电脑，电脑拒后提示「这一步要到电脑上做」并回退为电脑当前模式
  denied.delete('POST /flow/code/session#send');
  denied.delete('POST /flow/code/session#plan-revise');
  s.pendingPlan = null;
  h.CM.perm = 'ask';
  const pkm = h.add('cm-pkm', { offsetWidth: 260, offsetHeight: 200, scrollHeight: 200 });
  h.add('cm-pk-env');
  h.add('cm-pk-model');
  const permClasses = new Set();
  const permBtn = h.add('cm-pk-perm', {
    dataset: { v: 'perm' },
    title: '权限',
    classList: { toggle: (k, on) => (on ? permClasses.add(k) : permClasses.delete(k)), contains: (k) => permClasses.has(k) },
    getBoundingClientRect: () => ({ left: 10, top: 200, bottom: 230, width: 100 }),
  });
  h.CM.menu = 'perm';
  h.CM.anchor = permBtn;
  h.renderMenu(false);
  assert.match(pkm.innerHTML, /data-v="auto"[^>]*data-perm-wider="1"/);
  assert.match(pkm.innerHTML, /data-v="auto-edit"[^>]*data-perm-wider="1"/);
  assert.doesNotMatch(pkm.innerHTML, /data-v="plan"[^>]*data-perm-wider="1"/);
  sentBodies.length = 0;
  h.notices.length = 0;
  const widerBtn = { dataset: { cm: 'perm', v: 'auto', permWider: '1' }, getAttribute: () => null, closest: (sel) => (sel === '[data-cm]' ? widerBtn : null) };
  h.events.click.forEach((fn) => fn({ target: widerBtn, stopPropagation() {} }));
  await pause();
  assert.deepEqual(JSON.parse(JSON.stringify(sentBodies)), [{ action: 'set', id: s1, permMode: 'auto' }], '点灰掉的更宽模式项应真实发出 set 请求给电脑');
  assert.ok(h.notices.some(([msg]) => msg === '这一步要到电脑上做'), 'pc_only 拒绝应统一提示「这一步要到电脑上做」');
  assert.equal(h.CM.perm, 'ask', '电脑拒绝后显示的模式应回到电脑实际生效的 ask');

  // 6) 手机运行中锁住权限选择器并提示「这一轮结束再换」，不会悄悄修改或丢弃
  s.running = true;
  h.paintPicks();
  assert.equal(permClasses.has('cm-locked'), true, '手机运行中应锁住权限选择器');
  assert.match(permBtn.title, /这一轮结束再换/);
  await h.openMenu(permBtn);
  assert.equal(h.elements.get('cm-hint').textContent, '这一轮结束再换');
  assert.equal(h.CM.menu, null);
  h.pick('perm', 'plan');
  assert.equal(h.CM.perm, 'ask', '运行中切换权限不能悄悄改变界面显示的模式');
  s.running = false;

  // 7) 手机已有会话 send 不携带 permMode 和 images
  sentBodies.length = 0;
  t.disabled = false;
  t.value = '继续处理';
  await h.send();
  assert.equal(sentBodies.length, 1);
  assert.equal(sentBodies[0].action, 'send');
  assert.equal('permMode' in sentBodies[0], false, '手机模式 send 不带 permMode');
  assert.equal('images' in sentBodies[0], false, '手机模式 send 不带 images');

  // 8) 手机新建会话选「计划」：create 后立刻 set({ permMode: 'plan' }) 再 send，不会悄悄按 ask 跑
  sentBodies.length = 0;
  h.CM.id = '';
  h.CM.sess = null;
  h.CM.env = 'local';
  h.CM.dir = '/work/demo';
  h.CM.perm = 'plan';
  h.CM.caps = { executors: [{ id: 'codex', available: true }] };
  h.CM.capsEnv = 'local';
  h.CM.capsAt = Date.now();
  h.CM.envs = envs;
  h.syncDraft();
  t.disabled = false;
  t.value = '先给我出个方案';
  await h.send();
  assert.deepEqual(sentBodies.map((b) => b.action), ['create', 'set', 'send'], '手机新建选计划应先 create 再 set 再 send');
  assert.equal(sentBodies[1].id, s2);
  assert.equal(sentBodies[1].permMode, 'plan');
  assert.equal(sentBodies[2].id, s2);
  assert.equal('permMode' in sentBodies[2], false);

  // 9) 手机新建会话选更宽模式被电脑拒绝：不发 send，保留草稿并切回电脑实际生效的 ask
  sentBodies.length = 0;
  h.notices.length = 0;
  h.CM.id = '';
  h.CM.sess = null;
  h.CM.perm = 'auto';
  h.syncDraft();
  t.value = '直接帮我改';
  await h.send();
  assert.deepEqual(sentBodies.map((b) => b.action), ['create', 'set'], 'set 被拒时不应继续 send');
  assert.equal(h.CM.id, s2);
  assert.equal(h.CM.perm, 'ask', '显示的模式应回到电脑实际生效的 ask');
  assert.equal(t.value, '直接帮我改', '草稿应完整保留');
  assert.ok(h.notices.some(([msg]) => msg === '这一步要到电脑上做'));

  // 9b) 手机新建会话后第一句发送失败（断线 / 超时）：切到已建好的会话、草稿跟过去，重试不再 create
  sentBodies.length = 0;
  h.CM.id = '';
  h.CM.sess = null;
  h.CM.perm = 'ask';
  h.syncDraft();
  t.value = '断线这句';
  failSend = true;
  await h.send();
  assert.deepEqual(sentBodies.map((b) => b.action), ['create', 'send']);
  assert.equal(h.CM.id, s2, '发送失败后应切到已建好的会话');
  assert.equal(t.value, '断线这句', '草稿应跟到已建好的会话');
  failSend = false;
  sentBodies.length = 0;
  if (!h.CM.sess) await h.loadSess();
  await h.send();
  assert.deepEqual(sentBodies.map((b) => b.action), ['send'], '重试只往已建好的会话发，不再建空会话');
  assert.equal(sentBodies[0].id, s2);

  // 10) loop-composer.js 在手机 Code 模式 @ 引用只列会话里出现过的文件，不调 /flow/project-files
  const reqs = [];
  const ch = fixture({
    LPT: { mode: 'code', ctx: () => ({ cwd: '/work/demo' }) },
    lpPhone: { inPhone: () => true, can: (m, p) => p !== '/flow/project-files' },
    lpCode: {
      cmds: () => ({ name: 'Codex', acts: [], cli: [], term: [], cliWhy: '' }),
      sessionFiles: () => h.ux.codeSessionFiles(s),
      composerKey: () => ['k'],
    },
    vps: async (url) => { reqs.push(url); return { files: [{ path: 'secret/pc-only.txt' }] }; },
  });
  const box = ch.add('comp-box', { insertAdjacentHTML: (_pos, html) => { ch.add('lp-cm', { innerHTML: html }); } });
  const inp = ch.add('cm-input', { value: '@', selectionStart: 1, selectionEnd: 1, closest: (sel) => (sel === '.lp-composer' ? box : null) });
  box.contains = (el) => el === ch.elements.get('lp-cm');
  ch.load('composer');
  ch.events.input.forEach((fn) => fn({ target: inp }));
  assert.equal(reqs.length, 0, '手机 Code 模式 @ 不应请求 /flow/project-files');
  const cmHtml = ch.elements.get('lp-cm').innerHTML;
  assert.match(cmHtml, /a\.js/, '应列出当前会话里出现过的文件');
  assert.doesNotMatch(cmHtml, /pc-only\.txt/);
});

test('K 单（Code 预览）：W2 视口切换、同宽度点按钮与 resize 一致、自适应档保留 10px 内边距与圆角、关闭/切文件/重建断开 ResizeObserver、无试运行开关', async () => {
  const roList = [], moList = [];
  function makeNode(tag, doc) {
    let htmlVal = '';
    const attrs = new Map(), listeners = new Map(), classes = new Set();
    const node = {
      tagName: String(tag).toUpperCase(), id: '', className: '', textContent: '', value: '',
      hidden: false, title: '', type: '', srcdoc: '', scrollTop: 0, scrollLeft: 0,
      clientWidth: 620, clientHeight: 500, isConnected: true,
      dataset: {}, style: {}, children: [], parentNode: null,
      get innerHTML() { return htmlVal; },
      set innerHTML(v) { htmlVal = String(v || ''); node.children = []; },
      classList: {
        add(...cs) { cs.forEach((c) => classes.add(c)); },
        remove(...cs) { cs.forEach((c) => classes.delete(c)); },
        toggle(c, on) { const v = on === undefined ? !classes.has(c) : Boolean(on); if (v) classes.add(c); else classes.delete(c); return v; },
        contains: (c) => classes.has(c),
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      removeAttribute(k) { attrs.delete(k); },
      addEventListener(ev, fn) { if (!listeners.has(ev)) listeners.set(ev, []); listeners.get(ev).push(fn); },
      dispatch(ev, payload = {}) { for (const fn of (listeners.get(ev) || []).slice()) fn({ target: node, preventDefault() {}, stopPropagation() {}, ...payload }); },
      append(...kids) {
        for (const k of kids) {
          if (typeof k === 'string') node.children.push({ textContent: k, className: '', dataset: {}, children: [] });
          else if (k) { k.parentNode = node; node.children.push(k); }
        }
      },
      replaceChildren(...kids) { node.children = []; node.append(...kids); },
      focus() { doc.activeElement = node; },
      closest: () => null,
    };
    return node;
  }
  const allOf = (root, pred, out = []) => {
    if (!root) return out;
    if (pred(root)) out.push(root);
    for (const c of root.children || []) allOf(c, pred, out);
    return out;
  };

  // CSS 回归：Code 页自适应档保留原 10px 内边距与 .cm-pvframe 的圆角/最小高度，W4 样式仅用现有配色变量且无光晕/毛玻璃/弹跳
  const css = source('loop/loop.css');
  assert.match(css, /\.cm-pv\s+\.lp-pvstage\[data-vp="auto"\]\s*\{[^}]*padding:\s*10px/);
  const autoFrameRule = css.match(/\.lp-pvstage\[data-vp="auto"\]\s+\.lp-pv-iframe\s*\{([^}]*)\}/);
  assert.ok(autoFrameRule, '应有自适应档 iframe 规则');
  assert.doesNotMatch(autoFrameRule[1], /border-radius:\s*0/, '自适应档不得抹掉 .cm-pvframe 原有的 6px 圆角');
  assert.doesNotMatch(autoFrameRule[1], /min-height:\s*320px/, '自适应档不得覆盖 .cm-pvframe 原有的 360px 最小高度');
  const w4Css = css.slice(css.indexOf('/* ---- 回环 W4 重做 O 单'));
  assert.match(w4Css, /\.lp-pvsw\b/);
  assert.match(w4Css, /\.lp-pvconfirm\b/);
  assert.match(w4Css, /\.lp-pvstat\b/);
  assert.match(w4Css, /\.lp-pverr\b/);
  assert.match(w4Css, /html\.lp-narrow\s+\.lp-pvtools,\s*html\.lp-narrow\s+\.lp-pvconfirm,\s*html\.lp-narrow\s+\.lp-pverr/);
  assert.doesNotMatch(w4Css, /box-shadow|backdrop-filter|keyframes|bounce/i, 'W4 样式不得加投影、毛玻璃或果冻弹跳');

  let curResp = { path: 'index.html', kind: 'text', sha256: 'c1', text: '<h1>Code v1</h1><script>1</script>' };
  const h = code((k) => {
    if (k.startsWith('file?')) return curResp;
  }, {
    ResizeObserver: class {
      constructor(cb) { this.cb = cb; this.targets = []; roList.push(this); }
      observe(el) { this.targets.push(el); }
      disconnect() { this.disconnected = true; }
      fire(width, height) {
        if (this.disconnected) return;
        for (const el of this.targets) { el.clientWidth = width; el.clientHeight = height; }
        this.cb([{ contentRect: { width: Math.max(0, width - 32), height: Math.max(0, height - 32) } }]);
      }
    },
    MutationObserver: class {
      constructor(cb) { this.cb = cb; this.targets = []; moList.push(this); }
      observe(el) { this.targets.push(el); }
      disconnect() { this.disconnected = true; }
      fire() { if (!this.disconnected) this.cb([]); }
    },
  });
  h.ctx.document.createElement = (tag) => makeNode(tag, h.ctx.document);
  const side = makeNode('aside', h.ctx.document); side.id = 'cm-side'; side.hidden = false;
  const box = makeNode('div', h.ctx.document); box.id = 'cm-pv'; box.dataset = { path: 'index.html' };
  h.elements.set('cm-side', side);
  h.elements.set('cm-pv', box);
  h.CM.id = s1; h.CM.sess = detail(s1); h.CM.tab = 'files';
  h.CM.files.path = 'index.html'; h.CM.files.file = curResp; h.CM.files.sha = 'c1';

  // 初次渲染：默认自适应 + 静态 sandbox=""，无试运行脚本开关，不加多余 .lp-pvhint
  h.mountFile();
  let frame = allOf(box, (n) => n.tagName === 'IFRAME')[0];
  assert.equal(frame.getAttribute('sandbox'), '');
  assert.equal(frame.srcdoc, curResp.text);
  assert.match(frame.className, /\bcm-pvframe\b/);
  assert.equal(allOf(box, (n) => n.className === 'lp-pvhint').length, 0, 'Code 页自适应档不插多余提示行');
  assert.equal(allOf(box, (n) => n.dataset.pv === 'script').length, 0);
  assert.equal(allOf(box, (n) => n.className === 'lp-pvconfirm').length, 0);

  // 同一宽度（700x500）下点「桌面 1280」与触发 ResizeObserver 得到的宽度、缩放比完全一样
  const vpBtns = allOf(box, (n) => n.tagName === 'BUTTON' && n.dataset.vp);
  assert.deepEqual(vpBtns.map((b) => b.textContent), ['自适应', '手机 375', '桌面 1280']);
  const stage = allOf(box, (n) => n.className === 'lp-pvstage')[0];
  const screen = allOf(box, (n) => n.className === 'lp-pvscreen')[0];
  const zoom = allOf(box, (n) => n.className.includes('lp-pvzoom'))[0];
  stage.clientWidth = 700;
  stage.clientHeight = 500;
  vpBtns[2].dispatch('click');
  assert.equal(screen.style.width, '668px');
  assert.equal(zoom.textContent, '52%');
  const clickTransform = frame.style.transform;
  roList.at(-1).fire(700, 500);
  assert.equal(screen.style.width, '668px');
  assert.equal(zoom.textContent, '52%');
  assert.equal(frame.style.transform, clickTransform);

  // 拖宽右栏后用 ResizeObserver 重算缩放比
  roList.at(-1).fire(1000, 600);
  assert.equal(screen.style.width, '968px');
  assert.equal(zoom.textContent, '76%');

  // 2 秒热刷新（readFile 拿到新版本）：保持静态 sandbox=""、保留视口与滚动位置，不泄露 ResizeObserver
  stage.scrollTop = 95;
  const roCountBeforeRefresh = roList.length;
  curResp = { path: 'index.html', kind: 'text', sha256: 'c2', text: '<h1>Code v2</h1><script>2</script>' };
  await h.readFile(false);
  const refreshedFrame = allOf(box, (n) => n.tagName === 'IFRAME')[0];
  assert.equal(refreshedFrame.getAttribute('sandbox'), '');
  assert.equal(refreshedFrame.srcdoc, curResp.text);
  assert.equal(h.cmPvHtml.state().viewport, 'desktop');
  assert.equal(stage.scrollTop, 95);
  assert.equal(roList.length, roCountBeforeRefresh);

  // 收起侧面板再打开：隐藏期间保留状态和节点（不报错、不出现 0% 或 NaN），再显示后档位/宽度/缩放比与隐藏前相同、按钮可点、拖宽能重算
  const roBeforeHide = roList.at(-1);
  const moBeforeHide = moList.at(-1);
  assert.equal(Boolean(roBeforeHide.disconnected), false);
  assert.equal(box.classList.contains('lp-pvhost'), true);
  const widthBeforeHide = screen.style.width;
  const zoomBeforeHide = zoom.textContent;
  const transformBeforeHide = refreshedFrame.style.transform;
  assert.equal(widthBeforeHide, '968px');
  assert.equal(zoomBeforeHide, '76%');

  side.hidden = true;
  moBeforeHide.fire();
  roBeforeHide.fire(0, 0);
  assert.equal(Boolean(roBeforeHide.disconnected), false, '仅隐藏侧面板时不应 stop / 断开 ResizeObserver');
  assert.equal(box.classList.contains('lp-pvhost'), true, '仅隐藏侧面板时应保留 lp-pvhost');
  assert.equal(h.cmPvHtml.state().viewport, 'desktop');
  assert.doesNotMatch(zoom.textContent, /^0%$|NaN/i, '隐藏期间不能显示 0% 或 NaN');
  assert.ok(Number.isFinite(h.cmPvHtml.state().layout.pct) && h.cmPvHtml.state().layout.pct > 0);
  assert.doesNotMatch(screen.style.width, /^0px$|NaN/i);

  side.hidden = false;
  stage.clientWidth = 1000;
  stage.clientHeight = 600;
  moBeforeHide.fire();
  assert.equal(box.classList.contains('lp-pvhost'), true);
  assert.equal(h.cmPvHtml.state().viewport, 'desktop');
  assert.equal(vpBtns[2].getAttribute('aria-pressed'), 'true');
  assert.equal(screen.style.width, widthBeforeHide);
  assert.equal(zoom.textContent, zoomBeforeHide);
  assert.equal(refreshedFrame.style.transform, transformBeforeHide);
  // 再显示后按钮仍可点
  vpBtns[1].dispatch('click');
  assert.equal(h.cmPvHtml.state().viewport, 'mobile');
  assert.equal(screen.style.width, '375px');
  vpBtns[2].dispatch('click');
  assert.equal(h.cmPvHtml.state().viewport, 'desktop');
  assert.equal(screen.style.width, '968px');
  assert.equal(zoom.textContent, '76%');
  // 再显示后拖宽仍能重算
  roBeforeHide.fire(800, 500);
  assert.equal(screen.style.width, '768px');
  assert.equal(zoom.textContent, '60%');
  // 隐藏期间宽度变化，重新显示时立即按新宽度重算
  side.hidden = true;
  moBeforeHide.fire();
  roBeforeHide.fire(0, 0);
  assert.doesNotMatch(zoom.textContent, /^0%$|NaN/i);
  side.hidden = false;
  stage.clientWidth = 900;
  stage.clientHeight = 500;
  moBeforeHide.fire();
  assert.equal(screen.style.width, '868px');
  assert.equal(zoom.textContent, '68%');

  // 预览容器真正被移出 DOM（例如切换侧栏页签或清空侧栏）：断开 ResizeObserver 并清理状态
  box.isConnected = false;
  moBeforeHide.fire();
  assert.equal(roBeforeHide.disconnected, true, '预览容器移出 DOM 后应断开 ResizeObserver');
  assert.equal(h.cmPvHtml.state(), null);
  box.isConnected = true;

  // 切到同会话的另一个 HTML 文件：视口保留桌面 1280，再切文件时旧 ResizeObserver 断开
  h.CM.files.path = 'page2.html'; h.CM.files.file = { path: 'page2.html', kind: 'text', sha256: 'p2', text: '<p>2</p>' };
  box.dataset.at = '';
  h.mountFile();
  assert.equal(h.cmPvHtml.state().viewport, 'desktop');
  const roPage2 = roList.at(-1);

  // 切换会话：旧 ResizeObserver 断开，新会话视口回到自适应
  h.changeSession(s2);
  h.CM.sess = detail(s2);
  h.CM.files.path = 'page2.html'; h.CM.files.file = { path: 'page2.html', kind: 'text', sha256: 'p2', text: '<p>2</p>' };
  box.dataset.at = '';
  h.mountFile();
  assert.equal(roPage2.disconnected, true, '切换会话重建预览时旧 ResizeObserver 应断开');
  assert.equal(h.cmPvHtml.state().viewport, 'auto');
  const roSess2 = roList.at(-1);

  // SVG 文件不出视口切换，保持静态 sandbox=""，并断开 ResizeObserver
  h.CM.files.path = 'icon.svg'; h.CM.files.file = { path: 'icon.svg', kind: 'text', sha256: 's1', text: '<svg/>' };
  box.dataset.at = '';
  h.mountFile();
  assert.equal(roSess2.disconnected, true, '切到非 HTML 文件时 ResizeObserver 应断开');
  assert.equal(h.cmPvHtml.state(), null);
  assert.equal(allOf(box, (n) => n.className === 'lp-pvtools').length, 0);
  assert.equal(allOf(box, (n) => n.tagName === 'IFRAME')[0].getAttribute('sandbox'), '');

  // 手机环境（LoopPhone / lp-narrow）：不出视口切换，保持静态 sandbox=""
  h.ctx.LoopPhone = { can: () => true };
  h.CM.files.path = 'mobile.html'; h.CM.files.file = { path: 'mobile.html', kind: 'text', sha256: 'm1', text: '<p>m</p>' };
  box.dataset.at = '';
  h.mountFile();
  assert.equal(allOf(box, (n) => n.className === 'lp-pvtools').length, 0);
  assert.equal(allOf(box, (n) => n.tagName === 'IFRAME')[0].getAttribute('sandbox'), '');
  // 没有任何视口键写入存储
  assert.equal([...h.store.keys()].some((k) => /vp|viewport|script|preview/i.test(k)), false);
});

test('O 单（Code 预览）：试运行脚本开关条件、就地确认、开票挂载、视口切换不重建、2 秒热刷新、重新加载、停止与收起/切文件/切会话/切源码回到关、报错和非法地址', async () => {
  const mkTicket = (ch) => ch.repeat(64);
  const roList = [], moList = [], ticketCalls = [], mountSnapshots = [];
  function makeNode(tag, doc) {
    let htmlVal = '';
    const attrs = new Map(), listeners = new Map(), classes = new Set();
    const node = {
      tagName: String(tag).toUpperCase(), id: '', className: '', textContent: '', value: '',
      hidden: false, title: '', type: '', srcdoc: '', scrollTop: 0, scrollLeft: 0,
      clientWidth: 620, clientHeight: 500, isConnected: true,
      dataset: {}, style: {}, children: [], parentNode: null,
      get innerHTML() { return htmlVal; },
      set innerHTML(v) { htmlVal = String(v || ''); node.children = []; },
      classList: {
        add(...cs) { cs.forEach((c) => classes.add(c)); },
        remove(...cs) { cs.forEach((c) => classes.delete(c)); },
        toggle(c, on) { const v = on === undefined ? !classes.has(c) : Boolean(on); if (v) classes.add(c); else classes.delete(c); return v; },
        contains: (c) => classes.has(c),
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      removeAttribute(k) { attrs.delete(k); },
      addEventListener(ev, fn) { if (!listeners.has(ev)) listeners.set(ev, []); listeners.get(ev).push(fn); },
      dispatch(ev, payload = {}) { for (const fn of (listeners.get(ev) || []).slice()) fn({ target: node, preventDefault() {}, stopPropagation() {}, ...payload }); },
      append(...kids) {
        for (const k of kids) {
          if (k && k.tagName === 'IFRAME') {
            mountSnapshots.push({
              sandbox: k.getAttribute('sandbox'),
              referrerpolicy: k.getAttribute('referrerpolicy'),
              src: k.getAttribute('src'),
              srcdoc: k.srcdoc,
            });
          }
          if (typeof k === 'string') node.children.push({ textContent: k, className: '', dataset: {}, children: [] });
          else if (k) { k.parentNode = node; node.children.push(k); }
        }
      },
      replaceChildren(...kids) { node.children = []; node.append(...kids); },
      focus() { doc.activeElement = node; },
      closest: () => null,
    };
    return node;
  }
  const allOf = (root, pred, out = []) => {
    if (!root) return out;
    if (pred(root)) out.push(root);
    for (const c of root.children || []) allOf(c, pred, out);
    return out;
  };
  const visibleText = (root) => {
    if (!root || root.hidden) return '';
    if (!root.children || !root.children.length) return root.textContent || '';
    return (root.textContent || '') + root.children.map(visibleText).join(' ');
  };
  const findPv = (root, name) => allOf(root, (n) => n.dataset && n.dataset.pv === name)[0];

  let curResp = { path: 'index.html', kind: 'text', sha256: 'c1', text: '<h1>Code v1</h1><script>1</script>' };
  let nextTicket = () => ({ ticket: mkTicket('a'), url: '/preview-run/' + mkTicket('a'), path: 'index.html', sha256: 'c1', expiresIn: 300000 });
  const h = code((k) => {
    if (k.startsWith('file?')) return curResp;
  }, {
    api: async (url, opts) => {
      ticketCalls.push({ url, opts: JSON.parse(JSON.stringify(opts)) });
      return nextTicket(url, opts);
    },
    ask: async () => { throw new Error('不得弹出系统对话框'); },
    ResizeObserver: class {
      constructor(cb) { this.cb = cb; this.targets = []; roList.push(this); }
      observe(el) { this.targets.push(el); }
      disconnect() { this.disconnected = true; }
      fire(width, height) {
        if (this.disconnected) return;
        for (const el of this.targets) { el.clientWidth = width; el.clientHeight = height; }
        this.cb([{ contentRect: { width: Math.max(0, width - 32), height: Math.max(0, height - 32) } }]);
      }
    },
    MutationObserver: class {
      constructor(cb) { this.cb = cb; this.targets = []; moList.push(this); }
      observe(el) { this.targets.push(el); }
      disconnect() { this.disconnected = true; }
      fire() { if (!this.disconnected) this.cb([]); }
    },
  });
  h.ctx.document.createElement = (tag) => makeNode(tag, h.ctx.document);
  const side = makeNode('aside', h.ctx.document); side.id = 'cm-side'; side.hidden = false;
  const box = makeNode('div', h.ctx.document); box.id = 'cm-pv'; box.dataset = { path: 'index.html' };
  h.elements.set('cm-side', side);
  h.elements.set('cm-pv', box);
  h.CM.id = s1; h.CM.sess = detail(s1); h.CM.tab = 'files';
  h.CM.files.path = 'index.html'; h.CM.files.file = curResp; h.CM.files.sha = 'c1';

  // 1) 无 vpscWin / runPreview !== 1 / 窄屏 / LoopPhone / 非 HTML（SVG）：不出开关、不调开票接口
  for (const badWin of [undefined, { v: 1 }, { v: 2, runPreview: 0 }, { v: 2, runPreview: true }, { v: 2, runPreview: '1' }]) {
    if (badWin === undefined) delete h.ctx.vpscWin; else h.ctx.vpscWin = badWin;
    box.dataset.at = '';
    h.mountFile();
    assert.equal(findPv(box, 'script'), undefined);
  }
  h.ctx.vpscWin = { v: 2, runPreview: 1 };
  h.ctx.document.documentElement.classList.contains = (c) => c === 'lp-narrow';
  box.dataset.at = '';
  h.mountFile();
  assert.equal(findPv(box, 'script'), undefined, '窄屏不出开关');
  h.ctx.document.documentElement.classList.contains = () => false;
  h.ctx.LoopPhone = { can: () => true };
  box.dataset.at = '';
  h.mountFile();
  assert.equal(findPv(box, 'script'), undefined, 'LoopPhone 不出开关');
  delete h.ctx.LoopPhone;
  h.CM.files.path = 'icon.svg'; h.CM.files.file = { path: 'icon.svg', kind: 'text', sha256: 's1', text: '<svg/>' };
  box.dataset.at = '';
  h.mountFile();
  assert.equal(findPv(box, 'script'), undefined, 'SVG 不出开关');
  assert.equal(ticketCalls.length, 0);

  // 2) 满足条件：默认关（sandbox="" + srcdoc），Code 页关着时提示行隐藏不占高度
  h.CM.files.path = 'index.html'; h.CM.files.file = curResp; h.CM.files.sha = 'c1';
  box.dataset.at = '';
  h.mountFile();
  const swBtn = findPv(box, 'script');
  assert.ok(swBtn);
  assert.equal(swBtn.getAttribute('aria-checked'), 'false');
  const hintEl = allOf(box, (n) => n.className === 'lp-pvhint')[0];
  assert.equal(hintEl.hidden, true, 'Code 页默认关时不显示多余提示行');
  const staticFrame = allOf(box, (n) => n.tagName === 'IFRAME')[0];
  assert.equal(staticFrame.getAttribute('sandbox'), '');
  assert.equal(staticFrame.srcdoc, curResp.text);

  // 3) 点开关 → 就地说明 → 确认 → 调一次 POST /api/preview-run（kind:'code', id:s1, path:'index.html'）
  swBtn.dispatch('click');
  const confirmEl = allOf(box, (n) => n.className === 'lp-pvconfirm')[0];
  assert.equal(confirmEl.hidden, false);
  assert.match(visibleText(confirmEl), /页面里的脚本会在隔离的框里运行：读不到这台电脑上的文件和回环的数据，发不出网络请求。只对当前这个文件有效。/);
  assert.equal(ticketCalls.length, 0);
  mountSnapshots.length = 0;
  findPv(box, 'confirm').dispatch('click');
  await pause();
  assert.equal(ticketCalls.length, 1);
  assert.deepEqual(ticketCalls[0], { url: '/api/preview-run', opts: { method: 'POST', body: { kind: 'code', id: s1, path: 'index.html' } } });
  const runFrame1 = allOf(box, (n) => n.tagName === 'IFRAME')[0];
  assert.notEqual(runFrame1, staticFrame);
  assert.equal(runFrame1.getAttribute('sandbox'), 'allow-scripts');
  assert.equal(runFrame1.getAttribute('referrerpolicy'), 'no-referrer');
  assert.equal(runFrame1.getAttribute('src'), '/preview-run/' + mkTicket('a'));
  assert.equal(runFrame1.getAttribute('srcdoc'), null);
  assert.equal(runFrame1.srcdoc, '');
  assert.deepEqual(mountSnapshots.at(-1), {
    sandbox: 'allow-scripts',
    referrerpolicy: 'no-referrer',
    src: '/preview-run/' + mkTicket('a'),
    srcdoc: '',
  }, '属性必须在插进页面之前设好');
  assert.equal(h.cmPvHtml.state().running, true);
  assert.equal(hintEl.hidden, false);
  assert.equal(hintEl.textContent, '页面要是刷新了自己会变成报错页，点「重新加载」即可');
  const visRun = visibleText(box);
  assert.match(visRun, /脚本运行中 · 隔离/);
  assert.match(visRun, /重新加载/);
  assert.match(visRun, /停止/);
  assert.doesNotMatch(visRun, /sandbox|CSP|iframe|srcdoc|票据/i);
  assert.doesNotMatch(visRun, new RegExp(mkTicket('a')));

  // 4) 运行中切三档视口与 ResizeObserver 拖宽：不重新要票、不重建 iframe
  const vpBtns = allOf(box, (n) => n.tagName === 'BUTTON' && n.dataset.vp);
  const stage = allOf(box, (n) => n.className === 'lp-pvstage')[0];
  stage.clientWidth = 700; stage.clientHeight = 500;
  vpBtns[1].dispatch('click');
  assert.equal(runFrame1.style.width, '375px');
  vpBtns[2].dispatch('click');
  assert.equal(runFrame1.style.width, '1280px');
  roList.at(-1).fire(900, 600);
  assert.equal(ticketCalls.length, 1);
  assert.equal(allOf(box, (n) => n.tagName === 'IFRAME')[0], runFrame1);

  // 5) 2 秒热刷新（readFile）：内容未变（same:true 或同 sha/text）不重新要票、不动 iframe；内容变了重新要票并换新 iframe
  stage.scrollTop = 88;
  curResp = { path: 'index.html', same: true };
  await h.readFile(false);
  await pause();
  assert.equal(ticketCalls.length, 1);
  assert.equal(allOf(box, (n) => n.tagName === 'IFRAME')[0], runFrame1);

  curResp = { path: 'index.html', kind: 'text', sha256: 'c2', text: '<h1>Code v2</h1><script>2</script>' };
  nextTicket = () => ({ ticket: mkTicket('b'), url: '/preview-run/' + mkTicket('b'), path: 'index.html', sha256: 'c2', expiresIn: 300000 });
  await h.readFile(false);
  await pause();
  assert.equal(ticketCalls.length, 2, '热刷新内容变化应重新要票');
  const runFrame2 = allOf(box, (n) => n.tagName === 'IFRAME')[0];
  assert.notEqual(runFrame2, runFrame1);
  assert.equal(runFrame2.getAttribute('src'), '/preview-run/' + mkTicket('b'));
  assert.equal(h.cmPvHtml.state().viewport, 'desktop');
  assert.equal(stage.scrollTop, 88);

  // 6) 点「重新加载」：重新要票、重建 iframe
  nextTicket = () => ({ ticket: mkTicket('c'), url: '/preview-run/' + mkTicket('c'), path: 'index.html', sha256: 'c2', expiresIn: 300000 });
  findPv(box, 'reload').dispatch('click');
  await pause();
  assert.equal(ticketCalls.length, 3);
  const runFrame3 = allOf(box, (n) => n.tagName === 'IFRAME')[0];
  assert.notEqual(runFrame3, runFrame2);
  assert.equal(runFrame3.getAttribute('src'), '/preview-run/' + mkTicket('c'));

  // 7) 点「停止」：拿掉运行中 iframe，换回静态（sandbox="" + srcdoc），Code 提示行重新隐藏
  findPv(box, 'stop').dispatch('click');
  const staticAfterStop = allOf(box, (n) => n.tagName === 'IFRAME')[0];
  assert.notEqual(staticAfterStop, runFrame3);
  assert.equal(allOf(box, (n) => n === runFrame3).length, 0);
  assert.equal(staticAfterStop.getAttribute('sandbox'), '');
  assert.equal(staticAfterStop.srcdoc, curResp.text);
  assert.equal(staticAfterStop.getAttribute('src'), null);
  assert.equal(h.cmPvHtml.state().running, false);
  assert.equal(hintEl.hidden, true);

  // 8) 各种「回到关」：收起侧面板（#cm-side hidden）、切文件、切源码视图、切会话、在途开票被切走
  const turnOn = async (ch) => {
    nextTicket = () => ({ ticket: mkTicket(ch), url: '/preview-run/' + mkTicket(ch), path: h.CM.files.path, sha256: 'cx', expiresIn: 300000 });
    findPv(box, 'script').dispatch('click');
    findPv(box, 'confirm').dispatch('click');
    await pause();
    assert.equal(allOf(box, (n) => n.tagName === 'IFRAME')[0].getAttribute('sandbox'), 'allow-scripts');
  };
  // 8a) 收起侧面板（关预览）：立刻拿掉运行中 iframe 换回静态，展开后仍是关（同时保留 W2 视口）
  await turnOn('d');
  const frameBeforeHide = allOf(box, (n) => n.tagName === 'IFRAME')[0];
  side.hidden = true;
  moList.at(-1).fire();
  assert.equal(h.cmPvHtml.state().running, false);
  assert.equal(allOf(box, (n) => n === frameBeforeHide).length, 0, '收起侧面板必须立刻拿掉运行中 iframe');
  assert.equal(allOf(box, (n) => n.tagName === 'IFRAME')[0].getAttribute('sandbox'), '');
  side.hidden = false;
  stage.clientWidth = 900; stage.clientHeight = 500;
  moList.at(-1).fire();
  assert.equal(h.cmPvHtml.state().running, false, '重新展开预览后仍是关');
  assert.equal(h.cmPvHtml.state().viewport, 'desktop', 'W2 视口档位照常保留');

  // 8b) 切文件再切回原文件：回到关，不按文件记忆
  await turnOn('e');
  curResp = { path: 'page2.html', kind: 'text', sha256: 'p2', text: '<p>2</p>' };
  await h.openFile('page2.html');
  assert.equal(h.cmPvHtml.state().running, false);
  assert.equal(allOf(box, (n) => n.tagName === 'IFRAME')[0].getAttribute('sandbox'), '');
  curResp = { path: 'index.html', kind: 'text', sha256: 'c2', text: '<h1>Code v2</h1>' };
  await h.openFile('index.html');
  assert.equal(h.cmPvHtml.state().running, false, '切回原文件仍是关');
  assert.equal(allOf(box, (n) => n.tagName === 'IFRAME')[0].getAttribute('sandbox'), '');

  // 8c) 切到源码模式：回到关并拿掉运行中 iframe
  await turnOn('f');
  h.CM.files.mode['index.html'] = 'code';
  h.mountFile();
  assert.equal(h.cmPvHtml.state(), null);
  assert.equal(allOf(box, (n) => n.tagName === 'IFRAME').length, 0);
  h.CM.files.mode['index.html'] = 'view';
  h.mountFile();

  // 8d) 切会话（同路径 index.html）：回到关
  await turnOn('1');
  h.changeSession(s2);
  h.CM.sess = detail(s2);
  h.CM.files.path = 'index.html'; h.CM.files.file = curResp; h.CM.files.sha = 'c2';
  box.dataset.at = '';
  h.mountFile();
  assert.equal(h.cmPvHtml.state().running, false);
  assert.equal(allOf(box, (n) => n.tagName === 'IFRAME')[0].getAttribute('sandbox'), '');

  // 8e) 在途开票期间切文件：迟到回包不挂 allow-scripts
  const late = deferred();
  nextTicket = () => late.promise;
  findPv(box, 'script').dispatch('click');
  findPv(box, 'confirm').dispatch('click');
  curResp = { path: 'page2.html', kind: 'text', sha256: 'p2', text: '<p>2</p>' };
  await h.openFile('page2.html');
  late.resolve({ ticket: mkTicket('2'), url: '/preview-run/' + mkTicket('2') });
  await pause();
  assert.equal(h.cmPvHtml.state().running, false);
  assert.equal(allOf(box, (n) => n.tagName === 'IFRAME')[0].getAttribute('sandbox'), '');

  // 9) 开票失败（403 / 409 / 413 / 网络错）及非法 url：原样提示、回到关、无 allow-scripts
  for (const err of [
    Object.assign(new Error('不允许访问此文件'), { status: 403, data: { error: '不允许访问此文件' } }),
    Object.assign(new Error('文件正在写入'), { status: 409, data: { error: '文件正在写入' } }),
    Object.assign(new Error('文件超过 1 MiB 上限，不支持试运行'), { status: 413, data: { error: '文件超过 1 MiB 上限，不支持试运行' } }),
    new Error('网络断开'),
  ]) {
    nextTicket = () => Promise.reject(err);
    findPv(box, 'script').dispatch('click');
    findPv(box, 'confirm').dispatch('click');
    await pause();
    const expected = err.message; // 界面层已经把接口报错翻成大白话放在 message 里，提示用它
    assert.match(visibleText(allOf(box, (n) => n.className === 'lp-pverr')[0]), new RegExp(expected));
    assert.equal(h.cmPvHtml.state().running, false);
    assert.equal(allOf(box, (n) => n.tagName === 'IFRAME' && n.getAttribute('sandbox') === 'allow-scripts').length, 0);
  }
  nextTicket = () => ({ ticket: mkTicket('9'), url: '/preview-run/not-64-hex' });
  findPv(box, 'script').dispatch('click');
  findPv(box, 'confirm').dispatch('click');
  await pause();
  assert.equal(h.cmPvHtml.state().running, false);
  assert.equal(allOf(box, (n) => n.className === 'lp-pverr')[0].hidden, false);
  assert.equal(allOf(box, (n) => n.tagName === 'IFRAME' && n.getAttribute('sandbox') === 'allow-scripts').length, 0);

  // 不写任何试运行存储键
  assert.equal([...h.store.keys()].some((k) => /vp|viewport|script|preview|ticket/i.test(k)), false);
});

test('M2 补修 ①b 手机点发送立刻有气泡与发送中、禁连点、失败字回输入框、重试沿用同一 messageKey、新建会话路同样有反馈，电脑窗口不变', async () => {
  let sendGate = null, createGate = null, failNext = null;
  const sent = [];
  const sessMsgs = new Map([[s1, []], [s2, []]]);
  const h = code((k, body) => {
    if (body) {
      sent.push(JSON.parse(JSON.stringify(body)));
      if (body.action === 'create') {
        if (createGate) return createGate.promise;
        return detail(s2, { permMode: 'ask', cwd: body.cwd, executor: body.executor });
      }
      if (body.action === 'send') {
        if (sendGate) return sendGate.promise;
        if (failNext) { const err = failNext; failNext = null; return Promise.reject(err); }
        const list = sessMsgs.get(body.id) || [];
        list.push({ n: list.length + 1, role: 'user', text: body.text, messageKey: body.messageKey, t: Date.now() });
        sessMsgs.set(body.id, list);
        return { id: body.id };
      }
    }
    if (k === 'caps') return { executors: [{ id: 'codex', available: true }] };
    if (k === 'envs') return envs;
    if (k.startsWith('session?')) {
      const id = k.includes(s2) ? s2 : s1;
      return detail(id, { msgs: sessMsgs.get(id) || [], turns: [], upd: Date.now() });
    }
  }, { LoopPhone: { can: () => true } }, true);

  const pad = h.add('cm-pad', { scrollHeight: 400, clientHeight: 400, scrollTop: 0 });
  const stream = h.add('cm-stream');
  h.add('cm-request');
  const t = editor(h, s1, '帮我查一下接口');
  const sendBtn = h.elements.get('cm-send');
  const hintEl = h.elements.get('cm-hint');
  h.CM.caps = { executors: [{ id: 'codex', available: true }] };
  h.CM.capsEnv = 'local';
  h.CM.capsAt = Date.now();
  h.CM.envs = envs;

  // 1) 手机已有会话：点发送后立刻出现气泡和「发送中…」、输入框清空、发送键禁用不可连点
  sendGate = deferred();
  const p1 = h.send();
  assert.equal(t.value, '', '点发送后输入框应立刻清空');
  assert.equal(sendBtn.disabled, true, '发送中发送键应禁用');
  assert.match(stream.innerHTML, /data-cm-sending="1"/, '应立刻在对话流末尾出现发送中气泡');
  assert.match(stream.innerHTML, /发送中…/);
  assert.match(stream.innerHTML, /帮我查一下接口/);
  assert.match(hintEl.textContent, /发送中/);
  // 连点不会发第二遍
  await h.send();
  assert.equal(sent.length, 1, '发送中连点不应重复发出请求');
  const firstKey = sent[0].messageKey;
  assert.ok(firstKey && firstKey.length > 0 && firstKey.length <= 120, '手机 send 应带有效 messageKey');

  // 应答回来：换成正式那条，发送中气泡消失
  sessMsgs.get(s1).push({ n: 1, role: 'user', text: '帮我查一下接口', messageKey: firstKey, t: Date.now() });
  sendGate.resolve({ id: s1 });
  sendGate = null;
  await p1;
  assert.doesNotMatch(stream.innerHTML, /data-cm-sending="1"/, '应答回来后应撤掉发送中气泡');
  assert.match(stream.innerHTML, /帮我查一下接口/, '正式消息应显示在对话流中');
  assert.equal(t.value, '');

  // 2) 发送失败：撤掉发送中气泡、字回到输入框、提示失败原因；重试沿用同一个 messageKey
  sent.length = 0;
  h.notices.length = 0;
  t.value = '失败后要重试这句';
  failNext = Object.assign(new Error('网络暂时断开了'), { status: 502 });
  await h.send();
  assert.equal(sent.length, 1);
  const failedKey = sent[0].messageKey;
  assert.ok(failedKey, '失败的发送也应带有 messageKey');
  assert.doesNotMatch(stream.innerHTML, /data-cm-sending="1"/, '失败后应撤掉发送中气泡');
  assert.equal(t.value, '失败后要重试这句', '失败后字必须放回输入框');
  assert.equal(h.ux.draftGet('code:' + s1), '失败后要重试这句', '草稿不能丢');
  assert.match(hintEl.textContent, /网络暂时断开了/, '读屏状态应提示失败原因');
  assert.ok(h.notices.some(([m]) => /网络暂时断开了/.test(m)));

  // 重试：必须沿用同一个 messageKey，防止服务端发两遍
  sent.length = 0;
  await h.send();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].messageKey, failedKey, '重试必须沿用同一个 messageKey');
  assert.equal(t.value, '', '重试成功后输入框应清空');

  // 3) 新建会话那条路（先 create 再 send）：同样立刻有发送中反馈；send 失败后切到新会话、字回到输入框，重试沿用同一 messageKey 且不再 create
  sent.length = 0;
  h.CM.id = '';
  h.CM.sess = null;
  h.CM.env = 'local';
  h.CM.dir = '/work/demo';
  h.CM.perm = 'ask';
  h.syncDraft();
  t.disabled = false;
  t.value = '新会话第一句';
  createGate = deferred();
  const pNew = h.send();
  assert.equal(t.value, '', '新建会话点发送后输入框也应立刻清空');
  assert.equal(sendBtn.disabled, true, '新建会话发送中发送键应禁用');
  assert.match(pad.innerHTML, /data-cm-sending="1"/, '新建会话点发送后应立刻显示发送中气泡');
  assert.match(pad.innerHTML, /发送中…/);
  assert.match(pad.innerHTML, /新会话第一句/);
  failNext = Object.assign(new Error('连接超时'), { status: 504 });
  createGate.resolve(detail(s2, { permMode: 'ask', cwd: '/work/demo', executor: 'codex' }));
  createGate = null;
  await pNew;
  assert.deepEqual(sent.map((x) => x.action), ['create', 'send']);
  const newSessionMsgKey = sent[1].messageKey;
  assert.ok(newSessionMsgKey, '新建会话首句 send 应带 messageKey');
  assert.equal(h.CM.id, s2);
  assert.equal(t.value, '新会话第一句', '新建会话首句失败后字应回到输入框');
  assert.doesNotMatch(stream.innerHTML, /data-cm-sending="1"/);
  assert.match(hintEl.textContent, /连接超时/);

  // 在已建好的会话重试：沿用同一 messageKey，不再调 create
  sent.length = 0;
  if (!h.CM.sess) await h.loadSess();
  await h.send();
  assert.deepEqual(sent.map((x) => x.action), ['send'], '重试不应重复 create');
  assert.equal(sent[0].id, s2);
  assert.equal(sent[0].messageKey, newSessionMsgKey, '新建会话首句重试应沿用同一 messageKey');

  // 4) 电脑窗口（非手机模式）也立刻出气泡、清输入框，但请求字段不变（不带 messageKey）；细节见下一条测试
  const deskSent = [];
  const deskGate = deferred();
  const dh = code((k, body) => {
    if (body) { deskSent.push(body); return deskGate.promise; }
    if (k === 'caps') return { executors: [{ id: 'codex', available: true }] };
    if (k === 'envs') return envs;
    if (k.startsWith('session?')) return detail(s1, { msgs: [{ n: 1, role: 'user', text: '电脑发一句' }], turns: [] });
  }, {}, false);
  dh.add('cm-pad');
  const dStream = dh.add('cm-stream');
  dh.add('cm-request');
  const dt = editor(dh, s1, '电脑发一句');
  dh.CM.caps = { executors: [{ id: 'codex', available: true }] };
  dh.CM.capsEnv = 'local';
  dh.CM.capsAt = Date.now();
  dh.CM.envs = envs;
  const dp = dh.send();
  assert.equal(dt.value, '', '电脑窗口点发送也立刻清空输入框');
  assert.match(dStream.innerHTML, /data-cm-sending="1"/, '电脑窗口也立刻出发送中气泡');
  assert.equal('messageKey' in deskSent[0], false, '电脑窗口 send 不改变字段');
  deskGate.resolve({ id: s1 });
  await dp;
  assert.equal(dt.value, '');
  assert.doesNotMatch(dStream.innerHTML, /data-cm-sending="1"/);
});

test('电脑启动气泡跟随真实阶段累计已等秒数，新会话没拿到编号也能停，已写的下一句保留', async () => {
  const gate = deferred(), calls = [], intervals = [];
  let now = 120000, phase = '选账号';
  const h = code((key, body) => {
    if (body?.action === 'send') { calls.push(body); return gate.promise; }
    if (body?.action === 'stop') { calls.push(body); return { id: s1, running: false, status: 'stopped' }; }
    if (key.startsWith('session?startKey=')) {
      assert.equal(new URLSearchParams(key.split('?')[1]).get('startKey'), calls[0].startKey);
      return { id: s1, startedAt: 120000, label: phase };
    }
  }, { Date: class extends Date { static now() { return now; } }, setInterval(fn, ms) { if (ms === 1000) intervals.push(fn); } });
  const pad = h.add('cm-pad'), t = editor(h, '', '第一句');
  const btn = h.elements.get('cm-stop');
  h.CM.envs = envs; h.CM.caps = caps; h.CM.capsEnv = 'local'; h.CM.capsAt = now;
  const sent = h.send();
  assert.equal(btn.hidden, false);
  assert.ok(calls[0].startKey && !calls[0].id);
  now += 2000;
  for (const tick of intervals) tick();
  await pause();
  // 秒数不写进 HTML（写进去每秒都会整块重画、屏幕闪），由每秒的 clocks() 填；这里核计时起点 = 已等 2 秒
  assert.match(pad.innerHTML, new RegExp('选账号.*class="cm-clock" data-t0="' + (now - 2000) + '"'));
  phase = '拍基线和轮前快照'; now += 3000;
  for (const tick of intervals) tick();
  await pause();
  assert.match(pad.innerHTML, new RegExp('拍基线和轮前快照.*class="cm-clock" data-t0="' + (now - 5000) + '"'));
  const html1 = pad.innerHTML; now += 1000;
  for (const tick of intervals) tick();
  await pause();
  assert.equal(pad.innerHTML, html1, '只过了一秒、阶段没变：不整块重画');
  t.value = '下一句'; t.dispatchEvent();
  const stop = h.stop();
  assert.match(pad.innerHTML, /正在停止/);
  await stop;
  assert.equal(calls[1].action, 'stop');
  assert.equal(calls[1].startKey, calls[0].startKey);
  assert.match(pad.innerHTML, /已停止/);
  gate.resolve({ id: s1, running: false, status: 'stopped', unsent: true });
  await sent;
  assert.equal(btn.hidden, true);
  assert.doesNotMatch(pad.innerHTML, /正在启动|正在停止|拍基线/);
  assert.equal(t.value, '第一句\n\n下一句');
});

test('刚点发送就中止，停止请求先到时自动重试同一个编号', async () => {
  const gate = deferred(), keys = [];
  let sentKey;
  const stopped = { id: s1, running: false, status: 'stopped', unsent: true };
  const h = code((key, body) => {
    if (body?.action === 'send') { sentKey = body.startKey; return gate.promise; }
    if (body?.action === 'stop') {
      keys.push(body.startKey);
      if (keys.length === 1) throw Object.assign(Error('还没登记发送'), { status: 409 });
      return stopped;
    }
  }, { setTimeout(fn) { return setImmediate(fn); } });
  h.add('cm-pad');
  const t = editor(h, '', '点错了');
  h.CM.envs = envs; h.CM.caps = caps; h.CM.capsEnv = 'local'; h.CM.capsAt = Date.now();
  const sent = h.send();
  await h.stop();
  assert.ok(sentKey);
  assert.deepEqual(keys, [sentKey, sentKey]);
  assert.equal(t.value, '点错了');
  assert.equal(h.elements.get('cm-stop').hidden, true);
  gate.resolve(stopped); await sent;
});

test('停止已确认消息没发出就能马上重发，上一条的迟到回包不会解锁或撤掉新气泡', async () => {
  const old = deferred(), retry = deferred(), calls = [];
  const stopped = { id: s1, status: 'stopped', running: false, unsent: true };
  const h = code((key, body) => {
    if (body?.action === 'send') {
      calls.push(body);
      return calls.length === 1 ? old.promise : retry.promise;
    }
    if (body?.action === 'stop') return stopped;
  });
  const pad = h.add('cm-pad'), t = editor(h, '', '可以重发');
  h.CM.envs = envs; h.CM.caps = caps; h.CM.capsEnv = 'local'; h.CM.capsAt = Date.now();
  const first = h.send();
  await h.stop();
  assert.equal(t.value, '可以重发');
  assert.equal(h.elements.get('cm-send').disabled, false);
  const second = h.send();
  assert.equal(calls.length, 2);
  assert.notEqual(calls[0].startKey, calls[1].startKey);
  old.resolve(stopped);
  await first;
  assert.match(pad.innerHTML, /可以重发/);
  assert.equal(t.value, '');
  assert.equal(h.elements.get('cm-stop').hidden, false);
  retry.resolve(stopped);
  await second;
  assert.equal(t.value, '可以重发');
});

test('已有会话重发后，迟到的上轮停止应答不覆盖执行机启动阶段和计时', async () => {
  const old = deferred(), ack = deferred();
  const stopped = { id: s1, status: 'stopped', running: false, unsent: true };
  let n = 0;
  const current = () => n < 2 ? detail(s1, stopped) : detail(s1, {
    running: true, status: 'running', env: 'node:pc:proj',
    msgs: [{ n: 1, turnN: 1, role: 'user', text: '再试一次' }],
    turns: [{ n: 1, status: 'running', startedAt: 91000 }],
    activity: { state: 'starting', label: '拍轮前快照', startedAt: 90000 },
  });
  const h = code((key, body) => {
    if (body?.action === 'send') return ++n === 1 ? old.promise : current();
    if (body?.action === 'stop') return ack.promise;
    if (key.startsWith('session?')) return current();
  }, { Date: class extends Date { static now() { return 100000; } } });
  h.add('cm-pad'); h.add('cm-stream'); h.add('cm-request');
  const t = editor(h, s1, '再试一次');
  h.CM.envs = envs; h.CM.caps = caps; h.CM.capsEnv = 'local'; h.CM.capsAt = 100000;
  const first = h.send(), stopping = h.stop();
  old.resolve(stopped);
  await first; await pause();
  assert.equal(t.value, '再试一次');
  await h.send();
  assert.equal(h.CM.sess.running, true);
  ack.resolve(stopped);
  await stopping;
  assert.equal(h.CM.sess.running, true);
  assert.match(h.streamHtml(h.CM.sess), /拍轮前快照.*class="cm-clock" data-t0="90000"/);
});

test('电脑等待模型清单时按中止，清单回来也不会发消息', async () => {
  const capsGate = deferred(), bodies = [];
  const h = code((key, body) => {
    if (body) bodies.push(body);
    if (key === 'caps') return capsGate.promise;
  });
  h.add('cm-pad'); h.add('cm-stream'); h.add('cm-request');
  const t = editor(h, s1, '暂时不发');
  const sent = h.send();
  assert.equal(h.elements.get('cm-stop').hidden, false);
  await h.stop();
  assert.equal(t.value, '暂时不发');
  assert.equal(h.elements.get('cm-send').disabled, false);
  capsGate.resolve(caps);
  await sent;
  assert.deepEqual(bodies, []);
  assert.equal(h.elements.get('cm-stop').hidden, true);
});

test('电脑窗口点发送立刻出气泡和启动阶段（先于模型清单检查和请求），成功无缝换成正式那条，失败撤气泡、字回输入框', async () => {
  let caps = null, gate = null, failNext = null;
  const sent = [], msgs = new Map();
  const h = code((k, body) => {
    if (body) {
      sent.push(body);
      if (failNext) { const e = failNext; failNext = null; return Promise.reject(e); }
      const id = body.id || s2;
      return (gate ? gate.promise : Promise.resolve()).then(() => {
        const list = msgs.get(id) || [];
        list.push({ n: list.length + 1, role: 'user', text: body.text, t: Date.now() });
        msgs.set(id, list);
        return { id };
      });
    }
    if (k === 'caps') return caps ? caps.promise : { executors: [{ id: 'codex', available: true }] };
    if (k === 'envs') return envs;
    if (k.startsWith('session?')) { const id = k.includes(s2) ? s2 : s1; return detail(id, { msgs: msgs.get(id) || [] }); }
  }, {}, false);
  const pad = h.add('cm-pad');
  const stream = h.add('cm-stream');
  h.add('cm-request');
  const bubbles = (html) => (html.match(/data-cm-sending="1"/g) || []).length;

  // 1) 已有会话：模型清单过期要重读时，气泡在读清单之前就出来；请求回来前一直在
  const t = editor(h, s1, '看看日志');
  h.CM.envs = envs;
  caps = deferred(); gate = deferred();
  const p1 = h.send();
  assert.equal(t.value, '', '点发送立刻清空输入框');
  assert.equal(h.elements.get('cm-send').disabled, true);
  assert.equal(bubbles(stream.innerHTML), 1, '读模型清单前就出气泡');
  assert.match(stream.innerHTML, /看看日志/);
  assert.match(stream.innerHTML, /核对模型/);
  assert.equal(sent.length, 0, '此时还没发请求');
  caps.resolve({ executors: [{ id: 'codex', available: true }] }); caps = null;
  await pause();
  assert.equal(sent.length, 1);
  assert.equal(bubbles(stream.innerHTML), 1, '请求在路上时气泡还在');
  gate.resolve(); gate = null;
  await p1;
  assert.equal(bubbles(stream.innerHTML), 0, '成功后撤掉发送中气泡');
  assert.equal((stream.innerHTML.match(/看看日志/g) || []).length >= 1, true, '正式那条显示出来');
  assert.doesNotMatch(stream.innerHTML, /核对模型/);
  assert.equal(h.ux.draftGet('code:' + s1), '');

  // 2) 失败：撤气泡、字回输入框、提示原因
  h.notices.length = 0;
  t.value = '这句会失败'; t.dispatchEvent();
  failNext = Object.assign(new Error('网络暂时断开了'), { status: 502 });
  const p2 = h.send();
  assert.equal(bubbles(stream.innerHTML), 1);
  await p2;
  assert.equal(bubbles(stream.innerHTML), 0, '失败后撤掉气泡');
  assert.equal(t.value, '这句会失败', '失败后字回到输入框');
  assert.equal(h.ux.draftGet('code:' + s1), '这句会失败');
  assert.ok(h.notices.some(([m]) => /网络暂时断开了/.test(m)), '照旧提示失败原因');

  // 3) 新会话：在新建页立刻出气泡；成功后跟到新会话，气泡搬过去，不闪「正在读取会话」，读回来后只剩正式那条
  h.changeSession(''); h.CM.dir = '/文稿'; h.CM.exec = 'codex'; h.syncDraft();
  t.value = '新会话第一句'; t.dispatchEvent();
  gate = deferred();
  const p3 = h.send();
  assert.equal(t.value, '');
  assert.equal(bubbles(pad.innerHTML), 1, '新建页立刻出气泡');
  assert.match(pad.innerHTML, /新会话第一句/);
  assert.match(pad.innerHTML, /等待接收/);
  assert.doesNotMatch(pad.innerHTML, /今天处理什么/, '不再停在空白新建页');
  const seen = [];
  gate.resolve(); gate = null;
  await pause();
  seen.push(pad.innerHTML + stream.innerHTML);
  await p3;
  assert.equal(h.CM.id, s2);
  assert.ok(seen.every((x) => !/正在读取会话/.test(x)), '交接时不闪读取骨架');
  assert.equal(bubbles(stream.innerHTML), 0);
  assert.match(stream.innerHTML, /新会话第一句/);
});

test('窗口刚打开控制面还没连上：一开窗就发的那句留着标「正在连接回环…」，连上后自动发出；清单不完整照旧立刻说明', async () => {
  let capsTries = 0;
  const sent = [];
  const h = code((k, body) => {
    if (body) { sent.push(body); return Promise.resolve({ id: body.id || s1 }); }
    if (k === 'caps') return ++capsTries === 1 ? Promise.reject(new Error('没连上这台电脑上的回环，稍后重试。')) : { executors: [{ id: 'codex', available: true }] };
    if (k === 'envs') return envs;
    if (k.startsWith('session?')) return detail(s1);
  }, {}, false);
  h.add('cm-pad'); const stream = h.add('cm-stream'); h.add('cm-request');
  const t = editor(h, s1, '一开窗就发');
  h.CM.envs = envs; h.CM.caps = null;
  const p = h.send();
  for (let i = 0; i < 5; i++) await pause();
  assert.equal(sent.length, 0, '没连上时先不发');
  assert.match(stream.innerHTML, /一开窗就发/, '那句一直留在屏幕上');
  assert.match(stream.innerHTML, /正在连接回环…/);
  const wait = [...h.timers].find(([, x]) => x.ms === 1500);
  assert.ok(wait, '约好 1.5 秒后重读');
  h.timers.delete(wait[0]); wait[1].fn();
  await p;
  assert.equal(capsTries, 2, '隔一会儿重读了一次');
  assert.equal(sent.length, 1, '连上后自动发出');
  assert.equal(sent[0].text, '一开窗就发');
  assert.equal(t.value, '');
  assert.doesNotMatch(stream.innerHTML, /正在连接回环…/);
});

test('M2 补修 ⑤b phoneDirs 文件夹按执行者排序与灰掉、点灰掉项不选中只提示、换执行者重算并发送前提示、电脑拒回原话、无 phoneDirs 退回旧算法', async () => {
  const sent = [];
  let createErr = null;
  const h = code((k, body) => {
    if (body) {
      sent.push(body);
      if (body.action === 'create' && createErr) return Promise.reject(createErr);
      if (body.action === 'create') return detail(s2, { permMode: 'ask', cwd: body.cwd, executor: body.executor });
      if (body.action === 'send') return { id: body.id || s2 };
    }
    if (k === 'caps') return { executors: [{ id: 'claude', available: true }, { id: 'agy', available: true }, { id: 'codex', available: true }] };
    if (k === 'envs') return envs;
    if (k.startsWith('session?')) return detail(s2, { cwd: '/work/agy-only', executor: 'agy' });
  }, { LoopPhone: { can: () => true } }, true);

  h.run("FL.nodes.push({ name: 'local-pc', requiresApproval: true, projects: [{ id: 'legacy', label: '老项目', path: '/work/legacy', trusted: true }] })");
  h.CM.caps = { executors: [{ id: 'claude', available: true }, { id: 'agy', available: true }, { id: 'codex', available: true }] };
  h.CM.capsEnv = 'local';
  h.CM.capsAt = Date.now();
  h.CM.envs = envs;
  h.CM.id = '';
  h.CM.sess = null;
  h.CM.env = 'local';
  h.CM.exec = 'claude';
  h.CM.list = [{ id: s1, env: 'local', cwd: '/work/list-old', title: '旧会话' }];

  const pad = h.add('cm-pad');
  const pkm = h.add('cm-pkm', { offsetWidth: 280, offsetHeight: 220, scrollHeight: 220 });
  const envBtn = h.add('cm-env-pick', { dataset: { v: 'env' }, title: '环境', getBoundingClientRect: () => ({ left: 10, top: 200, bottom: 244, width: 140 }) });
  h.add('cm-pk-env');
  h.add('cm-pk-model');
  h.add('cm-pk-perm');
  const hintEl = h.add('cm-hint');
  const tipEl = h.add('cm-tip');
  h.add('cm-send');
  h.add('cm-stop');
  h.add('cm-queue');
  h.add('cm-imgs');
  const t = h.add('cm-input', { value: '开干', dataset: { dk: 'code:new' } });

  // 1) 回包里没有 phoneDirs（老版本电脑）：退回现有算法（受信任项目 + 本地历史会话）
  h.CM.phoneDirs = null;
  const legacyEntries = h.phoneDirEntries('claude');
  assert.deepEqual(Array.from(legacyEntries, (x) => x.v), ['/work/legacy', '/work/list-old']);
  assert.equal(legacyEntries.every((x) => x.usable), true);

  // 2) 有 phoneDirs：当前执行者能用的排前面，不能用的排后面灰掉并写「换成 <执行者名> 才能在这里开」
  h.CM.phoneDirs = [
    { dir: '/work/agy-only', name: '反重力专用', executors: ['agy'] },
    { dir: '/work/both', name: '通用目录', executors: ['claude', 'agy'] },
    { dir: '/work/codex-only', name: 'Codex 目录', executors: ['codex'] },
  ];
  h.CM.menu = 'env';
  h.CM.anchor = envBtn;
  h.renderMenu(false);
  const posBoth = pkm.innerHTML.indexOf('/work/both');
  const posAgy = pkm.innerHTML.indexOf('/work/agy-only');
  const posCodex = pkm.innerHTML.indexOf('/work/codex-only');
  assert.ok(posBoth >= 0 && posAgy > posBoth && posCodex > posBoth, '当前执行者能用的文件夹必须排在前面');
  assert.match(pkm.innerHTML, /data-v="\/work\/agy-only"[^>]*data-dir-blocked="1"[^>]*aria-disabled="true"/);
  assert.match(pkm.innerHTML, /换成 反重力 才能在这里开/);
  assert.match(pkm.innerHTML, /换成 Codex 才能在这里开/);

  // 3) 点灰掉的文件夹：不选中，只提示原因
  h.CM.dir = '/work/both';
  h.notices.length = 0;
  const blockedDirBtn = {
    dataset: { cm: 'dir', v: '/work/agy-only', dirBlocked: '1', why: '换成 反重力 才能在这里开' },
    getAttribute: (a) => (a === 'aria-disabled' ? 'true' : null),
    closest: (sel) => (sel === '[data-cm]' ? blockedDirBtn : null),
  };
  h.events.click.forEach((fn) => fn({ target: blockedDirBtn, stopPropagation() {} }));
  assert.equal(h.CM.dir, '/work/both', '点灰掉的文件夹不能选中它');
  assert.match(tipEl.textContent, /换成 反重力 才能在这里开/);
  assert.match(hintEl.textContent, /换成 反重力 才能在这里开/);
  assert.ok(h.notices.some(([m]) => /换成 反重力 才能在这里开/.test(m)));

  // 4) 选了 agy 的文件夹，再把执行者换成 claude：立刻重算提示，发送前拦截不发 create
  h.CM.exec = 'agy';
  h.CM.dir = '/work/agy-only';
  h.paintPad();
  assert.doesNotMatch(pad.innerHTML, /换成 反重力 才能在这里开/);
  h.pick('model', '', { dataset: { ex: 'claude' } });
  assert.equal(h.CM.exec, 'claude');
  assert.match(pad.innerHTML, /换成 反重力 才能在这里开/, '换执行者后应立即重算并提示已选文件夹不可用');
  assert.match(pad.innerHTML, /role="status"[^>]*aria-live="polite"/, '文件夹不可用原因应对读屏可读');
  assert.match(hintEl.textContent, /换成 反重力 才能在这里开/);

  sent.length = 0;
  t.value = '帮我看看这里';
  await h.send();
  assert.equal(sent.length, 0, '已选文件夹换执行者后不能用，应在发送前拦截不发给电脑');
  assert.equal(t.value, '帮我看看这里', '草稿应保留');

  // 换回 agy 后又能用了
  h.pick('model', '', { dataset: { ex: 'agy' } });
  assert.doesNotMatch(pad.innerHTML, /换成 反重力 才能在这里开/);
  await h.send();
  assert.deepEqual(sent.map((x) => x.action), ['create', 'send']);

  // 5) 电脑仍然拒了 create（比如老数据/服务端判定不一致）：显示电脑给的那句话（不吞成笼统提示）
  sent.length = 0;
  h.notices.length = 0;
  h.CM.id = '';
  h.CM.sess = null;
  h.CM.exec = 'claude';
  h.CM.phoneDirs = null; // 模拟未提前拦住，走到电脑拒绝
  h.CM.dir = '/work/agy-only';
  h.syncDraft();
  t.value = '试试电脑拒';
  const pcMsg = '这个文件夹在电脑上只用 反重力 开过。换成 反重力，或到电脑上用 Claude 在这里开一次。';
  createErr = Object.assign(new Error(pcMsg), { code: 'pc_only', status: 403, usable: ['agy'] });
  await h.send();
  assert.equal(t.value, '试试电脑拒', '电脑拒后字回到输入框');
  assert.ok(h.notices.some(([m]) => m === pcMsg), '电脑拒了应原样显示电脑给的那句话');
  assert.match(hintEl.textContent, /这个文件夹在电脑上只用 反重力 开过/);
});

test('M2 补修 ⑦ 跑命令卡说明、行菜单提示不含删除、手机拒绝带理由、窄屏模型二级菜单不遮挡且选完收起，宽屏不变', async () => {
  const denied = new Set(['POST /flow/code/session#delete']);
  const sent = [];
  let narrow = true;
  const h = code((k, body) => {
    if (body) { sent.push(JSON.parse(JSON.stringify(body))); return { id: body.id || s1 }; }
    if (k === 'caps') return { executors: [{ id: 'claude', available: true }, { id: 'agy', available: true }, { id: 'codex', available: true }] };
    if (k === 'envs') return envs;
    if (k.startsWith('session?')) return detail(s1, { cwd: '/work/demo' });
  }, {
    LoopPhone: { can: (m, p, a) => !denied.has(`${m} ${p}${a ? '#' + a : ''}`) },
    lpPhone: {
      inPhone: () => true,
      isNarrow: () => narrow,
      can: (m, p, a) => !denied.has(`${m} ${p}${a ? '#' + a : ''}`),
      phoneBlockText: (x) => String(x?.phoneBlock || ''),
      syncDock() {},
    },
  }, true);

  h.CM.caps = { executors: [{ id: 'claude', available: true }, { id: 'agy', available: true }, { id: 'codex', available: true }] };
  h.CM.capsEnv = 'local';
  h.CM.envs = envs;
  h.CM.models.claude = [{ id: 'claude-sonnet-4-6', efforts: ['low', 'high'] }];
  h.CM.models.agy = [{ id: 'gemini-3-pro', efforts: ['low', 'high'] }];
  h.CM.list = [{ id: s1, title: '测试会话', cwd: '/work/demo', upd: Date.now() }];
  h.CM.id = s1;
  h.CM.sess = detail(s1, {
    executor: 'claude',
    pendingApproval: { aid: 'ap-cmd', kind: 'execute', tool: 'Bash', title: '运行测试', command: 'npm test', phoneBlock: '' },
  });

  // 1) 跑命令的卡不再写「会改文件 / 会修改或新建文件夹里的内容」
  const cmdCard = h.pendingHtml(h.CM.sess);
  assert.match(cmdCard, /运行命令/);
  assert.match(cmdCard, /运行这条命令/);
  assert.doesNotMatch(cmdCard, /会改文件|会修改或新建文件夹里的内容/);

  // 2) 行菜单「⋯」提示文字在手机上不含「删除」
  assert.equal(h.rowMenuTitle(h.CM.list[0]), '重命名、置顶');
  const sidePhone = h.sideHtml();
  assert.match(sidePhone, /title="重命名、置顶"/);
  assert.doesNotMatch(sidePhone, /title="[^"]*删除/);

  // 3) 手机拒绝可以写理由：默认不出输入框，点「说明原因」才出，填理由发送带 reason，不写也能拒
  assert.match(cmdCard, /data-cm="reject-reason-toggle"[^>]*>说明原因</);
  assert.doesNotMatch(cmdCard, /id="cm-rej-reason"/, '没点说明原因前不应出现输入框');
  h.add('cm-pad');
  h.add('cm-stream');
  const reqBox = h.add('cm-request');
  const toggleBtn = { dataset: { cm: 'reject-reason-toggle', request: 'ap-cmd' }, getAttribute: () => null, closest: (s) => (s === '[data-cm]' ? toggleBtn : null) };
  h.events.click.forEach((fn) => fn({ target: toggleBtn, stopPropagation() {} }));
  assert.match(reqBox.innerHTML, /id="cm-rej-reason"/, '点开说明原因后应出现输入框');
  assert.match(reqBox.innerHTML, /拒绝并发送/);

  const reasonInput = h.add('cm-rej-reason', { value: '请先别跑这个命令' });
  h.events.input.forEach((fn) => fn({ target: reasonInput }));
  const rejBtn = {
    dataset: { cm: 'approve', id: s1, request: 'ap-cmd', version: String(h.CM.version), v: 'reject', withReason: '1' },
    getAttribute: () => null,
    closest: (s) => (s === '[data-cm]' ? rejBtn : null),
  };
  h.events.click.forEach((fn) => fn({ target: rejBtn, stopPropagation() {} }));
  await pause();
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], { id: s1, action: 'approve', aid: 'ap-cmd', decision: 'reject', reason: '请先别跑这个命令' });

  // 不写理由直接拒绝：请求体不带多余空 reason
  sent.length = 0;
  h.CM.sess.pendingApproval = { aid: 'ap-cmd2', kind: 'execute', tool: 'Bash', title: '危险命令', command: 'rm -rf /tmp/x', phoneBlock: '包含高危删除命令' };
  const pbCard = h.pendingHtml(h.CM.sess);
  assert.match(pbCard, /说明原因/, '带 phoneBlock 的卡在手机上也能说明原因');
  reasonInput.value = '   ';
  h.CM.rejectWhyText = '';
  const rejBtn2 = {
    dataset: { cm: 'approve', id: s1, request: 'ap-cmd2', version: String(h.CM.version), v: 'reject' },
    getAttribute: () => null,
    closest: (s) => (s === '[data-cm]' ? rejBtn2 : null),
  };
  h.events.click.forEach((fn) => fn({ target: rejBtn2, stopPropagation() {} }));
  await pause();
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], { id: s1, action: 'approve', aid: 'ap-cmd2', decision: 'reject' });

  // 4) 窄屏模型菜单：第二层整块替换第一层并带「‹ 返回」，#cm-pkm2 隐藏不遮挡；选完模型自动收起
  const pkm = h.add('cm-pkm', { offsetWidth: 260, offsetHeight: 200, scrollHeight: 200 });
  const pkm2 = h.add('cm-pkm2', { offsetWidth: 240, offsetHeight: 200, scrollHeight: 200, hidden: true });
  let modelFocused = false;
  const modelBtn = h.add('cm-pk-model', {
    dataset: { v: 'model' },
    title: '选择模型',
    focus() { modelFocused = true; },
    getBoundingClientRect: () => ({ left: 10, top: 300, bottom: 344, width: 120 }),
  });
  h.add('cm-pk-env');
  h.add('cm-pk-perm');
  h.CM.id = '';
  h.CM.sess = null;
  await h.openMenu(modelBtn);
  assert.equal(pkm.hidden, false);
  assert.equal(pkm2.hidden, true);
  assert.match(pkm.innerHTML, /data-cm="fam"[^>]*data-v="claude"/);
  assert.match(pkm.innerHTML, /data-cm="fam"[^>]*data-v="agy"/);

  // 窄屏悬停不跳层
  const famHover = { dataset: { cm: 'fam', v: 'agy' }, closest: (s) => (s === '#cm-pkm [data-cm="fam"]' ? famHover : null) };
  h.events.mouseover.forEach((fn) => fn({ target: famHover }));
  assert.equal(h.CM.fam, null, '窄屏悬停不应自动展开第二层');

  // 点击进入第二层：#cm-pkm 整块替换成第二层带「‹ 返回」，#cm-pkm2 仍隐藏，第一层按钮不在场不被遮挡
  h.openFam('agy', true);
  assert.equal(pkm.hidden, false);
  assert.equal(pkm2.hidden, true, '窄屏第二层不得再叠出 #cm-pkm2 遮挡第一层');
  assert.match(pkm.innerHTML, /data-cm="fam-back"[^>]*>‹ 返回</);
  assert.match(pkm.innerHTML, /data-cm="model"[^>]*data-ex="agy"[^>]*data-v="gemini-3-pro"/);
  assert.doesNotMatch(pkm.innerHTML, /data-cm="fam"[^>]*data-v="claude"/, '第二层整块替换第一层，互不遮挡');

  // 点「‹ 返回」回到第一层
  const backBtn = { dataset: { cm: 'fam-back' }, getAttribute: () => null, closest: (s) => (s === '[data-cm]' ? backBtn : null) };
  h.events.click.forEach((fn) => fn({ target: backBtn, stopPropagation() {} }));
  assert.equal(h.CM.fam, null);
  assert.match(pkm.innerHTML, /data-cm="fam"[^>]*data-v="claude"/);
  assert.equal(pkm2.hidden, true);

  // 再次进入第二层并选模型：选完菜单自己收起，不留一层挡着发送键
  h.openFam('agy', true);
  h.pick('model', 'gemini-3-pro', { dataset: { ex: 'agy' } });
  assert.equal(h.CM.exec, 'agy');
  assert.equal(h.CM.model, 'gemini-3-pro');
  assert.equal(h.CM.menu, null, '窄屏选完模型后菜单状态应关闭');
  assert.equal(pkm.hidden, true, '窄屏选完模型后 #cm-pkm 应自动收起');
  assert.equal(pkm2.hidden, true, '窄屏选完模型后 #cm-pkm2 应保持隐藏');
  assert.equal(modelFocused, true, '选完收起后焦点应回到模型按钮');

  // 5) 电脑宽屏结构不变：跑命令卡也更新为「运行命令」，但行菜单仍有「删除」、无「说明原因」、模型菜单仍双层且选完模型保留选强度
  const dh = code(null, {}, false);
  dh.CM.caps = { executors: [{ id: 'claude', available: true }, { id: 'agy', available: true }] };
  dh.CM.models.agy = [{ id: 'gemini-3-pro', efforts: ['low', 'high'] }];
  dh.CM.list = [{ id: s1, title: '桌面会话', cwd: '/work/demo', upd: Date.now() }];
  const dSess = detail(s1, {
    pendingApproval: { aid: 'ap-desk', kind: 'execute', tool: 'Bash', title: '运行测试', command: 'npm test' },
  });
  const dCard = dh.pendingHtml(dSess);
  assert.match(dCard, /运行命令/, '电脑窗口跑命令卡也应改为运行命令说明');
  assert.doesNotMatch(dCard, /会改文件|会修改或新建文件夹里的内容/);
  assert.doesNotMatch(dCard, /说明原因|cm-rej-reason/, '电脑窗口不增加手机拒绝理由折叠区');
  assert.match(dh.sideHtml(), /title="重命名、置顶、删除"/, '电脑窗口行菜单提示保持含删除');
  const dPkm = dh.add('cm-pkm', { offsetWidth: 260, offsetHeight: 200, scrollHeight: 200 });
  const dPkm2 = dh.add('cm-pkm2', { offsetWidth: 240, offsetHeight: 200, scrollHeight: 200, hidden: true });
  const dModelBtn = dh.add('cm-pk-model', { dataset: { v: 'model' }, title: '选择模型', getBoundingClientRect: () => ({ left: 10, top: 300, bottom: 344, width: 120 }) });
  dh.add('cm-pk-env');
  dh.add('cm-pk-perm');
  const famRow = { dataset: { v: 'agy' }, getAttribute: () => null, setAttribute() {}, getBoundingClientRect: () => ({ left: 10, right: 270, top: 200, bottom: 240 }) };
  const origQs = dh.ctx.document.querySelector.bind(dh.ctx.document);
  dh.ctx.document.querySelector = (sel) => (sel === '#cm-pkm [data-cm="fam"][data-v="agy"]' ? famRow : origQs(sel));
  await dh.openMenu(dModelBtn);
  dh.openFam('agy', false);
  assert.equal(dPkm2.hidden, false, '电脑宽屏模型二级菜单仍用 #cm-pkm2');
  assert.doesNotMatch(dPkm.innerHTML, /fam-back/, '电脑宽屏第一层保持不变');
  dh.pick('model', 'gemini-3-pro', { dataset: { ex: 'agy' } });
  assert.equal(dPkm.hidden, false, '电脑宽屏选完模型仍保留菜单以便继续选强度');
});

test('M2 补修 I 终审回归：切会话切回、等待打新字失败不丢、新建页打字不二次 create、重载沿用 key、待发队列去重、读会话超时留正式气泡', async () => {
  const sent = [];
  let sendGate = null, createGate = null, failNext = null, failSess = null;
  const sessMsgs = new Map([[s1, []], [s2, []]]);
  const sessQueues = new Map([[s1, []], [s2, []]]);
  const sharedMem = new Map();
  const sharedStorage = {
    getItem: (k) => (sharedMem.has(k) ? sharedMem.get(k) : null),
    setItem: (k, v) => sharedMem.set(k, String(v)),
    removeItem: (k) => sharedMem.delete(k),
  };
  const makePhone = (preserveDraft = false) => {
    const h = code((k, body) => {
      if (body) {
        sent.push(JSON.parse(JSON.stringify(body)));
        if (body.action === 'create') {
          if (createGate) return createGate.promise;
          return detail(s2, { permMode: 'ask', cwd: body.cwd, executor: body.executor });
        }
        if (body.action === 'send') {
          if (sendGate) return sendGate.promise;
          if (failNext) { const err = failNext; failNext = null; return Promise.reject(err); }
          const list = sessMsgs.get(body.id) || [];
          list.push({ n: list.length + 1, role: 'user', text: body.text, messageKey: body.messageKey, t: Date.now() });
          sessMsgs.set(body.id, list);
          return { id: body.id };
        }
      }
      if (k === 'caps') return { executors: [{ id: 'codex', available: true }] };
      if (k === 'envs') return envs;
      if (k.startsWith('session?')) {
        if (failSess) { const err = failSess; failSess = null; return Promise.reject(err); }
        const id = k.includes(s2) ? s2 : s1;
        return detail(id, { msgs: sessMsgs.get(id) || [], queue: sessQueues.get(id) || [], turns: [], upd: Date.now() });
      }
    }, { LoopPhone: { can: () => true }, sessionStorage: sharedStorage }, true);
    h.add('cm');
    h.add('lp-pg', { querySelector: (sel) => (sel === '#cm' ? h.elements.get('cm') : null) });
    h.add('cm-pad', { scrollHeight: 400, clientHeight: 400, scrollTop: 0 });
    h.add('cm-stream');
    h.add('cm-request');
    const saved = preserveDraft ? sharedStorage.getItem('lp.draft.code:' + s1) : null;
    const t = editor(h, s1, saved ?? '');
    h.CM.caps = { executors: [{ id: 'codex', available: true }] };
    h.CM.capsEnv = 'local';
    h.CM.capsAt = Date.now();
    h.CM.envs = envs;
    return { h, t };
  };

  // 1) 等待时切会话再切回（成功）：草稿不存原文，切回时输入框保持为空，成功后也不残留原文
  {
    const { h, t } = makePhone();
    t.value = '切回成功这句';
    h.ux.draftPut('code:' + s1, t.value);
    sendGate = deferred();
    const p = h.send();
    assert.equal(h.ux.draftGet('code:' + s1), '', '发送中原文不能存进草稿');
    h.changeSession(s2); h.syncDraft();
    h.changeSession(s1); h.CM.sess = detail(s1, { msgs: sessMsgs.get(s1) }); h.syncDraft();
    assert.equal(t.value, '', '等待期间切到别的会话再切回，输入框不应读回原文');
    // 即使期间输入框意外等于原文，成功后也要清掉
    t.value = '切回成功这句';
    const mk = sent.at(-1).messageKey;
    sessMsgs.get(s1).push({ n: 1, role: 'user', text: '切回成功这句', messageKey: mk, t: Date.now() });
    sendGate.resolve({ id: s1 }); sendGate = null;
    await p;
    assert.equal(t.value, '', '成功后输入框若等于原文必须清掉');
  }

  // 2) 等待时切会话再切回（失败）：不拼成「原文 + 空行 + 原文」；现值等于原文也不重复拼
  {
    sent.length = 0;
    const { h, t } = makePhone();
    t.value = '切回失败这句';
    sendGate = deferred();
    const p = h.send();
    h.changeSession(s2); h.syncDraft();
    h.changeSession(s1); h.CM.sess = detail(s1, { msgs: sessMsgs.get(s1) }); h.syncDraft();
    assert.equal(t.value, '');
    sendGate.reject(Object.assign(new Error('临时超时'), { status: 504 })); sendGate = null;
    await p;
    assert.equal(t.value, '切回失败这句', '切回后失败恢复原文，不能重复拼两遍');
    assert.equal(h.ux.draftGet('code:' + s1), '切回失败这句');
  }

  // 3) 等待时打新字又切到别的会话后失败：用该会话已存草稿合并（原文在前、新字在后），新字不丢；原句没变时沿用旧 key，改字后换新 key
  {
    sent.length = 0;
    const { h, t } = makePhone();
    t.value = '原句一';
    sendGate = deferred();
    const p = h.send();
    const oldKey = sent[0].messageKey;
    // 等待期间用户打了新字（同步到草稿），再切到 s2
    t.value = '补充新字';
    h.ux.draftPut('code:' + s1, '补充新字');
    h.changeSession(s2); h.syncDraft();
    sendGate.reject(Object.assign(new Error('断网了'), { status: 502 })); sendGate = null;
    await p;
    assert.equal(h.ux.draftGet('code:' + s1), '原句一\n\n补充新字', '输入框不在场时必须用已存草稿合并，新字不能丢');
    // 切回 s1：看到合并后的内容；若删回原句重试，必须沿用旧 key；若发合并后的新字，允许换新 key
    h.changeSession(s1); h.CM.sess = detail(s1, { msgs: sessMsgs.get(s1) }); h.syncDraft();
    assert.equal(t.value, '原句一\n\n补充新字');
    t.value = '原句一';
    failNext = Object.assign(new Error('再断一次'), { status: 502 });
    await h.send();
    assert.equal(sent[1].messageKey, oldKey, '原句没变重试必须沿用旧 messageKey');
    t.value = '原句一\n\n补充新字';
    await h.send();
    assert.notEqual(sent[2].messageKey, oldKey, '合并新字后文字变了应换新 messageKey');
  }

  // 4) 重载后重试沿用同一个 messageKey（失败后重载 + 发送中重载两条路）
  {
    sent.length = 0;
    sharedMem.clear();
    const inst1 = makePhone();
    inst1.t.value = '重载沿用这句';
    failNext = Object.assign(new Error('连接重置'), { status: 502 });
    await inst1.h.send();
    const keyBeforeReload = sent[0].messageKey;
    // 模拟整页重载：全新实例共享同一 sessionStorage
    const inst2 = makePhone(true);
    inst2.t.dataset.dk = '';
    inst2.h.syncDraft();
    assert.equal(inst2.t.value, '重载沿用这句');
    await inst2.h.send();
    assert.equal(sent[1].messageKey, keyBeforeReload, '失败后重载重试必须沿用同一个 messageKey');

    // 发送中未等回包直接重载：从 sessionStorage 恢复未发原文并沿用 key
    sent.length = 0;
    sharedMem.clear();
    const inst3 = makePhone();
    inst3.t.value = '在途重载这句';
    sendGate = deferred();
    const hanging = inst3.h.send();
    const inflightKey = sent[0].messageKey;
    assert.equal(inst3.t.value, '');
    const inst4 = makePhone(true);
    inst4.t.dataset.dk = '';
    inst4.h.syncDraft();
    assert.equal(inst4.t.value, '在途重载这句', '在途重载应从 sessionStorage 恢复待发内容');
    sendGate = null;
    await inst4.h.send();
    assert.equal(sent[1].messageKey, inflightKey, '在途重载后重试必须沿用同一个 messageKey');
    void hanging;
  }

  // 5) 待发队列和发送中气泡不重复（按 messageKey 或文字）
  {
    sent.length = 0;
    sharedMem.clear();
    const { h, t } = makePhone();
    const stream = h.elements.get('cm-stream');
    h.CM.sess = detail(s1, { running: true, msgs: [], queue: [] });
    t.value = '排队里的这一句';
    sendGate = deferred();
    const p = h.send();
    const qKey = sent[0].messageKey;
    assert.match(stream.innerHTML, /data-cm-sending="1"/);
    // 轮询先到：待发队列按 messageKey 命中 -> 不再重复显示发送中气泡
    h.CM.sess = detail(s1, { running: true, msgs: [], queue: [{ qid: 'q1', text: '排队里的这一句', messageKey: qKey }] });
    h.paintPad();
    assert.doesNotMatch(stream.innerHTML, /data-cm-sending="1"/, '待发队列已有同 messageKey 时不应同时出现发送中气泡');
    // 轮询只有文字（无 messageKey）时也不重复
    h.CM.sess = detail(s1, { running: true, msgs: [], queue: [{ qid: 'q1', text: '排队里的这一句' }] });
    h.paintPad();
    assert.doesNotMatch(stream.innerHTML, /data-cm-sending="1"/, '待发队列已有同文字时不应同时出现发送中气泡');
    sendGate.resolve({ id: s1, queued: true }); sendGate = null;
    await p;
  }

  // 6) 应答成功但随后读会话超时：先留一条正式气泡，等读到会话再换，不能消失几秒
  {
    sent.length = 0;
    sharedMem.clear();
    sessMsgs.set(s1, []);
    const { h, t } = makePhone();
    const stream = h.elements.get('cm-stream');
    t.value = '超时也要留住';
    failSess = Object.assign(new Error('读取会话超时'), { status: 504 });
    await h.send();
    assert.doesNotMatch(stream.innerHTML, /data-cm-sending="1"/, '应答成功后不应再显示发送中');
    assert.match(stream.innerHTML, /data-cm-confirmed="1"/, '读会话超时应保留正式气泡');
    assert.match(stream.innerHTML, /超时也要留住/, '这句话不能因为读会话超时而消失');
    // 随后重新读到会话：换成服务端正式消息，去掉临时正式气泡
    await h.loadSess();
    assert.doesNotMatch(stream.innerHTML, /data-cm-confirmed="1"/, '读到会话后应替换为服务端正式消息');
    assert.match(stream.innerHTML, /超时也要留住/);
  }

  // 6b) A2：服务端回的那句带「附图的文字版」，手机的正式气泡和电脑气泡一样只露用户写的
  {
    sent.length = 0;
    sharedMem.clear();
    const { h, t } = makePhone();
    const stream = h.elements.get('cm-stream');
    t.value = '看下这个表';
    const tbl = '\n\n〔附图的文字版：image.png〕同一块表格的纯文字：\n```tsv\n姓名\t分数\n张三\t90\n```';
    sendGate = deferred();
    const p = h.send();
    failSess = Object.assign(new Error('读取会话超时'), { status: 504 });
    sendGate.resolve({ id: s1, msg: { n: 9, role: 'user', text: '看下这个表' + tbl, images: [{ aid: 'a1', name: 'image.png' }], t: Date.now() } }); sendGate = null;
    await p;
    assert.match(stream.innerHTML, /data-cm-confirmed="1"/);
    assert.match(stream.innerHTML, /看下这个表/);
    assert.doesNotMatch(stream.innerHTML, /附图的文字版|张三/, '文字版只给模型看，手机气泡不露');
  }

  // 7) 新建会话等待时打字并再发第二句：自动跟进新会话、带入新草稿、全程只 create 一次
  {
    sent.length = 0;
    sharedMem.clear();
    sessMsgs.set(s2, []);
    const { h, t } = makePhone();
    h.CM.id = ''; h.CM.sess = null; h.CM.env = 'local'; h.CM.dir = '/work/demo'; h.CM.perm = 'ask';
    h.syncDraft();
    t.disabled = false;
    t.value = '新会话第一句';
    createGate = deferred();
    const p1 = h.send();
    assert.equal(t.value, '');
    // 等待期间在清空的输入框输入第二句，并立刻再点发送
    t.value = '紧接着第二句';
    h.ux.draftPut('code:new', '紧接着第二句');
    const p2 = h.send();
    createGate.resolve(detail(s2, { permMode: 'ask', cwd: '/work/demo', executor: 'codex' }));
    createGate = null;
    await Promise.all([p1, p2]);
    assert.equal(h.CM.id, s2, '手机新建会话等待期间打字后仍应跟进新会话');
    assert.deepEqual(sent.map((x) => x.action), ['create', 'send', 'send'], '只允许 create 一次，第二句发往同一个新会话');
    assert.equal(sent[1].id, s2);
    assert.equal(sent[2].id, s2);
    assert.equal(sent[2].text, '紧接着第二句');
    assert.equal(h.ux.draftGet('code:new'), '');
  }

  // 8) 新建会话建好后人已离开新建页且首句 send 失败：草稿和 messageKey 落到新会话，打开新会话重试沿用 key 且不二次 create
  {
    sent.length = 0;
    sharedMem.clear();
    const { h, t } = makePhone();
    h.CM.id = ''; h.CM.sess = null; h.CM.env = 'local'; h.CM.dir = '/work/demo'; h.CM.perm = 'ask';
    h.syncDraft();
    t.disabled = false;
    t.value = '离开前发的那句';
    createGate = deferred();
    const p = h.send();
    // 建好后模拟用户已切走去看 s1，且随后 send 失败
    sendGate = deferred();
    createGate.resolve(detail(s2, { permMode: 'ask', cwd: '/work/demo', executor: 'codex' }));
    createGate = null;
    await pause(); await pause();
    h.changeSession(s1); h.CM.sess = detail(s1); h.syncDraft();
    sendGate.reject(Object.assign(new Error('网络中断'), { status: 502 })); sendGate = null;
    await p;
    const lostKey = sent.find((x) => x.action === 'send').messageKey;
    assert.equal(h.ux.draftGet('code:' + s2), '离开前发的那句', '人已离开新建页时未发草稿应落到已建好的新会话');
    // 稍后打开 s2 重试：沿用同一 messageKey，不再 create
    sent.length = 0;
    h.changeSession(s2); h.CM.sess = detail(s2); h.syncDraft();
    assert.equal(t.value, '离开前发的那句');
    await h.send();
    assert.deepEqual(sent.map((x) => x.action), ['send']);
    assert.equal(sent[0].id, s2);
    assert.equal(sent[0].messageKey, lostKey, '建好会话后人已离开再重试必须沿用同一 messageKey');
  }
});

test('M2 补修 I 终审回归：phoneDirs 空数组/executors 形状不对/拦截时刷新列表，以及拒绝理由框回车和 Esc', async () => {
  const sent = [];
  let listCalls = 0;
  const h = code((k, body) => {
    if (body) {
      sent.push(JSON.parse(JSON.stringify(body)));
      if (body.action === 'create') return detail(s2, { permMode: 'ask', cwd: body.cwd, executor: body.executor });
      return { id: body.id || s1 };
    }
    if (k === 'sessions') { listCalls++; return { list: [] }; }
    if (k === 'caps') return { executors: [{ id: 'claude', available: true }, { id: 'agy', available: true }] };
    if (k === 'envs') return envs;
    if (k.startsWith('session?')) return detail(k.includes(s2) ? s2 : s1, { cwd: '/work/weird' });
  }, { LoopPhone: { can: () => true } }, true);

  h.CM.caps = { executors: [{ id: 'claude', available: true }, { id: 'agy', available: true }] };
  h.CM.capsEnv = 'local';
  h.CM.capsAt = Date.now();
  h.CM.envs = envs;
  h.CM.id = ''; h.CM.sess = null; h.CM.env = 'local'; h.CM.exec = 'claude';
  const pad = h.add('cm-pad');
  const pkm = h.add('cm-pkm', { offsetWidth: 260, offsetHeight: 200, scrollHeight: 200 });
  const envBtn = h.add('cm-env-pick', { dataset: { v: 'env' }, title: '环境', getBoundingClientRect: () => ({ left: 10, top: 200, bottom: 244, width: 140 }) });
  h.add('cm-pk-env'); h.add('cm-pk-model'); h.add('cm-pk-perm');
  h.add('cm-hint'); h.add('cm-tip'); h.add('cm-send'); h.add('cm-stop'); h.add('cm-queue'); h.add('cm-imgs');
  const t = h.add('cm-input', { value: '试试看', dataset: { dk: 'code:new' } });

  // 1) phoneDirs 为空数组：提示还没有在电脑上用过的文件夹，发送前拦下并顺手刷新一次列表
  h.CM.phoneDirs = [];
  h.CM.dir = '/work/old';
  h.paintPad();
  assert.match(pad.innerHTML, /还没有在电脑上用过的文件夹/);
  listCalls = 0; sent.length = 0;
  await h.send();
  assert.equal(sent.length, 0, 'phoneDirs 为空数组时发送前应拦下');
  assert.equal(listCalls, 1, '发送前拦下时应顺手刷新一次列表');

  // 2) executors 不是数组：按「不知道」处理，不灰、不拦，交给电脑判断
  h.CM.phoneDirs = [
    { dir: '/work/weird', name: '未知形状目录', executors: 'agy' },
    { dir: '/work/agy-only', name: '反重力目录', executors: ['agy'] },
  ];
  h.CM.menu = 'env'; h.CM.anchor = envBtn;
  h.renderMenu(false);
  assert.doesNotMatch(pkm.innerHTML, /data-v="\/work\/weird"[^>]*data-dir-blocked="1"/, 'executors 非数组时不应灰掉');
  assert.equal(h.phoneDirBlock('/work/weird', 'claude'), '', 'executors 非数组时不应在发送前拦下');
  h.CM.dir = '/work/weird';
  sent.length = 0;
  await h.send();
  assert.deepEqual(sent.map((x) => x.action), ['create', 'send'], 'executors 非数组应放行交给电脑判断');

  // 3) 正常 phoneDirs 拦截时也顺手刷新列表
  h.changeSession(''); h.CM.exec = 'claude'; h.CM.dir = '/work/agy-only';
  h.syncDraft(); t.disabled = false; t.value = '会被拦';
  listCalls = 0; sent.length = 0;
  await h.send();
  assert.equal(sent.length, 0);
  assert.equal(listCalls, 1, '正常拦截时也要刷新列表免得列表过期挡死');

  // 4) 拒绝理由框的 Esc 与回车
  sent.length = 0;
  h.CM.id = s1;
  h.CM.sess = detail(s1, {
    executor: 'claude',
    pendingApproval: { aid: 'ap-key', kind: 'execute', tool: 'Bash', title: '运行命令', command: 'npm test' },
  });
  h.add('cm-stream');
  const reqBox = h.add('cm-request');
  let toggleFocused = false;
  const toggleEl = { focus() { toggleFocused = true; } };
  const origQs = h.ctx.document.querySelector.bind(h.ctx.document);
  h.ctx.document.querySelector = (sel) => (sel === '#cm-request [data-cm="reject-reason-toggle"]' ? toggleEl : origQs(sel));

  h.CM.rejectWhyAid = 'ap-key';
  h.CM.rejectWhyText = '先不跑';
  h.paintPad();
  assert.match(reqBox.innerHTML, /id="cm-rej-reason"/);
  const escEv = { key: 'Escape', target: { id: 'cm-rej-reason', value: '先不跑' }, preventDefault() {}, stopPropagation() {} };
  h.events.keydown.forEach((fn) => fn(escEv));
  assert.equal(h.CM.rejectWhyAid, '', 'Esc 应收起拒绝理由框');
  assert.equal(h.CM.rejectWhyText, '', 'Esc 应清空理由文本');
  assert.equal(toggleFocused, true, 'Esc 后焦点应回到说明原因按钮');
  assert.doesNotMatch(reqBox.innerHTML, /id="cm-rej-reason"/);

  // 重新展开并按 Enter 直接提交拒绝（带 reason）
  h.CM.rejectWhyAid = 'ap-key';
  h.paintPad();
  const rejBtn = { dataset: { cm: 'approve', id: s1, request: 'ap-key', version: String(h.CM.version), v: 'reject', withReason: '1' } };
  const card = { querySelector: () => rejBtn };
  const enterEv = {
    key: 'Enter',
    target: { id: 'cm-rej-reason', value: '回车提交的理由', closest: (sel) => (sel === '.cm-card' ? card : null) },
    preventDefault() {},
    stopPropagation() {},
  };
  h.events.keydown.forEach((fn) => fn(enterEv));
  await pause();
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], { id: s1, action: 'approve', aid: 'ap-key', decision: 'reject', reason: '回车提交的理由' });
});

test('M2 补修 I 复核回归：create 已成 send 在途进新会话不重复发、在途重载只在新会话恢复、executors 非字符串元素不灰不拦、离开新建页失败提示带名且可点过去', async () => {
  const sent = [];
  let createGate = null, sendGate = null;
  const sessMsgs = new Map([[s1, []], [s2, []]]);
  const sharedMem = new Map();
  const sharedStorage = {
    getItem: (k) => (sharedMem.has(k) ? sharedMem.get(k) : null),
    setItem: (k, v) => sharedMem.set(k, String(v)),
    removeItem: (k) => sharedMem.delete(k),
  };
  const makePhone = () => {
    const h = code((k, body) => {
      if (body) {
        sent.push(JSON.parse(JSON.stringify(body)));
        if (body.action === 'create') {
          if (createGate) return createGate.promise;
          return detail(s2, { title: '修导航栏', permMode: 'ask', cwd: body.cwd, executor: body.executor });
        }
        if (body.action === 'send') {
          if (sendGate) return sendGate.promise;
          const list = sessMsgs.get(body.id) || [];
          list.push({ n: list.length + 1, role: 'user', text: body.text, messageKey: body.messageKey, t: Date.now() });
          sessMsgs.set(body.id, list);
          return { id: body.id };
        }
      }
      if (k === 'caps') return { executors: [{ id: 'claude', available: true }, { id: 'agy', available: true }, { id: 'codex', available: true }] };
      if (k === 'envs') return envs;
      if (k.startsWith('session?')) {
        const id = k.includes(s2) ? s2 : s1;
        return detail(id, { title: id === s2 ? '修导航栏' : '旧会话', msgs: sessMsgs.get(id) || [], queue: [], turns: [], upd: Date.now() });
      }
    }, { LoopPhone: { can: () => true }, sessionStorage: sharedStorage }, true);
    h.add('cm');
    h.add('lp-pg', { querySelector: (sel) => (sel === '#cm' ? h.elements.get('cm') : null) });
    h.add('cm-pad', { scrollHeight: 400, clientHeight: 400, scrollTop: 0 });
    h.add('cm-stream');
    h.add('cm-request');
    const t = editor(h, '', '');
    h.CM.caps = { executors: [{ id: 'claude', available: true }, { id: 'agy', available: true }, { id: 'codex', available: true }] };
    h.CM.capsEnv = 'local';
    h.CM.capsAt = Date.now();
    h.CM.envs = envs;
    h.CM.env = 'local';
    h.CM.dir = '/work/demo';
    h.CM.exec = 'codex';
    h.CM.perm = 'ask';
    h.ctx.LPT.showPage = (pg) => { if (pg === 'code') { h.syncDraft(); h.paintPad(); } };
    return { h, t };
  };

  // 1) create 成功、send 还在途时，用户回列表点进这个新会话：有发送中气泡、输入框为空、成功后不残留、再发不重复
  {
    sent.length = 0;
    sharedMem.clear();
    sessMsgs.set(s2, []);
    const { h, t } = makePhone();
    const pad = h.elements.get('cm-pad');
    const stream = h.elements.get('cm-stream');
    t.value = '只发一遍这句';
    createGate = deferred();
    sendGate = deferred();
    const p = h.send();
    createGate.resolve(detail(s2, { title: '修导航栏', permMode: 'ask', cwd: '/work/demo', executor: 'codex' }));
    createGate = null;
    await pause(); await pause();
    // 此时 create 已成功，send 仍在途
    assert.deepEqual(sent.map((x) => x.action), ['create', 'send']);
    const firstKey = sent[1].messageKey;
    // 用户回列表再点进新会话 s2
    h.ctx.lpCode.openSess(s2);
    await pause();
    assert.equal(h.CM.id, s2);
    assert.equal(t.value, '', 'create 已成 send 在途时进入新会话，输入框必须保持为空，不能把原文当重载恢复塞回去');
    assert.equal(h.ux.draftGet('code:' + s2), '', '新会话草稿不应被塞回原文');
    assert.match(pad.innerHTML + stream.innerHTML, /data-cm-sending="1"/, '进入新会话应看到发送中气泡');
    assert.match(pad.innerHTML + stream.innerHTML, /只发一遍这句/);
    // send 成功后：气泡换成正式消息、输入框和草稿均不残留，再点发送不会重复发第二遍
    sessMsgs.get(s2).push({ n: 1, role: 'user', text: '只发一遍这句', messageKey: firstKey, t: Date.now() });
    sendGate.resolve({ id: s2 });
    sendGate = null;
    await p;
    assert.equal(t.value, '', 'send 成功后新会话输入框不应残留原文');
    assert.equal(h.ux.draftGet('code:' + s2), '', 'send 成功后新会话草稿不应残留原文');
    assert.doesNotMatch(stream.innerHTML, /data-cm-sending="1"/);
    assert.match(stream.innerHTML, /只发一遍这句/);
    sent.length = 0;
    await h.send();
    assert.equal(sent.length, 0, '成功后输入框为空，再点发送不能重复发');
  }

  // 2) 新建会话 send 在途时整页重载：新建页不恢复，只在已建好的会话里恢复原文并沿用原 key，重发不再 create
  {
    sent.length = 0;
    sharedMem.clear();
    sessMsgs.set(s2, []);
    const inst1 = makePhone();
    inst1.t.value = '在途重载只在新会话恢复';
    createGate = deferred();
    sendGate = deferred();
    const hanging = inst1.h.send();
    createGate.resolve(detail(s2, { title: '修导航栏', permMode: 'ask', cwd: '/work/demo', executor: 'codex' }));
    createGate = null;
    await pause(); await pause();
    const origKey = sent.find((x) => x.action === 'send').messageKey;
    assert.ok(origKey);

    // 模拟整页重载：全新实例共享同一个 sessionStorage
    sendGate = null;
    sent.length = 0;
    const inst2 = makePhone();
    inst2.t.dataset.dk = '';
    inst2.h.CM.id = '';
    inst2.h.syncDraft();
    assert.equal(inst2.t.value, '', 'send 在途重载后新建页不得恢复原文');
    assert.equal(inst2.h.ux.draftGet('code:new'), '', '新建页草稿应保持为空');

    // 打开已建好的会话 s2：恢复原文并沿用原 messageKey
    inst2.h.changeSession(s2);
    inst2.h.CM.sess = detail(s2, { title: '修导航栏', msgs: [], turns: [] });
    inst2.h.syncDraft();
    assert.equal(inst2.t.value, '在途重载只在新会话恢复', '重载后应在已建好的会话里恢复原文');
    await inst2.h.send();
    assert.deepEqual(sent.map((x) => x.action), ['send'], '从已建会话重发不得再 create');
    assert.equal(sent[0].id, s2);
    assert.equal(sent[0].messageKey, origKey, '重发必须沿用原来的 messageKey');
    void hanging;
  }

  // 3) phoneDirs 某项的 executors 是数组但元素不是字符串：按「不知道」处理，不灰、不拦，交给电脑判断
  {
    sent.length = 0;
    sharedMem.clear();
    const { h, t } = makePhone();
    const pkm = h.add('cm-pkm', { offsetWidth: 260, offsetHeight: 200, scrollHeight: 200 });
    const envBtn = h.add('cm-env-pick', { dataset: { v: 'env' }, title: '环境', getBoundingClientRect: () => ({ left: 10, top: 200, bottom: 244, width: 140 }) });
    h.CM.exec = 'claude';
    h.CM.phoneDirs = [
      { dir: '/work/obj-exec', name: '对象元素目录', executors: [{ id: 'agy' }] },
      { dir: '/work/mix-exec', name: '混合元素目录', executors: ['agy', 123] },
      { dir: '/work/agy-only', name: '反重力目录', executors: ['agy'] },
    ];
    h.CM.menu = 'env'; h.CM.anchor = envBtn;
    h.renderMenu(false);
    assert.doesNotMatch(pkm.innerHTML, /data-v="\/work\/obj-exec"[^>]*data-dir-blocked="1"/, 'executors 含对象元素时不应灰掉');
    assert.doesNotMatch(pkm.innerHTML, /data-v="\/work\/mix-exec"[^>]*data-dir-blocked="1"/, 'executors 含非字符串元素时不应灰掉');
    assert.match(pkm.innerHTML, /data-v="\/work\/agy-only"[^>]*data-dir-blocked="1"/, '合法字符串数组仍正常灰掉');
    assert.equal(h.phoneDirBlock('/work/obj-exec', 'claude'), '', '对象元素目录不应在发送前拦下');
    assert.equal(h.phoneDirBlock('/work/mix-exec', 'claude'), '', '非字符串元素目录不应在发送前拦下');
    h.CM.dir = '/work/obj-exec';
    t.value = '交给电脑判断';
    await h.send();
    assert.deepEqual(sent.map((x) => x.action), ['create', 'send'], '元素不是字符串时应放行交给电脑判断');
  }

  // 4) 人已离开新建页、之后发送失败：提示说清会话已建好、带会话名、字放在该会话输入框里，点提示能过去
  {
    sent.length = 0;
    sharedMem.clear();
    const { h, t } = makePhone();
    const toastEls = [];
    h.add('toasts', { append(el) { toastEls.push(el); } });
    const origCreate = h.ctx.document.createElement;
    h.ctx.document.createElement = (tag) => {
      const el = origCreate(tag);
      const listeners = {};
      el.addEventListener = (ev, fn) => { (listeners[ev] ||= []).push(fn); };
      el.fire = (ev, payload) => (listeners[ev] || []).forEach((fn) => fn(payload));
      return el;
    };
    t.value = '离开后失败的这句';
    createGate = deferred();
    sendGate = deferred();
    const p = h.send();
    createGate.resolve(detail(s2, { title: '修导航栏', permMode: 'ask', cwd: '/work/demo', executor: 'codex' }));
    createGate = null;
    await pause(); await pause();
    // 用户离开新建页去看旧会话 s1
    h.changeSession(s1);
    h.CM.sess = detail(s1, { title: '旧会话' });
    h.syncDraft();
    sendGate.reject(Object.assign(new Error('网络中断'), { status: 502 }));
    sendGate = null;
    await p;

    assert.equal(toastEls.length, 1, '应弹出一条可点击的提示');
    const toastEl = toastEls[0];
    assert.match(toastEl.className, /cm-toast-go/);
    assert.match(toastEl.innerHTML, /会话「修导航栏」已建好/, '提示应说明会话已建好并带会话名');
    assert.match(toastEl.innerHTML, /放进这个会话的输入框/, '提示应说明那句话放到了该会话输入框里');
    assert.match(toastEl.innerHTML, /data-cm="toast-open"[^>]*data-v="csNext22"/);
    assert.doesNotMatch(toastEl.innerHTML.replace(/<[^>]+>/g, ' '), /local-pc|proj\.|recipe|spec|relay|RPC|tier|phoneBlock|ACP/i);

    // 点提示能直接打开已建好的会话 s2，并看到放回输入框的那句话
    toastEl.fire('click', { stopPropagation() {} });
    assert.equal(h.CM.id, s2, '点提示后应切到已建好的新会话');
    assert.equal(t.value, '离开后失败的这句', '切过去后输入框里应是刚才没发出的那句话');
  }
});

test('安全撤回 S2：回到这里与编辑重来确认框（restore/merge/conflicts/仅冲突）、overwrite 勾选与手机无勾选', async () => {
  const mkSess = (extra = {}) => detail(s1, {
    upd: 42, canRevert: true, turnsCount: 2, totalMsgs: 4,
    msgs: [{ n: 1, role: 'user', text: '第一句' }, { n: 2, role: 'assistant', text: '答复' }],
    turns: [{ n: 1, changedFiles: [{ path: 'a.js', st: 'M' }] }],
    ...extra,
  });
  const runCase = async ({ mode, preview, answer, phone = false }) => {
    let asked = null;
    const calls = [];
    const h = code((k, body) => {
      if (k.startsWith('rewind-preview')) return { userMsgN: 1, removedMsgs: 2, removedTurns: 1, canRevert: true, ...preview };
      if (k === 'revert') { calls.push(body); return { ok: true }; }
      if (k.startsWith('session?')) return mkSess();
      if (k === 'sessions') return { list: [] };
    }, { ask: async (title, opts) => { asked = { title, ...opts }; return answer; } }, phone);
    h.CM.id = s1;
    h.CM.sess = mkSess();
    h.add('cm-input', { value: '' });
    if (mode === 'edit') {
      h.CM.editN = 1;
      h.add('cm-edit', { value: '改写后的第一句' });
      await h.editSave(1);
    } else {
      await h.rewind(1);
    }
    return { asked, calls, h };
  };

  // 1) 只有 restore：照旧列出，无 merge 标注、无冲突段、无 overwrite 勾选，老接口缺 how 也一致
  for (const files of [[{ path: 'a.js', st: 'M', how: 'restore' }], [{ path: 'a.js', st: 'M' }]]) {
    const r = await runCase({ mode: 'rewind', preview: { files }, answer: {} });
    assert.match(r.asked.html, /这些文件会退回到这条消息发出之前/);
    assert.match(r.asked.html, /M a\.js/);
    assert.doesNotMatch(r.asked.html, /别处也改过|默认不动|文件都不会动/);
    assert.equal(r.asked.fields, undefined);
    assert.equal(r.calls.length, 1);
    assert.equal(Object.hasOwn(r.calls[0], 'overwrite'), false);
  }

  // 2) 带 merge：merge 文件后标「别处也改过，只撤本会话的改动」，restore 文件不标
  for (const mode of ['rewind', 'edit']) {
    const r = await runCase({
      mode,
      preview: { files: [{ path: 'a.js', st: 'M', how: 'restore' }, { path: 'b.js', st: 'M', how: 'merge' }] },
      answer: mode === 'edit' ? { rf: true } : {},
    });
    assert.match(r.asked.html, /M a\.js<\/li>/);
    assert.match(r.asked.html, /M b\.js（别处也改过，只撤本会话的改动）<\/li>/);
    assert.doesNotMatch(r.asked.html, /默认不动|要强行退回请到电脑上操作/);
  }

  // 3) 带 conflicts：另起一段 + 默认不勾勾选框；不勾不带 overwrite，勾了才带 overwrite
  for (const mode of ['rewind', 'edit']) {
    const preview = {
      files: [{ path: 'a.js', st: 'M', how: 'restore' }],
      conflicts: [{ path: 'c.js', st: 'M', why: '同一处被别处改过' }, { path: 'd.js', st: 'A', why: '这一轮缺快照' }],
    };
    const unchecked = await runCase({ mode, preview, answer: mode === 'edit' ? { rf: true, overwrite: false } : { overwrite: false } });
    assert.match(unchecked.asked.html, /这几个文件之后被别处改过，和本会话的改动分不开，默认不动：/);
    assert.match(unchecked.asked.html, /M c\.js（同一处被别处改过）/);
    assert.match(unchecked.asked.html, /A d\.js（这一轮缺快照）/);
    const owField = unchecked.asked.fields.find((f) => f.name === 'overwrite');
    assert.ok(owField, '电脑端有冲突时必须提供强行退回勾选框');
    assert.equal(owField.type, 'checkbox');
    assert.equal(owField.label, '这几个也强行退回（会丢掉别处的改动）');
    assert.equal(owField.value, false, '默认必须不勾');
    assert.equal(Object.hasOwn(unchecked.calls[0], 'overwrite'), false, '不勾时请求不能带 overwrite');
    assert.doesNotMatch(unchecked.asked.html.replace(/<[^>]+>/g, ' '), /\b(?:overwrite|conflicts|merge|restore|expectUpd|kept|undo)\b/i);

    const checked = await runCase({ mode, preview, answer: mode === 'edit' ? { rf: true, overwrite: true } : { overwrite: true } });
    assert.deepEqual(checked.calls[0].overwrite, ['c.js', 'd.js'], '勾了之后请求里必须带所有冲突路径');
  }

  // 4) 只有冲突、没有会退回的文件：说清「文件都不会动，只退对话记录」，勾与不勾同样生效
  for (const mode of ['rewind', 'edit']) {
    const preview = { files: [], conflicts: [{ path: 'only.js', st: 'M', why: '改了同一行' }] };
    const noOw = await runCase({ mode, preview, answer: { overwrite: false } });
    assert.match(noOw.asked.html, /文件都不会动，只退对话记录/);
    assert.match(noOw.asked.html, /这几个文件之后被别处改过，和本会话的改动分不开，默认不动：/);
    assert.match(noOw.asked.html, /M only\.js（改了同一行）/);
    assert.equal(noOw.asked.fields.length, 1);
    assert.equal(noOw.asked.fields[0].value, false);
    assert.equal(Object.hasOwn(noOw.calls[0], 'overwrite'), false);

    const withOw = await runCase({ mode, preview, answer: { overwrite: true } });
    assert.deepEqual(withOw.calls[0].overwrite, ['only.js']);
    assert.equal(withOw.calls[0].revertFiles, true);
  }

  // 5) 手机模式：不出勾选框，改成「要强行退回请到电脑上操作」，且请求绝不带 overwrite
  for (const preview of [
    { files: [{ path: 'a.js', st: 'M', how: 'restore' }], conflicts: [{ path: 'c.js', st: 'M', why: '冲突' }] },
    { files: [], conflicts: [{ path: 'c.js', st: 'M', why: '冲突' }] },
  ]) {
    const ph = await runCase({ mode: 'rewind', preview, answer: { overwrite: true }, phone: true });
    assert.equal(ph.asked.fields, undefined, '手机模式不得出现强行退回勾选框');
    assert.match(ph.asked.html, /要强行退回请到电脑上操作/);
    assert.equal(Object.hasOwn(ph.calls[0], 'overwrite'), false, '手机模式请求不得带 overwrite');
    if (!preview.files.length) assert.match(ph.asked.html, /文件都不会动，只退对话记录/);
  }
});

test('安全撤回 S2：撤回成功提示（带 kept、带 undo 按钮、都不带）与点击提示按钮找回', async () => {
  const runRewind = async (reply) => {
    const toastEls = [], calls = [];
    let undoAsked = 0;
    const h = code((k, body) => {
      if (k.startsWith('rewind-preview')) return { userMsgN: 1, removedMsgs: 2, removedTurns: 1, canRevert: true, files: [{ path: 'a.js', st: 'M' }] };
      if (k === 'revert') {
        calls.push(body);
        if (body.action === 'rewind-undo') return { ok: true, restoredFiles: ['a.js'], kept: [] };
        return reply;
      }
      if (k.startsWith('session?')) return detail(s1, { upd: 55, canRevert: true, undo: reply?.undo || null });
      if (k === 'sessions') return { list: [] };
    }, {
      ask: async (title) => {
        if (title.includes('找回')) undoAsked++;
        return {};
      },
    });
    h.CM.id = s1;
    h.CM.sess = detail(s1, { upd: 42, canRevert: true, turnsCount: 1, totalMsgs: 2, msgs: [{ n: 1, role: 'user', text: '旧话' }] });
    h.add('cm-input', { value: '' });
    h.add('toasts', { append(el) { toastEls.push(el); } });
    await h.rewind(1);
    return { h, toastEls, calls, getUndoAsked: () => undoAsked };
  };

  // 1) 都不带（老接口兼容）
  {
    const { h, toastEls } = await runRewind({ ok: true });
    assert.equal(toastEls.length, 0);
    assert.deepEqual(h.notices.at(-1), ['已回到这条消息之前。', 'ok']);
  }

  // 2) 只带 kept
  {
    const { h, toastEls } = await runRewind({ ok: true, kept: [{ path: 'c.js', why: '第 1 轮之后被改过' }, { path: 'd.js', why: '符号链接不自动撤回' }] });
    assert.equal(toastEls.length, 0);
    assert.match(h.notices.at(-1)[0], /2 个文件没动：c\.js（第 1 轮之后被改过）、d\.js（符号链接不自动撤回）。/);
    assert.equal(h.notices.at(-1)[1], 'ok');
  }

  // 3) 带 undo（以及同时带 kept）+ 点提示里的找回按钮发 rewind-undo 且带最新 expectUpd
  {
    const { h, toastEls, calls, getUndoAsked } = await runRewind({
      ok: true,
      kept: [{ path: 'c.js', why: '第 1 轮之后被改过' }],
      undo: { at: Date.now(), files: 2 },
      session: detail(s1, { upd: 55, canRevert: true, undo: { at: Date.now(), files: 2 } }),
    });
    assert.equal(toastEls.length, 1, '带 undo 时应在 #toasts 里渲染带按钮的提示');
    const html = toastEls[0].innerHTML;
    assert.match(html, /1 个文件没动：c\.js（第 1 轮之后被改过）/);
    assert.match(html, /data-cm="rewind-undo"/);
    assert.match(html, /撤错了？把文件找回来/);
    // 模拟点击提示里的按钮（走 document 委托监听）
    const fakeBtn = { dataset: { cm: 'rewind-undo', id: s1 }, getAttribute: () => null, closest: (sel) => (sel === '.cm-toast-undo' ? toastEls[0] : null) };
    h.events.click.forEach((fn) => fn({ target: { closest: (sel) => (sel === '[data-cm]' ? fakeBtn : null) } }));
    await pause(); await pause();
    assert.equal(getUndoAsked(), 1, '点按钮后应先弹确认框');
    const undoCall = calls.find((c) => c.action === 'rewind-undo');
    assert.ok(undoCall, '确认后应发 rewind-undo');
    assert.equal(undoCall.expectUpd, 55, '应带撤回后的最新 expectUpd');
  }
});

test('安全撤回 S2：改动面板常驻找回入口（有 undo 才出现、发 rewind-undo 带 expectUpd、全部找回与部分没动提示）', async () => {
  // 1) 没有 undo 时不出现；有 undo 时出现「找回上次撤回前的文件（N 个）」
  {
    const h = code(() => ({ scope: 'session', isGit: true, canRevert: true, fileList: [] }));
    h.CM.id = s1;
    h.CM.tab = 'changes';
    h.CM.sess = detail(s1, { upd: 10, canRevert: true });
    h.CM.view.key = h.viewKey(h.CM.sess, h.CM.view);
    h.CM.view.data = { scope: 'session', isGit: true, canRevert: true, fileList: [] };
    assert.doesNotMatch(h.changesTab(), /rewind-undo|找回上次撤回前的文件/, '无 undo 时不应出现找回入口');

    h.CM.sess = detail(s1, { upd: 11, canRevert: true, undo: { at: Date.now(), files: 3 } });
    h.CM.view.key = h.viewKey(h.CM.sess, h.CM.view);
    const html = h.changesTab();
    assert.match(html, /data-cm="rewind-undo"/);
    assert.match(html, /找回上次撤回前的文件（3 个）/);
    assert.match(html, /data-upd="11"/);
  }

  // 2) 点击发 rewind-undo 且带 expectUpd：全部找回 vs 部分没动两种提示，并刷新改动、清掉 undo
  for (const [reply, expectRe] of [
    [{ ok: true, restoredFiles: ['a.js', 'b.js'], kept: [] }, /已找回 2 个文件。$/],
    [{ ok: true, restoredFiles: [{ path: 'a.js', action: 'restored' }], kept: [{ path: 'b.js', why: '撤回后又被改过' }, { path: 'c.js', why: '撤回后又被改过' }] }, /已找回 1 个文件，2 个文件没动：b\.js（撤回后又被改过）、c\.js（撤回后又被改过）。$/],
  ]) {
    const calls = [];
    let sessReloaded = 0;
    const h = code((k, body) => {
      if (k === 'revert') { calls.push(body); return reply; }
      if (k.startsWith('session?')) { sessReloaded++; return detail(s1, { upd: 12, canRevert: true, undo: null }); }
    }, { ask: async () => ({}) });
    h.CM.id = s1;
    h.CM.tab = 'changes';
    h.CM.sess = detail(s1, { upd: 11, canRevert: true, undo: { at: Date.now(), files: 3 } });
    h.CM.view.key = h.viewKey(h.CM.sess, h.CM.view);
    h.CM.view.data = { scope: 'session', isGit: true, canRevert: true, fileList: [] };
    await h.rewindUndo({ dataset: { id: s1, upd: '11' } });
    assert.equal(calls.length, 1);
    assert.deepEqual({ ...calls[0] }, { action: 'rewind-undo', id: s1, expectUpd: 11 });
    assert.match(h.notices.at(-1)[0], expectRe);
    assert.equal(h.notices.at(-1)[1], 'ok');
    assert.equal(h.CM.view.key, '', '成功后应清空 view 缓存以刷新改动');
    assert.equal(sessReloaded, 1, '成功后应重读会话详情');
    assert.doesNotMatch(h.changesTab(), /data-cm="rewind-undo"/, '找回后应清掉 undo 入口');
  }
});

test('安全撤回 S2：撤销这一轮确认框文案与 409 冲突清单提示（1 个、5 个、7 个）', async () => {
  const runTurn = async (err) => {
    let asked = null;
    const h = code((k, body) => {
      if (k === 'revert' && body?.action === 'revert-turn') return Promise.reject(err);
      if (k.startsWith('session?')) return detail(s1, { upd: 9, canRevert: true });
    }, { ask: async (title, opts) => { asked = { title, ...opts }; return {}; } });
    const s = detail(s1, { upd: 9, canRevert: true, turnsCount: 1, totalMsgs: 2, turns: [{ n: 1, changedFiles: [{ path: 'a.js', st: 'M' }] }] });
    h.CM.id = s1;
    h.CM.sess = s;
    h.CM.tab = 'changes';
    const V = h.CM.view;
    V.scope = 'turn'; V.turn = '1'; V.key = h.viewKey(s, V);
    V.data = { isGit: true, canRevert: true, fileList: s.turns[0].changedFiles };
    const b = { dataset: { id: s1, upd: '9', version: String(h.CM.version), scope: 'turn' } };
    await h.revertTurn('1', b);
    return { asked, notice: h.notices.at(-1) };
  };

  // 1 个冲突（app.js 的 e.data.conflicts 形状）
  const r1 = await runTurn(Object.assign(new Error('冲突'), { status: 409, data: { conflicts: ['src/a.js'] } }));
  assert.match(r1.asked.html, /别处也改过的文件会尽量只撤这一轮的改动；分不开的会提示冲突，这时一个都不动。/);
  assert.doesNotMatch(r1.asked.html, /之后别的轮次也改过同一个文件的话/);
  assert.equal(r1.notice[1], 'err');
  assert.match(r1.notice[0], /src\/a\.js/);
  assert.doesNotMatch(r1.notice[0], /等 \d+ 个/);

  // 5 个冲突（全部列出，不写「等 N 个」）
  const five = ['f1.js', 'f2.js', 'f3.js', 'f4.js', 'f5.js'];
  const r5 = await runTurn(Object.assign(new Error('冲突'), { status: 409, data: { conflicts: five } }));
  assert.match(r5.notice[0], /f1\.js、f2\.js、f3\.js、f4\.js、f5\.js/);
  assert.doesNotMatch(r5.notice[0], /等 5 个/);

  // 7 个冲突（只列前 5 个 + 「等 7 个」，兼容直接挂在 e.conflicts 上）
  const seven = ['f1.js', 'f2.js', 'f3.js', 'f4.js', 'f5.js', 'f6.js', 'f7.js'];
  const r7 = await runTurn(Object.assign(new Error('冲突'), { status: 409, conflicts: seven }));
  assert.match(r7.notice[0], /f1\.js、f2\.js、f3\.js、f4\.js、f5\.js 等 7 个/);
  assert.doesNotMatch(r7.notice[0], /f6\.js|f7\.js/);
});

test('安全撤回 S2：文件名和原因含 HTML 特殊字符时只按纯文本转义，不被当成标签', async () => {
  const xssFile = '<img src=x onerror=alert(1)>&"a".js';
  const xssWhy = '<script>boom()</script>';
  let asked = null;
  const h = code((k) => {
    if (k.startsWith('rewind-preview')) {
      return {
        userMsgN: 1, removedMsgs: 2, removedTurns: 1, canRevert: true,
        files: [{ path: xssFile, st: 'M', how: 'merge' }],
        conflicts: [{ path: '<b>conflict.js</b>', st: 'A', why: xssWhy }],
      };
    }
    if (k === 'revert') return { ok: true, undo: { at: Date.now(), files: 1 } };
    if (k.startsWith('session?')) return detail(s1, { upd: 1, canRevert: true });
  }, { ask: async (title, opts) => { asked = { title, ...opts }; return null; } });
  h.CM.id = s1;
  h.CM.sess = detail(s1, { upd: 1, canRevert: true, turnsCount: 1, totalMsgs: 2, msgs: [{ n: 1, role: 'user', text: 'hi' }] });
  h.add('cm-input', { value: '' });
  await h.rewind(1);
  assert.doesNotMatch(asked.html, /<img\b|<script\b|<b>conflict/i, '接口返回的文件名和原因绝不能原样拼进 HTML');
  assert.match(asked.html, /&lt;img src=x onerror=alert\(1\)&gt;&amp;&quot;a&quot;\.js/);
  assert.match(asked.html, /&lt;b&gt;conflict\.js&lt;\/b&gt;（&lt;script&gt;boom\(\)&lt;\/script&gt;）/);
});

test('安全撤回 S2 回归 #1：冲突清单超过 12 个时完整展示（不截断），非冲突退回清单仍只列前 12 个', async () => {
  const conflicts15 = Array.from({ length: 15 }, (_, i) => ({ path: `conflict-${i + 1}.js`, st: 'M', why: `原因${i + 1}` }));
  const files15 = Array.from({ length: 15 }, (_, i) => ({ path: `normal-${i + 1}.js`, st: 'M', how: 'restore' }));
  let asked = null;
  const calls = [];
  const h = code((k, body) => {
    if (k.startsWith('rewind-preview')) return { userMsgN: 1, removedMsgs: 2, removedTurns: 1, canRevert: true, files: files15, conflicts: conflicts15 };
    if (k === 'revert') { calls.push(body); return { ok: true }; }
    if (k.startsWith('session?')) return detail(s1, { upd: 43, canRevert: true });
    if (k === 'sessions') return { list: [] };
  }, { ask: async (title, opts) => { asked = { title, ...opts }; return { overwrite: true }; } });
  h.CM.id = s1;
  h.CM.sess = detail(s1, { upd: 42, canRevert: true, turnsCount: 1, totalMsgs: 2, msgs: [{ n: 1, role: 'user', text: 'hi' }] });
  h.add('cm-input', { value: '' });
  await h.rewind(1);
  // 全部 15 个冲突文件都必须展示，第 13~15 个不能漏掉
  for (let i = 1; i <= 15; i++) assert.match(asked.html, new RegExp(`M conflict-${i}\\.js（原因${i}）`), `应展示第 ${i} 个冲突文件`);
  // 非冲突文件清单仍保留前 12 个 + 「…还有 3 个」
  assert.match(asked.html, /M normal-12\.js/);
  assert.doesNotMatch(asked.html, /M normal-13\.js/);
  assert.match(asked.html, /…还有 3 个/);
  assert.equal(calls[0].overwrite.length, 15);
  assert.equal(calls[0].overwrite[14], 'conflict-15.js');
});

test('安全撤回 S2 回归 #2：只有冲突且未勾选强行退回（及手机端）时，rewind 与 editSave 均发 revertFiles: false', async () => {
  for (const mode of ['rewind', 'edit']) {
    for (const phone of [false, true]) {
      const calls = [];
      const h = code((k, body) => {
        if (k.startsWith('rewind-preview')) return { userMsgN: 1, removedMsgs: 2, removedTurns: 1, canRevert: true, files: [], conflicts: [{ path: 'only.js', st: 'M', why: '冲突' }] };
        if (k === 'revert') { calls.push(body); return { ok: true }; }
        if (k.startsWith('session?')) return detail(s1, { upd: 43, canRevert: true });
        if (k === 'sessions') return { list: [] };
      }, { ask: async () => (phone ? {} : { overwrite: false }) }, phone);
      h.CM.id = s1;
      h.CM.sess = detail(s1, { upd: 42, canRevert: true, turnsCount: 1, totalMsgs: 2, msgs: [{ n: 1, role: 'user', text: '原话' }] });
      h.add('cm-input', { value: '' });
      if (mode === 'edit') {
        h.CM.editN = 1;
        h.add('cm-edit', { value: '改后' });
        await h.editSave(1);
      } else {
        await h.rewind(1);
      }
      assert.equal(calls.length, 1);
      assert.equal(calls[0].revertFiles, false, `${mode} phone=${phone} 仅冲突未强行退回时必须发 revertFiles: false`);
      assert.equal(Object.hasOwn(calls[0], 'overwrite'), false);
    }
  }
});

test('安全撤回 S2 回归 #3：找回按钮与常驻入口绑定 undo.at，连续两次撤回后旧按钮提示已被覆盖且不执行', async () => {
  const t1 = 1734250001000, t2 = 1734250002000;
  const toastEls = [], calls = [];
  let undoAsked = 0, step = 0;
  const h = code((k, body) => {
    if (k.startsWith('rewind-preview')) return { userMsgN: 1, removedMsgs: 2, removedTurns: 1, canRevert: true, files: [{ path: 'a.js', st: 'M' }] };
    if (k === 'revert') {
      calls.push(body);
      if (body.action === 'rewind') {
        step++;
        const at = step === 1 ? t1 : t2;
        return { ok: true, undo: { at, files: ['a.js'] }, session: detail(s1, { upd: 50 + step, canRevert: true, turnsCount: 1, totalMsgs: 2, msgs: [{ n: 1, role: 'user', text: '旧话' }], undo: { at, files: 1 } }) };
      }
      return { ok: true, kept: [] };
    }
    if (k.startsWith('session?')) return detail(s1, { upd: 50 + step, canRevert: true, turnsCount: 1, totalMsgs: 2, msgs: [{ n: 1, role: 'user', text: '旧话' }], undo: { at: step === 1 ? t1 : t2, files: 1 } });
    if (k === 'sessions') return { list: [] };
  }, {
    ask: async (title) => {
      if (title.includes('找回')) undoAsked++;
      return {};
    },
  });
  h.CM.id = s1;
  h.CM.sess = detail(s1, { upd: 50, canRevert: true, turnsCount: 1, totalMsgs: 2, msgs: [{ n: 1, role: 'user', text: '旧话' }] });
  h.add('cm-input', { value: '' });
  h.add('toasts', { append(el) { toastEls.push(el); } });

  await h.rewind(1);
  assert.match(toastEls[0].innerHTML, new RegExp(`data-undo-at="${t1}"`), '第一次撤回提示按钮应绑定 t1');
  assert.match(h.changesTab(), new RegExp(`data-undo-at="${t1}"`), '常驻入口应带当时 undo.at');

  // 第二次撤回覆盖存底为 t2
  h.elements.get('cm-input').value = '';
  await h.rewind(1);
  assert.match(toastEls[1].innerHTML, new RegExp(`data-undo-at="${t2}"`), '第二次撤回提示按钮应绑定 t2');

  // 点击第一次撤回的旧提示按钮 -> 提示已被覆盖，不弹确认框也不发请求
  let removedFirst = false;
  toastEls[0].remove = () => { removedFirst = true; };
  const staleBtn = { dataset: { cm: 'rewind-undo', id: s1, undoAt: String(t1) }, getAttribute: () => null, closest: (sel) => (sel === '.cm-toast-undo' ? toastEls[0] : null) };
  h.events.click.forEach((fn) => fn({ target: { closest: (sel) => (sel === '[data-cm]' ? staleBtn : null) } }));
  await pause(); await pause();
  assert.equal(undoAsked, 0, '过期存底按钮不能弹确认框');
  assert.equal(calls.filter((c) => c.action === 'rewind-undo').length, 0, '过期存底按钮不能发 rewind-undo');
  assert.match(h.notices.at(-1)[0], /这份存底已经被后一次撤回覆盖/);
  assert.equal(removedFirst, true);

  // 确认框打开后、点确认前存底被覆盖 -> 点确认也不执行
  const dAsk = deferred();
  const h2Calls = [];
  const h2 = code((k, body) => {
    if (k === 'revert') { h2Calls.push(body); return { ok: true, kept: [] }; }
  }, { ask: () => dAsk.promise });
  h2.CM.id = s1;
  h2.CM.sess = detail(s1, { upd: 60, canRevert: true, undo: { at: t1, files: 2 } });
  const p = h2.rewindUndo({ dataset: { id: s1, upd: '60', undoAt: String(t1) } });
  await pause();
  h2.CM.sess = detail(s1, { upd: 61, canRevert: true, undo: { at: t2, files: 1 } });
  dAsk.resolve({});
  await p;
  assert.equal(h2Calls.length, 0, '确认期间存底被覆盖时不得发 rewind-undo');
  assert.match(h2.notices.at(-1)[0], /这份存底已经被后一次撤回覆盖/);
});

test('安全撤回 S2 回归 #4：编辑后重来回包是 SessionBrief 时不覆盖完整详情，只合并 undo/running 等增量字段', async () => {
  const undoAt = 1734250009000;
  for (const reply of [
    { ok: true, session: { id: s1, title: '简报', running: true, upd: 99 }, undo: { at: undoAt, files: ['a.js'] } },
    { ok: true, session: { id: s1, title: '老接口简报', running: true, upd: 99 } },
  ]) {
    const h = code((k) => {
      if (k.startsWith('rewind-preview')) return { userMsgN: 1, removedMsgs: 2, removedTurns: 1, canRevert: true, files: [{ path: 'a.js', st: 'M' }] };
      if (k === 'revert') return reply;
      if (k.startsWith('session?')) return Promise.reject(new Error('网络断开'));
      if (k === 'sessions') return { list: [] };
    }, { ask: async () => ({ rf: true }) });
    const origMsgs = [{ n: 1, role: 'user', text: '旧消息' }, { n: 2, role: 'assistant', text: '旧答复' }];
    const origTurns = [{ n: 1, changedFiles: [{ path: 'a.js', st: 'M' }] }];
    h.CM.id = s1;
    h.CM.sess = detail(s1, { upd: 42, canRevert: true, turnsCount: 1, totalMsgs: 2, msgs: origMsgs, turns: origTurns });
    h.CM.editN = 1;
    h.add('cm-edit', { value: '改写后的消息' });
    await h.editSave(1);
    await pause();
    assert.deepEqual(h.CM.sess.msgs, origMsgs, '即使 loadSess 失败，原有 msgs 也绝不能被 SessionBrief 清空');
    assert.deepEqual(h.CM.sess.turns, origTurns, '即使 loadSess 失败，原有 turns 也绝不能被 SessionBrief 清空');
    assert.equal(h.CM.sess.running, true, '增量 running 状态应并入');
    if (reply.undo) assert.deepEqual(h.CM.sess.undo, reply.undo, '增量 undo 应并入');
  }
});

test('安全撤回 S2 回归 #5：会话正在回复时常驻找回入口保留但禁用并提示原因，点提示按钮也不报会话已变化且不移除提示', async () => {
  const undoAt = 1734250012345;
  const toastEls = [], calls = [];
  const h = code((k, body) => {
    if (k.startsWith('rewind-preview')) return { userMsgN: 1, removedMsgs: 2, removedTurns: 1, canRevert: true, files: [{ path: 'a.js', st: 'M' }] };
    if (k === 'revert') {
      calls.push(body);
      if (body.action === 'edit-restart') return { ok: true, session: { id: s1, running: true, upd: 55 }, undo: { at: undoAt, files: ['a.js'] } };
      return { ok: true, kept: [] };
    }
    if (k.startsWith('session?')) return detail(s1, { upd: 55, running: true, canRevert: true, undo: { at: undoAt, files: 1 } });
    if (k === 'sessions') return { list: [] };
  }, { ask: async () => ({ rf: true }) });
  h.CM.id = s1;
  h.CM.tab = 'changes';
  h.CM.sess = detail(s1, { upd: 42, canRevert: true, turnsCount: 1, totalMsgs: 2, msgs: [{ n: 1, role: 'user', text: '旧话' }] });
  h.CM.editN = 1;
  h.add('cm-edit', { value: '重来' });
  h.add('toasts', { append(el) { toastEls.push(el); } });

  await h.editSave(1);
  await pause();
  h.CM.view.key = h.viewKey(h.CM.sess, h.CM.view);
  h.CM.view.data = { scope: 'session', isGit: true, canRevert: true, fileList: [] };

  // 常驻入口在 running 期间必须保留且禁用，并写明原因
  const html = h.changesTab();
  assert.match(html, /data-cm="rewind-undo"/, '运行期间常驻找回入口应保留');
  assert.match(html, /disabled/, '运行期间常驻找回按钮应禁用');
  assert.match(html, /先停止或等这一轮做完再找回/);

  // 点击提示里的找回按钮：提示同样的话，不报「会话已变化」，不移除提示，不发请求
  assert.equal(toastEls.length, 1);
  let removed = false;
  toastEls[0].remove = () => { removed = true; };
  const fakeBtn = { dataset: { cm: 'rewind-undo', id: s1, undoAt: String(undoAt) }, getAttribute: () => null, closest: (sel) => (sel === '.cm-toast-undo' ? toastEls[0] : null) };
  h.events.click.forEach((fn) => fn({ target: { closest: (sel) => (sel === '[data-cm]' ? fakeBtn : null) } }));
  await pause();
  assert.equal(removed, false, '运行期间点提示按钮不应移除提示');
  assert.equal(calls.filter((c) => c.action === 'rewind-undo').length, 0);
  assert.match(h.notices.at(-1)[0], /先停止或等这一轮做完再找回/);
  assert.doesNotMatch(h.notices.at(-1)[0], /会话、内容或改动已经变化/);

  // 这一轮结束后，再点同一个提示按钮可正常执行找回
  h.CM.sess = detail(s1, { upd: 60, running: false, canRevert: true, undo: { at: undoAt, files: 1 } });
  h.events.click.forEach((fn) => fn({ target: { closest: (sel) => (sel === '[data-cm]' ? fakeBtn : null) } }));
  await pause(); await pause();
  assert.equal(removed, true);
  const undoCall = calls.find((c) => c.action === 'rewind-undo');
  assert.ok(undoCall, '本轮结束后再点提示按钮应正常发 rewind-undo');
  assert.equal(undoCall.expectUpd, 60);
});

test('安全撤回 S2 回归 #6：rewind-undo 回包缺 restoredFiles 时按「存底文件数 - kept 个数（不小于 0）」计算', async () => {
  for (const [undoFiles, reply, expectRe] of [
    [3, { ok: true, kept: [{ path: 'a.js', why: '撤回后又被改过' }] }, /已找回 2 个文件，1 个文件没动：a\.js（撤回后又被改过）。$/],
    [3, { ok: true, kept: [] }, /已找回 3 个文件。$/],
    [['a.js', 'b.js', 'c.js'], { ok: true, kept: [{ path: 'a.js', why: '撤回后又被改过' }] }, /已找回 2 个文件，1 个文件没动：a\.js（撤回后又被改过）。$/],
    [2, { ok: true, kept: ['a.js', 'b.js', 'c.js'] }, /已找回 0 个文件，3 个文件没动：a\.js、b\.js、c\.js。$/],
    [3, { ok: true, restoredFiles: [{ path: 'x.js', action: 'restored' }], kept: [{ path: 'a.js', why: '撤回后又被改过' }] }, /已找回 1 个文件，1 个文件没动：a\.js（撤回后又被改过）。$/],
  ]) {
    const h = code((k) => {
      if (k === 'revert') return reply;
      if (k.startsWith('session?')) return detail(s1, { upd: 12, canRevert: true, undo: null });
    }, { ask: async () => ({}) });
    h.CM.id = s1;
    h.CM.sess = detail(s1, { upd: 11, canRevert: true, undo: { at: 1000, files: undoFiles } });
    await h.rewindUndo({ dataset: { id: s1, upd: '11', undoAt: '1000' } });
    assert.match(h.notices.at(-1)[0], expectRe);
    assert.equal(h.notices.at(-1)[1], 'ok');
  }
});

test('安全撤回 S2 回归 #7：removedMsgs/removedTurns 非非负整数或含标签时按 0 显示，undo.at 含特殊字符也转义', async () => {
  for (const mode of ['rewind', 'edit']) {
    for (const bad of ['<img src=x onerror=alert(1)>', -3, 1.5, NaN, null]) {
      let asked = null;
      const h = code((k) => {
        if (k.startsWith('rewind-preview')) {
          return {
            userMsgN: 1,
            removedMsgs: bad,
            removedTurns: bad,
            canRevert: true,
            files: [],
            conflicts: mode === 'edit' ? [{ path: 'c.js', st: 'M', why: '冲突' }] : [],
          };
        }
      }, { ask: async (title, opts) => { asked = { title, ...opts }; return null; } });
      h.CM.id = s1;
      h.CM.sess = detail(s1, { upd: 1, canRevert: true, turnsCount: 1, totalMsgs: 2, msgs: [{ n: 1, role: 'user', text: 'hi' }] });
      h.add('cm-input', { value: '' });
      if (mode === 'edit') {
        h.CM.editN = 1;
        h.add('cm-edit', { value: '改后' });
        await h.editSave(1);
      } else {
        await h.rewind(1);
      }
      assert.doesNotMatch(asked.html, /<img\b|onerror|NaN|-3|1\.5/i, `非法计数值 ${String(bad)} 不得原样拼进 HTML`);
      assert.match(asked.html, / 0 条消息/, `非法计数值 ${String(bad)} 应按 0 显示`);
      if (mode === 'rewind') assert.match(asked.html, /（0 轮）/);
    }
  }

  // undo.at 含引号/标签字符时，常驻入口与提示按钮里的 data-undo-at 也必须转义
  const xssAt = '"><img src=x onerror=alert(1)>';
  const toastEls = [];
  const h = code((k) => {
    if (k.startsWith('rewind-preview')) return { userMsgN: 1, removedMsgs: 1, removedTurns: 1, canRevert: true, files: [{ path: 'a.js', st: 'M' }] };
    if (k === 'revert') return { ok: true, undo: { at: xssAt, files: 1 } };
    if (k.startsWith('session?')) return detail(s1, { upd: 2, canRevert: true, undo: { at: xssAt, files: 1 } });
    if (k === 'sessions') return { list: [] };
  }, { ask: async () => ({}) });
  h.CM.id = s1;
  h.CM.tab = 'changes';
  h.CM.sess = detail(s1, { upd: 1, canRevert: true, turnsCount: 1, totalMsgs: 2, msgs: [{ n: 1, role: 'user', text: 'hi' }], undo: { at: xssAt, files: 1 } });
  h.CM.view.key = h.viewKey(h.CM.sess, h.CM.view);
  h.CM.view.data = { scope: 'session', isGit: true, canRevert: true, fileList: [] };
  h.add('cm-input', { value: '' });
  h.add('toasts', { append(el) { toastEls.push(el); } });
  const tabHtml = h.changesTab();
  assert.doesNotMatch(tabHtml, /<img\b/i);
  assert.match(tabHtml, /&quot;&gt;&lt;img/);
  await h.rewind(1);
  assert.equal(toastEls.length, 1);
  assert.doesNotMatch(toastEls[0].innerHTML, /<img\b/i);
  assert.match(toastEls[0].innerHTML, /&quot;&gt;&lt;img/);
});

test('安全撤回 S2 回归 #8：编辑后重来后详情还没刷新回来就点找回，带回包里的新 upd；详情本身的 upd 不被简报顶替', async () => {
  const undoAt = 1734250009000;
  const calls = [];
  const h = code((k, body) => {
    if (k.startsWith('rewind-preview')) return { userMsgN: 1, removedMsgs: 2, removedTurns: 1, canRevert: true, files: [{ path: 'a.js', st: 'M' }] };
    if (k === 'revert') {
      calls.push(body);
      return body.action === 'edit-restart'
        ? { ok: true, session: { id: s1, title: '简报', running: false, upd: 99 }, undo: { at: undoAt, files: ['a.js'] } }
        : { ok: true, restoredFiles: ['a.js'], kept: [] };
    }
    if (k.startsWith('session?')) return new Promise(() => {}); // 刷新详情一直没回来
    if (k === 'sessions') return { list: [] };
  }, { ask: async () => ({ rf: true }) });
  h.CM.id = s1;
  h.CM.sess = detail(s1, { upd: 42, canRevert: true, turnsCount: 1, totalMsgs: 2, msgs: [{ n: 1, role: 'user', text: '旧消息' }], turns: [{ n: 1, changedFiles: [{ path: 'a.js', st: 'M' }] }] });
  h.CM.editN = 1;
  h.add('cm-edit', { value: '改写后的消息' });
  await h.editSave(1);
  await pause();
  assert.equal(h.CM.sess.upd, 42, '详情没刷新回来时，它的 upd 保持旧值，别的动作才能发现界面是旧的');
  assert.deepEqual({ ...h.CM.sess.undoUpd }, { at: String(undoAt), upd: 99 });
  await h.rewindUndo({ dataset: { id: s1, upd: '42', undoAt: String(undoAt) } });
  const undoCall = calls.find((c) => c.action === 'rewind-undo');
  assert.ok(undoCall, '应发出找回请求');
  assert.equal(undoCall.expectUpd, 99, '找回这一份存底要带回包里的新 upd');

  // 存底换了一份之后，记下的 upd 不再适用，回到详情自己的 upd
  calls.length = 0;
  h.CM.sess = { ...h.CM.sess, upd: 120, undo: { at: undoAt + 5, files: ['b.js'] } };
  await h.rewindUndo({ dataset: { id: s1, upd: '120', undoAt: String(undoAt + 5) } });
  assert.equal(calls.find((c) => c.action === 'rewind-undo')?.expectUpd, 120);
});

// ---- 对接 S1 最终接口 ----
const s1Sess = (extra = {}) => detail(s1, {
  upd: 42, canRevert: true, turnsCount: 2, totalMsgs: 4,
  msgs: [{ n: 1, role: 'user', text: '第一句' }, { n: 2, role: 'assistant', text: '答复' }],
  turns: [{ n: 1, changedFiles: [{ path: 'a.js', st: 'M' }] }],
  ...extra,
});
async function s1Rewind({ mode = 'rewind', preview = {}, answer = {}, reply = { ok: true }, phone = false }) {
  let asked = null;
  const calls = [], toastEls = [];
  const h = code((k, body) => {
    if (k.startsWith('rewind-preview')) return { userMsgN: 1, removedMsgs: 2, removedTurns: 1, canRevert: true, files: [], ...preview };
    if (k === 'revert') { calls.push(body); return typeof reply === 'function' ? reply(body) : reply; }
    if (k.startsWith('session?')) return s1Sess();
    if (k === 'sessions') return { list: [] };
  }, { ask: async (title, opts) => { asked = { title, ...opts }; return answer; } }, phone);
  h.CM.id = s1;
  h.CM.sess = s1Sess();
  h.add('cm-input', { value: '' });
  h.add('toasts', { append(el) { toastEls.push(el); } });
  if (mode === 'edit') {
    h.CM.editN = 1;
    h.add('cm-edit', { value: '改写后的第一句' });
    await h.editSave(1);
  } else {
    await h.rewind(1);
  }
  return { h, asked, calls, toastEls, notice: h.notices.at(-1) };
}

test('S1 对接：冲突带 noOverwrite 时不给勾、不放进 overwrite，清单里写明不能强行退回', async () => {
  const mixed = {
    files: [{ path: 'a.js', st: 'M', how: 'restore' }],
    conflicts: [
      { path: 'c.js', st: 'M', how: 'conflict', why: '第 1 轮之后被改过' },
      { path: 'l.js', st: 'M', how: 'conflict', why: '符号链接不自动撤回', noOverwrite: true },
    ],
  };
  for (const mode of ['rewind', 'edit']) {
    const r = await s1Rewind({ mode, preview: mixed, answer: mode === 'edit' ? { rf: true, overwrite: true } : { overwrite: true } });
    assert.ok(r.asked.fields.some((f) => f.name === 'overwrite'), '有能强行退回的冲突时照旧给勾选框');
    assert.match(r.asked.html, /l\.js（符号链接不自动撤回，不能强行退回）/);
    assert.match(r.asked.html, /c\.js（第 1 轮之后被改过）<\/li>/);
    assert.deepEqual(r.calls[0].overwrite, ['c.js'], 'noOverwrite 的路径不放进 overwrite');
  }

  // 冲突全是 noOverwrite、没有会退回的文件：不出勾选框，只退对话
  const onlyHard = { files: [], conflicts: [{ path: 'l.js', st: 'M', how: 'conflict', why: '符号链接不自动撤回', noOverwrite: true }] };
  for (const mode of ['rewind', 'edit']) {
    const r = await s1Rewind({ mode, preview: onlyHard, answer: { overwrite: true } });
    assert.equal(r.asked.fields, undefined, '没有能强行退回的冲突时不出勾选框');
    assert.match(r.asked.html, /文件都不会动，只退对话记录/);
    assert.equal(r.calls[0].revertFiles, false);
    assert.equal(Object.hasOwn(r.calls[0], 'overwrite'), false);
  }

  // 手机上也不提「要强行退回请到电脑上操作」（到电脑上也退不了）
  const ph = await s1Rewind({ preview: onlyHard, phone: true });
  assert.doesNotMatch(ph.asked.html, /要强行退回请到电脑上操作/);
});

test('S1 对接：撤回 / 编辑重来出错时按 rollback、undo、undoSaveFailed 说清结果', async () => {
  const preview = { files: [{ path: 'a.js', st: 'M', how: 'restore' }] };
  const err = (msg, data, status = 500) => () => Promise.reject(Object.assign(new Error(msg), { status, data: { error: msg, ...data } }));

  // 写到一半出错、已写的都回滚了
  for (const mode of ['rewind', 'edit']) {
    const r = await s1Rewind({ mode, preview, answer: { rf: true }, reply: err('写入 a.js 失败', { rollback: { ok: true, restored: ['a.js'], skipped: [], failed: [] } }) });
    assert.equal(r.notice[1], 'err');
    assert.match(r.notice[0], /^写入 a\.js 失败。已经改过的文件都退回了原样，对话记录没截，可以重试。$/);
  }

  // 回滚不全，找回记录存上了：提示去找回
  {
    const r = await s1Rewind({ preview, reply: err('写入 b.js 失败', {
      rollback: { ok: false, restored: [], skipped: [{ path: 'c.js', why: '刚被别处改过' }], failed: [{ path: 'b.js', why: 'EPERM' }] },
      undo: { at: 1734250000000, files: 2 },
    }) });
    assert.equal(r.notice[1], 'err');
    assert.match(r.notice[0], /对话记录没截。这些文件没能退回原样：b\.js（EPERM）、c\.js（刚被别处改过）。/);
    assert.match(r.notice[0], /找回上次撤回前的文件/);
  }

  // 回滚不全，找回记录也没存上：不提找回入口，让用户自己核对
  {
    const r = await s1Rewind({ preview, reply: err('保存会话失败；部分文件未能回滚，找回记录也没存上，存底留在临时引用 undo-tmp-1', {
      rollback: { ok: false, restored: [], skipped: [], failed: [{ path: 'b.js', why: 'EPERM' }] },
      undoSaveFailed: true,
      refRetry: { tempTag: 'undo-tmp-1', commit: 'a'.repeat(40) },
    }) });
    assert.match(r.notice[0], /找回记录也没存上/);
    assert.match(r.notice[0], /对话记录没截。这些文件没能退回原样，请自己核对：b\.js（EPERM）。/);
    assert.doesNotMatch(r.notice[0], /找回上次撤回前的文件/);
  }

  // 没有结构化字段的普通错误照旧
  {
    const r = await s1Rewind({ preview, reply: err('请先停止当前回复再回到这里', {}, 409) });
    assert.deepEqual(r.notice, ['请先停止当前回复再回到这里', 'err']);
  }
});

test('S1 对接：存底引用整理失败（200 + refFinalizeFailed）仍按成功提示，并说明不影响找回', async () => {
  const undo = { at: 1734250001000, files: 1, refPending: true };
  const r = await s1Rewind({
    preview: { files: [{ path: 'a.js', st: 'M', how: 'restore' }] },
    reply: {
      ok: true, restoredFiles: [{ path: 'a.js', action: 'restored' }], kept: [], undo,
      warning: '已经撤回完成，存底引用整理失败', refFinalizeFailed: true, refRetry: { tempTag: 'undo-tmp-2', commit: 'b'.repeat(40), error: 'x' },
      session: s1Sess({ upd: 43, undo }),
    },
  });
  assert.equal(r.toastEls.length, 1);
  assert.match(r.toastEls[0].className, /\bok\b/);
  assert.match(r.toastEls[0].innerHTML, /已回到这条消息之前。（存底引用没整理好，不影响找回文件。）/);
  assert.match(r.toastEls[0].innerHTML, /data-cm="rewind-undo"/);
  assert.ok(!r.h.notices.some((n) => n[1] === 'err'), '不能当成失败');
});

test('S1 对接：找回时文件已写回但会话没存上（500 + restoredFiles），提示说清并可重试', async () => {
  const at = 1734250002000;
  const h = code((k, body) => {
    if (k === 'revert' && body?.action === 'rewind-undo') {
      return Promise.reject(Object.assign(new Error('文件已经找回，但会话保存失败：磁盘满'), {
        status: 500,
        data: { error: '文件已经找回，但会话保存失败：磁盘满', restoredFiles: [{ path: 'a.js', action: 'restored' }], kept: [{ path: 'b.js', why: '撤回后又被改过' }] },
      }));
    }
    if (k.startsWith('session?')) return s1Sess({ undo: { at, files: 2 } });
    if (k === 'sessions') return { list: [] };
  }, { ask: async () => ({}) });
  h.CM.id = s1;
  h.CM.sess = s1Sess({ undo: { at, files: 2 } });
  await h.rewindUndo({ dataset: { id: s1, undoAt: String(at) } });
  const n = h.notices.at(-1);
  assert.equal(n[1], 'err');
  assert.match(n[0], /^文件已经找回，但会话保存失败：磁盘满。已找回 1 个文件，1 个没动；会话没存上，找回入口还留着，可以稍后再点一次把它清掉。$/);
});

test('S1 对接：节点会话不露找回入口；撤销这一轮 409 按 conflictsTotal 写总数', async () => {
  const h = code(() => ({ scope: 'session', isGit: true, canRevert: true, fileList: [] }));
  h.CM.id = s1;
  h.CM.tab = 'changes';
  h.CM.view.data = { scope: 'session', isGit: true, canRevert: true, fileList: [] };
  h.CM.sess = detail(s1, { upd: 11, canRevert: true, undo: { at: Date.now(), files: 3 } });
  h.CM.view.key = h.viewKey(h.CM.sess, h.CM.view);
  assert.match(h.changesTab(), /data-cm="rewind-undo"/, '本机会话照常');
  h.CM.sess = detail(s1, { upd: 12, canRevert: true, node: 'n1', project: 'p', undo: { at: Date.now(), files: 3 } });
  h.CM.view.key = h.viewKey(h.CM.sess, h.CM.view);
  assert.doesNotMatch(h.changesTab(), /rewind-undo|找回上次撤回前的文件/, '节点会话不露找回入口');

  const seven = ['f1.js', 'f2.js', 'f3.js', 'f4.js', 'f5.js', 'f6.js', 'f7.js'];
  const h2 = code((k, body) => {
    if (k === 'revert' && body?.action === 'revert-turn') return Promise.reject(Object.assign(new Error('冲突'), { status: 409, data: { conflicts: seven, conflictsTotal: 600 } }));
    if (k.startsWith('session?')) return detail(s1, { upd: 9, canRevert: true });
  }, { ask: async () => ({}) });
  const s = detail(s1, { upd: 9, canRevert: true, turnsCount: 1, totalMsgs: 2, turns: [{ n: 1, changedFiles: [{ path: 'a.js', st: 'M' }] }] });
  h2.CM.id = s1;
  h2.CM.sess = s;
  h2.CM.tab = 'changes';
  const V = h2.CM.view;
  V.scope = 'turn'; V.turn = '1'; V.key = h2.viewKey(s, V);
  V.data = { isGit: true, canRevert: true, fileList: s.turns[0].changedFiles };
  await h2.revertTurn('1', { dataset: { id: s1, upd: '9', version: String(h2.CM.version), scope: 'turn' } });
  assert.match(h2.notices.at(-1)[0], /f1\.js、f2\.js、f3\.js、f4\.js、f5\.js 等 600 个/);
});

test('上下文用量挪到输入框右下角：小指示显示百分比，点开的卡有总量、分色横条、自动压缩、分项和分组；拿不到数就隐藏', () => {
  const h = code();
  let dash = '';
  const txt = { textContent: '' }, cls = new Set();
  const b = h.add('cm-ctxu', {
    dataset: { v: 'ctx' },
    querySelector: s => (s === '.fg' ? { setAttribute: (k, v) => { dash = v; } } : s === '.lp-pk-t' ? txt : null),
    classList: { toggle: (c, on) => (on ? cls.add(c) : cls.delete(c)) },
  });
  h.CM.sess = null; h.paintCtxU();
  assert.equal(b.hidden, true, '没会话不显示');
  h.CM.sess = detail(s1, { context: { used: 0, max: 200000, breakdownReason: '这家 CLI 不提供分项' } }); h.paintCtxU();
  assert.equal(b.hidden, true, 'Codex 还没报用量：隐藏，不报错');

  const breakdown = [
    { id: 'systemPrompt', label: '系统提示词', tokens: 3000, pct: 0.8 },
    { id: 'mcpTools', label: 'MCP 工具', tokens: 20000, pct: 5 },
    { id: 'messages', label: '消息', tokens: 52300, pct: 13.1 },
    { id: 'freeSpace', label: '可用空间', tokens: 291700, pct: 72.9 },
    { id: 'autocompact', label: '自动压缩缓冲区', tokens: 33000, pct: 8.3 },
  ];
  h.CM.sess = detail(s1, { executor: 'claude', init: { tools: ['Read', 'Edit', 'mcp__gh__issue'], skills: [{ name: 'deploy', desc: '部署' }] },
    context: { used: 75300, max: 400000, breakdown, breakdownSource: 'cli-estimate', mcpTools: [{ tool: 'mcp__gh__issue', server: 'gh', tokens: 12000 }, { tool: 'mcp__gh__pr', server: 'gh', tokens: 8000 }] } });
  h.paintCtxU();
  assert.equal(b.hidden, false);
  assert.equal(txt.textContent, '19%');
  assert.equal(dash, '19 100');
  assert.match(b.title, /19%（75\.3k \/ 400k）/);
  const card = h.ctxMenu();
  assert.match(card, /<b>19%<\/b> 已使用/);
  assert.match(card, /75\.3k \/ 400k/);
  assert.match(card, /CLI 估算/);
  assert.equal((card.match(/background:#/g) || []).length, 3, '横条只给已用的三项上色');
  assert.match(card, /class="rsv"[^>]*title="自动压缩缓冲区 33k"/, '自动压缩缓冲区灰色贴右边');
  assert.match(card, /触及时自动压缩[\s\S]*预留 33k/);
  assert.match(card, /消息<\/span><span class="n">52\.3k<\/span><span class="p">13\.1%/);
  assert.match(card, /MCP 工具 · 2 个/, '有 /context 明细就用明细，不再按名单重复列');
  assert.match(card, /技能 · 1 个[\s\S]*deploy/);
  assert.match(card, /系统工具 · 2 个[\s\S]*Read[\s\S]*Edit/);
  const inner = card.slice(card.indexOf('<div class="cm-ctx-card">') + '<div class="cm-ctx-card">'.length, -'</div>'.length);
  assert.ok(inner.length > 200 && h.actHtml().includes(inner), '活动面板「上下文」一节和弹层是同一份内容');
  assert.match(h.actHtml(), /<h3>变更[\s\S]*<h3>上下文<span class="cm-srcl">CLI 估算<\/span><\/h3>[\s\S]*连接器/);

  // Codex / 反重力：只有按类型的真数，没有自动压缩那行
  h.CM.sess = detail(s1, { context: { used: 50000, max: 200000, byType: { input: 30000, cacheRead: 20000 } } });
  h.paintCtxU();
  assert.equal(txt.textContent, '25%');
  const c2 = h.ctxMenu();
  assert.match(c2, /按类型，CLI 报的数/);
  assert.match(c2, /输入[\s\S]*30k[\s\S]*缓存命中[\s\S]*20k/);
  assert.doesNotMatch(c2, /触及时自动压缩|class="rsv"/);
  // 只有总量没有上限：显示用了多少，不编百分比
  h.CM.sess = detail(s1, { context: { used: 1200, max: 0, breakdownReason: '拿不到' } });
  h.paintCtxU();
  assert.equal(txt.textContent, '1.2k');
  assert.match(h.ctxMenu(), /分项拿不到：拿不到/);
});

test('活动面板分三节：周边环境（环境、目录、添加存储库）、结果（最近一轮能预览的成品）、变更（会话改动汇总）；连接器收进折叠', () => {
  const h = code();
  h.add('cm-side'); h.add('cm-act'); h.add('cm-top'); h.add('cm');
  const turns = [
    { n: 1, changedFiles: [{ st: 'A', path: 'src/app.js', add: 10 }, { st: 'M', path: 'README.md', add: 2, del: 1 }] },
    { n: 2, changedFiles: [] },
    { n: 3, changedFiles: [{ st: 'A', path: 'site/index.html', add: 40 }, { st: 'D', path: 'old.html', del: 9 }, { st: 'M', path: 'src/app.js', add: 1 }, { st: 'A', path: 'logo.png', bin: true }] },
  ];
  h.CM.id = s1;
  h.CM.sess = detail(s1, { cwd: 'D:/work/demo', turnsCount: 3, turns, init: { tools: [] },
    context: { connectors: [{ name: 'github', ok: true }, { name: 'figma', ok: false, status: 'failed' }] } });
  const html = h.actHtml();
  const at = (re) => html.search(re);
  assert.ok(at(/<h3>周边环境/) < at(/<h3>结果/) && at(/<h3>结果/) < at(/<h3>变更/) && at(/<h3>变更/) < at(/连接器/), '三节顺序，连接器在最下面');
  assert.match(html, /D:\/work\/demo/);
  assert.match(html, /data-cm="add-repo"[\s\S]*添加存储库…/);
  // 结果：第 3 轮的 index.html 和 logo.png，删掉的 old.html、不能预览的 app.js 不算
  const res = html.slice(at(/<h3>结果/), at(/<h3>变更/));
  assert.match(res, /第 3 轮/);
  assert.match(res, /data-cm="f-open" data-v="site\/index\.html"[\s\S]*index\.html/);
  assert.match(res, /data-v="logo\.png"/);
  assert.doesNotMatch(res, /old\.html|app\.js/);
  // 变更：整个会话 5 个文件（同一文件按最后一轮的状态），点汇总或文件都进「更改」
  const chg = html.slice(at(/<h3>变更/), at(/连接器/));
  assert.match(chg, /data-cm="act-chg"[^>]*>[\s\S]*5 个文件改过/);
  assert.match(chg, /data-cm="act-chg" data-v="old\.html"[\s\S]*fl-st D/);
  assert.doesNotMatch(chg, /发布到 GitHub/, 'Code 会话还没有提交 / 推送接口，先不放按钮');
  // 连接器：有连不上的就默认展开
  assert.match(html, /<details class="cm-act-more" data-k="act-conn" open><summary>[\s\S]*1 个连不上/);
  assert.match(html, /figma[\s\S]*连不上/);

  // 还没改文件
  h.CM.sess = detail(s1, { cwd: 'D:/work/demo', turnsCount: 0, turns: [] });
  const empty = h.actHtml();
  assert.match(empty, /做出来的网页、文档、图片会列在这里/);
  assert.match(empty, /这个会话还没改文件/);
  assert.match(empty, /换工作目录…/);
  assert.match(empty, /<details class="cm-act-more" data-k="act-conn"><summary>[\s\S]*无/);
  assert.doesNotMatch(empty, /data-cm="add-gh"/, '没有连接 GitHub 的模块就不放');
});

test('活动面板「从 GitHub 克隆…」：本机会话才有，远程节点的会话不放', () => {
  const h = code(null, { lpGithub: { available: () => true, icon: '<i></i>', connect() { return Promise.resolve(); } } });
  h.add('cm-side'); h.add('cm-act'); h.add('cm-top'); h.add('cm');
  h.CM.id = s1;
  h.CM.sess = detail(s1, { cwd: 'D:/work/demo', turnsCount: 2, turns: [] });
  assert.match(h.actHtml(), /data-cm="add-gh"[\s\S]*从 GitHub 克隆…/);
  h.CM.sess = detail(s1, { cwd: '/srv/x', turnsCount: 2, turns: [], node: 'vps-a' });
  assert.doesNotMatch(h.actHtml(), /data-cm="add-gh"/, '远程节点的会话不放（只克隆到本机）');
});

test('额度：没会话时在输入框下的圈；有会话时挪到最底下的状态栏（每家图标 + 灰色细进度 + 剩 % 倒计时，最紧张的在前），点一格看详情，刷新强制重查；窄屏 / 手机不显示状态栏', async () => {
  const now = Date.now(), min = 60e3;
  const urls = [];
  const h = code(null, {
    vps: (url) => {
      urls.push(url);
      if (url.startsWith('/flow/account-rank')) return Promise.resolve({ slot: 'main' });
      if (url.startsWith('/usage')) return Promise.resolve({ r: { w: [{ name: '5 小时', left: 42, reset: now + 168 * min + 5000 }, { name: '本周', left: 59, reset: now + 6120 * min + 5000 }, { name: '本周 · Opus', left: 5 }] } });
      if (url.startsWith('/ai/quota?tool=codex')) return Promise.resolve({ error: 'not_logged_in', r: { w: [], err: '还没登录' } });
      if (url.startsWith('/ai/quota?tool=agy')) return Promise.resolve({ error: 'network', r: { w: [], err: '连不上官方接口' } });
      return Promise.resolve({ envs, caps, sessions: { list: [] } }[url.slice('/flow/code/'.length)]);
    },
  });
  const settle = async () => { for (let i = 0; i < 6; i++) await pause(); };
  h.ctx.lpQuotaWins = (tool, q) => q.r;
  h.ctx.S.features.quotaProbe = true;
  h.CM.caps = { executors: [{ id: 'claude', available: true }, { id: 'codex', available: true }, { id: 'agy', available: true }] };
  h.CM.exec = 'claude';
  const ring = h.add('cm-quota', { querySelector: () => ({ setAttribute() {} }) });
  const bar = h.add('cm-qbar'), cm = h.add('cm');
  const pkm = h.add('cm-pkm', { offsetWidth: 260, offsetHeight: 160, scrollHeight: 160 });

  h.CM.id = ''; h.CM.sess = null;
  h.paintQBar(); h.paintQuota(); await settle(); h.paintQuota();
  assert.equal(bar.hidden, true, '没会话：没有状态栏');
  assert.equal(cm.dataset.qbar, '');
  assert.equal(ring.hidden, false, '没会话：额度还在输入框下的圈');

  h.CM.id = s1; h.CM.sess = detail(s1, { executor: 'codex', slot: 'main' });
  h.paintQuota(); h.paintQBar(); await settle(); h.paintQBar();
  assert.equal(ring.hidden, true, '有会话：圈收起来');
  assert.equal(bar.hidden, false);
  assert.equal(cm.dataset.qbar, '1');
  const items = bar.innerHTML.split('class="cm-qb-i').slice(1);
  assert.deepEqual(items.map(x => /data-tool="(\w+)"/.exec(x)[1]), ['claude', 'agy', 'codex'], '有数的最紧张的在前，没数的垫底');
  assert.match(bar.innerHTML, /^<span class="cm-qb-unit"[^>]*>剩余<\/span>/);
  assert.match(items[0], /^"[^>]*title="Claude · main：5 小时剩 42%，[^"]*重置；本周剩 59%/);
  assert.match(items[0], /<i style="width:42%">/, '细进度按剩得最少的窗口');
  assert.match(items[0], /42%<\/span><span class="cm-qb-u"> 2h 48m<\/span><span class="cm-qb-dot"> · <\/span><span class="cm-qb-p">59%<\/span><span class="cm-qb-u"> 4d 6h/, '本周 · Opus 分项不进状态栏');
  assert.doesNotMatch(items[0], /class="[^"]*(low|mid)/, '底栏的条不按紧张程度上色');
  assert.match(items[2], /^ cur"[\s\S]*title="Codex · main：还没登录"[\s\S]*>--<\/span>/, '没登录不是故障：--');
  assert.match(items[1], /title="反重力 · main：连不上官方接口"[\s\S]*cm-qb-warn/, '真读失败：警示图标');
  assert.match(bar.innerHTML, /data-cm="qb-refresh"/);
  assert.equal(h.timers.size > 0, true, '倒计时按下一次变字的时刻定时，不每秒走');

  // 点 Claude 那一格：弹出那一家的详情，列全部窗口，按已用 80% / 90% 上色
  h.openMenu({ dataset: { v: 'quota', tool: 'claude' }, title: '', setAttribute() {}, getBoundingClientRect: () => ({ left: 10, top: 770, bottom: 790, width: 120 }) });
  assert.match(pkm.innerHTML, /额度 · Claude · main/);
  assert.match(pkm.innerHTML, /本周 · Opus[\s\S]*已用 95%[\s\S]*<i class="low"/);
  assert.match(pkm.innerHTML, /2h 48m 后 · /);
  h.closeMenu();

  // 15 分钟内重画不再真查；刷新键强制重查
  const count = (re) => urls.filter(u => re.test(u)).length;
  const before = count(/^\/usage/);
  h.paintQBar(); h.paintQuota(); await settle();
  assert.equal(count(/^\/usage/), before, '共享缓存：重画只读缓存');
  h.qbarRefresh(); await settle();
  assert.equal(count(/^\/usage/), before + 1);
  assert.ok(urls.includes('/usage?slot=main&force=1'), '刷新：强制重查');
  assert.ok(urls.includes('/ai/quota?tool=codex&slot=main&force=1'));

  h.ctx.document.documentElement.dataset.phone = '1';
  h.paintQBar(); h.paintQuota();
  assert.equal(bar.hidden, true, '手机 / 窄屏不显示状态栏');
});

test('额度共享缓存：15 分钟节流、失焦不查、刷新强制查、读失败留旧数；状态栏的纯函数（5 小时 / 本周取最紧的、本周用完不给 5 小时、倒计时向下取整）', async () => {
  const { ctx } = code();
  const U = ctx.LPUX, now = Date.UTC(2026, 11, 16, 8);
  const P = U.quotaPair([{ name: 'Gemini · 5 小时', left: 80 }, { name: 'Claude·GPT · 5 小时', left: 30 }, { name: 'Gemini · 本周', left: 90 }, { name: '本周 · Opus', left: 1 }, { name: '本周', left: null }]);
  assert.equal(P.five.left, 30);
  assert.equal(P.week.left, 90);
  assert.equal(U.quotaPair([{ name: '5 小时', left: 70 }, { name: '本周', left: 0 }]).five, null, '本周用完：5 小时那段不给');
  assert.equal(U.quotaPair([{ name: '每日', left: 70 }]).five.left, 70, '认不出窗口名：拿第一个有数的');
  assert.equal(U.untilText(now + 45 * 60e3 + 59e3, now), '45m');
  assert.equal(U.untilText(now + 30e3, now), '<1m');
  assert.equal(U.untilText((now + 168 * 60e3) / 1000, now), '2h 48m', '秒级时间戳也认');
  assert.equal(U.untilText(new Date(now + 6120 * 60e3 + 59 * 60e3).toISOString(), now), '4d 6h');
  assert.equal(U.untilText(now - 1, now), '');
  assert.equal(U.untilText('', now), '');
  assert.equal(U.untilNext(now + 2 * 60e3 + 500, now), 501, '1 天内按分钟边界');
  assert.equal(U.untilNext(now + 2 * 864e5 + 10 * 60e3, now), 10 * 60e3 + 1, '超过 1 天按小时边界');
  assert.equal(U.untilNext(now - 1, now), Infinity);

  let t = 1000, awake = true;
  const calls = [], fail = { on: false };
  const Q = U.quotaCache({
    load: (tool, slot, force) => { calls.push([tool, slot, force]); return Promise.resolve(fail.on ? { error: 'network' } : { ok: 1 }); },
    wins: (tool, q) => (q.error ? { err: '连不上' } : { w: [{ name: '5 小时', left: 50 }] }),
    now: () => t, awake: () => awake,
  });
  let emits = 0; Q.on(() => emits++);
  Q.want('claude', 'a'); Q.want('claude', 'a');
  assert.equal(calls.length, 1, '在查的不重复查');
  await pause();
  assert.equal(Q.get('claude', 'a').w[0].left, 50); assert.equal(emits, 1);
  t = 1000 + 14 * 60e3; Q.want('claude', 'a'); assert.equal(calls.length, 1, '15 分钟内不再查');
  t = 1000 + 15 * 60e3; awake = false; Q.want('claude', 'a'); assert.equal(calls.length, 1, '失焦 / 隐藏不查');
  awake = true; fail.on = true; Q.want('claude', 'a'); await pause();
  assert.equal(calls.length, 2);
  const c = Q.get('claude', 'a');
  assert.equal(c.err, '连不上'); assert.equal(c.w[0].left, 50, '读失败：留着旧数'); assert.equal(c.okAt, 1000);
  Q.want('claude', 'a', true); await pause();
  assert.deepEqual(calls.at(-1), ['claude', 'a', true], '刷新不受节流');
  Q.want('codex', 'b'); await pause();
  assert.equal(Q.get('codex', 'b').calm, false);
  Q.clear(); assert.equal(Q.get('claude', 'a'), null);
});

// ---- 对话流按块增量更新（12-16）：极简假 DOM，只有 UX.patchKeyed 用到的节点接口；一段 HTML 解析成一个节点 ----
class FakeNode {
  constructor(html = '') {
    this.html = html; this.childNodes = []; this.parentNode = null;
    const k = /^<details\b[^>]*\bdata-k="([^"]*)"/.exec(html);
    this.dataset = k ? { k: k[1] } : {};
    this.isDetails = Boolean(k);
    this.open = Boolean(k && /^<details\b[^>]*\sopen\b/.test(html));
  }
  get firstChild() { return this.childNodes[0] || null; }
  get nextSibling() { const p = this.parentNode; return p ? p.childNodes[p.childNodes.indexOf(this) + 1] || null : null; }
  insertBefore(n, ref) {
    n.remove();
    const i = ref ? this.childNodes.indexOf(ref) : -1;
    n.parentNode = this;
    if (i < 0) this.childNodes.push(n); else this.childNodes.splice(i, 0, n);
    return n;
  }
  remove() { const p = this.parentNode; if (p) { p.childNodes.splice(p.childNodes.indexOf(this), 1); this.parentNode = null; } }
  contains(x) { for (let n = x; n; n = n.parentNode) if (n === this) return true; return false; }
  matches(sel) { return this.isDetails && /^details\[data-k\]/.test(sel) && (!sel.includes('[data-user]') || Boolean(this.dataset.user)); }
  querySelectorAll(sel) { return this.childNodes.flatMap((c) => [...(c.matches(sel) ? [c] : []), ...c.querySelectorAll(sel)]); }
  get all() { return this.html + this.childNodes.map((c) => c.all).join(''); }
}
function fakeDom(h) {
  const mk = h.ctx.document.createElement;
  h.ctx.document.createElement = (tag) => (tag === 'template' ? { set innerHTML(x) { this.content = { childNodes: x ? [new FakeNode(x)] : [] }; } } : mk(tag));
  return new FakeNode('<div id="cm-stream">');
}
const selectIn = (h, node) => { h.ctx.getSelection = () => (node ? { rangeCount: 1, isCollapsed: false, getRangeAt: () => ({ startContainer: node, endContainer: node }) } : { rangeCount: 0, isCollapsed: true }); };

test('UX.patchKeyed：没变的块还是原来的节点，只换变了的；壳里逐块比对；空块不占位、消失的删掉；相对时间抹掉再比；选着字的块最多等 15 秒；换掉的块保住亲手开合的折叠', () => {
  const h = code(), U = h.ux, box = fakeDom(h);
  let now = 1000;
  const opt = { now: () => now, norm: (x) => x.replace(/(data-ago="\d*">)[^<]*/g, '$1') };
  const turn = (n, reply, ago = '刚刚') => ({ k: 't:' + n, h: `<section data-turn="${n}"></section>`,
    kids: [{ k: 'u', h: `<div>问 ${n}<span data-ago="5">${ago}</span></div>` }, { k: 'm:' + n, h: `<div>${reply}</div>` }] });
  U.patchKeyed(box, [{ k: 'title', h: '<h1>标题</h1>' }, turn(1, '答一'), turn(2, '答二')], opt);
  assert.equal(box.childNodes.length, 3);
  const [title, t1, t2] = box.childNodes, ask2 = t2.childNodes[0], r2 = t2.childNodes[1], t1kids = [...t1.childNodes];
  const fresh = U.patchKeyed(box, [{ k: 'title', h: '<h1>标题</h1>' }, turn(1, '答一', '1 分钟前'), turn(2, '答二（写完了）')], opt);
  assert.equal(box.childNodes[0], title);
  assert.equal(box.childNodes[1], t1, '没变的那一轮是同一个节点');
  assert.deepEqual(t1.childNodes, t1kids, '相对时间变了不算变');
  assert.equal(box.childNodes[2], t2, '轮的壳不换');
  assert.equal(t2.childNodes[0], ask2, '这一轮里没变的块也不换');
  assert.notEqual(t2.childNodes[1], r2);
  assert.equal(t2.childNodes[1].html, '<div>答二（写完了）</div>');
  assert.deepEqual([...fresh].map((n) => n.html), ['<div>答二（写完了）</div>'], '只交回新放进去的节点');

  U.patchKeyed(box, [{ k: 'title', h: '<h1>标题</h1>' }, { k: 'warn', h: '' }, turn(1, '答一'), turn(3, '答三')], opt);
  assert.deepEqual(box.childNodes.map((n) => n.html), ['<h1>标题</h1>', '<section data-turn="1"></section>', '<section data-turn="3"></section>']);
  assert.equal(box.childNodes[1], t1);
  assert.equal(t2.parentNode, null, '消失的轮删掉');

  // 选区落在要换的块里：先不换，最多等 15 秒；松开选区下一次就换
  const r3 = box.childNodes[2].childNodes[1];
  selectIn(h, r3);
  const step = (reply) => U.patchKeyed(box, [{ k: 'title', h: '<h1>标题</h1>' }, turn(1, '答一'), turn(3, reply)], opt);
  step('答三，还在写'); assert.equal(box.childNodes[2].childNodes[1], r3, '选着字：先不换');
  now += 14000; step('答三，又多了一句'); assert.equal(box.childNodes[2].childNodes[1], r3, '14 秒还留着');
  now += 1001; step('答三，又多了一句'); assert.notEqual(box.childNodes[2].childNodes[1], r3, '超过 15 秒照换');
  const r3b = box.childNodes[2].childNodes[1];
  selectIn(h, box.childNodes[1].childNodes[1]);
  step('答三，写完了'); assert.notEqual(box.childNodes[2].childNodes[1], r3b, '选区在别的块里不拦');
  selectIn(h, null);

  // 换掉的块：你亲手点开的折叠块（data-k + data-user）搬到新节点上
  const fold = (v) => [{ k: 'fold', h: `<details class="cm-worked" data-k="worked-1">${v}</details>` }];
  const b2 = fakeDom(h);
  U.patchKeyed(b2, fold('一'), opt);
  const d1 = b2.childNodes[0]; d1.open = true; d1.dataset.user = '1';
  U.patchKeyed(b2, fold('二'), opt);
  assert.notEqual(b2.childNodes[0], d1);
  assert.equal(b2.childNodes[0].open, true, '展开状态保住');
  assert.equal(b2.childNodes[0].dataset.user, '1');
  // 被别处删掉的节点：重建，不认旧账
  b2.childNodes[0].remove();
  U.patchKeyed(b2, fold('二'), opt);
  assert.equal(b2.childNodes.length, 1);

  // 不是真 DOM（只有 innerHTML 的假元素）：退回整段写入
  const plain = { dataset: {}, innerHTML: '' };
  U.patchKeyed(plain, [{ k: 'a', h: '<p>甲</p>' }, turn(1, '乙')]);
  assert.equal(plain.innerHTML, '<p>甲</p><section data-turn="1"><div>问 1<span data-ago="5">刚刚</span></div><div>乙</div></section>');
});

test('Code 对话流运行中按轮增量更新：只有最后一轮在变时前面各轮还是原来的节点，选中的字 10 秒不丢；跑完后整轮折叠，展开状态重画后还在', () => {
  let time = 1_000_000;
  const h = code(null, { Date: class extends Date { static now() { return time; } } });
  const stream = fakeDom(h);
  h.elements.set('cm-stream', stream);
  h.add('cm-pad'); h.add('cm-request');
  const done = (n) => ({ n, userMsgN: n * 10, status: 'completed', startedAt: 1000, endedAt: 73000, stamp: { durationMs: 72000, costUsd: 0.05 },
    steps: [{ id: 'a' + n, kind: 'read', file: 'src/a.js', status: 'completed' }], summary: { text: '读了 1 个文件' } });
  const msgs = [];
  for (const n of [1, 2]) msgs.push({ n: n * 10, role: 'user', text: '问 ' + n, turnN: n, t: 1 }, { n: n * 10 + 1, role: 'assistant', text: '先看看', turnN: n, t: 2 }, { n: n * 10 + 2, role: 'assistant', text: '答 ' + n, turnN: n, t: 3 });
  msgs.push({ n: 30, role: 'user', text: '问 3', turnN: 3, t: 4 }, { n: 31, role: 'assistant', text: '我先读一下', turnN: 3, t: 5 });
  const live = { n: 3, userMsgN: 30, status: 'running', startedAt: 2000, steps: [{ id: 's1', kind: 'run', detail: 'npm test', status: 'running' }], summary: {} };
  h.CM.id = s1; h.CM.sess = detail(s1, { running: true, status: 'running', msgs: [...msgs], turns: [done(1), done(2), live] });
  h.paintPad();
  const turns = () => stream.childNodes.filter((x) => /data-turn=/.test(x.html));
  const [t1, t2, t3] = turns(), keep = [...t1.childNodes, ...t2.childNodes];
  assert.equal(turns().length, 3);
  assert.match(t1.all, /<details class="cm-worked" data-k="worked-1"><summary><span class="t">干了 1 分 12 秒<\/span><span class="s">· 读了 1 个文件<\/span>/, '做完的轮收成一行');
  assert.doesNotMatch(t3.all, /cm-worked/, '正在跑的一轮不折');
  const reply3 = t3.childNodes.find((x) => /我先读一下/.test(x.html));

  // 之后每 1.2 秒读回：最后一轮多了一步、回复变长了。前两轮的节点一个都不换；选着字的回复 10 秒不丢
  selectIn(h, reply3);
  for (let i = 0; i < 9; i++) {
    time += 1200;
    live.steps = [...live.steps, { id: 'x' + i, kind: 'read', file: 'f' + i + '.js', status: 'completed' }];
    h.CM.sess = { ...h.CM.sess, msgs: [...msgs.slice(0, -1), { ...msgs.at(-1), text: '我先读一下' + '。'.repeat(i + 1) }], turns: [done(1), done(2), { ...live }] };
    h.paintPad();
    assert.equal(turns()[0], t1); assert.equal(turns()[1], t2);
    assert.deepEqual([...t1.childNodes, ...t2.childNodes], keep, '前两轮里的节点原样留着');
    assert.equal(turns()[2], t3, '最后一轮的壳也不换');
    assert.ok(t3.childNodes.includes(reply3), '选着字的回复 ' + ((i + 1) * 1.2).toFixed(1) + ' 秒后还在');
  }
  assert.match(t3.all, /f8\.js/, '步骤照常更新');
  selectIn(h, null);
  time += 1200; h.paintPad();
  assert.ok(!t3.childNodes.includes(reply3), '松开选区就换上新的');
  assert.match(t3.all, /我先读一下。。。。。。。。。/);

  // 跑完：最后一轮也折叠，只露最后一条回复；印章不再重复用时
  msgs.push({ n: 32, role: 'assistant', text: '改好了', turnN: 3, t: 6 });
  const end = { ...live, status: 'completed', endedAt: 2000 + 65000, stamp: { durationMs: 65000, costUsd: 0.02 }, summary: { text: '读了 9 个文件' } };
  h.CM.sess = { ...h.CM.sess, running: false, status: 'idle', msgs: [...msgs], turns: [done(1), done(2), end] };
  time += 1200; h.paintPad();
  const t3b = turns()[2];
  const fold = t3b.childNodes.find((x) => x.isDetails);
  assert.match(fold.html, /干了 1 分 05 秒[\s\S]*我先读一下/, '中途的叙述收进去');
  assert.doesNotMatch(fold.html, /改好了/);
  assert.ok(t3b.childNodes.some((x) => /改好了/.test(x.html) && !x.isDetails), '最后一条回复露在外面');
  const stamp = t3b.childNodes.find((x) => /cm-stamp/.test(x.html));
  assert.match(stamp.html, /\$0\.02/); assert.doesNotMatch(stamp.html, /用时/, '用时只写在折叠条上');

  // 点开折叠：之后重画（这一轮的内容又变了）还开着
  fold.open = true; fold.dataset.user = '1';
  h.CM.sess = { ...h.CM.sess, turns: [done(1), done(2), { ...end, summary: { text: '读了 9 个文件，跑了 1 条命令' } }] };
  time += 1200; h.paintPad();
  const fold2 = turns()[2].childNodes.find((x) => x.isDetails);
  assert.notEqual(fold2, fold);
  assert.equal(fold2.open, true, '展开状态保住');
  // 内容没变的重画：还是同一个节点
  h.paintPad();
  assert.equal(turns()[2].childNodes.find((x) => x.isDetails), fold2);
});

test('做完的一轮折叠：停下 / 失败 / 打断写法不同；没有可收的不折；问答和出错行留在外面', () => {
  const U = code().ux;
  const a = (n, text) => ({ n, role: 'assistant', text });
  const t = (o) => ({ n: 1, startedAt: 1000, endedAt: 46000, ...o });
  assert.equal(U.codeTurnFold(t({ status: 'running', endedAt: null }), [a(1, 'x'), a(2, 'y')], true), null, '没结束不折');
  assert.equal(U.codeTurnFold(t({ status: 'completed' }), [a(1, '只有一句')], false), null, '只有一条回复、没步骤：不折');
  const f = U.codeTurnFold(t({ status: 'completed' }), [a(1, '先看看'), { n: 2, role: 'qa', text: '选 A' }, { n: 3, role: 'tool', text: '读文件' }, { n: 4, role: 'system', text: '出错了', err: true }, a(5, '好了')], true);
  assert.deepEqual(f.inner.map((m) => m.n), [1, 3]);
  assert.deepEqual(f.outer.map((m) => m.n), [2, 4, 5]);
  assert.equal(f.label, '干了 45 秒');
  assert.equal(U.codeTurnFold(t({ status: 'stopped' }), [], true).label, '停下前干了 45 秒');
  assert.equal(U.codeTurnFold(t({ status: 'failed', stamp: { durationMs: 72000 } }), [], true).label, '失败，用了 1 分 12 秒', '有印章按印章的用时');
  assert.equal(U.codeTurnFold(t({ status: 'interrupted', endedAt: null }), [], true).label, '中断前做的事');
});

test('电脑也走增量：带游标续读、合并回包；合不上就丢掉底稿，下一次整份重读', async () => {
  const calls = [];
  let reply;
  const h = code((k) => { if (k.startsWith('session?')) { calls.push(k); return reply; } });
  h.CM.capsEnv = 'local';
  h.changeSession(s1);
  const m1 = { n: 1, role: 'user', text: '你好' }, m2 = { n: 2, role: 'assistant', text: '在' };
  reply = detail(s1, { running: true, cursor: 'c1', msgs: [m1], turns: [{ n: 1, steps: [{ id: 'a', kind: 'read' }] }] });
  await h.loadSess();
  assert.equal(calls.at(-1), 'session?id=' + s1 + '&limit=200&since=');
  reply = { id: s1, since: 'c1', cursor: 'c2', delta: { set: { running: false }, msgs: [[0, 1], m2], turns: [{ n: 1, steps: [[0, 1], { id: 'b', kind: 'run' }] }] } };
  await h.loadSess();
  assert.equal(calls.at(-1), 'session?id=' + s1 + '&limit=200&since=c1');
  assert.deepEqual([...h.CM.sess.msgs].map((m) => m.text), ['你好', '在']);
  assert.deepEqual([...h.CM.sess.turns[0].steps].map((x) => x.id), ['a', 'b']);
  assert.equal(h.CM.sess.running, false);
  assert.equal(h.P.base.cursor, 'c2');
  // 游标对不上（别的窗口、回环重启）：报一次「没能更新」，下次不带游标整份读
  reply = { id: s1, since: 'cX', cursor: 'c3', delta: {} };
  await h.loadSess();
  assert.equal(h.P.base, null);
  assert.ok(h.CM.err);
  reply = detail(s1, { cursor: 'c4', msgs: [m1, m2] });
  await h.loadSess();
  assert.equal(calls.at(-1), 'session?id=' + s1 + '&limit=200&since=');
  assert.equal(h.CM.err, '');
  // 旧版回环不给游标：照样整份读
  reply = detail(s1, { msgs: [m1] });
  await h.loadSess(); await h.loadSess();
  assert.equal(calls.at(-1), 'session?id=' + s1 + '&limit=200&since=');
});

test('上下文小圆环和详情弹层同一套门槛：已用 80% 起黄、90% 起红', () => {
  const h = code();
  const cls = new Set();
  h.add('cm-ctxu', { querySelector: () => null, classList: { toggle: (c, on) => (on ? cls.add(c) : cls.delete(c)) } });
  const at = (pct) => { h.CM.sess = detail(s1, { context: { used: pct * 1000, max: 100000 } }); h.paintCtxU(); return [...cls].sort().join(','); };
  assert.equal(at(79), '');
  assert.equal(at(80), 'hi');
  assert.equal(at(89), 'hi');
  assert.equal(at(90), 'full');
  assert.equal(at(100), 'full');
});

test('额度共享缓存：Code 会话一轮结束刷新一次这家这个号（不等 15 分钟节流），窗口不在前台就等回来再查', async () => {
  const urls = [];
  let reply = detail(s1, { running: true, executor: 'codex', slot: 'main', cursor: 'c1' });
  const h = code(null, {
    vps: (url) => {
      urls.push(url);
      if (url.startsWith('/ai/quota')) return Promise.resolve({ r: { w: [{ name: '5 小时', left: 40 }] } });
      if (url.startsWith('/flow/code/session?')) return Promise.resolve(reply);
      return Promise.resolve({ envs, caps, sessions: { list: [] } }[url.slice('/flow/code/'.length)]);
    },
  });
  h.ctx.lpQuotaWins = (tool, q) => q.r;
  h.ctx.S.features.quotaProbe = true;
  h.CM.capsEnv = 'local';
  const quota = () => urls.filter((u) => u.startsWith('/ai/quota?tool=codex&slot=main'));
  h.ctx.lpQuotaCache.want('codex', 'main'); await pause();
  assert.deepEqual(quota(), ['/ai/quota?tool=codex&slot=main']);
  h.changeSession(s1); await h.loadSess();
  h.ctx.lpQuotaCache.want('codex', 'main');
  assert.equal(quota().length, 1, '15 分钟内不重查');
  reply = detail(s1, { running: false, executor: 'codex', slot: 'main', cursor: 'c2' });
  await h.loadSess(); await pause();
  assert.deepEqual(quota().slice(1), ['/ai/quota?tool=codex&slot=main&force=1'], '一轮结束刷新一次');
  await h.loadSess(); await pause();
  assert.equal(quota().length, 2, '没在跑就不再查');

  // 不在前台：先记成过期，回来后第一次 want 补查
  let t = 0, awake = false;
  const calls = [];
  const Q = h.ux.quotaCache({ load: (...a) => { calls.push(a); return Promise.resolve({}); }, wins: () => ({ w: [] }), now: () => t, awake: () => awake });
  awake = true; Q.want('claude', 'a'); await pause();
  awake = false; t = 60e3; Q.stale('claude', 'a'); await pause();
  assert.equal(calls.length, 1);
  awake = true; Q.want('claude', 'a'); await pause();
  assert.deepEqual(calls.at(-1), ['claude', 'a', false]);
  Q.stale('claude', 'a'); await pause();
  assert.deepEqual(calls.at(-1), ['claude', 'a', true], '在前台：马上强制查');
});

test('存底不卡对话 C：存底进度、跳过、文件夹不存底和没存上底的轮次都有说明，进度行不写走着的秒数', () => {
  const h = code(() => undefined);
  const prog = { state: 'running', phase: 'store', done: 1200, total: 10000, startedAt: 5000, waiting: true };
  const html = h.streamHtml(detail(s1, { running: true, isGit: true, snapProgress: prog }));
  assert.match(html, /AI 要改文件了，等存底完成/);
  assert.match(html, /已存 1,200 \/ 共 10,000 个文件/);
  assert.match(html, /<progress class="cm-snap-bar" max="10000" value="1200"/);
  assert.match(html, /data-cm="skip-snap"/);
  assert.match(html, /data-cm="folder-nosnap" data-v="1"/);
  assert.match(html, /class="cm-clock" data-t0="5000"><\/span>/, '用时交给 cm-clock，HTML 里不写秒数');
  assert.doesNotMatch(h.streamHtml(detail(s1, { running: false, isGit: true, snapProgress: prog })), /cm-snap/, '不在跑就不显示进度');
  const off = h.streamHtml(detail(s1, { isGit: true, folderNoSnap: true }));
  assert.match(off, /设了「不存底」/); assert.match(off, /data-cm="folder-nosnap" data-v="0"/);
  const t = { n: 1, status: 'completed', changedFiles: [{ path: 'a.txt', add: 1 }], noSnap: { reason: 'skipped', text: '' }, canRevert: false };
  assert.match(h.streamHtml(detail(s1, { isGit: true, canRevert: true, turns: [t] })), /这一轮没存上底[^<]*你点了「这一轮先不存底」/);
});
