'use strict';
// 自绘顶栏：只在自己的程序窗口（product/window，WebView2，无系统标题栏）里出现；
// Edge 应用窗口、普通浏览器里 window.vpscWin 不存在，什么都不做（那里系统标题栏还在）。
// 窗口操作经 window.ipc.postMessage 发给外壳：drag / min / max / close / state，四边缩放发 n s e w ne nw se sw。
(function () {
  if (!window.vpscWin || !window.ipc) return;
  const post = (m) => { try { window.ipc.postMessage(m); } catch { /* 外壳没接 */ } };
  const root = document.documentElement;
  root.classList.add('has-tbar');

  const svg = (d) => `<svg aria-hidden="true" viewBox="0 0 10 10" width="10" height="10">${d}</svg>`;
  const ICON = {
    min: svg('<path d="M0 5.5h10" stroke="currentColor" fill="none"/>'),
    max: svg('<rect x=".5" y=".5" width="9" height="9" stroke="currentColor" fill="none"/>'),
    res: svg('<rect x=".5" y="2.5" width="7" height="7" stroke="currentColor" fill="none"/><path d="M2.5 2.5V.5h7v7h-2" stroke="currentColor" fill="none"/>'),
    close: svg('<path d="M.5.5l9 9M9.5.5l-9 9" stroke="currentColor" fill="none"/>'),
  };
  const key = (k) => 'Ctrl+' + k;
  const goSkin = () => { const b = document.getElementById('skin-btn'); if (b) b.click(); };
  // 编辑命令作用在最后一个有焦点的输入框 / 页面上；菜单按下时不抢焦点
  let lastFocus = null;
  document.addEventListener('focusin', (e) => { if (!e.target.closest || !e.target.closest('.tbar')) lastFocus = e.target; });
  const edit = (cmd) => async () => {
    if (lastFocus && lastFocus.focus) lastFocus.focus();
    if (cmd === 'paste') {
      try { const t = await navigator.clipboard.readText(); if (t) document.execCommand('insertText', false, t); } catch { /* 没权限 */ }
      return;
    }
    document.execCommand(cmd);
  };
  // 回环（<html data-loop>，服务端出页面时就写在标签上，本脚本执行时已在）：换成内嵌式工具栏，下面的「应用 / 编辑」菜单只给经典控制台
  if (root.hasAttribute('data-loop')) { loopBar(); return; }
  const MENUS = {
    app: { label: '应用', items: [
      ['刷新', 'F5', () => location.reload()],
      ['皮肤…', '', goSkin, () => Boolean(document.getElementById('skin-btn'))],
      '-',
      ['最小化', '', () => post('min')],
      ['最大化 / 还原', '', () => post('max')],
      '-',
      ['关闭窗口', 'Alt+F4', () => post('close')],
    ] },
    edit: { label: '编辑', items: [
      ['撤销', key('Z'), edit('undo')],
      ['重做', key('Y'), edit('redo')],
      '-',
      ['剪切', key('X'), edit('cut')],
      ['复制', key('C'), edit('copy')],
      ['粘贴', key('V'), edit('paste')],
      '-',
      ['全选', key('A'), edit('selectAll')],
    ] },
  };

  const bar = document.createElement('div');
  bar.className = 'tbar';
  bar.id = 'tbar';
  bar.innerHTML = `<div class="tb-l"><img src="icon.svg" alt="" width="16" height="16">${Object.entries(MENUS).map(([k, m]) => `<button type="button" class="tb-m" data-m="${k}" aria-haspopup="true" aria-expanded="false">${m.label}</button>`).join('')}</div>
    <div class="tb-drag"></div>
    <div class="tb-r"><button type="button" class="tb-w" data-w="min" aria-label="最小化" title="最小化">${ICON.min}</button><button type="button" class="tb-w" data-w="max" aria-label="最大化" title="最大化">${ICON.max}</button><button type="button" class="tb-w close" data-w="close" aria-label="关闭" title="关闭">${ICON.close}</button></div>
    <div class="tb-pop" role="menu" hidden></div>`;
  const edges = document.createElement('div');
  edges.className = 'tb-edges';
  edges.innerHTML = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'].map((d) => `<i data-rz="${d}"></i>`).join('');

  const pop = bar.querySelector('.tb-pop');
  let openKey = '';
  function closeMenu() {
    openKey = ''; pop.hidden = true;
    bar.querySelectorAll('.tb-m').forEach((b) => { b.classList.remove('on'); b.setAttribute('aria-expanded', 'false'); });
  }
  function openMenu(k) {
    const btn = bar.querySelector(`.tb-m[data-m="${k}"]`);
    openKey = k;
    bar.querySelectorAll('.tb-m').forEach((b) => { const on = b === btn; b.classList.toggle('on', on); b.setAttribute('aria-expanded', String(on)); });
    pop.innerHTML = MENUS[k].items.filter((it) => it === '-' || !it[3] || it[3]()).map((it, i) => it === '-' ? '<hr>'
      : `<button type="button" role="menuitem" data-i="${MENUS[k].items.indexOf(it)}"><span>${it[0]}</span><kbd>${it[1]}</kbd></button>`).join('');
    pop.style.left = (btn.offsetLeft) + 'px';
    pop.hidden = false;
  }
  // 按下不抢焦点（编辑命令要作用在原来的输入框上）
  bar.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    if (e.target.closest('button, .tb-pop')) { e.preventDefault(); return; }
    // 空白处：双击最大化 / 还原，单击按住拖动窗口（按下后系统接管鼠标，dblclick 事件收不到，所以看 detail）
    if (e.detail === 2) post('max'); else post('drag');
  });
  bar.addEventListener('click', (e) => {
    const w = e.target.closest('.tb-w'); if (w) { closeMenu(); post(w.dataset.w); return; }
    const m = e.target.closest('.tb-m'); if (m) { if (openKey === m.dataset.m) closeMenu(); else openMenu(m.dataset.m); return; }
    const it = e.target.closest('.tb-pop button');
    if (it) { const fn = MENUS[openKey].items[+it.dataset.i][2]; closeMenu(); fn(); }
  });
  bar.addEventListener('mouseover', (e) => { const m = e.target.closest('.tb-m'); if (m && openKey && openKey !== m.dataset.m) openMenu(m.dataset.m); });
  document.addEventListener('mousedown', (e) => { if (openKey && !bar.contains(e.target)) closeMenu(); }, true);
  // 菜单开着时 Esc 只收菜单：挂在 window 的捕获阶段最先拿到，吃掉这一下，免得页面（如 Code 页）把它当成「停止这一轮」
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !openKey || e.isComposing || e.keyCode === 229) return;
    e.preventDefault(); e.stopPropagation(); closeMenu();
  }, true);
  window.addEventListener('blur', closeMenu);
  edges.addEventListener('mousedown', (e) => { if (e.button === 0 && e.target.dataset.rz) { e.preventDefault(); post(e.target.dataset.rz); } });

  window.vpscWinState = (s) => {
    root.classList.toggle('tb-max', Boolean(s.max));
    const b = bar.querySelector('[data-w="max"]');
    b.innerHTML = s.max ? ICON.res : ICON.max;
    b.title = s.max ? '还原' : '最大化'; b.setAttribute('aria-label', b.title);
  };
  function mount() {
    document.body.prepend(bar);
    document.body.append(edges);
    post('state'); // 要一次当前是否最大化
  }
  if (document.body) mount(); else document.addEventListener('DOMContentLoaded', mount);

  // ---- 回环的内嵌式工具栏 ----
  // 左段宽度对齐左栏、用左栏底色（☰ 菜单、收起 / 展开左栏、Code / Flow 切换），右段和白纸同底色（AI 账号、窗口三键）；
  // 左栏收起、窄窗口时左段只留按钮。空白处照旧拖动窗口、双击最大化；按钮按下不抢焦点。
  // 菜单不拿焦点（编辑命令要作用在原来的输入框上）：开着时上下键、回车、左右键、Esc 都在 window 捕获阶段处理。
  function loopBar() {
    const ic = (d) => `<svg aria-hidden="true" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
    const win = (d) => `<svg aria-hidden="true" viewBox="0 0 10 10" width="10" height="10" fill="none" stroke="currentColor" stroke-width="1">${d}</svg>`;
    const I = {
      menu: ic('<path d="M5 7h14M5 12h14M5 17h14"/>'),
      sideShown: ic('<rect x="3.5" y="5" width="17" height="14" rx="2.5"/><path d="M9.5 5v14M16 10l-2 2 2 2"/>'),
      sideHidden: ic('<rect x="3.5" y="5" width="17" height="14" rx="2.5"/><path d="M9.5 5v14M14 10l2 2-2 2"/>'),
      code: ic('<path d="m8 8-4 4 4 4M16 8l4 4-4 4M13.5 5.5l-3 13"/>'),
      flow: ic('<rect x="3.5" y="4" width="7" height="5" rx="1.5"/><rect x="13.5" y="15" width="7" height="5" rx="1.5"/><path d="M7 9v1.5a2 2 0 0 0 2 2h6a2 2 0 0 1 2 2V15"/>'),
      acct: ic('<circle cx="12" cy="8.5" r="3.5"/><path d="M5 19.5c.8-3.2 3.6-5 7-5s6.2 1.8 7 5"/>'),
      chev: ic('<path d="m10 7 5 5-5 5"/>'),
      check: ic('<path d="m5.5 12.5 4 4 9-9"/>'),
      // 窗口三键和 Windows 一样 1px 细线：10px 方格画，坐标落在半像素上才清楚
      min: win('<path d="M0 5.5h10"/>'),
      max: win('<rect x=".5" y=".5" width="9" height="9" rx="1"/>'),
      res: win('<rect x=".5" y="2.5" width="7" height="7" rx="1"/><path d="M2.5 2.5V1.5a1 1 0 0 1 1-1h5a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1h-1"/>'),
      close: win('<path d="M.5.5l9 9M9.5.5l-9 9"/>'),
    };
    const APPS = { code: ['Code', 'Code · 直接跟 AI 说要做什么'], flow: ['Flow', 'Flow · 派单、看板、审批'] };
    const SIDE_KEY = ' Ctrl+Shift+B';
    // app.js 的 S、go、checkUpdate、toast 是页面全局（const / function），这里按名字现取，没有就不做
    const st = () => (typeof S === 'object' && S ? S : null);
    const goPage = (p) => { if (typeof go === 'function') go(p); if (window.lpCloseMenu) window.lpCloseMenu(); };
    const say = (...a) => { if (typeof toast === 'function') toast(...a); };
    async function checkUpd() {
      if (typeof checkUpdate !== 'function') return;
      await checkUpdate(); // 检查中 / 失败 / 已是最新的提示由它自己给
      const u = st()?.st?.update;
      if (u && u.available && u.latest && !u.error) say('有新版本 ' + u.latest.version + '：点左栏下方的更新条，或到「设置 → 关于」更新', 'ok');
      else if (u && u.enabled === false) say('这个安装包没有配置更新源');
    }
    const THEMES = [['', '跟随系统'], ['light', '浅色'], ['dark', '深色']];
    const EDITS = [['撤销', 'Z', 'undo'], ['重做', 'Y', 'redo'], '-', ['剪切', 'X', 'cut'], ['复制', 'C', 'copy'], ['粘贴', 'V', 'paste'], '-', ['全选', 'A', 'selectAll']];
    // 每次打开现算：主题当前项、能不能检查更新、最大化还是还原
    const menu = () => [
      { label: '刷新', kbd: 'F5', run: () => location.reload() },
      { label: '深浅色', sub: () => THEMES.map(([m, label]) => ({ label, radio: true, on: (window.lpThemeMode ? window.lpThemeMode() : '') === m, run: () => { if (window.lpSetTheme) window.lpSetTheme(m); } })) },
      typeof checkUpdate === 'function' && st()?.features?.productUpdate !== false && { label: '检查更新', run: checkUpd },
      { label: '设置', run: () => goPage('settings') },
      { label: '编辑', sub: () => EDITS.map((x) => (x === '-' ? '-' : { label: x[0], kbd: key(x[1]), run: edit(x[2]) })) },
      '-',
      { label: '最小化', run: () => post('min') },
      { label: root.classList.contains('tb-max') ? '还原' : '最大化', run: () => post('max') },
      { label: '关闭窗口', kbd: 'Alt+F4', run: () => post('close') },
    ].filter(Boolean);

    const bar = document.createElement('div');
    bar.className = 'tbar tb-loop';
    bar.id = 'tbar';
    bar.innerHTML = `<div class="tb-seg">
      <button type="button" class="tb-ib" data-tb="menu" aria-haspopup="menu" aria-expanded="false" aria-controls="tbl-pop0" aria-label="菜单" title="菜单">${I.menu}</button>
      <button type="button" class="tb-ib tb-side" data-tb="side" aria-pressed="true" aria-label="左栏" title="收起左栏${SIDE_KEY}">${I.sideShown}</button>
      <div class="tb-drag"></div>
      <div class="tb-apps" role="group" aria-label="模式">${Object.entries(APPS).map(([m, [, tip]]) => `<button type="button" class="tb-app" data-tb-app="${m}" aria-pressed="false" aria-label="${tip}" title="${tip}">${I[m]}</button>`).join('')}</div></div>
    <div class="tb-drag"></div>
    <div class="tb-r"><button type="button" class="tb-ib tb-acct" data-tb="acct" aria-label="AI 账号" title="AI 账号">${I.acct}</button><button type="button" class="tb-w" data-w="min" aria-label="最小化" title="最小化">${I.min}</button><button type="button" class="tb-w" data-w="max" aria-label="最大化" title="最大化">${I.max}</button><button type="button" class="tb-w close" data-w="close" aria-label="关闭" title="关闭">${I.close}</button></div>
    <div class="tbl-pop" id="tbl-pop0" role="menu" aria-label="菜单" hidden></div><div class="tbl-pop" id="tbl-pop1" role="menu" hidden></div>`;
    const edges = document.createElement('div');
    edges.className = 'tb-edges';
    edges.innerHTML = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'].map((d) => `<i data-rz="${d}"></i>`).join('');
    const menuBtn = bar.querySelector('[data-tb="menu"]'), sideBtn = bar.querySelector('[data-tb="side"]');
    const pops = [bar.querySelector('#tbl-pop0'), bar.querySelector('#tbl-pop1')];

    // 菜单状态：lists[0] 主菜单、lists[1] 打开的子菜单；lv / hi = 当前高亮在哪一级的第几项（-1 = 没有）
    const M = { open: false, lists: [[], []], parent: -1, lv: 0, hi: -1 };
    const itemHtml = (it, i, lv) => (it === '-' ? '<div class="tbl-sep" role="separator"></div>'
      : `<button type="button" class="tbl-mi" id="tbl-${lv}-${i}" role="${it.radio ? 'menuitemradio' : 'menuitem'}" tabindex="-1" data-lv="${lv}" data-i="${i}"${it.radio ? ` aria-checked="${Boolean(it.on)}"` : ''}${it.sub ? ' aria-haspopup="menu" aria-expanded="false"' : ''}>${it.radio ? `<span class="tbl-ck">${it.on ? I.check : ''}</span>` : ''}<span class="tbl-t">${it.label}</span>${it.kbd ? `<kbd>${it.kbd}</kbd>` : ''}${it.sub ? I.chev : ''}</button>`);
    const itemEl = (lv, i) => pops[lv].querySelector(`[data-i="${i}"]`);
    function setHi(lv, i) {
      M.lv = lv; M.hi = i;
      pops.forEach((p, l) => {
        p.querySelectorAll('.tbl-mi').forEach((b) => b.classList.toggle('hi', l === lv && +b.dataset.i === i));
        if (l === lv && i >= 0) p.setAttribute('aria-activedescendant', `tbl-${l}-${i}`); else p.removeAttribute('aria-activedescendant');
      });
    }
    function closeSub() {
      if (M.parent < 0) return;
      const p = itemEl(0, M.parent); if (p) p.setAttribute('aria-expanded', 'false');
      M.parent = -1; M.lists[1] = []; pops[1].hidden = true; pops[1].innerHTML = '';
      if (M.lv === 1) setHi(0, -1);
    }
    function closeMenu() {
      if (!M.open) return;
      closeSub(); M.open = false; M.hi = -1; M.lv = 0;
      pops[0].hidden = true; pops[0].innerHTML = '';
      menuBtn.setAttribute('aria-expanded', 'false');
    }
    const first = (list) => list.findIndex((x) => x !== '-');
    function openMenu(kb) {
      M.lists[0] = menu(); M.open = true;
      pops[0].innerHTML = M.lists[0].map((it, i) => itemHtml(it, i, 0)).join('');
      pops[0].style.left = Math.max(4, Math.round(menuBtn.getBoundingClientRect().left)) + 'px';
      pops[0].hidden = false;
      menuBtn.setAttribute('aria-expanded', 'true');
      setHi(0, kb ? first(M.lists[0]) : -1);
    }
    function openSub(i, kb) {
      if (M.parent === i) { if (kb) setHi(1, first(M.lists[1])); return; }
      closeSub();
      const it = M.lists[0][i]; if (!it || !it.sub) return;
      M.parent = i; M.lists[1] = it.sub();
      pops[1].setAttribute('aria-label', it.label);
      pops[1].innerHTML = M.lists[1].map((x, j) => itemHtml(x, j, 1)).join('');
      pops[1].hidden = false;
      const row = itemEl(0, i); if (row) row.setAttribute('aria-expanded', 'true');
      // 放在主菜单右边、和这一行对齐；右边放不下就放左边
      const box = pops[0].getBoundingClientRect(), r = row ? row.getBoundingClientRect() : box, w = pops[1].offsetWidth || 200;
      const left = box.right + w + 4 <= innerWidth ? box.right + 2 : Math.max(4, box.left - w - 2);
      pops[1].style.left = Math.round(left) + 'px'; pops[1].style.top = Math.round(r.top - 7) + 'px';
      setHi(kb ? 1 : 0, kb ? first(M.lists[1]) : i);
    }
    function activate(lv, i) {
      const it = M.lists[lv][i]; if (!it || it === '-') return;
      if (it.sub) { openSub(i, true); return; }
      closeMenu(); it.run();
    }

    // 状态同步：左栏收没收、Code / Flow（切换可能来自左栏或快捷键），都看 <html> 上的 class / data-app
    let sideState = '';
    function sync() {
      const off = root.classList.contains('lp-side-off'), s = off ? 'off' : 'on';
      if (s !== sideState) {
        sideState = s;
        sideBtn.setAttribute('aria-pressed', String(!off));
        sideBtn.title = (off ? '展开左栏' : '收起左栏') + SIDE_KEY;
        sideBtn.innerHTML = off ? I.sideHidden : I.sideShown;
      }
      const app = root.dataset.app === 'code' ? 'code' : 'flow'; // 同 loop-shell.js 的 appMode
      bar.querySelectorAll('[data-tb-app]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.tbApp === app)));
    }
    if (typeof MutationObserver === 'function') new MutationObserver(sync).observe(root, { attributes: true, attributeFilter: ['class', 'data-app'] });
    sync();

    // 按下不抢焦点；空白处：双击最大化 / 还原，单击按住拖动窗口（按下后系统接管鼠标，dblclick 收不到，所以看 detail）
    bar.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      if (e.target.closest('button, .tbl-pop')) { e.preventDefault(); return; }
      if (e.detail === 2) post('max'); else post('drag');
    });
    bar.addEventListener('click', (e) => {
      const w = e.target.closest('.tb-w'); if (w) { closeMenu(); post(w.dataset.w); return; }
      const it = e.target.closest('.tbl-mi'); if (it) { activate(+it.dataset.lv, +it.dataset.i); return; }
      const b = e.target.closest('[data-tb], [data-tb-app]'); if (!b) return;
      if (b.dataset.tb === 'menu') { if (M.open) closeMenu(); else openMenu(e.detail === 0); return; }
      closeMenu();
      if (b.dataset.tbApp) { if (window.lpSetApp) window.lpSetApp(b.dataset.tbApp); return; }
      if (b.dataset.tb === 'side') { if (window.lpSideOff) window.lpSideOff(!root.classList.contains('lp-side-off')); return; }
      if (b.dataset.tb === 'acct') goPage('claude');
    });
    bar.addEventListener('mouseover', (e) => {
      const it = M.open && e.target.closest('.tbl-mi'); if (!it) return;
      const lv = +it.dataset.lv, i = +it.dataset.i;
      if (lv === 0) { if (M.lists[0][i].sub) openSub(i, false); else { closeSub(); setHi(0, i); } } else setHi(1, i);
    });
    document.addEventListener('mousedown', (e) => { if (M.open && !bar.contains(e.target)) closeMenu(); }, true);
    // 菜单开着时这些键只给菜单：挂在 window 捕获阶段最先拿到，吃掉，免得页面（如 Code 页）把 Esc 当成「停止这一轮」、方向键挪了输入框光标
    window.addEventListener('keydown', (e) => {
      if (!M.open || e.isComposing || e.keyCode === 229) return;
      const k = e.key, list = M.lists[M.lv], n = list.length;
      const step = (d) => { let i = M.hi < 0 ? (d > 0 ? -1 : n) : M.hi; for (let t = 0; t < n; t++) { i = (i + d + n) % n; if (list[i] !== '-') return i; } return -1; };
      if (k === 'Escape' || (k === 'ArrowLeft' && M.lv === 1)) { if (M.lv === 1 || M.parent >= 0) { const p = M.parent; closeSub(); setHi(0, p); } else closeMenu(); }
      else if (k === 'ArrowDown' || k === 'ArrowUp') setHi(M.lv, step(k === 'ArrowDown' ? 1 : -1));
      else if (k === 'Home' || k === 'End') { M.hi = -1; setHi(M.lv, step(k === 'Home' ? 1 : -1)); }
      else if (k === 'ArrowRight') { if (M.lv === 0 && M.hi >= 0 && list[M.hi].sub) openSub(M.hi, true); }
      else if (k === 'Enter' || k === ' ') { if (M.hi >= 0) activate(M.lv, M.hi); else setHi(M.lv, step(1)); }
      else if (k === 'Tab') { closeMenu(); return; }
      else return;
      e.preventDefault(); e.stopPropagation();
    }, true);
    window.addEventListener('blur', closeMenu);
    edges.addEventListener('mousedown', (e) => { if (e.button === 0 && e.target.dataset.rz) { e.preventDefault(); post(e.target.dataset.rz); } });

    window.vpscWinState = (s) => {
      root.classList.toggle('tb-max', Boolean(s.max));
      const b = bar.querySelector('[data-w="max"]');
      b.innerHTML = s.max ? I.res : I.max;
      b.title = s.max ? '还原' : '最大化'; b.setAttribute('aria-label', b.title);
    };
    const mount = () => { document.body.prepend(bar); document.body.append(edges); post('state'); };
    if (document.body) mount(); else document.addEventListener('DOMContentLoaded', mount);
  }
})();
