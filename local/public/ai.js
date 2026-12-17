// ---------------------------------------------------------------- AI 账号页：Claude / Codex / 反重力 三个标签
// Claude 的账号卡片沿用 app.js 的 loadAccounts；这里管标签切换、Codex / 反重力的账号与额度、Claude / Codex 的用量统计。
const AI = {
  tab: store.get('aiTab', 'all'),
  lists: {}, quota: {}, stats: {}, dedupe: {},
  range: store.get('aiRange', 'today'),
  slotF: { claude: 'all', codex: 'all' },
  view: { claude: 'log', codex: 'log' },
  busy: {},
};
const agyFileHelp = '新账号放在 本机主目录\\.agy-homes\\名字，登录窗口里按提示登录 Google。各账号互不影响，可以同时用。';
const agyRenewHelp = '直接打开的反重力和回环各自续期，互不影响。';
const AI_NAME = { all: '总览', claude: 'Claude', codex: 'Codex', agy: '反重力', gateway: '网关' };

// 没有网页终端的本机账号页。只从接口取状态，登录交给用户在官方窗口完成。
async function localAccountPage(tool = AI.localTool || 'codex') {
  AI.localTool = tool;
  const pane = $('#page-claude');
  pane.innerHTML = '<header class="ph"><h1>AI 账号</h1><div class="ai-tabs">' +
    ['codex','claude','agy','opencode'].map(id => `<button data-act="local-tool" data-tool="${id}" aria-selected="${id === tool}">${AI_NAME[id] || 'OpenCode'}</button>`).join('') +
    '</div></header><div class="row ai-bar">' + (tool === 'opencode' ? '' : '<button class="btn" data-act="local-add">添加账号</button>') +
    '<button class="btn" data-act="local-refresh">刷新</button></div><div class="ai-list"></div><div class="ai-stats" id="ai-stats-' + tool + '"></div>';
  const box = $('.ai-list', pane);
  try {
    const list = tool === 'opencode' ? { accounts: [{ slot: 'default' }] } : await vps(tool === 'claude' ? '/accounts' : '/ai/accounts?tool=' + tool);
    AI.lists[tool] = list;
    if (list.notice) {
      $('[data-act="local-add"]', pane)?.remove();
      box.innerHTML = '<p>' + esc(list.notice) + '</p><button class="btn" data-act="local-login" data-slot="default">打开默认账号登录</button>';
      return;
    }
    if (tool !== 'opencode') await loadAccountDedupe(tool);
    box.innerHTML = (list.fileProfiles ? '<p class="muted">' + agyRenewHelp + '</p>' : '') + list.accounts.map(a => `<div class="card"><b>${esc(a.slot)}</b> ${esc(pvMail(a.email))} ${duplicateBadge(tool, a.slot)}
      <div>${tool === 'opencode' ? '' : a.loggedIn ? '已登录' : esc(a.issue || '未登录')} ${a.current ? '当前账号' : ''}</div>
      <button class="btn" data-act="local-login" data-slot="${esc(a.slot)}">${a.loggedIn ? '重新登录' : '登录'}</button>
      ${!a.current && tool !== 'opencode' ? `<button class="btn" data-act="local-current" data-slot="${esc(a.slot)}">设为当前</button>` : ''}
      ${a.loggedIn && S.features.acctPick && S.features.quotaProbe && ['claude','codex','agy'].includes(tool) ? `<button class="btn" data-act="local-exhausted" data-slot="${esc(a.slot)}">标记额度用完</button>` : ''}
      ${accountRemoveButton(tool,a.slot)}<div data-quota="${esc(a.slot)}"></div></div>`).join('');
    if (S.features.quotaProbe) await Promise.all(list.accounts.filter(a => a.loggedIn).map(async a => {
      const slot = encodeURIComponent(a.slot);
      const q = await vps(tool === 'claude' ? '/usage?slot=' + slot : '/ai/quota?tool=' + tool + '&slot=' + slot);
      AI.quota[tool + ':' + a.slot] = q;
      const el = $(`[data-quota="${a.slot}"]`, box);
      if (el) el.innerHTML = tool === 'claude' ? usageBars(q) : aiQuotaHtml(tool, a);
    }));
    if (AI.localTool === tool && S.features.usageLocal && ['codex','claude'].includes(tool)) await loadAiStats(tool);
  } catch (e) { box.textContent = friendlyErr(e); }
}
async function localLogin(slot) {
  const tool = AI.localTool;
  await vps('/ai/login', { method: 'POST', body: { tool, slot } });
  let state;
  do {
    await new Promise(resolve => setTimeout(resolve, 1000));
    state = await vps('/ai/login?tool=' + tool + '&slot=' + encodeURIComponent(slot));
  } while (state.running);
  if (state.error) throw Error(state.error);
  if (state.note) toast(state.note, 'warn');
  if (S.page === 'claude') await localAccountPage();
}
Object.assign(ACTS, {
  'local-tool': b => localAccountPage(b.dataset.tool),
  'local-refresh': () => localAccountPage(),
  'local-exhausted': async b => {
    const r = await vps('/flow/cool', { method: 'POST', body: { action: 'exhausted', tool: AI.localTool, slot: b.dataset.slot } });
    toast('此账号暂停挑选，恢复时间 ' + fmtTime(r.until), 'ok');
  },
  'local-login': b => localLogin(b.dataset.slot),
  'local-current': async b => {
    await vps('/ai/current', { method: 'POST', body: { tool: AI.localTool, slot: b.dataset.slot } });
    await localAccountPage();
  },
  'local-add': async () => {
    const tool = AI.localTool;
    const v = await ask('添加账号', { ...(AI.lists[tool]?.fileProfiles && { text: agyFileHelp }), fields: [{ name: 'name', label: '账号名（字母、数字、- 或 _）', required: true }], ok: '创建并登录' });
    if (!v) return;
    await vps(tool === 'claude' ? '/accounts' : '/ai/accounts', { method: 'POST', body: { tool, name: v.name } });
    await localLogin(v.name);
  },
});
function aiPage() { aiShowTab(AI.tab); }
function aiShowTab(tool) {
  if (!AI_NAME[tool]) tool = 'all';
  AI.tab = tool; store.set('aiTab', tool);
  $$('.ai-tabs button').forEach((b) => { const on = b.dataset.tool === tool; b.classList.toggle('on', on); b.setAttribute('aria-selected', on); });
  $$('.ai-pane').forEach((p) => { p.hidden = p.dataset.pane !== tool; });
  if (!S.ready) return;
  if (tool === 'all') return loadAq();
  if (tool === 'gateway') return gwLoad();
  if (tool !== 'claude') loadAiList(tool);
  if (tool !== 'agy') loadAiStats(tool);
}

