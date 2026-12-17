'use strict';
// 第 10 批 ③ #12：对话区的轮次跳点器 + 页内 Ctrl+F 查找（验收 docs/acceptance/release-pack-10.md）。
// 只读对话 DOM、不往对话里插标签：任务详情 / 主控对话用 #lp-pad，Code 会话用 #cm-pad。
// - 跳点器：「你说的」（.lp-ask.lp-msg[data-n]）超过 4 句时，在对话区右边缘画一条细竖条，每句一个刻度，末尾「到底部」；
// - 查找：Ctrl+F（⌘F）弹查找条，命中用 CSS 高亮接口标（CSS.highlights），对话轮询重画后自动重算；没有这个接口时只选中当前那处。
// 纯函数（命中、计数、刻度位置）在 loop-ux.js：findHits / findCount / findStep / railMarks / railCur。
(() => {
  const UX = window.LPUX;
  const PADS = '#page-lp.on #lp-pad, #page-lp.on #cm-pad';
  const BLOCK = 'p,li,pre,summary,h1,h2,h3,h4,h5,h6,td,th,blockquote,dt,dd,div,section,details,ol,ul';
  const HL = typeof CSS === 'object' && CSS.highlights && typeof Highlight === 'function';
  const curPad = () => [...document.querySelectorAll(PADS)].find((el) => el.offsetParent) || null;
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const ic = (d) => `<svg aria-hidden="true" viewBox="0 0 24 24">${d}</svg>`;
  const I = { up: ic('<path d="m18 15-6-6-6 6"/>'), down: ic('<path d="m6 9 6 6 6-6"/>'), x: ic('<path d="M18 6 6 18M6 6l12 12"/>'), end: ic('<path d="m7 10 5 5 5-5M7 19h10"/>') };

  // 挂在对话区旁边（对话区的父元素里，按对话区的位置摆），不放进对话区本身：对话重画不会冲掉它
  function host(pad) {
    const p = pad.parentElement;
    if (p && getComputedStyle(p).position === 'static') p.style.position = 'relative';
    return p;
  }
  const box = (pad) => ({ top: pad.offsetTop, left: pad.offsetLeft, w: pad.clientWidth, h: pad.clientHeight });

  // ================================================================ 跳点器
  const R = { el: null, pad: null, key: '', asks: [] };
  function railSync(pad) {
    const asks = pad ? [...pad.querySelectorAll('.lp-ask.lp-msg[data-n]')] : [];
    const narrow = !pad || pad.clientWidth < 480 || innerWidth < 720;
    if (!pad || narrow || asks.length <= 4) { if (R.el) { R.el.remove(); R.el = null; R.key = ''; } R.asks = []; return; }
    const pr = pad.getBoundingClientRect();
    const items = asks.map((a) => ({ n: a.dataset.n, top: a.getBoundingClientRect().top - pr.top + pad.scrollTop, chap: a.classList.contains('lp-chap'),
      text: (a.querySelector('.lp-md') || a).textContent || '' }));
    const b = box(pad), h = Math.max(40, b.h - 56);
    const cur = UX.railCur(items.map((x) => x.top), pad.scrollTop + pad.clientHeight / 3);
    const marks = UX.railMarks(items, pad.scrollHeight, h, cur);
    const key = JSON.stringify([b, marks]);
    R.asks = asks;
    if (R.el && R.pad === pad && R.key === key && R.el.isConnected) return;
    if (!R.el || !R.el.isConnected || R.pad !== pad) { if (R.el) R.el.remove(); R.el = document.createElement('nav'); R.el.className = 'lp-rail'; R.el.setAttribute('aria-label', '按轮跳转'); host(pad).append(R.el); }
    R.pad = pad; R.key = key;
    Object.assign(R.el.style, { top: b.top + 12 + 'px', left: b.left + b.w - 18 + 'px', height: h + 28 + 'px' });
    R.el.innerHTML = marks.map((m, i) => `<button type="button" class="lp-tick${m.chap ? ' chap' : ''}" data-i="${i}" style="top:${m.y}px" aria-label="${esc(m.label)}"${m.cur ? ' aria-current="true"' : ''}></button>`).join('') // guard:ok 内容没变不写（R.key）
      + `<button type="button" class="lp-tick-end" data-i="end" style="top:${h + 10}px" aria-label="到底部" title="到底部">${I.end}</button><div class="lp-rail-tip" hidden></div>`;
  }
  // 只换当前那一格的高亮（滚动时不重画整条）
  function railCurrent() {
    const pad = R.pad; if (!R.el || !pad) return;
    const pr = pad.getBoundingClientRect();
    const c = UX.railCur(R.asks.map((a) => a.getBoundingClientRect().top - pr.top + pad.scrollTop), pad.scrollTop + pad.clientHeight / 3);
    R.el.querySelectorAll('.lp-tick').forEach((t, i) => { if (i === c) t.setAttribute('aria-current', 'true'); else t.removeAttribute('aria-current'); });
  }
  function railTip(t) {
    const tip = R.el && R.el.querySelector('.lp-rail-tip'); if (!tip) return;
    if (!t) { tip.hidden = true; return; }
    tip.textContent = t.getAttribute('aria-label'); tip.hidden = false;
    tip.style.top = t.offsetTop + 'px';
  }
  document.addEventListener('mouseover', (e) => { const t = e.target.closest?.('.lp-rail .lp-tick'); if (t) railTip(t); else if (e.target.closest?.('.lp-rail') === null) railTip(null); });
  document.addEventListener('focusin', (e) => { const t = e.target.closest?.('.lp-rail .lp-tick'); railTip(t || null); });
  document.addEventListener('click', (e) => {
    const t = e.target.closest?.('.lp-rail [data-i]'); if (!t || !R.pad) return;
    const pad = R.pad;
    if (t.dataset.i === 'end') { pad.scrollTop = pad.scrollHeight; return; }
    const a = R.asks[Number(t.dataset.i)]; if (!a || !a.isConnected) return;
    pad.scrollTop += a.getBoundingClientRect().top - pad.getBoundingClientRect().top - 16;
    a.focus({ preventScroll: true });
    a.classList.remove('fl-hit'); void a.offsetWidth; a.classList.add('fl-hit');
  });

  // ================================================================ 查找
  const F = { el: null, pad: null, q: '', searched: null, hits: [], ranges: [], more: false, cur: -1, back: null, timer: 0 };
  function texts(pad) {
    const nodes = [], segs = [], ids = new Map();
    const w = document.createTreeWalker(pad, NodeFilter.SHOW_TEXT, { acceptNode: (n) => {
      const p = n.parentElement;
      if (!p || !n.nodeValue || p.closest('textarea, script, style, .lp-acts, [aria-hidden="true"]')) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    } });
    for (let n = w.nextNode(); n; n = w.nextNode()) {
      const b = n.parentElement.closest(BLOCK) || pad;
      if (!ids.has(b)) ids.set(b, ids.size);
      nodes.push(n); segs.push({ t: n.nodeValue, b: ids.get(b) });
    }
    return { nodes, segs };
  }
  function search(keepCur) {
    const pad = F.pad;
    if (!pad || !pad.isConnected) return findClose();
    const { nodes, segs } = texts(pad);
    const r = UX.findHits(segs, F.q, 1000);
    F.hits = r.hits; F.more = r.more; F.searched = F.q; // 眼下的命中是按哪个词搜的
    F.ranges = r.hits.map((h) => { const g = document.createRange(); try { g.setStart(nodes[h.s], h.o); g.setEnd(nodes[h.e], h.eo); } catch { return null; } return g; }).filter(Boolean);
    F.cur = !F.ranges.length ? -1 : keepCur && F.cur >= 0 ? Math.min(F.cur, F.ranges.length - 1) : 0;
    paintHits();
  }
  function paintHits() {
    if (HL) {
      CSS.highlights.set('lp-find', new Highlight(...F.ranges));
      if (F.cur >= 0) CSS.highlights.set('lp-find-cur', new Highlight(F.ranges[F.cur])); else CSS.highlights.delete('lp-find-cur');
    }
    const n = F.el && F.el.querySelector('.lp-find-n');
    if (n) n.textContent = F.q ? UX.findCount(F.cur, F.ranges.length, F.more) : '';
  }
  function go(dir) {
    if (!F.ranges.length) return;
    F.cur = dir === 0 ? Math.max(0, F.cur) : UX.findStep(F.cur, F.ranges.length, dir);
    const g = F.ranges[F.cur], pad = F.pad;
    // 命中在收起的折叠块里：展开它（记成你点开的，重画时保住），展开会改版面，之后重算一遍
    let opened = false;
    for (let d = g.startContainer.parentElement && g.startContainer.parentElement.closest('details:not([open])'); d; d = d.parentElement && d.parentElement.closest('details:not([open])')) { d.open = true; d.dataset.user = '1'; opened = true; }
    if (opened) { search(true); return go(0); }
    paintHits();
    const rect = g.getBoundingClientRect(), pr = pad.getBoundingClientRect();
    if (rect.top < pr.top + 40 || rect.bottom > pr.bottom - 40) pad.scrollTop += rect.top - pr.top - pad.clientHeight / 3;
    if (!HL) { const s = getSelection(); s.removeAllRanges(); s.addRange(g); }
  }
  const FIND_HTML = `<input type="search" aria-label="在这一页的对话里找" placeholder="在这一页的对话里找（跨单搜索用 Ctrl+K）" autocomplete="off" spellcheck="false">
      <span class="lp-find-n" role="status" aria-live="polite"></span>
      <button type="button" data-f="prev" title="上一处（Shift+Enter）" aria-label="上一处">${I.up}</button><button type="button" data-f="next" title="下一处（Enter）" aria-label="下一处">${I.down}</button><button type="button" data-f="close" title="关闭（Esc）" aria-label="关闭查找">${I.x}</button>`;
  function findOpen(pad) {
    if (F.el && F.pad === pad && F.el.isConnected) { const i = F.el.querySelector('input'); i.focus(); i.select(); return; }
    findClose(true);
    F.pad = pad; F.back = document.activeElement;
    const b = box(pad);
    F.el = document.createElement('div'); F.el.className = 'lp-find'; F.el.setAttribute('role', 'search');
    F.el.innerHTML = FIND_HTML; // guard:ok 新建的查找条
    F.el.style.top = b.top + 8 + 'px'; F.el.style.right = Math.max(8, pad.parentElement.clientWidth - b.left - b.w + 24) + 'px';
    host(pad).append(F.el);
    const input = F.el.querySelector('input');
    if (F.q) input.value = F.q;
    input.focus(); input.select();
    if (F.q) search(false);
  }
  function findClose(quiet) {
    clearTimeout(F.timer);
    if (HL) { CSS.highlights.delete('lp-find'); CSS.highlights.delete('lp-find-cur'); }
    const had = Boolean(F.el);
    if (F.el) F.el.remove();
    F.el = null; F.pad = null; F.hits = []; F.ranges = []; F.cur = -1; F.searched = null;
    if (had && !quiet && F.back && F.back.isConnected) F.back.focus({ preventScroll: true });
    F.back = null;
  }
  document.addEventListener('input', (e) => {
    if (!F.el || !F.el.contains(e.target)) return;
    F.q = e.target.value;
    clearTimeout(F.timer);
    F.timer = setTimeout(() => { search(false); if (F.ranges.length) go(0); }, 120);
  });
  document.addEventListener('keydown', (e) => {
    // Ctrl+F / ⌘F：对话页上接住（不走浏览器自带查找）；弹着确认框时不接
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (e.key === 'f' || e.key === 'F')) {
      const pad = curPad(); if (!pad || document.querySelector('dialog[open]')) return;
      e.preventDefault(); e.stopPropagation(); findOpen(pad); return;
    }
    if (!F.el || !F.el.contains(e.target)) return;
    // 输入法组字中：Esc 是取消拼音、上下键是翻候选词，都留给输入法；也别漏给页面上别的 Esc（收面板、停这一轮）
    if (e.isComposing || e.keyCode === 229) { e.stopPropagation(); return; }
    // 查找条里的 Esc 只关查找条（Code 会话里 Esc 是停止这一轮，不能漏过去）
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); findClose(); return; }
    if (e.key === 'Enter' && e.target.tagName === 'INPUT') {
      e.preventDefault(); e.stopPropagation(); clearTimeout(F.timer); F.timer = 0;
      // 刚打的字还没搜（120ms 内回车）：现在搜，停在第一处，不在旧词的结果里跳
      if (F.searched !== e.target.value) { F.q = e.target.value; search(false); go(0); return; }
      go(e.shiftKey ? -1 : 1); return;
    }
    if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && e.target.tagName === 'INPUT') { e.preventDefault(); go(e.key === 'ArrowUp' ? -1 : 1); }
  }, true);
  document.addEventListener('click', (e) => {
    const b = e.target.closest?.('.lp-find [data-f]'); if (!b) return;
    if (b.dataset.f === 'close') return findClose();
    go(b.dataset.f === 'prev' ? -1 : 1);
  });

  // ================================================================ 跟着对话变
  // 对话重画（轮询、流式回复、换单换页）→ 下一帧重算跳点器；查找条开着就重算命中、尽量保住当前第几处；对话区换了就关查找条
  let raf = 0;
  function sync() {
    raf = 0;
    const pad = curPad();
    if (F.el && F.pad !== pad) findClose(true);
    else if (F.el && F.q) search(true);
    if (pad && pad !== R.bound) { if (R.bound) R.bound.removeEventListener('scroll', onScroll); pad.addEventListener('scroll', onScroll, { passive: true }); R.bound = pad; }
    railSync(pad);
  }
  const later = () => { if (!raf) raf = requestAnimationFrame(sync); };
  let sraf = 0;
  function onScroll() { if (!sraf) sraf = requestAnimationFrame(() => { sraf = 0; railCurrent(); }); }
  // 每秒走的用时（.lp-clock / .cm-clock）也不算对话变了：不然单在跑时每秒都重扫全文、重量一遍刻度
  const own = (n) => n && (n.nodeType === 1 ? n : n.parentElement)?.closest?.('.lp-rail, .lp-find, .lp-clock, .cm-clock');
  function watch() {
    const root = document.getElementById('page-lp'); if (!root) return setTimeout(watch, 500);
    new MutationObserver((list) => { if (list.some((m) => !own(m.target))) later(); }).observe(root, { childList: true, subtree: true, characterData: true });
    new MutationObserver(later).observe(root, { attributes: true, attributeFilter: ['class'] }); // 换页（.on）
    addEventListener('resize', later);
    later();
  }
  watch();
  window.LPFIND = { open: () => { const p = curPad(); if (p) findOpen(p); }, close: () => findClose(), sync: later };
})();
