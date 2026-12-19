'use strict';
// 工作流里的 Codex 跑在每单自己的家目录里（11-28 沙箱隔离起：job-xxxx/executor-home，看板单在 board-sessions/<scope>/executor-home），
// 它的会话记录（sessions/**/rollout-*.jsonl）写在那里，单结束随临时目录一起删掉 → 「Codex 用量统计」只读 ~/.codex*，从此一直是 0。
// 这里补三件事：
//   mark()    开跑前在这个家目录里记下用的是哪个账号（统计按账号分）
//   archive() 删目录前把会话记录挪进 ~/.config/vpsc/flow/usage-archive/codex/<账号>/（只挪 rollout 文件，不碰登录凭据）
//   roots()   统计时要读的目录：归档 + 还在跑的单 + 看板会话目录
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { writeText } = require('./jsonfile.js');
const { openNoFollow } = require('./platform/index.js');

const MARK = '.vpsc-acct';
const MARK_BYTES = 64; // 账号至多 40 个 ASCII 字符，留出换行余量
const SLOT_RE = /^[A-Za-z0-9_-]{1,40}$/;
const ROLLOUT_RE = /^rollout-.*\.jsonl$/;
const KEEP_MS = 35 * 864e5; // 统计最多看 30 天，多留几天余量

const archiveRoot = (CONF_DIR) => path.join(CONF_DIR, 'flow', 'usage-archive', 'codex');
const slotOf = (s) => (SLOT_RE.test(String(s || '').trim()) ? String(s).trim() : 'default');

function mark(execHome, slot) {
  writeText(path.join(execHome, MARK), slotOf(slot)); // 记不下只是统计归到 default
}
function readMark(execHome) {
  const file = path.join(execHome, MARK);
  try {
    if (!fs.lstatSync(file).isFile()) return 'default';
    // Linux 同时用非阻塞方式打开，防止检查后被换成 FIFO。即便文件又被追加，也只读固定长度。
    const fd = openNoFollow(file, fs.constants.O_RDONLY);
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile() || !st.size || st.size > MARK_BYTES) return 'default';
      const buf = Buffer.alloc(MARK_BYTES + 1);
      if (fs.readSync(fd, buf, 0, buf.length, 0) !== st.size) return 'default';
      return slotOf(buf.toString('utf8', 0, st.size));
    } finally { fs.closeSync(fd); }
  } catch { return 'default'; }
}

// lstat 只检查末端，从沙箱能写的第一层开始逐级核对（也拒绝 Windows 目录联接）。
function plainDirs(dir, ...parts) {
  try {
    if (!fs.lstatSync(dir).isDirectory()) return false;
    for (const part of parts) {
      dir = path.join(dir, part);
      if (!fs.lstatSync(dir).isDirectory()) return false;
    }
    return true;
  } catch { return false; }
}
const hasSessions = home => plainDirs(home, '.codex', 'sessions');
const plainParent = (home, file) => plainDirs(home, ...path.relative(home, path.dirname(file)).split(path.sep));

async function rollouts(dir, out = [], depth = 0) {
  if (!plainDirs(dir)) return out;
  let es; try { es = await fsp.readdir(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of es) {
    const p = path.join(dir, e.name);
    if (e.isDirectory() && depth < 6) await rollouts(p, out, depth + 1);
    else if (e.isFile() && ROLLOUT_RE.test(e.name)) out.push(p);
  }
  return out;
}

// 只挪普通文件（lstat 判，沙箱里写出来的软链接不跟）；同名已在归档里就跳过（重复清理）。失败不抛：统计丢一单不该挡住删目录。
async function archive(execHome, CONF_DIR) {
  if (!hasSessions(execHome)) return 0;
  const files = await rollouts(path.join(execHome, '.codex', 'sessions'));
  if (!files.length) return 0;
  const dest = path.join(archiveRoot(CONF_DIR), readMark(execHome));
  let n = 0;
  try { await fsp.mkdir(dest, { recursive: true, mode: 0o700 }); } catch { return 0; }
  for (const f of files) {
    try {
      if (!plainParent(execHome, f)) continue;
      const st = await fsp.lstat(f);
      if (!st.isFile()) continue;
      const to = path.join(dest, path.basename(f));
      if (fs.existsSync(to)) continue;
      try { await fsp.rename(f, to); } catch { await fsp.copyFile(f, to, fs.constants.COPYFILE_EXCL); }
      n++;
    } catch { /* 下一份 */ }
  }
  return n;
}

// 同步版：给同步清理路径用（看板会话目录过期删除）
function archiveSync(execHome, CONF_DIR) {
  if (!hasSessions(execHome)) return 0;
  const files = [];
  const walk = (dir, depth) => {
    if (!plainDirs(dir)) return;
    let es; try { es = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of es) {
      const p = path.join(dir, e.name);
      if (e.isDirectory() && depth < 6) walk(p, depth + 1);
      else if (e.isFile() && ROLLOUT_RE.test(e.name)) files.push(p);
    }
  };
  walk(path.join(execHome, '.codex', 'sessions'), 0);
  if (!files.length) return 0;
  const dest = path.join(archiveRoot(CONF_DIR), readMark(execHome));
  let n = 0;
  try { fs.mkdirSync(dest, { recursive: true, mode: 0o700 }); } catch { return 0; }
  for (const f of files) {
    try {
      if (!plainParent(execHome, f) || !fs.lstatSync(f).isFile()) continue;
      const to = path.join(dest, path.basename(f));
      if (fs.existsSync(to)) continue;
      try { fs.renameSync(f, to); } catch { fs.copyFileSync(f, to, fs.constants.COPYFILE_EXCL); }
      n++;
    } catch { /* 下一份 */ }
  }
  return n;
}

async function prune(CONF_DIR, now = Date.now()) {
  const root = archiveRoot(CONF_DIR);
  if (!plainDirs(root)) return 0;
  let slots; try { slots = await fsp.readdir(root); } catch { return 0; }
  let n = 0;
  for (const s of slots) {
    if (!plainDirs(root, s)) continue;
    let names; try { names = await fsp.readdir(path.join(root, s)); } catch { continue; }
    for (const name of names) {
      const f = path.join(root, s, name);
      try {
        const st = await fsp.lstat(f);
        if (st.isFile() && now - st.mtimeMs > KEEP_MS) { await fsp.rm(f, { force: true }); n++; }
      } catch { /* 下次 */ }
    }
  }
  return n;
}

// [{ dir, slot }]：dir 下面找 rollout 文件（递归）
async function roots(HOME, CONF_DIR) {
  const out = [];
  const root = archiveRoot(CONF_DIR);
  try {
    if (plainDirs(root)) for (const s of await fsp.readdir(root)) {
      if (SLOT_RE.test(s) && plainDirs(root, s)) out.push({ dir: path.join(root, s), slot: s });
    }
  } catch { /* 还没有归档 */ }
  const homes = async (base, sub) => {
    let names; try { names = await fsp.readdir(base); } catch { return; }
    for (const name of names) {
      const h = path.join(base, name, sub);
      if (plainDirs(base, name) && hasSessions(h)) out.push({ dir: path.join(h, '.codex', 'sessions'), slot: readMark(h) });
    }
  };
  await homes(path.join(HOME, '.cache', 'vpsc-flow'), 'executor-home');
  await homes(path.join(CONF_DIR, 'flow', 'board-sessions'), 'executor-home');
  return out;
}

module.exports = { mark, archive, archiveSync, prune, roots, archiveRoot, MARK };
