'use strict';
// 队伍视图：主控 + 队员编队、看板单 / 派单按上下游分层、右侧通讯，能回放。
// 数据：GET /flow/team?since=毫秒（remote/flow-team.js），画面算法在 teamview.js。
// 身份色（AX 批 A3）：成员 → 色位，存本机，分配后不变（teamview.js tvIdColors）。只用在名字胶囊底色、通讯消息左侧细条和发送者名字、在忙时头像的细边框
const TM_IDC_KEY = 'tm.idc';
let tmIdc = (() => { try { return JSON.parse(localStorage.getItem(TM_IDC_KEY) || '{}') || {}; } catch { return {}; } })();
function tmIdcSync(keys) {
  const next = tvIdColors(tmIdc, keys), a = JSON.stringify(next);
  if (a !== JSON.stringify(tmIdc)) { tmIdc = next; try { localStorage.setItem(TM_IDC_KEY, a); } catch { /* 存不了就只管这一次 */ } }
}
const tmIdcStyle = (k) => (k && Object.hasOwn(tmIdc, k) ? ` style="--idc:var(--id-${tmIdc[k]})"` : '');
const TM = { data: null, lay: null, step: -1, playing: false, speed: 2, tab: 'all', range: 'today', iv: null, poll: null, req: 0, err: '' };
const TM_RANGES = [['today', '今天'], ['week', '近 7 天'], ['month', '本月']];
const TM_SPEEDS = [0.5, 1, 2, 4];
const TM_TABS = [['all', '全部'], ['assign', '指派'], ['report', '汇报'], ['review', '审查'], ['dm', '私信'], ['sys', '系统']];
const tmHm = (t) => { const d = new Date(t), p = (x) => String(x).padStart(2, '0'); return p(d.getHours()) + ':' + p(d.getMinutes()); };
const tmLast = () => (TM.data ? TM.data.events.length - 1 : -1);
const tmAtEnd = () => TM.step >= tmLast();
// D24：花费里走网关的部分（s.cny）是人民币，和美元估算分开写，不相加
const tmMoney = (s) => (typeof jvMoneyPair === 'function' ? jvMoneyPair(s.cost - (s.cny || 0), s.cny || 0) : '$' + s.cost.toFixed(2));

function tmAvatar(k, cls) {
  const a = tvAvatar(k);
  if (a) return `<img class="${cls}" src="${a.src}" alt=""${a.hue ? ` style="filter:hue-rotate(${a.hue}deg)"` : ''}>`;
  return `<span class="${cls} tm-ini" aria-hidden="true">${esc(Array.from(tvName(k) || '?')[0])}</span>`;
}

