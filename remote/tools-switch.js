'use strict';

// 插件单条开关（插件页、Code 会话的插件菜单）。
// 有原生开关的用原生的：Claude 插件 enabledPlugins、Claude 仓库 .mcp.json 的 disabledMcpjsonServers、
// Codex enabled = false、反重力 disabled: true（写法都在 tools.js，局部改写 + 备份 + 写后核对）。
// 没有原生开关的（Claude 自己配置里的 MCP、各家 Skills）：停用时把原段 / 目录挪进回环备份区，启用时原样放回，
// 放回前核对备份没被改过、目标位置没有同名的。挪动前先记一笔 pendingAt，进程中途退出也能按实际状态认回来。

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { writeJson } = require('./jsonfile.js');
const platform = require('./platform/index.js');
const { capsOf } = require('./executor-caps.js');
const { hits } = require('./tools-policy.js');
const quarantine = () => require('./tools-quarantine.js');
const tools = () => require('./tools.js');

const digest = (v) => crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex');
const fault = (status, message, extra) => Object.assign(Error(message), { status, ...extra });

function loadCatalogItemsForSwitch(home) {
  const candidates = [
    path.join(platform.confDir(home), 'flow', 'tools-catalog-live.json'),
    path.join(__dirname, 'tools-catalog-data.json'),
  ];
  for (const file of candidates) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (Array.isArray(parsed)) return parsed;
      if (Array.isArray(parsed?.items)) return parsed.items;
    } catch { /* 节点上无目录快照时回退下一候选 */ }
  }
  return [];
}

function loadBlocklistForSwitch() {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(__dirname, 'tools-refresh', 'seeds.json'), 'utf8'));
    return parsed && typeof parsed.blocklist === 'object' && !Array.isArray(parsed.blocklist) ? parsed.blocklist : {};
  } catch {
    return {};
  }
}

function entryKeyForCatalog(T, e) {
  if (!e || typeof e !== 'object' || e.kind !== 'mcp') return '';
  return T.canonicalMcpIdentity({
    transport: e.transport || (e.url && !e.command ? 'http' : 'stdio'),
    command: e.command,
    args: e.args,
    url: e.url,
    name: e.name,
  }).key;
}

function checkEnableSafety(home, item, { catalogItems, blocklist } = {}) {
  if (!item || typeof item !== 'object') return;
  const T = tools();
  const pin = item.kind === 'skill' ? String(item.commit || '').trim().toLowerCase() : T.normalizePinnedVersion(item.pin || '');
  const key = String(item.key || '');
  const repo = String(item.repo || '').trim().toLowerCase();
  const subdir = String(item.subdir || '').replace(/^\/+|\/+$/g, '').toLowerCase();

  // 1. 本机隔离记录复核：若同一工具版本因恶意公告处于隔离中，禁止借开关绕过
  try {
    const activeQuarantine = quarantine().reports(home).find((q) =>
      q.key === key && (!q.pin || !pin || T.samePinnedVersion(q.pin, pin)));
    if (activeQuarantine) {
      throw fault(409, '该工具因恶意公告已隔离（A-MAL），禁止启用', { rules: ['A-MAL'] });
    }
  } catch (e) {
    if (e.status === 409) throw e;
  }

  // 2. seeds.json 封禁名单检查
  const bl = blocklist || loadBlocklistForSwitch();
  if (bl && typeof bl === 'object') {
    const map = new Map();
    for (const [k, reason] of Object.entries(bl)) {
      if (!k || typeof reason !== 'string') continue;
      const low = k.trim().toLowerCase();
      if (low.startsWith('pypi:')) map.set('pypi:' + T.normalizePypiName(low.slice(5)), reason);
      else if (low.startsWith('uvx:')) map.set('uvx:' + T.normalizePypiName(low.slice(4)), reason);
      else map.set(low, reason);
    }
    if (repo && map.has(repo)) throw fault(409, '该工具已被列入封禁名单（A-MAL）：' + map.get(repo), { rules: ['A-MAL'] });
    if (repo && subdir && map.has(repo + '/' + subdir)) {
      throw fault(409, '该工具已被列入封禁名单（A-MAL）：' + map.get(repo + '/' + subdir), { rules: ['A-MAL'] });
    }
    if (key.startsWith('mcp:stdio:npx:') && map.has('npm:' + key.slice('mcp:stdio:npx:'.length))) {
      throw fault(409, '该工具已被列入封禁名单（A-MAL）：' + map.get('npm:' + key.slice('mcp:stdio:npx:'.length)), { rules: ['A-MAL'] });
    }
    if (key.startsWith('mcp:stdio:uvx:')) {
      const py = T.normalizePypiName(key.slice('mcp:stdio:uvx:'.length));
      if (map.has('pypi:' + py)) throw fault(409, '该工具已被列入封禁名单（A-MAL）：' + map.get('pypi:' + py), { rules: ['A-MAL'] });
      if (map.has('uvx:' + py)) throw fault(409, '该工具已被列入封禁名单（A-MAL）：' + map.get('uvx:' + py), { rules: ['A-MAL'] });
    }
    if (key.startsWith('mcp:http:')) {
      try {
        const host = new URL(key.slice('mcp:http:'.length)).hostname.toLowerCase();
        if (map.has('host:' + host)) throw fault(409, '该工具已被列入封禁名单（A-MAL）：' + map.get('host:' + host), { rules: ['A-MAL'] });
      } catch (e) { if (e.status === 409) throw e; }
    }
  }

  // 3. 目录 A-MAL 恶意公告与下架复核
  const items = Array.isArray(catalogItems) ? catalogItems : loadCatalogItemsForSwitch(home);
  for (const e of items) {
    const matched = item.kind === 'mcp'
      ? e.kind === 'mcp' && entryKeyForCatalog(T, e) === key
      : e.kind !== 'mcp' && repo && e.repo?.toLowerCase() === repo;
    if (!matched) continue;
    if (pin && hits(e).some((h) => T.samePinnedVersion(h.pin, pin))) {
      throw fault(409, e.reason || '该工具版本命中恶意公告（A-MAL），禁止启用', { rules: ['A-MAL'] });
    }
    if (e.status === 'delisted') {
      throw fault(409, e.reason || '该工具已下架封禁，禁止启用', { rules: e.rules?.length ? e.rules : ['A-MAL'] });
    }
  }
}

