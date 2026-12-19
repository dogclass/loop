'use strict';
// VPS 控制台前端（无框架）
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const store = {
  get(k, d) { try { const v = localStorage.getItem('vpsc.' + k); return v ? JSON.parse(v) : d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem('vpsc.' + k, JSON.stringify(v)); } catch { /* 无痕模式 */ } },
};

// 网页会话只在浏览器里管理，两个版本的设置页都只打开账号页。
function cloudSessionsLink(base) {
  if (!base) return '';
  let u;
  try { u = new URL(base); } catch { return ''; }
  if (u.username || u.password || !(u.protocol === 'https:' || u.protocol === 'http:' && u.hostname === '127.0.0.1')) return '';
  return `<a class="btn sm" href="${esc(u.origin)}/account#sessions" target="_blank" rel="noopener noreferrer">登录过的浏览器 ↗</a>`;
}

async function api(p, opts = {}) {
  const { raw, onUploadProgress, ...o } = opts;
  const phone = typeof window !== 'undefined' && window.LoopPhone;
  // 电脑窗口可能有同名元素。手机壳挂载时先设 data-phone，通道缺失也不能退回到本站请求。
  if (typeof phone?.request === 'function' || document.documentElement?.dataset?.phone === '1') {
    if (typeof phone?.request !== 'function' || (raw || onUploadProgress) && typeof phone.fetch !== 'function') throw Error('手机加密连接尚未就绪，请重新打开。');
    if (!raw && !onUploadProgress) return phone.request(p, o);
    const r = await phone.fetch(p, o); // 手机壳先查分级，再读文件或发包
    if (onUploadProgress && !r.ok) throw Error((await r.json()).error || '上传没成功');
    return r;
  }
  if (!p.startsWith('/api/') || !/^(?:127\.0\.0\.1|localhost|vpsc-[a-f0-9]{32}\.localhost)$/.test(location.hostname)) throw Error('请从本机程序打开控制台。');
  if (onUploadProgress) {
    if (o.method !== 'PUT' || !p.startsWith('/api/vps/fs/upload?')) throw Error('上传地址不对');
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest(); // guard:ok api 的电脑端同源文件上传，手机已在上面分流，XHR 用于报告上传进度
      xhr.open('PUT', p);
      xhr.upload.onprogress = onUploadProgress;
      xhr.onload = () => {
        if (xhr.status < 400) return resolve();
        let error;
        try { error = JSON.parse(xhr.responseText).error; } catch { /* 非 JSON 用状态码 */ }
        reject(Object.assign(Error(error || 'HTTP ' + xhr.status), { status: xhr.status }));
      };
      xhr.onerror = () => reject(Error('网络中断'));
      xhr.send(o.body);
    });
  }
  const send = () => fetch(p, { ...o, mode: 'same-origin' }); // guard:ok api 封装的本机同源出口，手机只走上面的加密通道
  if (raw) return send();
  o.headers = { ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}), ...(opts.headers || {}) };
  if (o.body !== undefined && typeof o.body !== 'string') o.body = JSON.stringify(o.body);
  const loop = document.documentElement.hasAttribute('data-loop');
  if (loop && !o.signal && (o.timeout || /^\/api\/(state|connection|features|update\/state)$/.test(p))) {
    o.signal = AbortSignal.timeout(o.timeout || 12000);
  }
  let r, j;
  try {
    r = await send();
    j = await r.json();
  } catch (e) {
    if (o.signal?.aborted) throw new Error('等了很久还没收到回复，请稍后重试。');
    if (!r) throw new Error('连不上本机程序（可能已经退出）：重新打开 ' + (loop ? '回环' : 'VPS 控制台'));
    if (loop && r.ok) throw new Error('本机回复不完整，请先刷新核对结果，再决定是否重试。');
    j = {};
  }
  if (!r.ok) throw Object.assign(new Error(friendlyErr(j?.error, r.status)), { code: j?.code, status: r.status, data: j });
  return j;
}
// 把底层报错翻成人话，带上下一步
function friendlyErr(e, status) {
  const m = String((e && e.message) || e || '');
  if (typeof document !== 'undefined' && document.documentElement?.hasAttribute('data-loop')) {
    if (status === 401 && (!m || /启动器|本机调用令牌|窗口|实例认证|启动链接|^unauthorized$/i.test(m))) return '这个窗口已失效，请关闭窗口，从开始菜单重新打开回环。';
    if (/ETIMEDOUT|socket timeout|^timeout$/i.test(m) || status === 504 && !m) return '这台电脑还没回应，请稍后重试。';
    if (/ECONNRESET|ECONNREFUSED|socket hang up|隧道未连接/.test(m) || !m && [502, 503].includes(status)) return '没连上这台电脑上的回环，稍后重试。仍然连不上请重新打开回环。';
    return m || '请求没有完成（HTTP ' + status + '）';
  }
  if (status === 503 && /隧道未连接/.test(m)) return '隧道断开了，正在自动重连，连上后再试';
  if (status === 502 || /ECONNRESET|ECONNREFUSED|socket hang up/.test(m)) return '和 VPS 的连接刚断了一下（' + (m || 'HTTP 502') + '），稍等几秒再试';
  if (status === 504 || /ETIMEDOUT|timeout/i.test(m)) return 'VPS 没及时响应（' + (m || '超时') + '），稍后再试';
  return m || 'HTTP ' + status;
}
// 操作记录用：工作流的改动请求带上「在哪点的」（浮窗 / 需要你处理 / 哪个页面）
const ACT_FROM = { w: '', t: 0 };
function actWhere(b) {
  if (b && b.closest) {
    if (b.closest('#fw')) return '浮窗';
    if (b.closest('#fl-needs')) return '需要你处理';
    if (b.closest('#page-flow [data-v="chat"]')) return '对话框';
  }
  const h = typeof S !== 'undefined' && S.page && (document.querySelector('#page-' + S.page + ' .subtabs [aria-selected="true"]') || document.querySelector('#page-' + S.page + ' h1'));
  return h ? h.textContent.trim().slice(0, 20) + '页' : '控制台';
}
const vps = (p, opts) => {
  if (opts && opts.method === 'POST' && /^\/flow\//.test(p) && opts.body && typeof opts.body === 'object' && !opts.body.via) {
    opts = { ...opts, body: { ...opts.body, via: Date.now() - ACT_FROM.t < 600e3 ? ACT_FROM.w : actWhere(null) } };
  }
  return api('/api/vps' + p, opts);
};

// 页面轮询：窗口最小化 / 被完全挡住（document.hidden）时不跑，回来时马上刷一次当前页
function every(ms, fn) { setInterval(() => { if (!document.hidden) fn(); }, ms); }
document.addEventListener('visibilitychange', () => {
  if (typeof dkWatchPark === 'function') dkWatchPark();
  if (document.hidden || !S.st) return;
  refreshState();
  if (S.page === 'overview' || S.page === 'env') refreshSys();
  if (S.page === 'flow' && S.st.edition === 'loop') return refreshLoopWork();
  if (S.page !== 'settings') go(S.page); // 设置页重画会冲掉正在填的内容
});

function refreshLoopWork() {
  // 重连只拉数据，go('flow') 会退出当前任务并重建输入框。
  loadFlow();
  if (window.LPT?.mode === 'chat') LPT.chatReload();
  if (window.LPT?.mode === 'code') window.lpCode?.refresh?.();
}

function toast(msg, kind = '') {
  const t = document.createElement('div');
  t.className = 'toast ' + kind; t.textContent = msg;
  $('#toasts').append(t);
  setTimeout(() => t.remove(), kind === 'err' ? 7000 : 3500);
}

