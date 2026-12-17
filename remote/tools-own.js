'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { readJson, writeJson } = require('./jsonfile.js');
const { ymd } = require('./time.js');
const { params, hits } = require('./tools-policy.js');
const { scoreAll } = require('./tools-score.js');
const { taxonomy } = require('./tools-taxonomy.js');
const { validateEntry } = require('./tools-refresh/generate.js');
const { vet } = require('./tools-refresh/vet.js');
const { network, digest } = require('./tools-refresh/network.js');
const tools = require('./tools.js');

const ownName = 'tools-catalog-own.json';
const nodeOwnName = 'tools-node-own.json';
const recheckStateName = 'tools-own-recheck.json';
const classes = new Set(taxonomy.map(c => c.id));
const states = ['listed', 'notRecommended', 'delisted'];
const channels = ['official', 'popular', 'pro', 'nominated'];

function fault(status, message, extra) {
  return Object.assign(new Error(message), { status, ...extra });
}

function readJsonStrict(file, label) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return { exists: false, data: null };
    throw fault(503, label + '读取失败，已暂停操作以防覆盖数据');
  }
  try {
    return { exists: true, data: JSON.parse(text) };
  } catch {
    throw fault(503, label + '已损坏，已暂停操作以防覆盖数据');
  }
}

function validChecks(checks) {
  if (checks === undefined) return true;
  return Array.isArray(checks) && checks.length <= 32 && checks.every(c =>
    c && typeof c === 'object' &&
    typeof c.rule === 'string' && c.rule.length > 0 && c.rule.length <= 80 &&
    typeof c.ok === 'boolean' &&
    typeof c.detail === 'string' && c.detail.length <= 400
  );
}

function validSource(source) {
  if (source === undefined) return true;
  return source !== null && typeof source === 'object' && !Array.isArray(source) &&
    typeof source.url === 'string' && source.url.length > 0 && source.url.length <= params.nominationUrlChars;
}

function validOwnEntry(e) {
  if (!e || typeof e !== 'object') return false;
  if (typeof e.id !== 'string' || !/^own:[A-Za-z0-9._-]+$/.test(e.id) || e.id.length > 120) return false;
  if (!['mcp', 'skill', 'set'].includes(e.kind) || typeof e.name !== 'string' || !Array.isArray(e.flags) || !Array.isArray(e.cats)) return false;
  if (!states.includes(e.status) || !channels.includes(e.channel)) return false;
  if (!classes.has(e.cat) || !e.cats.includes(e.cat) || !e.cats.every(c => classes.has(c))) return false;
  if (!['default', 'hot', 'rating'].every(k => Number.isFinite(e.scores?.[k]))) return false;
  if (!validChecks(e.checks) || !validSource(e.source)) return false;
  if (e.addedAt !== undefined && typeof e.addedAt !== 'string' && !Number.isFinite(e.addedAt)) return false;
  try {
    validateEntry(e);
  } catch {
    return false;
  }
  return true;
}

function entryIdentityKey(e) {
  if (!e || typeof e !== 'object') return '';
  if (e.kind === 'mcp') return tools.canonicalMcpIdentity(e).key;
  const repo = String(e.repo || '').toLowerCase();
  if (!repo) return '';
  if (e.kind === 'set') return 'set:' + repo;
  return 'skill:' + repo + ':' + String(e.subdir || '');
}

function ownId(e) {
  const key = entryIdentityKey(e) || (String(e.repo || e.name || 'item') + '|' + String(e.kind || ''));
  return 'own:' + digest(key).slice(0, 20);
}

function samePackage(a, b) {
  if (!a || !b) return false;
  if (a.kind === 'mcp' || b.kind === 'mcp') {
    if (a.kind !== 'mcp' || b.kind !== 'mcp') return false;
    const ka = tools.canonicalMcpIdentity(a).key;
    const kb = tools.canonicalMcpIdentity(b).key;
    return Boolean(ka && kb && ka === kb);
  }
  const ra = String(a.repo || '').toLowerCase();
  const rb = String(b.repo || '').toLowerCase();
  if (!ra || !rb || ra !== rb) return false;
  if (a.kind === 'set' && b.kind === 'set') return true;
  const ma = a.members || [a];
  const mb = b.members || [b];
  return ma.some(x => mb.some(y => (x.subdir || '') === (y.subdir || '')));
}

