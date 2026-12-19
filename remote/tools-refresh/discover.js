'use strict';

const seeds = require('./seeds.json');
const { params } = require('../tools-policy.js');
const { normalizeRegistryServer } = require('../tools-catalog.js');
const { isSafeRepoName } = require('../tools.js');
const { day, digest } = require('./network.js');
const { guessCat } = require('../tools-taxonomy.js');
const orgs = new Set([...seeds.vendorOrgs, ...seeds.officialOrgs].map(x => x.toLowerCase()));
function repoOf(value) {
  const text = String(value || '').replace(/^git\+/, '').replace(/^git@github\.com:/, 'https://github.com/');
  try {
    const u = new URL(text);
    if (u.hostname !== 'github.com') return '';
    const repo = u.pathname.slice(1).split('/').slice(0, 2).join('/').replace(/\.git$/i, '');
    return isSafeRepoName(repo) ? repo : '';
  } catch {
    return '';
  }
}
function registryEntry(raw, review, reject = () => {}, existing) {
  const srv = raw.server || raw;
  const status = raw._meta?.['io.modelcontextprotocol.registry/official']?.status;
  const id = 'registry-' + digest(String(srv.name)).slice(0, 20);
  if (existing?.has(id)) return;
  const decline = (reason, rules) => reject({ id, title: String(srv.name || id), rules, reason });
  if (status && status !== 'active') {
    decline('注册表条目未启用', ['H-SOURCE']);
    return;
  }
  const ns = String(srv.name || '').split('/')[0].toLowerCase();
  const owner = ns.startsWith('io.github.') ? ns.slice(10) : null;
  const repo = repoOf(srv.repository?.url);
  if (owner ? !repo || repo.split('/')[0].toLowerCase() !== owner : !seeds.vendorDomains.includes(ns)) {
    const reason = owner ? '命名空间与仓库所有者不符' : '陌生厂商域名';
    review.push({ id: srv.name, rules: ['H-SOURCE'], reason });
    decline(reason, ['H-SOURCE']);
    return;
  }
  const e = normalizeRegistryServer(srv);
  if (!e || e.transport === 'http' && (!/^https:\/\//.test(e.url) || /[{}]/.test(e.url))) {
    decline('没有可锁定的安装方式', ['H-PIN']);
    return;
  }
  return {
    ...e,
    repo,
    id,
    registry: [srv.name],
    channel: !owner || orgs.has(owner) ? 'official' : 'pro',
    cat: guessCat(e.name + ' ' + e.description, 'misc'),
    setup: {
      needsLogin: false,
      needsKey: !!e.envKeys.length,
      needsApp: false
    }
  };
}
function repoEntry(repo, kind, description, review) {
  if (!repo) return;
  if (!isSafeRepoName(repo)) {
    review.push({ id: String(repo), rules: ['H-SOURCE'], reason: '仓库名无效' });
    return;
  }
  if (seeds.ignoreRepos.some(r => r.toLowerCase() === repo.toLowerCase()) || seeds.ignoreRepoPatterns.some(r => new RegExp(r, 'i').test(repo))) {
    review.push({ id: repo, rules: ['H-SOURCE'], reason: '发现来源已排除这个仓库' });
    return;
  }
  const name = repo.split('/')[1];
  return {
    id: 'gh-' + digest(repo.toLowerCase() + '|' + kind).slice(0, 20),
    name,
    title: name,
    repo,
    kind,
    cat: guessCat(name + ' ' + (description || ''), 'misc'),
    description: String(description || '').slice(0, 300),
    channel: orgs.has(repo.split('/')[0].toLowerCase()) ? 'official' : 'pro',
    setup: {}
  };
}
// 每个来源的分页游标独立落盘，搜索额度耗尽后继续未完成的页。
async function discover(io, state, review, failures, reject = () => {}, existing) {
  const cut = new Date(Math.floor((io.now() - params.activeDays * day) / 3600000) * 3600000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const tasks = [{
    type: 'registry'
  }, ...seeds.collections.map(c => ({
    type: 'collection',
    ...c
  })), ...seeds.githubSearch.map(s => ({
    type: 'search',
    ...s
  })), ...seeds.vendorOrgs.flatMap(org => seeds.vendorSearchTerms.map(term => ({
    type: 'search',
    q: 'org:' + org + ' ' + term + ' in:name,description,topics archived:false',
    kind: term === 'skills' ? 'skill' : 'mcp'
  })))];
  const candidates = [];
  let registryPages = 0;
  while (state.index < tasks.length) {
    const task = tasks[state.index];
    try {
      if (task.type === 'registry') {
        const p = new URLSearchParams({
          version: 'latest',
          limit: String(seeds.registry.pageSize),
          updated_since: cut
        });
        if (state.cursor) p.set('cursor', state.cursor);
        const res = await io.get(seeds.registry.url + '?' + p);
        for (const r of res.servers) candidates.push(registryEntry(r, review, reject, existing));
        if (res.metadata?.nextCursor && res.metadata.nextCursor !== state.cursor && (state.page || 1) < seeds.registry.maxPages) {
          state.cursor = res.metadata.nextCursor;
          state.page = (state.page || 1) + 1;
          if (++registryPages >= 100) break;
          continue;
        }
      } else if (task.type === 'collection') {
        const raw = await io.get('https://raw.githubusercontent.com/' + task.repo + '/HEAD/' + task.path, {
          raw: true
        });
        const repos = task.format === 'marketplace' ? JSON.parse(raw).plugins.map(p => p.source?.repo || repoOf(p.source?.url || p.source)) : [...raw.matchAll(/https?:\/\/github\.com\/[\w.-]+\/[\w.-]+/g)].map(m => repoOf(m[0]));
        for (const r of new Set(repos)) candidates.push(repoEntry(r, task.kind, undefined, review));
      } else {
        const q = task.q.replace('{CUT6}', cut.slice(0, 10)),
          page = state.page || 1;
        const res = await io.gh('/search/repositories?' + new URLSearchParams({
          q,
          page,
          per_page: 100
        }));
        for (const r of res.items) {
          if (r.archived || r.fork) review.push({ id: r.full_name, rules: [r.archived ? 'H-ACTIVE' : 'H-SOURCE'],
            reason: r.archived ? '仓库已归档' : '发现时跳过派生仓库' });
          else candidates.push(repoEntry(r.full_name, task.kind, r.description, review));
        }
        if (page < (task.pages || 1) && res.items.length === 100) {
          state.page = page + 1;
          continue;
        }
      }
    } catch (e) {
      failures.push({
        id: task.repo || task.q || task.type,
        rules: ['H-SOURCE'], reason: e.message
      });
      if (e.limited) break;
    }
    state.index++;
    delete state.page;
    delete state.cursor;
  }
  state.done = state.index >= tasks.length;
  return candidates.filter(Boolean).filter(e => {
    const reason = seeds.blocklist[e.repo?.toLowerCase()];
    if (reason) reject({ id: e.id, title: e.title || e.name, reason, rules: ['H-SAFE'] });
    return !reason;
  });
}
module.exports = {
  discover,
  registryEntry,
  repoOf
};
