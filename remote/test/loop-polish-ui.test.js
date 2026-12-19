'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fixture, deferred, source } = require('./helpers/loop-window.js');

const caps = { executors: [{ id: 'codex', available: true }] };
const envs = { list: [{ id: 'local', supported: true, online: true }] };
const s1 = 'csPolish1', s2 = 'csPolish2';
const detail = (id, props = {}) => ({ id, msgs: [], turns: [], queue: [], executor: 'codex', ...props });

function makeEventTarget(extra = {}) {
  const listeners = new Map();
  return {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type);
      if (!list) return;
      const i = list.indexOf(fn);
      if (i >= 0) list.splice(i, 1);
    },
    fire(type, evt = {}) {
      for (const fn of [...(listeners.get(type) || [])]) fn(evt);
    },
    _listeners: listeners,
    ...extra,
  };
}

function makeCodeEnv(handler, extra = {}) {
  const revoked = [];
  let blobSeq = 0;
  const h = fixture({
    LPT: { mode: 'code', version: 1, page() {}, showPage() {} },
    URL: {
      createObjectURL: (f) => `blob:${f?.name || 'img'}:${++blobSeq}`,
      revokeObjectURL: (u) => revoked.push(u),
    },
    vps: (url, opt) => {
      const key = url.slice('/flow/code/'.length);
      return Promise.resolve(handler?.(key, opt?.body) ?? ({ envs, caps, sessions: { list: [] } }[key]));
    },
    ...extra,
  });
  h.ctx.S.features.codeMode = true;
  h.run('const FL = { nodes: [] }');
  h.store.set(h.ctx.LPUX.GUIDE_KEY, '1');
  const p = h.load(
    'code',
    'CM, build, changeSession, loadCaps, syncDraft, dk, attachments, activePend, addImg, dropImg, softRemoveImg, undoImg, commitRemoveImg, paintImgs, paintPad, paintSend, send, changesTab, viewKey, filesTab, sideTab, bgTab, quotaMenu, feed, removedImgs',
  );
  return { ...h, ...p, revoked, ux: h.ctx.LPUX };
}

function setupImgsBar(h, id = s1) {
  const input = h.add('cm-input', { value: '', dispatchEvent() { h.ux.draftPut(h.dk(), input.value); } });
  const sendBtn = h.add('cm-send');
  h.add('cm-stop');
  h.add('cm-queue');
  h.add('cm-hint');
  const sr = h.add('cm-imgs-sr', { role: 'status' });
  const bar = h.add('cm-imgs', makeEventTarget({
    querySelector(sel) {
      const m = /\[data-rm="(\d+)"\]/.exec(sel);
      if (m && this.innerHTML.includes(`data-rm="${m[1]}"`)) {
        const btn = {
          dataset: { cm: 'img-undo', rm: m[1] },
          focus() { h.ctx.document.activeElement = this; },
          closest: (s) => (s === `[data-rm="${m[1]}"]` ? btn : null),
        };
        return btn;
      }
      const x = /\[data-cm="img-x"\]\[data-i="(\d+)"\]/.exec(sel);
      if (x && this.innerHTML.includes(`data-cm="img-x" data-i="${x[1]}"`)) {
        const btn = {
          dataset: { cm: 'img-x', i: x[1] },
          focus() { h.ctx.document.activeElement = this; },
        };
        return btn;
      }
      return null;
    },
  }));
  h.changeSession(id);
  h.CM.dir = '/work';
  h.CM.exec = 'codex';
  if (id) h.CM.sess = detail(id);
  h.syncDraft();
  return { input, sendBtn, sr, bar };
}

function clickDataCm(h, dataset, extras = {}) {
  const target = {
    dataset,
    getAttribute() { return null; },
    closest(sel) {
      if (sel === '[data-cm]') return target;
      if (sel === '.cm-img' && extras.cardWidth) return { getBoundingClientRect: () => ({ width: extras.cardWidth }) };
      return null;
    },
  };
  for (const fn of h.events.click || []) fn({ target });
}

function flushTimersByMs(timers, ms) {
  let fired = 0;
  for (const [id, t] of [...timers.entries()]) {
    if (t.ms === ms) {
      timers.delete(id);
      t.fn();
      fired++;
    }
  }
  return fired;
}

// ========================================================================= D1

