'use strict';
// ---------------------------------------------------------------- 改动页：VPS 自动存档（影子仓库，后端 remote/shadow.js，经 /api/vps/shadow/*）
const SV = { list: null, sum: null, folder: '', log: [], more: false, head: '', sel: '', show: null, open: {}, busy: false, timer: null, editing: false, loading: false };
const SV_KIND = {
  round: ['Claude 这一轮', 'ok', 'VPS 上的 Claude 收到一条消息到做完，这中间的改动'],
  gap: ['轮间改动', '', '两轮之间多出来的改动：本机同步过来的、或在 VPS 上手动改的'],
  manual: ['手动存档', '', '在这个页面点「立即存档」存的'],
  undo: ['撤销', 'warn', '在这个页面撤销了某一轮'],
  restore: ['回到', 'warn', '在这个页面把整个文件夹退回到某一档'],
  pre: ['操作前的改动', '', '撤销 / 回到之前，先把当时没存的改动存一档'],
  base: ['初始存档', '', '开始存档时文件夹的样子'],
};
const SV_ST = { A: ['新增', 'ok'], M: ['修改', ''], D: ['删除', 'off'], T: ['类型变了', ''], U: ['不再存档', ''] };
const svWhen = (t) => new Date(t).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const svF = () => (SV.list && SV.list.folders.find((f) => f.id === SV.folder)) || null;
const svSync = (id) => (SV.sum && SV.sum.folders.find((f) => f.id === id)) || null;

function changesPage() {
  svLoad();
  clearInterval(SV.timer);
  SV.timer = setInterval(() => { if (S.page !== 'changes') return clearInterval(SV.timer); if (!document.hidden && !SV.busy) svLoad(); }, 5000);
}
async function svLoad() {
  if (SV.loading) return;
  SV.loading = true;
  try {
    const [l, s] = await Promise.all([vps('/shadow/list'), api('/api/sync/summary').catch(() => null)]);
    SV.list = l; SV.sum = s;
  } catch (e) { $('#sv-top').innerHTML = `<div class="card"><p class="muted">读取失败：${esc(friendlyErr(e))}</p></div>`; $('#sv-info').innerHTML = ''; $('#sv-main').hidden = true; return; } finally { SV.loading = false; }
  const fs = SV.list.folders;
  if (!fs.some((f) => f.id === SV.folder)) { SV.folder = (fs.find((f) => f.n) || fs[0] || {}).id || ''; SV.log = []; SV.head = ''; SV.sel = ''; SV.show = null; }
  renderSvTop(); renderSvInfo();
  const f = svF();
  $('#sv-main').hidden = !f || !f.n;
  if (f && f.last && f.last.h !== SV.head) await svLoadLog();
}
async function svLoadLog(more) {
  const f = svF(); if (!f) return;
  try {
    const r = await vps(`/shadow/log?folder=${encodeURIComponent(f.id)}&n=40&skip=${more ? SV.log.length : 0}`);
    SV.log = more ? [...SV.log, ...r.list] : r.list; SV.more = r.more;
    SV.head = f.last ? f.last.h : '';
    if (!SV.log.some((c) => c.h === SV.sel)) { SV.sel = ''; SV.show = null; }
    if (!SV.sel && SV.log.length) await svSelect((SV.log.find((c) => c.meta.kind === 'round') || SV.log[0]).h, true);
  } catch (e) { toast(friendlyErr(e), 'err'); }
  renderSvLog(); renderSvDetail();
}
async function svSelect(h, quiet) {
  SV.sel = h; SV.open = {}; SV.show = { h, loading: true };
  if (!quiet) { renderSvLog(); renderSvDetail(); }
  try { SV.show = await vps(`/shadow/show?folder=${encodeURIComponent(SV.folder)}&c=${h}`); } catch (e) { SV.show = { h, error: friendlyErr(e) }; }
  if (!quiet) renderSvDetail();
}

