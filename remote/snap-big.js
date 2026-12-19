'use strict';
// 大文件兜底（存底不卡对话 J3 / J4，docs/acceptance/loop-snapshot-async.md）。
//   音视频、压缩包、超过 50 MB 的文件不进 Git。每轮开跑前给它们在存底旁边建硬链接（同盘、瞬间、不占空间），清单记路径 / 大小 / 修改时间 / 文件 ID：
//     - 删掉、挪走、「写新文件再改名覆盖」：原来的内容还在硬链接里，能恢复；
//     - 就地改写（程序直接往原文件里写）：硬链接跟着变，挡不住，轮后比对出来报「不能恢复」并列出文件。
//   写闸门能看到路径的改动（Claude 的 Edit/Write、Codex / 反重力的改文件批准）：
//     - 大文件先完整复制一份再放行（J3），这样就地改写也能恢复；
//     - 首次存底还没完成时，要改的那一个文件先复制一份就放行（J4，按文件记原样）；恢复时先用整体存底，再用这些单文件备份。
// 目录（dir）：外置存底 <存底>/big/，文件夹里的旧混合存底 .git/loop-big/。里面：
//   manifest.json            { v, linked, why?, files: { 相对路径: { ino, size, mtimeMs, link } } }  最近一次看到的样子
//   links/<文件 ID>           硬链接
//   turns/<会话>/<第几轮>.json  这一轮开跑前的样子（同 manifest.files）
//   files/<会话>/<第几轮>/      单文件备份：index.json { files: { 相对路径: { file, size, mtimeMs, ino, big } | { absent: true } } } + *.bin
// 零依赖。
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { writeJson, readJson } = require('./jsonfile.js');

const SID_RE = /^[\w-]{1,80}$/;
const INO_RE = /^[1-9]\d{0,30}$/;

/** 大文件兜底目录：外置存底放在存底目录旁边的 big/，文件夹里的 .git 放 .git/loop-big */
function dirFor(gitDir, ext) {
  return ext ? path.join(path.dirname(gitDir), 'big') : path.join(gitDir, 'loop-big');
}

const posix = (rel) => String(rel).split(path.sep).join('/');
function absOf(root, rel) {
  const r = String(rel || '');
  if (!r || path.isAbsolute(r) || r.split(/[\\/]/).some((x) => x === '..' || x === '')) throw Error('路径无效：' + r);
  return path.join(root, ...r.split('/'));
}
function sidOf(session) {
  const s = String(session || '');
  if (!SID_RE.test(s)) throw Error('会话编号无效');
  return s;
}
function turnOf(turn) {
  const n = Number(turn);
  if (!Number.isInteger(n) || n < 0) throw Error('轮次无效');
  return String(n);
}

// 文件 ID（NTFS 文件索引 / inode）、大小、修改时间。不是普通文件返回 null
function pick(st) {
  if (!st || !st.isFile()) return null;
  return { ino: String(st.ino), size: Number(st.size), mtimeMs: Number(st.mtimeMs) };
}
async function idOf(abs) {
  try { return pick(await fsp.lstat(abs, { bigint: true })); } catch { return null; }
}
function idOfSync(abs) {
  try { return pick(fs.lstatSync(abs, { bigint: true })); } catch { return null; }
}
const same = (a, b) => Boolean(a && b && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs);

const manifestFile = (dir) => path.join(dir, 'manifest.json');
const linkPath = (dir, ino) => path.join(dir, 'links', ino);
const turnFile = (dir, sid, n) => path.join(dir, 'turns', sid, n + '.json');
const backupDir = (dir, sid, n) => path.join(dir, 'files', sid, n);
function readManifest(dir) {
  const m = readJson(manifestFile(dir), null);
  return m && m.v === 1 && m.files && typeof m.files === 'object' ? m : { v: 1, files: {} };
}
function save(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (!writeJson(file, value)) throw Error('写不进大文件清单：' + file);
}