function tmShell() {
  const box = $('#tm-page');
  if (box.dataset.ready) return;
  box.dataset.ready = '1';
  box.innerHTML = `<header class="tm-top">
      <div class="tm-name"><span class="small muted">工作流 · 队伍</span>
        <label class="tm-win">范围<select id="tm-hours" aria-label="看多长时间">${TM_RANGES.map(([v, l]) => `<option value="${v}"${v === TM.range ? ' selected' : ''}>${l}</option>`).join('')}</select></label></div>
      <div class="tm-stats" id="tm-stats" role="status"></div>
      <div class="tm-ctl">
        <button class="btn primary sm tm-play" data-act="tm-play" id="tm-play"></button>
        <span class="seg tm-speed" role="group" aria-label="回放速度">${TM_SPEEDS.map((s) => `<button data-act="tm-speed" data-v="${s}">${s}×</button>`).join('')}</span>
        <div class="tm-axis"><div class="tm-axis-cap small muted"><span>时间轴 · 点哪一步跳到哪</span><span class="mono" id="tm-clock"></span></div>
          <div class="tm-track" id="tm-track" role="slider" tabindex="0" aria-label="回放进度（左右方向键一步一步走）"><svg id="tm-ticks" viewBox="0 0 1000 20" preserveAspectRatio="none" aria-hidden="true"></svg><span class="tm-fill" id="tm-fill"></span><span class="tm-head" id="tm-head"></span></div></div>
      </div>
    </header>
    <div class="tm-body">
      <main class="tm-main"><p class="tm-now" id="tm-now"></p><div class="tm-stage" id="tm-stage"></div>
        <div class="tm-legend small muted">
          <span><svg width="26" height="8" aria-hidden="true"><path class="tm-l run" d="M1 4H31"/></svg>队员正在做这张单</span>
          <span><svg width="26" height="8" aria-hidden="true"><path class="tm-l check" d="M1 4H31"/></svg>在执行机上跑</span>
          <span><svg width="26" height="8" aria-hidden="true"><path class="tm-l dep-flow" d="M1 4H31"/></svg>上游已完成（流向下游）</span>
          <span><svg width="26" height="8" aria-hidden="true"><path class="tm-l dep-wait" d="M1 4H25"/></svg>上游还没完成</span>
          <span><i class="tm-dot fly"></i>这一步的消息（指派 / 汇报）</span>
          <span><i class="tm-dot open"></i>上游齐了，可以派</span>
        </div></main>
      <aside class="tm-feed" aria-label="通讯">
        <div class="tm-feed-h"><div><b>通讯</b> <span class="small muted" id="tm-fcount"></span></div>
          <div class="tm-tabs" role="group" aria-label="通讯分类">${TM_TABS.map(([id, l]) => `<button type="button" data-act="tm-tab" data-v="${id}">${l}</button>`).join('')}</div></div>
        <div class="tm-list" id="tm-list"></div>
      </aside>
    </div>`;
  $('#tm-hours').addEventListener('change', (e) => { TM.range = e.target.value; tmStop(); tmLoad(true); });
  // 指到卡片 → 它的执行者机器人亮；指到机器人 → 它手上的卡片亮（键盘聚焦同理）。只加样式，不动布局
  const stage = $('#tm-stage');
  const peer = (e) => {
    stage.querySelectorAll('.peer').forEach((n) => n.classList.remove('peer'));
    if (e.type === 'mouseout' || e.type === 'focusout') return;
    const card = e.target.closest('.tm-card'), mem = e.target.closest('.tm-mem');
    const who = card ? card.dataset.who : mem ? mem.dataset.key : '';
    if (!who) return;
    stage.querySelectorAll(card ? '.tm-mem' : '.tm-card').forEach((n) => { if ((card ? n.dataset.key : n.dataset.who) === who) n.classList.add('peer'); });
  };
  for (const t of ['mouseover', 'mouseout', 'focusin', 'focusout']) stage.addEventListener(t, peer);
  const track = $('#tm-track');
  track.addEventListener('click', (e) => {
    const n = tmLast(); if (n < 0) return;
    const r = track.getBoundingClientRect(), f = (e.clientX - r.left) / r.width;
    tmStop(); tmGo(Math.round(Math.min(1, Math.max(0, (f - 0.04) / 0.92)) * n));
  });
  track.addEventListener('keydown', (e) => {
    const n = tmLast(), d = { ArrowLeft: -1, ArrowRight: 1, PageUp: -10, PageDown: 10 }[e.key];
    if (!d && e.key !== 'Home' && e.key !== 'End') return;
    e.preventDefault(); tmStop(); // 先停再走，渲染时按钮和「实时 / 回放中」才对
    tmGo(d ? Math.min(n, Math.max(-1, TM.step + d)) : e.key === 'Home' ? -1 : n);
  });
}

