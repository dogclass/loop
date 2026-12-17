'use strict';
// Code 空白页和 Flow 新任务共用。弹窗独立于轮询重画的区域，不读写普通任务的草稿。
(() => {
  const templates = JSON.parse(document.getElementById('lp-video-templates')?.textContent || '[]');
  const pc = () => FL.nodes?.find(n => n.name === 'local-pc');
  const projects = () => pc()?.projects || [];
  const name = path => path.split('/').pop();
  const norm = path => /^[a-z]:|^\\\\/i.test(path) ? path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase() : path.replace(/\/+$/, '');
  const available = p => (pc()?.executors || []).filter(e => e.loggedIn !== false && e.installed !== false && (!p?.allowedExecutors || p.allowedExecutors.includes(e.id)) &&
    (!e.unavailableSlots?.includes('default') || e.accounts?.some(a => !e.unavailableSlots.includes(a.slot))));
  function chips(where) {
    return `<div class="lp-video-chips" role="group" aria-label="一键视频模板"><span>处理视频</span>${templates.map(t =>
      `<button type="button" class="lp-egb" data-${where}="video" data-v="${esc(t.id)}" aria-haspopup="dialog" title="${esc(t.desc)}">${esc(t.title)}</button>`).join('')}</div>`;
  }

  // 不在大文件夹的整棵目录里猜路径。优先用上次认出的子项目，多个候选没有把握时让人选。
  function places(parent) {
    const kids = projects().filter(p => p.parent === parent.id);
    if (!kids.length) return { choices: [parent], chosen: parent };
    const recent = (FL.st?.jobs || []).filter(j => j.node === pc().name && j.place?.from === parent.id &&
      kids.some(k => k.id === j.project && k.kind === 'video')).sort((a, b) => b.createdAt - a.createdAt)[0];
    const videos = kids.filter(p => p.kind === 'video');
    const chosen = recent ? kids.find(p => p.id === recent.project) : videos.length === 1 ? videos[0] : kids.length === 1 ? kids[0] : null;
    return { choices: kids, chosen };
  }

  function subtitleFor(path, files) {
    if (!path) return '';
    const stem = f => f.replace(/\.[^.\/]+$/, '').toLowerCase();
    const same = files.filter(f => stem(name(f)) === stem(name(path)));
    return same.find(f => stem(f) === stem(path)) || (same.length === 1 ? same[0] : '');
  }

  function task(t, p, files, opts, subtitle, extra, { prefer, latest, subdir }) {
    const list = available(p);
    const executor = list.find(e => e.id === prefer)?.id || list[0]?.id || '';
    const later = !executor && extra;
    const title = t.title + '：' + (latest ? '每个镜头用最新的一版' : name(files[0]) + (files.length > 1 ? ' 等' + files.length + ' 段' : ''));
    // 文件名和补充要求只进模板。“拼起来”“上一步”等会自动带入最近几单，覆盖按整个文件夹挑片的 latest。
    const action = latest ? '把这个文件夹里每个镜头最新的一版按顺序接成一段视频'
      : t.id === 'concat' ? '按选定的顺序把 ' + files.length + ' 段视频接成一段' : '给选中的视频' + t.title;
    const prompt = action + '，' + t.options.map(o => o.choices.find(c => c[0] === opts[o.key])[1]).join('，') + '。' + (extra && !later ? '另有补充要求，请一并处理。' : '');
    const recipe = { id: t.id, files: files.slice(), opts: { ...opts }, ...(latest && { latest: true }), ...(subtitle && { subtitle }), ...(extra && !later && { extra }) };
    return { node: pc().name, project: p.id, ...(latest && subdir && { subdir }), executor, mode: 'write', needs_approval: true, title, prompt, recipe,
      ...(later && { deferredExtra: later }) };
  }

  const opt = (v, label, chosen) => `<option value="${esc(v)}"${v === chosen ? ' selected' : ''}>${esc(label)}</option>`;
  const button = (key, text) => `<button type="button" class="btn sm" data-vt="${key}">${text}</button>`;
  function form(t, choices, chosen, fixedFolder, latest) {
    const folder = fixedFolder ? `<span>文件夹：${esc(fixedFolder)}</span>`
      : `<label>文件夹<select data-folder>${opt('', '请选择文件夹', chosen?.id || '')}${choices.map(p =>
        opt(p.id, (p.label || p.id) + (p.summary ? ' · ' + p.summary : ''), chosen?.id)).join('')}</select></label>`;
    return `<header><div><h2 id="lp-vt-title">${esc(t.title)}</h2><p class="muted">${esc(t.desc)}</p></div>${button('close', '关闭')}</header>
      <div class="lp-vt-body">
        <div class="lp-vt-folder">${folder}${latest ? '' : button('refresh', '刷新文件')}</div>
        <div data-source></div>
        ${t.options.map(o => `<fieldset class="lp-vt-options"><legend>${esc(o.label)}</legend>${o.choices.map(([v, label]) =>
          `<button type="button" data-vt="option" data-key="${esc(o.key)}" data-value="${esc(v)}" aria-pressed="${v === o.def}">${esc(label)}</button>`).join('')}</fieldset>`).join('')}
        <label class="lp-vt-extra">额外要求（可选）<textarea data-extra name="extra" rows="2" maxlength="2000" placeholder="例如，画面再调亮一点"></textarea></label>
        <p class="muted" data-ai></p>
      </div>
      <footer><div role="status" data-status></div><button type="button" class="btn primary" data-vt="send" disabled>开始处理</button></footer>`;
  }

  function show(t, { choices, chosen }, { prefer, current, output, subdir }) {
    const latest = t.id === 'concat' && Boolean(output);
    const fixedFolder = output && (chosen.label || '原来的文件夹') + (latest && subdir ? '/' + subdir : '');
    const d = document.createElement('dialog');
    d.className = 'lp-video-dialog lp-vt';
    d.setAttribute('aria-labelledby', 'lp-vt-title');
    d.innerHTML = form(t, choices, chosen, fixedFolder, latest); // guard:ok 新建的独立弹窗，只画一次
    document.body.append(d);
    const $ = sel => d.querySelector(sel);
    const folder = $('[data-folder]'), source = $('[data-source]'), extra = $('[data-extra]'), send = $('[data-vt="send"]');
    const multi = t.id === 'concat', opts = Object.fromEntries(t.options.map(o => [o.key, o.def]));
    let p, data, order, files = [], subtitle = '', seq = 0, sending = false, drag = -1, manual = false;
    const valid = () => p && current() && !FL.nodesError && projects().some(x => x.id === p.id && x.path === p.path && x.parent === p.parent);
    const ready = () => latest || data && files.length >= t.files[0] && files.length <= t.files[1] && (t.id !== 'subtitle' || subtitle);
    function status(text = '', act = '') {
      const el = $('[data-status]');
      el.textContent = text;
      if (act) el.insertAdjacentHTML('beforeend', button(act, act === 'account' ? '去加账号' : '去更新'));
    }
    function update() {
      const noAi = Boolean(p) && !available(p).length;
      const blocked = p?.allowedExecutors?.length === 0;
      // 点不了时悬停说清为什么
      window.LPUX.whyOff(send, sending ? '正在派单…' : !ready() ? (latest || data ? (files.length > t.files[1] ? `最多选 ${t.files[1]} 个` : files.length < t.files[0] ? `先在上面选好文件（至少 ${t.files[0]} 个）` : '先选字幕') : '还在读取文件夹…')
        : blocked ? '这个文件夹还没允许处理，请先在电脑上授权' : !valid() ? '文件夹变了，请关闭后重新选择' : '');
      const ai = $('[data-ai]'), wants = extra.value.trim();
      send.textContent = noAi && wants ? '先按固定做法做' : '开始处理';
      if (blocked) { ai.textContent = '这个文件夹还没允许处理，请先在电脑上授权。'; return; }
      ai.textContent = wants ? '额外要求会交给 AI 处理。' : '优先按模板处理。只有写了额外要求或模板没做成时才会用 AI。';
      if (noAi) {
        ai.textContent = wants ? '额外要求需要 AI 账号。这次只按固定做法做，额外要求会保留，登录后点「重做」就能一起处理。'
          : '没登录 AI 账号也能按固定做法处理。做不成时，可以登录后让 AI 接着做。';
        if (wants && !window.LoopPhone) ai.insertAdjacentHTML('beforeend', button('account', '去登录'));
      }
    }
    function setHtml(el, html) {
      if (el.firstElementChild && el.lastView === html) return;
      el.lastView = html;
      el.innerHTML = html; // guard:ok 只更新弹窗中内容变动的片单或字幕，保留其余输入和焦点
    }
    function selected() {
      const out = $('[data-chosen]');
      if (multi) {
        const sorted = files.every((f, i) => !i || order.get(f) > order.get(files[i - 1]));
        setHtml(out, `<p>已选 ${files.length} 段 · 拖动或点箭头调顺序</p><ol>${files.map((f, i) =>
          `<li draggable="true" data-pos="${i}"><span title="${esc(f)}">${i + 1}. ${esc(f)}</span>${[['up','上移','↑', !i],['down','下移','↓', i === files.length - 1],['remove','移除','×', false]].map(([k,l,txt,off]) =>
            `<button type="button" data-vt="${k}" aria-label="${l}第 ${i + 1} 段"${off ? ' disabled' : ''}>${txt}</button>`).join('')}</li>`).join('')}</ol>${sorted ? '' : '<p class="muted">会按你调整后的顺序拼接。</p>'}`);
      } else {
        // 选中的视频可能在滚动区域外，或暂时被搜索条件隐藏。派出前仍能看到它。
        const pick = files.length ? `<p class="lp-vt-picked">已选「${esc(files[0])}」</p>` : '';
        const sub = t.id !== 'subtitle' ? '' : data.subtitles.length ? `<label>字幕文件<select data-subtitle>${opt('', '请选择字幕文件', subtitle)}${data.subtitles.map(f => opt(f, f, subtitle)).join('')}</select></label>`
          : '<p class="notice warn">先把字幕文件（.srt）放进这个文件夹，再点「刷新文件」。也可以对 AI 说「给这段视频写一份同名的 .srt 字幕文件」。</p>';
        setHtml(out, pick + sub);
      }
      status(); update();
    }
    function move(i, to) {
      if (i < 0 || i >= files.length || to < 0 || to >= files.length || i === to) return;
      files.splice(to, 0, files.splice(i, 1)[0]); manual = true; selected();
    }
    async function refresh() {
      const token = ++seq, was = p;
      p = output ? chosen : choices.find(v => v.id === folder.value);
      const keep = p === was && files.length;
      if (!keep) { files = []; subtitle = ''; manual = false; }
      data = null; status(); update();
      if (!p) { source.textContent = '先选要处理的文件夹。'; return; }
      if (!valid()) { source.textContent = '文件夹变了，请关闭后重新选择。'; return; }
      if (latest) {
        source.textContent = '会按顺序拼这个文件夹最外层的镜头。处理过的用最新的一版，其余用原片，不用再选。';
        return;
      }
      source.textContent = '正在找视频…';
      try {
        const r = await api('/api/media/files?project=' + encodeURIComponent(p.id), { timeout: 20000 });
        if (seq !== token || !d.open) return;
        if (!valid()) { source.textContent = '文件夹变了，请关闭后重新选择。'; return; }
        if (!Array.isArray(r.videos) || !Array.isArray(r.subtitles)) throw Error();
        data = r;
        order = new Map(r.videos.map((f, i) => [f, i]));
        // 默认选最近的视频；它若是这个模板上次做出的成品（输出/<单号>/，那单标题「降噪：…」），改选最近的原片
        // （N2 ⑦ 走查：别把降噪过的再降噪一遍；拼接后点「加字幕」仍默认选拼好的片）
        const madeHere = (f) => { const m = /^输出\/([^/]+)\//.exec(f || ''); const j = m && (FL.st?.jobs || []).find(x => x.id === m[1]); return Boolean(j) && String(j.title || '').startsWith(t.title + '：'); };
        const def = output || (madeHere(r.recent) && order.has(r.recentSource) ? r.recentSource : r.recent);
        files = keep ? files.filter(f => order.has(f)) : order.has(def) ? [def] : [];
        if (!keep || !r.subtitles.includes(subtitle)) subtitle = t.id === 'subtitle' ? subtitleFor(files[0], r.subtitles) : '';
        setHtml(source, `<p>${r.videos.length ? (multi ? '选择视频（至少 2 段）' : '选择视频') : '没找到视频。把视频放进这个文件夹，再点「刷新文件」。'}</p>
          ${r.videos.length > 8 ? '<input type="search" data-filter placeholder="按文件名查找" aria-label="按文件名查找视频">' : ''}
          <div class="lp-vt-files">${r.videos.map((f, i) => `<label><input type="${multi ? 'checkbox' : 'radio'}" name="video" data-index="${i}"${files.includes(f) ? ' checked' : ''}><span>${esc(f)}</span>${f === r.recent ? '<small>最近</small>' : ''}</label>`).join('')}</div>
          ${r.truncated ? '<p class="muted">文件太多，只列出了一部分。可以单独添加装着视频的子文件夹。</p>' : ''}<div data-chosen></div>`);
        selected();
        if (keep && files.length !== keep) status('部分文件已移走，请重新核对。');
        else if (output && !files.length) status('没找到这次做好的视频，请刷新文件或重新选一段。');
      } catch { if (seq === token) source.textContent = '没读到视频。请检查文件夹还在不在，再点「刷新文件」。'; }
    }

    async function submit() {
      if (sending || !ready() || p?.allowedExecutors?.length === 0) return;
      if (!valid()) return status('文件夹变了，请关闭后重新选择。');
      const body = task(t, p, files, opts, subtitle, extra.value.trim(), { prefer, latest, subdir });
      // 登录状态可能在填写时变化，不让原本的「开始处理」悄悄变成只做一部分。
      if (body.deferredExtra && send.textContent !== '先按固定做法做') { update(); return; }
      sending = true; $('.lp-vt-body').inert = true; update(); status('正在派单…');
      try {
        const j = await flDispatch(body, () => d.open && valid());
        if (!j) return status('没确认是否派出，请核对任务列表。');
        if (d.open) {
          d.close();
          window.lpSetApp('flow');
          LPT.open(j.id);
        }
        await loadFlow();
      } catch (e) {
        const msg = e.data?.error || friendlyErr(e);
        if (msg.includes('版本太旧')) status(msg, 'update');
        else if (/executor|没有这个执行者|执行者未通过检测|登录过期|没有可用的 AI/.test(msg)) {
          if (body.recipe.extra) status('额外要求需要 AI 账号。请先登录，或清空额外要求后按固定做法处理。', 'account');
          else status('没能开始处理，请刷新后核对文件夹授权。');
        } else status(/local-pc|ffmpeg|spec|recipe|project|node/i.test(msg) ? '没能派出，请检查这台电脑和文件夹是否可用。' : msg);
      } finally { sending = false; $('.lp-vt-body').inert = false; update(); }
    }

    d.onchange = e => {
      const el = e.target;
      if (el === folder) return refresh();
      if (!data) return;
      if (el.matches('[data-subtitle]')) { subtitle = el.value; status(); return update(); }
      const f = data.videos[Number(el.dataset.index)]; if (!f) return;
      if (!multi) { files = [f]; if (t.id === 'subtitle') subtitle = subtitleFor(f, data.subtitles); }
      else if (!el.checked) files = files.filter(x => x !== f);
      else if (files.length >= t.files[1]) { el.checked = false; return status('一次最多选 ' + t.files[1] + ' 段。'); }
      else {
        files.push(f);
        if (!manual) files.sort((a, b) => order.get(a) - order.get(b));
      }
      selected();
    };
    d.oninput = e => {
      if (e.target === extra) { status(); update(); }
      if (data && e.target.matches('[data-filter]')) {
        const q = e.target.value.trim().toLowerCase();
        d.querySelectorAll('[data-index]').forEach(el => { el.parentElement.hidden = !data.videos[el.dataset.index].toLowerCase().includes(q); });
      }
    };
    d.onclick = e => {
      const b = e.target.closest('[data-vt]'); if (!b) return;
      const k = b.dataset.vt;
      if (k === 'close') return d.close();
      if (k === 'account' || k === 'update') {
        d.close(); go(k === 'account' ? 'claude' : 'settings');
        if (k === 'update') return checkUpdate();
        return;
      }
      if (sending) return;
      if (k === 'refresh') return refresh();
      if (k === 'send') return submit();
      if (k === 'option') {
        opts[b.dataset.key] = b.dataset.value;
        b.parentElement.querySelectorAll('button').forEach(el => el.setAttribute('aria-pressed', String(b === el)));
        return;
      }
      const i = Number(b.closest('[data-pos]')?.dataset.pos);
      if (k === 'up' || k === 'down') {
        const to = i + (k === 'up' ? -1 : 1);
        move(i, to); $(`[data-pos="${to}"] button:not(:disabled)`)?.focus();
      }
      if (k === 'remove') {
        const input = $(`[data-index="${order.get(files[i])}"]`);
        if (input) input.checked = false;
        files.splice(i, 1); selected();
      }
    };
    const pos = e => Number(e.target.closest('[data-pos]')?.dataset.pos);
    d.ondragstart = e => { drag = pos(e); if (drag >= 0) e.dataTransfer.setData('text/plain', String(drag)); };
    d.ondragover = e => { if (drag >= 0 && pos(e) >= 0) e.preventDefault(); };
    d.ondrop = e => { e.preventDefault(); if (drag >= 0 && pos(e) >= 0) move(drag, pos(e)); drag = -1; };
    d.ondragend = () => { drag = -1; };
    d.onclose = () => { seq++; d.remove(); };
    d.showModal();
    // 随手关掉时「额外要求」留成草稿（文件夹和片单是读出来的，不算草稿）
    window.LPUX?.dlgDraft?.(d, 'tpl:' + t.id + ':' + (chosen?.id || ''), { closers: '[data-vt="close"],[data-vt="account"],[data-vt="update"]' });
    return refresh();
  }

  async function open(id, context) {
    const { env, dir, target, current, output } = context;
    const t = templates.find(v => v.id === id);
    if (!t || !current()) return;
    if (env && !['local', 'node:local-pc'].includes(env) || target && !target.startsWith('t:local-pc/')) return toast('视频模板需要这台电脑上的文件夹，请先切换文件夹。', 'err');
    if (!pc() && typeof loadFlow === 'function') await loadFlow().catch(() => {});
    if (!current()) return;
    let p = projects().find(x => target ? 't:local-pc/' + x.id === target : dir && (norm(x.path) === norm(dir) || 'local-pc/' + x.id === dir));
    if ((target || output) && !p) return toast('找不到原来的文件夹，请重新选择。', 'err');
    if (!p && (dir || !projects().length)) {
      if (dir && !await ask('添加这个视频文件夹？', { text: esc(dir) + '<br>添加后就能从这里选视频。', ok: '添加文件夹' })) return;
      if (!current()) return;
      const value = await window.lpAddProject(dir || undefined);
      if (!value || !current()) return;
      p = projects().find(x => 't:local-pc/' + x.id === value);
      if (!p) return toast('请重新选择这台电脑上的文件夹。', 'err');
    }
    // 接着做用原单实际出片的文件夹，不能按另一张新单猜子项目。
    if (p) return show(t, output ? { chosen: p } : places(p), context);
    const roots = projects().filter(x => !x.parent);
    if (roots.length === 1) return show(t, places(roots[0]), context);
    const choices = roots.flatMap(x => places(x).choices);
    return show(t, { choices }, context);
  }
  const titled = title => templates.some(t => title?.startsWith(t.title + '：'));
  window.LPTemplates = { chips, open, titled };
})();
