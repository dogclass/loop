'use strict';
const { capsOf } = require('./executor-caps.js');
const fs = require('fs');
const path = require('path');
const { createHash } = require('crypto');
const { readJson } = require('./jsonfile.js');

const TRASH_AGE = 30 * 864e5;
const ident = (s) => typeof s === 'string' ? s.trim() : '';
const byEmail = (s) => ident(s) ? 'email:' + ident(s).toLowerCase() : '';
function jwtClaims(token) {
  try { return JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8')) || {}; } catch { return {}; }
}
const adapters = {
  codex: {
    files: (dir) => [path.join(dir, 'auth.json')],
    identity(auth) {
      const key = ident(auth?.OPENAI_API_KEY), tokens = auth?.tokens;
      if (key && (auth.auth_mode === 'apikey' || !tokens?.access_token)) {
        return 'key:' + createHash('sha256').update(key).digest('hex').slice(0, 16);
      }
      if (!tokens?.access_token) return '';
      const claims = jwtClaims(tokens.id_token), a = claims['https://api.openai.com/auth'];
      const account = ident(a?.chatgpt_account_id), user = ident(a?.chatgpt_user_id) || ident(claims.sub);
      return account || user ? 'oauth:' + JSON.stringify([account, user]) : byEmail(claims.email);
    },
  },
  agy: {
    files: (dir) => [require('./executor-caps.js').credentialPath('agy', dir)],
    identity: (auth) => auth?.token ? byEmail(auth.id_token_email) : '',
  },
  claude: {
    files: (_dir, slot) => [slot.json, slot.cred],
    identity(cfg, cred) {
      if (!cred?.claudeAiOauth?.accessToken) return '';
      const a = cfg?.oauthAccount, id = ident(a?.accountUuid);
      return id ? 'uuid:' + id : byEmail(a?.emailAddress);
    },
  },
};

function duplicates(rows, current) {
  const priority = (slot) => slot === current ? 0 : slot === 'default' ? 1 : 2;
  const ordered = rows.filter((r) => r.identity).sort((a, b) =>
    priority(a.slot) - priority(b.slot) || (a.added ?? Infinity) - (b.added ?? Infinity) || a.slot.localeCompare(b.slot));
  const keeper = new Map(), out = Object.create(null);
  for (const row of ordered) {
    if (keeper.has(row.identity)) out[row.slot] = keeper.get(row.identity);
    else keeper.set(row.identity, row.slot);
  }
  return out;
}

const fail = (status, message) => Object.assign(new Error(message), { status });
const { processUsing, accountPids, ancestry, stopPids } = require('./platform/account-procs.js');
function service({ HOME, CONF_DIR, NAME_RE, names, homeOf, slotPaths, current, busy, clear, log, beat, procs = dir => processUsing(dir),
  procRoot, kill, unavailable, localProfiles = false, reapBeforeRemove = true, reapDir }) {
  const trash = localProfiles ? path.join(HOME, '.vpsc-account-trash') : path.join(CONF_DIR, 'trash/accounts');
  const canReap = tool => tool === 'codex' || tool === 'agy' || localProfiles && tool === 'claude';
  function realDir(dir, create = false) {
    const rel = path.relative(HOME, dir);
    if (path.isAbsolute(rel) || rel === '..' || rel.startsWith('..' + path.sep)) throw fail(409, '账号路径不在主目录内');
    let p = HOME;
    for (const part of rel ? rel.split(path.sep) : []) {
      p = path.join(p, part);
      const st = fs.lstatSync(p, { throwIfNoEntry: false });
      if (!st && create) fs.mkdirSync(p, { mode: 0o700 });
      else if (!st) return null;
      else if (!st.isDirectory()) throw fail(409, '账号或回收站路径不是实际目录');
    }
    return fs.lstatSync(p);
  }
  function load(file) {
    if (Array.isArray(file)) {
      for (const p of file) { const data = load(p); if (data) return data; }
      return null;
    }
    try {
      if (realDir(path.dirname(file)) && fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return readJson(file, null);
    } catch { /* 无法读取登录信息 */ }
    return null;
  }

  function preview(tool) {
    if (!Object.hasOwn(adapters, tool)) throw fail(400, '工具参数不对');
    const adapter = adapters[tool], cur = current(tool);
    const rows = [...new Set(names(tool))].map((slot) => {
      const dir = homeOf(tool, slot);
      let st;
      try { st = realDir(dir); } catch { /* 跳过无效目录 */ }
      const identity = st && !unavailable?.(tool, slot) ? adapter.identity(...adapter.files(dir, capsOf(tool).accounts.homeEnv === 'CLAUDE_CONFIG_DIR' ? slotPaths(slot) : null).map(load)) : '';
      return { slot, added: st && (st.birthtimeMs || st.ctimeMs), identity, removable: Boolean(st) && slot !== 'default' && slot !== cur };
    });
    const dup = duplicates(rows, cur);
    return { accounts: rows.map(({ slot, removable }) => ({ slot, duplicateOf: dup[slot] || null, removable })) };
  }

  // 关掉还挂着这个号的进程（登录后、移除前调用）。工作流单在用这个号时一个都不动。
  async function reap({ tool, slot }) {
    if (!canReap(tool) || !NAME_RE.test(slot || '')) throw fail(400, '账号参数不对');
    if (!names(tool).includes(slot)) throw fail(409, '账号不存在');
    const inUse = busy(tool, slot);
    if (inUse) return { busy: inUse + '正在使用此账号，没有关进程', stopped: 0 };
    const dir = homeOf(tool, slot), rel = path.relative(path.resolve(HOME), path.resolve(dir));
    // 反重力 default 的主目录就是整个 HOME：按它认进程会把控制台自己和所有终端都算进去，绝不能清
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return { stopped: 0, skipped: '这个号用的是用户主目录，不自动清理' };
    // Windows 没有 /proc：平台按「谁占着账号目录里的文件」认，只结束这家自己的程序（win32.js reapAccount）
    if (reapDir) {
      const r = await reapDir(tool, dir);
      if (r.stopped) log('关掉 ' + tool + ':' + slot + ' 残留的 ' + r.stopped + ' 个进程');
      return r;
    }
    const pids = accountPids(tool, dir, procRoot, ancestry(procRoot));
    if (!pids.length) return { stopped: 0 };
    const r = await stopPids(pids, kill);
    log('关掉 ' + tool + ':' + slot + ' 残留的 ' + r.stopped + ' 个进程' + (r.forced ? '（' + r.forced + ' 个强制）' : ''));
    return r;
  }

  async function remove({ id, duplicateOf }) {
    const [tool, slot, extra] = id.split(':');
    if (!Object.hasOwn(adapters, tool) || !NAME_RE.test(slot || '') || extra !== undefined ||
        (duplicateOf != null && (typeof duplicateOf !== 'string' || !NAME_RE.test(duplicateOf)))) throw fail(400, '账号参数不对');
    if (slot === 'default' || slot === current(tool)) throw fail(409, '不能移除 default 或当前账号');
    const dir = homeOf(tool, slot);
    if (!realDir(dir) || !names(tool).includes(slot)) throw fail(409, '账号不存在或是保留目录');
    const inUse = busy(tool, slot);
    if (inUse) throw fail(409, inUse + '正在使用此账号');
    // 残留的常驻进程 / 没关的登录终端先自动关掉，还关不掉的才拦下
    let pid = procs(dir, tool);
    if (pid && reapBeforeRemove && canReap(tool)) { await reap({ tool, slot }); pid = procs(dir, tool); }
    if (pid) throw fail(409, '还有程序在用这个号（进程 ' + pid + '，多半是没关的登录终端），先关掉再移除');
    // reap 期间可能已切换当前账号或被新任务占用，rename 前复查一次
    if (slot === 'default' || slot === current(tool)) throw fail(409, '不能移除 default 或当前账号');
    const inUseAfter = busy(tool, slot);
    if (inUseAfter) throw fail(409, inUseAfter + '正在使用此账号');
    if (!realDir(dir) || !names(tool).includes(slot)) throw fail(409, '账号不存在或是保留目录');
    const keeper = preview(tool).accounts.find((a) => a.slot === slot)?.duplicateOf;
    if (duplicateOf != null && keeper !== duplicateOf) throw fail(409, '重复关系已变化，请刷新后重新确认');

    realDir(trash, true);
    fs.chmodSync(trash, 0o700);
    let at = Date.now(), dest;
    do { dest = path.join(trash, tool + '-' + slot + '-' + at++); } while (fs.lstatSync(dest, { throwIfNoEntry: false }));
    fs.renameSync(dir, dest);
    try { fs.chmodSync(dest, 0o700); } catch (err) { fs.renameSync(dest, dir); throw err; }
    log('移除 ' + id + (keeper ? '（与 ' + keeper + ' 重复）' : ''));
    clear(tool, slot);
    return { ok: true, slot };
  }

  async function clean(now = Date.now()) {
    let removed = 0;
    try {
      if (realDir(trash)) for (const e of fs.readdirSync(trash, { withFileTypes: true })) {
        const m = /^(codex|agy|claude)-(.+)-(\d{13})$/.exec(e.name);
        if (!e.isDirectory() || !m || !NAME_RE.test(m[2]) || m[2] === 'default' || now - Number(m[3]) <= TRASH_AGE) continue;
        const dir = path.join(trash, e.name);
        if (!realDir(dir)) continue;
        await fs.promises.rm(dir, { recursive: true, force: true });
        removed++;
      }
      beat('account-trash', true, '启动时清理 ' + removed + ' 个过期目录');
    } catch { beat('account-trash', false, '账号回收站清理失败'); }
  }

  return { preview, remove, reap, clean };
}

module.exports = { adapters, duplicates, jwtClaims, service, processUsing, accountPids, ancestry, stopPids, TRASH_AGE };