// 回放中、或停在中间某一步时不拉新数据（数据一换，事件下标就对不上了）；reset（第一次、换范围）照拉
async function tmLoad(reset) {
  if (!reset && TM.data && (TM.playing || !tmAtEnd())) return tmRender();
  const req = ++TM.req, wasEnd = tmAtEnd();
  try {
    const data = await vps('/flow/team?since=' + tvSince(TM.range, Date.now()));
    if (req !== TM.req) return;
    if (!reset && (TM.playing || !tmAtEnd())) return; // 请求在途时点了回放或拖了时间轴：这份不要了
    TM.data = data; TM.err = '';
    TM.lay = tvLayout(data, tmAvail());
    if (reset || wasEnd || TM.step > tmLast()) TM.step = tmLast();
  } catch (e) {
    if (req !== TM.req) return;
    TM.err = friendlyErr(e);
  }
  tmRender();
}

// 舞台能用的宽度：看不见（切到别的视图）时按设计稿 960
function tmAvail() {
  const m = document.querySelector('#tm-page .tm-main');
  return m && m.clientWidth ? m.clientWidth - 44 - 16 : TV_STAGE.W; // 左右内边距 + 竖滚动条出现后占的宽度
}
let tmResizeT;
function tmRelayout() {
  clearTimeout(tmResizeT);
  tmResizeT = setTimeout(() => {
    if (!TM.data || !$('#tm-page').classList.contains('on')) return;
    TM.lay = tvLayout(TM.data, tmAvail()); tmRender();
  }, 150);
}
window.addEventListener('resize', tmRelayout);
// 回环里拖左栏改的是页面宽度，窗口不发 resize：盯着队伍页自己的宽度，变了才重排
if (typeof ResizeObserver === 'function' && $('#tm-page')) {
  let tmW = 0;
  new ResizeObserver(() => { const w = $('#tm-page').clientWidth; if (w && w !== tmW) { tmW = w; tmRelayout(); } }).observe($('#tm-page'));
}

// 队伍页在眼前：回环切到任务 / Code 页时 S.page 还是 flow、#tm-page 也还挂着 on，只是 #page-flow 摘了 on
const tmShown = () => $('#page-flow').classList.contains('on') && $('#tm-page').classList.contains('on');
function tmGo(step) { TM.step = step; tmRender(); }
// 定案 12（F23）：回放中离开队伍页（切到别的视图 / 别的页）先停，记一笔 TM.resume；回到队伍页 teamPage 从停下的那一步接着放。
// 用户自己点暂停、拖时间轴、换范围都走 tmStop，会把这笔清掉
function tmStop() { clearInterval(TM.iv); TM.iv = null; TM.playing = false; TM.resume = false; }
function tmStart() {
  clearInterval(TM.iv);
  TM.playing = true; TM.resume = false;
  TM.iv = setInterval(() => {
    const away = S.page !== 'flow' || !tmShown();
    if (away || TM.step >= tmLast()) { tmStop(); TM.resume = away && !tmAtEnd(); tmRender(); return; }
    tmGo(TM.step + 1);
  }, 1800 / TM.speed);
}

