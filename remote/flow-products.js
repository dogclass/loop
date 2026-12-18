'use strict';
// 产品库按仓库长期保存。季度只存汇总，不把任务、决定或信号原文复制进快照。
const fs = require('fs');
const path = require('path');
const { readJson, writeJson } = require('./jsonfile.js');
const { repoKey, normRepo } = require('./flow-repo.js');
const { bj, ymd, TZ } = require('./time.js');

const DAY = 864e5;
const time = v => Number.isSafeInteger(v) && v >= 0 && v < 864e13 - TZ;
const record = v => v && typeof v === 'object' && !Array.isArray(v);
const sum = a => a.reduce((n, v) => n + v, 0);
function median(values) {
  if (!values.length) return null;
  values.sort((a, b) => a - b);
  const m = values.length >> 1;
  return values.length % 2 ? values[m] : (values[m - 1] + values[m]) / 2;
}
function quarter(t, offset = 0) {
  const d = bj(t);
  const month = (Math.floor(d.getUTCMonth() / 3) + offset) * 3;
  const start = Date.UTC(d.getUTCFullYear(), month, 1) - TZ;
  const first = bj(start);
  return { key: first.getUTCFullYear() + '-Q' + (first.getUTCMonth() / 3 + 1), start };
}

// 一条链只取最后合入的分支。归属看合入时刻和合入单，决定可以在上周或上季。
function changes(jobs, usage, from, to) {
  const accepted = new Map(), decisions = new Map();
  for (const j of jobs.values()) {
    const a = j.accepted;
    if (!a?.root || j.exam || !time(a.at)) continue;
    if (!(accepted.get(a.root)?.accepted.at > a.at)) accepted.set(a.root, j);
  }
  for (const d of usage) {
    if (d.kind !== 'decide' || d.exam || !d.id) continue;
    if (!decisions.has(d.id)) decisions.set(d.id, []);
    decisions.get(d.id).push(d);
  }
  const result = [];
  for (const [root, j] of accepted) {
    if (j.accepted.at < from || j.accepted.at >= to) continue;
    const ids = new Set();
    for (let id = j.id; id && !ids.has(id); id = jobs.get(id)?.parent) {
      ids.add(id);
      if (id === root) break;
    }
    ids.add(root); // 中间某张旧单可能没有账本行
    const c = { repo: j.repo, timed: 0, untimed: 0, look: 0, wait: null };
    for (const id of ids) for (const d of decisions.get(id) || []) {
      // decided 只在有 seenAt 时写 look 和 wait。0 是有效测量，total 不能补缺。
      if (!time(d.look)) { c.untimed++; continue; }
      c.timed++;
      c.look += d.look;
      if (time(d.wait)) c.wait = (c.wait ?? 0) + d.wait;
    }
    result.push(c);
  }
  return result;
}
function weeklyLine(jobs, usage, from, to) {
  const samples = changes(jobs, usage, from, to).filter(c => c.timed);
  if (!samples.length) return '';
  const minutes = sum(samples.map(c => c.look)) / samples.length / 60000;
  return '上周每合入一个改动你平均花 ' + Number(minutes.toFixed(1)) + ' 分钟（' + samples.length + ' 个改动）';
}

