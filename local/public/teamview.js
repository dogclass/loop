'use strict';
// 队伍视图的纯函数：吃 /flow/team 的数据，算布局和「第 i 步时」的样子，不碰页面。
// 测试：remote/test/teamview.test.js（用 require 直接跑）。

const TV_WHO = { lead: 'Claude 主控', me: '你', sys: '系统', worker: '执行机', codex: 'Codex', opencode: 'OpenCode', agy: '反重力',
  claude: 'Claude', cursor: 'Cursor', grok: 'Grok' };
const TV_IMG = { lead: 'img/team/lead.jpg', codex: 'img/team/codex.jpg', opencode: 'img/team/opencode.jpg', agy: 'img/team/agy.jpg', claude: 'img/team/claude.jpg', worker: 'img/team/worker.jpg' };
const TV_KIND = { assign: '指派', report: '汇报', review: '审查', dm: '私信', sys: '系统' };
const TV_STAGE = { W: 960, crewTop: 216, crewAnchor: 430, laneTop: 470, cardTop: 506 };
const tvName = (k) => (Object.hasOwn(TV_WHO, k) ? TV_WHO[k] : k || '');
// 头像：画过的用自己的；以后接进来的新执行者（火山、百炼、语音视频……）共用一个通用机器人，按名字转个色相区分；
// 「你」和「系统」不是机器人，用字。机器人代表执行者，不代表模型：换模型只换牌子下面那行字。
function tvAvatar(k) {
  if (!k || k === 'me' || k === 'sys') return null;
  if (Object.hasOwn(TV_IMG, k)) return { src: TV_IMG[k], hue: 0 };
  let h = 0;
  for (const ch of String(k)) h = (h * 31 + ch.codePointAt(0)) % 360;
  return { src: 'img/team/generic.jpg', hue: 30 + (h % 300) }; // 避开 0 附近，和原色的通用机器人也分得开
}

// 范围起点（按北京时间算日历：本机时钟可能不是北京时区）：今天 = 今天零点；近 7 天 = 往回 7×24 小时；本月 = 1 号零点
const TV_TZ = 8 * 3600e3;
function tvSince(range, now) {
  const d = new Date(now + TV_TZ), y = d.getUTCFullYear(), m = d.getUTCMonth();
  if (range === 'week') return now - 7 * 86400e3;
  if (range === 'month') return Date.UTC(y, m, 1) - TV_TZ;
  return Date.UTC(y, m, d.getUTCDate()) - TV_TZ;
}

// 某一时刻单子的状态：时间线里最后一个不晚于 T 的点；那时还没建就是 null
function tvStateAt(item, T) {
  if (item.createdAt > T) return null;
  let p = null;
  for (const x of item.timeline || []) { if (x.t <= T) p = x; else break; }
  return p || { t: item.createdAt, s: 'todo', who: '' };
}

// 依赖层：最长上游链的长度（有环就按已算到的层截住）
function tvDepth(items, edges) {
  const up = new Map(items.map((it) => [it.id, []]));
  for (const e of edges || []) if (up.has(e.to) && up.has(e.from)) up.get(e.to).push(e.from);
  const depth = new Map(), busy = new Set();
  const go = (id) => {
    if (depth.has(id)) return depth.get(id);
    if (busy.has(id)) return 0;
    busy.add(id);
    const d = up.get(id).reduce((m, u) => Math.max(m, go(u) + 1), 0);
    busy.delete(id); depth.set(id, d);
    return d;
  };
  for (const it of items) go(it.id);
  // 有环时中间会空出层：按用到的层重新编号
  const used = [...new Set(depth.values())].sort((a, b) => a - b);
  for (const [id, d] of depth) depth.set(id, used.indexOf(d));
  return depth;
}