// 简易对话框：fields = [{ name, label, value, type, placeholder, options }]
// 正文 text 按纯文本显示（\n 换行）；要加粗、代码等排版才传 html，内容只能是常量或 esc 过的拼接（守卫 ask-html 查）。
function ask(title, { text = '', html = '', fields = [], ok = '确定', cancel = '取消' } = {}) {
  const dlg = $('#dlg');
  // close 事件有可能晚于下一次调用，同一个确认不能同时答复两件事。
  if (dlg.open || dlg.askPending) {
    toast('还有一个窗口等你确认。这次操作没有执行，处理完后请再试。', 'warn');
    return Promise.resolve(null);
  }
  $('#dlg-title').textContent = title;
  $('#dlg-ok').textContent = ok;
  $('#dlg-cancel').textContent = cancel; $('#dlg-cancel').hidden = !cancel; // 只有「知道了」的提示不放取消
  // 取消键是 type="button"：在输入框里按回车时表单的默认按钮才是「确定」，不会把填好的内容当取消丢掉。
  $('#dlg-cancel').onclick = () => dlg.close('cancel');
  const body = html || (text ? esc(text).replace(/\n/g, '<br>') : '');
  $('#dlg-body').innerHTML = (body ? `<p>${body}</p>` : '') + fields.map((f) => f.type === 'radio'
    ? `<fieldset class="field ask-radios"><legend>${esc(f.label)}</legend>${(f.options || []).map(([v, l, desc, why]) =>
        `<label class="ask-radio"><input type="radio" name="${esc(f.name)}" value="${esc(v)}"${v === f.value ? ' checked' : ''}${f.required ? ' required' : ''}><span class="ask-radio-b"><b>${esc(l)}</b>${desc ? `<small>${esc(desc)}</small>` : ''}${why ? `<small class="muted">${esc(why)}</small>` : ''}</span></label>`).join('')}</fieldset>`
    : f.options
    ? `<label class="field">${esc(f.label)}<select name="${f.name}">${f.options.map(([v, l]) => `<option value="${esc(v)}" ${v === f.value ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>`
    : f.type === 'textarea' ? `<label class="field">${esc(f.label)}<textarea name="${f.name}" rows="4" placeholder="${esc(f.placeholder || '')}">${esc(f.value ?? '')}</textarea></label>`
    : f.type === 'checkbox' ? `<label class="field check"><input name="${f.name}" type="checkbox" ${f.value ? 'checked' : ''}>${esc(f.label)}</label>`
    : `<label class="field">${esc(f.label)}<input name="${f.name}" type="${f.type || 'text'}" value="${esc(f.value ?? '')}"${['min', 'max', 'step'].filter(k => f[k] != null).map(k => ` ${k}="${esc(f[k])}"`).join('')} placeholder="${esc(f.placeholder || '')}" ${f.required ? 'required' : ''} autocomplete="off"></label>`).join('');
  dlg.returnValue = ''; // 按 Esc 关不会改 returnValue：不清掉的话上一次点过「确定」，这次 Esc 也算确定
  dlg.showModal();
  // 回环：按 Esc / 点遮罩 / 取消直接关，填了的内容留成草稿，下次打开同一个框自动填回（loop-ux.js dlgDraft）
  if (typeof LPUX === 'object' && LPUX?.dlgDraft) LPUX.dlgDraft(dlg, 'ask:' + title, { closers: '#dlg-cancel', where: () => $('#dlg-body') });
  const okBtn = $('#dlg-ok');
  const reqRadios = fields.filter((f) => f.type === 'radio' && f.required);
  const syncOk = () => { if (okBtn) okBtn.disabled = reqRadios.some((f) => !$(`[name="${f.name}"]:checked`, dlg)); };
  syncOk();
  const onChange = reqRadios.length ? () => syncOk() : null;
  if (onChange) dlg.addEventListener('change', onChange);
  // 限长时保留粘贴的全文，让用户自行精简，避免 maxlength 悄悄截掉末尾的要求。
  for (const f of fields) if (f.maxChars) {
    const el = $(`[name="${f.name}"]`, dlg);
    const check = () => el.setCustomValidity(el.value.trim().length > f.maxChars ? `最多 ${f.maxChars} 个字符，请精简后再提交。` : '');
    el.addEventListener('input', check); check();
  }
  const first = $('input,select,textarea', dlg); if (first) first.focus();
  else if (cancel) $('#dlg-cancel').focus();
  return new Promise((resolve) => {
    dlg.askPending = true;
    dlg.addEventListener('close', () => {
      dlg.askPending = false;
      if (onChange) dlg.removeEventListener('change', onChange);
      if (okBtn) okBtn.disabled = false;
      const v = {};
      for (const f of fields) {
        if (f.type === 'radio') {
          const picked = $(`[name="${f.name}"]:checked`, dlg);
          v[f.name] = picked ? picked.value : '';
          continue;
        }
        const input = $(`[name="${f.name}"]`, dlg);
        v[f.name] = f.type === 'checkbox' ? input.checked : f.verbatim ? input.value : input.value.trim();
        if (f.type === 'password') input.value = '';
      }
      if (dlg.returnValue === 'ok' && reqRadios.some((f) => !v[f.name])) return resolve(null);
      resolve(dlg.returnValue === 'ok' ? v : null);
    }, { once: true });
  });
}

const fmtBytes = (n) => {
  if (n == null || isNaN(n)) return '—';
  const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0; n = Number(n);
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return (i === 0 ? Math.round(n) : n.toFixed(n < 10 ? 2 : 1)) + ' ' + u[i];
};
const fmtDur = (sec) => {
  sec = Math.max(0, Math.round(sec)); const d = Math.floor(sec / 86400), h = Math.floor(sec % 86400 / 3600), m = Math.floor(sec % 3600 / 60);
  return d ? `${d} 天 ${h} 小时` : h ? `${h} 小时 ${m} 分` : `${m} 分`;
};
const fmtTime = (ts) => {
  const d = new Date(ts); const p = (x) => String(x).padStart(2, '0');
  return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`;
};
const fmtReset = (ts) => {
  if (!ts) return '';
  const t = Math.round(new Date(ts).getTime() / 60000) * 60000; // 接口返回的秒数会抖，按整分钟显示
  return `${fmtTime(t)} 重置（还有 ${fmtDur((t - Date.now()) / 1000)}）`;
};
function meter(label, pct, right, sev) {
  const p = Math.max(0, Math.min(100, Number(pct) || 0));
  const cls = sev || (p >= 90 ? 'bad' : p >= 70 ? 'warn' : '');
  return `<div class="meter ${cls}"><div class="lab"><span>${esc(label)}</span><span>${esc(right)}</span></div><div class="track"><div class="fill" style="width:${p}%"></div></div></div>`;
}

// ---------------------------------------------------------------- 隐私遮挡（录屏、截图时遮住 IP 和邮箱）
let pvPeekUntil = 0;
const pvOn = () => store.get('privacy', true) && Date.now() > pvPeekUntil;
const pvIp = (ip) => (pvOn() && /^\d+\.\d+\.\d+\.\d+$/.test(ip || '') ? ip.replace(/^(\d+)\.\d+\.\d+\.(\d+)$/, '$1.*.*.$2') : ip || '');
const pvMail = (m) => (pvOn() && m && m.includes('@') ? m.replace(/^(.)[^@]*@/, '$1***@') : m || '');

// ---------------------------------------------------------------- 全局状态
async function copyText(t) {
  try { await navigator.clipboard.writeText(t); } catch {
    const ta = document.createElement('textarea');
    let copied = false;
    try {
      ta.value = t;
      (document.querySelector('dialog[open]') || document.body).append(ta);
      ta.select(); copied = document.execCommand('copy');
    } catch { /* 浏览器也可能禁用了旧的复制方法 */ }
    finally { ta.remove(); }
    if (!copied) {
      window.prompt('没能自动复制。选中下面的内容，按 Ctrl+C 或长按复制。', t);
      return false;
    }
  }
  toast('已复制', 'ok');
  return true;
}

const S = {
  st: null, ready: false, page: 'overview',
  accounts: [], usage: {}, tmux: [], sys: null, kiwi: null,
  terms: [], activeTerm: null, fsPath: null, desktop: null, dkLoaded: false,
};

// ---------------------------------------------------------------- 完成通知
// 本机程序每 4 秒从 VPS 取 Claude 的「做完了 / 等你确认」事件；这里负责页面里的提示和终端标签角标，
// 窗口不在前台时由本机程序弹 Windows 通知（所以要告诉它窗口现在是不是在前台、在看哪个终端）。
S.pings = new Map(); S.ntSeen = null;
function watchingTerm(sess) { return sess && S.page === 'term' && S.activeTerm === sess && !document.hidden && document.hasFocus(); }
function onNotify(n) {
  if (S.ntSeen == null) { S.ntSeen = n.seq; return; } // 刚打开页面：之前的不再提醒
  const fresh = n.list.filter((e) => e.seq > S.ntSeen);
  S.ntSeen = n.seq;
  let changed = false;
  for (const e of fresh) {
    if (e.ev === 'Flow') { if (!document.hidden) toast('工作流：' + e.msg, /等你批准|失败/.test(e.msg) ? 'warn' : 'ok'); if (S.page === 'flow' && typeof loadFlow === 'function') loadFlow(); continue; }
    if (e.ev === 'Chat') { if (!document.hidden && S.page !== 'flow') toast('主控 Claude 回复了：' + e.msg, 'ok'); continue; }
    if (e.ev === 'Notify') { if (!document.hidden) toast((e.title || 'VPS 提醒') + (e.msg ? '：' + e.msg : ''), e.level === 'err' ? 'err' : 'ok'); continue; }
    if (watchingTerm(e.sess)) continue;
    const label = e.ev === 'Notification' ? '在等你确认' : '做完了';
    const tab = S.terms.find((t) => t.name === e.sess);
    if (tab) { S.pings.set(tab.name, 'Claude ' + label); changed = true; }
    if (!document.hidden) toast(`Claude ${label} · ${e.sess ? (tab ? '终端 ' + e.sess : e.sess + '（没打开标签）') : '工作台'}${e.ev === 'Notification' && e.msg ? '：' + e.msg : ''}`, e.ev === 'Notification' ? 'warn' : 'ok');
  }
  if (changed) renderTabs();
}
let focusT = null;
function reportFocus() {
  clearTimeout(focusT);
  focusT = setTimeout(() => {
    if (S.st?.control === 'local') return;
    api('/api/notify', { method: 'POST', body: { action: 'focus', focused: !document.hidden && document.hasFocus(), page: S.page, term: S.activeTerm || '' } }).catch(() => {});
  }, 100);
}
window.addEventListener('focus', reportFocus);
window.addEventListener('blur', reportFocus); // 焦点进了终端 iframe 也会触发 blur：100 ms 后再看 hasFocus
document.addEventListener('visibilitychange', reportFocus);
setInterval(reportFocus, 60e3);

// ---------------------------------------------------------------- 页面切换
// 侧栏「服务器」一项下面的子页：页面各自独立（轮询按 S.page 判断），顶上用同一排标签切换
// 侧栏「AI」同理：AI 账号 / AI 工作流
const SERVER_TABS = [['env', '监测'], ['comp', '组件更新'], ['maint', '维护与快照'], ['logs', '服务日志']];
const AI_TABS = [['claude', 'AI 账号'], ['flow', 'AI 工作流']];
const SUBS = { server: [SERVER_TABS, 'srvTab'], ai: [AI_TABS, 'aiNavTab'] };
for (const [k, [tabs]] of Object.entries(SUBS)) {
  $$(`[data-sub="${k}"]`).forEach((el) => { el.innerHTML = tabs.map(([p, l]) => `<button role="tab" data-goto="${p}">${l}</button>`).join(''); });
}
function go(page) {
  if (S.st?.control === 'local' && (!S.features || S.features.vpsOps || !['flow','claude','settings'].includes(page) ||
      page === 'claude' && !S.features.accounts)) page = 'flow';
  if (!$('#page-' + page)) page = 'overview';
  S.page = page;
  $$('.nav nav button').forEach((b) => {
    const on = (b.dataset.group || b.dataset.page).split(' ').includes(page);
    b.classList.toggle('on', on);
    if (on) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
  });
  $$('[data-sub] button').forEach((b) => { const on = b.dataset.goto === page; b.classList.toggle('on', on); b.setAttribute('aria-selected', on); });
  for (const [tabs, key] of Object.values(SUBS)) if (tabs.some(([p]) => p === page)) store.set(key, page);
  $$('.page').forEach((p) => p.classList.toggle('on', p.id === 'page-' + page));
  store.set('page', page);
  if (page === 'desktop') { if (S.desktop) renderDesktopStatus(); refreshDesktop(); }
  if ((page === 'overview' || page === 'rescue') && S.st) renderConn();
  dkWatchPark();
  if (page === 'wb' && !S.wbLoaded && !S.wbBusy && S.ready) wbStart();
  if (page === 'term') { ensureTermLoaded(S.activeTerm); refreshTmux(); if (S.activeTerm && S.pings.delete(S.activeTerm)) renderTabs(); }
  reportFocus();
  if (page === 'claude' && S.features && !S.features.term) { localAccountPage(); }
  else if (page === 'claude') { loadAccounts(); refreshTmux(); loadVpsNet(); loadCollab(); if (typeof aiPage === 'function') aiPage(); }
  if (page === 'flow' && typeof flowPage === 'function') flowPage();
  if (page === 'sync' && typeof syncPage === 'function') syncPage();
  if (page === 'changes' && typeof changesPage === 'function') changesPage();
  if (page === 'files' && S.ready) listDir(S.fsPath || S.st.workDir);
  if (page === 'settings' && (!S.features || S.features.vpsOps)) renderSettings();
  if (typeof pageHook === 'function') pageHook(page);
  if (typeof fwRender === 'function' && typeof FW !== 'undefined' && FW.s) fwRender();
}
$$('.nav nav button').forEach((b) => b.addEventListener('click', () => {
  // 「服务器」回到上次看的那个子页
  if (b.dataset.page === 'env') return go(store.get('srvTab', 'env'));
  if (b.dataset.page === 'flow') return go(store.get('aiNavTab', 'claude')); // 「AI」默认先看账号
  go(b.dataset.page);
}));

// ---------------------------------------------------------------- 发行版：密钥备份状态
function loadKeyInfo() {
  api('/api/setup/info').then((i) => {
    $('#set-keyfile').textContent = i.keyFile;
    const b = i.keyBackup;
    $('#set-keybk').innerHTML = i.keyBackupOk
      ? `<span style="color:var(--ok)">✓ ${b.restored ? '这把密钥是从备份恢复的' : '已备份'}（${fmtTime(b.at)}${b.protected ? '，有口令' : '，没设口令'}）</span> ${esc(b.dir || '')}`
      : '<b style="color:var(--warn)">还没备份过当前密钥</b>';
  }).catch(() => {});
}

// ---------------------------------------------------------------- 发行版：服务器切换
async function openServerMenu() {
  const m = $('#srv-menu');
  if (!m.hidden) { m.hidden = true; return; }
  m.innerHTML = '<div class="none">正在检查各服务器…</div>'; m.hidden = false;
  let r; try { r = await api('/api/setup/servers'); } catch (e) { m.innerHTML = `<div class="none">${esc(e.message)}</div>`; return; }
  m.innerHTML = r.servers.map((x) => `<button data-sw="${esc(x.id)}" class="${x.id === r.current ? 'cur' : ''}">
      <span class="nm"><span class="dot ${x.ms == null ? 'bad' : 'ok'}"></span>${esc(x.label)}</span>
      <small>${x.id === r.current ? '当前' : x.ms == null ? '连不上' : x.ms + ' ms'}</small></button>`).join('')
    + '<div class="sep"></div><button data-sw="+"><span class="nm">＋ 添加服务器…</span></button><button data-sw="list"><span class="nm">管理服务器列表…</span></button>';
}
async function switchServer(id) {
  const m = $('#srv-menu');
  if (id === '+' || id === 'list') {
    if (!await ask('离开当前服务器', { text: '回到登录页。VPS 上的终端会话、Claude 和桌面都会继续运行。', ok: '去登录页' })) return;
    try { await api('/api/setup/logout', { method: 'POST', body: {} }); location.href = '/login.html'; }
    catch (e) { toast(e.message, 'err'); }
    return;
  }
  if (id === S.st.current) { m.hidden = true; return; }
  m.innerHTML = '<div class="none">正在连接…（用本机密钥登录并检查服务器）</div>';
  try {
    const r = await api('/api/setup/enter', { method: 'POST', body: { id } });
    if (r.go === '/') { store.set('page', 'overview'); location.reload(); } else location.href = r.go + (r.reason ? '?reason=' + r.reason : '');
  } catch (e) {
    if (e.code === 'hostkey') { location.href = '/login.html?verify=' + encodeURIComponent(id); return; }
    m.innerHTML = `<div class="none" style="color:var(--bad,#f85149)">${esc(e.message)}</div><button data-sw="list"><span class="nm">去登录页</span></button>`;
  }
}
document.addEventListener('click', (e) => {
  const sw = e.target.closest('[data-sw]'); if (sw) { switchServer(sw.dataset.sw); return; }
  if (e.target.closest('#srv-btn')) { openServerMenu(); return; }
  const m = $('#srv-menu'); if (m && !m.hidden && !e.target.closest('#srv-menu')) m.hidden = true;
});

// ---------------------------------------------------------------- 发行版：在线更新
function renderUpdate(u) {
  const pill = $('#upd-pill'), ver = $('#set-ver'), line = $('#set-upd');
  const dl = u?.dl || {}, active = ['downloading', 'verifying', 'launching'].includes(dl.state);
  const busy = !!(active || u?.checking || S.updAction);
  const available = !!(u?.available && u.latest?.version && !u.error && !u.stateError);
  const progress = dl.total > 0 ? ' ' + Math.min(100, Math.floor((dl.got || 0) * 100 / dl.total)) + '%' : '…';
  const text = !u ? ''
    : u.stateError ? '没读到更新状态。' + u.stateError
    : !u.enabled ? '这个安装包没有配置更新源'
    : active ? (dl.state === 'downloading' ? '正在下载新版本' + progress : dl.state === 'verifying' ? '正在校验…' : '马上重启到新版本…')
    : S.updAction === 'check' || u.checking ? '正在检查…'
    : u.error ? '检查更新失败：' + u.error
    : S.updAction === 'install' ? '正在开始更新…'
    : dl.state === 'error' ? '更新失败：' + (dl.err || '请稍后重试')
    : available ? '有新版本 ' + u.latest.version
    : u.failed ? u.failed.version + ' 没能启动，已退回 ' + u.current + '。请等下个版本。'
    : u.checkedAt ? '已是最新（' + fmtTime(u.checkedAt) + ' 检查）' : '启动半分钟后自动检查';
  if (pill) {
    pill.hidden = !(available || active);
    pill.disabled = busy || !available;
    pill.textContent = text + (!busy && available ? '，点这里更新' : '');
  }
  if (ver && u) ver.textContent = u.current || '';
  if (line) line.textContent = text;
  if (dl.state === 'error' && S.updErr !== text) { S.updErr = text; toast(text, 'err'); }
  if (dl.state !== 'error') S.updErr = '';
  if (typeof window !== 'undefined') window.LPP?.update?.(u && { ...u, text, busy, available });
}
function updateState(u) {
  if (S.st) S.st.update = u;
  renderUpdate(u);
}
async function readUpdate() {
  if (S.updAction === 'check' || S.updAction === 'install' || S.features?.productUpdate === false) return;
  const rev = S.updRev = (S.updRev || 0) + 1;
  let u;
  try { u = await api('/api/update/state'); }
  catch (e) { u = e.status === 404 ? null : { stateError: e.message }; }
  if (rev === S.updRev) updateState(u);
  return u;
}
async function checkUpdate() {
  if (S.updAction || S.st?.update?.checking) return;
  S.updAction = 'check'; S.updRev = (S.updRev || 0) + 1;
  renderUpdate(S.st?.update);
  let u;
  try {
    u = await api('/api/update/check', { method: 'POST', body: {}, timeout: 22000 });
    if (!u || typeof u.available !== 'boolean') throw Error('没有收到完整的更新状态。');
  } catch (e) {
    u = { ...S.st?.update, stateError: '', checking: false, enabled: true, available: false, error: e.message };
  } finally { S.updAction = ''; updateState(u); }
  if (u.error) return toast('检查更新失败：' + u.error, 'err');
  if (u.checking || !u.enabled || u.dl?.state === 'error') return;
  if (u.available && u.latest) { if (S.st.edition !== 'loop') return doUpdate(); }
  else if (u.failed) toast('上次更新没能启动，已退回 ' + u.current, 'warn');
  else if (u.checkedAt && !u.available) toast('已是最新版本', 'ok');
}
async function doUpdate() {
  const u = S.st?.update, version = u?.latest?.version;
  const canInstall = x => x?.available && x.latest?.version === version && !x.error && !x.checking &&
    !['downloading', 'verifying', 'launching'].includes(x.dl?.state);
  if (!version || !canInstall(u) || S.updAction) return;
  S.updAction = 'confirm'; renderUpdate(u);
  try {
    const notes = esc(u.latest.notes || '（没有写更新说明）').split('\n').join('<br>');
    const changes = u.latest.mode === 'app' ? '只更新程序文件' : '下载完整安装包';
    const warning = S.st.edition === 'loop' ? '正在跑的任务会中断。' : 'VPS 上的终端、Claude、桌面不受影响。';
    if (!await ask('更新到 ' + version, { html: '<b>更新内容</b><br>' + notes + '<br><br>大小 ' + fmtBytes(u.latest.size) + '。' +
      changes + '，校验通过后程序会关掉再自己打开。' + warning + await quitNote('update'), ok: '下载并更新' })) return;
    const fresh = await api('/api/update/state');
    updateState(fresh);
    if (!canInstall(fresh) || fresh.latest.dl?.sha256 !== u.latest.dl?.sha256) return toast('更新内容已变，请重新查看版本和说明。', 'warn');
    S.updAction = 'install'; S.updRev = (S.updRev || 0) + 1;
    const next = await api('/api/update/install', { method: 'POST', headers: { 'x-update-version': version }, body: {}, timeout: 20000 });
    if (!next?.dl?.state) throw Error('没有收到安装状态。');
    updateState(next);
    if (next.dl.state === 'error') return;
    toast('正在下载新版本…');
    waitForUpdate(u.current, version);
  } catch (e) {
    updateState({ stateError: '请先到设置查看更新进度，再决定是否重试。' + e.message });
    toast('不能确定更新进度，请先到设置查看状态。' + e.message, 'err');
  } finally { S.updAction = ''; renderUpdate(S.st?.update); }
}
function waitForUpdate(from, version) {
  const t0 = Date.now();
  const tick = async () => {
    if (Date.now() - t0 > 10 * 60e3) return toast('更新等太久了，请手动重新打开' + (S.st.edition === 'loop' ? '回环' : ' VPS 控制台'), 'err');
    try {
      const h = await api('/api/hello', { timeout: 5000 });
      if (h.version && h.version !== from) return location.reload();
      const u = await api('/api/update/state');
      updateState(u);
      if (u.dl?.state === 'error') return;
      if (u.failed?.version === version) return toast('更新没能启动，已退回 ' + from + '。', 'warn');
    } catch { /* 重启时暂时断开，等它再上线 */ }
    setTimeout(tick, 1500);
  };
  setTimeout(tick, 1500);
}

// ---------------------------------------------------------------- 连接状态
const STATE_TEXT = { idle: '未连接', connecting: '连接中…', disconnecting: '正在断开…', up: '已连接', down: '已断开' };
// 状态轮询不叠发（12-16 C12）：每次请求编号，只用最新一次的结果（慢回来的旧结果丢掉，不把新状态盖回去）；
// 2 秒定时那一路上一个没回来就不再发（pollState），换页 / 存设置这类主动刷新照发、并作废还在路上的旧请求
async function refreshState() {
  const seq = ++ST_REQ.seq; ST_REQ.busy++;
  try { return await stateOnce(seq); } finally { ST_REQ.busy--; }
}
async function stateOnce(seq) {
  const stale = () => seq !== ST_REQ.seq;
  let st;
  try {
    st = await api('/api/state');
    if (stale()) return;
    if (!st.loggedIn && st.edition === 'product') {
      // 等切换请求收下新 cookie 后再跳页，不把过渡状态交给概览和设置页。
      if (st.tunnel.state !== 'disconnecting') location.href = '/login.html';
      return;
    }
    const [connection, notify, update] = await Promise.all([
      S.st?.connectionRevision === st.connectionRevision && S.connection && !st.tunnel.hasError ? S.connection : api('/api/connection'),
      st.control === 'local' ? null : api('/api/notify').catch(() => S.st?.notify),
      st.edition === 'product' ? api('/api/update/state').catch(() => S.st?.update) : null,
    ]);
    if (stale()) return;
    S.connection = connection; st.notify = notify; st.update = st.edition === 'loop' ? S.st?.update : update;
    st.tunnel.err = st.tunnel.hasError ? connection.tunnelError : '';
  } catch (e) {
    if (stale()) return;
    $('#conn').className = 'conn down'; $('#conn-text').textContent = e.status === 401 ? '请从启动器重新打开窗口' : '连不上本机程序';
    if ($('#lp-boot')) return e;
    if (S.st?.edition === 'loop') S.ready = false;
    return;
  }
  const wasReady = S.ready;
  S.st = st; S.ready = st.tunnel.ready && st.tunnel.state === 'up';
  if (st.notify) onNotify(st.notify);
  // 发行版：没登录就回登录页；只在个人版有的东西藏起来
  if (st.edition === 'product') {
    if (!S.edApplied) {
      S.edApplied = true;
      for (const el of document.querySelectorAll('[data-ed]')) el.hidden = el.dataset.ed !== 'product';
      if (st.control !== 'local') loadKeyInfo();
    }
  }
  if (st.control === 'local') {
    $('#host-label').textContent = '本机控制面';
    if (!S.features || S.features.vpsOps) for (const button of $$('.nav nav [data-page]:not([data-page="flow"]), [data-goto="claude"], [data-act="fl-node-add"], #srv-btn')) {
      button.disabled = true; button.title = '本机版不提供';
    }
    $('#conn').className = 'conn ' + st.tunnel.state;
    $('#conn-text').textContent = st.tunnel.err || (S.ready ? '本机已连接' : '本机控制面启动中');
    if (st.edition === 'loop') void readUpdate(); // 可选的更新服务不挡住本机工作
    if (S.ready && !wasReady && (!S.features || S.features.vpsOps || S.page === 'flow')) {
      if (st.edition === 'loop') refreshLoopWork();
      else go('flow');
    }
    return;
  }
  $('#host-label').textContent = `${S.connection.user || ''}@${pvIp(S.connection.host)}`;
  if (st.edition === 'product') {
    renderUpdate(st.update);
    $('#srv-name').textContent = S.connection.serverLabel || pvIp(S.connection.host);
    $('#srv-btn .dot').className = 'dot ' + (st.tunnel.state === 'up' ? 'ok' : st.tunnel.state === 'down' ? 'bad' : '');
  }
  $('#conn').className = 'conn ' + st.tunnel.state;
  $('#conn-text').textContent = st.tunnel.state === 'up' && st.tunnel.rtt != null ? `已连接 · ${st.tunnel.rtt} ms` : STATE_TEXT[st.tunnel.state] || st.tunnel.state;
  $('#conn').title = st.tunnel.err || '经 SSH 隧道到 VPS 的往返延迟';
  // 连接图表只在概览 / 网络急救页显示，别的页面不用每 2 秒重画（切过去时 go() 会画一次）
  if (S.page === 'overview' || S.page === 'rescue') renderConn();
  if (S.ready && !wasReady) onReady();
  // 远程桌面单独一条 SSH，比主隧道晚几秒连上：连上（或重连上）时再加载 / 重连查看页
  const deskUp = S.ready && st.tunnel.desk;
  const deskCame = deskUp && !S.deskUp;
  S.deskUp = deskUp;
  if (deskCame) { const had = S.dkLoaded; if (S.desktop) renderDesktopStatus(); if (had) loadDesktopFrame(true); }
  if (!S.ready && wasReady) toast('隧道断开，正在自动重连…', 'err');
}
const ST_REQ = { seq: 0, busy: 0 }; // refreshState 的请求编号 / 在路上的个数
function pollState() { if (!ST_REQ.busy) refreshState(); }
function onReady() {
  loadAccounts(); refreshSys(); refreshTmux(); loadKiwi();
  // 网络恢复后重连：当前看着的终端马上连，其余的标记一下，切过去时再连（220 ms 的线路上 N 个同时握手会一起慢）
  for (const t of S.terms) {
    if (!t.frame || !t.frame.src) continue;
    if (S.page === 'term' && t.name === S.activeTerm) t.frame.src = ttydUrl(t); else t.stale = true;
  }
  if (S.dkLoaded && S.deskUp) loadDesktopFrame(true);
  if (S.page === 'files') listDir(S.fsPath || S.st.workDir);
  if (S.page === 'desktop') refreshDesktop();
  if (S.page === 'term' && S.activeTerm) activateTerm(S.activeTerm);
}

function renderConn() {
  const st = S.st; const t = st.tunnel;
  $('#ov-rtt').textContent = t.rtt ?? '—';
  const hist = t.hist || [];
  const vals = hist.map((h) => h.ms).filter((v) => v != null);
  const max = Math.max(200, ...vals) * 1.1;
  const n = Math.max(hist.length - 1, 1);
  const pts = hist.map((h, i) => h.ms == null ? null : `${(i / n * 300).toFixed(1)},${(48 - h.ms / max * 46).toFixed(1)}`);
  const line = pts.filter(Boolean).join(' ');
  const gaps = hist.map((h, i) => h.ms == null ? `<rect class="gap" x="${(i / n * 300 - 2).toFixed(1)}" y="0" width="4" height="48"/>` : '').join('');
  $('#ov-spark').innerHTML = line ? `<polygon class="area" points="0,48 ${line} 300,48"/><polyline points="${line}"/>${gaps}` : '';
  const avg = vals.length ? Math.round(vals.reduce((a, b) => a + b, 0) / vals.length) : null;
  const loss = hist.length ? Math.round(100 * hist.filter((h) => h.ms == null).length / hist.length) : 0;
  const r = st.route || {};
  const routeText = r.iface == null ? '检测中' : r.direct ? `直连（${r.iface}）` : `经 ${r.iface} 绕行`;
  $('#ov-conn-kv').innerHTML = `
    <dt>SSH 目标</dt><dd class="mono">${esc(S.connection.user)}@${esc(pvIp(S.connection.host))}</dd>
    <dt>近 6 分钟</dt><dd>平均 ${avg ?? '—'} ms · 超时 ${loss}% · 重连 ${t.restarts} 次</dd>
    <dt>线路</dt><dd>${esc(routeText)}</dd>${t.err ? `<dt>状态</dt><dd class="muted">${esc(t.err)}</dd>` : ''}`;
  if (typeof ovConn === 'function') ovConn();
  const hint = $('#ov-route-hint');
  if (r.iface && !r.direct) {
    hint.hidden = false;
    hint.innerHTML = `到 VPS 的流量正经本机 VPN（${esc(r.iface)}）绕行，这是延迟偏高的主要原因。<button class="link" data-goto="rescue">去测速并直连</button>`;
  } else hint.hidden = true;
}

// ---------------------------------------------------------------- 服务器资源
async function refreshSys() {
  if (!S.ready) return;
  try { S.sys = await vps('/sys'); } catch { return; }
  const s = S.sys;
  const memUsed = s.mem.total - s.mem.avail; const swapUsed = s.swap.total - s.swap.free; const diskUsed = s.disk.total - s.disk.free;
  const rate = s.net.rate;
  $('#ov-sys').innerHTML =
    meter(`CPU（${s.cpus} 核）`, s.cpu ?? 0, s.cpu == null ? '…' : `${s.cpu.toFixed(0)}% · 负载 ${s.load.map((x) => x.toFixed(2)).join(' ')}`) +
    meter('内存', memUsed / s.mem.total * 100, `${fmtBytes(memUsed)} / ${fmtBytes(s.mem.total)}`) +
    meter('交换区', s.swap.total ? swapUsed / s.swap.total * 100 : 0, `${fmtBytes(swapUsed)} / ${fmtBytes(s.swap.total)}`) +
    meter('磁盘 /', diskUsed / s.disk.total * 100, `剩 ${fmtBytes(s.disk.free)} / ${fmtBytes(s.disk.total)}`) +
    `<dl class="kv"><dt>网络</dt><dd>${rate ? `↓ ${fmtBytes(rate.rx)}/s · ↑ ${fmtBytes(rate.tx)}/s` : '…'}（开机以来 ↓${fmtBytes(s.net.rx)} ↑${fmtBytes(s.net.tx)}）</dd>
     <dt>已运行</dt><dd>${fmtDur(s.uptime)}</dd>
     <dt>远程桌面</dt><dd>${s.desktop.xvfb && s.desktop.vnc ? '运行中' : '未启动'}</dd></dl>`;
  S.desktop = s.desktop; renderDesktopStatus();
  if (typeof afterSys === 'function') afterSys();
}

// ---------------------------------------------------------------- KiwiVM 流量
async function loadKiwi(force) {
  const el = $('#ov-traffic');
  if (!S.st.kiwiConfigured) { el.innerHTML = '<p class="small">本月流量：<button class="link" data-goto="settings">填 KiwiVM API 后显示</button></p>'; return; }
  try { S.kiwi = await api('/api/kiwivm' + (force ? '?force=1' : '')); } catch (e) { el.innerHTML = `<p class="small">读取失败：${esc(e.message)}</p>`; return; }
  const k = S.kiwi;
  if (!k.data) { el.innerHTML = `<p class="small">读取失败：${esc(k.error || '未知')}</p>`; return; }
  const d = k.data;
  el.innerHTML = meter('已用', d.used / d.total * 100, `${fmtBytes(d.used)} / ${fmtBytes(d.total)}`) +
    `<dl class="kv"><dt>重置</dt><dd>${fmtReset(d.nextReset)}</dd><dt>机房</dt><dd>${esc(d.location || '—')}</dd></dl>` +
    (k.error ? `<p class="small">最近一次刷新失败：${esc(k.error)}</p>` : '');
}

// ---------------------------------------------------------------- Claude 账号与余量
const LIMIT_LABEL = { session: '5 小时窗口', weekly_all: '本周 · 全部模型', weekly_opus: '本周 · Opus', weekly_sonnet: '本周 · Sonnet' };
const USAGE_ERR = {
  not_logged_in: '这个账号还没登录。点「打开 Claude」在终端里登录。',
  token_expired: '凭证已过期。打开一次这个账号的 Claude，它会自动续期，然后再刷新余量。',
  token_invalid: '凭证失效（可能在别处退出了登录）。打开这个账号的 Claude 重新 /login。',
  network: 'VPS 访问官方接口失败，稍后再试。',
  rate_limited: '官方额度接口限流了，先停一会儿不查（强制刷新也不发）。',
  custom_endpoint: '这个账号配了自定义接口地址，不拿它去查官方额度。',
};
const usageWhen = (u) => u.retryAt ? '（' + new Date(u.retryAt).toTimeString().slice(0, 5) + ' 后再查）' : u.detail && u.error === 'custom_endpoint' ? '（' + u.detail + '）' : '';
function usageBars(u) {
  if (!u) return '<p class="muted small">读取中…</p>';
  if (u.error) return `<div class="err">${esc((USAGE_ERR[u.error] || '读取失败：' + u.error) + usageWhen(u))}</div>`;
  const d = u.data; let out = '';
  if (d.limits && d.limits.length) {
    for (const l of d.limits) {
      const sev = l.severity === 'critical' ? 'bad' : l.severity === 'warning' ? 'warn' : '';
      out += meter(LIMIT_LABEL[l.kind] || l.kind, l.percent, `${Math.round(l.percent)}%${l.resets_at ? ' · ' + fmtReset(l.resets_at) : l.is_active === false ? ' · 未开始' : ''}`, sev);
    }
  } else {
    for (const [k, lab] of [['five_hour', '5 小时窗口'], ['seven_day', '本周 · 全部模型'], ['seven_day_opus', '本周 · Opus'], ['seven_day_sonnet', '本周 · Sonnet']]) {
      if (d[k]) out += meter(lab, d[k].utilization, `${Math.round(d[k].utilization)}%${d[k].resets_at ? ' · ' + fmtReset(d[k].resets_at) : ''}`);
    }
  }
  const ex = d.extra_usage;
  if (ex && ex.is_enabled) out += `<div class="meta">额外用量已开启${ex.utilization != null ? ` · 已用 ${Math.round(ex.utilization)}%` : ''}</div>`;
  out += `<div class="meta">更新于 ${fmtTime(u.at)}${u.cached ? '（缓存）' : ''}</div>`;
  return out || '<p class="muted small">接口没有返回限额数据</p>';
}
async function loadAccounts() {
  if (!S.ready) return;
  try {
    const [r] = await Promise.all([vps('/accounts'), loadAccountDedupe('claude')]);
    S.accounts = r.accounts;
  } catch (e) { $('#accounts').innerHTML = `<p class="muted">读取失败：${esc(e.message)}</p>`; return; }
  renderAccounts();
  await Promise.all(S.accounts.map((a) => loadUsage(a.slot)));
}
async function loadUsage(slot, force) {
  try { S.usage[slot] = await vps(`/usage?slot=${encodeURIComponent(slot)}${force ? '&force=1' : ''}`); } catch (e) { S.usage[slot] = { error: 'network', detail: e.message }; }
  renderAccounts();
}
function subBadge(a) {
  if (!a.loggedIn) return '<span class="badge off">未登录</span>';
  const s = (a.subscription || '').toLowerCase();
  return `<span class="badge ${s.includes('max') ? 'max' : s.includes('pro') ? 'pro' : ''}">${esc(a.subscription || '已登录')}</span>`;
}
function renderAccounts() {
  const box = $('#accounts');
  $('#ai-remove-all-claude').innerHTML = bulkAccountRemove('claude');
  if (!S.accounts.length) { box.innerHTML = '<p class="muted">没有账号</p>'; renderQuotaOverview(); return; }
  box.innerHTML = S.accounts.map((a) => {
    const sess = S.tmux.filter((t) => t.slot === a.slot);
    return `<div class="card acct" data-slot="${esc(a.slot)}">
      <div class="top"><div class="who"><div class="slot">${esc(a.slot)}${duplicateBadge('claude', a.slot)}</div><div class="mail">${esc(pvMail(a.email) || a.dir)}</div></div>${subBadge(a)}</div>
      ${usageBars(S.usage[a.slot])}
      <div class="row wrap"><button class="btn sm primary" data-act="open-claude" data-slot="${esc(a.slot)}">打开 Claude</button>
        <button class="btn sm" data-act="usage-one" data-slot="${esc(a.slot)}">刷新余量</button>
        <button class="btn sm" data-act="vn-slot" data-slot="${esc(a.slot)}" title="本机开 claude.ai，用这个账号自己的浏览器资料，网页从 VPS 出去">网页版（VPS 网络）</button>${accountRemoveButton('claude', a.slot)}</div>
      <div class="sess">${sess.length ? sess.map((t) => `<div class="sess-item"><span>${esc(t.name)} <span class="muted">· ${t.attached ? '有窗口接着' : '后台运行'}</span></span><button class="link" data-act="attach" data-name="${esc(t.name)}">接入</button></div>`).join('') : '<div class="muted small">没有正在运行的会话</div>'}</div>
      <div class="meta">${esc(a.dir)}${a.org ? ' · ' + esc(a.org) : ''}</div>
    </div>`;
  }).join('');
  renderQuotaOverview();
}
function renderQuotaOverview() {
  const el = $('#ov-quota');
  if (!S.accounts.length) return;
  el.innerHTML = S.accounts.map((a) => {
    const u = S.usage[a.slot];
    let body;
    if (!u) body = '<p class="muted small">读取中…</p>';
    else if (u.error) body = `<div class="meta">${esc(u.error === 'not_logged_in' ? '未登录' : USAGE_ERR[u.error] ? USAGE_ERR[u.error].split('。')[0] : u.error)}</div>`;
    else {
      const ls = (u.data.limits || []).filter((l) => l.kind === 'session' || l.kind === 'weekly_all');
      body = ls.length ? ls.map((l) => meter(LIMIT_LABEL[l.kind], l.percent, `${Math.round(l.percent)}%${l.resets_at ? ' · ' + fmtTime(l.resets_at) + ' 重置' : ''}`, l.severity === 'critical' ? 'bad' : l.severity === 'warning' ? 'warn' : '')).join('') : usageBars(u);
    }
    return `<div class="qrow"><div class="qh"><b>${esc(a.slot)}</b>${subBadge(a)}<span class="muted small">${esc(pvMail(a.email))}</span></div>${body}</div>`;
  }).join('');
}

async function addAccount() {
  const v = await ask('添加 Claude 账号', {
    text: '新账号会放在 VPS 的 ~/.claude-名字 目录。建好后自动打开终端，在里面完成登录。',
    fields: [{ name: 'name', label: '名字（字母、数字、- 或 _）', placeholder: '例如 work', required: true }], ok: '创建并登录',
  });
  if (!v || !v.name) return;
  try { await vps('/accounts', { method: 'POST', body: { name: v.name } }); } catch (e) { return toast(e.message, 'err'); }
  toast(`账号 ${v.name} 已创建，在终端里登录`, 'ok');
  await loadAccounts();
  openClaude(v.name);
}

// ---------------------------------------------------------------- 终端（ttyd + tmux）
// 终端里能开的 agent：claude（按账号）、codex、agy（反重力）、team（三家分屏协同）
const AGENTS = { claude: 'Claude', codex: 'Codex', agy: '反重力', team: '协同', 'agy-login': '反重力登录', 'codex-login': 'Codex 登录', 'codex-login-web': 'Codex 登录', 'x-login': '登录' };
function termArgs(t) {
  const ho = t.ho ? '1' : ''; // 接手：新 agent 先读 .agents/handoff.md
  switch (t.kind) {
    case 'claude': return ['claude', t.name, t.slot, t.dir || '', t.sid || '', ho];
    case 'codex': case 'agy': return [t.kind, t.name, t.dir || '', t.sid || '', ho, t.slot || '', t.model || '', t.effort || '']; // 账号空 = 当前账号；模型空 = 默认
    case 'agy-login': case 'codex-login': return [t.kind, t.name, t.slot || 'default'];
    case 'codex-login-web': return ['codex-login-web', t.name, t.slot || 'default'];
    case 'x-login': return ['x-login', t.name, t.slot || ''];
    case 'team': return ['team', t.name, t.slot || 'default', t.dir || '', ...(t.models || [])];
    default: return ['shell', t.name, t.dir || ''];
  }
}
function ttydUrl(t) {
  const q = new URLSearchParams();
  const args = termArgs(t);
  args.forEach((a) => q.append('arg', a));
  return `http://${location.hostname}:${S.st.local.ttyd}/_vpsc/open/?${q}`;
}
function saveTerms() { store.set('terms', S.terms.map(({ name, kind, slot, dir, sid }) => ({ name, kind, slot, dir, sid }))); }
function shortId() { return Date.now().toString(36).slice(-5); }
function openTerm(t, { focus = true } = {}) {
  let ex = S.terms.find((x) => x.name === t.name);
  if (!ex) { ex = { ...t }; S.terms.push(ex); saveTerms(); }
  renderTabs();
  if (focus) { activateTerm(ex.name); go('term'); }
  return ex;
}
function ensureTermLoaded(name) {
  const t = S.terms.find((x) => x.name === name);
  if (!t || !S.ready) return;
  if (!t.frame) {
    t.frame = document.createElement('iframe');
    t.frame.setAttribute('allow', 'clipboard-read; clipboard-write');
    $('#term-wrap').append(t.frame);
  }
  if (!t.frame.src || t.stale) { t.stale = false; t.frame.src = ttydUrl(t); }
}
function activateTerm(name) {
  S.activeTerm = name;
  if (S.page === 'term') S.pings.delete(name);
  reportFocus();
  ensureTermLoaded(name);
  for (const t of S.terms) if (t.frame) t.frame.classList.toggle('on', t.name === name);
  renderTabs();
  const t = S.terms.find((x) => x.name === name);
  if (t && t.frame) setTimeout(() => t.frame.focus(), 50);
}
function closeTerm(name) {
  const i = S.terms.findIndex((x) => x.name === name);
  if (i < 0) return;
  const [t] = S.terms.splice(i, 1);
  if (t.frame) t.frame.remove();
  saveTerms();
  if (S.activeTerm === name) S.activeTerm = S.terms.length ? S.terms[Math.min(i, S.terms.length - 1)].name : null;
  if (S.activeTerm) activateTerm(S.activeTerm); else renderTabs();
}
function renderTabs() {
  $('#term-tablist').innerHTML = S.terms.map((t) => `<div class="tab ${t.name === S.activeTerm ? 'on' : ''}" data-tab="${esc(t.name)}">
    <span class="k ${t.kind === 'claude' ? '' : t.kind === 'shell' ? 'sh' : t.kind === 'codex-login' || t.kind === 'codex-login-web' ? 'codex' : esc(t.kind)}">${t.kind === 'claude' ? esc(t.slot) : t.kind === 'shell' ? 'sh' : (AGENTS[t.kind] || esc(t.kind)) + (t.slot && t.kind !== 'team' && t.slot !== 'default' ? '·' + esc(t.slot) : '')}</span>${esc(t.name)}${S.pings.has(t.name) ? `<span class="ping" title="${esc(S.pings.get(t.name))}"></span>` : ''}
    <button class="x" data-close="${esc(t.name)}" title="关闭标签（会话继续在后台运行）">×</button></div>`).join('');
  $('#term-empty').style.display = S.terms.length ? 'none' : '';
  $('#term-count').textContent = S.terms.length || '';
  $('#term-ping').hidden = !S.terms.some((t) => S.pings.has(t.name));
  const act = S.terms.find((t) => t.name === S.activeTerm);
  $('#term-target').hidden = !(act && act.kind === 'team');
  $('#ho-btn').disabled = !(act && ['claude', 'codex', 'agy'].includes(act.kind)) || Boolean(S.ho);
}
$('#term-tablist').addEventListener('click', (e) => {
  const c = e.target.closest('[data-close]'); if (c) { e.stopPropagation(); return closeTerm(c.dataset.close); }
  const t = e.target.closest('[data-tab]'); if (t) activateTerm(t.dataset.tab);
});
function newShell(dir) {
  if (!S.ready) return toast('隧道还没连上', 'err');
  openTerm({ kind: 'shell', name: 'sh-' + shortId(), dir: dir || '' });
}
function openClaude(slot, dir) { return openAgent('claude', { slot, dir }); }
// 模型列表（VPS 上各家 CLI 自己给的；缓存 10 分钟）→ 对话框里的「模型」「推理强度」两个下拉框
const MODELS = {};
let modelGeneration = 0;
window.addEventListener('lp:acct', () => {
  modelGeneration++;
  for (const k of Object.keys(MODELS)) delete MODELS[k];
});
// 空清单只记 30 秒：节点刚连上时反重力的模型还没探完（agy models 要二三十秒），空的记 10 分钟会让 Code 页这家一直只有「默认」，
// 而派单页读的是节点后来报上的清单（12-15 两页对不上）。strict（Code 页）读到空的按没读到处理：显示「重试」，下次打开菜单再读。
const MODELS_TTL = 600e3, MODELS_EMPTY_TTL = 30e3;
async function modelList(tool, { strict = false } = {}) {
  const c = MODELS[tool], generation = modelGeneration;
  if (c && Date.now() - c.at < (c.list.length ? MODELS_TTL : MODELS_EMPTY_TTL)) {
    if (strict && !c.list.length) throw Error('没读到模型列表');
    return c.list;
  }
  try {
    const r = await vps('/flow/models?tool=' + tool, { timeout: 15000 });
    if (!Array.isArray(r?.list) || generation !== modelGeneration) throw Error('模型清单有变化，请重新读取。');
    MODELS[tool] = { at: Date.now(), list: r.list };
    if (strict && !r.list.length) throw Error('没读到模型列表');
    return r.list;
  } catch (e) {
    if (strict) throw e;
    return generation === modelGeneration && c ? c.list : [];
  }
}
// 下拉框里模型说明太长就截断加「…」（完整说明放 title 悬停看）
const mdesc = (d, n = 28) => (d.length > n ? d.slice(0, n).trimEnd() + '…' : d);
const EFFORT_NAME = { minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '很高', max: '最高', ultra: '极限', persistent: '持续' };
async function modelFields(tool, prefix = '') {
  const list = await modelList(tool);
  if (!list.length) return [];
  const [m0, e0] = store.get('mdl.' + tool, ['', '']);
  const efforts = [...new Set(list.flatMap((m) => m.efforts))];
  const m = { name: tool + 'Model', label: prefix + '模型', value: m0, options: [['', '默认'], ...list.map((x) => [x.id, x.name + (x.desc ? ' · ' + mdesc(x.desc) : '')])] };
  const e = efforts.length ? { name: tool + 'Effort', label: prefix + '推理强度', value: e0, options: [['', '默认'], ...efforts.map((x) => [x, EFFORT_NAME[x] ? `${EFFORT_NAME[x]}（${x}）` : x])] } : null;
  return e ? [m, e] : [m];
}
async function openAgent(kind, { slot, dir, sid, ho } = {}) {
  if (!S.ready) return toast('隧道还没连上', 'err');
  // Claude / 协同默认 default 账号；Codex / 反重力没指定账号就交给 VPS 用「当前账号」
  if (kind === 'claude' || kind === 'team') slot = slot || 'default';
  let mo = {};
  if (dir === undefined) {
    const title = kind === 'claude' ? `打开 Claude（${slot}）` : kind === 'team' ? '三家协同：Claude | Codex | 反重力 分屏' : `打开 ${AGENTS[kind]}${slot ? '（' + slot + '）' : ''}`;
    // Codex / 反重力按任务选模型和推理强度（上次选的记住）
    const mf = [];
    const pick = async (tool, label) => {
      mf.push(...(await modelFields(tool, label)));
    };
    if (kind === 'codex' || kind === 'team') await pick('codex', kind === 'team' ? 'Codex ' : '');
    if (kind === 'agy' || kind === 'team') await pick('agy', kind === 'team' ? '反重力 ' : '');
    const v = await ask(title, { fields: [{ name: 'dir', label: '工作目录', value: store.get('lastDir', S.st.workDir) }, ...mf], ok: '打开' });
    if (!v) return;
    dir = v.dir; store.set('lastDir', dir);
    mo = v;
    for (const k of ['codex', 'agy']) if (v[k + 'Model'] !== undefined) store.set('mdl.' + k, [v[k + 'Model'], v[k + 'Effort']]);
  }
  if (kind === 'agy' && !slot && !sid) {
    try {
      const r = await vps('/flow/account-rank?executor=agy&model=' + encodeURIComponent(mo.agyModel || ''));
      if (r.slot) { slot = r.slot; toast('反重力挑 ' + slot + '：' + r.reason, 'ok'); }
    } catch { /* 排序不可用，终端沿用当前账号 */ }
  }
  const pre = { claude: `cc-${slot}`, codex: 'cx', agy: 'ag', team: 'team' }[kind];
  const t = { kind, name: `${pre}-${shortId()}`.slice(0, 40), slot: slot || undefined, dir, sid, ho };
  if (kind === 'codex' || kind === 'agy') { t.model = mo[kind + 'Model'] || ''; t.effort = mo[kind + 'Effort'] || ''; }
  if (kind === 'team') t.models = [mo.codexModel || '', mo.codexEffort || '', mo.agyModel || '', mo.agyEffort || ''];
  return openTerm(t);
}
function agentMenu() {
  const m = $('#agent-menu'); m.hidden = !m.hidden;
  if (!m.hidden) amFillCurrent();
}
// 菜单里写上每家当前用的账号（邮箱按隐私遮挡显示），读不到就保持原文字
async function amFillCurrent() {
  for (const tool of ['codex', 'agy']) {
    vps('/ai/accounts?tool=' + tool).then((L) => {
      const el = $('#am-cur-' + tool);
      if (!L.installed) { el.textContent = 'VPS 上还没装'; return; }
      const a = L.accounts.find((x) => x.current) || L.accounts[0];
      el.textContent = a ? (a.loggedIn ? '当前：' + (a.email ? pvMail(a.email) : a.slot) : '当前账号还没登录') : '还没有账号';
    }).catch(() => {});
  }
  const d = (S.accounts || []).find((a) => a.slot === 'default');
  if (d && d.email) $('#am-cur-claude').textContent = 'default：' + pvMail(d.email);
}
document.addEventListener('click', (e) => { if (!e.target.closest('.menu-anchor')) for (const id of ['#agent-menu', '#ho-menu', '#links-menu']) { const m = $(id); if (m) m.hidden = true; } });

// ---- 终端里的链接：VPS 端把被拆成几行的长链接拼回来，这里复制 / 用 VPS 网络打开
async function linksMenu() {
  const m = $('#links-menu');
  if (!m.hidden) { m.hidden = true; return; }
  if (!S.activeTerm) return toast('先打开一个终端标签', 'err');
  m.innerHTML = '<div class="none">读取中…</div>'; m.hidden = false;
  let r; try { r = await vps('/tmux/links?name=' + encodeURIComponent(S.activeTerm)); } catch (e) { m.innerHTML = `<div class="none">${esc(friendlyErr(e))}</div>`; return; }
  S.links = r.links;
  m.innerHTML = r.links.length ? r.links.map((u, i) => {
    let host = ''; try { host = new URL(u).host; } catch { /* 不是标准网址 */ }
    return `<div class="link-item"><span class="lk-t" title="${esc(u)}"><b>${esc(host || '链接')}</b> <small>${esc(u.length > 90 ? u.slice(0, 90) + '…' : u)}</small></span>
      <span class="row"><button class="btn sm primary" data-act="link-copy" data-i="${i}">复制</button><button class="btn sm" data-act="link-local" data-i="${i}" title="用本机默认浏览器打开（走本机网络）">本机打开</button><button class="btn sm" data-act="link-vpsnet" data-i="${i}" title="本机开浏览器，网页从 VPS 出去（登录时 IP 和 VPS 一致）">VPS 网络打开</button></span></div>`;
  }).join('') + '<div class="none small">最新的在最上面。登录后把网页上的验证码粘回终端（可以用下面的输入框发）。</div>'
    : '<div class="none">这个终端里没找到链接</div>';
}
async function linkCopy(i) {
  const u = (S.links || [])[i]; if (!u) return;
  try { await navigator.clipboard.writeText(u); toast(`已复制（${u.length} 个字符）`, 'ok'); } catch { toast('复制失败：窗口没拿到剪贴板权限，点一下页面再试', 'err'); }
  $('#links-menu').hidden = true;
}

// ---- 交接：让当前 agent 把进度写进 .agents/handoff.md，写好后在同一目录开另一家接着做
const HO_WRITE = (dir) => `请把我们目前的工作写成一份交接说明，保存到 ${dir.replace(/\/+$/, '')}/.agents/handoff.md（没有 .agents 文件夹就新建；已有这个文件就整份覆盖）。`
  + '要写清楚：1. 目标；2. 已完成的（改过哪些文件、关键决定）；3. 没做完的和下一步；4. 注意事项和踩过的坑；5. 怎么验证。'
  + '接手的是另一个 AI 编程助手，看不到我们的对话，所以要写到它只看这份文件就能接着干。写完只回复「交接说明已写好」，不要做别的。';
function hoMenu() {
  const m = $('#ho-menu');
  if (!m.hidden) { m.hidden = true; return; }
  const t = S.terms.find((x) => x.name === S.activeTerm); if (!t) return;
  m.innerHTML = ['claude', 'codex', 'agy'].filter((k) => k !== t.kind)
    .map((k) => `<button data-act="handoff" data-kind="${k}"><span>交给 ${AGENTS[k]}</span><small>${k === 'claude' ? 'default 账号' : ''}</small></button>`).join('');
  m.hidden = false;
}
async function handoff(kind) {
  $('#ho-menu').hidden = true;
  const t = S.terms.find((x) => x.name === S.activeTerm);
  if (!t || !['claude', 'codex', 'agy'].includes(t.kind)) return;
  if (!S.ready) return toast('隧道还没连上', 'err');
  const v = await ask(`交接：${AGENTS[t.kind]} → ${AGENTS[kind]}`, {
    html: `先让 <b>${esc(AGENTS[t.kind])}</b> 把目前的进度写进工作目录的 <code>.agents/handoff.md</code>，写好后自动在同一目录打开 <b>${esc(AGENTS[kind])}</b>，它会先读这份说明再接着做。<br>原来的标签不关，随时可以回去。`,
    fields: [{ name: 'dir', label: '工作目录（两边都用这个）', value: t.dir || store.get('lastDir', S.st.workDir), required: true }], ok: '开始交接',
  });
  if (!v) return;
  let start;
  try { start = await vps('/handoff?dir=' + encodeURIComponent(v.dir.trim())); } catch (e) { return toast(friendlyErr(e), 'err'); }
  try { await vps('/tmux/send', { method: 'POST', body: { name: t.name, text: HO_WRITE(start.dir), enter: true } }); } catch (e) { return toast('没发出去：' + e.message, 'err'); }
  S.ho = { from: t.name, kind, dir: start.dir, mtime: start.mtime, at: Date.now(), last: 0 };
  renderHo(); renderTabs();
}
async function pollHo() {
  const h = S.ho; if (!h || !S.ready) return;
  if (Date.now() - h.at > 15 * 60e3) { S.ho = null; renderHo(); renderTabs(); return toast('等了 15 分钟还没写好交接说明，已取消', 'err'); }
  let r; try { r = await vps('/handoff?dir=' + encodeURIComponent(h.dir)); } catch { return; }
  if (S.ho !== h || !r.exists || r.mtime <= h.mtime || !r.size) return;
  // 文件刚变：再等一轮没再变才算写完（有的 agent 分几次写）
  if (r.mtime !== h.last) { h.last = r.mtime; return; }
  S.ho = null; renderHo();
  toast(`交接说明写好了，正在打开 ${AGENTS[h.kind]}`, 'ok');
  openAgent(h.kind, { dir: h.dir, ho: true });
}
function renderHo() {
  const el = $('#ho-st');
  el.hidden = !S.ho;
  if (S.ho) el.innerHTML = `等 ${esc(S.ho.from)} 写交接说明… <button class="link" data-act="ho-cancel">取消</button>`;
}
async function refreshTmux() {
  if (!S.ready) return;
  try { S.tmux = (await vps('/tmux')).sessions; } catch { return; }
  // 标签对应的会话已经不在了（被结束），标记一下
  renderAccounts();
}
function attachMenu() {
  const m = $('#attach-menu');
  if (!m.hidden) { m.hidden = true; return; }
  const open = new Set(S.terms.map((t) => t.name));
  const list = S.tmux.filter((t) => !open.has(t.name));
  m.innerHTML = list.length ? list.map((t) => `<button data-act="attach" data-name="${esc(t.name)}"><span>${esc(t.name)}</span><small>${t.agent === 'team' ? '三家协同' : t.agent && t.agent !== 'claude' ? AGENTS[t.agent] || esc(t.agent) : t.slot ? 'Claude · ' + esc(t.slot) : t.windows + ' 个窗口'}${t.attached ? ' · 已有窗口' : ''}</small></button>`).join('') : '<div class="none">没有其它正在运行的会话</div>';
  m.hidden = false;
  refreshTmux().then(() => { if (!m.hidden && S.tmux.length !== list.length + open.size) { m.hidden = true; attachMenu(); } });
}
document.addEventListener('click', (e) => { const m = $('#attach-menu'); if (m && !e.target.closest('.menu-anchor')) m.hidden = true; });
function attach(name) {
  $('#attach-menu').hidden = true;
  const s = S.tmux.find((t) => t.name === name);
  // 接入已有会话时，命令行参数会被 tmux 忽略，只用名字
  const kind = s && (s.agent || (s.slot ? 'claude' : null));
  openTerm(kind && AGENTS[kind] ? { kind, name, slot: s.slot || undefined } : { kind: 'shell', name });
}
// ---- 多 agent 协同卡片（Claude 账号页）
async function loadCollab() {
  if (!S.ready) return;
  try { S.collab = await vps('/collab'); } catch (e) { $('#collab').innerHTML = `<p class="muted">${esc(friendlyErr(e))}</p>`; return; }
  renderCollab();
}
function renderCollab() {
  const c = S.collab; if (!c) return;
  const yes = (t) => `<span class="badge ok">${t}</span>`;
  const no = (t) => `<span class="badge off">${t}</span>`;
  const cx = c.codex, ag = c.agy;
  const claudeAll = c.claude.length && c.claude.every((s) => s.linked);
  const claudeSome = c.claude.some((s) => s.linked);
  const row = (left, right) => `<div class="collab-row"><div>${left}</div><div class="row">${right}</div></div>`;
  $('#collab').innerHTML = [
    row(`<b>Codex</b> ${cx.installed ? yes(esc(cx.version)) : no('没装')} ${cx.installed ? (cx.loggedIn ? yes('已登录') : no('没登录')) : ''} ${cx.installed && !cx.sandbox.ok ? no('沙箱不可用') : ''}`,
      `<button class="btn sm" data-act="new-agent" data-kind="codex" ${cx.installed ? '' : 'disabled'}>打开 Codex</button>`),
    cx.installed && !cx.sandbox.ok ? `<p class="small warn">Codex 跑命令要用的 bwrap 沙箱被系统挡了（${esc(cx.sandbox.why)}）：现在它读不了文件、跑不了命令，只能聊天。原因是 Ubuntu 24.04 默认不让普通用户建沙箱，修法是加一条只放行 bwrap 的 AppArmor 规则（要 sudo）。</p>` : '',
    row(`<b>反重力（Antigravity CLI）</b> ${ag.installed ? yes(esc(ag.version)) : no('没装')}`,
      ag.installed ? '<button class="btn sm" data-act="new-agent" data-kind="agy">打开反重力</button>' : '<button class="btn sm" data-act="collab-install-agy">安装</button>'),
    ag.installed ? '<p class="small muted">第一次打开要登录：SSH 下它会给一个链接，复制到本机浏览器（或「用 VPS 网络打开网页」）登录 Google，再把页面上的验证码贴回终端。</p>' : '',
    row(`<b>Claude 能叫 Codex 帮忙</b> ${c.claude.map((s) => (s.linked ? yes : no)(esc(s.slot))).join(' ')}`,
      (claudeAll ? '' : `<button class="btn sm primary" data-act="collab-link" data-target="claude" ${cx.installed && c.bridge ? '' : 'disabled'}>开启（所有账号）</button>`)
      + (claudeSome ? '<button class="btn sm" data-act="collab-unlink" data-target="claude">关闭</button>' : '')),
    row(`<b>反重力能叫 Codex 帮忙</b> ${ag.linked ? yes('已开') : no('没开')}`,
      ag.linked ? '<button class="btn sm" data-act="collab-unlink" data-target="agy">关闭</button>'
        : `<button class="btn sm primary" data-act="collab-link" data-target="agy" ${ag.installed && cx.installed && c.bridge ? '' : 'disabled'}>开启</button>`),
    row('<b>三家分屏</b> <span class="small muted">一个终端标签里左中右 Claude | Codex | 反重力，同一个目录；下方输入框可选发给谁</span>',
      '<button class="btn sm" data-act="new-agent" data-kind="team">打开三家分屏</button>'),
    '<p class="small muted">开启后，在 Claude / 反重力里直接说「让 Codex 审一下这段代码」之类，它会调用 codex 工具（已经开着的会话要重开才生效）。'
      + '<b>Claude 调反重力不做</b>：个人 Google 账号下，Google 条款不允许把 agy 包进别的 agent 或应用，有封号风险；以后换成 Gemini API key 可以再加。</p>',
  ].join('');
}
async function collabSet(target, on) {
  try {
    const r = await vps('/collab', { method: 'POST', body: { action: on ? 'link' : 'unlink', target } });
    if (r.errors && r.errors.length) toast(r.errors.join('；'), 'err');
    else toast(on ? '已开启' + (r.note ? '，' + r.note : '') : '已关闭', 'ok');
  } catch (e) { toast(friendlyErr(e), 'err'); }
  loadCollab();
}
async function installAgy() {
  const v = await ask('安装 Antigravity CLI', { text: '在 VPS 上运行 Google 官方安装脚本（脚本自己校验 sha512，装到 ~/.local/bin/agy）。进度在「服务器 → 组件更新」里看。', ok: '安装' });
  if (!v) return;
  try { await vps('/components', { method: 'POST', body: { name: 'agy' } }); toast('开始安装，去「服务器 → 组件更新」看进度', 'ok'); } catch (e) { toast(friendlyErr(e), 'err'); }
}
// ---- 最近的 Claude 会话：点一下在新终端里 claude --resume
function agoText(ms) {
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 90) return '刚刚';
  if (s < 3600) return Math.round(s / 60) + ' 分钟前';
  if (s < 86400) return Math.round(s / 3600) + ' 小时前';
  return Math.round(s / 86400) + ' 天前';
}
const tildeDir = (d) => String(d || '').replace(/^\/(home\/[^/]+|root)(?=\/|$)/, '~');
async function resumeMenu() {
  const m = $('#resume-menu');
  if (!m.hidden) { m.hidden = true; return; }
  if (!S.ready) return toast('隧道还没连上', 'err');
  m.innerHTML = '<div class="none">读取中…</div>'; m.hidden = false;
  let r; try { r = await vps('/sessions?n=30'); } catch (e) { m.innerHTML = `<div class="none">${esc(friendlyErr(e))}</div>`; return; }
  S.recent = r.list;
  m.innerHTML = r.list.length ? r.list.map((s) => `<button data-act="resume" data-sid="${esc(s.sid)}" ${s.resumable ? '' : 'disabled title="工作目录已经不在了（或不在主目录里），没法续聊"'}>
      <span class="rs-t">${esc(s.title || '（无标题）')}</span>
      <small>${esc(s.slot)} · ${esc(tildeDir(s.cwd) || '?')} · ${agoText(s.mtime)}</small></button>`).join('')
    : '<div class="none">还没有 Claude 会话记录</div>';
}
// 回环版界面没有会话续接菜单（12-05 终审：每次点击都抛错）
document.addEventListener('click', (e) => { const m = $('#resume-menu'); if (m && !e.target.closest('.menu-anchor')) m.hidden = true; });
async function resumeSession(sid) {
  $('#resume-menu').hidden = true;
  const s = (S.recent || []).find((x) => x.sid === sid); if (!s || !s.resumable) return;
  const open = S.terms.find((t) => t.sid === s.sid);
  if (open) return activateTerm(open.name), go('term');
  // 两分钟内还在写：多半另一个终端里正开着，同一份记录两边一起聊会乱
  // （从这里续聊出去的标签已经关了、但 tmux 会话还在跑的，也算在内）
  if (Date.now() - s.mtime < 120e3) {
    const v = await ask('这个会话刚刚还在动', { text: `「${s.title}」最近 2 分钟还在更新，可能另一个终端里正开着。\n想看那个正在跑的，用「接入会话」；确定要在新终端里接着这份记录聊，点「续聊」。`, ok: '续聊' });
    if (!v) return;
  }
  openTerm({ kind: 'claude', name: `cc-${s.slot}-${shortId()}`.slice(0, 40), slot: s.slot, dir: s.cwd, sid: s.sid });
}
async function killActive() {
  const name = S.activeTerm; if (!name) return;
  const v = await ask('结束会话', { html: `结束 <b>${esc(name)}</b>？里面正在跑的程序（包括 Claude）会被关掉。只想收起的话，点标签上的 × 就行。`, ok: '结束' });
  if (!v) return;
  try { await vps('/tmux/kill', { method: 'POST', body: { name } }); } catch (e) { return toast(e.message, 'err'); }
  closeTerm(name); refreshTmux();
}

// ---------------------------------------------------------------- 远程桌面
// 两种画面：
//   视频（默认）：VPS 上的 Selkies 把桌面编成 H.264 视频，经 WebRTC + UDP 纠错通道推过来，30 帧、带声音。
//                 页面 = 127.0.0.1:16081（经远程桌面通道），画面走 UDP，见 remote/desktop.sh、local/stream.js
//   兼容模式：noVNC（查看页 viewer.html 由 VPS 上的 websockify 提供；参数放 # 后面，不发给服务器）。
//             全走 SSH，UDP 被挡也能用，但 220 ms 的线路上一卡一卡。视频开不起来时自动退回这个
const VIEWER_VER = 3;
const viewerOrigin = () => `http://${location.hostname}:${S.st.local.novnc}`;
const streamOrigin = () => `http://${location.hostname}:${S.st.local.stream || 16081}`;
let dkFallback = ''; // 这次视频不通退回了兼容模式（原因）；换画质或点「重新连接」再试视频
function wantVideo() { return $('#dk-quality').value !== 'compat' && !dkFallback && Boolean(S.st && S.st.stream && S.st.stream.available); }
// 视频档位："自动"按实测带宽选（视频是固定码率，和往返时间无关）
function dkTier() { const v = $('#dk-quality').value; return Q_NAME[v] ? v : autoQ.v; }
function dkMode() {
  // 旧引擎 x11vnc 不能按窗口改分辨率，只能缩放
  return S.desktop && S.desktop.engine === 'x11vnc' ? 'scale' : $('#dk-mode').value;
}
// ---- 画质"自动"：按往返时间 + 实测带宽选档（测速走大文件通道，不卡终端）
const autoQ = { q: 'balanced', v: 'balanced', at: 0, mbps: null, rtt: null };
// noVNC 的档（兼容模式和"自动"都按测速选）
function dkQuality() { const v = $('#dk-quality').value; return Q_NAME[v] ? v : autoQ.q; }
// 视频：码率 + 30% 纠错冗余要跑得满；测速走 SSH（TCP），比 UDP 实际能跑的偏低，所以门槛放得松
function pickTier(mbps) { return mbps < 4 ? 'smooth' : mbps >= 15 ? 'sharp' : 'balanced'; }
function pickQuality(mbps, rtt) {
  if (rtt > 400 || mbps < 4) return 'smooth';
  if (mbps >= 25 && rtt < 150) return 'sharp';
  return 'balanced';
}
const Q_NAME = { smooth: '流畅', balanced: '均衡', sharp: '清晰' };
// 画质档同时定 Xvnc 每秒最多推几帧：帧少了放视频时画面数据少，不会把隧道排满（Xvnc 默认 60）
const Q_FPS = { smooth: 15, balanced: 24, sharp: 30 };
let fpsSent = null;
function applyFps(force) {
  const fps = Q_FPS[dkQuality()];
  if (S.dkEngine !== 'vnc' || !S.ready || !(S.desktop && S.desktop.vnc) || (!force && fps === fpsSent)) return;
  fpsSent = fps;
  // 旧版服务端没有这个接口：不报错，只是帧率不变
  vps('/desktop/fps', { method: 'POST', body: { fps } }).then((r) => { if (!r.ok) fpsSent = null; }, () => { fpsSent = null; });
}
function renderQNow() {
  const el = $('#dk-qnow');
  if (el.dataset.wait) return;
  const v = $('#dk-quality').value;
  const link = autoQ.mbps == null ? '测速中…' : `${autoQ.mbps} Mbps · ${autoQ.rtt} ms`;
  el.title = dkFallback ? '视频模式没连通：' + dkFallback + '。点「重新连接」再试' : '';
  if (S.dkEngine === 'video') el.textContent = v === 'auto' ? `视频 → ${Q_NAME[autoQ.v]}（${link}）` : '视频 · 30 帧';
  else if (S.dkEngine === 'vnc') {
    const why = dkFallback ? '兼容（视频没连通）' : v === 'compat' ? '兼容模式' : '';
    el.textContent = why + (v === 'auto' || v === 'compat' ? ` → ${Q_NAME[autoQ.q]}（${link}）` : '');
  } else el.textContent = '';
}
async function measureLink(force) {
  if (!['auto', 'compat'].includes($('#dk-quality').value) || !S.ready) return renderQNow();
  if (!force && Date.now() - autoQ.at < 5 * 60e3) return renderQNow();
  autoQ.at = Date.now(); renderQNow();
  try {
    const kb = 2048, t0 = performance.now();
    const r = await api(`/api/vps/speed?kb=${kb}`, { raw: true, cache: 'no-store' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    await r.arrayBuffer();
    const rtt = (S.st && S.st.tunnel.rtt) || 200;
    const sec = Math.max(0.05, (performance.now() - t0 - rtt) / 1000); // 扣掉一个往返（请求本身）
    autoQ.mbps = Math.round(kb * 1024 * 8 / sec / 1e5) / 10;
    autoQ.rtt = rtt;
    const q = pickQuality(autoQ.mbps, rtt);
    if (q !== autoQ.q) { autoQ.q = q; dkPost({ type: 'opts', q }); applyFps(); }
    // 视频换档要重启 Selkies（画面断 2–3 秒）：只在打开视频时按测速定一次，看的过程中不跟着变
    autoQ.v = pickTier(autoQ.mbps);
  } catch (e) { autoQ.mbps = null; autoQ.at = 0; if (e.code === 'pc_only') toast(e.message, 'err'); }
  renderQNow();
}
function desktopUrl(password) {
  const h = new URLSearchParams({ pw: password, parent: location.origin, q: dkQuality(), mode: dkMode() });
  return `${viewerOrigin()}/_vpsc/open/viewer.html?v=${VIEWER_VER}#${h}`;
}
function dkFrame() { return $('#dk-wrap iframe'); }
// 离开桌面页（或窗口最小化）满 1 分钟就断开画面：页面藏起来视频照样每秒推 1.5–4 Mbps，VPS 也一直在编码，
// 白吃流量。桌面本身不停，回到桌面页自动重连（几秒）。兼容模式开着「声音」时不断，免得听着的声音被掐掉。
let dkParkTimer = null;
function dkWatchPark() {
  const seen = S.page === 'desktop' && !document.hidden;
  if (seen || !S.dkLoaded) { clearTimeout(dkParkTimer); dkParkTimer = null; return; }
  if (dkParkTimer) return;
  dkParkTimer = setTimeout(() => {
    dkParkTimer = null;
    if ((S.page === 'desktop' && !document.hidden) || !S.dkLoaded || (S.dkEngine !== 'video' && audio.on)) return;
    const f = dkFrame(); if (f) f.remove();
    S.dkLoaded = false; S.dkConn = null; S.dkEngine = null; dkSeq++;
    renderQNow();
  }, 60e3);
}
function dkPost(m) { const f = dkFrame(); if (f && f.contentWindow) f.contentWindow.postMessage(m, viewerOrigin()); }
let pendingClip = null; // 远程复制的文字，查看页自己写不进本机剪贴板时，等控制台拿到焦点再写
let clipToast = { n: -1, t: 0 };
function clipCopied(n) {
  // 一次复制服务器可能连发几条，2 秒内同样长度的只提示一次
  if (clipToast.n === n && Date.now() - clipToast.t < 2000) return;
  clipToast = { n, t: Date.now() };
  toast(`远程复制的 ${n} 个字已放进本机剪贴板`, 'ok');
}
async function writeClip(text) {
  try { await navigator.clipboard.writeText(text); pendingClip = null; clipCopied(text.length); } catch { pendingClip = text; }
}
window.addEventListener('focus', () => { if (pendingClip) writeClip(pendingClip); });
window.addEventListener('message', async (e) => {
  const f = dkFrame();
  if (!S.st || e.origin !== viewerOrigin() || !f || e.source !== f.contentWindow) return;
  const m = e.data || {};
  if (m.type === 'status') S.dkConn = m.state;
  else if (m.type === 'clip-remote') writeClip(m.text);
  else if (m.type === 'clip-copied') clipCopied(m.n);
  else if (m.type === 'clip-image') {
    // 远程桌面里按了 Ctrl+V，本机剪贴板是截图：传上去放进远程剪贴板，再让查看页补发 V
    try { await sendImage(m.blob, 'desktop'); toast('截图已粘贴到远程桌面', 'ok'); } catch (err) { toast('截图没传上去：' + err.message, 'err'); }
    dkPost({ type: 'image-done', id: m.id });
  }
});
function renderDesktopStatus() {
  const d = S.desktop || {};
  const dots = [['xvfb', '显示'], ['wm', '窗口'], ['vnc', 'VNC'], ['web', '网页']].map(([k, l]) => [d[k], l]);
  if (d.stream && d.stream.installed) dots.push([d.stream.running && d.stream.fec, '视频']);
  // 工具栏要一排放下：只画点，名字放悬停提示
  $('#dk-status').innerHTML = dots.map(([on, l]) => `<span title="${l}：${on ? '正常' : '没起来'}"><i class="${on ? 'on' : ''}"></i></span>`).join('');
  const running = d.xvfb && d.vnc && d.web;
  $('#dk-empty').style.display = running ? 'none' : '';
  const waiting = running && !S.deskUp;
  const wasWaiting = Boolean($('#dk-qnow').dataset.wait);
  $('#dk-qnow').dataset.wait = waiting ? '1' : '';
  if (waiting) $('#dk-qnow').textContent = '桌面通道连接中…'; else if (wasWaiting) renderQNow();
  if (running && S.page === 'desktop' && !S.dkLoaded && S.deskUp) loadDesktopFrame();
}
let dkSeq = 0;
async function loadDesktopFrame(force) {
  if (S.dkLoaded && !force) return;
  S.dkLoaded = true;
  const seq = ++dkSeq;
  let f = dkFrame();
  if (!f) { f = document.createElement('iframe'); f.className = 'on'; f.setAttribute('allow', 'autoplay; clipboard-read; clipboard-write; fullscreen; screen-wake-lock'); $('#dk-wrap').append(f); }
  if (wantVideo()) {
    $('#dk-qnow').textContent = '正在打开视频（约 10 秒）…';
    // 换档会重启 Selkies：先把旧页面撤掉，免得它在重启期间不停重连
    if (f.src && !f.src.startsWith('about:')) f.src = 'about:blank';
    if ($('#dk-quality').value === 'auto' && autoQ.mbps == null) await measureLink();
    let r;
    try { r = await api('/api/stream/start', { method: 'POST', body: { tier: dkTier(), resize: dkMode() === 'remote' } }); } catch (e) { r = { ok: false, error: e.message }; }
    if (seq !== dkSeq) return; // 期间又换了档 / 点了重新连接
    if (r.ok) {
      S.dkEngine = 'video'; S.dkConn = null;
      if (audio.on) stopAudio(); // 视频自带声音
      renderAudioBtn();
      f.src = streamOrigin() + '/_vpsc/open/';
      renderQNow();
      watchVideo(seq);
      return;
    }
    if (/稍等/.test(r.error || '')) { S.dkLoaded = false; return toast(r.error, 'err'); }
    dkFallback = r.error || '启动失败';
    toast('视频模式没开起来（' + dkFallback + '），先用兼容模式', 'err');
  }
  S.dkEngine = 'vnc';
  renderAudioBtn();
  measureLink(); applyFps(true); // 桌面可能刚重启（回到默认 24 帧），或别的窗口改过，每次加载都按当前档设一次
  try {
    const { password } = await api('/api/desktop/password');
    if (seq === dkSeq) f.src = desktopUrl(password);
  } catch (e) {
    if (seq === dkSeq) { S.dkLoaded = false; toast(e.message, 'err'); }
  }
  renderQNow();
}
// 视频页面开了 20 秒，纠错通道还没收到 VPS 发来的画面 = UDP 被挡（VPS 防火墙 / 安全组 / 本机网络），退回兼容模式
function watchVideo(seq) {
  // 连上大约要 5–8 秒：到时把声音开关同步过去，20 秒检查时再补一次
  setTimeout(() => { if (seq === dkSeq && S.dkEngine === 'video') syncVideoSound(); }, 8e3);
  setTimeout(async () => {
    if (seq !== dkSeq || S.dkEngine !== 'video') return;
    let s;
    try { s = await api('/api/stream/state'); } catch { return; }
    if (s.rxAgo != null && s.rxAgo < 20e3) return void syncVideoSound();
    dkFallback = s.fec !== 'up' ? '本机纠错程序没起来：' + (s.err || s.fec) : '20 秒没收到画面，UDP 60996 可能被挡';
    toast('视频画面没到（' + dkFallback + '），已切到兼容模式；诊断页有详情', 'err');
    loadDesktopFrame(true);
  }, 20e3);
}
async function refreshDesktop() {
  if (!S.ready) return;
  try { S.desktop = await vps('/desktop'); } catch { return; }
  renderDesktopStatus();
}
async function desktopAction(action, url) {
  if (!S.ready) return toast('隧道还没连上', 'err');
  toast(action === 'start' ? '正在启动桌面（约 5–10 秒）…' : action === 'stop' ? '正在停止桌面…' : '正在远程浏览器里打开…');
  try {
    const r = await vps('/desktop', { method: 'POST', body: { action, url } });
    if (!r.ok) throw new Error((r.out || r.error || '失败').split('\n').slice(-3).join(' '));
  } catch (e) { toast('桌面操作失败：' + e.message, 'err'); }
  if (action === 'stop') { const f = $('#dk-wrap iframe'); if (f) f.remove(); S.dkLoaded = false; S.dkConn = null; S.dkEngine = null; dkSeq++; stopAudio(); renderQNow(); }
  await refreshDesktop();
  if (action !== 'stop' && S.page === 'desktop') loadDesktopFrame(action === 'start');
}
// ---- 走 VPS 网络的本机浏览器（每个账号一套独立的浏览器资料，断了就打不开网页，不会改走本机网络）
async function vpsNetOpen(slot, url) {
  if (!S.ready) return toast('隧道还没连上', 'err');
  try {
    await api('/api/vpsnet', { method: 'POST', body: { action: 'open', slot, url } });
    toast(`已打开浏览器（${slot} 的资料，走 VPS 网络）`, 'ok');
  } catch (e) { toast(e.message, 'err'); }
  loadVpsNet(); setTimeout(loadVpsNet, 3500); // 连接 3 秒后才算「已连接」
}
async function vpsNetPrompt() {
  const slots = (S.accounts.length ? S.accounts : [{ slot: 'default' }]).map((a) => [a.slot, `${a.slot}${a.email ? ' · ' + pvMail(a.email) : ''}`]);
  const v = await ask('用 VPS 网络打开网页', {
    text: '在本机开一个单独的浏览器窗口，所有网页都从 VPS 出去（IP 和 VPS 上的 Claude Code 一样）。每个账号一套独立的浏览器资料，登录状态互不影响；VPS 连接断了网页就打不开，不会改走本机网络。\n登录 Claude 时：把终端里的授权链接粘到这里。',
    fields: [{ name: 'url', label: '网址', value: 'https://claude.ai/', required: true }, { name: 'slot', label: '浏览器资料（账号）', options: slots, value: 'default' }],
    ok: '打开',
  });
  if (!v || !v.url) return;
  return vpsNetOpen(v.slot || 'default', v.url.trim());
}
async function loadVpsNet() {
  const el = $('#vn-st'); if (!el) return;
  let s; try { s = await api('/api/vpsnet'); } catch { return; }
  const txt = !s.on ? '' : s.state === 'up' ? '● VPS 网络已连接' : s.state === 'down' ? '● VPS 网络断开，正在重连' + (s.err ? '：' + s.err : '') : '● VPS 网络连接中…';
  el.className = 'small ' + (s.state === 'up' ? 'ok' : s.on ? 'warn' : 'muted');
  el.innerHTML = s.on ? `${esc(txt)} <button class="link" data-act="vn-stop" title="断开后，开着的那些浏览器窗口打不开网页（不会改走本机网络）">断开</button>` : '';
}
async function openRemoteUrl() {
  const v = await ask('在远程浏览器打开', {
    text: '网址会在 VPS 的 Chrome 里打开（出口就是 VPS 的 IP）。登录 Claude 时把终端里的授权链接粘到这里。',
    fields: [{ name: 'url', label: '网址', placeholder: 'https://', required: true }], ok: '打开',
  });
  if (!v || !v.url) return;
  if (!/^https?:\/\//.test(v.url)) return toast('只能打开 http(s) 网址', 'err');
  if (!(S.desktop && S.desktop.xvfb && S.desktop.vnc)) await desktopAction('start');
  go('desktop');
  await desktopAction('open', v.url);
}
$('#dk-quality').addEventListener('change', async () => {
  store.set('vncQ', $('#dk-quality').value);
  api('/api/config', { method: 'POST', body: { vncQuality: $('#dk-quality').value } }).catch(() => {});
  dkFallback = ''; // 换档 = 再试一次视频
  measureLink(true);
  // 视频换档要重启 Selkies；视频 ↔ 兼容模式要换页面
  if (S.dkLoaded && (S.dkEngine === 'video' || wantVideo())) return loadDesktopFrame(true);
  dkPost({ type: 'opts', q: dkQuality() }); // noVNC 不用重连，当场生效
  applyFps();
});

// ---- 远程声音：agent 的 /audio 是 WebM(Opus) 直播流，用 MediaSource 边收边播
const audio = { on: false, el: null, ctl: null, timer: null };
function renderAudioBtn() {
  const b = $('#dk-audio'); if (!b) return;
  if (S.dkEngine === 'video') {
    // 视频模式：声音随视频走，默认开；按钮只管开关（在 VPS 上静音 Selkies 采的那一路，见 agent.js streamSound）
    const on = store.get('dkSound', true);
    b.classList.toggle('on', on);
    b.textContent = on ? '声音：开' : '声音：关';
    b.title = '视频模式的声音（随画面一起传）：点一下开 / 关';
    return;
  }
  b.title = '把远程桌面的声音传到本机播放（约 64 kbps，延迟约半秒）';
  b.classList.toggle('on', audio.on);
  b.textContent = audio.on ? '声音：开' : '声音';
}
// 把本机记住的开关同步到 VPS。Selkies 要等浏览器连上才开始采声音，所以视频连上后再发一次
async function syncVideoSound(toastIt) {
  const on = store.get('dkSound', true);
  try {
    const r = await vps('/desktop/sound', { method: 'POST', body: { on } });
    if (toastIt) toast(on ? '声音已打开' : '声音已关闭', 'ok');
    return r;
  } catch (e) { if (toastIt) toast('声音开关没生效：' + e.message, 'err'); }
}
function toggleVideoSound() {
  store.set('dkSound', !store.get('dkSound', true));
  renderAudioBtn();
  syncVideoSound(true);
}
function stopAudio() {
  audio.on = false;
  if (audio.ctl) audio.ctl.abort();
  if (audio.el) { audio.el.pause(); URL.revokeObjectURL(audio.el.src); audio.el.remove(); }
  clearInterval(audio.timer);
  Object.assign(audio, { el: null, ctl: null, timer: null });
  renderAudioBtn();
}
async function startAudio() {
  const MIME = 'audio/webm; codecs="opus"';
  if (!window.MediaSource || !MediaSource.isTypeSupported(MIME)) return toast('这个浏览器不支持播放远程声音', 'err');
  stopAudio();
  audio.on = true; renderAudioBtn();
  const ms = new MediaSource();
  const el = new Audio(); el.src = URL.createObjectURL(ms); audio.el = el;
  const ctl = new AbortController(); audio.ctl = ctl;
  await new Promise((r) => ms.addEventListener('sourceopen', r, { once: true }));
  const sb = ms.addSourceBuffer(MIME);
  sb.mode = 'sequence';
  const queue = [];
  const feed = () => { if (!sb.updating && queue.length && ms.readyState === 'open') sb.appendBuffer(queue.shift()); };
  // 自适应缓冲：网络（隧道）延迟会忽高忽低，缓冲太短就一卡一卡的。
  //   先攒够 target 秒再播；断音了就暂停、target 加 0.25 秒（最多 2 秒），攒够再接着播；
  //   一分钟没断过，target 每 10 秒往回收 0.1（最少 0.4）；
  //   攒多了用 1.04 倍速慢慢追（听不出来），差太多（网络卡死后一下涌进来）才直接跳。
  const jb = { target: 0.4, calmSince: Date.now(), waiting: true, blocked: false };
  const ahead = () => (sb.buffered.length ? sb.buffered.end(sb.buffered.length - 1) - el.currentTime : 0);
  const kick = () => {
    if (jb.waiting && !jb.blocked && ahead() >= jb.target) {
      jb.waiting = false;
      el.play().catch((e) => {
        // AbortError：play 还没真正开始就被断音时的 pause 打断了，正常现象，攒够了会再播，不提示
        if (e.name !== 'NotAllowedError' || audio.el !== el) return;
        // 真被浏览器拦了自动播放：只提示一次，等用户点一下页面再播
        jb.waiting = true; jb.blocked = true;
        toast('点一下页面就能听到远程声音（浏览器限制自动播放）', 'err');
        document.addEventListener('pointerdown', () => { jb.blocked = false; kick(); }, { once: true, capture: true });
      });
    }
  };
  el.addEventListener('waiting', () => {
    if (jb.waiting || !audio.on) return;
    jb.waiting = true; el.pause();
    jb.target = Math.min(2, jb.target + 0.25); jb.calmSince = Date.now(); jb.stalls = (jb.stalls || 0) + 1;
    const b = $("#dk-audio"); if (b) b.title = `网络抖动断过 ${jb.stalls} 次，现在缓冲 ${jb.target.toFixed(2)} 秒`;
  });
  sb.addEventListener('updateend', () => {
    // 只留最近 10 秒，免得内存一直涨
    if (!sb.updating && sb.buffered.length && el.currentTime - sb.buffered.start(0) > 15) { try { sb.remove(0, el.currentTime - 10); return; } catch { /* 下次再清 */ } }
    kick(); feed();
  });
  audio.timer = setInterval(() => {
    if (!sb.buffered.length || jb.waiting) return;
    if (Date.now() - jb.calmSince > 60e3 && jb.target > 0.4) { jb.target = Math.max(0.4, jb.target - 0.1); jb.calmSince = Date.now() - 50e3; }
    const a = ahead();
    if (a > jb.target + 3) { el.currentTime = sb.buffered.end(sb.buffered.length - 1) - jb.target; el.playbackRate = 1; }
    else el.playbackRate = a > jb.target + 0.3 ? 1.04 : 1;
  }, 250);
  try {
    const r = await api('/api/vps/audio', { raw: true, signal: ctl.signal, cache: 'no-store' });
    if (!r.ok) { const j = await r.json().catch(() => ({})); throw new Error(j.error || 'HTTP ' + r.status); }
    const rd = r.body.getReader();
    for (;;) {
      const { value, done } = await rd.read();
      if (done) break;
      queue.push(value); feed();
    }
    if (audio.on && audio.ctl === ctl) throw new Error('声音流断了');
  } catch (e) {
    if (e.name === 'AbortError' || audio.ctl !== ctl) return;
    stopAudio(); toast('远程声音：' + e.message, 'err');
  }
}
$('#dk-mode').addEventListener('change', () => {
  store.set('vncMode', $('#dk-mode').value);
  if (S.desktop && S.desktop.engine === 'x11vnc') toast('旧桌面不支持跟随窗口：点「停止桌面」再「启动桌面」换成新引擎', 'err');
  if (S.dkEngine === 'video') return loadDesktopFrame(true); // 视频：重启 Selkies 换成跟随 / 固定分辨率
  dkPost({ type: 'opts', mode: dkMode() });
});

// ---------------------------------------------------------------- 工作台（VPS 上的 CloudCLI，经隧道 13001 → agent 代理 3002 → 3001）
// 进页面就拉起；agent 负责启动服务、自动登录、把主目录的子文件夹登记成项目、导出聊天记录
const wbOrigin = () => `http://${location.hostname}:${S.st.local.workbench}`;
function wbEmpty(h, p, btn) {
  const f = $('#wb-wrap iframe'); if (f) f.classList.remove('on');
  $('#wb-empty').style.display = '';
  $('#wb-empty-h').textContent = h; $('#wb-empty-p').textContent = p;
  $('#wb-empty-btn').style.display = btn ? '' : 'none';
}
function renderWb() {
  const w = S.wb || {};
  $('#wb-status').innerHTML = `<span><i class="${w.running ? 'on' : ''}"></i>${w.running ? '运行中' : '已停止'}</span>`;
  if (w.root && document.activeElement !== $('#wb-root')) $('#wb-root').value = w.root.replace(/^\/home\/[^/]+/, '~');
  $('#wb-info').textContent = w.running ? [w.mem != null ? `${w.mem} MB` : '', w.chats ? `已导出 ${w.chats} 个会话` : ''].filter(Boolean).join(' · ') : '';
}
function wbFrame(token) {
  let f = $('#wb-wrap iframe');
  if (!f) {
    f = document.createElement('iframe');
    f.setAttribute('allow', 'clipboard-read; clipboard-write; fullscreen; microphone');
    $('#wb-wrap').append(f);
  }
  f.src = token ? `${wbOrigin()}/vpsc-login.html#t=${encodeURIComponent(token)}&tp=${S.st.local.ttyd}` : `${wbOrigin()}/`;
  f.classList.add('on'); $('#wb-empty').style.display = 'none';
  S.wbLoaded = true;
}
async function wbStart(root, popout) {
  if (!S.ready) return toast('隧道还没连上', 'err');
  S.wbBusy = true;
  if (!popout) wbEmpty('正在启动工作台…', '拉起 CloudCLI、自动登录、登记项目，第一次约 10 秒。', false);
  try {
    const r = await vps('/workbench', { method: 'POST', body: { action: 'start', root } });
    S.wb = r; renderWb();
    if (r.added) toast(`主目录里有 ${r.added} 个新文件夹，已登记成项目`, 'ok');
    if (popout) window.open(`${wbOrigin()}/vpsc-login.html#t=${encodeURIComponent(r.token || '')}&tp=${S.st.local.ttyd}`, '_blank');
    else wbFrame(r.token);
  } catch (e) {
    if (!popout) wbEmpty('工作台没有启动', e.message, true);
    toast('工作台：' + e.message, 'err');
  }
  S.wbBusy = false;
}
async function refreshWb() {
  if (!S.ready) return;
  try { S.wb = await vps('/workbench'); } catch { return; }
  renderWb();
  if (S.wbLoaded && !S.wb.running) { S.wbLoaded = false; wbEmpty('工作台已停止', '点下面的按钮重新启动。正在跑的对话停掉后会中断，聊天记录不会丢。', true); }
}

// ---------------------------------------------------------------- 本地输入框（终端 / 桌面共用）
async function sendImage(blob, to) {
  const r = await api(`/api/vps/clip/image?to=${to}`, { raw: true, method: 'PUT', headers: { 'content-type': blob.type }, body: blob });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || 'HTTP ' + r.status);
  return j;
}
const HIST_MAX = 30;
const compose = {};
function setupCompose(key) {
  const box = $(`#${key}-compose`);
  const ta = $('textarea', box);
  const c = compose[key] = { box, ta, chk: $('.chk input', box), hist: store.get('hist-' + key, []), hi: -1, busy: false };
  const fit = () => { ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight + 2, 180) + 'px'; };
  ta.addEventListener('input', fit);
  c.fit = fit;
  ta.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return; // 中文输入法正在选字
    if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.altKey) { e.preventDefault(); composeSend(key); return; }
    // 空着按 ↑ / ↓ 翻历史
    if ((e.key === 'ArrowUp' && (ta.value === '' || c.hi >= 0)) || (e.key === 'ArrowDown' && c.hi >= 0)) {
      if (!c.hist.length) return;
      e.preventDefault();
      c.hi = e.key === 'ArrowUp' ? Math.min(c.hi + 1, c.hist.length - 1) : c.hi - 1;
      ta.value = c.hi >= 0 ? c.hist[c.hi] : ''; fit();
    } else if (e.key.length === 1 || e.key === 'Backspace') c.hi = -1;
  });
  const takeImages = async (files) => {
    for (const f of files) {
      if (!/^image\/(png|jpeg|webp|gif)$/.test(f.type)) continue;
      ta.classList.add('busy');
      try {
        const r = await sendImage(f, key === 'dk' ? 'desktop' : 'file');
        if (key === 'dk') {
          if (S.dkEngine === 'video') await vps('/desktop/input', { method: 'POST', body: { paste: true } }); else dkPost({ type: 'paste' });
          toast('截图已粘贴到远程桌面', 'ok');
        }
        else {
          // 终端：插入图片在 VPS 上的路径，Claude 会自己去读这张图
          const s = ta.selectionStart, ins = (s && !/\s$/.test(ta.value.slice(0, s)) ? ' ' : '') + r.path + ' ';
          ta.setRangeText(ins, s, ta.selectionEnd, 'end'); fit();
          toast('截图已上传，路径已填进输入框', 'ok');
        }
      } catch (err) { toast('截图没传上去：' + err.message, 'err'); }
      ta.classList.remove('busy');
    }
  };
  ta.addEventListener('paste', (e) => {
    const files = [...(e.clipboardData && e.clipboardData.files || [])].filter((f) => f.type.startsWith('image/'));
    if (files.length) { e.preventDefault(); takeImages(files); }
  });
  ta.addEventListener('dragover', (e) => e.preventDefault());
  ta.addEventListener('drop', (e) => {
    const files = [...(e.dataTransfer && e.dataTransfer.files || [])].filter((f) => f.type.startsWith('image/'));
    if (files.length) { e.preventDefault(); takeImages(files); }
  });
  c.chk.checked = store.get('enter-' + key, c.chk.checked);
  c.chk.addEventListener('change', () => store.set('enter-' + key, c.chk.checked));
  const shown = store.get('compose-' + key, true);
  box.classList.toggle('off', !shown);
  $(`[data-act="compose-toggle"][data-for="${key}"]`).classList.toggle('on', shown);
}
async function composeSend(key) {
  const c = compose[key];
  const text = c.ta.value;
  const enter = c.chk.checked;
  if (c.busy || (!text && !enter)) return;
  if (key === 'term') {
    if (!S.activeTerm) return toast('先打开一个终端标签', 'err');
    if (!S.ready) return toast('隧道还没连上', 'err');
    c.busy = true; c.ta.classList.add('busy');
    const at = S.terms.find((x) => x.name === S.activeTerm);
    const pane = at && at.kind === 'team' ? $('#term-target').value : '';
    try { await vps('/tmux/send', { method: 'POST', body: { name: S.activeTerm, text, enter, pane } }); } catch (e) {
      c.busy = false; c.ta.classList.remove('busy');
      return toast('没发出去：' + e.message, 'err');
    }
    c.busy = false; c.ta.classList.remove('busy');
  } else {
    if (S.dkEngine === 'video') {
      // 视频模式：VPS 上把文字放进剪贴板再按 Ctrl+V（和兼容模式的做法一样，只是在服务端做）
      c.busy = true; c.ta.classList.add('busy');
      try { await vps('/desktop/input', { method: 'POST', body: { text, enter } }); } catch (e) {
        c.busy = false; c.ta.classList.remove('busy');
        return toast('没发出去：' + e.message, 'err');
      }
      c.busy = false; c.ta.classList.remove('busy');
    } else {
      if (S.dkConn !== 'up') return toast('远程桌面还没连上', 'err');
      dkPost({ type: 'type', text, enter });
    }
  }
  if (text.trim()) { c.hist = [text, ...c.hist.filter((h) => h !== text)].slice(0, HIST_MAX); store.set('hist-' + key, c.hist); }
  c.hi = -1; c.ta.value = ''; c.fit(); c.ta.focus();
}
setupCompose('term');
setupCompose('dk');

