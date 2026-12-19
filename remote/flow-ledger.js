'use strict';
const platform = require('./platform/index.js');
const fs = require('fs');
const path = require('path');
const { logLines } = require('./jsonfile.js');
const { category } = require('./flow-size.js');
const { modelRows } = require('./flow-month.js');
const { repoKey } = require('./flow-repo.js');
const { bj, ymd } = require('./time.js');

const DAY = 864e5;
const OPTIONS = ['ledger', 'localLedger', 'router', 'rework', 'cascade', 'idleAuto', 'learn', 'rules']; // 后续项在实现及测试就绪时登记
const RESULT = { applying: 'pending', applied: 'accepted', done: 'completed', awaiting: 'pending', conflict: 'conflict', failed: 'failed', rejected: 'rejected', cancelled: 'abandoned', batched: 'batched' };
const num = (n) => Number.isFinite(n) && n >= 0 ? n : null;
const tokenFields = ['in', 'out', 'cached'];
const quotaFields = ['five', 'week'];
const entries = ['desktop', 'mcp', 'feishu', 'schedule'];
const numbers = (obj, keys) => Object.fromEntries(keys.filter(k => num(obj?.[k]) !== null).map(k => [k, obj[k]]));
const optionState = (cfg) => Object.fromEntries(OPTIONS.map(k => [k, cfg?.autoOpt?.[k] !== false]));
// 名称只用已有的结构化字段；不接受路径、正文、账号 open_id 或形似凭据的值。
function label(s) {
  if (typeof s !== 'string' || !/^[\p{L}\d_.:/=[\],|-]{1,100}$/u.test(s) || /(?:^\/|ou_|on_|sk-|gh[pousr]_|github_pat_|eyJ|akia[0-9a-z]{16}|[a-z0-9_-]{48})/i.test(s)) return '';
  return s;
}
// 摘要只取首个非空行，先脱敏再截断，避免截断后的凭据前缀漏进账本。
function summary(raw) {
  const line = String(raw || '').trim().split(/[\r\n]/, 1)[0];
  if (/-----BEGIN .*PRIVATE KEY-----/.test(line)) return '***';
  return line
    .replace(/\x1b\[[\d;]*m/g, '').replace(/[\x00-\x1f\x7f]/g, ' ')
    .replace(/((?:\/home\/|\/Users\/|[A-Z]:[\\/]Users[\\/]))[^\\/\s]+/gi, '$1~')
    .replace(/~[a-z_][\w.-]*(?=\/)/gi, '~')
    .replace(/(https?:\/\/)[^\s/@]+@/gi, '$1***@')
    .replace(/\b(Bearer|Basic)\s+[^\s,;"']+/gi, '$1 ***')
    .replace(/(["']?(?:[\w-]*(?:token|secret|password|passwd|api[_-]?key|credential)|authorization)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1***')
    .replace(/(?:github_pat_|gh[pousr]_|sk[-_]|xox[a-z]-|xapp-|glpat-|hf_|npm_|AIza|AKIA|ASIA|eyJ|ou_|on_|t-)[a-zA-Z0-9._+/=-]+|[a-zA-Z0-9_+/=-]{24,}/g, '***')
    .replace(/\s+/g, ' ').trim().slice(0, 200);
}
function reworkStats(events) {
  const classes = new Map();
  for (const { cls, reason } of events) {
    if (!classes.has(cls)) classes.set(cls, { cls, n: 0, reasons: new Map() });
    const group = classes.get(cls);
    group.n++;
    group.reasons.set(reason, (group.reasons.get(reason) || 0) + 1);
  }
  return [...classes.values()].map(g => ({ ...g, reasons: [...g.reasons].sort((a, b) => b[1] - a[1]).slice(0, 5) }))
    .sort((a, b) => b.n - a.n);
}
function entryOf(j) {
  if (j.from === 'schedule' || j.from === 'auto') return 'schedule';
  if (j.from === 'feishu') return 'feishu'; // #63 飞书额度紧时转反重力建的单

  if (j.from === 'claude') return j.via === '飞书对话' ? 'feishu' : 'mcp';
  return 'desktop';
}

// 子单创建时继承父单的累计值，即使父单后来从 jobs.json 淘汰也能合账。
function chain(r, base) {
  const sum = (a, b) => num(b) === null || (base && num(a) === null) ? null : (a || 0) + b;
  const addFields = (field, keys) => Object.fromEntries(keys.map(k => [k, sum(base?.[field]?.[k], r[field][k])]));
  const execSecs = sum(base?.execSecs, r.execSecs);
  return { root: base?.root || r.id, createdAt: base?.createdAt || r.createdAt, segments: (base?.segments || 0) + 1,
    cost: sum(base?.cost, r.cost), tok: addFields('tok', tokenFields), quota: addFields('quota', quotaFields),
    ...(execSecs !== null ? { execSecs } : {}),
    reworks: (base?.reworks || 0) + r.reworks, redos: (base?.redos || 0) + r.redos,
    ...(r.cascadeUpgrades !== undefined ? { cascadeUpgrades: r.cascadeUpgrades } : {}),
    opt: [...new Set([...(base?.opt || []), ...r.opt])] };
}
function jobClass(j) {
  return label(j.pick?.cls) || label(category(j)) || category({ ...j, cwd: '' });
}
function segmentFields(j) {
  if (!j.segs?.length) return j.modelReq === undefined ? {} : { modelReq: label(j.modelReq), segs: [] };
  return { modelReq: label(j.modelReq), segs: j.segs.map(s => ({
    model: label(s.model), why: s.why, round: s.round, tok: numbers(s.tok, ['in', 'out', 'cache'])
  })) };
}
function jobRow(j, account, cost, at) {
  const result = j.cascadeNext || j.supersededBy ? 'continued' : j.reverted ? 'rejected' : RESULT[j.status];
  const upgrades = j.cascade?.upgrades ?? j.ledgerBase?.cascadeUpgrades;
  const r = { kind: 'job', id: label(j.id), repo: repoKey(j), ...(j.exam && { exam: true }), entry: entries.includes(j.entry) ? j.entry : entryOf(j), executor: label(j.executor),
    account: label(account), model: label(j.model), ...segmentFields(j), level: label(j.pick?.level || j.level), cls: jobClass(j),
    mode: j.mode === 'write' ? 'write' : 'read', createdAt: j.createdAt || j.startedAt || at, endedAt: j.endedAt || at,
    ...(j.verifyBaseMs != null && { verifyBaseMs: j.verifyBaseMs }),
    secs: Math.max(0, Math.round(((j.endedAt || at) - (j.startedAt || j.endedAt || at) - (j.verifyBaseMs || 0)) / 1000)),
    ...(num(j.execMs) !== null && { execSecs: Math.max(0, Math.round(j.execMs / 1000)) }),
    lines: Array.isArray(j.files) && j.files.every(f => !f.bin && num(f.add) !== null && num(f.del) !== null)
      ? j.files.reduce((n, f) => n + f.add + f.del, 0) : null,
    struggled: Boolean(j.struggled || j.verifyResult?.code || j.review?.verdict && j.review.verdict !== '通过'),
    ...(j.learnTrial ? { trial: j.learnTrial } : {}),
    result, parent: label(j.ledgerParent), tok: numbers(j.tok, tokenFields), cost: num(cost), quota: numbers(j.ledgerQuota, quotaFields),
    reworks: Math.max(0, (j.round || 1) - 1) + Number(j.ledgerStep === 'rework'), redos: Number(j.ledgerStep === 'redo'),
    ...(upgrades !== undefined ? { cascadeUpgrades: upgrades } : {}),
    ...(j.ledgerBase?.opt?.includes('learn') ? { learnedChain: true } : {}),
    opt: (j.opt || []).map(label).filter(Boolean) };
  const total = chain(r, j.ledgerBase);
  if (result === 'accepted') r.accepted = { ...total, at: j.appliedAt || at, secs: Math.max(0, ((j.appliedAt || at) - total.createdAt) / 1000) };
  return { r, total };
}
function group(rows, keysFor, modelPrice) {
  const groups = new Map();
  function add(key, r, last = true, cost = r.cost) {
    if (!groups.has(key)) groups.set(key, { key, n: 0, decided: 0, accepted: 0, cost: 0, priced: 0, tokens: 0, five: 0, measured: 0 });
    const g = groups.get(key);
    // cost 是美元估算；r.cny 是网关实付的人民币（只有队员统计会带上，带了才有 g.cny），两样分开累计，有其一就算「算得出价」
    const usd = num(cost) !== null, cny = num(r.cny) !== null;
    if (usd) g.cost += cost;
    if (cny) g.cny = (g.cny || 0) + r.cny;
    if (usd || cny) g.priced++;
    g.tokens += (r.tok.in || 0) + (r.tok.out || 0);
    if (!last) return;
    g.n++;
    if (num(r.quota.five) !== null) { g.five += r.quota.five; g.measured++; }
    if (r.mode === 'write' && ['accepted', 'failed', 'rejected', 'abandoned'].includes(r.result)) g.decided++;
    if (r.result === 'accepted') g.accepted++;
  }
  for (const r of rows) {
    if (modelPrice) {
      const last = r.segs?.at(-1)?.model ?? r.model;
      for (const part of modelRows(r)) {
        const cost = part === r ? r.cost : modelPrice(part);
        for (const key of keysFor(part)) add(key, part, part.model === last, cost);
      }
      continue;
    }
    if (keysFor) { for (const key of keysFor(r)) add(key, r); continue; }
    add('total', r); add('entry/' + r.entry, r); add('executor/' + r.executor, r);
    // 用户返工单本身没有重新降档；仍须把这段花费和最终接受计入级联链。
    const opt = r.cascadeUpgrades !== undefined && !r.opt.includes('cascade') ? [...r.opt, 'cascade'] : r.opt;
    const active = r.learnedChain ? [...new Set([...opt, 'learn'])] : opt;
    for (const k of active.length ? active : ['none']) add('opt/' + k, r);
  }
  return [...groups.values()];
}

// 两个 14 天窗口，以接受日归属。只比较同类别，按本期类别占比给基线加权。
function evaluate(rows, since, opt, end = since + 14 * DAY) {
  const changes = rows.filter(r => !r.exam && r.accepted && Array.isArray(r.accepted.opt));
  const before = changes.filter(r => r.accepted.at >= since - 14 * DAY && r.accepted.at < since && !r.accepted.opt.includes(opt));
  const after = changes.filter(r => r.accepted.at >= end - 14 * DAY && r.accepted.at < end && r.accepted.opt.includes(opt));
  const by = new Map(), byExec = new Map();
  const execOf = r => num(r.accepted.execSecs);
  for (const r of after) {
    if (!by.has(r.cls)) by.set(r.cls, { pre: [], post: [] });
    by.get(r.cls).post.push(r.accepted);
    const es = execOf(r);
    if (es !== null) {
      if (!byExec.has(r.cls)) byExec.set(r.cls, { pre: [], post: [] });
      byExec.get(r.cls).post.push(es);
    }
  }
  for (const r of before) {
    by.get(r.cls)?.pre.push(r.accepted);
    const es = execOf(r);
    if (es !== null) byExec.get(r.cls)?.pre.push(es);
  }
  const groups = [...by.values()].filter(g => g.pre.length);
  const n = groups.reduce((s, g) => s + g.post.length, 0), baseline = groups.reduce((s, g) => s + g.pre.length, 0);
  function metric(value) {
    let pre = 0, post = 0;
    for (const g of groups) {
      const a = g.pre.map(value), b = g.post.map(value);
      if ([...a, ...b].some(v => num(v) === null)) return { before: null, after: null, improvement: null };
      const mean = xs => xs.reduce((s, v) => s + v, 0) / xs.length;
      pre += mean(a) * b.length; post += mean(b) * b.length;
    }
    return { before: n ? pre / n : null, after: n ? post / n : null,
      improvement: !n ? null : pre ? (pre - post) / pre * 100 : post ? -100 : 0 };
  }
  function execMetric() {
    const valid = [...byExec.values()].filter(g => g.pre.length && g.post.length);
    const count = valid.reduce((s, g) => s + g.post.length, 0);
    if (!count) return { before: null, after: null, improvement: null };
    let pre = 0, post = 0;
    const mean = xs => xs.reduce((s, v) => s + v, 0) / xs.length;
    for (const g of valid) {
      pre += mean(g.pre) * g.post.length;
      post += mean(g.post) * g.post.length;
    }
    return { before: pre / count, after: post / count,
      improvement: pre ? (pre - post) / pre * 100 : post ? -100 : 0 };
  }
  const core = { quota: metric(a => a.quota?.five), reworks: metric(a => a.reworks + a.redos), secs: metric(a => a.secs) };
  const metrics = { ...core, execSecs: execMetric() };
  const insufficient = Math.min(n, baseline) < 30 || n < after.length || Object.values(core).some(m => m.improvement === null);
  return { opt, since, end, n, baseline, metrics, insufficient,
    verdict: insufficient || Object.values(core).every(m => m.improvement < 5) ? '建议移除' : '保留' };
}

module.exports = function ledger({ DIR, getCfg, price, beat, observe, now = Date.now }) {
  const file = path.join(DIR, 'ledger.jsonl');
  let activeMonth, needsNewline = false;
  function rotate(t) {
    const month = ymd(t).slice(0, 7);
    if (activeMonth === month) return;
    if (!activeMonth && fs.existsSync(file)) {
      const fd = fs.openSync(file, 'r');
      try {
        const buf = Buffer.alloc(100), n = fs.readSync(fd, buf, 0, buf.length, 0);
        const first = buf.toString('utf8', 0, n).match(/^\{"t":(\d+),/);
        const stat = fs.fstatSync(fd);
        activeMonth = ymd(first ? Number(first[1]) : stat.mtimeMs).slice(0, 7);
        if (stat.size) { fs.readSync(fd, buf, 0, 1, stat.size - 1); needsNewline = buf[0] !== 10; }
      } finally { fs.closeSync(fd); }
    }
    if (activeMonth && activeMonth !== month && fs.existsSync(file)) {
      const archive = path.join(DIR, 'ledger-' + activeMonth + '.jsonl');
      if (fs.existsSync(archive)) {
        const srcStat = fs.statSync(file);
        if (srcStat.size > 0) {
          let needNl = false;
          const rfd = fs.openSync(archive, 'r');
          try {
            const st = fs.fstatSync(rfd);
            if (st.size) {
              const last = Buffer.alloc(1);
              fs.readSync(rfd, last, 0, 1, st.size - 1);
              needNl = last[0] !== 10;
            }
          } finally { fs.closeSync(rfd); }
          const sfd = fs.openSync(file, 'r');
          try {
            const fd = platform.privateAppendFd(archive);
            try {
              if (needNl) fs.appendFileSync(fd, '\n');
              const chunk = Buffer.alloc(65536);
              let lastByte = 10;
              while (true) {
                const n = fs.readSync(sfd, chunk, 0, chunk.length, null);
                if (n <= 0) break;
                fs.appendFileSync(fd, chunk.subarray(0, n));
                lastByte = chunk[n - 1];
              }
              if (lastByte !== 10) fs.appendFileSync(fd, '\n');
            } finally {
              fs.closeSync(fd);
            }
          } finally {
            fs.closeSync(sfd);
          }
        }
        fs.unlinkSync(file);
      } else {
        platform.rename(file, archive);
      }
      needsNewline = false;
    }
    const d = bj(t), oldest = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 5, 1)).toISOString().slice(0, 7);
    for (const e of fs.readdirSync(DIR, { withFileTypes: true })) {
      const m = /^ledger-(\d{4}-\d\d)\.jsonl$/.exec(e.name);
      if (e.isFile() && m && m[1] < oldest) fs.unlinkSync(path.join(DIR, e.name));
    }
    activeMonth = month;
  }
  function write(make) {
    if (!optionState(getCfg()).ledger) return;
    try {
      const t = now();
      try { rotate(t); } catch (e) { console.warn('[flow-ledger] 归档轮转失败，不影响读取：', e.message); }
      const row = make(t);
      const fd = platform.privateAppendFd(file);
      try { fs.appendFileSync(fd, (needsNewline ? '\n' : '') + JSON.stringify({ t, ...row }) + '\n'); }
      finally { fs.closeSync(fd); }
      needsNewline = false;
      beat(true, '已记账');
      if (observe && !row.exam) observe(row);
    } catch { activeMonth = undefined; beat(false, '账本追加失败'); }
  }
  function job(j, account) {
    write(t => {
      // 有分段时交给 costOf：单模型照旧优先实报金额；换过模型的按段估（OpenCode 付费 Flash 不报金额、免费报 0，实报总额会漏掉付费段）
      const { r, total } = jobRow(j, account, j.segs?.length ? price(j) : j.ledgerCost ?? price(j), t);
      if (r.cost !== null) j.ledgerCost = r.cost;
      j.ledgerTotal = total;
      return r;
    });
  }
  function struggle(j, reason) {
    if (j.exam) return;
    if (!optionState(getCfg()).learn || reason !== 'handoff' && (j.struggled || ['failed', 'rejected'].includes(j.status))) return;
    j.struggled = true;
    if (j.endedAt) job(j, j.useAcc || j.account);
    return Boolean(j.endedAt);
  }
  function strongerResend(c) {
    if (optionState(getCfg()).learn) write(() => ({ kind: 'stronger-resend', id: label(c.id), cls: label(c.cls), struggled: true,
      ...(c.trial ? { trial: c.trial } : {}) }));
  }
  function chat(c) {
    write(t => ({ kind: 'chat', ...(c.id ? { id: label(c.id) } : {}), lines: 0, struggled: Boolean(c.struggled),
      ...(c.trial ? { trial: c.trial } : {}), entry: c.phone ? 'feishu' : 'desktop', executor: c.executor || 'claude', account: label(c.account),
      model: label(c.model), level: label(c.level), cls: label(c.cls) || 'chat', cost: num(c.cost ?? price(c)), quota: numbers(c.quota, quotaFields),
      tok: numbers(c.tok, tokenFields), endedAt: t, secs: c.secs, result: c.result, reworks: 0, redos: 0, opt: [...(c.routed ? ['router'] : []), ...(c.learned ? ['learn'] : [])] }));
  }
  function rework(j, raw, fallback, source) {
    if (j.exam || !optionState(getCfg()).rework) return;
    write(() => ({ kind: 'rework', id: label(j.id), external: Boolean(j.taint || source), cls: jobClass(j), reason: summary(raw) || fallback, opt: ['rework'] }));
  }
  function text(c = {}) {
    write(t => ({
      kind: 'text',
      action: label(c.action) || 'text',
      ...(c.job && label(c.job) ? { job: label(c.job) } : {}),
      ...(c.chat && label(c.chat) ? { chat: label(c.chat) } : {}),
      ...(c.backend && label(c.backend) ? { backend: label(c.backend) } : {}),
      ...(c.model && label(c.model) ? { model: label(c.model) } : {}),
      tok: numbers(c.tok, tokenFields),
      cost: num(c.cost ?? (c.model && c.tok ? price({ model: c.model, tok: c.tok }) : null)),
      endedAt: t,
    }));
  }
  async function readRows(t, since, visit, eventsOnly = false, includeExam = false) {
    let damaged = false;
    try {
      try { rotate(t); } catch (e) { console.warn('[flow-ledger] 归档轮转失败，不影响读取：', e.message); }
      const oldest = since && 'ledger-' + ymd(since).slice(0, 7);
      const files = (await fs.promises.readdir(DIR)).filter(f => /^ledger-\d{4}-\d\d\.jsonl$/.test(f) && (!oldest || f >= oldest)).sort().concat('ledger.jsonl');
      for (const f of files) {
        for await (const line of logLines(path.join(DIR, f))) {
          if (line === null) { damaged = true; continue; }
          if (!line || (eventsOnly && !/"kind"\s*:\s*"rework"/.test(line))) continue;
          try {
            const r = JSON.parse(line);
            if (r.exam && !includeExam) continue;
            if (r.segs !== undefined && (!Array.isArray(r.segs) || r.segs.some(s =>
              typeof s?.model !== 'string' || ['in', 'out', 'cache'].some(k => num(s.tok?.[k]) === null)))) throw Error();
            visit(r);
          } catch { damaged = true; }
        }
      }
    } catch { damaged = true; }
    if (damaged) beat(false, '账本有记录读不出');
    return damaged;
  }
  function validEvent(r) {
    if (!Number.isFinite(r.t) || !r.cls || label(r.cls) !== r.cls || typeof r.reason !== 'string' || !r.reason) throw Error();
    return { cls: r.cls, reason: summary(r.reason), t: r.t };
  }
  async function hint(cls, include = () => true, used) {
    const opt = optionState(getCfg());
    if (!opt.ledger || !opt.rework || !label(cls)) return '';
    const t = now(), since = t - 30 * DAY, events = [];
    const damaged = await readRows(t, since, r => {
      if (r.kind === 'rework' && r.cls === cls && r.t >= since && r.t <= t && include(r)) events.push({ ...validEvent(r), row: r });
    }, true);
    if (damaged || !events.length) return '';
    let text = '';
    for (const [reason, n] of reworkStats(events)[0].reasons) {
      if (n < 2 || text.length >= 600) break;
      text = (text || '\n\n这类活之前常见的问题：') + '\n- ' + reason;
      if (used) for (const event of events) if (event.reason === reason) used(event.row);
    }
    return text.slice(0, 600);
  }
  async function report(t = now()) {
    const jobs = new Map(), chats = [], events = [];
    const damaged = await readRows(t, 0, r => {
      if (r?.kind === 'stronger-resend') return; // 只修正学习样本，不重复计用量
      if (r?.kind === 'text') {
        if (!Number.isFinite(r.t) || !label(r.action)) throw Error();
        return;
      }
      if (r?.kind === 'rework') { events.push(validEvent(r)); return; }
      if (!r?.tok || !r.quota || !Array.isArray(r.opt) || !Number.isFinite(r.endedAt) ||
          !entries.includes(r.entry) || !r.opt.every(k => label(k) === k) ||
          Object.values(r.tok).some(n => num(n) === null) || Object.values(r.quota).some(n => num(n) === null)) throw Error();
      if (r.accepted && (!Array.isArray(r.accepted.opt) || !Number.isFinite(r.accepted.at) || !r.accepted.root)) throw Error();
      if (r.kind === 'job' && r.id) jobs.set(r.id, r);
      else if (r.kind === 'chat') chats.push(r);
      else throw Error();
    });
    const rows = [...jobs.values(), ...chats], changes = new Map(), launches = new Map();
    for (const r of rows) {
      for (const k of r.opt) launches.set(k, Math.min(launches.get(k) ?? Infinity, r.createdAt || r.endedAt));
      if (r.accepted && !(changes.get(r.accepted.root)?.accepted.at > r.accepted.at)) changes.set(r.accepted.root, r);
    }
    return { autoOpt: optionState(getCfg()), damaged,
      periods: [7, 30].map(days => {
        const recent = rows.filter(r => r.endedAt >= t - days * DAY && r.endedAt <= t);
        const groups = group(recent);
        if (recent.some(r => r.segs?.length)) groups.push(...group(recent, r => ['model/' + r.model], price));
        return { days, groups, rework: reworkStats(events.filter(r => r.t >= t - days * DAY && r.t <= t)).slice(0, 5) };
      }),
      evaluations: [...launches].filter(([, since]) => t >= since + 14 * DAY).map(([k, since]) => evaluate([...changes.values()], since, k, t)) };
  }
  async function history(cls, t) {
    const since = t - 30 * DAY, jobs = new Map(), events = new Set(), chats = [];
    const damaged = await readRows(t, since, r => {
      if (r.cls !== cls || r.t < since || r.t > t) return;
      if (r.kind === 'rework' || r.kind === 'stronger-resend') events.add(r.id);
      else if (r.endedAt >= since && r.endedAt <= t) {
        if (r.kind === 'job') jobs.set(r.id, r);
        if (r.kind === 'chat') chats.push(r);
      }
    });
    if (damaged) return null;
    const rows = [...jobs.values(), ...chats];
    for (const r of rows) if (events.has(r.id)) r.struggled = true;
    return rows.sort((a, b) => a.endedAt - b.endedAt).slice(-50);
  }
  async function members(t = now(), byRun) {
    const since = t - 30 * DAY, jobs = new Map();
    const damaged = await readRows(t, since, r => {
      if (r.kind === 'job' && r.id && r.endedAt >= since && r.endedAt <= t) jobs.set(r.id, r);
    });
    if (damaged) throw Error('账本有记录读不出');
    // 平均花费分币种（第 12 条）：分母同是算得出价的单数，美元、人民币各自除，不折算；没有网关单就不带 avgCny
    const metrics = g => ({ count: g.n, passRate: g.decided ? g.accepted / g.decided : null,
      avgCost: g.priced ? g.cost / g.priced : null, ...(g.cny > 0 && { avgCny: g.cny / g.priced }) });
    const list = group(jobs.values(), r => [JSON.stringify([r.executor, r.model])], price).map(g => {
      const [executor, model] = JSON.parse(g.key);
      return { executor, model, ...metrics(g) };
    });
    if (!byRun) return list;
    const stats = new Map();
    // 看板记着哪张运行走了网关（cny = 网关实付，人民币）：这种单的账本金额是按价目再估的美元，同一批 token 不重复算，换成人民币那笔
    const rows = [...jobs.values()].map(r => {
      const cny = num(byRun.get(r.id)?.cny);
      return cny === null ? r : { ...r, cost: null, cny };
    });
    const groups = group(rows, r => {
      const owner = byRun.get(r.id);
      return owner ? [null, ...owner.labels].map(tag => JSON.stringify([owner.name, tag])) : [];
    });
    for (const g of groups) {
      const [name, tag] = JSON.parse(g.key);
      if (tag === null) stats.set(name, { ...metrics(g), byLabel: Object.create(null) });
      else stats.get(name).byLabel[tag] = metrics(g);
    }
    return { list, stats };
  }
  async function jobRecord(id, t = now()) {
    if (!id || !label(id)) return null;
    let found = null;
    await readRows(t, 0, r => {
      if (r?.kind === 'job' && r.id === id) found = r;
    }, false, true);
    return found;
  }
  // 产品季报和周报沿 parent 找整条返工链。和 report 一样取每单最后一行（包括撤销），父单可能在上个季度。
  async function jobRows() {
    const jobs = new Map();
    const damaged = await readRows(now(), 0, r => {
      if (r?.kind !== 'job' || !r.id) return;
      const { id, repo, parent, accepted } = r;
      jobs.set(id, { id, repo, parent, accepted: accepted && { root: accepted.root, at: accepted.at } });
    });
    return { jobs, damaged };
  }
  return { job, jobRecord, jobRows, chat, text, rework, struggle, strongerResend, hint, report, history, members };
};
Object.assign(module.exports, { OPTIONS, optionState, entryOf, evaluate, label, summary, jobClass, jobRow, segmentFields });