// ---------------------------------------------------------------- 顶部：开关 + 选文件夹
function renderSvTop() {
  const L = SV.list;
  const hook = L.on ? (L.hooks ? '<span class="badge ok">已开</span>' : '<span class="badge warn">钩子还没装好，稍等</span>') : '<span class="badge off">已关闭</span>';
  const fs = L.folders;
  $('#sv-top').innerHTML = `<div class="card sv-top">
    <div class="sv-row"><b>自动存档</b>${hook}<span class="small">VPS 上的 Claude 每收到一条消息、每做完一轮，各存一档；只存「双向」同步的文件夹，留最近 ${L.keepDays} 天、最多 ${L.keepMax} 档。</span><span class="grow"></span>
      <button class="btn sm" data-act="sv-on" data-on="${L.on ? '' : '1'}">${L.on ? '关闭自动存档' : '打开自动存档'}</button></div>
    ${L.err ? `<div class="sy-err">${esc(L.err)}</div>` : ''}
    ${fs.length ? `<div class="sv-row"><span class="small">文件夹</span><span class="seg">${fs.map((f) => `<button data-act="sv-folder" data-id="${esc(f.id)}" class="${f.id === SV.folder ? 'on' : ''}">${esc(f.label || f.id)}<span class="sv-n">${f.n}</span></button>`).join('')}</span></div>`
      : '<p class="muted" style="margin:8px 0 0">还没有「双向」同步的文件夹。到「同步」页添加一个双向文件夹（比如代码项目），这里就会开始存档。</p>'}
  </div>`;
}
function svSyncText(id) {
  const sf = svSync(id);
  if (!sf || !SV.sum) return '';
  const prev = SY.sum; SY.sum = SV.sum; // 借同步页的判断
  try { const [t, cls] = syFState(sf); return `<span class="badge ${cls}">本机 ${esc(t)}</span>`; } finally { SY.sum = prev; }
}
function renderSvInfo() {
  const f = svF(), box = $('#sv-info');
  if (!f) { box.innerHTML = ''; return; }
  if (SV.editing) return; // 正在改「不存档」，别冲掉
  const sf = svSync(f.id);
  const busy = SV.list.busy && !f.n;
  box.innerHTML = `<div class="card sv-info">
    <div class="sv-row"><span class="sv-paths">${sf ? `<button class="link" data-act="sy-open" data-id="${esc(f.id)}" title="在资源管理器里打开">${esc(sf.local.path)}</button><span class="sy-arrow">⇄</span>` : ''}<code>VPS ${esc(syHome(f.path))}</code></span>${svSyncText(f.id)}<span class="grow"></span>
      <button class="btn sm" data-act="sv-snap" title="把现在没存的改动马上存一档">立即存档</button>
      <button class="btn sm" data-act="sv-extra">不存档…</button>
      <button class="btn sm danger" data-act="sv-reset" ${f.n ? '' : 'disabled'}>清空历史</button></div>
    <div class="small">${f.n ? `共 ${f.n} 档 · 占用 ${fmtBytes(f.size)}` : busy ? '正在建初始存档（大文件夹第一次要几十秒）…' : '还没有存档'}${f.dirty ? ` · <b>${f.dirty} 个文件改了还没存档</b>（下一轮开始时自动存）` : f.n ? ' · 没有未存的改动' : ''}${f.big ? ` · ${f.big} 个超过 5 MB 的文件不存档` : ''}${f.extra.length ? ` · 另有 ${f.extra.length} 条「不存档」规则` : ''}</div>
  </div>`;
}