function whyNoLink(e) {
  if (e?.code === 'EXDEV') return '存底和文件夹不在同一块盘，原片没建硬链接（删掉或替换了恢复不了）';
  return `这块盘建不了硬链接（${e?.code || e?.message || '未知原因'}），原片删掉或替换了恢复不了`;
}

const breathe = () => new Promise((resolve) => setImmediate(resolve));

/**
 * 给大文件建硬链接并记下清单；带 session / turn 时同时记下这一轮开跑前的样子，返回这一轮的看守（release 时比对）。
 * @param {{dir:string, root:string, files:string[], session?:string, turn?:number, link?:Function, alive?:(sid:string)=>boolean}} o
 *   link 测试注入（模拟不同盘）；alive(sid) 为假的会话，它的记录和只有它还在用的旧硬链接一起清掉
 * @returns {Promise<{files:string[], linked:boolean, why?:string, release:()=>string[], report:object|null}>}
 */
async function watch({ dir, root, files = [], session, turn, link = fsp.link, alive } = {}) {
  const sid = session === undefined ? '' : sidOf(session);
  const n = sid ? turnOf(turn) : '';
  await fsp.mkdir(path.join(dir, 'links'), { recursive: true });
  const man = readManifest(dir);
  let linked = true, why = '';
  const rec = {};
  const list = [...new Set(files.map(posix))];
  for (let i = 0; i < list.length; i++) {
    if (i % 200 === 199) await breathe();
    const rel = list[i];
    let abs; try { abs = absOf(root, rel); } catch { continue; }
    const st = await idOf(abs);
    if (!st) continue;
    let ln = '';
    if (linked && INO_RE.test(st.ino)) {
      const lp = linkPath(dir, st.ino);
      const have = await idOf(lp);
      if (have && have.ino === st.ino) ln = st.ino;
      else {
        if (have) await fsp.rm(lp, { force: true }); // 同一个编号被别的文件用了（旧文件早删了）
        try { await link(abs, lp); ln = st.ino; } catch (e) { linked = false; why = whyNoLink(e); }
      }
    } else if (linked) { linked = false; why = '这块盘读不到文件编号，原片没建硬链接'; }
    rec[rel] = { ...st, link: ln };
  }
  man.files = rec;
  man.linked = linked;
  if (linked) delete man.why; else man.why = why;
  man.at = Date.now();
  save(manifestFile(dir), man);
  if (sid) save(turnFile(dir, sid, n), { v: 1, at: Date.now(), files: rec });
  await gc(dir, { alive }).catch(() => { /* 清不掉下次再清 */ });
  const guard = {
    files: list.filter((rel) => rec[rel]),
    linked,
    ...(!linked && { why }),
    report: null,
    // 轮后比对：返回和开跑前不一样的原片（同旧版 protect().release() 的返回）；详情在 report
    release() {
      if (!guard.report) guard.report = sid ? compare({ dir, root, session: sid, turn: n, rec }) : { changed: [], restorable: [], lost: [] };
      return guard.report.changed;
    },
  };
  return guard;
}

// 这一轮的单文件备份清单
function readBackups(dir, sid, n) {
  const idx = readJson(path.join(backupDir(dir, sid, n), 'index.json'), null);
  return idx && idx.files && typeof idx.files === 'object' ? idx : { v: 1, files: {} };
}

/**
 * 比对这一轮开跑前记下的大文件：没变的不报；有单文件备份或硬链接完好的算「能恢复」，就地改写的算「不能恢复」。
 * @returns {{changed:string[], restorable:string[], lost:string[]}}
 */
function compare({ dir, root, session, turn, rec }) {
  const sid = sidOf(session), n = turnOf(turn);
  const files = rec || readJson(turnFile(dir, sid, n), null)?.files || {};
  const backups = readBackups(dir, sid, n).files;
  const out = { changed: [], restorable: [], lost: [] };
  for (const [rel, r] of Object.entries(files)) {
    let abs; try { abs = absOf(root, rel); } catch { continue; }
    const cur = idOfSync(abs);
    if (same(cur, r)) continue;
    out.changed.push(rel);
    if (backups[rel] && !backups[rel].absent) out.restorable.push(rel);
    else if (cur && cur.ino === r.ino) out.lost.push(rel); // 同一个文件被就地改写：硬链接跟着变了
    else if (r.link && same(idOfSync(linkPath(dir, r.link)), r)) out.restorable.push(rel);
    else out.lost.push(rel);
  }
  return out;
}

