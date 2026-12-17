'use strict';
// 回环自带 Git（N2 ⑦ 干净账号走查：电脑上没装 Git 时，视频模板、存底、「恢复原样」全都做不了）。思路同 media-tools.js：
//   1. 先找：系统 PATH 上的 git（node-config.gitBinary 先看）→ 回环自己下过的 <数据目录>/tools/git/<版本>/cmd/git.exe。
//   2. 没有就从回环的更新源（OSS）下官方 MinGit 压缩包：tools/git-<平台>.json 清单用更新公钥验签，
//      包 gzip 传输、解开后核对大小和 sha256（和官方发布页的哈希一致），再用 Windows 自带的 tar.exe 解开，
//      试跑一次 git --version 才改名生效；任何一步不对就删掉，不留半截。
//   只放在数据目录里，只给回环自己用：不改系统 PATH、注册表，也不影响用户自己以后装 Git。
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { execFile } = require('child_process');
const mediaTools = require('./media-tools.js');

const TOOL = 'git';
const ZIP = 'MinGit.zip';
const MANIFEST_MAX = 64 * 1024;
const toolsDir = (dataDir) => path.join(dataDir, 'tools', TOOL);
const gitExe = (dir) => path.join(dir, 'cmd', 'git.exe');

// 回环自己下过的：tools/git/current.json 记着用哪个版本
function find({ dataDir, exists = fs.existsSync } = {}) {
  if (!dataDir || process.platform !== 'win32') return null;
  try {
    const cur = JSON.parse(fs.readFileSync(path.join(toolsDir(dataDir), 'current.json'), 'utf8'));
    if (!/^[\w.-]{1,40}$/.test(cur.version)) return null;
    const git = gitExe(path.join(toolsDir(dataDir), cur.version));
    return exists(git) ? { git, version: cur.version } : null;
  } catch { return null; }
}

const run = (file, args, opts = {}) => new Promise((resolve, reject) => {
  execFile(file, args, { windowsHide: true, timeout: 120000, ...opts }, (e, stdout, stderr) => e ? reject(Object.assign(e, { stderr: String(stderr || '') })) : resolve(String(stdout || '')));
});
const systemTar = () => path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');

let pending = null; // 开机自检和派单同时要用时只下一份
const readyHooks = new Set(); // 下好后通知节点重新自检（开机那次和派单时那次都算）
function onReady(fn) { readyHooks.add(fn); return () => readyHooks.delete(fn); }

// 找不到就下。onProgress({ state: 'checking'|'downloading'|'unpacking'|'done', got, total, text })
async function ensure({ dataDir, feed, pubkey, fetchImpl = fetch, signal, onProgress = () => {}, exec = run, tar = systemTar() } = {}) {
  const found = find({ dataDir });
  if (found) return found;
  if (process.platform !== 'win32' || !feed || !pubkey || !dataDir) throw Object.assign(new Error('这台电脑上没有 Git'), { hint: '装好 Git（git-scm.com）后重开回环' });
  if (!pending) pending = download({ dataDir, feed, pubkey, fetchImpl, signal, onProgress, exec, tar }).finally(() => { pending = null; });
  return pending;
}

async function download({ dataDir, feed, pubkey, fetchImpl, signal, onProgress, exec, tar }) {
  const mUrl = new URL(`tools/${TOOL}-${mediaTools.PLATFORM}.json`, feed).href;
  onProgress({ state: 'checking', got: 0, total: 0, text: '第一次使用，正在准备 Git' });
  let m;
  try {
    const r = await fetchImpl(mUrl + '?t=' + Date.now(), { signal: signal || AbortSignal.timeout(20000) });
    if (r.status === 404) { await r.body?.cancel?.(); throw new Error('回环还没提供这台电脑能用的 Git'); }
    if (!r.ok) { await r.body?.cancel?.(); throw new Error(`更新源返回 HTTP ${r.status}`); }
    const text = await r.text();
    if (text.length > MANIFEST_MAX) throw new Error('Git 清单太大');
    m = mediaTools.verifyToolManifest(JSON.parse(text), pubkey, { tool: TOOL });
  } catch (e) {
    if (!e.hint) e.hint = '检查网络后再试；或者自己到 git-scm.com 装好 Git 再重开回环';
    throw e;
  }
  const zip = m.files.find(f => f.name === ZIP);
  const root = toolsDir(dataDir), part = path.join(root, `.${m.version}.part`), dst = path.join(root, m.version);
  await fsp.rm(part, { recursive: true, force: true });
  await fsp.mkdir(path.join(part, 'tree'), { recursive: true });
  const mb = (n) => Math.round(n / 1024 ** 2);
  let got = 0;
  try {
    await mediaTools.fetchFile(fetchImpl, new URL(zip.gz, mUrl).href, zip, path.join(part, ZIP), {
      signal,
      onBytes: (n) => { got += n; onProgress({ state: 'downloading', got, total: zip.gzSize, text: `第一次使用，正在准备 Git（${mb(got)} / ${mb(zip.gzSize)} MB），只需一次` }); },
    });
    onProgress({ state: 'unpacking', got, total: zip.gzSize, text: '第一次使用，正在解开 Git' });
    // Windows 10 1803 起自带 bsdtar，认 zip；不用 PowerShell 的 Expand-Archive（精简系统上可能没有这个模块）
    await exec(tar, ['-xf', path.join(part, ZIP), '-C', path.join(part, 'tree')], { signal, windowsHide: true });
    await fsp.rm(path.join(part, ZIP), { force: true });
    const out = await exec(gitExe(path.join(part, 'tree')), ['--version'], { signal, timeout: 20000, windowsHide: true });
    if (!/^git version /.test(out)) throw new Error('解开的 Git 跑不起来');
    await fsp.rm(dst, { recursive: true, force: true });
    await fsp.rename(path.join(part, 'tree'), dst);
    await fsp.rm(part, { recursive: true, force: true });
    const cur = path.join(root, 'current.json');
    await fsp.writeFile(cur + '.tmp', JSON.stringify({ version: m.version, license: m.license || '', source: m.source || '', at: new Date().toISOString() }) + '\n'); // guard:ok 先写临时文件再改名
    await fsp.rename(cur + '.tmp', cur);
  } catch (e) {
    await fsp.rm(part, { recursive: true, force: true }).catch(() => { /* 删不掉下次开头还会再删 */ });
    if (!e.hint) e.hint = signal && signal.aborted ? '' : '检查网络后再试；或者自己到 git-scm.com 装好 Git 再重开回环';
    throw e;
  }
  onProgress({ state: 'done', got: zip.gzSize, total: zip.gzSize, text: 'Git 准备好了' });
  for (const fn of readyHooks) { try { fn(); } catch { /* 通知失败不影响这次用 */ } }
  return { git: gitExe(dst), version: m.version };
}

// 派单前用：系统或回环自己有 Git 就直接过；都没有时（只在装好的回环版）等下载完。下不成照旧由调用方报「需要装 Git」。
async function ready({ dataDir, log = () => {}, signal, has = () => { try { require('./node-config.js').gitBinary(); return true; } catch { return false; } } } = {}) {
  if (has()) return true;
  const { feed, pubkey } = require('./node-recipe.js').releaseSource();
  if (!feed || !pubkey) return false;
  let said = '';
  try {
    await ensure({ dataDir, feed, pubkey, signal, onProgress: (p) => { if (p.state !== said) { said = p.state; log(p.text); } } });
  } catch (e) { log('准备 Git 没成功：' + e.message); return false; }
  return has();
}

module.exports = { find, ensure, ready, onReady, toolsDir, TOOL, ZIP };
