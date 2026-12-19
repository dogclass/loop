'use strict';
// ---------------------------------------------------------------- 同步页（后端 local/sync-folders.js；引擎 local/sync.js）
const SY = { sum: null, timer: null, form: null, pick: null, cf: null, cfAt: 0, cfBusy: false, bin: { id: '', side: 'local', q: '', data: null, key: '', request: null } };
const SY_ENG = {
  up: ['已连上', 'ok'], connecting: ['正在连接', 'warn'], tunnel: ['同步通道没通', 'warn'], fetching: ['正在取同步程序', 'warn'],
  starting: ['正在启动', 'warn'], 'no-remote': ['VPS 没就绪', 'off'], error: ['出错', 'off'], off: ['已关闭', ''], waiting: ['等隧道连上', ''], down: ['程序退出了，稍后自动重启', 'warn'],
};
const SY_MODE = { two: ['双向', '⇄', '两边谁改都同步给对方'], up: ['只上传', '本机 → VPS', 'VPS 上改了不会传回本机'], down: ['只下载', 'VPS → 本机', '本机改了不会传到 VPS'] };
const syHome = (p) => String(p || '').replace(/^\/home\/[^/]+/, '~').replace(/^\/root(?=\/|$)/, '~');
const syRate = (n) => (n >= 1024 ? fmtBytes(n) + '/s' : n > 0 ? Math.round(n) + ' B/s' : '0');
const syLines = (s) => String(s || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean);

function syncPage() {
  loadSync();
  clearInterval(SY.timer);
  SY.timer = setInterval(() => { if (S.page !== 'sync') return clearInterval(SY.timer); if (!document.hidden) loadSync(); }, 2000);
}
async function loadSync() {
  if (SY.loading) return;
  SY.loading = true;
  try { SY.sum = await api('/api/sync/summary'); } catch (e) {
    $('#sy-top').textContent = '同步状态未知';
    $('#sy-list').innerHTML = `<p class="muted">读取失败：${esc(friendlyErr(e))}</p>`;
    return;
  } finally { SY.loading = false; }
  renderSyTop(); renderSyList();
  if (SY.form) renderSyFormNote();
  const twoWay = SY.sum.folders.some((f) => f.mode === 'two');
  if (twoWay && Date.now() - SY.cfAt > 15e3) loadSyConflicts();
  if (!twoWay) { SY.cf = []; renderSyConflicts(); }
  renderSyBinHead();
}

// ---------------------------------------------------------------- 顶部四格
function renderSyTop() {
  const s = SY.sum, e = s.engine, [lab, cls] = SY_ENG[e.state] || [e.state, ''];
  const r = s.remote || {};
  const d = r.disk, minGB = r.minFreeGB || 5;
  const freeGB = d ? d.free / 2 ** 30 : null;
  const states = s.folders.map(syFState);
  const live = states.filter(([name]) => /同步中|扫描/.test(name)).length;
  const summary = s.pending?.length ? '有 ' + s.pending.length + ' 项设置尚未完成'
    : r.error ? 'VPS 状态未知' : !e.connected ? '未连接' : !states.length ? '暂无同步文件夹'
    : live ? live + ' 个正在同步' : states.every(([, cls]) => cls === 'ok') ? '都已同步' : '请核对下方状态';
  const nCf = (SY.cf || []).filter((c) => !c.partial).length;
  const lim = s.limits, limTxt = lim.send || lim.recv ? `限速 ↑${lim.send ? lim.send + ' KB/s' : '不限'} ↓${lim.recv ? lim.recv + ' KB/s' : '不限'}` : '不限速';
  $('#sy-top').innerHTML = `
    <div class="card stat"><h3>同步引擎 <span class="badge ${cls}">${esc(lab)}</span></h3>
      <div class="big">${e.on ? (e.connected ? '已连上 VPS' : esc(lab)) : '已关闭'}</div>
      <div class="sub">Syncthing ${esc(e.version)}${e.remoteVersion && e.remoteVersion !== e.version ? ' · VPS ' + esc(e.remoteVersion) : ''}</div>
      ${e.err ? `<div class="sy-err small">${esc(e.err)}</div>` : ''}
      <div class="row"><button class="btn sm" data-act="sy-on" data-on="${e.on ? '' : '1'}">${e.on ? '关闭同步' : '打开同步'}</button></div></div>
    <div class="card stat"><h3>传输速度</h3>
      <div class="big mono sy-rate"><span>↑ ${syRate(s.rate.up)}</span><span>↓ ${syRate(s.rate.down)}</span></div>
      <div class="sub">${esc(limTxt)} <button class="link" data-act="sy-limits">改</button></div></div>
    <div class="card stat"><h3>VPS 剩余空间</h3>
      <div class="big mono">${d ? fmtBytes(d.free) : '—'}</div>
      ${d ? meter('已用', (1 - d.free / d.total) * 100, `共 ${fmtBytes(d.total)}`, freeGB < minGB ? 'bad' : freeGB < minGB + 5 ? 'warn' : '') : ''}
      <div class="sub">${freeGB != null && freeGB < minGB ? `<b class="sy-bad">低于 ${minGB} GB，VPS 已暂停接收文件</b>` : `低于 ${minGB} GB 时 VPS 自动暂停接收`}</div></div>
    <div class="card stat"><h3>同步文件夹</h3>
      <div class="big">${s.folders.filter((f) => !f.parent).length}<span class="sub">个</span></div>
      <div class="sub">${summary}${nCf ? ` · <button class="link danger" data-act="sy-goto-cf">${nCf} 个冲突</button>` : ''}</div></div>`;
  const ping = $('#sy-ping'); if (ping) ping.hidden = !nCf && !s.pending?.length && !s.folders.some(f => f.mismatch || syFState(f)[1] === 'off');
}