test('D1.1 / D1.3 / D1.5 / D1.7：移除附件原位同宽占位、后项不挪位、撤销恢复顺序不重传、仅剩占位不提前藏条', () => {
  let fetchCalls = 0;
  const h = makeCodeEnv(null, { fetch: () => { fetchCalls++; return Promise.resolve({ ok: true, json: async () => ({ aid: 'new' }) }); } });
  const { bar } = setupImgsBar(h);
  const a = { aid: 'a1', name: '甲.png', size: 1200, url: 'blob:a' };
  const b = { aid: 'b1', name: '乙.png', size: 2400, url: 'blob:b' };
  const c = { aid: 'c1', name: '丙.png', size: 3600, url: 'blob:c' };
  h.CM.pend.push(a, b, c);
  h.paintImgs();

  // 点第 0 项的 ×：原位变同宽占位，乙/丙仍在下标 1、2，不往前挪
  clickDataCm(h, { cm: 'img-x', i: '0' }, { cardWidth: 60 });
  assert.match(bar.innerHTML, /class="cm-img cm-img-rm"[^>]*style="width:60px"/);
  assert.match(bar.innerHTML, /已移除[\s\S]*·[\s\S]*撤销/);
  assert.match(bar.innerHTML, /data-cm="img-x" data-i="1"[^>]*aria-label="去掉 乙\.png"/);
  assert.match(bar.innerHTML, /data-cm="img-x" data-i="2"[^>]*aria-label="去掉 丙\.png"/);
  assert.deepEqual(h.revoked, [], '占位期间不提前释放预览地址');

  // 连点同一个下标位置不会删到乙
  clickDataCm(h, { cm: 'img-x', i: '0' });
  assert.equal(h.activePend().map((x) => x.aid).join(','), 'b1,c1');

  // 点撤销：甲回到下标 0，顺序不变，不重新上传，预览图完好
  const rmId = bar.innerHTML.match(/data-rm="(\d+)"/)[1];
  clickDataCm(h, { cm: 'img-undo', rm: rmId });
  assert.deepEqual([...h.activePend().map((x) => x.aid)], ['a1', 'b1', 'c1']);
  assert.equal(fetchCalls, 0, '已传好的撤销后不重新上传');
  assert.match(bar.innerHTML, /src="blob:a"/);
  assert.deepEqual(h.revoked, []);

  // 仅剩 1 张图被移除：附件条只剩占位时不提前隐藏，生效后才隐藏并释放 blob
  h.CM.pend.splice(1, 2);
  h.paintImgs();
  clickDataCm(h, { cm: 'img-x', i: '0' });
  assert.equal(bar.hidden, false, '只剩占位时附件条不提前消失');
  assert.equal(flushTimersByMs(h.timers, 4000), 1);
  assert.equal(bar.hidden, false, '收起动画未结束前仍在条里');
  assert.equal(flushTimersByMs(h.timers, 180), 1);
  assert.equal(bar.hidden, true, '移除生效后附件条隐藏');
  assert.deepEqual(h.revoked, ['blob:a']);
});

test('D1.2：需同时满足过 4 秒且指针离开附件条才收起；触屏按 4 秒算；减少动效时无收起动画', () => {
  // 场景一：指针停在附件条里，4 秒到了不收起，离开后才平滑收起
  const h = makeCodeEnv();
  const { bar } = setupImgsBar(h);
  h.CM.pend.push({ aid: 'a1', name: '甲.png', size: 100, url: 'blob:1' });
  h.paintImgs();
  bar.fire('pointerenter', { pointerType: 'mouse' });
  clickDataCm(h, { cm: 'img-x', i: '0' });

  assert.equal(flushTimersByMs(h.timers, 4000), 1);
  assert.equal(h.CM.pend.length, 1, '指针还在附件条里，过 4 秒不收起');
  assert.deepEqual(h.revoked, []);

  bar.fire('pointerleave');
  assert.match(bar.innerHTML, /cm-img-rm collapsing/, '指针离开后进入平滑收起');
  assert.equal(flushTimersByMs(h.timers, 180), 1);
  assert.equal(h.CM.pend.length, 0);
  assert.deepEqual(h.revoked, ['blob:1']);

  // 场景二：指针在 4 秒前离开，仍等到 4 秒才收起
  h.CM.pend.push({ aid: 'a2', name: '乙.png', size: 100, url: 'blob:2' });
  h.paintImgs();
  bar.fire('pointerenter', { pointerType: 'mouse' });
  clickDataCm(h, { cm: 'img-x', i: '0' });
  bar.fire('pointerleave');
  assert.equal(h.CM.pend.length, 1, '不到 4 秒离开不提前收起');
  assert.equal(flushTimersByMs(h.timers, 4000), 1);
  assert.equal(flushTimersByMs(h.timers, 180), 1);
  assert.equal(h.CM.pend.length, 0);

  // 场景三：触屏点击（pointerType: touch）没有离开，按 4 秒直接收起
  h.CM.pend.push({ aid: 'a3', name: '丙.png', size: 100, url: 'blob:3' });
  h.paintImgs();
  bar.fire('pointerenter', { pointerType: 'touch' });
  clickDataCm(h, { cm: 'img-x', i: '0' });
  assert.equal(flushTimersByMs(h.timers, 4000), 1);
  assert.equal(flushTimersByMs(h.timers, 180), 1);
  assert.equal(h.CM.pend.length, 0);

  // 场景四：prefers-reduced-motion: reduce 时 4 秒一到直接生效，不走 180ms 动画
  const h2 = makeCodeEnv(null, { matchMedia: (q) => ({ matches: /prefers-reduced-motion/.test(q), addEventListener() {} }) });
  setupImgsBar(h2);
  h2.CM.pend.push({ aid: 'a4', name: '丁.png', size: 100, url: 'blob:4' });
  h2.paintImgs();
  clickDataCm(h2, { cm: 'img-x', i: '0' });
  assert.equal(flushTimersByMs(h2.timers, 4000), 1);
  assert.equal(h2.CM.pend.length, 0, '减少动效时直接收起');
  assert.deepEqual(h2.revoked, ['blob:4']);
});

