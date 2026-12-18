'use strict';
// ---------------------------------------------------------------- 派单页的线路图（工作流页「派单」那一块；后端 remote/flow-pipe.js）
// 上半「画面」按情况自己换（也能手动切）：
//   总览：没单在跑时——需求入口 → Claude 主控 → 各执行者，哪家在干活，连过去的那条线就流动
//   泳道：有单 / 线路在跑（或刚结束 15 分钟内）——每单一条；一单时放大看各阶段，几单并行就叠起来
// 下半「线路」：需求 → 做 → 审查 → 等你确认 → 提交，一环接一环。第一环「做」就是下面的派单表单；
//   只有这一环时照旧普通派单；接了别的环节就按画好的线路跑一次（/flow/runs start），也能存成流程反复用。
const RT = { steps: store.get('rtSteps', []), scene: store.get('rtScene', 'auto'), runs: [], sel: -1, drag: '', open: '', cardKeys: '', float: store.get('rtFloat', false), fpos: store.get('rtFpos', null) };
const RT_ROLE = { job: '做', review: '审查', confirm: '等你确认', commit: '提交到 git' };
const RT_RECENT = 15 * 60e3;
const rtSave = () => store.set('rtSteps', RT.steps);
const rtEx = () => ((FL.st && FL.st.executors) || []).filter((e) => e.installed);
const rtLetter = (id) => (id === 'auto' ? '⇄' : esc((flExName(id) || '?')[0]));
const rtExState = (e) => (!e.installed ? 'off' : e.running ? 'busy' : e.loggedIn ? 'on' : 'warn');

// 整条线路（发给后端的格式）：第 0 步是表单里的派单
function rtFirst() {
  const exec = flExecOf();
  return { type: 'job', job: { executor: exec, mode: FL.mode, model: $('#fl-model').value, effort: $('#fl-effort').value, account: exec === 'codex' ? $('#fl-acc').value : '', needs_approval: FL.mode === 'write' && $('#fl-appr').checked, verify: FL.mode === 'write' ? $('#fl-verify').value.trim() : '', retries: Number($('#fl-retries').value) } };
}
const rtAll = () => [rtFirst(), ...RT.steps];
function rtFix() {
  // 审查的「退回到」只能指它前面的「做」；删 / 挪过环节后指歪了就改回默认（最近一步）
  const all = rtAll();
  all.forEach((s, i) => { if (s.type === 'review' && s.back != null && (s.back >= i || !all[s.back] || all[s.back].type !== 'job')) s.back = null; });
}
function rtStepName(s) {
  if (s.type === 'job') return `${flExName(s.job.executor)} ${s.job.mode === 'write' ? '做' : '分析'}`;
  if (s.type === 'review') return `${s.executor === 'auto' ? '换一家' : flExName(s.executor)} 审查`;
  return RT_ROLE[s.type];
}
function rtAdd(type, executor) {
  const ex = executor || (rtEx().find((e) => e.id !== flExecOf()) || rtEx()[0] || { id: 'codex' }).id;
  const s = type === 'job' ? { type: 'job', job: { executor: ex, mode: 'write', needs_approval: false }, note: '' }
    : type === 'review' ? { type: 'review', executor: ex, focus: '', back: null }
    : type === 'confirm' ? { type: 'confirm', note: '' } : { type: 'commit' };
  if (RT.steps.length >= 11) { toast('一条线路最多 12 环', 'err'); return; }
  // 提交一般放最后：在它前面插
  const k = RT.steps.length && RT.steps[RT.steps.length - 1].type === 'commit' && type !== 'commit' ? RT.steps.length - 1 : RT.steps.length;
  RT.steps.splice(k, 0, s); RT.sel = k; rtFix(); rtSave(); rtRenderChain();
}
// 点执行者：上一环是「做」就接一个它来审查，否则接一个它来做
function rtAddEx(id) {
  const all = rtAll(); const last = all[all.length - 1];
  rtAdd(last.type === 'job' ? 'review' : 'job', id);
}

