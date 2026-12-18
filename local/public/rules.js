// 打回规则：同一个仓库里反复被打回的问题，主控归纳成一条规矩（踩坑提醒 / 仓库红线 / 补测试），你在这里逐条点头才生效；
// 生效后看同样的错还犯不犯。数据：GET /flow/rules（remote/flow-rules.js），同意 / 不要 / 停用走 POST /flow/rules（只认窗口）。
// 整块重画时保住：你在下拉里选的执行者（RL.pick）、展开的「依据」（RL.open）。
const RL = { data: null, err: '', busy: new Set(), pick: new Map(), open: new Set() };
const RL_FORM = {
  lesson: ['提醒执行者', '以后往这个仓库派改文件的单，自动附上这句提醒（常驻，不会过期）'],
  redline: ['仓库红线', '写进仓库的 .vpsc/redlines.json，派单碰到关键词时提醒并加跑验收'],
  test: ['补一个测试', '加一个测试钉住：现在能过，以后再犯就不过'],
  practice: ['好做法', '你点过「记住这个做法」的单归纳出来的：以后往这个仓库派改文件的单，自动附上（常驻，不会过期）'],
};
const rlPinned = (form) => form === 'lesson' || form === 'practice';
const RL_STATE = { landing: ['等合进去', 'warn'], active: ['在用', 'ok'], failed: ['没改成', 'off'], retired: ['已停用', ''] };
// 本机项目是绝对路径（VPS 上 /…，本机执行时也可能是 C:\…），执行机上的项目是「节点名:项目」
const rlLocal = (r) => /^(\/|[A-Za-z]:[\\/])/.test(String(r || ''));
const rlRepo = (r) => rlLocal(r) ? agHome(r) : String(r || '').replace(/^node:([^/]+)\//, '$1:').replace(':', ' · ');
const rlDays = (d) => d < 1 ? '不到 1 天' : Math.floor(d) + ' 天';
// 主控在工作流页对话里起草时带的是对话 id（c + uuid），换成对话标题
const rlAuthor = (a) => { const c = /^c[0-9a-f-]{8,}$/i.test(a || '') && typeof FC !== 'undefined' && (FC.list || []).find((x) => x.id === a); return c ? '主控（' + c.title + '）' : /^c[0-9a-f-]{8,}$/i.test(a || '') ? '主控' : a || '主控'; };
// 能派的执行者：和后端一样只算装了、登录了、没失效的；执行机上的项目用那台执行机报上来的执行者
function rlExes(repo) {
  const r = String(repo || '');
  if (!rlLocal(r)) {
    if (!FL.nodes) return null;
    const node = r.startsWith('node:') ? r.slice(5).split('/')[0] : r.split(':')[0];
    const n = FL.nodes.find((x) => x.name === node);
    return n ? n.executors.map((e) => ({ id: e.id, name: flExName(e.id) })) : []; // 执行机已移除：别一直「读取中」
  }
  if (!FL.st) return null;
  return (FL.st.executors || []).filter((e) => e.installed && e.loggedIn && !e.authBad);
}
function rlPick(id, repo, last) {
  const L = rlExes(repo);
  if (!L) return { html: '<span class="small muted">执行者读取中…</span>', ready: false };
  if (!L.length) return { html: '<span class="small rl-bad">没有能用的执行者</span>', ready: false };
  const want = RL.pick.get(id) || last || 'codex', cur = L.some((e) => e.id === want) ? want : L[0].id;
  return { ready: true, html: `<label class="rl-exe small">谁来改：<select data-rl-exe="${esc(id)}">${L.map((e) => `<option value="${esc(e.id)}"${e.id === cur ? ' selected' : ''}>${esc(e.name)}</option>`).join('')}</select></label>` };
}

let rlQuery = 0;
function rlCauseSearch(repo) {
  const form = $('#rl-causes');
  if (!form?.elements?.category) return;
  form.hidden = !flPhoneCan('GET', '/flow/rootcause');
  if (form.hidden) return;
  if (!form.onsubmit) for (const [key, label] of Object.entries(jvCauseNames)) form.elements.category.add(new Option(label, key));
  form.onsubmit = async e => {
    e?.preventDefault();
    const box = $('#rl-cause-results'), button = form.querySelector('button');
    if (e && button.disabled) return;
    const query = ++rlQuery;
    button.disabled = true;
    box.textContent = '正在查询…';
    try {
      const { list } = await vps('/flow/rootcause?' + new URLSearchParams(new FormData(form)));
      if (query !== rlQuery) return;
      box.innerHTML = jvRootCauses(list, esc, false) || '<p class="muted">没有找到匹配的记录。</p>';
    } catch (err) { if (query === rlQuery) box.textContent = friendlyErr(err); }
    finally { if (query === rlQuery) button.disabled = false; }
  };
  if (repo) {
    if (form.elements.repo.value !== repo) form.reset();
    form.elements.repo.value = repo;
    return form.onsubmit();
  }
}
async function rlExecutors() {
  // 从「去过目」直接进来时执行者列表、执行机列表可能还没读到：先读一份，免得下拉只剩默认的 Codex、执行机上的项目一直「读取中」
  const [st, nodes] = await Promise.all([
    FL.st ? null : vps('/flow/status').catch(() => null), // 读不到就显示「读取中」，同意先不让点
    FL.nodes ? null : vps('/flow/nodes').then((d) => d && d.list).catch(() => null),
  ]);
  if (!FL.st && st) FL.st = st;
  if (!FL.nodes && Array.isArray(nodes)) FL.nodes = nodes;
}
async function rulesPage() {
  if (globalThis.flowMemory) return globalThis.flowMemory.page();
  const box = $('#rl-body'); if (!box) return;
  rlCauseSearch();
  await rlExecutors();
  try { RL.data = await vps('/flow/rules'); RL.err = ''; } catch (e) { RL.err = friendlyErr(e); }
  rlRender();
}
function rlRender() {
  const box = $('#rl-body'); if (!box) return;
  if (RL.err) { box.innerHTML = `<p class="notice warn">读不到规则：${esc(RL.err)} <button class="btn sm" data-act="rl-retry">重新读取</button></p>`; return; }
  if (!RL.data) { box.innerHTML = '<p class="muted">读取中…</p>'; return; }
  const drafts = RL.data.drafts || [], rules = RL.data.rules || [];
  const pending = drafts.filter((d) => d.status === 'pending');
  const ruled = new Set(rules.map((r) => r.id));
  const live = rules.filter((r) => r.status === 'active');
  const landing = rules.filter((r) => r.status === 'landing' || r.status === 'failed');
  const old = [...rules.filter((r) => r.status === 'retired'), ...drafts.filter((d) => ['declined', 'withdrawn'].includes(d.status) || (d.status === 'approved' && !ruled.has(d.id)))];
  const total = RL.data.repos?.reduce((sum, r) => sum + r.pending, 0) ?? pending.length;
  const n = $('#ag-rules-n'); if (n) { n.textContent = total || ''; n.hidden = !total; }
  box.innerHTML = `
    <div class="card"><h3>等你过目 <span class="badge ${pending.length ? 'wait' : ''}">${pending.length}</span></h3>
      ${pending.length ? pending.map(rlDraft).join('') : '<p class="muted">没有待过目的规则。同一个仓库被打回两次以上，或者你在任务详情点了「记住这个做法」，主控会把它归纳成一条规矩放到这里。</p>'}</div>
    ${landing.length ? `<div class="card"><h3>等合进去 / 没改成 <span class="small muted">红线和测试要派单改仓库，改动合进去才算生效</span></h3>${landing.map(rlRule).join('')}</div>` : ''}
    <div class="card"><h3>在用的规则 <span class="small muted">生效后同样的错又出现就记一次「又犯」</span></h3>
      ${live.length ? live.map(rlRule).join('') : '<p class="muted">还没有在用的规则。</p>'}</div>
    ${old.length ? `<details class="card rl-old" data-rl-open="old"${RL.open.has('old') ? ' open' : ''}><summary><b>已停用 / 没要的</b> <span class="muted small">${old.length} 条</span></summary>${old.map(rlOld).join('')}</details>` : ''}`;
}
function rlEvidence(list) {
  return `<ul class="rl-ev">${(list || []).map((e) => `<li><span class="badge">${esc(e.sourceName || e.kind)}</span> ${esc(e.type === 'praise' ? [e.title, e.note].filter(Boolean).join('：') : e.reason)}
    <span class="small muted">· ${e.job ? `<button class="link mono" data-act="fw-job" data-id="${esc(e.job)}">${esc(String(e.job).slice(-6))}</button> · ` : ''}${flAgo(e.t)}</span>${e.external ? ' <span class="badge warn" title="这条打回理由来自外部文字（比如 issue），可能夹带别人写的指令">外部来源</span>' : ''}</li>`).join('')}</ul>`;
}
function rlDraft(d) {
  const [form, formWhy] = RL_FORM[d.form] || [d.form, ''];
  const busy = RL.busy.has(d.id);
  const pick = rlPinned(d.form) ? { html: '', ready: true } : rlPick(d.id, d.repo);
  return `<article class="rl-item" data-id="${esc(d.id)}">
    <div class="rl-h"><span class="badge pro" title="${esc(formWhy)}">${esc(form)}</span><b>${esc(d.title)}</b><span class="small muted">${esc(rlRepo(d.repo))} · ${flAgo(d.t)} · ${d.imported ? '导入的草稿' : esc(rlAuthor(d.author)) + '起草'}</span></div>
    ${d.imported ? `<p class="notice warn small">请核对导入内容和命令，确认可以信任后再同意。${d.external ? '按外部来源处理，没有沙箱的执行机不能使用这条规矩。' : ''}</p>` : d.external ? '<p class="notice warn small">依据里有外部来源的打回理由，规矩是照着它归纳的：看仔细再同意。</p>' : ''}
    <p class="rl-text">${esc(d.text)}</p>
    <p class="small"><span class="muted">为什么这么归纳：</span>${esc(d.why)}</p>
    ${d.form === 'practice' ? '' : `<p class="small"><span class="muted">以后出现这些词就算又犯了：</span>${(d.keywords || []).map((k) => `<code>${esc(k)}</code>`).join(' ')}</p>`}
    ${d.verify ? `<p class="small"><span class="muted">红线附带的验收命令：</span><code>${esc(d.verify)}</code></p>` : ''}
    ${d.imported ? '' : `<details class="rl-why" data-rl-open="${esc(d.id)}"${RL.open.has(d.id) ? ' open' : ''}><summary>依据：${(d.evidence || d.events || []).length} 次${d.form === 'practice' ? '认可' : '打回'}</summary>${rlEvidence(d.evidence)}</details>`}
    <div class="rl-btns">${pick.html}<span class="small muted">${rlPinned(d.form) ? '同意后马上生效。' : '同意后派一张改文件的单，改动还要你再批准一次，合进去才算生效。'}</span>
      <button class="btn sm primary" data-act="rl-do" data-a="approve" data-id="${esc(d.id)}"${busy || !pick.ready ? ' disabled' : ''}>同意</button>
      <button class="btn sm" data-act="rl-do" data-a="decline" data-id="${esc(d.id)}"${busy ? ' disabled' : ''}>不要</button></div>
  </article>`;
}
function rlRule(r) {
  const [form] = RL_FORM[r.form] || [r.form];
  const [st, cls] = RL_STATE[r.status] || [r.status, ''];
  const s = r.stats || {}, busy = RL.busy.has(r.id);
  // 生效前只留 90 天的记录：超过 90 天就明说按 90 天比，免得「同样天数」名不副实
  const stat = r.status === 'active'
    ? `<span class="${s.after >= 2 ? 'rl-bad' : s.after ? 'rl-warn' : 'rl-good'}">生效 ${rlDays(s.days || 0)} · 之后又犯 ${s.after || 0} 次</span><span class="muted"> · ${(s.days || 0) > 90 ? '生效前 90 天里' : '生效前同样天数里'} ${s.before || 0} 次</span>`
    : r.status === 'landing' ? `<span class="muted">派了单 </span>${r.job ? `<button class="link mono" data-act="fw-job" data-id="${esc(r.job)}">${esc(String(r.job).slice(-6))}</button>` : ''}<span class="muted">，等改动合进去</span>`
    : `<span class="rl-bad">${esc(r.error || '派的单没合进去')}</span>`;
  const pick = r.status === 'failed' ? rlPick(r.id, r.repo, r.executor) : { html: '', ready: true };
  const btn = r.status === 'active' ? `<button class="btn sm" data-act="rl-do" data-a="retire" data-id="${esc(r.id)}" data-fp="${esc(r.fp || '')}"${busy ? ' disabled' : ''}>停用</button>`
    : r.status === 'failed' ? `<button class="btn sm primary" data-act="rl-do" data-a="approve" data-id="${esc(r.id)}"${busy || !pick.ready ? ' disabled' : ''}>再派一次</button>` : '';
  return `<article class="rl-item" data-id="${esc(r.id)}">
    <div class="rl-h"><span class="badge ${cls}">${esc(st)}</span><span class="badge pro">${esc(form)}</span><b>${esc(r.title)}</b><span class="small muted">${esc(rlRepo(r.repo))}</span></div>
    <p class="rl-text">${esc(r.text)}</p>
    <div class="rl-btns"><span class="small">${stat}</span>${pick.html}${btn}</div>
  </article>`;
}
function rlOld(x) {
  const why = x.status === 'retired' ? '已停用' + (x.retiredAt ? ' · ' + flAgo(x.retiredAt) : '') : x.status === 'declined' ? '没要' + (x.note ? '：' + x.note : '') : x.status === 'withdrawn' ? '主控撤回了' : '已同意';
  return `<div class="rl-oldi"><b>${esc(x.title)}</b> <span class="small muted">${esc(rlRepo(x.repo))} · ${esc(why)}</span><p class="rl-text">${esc(x.text)}</p></div>`;
}
document.addEventListener('change', (e) => { const s = e.target.closest && e.target.closest('[data-rl-exe]'); if (s) RL.pick.set(s.dataset.rlExe, s.value); });
document.addEventListener('toggle', (e) => { const d = e.target; if (d.dataset && d.dataset.rlOpen) d.open ? RL.open.add(d.dataset.rlOpen) : RL.open.delete(d.dataset.rlOpen); }, true);

Object.assign(ACTS, {
  'rl-go': () => { if (globalThis.flowMemory) return globalThis.flowMemory.open(); go('flow'); agView('rules'); },
  'rl-retry': () => rulesPage(),
  'rl-do': async (b) => {
    const id = b.dataset.id, a = b.dataset.a, body = { action: 'rule-' + a, id, ...(b.dataset.fp && { fp: b.dataset.fp }) }; // fp：规则指纹，改过就 409（2e ② M4）
    if (RL.busy.has(id)) return;
    if (a === 'decline') {
      const v = await ask('不要这条规则？', { text: '引用的那几次打回不会再拿来起草。可以写一句为什么，主控以后起草时参考。', fields: [{ name: 'note', label: '为什么不要（可空）' }], ok: '不要' });
      if (!v) return; body.note = v.note;
    }
    if (a === 'retire' && !await ask('停用这条规则？', { text: '提醒执行者的那句会从踩坑清单里删掉；红线 / 测试已经进了仓库的不动，只是不再统计复发。', ok: '停用' })) return;
    if (a === 'approve') { const sel = document.querySelector(`[data-rl-exe="${CSS.escape(id)}"]`); if (sel) body.executor = sel.value; }
    RL.busy.add(id); rlRender();
    try {
      const r = await vps('/flow/rules', { method: 'POST', body });
      toast(a === 'approve' ? (r && r.status === 'landing' ? '已同意，派了单去改，合进去才生效' : '已同意，马上生效') : a === 'decline' ? '已记下，不要这条' : '已停用', 'ok');
      RL.pick.delete(id);
    } catch (e) { toast(friendlyErr(e), 'err'); }
    RL.busy.delete(id);
    await rulesPage();
    fwLoad();
  },
});
