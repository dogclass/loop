'use strict';
// 回环的快捷键：一览（Ctrl+/，不在输入框里按 ? 也行）、Alt+J 跳到下一件要你处理的事、Ctrl+1…9 打开左栏第几项。
// 按住 Ctrl 一会儿，左栏前 9 项标出序号，松开就收。键都登记在 LPUX.KEYS（loop-ux.js），这里只接线。
(() => {
  const UX = window.LPUX;
  if (!UX || !UX.keyOf) return;
  const $id = (id) => document.getElementById(id);
  const overlay = () => window.lpSearch?.open_ || document.querySelector('#cm-guide, dialog[open]');
  const editable = (t) => Boolean(t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName || '')));
  const K = { last: '', hintT: 0, hinting: false };

  // 左栏当前这一栏的条目：工作流是「需要你处理 / 置顶 / 分组 / 已结束」，Code 是最近会话。收起的分组本来就不画行
  function rows() {
    const box = $id(document.documentElement.dataset.app === 'code' ? 'lp-code-recent' : 'lp-tasks');
    return box ? [...box.querySelectorAll('button.lp-row')].filter((b) => !b.hidden && !b.disabled) : [];
  }

  // ---- 下一件要你处理的事：左栏「需要你处理」里，当前那件之后的一件，到头绕回 ----
  function needKeys(btns) {
    const seen = {};
    return btns.map((b) => { const k = b.dataset.lpNeed + '\n' + (b.dataset.code || b.dataset.id || ''); seen[k] = (seen[k] || 0) + 1; return k + '\n' + seen[k]; });
  }
  function nextNeed() {
    const btns = [...document.querySelectorAll('#lp-tasks button.lp-need')];
    if (!btns.length) { if (typeof toast === 'function') toast('现在没有要你处理的事'); return; }
    const keys = needKeys(btns);
    const curBtn = btns.find((b) => b.getAttribute('aria-current') === 'true');
    const cur = keys.includes(K.last) ? K.last : curBtn ? keys[btns.indexOf(curBtn)] : '';
    const next = UX.nextNeed(keys, cur);
    K.last = next;
    btns[keys.indexOf(next)].click();
  }

  // ---- 一览 ----
  const kbd = (s) => s.split(' / ').map((alt) => alt.split('+').map((p) => `<kbd>${esc(p)}</kbd>`).join('+')).join(' / ');
  function sheet() {
    let d = $id('lp-keys');
    if (!d) {
      d = document.createElement('dialog'); d.id = 'lp-keys'; d.className = 'lp-bug lp-keys'; d.setAttribute('aria-labelledby', 'lp-keys-h');
      const html = `<h2 id="lp-keys-h">快捷键</h2>
        ${UX.keyGroups().map((g) => `<section><h3>${esc(g.group)}</h3><dl>${g.keys.map((k) => `<div><dt>${kbd(k.keys)}</dt><dd>${esc(k.label)}</dd></div>`).join('')}</dl></section>`).join('')}
        <div class="lp-bug-a"><span class="lp-grow"></span><button type="button" class="btn sm ghost" data-keys="close">关闭</button></div>`;
      d.innerHTML = html; // guard:ok 新建的弹窗只写一次
      document.body.append(d);
      // 按下和松开都在框外才算点遮罩
      let downOut = false;
      const out = (e) => { if (e.target !== d) return false; const r = d.getBoundingClientRect(); return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom; };
      d.addEventListener('pointerdown', (e) => { downOut = out(e); });
      d.addEventListener('click', (e) => { if (e.target.closest('[data-keys="close"]') || (downOut && out(e))) d.close(); downOut = false; });
    }
    if (!d.open) { d.showModal(); d.querySelector('[data-keys="close"]').focus(); }
  }

  // ---- 按住 Ctrl 标序号 ----
  function hint(on) {
    clearTimeout(K.hintT); K.hintT = 0;
    if (on === K.hinting) return;
    K.hinting = on;
    document.documentElement.classList.toggle('lp-khint', on);
    // 标着序号时左栏先不重排（同鼠标停在列表上，loop-shell.js 冻结排序）：按下的数字 = 眼前标着的那一行；收序号时再换上新排序
    if (on) window.lpSideHold?.(true);
    for (const b of document.querySelectorAll('.lp-row[data-kn]')) delete b.dataset.kn;
    if (on) rows().slice(0, 9).forEach((b, i) => { b.dataset.kn = String(i + 1); });
    else window.lpSideHold?.(false);
  }

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Control' && !e.repeat && !e.shiftKey && !e.altKey && !e.metaKey && !e.isComposing && !overlay()) {
      clearTimeout(K.hintT); K.hintT = setTimeout(() => hint(true), 450);
      return;
    }
    const k = UX.keyOf(e);
    // Ctrl+数字：按左栏眼前显示的顺序（父行、子行、冻结着的都算）先点，再收序号；先收的话压着的新排序会先换上来，点错行
    if (k && k.id === 'row' && !e.defaultPrevented && !overlay()) {
      const b = rows()[k.n - 1];
      if (b) { e.preventDefault(); b.click(); }
      hint(false);
      return;
    }
    if (e.key !== 'Control') hint(false);
    if (!k || e.defaultPrevented) return;
    if (k.id === 'keys') {
      // ? 只在没在打字时认；Ctrl+/ 在输入框里也行。别的弹窗开着时不叠
      if ((k.bare && editable(e.target)) || (overlay() && !$id('lp-keys')?.open)) return;
      e.preventDefault();
      const d = $id('lp-keys');
      if (d?.open) d.close(); else sheet();
      return;
    }
    if (overlay()) return;
    if (k.id === 'next-need') { e.preventDefault(); return nextNeed(); }
  });
  document.addEventListener('keyup', (e) => { if (e.key === 'Control' || !(e.ctrlKey || e.metaKey)) hint(false); });
  window.addEventListener('blur', () => hint(false));
  document.addEventListener('pointerdown', () => hint(false), true);
  document.addEventListener('wheel', () => hint(false), { capture: true, passive: true }); // Ctrl+滚轮缩放不标

  window.lpKeys = { sheet, nextNeed };
})();
