'use strict';
// ============================================================================
// 同步页的后端：同步文件夹的增删改、进度汇总、冲突、回收站、限速。引擎本身（起进程、配对）在 sync.js。
//
// 模式（两边的 Syncthing 文件夹类型）：
//   two  双向      本机 sendreceive  ⇄ VPS sendreceive
//   up   只上传    本机 sendonly     → VPS receiveonly   （VPS 上改了也不传回来）
//   down 只下载    本机 receiveonly  ← VPS sendonly      （成品：dist、成片）
// 「只传一部分」= 忽略规则白名单：排除项 → 成品子文件夹 → !/勾选的路径 → *
// 我们自己的设置（模式、勾选、排除、成品子文件夹）记在 config.json 的 sync.folders，忽略规则由它生成，两边写同一份。
// ============================================================================
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { PS_EXE, psEnv } = require('./win-ps.js');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const exec = require('util').promisify(execFile);

const TYPES = { two: ['sendreceive', 'sendreceive'], up: ['sendonly', 'receiveonly'], down: ['receiveonly', 'sendonly'] };
const MODE_OF = { sendreceive: 'two', sendonly: 'up', receiveonly: 'down', receiveencrypted: 'down' };
const JUNK = ['(?d)Thumbs.db', '(?d)desktop.ini', '(?d).DS_Store', '~$*', '.~lock.*#'];
const PRESETS = {
  code: {
    name: '代码项目', mode: 'two', outputs: ['dist'],
    exclude: ['.git', 'node_modules', '.venv', 'venv', '__pycache__', '.pytest_cache', '.next', '.nuxt', 'target', '.chats'],
    note: '源码双向；.git 不同步（本机提交）；打包输出放成品子文件夹，只从 VPS 下载。',
  },
  video: {
    name: '视频项目', mode: 'up', outputs: ['成片'], pick: true,
    exclude: ['*.tmp', '*.part'],
    note: '素材只上传、勾选要传的子文件夹（大素材不用全传）；成片只从 VPS 下载。',
  },
  clip: {
    name: '剪辑源文件', mode: 'two', outputs: [],
    exclude: ['node_modules', '.git', ...['mp4', 'mov', 'mkv', 'webm', 'avi', 'wav', 'pcm', 'm4a', 'flac', 'aac', 'rgba'].map((x) => '(?i)*.' + x)],
    note: '剪辑脚本、字幕、卡片、字体双向；音视频和中间文件不同步（两边各自生成，VPS 渲染的中间文件不传回本机）。录屏、录音放「视频项目」只上传。',
  },
  custom: { name: '自定义', mode: 'two', outputs: [], exclude: [], note: '' },
};
const CONFLICT_RE = /\.sync-conflict-(\d{8})-(\d{6})-([A-Z0-9]{7})/;
const SKIP_DIRS = new Set(['.stversions', '.stfolder', '.git', 'node_modules', '.venv']);
const VER_DAYS = 30; // 回收站保留天数（两边一样）
const VPS_MIN_FREE_GB = 5;