function journal(home) {
  const dir = path.join(platform.confDir(home), 'tools-operations');
  const file = path.join(dir, 'switched-off.json');
  let rows;
  try {
    rows = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(rows)) throw Error('bad');
  } catch (e) {
    if (e.code !== 'ENOENT') throw fault(409, '插件停用记录读不了');
    rows = [];
  }
  return {
    dir,
    rows,
    ensureDir() { if (!fs.existsSync(dir)) platform.privateDir(dir); },
    save() {
      this.ensureDir();
      if (!writeJson(file, rows)) throw fault(409, '插件停用记录保存失败');
    },
  };
}

// 中途退出留下的 pendingAt：按实际状态认——挪成了就算停用，没挪成就当没发生
function settle(home, j) {
  let changed = false;
  for (const r of [...j.rows]) {
    if (!r.pendingAt) continue;
    let done;
    try {
      done = r.kind === 'skill'
        ? fs.existsSync(r.backup)
        : !tools().readRawServerEntry(home, r.tool, r.slot, r.name, r.project);
    } catch { continue; }
    if (done) delete r.pendingAt;
    else j.rows.splice(j.rows.indexOf(r), 1);
    changed = true;
  }
  if (changed) j.save();
}

// 给扫描用：回环替你停用、挪进备份区的那些（扫描时的公开字段，不含原段）
function list(home) {
  try {
    const j = journal(home);
    settle(home, j);
    return j.rows.map((r) => ({ ...r.item }));
  } catch { return []; }
}

function stash(home, it, hostPlatform) {
  const T = tools();
  const tool = it.source.tool, slot = it.source.slot || 'default', project = it.source.project;
  const j = journal(home);
  settle(home, j);
  const item = { ...it };
  delete item.disabled;
  delete item.claudeOnly;
  const base = {
    id: crypto.randomUUID(), tool, slot, ...(project && { project }), kind: it.kind,
    name: it.kind === 'skill' ? (it.dirName || it.name) : it.name, key: it.key, item, at: Date.now(),
  };
  if (it.kind === 'skill') {
    const dir = path.dirname(it.source.file);
    const row = { ...base, backup: path.join(j.dir, 'off-skill-' + base.id), contentHash: digest(T.hashDirectory(dir)), pendingAt: Date.now() };
    j.rows.push(row); j.save();
    try { fs.renameSync(dir, row.backup); } catch (e) {
      j.rows.splice(j.rows.indexOf(row), 1); j.save();
      throw fault(409, '挪不动这个 Skill 目录（可能正被占用）：' + (e.code || e.message));
    }
    delete row.pendingAt; j.save();
    return;
  }
  const raw = T.readRawServerEntry(home, tool, slot, it.name, project, hostPlatform);
  if (!raw) throw fault(404, '配置里没有这一条');
  const row = { ...base, backup: raw, contentHash: digest(raw), pendingAt: Date.now() };
  j.rows.push(row); j.save();
  try { T.takeRawEntry(home, tool, slot, it.name, project, hostPlatform); } catch (e) {
    j.rows.splice(j.rows.indexOf(row), 1); j.save();
    throw e;
  }
  delete row.pendingAt; j.save();
}

