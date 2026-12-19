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
const { folderBody, remoteAbs, checkFolderId, checkIgnores } = require('../remote/sync-conf.js');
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
module.exports = function ({ getCfg, saveConfig, lrest, rrest, agentReq, ids, log }) {
  const syncCfg = () => getCfg().sync || {};
  const metaAll = () => syncCfg().folders || {};
  const plans = () => Object.values(syncCfg().pending || {});
  const pendingFor = id => plans().find(p => p.items.some(item => item.id === id));
  const editable = p => ['create', 'update', 'repair'].includes(p.kind);
  const samePair = (a, b) => a.local === b.local && a.remote === b.remote && a.home === b.home;
  let busy = false;
  const exclusive = fn => async (...args) => {
    if (busy) throw Error('正在核对同步设置，请稍后再试');
    busy = true;
    try { return await fn(...args); } finally { busy = false; }
  };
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
    if (!s || /[:\x00\r\n]/.test(s) || s.split('/').some((x) => x === '..' || x === '.' || x === '')) throw new Error('路径不对：' + p);
    return s;
  }
  function localAbs(p) {
    const s = String(p || '').trim().replace(/\//g, '\\');
    if (!/^[A-Za-z]:\\/.test(s) || /[:\0\r\n]/.test(s.slice(2))) throw new Error('本机路径要写完整，例如 D:\\projects\\我的项目');
    const r = path.resolve(s);
    if (/^[A-Za-z]:\\?$/.test(r)) throw new Error('不能同步整个磁盘');
    if (/^[A-Za-z]:\\(Windows|Program Files|Program Files \(x86\)|ProgramData)(\\|$)/i.test(r)) throw new Error('不能同步系统文件夹');
    return r;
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
    checkIgnores(L);
    return L;
  }

  // ---------------------------------------------------------------- 建 / 改 / 删
  // 每次修改先原子记录整组目标。只有两端都读回一致，才把目标移到已生效的 folders。
  function persist(plan, done) {
    const s = syncCfg(), pending = { ...s.pending }, folders = { ...s.folders };
    if (!done) pending[plan.id] = plan;
    else {
      if (pending[plan.id]?.op !== plan.op) throw Error('同步设置已被其他操作更改');
      for (const { id, ...m } of plan.items) {
        if (plan.kind === 'remove') delete folders[id];
        else if (plan.kind !== 'pause' || folders[id]) folders[id] = { ...m, localDevice: plan.local, remoteDevice: plan.remote };
      }
      delete pending[plan.id];
    }
    saveConfig({ sync: { ...s, pending, folders } });
  }

  function checkPair(x) {
    if (!samePair(x, ids())) throw Error('同步连接或设备已切换，请回到原设备继续');
  }
  function checkOwner(x, m) {
    if (m.localDevice && m.localDevice !== x.local || m.remoteDevice && m.remoteDevice !== x.remote)
      throw Error('同步文件夹属于不同设备，请切回原设备');
  }
  function matchesDevices(x, f) {
    const devices = (f.devices || []).map(d => d.deviceID);
    return devices.length === 2 && devices.includes(x.local) && devices.includes(x.remote);
  }
  function checkPath(side, actual, expected) {
    if (!expected) return;
    const same = side === 'remote' ? actual.replace(/\/+$/, '') === expected : lowerWin(path.resolve(actual)) === lowerWin(expected);
    if (!same) throw Error('同一 ID 的文件夹路径不一致，未覆盖，请先核对');
  }
  function checkPending(plan) {
    checkPair(plan);
    if (syncCfg().pending?.[plan.id]?.op !== plan.op) throw Error('待恢复的同步操作已变化，请刷新后核对');
  }
  // 远端只把精确查询的 404 转成 null。本机也只认这个状态码，断线和其他错误原样上报。
  async function readFolder(x, side, id) {
    checkFolderId(id);
    checkPair(x);
    let f;
    try { f = await (side === 'local' ? lrest : rrest)('GET', '/rest/config/folders/' + id); }
    catch (e) { if (side === 'local' && e.status === 404) return null; throw e; }
    checkPair(x);
    if (f === null && side === 'remote') return null;
    if (f?.id !== id || !f.path || typeof f.paused !== 'boolean') throw Error('没有读到完整的同步文件夹设置');
    if (!matchesDevices(x, f)) throw Error('同步文件夹的配对设备不同，未修改');
    return f;
  }
  const sides = ['local', 'remote'];
  function endpoints(plan) {
    return plan.items.flatMap(item => sides.map((side, index) => {
      const { id, label } = item, dir = index ? item.remotePath : item.localPath;
      const type = TYPES[item.mode]?.[index];
      const cfg = '/rest/config/folders/' + id, rules = '/rest/db/ignores?folder=' + id;
      async function read() {
        const f = await readFolder(plan, side, id);
        if (f) checkPath(side, f.path, dir);
        return f;
      }
      async function call(method, url, body) {
        // 远端由签名处理器在写前复核。本机也不能沿用等隧道响应之前读到的路径和暂停状态。
        if (!index && method !== 'GET') {
          const current = await read();
          if (method === 'PUT' ? current : !current) throw Error('本机同步文件夹已变化，请重新核对');
          if (current && !current.paused && body?.paused !== true) throw Error('本机同步文件夹没有暂停');
          if (method === 'PUT' || method === 'POST' || body?.paused === false) await checkLocalPaths(path.join(dir, '.stignore'));
        }
        checkPending(plan);
        const result = index ? await rrest(method, url, body, dir) : await lrest(method, url, body);
        checkPending(plan);
        return result;
      }
      const patch = fields => call('PATCH', cfg, fields);
      async function rulesMatch() {
        const got = await call('GET', rules);
        return !got?.error && JSON.stringify(got?.ignore) === JSON.stringify(ignoresOf(item));
      }
      async function verify(paused, full = false) {
        const f = await read();
        if (!f || f.paused !== paused) throw Error('两端暂停状态未核实，请重试');
        if (full) {
          if (f.type !== type || f.label !== label) throw Error('同步方向或名称读回不一致');
          if (!await rulesMatch()) throw Error('同步忽略规则读回不一致，请核对后重试');
        }
        return f;
      }
      return { item, side, read, patch, verify,
        create: () => call('PUT', cfg, folderBody(id, label, dir, type, plan, side)),
        drop: () => call('DELETE', cfg),
        async configure(f, created) {
          if (f.type !== type || f.label !== label) await patch({ type, label });
          if (created || !await rulesMatch()) await call('POST', rules, { ignore: ignoresOf(item) });
        },
      };
    }));
  }

  async function apply(plan, { fresh = false, replace } = {}) {
    checkPair(plan);
    if (!['create', 'remove', 'pause', 'update', 'repair'].includes(plan.kind) || !plan.op ||
        !plan.items?.length || plan.items[0].id !== plan.id) throw Error('待恢复的同步操作无效');
    const ends = endpoints(plan);
    const remove = plan.kind === 'remove', full = !remove && plan.kind !== 'pause';
    for (const item of plan.items) {
      if (typeof item.paused !== 'boolean' || remoteAbs(item.remotePath, plan.home) !== item.remotePath || localAbs(item.localPath) !== item.localPath)
        throw Error('同步路径无效');
      if (full) {
        if (!Object.hasOwn(TYPES, item.mode)) throw Error('模式不对');
        ignoresOf(item);
      }
    }
    await checkLocalPaths(...plan.items.map(m => path.join(m.localPath, '.stignore')));
    if (fresh && plan.items.some(m => pendingFor(m.id))) throw Error('这个文件夹还有未完成的操作，请先重试');
    // 先查完整组，防止异路径的同 ID 文件夹被覆盖、暂停或删除。
    const before = await Promise.all(ends.map(e => e.read()));
    if (fresh && plan.kind === 'create' && before.some(Boolean)) throw Error('同步文件夹 ID 已被使用');
    if (!remove && plan.kind !== 'create' && before.some((f, i) => !f && (ends[i].side === 'local' || !full)))
      throw Error('同步文件夹缺失，请先核对本机和 VPS 路径');
    // 断线期间可能有人另建文件夹占用原路径。恢复时重查，不能只核对旧 ID。
    if (full) await checkOverlap(plan);
    checkPair(plan);
    if (replace) checkPending(replace);
    if (fresh || replace) persist(plan, false);
    checkPending(plan);
    try {
      // 先全部暂停，再改方向和规则，避免成品目录在排除规则生效前开始同步。
      for (const [i, end] of ends.entries()) if (before[i]?.paused === false) await end.patch({ paused: true });
      if (plan.kind === 'create') {
        await checkLocalPaths(...plan.items.map(m => m.localPath));
        for (const item of plan.items) {
          checkPending(plan);
          await fsp.mkdir(item.localPath, { recursive: true });
        }
      }
      if (!remove) for (const [i, end] of ends.entries()) if (!before[i]) await end.create();
      const paused = await Promise.all(ends.map((end, i) => remove && !before[i] ? null : end.verify(true)));
      if (remove) {
        for (let i = ends.length - 1; i >= 0; i--) if (paused[i]) await ends[i].drop();
        if ((await Promise.all(ends.map(end => end.read()))).some(Boolean)) throw Error('同步文件夹配置尚未完全移除');
      } else {
        if (full) {
          for (const [i, end] of ends.entries()) await end.configure(paused[i], !before[i]);
          await Promise.all(ends.map(end => end.verify(true, true)));
        }
        for (const end of ends) if (!end.item.paused) await end.patch({ paused: false });
        await Promise.all(ends.map(end => end.verify(end.item.paused, full)));
      }
      checkPair(plan);
      persist(plan, true);
    } catch (e) {
      if (syncCfg().pending?.[plan.id]?.op !== plan.op) throw e;
      // 即使最后一次 PATCH 的回执丢失，也尽力让能联系到的原目录停下。不可达的一端下次重连再核对。
      for (const end of ends) {
        try { if ((await end.read())?.paused === false) await end.patch({ paused: true }); }
        catch { /* 保留待办，不猜测对端状态 */ }
      }
      throw Error(e.message + '。已保留本次同步设置，重连或在同步页重试');
    }
  }
  function begin(x, kind, items) {
    return apply({ ...x, id: items[0].id, op: crypto.randomUUID(), kind, items }, { fresh: true });
  }
  const newId = () => 'vpsc-' + crypto.randomBytes(5).toString('hex').slice(0, 7);

  async function existingPaths() {
    const lf = await lrest('GET', '/rest/config/folders');
    const rf = await rrest('GET', '/rest/config/folders');
    if (!Array.isArray(lf) || !Array.isArray(rf)) throw Error('未能核对两端已有的同步路径');
    const local = await Promise.all(lf.map(async (f) => {
      const abs = path.resolve(f.path);
      const real = await fsp.realpath(abs).catch((e) => { if (e.code === 'ENOENT') return abs; throw e; });
      return { id: f.id, p: real };
    }));
    const remote = rf.map(f => ({ id: f.id, p: f.path.replace(/\/+$/, '') }));
    for (const plan of plans()) for (const item of plan.items) {
      local.push({ id: item.id, p: item.localPath });
      if (plan.remote === ids().remote) remote.push({ id: item.id, p: item.remotePath });
    }
    return { local, remote };
  }

  async function checkOverlap(plan) {
    const ex = await existingPaths();
    const main = plan.items[0];
    const family = new Set([main.parent, ...(main.children || []), ...plan.items.map(m => m.id)].filter(Boolean));
    const clash = (list, p, sep, low) => list.find(f => {
      if (family.has(f.id)) return false;
      const a = low(f.p), c = low(p);
      return inside(a, c, sep) || inside(c, a, sep);
    });
    const lc = clash(ex.local, main.localPath, '\\', lowerWin);
    if (lc) throw new Error('本机这个位置和已有的同步文件夹重叠（' + lc.p + '）');
    const rc = clash(ex.remote, main.remotePath, '/', s => s);
    if (rc) throw new Error('VPS 上这个位置和已有的同步文件夹重叠（' + rc.p + '）');
  }

  async function create(b) {
    const x = need();
    checkOwner(x, b);
    const preset = Object.hasOwn(PRESETS, b.preset) ? b.preset : 'custom';
    const mode = Object.hasOwn(TYPES, b.mode) ? b.mode : PRESETS[preset].mode;
    const label = String(b.label || '').trim().slice(0, 60);
    if (!label || /[\0\r\n]/.test(label)) throw new Error('请填写有效的名字');
    const lp = localAbs(b.localPath);
    const rp = remoteAbs(b.remotePath, x.home);
    const outputs = [...new Set((b.outputs || []).map((o) => String(o).trim()).filter(Boolean).map(cleanRel))];
    const include = [...new Set((b.include || []).map(cleanRel))];
    if (mode === 'down' && outputs.length) throw new Error('只下载的文件夹不用再分成品子文件夹');
    const localDirs = [lp, ...outputs.map((o) => within(lp, o))];
    if (localDirs.slice(1).some((p, i, list) => list.some((q, j) => i !== j && inside(lowerWin(p), lowerWin(q), path.sep))))
      throw Error('成品子文件夹不能重叠');
    const id = newId(), createdAt = Date.now();
    const kids = outputs.map((o, i) => ({
      id: id + '-' + crypto.createHash('sha1').update(o).digest('hex').slice(0, 4),
      label: label + ' · ' + o, localPath: localDirs[i + 1], remotePath: rp + '/' + o, paused: false,
      mode: 'down', preset, parent: id, include: [], exclude: [], outputs: [], createdAt,
    }));
    if (new Set(kids.map(k => k.id)).size !== kids.length) throw Error('成品子文件夹编号冲突，请更改名称');
    const main = { id, label, localPath: lp, remotePath: rp, mode, paused: false, preset, include, outputs, createdAt,
      children: kids.map(k => k.id), exclude: (b.exclude || []).map(s => String(s).trim()).filter(Boolean) };
    await begin(x, 'create', [main, ...kids]);
    log('同步：新建文件夹', label, mode, lp, '⇄', rp);
    return { id };
  }

  // 旧版只记了 VPS 路径、方向和忽略规则。首次操作从本机补齐其余字段，保留原来的暂停意图。
  async function existing(x, id) {
    const m = metaAll()[id] || {};
    checkOwner(x, m);
    const lf = await readFolder(x, 'local', id);
    if (!lf && !m.localPath) throw Error('本机缺少这个同步文件夹，无法核对原路径');
    const remotePath = m.remotePath || (await readFolder(x, 'remote', id))?.path;
    if (!remotePath) throw Error('没有记录 VPS 路径，无法安全恢复');
    return { ...m, id, localPath: m.localPath || localAbs(lf.path), remotePath,
      label: m.label || lf?.label || id, mode: m.mode || MODE_OF[lf?.type], paused: m.paused ?? lf?.paused ?? true };
  }

  async function update(id, b) {
    checkFolderId(id);
    const x = need(), pending = pendingFor(id);
    checkOwner(x, b);
    // 规则格式错误等永久失败不能靠重连解决。补正仅限原待办的主目录，不许修改配对或路径。
    if (pending || b.op !== undefined) {
      if (!pending || id !== pending.id || pending.op !== b.op) throw Error('同步操作已变化，请刷新后核对');
      if (!editable(pending) || Object.keys(b).some(k => !['id', 'op', 'localDevice', 'remoteDevice', 'mode', 'include', 'exclude'].includes(k)))
        throw Error('待办只允许修改方向和规则');
      checkPending(pending);
    }
    const m = pending ? { ...pending.items[0] } : await existing(x, id);
    const managed = Boolean(pending || metaAll()[id]);
    const onlyPause = typeof b.paused === 'boolean' && !['mode', 'include', 'exclude', 'label'].some(k => Object.hasOwn(b, k));
    if (!managed && !onlyPause) throw Error('只能暂停或继续外部创建的文件夹');
    if (b.mode !== undefined) {
      if (!Object.hasOwn(TYPES, b.mode)) throw Error('模式不对');
      if (b.mode === 'down' && m.outputs?.length) throw Error('有成品子文件夹的不能改成只下载');
      m.mode = b.mode;
    }
    if (b.label !== undefined) {
      m.label = String(b.label).trim().slice(0, 60);
      if (!m.label || /[\0\r\n]/.test(m.label)) throw Error('请填写有效的名字');
    }
    if (b.include) m.include = [...new Set(b.include.map(cleanRel))];
    if (b.exclude) m.exclude = b.exclude.map(s => String(s).trim()).filter(Boolean);
    if (typeof b.paused === 'boolean') m.paused = b.paused;
    // 暂停无需碰规则。恢复受管文件夹前，必须先确认两端仍按保存的方向和规则同步。
    if (pending) {
      await apply({ ...pending, op: crypto.randomUUID(), items: [m, ...pending.items.slice(1)] }, { replace: pending });
    } else await begin(x, onlyPause && (b.paused || !managed) ? 'pause' : 'update', [m]);
    return { ok: true };
  }

  async function group(x, id) {
    const parent = await existing(x, id);
    const kids = await Promise.all((parent.children || []).map(cid => existing(x, cid)));
    if (kids.some(item => item.parent !== id)) throw Error('成品子文件夹归属不一致，请先核对');
    return [parent, ...kids];
  }
  async function remove(id) {
    checkFolderId(id);
    const x = need();
    await begin(x, 'remove', await group(x, id));
    log('同步：删除同步文件夹', id, '（文件没动）');
    return { ok: true };
  }

  async function repair(id, op) {
    checkFolderId(id);
    const pending = pendingFor(id);
    if (op !== undefined && pending?.op !== op) throw Error('同步操作已变化，请刷新后核对');
    if (pending) await apply(pending);
    else {
      if (!metaAll()[id]) throw Error('没有保存过这个文件夹的设置，无法自动修复');
      const x = need();
      await begin(x, 'repair', await group(x, id));
    }
    return { ok: true, note: pending?.kind === 'remove' ? '两端已停止同步' : '两端设置已核对' };
  }
  async function resumePending() {
    const x = need();
    for (const plan of plans()) {
      if (!samePair(plan, x)) continue;
      try { await apply(plan); }
      catch (e) { log('同步：还有未完成的操作', plan.id, e.message); }
    }
  }

  // ---------------------------------------------------------------- 汇总（同步页每 2 秒取一次）
  let prevRate = null;
  async function summary(engine) {
    const out = { engine, presets: PRESETS, folders: [], pending: [], rate: { up: 0, down: 0 }, limits: { send: 0, recv: 0 }, remote: null };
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
    out.pending = plans().filter(p => samePair(p, ids())).map(p => {
      const { id, label, mode, include = [], exclude = [], outputs = [], localPath, remotePath } = p.items[0];
      const settings = editable(p) ? { id, label, mode, include, exclude, outputs,
        local: { path: localPath }, remote: { path: remotePath } } : undefined;
      return { id, label, op: p.op, kind: p.kind, items: p.items.map(m => m.id), settings };
    });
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
      o.pending = out.pending.some(p => p.items.includes(f.id));
      if (o.remote && o.managed) {
        const types = TYPES[o.mode] || [];
        o.mismatch = Boolean(m.remotePath && o.remote.path !== m.remotePath ||
          m.localPath && lowerWin(path.resolve(f.path)) !== lowerWin(m.localPath) ||
          f.type !== types[0] || o.remote.type !== types[1] || o.remote.paused !== f.paused ||
          o.remote.label !== f.label || m.label && f.label !== m.label || typeof m.paused === 'boolean' && f.paused !== m.paused);
      }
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
        if (e.isFile() && CONFLICT_RE.test(e.name)) list.push(r);
      }
    }
    await walk(root, '');
    conflictCache.set(root, { t: Date.now(), list });
    list.partial = partial;
    return list;
  }
  async function statOf(p) { try { const s = await fsp.lstat(p); return s.isFile() ? { size: s.size, mtime: s.mtimeMs } : null; } catch { return null; } }
  async function conflicts() {
    const x = need();
    const lf = await lrest('GET', '/rest/config/folders');
    const mine = [];
    for (const f of lf) {
      if (f.type !== 'sendreceive' || !matchesDevices(x, f) || pendingFor(f.id)) continue;
      // 单个文件夹核对不过只跳过它，别让整页冲突都列不出来。处理冲突时 dataFolder 还会再核一次。
      try {
        const m = metaAll()[f.id] || {};
        checkOwner(x, m);
        checkPath('local', f.path, m.localPath);
        await checkLocalPaths(path.resolve(f.path));
      } catch (e) { log('同步：冲突列表跳过核对不过的文件夹', f.id, e.message); continue; }
      mine.push(f);
    }
    const out = [];
    for (const f of mine) {
      checkPair(x);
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
    checkPair(x);
    return out;
  }
  async function folderRoot(id) {
    checkFolderId(id);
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
    const x = need(), root = await dataFolder(x, folder, 'local', 'conflict');
    if (!CONFLICT_RE.test(path.basename(copy))) throw new Error('这不是冲突副本');
    const cp = within(root, copy), op = within(root, path.join(path.dirname(copy), path.basename(copy).replace(CONFLICT_RE, '')));
    await checkLocalPaths(cp, op);
    checkPair(x);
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
  // 扫描、覆盖和还原会改动文件。不能仅凭旧页面上的 ID 选择目标，远端请求也要绑定核对过的路径。
  async function dataFolder(x, id, side, action) {
    checkFolderId(id);
    if (!sides.includes(side)) throw Error('请选择本机或 VPS 回收站');
    if (pendingFor(id)) throw Error('同步设置尚未完成，请先核对');
    const m = metaAll()[id] || {};
    checkOwner(x, m);
    const f = await readFolder(x, side, id);
    if (!f) throw Error('同步文件夹缺失，请先核对');
    checkPath(side, f.path, side === 'remote' ? m.remotePath : m.localPath);
    if (action === 'revert' && f.type !== 'receiveonly' || action === 'override' && f.type !== 'sendonly' ||
        action === 'conflict' && f.type !== 'sendreceive')
      throw Error('同步方向与操作不符，请刷新后核对');
    if (side === 'remote') return remoteAbs(f.path, x.home);
    const root = path.sep === '\\' ? localAbs(f.path) : path.resolve(f.path);
    await checkLocalPaths(path.join(root, '.stignore'));
    checkPair(x);
    return root;
  }
  async function versions(id, side) {
    const x = need(), root = await dataFolder(x, id, side);
    const url = '/rest/folder/versions?folder=' + id;
    const r = side === 'remote' ? await rrest('GET', url, undefined, root) : await lrest('GET', url);
    checkPair(x);
    const list = [];
    for (const [p, vs] of Object.entries(r || {})) for (const v of vs || []) list.push({ path: p, time: v.versionTime, mtime: v.modTime, size: v.size });
    list.sort((a, b) => String(b.time).localeCompare(String(a.time)));
    return { total: list.length, list: list.slice(0, 500) };
  }
  async function restore(id, side, items) {
    const x = need(), root = await dataFolder(x, id, side);
    const body = Object.create(null);
    for (const it of items || []) body[cleanRel(it.path)] = it.time;
    if (!Object.keys(body).length) throw new Error('没选要找回的文件');
    if (side !== 'remote') {
      await checkLocalPaths(...Object.keys(body).flatMap((p) => [within(root, p), within(root, '.stversions/' + p)]));
    }
    checkPair(x);
    const url = '/rest/folder/versions?folder=' + id;
    const r = side === 'remote' ? await rrest('POST', url, body, root) : await lrest('POST', url, body);
    const errs = Object.entries(r || {}).filter(([, e]) => e).map(([p, e]) => p + '：' + e);
    if (errs.length) throw new Error('有的没找回：' + errs.join('；'));
    return { ok: true, n: Object.keys(body).length };
  }

  // ---------------------------------------------------------------- 其他动作
  async function act(id, a) {
    checkFolderId(id);
    if (!['scan', 'revert-local', 'revert-remote', 'override-local', 'override-remote'].includes(a)) throw Error('不认识的操作');
    const x = need(), [action, side] = a.split('-');
    const url = '/rest/db/' + action + '?folder=' + id;
    const remote = side !== 'local' && await dataFolder(x, id, 'remote', action);
    if (side !== 'remote') {
      await dataFolder(x, id, 'local', action);
      await lrest('POST', url);
    }
    checkPair(x);
    if (remote) await rrest('POST', url, undefined, remote);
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

  return { PRESETS, summary, create: exclusive(create), update: exclusive(update), remove: exclusive(remove),
    repair: exclusive(repair), resumePending: exclusive(resumePending),
    conflicts, resolveConflict: exclusive(resolveConflict), reveal, versions, restore: exclusive(restore), act: exclusive(act), setLimits, lsLocal, lsRemote };
};