// ---------------------------------------------------------------- 文件夹状态
function syFState(f) {
  const e = SY.sum.engine, L = f.local.status || {}, R = (f.remote && f.remote.status) || {};
  if (f.pending) return ['设置尚未完成', 'warn'];
  if (f.mismatch) return ['两端设置不一致', 'warn'];
  if (SY.sum.remote?.error) return ['VPS 状态未知', 'warn'];
  if (f.local.paused) return ['已暂停', ''];
  if (!f.remote) return [e.connected ? 'VPS 上没有这个文件夹' : '未连接', e.connected ? 'off' : 'warn'];
  if (f.remote.paused) return ['VPS 那边暂停了', 'warn'];
  if (L.state === 'error' || R.state === 'error' || (L.pullErrors || 0) + (R.pullErrors || 0) > 0 || f.local.err || f.remote.err) return ['出错', 'off'];
  if (!e.connected) return ['未连接', 'warn'];
  if (!L.state || !R.state) return ['同步状态未知', 'warn'];
  const useL = f.mode !== 'up', useR = f.mode !== 'down'; // 只上传时本机不收、只下载时 VPS 不收
  const need = (useL ? L.needBytes || 0 : 0) + (useR ? R.needBytes || 0 : 0);
  const needN = (useL ? (L.needFiles || 0) + (L.needDeletes || 0) : 0) + (useR ? (R.needFiles || 0) + (R.needDeletes || 0) : 0);
  if ((useL && /sync/.test(L.state)) || (useR && /sync/.test(R.state)) || needN) {
    const g = Math.max(L.globalBytes || 0, R.globalBytes || 0);
    const pct = g ? Math.max(0, Math.min(99, Math.floor((1 - need / g) * 100))) : 0;
    return ['同步中 ' + pct + '%', 'warn', pct];
  }
  if (/scan/.test(L.state) || /scan/.test(R.state)) return ['扫描中', 'warn'];
  return ['已同步', 'ok'];
}
function syProgress(f) {
  const L = f.local.status || {}, R = (f.remote && f.remote.status) || {};
  const bits = [];
  const n = (s) => (s.needFiles || 0) + (s.needDeletes || 0);
  if (f.mode !== 'down' && n(R)) bits.push(`↑ 还要传 ${n(R)} 个${R.needBytes ? '（' + fmtBytes(R.needBytes) + '）' : ''}`);
  if (f.mode !== 'up' && n(L)) bits.push(`↓ 还要收 ${n(L)} 个${L.needBytes ? '（' + fmtBytes(L.needBytes) + '）' : ''}`);
  const g = f.mode === 'down' ? R : L;
  if (g.globalFiles != null) bits.push(`共 ${g.globalFiles} 个文件 · ${fmtBytes(g.globalBytes)}`);
  return bits.join(' · ');
}
function syIssues(f) {
  const L = f.local.status || {}, R = (f.remote && f.remote.status) || {}, out = [];
  const errs = (side, o, s) => {
    if (o.err) out.push(`<div class="sy-err">${side}：${esc(o.err)}</div>`);
    if (s.state === 'error' && s.error) out.push(`<div class="sy-err">${side}：${esc(s.error)}</div>`);
    for (const x of (o.errors || []).slice(0, 8)) out.push(`<div class="sy-err">${side} · <code>${esc(x.path)}</code>：${esc(x.error)}</div>`);
    if ((o.errors || []).length > 8) out.push(`<div class="sy-err">…还有 ${o.errors.length - 8} 条</div>`);
  };
  errs('本机', f.local, L);
  if (f.remote) errs('VPS', f.remote, R);
  if (!SY.sum.remote?.error && SY.sum.engine.connected && (f.mismatch || !f.remote)) {
    const why = f.mismatch ? '两端设置不一致。' : 'VPS 上没有这个同步文件夹。';
    out.push(`<div class="sy-err">${why}${f.managed ? `<button class="link" data-act="sy-fix" data-id="${esc(f.id)}">按保存的设置核对并修复</button>` : ''}</div>`);
  }
  if (f.mode === 'down' && L.receiveOnlyChangedFiles > 0) out.push(`<div class="sy-warn">本机改了 ${L.receiveOnlyChangedFiles} 个文件（只下载的文件夹，不会传到 VPS）<button class="link" data-act="sy-do" data-a="revert-local" data-id="${esc(f.id)}">还原成 VPS 的版本</button></div>`);
  if (f.mode === 'up' && R.receiveOnlyChangedFiles > 0) out.push(`<div class="sy-warn">VPS 上改了 ${R.receiveOnlyChangedFiles} 个文件（只上传的文件夹，不会传回本机）<button class="link" data-act="sy-do" data-a="revert-remote" data-id="${esc(f.id)}">撤销 VPS 上的改动</button></div>`);
  if (f.mode === 'up' && f.local.type === 'sendonly' && (L.needFiles || 0) > 0) out.push(`<div class="sy-warn">VPS 那边有 ${L.needFiles} 处不一样<button class="link" data-act="sy-do" data-a="override-local" data-id="${esc(f.id)}">以本机为准覆盖过去</button></div>`);
  if (f.mode === 'down' && f.remote && f.remote.type === 'sendonly' && (R.needFiles || 0) > 0) out.push(`<div class="sy-warn">本机那边有 ${R.needFiles} 处不一样<button class="link" data-act="sy-do" data-a="override-remote" data-id="${esc(f.id)}">以 VPS 为准覆盖过来</button></div>`);
  return out.join('');
}
function syModeBadge(m) { const [n, a] = SY_MODE[m] || [m, '']; return `<span class="badge sy-m-${m}" title="${esc((SY_MODE[m] || [])[2] || '')}">${n} ${a}</span>`; }