// ---- 账号列表 + 额度
async function loadAiList(tool) {
  const box = $('#ai-list-' + tool);
  try { [AI.lists[tool]] = await Promise.all([vps('/ai/accounts?tool=' + tool), loadAccountDedupe(tool)]); } catch (e) { box.innerHTML = `<p class="muted">读取失败：${esc(friendlyErr(e))}</p>`; return; }
  renderAiList(tool);
  await Promise.all(AI.lists[tool].accounts.filter((a) => a.loggedIn).map((a) => loadAiQuota(tool, a.slot)));
}
async function loadAccountDedupe(tool) {
  try {
    const { accounts } = await vps('/ai/duplicates?tool=' + tool);
    AI.dedupe[tool] = new Map(accounts.map((a) => [a.slot, a]));
  } catch { delete AI.dedupe[tool]; }
}
const accountDedupeOf = (tool, slot) => AI.dedupe[tool]?.get(slot);
const duplicateBadge = (tool, slot) => {
  const keeper = accountDedupeOf(tool, slot)?.duplicateOf;
  return keeper ? ` <span class="badge">重复（同 ${esc(keeper)}）</span>` : '';
};
const removableDuplicates = (tool) => [...(AI.dedupe[tool]?.values() || [])].filter((a) => a.removable && a.duplicateOf);
function bulkAccountRemove(tool) {
  const n = removableDuplicates(tool).length;
  return n ? `<button class="btn sm" data-act="ai-remove-all" data-tool="${tool}">移除全部重复（${n} 个）</button>` : '';
}
function accountRemoveButton(tool, slot) {
  return accountDedupeOf(tool, slot)?.removable
    ? `<button class="btn sm" data-act="ai-remove" data-tool="${tool}" data-slot="${esc(slot)}">移除</button>` : '';
}
async function removeAiAccounts(tool, slot) {
  const rows = slot ? [accountDedupeOf(tool, slot)].filter((a) => a?.removable) : removableDuplicates(tool);
  if (!rows.length || AI.busy[tool]) return;
  AI.busy[tool] = true;
  try {
    const title = slot ? `移除 ${AI_NAME[tool]} 账号 ${slot}` : `移除 ${AI_NAME[tool]} 全部重复账号（${rows.length} 个）`;
    const names = rows.map((a) => esc(a.slot + (a.duplicateOf ? `（同 ${a.duplicateOf}）` : ''))).join('、');
    if (!await ask(title, { text: names + '<br>会退出所选账号的登录，文件移到回收站保留 30 天。', ok: '移除' })) return;
    const failures = [];
    for (const a of rows) {
      try {
        await vps('/ai/account-remove', { method: 'POST', body: { action: 'account-remove', id: tool + ':' + a.slot, duplicateOf: a.duplicateOf } });
        delete AI.quota[tool + ':' + a.slot];
        if (tool === 'claude') delete S.usage[a.slot];
      } catch (e) { failures.push(a.slot + ' · ' + friendlyErr(e)); }
    }
    const removed = rows.length - failures.length;
    if (removed) toast(`已移除 ${removed} 个 ${AI_NAME[tool]} 账号`, 'ok');
    for (const error of failures) toast(error, 'err');
    if (S.features && !S.features.term) return await localAccountPage();
    if (AI.tab === 'all') loadAq();
    if (tool === 'claude') await loadAccounts();
    else await loadAiList(tool);
  } finally { delete AI.busy[tool]; }
}
async function loadAiQuota(tool, slot, force) {
  const k = tool + ':' + slot;
  try { AI.quota[k] = await vps(`/ai/quota?tool=${tool}&slot=${encodeURIComponent(slot)}${force ? '&force=1' : ''}`); } catch (e) { AI.quota[k] = { error: 'query_failed', detail: friendlyErr(e) }; }
  renderAiList(tool);
}
const fmtDay = (ts) => { const d = new Date(ts); return `${d.getMonth() + 1}月${d.getDate()}日`; };
function aiQuotaHtml(tool, a) {
  if (a.issue) return `<div class="q-err">${esc(a.issue)}</div>`;
  if (!a.loggedIn) return `<div class="q-err">还没登录 · 点「登录」</div>`;
  const u = AI.quota[tool + ':' + a.slot];
  if (!u) return '<div class="q-note">额度读取中…</div>';
  if (u.error === 'token_expired' && S.features && !S.features.term) return '<div class="q-note">登录已过期，请重新登录后刷新。</div>';
  if (u.error === 'token_expired') return `<div class="q-note">令牌过期了（反重力一小时没用）：打开一次反重力它会自己续期，再点「刷新」。也可以点「查看额度」在终端里看 /usage</div>`;
  if (tool === 'agy' && !u.error && u.data.groups) return u.data.groups.flatMap((g) => (g.five || g.week ? [[g.name + ' · 5 小时', g.five], [g.name + ' · 本周', g.week]] : [[g.name, g]]).filter(([, w]) => w))
    .map(([n, w]) => meter(n, w.percent, `剩 ${100 - w.percent}%${w.resetsAt ? ' · ' + fmtReset(w.resetsAt) : ''}`)).join('') +`<div class="q-at">更新于 ${fmtTime(u.at)}${u.cached ? '（缓存）' : ''}${u.data.plan ? ' · ' + esc(u.data.plan) : ''}</div>`;
  if (u.error) return `<div class="q-err">额度查询失败<small>${esc(u.detail || u.error)}</small></div>`;
  const d = u.data; let h = '';
  if (d.five_hour) h += meter('5 小时额度', d.five_hour.percent, `已用 ${Math.round(d.five_hour.percent)}%${d.five_hour.resetsAt ? ' · ' + fmtReset(d.five_hour.resetsAt) : ''}`);
  if (d.weekly) h += meter('周额度', d.weekly.percent, `已用 ${Math.round(d.weekly.percent)}%${d.weekly.resetsAt ? ' · ' + fmtReset(d.weekly.resetsAt) : ''}`);
  if (d.reached) h += `<div class="q-err">已触顶：${esc(d.reached)}</div>`;
  return (h || '<div class="q-note">接口没有返回额度</div>') + `<div class="q-at">更新于 ${fmtTime(u.at)}${u.cached ? '（缓存）' : ''}</div>`;
}
// ---- 总览：三家所有账号一张表
const AQ = { rows: null, at: 0 };
const aqLeft = (used) => (used == null ? null : Math.max(0, Math.round(100 - used)));
function aqCell(used, resetsAt) {
  if (used == null) return '<td class="muted">—</td>';
  const u = Math.round(used), cls = u >= 95 ? 'bad' : u >= 80 ? 'warn' : '';
  return `<td><div class="aq-m ${cls}"><div class="track"><div class="fill" style="width:${100 - u}%"></div></div><b>剩 ${100 - u}%</b></div>${resetsAt ? `<small class="muted">${esc(fmtReset(resetsAt))}</small>` : ''}</td>`;
}
async function loadAq(force) {
  const box = $('#aq'); $('#aq-st').textContent = '查询中…';
  const f = force ? '&force=1' : '';
  const rows = [];
  const tasks = ['claude', 'codex', 'agy'].map(loadAccountDedupe);
  // Claude：账号列表来自 /accounts（app.js 用的同一个接口）
  tasks.push(vps('/accounts').then(async (r) => {
    const list = r.accounts || [];
    await Promise.all(list.map(async (a) => {
      const slot = a.slot || a.name;
      const row = { tool: 'claude', slot, email: a.email, plan: a.subscription || '', loggedIn: Boolean(a.loggedIn), cur: false };
      if (row.loggedIn) { try { const u = await vps('/usage?slot=' + encodeURIComponent(slot) + f); const d = u.data || u; row.h5 = d.five_hour && d.five_hour.utilization; row.h5r = d.five_hour && d.five_hour.resets_at; row.wk = d.seven_day && d.seven_day.utilization; row.wkr = d.seven_day && d.seven_day.resets_at; if (u.error) row.err = u.error; } catch (e) { row.err = friendlyErr(e); } }
      rows.push(row);
    }));
  }).catch(() => {}));
  for (const tool of ['codex', 'agy']) {
    tasks.push(vps('/ai/accounts?tool=' + tool).then(async (L) => {
      if (!L.installed) return;
      await Promise.all(L.accounts.map(async (a) => {
        const row = { tool, slot: a.slot, email: a.email, plan: a.plan || '', loggedIn: a.loggedIn, cur: a.current };
        if (tool === 'codex' && a.loggedIn) {
          try { const q = await vps(`/ai/quota?tool=codex&slot=${encodeURIComponent(a.slot)}${f}`); if (q.error) row.err = q.detail || q.error; else { const d = q.data; row.h5 = d.five_hour && d.five_hour.percent; row.h5r = d.five_hour && d.five_hour.resetsAt; row.wk = d.weekly && d.weekly.percent; row.wkr = d.weekly && d.weekly.resetsAt; row.reached = d.reached; row.plan = d.plan || row.plan; } } catch (e) { row.err = friendlyErr(e); }
        }
        if (tool === 'agy' && a.loggedIn) {
          try { const q = await vps(`/ai/quota?tool=agy&slot=${encodeURIComponent(a.slot)}${f}`); if (q.error === 'token_expired') row.note = '令牌过期：打开一次反重力再刷新'; else if (q.error) row.err = q.detail || q.error; else { row.h5 = q.data.five_hour.percent; row.h5r = q.data.five_hour.resetsAt; row.groups = q.data.groups; row.plan = q.data.plan || row.plan; } } catch (e) { row.err = friendlyErr(e); }
        }
        rows.push(row);
      }));
    }).catch(() => {}));
  }
  await Promise.all(tasks);
  const ord = { claude: 0, codex: 1, agy: 2 };
  rows.sort((a, b) => ord[a.tool] - ord[b.tool] || (a.slot === 'default' ? -1 : b.slot === 'default' ? 1 : a.slot.localeCompare(b.slot)));
  const singles = { opencode: 'OpenCode', grok: 'Grok', cursor: 'Cursor' };
  try {
    const st = await vps('/flow/status');
    for (const ex of st.executors) if (singles[ex.id] && ex.installed) rows.push({ tool: ex.id, slot: 'default', loggedIn: ex.loggedIn });
  } catch { /* 已有账号仍可查看 */ }
  await Promise.all([...new Set(rows.map((r) => r.tool))].map(async (executor) => {
    try {
      const r = await vps('/flow/account-rank?executor=' + executor);
      r.ranked.forEach((a, i) => {
        const row = rows.find((x) => x.tool === executor && x.slot === a.slot);
        if (row) row.rank = (r.slot === a.slot ? '下一单 · ' : '') + '第 ' + (i + 1) + ' 位：' + a.reason;
      });
    } catch { /* 旧服务端仍显示已有额度 */ }
  }));
  AQ.rows = rows; AQ.at = Date.now();
  $('#aq-st').textContent = '更新于 ' + fmtTime(AQ.at);
  const low = rows.filter((r) => r.loggedIn && !r.err && Math.max(r.h5 || 0, r.wk || 0) > 80 && (r.h5 != null || r.wk != null));
  box.innerHTML = (low.length ? `<div class="notice warn">额度快用完：${low.map((r) => esc(AI_NAME[r.tool] + ' ' + r.slot)).join('、')}</div>` : '')
    + `<table class="aq-t"><thead><tr><th>工具</th><th>账号</th><th>5 小时</th><th>本周</th><th>派单排序</th><th></th></tr></thead><tbody>${rows.map((r) => `<tr class="${r.loggedIn ? '' : 'off'}">
      <td>${esc(AI_NAME[r.tool] || singles[r.tool])}</td>
      <td><b>${esc(r.slot)}</b>${r.cur ? ' <span class="badge">当前</span>' : ''}${duplicateBadge(r.tool, r.slot)}<br><small class="muted">${esc(pvMail(r.email || ''))}${r.plan ? ' · ' + esc(r.plan) : ''}</small></td>
      ${!r.loggedIn ? '<td colspan="2" class="muted">没登录</td>' : r.err ? `<td colspan="2" class="q-err">额度查询失败 <small>${esc(String(r.err).slice(0, 80))}</small></td>` : r.note ? `<td colspan="2" class="muted">${esc(r.note)}</td>` : aqCell(r.h5, r.h5r) + (r.groups ? `<td><small class="muted">${r.groups.map((g) => esc(g.name) + ' 剩 ' + (100 - g.percent) + '%').join('<br>')}</small></td>` : aqCell(r.wk, r.wkr))}
      <td>${esc(r.rank || '—')}</td><td>${r.reached ? '<span class="badge bad">已触顶</span> ' : ''}${singles[r.tool] ? '' : `<button class="link" data-act="aq-go" data-tool="${r.tool}">详情</button>`}</td>
    </tr>`).join('')}</tbody></table>`;
}

