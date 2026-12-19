'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { writeJson } = require('./jsonfile.js');
const platform = require('./platform/index.js');
const tools = () => require('./tools.js');
const digest = v => crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex');
const failure = msg => Object.assign(Error(msg), {
  status: 409
});
// 项目路径比的时候先归一：操作记录里存的是装的时候传进来的写法（C:\proj\demo），配置文件里的项目键可能是 C:/proj/demo，
// 直接比字符串会一直对不上，项目里装的恶意条目就摘不掉
const sameProject = (a, b, hostPlatform) => !a && !b || !!a && !!b && tools().normalizeProjectKey(a, hostPlatform) === tools().normalizeProjectKey(b, hostPlatform);
function installedPin(item) {
  return item.kind === 'skill' ? item.commit : tools().canonicalMcpIdentity(item).pin;
}
function validate(ticket) {
  if (!ticket || typeof ticket !== 'object' || !['id', 'key', 'pin', 'advisory'].every(k => typeof ticket[k] === 'string') || Object.keys(ticket).some(k => !['id', 'key', 'pin', 'advisory'].includes(k)) || ticket.id.length > 120 || !/^(?:own:)?[a-zA-Z0-9._-]+$/.test(ticket.id) || typeof ticket.key !== 'string' || ticket.key.length > 300 || !/^(mcp:stdio:(npx|uvx):|skill:)/.test(ticket.key) || !/^(\d+\.\d+\.\d+|[0-9a-f]{40})$/.test(ticket.pin) || ticket.pin.length > 80 || !/^(MAL-\d{4}-\d{1,12}|GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4})$/.test(ticket.advisory)) throw failure('停用单字段无效');
}
function journal(home) {
  const dir = path.join(platform.confDir(home), 'tools-operations'),
    file = path.join(dir, 'records.json');
  let rows;
  try {
    rows = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    if (e.code !== 'ENOENT') throw failure('插件操作记录不可读');
    rows = [];
  }
  return {
    rows,
    save() {
      if (!fs.existsSync(dir)) platform.privateDir(dir);
      if (!writeJson(file, rows)) throw failure('插件操作记录保存失败');
    }
  };
}
function forget(home, entry) {
  const j = journal(home);
  const keep = j.rows.filter(r => r.disabledAt || r.pendingAt || r.tool !== entry.tool || r.slot !== entry.slot || !sameProject(r.project, entry.project) || r.kind !== entry.kind || r.name !== entry.name);
  if (keep.length < j.rows.length) {
    j.rows.splice(0, j.rows.length, ...keep);
    j.save();
  }
}
function record(home, slotRecord) {
  const j = journal(home);
  const slotKey = digest([slotRecord.tool, slotRecord.slot, slotRecord.project ? tools().normalizeProjectKey(slotRecord.project) : '', slotRecord.kind, slotRecord.name]);
  const i = j.rows.findIndex(r => r.slotKey === slotKey && !r.disabledAt && !r.pendingAt);
  const row = {
    ...slotRecord,
    slotKey,
    installedAt: Date.now()
  };
  if (i < 0) j.rows.push(row);else j.rows[i] = row;
  j.save();
}
async function confirmAdvisory(ticket, fetchFn = globalThis.fetch) {
  validate(ticket);
  const pkg = ticket.key.match(/^mcp:stdio:(npx|uvx):(.+)$/);
  const name = pkg?.[2],
    ecosystem = pkg?.[1] === 'npx' ? 'npm' : 'PyPI';
  const opts = {
    redirect: 'error',
    signal: AbortSignal.timeout(8000)
  };
  if (ticket.advisory.startsWith('GHSA-') && pkg) {
    const q = new URLSearchParams({
      ecosystem: ecosystem === 'npm' ? 'npm' : 'pip',
      type: 'malware',
      affects: name + '@' + ticket.pin
    });
    const r = await fetchFn('https://api.github.com/advisories?' + q, opts);
    return r.ok && (await r.json()).some(a => !a.withdrawn_at && a.type === 'malware' && a.ghsa_id === ticket.advisory);
  }
  const body = pkg ? {
    package: {
      name,
      ecosystem
    },
    version: ticket.pin
  } : {
    commit: ticket.pin
  };
  let token;
  do {
    const r = await fetchFn('https://api.osv.dev/v1/query', {
      ...opts,
      method: 'POST',
      headers: {
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        ...body,
        ...(token && {
          page_token: token
        })
      })
    });
    if (!r.ok) return false;
    const page = await r.json();
    if (page.vulns?.some(v => !v.withdrawn && /^MAL-/.test(v.id) && (v.id === ticket.advisory || v.aliases?.includes(ticket.advisory)))) return true;
    token = page.next_page_token;
  } while (token);
  return false;
}
async function disable(home, ticket, {
  confirm = confirmAdvisory,
  hostPlatform = process.platform
} = {}) {
  validate(ticket);
  const matches = r => r.id === ticket.id && r.key === ticket.key && r.pin === ticket.pin && r.restored !== ticket.advisory;
  if (!journal(home).rows.some(r => matches(r) && !inactive(home, r))) return {
    count: 0
  };
  if (!(await confirm(ticket))) throw failure('节点未核实该版本命中恶意公告');
  // 网络等待结束后重新读取本机操作记录和实际配置。核对、备份、摘除之间不让出事件循环。
  const j = journal(home),
    scan = tools().scan(home);
  let count = 0;
  const errors = [];
  for (const r of j.rows.filter(matches)) {
    const it = scan.items.find(x => x.key === r.key && x.origin === 'vpsc' && installedPin(x) === r.pin && x.source.tool === r.tool && x.source.slot === r.slot && !x.source.readonly && sameProject(x.source.project, r.project, hostPlatform) &&(x.kind === 'skill' ? x.dirName : x.name) === r.name);
    if (!it || inactive(home, r)) continue;
    if (r.kind === 'skill' && (r.repo !== it.repo || r.subdir !== (it.subdir || ''))) continue;
    if (typeof r.contentHash !== 'string' || !r.contentHash) continue;
    const raw = r.kind === 'skill' ? it.hash : tools().readRawServerEntry(home, r.tool, r.slot, r.name, r.project, hostPlatform);
    if (digest(raw) !== r.contentHash || r.kind === 'mcp' && !tools().samePinnedVersion(tools().canonicalMcpIdentity(raw).pin, ticket.pin)) continue;
    const backup = r.kind === 'skill' ? path.join(platform.confDir(home), 'tools-operations', 'skill-' + crypto.randomUUID()) : raw;
    const prev = { backup: r.backup, advisory: r.advisory, pendingAt: r.pendingAt, disabledAt: r.disabledAt };
    try {
      r.backup = backup;
      r.advisory = ticket.advisory;
      r.pendingAt = Date.now();
      j.save();
      if (r.kind === 'skill') fs.renameSync(path.dirname(it.source.file), r.backup);else tools().writeTool(r.tool, {
        home,
        action: 'remove',
        name: r.name,
        accounts: [r.slot],
        project: r.project,
        hostPlatform
      });
      r.disabledAt = r.pendingAt;
      delete r.pendingAt;
      j.save();
      count++;
    } catch (err) {
      if (r.kind === 'skill' && fs.existsSync(backup) && !fs.existsSync(path.dirname(it.source.file))) {
        try { fs.renameSync(backup, path.dirname(it.source.file)); } catch { /* 无法回滚时保留记录 */ }
      }
      if (prev.backup === undefined) delete r.backup; else r.backup = prev.backup;
      if (prev.advisory === undefined) delete r.advisory; else r.advisory = prev.advisory;
      if (prev.pendingAt === undefined) delete r.pendingAt; else r.pendingAt = prev.pendingAt;
      if (prev.disabledAt === undefined) delete r.disabledAt; else r.disabledAt = prev.disabledAt;
      try { j.save(); } catch { /* 尽最大努力保持日志一致 */ }
      errors.push({ tool: r.tool, slot: r.slot, error: err.message || '停用失败' });
    }
  }
  return errors.length ? { count, errors } : { count };
}
// 两次原子落盘之间若节点退出，按备份和实际目标判断摘除是否完成。
function inactive(home, r) {
  if (r.disabledAt) return true;
  if (!r.pendingAt) return false;
  if (r.kind === 'skill') return fs.existsSync(r.backup);
  const current = tools().readRawServerEntry(home, r.tool, r.slot, r.name, r.project);
  return !current || digest(current) !== r.contentHash;
}
function reports(home) {
  return journal(home).rows.filter(r => inactive(home, r)).map(r => ({
    id: r.id,
    key: r.key,
    name: r.name,
    kind: r.kind,
    pin: r.pin,
    at: r.disabledAt || r.pendingAt,
    advisory: r.advisory,
    tool: r.tool
  }));
}
function restore(home, {
  key,
  tool
}, hostPlatform = process.platform) {
  const j = journal(home),
    result = {
      ok: true,
      applied: [],
      skipped: [],
      errors: [],
      conflicts: []
    };
  const records = j.rows.filter(r => r.key === key && (!tool || tool === r.tool) && inactive(home, r));
  for (const r of records) {
    let movedDest = '';
    const savedState = { backup: r.backup, disabledAt: r.disabledAt, pendingAt: r.pendingAt, restored: r.restored, restoredAt: r.restoredAt };
    try {
      if (typeof r.contentHash !== 'string' || !r.contentHash) throw failure('停用记录缺少内容摘要');
      if (r.kind === 'skill') {
        const dest = tools().safeSkillDir(tools().skillsDirPath(home, r.tool, r.slot), r.name);
        if (fs.existsSync(dest)) throw failure('目标已有同名 Skill');
        if (!fs.lstatSync(r.backup).isDirectory() || digest(tools().hashDirectory(r.backup)) !== r.contentHash)
          throw failure('Skill 停用备份已变化');
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.renameSync(r.backup, dest);
        movedDest = dest;
      } else {
        if (digest(r.backup) !== r.contentHash) throw failure('停用备份已变化');
        tools().restoreRaw(home, r, hostPlatform);
      }
      r.restored = r.advisory;
      r.restoredAt = Date.now();
      delete r.backup;
      delete r.disabledAt;
      delete r.pendingAt;
      j.save();
      result.applied.push({ tool: r.tool, kind: r.kind, name: r.name, slots: [r.slot] });
    } catch (err) {
      if (movedDest && savedState.backup && fs.existsSync(movedDest) && !fs.existsSync(savedState.backup)) {
        try { fs.renameSync(movedDest, savedState.backup); } catch { /* 回滚失败时留待手动核对 */ }
      }
      if (savedState.backup === undefined) delete r.backup; else r.backup = savedState.backup;
      if (savedState.disabledAt === undefined) delete r.disabledAt; else r.disabledAt = savedState.disabledAt;
      if (savedState.pendingAt === undefined) delete r.pendingAt; else r.pendingAt = savedState.pendingAt;
      if (savedState.restored === undefined) delete r.restored; else r.restored = savedState.restored;
      if (savedState.restoredAt === undefined) delete r.restoredAt; else r.restoredAt = savedState.restoredAt;
      result.ok = false;
      result.errors.push({ tool: r.tool, slot: r.slot, code: err.status || 409,
        error: err.status ? err.message : '无法恢复停用备份' });
    }
  }
  if (!result.applied.length && result.errors.length) throw failure(result.errors[0].error);
  if (!result.applied.length) throw failure('未找到停用备份');
  return result;
}
module.exports = {
  record,
  forget,
  digest,
  validate,
  disable,
  restore,
  reports,
  confirmAdvisory, installedPin
};