// 同一轮的备份串行写清单（并行的工具调用同时备份）
const chains = new Map();
function serial(key, job) {
  const prev = chains.get(key) || Promise.resolve();
  const next = prev.then(job, job);
  const tail = next.then(() => {}, () => {});
  chains.set(key, tail);
  tail.then(() => { if (chains.get(key) === tail) chains.delete(key); });
  return next;
}

/**
 * 按文件记原样：把要改的这一个文件完整复制一份（不存在就记「原来没有」）。同一轮同一个文件只记第一次。
 * @param {{dir:string, root:string, rel:string, session:string, turn:number, big?:boolean, copy?:Function}} o
 * @returns {Promise<{ok:true, already?:boolean, absent?:boolean, bytes?:number}>}
 */
async function backupFile({ dir, root, rel, session, turn, big = false, copy = fsp.copyFile }) {
  const sid = sidOf(session), n = turnOf(turn), r = posix(rel);
  const abs = absOf(root, r);
  const bdir = backupDir(dir, sid, n);
  return serial(bdir, async () => {
    const idx = readBackups(dir, sid, n);
    if (idx.files[r]) return { ok: true, already: true };
    await fsp.mkdir(bdir, { recursive: true });
    let st = null;
    try { st = await fsp.lstat(abs, { bigint: true }); } catch { /* 原来没有 */ }
    if (st && !st.isFile()) throw Error('不是普通文件：' + r);
    if (!st) idx.files[r] = { absent: true, at: Date.now() };
    else {
      const name = crypto.randomUUID().replace(/-/g, '').slice(0, 16) + '.bin';
      const to = path.join(bdir, name);
      try { await copy(abs, to, fs.constants.COPYFILE_FICLONE); } catch (e) { await fsp.rm(to, { force: true }).catch(() => {}); throw e; }
      idx.files[r] = { file: name, ...pick(st), ...(big && { big: true }), at: Date.now() };
    }
    save(path.join(bdir, 'index.json'), idx);
    return { ok: true, ...(idx.files[r].absent ? { absent: true } : { bytes: idx.files[r].size }) };
  });
}

// 先写到旁边的临时文件再改名过去：写到一半失败不留半截文件
async function putBack(src, abs) {
  await fsp.mkdir(path.dirname(abs), { recursive: true });
  const tmp = abs + '.loop-restore-' + crypto.randomUUID().slice(0, 8);
  try {
    await fsp.copyFile(src, tmp);
    await fsp.rm(abs, { force: true });
    await fsp.rename(tmp, abs);
  } finally { await fsp.rm(tmp, { force: true }).catch(() => {}); }
}

/**
 * 恢复这一轮的单文件备份和大文件（整体存底恢复之后调用）。
 * @param {{dir:string, root:string, session:string, turn:number, only?:string, keep?:Set<string>}} o
 *   only：只恢复这一个文件（按文件撤销）；keep：后面几轮又改过的，不动（列进 skipped）
 * @returns {Promise<{restored:string[], lost:string[], skipped:string[]}>}
 */
