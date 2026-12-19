'use strict';
// ============================================================================
// 发行版在线更新（个人版不加载）
//
// 更新源是一个 latest.json（tools/build-product.js 打包时生成，和要下载的文件放在同一目录）：
//   { version, file, sha256, size,            ← 完整安装包（约 21 MB，含内置 Node）
//     runtime, app: { file, sha256, size },   ← 只含程序文件的「程序包」（约 150 KB）
//     notes, date, sig, issuedAt, expiresAt, sigV2 }
// sig 兼容旧客户端；新客户端还验证 sigV2。发行包内的 local/release-root.js 固定验签人。
// 验签不过、哈希不对、大小不对都不装 —— 防止更新源被人换了文件。
//
// 两种更新方式（自动选）：
//   程序包：本机 app/runtime.id 和 latest.runtime 一样（内置 Node、启动器没变）时用。
//     下载 → 校验 → 解到「安装目录\app.new」→ 本程序退出 → 小助手进程把 app 换成新的、
//     重新启动；新版本 20 秒内没起来就换回旧的再启动（app.old 留到下次启动后删）。
//   完整安装包：内置 Node 或启动器变了时用。下载 → 校验 → 本程序退出 →
//     安装包 /S /RELAUNCH 静默安装 → 装完自动重新启动。
// 两种都会先关掉程序窗口，更新完重新打开一个。
// ============================================================================
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const childProcess = require('child_process');
const { once } = require('events');
const { pipeline } = require('stream/promises');
const { privateTempDir } = require('./caller-auth.js');

const verCmp = (a, b) => {
  const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0) ? 1 : -1; }
  return 0;
};
const signedText = (m) => [m.version, m.file, m.sha256, m.size, m.runtime || '', m.app ? m.app.file : '', m.app ? m.app.sha256 : '', m.app ? m.app.size : ''].join('\n');

// 保留旧客户端使用的 sig，扩展签名单独覆盖展示字段和有效期。
// 带 edition 的清单（回环版）用 v3，把版本类别也签进去：两个版本共用一把签名钥匙，回环不会装上发行版的包；
// 反过来旧发行版按 v2 验不过回环清单，新发行版看到别的 edition 也拒。
const releaseText = (m) => JSON.stringify([m.edition ? 'vpsc-release-3' : 'vpsc-release-2', m.version, m.file, m.sha256, m.size, m.runtime,
  m.app && [m.app.file, m.app.sha256, m.app.size], m.issuedAt, m.expiresAt, m.date, m.notes, ...(m.edition ? [m.edition] : [])]);

// 程序包格式：gzip(JSON { version, files: { "local/server.js": base64, ... } })，零依赖
function packApp(dir, version) {
  const files = {};
  (function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p); else files[path.relative(dir, p).replace(/\\/g, '/')] = fs.readFileSync(p).toString('base64');
    }
  })(dir);
  return zlib.gzipSync(Buffer.from(JSON.stringify({ version, files })), { level: 9 });
}
function unpackApp(buf, dst) {
  const pkg = JSON.parse(zlib.gunzipSync(buf, { maxOutputLength: 64 << 20 }).toString('utf8'));
  const names = Object.keys(pkg.files || {});
  if (!names.length || !names.includes('local/server.js') || !names.includes('VERSION')) throw new Error('程序包内容不全');
  fs.rmSync(dst, { recursive: true, force: true });
  for (const rel of names) {
    // 只允许相对路径，不许 .. / 盘符 / 反斜杠，防止写到安装目录外面
    if (rel.startsWith('/') || rel.includes('\\') || rel.includes(':') || rel.split('/').some((s) => !s || s === '.' || s === '..')) throw new Error('程序包里有不合法的路径：' + rel);
    const f = path.join(dst, ...rel.split('/'));
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, Buffer.from(pkg.files[rel], 'base64')); // guard:ok 解包产物只写入新建的 app.new，全部解完并核对版本后才换目录，失败清理暂存
  }
  return pkg.version;
}