// ------------------------------------------------ 线路编辑
function rtNode(i, s, extra = '') {
  const isEx = s.type === 'job' || s.type === 'review';
  const ex = s.type === 'job' ? s.job.executor : s.executor;
  const ic = isEx ? rtLetter(ex) : s.type === 'confirm' ? '✋' : '⎇';
  const sub = i === 0 ? (s.job.mode === 'write' ? '可改文件 · 下面表单' : '只读分析 · 下面表单')
    : s.type === 'job' ? (s.note ? s.note : '接着前面的改动做') : s.type === 'review' ? `不过就退回${s.back == null ? '上一步' : '第 ' + (s.back + 1) + ' 环'}返工` : s.type === 'confirm' ? (s.note || '停下来等你点继续') : '按执行者写的信息提交';
  return `<div class="rt-n${RT.sel === i - 1 && i > 0 ? ' sel' : ''} ${s.type}" data-rt-i="${i}" ${isEx ? 'data-rt-drop="1"' : ''} tabindex="0" role="button" aria-label="第 ${i + 1} 环：${esc(rtStepName(s))}">
    <span class="fl-ic">${ic}</span><div><b>${esc(rtStepName(s))}</b><span>${esc(sub)}</span></div>${extra}</div>`;
}
function rtRenderChain() {
  const box = $('#rt-chain'); if (!box) return;
  const all = rtAll();
  const need = $('#fl-prompt').value.trim();
  const wire = '<i class="rt-w"></i>';
  box.innerHTML = `<div class="rt-row">
    <div class="rt-n need" data-rt-i="-1" tabindex="0" role="button" aria-label="需求"><span class="fl-ic">✎</span><div><b>需求</b><span>${esc(need ? need.slice(0, 40) : '写在下面「任务说明」')}</span></div></div>
    ${all.map((s, i) => wire + rtNode(i, s, i > 0 ? `<button class="rt-x" data-act="rt-rm" data-i="${i - 1}" title="去掉这一环" aria-label="去掉这一环">×</button>` : '')).join('')}
    ${wire}<div class="rt-plus menu-anchor" data-rt-drop="+"><button class="rt-add" data-act="rt-menu" title="接一环（也可以把右边的执行者拖过来）" aria-label="接一环">＋</button>
      <div class="menu rt-menu" id="rt-menu" hidden>${Object.entries(RT_ROLE).map(([k, t]) => `<button data-act="rt-add" data-t="${k}">${t}</button>`).join('')}</div></div>
  </div><svg class="rt-arcs" aria-hidden="true"></svg>`;
  rtRenderPal();
  const multi = RT.steps.length > 0;
  $('#rt-hint').textContent = multi ? `${all.length} 环：派单会按这条线路一环一环走，审查不过自动退回返工（最多 2 轮），最后把改动合进目录` : '只有一环 = 普通派单。点右边的执行者或「＋」接下一环，就成了多环节线路';
  $('#rt-save').hidden = !multi; $('#rt-clear').hidden = !multi;
  const sendBtn = $('#page-flow [data-act="fl-send"]'); if (sendBtn) sendBtn.textContent = multi ? '按线路派单' : '派单';
  rtRenderEd();
  rtArcs();
}
// 右边的执行者：点一下接到末尾，拖到某一环上换人；圆点同总览（绿 = 空闲，黄闪 = 在干活）
function rtRenderPal() {
  const box = $('#rt-pal'); if (!box) return;
  const html = ((FL.st && FL.st.executors) || []).map((e) => {
    const c = rtExState(e);
    return `<div class="rt-pe ${c}" ${e.installed ? `draggable="true" data-rt-ex="${e.id}" data-act="rt-ex" data-x="${e.id}" role="button" tabindex="0" title="点一下接到线路末尾，或拖到某一环上换人"` : 'title="没装"'}><span class="fl-ic">${esc(e.name[0])}</span><b>${esc(e.name)}</b><span>${e.running ? '在干活 ×' + e.running : e.installed ? (e.loggedIn ? '空闲' : '可能没登录') : '没装'}</span><i class="fl-dot ${c}"></i></div>`;
  }).join('');
  if (box.innerHTML !== html) box.innerHTML = html;
}
// 审查环节「不过退回」画成一条从下面绕回去的弧线
function rtArcs() {
  const box = $('#rt-chain'); const svg = box && box.querySelector('.rt-arcs'); if (!svg || !box.offsetParent) return; // 藏着的时候量不出位置，切过来时再画
  const base = box.getBoundingClientRect(); const all = rtAll(); let d = '';
  all.forEach((s, i) => {
    if (s.type !== 'review') return;
    let back = s.back; if (back == null) { for (let k = i - 1; k >= 0; k--) if (all[k].type === 'job') { back = k; break; } }
    const a = box.querySelector(`[data-rt-i="${i}"]`), b = box.querySelector(`[data-rt-i="${back}"]`); if (!a || !b) return;
    const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
    const x1 = ra.left + ra.width / 2 - base.left, x2 = rb.left + rb.width / 2 - base.left, y = Math.max(ra.bottom, rb.bottom) - base.top;
    if (Math.abs(ra.top + ra.bottom - rb.top - rb.bottom) > 16) return; // 不在同一行（换行了）就不画，节点上的小字里写着退回到哪
    d += `<path d="M${x1} ${y} C ${x1} ${y + 26}, ${x2} ${y + 26}, ${x2} ${y + 2}" /><path class="hd" d="M${x2 - 4} ${y + 9} L ${x2} ${y + 2} L ${x2 + 4} ${y + 9}" />`;
  });
  svg.innerHTML = d;
}
function rtRenderEd() {
  const ed = $('#rt-ed'); if (!ed) return;
  const s = RT.steps[RT.sel];
  if (!s) { ed.hidden = true; ed.innerHTML = ''; return; }
  const i = RT.sel + 1, all = rtAll();
  const opt = (v, t, cur) => `<option value="${esc(String(v))}" ${String(cur) === String(v) ? 'selected' : ''}>${esc(t)}</option>`;
  const exSel = (cur) => `<label>谁来<select data-rt="ex">${rtEx().map((e) => opt(e.id, e.name, cur)).join('')}</select></label>`;
  let body = '';
  if (s.type === 'job') body = `${exSel(s.job.executor)}<label>方式<select data-rt="mode">${opt('write', '可改文件', s.job.mode)}${opt('read', '只读分析', s.job.mode)}</select></label><label class="w">这一环要做的（可空：就按需求接着做）<input data-rt="note" value="${esc(s.note || '')}" placeholder="例如：补上单元测试；或：按上一环的结论修掉问题"></label>`;
  if (s.type === 'review') {
    const jobs = all.map((x, k) => (x.type === 'job' && k < i ? k : -1)).filter((k) => k >= 0);
    body = `<label title="自动 = 换一家来审（做的是 Codex 就让 OpenCode 审，反过来也一样），没有别家可用才用同一家">谁来<select data-rt="ex">${opt('auto', '自动（换一家）', s.executor)}${rtEx().map((e) => opt(e.id, e.name, s.executor)).join('')}</select></label><label>不过时退回<select data-rt="back">${opt('', '最近一环「做」', s.back == null ? '' : s.back)}${jobs.map((k) => opt(k, `第 ${k + 1} 环：${rtStepName(all[k])}`, s.back == null ? '' : s.back)).join('')}</select></label><label class="w">审查重点（可空）<input data-rt="focus" value="${esc(s.focus || '')}" placeholder="例如：安全、边界情况、有没有改到不该改的"></label>`;
  }
  if (s.type === 'confirm') body = `<label class="w">停下来时给你看的话（可空）<input data-rt="cnote" value="${esc(s.note || '')}" placeholder="例如：先看一眼改动再继续"></label>`;
  if (s.type === 'commit') body = '<p class="small muted w">把这条线路合进目录的改动，按执行者写的中文提交信息提交（只提交这些文件）。</p>';
  ed.hidden = false;
  ed.innerHTML = `<div class="rt-edh"><b>第 ${i + 1} 环 · ${RT_ROLE[s.type]}</b><span class="grow"></span><button class="btn sm" data-act="rt-mv" data-d="-1" ${RT.sel ? '' : 'disabled'}>往前挪</button><button class="btn sm" data-act="rt-mv" data-d="1" ${RT.sel < RT.steps.length - 1 ? '' : 'disabled'}>往后挪</button><button class="btn sm" data-act="rt-rm" data-i="${RT.sel}">去掉</button><button class="btn sm" data-act="rt-sel" data-i="-1">收起</button></div><div class="fl-form">${body}</div>`;
}
document.addEventListener('input', (e) => {
  const k = e.target.dataset && e.target.dataset.rt; if (!k && e.target.id !== 'fl-prompt') return;
  if (e.target.id === 'fl-prompt') { const n = $('#rt-chain .rt-n.need span:last-child'); if (n) n.textContent = e.target.value.trim().slice(0, 40) || '写在下面「任务说明」'; return; }
  const s = RT.steps[RT.sel]; if (!s) return;
  if (k === 'note') s.note = e.target.value; else if (k === 'focus') s.focus = e.target.value; else if (k === 'cnote') s.note = e.target.value; else return;
  rtSave();
});
document.addEventListener('change', (e) => {
  const k = e.target.dataset && e.target.dataset.rt;
  if (k) {
    const s = RT.steps[RT.sel]; if (!s) return;
    if (k === 'ex') { if (s.type === 'job') s.job.executor = e.target.value; else s.executor = e.target.value; }
    if (k === 'mode') s.job.mode = e.target.value;
    if (k === 'back') s.back = e.target.value === '' ? null : Number(e.target.value);
    rtFix(); rtSave(); rtRenderChain(); return;
  }
  if (['fl-exec', 'fl-cwd'].includes(e.target.id)) rtRenderChain();
});
// 拖执行者：放到某一环上 = 换成它；放到「＋」= 接一环
document.addEventListener('dragstart', (e) => { const p = e.target.closest && e.target.closest('[data-rt-ex]'); if (!p) return; RT.drag = p.dataset.rtEx; e.dataTransfer.setData('text/plain', RT.drag); e.dataTransfer.effectAllowed = 'copy'; });
document.addEventListener('dragend', () => { RT.drag = ''; $$('.rt-over').forEach((x) => x.classList.remove('rt-over')); });
document.addEventListener('dragover', (e) => { const t = RT.drag && e.target.closest && e.target.closest('[data-rt-drop]'); if (!t) return; e.preventDefault(); $$('.rt-over').forEach((x) => x !== t && x.classList.remove('rt-over')); t.classList.add('rt-over'); });
document.addEventListener('drop', (e) => {
  const t = RT.drag && e.target.closest && e.target.closest('[data-rt-drop]'); if (!t) return;
  e.preventDefault(); const id = RT.drag; RT.drag = ''; t.classList.remove('rt-over');
  if (t.dataset.rtDrop === '+') return rtAddEx(id);
  const i = Number(t.dataset.rtI);
  if (i === 0) { $('#fl-exec').value = flExecValue(id, ''); $('#fl-exec').dispatchEvent(new Event('change', { bubbles: true })); return; }
  const s = RT.steps[i - 1]; if (!s) return;
  if (s.type === 'job') s.job.executor = id; else if (s.type === 'review') s.executor = id;
  RT.sel = i - 1; rtSave(); rtRenderChain();
});
document.addEventListener('click', (e) => {
  const n = e.target.closest('#rt-chain .rt-n'); if (!n || e.target.closest('button')) return;
  const i = Number(n.dataset.rtI);
  if (i === -1) { $('#fl-prompt').scrollIntoView({ block: 'center' }); $('#fl-prompt').focus(); return; }
  if (i === 0) { $('#fl-exec').scrollIntoView({ block: 'center' }); $('#fl-exec').focus(); return; }
  RT.sel = RT.sel === i - 1 ? -1 : i - 1; rtRenderChain();
});
document.addEventListener('keydown', (e) => { if ((e.key === 'Enter' || e.key === ' ') && e.target.matches && e.target.matches('#rt-chain .rt-n, #rt-pal .rt-pe')) { e.preventDefault(); e.target.click(); } });
document.addEventListener('mousedown', (e) => { const m = $('#rt-menu'); if (m && !m.hidden && !e.target.closest('.rt-plus')) m.hidden = true; });