function sanitizeOwnItem(e, scope) {
  return {
    ...e,
    scope,
    trust: e.channel === 'official' ? 'official' : 'community',
  };
}

function ownStore({ dir, now = Date.now, scopeForLocal = () => 'own' } = {}) {
  const file = dir && path.join(dir, ownName);

  function read() {
    if (!file) return { updatedAt: '', items: [] };
    const { exists, data: raw } = readJsonStrict(file, '自家目录文件');
    if (!exists) return { updatedAt: '', items: [] };
    if (!raw || typeof raw !== 'object' || (!Array.isArray(raw) && raw.items !== undefined && !Array.isArray(raw.items))) {
      throw fault(503, '自家目录文件格式损坏，已暂停操作以防覆盖数据');
    }
    const list = Array.isArray(raw) ? raw : (Array.isArray(raw.items) ? raw.items : []);
    const scope = scopeForLocal();
    const seen = new Set();
    const items = [];
    for (const row of list) {
      if (!validOwnEntry(row) || seen.has(row.id)) continue;
      seen.add(row.id);
      items.push(sanitizeOwnItem(row, scope));
      if (items.length >= params.ownMaxItems) break;
    }
    return { updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '', items };
  }

  function write(items) {
    if (!file) throw fault(500, '缺少目录存储路径');
    if (items.length > params.ownMaxItems) {
      throw fault(409, '自家目录已达上限（最多 ' + params.ownMaxItems + ' 条），请先移除不用的条目');
    }
    const scope = scopeForLocal();
    const clean = items.map(e => sanitizeOwnItem(e, scope));
    for (const e of clean) {
      if (!validOwnEntry(e)) throw fault(400, '自家目录条目格式无效');
    }
    const payload = { updatedAt: new Date(now()).toISOString(), items: clean };
    if (!writeJson(file, payload)) throw fault(500, '自家目录保存失败');
    return payload;
  }

  function upsert(entry, { publicItems = [], insertOnly = false } = {}) {
    const scope = scopeForLocal();
    const current = read().items;
    if (publicItems.some(p => samePackage(p, entry))) {
      const pruned = current.filter(e => !samePackage(e, entry));
      if (pruned.length !== current.length) write(pruned);
      return { skipped: 'public' };
    }
    const id = typeof entry.id === 'string' && entry.id.startsWith('own:') ? entry.id : ownId(entry);
    const nextEntry = sanitizeOwnItem({
      ...entry,
      id,
      addedAt: entry.addedAt || new Date(now()).toISOString(),
    }, scope);
    if (!validOwnEntry(nextEntry)) throw fault(400, '自家目录条目格式无效');
    const idx = current.findIndex(e => e.id === nextEntry.id || samePackage(e, nextEntry));
    if (idx >= 0) {
      if (insertOnly) return { ok: true, existing: true, entry: current[idx] };
      const prev = current[idx];
      current[idx] = { ...nextEntry, id: prev.id, addedAt: prev.addedAt || nextEntry.addedAt };
      write(current);
      return { ok: true, entry: current[idx] };
    }
    if (current.length >= params.ownMaxItems) {
      throw fault(409, '自家目录已达上限（最多 ' + params.ownMaxItems + ' 条），请先移除不用的条目');
    }
    current.push(nextEntry);
    write(current);
    return { ok: true, entry: nextEntry };
  }

  function remove(id) {
    const current = read().items;
    const next = current.filter(e => e.id !== id);
    if (next.length === current.length) throw fault(404, '自家目录中没有这个条目');
    write(next);
    return { ok: true };
  }

  function prunePublic(publicItems) {
    if (!publicItems?.length) return 0;
    const current = read().items;
    const next = current.filter(e => !publicItems.some(p => samePackage(p, e)));
    if (next.length === current.length) return 0;
    write(next);
    return current.length - next.length;
  }

  function applyUpstreamStatuses(statuses, publicItems = []) {
    const current = read().items;
    if (!current.length) return 0;
    let changed = 0;
    const kept = [];
    for (const item of current) {
      if (publicItems.some(p => samePackage(p, item))) {
        changed++;
        continue;
      }
      const matchRow = Array.isArray(statuses)
        ? statuses.find(s => s && (s.id === item.id || samePackage(s, item)))
        : null;
      if (!matchRow) {
        kept.push(item);
        continue;
      }
      const sev = { listed: 0, notRecommended: 1, delisted: 2 };
      const curSev = sev[item.status] ?? 0;
      const nextSev = states.includes(matchRow.status) ? (sev[matchRow.status] ?? 0) : curSev;
      const upstreamNewer = Boolean(
        matchRow.updatedAt && item.updatedAt &&
        Number.isFinite(Date.parse(matchRow.updatedAt)) &&
        Number.isFinite(Date.parse(item.updatedAt)) &&
        Date.parse(matchRow.updatedAt) > Date.parse(item.updatedAt)
      );
      const applyStatus = states.includes(matchRow.status) && (nextSev >= curSev || upstreamNewer);
      const updated = {
        ...item,
        status: applyStatus ? matchRow.status : item.status,
        level: applyStatus && matchRow.level !== undefined ? matchRow.level : item.level,
        reason: applyStatus && matchRow.reason !== undefined ? matchRow.reason : item.reason,
        rules: applyStatus && Array.isArray(matchRow.rules) ? matchRow.rules : item.rules,
        malicious: Array.isArray(matchRow.malicious) && (applyStatus || matchRow.malicious.length) ? matchRow.malicious : item.malicious,
        advisories: Array.isArray(matchRow.advisories) && (applyStatus || matchRow.advisories.length) ? matchRow.advisories : item.advisories,
        pin: matchRow.pin || item.pin,
        commit: matchRow.commit !== undefined ? matchRow.commit : item.commit,
        pinPublished: matchRow.pinPublished !== undefined ? matchRow.pinPublished : item.pinPublished,
        pinHistory: matchRow.pinHistory !== undefined ? matchRow.pinHistory : item.pinHistory,
        args: matchRow.args !== undefined ? matchRow.args : item.args,
        members: matchRow.members !== undefined ? matchRow.members : item.members,
        metrics: matchRow.metrics !== undefined ? matchRow.metrics : item.metrics,
        scores: matchRow.scores !== undefined ? matchRow.scores : item.scores,
        flags: Array.isArray(matchRow.flags) ? matchRow.flags : item.flags,
        channel: channels.includes(matchRow.channel) ? matchRow.channel : item.channel,
        updatedAt: upstreamNewer ? matchRow.updatedAt : (item.updatedAt || matchRow.updatedAt),
      };
      if (validOwnEntry(updated) && JSON.stringify(updated) !== JSON.stringify(item)) {
        kept.push(updated);
        changed++;
      } else {
        kept.push(item);
      }
    }
    if (changed) write(kept);
    return changed;
  }

  return { file, read, write, upsert, remove, prunePublic, applyUpstreamStatuses };
}

