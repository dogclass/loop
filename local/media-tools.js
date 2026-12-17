'use strict';
// 视频工具自动备好（N2 ②）：回环安装包不带 ffmpeg（约 80 MB），第一次要用时才准备。
//   1. 先找：回环自己下过的 → PATH → 常见安装位置（WinGet、scoop、choco、C:\ffmpeg）。电脑上有就直接用。
//   2. 没有就从回环的更新源（OSS，国内快）下：tools/ffmpeg-<平台>.json 清单用更新公钥验签，
//      每个文件 gzip 传输、解开后核对大小和 sha256，全部对上才改名生效；不对就删掉，不留半截。
//   不往系统 PATH、注册表写任何东西；只放在 <数据目录>/tools/ffmpeg/<版本>/。
// 清单格式（tools/publish-tool.js 生成并签名）：
//   { v: 1, tool: 'ffmpeg', platform: 'win32-x64', version, license, source,
//     files: [{ name: 'ffmpeg.exe', gz: 'ffmpeg-<版本>/ffmpeg.exe.gz', sha256, size, gzSize }, …], sig }
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { pipeline } = require('stream/promises');

const TOOL = 'ffmpeg';
const PLATFORM = `${process.platform}-${process.arch}`;
const EXE = process.platform === 'win32' ? '.exe' : '';
const NAMES = ['ffmpeg', 'ffprobe'];
const MANIFEST_MAX = 64 * 1024;
const FILE_MAX = 400 * 1024 ** 2;

const signedText = (m) => JSON.stringify(['loop-tool-1', m.tool, m.platform, m.version, m.license || '', m.source || '',
  (m.files || []).map(f => [f.name, f.gz, f.sha256, f.size, f.gzSize])]);

// 各工具清单里必须有的文件（git 是官方 MinGit 压缩包整包，见 git-tool.js）
const NEED = { ffmpeg: NAMES.map(n => n + EXE), git: ['MinGit.zip'] };
const LABEL = { ffmpeg: '视频工具', git: 'Git' };

function verifyToolManifest(m, pubkey, { tool = TOOL, platform = PLATFORM } = {}) {
  const label = LABEL[tool] || tool;
  const fileOk = (f) => f && typeof f.name === 'string' && /^[\w.-]+$/.test(f.name) && typeof f.gz === 'string' && /^[\w.\-/]+\.gz$/.test(f.gz) && !f.gz.includes('..')
    && /^[0-9a-f]{64}$/.test(f.sha256) && Number.isSafeInteger(f.size) && f.size > 0 && f.size <= FILE_MAX && Number.isSafeInteger(f.gzSize) && f.gzSize > 0 && f.gzSize <= FILE_MAX;
  if (!m || m.v !== 1 || m.tool !== tool || m.platform !== platform || typeof m.version !== 'string' || !/^[\w.-]{1,40}$/.test(m.version)
    || !Array.isArray(m.files) || !m.files.length || !m.files.every(fileOk)) throw new Error(label + '清单格式不对');
  for (const n of NEED[tool] || []) if (!m.files.some(f => f.name === n)) throw new Error(label + '清单缺 ' + n.replace(/.exe$/, ''));
  let ok = false;
  try { ok = typeof m.sig === 'string' && crypto.verify(null, Buffer.from(signedText(m)), crypto.createPublicKey(pubkey), Buffer.from(m.sig, 'base64')); } catch { ok = false; }
  if (!ok) throw new Error(label + '清单签名不对，没有下载');
  return m;
}

const pair = (dir) => ({ ffmpeg: path.join(dir, 'ffmpeg' + EXE), ffprobe: path.join(dir, 'ffprobe' + EXE) });
const hasPair = (p, exists) => exists(p.ffmpeg) && exists(p.ffprobe);

// 常见安装位置（只看，不执行）：WinGet 的 Gyan / BtbN 包、WinGet 链接、scoop、choco、手动解压到 C:\ffmpeg
function commonDirs(env) {
  if (process.platform !== 'win32') return ['/usr/bin', '/usr/local/bin', '/opt/homebrew/bin'];
  const la = env.LOCALAPPDATA || '', pf = env.ProgramFiles || 'C:\\Program Files', up = env.USERPROFILE || '';
  const dirs = [path.join(la, 'Microsoft', 'WinGet', 'Links'), path.join(up, 'scoop', 'shims'), path.join(env.ProgramData || 'C:\\ProgramData', 'chocolatey', 'bin'),
    'C:\\ffmpeg\\bin', path.join(pf, 'ffmpeg', 'bin')];
  const pkgs = path.join(la, 'Microsoft', 'WinGet', 'Packages');
  try {
    for (const p of fs.readdirSync(pkgs)) {
      if (!/ffmpeg/i.test(p)) continue;
      for (const sub of fs.readdirSync(path.join(pkgs, p))) dirs.push(path.join(pkgs, p, sub, 'bin'));
    }
  } catch { /* 没装过 WinGet 包 */ }
  return dirs;
}

const toolsDir = (dataDir) => path.join(dataDir, 'tools', TOOL);

// 回环自己下过的：tools/ffmpeg/current.json 记着用哪个版本
function ownCopy(dataDir, exists) {
  try {
    const cur = JSON.parse(fs.readFileSync(path.join(toolsDir(dataDir), 'current.json'), 'utf8'));
    if (!/^[\w.-]{1,40}$/.test(cur.version)) return null;
    const p = pair(path.join(toolsDir(dataDir), cur.version));
    return hasPair(p, exists) ? { ...p, source: 'loop', version: cur.version } : null;
  } catch { return null; }
}

