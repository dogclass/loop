'use strict';
// 从此处分叉（UX-C ①）的底层：主控本机和节点共用（在 node-code.js 的 shared 清单里，随节点程序分发）。
// 1. Claude：把会话文件复制一份、截到第 k 轮为止（含这一轮），换新的会话号；先核对界面上的提问和文件里的对得上，对不上就不截（调用方走「带对话记录开新对话」）。
// 2. 工作副本：Code 会话分叉时从那一轮结束的快照检出独立副本（git worktree），做完「带回原目录」。
// 验收：docs/acceptance/loop-ux-c1.md
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const codeView = require('./code-view');
const { writeText } = require('./jsonfile.js');

const fault = (status, message, extra) => Object.assign(new Error(message), { status }, extra || {});
const SID_RE = /^[\w-]{1,128}$/;
const FORK_ID_RE = /^cs[\w-]{8,80}$/;

// ---- Claude 会话文件 ----
const claudeDir = (home, slot) => path.join(home, slot && slot !== 'default' ? '.claude-' + slot : '.claude');
const mangle = (cwd) => String(cwd || '').replace(/[^a-zA-Z0-9]/g, '-');
// 和 flow-chat sessionLog / code-session claudeSessionLog 同一套找法：先按目录名，找不到时只认唯一的同 sid 文件
function findClaudeLog({ home, slot, cwd, sid }) {
  if (!SID_RE.test(sid || '')) return '';
  const projects = path.join(claudeDir(home, slot), 'projects'), name = sid + '.jsonl';
  const lookup = (dir) => {
    const file = path.join(projects, dir, name);
    return fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() ? file : '';
  };
  try { const direct = lookup(mangle(cwd)); if (direct) return direct; } catch (e) { if (e.code !== 'ENAMETOOLONG') throw e; }
  if (!fs.existsSync(projects)) return '';
  const matches = fs.readdirSync(projects, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => lookup(e.name)).filter(Boolean);
  return matches.length === 1 ? matches[0] : '';
}
// 一行是不是「你真正发的一句」：用户行、不是旁支 / 元信息 / 压缩摘要、不是工具结果、不是中断提示
function promptText(row) {
  if (!row || row.type !== 'user' || row.isSidechain || row.isMeta || row.isCompactSummary || row.isVisibleInTranscriptOnly) return null;
  const c = row.message?.content;
  if (typeof c === 'string') return /^\[Request interrupted/.test(c) ? null : c;
  if (!Array.isArray(c) || c.some((b) => b?.type === 'tool_result')) return null;
  const t = c.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n');
  return t && !/^\[Request interrupted/.test(t) ? t : null;
}
const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
// 界面上这个会话号下的提问（按顺序）和文件里的提问逐条对：每条界面文字的开头 120 字要出现在对应那条里
// （发出去的可能在前面多带了接续上下文 / 本单情况，所以是「包含」）
function aligned(prompts, texts) {
  if (!texts.length || prompts.length < texts.length) return false;
  return texts.every((t, i) => { const a = norm(t).slice(0, 120); return Boolean(a) && norm(prompts[i]).includes(a); });
}
// texts：这个会话号下界面上的全部提问（按顺序）；keep：留前几轮（1 起，含）
// 成功 { ok: true, sid, file, rows }；对不上 { ok: false, reason }（不写任何文件）
async function forkClaudeLog({ home, slot, cwd, sid, texts, keep, newCwd, newSid }) {
  const file = findClaudeLog({ home, slot, cwd, sid });
  if (!file) return { ok: false, reason: '找不到这个会话的记录文件' };
  const k = Number(keep);
  if (!Number.isInteger(k) || k < 1 || !Array.isArray(texts) || k > texts.length) return { ok: false, reason: '分叉位置不对' };
  const lines = (await fsp.readFile(file, 'utf8')).split('\n');
  const rows = [], prompts = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    let row; try { row = JSON.parse(line); } catch { continue; } // 坏行不带过去
    if ([row.sessionId, row.session_id].some((x) => x && x !== sid)) continue;
    const p = promptText(row);
    if (p !== null) prompts.push({ i: rows.length, text: p });
    rows.push(row);
  }
  if (!aligned(prompts.map((p) => p.text), texts)) return { ok: false, reason: '会话记录和界面上的对不上（中途压缩过、终端里另聊过或记录被改过）' };
  const cut = prompts[k] ? prompts[k].i : rows.length;
  const id = newSid || crypto.randomUUID();
  const toCwd = newCwd || cwd;
  const out = rows.slice(0, cut).map((r) => {
    const x = { ...r };
    if (x.sessionId === sid) x.sessionId = id;
    if (x.session_id === sid) x.session_id = id;
    if (newCwd && x.cwd === cwd) x.cwd = newCwd;
    return JSON.stringify(x);
  });
  const dir = path.join(claudeDir(home, slot), 'projects', mangle(toCwd));
  await fsp.mkdir(dir, { recursive: true });
  const dest = path.join(dir, id + '.jsonl');
  if (fs.existsSync(dest)) return { ok: false, reason: '新会话号撞了，再试一次' };
  if (!writeText(dest, out.join('\n') + '\n')) return { ok: false, reason: '会话文件写不进去' };
  return { ok: true, sid: id, file: dest, rows: out.length };
}

// ---- 工作副本（git worktree） ----
// dest 由调用方定（本机 CONF_DIR/flow/code-forks/<id>，节点 <节点数据目录>/code-forks/<id>）
// env：原目录用的 Git 环境。外置存底（snap-store.gitOpts，带 GIT_DIR / GIT_WORK_TREE）也照收：
// worktree 登记在存底仓库里，副本目录照旧带 .git 文件指回存底，副本自己用 Git 时不带这两个变量。
const STORE_VARS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE'];
const hasStore = (env) => Boolean(env && (env.GIT_DIR || env.GIT_WORK_TREE));
// 副本一侧的环境：去掉外置存底的变量（不然会去读原目录）
function copyEnv(env) {
  if (!hasStore(env)) return env;
  const out = { ...env };
  for (const k of STORE_VARS) delete out[k];
  return out;
}
async function addWorktree({ cwd, commit, dest, bin = 'git', env }) {
  if (!/^[0-9a-f]{40}$/.test(commit || '')) throw fault(409, '那一轮没有完整快照，开不了独立副本');
  const ctx = await codeView.resolveGitRoot(cwd, { bin, env });
  if (!ctx.isGit) throw fault(400, '不是 git 仓库，开不了独立副本');
  if (fs.existsSync(dest)) throw fault(409, '副本目录已存在');
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  const git = codeView.makeGit(ctx.gitTop, { bin, env, timeout: 120000 });
  // 外置存底的配置里可能开着 fsmonitor：检出副本时别给副本目录拉起守护进程（会占住目录删不掉）
  await git(['-c', 'core.fsmonitor=false', 'worktree', 'add', '--detach', dest, commit]);
  return { root: dest, cwd: ctx.prefix ? path.join(dest, ...ctx.prefix.split('/')) : dest };
}
async function removeWorktree({ cwd, dest, bin = 'git', env }) {
  if (hasStore(env) && fs.existsSync(path.join(dest, '.git'))) {
    // 外置存底的副本：AI 在副本里跑 git 可能按存底配置拉起了 fsmonitor 守护进程，先停掉再删
    await codeView.makeGit(dest, { bin, env: copyEnv(env), timeout: 15000 })(['fsmonitor--daemon', 'stop'], undefined, { okCodes: [0, 1, 128, 129] }).catch(() => {});
  }
  const ctx = await codeView.resolveGitRoot(cwd, { bin, env });
  if (ctx.isGit) {
    const git = codeView.makeGit(ctx.gitTop, { bin, env, timeout: 60000 });
    await git(['worktree', 'remove', '--force', dest]).catch(() => { /* 副本可能已被手动删掉 */ });
    await git(['worktree', 'prune']).catch(() => {});
  }
  await fsp.rm(dest, { recursive: true, force: true });
  return { ok: true };
}
// 副本从分叉点到现在的改动（含没提交、没跟踪的），打成补丁
async function forkPatch({ forkCwd, baseCommit, bin = 'git', env: env0 }) {
  const env = copyEnv(env0);
  const ctx = await codeView.resolveGitRoot(forkCwd, { bin, env });
  if (!ctx.isGit) throw fault(400, '副本不是 git 仓库');
  const { tree } = await codeView.snapshotTree(forkCwd, { bin, env });
  const git = codeView.makeGit(ctx.gitTop, { bin, env, timeout: 60000 });
  const patch = await git(['diff', '--binary', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color', baseCommit, tree]);
  const stat = (await git(['diff', '--numstat', '--no-renames', '-z', baseCommit, tree])).toString('utf8').split('\0').filter(Boolean)
    .map((l) => { const [a, d, ...p] = l.split('\t'); return { path: p.join('\t'), add: a === '-' ? 0 : Number(a), del: d === '-' ? 0 : Number(d), bin: a === '-' }; });
  return { patch, files: stat };
}
// 带回原目录：先整体检查能不能打上，有一个文件打不上就一个都不写，列出打不上的文件
async function bringBack({ forkCwd, baseCommit, cwd, bin = 'git', env, dryRun = false }) {
  const { patch, files } = await forkPatch({ forkCwd, baseCommit, bin, env });
  if (!patch.length) return { ok: true, files: [], empty: true };
  const ctx = await codeView.resolveGitRoot(cwd, { bin, env });
  if (!ctx.isGit) throw fault(400, '原目录不是 git 仓库');
  const git = codeView.makeGit(ctx.gitTop, { bin, env, timeout: 60000 });
  try { await git(['apply', '--check', '--binary', '--whitespace=nowarn', '-'], patch); }
  catch (e) {
    // 只认补丁里真有的文件名（git 的提示行里还有 patch failed / does not apply 这类字样）
    const msg = String(e.message), known = new Set(files.map((f) => f.path));
    const bad = [...new Set(msg.split(/\r?\n/).flatMap((l) => (l.startsWith('error: ') ? l.slice(7).split(': ') : [])).map((p) => p.replace(/:\d+$/, '').trim()).filter((p) => known.has(p)))].slice(0, 50);
    return { ok: false, conflict: true, files, conflicts: bad.length ? bad : files.map((f) => f.path).slice(0, 50), error: msg.slice(0, 600) };
  }
  if (dryRun) return { ok: true, files, dryRun: true };
  await git(['apply', '--binary', '--whitespace=nowarn', '-'], patch);
  return { ok: true, files };
}
// ---- 快照引用复制：分叉出的新会话沿用前 k 轮的快照，好接着按轮撤销 ----
async function copyRefs({ cwd, from, to, turns = [], bin = 'git', env }) {
  const ctx = await codeView.resolveGitRoot(cwd, { bin, env });
  if (!ctx.isGit) return 0;
  const git = codeView.makeGit(ctx.gitTop, { bin, env });
  const pre = codeView.CODE_REF_PREFIX;
  const keep = new Set(['base', ...turns.flatMap((n) => ['t' + n + '-start', 't' + n + '-end'])]);
  const out = (await git(['for-each-ref', '--format=%(refname) %(objectname)', pre + from + '/'])).toString('utf8').trim();
  let n = 0;
  for (const line of out ? out.split('\n') : []) {
    const [ref, sha] = line.split(' ');
    const tag = ref.slice((pre + from + '/').length);
    if (!keep.has(tag) || !/^[0-9a-f]{40}$/.test(sha || '')) continue;
    await git(['update-ref', '--no-deref', pre + to + '/' + tag, sha]);
    n++;
  }
  return n;
}

// ---- 终端互切：读 Claude 会话文件从 offset 起的新内容（节点终端「聊完了，补回来」用） ----
// 规则和 code-session importTerminal 一致：跳过旁支 / 元信息 / 子代理；只收这个会话号的；工具调用记名字
async function readClaudeTail({ file, sid, offset = 0, max = 400 }) {
  const size = (await fsp.stat(file)).size;
  let start = Number(offset) >= 0 && Number(offset) <= size ? Number(offset) : 0;
  const rows = [];
  if (size === start) return { rows, offset: start, size };
  const buf = Buffer.alloc(Math.min(size - start, 32 << 20));
  const fh = await fsp.open(file, 'r');
  try { await fh.read(buf, 0, buf.length, start); } finally { await fh.close(); }
  let off = 0, end;
  while ((end = buf.indexOf(10, off)) !== -1 && rows.length < max) {
    const line = buf.subarray(off, end).toString('utf8');
    off = end + 1;
    try {
      const row = JSON.parse(line);
      if (!row || row.isSidechain || row.isMeta || row.parent_tool_use_id) continue;
      if ([row.sessionId, row.session_id].some((x) => x && x !== sid)) continue;
      const user = row.type === 'user';
      if (!user && row.type !== 'assistant') continue;
      const content = row.message?.content;
      for (const b of Array.isArray(content) ? content : [{ type: 'text', text: content }]) {
        if (b?.type === 'text' && typeof b.text === 'string' && b.text.trim()) rows.push({ role: user ? 'user' : 'assistant', text: b.text.trim().slice(0, 20000) });
        else if (!user && b?.type === 'tool_use') rows.push({ role: 'tool', text: String(b.name || '').slice(0, 120), tool: String(b.name || '').slice(0, 120) });
      }
    } catch { /* 单行损坏跳过 */ }
  }
  return { rows, offset: start + off, size };
}

const forkDir = (base, id) => { if (!FORK_ID_RE.test(id || '')) throw fault(400, '副本编号无效'); return path.join(base, 'code-forks', id); };

module.exports = { claudeDir, mangle, findClaudeLog, promptText, aligned, forkClaudeLog, addWorktree, removeWorktree, forkPatch, bringBack, copyRefs, readClaudeTail, forkDir, FORK_ID_RE };
