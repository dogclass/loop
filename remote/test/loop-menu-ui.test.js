'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fixture, source } = require('./helpers/loop-window.js');

function makeClassList(initial = []) {
  const set = new Set(initial);
  return {
    add: (...ks) => ks.forEach((k) => set.add(k)),
    remove: (...ks) => ks.forEach((k) => set.delete(k)),
    contains: (k) => set.has(k),
    toggle: (k, force) => {
      if (force === undefined) { if (set.has(k)) { set.delete(k); return false; } set.add(k); return true; }
      if (force) set.add(k); else set.delete(k);
      return Boolean(force);
    },
  };
}

function menuEnv() {
  const h = fixture({
    ACTS: {},
    Element: class {},
    fmtDay: String,
    fmtTime: String,
    vps: async () => ({}),
    innerWidth: 1280,
    innerHeight: 800,
  });
  h.ctx.document.documentElement.clientWidth = 1280;
  h.ctx.document.hasFocus = () => true;
  h.add('main', { append() {} });
  h.add('page-flow');
  h.run(source('jobview.js'), 'jobview.js');
  h.run(source('flow.js'), 'flow.js');
  h.run('renderNodes = renderFlowMap = renderFlowJobs = () => {};');
  Object.assign(h.ctx, { agCounts() {}, fcJobEvents() {}, agRenderProj() {}, rtLoadRuns() {}, rtRenderPal() {}, RT: { named: true } });

  const secListeners = {};
  const origCreate = h.ctx.document.createElement;
  let secEl = null;
  h.ctx.document.createElement = (tag) => {
    const el = origCreate(tag);
    el.classList = makeClassList();
    el.addEventListener = (type, fn) => { (secListeners[type] ||= []).push(fn); };
    if (tag === 'section' && !secEl) secEl = el;
    return el;
  };

  const task = h.load('task', 'PK, T, FL, sec, towardSubMenu, setSub, renderSub, openMenu, closeMenu, renderMenu, pickAct, subTrail, SUB_STALL_MS, SUB_OPEN_MS');
  return { ...h, task, secListeners };
}

test('P1 纯函数 towardSubMenu：右侧二级菜单三角形判断', () => {
  const { task: { towardSubMenu } } = menuEnv();
  const rect = { left: 360, right: 640, top: 200, bottom: 400 };
  const prev = { x: 200, y: 260 };

  // 斜着朝二级菜单中部、上角、下角走：命中三角形
  assert.equal(towardSubMenu(prev, { x: 260, y: 280 }, rect), true);
  assert.equal(towardSubMenu(prev, { x: 280, y: 235 }, rect), true);
  assert.equal(towardSubMenu(prev, { x: 280, y: 325 }, rect), true);
  // 已经落进二级菜单矩形里：算朝它走
  assert.equal(towardSubMenu(prev, { x: 380, y: 280 }, rect), true);

  // 竖着往上或往下移动（x 不变）：不算朝二级菜单走
  assert.equal(towardSubMenu(prev, { x: 200, y: 310 }, rect), false);
  assert.equal(towardSubMenu(prev, { x: 200, y: 210 }, rect), false);
  // 静止不动：不算
  assert.equal(towardSubMenu(prev, { x: 200, y: 260 }, rect), false);
  // 往左背离二级菜单：不算
  assert.equal(towardSubMenu(prev, { x: 170, y: 270 }, rect), false);
  // 略微往右但角度太陡、超出三角形底边或顶边：不算
  assert.equal(towardSubMenu(prev, { x: 210, y: 360 }, rect), false);
  assert.equal(towardSubMenu(prev, { x: 210, y: 180 }, rect), false);
});

