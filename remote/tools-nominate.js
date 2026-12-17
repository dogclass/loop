'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { writeJson } = require('./jsonfile.js');
const { ymd } = require('./time.js');
const { params } = require('./tools-policy.js');
const { taxonomy, guessCat } = require('./tools-taxonomy.js');
const { parseGithubUrl } = require('./tools-catalog.js');
const { installSpec } = require('./tools-refresh/generate.js');
const { collect } = require('./tools-refresh/collect.js');
const { vet } = require('./tools-refresh/vet.js');
const { network, day, digest } = require('./tools-refresh/network.js');
const { catalogGithub } = require('./board-github.js');
const seeds = JSON.parse(fs.readFileSync(path.join(__dirname, 'tools-refresh', 'seeds.json'), 'utf8'));
const toml = require('./tools-toml.js');
const tools = require('./tools.js');
const { ownId, validOwnEntry, scoreOwnItems, entryIdentityKey, samePackage, readJsonStrict } = require('./tools-own.js');

const nominationsName = 'tools-nominations.json';
const reportsName = 'tools-reports.json';
const officialOrgs = new Set([...seeds.vendorOrgs, ...seeds.officialOrgs].map(x => x.toLowerCase()));
const CTRL_RE = /[\u0000-\u001f\u007f-\u009f]/g;
const classes = new Set(taxonomy.map(c => c.id));
const CHECKING_STALE_MS = 10 * 60 * 1000;
const MAX_VET_RETRIES = 3;
const RETRY_GAP_MS = 300000;

function toNullProto(obj) {
  const out = Object.create(null);
  if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
    for (const [k, v] of Object.entries(obj)) out[k] = v;
  }
  return out;
}

function isTransientProbeError(checked) {
  if (!checked || checked.ok) return false;
  if (checked.timedOut) return true;
  if (Number.isInteger(checked.httpStatus) && checked.httpStatus >= 500 && checked.httpStatus < 600) return true;
  return /超时|timed? ?out|ECONN|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|fetch failed|HTTP 50[0234]/i.test(String(checked.error || ''));
}

function findPublicByUrl(pubItems, parsed) {
  if (!Array.isArray(pubItems) || !pubItems.length) return null;
  const repoLower = parsed.fullName.toLowerCase();
  const subLower = (parsed.subdir || '').toLowerCase();
  const repoMatches = pubItems.filter(p => String(p.repo || '').toLowerCase() === repoLower);
  if (!repoMatches.length) return null;
  for (const p of repoMatches) {
    if (p.kind === 'set') {
      if (!subLower) return p;
      if (Array.isArray(p.members) && p.members.some(m => String(m.subdir || '').toLowerCase() === subLower)) return p;
    } else if (p.kind === 'skill') {
      if (String(p.subdir || '').toLowerCase() === subLower) return p;
    }
  }
  const mcpMatches = repoMatches.filter(p => p.kind === 'mcp');
  if (subLower) {
    return mcpMatches.find(p => String(p.subdir || '').toLowerCase() === subLower) || null;
  }
  if (mcpMatches.length === 1 && !mcpMatches[0].subdir) {
    return mcpMatches[0];
  }
  return null;
}

function closeAsPublicExists(rec, pubEntry, at) {
  rec.publicId = pubEntry.id;
  rec.checkedAt = at;
  delete rec.entry;
  delete rec.entryId;
  delete rec.waitingProbe;
  delete rec.checkingAt;
  delete rec.rules;
  if (pubEntry.status === 'listed') {
    rec.status = 'approved';
    rec.reason = '公共目录已有';
  } else {
    rec.status = 'declined';
    rec.declinedAt = at;
    rec.reason = '公共目录已有（' + (pubEntry.status === 'delisted' ? '已下架' : '不推荐') + '）';
  }
}

function projectReport(r) {
  const from = typeof r.from === 'string' && r.from.startsWith('node:') ? r.from.slice(5) : r.from;
  return { ...r, from };
}

function fault(status, message, extra) {
  return Object.assign(new Error(message), { status, ...extra });
}

function cleanPlainText(value, maxChars, label) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw fault(400, label + '必须是文本');
  if (Array.from(value).length > maxChars) throw fault(400, label + '最多 ' + maxChars + ' 字');
  return value.replace(CTRL_RE, '').trim();
}

function validateNominationUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) throw fault(400, '请提供 GitHub 仓库链接');
  if (Array.from(rawUrl).length > params.nominationUrlChars) {
    throw fault(400, '仓库链接过长（最多 ' + params.nominationUrlChars + ' 字符）');
  }
  if (/[\u0000-\u001f\u007f-\u009f]/.test(rawUrl)) throw fault(400, '仓库链接包含无效字符');
  let u;
  try {
    u = new URL(rawUrl.trim());
  } catch {
    throw fault(400, '请提供有效的 GitHub 仓库链接');
  }
  if (u.username || u.password || u.port) throw fault(400, 'GitHub 仓库链接不能带账号或端口');
  const parsed = parseGithubUrl(rawUrl.trim());
  const canonicalUrl = 'https://github.com/' + parsed.fullName +
    (parsed.subdir ? '/tree/' + (parsed.ref || 'HEAD') + '/' + parsed.subdir : '');
  const packageKey = parsed.fullName.toLowerCase() + (parsed.subdir ? '/' + parsed.subdir.toLowerCase() : '');
  return { ...parsed, canonicalUrl, packageKey };
}

function blocklistReason(repo, subdir) {
  const r = String(repo || '').toLowerCase();
  const s = String(subdir || '').toLowerCase();
  if (s && seeds.blocklist[r + '/' + s]) return seeds.blocklist[r + '/' + s];
  return seeds.blocklist[r] || '';
}