// ------------------------------------------------ 画面：总览 / 泳道
function rtLanes() {
  const now = Date.now(), jobs = (FL.st && FL.st.jobs) || [];
  const recent = (t) => t && now - t < RT_RECENT;
  const L = [];
  for (const r of RT.runs) if (['running', 'waiting'].includes(r.status) || recent(r.endedAt)) L.push({ kind: 'run', live: ['running', 'waiting'].includes(r.status), at: r.startedAt, r });
  for (const j of jobs) if (!j.pipe && (FL_LIVE.has(j.status) || j.status === 'awaiting' || recent(j.endedAt))) L.push({ kind: 'job', live: FL_LIVE.has(j.status) || j.status === 'awaiting', at: j.startedAt || j.createdAt || 0, j });
  return L.sort((a, b) => (b.live - a.live) || (b.at - a.at)).slice(0, 6);
}
// 一条泳道的各个点：{ t 标题, s 小字, st done|cur|wait|bad|todo, ic }
function rtJobPts(j) {
  const w = j.mode === 'write';
  const ph = w ? [['排队', 'queued'], ['准备副本', 'preparing'], ['执行', 'running'], ['验收', 'verifying'], ['合并', 'end']] : [['排队', 'queued'], ['执行', 'running'], ['完成', 'end']];
  let cur = ph.findIndex((p) => p[1] === j.status);
  const pts = ph.map(([t]) => ({ t, s: '', st: 'todo' }));
  const end = pts.length - 1;
  if (['applied', 'done', 'check-ok'].includes(j.status)) { pts.forEach((p) => { p.st = 'done'; }); pts[end].t = (FL_ST[j.status] || [j.status])[0]; cur = -1; }
  else if (j.status === 'awaiting') { pts.forEach((p, k) => { p.st = k < end ? 'done' : 'wait'; }); pts[end].t = '等你批准'; cur = -1; }
  else if (!FL_LIVE.has(j.status)) { pts.forEach((p, k) => { p.st = k < end ? 'done' : 'bad'; }); pts[end].t = (FL_ST[j.status] || [j.status])[0]; cur = -1; }
  if (cur >= 0) pts.forEach((p, k) => { p.st = k < cur ? 'done' : k === cur ? 'cur' : 'todo'; });
  if (cur >= 0) pts[cur].s = flDur(j);
  pts.forEach((p, k) => { p.ic = { done: '✓', cur: '●', bad: '✕', wait: '!' }[p.st] || k + 1; });
  return [{ t: flExName(j.executor), s: w ? '可改文件' : '只读', st: 'done', ic: rtLetter(j.executor), ex: 1 }, ...pts];
}
function rtRunPts(r) {
  const jobs = (FL.st && FL.st.jobs) || [];
  const curJob = r.cur && jobs.find((x) => x.id === r.cur);
  const pts = r.steps.map((s, k) => {
    const isEx = s.type === 'job' || s.type === 'review';
    const ex = s.type === 'job' ? (s.job ? s.job.executor : '') : s.executor;
    const t = (r.text && r.text[k] ? r.text[k].replace(/^\d+\.\s*/, '') : RT_ROLE[s.type]);
    let st = k < r.i ? 'done' : k === r.i ? 'cur' : 'todo';
    if (r.status === 'done') st = 'done';
    if (k === r.i && r.status === 'waiting') st = 'wait';
    if (k === r.i && r.status === 'failed') st = 'bad';
    if (k === r.i && r.status === 'stopped') st = 'todo';
    const s2 = k === r.i && curJob && r.status === 'running' ? `${(FL_ST[curJob.status] || [curJob.status])[0]} · ${flDur(curJob)}` : k === r.i && r.status === 'waiting' ? (r.wait && r.wait.kind === 'approve' ? '等你批准改动' : '等你点继续') : '';
    return { t, s: s2, st, ic: isEx && ex ? rtLetter(ex) : s.type === 'confirm' ? '✋' : s.type === 'commit' ? '⎇' : (k + 1), job: r.jobs && r.jobs.filter((x) => x.step === k).map((x) => x.id).pop() };
  });
  pts.push({ t: r.status === 'done' ? '走完了' : r.status === 'failed' ? '没走完' : r.status === 'stopped' ? '已终止' : '合进目录', s: r.status === 'failed' ? (r.why || '').slice(0, 30) : '', st: r.status === 'done' ? 'done' : r.status === 'failed' ? 'bad' : 'todo', ic: '✓' });
  return pts;
}
function rtWho(x) {
  if (!x) return '';
  if (/反重力/.test(x.via || '')) return '反重力派的';
  return x.from === 'claude' ? 'Claude 派的' : x.from === 'schedule' ? '定时' : '';
}
function rtLane(l, big) {
  const pts = l.kind === 'job' ? rtJobPts(l.j) : rtRunPts(l.r);
  const title = l.kind === 'job' ? l.j.title : l.r.name;
  const need = l.kind === 'job' ? l.j.prompt : l.r.prompt;
  let st, cls, acts = '';
  if (l.kind === 'job') {
    const j = l.j; [st, cls] = FL_ST[j.status] || [j.status, ''];
    acts = (j.status === 'awaiting' && j.windowCanApprove !== false ? `<button class="btn sm primary" data-act="nd-approve" data-id="${j.id}">批准</button>` : '') + `<button class="btn sm" data-act="fc-job" data-id="${j.id}">详情</button>`;
  } else {
    const r = l.r; st = { running: '进行中', waiting: '等你', done: '走完了', failed: '没走完', stopped: '已终止' }[r.status] || r.status; cls = { running: 'warn', waiting: 'warn', done: 'ok', failed: 'off', stopped: 'off' }[r.status] || '';
    acts = (r.status === 'waiting' && r.wait && r.wait.kind === 'approve' && r.wait.job ? `<button class="btn sm primary" data-act="nd-approve" data-id="${r.wait.job}">批准改动</button>` : '')
      + (r.status === 'waiting' && !(r.wait && r.wait.kind === 'approve') ? `<button class="btn sm primary" data-act="pp-run-do" data-a="continue" data-id="${r.id}">继续</button>` : '')
      + (['running', 'waiting'].includes(r.status) ? `<button class="btn sm" data-act="pp-run-do" data-a="stop" data-id="${r.id}">终止</button>` : '')
      + (r.loops ? `<span class="badge warn">退回 ${r.loops} 轮</span>` : '');
  }
  const why = l.kind === 'job' ? (l.j.risk || []).join('；') : l.r.wait && l.r.wait.why;
  const wire = (a, b) => `<i class="rt-w ${b.st === 'cur' ? 'flow' : b.st === 'todo' ? 'todo' : b.st === 'bad' ? 'bad' : 'done'}"></i>`;
  const node = (p) => `<div class="rt-p ${p.st}${p.ex ? ' ex' : ''}" title="${esc(p.t + (p.s ? ' · ' + p.s : ''))}" ${p.job ? `data-act="fc-job" data-id="${p.job}" role="button" tabindex="0"` : ''}><span class="fl-ic">${p.ic != null ? p.ic : ''}</span><div><b>${esc(p.t)}</b>${p.s ? `<span>${esc(p.s)}</span>` : ''}</div></div>`;
  const head = { t: '需求', s: (need || '').replace(/\s+/g, ' ').slice(0, big ? 60 : 24), st: 'done', ic: '✎' };
  const all = [head, ...pts];
  return `<div class="rt-lane${big ? ' big' : ''}${l.live ? ' live' : ''}"><div class="rt-lh"><span class="badge ${cls}">${esc(st)}</span><b>${esc(title || '')}</b><span class="small muted">${l.kind === 'run' ? '多环节线路 · ' : ''}${esc(flAgo(l.at))}${rtWho(l.j || l.r) ? ' · ' + esc(rtWho(l.j || l.r)) : ''}</span><span class="grow"></span>${acts}</div>
    ${why ? `<div class="small muted">${esc(why)}</div>` : ''}<div class="rt-track">${all.map((p, k) => (k ? wire(all[k - 1], p) : '') + node(p)).join('')}</div></div>`;
}
function rtRenderScene() {
  const box = $('#rt-scene'); if (!box) return;
  const lanes = rtLanes(), live = lanes.filter((l) => l.live).length;
  const mode = RT.scene === 'auto' ? (lanes.length ? 'lanes' : 'topo') : RT.scene;
  $$('#rt-scene-sw button').forEach((b) => b.classList.toggle('on', b.dataset.v === RT.scene));
  $('#rt-scene-cap').textContent = mode === 'topo' ? (live ? `总览 · ${live} 单在跑` : '总览 · 现在没有单在跑') : !lanes.length ? '泳道 · 最近 15 分钟没有单' : live > 1 ? `泳道 · ${live} 单并行` : live === 1 ? '泳道 · 1 单在跑' : '泳道 · 最近 15 分钟结束的';
  rtLive(lanes);
  if (mode === 'topo') {
    if (!box.querySelector('#fl-map')) box.innerHTML = '<div class="fl-map rt-topo" id="fl-map"></div><svg class="rt-wires" aria-hidden="true"></svg>';
    renderFlowMap();
    return;
  }
  box.innerHTML = lanes.length ? `<div class="rt-lanes">${lanes.map((l) => rtLane(l, lanes.length === 1)).join('')}</div>` : '<p class="muted rt-empty">最近 15 分钟没有派过单。派一单，这里会一格一格亮起来。</p>';
}
// 总览里的连线：需求入口 / 验收交付 → 主控，主控 → 每个执行者；在干活的那几条流动
function rtWires() {
  const box = $('#rt-scene'); const svg = box && box.querySelector('.rt-wires'); const map = box && box.querySelector('#fl-map'); if (!svg || !map || !box.offsetParent) return;
  const base = box.getBoundingClientRect();
  const main = map.querySelector('.fl-node.main'); if (!main) return;
  const rm = main.getBoundingClientRect();
  const P = (r, side) => [side === 'r' ? r.right - base.left : r.left - base.left, r.top + r.height / 2 - base.top];
  const path = ([x1, y1], [x2, y2], cls) => { const c = (x2 - x1) / 2; return `<path class="${cls}" d="M${x1} ${y1} C ${x1 + c} ${y1}, ${x2 - c} ${y2}, ${x2} ${y2}" />`; };
  let d = '';
  map.querySelectorAll('.fl-col:first-child .fl-node').forEach((n, k) => { d += path(P(n.getBoundingClientRect(), 'r'), P(rm, 'l'), k === 1 && n.classList.contains('wait') ? 'wait' : main.classList.contains('busy') ? 'flow' : ''); });
  map.querySelectorAll('.fl-col.ex .fl-node').forEach((n) => { d += path(P(rm, 'r'), P(n.getBoundingClientRect(), 'l'), n.classList.contains('busy') ? 'flow' : n.classList.contains('off') || n.classList.contains('manual') ? 'off' : ''); });
  svg.innerHTML = d;
}
async function rtLoadRuns() {
  try { RT.runs = (await vps('/flow/runs')).list || []; } catch { /* 留着上次的 */ }
  rtRenderScene();
}
function rtRender() { rtRenderScene(); rtRenderChain(); }
addEventListener('resize', () => { if (S.page === 'flow') { rtWires(); rtArcs(); } });