function groupNames(products) {
  const names = new Map();
  for (const [name, repos] of Object.entries(products || {})) {
    if (Array.isArray(repos)) for (const repo of repos) names.set(normRepo(repo), name);
  }
  return names;
}
function groups(db, products) {
  const names = groupNames(products), byId = new Map();
  for (const repo of Object.keys(db).sort()) {
    const name = names.get(repo);
    // 不同路径的同名仓库仍是两个产品。展示名不当键。
    const id = name ? 'group:' + name : 'repo:' + repo;
    if (!byId.has(id)) byId.set(id, { id, name: name || path.basename(repo) || repo, repos: [] });
    byId.get(id).repos.push(repo);
  }
  return [...byId.values()];
}
function opening(db, repos, at) {
  const entries = repos.map(repo => db[repo]);
  const firstJobAt = Math.min(...entries.map(r => r.firstJobAt));
  // 合并前已有不同的上线记录时不猜日期。整组点过同一次「已上线」才算。
  const launchedAt = entries.every(r => r.launchedAt === entries[0].launchedAt) ? entries[0].launchedAt : null;
  const end = ymd(launchedAt ?? at), start = ymd(firstJobAt);
  const days = new Set();
  let userMs = 0;
  for (const r of entries) {
    for (const d of r.activeDays) if (d >= start && d <= end && !(launchedAt != null && d === end && r.launchDayInactive)) days.add(d);
    userMs += launchedAt == null ? r.userMs : r.launchedUserMs ?? r.userMs;
  }
  return { firstJobAt, launchedAt: launchedAt ?? null, days: (Date.parse(end) - Date.parse(start)) / DAY + 1, activeDays: days.size, userMs };
}
// 老看板没记合入单号，只能从这张卡的运行记录中找最近一次合入。
function fixRun(t) {
  return t.runs?.findLast(r => r.status === 'applied' && r.mention == null && (!t.lastMergeRun || r.id === t.lastMergeRun));
}
function summarize(db, products, jobs, usage, tickets, at) {
  const { key, start } = quarter(at), byRepo = new Map();
  const rows = groups(db, products).map(g => {
    const row = { ...g, opening: opening(db, g.repos, at), merged: 0, timed: 0, untimed: 0, looks: [], waits: [], fixes: [], gone: [] };
    for (const repo of g.repos) byRepo.set(repo, row);
    return row;
  });
  for (const c of changes(jobs, usage, start, at + 1)) {
    const row = byRepo.get(normRepo(c.repo));
    if (!row) continue;
    row.merged++;
    row.untimed += c.untimed;
    row.timed += c.timed;
    if (c.timed) row.looks.push(c.look);
    if (c.wait != null) row.waits.push(c.wait);
  }
  for (const t of tickets) {
    const s = t.signal;
    if (!time(s?.firstAt) || !s.watch) continue;
    const run = fixRun(t);
    if (!run) continue;
    const row = byRepo.get(normRepo(jobs.get(run.id)?.repo) || repoKey(run));
    if (!row) continue;
    const { fixAt, endAt, state } = s.watch;
    const inQuarter = v => time(v) && v >= s.firstAt && v >= start && v <= at;
    if (inQuarter(fixAt)) row.fixes.push(fixAt - s.firstAt);
    // 跨季确认记在消失的季度，不回写合入季。
    if (state === 'gone' && inQuarter(endAt) && (!time(fixAt) || endAt >= fixAt)) row.gone.push(endAt - s.firstAt);
  }
  return { quarter: key, at, rows: rows.map(({ looks, waits, fixes, gone, ...r }) => ({
    ...r, samples: looks.length, medianMs: median(looks), meanMs: looks.length ? sum(looks) / looks.length : null,
    waitMs: median(waits), fixMs: median(fixes), fixSamples: fixes.length, goneMs: median(gone), goneSamples: gone.length
  })) };
}