module.exports = function ({ getCfg, saveConfig, lrest, rrest, agentReq, ids, log }) {
  const metaAll = () => (getCfg().sync && getCfg().sync.folders) || {};
  function saveMeta(id, m) {
    const s = getCfg().sync || {};
    const folders = { ...(s.folders || {}) };
    if (m) folders[id] = m; else delete folders[id];
    saveConfig({ sync: { ...s, folders } });
  }
  const need = () => {
    const x = ids();
    if (!x.local || !x.remote) throw new Error('同步还没连上 VPS，等上面状态变成「已连上」再操作');
    if (!x.home) throw new Error('VPS 端是旧版：重新部署一次服务端');
    return x;
  };

  // ---------------------------------------------------------------- 路径
  // 忽略规则里的特殊字符换成 ?（匹配任意一个字），宁可多匹配一点也不让文件名变成通配符
  const globSafe = (s) => s.replace(/[*?[\]{}\\]/g, '?').replace(/^[!#(]/, '?');
  function cleanRel(p) {
    const s = String(p || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!s || /[:\x00]/.test(s) || s.split('/').some((x) => x === '..' || x === '.' || x === '')) throw new Error('路径不对：' + p);
    return s;
  }
  function localAbs(p) {
    const s = String(p || '').trim().replace(/\//g, '\\');
    if (!/^[A-Za-z]:\\/.test(s)) throw new Error('本机路径要写完整，例如 D:\\projects\\我的项目');
    const r = path.resolve(s);
    if (/^[A-Za-z]:\\?$/.test(r)) throw new Error('不能同步整个磁盘');
    if (/^[A-Za-z]:\\(Windows|Program Files|Program Files \(x86\)|ProgramData)(\\|$)/i.test(r)) throw new Error('不能同步系统文件夹');
    return r;
  }
  function remoteAbs(p, home) {
    let s = String(p || '').trim().replace(/\\/g, '/');
    if (s === '~' || s.startsWith('~/')) s = home + s.slice(1);
    s = path.posix.normalize(s).replace(/\/+$/, '');
    if (!s.startsWith(home + '/')) throw new Error('VPS 路径要在主目录（~）下面');
    const top = s.slice(home.length + 1).split('/')[0];
    if (top.startsWith('.') || ['vps-console', 'snap'].includes(top)) throw new Error('VPS 的 ~/' + top + ' 是程序自己用的，不能同步');
    return s;
  }
  const inside = (a, b, sep) => a === b || a.startsWith(b.endsWith(sep) ? b : b + sep);
  const lowerWin = (s) => s.toLowerCase();

  // 从磁盘根检查到叶子，包括尚未创建的目标的所有现有父目录。
  async function checkLocalPaths(...paths) {
    if (process.platform === 'win32') {
      // Node 的 lstat 能认联接和符号链接，但不暴露其它重解析标记。
      const script = `$ErrorActionPreference = 'Stop'
        foreach ($target in (ConvertFrom-Json $env:VPSC_CHECK_PATHS)) {
          $p = $target
          while ($p) {
            try {
              if ([IO.File]::GetAttributes($p) -band [IO.FileAttributes]::ReparsePoint) { throw 'ReparsePoint' }
            } catch [IO.FileNotFoundException] {} catch [IO.DirectoryNotFoundException] {}
            $p = [IO.Path]::GetDirectoryName($p)
          }
        }`;
      try { await exec(PS_EXE, ['-NoProfile', '-NonInteractive', '-Command', script], {
        windowsHide: true, env: psEnv({ VPSC_CHECK_PATHS: JSON.stringify(paths) }),
      }); } catch { throw new Error('无法安全访问同步路径，可能经过链接或重解析点'); }
    }
    // 逐级 lstat 认链接（Windows 联接也报 isSymbolicLink）。不拿 realpath 比字符串：短文件名、映射盘会被误判成链接
    for (const target of paths) {
      let found = false;
      for (let p = target; ; p = path.dirname(p)) {
        const st = await fsp.lstat(p).catch((e) => { if (e.code !== 'ENOENT') throw e; });
        if (st) {
          if (st.isSymbolicLink()) throw new Error('同步路径经过链接：' + p);
          found = true;
        }
        if (path.dirname(p) === p) break;
      }
      if (!found) throw new Error('同步路径的磁盘不存在');
    }
  }

  function ignoresOf(m) {
    const L = ['// 由 VPS 控制台生成：到控制台「同步」页修改，别直接改这个文件'];
    L.push(...JUNK);
    for (const p of m.exclude || []) if (String(p).trim()) L.push(String(p).trim());
    for (const o of m.outputs || []) L.push('/' + globSafe(cleanRel(o)));
    if (m.include && m.include.length) { for (const p of m.include) L.push('!/' + globSafe(cleanRel(p))); L.push('*'); }
    return L;
  }

  // ---------------------------------------------------------------- 建 / 改 / 删
  function folderBody(id, label, p, type, x, side) {
    return {
      id, label, path: p, type, paused: true,
      devices: [{ deviceID: x.local }, { deviceID: x.remote }],
      rescanIntervalS: 3600, fsWatcherEnabled: true, fsWatcherDelayS: 2,
      order: 'smallestFirst', // 脚本、字幕这些小文件先到，不用排在几百 MB 的录屏后面

      ignorePerms: side === 'local', autoNormalize: true,
      minDiskFree: side === 'remote' ? { value: VPS_MIN_FREE_GB, unit: 'GB' } : { value: 1, unit: '%' },
      versioning: { type: 'trashcan', params: { cleanoutDays: String(VER_DAYS) }, cleanupIntervalS: 3600 },
    };
  }
  // 先建成暂停的、写好忽略规则再放开：不然 52 GB 的视频目录会在规则生效前就开始整个扫描
  async function putPaused(id, label, lp, rp, mode, ign, x) {
    const [lt, rt] = TYPES[mode];
    await lrest('PUT', '/rest/config/folders/' + id, folderBody(id, label, lp, lt, x, 'local'));
    await lrest('POST', '/rest/db/ignores?folder=' + id, { ignore: ign });
    await rrest('PUT', '/rest/config/folders/' + id, folderBody(id, label, rp, rt, x, 'remote'));
    await rrest('POST', '/rest/db/ignores?folder=' + id, { ignore: ign });
  }
  async function setPaused(id, paused) {
    await lrest('PATCH', '/rest/config/folders/' + id, { paused });
    await rrest('PATCH', '/rest/config/folders/' + id, { paused });
  }
  async function dropFolder(id) {
    await lrest('DELETE', '/rest/config/folders/' + id).catch((e) => { if (e.status !== 404) throw e; });
    await rrest('DELETE', '/rest/config/folders/' + id).catch((e) => { if (!/404|not found|no such/i.test(e.message)) throw e; });
  }
  const newId = () => 'vpsc-' + crypto.randomBytes(5).toString('hex').slice(0, 7);

  async function existingPaths() {
    const lf = await lrest('GET', '/rest/config/folders');
    const rf = (await rrest('GET', '/rest/config/folders')) || [];
    const local = await Promise.all(lf.map(async (f) => {
      const abs = path.resolve(f.path);
      const real = await fsp.realpath(abs).catch((e) => { if (e.code === 'ENOENT') return abs; throw e; });
      return { id: f.id, p: real };
    }));
    return { local, remote: rf.map((f) => ({ id: f.id, p: f.path.replace(/\/+$/, '') })) };
  }

  async function create(b) {
    const x = need();
    const preset = PRESETS[b.preset] ? b.preset : 'custom';
    const mode = TYPES[b.mode] ? b.mode : PRESETS[preset].mode;
    const label = String(b.label || '').trim().slice(0, 60);
    if (!label) throw new Error('先起个名字');
    const lp = localAbs(b.localPath);
    const rp = remoteAbs(b.remotePath, x.home);
    const outputs = [...new Set((b.outputs || []).map((o) => String(o).trim()).filter(Boolean).map(cleanRel))];
    const include = [...new Set((b.include || []).map(cleanRel))];
    if (mode === 'down' && outputs.length) throw new Error('只下载的文件夹不用再分成品子文件夹');
    const localDirs = [lp, ...outputs.map((o) => within(lp, o))];
    await checkLocalPaths(...localDirs.map((dir) => path.join(dir, '.stignore')));
    const ex = await existingPaths();
    const clash = (list, p, sep, low) => list.find((f) => { const a = low(f.p), c = low(p); return inside(a, c, sep) || inside(c, a, sep); });
    const lc = clash(ex.local, lp, '\\', lowerWin);
    if (lc) throw new Error(`本机这个位置和已有的同步文件夹重叠（${lc.p}）`);
    const rc = clash(ex.remote, rp, '/', (s) => s);
    if (rc) throw new Error(`VPS 上这个位置和已有的同步文件夹重叠（${rc.p}）`);
    await checkLocalPaths(path.join(lp, '.stignore'));
    await fsp.mkdir(lp, { recursive: true });

    const id = newId();
    const m = { mode, preset, include, exclude: (b.exclude || []).map((s) => String(s).trim()).filter(Boolean), outputs, remotePath: rp, createdAt: Date.now() };
    const made = [];
    try {
      await putPaused(id, label, lp, rp, mode, ignoresOf(m), x); made.push(id);
      const kids = [];
      for (const o of outputs) {
        const cid = id + '-' + crypto.createHash('sha1').update(o).digest('hex').slice(0, 4);
        const ol = path.join(lp, ...o.split('/')), or = rp + '/' + o;
        await checkLocalPaths(path.join(ol, '.stignore'));
        await fsp.mkdir(ol, { recursive: true });
        await putPaused(cid, label + ' · ' + o, ol, or, 'down', ignoresOf({}), x); made.push(cid);
        kids.push(cid);
        saveMeta(cid, { mode: 'down', preset, parent: id, include: [], exclude: [], outputs: [], remotePath: or, createdAt: Date.now() });
      }
      m.children = kids;
      saveMeta(id, m);
      for (const f of made) await setPaused(f, false);
    } catch (e) {
      for (const f of made) { await dropFolder(f).catch(() => {}); saveMeta(f, null); }
      throw e;
    }
    log('同步：新建文件夹', label, mode, lp, '⇄', rp);
    return { id };
  }

  async function update(id, b) {
    need();
    const m = { ...(metaAll()[id] || { include: [], exclude: [], outputs: [] }) };
    if (b.mode && b.mode !== m.mode) {
      if (!TYPES[b.mode]) throw new Error('模式不对');
      if (b.mode === 'down' && (m.outputs || []).length) throw new Error('有成品子文件夹的不能改成只下载');
      const [lt, rt] = TYPES[b.mode];
      await lrest('PATCH', '/rest/config/folders/' + id, { type: lt });
      await rrest('PATCH', '/rest/config/folders/' + id, { type: rt });
      m.mode = b.mode;
    }
    if (b.label) {
      const label = String(b.label).trim().slice(0, 60);
      await lrest('PATCH', '/rest/config/folders/' + id, { label });
      await rrest('PATCH', '/rest/config/folders/' + id, { label });
    }
    if (b.include || b.exclude) {
      if (b.include) m.include = [...new Set(b.include.map(cleanRel))];
      if (b.exclude) m.exclude = b.exclude.map((s) => String(s).trim()).filter(Boolean);
      await checkLocalPaths(path.join(await folderRoot(id), '.stignore'));
      const ign = ignoresOf(m);
      await lrest('POST', '/rest/db/ignores?folder=' + id, { ignore: ign });
      await rrest('POST', '/rest/db/ignores?folder=' + id, { ignore: ign });
    }
    if (typeof b.paused === 'boolean') await setPaused(id, b.paused);
    saveMeta(id, m);
    return { ok: true };
  }

  async function remove(id) {
    need();
    const m = metaAll()[id] || {};
    for (const f of [...(m.children || []), id]) { await dropFolder(f); saveMeta(f, null); }
    log('同步：删除同步文件夹', id, '（文件没动）');
    return { ok: true };
  }

  // VPS 上丢了（例如 VPS 重装）：按本机记的设置补上
  async function repair(id) {
    const x = need();
    const lf = await lrest('GET', '/rest/config/folders/' + id);
    const m = metaAll()[id] || { mode: MODE_OF[lf.type] || 'two', include: [], exclude: [], outputs: [] };
    if (await rrest('GET', '/rest/config/folders/' + id)) return { ok: true, note: 'VPS 上已经有了' };
    const want = m.remotePath;
    if (!want) throw new Error('本机没记下 VPS 路径，删掉重建');
    await rrest('PUT', '/rest/config/folders/' + id, folderBody(id, lf.label, want, TYPES[m.mode][1], x, 'remote'));
    await rrest('POST', '/rest/db/ignores?folder=' + id, { ignore: ignoresOf(m) });
    await rrest('PATCH', '/rest/config/folders/' + id, { paused: false });
    return { ok: true };
  }

  // ---------------------------------------------------------------- 汇总（同步页每 2 秒取一次）
  let prevRate = null;
  async function summary(engine) {
    const out = { engine, presets: PRESETS, folders: [], rate: { up: 0, down: 0 }, limits: { send: 0, recv: 0 }, remote: null };
    if (!engine.localId) return out;
    const [lf, opts, conns] = await Promise.all([
      lrest('GET', '/rest/config/folders'), lrest('GET', '/rest/config/options'), lrest('GET', '/rest/system/connections'),
    ]);
    out.limits = { send: opts.maxSendKbps || 0, recv: opts.maxRecvKbps || 0 };
    const c = engine.remoteId && conns.connections && conns.connections[engine.remoteId];
    if (c) {
      const now = Date.now();
      if (prevRate && now > prevRate.t) {
        const dt = (now - prevRate.t) / 1000;
        out.rate = { up: Math.max(0, (c.outBytesTotal - prevRate.out) / dt), down: Math.max(0, (c.inBytesTotal - prevRate.in) / dt) };
      }
      prevRate = { t: now, in: c.inBytesTotal, out: c.outBytesTotal };
    }
    let rs = null;
    if (engine.connected || engine.remoteId) { try { rs = await agentReq('/sync/summary'); } catch (e) { rs = { error: e.message, folders: {} }; } }
    out.remote = rs && { disk: rs.disk, home: rs.home, minFreeGB: rs.minFreeGB, error: rs.error };
    const metas = metaAll();
    // 发行版能切换服务器：别的服务器的文件夹不列出来（切回那台时接着同步），只报个数
    const mine = engine.remoteId ? lf.filter((f) => (f.devices || []).some((d) => d.deviceID === engine.remoteId)) : lf;
    out.otherServer = lf.length - mine.length;
    out.folders = await Promise.all(mine.map(async (f) => {
      const m = metas[f.id] || {};
      const o = {
        id: f.id, label: f.label || f.id, mode: m.mode || MODE_OF[f.type] || 'two', preset: m.preset || '', parent: m.parent || '', children: m.children || [],
        include: m.include || [], exclude: m.exclude || [], outputs: m.outputs || [], managed: Boolean(metas[f.id]),
        local: { path: f.path, type: f.type, paused: f.paused }, remote: rs && rs.folders ? rs.folders[f.id] || null : null,
      };
      try {
        o.local.status = await lrest('GET', '/rest/db/status?folder=' + encodeURIComponent(f.id));
        if (o.local.status.pullErrors > 0 || o.local.status.state === 'error') o.local.errors = ((await lrest('GET', '/rest/folder/errors?folder=' + encodeURIComponent(f.id) + '&perpage=30')).errors || []).slice(0, 30);
      } catch (e) { o.local.err = e.message; }
      return o;
    }));
    return out;
  }

  // ---------------------------------------------------------------- 冲突（只有双向文件夹会有；冲突副本两边都有，看本机这份就够）
  const conflictCache = new Map();
  async function scanConflicts(root) {
    const hit = conflictCache.get(root);
    if (hit && Date.now() - hit.t < 15e3) return hit.list;
    const list = []; let n = 0; const t0 = Date.now(); let partial = false;
    async function walk(dir, rel) {
      if (n > 300e3 || Date.now() - t0 > 5e3) { partial = true; return; }
      let d; try { d = await fsp.opendir(dir); } catch { return; }
      for await (const e of d) {
        n++;
        const r = rel ? rel + '/' + e.name : e.name;
        if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) await walk(path.join(dir, e.name), r); continue; }
        if (CONFLICT_RE.test(e.name)) list.push(r);
      }
    }
    await walk(root, '');
    conflictCache.set(root, { t: Date.now(), list });
    list.partial = partial;
    return list;
  }
  async function statOf(p) { try { const s = await fsp.stat(p); return { size: s.size, mtime: s.mtimeMs }; } catch { return null; } }
  async function conflicts() {
    const lf = await lrest('GET', '/rest/config/folders');
    const out = [];
    for (const f of lf) {
      if (f.type !== 'sendreceive') continue;
      const list = await scanConflicts(path.resolve(f.path));
      for (const rel of list.slice(0, 200)) {
        const m = path.basename(rel).match(CONFLICT_RE);
        const orig = rel.replace(CONFLICT_RE, '');
        out.push({
          folder: f.id, label: f.label, copy: rel, orig,
          when: `${m[1].slice(0, 4)}-${m[1].slice(4, 6)}-${m[1].slice(6)} ${m[2].slice(0, 2)}:${m[2].slice(2, 4)}`,
          copyStat: await statOf(path.join(f.path, ...rel.split('/'))), origStat: await statOf(path.join(f.path, ...orig.split('/'))),
        });
      }
      if (list.partial) out.push({ folder: f.id, label: f.label, partial: true });
    }
    return out;
  }
  async function folderRoot(id) {
    const f = await lrest('GET', '/rest/config/folders/' + id);
    return path.resolve(f.path);
  }
  function within(root, rel) {
    const p = path.resolve(root, ...cleanRel(rel).split('/'));
    if (!inside(p, root, path.sep) || p === root) throw new Error('路径不在同步文件夹里');
    return p;
  }
  // keep = orig：删掉冲突副本；keep = copy：用冲突副本替换正文。被替换 / 删掉的那份在另一边的回收站里还能找回
  async function resolveConflict({ folder, copy, keep }) {
    const root = await folderRoot(folder);
    if (!CONFLICT_RE.test(path.basename(copy))) throw new Error('这不是冲突副本');
    const cp = within(root, copy), op = within(root, path.join(path.dirname(copy), path.basename(copy).replace(CONFLICT_RE, '')));
    await checkLocalPaths(cp, op);
    if (keep === 'copy') await fsp.rename(cp, op);
    else if (keep === 'orig') await fsp.rm(cp, { force: true });
    else throw new Error('keep 只能是 orig / copy');
    conflictCache.delete(root);
    return { ok: true };
  }
  async function reveal({ folder, rel }) {
    const root = await folderRoot(folder);
    const p = rel ? within(root, rel) : root;
    await checkLocalPaths(p);
    spawn('explorer.exe', [fs.existsSync(p) && rel ? `/select,"${p}"` : `"${fs.existsSync(p) ? p : root}"`], { windowsVerbatimArguments: true, detached: true, stdio: 'ignore' }).unref(); // guard:ok 图形程序：资源管理器
    return { ok: true };
  }

  // ---------------------------------------------------------------- 回收站（Syncthing 的 trashcan：被另一边改掉 / 删掉的旧版本放在这一边的 .stversions）
  async function versions(id, side) {
    const r = side === 'remote' ? await rrest('GET', '/rest/folder/versions?folder=' + id) : await lrest('GET', '/rest/folder/versions?folder=' + id);
    const list = [];
    for (const [p, vs] of Object.entries(r || {})) for (const v of vs || []) list.push({ path: p, time: v.versionTime, mtime: v.modTime, size: v.size });
    list.sort((a, b) => String(b.time).localeCompare(String(a.time)));
    return { total: list.length, list: list.slice(0, 500) };
  }
  async function restore(id, side, items) {
    const body = Object.create(null);
    for (const it of items || []) body[side === 'remote' ? it.path : cleanRel(it.path)] = it.time;
    if (!Object.keys(body).length) throw new Error('没选要找回的文件');
    if (side !== 'remote') {
      const root = await folderRoot(id);
      await checkLocalPaths(...Object.keys(body).flatMap((p) => [within(root, p), within(root, '.stversions/' + p)]));
    }
    const r = side === 'remote' ? await rrest('POST', '/rest/folder/versions?folder=' + id, body) : await lrest('POST', '/rest/folder/versions?folder=' + id, body);
    const errs = Object.entries(r || {}).filter(([, e]) => e).map(([p, e]) => p + '：' + e);
    if (errs.length) throw new Error('有的没找回：' + errs.join('；'));
    return { ok: true, n: Object.keys(body).length };
  }

  // ---------------------------------------------------------------- 其他动作
  async function act(id, a) {
    const q = '?folder=' + encodeURIComponent(id);
    if (a === 'scan') { await lrest('POST', '/rest/db/scan' + q); await rrest('POST', '/rest/db/scan' + q); }
    else if (a === 'revert-local') await lrest('POST', '/rest/db/revert' + q);
    else if (a === 'revert-remote') await rrest('POST', '/rest/db/revert' + q);
    else if (a === 'override-local') await lrest('POST', '/rest/db/override' + q);
    else if (a === 'override-remote') await rrest('POST', '/rest/db/override' + q);
    else throw new Error('不认识的操作');
    return { ok: true };
  }
  async function setLimits({ send, recv }) {
    const n = (v) => Math.max(0, Math.min(10e6, Math.round(Number(v) || 0)));
    await lrest('PATCH', '/rest/config/options', { maxSendKbps: n(send), maxRecvKbps: n(recv) });
    return { ok: true };
  }

  // 本机目录（选路径 / 勾选要传的内容）；path 空 = 列磁盘
  async function lsLocal(p) {
    if (!p) {
      const items = [];
      for (const d of 'CDEFGHIJKLMNOPQRSTUVWXYZ') if (fs.existsSync(d + ':\\')) items.push({ name: d + ':', dir: true });
      return { path: '', parent: null, items };
    }
    const dir = path.resolve(String(p));
    if (!/^[A-Za-z]:\\/.test(dir)) throw new Error('路径不对');
    const items = [];
    const d = await fsp.opendir(dir);
    for await (const e of d) {
      if (items.length >= 3000) break;
      if (e.name === '.stfolder' || e.name === '.stversions' || e.name === '.stignore') continue;
      const it = { name: e.name, dir: e.isDirectory() };
      if (!it.dir) { try { it.size = (await fsp.stat(path.join(dir, e.name))).size; } catch { /* 被占用 */ } }
      items.push(it);
    }
    items.sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name, 'zh'));
    const up = path.dirname(dir);
    return { path: dir, parent: up === dir ? '' : up, items };
  }
  async function lsRemote(p) {
    // agent 的 /fs/list 认绝对路径或相对主目录的路径，不认 ~
    const s = String(p || '~').trim().replace(/\\/g, '/');
    const q = s === '~' ? '' : s.startsWith('~/') ? s.slice(2) : s;
    const r = await agentReq('/fs/list?path=' + encodeURIComponent(q));
    return { path: r.path, rel: r.rel, items: r.items.map((i) => ({ name: i.name, dir: i.dir, size: i.dir ? undefined : i.size })) };
  }

  return { PRESETS, summary, create, update, remove, repair, conflicts, resolveConflict, reveal, versions, restore, act, setLimits, lsLocal, lsRemote };
};
