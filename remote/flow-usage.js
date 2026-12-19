'use strict';
// 每周用量小结：每单任务 / 每轮对话结束记一行到 flow/usage.jsonl，按北京时间的周（周一 0 点起）汇总。
// jobs.json 只留最近 80 单，所以用量单独记，保留 120 天。
// 周一 9 点（北京时间）发一条 Flow 事件「上周用量」，开了手机提醒的会推到手机。
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { writeJson, logLines } = require('./jsonfile.js');
const platform = require('./platform/index.js');
const { randomUUID } = require('crypto');

// 同一进程中控制台和工作流可能先后打开同一份用量文件。
const writes = new Map(), sending = new Set();
const month = require('./flow-month.js');
const { usageRows } = require('./gateway.js');
const gatewayCore = require('./gateway-core.js');
const { claudeCost } = require('./ai.js');

const KEEP = 120 * 864e5, TZ = 8 * 3600e3, WEEK = 7 * 864e5;
const NAMES = { codex: 'Codex', cursor: 'Cursor', opencode: 'OpenCode', grok: 'Grok', agy: '反重力', claude: '主控 Claude' };
const OK = new Set(['done', 'applied', 'awaiting', 'applying']); // 等批准的也算执行者干完了
const MAIN_FROM = 'claude';
const SPLIT_BAD = new Set(['failed', 'rejected', 'conflict']);
const SOLO_OUTCOMES = new Set(['done', 'escalated', 'stuck', 'stopped']);
const SOLO_REASONS = {
  failed: '没跑完', files: '清单不可靠', redline: '碰红线', size: '改动超量',
  verify: '验收没过', conflict: '撤回冲突', dispatch: '派单被拒', busy: '期间有新消息', restart: '重启中断',
};

// 北京时间这周一 0 点（毫秒）
function weekStart(t) {
  const d = new Date(t + TZ);
  const day = (d.getUTCDay() + 6) % 7; // 周一=0
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day) - TZ;
}
const md = (t) => { const d = new Date(t + TZ); return `${d.getUTCMonth() + 1}-${d.getUTCDate()}`; };
const fmtTok = (n) => (n >= 1e6 ? (n / 1e6).toFixed(n >= 1e7 ? 0 : 1) + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'k' : String(n || 0));
const fmtMin = (s) => (s >= 3600 ? (s / 3600).toFixed(1) + ' 小时' : Math.max(1, Math.round(s / 60)) + ' 分钟');

// 各家 JSON 里的用量字段不一样，能认的都加起来：Codex/Claude 的 usage，OpenCode 的 part.tokens
const { addTokens } = require('./node-output.js');

// 新机制有没有用：写单按「附没附踩坑清单 / 开工须知、有没有预审」分两组，比各组「不顺」的比例。
// 不顺 = 失败 / 冲突 / 验收返工（多轮）/ 之后被你返工或重做（redone 里有它）。只统计带了这些字段的记录（11-28 起）。
const MECHS = [['les', '踩坑清单'], ['ctx', '开工须知'], ['pre', '预审']];
const LEVEL_NAMES = { light: '轻档', mid: '中档', heavy: '重档', unknown: '未分档' };
const MIN_GROUP = 5;
function mechInit() { const m = {}; for (const [k] of MECHS) m[k] = { y: { n: 0, bad: 0 }, n: { n: 0, bad: 0 } }; return m; }
function mechByLevelInit() { return Object.fromEntries(Object.keys(LEVEL_NAMES).map(k => [k, mechInit()])); }
function mechAdd(m, r, redone, byLevel) {
  if (!(r.files > 0 || r.rounds > 1 || ['failed', 'conflict'].includes(r.status))) return;
  const bad = ['failed', 'conflict'].includes(r.status) || r.rounds > 1 || redone.has(r.id);
  // 只认记账时写下的档位。总数和分档用同一批单、同一个不顺判定。
  const level = Object.hasOwn(LEVEL_NAMES, r.level) ? r.level : 'unknown';
  for (const counts of byLevel ? [m, byLevel[level]] : [m]) {
    for (const [k] of MECHS) { const g = counts[k][r[k] ? 'y' : 'n']; g.n++; if (bad) g.bad++; }
  }
}
function mechText(m, byLevel) {
  if (!m) return '';
  const pct = (g) => Math.round((g.bad / g.n) * 100) + '%';
  const enough = ({ y, n }) => y.n >= MIN_GROUP && n.n >= MIN_GROUP;
  // 不分档的这一行和加分档之前逐字相同：只列「有」的那组有单的机制，没有对照组就写明；一项都没有就整段不出
  const total = [];
  for (const [k, name] of MECHS) {
    const { y, n } = m[k];
    if (!y.n) continue;
    total.push(`${name} 有 ${y.n} 单不顺 ${pct(y)}` + (n.n ? ` / 没有 ${n.n} 单 ${pct(n)}` : '（没有对照）'));
  }
  if (!total.length) return '';
  const lines = ['机制效果：' + total.join('，')];
  if (byLevel) {
    lines.push('分档看不顺率（有 / 没有，每组至少 ' + MIN_GROUP + ' 单）');
    for (const [level, label] of Object.entries(LEVEL_NAMES)) {
      const counts = byLevel[level];
      const parts = MECHS.map(([k, name]) => {
        const pair = counts[k];
        return name + ' ' + (enough(pair) ? pct(pair.y) + ' / ' + pct(pair.n) : '样本不够');
      });
      lines.push(`${label}（${counts.les.y.n + counts.les.n.n} 单）：` + (MECHS.some(([k]) => enough(counts[k])) ? parts.join('，') : '样本不够'));
    }
  }
  return lines.join('\n');
}