function tmRender() {
  tmShell();
  const D = TM.data, L = TM.lay;
  $('#tm-play').innerHTML = TM.playing ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14M16 5v14" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/></svg>暂停'
    : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 4.5v15l12-7.5z" fill="currentColor"/></svg>' + (D && D.events.length && tmAtEnd() ? '从头回放' : '回放');
  $$('#tm-page [data-act="tm-speed"]').forEach((b) => { const on = Number(b.dataset.v) === TM.speed; b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); });
  $$('#tm-page [data-act="tm-tab"]').forEach((b) => { const on = b.dataset.v === TM.tab; b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); });
  if (!D) { $('#tm-stage').innerHTML = `<p class="muted">${TM.err ? esc(TM.err) : '加载中…'}</p>`; return; }

  const F = tvFrame(D, L, TM.step), N = D.events.length, s = F.stats;
  tmIdcSync(['lead', ...L.crew]);
  // 顶栏
  const live = tmAtEnd() && !TM.playing;
  $('#tm-stats').innerHTML = [
    ['', live ? '实时' : '回放中', live ? 'live' : 'replay'],
    ['完成', s.done + '/' + s.total, ''], ['进行中', s.run, 'run'], ['等你', s.wait, 'wait'],
    ['待派', s.open, 'open'], ['等依赖', s.blocked, ''], ['花费', tmMoney(s), ''],
  ].map(([k, v, c]) => k ? `<div><span class="small muted">${k}</span><b class="mono ${c}">${esc(v)}</b></div>` : `<div><span class="small muted">状态</span><b class="tm-phase ${c}">${v}</b></div>`).join('');
  const pct = (i) => (N > 1 ? 4 + (Math.max(0, i) / (N - 1)) * 92 : i < 0 ? 4 : 96);
  $('#tm-fill').style.width = pct(TM.step) + '%';
  $('#tm-head').style.left = pct(TM.step) + '%';
  $('#tm-clock').textContent = N ? (F.cur ? tmHm(F.cur.t) : '开始前') + ' · 第 ' + (TM.step + 1) + '/' + N + ' 步' : '这段时间没有动静';
  $('#tm-ticks').innerHTML = D.events.map((e, i) => `<line x1="${pct(i) * 10}" x2="${pct(i) * 10}" y1="4" y2="16" class="${i <= TM.step ? (e.kind === 'sys' ? 'ok' : 'on') : ''}"/>`).join('');
  const track = $('#tm-track');
  track.setAttribute('aria-valuemin', '0'); track.setAttribute('aria-valuemax', String(N));
  track.setAttribute('aria-valuenow', String(TM.step + 1)); track.setAttribute('aria-valuetext', $('#tm-clock').textContent);
  // 已有数据时读新数据失败（比如切了范围）：画面还是上次的，要明说
  $('#tm-now').textContent = (TM.err ? '没读到新数据（' + TM.err + '），下面还是上次的内容。' : '') + (F.cur ? '当前：' + (F.cur.from && F.cur.to ? tvName(F.cur.from) + ' → ' + tvName(F.cur.to) + '：' : '') + F.cur.text
    : N ? '开始前：' + (D.dropped ? '（更早的 ' + D.dropped + ' 条没取）' : '按「回放」从头看' ) : '这段时间队伍没有活动；换个更长的范围看看。');

  // 舞台
  const st = $('#tm-stage');
  st.style.width = L.W + 'px'; st.style.height = L.H + 'px';
  const lanes = L.lanes.map((l) => {
    const done = l.ids.filter((id) => F.cards.find((c) => c.id === id && c.look === 'done')).length;
    return `<div class="tm-lane" style="left:${l.x}px;top:${l.y}px;width:${l.w}px;height:${l.h}px"><b>${esc(l.title)}</b><span class="mono">${done}/${l.ids.length}</span></div>`;
  }).join('');
  const cards = F.cards.filter((c) => !c.hidden).map((c) => `<button class="tm-card ${c.look}${c.hot ? ' hot' : ''}${L.compact ? ' compact' : ''}" data-act="tm-open" data-id="${esc(c.id)}" data-who="${esc(c.who || '')}"
      style="left:${c.x}px;top:${c.y}px;width:${c.w}px;height:${c.h}px" title="${esc(c.id + ' · ' + c.title + (c.model ? ' · ' + c.model : ''))}">
      <span class="tm-c1"><span class="mono">${esc(c.kind === 'ticket' ? c.id : c.id.slice(-6))}</span><span class="tm-badge ${c.look}">${c.look === 'open' ? '<i></i>' : ''}${esc(c.label)}</span></span>
      <b class="tm-ct">${esc(c.title)}</b>
      ${L.compact ? '' : `<span class="tm-c3"><span class="tm-who">${tmAvatar(c.who, 'tm-av' + (c.who ? '' : ' none'))}${esc(c.who ? tvName(c.who) : '未认领')}</span><span class="mono small muted">${esc(c.deps || (c.node ? '@' + c.node : ''))}</span></span>
      <span class="tm-bar"><i class="${c.look}"></i></span>`}</button>`).join('');
  const links = F.links.map((k) => `<path class="tm-l ${k.kind}" d="${k.d}"/><circle class="tm-end ${k.kind}" cx="${k.ex}" cy="${k.ey}" r="3.5"/>`).join('');
  const xs = L.crew.map((k) => L.crewX[k]);
  const tree = `M${L.leadX} 180 V200 M${Math.min(...xs)} 200 H${Math.max(...xs)} ` + xs.map((x) => `M${x} 200 V216`).join(' ');
  const crew = F.crew.map((m) => `<section class="tm-mem" data-key="${esc(m.key)}" aria-label="${esc(m.name)}" style="left:${L.crewX[m.key] - L.crewW / 2}px;top:${TV_STAGE.crewTop}px;width:${L.crewW}px">
      <div class="tm-frame${m.active ? ' active' : ''}"${tmIdcStyle(m.key)}>${tmAvatar(m.key, 'tm-img')}</div>
      <div class="tm-tag mono"${tmIdcStyle(m.key)}>${esc(m.name)}</div>
      <span class="small muted mono tm-model">${esc(m.model || ' ')}</span>
      <span class="tm-state"><i class="tm-dot ${m.tone}"></i>${esc(m.state)}</span>
      <span class="tm-load"><i class="${m.tone}" style="width:${m.load ? Math.min(100, 35 + m.load * 20) : m.tone === 'done' ? 100 : 0}%"></i></span>
      <span class="tm-chips">${m.chips.map((id) => `<span class="mono">${esc(id.startsWith('BD-') ? id : id.slice(-6))}</span>`).join('')}</span></section>`).join('');
  const fly = F.fly ? `<div class="tm-fly ${F.fly.kind}" style="offset-path:path('${F.fly.path}')"><span>${esc(F.fly.label)}</span></div>` : '';
  st.innerHTML = `<div class="tm-layer" style="top:4px"><b>1 · 编队</b><span>主控居中，队员在下</span></div>
    <div class="tm-layer row" style="top:${TV_STAGE.laneTop - 30}px"><b>2 · 单子</b><span>${!L.lanes.some((l) => !l.loose) ? '看板单和派出去的单；有上下游时会分层连线' : L.looseFirst ? '正在动的单在上；有上下游的按层排在下面，左 → 右' : '有上下游的按层排，左 → 右，线从上游流向下游；其余放下面'}</span></div>
    ${lanes}
    <svg class="tm-svg" width="${L.W}" height="${L.H}" viewBox="0 0 ${L.W} ${L.H}" aria-hidden="true"><path class="tm-tree" d="${tree}"/>${links}</svg>
    ${cards}
    <section class="tm-lead" aria-label="主控" style="left:${L.leadX - 100}px"><div class="tm-frame lead${F.lead.active ? ' active' : ''}"${tmIdcStyle('lead')}>${tmAvatar('lead', 'tm-img')}</div>
      <div class="tm-tag mono"${tmIdcStyle('lead')}><b>Claude 主控</b><span class="tm-cap">队长</span></div><span class="small muted">${esc(F.lead.state)}</span></section>
    ${crew}${fly}`;

  // 通讯
  const feed = tvFeed(D, TM.step, TM.tab);
  $('#tm-fcount').textContent = (TM.step + 1) + ' / ' + N + ' 条';
  // 整个列表会重写：展开着的原话框滚到哪了先记下，重写完放回去
  const scrolled = Object.fromEntries([...document.querySelectorAll('#tm-list details.tm-said[open] > pre')].map((p) => [p.parentElement.dataset.k, p.scrollTop]));
  $('#tm-list').innerHTML = feed.length ? feed.map((e) => `<article class="tm-msg${e.isNew ? ' new' : ''}"${tmIdcStyle(e.from)}>
      <div class="tm-m1"><span><span class="tm-kind ${e.kind}">${esc(e.kindLabel)}</span>${e.isNew ? '<span class="tm-just">刚刚</span>' : ''}</span><span class="mono small muted">${esc(tmHm(e.t))}</span></div>
      ${e.hasPeople ? `<div class="tm-m2">${tmAvatar(e.from, 'tm-av')}<b class="mono tm-from">${esc(e.fromName)}</b><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6"/></svg>${tmAvatar(e.to, 'tm-av')}<b class="mono">${esc(e.toName)}</b></div>` : ''}
      ${tmMsgText(e)}</article>`).join('')
    : `<p class="muted tm-empty">${TM.step < 0 ? '还没开始。' : '这一类没有消息。'}</p>`;
  for (const d of document.querySelectorAll('#tm-list details.tm-said[open]')) if (scrolled[d.dataset.k]) d.querySelector('pre').scrollTop = scrolled[d.dataset.k];
}

// 一条消息的正文：有原话（派单任务、执行者回复、打回 / 返工意见）的可以点开；点开的记在 TM.opened，刷新 / 回放重画时保持展开
TM.opened = new Set();
const tmMsgKey = (e) => e.k || [e.item, e.t, e.kind, e.from].join('|');
function tmMsgText(e) {
  const tag = e.item && !String(e.text).startsWith(e.item) ? `<button class="link mono" data-act="tm-open" data-id="${esc(e.item)}">${esc(e.item.startsWith('BD-') ? e.item : e.item.slice(-6))}</button> ` : '';
  if (!e.body) return `<p>${tag}${esc(e.text)}</p>`;
  const k = tmMsgKey(e);
  return `<details class="tm-said" data-k="${esc(k)}"${TM.opened.has(k) ? ' open' : ''}><summary>${tag}${esc(e.text)}</summary><pre>${esc(e.body)}</pre></details>`;
}
document.addEventListener('toggle', (ev) => {
  const d = ev.target;
  if (!(d instanceof HTMLDetailsElement) || !d.classList.contains('tm-said')) return;
  if (d.open) TM.opened.add(d.dataset.k); else TM.opened.delete(d.dataset.k);
}, true);

// 停在最后一步时每 20 秒拉一次新数据（实时）；回放中不拉，免得画面跳
function tmPoll() {
  clearInterval(TM.poll);
  TM.poll = setInterval(() => {
    if (document.hidden || S.page !== 'flow' || !tmShown()) return;
    if (!TM.playing && tmAtEnd()) tmLoad(false);
  }, 20000);
}

function teamPage() {
  tmShell();
  if (TM.data) TM.lay = tvLayout(TM.data, tmAvail()); // 刚切过来，按现在的宽度重排
  if (TM.resume && TM.data && !tmAtEnd()) tmStart(); // 离开前正在回放：从停下的那一步接着放
  TM.resume = false;
  tmRender();
  tmLoad(!TM.data);
  tmPoll();
}

Object.assign(ACTS, {
  'tm-play': () => {
    if (TM.playing) { tmStop(); return tmRender(); }
    if (!TM.data || !TM.data.events.length) return;
    if (tmAtEnd()) TM.step = -1;
    tmStart(); tmRender();
  },
  'tm-speed': (b) => { TM.speed = Number(b.dataset.v) || 1; if (TM.playing) tmStart(); tmRender(); },
  'tm-tab': (b) => { TM.tab = b.dataset.v; tmRender(); },
  'tm-open': (b) => {
    const id = b.dataset.id;
    if (/^BD-/.test(id)) return ACTS['bd-open'](b);
    if (flInLoop()) return flOpenJob(id); // 回环进对话式任务页（D2）
    agView('jobs');
    FL.open = id;
    renderFlowJobs();
    return loadFlowJob(id);
  },
});