function buildChecks(e, facts, notes, extra = []) {
  const byRule = new Map();
  const addFail = (rule, reason) => {
    if (!reason) return;
    if (!byRule.has(rule)) byRule.set(rule, []);
    if (!byRule.get(rule).includes(reason)) byRule.get(rule).push(reason);
  };
  for (const n of notes || []) {
    for (const r of n.rules || []) {
      if (r.startsWith('H-')) addFail(r, n.reason);
    }
  }
  if (facts.missing) addFail('H-SOURCE', '仓库不存在或不再公开');
  if (facts.archived) addFail('H-ACTIVE', '仓库已归档');
  if (facts.withdrawn) addFail('H-PIN', '包未在登记处发布或锁定版本已撤回');
  if (facts.suspicious) addFail('H-SCAN', 'Skill 脚本命中可疑模式');
  if (facts.blocked) addFail('H-SAFE', '命中不收名单：' + facts.blocked);
  if (facts.malicious?.length) addFail('H-SAFE', '命中公开恶意公告 ' + [...new Set(facts.malicious.map(m => m.advisory))].join('、'));
  if (facts.high?.length) addFail('H-SAFE', '锁定版本有未修复的高危漏洞 ' + facts.high.join('、'));
  for (const row of extra) addFail(row.rule, row.detail);

  const okText = {
    'H-SOURCE': '公开仓库与包来源已核实',
    'H-ACTIVE': '仓库未归档且近期有维护',
    'H-LICENSE': '开源许可证符合要求',
    'H-PIN': '已锁定正式版本或完整提交号',
    'H-AGE': '锁定版本发布已满 ' + params.pinCoolDays + ' 天',
    'H-SCAN': 'Skill 脚本扫描通过',
    'H-SAFE': '未命中恶意公告与不收名单',
  };
  const order = ['H-SOURCE', 'H-ACTIVE', 'H-LICENSE', 'H-PIN', 'H-AGE', ...(e.kind === 'mcp' ? [] : ['H-SCAN']), 'H-SAFE'];
  return order.map(rule => byRule.has(rule)
    ? { rule, ok: false, detail: byRule.get(rule).join('；').slice(0, 400) }
    : { rule, ok: true, detail: okText[rule] });
}