function renderSyList() {
  const s = SY.sum, box = $('#sy-list');
  if (!s.engine.on) { box.innerHTML = '<div class="card"><p class="muted">同步已关闭。点上面「打开同步」后再添加文件夹。</p></div>'; return; }
  if (!s.engine.localId) { box.innerHTML = `<div class="card"><p class="muted">同步引擎还没起来（${esc((SY_ENG[s.engine.state] || [s.engine.state])[0])}）…</p></div>`; return; }
  const pending = (s.pending || []).map(p => `<div class="card sy-warn"><b>${esc(p.label)}</b> · ${p.kind === 'remove' ? '停止同步' : '同步设置'}尚未完成。重连后会继续核对。
    <button class="link" data-act="sy-fix" data-id="${esc(p.id)}" data-op="${esc(p.op)}">重试</button>
    ${p.settings ? `<button class="link" data-act="sy-edit" data-id="${esc(p.id)}" data-op="${esc(p.op)}">修改方向和规则</button>` : ''}</div>`).join('');
  const tops = s.folders.filter(f => !f.pending && (!f.parent || !s.folders.some(p => p.id === f.parent)));
  const other = s.otherServer ? `<p class="small muted">另有 ${s.otherServer} 个同步文件夹属于别的服务器，这里不列出；切回那台服务器后接着同步。</p>` : '';
  if (!tops.length && !pending) { box.innerHTML = '<div class="card sy-empty"><p>还没有同步文件夹。点「添加同步文件夹」，选<b>代码项目</b>（源码双向、打包输出只下载）或<b>视频项目</b>（素材只上传、成片只下载）。</p>' + other + '</div>'; return; }
  box.innerHTML = pending + tops.map((f) => {
    const [st, cls, pct] = syFState(f);
    const kids = s.folders.filter(k => !k.pending && k.parent === f.id);
    const part = f.include.length ? `只传勾选的 ${f.include.length} 项` : '';
    return `<div class="card sy-f">
      <div class="sy-fh"><b class="sy-name">${esc(f.label)}</b>${syModeBadge(f.mode)}<span class="badge ${cls}">${esc(st)}</span>${part ? `<span class="badge">${esc(part)}</span>` : ''}${f.managed ? '' : '<span class="badge" title="不是在这个页面建的，部分功能不可用">外部建的</span>'}<span class="grow"></span>
        <button class="btn sm" data-act="sy-do" data-a="scan" data-id="${esc(f.id)}" title="两边立刻重新扫一遍">立即扫描</button>
        <button class="btn sm" data-act="sy-pause" data-id="${esc(f.id)}" data-p="${f.local.paused ? '' : '1'}">${f.local.paused ? '继续' : '暂停'}</button>
        ${f.managed ? `<button class="btn sm" data-act="sy-edit" data-id="${esc(f.id)}">设置</button>` : ''}
        ${f.managed && f.remote && !f.mismatch && s.engine.connected ? `<button class="btn sm" data-act="sy-fix" data-id="${esc(f.id)}" title="按已保存的设置核对两端，包括忽略规则">核对并修复</button>` : ''}
        <button class="btn sm" data-act="sy-bin" data-id="${esc(f.id)}">回收站</button>
        <button class="btn sm danger" data-act="sy-del" data-id="${esc(f.id)}">停止同步</button></div>
      <div class="sy-paths"><button class="link" data-act="sy-open" data-id="${esc(f.id)}" title="在资源管理器里打开">${esc(f.local.path)}</button><span class="sy-arrow">${f.mode === 'up' ? '→' : f.mode === 'down' ? '←' : '⇄'}</span><code>VPS ${esc(syHome(f.remote ? f.remote.path : ''))}</code></div>
      ${pct != null ? meter('', pct, '') : ''}
      <div class="small muted">${esc(syProgress(f))}</div>
      ${syIssues(f)}
      ${kids.map((k) => { const [ks, kc] = syFState(k); return `<div class="sy-kid"><span class="small">成品</span><b>${esc(k.local.path.slice(f.local.path.length).replace(/^\\/, '') || k.label)}</b>${syModeBadge(k.mode)}<span class="badge ${kc}">${esc(ks)}</span><span class="small muted">${esc(syProgress(k))}</span><span class="grow"></span><button class="btn sm" data-act="sy-open" data-id="${esc(k.id)}">打开</button><button class="btn sm" data-act="sy-bin" data-id="${esc(k.id)}">回收站</button></div>${syIssues(k)}`; }).join('')}
    </div>`;
  }).join('') + other;
}

