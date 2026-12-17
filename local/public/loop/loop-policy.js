'use strict';
// 云端隐私政策有重要更新时的弹窗（cloud/policy.js 的重新同意）。本机 agent 收到云端 428 或 /v1/me 显示待同意时记在
// remote/cloud-account.js，这里读 /flow/cloud 的 policy：prompt 为真才弹，同一版本只弹一次。
// 「同意」→ 报给云端，云端功能恢复；「暂不」→ 只停用云端功能（信号、额度、手机接力），本机功能照常，设置页云端卡片上留提示。
// 手机页不弹（手机没有 /flow/cloud 的权限，也不该替电脑同意）。
(() => {
  const EVERY = 60000;
  const P = { timer: 0, shown: '', busy: false };
  const phone = () => Boolean(window.LoopPhone || document.documentElement.dataset.phone === '1');
  const say = (msg, kind) => { if (typeof toast === 'function') toast(msg, kind); };

  function dialog() {
    let d = document.getElementById('lp-policy');
    if (d) return d;
    d = document.createElement('dialog'); d.id = 'lp-policy'; d.className = 'lp-bug lp-policy';
    d.setAttribute('aria-labelledby', 'lp-policy-h');
    const h = document.createElement('h2'); h.id = 'lp-policy-h'; h.textContent = '隐私政策和用户协议有重要更新';
    const sum = document.createElement('p'); sum.className = 'lp-bug-p'; sum.id = 'lp-policy-sum';
    const more = document.createElement('p'); more.className = 'lp-bug-p';
    const a = document.createElement('a'); a.id = 'lp-policy-link'; a.target = '_blank'; a.rel = 'noopener'; a.textContent = '查看新版隐私政策和用户协议';
    a.setAttribute('style', 'color:var(--lp-link);text-underline-offset:2px');
    more.append(a);
    const note = document.createElement('p'); note.className = 'lp-bug-p';
    note.textContent = '同意后继续使用云端服务（业务信号、额度、手机接力）。选「暂不」只停用这些云端功能，本机功能照常用，以后可以在设置页的云端卡片里再同意。';
    const err = document.createElement('p'); err.className = 'lp-bug-p bad'; err.id = 'lp-policy-err'; err.setAttribute('role', 'alert');
    const act = document.createElement('div'); act.className = 'lp-bug-a';
    const later = document.createElement('button'); later.type = 'button'; later.className = 'btn sm ghost'; later.dataset.policy = 'later'; later.textContent = '暂不';
    const grow = document.createElement('span'); grow.className = 'lp-grow';
    const ok = document.createElement('button'); ok.type = 'button'; ok.className = 'btn primary sm'; ok.dataset.policy = 'agree'; ok.textContent = '同意';
    act.append(later, grow, ok);
    d.append(h, sum, more, note, err, act);
    // Esc 关窗当作「暂不」：不再弹，只在云端卡片上提示
    d.addEventListener('cancel', (e) => { e.preventDefault(); answer('later'); });
    d.addEventListener('click', (e) => { const b = e.target.closest?.('[data-policy]'); if (b) answer(b.dataset.policy); });
    document.body.append(d);
    return d;
  }

  function show(pol) {
    if (!pol || !pol.version || phone()) return false;
    const d = dialog();
    d.dataset.version = pol.version;
    d.querySelector('#lp-policy-sum').textContent = pol.summary || '这次更新涉及个人信息的收集、用途或出境，需要你重新同意。';
    const a = d.querySelector('#lp-policy-link');
    if (pol.url) { a.href = pol.url; a.hidden = false; } else { a.removeAttribute('href'); a.hidden = true; }
    d.querySelector('#lp-policy-err').textContent = '';
    P.shown = pol.version;
    if (!d.open) { d.showModal(); d.querySelector('[data-policy="agree"]')?.focus(); } // 焦点落在「同意」上，不落在链接上
    return true;
  }

  async function answer(kind) {
    const d = document.getElementById('lp-policy');
    if (!d || P.busy) return;
    const version = d.dataset.version;
    P.busy = true;
    d.querySelectorAll('[data-policy]').forEach((b) => { b.disabled = true; });
    try {
      await vps('/flow/cloud', { method: 'POST', body: kind === 'agree' ? { action: 'policy-agree', version } : { action: 'policy-later' } });
      d.close();
      if (kind === 'agree') {
        say('已同意新版隐私政策和用户协议，云端功能已恢复', 'ok');
        vps('/flow/relay').catch(() => {}); // 让手机接力重新连上（读状态时会接上）
      } else say('已暂停云端功能，本机功能照常。可在设置页的云端卡片里再同意', 'ok');
      window.dispatchEvent(new CustomEvent('lp-policy', { detail: { kind } }));
    } catch (e) {
      const msg = (e && e.message) || '没能保存，请稍后再试';
      // 云端又升了版本：重新读一遍，换成新版本给用户看（读完再写错误，show 会清掉提示）
      if (kind === 'agree') await check(true);
      d.querySelector('#lp-policy-err').textContent = msg;
    } finally {
      P.busy = false;
      d.querySelectorAll('[data-policy]').forEach((b) => { b.disabled = false; });
    }
  }

  // force：设置页上点「查看并同意」时，忽略「暂不」和「已弹过」
  async function check(force) {
    if (phone()) return null;
    let cl = null;
    try { cl = await vps('/flow/cloud'); } catch { return null; }
    const pol = cl && cl.policy;
    if (!pol) return null;
    if (force || (pol.prompt && P.shown !== pol.version)) show(pol);
    return pol;
  }

  function tick() {
    P.timer = 0;
    check(false).finally(() => { P.timer = setTimeout(tick, EVERY); });
  }

  P.timer = setTimeout(tick, 4000);
  window.lpPolicy = { check, show, answer };
})();
