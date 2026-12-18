'use strict';
// Ctrl+K 快速跳转：页面、终端标签、最近的任务、模板、定时任务、常用动作，打字筛选，↑↓ 选，Enter 去。
// 焦点在终端 / 桌面的 iframe 里时按键进不来（那是远程那边的快捷键），点一下控制台别处再按。
const PAL = { open: false, items: [], view: [], i: 0, jobs: [], tpls: [], scheds: [], at: 0 };

function palPages() {
  const out = [], seen = new Set();
  const add = (page, label, hint) => { if (seen.has(page) || !$('#page-' + page)) return; seen.add(page); out.push({ kind: '页面', label, hint, run: () => go(page) }); };
  for (const b of $$('nav [data-page]')) {
    const sub = Object.values(SUBS).find(([tabs]) => tabs.some(([p]) => p === b.dataset.page));
    if (sub) for (const [p, l] of sub[0]) add(p, l, b.textContent.trim());
    else add(b.dataset.page, b.textContent.trim(), b.title && b.title !== b.textContent.trim() ? b.title : '');
  }
  for (const [p, l] of [...SERVER_TABS, ...AI_TABS]) add(p, l, '');
  return out;
}
function palActions() {
  const A = (label, hint, run) => ({ kind: '动作', label, hint, run });
  const flowThen = (fn) => () => { go('flow'); setTimeout(fn, 200); };
  const scrollTo = (sel) => flowThen(() => { const el = $(sel); if (el) el.scrollIntoView({ block: 'center' }); });
  return [
    S.features?.term && A('新开终端', '终端', () => ACTS['new-shell']()),
    S.features?.term && A('和主控 Claude 新开对话', 'AI 工作流', flowThen(() => ACTS['fc-new']())),
    A('派单给执行者', 'AI 工作流 · 填任务说明', flowThen(() => { const el = $('#fl-prompt'); if (el) { el.scrollIntoView({ block: 'center' }); el.focus(); } })),
    A('需要你处理', 'AI 工作流', scrollTo('#fl-needs')),
    A('定时任务', 'AI 工作流', scrollTo('#fl-sch')),
    A('流程', 'AI 工作流', scrollTo('#pp-card')),
    !globalThis.LoopPhone && A('工程记忆', 'AI 工作流 · 打回规则、教训、验收、红线与根因', () => ACTS['rl-go']()),
    A('操作记录', 'AI 工作流 · 谁批准了什么', scrollTo('#fl-aud')),
    A('每周用量', 'AI 工作流', scrollTo('#fl-use')),
    S.features?.term && A('进入工作台', 'CloudCLI', () => go('wb')),
  ].filter(Boolean);
}
function palTerms() {
  return (S.terms || []).map((t) => ({ kind: '终端', label: t.name, hint: [t.slot && 'Claude ' + t.slot, t.dir].filter(Boolean).join(' · '), run: () => openTerm(t) }));
}
function palFlow() {
  const BJ = (FL_ST || {});
  return [
    ...PAL.jobs.map((j) => ({ kind: '任务', label: j.title, hint: [(BJ[j.status] || [j.status])[0], j.executor, flAgo(j.upd || j.createdAt)].filter(Boolean).join(' · '),
      run: () => flOpenJob(j.id) })),
    ...PAL.tpls.map((t) => ({ kind: '模板', label: t.name, hint: t.job.executor + ' · ' + (t.job.mode === 'write' ? '可改文件' : '只读'), run: () => { go('flow'); setTimeout(() => { const s = $('#fl-tpl'); if (s) { s.value = t.id; s.dispatchEvent(new Event('change', { bubbles: true })); s.scrollIntoView({ block: 'center' }); } }, 300); } })),
    ...PAL.scheds.map((s) => ({ kind: '定时', label: s.title, hint: s.whenText + (s.on ? '' : ' · 停用'), run: () => { go('flow'); setTimeout(() => { const el = $('#fl-sch'); if (el) el.scrollIntoView({ block: 'center' }); }, 300); } })),
  ];
}
// 工作流的东西要从 VPS 取：打开时取一次（30 秒内不重复取），取到了再刷新列表
async function palLoadFlow() {
  if (!S.ready || Date.now() - PAL.at < 30e3) return;
  PAL.at = Date.now();
  const [st, tp, sc] = await Promise.all([vps('/flow/status').catch(() => null), vps('/flow/templates').catch(() => null), vps('/flow/schedules').catch(() => null)]);
  if (st) PAL.jobs = st.jobs.slice(0, 30);
  if (tp) PAL.tpls = tp.list;
  if (sc) PAL.scheds = sc.list;
  if (PAL.open) { PAL.items = palAll(); palFilter(); }
}
const palAll = () => [...palActions(), ...palPages(), ...palTerms(), ...palFlow()];