// ---------------------------------------------------------------- 添加 / 设置表单（放在列表外面：列表每 2 秒重画，不打断输入）
// 刷新状态或切换预设时，不能把已经填写的路径和规则交给刚连上的另一台设备。
function syDevices() {
  const { localId, remoteId } = SY.sum?.engine || {};
  return { localDevice: localId, remoteDevice: remoteId };
}
function syOpenNew(preset = 'code') {
  const P = (SY.sum && SY.sum.presets[preset]) || { mode: 'two', outputs: [], exclude: [] };
  const old = SY.form && SY.form.kind === 'new' ? SY.form : {};
  SY.form = {
    devices: old.devices || syDevices(),
    kind: 'new', preset, label: old.label || '', localPath: old.localPath || '', remotePath: old.remotePath || '', remoteEdited: Boolean(old.remoteEdited),
    mode: P.mode, outputs: P.outputs.join(', '), exclude: P.exclude.join('\n'), pickOn: Boolean(P.pick), tree: null,
  };
  SY.pick = null;
  renderSyForm();
}
function syOpenEdit(id, op) {
  const f = op ? SY.sum.pending?.find(p => p.id === id && p.op === op)?.settings : SY.sum.folders.find(x => x.id === id);
  if (!f) return;
  SY.form = { kind: 'edit', devices: syDevices(), id, op, label: f.label, mode: f.mode, outputs: f.outputs.join(', '), exclude: f.exclude.join('\n'), pickOn: f.include.length > 0, tree: null, f };
  SY.pick = null;
  if (SY.form.pickOn) syTreeNew(f.include);
  renderSyForm();
}
function syReadForm() {
  const F = SY.form; if (!F) return;
  for (const el of $$('#sy-form [data-f]')) F[el.dataset.f] = el.type === 'checkbox' ? el.checked : el.value;
}
function syTreeSrc() {
  const F = SY.form;
  if (F.kind === 'edit') return F.mode === 'down' ? { side: 'remote', root: F.f.remote ? F.f.remote.path : '' } : { side: 'local', root: F.f.local.path };
  return F.mode === 'down' ? { side: 'remote', root: F.remotePath.trim() } : { side: 'local', root: F.localPath.trim() };
}
function syTreeNew(sel = []) {
  const src = syTreeSrc();
  SY.form.tree = { ...src, sel: new Set(sel), open: new Set(), kids: new Map() };
  if (src.root) syTreeLoad('');
}
function syAbs(T, r) { return !r ? T.root : T.side === 'local' ? T.root.replace(/[\\/]+$/, '') + '\\' + r.replace(/\//g, '\\') : T.root.replace(/\/+$/, '') + '/' + r; }
async function syTreeLoad(r) {
  const T = SY.form && SY.form.tree; if (!T) return;
  T.kids.set(r, 'loading'); syRenderTree();
  try { const x = await api(`/api/sync/ls?side=${T.side}&path=${encodeURIComponent(syAbs(T, r))}`); T.kids.set(r, x.items); }
  catch (e) { T.kids.set(r, { error: r ? friendlyErr(e) : (T.side === 'remote' ? 'VPS 上还没有这个文件夹（同步开始后会自动建）：' : '读不到：') + friendlyErr(e) }); }
  if (SY.form && SY.form.tree === T) syRenderTree();
}
function syTState(T, r) {
  for (const s of T.sel) if (r === s || r.startsWith(s + '/')) return 'on';
  for (const s of T.sel) if (s.startsWith(r + '/')) return 'part';
  return 'off';
}
function syTToggle(T, r) {
  const anc = [...T.sel].find((s) => r === s || r.startsWith(s + '/'));
  if (anc === r) T.sel.delete(r);
  else if (anc) {
    // 上级整个勾着、取消其中一项：上级拆成它下面的各项，去掉这一条路径
    T.sel.delete(anc);
    let cur = anc;
    for (const part of r.slice(anc.length + 1).split('/')) {
      for (const it of T.kids.get(cur) || []) if (it.name !== part) T.sel.add(cur + '/' + it.name);
      cur += '/' + part;
    }
  } else {
    for (const s of [...T.sel]) if (s.startsWith(r + '/')) T.sel.delete(s);
    T.sel.add(r);
  }
}
function syTreeRows(T, rel, depth, outs) {
  const k = T.kids.get(rel);
  if (!k) return '';
  if (k === 'loading') return `<div class="sy-tr muted" style="--d:${depth}">读取中…</div>`;
  if (k.error) return `<div class="sy-tr muted" style="--d:${depth}">${esc(k.error)}</div>`;
  if (!k.length && !rel) return '<div class="sy-tr muted">（空文件夹）</div>';
  return k.map((it) => {
    const r = rel ? rel + '/' + it.name : it.name;
    if (outs.includes(r)) return `<div class="sy-tr" style="--d:${depth}"><span class="sy-tw"></span><span class="muted">${esc(it.name)}/ · 成品，单独只下载</span></div>`;
    const st = syTState(T, r), open = it.dir && T.open.has(r);
    return `<div class="sy-tr" style="--d:${depth}">${it.dir ? `<button class="sy-tw${open ? ' open' : ''}" data-act="sy-tw" data-r="${esc(r)}" aria-label="展开">▸</button>` : '<span class="sy-tw"></span>'}<label><input type="checkbox" data-tr="${esc(r)}" ${st === 'on' ? 'checked' : ''} ${st === 'part' ? 'data-part="1"' : ''}><span class="${it.dir ? 'sy-dir' : ''}">${esc(it.name)}${it.dir ? '/' : ''}</span></label><span class="small muted">${it.dir ? '' : fmtBytes(it.size)}</span></div>` + (open ? syTreeRows(T, r, depth + 1, outs) : '');
  }).join('');
}
function syRenderTree() {
  const box = $('#sy-tree'); const F = SY.form; if (!box || !F || !F.tree) return;
  const T = F.tree;
  const outs = String(F.outputs || '').split(/[,，]/).map((s) => s.trim().replace(/\\/g, '/')).filter(Boolean);
  box.innerHTML = T.root ? syTreeRows(T, '', 0, F.mode === 'down' ? [] : outs) : '<div class="sy-tr muted">先填上面的文件夹路径</div>';
  $$('[data-part]', box).forEach((i) => { i.indeterminate = true; });
  const n = $('#sy-tree-n'); if (n) n.textContent = T.sel.size ? `已勾 ${T.sel.size} 项（${T.side === 'local' ? '本机' : 'VPS'}这边的目录）` : '还没勾：一项都不勾就是整个文件夹都同步';
}
function renderSyFormNote() {
  const el = $('#sy-pnote'); if (!el || !SY.form || SY.form.kind !== 'new') return;
  el.textContent = (SY.sum.presets[SY.form.preset] || {}).note || '';
}
function renderSyForm() {
  const F = SY.form, box = $('#sy-form');
  if (!F) { box.hidden = true; box.innerHTML = ''; return; }
  box.hidden = false;
  const P = SY.sum ? SY.sum.presets : {};
  const seg = (name, cur, opts) => `<span class="seg">${opts.map(([v, l]) => `<button data-act="sy-seg" data-k="${name}" data-v="${v}" class="${v === cur ? 'on' : ''}">${l}</button>`).join('')}</span>`;
  const isNew = F.kind === 'new';
  box.innerHTML = `
    <h3>${isNew ? '添加同步文件夹' : '设置：' + esc(F.label)}<button class="link" data-act="sy-close">关闭</button></h3>
    <div class="fl-form">
      ${isNew ? `<div class="w sy-lab">类型${seg('preset', F.preset, Object.entries(P).map(([k, v]) => [k, v.name]))}<span class="small" id="sy-pnote"></span></div>
      <label>名字<input data-f="label" value="${esc(F.label)}" placeholder="例如 我的网站" spellcheck="false"></label>
      <span></span>
      <label class="w">本机文件夹<span class="sy-inp"><input data-f="localPath" value="${esc(F.localPath)}" placeholder="D:\\projects\\我的项目" spellcheck="false"><button class="btn sm" data-act="sy-browse" data-side="local">浏览…</button></span></label>
      <div class="w sy-pick" id="sy-pick-local"></div>
      <label class="w">VPS 文件夹<span class="sy-inp"><input data-f="remotePath" value="${esc(F.remotePath)}" placeholder="~/work/项目" spellcheck="false"><button class="btn sm" data-act="sy-browse" data-side="remote">浏览…</button></span></label>
      <div class="w sy-pick" id="sy-pick-remote"></div>` : `<div class="w small">本机 <code>${esc(F.f.local.path)}</code> · VPS <code>${esc(syHome(F.f.remote ? F.f.remote.path : ''))}</code></div>`}
      <div class="w sy-lab">方向${seg('mode', F.mode, Object.entries(SY_MODE).map(([k, [n, a]]) => [k, `${n} ${a}`]))}<span class="small">${esc(SY_MODE[F.mode][2])}</span></div>
      ${isNew && F.mode !== 'down' ? '<label class="w">成品子文件夹<input data-f="outputs" value="' + esc(F.outputs) + '" placeholder="例如 dist, build（逗号分开；可空）" spellcheck="false"><span class="small">打包 / 渲染输出单独只从 VPS 下载，主文件夹不管它们</span></label>' : ''}
      ${!isNew && F.outputs ? `<div class="w small">成品子文件夹：${esc(F.outputs)}（只下载，建好后不能改，要改就停止同步再重建）</div>` : ''}
      <label class="chk"><input type="checkbox" data-f="pickOn" ${F.pickOn ? 'checked' : ''}> 只同步一部分（勾选要同步的子文件夹 / 文件）</label>
      ${F.pickOn ? `<div class="w"><div class="sy-tree" id="sy-tree"></div><div class="row"><span class="small muted" id="sy-tree-n"></span><span class="grow"></span><button class="btn sm" data-act="sy-tree-reload">重新读取</button></div></div>` : ''}
      <label class="w">不同步的（一行一条，例如 node_modules、*.tmp；斜杠开头只认顶层，如 /cache）<textarea data-f="exclude" rows="4" spellcheck="false">${esc(F.exclude)}</textarea></label>
      <div class="row"><button class="btn primary" data-act="sy-save">${isNew ? '开始同步' : '保存'}</button><button class="btn" data-act="sy-close">取消</button></div>
    </div>`;
  renderSyFormNote();
  if (F.pickOn) { if (!F.tree) syTreeNew(); syRenderTree(); }
  if (SY.pick) syRenderPick();
  box.scrollIntoView({ block: 'nearest' });
}

// 选路径（本机列磁盘 / VPS 从 ~ 开始）
async function syBrowse(side, p) {
  SY.pick = { side, path: p, items: null, err: '' };
  syRenderPick();
  try {
    const x = await api(`/api/sync/ls?side=${side}&path=${encodeURIComponent(p || '')}`);
    if (!SY.pick || SY.pick.side !== side) return;
    Object.assign(SY.pick, { path: side === 'remote' ? x.rel : x.path, parent: x.parent, items: x.items.filter((i) => i.dir) });
  } catch (e) { if (SY.pick) SY.pick.err = friendlyErr(e); }
  syRenderPick();
}
function syRenderPick() {
  $$('.sy-pick').forEach((el) => { el.innerHTML = ''; });
  const K = SY.pick; if (!K) return;
  const box = $('#sy-pick-' + K.side); if (!box) return;
  const up = K.side === 'local' ? (K.path ? K.parent || '' : null) : K.path && K.path !== '~' ? K.path.replace(/\/[^/]+$/, '') || '~' : null;
  const join = (n) => (K.side === 'local' ? (K.path ? K.path.replace(/\\$/, '') + '\\' + n : n + '\\') : (K.path || '~') + '/' + n);
  box.innerHTML = `<div class="sy-pk">
    <div class="sy-pkh"><code>${esc(K.path || '此电脑')}</code><span class="grow"></span>${up != null ? `<button class="btn sm" data-act="sy-pk-go" data-p="${esc(up)}">上一级</button>` : ''}${K.path ? '<button class="btn sm" data-act="sy-pk-mk">新建文件夹</button><button class="btn sm primary" data-act="sy-pk-use">选这个文件夹</button>' : ''}<button class="btn sm" data-act="sy-pk-x">收起</button></div>
    <div class="sy-pkl">${K.err ? `<p class="muted">${esc(K.err)}</p>` : !K.items ? '<p class="muted">读取中…</p>' : !K.items.length ? '<p class="muted">（没有子文件夹）</p>' : K.items.map((i) => `<button class="sy-pki" data-act="sy-pk-go" data-p="${esc(join(i.name))}">${esc(i.name)}</button>`).join('')}</div></div>`;
}

// ---------------------------------------------------------------- 冲突
async function loadSyConflicts() {
  if (SY.cfBusy) return;
  SY.cfBusy = true; SY.cfAt = Date.now();
  try { SY.cf = await api('/api/sync/conflicts'); } catch (e) { SY.cf = null; $('#sy-cf').innerHTML = `<p class="muted">查找失败：${esc(friendlyErr(e))}</p>`; return; } finally { SY.cfBusy = false; }
  renderSyConflicts(); renderSyTop();
}
function renderSyConflicts() {
  const box = $('#sy-cf'); const list = SY.cf || [];
  const real = list.filter((c) => !c.partial);
  const partial = list.filter((c) => c.partial).map((c) => `<p class="small muted">「${esc(c.label)}」文件太多，只查了前面一部分。</p>`).join('');
  if (!real.length) { box.innerHTML = '<p class="muted">没有冲突。两边断开时改了同一个文件，才会在这里出现。</p>' + partial; return; }
  const info = (s) => (s ? `${fmtTime(s.mtime)} · ${fmtBytes(s.size)}` : '已不存在');
  box.innerHTML = `<p class="small muted">断开期间两边都改了同一个文件：较新的一份当正文，另一份存成「冲突副本」放在旁边。选留哪份；被替换或删掉的那份在 VPS 回收站里还能找回。</p>` + real.map((c) => `
    <div class="sy-cf">
      <div><b>${esc(c.orig)}</b> <span class="small muted">· ${esc(c.label)}</span></div>
      <div class="sy-cf2">
        <div><span class="badge">正文</span> ${esc(info(c.origStat))}</div>
        <div><span class="badge warn">冲突副本</span> ${esc(info(c.copyStat))} · ${esc(c.when)} 发现冲突</div>
      </div>
      <div class="row wrap"><button class="btn sm" data-act="sy-cf-keep" data-k="orig" data-f="${esc(c.folder)}" data-c="${esc(c.copy)}">留正文（删副本）</button><button class="btn sm" data-act="sy-cf-keep" data-k="copy" data-f="${esc(c.folder)}" data-c="${esc(c.copy)}">用副本替换正文</button><button class="btn sm" data-act="sy-cf-open" data-f="${esc(c.folder)}" data-c="${esc(c.copy)}">在文件夹里看</button></div>
    </div>`).join('') + partial;
}

// ---------------------------------------------------------------- 回收站
function syBinKey() {
  const { localId, remoteId } = SY.sum.engine;
  return JSON.stringify([localId, remoteId, SY.bin.id, SY.bin.side]);
}
function renderSyBinHead() {
  const fs = SY.sum.folders.filter(f => !f.pending), B = SY.bin;
  if (!fs.some(f => f.id === B.id)) B.id = fs[0]?.id || '';
  if (B.key && B.key !== syBinKey()) {
    B.data = B.request = null;
    B.key = '';
    const box = $('#sy-bin-list');
    if (box) box.textContent = '';
  }
  if (!fs.length) { $('#sy-bin').innerHTML = '<p class="muted">暂无可查看的同步文件夹。</p>'; return; }
  if ($('#sy-bin-f')) { // 已画过：只更新下拉框选项
    const sel = $('#sy-bin-f');
    const want = fs.map((f) => f.id + '|' + f.label).join(',');
    if (sel.dataset.k !== want) { sel.innerHTML = fs.map((f) => `<option value="${esc(f.id)}">${esc(f.label)}</option>`).join(''); sel.dataset.k = want; sel.value = B.id; }
    return;
  }
  $('#sy-bin').innerHTML = `
    <div class="row wrap sy-binh"><select id="sy-bin-f" data-k="${esc(fs.map((f) => f.id + '|' + f.label).join(','))}">${fs.map((f) => `<option value="${esc(f.id)}" ${f.id === B.id ? 'selected' : ''}>${esc(f.label)}</option>`).join('')}</select>
      <span class="seg" id="sy-bin-side"><button data-act="sy-bin-side" data-v="local" class="${B.side === 'local' ? 'on' : ''}">本机回收站</button><button data-act="sy-bin-side" data-v="remote" class="${B.side === 'remote' ? 'on' : ''}">VPS 回收站</button></span>
      <input id="sy-bin-q" placeholder="按文件名筛选" spellcheck="false" value="${esc(B.q)}"><button class="btn sm" data-act="sy-bin-load">查看</button></div>
    <p class="small muted" id="sy-bin-tip"></p>
    <div id="sy-bin-list"></div>`;
  syBinTip();
}
function syBinTip() {
  const el = $('#sy-bin-tip'); if (!el) return;
  el.textContent = SY.bin.side === 'local' ? '本机回收站：VPS 那边改掉 / 删掉，本机被换下来的旧版本（例如 Claude 在 VPS 上删了文件）。找回后会按同步方向再传过去。' : 'VPS 回收站：本机这边改掉 / 删掉，VPS 上被换下来的旧版本（例如你在本机删了文件）。';
}
async function loadSyBin() {
  const B = SY.bin, key = syBinKey();
  if (!B.id || B.request && B.key === key) return;
  // 允许在读取中换目录或换端。即使又切回原处，也只接收最后一次请求的结果。
  const request = B.request = {};
  B.key = key;
  B.data = null;
  $('#sy-bin-list').innerHTML = '<p class="muted">读取中…</p>';
  try {
    const data = await api(`/api/sync/versions?id=${encodeURIComponent(B.id)}&side=${B.side}`);
    if (B.request !== request || key !== syBinKey()) return;
    B.data = data;
    renderSyBin();
  } catch (e) {
    if (B.request === request && key === syBinKey()) $('#sy-bin-list').innerHTML = `<p class="muted">读取失败：${esc(friendlyErr(e))}</p>`;
  } finally { if (B.request === request) B.request = null; }
}
function renderSyBin() {
  const B = SY.bin, d = B.data, box = $('#sy-bin-list'); if (!box || !d) return;
  const q = B.q.trim().toLowerCase();
  const list = d.list.filter((v) => !q || v.path.toLowerCase().includes(q));
  if (!list.length) { box.innerHTML = `<p class="muted">${d.total ? '没有符合的文件' : '回收站是空的'}</p>`; return; }
  box.innerHTML = `<div class="sy-bin">${list.slice(0, 200).map((v, i) => `<div class="sy-bi"><code>${esc(v.path)}</code><span class="small muted">${esc(fmtTime(v.time))} 换下 · ${fmtBytes(v.size)}</span><button class="btn sm" data-act="sy-restore" data-i="${d.list.indexOf(v)}">找回</button></div>`).join('')}</div>${list.length > 200 ? `<p class="small muted">只显示最近 200 条（共 ${list.length} 条），用筛选缩小范围。</p>` : ''}`;
}

// ---------------------------------------------------------------- 按钮
Object.assign(ACTS, {
  'sy-on': async (b) => { await api('/api/sync/on', { method: 'POST', body: { on: Boolean(b.dataset.on) } }); await loadSync(); },
  'sy-new': () => { if (SY.form && SY.form.kind === 'new') return ($('#sy-form').scrollIntoView({ block: 'nearest' })); syOpenNew('code'); },
  'sy-close': () => { SY.form = null; SY.pick = null; renderSyForm(); },
  'sy-seg': (b) => {
    syReadForm();
    const F = SY.form, k = b.dataset.k, v = b.dataset.v;
    if (k === 'preset') return syOpenNew(v);
    if (k === 'mode') { F.mode = v; if (F.tree) { const src = syTreeSrc(); if (src.side !== F.tree.side || src.root !== F.tree.root) F.tree = null; } }
    renderSyForm();
  },
  'sy-tree-reload': () => { syReadForm(); syTreeNew(SY.form.tree ? [...SY.form.tree.sel] : []); syRenderTree(); },
  'sy-tw': (b) => {
    const T = SY.form && SY.form.tree, r = b.dataset.r; if (!T) return;
    if (T.open.has(r)) T.open.delete(r); else { T.open.add(r); if (!T.kids.has(r) || T.kids.get(r).error) return syTreeLoad(r); }
    syRenderTree();
  },
  'sy-browse': (b) => {
    syReadForm();
    const side = b.dataset.side, cur = SY.form[side === 'local' ? 'localPath' : 'remotePath'].trim();
    if (SY.pick && SY.pick.side === side) { SY.pick = null; return syRenderPick(); }
    return syBrowse(side, cur || (side === 'local' ? '' : (S.st && S.st.workDir) || '~'));
  },
  'sy-pk-go': (b) => syBrowse(SY.pick.side, b.dataset.p),
  'sy-pk-x': () => { SY.pick = null; syRenderPick(); },
  'sy-pk-mk': async () => {
    const K = SY.pick; const v = await ask('新建文件夹', { fields: [{ name: 'n', label: '名字', required: true }] });
    if (!v || !v.n) return;
    if (/[\\/:*?"<>|]/.test(v.n)) return toast('名字里不能有 \\ / : * ? " < > |', 'err');
    const p = K.side === 'local' ? K.path.replace(/\\$/, '') + '\\' + v.n : (K.path || '~') + '/' + v.n;
    if (K.side === 'remote') await vps('/fs/mkdir', { method: 'POST', body: { path: p } });
    syReadForm(); SY.form[K.side === 'local' ? 'localPath' : 'remotePath'] = p;
    if (K.side === 'remote') SY.form.remoteEdited = true;
    if (K.side === 'local') { if (!SY.form.label) SY.form.label = v.n; syAutoRemote(); }
    SY.pick = null; renderSyForm();
    if (K.side === 'local') toast('开始同步时会建好这个文件夹', 'ok');
  },
  'sy-pk-use': () => {
    const K = SY.pick; syReadForm();
    const F = SY.form;
    if (K.side === 'local') { F.localPath = K.path.replace(/\\$/, ''); if (!F.labelEdited) F.label = F.localPath.split('\\').pop(); syAutoRemote(); }
    else { F.remotePath = K.path; F.remoteEdited = true; }
    SY.pick = null;
    if (F.tree) F.tree = null;
    renderSyForm();
  },
  'sy-save': async () => {
    syReadForm();
    const F = SY.form;
    const include = F.pickOn && F.tree ? [...F.tree.sel] : [];
    if (F.pickOn && !include.length && !(await ask('一项都没勾', { html: '没勾任何内容就是<b>整个文件夹</b>都同步。确定吗？', ok: '整个同步' }))) return;
    const exclude = syLines(F.exclude);
    if (F.kind === 'new') {
      const body = { ...F.devices, preset: F.preset, label: F.label.trim(), localPath: F.localPath.trim(), remotePath: F.remotePath.trim(), mode: F.mode, include, exclude, outputs: F.mode === 'down' ? [] : String(F.outputs || '').split(/[,，]/).map((s) => s.trim()).filter(Boolean) };
      if (!body.label) return toast('先起个名字', 'err');
      if (!body.localPath || !body.remotePath) return toast('本机和 VPS 的文件夹都要填', 'err');
      await api('/api/sync/folder', { method: 'POST', body });
      toast('已开始同步：' + body.label, 'ok');
    } else {
      const body = { ...F.devices, id: F.id, op: F.op, include, exclude };
      if (F.mode !== F.f.mode) {
        if (!(await ask('改同步方向？', { text: `从「${SY_MODE[F.f.mode][0]}」改成「${SY_MODE[F.mode][0]}」。${F.mode === 'two' ? '两边各自多出来的改动会互相传过去。' : F.mode === 'up' ? '以后 VPS 上的改动不再传回本机。' : '以后本机的改动不再传到 VPS。'}`, ok: '改' }))) return;
        body.mode = F.mode;
      }
      await api('/api/sync/folder', { method: 'POST', body });
      toast('已保存', 'ok');
    }
    SY.form = null; SY.pick = null; renderSyForm();
    await loadSync();
  },
  'sy-edit': (b) => syOpenEdit(b.dataset.id, b.dataset.op),
  'sy-pause': async (b) => { await api('/api/sync/folder', { method: 'POST', body: { id: b.dataset.id, paused: Boolean(b.dataset.p) } }); await loadSync(); },
  'sy-del': async (b) => {
    const f = SY.sum.folders.find((x) => x.id === b.dataset.id); if (!f) return;
    const kids = SY.sum.folders.filter((k) => k.parent === f.id);
    if (!(await ask('停止同步「' + f.label + '」？', { html: `两边的文件<b>都不会删</b>，只是以后不再同步${kids.length ? '（成品子文件夹也一起停）' : ''}。`, ok: '停止同步' }))) return;
    await api('/api/sync/folder', { method: 'POST', body: { id: f.id, remove: true } });
    toast('已停止同步', 'ok'); await loadSync();
  },
  'sy-do': async (b) => {
    const a = b.dataset.a;
    const warn = {
      'revert-local': ['还原本机的改动？', '本机在这个文件夹里改过的文件换回 VPS 的版本，本机新加的文件会删掉（旧版本进本机回收站）。'],
      'revert-remote': ['撤销 VPS 上的改动？', 'VPS 上改过的文件换回本机的版本，VPS 上新加的文件会删掉（旧版本进 VPS 回收站）。'],
      'override-local': ['以本机为准？', 'VPS 上不一样的文件全部换成本机的版本（旧版本进 VPS 回收站）。'],
      'override-remote': ['以 VPS 为准？', '本机上不一样的文件全部换成 VPS 的版本（旧版本进本机回收站）。'],
    }[a];
    if (warn && !(await ask(warn[0], { text: warn[1], ok: '确定' }))) return;
    await api('/api/sync/act', { method: 'POST', body: { id: b.dataset.id, a } });
    toast(a === 'scan' ? '已让两边重新扫描' : '已执行', 'ok'); await loadSync();
  },
  'sy-fix': async (b) => { const r = await api('/api/sync/act', { method: 'POST', body: { id: b.dataset.id, op: b.dataset.op, a: 'repair' } }); toast(r.note || '两端设置已核对', 'ok'); await loadSync(); },
  'sy-open': (b) => api('/api/sync/reveal', { method: 'POST', body: { folder: b.dataset.id } }),
  'sy-limits': async () => {
    const l = (SY.sum && SY.sum.limits) || { send: 0, recv: 0 };
    const v = await ask('限速', { text: '单位 KB/s，填 0 = 不限。传大文件时想让终端、远程桌面不卡，可以把上传限在 2000 左右。', fields: [{ name: 'send', label: '上传（本机 → VPS）', value: String(l.send), type: 'number' }, { name: 'recv', label: '下载（VPS → 本机）', value: String(l.recv), type: 'number' }] });
    if (!v) return;
    await api('/api/sync/limits', { method: 'POST', body: v });
    toast('已设好', 'ok'); await loadSync();
  },
  'sy-goto-cf': () => $('#sy-cf-card').scrollIntoView({ behavior: 'smooth' }),
  'sy-cf-refresh': () => { SY.cfAt = 0; return loadSyConflicts(); },
  'sy-cf-keep': async (b) => {
    const keep = b.dataset.k;
    if (keep === 'copy' && !(await ask('用冲突副本替换正文？', { text: '正文会被副本盖掉（被盖掉的正文在 VPS 回收站里能找回）。', ok: '替换' }))) return;
    await api('/api/sync/resolve', { method: 'POST', body: { folder: b.dataset.f, copy: b.dataset.c, keep } });
    toast(keep === 'copy' ? '已用副本替换正文' : '已删掉冲突副本', 'ok');
    SY.cfAt = 0; await loadSyConflicts();
  },
  'sy-cf-open': (b) => api('/api/sync/reveal', { method: 'POST', body: { folder: b.dataset.f, rel: b.dataset.c } }),
  'sy-bin': (b) => { SY.bin.id = b.dataset.id; renderSyBinHead(); $('#sy-bin-f').value = b.dataset.id; $('#sy-bin-card').scrollIntoView({ behavior: 'smooth' }); return loadSyBin(); },
  'sy-bin-side': (b) => { SY.bin.side = b.dataset.v; $$('#sy-bin-side button').forEach((x) => x.classList.toggle('on', x.dataset.v === SY.bin.side)); syBinTip(); return loadSyBin(); },
  'sy-bin-load': () => loadSyBin(),
  'sy-restore': async (b) => {
    const { id, side, data, key } = SY.bin;
    const v = data?.list[Number(b.dataset.i)]; if (!v || key !== syBinKey()) return;
    if (!(await ask('找回这个版本？', { html: `<code>${esc(v.path)}</code>（${esc(fmtTime(v.time))} 换下）放回原处；那里现在的文件会先挪进回收站。`, ok: '找回' }))) return;
    if (key !== syBinKey() || data !== SY.bin.data) return toast('同步目录或回收站已切换，请重新核对', 'err');
    await api('/api/sync/restore', { method: 'POST', body: { id, side, items: [{ path: v.path, time: v.time }] } });
    toast('已找回：' + v.path, 'ok'); await loadSyBin();
  },
});
function syAutoRemote() {
  const F = SY.form; if (!F || F.remoteEdited) return;
  const base = ((S.st && S.st.workDir) || '~/work').replace(/\/+$/, '');
  const name = (F.label || F.localPath.split('\\').pop() || '').replace(/[\\/:*?"<>|]/g, '-').trim();
  F.remotePath = name ? base + '/' + name : '';
}
document.addEventListener('input', (e) => {
  const F = SY.form; const k = e.target.dataset && e.target.dataset.f; if (!F || !k || !e.target.closest('#sy-form')) return;
  F[k] = e.target.type === 'checkbox' ? e.target.checked : e.target.value;
  if (k === 'remotePath') F.remoteEdited = Boolean(e.target.value.trim());
  if (k === 'label') F.labelEdited = Boolean(e.target.value.trim());
  if (k === 'localPath' && !F.labelEdited) { F.label = F.localPath.trim().replace(/[\\/]+$/, '').split(/[\\/]/).pop() || ''; const l = $('#sy-form [data-f="label"]'); if (l) l.value = F.label; }
  if ((k === 'label' || k === 'localPath') && !F.remoteEdited) { syAutoRemote(); const r = $('#sy-form [data-f="remotePath"]'); if (r) r.value = F.remotePath; }
  // 路径改了：勾选树按新路径重读（停手 0.6 秒后）
  if ((k === 'localPath' || k === 'remotePath' || k === 'label') && F.pickOn) {
    clearTimeout(SY.treeT);
    SY.treeT = setTimeout(() => { if (SY.form !== F) return; const src = syTreeSrc(); if (!F.tree || src.root !== F.tree.root || src.side !== F.tree.side) { syTreeNew(); syRenderTree(); } }, 600);
  }
  if (k === 'outputs' && F.tree) syRenderTree();
});
document.addEventListener('input', (e) => { if (e.target.id === 'sy-bin-q') { SY.bin.q = e.target.value; renderSyBin(); } });
document.addEventListener('change', (e) => {
  const r = e.target.dataset && e.target.dataset.tr;
  if (r != null && SY.form && SY.form.tree) { syTToggle(SY.form.tree, r); syRenderTree(); }
  if (e.target.dataset && e.target.dataset.f === 'pickOn' && SY.form) { syReadForm(); if (SY.form.pickOn && !SY.form.tree) syTreeNew(); renderSyForm(); }
  if (e.target.id === 'sy-bin-f') { SY.bin.id = e.target.value; loadSyBin(); }
});
