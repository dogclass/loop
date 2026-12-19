'use strict';
// ============================================================================
// 单跳路线（F3 Q 单 · 第三版）：主控把单目录、要求明确、改动小的小活放进独立副本（git worktree）里做；
// 执行者全程不碰原目录；做完后控制面按顺序检查（停止 / 没跑完 / 清单 / 红线 / 改动量 / 副本内验收），
// 全过时逐文件核对原目录仍与起点一致后原子带回并删副本，不合适时原目录不动、直接改派成正常写单。
// 全程只操作独立副本和逐文件带回，绝不调用任何按轮/全量撤销接口。
// ============================================================================
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const redlines = require('./redlines.js');
const codeView = require('./code-view.js');
const codeFork = require('./code-fork.js');
const { mergeFileRisks } = require('./flow-allow.js');
const { fileList } = require('./flow-view.js');
const actions = require('./actions.js');
const { logLines } = require('./jsonfile.js');
const platform = require('./platform/index.js');
const { redactStyle } = require('./flow-private-output.js');

// 和任务单风险项同一组阈值（见 remote/flow.js assess()：改动超过 20 个文件或 400 行）
const MAX_FILES = 20;
const MAX_LINES = 400;
const VERIFY_MS = 10 * 60e3; // 验收命令最长 10 分钟（同 remote/flow.js VERIFY_MS）
const WAIT_DEFAULT_SECS = 300;
const WAIT_MIN_SECS = 0;
const WAIT_MAX_SECS = 1500;
const MAX_REPLY_CHARS = 4000;
const MAX_WAIT_FILES = 50;
const MAX_CONFLICT_FILES = 10;
const SOLO_TITLE_PREFIX = '单跳：';
const UNREADABLE = '读不到这个单跳会话';
const SHA_RE = /^[0-9a-f]{40,64}$/i;
const TERMINAL_STATES = new Set(['done', 'escalated', 'stuck', 'stopped']);
const REASON_CODES = Object.freeze([
  'failed', 'files', 'redline', 'size', 'verify', 'conflict', 'dispatch', 'busy', 'restart',
]);

const DIR_CHANGED_REASON = '原目录变了，改动留在副本里，没有带回';
const DIR_CHANGED_DISPATCH_REASON = '原目录变了，改动留在副本里，没有改派';
const FIXED_TARGET_CHANGED_REASON = '原目录或项目登记已变更，已停止使用改派单';
const USER_TAKEOVER_REASON = '你在这个会话里接着聊了，改动留在副本里，做完可以点『带回原目录』';
const BRINGING_DELETE_MSG = '正在把改动带回原目录，几秒后再删';
const DISPATCHING_DELETE_MSG = '正在改派，几秒后再删';
const BRINGING_SEND_MSG = '正在把改动带回原目录，几秒后再试';
const DISPATCHING_SEND_MSG = '正在改派，几秒后再试';
const SOLO_BRING_BACK_BUSY_MSG = '单跳还没结束，结束后再点『带回原目录』';

// 与 schedule kind=code 一致的执行者和权限档（不许比 kind=code 更松）
const SOLO_EXECS = ['claude', 'codex', 'agy'];
const SOLO_PERMS = ['auto', 'auto-edit', 'ask', 'plan'];

const SOLO_TOOL = {
  name: 'solo',
  description: '让一个执行者在独立副本里一口气把小活做完（开一个带独立副本的 Code 会话做一轮，做完后控制面自动检查红线、改动量和验收；通过就带回原目录，不合适就保留原目录不动并自动改派成正常任务单）。'
    + '在独立副本里做，副本里没有被 .gitignore 忽略的文件（比如 node_modules），要先装依赖才能跑的项目别用。'
    + 'action=open 开跑并立即返回会话号，action=wait 等结果（seconds 0–1500，默认 300，0 表示只看一眼）。'
    + '什么时候不要用：跨目录、要并行、要另一个模型把关、改动估计超过 20 个文件或 400 行、目录不是 git 仓库。',
  inputSchema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['open', 'wait'], description: 'open 开跑，wait 等结果' },
      executor: { type: 'string', enum: SOLO_EXECS, description: 'open 必填：Code 会话执行者（claude / codex / agy）' },
      prompt: { type: 'string', description: 'open 必填：完整要求（≤ 20000 字）' },
      cwd: { type: 'string', description: 'open 时目标目录，也可填 project + subdir' },
      project: { type: 'string', description: '可选，本机节点上已登记的项目编号' },
      subdir: { type: 'string', description: '可选，项目内相对子目录' },
      title: { type: 'string', description: '可选，简短标题（自动加「单跳：」前缀）' },
      model: { type: 'string', description: '可选，指定模型' },
      effort: { type: 'string', description: '可选，推理力度' },
      perm_mode: { type: 'string', enum: SOLO_PERMS, description: '副本里的权限档，默认 auto' },
      verify: { type: 'string', maxLength: 500, description: '可选，做完后要过的验收命令（留空不跑验收）' },
      id: { type: 'string', description: 'wait 必填：单跳会话号' },
      seconds: { type: 'integer', minimum: WAIT_MIN_SECS, maximum: WAIT_MAX_SECS, description: 'wait 最多等多少秒（0–1500，默认 300；0 表示只看一眼）' },
    },
    required: ['action'],
  },
};

const SOLO_INSTRUCTIONS = '\n【单跳路线（solo 工具）】'
  + '\n只在一个 git 目录里、要求明确、改动小（不超过 20 个文件 / 400 行）且不需要并行或另找模型把关的小活，可以直接用 solo（action=open 开跑，action=wait 等结果）一口气做完；跨目录、要并行、要另一个模型把关、改动较大或不是 git 仓库的仍用 dispatch。'
  + '\nsolo 在独立副本里做，做完后控制面会自动检查红线、改动量和验收；通过就带回原目录，不合适不会动原目录并自动改派成正常任务单，wait 返回「已改派成任务单 xxx，接着用 wait 等它」后直接用 wait 工具接着等那张任务单。';

const fault = (status, message, extra) => Object.assign(new Error(message), { status, ...extra });