Object.assign(ACTS, {
  'rt-scene': (b) => { RT.scene = b.dataset.v; store.set('rtScene', RT.scene); rtRenderScene(); },
  'rt-menu': () => { const m = $('#rt-menu'); m.hidden = !m.hidden; },
  'rt-add': (b) => { $('#rt-menu').hidden = true; rtAdd(b.dataset.t); },
  'rt-ex': (b) => rtAddEx(b.dataset.x),
  'rt-rm': (b) => { RT.steps.splice(Number(b.dataset.i), 1); RT.sel = -1; rtFix(); rtSave(); rtRenderChain(); },
  'rt-sel': (b) => { RT.sel = Number(b.dataset.i); rtRenderChain(); },
  'rt-mv': (b) => { const i = RT.sel, j = i + Number(b.dataset.d), L = RT.steps; if (j < 0 || j >= L.length) return; [L[i], L[j]] = [L[j], L[i]]; RT.sel = j; rtFix(); rtSave(); rtRenderChain(); },
  'rt-clear': () => { RT.steps = []; RT.sel = -1; rtSave(); rtRenderChain(); },
  'rt-save': async () => {
    const v = await ask('把这条线路存成流程', { text: '存好后在「自动化」里能反复跑、挂定时任务；主控 Claude 也能按名字跑（每次给需求）。', fields: [{ name: 'name', label: '流程名字', required: true, placeholder: '例如：OpenCode 做 → Codex 审查' }], ok: '保存' });
    if (!v || !v.name) return;
    rtFix();
    try {
      const p = await vps('/flow/pipes', { method: 'POST', body: { action: 'save', name: v.name, cwd: $('#fl-cwd').value.trim(), maxLoops: 2, steps: rtAll() } });
      toast(`已存成流程「${p.name}」`, 'ok'); if (typeof loadPipes === 'function') loadPipes();
    } catch (e) { toast(friendlyErr(e), 'err'); }
  },
});
// 派单按钮：只有一环照旧；多环走线路
const rtSendOne = ACTS['fl-send'];
ACTS['fl-send'] = async (b) => {
  if (!RT.steps.length) return rtSendOne(b);
  const prompt = $('#fl-prompt').value.trim(), cwd = $('#fl-cwd').value.trim();
  if (!prompt) { toast('先写任务说明（这次的需求）', 'err'); return; }
  if (!cwd) { toast('先填目录', 'err'); return; }
  rtFix();
  let steps = rtAll();
  const locks = globalThis.flowMemory?.pickLocks($('#fl-locks'), { cwd });
  if (locks?.fields.lock) Object.assign(steps[0].job, locks.fields);
  // 和派单按钮一样：有写单没带验收、这个目录也没存过就问一次；选了命令就填进这些写单（拷一份改，不动线路本身）
  const saved = (FL.st && FL.st.verify && FL.st.verify[cwd]) || '';
  const bare = (s) => s.type === 'job' && s.job && s.job.mode === 'write' && !String(s.job.verify ?? saved).trim();
  if (steps.some(bare) && FL.st?.verifyFirst !== false) {
    const cmd = await flAskVerify(cwd, false, '这条线路');
    if (cmd === null) return;
    if (cmd) steps = steps.map((s) => bare(s) ? { ...s, job: { ...s.job, verify: cmd } } : s);
  }
  try {
    if (locks && (!locks.same() || cwd !== $('#fl-cwd').value.trim())) return toast('请核对线路目录和测试锁后再派单。', 'err');
    b.disabled = true;
    const r = await vps('/flow/runs', { method: 'POST', body: { action: 'start', name: steps.filter((s) => s.type !== 'commit' && s.type !== 'confirm').map(rtStepName).join(' → ').slice(0, 40), cwd, prompt, ...flFormSource(), maxLoops: 2, steps } });
    locks?.sent();
    toast(`已按线路派出：${r.name}`, 'ok');
    store.set('flCwd', cwd);
    await Promise.all([loadFlow(), rtLoadRuns()]);
  } catch (e) { toast(friendlyErr(e), 'err'); } finally { b.disabled = false; }
};