test('D1.4：占位还在时发送不带被移除附件，仅剩占位时禁发；切会话立刻生效并清理', async () => {
  const sentBodies = [];
  const h = makeCodeEnv((k, b) => (b ? (sentBodies.push(b), { id: s1 }) : k.startsWith('session?') ? detail(s1) : null));
  const { input, sendBtn } = setupImgsBar(h, s1);
  await h.loadCaps();

  // 仅剩被移除的占位且无文字：发送键禁用
  h.CM.pend.push({ aid: 'a1', name: '甲.png', size: 100, url: 'blob:a1' });
  h.paintImgs();
  clickDataCm(h, { cm: 'img-x', i: '0' });
  assert.equal(sendBtn.disabled, true);
  await h.send();
  assert.equal(sentBodies.length, 0);

  // 有另一张未移除的图乙 + 占位甲：发送只带乙，不带甲
  h.CM.pend.push({ aid: 'b1', name: '乙.png', size: 100, url: 'blob:b1' });
  h.paintImgs();
  input.value = '只发乙';
  h.paintSend();
  assert.equal(sendBtn.disabled, false);
  await h.send();
  assert.equal(sentBodies.length, 1);
  assert.deepEqual([...sentBodies[0].images], ['b1']);

  // 切换到别的会话：占位直接收掉、移除生效、释放 blob
  h.changeSession(s2);
  h.syncDraft();
  assert.deepEqual(h.revoked, ['blob:b1', 'blob:a1']);
  h.changeSession(s1);
  h.syncDraft();
  assert.equal(h.CM.pend.length, 0, '切回原会话不再出现已移除附件');
});

test('D1 上传中边界：传到一半被移除再撤销（传完前 / 传完后 / 失败后），不重复上传也不丢失', async () => {
  const fetches = [];
  const h = makeCodeEnv(null, {
    fetch: () => {
      const d = deferred();
      fetches.push(d);
      return d.promise;
    },
  });
  const { bar } = setupImgsBar(h);

  // 1) 上传中移除 -> 上传完成 -> 撤销：拿到 aid 且只发了 1 次上传
  h.addImg({ name: '一.png', size: 500, type: 'image/png' });
  assert.equal(fetches.length, 1);
  clickDataCm(h, { cm: 'img-x', i: '0' });
  fetches[0].resolve({ ok: true, json: async () => ({ aid: 'aid-1' }) });
  await new Promise((r) => setImmediate(r));
  const rm1 = bar.innerHTML.match(/data-rm="(\d+)"/)[1];
  clickDataCm(h, { cm: 'img-undo', rm: rm1 });
  assert.equal(h.activePend()[0].aid, 'aid-1');
  assert.equal(fetches.length, 1, '绝不重复上传');

  // 2) 上传中移除 -> 还没传完就撤销 -> 随后传完：同一请求落位，不重复上传
  h.addImg({ name: '二.png', size: 600, type: 'image/png' });
  assert.equal(fetches.length, 2);
  clickDataCm(h, { cm: 'img-x', i: '1' });
  const rm2 = bar.innerHTML.match(/data-rm="(\d+)"/)[1];
  clickDataCm(h, { cm: 'img-undo', rm: rm2 });
  assert.equal(h.activePend()[1].aid, '');
  fetches[1].resolve({ ok: true, json: async () => ({ aid: 'aid-2' }) });
  await new Promise((r) => setImmediate(r));
  assert.equal(h.activePend()[1].aid, 'aid-2');
  assert.equal(fetches.length, 2);

  // 3) 上传中移除 -> 4 秒生效彻底移除 -> 迟到回包不复活
  h.addImg({ name: '三.png', size: 700, type: 'image/png' });
  clickDataCm(h, { cm: 'img-x', i: '2' });
  flushTimersByMs(h.timers, 4000);
  flushTimersByMs(h.timers, 180);
  fetches[2].resolve({ ok: true, json: async () => ({ aid: 'aid-3' }) });
  await new Promise((r) => setImmediate(r));
  assert.equal(h.CM.pend.length, 2);

  // 4) 上传中移除 -> 占位期间失败不弹窗 -> 撤销后自动重试上传成功
  h.addImg({ name: '四.png', size: 800, type: 'image/png' });
  clickDataCm(h, { cm: 'img-x', i: '2' });
  fetches[3].reject(new Error('断线'));
  await new Promise((r) => setImmediate(r));
  assert.equal(h.notices.length, 0, '已移除的上传失败不打扰用户');
  const rm4 = bar.innerHTML.match(/data-rm="(\d+)"/)[1];
  clickDataCm(h, { cm: 'img-undo', rm: rm4 });
  assert.equal(fetches.length, 5, '撤销后重传一次');
  fetches[4].resolve({ ok: true, json: async () => ({ aid: 'aid-4' }) });
  await new Promise((r) => setImmediate(r));
  assert.equal(h.activePend()[2].aid, 'aid-4');
});

