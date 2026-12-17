// 皮肤（参照个性主题的做法）：四套皮肤共用同一套样式，只换配色变量（html[data-theme]）。
// 选择记在本机 localStorage；<head> 里的一行脚本在画面出来前就套上，不闪。默认极简白。
// 「跟随系统深色」打开时：系统是深色模式就用玄铁黑，选的皮肤照旧记着，系统切回浅色再换回来。
// 另管「说明收成一行」：页面上的长说明默认只显示一行，点一下展开，鼠标停留看全文。
(() => {
  const SKINS = [
    { id: 'minimal', name: '极简白', desc: '纯白底，清爽简洁', sw: ['#ffffff', '#f4f4f5', '#18181b'] },
    { id: 'tea', name: '霜茶白', desc: '暖米白底，柔和护眼', sw: ['#f6f4ef', '#ebe7dd', '#3f6f4c'] },
    { id: 'ink', name: '墨笺白', desc: '纸色底，墨色按钮', sw: ['#f4f4f1', '#e4e4de', '#1c1d1f'] },
    { id: 'dark', name: '玄铁黑', desc: '近黑底，夜间护眼', sw: ['#0a0a0a', '#1c1c1c', '#e5e5e5'] },
  ];
  const BG = { minimal: '#f7f7f8', tea: '#f6f4ef', ink: '#f4f4f1', dark: '#0a0a0a' };
  const get = (k, d) => { try { return localStorage.getItem(k) ?? d; } catch { return d; } };
  const put = (k, v) => { try { localStorage.setItem(k, v); } catch { /* 存不了就只管这一次 */ } };
  const SYS = matchMedia('(prefers-color-scheme: dark)');
  const chosen = () => (SKINS.some((s) => s.id === get('vpsc-theme')) ? get('vpsc-theme') : 'minimal');
  // 回环默认跟随系统（没存过也算，和 loop-shell.js、<head> 里那行一致），不然第一次打开在它接手前会先闪一下浅色
  const autoDark = () => (document.documentElement.hasAttribute('data-loop') ? get('vpsc-auto-dark') !== '0' : get('vpsc-auto-dark') === '1');

  function apply() {
    const t = autoDark() && SYS.matches ? 'dark' : chosen();
    document.documentElement.dataset.theme = t;
    const m = document.querySelector('meta[name="theme-color"]');
    if (m) m.content = BG[t];
    mark();
  }
  SYS.addEventListener('change', () => { if (autoDark()) apply(); });

  // ---- 说明收成一行 ----
  const FOLD_SEL = '.page p.small, .page p.muted, .page .small.muted, .page .notice:not(.warn):not(.bad)';
  // 回环不收：它的说明本来就短、按版式排好了，开关所在的皮肤面板在回环里也看不到；
  // 也不挂下面的全页监听，Code 页输出时每 0.4 秒重扫一遍整页不值
  const LOOP = document.documentElement.hasAttribute('data-loop');
  const folding = () => !LOOP && get('vpsc-fold-hints', '1') === '1';
  function foldHints(root = document) {
    if (!folding()) return;
    root.querySelectorAll(FOLD_SEL).forEach((el) => {
      if (el.dataset.fold || el.id || el.querySelector('[id], a, button, input, select, textarea, label')) return;
      const t = el.textContent.trim();
      if (t.length < 36 || el.closest('.menu, .toast, table, form, .fc-log, .fl-form, .ag-hello')) return;
      el.dataset.fold = '1';
      el.classList.add('hint-fold');
      el.title = t;
      el.tabIndex = 0;
      el.setAttribute('aria-expanded', 'false');
    });
  }
  function unfoldAll() {
    document.querySelectorAll('.hint-fold').forEach((el) => {
      el.classList.remove('hint-fold', 'open'); el.removeAttribute('title'); el.removeAttribute('tabindex');
      el.removeAttribute('aria-expanded'); delete el.dataset.fold;
    });
  }
  const toggle = (el) => { const o = !el.classList.contains('open'); el.classList.toggle('open', o); el.setAttribute('aria-expanded', String(o)); };
  document.addEventListener('click', (e) => { const el = e.target.closest('.hint-fold'); if (el) toggle(el); });
  document.addEventListener('keydown', (e) => {
    const el = e.target.closest && e.target.closest('.hint-fold');
    if (el && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); toggle(el); }
  });

  // ---- 侧栏里的 T 恤按钮 + 弹出的皮肤面板 ----
  const brand = document.querySelector('.nav .brand');
  const wrap = document.createElement('div');
  wrap.className = 'skin-anchor';
  wrap.innerHTML = `<button class="skin-btn" id="skin-btn" type="button" aria-label="皮肤" title="皮肤" aria-haspopup="true" aria-expanded="false">
      <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M9 3.5 4 6l-1.5 4.5L6 12v8.5h12V12l3.5-1.5L20 6l-5-2.5c-.4 1.4-1.6 2.3-3 2.3s-2.6-.9-3-2.3Z"/></svg>
    </button>
    <div class="menu skin-menu" id="skin-menu" role="dialog" aria-label="皮肤" hidden>
      <div class="skin-grid">${SKINS.map((s) => `
        <button type="button" class="skin-tile" data-skin="${s.id}" aria-pressed="false">
          <i style="--s1:${s.sw[0]};--s2:${s.sw[1]};--s3:${s.sw[2]}"><em></em><em></em><em></em></i>
          <b>${s.name}</b><small>${s.desc}</small>
        </button>`).join('')}</div>
      <label class="skin-opt"><input type="checkbox" id="skin-auto"> 跟随系统深色</label>
      <label class="skin-opt"><input type="checkbox" id="skin-fold"> 长说明收成一行（点一下展开）</label>
    </div>`;
  if (brand) brand.append(wrap);
  const btn = wrap.querySelector('#skin-btn');
  const menu = wrap.querySelector('#skin-menu');
  function mark() {
    const cur = chosen();
    wrap.querySelectorAll('.skin-tile').forEach((b) => {
      const on = b.dataset.skin === cur; b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on));
    });
  }
  const open = (o) => { menu.hidden = !o; btn.setAttribute('aria-expanded', String(o)); if (o) (menu.querySelector('.skin-tile.on') || menu.querySelector('button')).focus(); };
  btn.addEventListener('click', (e) => { e.stopPropagation(); open(menu.hidden); });
  document.addEventListener('click', (e) => { if (!menu.hidden && !wrap.contains(e.target)) open(false); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !menu.hidden) { open(false); btn.focus(); } });
  wrap.querySelectorAll('.skin-tile').forEach((b) => b.addEventListener('click', () => { put('vpsc-theme', b.dataset.skin); apply(); }));
  const auto = wrap.querySelector('#skin-auto');
  auto.checked = autoDark();
  auto.addEventListener('change', () => { put('vpsc-auto-dark', auto.checked ? '1' : '0'); apply(); });
  const fold = wrap.querySelector('#skin-fold');
  fold.checked = folding();
  fold.addEventListener('change', () => { put('vpsc-fold-hints', fold.checked ? '1' : '0'); if (fold.checked) foldHints(); else unfoldAll(); });

  apply();
  foldHints();
  // 各页内容是脚本后来填的：有新节点进来就再收一遍；概览等页会频繁刷新，合并成 0.4 秒一次
  let pend = 0;
  if (!LOOP) new MutationObserver(() => {
    if (!folding() || pend) return;
    pend = setTimeout(() => { pend = 0; foldHints(); }, 400);
  }).observe(document.querySelector('main') || document.body, { childList: true, subtree: true });
})();