// 给人和主控看的错误原因：程序自己写给人看的提示原样显示；系统异常（带 EBUSY 这类错误码、syscall 或路径）
// 只显示类别和错误码，原文（可能带私有路径）只进日志
function safeErrText(err, fallback = '未知错误') {
  if (!err) return fallback;
  const sysCode = typeof err.code === 'string' && /^E[A-Z0-9]+$/.test(err.code) ? err.code : '';
  if (sysCode || err.syscall || err.path || err.dest) return sysCode ? `${fallback}（${sysCode}）` : fallback;
  const msg = typeof err.message === 'string' ? err.message.trim() : '';
  if (!msg || /[\\/][^\s]*[\\/]/.test(msg)) return fallback;
  return msg.slice(0, 200);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function realNative(p) {
  try {
    return fs.realpathSync.native ? fs.realpathSync.native(p) : fs.realpathSync(p);
  } catch {
    return path.resolve(String(p || ''));
  }
}

// 真实目录规范化标识：展开链接与相对路径，去末尾分隔符，Windows 下统一小写
function normDirKey(p, platformName = process.platform) {
  if (typeof p !== 'string' || !p.trim()) return '';
  let real;
  try {
    real = platform.canonical(p);
  } catch {
    real = realNative(p);
  }
  const resolved = platformName === 'win32'
    ? path.win32.resolve(real.replace(/\//g, '\\'))
    : path.resolve(real);
  const root = platformName === 'win32' ? path.win32.parse(resolved).root : path.parse(resolved).root;
  const trimmed = resolved.length > root.length ? resolved.replace(/[\\/]+$/, '') : resolved;
  return platformName === 'win32' ? trimmed.toLowerCase() : trimmed;
}

// 同步核对目录的 Git 仓库身份（真实路径、仓库根、git-common-dir、相对前缀），任何一项查不到即视为不是有效仓库
function inspectGitSync(dir, { gitBin = 'git', env, platformName = process.platform } = {}) {
  if (typeof dir !== 'string' || !dir.trim()) {
    return { isGit: false, realRoot: '', gitTop: '', gitCommonDir: '', prefix: '' };
  }
  let realRoot;
  try {
    realRoot = realNative(dir);
    if (!fs.statSync(realRoot).isDirectory()) {
      return { isGit: false, realRoot: '', gitTop: '', gitCommonDir: '', prefix: '' };
    }
  } catch {
    return { isGit: false, realRoot: '', gitTop: '', gitCommonDir: '', prefix: '' };
  }
  const runGit = (args) => execFileSync(gitBin, ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], {
    cwd: realRoot,
    encoding: 'utf8',
    timeout: 5000,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    ...(env && { env }),
  }).trim();
  let topRaw;
  try { topRaw = runGit(['rev-parse', '--show-toplevel']); } catch { return { isGit: false, realRoot, gitTop: '', gitCommonDir: '', prefix: '' }; }
  if (!topRaw) return { isGit: false, realRoot, gitTop: '', gitCommonDir: '', prefix: '' };
  let gitTop;
  try { gitTop = realNative(path.resolve(topRaw)); } catch { return { isGit: false, realRoot, gitTop: '', gitCommonDir: '', prefix: '' }; }
  if (!platform.inside(realRoot, gitTop)) {
    return { isGit: false, realRoot, gitTop: '', gitCommonDir: '', prefix: '' };
  }
  const rel = path.relative(gitTop, realRoot).split(path.sep).join('/');
  const prefix = !rel || rel === '.' ? '' : rel;
  if (prefix.startsWith('..') || prefix.split('/').some((seg) => seg.toLowerCase() === '.git')) {
    return { isGit: false, realRoot, gitTop: '', gitCommonDir: '', prefix: '' };
  }
  let commonRaw;
  try { commonRaw = runGit(['rev-parse', '--git-common-dir']); } catch { return { isGit: false, realRoot, gitTop: '', gitCommonDir: '', prefix: '' }; }
  if (!commonRaw) return { isGit: false, realRoot, gitTop: '', gitCommonDir: '', prefix: '' };
  const absCommon = path.isAbsolute(commonRaw) ? commonRaw : path.resolve(realRoot, commonRaw);
  const gitCommonDir = realNative(absCommon);
  if (!gitCommonDir) return { isGit: false, realRoot, gitTop: '', gitCommonDir: '', prefix: '' };
  void platformName;
  return { isGit: true, realRoot, gitTop, gitCommonDir, prefix };
}

// 供 flow.js 在创建、延迟解析、批准、交给节点前统一核对固定目标；
// 旧身份全部按已规范化字符串直接比对，只规范化「现在」这一侧，避免旧路径被重新解析成新链接
function assertFixedTarget(fixedTarget, {
  project = null,
  subdir = undefined,
  cwd = '',
  remote = false,
  platformName = process.platform,
  gitBin = 'git',
  inspectGit = inspectGitSync,
} = {}) {
  if (!fixedTarget || typeof fixedTarget !== 'object') return;
  const fail = (msg = FIXED_TARGET_CHANGED_REASON) => {
    throw fault(409, msg, { code: 'SOLO_DIR_CHANGED' });
  };
  let curDirPath = '';
  if (remote) {
    if (!project || !project.path) fail();
    if (fixedTarget.project && project.id && project.id !== fixedTarget.project) fail();
    if (fixedTarget.projectPath && normDirKey(project.path, platformName) !== fixedTarget.projectPath) fail();
    const expectedSub = String(fixedTarget.subdir || '');
    const actualSub = subdir !== undefined ? String(subdir || '') : expectedSub;
    if (actualSub !== expectedSub) fail();
    curDirPath = actualSub ? path.join(project.path, actualSub) : project.path;
  } else {
    curDirPath = cwd || '';
  }
  if (!curDirPath || !fs.existsSync(curDirPath)) fail();
  const curRealCwd = normDirKey(curDirPath, platformName);
  if (fixedTarget.realCwd && curRealCwd !== fixedTarget.realCwd) fail();
  if (fixedTarget.gitTop || fixedTarget.gitCommonDir || fixedTarget.prefix !== undefined) {
    const gitCtx = inspectGit(curDirPath, { gitBin, platformName });
    if (!gitCtx || !gitCtx.isGit || !gitCtx.gitTop || !gitCtx.gitCommonDir) fail();
    if (fixedTarget.gitTop && normDirKey(gitCtx.gitTop, platformName) !== fixedTarget.gitTop) fail();
    if (fixedTarget.gitCommonDir && normDirKey(gitCtx.gitCommonDir, platformName) !== fixedTarget.gitCommonDir) fail();
    if (fixedTarget.prefix !== undefined && (gitCtx.prefix || '') !== String(fixedTarget.prefix || '')) fail();
  }
}

function clampSeconds(raw) {
  if (raw === undefined || raw === null || raw === '') return WAIT_DEFAULT_SECS;
  const n = Number(raw);
  if (!Number.isFinite(n)) return WAIT_DEFAULT_SECS;
  return Math.max(WAIT_MIN_SECS, Math.min(WAIT_MAX_SECS, Math.round(n)));
}

function soloTitle(rawTitle, prompt) {
  const base = String(rawTitle || '').trim()
    || String(prompt || '').trim().split(/\r?\n/)[0].trim().slice(0, 40)
    || '任务';
  const titled = base.startsWith(SOLO_TITLE_PREFIX) ? base : SOLO_TITLE_PREFIX + base;
  return titled.slice(0, 80);
}

// 严格按一次性 turnId 认单跳：没有 turnId 的会话一律不算单跳
function isSoloSession(session) {
  return Boolean(session && session.lane === 'solo' && session.solo && typeof session.solo.turnId === 'string' && session.solo.turnId);
}

function isSoloTargetTurn(session, turn) {
  if (!isSoloSession(session) || !turn) return false;
  return turn.soloTurnId === session.solo.turnId;
}

function findSoloTurn(session) {
  if (!isSoloSession(session) || !Array.isArray(session.turns)) return null;
  return session.turns.find((t) => t && t.soloTurnId === session.solo.turnId) || null;
}

function extractSoloReply(session) {
  if (!isSoloSession(session) || !Array.isArray(session.msgs)) return '';
  const turnId = session.solo.turnId;
  for (let i = session.msgs.length - 1; i >= 0; i--) {
    const m = session.msgs[i];
    if (m && m.soloTurnId === turnId && m.role === 'assistant' && String(m.text || '').trim()) {
      return m.text;
    }
  }
  return '';
}

function extractSoloPrompt(session) {
  if (!isSoloSession(session) || !Array.isArray(session.msgs)) return '';
  const turnId = session.solo.turnId;
  const byId = session.msgs.find((m) => m && m.soloTurnId === turnId && m.role === 'user');
  return byId?.text || '';
}

// 检查期间用户在这个单跳会话里发过消息（发送入口同步标 userActivity，或出现非本轮消息/排队）
function hasLaterUserActivity(session) {
  if (!isSoloSession(session)) return false;
  if (session.solo.userActivity) return true;
  if (session.running) return true;
  if (Array.isArray(session.queue) && session.queue.length > 0) return true;
  const turnId = session.solo.turnId;
  if (Array.isArray(session.turns) && session.turns.some((t) => t && t.soloTurnId !== turnId)) return true;
  if (Array.isArray(session.msgs) && session.msgs.some((m) => m && m.role === 'user' && m.soloTurnId !== turnId)) return true;
  return false;
}

function fromRepoRel(repoRel, prefix) {
  if (!prefix) return repoRel;
  if (repoRel.startsWith(prefix + '/')) return repoRel.slice(prefix.length + 1);
  return null;
}

function safeRelPath(rel) {
  if (typeof rel !== 'string' || !rel || rel.includes('\0') || rel.includes('\\')) {
    throw fault(400, '文件路径无效');
  }
  if (rel.startsWith('/') || rel.endsWith('/') || /^[a-z]:/i.test(rel)) throw fault(400, '文件路径无效');
  const segs = rel.split('/');
  for (const seg of segs) {
    if (!seg || seg === '.' || seg === '..' || seg.toLowerCase() === '.git') {
      throw fault(400, '文件路径不安全');
    }
  }
  return segs;
}

// 过滤私有路径只用于给人和主控展示，绝不用于内部判断
function filterDisplayFiles(files, redact = redactStyle) {
  if (!Array.isArray(files)) return [];
  return files
    .filter((f) => f && f.path && !actions.isPrivatePath(f.path) && !(f.from && actions.isPrivatePath(f.from)))
    .map((f) => ({
      ...f,
      path: redact(f.path),
      ...(f.from && { from: redact(f.from) }),
    }));
}

function formatSinglePath(relPath, redact = redactStyle) {
  if (!relPath || actions.isPrivatePath(relPath)) return '受保护文件';
  return redact(relPath);
}

// 给人和主控看的文件列表：过滤私有路径后最多列 max 个，并带总数
function formatPathList(paths, { max = MAX_CONFLICT_FILES, redact = redactStyle } = {}) {
  const list = Array.isArray(paths) ? paths.filter((p) => typeof p === 'string' && p) : [];
  if (!list.length) return '无';
  const visible = list.filter((p) => !actions.isPrivatePath(p)).map((p) => redact(p));
  if (!visible.length) return `共 ${list.length} 个文件`;
  if (visible.length <= max && visible.length === list.length) {
    return `${visible.join('、')}（共 ${list.length} 个）`;
  }
  return `${visible.slice(0, max).join('、')} 等（共 ${list.length} 个）`;
}

// 解析 git ls-tree -z 输出
function parseLsTreeZ(buf) {
  const map = new Map();
  const text = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf || '');
  for (const row of text.split('\0')) {
    if (!row) continue;
    const tab = row.indexOf('\t');
    if (tab < 0) continue;
    const [mode, type, oid] = row.slice(0, tab).split(' ');
    const filePath = row.slice(tab + 1);
    if (filePath && mode && type && oid) {
      map.set(filePath, { mode, type, oid, path: filePath });
    }
  }
  return map;
}

// 带回写文件用的权限：原来就有的文件保留原权限位，只有可执行与否和原来不同时才加 / 去掉 x（有读权限的那几位才加 x）；
// 新建文件返回 0666 / 0777，由 umask 裁剪
function bringFileMode(origMode, exec) {
  if (typeof origMode !== 'number') return exec ? 0o777 : 0o666;
  let m = origMode & 0o7777;
  if (Boolean(m & 0o111) === Boolean(exec)) return m;
  if (exec) m |= (m & 0o444) >> 2;
  else m &= ~0o111;
  return m;
}

function makeDefaultFsOps() {
  return {
    lstat: (p) => fsp.lstat(p),
    readlink: (p) => fsp.readlink(p),
    readdir: (p) => fsp.readdir(p),
    mkdir: (p, o) => fsp.mkdir(p, o),
    rmdir: (p) => fsp.rmdir(p),
    unlink: (p) => fsp.unlink(p),
    symlink: (target, p) => fsp.symlink(target, p),
    rename: async (src, dest) => { platform.rename(src, dest); },
    readFileNoFollow: async (p) => {
      const fd = platform.openReadNoFollow(p);
      try {
        const st = fs.fstatSync(fd);
        if (!st.isFile()) {
          throw Object.assign(new Error('目标不是普通文件'), { code: 'EINVAL' });
        }
        return fs.readFileSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    },
    // origMode：原目录里被替换文件的权限位（新建文件为 null）。原文件保留原权限、只按差异改可执行位；
    // 新建文件按 0666 / 0777 创建，交给 umask 决定，不再强行 chmod
    writeTempFile: async (tmpPath, buf, { exec = false, platformName = process.platform, origMode = null } = {}) => {
      const mode = platformName === 'win32' ? 0o666 : bringFileMode(origMode, exec);
      const fh = await fsp.open(tmpPath, 'wx', mode);
      try {
        await fh.writeFile(buf);
        await fh.sync();
      } finally {
        await fh.close();
      }
      if (platformName !== 'win32' && typeof origMode === 'number') {
        await fsp.chmod(tmpPath, mode);
      }
    },
    rmForce: (p) => fsp.rm(p, { force: true }),
  };
}

// 读取磁盘上某个相对路径的精确状态（绝不把 EBUSY/EACCES 当不存在，绝不跟随祖先软链接）
async function readDiskState(rootDir, relPath, { platformName = process.platform, fsOps = makeDefaultFsOps() } = {}) {
  let segs;
  try { segs = safeRelPath(relPath); } catch (err) { return { kind: 'error', err }; }
  let cur = rootDir;
  for (let i = 0; i < segs.length - 1; i++) {
    cur = path.join(cur, segs[i]);
    let st;
    try {
      st = await fsOps.lstat(cur);
    } catch (err) {
      if (err && err.code === 'ENOENT') return { kind: 'absent' };
      if (err && err.code === 'ENOTDIR') return { kind: 'enotdir', blockingPath: segs.slice(0, i).join('/') };
      return { kind: 'error', err };
    }
    if (st.isSymbolicLink()) return { kind: 'other', detail: 'ancestor-symlink' };
    if (!st.isDirectory()) return { kind: 'enotdir', blockingPath: segs.slice(0, i + 1).join('/') };
  }
  const full = path.join(rootDir, ...segs);
  let st;
  try {
    st = await fsOps.lstat(full);
  } catch (err) {
    if (err && err.code === 'ENOENT') return { kind: 'absent' };
    if (err && err.code === 'ENOTDIR') return { kind: 'enotdir' };
    return { kind: 'error', err };
  }
  if (st.isSymbolicLink()) {
    try {
      const target = await fsOps.readlink(full);
      return { kind: 'symlink', target };
    } catch (err) {
      return { kind: 'error', err };
    }
  }
  if (st.isDirectory()) return { kind: 'dir' };
  if (st.isFile()) {
    try {
      const buf = await fsOps.readFileNoFollow(full);
      const exec = platformName === 'win32' ? false : Boolean(st.mode & 0o111);
      return { kind: 'file', exec, buf, mode: st.mode & 0o7777 };
    } catch (err) {
      return { kind: 'error', err };
    }
  }
  return { kind: 'other' };
}

function statesEqual(a, b, { ignoreExec = false } = {}) {
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === 'absent') return true;
  if (a.kind === 'file') {
    if (!Buffer.isBuffer(a.buf) || !Buffer.isBuffer(b.buf) || !a.buf.equals(b.buf)) return false;
    if (!ignoreExec && Boolean(a.exec) !== Boolean(b.exec)) return false;
    return true;
  }
  if (a.kind === 'symlink') return a.target === b.target;
  return false;
}

async function ensureParentDirsSafe(rootDir, segs, fsOps) {
  const createdDirs = [];
  let cur = rootDir;
  for (let i = 0; i < segs.length - 1; i++) {
    cur = path.join(cur, segs[i]);
    let st = null;
    try {
      st = await fsOps.lstat(cur);
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
    if (!st) {
      await fsOps.mkdir(cur);
      createdDirs.push(cur);
    } else if (st.isSymbolicLink() || !st.isDirectory()) {
      throw fault(409, '上级路径不是普通目录');
    }
  }
  return createdDirs;
}

async function removeEmptyParents(rootDir, relPath, fsOps) {
  const segs = relPath.split('/');
  const stopKey = path.resolve(rootDir);
  for (let i = segs.length - 1; i >= 1; i--) {
    const dir = path.join(rootDir, ...segs.slice(0, i));
    if (path.resolve(dir) === stopKey) break;
    try {
      await fsOps.rmdir(dir);
    } catch {
      break; // 目录非空或已不存在时停止向上清理
    }
  }
}

async function writeStateAtomically(rootDir, relPath, state, { platformName = process.platform, fsOps, origMode = null }) {
  const segs = safeRelPath(relPath);
  const full = path.join(rootDir, ...segs);
  if (state.kind === 'absent') {
    await fsOps.unlink(full);
    await removeEmptyParents(rootDir, relPath, fsOps);
    return { createdDirs: [] };
  }
  const createdDirs = await ensureParentDirsSafe(rootDir, segs, fsOps);
  const tmpPath = path.join(path.dirname(full), `.vpsc-solo-${process.pid}-${crypto.randomUUID()}.tmp`);
  try {
    if (state.kind === 'file') {
      await fsOps.writeTempFile(tmpPath, state.buf, { exec: Boolean(state.exec), platformName, origMode });
      await fsOps.rename(tmpPath, full);
    } else if (state.kind === 'symlink') {
      await fsOps.symlink(state.target, tmpPath);
      await fsOps.rename(tmpPath, full);
    } else {
      throw fault(409, '不支持带回的文件类型');
    }
    return { createdDirs };
  } catch (err) {
    await fsOps.rmForce(tmpPath).catch(() => { /* 临时文件清理失败不掩盖原错误 */ });
    for (const d of [...createdDirs].reverse()) {
      await fsOps.rmdir(d).catch(() => { /* 新建空目录可能非空或已清理 */ });
    }
    throw err;
  }
}

// storeEnv(dir)：原目录是外置存底的文件夹（没有 .git）时给出它的 Git 环境（GIT_DIR / GIT_WORK_TREE），否则 undefined。
// 原目录一侧（核对身份、读起始快照）用它；副本一侧（forkPatch / snapshotFork）带 .git 文件，不用。
function makeGitOps({ gitBin = 'git', env, storeEnv } = {}) {
  const envAt = (dir) => (typeof storeEnv === 'function' && dir ? storeEnv(dir) : undefined) || env;
  return {
    async inspect(cwd) {
      return codeView.resolveGitRoot(cwd, { bin: gitBin, env: envAt(cwd) });
    },
    async hasCommit(gitTop, sha) {
      if (!gitTop || !sha || !SHA_RE.test(sha)) return false;
      const git = codeView.makeGit(gitTop, { bin: gitBin, env: envAt(gitTop) });
      return git(['cat-file', '-e', sha + '^{commit}']).then(() => true, () => false);
    },
    async forkPatch({ forkCwd, baseCommit }) {
      return codeFork.forkPatch({ forkCwd, baseCommit, bin: gitBin, env });
    },
    // 检查开始时把副本拍成一个快照提交（引用挂在会话名下，删会话时随会话引用一起清掉），
    // 红线 / 超量 / 带回都只认这份快照：之后验收命令或别的东西再改副本，一概不带回
    async snapshotFork({ forkRoot, baseCommit, sessionId }) {
      if (!forkRoot || !SHA_RE.test(String(baseCommit || ''))) throw fault(409, '缺少有效的起始快照');
      const snap = await codeView.takeSnapshot(forkRoot, sessionId, 'solo-check', { parentCommit: baseCommit, message: 'solo check', bin: gitBin, env });
      if (!snap?.isGit || !SHA_RE.test(String(snap.commit || ''))) throw fault(409, '副本拍不了快照');
      const ctx = await codeView.resolveGitRoot(forkRoot, { bin: gitBin, env });
      const git = codeView.makeGit(ctx.gitTop, { bin: gitBin, env, timeout: 60000 });
      const header = await git(['diff', '--no-renames', '--no-ext-diff', '--no-textconv',
        '--raw', '--no-abbrev', '--numstat', '-z', baseCommit, snap.commit, '--']);
      return { commit: snap.commit, files: fileList(header, true).fileList };
    },
    async lsTreeBlobs(gitTop, baseCommit, relPaths) {
      const result = new Map();
      if (!gitTop || !SHA_RE.test(String(baseCommit || '')) || !Array.isArray(relPaths) || !relPaths.length) {
        return result;
      }
      const git = codeView.makeGit(gitTop, { bin: gitBin, env: envAt(gitTop) });
      const BATCH = 200;
      for (let i = 0; i < relPaths.length; i += BATCH) {
        const slice = relPaths.slice(i, i + BATCH);
        const out = await git(['--literal-pathspecs', 'ls-tree', '-r', '-z', baseCommit, '--', ...slice]);
        for (const [k, v] of parseLsTreeZ(out)) result.set(k, v);
      }
      return result;
    },
    async readBaseState(gitTop, baseCommit, relPath) {
      if (!gitTop || !SHA_RE.test(String(baseCommit || ''))) {
        throw fault(409, '缺少有效的起始快照');
      }
      safeRelPath(relPath);
      const git = codeView.makeGit(gitTop, { bin: gitBin, env: envAt(gitTop) });
      const out = await git(['--literal-pathspecs', 'ls-tree', '-z', baseCommit, '--', relPath]);
      const entry = parseLsTreeZ(out).get(relPath);
      if (!entry) return { kind: 'absent' };
      if (entry.type === 'tree') return { kind: 'tree' };
      if (entry.type === 'blob' && entry.mode === '120000') {
        const target = (await git(['cat-file', 'blob', entry.oid])).toString('utf8');
        return { kind: 'symlink', target };
      }
      if (entry.type === 'blob' && (entry.mode === '100644' || entry.mode === '100755')) {
        const buf = await git(['cat-file', 'blob', entry.oid]);
        return { kind: 'file', exec: entry.mode === '100755', buf };
      }
      return { kind: 'other', mode: entry.mode, type: entry.type };
    },
  };
}

// 逐文件带回原目录：不用 git apply；先全部预检（任一文件对不上 base 则一个都不写），
// 写/删每个文件前再核对一次，用同目录临时文件+改名替换；中途失败把已写且仍是副本内容的文件写回 base。
// 带回的内容一律从检查时拍的快照提交（snapCommit）里取，不读副本磁盘；只删快照差异里标成删除（D）的文件
async function bringBackFiles({
  origGitTop,
  baseCommit,
  snapCommit,
  files,
  gitOps,
  platformName = process.platform,
  fsOps = makeDefaultFsOps(),
  shouldAbort = () => false,
  checkIdentity = null,
}) {
  const ignoreExec = platformName === 'win32';
  const list = Array.isArray(files) ? files : [];
  if (!list.length) return { ok: true, count: 0 };
  if (!SHA_RE.test(String(snapCommit || ''))) {
    return { ok: false, phase: 'precheck', conflicts: list.map((f) => (typeof f === 'string' ? f : String(f?.path || ''))) };
  }

  // 先收集每个文件在 base、检查快照、原目录的完整状态
  const rawItems = [];
  const conflicts = [];
  for (const f of list) {
    const relPath = typeof f === 'string' ? f : f?.path;
    try { safeRelPath(relPath); } catch { conflicts.push(String(relPath || '')); continue; }
    let baseState;
    let copyState;
    try {
      baseState = await gitOps.readBaseState(origGitTop, baseCommit, relPath);
      copyState = await gitOps.readBaseState(origGitTop, snapCommit, relPath);
    } catch {
      conflicts.push(relPath);
      continue;
    }
    // 快照里没有这个文件，但差异没把它标成删除：对不上，判冲突（不靠猜去删原目录文件）
    const isDelete = typeof f === 'object' && f?.st === 'D';
    if ((copyState.kind === 'absent') !== isDelete) {
      conflicts.push(relPath);
      continue;
    }
    // 即使清单漏报 mode，最终写入也不接受链接。链接在副本和原目录可能指向不同的对象。
    if (!['file', 'absent'].includes(copyState.kind)) {
      conflicts.push(relPath);
      continue;
    }
    const origState = await readDiskState(origGitTop, relPath, { platformName, fsOps });
    rawItems.push({ relPath, baseState, copyState, origState });
  }

  const deletingSet = new Set(rawItems.filter((x) => x.copyState.kind === 'absent').map((x) => x.relPath));

  // Phase 1：全量预检原目录与 base 一致
  for (const item of rawItems) {
    if (statesEqual(item.origState, item.baseState, { ignoreExec })) continue;
    // 文件→目录替换：原目录里祖先是普通文件，且该文件就在本次删除清单中并匹配 base
    if (item.baseState.kind === 'absent' && item.origState.kind === 'enotdir' && item.origState.blockingPath && deletingSet.has(item.origState.blockingPath)) {
      const blocker = rawItems.find((x) => x.relPath === item.origState.blockingPath);
      if (blocker && statesEqual(blocker.origState, blocker.baseState, { ignoreExec })) continue;
    }
    // 目录→文件替换：base 中为 tree，原目录中是 dir，且该目录下只有本次删除清单里的条目
    if (item.baseState.kind === 'tree' && item.origState.kind === 'dir' && item.copyState.kind !== 'absent') {
      const dirFull = path.join(origGitTop, ...item.relPath.split('/'));
      try {
        const entries = await fsOps.readdir(dirFull);
        const allDeleting = entries.every((name) => {
          const childRel = `${item.relPath}/${name}`;
          return deletingSet.has(childRel) || [...deletingSet].some((d) => d.startsWith(childRel + '/'));
        });
        if (allDeleting) continue;
      } catch { /* 读取目录失败按冲突处理 */ }
    }
    conflicts.push(item.relPath);
  }

  if (conflicts.length) {
    const uniq = [...new Set(conflicts)];
    return { ok: false, phase: 'precheck', conflicts: uniq };
  }

  // 删除优先于新建/改写，保证文件与目录互换顺序正确
  const plan = [
    ...rawItems.filter((x) => x.copyState.kind === 'absent'),
    ...rawItems.filter((x) => x.copyState.kind !== 'absent'),
  ];

  // Phase 2：逐个文件再核对一次后原子写/删；中途失败或被中断则回滚已写文件
  const written = [];
  const origModeOf = (item) => (item.origState?.kind === 'file' && typeof item.origState.mode === 'number' ? item.origState.mode : null);
  // 回滚：原目录身份已经对不上（目录被换、仓库被换）时一个字都不再写，已写的文件如实列为未写回
  const rollbackWritten = async ({ identityLost = false } = {}) => {
    const rolledBack = [];
    const notRolledBack = [];
    let lost = identityLost;
    if (!lost && written.length && typeof checkIdentity === 'function') {
      lost = !(await checkIdentity().catch(() => false));
    }
    if (lost) {
      for (let i = written.length - 1; i >= 0; i--) notRolledBack.push(written[i].relPath);
      return { rolledBack, notRolledBack, identityLost: true };
    }
    for (let i = written.length - 1; i >= 0; i--) {
      const w = written[i];
      const nowOrig = await readDiskState(origGitTop, w.relPath, { platformName, fsOps });
      if (!statesEqual(nowOrig, w.copyState, { ignoreExec })) {
        notRolledBack.push(w.relPath);
        continue;
      }
      try {
        const restoreState = w.baseState.kind === 'tree' ? { kind: 'absent' } : w.baseState;
        await writeStateAtomically(origGitTop, w.relPath, restoreState, { platformName, fsOps, origMode: origModeOf(w) });
        for (const d of [...(w.createdDirs || [])].reverse()) {
          await fsOps.rmdir(d).catch(() => { /* 目录非空或已删除 */ });
        }
        rolledBack.push(w.relPath);
      } catch {
        notRolledBack.push(w.relPath);
      }
    }
    return { rolledBack, notRolledBack };
  };

  for (const item of plan) {
    if (shouldAbort()) {
      const rb = await rollbackWritten();
      return { ok: false, phase: 'aborted', ...rb, writtenCount: written.length };
    }
    if (typeof checkIdentity === 'function') {
      const idOk = await checkIdentity();
      if (!idOk) {
        const rb = await rollbackWritten({ identityLost: true });
        return { ok: false, phase: 'identity', ...rb, writtenCount: written.length };
      }
    }
    // 写/删前再核对一次原目录里的该文件
    const curOrig = await readDiskState(origGitTop, item.relPath, { platformName, fsOps });
    const expectedBefore = (item.baseState.kind === 'tree' && curOrig.kind === 'absent')
      ? { kind: 'absent' }
      : item.baseState;
    if (!statesEqual(curOrig, expectedBefore, { ignoreExec })) {
      const rb = await rollbackWritten();
      return {
        ok: false,
        phase: 'write-conflict',
        failedPath: item.relPath,
        ...rb,
        writtenCount: written.length,
      };
    }
    if (item.copyState.kind === 'absent' && curOrig.kind === 'absent') continue;
    try {
      const { createdDirs } = await writeStateAtomically(origGitTop, item.relPath, item.copyState, { platformName, fsOps, origMode: origModeOf({ origState: curOrig }) });
      written.push({ ...item, origState: curOrig, createdDirs });
    } catch (err) {
      // 具体报错只进日志：给人和主控看的原因里不拼 err.message（可能带私有路径）
      console.warn('[flow-solo] 带回写文件失败：', item.relPath, err?.code || '', err?.message || err);
      const rb = await rollbackWritten();
      return {
        ok: false,
        phase: 'write-error',
        failedPath: item.relPath,
        error: safeErrText(err, '写入失败'),
        ...rb,
        writtenCount: written.length,
      };
    }
  }
  return { ok: true, count: written.length };
}

function normRelPath(p, prefix) {
  const clean = String(p || '').replace(/\\/g, '/').replace(/^\/+/, '').replace(/^(?:\.\/)+/, '');
  if (!clean) return '';
  return prefix ? `${prefix}/${clean}` : clean;
}

// 碰红线检查：本机项目只读原目录仓库的本机规则，读不出来按碰红线处理；不含节点规则分支、不做兜底；
// 给人和主控看的原因不露出私有路径；Windows 下规则和路径统一小写后再比（不改 remote/redlines.js）
function checkRedlines({
  cwd = '',
  home = '',
  files = [],
  repoPrefix,
  gitTop = '',
  repoRelative = false,
  platformName = process.platform,
} = {}) {
  const realCwd = cwd ? realNative(cwd) : '';
  const realHome = home ? realNative(home) : undefined;
  const root = gitTop ? realNative(gitTop) : (realCwd ? redlines.repoRoot(realCwd, realHome) : '');
  let prefix = '';
  if (!repoRelative) {
    if (typeof repoPrefix === 'string') {
      prefix = repoPrefix.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    } else if (root && realCwd) {
      const rel = path.relative(root, realCwd).split(path.sep).join('/');
      if (rel && rel !== '.' && !rel.startsWith('..') && !path.isAbsolute(rel)) prefix = rel;
    }
  }

  const repoFiles = (Array.isArray(files) ? files : []).map((f) => {
    if (typeof f === 'string') return { path: normRelPath(f, prefix) };
    return {
      ...f,
      path: normRelPath(f.path, prefix),
      ...(f.from ? { from: normRelPath(f.from, prefix) } : {}),
    };
  });

  const vpscHit = repoFiles.some((f) =>
    [f.from, f.path].some((p) => typeof p === 'string' && /(?:^|\/)\.vpsc(?:\/|$)/i.test(p)),
  );
  if (vpscHit) {
    return { hit: true, reason: '碰了红线：改了 .vpsc/ 规则文件', prefix, repoFiles };
  }

  const unreadable = (detail) => ({
    hit: true,
    reason: detail ? `红线规则读不出来（${detail}）` : '红线规则读不出来',
    prefix,
    repoFiles,
  });

  if (!root || !fs.existsSync(root)) {
    return unreadable('找不到仓库目录');
  }
  let snapshot;
  try {
    snapshot = redlines.load(root);
  } catch (err) {
    return unreadable(safeErrText(err, '红线规则文件不合法'));
  }

  if (snapshot && Array.isArray(snapshot.rules) && snapshot.rules.length) {
    const caseFold = platformName === 'win32';
    let matchRules = snapshot.rules;
    let matchFiles = repoFiles;
    const origByLower = new Map();
    if (caseFold) {
      matchRules = snapshot.rules.map((r) => ({
        ...r,
        ...(Array.isArray(r.paths) ? { paths: r.paths.map((p) => p.toLowerCase()) } : {}),
      }));
      matchFiles = repoFiles.map((f) => {
        const lp = f.path.toLowerCase();
        if (!origByLower.has(lp)) origByLower.set(lp, f.path);
        const lf = f.from ? f.from.toLowerCase() : '';
        if (lf && !origByLower.has(lf)) origByLower.set(lf, f.from);
        return { ...f, path: lp, ...(lf ? { from: lf } : {}) };
      });
    }
    const { actual, hits } = redlines.match(matchRules, { files: matchFiles });
    if (actual.length) {
      const names = snapshot.rules
        .filter((r) => hits.has(r.id))
        .map((r) => {
          const allHits = hits.get(r.id).map((p) => (caseFold ? (origByLower.get(p) || p) : p));
          const safeHits = allHits.filter((p) => !actions.isPrivatePath(p)).map((p) => redactStyle(p));
          if (!safeHits.length) return `「${r.title || r.id}」（${allHits.length} 个文件）`;
          const shown = safeHits.slice(0, 3).join('、');
          const more = allHits.length > safeHits.length || safeHits.length > 3 ? ` 等 ${allHits.length} 个文件` : '';
          return `「${r.title || r.id}」（${shown}${more}）`;
        });
      return { hit: true, reason: '碰了红线：' + names.join('；'), prefix, repoFiles };
    }
  }
  return { hit: false, prefix, repoFiles };
}

function soloRisk(files, platformName, options) {
  for (const f of files) {
    for (const p of [f.path, f.from].filter(Boolean)) {
      try { safeRelPath(p); } catch { return '改动里有不安全的文件路径'; }
    }
  }
  // 原因还会写进下一单的提示词，只报类别，不带私密文件名。
  return mergeFileRisks(files, { ...options, platformName, hidePaths: true })[0] || '';
}

function checkSize(files = []) {
  const list = Array.isArray(files) ? files : [];
  const fileCount = list.length;
  const lineCount = list.reduce((sum, f) => sum + (Number(f?.add) || 0) + (Number(f?.del) || 0), 0);
  if (fileCount > MAX_FILES && lineCount > MAX_LINES) {
    return {
      hit: true,
      fileCount,
      lineCount,
      reason: `改动超过上限（改了 ${fileCount} 个文件、${lineCount} 行，上限 ${MAX_FILES} 个文件 / ${MAX_LINES} 行）`,
    };
  }
  if (fileCount > MAX_FILES) {
    return {
      hit: true,
      fileCount,
      lineCount,
      reason: `改动超过上限（改了 ${fileCount} 个文件，上限 ${MAX_FILES} 个）`,
    };
  }
  if (lineCount > MAX_LINES) {
    return {
      hit: true,
      fileCount,
      lineCount,
      reason: `改动超过上限（改动 ${lineCount} 行，上限 ${MAX_LINES} 行）`,
    };
  }
  return { hit: false, fileCount, lineCount };
}

// 在独立副本目录里直接跑验收命令；支持 AbortSignal、超时、shouldStop，立即结束整棵进程树
function runCopyVerify({ cwd, cmd, limitMs = VERIFY_MS, shouldStop = () => false, signal = null } = {}) {
  if (signal?.aborted || shouldStop()) {
    return Promise.resolve({ ok: false, code: null, timedOut: false, yielded: true, out: '' });
  }
  if (!cwd || !fs.existsSync(cwd)) {
    return Promise.resolve({ ok: false, code: null, timedOut: false, yielded: false, out: '副本目录不存在' });
  }
  const [bin, argv] = platform.command(String(cmd || ''));
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^VPSC_/i.test(k)) delete env[k];
  }
  return new Promise((resolve) => {
    const child = spawn(bin, argv, {
      cwd,
      env,
      windowsHide: true,
      detached: platform.processGroup,
      windowsVerbatimArguments: !platform.processGroup,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let settled = false;
    let yielded = false;
    let timedOut = false;
    let killTimer = null;

    const killProc = () => {
      if (child.pid) {
        try { platform.killTree(child.pid); } catch {
          try { child.kill('SIGKILL'); } catch { /* 进程可能已退出 */ }
        }
      } else {
        try { child.kill('SIGKILL'); } catch { /* 进程可能已退出 */ }
      }
    };

    const done = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(pollStop);
      clearTimeout(killTimer);
      signal?.removeEventListener?.('abort', onAbort);
      const exitCode = Number.isInteger(code) ? code : null;
      resolve({
        ok: !yielded && !timedOut && exitCode === 0,
        code: exitCode,
        timedOut,
        yielded,
        out: out.trim().slice(-3000),
      });
    };

    const abortNow = (asTimeout = false) => {
      if (settled) return;
      if (asTimeout) timedOut = true;
      else yielded = true;
      killProc();
      killTimer = setTimeout(() => {
        try { child.stdout?.destroy(); } catch { /* 忽略 */ }
        try { child.stderr?.destroy(); } catch { /* 忽略 */ }
        done(null);
      }, 500);
      killTimer.unref?.();
    };

    const onAbort = () => abortNow(false);
    if (signal?.aborted) {
      abortNow(false);
    } else {
      signal?.addEventListener?.('abort', onAbort, { once: true });
    }

    const timer = setTimeout(() => abortNow(true), Math.max(100, Number(limitMs) || VERIFY_MS));
    timer.unref?.();
    const pollStop = setInterval(() => {
      if (!settled && shouldStop()) abortNow(false);
    }, 200);
    pollStop.unref?.();

    const append = (chunk) => {
      out = (out + chunk).slice(-65536);
    };
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);
    child.once('error', (err) => {
      append('\n' + (err?.message || '验收命令启动失败'));
      done(null);
    });
    child.once('close', (code) => done(code));
  });
}

