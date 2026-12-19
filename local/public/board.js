'use strict';

const BD_STATUS = { triage: '待分拣', todo: '待办', doing: '进行中', review: '待审', done: '完成', blocked: '卡住', cancelled: '已取消' };
const BD_MOVES = { triage: ['todo', 'blocked', 'cancelled'], todo: ['doing', 'blocked', 'cancelled'],
  doing: ['review', 'blocked', 'cancelled'], review: ['todo', 'blocked', 'cancelled', 'done'],
  blocked: ['todo', 'cancelled'], done: [], cancelled: [] };
const BD = { members: [], tab: 'tickets', list: [], lanes: new Map(), ticket: null, request: 0, listRequest: 0, screen: '', ready: false };
const bdCan = (m, p, a) => (typeof window !== 'undefined' && window.lpPhone ? lpPhone.can(m, p, a)
  : (typeof window === 'undefined' || !window.LoopPhone || typeof window.LoopPhone.can !== 'function' ? true : Boolean(a !== undefined ? window.LoopPhone.can(m, p, a) : window.LoopPhone.can(m, p))));
// 接口拒绝新提交的凭据。旧记录、运行摘要及代理错误也只把可显示的文字交给页面。
function bdPublicText(text) {
  const credential = /\b(?:Bearer|Basic)\s+\S+|(?:sk-|github_pat_|gh[pousr]_|glpat-|xox[baprs]-|AIza|AKIA|ASIA)[\w-]{8,}|-----BEGIN [^\n]*PRIVATE KEY-----|(?:api[_-]?key|token|password|secret)["']?\s*[:=]\s*["']?[^\s*]+|\beyJ[\w-]+\.[\w-]+\.[\w-]+|(?:^|[^\w+.-])[a-z][\w+.-]{0,31}:\/\/[^\s/?#@:]{0,128}:[^\s/?#@]{1,256}@|\b(?:set-)?cookie["']?\s*[:=]\s*["']?[^\s=;"']+=/i;
  return credential.test(text) ? '（含凭据，已隐藏）' : text;
}
function bdPublicData(value) {
  if (typeof value === 'string') return bdPublicText(value);
  if (Array.isArray(value)) return value.map(bdPublicData);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, bdPublicData(v)]));
  return value;
}
const bdStatus = s => BD_STATUS[s] || s;
const bdRunStatus = s => FL_ST[s]?.[0] || s;
const bdButton = (action, text, attrs = '') => `<button type="button" class="btn sm" data-act="bd-${action}" ${attrs}>${text}</button>`;
const bdOptions = (pairs, selected) => pairs.map(([v, title]) =>
  `<option value="${esc(v)}"${v === selected ? ' selected' : ''}>${esc(title)}</option>`).join('');