// 换程序文件的小助手：独立进程（-e 运行，不在 app 目录里），等主程序退出后换目录、重启、失败回滚
const SWAP = `
const [inst, port, ver, oldVer, pid, stateDir, edition = 'product', appKey = 'VPSConsole'] = process.argv.slice(1);
const fs = require('fs'), path = require('path'), { spawn, execFileSync } = require('child_process');
const A = path.join(inst, 'app'), N = path.join(inst, 'app.new'), O = path.join(inst, 'app.old'), B = path.join(inst, 'app.bad');
const log = (m) => {
  const line = new Date().toISOString() + ' ' + m + '\\r\\n';
  try { fs.appendFileSync(path.join(inst, 'update.log'), line); }
  catch (e) {
    // 小助手脱离主进程运行，标准错误默认不可见。安装目录不可写时改记到本机状态目录。
    try { fs.appendFileSync(path.join(stateDir, 'update.log'), '安装目录日志写入失败：' + e.message + ' ' + line, { mode: 0o600 }); }
    catch (err) { console.error('更新日志写入失败：' + err.message, line); process.exitCode = 1; }
  }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// 换回旧版时留标记：检查更新不再把这个（及更低的）版本当新版本推，免得一直装同一个坏包（local/update.js failedMark）
const markFailed = (why) => { try { fs.writeFileSync(path.join(inst, 'update-failed.json'), JSON.stringify({ version: ver, from: oldVer, at: Date.now(), why })); } catch { /* 写不进去只是少了提示，不影响换回旧版 */ } }; // guard:ok 一次性提示标记，写坏了 failedMark 当没有
const alive = (p) => { try { process.kill(p, 0); return true; } catch { return false; } };
const mv = async (a, b) => { for (let i = 0; ; i++) { try { fs.renameSync(a, b); return; } catch (e) { if (i >= 40) throw e; await sleep(250); } } };
const UK = 'HKCU\\\\Software\\\\Microsoft\\\\Windows\\\\CurrentVersion\\\\Uninstall\\\\' + appKey;
// 只有安装版（卸载信息里的安装目录就是这里）才改版本号；免安装版不往注册表写东西
const regVer = (v) => {
  let q;
  try { q = execFileSync('reg', ['query', UK, '/v', 'InstallLocation'], { windowsHide: true, encoding: 'utf8' }); }
  catch (e) { log('查询安装目录失败（免安装版可忽略）：' + e.message); return; }
  if (!q.toLowerCase().includes(inst.toLowerCase())) return;
  try { execFileSync('reg', ['add', UK, '/v', 'DisplayVersion', '/d', v, '/f'], { windowsHide: true, stdio: 'ignore' }); }
  catch (e) { log('注册表版本号未能更新为 ' + v + '：' + e.message); }
};
const launch = () => spawn(path.join(inst, 'vps-console.exe'), [], { detached: true, stdio: 'ignore' }).unref(); // 启动器自带 --open：重新开窗口 // guard:ok 图形程序：重新打开启动器窗口
const hello = async () => { try { const auth = require(path.join(A, 'local', 'caller-auth.js')); return (await auth.existingInstance(port, edition, auth.readToken(stateDir))).version; } catch { return null; } };
(async () => {
  for (let i = 0; i < 80 && alive(+pid); i++) await sleep(250);
  await sleep(300);
  try {
    fs.rmSync(O, { recursive: true, force: true });
    await mv(A, O);
    await mv(N, A);
  } catch (e) {
    log('换文件失败 ' + e.message);
    markFailed('swap');
    try { if (!fs.existsSync(A)) await mv(O, A); }
    catch (restore) { log('恢复旧版失败，请检查 app.old：' + restore.message); process.exitCode = 1; } // 照样启动：外壳会弹出缺文件的报错，好过悄无声息
    launch(); return;
  }
  regVer(ver);
  log('已换成 ' + ver + '，启动');
  launch();
  for (let i = 0; i < 40; i++) { await sleep(500); if (await hello() === ver) { log('新版本已运行 ' + ver); return; } }
  log('新版本 20 秒没起来，换回 ' + oldVer);
  try { fs.rmSync(B, { recursive: true, force: true }); await mv(A, B); await mv(O, A); regVer(oldVer); markFailed('start'); } catch (e) { log('回滚失败 ' + e.message); }
  launch();
})();
`;