function renderAiList(tool) {
  const box = $('#ai-list-' + tool), L = AI.lists[tool];
  if (!L) return;
  $('#ai-remove-all-' + tool).innerHTML = bulkAccountRemove(tool);
  if (!L.installed) { box.innerHTML = `<div class="card"><p>VPS 上还没装 ${AI_NAME[tool]} CLI。${tool === 'agy' ? '下面「多 agent 协同」卡片里可以一键安装。' : '到「组件更新」页安装。'}</p></div>`; return; }
  box.innerHTML = `<div class="ai-card">` + L.accounts.map((a) => {
    const name = a.email ? pvMail(a.email) : a.slot;
    const letter = (a.email || a.slot).slice(0, 1).toUpperCase();
    return `<div class="ai-row${a.current ? ' cur' : ''}">
      <div class="av av-${tool}">${esc(letter)}</div>
      <div class="who"><div class="nm">${esc(name)}${a.plan ? ` <span class="badge">${esc(a.plan)}</span>` : ''}${a.current ? ' <span class="badge on">当前</span>' : ''}${a.loggedIn ? '' : ' <span class="badge off">未登录</span>'}${duplicateBadge(tool, a.slot)}</div>
        <div class="sub">${esc(a.slot)} · ${esc(a.dir)}${a.added ? ' · ' + fmtDay(a.added) + '添加' : ''}</div></div>
      <div class="q">${aiQuotaHtml(tool, a)}</div>
      <div class="acts">
        ${a.current ? '' : `<button class="btn sm" data-act="ai-cur" data-tool="${tool}" data-slot="${esc(a.slot)}" title="终端默认、协同分屏${tool === 'codex' ? '、Claude 调 Codex' : '、工作台反重力抽屉'}都用这个账号">设为当前</button>`}
        ${a.loggedIn ? `<button class="btn sm primary" data-act="ai-open" data-tool="${tool}" data-slot="${esc(a.slot)}">打开</button>` : `<button class="btn sm primary" data-act="ai-login" data-tool="${tool}" data-slot="${esc(a.slot)}">登录</button>`}
        ${tool === 'codex' && a.loggedIn ? `<button class="btn sm icon" data-act="ai-q1" data-slot="${esc(a.slot)}" title="刷新额度">↻</button>` : ''}
        ${tool === 'agy' && a.loggedIn ? `<button class="btn sm" data-act="ai-agy-usage" data-slot="${esc(a.slot)}">查看额度</button>` : ''}
        ${accountRemoveButton(tool, a.slot)}
      </div></div>`;
  }).join('') + '</div>';
}
async function aiAdd(tool) {
  const v = await ask(`添加 ${AI_NAME[tool]} 账号`, {
    text: tool === 'codex'
      ? '新账号放在 VPS 的 ~/.codex-名字（沿用默认账号的偏好设置，不复制登录）。建好后选登录方式：个人账号用设备码，Team / 企业账号用浏览器登录。'
      : AI.lists[tool]?.fileProfiles ? agyFileHelp + agyRenewHelp : '新账号放在 VPS 的 ~/.agy-homes/名字。建好后自动开终端，反重力会提示登录：用「链接 ▾」→「VPS 网络打开」登录 Google，把授权码粘回终端。',
    fields: [{ name: 'name', label: '名字（字母、数字、- 或 _）', placeholder: '例如 work', required: true }], ok: '创建并登录',
  });
  if (!v || !v.name) return;
  try { await vps('/ai/accounts', { method: 'POST', body: { tool, name: v.name } }); } catch (e) { return toast(friendlyErr(e), 'err'); }
  toast(`${AI_NAME[tool]} 账号 ${v.name} 已创建，在终端里登录`, 'ok');
  await loadAiList(tool);
  aiLogin(tool, v.name);
}
async function aiLogin(tool, slot) {
  if (typeof AI !== 'undefined' && AI.lists[tool]?.fileProfiles) {
    AI.localTool = tool;
    return localLogin(slot);
  }
  if (tool === 'codex') {
    const v = await ask(`登录 Codex 账号：${slot}`, {
      text: '设备码登录：终端给一次性代码，在哪个浏览器输入都行；Team / 企业工作区通常要管理员开了「设备码授权」才能用。\n浏览器登录：用本机浏览器登录，登完自动回到 VPS；Team / 企业账号选这个。',
      fields: [{ name: 'how', label: '登录方式', type: 'select', value: 'web', options: [['web', '浏览器登录（Team / 企业账号，推荐）'], ['device', '设备码登录（个人 Plus / Pro 账号）']] }],
      ok: '开始登录',
    });
    if (!v) return;
    if (v.how !== 'web') return openTerm({ kind: 'codex-login', name: `cxl-${shortId()}`, slot });
    try { await api('/api/codex-weblogin', { method: 'POST', body: { action: 'start' } }); } catch (e) { return toast('开不了登录回调通道：' + friendlyErr(e), 'err'); }
    const name = `cxl-${shortId()}`;
    const t = await openTerm({ kind: 'codex-login-web', name, slot });
    // 等终端里出现登录网址，自动用本机浏览器打开
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 1500));
      let r; try { r = await vps('/tmux/links?name=' + encodeURIComponent(name)); } catch { continue; }
      const u = (r.links || []).find((x) => /^https:\/\/auth\.openai\.com\/oauth\/authorize\?/.test(x));
      if (u) { try { await api('/api/codex-weblogin', { method: 'POST', body: { action: 'open', url: u } }); toast('已在本机浏览器打开登录页，登录完回到这个终端', 'ok'); } catch (e) { toast(friendlyErr(e), 'err'); } return t; }
    }
    toast('没等到登录网址：在终端栏点「链接 ▾」→「本机打开」', 'err');
    return t;
  }
  return openTerm({ kind: 'agy-login', name: `ag-${shortId()}`, slot });
}
async function aiAgyUsage(slot) {
  if (typeof AI !== 'undefined' && AI.lists.agy?.fileProfiles) return loadAiQuota('agy', slot, true);
  const t = await openAgent('agy', { slot, dir: '' });
  toast('反重力打开后，在里面输入 /usage 查看额度', 'ok');
  return t;
}