async function detectPackage(io, repo, subdir) {
  const prefix = subdir ? subdir + '/' : '';
  const base = 'https://raw.githubusercontent.com/' + repo + '/HEAD/' + prefix;
  const manifest = await io.get(base + 'package.json', { optional: true });
  if (manifest && typeof manifest === 'object' && !manifest.private && tools.isValidNpmPackageName(manifest.name)) {
    const deps = { ...(manifest.dependencies || {}), ...(manifest.devDependencies || {}) };
    const looksMcp = Boolean(
      manifest.bin ||
      Object.keys(deps).some(d => d.includes('modelcontextprotocol') || d.includes('mcp')) ||
      (Array.isArray(manifest.keywords) && manifest.keywords.some(k => String(k).toLowerCase().includes('mcp'))) ||
      /mcp/i.test(String(manifest.name || '') + ' ' + String(manifest.description || ''))
    );
    if (looksMcp) return { name: manifest.name.trim(), ecosystem: 'npm' };
  }
  const py = await io.get(base + 'pyproject.toml', { raw: true, optional: true });
  if (typeof py === 'string' && py) {
    let name = '';
    try { name = toml.parseTable(py, 'project').name || ''; }
    catch { name = ''; }
    if (!name) name = py.match(/^\[project\]\s*\n([^[]+)/m)?.[1]?.match(/^name\s*=\s*["']([^"']+)/m)?.[1] || '';
    if (name && tools.isValidPypiPackageName(name)) return { name: name.trim(), ecosystem: 'PyPI' };
  }
  return null;
}

function projectNomination(rec, viewer = 'owner') {
  const notes = rec.notes && typeof rec.notes === 'object' ? rec.notes : {};
  const note = viewer === 'owner'
    ? (Object.hasOwn(notes, 'owner') ? notes.owner : (Object.values(notes)[0] || undefined))
    : (Object.hasOwn(notes, viewer) ? notes[viewer] : undefined);
  return {
    id: rec.id,
    url: rec.url,
    ...(rec.title && { title: rec.title }),
    ...(rec.kind && { kind: rec.kind }),
    status: rec.status,
    at: rec.at,
    ...(rec.checkedAt !== undefined && { checkedAt: rec.checkedAt }),
    ...(rec.checks && { checks: rec.checks }),
    toPublic: Boolean(rec.toPublic),
    ...(note && { note }),
    ...(rec.entryId && { entryId: rec.entryId }),
    ...(rec.publicId && { publicId: rec.publicId }),
    ...(rec.reason && { reason: rec.reason }),
    ...(rec.rules?.length && { rules: rec.rules }),
  };
}

function nominationManager({
  dir,
  confDir = dir,
  localControl = false,
  hasUpstream = () => false,
  now = Date.now,
  fetchFn = globalThis.fetch,
  createNetwork = network,
  collectFn = collect,
  checkProbe,
  own,
  nodeOwn,
  publicItems = () => [],
  findEntry = () => null,
  publishPublic,
  notify = async () => {},
  wait,
} = {}) {
  const nomFile = dir && path.join(dir, nominationsName);
  const repFile = dir && path.join(dir, reportsName);

  function loadNomState() {
    if (!nomFile) {
      return { nominations: [], budget: { date: '', used: 0 }, nodeDaily: { date: '', counts: Object.create(null) }, reviewNotifyDate: '' };
    }
    const { exists, data: raw } = readJsonStrict(nomFile, '提名记录文件');
    if (!exists) {
      return { nominations: [], budget: { date: '', used: 0 }, nodeDaily: { date: '', counts: Object.create(null) }, reviewNotifyDate: '' };
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || (raw.nominations !== undefined && !Array.isArray(raw.nominations))) {
      throw fault(503, '提名记录文件格式损坏，已暂停操作以防覆盖数据');
    }
    const nominations = (raw.nominations || []).map(n => ({
      ...n,
      notes: toNullProto(n?.notes),
    }));
    return {
      nominations,
      budget: raw.budget && typeof raw.budget === 'object' && !Array.isArray(raw.budget) ? raw.budget : { date: '', used: 0 },
      nodeDaily: {
        date: typeof raw.nodeDaily?.date === 'string' ? raw.nodeDaily.date : '',
        counts: toNullProto(raw.nodeDaily?.counts),
      },
      reviewNotifyDate: typeof raw.reviewNotifyDate === 'string' ? raw.reviewNotifyDate : '',
    };
  }

  function recoverStuckInState(state, at, { forceAll = false } = {}) {
    let changed = false;
    for (const n of state.nominations) {
      if (n.status === 'checking' && (forceAll || !n.checkingAt || at - n.checkingAt >= CHECKING_STALE_MS)) {
        n.status = 'queued';
        delete n.checkingAt;
        changed = true;
      }
    }
    return changed;
  }

  function saveNomState(state) {
    const at = now();
    const cutoff = at - params.nominationRetainDays * day;
    state.nominations = state.nominations.filter(n =>
      ['queued', 'checking', 'waiting'].includes(n.status) || (n.declinedAt || n.checkedAt || n.at || 0) >= cutoff
    );
    if (nomFile && !writeJson(nomFile, state)) throw fault(500, '提名记录保存失败');
  }

  function loadRepState() {
    if (!repFile) return { reports: [], nodeDaily: { date: '', counts: Object.create(null) } };
    const { exists, data: raw } = readJsonStrict(repFile, '问题上报文件');
    if (!exists) return { reports: [], nodeDaily: { date: '', counts: Object.create(null) } };
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || (raw.reports !== undefined && !Array.isArray(raw.reports))) {
      throw fault(503, '问题上报文件格式损坏，已暂停操作以防覆盖数据');
    }
    return {
      reports: Array.isArray(raw.reports) ? raw.reports : [],
      nodeDaily: {
        date: typeof raw.nodeDaily?.date === 'string' ? raw.nodeDaily.date : '',
        counts: toNullProto(raw.nodeDaily?.counts),
      },
    };
  }

  function saveRepState(state) {
    const at = now();
    const cutoff = at - params.nominationRetainDays * day;
    state.reports = state.reports.filter(r => (r.at || 0) >= cutoff).slice(-1000);
    if (repFile && !writeJson(repFile, state)) throw fault(500, '问题上报保存失败');
  }

  function createNomNetwork(allowance) {
    const github = !localControl
      ? catalogGithub(confDir, fetchFn)
      : { authenticated: false, budget: allowance, request: fetchFn };
    const io = createNetwork({
      dir,
      now,
      fetchFn,
      github: { ...github, budget: Math.min(github.budget, allowance) },
      wait,
    });
    return io.slice(allowance);
  }

  function submit({ url, note, toPublic = false, submitter = 'owner' } = {}) {
    const at = now();
    const date = ymd(at);
    const parsed = validateNominationUrl(url);
    const cleanNote = cleanPlainText(note, params.nominationNoteChars, '备注');
    if (toPublic !== undefined && typeof toPublic !== 'boolean') throw fault(400, 'toPublic 必须是布尔值');
    const wantPublic = localControl && !hasUpstream() ? false : Boolean(toPublic);

    const state = loadNomState();
    recoverStuckInState(state, at);
    if (state.nodeDaily.date !== date) state.nodeDaily = { date, counts: Object.create(null) };
    const isNode = submitter.startsWith('node:');
    const nodeName = isNode ? submitter.slice(5) : '';
    const dailyKey = isNode ? submitter : '';
    const countToday = isNode ? (state.nodeDaily.counts[dailyKey] || 0) : 0;
    if (isNode && countToday >= params.nominationsPerDay) {
      throw fault(429, '今天提交的提名已达上限（每天最多 ' + params.nominationsPerDay + ' 条），请明天再试');
    }

    const setNote = (rec) => {
      if (!cleanNote) return;
      rec.notes = toNullProto(rec.notes);
      rec.notes[submitter] = cleanNote;
    };

    const blocked = blocklistReason(parsed.fullName, parsed.subdir);
    if (blocked) {
      if (isNode) state.nodeDaily.counts[dailyKey] = countToday + 1;
      const reason = '命中不收名单：' + blocked;
      const checks = [{ rule: 'H-SAFE', ok: false, detail: reason.slice(0, 400) }];
      const rec = {
        id: 'nom-' + crypto.randomUUID().slice(0, 12),
        url: parsed.canonicalUrl,
        packageKey: parsed.packageKey,
        repo: parsed.fullName,
        subdir: parsed.subdir || '',
        ref: parsed.ref || '',
        title: parsed.repo,
        status: 'failed',
        at,
        checkedAt: at,
        checks,
        rules: ['H-SAFE'],
        reason,
        toPublic: wantPublic,
        submitters: [submitter],
        notes: Object.create(null),
      };
      setNote(rec);
      state.nominations.push(rec);
      saveNomState(state);
      return { nomination: projectNomination(rec, submitter) };
    }

    const pub = publicItems();
    const pubMatch = findPublicByUrl(pub, parsed);
    const prevApproved = state.nominations.find(n => n.packageKey === parsed.packageKey && n.status === 'approved');
    if (pubMatch || prevApproved) {
      if (isNode) state.nodeDaily.counts[dailyKey] = countToday + 1;
      const targetPub = pubMatch || (prevApproved?.publicId ? pub.find(p => p.id === prevApproved.publicId) : null);
      let rec = state.nominations.find(n =>
        n.packageKey === parsed.packageKey &&
        ((targetPub && n.publicId === targetPub.id) || n.status === 'approved')
      );
      if (rec) {
        if (!rec.submitters.includes(submitter)) rec.submitters.push(submitter);
        setNote(rec);
        if (targetPub) closeAsPublicExists(rec, targetPub, at);
        else rec.reason = '公共目录已有';
      } else {
        rec = {
          id: 'nom-' + crypto.randomUUID().slice(0, 12),
          url: parsed.canonicalUrl,
          packageKey: parsed.packageKey,
          repo: parsed.fullName,
          subdir: parsed.subdir || '',
          ref: parsed.ref || '',
          title: targetPub?.title || parsed.repo,
          kind: targetPub?.kind,
          status: 'approved',
          at,
          checkedAt: at,
          toPublic: wantPublic,
          submitters: [submitter],
          notes: Object.create(null),
        };
        setNote(rec);
        if (targetPub) closeAsPublicExists(rec, targetPub, at);
        else rec.reason = '公共目录已有';
        state.nominations.push(rec);
      }
      saveNomState(state);
      return { nomination: projectNomination(rec, submitter), existing: true };
    }

    const recentFail = state.nominations.find(n =>
      n.packageKey === parsed.packageKey &&
      (n.status === 'failed' || n.status === 'declined') &&
      !n.noCooldown &&
      at - (n.declinedAt || n.checkedAt || n.at || 0) < params.nominationFailCoolDays * day
    );
    if (recentFail) {
      if (isNode) state.nodeDaily.counts[dailyKey] = countToday + 1;
      if (!recentFail.submitters.includes(submitter)) recentFail.submitters.push(submitter);
      setNote(recentFail);
      saveNomState(state);
      return { nomination: projectNomination(recentFail, submitter), cached: true };
    }

    const existing = state.nominations.find(n =>
      n.packageKey === parsed.packageKey &&
      ['queued', 'checking', 'passed', 'waiting'].includes(n.status)
    );
    if (existing) {
      const alreadyMine = existing.submitters.includes(submitter);
      if (isNode && !alreadyMine && ['queued', 'checking'].includes(existing.status)) {
        const activeCount = state.nominations.filter(n =>
          ['queued', 'checking'].includes(n.status) && n.submitters.includes(submitter)
        ).length;
        if (activeCount >= params.nominationsActive) {
          throw fault(429, '同时排队检查中的提名已达上限（最多 ' + params.nominationsActive + ' 条），请等之前的检查完成');
        }
      }
      if (isNode) state.nodeDaily.counts[dailyKey] = countToday + 1;
      if (!alreadyMine) existing.submitters.push(submitter);
      setNote(existing);
      if (wantPublic && !existing.toPublic && !existing.entry?.flags?.includes('unprobed')) {
        existing.toPublic = true;
        if (existing.status === 'passed') existing.status = 'waiting';
      }
      if (['passed', 'waiting'].includes(existing.status) && existing.entry) {
        if (submitter === 'owner' && own) {
          try { own.upsert(existing.entry, { publicItems: pub, insertOnly: true }); } catch { /* 自家目录已满时保留提名记录 */ }
        }
        // 只插入不覆盖：代查清单里已有这条时，刷新判出来的下架 / 恶意状态不能被提名时的旧快照盖回去
        if (isNode && nodeOwn) nodeOwn.upsert(nodeName, existing.entry, { publicItems: pub, insertOnly: true });
      }
      saveNomState(state);
      return { nomination: projectNomination(existing, submitter), merged: true };
    }

    if (isNode) {
      const activeCount = state.nominations.filter(n =>
        ['queued', 'checking'].includes(n.status) && n.submitters.includes(submitter)
      ).length;
      if (activeCount >= params.nominationsActive) {
        throw fault(429, '同时排队检查中的提名已达上限（最多 ' + params.nominationsActive + ' 条），请等之前的检查完成');
      }
    }

    const queueCount = state.nominations.filter(n => ['queued', 'checking', 'waiting'].includes(n.status)).length;
    if (queueCount >= params.nominationsQueueMax) {
      throw fault(429, '全局提名队列已满（最多 ' + params.nominationsQueueMax + ' 条），请稍后再试');
    }

    if (isNode) state.nodeDaily.counts[dailyKey] = countToday + 1;
    const rec = {
      id: 'nom-' + crypto.randomUUID().slice(0, 12),
      url: parsed.canonicalUrl,
      packageKey: parsed.packageKey,
      repo: parsed.fullName,
      subdir: parsed.subdir || '',
      ref: parsed.ref || '',
      title: parsed.repo,
      status: 'queued',
      at,
      toPublic: wantPublic,
      submitters: [submitter],
      notes: Object.create(null),
    };
    setNote(rec);
    state.nominations.push(rec);
    saveNomState(state);
    return { nomination: projectNomination(rec, submitter) };
  }

  async function vetRecord(rec, io, at, canProbe) {
    const gh = await io.gh('/repos/' + rec.repo, { optional: true });
    if (!gh || gh.private) {
      const detail = gh?.private ? '不收录私有仓库' : '仓库不存在或不再公开';
      return { ok: false, checks: [{ rule: 'H-SOURCE', ok: false, detail }], rules: ['H-SOURCE'], reason: detail };
    }
    const blocked = blocklistReason(rec.repo, rec.subdir);
    if (blocked) {
      const detail = '命中不收名单：' + blocked;
      return {
        ok: false,
        checks: [{ rule: 'H-SOURCE', ok: true, detail: '公开仓库已核实' }, { rule: 'H-SAFE', ok: false, detail }],
        rules: ['H-SAFE'],
        reason: detail,
      };
    }

    const pkg = await detectPackage(io, rec.repo, rec.subdir);
    const kind = pkg ? 'mcp' : 'skill';
    const shortName = pkg
      ? (pkg.name.split('/').pop().replace(/[^A-Za-z0-9._-]/g, '-').replace(/^\.+/, '') || rec.repo.split('/')[1])
      : rec.repo.split('/')[1];
    const owner = rec.repo.split('/')[0].toLowerCase();
    const candidate = {
      id: 'nom-cand',
      name: shortName,
      title: shortName,
      repo: rec.repo,
      kind,
      ...(rec.subdir && { subdir: rec.subdir }),
      ...(pkg && {
        transport: 'stdio',
        command: pkg.ecosystem === 'npm' ? 'npx' : 'uvx',
        args: pkg.ecosystem === 'npm' ? ['-y', pkg.name + '@0.0.0'] : [pkg.name + '==0.0.0'],
      }),
      cat: guessCat(shortName + ' ' + String(gh.description || ''), 'misc'),
      description: String(gh.description || '').slice(0, 300),
      channel: officialOrgs.has(owner) ? 'official' : 'nominated',
      setup: { needsLogin: false, needsKey: false, needsApp: false },
      envKeys: [],
    };

    let collected;
    try {
      collected = await collectFn(io, candidate, { existing: false });
    } catch (err) {
      // 只有明确带规则编号（如锁版本校验 400）才判不合规；网络 502 / 超时 / 限流属于「没查成」，留给队列重试不进冷却。
      if (err.limited || !err.rules?.length) throw err;
      const rule = err.rules[0];
      const detail = err.message || '体检采集失败';
      return { ok: false, checks: [{ rule, ok: false, detail: detail.slice(0, 400) }], rules: err.rules, reason: detail };
    }

    const result = vet(null, collected, at, { allowNominated: true });
    const checks = buildChecks(collected.e, collected.facts, result.notes);
    if (!result.entry) {
      const failedChecks = checks.filter(c => !c.ok);
      const rules = [...new Set([...failedChecks.map(c => c.rule), ...(result.rules || [])])];
      const reason = (failedChecks.map(c => c.detail).join('；') || result.review.join('；') || '未通过收录检查');
      return {
        ok: false,
        checks,
        rules: rules.length ? rules : ['H-PIN'],
        reason,
        title: collected.e.title || rec.title,
        kind: collected.e.kind,
      };
    }

    const entry = { ...result.entry };
    if (canProbe) {
      if (entry.kind === 'mcp') {
        let checked;
        try {
          checked = await checkProbe?.(installSpec(entry));
        } catch (err) {
          return {
            pending: err.message || '沙箱试跑节点暂时不可用',
            checks: [...checks, { rule: 'H-PROBE', ok: false, detail: (err.message || '沙箱试跑节点暂时不可用').slice(0, 400) }],
            title: entry.title,
            kind: entry.kind,
          };
        }
        if (!checked || checked.pending) {
          const detail = checked?.pending || '没有可用的沙箱节点';
          return {
            pending: detail,
            checks: [...checks, { rule: 'H-PROBE', ok: false, detail }],
            title: entry.title,
            kind: entry.kind,
          };
        }
        if (entry.transport === 'http' && checked.status === 'login') {
          entry.flags = [...new Set([...(entry.flags || []), 'unverifiedTools'])];
          entry.setup = { ...entry.setup, needsLogin: true };
          checks.push({ rule: 'H-PROBE', ok: true, detail: '远程服务需要登录，已标为未核实工具' });
        } else if (isTransientProbeError(checked)) {
          throw Error(checked.error || '沙箱试跑暂时超时或网络出错');
        } else if (!checked.ok || !checked.toolCount) {
          const detail = checked.error || '沙箱试跑未列出工具';
          checks.push({ rule: 'H-PROBE', ok: false, detail: detail.slice(0, 400) });
          return {
            ok: false,
            checks,
            rules: ['H-PROBE'],
            reason: detail,
            title: entry.title,
            kind: entry.kind,
          };
        } else {
          checks.push({ rule: 'H-PROBE', ok: true, detail: '沙箱试跑通过，列出 ' + checked.toolCount + ' 个工具' });
        }
      } else {
        checks.push({ rule: 'H-PROBE', ok: true, detail: '静态扫描完成，无需沙箱试跑' });
      }
    } else {
      entry.flags = [...new Set([...(entry.flags || []), 'unprobed'])];
      checks.push({ rule: 'H-PROBE', ok: false, detail: '没在沙箱里试跑过（仅个人目录可用）' });
    }

    entry.id = ownId(entry);
    entry.checks = checks;
    entry.source = { url: rec.url };
    entry.addedAt = new Date(at).toISOString();
    const [scored] = scoreOwnItems([entry], publicItems(), entry.updatedAt);
    if (!validOwnEntry(scored)) {
      const detail = '条目格式未通过校验';
      return {
        ok: false,
        checks: [...checks, { rule: 'H-PIN', ok: false, detail }],
        rules: ['H-PIN'],
        reason: detail,
        title: entry.title,
        kind: entry.kind,
      };
    }
    return { ok: true, entry: scored, checks, title: scored.title || scored.name, kind: scored.kind };
  }

  let running = false;
  async function vetOne() {
    if (running) return { ran: false, busy: true };
    if (localControl && hasUpstream()) return { ran: false };
    running = true;
    const tried = new Set();
    let lastResult = { ran: false };
    try {
      while (true) {
        const state = loadNomState();
        const at = now();
        const date = ymd(at);
        if (state.budget.date !== date) state.budget = { date, used: 0 };
        const recovered = recoverStuckInState(state, at);
        const queued = state.nominations
          // 没查成的隔一会儿再试（5、10、20 分钟）：登记处故障持续几轮时，不在两分钟内把 3 次重试用光、整队判失败
          .filter(n => n.status === 'queued' && !tried.has(n.id) &&
            !(n.retries > 0 && Number.isFinite(n.lastAttemptAt) && at - n.lastAttemptAt < RETRY_GAP_MS * 2 ** (n.retries - 1)))
          .sort((a, b) => {
            // 没卡沙箱优先，重试次数少的优先，再按上次尝试/提交时间排序，避免毒丸堵死队列。
            const pa = a.waitingProbe ? 1 : 0, pb = b.waitingProbe ? 1 : 0;
            if (pa !== pb) return pa - pb;
            const ra = a.retries || 0, rb = b.retries || 0;
            if (ra !== rb) return ra - rb;
            return (a.lastAttemptAt || a.at || 0) - (b.lastAttemptAt || b.at || 0);
          });
        if (!queued.length) {
          if (recovered) saveNomState(state);
          return lastResult;
        }

        const rec = queued[0];
        const allowance = Math.max(0, params.nominationRequestsPerDay - state.budget.used);
        if (allowance <= 0) {
          rec.reason = '今天提名体检额度已用完，明天继续';
          saveNomState(state);
          return { ran: lastResult.ran, limited: true, id: rec.id };
        }

        tried.add(rec.id);
        rec.status = 'checking';
        rec.checkingAt = at;
        saveNomState(state);
        const io = createNomNetwork(allowance);
        const prevUsed = io.used ? io.used() : 0;
        try {
          const outcome = await vetRecord(rec, io, at, !localControl);
          const fresh = loadNomState();
          if (fresh.budget.date !== date) fresh.budget = { date, used: 0 };
          const nowUsed = io.used ? io.used() : prevUsed;
          fresh.budget.used += Math.max(0, nowUsed - prevUsed);
          const target = fresh.nominations.find(n => n.id === rec.id);
          if (!target) {
            saveNomState(fresh);
            return { ran: true, id: rec.id };
          }
          delete target.checkingAt;
          if (outcome.pending) {
            target.status = 'queued';
            target.waitingProbe = true;
            target.reason = outcome.pending;
            target.checks = outcome.checks;
            if (outcome.title) target.title = outcome.title;
            if (outcome.kind) target.kind = outcome.kind;
            saveNomState(fresh);
            return { ran: true, pending: true, id: target.id, reason: outcome.pending };
          }
          delete target.waitingProbe;
          delete target.retries;
          delete target.lastAttemptAt;
          target.checkedAt = at;
          target.checks = outcome.checks;
          if (outcome.title) target.title = outcome.title;
          if (outcome.kind) target.kind = outcome.kind;
          if (!outcome.ok) {
            target.status = 'failed';
            target.rules = outcome.rules;
            target.reason = outcome.reason;
            saveNomState(fresh);
            return { ran: true, status: 'failed', id: target.id };
          }

          // 体检通过时查公共目录（含已下架、手动下架），同包直接结案不进待审也不留自家目录。
          const pub = publicItems();
          const dupPub = pub.find(p => samePackage(p, outcome.entry));
          if (dupPub) {
            closeAsPublicExists(target, dupPub, at);
            saveNomState(fresh);
            return { ran: true, status: target.status, id: target.id, existing: true };
          }

          delete target.reason;
          delete target.rules;
          target.entry = outcome.entry;
          target.entryId = outcome.entry.id;
          if (outcome.entry.flags?.includes('unprobed')) target.toPublic = false;
          target.status = target.toPublic ? 'waiting' : 'passed';

          if (target.submitters.includes('owner') && own) {
            try { own.upsert(outcome.entry, { publicItems: pub, insertOnly: true }); } catch { /* 自家目录满上限时不阻断提名状态落盘 */ }
          }
          for (const s of target.submitters) {
            if (s.startsWith('node:') && nodeOwn) nodeOwn.upsert(s.slice(5), outcome.entry, { publicItems: pub });
          }

          let shouldNotify = false;
          let waitingCount = 0;
          if (target.status === 'waiting' && fresh.reviewNotifyDate !== date) {
            fresh.reviewNotifyDate = date;
            waitingCount = fresh.nominations.filter(n => n.status === 'waiting').length;
            shouldNotify = true;
          }
          saveNomState(fresh);
          if (shouldNotify) await notify('有 ' + waitingCount + ' 条提名等你看');
          return { ran: true, status: target.status, id: target.id };
        } catch (err) {
          const fresh = loadNomState();
          if (fresh.budget.date !== date) fresh.budget = { date, used: 0 };
          const nowUsed = io.used ? io.used() : prevUsed;
          fresh.budget.used += Math.max(0, nowUsed - prevUsed);
          const target = fresh.nominations.find(n => n.id === rec.id);
          if (err.limited) {
            if (target) {
              target.status = 'queued';
              delete target.checkingAt;
              target.reason = '今天提名体检额度已用完，稍后继续';
            }
            saveNomState(fresh);
            return { ran: true, limited: true, id: rec.id, error: err.message };
          }
          if (target) {
            delete target.checkingAt;
            target.lastAttemptAt = at;
            target.retries = (target.retries || 0) + 1;
            const detail = String(err.message || '体检暂时失败').slice(0, 300);
            if (target.retries > MAX_VET_RETRIES) {
              target.status = 'failed';
              target.checkedAt = at;
              target.noCooldown = true;
              target.reason = '体检连续重试超过 ' + MAX_VET_RETRIES + ' 次仍失败：' + detail;
            } else {
              target.status = 'queued';
              target.reason = '体检暂时失败，稍后重试：' + detail;
            }
          }
          saveNomState(fresh);
          lastResult = { ran: true, retried: true, id: rec.id, error: err.message };
          // 一条抛错后本轮接着看下一条，不让一条毒丸挡住整队。
        }
      }
    } finally {
      running = false;
    }
  }

  async function approve(id, { cat } = {}) {
    if (localControl) throw fault(403, '请在公共目录控制面操作');
    if (typeof id !== 'string' || !id) throw fault(400, '缺少提名 id');
    if (cat !== undefined && cat !== '' && !classes.has(cat)) throw fault(400, '无效的目录分类');
    const initial = loadNomState();
    const rec = initial.nominations.find(n => n.id === id);
    if (!rec) throw fault(404, '找不到这条提名');
    if (rec.status !== 'waiting') throw fault(409, '这条提名不在待审状态');
    if (!rec.entry || rec.entry.flags?.includes('unprobed')) {
      throw fault(409, '没在沙箱里试跑过的条目不能进入公共目录');
    }

    const at = now();
    const date = ymd(at);
    const staleMs = params.nominationRecheckHours * 3600000;
    let rechecked = null;
    if (!rec.checkedAt || at - rec.checkedAt > staleMs) {
      const usedToday = initial.budget.date === date ? (initial.budget.used || 0) : 0;
      const allowance = Math.max(0, params.nominationRequestsPerDay - usedToday);
      if (allowance <= 0) throw fault(429, '今天提名体检额度已用完，暂时无法重跑体检');
      const io = createNomNetwork(allowance);
      const prevUsed = io.used ? io.used() : 0;
      let outcome;
      try {
        outcome = await vetRecord(structuredClone(rec), io, at, true);
      } catch (err) {
        const fresh = loadNomState();
        if (fresh.budget.date !== date) fresh.budget = { date, used: 0 };
        const nowUsed = io.used ? io.used() : prevUsed;
        fresh.budget.used += Math.max(0, nowUsed - prevUsed);
        saveNomState(fresh);
        if (err.limited) throw fault(429, '今天提名体检额度已用完，暂时无法重跑体检');
        throw fault(503, '重新体检暂时失败，请稍后重试：' + (err.message || '网络错误'));
      }
      // await 之后、落盘之前重读，保留重跑期间新进来的节点提名等变更。
      const fresh = loadNomState();
      if (fresh.budget.date !== date) fresh.budget = { date, used: 0 };
      const nowUsed = io.used ? io.used() : prevUsed;
      fresh.budget.used += Math.max(0, nowUsed - prevUsed);
      const target = fresh.nominations.find(n => n.id === id);
      if (!target) {
        saveNomState(fresh);
        throw fault(404, '找不到这条提名');
      }
      if (target.status !== 'waiting') {
        saveNomState(fresh);
        throw fault(409, '这条提名不在待审状态');
      }
      if (outcome.pending) {
        saveNomState(fresh);
        throw fault(409, outcome.pending);
      }
      target.checkedAt = at;
      target.checks = outcome.checks;
      if (!outcome.ok) {
        target.status = 'failed';
        target.rules = outcome.rules;
        target.reason = outcome.reason;
        saveNomState(fresh);
        throw fault(409, '重新体检未通过：' + outcome.reason, { rules: outcome.rules, checks: outcome.checks });
      }
      target.entry = outcome.entry;
      target.entryId = outcome.entry.id;
      saveNomState(fresh);
      rechecked = target;
    }

    const latest = loadNomState();
    const target = latest.nominations.find(n => n.id === id);
    if (!target) throw fault(404, '找不到这条提名');
    if (target.status !== 'waiting') throw fault(409, '这条提名不在待审状态');
    const sourceEntry = rechecked?.entry || target.entry;
    if (!sourceEntry || sourceEntry.flags?.includes('unprobed')) {
      throw fault(409, '没在沙箱里试跑过的条目不能进入公共目录');
    }

    const chosenCat = cat || sourceEntry.cat;
    const base = { ...sourceEntry };
    delete base.scope;
    delete base.checks;
    delete base.source;
    delete base.addedAt;
    base.id = 'nom-' + digest(entryIdentityKey(base) || base.id).slice(0, 20);
    base.cat = chosenCat;
    base.cats = [chosenCat, ...(base.cats || []).filter(c => c !== chosenCat)].slice(0, 3);
    base.flags = (base.flags || []).filter(f => f !== 'unprobed');
    base.status = 'listed';
    base.trust = base.channel === 'official' ? 'official' : 'community';

    const dupPub = publicItems().find(p => p.id === base.id || samePackage(p, base));
    if (dupPub) {
      closeAsPublicExists(target, dupPub, at);
      saveNomState(latest);
      throw fault(409, '公共目录已有同包条目：' + dupPub.id, { publicId: dupPub.id });
    }

    const published = publishPublic(base, { at });
    target.status = 'approved';
    target.approvedAt = at;
    target.publicId = published.id;
    saveNomState(latest);
    if (own) own.prunePublic([published]);
    if (nodeOwn) nodeOwn.prunePublic([published]);
    return { ok: true, entry: published, nomination: projectNomination(target, 'owner') };
  }

  function decline(id, { reason } = {}) {
    if (localControl) throw fault(403, '请在公共目录控制面操作');
    if (typeof id !== 'string' || !id) throw fault(400, '缺少提名 id');
    const clean = cleanPlainText(reason, params.overrideReasonChars, '原因') || '维护者未收录';
    const state = loadNomState();
    const rec = state.nominations.find(n => n.id === id);
    if (!rec) throw fault(404, '找不到这条提名');
    if (rec.status !== 'waiting') throw fault(409, '这条提名不在待审状态');
    rec.status = 'declined';
    rec.reason = clean;
    rec.declinedAt = now();
    saveNomState(state);
    return { ok: true, nomination: projectNomination(rec, 'owner') };
  }

  function submitReport({ id, kind, note, from = 'owner' } = {}) {
    if (typeof id !== 'string' || !id || id.length > 120 || !/^(?:own:)?[A-Za-z0-9._-]+$/.test(id)) {
      throw fault(400, '目录条目 id 无效');
    }
    if (!['malicious', 'broken', 'other'].includes(kind)) {
      throw fault(400, '问题类型必须是 malicious、broken 或 other');
    }
    const cleanNote = cleanPlainText(note, params.reportNoteChars, '备注');
    if (!cleanNote) throw fault(400, '请填写 1 到 ' + params.reportNoteChars + ' 字的问题说明');
    const entry = findEntry(id);
    if (!entry) throw fault(404, '目录中没有这个条目');

    const at = now();
    const date = ymd(at);
    const state = loadRepState();
    if (state.nodeDaily.date !== date) state.nodeDaily = { date, counts: Object.create(null) };
    const isOwner = from === 'owner';
    const storedFrom = isOwner ? 'owner' : (String(from).startsWith('node:') ? String(from) : 'node:' + String(from));
    if (!isOwner) {
      const count = state.nodeDaily.counts[storedFrom] || 0;
      if (count >= params.reportsPerNodePerDay) {
        throw fault(429, '今天的问题上报次数已用完（每天最多 ' + params.reportsPerNodePerDay + ' 条）');
      }
      state.nodeDaily.counts[storedFrom] = count + 1;
    }
    const report = {
      id: 'rep-' + crypto.randomUUID().slice(0, 12),
      entryId: id,
      title: entry.title || entry.name || id,
      kind,
      note: cleanNote,
      at,
      from: storedFrom,
      seen: false,
    };
    state.reports.push(report);
    saveRepState(state);
    return { ok: true, report: projectReport(report) };
  }

  function markReportSeen(id) {
    if (localControl) throw fault(403, '请在公共目录控制面操作');
    if (typeof id !== 'string' || !id) throw fault(400, '缺少上报 id');
    const state = loadRepState();
    const rep = state.reports.find(r => r.id === id);
    if (!rep) throw fault(404, '找不到这条上报记录');
    rep.seen = true;
    saveRepState(state);
    return { ok: true };
  }

  function listBox(box = 'mine') {
    if (box === 'reports') {
      if (localControl) return [];
      return [...loadRepState().reports].sort((a, b) => b.at - a.at).map(projectReport);
    }
    const nomState = loadNomState();
    if (box === 'review') {
      if (localControl) return [];
      return nomState.nominations
        .filter(n => n.status === 'waiting' && n.entry && !n.entry.flags?.includes('unprobed'))
        .sort((a, b) => b.at - a.at)
        .map(n => ({
          ...projectNomination(n, 'owner'),
          nominators: n.submitters.length,
          entry: n.entry,
        }));
    }
    return nomState.nominations
      .filter(n => n.submitters.includes('owner'))
      .sort((a, b) => b.at - a.at)
      .map(n => projectNomination(n, 'owner'));
  }

  function counts() {
    const nomState = loadNomState();
    const mine = nomState.nominations.filter(n => n.submitters.includes('owner')).length;
    const review = localControl ? 0 : nomState.nominations.filter(n =>
      n.status === 'waiting' && n.entry && !n.entry.flags?.includes('unprobed')
    ).length;
    const reports = localControl ? 0 : loadRepState().reports.filter(r => !r.seen).length;
    return { mine, review, reports };
  }

  function listForNode(nodeName) {
    const key = 'node:' + nodeName;
    const nomState = loadNomState();
    const nominations = nomState.nominations
      .filter(n => n.submitters.includes(key))
      .sort((a, b) => b.at - a.at)
      .map(n => ({
        ...projectNomination(n, key),
        ...(['passed', 'waiting'].includes(n.status) && n.entry && { entry: n.entry }),
      }));
    const watched = nodeOwn ? nodeOwn.list(nodeName) : [];
    return { nominations, watched };
  }

  function waitingCount() {
    if (localControl) return 0;
    return loadNomState().nominations.filter(n =>
      n.status === 'waiting' && n.entry && !n.entry.flags?.includes('unprobed')
    ).length;
  }

  // 进程启动时把上次中断留下的 checking 记录退回 queued；文件损坏时绝不覆盖。
  if (nomFile && fs.existsSync(nomFile)) {
    try {
      const bootState = loadNomState();
      if (recoverStuckInState(bootState, now(), { forceAll: true })) {
        saveNomState(bootState);
      }
    } catch (err) {
      console.error(err.message);
    }
  }

  return {
    submit,
    vetOne,
    approve,
    decline,
    submitReport,
    markReportSeen,
    listBox,
    counts,
    listForNode,
    waitingCount,
  };
}

module.exports = {
  nominationsName,
  reportsName,
  cleanPlainText,
  validateNominationUrl,
  nominationManager,
};