// 发布工具和客户端共用签名、版别与有效期检查，不读写本机的版本记录。
const MANIFEST_MAX = 1024 * 1024;
function verifyManifest(m, { pubkey, edition, now = Date.now() }) {
  const valid = (x, pattern) => typeof x.file === 'string' && pattern.test(x.file) &&
    !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])\./i.test(x.file) &&
    typeof x.sha256 === 'string' && /^[0-9a-f]{64}$/.test(x.sha256) && Number.isSafeInteger(x.size) && x.size > 0;
  if (!m || typeof m.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(m.version) || !valid(m, /^[\w.-]+\.exe$/)) throw new Error('更新信息格式不对');
  if (m.app && (!valid(m.app, /^[\w.-]+\.pkg$/) || typeof m.runtime !== 'string' || !/^[0-9a-f]{16}$/.test(m.runtime))) throw new Error('更新信息格式不对（程序包）');
  let ok = false;
  try { ok = typeof m.sig === 'string' && crypto.verify(null, Buffer.from(signedText(m)), crypto.createPublicKey(pubkey), Buffer.from(m.sig, 'base64')); } catch { ok = false; }
  if (!ok) throw new Error('更新信息签名不对，已忽略（可能被篡改）');
  if (!m.sigV2 || typeof m.sigV2 !== 'string') throw new Error('更新源提供旧格式清单，请发布带时间签名的新清单');
  const signature = Buffer.from(m.sigV2, 'base64');
  if (signature.toString('base64') !== m.sigV2 || !crypto.verify(null, Buffer.from(releaseText(m)), pubkey, signature)) throw new Error('更新清单时间或说明签名不对');
  if ((m.edition || 'product') !== edition) throw new Error('这份更新清单不是给这个版本的，已拒绝');
  if (!Number.isSafeInteger(m.issuedAt) || !Number.isSafeInteger(m.expiresAt) || m.issuedAt <= 0 ||
      m.issuedAt > now || m.expiresAt <= m.issuedAt || now >= m.expiresAt) throw new Error('更新清单尚未生效或已过期，请核对本机时间');
  return m;
}