// ---- 用量统计
const fmtTok = (n) => (n >= 1e9 ? (n / 1e9).toFixed(2) + 'B' : n >= 1e6 ? (n / 1e6).toFixed(n >= 1e8 ? 0 : 1) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(n >= 1e5 ? 0 : 1) + 'K' : String(n));
const fmtUsd = (n) => (n == null ? '—' : '$' + (n >= 100 ? n.toFixed(0) : n >= 1 ? n.toFixed(2) : n.toFixed(4)));
async function loadAiStats(tool) {
  const box = $('#ai-stats-' + tool);
  if (!box) return;
  if (!AI.stats[tool]) box.innerHTML = '<p class="muted">统计读取中…</p>';
  const tzo = -new Date().getTimezoneOffset();
  try { AI.stats[tool] = await vps(`/ai/stats?tool=${tool}&range=${AI.range}&slot=${encodeURIComponent(AI.slotF[tool])}&tzo=${tzo}`); } catch (e) { box.innerHTML = `<p class="muted">统计读取失败：${esc(friendlyErr(e))}</p>`; return; }
  renderAiStats(tool);
}
function aiChart(st) {
  const W = 960, H = 190, pl = 46, pb = 24, pt = 10;
  const max = Math.max(1, ...st.buckets.map((b) => b.tokens));
  const nice = (() => { const p = Math.pow(10, Math.floor(Math.log10(max))); return Math.ceil(max / p) * p; })();
  const bw = (W - pl) / st.buckets.length;
  const y = (v) => pt + (H - pt - pb) * (1 - v / nice);
  const hourly = st.step === 36e5;
  const every = st.buckets.length > 24 ? 3 : 1;
  let g = '';
  for (const f of [0, 0.5, 1]) g += `<line x1="${pl}" x2="${W}" y1="${y(nice * f)}" y2="${y(nice * f)}" class="gl"/><text x="${pl - 6}" y="${y(nice * f) + 4}" class="yl">${fmtTok(nice * f)}</text>`;
  st.buckets.forEach((b, i) => {
    const d = new Date(b.t), x = pl + i * bw;
    const lab = hourly ? String(d.getHours()).padStart(2, '0') + ':00' : `${d.getMonth() + 1}/${d.getDate()}`;
    const h = b.tokens ? Math.max(2, H - pb - y(b.tokens)) : 0;
    g += `<g><title>${lab}  ${fmtTok(b.tokens)} tokens · ${b.req} 次${st.kpi.costKnown ? ' · ' + fmtUsd(b.cost) : ''}</title><rect x="${x + bw * 0.18}" y="${H - pb - h}" width="${bw * 0.64}" height="${h}" rx="2" class="bar"/><rect x="${x}" y="${pt}" width="${bw}" height="${H - pt - pb}" class="hit"/></g>`;
    if (i % every === 0) g += `<text x="${x + bw / 2}" y="${H - 6}" class="xl">${lab}</text>`;
  });
  return `<svg class="ai-chart" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="按${hourly ? '小时' : '天'}的 token 用量">${g}</svg>`;
}
function renderAiStats(tool) {
  const st = AI.stats[tool], box = $('#ai-stats-' + tool);
  if (!st || !box) return;
  const k = st.kpi;
  const slotOpts = ['all', ...st.slots].map((s) => `<option value="${esc(s)}" ${s === AI.slotF[tool] ? 'selected' : ''}>${s === 'all' ? '全部账号' : esc(s)}</option>`).join('');
  const ranges = [['today', '今天'], ['7d', '近 7 天'], ['30d', '近 30 天']].map(([v, l]) => `<button class="${AI.range === v ? 'on' : ''}" data-act="ai-range" data-range="${v}" data-tool="${tool}">${l}</button>`).join('');
  const costCell = tool === 'claude'
    ? `<div class="kpi"><span>总成本 <i title="按 Anthropic API 标价折算（含缓存读写），只是估算：订阅账号实际不按这个扣钱">?</i></span><b>${fmtUsd(k.cost)}</b></div>`
    : `<div class="kpi"><span>输出 Tokens</span><b>${fmtTok(k.output)}</b></div>`;
  const view = AI.view[tool];
  const logRows = st.log.map((r) => `<tr><td>${fmtTime(r.t)}</td><td>${esc(r.slot)}</td><td class="pj" title="${esc(r.proj)}">${esc(r.proj || '—')}</td><td class="mono">${esc(r.model)}</td>${tool === 'claude' ? `<td class="r">${fmtUsd(r.cost)}</td>` : ''}<td class="r">${r.in.toLocaleString()}</td><td class="r">${r.out.toLocaleString()}</td><td class="r">${fmtTok(r.cr)}</td>${tool === 'claude' ? `<td class="r">${fmtTok(r.cw)}</td>` : ''}</tr>`).join('');
  const modelRows = st.models.map((m) => `<tr><td class="mono">${esc(m.model)}</td><td class="r">${m.req.toLocaleString()}</td><td class="r">${fmtTok(m.tokens)}</td>${tool === 'claude' ? `<td class="r">${fmtUsd(m.cost)}</td>` : ''}<td class="r">${k.tokens ? Math.round(m.tokens / k.tokens * 100) + '%' : '—'}</td></tr>`).join('');
  box.innerHTML = `
    <div class="ai-st-bar"><h2>${AI_NAME[tool]} 用量统计</h2><div class="seg">${ranges}</div>
      <select data-ai-slot="${tool}" title="按账号筛选">${slotOpts}</select><span class="grow"></span>
      <button class="btn sm" data-act="ai-stats-refresh" data-tool="${tool}">刷新</button></div>
    <div class="ai-st card">
      <div class="kpis">
        ${costCell}
        <div class="kpi"><span>总请求数</span><b>${k.req.toLocaleString()}</b></div>
        <div class="kpi"><span>真实消耗 Tokens <i title="新增输入 + 输出 + 缓存读 + 缓存写">?</i></span><b>${fmtTok(k.tokens)}</b></div>
        <div class="kpi"><span>缓存命中率 <i title="缓存读 ÷（新增输入 + 缓存读 + 缓存写）">?</i></span><b>${k.cacheHit == null ? '—' : (k.cacheHit * 100).toFixed(1) + '%'}</b></div>
      </div>
      <div class="chart-h">Tokens · 按${st.step === 36e5 ? '小时' : '天'}</div>
      ${aiChart(st)}
    </div>
    <div class="ai-st card">
      <div class="st-tabs"><button class="${view === 'log' ? 'on' : ''}" data-act="ai-view" data-view="log" data-tool="${tool}">请求日志 <em>${k.req.toLocaleString()}</em></button><button class="${view === 'models' ? 'on' : ''}" data-act="ai-view" data-view="models" data-tool="${tool}">模型 <em>${st.models.length}</em></button>
        <span class="grow"></span><span class="small muted">${S.features && !S.features.vpsOps ? '数据来自本机会话记录' : '数据来自 VPS 上的本地会话记录'}${k.req > st.log.length && view === 'log' ? `，只列最近 ${st.log.length} 条` : ''}</span></div>
      <div class="tbl-wrap">${view === 'log'
        ? (st.log.length ? `<table class="ai-tbl"><thead><tr><th>时间</th><th>账号</th><th>项目</th><th>模型</th>${tool === 'claude' ? '<th class="r">成本</th>' : ''}<th class="r">新增输入</th><th class="r">输出</th><th class="r">缓存命中</th>${tool === 'claude' ? '<th class="r">缓存写入</th>' : ''}</tr></thead><tbody>${logRows}</tbody></table>` : '<p class="muted pad">这段时间没有请求</p>')
        : (st.models.length ? `<table class="ai-tbl"><thead><tr><th>模型</th><th class="r">请求</th><th class="r">Tokens</th>${tool === 'claude' ? '<th class="r">成本</th>' : ''}<th class="r">占比</th></tr></thead><tbody>${modelRows}</tbody></table>` : '<p class="muted pad">这段时间没有请求</p>')}</div>
    </div>`;
}
document.addEventListener('change', (e) => {
  const s = e.target.closest('[data-ai-slot]'); if (!s) return;
  AI.slotF[s.dataset.aiSlot] = s.value; loadAiStats(s.dataset.aiSlot);
});

