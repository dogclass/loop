'use strict';
// 回环主界面打磨 UX-A 的纯函数（不碰页面，测试直接在 vm 里跑）：发送键判定、回复里的路径链接、下一个待处理、草稿。
// 验收：docs/acceptance/loop-ux-a.md
// ---- 通用交互（回环第二批）：快捷键总表、按钮为什么点不了、弹窗草稿、做完 / 等你确认的提醒 ----
// 放在 HTML 预览段之前（那段的安全扫描到文件尾，这里要用 localStorage 存弹窗草稿），文件末尾再挂到 LPUX 上。这里只有纯函数和不挂全局监听的 DOM 小工具。
const LPUX_COMMON = (() => {
  // 快捷键只登记在这一张表里：一览弹窗、设置页都从这里取。新键要避开输入法（Ctrl+Space、Ctrl+Shift）和
  // 浏览器 / 开发者工具占用的（Ctrl+Shift+J/I/C、Ctrl+W/T/N 等），各处已有的键也照实写进来。
  const KEYS = [
    { id: 'search', keys: 'Ctrl+K', label: '搜索任务、会话和命令', group: '到处都能用' },
    { id: 'new', keys: 'Ctrl+N', label: '新任务（Code 里是新会话）', group: '到处都能用' },
    { id: 'next-need', keys: 'Alt+J', label: '跳到下一件要你处理的事（等批准、失败了…）', group: '到处都能用' },
    { id: 'row', keys: 'Ctrl+1…9', label: '打开左栏第 1…9 项；按住 Ctrl 会标出序号', group: '到处都能用' },
    { id: 'side', keys: 'Ctrl+Shift+B', label: '收起 / 展开左栏', group: '到处都能用' },
    { id: 'find', keys: 'Ctrl+F', label: '在当前页里查找', group: '到处都能用' },
    { id: 'keys', keys: 'Ctrl+/', label: '打开这张快捷键表（不在输入框里时按 ? 也行）', group: '到处都能用' },
    { id: 'esc', keys: 'Esc', label: '关掉弹窗或菜单（弹窗里写了一半的会存成草稿）', group: '到处都能用' },
    { id: 'send', keys: 'Enter / Ctrl+Enter', label: '发送（在「设置 → 输入」里选哪个）', group: '输入框' },
    { id: 'attach', keys: 'Ctrl+U', label: '附加文件', group: '输入框' },
    { id: 'draft-move', keys: 'Alt+↑ / Alt+↓', label: '草稿箱里调整顺序', group: '输入框' },
    { id: 'v-cancel', keys: 'Esc', label: '听写时：丢掉这次录音（不插字）', group: '输入框' },
    { id: 'v-ptt', keys: 'Alt+V', label: '按住说话，松开把文字插到输入框（本机窗口；按太短当误触，语音模式开着时不用按）', group: '输入框' },
    { id: 't-diff', keys: 'Ctrl+Shift+D', label: '打开改动', group: '任务页' },
    { id: 't-file', keys: 'Ctrl+Shift+F', label: '打开文件', group: '任务页' },
    { id: 't-goto', keys: 'Ctrl+P', label: '按文件名跳转', group: '任务页' },
    { id: 't-reopen', keys: 'Ctrl+Shift+T', label: '重新打开刚关掉的标签', group: '任务页' },
    { id: 'c-diff', keys: 'Ctrl+Shift+D', label: '更改面板', group: 'Code' },
    { id: 'c-file', keys: 'Ctrl+Shift+F', label: '文件面板', group: 'Code' },
    { id: 'c-side', keys: 'Ctrl+;', label: '侧边对话', group: 'Code' },
    { id: 'c-panel', keys: 'Ctrl+.', label: '显示 / 收起侧面板', group: 'Code' },
    { id: 'c-tree', keys: 'Ctrl+Shift+Y', label: '文件面板里显示 / 收起文件树', group: 'Code' },
    { id: 'c-note', keys: 'Ctrl+Enter', label: '「更改」里写行批注时：挂上批注（Esc 不挂）', group: 'Code' },
    { id: 'c-quote', keys: 'Esc', label: '选中文字后浮出的「引用到输入框」小条：收起（不停这一轮）', group: 'Code' },
    { id: 'c-stop', keys: 'Esc', label: '停下正在跑的这一轮（没有弹窗、菜单、小条开着时）', group: 'Code' },
  ];
  function keyGroups() {
    const out = [];
    for (const k of KEYS) { let g = out.find((x) => x.group === k.group); if (!g) out.push(g = { group: k.group, keys: [] }); g.keys.push(k); }
    return out;
  }
  // 新加的三类键：返回 'next-need' / 'keys' / 'row' 之一，'row' 时 n 是 1–9；输入法组字时一律不认
  function keyOf(e) {
    if (!e || e.isComposing || e.keyCode === 229) return null;
    const k = String(e.key || ''), ctrl = e.ctrlKey || e.metaKey;
    if (e.altKey && !ctrl && !e.shiftKey && (k.toLowerCase() === 'j' || e.code === 'KeyJ')) return { id: 'next-need' };
    if (ctrl && !e.altKey && (k === '/' || e.code === 'Slash')) return { id: 'keys' };
    if (!ctrl && !e.altKey && k === '?') return { id: 'keys', bare: true };
    const d = /^Digit([1-9])$/.exec(e.code || '') || /^([1-9])$/.exec(k);
    if (ctrl && !e.altKey && !e.shiftKey && d) return { id: 'row', n: Number(d[1]) };
    return null;
  }
  // 下一件要处理的：当前那件之后的第一件，到头绕回；当前不在里面就取第一件
  function nextNeed(keys, cur) {
    const L = (keys || []).filter(Boolean); if (!L.length) return '';
    const at = L.indexOf(cur);
    return L[(at + 1) % L.length];
  }

  // ---- 按钮为什么点不了：禁用时把原因写进悬停提示和读屏描述，能点了再还原 ----
  // 原来就有的悬停提示先记着；别处在禁用期间改过提示的，不拿旧的盖回去
  function whyOff(el, why) {
    if (!el) return;
    const off = Boolean(why), mine = el.dataset ? el.dataset.lpWhy : undefined;
    const aria = (k, v) => { if (typeof el.setAttribute !== 'function') return; if (v) el.setAttribute(k, v); else el.removeAttribute(k); };
    if (off) {
      const t = String(why);
      if (mine === undefined && el.dataset) el.dataset.lpTitle0 = el.title || '';
      if (el.dataset) el.dataset.lpWhy = t;
      el.title = t; aria('aria-description', t);
    } else if (mine !== undefined) {
      if (el.title === mine) el.title = el.dataset.lpTitle0 || '';
      delete el.dataset.lpWhy; delete el.dataset.lpTitle0;
      aria('aria-description', '');
    }
    el.disabled = off;
  }

  // ---- 弹窗草稿（定案 10 / B4）：点遮罩、按 Esc、点关闭直接关，写了的存成草稿；下次打开同一个弹窗自动填回 ----
  // 按「弹窗类型 + 对象」记：调用方给前缀，再拼上打开时各栏初始值的指纹，改名 A 的草稿不会填进改名 B。
  // 只存文字类输入框和下拉框；密码、隐藏、文件、勾选和单选（含「我知道…」这类确认）不存，看着像密钥的也不存。
  const DLG_KEY = 'lp.dlgDrafts', DLG_TTL = 7 * 864e5, DLG_MAX = 30;
  const TEXTY = new Set(['text', 'search', 'url', 'email', 'tel', 'number', 'date', 'time', 'datetime-local', 'month', 'week', 'textarea', 'select-one']);
  function dlgAll(store) { try { const o = JSON.parse(store.getItem(DLG_KEY) || '{}'); return o && typeof o === 'object' && !Array.isArray(o) ? o : {}; } catch { return {}; } }
  function dlgDraftGet(key, now = Date.now(), store = localStorage) {
    const d = dlgAll(store)[key];
    return d && d.v && typeof d.v === 'object' && now - (d.at || 0) <= DLG_TTL ? d.v : null;
  }
  function dlgDraftPut(key, v, now = Date.now(), store = localStorage) {
    const all = dlgAll(store);
    for (const k of Object.keys(all)) if (!all[k] || now - (all[k].at || 0) > DLG_TTL) delete all[k];
    if (v && Object.keys(v).length) all[key] = { v, at: now }; else delete all[key];
    const keys = Object.keys(all).sort((a, b) => all[b].at - all[a].at);
    for (const k of keys.slice(DLG_MAX)) delete all[k];
    try { if (Object.keys(all).length) store.setItem(DLG_KEY, JSON.stringify(all)); else store.removeItem(DLG_KEY); } catch { /* 存不了就算了 */ }
  }
  // 指纹：短哈希就够，只用来区分对象
  function sig(s) { let h = 5381; for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0; return (h >>> 0).toString(36); }
  function dlgFields(root) {
    return [...root.querySelectorAll('input, textarea, select')].filter((f) => {
      const id = f.name || f.id, type = f.tagName === 'TEXTAREA' ? 'textarea' : f.tagName === 'SELECT' ? f.type || 'select-one' : String(f.type || 'text').toLowerCase();
      return id && TEXTY.has(type) && !f.closest('[data-nodraft]') && !f.readOnly;
    });
  }
  const fieldId = (f) => (f.name ? 'n:' + f.name : '#' + f.id);
  function dlgSnap(fields) {
    const out = {};
    for (const f of fields) { const k = fieldId(f); if (!(k in out)) out[k] = f.value; }
    return out;
  }
  // d：<dialog>；prefix：弹窗类型 + 对象；opts.closers：算「随手关掉」的按钮；opts.where：「已恢复草稿」那行放哪
  // 返回 { done() }：提交成功时调（也可以不调：代码里自己 close() 的都当成提交成功，清掉草稿）
  function dlgDraft(d, prefix, opts = {}) {
    if (!d || !prefix || typeof d.querySelectorAll !== 'function') return { done() {} };
    if (d._lpDraft) d._lpDraft.detach();
    const store = opts.store || localStorage;
    const fields = dlgFields(d); if (!fields.length) return { done() {} };
    // 指纹只取文字框的初始值：下拉框的默认项会随环境变（如新加了项目），算进去的话草稿就恢复不回来
    const init = dlgSnap(fields), key = prefix + '|' + sig(JSON.stringify(dlgSnap(fields.filter((f) => f.tagName !== 'SELECT'))));
    let dismissed = false, finished = false, line = null;
    const fire = (f) => { for (const t of ['input', 'change']) f.dispatchEvent(new Event(t, { bubbles: true })); };
    const changed = () => {
      const now = dlgSnap(fields), out = {};
      for (const [k, v] of Object.entries(now)) if (v !== init[k] && !LPUX.looksSecret(v)) out[k] = v;
      return out;
    };
    const setAll = (vals) => {
      for (const f of fields) { const k = fieldId(f); if (k in vals && f.value !== vals[k]) { f.value = vals[k]; if (f.value === vals[k]) fire(f); } }
    };
    const saved = dlgDraftGet(key, Date.now(), store);
    if (saved) {
      setAll(saved);
      if (Object.keys(changed()).length) {
        line = document.createElement('p'); line.className = 'lp-dlg-draft'; line.setAttribute('role', 'status');
        line.innerHTML = '已恢复草稿 · <button type="button" class="lp-dlg-clear">清空</button>'; // guard:ok 新建的提示行只写一次
        const at = (typeof opts.where === 'function' ? opts.where() : opts.where) || d.querySelector('form') || d;
        at.prepend(line);
        line.querySelector('button').addEventListener('click', () => {
          setAll(init); dlgDraftPut(key, null, Date.now(), store); line.remove(); line = null;
          const f0 = fields.find((f) => !f.disabled && !f.hidden); if (f0) f0.focus();
        });
      } else dlgDraftPut(key, null, Date.now(), store);
    }
    const closers = opts.closers || '';
    // 按下和松开都落在框外才算点遮罩：在框里拖选文字、松手到框外不算
    let downOut = false;
    const outside = (e) => {
      if (e.target !== d || typeof d.getBoundingClientRect !== 'function') return false;
      const r = d.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    const onDown = (e) => { downOut = outside(e); };
    // 点了关闭类按钮、点在弹窗本身上（有的弹窗自己就这样关）：先记成随手关掉；弹窗没真关就撤回
    const onClick = (e) => {
      if (e.target === d || (closers && e.target.closest && e.target.closest(closers))) {
        dismissed = true; setTimeout(() => { if (d.open) dismissed = false; });
      }
      if (downOut && outside(e)) d.close();
      downOut = false;
    };
    const onCancel = (e) => { if (!e.defaultPrevented) dismissed = true; };
    const onClose = () => {
      if (d.open) return;
      if (dismissed && !finished) dlgDraftPut(key, changed(), Date.now(), store);
      else dlgDraftPut(key, null, Date.now(), store);
      detach();
    };
    function detach() {
      d.removeEventListener('pointerdown', onDown); d.removeEventListener('click', onClick);
      d.removeEventListener('cancel', onCancel); d.removeEventListener('close', onClose);
      if (line) { line.remove(); line = null; }
      if (d._lpDraft === api) d._lpDraft = null;
    }
    d.addEventListener('pointerdown', onDown); d.addEventListener('click', onClick);
    d.addEventListener('cancel', onCancel); d.addEventListener('close', onClose);
    const api = {
      key, detach, done() { finished = true; dlgDraftPut(key, null, Date.now(), store); },
      // 同一个弹窗换内容（看板换屏）之前调：当成随手关掉，有改动就存下
      park() { if (!finished) dlgDraftPut(key, changed(), Date.now(), store); detach(); },
    };
    d._lpDraft = api;
    return api;
  }

  // ---- 做完了 / 等你确认：对比前后两次读到的状态，算出要提醒的事 ----
  // 做完了：工作流的单变成已合入 / 做完 / 失败 / 冲突；Code 会话从在跑变成停下。等你确认：新冒出来的「需要你处理」
  // （失败、冲突、巡检没过算在做完了里，告知和等机器上线不提醒）
  const NOTE_DONE = new Set(['applied', 'done', 'failed', 'conflict']);
  const NOTE_QUIET = new Set(['failed', 'conflict', 'patrol', 'notice', 'node-away']);
  const NOTE_ST = { applied: '已合入', done: '做完了', failed: '没做成', conflict: '合并冲突' };
  function noteSnap(st) {
    const jobs = {}, sess = {}, needs = {};
    for (const j of (st && st.jobs) || []) if (j && j.id) jobs[j.id] = { s: j.status, t: j.title || '' };
    for (const s of (st && st.sessions) || []) if (s && s.id) sess[s.id] = { r: Boolean(s.running), t: s.title || '' };
    for (const n of (st && st.needs) || []) if (n && n.kind && !NOTE_QUIET.has(n.kind)) needs[n.kind + '\n' + (n.id || '')] = { kind: n.kind, id: n.id || '', job: n.job || '', t: n.title || n.why || '' };
    return { jobs, sess, needs, has: { jobs: Boolean(st && st.jobs), sess: Boolean(st && st.sessions), needs: Boolean(st && st.needs) } };
  }
  // prev / cur 是 noteSnap 的结果；哪一边没读到的那一类不比（读失败不算变化）
  function noteDiff(prev, cur) {
    const out = [];
    if (!prev || !cur) return out;
    if (prev.has.jobs && cur.has.jobs) for (const [id, j] of Object.entries(cur.jobs)) {
      const was = prev.jobs[id];
      if (was && was.s !== j.s && NOTE_DONE.has(j.s)) out.push({ cat: 'done', kind: 'job', id, title: j.t, what: NOTE_ST[j.s], bad: j.s === 'failed' || j.s === 'conflict' });
    }
    if (prev.has.sess && cur.has.sess) for (const [id, s] of Object.entries(cur.sess)) {
      const was = prev.sess[id];
      if (was && was.r && !s.r) out.push({ cat: 'done', kind: 'code', id, title: s.t, what: '这一轮做完了' });
    }
    if (prev.has.needs && cur.has.needs) for (const [k, n] of Object.entries(cur.needs)) {
      if (!prev.needs[k]) out.push({ cat: 'wait', kind: n.kind, id: n.kind === 'code-approve' ? n.id : n.job || n.id, code: n.kind === 'code-approve', title: n.t });
    }
    return out;
  }
  // 一次来好几件合成一条：标题说几件，正文每件一行
  function noteText(evs, needLabel) {
    const one = (e) => (e.cat === 'wait' ? ((needLabel && needLabel(e.kind)) || '等你确认') : e.what) + (e.title ? '：' + e.title : '');
    if (evs.length === 1) return { title: evs[0].cat === 'wait' ? '回环 · 等你确认' : '回环 · ' + (evs[0].bad ? '没做成' : '做完了'), body: one(evs[0]) };
    return { title: `回环 · ${evs.length} 件事`, body: evs.slice(0, 6).map(one).join('\n') + (evs.length > 6 ? `\n还有 ${evs.length - 6} 件` : '') };
  }

  return { KEYS, keyGroups, keyOf, nextNeed, whyOff, DLG_KEY, DLG_TTL, DLG_MAX, dlgDraftGet, dlgDraftPut, dlgDraft, noteSnap, noteDiff, noteText };
})();

const LPUX = (() => {
  // 等你处理的状态：等批准、等确认影响面、等开跑、冲突
  const WAIT = new Set(['awaiting', 'awaiting-impact', 'awaiting-start', 'conflict']);
  const waiting = (s) => WAIT.has(s);

  // ---- 发送键（#2）：mode = 'enter' | 'ctrl'；输入法合成中、合成刚结束的那一下回车不算 ----
  const sendMode = (v) => (v === 'ctrl' ? 'ctrl' : 'enter');
  function shouldSend(e, mode, compEnd = 0, now = Date.now()) {
    if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229 || e.altKey || now - compEnd < 50) return false;
    const mod = Boolean(e.ctrlKey || e.metaKey);
    return sendMode(mode) === 'ctrl' ? mod && !e.shiftKey : !e.shiftKey;
  }
  // 真手机上不提快捷键：手机键盘没有 Shift / Ctrl，用右下角的发送按钮
  const keyHint = (mode, verb = '发送') => (typeof window !== 'undefined' && window.LoopPhone ? ''
    : sendMode(mode) === 'ctrl' ? `Ctrl+Enter ${verb}，Enter 换行` : `Enter ${verb}，Shift+Enter 换行`);

  // ---- 回复里的 路径:行号（#9）：只认项目相对路径，必须带 / 或带行号；URL、<pre>、已有链接里不动 ----
  // 输入是已经转义过的 HTML；路径只含 [\w./-]，放进属性不用再转义
  const PATH_RE = /(?<![\w./:@\\~-])((?:[\w.-]+\/)+[\w.-]*\.[A-Za-z][A-Za-z0-9]{0,7}|[\w-][\w.-]*\.[A-Za-z][A-Za-z0-9]{0,7}(?=:\d|#L\d))(?::(\d+)(?:-(\d+))?|#L(\d+))?(?![\w/])/g;
  function linkPaths(html) {
    let skip = 0;
    return String(html).split(/(<[^>]*>)/).map((part) => {
      const tag = /^<(\/?)(a|pre|button)\b/i.exec(part);
      if (tag) { skip = Math.max(0, skip + (tag[1] ? -1 : 1)); return part; }
      if (part.startsWith('<') || skip) return part;
      return part.replace(PATH_RE, (all, p, a, b, l) => {
        if (/^\.+$/.test(p) || p.startsWith('.') && !p.includes('/')) return all;
        const line = a || l || '';
        return `<button type="button" class="lp-path" data-lpt="path" data-path="${p}" data-line="${line}" title="${line ? `看 ${p} 第 ${line} 行` : `看 ${p}`}">${all}</button>`;
      });
    }).join('');
  }
  // 回复里写的路径对上本单改动里的哪个文件：完全一样、或一方是另一方的尾巴
  function matchFile(fileList, p) {
    const L = (fileList || []).map((f) => f.path).filter(Boolean);
    return L.find((f) => f === p) || L.find((f) => f.endsWith('/' + p)) || L.find((f) => p.endsWith('/' + f)) || '';
  }
  // 补丁行里找新文件第 line 行：没有正好那一行就取它前面最近的一行；都没有就文件头
  function lineRow(P, file, line) {
    const f = (P.files || []).find((x) => x.file === file); if (!f) return null;
    let best = null;
    if (line > 0) for (const r of P.rows || []) if (r.file === file && r.n != null && r.n <= line && (!best || r.n > best.n)) best = r;
    return { head: f.head, i: best ? best.i : null, exact: Boolean(best && best.n === Number(line)) };
  }

  // ---- 下一个待处理（#7）：按派单时间排，当前之后的第一张，到头绕回；只有当前一张时没有下一个 ----
  function nextWaiting(jobs, cur) {
    const L = (jobs || []).filter((j) => waiting(j.status)).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    const others = L.filter((j) => j.id !== cur); if (!others.length) return '';
    const at = L.findIndex((j) => j.id === cur);
    if (at < 0) return L[0].id;
    return L[(at + 1) % L.length].id;
  }

  // ---- 草稿（#1）：新任务 / 每一单 / 每个主控对话各一份，存 sessionStorage ----
  // 先完整保存，发送前再按对应接口校验长度，给取回的队列和原草稿都留位置。
  const unsaved = new Map();
  function folderPath(path) {
    const v = String(path || '').trim();
    return /^("[\s\S]*"|'[\s\S]*'|“[\s\S]*”)$/.test(v) ? v.slice(1, -1) : v;
  }
  const folderHelp = '在文件管理器里选中文件夹，右键点「复制文件地址」或「复制为路径」，再粘贴到这里。请选择自己的工作文件夹，系统、账号和配置目录不能用。';
  const draftKey = (mode, job, chat) => (mode === 'task' ? 't:' + job : mode === 'chat' ? 'c:' + chat : 'new');
  function draftGet(k, st) {
    if (!st && unsaved.has(k)) return unsaved.get(k);
    try { return (st || sessionStorage).getItem('lp.draft.' + k) || ''; } catch { return ''; }
  }
  function draftPut(k, v, st) {
    try {
      const s = st || sessionStorage;
      if (v) s.setItem('lp.draft.' + k, String(v)); else s.removeItem('lp.draft.' + k);
      if (!st) unsaved.delete(k);
    } catch { if (!st) unsaved.set(k, String(v || '')); }
  }

  // ---- 主页模型菜单：几家的模型 id 写法各不一样，统一成好认的名字；档位按从低到高排，说明用大白话 ----
  const EFF = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'];
  const EFF_NAME = { none: '不思考', minimal: '最低', low: '低', medium: '中等', high: '高', xhigh: '超高', max: '最高', ultra: '极限', persistent: '持续' };
  const effSort = (list) => [...new Set((list || []).filter((e) => EFF.includes(e)))].sort((a, b) => EFF.indexOf(a) - EFF.indexOf(b));
  const effName = (e) => EFF_NAME[e] || '自动';
  const ACRO = { gpt: 'GPT', glm: 'GLM', kimi: 'Kimi', deepseek: 'DeepSeek', qwen: 'Qwen', claude: 'Claude', gemini: 'Gemini', grok: 'Grok' };
  // gemini-4-neon → Gemini 4 Neon；gpt-6.2-sol → GPT-6.2 Sol；alibaba-cn/glm-5.3 → GLM-5.3；claude-opus-5-5 → Claude Opus 5.5
  function modelName(id) {
    let s = String(id || '').split('/').pop();
    if (!s) return '';
    s = s.replace(/^claude-([a-z]+)-(\d+)-(\d+)$/i, 'claude-$1-$2.$3');
    const parts = s.split('-');
    const out = [];
    for (const p of parts) {
      const low = p.toLowerCase();
      if (ACRO[low] && /^(gpt|glm)$/.test(low)) { out.push(ACRO[low] + '-'); continue; }
      out.push((ACRO[low] || (/^[a-z]/.test(p) ? p[0].toUpperCase() + p.slice(1) : p)) + ' ');
    }
    return out.join('').replace(/-\s*$/, '').replace(/\s+$/, '').replace(/- /g, '-');
  }
  const TIER_NOTE = { heavy: '最强，适合难活', mid: '日常活够用', light: '轻快，省额度', vision: '能看图' };
  function modelNote(m) {
    const bits = [];
    if (m && TIER_NOTE[m.tier]) bits.push(TIER_NOTE[m.tier]);
    if (m && m.free) bits.push('免费');
    if (m && m.old) bits.push('旧版');
    return bits.join(' · ');
  }
  // 菜单里先露几个：难的在前（新手最常要的是「最强」和「最省」），其余收进「更多模型」
  const TIER_RANK = { heavy: 0, mid: 1, vision: 2, light: 3 };
  function modelGroups(list, shown = 5) {
    const L = (list || []).filter((m) => m && m.id && !m.old);
    const top = L.slice().sort((a, b) => (TIER_RANK[a.tier] ?? 4) - (TIER_RANK[b.tier] ?? 4)).slice(0, shown);
    const keep = new Set(top.map((m) => m.id));
    return { top, rest: (list || []).filter((m) => m && m.id && !keep.has(m.id)) };
  }
  // 胶囊上的字：家 · 模型 · 档位；自动的部分不写
  function pickLabel(fam, model, effort) {
    return [fam, model ? modelName(model) : '自动', effort ? effName(effort) : ''].filter(Boolean).join(' · ');
  }
  // 额度窗口的重置时间：今天只写几点，7 天内写周几，再远写几月几号（resets_at 可能是秒、毫秒或 ISO 字符串）
  const WEEK = '日一二三四五六';
  function resetText(at, now = Date.now()) {
    const n = Number(at), d = new Date(Number.isFinite(n) && n > 0 ? (n < 1e12 ? n * 1000 : n) : at);
    if (isNaN(d)) return '';
    const p = (x) => String(x).padStart(2, '0'), t = p(d.getHours()) + ':' + p(d.getMinutes()), cur = new Date(now);
    if (d.toDateString() === cur.toDateString()) return t + ' 重置';
    if (d - cur > 0 && d - cur < 6.5 * 864e5) return '周' + WEEK[d.getDay()] + ' ' + t + ' 重置';
    return (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + t + ' 重置';
  }

  // ---- UX-C ④（验收 docs/acceptance/loop-ux-c4.md）：置顶 / 归档 / 重命名 / 章节，只存本机 localStorage 的 lp.meta ----
  // 形状：{ [单号或对话号]: { pin?: 时间, arch?: 时间, name?: '新名字', ch?: [消息序号…] } }；坏数据当空，最多 META_MAX 条（先丢最旧的）
  const META_KEY = 'lp.meta', META_MAX = 500;
  function metaGet(st) {
    try { const o = JSON.parse((st || localStorage).getItem(META_KEY) || '{}'); return o && typeof o === 'object' && !Array.isArray(o) ? o : {}; } catch { return {}; }
  }
  function metaSet(id, patch, st) {
    const all = metaGet(st), { at: _at, ...old } = all[id] || {}, cur = { ...old, ...patch };
    for (const k of Object.keys(cur)) if (cur[k] === undefined || cur[k] === null || cur[k] === '' || cur[k] === 0 || (Array.isArray(cur[k]) && !cur[k].length)) delete cur[k];
    delete all[id];
    if (Object.keys(cur).length) all[id] = { ...cur, at: Date.now() };
    const ids = Object.keys(all);
    if (ids.length > META_MAX) ids.sort((a, b) => (all[a].at || 0) - (all[b].at || 0)).slice(0, ids.length - META_MAX).forEach((k) => delete all[k]);
    try { (st || localStorage).setItem(META_KEY, JSON.stringify(all)); } catch { /* 存不了就只管这一次 */ }
    return all[id] || {};
  }
  const showTitle = (id, title, meta) => ((meta && meta[id] && meta[id].name) || title || '');
  // 左栏：置顶的单按置顶时间倒序单独一组；归档的不进任何分组
  function sideSplit(jobs, meta) {
    const m = meta || {}, pinned = [], rest = [];
    for (const j of jobs || []) { const x = m[j.id] || {}; if (x.arch) continue; (x.pin ? pinned : rest).push(j); }
    pinned.sort((a, b) => (m[b.id].pin || 0) - (m[a.id].pin || 0));
    return { pinned, rest };
  }
  // ---- 「做完了还没看」（12-16，借鉴 t3code P1-4 / orca P1-5）：每单 / 每个 Code 会话记一个看过的时间，只存这台电脑（lp.seen），换设备不同步 ----
  // 形状：{ _base: 第一次用的时间, [编号]: 看过的时间 }。_base 之前结束的一律算看过，升级后不会一下冒出满屏小点；
  // 超过 SEEN_MAX 条丢最早看的，并把 _base 提到丢掉的那条，丢了记录的旧单不会重新变成「没看」。存不了（隐私窗口）就当刚开始用，不显示小点
  const SEEN_KEY = 'lp.seen', SEEN_MAX = 400;
  function seenGet(st) {
    let o = null;
    try { o = JSON.parse((st || localStorage).getItem(SEEN_KEY) || 'null'); } catch { o = null; }
    if (o && typeof o === 'object' && !Array.isArray(o) && Number(o._base) > 0) return o;
    o = { _base: Date.now() };
    try { (st || localStorage).setItem(SEEN_KEY, JSON.stringify(o)); } catch { /* 同上 */ }
    return o;
  }
  // 记成看过；返回这次是不是真的变了（调用方据此决定要不要重画）
  function seenMark(id, at = Date.now(), st) {
    if (!id) return false;
    const o = seenGet(st);
    if ((Number(o[id]) || 0) >= at) return false;
    o[id] = at;
    const ids = Object.keys(o).filter((k) => k !== '_base');
    if (ids.length > SEEN_MAX) {
      ids.sort((a, b) => o[a] - o[b]);
      for (const k of ids.slice(0, ids.length - SEEN_MAX)) { o._base = Math.max(o._base, o[k]); delete o[k]; }
    }
    try { (st || localStorage).setItem(SEEN_KEY, JSON.stringify(o)); } catch { /* 存不了就只管这一次 */ }
    return true;
  }
  const seenFresh = (id, at, seen) => { const t = Number(at) || 0; return t > 0 && t > Math.max(Number(seen && seen._base) || 0, Number(seen && seen[id]) || 0); };
  // 左栏统一的状态优先级：等你批准 > 出错（没看过）> 在跑 > 做完没看 > 排队 > 其余（看过的出错仍是红点，只是不往前排）
  // 返回 { rank（越小越急）, dot（lp-dot 的样式）, fresh（做完 / 出错了还没点开看） }
  const SIDE_RUN = new Set(['preparing', 'running', 'verifying', 'settling', 'applying']);
  const SIDE_OK = new Set(['done', 'applied', 'check-ok']), SIDE_BAD = new Set(['failed', 'check-red']);
  function sideState(j, seen) {
    const s = (j && j.status) || '';
    if (waiting(s)) return { rank: 0, dot: 'wait', fresh: false };
    if (SIDE_RUN.has(s)) return { rank: 2, dot: 'run', fresh: false };
    if (s === 'queued') return { rank: 4, dot: 'queue', fresh: false };
    const f = (SIDE_OK.has(s) || SIDE_BAD.has(s)) && seenFresh(j.id, j.endedAt || j.settledAt || j.upd, seen);
    if (SIDE_BAD.has(s)) return { rank: f ? 1 : 5, dot: 'bad', fresh: f };
    return f ? { rank: 3, dot: 'new', fresh: true } : { rank: 5, dot: 'ok', fresh: false };
  }
  // 左栏右边的短时间：刚刚 / 5分 / 3小时 / 2天 / 12/3；做完的按结束时间，没做完的按开始（没开始按派单）时间
  function shortAgo(t, now = Date.now()) {
    const n = Number(t); if (!(n > 0)) return '';
    const s = (now - n) / 1000;
    if (s < 60) return '刚刚';
    if (s < 3600) return Math.floor(s / 60) + '分';
    if (s < 86400) return Math.floor(s / 3600) + '小时';
    if (s < 30 * 86400) return Math.floor(s / 86400) + '天';
    const d = new Date(n); return (d.getMonth() + 1) + '/' + d.getDate();
  }
  const sideAt = (j) => (SIDE_RUN.has(j.status) || j.status === 'queued' || waiting(j.status) && !j.endedAt ? j.startedAt || j.createdAt : j.endedAt || j.upd || j.createdAt) || 0;
  // 左栏父子行（借鉴 orca P1-4）：同一个主控对话派出、且有 min 单以上的收成一家（父行 = 主控对话），一个对话只出现一次。
  // 返回 { fams: Map(对话号 → { chat, kids（按优先级再按新旧）, st（最急那单的状态）, fresh（有没看的）, at（最新一单的派单时间） }), of: Map(单号 → 对话号) }
  function sideFamilies(jobs, states, min = 2) {
    const by = new Map();
    for (const j of jobs || []) if (j && j.chat) (by.get(j.chat) || by.set(j.chat, []).get(j.chat)).push(j);
    const fams = new Map(), of = new Map();
    for (const [chat, list] of by) {
      if (list.length < min) continue;
      const st = (j) => states.get(j.id) || { rank: 5 };
      const kids = list.slice().sort((a, b) => st(a).rank - st(b).rank || (b.createdAt || 0) - (a.createdAt || 0));
      fams.set(chat, { chat, kids, st: st(kids[0]), fresh: kids.some((j) => st(j).fresh), at: Math.max(...kids.map((j) => j.createdAt || 0)) });
      for (const j of kids) of.set(j.id, chat);
    }
    return { fams, of };
  }
  // 标题「⋯」菜单的单键（菜单开着时）
  const MENU_KEYS = { p: 'pin', r: 'rename', c: 'copy', a: 'archive', d: 'delete' };

  // 用时：45 秒 / 2 分 05 秒 / 1 小时 03 分；状态行用 m:ss
  function durText(ms) {
    const s = Math.max(0, Math.round(Number(ms) / 1000) || 0);
    if (s < 60) return s + ' 秒';
    if (s < 3600) return Math.floor(s / 60) + ' 分 ' + String(s % 60).padStart(2, '0') + ' 秒';
    return Math.floor(s / 3600) + ' 小时 ' + String(Math.floor(s % 3600 / 60)).padStart(2, '0') + ' 分';
  }
  function clock(ms) {
    const s = Math.max(0, Math.floor(Number(ms) / 1000) || 0);
    return (s >= 3600 ? Math.floor(s / 3600) + ':' + String(Math.floor(s % 3600 / 60)).padStart(2, '0') : Math.floor(s / 60)) + ':' + String(s % 60).padStart(2, '0');
  }
  const kTok = (n) => { n = Number(n) || 0; return n >= 1e6 ? (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'k' : String(n); };
  const tokSum = (t) => (t ? (Number(t.in) || 0) + (Number(t.out) || 0) + (Number(t.cached) || 0) : 0);
  // 花费：默认是按 API 标价估的美元；cur === 'CNY' 是网关单（网关价目按人民币 / 百万 token 记，D24）
  const usd = (c, cur) => { const s = cur === 'CNY' ? '¥' : '$'; return !(Number(c) > 0) ? '' : c < 0.01 ? '<' + s + '0.01' : s + Number(c).toFixed(2); };
  // 完成印章：用时 · 花费 · 改了 N 个文件，缺哪项不写哪项
  function stampText({ ms, cost, cur, files } = {}) {
    return [Number(ms) > 0 ? '用时 ' + durText(ms) : '', usd(cost, cur), Number(files) > 0 ? `改了 ${files} 个文件` : ''].filter(Boolean).join(' · ');
  }
  // 执行者进度卡（12-16 用户：派出去的单没有阶段性回复，像卡住了）：家图标 + 最近一步 + 已用时（走着的）+ 工具次数；
  // 做完显示结论一句和改了几个文件。数据来自列表里的 j.act（后端 exec-act.js）、j.pace（活着 / 卡住那句）、j.concl。
  // 家图标是自己画的字母章（不用各家商标）。
  const ACT_MARK = { codex: 'Cx', claude: 'Cl', agy: '反', opencode: 'OC', cursor: 'Cu', grok: 'Gk' };
  const actMark = (ex, name) => ACT_MARK[ex] || (String(name || ex || '?').trim().slice(0, 1).toUpperCase() || '?');
  const ACT_WAIT = { queued: '排队中', 'awaiting-start': '等你允许开跑', 'awaiting-impact': '等你确认范围' };
  const ACT_BUSY = { preparing: '正在准备副本', verifying: '正在验收', settling: '正在收尾', applying: '正在合入' };
  const ACT_END = { done: 'ok', applied: 'ok', awaiting: 'wait', conflict: 'bad', failed: 'bad', cancelled: 'neu', rejected: 'neu' };
  const oneLine = (s, max = 60) => { const t = String(s || '').split(/\r?\n/).map((x) => x.trim()).find(Boolean) || ''; return t.length > max ? t.slice(0, max - 1) + '…' : t; };
  // 返回 { live, tone: run | quiet | stuck | queue | ok | wait | bad | neu, step, note, t0（走着的用时起点）, ms（已结束的用时）, tools }
  function actView(j) {
    const a = (j && j.act) || null, s = (j && j.status) || '', pace = String((j && j.pace) || '');
    const tools = Number(a && a.tools) || 0;
    if (ACT_WAIT[s]) return { live: true, tone: 'queue', step: s === 'queued' && pace ? pace : ACT_WAIT[s], note: '', t0: 0, ms: 0, tools: 0 };
    if (ACT_BUSY[s] || s === 'running') {
      const prog = String(j.progress || '');
      if (j.cancelRequested) return { live: true, tone: 'quiet', step: '正在停止…', note: '', t0: Number(j.startedAt) || 0, ms: 0, tools };
      if (s === 'preparing' && j.verifyBaseAt) {
        const cmd = j.verify || prog.replace(/^起点验收：/, '');
        return { live: true, tone: 'run', step: '起点验收：' + oneLine(cmd, 120),
          note: j.verifyAuto ? '自动检查最多跑 3 分钟，超时后继续开工' : '', t0: Number(j.verifyBaseAt), ms: 0, tools: 0 };
      }
      // 旧节点没有 act：退回最近一行日志（「等你允许…」那句不算，开跑了就别再显示它）
      const step = ACT_BUSY[s] || (a && a.step) || (a && a.blind ? '在做，跑完才一次性交回结果' : prog && !/等你允许/.test(prog) ? prog : '正在启动…');
      const tone = /可能卡住/.test(pace) ? 'stuck' : /仍在运行/.test(pace) ? 'quiet' : 'run';
      return { live: true, tone, step: oneLine(step, 80), note: pace && pace !== step ? pace : '', t0: Number(j.startedAt) || 0, ms: 0, tools };
    }
    const files = typeof j.files === 'number' ? j.files : Array.isArray(j.files) ? j.files.length : 0;
    const bad = s === 'failed' || s === 'conflict';
    const step = bad ? oneLine(j.error, 80) || '出错了' : oneLine(j.concl, 80);
    const note = bad || s === 'cancelled' ? '' : files ? `改了 ${files} 个文件` : j.mode === 'read' ? '只读，没改文件' : '没有改动';
    return { live: false, tone: ACT_END[s] || 'neu', step, note, t0: 0, ms: Number(j.execMs) || (j.endedAt && j.startedAt ? j.endedAt - j.startedAt : 0), tools };
  }
  // 卡片 HTML：只用 span（要能放进按钮里）。走着的用时留空、由 tickClocks 填（时间不进 HTML，重画比较才稳）。o：{ esc, exName, stName, title }，title 给了就在第一行写标题和状态
  function actCard(j, o) {
    const esc = o.esc, v = actView(j), name = o.exName ? o.exName(j.executor) : j.executor || '';
    const time = v.t0 ? `<span class="lp-clock" data-t0="${Number(v.t0)}"></span>` : v.ms > 0 ? `<span>${esc(durText(v.ms))}</span>` : '';
    const meta = [time, v.tools ? `<span>工具 ${v.tools} 次</span>` : ''].filter(Boolean).join('');
    const head = o.title !== undefined ? `<span class="lp-act-h"><span class="lp-act-title">${esc(o.title)}</span>${o.stName ? `<span class="lp-act-st">${esc(o.stName(j.status))}</span>` : ''}</span>` : '';
    return `<span class="lp-act tone-${v.tone}${v.live ? ' live' : ''}"><span class="lp-act-ic" data-ex="${esc(j.executor || '')}" title="${esc(name)}" aria-label="${esc(name)}">${esc(actMark(j.executor, name))}</span>`
      + `<span class="lp-act-b">${head}${v.step ? `<span class="lp-act-step"${v.live ? ' role="status"' : ''}>${esc(v.step)}</span>` : ''}${v.note ? `<span class="lp-act-note">${esc(v.note)}</span>` : ''}</span>`
      + (meta ? `<span class="lp-act-m">${meta}</span>` : '') + '</span>';
  }
  // 同一轮派出的几单收成一组：表头一句「这一轮派出 3 单：2 在跑 · 1 做完」
  function actGroupHead(list) {
    const n = { live: 0, ok: 0, bad: 0, wait: 0 };
    for (const j of list) { const v = actView(j); if (v.live) n.live++; else if (v.tone === 'ok') n.ok++; else if (v.tone === 'bad') n.bad++; else n.wait++; }
    return `这一轮派出 ${list.length} 单：` + [n.live && `${n.live} 在跑`, n.ok && `${n.ok} 做完`, n.bad && `${n.bad} 出错`, n.wait && `${n.wait} 等你看`].filter(Boolean).join(' · ');
  }
  // 按「你说的话」分轮：items 已按时间排好，返回每张单所在轮次（第几句你的话之后）
  function actRounds(items) {
    const out = new Map(); let round = 0;
    for (const m of items) { if (m.role === 'user') round++; else if (m.role === 'job' && m.j) out.set(m.j.id, round); }
    return out;
  }
  // 走着的用时：只在显示的数字变了时才写；窗口隐藏时不走（调用方每秒调一次）
  function tickClocks(root, now = Date.now()) {
    if (typeof document === 'object' && document.hidden) return 0;
    let n = 0;
    for (const el of root.querySelectorAll('.lp-clock[data-t0]')) {
      const tx = (el.dataset.pre || '') + clock(now - Number(el.dataset.t0));
      if (el.textContent !== tx) { el.textContent = tx; n++; }
    }
    return n;
  }
  // 主控对话：每轮（你的一句 → 下一句你的话之前）用时，挂在这一轮最后一条回复上；返回 { 回复序号: 毫秒 }
  function chatTurnMs(msgs) {
    const out = {}; let start = 0, last = null;
    const close = () => { if (start && last && last.t > start) out[last.n] = last.t - start; };
    for (const m of msgs || []) {
      if (m.role === 'user') { close(); start = m.t; last = null; } else if (m.role === 'assistant') last = m;
    }
    close();
    return out;
  }

  // ---- UX-C ⑤（验收 docs/acceptance/loop-ux-c5.md）：改动区的视图设置、文件树、筛选、转到文件、代码视图 ----
  // 视图设置只存本机 lp.view：{ tree, guides }，没存过的按默认（都开）；自动换行沿用改动工具条那一个设置，不在这里
  const VIEW_KEY = 'lp.view', VIEW_DEF = { tree: true, guides: true };
  function viewGet(st) {
    let o = {};
    try { o = JSON.parse((st || localStorage).getItem(VIEW_KEY) || '{}'); } catch { o = {}; }
    if (!o || typeof o !== 'object' || Array.isArray(o)) o = {};
    const out = {};
    for (const k of Object.keys(VIEW_DEF)) out[k] = typeof o[k] === 'boolean' ? o[k] : VIEW_DEF[k];
    return out;
  }
  function viewSet(patch, st) {
    const cur = viewGet(st);
    for (const k of Object.keys(VIEW_DEF)) if (typeof (patch || {})[k] === 'boolean') cur[k] = patch[k];
    try { (st || localStorage).setItem(VIEW_KEY, JSON.stringify(cur)); } catch { /* 存不了就只管这一次 */ }
    return cur;
  }
  // 筛选：空格分词，每个词都要在路径（改名的连旧路径）里，不分大小写
  function fileFilter(files, q) {
    const words = String(q || '').toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return files || [];
    return (files || []).filter((f) => { const p = (String(f.path || '') + ' ' + String(f.from || '')).toLowerCase(); return words.every((w) => p.includes(w)); });
  }
  // 文件树：摊平成按显示顺序的行。目录在前、按名排；只有一个子目录且自己没有文件的目录并成一行（a/b/c）
  // 行：{ dir: 'a/b', label, depth, n, add, del, up: [祖先目录…] } 或 { file: 原条目, label: 文件名, depth, up }
  function fileTree(files) {
    const root = { dirs: new Map(), files: [] };
    for (const f of files || []) {
      const parts = String(f.path || '').split('/').filter(Boolean); if (!parts.length) continue;
      let at = root;
      for (const seg of parts.slice(0, -1)) { if (!at.dirs.has(seg)) at.dirs.set(seg, { dirs: new Map(), files: [] }); at = at.dirs.get(seg); }
      at.files.push({ f, name: parts[parts.length - 1] });
    }
    const sum = (node) => {
      let n = node.files.length, add = 0, del = 0;
      for (const x of node.files) { add += Number(x.f.add) || 0; del += Number(x.f.del) || 0; }
      for (const k of node.dirs.values()) { const s = sum(k); n += s.n; add += s.add; del += s.del; }
      return { n, add, del };
    };
    const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
    const rows = [];
    const walk = (node, base, depth, up) => {
      for (const name of [...node.dirs.keys()].sort(cmp)) {
        let k = node.dirs.get(name), label = name;
        while (k.dirs.size === 1 && !k.files.length) { const [n2, k2] = [...k.dirs.entries()][0]; label += '/' + n2; k = k2; }
        const dir = base ? base + '/' + label : label;
        rows.push({ dir, label, depth, up, ...sum(k) });
        walk(k, dir, depth + 1, [...up, dir]);
      }
      for (const x of [...node.files].sort((a, b) => cmp(a.name, b.name))) rows.push({ file: x.f, label: x.name, depth, up });
    };
    walk(root, '', 0, []);
    return rows;
  }
  // 转到文件：文件名开头 > 文件名包含 > 路径包含 > 按顺序包含各字符；同档按路径短的在前；空串原样返回
  function gotoRank(files, q) {
    const s = String(q || '').trim().toLowerCase();
    if (!s) return [...(files || [])];
    const sub = (p) => { let i = 0; for (const ch of p) { if (ch === s[i]) i++; if (i === s.length) return true; } return false; };
    const out = [];
    for (const f of files || []) {
      const p = String(f.path || '').toLowerCase(), name = p.split('/').pop();
      const rank = name.startsWith(s) ? 0 : name.includes(s) ? 1 : p.includes(s) ? 2 : sub(p) ? 3 : -1;
      if (rank >= 0) out.push({ f, rank, len: p.length });
    }
    return out.sort((a, b) => a.rank - b.rank || a.len - b.len).map((x) => x.f);
  }
  // 缩进单位（画参考线用）：有 Tab 缩进的行多就按 Tab（宽 4 格）；否则有 2 格（或 6、10…）缩进的行就是 2，没有就 4
  function indentUnit(text) {
    let tabs = 0, spaces = 0, two = 0;
    for (const l of String(text || '').split('\n').slice(0, 2000)) {
      if (l[0] === '\t') { tabs++; continue; }
      const m = /^ +(?=\S)/.exec(l); if (!m) continue;
      spaces++; if (m[0].length % 4 === 2) two++;
    }
    if (tabs > spaces) return { tab: true, n: 4 };
    return { tab: false, n: two ? 2 : 4 };
  }
  // 这个文件里本单新增 / 改过的行号（新文件里的行号）；P 是 jvDiffRows 的结果
  function addedLines(P, file) {
    const out = new Set();
    for (const r of (P && P.rows) || []) if (r.c === 'add' && r.file === file && r.n != null) out.add(r.n);
    return out;
  }
  // 改动区快捷键：Ctrl+Shift+D 改动、Ctrl+Shift+F 文件、Ctrl+P 转到文件；带 Alt 的不算
  function panelKey(e) {
    if (!e || !(e.ctrlKey || e.metaKey) || e.altKey) return '';
    const k = String(e.key || '').toLowerCase();
    if (e.shiftKey) return k === 'd' ? 'diff' : k === 'f' ? 'file' : '';
    return k === 'p' ? 'goto' : '';
  }
  // 弹出菜单放哪：下面放得下（或比上面宽敞）就往下，否则往上。tbh 是程序窗口自绘顶栏的高度（浏览器里是 0）：
  // 顶栏固定在最上面、层级比菜单高，往上弹时菜单顶边要落在它下面，放不下的部分在菜单里滚
  function menuPlace(top, bottom, vh, contentH, tbh) {
    const topMin = (tbh || 0) + 8, below = vh - bottom - 14, above = top - 6 - topMin;
    const down = below >= Math.min(contentH, 420) || below >= above;
    const maxH = Math.max(down ? 160 : Math.min(160, vh - topMin - 8), down ? below : above);
    return { down, maxH, top: down ? bottom + 6 : Math.max(topMin, top - 6 - Math.min(contentH, maxH)) };
  }
  // 二级菜单（选了模型再选思考强度）放哪：优先贴在主菜单右边，右边放不下放左边，两边都放不下（窄窗口）就靠右盖在主菜单上；
  // 顶边对着那一行，不越过顶栏、不出窗口底
  function subPlace(mLeft, mRight, rowTop, w, h, vw, vh, tbh) {
    const gap = 6, topMin = (tbh || 0) + 8, maxH = Math.max(120, vh - topMin - 8);
    const side = mRight + gap + w <= vw - 8 ? 'right' : mLeft - gap - w >= 8 ? 'left' : 'over';
    const left = side === 'right' ? mRight + gap : side === 'left' ? mLeft - gap - w : Math.max(8, vw - 8 - w);
    return { side, left, maxH, top: Math.max(topMin, Math.min(rowTop - 6, vh - 8 - Math.min(h, maxH))) };
  }

  // ---- 「技能与工具」页（loop-tools.js）：对照表一格怎么显示、同步从哪家拿、目录筛选、结果怎么说 ----
  const TOOL_NAMES = { claude: 'Claude', codex: 'Codex', agy: '反重力' };
  const TRUST_NAME = { official: '官方', registry: '注册表', community: '个人仓库' };
  // 一格：{ t 文字, k 样式, act 点了做什么（sync 同步过来 / open 看详情 / 空 = 点不了）, tip 悬停说明 }
  function toolCell(c) {
    const s = (c && c.status) || 'na', why = (c && c.why) || '';
    if (s === 'have') {
      if (c.conflict) return { t: '内容不同', k: 'warn', act: 'open', tip: '几家的这个 Skill 内容不一样，点开看' };
      if (c.check && c.check.ok === false) return { t: '起不来', k: 'bad', act: 'open', tip: String(c.check.error || c.check.why || '').slice(0, 300) };
      return { t: '已有', k: 'ok', act: 'open', tip: c.check && c.check.ok ? `检查过：能起来，${c.check.toolCount || 0} 个工具` : '' };
    }
    if (s === 'can') return { t: '同步', k: 'can', act: 'sync', tip: '把别家的这一条写进这家的配置' };
    if (s === 'off') return { t: '已停用', k: 'mute', act: 'open', tip: why || '点开可以重新启用' };
    if (s === 'login') return { t: '要登录', k: 'warn', act: 'open', tip: why };
    if (s === 'claudeOnly') return { t: c.slots ? '账号自带' : '只在 Claude', k: 'mute', act: '', tip: why };
    if (s === 'error') return { t: '读不了', k: 'bad', act: '', tip: why };
    return { t: '不支持', k: 'mute', act: '', tip: why };
  }
  // 同步给别家时从哪家拿：已有的几家里按 Claude → Codex → 反重力 取第一个
  const toolSource = (row) => Object.keys(TOOL_NAMES).find((t) => row && row.cells && row.cells[t] && ['have', 'login'].includes(row.cells[t].status)) || '';
  // 一行的副标题：Skill 写目录名，远程服务写地址，本机服务写启动命令
  function toolSub(row) {
    if (row.kind === 'skill') return 'Skill' + (row.dirName && row.dirName !== row.name ? ' · ' + row.dirName : '');
    if (row.kind === 'plugin') { const m = String(row.name || '').split('@')[1]; return 'Claude 插件' + (m ? ' · 来自 ' + m : ''); }
    if (row.transport === 'http') return row.url || '远程服务';
    return [row.command, ...(row.args || [])].filter(Boolean).join(' ');
  }
  // 目录：有搜索词就全目录里搜；没有就按页签分（top 精选 / reg 官方注册表）
  function catFilter(items, tab, q) {
    const s = String(q || '').trim().toLowerCase();
    return (items || []).filter((it) => (s ? [it.name, it.title, it.description, it.category, it.repo].some((f) => String(f || '').toLowerCase().includes(s))
      : tab === 'reg' ? it.trust === 'registry' : it.trust !== 'registry'));
  }
  const sameTool = (a, b) => a.kind === b.kind && String(a.name || '').toLowerCase() === String(b.name || '').toLowerCase();
  // 目录里这一条在这台机器上装没装（对照表里有同名的一行，且至少一家已有）
  const catInstalled = (item, rows) => (rows || []).some((r) => sameTool(r, item) && Boolean(toolSource(r)));
  // 能不能升级：回环装的、目录里同名条目的版本和装着的不一样 → 返回目录那一条
  function toolUpgrade(row, items) {
    if (!row || row.origin !== 'vpsc' || !row.pin) return null;
    const it = (items || []).find((x) => sameTool(x, row));
    return it && it.pin && it.pin !== row.pin ? it : null;
  }
  // ---- ⑥b 目录：分类页、三种排序、徽标、最近更新、对照表里的目录状态（验收 docs/acceptance/tools-catalog-6b.md §7 / §7a） ----
  const CAT_SORTS = [['default', '默认'], ['hot', '热门'], ['rating', '好评']];
  const CAT_KINDS = [['all', '全部'], ['mcp', '插件'], ['skill', 'Skill'], ['set', '套装']];
  const CAT_SIDES = [['official', '官方'], ['community', '社区']];
  const CAT_PAGE = 60;
  // 目录查询串：只带有值的；cat 为空 = 全部分类；q 有字时服务端在全目录里搜
  // N3 C 单 · O5 工具页「按场景找」：大众说法 → 现有分类（tools-taxonomy.js），不给 400 条逐个打标签；值写成 scn:<id>，查询时换成逗号隔开的分类
  const CAT_SCENES = [
    ['files', '整理文件', ['docs']], ['office', '文档表格', ['docs', 'data', 'work']], ['media', '图片音视频', ['media']], ['code', '写代码', ['dev', 'design']],
    ['search', '搜索查资料', ['search', 'web']], ['write', '写文章', ['write']], ['team', '办公协作', ['work']], ['life', '生活出行', ['maps']], ['money', '理财记账', ['finance']],
  ];
  const sceneOf = (v) => CAT_SCENES.find(([id]) => 'scn:' + id === v) || null;
  function catQuery(s) {
    const o = { cat: sceneOf(s.cat) ? sceneOf(s.cat)[2].join(',') : s.cat || '', kind: s.kind && s.kind !== 'all' ? s.kind : '', side: s.side || '', scope: s.scope && s.scope !== 'all' ? s.scope : '', sort: s.sort || 'default', q: String(s.q || '').trim(), offset: s.offset > 0 ? String(s.offset) : '', limit: String(s.limit || CAT_PAGE) };
    return Object.entries(o).filter(([, v]) => v).map(([k, v]) => k + '=' + encodeURIComponent(v)).join('&');
  }
  // 某一类（或全部）在当前 种类 / 官方社区 下有几条
  // 一条可以挂几个分类，「全部」不能把各类相加（会重复数）：服务端给了不重复的 all 就用它
  function catCount(counts, cat, kind, side, all) {
    if (!cat && all) { counts = { _: all }; }
    const cats = cat ? [cat] : Object.keys(counts || {});
    const kinds = kind && kind !== 'all' ? [kind] : ['mcp', 'skill', 'set'];
    let n = 0;
    for (const c of cats) for (const k of kinds) { const v = ((counts || {})[c] || {})[k] || {}; n += side ? Number(v[side]) || 0 : (Number(v.official) || 0) + (Number(v.community) || 0); }
    return n;
  }
  // 卡片徽标：[样式, 字, 悬停说明]；官方 / 热门 / 专业精选三选一，其余按条件叠加
  function catBadges(it) {
    const B = [], st = it.setup || {}, fl = it.flags || [];
    if (it.channel === 'official') B.push(['off', '官方', '厂商自己发布的']);
    else if (it.channel === 'popular') B.push(['hot', '热门', 'GitHub 上很多人在用的社区项目']);
    else if (it.channel === 'pro') B.push(['pro', '专业精选', [].concat(it.proReasons || []).join('；') || '星不多，但专业、实用']);
    else if (it.channel === 'nominated') B.push(['dim', it.scope === 'own' || it.scope === 'team' ? '自己加的' : '提名收录', '有人贴链接提名、过了体检的，不是按热度自动收的']);
    if (it.status === 'delisted') B.push(['warn', '已下架', it.reason || '']);
    if (it.status === 'notRecommended') B.push(['warn', '不推荐', it.reason || '']);
    if (st.needsLogin) B.push(['req', '要登录', '第一次用时要在浏览器里登录这家服务']);
    if (st.needsKey || (it.envKeys || []).length) B.push(['req', '要密钥', '装的时候要填 API 密钥']);
    if (st.needsApp) B.push(['req', '要装软件', '本机要先装对应的软件']);
    if (fl.includes('cookie')) B.push(['warn', '读 Cookie', '能读浏览器里的登录 Cookie']);
    if (fl.includes('unverifiedTools')) B.push(['dim', '工具列表未核对', '要登录的远程服务，装好后点「检查」会核一遍']);
    if (fl.includes('unprobed')) B.push(['dim', '没试跑过', '只查了仓库和公告，没在沙箱里真起一次']);
    if (it.scores && it.scores.imputed) B.push(['dim', '数据不全', '没有公开仓库数据，分数按同类中位数估的']);
    return B;
  }
  // 目录 / 对照表的图标：谁出的（GitHub 组织头像，取不到就用首字 + 按出品方定的底色），角上标种类
  const GH_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
  function iconOwner(it) {
    const repo = String((it && (it.repo || (it.catalog && it.catalog.repo))) || '').replace(/^https?:\/\/github\.com\//, '');
    const o = repo.split('/')[0];
    if (o && GH_LOGIN.test(o)) return { gh: o, key: o.toLowerCase() };
    const scope = ((it && it.args) || []).map(String).map((a) => a.match(/^@([a-z0-9][\w.-]*)\//i)).find(Boolean);
    if (scope) return { gh: '', key: scope[1].toLowerCase() };
    let host = ''; try { host = new URL(String(it && it.url)).hostname; } catch { /* 不是网址 */ }
    const parts = host.split('.').filter((x) => !/^(www|mcp|api|app|com|cn|net|org|io|ai|dev|co)$/.test(x));
    return { gh: '', key: (parts.pop() || String((it && (it.name || it.title)) || '?')).toLowerCase() };
  }
  function monogram(it) {
    const t = String((it && (it.title || it.name)) || '?').replace(/^[@\s]+/, '').trim();
    const han = t.match(/[一-鿿]/);
    if (han && t.indexOf(han[0]) === 0) return han[0];
    const w = t.split(/[\s/_.-]+/).filter((x) => /^[A-Za-z0-9]/.test(x));
    return w.length > 1 ? (w[0][0] + w[1][0]).toUpperCase() : (w[0] || t).slice(0, 2).replace(/^./, (c) => c.toUpperCase());
  }
  function hue(s) { let h = 0; for (const ch of String(s)) h = (h * 31 + ch.codePointAt(0)) >>> 0; return h % 360; }
  const iconKind = (it) => (it && it.kind === 'set' ? 'set' : it && it.kind === 'skill' ? 'skill' : it && it.transport === 'http' ? 'remote' : 'mcp');
  const KIND_NAME = { mcp: '插件', remote: '远程插件', skill: 'Skill', set: '套装' };
  // icons = 控制面缓存的头像（{ 出品方小写名: { type, data } }）：有就用缓存，没有才连 GitHub
  function iconInfo(it, icons) {
    const o = iconOwner(it);
    const c = o.gh && icons && Object.prototype.hasOwnProperty.call(icons, o.key) ? icons[o.key] : null;
    const cached = c && typeof c.data === 'string' && /^image\/(png|jpeg|gif|webp)$/.test(c.type) && /^[A-Za-z0-9+/]+={0,2}$/.test(c.data) ? `data:${c.type};base64,${c.data}` : '';
    return { src: cached || (o.gh ? `https://github.com/${o.gh}.png?size=72` : ''), text: monogram(it), hue: hue(o.key), kind: iconKind(it) };
  }
  // 一次刷新的变化说成一句话
  function changeText(c) {
    if (!c) return '';
    const n = (k) => (c[k] || []).length, bits = [];
    if (n('added')) bits.push('新增 ' + n('added'));
    if (n('delisted')) bits.push('下架 ' + n('delisted') + ((c.delisted || []).some((x) => /恶意|malicious/.test(String(x.level || ''))) ? '（含恶意）' : '')); // 服务端的级别是中文「严重·恶意」
    if (n('notRecommended')) bits.push('不推荐 ' + n('notRecommended'));
    if (n('upgraded')) bits.push('升级 ' + n('upgraded'));
    if (n('recat')) bits.push('改类 ' + n('recat'));
    if (n('rejected')) bits.push('没过体检 ' + n('rejected'));
    if (c.policy && c.policy.to) bits.push('收录标准更新');
    return bits.join('、') || '没有变化';
  }
  // ⑥c：收录标准按三组排（硬条件 / 进哪一栏 / 出了问题怎么处理），不认识的组放最后
  const POLICY_GROUPS = [['hard', '硬条件', '每一条都得过，官方的也一样'], ['channel', '进哪一栏', '过了硬条件之后，按这些分到官方 / 热门 / 专业精选 / 提名收录'], ['anomaly', '出了问题怎么处理', '每天复查，按严重程度分级']];
  function policyGroups(rules) {
    const L = (Array.isArray(rules) ? rules : []).filter((r) => r && typeof r.id === 'string' && r.id);
    const known = new Set(POLICY_GROUPS.map((g) => g[0]));
    const G = POLICY_GROUPS.map(([id, name, note]) => ({ id, name, note, rules: L.filter((r) => r.group === id) }));
    const rest = L.filter((r) => !known.has(r.group));
    if (rest.length) G.push({ id: 'other', name: '其他', note: '', rules: rest });
    return G.filter((g) => g.rules.length);
  }
  // 条目详情里的一句提示：只有旧版本命中公告、目录锁定的版本没事
  function advisoryText(it) {
    const A = ((it && it.advisories) || []).filter((a) => a && a.pin && a.advisory);
    if (!A.length) return '';
    const pins = [...new Set(A.map((a) => String(a.pin).slice(0, 12)))], ids = [...new Set(A.map((a) => String(a.advisory)))];
    return `旧版本 ${pins.slice(0, 3).join('、')}${pins.length > 3 ? ' 等' : ''} 有恶意公告（${ids.slice(0, 2).join('、')}${ids.length > 2 ? ' 等' : ''}）。目录锁定的版本不受影响；哪台机器装着旧版本，回环会单独处理。`;
  }
  // ⑥c 提名：范围切换、一条提名走到哪一步、体检结果逐条、问题上报的种类
  const CAT_SCOPES = [['all', '全部'], ['public', '公共'], ['team', '团队'], ['own', '我的']];
  const REPORT_KINDS = [['malicious', '像是恶意的'], ['broken', '装不上或用不了'], ['other', '其他']];
  const NOM_DONE = ['failed', 'passed', 'waiting', 'approved', 'declined'];
  const nomDone = (n) => Boolean(n && NOM_DONE.includes(n.status));
  const nomPassed = (n) => Boolean(n && ['passed', 'waiting', 'approved', 'declined'].includes(n.status)); // 体检过了（公共目录收不收是另一回事）
  // 这条提名现在该开哪个条目来装：收进公共目录的开公共那条（自家那条已撤），其余开自家那条；都没有就是装不了
  const nomOpenId = (n) => (!nomPassed(n) ? '' : n.status === 'approved' ? n.publicId || n.entryId || '' : n.entryId || '');
  // [徽标样式, 短语, 补一句]
  function nomState(n) {
    const s = n && n.status, why = (n && n.reason) || '';
    if (s === 'queued') return ['dim', '排队中', why || '前面还有别的在体检'];
    if (s === 'checking') return ['dim', '体检中', '查仓库和安全公告，再到沙箱里试跑一次'];
    if (s === 'failed') return ['warn', '没通过', why];
    if (s === 'passed') return ['pro', '已加入我的目录', ''];
    if (s === 'waiting') return ['pro', '已加入我的目录', '公共目录那边等维护者看'];
    // 提名的东西公共目录里本来就有：服务端直接结案（上架着的记 approved，下架 / 不推荐的记 declined），自家目录不留
    if (s === 'approved') return ['off', /^公共目录已有/.test(why) ? '公共目录已有' : '已收进公共目录', ''];
    if (s === 'declined' && !n.entryId) return ['warn', /^公共目录已有/.test(why) ? '公共目录已有，但现在装不了' : '没收', why];
    if (s === 'declined') return ['pro', '已加入我的目录', '公共目录没收' + (why ? '：' + why : '')];
    return ['dim', String(s || '状态未知'), why];
  }
  // 体检结果：没过的排前面；一句话总结
  function checkRows(checks) {
    const L = (Array.isArray(checks) ? checks : []).filter((c) => c && typeof c.rule === 'string').map((c) => ({ rule: c.rule, ok: c.ok === true, detail: String(c.detail || '') }));
    return [...L.filter((c) => !c.ok), ...L.filter((c) => c.ok)];
  }
  function checkSummary(checks) {
    const L = checkRows(checks), bad = L.filter((c) => !c.ok).length;
    return !L.length ? '' : bad ? `体检 ${L.length} 项，${bad} 项没过` : `体检 ${L.length} 项全过`;
  }
  // 各框条数：服务端回 { mine, review, reports } 或包在 counts 里
  function nomCounts(r) {
    const c = (r && typeof r === 'object' && (r.counts && typeof r.counts === 'object' ? r.counts : r)) || {};
    const n = (k) => (Number.isSafeInteger(c[k]) && c[k] > 0 ? c[k] : 0);
    return { mine: n('mine'), review: n('review'), reports: n('reports') };
  }
  // 试跑机器这一行怎么说：新发现的插件上架前要在维护者指定的那台机器的沙箱里真起一次
  function probeText(p) {
    if (!p || !p.name) return { text: '还没指定试跑机器：新发现的插件先留着不上架，已有的不受影响。', warn: true };
    if (!p.online) return { text: `试跑机器「${p.name}」现在不在线：新发现的插件先留着，等它上线。`, warn: true };
    if (!p.capable) return { text: `「${p.name}」没有沙箱，不能用来试跑：新发现的插件先留着，换一台带沙箱的 Linux 机器。`, warn: true };
    return { text: `新发现的插件上架前，先在「${p.name}」的沙箱里试跑一次。`, warn: false };
  }
  // 目录刷新这一行怎么说：在跑 / 上次没跑完 / 平时
  function refreshText(r) {
    if (r && r.running) return { text: '正在按收录标准重查目录，一般要几分钟，跑完会提示。', warn: false, running: true };
    if (r && r.last && r.last.ok === false) return { text: '上次刷新没跑完' + (r.last.error ? '：' + r.last.error : '') + '。', warn: true, running: false };
    return { text: '目录每天凌晨 3 点按收录标准自动刷新一次。', warn: false, running: false };
  }
  // 回环（本机控制面）的目录跟谁走：接了 VPS 就跟着 VPS 每天的刷新；没接就只有随回环带来的那一份。
  // 旧服务端不回 upstream 字段：返回 null，界面不显示这一行。fmt 把毫秒时间戳变成给人看的时间
  function syncText(r, fmt = (t) => new Date(t).toLocaleString()) {
    if (!r || typeof r.upstream !== 'boolean') return null;
    if (!r.upstream) return { text: '这台回环没接 VPS 的公共目录：目录不会自动刷新，只随回环更新变。', warn: true, howto: true };
    const when = Number.isFinite(r.pulledAt) ? `上次同步 ${fmt(r.pulledAt)}` : '还没同步过';
    // 脚本命中待人工看的条目：签「已看」只在 VPS 控制台窗口（回环只读），这里只提示去哪处理
    const scan = Number.isSafeInteger(r.scanPending) && r.scanPending > 0
      ? ` VPS 上次刷新时有 ${r.scanPending} 条因脚本命中在等人看（保留在旧版本或标不推荐），到同一页的「插件目录」卡片里逐处看过签「已看」。` : '';
    return { text: `目录跟着 VPS 每天凌晨 3 点的刷新走，本机每 6 小时同步一次（${when}）。要马上刷新，到 VPS 控制台窗口的「服务器」页点「立即刷新」。${scan}`, warn: false, howto: false };
  }
  // 变更记录里一条下架怎么说：维护者手动下架的标出来
  const delistText = (x) => `下架「${x.title}」${x.reason ? '：' + x.reason : ''}${x.by === 'owner' ? '（手动下架）' : ''}`;
  // 对照表一行的目录状态：停用（恶意）> 已下架 > 不推荐 > 有新版本；没有就 null
  function rowCatState(row) {
    if (!row) return null;
    if (row.quarantine) return { k: 'bad', t: '已停用（恶意）', tip: '命中 ' + (row.quarantine.advisory || '恶意公告') + '，回环已从配置里摘掉并备份', act: 'restore' };
    const c = row.catalog; if (!c) return null;
    if (c.status === 'delisted') return { k: 'bad', t: '已下架', tip: c.reason || '目录已下架这一条', act: 'remove' };
    if (c.status === 'notRecommended') return { k: 'warn', t: '不推荐', tip: c.reason || '', act: c.replaceWith ? 'swap' : '' };
    if (c.latestPin && row.pin && c.latestPin !== row.pin) return { k: 'up', t: '有新版本', tip: `${row.pin} → ${c.latestPin}`, act: 'upgrade' };
    return null;
  }

  // 写操作（同步 / 安装 / 移除）的结果说成一句话
  function toolResultText(r) {
    const n = (L) => [...new Set((L || []).map((x) => TOOL_NAMES[x.tool] || x.tool))].join('、');
    const bits = [], na = ((r && r.skipped) || []).filter((x) => x.status === 'na');
    if (r && (r.applied || []).length) bits.push('已写进 ' + n(r.applied));
    if (r && (r.conflicts || []).length) bits.push(n(r.conflicts) + ' 已有同名但内容不同，没有覆盖');
    if (r && (r.errors || []).length) bits.push(r.errors.map((x) => (TOOL_NAMES[x.tool] || x.tool) + '：' + x.error).join('；'));
    if (na.length) bits.push(n(na) + ' 不支持，跳过');
    return bits.join('；') || '没有需要改的';
  }
  // 检查结果说成一句话
  function checkText(c) {
    if (!c) return '还没检查';
    if (c.ok) return `能起来 · ${c.toolCount || 0} 个工具`;
    if (c.status === 'login') return '要先登录' + (c.why ? '：' + c.why : '');
    return '起不来：' + String(c.error || c.why || '原因不明').slice(0, 300);
  }

  // ---- UX-B：`/` 动作菜单、`@` 引用、↑ 翻历史（验收 docs/acceptance/loop-ux-b.md） ----
  // 光标前这一段是不是 `/xxx` 或 `@xxx`：符号在行首或空白之后，符号到光标之间没有空白；URL、路径、邮箱都不算
  function triggerAt(text, caret, ch) {
    const s = String(text || '').slice(0, caret == null ? undefined : caret);
    const m = /(^|\s)([/@])([^\s/@]*)$/.exec(s);
    if (!m || m[2] !== ch) return null;
    return { start: s.length - m[3].length - 1, q: m[3] };
  }
  // 整段输入是不是一条本地命令（`/btw 问题`、`/status`）：是就回 { name, arg }，由界面查动作表，查到的绝不发给模型
  function typedCmd(text) {
    const m = /^\/([A-Za-z][\w-]*(?::[A-Za-z][\w-]*)?)(?:\s+([\s\S]*))?$/.exec(String(text || '').trim()); // 允许 `claude:review` 这种带家名的
    return m ? { name: m[1].toLowerCase(), arg: (m[2] || '').trim() } : null;
  }
  // 动作排序：完全一致 0 > 前缀 1 > 分词前缀 2 > 名称包含 3 > 标题 / 描述包含 4 > 参数提示包含 5；有名称命中（< 4）就滤掉纯描述命中
  // 空查询只露 pinned 1–6。别名和名称同等对待。同 rank 按 pinned（有的在前）再按名称
  function actionRank(actions, q) {
    const L = (actions || []).filter((a) => a && a.slash && (!a.surfaces || a.surfaces.ui));
    const s = String(q || '').trim().toLowerCase().replace(/^\//, '');
    const pin = (a) => (a.pinned > 0 ? a.pinned : 99);
    if (!s) return L.filter((a) => a.pinned > 0).sort((a, b) => pin(a) - pin(b));
    const out = [];
    for (const a of L) {
      const names = [a.slash, ...(a.aliases || [])].map((n) => String(n).toLowerCase());
      let rank = 9;
      for (const n of names) {
        const r = n === s ? 0 : n.startsWith(s) ? 1 : n.split(/[-_]/).some((w) => w.startsWith(s)) ? 2 : n.includes(s) ? 3 : 9;
        rank = Math.min(rank, r);
      }
      if (rank === 9 && [a.title, a.desc].some((t) => String(t || '').toLowerCase().includes(s))) rank = 4;
      if (rank === 9 && String(a.argHint || '').toLowerCase().includes(s)) rank = 5;
      if (rank < 9) out.push({ a, rank });
    }
    const named = out.some((x) => x.rank < 4);
    return out.filter((x) => !named || x.rank < 4)
      .sort((x, y) => x.rank - y.rank || pin(x.a) - pin(y.a) || String(x.a.slash).localeCompare(String(y.a.slash)))
      .map((x) => x.a);
  }
  // 历史：最近的在前，去重，最多 20 条，每条 ≤ 4000 字；像令牌 / 私钥的不存
  const HIST_KEY = 'lp.hist', HIST_MAX = 20, HIST_LEN = 4000;
  const SECRET_RE = /(sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|xox[abpr]-[A-Za-z0-9-]{10,}|-----BEGIN [A-Z ]*PRIVATE KEY|eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,})/;
  const looksSecret = (t) => SECRET_RE.test(String(t || ''));
  function histPush(list, text) {
    const t = String(text || '').trim();
    const L = (Array.isArray(list) ? list : []).filter((x) => typeof x === 'string' && x !== t);
    if (!t || t.length > HIST_LEN || looksSecret(t)) return L.slice(0, HIST_MAX);
    return [t, ...L].slice(0, HIST_MAX);
  }
  // 翻历史：idx -1 = 空框；↑ 往更早走（到最早停住），↓ 往回（越过最近一条回到空框）
  function histStep(len, idx, dir) {
    if (!len) return -1;
    return dir === 'up' ? Math.min(idx + 1, len - 1) : Math.max(idx - 1, -1);
  }
  function histGet(st) { try { const v = JSON.parse((st || localStorage).getItem(HIST_KEY) || '[]'); return Array.isArray(v) ? v.filter((x) => typeof x === 'string').slice(0, HIST_MAX) : []; } catch { return []; } }
  function histSave(text, st) { try { const s = st || localStorage; s.setItem(HIST_KEY, JSON.stringify(histPush(histGet(s), text))); } catch { /* 存不了就算了 */ } }

  // ---- CM：Code / Flow 两种模式（验收 docs/acceptance/code-mode-cm.md §1、§2、§4、§5）----
  // 注意 lp.mode 已被 loop-task.js 拿去记「任务 / 对话 / 新任务」页，所以这里用 lp.appMode
  const APP_KEY = 'lp.appMode', GUIDE_KEY = 'lp.codeGuide';
  const APP_MODES = ['code', 'flow'];
  const MODE_NAME = { code: 'Code', flow: 'Flow' };
  const MODE_TIP = { code: 'Code · 直接跟 AI 说要做什么', flow: 'Flow · 派单、看板、审批' };
  // 没记过 = 第一次打开：进 Code（12-08 用户定）；记过就用上次的
  function appModeGet(st) {
    let v = null; try { v = (st || localStorage).getItem(APP_KEY); } catch { v = null; }
    if (APP_MODES.includes(v)) return v;
    // 手机里（手机壳设了 data-phone）第一次打开进 Flow：Code 的窄屏版 M2 才做，而且手机首屏要先看「需要你处理」
    return typeof document !== 'undefined' && document.documentElement?.dataset?.phone === '1' ? 'flow' : 'code';
  }
  function appModeSet(m, st) { if (!APP_MODES.includes(m)) return false; try { (st || localStorage).setItem(APP_KEY, m); } catch { return false; } return true; }
  // 一次性引导：只在 Code 模式、没看过时弹；看过（或点了不再提示）就记下
  let guideClosed = false;
  function guideDue(mode, st) { if (mode !== 'code' || (!st && guideClosed)) return false; try { return (st || localStorage).getItem(GUIDE_KEY) !== '1'; } catch { return false; } }
  function guideDone(st) { try { (st || localStorage).setItem(GUIDE_KEY, '1'); } catch { if (!st) guideClosed = true; } }
  const GUIDE_STEPS = ['在「AI 账号」里装好并登录 Claude、Codex 或反重力中的一家', '选一个要处理的文件夹', '说一句想做的事，或点示范改一改再发。在右边「更改」里看结果'];
  // Code 空白页的示范胶囊：点了只填进输入框，改改再发
  const CODE_EXAMPLES = [
    ['摸清这个文件夹', '先只看不改：摸清这个文件夹里都有什么、怎么分的，列出最要紧的几个文件'],
    ['整理文档或重命名', '帮我把这个文件夹里的文档整理一下（按类别放进子文件夹、统一改名），先列出打算怎么改，等我说可以再动手'],
    ['处理素材', '请先只看不改，列出素材的格式和时长，告诉我哪些需要降噪或调整清晰度'],
    ['定位报错', '帮我找出这个报错的原因，先别改：\n（把报错贴在这里）'],
  ];
  // Code 模式左栏：新建、搜索、定时任务、插件（下面是「最近使用」，不在这张表里）
  const CODE_NAV = [
    { id: 'new', name: '新建', kbd: 'Ctrl N' }, { id: 'search', name: '搜索', kbd: 'Ctrl K' },
    { id: 'sched', name: '定时任务', lpt: true }, { id: 'tools', name: '技能与工具', lpt: true }, // 跟 Flow 左栏同一页同一个名字
  ];
  // 「环境」下拉：本机在最前；已登记节点按在线 / 名字排；登了云端账号、又没有 Linux 节点时补一行灰的「VPS（还没接成节点）」点开给接法
  // （纯本机用户不显示，免得以为还得买台服务器；接入口在设置里）
  function envRows(nodes, { cloud = false } = {}) {
    const list = Array.isArray(nodes) ? nodes.filter((n) => n && n.name && n.name !== 'vps') : [];
    const rows = [{ id: 'local', name: '本机', sub: '这台电脑', on: true }];
    const others = list.filter((n) => n.name !== 'local-pc')
      .sort((a, b) => (Boolean(b.online) - Boolean(a.online)) || String(a.name).localeCompare(String(b.name)));
    for (const n of others) rows.push({ id: 'node:' + n.name, name: n.name, sub: (n.platform === 'linux' ? 'Linux 节点' : n.platform === 'win32' ? 'Windows 节点' : '节点') + (n.online ? '' : ' · 离线'), on: Boolean(n.online) });
    if (cloud && !others.some((n) => n.platform === 'linux')) rows.push({ id: 'vps-missing', name: 'VPS', sub: '还没接成节点', on: false, hint: true });
    return rows;
  }
  // 侧面板「+」入口菜单（截图 3、48），grp 不同的中间画分隔线；Artifacts 按验收 §3 这批不放
  const CODE_PANEL = [
    { id: 'changes', name: '更改', keys: 'Ctrl+Shift+D', grp: 1 }, { id: 'files', name: '文件', keys: 'Ctrl+Shift+F', grp: 1 },
    { id: 'side', name: '侧边对话', keys: 'Ctrl+;', grp: 2 }, { id: 'bg', name: '后台任务', keys: '', grp: 2 },
  ];
  // 侧面板标签右键（截图 38–41）：关闭 / 关闭其他 / 关闭右侧 / 关闭所有；左移 / 右移。返回新的标签顺序和该选中的那个
  function codeTabsOp(tabs, cur, id, op) {
    const L = (Array.isArray(tabs) ? tabs : []).slice(), i = L.indexOf(id);
    if (i < 0) return { tabs: L, cur };
    let out = L;
    if (op === 'close') out = L.filter((x) => x !== id);
    else if (op === 'others') out = [id];
    else if (op === 'right') out = L.slice(0, i + 1);
    else if (op === 'all') out = [];
    else if (op === 'left' || op === 'rightward') {
      const j = op === 'left' ? i - 1 : i + 1;
      if (j >= 0 && j < L.length) [L[i], L[j]] = [L[j], L[i]];
      return { tabs: L, cur };
    }
    const keep = out.includes(cur) ? cur : out.includes(id) ? id : op === 'close' ? out[Math.min(i, out.length - 1)] || '' : out[out.length - 1] || '';
    return { tabs: out, cur: keep };
  }
  // 上下文分项分两段（截图 15）：上面是占用的（彩色，进总条），下面是预留 / 空着的（灰，不进彩条）；延迟加载的不占当前上下文，百分比写「—」
  const CTX_RESERVE = /缓冲|可用|空闲|free|buffer|reserved/i, CTX_DEFER = /延迟|deferred/i;
  function codeCtxGroups(rows) {
    const used = [], rest = [];
    for (const r of Array.isArray(rows) ? rows : []) {
      const deferred = CTX_DEFER.test(r.name || ''), reserve = !deferred && CTX_RESERVE.test(r.name || '');
      (deferred || reserve ? rest : used).push({ ...r, deferred, reserve });
    }
    return { used, rest };
  }
  // 活动面板「结果」：最近一轮改动里能直接预览的成品（网页、文档、图片），删掉的不算
  const CODE_RESULT = /\.(html?|md|markdown|svg|png|jpe?g|gif|webp)$/i;
  function codeResults(s) {
    const T = (Array.isArray(s && s.turns) ? s.turns : []).filter((t) => t && Array.isArray(t.changedFiles) && t.changedFiles.length);
    const t = T[T.length - 1]; if (!t) return { turn: 0, files: [] };
    return { turn: t.n, files: t.changedFiles.filter((f) => f && f.path && f.st !== 'D' && CODE_RESULT.test(f.path)) };
  }
  // 活动面板「变更」：整个会话改过的文件，同一文件按最后一轮的状态（和后端 sessionTrackedFileList 同一算法）
  function codeChanged(s) {
    const m = new Map();
    for (const t of Array.isArray(s && s.turns) ? s.turns : []) for (const f of (t && t.changedFiles) || []) if (f && f.path) m.set(f.path, f);
    return [...m.values()];
  }
  // 状态栏额度：5 小时、本周各取剩得最少的那个窗口（反重力每家各有一对）；都认不出就拿第一个有数的。
  // 本周已经用完时 5 小时窗口先重置也没用，不给
  function quotaPair(w) {
    const L = (Array.isArray(w) ? w : []).filter((x) => x && Number.isFinite(x.left));
    const min = (re) => L.filter((x) => re.test(x.name || '')).reduce((a, x) => (!a || x.left < a.left ? x : a), null);
    const five = min(/5 小时$/), week = min(/本周$/);
    if (!five && !week) return { five: L[0] || null, week: null };
    return { five: week && week.left <= 0 ? null : five, week };
  }
  // 额度窗口离重置还有多久（状态栏用，向下取整）：<1m / 47m / 3h 54m / 6d 7h；过了或读不懂给空
  const resetMs = (at) => { const n = Number(at); return new Date(Number.isFinite(n) && n > 0 ? (n < 1e12 ? n * 1000 : n) : at).getTime(); };
  function untilText(at, now = Date.now()) {
    const ms = resetMs(at) - now; if (!(ms > 0)) return '';
    const m = Math.floor(ms / 6e4), h = Math.floor(m / 60), dd = Math.floor(h / 24);
    return dd ? `${dd}d ${h % 24}h` : h ? `${h}h ${m % 60}m` : m ? `${m}m` : '<1m';
  }
  // 倒计时下一次变字还要多久：超过 1 天按小时边界，否则按分钟边界（+1ms 落在边界之后）；过了给 Infinity
  function untilNext(at, now = Date.now()) {
    const ms = resetMs(at) - now; if (!(ms > 0)) return Infinity;
    return ms % (ms >= 864e5 ? 36e5 : 6e4) + 1;
  }
  // 额度共享缓存（12-16，借鉴 Orca）：Code 页的额度圈、底部状态栏共用一份（window.lpQuotaCache，任务页也可以接）。
  // 同一个号两次真查至少隔 ttl（默认 15 分钟）；窗口失焦 / 隐藏时不查，回来再补；手动刷新（force）不受节流。
  // 读失败但手里有旧数：照常给旧数，另记 err；「还没登录 / 自定义接口」这类不是故障的记 calm
  const QUOTA_CALM = new Set(['not_logged_in', 'custom_endpoint']);
  function quotaCache({ load, wins, ttl = 15 * 60e3, now = () => Date.now(), awake = () => true }) {
    const C = new Map(), subs = new Set();
    const emit = () => { for (const f of subs) { try { f(); } catch { /* 一个订阅出错不拦别的 */ } } };
    async function run(k, tool, slot, force) {
      const c = C.get(k) || {}; C.set(k, c);
      c.loading = true; c.tried = now();
      let q; try { q = await load(tool, slot, force); } catch (e) { q = { error: 'query_failed', detail: e && e.message }; }
      const r = wins(tool, q), ok = Boolean(r && !r.err);
      Object.assign(c, { loading: false, at: now(), err: r ? r.err || '' : '读不到额度', calm: Boolean(q && QUOTA_CALM.has(q.error)) });
      if (ok || !c.w || !c.w.length) Object.assign(c, { w: (r && r.w) || [], reached: (r && r.reached) || '', plan: (r && r.plan) || '', okAt: ok ? c.at : 0 });
      emit();
    }
    return {
      get: (tool, slot) => C.get(tool + ':' + slot) || null,
      want(tool, slot, force = false) {
        const k = tool + ':' + slot, c = C.get(k);
        if (!(c && c.loading) && (force || ((!c || now() - (c.tried || 0) >= ttl) && awake()))) run(k, tool, slot, force);
        return C.get(k) || null;
      },
      // 用掉了额度（Code 会话一轮结束）：不等节流再查一次；窗口不在前台就先记成过期，回来后第一次 want 补查
      stale(tool, slot) {
        const c = C.get(tool + ':' + slot);
        if (c) c.tried = 0;
        return this.want(tool, slot, awake());
      },
      busy: () => [...C.values()].some((c) => c.loading),
      clear() { C.clear(); emit(); },
      on(f) { subs.add(f); return () => subs.delete(f); },
    };
  }
  // Code 输入框的 / 菜单（§6c）：回环动作一组（这里能直接做的），这家 CLI 的命令一组（会话启动时报的 Skills / 命令，没有就写原因）
  // s：当前会话（没有就是还没开始）；caps：/flow/code/caps
  const CODE_ACTS = [
    { id: 'btw', title: '侧边对话：问一句，不写进会话', arg: '问题', need: 'sess' },
    { id: 'rewind', title: '回到上一条消息之前（对话和文件一起退回）', need: 'idle' },
    { id: 'model', title: '换模型' }, { id: 'effort', title: '换思考强度' },
    { id: 'permissions', title: '更改权限模式' }, { id: 'plan', title: '切到计划档：先只读、出计划', perm: 'plan' },
    { id: 'diff', title: '在侧面板看改动', need: 'sess' }, { id: 'files', title: '在侧面板看文件', need: 'sess' },
    { id: 'context', title: '看上下文用量（输入框右下角）', need: 'sess' },
    { id: 'memory', title: '查看当前仓库的工程记忆' },
    { id: 'plugin', title: '插件：看这家装了哪些，去插件页管理' }, { id: 'skills', title: '这次会话加载的 Skills', need: 'sess' },
    { id: 'rename', title: '重命名这个会话', arg: '新名字', need: 'sess' },
    { id: 'terminal', title: '在终端接着聊', need: 'idle', term: true },
    { id: 'stop', title: '停止这一轮（Esc）', need: 'running' }, { id: 'new', title: '新会话（Ctrl+N）' },
    { id: 'feedback', title: '反馈问题', bug: true },
  ];
  const CMD_SRC = { skill: 'Skill', plugin: '插件', mcp: 'MCP 提示词', file: '来自文件' };
  // list：GET /flow/code/commands 的回包（会话开始前也有）；会话里报过的 init.commands 优先，老会话退回 init.skills
  function codeCmds(exec, caps, s, hasBug, list, withMemory = false) {
    const why = (a) => {
      if (a.need === 'sess' && !s) return '开始会话后才能用';
      if (a.need === 'idle' && (!s || s.running)) return !s ? '开始会话后才能用' : '它还在做，等这一轮结束';
      if (a.need === 'running' && !(s && s.running)) return '现在没有在跑的一轮';
      if (a.id === 'rewind' && s && !(s.msgs || []).some((m) => m.role === 'user')) return '还没有发过消息';
      if (a.term && s && !s.terminal) return '这家没有终端互切';
      if (a.bug && !hasBug) return '这里用不了';
      if (a.perm) { const c = codePermCap(caps, exec, a.perm); if (!c.ok) return c.why; }
      return '';
    };
    const acts = CODE_ACTS.filter(a => a.id !== 'memory' || withMemory).map((a) => { const w = why(a); return { id: a.id, slash: a.id, title: a.title, argHint: a.arg || '', enabled: !w, why: w, group: 'loop', surfaces: { ui: true } }; });
    const taken = new Set(acts.map((a) => a.slash));
    const init = s && s.init;
    const fromInit = init && Array.isArray(init.commands) ? init.commands : null;
    const L = list && (!s || list.executor === (s.executor || exec)) ? list : null;
    const src = fromInit || (L && L.commands) || (init && Array.isArray(init.skills) ? init.skills : null) || [];
    const termSrc = (fromInit ? init.termCommands : L && L.termCommands) || [];
    const seen = new Set();
    const cli = src.filter((x) => x && x.name).map((x) => {
      const name = String(x.name).replace(/^\//, ''); if (seen.has(name)) return null; seen.add(name);
      const slash = taken.has(name) ? exec + ':' + name : name, tag = CMD_SRC[x.src] || '';
      return { id: 'cli:' + name, slash, send: '/' + name, title: (tag ? tag + ' · ' : '') + (x.desc || '这家 CLI 的命令'), src: x.src || 'cli', enabled: true, why: '', group: 'cli', surfaces: { ui: true } };
    }).filter(Boolean);
    const tw = s && s.terminal ? '只能在终端里用：先用「终端」互切过去' : '只能在终端里用，这家没有终端互切';
    const term = termSrc.filter((n) => n && !seen.has(n)).map((n) => ({ id: 'term:' + n, slash: String(n).replace(/^\//, ''), title: '这家 CLI 的命令', enabled: false, why: tw, group: 'term', surfaces: { ui: true } }));
    const cliWhy = cli.length ? '' : (L && L.why) || (!s ? (L ? '这家没报命令清单' : '正在读这家 CLI 报的命令…') : !init ? '会话启动后才知道这家有哪些命令' : '这家这次没报命令清单');
    return { acts, cli, term, cliWhy };
  }
  function codePanelKey(e) {
    if (!e || !(e.ctrlKey || e.metaKey) || e.altKey) return '';
    const k = String(e.key || '').toLowerCase();
    if (e.shiftKey && k === 'd') return 'changes';
    if (e.shiftKey && k === 'f') return 'files';
    if (!e.shiftKey && (k === ';' || e.code === 'Semicolon')) return 'side';
    if (!e.shiftKey && (k === '.' || e.code === 'Period')) return 'toggle'; // 显示 / 收起侧面板（截图 13）；Code 页里停止这一轮改用 Esc 和停止按钮
    return '';
  }
  // 右上角两块面板（截图 12–16）：没有会话时都不出现；有会话后默认都收起，点了才开，开合记在本机
  function codePanels(hasSess, st) {
    if (!hasSess) return { act: false, side: false, buttons: false };
    const g = (k) => { try { return (st || localStorage).getItem(k) === '1'; } catch { return false; } };
    return { act: g('lp.codeAct'), side: g('lp.codeSide'), buttons: true };
  }
  // 输入框底下的模型胶囊（截图 17）：「Opus 5.5 中等」；没指定模型写「Claude 默认」
  // Claude 的模型清单：CLI 不报，用 FC_MODELS（[[id, '名字（说明）'], …]，第一项空 id 是「账号默认」）；强度是 claude --effort 的 low…max
  const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
  function claudeModels(fc) {
    return (fc || []).filter((x) => x && x[0]).map(([id, name]) => ({ id, name: String(name).replace(/（.*$/, ''), note: (String(name).match(/（(.*)）/) || [])[1] || '', efforts: CLAUDE_EFFORTS.slice() }));
  }
  // 「思考强度」二级菜单的几行（照 12-09 用户给的样子）：第一行「模型默认」带「推荐」；最高档带「更耗额度」提醒（不写具体倍数，各家没公开）
  function effRows(effs) {
    return [{ v: '', name: '模型默认', badge: '推荐' }, ...effSort(effs).map((v) => ({ v, name: effName(v), ...((v === 'max' || v === 'ultra' || v === 'persistent') && { warn: '更耗额度' }) }))];
  }
  function codeModelLabel(execName, model, effort) {
    return model ? [modelName(model), effort ? effName(effort) : ''].filter(Boolean).join(' ') : (execName || '') + ' 默认';
  }

  // ---- CM 会话（接后端 CM-A，字段表 docs/acceptance/code-mode-cm-a-delivery.md）----
  // 权限四档：id 就是后端的 permMode；早先界面存过 'edits'，读出来认成 'auto-edit'
  const CODE_PERMS = [
    { id: 'ask', name: '问我', desc: '改文件、跑命令前先问你' },
    { id: 'auto-edit', name: '自动改文件', desc: '改文件不问，跑命令还问' },
    { id: 'auto', name: '自动', desc: '交给这家自己的自动模式，它觉得该问还会问' },
    { id: 'plan', name: '计划', desc: '先只读、出计划，你点了「按计划执行」再动手' },
  ];
  const codePermId = (v) => (v === 'edits' ? 'auto-edit' : CODE_PERMS.some((p) => p.id === v) ? v : 'ask');
  // 权限宽严顺序（严 → 宽）：plan > ask > auto-edit > auto；仅用于在手机菜单里做灰掉提示，放行只看电脑
  const CODE_PERM_RANK = { plan: 3, ask: 2, 'auto-edit': 1, auto: 0 };
  const codePermWider = (target, current) => CODE_PERM_RANK[codePermId(target)] < CODE_PERM_RANK[codePermId(current)];
  // 提取当前 Code 会话里已出现过的文件（最近在前、去重），供手机端 @ 引用和拇指坞使用
  function codeSessionFiles(s, viewData) {
    if (!s) return [];
    const seen = new Set(), out = [];
    const add = (p) => {
      const v = String(p || '').trim();
      if (!v || seen.has(v)) return;
      seen.add(v); out.push(v);
    };
    const turns = Array.isArray(s.turns) ? s.turns : [];
    for (let i = turns.length - 1; i >= 0; i--) {
      const t = turns[i]; if (!t) continue;
      for (const f of Array.isArray(t.changedFiles) ? t.changedFiles : []) add(f && f.path);
      const steps = Array.isArray(t.steps) ? t.steps : [];
      for (let j = steps.length - 1; j >= 0; j--) {
        const x = steps[j]; if (!x) continue;
        add(x.file);
        if (Array.isArray(x.images)) for (const im of x.images) add(im);
      }
    }
    if (s.pendingApproval && s.pendingApproval.file) add(s.pendingApproval.file);
    for (const f of Array.isArray(viewData && viewData.fileList) ? viewData.fileList : []) add(f && f.path);
    return out;
  }
  // 按文件切分统一 diff，供窄屏单栏按文件折叠查看
  function splitPatchByFile(patch) {
    const map = new Map(), raw = String(patch || '');
    if (!raw) return map;
    for (const part of raw.split(/(?=^diff --git )/m)) {
      if (!part.trim()) continue;
      const plus = /^\+\+\+ (?:b\/|"b\/)(.+?)"?$/m.exec(part);
      const minus = /^--- (?:a\/|"a\/)(.+?)"?$/m.exec(part);
      let p = '';
      if (plus && plus[1] !== '/dev/null') p = plus[1];
      else if (minus && minus[1] !== '/dev/null') p = minus[1];
      else {
        const m = /^diff --git (?:"a\/([^"]+)"|a\/(.+?)) (?:"b\/([^"]+)"|b\/(.+))$/m.exec(part);
        if (m) p = m[3] || m[4] || m[1] || m[2] || '';
      }
      if (p) map.set(p, (map.get(p) || '') + part);
    }
    return map;
  }
  // 某家某档能不能用（/flow/code/caps）：还没读到 caps 当能用（发送时后端还会校验）；不支持就写原因灰掉，不偷偷换档
  function codePermCap(caps, exec, perm) {
    const ex = caps && Array.isArray(caps.executors) ? caps.executors.find((x) => x && x.id === exec) : null;
    if (!ex) return { ok: true, why: '' };
    if (ex.available === false) return { ok: false, why: ex.unavailableReason || '这家没装或用不了' };
    const p = ex.permModes && ex.permModes[perm];
    return p && p.supported === false ? { ok: false, why: p.why || '这家不支持这一档' } : { ok: true, why: '' };
  }
  // 会话状态 → 左栏圆点和一句话；等你处理的（批准 / 回答 / 看计划）用琥珀三角
  const CODE_ST = { starting: ['正在启动', 'run'], running: ['正在运行', 'run'], waiting_approval: ['等你批准', 'wait'], waiting_question: ['等你回答', 'wait'], interrupted: ['被打断', 'bad'], disconnected: ['节点断开', 'bad'], stopped: ['已停止', 'off'], failed: ['出错了', 'bad'] };
  function codeState(b) {
    const s = b || {};
    if (s.hasPendingApproval) return { text: '等你批准', dot: 'wait', need: true };
    if (s.hasPendingQuestion) return { text: '等你回答', dot: 'wait', need: true };
    if (s.hasPendingPlan) return { text: '计划等你看', dot: 'wait', need: true };
    if (s.queueHold && s.queue?.length) return { text: '待发 ' + s.queue.length + ' 条（暂停）', dot: 'wait', need: true };
    if (s.dirMissing) return { text: s.dirStatus || '目录不在了', dot: 'off', need: false };
    const [text, dot] = CODE_ST[s.status] || (s.running ? CODE_ST.running : ['', 'ok']);
    return { text, dot, need: false };
  }
  // 任务清单（§6d）：已完成打勾、进行中空心圆、未开始虚线圆；Claude 用 in_progress，Codex 用 inProgress
  function codeTodoMark(st) {
    const s = String(st || '').toLowerCase().replace(/[\s_-]/g, '');
    return s === 'completed' || s === 'done' ? 'done' : s === 'inprogress' || s === 'active' || s === 'running' ? 'doing' : 'todo';
  }
  // 对话流按轮排（§6b）：你说的那句带着这一轮（步骤汇总、回复、问答、改动条、印章）；
  // 消息只给了最后一段（limit）时，看不到开头那句的老轮次不往后补，只补比看到的都新的（刚开跑还没回复的那一轮）
  function codeTimeline(msgs, turns) {
    const TS = Array.isArray(turns) ? turns.filter((t) => t && t.n != null) : [];
    const byN = new Map(TS.map((t) => [t.n, t])), byUser = new Map(TS.filter((t) => t.userMsgN != null).map((t) => [t.userMsgN, t]));
    const out = [], blk = new Map();
    const open = (t, user) => { const b = { kind: 'turn', user: user || null, turn: t, items: [] }; blk.set(t.n, b); out.push(b); return b; };
    for (const m of Array.isArray(msgs) ? msgs : []) {
      if (!m) continue;
      if (m.role === 'user') {
        const t = byUser.get(m.n) || (m.turnN != null ? byN.get(m.turnN) : null);
        if (t && !blk.has(t.n)) open(t, m); else out.push({ kind: 'msg', msg: m });
        continue;
      }
      const t = m.turnN != null ? byN.get(m.turnN) : null;
      if (t) (blk.get(t.n) || open(t, null)).items.push(m);
      else out.push({ kind: 'msg', msg: m });
    }
    const top = Math.max(-Infinity, ...[...blk.keys()]);
    for (const t of TS) if (!blk.has(t.n) && (!blk.size || t.n > top)) open(t, null);
    return out;
  }
  // 活动面板「上下文」（§5）：Claude 给按来源的分项（CLI 估算）；反重力 / Codex 只有按类型的真数；都没有就只写总量和原因，不自己估
  const CTX_TYPE = [['input', '输入'], ['cacheRead', '缓存命中'], ['cacheWrite', '缓存写入'], ['output', '输出'], ['thinking', '思考']];
  function codeCtx(c) {
    const x = c || {}, used = Number(x.used) || 0, max = Number(x.max) || 0;
    const pct = max > 0 ? Math.min(100, Math.round(used / max * 100)) : null;
    let rows = [], src = '';
    if (Array.isArray(x.breakdown) && x.breakdown.length) {
      rows = x.breakdown.map((b) => ({ name: String(b.label || b.id || ''), tokens: Number(b.tokens) || 0, pct: b.pct == null ? null : Number(b.pct) }));
      src = x.breakdownSource === 'cli-estimate' ? 'CLI 估算' : '';
    } else if (x.byType && typeof x.byType === 'object') {
      rows = CTX_TYPE.filter(([k]) => Number(x.byType[k]) > 0).map(([k, name]) => ({ name, tokens: Number(x.byType[k]), pct: null }));
      src = rows.length ? '按类型，CLI 报的数' : '';
    }
    return { used, max, pct, usedText: max > 0 ? `${kTok(used)} / ${kTok(max)}` : used > 0 ? kTok(used) : '', rows, src,
      why: rows.length ? '' : String(x.breakdownReason || ''), at: Number(x.updatedAt) || 0 };
  }

  // 标题旁的定时任务图标（AX 批 A2，借鉴 AionUi 空态收敛）：只有这一单真由定时任务创建才显示；绿 = 启用中、橙 = 已暂停、红 = 上次出错 / 连续失败自动关了
  // sched：/flow/schedules 里的一项；找不到（删了 / 还没读到）就不显示，不放灰色占位
  const SCHED_BAD = new Set(['failed', 'check-red', 'disconnected']); // 后端 onEnd 只把 failed 记成失败；检查类定时任务没过是 check-red
  // when：把 next（毫秒）写成「今天 09:00」这类的函数（loop-sched.js bjWhen）；没给或没下次就不写
  function schedMark(sched, when) {
    if (!sched || !sched.id) return null;
    const auto = !sched.on && (sched.fails || 0) >= 3;
    const bad = auto || (sched.fails || 0) > 0 || SCHED_BAD.has(sched.lastSt);
    const tone = bad ? 'bad' : sched.on ? 'on' : 'off';
    const st = auto ? '连续失败已自动关闭' : bad ? '上次出错' : sched.on ? '启用中' : '已暂停';
    const nx = sched.on && sched.next && typeof when === 'function' ? when(sched.next) : '';
    return { tone, tip: `由定时任务「${sched.title || sched.id}」创建 · ${st}${nx ? ' · 下次 ' + nx : ''}` };
  }

  // ---- 发送草稿箱（AX 批 A1）：主控对话 brief.queueItems / Code 会话视图 queue[] 共用 ----
  // 每行带 key（发给后端的 expect：Code 会话用 qid，主控对话用 messageKey 或 t），序号对不上后端回 409
  function draftRows(items, legacy) {
    const src = Array.isArray(items) ? items : Array.isArray(legacy) ? legacy.map((text) => ({ text })) : [];
    return src.map((x, i) => {
      const it = typeof x === 'string' ? { text: x } : x || {};
      const key = it.qid || it.messageKey || (it.t != null ? String(it.t) : undefined);
      const att = Array.isArray(it.attachments) ? it.attachments.length : 0;
      const img = Array.isArray(it.images) ? it.images.length : 0;
      const imgBytes = img ? it.images.reduce((n, r) => n + (Number(r && r.size) > 0 ? Number(r.size) : 0), 0) : 0;
      return { i, text: String(it.text || ''), ...(key !== undefined && { key }), att, img, imgBytes, model: it.model || '', effort: it.effort || '' };
    });
  }
  // 本地先挪一下（等后端回包前不跳），和后端 queue-move 同样的语义：先取出 from，再插到 to
  function draftMove(list, from, to) {
    const a = Array.isArray(list) ? list.slice() : [];
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < 0 || from >= a.length || to >= a.length) return a;
    const [x] = a.splice(from, 1); a.splice(to, 0, x);
    return a;
  }
  // 拖到第 over 行的上半 / 下半：换算成取出 from 之后的目标下标；没变返回 -1
  function draftDrop(from, over, before, len) {
    if (![from, over, len].every(Number.isInteger) || from < 0 || over < 0 || from >= len || over >= len) return -1;
    let to = before ? over : over + 1;
    if (to > from) to -= 1;
    to = Math.max(0, Math.min(len - 1, to));
    return to === from ? -1 : to;
  }
  // 键盘调序：选中一行后 Alt+↑ / Alt+↓；到头了不动（-1）
  function draftKeyMove(e, i, len) {
    if (!e || !e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return -1;
    const to = e.key === 'ArrowUp' ? i - 1 : e.key === 'ArrowDown' ? i + 1 : -1;
    return to >= 0 && to < len && to !== i ? to : -1;
  }
  const DRAFT_MODE = {
    auto: { name: '自动', tip: '这一轮说完，依次自动发下一条' },
    manual: { name: '手动', tip: '只攒着，点「立即发送」才发' },
  };
  function draftResume(count, running) {
    const when = running ? '正在进行的回复不会被打断。这一轮结束后，会依次发送。'
      : '现在没有在运行的任务。请先点一条「立即发送」，其余的会在每轮结束后依次发送。';
    return { text: `草稿箱里有 ${count} 条待发消息。${when}`, ok: '恢复自动发送', cancel: '继续暂停' };
  }
  const draftMode = (hold) => (hold ? 'manual' : 'auto');
  // 「立即发送」会停掉正在进行的回复：先确认一次，可勾「不再问」（全局记一次）
  const DRAFT_ASK_KEY = 'lp.draftSendNoAsk';
  function draftAskDue(running, st) { if (!running) return false; try { return (st || localStorage).getItem(DRAFT_ASK_KEY) !== '1'; } catch { return true; } }
  function draftAskOff(st) { try { (st || localStorage).setItem(DRAFT_ASK_KEY, '1'); } catch { /* 存不了就下次再问 */ } }

  // ---- UX-C ③ 并排侧边对话（验收 docs/acceptance/loop-ux-c3.md）：一单配一个主控对话，发的话前面自动带这一单的情况 ----
  // lp.side = { 单号: { id: 对话号, sig: 上次带过去的情况指纹, at } }；坏数据当空
  const SIDE_KEY = 'lp.side', SIDE_MAX = 200;
  function sideGet(st) {
    let o; try { o = JSON.parse((st || localStorage).getItem(SIDE_KEY) || '{}'); } catch { return {}; }
    if (!o || typeof o !== 'object' || Array.isArray(o)) return {};
    const out = {};
    for (const [k, v] of Object.entries(o)) if (v && typeof v === 'object' && typeof v.id === 'string' && v.id && v.id.length <= 120) out[k] = { id: v.id, sig: typeof v.sig === 'string' ? v.sig : '', at: Number(v.at) || 0 };
    return out;
  }
  // patch = null 删掉这一单的；超过上限按最近用过的留
  function sideSet(job, patch, st) {
    const all = sideGet(st);
    if (patch === null) delete all[job];
    else all[job] = { ...(all[job] || {}), ...patch, at: Date.now() };
    const ks = Object.keys(all);
    if (ks.length > SIDE_MAX) ks.sort((a, b) => all[a].at - all[b].at).slice(0, ks.length - SIDE_MAX).forEach((k) => delete all[k]);
    try { (st || localStorage).setItem(SIDE_KEY, JSON.stringify(all)); } catch { /* 存不了就只管这一次 */ }
    return all[job] || null;
  }
  // 日志里出错的步骤：最后 max 步，每步最多 200 字；「0 failed」这类计数不算
  const SIDE_ERR = /失败|出错|错误|拒绝|被拒|拒掉|退出码\s*[1-9]|异常|超时|没过|中断|冲突|合不进|error|fail|denied|refused|exception|timed? ?out/i;
  const SIDE_ZERO = /\b0 (failed|fail|errors?)\b|\b(fail|failed|errors?):? 0\b/i;
  function sideErrSteps(log, max = 5) {
    const L = String(log || '').split('\n').map((l) => l.trim()).filter((l) => l && SIDE_ERR.test(l) && !SIDE_ZERO.test(l));
    return L.slice(-max).map((l) => (Array.from(l).length > 200 ? Array.from(l).slice(0, 199).join('') + '…' : l));
  }
  // 验收输出的末尾：最后 lines 行、最多 chars 字（从行首截）
  function sideTail(out, lines = 30, chars = 1500) {
    let t = String(out || '').replace(/\r/g, '').replace(/\s+$/, '').split('\n').slice(-lines).join('\n');
    if (t.length > chars) { t = t.slice(-chars); const nl = t.indexOf('\n'); if (nl >= 0 && nl < t.length - 1) t = t.slice(nl + 1); }
    return t;
  }
  const sideHash = (s) => { let h = 5381; for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0; return h.toString(36); };
  // 情况指纹：状态 / 验收结果 / 改了哪些文件，三段分开记，好知道哪段变了
  // info = { id, title, status（中文名）, executor（名字）, cwd, files: [路径], error, verify: { cmd, code, out } | null, log }
  const sideVer = (v) => (!v || !v.cmd ? '' : v.code === undefined || v.code === null ? 'none' : String(v.code));
  const sideSig = (i) => [i.status || '', sideVer(i.verify), sideHash((i.files || []).join('\n'))].join('|');
  function sideVerLines(v, tail) {
    if (!v || !v.cmd) return [];
    if (v.code === undefined || v.code === null) return [`验收：${v.cmd} · 还没跑`];
    if (v.code === 0) return [`验收：${v.cmd} · 通过`];
    const t = tail ? sideTail(v.out) : '';
    return [`验收：${v.cmd} · 没过，退出码 ${v.code}`].concat(t ? ['验收输出末尾：', '```', t, '```'] : []);
  }
  const sideFiles = (f) => (f.length ? [`改了 ${f.length} 个文件：${f.slice(0, 12).join('、')}${f.length > 12 ? ' 等' : ''}`] : []);
  const SIDE_OPEN = { first: '〔这一单的情况，界面自动附上〕', delta: '〔这一单有变化，界面自动附上〕' }, SIDE_END = '〔情况到此〕';
  // 第一句：标题行（后端拿它当对话标题）+ 情况 + 你的话
  function sideFirst(i, q) {
    const files = i.files || [], errs = sideErrSteps(i.log);
    const meta = [`状态：${i.status || '未知'}`, i.executor ? `执行者：${i.executor}` : '', i.cwd ? `目录：${i.cwd}` : ''].filter(Boolean).join(' · ');
    const body = [meta, ...sideFiles(files), ...sideVerLines(i.verify, true), ...(i.error ? [`出错：${i.error}`] : []),
      ...(errs.length ? ['日志里出错的步骤：', ...errs.map((x) => '- ' + x)] : []),
      `执行者完整回复、改动和日志用 job_status 查 ${i.id}。`];
    return [`问这一单：「${i.title || i.id}」（单号 ${i.id}）`, SIDE_OPEN.first, ...body, SIDE_END, String(q || '')].join('\n');
  }
  // 后面几句：情况变了才带（状态一行；验收变了带验收，没过带末尾输出；文件变了带文件；出错了带出错和日志步骤）
  function sideNext(prev, i, q) {
    const now = sideSig(i);
    if (!prev || prev === now) return String(q || '');
    const [ps, pv, pf] = String(prev).split('|'), [, nv, nf] = now.split('|');
    const vch = pv !== nv, fch = pf !== nf, errs = vch || ps !== (i.status || '') ? sideErrSteps(i.log) : [];
    const body = [`状态：${i.status || '未知'}`, ...(vch ? sideVerLines(i.verify, true) : []), ...(fch ? (i.files || []).length ? sideFiles(i.files) : ['现在没有改动的文件'] : []),
      ...(i.error && ps !== (i.status || '') ? [`出错：${i.error}`] : []), ...(errs.length ? ['日志里出错的步骤：', ...errs.map((x) => '- ' + x)] : [])];
    return [SIDE_OPEN.delta, ...body, SIDE_END, String(q || '')].join('\n');
  }
  // 显示时拆开：{ head: 标题行, kind: 'first' | 'delta', ctx: 情况正文, q: 你的话 }；不是这种格式的 kind 为空、q 原样
  function sideParse(text) {
    const s = String(text || ''), m = /^(问这一单：[^\n]*\n)?(〔这一单的情况，界面自动附上〕|〔这一单有变化，界面自动附上〕)\n([\s\S]*?)\n〔情况到此〕(?:\n|$)/.exec(s);
    if (!m) return { head: '', kind: '', ctx: '', q: s };
    return { head: (m[1] || '').trim(), kind: m[2] === SIDE_OPEN.first ? 'first' : 'delta', ctx: m[3], q: s.slice(m[0].length) };
  }

  // ---- 反馈问题（AX 批 A4）：当前页 → 报障包的 route / 模块 / 单号；后端按 route ∪ route_submit ∪ module 取摘要 ----
  const BUG_MODULES = [['', '只要全局信息'], ['job', '任务'], ['chat', '主控对话'], ['code', 'Code 会话'], ['node', '节点'], ['sched', '定时任务']];
  const BUG_NAV = { dispatch: 'job', board: 'job', team: 'job', auto: 'job', rules: 'job', sched: 'sched', nodes: 'node' };
  // st：{ app: 'code'|'flow', page: S.page, mode: LPT.mode, nav: 左栏高亮的那一项, job, chat }
  function bugRoute(st) {
    const s = st || {};
    if (s.app === 'code' || s.mode === 'code') return { route: 'code' };
    if (s.mode === 'task' && s.job) return { route: 'job', job: String(s.job) };
    if (s.mode === 'chat' && s.chat) return { route: 'chat', chat: String(s.chat) };
    const r = BUG_NAV[s.mode] || BUG_NAV[s.nav] || '';
    return r ? { route: r } : { route: '' };
  }
  const bugModule = (open) => (open && BUG_MODULES.some(([v]) => v && v === open.route) ? open.route : '');
  // 打开时 / 提交时各记一次：单号以提交时为准（中途换了页），两次的路由都带上；空的不发
  function bugQuery(open, submit, mod) {
    const o = open || {}, s = submit || {}, q = {};
    if (o.route) q.route = o.route;
    if (s.route) q.route_submit = s.route;
    if (mod && BUG_MODULES.some(([v]) => v === mod)) q.module = mod;
    for (const k of ['job', 'chat', 'code']) { const v = s[k] || o[k]; if (v) q[k] = String(v); }
    return q;
  }
  // UTF-8 字节数（测试的 vm 环境里没有 TextEncoder）
  const bugSize = (text) => { const n = unescape(encodeURIComponent(String(text || ''))).length; return n < 1024 ? n + ' B' : (n / 1024).toFixed(1) + ' KB'; };
  // 附件大小：字节 → 「820 B / 12 KB / 3.4 MB」；没有大小（老消息）给空串
  const byteText = (n) => { n = Number(n); if (!(n > 0)) return ''; if (n < 1024) return Math.round(n) + ' B'; if (n < 1048576) return (n < 10240 ? (n / 1024).toFixed(1) : Math.round(n / 1024)) + ' KB'; return (n / 1048576).toFixed(1) + ' MB'; };

  // C12 防休眠开关旁的状态胶囊：开着且有单在跑才真的在拦空闲睡眠
  function awakeState(on, running) {
    const n = Math.max(0, Math.floor(Number(running) || 0));
    if (!on) return { cls: '', text: '关着' };
    return n ? { cls: 'pos', text: `正在生效 · ${n} 单在跑` } : { cls: '', text: '开着 · 有单在跑时才起作用' };
  }

  // C13 三分钟跑通第一单：四步按真实状态打勾；打过的勾记在本机（lp.onboard）不倒退，四步齐了或点了「不用了」就不再出
  const OB_KEY = 'lp.onboard', OB_STEPS = ['install', 'model', 'project', 'first'];
  const OB_LIVE = new Set(['queued', 'preparing', 'running', 'verifying', 'settling', 'applying']);
  // 浏览器可能允许读却因空间不足不允许写。此时本窗口仍要记住勾选和收起操作。
  let obInMemory;
  function obGet(st) {
    if (!st && obInMemory) return { done: [...obInMemory.done], off: obInMemory.off };
    try {
      const o = JSON.parse((st || localStorage).getItem(OB_KEY) || '{}');
      if (!o || typeof o !== 'object' || Array.isArray(o)) return { done: [], off: false };
      return { done: Array.isArray(o.done) ? OB_STEPS.filter((k) => o.done.includes(k)) : [], off: o.off === true };
    } catch { return { done: [], off: false }; }
  }
  function obSet(v, st) {
    const state = { done: OB_STEPS.filter((k) => Array.isArray(v?.done) && v.done.includes(k)), off: v?.off === true };
    try {
      (st || localStorage).setItem(OB_KEY, JSON.stringify(state));
      if (!st) obInMemory = undefined;
    } catch { if (!st) obInMemory = state; }
  }
  // node：本机节点接口的结果（undefined = 读取中，{ failed } = 读不到）；hasProj：本机节点有没有项目；jobs：单子列表；saved：obGet()
  // Code 会话跑完一轮也算「跑通第一单」：记进同一份上手状态，Flow 的清单跟着打勾
  function obFirstDone(st) { const o = obGet(st); if (o.done.includes('first')) return false; obSet({ done: [...o.done, 'first'], off: o.off }, st); return true; }
  // Code 空白页顶上的紧凑 3 步：连上模型 → 选文件夹 → 说一句话；三步都好了就不显示
  function obCode(node, hasDir, saved) {
    // 按量 API 和 Flow 上一次连过的账号未必能在当前 Code 会话用。
    const checks = Object.fromEntries(Object.entries(node?.checks || {}).filter(([k]) => ['claude', 'codex', 'agy'].includes(k)));
    const r = obSteps(node && { checks, failed: node.failed }, true, [], { done: (saved?.done || []).filter((k) => k === 'first') });
    const steps = [{ k: 'model', t: '连上模型', done: r.steps[1].done, state: r.steps[1].state }, { k: 'dir', t: '选文件夹', done: Boolean(hasDir) }, { k: 'first', t: '说一句话', done: r.steps[3].done }];
    return { steps, show: !(saved && saved.off) && !steps.every((s) => s.done) };
  }
  function obSteps(node, hasProj, jobs, saved) {
    const seen = new Set((saved && saved.done) || []), list = Array.isArray(jobs) ? jobs.filter(Boolean) : [];
    const checks = (node && !node.failed && node.checks) || {};
    // 按量 API（自带 Key）靠 OpenCode 跑：只填了 Key、明确没装 OpenCode 时还不算连上（AI 账号页会写「还差一步」）；
    // 回环自动下载的 OpenCode 下好了就算（节点重新检测前也算），没下好时这一步给「现在下载」按钮（state = 'oc'）
    const dl = node && !node.failed && node.opencodeDl, dlReady = Boolean(dl && dl.state === 'ready');
    const ocMissing = Boolean(checks.opencode && checks.opencode.installed === false) && !dlReady;
    const keyed = Boolean(node && !node.failed && node.gateway && node.gateway.state === 'running');
    const model = Object.values(checks).some((c) => c && c.installed && c.loggedIn) || (keyed && !ocMissing);
    const wait = list.find((j) => waiting(j.status)), run = list.find((j) => OB_LIVE.has(j.status));
    const raw = { install: true, model, project: Boolean(hasProj), first: list.some((j) => j.status === 'applied' || (j.mode === 'read' && j.status === 'done')) };
    const steps = OB_STEPS.map((k) => ({ k, done: Boolean(raw[k] || seen.has(k)) }));
    steps[1].state = steps[1].done ? 'ok' : node === undefined ? 'loading' : node && node.failed ? 'err' : keyed && ocMissing && dl && dl.supported ? 'oc' : 'todo';
    if (steps[1].state === 'oc') steps[1].dl = { state: dl.state, got: dl.got || 0, size: dl.size || 0 };
    steps[3].state = steps[3].done ? 'ok' : wait ? 'wait' : run ? 'run' : 'todo';
    if (!steps[3].done && (wait || run)) {
      steps[3].job = (wait || run).id;
      steps[3].status = (wait || run).status;
    }
    const done = steps.filter((s) => s.done).map((s) => s.k);
    return { steps, n: done.length, all: done.length === OB_STEPS.length, done, changed: done.some((k) => !seen.has(k)) };
  }

  // 第 10 批 ③ #12 页内查找：segs = 对话里的文字段 [{ t: 文字, b: 所在块的编号 }]，同一块里相邻几段拼起来找（跨 <code> 这类行内元素也能找到），
  // 不跨块（上一条消息末尾 + 下一条开头拼不出假命中）；不分大小写，原样找（不当正则）。返回每处的起止：段号 + 段内偏移；最多 max 处
  function findHits(segs, q, max = 1000) {
    const needle = String(q || ''), out = { hits: [], more: false };
    if (!needle || !Array.isArray(segs)) return out;
    const nl = needle.toLowerCase();
    let i = 0;
    while (i < segs.length) {
      const starts = []; let j = i, text = '';
      while (j < segs.length && (j === i || (segs[j] || {}).b === (segs[i] || {}).b)) { starts.push(text.length); text += String((segs[j] || {}).t ?? ''); j++; }
      const low = text.toLowerCase(), same = low.length === text.length && nl.length === needle.length; // 个别字母小写后变长：退回区分大小写
      const hay = same ? low : text, nd = same ? nl : needle;
      for (let at = hay.indexOf(nd); at >= 0; at = hay.indexOf(nd, at + nd.length)) {
        if (out.hits.length >= max) { out.more = true; return out; }
        const end = at + nd.length;
        let s = 0, e = 0;
        for (let k = 0; k < starts.length; k++) { if (starts[k] <= at) s = k; if (starts[k] < end) e = k; }
        out.hits.push({ s: i + s, o: at - starts[s], e: i + e, eo: end - starts[e] });
      }
      i = j;
    }
    return out;
  }
  // 查找条上的计数：没输入不写，没命中「没找到」，超了上限「1000+」
  const findCount = (cur, n, more) => (n ? `${cur + 1} / ${n}${more ? '+' : ''}` : '没找到');
  // 下一处 / 上一处，到头绕回
  const findStep = (cur, n, dir) => (n ? ((cur + (dir < 0 ? -1 : 1)) % n + n) % n : -1);

  // 跳点器：items = 每句「你说的」{ n, top（在整段对话里的像素位置）, text, chap }；total = 对话总高；h = 竖条高；
  // 超过 4 句才出。刻度按比例排，挤在一起时至少隔 gap 像素，放不下就均匀铺开。cur = 当前所在那一轮的下标
  function railMarks(items, total, h, cur = -1, gap = 6) {
    if (!Array.isArray(items) || items.length <= 4 || !(h > 0)) return [];
    const T = Math.max(1, Number(total) || 1), n = items.length;
    const ys = items.map((it) => Math.max(0, Math.min(1, (Number(it.top) || 0) / T)) * h);
    for (let i = 1; i < n; i++) ys[i] = Math.max(ys[i], ys[i - 1] + gap);
    if (ys[n - 1] > h) {
      ys[n - 1] = h;
      for (let i = n - 2; i >= 0; i--) ys[i] = Math.min(ys[i], ys[i + 1] - gap);
      if (ys[0] < 0) for (let i = 0; i < n; i++) ys[i] = n > 1 ? (h * i) / (n - 1) : 0;
    }
    return items.map((it, i) => {
      const t = String(it.text || '').replace(/\s+/g, ' ').trim();
      return { n: it.n, y: Math.round(ys[i] * 10) / 10, chap: Boolean(it.chap), cur: i === cur, label: `第 ${i + 1} 轮 · ${t.length > 40 ? t.slice(0, 40) + '…' : t || '（图片或附件）'}` };
    });
  }
  // 当前在哪一轮：视口上方三分之一那条线以上最后一句（都在下面就是 -1）
  function railCur(tops, line) {
    let c = -1;
    (tops || []).forEach((t, i) => { if (Number(t) <= line) c = i; });
    return c;
  }

  // 自绘弹窗和窄屏侧栏共用。每次重新找，避免异步刷新后焦点落到已移除的按钮。
  function trapTab(e, box) {
    if (!box || e.key !== 'Tab') return;
    const all = [...box.querySelectorAll('button, a[href], input, textarea, select, summary, [tabindex]')]
      .filter(el => el.tabIndex >= 0 && !el.disabled && !el.closest('[hidden], [inert]') && el.getClientRects().length);
    const i = all.indexOf(document.activeElement);
    if (i === -1 || (e.shiftKey ? i === 0 : i === all.length - 1)) {
      e.preventDefault();
      (e.shiftKey ? all[all.length - 1] : all[0])?.focus();
    }
  }

  // ---- 审批风险说明（O5 / U10，纯规则，不调 AI）：返回 { level: 'read'|'write'|'high', label, text } ----
  const HIGH_CMD_RE = /\b(?:rm\s+-[a-z]*[rf]|rmdir|del\s+\/[sfq]|remove-item|sudo|chmod|chown|mkfs|format\b|dd\s+if=|shutdown|reboot|killall|pkill|npm\s+publish|docker\s+(?:rm|rmi|system\s+prune)|reg\s+(?:add|delete)|setx)\b|\bgit\s+(?:push|reset\s+--hard|clean\s+-[a-z]*f|branch\s+-D|rebase|checkout\s+--)\b|(?:curl|wget)\b[^|]*\|\s*(?:sh|bash|zsh|pwsh|powershell)\b|\b(?:drop\s+table|delete\s+from|truncate\s+table)\b/i;
  const SENSITIVE_PATH_RE = /(?:^|[\\/.\s"'：:(\[=])(?:\.env(?:\.|[\s"'：:)\],;]|$)|\.(?:ssh|aws|gnupg|claude|codex|gemini)(?:[\\/]|[\s"'：:)\],;]|$)|credentials\.json|id_rsa|id_ed25519|etc[\\/](?:passwd|shadow|sudoers)|windows[\\/]system32)/i;
  const READ_TOOL_RE = /^(?:read|read_file|view|view_file|cat|ls|list|list_dir|glob|grep|grep_search|find|find_by_name|search|web_?search|web_?fetch|fetch|stat|ffprobe|inspect)$/i;
  const EXEC_TOOL_RE = /^(?:bash|sh|zsh|shell|cmd|powershell|pwsh|terminal|exec|execute|run|run_command|execute_command|command)$/i;
  const EDIT_TOOL_RE = /^(?:edit|write|create|patch|replace|multi_edit|str_replace|edit_file|write_file|create_file|notebook_edit|apply_patch|write_to_file|replace_file_content)$/i;
  const DELETE_TOOL_RE = /^(?:delete|remove|rm|unlink|delete_file|remove_file)$/i;
  const MOVE_TOOL_RE = /^(?:move|mv|rename|move_file|rename_file)$/i;
  const READ_CMD_RE = /^\s*(?:ls|dir|pwd|cat|head|tail|wc|stat|file|which|where|type|echo|printf|find|rg|grep|ag|fd|tree|ffprobe|git\s+(?:status|diff|log|show|branch(?:\s+-[alv]+)?|rev-parse))\b/i;
  const WRITE_CMD_OP_RE = /(?:^|[^0-9])>>?|(?:\||;|\&\&)\s*(?:tee|rm|mv|cp|mkdir|touch|chmod|chown|git\s+(?:add|commit|push|reset|checkout|clean))|\s-(?:i\b|-in-place\b)/i;
  function approvalRisk(a) {
    const kind = String((a && a.kind) || '').trim().toLowerCase();
    const tool = String((a && a.tool) || '').trim();
    const hasCmd = Boolean(a && a.command && String(a.command).trim());
    const cmd = String((a && (a.command || a.detail)) || '').trim();
    const file = String((a && a.file) || '').trim();
    const all = [cmd, file, (a && a.title) || ''].join(' ');
    if (HIGH_CMD_RE.test(cmd) || SENSITIVE_PATH_RE.test(all)) {
      return { level: 'high', label: '高影响', text: '可能删除内容、改写历史或涉及敏感位置，请看清再批准' };
    }
    if (kind === 'delete' || (!hasCmd && tool && DELETE_TOOL_RE.test(tool))) {
      return { level: 'high', label: '删除', text: '会删除文件或目录，请看清再批准' };
    }
    const writeKind = kind === 'edit' || kind === 'create' || kind === 'move';
    const isReadTool = Boolean(tool && READ_TOOL_RE.test(tool) && !cmd && !writeKind && kind !== 'execute' && kind !== 'run');
    const isReadCmd = Boolean(cmd && READ_CMD_RE.test(cmd) && !WRITE_CMD_OP_RE.test(cmd) && !writeKind);
    if (isReadTool || isReadCmd) {
      return { level: 'read', label: '只读', text: '只查看内容，不会改动文件' };
    }
    if (kind === 'move' || (!hasCmd && tool && MOVE_TOOL_RE.test(tool))) {
      return { level: 'write', label: '移动文件', text: '会移动或重命名文件，请看清再批准' };
    }
    if (kind === 'execute' || kind === 'run' || hasCmd || (tool && EXEC_TOOL_RE.test(tool))) {
      return { level: 'write', label: '运行命令', text: '会在电脑上运行这条命令，请看清再批准' };
    }
    if (kind === 'edit' || kind === 'create' || (tool && EDIT_TOOL_RE.test(tool)) || (file && !cmd)) {
      return { level: 'write', label: '会改文件', text: '会修改或新建文件夹里的内容' };
    }
    return { level: 'write', label: '需要确认', text: '会执行这项操作，请看清再批准' };
  }
  function jobRiskLevel(d) {
    if (!d) return { level: 'read', label: '只读', text: '不会改动原文件夹里的文件' };
    const files = Array.isArray(d.fileList) ? d.fileList : [];
    const n = files.length || Number(d.files) || 0;
    const realRisks = (d.risk || []).filter((r) => !/^未自动检查/.test(String(r)));
    const hasDel = files.some((f) => f && f.st === 'D');
    const lines = files.reduce((s, f) => s + (Number(f.add) || 0) + (Number(f.del) || 0), 0);
    const verifyBad = d.verifyResult && d.verifyResult.code !== 0;
    if (d.hardBlock || d.status === 'conflict' || d.basicCheck?.ok === false || d.previewCut || realRisks.length || hasDel || verifyBad || n > 10 || lines > 300) {
      return { level: 'high', label: '高影响', text: '改动较多、含删除或风险提醒，请核对文件后再批准' };
    }
    if (d.mode === 'read' || !n) {
      return { level: 'read', label: '只读', text: '不会改动原文件夹里的文件' };
    }
    return { level: 'write', label: '会改文件', text: `批准后会把这 ${n} 个文件的改动合进文件夹` };
  }

  function toolPlainDesc(row, cat) {
    const desc = String((cat && cat.description) || (row && row.description) || '').trim();
    if (desc) return desc;
    if (row && row.kind === 'skill') return '给 AI 加上一项固定办事流程';
    if (row && row.kind === 'plugin') return '给 Claude 加上一组扩展功能';
    if (row && row.transport === 'http') return '让 AI 连接这个外部服务读取或操作数据';
    return '让 AI 调用这个小工具完成特定任务';
  }
  function jobSourceLabel(job, nodes, localExec) {
    const raw = String((job && job.node) || '').trim();
    if (!raw) return '未记录';
    const list = Array.isArray(nodes) ? nodes : [];
    const hit = list.find((n) => n && n.name === raw);
    if (raw === 'local-pc' || (hit && hit.local)) return '这台电脑';
    if (raw === 'vps') return localExec === true ? '远端（VPS）' : '未记录';
    return '远端 · ' + raw;
  }

  // ④-8 详情页底部补充框：纯规则判断输入是否和原单看起来无关（不调模型）
  const FOLLOW_START_RE = /^(?:\/|再|接着|继续|顺便|还有|刚才|这一单|这单|上面|前面|这里|改成|换成|去掉|加上|补上|不对|错了|不够|太|漏了|重新|重试|补充|还是|把上面|把刚才|把这)/;
  const NEW_TASK_CUE_RE = /(?:新建一个|另开一个|开个新任务|换个任务|帮我写一份|帮我写个|帮我做个|帮我整理|帮我查一下|另外帮我)/;
  const STOP_TOKENS = new Set(['一下', '这个', '那个', '帮我', '请你', '需要', '可以', '进行', '处理', '文件', '内容', '问题', '地方', '怎么', '什么', '我们', '现在', '已经', '没有', '一个', '一些', '然后', '如果', '但是', '因为', '所以', '把这', '给我', '看看', 'the', 'and', 'for', 'with', 'this', 'that', 'from', 'have']);
  function topicTokens(text) {
    const s = String(text || '').toLowerCase();
    const out = new Set();
    for (const m of s.matchAll(/[a-z0-9_.-]{3,}/g)) if (!STOP_TOKENS.has(m[0])) out.add(m[0]);
    for (const m of s.matchAll(/[\u4e00-\u9fa5]{2,}/g)) {
      const seg = m[0];
      for (let i = 0; i <= seg.length - 2; i++) {
        const bg = seg.slice(i, i + 2);
        if (!STOP_TOKENS.has(bg)) out.add(bg);
      }
    }
    return out;
  }
  function looksUnrelated(draft, origTitle, origPrompt) {
    const text = String(draft || '').trim();
    if (text.length < 6 || FOLLOW_START_RE.test(text)) return false;
    const orig = `${origTitle || ''} ${origPrompt || ''}`.trim();
    if (!orig) return false;
    const a = topicTokens(text), b = topicTokens(orig);
    let overlap = 0;
    for (const t of a) if (b.has(t)) { overlap++; break; }
    if (overlap > 0) return false;
    if (NEW_TASK_CUE_RE.test(text)) return true;
    return text.length >= 10 && a.size >= 3 && b.size >= 2;
  }

  const escText = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  // U12 + D2：暖灰骨架占位（支持预设形态或行数，保留 role="status"、aria-busy、aria-label 与读屏文字）
  const SKEL_WIDTHS = [58, 90, 46, 82, 66, 74, 52, 86];
  function skel(kind = 'lines', label = '读取中…') {
    const text = String(label || '读取中…');
    const aria = text.replace(/…+$/, '') || '读取中';
    const sr = `<span class="lp-sr">${escText(text)}</span>`;
    const attr = `role="status" aria-busy="true" aria-label="${escText(aria)}"`;
    if (typeof kind === 'number') {
      const n = Math.max(1, Math.min(8, Math.round(kind) || 3));
      const bars = Array.from({ length: n }, (_, i) => `<span class="lp-skel${i === 0 ? ' lg' : ''}" style="width:${SKEL_WIDTHS[i % SKEL_WIDTHS.length]}%" aria-hidden="true"></span>`).join('');
      return `<div class="lp-skel-g" ${attr}>${sr}${bars}</div>`;
    }
    if (kind === 'chat') {
      return `<div class="lp-skel-g lp-skel-chat" ${attr}>${sr}<span class="lp-skel lp-skel-q" aria-hidden="true"></span><span class="lp-skel" style="width:86%" aria-hidden="true"></span><span class="lp-skel" style="width:72%" aria-hidden="true"></span><span class="lp-skel" style="width:54%" aria-hidden="true"></span></div>`;
    }
    if (kind === 'chart') {
      const hs = [34, 58, 42, 76, 62, 48, 84, 54, 38, 68];
      return `<div class="lp-skel-g" ${attr}>${sr}<div class="lp-skel-bars" aria-hidden="true">${hs.map((h) => `<span class="lp-skel" style="height:${h}%"></span>`).join('')}</div><span class="lp-skel" style="width:36%" aria-hidden="true"></span></div>`;
    }
    if (kind === 'inline') {
      return `<span class="lp-skel-g lp-skel-in" ${attr}>${sr}<span class="lp-skel" style="width:120px" aria-hidden="true"></span></span>`;
    }
    if (kind === 'task') {
      return `<div class="lp-skel-g lp-skel-task" ${attr}>${sr}<span class="lp-skel lg" style="width:46%" aria-hidden="true"></span><span class="lp-skel" style="width:88%" aria-hidden="true"></span><span class="lp-skel" style="width:76%" aria-hidden="true"></span><span class="lp-skel" style="width:62%" aria-hidden="true"></span></div>`;
    }
    if (kind === 'panel') {
      return `<div class="lp-skel-g lp-skel-panel" ${attr}>${sr}<span class="lp-skel lg" style="width:42%" aria-hidden="true"></span><span class="lp-skel" style="width:88%" aria-hidden="true"></span><span class="lp-skel" style="width:64%" aria-hidden="true"></span></div>`;
    }
    if (kind === 'list') {
      return `<div class="lp-skel-g lp-skel-list" ${attr}>${sr}<span class="lp-skel" style="width:78%" aria-hidden="true"></span><span class="lp-skel" style="width:64%" aria-hidden="true"></span><span class="lp-skel" style="width:84%" aria-hidden="true"></span></div>`;
    }
    return `<div class="lp-skel-g" ${attr}>${sr}<span class="lp-skel lg" style="width:58%" aria-hidden="true"></span><span class="lp-skel" style="width:90%" aria-hidden="true"></span><span class="lp-skel" style="width:46%" aria-hidden="true"></span></div>`;
  }

  // D3：回看时不抢滚动，底部居中浮出「N 条新动态 ↓」；离底 <= threshold (80px) 自动跟到底
  function codeFeedKeys(s) {
    if (!s) return [];
    const keys = [];
    const msgs = Array.isArray(s.msgs) ? s.msgs : [];
    for (let i = 0; i < msgs.length; i++) {
      const m = msgs[i];
      if (m) keys.push('m:' + (m.n ?? ('i' + i)));
    }
    for (const t of Array.isArray(s.turns) ? s.turns : []) {
      if (!t) continue;
      const steps = Array.isArray(t.steps) ? t.steps : [];
      for (let i = 0; i < steps.length; i++) {
        const x = steps[i];
        if (x) keys.push('s:' + (t.n ?? '') + ':' + (x.id ?? ('i' + i)));
      }
    }
    if (s.pendingApproval) keys.push('pa:' + (s.pendingApproval.aid || s.pendingApproval.reqId || s.pendingApproval.id || '1'));
    if (s.pendingQuestion) keys.push('pq:' + (s.pendingQuestion.qid || s.pendingQuestion.reqId || s.pendingQuestion.id || '1'));
    return keys;
  }
  function followScroll(opts = {}) {
    const threshold = Number.isFinite(opts.threshold) ? opts.threshold : 80;
    let pad = opts.pad || null;
    let pill = opts.pill || null;
    let seen = null;
    let unread = 0;
    let settling = false;
    let settleTop = 0;
    let settleTimer = 0;
    let boundPad = null;
    let boundPill = null;

    const dist = (el) => {
      if (!el) return 0;
      const sh = Number(el.scrollHeight) || 0, st = Number(el.scrollTop) || 0, ch = Number(el.clientHeight) || 0;
      return Math.max(0, sh - st - ch);
    };
    const atBottom = (el = pad) => dist(el) <= threshold;
    const reduced = () => Boolean(typeof window === 'object' && window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

    function paintPill() {
      if (!pill) return;
      if (unread > 0) {
        const txt = `${unread} 条新动态 ↓`;
        if (pill.textContent !== txt) pill.textContent = txt;
        pill.hidden = false;
      } else {
        pill.hidden = true;
        if (pill.textContent) pill.textContent = '';
      }
    }
    function clearSettle() {
      settling = false;
      settleTop = 0;
      if (settleTimer) { clearTimeout(settleTimer); settleTimer = 0; }
    }
    function onScroll() {
      if (!pad) return;
      const st = Number(pad.scrollTop) || 0;
      if (atBottom(pad)) {
        clearSettle();
        if (unread > 0) { unread = 0; paintPill(); }
      } else if (settling && st < settleTop) {
        clearSettle();
      } else if (settling) {
        settleTop = st;
      }
    }
    function jumpToBottom(smooth = true) {
      if (!pad) return;
      unread = 0;
      paintPill();
      const top = Number(pad.scrollHeight) || 0;
      if (smooth && !reduced() && typeof pad.scrollTo === 'function') {
        clearSettle();
        settleTop = Number(pad.scrollTop) || 0;
        pad.scrollTo({ top, behavior: 'smooth' });
        if (!atBottom(pad)) {
          settling = true;
          if (typeof setTimeout === 'function') settleTimer = setTimeout(() => { settling = false; settleTimer = 0; }, 350);
        }
      } else {
        clearSettle();
        pad.scrollTop = top;
      }
    }
    // 胶囊点完就隐藏，焦点不能掉到页面上：交回给调用方（Code 会话交给输入框）
    function onPillClick() { jumpToBottom(true); if (typeof opts.onJump === 'function') opts.onJump(); }
    function bind(nextPad, nextPill) {
      if (nextPad && nextPad !== boundPad) {
        if (boundPad && typeof boundPad.removeEventListener === 'function') boundPad.removeEventListener('scroll', onScroll);
        pad = nextPad; boundPad = nextPad;
        if (typeof pad.addEventListener === 'function') pad.addEventListener('scroll', onScroll, { passive: true });
      } else if (nextPad !== undefined) { pad = nextPad; }
      if (nextPill && nextPill !== boundPill) {
        if (boundPill && typeof boundPill.removeEventListener === 'function') boundPill.removeEventListener('click', onPillClick);
        pill = nextPill; boundPill = nextPill;
        if (typeof pill.addEventListener === 'function') pill.addEventListener('click', onPillClick);
        paintPill();
      } else if (nextPill !== undefined) { pill = nextPill; }
    }
    function reset() {
      clearSettle();
      seen = null;
      unread = 0;
      paintPill();
    }
    function before() {
      return settling || atBottom(pad);
    }
    function after(keys, wasBottom, forceBottom = false) {
      const list = Array.isArray(keys) ? keys : [];
      if (!list.length) {
        seen = new Set();
        unread = 0;
        paintPill();
        return { scrolled: false, unread: 0, added: 0 };
      }
      const next = new Set(list);
      if (seen === null || forceBottom) {
        seen = next;
        unread = 0;
        paintPill();
        if (pad && (forceBottom || wasBottom)) {
          clearSettle();
          pad.scrollTop = Number(pad.scrollHeight) || 0;
          return { scrolled: true, unread: 0, added: 0 };
        }
        return { scrolled: false, unread: 0, added: 0 };
      }
      let added = 0;
      for (const k of next) if (!seen.has(k)) added++;
      seen = next;
      if (wasBottom) {
        unread = 0;
        paintPill();
        if (pad) pad.scrollTop = Number(pad.scrollHeight) || 0;
        return { scrolled: true, unread: 0, added };
      }
      if (added > 0) {
        unread += added;
        paintPill();
      }
      return { scrolled: false, unread, added };
    }
    if (pad || pill) bind(pad, pill);
    return {
      bind, reset, before, after, jumpToBottom, atBottom, onScroll,
      get unread() { return unread; },
    };
  }

  // ---- 对话流按块增量更新（12-16，修运行中每 1.2 秒整段重画丢选区、长会话卡）----
  // parts = [{ k, h, kids? }]：k 是稳定键（轮号、消息序号），h 是这一块的 HTML。h 没变的块原样留着（选区、展开、图片都不动），变了只换这一块。
  // kids：h 是一个空壳（如 <section class="cm-turn">），壳里再按同样规则逐块比对；壳的 HTML 变了才整个换。
  // 换掉的块里你亲手开合过的折叠块（data-k + data-user）和 <pre> 的滚动位置搬到新块上；
  // 选区（选中了字）落在要换的块里时先不换，最多等 hold 毫秒，松开选区后下一次再换。
  // opt.norm：比对前抹掉会自己变的小字（相对时间之类由调用方另行刷新），免得整块因为「3 分钟前 → 4 分钟前」重画。
  // 返回新放进去的节点（调用方只对它们补图片、挂媒体）。容器不是真 DOM（测试的假元素）时退回整段写入。主控对话（loop-task）也能直接用。
  const PATCH = new WeakMap();
  function patchKeyed(box, parts, opt = {}) {
    const fresh = [];
    if (!box) return fresh;
    if (typeof box.insertBefore !== 'function' || !box.childNodes) {
      const h = partsHtml(parts);
      if (box.dataset && box.dataset.h !== h) { box.dataset.h = h; box.innerHTML = h; } // guard:ok 测试用的假元素，没有节点接口
      return fresh;
    }
    const norm = opt.norm || ((h) => h), hold = opt.hold ?? 15000, now = opt.now || Date.now;
    const sel = typeof getSelection === 'function' ? getSelection() : null;
    const rg = sel && sel.rangeCount && !sel.isCollapsed ? sel.getRangeAt(0) : null;
    const inSel = (nodes) => Boolean(rg) && nodes.some((n) => n.contains && (n.contains(rg.startContainer) || n.contains(rg.endContainer)));
    const prev = PATCH.get(box) || new Map(), next = new Map(), keep = new Set();
    for (const p of parts) {
      if (!p || (!p.h && !p.kids)) continue;
      let k = String(p.k), i = 1;
      while (next.has(k)) k = p.k + '#' + i++; // 键重了：按出现顺序编号，不丢块
      const h = norm(p.h);
      let e = prev.get(k);
      if (e && e.nodes.some((n) => n.parentNode !== box)) e = null; // 被别处挪走 / 删掉了：重建
      if (e && e.h !== h) {
        if (!p.kids && inSel(e.nodes) && now() - (e.held ||= now()) < hold) { /* 选着字：先不换 */ } else {
          const snap = stateOf(e.nodes);
          e = { h, nodes: nodesOf(p.h), snap };
          fresh.push(...e.nodes);
        }
      } else if (!e) {
        e = { h, nodes: nodesOf(p.h) };
        fresh.push(...e.nodes);
      } else e.held = 0;
      if (p.kids && e.nodes[0]) fresh.push(...patchKeyed(e.nodes[0], p.kids, opt));
      next.set(k, e);
      for (const n of e.nodes) keep.add(n);
    }
    for (const c of [...box.childNodes]) if (!keep.has(c)) c.remove();
    let cur = box.firstChild;
    for (const e of next.values()) {
      for (const n of e.nodes) { if (n === cur) cur = cur.nextSibling; else box.insertBefore(n, cur); }
      if (e.snap) { stateTo(e.nodes, e.snap); e.snap = null; }
    }
    PATCH.set(box, next);
    return fresh;
  }
  // 块拼回整段 HTML（带 kids 的块：子块填进空壳的结束标签前）
  function partsHtml(parts) {
    return (parts || []).filter(Boolean).map((p) => (p.kids ? String(p.h || '').replace(/(<\/[a-z]+>)$/i, (end) => partsHtml(p.kids) + end) : p.h || '')).join('');
  }
  // 做完的一轮整体折叠（12-16，借鉴 Orca 的思路）：外面留最后一条回复、问答、出错 / 被打断的系统行；
  // 中途的叙述、工具行、普通系统行和步骤收进一行「干了 X」。正在跑的一轮不折（调用方不传）；没有可收的东西返回 null。
  // 返回 { inner, outer, label, ms }：inner 收进去的消息，outer 留在外面的（保持原顺序）
  const TURN_END = new Set(['completed', 'stopped', 'failed', 'interrupted', 'disconnected']);
  function codeTurnFold(t, items, hasSteps) {
    if (!t || !(t.endedAt || TURN_END.has(t.status))) return null;
    const L = Array.isArray(items) ? items.filter(Boolean) : [];
    let last = -1;
    L.forEach((m, i) => { if (m.role === 'assistant') last = i; });
    const out = (m, i) => i === last || m.role === 'qa' || m.role === 'user' || Boolean(m.err) || Boolean(m.interrupted);
    const inner = L.filter((m, i) => !out(m, i)), outer = L.filter(out);
    if (!inner.length && !hasSteps) return null;
    const st = t.stamp || {}, ms = Number(st.durationMs) > 0 ? Number(st.durationMs) : t.endedAt && t.startedAt ? Math.max(0, t.endedAt - t.startedAt) : 0;
    const d = ms > 0 ? durText(ms) : '';
    const label = t.status === 'stopped' ? (d ? '停下前干了 ' + d : '停下前做的事')
      : t.status === 'failed' ? (d ? '失败，用了 ' + d : '失败前做的事')
      : t.status === 'interrupted' || t.status === 'disconnected' ? (d ? '中断前干了 ' + d : '中断前做的事')
      : d ? '干了 ' + d : '这一轮做的事';
    return { inner, outer, label, ms };
  }
  function nodesOf(h) {
    const t = document.createElement('template');
    t.innerHTML = h; // guard:ok 只解析这一块，不碰页面上的节点
    return [...t.content.childNodes];
  }
  const within = (nodes, sel) => nodes.flatMap((n) => (n.querySelectorAll ? [...(n.matches && n.matches(sel) ? [n] : []), ...n.querySelectorAll(sel)] : []));
  function stateOf(nodes) {
    return { open: new Map(within(nodes, 'details[data-k][data-user]').map((d) => [d.dataset.k, d.open])),
      pre: within(nodes, 'pre').map((p) => [p.className, p.scrollTop, p.scrollLeft]) };
  }
  function stateTo(nodes, st) {
    for (const d of within(nodes, 'details[data-k]')) if (st.open.has(d.dataset.k)) { d.open = st.open.get(d.dataset.k); d.dataset.user = '1'; }
    within(nodes, 'pre').forEach((p, i) => { const s = st.pre[i]; if (s && s[0] === p.className && (s[1] || s[2])) { p.scrollTop = s[1]; p.scrollLeft = s[2]; } });
  }

  // ---- 回环借鉴批 FE W2（视口切换）与 W4 重做 O 单（试运行脚本开关）----
  // 验收 docs/acceptance/loop-fe-adopt-1.md（W2）、docs/acceptance/loop-w4-run.md（W4 O 单）：
  // Flow 任务页和 Code 页右栏 HTML 预览共用这一份逻辑。
  // 安全边界写死：静态预览固定 sandbox="" + srcdoc；试运行仅在新外壳 runPreview === 1 下开放，
  // 确认后向 /api/preview-run 开票、校验 /preview-run/<64位小写十六进制> 后新建 sandbox="allow-scripts" + src 的框（不设 srcdoc），
  // 父页面不加任何 message 监听，不读预览框内部对象，状态仅存内存不落盘。
  const PV_VIEWPORTS = [
    { id: 'auto', label: '自适应', title: '按右栏宽度自适应显示' },
    { id: 'mobile', label: '手机 375', title: '按手机 375 像素宽度预览' },
    { id: 'desktop', label: '桌面 1280', title: '按桌面 1280 像素宽度等比缩小预览' },
  ];
  const PV_RUN_CONFIRM_TEXT = '页面里的脚本会在隔离的框里运行：读不到这台电脑上的文件和回环的数据，发不出网络请求。只对当前这个文件有效。';
  const PV_RUN_RELOAD_HINT = '页面要是刷新了自己会变成报错页，点这里重新加载';
  // 运行中挂在预览下面的提示是一行字，点不了：指向工具栏里的按钮（上面那句只当按钮的悬停说明）
  const PV_RUN_RELOAD_TEXT = '页面要是刷新了自己会变成报错页，点「重新加载」即可';
  const PV_RUN_URL_RE = /^\/preview-run\/[0-9a-f]{64}$/;

  // 计算三种视口档位的实际尺寸和缩放比：不依赖定时器，供 ResizeObserver 和单测直接调用
  function pvViewportLayout(mode, availW, availH, pad = 16) {
    if (mode !== 'mobile' && mode !== 'desktop') {
      return { mode: 'auto', scale: 1, pct: null, frameW: null, frameH: null, outerW: null, outerH: null };
    }
    const targetW = mode === 'mobile' ? 375 : 1280;
    const w = Number(availW), h = Number(availH);
    const usableW = w > 0 ? Math.max(1, w - pad * 2) : (mode === 'mobile' ? 375 : 640);
    const usableH = h > 0 ? Math.max(240, h - pad * 2) : 480;
    const scale = Math.min(1, usableW / targetW);
    const outerW = Math.round(targetW * scale);
    const outerH = Math.round(usableH);
    const frameH = Math.max(240, Math.round(usableH / scale));
    const pct = mode === 'desktop' || scale < 1 ? Math.round(scale * 100) : null;
    return { mode, scale, pct, frameW: targetW, frameH, outerW, outerH };
  }

  function pvNarrowOrPhone() {
    const doc = typeof document === 'object' ? document : null;
    const win = typeof window === 'object' ? window : null;
    return Boolean(
      (doc && (doc.documentElement?.classList?.contains?.('lp-narrow') || doc.documentElement?.dataset?.phone === '1'))
      || (win && (win.LoopPhone || win.lpPhone?.inPhone?.() || win.lpPhone?.isNarrow?.()))
    );
  }

  function pvCanRunScript(opts) {
    const win = typeof window === 'object' ? window : null;
    if (!win || !win.vpscWin || win.vpscWin.runPreview !== 1) return false;
    if (pvNarrowOrPhone()) return false;
    const p = String((opts && opts.path) || '');
    if (!/\.html?$/i.test(p)) return false;
    const kind = opts && opts.kind;
    const id = String((opts && opts.id) || '');
    if ((kind !== 'flow' && kind !== 'code') || !id) return false;
    return true;
  }

  function pvValidRunUrl(url) {
    return typeof url === 'string' && PV_RUN_URL_RE.test(url);
  }

  function pvRunErrorText(err) {
    // message 是界面层已经翻成大白话的那句（比如窗口失效），没有才用接口原文
    const raw = err && typeof err === 'object'
      ? (typeof err.message === 'string' && err.message.trim())
        || (typeof err.data?.error === 'string' && err.data.error.trim())
        || (typeof err.error === 'string' && err.error.trim())
      : typeof err === 'string' ? err.trim() : '';
    return raw || '无法开启试运行，请稍后重试';
  }

  function createHtmlPreview() {
    const vpByScope = new Map();
    const scrollByFile = new Map();
    let active = null;
    let ro = null;
    let mo = null;

    const setKids = (el, ...kids) => {
      if (!el) return;
      if (typeof el.replaceChildren === 'function') { el.replaceChildren(...kids); return; }
      el.textContent = '';
      if (typeof el.append === 'function') el.append(...kids);
    };
    const mk = (tag, cls, text) => {
      const el = document.createElement(tag);
      if (cls) el.className = cls;
      if (text !== undefined) el.textContent = text;
      return el;
    };
    const fileKey = (scopeId, p) => String(scopeId || '') + '\n' + String(p || '');
    const scopeVp = (scopeId) => vpByScope.get(String(scopeId || '')) || 'auto';

    function clearObservers() {
      if (ro) { ro.disconnect?.(); ro = null; }
      if (mo) { mo.disconnect?.(); mo = null; }
    }

    function isDetached(cur, panel) {
      if (!cur || !cur.box || !cur.stage || !cur.root) return true;
      if (cur.box.isConnected === false || cur.stage.isConnected === false || cur.root.isConnected === false) return true;
      if (cur.root.parentNode && cur.root.parentNode !== cur.box) return true;
      if (typeof cur.box.contains === 'function' && !cur.box.contains(cur.root)) return true;
      if (panel && typeof panel.contains === 'function' && !panel.contains(cur.box)) return true;
      return false;
    }

    function findPage(cur, panel) {
      const p = panel || (cur && cur.panel) || (cur && cur.box);
      const pg = p && typeof p.closest === 'function' ? p.closest('#page-lp') : null;
      return pg && pg !== p ? pg : null;
    }

    function isPanelHidden(cur, panel, wf, page) {
      const p = panel || (cur && cur.panel) || (cur && cur.box && cur.box.closest ? cur.box.closest('.cm-side, .lp-ws') : null);
      const w = wf || (p && p.closest ? p.closest('.lp-wf') : null);
      const pg = page || findPage(cur, p);
      return Boolean(
        (p && (p.hidden || p.classList?.contains?.('closed') || (p.closest && p.closest('.closed'))))
        || (w && w.classList?.contains?.('closed'))
        || (pg && pg.classList?.contains?.('lp-page') && !pg.classList?.contains?.('on'))
      );
    }

    function announce(cur, msg) {
      if (!cur || !cur.liveEl) return;
      cur.liveEl.textContent = '';
      cur.liveEl.textContent = String(msg || '');
    }

    function removeIframe(cur) {
      if (!cur) return;
      const old = cur.iframe;
      cur.iframe = null;
      if (old && typeof old.remove === 'function') old.remove();
      if (cur.screen) setKids(cur.screen);
    }

    function syncRunUi(cur) {
      if (!cur) return;
      const allowed = Boolean(cur.canRun && !pvNarrowOrPhone());
      const running = allowed && cur.runState === 'running';
      const confirming = allowed && cur.runState === 'confirm';
      const loading = allowed && cur.runState === 'loading';
      if (cur.swBtn) {
        cur.swBtn.hidden = !allowed || running;
        cur.swBtn.disabled = loading;
        cur.swBtn.setAttribute('aria-checked', String(running));
        cur.swBtn.setAttribute('aria-expanded', String(confirming));
        cur.swBtn.setAttribute('aria-busy', String(loading));
        cur.swBtn.textContent = loading ? '正在开启…' : '试运行脚本';
      }
      if (cur.runBarEl) cur.runBarEl.hidden = !running;
      if (cur.reloadBtn) {
        cur.reloadBtn.disabled = Boolean(cur.runBusy);
        cur.reloadBtn.setAttribute('aria-busy', String(Boolean(cur.runBusy)));
      }
      if (cur.confirmEl) cur.confirmEl.hidden = !confirming;
      if (cur.confirmOkBtn) cur.confirmOkBtn.disabled = loading;
      if (cur.errEl) {
        const showErr = allowed && Boolean(cur.runErr);
        cur.errEl.hidden = !showErr;
        if (cur.errTextEl) cur.errTextEl.textContent = showErr ? cur.runErr : '';
      }
      if (cur.hintEl) {
        if (running) {
          cur.hintEl.hidden = false;
          cur.hintEl.textContent = PV_RUN_RELOAD_TEXT;
        } else if (cur.hint) {
          cur.hintEl.hidden = false;
          cur.hintEl.textContent = cur.hint;
        } else {
          cur.hintEl.hidden = true;
          cur.hintEl.textContent = '';
        }
      }
    }

    // 点按钮与 ResizeObserver 统一走这里，只读 stage.clientWidth / clientHeight（均含内边距），避免重复扣 padding
    function applyViewport(cur) {
      if (!cur || !cur.stage || !cur.screen || !cur.iframe) return;
      const hiddenTools = pvNarrowOrPhone();
      if (hiddenTools && (cur.runState !== 'off' || cur.runBusy)) {
        exitRunMode(cur, { error: '', focusSwitch: false, announceText: '' });
        return;
      }
      const mode = hiddenTools ? 'auto' : scopeVp(cur.scopeId);
      if (cur.toolsEl) cur.toolsEl.hidden = hiddenTools;
      if (hiddenTools) syncRunUi(cur);
      if (isPanelHidden(cur)) {
        cur.needsSync = true;
        return;
      }
      if (mode !== 'auto') {
        const w = Number(cur.stage.clientWidth);
        const h = Number(cur.stage.clientHeight);
        if (!(w > 0) || !(h > 0)) {
          cur.needsSync = true;
          return;
        }
      }
      cur.needsSync = false;
      const lay = pvViewportLayout(mode, cur.stage.clientWidth, cur.stage.clientHeight);
      cur.layout = lay;
      cur.root.dataset.vp = lay.mode;
      cur.stage.dataset.vp = lay.mode;
      if (cur.vpBtns) {
        for (const [id, btn] of cur.vpBtns) btn.setAttribute('aria-pressed', String(id === lay.mode));
      }
      if (cur.zoomEl) {
        if (lay.pct != null && !hiddenTools) {
          cur.zoomEl.hidden = false;
          cur.zoomEl.textContent = lay.pct + '%';
          cur.zoomEl.setAttribute('aria-label', `当前缩放比例 ${lay.pct}%`);
        } else {
          cur.zoomEl.hidden = true;
          cur.zoomEl.textContent = '';
          cur.zoomEl.removeAttribute('aria-label');
        }
      }
      if (lay.mode === 'auto') {
        cur.screen.style.width = '';
        cur.screen.style.height = '';
        cur.iframe.style.width = '';
        cur.iframe.style.height = '';
        cur.iframe.style.transform = '';
      } else {
        cur.screen.style.width = lay.outerW + 'px';
        cur.screen.style.height = lay.outerH + 'px';
        cur.iframe.style.width = lay.frameW + 'px';
        cur.iframe.style.height = lay.frameH + 'px';
        cur.iframe.style.transform = lay.scale < 1 ? `scale(${lay.scale})` : '';
      }
    }

    function mountStaticFrame(cur) {
      removeIframe(cur);
      const fr = document.createElement('iframe');
      fr.className = (cur.frameClass ? cur.frameClass + ' ' : '') + 'lp-pv-iframe';
      fr.setAttribute('sandbox', '');
      fr.setAttribute('referrerpolicy', 'no-referrer');
      fr.title = cur.title || cur.path || '预览';
      fr.srcdoc = cur.text;
      cur.iframe = fr;
      setKids(cur.screen, fr);
      applyViewport(cur);
    }

    function mountRunFrame(cur, url) {
      if (!pvValidRunUrl(url)) return false;
      removeIframe(cur);
      const fr = document.createElement('iframe');
      fr.className = (cur.frameClass ? cur.frameClass + ' ' : '') + 'lp-pv-iframe';
      fr.setAttribute('sandbox', 'allow-scripts');
      fr.setAttribute('referrerpolicy', 'no-referrer');
      fr.title = cur.title || cur.path || '预览';
      fr.setAttribute('src', url);
      if (fr.src !== url && !String(fr.src || '').endsWith(url)) fr.src = url;
      cur.iframe = fr;
      setKids(cur.screen, fr);
      applyViewport(cur);
      return true;
    }

    function exitRunMode(cur, opts = {}) {
      if (!cur) return;
      const wasRunning = cur.runState === 'running';
      const hadAny = cur.runState !== 'off' || cur.runBusy;
      cur.runSeq = (cur.runSeq || 0) + 1;
      cur.runBusy = false;
      cur.runState = 'off';
      if (opts.error !== undefined) cur.runErr = String(opts.error || '');
      const sx = cur.stage ? cur.stage.scrollLeft || 0 : 0;
      const sy = cur.stage ? cur.stage.scrollTop || 0 : 0;
      if (wasRunning || !cur.iframe || cur.iframe.getAttribute?.('sandbox') !== '') {
        mountStaticFrame(cur);
        if (cur.stage) { cur.stage.scrollLeft = sx; cur.stage.scrollTop = sy; }
      }
      syncRunUi(cur);
      if (opts.announceText) announce(cur, opts.announceText);
      if (opts.focusSwitch && hadAny && cur.swBtn && !cur.swBtn.hidden && typeof cur.swBtn.focus === 'function') {
        cur.swBtn.focus();
      }
    }

    async function requestRun(cur, reason) {
      if (active !== cur) return;
      if (!pvCanRunScript(cur) || isDetached(cur) || isPanelHidden(cur)) {
        exitRunMode(cur, { error: '', focusSwitch: false, announceText: '' });
        return;
      }
      const callApi = (typeof window === 'object' && typeof window.api === 'function')
        ? window.api
        : (typeof api === 'function' ? api : null);
      const userInitiated = reason === 'confirm' || reason === 'reload';
      if (!callApi) {
        exitRunMode(cur, { error: '当前页面不支持试运行脚本', focusSwitch: userInitiated, announceText: '' });
        return;
      }
      const seq = ++cur.runSeq;
      cur.runBusy = true;
      cur.runErr = '';
      if (reason === 'confirm') {
        cur.runState = 'loading';
        announce(cur, '正在开启试运行脚本');
      }
      syncRunUi(cur);
      let res;
      try {
        res = await callApi('/api/preview-run', {
          method: 'POST',
          body: { kind: cur.kind, id: cur.id, path: cur.path },
        });
      } catch (e) {
        if (active !== cur || cur.runSeq !== seq) return;
        if (isDetached(cur) || isPanelHidden(cur) || pvNarrowOrPhone()) {
          exitRunMode(cur, { error: '', focusSwitch: false, announceText: '' });
          return;
        }
        exitRunMode(cur, { error: pvRunErrorText(e), focusSwitch: userInitiated, announceText: '' });
        return;
      }
      if (active !== cur || cur.runSeq !== seq) return;
      if (isDetached(cur) || isPanelHidden(cur) || pvNarrowOrPhone() || !pvCanRunScript(cur)) {
        exitRunMode(cur, { error: '', focusSwitch: false, announceText: '' });
        return;
      }
      const url = res && typeof res === 'object' ? res.url : '';
      if (!pvValidRunUrl(url)) {
        exitRunMode(cur, { error: '预览地址无效，已停止试运行', focusSwitch: userInitiated, announceText: '' });
        return;
      }
      const sx = cur.stage ? cur.stage.scrollLeft || 0 : 0;
      const sy = cur.stage ? cur.stage.scrollTop || 0 : 0;
      cur.runBusy = false;
      cur.runState = 'running';
      cur.runErr = '';
      mountRunFrame(cur, url);
      if (cur.stage) { cur.stage.scrollLeft = sx; cur.stage.scrollTop = sy; }
      syncRunUi(cur);
      if (reason === 'confirm' || reason === 'loading-refresh') {
        announce(cur, '已开启，脚本运行中 · 隔离');
        if (reason === 'confirm' && cur.stopBtn && typeof cur.stopBtn.focus === 'function') cur.stopBtn.focus();
      } else if (reason === 'reload') {
        announce(cur, '已重新加载，脚本运行中 · 隔离');
        if (cur.reloadBtn && typeof cur.reloadBtn.focus === 'function') cur.reloadBtn.focus();
      }
    }

    function teardownActive(cur) {
      if (!cur) return;
      cur.runSeq = (cur.runSeq || 0) + 1;
      cur.runBusy = false;
      cur.runState = 'off';
      removeIframe(cur);
    }

    function stop(box) {
      clearObservers();
      const cur = active;
      active = null;
      if (cur) {
        teardownActive(cur);
        if (cur.root && typeof cur.root.remove === 'function') cur.root.remove();
        if (cur.box && cur.box.classList) cur.box.classList.toggle('lp-pvhost', false);
        if (cur.box && cur.root && cur.root.parentNode === cur.box) setKids(cur.box);
      }
      if (box && (!cur || box !== cur.box) && box.classList) {
        box.classList.toggle('lp-pvhost', false);
      }
    }

    function watchPanel(cur) {
      clearObservers();
      const panel = cur.panel || (cur.box.closest ? cur.box.closest('.cm-side, .lp-ws') : null);
      if (typeof ResizeObserver === 'function' && cur.stage) {
        ro = new ResizeObserver(() => {
          if (active !== cur) return;
          if (isDetached(cur, panel)) { stop(); return; }
          applyViewport(cur);
        });
        ro.observe(cur.stage);
      }
      if (typeof MutationObserver === 'function' && panel) {
        const wf = panel.closest ? panel.closest('.lp-wf') : null;
        const page = findPage(cur, panel);
        let wasHidden = isPanelHidden(cur, panel, wf, page);
        mo = new MutationObserver(() => {
          if (active !== cur) return;
          if (isDetached(cur, panel)) { stop(); return; }
          if (pvNarrowOrPhone() && (cur.runState !== 'off' || cur.runBusy)) {
            exitRunMode(cur, { error: '', focusSwitch: false, announceText: '' });
          }
          const nowHidden = isPanelHidden(cur, panel, wf, page);
          if (nowHidden && (cur.runState !== 'off' || cur.runBusy)) {
            exitRunMode(cur, { error: '', focusSwitch: false, announceText: '' });
          }
          if ((wasHidden || cur.needsSync) && !nowHidden) applyViewport(cur);
          wasHidden = nowHidden;
        });
        mo.observe(panel, { attributes: true, attributeFilter: ['hidden', 'class'], childList: true, subtree: true });
        if (wf && wf !== panel) mo.observe(wf, { attributes: true, attributeFilter: ['class'] });
        if (page && page !== panel && page !== wf) mo.observe(page, { attributes: true, attributeFilter: ['class'], childList: true });
        if (typeof document === 'object' && document.documentElement) {
          mo.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'data-phone'] });
        }
      }
    }

    function buildTree(cur) {
      const hiddenTools = pvNarrowOrPhone();
      const root = mk('div', 'lp-pvroot');
      root.dataset.vp = hiddenTools ? 'auto' : scopeVp(cur.scopeId);
      cur.root = root;

      const kids = [];
      if (!hiddenTools) {
        const tools = mk('div', 'lp-pvtools');
        tools.setAttribute('role', 'toolbar');
        tools.setAttribute('aria-label', '网页预览工具');
        cur.toolsEl = tools;

        const seg = mk('div', 'lp-seg lp-pvseg');
        seg.setAttribute('role', 'group');
        seg.setAttribute('aria-label', '预览宽度');
        cur.vpBtns = new Map();
        for (const v of PV_VIEWPORTS) {
          const b = mk('button', '', v.label);
          b.type = 'button';
          b.dataset.vp = v.id;
          b.title = v.title;
          b.setAttribute('aria-pressed', String(scopeVp(cur.scopeId) === v.id));
          b.addEventListener('click', () => {
            if (active !== cur) return;
            vpByScope.set(cur.scopeId, v.id);
            applyViewport(cur);
          });
          cur.vpBtns.set(v.id, b);
          seg.append(b);
        }
        const zoom = mk('span', 'lp-pvzoom mono');
        zoom.hidden = true;
        zoom.setAttribute('aria-live', 'polite');
        cur.zoomEl = zoom;

        tools.append(seg, zoom);

        if (cur.canRun) {
          const runCtl = mk('div', 'lp-pvrun-ctl');
          const swBtn = mk('button', 'lp-pvsw', '试运行脚本');
          swBtn.type = 'button';
          swBtn.dataset.pv = 'script';
          swBtn.setAttribute('role', 'switch');
          swBtn.setAttribute('aria-checked', 'false');
          swBtn.setAttribute('aria-expanded', 'false');
          swBtn.addEventListener('click', () => {
            if (active !== cur || cur.runState === 'loading' || cur.runState === 'running') return;
            if (cur.runState === 'confirm') {
              cur.runState = 'off';
              syncRunUi(cur);
              return;
            }
            cur.runErr = '';
            cur.runState = 'confirm';
            syncRunUi(cur);
            // 焦点落在「取消」：按着回车点开关的人不会被连发的回车直接确认
            if (cur.confirmCancelBtn && typeof cur.confirmCancelBtn.focus === 'function') cur.confirmCancelBtn.focus();
          });

          const runBar = mk('div', 'lp-pvrun');
          runBar.hidden = true;
          const stat = mk('span', 'lp-pvstat', '脚本运行中 · 隔离');
          const reloadBtn = mk('button', 'btn sm ghost lp-pvreload', '重新加载');
          reloadBtn.type = 'button';
          reloadBtn.dataset.pv = 'reload';
          reloadBtn.title = PV_RUN_RELOAD_HINT;
          reloadBtn.addEventListener('click', () => {
            if (active !== cur || cur.runState !== 'running' || cur.runBusy) return;
            requestRun(cur, 'reload');
          });
          const stopBtn = mk('button', 'btn sm lp-pvstop', '停止');
          stopBtn.type = 'button';
          stopBtn.dataset.pv = 'stop';
          stopBtn.addEventListener('click', () => {
            if (active !== cur) return;
            exitRunMode(cur, { error: '', focusSwitch: true, announceText: '已停止试运行脚本' });
          });
          runBar.append(stat, reloadBtn, stopBtn);
          runCtl.append(swBtn, runBar);
          tools.append(runCtl);

          cur.swBtn = swBtn;
          cur.runBarEl = runBar;
          cur.statEl = stat;
          cur.reloadBtn = reloadBtn;
          cur.stopBtn = stopBtn;
        }

        kids.push(tools);

        if (cur.canRun) {
          const confirmEl = mk('div', 'lp-pvconfirm');
          confirmEl.hidden = true;
          confirmEl.setAttribute('role', 'region');
          confirmEl.setAttribute('aria-label', '试运行脚本说明');
          const confirmText = mk('p', 'lp-pvconfirm-t', PV_RUN_CONFIRM_TEXT);
          const confirmActs = mk('div', 'lp-pvconfirm-acts');
          const confirmOkBtn = mk('button', 'btn sm primary', '确认试运行');
          confirmOkBtn.type = 'button';
          confirmOkBtn.dataset.pv = 'confirm';
          confirmOkBtn.addEventListener('click', () => {
            if (active !== cur || cur.runState !== 'confirm') return;
            requestRun(cur, 'confirm');
          });
          const confirmCancelBtn = mk('button', 'btn sm ghost', '取消');
          confirmCancelBtn.type = 'button';
          confirmCancelBtn.dataset.pv = 'cancel';
          confirmCancelBtn.addEventListener('click', () => {
            if (active !== cur || cur.runState !== 'confirm') return;
            cur.runState = 'off';
            syncRunUi(cur);
            if (cur.swBtn && typeof cur.swBtn.focus === 'function') cur.swBtn.focus();
          });
          confirmEl.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && active === cur && cur.runState === 'confirm') {
              e.preventDefault();
              cur.runState = 'off';
              syncRunUi(cur);
              if (cur.swBtn && typeof cur.swBtn.focus === 'function') cur.swBtn.focus();
            }
          });
          confirmActs.append(confirmOkBtn, confirmCancelBtn);
          confirmEl.append(confirmText, confirmActs);
          cur.confirmEl = confirmEl;
          cur.confirmOkBtn = confirmOkBtn;
          cur.confirmCancelBtn = confirmCancelBtn;
          kids.push(confirmEl);

          const errEl = mk('div', 'lp-pverr');
          errEl.hidden = true;
          errEl.setAttribute('role', 'alert');
          const errTextEl = mk('span', 'lp-pverr-t', '');
          const errCloseBtn = mk('button', 'lp-ib lp-pverr-x', '×');
          errCloseBtn.type = 'button';
          errCloseBtn.dataset.pv = 'err-close';
          errCloseBtn.setAttribute('aria-label', '关闭错误提示');
          errCloseBtn.title = '关闭';
          errCloseBtn.addEventListener('click', () => {
            if (active !== cur) return;
            cur.runErr = '';
            syncRunUi(cur);
            if (cur.swBtn && !cur.swBtn.hidden && typeof cur.swBtn.focus === 'function') cur.swBtn.focus();
          });
          errEl.append(errTextEl, errCloseBtn);
          cur.errEl = errEl;
          cur.errTextEl = errTextEl;
          kids.push(errEl);

          const liveEl = mk('span', 'lp-sr', '');
          liveEl.setAttribute('role', 'status');
          liveEl.setAttribute('aria-live', 'polite');
          liveEl.setAttribute('aria-atomic', 'true');
          cur.liveEl = liveEl;
          kids.push(liveEl);
        }
      }

      if (cur.hint || (cur.canRun && !hiddenTools)) {
        const hint = mk('p', 'lp-pvhint', cur.hint || '');
        if (!cur.hint) hint.hidden = true;
        cur.hintEl = hint;
        kids.push(hint);
      }

      const stage = mk('div', 'lp-pvstage');
      stage.dataset.vp = hiddenTools ? 'auto' : scopeVp(cur.scopeId);
      stage.addEventListener('scroll', () => {
        scrollByFile.set(fileKey(cur.scopeId, cur.path), { x: stage.scrollLeft || 0, y: stage.scrollTop || 0 });
      }, { passive: true });
      const screen = mk('div', 'lp-pvscreen');
      stage.append(screen);
      cur.stage = stage;
      cur.screen = screen;
      kids.push(stage);

      root.append(...kids);
      if (cur.box.classList) cur.box.classList.toggle('lp-pvhost', true);
      setKids(cur.box, root);
    }

    function render(box, opts) {
      if (!box || !opts) return;
      const scopeId = String(opts.scopeId || '');
      const kind = opts.kind === 'flow' || opts.kind === 'code' ? opts.kind : '';
      const id = String(opts.id || '');
      const path = String(opts.path || '');
      const text = String(opts.text || '');
      const sha = String(opts.sha || '');
      const title = String(opts.title || path || '预览');
      const frameClass = String(opts.frameClass || 'lp-pvframe');
      const hint = String(opts.hint || '');
      const panel = opts.panel || null;
      const canRun = pvCanRunScript({ kind, id, path });
      const sameFile = Boolean(active && active.scopeId === scopeId && active.kind === kind && active.id === id && active.path === path);
      const attached = Boolean(active && active.root && active.root.parentNode === box && active.root.isConnected !== false);

      if (sameFile && active.box === box && attached && Boolean(active.toolsEl) === !pvNarrowOrPhone() && Boolean(active.canRun) === canRun && active.hint === hint) {
        const cur = active;
        const sx = cur.stage ? cur.stage.scrollLeft || 0 : 0;
        const sy = cur.stage ? cur.stage.scrollTop || 0 : 0;
        const bx = box.scrollLeft || 0;
        const by = box.scrollTop || 0;
        const changed = cur.text !== text || cur.sha !== sha;
        cur.text = text;
        cur.sha = sha;
        cur.title = title;
        cur.panel = panel;
        if (changed) {
          if (cur.runState === 'running') {
            requestRun(cur, 'refresh');
          } else if (cur.runState === 'loading') {
            // 票还没回来时内容变了：还显示着的静态框先换成新内容，开票失败回到关时看到的才不是旧的
            if (cur.iframe && cur.iframe.getAttribute?.('sandbox') === '') cur.iframe.srcdoc = text;
            requestRun(cur, 'loading-refresh');
          } else if (cur.iframe && cur.iframe.getAttribute?.('sandbox') === '') {
            cur.iframe.srcdoc = text;
            applyViewport(cur);
          } else {
            mountStaticFrame(cur);
          }
        } else {
          applyViewport(cur);
        }
        if (cur.stage) { cur.stage.scrollLeft = sx; cur.stage.scrollTop = sy; }
        box.scrollLeft = bx; box.scrollTop = by;
        return cur;
      }

      const savedScroll = sameFile ? scrollByFile.get(fileKey(scopeId, path)) : null;

      clearObservers();
      if (active) teardownActive(active);
      const cur = {
        box, scopeId, kind, id, path, text, sha, title, frameClass, hint, panel, canRun,
        runState: 'off', runBusy: false, runSeq: 0, runErr: '',
        root: null, toolsEl: null, vpBtns: null, zoomEl: null,
        swBtn: null, runBarEl: null, statEl: null, reloadBtn: null, stopBtn: null,
        confirmEl: null, confirmOkBtn: null, errEl: null, errTextEl: null, liveEl: null,
        hintEl: null, stage: null, screen: null, iframe: null, layout: null,
        needsSync: false,
      };
      active = cur;
      buildTree(cur);
      mountStaticFrame(cur);
      syncRunUi(cur);
      watchPanel(cur);
      if (savedScroll && cur.stage) {
        cur.stage.scrollLeft = savedScroll.x;
        cur.stage.scrollTop = savedScroll.y;
      }
      return cur;
    }

    return {
      render,
      stop,
      state: () => active ? {
        kind: active.kind,
        id: active.id,
        scopeId: active.scopeId,
        path: active.path,
        viewport: pvNarrowOrPhone() ? 'auto' : scopeVp(active.scopeId),
        layout: active.layout,
        canRun: Boolean(active.canRun && !pvNarrowOrPhone()),
        running: active.runState === 'running',
        runState: active.runState,
      } : null,
      viewportOf: (scopeId) => scopeVp(scopeId),
    };
  }

  // ---- 动效小工具（动效语言）：只动 transform / opacity；减少动态、测试用的假元素、没有 animate 的内核一律直接跳过 ----
  const MO_EASE = 'cubic-bezier(0.22, 1, 0.36, 1)';
  function moOk() {
    try { return typeof window === 'object' && typeof document === 'object' && !(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches); } catch { return false; }
  }
  // 要被整块换掉的元素（首屏标题）：现在量好位置、复制一个影子，返回 place()——换完内容后调用，影子贴回原位淡出上移再删掉
  function moGhost(el, host, ms = 320) {
    if (!moOk() || !el || !host || typeof el.getBoundingClientRect !== 'function' || typeof host.getBoundingClientRect !== 'function' || typeof el.cloneNode !== 'function') return null;
    const r = el.getBoundingClientRect(), hr = host.getBoundingClientRect();
    if (!r.width || !r.height) return null;
    const g = el.cloneNode(true), cs = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
    g.removeAttribute('id'); g.setAttribute('aria-hidden', 'true'); g.inert = true; g.classList.add('lp-ghost');
    Object.assign(g.style, { position: 'absolute', zIndex: '2', left: r.left - hr.left + 'px', top: r.top - hr.top + 'px', width: r.width + 'px' },
      cs ? { font: cs.font, color: cs.color, textAlign: cs.textAlign, letterSpacing: cs.letterSpacing } : {});
    return () => {
      if (typeof g.animate !== 'function') return;
      host.append(g);
      const a = g.animate([{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'translateY(-6px)' }], { duration: ms, easing: MO_EASE, fill: 'forwards' });
      const done = () => g.remove();
      a.onfinish = done; a.oncancel = done; setTimeout(done, ms + 400); // 兜底：标签页在后台时动画可能不结束
    };
  }
  // FLIP：元素已经在新位置，从旧位置 from（getBoundingClientRect 结果）柔滑过来
  function moFlip(el, from, ms = 440) {
    if (!moOk() || !from || !el || typeof el.getBoundingClientRect !== 'function' || typeof el.animate !== 'function') return;
    const r = el.getBoundingClientRect(), dx = from.left - r.left, dy = from.top - r.top;
    if (Math.abs(dx) < 2 && Math.abs(dy) < 2) return;
    el.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }], { duration: ms, easing: MO_EASE });
  }
  // 轻浮上移淡入（首条回复）；skip 里的元素先把它自带的 CSS 入场动画跑完（不和这里的叠两遍）
  function moRise(el, ms = 440, delay = 80, skip) {
    if (!moOk()) return;
    if (skip && typeof skip.getAnimations === 'function') for (const a of skip.getAnimations()) if (a.animationName === 'lp-rise-in') a.finish();
    if (!el || typeof el.animate !== 'function') return;
    el.animate([{ opacity: 0, transform: 'translateY(6px)' }, { opacity: 1, transform: 'none' }], { duration: ms, delay, easing: MO_EASE, fill: 'backwards' });
  }

  return { moOk, moGhost, moFlip, moRise, trapTab, skel, codeFeedKeys, followScroll, patchKeyed, partsHtml, codeTurnFold, approvalRisk, jobRiskLevel, toolPlainDesc, jobSourceLabel, looksUnrelated, SIDE_KEY, SIDE_MAX, sideGet, sideSet, sideErrSteps, sideTail, sideSig, sideFirst, sideNext, sideParse, BUG_MODULES,bugRoute, bugModule, bugQuery, bugSize, byteText, awakeState, OB_KEY, OB_STEPS, obGet, obSet, obSteps, obFirstDone, obCode, findHits, findCount, findStep, railMarks, railCur, draftRows, draftMove, draftDrop, draftKeyMove, DRAFT_MODE, draftMode, draftResume, DRAFT_ASK_KEY, draftAskDue, draftAskOff,
    PV_VIEWPORTS, PV_RUN_CONFIRM_TEXT, PV_RUN_RELOAD_HINT, pvViewportLayout, pvCanRunScript, pvValidRunUrl, pvRunErrorText, createHtmlPreview,
    CAT_SORTS, CAT_KINDS, CAT_SIDES, CAT_PAGE, CAT_SCENES, sceneOf, catQuery, catCount, catBadges, changeText, policyGroups, advisoryText, delistText, probeText, refreshText, syncText, CAT_SCOPES, REPORT_KINDS, nomDone, nomPassed, nomOpenId, nomState, checkRows, checkSummary, nomCounts, rowCatState, iconOwner, monogram, iconInfo, iconKind, KIND_NAME,
    triggerAt, typedCmd, actionRank, HIST_KEY, HIST_MAX, looksSecret, histPush, histStep, histGet, histSave,
    TOOL_NAMES, TRUST_NAME, toolCell, toolSource, toolSub, catFilter, catInstalled, toolUpgrade, toolResultText, checkText,
    WAIT, waiting, sendMode, shouldSend, keyHint, linkPaths, matchFile, lineRow, nextWaiting, draftKey, draftGet, draftPut, folderPath, folderHelp,
    effSort, effName, modelName, modelNote, modelGroups, pickLabel, resetText,
    SEEN_KEY, SEEN_MAX, seenGet, seenMark, seenFresh, sideState, shortAgo, sideAt, sideFamilies,
    META_KEY, META_MAX, metaGet, metaSet, showTitle, sideSplit, MENU_KEYS, durText, clock, kTok, tokSum, usd, stampText, chatTurnMs, actMark, actView, actCard, actGroupHead, actRounds, tickClocks,
    VIEW_KEY, viewGet, viewSet, fileFilter, fileTree, gotoRank, indentUnit, addedLines, panelKey, menuPlace, subPlace,
    APP_KEY, GUIDE_KEY, APP_MODES, MODE_NAME, MODE_TIP, appModeGet, appModeSet, guideDue, guideDone, GUIDE_STEPS, CODE_EXAMPLES, CODE_NAV, envRows, CODE_PANEL, codePanelKey, codePanels, codeModelLabel, claudeModels, schedMark, effRows,
    CODE_PERMS, codePermId, codePermWider, codeSessionFiles, splitPatchByFile, codePermCap, codeState, codeTodoMark, codeTimeline, codeCtx, codeTabsOp, codeCtxGroups, codeCmds,
    codeResults, codeChanged, quotaPair, untilText, untilNext, quotaCache };
})();
if (typeof window === 'object') window.LPUX = LPUX;
Object.assign(LPUX, LPUX_COMMON);