function nodeOwnStore({ dir, now = Date.now } = {}) {
  const file = dir && path.join(dir, nodeOwnName);

  function readAll() {
    if (!file) return Object.create(null);
    const { exists, data: raw } = readJsonStrict(file, '节点代查清单文件');
    if (!exists) return Object.create(null);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw fault(503, '节点代查清单文件格式损坏，已暂停操作以防覆盖数据');
    }
    const out = Object.create(null);
    for (const [node, rows] of Object.entries(raw)) {
      if (!Array.isArray(rows)) continue;
      out[node] = rows.filter(validOwnEntry).slice(0, params.upstreamNodeOwnMax);
    }
    return out;
  }

  function writeAll(map) {
    if (!file) return;
    if (!writeJson(file, map)) throw fault(500, '节点代查清单保存失败');
  }

  function list(nodeName) {
    const all = readAll();
    return all[nodeName] || [];
  }

  function upsert(nodeName, entry, { publicItems = [], insertOnly = false } = {}) {
    if (!file || !nodeName) return { ok: false };
    const all = readAll();
    const listForNode = [...(all[nodeName] || [])];
    if (publicItems.some(p => samePackage(p, entry))) {
      const pruned = listForNode.filter(e => !samePackage(e, entry));
      if (pruned.length !== listForNode.length) {
        all[nodeName] = pruned;
        writeAll(all);
      }
      return { skipped: 'public' };
    }
    const id = typeof entry.id === 'string' && entry.id.startsWith('own:') ? entry.id : ownId(entry);
    const nextEntry = sanitizeOwnItem({
      ...entry,
      id,
      addedAt: entry.addedAt || new Date(now()).toISOString(),
    }, 'own');
    if (!validOwnEntry(nextEntry)) return { ok: false };
    const idx = listForNode.findIndex(e => e.id === nextEntry.id || samePackage(e, nextEntry));
    if (idx >= 0) {
      if (insertOnly) return { ok: true, existing: true, entry: listForNode[idx] };
      listForNode[idx] = { ...nextEntry, id: listForNode[idx].id, addedAt: listForNode[idx].addedAt || nextEntry.addedAt };
    } else {
      if (listForNode.length >= params.upstreamNodeOwnMax) return { ok: false, full: true };
      listForNode.push(nextEntry);
    }
    all[nodeName] = listForNode;
    writeAll(all);
    return { ok: true, entry: nextEntry };
  }

  function removeNode(nodeName) {
    if (!file || !nodeName) return false;
    const all = readAll();
    if (!Object.hasOwn(all, nodeName)) return false;
    delete all[nodeName];
    writeAll(all);
    return true;
  }

  function prunePublic(publicItems) {
    if (!file || !publicItems?.length) return 0;
    const all = readAll();
    let removed = 0;
    for (const [node, rows] of Object.entries(all)) {
      const kept = rows.filter(e => !publicItems.some(p => samePackage(p, e)));
      if (kept.length !== rows.length) {
        removed += rows.length - kept.length;
        if (kept.length) all[node] = kept;
        else delete all[node];
      }
    }
    if (removed) writeAll(all);
    return removed;
  }

  return { file, readAll, writeAll, list, upsert, removeNode, prunePublic };
}