const BD_WAKE = { reply: '等回复', review: '等离开待审', children: '等子单全完', at: '到点', ci: '等 CI' };
const BD_TARGET = { assignee: '当前指派', master: '主控', person: '人' };
const bdWhen = w => flBj(w.at ?? w.deadline) + ' 北京时间';
const bdWaiting = w => w.kind === 'ci' ? '等 CI：' + w.sha.slice(0, 7) + '（' + w.repo + '）' : BD_WAKE[w.kind] + (w.who ? ' · ' + (BD_TARGET[w.who] || flExName(w.who)) : '');
const bdPairs = values => values.map(v => [v, v]);
function bdAssignee(t) {
  const a = t.assignee || {};
  if (a.member) return a.member;
  if (a.kind === 'executor') return [flExName(a.who), t.model || (t.lastRun?.executor === a.who && t.lastRun.model) || '自动模型'].join(' · ');
  if (a.kind === 'person') return '人 · ' + a.who;
  if (a.kind === 'master') return '主控 · ' + a.who;
  return '未指派';
}
const bdSeverity = { info: ['提示', 'ok'], warn: ['警告', 'wait'], urgent: ['紧急', 'bad'] };
// 修复验证（第 4b 批）：修好合进代码后，回环云端等发版、盯守，再出现就重开，窗口到了没再出现就算修好
const bdWatch = { fixed: ['等上报', 'wait'], waiting: ['等发版', 'wait'], watching: ['盯守中', 'wait'], gone: ['已验证', 'ok'], still: ['修复未生效', 'bad'] };
const bdDays = ms => Math.max(1, Math.ceil(ms / 864e5));
function bdWatchBadge(w) {
  if (!w || !bdWatch[w.state]) return '';
  const [label, color] = bdWatch[w.state];
  const total = w.liveAt && w.until ? bdDays(w.until - w.liveAt) : 0;
  const extra = w.state === 'watching' && total ? ' · 第 ' + Math.min(total, bdDays(Date.now() - w.liveAt)) + ' 天 / 共 ' + total + ' 天' : '';
  return `<span class="badge ${color}">${label}${esc(extra)}</span>`;
}
function bdWatchText(w) {
  const ver = w.version ? w.version + ' ' : '';
  if (w.state === 'fixed') return '修好了，正在报给回环云端；连不上的话下次拉信号时再报。';
  if (w.state === 'waiting') return { manual: '上线后在这里点「已发版」，回环云端从那一刻开始盯守。', merge: '合进代码就算上线，马上开始盯守。' }[w.mode] ||
    '等信号源发来发版通知（往收信地址发 {"kind":"release","version":"版本号"}）后开始盯守；也可以手动点「已发版」。';
  if (w.state === 'watching') return ver + '已上线，' + flBj(w.until) + '（北京时间）前再出现就重开这张单；没升级的老版本报的不算' + (w.old ? '（已报 ' + w.old + ' 次）' : '') + '。';
  if (w.state === 'gone') return ver + '上线后 ' + bdDays(w.until - w.liveAt) + ' 天没再出现，修复验证通过。';
  return ver + '上线后又出现了，第 ' + w.round + ' 轮修复没生效。';
}
// 第 7 批：信号的 refs 有两种。数组是旧清单 / 本机巡检的「去哪儿看详情」；数字是云端带来的回执码个数（能回复几个人）
const bdRefCount = s => Number.isSafeInteger(s?.refs) && s.refs > 0 ? s.refs : 0;
const bdRefLinks = s => Array.isArray(s?.refs) ? s.refs : [];
// 影响人数（D）：来源方带了匿名用户哈希才有数；没带的显示「—」，不拿次数去猜
const bdPeople = s => Number.isSafeInteger(s?.people) && s.people > 0 ? '影响 ' + s.people + ' 人' : '影响人数 —';
function bdSignalCard(s) {
  const [label, color] = bdSeverity[s.severity];
  return `<span><span class="badge">${esc(s.source)}</span> <span class="badge ${color}">● ${label}</span>
    ×${esc(s.count)} 次 · ${esc(bdPeople(s))}${s.watch ? ' ' + bdWatchBadge(s.watch) : ''}</span><small>最近 ${esc(flBj(s.lastAt))} 北京时间</small>`;
}
// 回复反馈人（第 7 批 A）：修好关单后回环起草，人点发送；云端只把回执码 + 正文回调给来源方，来源方用自己的渠道发。
// 草稿、错误都是外来文字，一律 esc；发送只在电脑窗口（手机按 M1 原则只看和复制）
function bdReplyBox(t) {
  const s = t.signal, r = s.reply, n = bdRefCount(s), replied = Number.isSafeInteger(s.replied) ? s.replied : 0;
  const relapse = replied > 0 && s.watch?.state === 'still'
    ? '<p class="bd-reply-relapse" role="status"><span class="badge bad">问题复发</span> 已回复过 ' + replied + ' 人，问题复发；再次修好关单后会起草一条更正回复。</p>' : '';
  if (!r?.draft) {
    if (s.drafting) return relapse + '<h3>回复反馈人</h3><p class="muted" role="status">正在起草回复…</p>';
    if (n && t.status !== 'done') return relapse + '<p class="muted">有 ' + n + ' 位反馈人留了回执码，修好关单后回环会起草回复，你点发送才会发出。</p>';
    return relapse;
  }
  const by = r.draftBy === 'model' ? '<span class="badge">AI 起草</span>' : '<span class="badge">固定模板</span>';
  const mode = r.mode === 'followup' ? ' <span class="badge wait">复发后更正</span>' : '';
  const counts = [r.delivered ? '送达 ' + r.delivered + ' 人' : '', r.failed ? '失败 ' + r.failed + ' 人' : '', r.pending ? r.pending + ' 人等重试' : ''].filter(Boolean).join(' · ');
  const state = r.sentAt ? '<p role="status">已发送 · ' + esc(flBj(r.sentAt)) + ' 北京时间' + (counts ? ' · ' + esc(counts) : '') + '</p>' +
      (r.error ? '<p role="alert">最后一次错误 · ' + esc(r.error) + '</p>' : '') : r.dismissed ? '<p class="muted" role="status">已选不回复</p>' : '';
  const canSend = Boolean(s.canReply) && bdCan('POST', '/board/ticket');
  const text = canSend ? '<label class="field">回复正文（最多 500 字，发出前可改）<textarea id="bd-reply-text" rows="4" maxlength="500">' + esc(r.draft) + '</textarea></label>'
    : '<div class="bd-copy" id="bd-reply-draft">' + esc(r.draft) + '</div>';
  const copy = bdButton('reply-copy', '复制');
  let acts;
  if (canSend) {
    const count = Number.isSafeInteger(s.replyCount) && s.replyCount > 0 ? s.replyCount : n;
    acts = bdButton('reply-send', '发送给 ' + count + ' 人') + (s.replyVerified ? '' : ' <span class="badge wait">还没验证修好</span>') +
      ' ' + copy + ' ' + bdButton('reply-skip', '不回复');
  } else {
    const why = !s.replyHook || !n ? (s.source === 'mail' && !s.feed ? '邮件来的信号没有回执码，复制后自己回邮件。' : '来源没接回复回调，复制后用你自己的渠道发。')
      : r.sentAt || r.dismissed ? '' : !bdCan('POST', '/board/ticket') ? '到电脑上发送' : t.status !== 'done' ? '单子重开了，修好关单后再发。'
      : r.pending ? '还在投递，等云端重试结果。' : '现在发不了：请确认已登录回环云端、用的是这张单原来的空间，再刷新。';
    acts = copy + (why ? ' <span class="muted">' + esc(why) + '</span>' : '');
  }
  return relapse + `<section class="bd-reply" aria-labelledby="bd-reply-h"><h3 id="bd-reply-h">回复反馈人 ${by}${mode}</h3>${state}${text}<div class="bd-bar">${acts}</div></section>`;
}
function bdSignalDetail(t) {
  const s = t.signal;
  if (!s) return '<div class="bd-copy">' + esc(t.description) + '</div>';
  const previous = t.reopenOf ? '<p>曾在 <button class="link" data-act="bd-open" data-id="' + esc(t.reopenOf) + '">' +
    esc(t.reopenOf) + '</button> 处理过，又出现了</p>' : '';
  const metrics = Object.entries(s.metrics).map(([k, n]) => '<tr><th scope="row">' + esc(k) + '</th><td>' + esc(n) + '</td></tr>').join('');
  const refs = bdRefLinks(s).map(r => '<li>' + esc(r.label) + ' · ' + esc(r.how) + '</li>').join('');
  const n = bdRefCount(s);
  const impact = '<p class="bd-impact">' + esc(bdPeople(s)) + ' · ×' + esc(s.count) + ' 次' + (n ? ' · ' + n + ' 位反馈人留了回执码' : '') + '</p>';
  const w = s.watch;
  const watch = w ? '<p class="bd-watch">修复验证 ' + bdWatchBadge(w) + ' ' + esc(bdWatchText(w)) +
    (w.state === 'waiting' && bdCan('POST', '/board/ticket') ? ' ' + bdButton('signal-live', '已发版') : '') + '</p>' : '';
  const mail = s.source === 'mail' && s.kind === 'mail' && !s.feed
    ? '<p class="small">邮件来自外部，标题和摘要仅供参考。派单前，请在需求单描述里写明任务。</p>' : '';
  return previous + watch + mail + impact + bdReplyBox(t) + '<p class="bd-copy">' + esc(s.summary) + '</p>' +
    (t.similar?.length ? jvRootCauses(t.similar, esc) : '') +
    (metrics ? '<table><thead><tr><th>指标</th><th>数值</th></tr></thead><tbody>' + metrics + '</tbody></table>' : '') +
    (refs ? '<h3>去哪儿看详情</h3><ul>' + refs + '</ul>' : '') +
    '<details><summary>需求单描述</summary><div class="bd-copy">' + esc(t.description) + '</div></details>';
}
function bdCard(t) {
  const run = t.lastRun;
  const next = (t.wakes || []).filter(w => w.status === 'waiting').sort((a, b) => (a.at ?? a.deadline) - (b.at ?? b.deadline))[0];
  const hint = t.assignee.member ? flExName(t.assignee.who) + ' · ' + (t.model || t.level || t.memberModel || '自动模型') : '';
  return `<button type="button" class="bd-card" data-act="bd-open" data-id="${esc(t.id)}">
    <span class="bd-meta"><span>${esc(t.id)}</span><span>P${esc(t.priority)}</span></span><strong>${esc(t.title)}</strong>${t.fused ? '<span class="badge bad">熔断</span>' : ''}
    ${t.signal ? bdSignalCard(t.signal) : ''}<span title="${esc(hint)}">${esc(bdAssignee(t))}</span>${next ? '<small>◷ ' + esc(bdWhen(next)) + '</small>' : ''}
    ${t.pending && t.queueReason ? '<small>' + esc(t.queueReason) + '</small>' : ''}${[t.dependencyText, ...jvDeps(t, BD.list)].filter(Boolean).map(x => '<small class="jv-dep">' + esc(x) + '</small>').join('')}${t.labels.length ? '<span class="bd-labels">' + t.labels.map(l => '<span class="badge' + (t.signal && ['需要原始文件', '对外沟通'].includes(l) ? ' wait' : '') + '">' + esc(l) + '</span>').join('') + '</span>' : ''}
    ${run ? `<span>${esc(bdRunStatus(run.status))} · ${run.amount == null ? '花费未知' : jvMoney(run.amount, run.gatewayAmount != null ? 'CNY' : '')}${run.hasRisk ? ' <span class="badge bad">有风险项</span>' : ''}</span>` : ''}</button>`;
}
function boardNeedItem(row) {
  const n = bdPublicData(row);
  return `<div class="nd-item"><div class="nd-t"><span class="badge ${n.status === 'blocked' ? 'bad' : 'wait'}">${esc(bdStatus(n.status))}</span>
    <button class="link" data-act="bd-open" data-id="${esc(n.id)}">${esc(n.id)} ${esc(n.title)}</button>
    <small class="muted">${esc(flAgo(n.at))}</small></div><div class="nd-why muted">${esc(n.why)}</div></div>`;
}
function bdRender() {
  const q = $('#bd-search').value.trim().toLowerCase(), filter = $('#bd-label').value, cancelled = $('#bd-cancelled').checked;
  const groups = Object.fromEntries(Object.keys(BD_STATUS).map(s => [s, []]));
  for (const t of BD.list) {
    if (filter && !t.labels.includes(filter)) continue;
    if (q && ![t.title, t.description, t.id].some(s => s.toLowerCase().includes(q))) continue;
    groups[t.status]?.push(t);
  }
  // 按「影响人数 → 次数」排（D）：和接口 sort=people 同一规则；没带人数的按 0 排在后面，不按次数猜人数
  if ($('#bd-sort')?.value === 'people') for (const group of Object.values(groups))
    group.sort((a, b) => (b.signal?.people || 0) - (a.signal?.people || 0) || (b.signal?.count || 0) - (a.signal?.count || 0));
  for (const [s, group] of Object.entries(groups)) {
    const lane = $('#bd-' + s + '-lane');
    lane.hidden = s === 'cancelled' && !cancelled;
    if (lane.hidden) continue;
    const html = `<h3>${bdStatus(s)} <small class="muted">${group.length}</small></h3>` + group.map(bdCard).join('');
    if (html !== BD.lanes.get(s)) { lane.innerHTML = html; BD.lanes.set(s, html); }
  }
  const newBtn = $('#bd-tickets [data-act="bd-new"]');
  if (newBtn) newBtn.hidden = !bdCan('POST', '/board/tickets');
  bdSummary();
  $('#bd-message').textContent = !BD.list.length ? '还没有需求单' :
    !Object.entries(groups).some(([s, g]) => g.length && (s !== 'cancelled' || cancelled)) ? '没有符合条件的需求单' : '';
}
// 顶上一行数字 + 谁在忙（按全部需求单算，不跟搜索筛选走）
function bdSummary() {
  const box = $('#bd-sum'), crew = $('#bd-crew');
  if (!box) return;
  const s = jvBoardSummary(BD.list);
  const cell = (label, n, cls = '', tip = '') => `<div${tip ? ` title="${tip}"` : ''}><span>${label}</span><b class="${cls}">${n}</b></div>`;
  // 汇总不跟搜索 / 标签筛选走；筛着的时候明说是全部单的数字
  const filtering = Boolean($('#bd-search')?.value.trim() || $('#bd-label')?.value);
  const html = !s.total ? '' : cell('在做', s.doing, s.doing ? 'jv-run' : '') + cell('等你批', s.review, s.review ? 'jv-wait' : '') +
    cell('卡住', s.stuck, s.stuck ? 'jv-bad' : 'jv-zero', '卡住的单，加上连续失败被熔断的单') + cell('待分拣', s.triage) + cell('完成', s.done + '/' + s.total, '', '不算已取消的单') +
    cell('累计花费', jvMoneyPair(s.usd, s.cny), '', '不算已取消的单；没记到花费的单按 0 算；走网关的单按人民币记，和美元估算分开写') + (filtering ? cell('范围', '全部单', 'jv-zero', '这一行不跟搜索和标签筛选走') : '');
  if (html !== BD.sumHtml) { box.innerHTML = html; BD.sumHtml = html; }
  box.hidden = !html;
  const who = jvCrew(BD.list, (t) => bdAssignee(t).split(' · ')[0]);
  const crewHtml = who.map((w) => `<span class="jv-who"><span class="jv-dot"></span><b>${esc(w.name)}</b> ${esc(w.text)}</span>`).join('');
  if (crewHtml !== BD.crewHtml) { crew.innerHTML = crewHtml; BD.crewHtml = crewHtml; }
  crew.hidden = !crewHtml;
}
function bdVisible() {
  // 回环切到任务 / Code 页时 S.page 还是 flow，只是 #page-flow 摘了 on：也算看不见
  return S.ready && !document.hidden && S.page === 'flow' && $('#page-flow').classList.contains('on') && $('#bd-page').classList.contains('on');
}
async function bdLoad() {
  if (!bdVisible()) return;
  const request = ++BD.listRequest;
  BD.listLoading = true;
  try {
    if (BD.tab === 'github') return await bdGithubPage(request);
    if (BD.tab === 'signals') return await bdSignalsPage(request);
    if (BD.tab === 'members') return await bdTeamPage(request);
    const { list } = await vps('/board/tickets');
    if (request !== BD.listRequest || !bdVisible()) return;
    BD.list = bdPublicData(list);
    const labels = $('#bd-label'), current = labels.value;
    const options = bdOptions([['', '全部标签'], ...bdPairs([...new Set(BD.list.flatMap(t => t.labels))].sort())], '');
    if (options !== BD.labels) { labels.innerHTML = options; BD.labels = options; labels.value = current; }
    bdRender();
    const newer = BD.ticket && list.find(t => t.id === BD.ticket.id && (t.version !== BD.ticket.version || t.githubRepo !== BD.ticket.githubRepo || t.dependencyText !== BD.ticket.dependencyText ||
      list.some(child => child.parent === t.id && !BD.ticket.children?.some(k => k.id === child.id && k.status === child.status && k.title === child.title)) ||
      BD.ticket.children?.some(k => !list.some(child => child.id === k.id && child.parent === t.id))));
    if (newer && !BD.writing && BD.screen === 'detail' && !$('#bd-comment')?.value && document.activeElement !== $('#bd-comment') && !bdReplyEditing())
      await bdRead(newer.id, true);
  } catch (e) {
    if (request === BD.listRequest) $('#bd-message').textContent = bdPublicText(friendlyErr(e));
  } finally { if (request === BD.listRequest) BD.listLoading = false; }
}
function boardPage() {
  if (!BD.ready) {
    BD.ready = true;
    const lanes = Object.keys(BD_STATUS).map(s => `<section class="bd-lane" id="bd-${s}-lane"${s === 'cancelled' ? ' hidden' : ''}></section>`);
    const tab = (key, title) => bdButton('tab', title, `data-tab="${key}" aria-pressed="${key === BD.tab}"`);
    $('#bd-page').innerHTML = `<div class="bd-wrap"><nav class="bd-bar">${tab('tickets', '需求单')} ${tab('members', '队员')} ${tab('signals', '信号')} ${tab('github', 'GitHub 同步')}</nav>
      <section id="bd-github" hidden></section><section id="bd-signals" hidden></section><section id="bd-team" hidden></section><section id="bd-tickets"><div class="bd-bar"><h2>需求看板</h2>
      <input type="search" id="bd-search" aria-label="搜索需求单" placeholder="搜索标题、描述或编号">
      <select id="bd-label" aria-label="按标签筛选"><option value="">全部标签</option></select>
      <select id="bd-sort" aria-label="排序"><option value="">默认顺序</option><option value="people">按影响人数 → 次数</option></select>
      <label><input type="checkbox" id="bd-cancelled"> 显示已取消</label>
      <button class="btn primary" data-act="bd-new">新建需求单</button></div>
      <p id="bd-message" role="status">读取中…</p><div id="bd-sum" class="jv-sum" hidden></div><div id="bd-crew" class="jv-crew" hidden></div><div class="bd-grid">${lanes.join('')}</div></section></div>
      <dialog id="bd-dialog" aria-labelledby="bd-heading"></dialog>`;
    $('#bd-search').addEventListener('input', bdRender);
    for (const id of ['#bd-label', '#bd-sort', '#bd-cancelled']) $(id).addEventListener('change', bdRender);
    $('#bd-dialog').addEventListener('close', () => {
      if ($('#bd-dialog').open) return;
      BD.request++; BD.ticket = null; BD.screen = ''; $('#bd-dialog').replaceChildren();
    });
    $('#bd-dialog').addEventListener('cancel', e => {
      if (bdDrafts() || !bdDirty()) return;
      e.preventDefault();
      bdCloseOk().then(ok => { if (ok) $('#bd-dialog').close(); });
    });
    setInterval(() => { if (!BD.listLoading && bdVisible()) bdLoad(); }, 10000);
  }
  return bdLoad();
}
// 对话框里写了没保存的东西（评论框、新建 / 编辑 / 唤醒表单里的字），按 Esc 或「关闭」先问一句。
// 回环里不问：直接关，写了的留成草稿，下次打开同一张单 / 同一个表单自动填回（LPUX.dlgDraft，定案 10）
const bdDrafts = () => typeof LPUX === 'object' && Boolean(LPUX?.dlgDraft);
// 回复正文改过或正在输入：轮询别重画详情，免得冲掉改了一半的回复
function bdReplyEditing() {
  const box = $('#bd-reply-text');
  return Boolean(box && (document.activeElement === box || bdReplyChanged(box)));
}
const bdReplyChanged = box => typeof box?.defaultValue === 'string' && box.value !== box.defaultValue;
function bdDirty() {
  if ($('#bd-comment')?.value.trim() || bdReplyChanged($('#bd-reply-text'))) return true;
  return [...$('#bd-dialog').querySelectorAll('form input:not([type=checkbox]):not([type=radio]), form textarea')].some(f => f.value !== f.defaultValue);
}
async function bdCloseOk() {
  return Boolean(await ask('放弃没保存的内容？', { text: '关掉后刚才写的内容不会保留。', ok: '放弃', cancel: '接着写' }));
}
function bdError(message) {
  message = bdPublicText(message);
  const notice = $('#bd-notice');
  if (notice && $('#bd-dialog').open) notice.textContent = message;
  else toast(message, 'err');
}
function bdDialog(screen, title, html) {
  const dialog = $('#bd-dialog');
  dialog._lpDraft?.park(); // 换屏前把上一屏写了一半的留成草稿
  BD.screen = screen;
  dialog.innerHTML = `<header class="bd-bar"><h2 id="bd-heading">${esc(title)}</h2>${bdButton('close', '关闭')}</header><p id="bd-notice" role="alert"></p>${html}`;
  if (!dialog.open) dialog.showModal();
  if (bdDrafts()) LPUX.dlgDraft(dialog, `board:${screen}:${BD.ticket?.id || title}`,
    { closers: '[data-act="bd-close"]', where: () => dialog.querySelector('form') || $('#bd-comment')?.closest('label') || dialog });
}
function bdTimeline(t) {
  const rows = [{ at: t.createdAt, html: '新建需求单 · 待分拣' }];
  for (const c of t.comments) {
    let text = c.type === 'status' ? c.text.replace(/\b(triage|todo|doing|review|done|blocked|cancelled)\b/g, bdStatus) : c.text;
    if (c.status && c.type !== 'status') text = bdStatus(c.from) + ' → ' + bdStatus(c.status) + ' · ' + text;
    const onlyNote = c.note || c.trigger === 'none' && c.source !== 'wake';
    const who = c.source === 'wake' ? '唤醒' : c.source === 'feishu' ? '人（飞书）' : c.executor || (c.source === 'client' ? '执行者' : { person: '人', agent: '主控', system: '系统' }[c.by]) || c.by;
    const receipt = c.readBy ? ' · 已读 · ' + c.readBy : c.queued ? ' · 排队中' : '';
    rows.push({ at: c.t, wake: c.source === 'wake', html: `<span${onlyNote ? ' class="muted"' : ''}>${onlyNote ? '只记录 · ' : ''}${esc(who)} · ${esc(text)}${esc(receipt)}</span>` });
  }
  for (const r of t.runs) {
    const desc = [r.id, flExName(r.executor), r.model, bdRunStatus(r.status), r.amount == null ? '花费未知' : jvMoney(r.amount, r.gatewayAmount != null ? 'CNY' : '')].filter(Boolean);
    rows.push({ at: r.startedAt || r.queuedAt || r.endedAt || t.createdAt, html: bdButton('run', esc(desc.join(' · ')), `data-id="${esc(r.id)}"`) });
  }
  return rows.sort((a, b) => a.at - b.at).map(r => `<li><time>${esc(r.wake ? flBj(r.at) + ' 北京时间' : fmtTime(r.at))}</time>${r.html}</li>`).join('');
}
function bdIssue(t) {
  const i = t.issue;
  const link = i ? (i.state === 'gone' ? 'GitHub 上找不到了' :
    `<a href="${esc(i.url)}" target="_blank" rel="noopener noreferrer">#${esc(i.number)} ↗</a> ${esc(i.title)}`) : '';
  if (!t.githubRepo) return '';
  const canWrite = bdCan('POST', '/board/ticket');
  const button = (action, title) => bdButton('link', title, 'data-link="' + action + '"');
  if (i || t.githubOpening) return '<p>' + (link || '已排队开 Issue') + (canWrite ? ' ' + button('detach', '解除关联') : '') + '</p>';
  if (!canWrite) return '';
  return `<div class="bd-bar">${button('open', '开 Issue')}
    <label>Issue 编号 <input id="bd-issue-number" type="number" min="1" step="1"></label>${button('attach', '关联 Issue')}</div>`;
}
function bdDetail(t) {
  BD.ticket = t;
  const moves = [...(BD_MOVES[t.status] || [])];
  if (t.fused && t.status === 'blocked') moves.push('doing');
  const children = t.children || [], ended = children.filter(c => ['done', 'cancelled'].includes(c.status)).length;
  const progress = children.length ? `<h3>子单进度 · ${ended}/${children.length}</h3>
    <progress aria-label="子单进度" value="${ended}" max="${children.length}"></progress>
    <ul>${children.map(c => '<li>' + bdButton('open', esc(c.id + ' ' + c.title), `data-id="${esc(c.id)}"`) + ' · ' + esc(bdStatus(c.status)) + '</li>').join('')}</ul>` : '';
  const canWrite = bdCan('POST', '/board/ticket');
  const send = bdButton('comment', '发送');
  const controls = !canWrite ? '' : t.liveRun ? `<select id="bd-trigger" aria-label="评论触发方式">${bdOptions([
    ['after', '结束后处理'], ['join', '加入当前'], ['restart', '停掉重来'], ['none', '不触发']], 'after')}</select> ${send}` :
    send + ' ' + bdButton('comment', '只记录', 'data-trigger="none"');
  const label = { todo: t.status === 'review' ? '打回待办' : '挪到待办', doing: '开始进行', review: '送待审', blocked: '卡住', cancelled: '取消', done: '完成' };
  const actionBar = canWrite ? `<div class="bd-bar">${bdButton('edit', '编辑')}${moves.length ? bdButton('assign', '指派') : ''}
      ${moves.map(s => bdButton('move', label[s], `data-status="${s}"`)).join('')}</div>` : '<p class="muted">改单子、挪状态要到电脑上做</p>';
  bdDialog('detail', t.id + ' ' + t.title, `<p>${esc(bdStatus(t.status))} · ${esc(bdAssignee(t))} · P${esc(t.priority)} · ${esc(t.cwd)}</p>
    ${t.dependencyText ? '<p>' + esc(t.dependencyText) + '</p>' : ''}
    ${t.startDetail ? nodeStartHtml(t.startDetail) : ''}${nodeBadge(t.runs?.at(-1))}${bdSignalDetail(t)}${t.acceptance ? '<h3>验收标准</h3><div class="bd-copy">' + esc(t.acceptance) + '</div>' : ''}
    ${actionBar}
    ${bdIssue(t)}${progress}<h3>唤醒</h3><ul>${(t.wakes || []).map(w => '<li>' + esc([bdWaiting(w), '叫' + BD_TARGET[w.wake], bdWhen(w),
      { waiting: '等待中', fired: '已触发', cancelled: '已取消' }[w.status], w.note].filter(Boolean).join(' · ')) +
      (canWrite && w.status === 'waiting' ? ' ' + bdButton('unwait', '取消', `data-id="${esc(w.id)}"`) : '') + '</li>').join('')}</ul>
    ${canWrite && moves.length ? bdButton('wait', '加唤醒') : ''}<h3>时间线</h3><ol class="bd-timeline">${bdTimeline(t)}</ol>
    ${canWrite ? `<label class="field">评论<textarea rows="3" maxlength="20000" id="bd-comment" placeholder="以 /note 开头只记录"></textarea></label>${controls}` : ''}`);
}
async function bdRead(id, polling = false) {
  const request = ++BD.request;
  if (!polling) { BD.ticket = null; bdDialog('loading', id, '<p>读取中…</p>'); }
  try {
    const t = await vps('/board/ticket?id=' + encodeURIComponent(id));
    if (request !== BD.request || !$('#bd-dialog').open) return;
    if (polling && (BD.screen !== 'detail' || $('#bd-comment')?.value || document.activeElement === $('#bd-comment') || bdReplyEditing())) return;
    const display = bdPublicData(t);
    if (t.runs?.some(r => r.id === t.liveRun && r.status === 'awaiting-start')) {
      display.startDetail = await nodeJobDetail(await vps('/flow/job?id=' + encodeURIComponent(t.liveRun)));
      if (request !== BD.request || !$('#bd-dialog').open) return;
      if (polling && ($('#bd-comment')?.value || document.activeElement === $('#bd-comment'))) return;
    }
    bdDetail(display);
  } catch (e) {
    if (request === BD.request && $('#bd-dialog').open) {
      if (!polling) bdDialog('error', id, bdButton('open', '重新载入', `data-id="${esc(id)}"`));
      bdError(friendlyErr(e));
    }
  }
}
function bdForm(kind) {
  const request = ++BD.request;
  const t = kind === 'new' ? {} : BD.ticket, a = t.assignee || { kind: 'none' };
  // 本机控制（回环）：后端只收本机节点已开放的项目目录（remote/flow.js nodeProjectDir），列这些、默认选第一个
  const own = S.st?.control === 'local' ? ((FL.nodes || []).find(n => n.name === FL.st?.defaultNode)?.projects || []).filter(p => p.path) : [];
  const same = (x, y) => String(x).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase() === String(y).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const typed = $('#fl-cwd').value.trim();
  const dir = t.cwd || (own.length ? (own.find(p => same(p.path, typed)) || own[0]).path : typed);
  const dirs = [...new Set([dir, ...(own.length ? own.map(p => p.path) : fcAtRecent())].filter(Boolean))];
  const dirPairs = dirs.map(d => { const p = own.find(x => x.path === d); return [d, p ? (p.label || p.id) + ' · ' + d : d]; });
  const edit = kind !== 'assign', canAssign = kind === 'new' || BD_MOVES[t.status]?.length;
  const executorIds = (FL.st?.executors || []).map(e => e.id);
  if (a.kind === 'executor' && !executorIds.includes(a.who)) executorIds.push(a.who);
  const owners = [['none', '未指派'], ['person', '人'], ['master', '主控'], ...executorIds.map(id => ['executor:' + id, flExName(id)])];
  const selected = a.member ? 'member:' + a.member : a.kind === 'executor' ? 'executor:' + a.who : a.kind;
  const ownerChoices = () => {
    const choices = BD.members.filter(m => m.enabled).map(m => ['member:' + m.name, m.name + ' · ' + m.skills.join('、') + ' · ' + m.live + '/' + m.concurrency]);
    if (a.member && !choices.some(([key]) => key === selected)) choices.push([selected, a.member + '（当前指派）']);
    return [...choices, ...owners];
  };
  const field = (title, control, wide = false) => `<label${wide ? ' class="w"' : ''}>${title}${control}</label>`;
  const select = (name, title, pairs, value) => field(title, `<select name="${name}">${bdOptions(pairs, value)}</select>`);
  const input = (name, title, attrs = '') => field(title, `<input name="${name}" value="${esc(t[name] || '')}" ${attrs}>`, name === 'title');
  const area = (name, title) => field(title, `<textarea name="${name}" maxlength="20000">${esc(t[name])}</textarea>`, true);
  const fields = edit ? [input('title', '标题', 'required maxlength="200"'), area('description', '描述'), area('acceptance', '验收标准'),
    select('cwd', '目录', dirPairs, dir), field('标签（逗号分隔）', `<input name="labels" value="${esc((t.labels || []).join('，'))}">`),
    field('等这些单做完', `<input name="waitFor" placeholder="单号用逗号或空格分隔" value="${esc((t.waitFor || []).join('，'))}">`),
    select('priority', '优先级', [0, 1, 2, 3].map(n => [n, 'P' + n]), t.priority ?? 1),
    select('mode', '模式', [['read', '只读'], ['write', '可改文件']], t.mode || 'read'),
    select('level', '档位', [['', '自动'], ['light', '轻'], ['mid', '中'], ['heavy', '重']], t.level || ''), input('model', '模型', 'placeholder="自动"')] : [];
  if (canAssign) fields.push(select('owner', '指派', ownerChoices(), selected),
    field('指派对象名称', `<input name="who" maxlength="80" value="${esc(['master', 'person'].includes(a.kind) ? a.who : '')}">`));
  bdDialog(kind, { new: '新建需求单', edit: '编辑需求单', assign: '指派需求单' }[kind],
    `<form class="fl-form" id="bd-form">${fields.join('')}<div class="row end"><button class="btn primary">保存</button></div></form>`);
  const form = $('#bd-form');
  if (canAssign) {
    const { owner, who } = form.elements;
    const change = () => {
      const named = ['person', 'master'].includes(owner.value);
      who.parentElement.hidden = !named; who.required = named;
    };
    owner.addEventListener('change', change); change();
    vps('/board/members').then(data => {
      if (request !== BD.request) return;
      BD.members = bdPublicData(data.members || []);
      owner.innerHTML = bdOptions(ownerChoices(), owner.value || selected);
    }).catch(e => { if (request === BD.request) bdError(friendlyErr(e)); });
  }
  form.addEventListener('submit', async e => {
    e.preventDefault();
    const btn = form.querySelector('button');
    if (btn.disabled) return;
    btn.disabled = true;
    try { await bdSave(kind, t, Object.fromEntries(new FormData(form))); }
    finally { btn.disabled = false; }
  });
}
const bdPost = (route, body) => vps('/board/' + route, { method: 'POST', body });
const bdChange = (t, action, values) => bdPost('ticket', { id: t.id, ifVersion: t.version, action, ...values });
async function bdWrite(t, write) {
  if (BD.writing === BD.request) return;
  const request = ++BD.request;
  BD.writing = request;
  try {
    const saved = await write();
    $('#bd-dialog')._lpDraft?.done(); // 交上去了，草稿清掉
    if (request === BD.request && $('#bd-dialog').open) {
      if (saved.runs?.some(r => r.id === saved.liveRun && r.status === 'awaiting-start')) await bdRead(saved.id);
      else bdDetail(bdPublicData(saved));
    }
    await Promise.all([bdLoad(), fwLoad()]);
  } catch (e) {
    if (e.status === 409) {
      // 关联 Issue、回复发送的 409 各有原因（没回调、换了云端空间、在投递），照原话说
      const own = /关联|回复|云端|投递|发送/.test(e.message);
      toast(own ? bdPublicText(friendlyErr(e)) : '这张单刚被改过', 'err');
      if (t.id && request === BD.request && $('#bd-dialog').open) {
        await bdRead(t.id);
        if (BD.ticket?.id === t.id) bdError(own ? friendlyErr(e) : '这张单刚被改过，已重新载入');
      }
      await Promise.all([bdLoad(), fwLoad()]);
    } else {
      if (/凭据/.test(e.message) && request === BD.request) {
        const comment = $('#bd-comment');
        if (BD.screen === 'detail' && comment) comment.value = '';
        else if (BD.screen === 'wait') bdWakeForm();
        else if (['new', 'edit', 'assign'].includes(BD.screen)) bdForm(BD.screen);
      }
      bdError(friendlyErr(e));
    }
  } finally { if (BD.writing === request) BD.writing = null; }
}
function bdSave(kind, t, values) {
  const { owner, who, ...fields } = values;
  if (kind !== 'assign') {
    fields.title = fields.title.trim();
    if (!fields.title) return bdError('请填写标题');
    if (fields.waitFor !== undefined) fields.waitFor = fields.waitFor.split(/[,，\s]+/).filter(Boolean);
    fields.priority = Number(fields.priority);
    fields.labels = fields.labels === t.labels?.join('，') ? t.labels :
      [...new Set(fields.labels.split(/[,，]/).map(s => s.trim()).filter(Boolean))];
  }
  const [type, executor] = (owner || '').split(':');
  const assignee = owner ? { kind: type, who: type === 'executor' ? executor : type === 'none' ? '' : (who || '').trim() } : null;
  if (type === 'member') {
    const name = owner.slice(7);
    Object.assign(assignee, { kind: 'executor', member: name, who: BD.members.find(m => m.name === name)?.executor || t.assignee?.who });
  }
  return bdWrite(t, async () => {
    if (kind === 'new') return bdPost('tickets', { ...fields, assignee, ifVersion: 0 });
    const changes = Object.fromEntries(Object.entries(fields).filter(([k, v]) => JSON.stringify(v) !== JSON.stringify(t[k])));
    const saved = Object.keys(changes).length ? await bdChange(t, 'update', changes) : t;
    if (!assignee || (assignee.kind === t.assignee.kind && assignee.who === t.assignee.who && assignee.member === t.assignee.member)) return saved;
    try { return await bdChange(saved, 'assign', { assignee }); }
    catch (e) {
      if (saved !== t && e.status !== 409) {
        if ($('#bd-dialog').open && BD.ticket === t) bdDetail(bdPublicData(saved));
        await Promise.all([bdLoad(), fwLoad()]);
        throw Error('字段已保存，指派失败：' + friendlyErr(e));
      }
      throw e;
    }
  });
}
// 任务列表默认只含最近 50 次运行。时间线点开的较早任务也用工作流原来的详情和操作。
function bdJobRows(jobs) {
  const d = BD.runId === FL.open && FL.detail[FL.open];
  return d?.id && !jobs.some(j => j.id === d.id) ? [d, ...jobs] : jobs;
}
Object.assign(ACTS, {
  'bd-new': () => { BD.ticket = null; bdForm('new'); },
  'bd-edit': () => bdForm('edit'),
  'bd-assign': () => bdForm('assign'),
  'bd-close': () => (!bdDrafts() && bdDirty() ? bdCloseOk().then(ok => { if (ok) $('#bd-dialog').close(); }) : $('#bd-dialog').close()),
  'bd-open': b => {
    if (S.page !== 'flow') go('flow');
    if (!$('#bd-page').classList.contains('on')) agView('board');
    return bdRead(b.dataset.id);
  },
  'bd-run': async b => {
    const id = b.dataset.id, request = ++BD.request;
    try {
      if (!FL.st) await loadFlow();
      if (!FL.st) throw Error('暂时读不到任务列表，请重试');
      const detail = await vps('/flow/job?id=' + encodeURIComponent(id) + '&seen=1');
      if (detail.start) await nodeJobDetail(detail);
      if (request !== BD.request || !$('#bd-dialog').open) return;
      FL.detail[id] = detail;
      if (flInLoop()) { BD.runId = id; $('#bd-dialog').close(); return flOpenJob(id); } // 回环进对话式任务页（D2）
      BD.runId = FL.open = id;
      $('#bd-dialog').close(); agView('jobs'); renderFlowJobs(); flPaint(id); // 这单本来就展开着时详情节点是沿用的，要补画新拉到的内容
      $('.fl-job.open')?.scrollIntoView({ block: 'nearest' });
    } catch (e) {
      if (request === BD.request) bdError(e.message === '没有这个任务' ? '运行详情已清理，时间线保留了运行摘要' : friendlyErr(e));
    }
  },
  'bd-comment': b => {
    const text = $('#bd-comment').value, t = BD.ticket;
    if (!text.trim()) return bdError('请填写评论');
    const trigger = b.dataset.trigger || (t.liveRun && $('#bd-trigger').value) || 'after';
    return bdWrite(t, () => bdChange(t, 'comment', { text, trigger }));
  },
  'bd-signal-live': () => { const t = BD.ticket; return bdWrite(t, () => bdChange(t, 'signal-live', {})); },
  // 回复：确认框只放固定文字和人数，草稿正文不进 ask()（外来文字只在详情里转义显示）
  'bd-reply-copy': async () => {
    const r = BD.ticket?.signal?.reply;
    if (!r?.draft) return;
    await copyText($('#bd-reply-text')?.value ?? r.draft);
  },
  'bd-reply-send': async () => {
    const t = BD.ticket, s = t?.signal, r = s?.reply;
    if (!r?.draft || !s.canReply) return;
    const box = $('#bd-reply-text'), text = (box ? box.value : r.draft).trim();
    if (!text) return bdError('回复正文不能空着');
    if ([...text].length > 500) return bdError('回复正文最多 500 字');
    const count = Number.isSafeInteger(s.replyCount) && s.replyCount > 0 ? s.replyCount : bdRefCount(s);
    const note = '回环云端把这段回复交给来源方，由来源方用自己的渠道发给 ' + count + ' 位反馈人，发出后收不回。' +
      (s.replyVerified ? '' : '这张单还没经过上线验证，确认真的修好了再发。');
    if (!await ask('发送给 ' + count + ' 人？', { text: note, ok: '发送' })) return;
    return bdWrite(t, () => bdChange(t, 'signal-reply', { mode: r.mode, text }));
  },
  'bd-reply-skip': async () => {
    const t = BD.ticket;
    if (!t?.signal?.reply?.draft) return;
    if (!await ask('不回复这张单？', { text: '草稿留着可以复制，这张单不再提示发送。', ok: '不回复' })) return;
    return bdWrite(t, () => bdChange(t, 'signal-no-reply', { mode: t.signal.reply.mode }));
  },
  'bd-link': b => {
    const t = BD.ticket, linkAction = b.dataset.link;
    return bdWrite(t, () => bdChange(t, 'link', { linkAction, ...(linkAction === 'attach' && { number: Number($('#bd-issue-number').value) }) }));
  },
  'bd-move': async b => {
    const t = BD.ticket, status = b.dataset.status;
    if (status === 'done' && t.doneChecks?.length) {
      const fields = t.doneChecks.map((label, i) => ({ name: 'done' + i, type: 'checkbox', label, required: true }));
      if (!await ask('完成前确认', { fields, ok: '完成' })) return;
      const checked = t.doneChecks.filter((_, i) => $('#dlg [name="done' + i + '"]').checked);
      if (checked.length !== fields.length) return bdError('还有确认项没勾');
      return bdWrite(t, () => bdChange(t, 'move', { status, doneChecks: checked }));
    }
    return bdWrite(t, () => bdChange(t, 'move', { status }));
  },
});