// 终态写给用量日志的 kind:'solo' 记录（字段和代号固定，供 R 单周报读取）
function usageRecord(session, nowMs = Date.now()) {
  const solo = session.solo || {};
  const outcome = solo.state;
  const turn = findSoloTurn(session);
  const includeReason = Boolean(solo.reasonCode && outcome !== 'done' && outcome !== 'stopped');
  const started = solo.openedAt || session.createdAt || nowMs;
  const ended = solo.finishedAt || nowMs;
  const files = typeof solo.result?.fileCount === 'number'
    ? solo.result.fileCount
    : (typeof solo.fileCount === 'number'
      ? solo.fileCount
      : (Array.isArray(solo.result?.files)
        ? solo.result.files.length
        : (Array.isArray(turn?.changedFiles) ? turn.changedFiles.length : 0)));
  return {
    kind: 'solo',
    id: session.id,
    chat: session.chat || '',
    executor: session.executor || '',
    model: session.model || session.pick || '',
    outcome,
    ...(includeReason && { reason: solo.reasonCode }),
    ...(solo.job && { job: solo.job }),
    secs: Math.max(0, Math.round((ended - started) / 1000)),
    files,
  };
}

// 终态用量按会话号严格只记一条（同进程同步去重 + 跨重启扫描 usage.jsonl 去重）
const recordedByUsage = new WeakMap();