// ---------------------------------------------------------------- 左：一档一行
function renderSvLog() {
  const box = $('#sv-log');
  if (!SV.log.length) { box.innerHTML = '<p class="muted">还没有存档。</p>'; return; }
  box.innerHTML = SV.log.map((c) => {
    const [kl, kc, kt] = SV_KIND[c.meta.kind] || [c.meta.kind || '存档', '', ''];
    const title = c.meta.kind === 'round' && !c.meta.prompt ? '（没取到这轮的消息）' : c.meta.kind === 'round' || c.meta.kind === 'undo' || c.meta.kind === 'restore' ? c.title : '';
    return `<button class="sv-c${c.h === SV.sel ? ' on' : ''}${c.meta.kind === 'round' ? ' rd' : ''}" data-act="sv-sel" data-h="${c.h}">
      <span class="sv-ch"><span class="badge ${kc}" title="${esc(kt)}">${esc(kl)}</span><span class="small">${esc(svWhen(c.t))} · ${esc(agoText(c.t))}${c.meta.slot && c.meta.slot !== 'default' ? ' · ' + esc(c.meta.slot) : ''}</span></span>
      ${title ? `<span class="sv-ct">${esc(title)}</span>` : ''}
      <span class="small">${c.files} 个文件${c.add || c.del ? ` <span class="sv-add">+${c.add}</span> <span class="sv-del">−${c.del}</span>` : ''}</span>
    </button>`;
  }).join('') + (SV.more ? '<button class="btn sm" data-act="sv-more" style="margin:8px auto;display:block">更早的</button>' : '');
}

// ---------------------------------------------------------------- 右：这一档改了什么
function renderSvDetail() {
  const box = $('#sv-detail'), s = SV.show;
  const c = SV.log.find((x) => x.h === SV.sel);
  if (!c || !s) { box.innerHTML = '<p class="muted">点左边一档看改了什么。</p>'; return; }
  const [kl, kc, kt] = SV_KIND[c.meta.kind] || [c.meta.kind || '存档', '', ''];
  const base = !c.parents.length;
  const head = SV.log[0] && SV.log[0].h === c.h;
  let files = '';
  if (s.loading) files = '<p class="muted">读取中…</p>';
  else if (s.error) files = `<p class="sy-err">${esc(s.error)}</p>`;
  else if (!s.files.length) files = '<p class="muted">这一档没有文件改动。</p>';
  else files = s.files.map((x) => {
    const [sl, sc] = SV_ST[x.st] || [x.st, ''];
    const o = SV.open[x.path];
    return `<div class="sv-file"><button class="sv-fh" data-act="sv-diff" data-p="${esc(x.path)}"><span class="sy-tw${o ? ' open' : ''}">▸</span><span class="badge ${sc}">${sl}</span><span class="sv-fp">${esc(x.path)}</span><span class="small">${x.bin ? '二进制' : `<span class="sv-add">+${x.add}</span> <span class="sv-del">−${x.del}</span>`}</span></button>${o ? svPatch(o) : ''}</div>`;
  }).join('') + (s.total > s.files.length ? `<p class="small">只列出前 ${s.files.length} 个，共 ${s.total} 个文件。</p>` : '');
  box.innerHTML = `<div class="sv-dh"><span class="badge ${kc}" title="${esc(kt)}">${esc(kl)}</span><span class="small">${esc(new Date(c.t).toLocaleString('zh-CN'))}${c.meta.slot ? ' · 账号 ' + esc(c.meta.slot) : ''}${c.meta.started ? ' · 这轮用了 ' + esc(c.t - c.meta.started < 60e3 ? Math.max(1, Math.round((c.t - c.meta.started) / 1000)) + ' 秒' : fmtDur((c.t - c.meta.started) / 1000)) : ''}</span></div>
    <div class="sv-dt">${esc(c.meta.kind === 'round' ? c.meta.prompt || c.title : c.title)}</div>
    <div class="sv-acts">
      ${base ? '' : `<button class="btn sm" data-act="sv-undo" title="只把这一档的改动反着做一遍，别的轮的改动保留">撤销这一档</button>`}
      ${base ? '' : `<button class="btn sm" data-act="sv-restore" data-w="before" title="整个文件夹回到这一档开始前的样子">回到这一档之前</button>`}
      ${head ? '' : `<button class="btn sm" data-act="sv-restore" data-w="after" title="整个文件夹变成这一档刚存完时的样子">回到这一档之后</button>`}
    </div>
    <div class="sv-files">${files}</div>`;
}
function svPatch(o) {
  if (o.loading) return '<div class="sv-patch muted">读取中…</div>';
  if (o.error) return `<div class="sv-patch sy-err">${esc(o.error)}</div>`;
  const lines = o.patch.replace(/\n$/, '').split('\n');
  const body = lines.filter((l) => !/^(diff --git|index |--- |\+\+\+ |new file mode|deleted file mode|old mode|new mode|similarity|rename )/.test(l)).map((l) => {
    const cls = l.startsWith('@@') ? 'h' : l.startsWith('+') ? 'a' : l.startsWith('-') ? 'd' : l.startsWith('Binary files') ? 'h' : '';
    return `<span class="${cls}">${esc(l.startsWith('Binary files') ? '二进制文件，不显示内容' : l) || ' '}</span>`;
  }).join('');
  return `<pre class="sv-patch">${body}</pre>${o.cut ? '<p class="small">内容太长，只显示了前 300 KB。</p>' : ''}`;
}