test('D1.6：键盘点 × 焦点落到撤销、占位收起焦点回输入框，读屏播报「已移除 <文件名>，可以撤销」', () => {
  const h = makeCodeEnv();
  const { input, sr } = setupImgsBar(h);
  h.CM.pend.push({ aid: 'a1', name: '账单.png', size: 100, url: 'blob:bill' });
  h.paintImgs();

  clickDataCm(h, { cm: 'img-x', i: '0' });
  assert.equal(sr.textContent, '已移除 账单.png，可以撤销');
  assert.equal(h.ctx.document.activeElement?.dataset?.cm, 'img-undo', '点 × 后焦点落到撤销按钮');

  flushTimersByMs(h.timers, 4000);
  flushTimersByMs(h.timers, 180);
  assert.equal(h.ctx.document.activeElement, input, '占位收起后焦点回到输入框');
});

// ========================================================================= D2

test('D2.1 / D2.3 / D2.4 / D2.5：UX.skel 支持行数与形态、带 role=status 与 aria-label，CSS 150ms 延迟与夜墨/减动效完备', () => {
  const h = fixture();
  const U = h.ctx.LPUX;

  const s2 = U.skel(2);
  assert.equal((s2.match(/class="lp-skel(?:\s|")/g) || []).length, 2);
  assert.match(s2, /role="status" aria-busy="true" aria-label="读取中"/);
  assert.match(s2, /class="lp-sr">读取中…<\/span>/);

  const s3 = U.skel(3);
  assert.equal((s3.match(/class="lp-skel(?:\s|")/g) || []).length, 3);
  assert.match(s3, /aria-label="读取中"/);

  for (const kind of ['chat', 'chart', 'task', 'panel', 'list']) {
    const html = U.skel(kind, '正在读取数据…');
    assert.match(html, /role="status" aria-busy="true" aria-label="正在读取数据"/);
    assert.match(html, /class="lp-sr">正在读取数据…<\/span>/);
  }

  const css = source('loop/loop.css');
  assert.match(css, /\.lp-skel-g\s*\{[^}]*opacity:\s*0;[^}]*animation:\s*lp-skel-in\s+160ms\s+ease\s+150ms\s+forwards/);
  assert.match(css, /@keyframes lp-skel-breathe\s*\{[\s\S]*?var\(--panel2\)[\s\S]*?var\(--hover\)/);
  assert.match(css, /html\[data-loop\]\[data-theme="dark"\]\s*\.lp-skel\s*\{[^}]*lp-skel-breathe-dark/);
  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?\.lp-skel-g\s*\{\s*opacity:\s*1;\s*animation:\s*none;/);
  assert.match(css, /\.lp-skel-task\s*\{[^}]*min-height:\s*120px/);
  assert.match(css, /\.lp-skel-panel\s*\{[^}]*min-height:\s*84px/);
});

