'use strict';
// 回环 UX-B：输入框里的 `/` 动作菜单、`@` 引用、↑ 翻历史，以及动作结果的轻卡片。验收 docs/acceptance/loop-ux-b.md
// 只用已有接口：GET /flow/actions、POST /flow/act、GET /flow/project-files。认出来的本地命令一律不发给模型。
// 输入框归 loop-task.js 管（#lp-input）；这里在 document 上按捕获阶段先拿键盘事件，菜单开着时 Enter / ↑↓ / Esc 不再往下传。
(() => {
  const UX = window.LPUX;
  const $id = (id) => document.getElementById(id);
  // Code 页（loop-code.js）的输入框是 #cm-input：同一套 / 菜单、@ 引用、↑ 翻历史；两个不会同时在页面上
  const isInput = (el) => el && (el.id === 'lp-input' || el.id === 'cm-input');
  const inp = () => (window.LPT?.mode === 'code' ? $id('cm-input') || $id('lp-input') : $id('lp-input') || $id('cm-input'));
  const KEYS = ['job', 'chat', 'node', 'project', 'cwd'];
  const M = { on: false, ch: '', start: 0, q: '', groups: [], flat: [], i: 0, note: '', seq: 0, timer: 0, files: [] };
  const A = { key: '', at: 0, list: [], seq: 0 };
  const BUG_ACT = { id: 'bug', slash: 'bug', title: '反馈问题：生成脱敏的报障包，先预览再复制 / 另存', enabled: true, surfaces: { ui: true } }; // 动作清单：同一上下文 30 秒内不重取
  const H = { list: [], idx: -1 };          // 翻历史：idx -1 = 没在翻
  const K = { el: null, copies: [], extra: null, seq: 0 }; // 结果卡片
  let composing = false, compEnd = 0, quiet = false, bypass = false;

  const ctx = () => (window.LPT && LPT.ctx ? LPT.ctx() : {});
  // 同一输入框可能被下一张任务复用。等待菜单、确认和接口时核对原页面、目录和文字。
  let typing = 0, checking = null;
  const contextKey = () => JSON.stringify([window.LPT?.mode, window.LPT?.version, ctx(), inp()?.dataset.dk,
    $id('lp-c-exec')?.value, $id('lp-c-mode')?.value, $id('lp-c-acc')?.value, inp()?.id === 'cm-input' && window.lpCode?.composerKey?.()]);
  function snapshot(t = inp()) {
    const key = contextKey(), text = t?.value, pos = t?.selectionStart, end = t?.selectionEnd, revision = typing;
    const here = () => Boolean(t && inp() === t && contextKey() === key);
    const same = () => here() && t.value === text && revision === typing && !composing;
    return { t, text, here, same, atCursor: () => same() && t.selectionStart === pos && t.selectionEnd === end };
  }
  // 上下文 → 请求参数：节点项目给 node + project，否则给 cwd
  function where(c) {
    const o = {};
    if (c.job) o.job = c.job;
    if (c.chat) o.chat = c.chat;
    if (c.node && c.project) { o.node = c.node; o.project = c.project; } else if (c.cwd) o.cwd = c.cwd;
    return o;
  }
  const qs = (o) => KEYS.filter((k) => o[k]).map((k) => k + '=' + encodeURIComponent(o[k])).join('&');
  async function actions() {
    const key = qs(where(ctx()));
    if (A.key === key && A.at && Date.now() - A.at < 30e3) return A.list;
    if (A.pending && A.pendingKey === key) return A.pending;
    const seq = ++A.seq;
    A.pendingKey = key;
    A.pending = vps('/flow/actions' + (key ? '?' + key : ''), { timeout: 15000 }).then((r) => {
      if (!Array.isArray(r?.actions)) throw Error('没有收到完整的动作清单。');
      const list = r.actions.filter((a) => a.slash && a.surfaces?.ui);
      if (window.lpBug && !list.some((a) => a.slash === 'bug')) list.push(BUG_ACT);
      if (A.seq === seq) Object.assign(A, { key, at: Date.now(), list });
      return list;
    }).finally(() => { if (seq === A.seq) A.pending = null; });
    return A.pending;
  }

  // ---- 菜单 ----
  const host = () => { const t = inp(); return t && t.closest('.lp-composer'); };
  function layer(id, cls, attrs) {
    const h = host(); if (!h) return null;
    let el = $id(id);
    if (el && !h.contains(el)) { el.remove(); el = null; }
    if (!el) { h.insertAdjacentHTML('afterbegin', `<div class="${cls}" id="${id}" ${attrs} hidden></div>`); el = $id(id); }
    return el;
  }
  function close() {
    M.on = false; M.seq++; M.flat = []; M.owner = null; clearTimeout(M.timer);
    const el = $id('lp-cm'); if (el) { el.hidden = true; el.innerHTML = ''; }
    const t = inp(); if (t) { t.removeAttribute('aria-activedescendant'); t.setAttribute('aria-expanded', 'false'); }
  }
  function setGroups(groups) {
    M.groups = groups; M.flat = groups.flatMap((g) => g.items);
    M.i = Math.max(0, Math.min(M.i, M.flat.length - 1));
    paintMenu();
  }
  function rowHtml(it, idx) {
    const on = idx === M.i ? ' on' : '';
    if (it.kind === 'act') {
      const a = it.a, off = !a.enabled;
      return `<div class="lp-cm-r${on}${off ? ' off' : ''}" id="lp-cm-${idx}" role="option" aria-selected="${idx === M.i}" aria-disabled="${off}" data-i="${idx}">`
        + `<b class="mono">/${esc(a.slash)}</b>${a.argHint ? `<span class="arg mono">${esc(a.argHint)}</span>` : ''}<span class="d">${esc(a.title || '')}</span>`
        + (off && a.why ? `<span class="why">${esc(a.why)}</span>` : '') + '</div>';
    }
    if (it.kind === 'file') {
      const parts = it.path.split('/'), name = parts.pop();
      return `<div class="lp-cm-r${on}" id="lp-cm-${idx}" role="option" aria-selected="${idx === M.i}" data-i="${idx}"><b class="mono">${esc(name)}</b><span class="d mono">${esc(parts.join('/'))}</span></div>`;
    }
    const j = it.j;
    return `<div class="lp-cm-r${on}" id="lp-cm-${idx}" role="option" aria-selected="${idx === M.i}" data-i="${idx}"><b class="mono">${esc(j.id)}</b><span class="d">${esc(j.title || '')}</span><span class="why">${esc(stN(j.status))}</span></div>`;
  }
  function paintMenu() {
    const el = layer('lp-cm', 'lp-cm', 'role="listbox" aria-label="动作和引用"'), t = inp();
    if (!el || !t || !M.on || !M.owner?.atCursor()) return close();
    let h = '', k = 0;
    for (const g of M.groups) {
      if (g.label) h += `<div class="lp-cm-h" role="presentation">${esc(g.label)}${g.note ? `<span>${esc(g.note)}</span>` : ''}</div>`;
      for (const it of g.items) h += rowHtml(it, k++);
    }
    if (!k && !M.note && !M.groups.some((g) => g.note)) h += `<div class="lp-cm-empty">${M.ch === '/' ? '没有这个动作' : '没找到'}</div>`;
    if (M.note) h += `<div class="lp-cm-note" role="status">${esc(M.note)}</div>`;
    h += `<div class="lp-cm-foot">↑↓ 选 · Enter 用 · Esc 关</div>`;
    el.innerHTML = h; el.hidden = false;
    t.setAttribute('aria-expanded', 'true'); t.setAttribute('aria-controls', 'lp-cm');
    if (k) t.setAttribute('aria-activedescendant', 'lp-cm-' + M.i); else t.removeAttribute('aria-activedescendant');
    const cur = el.querySelector('.lp-cm-r.on'); if (cur) cur.scrollIntoView({ block: 'nearest' });
  }
  // Code 页（§6c）：/ 菜单两组，「回环动作」在界面里直接做，「这家 CLI 的命令」原样发给它；拿不到清单写原因
  const codeIn = () => { const t = inp(); return Boolean(t && t.id === 'cm-input' && window.lpCode && lpCode.cmds); };
  function fillCode() {
    const C = lpCode.cmds(), rank = (L) => (M.q.trim() ? UX.actionRank(L, M.q) : L);
    const acts = rank(C.acts).map((a) => ({ kind: 'act', a })), cli = rank(C.cli).map((a) => ({ kind: 'act', a }));
    const termAll = C.term || [], term = M.q.trim() ? rank(termAll).map((a) => ({ kind: 'act', a })) : [];
    const all = [...acts, ...cli];
    if (M.i === 0) M.i = Math.max(0, all.findIndex((x) => x.a.enabled));
    const groups = [{ label: '回环动作', items: acts }, { label: C.name + ' 的命令', items: cli, note: cli.length ? '原样发给它' : C.cliWhy || (M.q.trim() ? '没有对得上的' : '') }];
    if (termAll.length) groups.push({ label: '只能在终端用', items: term, note: term.length ? '' : M.q.trim() ? '' : termAll.length + ' 条，输入名字可以搜到' });
    setGroups(groups);
  }
  // Code 的命令清单异步到了：菜单还开着就重画一遍
  document.addEventListener('lp-code-cmds', () => { if (M.on && M.ch === '/' && codeIn() && M.owner?.atCursor()) fillCode(); });
  async function fillActs() {
    if (codeIn()) { M.seq++; return fillCode(); }
    const seq = ++M.seq;
    M.flat = []; M.groups = [{ label: '动作', items: [], note: '正在读取…' }]; paintMenu();
    let L;
    try { L = await actions(); } catch (e) { if (seq === M.seq) { M.note = '没读到动作清单。输入内容还在，请重新发送以重试。' + friendlyErr(e); setGroups([]); } return; }
    if (seq !== M.seq || !M.on) return;
    if (!M.owner?.atCursor()) return close();
    const items = UX.actionRank(L, M.q).map((a) => ({ kind: 'act', a }));
    if (M.i === 0) M.i = Math.max(0, items.findIndex((x) => x.a.enabled)); // 高亮先落在能用的那条
    setGroups([{ items }]);
  }
  function fillRefs() {
    const seq = ++M.seq, q = M.q.toLowerCase(), cx = ctx(), c = where(cx);
    // 节点会话开在项目子目录：按子目录列，插进去的路径才和会话的工作目录对得上（F7）
    const sub = c.node && c.project && cx.subdir ? '&subdir=' + encodeURIComponent(cx.subdir) : '';
    const phoneOnlySessFiles = codeIn() && (Boolean(window.lpPhone?.inPhone?.()) || (Boolean(window.LoopPhone) && !window.LoopPhone.can('GET', '/flow/project-files')));
    if (phoneOnlySessFiles) {
      clearTimeout(M.timer);
      const list = (window.lpCode?.sessionFiles?.() || []).filter((p) => !q || String(p).toLowerCase().includes(q));
      M.files = list.slice(0, 20).map((path) => ({ kind: 'file', path: String(path) }));
      return setGroups([{ label: '会话里的文件', items: M.files, note: M.files.length ? '' : (q ? '没有匹配的文件' : '这个会话里还没出现过文件') }]);
    }
    const jobs = ((typeof FL === 'object' && FL.st && FL.st.jobs) || []) // FL 是 flow.js 的顶层 const，不在 window 上
      .filter((j) => !q || String(j.title || '').toLowerCase().includes(q) || String(j.id).toLowerCase().includes(q))
      .slice(0, 8).map((j) => ({ kind: 'job', j }));
    const groups = (files, note) => [{ label: '文件', items: files, note }, { label: '历史单', items: jobs }];
    if (!c.cwd && !c.project) return setGroups(groups([], '先选项目才能找文件'));
    setGroups(groups([], '正在找文件…'));
    clearTimeout(M.timer);
    M.timer = setTimeout(async () => {
      if (seq !== M.seq || !M.owner?.atCursor()) return;
      let r;
      try { r = await vps('/flow/project-files?' + qs({ node: c.node, project: c.project, cwd: c.cwd }) + sub + '&q=' + encodeURIComponent(M.q) + '&limit=20'); }
      catch (e) { if (seq === M.seq) setGroups(groups([], friendlyErr(e))); return; }
      if (seq !== M.seq || !M.on) return;
      if (!M.owner?.atCursor()) return close(); // 后到的旧回包丢掉
      M.files = (r.files || []).map((f) => ({ kind: 'file', path: String(f.path || '') })).filter((f) => f.path);
      setGroups(groups(M.files, M.files.length ? '' : '没有匹配的文件'));
    }, 150);
  }
  function onInput(t) {
    typing++;
    if (K.owner && !K.owner.here()) cardClose();
    if (H.idx >= 0 && t.value !== H.list[H.idx]) H.idx = -1; // 改了调出来的内容就不算在翻了
    if (composing || quiet) return;
    const caret = t.selectionStart;
    const ch = UX.triggerAt(t.value, caret, '/') ? '/' : UX.triggerAt(t.value, caret, '@') ? '@' : '';
    if (!ch) return M.on && close();
    const tr = UX.triggerAt(t.value, caret, ch);
    if (!(M.on && M.ch === ch && M.start === tr.start)) { M.i = 0; M.files = []; }
    Object.assign(M, { on: true, ch, start: tr.start, q: tr.q, note: '', owner: snapshot(t) });
    if (ch === '/') fillActs(); else fillRefs();
  }
  function put(t, a, b, s) {
    t.value = t.value.slice(0, a) + s + t.value.slice(b);
    const p = a + s.length; t.focus(); t.setSelectionRange(p, p);
    t.dispatchEvent(new Event('input', { bubbles: true })); // loop-task 跟着存草稿
  }
  function choose() {
    if (!M.on || !M.owner?.atCursor()) return close();
    const it = M.flat[M.i], t = inp(); if (!it || !t) return;
    const caret = t.selectionStart;
    if (it.kind === 'act') {
      const a = it.a;
      if (!a.enabled) { M.note = '/' + a.slash + '：' + (a.why || '这里用不了'); return paintMenu(); }
      if (a.id === 'btw') { close(); return put(t, M.start, caret, '/btw '); } // 要参数：写完问题回车才发
      // CLI 自己的命令：按菜单里的名字填（和回环动作重名的是「claude:xxx」），补参数后回车，发出去时再还原成 /xxx
      if (a.group === 'cli') { close(); return put(t, M.start, caret, '/' + a.slash + ' '); }
      if (a.local && a.argHint) { close(); return put(t, M.start, caret, '/' + a.slash + ' '); }
      const start = M.start, src = M.owner;
      close();
      return run(a, '', src, () => put(t, start, caret, ''));
    }
    const ins = it.kind === 'file' ? '@' + it.path + ' ' : '@' + it.j.id + '「' + String(it.j.title || '').slice(0, 60) + '」 ';
    close(); put(t, M.start, caret, ins);
  }

  // ---- 执行 ----
  const nav = (id) => { const b = document.querySelector(`[data-lp-nav="${id}"]`); if (b) b.click(); };
  const ARG = { status: 'job', cost: 'job', commit: 'job', pr: 'job', review: 'target', doctor: 'target', init: 'target' };
  async function run(a, arg, src, clear) {
    if (!src.same()) return;
    if (!a.enabled) return card(a, { err: a.why || '这里用不了' });
    if (a.local && a.id === 'rename') {
      if (await a.local(arg || '')) clear();
      return;
    }
    if (a.local && a.id === 'btw' && [...(arg || '')].length > 1000) return toast('侧边提问最多 1000 字。原文已保留，请精简后再问。', 'warn');
    if (a.local || ['clear', 'bug', 'config', 'login', 'model', 'permissions'].includes(a.id)) clear();
    if (a.local) return a.local(arg || '');
    if (a.id === 'clear') return LPT.compose('', true);
    if (a.id === 'bug') return window.lpBug.open();
    if (a.id === 'config') return nav('settings');
    if (a.id === 'login') return nav('claude');
    if (a.id === 'model' || a.id === 'permissions') {
      const b = $id(a.id === 'model' ? 'lp-pk-model' : 'lp-pk-perm');
      if (b) return b.click();
      return card(a, { msg: '这一单的执行者、模型和权限派单时就定了；要换，到新任务页重新派。' });
    }
    if (a.id === 'btw' && !arg) return card(a, { err: '在 /btw 后面写上要问的问题' });
    const c = ctx();
    if (a.id === 'compact') {
      const ok = await ask('压缩这段对话', { text: '把前面的对话压成一段摘要，之后接着聊；界面上的历史不删，压缩点会画一条分隔线。', ok: '压缩' });
      if (!ok || !src.same()) return;
    }
    const args = a.id === 'btw' ? { q: arg } : arg && ARG[a.id] ? { [ARG[a.id]]: arg } : null;
    card(a, { loading: true });
    const seq = K.seq;
    const current = () => seq === K.seq && cardOpen() && src.here();
    let r;
    try { r = await vps('/flow/act', { method: 'POST', body: { action: a.id, ...where(c), ...(args && { args }) } }); }
    catch (e) { if (current()) card(a, { err: friendlyErr(e) + ' 原文已保留，可核对后重试。', data: e.data }); return; }
    if (!current()) return;
    if (a.id === 'review' && !r?.empty && (typeof r?.id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(r.id)))
      return card(a, { err: '没收到审查单编号。请先刷新任务列表核对，别重复发送。' });
    const follow = src.same();
    if (follow) clear();
    if (a.id === 'review') {
      if (r.empty) return card(a, { msg: r.message || '没有未提交的改动' });
      if (!follow) return card(a, { msg: '审查单已派出，可以在列表里查看。输入框里的新内容已保留。' });
      if (r.id) { cardClose(); return LPT.open(r.id); }
    }
    if (a.id === 'compact' && window.LPT && LPT.chatReload) LPT.chatReload();
    card(a, { r });
  }

  // ---- 结果卡片 ----
  const usd = (n, cur) => (n == null ? '' : UX.usd(n, cur) || (cur === 'CNY' ? '¥0' : '$0')); // D24：网关单 cur = 'CNY'
  const stN = (s) => ((typeof FL_ST === 'object' && FL_ST[s]) || [s || ''])[0];
  const row = (k, v) => (v === undefined || v === null || v === '' ? '' : `<div class="lp-cc-kv"><span>${esc(k)}</span><b>${esc(String(v))}</b></div>`);
  const pre = (text) => { const i = K.copies.push(String(text || '')) - 1; return `<div class="lp-cc-pre"><pre>${esc(text)}</pre><button type="button" class="btn sm jv-quiet" data-cc="copy" data-k="${i}">复制</button></div>`; };
  function body(a, r) {
    switch (a.id) {
      case 'status':
        if (r.scope === 'job') return row('状态', stN(r.status)) + row('执行者', [r.executor, r.model, r.effort].filter(Boolean).join(' · ')) + row('用时', UX.durText(r.elapsedMs)) + row('轮次', r.round) + row('花费', r.budget && r.budget.usedAmount != null ? usd(r.budget.usedAmount, r.budget.usedCur) : '');
        if (r.scope === 'chat') return row('主控', r.master === 'agy' ? '反重力' : 'Claude') + row('账号', r.account) + row('模型', r.model) + row('上下文', r.ctxMax ? r.ctxPct + '%' : '') + row('花费', usd(r.cost)) + row('在回', r.running ? '是' : '否');
        return row('在跑', r.running) + row('等你处理', r.awaiting) + row('排队', r.queued) + row('在线的电脑', `${r.nodesOnline} / ${r.nodesTotal}`) + row('按量 API 今天', r.gatewayToday);
      case 'cost':
        if (r.scope === 'job') return row('花费', usd(r.cost, r.cur)) + row('令牌', r.tok ? (r.tok.in || 0) + (r.tok.out || 0) : '');
        if (r.scope === 'chat') return row('累计花费', usd(r.cost)) + row('轮数', r.turns);
        return (r.weeks || []).map((w, i) => row(i === 0 ? '这周' : i === 1 ? '上周' : '第 ' + (i + 1) + ' 周', w && (w.text || w.label || usd(w.cost)))).join('') + row('本月', r.monthText);
      case 'context':
        return row('上下文', r.ctxMax ? `${r.ctxPct}%（${UX.kTok(r.ctx)} / ${UX.kTok(r.ctxMax)}）` : '还没有数') + row('轮数', r.turns) + row('压缩过', r.compactionCount + ' 次')
          + (r.lastCompaction ? row('上次压缩', (typeof fcTime === 'function' ? fcTime(r.lastCompaction.at) : '') + (r.lastCompaction.turns ? ' · 前 ' + r.lastCompaction.turns + ' 轮' : '')) : '');
      case 'compact':
        return `<p>已把前 ${esc(r.turns)} 轮压成摘要${r.fallback ? '（轻量模型不可用，用的是最后几轮原文）' : ''}，接下来接着聊。</p><details><summary>看摘要</summary>${pre(r.summary)}</details>`;
      case 'doctor': {
        const L = r.checks || [], bad = L.filter((x) => !x.ok);
        const li = (x) => `<li class="${x.ok ? 'ok' : 'bad'}"><b>${esc(x.detail || x.item)}</b>${!x.ok && x.fix ? `<span>${esc(x.fix)}</span>` : ''}</li>`;
        return (bad.length ? `<ul class="lp-cc-list">${bad.map(li).join('')}</ul>` : '<p>全部通过。</p>')
          + `<details><summary>全部 ${L.length} 项</summary><ul class="lp-cc-list">${L.map(li).join('')}</ul></details>`;
      }
      case 'help':
        return `<ul class="lp-cc-list">${(r.actions || []).filter((x) => x.slash && x.surfaces && x.surfaces.ui).map((x) => `<li class="${x.enabled ? '' : 'off'}"><b class="mono">/${esc(x.slash)}</b> ${esc(x.title || '')}${!x.enabled && x.why ? `<span>${esc(x.why)}</span>` : ''}</li>`).join('')}</ul>`
          + `<p class="muted">${(r.shortcuts || []).map((s) => `<kbd>${esc(s.key)}</kbd> ${esc(s.desc)}`).join(' · ')} · <kbd>↑</kbd> 空框里翻发过的话</p>`;
      case 'memory':
        return row('规则', `${r.rules} 条（生效 ${r.active}，试行 ${r.landing}，停用 ${r.retired}）`) + row('草稿', `${r.drafts} 条（待看 ${r.pendingDrafts}）`) + row('踩坑', r.lessons)
          + '<div class="lp-cc-acts"><button type="button" class="btn sm" data-cc="nav" data-v="rules">打开打回规则</button></div>';
      case 'commit': case 'pr':
        return pre(r.draft) + (r.model ? `<p class="muted">起草：${esc(r.model)}</p>` : '');
      case 'init': {
        const sug = (r.verify && r.verify.suggestions) || [];
        K.extra = { draft: r.draft, file: r.file || 'AGENTS.md' };
        return (r.exists ? `<p class="muted">仓库里已经有 ${esc(r.file || 'AGENTS.md')}，用草稿会派单让执行者改它，改完照常要你批准。</p>` : '')
          + pre(r.draft) + '<div class="lp-cc-acts"><button type="button" class="btn sm" data-cc="use-init">用这份草稿</button><span class="muted">带着它去新任务页，你点发送才派；改动照常要你批准</span></div>'
          + (sug.length ? `<p>推荐的验收命令：</p>${sug.map((s) => pre(s.cmd) + (s.why ? `<p class="muted">${esc(s.why)}</p>` : '')).join('')}` : '')
          + (r.verify && r.verify.saved ? row('已保存的验收', r.verify.saved) : '');
      }
      case 'btw':
        return `<div class="lp-md">${typeof fcMd === 'function' ? fcMd(r.answer || '') : esc(r.answer || '')}</div><p class="muted">旁路一问，不进对话${r.model ? ' · ' + esc(r.model) : ''}</p>`;
      default:
        return `<pre>${esc(JSON.stringify(r, null, 2).slice(0, 3000))}</pre>`;
    }
  }
  function card(a, o) {
    const el = layer('lp-cc', 'lp-cc', 'role="dialog"'); if (!el) return;
    K.seq++; K.loading = Boolean(o.loading); K.owner = snapshot(); K.copies = []; K.extra = null;
    let inner;
    if (o.loading) inner = '<p class="muted"><span class="lp-spin" aria-hidden="true"></span> 正在取…</p>';
    else if (o.err) {
      const id = o.data && (o.data.reviewId || o.data.id);
      inner = `<p class="lp-cc-err">${esc(o.err)}</p>` + (id ? `<div class="lp-cc-acts"><button type="button" class="btn sm" data-cc="job" data-v="${esc(id)}">打开那张</button></div>` : '');
    } else if (o.msg) inner = `<p>${esc(o.msg)}</p>`;
    else inner = body(a, o.r || {});
    el.setAttribute('aria-label', '/' + a.slash);
    el.innerHTML = `<div class="lp-cc-hd"><b class="mono">/${esc(a.slash)}</b><span>${esc(a.title || '')}</span><button type="button" class="lp-cc-x" data-cc="close" aria-label="关闭" title="关闭（Esc）">×</button></div><div class="lp-cc-bd">${inner}</div>`;
    el.hidden = false; K.el = el;
  }
  function cardClose() { K.seq++; K.loading = false; K.owner = null; K.copies = []; K.extra = null; const el = $id('lp-cc'); if (el) { el.hidden = true; el.innerHTML = ''; } K.el = null; }
  const cardOpen = () => { const el = $id('lp-cc'); return Boolean(el && !el.hidden); };
  async function useInit() {
    const x = K.extra; if (!x || !K.owner?.here()) return cardClose();
    const c = ctx();
    const prompt = `在仓库根目录${x.file === 'AGENTS.md' ? '新建（已有就整份替换）' : '写入'} ${x.file}，内容如下，原样写入，不要改其他文件：\n\n${x.draft}`;
    cardClose();
    if (!c.cwd && !(c.node && c.project)) return toast('请先选好文件夹，再重新生成草稿。', 'err');
    return LPT.openNew({ ...where(c), mode: 'write', title: x.file, prompt });
  }

  // ---- 本地命令：整段是 `/命令 参数` 且表里有这个动作 → 本地执行，不发给模型 ----
  async function runTyped(cmd, text) {
    const src = snapshot(), t = src.t;
    if (!t || t.value !== text || composing || checking?.same() || (K.loading && K.owner?.same())) return;
    checking = src;
    close();
    const clear = () => { if (src.same()) put(t, 0, text.length, ''); };
    try {
      if (codeIn()) {
        const C = lpCode.cmds(), a = C.acts.find(x => x.slash === cmd.name);
        if (a) return run(a, cmd.arg, src, clear);
        const term = C.term?.find(x => x.slash === cmd.name);
        if (term) return card(term, { err: term.why || '这条命令只能在终端用。' });
        // 和回环动作同名的 CLI 命令在菜单里叫「claude:xxx」：发出去前还原成 /xxx，CLI 才认得
        const c = C.cli?.find(x => x.slash === cmd.name);
        if (c && c.send && c.slash !== c.send.slice(1)) { put(t, 0, text.length, c.send + (cmd.arg ? ' ' + cmd.arg : '')); return sendAnyway(snapshot(t)); }
        return sendAnyway(src);
      }
      let list;
      try { list = await actions(); }
      catch (e) {
        if (src.same()) toast('没读到本地动作清单，没有发送。原文已保留，请稍后重试。' + friendlyErr(e), 'err');
        return;
      }
      if (checking !== src || !src.same()) return;
      const a = list.find(x => x.slash === cmd.name || (x.aliases || []).includes(cmd.name));
      if (!a) return sendAnyway(src);
      return run(a, cmd.arg, src, clear);
    } finally { if (checking === src) checking = null; }
  }
  function sendAnyway(src) {
    const b = host()?.querySelector('[data-lpt="send"], [data-cm="send"]');
    if (!b || !src.same() || src.t.disabled || b.disabled) return;
    bypass = true; try { b.click(); } finally { bypass = false; }
  }
  const sendKey = () => UX.sendMode((() => { try { return localStorage.getItem('lp.sendKey'); } catch { return ''; } })());

  // ---- 翻历史 ----
  function histShow(t, v) { quiet = true; t.value = v; t.dispatchEvent(new Event('input', { bubbles: true })); quiet = false; const p = v.length; t.setSelectionRange(p, p); }
  function histKey(e, t) {
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return false;
    const browsing = H.idx >= 0 && t.value === H.list[H.idx];
    if (e.key === 'ArrowUp' && (browsing || (!t.value && t.selectionStart === 0))) {
      if (!browsing) H.list = UX.histGet();
      if (!H.list.length) return false;
      H.idx = UX.histStep(H.list.length, H.idx, 'up'); histShow(t, H.list[H.idx]); return true;
    }
    if (e.key === 'ArrowDown' && browsing) {
      H.idx = UX.histStep(H.list.length, H.idx, 'down'); histShow(t, H.idx < 0 ? '' : H.list[H.idx]); return true;
    }
    return false;
  }

  // ---- 事件 ----
  const stop = (e) => { e.preventDefault(); e.stopPropagation(); };
  document.addEventListener('compositionstart', (e) => { if (isInput(e.target)) composing = true; }, true);
  document.addEventListener('compositionend', (e) => { if (!isInput(e.target)) return; composing = false; compEnd = Date.now(); onInput(e.target); }, true);
  document.addEventListener('input', (e) => { if (isInput(e.target)) onInput(e.target); }, true);
  document.addEventListener('keydown', (e) => {
    const t = e.target;
    if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || composing || window.lpSearch?.open_ || document.querySelector('dialog[open]')) return;
    if (M.on && !M.owner?.atCursor()) {
      close();
      if (e.key === 'Enter') { stop(e); return; }
    }
    if (K.owner && !K.owner.here()) cardClose();
    if (!isInput(t)) { if (e.key === 'Escape' && cardOpen() && t.closest && t.closest('#lp-cc')) { stop(e); cardClose(); inp()?.focus(); } return; }
    if (e.key === 'Escape' && checking) { checking = null; stop(e); return close(); }
    if (e.key === 'Enter' && Date.now() - compEnd < 50) return stop(e);
    if (M.on) {
      const n = M.flat.length;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { stop(e); if (n) { M.i = (M.i + (e.key === 'ArrowDown' ? 1 : n - 1)) % n; paintMenu(); } return; }
      if ((e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey && n) { stop(e); return choose(); }
      if (e.key === 'Escape') { stop(e); return close(); }
    }
    if (e.key === 'Escape' && cardOpen()) { stop(e); return cardClose(); }
    if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && histKey(e, t)) return stop(e);
    if (UX.shouldSend(e, sendKey(), compEnd)) {
      const text = t.value, cmd = UX.typedCmd(text);
      if (text.trim()) { UX.histSave(text); H.idx = -1; }
      if (cmd) { stop(e); runTyped(cmd, text).catch(err => toast(friendlyErr(err), 'err')); }
    }
  }, true);
  document.addEventListener('click', (e) => {
    const sendBtn = e.target.closest('[data-lpt="send"], [data-cm="send"]');
    if (sendBtn && !bypass && host() && host().contains(sendBtn)) {
      if (composing) return stop(e);
      const t = inp(), text = (t && t.value) || '', cmd = UX.typedCmd(text);
      if (text.trim()) { UX.histSave(text); H.idx = -1; }
      if (cmd) { stop(e); runTyped(cmd, text).catch(err => toast(friendlyErr(err), 'err')); }
      return;
    }
    const ins = e.target.closest('[data-cm-ins]');
    if (ins) {
      e.preventDefault();
      const ch = ins.dataset.cmIns;
      const box = ins.closest('.lp-composer');
      const t = box?.querySelector?.('#lp-input, #cm-input') || inp();
      if (!t || t.disabled || (ch !== '@' && ch !== '/')) return;
      if (M.on && M.ch === ch) { close(); t.focus(); return; }
      const a = typeof t.selectionStart === 'number' ? t.selectionStart : t.value.length;
      const b = typeof t.selectionEnd === 'number' ? t.selectionEnd : a;
      const needSpace = a > 0 && !/\s/.test(t.value[a - 1]);
      put(t, a, b, (needSpace ? ' ' : '') + ch);
      return;
    }
    const r = e.target.closest('#lp-cm .lp-cm-r');
    // 选中的动作可能当场打开模型 / 权限菜单或活动面板：这次点击不能再往下传，否则 Code 页的「点外面就关」立刻把它关掉
    if (r) { stop(e); M.i = Number(r.dataset.i) || 0; return choose(); }
    const b = e.target.closest('#lp-cc [data-cc]');
    if (b) {
      if (!K.owner?.here() || !cardOpen()) return cardClose();
      const k = b.dataset.cc;
      if (k === 'close') return cardClose();
      if (k === 'copy') return copyText(K.copies[Number(b.dataset.k)] || '');
      if (k === 'nav') { cardClose(); return nav(b.dataset.v); }
      if (k === 'job') { cardClose(); return LPT.open(b.dataset.v); }
      if (k === 'use-init') return useInit();
      return;
    }
    if (M.on && !e.target.closest('#lp-cm') && !e.target.closest('[data-cm-ins]') && !isInput(e.target)) close();
    if (cardOpen() && !e.target.closest('#lp-cc') && !e.target.closest('.lp-composer')) cardClose();
  }, true);
  // 点菜单不让输入框失焦（失焦会关菜单）；鼠标悬停高亮
  document.addEventListener('mousedown', (e) => { if (e.target.closest && e.target.closest('#lp-cm, [data-cm-ins]')) e.preventDefault(); }, true);
  document.addEventListener('mousemove', (e) => {
    const r = e.target.closest && e.target.closest('#lp-cm .lp-cm-r'); if (!r) return;
    const i = Number(r.dataset.i) || 0; if (i !== M.i) { M.i = i; paintMenu(); }
  });
  // 失焦一小会儿后关菜单（点菜单本身时 click 先到）
  document.addEventListener('focusout', (e) => {
    if (!isInput(e.target)) return;
    composing = false;
    const seq = M.seq;
    setTimeout(() => { if (seq === M.seq && M.on && document.activeElement !== inp()) close(); }, 150);
  });
})();