test('P1 纯函数 towardSubMenu：二级菜单开在左侧时三角形朝左同样成立，异常输入安全返回 false', () => {
  const { task: { towardSubMenu } } = menuEnv();
  const leftRect = { left: 20, right: 300, top: 200, bottom: 400 };
  const prev = { x: 460, y: 260 };

  // 朝左斜着走：命中
  assert.equal(towardSubMenu(prev, { x: 380, y: 290 }, leftRect), true);
  assert.equal(towardSubMenu(prev, { x: 360, y: 230 }, leftRect), true);
  assert.equal(towardSubMenu(prev, { x: 250, y: 260 }, leftRect), true);

  // 竖直移动、往右背离、角度过陡：均不命中
  assert.equal(towardSubMenu(prev, { x: 460, y: 320 }, leftRect), false);
  assert.equal(towardSubMenu(prev, { x: 490, y: 270 }, leftRect), false);
  assert.equal(towardSubMenu(prev, { x: 450, y: 370 }, leftRect), false);

  // 支持 width/height 形式和边界输入
  assert.equal(towardSubMenu({ x: 100, y: 250 }, { x: 150, y: 260 }, { left: 200, top: 200, width: 200, height: 200 }), true);
  assert.equal(towardSubMenu(null, { x: 1, y: 1 }, leftRect), false);
  assert.equal(towardSubMenu(prev, { x: NaN, y: 260 }, leftRect), false);
  assert.equal(towardSubMenu(prev, { x: 380, y: 290 }, { left: 100, right: 100, top: 200, bottom: 400 }), false);
});