// common：常见安装位置（测试里传 [] 只看给定的 PATH，免得机器上真装着 ffmpeg 时走不到下载）
function find({ dataDir, env = process.env, exists = fs.existsSync, common } = {}) {
  if (dataDir) { const own = ownCopy(dataDir, exists); if (own) return own; }
  const pathDirs = String(env.PATH || env.Path || '').split(path.delimiter).filter(Boolean);
  for (const d of pathDirs) { const p = pair(d); if (hasPair(p, exists)) return { ...p, source: 'path' }; }
  for (const d of common || commonDirs(env)) { const p = pair(d); if (hasPair(p, exists)) return { ...p, source: 'common' }; }
  return null;
}

// 下一个文件：gzip 解开边算哈希边写 .part，大小和哈希都对上才算完
async function fetchFile(fetchImpl, url, f, dst, { signal, onBytes }) {
  const r = await fetchImpl(url, { signal });
  if (!r.ok) { await r.body?.cancel?.(); throw new Error(`下载 ${f.name} 失败（HTTP ${r.status}）`); }
  const h = crypto.createHash('sha256');
  let raw = 0, got = 0;
  await pipeline(r.body, async function* (src) {
    for await (const c of src) { raw += c.length; if (raw > f.gzSize) throw new Error(`${f.name} 比清单说的大，已停止`); onBytes(c.length); yield c; }
  }, zlib.createGunzip(), async function* (src) {
    for await (const c of src) { got += c.length; if (got > f.size) throw new Error(`${f.name} 解开后比清单说的大，已停止`); h.update(c); yield c; }
  }, fs.createWriteStream(dst, { flags: 'wx', mode: 0o755 }));
  if (got !== f.size || h.digest('hex') !== f.sha256) throw new Error(`${f.name} 校验不通过（文件不完整或被篡改）`);
}

let pending = null; // 几单同时要用时只下一份

// 找不到就下。onProgress({ state: 'checking'|'downloading'|'done', got, total, text })
async function ensure({ dataDir, feed, pubkey, env = process.env, common, fetchImpl = fetch, signal, onProgress = () => {} } = {}) {
  const found = find({ dataDir, env, common });
  if (found) return found;
  if (!feed || !pubkey || !dataDir) {
    const e = new Error(process.platform === 'win32' ? '这台电脑上没有视频工具 ffmpeg，开发版不会自动下载' : '这台电脑上没有视频工具 ffmpeg');
    e.hint = process.platform === 'win32' ? '装好 ffmpeg 后点「重新检测」（例如 winget install Gyan.FFmpeg）' : '装好后重试：sudo apt install ffmpeg';
    throw e;
  }
  if (!pending) pending = download({ dataDir, feed, pubkey, fetchImpl, signal, onProgress }).finally(() => { pending = null; });
  return pending;
}

async function download({ dataDir, feed, pubkey, fetchImpl, signal, onProgress }) {
  const mUrl = new URL(`tools/${TOOL}-${PLATFORM}.json`, feed).href;
  onProgress({ state: 'checking', got: 0, total: 0, text: '第一次处理视频，正在准备视频工具' });
  let m;
  try {
    const r = await fetchImpl(mUrl + '?t=' + Date.now(), { signal: signal || AbortSignal.timeout(20000) });
    if (r.status === 404) { await r.body?.cancel?.(); throw Object.assign(new Error('回环还没提供这台电脑能用的视频工具'), { hint: '装好 ffmpeg 后点「重新检测」' }); }
    if (!r.ok) { await r.body?.cancel?.(); throw new Error(`更新源返回 HTTP ${r.status}`); }
    const text = await r.text();
    if (text.length > MANIFEST_MAX) throw new Error('视频工具清单太大');
    m = verifyToolManifest(JSON.parse(text), pubkey);
  } catch (e) {
    if (!e.hint) e.hint = '检查网络后点「重试」；或者自己装好 ffmpeg 再点「重新检测」';
    throw e;
  }
  const root = toolsDir(dataDir), part = path.join(root, `.${m.version}.part`), dst = path.join(root, m.version);
  await fsp.rm(part, { recursive: true, force: true });
  await fsp.mkdir(part, { recursive: true });
  const total = m.files.reduce((s, f) => s + f.gzSize, 0);
  let got = 0;
  const mb = (n) => Math.round(n / 1024 ** 2);
  try {
    for (const f of m.files) {
      await fetchFile(fetchImpl, new URL(f.gz, mUrl).href, f, path.join(part, f.name), {
        signal,
        onBytes: (n) => { got += n; onProgress({ state: 'downloading', got, total, text: `第一次处理视频，正在准备视频工具（${mb(got)} / ${mb(total)} MB），只需一次` }); },
      });
    }
    await fsp.rm(dst, { recursive: true, force: true });
    await fsp.rename(part, dst);
    const cur = path.join(root, 'current.json');
    await fsp.writeFile(cur + '.tmp', JSON.stringify({ version: m.version, license: m.license || '', source: m.source || '', at: new Date().toISOString() }) + '\n'); // guard:ok 先写临时文件再改名
    await fsp.rename(cur + '.tmp', cur);
  } catch (e) {
    await fsp.rm(part, { recursive: true, force: true }).catch(() => { /* 删不掉下次开头还会再删 */ });
    if (!e.hint) e.hint = signal && signal.aborted ? '' : '检查网络后点「重试」；或者自己装好 ffmpeg 再点「重新检测」';
    throw e;
  }
  onProgress({ state: 'done', got: total, total, text: '视频工具准备好了' });
  const p = pair(dst);
  return { ...p, source: 'loop', version: m.version };
}

module.exports = { find, ensure, verifyToolManifest, signedText, toolsDir, fetchFile, PLATFORM, TOOL };