// ---------------------------------------------------------------- 文件
const ICON_DIR = '<svg viewBox="0 0 24 24"><path d="M3 5a1 1 0 0 1 1-1h6l2 2h8a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z"/></svg>';
const ICON_FILE = '<svg viewBox="0 0 24 24"><path d="M6 2h8l6 6v13a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1zm7 1.5V9h5.5z"/></svg>';
async function listDir(p) {
  if (!S.ready) return;
  let r;
  try { r = await vps('/fs/list?path=' + encodeURIComponent((p || '~').replace(/^~/, '.'))); } catch (e) {
    if (p !== '~') return listDir('~');
    return toast('读目录失败：' + e.message, 'err');
  }
  S.fsPath = r.path; S.fsRel = r.rel;
  const parts = r.rel === '~' ? [] : r.rel.slice(2).split('/');
  let acc = '~';
  $('#fs-crumbs').innerHTML = `<button data-dir="~">~</button>` + parts.map((s) => { acc += '/' + s; return `<span>/</span><button data-dir="${esc(acc)}">${esc(s)}</button>`; }).join('');
  $('#fs-body').innerHTML = r.items.length ? r.items.map((f) => {
    const full = r.path + '/' + f.name;
    return `<tr><td><span class="nm ${f.dir ? 'd' : ''}" ${f.dir ? `data-dir="${esc(full)}"` : ''}>${f.dir ? ICON_DIR : ICON_FILE}${esc(f.name)}${f.link ? ' <span class="muted">↪</span>' : ''}</span></td>
      <td class="r">${f.dir ? '' : fmtBytes(f.size)}</td><td class="t">${f.mtime ? fmtTime(f.mtime) : ''}</td>
      <td>${f.dir ? '' : `<a href="/api/vps/fs/download?path=${encodeURIComponent(full)}" download="${esc(f.name)}">下载</a>`}</td></tr>`;
  }).join('') : '<tr><td colspan="4" class="muted">空目录</td></tr>';
}
$('#fs-crumbs').addEventListener('click', (e) => { const b = e.target.closest('[data-dir]'); if (b) listDir(b.dataset.dir); });
$('#fs-body').addEventListener('click', (e) => { const b = e.target.closest('[data-dir]'); if (b) listDir(b.dataset.dir); });
async function upload(file, overwrite) {
  const dir = S.fsPath;
  const row = document.createElement('div'); row.className = 'up';
  row.innerHTML = `<div>${esc(file.name)} <span class="muted">${fmtBytes(file.size)}</span> <span class="st muted">上传中…</span></div><div class="track"><div class="fill" style="width:0"></div></div>`;
  $('#fs-uploads').prepend(row);
  const target = `/fs/upload?dir=${encodeURIComponent(dir)}&name=${encodeURIComponent(file.name)}${overwrite ? '&overwrite=1' : ''}`;
  try {
    await vps(target, { method: 'PUT', body: file, onUploadProgress(e) {
      if (e.lengthComputable) $('.fill', row).style.width = (e.loaded / e.total * 100) + '%';
    } });
  } catch (e) {
    if (e.status === 409) {
      row.remove();
      const v = await ask('文件已存在', { html:`当前目录已经有 <b>${esc(file.name)}</b>，要覆盖吗？`, ok: '覆盖' });
      if (v) return upload(file, true);
      return;
    }
    $('.st', row).textContent = e.code === 'pc_only' ? e.message : '失败：' + e.message;
    $('.st', row).style.color = 'var(--bad)';
    return;
  }
  $('.st', row).textContent = '完成';
  $('.st', row).style.color = 'var(--ok)';
  setTimeout(() => row.remove(), 4000);
  if (S.fsPath === dir) listDir(dir);
}
$('#fs-file').addEventListener('change', (e) => { [...e.target.files].forEach((f) => upload(f)); e.target.value = ''; });
const drop = $('#fs-drop');
drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
drop.addEventListener('dragleave', (e) => { if (!drop.contains(e.relatedTarget)) drop.classList.remove('over'); });
drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('over'); [...e.dataTransfer.files].forEach((f) => upload(f)); });