test('P1 行为：朝二级菜单斜移不切行、停住超 300ms 才切、竖直换行立即切、左侧二级菜单与键盘行为一致', () => {
  const h = menuEnv();
  const makeRow = (sub) => {
    const row = {
      dataset: sub ? { sub } : {},
      classList: makeClassList(),
      attrs: {},
      setAttribute(k, v) { this.attrs[k] = String(v); },
      getBoundingClientRect: () => ({ left: 120, right: 350, top: sub === 'eff' ? 240 : 280, bottom: sub === 'eff' ? 276 : 316, height: 36 }),
      closest(sel) {
        if (sel.includes('#lp-pkm2')) return null;
        if (sel.includes('#lp-pkm .lp-mi')) return row;
        return null;
      },
      matches(sel) { return Boolean(sub) && sel.includes('[data-sub]'); },
      focus() { h.ctx.document.activeElement = row; },
    };
    return row;
  };
  const effRow = makeRow('eff');
  const moreRow = makeRow('more');
  const mdlRow = makeRow('');

  let subRect = { left: 360, right: 640, top: 200, bottom: 400 };
  const subItems = [
    { focus() { h.ctx.document.activeElement = this; }, classList: makeClassList(['on']) },
    { focus() { h.ctx.document.activeElement = this; }, classList: makeClassList() },
  ];

  const pkm = h.add('lp-pkm', {
    hidden: false,
    scrollTop: 0,
    scrollHeight: 260,
    style: {},
    getBoundingClientRect: () => ({ left: 120, right: 350, top: 120, bottom: 380, width: 230, height: 260 }),
    querySelector: (sel) => (sel.includes('data-sub="eff"') ? effRow : sel.includes('data-sub="more"') ? moreRow : effRow),
    querySelectorAll: (sel) => (sel.includes('[data-sub]') ? [effRow, moreRow] : []),
  });
  const pkm2 = h.add('lp-pkm2', {
    hidden: true,
    offsetHeight: 200,
    style: {},
    getBoundingClientRect: () => subRect,
    contains: (el) => subItems.includes(el),
    querySelector: (sel) => (sel.includes('.on') ? subItems[0] : subItems[0]),
    querySelectorAll: () => subItems,
    closest: (sel) => (sel.includes('#lp-pkm2') ? pkm2 : null),
  });
  const triggerBtn = h.add('lp-pk-model', {
    hidden: false,
    dataset: { v: 'model' },
    getBoundingClientRect: () => ({ left: 200, right: 320, top: 420, bottom: 450 }),
  });
  h.add('lp-c-exec', {
    value: 'codex',
    options: [{ value: 'codex', textContent: 'Codex', disabled: false }],
  });
  h.task.FL.mdlFor = 'codex';
  h.task.FL.mdl = [
    { id: 'm1', name: 'M1', efforts: ['low', 'medium', 'high'] },
    { id: 'm2', name: 'M2', efforts: ['low', 'medium'] },
    { id: 'm3', name: 'M3', efforts: ['low'] },
    { id: 'm4', name: 'M4', efforts: ['low'] },
    { id: 'm5', name: 'M5', efforts: ['low'] },
    { id: 'm6', name: 'M6', efforts: ['low'] },
  ];

  h.task.PK.open = 'model';
  h.task.setSub('eff');
  assert.equal(h.task.PK.sub, 'eff');
  assert.equal(pkm2.hidden, false);
  h.timers.clear();

  const fire = (type, ev) => (h.secListeners[type] || []).forEach((fn) => fn(ev));
  // 模拟真实 Chromium 顺序：进入新行先发 mouseover，紧跟一个同坐标 mousemove
  const enterRow = (row, clientX, clientY) => {
    fire('mouseover', { target: row, clientX, clientY });
    fire('mousemove', { target: row, clientX, clientY });
  };
  const lastTimer = () => [...h.timers.values()].at(-1);

  // 0) 二级菜单未开时：悬停进入 effRow（mouseover + 同坐标 mousemove + 行内微移 mousemove），50ms 定时器不被清掉，到期正常打开
  h.task.setSub(null);
  h.timers.clear();
  enterRow(effRow, 200, 260);
  assert.equal(h.task.PK.sub, null, '刚悬停进来应等待短暂延迟再开');
  assert.equal(h.timers.size, 1, '同坐标 mousemove 不能清掉 mouseover 刚挂的打开定时器');
  assert.equal(lastTimer().ms, h.task.SUB_OPEN_MS);
  fire('mousemove', { target: effRow, clientX: 202, clientY: 260 });
  assert.equal(h.timers.size, 1, '二级菜单未开时，行内 mousemove 不能清掉 mouseover 挂的定时器');
  lastTimer().fn();
  assert.equal(h.task.PK.sub, 'eff', '50ms 到期后应正常打开二级菜单');
  assert.equal(pkm2.hidden, false);
  h.timers.clear();

  // 1) 在 eff 行记录起点，斜着朝右侧二级菜单扫过 more 行（mouseover + 同坐标 mousemove）：不立即切换，300ms 停顿兜底仍在
  fire('mousemove', { target: effRow, clientX: 200, clientY: 260 });
  enterRow(moreRow, 260, 285);
  assert.equal(h.task.PK.sub, 'eff', '斜着朝二级菜单扫过别的行（含紧随的同坐标 mousemove）不能切换');
  assert.equal(lastTimer().ms, 300, '三角形内停顿兜底应为 300ms');

  // 1b) 慢速斜移中出现纯竖向 1px 步进：基于多采样 / ≥4px 之前参考点，依然判为朝二级菜单走，不误切
  fire('mousemove', { target: moreRow, clientX: 261, clientY: 286 });
  fire('mousemove', { target: moreRow, clientX: 262, clientY: 286 });
  fire('mousemove', { target: moreRow, clientX: 262, clientY: 287 });
  assert.equal(h.task.PK.sub, 'eff', '慢速斜移中的 1px 竖向步进不应误切二级菜单');

  // 2) 移进二级菜单 #lp-pkm2：清掉停顿定时器，保持 eff
  enterRow(pkm2, 380, 290);
  assert.equal(h.timers.size, 0, '进入二级菜单应清掉挂起定时器');
  assert.equal(h.task.PK.sub, 'eff');

  // 3) 再次从 eff 斜着滑到 more 后停住不动超过 300ms：触发兜底切到 more
  fire('mousemove', { target: effRow, clientX: 200, clientY: 260 });
  enterRow(moreRow, 260, 285);
  assert.equal(h.task.PK.sub, 'eff');
  const stall = lastTimer();
  assert.equal(stall.ms, 300);
  stall.fn();
  assert.equal(h.task.PK.sub, 'more', '在三角形里停住超过 300ms 应切到鼠标底下那一行');

  // 4) 竖直从 more 移到 eff（非朝二级菜单方向）：立即切换，不再有 240ms 迟滞
  h.timers.clear();
  fire('mousemove', { target: moreRow, clientX: 220, clientY: 295 });
  enterRow(effRow, 220, 255);
  assert.equal(h.task.PK.sub, 'eff', '竖直移动应立刻切换');
  assert.equal(h.timers.size, 0, '竖直切换不应再挂 240ms 等待');

  // 5) 竖直移到没有二级菜单的普通模型行：立刻关闭二级菜单
  fire('mousemove', { target: effRow, clientX: 220, clientY: 255 });
  enterRow(mdlRow, 220, 190);
  assert.equal(h.task.PK.sub, null, '竖直离开带二级菜单的行应立刻收起二级菜单');

  // 6) 二级菜单因为右边放不下而开在左侧：朝左斜移（含同坐标 mousemove）保持，竖移立刻切
  subRect = { left: 10, right: 110, top: 200, bottom: 400 };
  h.task.setSub('eff');
  h.timers.clear();
  fire('mousemove', { target: effRow, clientX: 250, clientY: 260 });
  enterRow(moreRow, 180, 285);
  assert.equal(h.task.PK.sub, 'eff', '二级菜单在左侧时，朝左斜移扫过别的行不切换');
  assert.equal(lastTimer().ms, 300);
  enterRow(moreRow, 180, 310);
  assert.equal(h.task.PK.sub, 'more', '左侧菜单下改为竖移应立刻切换');

  // 7) 键盘 → 进二级菜单、↑↓ 切换选项、← 回到原行、点击切换、Esc 关闭菜单并回焦点到锚按钮
  h.task.setSub(null);
  h.task.pickAct('pk-sub', 'eff');
  assert.equal(h.task.PK.sub, 'eff', '点击带二级菜单的行应打开二级菜单');
  h.task.pickAct('pk-sub', 'eff');
  assert.equal(h.task.PK.sub, null, '再次点击应关闭二级菜单');

  // 在三角形里斜移进入某行后改为竖直移动（不离开该行，只触发 mousemove）：应立刻切换
  subRect = { left: 360, right: 640, top: 200, bottom: 400 };
  h.task.setSub('eff');
  h.timers.clear();
  fire('mousemove', { target: effRow, clientX: 200, clientY: 260 });
  enterRow(moreRow, 250, 285);
  assert.equal(h.task.PK.sub, 'eff');
  fire('mousemove', { target: moreRow, clientX: 250, clientY: 305 });
  assert.equal(h.task.PK.sub, 'more', '在目标行内改为竖直移动后应立即切换，不死等 300ms');

  h.task.setSub(null);
  effRow.focus();
  const fireKey = (key) => {
    let prevented = false, stopped = false;
    (h.events.keydown || []).forEach((fn) => fn({
      key,
      target: h.ctx.document.activeElement || { id: '' },
      preventDefault() { prevented = true; },
      stopPropagation() { stopped = true; },
    }));
    return { prevented, stopped };
  };
  const rRight = fireKey('ArrowRight');
  assert.equal(rRight.prevented, true);
  assert.equal(h.task.PK.sub, 'eff');
  assert.equal(h.ctx.document.activeElement, subItems[0]);

  fireKey('ArrowDown');
  assert.equal(h.ctx.document.activeElement, subItems[1]);
  fireKey('ArrowUp');
  assert.equal(h.ctx.document.activeElement, subItems[0]);

  fireKey('ArrowLeft');
  assert.equal(h.task.PK.sub, null);
  assert.equal(h.ctx.document.activeElement, effRow);

  fireKey('Escape');
  assert.equal(h.task.PK.open, '');
  assert.equal(pkm.hidden, true);
  assert.equal(h.ctx.document.activeElement, triggerBtn);
});