// 「你花的时间」：每张写单从等你到你批 / 拒 / 返工。wait = 等你点开详情，look = 点开到决定；没点开详情就决定的只有 total
// 按队形（流程名或「直接派」）分开，只建议期攒数据：以后哪类单能放开自动派要看它占你多少时间
const sug = require('./flow-suggest.js');
const meInit = () => ({ n: 0, total: [], wait: [], look: [], unseen: 0, by: Object.create(null) });
function meAdd(me, r) {
  me.n++; me.total.push(r.total || 0);
  if (r.wait == null) me.unseen++; else { me.wait.push(r.wait); me.look.push(r.look || 0); }
  const team = typeof r.team === 'string' && r.team ? r.team : '直接派';
  const t = Object.prototype.hasOwnProperty.call(me.by, team) ? me.by[team] : (me.by[team] = { n: 0, total: [] });
  t.n++; t.total.push(r.total || 0);
}
const median = (a) => { if (!a.length) return 0; const s = a.slice().sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const fmtWait = (ms) => (ms < 60e3 ? Math.round(ms / 1e3) + ' 秒' : ms < 3600e3 ? Math.round(ms / 60e3) + ' 分钟' : (ms / 3600e3).toFixed(1) + ' 小时');
function meText(me) {
  if (!me || !me.n) return '';
  const teams = Object.entries(me.by).sort((a, b) => b[1].n - a[1].n).map(([k, t]) => `${k} ${t.n} 张中位 ${fmtWait(median(t.total))}`);
  return `你处理写单 ${me.n} 张（从等你到决定中位 ${fmtWait(median(me.total))}` + (me.wait.length ? `，其中等你点开中位 ${fmtWait(median(me.wait))}、点开后看单中位 ${fmtWait(median(me.look))}` : '')
    + (me.unseen ? `，${me.unseen} 张没点开详情就处理了` : '') + `；${teams.join('、')}）`;
}

// 单跳与拆单对比：只在有 kind:'solo' 记录的周出现，花费沿用 month.spend（美元估算）和网关实付。
function soloInit() {
  return {
    n: 0, done: 0, escalated: 0, stuck: 0, stopped: 0, bad: 0, badRate: null, reasons: {}, stuckReasons: {},
    spend: { usd: 0, cny: 0, priced: 0, unknown: 0, nousage: 0 },
    split: { n: 0, bad: 0, badRate: null, spend: { usd: 0, cny: 0, priced: 0, unknown: 0, nousage: 0 }, avgUsd: null, avgCny: null },
  };
}
function soloAdd(s, r) {
  s.n++;
  if (SOLO_OUTCOMES.has(r.outcome)) s[r.outcome]++;
  // reasons 只记改派的原因；卡住的另记一份，两样都算进不顺率。
  const bag = r.outcome === 'escalated' ? s.reasons : r.outcome === 'stuck' ? s.stuckReasons : null;
  if (bag && typeof r.reason === 'string' && r.reason && !(r.reason in Object.prototype)) {
    bag[r.reason] = (bag[r.reason] || 0) + 1;
  }
}
function soloFinalize(s, soloSpend, split) {
  s.bad = s.escalated + s.stuck;
  const denom = s.n - s.stopped;
  s.badRate = denom > 0 ? s.bad / denom : null;
  s.spend = soloSpend;
  s.split.badRate = s.split.n > 0 ? s.split.bad / s.split.n : null;
  s.split.spend = split.spend;
  // 平均每张分币种：分母都是整张算得出价的单数，美元、人民币各自除（不折算）
  s.split.avgUsd = split.pricedRecs > 0 ? split.pricedUsd / split.pricedRecs : null;
  s.split.avgCny = split.pricedRecs > 0 && split.pricedCny > 0 ? split.pricedCny / split.pricedRecs : null;
  return s;
}
// 网关实付是人民币（D24），记在 cny；按价目估的是美元，记在 usd。两样不相加
function groupSpend(recs, prices, free, gwRunMap, gatewayRuns) {
  const s = { usd: 0, cny: 0, priced: 0, unknown: 0, nousage: 0 };
  let pricedRecs = 0, pricedUsd = 0, pricedCny = 0;
  for (const r of recs) {
    let recPriced = false, recUnknown = false;
    const before = s.usd, beforeCny = s.cny;
    if (r.kind === 'job' && r.legacyTok) {
      const legacy = { ...r, tok: r.legacyTok, segs: r.segs?.filter(x => !x.model.startsWith('vpsc/')) };
      const c = month.costOf(legacy, prices, legacy.tok, free);
      if (typeof c === 'number') { s.usd += c; s.priced++; recPriced = true; }
      else if (c === null) { s.unknown++; recUnknown = true; }
      else s.nousage++;
      const gw = gwRunMap?.get(r.id);
      if (gw) {
        s.cny += gw.amount; s.priced += gw.priced; s.unknown += gw.unknown;
        if (gw.priced) recPriced = true;
        if (gw.unknown) recUnknown = true;
      }
    } else if (r.kind === 'job' && gatewayRuns.has(r.id)) {
      const gw = gwRunMap?.get(r.id);
      if (gw) {
        s.cny += gw.amount; s.priced += gw.priced; s.unknown += gw.unknown;
        if (gw.priced) recPriced = true;
        if (gw.unknown) recUnknown = true;
      } else {
        s.nousage++;
      }
    } else {
      const c = month.costOf(r, prices, r.tok, free);
      if (typeof c === 'number') { s.usd += c; s.priced++; recPriced = true; }
      else if (c === null) { s.unknown++; recUnknown = true; }
      else s.nousage++;
    }
    if (recPriced && !recUnknown) { pricedRecs++; pricedUsd += s.usd - before; pricedCny += s.cny - beforeCny; }
  }
  return { spend: s, pricedRecs, pricedUsd, pricedCny };
}
function soloText(s) {
  if (!s || !s.n) return '';
  const pct = (rate) => Math.round(rate * 100) + '%';
  const rateStr = s.badRate === null ? '无有效样本' : pct(s.badRate);
  const soloSpend = month.spendText(s.spend);
  const lines = [
    `单跳 ${s.n} 次（做成 ${s.done}、改派 ${s.escalated}、卡住 ${s.stuck}、被停 ${s.stopped}），不顺率 ${rateStr}` + (soloSpend ? `，${soloSpend}` : ''),
  ];
  const why = (bag) => Object.entries(bag || {}).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([k, n]) => `${SOLO_REASONS[k] || k} ${n} 次`).join('、');
  const esc = why(s.reasons), stuck = why(s.stuckReasons);
  if (esc || stuck) lines.push([esc && '改派原因：' + esc, stuck && '卡住原因：' + stuck].filter(Boolean).join('；'));
  if (!s.split.n) {
    lines.push('拆单 0 张');
  } else {
    const splitSpend = month.spendText(s.split.spend);
    const avg = s.split.avgUsd !== null ? `，平均每张 ${month.moneyText(s.split.avgUsd, s.split.avgCny)}` : '';
    lines.push(`拆单 ${s.split.n} 张（不顺 ${s.split.bad} 张，不顺率 ${pct(s.split.badRate)}）` + (splitSpend ? `，${splitSpend}` : '') + avg);
  }
  return lines.join('\n');
}