// strict：读日志出错时抛出（调用方据此不追加）；默认读不到按未记录处理
async function hasRecordedSoloUsage(usageFile, sessionId, { strict = false } = {}) {
  if (!usageFile || !sessionId) return false;
  try {
    if (!fs.existsSync(usageFile)) return false;
    for await (const line of logLines(usageFile)) {
      if (!line) continue;
      try {
        const r = JSON.parse(line);
        if (r && r.kind === 'solo' && r.id === sessionId) return true;
      } catch { /* 跳过损坏行 */ }
    }
  } catch (err) {
    if (strict) throw err;
  }
  return false;
}

// 返回 true 表示日志里确实有了这条（这次写成功，或之前已经记过）；false 表示没记上（扫描日志失败不追加、写入失败），
// 调用方只有拿到 true 才算记过，下次还能再记。同一会话同时来多次只写一次
async function recordUsageDedup({ usage, usageFile = '', sessionId, record }) {
  if (!usage || !sessionId || !record) return false;
  let seen = recordedByUsage.get(usage);
  if (!seen) {
    seen = new Map();
    recordedByUsage.set(usage, seen);
  }
  const prev = seen.get(sessionId);
  if (prev === true) return true;
  if (prev) return prev;
  const task = (async () => {
    if (usageFile) {
      let exists;
      try {
        exists = await hasRecordedSoloUsage(usageFile, sessionId, { strict: true });
      } catch {
        return false;
      }
      if (exists) return true;
    }
    return Promise.resolve()
      .then(() => usage.record(record))
      .then((r) => r !== false, () => false);
  })();
  seen.set(sessionId, task);
  const ok = await task;
  if (ok) seen.set(sessionId, true);
  else if (seen.get(sessionId) === task) seen.delete(sessionId);
  return ok;
}

function normalizeJobList(findSoloJobs, findSoloJob, sid) {
  if (typeof findSoloJobs === 'function') {
    const list = findSoloJobs(sid);
    return Array.isArray(list) ? list.filter((j) => j && j.id) : [];
  }
  if (typeof findSoloJob === 'function') {
    const one = findSoloJob(sid);
    return one && one.id ? [one] : [];
  }
  return [];
}