// ---------------------------------------------------------------- 「不存档」编辑
function svOpenExtra() {
  const f = svF(); if (!f) return;
  SV.editing = true;
  $('#sv-info').innerHTML = `<div class="card sv-info"><h3>「${esc(f.label || f.id)}」不存档的文件<button class="link" data-act="sv-extra-x">取消</button></h3>
    <p class="small">一行一条，写法同 .gitignore：<code>*.png</code> 所有 png、<code>/剪辑/wps-old/work/</code> 某个文件夹、<code>work/</code> 所有叫 work 的文件夹。只影响存档，不影响同步。已经存过的这些文件从下一档起不再存，旧存档里的等过了保留期自动清掉（急的话点「清空历史」）。<br>不用写：同步页里排除的、项目 .gitignore 里的、node_modules、超过 5 MB 的文件，这些本来就不存。</p>
    <textarea id="sv-extra-t" rows="6" spellcheck="false">${esc(f.extra.join('\n'))}</textarea>
    <div class="row" style="margin-top:8px"><button class="btn sm primary" data-act="sv-extra-save">保存</button></div></div>`;
  $('#sv-extra-t').focus();
}

async function svDo(fn, okMsg) {
  if (SV.busy) return;
  SV.busy = true;
  try { const r = await fn(); if (okMsg) toast(typeof okMsg === 'function' ? okMsg(r) : okMsg, 'ok'); return r; } catch (e) { toast(friendlyErr(e), 'err'); return null; } finally { SV.busy = false; }
}
function svSyncWarn() {
  const sf = svSync(SV.folder);
  if (!sf || !SV.sum) return '';
  const prev = SY.sum; SY.sum = SV.sum;
  try { const [t, cls] = syFState(sf); return cls === 'ok' ? '' : `<br><b class="sy-bad">现在同步状态是「${esc(t)}」：本机还有改动没传到 VPS 的话，会和这次的结果冲突（冲突文件在「同步」页处理）。最好等「已同步」再做。</b>`; } finally { SY.sum = prev; }
}
function svResult(r) {
  if (!r) return;
  if (r.ok === false) {
    ask('没法单独撤销这一档', { html: `${esc(r.error)}<br><br>冲突的文件：<br>${r.conflicts.map((x) => '<code>' + esc(x) + '</code>').join('<br>')}`, ok: '知道了', cancel: '关闭' }); // guard:ok 冲突文件逐个 esc 过
  } else toast(r.same ? '文件夹已经是这个样子，没有改动' : `已改 ${r.changed} 个文件，几秒内同步回本机`, 'ok');
  SV.head = ''; SV.sel = ''; svLoad();
}