function palFilter() {
  const q = $('#pal-q').value.trim().toLowerCase();
  const words = q.split(/\s+/).filter(Boolean);
  PAL.view = (words.length ? PAL.items.filter((it) => { const s = (it.kind + ' ' + it.label + ' ' + (it.hint || '')).toLowerCase(); return words.every((w) => s.includes(w)); })
    : PAL.items.filter((it) => it.kind !== '任务' && it.kind !== '模板' && it.kind !== '定时').concat(PAL.items.filter((it) => it.kind === '任务').slice(0, 5)))
    .sort((a, b) => (words.length ? Number(!a.label.toLowerCase().startsWith(words[0])) - Number(!b.label.toLowerCase().startsWith(words[0])) : 0))
    .slice(0, 60);
  PAL.i = Math.min(PAL.i, Math.max(0, PAL.view.length - 1));
  palRender();
}
function palRender() {
  $('#pal-list').innerHTML = PAL.view.length ? PAL.view.map((it, i) => `<li role="option" class="${i === PAL.i ? 'on' : ''}" data-i="${i}" aria-selected="${i === PAL.i}"><span class="pal-k">${esc(it.kind)}</span><span class="pal-l">${esc(it.label)}</span><span class="pal-h">${esc(it.hint || '')}</span></li>`).join('')
    : `<li class="pal-empty">没有匹配的。试试页面名、${S.features?.term ? '终端名、' : ''}任务标题</li>`;
  const on = $('#pal-list li.on'); if (on) on.scrollIntoView({ block: 'nearest' });
}
function palOpen() {
  if (!$('#pal')) {
    const d = document.createElement('div');
    d.id = 'pal'; d.hidden = true;
    d.innerHTML = `<div class="pal-box" role="dialog" aria-label="快速跳转"><input id="pal-q" placeholder="跳到哪？页面、${S.features?.term ? '终端、' : ''}任务、模板、定时任务、动作…（↑↓ 选，Enter 去，Esc 关）" autocomplete="off" spellcheck="false"><ul id="pal-list" role="listbox"></ul></div>`;
    document.body.append(d);
    d.addEventListener('mousedown', (e) => { if (e.target === d) palClose(); });
    d.addEventListener('click', (e) => { const li = e.target.closest('li[data-i]'); if (li) palGo(Number(li.dataset.i)); });
    $('#pal-q').addEventListener('input', () => { PAL.i = 0; palFilter(); });
  }
  PAL.open = true; PAL.i = 0;
  $('#pal').hidden = false; $('#pal-q').value = '';
  PAL.items = palAll(); palFilter();
  $('#pal-q').focus();
  palLoadFlow();
}
function palClose() { PAL.open = false; const p = $('#pal'); if (p) p.hidden = true; }
function palGo(i) {
  const it = PAL.view[i]; if (!it) return;
  palClose();
  try { const r = it.run(); if (r && r.catch) r.catch((e) => toast(friendlyErr(e), 'err')); } catch (e) { toast(friendlyErr(e), 'err'); }
}
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (e.key === 'k' || e.key === 'K')) {
    if ($('#dlg') && $('#dlg').open) return;
    e.preventDefault();
    if (PAL.open) palClose(); else palOpen();
    return;
  }
  if (!PAL.open) return;
  if (e.key === 'Escape') { e.preventDefault(); palClose(); }
  else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); const n = PAL.view.length; if (n) { PAL.i = (PAL.i + (e.key === 'ArrowDown' ? 1 : -1) + n) % n; palRender(); } }
  else if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); palGo(PAL.i); }
}, true);