// 同步重启恢复（running / checking / dispatching）；bringing 阶段需异步比对文件，由 recoverSessionAsync 处理
function recoverSession(session, nowMs = Date.now(), { findSoloJobs, findSoloJob } = {}) {
  if (!isSoloSession(session)) return false;
  if (!['running', 'checking'].includes(session.solo.state)) return false;
  const solo = session.solo;
  if (solo.state === 'checking' && solo.stage === 'bringing') return false;
  if (solo.state === 'checking' && solo.stage === 'dispatching') {
    const matches = normalizeJobList(findSoloJobs, findSoloJob, session.id);
    if (matches.length === 1 && (!solo.job || solo.job === matches[0].id)) {
      const matched = matches[0];
      solo.state = 'escalated';
      solo.stage = '';
      solo.job = matched.id;
      solo.reasonCode = solo.failCode || solo.reasonCode || 'restart';
      if (matched.status === 'cancelled') {
        solo.jobCancelled = true;
        solo.reason = solo.failReason
          ? `改派单已被取消（原原因：${solo.failReason}）`
          : '改派单已被取消';
      } else {
        solo.jobCancelled = false;
        solo.reason = solo.failReason || solo.reason || '控制面重启，已认回改派单';
      }
      solo.finishedAt = nowMs;
      return true;
    }
    solo.state = 'stuck';
    solo.stage = '';
    solo.job = '';
    solo.jobCancelled = false;
    solo.reasonCode = 'restart';
    solo.reason = matches.length > 1
      ? `控制面重启，找到 ${matches.length} 张关联改派单无法唯一确认，改动留在副本里，没有自动派单`
      : '控制面重启，没有找到改派单，改动留在副本里，没有自动派单';
    solo.finishedAt = nowMs;
    return true;
  }
  solo.state = 'stuck';
  solo.stage = '';
  solo.reason = '控制面重启，改动留在副本里，没有带回';
  solo.reasonCode = 'restart';
  solo.finishedAt = nowMs;
  return true;
}

// 异步重启恢复：完整处理四种阶段（含 bringing 逐文件比对原目录 vs 副本 / base）
async function recoverSessionAsync(session, nowMs = Date.now(), {
  findSoloJobs,
  findSoloJob,
  gitOps = makeGitOps(),
  platformName = process.platform,
  fsOps = makeDefaultFsOps(),
} = {}) {
  if (!isSoloSession(session)) return false;
  if (!['running', 'checking'].includes(session.solo.state)) return false;
  const solo = session.solo;
  if (solo.state === 'checking' && solo.stage === 'bringing') {
    const ignoreExec = platformName === 'win32';
    const origCwd = session.forkOf?.cwd || solo.origin?.realCwdPath || solo.origin?.rawCwd || '';
    const forkRoot = session.forkOf?.root || solo.origin?.forkRoot || '';
    const baseCommit = session.forkOf?.commit || solo.origin?.baseCommit || '';
    let origGitTop = solo.origin?.gitTopPath || '';
    if (!origGitTop && origCwd) {
      const ctx = await gitOps.inspect(origCwd).catch(() => null);
      if (ctx?.isGit && ctx.gitTop) origGitTop = ctx.gitTop;
    }
    let fileList = Array.isArray(solo.bringFiles) ? solo.bringFiles.filter((p) => typeof p === 'string' && p) : null;
    if (!fileList && forkRoot && baseCommit) {
      try {
        const fp = await gitOps.forkPatch({ forkCwd: forkRoot, baseCommit });
        if (Array.isArray(fp?.files)) fileList = fp.files.map((f) => f.path).filter(Boolean);
      } catch {
        fileList = null;
      }
    }
    let brought = 0;
    let notBrought = 0;
    let mismatched = 0;
    if (fileList && origGitTop && forkRoot && baseCommit && fs.existsSync(origGitTop) && fs.existsSync(forkRoot)) {
      for (const relPath of fileList) {
        try {
          // 带回的内容是检查时的快照：有快照就拿快照比，不拿副本磁盘（验收后来改过副本也不影响核对）
          const [origState, copyState, baseState] = await Promise.all([
            readDiskState(origGitTop, relPath, { platformName, fsOps }),
            SHA_RE.test(String(solo.checkCommit || ''))
              ? gitOps.readBaseState(origGitTop, solo.checkCommit, relPath)
              : readDiskState(forkRoot, relPath, { platformName, fsOps }),
            gitOps.readBaseState(origGitTop, baseCommit, relPath),
          ]);
          if (statesEqual(origState, copyState, { ignoreExec })) {
            brought++;
          } else if (statesEqual(origState, baseState, { ignoreExec })) {
            notBrought++;
          } else {
            mismatched++;
          }
        } catch {
          mismatched++;
        }
      }
      solo.reason = `控制面重启，带回中断：已带回 ${brought} 个、没带回 ${notBrought} 个、对不上 ${mismatched} 个，请人工核对（改动留在副本里）`;
    } else if (fileList && fileList.length) {
      mismatched = fileList.length;
      solo.reason = `控制面重启，带回中断：已带回 0 个、没带回 0 个、对不上 ${mismatched} 个，请人工核对（改动留在副本里）`;
    } else {
      solo.reason = '控制面重启，带回中断：已带回 0 个、没带回 0 个、对不上 0 个，无法核对原目录和副本状态，请人工核对（改动留在副本里）';
    }
    solo.state = 'stuck';
    solo.stage = '';
    solo.reasonCode = 'restart';
    solo.finishedAt = nowMs;
    return true;
  }
  return recoverSession(session, nowMs, { findSoloJobs, findSoloJob });
}

function formatWaitText(snapshot, { timedOut = false, secs = 0 } = {}) {
  if (!snapshot || snapshot.unreadable) return UNREADABLE;
  let firstLine;
  if (snapshot.state === 'running' && snapshot.waitingUser) {
    firstLine = '在等你批准或回答，请到 Code 页处理';
  } else if (snapshot.state === 'running') {
    firstLine = '在做';
  } else if (snapshot.state === 'checking') {
    firstLine = '在检查';
  } else if (snapshot.state === 'done') {
    firstLine = '做成了';
  } else if (snapshot.state === 'escalated') {
    firstLine = snapshot.jobCancelled
      ? `改派单 ${snapshot.job} 已被取消`
      : `已改派成任务单 ${snapshot.job}，接着用 wait 等它`;
  } else if (snapshot.state === 'stuck') {
    firstLine = `卡住了：${snapshot.reason || '未知原因'}`;
  } else if (snapshot.state === 'stopped') {
    firstLine = '被停了';
  } else {
    firstLine = String(snapshot.state || '未知状态');
  }

  const lines = [firstLine];
  if (snapshot.state === 'done') {
    if (snapshot.verify) {
      const vr = snapshot.verifyResult;
      const vState = vr?.ok ? '通过' : vr?.timedOut ? '超时' : vr ? `未通过（退出码 ${vr.code}）` : '未运行';
      lines.push(`验收 \`${snapshot.verify}\`：${vState}`);
    } else {
      lines.push('验收：未指定');
    }
    const files = Array.isArray(snapshot.files) ? snapshot.files : [];
    if (!files.length) {
      lines.push('改动文件：无');
    } else {
      const shown = files.slice(0, MAX_WAIT_FILES);
      lines.push(`改动文件（${files.length} 个${files.length > MAX_WAIT_FILES ? `，仅列出前 ${MAX_WAIT_FILES} 个` : ''}）：`);
      for (const f of shown) {
        lines.push(`- ${f.st || 'M'} ${f.from ? `${f.from} → ` : ''}${f.path}`);
      }
    }
    const chars = Array.from(String(snapshot.reply || ''));
    if (!chars.length) {
      lines.push('执行者回复：（执行者没有给出回复）');
    } else if (chars.length > MAX_REPLY_CHARS) {
      lines.push('执行者回复：');
      lines.push(chars.slice(0, MAX_REPLY_CHARS).join(''));
      lines.push(`…（已截断，全文共 ${chars.length} 字，最多显示 ${MAX_REPLY_CHARS} 字）`);
    } else {
      lines.push('执行者回复：');
      lines.push(String(snapshot.reply));
    }
  } else if (snapshot.state === 'escalated') {
    if (snapshot.reason) lines.push(`原因：${snapshot.reason}`);
  } else if ((snapshot.state === 'running' || snapshot.state === 'checking') && !snapshot.waitingUser && timedOut && secs > 0) {
    lines.push(`等了 ${secs} 秒还没结束（timedOut），可以再调 solo action=wait 接着等。`);
  }
  return lines.join('\n');
}