// ---------------------------------------------------------------- 对话里看进展：输入框上的托盘、对话里的实时线路卡、可拖动小窗
const rtKey = (l) => l.kind + ':' + (l.kind === 'job' ? l.j.id : l.r.id);
function rtLaneOf(key) {
  const [k, id] = key.split(':');
  if (k === 'run') { const r = RT.runs.find((x) => x.id === id); return r && { kind: 'run', live: ['running', 'waiting'].includes(r.status), at: r.startedAt, r }; }
  const j = ((FL.st && FL.st.jobs) || []).find((x) => x.id === id);
  return j && { kind: 'job', live: FL_LIVE.has(j.status) || j.status === 'awaiting', at: j.startedAt || j.createdAt || 0, j };
}
const rtPtsOf = (l) => (l.kind === 'job' ? rtJobPts(l.j) : rtRunPts(l.r));
// 现在走到哪一步（没在跑就写结果）
function rtNowText(l) {
  const p = rtPtsOf(l), c = p.find((x) => x.st === 'wait') || p.find((x) => x.st === 'cur') || p.find((x) => x.st === 'bad');
  if (c) return c.t + (c.st === 'wait' ? ' · 等你' : '');
  return l.kind === 'job' ? (FL_ST[l.j.status] || [l.j.status])[0] : ({ done: '走完了', failed: '没走完', stopped: '已终止' }[l.r.status] || '');
}
function rtChip(l) {
  const k = rtKey(l), t = l.kind === 'job' ? l.j.title || flExName(l.j.executor) : l.r.name;
  const dots = rtPtsOf(l).map((p) => `<i class="rt-d ${p.st}"></i>`).join('');
  return `<button class="rt-chip${l.live ? ' live' : ''}${RT.open === k ? ' on' : ''}" data-act="rt-chip" data-k="${k}" aria-expanded="${RT.open === k}" title="${esc(t)}${rtWho(l.j || l.r) ? '（' + esc(rtWho(l.j || l.r)) + '）' : ''}：点开看整条线路"><span class="rt-ds">${dots}</span><b>${esc(t)}</b><span>${esc(rtNowText(l))}</span></button>`;
}
// 托盘：没单不出现；有单在跑（或 15 分钟内刚结束）就在输入框上方一单一个胶囊，点开向上展开整条泳道
function rtTray(lanes) {
  const el = $('#rt-tray'); if (!el) return;
  if (!lanes.length) { el.hidden = true; el.innerHTML = ''; RT.open = ''; return; }
  const open = RT.open && lanes.find((l) => rtKey(l) === RT.open);
  if (!open) RT.open = '';
  const live = lanes.filter((l) => l.live).length;
  el.hidden = false;
  el.innerHTML = (open ? `<div class="rt-tpop">${rtLane(open, false)}</div>` : '')
    + `<div class="rt-chips"><span class="rt-tl">${live ? live + ' 单在跑' : '刚结束'}</span>${lanes.map(rtChip).join('')}<span class="grow"></span><button class="btn sm ghost" data-act="rt-float" title="弹成可以拖动的小窗：切到派单、进展也一直看得到">${RT.float ? '收回小窗' : '弹出'}</button></div>`;
}
// 小窗：所有在跑 / 刚结束的单，各一条泳道；拖标题挪位置，右下角拖大小
function rtFloat(lanes) {
  const el = $('#rt-float'); if (!el) return;
  if (!RT.float) { el.hidden = true; return; }
  const body = el.querySelector('.rt-fb'), top = body ? body.scrollTop : 0, live = lanes.filter((l) => l.live).length;
  el.hidden = false;
  el.innerHTML = `<div class="rt-fh" data-rt-drag><b>进展</b><span class="small muted">${live ? live + ' 单在跑' : lanes.length ? '最近结束的' : '没有单在跑'}</span><span class="grow"></span><button class="fw-tg" data-act="rt-float" title="收回（输入框上方的托盘还在）" aria-label="收回小窗">×</button></div>`
    + `<div class="rt-fb">${lanes.length ? lanes.map((l) => rtLane(l, false)).join('') : '<p class="muted small rt-fe">派出去的单会在这里一格一格亮起来。</p>'}</div>`;
  el.querySelector('.rt-fb').scrollTop = top;
  rtFloatIn();
}
function rtFloatIn() {
  const el = $('#rt-float'); if (!el || el.hidden || !RT.fpos) return;
  const r = el.getBoundingClientRect(), tb = document.documentElement.classList.contains('has-tbar') ? parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--tbh')) || 34 : 0;
  const x = Math.max(0, Math.min(innerWidth - Math.min(r.width, innerWidth), RT.fpos[0])), y = Math.max(tb, Math.min(innerHeight - 40, RT.fpos[1]));
  Object.assign(el.style, { left: x + 'px', top: y + 'px', right: 'auto', bottom: 'auto' });
}
// 这个对话里派出去的单（后端记了 chat）：插进对话流，按派出时间排
function rtChatCards(chat) {
  if (!chat) return [];
  const out = [];
  for (const r of RT.runs) if (r.chat === chat) out.push({ t: r.startedAt, role: 'card', key: 'run:' + r.id });
  for (const j of (FL.st && FL.st.jobs) || []) if (j.chat === chat && !j.pipe) out.push({ t: j.createdAt, role: 'card', key: 'job:' + j.id });
  return out;
}
function rtCardHtml(key) { const l = rtLaneOf(key); return l ? rtLane(l, false) : '<p class="small muted">这一单的记录已经清掉了</p>'; }
// 每次刷新进展：托盘、小窗、对话里的卡一起跟着变（有新卡才整段重画对话）
function rtLive(lanes) {
  rtTray(lanes); rtFloat(lanes);
  if (typeof FC === 'undefined') return;
  if (rtChatCards(FC.id).map((c) => c.key).join() !== RT.cardKeys) { fcRender(); return; }
  $$('[data-rt-card]').forEach((el) => { const h = rtCardHtml(el.dataset.rtCard); if (el._rtH !== h) { el.innerHTML = h; el._rtH = h; } });
}
Object.assign(ACTS, {
  'rt-chip': (b) => { RT.open = RT.open === b.dataset.k ? '' : b.dataset.k; rtTray(rtLanes()); },
  'rt-float': () => { RT.float = !RT.float; store.set('rtFloat', RT.float); const L = rtLanes(); rtFloat(L); rtTray(L); },
});
// 点托盘外面就收起展开的那条（按点下去那一刻的位置判断：点胶囊会重画托盘，target 已经不在页面上了）
document.addEventListener('click', (e) => { if (RT.open && !e.composedPath().some((n) => n.id === 'rt-tray')) { RT.open = ''; rtTray(rtLanes()); } });
addEventListener('resize', rtFloatIn);
(() => {
  const el = $('#rt-float'); if (!el) return;
  el.addEventListener('pointerdown', (e) => {
    const h = e.target.closest('[data-rt-drag]'); if (!h || e.target.closest('button')) return;
    e.preventDefault(); h.setPointerCapture(e.pointerId);
    const r = el.getBoundingClientRect(), dx = e.clientX - r.left, dy = e.clientY - r.top;
    const mv = (ev) => { RT.fpos = [ev.clientX - dx, ev.clientY - dy]; rtFloatIn(); };
    const up = () => { h.removeEventListener('pointermove', mv); store.set('rtFpos', RT.fpos); };
    h.addEventListener('pointermove', mv); h.addEventListener('pointerup', up, { once: true }); h.addEventListener('pointercancel', up, { once: true });
  });
})();