// 布局：卡片按依赖层从左到右；一层的卡多就多占几列。超过 18 张用紧凑卡片。
// avail = 舞台能用的宽度（默认按设计稿 960）；层比列多时舞台变宽、横向滚动
function tvLayout(data, avail = TV_STAGE.W) {
  const items = data.items || [], edges = data.edges || [];
  const compact = items.length > 18;
  const Wa = Math.max(480, Math.floor(avail));
  const gap = compact ? 18 : 36, minCol = compact ? 200 : 250, maxCol = compact ? 260 : 300;
  const fit = Math.max(1, Math.floor((Wa + gap) / (minCol + gap)));
  const colW = Math.min(maxCol, Math.floor((Wa - (fit - 1) * gap) / fit)), stride = colW + gap, cardW = colW - 20;
  const cardH = compact ? 58 : 92, rowH = compact ? 66 : 102;
  // 有上下游的单一块，按层左 → 右；没有上下游的放下面一块铺满宽度（不然几十张挤在第一层一列里）
  // 只认两头都在范围里的边：只剩一头的单没有线可画，不占分层区
  const ids = new Set(items.map((it) => it.id));
  const live = edges.filter((e) => e.from !== e.to && ids.has(e.from) && ids.has(e.to));
  const linked = new Set();
  for (const e of live) { linked.add(e.from); linked.add(e.to); }
  // 顺序都按「现在」算一次，回放时不跟着每一步换位置（不然卡片上下跳）
  // 要紧程度：执行中 / 等批准 2 > 排队 1 > 已结束 0
  const lastOf = (it) => it.timeline?.at(-1) || { s: 'todo', t: it.createdAt };
  const rank = (it) => { const s = lastOf(it).s; return s === 'run' || s === 'wait' ? 2 : s === 'todo' ? 1 : 0; };
  const at = (it) => lastOf(it).t || it.createdAt || 0;
  // 没有上下游的：要紧的排最上面，其次最近有动静的；往下翻是更早结束的
  const loose = items.filter((it) => !linked.has(it.id)).sort((a, b) => rank(b) - rank(a) || at(b) - at(a) || b.createdAt - a.createdAt);
  // 有上下游的：同一条链的单挨在一起（各层同一高度附近，线短不交叉）；有开着的链排上面，其次最近有动静的
  const root = new Map(items.map((it) => [it.id, it.id]));
  const find = (x) => { while (root.get(x) !== x) { root.set(x, root.get(root.get(x))); x = root.get(x); } return x; };
  for (const e of live) root.set(find(e.from), find(e.to));
  const grp = new Map();
  for (const it of items) {
    if (!linked.has(it.id)) continue;
    const g = grp.get(find(it.id)) || { rank: 0, at: 0 };
    g.rank = Math.max(g.rank, rank(it)); g.at = Math.max(g.at, at(it));
    grp.set(find(it.id), g);
  }
  const gOf = (it) => grp.get(find(it.id));
  const chain = items.filter((it) => linked.has(it.id)).sort((a, b) => {
    const ga = gOf(a), gb = gOf(b);
    return gb.rank - ga.rank || gb.at - ga.at || find(a.id).localeCompare(find(b.id)) || b.createdAt - a.createdAt;
  });
  const depth = tvDepth(chain, live);
  const nL = chain.length ? Math.max(...depth.values()) + 1 : 0;
  const lanes = Array.from({ length: nL }, (_, i) => ({ i, ids: [], cols: 1, title: i === 0 ? '起点 · 没有上游' : '第 ' + (i + 1) + ' 层' }));
  for (const it of chain) lanes[depth.get(it.id)].ids.push(it.id);
  // 每层只占一列：一层摆两列时，左列的线要横穿右列的卡，看着像 A → 旁边那张 → B（12-03 用户截图 BD-25 → BD-26 穿过 646pu9）。
  // 层里单多就往下排；默认范围「今天」单不多，宽的地方留给没上下游那块
  // 线更短：第 2 层起，每张卡按它上游所在行的平均值排（同一条链尽量同一高度），平了保持原顺序
  const rowOf = new Map(), ups = new Map();
  for (const e of live) { if (!ups.has(e.to)) ups.set(e.to, []); ups.get(e.to).push(e.from); }
  for (const l of lanes) {
    if (l.i > 0) {
      const bary = new Map(l.ids.map((id, k) => {
        const r = (ups.get(id) || []).filter((u) => rowOf.has(u)).map((u) => rowOf.get(u));
        return [id, [r.length ? r.reduce((s, v) => s + v, 0) / r.length : Infinity, k]];
      }));
      l.ids.sort((a, b) => bary.get(a)[0] - bary.get(b)[0] || bary.get(a)[1] - bary.get(b)[1]);
    }
    l.ids.forEach((id, k) => rowOf.set(id, Math.floor(k / l.cols)));
  }
  const pos = {};
  const place = (l, x, y) => {
    l.x = x; l.y = y; l.w = l.cols * stride - gap;
    l.ids.forEach((id, k) => { pos[id] = { x: x + 10 + (k % l.cols) * stride, y: y + 36 + Math.floor(k / l.cols) * rowH, w: cardW, h: cardH }; });
    return 36 + Math.max(1, Math.ceil(l.ids.length / l.cols)) * rowH;
  };
  // 两块谁在上：比各自最要紧的单（执行中 / 等批准 > 排队 > 已结束），更要紧的在上；一样要紧 → 分层在上（默认）；
  // 都已结束 → 最近有动静的在上
  const score = (list) => ({ rank: Math.max(0, ...list.map(rank)), at: Math.max(0, ...list.map(at)) });
  const cs = score(chain), ls = score(loose);
  const looseFirst = Boolean(nL && loose.length && (ls.rank > cs.rank || (ls.rank === 0 && cs.rank === 0 && ls.at > cs.at)));
  let y = TV_STAGE.laneTop, col = 0;
  const placeChain = () => {
    if (!nL) return;
    const cl = lanes.filter((l) => !l.loose); // 没上下游那块可能已经先放了，别再动它
    const h = Math.max(...cl.map((l) => place(l, 0, y)));
    for (const l of cl) { place(l, col * stride, y); l.h = h; col += l.cols; }
    y += h + 16;
  };
  const placeLoose = () => {
    if (!loose.length) return;
    const l = { i: nL, ids: loose.map((it) => it.id), cols: fit, loose: true, title: !nL ? '全部单 · 没有上下游' : looseFirst ? '正在动的 · 没有上下游' : '其余 · 没有上下游' };
    l.h = place(l, 0, y); lanes.push(l);
    y += l.h + 16;
  };
  if (looseFirst) { placeLoose(); placeChain(); } else { placeChain(); placeLoose(); }
  const W = Math.max(Wa, col * stride - gap);
  // 编队按可见宽度排（不跟着加宽的舞台跑），每人的牌子不超过间距
  const crew = [...(data.crew || []).map((c) => c.key), 'worker'];
  const crewX = {};
  crew.forEach((k, i) => { crewX[k] = Math.round(Wa * (2 * i + 1) / (2 * crew.length)); });
  const crewW = Math.min(200, Math.floor(Wa / crew.length) - 6);
  return { W, H: Math.max(y, TV_STAGE.laneTop + 40), compact, looseFirst, lanes, pos, crew, crewX, crewW, leadX: Math.round(Wa / 2) };
}