Object.assign(ACTS, {
  'sv-on': async (b) => { const on = Boolean(b.dataset.on); if (!on && !(await ask('关闭自动存档', { text: '关闭后 Claude 的每一轮不再存档（已有的存档保留）。', ok: '关闭' }))) return; await svDo(() => vps('/shadow/conf', { method: 'POST', body: { on } }), on ? '已打开自动存档' : '已关闭自动存档'); svLoad(); },
  'sv-folder': (b) => { SV.folder = b.dataset.id; SV.log = []; SV.head = ''; SV.sel = ''; SV.show = null; SV.editing = false; svLoad(); },
  'sv-sel': (b) => svSelect(b.dataset.h),
  'sv-more': () => svLoadLog(true),
  'sv-diff': async (b) => {
    const p = b.dataset.p;
    if (SV.open[p]) { delete SV.open[p]; return renderSvDetail(); }
    SV.open[p] = { loading: true }; renderSvDetail();
    try { SV.open[p] = await vps(`/shadow/diff?folder=${encodeURIComponent(SV.folder)}&c=${SV.sel}&path=${encodeURIComponent(p)}`); } catch (e) { SV.open[p] = { error: friendlyErr(e) }; }
    renderSvDetail();
  },
  'sv-snap': async () => { const r = await svDo(() => vps('/shadow/snap', { method: 'POST', body: { folder: SV.folder } }), (x) => (x.same ? '没有新的改动' : '已存一档')); if (r) { SV.head = ''; svLoad(); } },
  'sv-undo': async () => {
    const c = SV.log.find((x) => x.h === SV.sel); if (!c) return;
    if (!(await ask('撤销这一档', { html: `把「${esc(c.title)}」这一档的改动反着做一遍，之后别的轮的改动保留。<br>VPS 上的文件夹马上改，几秒后同步回本机；撤销本身也会存一档，可以再撤销回来。${svSyncWarn()}`, ok: '撤销' }))) return;
    svResult(await svDo(() => vps('/shadow/undo', { method: 'POST', body: { folder: SV.folder, c: c.h } })));
  },
  'sv-restore': async (b) => {
    const c = SV.log.find((x) => x.h === SV.sel); if (!c) return;
    const before = b.dataset.w === 'before';
    const text = before ? `整个文件夹回到「${esc(c.title)}」<b>开始前</b>的样子：这一档和之后所有档的改动都会去掉。` : `整个文件夹变成「${esc(c.title)}」<b>刚存完</b>时的样子：之后所有档的改动都会去掉。`;
    if (!(await ask(before ? '回到这一档之前' : '回到这一档之后', { html: `${text}<br>去掉的改动都还在存档里，随时可以再回来。VPS 上的文件夹马上改，几秒后同步回本机。${svSyncWarn()}`, ok: '确定退回' }))) return; // guard:ok text 里的标题 esc 过
    svResult(await svDo(() => vps('/shadow/restore', { method: 'POST', body: { folder: SV.folder, c: c.h, which: before ? 'before' : 'after' } })));
  },
  'sv-reset': async () => {
    const f = svF(); if (!f) return;
    if (!(await ask('清空存档历史', { html: `删掉「${esc(f.label || f.id)}」的全部 ${esc(f.n)} 档存档（占用 ${fmtBytes(f.size)}），从现在的样子重新开始存。文件夹里的文件不动。<br><b>清空后就没法再退回到以前了。</b>`, ok: '清空' }))) return;
    const r = await svDo(() => vps('/shadow/reset', { method: 'POST', body: { folder: f.id } }), '已清空，从现在重新开始存档');
    if (r) { SV.head = ''; SV.sel = ''; svLoad(); }
  },
  'sv-extra': () => svOpenExtra(),
  'sv-extra-x': () => { SV.editing = false; renderSvInfo(); },
  'sv-extra-save': async () => {
    const extra = $('#sv-extra-t').value.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
    const r = await svDo(() => vps('/shadow/conf', { method: 'POST', body: { folder: SV.folder, extra } }), '已保存，下一档起生效');
    if (r) { SV.editing = false; svLoad(); }
  },
});