function mergeWithOwn(publicItems, ownItems, { includeOwn = true, teamScope = false } = {}) {
  const result = publicItems.map(e => ({ ...e, scope: e.scope || 'public' }));
  if (!includeOwn || !ownItems?.length) return result;
  const pubOnly = result.filter(e => (e.scope || 'public') === 'public');
  const seenIds = new Set(result.map(e => e.id));
  for (const raw of ownItems) {
    if (seenIds.has(raw.id)) continue;
    if (pubOnly.some(p => samePackage(p, raw))) continue;
    const scope = teamScope ? 'team' : (raw.scope || 'own');
    result.push({ ...raw, scope });
    seenIds.add(raw.id);
  }
  return result;
}

function scoreOwnItems(ownItems, referenceItems, today) {
  if (!ownItems.length) return [];
  const pool = [...referenceItems.filter(e => !ownItems.some(o => o.id === e.id)), ...ownItems];
  const scores = scoreAll(pool, { today });
  return ownItems.map(e => ({
    ...e,
    scores: {
      ...scores[e.id],
      imputed: !!scores[e.id]?.imputed?.length,
    },
  }));
}

async function recheckLocal({
  dir,
  own,
  referenceItems = [],
  now = Date.now,
  fetchFn = globalThis.fetch,
  createNetwork = network,
  collectFn = require('./tools-refresh/collect.js').collect,
  disable = async () => 0,
  wait,
}) {
  const at = now();
  const date = ymd(at);
  const hourKey = Math.floor(at / 3600000);
  const stateFile = path.join(dir, recheckStateName);
  const state = readJson(stateFile, {});
  const items = own.read().items;
  if (!items.length) return { done: true, checked: 0, remaining: 0, hourUsed: 0 };

  let todo = Array.isArray(state.todo) ? [...state.todo] : [];
  if (state.date !== date && !todo.length) {
    todo = items.map(e => e.id);
  }
  if (!todo.length) {
    return { done: true, checked: 0, remaining: 0, hourUsed: state.hourKey === hourKey ? (state.hourUsed || 0) : 0 };
  }

  let hourUsed = state.hourKey === hourKey ? (state.hourUsed || 0) : 0;
  const allowance = Math.max(0, params.localRecheckPerHour - hourUsed);
  if (allowance <= 0) {
    return { done: false, limited: true, checked: 0, remaining: todo.length, hourUsed };
  }

  const io = createNetwork({
    dir,
    now,
    fetchFn,
    github: { authenticated: false, budget: allowance, request: fetchFn },
    wait,
  });

  const byId = new Map(items.map(e => [e.id, e]));
  const updates = new Map();
  let checked = 0;
  let limited = false;
  const remaining = [];
  let prevUsed = io.used ? io.used() : 0;

  function flushUpdates() {
    if (!updates.size) return;
    // await 之后、落盘之前重读，只合并本轮改过的条目，不覆盖期间的 own-remove 或新增条目。
    const latest = own.read().items;
    let touched = false;
    const merged = latest.map(cur => {
      if (!updates.has(cur.id)) return cur;
      touched = true;
      return updates.get(cur.id);
    });
    if (touched) own.write(merged);
    updates.clear();
  }

  for (let i = 0; i < todo.length; i++) {
    const id = todo[i];
    const item = byId.get(id);
    if (!item) continue;
    try {
      const data = await collectFn(io, item, { existing: true });
      const res = vet(item, data, at, { allowNominated: true });
      const nowUsed = io.used ? io.used() : prevUsed;
      hourUsed += Math.max(0, nowUsed - prevUsed);
      prevUsed = nowUsed;
      if (res.entry) {
        const flags = [...new Set([...(res.entry.flags || []), ...(item.flags?.includes('unprobed') ? ['unprobed'] : [])])];
        const updated = {
          ...res.entry,
          id: item.id,
          scope: item.scope || 'own',
          source: item.source,
          addedAt: item.addedAt,
          checks: item.checks,
          flags,
        };
        const [scored] = scoreOwnItems([updated], referenceItems, updated.updatedAt);
        updates.set(id, scored);
        checked++;
        if (hits(scored).length && JSON.stringify(hits(scored)) !== JSON.stringify(hits(item))) {
          flushUpdates();
          await disable([scored]);
        }
      } else {
        checked++;
      }
    } catch (err) {
      const nowUsed = io.used ? io.used() : prevUsed;
      hourUsed += Math.max(0, nowUsed - prevUsed);
      prevUsed = nowUsed;
      if (err.limited) {
        limited = true;
        remaining.push(...todo.slice(i));
        break;
      }
      // 复查失败保留原状态，等下轮再试。
    }
  }

  flushUpdates();
  const nextState = {
    date: remaining.length ? (state.date || '') : date,
    todo: remaining,
    hourKey,
    hourUsed,
  };
  writeJson(stateFile, nextState);
  return { done: remaining.length === 0, limited, checked, remaining: remaining.length, hourUsed };
}

module.exports = {
  ownName,
  nodeOwnName,
  recheckStateName,
  validChecks,
  validSource,
  validOwnEntry,
  entryIdentityKey,
  ownId,
  samePackage,
  ownStore,
  nodeOwnStore,
  mergeWithOwn,
  scoreOwnItems,
  recheckLocal,
  readJsonStrict,
};