module.exports = function update(ctx) {
  const { ED, log, json, shutdown, getPort, closeWindow = () => {} } = ctx;
  const { feed, pubkey } = ED.UPDATE || {};
  // 回环版和发行版各走各的更新源；清单里的 edition 必须对得上（发行版清单没有这个字段）
  const edition = ED.loop ? 'loop' : 'product';
  const tokenDir = ctx.tokenDir || ED.STATE_DIR; // 换完文件后小助手用它确认新版本起来了（回环版放在 control 目录）
  const appKey = ED.loop ? '回环' : 'VPSConsole'; // 卸载信息的注册表键名，和 installer.nsi 的 APPDIR 一致
  const INST = path.dirname(ED.ROOT);
  const LAUNCHER = path.join(INST, 'vps-console.exe');
  let localRuntime = '';
  try { localRuntime = fs.readFileSync(path.join(ED.ROOT, 'runtime.id'), 'utf8').trim(); } catch { /* 开发目录没有 */ }
  // 只有装好的程序（安装目录\app 加启动器）才能换程序文件；开发目录绝不能被换掉
  const canSwap = path.basename(ED.ROOT) === 'app' && fs.existsSync(LAUNCHER) && /^[0-9a-f]{16}$/.test(localRuntime);
  const st = { enabled: Boolean(feed && pubkey), current: ED.APP_VERSION, checking: false, checkedAt: 0, latest: null, available: false, error: '', dl: { state: 'idle', got: 0, total: 0, err: '' } };

  const record = path.join(ED.STATE_DIR, 'update-highest.json');
  function verify(m) {
    verifyManifest(m, { pubkey, edition });
    if (!Number.isSafeInteger(ED.UPDATE.issuedAt) || m.issuedAt < ED.UPDATE.issuedAt || verCmp(m.version, ED.APP_VERSION) < 0) {
      throw new Error('更新清单早于已安装版本，已拒绝');
    }
    let seen;
    try {
      seen = JSON.parse(fs.readFileSync(record, 'utf8'));
      if (!Number.isSafeInteger(seen?.issuedAt) || !/^\d+\.\d+\.\d+$/.test(seen.version) || !seen.sigV2) throw new Error('已记录的更新版本损坏');
    } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (seen && (m.issuedAt < seen.issuedAt || verCmp(m.version, seen.version) < 0 || (m.issuedAt === seen.issuedAt && m.sigV2 !== seen.sigV2))) {
      throw new Error('更新清单早于已验证版本或发布时刻重复，已拒绝');
    }
    if (m.sigV2 !== seen?.sigV2) { try { fs.mkdirSync(path.dirname(record), { recursive: true }); } catch { /* 下面写不进去会报错 */ } }
    if (m.sigV2 !== seen?.sigV2 && !require('../remote/jsonfile.js').writeJson(record, { version: m.version, issuedAt: m.issuedAt, sigV2: m.sigV2 })) {
      throw new Error('无法记录已验证的更新版本，已拒绝');
    }
    return m;
  }

  // 上次换程序文件没起来、已换回旧版的标记（SWAP markFailed）。装上了不低于它的版本（比如手动装完整安装包）就作废
  const FAILED = path.join(INST, 'update-failed.json');
  function failedMark() {
    if (!canSwap) return null;
    try {
      const f = JSON.parse(fs.readFileSync(FAILED, 'utf8'));
      if (!/^\d+\.\d+\.\d+$/.test(f.version || '')) return null;
      if (verCmp(ED.APP_VERSION, f.version) >= 0) { try { fs.rmSync(FAILED, { force: true }); } catch { /* 下次再删 */ } return null; }
      return { version: f.version, at: Number(f.at) || 0 };
    } catch { return null; }
  }

  let validUntil = 0;
  async function check() {
    if (!st.enabled || st.checking || ['downloading', 'verifying', 'launching'].includes(st.dl.state)) return st;
    st.checking = true;
    try {
      const r = await fetch(feed + (feed.includes('?') ? '&' : '?') + 't=' + Date.now(), { signal: AbortSignal.timeout(15000), headers: { 'user-agent': `vps-console${ED.loop ? '-loop' : ''}/${ED.APP_VERSION}` } });
      if (!r.ok) { await r.body?.cancel(); throw new Error('更新源返回 HTTP ' + r.status); }
      const m = verify(await require('../remote/jsonfile.js').readResponseJson(r, MANIFEST_MAX));
      validUntil = m.expiresAt;
      const mode = m.app && canSwap && m.runtime === localRuntime ? 'app' : 'full';
      st.latest = {
        version: m.version, notes: String(m.notes || ''), date: m.date || '', mode,
        dl: mode === 'app' ? { file: m.app.file, sha256: m.app.sha256, size: m.app.size } : { file: m.file, sha256: m.sha256, size: m.size },
        size: mode === 'app' ? m.app.size : m.size,
      };
      st.failed = failedMark();
      st.available = ED.APP_VERSION !== 'dev' && verCmp(m.version, ED.APP_VERSION) > 0 && !(st.failed && verCmp(m.version, st.failed.version) <= 0);
      st.error = '';
    } catch (e) {
      st.latest = null; st.available = false; validUntil = 0;
      st.error = e.name === 'TimeoutError' ? '连不上更新源（超时）' : e.message;
    } finally { st.checking = false; st.checkedAt = Date.now(); }
    if (st.available) log('更新：有新版本', st.latest.version, st.latest.mode === 'app' ? '（只换程序文件）' : '（完整安装包）');
    return st;
  }

  // 下载到 dst，边下边算哈希；大小、哈希都对才改成正式文件名
  async function download(d, dst) {
    const r = await fetch(new URL(d.file, feed).href, { signal: AbortSignal.timeout(15 * 60e3) });
    if (!r.ok) throw new Error('下载失败 HTTP ' + r.status);
    const h = crypto.createHash('sha256');
    await pipeline(r.body, async function* (source) {
      for await (const chunk of source) {
        h.update(chunk); st.dl.got += chunk.length;
        if (st.dl.got > d.size) throw new Error('下载的文件比说好的大，已停止');
        yield chunk;
      }
    }, fs.createWriteStream(dst + '.part', { flags: 'wx', mode: 0o600 }));
    st.dl.state = 'verifying';
    if (st.dl.got !== d.size) throw new Error(`大小不对（${st.dl.got} / ${d.size}）`);
    if (h.digest('hex') !== d.sha256) throw new Error('校验不通过（文件不完整或被篡改），没有安装');
    fs.renameSync(dst + '.part', dst);
  }

  const downloads = path.join(ED.STATE_DIR, 'vpsc-update');
  async function launch(file, args, cwd, waitExit) {
    const child = childProcess.spawn(file, args, { cwd, detached: true, stdio: 'ignore', windowsHide: true });
    if (waitExit) {
      const [code] = await once(child, 'exit');
      if (code !== 0) throw Error('启动安装包失败，退出码 ' + code);
    } else {
      await once(child, 'spawn');
      child.unref();
    }
  }
  async function install(expectedVersion) {
    if (expectedVersion && expectedVersion !== st.latest?.version) throw new Error('新版本已经变了，请重新查看更新说明');
    if (st.checking) throw new Error('正在检查更新，请稍候');
    if (st.available && Date.now() >= validUntil) throw new Error('更新清单已过期，请重新检查');
    if (!st.available || !st.latest) throw new Error('没有可用的新版本');
    if (['downloading', 'verifying', 'launching'].includes(st.dl.state)) throw new Error('正在更新');
    const m = st.latest;
    fs.mkdirSync(downloads, { recursive: true, mode: 0o700 });
    const dir = privateTempDir(path.join(downloads, edition + '-'));
    Object.assign(st.dl, { state: 'downloading', got: 0, total: m.dl.size, err: '' });
    (async () => {
      const dst = path.join(dir, m.mode === 'app' ? `vpsc-app-${m.version}.pkg` : `vpsc-setup-${m.version}.exe`);
      let unpacking = false;
      try {
        await download(m.dl, dst);
        if (Date.now() >= validUntil) throw new Error('更新清单已过期，请重新检查');
        if (m.mode === 'app') {
          unpacking = true;
          const nv = unpackApp(fs.readFileSync(dst), path.join(INST, 'app.new'));
          if (nv !== m.version) throw new Error(`程序包版本不对（${nv}）`);
          st.dl.state = 'launching';
          log('更新：程序包校验通过，退出后换成', m.version);
          await launch(process.execPath, ['-e', SWAP, INST, String(getPort()), m.version, ED.APP_VERSION, String(process.pid), tokenDir, edition, appKey], INST, false);
        } else {
          st.dl.state = 'launching';
          log('更新：校验通过，启动安装包', dst);
          // 经 cmd start 启动，安装包不算本程序的子进程（安装包会结束 vpsc-node.exe 整个进程树）
          // 只把固定格式的相对文件名交给 cmd，用户目录里的特殊字符不参与命令解释。
          await launch('cmd.exe', ['/d', '/c', 'start', '""', '.\\' + path.basename(dst), '/S', '/RELAUNCH'], dir, true);
        }
        // 先关窗口再退出：窗口程序在安装目录里，开着会挡住安装包；装好 / 换好后会重新开窗口
        setTimeout(() => { closeWindow(); shutdown(); }, 800);
      } catch (e) {
        if (unpacking) try { fs.rmSync(path.join(INST, 'app.new'), { recursive: true, force: true }); } catch { /* 无 */ }
        Object.assign(st.dl, { state: 'error', err: e.message });
        log('更新：失败', e.message);
      } finally {
        if (m.mode === 'app' || st.dl.state === 'error') {
          try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 下次启动再清 */ }
        }
      }
    })();
  }

  // 清掉上次更新留下的文件（刚装完时安装包还被占用，删不掉就下次再删）；app.bad 留着查原因
  setTimeout(() => {
    if (['downloading', 'verifying', 'launching'].includes(st.dl.state)) return;
    try {
      for (const e of fs.readdirSync(downloads, { withFileTypes: true })) {
        if (!e.isDirectory() || !e.name.startsWith(edition + '-') || !/^(product|loop)-[a-zA-Z0-9]{6,32}$/.test(e.name)) continue;
        const dir = path.join(downloads, e.name);
        if (Date.now() - fs.lstatSync(dir).mtimeMs > 86400e3) fs.rmSync(dir, { recursive: true, force: true });
      }
    } catch { /* 没有或占用 */ }
    if (canSwap) for (const d of ['app.old', 'app.new']) { try { fs.rmSync(path.join(INST, d), { recursive: true, force: true }); } catch { /* 无 */ } }
  }, 60e3).unref();

  if (st.enabled) {
    setTimeout(check, 30e3).unref();
    setInterval(check, 12 * 3600e3).unref();
  }

  const state = () => ({ enabled: st.enabled, current: st.current, available: st.available, latest: st.latest, checkedAt: st.checkedAt, checking: st.checking, error: st.error, dl: st.dl, failed: st.failed || null });
  return {
    state,
    handle: async (p, req, res) => {
      if (!p.startsWith('/api/update/')) return false;
      try {
        if (p === '/api/update/state' && req.method === 'GET') { json(res, 200, state()); return true; }
        if (p === '/api/update/check' && req.method === 'POST') { await check(); json(res, 200, state()); return true; }
        if (p === '/api/update/install' && req.method === 'POST') { await install(req.headers?.['x-update-version']); json(res, 200, state()); return true; }
      } catch (e) { json(res, 400, { error: e.message }); return true; }
      return false;
    },
  };
};
module.exports.verifyManifest = verifyManifest;
module.exports.MANIFEST_MAX = MANIFEST_MAX;
module.exports.verCmp = verCmp;
module.exports.releaseText = releaseText;
module.exports.signedText = signedText;
module.exports.packApp = packApp;
module.exports.unpackApp = unpackApp;
module.exports.SWAP = SWAP;