test('D2.2 / D2.6：Code / 设置 / 任务详情整块读取用骨架条，下拉和行内句保留文字，失败回退报错与重试', () => {
  // 1) loop-code.js：更改、文件树、侧边对话、后台任务均用骨架；失败时退回报错 + 重试；下拉额度菜单保留文字
  const hc = makeCodeEnv();
  hc.CM.id = s1;
  hc.CM.sess = null;
  for (const fn of [hc.changesTab, hc.filesTab, hc.sideTab, hc.bgTab]) {
    const out = fn();
    assert.match(out, /class="lp-skel-g[^"]*" role="status" aria-busy="true" aria-label="/);
  }
  hc.CM.sess = detail(s1);
  hc.CM.view.key = 'pending';
  hc.CM.view.data = null;
  assert.match(hc.changesTab(), /lp-skel-panel/);
  hc.CM.view.err = '网络断了';
  hc.CM.view.key = hc.viewKey(hc.CM.sess, hc.CM.view);
  const chgErr = hc.changesTab();
  assert.doesNotMatch(chgErr, /lp-skel/);
  assert.match(chgErr, /没能读取改动.*重新读取/);

  hc.CM.files.list = null;
  hc.CM.files.err = '';
  assert.match(hc.filesTab(), /lp-skel-list/);
  hc.CM.files.err = '目录不可读';
  const fileErr = hc.filesTab();
  assert.doesNotMatch(fileErr, /lp-skel-list/);
  assert.match(fileErr, /文件清单没读到.*重试/);

  // 额度下拉菜单不换骨架
  assert.doesNotMatch(hc.quotaMenu(), /lp-skel/);
  assert.match(hc.quotaMenu(), /读取中…/);

  // 2) loop-pages.js：设置页四大分区用骨架；失败退回报错 + 重试；行内「空间：读取中…」不换
  const hp = fixture({
    AI: {},
    ACTS: {},
    fmtTime: String,
    fmtBytes: String,
    vps: async () => ({}),
    nodeApi: async () => ({}),
    localAccountPage() {},
  });
  hp.part('app.js', 'function renderUpdate(', '// ---------------------------------------------------------------- 连接状态');
  hp.ctx.S.page = 'settings';
  hp.ctx.S.features.quotaProbe = true;
  hp.ctx.S.features.acctPick = true;
  hp.ctx.S.features.accounts = true;
  hp.ctx.S.features.phoneRelay = true;
  const setEl = hp.add('page-settings');
  const pages = hp.load('pages', 'P, setPaint, cloudIn');
  pages.setPaint();
  assert.ok((setEl.innerHTML.match(/class="lp-skel-g/g) || []).length >= 4, '设置页 4 个等数据分区全部用骨架');
  assert.match(setEl.innerHTML, /aria-label="读取中"/);

  pages.P.st = { failed: '本机无响应' };
  pages.P.pick = { failed: '读不到挑号' };
  pages.P.cloud = { failed: '云端超时' };
  pages.P.relay = { failed: '接力失败' };
  pages.P.snap = { failed: '存底读不到' };
  pages.setPaint();
  assert.doesNotMatch(setEl.innerHTML, /lp-skel/);
  assert.match(setEl.innerHTML, /读取失败：存底读不到[\s\S]*data-lps="snap-load"/);
  assert.match(setEl.innerHTML, /读取失败：本机无响应[\s\S]*重新读取/);
  assert.match(setEl.innerHTML, /读取失败：云端超时[\s\S]*重新读取/);
  assert.match(setEl.innerHTML, /读取失败：接力失败[\s\S]*重新读取/);

  // 行内小句不换骨架
  const inlineCloud = pages.cloudIn({ email: 'a@b.c', space: null });
  assert.match(inlineCloud, /空间：读取中…/);
  assert.doesNotMatch(inlineCloud, /lp-skel/);

  // 3) loop-task.js：单子详情主体、文件预览、主控对话、侧边对话用骨架；失败照旧报错；下拉菜单不换
  const ht = fixture({
    ACTS: {},
    Element: class {},
    vps: async () => ({}),
    fmtDay: String,
    fmtTime: String,
  });
  ht.add('main', { append() {} });
  ht.add('page-flow');
  ht.run(source('jobview.js'), 'jobview.js');
  ht.run(source('flow.js'), 'flow.js');
  ht.run('renderNodes = renderFlowMap = renderFlowJobs = () => {};');
  Object.assign(ht.ctx, { agCounts() {}, fcJobEvents() {}, agRenderProj() {}, rtLoadRuns() {}, rtRenderPal() {}, RT: { named: true } });
  const task = ht.load('task', 'T, C, SD, colHtml, chatHtml, sdLogHtml, pvMount, quotaMenu, plusMenu');

  assert.match(task.colHtml('j1', null, null), /lp-skel-task/);
  assert.match(task.colHtml('j1', { id: 'j1', title: '整理', status: 'running', executor: 'codex', mode: 'write' }, null), /lp-skel-task/);
  const detailErr = task.colHtml('j1', { id: 'j1', title: '整理', status: 'running', executor: 'codex', mode: 'write' }, { error: '单子读不到' });
  assert.doesNotMatch(detailErr, /lp-skel/);
  assert.match(detailErr, /单子读不到/);

  // 文件预览区等数据时用骨架
  task.T.mode = 'task'; task.T.job = 'j1'; task.T.tab = 'file';
  const pvBox = ht.add('lp-pv', { dataset: { path: 'a.md' }, childElementCount: 0 });
  task.pvMount('j1', { id: 'j1', status: 'done', fileList: [{ path: 'a.md', st: 'M' }] });
  assert.match(pvBox.innerHTML, /class="lp-skel-g" role="status" aria-busy="true" aria-label="正在读取文件"/);

  task.C.loaded = false; task.C.msgs = []; task.C.err = '';
  assert.match(task.chatHtml(), /lp-skel-chat/);
  task.C.err = '连不上';
  assert.doesNotMatch(task.chatHtml(), /lp-skel/);
  assert.match(task.chatHtml(), /重新读取/);

  task.SD.id = 'c1'; task.SD.loaded = false; task.SD.err = '';
  assert.match(task.sdLogHtml('j1', { id: 'j1' }), /lp-skel-chat/);
  task.SD.err = '超时';
  assert.doesNotMatch(task.sdLogHtml('j1', { id: 'j1' }), /lp-skel/);
  assert.match(task.sdLogHtml('j1', { id: 'j1' }), /重新读取/);

  // 任务页下拉菜单不换骨架
  assert.doesNotMatch(task.quotaMenu(), /lp-skel/);
  assert.match(task.quotaMenu(), /读取中…/);
});

// ========================================================================= D3

test('D3.1–D3.5：停底自动跟、上翻锁滚动出「N 条新动态 ↓」、同条吐字不加数、点胶囊/回底/切会话/清空归零', () => {
  let reduced = false;
  const h = makeCodeEnv(null, {
    matchMedia: (q) => ({ matches: /prefers-reduced-motion/.test(q) && reduced, addEventListener() {} }),
  });

  const scrollCalls = [];
  const pad = h.add('cm-pad', makeEventTarget({
    scrollHeight: 1000,
    clientHeight: 500,
    scrollTop: 500,
    scrollTo(opts) {
      scrollCalls.push(opts);
      this.scrollTop = opts.top;
    },
  }));
  const pill = h.add('cm-newpill', makeEventTarget({ hidden: true, textContent: '' }));
  h.add('cm-stream');
  h.add('cm-request');

  // 打开会话（初始跳底）
  h.changeSession(s1);
  h.CM.sess = detail(s1, {
    msgs: [{ n: 1, role: 'user', text: '问' }, { n: 2, role: 'assistant', text: '答' }],
    turns: [{ n: 1, steps: [{ id: 'st1', kind: 'read', file: 'a.js', status: 'done' }] }],
  });
  h.paintPad();
  assert.equal(pad.scrollTop, 1000);
  assert.equal(pill.hidden, true);

  // D3.2：离底 <= 80px（正好 80px）时，来新消息自动跟到底、不出胶囊
  pad.scrollHeight = 1200;
  pad.scrollTop = 620; // 1200 - 620 - 500 = 80
  h.CM.sess = detail(s1, {
    msgs: [
      { n: 1, role: 'user', text: '问' },
      { n: 2, role: 'assistant', text: '答' },
      { n: 3, role: 'assistant', text: '新回复' },
    ],
    turns: [{ n: 1, steps: [{ id: 'st1', kind: 'read', file: 'a.js', status: 'done' }] }],
  });
  h.paintPad();
  assert.equal(pad.scrollTop, 1200, '离底 <= 80px 自动跟到底');
  assert.equal(pill.hidden, true);

  // D3.3：往上翻（离底 > 80px），同一条消息继续吐字：不滚、不加数、不出胶囊
  pad.scrollHeight = 1400;
  pad.scrollTop = 300; // 离底 600px
  h.CM.sess = detail(s1, {
    msgs: [
      { n: 1, role: 'user', text: '问' },
      { n: 2, role: 'assistant', text: '答' },
      { n: 3, role: 'assistant', text: '新回复继续吐字中……' },
    ],
    turns: [{ n: 1, steps: [{ id: 'st1', kind: 'read', file: 'a.js', status: 'done' }] }],
  });
  h.paintPad();
  assert.equal(pad.scrollTop, 300, '同条消息吐字时滚动位置一像素不动');
  assert.equal(pill.hidden, true, '同条消息吐字不重复加数');

  // D3.3：往上翻时来了 1 条新消息 + 2 个新步骤 -> 滚动不动、出「3 条新动态 ↓」
  pad.scrollHeight = 1700;
  h.CM.sess = detail(s1, {
    msgs: [
      { n: 1, role: 'user', text: '问' },
      { n: 2, role: 'assistant', text: '答' },
      { n: 3, role: 'assistant', text: '新回复继续吐字中……' },
      { n: 4, role: 'assistant', text: '下一条' },
    ],
    turns: [{
      n: 1,
      steps: [
        { id: 'st1', kind: 'read', file: 'a.js', status: 'done' },
        { id: 'st2', kind: 'edit', file: 'b.js', status: 'running' },
        { id: 'st3', kind: 'run', detail: 'npm test', status: 'running' },
      ],
    }],
  });
  h.paintPad();
  assert.equal(pad.scrollTop, 300, '新内容到达时不抢滚动');
  assert.equal(pill.hidden, false);
  assert.equal(pill.textContent, '3 条新动态 ↓');

  // 再次吐字更新 st2 状态 + m4 文本：仍停在 3 条，不重复加数
  h.CM.sess.msgs[3].text = '下一条吐更多字';
  h.CM.sess.turns[0].steps[1].status = 'done';
  h.paintPad();
  assert.equal(pad.scrollTop, 300);
  assert.equal(pill.textContent, '3 条新动态 ↓');

  // D3.4：点胶囊平滑滚到底，胶囊消失
  pill.fire('click');
  assert.equal(scrollCalls.length, 1);
  assert.deepEqual({ ...scrollCalls[0] }, { top: 1700, behavior: 'smooth' });
  assert.equal(pill.hidden, true);
  assert.equal(h.feed.unread, 0);

  // 再往上翻来 1 条新动态，减少动效时点胶囊直接到底（不走 smooth）
  reduced = true;
  pad.scrollTop = 200;
  pad.scrollHeight = 1900;
  h.CM.sess.msgs.push({ n: 5, role: 'assistant', text: '再一条' });
  h.paintPad();
  assert.equal(pill.textContent, '1 条新动态 ↓');
  pill.fire('click');
  assert.equal(scrollCalls.length, 1, '减少动效时不调 smooth scrollTo');
  assert.equal(pad.scrollTop, 1900, '减少动效时直接到底');
  assert.equal(pill.hidden, true);

  // D3.4：自己手动滚到底（离底 <= 80px），胶囊消失
  reduced = false;
  pad.scrollTop = 200;
  pad.scrollHeight = 2000;
  h.CM.sess.msgs.push({ n: 6, role: 'assistant', text: '又一条' });
  h.paintPad();
  assert.equal(pill.hidden, false);
  pad.scrollTop = 1440; // 2000 - 1440 - 500 = 60 <= 80
  pad.fire('scroll');
  assert.equal(pill.hidden, true);
  assert.equal(h.feed.unread, 0);

  // D3.5：切会话归零；清空对话归零
  pad.scrollTop = 100;
  h.CM.sess.msgs.push({ n: 7, role: 'assistant', text: '切之前' });
  h.paintPad();
  assert.equal(h.feed.unread, 1);
  h.changeSession(s2);
  assert.equal(h.feed.unread, 0);
  assert.equal(pill.hidden, true);

  // 清空对话归零
  h.CM.sess = detail(s2, { msgs: [{ n: 1, role: 'assistant', text: '第一条' }] });
  h.paintPad();
  pad.scrollTop = 0;
  pad.scrollHeight = 1600;
  h.CM.sess = detail(s2, { msgs: [{ n: 1, role: 'assistant', text: '第一条' }, { n: 2, role: 'assistant', text: '第二条' }] });
  h.paintPad();
  assert.equal(h.feed.unread, 1);
  h.CM.sess = detail(s2, { msgs: [], turns: [] });
  h.paintPad();
  assert.equal(h.feed.unread, 0);
  assert.equal(pill.hidden, true);
});

test('D3.6 / 窄屏触控与无障碍 / 文案守卫：胶囊不挡输入区、原生可聚焦、aria-live=polite、窄屏 >= 44px 且无黑话', () => {
  const h = makeCodeEnv();
  const root = h.add('lp-pg');
  h.add('cm-input');
  h.build(root);

  // 胶囊锚点在 #cm-pad 之后、.cm-composer 之前（不盖在输入框和发送键上）
  const padIdx = root.innerHTML.indexOf('id="cm-pad"');
  const pillIdx = root.innerHTML.indexOf('id="cm-newpill"');
  const compIdx = root.innerHTML.indexOf('cm-composer');
  assert.ok(padIdx >= 0 && pillIdx > padIdx && compIdx > pillIdx, '胶囊锚点在对话区与输入区之间');
  assert.match(root.innerHTML, /<button type="button" class="lp-newpill" id="cm-newpill" aria-live="polite" aria-atomic="true" hidden><\/button>/);
  assert.match(root.innerHTML, /<span class="lp-sr" id="cm-imgs-sr" role="status" aria-live="polite" aria-atomic="true"><\/span>/);

  // CSS：窄屏触控目标 >= 44px，不横向溢出，暖纸/夜墨两套变量，减动效无过渡
  const css = source('loop/loop.css');
  assert.match(css, /html\.lp-narrow\s+\.cm-img-x\s*\{[^}]*width:\s*44px;[^}]*height:\s*44px/);
  assert.match(css, /html\.lp-narrow\s+\.cm-img-undo\s*\{[^}]*min-width:\s*44px;[^}]*min-height:\s*44px/);
  assert.match(css, /html\.lp-narrow\s+\.lp-newpill\s*\{[^}]*min-height:\s*44px/);
  assert.match(css, /html\.lp-narrow\s+\.cm-imgs\s*\{[^}]*max-width:\s*100%/);
  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?\.cm-img-rm,\s*\.lp-newpill\s*\{\s*transition:\s*none;/);
  assert.match(css, /html\[data-loop\]\[data-theme="dark"\]\s*\.lp-newpill\s*\{/);

  // 界面文案大白话：新增文案不含黑话
  const copy = [
    '已移除 · 撤销',
    '已移除 照片.png，可以撤销',
    '已恢复 照片.png',
    '读取中',
    '3 条新动态 ↓',
  ].join('\n');
  assert.doesNotMatch(copy, /local-pc|proj\.|recipe|spec|补丁|验收|沙箱|relay|RPC|tier|skeleton|sheet/i);
});

// ========================================================================= 终审补

test('终审补：批准卡 / 提问卡换了一张算新动态；鼠标连点 × 的第二下不撤销', async () => {
  const h = makeCodeEnv((key, body) => (key === 'send' ? { id: s1 } : ({ envs, caps, sessions: { list: [] } }[key])));
  const keys = (s) => h.ux.codeFeedKeys({ msgs: [], turns: [], ...s });
  assert.ok(keys({ pendingApproval: { aid: 'ap1' } }).includes('pa:ap1'));
  assert.notDeepEqual(keys({ pendingApproval: { aid: 'ap1' } }), keys({ pendingApproval: { aid: 'ap2' } }), '同一轮里接上的下一张批准卡是新的一条');
  assert.ok(keys({ pendingQuestion: { qid: 'q7' } }).includes('pq:q7'));
  assert.notDeepEqual(keys({ pendingQuestion: { qid: 'q7' } }), keys({ pendingQuestion: { qid: 'q8' } }));

  const { bar } = setupImgsBar(h);
  const a = { aid: 'a1', name: '甲.png', size: 1200, url: 'blob:a' };
  h.CM.pend.push(a);
  h.paintImgs();
  clickDataCm(h, { cm: 'img-x', i: '0' }, { cardWidth: 60 });
  const rmId = bar.innerHTML.match(/data-rm="(\d+)"/)[1];
  const undo = { dataset: { cm: 'img-undo', rm: rmId }, getAttribute() { return null; }, closest(sel) { return sel === '[data-cm]' ? undo : null; } };
  for (const fn of h.events.click || []) fn({ target: undo, detail: 2 });
  assert.equal(h.activePend().length, 0, '双击 × 的第二下落在「撤销」上，不能把刚删的又加回来');
  for (const fn of h.events.click || []) fn({ target: undo, detail: 0 });
  assert.equal(h.activePend().length, 1, '键盘触发（detail 为 0）照常撤销');
  for (const fn of h.events.click || []) fn({ target: undo, detail: 1 });
  assert.equal(h.activePend().length, 1);
});

test('终审补：占位收起用关键帧（重画出来的新节点也有动画）、整页重画时已有的骨架条不重新淡入、右栏读不到会话不挂骨架条', () => {
  const css = source('loop/loop.css');
  assert.match(css, /\.cm-img-rm\.collapsing \{[^}]*animation: cm-img-collapse 180ms/);
  assert.match(css, /@keyframes cm-img-collapse \{ to \{[^}]*width: 0/);
  assert.match(css, /\.lp-skel-g\.now \{ opacity: 1; animation: none; \}/);
  const pages = source('loop/loop-pages.js');
  assert.equal((pages.match(/classList\.add\('now'\)/g) || []).length, 2, 'AI 账号页和设置页整页重画后都要标记');
  const h = makeCodeEnv();
  setupImgsBar(h);
  h.CM.sess = null; h.CM.err = '读不到';
  for (const html of [h.changesTab(), h.filesTab(), h.sideTab(), h.bgTab()]) {
    assert.doesNotMatch(html, /lp-skel/);
    assert.match(html, /没读到会话/);
  }
});

test('回环样式里引用的颜色、动效变量都有定义（没定义的不报错，只会静默失效）', () => {
  const files = ['style.css', 'loop/loop.css', 'loop/loop-video.css', 'loop/loop-phone.css'];
  const defined = new Set(files.flatMap(f => [...source(f).matchAll(/(--[\w-]+)\s*:/g)].map(m => m[1])));
  const inline = new Set(['--c', '--idc']); // 由脚本写在元素的 style 上
  for (const f of files.slice(1)) {
    const missing = [...source(f).matchAll(/var\((--[\w-]+)\s*\)/g)].map(m => m[1]).filter(v => !defined.has(v) && !inline.has(v));
    assert.deepEqual([...new Set(missing)], [], f);
  }
});