function bdWakeForm() {
  const t = BD.ticket;
  ++BD.request;
  bdDialog('wait', '加唤醒 · ' + t.id, `<form id="bd-wait-form" class="fl-form">
    <label>等什么<select name="kind">${bdOptions(Object.entries(BD_WAKE).filter(([k]) => k !== 'ci' || t.ciRepos?.length), 'reply')}</select></label>
    <label>等谁回复<select name="who">${bdOptions([['person', '人'], ['master', '主控'], ...(FL.st?.executors || []).map(e => [e.id, e.name])], 'person')}</select></label>
    <fieldset id="bd-ci"><label>同步仓库<select name="repo" required>${bdOptions(bdPairs(t.ciRepos || []), t.githubRepo)}</select></label>
      <label>提交号<input name="sha" required pattern="[a-fA-F0-9]{40}"></label></fieldset>
    <label><span id="bd-due-label"></span><input required type="datetime-local" name="time"></label>
    <label>叫谁<select name="wake">${bdOptions(Object.entries(BD_TARGET), 'assignee')}</select></label>
    <label class="w">一句话<textarea name="note" maxlength="500"></textarea></label>
    <div class="row end"><button class="btn primary">添加</button></div></form>`);
  const form = $('#bd-wait-form'), { kind, who } = form.elements;
  function change() {
    $('#bd-ci').hidden = $('#bd-ci').disabled = kind.value !== 'ci';
    who.disabled = kind.value !== 'reply';
    who.parentElement.hidden = who.disabled;
    $('#bd-due-label').textContent = kind.value === 'at' ? '唤醒时间（北京时间，未来 30 天内）' : '截止时间（北京时间，5 分钟到 7 天内）';
  }
  change(); kind.addEventListener('change', change);
  form.addEventListener('submit', e => {
    e.preventDefault();
    const { time, ...rule } = Object.fromEntries(new FormData(form));
    rule[rule.kind === 'at' ? 'at' : 'deadline'] = Date.parse(time + '+08:00');
    return bdWrite(t, () => bdChange(t, 'wait', rule));
  });
}
const bdPercent = n => n == null ? '—' : Math.round(100 * n) + '%';
// 平均花费：avgCost 是美元估算，avgCny 是网关单（人民币），分开写「$x + ¥y」（第 12 条）
const bdMoney = s => s?.avgCost == null && s?.avgCny == null ? '—' : jvMoneyPair(s.avgCost || 0, s.avgCny || 0);
async function bdTeamPage(request) {
  const root = $('#bd-team');
  try {
    const { members } = await vps('/board/members');
    if (request !== BD.listRequest || BD.tab !== 'members') return;
    BD.members = bdPublicData(members);
    const canMembers = bdCan('POST', '/board/members');
    const rows = BD.members.map(m => {
      const s = m.stats;
      const labels = Object.entries(s?.byLabel || {}).map(([tag, g]) =>
        esc(bdPublicText(tag)) + ' · ' + g.count + ' 单 · ' + bdPercent(g.passRate) + ' · ' + bdMoney(g));
      const attrs = 'data-name="' + esc(m.name) + '"';
      return `<tr><td>${esc(m.name)}${m.enabled ? '' : '（已停用）'}
        ${labels.length ? '<details><summary>按标签</summary>' + labels.join('<br>') + '</details>' : ''}</td>
        <td>${esc(flExName(m.executor))}</td><td>${esc(m.model || '自动')}</td><td>${esc(m.skills.join('、'))}</td>
        <td>${m.live}/${m.concurrency}</td><td>${s?.count ?? '—'}</td><td>${bdPercent(s?.passRate)}</td><td>${bdMoney(s)}</td>
        <td>${canMembers ? `${bdButton('member', '编辑', attrs)} ${bdButton('toggle-member', m.enabled ? '停用' : '启用', attrs)}` : '<span class="muted">到电脑上做</span>'}</td></tr>`;
    }).join('');
    const html = `<div class="bd-bar"><h2>队员</h2>${canMembers ? bdButton('member', '新增队员') : ''}</div>
      ${rows ? '<table><thead><tr>' + ['名字', '执行者', '模型 / 路由组', '技能', '在跑 / 上限', '30 天单数', '通过率', '平均花费', '操作']
        .map(s => '<th>' + s + '</th>').join('') + '</tr></thead><tbody>' + rows + '</tbody></table>' : '<p>还没有队员</p>'}`;
    if (html !== BD.teamHtml) { root.innerHTML = html; BD.teamHtml = html; }
  } catch (e) {
    if (request === BD.listRequest) { root.textContent = bdPublicText(friendlyErr(e)); BD.teamHtml = ''; }
  }
}
async function bdGithubPage(request) {
  const root = $('#bd-github');
  try {
    const { repos } = await vps('/board/github');
    if (request !== BD.listRequest || root.contains(document.activeElement)) return;
    const canGh = bdCan('POST', '/board/github');
    root.innerHTML = '<h2>GitHub 同步</h2>' + (repos.length ? repos.map(r => `<form class="bd-bar" data-repo="${esc(r.repo)}">
      <label><input type="checkbox" name="enabled" ${r.enabled ? 'checked' : ''}${canGh ? '' : ' disabled'}> ${esc(r.repo)}</label>
      <label>拉新单标签 <input name="importLabel" maxlength="50" value="${esc(r.importLabel)}"${canGh ? '' : ' disabled'}></label>
      <span>上次同步 · ${r.lastAt == null ? '尚未同步' : esc(flBj(r.lastAt)) + ' 北京时间'}</span>
      ${r.lastError ? '<span role="alert">' + esc(r.lastError) + '</span>' : ''}${canGh ? '<button class="btn">保存</button>' : '<span class="muted">到电脑上做</span>'}</form>`).join('') :
      '<p>请先在闲时取活设置中添加仓库。</p>');
    for (const form of root.querySelectorAll('form')) form.onsubmit = async e => {
      e.preventDefault();
      try {
        await bdPost('github', { repo: form.dataset.repo, enabled: form.elements.enabled.checked, importLabel: form.elements.importLabel.value });
        toast('同步设置已保存'); document.activeElement?.blur(); await bdLoad();
      } catch (err) { bdError(friendlyErr(err)); }
    };
  } catch (e) { if (request === BD.listRequest) root.textContent = bdPublicText(friendlyErr(e)); }
}
// 回环云端清单带的本月额度（第 4a 批）：设置页的云端账号卡片也用这一句
function bdQuotaText(q) {
  if (!q || !q.limit && !q.held) return '';
  if (q.held) return `本月免费额度已用完，${q.held} 条留在云端，下月 1 日或拿到奖励后自动补进来。`;
  return `云端本月额度：已用 ${q.used} / ${q.limit} 条新问题${q.used >= q.limit * 0.8 ? '，快用完了' : ''}（同一问题重复出现不算）。`;
}
async function bdSignalsPage(request) {
  const root = $('#bd-signals');
  try {
    const s = bdPublicData(await vps('/board/signals'));
    if (request !== BD.listRequest || BD.tab !== 'signals') return;
    BD.sources = s.sources;
    const canSig = bdCan('POST', '/board/signals');
    const rows = Object.entries(s.sources).map(([name, row]) => {
      const attrs = 'data-source="' + esc(name) + '"';
      return `<tr><th scope="row">${esc(name)}</th><td>${row.enabled ? '开' : '关'}</td><td>${esc(row.dailyCap)}</td>
        <td>${esc(row.created)}</td><td>${esc(row.skipped)}</td><td>${canSig ? `${bdButton('signal-toggle', row.enabled ? '停用' : '启用', attrs)}
        ${bdButton('signal-limit', '改上限', attrs)}` : '<span class="muted">到电脑上做</span>'}</td></tr>`;
    }).join('');
    root.innerHTML = `<h2>信号</h2><p>清单${s.configured ? '已配置' : typeof S === 'object' && S.st?.edition === 'loop' ? '未接上（业务信号自动成单：登录云端后可用，在「设置 → 云端账号」登录）' : '未配置'} · 上次拉取 ${s.lastAt == null ? '尚未拉取' : esc(flBj(s.lastAt)) + ' 北京时间'}</p>
      <p>${esc(s.lastResult)}</p>${s.lastError ? '<p role="alert">上次错误 · ' + esc(s.lastError) + '</p>' : ''}
      ${bdQuotaText(s.quota) ? `<p${s.quota.held ? ' role="status"' : ''}>${esc(bdQuotaText(s.quota))}</p>` : ''}
      <p>游标 · ${esc(s.cursor || '—')}</p><table><thead><tr><th>来源</th><th>开关</th><th>每日上限</th><th>今天已建</th>
      <th>今天已跳过</th><th>操作</th></tr></thead><tbody>${rows}</tbody></table>
      <p class="muted">回复反馈人的回调、把任意回调转成信号的映射（含支付异常预设），都在回环云端账号页的信号源里设置${typeof S === 'object' && S.st?.edition === 'loop' ? '（设置 → 云端账号 → 信号源 → 到网页设置）' : ''}。没设回调的来源，修好后只出草稿，复制去发。</p>`;
  } catch (e) { if (request === BD.listRequest) root.textContent = bdPublicText(friendlyErr(e)); }
}
function bdSignalLimit(source) {
  const row = BD.sources[source];
  bdDialog('signal-limit', '每日上限 · ' + source, `<form id="bd-limit-form" class="fl-form">
    <label>每日新单上限（北京时间）<input name="dailyCap" type="number" min="0" step="1" required value="${esc(row.dailyCap)}"></label>
    <div class="row end"><button class="btn primary">保存</button></div></form>`);
  const form = $('#bd-limit-form');
  form.addEventListener('submit', async e => {
    e.preventDefault();
    try {
      await bdPost('signals', { source, dailyCap: Number(form.elements.dailyCap.value) });
      $('#bd-dialog').close(); await bdLoad();
    } catch (err) { bdError(friendlyErr(err)); }
  });
}
function bdMemberForm(m) {
  ++BD.request;
  bdDialog('member', m ? '编辑队员' : '新增队员', `<form id="bd-member-form" class="fl-form">
    <label>名字<input name="name" required maxlength="40" value="${esc(m?.name || '')}" ${m ? 'readonly' : ''}></label>
    <label>执行者<select name="executor">${bdOptions([...new Map([...(FL.st?.executors || []).map(e => [e.id, e.name]), ...(FL.nodes || []).filter(n => n.name !== 'vps').flatMap(n => n.executors.map(e => [e.id, flExName(e.id)]))])], m?.executor)}</select></label>
    ${FL.st?.localExec === false || FL.nodes?.length > 1 || m?.node ? `<label>节点<select name="node">${bdOptions([...(FL.st?.localExec === false ? [] : [['', 'VPS']]), ...(FL.nodes || []).filter(n => n.name !== 'vps').map(n => [n.name, n.name])], m?.node || '')}</select></label>
      <label>项目<input name="project" maxlength="40" list="bd-node-projects" value="${esc(m?.project || '')}"></label>
      <datalist id="bd-node-projects">${(FL.nodes || []).flatMap(n => n.projects.map(p => '<option value="' + esc(p.id) + '"></option>')).join('')}</datalist>` : ''}
    <label>模型 / 路由组<input name="model" placeholder="自动，或 group/档位" value="${esc(m?.model || '')}"></label>
    <label>技能（逗号分隔）<input name="skills" value="${esc((m?.skills || []).join('，'))}"></label>
    <label>并发上限<input type="number" name="concurrency" min="1" max="5" required value="${m?.concurrency || 1}"></label>
    <div class="row end"><button class="btn primary">保存</button></div></form>`);
  const form = $('#bd-member-form');
  form.addEventListener('submit', async e => {
    e.preventDefault();
    const b = Object.fromEntries(new FormData(form)), button = form.querySelector('button');
    if (button.disabled) return;
    button.disabled = true;
    try {
      await bdPost('members', { ...b, action: m ? 'update' : 'create', concurrency: Number(b.concurrency),
        skills: b.skills.split(/[,，]/).map(s => s.trim()).filter(Boolean) });
      $('#bd-dialog').close(); await bdLoad();
    } catch (err) {
      if (/凭据/.test(err.message)) bdMemberForm(m);
      bdError(friendlyErr(err));
    } finally { button.disabled = false; }
  });
}
Object.assign(ACTS, {
  'bd-tab': b => {
    BD.tab = b.dataset.tab;
    $$('#bd-page [data-act="bd-tab"]').forEach(x => x.setAttribute('aria-pressed', String(x.dataset.tab === BD.tab)));
    $('#bd-github').hidden = BD.tab !== 'github';
    $('#bd-signals').hidden = BD.tab !== 'signals';
    $('#bd-team').hidden = BD.tab !== 'members'; $('#bd-tickets').hidden = BD.tab !== 'tickets';
    return bdLoad();
  },
  'bd-signal-limit': b => bdSignalLimit(b.dataset.source),
  'bd-signal-toggle': async b => {
    const source = b.dataset.source;
    try { await bdPost('signals', { source, enabled: !BD.sources[source].enabled }); await bdLoad(); }
    catch (e) { bdError(friendlyErr(e)); }
  },
  'bd-member': b => bdMemberForm(BD.members.find(m => m.name === b.dataset.name)),
  'bd-toggle-member': async b => {
    const m = BD.members.find(m => m.name === b.dataset.name);
    try { await bdPost('members', { action: 'update', name: m.name, enabled: !m.enabled }); await bdLoad(); }
    catch (e) { bdError(friendlyErr(e)); }
  },
  'bd-wait': bdWakeForm,
  'bd-unwait': b => bdWrite(BD.ticket, () => bdChange(BD.ticket, 'unwait', { wakeId: b.dataset.id })),
  'bd-sched-unwait': async b => {
    const { ticket: id, wake, version } = b.dataset;
    try { await bdPost('ticket', { action: 'unwait', id, ifVersion: Number(version), wakeId: wake }); }
    catch (e) { bdError(e.status === 409 ? '这张单刚被改过，已重新载入' : friendlyErr(e)); }
    await Promise.all([loadSched(), bdLoad()]);
  },
});
function bdScheduleGroup(rows) {
  return '<h3>需求单唤醒</h3>' + (rows.length ? bdPublicData(rows).map(w =>
    `<div class="fl-job"><div class="fl-jh">${esc(w.ticket)} · ${esc(bdWaiting(w))} · 叫${esc(Object.hasOwn(BD_TARGET, w.target) ? BD_TARGET[w.target] : w.target)}
      · ${esc(bdWhen(w))} ${bdButton('sched-unwait', '取消', `data-ticket="${esc(w.ticket)}" data-wake="${esc(w.id)}" data-version="${w.ifVersion}"`)}</div></div>`
  ).join('') : '<p class="muted">没有等待中的唤醒</p>');
}