async function restore({ dir, root, session, turn, only = '', keep = new Set() }) {
  const sid = sidOf(session), n = turnOf(turn);
  const want = (rel) => !only || rel === posix(only);
  const out = { restored: [], lost: [], skipped: [] };
  const done = new Set();
  const bdir = backupDir(dir, sid, n);
  for (const [rel, b] of Object.entries(readBackups(dir, sid, n).files)) {
    if (!want(rel)) continue;
    done.add(rel);
    if (keep.has(rel)) { out.skipped.push(rel); continue; }
    let abs; try { abs = absOf(root, rel); } catch { continue; }
    if (b.absent) {
      const st = await fsp.lstat(abs).catch(() => null);
      if (st?.isFile() || st?.isSymbolicLink()) { await fsp.rm(abs, { force: true }); out.restored.push(rel); }
      continue;
    }
    const src = path.join(bdir, String(b.file || ''));
    if (!/^[0-9a-f]{16}\.bin$/.test(String(b.file)) || !fs.existsSync(src)) { out.lost.push(rel); continue; }
    if (same(await idOf(abs), b)) continue; // 还是原样（这一轮没真改）
    await putBack(src, abs);
    out.restored.push(rel);
  }
  const rec = readJson(turnFile(dir, sid, n), null)?.files || {};
  for (const [rel, r] of Object.entries(rec)) {
    if (!want(rel) || done.has(rel)) continue;
    let abs; try { abs = absOf(root, rel); } catch { continue; }
    const cur = await idOf(abs);
    if (same(cur, r)) continue;
    if (keep.has(rel)) { out.skipped.push(rel); continue; }
    const lp = r.link ? linkPath(dir, r.link) : '';
    if (!cur || cur.ino !== r.ino) {
      if (lp && same(await idOf(lp), r)) {
        await fsp.mkdir(path.dirname(abs), { recursive: true });
        const tmp = abs + '.loop-restore-' + crypto.randomUUID().slice(0, 8);
        try {
          await fsp.link(lp, tmp); // 硬链接回原位：瞬间，内容就是原来那份
          await fsp.rm(abs, { force: true });
          await fsp.rename(tmp, abs);
        } finally { await fsp.rm(tmp, { force: true }).catch(() => {}); }
        out.restored.push(rel);
        continue;
      }
    }
    out.lost.push(rel); // 就地改写了，或硬链接没建成
  }
  return out;
}

/** 这一轮有没有可用的兜底（单文件备份或大文件记录） */
function hasTurn({ dir, session, turn }) {
  try {
    const sid = sidOf(session), n = turnOf(turn);
    return fs.existsSync(turnFile(dir, sid, n)) || fs.existsSync(path.join(backupDir(dir, sid, n), 'index.json'));
  } catch { return false; }
}

/**
 * 清理：alive(sid) 为假的会话记录和备份删掉；没人再用的旧硬链接删掉（原文件被换掉、旧版本只剩已删会话在用）。
 */
async function gc(dir, { alive } = {}) {
  const used = new Set();
  for (const r of Object.values(readManifest(dir).files)) if (r?.link) used.add(r.link);
  const turnsDir = path.join(dir, 'turns');
  let sids = [];
  try { sids = await fsp.readdir(turnsDir); } catch { /* 还没有 */ }
  for (const sid of sids) {
    if (!SID_RE.test(sid)) continue;
    if (alive && !alive(sid)) { await dropSession({ dir, session: sid }); continue; }
    let names = [];
    try { names = await fsp.readdir(path.join(turnsDir, sid)); } catch { continue; }
    for (const name of names) {
      for (const r of Object.values(readJson(path.join(turnsDir, sid, name), null)?.files || {})) if (r?.link) used.add(r.link);
    }
  }
  let links = [];
  try { links = await fsp.readdir(path.join(dir, 'links')); } catch { return 0; }
  let removed = 0;
  for (const name of links) {
    if (used.has(name)) continue;
    await fsp.rm(path.join(dir, 'links', name), { force: true }).then(() => { removed++; }, () => {});
  }
  return removed;
}

/** 会话删了：它的记录和单文件备份一起删（硬链接留给 gc 按有没有人用来删） */
async function dropSession({ dir, session }) {
  const sid = sidOf(session);
  await fsp.rm(path.join(dir, 'turns', sid), { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  await fsp.rm(path.join(dir, 'files', sid), { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
}

module.exports = { dirFor, watch, compare, backupFile, restore, hasTurn, gc, dropSession, readManifest, idOf };