function makeSolo({
  HOME = '',
  now = Date.now,
  normCode,
  mergeOptions = () => ({}),
  isLocalNode,
  resolveProject,
  canVerify,
  runVerify,
  createJob,
  withdrawJob,
  findSoloJobs,
  findSoloJob,
  usage,
  usageFile = '',
  getCode,
  verifyMs = VERIFY_MS,
  gitOps: customGitOps = null,
  fsOps: customFsOps = null,
  saveRetryMs = [50, 150],
  platformName = process.platform,
}) {
  const checking = new Map(); // sessionId -> Promise
  const activeChecks = new Map(); // sessionId -> { session, abort, cancelled, verifyDone }
  const openingDirs = new Set(); // 同步占用原目录，防止并发 open 撞车

  const gitOpsFor = (code) => customGitOps || makeGitOps({ gitBin: code?.gitBin || 'git', storeEnv: code?.storeEnv });
  const fsOps = customFsOps || makeDefaultFsOps();

  // 写成功（或日志里本来就有）才算记过；没记上下次还能再记
  async function recordUsageOnce(session, atMs = now()) {
    if (!usage || !session?.solo || session.solo.usageRecorded) return;
    const ok = await recordUsageDedup({
      usage,
      usageFile,
      sessionId: session.id,
      record: usageRecord(session, atMs),
    }).catch(() => false);
    if (ok) session.solo.usageRecorded = true;
  }

  // 会话被删：按 stopped 记一条（只记一次，写成功才算记过）
  async function recordStoppedUsage(s) {
    if (!usage || !s?.solo || s.solo.usageRecorded) return;
    const finishedAt = now();
    const snap = { ...s, solo: { ...s.solo, state: 'stopped', reason: '', reasonCode: '', finishedAt } };
    const ok = await recordUsageDedup({
      usage,
      usageFile,
      sessionId: s.id,
      record: usageRecord(snap, finishedAt),
    }).catch(() => false);
    if (ok) s.solo.usageRecorded = true;
  }

  function onSessionDeleted(sessionId, deletedSession = null) {
    const rec = activeChecks.get(sessionId);
    if (rec) {
      rec.cancelled = true;
      try { rec.abort(); } catch { /* 已中止 */ }
    }
    const s = rec?.session || deletedSession;
    if (isSoloSession(s)) {
      s.solo._deleted = true;
      if (!TERMINAL_STATES.has(s.solo.state)) void recordStoppedUsage(s);
    }
    return rec?.verifyPromise || Promise.resolve();
  }

  async function open(ctx = {}, args = {}) {
    if (ctx.source !== 'mcp') throw fault(403, '单跳仅限主控桥调用');

    // 拒绝条件 1：桥没有对话号
    const chat = typeof ctx.chat === 'string' ? ctx.chat.trim() : '';
    if (!chat || chat.startsWith('terminal:')) {
      throw fault(400, '当前对话没有主控对话号，不能走单跳，请改用 dispatch 派单');
    }

    const code = getCode?.();
    if (!code) {
      throw fault(400, '当前环境不支持单跳 Code 会话，请改用 dispatch 派单');
    }

    const verify = args.verify === undefined || args.verify === null ? '' : String(args.verify).trim();
    if (verify.length > 500) {
      throw fault(400, '验收命令太长（最多 500 字）');
    }

    // 复用 normCode 校验执行者、要求、目录、模型、力度、权限档（不许比 kind=code 更松）
    const norm = normCode(args);
    const explicitEnv = typeof args.env === 'string' && args.env.trim() ? args.env.trim() : '';
    const env = explicitEnv || (norm.node && typeof isLocalNode === 'function' && !isLocalNode(norm.node) ? `node:${norm.node}` : 'local');
    const proj = resolveProject?.(norm) || null;
    const localCwd = proj?.path ? (norm.subdir ? path.join(proj.path, norm.subdir) : proj.path) : '';

    // 第一次让出（第一个 await）之前同步占住目录；同时来多个 open 只能成一个
    const dirKey = localCwd ? normDirKey(localCwd, platformName) : '';
    if (dirKey) {
      if (openingDirs.has(dirKey)) {
        throw fault(400, '同一个目录已经有会话正在回复，避免改动撞车，请等它结束或改用 dispatch 派单');
      }
      openingDirs.add(dirKey);
    }

    try {
      // 拒绝条件 3：节点会话或当前环境拿不到快照/开不了独立副本
      const caps = typeof code.capabilities === 'function'
        ? await code.capabilities({ env, cwd: localCwd, node: norm.node, project: norm.project })
        : null;
      if (!caps || !caps.snapshot || !caps.worktree) {
        throw fault(400, `${caps?.reason || '当前环境拿不到快照或开不了独立副本'}，不能走单跳，请改用 dispatch 派单`);
      }

      if (!proj || !proj.path) {
        throw fault(400, `本机节点上没有项目 ${norm.project}，请改用 dispatch 派单`);
      }

      // 拒绝条件 2：目录不是 git 仓库
      const isGit = typeof code.isGitRepo === 'function' ? await code.isGitRepo(localCwd) : false;
      if (!isGit) {
        throw fault(400, '目录不是 git 仓库，开不了独立副本，不能走单跳，请改用 dispatch 派单');
      }
      const gitOps = gitOpsFor(code);
      const gitCtx = await gitOps.inspect(localCwd);
      if (!gitCtx || !gitCtx.isGit || !gitCtx.gitTop || !gitCtx.gitCommonDir) {
        throw fault(400, '目录不是 git 仓库，开不了独立副本，不能走单跳，请改用 dispatch 派单');
      }

      // 拒绝条件 4：带了 verify 但当前环境没有现成的路跑它（节点项目未登记该命令也算）
      if (verify) {
        const vc = typeof canVerify === 'function' ? await canVerify({ ...norm, localCwd }, verify) : { ok: false };
        if (!vc || !vc.ok) {
          throw fault(400, `${vc?.error || '当前环境没有现成的路能跑这条验收命令'}，不能走单跳，请改用 dispatch 派单`);
        }
      }

      // 拒绝条件 5：同一个目录已经有会话正在回复（含普通 Code 会话、本机节点会话、活动单跳）
      const busy = typeof code.hasActiveInDir === 'function' ? await code.hasActiveInDir(localCwd) : false;
      if (busy) {
        throw fault(400, '同一个目录已经有会话正在回复，避免改动撞车，请等它结束或改用 dispatch 派单');
      }

      const title = soloTitle(args.title, norm.prompt);
      const originTitle = title.startsWith(SOLO_TITLE_PREFIX) ? title.slice(SOLO_TITLE_PREFIX.length) : title;
      const turnId = 'st-' + crypto.randomUUID();
      const origin = {
        rawCwd: localCwd,
        realCwdPath: gitCtx.realRoot || realNative(localCwd),
        realCwd: normDirKey(gitCtx.realRoot || localCwd, platformName),
        gitTopPath: gitCtx.gitTop,
        gitTop: normDirKey(gitCtx.gitTop, platformName),
        gitCommonDir: normDirKey(gitCtx.gitCommonDir, platformName),
        prefix: gitCtx.prefix || '',
        ...(gitCtx.ext && { ext: true }), // 外置存底的文件夹：gitCommonDir 是存底仓库
        baseCommit: '',
        projectPath: normDirKey(proj.path, platformName),
        forkRoot: '',
        forkCwd: '',
      };
      const soloState = {
        state: 'running',
        stage: '',
        reason: '',
        reasonCode: '',
        failReason: '',
        failCode: '',
        verify,
        verifyResult: null,
        result: null,
        fileCount: null,
        bringFiles: null,
        job: '',
        jobCancelled: false,
        turn: 1,
        turnId,
        origin,
        openedAt: now(),
        finishedAt: 0,
        node: norm.node,
        project: norm.project,
        subdir: norm.subdir,
        cwd: norm.cwd,
        model: norm.model,
        effort: norm.effort,
        via: String(ctx.via || 'Claude 终端 / 工作台').slice(0, 30),
        originTitle,
      };

      const r = await code.open({
        env,
        cwd: localCwd,
        executor: norm.executor,
        model: norm.model,
        effort: norm.effort,
        permMode: norm.permMode,
        text: norm.prompt,
        title,
        lane: 'solo',
        chat,
        solo: soloState,
      });
      return {
        id: r.id,
        title: r.title,
        executor: norm.executor,
        model: norm.model,
        permMode: r.permMode || norm.permMode,
        ...(r.permNote && { permNote: r.permNote }),
      };
    } finally {
      if (dirKey) openingDirs.delete(dirKey);
    }
  }

  async function runTurnCheck(ev) {
    const code = getCode?.();
    if (!code || !ev?.sessionId) return;
    const s = await code.get(ev.sessionId);
    if (!isSoloSession(s) || s.solo.state !== 'running') return;
    if (ev.soloTurnId !== s.solo.turnId) return;
    const turn = findSoloTurn(s);
    if (!turn) return;

    const ac = new AbortController();
    const checkEntry = { session: s, abort: () => ac.abort(), cancelled: false, verifyPromise: null };
    activeChecks.set(s.id, checkEntry);

    const isAliveSync = () => {
      if (checkEntry.cancelled || ac.signal.aborted || s.solo?._deleted) return false;
      if (typeof code.isLive === 'function') return code.isLive(s.id, s);
      return true;
    };

    const ensureAlive = async () => {
      if (!isAliveSync()) {
        await recordStoppedUsage(s);
        return false;
      }
      if (typeof code.isLive !== 'function') {
        const cur = await code.get(s.id);
        if (cur !== s) {
          checkEntry.cancelled = true;
          s.solo._deleted = true;
          await recordStoppedUsage(s);
          return false;
        }
      }
      return true;
    };

    // 每一步先落盘，失败重试几次；若会话已删除立即退出不写盘；仍失败则内存记 stuck + 写日志和终态用量
    const persistStep = async (failContext = {}) => {
      const delays = Array.isArray(saveRetryMs) ? saveRetryMs : [50, 150];
      let lastErr = null;
      for (let attempt = 0; attempt <= delays.length; attempt++) {
        if (!(await ensureAlive())) return { ok: false, deleted: true };
        try {
          await code.save(s);
          return { ok: true };
        } catch (err) {
          if (err?.code === 'SESSION_DELETED' || !(await ensureAlive())) {
            return { ok: false, deleted: true };
          }
          lastErr = err;
          if (attempt < delays.length) await sleep(delays[attempt]);
        }
      }
      // 存盘异常都是系统异常：原因里只写类别和错误码，原文只进日志
      const errCode = typeof lastErr?.code === 'string' && /^E[A-Z0-9]+$/.test(lastErr.code) ? lastErr.code : '';
      const errMsg = errCode ? `存盘出错（${errCode}）` : '存盘出错';
      console.error('[flow-solo] 单跳存盘失败：', s.id, lastErr?.message || lastErr);
      s.solo.state = 'stuck';
      s.solo.stage = '';
      if (failContext.job) s.solo.job = failContext.job;
      s.solo.reasonCode = failContext.reasonCode || 'failed';
      s.solo.reason = failContext.reasonPrefix
        ? `${failContext.reasonPrefix}：${errMsg}`
        : `会话存盘失败，已停下处理：${errMsg}`;
      s.solo.finishedAt = now();
      await recordUsageOnce(s, s.solo.finishedAt);
      return { ok: false, deleted: false, err: lastErr };
    };

    const freezeResult = (displayFiles, fullCount) => {
      const count = typeof fullCount === 'number'
        ? fullCount
        : (typeof s.solo.fileCount === 'number'
          ? s.solo.fileCount
          : (Array.isArray(displayFiles) ? displayFiles.length : 0));
      s.solo.fileCount = count;
      s.solo.result = {
        reply: extractSoloReply(s),
        files: Array.isArray(displayFiles) ? displayFiles : [],
        fileCount: count,
        verifyResult: s.solo.verifyResult ? { ...s.solo.verifyResult } : null,
      };
    };

    const finish = async (state, { reason = '', reasonCode = '', job = '', saveFailCode, saveFailPrefix } = {}) => {
      if (!(await ensureAlive())) return false;
      s.solo.state = state;
      s.solo.stage = '';
      s.solo.reason = reason;
      s.solo.reasonCode = reasonCode;
      if (job) s.solo.job = job;
      s.solo.finishedAt = now();
      const saved = await persistStep({
        reasonCode: saveFailCode || (state === 'stuck' && reasonCode ? reasonCode : (state === 'escalated' ? 'dispatch' : 'failed')),
        reasonPrefix: saveFailPrefix || (job ? `已改派成任务单 ${job}，但会话存盘失败` : '会话存盘失败，已停下处理'),
        job,
      });
      if (!saved.ok) return false;
      await recordUsageOnce(s, s.solo.finishedAt);
      return true;
    };

    const gitOps = gitOpsFor(code);
    const userInterrupted = () => !isAliveSync() || hasLaterUserActivity(s);
    // 带回 / 改派占用：从切到这个阶段一直占到写完终态、清完副本，期间发消息、删会话都回 409
    let busyHeld = false;
    const holdBusy = (kind) => {
      if (typeof code.beginBring !== 'function') return true;
      if (busyHeld) return true;
      busyHeld = Boolean(code.beginBring(s.id, s, kind));
      return busyHeld;
    };
    const releaseBusy = () => {
      if (busyHeld && typeof code.endBring === 'function') code.endBring(s.id);
      busyHeld = false;
    };
    // 占不上（会话正在删除）：会话还在就停在 stuck，不留半截 checking；删成了就按删除结算
    const busyRefused = async () => {
      if (!(await ensureAlive())) return;
      await finish('stuck', { reason: '检查中途有人删这个会话，改动留在副本里，没有带回', reasonCode: 'busy' });
    };
    const dropCopySafe = async () => {
      if (typeof code.dropCopy === 'function') {
        await code.dropCopy(s).catch((err) => {
          console.warn('[flow-solo] 清理单跳副本失败：', s.id, err?.message || err);
        });
      }
    };

    const origin = s.solo.origin || {};
    const baseCommit = s.forkOf?.commit || origin.baseCommit || s.baseCommit || '';
    const forkRoot = s.forkOf?.root || origin.forkRoot || s.cwd;
    const forkCwd = s.cwd;

    // 核对原目录身份（真实路径、仓库根、git-common-dir、相对前缀、base 提交与项目登记；任何一项查不到也算对不上）
    const verifyOriginIdentity = async () => {
      const checkTarget = origin.rawCwd || s.forkOf?.cwd || origin.realCwdPath || '';
      if (!checkTarget || !origin.realCwd || !origin.gitTop || !origin.gitCommonDir || !SHA_RE.test(String(baseCommit || ''))) {
        return { ok: false };
      }
      if (!fs.existsSync(checkTarget)) return { ok: false };
      if (normDirKey(checkTarget, platformName) !== origin.realCwd) return { ok: false };
      const gitCtx = await gitOps.inspect(checkTarget).catch(() => null);
      if (!gitCtx || !gitCtx.isGit || !gitCtx.realRoot || !gitCtx.gitTop || !gitCtx.gitCommonDir) {
        return { ok: false };
      }
      if (normDirKey(gitCtx.realRoot, platformName) !== origin.realCwd) return { ok: false };
      if (normDirKey(gitCtx.gitTop, platformName) !== origin.gitTop) return { ok: false };
      if (normDirKey(gitCtx.gitCommonDir, platformName) !== origin.gitCommonDir) return { ok: false };
      if ((gitCtx.prefix || '') !== (origin.prefix || '')) return { ok: false };
      const hasBase = await gitOps.hasCommit(gitCtx.gitTop, baseCommit);
      if (!hasBase) return { ok: false };
      if (origin.projectPath && (s.solo.node || s.solo.project)) {
        const proj = resolveProject?.({ node: s.solo.node, project: s.solo.project }) || null;
        if (!proj || !proj.path) return { ok: false };
        if (normDirKey(proj.path, platformName) !== origin.projectPath) return { ok: false };
        const expectedSub = s.solo.subdir ? path.join(proj.path, s.solo.subdir) : proj.path;
        if (!fs.existsSync(expectedSub) || normDirKey(expectedSub, platformName) !== origin.realCwd) {
          return { ok: false };
        }
      }
      return { ok: true, gitCtx };
    };

    // 把副本拍成快照提交，从 base 到这份快照算完整清单（不过滤私有路径）；红线、超量、带回都只认这份快照。
    // 一拿到清单立刻记下完整文件数（之后会话被删、记 stopped 时也是完整数量）
    const computeForkDiff = async () => {
      if (!forkRoot || !SHA_RE.test(String(baseCommit || ''))) return null;
      try {
        const snap = await gitOps.snapshotFork({ forkRoot, baseCommit, sessionId: s.id });
        if (!snap || !SHA_RE.test(String(snap.commit || '')) || !Array.isArray(snap.files)) return null;
        if (snap.files.some(f => !f || typeof f.path !== 'string' || !f.path)) return null;
        const files = snap.files.map((f) => ({
          st: ['A', 'D', 'M'].includes(f.st) ? f.st : 'M',
          path: f.path,
          ...(f.from && { from: f.from }),
          ...(f.mode && { mode: f.mode }),
          add: Number(f.add) || 0,
          del: Number(f.del) || 0,
          bin: Boolean(f.bin),
        }));
        s.solo.fileCount = files.length;
        return { commit: snap.commit, files };
      } catch (err) {
        console.warn('[flow-solo] 副本拍快照失败：', s.id, err?.message || err);
        return null;
      }
    };

    const toDisplayFiles = (repoFiles) => {
      const prefix = origin.prefix || '';
      const mapped = (Array.isArray(repoFiles) ? repoFiles : []).map((f) => ({
        ...f,
        path: (prefix ? fromRepoRel(f.path, prefix) : f.path) || f.path,
      }));
      return filterDisplayFiles(mapped);
    };

    try {
      // 1. 这一轮是用户点的停止：记 stopped，什么都不做
      if (turn.status === 'stopped') {
        const bestEffort = (await computeForkDiff())?.files || null;
        const count = bestEffort ? bestEffort.length : (Array.isArray(turn.changedFiles) ? turn.changedFiles.length : 0);
        const disp = bestEffort ? toDisplayFiles(bestEffort) : filterDisplayFiles(turn.changedFiles || []);
        freezeResult(disp, count);
        await finish('stopped');
        return;
      }

      // 进入检查阶段：先落盘
      s.solo.state = 'checking';
      s.solo.stage = 'checking';
      if (!(await persistStep({ reasonCode: 'failed', reasonPrefix: '进入检查前会话存盘失败（改动留在副本里，没有带回）' })).ok) return;

      if (hasLaterUserActivity(s)) {
        freezeResult(filterDisplayFiles(turn.changedFiles || []), Array.isArray(turn.changedFiles) ? turn.changedFiles.length : 0);
        await finish('stuck', { reason: USER_TAKEOVER_REASON, reasonCode: 'busy' });
        return;
      }

      // 检查开始的这一刻把副本拍成快照：清单、红线、超量、带回都用它；验收命令事后对副本的改动一概不带回
      const checkSnap = await computeForkDiff();
      const fullFiles = checkSnap ? checkSnap.files : null;
      if (checkSnap) s.solo.checkCommit = checkSnap.commit;
      if (!(await ensureAlive())) return;
      const displayFiles = fullFiles ? toDisplayFiles(fullFiles) : filterDisplayFiles(turn.changedFiles || []);
      const fullFileCount = fullFiles ? fullFiles.length : (Array.isArray(turn.changedFiles) ? turn.changedFiles.length : 0);

      let checkFail = null;

      // 2. 没跑完（失败、断开或被中断）
      if (turn.status !== 'completed') {
        checkFail = { reasonCode: 'failed', reason: '执行者没跑完' };
      }
      // 3. 改动清单算不出
      else if (!fullFiles) {
        checkFail = { reasonCode: 'files', reason: '拿不到可靠的改动清单' };
      }
      // 4. 红线（只用原目录仓库的本机规则，读不出来按碰红线）
      else {
        const idForRed = await verifyOriginIdentity();
        if (!(await ensureAlive())) return;
        if (hasLaterUserActivity(s)) {
          freezeResult(displayFiles, fullFileCount);
          await finish('stuck', { reason: USER_TAKEOVER_REASON, reasonCode: 'busy' });
          return;
        }
        if (!idForRed.ok) {
          freezeResult(displayFiles, fullFileCount);
          await finish('stuck', { reason: DIR_CHANGED_REASON, reasonCode: 'conflict' });
          return;
        }
        const redHit = checkRedlines({
          cwd: idForRed.gitCtx.realRoot,
          home: HOME,
          files: fullFiles,
          gitTop: idForRed.gitCtx.gitTop,
          repoRelative: true,
          platformName,
        });
        if (redHit.hit) {
          checkFail = { reasonCode: 'redline', reason: redHit.reason };
        }
      }

      // 5. 超量（按完整差异算）
      if (!checkFail) {
        const sz = checkSize(fullFiles);
        if (sz.hit) {
          checkFail = { reasonCode: 'size', reason: sz.reason };
        }
      }

      // 与普通写单共用完整的文件风险表。验收可能耗时数分钟，带回前再读一次测试锁。
      const checkFiles = () => {
        if (checkFail || !fullFiles.length) return;
        const risk = soloRisk(fullFiles, platformName, mergeOptions(s.solo, fullFiles));
        if (risk) checkFail = { reasonCode: 'redline', reason: risk };
      };
      checkFiles();

      // 6. 带了 verify：在独立副本里跑，最长 10 分钟
      if (!checkFail && s.solo.verify) {
        s.solo.stage = 'verifying';
        if (!(await persistStep({ reasonCode: 'failed', reasonPrefix: '开始验收前会话存盘失败（改动留在副本里，没有带回）' })).ok) return;

        if (!(await ensureAlive())) return;
        if (hasLaterUserActivity(s)) {
          freezeResult(displayFiles, fullFileCount);
          await finish('stuck', { reason: USER_TAKEOVER_REASON, reasonCode: 'busy' });
          return;
        }
        const idBeforeVerify = await verifyOriginIdentity();
        if (!(await ensureAlive())) return;
        if (hasLaterUserActivity(s)) {
          freezeResult(displayFiles, fullFileCount);
          await finish('stuck', { reason: USER_TAKEOVER_REASON, reasonCode: 'busy' });
          return;
        }
        if (!idBeforeVerify.ok) {
          freezeResult(displayFiles, fullFileCount);
          await finish('stuck', { reason: DIR_CHANGED_REASON, reasonCode: 'conflict' });
          return;
        }

        const target = {
          node: s.solo.node,
          project: s.solo.project,
          subdir: s.solo.subdir || '',
          cwd: s.solo.cwd || forkCwd,
          localCwd: origin.realCwdPath || forkCwd,
          forkCwd,
          forkRoot,
        };
        let vr;
        const verifyPromise = Promise.resolve().then(() => runVerify(target, s.solo.verify, verifyMs, userInterrupted, ac.signal));
        checkEntry.verifyPromise = verifyPromise.catch(() => { /* 删除等待时忽略验收异常 */ });
        try {
          vr = await verifyPromise;
        } catch (err) {
          vr = { ok: false, code: null, timedOut: false, out: String(err?.message || '') };
        } finally {
          checkEntry.verifyPromise = null;
        }
        if (!(await ensureAlive())) return;

        if (vr?.yielded || hasLaterUserActivity(s)) {
          freezeResult(displayFiles, fullFileCount);
          await finish('stuck', { reason: USER_TAKEOVER_REASON, reasonCode: 'busy' });
          return;
        }

        s.solo.verifyResult = {
          ok: Boolean(vr?.ok),
          code: Number.isInteger(vr?.code) ? vr.code : null,
          ...(vr?.timedOut && { timedOut: true }),
          ...(vr?.out && { out: String(vr.out).slice(-1500) }),
        };
        if (!vr?.ok) {
          checkFail = {
            reasonCode: 'verify',
            reason: vr?.timedOut
              ? '验收没过（超时）'
              : (Number.isInteger(vr?.code) ? `验收没过（退出码 ${vr.code}）` : '验收没过'),
          };
        }
        checkFiles();
      }

      if (!(await ensureAlive())) return;
      if (hasLaterUserActivity(s)) {
        freezeResult(displayFiles, fullFileCount);
        await finish('stuck', { reason: USER_TAKEOVER_REASON, reasonCode: 'busy' });
        return;
      }

      freezeResult(displayFiles, fullFileCount);

      // ---- 4. 带回（仅在检查全过时） ----
      if (!checkFail) {
        const idBeforeBring = await verifyOriginIdentity();
        if (!(await ensureAlive())) return;
        if (hasLaterUserActivity(s)) {
          await finish('stuck', { reason: USER_TAKEOVER_REASON, reasonCode: 'busy' });
          return;
        }
        if (!idBeforeBring.ok) {
          await finish('stuck', { reason: DIR_CHANGED_REASON, reasonCode: 'conflict' });
          return;
        }

        // 无改动时直接 done 并删副本
        if (!fullFiles.length) {
          if (!holdBusy('bringing')) {
            await busyRefused();
            return;
          }
          const ok = await finish('done');
          if (ok) await dropCopySafe();
          return;
        }

        // 先落盘进入 bringing 阶段（记下带回文件清单供重启核对）
        s.solo.stage = 'bringing';
        s.solo.bringFiles = fullFiles.map((f) => f.path);
        if (!(await persistStep({ reasonCode: 'failed', reasonPrefix: '带回前会话存盘失败（改动留在副本里，没有带回）' })).ok) return;

        // 写盘返回后再同步核对存活、用户接管和原目录身份
        if (!(await ensureAlive())) return;
        if (hasLaterUserActivity(s)) {
          s.solo.bringFiles = null;
          await finish('stuck', { reason: USER_TAKEOVER_REASON, reasonCode: 'busy' });
          return;
        }
        const idAfterSave = await verifyOriginIdentity();
        if (!(await ensureAlive())) return;
        if (hasLaterUserActivity(s)) {
          s.solo.bringFiles = null;
          await finish('stuck', { reason: USER_TAKEOVER_REASON, reasonCode: 'busy' });
          return;
        }
        if (!idAfterSave.ok) {
          s.solo.bringFiles = null;
          await finish('stuck', { reason: DIR_CHANGED_REASON, reasonCode: 'conflict' });
          return;
        }

        checkFiles();
        if (checkFail) {
          s.solo.bringFiles = null;
          await finish('stuck', checkFail);
          return;
        }
        if (!holdBusy('bringing')) {
          s.solo.bringFiles = null;
          await busyRefused();
          return;
        }
        const bringRes = await bringBackFiles({
            origGitTop: idAfterSave.gitCtx.gitTop,
            baseCommit,
            snapCommit: checkSnap.commit,
            files: fullFiles,
            gitOps,
            platformName,
            fsOps,
            shouldAbort: () => hasLaterUserActivity(s),
            checkIdentity: async () => (await verifyOriginIdentity()).ok,
          });

        s.solo.bringFiles = null;
        if (!bringRes.ok) {
          if (bringRes.phase === 'precheck') {
            const cList = formatPathList(bringRes.conflicts, { max: MAX_CONFLICT_FILES });
            const hasVisible = bringRes.conflicts.some((p) => !actions.isPrivatePath(p));
            const reason = hasVisible
              ? `原目录里这几个文件开跑后被别处改过：${cList}，改动留在副本里，可以在 Code 页点『带回原目录』或交给任务单`
              : `原目录里有 ${bringRes.conflicts.length} 个文件开跑后被别处改过，改动留在副本里，可以在 Code 页点『带回原目录』或交给任务单`;
            await finish('stuck', { reason, reasonCode: 'conflict' });
            return;
          }
          if (bringRes.phase === 'aborted') {
            if (bringRes.notRolledBack?.length) {
              const reason = `带回中途你接着聊了，已停下带回；已写回原样：${formatPathList(bringRes.rolledBack)}；未写回：${formatPathList(bringRes.notRolledBack)}；请人工核对，改动留在副本里`;
              await finish('stuck', { reason, reasonCode: 'conflict' });
            } else {
              await finish('stuck', { reason: USER_TAKEOVER_REASON, reasonCode: 'busy' });
            }
            return;
          }
          if (bringRes.phase === 'identity') {
            const detail = bringRes.writtenCount > 0
              ? `；已写回原样：${formatPathList(bringRes.rolledBack)}；未写回：${formatPathList(bringRes.notRolledBack)}`
              : '';
            await finish('stuck', { reason: `${DIR_CHANGED_REASON}${detail}`, reasonCode: 'conflict' });
            return;
          }
          if (bringRes.phase === 'write-conflict' && bringRes.writtenCount === 0) {
            const cList = formatPathList([bringRes.failedPath], { max: MAX_CONFLICT_FILES });
            const hasVisible = !actions.isPrivatePath(bringRes.failedPath);
            const reason = hasVisible
              ? `原目录里这几个文件开跑后被别处改过：${cList}，改动留在副本里，可以在 Code 页点『带回原目录』或交给任务单`
              : '原目录里有 1 个文件开跑后被别处改过，改动留在副本里，可以在 Code 页点『带回原目录』或交给任务单';
            await finish('stuck', { reason, reasonCode: 'conflict' });
            return;
          }
          const failedLabel = formatSinglePath(bringRes.failedPath);
          const failWhy = bringRes.phase === 'write-conflict' ? '开跑后被别处改过' : (bringRes.error || '写入失败');
          const rbText = bringRes.writtenCount > 0
            ? `；已写回原样：${formatPathList(bringRes.rolledBack)}；未写回：${formatPathList(bringRes.notRolledBack)}`
            : '；还没有改动写入原目录';
          const reason = `带回文件失败（${failedLabel}：${failWhy}）${rbText}；改动留在副本里，可以在 Code 页点『带回原目录』或交给任务单`;
          await finish('stuck', { reason, reasonCode: 'conflict' });
          return;
        }

        const doneSaved = await finish('done', { saveFailPrefix: '改动已带回原目录，但会话存盘失败' });
        if (doneSaved) await dropCopySafe();
        return;
      }

      // ---- 5. 改派（原目录从头到尾未动，直接派正常写单） ----
      const idBeforeDispatch = await verifyOriginIdentity();
      if (!(await ensureAlive())) return;
      if (hasLaterUserActivity(s)) {
        await finish('stuck', { reason: USER_TAKEOVER_REASON, reasonCode: 'busy' });
        return;
      }
      if (!idBeforeDispatch.ok) {
        await finish('stuck', { reason: DIR_CHANGED_DISPATCH_REASON, reasonCode: 'conflict' });
        return;
      }

      // 派单前先占住（改派中发消息、删会话回 409），再落盘
      if (!holdBusy('dispatching')) {
        await busyRefused();
        return;
      }
      s.solo.failReason = checkFail.reason;
      s.solo.failCode = checkFail.reasonCode;
      s.solo.stage = 'dispatching';
      if (!(await persistStep({ reasonCode: 'dispatch', reasonPrefix: '派单前会话存盘失败，没有改派（改动留在副本里）' })).ok) return;

      // 落盘返回后再核对存活、用户接管与原目录身份
      if (!(await ensureAlive())) return;
      if (hasLaterUserActivity(s)) {
        await finish('stuck', { reason: USER_TAKEOVER_REASON, reasonCode: 'busy' });
        return;
      }
      const idAfterSaveDispatch = await verifyOriginIdentity();
      if (!(await ensureAlive())) return;
      if (hasLaterUserActivity(s)) {
        await finish('stuck', { reason: USER_TAKEOVER_REASON, reasonCode: 'busy' });
        return;
      }
      if (!idAfterSaveDispatch.ok) {
        await finish('stuck', { reason: DIR_CHANGED_DISPATCH_REASON, reasonCode: 'conflict' });
        return;
      }

      const origPrompt = extractSoloPrompt(s);
      const escalatedPrompt = `${origPrompt}\n\n（这件事先走了单跳没做成，原因：${checkFail.reason}。原目录未改动，请从头做。）`;
      const openDir = origin.realCwdPath || origin.rawCwd || s.forkOf?.cwd || s.cwd;
      // 外置存底的文件夹：派单那边只认文件夹本身（它不按存底核对仓库，上面已按存底核过一遍）
      const fixedTarget = {
        realCwd: origin.realCwd,
        ...(!origin.ext && { gitTop: origin.gitTop, gitCommonDir: origin.gitCommonDir, prefix: origin.prefix || '' }),
        projectPath: origin.projectPath || '',
        project: s.solo.project || '',
        subdir: s.solo.subdir || '',
      };
      const jobFields = {
        executor: s.executor,
        model: s.solo.model || s.pick || '',
        effort: s.solo.effort || s.effort || '',
        ...(s.solo.node ? {
          node: s.solo.node,
          project: s.solo.project,
          ...(s.solo.subdir && { subdir: s.solo.subdir }),
        } : {}),
        cwd: openDir,
        mode: 'write',
        batch: false,
        ...(s.solo.verify ? { verify: s.solo.verify } : {}),
        from: 'claude',
        chat: s.chat,
        via: s.solo.via || 'Claude 终端 / 工作台',
        title: s.solo.originTitle || String(s.title || '').replace(/^单跳：/, '') || origPrompt.split(/\r?\n/)[0].slice(0, 40),
        prompt: escalatedPrompt,
      };

      const existing = normalizeJobList(findSoloJobs, findSoloJob, s.id);
      let created = existing.length === 1 ? existing[0] : null;
      if (!created) {
        try {
          created = await createJob(jobFields, {
            soloFrom: s.id,
            fixedTarget,
          });
        } catch (err) {
          console.warn('[flow-solo] 改派建单失败：', s.id, err?.message || err);
          if (err?.code === 'SOLO_DIR_CHANGED') {
            await finish('stuck', { reason: DIR_CHANGED_DISPATCH_REASON, reasonCode: 'conflict' });
            return;
          }
          await finish('stuck', {
            reason: `单跳没做成，改派任务单被拒（${safeErrText(err)}）；改动留在副本里，原目录未改动`,
            reasonCode: 'dispatch',
          });
          return;
        }
      }
      // 建单返回后会话已被删除或被你接管：这张单立即撤掉（释放账号），不留没人要的改派单
      if (!isAliveSync() || hasLaterUserActivity(s)) {
        if (typeof withdrawJob === 'function') {
          await Promise.resolve()
            .then(() => withdrawJob(created.id, '单跳会话在改派时被删除或被接管，改派单已撤掉'))
            .catch((err) => console.warn('[flow-solo] 撤改派单失败：', created.id, err?.message || err));
        }
        if (!(await ensureAlive())) return;
        await finish('stuck', { reason: USER_TAKEOVER_REASON, reasonCode: 'busy' });
        return;
      }
      const escSaved = await finish('escalated', {
        reason: checkFail.reason,
        reasonCode: checkFail.reasonCode,
        job: created.id,
        saveFailCode: 'dispatch',
        saveFailPrefix: `已改派成任务单 ${created.id}，但会话存盘失败`,
      });
      if (escSaved) await dropCopySafe();
    } finally {
      releaseBusy();
      if (activeChecks.get(s.id) === checkEntry) activeChecks.delete(s.id);
    }
  }

  function onTurnEnded(ev) {
    if (!ev?.sessionId) return Promise.resolve();
    if (checking.has(ev.sessionId)) return checking.get(ev.sessionId);
    const task = runTurnCheck(ev).catch(async (err) => {
      console.error('[flow-solo] 单跳检查异常：', ev.sessionId, err?.message || err);
      const code = getCode?.();
      const s = code ? await code.get(ev.sessionId).catch(() => null) : null;
      if (isSoloSession(s) && !TERMINAL_STATES.has(s.solo.state) && !s.solo._deleted) {
        s.solo.state = 'stuck';
        s.solo.stage = '';
        s.solo.reasonCode = 'failed';
        s.solo.reason = `单跳检查异常：${safeErrText(err)}`;
        s.solo.finishedAt = now();
        await recordUsageOnce(s, s.solo.finishedAt);
      }
    }).finally(() => {
      if (checking.get(ev.sessionId) === task) checking.delete(ev.sessionId);
    });
    checking.set(ev.sessionId, task);
    return task;
  }

  async function peek(ctx = {}, args = {}) {
    if (ctx.source !== 'mcp') throw fault(403, '单跳仅限主控桥调用');
    const chat = typeof ctx.chat === 'string' ? ctx.chat.trim() : '';
    const id = typeof args?.id === 'string' ? args.id.trim() : '';
    if (!chat || chat.startsWith('terminal:') || !id) {
      return { unreadable: true, done: true, text: UNREADABLE };
    }
    const code = getCode?.();
    if (!code) return { unreadable: true, done: true, text: UNREADABLE };
    const s = await code.get(id);
    if (!isSoloSession(s) || s.chat !== chat) {
      return { unreadable: true, done: true, text: UNREADABLE };
    }
    const solo = s.solo;
    const waitingUser = solo.state === 'running' && Boolean(s.pendingApproval || s.pendingQuestion);
    const hasSavedResult = Boolean(solo.result && typeof solo.result === 'object');
    let reply = '';
    let files = [];
    let verifyResult = solo.verifyResult || null;
    if (solo.state === 'done' && hasSavedResult) {
      reply = String(solo.result.reply || '');
      files = Array.isArray(solo.result.files) ? solo.result.files : [];
      verifyResult = solo.result.verifyResult ?? verifyResult;
    }
    let jobCancelled = Boolean(solo.jobCancelled);
    if (solo.state === 'escalated' && solo.job && !jobCancelled) {
      const matched = normalizeJobList(findSoloJobs, findSoloJob, s.id).find((j) => j.id === solo.job);
      if (matched && matched.status === 'cancelled') jobCancelled = true;
    }
    const snapshot = {
      unreadable: false,
      id: s.id,
      state: solo.state,
      waitingUser,
      reason: solo.reason || '',
      job: solo.job || '',
      jobCancelled,
      verify: solo.verify || '',
      verifyResult,
      reply,
      files,
    };
    const done = TERMINAL_STATES.has(solo.state) || waitingUser;
    return {
      unreadable: false,
      done,
      state: solo.state,
      waitingUser,
      snapshot,
      text: formatWaitText(snapshot),
    };
  }

  async function recover() {
    const code = getCode?.();
    if (!code || typeof code.listSolo !== 'function') return 0;
    const list = await code.listSolo();
    const gitOps = gitOpsFor(code);
    let count = 0;
    for (const s of list || []) {
      const changed = await recoverSessionAsync(s, now(), {
        findSoloJobs,
        findSoloJob,
        gitOps,
        platformName,
        fsOps,
      });
      if (!changed) continue;
      count++;
      let saved = false;
      try {
        await code.save(s);
        saved = true;
      } catch (err) {
        console.error('[flow-solo] 单跳重启恢复存盘失败：', s.id, err?.message || err);
      }
      await recordUsageOnce(s, s.solo.finishedAt);
      // 认回了改派单并且终态已存好：和正常改派成功一样把副本清掉（改派单从原目录从头做，副本没用了）
      if (saved && s.solo.state === 'escalated' && s.solo.job && s.forkOf && typeof code.dropCopy === 'function') {
        await code.dropCopy(s).catch((err) => {
          console.warn('[flow-solo] 重启后清理单跳副本失败：', s.id, err?.message || err);
        });
      }
    }
    return count;
  }

  return {
    open,
    onTurnEnded,
    onSessionDeleted,
    peek,
    recover,
    whenIdle: (id) => checking.get(id) || Promise.resolve(),
  };
}