const tvOnTree = (lay, k) => k === 'lead' || Object.hasOwn(lay.crewX, k);
// 编队树上两点之间的路径（飞行消息用）
function tvTreePath(lay, a, b) {
  const p = (k) => (k === 'lead' ? [[lay.leadX, 180], [lay.leadX, 200]] : [[lay.crewX[k], TV_STAGE.crewTop], [lay.crewX[k], 200]]);
  return 'M' + [...p(a), ...p(b).reverse()].map((q) => q.join(' ')).join(' L');
}
function tvAnchor(lay, k) {
  return k === 'lead' ? { x: lay.leadX, y: 180 } : { x: lay.crewX[k], y: TV_STAGE.crewAnchor };
}

const TV_LOOK = { run: '执行中', wait: '等你', done: '完成', fail: '没做成', cancel: '取消' };

// 第 step 步（-1 = 开始前）时的整幅画面
function tvFrame(data, lay, step) {
  const ev = data.events || [], items = data.items || [], edges = data.edges || [];
  // 最后一步 = 现在（最后一条消息之后才开跑 / 变状态的单也要显示出来）；没有消息时开始前也是现在
  const T = step < 0 ? (ev.length ? data.since : data.now) : step >= ev.length - 1 ? Math.max(data.now, ev.at(-1).t) : ev[step].t;
  const cur = step >= 0 ? ev[step] : null;
  const st = new Map(items.map((it) => [it.id, tvStateAt(it, T)]));
  const ups = new Map(items.map((it) => [it.id, []]));
  for (const e of edges) if (ups.has(e.to)) ups.get(e.to).push(e.from);
  const ready = (id) => ups.get(id).every((u) => st.get(u)?.s === 'done');

  const cards = items.map((it) => {
    const s = st.get(it.id), p = lay.pos[it.id];
    if (!s) return { id: it.id, hidden: true, ...p };
    const look = s.s === 'todo' || !Object.hasOwn(TV_LOOK, s.s) ? (ready(it.id) ? 'open' : 'blocked') : s.s; // look 会进 class，只认这几种
    const label = look === 'open' ? (it.kind === 'job' ? '排队' : '待派') : look === 'blocked' ? '等依赖' : TV_LOOK[look] || look;
    const upIds = ups.get(it.id);
    return { id: it.id, kind: it.kind, title: it.title, look, label, who: s.who || '', ...p, hot: Boolean(cur && cur.item === it.id),
      deps: upIds.length ? '← ' + upIds.map((u) => (u.startsWith('BD-') ? u : u.slice(-4))).join(' ') : '',
      model: it.model || '', role: it.role || 'do', node: s.node || '' };
  });

  const links = [];
  for (const e of edges) {
    const a = lay.pos[e.from], b = lay.pos[e.to], sa = st.get(e.from), sb = st.get(e.to);
    if (!a || !b || !sa || !sb) continue;
    const ok = sa.s === 'done', x1 = a.x + a.w, y1 = a.y + a.h / 2, x2 = b.x, y2 = b.y + b.h / 2;
    links.push({ kind: ok ? (sb.s === 'done' ? 'dep-ok' : 'dep-flow') : 'dep-wait', ex: x2, ey: y2,
      d: `M${x1} ${y1} C${x1 + 28} ${y1}, ${x2 - 28} ${y2}, ${x2} ${y2}` });
  }
  for (const c of cards) {
    if (c.hidden || c.look !== 'run') continue;
    const tx = c.x + 34, ty = c.y;
    if (tvOnTree(lay, c.who)) {
      const a = tvAnchor(lay, c.who);
      links.push({ kind: c.who === 'lead' ? 'lead' : 'run', ex: tx, ey: ty, d: c.who === 'lead'
        ? `M${a.x + 60} 120 C${a.x + 250} 120, ${tx} ${ty - 160}, ${tx} ${ty}`
        : `M${a.x} ${a.y} C${a.x} ${a.y + 50}, ${tx} ${ty - 60}, ${tx} ${ty}` });
    }
    if (c.node) {
      const a = tvAnchor(lay, 'worker'), wx = c.x + c.w - 40;
      links.push({ kind: 'check', ex: wx, ey: ty, d: `M${a.x} ${a.y} C${a.x} ${a.y + 40}, ${wx} ${ty - 40}, ${wx} ${ty}` });
    }
  }

  const live = cards.filter((c) => !c.hidden);
  const crew = lay.crew.map((k) => {
    const mine = live.filter((c) => (k === 'worker' ? c.node && c.look === 'run' : c.who === k));
    const run = mine.filter((c) => c.look === 'run');
    let state = '待命', tone = 'idle';
    if (k === 'worker' && run.length) { state = '在 ' + run[0].node + ' 跑 ' + run.length + ' 张'; tone = 'check'; }
    else if (run.length) { state = (run.every((c) => c.role === 'review') ? '审查 ' : '执行 ') + run.map((c) => (c.kind === 'ticket' ? c.id : c.id.slice(-4))).slice(0, 2).join('、') + (run.length > 2 ? ' 等 ' + run.length + ' 张' : ''); tone = 'run'; }
    if (cur && cur.from === k && ['report', 'review'].includes(cur.kind)) { state = '刚交单'; tone = 'done'; }
    if (cur && k === 'worker' && cur.from === 'worker') { state = '验收通过'; tone = 'done'; }
    const chips = mine.filter((c) => c.look === 'run' || c.look === 'wait').slice(-2).map((c) => c.id);
    // 模型：正在跑的那张单用的（同一个执行者会换着模型跑）；没在跑就写最近一张的
    const runModel = run.find((c) => c.model)?.model;
    return { key: k, name: tvName(k), model: runModel || (data.crew || []).find((c) => c.key === k)?.model || (k === 'worker' ? (data.nodes || []).join('、') : ''),
      state, tone, active: Boolean(cur && (cur.from === k || cur.to === k)), chips, load: run.length };
  });
  const got = ev.slice(0, step + 1).filter((e) => e.to === 'lead').length;
  const leadRun = live.filter((c) => c.who === 'lead' && c.look === 'run').length;
  const lead = { state: (leadRun ? '自己在做 ' + leadRun + ' 张 · ' : '协调 · ') + '收件 ' + got, active: Boolean(cur && (cur.from === 'lead' || cur.to === 'lead')) };

  const n = (f) => live.filter(f).length;
  const settled = (it) => { const s = st.get(it.id); return s && ['wait', 'done', 'fail', 'cancel'].includes(s.s) && Number.isFinite(it.cost); };
  const cost = items.reduce((sum, it) => (settled(it) ? sum + it.cost : sum), 0);
  const cny = items.reduce((sum, it) => (settled(it) && Number.isFinite(it.cny) ? sum + it.cny : sum), 0); // D24：其中走网关（人民币）的部分
  // 总数不算取消的，和看板汇总一个口径
  const stats = { total: n((c) => c.look !== 'cancel'), done: n((c) => c.look === 'done'), run: n((c) => c.look === 'run'), wait: n((c) => c.look === 'wait'),
    open: n((c) => c.look === 'open'), blocked: n((c) => c.look === 'blocked'), fail: n((c) => c.look === 'fail'), cost, cny };

  const fly = cur && cur.from !== cur.to && tvOnTree(lay, cur.from) && tvOnTree(lay, cur.to)
    ? { kind: Object.hasOwn(TV_KIND, cur.kind) ? cur.kind : 'sys', label: TV_KIND[cur.kind] || '', path: tvTreePath(lay, cur.from, cur.to) } : null;
  return { T, cur, cards, links, crew, lead, stats, fly };
}

