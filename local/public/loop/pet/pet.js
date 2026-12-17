'use strict';
// 回环萌宠浮窗（验收 docs/acceptance/loop-pet-1.md P1 第 4、5 项）。默认关，只在电脑上的回环窗口里出现（手机页不带这个脚本）。
// 浮窗层整层不接鼠标，只有萌宠本身能点：拖动挪位置、贴左右边藏一半、悬停招手、点一下摸头、双击换角色、右键打开设置。
// window.petBridge：open / close / toggle / setModel / setState / say / sync / state —— 跟着正在看的单子或 Code 会话换角色和状态。
// 状态机、动作包格式、联动规则都在 pet-core.js（纯逻辑，有单测）；解 zip 在 pet-zip.js；这里只管画和交互。
(function () {
  if (typeof window === 'undefined' || !window.LoopPetCore) return;
  const C = window.LoopPetCore, Z = window.LoopPetZip;
  const KEY = 'lp.pet';
  const SCALES = [0.75, 1, 1.25, 1.5];
  const BASE_SIZE = 96;
  const HOLD_MS = 15000; // petBridge.setState 手动模拟后，这么久不被联动盖掉
  const NAME = { idle: '待机', running: '在跑', waiting: '等你', review: '检查', failed: '出错', wave: '招手', jump: '开心', sleep: '睡觉' };
  const MODEL_NAME = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini', generic: '通用' };
  const MARK = { waiting: '?', review: '…', failed: '!', sleep: 'z' };
  const LINES = {
    idle: ['我在这儿', '有事叫我'], running: ['正在干活…', '别急，快好了'], waiting: ['有事等你处理', '要你点一下'],
    review: ['我在检查', '看看哪里不对'], failed: ['出错了，去看看？', '哎呀，没成'], jump: ['嘿嘿', '开心！'], wave: ['你好呀', '嗨'], sleep: ['Zzz…'],
  };
  const reduce = () => Boolean(window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches);
  const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), Math.max(lo, hi));
  const pick = (a) => a[Math.floor(Math.random() * a.length)];
  function mk(tag, attrs = {}, text) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) if (v !== false && v != null) el.setAttribute(k, v === true ? '' : String(v));
    if (text != null) el.textContent = text;
    return el;
  }

  // ---------------------------------------------------------------- 偏好（只记在这台电脑的这个窗口里）
  function loadPrefs() {
    let p = {};
    try { p = JSON.parse(localStorage.getItem(KEY) || '{}') || {}; } catch { p = {}; } // 无痕模式 / 读不了：用默认
    return {
      on: p.on === true, follow: p.follow !== false, model: C.MODELS.includes(p.model) ? p.model : 'claude',
      packFor: p.packFor && typeof p.packFor === 'object' ? p.packFor : {}, scale: SCALES.includes(p.scale) ? p.scale : 1,
      bubble: p.bubble !== false, dock: p.dock !== false,
      x: Number.isFinite(p.x) ? p.x : null, y: Number.isFinite(p.y) ? p.y : null, side: p.side === 'left' || p.side === 'right' ? p.side : '',
    };
  }
  const P = loadPrefs();
  function save() { try { localStorage.setItem(KEY, JSON.stringify(P)); } catch { /* 存不了：只在这次打开有效 */ } }

  // 每个角色的默认内置包先按固定格式拼出来（只有待机图）：服务还没回话时萌宠也有样子
  const builtinGuess = C.MODELS.map((m) => {
    const [id, f] = C.DEFAULT_PACK[m];
    return { id, name: MODEL_NAME[m], model: m, engine: 'actionpack', actions: { idle: [f] }, builtin: true, urls: { [f]: `loop/pet/packs/${id}/${f}` } };
  });
  const W = {
    ready: false, el: null, body: null, img: null, mark: null, bubble: null, fx: null, machine: null,
    packs: { builtin: builtinGuess, packs: [] }, model: P.model, override: 0, timer: 0, bubbleT: 0, clickT: 0,
    lastWave: 0, frame: 0, noClick: false, drawer: null, linker: C.createLinker(), cssDone: false,
  };

  const ref = C.packRef;
  const allPacks = () => [...W.packs.builtin, ...W.packs.packs];
  // 右键抽屉里选的那套存在 localStorage 的 packFor[角色]；没选过用这个角色的默认内置包
  const packOf = (model) => C.pickPack(W.packs.builtin, W.packs.packs, model, P.packFor[model]);
  async function loadPacks() {
    try {
      const r = await api('/api/pet/packs');
      if (r && Array.isArray(r.builtin) && Array.isArray(r.packs)) W.packs = { builtin: r.builtin.length ? r.builtin : builtinGuess, packs: r.packs };
    } catch (e) { if (W.el) toast('萌宠动作包没读到：' + e.message, 'warn'); }
    preload();
    if (W.machine) paint(W.machine.state);
  }
  function preload() {
    const p = packOf(W.model);
    if (p) for (const u of Object.values(p.urls || {})) { const i = new Image(); i.src = u; }
  }

  // ---------------------------------------------------------------- 画
  function paint(state) {
    if (!W.body) return;
    const pack = packOf(W.model);
    const act = pack && C.resolveAction(pack.actions, state);
    const files = act ? act.files : [];
    const f = files.length ? files[W.frame++ % files.length] : null;
    const src = f && pack.urls && pack.urls[f];
    if (src && W.img.getAttribute('src') !== src) {
      W.img.src = src;
      W.img.classList.remove('swap'); void W.img.offsetWidth; W.img.classList.add('swap');
    }
    W.body.dataset.state = state;
    W.mark.textContent = MARK[state] || '';
    W.body.setAttribute('aria-label', `回环萌宠「${pack ? pack.name : ''}」：${NAME[state] || state}。回车摸摸头，Shift+F10 打开设置`);
    W.body.title = `${pack ? pack.name : '萌宠'} · ${NAME[state] || state}\n双击换角色，右键设置`;
  }
  const sizePx = () => Math.round(BASE_SIZE * P.scale);
  function place() {
    if (!W.body) return;
    const s = sizePx(), vw = window.innerWidth, vh = window.innerHeight;
    W.body.style.setProperty('--pt-size', s + 'px');
    // 默认位置在右侧、输入框上方（-84 在 900×700 时正好盖住发送 / 语音按钮）
    const y = clamp(P.y == null ? vh - s - 200 : P.y, 8, vh - s - 8);
    const docked = P.dock && P.side;
    const x = docked ? (P.side === 'left' ? 0 : vw - s) : clamp(P.x == null ? vw - s - 28 : P.x, 0, vw - s);
    W.body.style.left = x + 'px'; W.body.style.top = y + 'px';
    if (docked) W.body.dataset.dock = P.side; else delete W.body.dataset.dock;
    W.body.classList.toggle('side-r', x + s > vw - 150);
    W.body.classList.toggle('side-l', x < 110);
    W.body.classList.toggle('low', y < 90);
  }
  function say(text, ms = 3200) {
    if (!W.bubble || !P.bubble || !text) return;
    W.bubble.textContent = String(text).slice(0, 80);
    W.bubble.hidden = false;
    clearTimeout(W.bubbleT);
    W.bubbleT = setTimeout(() => { if (W.bubble) W.bubble.hidden = true; }, ms);
  }
  function lineFor(state) {
    const pack = packOf(W.model), own = pack && pack.dialogues && pack.dialogues[state];
    return pick(own && own.length ? own : LINES[state] || LINES.idle);
  }
  function burst() {
    if (reduce() || !W.fx) return;
    for (let i = 0; i < 8; i++) {
      const a = (Math.PI * 2 * i) / 8 + Math.random() * 0.4, r = 34 + Math.random() * 18;
      const dot = mk('i');
      dot.style.setProperty('--dx', Math.round(Math.cos(a) * r) + 'px');
      dot.style.setProperty('--dy', Math.round(Math.sin(a) * r - 10) + 'px');
      W.fx.append(dot);
      setTimeout(() => dot.remove(), 800);
    }
  }
  function pat() {
    if (!W.machine) return;
    const base = W.machine.base;
    W.machine.pulse('jump');
    burst();
    say(lineFor(base === 'idle' ? 'jump' : base));
  }

  // ---------------------------------------------------------------- 角色和联动
  function setModel(m, manual) {
    if (!C.MODELS.includes(m)) throw new Error('角色只能是 ' + C.MODELS.join(' / '));
    if (manual) { P.model = m; P.follow = false; save(); }
    if (W.model === m && !manual) return; // 手动选（含抽屉里同角色换另一套）一律重画
    W.model = m; W.frame = 0;
    preload();
    if (W.machine) paint(W.machine.state);
  }
  function nextModel() {
    const i = C.MODELS.indexOf(W.model);
    const wasFollow = P.follow;
    setModel(C.MODELS[(i + 1) % C.MODELS.length], true);
    if (W.machine) W.machine.activity();
    const p = packOf(W.model);
    say('换成' + (p ? p.name : MODEL_NAME[W.model]) + (wasFollow ? '；不再跟着任务换，右键可以改回' : ''));
    if (W.drawer) openDrawer();
  }
  // 从回环现有的全局状态里取：LPT（正开着的单 / Code）、FL.st.jobs、FW.s.needs、lpCode.dockState()
  function gather() {
    const lpt = window.LPT || {};
    let code = null;
    if (lpt.mode === 'code' && window.lpCode && typeof window.lpCode.dockState === 'function') {
      try { const d = window.lpCode.dockState(); if (d && d.sess) code = { ...d.sess, running: Boolean(d.running || d.sess.running) }; } catch { code = null; } // Code 页还没画好：当没开会话
    }
    const jobs = typeof FL === 'object' && FL && FL.st && Array.isArray(FL.st.jobs) ? FL.st.jobs : [];
    const needs = typeof FW === 'object' && FW && FW.s && Array.isArray(FW.s.needs) ? FW.s.needs : [];
    return { mode: lpt.mode || '', job: lpt.job || '', jobs, needs, code };
  }
  function sync() {
    if (!W.machine) return null;
    const r = W.linker(gather());
    if (P.follow) setModel(r.model || P.model, false);
    if (Date.now() < W.override) return r;
    W.machine.set(r.state);
    for (const ev of r.events) { W.machine.pulse(ev.pulse); say(ev.say); }
    return r;
  }

  // ---------------------------------------------------------------- 浮窗
  function css() {
    if (W.cssDone || document.querySelector('link[data-pet-css]')) { W.cssDone = true; return; }
    document.head.append(mk('link', { rel: 'stylesheet', href: 'loop/pet/pet.css', 'data-pet-css': '1' }));
    W.cssDone = true;
  }
  function mount() {
    if (W.el) return;
    css();
    const el = mk('div', { id: 'lp-pet' });
    const body = mk('div', { class: 'pt-body', role: 'button', tabindex: '0', 'aria-haspopup': 'dialog' });
    const fig = mk('div', { class: 'pt-fig' });
    const img = mk('img', { class: 'pt-img', alt: '', draggable: 'false' });
    fig.append(img);
    const mark = mk('span', { class: 'pt-mark', 'aria-hidden': 'true' });
    const fx = mk('div', { class: 'pt-fx', 'aria-hidden': 'true' });
    const bubble = mk('div', { class: 'pt-bubble', role: 'status', 'aria-live': 'polite', hidden: true });
    body.append(fig, mark, fx, bubble);
    el.append(body);
    document.body.append(el);
    Object.assign(W, { el, body, img, mark, fx, bubble, frame: 0 });
    W.machine = C.createMachine({ onChange: paint });
    place();
    bindBody(body);
    paint(W.machine.state);
    W.timer = setInterval(() => { if (!document.hidden) sync(); }, 1000);
    sync();
    window.addEventListener('resize', place);
  }
  function unmount() {
    closeDrawer();
    clearInterval(W.timer); clearTimeout(W.bubbleT); clearTimeout(W.clickT);
    if (W.machine) W.machine.dispose();
    if (W.el) W.el.remove();
    Object.assign(W, { el: null, body: null, img: null, mark: null, bubble: null, fx: null, machine: null, timer: 0 });
    window.removeEventListener('resize', place);
  }
  function bindBody(b) {
    let drag = null;
    b.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      drag = { id: e.pointerId, sx: e.clientX, sy: e.clientY, ox: parseFloat(b.style.left) || 0, oy: parseFloat(b.style.top) || 0, moved: false };
      b.setPointerCapture(e.pointerId);
    });
    b.addEventListener('pointermove', (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      const dx = e.clientX - drag.sx, dy = e.clientY - drag.sy;
      if (!drag.moved && Math.hypot(dx, dy) < 5) return;
      if (!drag.moved) { drag.moved = true; b.classList.add('dragging'); delete b.dataset.dock; closeDrawer(); }
      const s = sizePx();
      b.style.left = clamp(drag.ox + dx, -s / 2, window.innerWidth - s / 2) + 'px';
      b.style.top = clamp(drag.oy + dy, 0, window.innerHeight - s) + 'px';
    });
    const end = (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      const d = drag;
      drag = null;
      b.classList.remove('dragging');
      if (!d.moved) return;
      W.noClick = true; setTimeout(() => { W.noClick = false; }, 0); // 拖完松手不算点
      const s = sizePx(), x = parseFloat(b.style.left), y = parseFloat(b.style.top);
      P.side = P.dock && x < 32 ? 'left' : P.dock && x > window.innerWidth - s - 32 ? 'right' : '';
      P.x = clamp(x, 0, window.innerWidth - s); P.y = y;
      save(); place();
      if (W.machine) W.machine.activity();
    };
    b.addEventListener('pointerup', end);
    b.addEventListener('pointercancel', end);
    b.addEventListener('pointerenter', (e) => {
      if (e.pointerType === 'touch' || !W.machine || drag) return;
      const t = Date.now();
      if (t - W.lastWave >= 5000) { W.lastWave = t; W.machine.pulse('wave'); } else W.machine.activity();
    });
    // 单击等一下再算：双击（换角色）时不先摸头
    b.addEventListener('click', () => { if (W.noClick) return; clearTimeout(W.clickT); W.clickT = setTimeout(pat, 230); });
    b.addEventListener('dblclick', (e) => { e.preventDefault(); clearTimeout(W.clickT); nextModel(); });
    b.addEventListener('contextmenu', (e) => { e.preventDefault(); openDrawer(); });
    b.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pat(); } else if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) { e.preventDefault(); openDrawer(); } else if (e.key === 'Escape') closeDrawer();
    });
  }

  // ---------------------------------------------------------------- 右键设置
  function onOutside(e) { if (W.drawer && !W.drawer.contains(e.target) && !(W.body && W.body.contains(e.target))) closeDrawer(); }
  function onDrawerKey(e) { if (e.key === 'Escape' && W.drawer) { e.stopPropagation(); closeDrawer(); if (W.body) W.body.focus(); } }
  function closeDrawer() {
    if (!W.drawer) return;
    W.drawer.remove(); W.drawer = null;
    document.removeEventListener('pointerdown', onOutside, true);
    document.removeEventListener('keydown', onDrawerKey, true);
  }
  function check(label, on, fn) {
    const l = mk('label', { class: 'pt-check' }), i = mk('input', { type: 'checkbox' });
    i.checked = on; i.addEventListener('change', () => fn(i.checked));
    l.append(i, document.createTextNode(label));
    return l;
  }
  function seg(label, items, isOn, fn) {
    const box = mk('div', { class: 'pt-seg', role: 'group', 'aria-label': label });
    const btns = items.map(([val, text]) => {
      const b = mk('button', { type: 'button', 'aria-pressed': String(isOn(val)) }, text);
      b.addEventListener('click', () => { fn(val); items.forEach(([v], i) => btns[i].setAttribute('aria-pressed', String(isOn(v)))); });
      return b;
    });
    box.append(...btns);
    return box;
  }
  function openDrawer() {
    if (!W.body) return;
    closeDrawer();
    const d = mk('div', { class: 'pt-drawer', role: 'dialog', 'aria-label': '萌宠设置' });
    const head = mk('div', { class: 'pt-head' });
    const x = mk('button', { type: 'button', class: 'pt-x', 'aria-label': '关闭设置' }, '×');
    x.addEventListener('click', () => { closeDrawer(); W.body && W.body.focus(); });
    head.append(mk('h3', {}, '萌宠'), x);
    d.append(head);

    const cur = packOf(W.model);
    const s1 = mk('section');
    s1.append(mk('span', { class: 'pt-lab', id: 'pt-role-l' }, '角色'));
    const sel = mk('select', { 'aria-labelledby': 'pt-role-l' });
    for (const m of C.MODELS) {
      const g = mk('optgroup', { label: MODEL_NAME[m] });
      for (const p of allPacks().filter((q) => q.model === m)) {
        const o = mk('option', { value: ref(p) }, p.name + (p.builtin ? '' : '（导入）'));
        if (ref(p) === ref(cur)) o.selected = true;
        g.append(o);
      }
      if (g.children.length) sel.append(g);
    }
    sel.addEventListener('change', () => {
      const p = allPacks().find((q) => ref(q) === sel.value);
      if (!p) return;
      P.packFor[p.model] = ref(p); setModel(p.model, true);
      openDrawer();
    });
    s1.append(sel, check('跟着正在看的任务换角色', P.follow, (on) => { P.follow = on; if (!on) P.model = W.model; save(); sync(); }));
    if (cur && !cur.builtin) {
      const rm = mk('button', { type: 'button', class: 'pt-btn danger' }, '删除这个动作包');
      rm.addEventListener('click', () => removePack(cur));
      const row = mk('div', { class: 'pt-row' }); row.append(rm); s1.append(row);
    }
    d.append(s1);

    const s2 = mk('section');
    s2.append(mk('span', { class: 'pt-lab' }, '大小'));
    s2.append(seg('大小', SCALES.map((v) => [v, Math.round(v * 100) + '%']), (v) => P.scale === v, (v) => { P.scale = v; save(); place(); }));
    s2.append(check('显示说话气泡', P.bubble, (on) => { P.bubble = on; save(); if (!on && W.bubble) W.bubble.hidden = true; }));
    s2.append(check('拖到左右边上时藏起一半', P.dock, (on) => { P.dock = on; if (!on) P.side = ''; save(); place(); }));
    d.append(s2);

    const s3 = mk('section');
    s3.append(mk('span', { class: 'pt-lab' }, '动作测试（点哪个看哪个，几秒后回到当前状态）'));
    s3.append(seg('动作测试', C.STATES.map((s) => [s, NAME[s]]), () => false, (s) => { if (W.machine) W.machine.preview(s); }));
    d.append(s3);

    const s4 = mk('section');
    const row = mk('div', { class: 'pt-row' });
    const imp = mk('button', { type: 'button', class: 'pt-btn' }, '导入动作包…');
    imp.addEventListener('click', openImport);
    const off = mk('button', { type: 'button', class: 'pt-btn' }, '关闭萌宠');
    off.addEventListener('click', () => close());
    row.append(imp, off);
    s4.append(row, mk('p', { class: 'pt-note' }, '点一下摸摸头，双击换角色，按住拖动挪位置。'));
    d.append(s4);

    document.body.append(d);
    W.drawer = d;
    const r = W.body.getBoundingClientRect(), dw = d.offsetWidth, dh = d.offsetHeight;
    const left = r.right + 8 + dw <= window.innerWidth - 8 ? r.right + 8 : r.left - 8 - dw;
    d.style.left = clamp(left, 8, window.innerWidth - dw - 8) + 'px';
    d.style.top = clamp(r.top + r.height / 2 - dh / 2, 8, window.innerHeight - dh - 8) + 'px';
    document.addEventListener('pointerdown', onOutside, true);
    document.addEventListener('keydown', onDrawerKey, true);
    sel.focus();
  }
  async function removePack(p) {
    const ok = typeof ask === 'function' ? await ask('删除动作包', { text: `删掉导入的「${p.name}」？删了要重新导入才能用。`, ok: '删除' }) : true;
    if (!ok) return;
    try {
      await api('/api/pet/remove', { method: 'POST', body: { id: p.id } });
      if (P.packFor[p.model] === ref(p)) delete P.packFor[p.model];
      save();
      await loadPacks();
      toast('动作包已删除');
      if (W.drawer) openDrawer();
    } catch (e) { toast('没删掉：' + e.message, 'err'); }
  }

  // ---------------------------------------------------------------- 导入动作包
  function b64(u8) {
    let s = '';
    for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
    return btoa(s);
  }
  function openImport() {
    closeDrawer();
    const st = { images: [], manifest: null, changed: false, base: '' };
    const dlg = mk('dialog', { class: 'pt-imp', 'aria-labelledby': 'pt-imp-t' });
    const form = mk('form', { novalidate: true });
    const h = mk('div', { class: 'pt-imp-h' }); h.append(mk('h2', { id: 'pt-imp-t' }, '导入动作包'));
    const b = mk('div', { class: 'pt-imp-b' });
    b.append(mk('p', { class: 'pt-license' }, '外部动作包请遵守原作者协议：只导入你有权使用的图片；转发或公开之前，先看清原作者的许可。'));
    const input = mk('input', { type: 'file', multiple: true, accept: '.zip,.webp,.png,.gif,.apng,application/zip,image/webp,image/png,image/gif,image/apng', hidden: true, 'aria-hidden': 'true', tabindex: '-1' });
    const drop = mk('div', { class: 'pt-drop', tabindex: '0', role: 'button', 'aria-label': '选择 .zip 动作包或图片' });
    const pickBtn = mk('button', { type: 'button', class: 'pt-b' }, '选择文件…');
    drop.append(mk('span', {}, '把 .zip 动作包或几张图片拖到这里'), pickBtn);
    const hint = mk('p', { class: 'pt-muted' }, `支持 webp / png / gif / apng，一个包最多 ${C.LIMITS.files} 张、20 MB。zip 里有 manifest.json 就照它来；没有就按文件名猜动作（idle、run、wait、happy、sleep、待机、思考……），猜错了可以改。`);
    const grid = mk('div', { class: 'pt-grid', hidden: true });
    const nameL = mk('label', { class: 'pt-field' }, '名称'), nameI = mk('input', { type: 'text', maxlength: '40' });
    nameL.append(nameI);
    const modelL = mk('label', { class: 'pt-field' }, '给哪个角色用'), modelS = mk('select');
    for (const m of C.MODELS) modelS.append(mk('option', { value: m }, MODEL_NAME[m]));
    modelL.append(modelS);
    grid.append(nameL, modelL);
    const list = mk('ul', { class: 'pt-files', 'aria-label': '图片和动作' });
    const skippedP = mk('p', { class: 'pt-muted', hidden: true });
    const repL = mk('label', { class: 'pt-check', hidden: true }), repI = mk('input', { type: 'checkbox' });
    repL.append(repI, document.createTextNode('替换同名的包'));
    const errP = mk('p', { class: 'pt-err', role: 'alert' });
    b.append(drop, input, hint, grid, list, skippedP, repL, errP);
    const f = mk('div', { class: 'pt-imp-f' });
    const cancel = mk('button', { type: 'button', class: 'pt-b' }, '取消');
    const go = mk('button', { type: 'submit', class: 'pt-b pri', disabled: true }, '导入');
    f.append(cancel, go);
    form.append(h, b, f);
    dlg.append(form);
    document.body.append(dlg);

    const err = (m) => { errP.textContent = m || ''; };
    const cleanup = () => { for (const im of st.images) URL.revokeObjectURL(im.url); dlg.remove(); };
    dlg.addEventListener('close', cleanup);
    cancel.addEventListener('click', () => dlg.close());
    pickBtn.addEventListener('click', (e) => { e.stopPropagation(); input.click(); });
    drop.addEventListener('click', () => input.click());
    drop.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.click(); } });
    input.addEventListener('change', () => { take([...input.files]); input.value = ''; });
    for (const ev of ['dragenter', 'dragover']) drop.addEventListener(ev, (e) => { e.preventDefault(); e.stopPropagation(); drop.classList.add('over'); });
    drop.addEventListener('dragleave', () => drop.classList.remove('over'));
    drop.addEventListener('drop', (e) => { e.preventDefault(); e.stopPropagation(); drop.classList.remove('over'); take([...(e.dataTransfer ? e.dataTransfer.files : [])]); });
    // 对话框其他地方误拖进来也别让窗口把文件打开
    dlg.addEventListener('dragover', (e) => e.preventDefault());
    dlg.addEventListener('drop', (e) => { e.preventDefault(); e.stopPropagation(); });

    function paintList() {
      list.replaceChildren();
      for (const im of st.images) {
        const li = mk('li');
        const pv = mk('img', { src: im.url, alt: '' });
        const nm = mk('span', { class: 'nm', title: im.name }, im.name);
        const s = mk('select', { 'aria-label': im.name + ' 的动作' });
        s.append(mk('option', { value: '' }, '不用'));
        for (const x of C.STATES) s.append(mk('option', { value: x }, NAME[x] + ' ' + x));
        s.value = im.state;
        s.addEventListener('change', () => { im.state = s.value; st.changed = true; ready(); });
        li.append(pv, nm, s);
        list.append(li);
      }
      grid.hidden = !st.images.length;
      ready();
    }
    function ready() { go.disabled = !st.images.some((im) => im.state === 'idle'); if (st.images.length && go.disabled) err('至少要有一张图当「待机」。'); else err(''); }

    async function take(files) {
      err(''); repL.hidden = true; repI.checked = false;
      if (!files.length) return;
      try {
        const zips = files.filter((x) => /\.zip$/i.test(x.name));
        if (zips.length && files.length > 1) throw new Error('一次导入一个 .zip，或者只选图片。');
        let images = [], manifest = null;
        const skipped = [];
        if (zips.length) {
          if (zips[0].size > C.LIMITS.packBytes) throw new Error('压缩包超过 20 MB，不收。');
          if (!Z || typeof DecompressionStream !== 'function') throw new Error('这个窗口解不了 zip，请改成直接选图片。');
          const got = Z.fromFiles(await Z.readZip(new Uint8Array(await zips[0].arrayBuffer())));
          manifest = got.manifest && typeof got.manifest === 'object' ? got.manifest : null;
          images = got.images.map((x) => ({ name: x.name, data: x.data }));
          skipped.push(...got.skipped);
          st.base = zips[0].name.replace(/\.zip$/i, '');
        } else {
          let total = 0;
          for (const file of files) {
            const name = C.cleanName(file.name);
            if (!name || images.some((x) => x.name === name)) { skipped.push(file.name); continue; }
            if ((total += file.size) > C.LIMITS.packBytes) throw new Error('图片加起来超过 20 MB，不收。');
            images.push({ name, data: new Uint8Array(await file.arrayBuffer()) });
          }
          st.base = '';
        }
        if (!images.length) throw new Error('没找到能用的图片（webp / png / gif / apng）。');
        if (images.length > C.LIMITS.files) throw new Error(`图片太多了，一个包最多 ${C.LIMITS.files} 张。`);
        const firstState = new Map();
        if (manifest && manifest.actions && typeof manifest.actions === 'object') {
          for (const [s, l] of Object.entries(manifest.actions)) for (const n of [].concat(l)) if (C.STATES.includes(s) && !firstState.has(n)) firstState.set(n, s);
        }
        for (const im of images) {
          im.state = manifest ? firstState.get(im.name) || '' : C.classifyName(im.name) || '';
          im.url = URL.createObjectURL(new Blob([im.data]));
        }
        if (!images.some((im) => im.state === 'idle')) { const first = images.find((im) => !im.state); if (first) first.state = 'idle'; }
        for (const im of st.images) URL.revokeObjectURL(im.url);
        Object.assign(st, { images, manifest, changed: false });
        nameI.value = (manifest && typeof manifest.name === 'string' && manifest.name.trim()) || st.base || '我的萌宠';
        // 没有 manifest 时按包名 / 文件名猜角色（gemini-cat.zip → Gemini），猜不出才用当前角色
        const hay = [st.base, ...st.images.map((im) => im.name)].join(' ').toLowerCase();
        const guess = /gemini|antigravity|\bagy\b|反重力/.test(hay) ? 'gemini' : /codex/.test(hay) ? 'codex' : /claude/.test(hay) ? 'claude' : '';
        modelS.value = manifest && C.MODELS.includes(manifest.model) ? manifest.model : (C.MODELS.includes(guess) ? guess : W.model);
        skippedP.hidden = !skipped.length;
        skippedP.textContent = skipped.length ? `没用上的文件 ${skipped.length} 个（不是图片、名字重复或不在 manifest 那一层）：${skipped.slice(0, 4).join('、')}${skipped.length > 4 ? '……' : ''}` : '';
        paintList();
      } catch (e) {
        err(e.message || String(e));
      }
    }

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      err('');
      const used = st.images.filter((im) => im.state);
      let actions;
      if (st.manifest && !st.changed && st.manifest.actions) actions = st.manifest.actions;
      else { actions = {}; for (const im of used) (actions[im.state] = actions[im.state] || []).push(im.name); }
      const names = new Set(Object.values(actions).flat().map(String));
      const files = st.images.filter((im) => names.has(im.name));
      const m0 = st.manifest || {};
      const id = typeof m0.id === 'string' && /^[a-z0-9][a-z0-9_-]{0,39}$/.test(m0.id) ? m0.id : 'pet-' + Date.now().toString(36);
      const manifest = { id, name: nameI.value.trim() || '我的萌宠', model: modelS.value, engine: 'actionpack', actions };
      for (const k of ['dialogues', 'author', 'license']) if (m0[k] != null) manifest[k] = m0[k];
      try { C.validateManifest(manifest, { files: files.map((x) => x.name) }); } catch (x) { return err(x.message); }
      go.disabled = true; go.textContent = '正在导入…';
      try {
        const r = await api('/api/pet/import', { method: 'POST', body: { manifest, files: files.map((x) => ({ name: x.name, data: b64(x.data) })), replace: repI.checked }, timeout: 60000 });
        await loadPacks();
        P.packFor[r.pack.model] = 'u:' + r.pack.id;
        setModel(r.pack.model, true);
        dlg.close();
        toast(`动作包「${r.pack.name}」已导入`);
        if (W.machine) { W.machine.pulse('jump'); say('新造型！'); }
      } catch (x) {
        if (x.status === 409) repL.hidden = false;
        err(x.message || String(x));
        go.textContent = '导入'; go.disabled = false;
      }
    });
    dlg.showModal();
    drop.focus();
  }

  // ---------------------------------------------------------------- 开关
  const SVGNS = 'http://www.w3.org/2000/svg';
  function paw() {
    const s = document.createElementNS(SVGNS, 'svg');
    s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('aria-hidden', 'true'); s.setAttribute('fill', 'currentColor');
    for (const [cx, cy, r] of [[6.4, 10.2, 1.9], [9.6, 6.4, 2], [14.4, 6.4, 2], [17.6, 10.2, 1.9]]) {
      const c = document.createElementNS(SVGNS, 'circle');
      c.setAttribute('cx', cx); c.setAttribute('cy', cy); c.setAttribute('r', r); s.append(c);
    }
    const e = document.createElementNS(SVGNS, 'ellipse');
    e.setAttribute('cx', 12); e.setAttribute('cy', 15.6); e.setAttribute('rx', 4.6); e.setAttribute('ry', 3.9); s.append(e);
    return s;
  }
  function toggleBtn(cls) {
    const b = mk('button', { type: 'button', class: cls + ' pt-toggle', 'aria-pressed': String(Boolean(W.el)), 'aria-label': '萌宠', title: '萌宠（显示 / 隐藏）' });
    b.append(paw());
    b.addEventListener('click', (e) => { e.stopPropagation(); toggle(); });
    return b;
  }
  // 程序窗口有自绘顶栏（titlebar.js，#tbar）就放顶栏「AI 账号」左边；浏览器里没有顶栏就放左栏「回环」那一行
  function placeToggle() {
    const bar = document.querySelector('#tbar .tb-r');
    if (bar) {
      if (!bar.querySelector('.pt-toggle')) bar.insertBefore(toggleBtn('tb-ib'), bar.querySelector('.tb-acct') || bar.firstChild);
      document.querySelectorAll('#lp-side .pt-toggle').forEach((x) => x.remove());
      return;
    }
    const brand = document.querySelector('#lp-side .lp-brand');
    if (brand && !brand.querySelector('.pt-toggle')) brand.insertBefore(toggleBtn('lp-ib'), brand.querySelector('[data-lp="search"]'));
  }
  function paintToggles() { document.querySelectorAll('.pt-toggle').forEach((b) => b.setAttribute('aria-pressed', String(Boolean(W.el)))); }

  function open() {
    if (!W.ready) return false;
    P.on = true; save();
    mount(); paintToggles();
    loadPacks();
    return true;
  }
  function close() {
    P.on = false; save();
    unmount(); paintToggles();
    return true;
  }
  function toggle() { return W.el ? close() : open(); }

  window.petBridge = {
    open, close, toggle,
    // 手动换角色（不再跟着任务换）
    setModel(m) { setModel(m, true); return W.model; },
    // 模拟状态：idle / running / waiting / review / failed 当业务状态（15 秒内不被联动盖掉）；jump / wave 一下子；sleep 直接睡；done = 做完了
    setState(s) {
      if (!W.machine) return null;
      if (s === 'jump' || s === 'wave') W.machine.pulse(s);
      else if (s === 'done') { W.override = Date.now() + HOLD_MS; W.machine.set('idle'); W.machine.pulse('jump'); say('做完了'); }
      else if (s === 'sleep') { W.override = Date.now() + HOLD_MS; W.machine.set('idle'); W.machine.sleepNow(); }
      else { W.override = Date.now() + HOLD_MS; W.machine.set(s); }
      return W.machine.state;
    },
    say(text, ms) { say(text, ms); },
    // 马上按当前页面对一次（平时每秒自己对一次）；联动恢复（取消 setState 的保持）
    sync() { W.override = 0; return sync(); },
    get state() {
      return { open: Boolean(W.el), model: W.model, state: W.machine ? W.machine.state : null, base: W.machine ? W.machine.base : null, follow: P.follow, pack: ref(packOf(W.model)), scale: P.scale, side: P.side };
    },
  };

  // 等功能表：回环版才有 loopPet；手机页不挂
  let tries = 0;
  function init() {
    if (document.documentElement.dataset.phone === '1' || window.LoopPhone) return;
    if (typeof S !== 'object' || !S || !S.features) { if (++tries < 240) setTimeout(init, 500); return; }
    if (!S.features.loopPet) return;
    W.ready = true;
    placeToggle(); setTimeout(placeToggle, 1500); setTimeout(placeToggle, 5000);
    if (P.on) open();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