module.exports = {
  MAX_FILES,
  MAX_LINES,
  VERIFY_MS,
  WAIT_DEFAULT_SECS,
  WAIT_MIN_SECS,
  WAIT_MAX_SECS,
  MAX_REPLY_CHARS,
  MAX_WAIT_FILES,
  MAX_CONFLICT_FILES,
  SOLO_TITLE_PREFIX,
  UNREADABLE,
  TERMINAL_STATES,
  REASON_CODES,
  DIR_CHANGED_REASON,
  DIR_CHANGED_DISPATCH_REASON,
  FIXED_TARGET_CHANGED_REASON,
  USER_TAKEOVER_REASON,
  BRINGING_DELETE_MSG,
  DISPATCHING_DELETE_MSG,
  BRINGING_SEND_MSG,
  DISPATCHING_SEND_MSG,
  SOLO_BRING_BACK_BUSY_MSG,
  bringFileMode,
  safeErrText,
  SOLO_EXECS,
  SOLO_PERMS,
  SOLO_TOOL,
  SOLO_INSTRUCTIONS,
  normDirKey,
  inspectGitSync,
  assertFixedTarget,
  clampSeconds,
  soloTitle,
  isSoloSession,
  isSoloTargetTurn,
  findSoloTurn,
  hasLaterUserActivity,
  filterDisplayFiles,
  formatPathList,
  safeRelPath,
  readDiskState,
  statesEqual,
  makeGitOps,
  makeDefaultFsOps,
  bringBackFiles,
  checkRedlines,
  checkSize,
  runCopyVerify,
  usageRecord,
  hasRecordedSoloUsage,
  recordUsageDedup,
  recoverSession,
  recoverSessionAsync,
  formatWaitText,
  makeSolo,
};
