'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { readJson, writeJson } = require('./jsonfile.js');
const { cmpVer } = require('./tools-refresh/scan.js');
const { byScore } = require('./tools-score.js');
const { taxonomy } = require('./tools-taxonomy.js');
const { iconsName, cleanIcons, versionOf } = require('./tools-icons.js');
const { validateEntry } = require('./tools-refresh/generate.js');
const seed = JSON.parse(fs.readFileSync(path.join(__dirname, 'tools-catalog-data.json'), 'utf8'));
const picks = JSON.parse(fs.readFileSync(path.join(__dirname, 'tools-catalog.json'), 'utf8'));
const tools = require('./tools.js');
const liveName = 'tools-catalog-live.json';
const historyName = 'tools-catalog-history';
const ratingNote = '按公开数据算的口碑分，不是用户评价';
const { policy, params, validPolicy } = require('./tools-policy.js');
const overrides = require('./tools-overrides.js');
const ownMod = require('./tools-own.js');
const { scoreAll } = require('./tools-score.js');
const states = ['listed', 'notRecommended', 'delisted'];
const classes = new Set(taxonomy.map(c => c.id));
const topItems = items => picks.map(p => items.find(e => e.id === p.id)).filter(Boolean);
const side = e => e.channel === 'official' ? 'official' : 'community';
const integer = (v, fallback, max) => v === undefined || !Number.isSafeInteger(Number(v)) ? fallback : Math.max(0, Math.min(max, Number(v)));
const sha40 = v => typeof v === 'string' && /^[0-9a-f]{40}$/.test(v);
const shortText = (v, max) => typeof v === 'string' && v.length <= max;
function validScanHits(list) {
  return Array.isArray(list) && list.length <= params.scanHitsPerEntry && list.every(h => h && typeof h === 'object' &&
    sha40(h.commit) && sha40(h.blob) && shortText(h.file, 512) && !!h.file && Number.isSafeInteger(h.line) && h.line > 0 &&
    shortText(h.p, 40) && !!h.p && shortText(h.text, 200) && (h.held === undefined || h.held === true) &&
    Object.keys(h).every(k => ['commit', 'file', 'blob', 'line', 'p', 'text', 'held'].includes(k)));
}
function validateSnapshot(snapshot) {
  if (!Array.isArray(snapshot?.items) || !snapshot.items.length || !snapshot.updatedAt) throw Error('目录快照格式错误');
  const ids = new Set();
  for (const e of snapshot.items) {
    if (!e || typeof e.id !== 'string' || !e.id || ids.has(e.id) || !['mcp', 'skill', 'set'].includes(e.kind) || typeof e.name !== 'string' || !Array.isArray(e.flags) || !Array.isArray(e.cats) || !states.includes(e.status) || !['official', 'popular', 'pro', 'nominated'].includes(e.channel) || !classes.has(e.cat) || !e.cats?.includes(e.cat) || !e.cats.every(c => classes.has(c)) || !['default', 'hot', 'rating'].every(k => Number.isFinite(e.scores?.[k]))) throw Error('目录条目格式错误');
    if (e.scope !== undefined && !['public', 'team', 'own'].includes(e.scope)) throw Error('目录条目范围错误');
    if (!ownMod.validChecks(e.checks) ||
        (e.source !== undefined && !Array.isArray(e.source) && !ownMod.validSource(e.source)) ||
        e.addedAt !== undefined && typeof e.addedAt !== 'string' && !Number.isFinite(e.addedAt)) throw Error('目录收录记录格式错误');
    if (!e.flags.every(f => typeof f === 'string') || e.malicious !== undefined && (
      !Array.isArray(e.malicious) || !e.malicious.every(m => typeof m?.advisory === 'string' && typeof m.pin === 'string')
    )) throw Error('目录异常记录格式错误');
    const pin = value => typeof value === 'string' && value.length <= 80 && /^(?:\d+\.\d+\.\d+|[0-9a-f]{40})$/.test(value);
    if (e.pinHistory !== undefined && (!Array.isArray(e.pinHistory) || e.pinHistory.length > params.historyPins || !e.pinHistory.every(pin)) ||
        e.advisories !== undefined && (!Array.isArray(e.advisories) || !e.advisories.every(m => pin(m?.pin) && typeof m.advisory === 'string' && m.advisory.length <= 80)) ||
        e.rules !== undefined && (!Array.isArray(e.rules) || !e.rules.every(id => typeof id === 'string' && id.length <= 80)) ||
        e.override !== undefined && !overrides.validOverride(e.override)) throw Error('目录收录记录格式错误');
    // 脚本命中只是给维护者看的参考：格式不对就丢掉这一项，不为它拒收整份目录
    if (e.scanHits !== undefined && !validScanHits(e.scanHits)) delete e.scanHits;
    validateEntry(e);
    ids.add(e.id);
    e.trust = side(e);
  }
  return snapshot;
}
function project(e) {
  const result = {};
  for (const k of ['id', 'name', 'title', 'description', 'kind', 'cat', 'cats', 'channel', 'trust', 'status', 'flags', 'setup', 'pin', 'repo', 'license', 'reason', 'proReasons', 'transport', 'command', 'args', 'url', 'commit', 'envKeys', 'subdir', 'dirName', 'memberCount', 'updatedAt', 'stars', 'rules', 'advisories', 'override', 'checks', 'addedAt']) {
    if (e[k] !== undefined) result[k] = e[k];
  }
  if (e.source && !Array.isArray(e.source)) result.source = e.source;
  result.scope = e.scope || 'public';
  result.scores = Object.fromEntries(['default', 'hot', 'rating', 'imputed'].map(k => [k, e.scores[k]]));
  result.imputed = !!e.scores.imputed;
  result.category = taxonomy.find(t => t.id === e.cat).name;
  return result;
}
function listing(snapshot, q = {}) {
  const top = String(q.top) === '1',
    sync = String(q.sync) === '1';
  const caps = new Set(String(q.caps || '').split(',').map(s => s.trim()).filter(Boolean));
  const legacySync = sync && !caps.has('nominated');
  const baseItems = sync
    ? snapshot.items.filter(e => legacySync ? (e.scope || 'public') === 'public' : (e.scope || 'public') !== 'own')
    : snapshot.items;
  const scopeCounts = { all: 0, public: 0, team: 0, own: 0 };
  for (const e of baseItems) {
    if (e.status !== 'listed') continue;
    const sc = e.scope || 'public';
    scopeCounts.all++;
    if (Object.hasOwn(scopeCounts, sc)) scopeCounts[sc]++;
  }
  const hasScope = 'scope' in q && q.scope !== undefined && q.scope !== '';
  const activeScope = hasScope && ['all', 'public', 'team', 'own'].includes(q.scope) ? q.scope : 'all';
  const scoped = activeScope === 'all' ? baseItems : baseItems.filter(e => (e.scope || 'public') === activeScope);
  const counts = Object.fromEntries(taxonomy.map(c => [c.id, Object.fromEntries(['mcp', 'skill', 'set'].map(k => [k, {
    official: 0,
    community: 0
  }]))]));
  // 一条可以挂几个分类，各类相加会重复数；「全部」另给一份不重复的
  const countsAll = Object.fromEntries(['mcp', 'skill', 'set'].map(k => [k, { official: 0, community: 0 }]));
  for (const e of scoped) if (e.status === 'listed') { countsAll[e.kind][side(e)]++; for (const cat of e.cats) counts[cat][e.kind][side(e)]++; }
  // 回环工具页「按场景找」（O5）一次带几个分类，逗号隔开；认不出的分类照旧什么也不出
  const wantCats = q.cat ? String(q.cat).split(',').filter(c => classes.has(c)) : [];
  const query = String(q.q || '').trim().toLowerCase();
  const items = (top ? topItems(scoped) : scoped).filter(e => (sync || e.status === 'listed' || query && e.status === 'notRecommended') && (!q.cat || wantCats.some(c => e.cats.includes(c))) && (!q.side || q.side === side(e)) && (!q.kind || q.kind === 'all' || q.kind === e.kind) && (!query || [e.id, e.name, e.title, e.description, e.repo, e.cat].some(v => String(v || '').toLowerCase().includes(query))));
  const sort = !top && ['hot', 'rating'].includes(q.sort) ? q.sort : 'default';
  items.sort(byScore(sort));
  const offset = top ? 0 : integer(q.offset, 0, Number.MAX_SAFE_INTEGER);
  const limit = top ? items.length : integer(q.limit, 60, 200);
  return {
    items: items.slice(offset, offset + limit).map(e => {
      const row = sync && !e.members ? { ...e, scope: e.scope || 'public' } : project(e);
      if (legacySync) {
        if (row.channel === 'nominated') row.channel = 'pro';
        delete row.scope;
      }
      return row;
    }),
    total: items.length,
    offset,
    counts,
    countsAll,
    ...(hasScope && { scopeCounts }),
    taxonomy,
    updatedAt: snapshot.updatedAt,
    // 上次刷新时因脚本命中被保留在旧版本 / 标不推荐、等维护者看的条目数（回环据此提示去控制台窗口处理）
    scanPending: snapshot.items.filter(e => e.scanHits?.length).length,
    ...(sort === 'rating' && {
      ratingNote
    })
  };
}
function match(items, spec) {
  if (!spec) return null;
  if (spec.kind === 'skill') {
    const repo = String(spec.repo || '').toLowerCase();
    return items.find(e => e.kind !== 'mcp' && e.repo?.toLowerCase() === repo && (e.members || [e]).some(m => spec.source && spec.subdir === undefined ? m.dirName === spec.dirName : (m.subdir || '') === (spec.subdir || '')));
  }
  const key = spec.key || tools.canonicalMcpIdentity(spec).key;
  const matches = items.filter(e => e.kind === 'mcp' && tools.canonicalMcpIdentity(e).key === key);
  return matches.find(e => e.name === spec.name) || matches[0];
}
function catalogRow(items, scanned) {
  const pick = picks.find(p => p.archivedKey === scanned.key);
  const replacement = pick && items.find(e => e.id === (pick.replaceWith || pick.id));
  if (replacement) return {
    id: replacement.id,
    status: 'notRecommended',
    rules: ['H-ACTIVE'],
    reason: '这个包已被官方归档，建议换成 ' + replacement.title,
    replaceWith: {
      id: replacement.id,
      title: replacement.title
    }
  };
  const e = match(items, scanned);
  if (e) return {
    id: e.id,
    status: e.status,
    ...(e.rules?.length && { rules: e.rules }),
    ...(e.advisories?.length && { advisories: e.advisories }),
    // 界面拿它取出品方头像（owner/name）；归档替换的那种不带，免得给旧包挂上新出品方的头像
    ...(e.repo && {
      repo: e.repo
    }),
    ...(e.reason && {
      reason: e.reason
    }),
    ...(scanned.pin && (e.kind === 'mcp' ?
      e.transport === 'stdio' && /^\d+\.\d+\.\d+$/.test(scanned.pin) && cmpVer(e.pin,scanned.pin)>0 :
      e.pin !== scanned.pin) && {
      latestPin: e.pin
    })
  };
}
function directory({
  dir,
  localControl,
  upstream,
  fetchFn,
  now = Date.now,
  ttl = 21600000,
  isTeam
}) {
  const own = ownMod.ownStore({
    dir,
    now,
    scopeForLocal: () => localControl ? 'own' : ((isTeam ? isTeam() : true) ? 'team' : 'own')
  });
  const bundled = {
    items: seed,
    updatedAt: seed[0].updatedAt
  };
  const file = dir && path.join(dir, liveName);
  let stamp,
    cached = bundled,
    lastPull = -Infinity,
    pulling;
  function fileStamp(name) {
    try {
      const stat = fs.statSync(name);
      return [stat.ino, stat.mtimeMs, stat.size].join('/');
    } catch { return ''; }
  }
  function current() {
    if (!file || localControl && !upstream) return bundled;
    const liveStamp = fileStamp(file);
    const key = liveStamp + ':' + (localControl ? '' : fileStamp(path.join(dir, overrides.filename)));
    if (key === stamp) return cached;
    let snapshot = bundled;
    if (liveStamp) {
      try {
        const loaded = validateSnapshot(readJson(file));
        if (localControl && loaded.policy !== undefined && !validPolicy(loaded.policy)) {
          console.error('上游收录标准格式无效，使用内置标准');
          delete loaded.policy;
        }
        if (!localControl || loaded.upstream === upstream) snapshot = loaded;
      } catch (err) {
        console.error('目录快照读不了，退回内置目录：' + err.message);
      }
    }
    if (!localControl) {
      const active = overrides.readOverrides(dir, snapshot.items);
      if (active.size) snapshot = overrides.applyOverrides(snapshot, active);
    }
    cached = snapshot;
    stamp = key;
    return cached;
  }
  async function request(route) {
    const r = await fetchFn(new URL(route, upstream), {
      redirect: 'error',
      signal: AbortSignal.timeout(10000)
    });
    if (!r.ok) throw Error('控制面目录拉取失败');
    return r.json();
  }
  async function pull() {
    const items = [];
    let updatedAt, total;
    do {
      const page = await request('/flow/tools/catalog?sync=1&caps=nominated&limit=200&offset=' + items.length);
      if (updatedAt && updatedAt !== page.updatedAt || !Number.isSafeInteger(page.total) || page.total > 20000 || !page.items?.length) throw Error('目录分页变化');
      updatedAt = page.updatedAt;
      total = page.total;
      for (const row of page.items) {
        const e = row.kind === 'set' ? await request('/flow/tools/catalog/item?caps=nominated&id=' + encodeURIComponent(row.id)) : row;
        if (e.id !== row.id) throw Error('目录条目不匹配');
        items.push(e);
      }
    } while (items.length < total);
    const latest = await request('/flow/tools/catalog?sync=1&caps=nominated&limit=0');
    if (latest.updatedAt !== updatedAt) throw Error('目录已更新');
    if (items.length !== total) throw Error('目录分页总数不匹配');
    const snapshot = validateSnapshot({
      items,
      updatedAt,
      pulledAt: now(),
      upstream
    });
    // 旧上游没有标准接口；刷新目录仍能完成，同一上游的已缓存标准继续可读。
    try {
      const received = await request('/flow/tools/catalog/policy');
      if (validPolicy(received)) snapshot.policy = { version: received.version, rules: received.rules };
      else console.error('上游收录标准格式无效，使用内置标准');
    } catch (err) {
      if (err instanceof SyntaxError) console.error('上游收录标准无法解析，使用内置标准');
      else if (current().upstream === upstream) snapshot.policy = current().policy;
    }
    if (!writeJson(file, snapshot)) throw Error('目录缓存写入失败');
    const pubOnly = items.filter(e => (e.scope || 'public') === 'public');
    if (Array.isArray(latest.ownStatuses)) own.applyUpstreamStatuses(latest.ownStatuses, pubOnly);
    else own.prunePublic(pubOnly);
    const changes = await request('/flow/tools/catalog/changes?limit=90');
    if (Array.isArray(changes)) writeJson(path.join(dir, 'tools-catalog-changes.json'), changes);
    try {
      const got = cleanIcons((await request('/flow/tools/catalog/icons')).icons);
      writeJson(iconFile, { version: versionOf(got), upstream, icons: got });
    } catch { /* 旧版控制面没有图标接口：界面照旧自己连 GitHub 取头像 */ }
  }
  // 图标缓存：控制面刷新时存的出品方头像；本机控制面接了上游就用从上游拉来的那一份，没接就用自己每天取的。
  // 文件记着是哪台上游给的，换了上游（或接上、断开）旧的那份不再用。读出来再过一遍校验。
  const iconFile = dir && path.join(dir, iconsName),
    noIcons = { version: '', icons: {} };
  let iconStamp,
    iconCache = noIcons;
  function icons() {
    if (!iconFile) return noIcons;
    try {
      const s = fs.statSync(iconFile),
        key = [s.ino, s.mtimeMs, s.size].join('/');
      if (key !== iconStamp) {
        const saved = readJson(iconFile, {}),
          clean = localControl && saved.upstream !== upstream ? {} : cleanIcons(saved.icons);
        iconCache = { version: versionOf(clean), icons: clean };
        iconStamp = key;
      }
      return iconCache;
    } catch {
      return noIcons;
    }
  }
  async function ready() {
    if (localControl && upstream && lastPull === -Infinity) {
      const saved = current();
      if (saved.upstream === upstream && Number.isFinite(saved.pulledAt) && saved.pulledAt <= now()) lastPull = saved.pulledAt;
    }
    if (localControl && upstream && file && now() - lastPull >= ttl && !pulling) {
      // 拉失败（VPS 没连上、隧道没起）10 分钟后再试，不等满 6 小时
      pulling = pull().then(() => { lastPull = now(); }, () => { lastPull = now() - ttl + Math.min(ttl, 600000); }).finally(() => {
        pulling = null;
      });
    }
    // 手里已经有这台 VPS 的目录就先用着，后台拉完下次生效；第一次（还没有）才等
    if (pulling && current().upstream !== upstream) await pulling;
    return current();
  }
  function changes(limit) {
    const n = integer(limit, 10, 90);
    if (!dir) return [];
    if (localControl) return upstream ? readJson(path.join(dir, 'tools-catalog-changes.json'), []).slice(0, n) : [];
    const folder = path.join(dir, historyName);
    if (!fs.existsSync(folder)) return [];
    return fs.readdirSync(folder).filter(f => /^\d+\.json$/.test(f)).sort((a, b) => parseInt(b) - parseInt(a)).slice(0, n).map(f => readJson(path.join(folder, f))).filter(Boolean);
  }
  function setOverride(action, id, reason) {
    if (localControl || !dir) throw Object.assign(Error('请在公共目录控制面操作'), { status: 403 });
    const snapshot = current();
    const previous = snapshot.items.find(e => e.id === id);
    if (!previous) throw Object.assign(Error('目录中没有这个条目'), { status: 404 });
    const map = overrides.readOverrides(dir, snapshot.items);
    const at = now();
    if (action === 'catalog-delist') {
      reason = overrides.cleanReason(reason);
      if (!reason) throw Object.assign(Error('请填写 1 到 ' + params.overrideReasonChars + ' 字的下架原因'), { status: 400 });
      map.set(id, { by: 'owner', reason, at });
    } else if (!map.delete(id)) {
      throw Object.assign(Error('条目没有手动下架记录'), { status: 409 });
    }
    const next = overrides.applyOverrides(snapshot, map);
    next.updatedAt = new Date(Math.max(at, (Date.parse(snapshot.updatedAt) || 0) + 1)).toISOString();
    validateSnapshot(next);
    const row = next.items.find(e => e.id === id);
    const changes = require('./tools-refresh/vet.js').diff(snapshot.items, next.items, at);
    const key = row.status === 'listed' ? 'restored' : row.status;
    changes[key] = [{ id, title: row.title, rules: [...new Set([...(row.rules || []), 'A-OWNER'])], by: 'owner', level: row.level,
      reason: row.reason || '维护者恢复上架', action }];
    overrides.save(path.join(dir, overrides.filename), Object.fromEntries(map));
    overrides.save(file, next);
    overrides.saveHistory(path.join(dir, historyName), changes);
    return { ok: true };
  }
  function allItems({ forNode = false } = {}) {
    const base = current().items;
    const hasTeam = !localControl && (isTeam ? isTeam() : true);
    if (forNode) {
      if (!hasTeam) return base.filter(e => (e.scope || 'public') !== 'own').map(e => ({ ...e, scope: e.scope || 'public' }));
      let ownItems = [];
      try { ownItems = own.read().items; } catch (err) { console.error(err.message); }
      return ownMod.mergeWithOwn(base, ownItems, { includeOwn: true, teamScope: true });
    }
    let ownItems = [];
    try { ownItems = own.read().items; } catch (err) { console.error(err.message); }
    return ownMod.mergeWithOwn(base, ownItems, { includeOwn: true, teamScope: false });
  }
  function mergedSnapshot({ forNode = false } = {}) {
    const snap = current();
    return { ...snap, items: allItems({ forNode }) };
  }
  function removeOwn(id) {
    if (localControl && current().items.some(e => e.id === id && e.scope === 'team')) {
      throw Object.assign(Error('团队条目由上游控制面管理，本机只读'), { status: 403 });
    }
    return own.remove(id);
  }
  function publishNomination(entry, { at = now() } = {}) {
    if (localControl || !dir) throw Object.assign(Error('请在公共目录控制面操作'), { status: 403 });
    const snapshot = current();
    const base = overrides.baseItems(snapshot);
    const updatedAt = new Date(Math.max(at, (Date.parse(snapshot.updatedAt) || 0) + 1)).toISOString();
    const clean = { ...entry, status: 'listed', updatedAt };
    delete clean.scope;
    delete clean.checks;
    delete clean.source;
    delete clean.addedAt;
    const dup = snapshot.items.find(e => e.id === clean.id || ownMod.samePackage(e, clean));
    if (dup) {
      throw Object.assign(Error('公共目录已有同包条目：' + dup.id), { status: 409, publicId: dup.id });
    }
    const items = [...base, clean];
    const scores = scoreAll(items, { today: updatedAt });
    const scoredItems = items.map(e => ({
      ...e,
      scores: { ...scores[e.id], imputed: !!scores[e.id].imputed.length }
    }));
    const next = overrides.applyOverrides({ updatedAt, items: scoredItems }, overrides.readOverrides(dir, snapshot.items));
    validateSnapshot(structuredClone(next));
    const published = next.items.find(e => e.id === clean.id);
    const changes = require('./tools-refresh/vet.js').diff(snapshot.items, next.items, at);
    changes.added = [{ id: published.id, title: published.title, rules: published.rules || [], by: 'nomination' }];
    overrides.save(file, next);
    overrides.saveHistory(path.join(dir, historyName), changes);
    own.prunePublic([published]);
    return published;
  }
  // 因脚本命中被保留在旧版本 / 标不推荐的条目和每处命中；seen = 维护者已签过「已看」（下次刷新生效）
  function scanHitList() {
    if (localControl || !dir) return [];
    const seen = overrides.readReviews(dir);
    return current().items.filter(e => e.scanHits?.length).map(e => ({
      id: e.id, title: e.title || e.name, repo: e.repo, status: e.status, commit: e.commit,
      hits: e.scanHits.map(h => ({ ...h, seen: seen.has(overrides.reviewKey(e.repo, h.file, h.blob, h.p)) }))
    }));
  }
  function markReviewed(id, file, blob, pattern) {
    if (localControl || !dir) throw Object.assign(Error('请在公共目录控制面操作'), { status: 403 });
    const e = current().items.find(row => row.id === id);
    if (!e) throw Object.assign(Error('目录中没有这个条目'), { status: 404 });
    // 只能签目录里确实列着的命中，不能凭空记一条放行
    if (!e.scanHits?.some(h => h.file === file && h.blob === blob && h.p === pattern)) throw Object.assign(Error('这一处命中已不在目录里，请刷新后再看'), { status: 409 });
    overrides.addReview(dir, overrides.reviewKey(e.repo, file, blob, pattern), now());
    return { ok: true };
  }
  return {
    current,
    allItems,
    mergedSnapshot,
    own,
    removeOwn,
    publishNomination,
    setOverride,
    scanHitList,
    markReviewed,
    listOverrides: () => localControl ? [] : current().items.filter(e => e.override && e.status === 'delisted')
      .map(e => ({ id: e.id, title: e.title || e.name, reason: e.override.reason, at: e.override.at })),
    policy: () => localControl && upstream && current().policy || policy,
    ready,
    changes,
    icons
  };
}
module.exports = {
  liveName,
  historyName,
  directory,
  project,
  listing,
  match,
  catalogRow,
  topItems,
  validateSnapshot,
  seed,
  picks
};
