'use strict';

const fs = require('node:fs'),
  path = require('node:path');
const { readJson, writeJson } = require('../jsonfile.js');
const { ymd, hour } = require('../time.js');
const { scoreAll } = require('../tools-score.js');
const { liveName, historyName, match, validateSnapshot } = require('../tools-directory.js');
const { catalogGithub } = require('../board-github.js');
const { collect } = require('./collect.js');
const { vet, diff } = require('./vet.js');
const { discover } = require('./discover.js');
const { network, digest, day } = require('./network.js');
const overrides = require('../tools-overrides.js');
const { policy, params, levels, hits, lockedPin } = require('../tools-policy.js');
const { installSpec } = require('./generate.js');
const { samePackage, scoreOwnItems } = require('../tools-own.js');
function save(file, value) {
  if (!writeJson(file, value)) throw Error('目录刷新写入失败 ' + path.basename(file));
}
// 写线上目录前先按读取时的同一套规则校验。读的那头遇到校验不过的文件会整份退回内置目录，
// 已下架（含恶意）的条目就又变回上架了；所以宁可这轮刷新失败报警、保留上一份，也不写一份读不回来的。
function saveLive(file, snap) {
  try {
    validateSnapshot(structuredClone(snap));
  } catch (err) {
    throw Error('目录刷新结果没通过校验，没有写入：' + err.message);
  }
  save(file, snap);
}
function refresher({
  dir,
  confDir,
  store,
  now = Date.now,
  fetchFn = globalThis.fetch,
  check,
  inventory = async () => ({}),
  disable = async () => 0,
  notify = async () => {},
  translate,
  collectFn = collect,
  discoverFn = discover,
  createNetwork = network,
  iconsFn,
  wait,
  own,
  nodeOwn,
  registeredNodes,
  pendingNominations = () => 0
}) {
  let running;
  const stateFile = path.join(dir, 'tools-refresh-state.json');
  async function run({ force = false } = {}) {
    const at = now(),
      date = ymd(at),
      state = readJson(stateFile, {});
    if (!force && state.date === date) return;
    // 维护者签过「已看」的脚本命中：每轮开头读一次，扫描时按文件内容指纹放行
    const reviews = new Set(overrides.readReviews(dir).keys());
    const initial = store.current();
    const before = overrides.baseItems(initial),
      initialIds = new Set(before.map(e => e.id)),
      entries = new Map(before.map(e => [e.id, e]));
    const github = catalogGithub(confDir, fetchFn);
    const io = createNetwork({
      dir,
      now,
      fetchFn,
      github,
      wait
    });
    const reportIO = io.slice(params.reportRequests, { allHosts: true });
    const failures = [],
      review = [], rejected = [];
    const cooldown = new Map(Object.entries(state.rejected || {}).filter(([, until]) => until > at));
    const cursors = new Map(Object.entries(state.reportCursors || {}));
    const reportPending = new Map(Object.entries(state.reportPending || {}));
    const candidates = new Map((state.pending || []).map(e => [e.id, e]));
    function reject(row, days = params.rejectDays) {
      if (entries.has(row.id)) return;
      candidates.delete(row.id);
      if (cooldown.has(row.id)) return;
      rejected.push(row);
      cooldown.set(row.id, at + days * day);
    }
    if (!state.week || at - state.week >= 7 * day || state.discovery && !state.discovery.done) {
      if (!state.discovery || state.discovery.done) state.discovery = {
        index: 0
      };
      const discoveryIO = io.slice(Math.floor(github.budget / 4));
      let found = [];
      try {
        found = await discoverFn(discoveryIO, state.discovery, review, failures, reject, entries);
      } catch (err) {
        failures.push({ id: 'discovery', rules: ['H-SOURCE'], reason: err.message });
      }
      for (const e of found) {
        if (entries.has(e.id) || cooldown.has(e.id)) continue;
        const known = e.command || e.url ? match(before, e) : before.some(row =>
          e.repo && row.repo?.toLowerCase() === e.repo.toLowerCase() && (row.kind === 'mcp') === (e.kind === 'mcp'));
        if (!known) candidates.set(e.id, e);
      }
      if (state.discovery.done) state.week = at;
    }
    let installed = {};
    try {
      installed = await inventory();
    } catch (err) {
      failures.push({ id: 'inventory', rules: ['H-SOURCE'], reason: err.message });
    }
    const queue = [...(state.todo || []), ...entries.keys(), ...candidates.keys()];
    const unique = [...new Set(queue)],
      retry = [];
    const translations = readJson(path.join(dir, 'tools-catalog-translations.json'), {});
    // 成员简介合批翻译：每轮最多 30 次请求（和原来一样），一次带 20 条；翻过的按原文摘要记住，不再重翻。
    // 一批只装同一个条目的成员，某个仓库的说明里夹带指令也只影响它自己。
    const translationsFile = path.join(dir, 'tools-catalog-translations.json');
    const skip = Object.fromEntries(Object.entries(state.translateSkip || {}).filter(([, until]) => until > at));
    let calls = 0,
      down = false;
    const ask = async list => {
      calls++;
      const out = await translate(list);
      return Array.isArray(out) ? out : null;
    };
    async function translateBatch(list) {
      if (down || calls >= 30) return list.map(() => null);
      const out = await ask(list);
      if (out) return list.map((_, i) => typeof out[i] === 'string' && out[i] ? out[i] : null);
      // 整批没结果：对半再试，把翻不了的那条隔出来。
      if (list.length > 1) {
        const mid = list.length >> 1;
        return [...(await translateBatch(list.slice(0, mid))), ...(await translateBatch(list.slice(mid)))];
      }
      // 单条也没结果：拿一句肯定能翻的试一下。通，就是这条翻不了，30 天内不再试；不通，就是模型不通，本轮不再翻。
      if (calls < 30 && (await ask(['Formats source code.']))?.[0]) skip[digest(list[0])] = at + 30 * day;else down = true;
      return [null];
    }
    async function translateMembers(entry) {
      if (!entry.members) return;
      const todo = translate ? [...new Set(entry.members.map(m => m.description).filter(d => d && !translations[digest(d)] && !skip[digest(d)]))] : [];
      let added = 0;
      for (let i = 0; i < todo.length && calls < 30 && !down; i += 20) {
        const part = todo.slice(i, i + 20),
          out = await translateBatch(part);
        part.forEach((d, k) => {
          if (out[k]) {
            translations[digest(d)] = out[k];
            added++;
          }
        });
      }
      if (added) save(translationsFile, translations);
      for (const m of entry.members) {
        const zh = m.description && translations[digest(m.description)];
        if (zh) m.descriptionZh = zh;else delete m.descriptionZh;
      }
    }
    const affected = new Set(),
      handled = new Set();
    let revision = at;
    function snapshot() {
      const current = store.current();
      revision = Math.max(revision, (Date.parse(current.updatedAt) || 0) + 1);
      // 采集会等待网络。每次落盘前重读 live，保留开工后刚通过维护者同意进入公共目录的新条目。
      const merged = new Map(entries);
      for (const e of overrides.baseItems(current)) {
        if (!initialIds.has(e.id) && !merged.has(e.id)) {
          for (const [k, v] of merged) {
            if (!initialIds.has(k) && samePackage(v, e)) merged.delete(k);
          }
          if (![...merged.values()].some(v => samePackage(v, e))) merged.set(e.id, e);
        }
      }
      const items = [...merged.values()],
        updatedAt = new Date(revision++).toISOString();
      const scores = scoreAll(items, {
        today: updatedAt
      });
      // 采集会等待网络。每次发布前重读人工决定，保留这段时间内的下架或恢复。
      return overrides.applyOverrides({
        updatedAt,
        items: items.map(e => ({
          ...e,
          scores: {
            ...scores[e.id],
            imputed: !!scores[e.id].imputed.length
          }
        }))
      }, overrides.readOverrides(dir, current.items));
    }
    for (const [index, id] of unique.entries()) {
      const previous = entries.get(id),
        source = previous || candidates.get(id);
      if (!source || !previous && cooldown.has(id)) continue;
      try {
        const owned = new Set([lockedPin(previous), ...(previous?.pinHistory || [])]);
        const reported = [...new Set([...(installed[id] || []), ...hits(previous).map(m => m.pin)])].filter(pin => !owned.has(pin)).sort();
        const start = reported.findIndex(pin => pin > (cursors.get(id) || ''));
        const remaining = (reportPending.get(id) || []).filter(pin => reported.includes(pin));
        const pins = remaining.length ? remaining : (start > 0 ? [...reported.slice(start), ...reported.slice(0, start)] : reported).slice(0, params.roundPins);
        const data = await collectFn(io, source, {
          installed: pins, reportIO,
          existing: !!previous,
          reviews
        });
        if (data.facts.reportFailure) failures.push({ id, rules: ['H-SOURCE'], reason: data.facts.reportFailure });
        if (data.facts.reportRetry) {
          reportPending.set(id, data.facts.reportRetry);
          retry.push(id);
        } else {
          reportPending.delete(id);
          if (reported.length > params.roundPins) cursors.set(id, pins.at(-1));
          else cursors.delete(id);
        }
        const result = vet(previous, data, at);
        const reasonRules = reason => result.notes.find(n => n.reason === reason)?.rules || result.rules;
        for (const reason of result.warnings) review.push({ id, title: source.title, level: levels['A-SIGNALS'], rules: reasonRules(reason), reason });
        for (const reason of result.review) review.push({ id, title: source.title, rules: reasonRules(reason), reason });
        let e = result.entry;
        if (!e) {
          const row = { id, title: source.title, rules: result.rules, reason: [...new Set(result.review)].join('；') };
          reject(row, result.ageOnly ? params.pinCoolDays : params.rejectDays);
          if (result.ageOnly) candidates.set(id, source);
          continue;
        }
        if (!previous && e.kind === 'mcp') {
          let checked;
          try { checked = await check?.(installSpec(e)); }
          catch (err) { throw Object.assign(err, { rules: ['H-PROBE'] }); }
          if (!checked || checked.pending) {
            const row = { id, title: e.title, reason: checked?.pending || '没有可用的沙箱节点', rules: ['H-PROBE'] };
            review.push(row);
            candidates.set(id, { ...source, reason: row.reason, rules: row.rules });
            continue;
          }
          if (e.transport === 'http' && checked.status === 'login') {
            e.flags = [...new Set([...e.flags, 'unverifiedTools'])];
            e.rules = [...new Set([...(e.rules || []), 'H-PROBE'])];
            e.setup = {
              ...e.setup,
              needsLogin: true
            };
          } else if (!checked.ok || !checked.toolCount) {
            reject({ id, title: e.title, rules: ['H-PROBE'], reason: '执行机检查未列出工具' });
            continue;
          }
        }
        if (e.status === 'listed') {
          try {
            await translateMembers(e);
          } catch (err) {
            failures.push({
              id,
              rules: ['H-SOURCE'], reason: '成员翻译失败：' + err.message
            });
          }
        }
        for (const m of e.advisories || []) {
          if (!previous?.advisories?.some(p => p.pin === m.pin && p.advisory === m.advisory)) {
            const unaffected = !e.malicious.some(hit => hit.pin === lockedPin(e));
            review.push({ id, title: e.title, rules: ['A-MAL'],
              reason: '旧版本 ' + m.pin + ' 有恶意公告 ' + m.advisory + (unaffected ? '，目录锁定的版本不受影响' : '') });
          }
        }
        entries.set(id, e);
        candidates.delete(id);
        if (hits(e).length && JSON.stringify(hits(e)) !== JSON.stringify(hits(previous))) {
          saveLive(path.join(dir, liveName), snapshot());
          await disable([e], affected);
          handled.add(e.id);
        }
      } catch (err) {
        if (!previous && err.status === 400 && err.rules) {
          reject({ id, title: source.title || source.name, rules: err.rules, reason: err.message });
          continue;
        }
        failures.push({
          id,
          rules: err.rules || ['H-SOURCE'], reason: err.message
        });
        if (err.limited) {
          retry.unshift(...unique.slice(index));
          break;
        }
        retry.push(id);
      }
    }
    const next = snapshot();
    const changes = diff(overrides.applyOverrides(initial, overrides.readOverrides(dir, store.current().items)).items, next.items, at);
    if (state.policyVersion !== policy.version) changes.policy = { from: state.policyVersion ?? null, to: policy.version };
    Object.assign(changes, {
      review, rejected,
      failures
    });
    const folder = path.join(dir, historyName);
    saveLive(path.join(dir, liveName), next);
    const ownMalicious = [];
    if (own) {
      try {
        const currentOwn = own.read().items;
        if (currentOwn.length) {
          const updatedOwn = new Map();
          for (const item of currentOwn) {
            if (next.items.some(p => samePackage(p, item))) continue;
            try {
              const ownedPins = new Set([lockedPin(item), ...(item.pinHistory || [])]);
              const reported = [...new Set([...(installed[item.id] || []), ...hits(item).map(m => m.pin)])].filter(pin => !ownedPins.has(pin)).sort().slice(0, params.roundPins);
              const data = await collectFn(io, item, { installed: reported, reportIO, existing: true, reviews });
              const res = vet(item, data, at, { allowNominated: true });
              if (res.entry) {
                const updated = {
                  ...res.entry,
                  id: item.id,
                  scope: item.scope,
                  source: item.source,
                  addedAt: item.addedAt,
                  checks: item.checks,
                };
                const [scored] = scoreOwnItems([updated], next.items, updated.updatedAt);
                updatedOwn.set(item.id, scored);
                if (hits(scored).length && JSON.stringify(hits(scored)) !== JSON.stringify(hits(item))) ownMalicious.push(scored);
              }
            } catch (err) {
              if (err.limited) break;
            }
          }
          // await 之后、落盘之前重读，只合并本轮刷新过的条目，不覆盖期间的 own-remove 或新提名。
          const latestOwn = own.read().items;
          let ownChanged = false;
          const mergedOwn = [];
          for (const cur of latestOwn) {
            if (next.items.some(p => samePackage(p, cur))) {
              ownChanged = true;
              continue;
            }
            if (updatedOwn.has(cur.id)) {
              mergedOwn.push(updatedOwn.get(cur.id));
              ownChanged = true;
            } else {
              mergedOwn.push(cur);
            }
          }
          if (ownChanged) own.write(mergedOwn);
        }
      } catch (err) {
        failures.push({ id: 'own', rules: ['H-SOURCE'], reason: err.message });
      }
    }
    if (nodeOwn) {
      try {
        const allWatched = nodeOwn.readAll();
        const allowedSet = registeredNodes ? new Set(registeredNodes()) : null;
        const updatedByNode = new Map();
        for (const [nodeName, rows] of Object.entries(allWatched)) {
          if (allowedSet && !allowedSet.has(nodeName)) continue;
          const nodeMap = new Map();
          for (const item of rows) {
            if (next.items.some(p => samePackage(p, item))) continue;
            try {
              const data = await collectFn(io, item, { existing: true, reviews });
              const res = vet(item, data, at, { allowNominated: true });
              if (res.entry) {
                const updated = {
                  ...res.entry,
                  id: item.id,
                  scope: 'own',
                  source: item.source,
                  addedAt: item.addedAt,
                  checks: item.checks,
                };
                const [scored] = scoreOwnItems([updated], next.items, updated.updatedAt);
                nodeMap.set(item.id, scored);
              }
            } catch (err) {
              // 上游代查失败或限流时保留原状态，不因查不到就清掉。
              if (err.limited) break;
            }
          }
          if (nodeMap.size) updatedByNode.set(nodeName, nodeMap);
        }
        // await 之后、落盘之前重读，保留期间新来的节点代查条目，也不复活已注销节点。
        const latestAll = nodeOwn.readAll();
        const latestAllowed = registeredNodes ? new Set(registeredNodes()) : null;
        let watchedChanged = false;
        for (const [nodeName, rows] of Object.entries(latestAll)) {
          if (latestAllowed && !latestAllowed.has(nodeName)) {
            delete latestAll[nodeName];
            watchedChanged = true;
            continue;
          }
          const nodeMap = updatedByNode.get(nodeName);
          const mergedRows = [];
          for (const cur of rows) {
            if (next.items.some(p => samePackage(p, cur))) {
              watchedChanged = true;
              continue;
            }
            if (nodeMap?.has(cur.id)) {
              mergedRows.push(nodeMap.get(cur.id));
              watchedChanged = true;
            } else {
              mergedRows.push(cur);
            }
          }
          if (mergedRows.length) latestAll[nodeName] = mergedRows;
          else if (rows.length) {
            delete latestAll[nodeName];
            watchedChanged = true;
          }
        }
        if (watchedChanged) nodeOwn.writeAll(latestAll);
      } catch (err) {
        failures.push({ id: 'node-own', rules: ['H-SOURCE'], reason: err.message });
      }
    }
    const toDisable = [...next.items.filter(e => !handled.has(e.id) && hits(e).length), ...ownMalicious];
    const machines = Math.max(affected.size, await disable(toDisable, affected));
    changes.disabledMachines = machines;
    overrides.saveHistory(folder, changes);
    for (const file of fs.readdirSync(folder)) if (/^\d+\.json$/.test(file) && parseInt(file) < at - 90 * day) fs.unlinkSync(path.join(folder, file));
    save(translationsFile, translations);
    // 出品方头像每天核对一遍：没变的只是一次条件请求。取不到不算这轮刷新失败，界面会退回自己连 GitHub。
    let iconState = state.icons;
    if (iconsFn) try {
      iconState = { at, ...(await iconsFn({ dir, items: next.items.filter(e => e.status !== 'delisted'), fetchFn })) };
    } catch (err) {
      iconState = { at, error: err.message };
    }
    save(stateFile, {
      ...state,
      date,
      todo: retry,
      policyVersion: policy.version,
      rejected: Object.fromEntries(cooldown),
      reportCursors: Object.fromEntries(cursors),
      reportPending: Object.fromEntries(reportPending),
      pending: [...candidates.values()],
      translateSkip: skip,
      icons: iconState
    });
    const bad = changes.delisted.filter(e => e.level === levels['A-MAL']).length;
    const delistSummary = changes.delisted.length ? '、下架 ' + changes.delisted.length + '（含 ' + bad + ' 条恶意）' : '';
    const stopped = machines ? (bad ? '，已在 ' + machines + ' 台机器上停用' : '，' + machines + ' 台机器上的旧版本已停用') : '';
    const waitingNoms = pendingNominations();
    const nomPart = waitingNoms ? '、待审提名 ' + waitingNoms : '';
    await notify('目录更新：新增 ' + changes.added.length + delistSummary + stopped + '，不推荐 ' + changes.notRecommended.length + '、待看 ' + review.length + '、未收录 ' + rejected.length + '、抓取失败 ' + failures.length + nomPart);
    return changes;
  }
  // 当天做完才记日期，所以中途失败（写盘失败、校验不过）会重跑；隔 10 分钟再试，不然 3 点这一小时里每半分钟整轮重来一次
  let failedAt = -Infinity,
    startedAt = 0,
    last = null;
  function start(opts) {
    startedAt = now();
    running = run(opts).then(changes => {
      if (changes) last = { at: now(), ok: true };
      return changes;
    }, err => {
      failedAt = now();
      last = { at: failedAt, ok: false, error: String(err?.message || err).slice(0, 200) };
      throw err;
    }).finally(() => {
      running = null;
    });
    return running;
  }
  // 手动那一轮没跑完时也返回它：之后来的定时检查等它结束，不另做停用重试之类会读写目录的事
  // （点下去那一刻已经在做的那一次检查不受这个约束）
  function tick() {
    if (running) return running;
    if (hour(now()) !== 3) return;
    if (now() - failedAt < 600000) return;
    return start();
  }
  // 维护者手动触发：不看钟点，也不管今天跑没跑过（改了收录标准、修了扫描规则之后不用等到凌晨）。
  // 已经在跑就不重复开；这一轮的结果从 status() 读，失败不往外抛
  function runNow() {
    if (running) return false;
    start({ force: true }).catch(() => {});
    return true;
  }
  const status = () => ({ running: !!running, ...(running && { startedAt }), ...(last && { last }) });
  return {
    tick,
    runNow,
    status
  };
}
module.exports = {
  refresher
};