function unstash(home, id, hostPlatform, opts = {}) {
  const T = tools();
  const j = journal(home);
  const r = j.rows.find((x) => x.id === id && !x.pendingAt);
  if (!r) throw fault(404, '找不到这条停用记录');
  checkEnableSafety(home, r.item || { kind: r.kind, key: r.key, name: r.name }, opts);
  if (r.kind === 'skill') {
    const root = T.skillsDirPath(home, r.tool, r.slot, hostPlatform);
    const dest = T.safeSkillDir(root, r.name);
    if (fs.existsSync(dest)) throw fault(409, '这家已经有同名 Skill 了：先处理掉那一份再开');
    if (!fs.existsSync(r.backup) || digest(T.hashDirectory(r.backup)) !== r.contentHash) throw fault(409, '备份区里这份 Skill 被改过或不见了');
    fs.mkdirSync(root, { recursive: true });
    fs.renameSync(r.backup, dest);
  } else {
    if (digest(r.backup) !== r.contentHash) throw fault(409, '备份区里这段配置被改过');
    T.restoreRaw(home, { tool: r.tool, slot: r.slot, name: r.name, project: r.project, backup: r.backup }, hostPlatform);
  }
  j.rows.splice(j.rows.indexOf(r), 1);
  j.save();
}

// 一条在用的 / 原生停着的：按这家有的开关来
function flip(home, it, enabled, hostPlatform, opts = {}) {
  const T = tools(), t = capsOf(it.source.tool).tools;
  const tool = it.source.tool, slot = it.source.slot || 'default';
  if (enabled) checkEnableSafety(home, it, opts);
  if (it.kind === 'plugin') return T.setPluginEnabled(home, tool, slot, it.name, enabled, hostPlatform);
  if (it.kind === 'mcp' && it.source.readonly) return T.setRepoMcpEnabled(home, tool, slot, it.source.project, it.name, enabled, hostPlatform);
  if (it.kind === 'mcp' && t.nativeOff) {
    return T.setServerEnabled(home, tool, slot, it.name, enabled, hostPlatform,
      opts.contentHash !== undefined ? { contentHash: opts.contentHash } : {});
  }
  if (enabled) throw fault(409, '这一条不是用这家的开关停的，回环开不回来：到这家自己的配置里改');
  return stash(home, it, hostPlatform);
}

function slotsFor(accounts, tool) {
  if (Array.isArray(accounts)) return accounts;
  if (accounts && typeof accounts === 'object' && Array.isArray(accounts[tool])) return accounts[tool];
  return null;
}

function toggle(home, req, { hostPlatform = process.platform, projects, catalogItems, blocklist, contentHash, beforeWrite } = {}) {
  const T = tools();
  const enabled = req.action === 'enable';
  const targets = Array.isArray(req.to) && req.to.length ? req.to : T.toolIds();
  const scanned = T.scan(home, undefined, { projects });
  const sameProj = (p) => req.project === undefined || (p && T.normalizeProjectKey(p, hostPlatform) === T.normalizeProjectKey(req.project, hostPlatform));
  const res = { ok: true, applied: [], skipped: [], conflicts: [], errors: [] };
  const initialFileHashes = new Map();
  for (const it of scanned.items) {
    if (it.kind === 'mcp' && it.source?.file && !initialFileHashes.has(it.source.file)) {
      initialFileHashes.set(it.source.file, T.fileContentHash(it.source.file));
    }
  }
  const safetyOpts = { catalogItems, blocklist };
  for (const tool of targets) {
    if (!T.isSupportedTool(tool)) throw fault(400, '不支持的目标执行者：' + tool);
    const want = slotsFor(req.accounts, tool);
    const inSlot = (slot) => !want || want.includes(slot || 'default');
    const mine = scanned.items.filter((x) => x.key === req.key && x.source.tool === tool && inSlot(x.source.slot) && sameProj(x.source.project));
    if (mine.some((x) => x.claudeOnly)) { res.skipped.push({ tool, why: 'claude.ai 账号连接器要在 claude.ai 的设置里开关' }); continue; }
    const work = enabled
      ? [...mine.filter((x) => x.disabled).map((x) => ({ x })),
        ...journal(home).rows.filter((r) => r.key === req.key && r.tool === tool && !r.pendingAt && inSlot(r.slot) && sameProj(r.project)).map((r) => ({ r }))]
      : mine.filter((x) => !x.disabled).map((x) => ({ x }));
    if (!work.length) { res.skipped.push({ tool, why: enabled ? '这家没有停用的这一条' : '这家没有在用的这一条' }); continue; }
    const done = [];
    for (const w of work) {
      const slot = (w.r ? w.r.slot : w.x.source.slot) || 'default';
      try {
        if (typeof beforeWrite === 'function') beforeWrite({ tool, slot, item: w.x || w.r });
        if (w.r) unstash(home, w.r.id, hostPlatform, safetyOpts);
        else {
          const expectedHash = contentHash !== undefined ? contentHash
            : (w.x.source?.file && initialFileHashes.has(w.x.source.file) ? initialFileHashes.get(w.x.source.file) : undefined);
          flip(home, w.x, enabled, hostPlatform, { ...safetyOpts, ...(expectedHash !== undefined && { contentHash: expectedHash }) });
        }
        done.push(slot);
      } catch (e) {
        res.errors.push({ tool, slot, error: e.message, code: e.status || 400 });
      }
    }
    const first = work[0].r ? work[0].r : work[0].x;
    if (done.length) res.applied.push({ tool, kind: first.kind, name: first.item?.name || first.name, slots: [...new Set(done)] });
  }
  res.ok = res.errors.length === 0;
  return res;
}

module.exports = { list, toggle, checkEnableSafety };