module.exports = function products({ DIR, getCfg, saveGroups, jobs, tickets, ledger, readUsage, now = Date.now }) {
  const file = path.join(DIR, 'products.json'), dir = path.join(DIR, 'metrics');
  const name = key => path.join(dir, key + '.json');
  const existing = fs.existsSync(file);
  const db = existing ? readJson(file, null) : {};
  const valid = record(db) && Object.entries(db).every(([k, r]) => k && record(r) && time(r.firstJobAt) &&
    Array.isArray(r.activeDays) && r.activeDays.every(d => typeof d === 'string' && /^\d{4}-\d\d-\d\d$/.test(d)) &&
    time(r.userMs) && (r.launchedAt == null || time(r.launchedAt)) && (r.launchedUserMs == null || time(r.launchedUserMs)));
  // 看板的每次变更都会递增版本，同毫秒收到的云端判定也能让缓存失效。
  const watched = () => tickets().filter(t => t.signal?.watch);
  const versions = list => JSON.stringify(list.map(t => [t.id, t.version]));
  let unsaved = false, revision = 0, written = -1, watchedVersions, pending, restoring;
  function check() {
    if (!valid) throw Error('产品库读不出，已保留原文件，请检查 products.json');
    if (unsaved && !flush()) throw Error('产品库没写进去，请检查磁盘和目录权限');
  }
  function flush() {
    unsaved = !writeJson(file, db);
    return !unsaved;
  }
  // 首次升级时，旧用量没有 repo，只有 jobs.json 还在的单能确定归属。
  // 等旧 look 和日期一起落盘，中断后仍从头回填。并发产生的新决定自带 repo，不能算两次。
  function restore(list) {
    if (!existing && list.length && fs.existsSync(path.join(DIR, 'usage.jsonl'))) {
      const byId = new Map(list.filter(j => j.id && !j.exam && time(j.createdAt)).map(j => [j.id, repoKey(j)]));
      restoring = readUsage().then(rows => {
        for (const d of rows) {
          if (d.kind !== 'decide' || d.exam || d.repo != null || !time(d.look)) continue;
          const r = db[byId.get(d.id)];
          if (r) r.userMs += d.look;
        }
      }).catch(e => console.error('产品库旧用量回填失败', e.message)).finally(() => {
        restoring = null;
        flush();
      });
    }
    recordJobs(list);
  }
  // 启动和新建单都按创建时刻补齐首单和活跃日。
  function recordJobs(list, look = 0) {
    if (!valid) return;
    let changed = false;
    for (const j of list) {
      if (j.exam || !time(j.createdAt)) continue;
      const repo = repoKey(j);
      if (!repo) continue;
      const r = db[repo] ??= { firstJobAt: j.createdAt, activeDays: [], userMs: 0 };
      if (j.createdAt < r.firstJobAt) { r.firstJobAt = j.createdAt; changed = true; }
      const day = ymd(j.createdAt);
      if (!r.activeDays.includes(day)) {
        if (r.launchedAt != null && j.createdAt > r.launchedAt && day === ymd(r.launchedAt)) r.launchDayInactive = true;
        r.activeDays.push(day);
        r.activeDays.sort();
        changed = true;
      } else if (r.launchDayInactive && j.createdAt <= r.launchedAt && day === ymd(r.launchedAt)) {
        // 节点补报项目时，先入库的可能是上线后的单。
        delete r.launchDayInactive;
        changed = true;
      }
      if (time(look) && look > 0) {
        // userMs 始终累计。上线后第一次新增用时才需留底，长期不依赖 120 天的用量日志。
        if (r.launchedAt != null) r.launchedUserMs ??= r.userMs;
        r.userMs += look;
        changed = true;
      }
    }
    // 没点开和看了 0 毫秒都不会增加 userMs，但都改变决定计时覆盖率。
    revision++;
    if (changed && !restoring) flush();
  }
  function settings() {
    check();
    const names = groupNames(getCfg().products);
    return { repos: Object.keys(db).sort().map(repo => ({ repo, name: path.basename(repo) || repo, product: names.get(repo) || '' })) };
  }
  function configure(values) {
    check();
    if (!record(values)) throw Error('产品归组格式无效');
    const next = Object.create(null), seen = new Set();
    for (const [name, list] of Object.entries(values)) {
      if (!name || name !== name.trim() || name.length > 80 || /[\x00-\x1f\x7f]/.test(name) ||
          !Array.isArray(list) || !list.length) throw Error('请填写 1–80 字的产品名并选择仓库');
      next[name] = list.map(k => {
        const repo = typeof k === 'string' && normRepo(k);
        if (!repo || !Object.hasOwn(db, repo) || seen.has(repo)) throw Error('仓库未知或重复归组，请刷新后重试');
        seen.add(repo);
        return repo;
      });
    }
    saveGroups(next);
    revision++;
    return settings();
  }
  async function launch(id, values) {
    if (restoring) await restoring;
    check();
    const g = groups(db, getCfg().products).find(p => p.id === id);
    if (!g || JSON.stringify(g.repos) !== JSON.stringify(values?.repos)) throw Error('产品归组已变，请刷新后再确认');
    if (typeof values.launched !== 'boolean') throw Error('上线状态无效');
    const next = { ...db }, at = now();
    if (values.launched && g.repos.every(k => db[k].launchedAt === db[g.repos[0]].launchedAt && db[k].launchedAt != null)) return;
    for (const repo of g.repos) {
      const { launchedAt, launchedUserMs, launchDayInactive, ...r } = db[repo];
      next[repo] = values.launched ? { ...r, launchedAt: at } : r;
    }
    if (!writeJson(file, next)) throw Error('上线状态没写进去，请检查磁盘和目录权限');
    Object.assign(db, next);
    revision++;
  }

  async function snapshot() {
    check();
    const at = now(), { key } = quarter(at), rev = revision, signals = watched();
    const [ledgerRows, usage] = await Promise.all([ledger.jobRows(), readUsage()]);
    // 旧账本缺 repo，账本暂停时信号合入甚至没有对应行。只按同一单号补仓库，不补造 accepted。
    const rows = ledgerRows.jobs;
    for (const t of signals) {
      const id = fixRun(t)?.id;
      if (id && !rows.has(id)) rows.set(id, { id });
    }
    for (const j of jobs()) {
      const r = rows.get(j.id);
      if (r && !r.repo && !j.exam) r.repo = repoKey(j);
    }
    for (const d of usage) {
      if (!d.repo || d.exam || !['job', 'decide'].includes(d.kind)) continue;
      const r = rows.get(d.id);
      if (r && !r.repo) r.repo = normRepo(d.repo);
    }
    const data = summarize(db, getCfg().products, rows, usage, signals, at);
    if (ledgerRows.damaged) data.damaged = true;
    // 读日志期间可能跨过北京零点 / 改了分组。旧季度不再写，改用新时刻重算。
    if (ymd(at) !== ymd(now()) || rev !== revision) return;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!fs.lstatSync(dir).isDirectory()) throw Error('季度快照目录不能是链接');
    if (!writeJson(name(key), data)) throw Error('产品季度快照保存失败，请检查磁盘和目录权限');
    written = rev;
    watchedVersions = versions(signals);
    const oldest = quarter(at, -11).key;
    for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
      if (f.isFile() && /^\d{4}-Q[1-4]\.json$/.test(f.name) && f.name < oldest) fs.unlinkSync(path.join(dir, f.name));
    }
  }
  function readSnapshot(key) {
    const data = readJson(name(key), null);
    if (data?.quarter !== key || !time(data.at) || quarter(data.at).key !== key ||
        !Array.isArray(data.rows) || !data.rows.every(r => typeof r?.id === 'string' && Array.isArray(r.repos) && time(r.opening?.firstJobAt))) return null;
    return data;
  }
  async function daily(refresh = false) {
    if (restoring) await restoring;
    check();
    // 合并并发读。读取期间跨日、归组或新决定使结果失效时，再用最新状态算。
    for (let attempt = 0; attempt <= 3; attempt++) {
      const at = now(), current = readSnapshot(quarter(at).key);
      if (current && ymd(current.at) === ymd(at) &&
          (!refresh || (written === revision && watchedVersions === versions(watched())))) return current;
      if (attempt === 3) throw Error('产品数据已变，请刷新后再看');
      pending ??= snapshot().finally(() => { pending = null; });
      await pending;
    }
  }
  async function report() {
    const current = await daily(true), last = quarter(current.at, -1).key, previous = readSnapshot(last);
    return { current, previous, previousQuarter: last, previousDamaged: !previous && fs.existsSync(name(last)),
      ledger: getCfg().autoOpt?.ledger !== false };
  }
  // 北京时间每天 23:59 落盘。平时错开启动高峰补算，季末最后一分钟启动也能赶上本季。
  function start() {
    const untilClose = () => DAY - (now() + TZ) % DAY - 60000;
    function tick() {
      const delay = untilClose();
      setTimeout(tick, delay > 0 ? delay : delay + DAY).unref();
      return daily(true).catch(e => console.error('产品季度快照失败', e.message));
    }
    setTimeout(tick, Math.max(0, Math.min(30000, untilClose()))).unref();
  }
  return { restore, recordJobs, settings, configure, launch, daily, report, start, invalidate() { revision++; } };
};
Object.assign(module.exports, { quarter, changes, summarize, weeklyLine });