// 通讯：到第 step 步为止，最新的在上；tab = all / assign / report / review / dm
function tvFeed(data, step, tab = 'all', limit = 150) {
  // kind 会进 class，不认识的归「系统」
  const ev = (data.events || []).slice(0, step + 1).map((e, i) => ({ ...e, kind: Object.hasOwn(TV_KIND, e.kind) ? e.kind : 'sys', i }));
  const list = ev.filter((e) => tab === 'all' || e.kind === tab).reverse().slice(0, limit);
  return list.map((e) => ({ ...e, kindLabel: TV_KIND[e.kind] || e.kind, isNew: e.i === step, fromName: tvName(e.from), toName: tvName(e.to),
    hasPeople: Boolean(e.from && e.to) }));
}

// 身份色（AX 批 A3）：成员位 → 色位 0…n-1，分配后不变。增删、重排别的成员不影响已分配的；移除后色位放回去给新成员。
// prev：上次存的 { 成员: 色位 }；keys：现在的成员（按出场顺序）。返回新的 { 成员: 色位 }，调用方存回 localStorage
const TV_ID_N = 8;
function tvIdColors(prev, keys, n = TV_ID_N) {
  const out = {}, used = new Map();
  const want = [...new Set((keys || []).filter((k) => typeof k === 'string' && k))];
  const old = prev && typeof prev === 'object' ? prev : {};
  for (const k of want) {
    const v = old[k];
    if (Number.isInteger(v) && v >= 0 && v < n && !used.has(v)) { out[k] = v; used.set(v, 1); }
  }
  for (const k of want) {
    if (k in out) continue;
    let v = -1;
    for (let i = 0; i < n; i++) if (!used.has(i)) { v = i; break; }
    if (v < 0) { // 色位用完了（成员比色多）：挑用得最少的那个，同样少挑序号小的
      v = 0; for (let i = 1; i < n; i++) if ((used.get(i) || 0) < (used.get(v) || 0)) v = i;
    }
    out[k] = v; used.set(v, (used.get(v) || 0) + 1);
  }
  return out;
}

if (typeof module === 'object' && module.exports) module.exports = { TV_WHO, TV_IMG, TV_KIND, TV_STAGE, tvSince, tvName, tvAvatar, tvStateAt, tvDepth, tvLayout, tvTreePath, tvFrame, tvFeed, TV_ID_N, tvIdColors };