// ---------------------------------------------------------------- 设置
async function showBackups() {
  const local = await api('/api/backup');
  if (document.activeElement !== $('#bk-dir')) $('#bk-dir').value = local.dir;
  $('#bk-list').replaceChildren(...local.list.map(name => {
    const li = document.createElement('li');
    li.textContent = new Date(Number(name.split('-')[2])).toLocaleString() + ' · ' + name.slice(-12);
    li.title = name;
    return li;
  }));
  let status;
  try {
    const r = await api('/api/vps/flow/backup');
    status = !r.configured ? '待设置口令' : r.last?.ok === false ? r.last.note : r.last?.okAt ? '最近打包 ' + new Date(r.last.okAt).toLocaleString() : '等待首次备份';
  } catch (e) { status = e.message; }
  $('#bk-status').textContent = [status, local.status].filter(Boolean).join(' · ');
}
// 两个设置页复用同一组控件。回环重画时把原节点移回，保留正在进行的操作。
const loopDataPanel = $('#loopdata-panel'), loopDataCheck = $('#loopdata-enabled'), loopDataStatus = $('#loopdata-status');
if (document.documentElement.hasAttribute('data-loop')) $('#loopdata-location').textContent = '只保存在这台电脑上。';
let loopDataBusy = false;
async function loopDataSettings(id) {
  if (window.LoopPhone || loopDataBusy) return;
  loopDataBusy = true;
  let ready = Boolean(id); // 初次读取失败时保持禁用，避免误切开关。
  loopDataPanel.disabled = true;
  try {
    if (id === 'delete' && !await ask('全部删除闭环数据？', {
      text: '将删除全部闭环记录和本机盐，无法恢复。工作流账本和已导出的文件不受影响。' +
        (loopDataCheck.checked ? '开关仍会保持开启，后续完成的单会继续记录。' : ''), ok: '全部删除'
    })) return;
    loopDataStatus.textContent = id === 'export' ? '正在导出…' : '';
    const r = await vps('/flow/loopdata', id ? { method: 'POST', body: { action: 'loopdata', id } } : {});
    if (typeof r.enabled !== 'boolean') throw Error('没读到闭环数据开关，请重新打开设置。');
    loopDataCheck.checked = r.enabled;
    ready = true;
    if (id === 'export') {
      if (!Array.isArray(r.rows)) throw Error('导出结果不完整，请重试。');
      const url = URL.createObjectURL(new Blob([JSON.stringify(r.rows, null, 2) + '\n'], { type: 'application/json' }));
      const a = Object.assign(document.createElement('a'), { href: url, download: 'loopdata.json' });
      document.body.append(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    }
    loopDataStatus.textContent = r.warning || (id === 'export' ? '已导出 ' + r.rows.length + ' 条' : id === 'delete' ? '已全部删除' : '');
  } catch (e) {
    if (id === 'on' || id === 'off') loopDataCheck.checked = id === 'off';
    loopDataStatus.textContent = friendlyErr(e);
  } finally {
    loopDataPanel.disabled = !ready;
    loopDataBusy = false;
  }
}
loopDataCheck.addEventListener('change', () => loopDataSettings(loopDataCheck.checked ? 'on' : 'off'));
$('#loopdata-export').addEventListener('click', () => loopDataSettings('export'));
$('#loopdata-delete').addEventListener('click', () => loopDataSettings('delete'));

// 本机版切换导航时会清空原设置页，保留表单节点供回环设置页复用。
// 两个设置页共用同一份控件。只在运行中刷新进度，不用轮询结果覆盖未保存的时间。
window.examPanel = $('#exam-panel');
function modelExamSettings(panel) {
  const control = s => panel.querySelector(s);
  const on = control('#exam-on'), day = control('#exam-day'), time = control('#exam-time');
  const status = control('#exam-status'), save = control('[data-exam="save"]'), run = control('[data-exam="run"]');
  const smoke = control('[data-exam="smoke"]');
  let state, pending = false, seq = 0, timer, dirty = false;
  const grade = { light: '轻档', mid: '中档', heavy: '重档' };
  const tier = a => a.slot === 'top' ? '重档和审查固定模型' : grade[a.level];
  const money = n => n == null ? '订阅' : '¥' + Number(n).toFixed(n > 0 && n < 0.01 ? 4 : 2);
  const row = (model, r) => '<tr><td>' + esc(model) + '</td><td>' + esc(r.f2p) + '/' + esc(r.f2pTotal) +
    '</td><td>' + esc(r.p2p) + '/' + esc(r.p2pTotal) + '</td><td>' + money(r.cost) + '</td></tr>';
  function paint(s, note) {
    state = s;
    if (!dirty) { on.checked = s.on; day.value = String(s.weekday); time.value = s.time; }
    on.disabled = day.disabled = time.disabled = false;
    save.disabled = !dirty;
    run.disabled = smoke.disabled = dirty || !s.on || Boolean(s.running);
    const last = s.last, skipped = Object.entries(last?.skipped || {});
    status.textContent = note || (dirty ? '设置未保存' : s.running ? '正在重考' : s.on ? '已开启' : '已关闭');
    status.className = 'small';
    const when = last && new Date(last.started).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
    control('#exam-last').innerHTML = last ? '<p>' + esc(last.trigger) + ' · ' + esc(when) + ' 北京时间</p><p>已派 ' +
      esc(last.dispatched) + ' 单，已判 ' + esc(last.graded) + ' 单 · 本批按量 ' + money(last.spent) +
      (last.month == null ? '' : ' · 本月按量 ' + money(last.month)) + '</p>' +
      (last.reason || last.progress ? '<p>' + esc(last.reason || last.progress) + '</p>' : '') +
      (!skipped.length ? '' : '<details><summary>跳过 ' + skipped.length + ' 项</summary>' +
        skipped.map(([name, why]) => '<p>' + esc(name) + ' · ' + esc(why) + '</p>').join('') + '</details>') : esc(s.unavailable);
    control('#exam-alerts').innerHTML = (s.alerts || []).map(msg => '<p class="notice warn">' + esc(msg) + '</p>').join('');
    const a = s.advice, b = s.rollback;
    control('#exam-advice').innerHTML = a ?
      '<b>' + esc(a.executor) + ' · ' + esc(tier(a)) + '</b><p>建议从 ' + esc(a.from) + ' 换为 ' + esc(a.to) +
      '，' + esc(a.reason) + '。</p><p class="small">最近 ' + esc(a.batches) + ' 批配对比较 ' + esc(a.pairs) + ' 道题</p>' +
      '<table class="small"><thead><tr><th>模型</th><th>修复通过</th><th>新挂</th><th>按量花费</th></tr></thead><tbody>' +
      row(a.from, a.old) + row(a.to, a.next) + '</tbody></table><p class="small">同意后才会修改，修改前自动存底。</p>' +
      '<div class="row"><button type="button" class="btn sm primary" data-exam="agree">同意</button>' +
      '<button type="button" class="btn sm" data-exam="dismiss">先不改</button></div>' :
      s.on && !s.running ? '<span class="small">暂无选模型建议</span>' : '';
    control('#exam-undo').innerHTML = b ? '<p class="small">' + esc(b.executor) + ' · ' + esc(tier(b)) + ' 已改为 ' +
      esc(b.to) + '，可恢复为 ' + esc(b.from) + '。</p><button type="button" class="btn sm" data-exam="undo"' +
      (s.running ? ' disabled' : '') + '>一键退回</button>' : '';
  }
  function refreshLater() {
    clearTimeout(timer);
    if (state?.running && S.page === 'settings') timer = setTimeout(() => {
      if (document.hidden) refreshLater();
      else load();
    }, 5000);
  }
  async function load(id) {
    if (window.LoopPhone || pending) return;
    const n = ++seq;
    let opts;
    if (id) {
      const values = id === 'save' ? { on: on.checked, weekday: Number(day.value), time: time.value } :
        id === 'smoke' ? { mode: 'smoke' } : id === 'run' ? {} : { id: (id === 'undo' ? state.rollback : state.advice)?.id };
      if (id === 'save' && !values.time) { time.reportValidity(); return; }
      opts = { method: 'POST', body: { action: 'exam', id: id === 'smoke' ? 'run' : id, values } };
      pending = panel.disabled = true;
    }
    try {
      const s = await vps('/flow/exam', opts);
      if (n !== seq) return;
      if (id === 'save') dirty = false;
      paint(s, ({ agree: '已更新选模型表', dismiss: '已忽略这条建议', undo: '已退回', save: '设置已保存' })[id]);
    } catch (e) {
      if (n === seq) { status.className = 'small bad'; status.textContent = friendlyErr(e); }
    } finally {
      if (id) pending = panel.disabled = false;
      if (n === seq) refreshLater();
    }
  }
  panel.addEventListener('input', () => {
    dirty = true; save.disabled = false; run.disabled = smoke.disabled = true;
    status.textContent = '设置未保存';
  });
  panel.addEventListener('click', e => {
    const action = e.target.closest('[data-exam]')?.dataset.exam;
    if (action) load(action === 'refresh' ? undefined : action);
  });
  return load;
}
if (window.examPanel) window.examSettings = modelExamSettings(window.examPanel);

const feishuPanel = $('#fs-panel');
let feishuSeq = 0, feishuTimer;
function feishuCopyRow(value, label = '') {
  return `<div class="fs-copy">${label && `<span>${esc(label)}</span>`}<code>${esc(value)}</code><button type="button" class="btn sm" data-act="fs-copy" aria-label="复制${esc(value)}">复制</button></div>`;
}
function feishuSteps({ permissions, event, callback }) {
  return `<li>登录 <a href="https://open.feishu.cn/" target="_blank" rel="noopener noreferrer">飞书开放平台</a>，进入开发者后台。
      ${feishuCopyRow('创建企业自建应用')}${feishuCopyRow('机器人', '添加并启用')}</li>
    <li>在权限管理中，逐项搜索并开通以下权限。
      ${permissions.map(p => feishuCopyRow(p)).join('')}</li>
    <li>订阅事件和卡片回调，两处都选「长连接」。
      ${feishuCopyRow(event, '事件')}${feishuCopyRow(callback, '卡片回调')}${feishuCopyRow('长连接', '订阅方式')}
      <p class="small">如果平台提示还未连接，请先在下方保存应用并开启私聊，再回去完成订阅。</p></li>
    <li>从应用后台把这两项的值填到下方。这里的按钮只复制字段名。
      <div class="fs-keys">${feishuCopyRow('App ID')}${feishuCopyRow('App Secret')}</div>
      <p class="small">点「测试连接」核对凭据和长连接。测试不会保存应用，也无法检查权限和订阅。首次保存会开启私聊。</p></li>`;
}
function showFeishu(r) {
  const guide = $('#fs-guide'), appId = $('#fs-app-id');
  if (!guide.dataset.ready && r.setup) {
    $('#fs-steps').innerHTML = feishuSteps(r.setup);
    guide.open = !r.configured;
    guide.dataset.ready = '1';
  }
  if (!r.setup) $('#fs-steps').textContent = '请更新控制台服务端后查看向导。';
  if (appId.value === appId.defaultValue) appId.value = r.appId;
  appId.defaultValue = r.appId;
  $('#fs-app-secret').placeholder = r.configured ? '已保存，测试原应用可留空' : '';
  const on = r.enabled ?? r.configured;
  $('#fs-enabled').checked = on;
  $('#fs-enabled').disabled = !r.configured || r.enabled === undefined;
  for (const [selector, value] of [['#fs-board-cards', r.boardCards], ['#fs-agy-fallback', r.agyFallback]]) {
    $(selector).checked = value !== false;
    $(selector).disabled = value === undefined;
  }
  $('#fs-status').textContent = !r.configured ? '尚未设置应用' :
    (on ? r.connected ? '长连接已连接' : '等待连接' : '已关闭') + ' · ' + (r.bound ? '已绑定' : '未绑定');
  const bind = $('[data-act="fs-bind"]');
  bind.hidden = r.bound;
  bind.disabled = !on;
  bind.textContent = r.pending ? '重新生成绑定码' : '获取绑定码';
  $('[data-act="fs-unbind"]').hidden = !r.bound;
  $('#fs-pair-hint').textContent = !r.bound ? '在飞书发布应用后，私聊机器人发送绑定码。' :
    (on && r.needsPrivateChat ? '请先私聊机器人发「进展」，让卡片能核对私聊来源。' : '') + '换人前请先解绑。';
  if (r.code) $('#fs-code').innerHTML = '请在 10 分钟内私聊机器人发送以下内容。绑定码只能用一次，最多试 10 次，别发给其他人。' + feishuCopyRow('绑定 ' + r.code);
  else if (r.bound || !on || r.pending === false) $('#fs-code').textContent = '';
}
function refreshFeishu() {
  if (S.page !== 'settings' || window.LoopPhone) return;
  if (document.hidden || feishuPanel.disabled) feishuTimer = setTimeout(refreshFeishu, 3000);
  else feishuSettings();
}
async function feishuSettings(id) {
  if (window.LoopPhone || feishuPanel.disabled) return;
  // 读取可以和试连并行。只有新读取或成功写入才让旧状态作废，避免向导一直停在「正在读取」。
  const seq = id ? feishuSeq : ++feishuSeq, result = $('#fs-result'), input = $('#fs-app-secret');
  const fields = id === 'save' || id === 'test' ? { appId: $('#fs-app-id').value.trim(), secret: input.value } : {};
  if (id === 'test') { result.className = 'small'; result.textContent = '正在测试飞书长连接…'; }
  if (id) feishuPanel.disabled = true;
  try {
    const r = await vps('/flow/feishu-app', id ? { method: 'POST', body: { action: 'feishu-app', id, ...fields } } : {});
    if (seq !== feishuSeq) return;
    if (id === 'test') {
      if (r.ok !== true) throw Error('没有收到飞书长连接的确认');
      result.className = 'small ok';
      result.textContent = '测试通过，飞书长连接可用。' + (fields.secret ? '新填的凭据还未保存。' : '');
      return;
    }
    if (id) feishuSeq++;
    if (id === 'save') {
      input.value = '';
      $('#fs-app-id').value = r.appId;
      result.textContent = '';
      toast('飞书应用已保存', 'ok');
    }
    showFeishu(r);
    clearTimeout(feishuTimer);
    if (r.pending || r.enabled && (!r.connected || r.needsPrivateChat)) feishuTimer = setTimeout(refreshFeishu, 3000);
  } catch (e) {
    if (!id && seq !== feishuSeq) return;
    if (id === 'test') {
      result.className = 'small bad';
      result.textContent = '测试失败，' + friendlyErr(e) + '。请核对凭据和网络后再试。';
    } else if (!id) $('#fs-status').textContent = friendlyErr(e);
    else throw e;
  } finally { if (id) feishuPanel.disabled = false; }
}
feishuPanel.addEventListener('input', e => {
  if (e.target.id === 'fs-app-id' || e.target.id === 'fs-app-secret') $('#fs-result').textContent = '';
});
function idleRepoRow(r = {}) {
  return `<div class="row"><input aria-label="取活仓库" placeholder="owner/repo" value="${esc(r.repo)}"><input aria-label="工作目录" placeholder="项目目录或 node:节点/项目" value="${esc(r.cwd)}"><button class="btn" data-act="idle-remove">移除</button></div>`;
}
function showIdleSources(s) {
  $('#idle-repos').innerHTML = s.repos.map(idleRepoRow).join('');
  $('#idle-owners').innerHTML = s.owners.map(o => `<label class="field">${esc(o.owner)} · ${o.configured ? '已填 · ' + esc(o.last4) : '未填'}
    <span class="row"><input aria-label="所有者 token" type="password" autocomplete="new-password"><button class="btn" data-act="idle-token" data-owner="${esc(o.owner)}">保存 token</button></span></label>`).join('');
  $('[data-act="idle-save"]').disabled = false;
}
function renderSettings() {
  window.flowProducts?.settings();
  window.loopDataSettings?.();
  window.examSettings?.();
  if (S.features?.plugins) window.pluginSettings?.load();
  $('[data-act="idle-save"]').disabled = true;
  if (!document.documentElement.hasAttribute('data-loop')) vps('/flow/idle-sources').then(showIdleSources).catch(e => { $('#idle-status').textContent = friendlyErr(e); });
  feishuSettings();
  showBackups().catch(e => { $('#bk-status').textContent = e.message; });
  const st = S.st; if (!st) return;
  const sw = $('#set-chat-switch');
  sw.disabled = true;
  const opts = document.querySelectorAll('#set-auto-opt input');
  for (const input of opts) input.disabled = true;
  if (S.ready) vps('/flow/status').then((r) => { sw.checked = r.chatAutoSwitch !== false; sw.disabled = false;
    for (const input of opts) {
      const value = r.autoOpt?.[input.dataset.autoOpt];
      input.checked = value === true; input.disabled = typeof value !== 'boolean';
    } }).catch((e) => { sw.title = friendlyErr(e); });
  if (st.notify) { const c = st.notify.cfg; $('#set-nt-on').checked = c.on; $('#set-nt-toast').checked = c.toast; $('#set-nt-toast').disabled = !c.on; $('#set-nt-st').textContent = st.notify.err ? '取事件出错：' + st.notify.err : ''; }
  $('#set-conn').innerHTML = `<dt>服务器</dt><dd>${esc(S.connection.user)}@${esc(pvIp(S.connection.host))}</dd>
    <dt>本机端口</dt><dd>界面 ${location.port} · agent ${st.local.agent} · 终端 ${st.local.ttyd} · 桌面 ${st.local.novnc}</dd>
    <dt>隧道</dt><dd>${esc(STATE_TEXT[st.tunnel.state])}${st.tunnel.err ? ' · ' + esc(st.tunnel.err) : ''}</dd>
    <dt>云端账号</dt><dd>${cloudSessionsLink(S.connection.cloudBase)}</dd>`;
  if (document.activeElement !== $('#set-workdir')) $('#set-workdir').value = st.workDir;
  if (st.kiwiConfigured && !$('#set-apikey').value) $('#set-apikey').placeholder = '已保存（不显示）';
}
for (const [selector, option] of [['#fs-enabled', ''], ['#fs-agy-fallback', 'fallback-'], ['#fs-board-cards', 'board-']]) $(selector).addEventListener('change', async ({ target }) => {
  const checked = target.checked;
  try { await feishuSettings(option + (checked ? 'on' : 'off')); }
  catch (e) { target.checked = !checked; toast(friendlyErr(e), 'err'); }
});
$('#set-auto-opt').addEventListener('change', async ({ target }) => {
  target.disabled = true;
  const id = target.dataset.autoOpt + ':' + (target.checked ? 'on' : 'off');
  try { await vps('/flow/auto-opt', { method: 'POST', body: { action: 'auto-opt', id } }); }
  catch (e) { target.checked = !target.checked; toast(friendlyErr(e), 'err'); }
  finally { target.disabled = false; }
});
$('#set-chat-switch').addEventListener('change', async ({ target }) => {
  target.disabled = true;
  try { await vps('/flow/chat-auto-switch', { method: 'POST', body: { action: 'chat-auto-switch', id: target.checked ? 'on' : 'off' } }); }
  catch (e) { target.checked = !target.checked; toast(friendlyErr(e), 'err'); }
  finally { target.disabled = false; }
});
function renderRoute() {
  const r = S.st.route || {};
  $('#rt-status').innerHTML = r.iface == null ? '检测中…'
    : r.direct ? `<span style="color:var(--ok)">● 直连</span>：到 VPS 的流量直接从 ${esc(r.iface)} 出去${r.task ? '（已设为开机/换网络自动直连）' : '（重启或换网络后会恢复走 VPN）'}`
    : `<span style="color:var(--warn)">● 绕行</span>：到 VPS 的流量正经 ${esc(r.iface)} 走${r.def ? `，本机物理网卡是 ${esc(r.def)}` : ''}`;
  if (r.busy) $('#rt-status').innerHTML += ' · <b>操作进行中，请在弹出的窗口里确认…</b>';
}
const ROUTE_ERR = { no_physical_gateway: '没找到本机的物理网关（Wi-Fi / 网线没连？）' };
async function routeDo(action) {
  const label = { test: '测速对比', apply: '立即直连', 'install-task': '设为自动直连', 'remove-task': '取消自动直连', remove: '恢复走 VPN' }[action] || action;
  toast(`${label}：请在弹出的“用户帐户控制”里点“是”${action === 'test' ? '，测速约 20 秒' : ''}`);
  let r;
  try { r = (await api('/api/route', { method: 'POST', body: { action } })).res; } catch (e) { return toast(e.message, 'err'); }
  if (!r.ok) return toast(`${label}失败：${ROUTE_ERR[r.error] || r.error}`, 'err');
  if (action === 'test') {
    const a = r.via, b = r.direct;
    const best = (x, y, low = true) => (x != null && y != null && (low ? x < y : x > y));
    const row = (name, k, unit, low = true) => `<tr><td>${name}</td><td class="${best(a[k], b[k], low) ? 'best' : ''}">${a[k] ?? '—'}${unit}</td><td class="${best(b[k], a[k], low) ? 'best' : ''}">${b[k] ?? '—'}${unit}</td></tr>`;
    $('#rt-result').innerHTML = `<table class="cmp"><tr><th></th><th>现在（经 ${esc(r.viaIface || '?')}）</th><th>直连（${esc(r.directIface || '?')}）</th></tr>
      ${row('ping 平均', 'pingAvg', ' ms')}${row('ping 最低', 'pingMin', ' ms')}${row('ping 最高', 'pingMax', ' ms')}${row('丢包', 'lossPct', '%')}${row('TCP 建连', 'tcpAvg', ' ms')}</table>
      <p class="small">${b.lossPct >= 100 ? '直连完全不通：VPN 可能开了“阻止非隧道流量”，或运营商到这个 IP 不通。保持现状即可。' : b.pingAvg != null && a.pingAvg != null && b.pingAvg < a.pingAvg ? `直连快约 ${a.pingAvg - b.pingAvg} ms，建议点「开机/换网络自动直连」。` : '直连没有更快，保持现状即可。'}</p>`;
  } else toast(`${label}：完成`, 'ok');
  refreshState().then(renderRoute);
}

// ---------------------------------------------------------------- 一键诊断
let lastDiag = null;
async function runDiag() {
  const btn = $('[data-act="diag-run"]');
  btn.disabled = true; btn.textContent = '诊断中…';
  $('#diag-out').innerHTML = '<p class="muted">正在检查…</p>';
  try { lastDiag = await api('/api/diag'); } catch (e) { $('#diag-out').innerHTML = `<p style="color:var(--bad)">${esc(e.message)}</p>`; }
  btn.disabled = false; btn.textContent = '重新诊断';
  if (!lastDiag) return;
  const items = lastDiag.items;
  const bad = items.filter((i) => i.ok === false).length;
  $('#diag-hint').innerHTML = bad ? `<span style="color:var(--bad)">发现 ${bad} 个问题</span>，每项下面有处理办法。` : '<span style="color:var(--ok)">全部正常。</span>';
  let html = '', g = '';
  for (const i of items) {
    if (i.group !== g) { g = i.group; html += `<div class="g">${esc(g)}</div>`; }
    const [cls, mark] = i.ok === true ? ['ok', '✓'] : i.ok === false ? ['bad', '✗'] : ['info', '·'];
    html += `<span class="i ${cls}">${mark}</span><span>${esc(i.name)}</span><span class="d">${esc(i.detail)}${i.ok === false && i.hint ? `<span class="h">${esc(i.hint)}</span>` : ''}</span>`;
  }
  $('#diag-out').innerHTML = `<div class="diag">${html}</div>`;
  $('#diag-copy').hidden = false;
}
function diagText() {
  if (!lastDiag) return '';
  const lines = [`VPS 控制台诊断 ${new Date(lastDiag.at).toLocaleString('zh-CN', { hour12: false })}`];
  for (const i of lastDiag.items) lines.push(`[${i.ok === true ? 'OK' : i.ok === false ? '问题' : '信息'}] ${i.group} / ${i.name}：${i.detail}${i.ok === false && i.hint ? '（' + i.hint + '）' : ''}`);
  return lines.join('\n');
}

// ---------------------------------------------------------------- 按钮分发
const ACTS = {
  'idle-add': () => $('#idle-repos').insertAdjacentHTML('beforeend', idleRepoRow()),
  'idle-remove': b => b.parentElement.remove(),
  'idle-save': async () => {
    const repos = [...$('#idle-repos').children].map(row => {
      const [repo, cwd] = row.querySelectorAll('input');
      return { repo: repo.value.trim(), cwd: cwd.value.trim() };
    });
    showIdleSources(await vps('/flow/idle-sources', { method: 'POST', body: { action: 'idle-sources', id: 'repos', repos } }));
    $('#idle-status').textContent = '仓库列表已保存';
  },
  'idle-token': async b => {
    const owner = b.dataset.owner, input = b.parentElement.querySelector('input'), token = input.value;
    input.value = '';
    const s = await vps('/flow/idle-sources', { method: 'POST', body: { action: 'idle-sources', id: 'token', owner, token } });
    const saved = s.owners.find(o => o.owner === owner);
    b.closest('label').firstChild.textContent = owner + ' · 已填 · ' + saved.last4;
    $('#idle-status').textContent = '所有者 token 已保存';
  },
  'new-shell': () => newShell(),
  'new-claude-default': () => openClaude('default'),
  'agent-menu': agentMenu,
  'ai-go': (b) => { $('#agent-menu').hidden = true; if (b.dataset.tool && typeof aiShowTab === 'function') aiShowTab(b.dataset.tool); go('claude'); },
  'new-agent': (b) => { $('#agent-menu').hidden = true; openAgent(b.dataset.kind, { slot: b.dataset.slot || undefined }); },
  'ho-menu': hoMenu,
  'links-menu': linksMenu,
  'link-copy': (b) => linkCopy(+b.dataset.i),
  'link-local': async (b) => { const u = (S.links || [])[+b.dataset.i]; $('#links-menu').hidden = true; if (u) try { await api('/api/codex-weblogin', { method: 'POST', body: { action: 'open', url: u } }); } catch (e) { toast(friendlyErr(e), 'err'); } },
  'link-vpsnet': (b) => { const u = (S.links || [])[+b.dataset.i]; $('#links-menu').hidden = true; if (u) vpsNetOpen('default', u); },
  handoff: (b) => handoff(b.dataset.kind),
  'ho-cancel': () => { S.ho = null; renderHo(); renderTabs(); },
  'collab-link': (b) => collabSet(b.dataset.target, true),
  'collab-unlink': (b) => collabSet(b.dataset.target, false),
  'collab-install-agy': installAgy,
  'collab-refresh': () => loadCollab(),
  'attach-menu': attachMenu,
  attach: (b) => attach(b.dataset.name),
  'resume-menu': resumeMenu,
  resume: (b) => resumeSession(b.dataset.sid),
  'vn-open': () => vpsNetPrompt(),
  'vn-slot': (b) => vpsNetOpen(b.dataset.slot, 'https://claude.ai/'),
  'vn-stop': () => api('/api/vpsnet', { method: 'POST', body: { action: 'stop' } }).then(loadVpsNet),
  'term-reload': () => { const t = S.terms.find((x) => x.name === S.activeTerm); if (t && t.frame) t.frame.src = ttydUrl(t); },
  'term-kill': killActive,
  'open-claude': (b) => openClaude(b.dataset.slot),
  'usage-one': (b) => loadUsage(b.dataset.slot, true),
  'refresh-usage': () => loadAccounts().then(() => Promise.all(S.accounts.map((a) => loadUsage(a.slot, true)))),
  'add-account': addAccount,
  'dk-start': () => desktopAction('start'),
  'wb-start': () => wbStart(),
  'wb-reload': () => wbStart(),
  'wb-popout': () => wbStart(undefined, true),
  'wb-root': () => { const v = $('#wb-root').value.trim(); if (!v) return toast('先填主目录', 'err'); wbStart(v); },
  'wb-export': async () => {
    try { S.wb = await vps('/workbench', { method: 'POST', body: { action: 'export' } }); renderWb(); toast(`聊天记录已导出（共 ${S.wb.chats} 个会话，在各项目的 .chats/ 里）`, 'ok'); } catch (e) { toast(e.message, 'err'); }
  },
  'wb-stop': async () => {
    if (!(await ask('停止工作台', { text: '停掉 CloudCLI 可以省下约 150 MB 以上内存。正在工作台里跑的对话会被中断；终端里的 Claude 不受影响。', ok: '停止' }))) return;
    try { S.wb = await vps('/workbench', { method: 'POST', body: { action: 'stop' } }); } catch (e) { return toast(e.message, 'err'); }
    const f = $('#wb-wrap iframe'); if (f) f.remove();
    S.wbLoaded = false; renderWb(); wbEmpty('工作台已停止', '需要时点下面的按钮启动。', true);
  },
  'dk-audio': () => (S.dkEngine === 'video' ? toggleVideoSound() : audio.on ? stopAudio() : startAudio()),
  'dk-stop': async () => { if (await ask('停止远程桌面', { text: '桌面里开着的 Chrome、文件管理器等会被关掉，可以省下约 1 GB 内存。终端和 Claude 不受影响。', ok: '停止' })) desktopAction('stop'); },
  'dk-reload': () => { dkFallback = ''; if (S.ready) loadDesktopFrame(true); },
  'compose-toggle': (b) => {
    const k = b.dataset.for, box = $(`#${k}-compose`);
    const shown = box.classList.toggle('off') === false;
    b.classList.toggle('on', shown); store.set('compose-' + k, shown);
    if (shown) compose[k].ta.focus();
  },
  'compose-send': (b) => composeSend(b.dataset.for),
  'dk-full': () => { const f = $('#dk-wrap iframe'); if (f) f.requestFullscreen(); },
  'dk-open': openRemoteUrl,
  'fs-up': () => { if (S.fsRel && S.fsRel !== '~') listDir(S.fsPath.replace(/\/[^/]+$/, '')); },
  'fs-refresh': () => listDir(S.fsPath),
  'fs-mkdir': async () => {
    const v = await ask('新建文件夹', { fields: [{ name: 'name', label: '名字', required: true }] });
    if (!v || !v.name) return;
    try { await vps('/fs/mkdir', { method: 'POST', body: { dir: S.fsPath, name: v.name } }); listDir(S.fsPath); } catch (e) { toast(e.message, 'err'); }
  },
  'fs-upload': () => $('#fs-file').click(),
  'fs-term': () => newShell(S.fsPath),
  'fs-claude': async () => {
    const slots = S.accounts.map((a) => [a.slot, `${a.slot}${a.email ? ' · ' + a.email : ''}`]);
    const v = slots.length > 1 ? await ask('用哪个账号？', { fields: [{ name: 'slot', label: '账号', options: slots, value: 'default' }], ok: '打开' }) : { slot: 'default' };
    if (v) openClaude(v.slot, S.fsPath);
  },
  'rt-test': () => routeDo('test'),
  'rt-apply': () => routeDo('apply'),
  'rt-task': () => routeDo('install-task'),
  'rt-remove': async () => { if (S.st.route.task) await routeDo('remove-task'); await routeDo('remove'); },
  'diag-run': runDiag,
  'diag-copy': () => navigator.clipboard.writeText(diagText()).then(() => toast('已复制', 'ok'), () => toast('复制失败', 'err')),
  'tun-restart': () => api('/api/tunnel/restart', { method: 'POST' }).then(() => toast('正在重建隧道…')),
  // 发行版
  'pv-switch': async () => {
    if (!await ask('换服务器', { text: '断开当前服务器，回到登录页。VPS 上的终端会话、Claude 和桌面都会继续运行。', ok: '断开' })) return;
    try { await api('/api/setup/logout', { method: 'POST', body: {} }); location.href = '/login.html'; } catch (e) { toast(e.message, 'err'); }
  },
  'upd-show': doUpdate,
  'upd-check': checkUpdate,
  'pv-wizard': () => { location.href = '/setup.html'; },
  'fs-copy': b => copyText(b.previousElementSibling.textContent),
  'fs-test': () => feishuSettings('test'),
  'fs-save': () => feishuSettings('save'),
  'fs-bind': () => feishuSettings('bind'),
  'fs-unbind': async () => { if (await ask('解绑飞书账号', { text: '当前飞书账号将失去操作权限。', ok: '解绑' })) await feishuSettings('unbind'); },
  'fs-status': () => feishuSettings(),
  'bk-dir': async () => {
    await api('/api/backup/dir', { method: 'POST', body: { dir: $('#bk-dir').value.trim() } });
    await showBackups();
  },
  'bk-key': async () => {
    const v = await ask('设置备份口令', { text: '请把口令和本机备份目录里的 backup-key.pem 完整文本一起存进密码管理器 vpsc-backup。已有私钥时请输入原口令。',
      fields: [{ name: 'pass', label: '口令', type: 'password', verbatim: true }, { name: 'confirm', label: '再输一次', type: 'password', verbatim: true }] });
    if (!v) return;
    await api('/api/backup/key', { method: 'POST', body: v });
    await showBackups();
  },
  'bk-run': async () => {
    $('#bk-status').textContent = '正在打包…';
    try {
      await api('/api/vps/flow/backup-run', { method: 'POST', body: {} });
      await api('/api/backup/pull', { method: 'POST', body: {} });
    } finally { await showBackups(); }
  },
  'pv-keybk': async () => {
    const v = await ask('备份登录密钥', {
      html: '把密钥、服务器列表和恢复说明存到「文档」里的「VPS控制台密钥备份」文件夹。<br>建议设一个备份口令：别人拿到备份文件也用不了。恢复时要输入它，<b>忘了就恢复不了</b>。',
      fields: [{ name: 'p1', label: '备份口令（至少 6 位，可留空）', type: 'password' }, { name: 'p2', label: '再输一次', type: 'password' }], ok: '备份',
    });
    if (!v) return;
    if (v.p1 !== v.p2) return toast('两次输入的口令不一样', 'err');
    try { const r = await api('/api/setup/key/export', { method: 'POST', body: { passphrase: v.p1 } }); toast('已备份到 ' + r.dir + '（已打开文件夹）。建议再拷一份到 U 盘。', 'ok'); loadKeyInfo(); } catch (e) { toast(e.message, 'err'); }
  },
  'pv-key': () => api('/api/setup/key/show', { method: 'POST', body: {} }).then(() => toast('已在资源管理器里选中密钥文件（id_ed25519 和 .pub 两个都要备份）', 'ok'), (e) => toast(e.message, 'err')),
  quit: async () => { if (await ask('退出程序', { html: (S.features && !S.features.vpsOps ? '关闭本机节点和控制面，并退出窗口。' : '关闭隧道并退出。VPS 上的终端会话、Claude 和桌面都会继续运行。') + await quitNote('quit'), ok: '退出' })) { await api('/api/quit', { method: 'POST' }).catch(() => {}); window.close(); } },
  'save-general': async () => {
    try { await api('/api/config', { method: 'POST', body: { workDir: $('#set-workdir').value } }); toast('已保存', 'ok'); refreshState(); } catch (e) { toast(e.message, 'err'); }
  },
  'save-kiwi': async () => {
    const body = { kiwivm: { veid: $('#set-veid').value } };
    if ($('#set-apikey').value) body.kiwivm.apiKey = $('#set-apikey').value;
    try { await api('/api/config', { method: 'POST', body }); $('#set-apikey').value = ''; await refreshState(); await loadKiwi(true); toast('已保存', 'ok'); go('overview'); } catch (e) { toast(e.message, 'err'); }
  },
};
document.addEventListener('click', (e) => {
  const g = e.target.closest('[data-goto]'); if (g) return go(g.dataset.goto);
  const b = e.target.closest('[data-act]'); if (b && ACTS[b.dataset.act]) { e.preventDefault(); runAct(b); }
});
// 动作是异步的（返回 Promise）：做完之前按钮转圈、不能再点。220 ms 的线路上点了没反应，人会连点
function runAct(b) {
  if (b.classList.contains('pending')) return;
  const wasDisabled = b.disabled;
  ACT_FROM.w = actWhere(b); ACT_FROM.t = Date.now();
  const r = ACTS[b.dataset.act](b);
  if (!r || typeof r.then !== 'function') return;
  const t = setTimeout(() => { b.classList.add('busy'); b.setAttribute('aria-busy', 'true'); }, 150); // 很快就完的不闪
  b.classList.add('pending');
  if ('disabled' in b) b.disabled = true;
  const done = () => {
    clearTimeout(t);
    b.classList.remove('busy', 'pending'); b.removeAttribute('aria-busy');
    if ('disabled' in b) b.disabled = wasDisabled;
    if (b.dataset.act === 'upd-show') renderUpdate(S.st?.update);
  };
  r.then(done, (e) => { done(); toast(friendlyErr(e), 'err'); });
}

// ---------------------------------------------------------------- 启动
function localNavigation() {
  const nav = $('.nav nav');
  nav.innerHTML = '<button data-page="flow" data-view="board">看板</button><button data-page="flow" data-view="jobs">工作流</button>' +
    (S.features.accounts ? '<button data-page="claude">AI 账号</button>' : '') + '<button data-page="settings">设置</button>';
  nav.addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b) return;
    go(b.dataset.page);
    if (b.dataset.view) agView(b.dataset.view);
  });
  for (const page of $$('.page')) {
    if (!['page-flow','page-settings', ...(S.features.accounts ? ['page-claude'] : [])].includes(page.id)) page.remove();
  }
  $('.nav .conn').removeAttribute('title');
  $('#page-settings').innerHTML = '<header class="ph"><h1>设置</h1></header><div class="card"><button class="btn" data-act="local-node-open">本机节点设置</button> <button class="btn" data-act="quit">退出程序</button></div>';
  // 节点设置面板在工作流页，沿用同一个窗口签名入口。
  $('#page-settings [data-act="local-node-open"]').addEventListener('click', () => { go('flow'); agView('dispatch'); });
  for (const el of $$('[data-feature]')) {
    const name = el.dataset.feature;
    if (!S.features[name] || name === 'acctPick' && (!S.features.accounts || !S.features.quotaProbe)) el.hidden = true;
  }
  if (!S.features.acctPick || !S.features.quotaProbe || !S.features.accounts) {
    $('#fw-show-btn').removeAttribute('title');
    for (const id of ['fl-urgent','fl-idle']) $('#' + id).closest('label').style.display = 'none';
  }
  for (const b of $$('[data-sub="ai"], [data-agv="chat"], [data-act="fc-new"], [data-act="fl-node-add"]')) b.hidden = true;
  $('#page-claude')?.replaceChildren();
  store.set('agView', 'board');
}
(async function init() {
  const boot = $('#lp-boot');
  function fail(e) {
    if (!boot) { $('#conn-text').textContent = e.message; return; }
    $('#lp-boot-status').textContent = e.message + ' 可以点下方按钮重试，或关闭窗口重新打开回环。';
    const retry = $('#lp-boot-retry');
    retry.hidden = false; retry.onclick = () => location.reload();
  }
  try {
    S.features = await api('/api/features');
    if (!S.features || boot && (S.features.vpsOps || !S.features.loopShell)) throw Error('没读到回环的功能列表。');
    if (!S.features.vpsOps) {
      if (document.readyState === 'loading') await new Promise(resolve => document.addEventListener('DOMContentLoaded', resolve, { once: true }));
      localNavigation();
      const started = Date.now();
      async function connect() {
        const error = await refreshState();
        if (error) return fail(error);
        if (boot && !S.ready) {
          // 刚更新、硬盘慢时冷启动可能要半分钟以上：15 秒后先说明还在等、照样接着等，2 分钟还没好才报错给重试
          const waited = Date.now() - started;
          if (waited > 120000) return fail(Error(S.st?.tunnel?.err || '本机服务还没有准备好。'));
          if (waited > 15000) $('#lp-boot-status').textContent = '还在启动，第一次打开或刚更新会慢一点，请稍等…';
          setTimeout(() => connect().catch(fail), 1000);
          return;
        }
        go('flow');
        boot?.remove(); document.body.classList.remove('lp-starting');
        every(2000, pollState);
      }
      await connect();
      return;
    }
  } catch (e) { fail(e); return; }
  $('#dk-quality').value = store.get('vncQ', 'auto');
  $('#dk-mode').value = store.get('vncMode', 'remote');
  S.terms = store.get('terms', []);
  S.activeTerm = S.terms.length ? S.terms[0].name : null;
  renderTabs();
  await refreshState();
  if (S.st && S.st.vncQuality && !store.get('vncQ')) $('#dk-quality').value = S.st.vncQuality;
  go(store.get('page', 'overview'));
  every(2000, pollState);
  every(5000, () => { if (S.page === 'overview' || S.page === 'env') refreshSys(); });
  every(6000, () => { if (S.page === 'desktop') { refreshDesktop(); measureLink(); } });
  every(15000, () => { if (S.page === 'wb') refreshWb(); });
  every(10000, () => { if (['term', 'claude'].includes(S.page)) refreshTmux(); });
  setInterval(pollHo, 3000); // 交接在等：最小化也要接着等，所以不走 every()
  every(120000, () => { if (S.ready) S.accounts.forEach((a) => loadUsage(a.slot)); });
  every(5 * 60000, () => { if (S.st && S.st.kiwiConfigured) loadKiwi(); });
  every(2000, () => { if (S.page === 'rescue') renderRoute(); });
})();
