'use strict';
// 单子详情、看板汇总、派单预览用的纯函数：只吃数据、吐文字 / 数字，不碰页面。
// 测试：remote/test/jobview.test.js（用 require 直接跑）。

// 执行者回复的第一段：去掉 Markdown 记号，最多 max 字
function jvFirstPara(text, max = 160) {
  const paras = String(text || '').replace(/\r/g, '').split(/\n\s*\n/).map((p) => p
    .replace(/```[\s\S]*?(```|$)/g, ' ')
    .replace(/^\s{0,3}#{1,6}\s.*$/gm, '') // 标题行整行不要
    .replace(/^\s{0,3}(>\s?|[-*+]\s+|\d+[.)]\s+)/gm, '')
    .replace(/\*\*|__|`/g, '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\s+/g, ' ').trim()).filter(Boolean);
  const p = paras[0] || '';
  const chars = Array.from(p);
  return chars.length > max ? chars.slice(0, max - 1).join('') + '…' : p;
}

// 过程记录：「[hh:mm:ss] 文字」一行一步
function jvSteps(log) {
  return String(log || '').split('\n').map((l) => l.trimEnd()).filter(Boolean).map((l) => {
    const m = /^\[([\d:]+)\]\s?(.*)$/.exec(l);
    return m ? { t: m[1], x: m[2] } : { t: '', x: l };
  });
}

const jvDur = (secs) => !(secs > 0) ? '' : secs < 60 ? Math.round(secs) + ' 秒' : secs < 3600 ? Math.round(secs / 60) + ' 分钟' : (secs / 3600).toFixed(1) + ' 小时';
const jvTok = (n) => n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'k' : String(n);
const jvUsd = (n) => '$' + (n >= 100 ? n.toFixed(0) : n >= 0.01 || n === 0 ? n.toFixed(2) : n.toFixed(4));

// 过程一行：共 N 步 · 用时 · 花费 · tokens（取不到的项不写）
function jvProcess(d, now = Date.now()) {
  const parts = [];
  const n = jvSteps(d.log).length;
  if (n) parts.push('共 ' + n + ' 步');
  if (d.startedAt) { const s = ((d.endedAt || now) - d.startedAt) / 1000; const t = jvDur(s); if (t) parts.push((d.endedAt ? '用时 ' : '已做 ') + t); }
  if (typeof d.cost === 'number' && Number.isFinite(d.cost)) parts.push('花费 ' + jvMoney(d.cost, d.costCur)); // 网关单 costCur = 'CNY'（D24）
  const tok = d.tok ? (d.tok.in || 0) + (d.tok.out || 0) : 0;
  if (tok > 0) parts.push(jvTok(tok) + ' tokens');
  return parts.join(' · ');
}

// 网关请求时间线（C8）：后端给 d.gatewayTrace = { rows, summary, truncated?, total?, live? } 和 d.gatewayShare（0–1）
const JV_ERR = { rate: '限流', upstream: '上游出错', timeout: '超时', auth: '认证失败', client: '请求被拒', budget: '额度用完', cancel: '取消', other: '其它错误' };
const jvMs = (ms) => ms == null ? '—' : ms < 1000 ? Math.round(ms) + ' ms' : ms < 60000 ? (ms / 1000).toFixed(1) + ' 秒' : jvDur(ms / 1000);
const jvClock = (ms) => { const s = Math.max(0, Math.round(ms / 1000)); return '+' + Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };
function jvTrace(d, now = Date.now()) {
  const tr = d && d.gatewayTrace;
  if (!tr || !tr.summary || !Array.isArray(tr.rows)) return null;
  const s = tr.summary, rows = tr.rows;
  const head = ['网关请求 ' + s.requests + ' 次'];
  const share = typeof d.gatewayShare === 'number' ? d.gatewayShare : null;
  if (share !== null) head.push('等模型占 ' + Math.round(share * 100) + '%');
  if (s.ttfbP50 != null) head.push('首字节中位 ' + jvMs(s.ttfbP50));
  const errs = Object.entries(s.errors || {}).filter(([, n]) => n > 0).map(([k, n]) => (JV_ERR[k] || k) + ' ' + n + ' 次');
  if (errs.length) head.push(errs.join('、'));
  const switches = rows.reduce((n, r) => n + (r.switches || 0), 0);
  if (switches) head.push('换家 ' + switches + ' 次');
  // 一句判断：用时够长才说，免得刚开跑就下结论
  const has = (n) => typeof n === 'number' && Number.isFinite(n);
  const ended = has(d.endedAt) ? d.endedAt : null;
  const ran = has(d.startedAt) ? ((ended ?? now) - d.startedAt) : 0;
  let hint = '';
  if (share !== null && ran >= 120000) {
    if (share >= 0.6) hint = '大部分时间在等模型回复' + ((s.errors || {}).rate ? '，其中被限流 ' + s.errors.rate + ' 次' : '') + '：慢在模型这边。';
    else if (share <= 0.3) hint = '大部分时间没在等模型：多半是本地命令（测试、安装、构建）在跑或卡住。';
  }
  // 时间轴：从开跑（没有就用第一次请求）到结束（没结束就到现在）
  const first = has(s.firstAt) ? s.firstAt : now;
  const start = Math.min(has(d.startedAt) ? d.startedAt : first, first);
  const last = has(s.lastAt) ? s.lastAt : start;
  const end = Math.max(last, ended ?? (tr.live ? now : last));
  const span = Math.max(1, end - start);
  const bars = rows.map((r) => ({ left: Math.min(100, (r.t - start) / span * 100), width: Math.max(0.4, Math.min(100, r.elapsedMs / span * 100)), kind: r.errKind ? (r.errKind === 'rate' || r.errKind === 'budget' ? 'warn' : 'bad') : 'ok' }));
  const list = rows.map((r) => ({
    at: jvClock(r.t - start),
    who: [r.provider, r.model].filter(Boolean).join(' / ') || '—',
    status: r.status, ttfb: jvMs(r.ttfbMs), took: jvMs(r.elapsedMs),
    tok: jvTok((r.input || 0) + (r.output || 0) + (r.cacheRead || 0) + (r.cacheWrite || 0)),
    amount: r.amount == null ? '' : '¥' + (r.amount >= 1 ? r.amount.toFixed(2) : r.amount.toFixed(4)), // 网关按人民币计价（D24 核对过）
    err: r.errKind ? (JV_ERR[r.errKind] || r.errKind) : '', peak: r.peak === true, slow: false,
  }));
  if (s.slowest != null && !tr.truncated && list[s.slowest]) list[s.slowest].slow = true;
  const more = tr.truncated ? '只列最近 ' + rows.length + ' 次（共 ' + tr.total + ' 次）' : '';
  return { head: head.join(' · '), hint, bars, list, more, live: !!tr.live };
}
function jvTraceHtml(d, esc) {
  const t = jvTrace(d);
  if (!t) return '';
  return `<details class="jv-more jv-trace" data-k="trace"><summary>${esc(t.head)}${t.live ? '（实时）' : ''}</summary>
    ${t.hint ? `<p class="small">${esc(t.hint)}</p>` : ''}
    <div class="jv-trace-bar" aria-hidden="true">${t.bars.map((b) => `<i class="${b.kind}" style="left:${b.left.toFixed(2)}%;width:${b.width.toFixed(2)}%"></i>`).join('')}</div>
    <div class="jv-trace-tbl"><table><thead><tr><th>时刻</th><th>哪家 / 模型</th><th>状态</th><th>首字节</th><th>耗时</th><th>tokens</th><th>花费</th><th></th></tr></thead><tbody>
    ${t.list.map((r) => `<tr${r.err ? ' class="err"' : ''}><td>${esc(r.at)}</td><td>${esc(r.who)}</td><td>${esc(String(r.status))}</td><td>${esc(r.ttfb)}</td><td>${r.slow ? '<b>' + esc(r.took) + '</b>' : esc(r.took)}</td><td>${esc(r.tok)}</td><td>${esc(r.amount)}${r.peak ? ' <span class="muted">高峰</span>' : ''}</td><td>${esc(r.err)}</td></tr>`).join('')}
    </tbody></table></div>${t.more ? `<p class="small muted">${esc(t.more)}</p>` : ''}</details>`;
}

// 单子、信号卡片、根因库查询共用。原文可能来自外部信号，只当纯文本展示。
const jvCauseNames = { env: '环境', logic: '逻辑', spec: '需求', test: '测试', dep: '依赖', config: '配置',
  perf: '性能', security: '安全', ui: '界面', other: '其他', unknown: '未分类' };
function jvRootCauses(rows, esc, similar = true) {
  if (!rows?.length) return '';
  const short = s => {
    const text = Array.from(s.replace(/\s+/g, ' ').trim());
    return esc(text.length > 60 ? text.slice(0, 59).join('') + '…' : text.join(''));
  };
  const date = t => new Date(t + 8 * 3600e3).toISOString().slice(0, 10);
  const items = (similar ? rows.slice(0, 3) : rows).map(r => {
    const source = r.source === 'lesson' ? '归档教训' : r.source === 'signal' ? '信号' : r.source === 'review' ? '审查' : '验收';
    const meta = [date(r.t), source, jvCauseNames[r.category], r.repo, r.job, r.root && r.root !== r.job && '链首 ' + r.root].filter(Boolean);
    const fix = r.fix && r.fix !== r.symptom ? r.fix : '';
    const signal = [r.signalKind, r.firstAt && '首次 ' + date(r.firstAt), r.fixAt && '修好 ' + date(r.fixAt), r.goneAt && '确认消失 ' + date(r.goneAt)].filter(Boolean);
    return `<details class="jv-more" data-k="cause-${esc(r.id)}">
      <summary>${r.source === 'lesson' ? '归档教训 · ' : ''}${short(r.symptom.replace(/^验收「[^」]*」曾挂在：/, ''))}${fix ? ' → ' + short(fix) : ''}${r.commit ? ' <code>' + esc(r.commit.slice(0, 8)) + '</code>' : ''}</summary>
      <p class="small muted">${esc(meta.join(' · '))}${signal.length ? '<br>' + esc(signal.join(' · ')) : ''}</p>
      <pre class="fl-pre">${esc(r.symptom)}</pre>${fix ? '<p class="rl-text">' + esc(fix) + '</p>' : ''}
      ${r.commit ? '<p class="small">提交 <code>' + esc(r.commit) + '</code></p>' : ''}
      ${r.files?.length ? '<pre class="fl-pre">' + esc(r.files.join('\n')) + '</pre>' : ''}</details>`;
  });
  return `<section class="jv-causes">${similar ? '<b>以前类似的问题</b>' : ''}${items.join('')}</section>`;
}

// 改动合计
function jvChange(files) {
  const L = files || [];
  return { n: L.length, add: L.reduce((s, f) => s + (f.add || 0), 0), del: L.reduce((s, f) => s + (f.del || 0), 0) };
}

// 一句结论：状态说人话 + 回复第一段。stName：状态 → 中文（页面传 FL_ST 的名字）
const JV_SAY = { awaiting: '等你批准', conflict: '和别的改动撞了，合不进去', applied: '已合并', done: '做完了', failed: '没做成',
  rejected: '已拒绝', cancelled: '已取消', batched: '已和别的小单合成一单' };
function jvVerdict(d, stName = (s) => s) {
  const head = JV_SAY[d.status] || stName(d.status) || d.status || '';
  const para = jvFirstPara(d.answer);
  const err = d.status === 'failed' && d.error ? jvFirstPara(d.error, 120) : '';
  // from：结论文字出自哪里（error = 报错原文已放进结论，页面就不再重复显示报错）
  return { head, text: err || para, from: err ? 'error' : para ? 'answer' : '' };
}

// ---------------------------------------------------------------- 看板
const JV_TERMINAL = new Set(['done', 'cancelled']);
function jvBoardSummary(list) {
  const L = (list || []).filter((t) => t.status !== 'cancelled');
  const c = (s) => L.filter((t) => t.status === s).length;
  const sum = (k) => L.reduce((s, t) => s + (t.cost && Number.isFinite(t.cost[k]) ? t.cost[k] : 0), 0);
  const amount = sum('amount'), cny = sum('cny');
  return { doing: c('doing'), review: c('review'), stuck: L.filter((t) => t.status === 'blocked' || (t.fused && !JV_TERMINAL.has(t.status))).length,
    triage: c('triage'), done: c('done'), total: L.length, amount, usd: amount - cny, cny };
}
// D24 花费的币种：网关单按人民币记（网关价目是元 / 百万 token），其余按 API 标价估成美元。两种都有时分开写，不相加
function jvMoney(n, cur) {
  return (cur === 'CNY' ? '¥' : '$') + (n >= 100 ? n.toFixed(0) : n >= 0.01 || n === 0 ? n.toFixed(2) : n.toFixed(4));
}
function jvMoneyPair(usd, cny) {
  const parts = [usd > 1e-9 || !(cny > 1e-9) ? jvMoney(Math.max(0, usd || 0)) : '', cny > 1e-9 ? jvMoney(cny, 'CNY') : ''];
  return parts.filter(Boolean).join(' + ');
}

// 谁在忙：按指派人汇总进行中的单。who(t) 给出显示名
function jvCrew(list, who) {
  const by = new Map();
  for (const t of list || []) {
    if (t.status !== 'doing') continue;
    const k = who(t);
    if (!by.has(k)) by.set(k, []);
    by.get(k).push(t.id);
  }
  return [...by.entries()].map(([name, ids]) => ({ name, ids, text: '在做 ' + ids.slice(0, 2).join('、') + (ids.length > 2 ? ' 等 ' + ids.length + ' 张' : '') }));
}

// 依赖：子单写属于谁；父单写子单完成几张（已取消的子单不算）
function jvDeps(t, list) {
  const out = [];
  if (t.parent) {
    const p = (list || []).find((k) => k.id === t.parent), name = p ? Array.from(p.title || '') : [];
    out.push('属于 ' + t.parent + (name.length ? '「' + name.slice(0, 10).join('') + (name.length > 10 ? '…' : '') + '」' : ''));
  }
  const kids = (list || []).filter((k) => k.parent === t.id && k.status !== 'cancelled');
  if (kids.length) out.push('子单 ' + kids.filter((k) => k.status === 'done').length + '/' + kids.length + ' 完成');
  return out;
}

// ---------------------------------------------------------------- 派单预览
const JV_LV = { light: '轻档', mid: '中档', heavy: '重档', vision: '看图档' };
function jvPickLine(r, name = (m) => m) {
  if (!r) return '';
  if (!r.auto) return r.model ? '指定：' + name(r.model) : '';
  if (!r.model) return '自动：用这家的默认模型';
  const parts = ['自动：' + name(r.model) + (JV_LV[r.level] ? ' · ' + JV_LV[r.level] : '')];
  const e = r.estimate;
  if (e && (e.cost || e.mins)) {
    if (e.cost) parts.push('一般 ' + (e.cost[1] < 0.01 ? '不到 $0.01' : e.cost[0] === e.cost[1] ? jvUsd(e.cost[0]) : jvUsd(e.cost[0]) + '–' + jvUsd(e.cost[1]).slice(1)));
    if (e.mins) parts.push((e.mins[0] === e.mins[1] ? e.mins[0] : e.mins[0] + '–' + e.mins[1]) + ' 分钟');
    parts.push('按近 30 天 ' + e.n + ' 张同类单');
  } else if (e && e.why) parts.push(e.why);
  return parts.join(' · ');
}

// ---- 改动审阅（借鉴排期第 5 批 C1 / C2）：补丁拆行、并排配对、语法高亮。页面渲染在 flow.js 的 flDiffHtml ----
const jvEsc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// FNV-1a 32 位：「已看」记的是某文件那段差异的指纹，差异变了勾自动失效
function jvHash(s) {
  let h = 0x811c9dc5;
  s = String(s);
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16).padStart(8, '0');
}
// 补丁逐行标注：c = h（文件头）/ at（@@）/ add / del / ctx / meta（\ No newline）；
// ln = 批注用的行号（新增和上下文按新文件，删掉的按旧文件）；hunk 全局序号，连续选行只能在同一块里。
// 块内按 + / - 判断，不会把删掉的「-- 注释」误当成文件头。gitPath 把 "a/\344…" 这类带引号的路径还原。
function jvDiffRows(patch, gitPath, max = 3000) {
  const gp = gitPath || ((s) => String(s || '').replace(/\t$/, ''));
  const strip = (p, side) => p === '/dev/null' ? '' : p.replace(side === 'a' ? /^a\// : /^b\//, '');
  const all = String(patch || '').split('\n');
  const rows = [], files = [];
  let cur = null, file = '', aPath = '', inHunk = false, hunk = -1, o = 0, n = 0, oLeft = 0, nLeft = 0;
  all.slice(0, max).forEach((raw, i) => {
    const r = { i, raw, c: 'h', ln: null, side: '', hunk: -1 };
    const prev = rows[rows.length - 1];
    if (inHunk && !raw.startsWith('diff ') && !raw.startsWith('@@')) {
      // 按 @@ 里的行数走完这一块：块里的「--- / +++」是内容，不是文件头
      r.hunk = hunk;
      if (raw.startsWith('\\')) r.c = 'meta';
      else if (raw.startsWith('+')) { r.c = 'add'; r.ln = r.n = n++; r.side = 'new'; nLeft--; if (cur) cur.add++; }
      else if (raw.startsWith('-')) { r.c = 'del'; r.ln = r.o = o++; r.side = 'old'; oLeft--; if (cur) cur.del++; }
      else { r.c = 'ctx'; r.ln = r.n = n++; r.o = o++; r.side = 'new'; oLeft--; nLeft--; }
      if (oLeft <= 0 && nLeft <= 0) inHunk = false;
    } else if (raw.startsWith('\\') && prev && prev.hunk >= 0) {
      r.c = 'meta'; r.hunk = prev.hunk; // 块最后一行后面的「\ No newline at end of file」
    } else if (raw.startsWith('@@')) {
      r.c = 'at'; inHunk = true; r.hunk = ++hunk;
      const m = raw.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
      if (m) { o = +m[1]; oLeft = m[2] === undefined ? 1 : +m[2]; n = +m[3]; nLeft = m[4] === undefined ? 1 : +m[4]; }
      else oLeft = nLeft = Infinity;
      if (oLeft <= 0 && nLeft <= 0) inHunk = false;
    } else {
      inHunk = false;
      if (raw.startsWith('diff ')) {
        file = ''; aPath = '';
        const m = /^diff --git a\/(\S+) b\/(\S+)$/.exec(raw); // 二进制文件没有 ---/+++，先按头行猜
        cur = { head: i, file: m && m[1] === m[2] ? m[2] : '', add: 0, del: 0, text: [] };
        files.push(cur);
      } else if (raw.startsWith('+++ ')) { file = strip(gp(raw.slice(4)), 'b') || aPath; if (cur) cur.file = file; } // 删掉的文件「+++ /dev/null」，行归到旧路径
      else if (raw.startsWith('--- ')) { aPath = strip(gp(raw.slice(4)), 'a'); if (cur && !cur.file) cur.file = aPath; }
    }
    r.file = file; r.fi = files.length - 1;
    if (cur) cur.text.push(raw);
    rows.push(r);
  });
  return {
    rows, cut: all.length > max,
    files: files.map((f) => ({ file: f.file, head: f.head, add: f.add, del: f.del, hash: jvHash(f.text.join('\n')) })),
  };
}
// 并排：块内连续的删 / 增按顺序左右配对，上下文两边都放；文件头和 @@ 占整行（{ full }）
function jvSplit(rows) {
  const out = [];
  let dels = [], adds = [];
  const flush = () => {
    for (let k = 0; k < Math.max(dels.length, adds.length); k++) out.push({ l: dels[k] || null, r: adds[k] || null });
    dels = []; adds = [];
  };
  for (const r of rows) {
    if (r.c === 'del') { if (adds.length) flush(); dels.push(r); }
    else if (r.c === 'add') adds.push(r);
    else if (r.c === 'ctx') { flush(); out.push({ l: r, r }); }
    else { flush(); out.push({ full: r }); }
  }
  flush();
  return out;
}
// 连续选行：同一文件、同一块；返回批注要用的起止和代码（删掉的行前面标出来）
function jvRange(rows, a, b) {
  const [lo, hi] = a <= b ? [a, b] : [b, a];
  const pick = rows.filter((r) => r.i >= lo && r.i <= hi);
  const first = rows.find((r) => r.i === lo), last = rows.find((r) => r.i === hi);
  if (!first || !last || first.hunk < 0 || first.hunk !== last.hunk || first.file !== last.file) return { error: '只能在同一个文件的同一段改动里连续选' };
  const body = pick.filter((r) => ['add', 'del', 'ctx'].includes(r.c));
  const fresh = body.filter((r) => r.side === 'new');
  const nums = (fresh.length ? fresh : body).map((r) => r.ln);
  const line = Math.min(...nums), end = Math.max(...nums);
  if (end - line > 50) return { error: '一次最多连续选 50 行' };
  return {
    i: lo, i2: hi, file: first.file, line, end, del: !fresh.length,
    code: body.map((r) => (r.c === 'del' ? '（删掉的行）' : '') + r.raw.slice(1)).join('\n').slice(0, 1200),
  };
}
const JV_LANG = { js: 'js', mjs: 'js', cjs: 'js', ts: 'js', tsx: 'js', jsx: 'js', json: 'json', css: 'css', html: 'html', htm: 'html', md: 'md', py: 'py', rs: 'rs', go: 'go', sh: 'sh', bash: 'sh', ps1: 'ps', psm1: 'ps' };
const JV_KW = {
  js: 'break case catch class const continue debugger default delete do else export extends finally for from function if import in instanceof let new of return static super switch this throw try typeof var void while with yield async await null undefined true false',
  json: 'true false null',
  py: 'and as assert async await break class continue def del elif else except False finally for from global if import in is lambda None nonlocal not or pass raise return True try while with yield self',
  rs: 'as async await break const continue crate else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while',
  go: 'break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var nil true false',
  sh: 'if then else elif fi for while do done case esac in function return local export exit',
  ps: 'if else elseif foreach for while do switch function param return try catch finally throw begin process end',
};
const jvLang = (file) => { const m = /\.([A-Za-z0-9]+)$/.exec(String(file || '')); return (m && JV_LANG[m[1].toLowerCase()]) || ''; };
const JV_RE = {};
function jvLexer(lang) {
  if (JV_RE[lang] !== undefined) return JV_RE[lang];
  const p = [];
  const dq = '"(?:[^"\\\\]|\\\\.)*"?', sq = "'(?:[^'\\\\]|\\\\.)*'?", bq = '`(?:[^`\\\\]|\\\\.)*`?';
  const num = '\\b(?:0[xX][0-9a-fA-F]+|\\d[\\d_]*(?:\\.\\d+)?(?:[eE][+-]?\\d+)?)\\b';
  if (['js', 'rs', 'go'].includes(lang)) p.push(['c', '\\/\\/.*|\\/\\*.*?(?:\\*\\/|$)']);
  if (['py', 'sh', 'ps'].includes(lang)) p.push(['c', '#.*']);
  if (lang === 'css') p.push(['c', '\\/\\*.*?(?:\\*\\/|$)']);
  if (lang === 'html' || lang === 'md') p.push(['c', '<!--.*?(?:-->|$)']);
  if (lang === 'md') p.push(['k', '^#{1,6}\\s.*'], ['s', '`[^`]*`']);
  else if (lang) {
    p.push(['s', lang === 'rs' ? dq : lang === 'js' || lang === 'go' ? dq + '|' + sq + '|' + bq : dq + '|' + sq]);
    if (lang === 'html') p.push(['k', '<\\/?[A-Za-z][\\w-]*|\\/?>']);
    if (lang === 'css') p.push(['n', '#[0-9a-fA-F]{3,8}\\b']);
    p.push(['n', num]);
    if (JV_KW[lang]) p.push(['k', '\\b(?:' + JV_KW[lang].split(' ').join('|') + ')\\b']);
  }
  return (JV_RE[lang] = p.length ? { re: new RegExp(p.map(([, s]) => '(' + s + ')').join('|'), 'g'), kinds: p.map(([k]) => k) } : null);
}
// 一行代码 → 转义过的 HTML，记号包 <i class="tk|ts|tc|tn">；认不出的语言或太长的行只转义
function jvHl(text, file) {
  text = String(text);
  const lx = text.length <= 400 && jvLexer(jvLang(file));
  if (!lx) return jvEsc(text);
  let out = '', at = 0, m;
  lx.re.lastIndex = 0;
  while ((m = lx.re.exec(text))) {
    if (!m[0]) { lx.re.lastIndex++; continue; }
    const k = lx.kinds[m.slice(1).findIndex((g) => g !== undefined)];
    out += jvEsc(text.slice(at, m.index)) + '<i class="t' + k + '">' + jvEsc(m[0]) + '</i>';
    at = m.index + m[0].length;
  }
  return out + jvEsc(text.slice(at));
}

// 主控对话里连续的工具调用合成一张卡（第 6 批 C7）：msgs = [{ text, tool }]，按工具名归类计数
const JV_TOOL_KIND = [
  ['read', '看了 {n} 个文件', /^(read|view_file|view|open|cat|read_file|list_dir|ls)$/i],
  ['search', '搜索 {n} 次', /^(grep|glob|search|grep_search|find|find_by_name|codebase_search|websearch|webfetch)$/i],
  ['run', '执行 {n} 条命令', /^(bash|run|run_command|shell|exec|powershell|command)$/i],
  ['dispatch', '派单 {n} 次', /^dispatch$/],
  ['look', '查进度 {n} 次', /^(job_status|status|wait|jobs|list_jobs|board|summary)$/],
];
function jvToolSum(msgs) {
  const cnt = {};
  let denied = 0;
  for (const m of msgs || []) {
    const t = String((m && m.tool) || ''), x = String((m && m.text) || '');
    // 反重力主控一次调用记两行（开始 + 「· 完成 / 已读 / 失败 / 已拒绝」）外加权限审计行（含「· 规则 」）：只数开始那行，拒绝看结束行
    if (/ · 已拒绝$/.test(x)) { denied++; continue; }
    if (/ · (完成|已读|失败)$/.test(x) || / · 规则 /.test(x)) continue;
    const k = (JV_TOOL_KIND.find(([, , re]) => re.test(t)) || ['other'])[0];
    cnt[k] = (cnt[k] || 0) + 1;
  }
  const label = (k) => k === 'other' ? '其它 ' + cnt[k] + ' 步' : JV_TOOL_KIND.find((x) => x[0] === k)[1].replace('{n}', cnt[k]);
  const keys = [...JV_TOOL_KIND.map((x) => x[0]), 'other'].filter((k) => cnt[k]);
  return { text: keys.map(label).join(' · '), denied, n: (msgs || []).length, counted: keys.reduce((s, k) => s + cnt[k], 0), kinds: keys };
}

// Markdown 预览（第 7 批 C9）：先整体转义再排版，不认原始 HTML；链接只认 http(s)，图片和相对链接只显示路径文字
function jvMarkdown(src, depth = 0) {
  const e = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const inline = (s) => String(s).split(/(`+[^`\n]*?`+)/).map((part, k) => {
    if (k % 2) return '<code>' + e(part.replace(/^`+|`+$/g, '')) + '</code>';
    let t = e(part);
    t = t.replace(/!\[([^\]]*)\]\(([^)\s]+)[^)]*\)/g, (m, alt, url) => `<span class="md-path">[图片：${alt || url}]</span>`);
    t = t.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+&quot;.*?&quot;)?\)/g, (m, txt, url) =>
      /^https?:\/\//i.test(url) ? `<a href="${url}" target="_blank" rel="noopener noreferrer">${txt}</a>` : `${txt}<span class="md-path">（${url}）</span>`);
    t = t.replace(/\*\*([^*\n]+)\*\*|__([^_\n]+)__/g, (m, a, b) => `<strong>${a || b}</strong>`);
    t = t.replace(/(^|[^*\w])\*([^*\s][^*\n]*?)\*(?!\w)/g, '$1<em>$2</em>');
    t = t.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
    return t;
  }).join('');
  if (depth > 8) return `<p>${inline(src)}</p>`;
  const lines = String(src ?? '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([\w+#.-]*)/, HEAD = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/, HR = /^ {0,3}([-*_])(\s*\1){2,}\s*$/;
  const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/, QUOTE = /^ {0,3}>/;
  const SEP = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
  const isTable = (k) => lines[k].includes('|') && k + 1 < lines.length && lines[k + 1].includes('|') && SEP.test(lines[k + 1]);
  const starts = (k) => FENCE.test(lines[k]) || HEAD.test(lines[k]) || HR.test(lines[k]) || QUOTE.test(lines[k]) || ITEM.test(lines[k]) || isTable(k);
  const cells = (l) => l.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
  let i = 0;
  while (i < lines.length) {
    const l = lines[i];
    let m;
    if (!l.trim()) { i++; continue; }
    if ((m = FENCE.exec(l))) {
      const mark = m[1], body = [];
      i++;
      while (i < lines.length && !(lines[i].trim().startsWith(mark[0].repeat(mark.length)) && !lines[i].trim().slice(mark.length).trim())) body.push(lines[i++]);
      i++;
      out.push(`<pre class="md-code"${m[2] ? ` data-lang="${e(m[2])}"` : ''}><code>${e(body.join('\n'))}</code></pre>`);
      continue;
    }
    if ((m = HEAD.exec(l))) { out.push(`<h${m[1].length}>${inline(m[2])}</h${m[1].length}>`); i++; continue; }
    if (HR.test(l)) { out.push('<hr>'); i++; continue; }
    if (QUOTE.test(l)) {
      const body = [];
      while (i < lines.length && lines[i].trim() && QUOTE.test(lines[i])) body.push(lines[i++].replace(/^ {0,3}> ?/, ''));
      out.push(`<blockquote>${jvMarkdown(body.join('\n'), depth + 1)}</blockquote>`);
      continue;
    }
    if (isTable(i)) {
      const head = cells(l), aligns = cells(lines[i + 1]).map((c) => (/^:-+:$/.test(c) ? 'center' : /-+:$/.test(c) ? 'right' : ''));
      const al = (k) => (aligns[k] ? ` style="text-align:${aligns[k]}"` : '');
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) rows.push(cells(lines[i++]));
      out.push(`<div class="md-table"><table><thead><tr>${head.map((c, k) => `<th${al(k)}>${inline(c)}</th>`).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${head.map((x, k) => `<td${al(k)}>${inline(r[k] ?? '')}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`);
      continue;
    }
    if ((m = ITEM.exec(l))) {
      const base = m[1].length, ordered = /\d/.test(m[2]), items = [];
      const first = ordered ? Number.parseInt(m[2], 10) : 1;
      while (i < lines.length) {
        const im = ITEM.exec(lines[i]);
        if (!im || im[1].length !== base || /\d/.test(im[2]) !== ordered) break;
        const sub = [];
        let text = im[3];
        i++;
        // 续行：比这一项缩进深的行（含嵌套列表）；空行后还缩进的也算
        while (i < lines.length) {
          const x = lines[i];
          if (!x.trim()) { if (i + 1 < lines.length && /^\s+/.test(lines[i + 1]) && (lines[i + 1].match(/^\s*/)[0].length > base)) { sub.push(''); i++; continue; } break; }
          const ind = x.match(/^\s*/)[0].length;
          if (ind <= base && (ITEM.test(x) || starts(i))) break;
          if (ind <= base && !sub.length) { text += ' ' + x.trim(); i++; continue; }
          if (ind <= base) break;
          sub.push(x.slice(Math.min(ind, base + 2)));
          i++;
        }
        const task = /^\[( |x|X)\]\s+/.exec(text);
        const lead = task ? `<input type="checkbox" disabled${task[1] !== ' ' ? ' checked' : ''}> ` + inline(text.slice(task[0].length)) : inline(text);
        items.push(`<li${task ? ' class="md-task"' : ''}>${lead}${sub.length ? jvMarkdown(sub.join('\n'), depth + 1) : ''}</li>`);
      }
      out.push(ordered ? `<ol${first !== 1 ? ` start="${first}"` : ''}>${items.join('')}</ol>` : `<ul>${items.join('')}</ul>`);
      continue;
    }
    const para = [];
    while (i < lines.length && lines[i].trim() && (!para.length || !starts(i))) para.push(lines[i++]);
    out.push(`<p>${para.map((x, k) => inline(x.trim()) + (k < para.length - 1 ? (/ {2,}$/.test(x) ? '<br>' : ' ') : '')).join('')}</p>`);
  }
  return out.join('\n');
}

if (typeof module === 'object' && module.exports) module.exports = { jvFirstPara, jvSteps, jvProcess, jvTrace, jvTraceHtml, jvRootCauses, jvChange, jvVerdict, jvBoardSummary, jvMoney, jvMoneyPair, jvCrew, jvDeps, jvPickLine, jvHash, jvDiffRows, jvSplit, jvRange, jvLang, jvHl, jvToolSum, jvMarkdown };