module.exports = function usage({ CONF_DIR, freeProviders = () => undefined, gatewayDir, examIds = () => [], weeklyChanges = () => '', now = Date.now }) {
  const DIR = path.join(CONF_DIR, 'flow');
  const FILE = path.join(DIR, 'usage.jsonl');
  const STATE = path.join(DIR, 'usage-state.json');
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
  const beats = require('./flow-beat.js')({ CONF_DIR });
  // 订阅费和自填价目，用户自己写的；没有就提示一句
  function readSubs() {
    let txt = null;
    try { txt = fs.readFileSync(path.join(DIR, 'subs.json'), 'utf8'); } catch { /* 还没填 */ }
    return month.parseSubs(txt);
  }

  function enqueue(action, work) {
    const prev = writes.get(FILE) || Promise.resolve();
    const task = prev.then(async () => {
      try {
        const res = await work();
        if (res !== 'degraded' && beats.state()['usage-store']?.ok === false) beats.beat('usage-store', true, '用量日志恢复可写，前次失败请核对台账');
        return true;
      } catch (e) {
        beats.beat('usage-store', false, action + '失败，请核对用量日志和磁盘空间' + (e.code ? '（' + e.code + '）' : ''));
        return false; // 部分执行者不等记账，不能产生未处理的拒绝
      }
    }).finally(() => { if (writes.get(FILE) === task) writes.delete(FILE); });
    writes.set(FILE, task);
    return task;
  }

  function record(r) {
    const rec = { t: Date.now(), ...r };
    return enqueue('追加用量', async () => {
      const { O_APPEND, O_CREAT, O_RDWR, O_NONBLOCK } = fs.constants;
      const fd = platform.openNoFollow(FILE, O_APPEND | O_CREAT | O_RDWR | (O_NONBLOCK || 0));
      try {
        const st = fs.fstatSync(fd);
        if (!st.isFile()) throw Error('用量日志不是普通文件');
        // 上一次意外中断的半行不能吞掉新记录。
        const last = Buffer.alloc(1);
        if (st.size && fs.readSync(fd, last, 0, 1, st.size - 1) !== 1) throw Error('用量日志尾部读取失败');
        const line = (st.size && last[0] !== 10 ? '\n' : '') + JSON.stringify(rec) + '\n';
        await new Promise((resolve, reject) => fs.appendFile(fd, line, e => e ? reject(e) : resolve()));
      } finally { fs.closeSync(fd); }
    });
  }
  async function readAll() {
    await writes.get(FILE);
    const out = [];
    for await (const line of logLines(FILE)) {
      if (!line) continue;
      try { const r = JSON.parse(line); if (Number.isFinite(r?.t)) out.push(r); } catch { /* 跳过坏行，清理时保留原文件 */ }
    }
    return out;
  }
  // 清理在追加之前排队。确有旧记录才创建临时文件，逐行跳过损坏记录并计数，不中止后续过期记录清理。
  let lastPruneStats = { removed: 0, badLines: 0 };
  function prune(at = now()) {
    return enqueue('清理用量', async () => {
      const cut = at - KEEP;
      let st;
      try { st = await fsp.stat(FILE); } catch (e) { if (e.code === 'ENOENT') { lastPruneStats = { removed: 0, badLines: 0 }; return; } throw e; }
      function classifyLine(line) {
        try {
          const t = JSON.parse(line)?.t;
          if (!Number.isFinite(t)) return 'bad';
          return t < cut ? 'expired' : 'keep';
        } catch {
          return 'bad';
        }
      }
      let obsolete = false, badCount = 0;
      for await (const line of logLines(FILE)) {
        if (line === '') continue;
        const kind = classifyLine(line);
        if (kind === 'expired') obsolete = true;
        else if (kind === 'bad') badCount++;
      }
      let removed = 0;
      if (obsolete) {
        const tmp = FILE + '.' + randomUUID() + '.tmp';
        const fd = await fsp.open(tmp, 'wx', 0o600);
        try {
          try {
            let chunk = '';
            for await (const line of logLines(FILE)) {
              if (line === '') continue;
              const kind = classifyLine(line);
              if (kind === 'expired') { removed++; continue; }
              chunk += line + '\n';
              if (chunk.length >= 65536) { await fd.writeFile(chunk); chunk = ''; }
            }
            if (chunk) await fd.writeFile(chunk);
            await fd.sync();
          } finally { await fd.close(); }
          const end = fs.statSync(FILE);
          if (['dev', 'ino', 'size', 'mtimeMs'].some(k => st[k] !== end[k])) throw Error('清理期间用量日志有变更');
          platform.rename(tmp, FILE);
        } catch (e) {
          await fsp.unlink(tmp).catch(() => {});
          throw e;
        }
      }
      lastPruneStats = { removed, badLines: badCount };
      if (badCount > 0) {
        beats.beat('usage-store', false, `清理用量跳过 ${badCount} 行损坏记录`);
        return 'degraded';
      }
    }).then(() => lastPruneStats);
  }
  prune();
  setInterval(() => { prune().catch(() => {}); }, 86400e3).unref();

  // weeks 周：[{ from, to, label, rows: [{ executor, name, n, ok, failed, other, secs, tok, cost, accounts }], total }]
  async function summary(weeks = 4, records, at = Date.now()) {
    weeks = Math.max(1, Math.min(16, Number(weeks) || 4));
    // 重考照常计入成本月账，周报、改派统计和自动选模型只看日常任务。
    records ??= await readAll();
    const all = records.filter(r => !r.exam);
    const exams = new Set(examIds());
    for (const r of records) if (r.exam) exams.add(r.id);
    const gatewayWeeks = new Map(), gatewayRuns = new Set(), gatewayByRun = new Map(), gatewayMonths = new Map();
    for (const row of usageRows(gatewayDir || process.env.VPSC_GATEWAY_DIR || CONF_DIR)) {
      const week = weekStart(row.t);
      if (row.runId != null && row.provider) {
        gatewayRuns.add(row.runId);
        const runMap = gatewayByRun;
        const g = runMap.get(row.runId) || { amount: 0, priced: 0, unknown: 0 };
        if (typeof row.amount === 'number' && Number.isFinite(row.amount) && row.amount >= 0) { g.amount += row.amount; g.priced++; }
        else g.unknown++;
        runMap.set(row.runId, g);
      }
      if (!exams.has(row.runId)) {
        if (!gatewayWeeks.has(week)) gatewayWeeks.set(week, gatewayCore.summary());
        gatewayCore.addRow(gatewayWeeks.get(week), row);
      }
      // 成本月账也并入网关实付（人民币，按请求发生的月），和周报同一口径
      const mk = month.monthKey(row.t), gm = gatewayMonths.get(mk) || { amount: 0, priced: 0, unknown: 0 };
      if (typeof row.amount === 'number' && Number.isFinite(row.amount) && row.amount >= 0) { gm.amount += row.amount; gm.priced++; } else gm.unknown++;
      gatewayMonths.set(mk, gm);
    }
    const cur = weekStart(at);
    const subs = readSubs();
    const free = freeProviders();
    const out = [];
    // 被返工 / 重做过的单（之后有单子的 parent 指向它）
    const redone = new Set(all.filter((r) => r.kind === 'job' && r.parent).map((r) => r.parent));
    // 每单最后一次预审结论（自动返工单「返工后通过率」用）
    const verdicts = new Map(all.filter((r) => r.kind === 'verdict').map((r) => [r.id, r.verdict]));
    const soloWeek = new Map(all.filter((r) => r.kind === 'solo' && r.id).map((r) => [r.id, weekStart(r.t)]));
    const soloSpendOf = new Map(); // 周起点 → 归到这一周单跳名下的记录
    for (const r of all) {
      const sid = r.kind === 'code' && r.lane === 'solo' ? r.id : r.kind === 'job' && r.soloFrom ? r.soloFrom : '';
      if (!sid) continue;
      const week = soloWeek.get(sid) ?? weekStart(r.t); // 单跳还没记终态的，先按自己发生的那周
      if (!soloSpendOf.has(week)) soloSpendOf.set(week, []);
      soloSpendOf.get(week).push(r);
    }
    // 写单才有开工须知那几项（les / ctx / pre）；以后记录上带 mode 的以它为准
    const isWriteJob = (r) => (r.mode ? r.mode === 'write' : Object.hasOwn(r, 'les') || Object.hasOwn(r, 'pre'));
    for (let i = 0; i < weeks; i++) {
      const from = cur - i * WEEK, to = from + WEEK;
      const by = {}, used = [], soloUsed = soloSpendOf.get(from) || [], splitUsed = []; // used：算花费的记录
      const solo = soloInit();
      // 费额度的去向：最费的几单、返工、自动预审、额度撞墙（Codex 账号 / 模型冷却、主控用完）
      const ex = { top: [], rework: 0, writes: 0, rv: { n: 0, pass: 0, fail: 0 }, cools: {}, mech: mechInit(), mechByLevel: mechByLevelInit(), unk: { n: 0, eg: '' }, batch: { n: 0, small: 0 }, arw: { n: 0, pass: 0, fail: 0 }, down: { n: 0, usd: 0, unknown: 0 }, me: meInit(), sug: sug.sugInit() };
      for (const r of all) {
        if (r.t < from || r.t >= to) continue;
        if (r.kind === 'solo') { soloAdd(solo, r); continue; }
        if (r.kind === 'router') {
          const router = ex.router ||= {};
          const row = router[r.backend] ||= { calls: 0, ok: 0, elapsedMs: 0, tokens: 0 };
          row.calls++; if (r.ok) row.ok++;
          row.elapsedMs += r.elapsedMs || 0; row.tokens += (r.tok?.in || 0) + (r.tok?.out || 0);
          continue;
        }
        if (r.kind === 'verdict') continue; // 预审结论只给模型成绩用
        if (r.kind === 'decide') { if (r.by !== 'claude') meAdd(ex.me, r); continue; } // 你批 / 拒 / 返工一张写单花的时间
        if (r.kind === 'suggest') { sug.sugAdd(ex.sug, r); continue; } // 队形建议和实际派法
        if (r.kind === 'unclassified') { ex.unk.n++; ex.unk.eg = String(r.err || '').slice(0, 80); continue; }
        if (r.kind === 'job' && r.role !== 'review' && 'pre' in r) mechAdd(ex.mech, r, redone, ex.mechByLevel);
        // 对话降档省了多少：同样的 token 按强模型价和实际价各算一遍（估算，没算换模型重读缓存的开销）
        if (r.kind === 'chat' && r.auto === 'cheap' && !r.err) {
          ex.down.n++;
          const cost = (model) => (r.tok ? claudeCost({ model, in: r.tok.in || 0, out: r.tok.out || 0, cr: r.tok.cached || 0, cw5: 0, cw1: 0 }) : null);
          const was = cost(r.strong), now = cost(r.model);
          if (was === null || now === null) ex.down.unknown++; else ex.down.usd += Math.max(0, was - now);
        }
        if (r.kind === 'job' && r.batch) { ex.batch.n++; ex.batch.small += r.batch; }
        if (r.kind === 'job' && r.arw) { ex.arw.n++; const v = verdicts.get(r.id); if (v === '通过') ex.arw.pass++; else if (v) ex.arw.fail++; }
        if (r.kind === 'cool') { const k = String(r.key || '?').replace(/^model:/, ''); ex.cools[k] = (ex.cools[k] || 0) + 1; continue; }
        if (r.kind === 'job') {
          const tk = r.tok ? (r.tok.in || 0) + (r.tok.out || 0) : 0;
          ex.top.push({ title: r.title || r.id, executor: r.executor, tok: tk, secs: r.secs || 0, rounds: r.rounds || 0 });
          if (r.role === 'review') { ex.rv.n++; if (r.verdict === '通过') ex.rv.pass++; else if (r.verdict === '不通过') ex.rv.fail++; }
          else if (r.files > 0 || r.rounds > 1) { ex.writes++; if (r.rounds > 1) ex.rework++; }
          // 1. 单跳只替代写单：只读单、影响面分析单不拿来比；改派出的单算在单跳那边。
          if (!r.soloFrom && r.from === MAIN_FROM && r.role !== 'review' && isWriteJob(r)) {
            solo.split.n++;
            if (SPLIT_BAD.has(r.status) || r.rounds > 1 || (r.id && redone.has(r.id))) solo.split.bad++;
            splitUsed.push(r);
          }
        }
        // 网关单的实际费用按请求发生周入账，跳过按任务结束时间再估一次的金额。
        if (r.kind === 'job' && r.legacyTok) used.push({ ...r, tok: r.legacyTok, segs: r.segs?.filter(s => !s.model.startsWith('vpsc/')) });
        else if (!gatewayRuns.has(r.id) || r.kind !== 'job') used.push(r);
        const k = r.executor || '?';
        const x = by[k] || (by[k] = { executor: k, name: NAMES[k] || k, n: 0, ok: 0, failed: 0, other: 0, secs: 0, tok: { in: 0, out: 0, cached: 0 }, cost: 0, accounts: {} });
        x.n++;
        if (r.kind === 'chat') { if (r.err) x.failed++; else x.ok++; }
        else if (r.kind === 'code') {
          if (!r.status) x.other++;
          else if (r.status === 'completed' || OK.has(r.status)) x.ok++;
          else if (r.status === 'failed' || r.status === 'disconnected') x.failed++;
          else x.other++;
        } else if (OK.has(r.status)) x.ok++;
        else if (['failed', 'conflict'].includes(r.status)) x.failed++;
        else x.other++;
        x.secs += r.secs || 0; x.cost += r.cost || 0;
        if (r.tok) { x.tok.in += r.tok.in || 0; x.tok.out += r.tok.out || 0; x.tok.cached += r.tok.cached || 0; }
        if (r.account) x.accounts[r.account] = (x.accounts[r.account] || 0) + 1;
      }
      const rows = Object.values(by).sort((a, b) => b.n - a.n);
      const total = rows.reduce((s, x) => ({ n: s.n + x.n, ok: s.ok + x.ok, failed: s.failed + x.failed, secs: s.secs + x.secs, tok: s.tok + x.tok.in + x.tok.out, cost: s.cost + x.cost }), { n: 0, ok: 0, failed: 0, secs: 0, tok: 0, cost: 0 });
      ex.top = ex.top.sort((a, b) => b.tok - a.tok || b.secs - a.secs).slice(0, 3);
      if (solo.n > 0) {
        const sSpend = groupSpend(soloUsed, subs.prices, free, gatewayByRun, gatewayRuns).spend;
        ex.solo = soloFinalize(solo, sSpend, groupSpend(splitUsed, subs.prices, free, gatewayByRun, gatewayRuns));
      }
      const spend = month.spend(used, subs.prices, free), gateway = gatewayWeeks.get(from);
      // 网关实付是人民币：另记在 cny，不加进美元估算（total.cost / spend.usd 只剩美元）
      if (gateway) {
        total.cny = gateway.amount;
        spend.cny = gateway.amount;
        spend.priced += gateway.priced;
        spend.unknown += Object.values(gateway.providers).reduce((n, p) => n + p.requests - p.priced, 0);
      }
      out.push({ spend, ...(gateway ? { gateway } : {}), from, to, label: i === 0 ? '本周' : i === 1 ? '上周' : `${md(from)} 那周`, range: `${md(from)} ~ ${md(to - 1)}`, rows, total, ex });
    }
    for (const w of out) w.text = text(w);
    const months = month.monthly(records, { prices: subs.prices, names: NAMES, freeProviders: free, gateway: { runs: gatewayByRun, byMonth: gatewayMonths } });
    return {
      weeks: out, months, subs: { currency: subs.currency, total: subs.total, items: subs.items, hint: subs.hint },
      monthText: [...months.map((m) => month.monthText(m, subs)), subs.hint].filter(Boolean).join('\n'),
    };
  }
  // 一段话的小结（主控 Claude 和手机提醒用）
  function text(w) {
    if (!w.rows.length && !w.gateway && !w.ex?.solo) return `${w.label}（${w.range}）没有派单，也没用对话。`;
    const parts = w.rows.map((x) => {
      const t = x.tok.in + x.tok.out;
      return `${x.name} ${x.n} ${x.executor === 'claude' ? '轮' : '单'}（成功 ${x.ok}${x.failed ? '、失败 ' + x.failed : ''}）· ${fmtMin(x.secs)}${t ? ' · ' + fmtTok(t) + ' tokens' : ''}${x.cost ? ' · $' + x.cost.toFixed(2) : ''}`;
    });
    if (w.gateway) {
      const providers = Object.entries(w.gateway.providers).map(([id, p]) => id + ' ' + p.requests + ' 次' + (p.priced ? ' · ¥' + p.amount : ' · 价目未知'));
      parts.push('网关 ' + w.gateway.requests + ' 次' + (providers.length ? '（' + providers.join('，') + '）' : ''));
    }
    const money = month.spendText(w.spend);
    return `${w.label}（${w.range}）：` + (money ? money + '。' : '') + parts.join('；') + exText(w.ex);
  }
  function exText(ex) {
    if (!ex) return '';
    const L = [];
    if (ex.top.length && (ex.top[0].tok || ex.top[0].secs)) L.push('最费的：' + ex.top.map((x) => `「${x.title}」${NAMES[x.executor] || x.executor} ${x.tok ? fmtTok(x.tok) : fmtMin(x.secs)}${x.rounds > 1 ? `（${x.rounds} 轮）` : ''}`).join('、'));
    if (ex.writes) L.push(`返工 ${ex.rework}/${ex.writes} 单`);
    if (ex.rv.n) L.push(`自动预审 ${ex.rv.n} 次（通过 ${ex.rv.pass}${ex.rv.fail ? '、不通过 ' + ex.rv.fail : ''}）`);
    const c = Object.entries(ex.cools).sort((a, b) => b[1] - a[1]);
    if (c.length) L.push('额度撞墙：' + c.slice(0, 5).map(([k, n]) => `${k} ${n} 次`).join('、'));
    const m = mechText(ex.mech, ex.mechByLevel);
    const split = L.length;
    if (ex.down && ex.down.n) L.push(`对话轻活换便宜模型 ${ex.down.n} 轮` + (ex.down.n > ex.down.unknown ? `，估算省 $${ex.down.usd.toFixed(2)}` : '') + (ex.down.unknown ? `（${ex.down.unknown} 轮价目或用量未知没算）` : ''));
    if (ex.batch && ex.batch.n) L.push(`合批 ${ex.batch.n} 单（合了 ${ex.batch.small} 张小单）`);
    if (ex.arw && ex.arw.n) L.push(`预审没过自动返工 ${ex.arw.n} 单（返工后预审通过 ${ex.arw.pass}${ex.arw.fail ? '、仍不通过 ' + ex.arw.fail : ''}${ex.arw.n - ex.arw.pass - ex.arw.fail ? '、没出结论 ' + (ex.arw.n - ex.arw.pass - ex.arw.fail) : ''}）`);
    if (ex.unk && ex.unk.n) L.push(`没认出的报错 ${ex.unk.n} 次（例：${ex.unk.eg}）`);
    const me = meText(ex.me); if (me) L.push(me);
    const sg = sug.sugText(ex.sug, NAMES); if (sg) L.push(sg);
    const st = soloText(ex.solo);
    if (!m) return (L.length ? '。' + L.join('；') : '') + (st ? '\n' + st : '');
    const before = L.slice(0, split).join('；'), after = L.slice(split).join('；');
    return (before ? '。' + before : '') + '\n' + m + (after ? '\n' + after : '') + (st ? '\n' + st : '');
  }
  // 模型成绩（自动选模型用）：近 30 天每个「执行者|模型|档位」派了几单、几单不好（失败 / 冲突 / 返工 / 预审没过）。缓存 10 分钟。
  let msCache = { at: 0, map: null };
  async function modelStats() {
    if (msCache.map && Date.now() - msCache.at < 10 * 60e3) return msCache.map;
    const all = await readAll(), cut = Date.now() - 30 * 864e5;
    const jobs = new Map(), map = new Map();
    for (const r of all) {
      if (r.exam || r.t < cut) continue;
      const model = r.segs?.at(-1)?.model ?? r.model;
      if (r.kind === 'job' && r.role !== 'review' && model && r.level) jobs.set(r.id, { k: `${r.executor}|${model}|${r.level}`, bad: ['failed', 'conflict'].includes(r.status) || r.rounds > 1 });
      else if (r.kind === 'verdict' && jobs.has(r.id) && r.verdict !== '通过') jobs.get(r.id).bad = true;
    }
    for (const { k, bad } of jobs.values()) { const x = map.get(k) || { n: 0, bad: 0 }; x.n++; if (bad) x.bad++; map.set(k, x); }
    msCache = { at: Date.now(), map };
    return map;
  }
  async function summaryText(weeks = 2) {
    const s = await summary(weeks);
    return s.weeks.map(text).join('\n');
  }

  // 周一 9 点以后发上周小结（每周只发一次；服务停着错过了，当天晚些时候启动也补发）
  // 心跳从装上那刻开始计时：之后 15 天一次都没发出来就报
  if (!beats.state().weekly) beats.beat('weekly', true, '开始计时，等下个周一发');
  async function alreadySent(sid) {
    for await (const line of logLines(path.join(CONF_DIR, 'events.jsonl'))) {
      if (!line?.includes(sid)) continue;
      try { if (JSON.parse(line)?.sid === sid) return true; } catch { /* 跳过不完整的旧事件 */ }
    }
    return false;
  }
  // 手机提醒最多 500 字。前面的执行者和任务标题很长时，给完整的对照数字留出位置。
  function weeklyMessage(w, changes) {
    const full = '每周用量 · ' + w.text, last = changes ? '\n' + changes : '';
    if (full.length + last.length <= 500) return full + last;
    const comparison = mechText(w.ex.mech, w.ex.mechByLevel);
    const tail = (comparison && full.indexOf(comparison) + comparison.length > 499 - last.length ? '\n' + comparison : '') + last;
    return full.slice(0, 499 - tail.length).replace(/[\uD800-\uDBFF]$/, '') + '…' + tail;
  }
  async function weekly(now = Date.now()) {
    const cur = weekStart(now);
    if (sending.has(STATE) || now - cur < 9 * 3600e3 || now - cur > 24 * 3600e3) return;
    sending.add(STATE);
    try {
      let state = {};
      try { state = JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
      if (state.sent === cur) return;
      const records = await readAll(), w = (await summary(2, records, now)).weeks[1];
      const changes = await weeklyChanges(records, w.from, w.to);
      const hasData = Boolean(w.rows.length || w.gateway || w.ex?.solo || changes);
      if (hasData) {
        const rec = { t: now, ev: 'Flow', sess: '', cwd: '', msg: weeklyMessage(w, changes), slot: '', sid: 'usage-' + cur };
        if (!await alreadySent(rec.sid)) await fsp.appendFile(path.join(CONF_DIR, 'events.jsonl'), JSON.stringify(rec) + '\n');
      }
      // 发出去了才记「本周发过」，失败的 10 分钟后再试
      if (!writeJson(STATE, { ...state, sent: cur })) throw Error('周报标记保存失败，将按事件编号核对后重试');
      beats.beat('weekly', true, hasData ? '上周周报已发' : '上周没派单也没对话，不用发');
    } catch (e) {
      beats.beat('weekly', false, '周报处理失败：' + e.message);
    } finally { sending.delete(STATE); }
  }
  setInterval(() => { weekly().catch(() => {}); }, 10 * 60e3).unref();
  setTimeout(() => { weekly().catch(() => {}); }, 20e3).unref();

  const costOf = r => month.costOf(r, readSubs().prices, r.tok, freeProviders());
  return { record, costOf, summary, summaryText, addTokens, modelStats, weekly, readAll, prune };
};
module.exports.addTokens = addTokens;
module.exports._t = { weekStart, mechInit, mechAdd, mechText, meInit, meAdd, meText, soloInit, soloAdd, soloFinalize, soloText, groupSpend };
