'use strict';
// 回环窗口共享的本机预览。按钮可随进度重画，播放中的媒体和时间位置留在独立对话框里。
(() => {
  const pc = () => FL.nodes?.find(n => n.name === 'local-pc');
  const local = j => j.node === 'local-pc' && j.project;
  const name = path => path.split('/').pop();
  const video = /\.(?:mp4|mov|mkv|avi|wmv|flv|webm|m4v|mts|m2ts|mxf|ts)$/i;
  function kind(path) {
    if (typeof path !== 'string' || /(?:^|\/)(?:\.{0,2}|\.preview)(?:\/|$)|[:\\\0]/.test(path)) return '';
    if (video.test(path)) return 'video';
    if (/\.(?:png|jpe?g|webp|bmp|gif|avif)$/i.test(path)) return 'image';
    if (/\.(?:wav|mp3|aac|flac|m4a|aiff?|ogg|opus)$/i.test(path)) return 'audio';
    return '';
  }
  const url = (project, path) => '/api/media/file?' + new URLSearchParams({ project, path });
  const folder = (project, job) => `<button type="button" class="btn sm" data-lpm="folder" data-project="${esc(project)}" data-job="${esc(job)}">打开所在文件夹</button>`;
  const noAI = j => pc()?.executors?.some(e => e.loggedIn !== false && e.installed !== false) === false || /登录过期|未通过检测|没有可用的 AI/.test(j.error);

  // 旧详情只有开跑确认带原片。补读已落盘的本机模板结果，独立失败不影响原来的任务、恢复和批准。
  async function detail(d, last) {
    if (!local(d)) return d;
    const recipe = d.recipe || d.start?.recipe;
    // 不为每次进度轮询读取任务记录。没有结果的存档可能还在落盘，只缓存有回执或确认没用模板的单。
    const hasResult = d.outputList || d.outputs !== undefined || d.status === 'failed' && /模板「/.test(d.log);
    if (!hasResult || recipe && d.recipeRun) return recipe ? { ...d, recipe } : d;
    if (last?.id === d.id && last.project === d.project && last.node === d.node && (last.recipeRun || last.recipe === null) && last.upd === d.upd)
      return { ...d, recipe: recipe || last.recipe, recipeRun: d.recipeRun || last.recipeRun };
    try {
      const r = await api('/api/media/job?' + new URLSearchParams({ project: d.project, job: d.id }), { timeout: 3000 });
      if (r?.id === d.id && r.project === d.project) return { ...d, recipe: recipe || r.recipe || null, recipeRun: d.recipeRun || r.recipeRun };
    } catch { /* 旧程序或还没落盘，下一轮再读 */ }
    return recipe ? { ...d, recipe } : d;
  }

  function receipt(j) {
    const r = j.recipeRun, start = j.start?.recipe;
    if (j.concat?.message) {
      const { message, relays = [], rejoin, needsLogin } = j.concat;
      const links = relays.map(x => `<button class="btn sm" data-lp-job="${esc(x.id)}">看镜头 ${esc(x.num)} 的接力单</button>`);
      if (rejoin) links.push(`<button class="btn sm" data-lp-job="${esc(rejoin)}">查看重拼单</button>`);
      if (needsLogin) links.push('<button class="btn sm" data-lp-nav="claude">去登录 AI 账号</button>',
        `<button class="btn sm" data-act="fl-retry" data-id="${esc(j.id)}">重跑</button>`);
      const issues = (r?.issues || []).map(x => {
        const n = j.waitFor?.indexOf(x.job) ?? -1;
        return `<li>${n >= 0 ? '镜头 ' + (n + 1) + ' ' : ''}${x.file ? '「' + esc(x.file) + '」' : ''}${esc(x.reason)}</li>`;
      });
      return `<div class="lp-gap lp-video-note"><strong>${esc(message)}</strong>${links.length ? '<p>' + links.join(' ') + '</p>' : ''}
        ${issues.length ? '<details><summary>查看这次没拼上的原因</summary><ul>' + issues.join('') + '</ul></details>' : ''}</div>`;
    }
    const needs = r?.handoff || start?.extra || j.recipe?.extra;
    const account = needs && noAI(j) ? '<p>没有可用的 AI 账号，请先添加账号再试。 <button class="btn sm" data-lp-nav="claude">去加账号</button></p>' : '';
    if (!r && !account && !start) return '';
    const source = start ? [start.files?.join('、'), start.subtitle, start.extra && '额外要求为「' + start.extra + '」']
      .filter(Boolean).map(x => `<p>${esc(x)}</p>`).join('') : '';
    // 节点自己挑片的拼接（只说了「拼起来」）没有文件清单可核对：写明会怎么挑（N2 ⑦ 走查）
    // 补了要求的模板单本来就是「配方看好素材 → AI 照要求做」，不是配方失败（N2 ⑦ 走查）；拼接缺片的部分拼接带 issues，仍按没做成说
    const asked = r?.handoff && (start?.extra || j.recipe?.extra || j.recipe?.asked) && !r.issues?.length;
    const text = r ? (asked ? '你补了要求：模板先看好素材，再交给 AI 照你的要求做' : r.handoff ? '固定配方没做成，已交给 AI 接着做' : '固定配方直接做好，没用 AI')
      : start?.latest ? '会把这个文件夹里的镜头按顺序拼起来：做过处理的镜头用最新的一版，其余用原片'
      : start?.useInputs && !start.files?.length ? '会把上一步的成品按顺序拼起来' : start ? '请核对要处理的文件' : '';
    const notes = Array.isArray(r?.notes) ? r.notes.map(x => `<p>${esc(x)}</p>`).join('') : '';
    return `<div class="lp-gap lp-video-note"><strong>${text}</strong>${source}${notes}${account}</div>`;
  }
  function gallery(project, items, before = []) {
    if (!items.length) return '';
    return `<div class="lp-media-grid" data-originals="${esc(JSON.stringify(before))}">${items.map(({ path, size, job }, i) => {
      const type = kind(path), label = { image: '查看图片', video: '播放视频', audio: '播放声音' }[type];
      const cmp = type === 'video' && before.length ? ' · 前后对比' : '';
      const bytes = Number.isFinite(size) ? LPUX.byteText(size) : '';
      return `<button type="button" class="lp-media-card" data-lpm="view" data-project="${esc(project)}" data-path="${esc(path)}" data-index="${i}" data-job="${esc(job || '')}" title="${esc(path)}" aria-label="${label} ${esc(path)}${cmp}">
        <span class="lp-media-thumb">${type === 'audio' ? '♫' : '<img alt="" hidden>'}${type === 'video' ? '<i aria-hidden="true">▶</i>' : ''}</span>
        <span class="lp-media-name">${esc(name(path))}</span><small>${label}${cmp}${bytes ? ' · ' + esc(bytes) : ''}</small></button>`;
    }).join('')}</div>`;
  }

  const shots = [['concat', '把这个文件夹的镜头拼起来'], ['subtitle', '给这个视频加字幕']];
  const portrait = ['resize', '改成竖屏 9:16'];
  const nextByTemplate = { denoise: shots, resize: shots, concat: [['subtitle', '给成片加字幕'], portrait], subtitle: [portrait] };
  function nextSteps(j, items) {
    if (!['done', 'applied'].includes(j.status) || j.reverted || j.reverting || j.outputs === 0) return '';
    // 旧部分片仍可预览；只有被选为成品的那一版才拿去加字幕或改尺寸。
    if (j.recipeRun?.issues?.length && j.concat?.accepted !== j.id) return '';
    const steps = nextByTemplate[j.recipe?.id || j.recipeRun?.id || j.start?.recipe?.id];
    if (!Array.isArray(steps)) return '';
    // 单段模板预选列表里第一段有内容的视频。封面、声音和预览都不算。
    const film = items.find(f => kind(f.path) === 'video' && f.size !== 0);
    if (!film) return '';
    return `<div class="lp-video-chips lp-video-next" role="group" aria-label="接着做"><span>接着做</span>${steps.map(([to, label]) =>
      `<button type="button" class="lp-egb" data-lpt="video-next" data-v="${to}" data-job="${esc(j.id)}" data-path="${esc(film.path)}" aria-haspopup="dialog">${label}</button>`).join('')}</div>`;
  }

  function job(j, list) {
    if (!local(j) || j.outputsDropped) return;
    const base = '输出/' + j.id + '/';
    const before = (j.recipe?.files || []).map(f => j.subdir ? j.subdir + '/' + f : f).filter(f => kind(f) === 'video');
    const items = [], other = [];
    for (const f of list) {
      if (f.path.split('/').includes('.preview')) continue;
      if (!kind(f.path)) { other.push(f); continue; }
      // outputList 是相对本单输出目录的路径，也认直接给的项目相对路径。
      const path = Array.isArray(j.outputs) || f.path.startsWith(base) ? f.path : base + f.path;
      items.push({ path, size: f.size, job: j.id });
    }
    return { other, html: gallery(j.project, items, before), folder: list.length ? folder(j.project, j.id) : '', next: nextSteps(j, items) };
  }

  // Code 的本机会话用工作目录，节点会话用登记编号。只将匹配目录后的相对路径传给服务。
  function codeProject(s) {
    const all = pc()?.projects || [];
    if (s.project) {
      if (all.some(p => p.id === s.project)) return { project: s.project, prefix: s.subdir ? s.subdir + '/' : '' };
      return;
    }
    const clean = x => x.replace(/\\/g, '/').replace(/\/+$/, '');
    const cwd = clean(s.cwd || '');
    const norm = x => /^(?:[a-z]:|\/\/)/i.test(x) ? x.toLowerCase() : x;
    const matches = all.filter(p => p.path && (norm(cwd) + '/').startsWith(norm(clean(p.path)) + '/'));
    const p = matches.sort((a, b) => b.path.length - a.path.length)[0];
    if (p) return { project: p.id, prefix: (cwd + '/').slice(clean(p.path).length + 1) };
  }
  function code(s, turn) {
    if (s.dirMissing || s.node && s.node !== 'local-pc' || s.env && !['local', 'node:local-pc'].includes(s.env)) return '';
    const paths = new Map(), deleted = new Set();
    function take(f, change = false) {
      const path = typeof f === 'string' ? f : f?.path;
      if (!kind(path)) return;
      if (f?.private || f?.st === 'D') { deleted.add(path); paths.delete(path); return; }
      if (change && /\.ts$/i.test(path) && !path.startsWith('输出/')) return; // 普通源文件
      if (!deleted.has(path) && !paths.has(path)) paths.set(path, f.size);
    }
    for (const f of turn.outputList || (Array.isArray(turn.outputs) ? turn.outputs : [])) take(f);
    for (const f of turn.changedFiles || []) take(f, true);
    for (const step of turn.steps || []) if (['create', 'edit'].includes(step.kind) && step.status !== 'failed') {
      take(step.file, true);
      for (const path of step.images || []) take(path);
    }
    if (!paths.size) return '';
    const match = codeProject(s);
    if (!match) return s.cwd && !s.node ? '<p class="lp-gap"><button type="button" class="btn sm" data-cm="add-media">添加当前文件夹并预览成品</button></p>' : '';
    const items = [], folders = new Set();
    for (const [file, size] of paths) {
      const path = match.prefix + file, job = /^输出\/([\w-]+)\//.exec(path)?.[1];
      if (job) folders.add(job);
      items.push({ path, size, job });
    }
    return gallery(match.project, items) + [...folders].map(id => folder(match.project, id)).join('');
  }

  // 手机只把解密后的临时地址交给浏览器，切换或关闭时一并中止取片、释放地址。
  function source(el, src, type, thumbnail = false) {
    if (!window.LoopPhone) { el.src = src; return; }
    const ctl = el.phoneMedia = new AbortController();
    const fail = () => { if (!ctl.signal.aborted) el.onerror?.(); };
    window.LoopPhone.mediaURL(src, type, { element: el, signal: ctl.signal, fail, thumbnail })
      .then(url => { if (!ctl.signal.aborted) el.src = url; }, fail);
  }
  // 浏览器本地取帧，不启动外部程序。停止下载并释放解码器，避免大文件一直占着内存。
  function frame(src, type) {
    return new Promise(resolve => {
      const isVideo = type === 'video', el = document.createElement(isVideo ? 'video' : 'img');
      const timer = setTimeout(() => finish(''), 12000);
      function finish(value) {
        clearTimeout(timer);
        el.phoneMedia?.abort();
        el.onerror = el.onload = el.onloadedmetadata = el.onloadeddata = el.onseeked = null;
        el.removeAttribute('src');
        if (isVideo) el.load();
        resolve(value);
      }
      function draw() {
        if (el.seeking) return;
        const w = isVideo ? el.videoWidth : el.naturalWidth, h = isVideo ? el.videoHeight : el.naturalHeight;
        if (!w || !h) return finish('');
        const canvas = document.createElement('canvas'), scale = Math.min(1, 360 / w, 216 / h);
        canvas.width = Math.max(1, Math.round(w * scale));
        canvas.height = Math.max(1, Math.round(h * scale));
        try {
          canvas.getContext('2d').drawImage(el, 0, 0, canvas.width, canvas.height);
          finish(canvas.toDataURL(isVideo ? 'image/jpeg' : 'image/webp', 0.82));
        } catch { finish(''); }
      }
      el.onerror = () => finish('');
      if (isVideo) {
        el.muted = el.playsInline = true; el.preload = 'auto';
        el.onloadedmetadata = () => {
          if (!el.phoneMedia && Number.isFinite(el.duration) && el.duration > 0) el.currentTime = Math.min(1, el.duration / 4);
        };
        el.onseeked = el.onloadeddata = draw;
      } else el.onload = draw;
      source(el, src, type, true);
    });
  }
  const thumbs = new Map();
  async function thumbnail(project, path) {
    const src = url(project, path);
    const head = await (window.LoopPhone ? window.LoopPhone.fetch : fetch)(src, { method: 'HEAD', signal: AbortSignal.timeout(8000) });
    if (!head.ok) return '';
    // 服务端标记随真实路径、文件、大小和修改时间变动。即使同名覆盖也不会沿用旧帧。
    const tag = head.headers.get('etag');
    if (!tag) return frame(src, kind(path));
    const key = src + '\n' + tag;
    let result = thumbs.get(key);
    if (result) thumbs.delete(key);
    else result = frame(src, kind(path));
    thumbs.set(key, result);
    if (thumbs.size > 64) thumbs.delete(thumbs.keys().next().value);
    return result;
  }
  // 上次显示过的缩略图按项目 + 路径记住：Code 输出时整块重画会换掉卡片，新卡片先同步画上旧图（不闪成空白），再照常在后台按修改标记核对
  const shown = new Map();
  const shownKey = b => b.dataset.project + '\n' + b.dataset.path;
  function paint(b, u, was) {
    const im = b.querySelector('img');
    if (u) {
      if (im.src !== u) im.src = u;
      im.hidden = false;
      if (was === '') b.querySelector('.lp-media-thumb').classList.remove('lp-media-missing');
    } else b.querySelector('.lp-media-thumb').classList.add('lp-media-missing');
  }
  const queue = [];
  let busy = 0;
  function drain() {
    while (busy < 3 && queue.length) {
      const b = queue.shift();
      if (!b.isConnected) continue;
      busy++;
      thumbnail(b.dataset.project, b.dataset.path).catch(() => '').then(u => {
        const key = shownKey(b), was = shown.get(key);
        shown.delete(key); shown.set(key, u);
        if (shown.size > 64) shown.delete(shown.keys().next().value);
        if (b.isConnected) paint(b, u, was);
      }).finally(() => { busy--; drain(); });
    }
  }
  const watching = new Set();
  function unwatch(b) { visible.unobserve(b); watching.delete(b); }
  const visible = typeof IntersectionObserver === 'function' && new IntersectionObserver(entries => {
    for (const { target, isIntersecting } of entries) {
      if (!watching.has(target)) continue;
      if (!target.isConnected || isIntersecting) unwatch(target);
      if (target.isConnected && isIntersecting) queue.push(target);
    }
    drain();
  }, { rootMargin: '200px' });
  function mount(root) {
    // 任务轮询和 Code 长会话都会换掉旧卡片，不要一直观察已经离开页面的缩略图。
    for (const b of watching) if (!b.isConnected) unwatch(b);
    root?.querySelectorAll('.lp-media-card:not([data-bound])').forEach(b => {
      b.dataset.bound = '1';
      if (!b.querySelector('img')) return;
      if (shown.has(shownKey(b))) paint(b, shown.get(shownKey(b)));
      if (visible) { watching.add(b); visible.observe(b); } else queue.push(b);
    });
    drain();
  }

  async function desktop(body, status) {
    try { await api('/api/media/open', { method: 'POST', body, timeout: 10000 }); }
    catch (e) {
      if (status?.isConnected) status.textContent = friendlyErr(e);
      else toast(friendlyErr(e), 'err');
    }
  }
  function view({ project, path, job, index }, originals) {
    const d = document.createElement('dialog'), type = kind(path);
    const compare = type === 'video' && originals.length;
    d.className = 'lp-video-dialog lp-viewer';
    d.setAttribute('aria-label', '查看成品');
    const btn = (k, label) => `<button type="button" class="btn sm" data-view="${k}">${label}</button>`;
    const html = `<header><h2></h2><div class="lp-view-acts">${type !== 'audio' ? `<button type="button" class="btn sm" data-view="wide" aria-pressed="false">展宽</button>` : ''}${btn('close', '关闭')}</div></header>
      ${compare ? `<div class="lp-view-switch" role="group" aria-label="前后对比">${btn('before', '原片')}${btn('after', '成品')}${originals.length > 1
        ? `<select aria-label="选择对比的原片">${originals.map((f, i) => `<option value="${i}">${esc(f)}</option>`).join('')}</select>` : ''}</div>` : ''}
      <div class="lp-view-stage"></div><footer><div role="status"></div><div>${btn('system', type === 'image' ? '用电脑上的看图工具打开' : '用电脑上的播放器打开')}</div></footer>`;
    d.innerHTML = html; // guard:ok 只在打开预览时创建一份，不随任务轮询重画
    document.body.append(d);
    const $ = s => d.querySelector(s), stage = $('.lp-view-stage'), info = $('[role="status"]'), pick = $('select');
    let active, current, pending, token = 0, time = 0, play = true, wide = false;
    if (pick) pick.value = originals[index] ? String(index) : '0';
    function stop() {
      pending?.abort(); pending = null;
      if (!active) return;
      active.phoneMedia?.abort();
      active.onerror = active.onloadedmetadata = null;
      if (active.pause) {
        if (active.readyState) { time = active.currentTime; play = !active.paused; }
        active.pause();
      }
      active.removeAttribute('src'); active.load?.();
      active = null;
    }
    function switchTo(before) {
      const turn = ++token;
      stop();
      current = before ? originals[Number(pick?.value || 0)] : path;
      $('h2').textContent = name(current);
      if (compare) {
        $('[data-view="before"]').setAttribute('aria-pressed', String(before));
        $('[data-view="after"]').setAttribute('aria-pressed', String(!before));
      }
      function show(file, preview = false) {
        const el = document.createElement(type === 'image' ? 'img' : type);
        active = el;
        info.textContent = preview ? '正在看低清预览，原文件没有改动。' : '';
        if (type === 'image') el.alt = name(current);
        else {
          el.controls = el.playsInline = true; el.autoplay = play;
          el.onloadedmetadata = () => {
            if (type === 'video' && !el.videoWidth) return el.onerror();
            if (time > 0 && Number.isFinite(el.duration)) el.currentTime = Math.min(time, Math.max(0, el.duration - 0.05));
          };
        }
        el.onerror = async () => {
          if (turn !== token || active !== el) return;
          stop(); stage.replaceChildren();
          const reason = type === 'image' ? '这里打不开这张图片。' : window.LoopPhone ? '手机暂时播不了，请检查网络或到电脑上看。' : '窗口里播不了这个格式。';
          info.textContent = reason;
          if (preview || !job || type !== 'video') return;
          info.textContent += '正在尝试生成低清预览…';
          pending = new AbortController();
          let why = '';
          const r = await api('/api/media/preview', { method: 'POST', body: { project, path: current, job }, signal: pending.signal })
            .catch(e => { why = friendlyErr(e); return null; });
          if (turn !== token || !d.open) return;
          pending = null;
          if (r?.path?.startsWith('输出/' + job + '/.preview/')) show(r.path, true);
          // 说清预览也没做出来、为什么，并指向还能用的办法
          else info.textContent = reason + '低清预览也没生成出来' + (why ? '：' + String(why).replace(/[。.]+$/, '') : '') + '。'
            + (window.LoopPhone ? '' : '可以点下面的「用电脑上的播放器打开」。');
        };
        stage.replaceChildren(el);
        source(el, url(project, file), type);
      }
      show(current);
    }
    if (pick) pick.onchange = () => switchTo(true);
    d.onclick = e => {
      const k = e.target.closest('[data-view]')?.dataset.view;
      if (k === 'close') d.close();
      if (k === 'wide') {
        wide = !wide;
        d.classList.toggle('lp-viewer-wide', wide);
        const wb = $('[data-view="wide"]');
        if (wb) { wb.textContent = wide ? '收回' : '展宽'; wb.setAttribute('aria-pressed', String(wide)); }
      }
      if (k === 'system') return desktop({ project, path: current }, info);
      if (k === 'before' || k === 'after') switchTo(k === 'before');
    };
    d.onclose = () => { token++; stop(); d.remove(); };
    d.showModal();
    switchTo(false);
  }
  document.addEventListener('click', e => {
    const b = e.target.closest?.('[data-lpm]'); if (!b) return;
    const { lpm, project, job } = b.dataset;
    if (lpm === 'folder') return desktop({ project, job });
    if (lpm === 'view') view(b.dataset, JSON.parse(b.closest('.lp-media-grid').dataset.originals));
  });
  window.LPMedia = { detail, receipt, job, code, mount };
})();