Object.assign(ACTS, {
  'ai-tab': (b) => aiShowTab(b.dataset.tool),
  'aq-refresh': () => loadAq(true),
  'aq-go': (b) => aiShowTab(b.dataset.tool),
  'ai-add': (b) => aiAdd(b.dataset.tool),
  'ai-remove': (b) => removeAiAccounts(b.dataset.tool, b.dataset.slot),
  'ai-remove-all': (b) => removeAiAccounts(b.dataset.tool),
  'ai-refresh': (b) => { const t = b.dataset.tool; return loadAiList(t).then(() => Promise.all((AI.lists[t].accounts || []).filter((a) => a.loggedIn).map((a) => loadAiQuota(t, a.slot, true)))); },
  'ai-cur': async (b) => {
    try { await vps('/ai/current', { method: 'POST', body: { tool: b.dataset.tool, slot: b.dataset.slot } }); } catch (e) { return toast(friendlyErr(e), 'err'); }
    toast(`${AI_NAME[b.dataset.tool]} 当前账号：${b.dataset.slot}（已经开着的会话不受影响）`, 'ok');
    loadAiList(b.dataset.tool);
  },
  'ai-open': (b) => AI.lists[b.dataset.tool]?.fileProfiles ? aiLogin(b.dataset.tool, b.dataset.slot) : openAgent(b.dataset.tool, { slot: b.dataset.slot }),
  'ai-login': (b) => aiLogin(b.dataset.tool, b.dataset.slot),
  'ai-q1': (b) => loadAiQuota('codex', b.dataset.slot, true),
  'ai-agy-usage': (b) => aiAgyUsage(b.dataset.slot),
  'ai-range': (b) => { AI.range = b.dataset.range; store.set('aiRange', AI.range); loadAiStats(b.dataset.tool); },
  'ai-view': (b) => { AI.view[b.dataset.tool] = b.dataset.view; renderAiStats(b.dataset.tool); },
  'ai-stats-refresh': (b) => loadAiStats(b.dataset.tool),
});
