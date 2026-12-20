'use strict';
// ============================================================================
// 回环「Code 模式」会话后端（CM-A 本机 + CM-B 节点通道，零依赖）：
//   - 独立存储：<CONF_DIR>/flow/code-sessions/<id>.json（每会话一文件，最多保留 200 个）
//   - 复用 remote/code-driver.js：Claude / 反重力 / Codex 三家驱动与四档权限映射
//   - CM-B 节点会话：沿用同一套 /flow/code/* 接口，按 env='node:<name>' 区分；
//     通过节点拉取通道（/node/poll、/node/events、/node/result、/node/code-context、/node/code-read）收发
//   - 掉线标「节点断开」保留历史与 sid；重连后在则续接，不在则回「上下文已丢，从新对话开始」
//   - 批准 / 提问挂起绝不超时放行；落盘前重读合并，坏文件报 503 且绝不覆盖
//   - 写操作认控制台窗口和配对手机，手机另按动作、字段和当前会话核对；节点令牌只认自己领到的会话
// ============================================================================
const childProcess = require('node:child_process');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { INTERACTIVE_STALE_MS } = require('./flow-acct-cost.js');
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');

const platform = require('./platform/index.js');
const proto = require('./node-proto.js');
const { safeSlot } = proto;
const codeView = require('./code-view.js');
const codeBase = require('./code-base.js'); // N1：非 Git 文件夹开聊前自动认子项目 + 存底
const writeGate = require('./code-write-gate.js'); // 存底不卡对话 B：先开聊，第一次写之前才等存底
const { readJson: readJsonFile, writeJson: writeJsonFile } = require('./jsonfile.js');
const snapStore = require('./snap-store.js'); // 存底不卡对话 F：外置存底（会话记在 s.store）
const snapBig = require('./snap-big.js'); // 存底不卡对话 J3 / J4：大文件硬链接兜底、按文件记原样
const snapIdle = require('./snap-idle.js'); // 存底不卡对话 D：预存、空闲刷新（后台队列，全局同时最多 1 个）
const codeFork = require('./code-fork.js');
const picker = require('./flow-chat-pick.js');
const flowSolo = require('./flow-solo.js');
const { redactStyle } = require('./flow-private-output.js');
const { DANGER_BASH, SECRET_PATH, RISKY, SUDO_FIREWALL, phoneCommandBlock, phonePathBlock } = require('./flow-allow.js');
const {
  createCodeDriver,
  waitStartup,
  DRIVERS,
  VALID_PERM_MODES,
  FORBIDDEN_PERM_MODES,
  NON_CLAUDE_BREAKDOWN_REASON,
  IMAGE_EXT_RE,
  classifyTool,
  stepExtras,
  extractFilePath,
  hasPathExpansion,
  isPathInsideCwd,
  relToCwd,
  parseContextReport,
  parseContextBreakdown,
  parseAgyHelpModes,
  defaultContextMax,
  isExecSpec,
  dirExists,
} = require('./code-driver.js');

const MAX_SESSIONS = 200;
const MAX_MSGS = 1000;
const MAX_TURNS = 200;
const DETAILED_TURNS = 30;
const MAX_STEPS_PER_TURN = 200;
const STEP_ID_RE = /^[\w.:-]{1,120}$/;
const STEP_OUTPUT_MAX = 3000;               // 单步输出最多存这么多字（掐头留尾）
const STEP_OUTPUT_TURN_BUDGET = 120000;     // 一轮所有步骤输出合计上限

function clipOutput(text) {
  const t = String(text || '').replace(/\r\n/g, '\n');
  if (t.length <= STEP_OUTPUT_MAX) return t;
  const head = t.slice(0, 1800), tail = t.slice(-1000);
  return head + '\n…（中间省略 ' + (t.length - 2800) + ' 字）…\n' + tail;
}
const QUEUE_MAX = 10;
const IMG_MAX = 5 * 1024 * 1024;
const IMG_STAGE_TTL = 60 * 60 * 1000;
const IMG_STAGE_COUNT = 64, IMG_STAGE_BYTES = 64 * 1024 * 1024;
const IMG_AID_RE = /^im-[0-9a-f]{16}$/;
const IMG_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
// 按文件头认格式，不信浏览器报的类型
function sniffImage(buf) {
  if (buf.length >= 8 && buf.readUInt32BE(0) === 0x89504e47) return 'image/png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 6 && /^GIF8[79]a$/.test(buf.subarray(0, 6).toString('latin1'))) return 'image/gif';
  if (buf.length >= 12 && buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return '';
}
const MAX_TEXT_LEN = 40000;
const SID_OK = /^[\w-]{1,128}$/;
const MAX_MSG_STORE_LEN = 100000;
const MAX_SESSION_EVENTS = 200;
const TRANSIENT_IO_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const DEFAULT_WRITE_BACKOFF_MS = [30, 60, 120, 200, 350, 500, 750, 1000, 1200];
const SESSION_ID_RE = /^cs[a-zA-Z0-9_-]{6,64}$/;
const NODE_NAME_RE = /^[\w.-]{1,40}$/;

const fault = (status, message, extra) => Object.assign(new Error(message), { status, ...extra });
const pcOnly = (message = '这一步要到电脑上做') => { throw fault(403, message, { code: 'pc_only' }); };
const MODES = ['plan', 'ask', 'auto-edit', 'auto'];
const noWider = (target, limit) => MODES.includes(target) && MODES.indexOf(target) <= MODES.indexOf(limit);
const beforePlan = s => MODES.includes(s.beforePlanMode) && s.beforePlanMode !== 'plan' ? s.beforePlanMode : 'ask';
function changeMode(s, mode) {
  // 同一计划反复修改仍从第一次进计划算，排队时等真正开始执行才记。
  if (mode === 'plan' && s.permMode !== 'plan') s.beforePlanMode = s.permMode || 'ask';
  if (mode !== 'plan') s.beforePlanMode = null;
  s.permMode = mode;
}

// 手机只保留少量最近详情的指纹，不在内存里再留一份消息和工具输出。序号、upd 相同的行也可能原地改过。
const digest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('base64url');
function rowDelta(before, after, row) {
  if (before.length === after.length && after.every((h, i) => h === before[i])) return undefined;
  // 未变的连续行用 [原起点, 行数] 表示。窗口向前滚、回退、步骤被裁剪时同样适用。
  const old = new Map(before.map((h, i) => [h, i])), result = [];
  for (const [i, h] of after.entries()) {
    const at = old.get(h), last = result.at(-1);
    if (at === undefined) result.push(row(i));
    else if (Array.isArray(last) && last[0] + last[1] === at) last[1]++;
    else result.push([at, 1]);
  }
  return result;
}

function detailSince(detail, since, history) {
  const { msgs, turns, ...fields } = detail;
  const state = {
    id: detail.id,
    fields: Object.fromEntries(Object.keys(fields).filter(k => fields[k] !== undefined).map(k => [k, digest(fields[k])])),
    msgs: msgs.map(digest),
    turns: turns.map(({ steps, ...turn }) => {
      const hashes = steps.map(digest);
      return { n: turn.n, hash: digest([turn, hashes]), steps: hashes };
    }),
  };
  const cursor = digest(state);
  const old = history.get(since);
  history.delete(cursor);
  history.set(cursor, state);
  if (history.size > 12) history.delete(history.keys().next().value);
  if (old?.id !== detail.id) return { ...detail, cursor }; // 首次、重启、旧游标失效或切过会话
  const delta = {};
  if (cursor !== since) {
    delta.set = Object.fromEntries(Object.keys(state.fields).filter(k => state.fields[k] !== old.fields[k]).map(k => [k, fields[k]]));
    delta.unset = Object.keys(old.fields).filter(k => !Object.hasOwn(state.fields, k));
    delta.msgs = rowDelta(old.msgs, state.msgs, i => msgs[i]);
    const prior = new Map(old.turns.map(t => [t.n, t]));
    delta.turns = rowDelta(old.turns.map(t => t.hash), state.turns.map(t => t.hash), i => {
      const turn = turns[i], prev = prior.get(turn.n);
      return prev ? { ...turn, steps: rowDelta(prev.steps, state.turns[i].steps, j => turn.steps[j]) } : turn;
    });
  }
  return { id: detail.id, since, cursor, delta };
}

function sleepAsync(ms) {
  if (!(ms > 0)) return Promise.resolve();
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function parseSessionJson(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw fault(503, '会话文件已损坏，已暂停操作以防覆盖数据');
  }
  if (!data || typeof data !== 'object' || Array.isArray(data) || typeof data.id !== 'string' || !Array.isArray(data.msgs)) {
    throw fault(503, '会话文件结构损坏，已暂停操作以防覆盖数据');
  }
  return { exists: true, data };
}

function readSessionStrict(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return { exists: false, data: null };
    if (err && TRANSIENT_IO_CODES.has(err.code)) {
      throw fault(503, '会话文件暂时被占用，已暂停操作以防覆盖数据', { code: err.code, transient: true });
    }
    throw fault(503, '会话文件读取失败，已暂停操作以防覆盖数据');
  }
  return parseSessionJson(text);
}

async function readSessionStrictAsync(file, backoffMs = []) {
  let text;
  for (let attempt = 0; ; attempt++) {
    try {
      text = await fsp.readFile(file, 'utf8');
      break;
    } catch (err) {
      if (err && err.code === 'ENOENT') return { exists: false, data: null };
      if (err && TRANSIENT_IO_CODES.has(err.code)) {
        if (attempt < backoffMs.length) {
          await sleepAsync(backoffMs[attempt]);
          continue;
        }
        throw fault(503, '会话文件暂时被占用，已暂停操作以防覆盖数据', { code: err.code, transient: true });
      }
      throw fault(503, '会话文件读取失败，已暂停操作以防覆盖数据');
    }
  }
  return parseSessionJson(text);
}

function summarizeSteps(steps, changedFiles = [], overflow = null) {
  const counts = {
    created: Number(overflow?.created) || 0,
    edited: Number(overflow?.edited) || 0,
    read: Number(overflow?.read) || 0,
    commands: Number(overflow?.commands) || 0,
    todos: Number(overflow?.todos) || 0,
    mcp: Object.assign(Object.create(null), overflow?.mcp || {}),
    other: Number(overflow?.other) || 0,
  };
  const imgSet = new Set(Array.isArray(overflow?.images) ? overflow.images : []);
  for (const st of steps || []) {
    if (st.kind === 'create') counts.created++;
    else if (st.kind === 'edit') counts.edited++;
    else if (st.kind === 'read') counts.read++;
    else if (st.kind === 'run') counts.commands++;
    else if (st.kind === 'todo') counts.todos++;
    else if (st.kind === 'mcp') {
      const srv = st.mcpServer || 'mcp';
      counts.mcp[srv] = (counts.mcp[srv] || 0) + 1;
    } else counts.other++;
    for (const img of st.images || []) imgSet.add(img);
  }
  const parts = [];
  if (counts.created) parts.push(`已创建 ${counts.created} 个文件`);
  if (counts.edited) parts.push(`已编辑 ${counts.edited} 个文件`);
  if (counts.commands) parts.push(`已运行 ${counts.commands} 个命令`);
  if (counts.read) parts.push(`已读取 ${counts.read} 个文件`);
  if (counts.todos) parts.push(`已更新任务清单 ${counts.todos} 次`);
  for (const [srv, n] of Object.entries(counts.mcp)) {
    parts.push(`已使用 ${srv} ${n} 次`);
  }
  if (!parts.length && counts.other) parts.push(`已执行 ${counts.other} 个步骤`);
  const add = (changedFiles || []).reduce((s, f) => s + (Number(f.add) || 0), 0);
  const del = (changedFiles || []).reduce((s, f) => s + (Number(f.del) || 0), 0);
  return {
    created: counts.created,
    edited: counts.edited,
    read: counts.read,
    commands: counts.commands,
    todos: counts.todos,
    mcp: { ...counts.mcp },
    other: counts.other,
    add,
    del,
    text: parts.join('，'),
    images: [...imgSet].slice(0, 10),
  };
}

function appendTrackedTo(targetPaths, targetRenames, files) {
  const pathSet = new Set(Array.isArray(targetPaths) ? targetPaths : []);
  const renames = Array.isArray(targetRenames) ? [...targetRenames] : [];
  const renameKeys = new Set(renames.map((r) => `${r.from}\0${r.to}`));
  for (const f of files || []) {
    if (!f) continue;
    if (typeof f.path === 'string' && f.path) pathSet.add(f.path);
    if (typeof f.from === 'string' && f.from) {
      pathSet.add(f.from);
      if (f.path && f.from !== f.path) {
        const k = `${f.from}\0${f.path}`;
        if (!renameKeys.has(k)) {
          renameKeys.add(k);
          renames.push({ from: f.from, to: f.path });
        }
      }
    }
  }
  return { paths: [...pathSet], renames };
}

function recordTrackedFromFiles(s, files) {
  if (!Array.isArray(files) || !files.length) return;
  const { paths, renames } = appendTrackedTo(s.trackedPaths, s.trackedRenames, files);
  s.trackedPaths = paths;
  if (renames.length) s.trackedRenames = renames;
}

function recordPrunedFromFiles(s, files) {
  if (!Array.isArray(files) || !files.length) return;
  const { paths, renames } = appendTrackedTo(s.prunedTrackedPaths, s.prunedTrackedRenames, files);
  s.prunedTrackedPaths = paths;
  if (renames.length) s.prunedTrackedRenames = renames;
}

function rebuildTrackedFromTurns(s, { removedTurns = [], revertFiles = true } = {}) {
  if (!Array.isArray(s.prunedTrackedPaths)) {
    const knownTurnPaths = new Set();
    const knownTurnRenameKeys = new Set();
    for (const t of [...(s.turns || []), ...(removedTurns || [])]) {
      for (const f of t?.changedFiles || []) {
        if (f?.path) knownTurnPaths.add(f.path);
        if (f?.from) {
          knownTurnPaths.add(f.from);
          if (f.path) knownTurnRenameKeys.add(`${f.from}\0${f.path}`);
        }
      }
    }
    s.prunedTrackedPaths = (Array.isArray(s.trackedPaths) ? s.trackedPaths : []).filter((p) => !knownTurnPaths.has(p));
    s.prunedTrackedRenames = (Array.isArray(s.trackedRenames) ? s.trackedRenames : []).filter((r) => r && !knownTurnRenameKeys.has(`${r.from}\0${r.to}`));
  }
  if (!revertFiles) {
    for (const rt of removedTurns || []) {
      recordPrunedFromFiles(s, rt?.changedFiles);
    }
  }
  s.trackedPaths = [...(s.prunedTrackedPaths || [])];
  s.trackedRenames = [...(s.prunedTrackedRenames || [])];
  for (const t of s.turns || []) {
    recordTrackedFromFiles(s, t?.changedFiles);
  }
}

function compactSession(s, maxTurns = MAX_TURNS) {
  if (Array.isArray(s.msgs) && s.msgs.length > MAX_MSGS) {
    const dropped = s.msgs.length - MAX_MSGS;
    s.msgs = s.msgs.slice(-MAX_MSGS);
    s.trimmedMsgs = (Number(s.trimmedMsgs) || 0) + dropped;
  }
  let droppedTurnNums = [];
  if (Array.isArray(s.turns)) {
    if (s.turns.length > maxTurns) {
      const dropped = s.turns.slice(0, s.turns.length - maxTurns);
      for (const dt of dropped) {
        recordPrunedFromFiles(s, dt?.changedFiles);
        recordTrackedFromFiles(s, dt?.changedFiles);
      }
      droppedTurnNums = dropped.map((dt) => dt?.n).filter((n) => Number.isInteger(n) && n >= 1);
      s.turns = s.turns.slice(-maxTurns);
    }
    const cutoff = Math.max(0, s.turns.length - DETAILED_TURNS);
    for (let i = 0; i < cutoff; i++) {
      const t = s.turns[i];
      if (!t || ['running', 'waiting_approval', 'waiting_question'].includes(t.status)) continue;
      if ((t.steps && t.steps.length) || (t.qa && t.qa.length)) {
        t.summary = t.summary || summarizeSteps(t.steps, t.changedFiles, t.overflowSummary);
        t.steps = [];
        t.qa = [];
        delete t.overflowSummary;
        t.stepsCompacted = true;
      }
    }
  }
  return { droppedTurnNums };
}

function normSlashPath(p) {
  return String(p || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
}

function sessionTrackedFileList(s, turnNum = null) {
  const map = new Map();
  const turns = turnNum !== null
    ? (s?.turns || []).filter((t) => t.n === turnNum)
    : (s?.turns || []);
  for (const t of turns) {
    for (const f of t.changedFiles || []) {
      if (f?.path) map.set(f.path, { st: f.st || 'M', path: f.path, ...(f.from && { from: f.from }), add: Number(f.add) || 0, del: Number(f.del) || 0, bin: Boolean(f.bin) });
    }
  }
  return [...map.values()];
}

const VALID_SCHED_PERMS = ['ask', 'auto-edit', 'auto', 'plan'];

module.exports = function codeSession({
  HOME,
  CONF_DIR,
  NAME_RE = /^[\w-]+$/,
  accounts = null,
  usage = null,
  ledger = null,
  auth = null,
  getCfg = () => ({}),
  getNodes = null,
  isPhonePaired = () => false,
  isPhoneApp = null, // 回环本机版由 phone-relay 给：只有电脑上点「用回环 App 扫码」配的才算 App（审计 C4-1）
  onPhoneChange = null,
  nodes = null,
  codeWindow = null,
  local = null,
  redact: redactExact,
  sideChatAsk = null,
  onEvent = null,
  spawn = childProcess.spawn,
  execFileSync = childProcess.execFileSync,
  bins = {},
  cliCaps = null,
  platformName = process.platform,
  gitBin = 'git',
  autoBase = false, // N1：非 Git 文件夹开聊前自动认子项目 + 存底。回环版 agent.js 打开；默认关，测试里的临时目录不会被 git init
  ensureBase = null, // 测试注入：代替真正的自动存底（local/node-work.js ensureRepo / node-hybrid）；收 (dir, { signal, onProgress })
  gateGraceMs = null, // 写闸门：存底 + 轮前快照在这么久内做完就照原样等它；超了且执行者能拦写就先开跑（默认要存底 1 秒、已有仓库 3 秒）
  gateTimeoutMs = 10 * 60 * 1000, // 写闸门上限：到点还没存好，这一轮按「不能一键恢复」放行
  snapIdleMs = snapIdle.IDLE_MS, // 一轮结束后这么久没有新的轮次，就在后台刷新外置存底的索引（D）
  snapStoreRoot = '', // 外置存底放哪（测试 / 手验指定；空 = 文件夹同盘的 .loop-store，见 snap-store.js）
  killTree = platform.killTree,
  processStartId = null,
  killTreeVerified = null,
  accountExecutable = null,
  localAppData = process.env.LOCALAPPDATA || '',
  renameFile = (src, dest) => fs.renameSync(src, dest),
  removeFile = (p, o) => fsp.rm(p, o),
  ensurePermProbed = null,
  writeBackoffMs = DEFAULT_WRITE_BACKOFF_MS,
  maxWriteFailStreak = 3,
  maxTurns = MAX_TURNS,
  acpRetryDelay = 1500,
  acpTimeout,
  acpMaxTimeout,
  finishWaitMs = 15000,
  now = Date.now,
  findSoloJobs = null,
  findSoloJob = null,
  cmdProbeConcurrency = 2,
} = {}) {
  const WIN = platformName === 'win32';
  // agent 注入的令牌、飞书等原文替换与 Code 本身的凭据样式打码都要保留。
  const redact = redactExact ? text => redactStyle(redactExact(text)) : redactStyle;
  const SESSIONS_DIR = path.join(CONF_DIR, 'flow', 'code-sessions');
  const USAGE_FILE = path.join(CONF_DIR, 'flow', 'usage.jsonl');
  const GATE_WAIT_FILE = path.join(CONF_DIR, 'flow', 'gate-waits.jsonl'); // 每轮 AI 第一次写时闸门让它等了多久（tools/gate-waits.js 汇总）
  const readNodesList = getNodes || (() => (nodes?.list ? nodes.list() : []));
  const getProcessStartId = processStartId || ((pid) => (platformName === process.platform ? platform.processStartId(pid) : String(now())));
  const runKillTreeVerified = killTreeVerified || ((pid, startId, opts) => {
    if (platformName === process.platform) {
      return platform.killTreeVerified(pid, startId, {
        ...opts,
        ...(killTree !== platform.killTree ? { kill: killTree } : {}),
      });
    }
    return false;
  });

  const driver = createCodeDriver({
    HOME,
    CONF_DIR,
    // 回环本机 Code 会话：AI 的 PATH 接上回环自带的 node / ffmpeg / Git（和节点共用数据目录 CONF_DIR；不是 Windows 原样返回）。
    // N2 ⑦ 走查：原来 Code 页的反重力找不到 ffmpeg，翻遍各个盘；电脑没装 Node 也跑不了测试
    baseEnv: (executor, slot) => {
      let env = { ...process.env };
      try { env = require('../local/exec-tools.js').extendPath(env, CONF_DIR, { platform: platformName }); } catch { /* 纯远端部署无 local/exec-tools.js 时原样返回 */ }
      // 多账号按槽位注入独立代理（从 CONF_DIR/node.json 的 executors.<id>.slotProxies / proxy 读取）
      if (CONF_DIR && executor) {
        try {
          const nc = require('../local/node-config.js');
          const cfg = nc.read(CONF_DIR);
          const addr = nc.executorProxy(cfg, executor, slot);
          if (addr) {
            for (const k of Object.keys(env)) if (nc.proxyName.test(k)) delete env[k];
            Object.assign(env, nc.proxyEnv(addr, process.env));
          }
        } catch { /* 纯远端部署无 local/node-config.js 或未建 node.json 时沿用当前环境 */ }
      }
      return env;
    },
    bins,
    cliCaps,
    platformName,
    spawn,
    execFileSync,
    killTree,
    accountExecutable,
    localAppData,
    redact,
    usage,
    acpRetryDelay,
    acpTimeout,
    acpMaxTimeout,
    now,
    // 回环每次启动首个 caps 要等两家慢探测约 5 秒：结果落盘，下次先用盘上的再后台刷新
    probeCacheFile: CONF_DIR ? path.join(CONF_DIR, 'flow', 'exec-probe-cache.json') : '',
  });

  const sessions = new Map();
  const corruptFiles = new Map();
  const runs = new Map();
  const sendGap = new Map();
  // 桌面点发送时新会话还没有 id，用本次请求的编号查询进度和停止。只活到发送应答，不进会话文件。
  const startups = new Map();
  const deletingIds = new Set();
  const terminals = new Map();
  const writeChains = new Map();
  const writeVersions = new WeakMap();
  const sessionEvents = new Map();
  const detailHistory = new Map();
  const emitter = new EventEmitter();
  const permWaiters = new Map();
  const questionWaiters = new Map();
  const soloDeleteListeners = new Set();
  const bringingSessions = new Map(); // 单跳正在带回 / 改派：会话号 -> 'bringing' | 'dispatching'
  let writeSeq = 0;
  // 单跳正在带回或改派时返回阶段名（发消息、删会话这时都回 409）
  function soloBusyKind(s) {
    if (!flowSolo.isSoloSession(s)) return '';
    const k = bringingSessions.get(s.id);
    if (k) return k;
    if (s.solo.state === 'checking' && (s.solo.stage === 'bringing' || s.solo.stage === 'dispatching')) return s.solo.stage;
    return '';
  }
  function assertSoloNotBusy(s, forDelete = false) {
    const k = soloBusyKind(s);
    if (!k) return;
    if (k === 'dispatching') throw fault(409, forDelete ? flowSolo.DISPATCHING_DELETE_MSG : flowSolo.DISPATCHING_SEND_MSG);
    throw fault(409, forDelete ? flowSolo.BRINGING_DELETE_MSG : flowSolo.BRINGING_SEND_MSG);
  }
  let closed = false;
  const probePerm = ensurePermProbed || ((ex, step) => driver.ensurePermProbed(ex, step));

  const isNodeSession = (s) => Boolean(s && typeof s.env === 'string' && s.env.startsWith('node:'));

  function emitEvent(s, type, payload = {}) {
    if (!s || !s.id) return null;
    let box = sessionEvents.get(s.id);
    if (!box) {
      box = { seq: 0, list: [] };
      sessionEvents.set(s.id, box);
    }
    const ev = { seq: ++box.seq, type, sessionId: s.id, at: now(), ...payload };
    box.list.push(ev);
    if (box.list.length > MAX_SESSION_EVENTS) box.list.shift();
    if (onEvent) {
      try { onEvent(ev); } catch { /* 外部事件监听异常不影响会话流程 */ }
    }
    emitter.emit('event', ev);
    emitter.emit(type, ev);
    return ev;
  }

  function close() {
    closed = true;
    clearInterval(stageTimer);
    for (const start of startups.values()) start.controller.abort();
    const procs = [];
    for (const job of baseJobs.values()) job.ctrl.abort(Error('回环已关闭'));
    idleStore.close();
    bgQueue.close();
    for (const [, run] of [...runs.entries()]) {
      run.stopped = true;
      run.gate?.abort('回环已关闭');
      if (beforeLocalSpawn(run)) run.abortStartup();
      if (run.remote) {
        run.stopRequested = true;
        run.stopReason = 'stop';
        run.pendingDecisions?.clear();
        continue;
      }
      if (run.proc) {
        procs.push(run.proc);
        driver.killProc(run.proc);
      }
      if (run.abortConnect) run.abortConnect.abort();
      if (run.acpClient) {
        try { if (run.sessionId) run.acpClient.cancel(run.sessionId); } catch { /* 忽略取消异常 */ }
        run.acpClient.close().catch(() => { /* 关闭清理 */ });
      }
      if (run.codexClient) {
        run.codexClient.close().catch(() => { /* 关闭清理 */ });
      }
      if (run.doneWaiters) {
        for (const wake of run.doneWaiters) wake();
        run.doneWaiters.clear();
      }
    }
    for (const [, waiter] of permWaiters) {
      try { waiter.resolve({ decision: 'reject', reason: '服务关闭' }); } catch { /* 已结束 */ }
    }
    permWaiters.clear();
    for (const [, waiter] of questionWaiters) {
      try { waiter.resolve({ cancelled: true, answers: {} }); } catch { /* 已结束 */ }
    }
    questionWaiters.clear();
    return driver.close(procs);
  }

  // ---------------------------------------------------------------- 存储：单会话单文件、坏文件 503 不覆盖、写前重读合并
  const sessionFile = (id) => {
    if (!SESSION_ID_RE.test(String(id || ''))) throw fault(400, '会话 ID 无效');
    return path.join(SESSIONS_DIR, id + '.json');
  };

  function writeSessionJsonBootSync(file, value) {
    let text;
    try { text = JSON.stringify(value); } catch {
      throw fault(500, '会话序列化失败');
    }
    fs.mkdirSync(SESSIONS_DIR, { recursive: true });
    const tmp = `${file}.${process.pid}.${++writeSeq}.tmp`;
    try {
      fs.writeFileSync(tmp, text, { mode: 0o600 }); // guard:ok Code 会话启动恢复原子写（先写临时文件再改名）
      renameFile(tmp, file);
      return true;
    } finally {
      try { fs.unlinkSync(tmp); } catch { /* 改名成功后临时文件已不存在 */ }
    }
  }

  async function writeSessionJsonAsync(file, value) {
    let text;
    try { text = JSON.stringify(value); } catch {
      throw fault(500, '会话序列化失败');
    }
    await fsp.mkdir(SESSIONS_DIR, { recursive: true });
    const tmp = `${file}.${process.pid}.${++writeSeq}.tmp`;
    try {
      await fsp.writeFile(tmp, text, { mode: 0o600 }); // guard:ok Code 会话单文件原子写（先写临时文件再带异步退避重试改名）
      for (let attempt = 0; ; attempt++) {
        try {
          await renameFile(tmp, file);
          return true;
        } catch (err) {
          if (err && TRANSIENT_IO_CODES.has(err.code)) {
            if (attempt < writeBackoffMs.length) {
              await sleepAsync(writeBackoffMs[attempt]);
              continue;
            }
            throw fault(500, '会话保存失败（文件暂时被占用）', { code: err.code, transient: true });
          }
          throw fault(500, '会话保存失败：' + (err?.message || 'IO 错误'), { code: err?.code });
        }
      }
    } finally {
      await fsp.rm(tmp, { force: true }).catch(() => { /* 改名成功后临时文件已不存在 */ });
    }
  }

  function withSessionWriteLock(id, fn) {
    const prev = writeChains.get(id) || Promise.resolve();
    const next = prev.then(fn);
    const tail = next.then(() => { /* 链尾吞掉错误，避免派生 promise 触发 unhandledRejection */ }, () => { /* 由调用方捕获 next */ }).finally(() => {
      if (writeChains.get(id) === tail) writeChains.delete(id);
    });
    writeChains.set(id, tail);
    return next;
  }

  async function saveSessionAsync(s, ownedKeys = null, opts = null) {
    writeVersions.set(s, (writeVersions.get(s) || 0) + 1);
    const ownedSnap = ownedKeys && ownedKeys.length
      ? Object.fromEntries(ownedKeys.map((k) => [k, s[k]]))
      : null;
    // 入队、调序和取回草稿都原地修改数组。记录这次要写的队列顺序，写完才能判断是否仍有更新。
    if (Array.isArray(ownedSnap?.queue)) ownedSnap.queue = ownedSnap.queue.slice();
    const requireLive = opts?.requireLive || null;
    return withSessionWriteLock(s.id, async () => {
      // 删除进行中（或刚删完）时，已不在内存里的会话一律不许再写盘，防止删完又被别的保存重新建出来
      if (deletingIds.has(s.id) && sessions.get(s.id) !== s) {
        throw fault(404, '会话已删除', { code: 'SESSION_DELETED' });
      }
      // 单跳检查的保存只认内存里的同一个会话对象（删盘和移出内存在同一把写锁里完成）
      if (requireLive && sessions.get(s.id) !== requireLive) {
        throw fault(404, '会话已删除', { code: 'SESSION_DELETED' });
      }
      const { droppedTurnNums } = compactSession(s, maxTurns);
      const file = sessionFile(s.id);
      const { exists, data: onDisk } = await readSessionStrictAsync(file, writeBackoffMs);
      if (requireLive && sessions.get(s.id) !== requireLive) {
        throw fault(404, '会话已删除', { code: 'SESSION_DELETED' });
      }
      if (exists && onDisk) {
        if (ownedSnap) {
          const merged = { ...onDisk, ...ownedSnap };
          for (const k of ownedKeys) {
            if (ownedSnap[k] === undefined) delete merged[k];
          }
          // 单跳会话的内存 solo 状态（含检查中冻结的 result / userActivity 及终态）绝不许被磁盘旧内容回填覆盖
          if (flowSolo.isSoloSession(s)) {
            if (onDisk.solo?.userActivity && !s.solo.userActivity) s.solo.userActivity = true;
            merged.solo = s.solo;
            if (onDisk.running && !s.running) {
              merged.running = s.running;
              if (onDisk.status === 'running' && s.status !== 'running') merged.status = s.status;
            }
          }
          if (droppedTurnNums.length) {
            merged.turns = s.turns;
            merged.trackedPaths = s.trackedPaths;
            if (s.trackedRenames) merged.trackedRenames = s.trackedRenames;
            if (s.prunedTrackedPaths) merged.prunedTrackedPaths = s.prunedTrackedPaths;
            if (s.prunedTrackedRenames) merged.prunedTrackedRenames = s.prunedTrackedRenames;
          }
          merged.upd = Math.max(Number(onDisk.upd) || 0, Number(s.upd) || 0, now());
          delete merged._titleDirty;
          delete merged._pinnedDirty;
          delete merged._queueDirty;
          delete merged._queueHoldDirty;
          await writeSessionJsonAsync(file, merged);
          // merged 只供写盘。排队或改名期间，终端可能已补回对话，连本次字段也可能有更新。
          s.upd = Math.max(Number(s.upd) || 0, merged.upd);
          for (const k of ownedKeys) {
            if (ownedSnap[k] === undefined && s[k] === undefined) delete s[k];
          }
        } else {
          if (!s._titleDirty && onDisk.title !== undefined) s.title = onDisk.title;
          if (!s._pinnedDirty && onDisk.pinned !== undefined) s.pinned = Boolean(onDisk.pinned);
          if (!s._queueHoldDirty && onDisk.queueHold !== undefined) s.queueHold = Boolean(onDisk.queueHold);
          if (!s._queueDirty && Array.isArray(onDisk.queue) && onDisk.queue.length > (s.queue?.length || 0)) {
            const seenQ = new Set((s.queue || []).map((q) => q.qid));
            s.queue = [...(s.queue || []), ...onDisk.queue.filter((q) => q && !seenQ.has(q.qid))].slice(0, QUEUE_MAX);
          }
          s.upd = Math.max(Number(onDisk.upd) || 0, Number(s.upd) || 0, now());
          const clean = { ...s };
          delete clean._titleDirty;
          delete clean._pinnedDirty;
          delete clean._queueDirty;
          delete clean._queueHoldDirty;
          await writeSessionJsonAsync(file, clean);
        }
      } else {
        const clean = { ...s };
        delete clean._titleDirty;
        delete clean._pinnedDirty;
        delete clean._queueDirty;
        delete clean._queueHoldDirty;
        await writeSessionJsonAsync(file, clean);
      }
      for (const k of ['title', 'pinned', 'queue', 'queueHold']) {
        if (ownedSnap) {
          if (!Object.hasOwn(ownedSnap, k)) continue;
          if (k === 'queue' && Array.isArray(ownedSnap.queue)) {
            if (s.queue?.length !== ownedSnap.queue.length || ownedSnap.queue.some((item, i) => item !== s.queue[i])) continue;
          } else if (s[k] !== ownedSnap[k]) continue;
        }
        delete s['_' + k + 'Dirty'];
      }
      corruptFiles.delete(s.id);
      if (droppedTurnNums.length && !isNodeSession(s) && s.isGit && s.cwd) {
        void codeView.cleanupTurnRefs(s.cwd, s.id, droppedTurnNums, { ...gitOf(s) }).catch(() => { /* 老轮次快照引用可能已清理 */ });
      }
      return s;
    });
  }

  function queueTurnSave(s, run, ownedKeys = null) {
    if (!run) return saveSessionAsync(s, ownedKeys);
    const keysCopy = ownedKeys ? [...ownedKeys] : null;
    run.saveChain = (run.saveChain || Promise.resolve()).then(async () => {
      if (run.fatalSaveError) return;
      try {
        await saveSessionAsync(s, keysCopy);
        run.writeFailStreak = 0;
      } catch (err) {
        if (err && err.transient) {
          run.writeFailStreak = (run.writeFailStreak || 0) + 1;
          if (run.writeFailStreak < maxWriteFailStreak) return;
        }
        run.fatalSaveError = err;
        try { run.abortForSaveError?.(err); } catch { /* 终止子进程异常不影响错误处理 */ }
      }
    });
    return run.saveChain;
  }

  function idleVersion(s) {
    if (s.running || runs.has(s.id) || writeChains.has(s.id) || driver._t.ctxProcs.has(s.id)) return null;
    return writeVersions.get(s) || 0;
  }

  async function loadSessionByIdAsync(id) {
    const file = sessionFile(id);
    if (deletingIds.has(id)) throw fault(404, '没有这个 Code 会话');
    if (corruptFiles.has(id)) {
      await readSessionStrictAsync(file, writeBackoffMs);
      corruptFiles.delete(id);
    }
    const inMem = sessions.get(id);
    if (inMem) {
      // 读到旧文件后，轮次可能已收尾并释放写锁。此时回填 running 会让会话一直忙。
      // 仍严格读盘检查坏文件；只有读前读后都空闲、期间也没排入写操作，才能回填。
      const version = idleVersion(inMem);
      const disk = await readSessionStrictAsync(file, writeBackoffMs);
      if (disk.exists && version !== null && idleVersion(inMem) === version) {
        // 单跳会话的内存 solo 状态（含终态、检查态与同步记下的 userActivity）绝不许被磁盘旧内容回填覆盖
        if (flowSolo.isSoloSession(inMem)) {
          const savedSolo = inMem.solo;
          if (disk.data?.solo?.userActivity && !savedSolo.userActivity) savedSolo.userActivity = true;
          const savedRunning = inMem.running;
          const savedStatus = inMem.status;
          Object.assign(inMem, disk.data);
          inMem.solo = savedSolo;
          if (!savedRunning && disk.data?.running) {
            inMem.running = savedRunning;
            if (disk.data?.status === 'running' && savedStatus !== 'running') inMem.status = savedStatus;
          }
        } else {
          Object.assign(inMem, disk.data);
        }
      }
      return inMem;
    }
    const { exists, data } = await readSessionStrictAsync(file, writeBackoffMs);
    if (!exists) throw fault(404, '没有这个 Code 会话');
    const raced = sessions.get(id);
    if (raced) return raced;
    sessions.set(id, data);
    return data;
  }

  function pruneOldSessions(keepId) {
    const all = [...sessions.values()];
    if (all.length <= MAX_SESSIONS) return;
    const removable = all
      .filter((s) => s.id !== keepId && !s.running && !s.pinned && !s.queue?.length && !s.pendingPlan && !s.pendingRewind &&
        !runs.has(s.id) && !sendGap.has(s.id) && !writeChains.has(s.id) && !termBusy(s) && !s.forkId && !s.forkOf?.root &&
        !(flowSolo.isSoloSession(s) && ['running', 'checking'].includes(s.solo.state)))
      .sort((a, b) => (a.upd || 0) - (b.upd || 0));
    let excess = all.length - MAX_SESSIONS;
    for (const s of removable) {
      if (excess <= 0) break;
      try { fs.rmSync(sessionFile(s.id), { force: true }); }
      catch (e) { console.warn('Code 会话精简失败，保留会话和附件', s.id, e.code); continue; }
      driver.cancelContextProbe(s.id);
      sessions.delete(s.id);
      sessionEvents.delete(s.id);
      removeSessionImages(s.id);
      if (!isNodeSession(s)) {
        void codeView.cleanupSessionRefs(s.cwd, s.id, { ...gitOf(s) }).catch(() => { /* 目录可能不存在 */ });
        releaseStore(s);
      } else if (s.baseCommit && nodeFlag(s, 'codeSnapshot')) {
        void nodeAct(s, 'refs-clean', {}, { where: { ...nodeWhere(s), forkId: undefined } }).catch(() => { /* 节点不在线就留着，不影响 */ });
      }
      excess--;
    }
  }

  function bootLoad() {
    let entries = [];
    try { entries = fs.readdirSync(SESSIONS_DIR, { withFileTypes: true }); }
    catch { return; /* 目录尚未建立 */ }
    for (const e of entries) {
      if (!e.isFile() || !e.name.endsWith('.json')) continue;
      const id = e.name.slice(0, -5);
      if (!SESSION_ID_RE.test(id)) continue;
      const file = path.join(SESSIONS_DIR, e.name);
      let loaded;
      try {
        loaded = readSessionStrict(file);
      } catch (err) {
        corruptFiles.set(id, err.message);
        continue;
      }
      if (!loaded.exists) continue;
      const s = loaded.data;
      let changed = false;
      if (s.pendingRewind && s.pendingRewind.status === 'in_progress') {
        s.pendingRewind.status = 'unknown';
        s.pendingRewind.reason = '服务重启，撤回结果未知，请点击核对';
        s.pendingRewind.updatedAt = now();
        changed = true;
      }
      // 上次可能在吊销后、清理会话前退出。旧版没记哪台手机给的授权也不能沿用。
      if (s.phoneAllows) {
        const live = livePhoneAllows(s);
        if (live.length !== s.phoneAllows.length) {
          s.phoneAllows = live;
          changed = true;
        }
      }
      if (Number.isSafeInteger(s.runPid) && s.runPid > 0) {
        if (s.runStart) {
          try {
            const res = runKillTreeVerified(s.runPid, s.runStart, { endedAt: s.upd || now() });
            if (res && typeof res.catch === 'function') res.catch(() => { /* 残留子进程可能已退出 */ });
          } catch { /* 残留子进程可能已退出 */ }
        }
        delete s.runPid;
        delete s.runStart;
        delete s.runStartedAt;
        changed = true;
      }
      const activeTurn = Array.isArray(s.turns) ? s.turns.findLast((t) => ['running', 'waiting_approval', 'waiting_question'].includes(t.status)) : null;
      if (s.running || s.pendingApproval || s.pendingQuestion || activeTurn) {
        s.running = false;
        s.status = 'interrupted';
        s.activity = null;
        s.pendingApproval = null;
        s.pendingQuestion = null;
        if (activeTurn) {
          activeTurn.status = 'interrupted';
          activeTurn.endedAt = now();
        }
        s.n = (s.n || 0) + 1;
        s.msgs.push({ n: s.n, role: 'sys', text: '（服务重启，上一轮被打断；下一条消息将继续当前会话）', interrupted: true, t: now() });
        changed = true;
      }
      const deferSoloRecover = flowSolo.isSoloSession(s) && s.solo.state === 'checking' && (
        s.solo.stage === 'bringing'
        || (s.solo.stage === 'dispatching' && !findSoloJobs && !findSoloJob)
      );
      if (!deferSoloRecover && flowSolo.recoverSession(s, now(), { findSoloJobs, findSoloJob })) {
        changed = true;
        if (usage && !s.solo.usageRecorded) {
          // 写成功（或日志里本来就有）才算记过
          const rec = flowSolo.usageRecord(s, s.solo.finishedAt);
          void flowSolo.recordUsageDedup({ usage, usageFile: USAGE_FILE, sessionId: s.id, record: rec })
            .then((ok) => { if (ok) s.solo.usageRecorded = true; }, () => { /* 重启恢复记用量失败不影响启动 */ });
        }
      }
      if (Array.isArray(s.queue) && s.queue.length && !s.queueHold) {
        s.n = (s.n || 0) + 1;
        s.msgs.push({
          n: s.n,
          role: 'sys',
          text: '服务重启，未发的 ' + s.queue.length + ' 条已留在草稿箱。请核对后手动发送。',
          t: now(),
        });
        s.queueHold = true;
        changed = true;
      }
      if (changed) {
        s.upd = now();
        try { writeSessionJsonBootSync(file, s); } catch { /* 启动恢复写盘失败留待下次保存 */ }
      }
      sessions.set(s.id, s);
      const pid = s.terminalPid;
      const dMeta = DRIVERS[s.executor];
      if (!isNodeSession(s) && dMeta?.terminal && Number.isSafeInteger(pid) && pid > 0 && local && WIN &&
          /^[\w-]{1,128}$/.test(s.sid || '') && safeSlot(s.slot || 'default')) {
        terminals.set(s.id, pid);
        const watch = () => {
          try { process.kill(pid, 0); } catch (err) {
            if (err.code === 'ESRCH') { finishTerminal(s, pid, false); return; }
          }
          setTimeout(watch, 1000).unref();
        };
        watch();
      }
    }
  }

  // ---------------------------------------------------------------- 目录与节点环境校验
  function localRoots() {
    return [HOME, ...(local.dirs?.() || [])].filter(x => x && path.isAbsolute(x));
  }
  function pickDir(d, listRoots) {
    if (d !== undefined && typeof d !== 'string') throw fault(400, '工作目录格式无效');
    const raw = String(d || HOME).trim();
    if (!raw || raw.includes('\0')) throw fault(400, '工作目录无效');
    let r;
    try { r = fs.realpathSync(raw.replace(/^~(?=[\\/]|$)/, HOME)); }
    catch { throw fault(400, '目录不存在：' + d); }
    if (!fs.statSync(r, { throwIfNoEntry: false })?.isDirectory()) {
      throw fault(400, '不是文件夹：' + d);
    }
    if (local) {
      // 列表里的项目通常就是已登记的根目录，先核对它，避免为每一项再次逐个解析所有根。
      const contains = x => {
        try { return platform.inside(r, fs.realpathSync(x)); } catch { return platform.inside(r, x); }
      };
      if (!(listRoots?.includes(r) && contains(r)) && !(listRoots || localRoots()).some(contains)) {
        // 回环前端认这句的开头和路径（loop-task.js lpDirNotOpen），弹「把它加成项目」
        throw fault(403, `这个文件夹还没开放给回环：${r}\n在「设置 → 这台电脑」把它添加成项目再试；主目录（${HOME}）里的文件夹不用添加。`);
      }
      return r;
    }
    let realHome = HOME;
    try { realHome = fs.realpathSync(HOME); } catch { /* 沿用 HOME */ }
    if (!platform.inside(r, realHome)) throw fault(403, '目录要在主目录里：' + r);
    return r;
  }

  // 列表只提供候选目录，和每次真正新建（包括准备后的复查）走同一个判断，不缓存授权。
  function phoneFolder(cwd, phone, listRoots) {
    phone.check?.();
    if (typeof cwd !== 'string' || sessions.size >= MAX_SESSIONS) return null;
    const raw = cwd.trim().replace(/^~(?=[\\/]|$)/, HOME);
    if (!path.isAbsolute(raw) || raw.split(/[\\/]/).includes('..')) return null;
    const dir = path.resolve(raw);
    const seen = new Set();
    for (const s of sessions.values()) if ((s.env || 'local') === 'local' && s.cwd && !deletingIds.has(s.id) &&
        path.relative(s.cwd, dir) === '') seen.add(s.executor);
    const executors = Object.keys(DRIVERS).filter(id => seen.has(id) || phone.allowed?.(dir, id));
    if (!executors.length) return null;
    // 旧会话存的是真实路径。目录被换成链接以后不能跟着它到另一个文件夹。
    let real;
    try { real = pickDir(dir, listRoots); } catch { return null; }
    if (path.relative(dir, real) !== '') return null;
    return { dir: real, name: path.basename(real) || real, executors };
  }
  function phoneDir(b, phone, executor) {
    const folder = phoneFolder(b.cwd, phone);
    if (!folder) pcOnly(phone.folderError);
    if (!folder.executors.includes(executor)) throw fault(403, phone.folderError, { usable: folder.executors, executor });
    return folder.dir;
  }
  function phoneDirs(phone) {
    if (sessions.size >= MAX_SESSIONS) return [];
    const candidates = new Set(phone.dirs?.() || []);
    for (const s of sessions.values()) if ((s.env || 'local') === 'local') candidates.add(s.cwd);
    const result = new Map();
    const roots = local && localRoots();
    for (const cwd of candidates) {
      const folder = phoneFolder(cwd, phone, roots);
      if (folder) result.set(WIN ? folder.dir.toLowerCase() : folder.dir, folder);
    }
    return [...result.values()];
  }

  // 旧会话也可能被挪到新位置。节点按项目编号执行，须确认编号还指向开会话时的文件夹。
  function originalLocation(s) {
    try {
      if (isNodeSession(s)) {
        const info = findNodeInfo(s.node);
        if (normSlashPath(resolveNodeProject(info, s).cwd) !== normSlashPath(s.cwd)) return false;
        const known = new Set((s.refDirs || []).map(normSlashPath));
        for (const project of s.refProjects || []) {
          if (!known.has(normSlashPath(resolveNodeProject(info, { project }).cwd))) return false;
        }
        if (!local || s.node !== 'local-pc' || s.forkId) return true;
      }
      return [s.cwd, ...(s.refDirs || [])].every(dir =>
        path.isAbsolute(dir) && path.relative(dir, fs.realpathSync.native(dir)) === '');
    } catch { return false; }
  }

  function parseEnvId(envId) {
    const e = String(envId || 'local').trim();
    if (e === 'local') return { kind: 'local', env: 'local', node: '' };
    if (e.startsWith('node:')) {
      const name = e.slice(5);
      if (!NODE_NAME_RE.test(name) || ['.', '..', 'vps'].includes(name)) {
        throw fault(400, '节点名称无效：' + e);
      }
      return { kind: 'node', env: 'node:' + name, node: name };
    }
    throw fault(400, '运行环境无效：' + e);
  }

  function findNodeInfo(nodeName) {
    const fromList = (readNodesList() || []).find((n) => n && n.name === nodeName && !n.local && n.name !== 'vps');
    if (fromList) return fromList;
    if (nodes?.isRegistered?.(nodeName)) return nodes.describe(nodeName);
    return null;
  }

  // 窗口先核准请求。只有验过的请求能签随后生成的完整轮次或决定。
  // 队列中的授权只在内存里跟着该条消息走，重启后可从草稿箱重新点发送。
  const queuedGrants = new WeakMap();
  function windowGrant(route, b, phone) {
    if (!codeWindow) return;
    if (phone) {
      // 手机身份只从控制面进程内传来（外部 HTTP 拿不到）；这里再认一次配对，手机分级在各动作里另查。签不了就按没授权处理。
      if (!paired(phone.phoneId)) return;
      // 浏览器扫码配对的手机（审计 C4-1）页面由云端下发：逐单批准节点上只代签「拒绝」，追问 / 回答 / 放行都回电脑。
      const reject = route === '/flow/code/session' && b.action === 'approve' && b.decision === 'reject';
      if ((phone.browser || browserPhone(phone.phoneId)) && !reject) return;
      try { return codeWindow.phone?.(route, b); } catch { return; }
    }
    if (!b.windowProof) return;
    try { return codeWindow(route, b); }
    catch { throw fault(403, 'Code 窗口签名无效、已过期或已使用，请重新确认'); }
  }
  function requireGrant(info, grant, phone = null) {
    if (!info?.requiresApproval || grant) return;
    // 浏览器配对的手机拿不到代签（审计 C4-1），给它同一句「回电脑 / 改用 App」的说明。
    if (phone && (phone.browser || browserPhone(phone.phoneId))) pcOnly(phoneAccess().BROWSER);
    throw fault(403, '这台机器的 Code 会话需要在本机窗口确认');
  }

  // ---- 节点会话的快照 / 撤销 / 分叉 / 终端（UX-C ①a）：节点 hello 带了对应能力才发，旧节点照旧 501 ----
  function nodeFlag(s, flag) { return Boolean(findNodeInfo(s.node)?.[flag]); }
  // 节点那边会话在哪：原项目目录，或分叉出来的独立副本（只给副本编号，路径节点自己拼）
  function nodeWhere(s) { return { sessionId: s.id, project: s.project, subdir: s.subdir || '', ...(s.forkId && { forkId: s.forkId }) }; }
  // 节点不另存会话：各轮快照号、已撤销文件、跟踪路径随请求带过去
  function nodeSessionState(s, { includeRewindMeta = false } = {}) {
    return {
      ...(s.baseCommit && { baseCommit: s.baseCommit }),
      turns: (s.turns || []).map((t) => ({
        n: t.n,
        ...(t.startCommit && { startCommit: t.startCommit }),
        ...(t.endCommit && { endCommit: t.endCommit }),
        ...(Array.isArray(t.revertedFiles) && { revertedFiles: t.revertedFiles }),
        ...(includeRewindMeta && Array.isArray(t.changedFiles) && {
          changedFiles: t.changedFiles.map((f) => ({
            ...(typeof f?.path === 'string' && { path: f.path }),
            ...(typeof f?.from === 'string' && { from: f.from }),
          })).filter((f) => f.path || f.from),
        }),
      })),
      trackedPaths: Array.isArray(s.trackedPaths) ? s.trackedPaths : [],
      ...(s.trackedRenames && { trackedRenames: s.trackedRenames }),
    };
  }
  async function nodeAct(s, kind, extra = {}, { timeoutMs = 60000, flag = 'codeSnapshot', where = nodeWhere(s) } = {}) {
    if (!nodes?.codeRead) throw fault(501, '当前控制面未接入节点通道', { code: 'NODE_READ_UNSUPPORTED' });
    if (!nodeFlag(s, flag)) {
      if (flag === 'codeSafeRewind2') {
        throw fault(501, '节点版本旧，只能退回对话记录（传 revertFiles: false 仅退回对话）', { code: 'NODE_SAFE_REWIND_UNSUPPORTED' });
      }
      throw fault(501, flag === 'codeTerminal' ? '节点版本太旧，更新节点后才能终端互切' : '节点版本太旧，更新节点后才能按快照撤销 / 分叉',
        { code: flag === 'codeTerminal' ? 'NODE_TERMINAL_UNSUPPORTED' : 'NODE_SNAPSHOT_UNSUPPORTED' });
    }
    return nodes.codeRead(s.node, { kind, ...where, ...extra }, timeoutMs);
  }
  // 节点会话能不能按快照退文件：新节点 + 是 git 仓库 + 有快照
  function nodeSnapReady(s) { return isNodeSession(s) && nodeFlag(s, 'codeSnapshot') && s.isGit === true && Boolean(s.baseCommit); }
  // 节点会话能不能走第三版安全撤回（只认新能力标记 codeSafeRewind2，第一版 codeSafeRewind 不算）
  function nodeSafeRewindReady(s) { return isNodeSession(s) && nodeFlag(s, 'codeSafeRewind2') && s.isGit === true && Boolean(s.baseCommit); }

  function isNodeOnline(nodeName) {
    if (nodes?.online) return Boolean(nodes.online(nodeName));
    return Boolean(findNodeInfo(nodeName)?.online);
  }

  function defaultNodePermModes(executor) {
    const dMeta = DRIVERS[executor];
    if (!dMeta) throw fault(400, '不支持的执行者：' + executor);
    if (dMeta.protocol === 'claude-stream') {
      return {
        ask: { supported: true, native: 'default', label: '问我', approvalVia: 'permission-prompt-tool' },
        'auto-edit': { supported: true, native: 'acceptEdits', label: '自动改文件', approvalVia: 'permission-prompt-tool' },
        auto: { supported: true, native: 'auto', label: '自动', approvalVia: 'permission-prompt-tool' },
        plan: { supported: true, native: 'plan', label: '计划' },
      };
    }
    if (dMeta.protocol === 'acp') {
      return {
        ask: { supported: true, native: 'default', label: '问我', approvalVia: 'acp' },
        'auto-edit': { supported: true, native: 'accept-edits', label: '自动改文件', approvalVia: 'acp' },
        auto: { supported: true, native: 'auto', label: '自动', approvalVia: 'acp' },
        plan: { supported: true, native: 'plan', label: '计划' },
      };
    }
    return {
      ask: { supported: true, native: 'untrusted', sandbox: 'workspace-write', sandboxPolicyType: 'workspaceWrite', label: '问我', approvalVia: 'app-server' },
      'auto-edit': { supported: true, native: 'untrusted', sandbox: 'workspace-write', sandboxPolicyType: 'workspaceWrite', label: '自动改文件', approvalVia: 'app-server' },
      auto: { supported: true, native: 'on-request', sandbox: 'workspace-write', sandboxPolicyType: 'workspaceWrite', label: '自动', approvalVia: 'app-server' },
      plan: { supported: true, native: 'untrusted', sandbox: 'read-only', sandboxPolicyType: 'readOnly', label: '计划' },
    };
  }

  function listNodeCaps(nodeInfo) {
    const execSet = new Set((nodeInfo?.executors || []).map((e) => e.id));
    return Object.values(DRIVERS).map((d) => {
      const reported = nodeInfo?.codeCaps?.[d.id];
      if (reported) {
        return {
          id: d.id,
          name: d.name,
          protocol: d.protocol,
          available: Boolean(reported.available),
          ...(!reported.available && reported.unavailableReason && { unavailableReason: reported.unavailableReason }),
          terminal: false,
          permModes: reported.permModes && Object.keys(reported.permModes).length ? reported.permModes : defaultNodePermModes(d.id),
          ...(reported.nativeTodos !== undefined && { nativeTodos: reported.nativeTodos }),
          ...(reported.nativeTodosReason && { nativeTodosReason: reported.nativeTodosReason }),
          ...(reported.defaultToolsCount !== undefined && { defaultToolsCount: reported.defaultToolsCount }),
        };
      }
      const avail = execSet.has(d.id);
      return {
        id: d.id,
        name: d.name,
        protocol: d.protocol,
        available: avail,
        ...(!avail && { unavailableReason: `节点未上报可用的 ${d.name} CLI` }),
        terminal: false,
        permModes: defaultNodePermModes(d.id),
      };
    });
  }

  function validateNodePermMode(nodeInfo, executor, mode) {
    const m = String(mode || 'ask').trim();
    if (FORBIDDEN_PERM_MODES.has(m.toLowerCase())) {
      throw fault(400, '不提供「全部放开」权限档', { code: 'PERM_MODE_FORBIDDEN' });
    }
    if (!VALID_PERM_MODES.includes(m)) {
      throw fault(400, '权限档位无效，可选：ask / auto-edit / auto / plan');
    }
    const reported = nodeInfo?.codeCaps?.[executor];
    const modes = reported?.permModes && Object.keys(reported.permModes).length ? reported.permModes : defaultNodePermModes(executor);
    return driver.validatePermMode(executor, m, modes);
  }

  function resolveNodeProject(nodeInfo, { project, subdir, cwd, dir } = {}) {
    if (!nodeInfo) throw fault(404, '节点未登记');
    if (!nodeInfo.codeSession) {
      throw fault(501, '节点版本太旧，暂不支持在节点上运行 Code 会话（需要 CM-B 及以上节点）', { code: 'NODE_CODE_UNSUPPORTED' });
    }
    const projects = Array.isArray(nodeInfo.projects) ? nodeInfo.projects : [];
    const rawSubdir = typeof subdir === 'string' ? subdir.trim() : '';
    if (subdir !== undefined && typeof subdir !== 'string') throw fault(400, '子目录格式无效');
    if (rawSubdir) {
      try { proto.checkCodeSubdir(rawSubdir); } catch {
        throw fault(403, '目录路径无效或存在越界风险');
      }
    }
    let matched = null;
    if (project !== undefined && project !== '') {
      if (typeof project !== 'string' || /%(?:2e|2f|5c|00)/i.test(project) || project.includes('..') || /[\\/\0]/.test(project)) {
        throw fault(403, '项目标识无效或存在越界风险');
      }
      matched = projects.find((p) => p.id === project);
      if (!matched) throw fault(403, '目录不在节点已登记的项目列表中：' + project);
    } else {
      const rawCwd = typeof cwd === 'string' ? cwd.trim() : (typeof dir === 'string' ? dir.trim() : '');
      if (!rawCwd) throw fault(400, '节点会话需要指定该节点已登记的项目目录');
      if (rawCwd.includes('\0') || /%(?:2e|2f|5c|00)/i.test(rawCwd) || rawCwd.split(/[\\/]/).includes('..')) {
        throw fault(403, '目录路径无效或存在越界风险');
      }
      const prefix = 'node:' + nodeInfo.name + '/';
      if (rawCwd.startsWith(prefix)) {
        const pid = rawCwd.slice(prefix.length);
        matched = projects.find((p) => p.id === pid);
      }
      if (!matched) matched = projects.find((p) => p.id === rawCwd);
      if (!matched) {
        const want = normSlashPath(rawCwd);
        matched = projects.find((p) => normSlashPath(p.path) === want);
      }
      if (!matched) throw fault(403, '目录不在节点已登记的项目列表中：' + rawCwd);
    }
    const cleanSub = rawSubdir.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    const displayCwd = cleanSub ? (normSlashPath(matched.path) + '/' + cleanSub) : matched.path;
    return { project: matched.id, subdir: cleanSub, cwd: displayCwd, projectPath: matched.path };
  }

  function listCaps(envId = 'local') {
    const parsed = parseEnvId(envId);
    if (parsed.kind === 'node') {
      const info = findNodeInfo(parsed.node);
      if (!info) throw fault(404, '节点未登记：' + parsed.node);
      return listNodeCaps(info);
    }
    return driver.listCaps({ canTerminal: (d) => Boolean(d.terminal && local && WIN) });
  }

  function listEnvs() {
    const rawNodes = (readNodesList() || []).filter((n) => n && n.name && !n.local && n.name !== 'vps');
    const items = [
      {
        id: 'local',
        kind: 'local',
        name: '本机',
        online: true,
        supported: true,
        platform: platformName,
      },
      ...rawNodes.map((n) => {
        const supported = Boolean(n.codeSession);
        const execIds = Array.isArray(n.executors) ? n.executors.map((e) => e.id).filter((id) => Boolean(DRIVERS[id])) : [];
        return {
          id: 'node:' + n.name,
          kind: 'node',
          node: n.name,
          name: n.name,
          online: Boolean(n.online),
          platform: n.platform || '',
          projects: Array.isArray(n.projects) ? n.projects.map((p) => ({ id: p.id, label: p.label || p.id, path: p.path })) : [],
          executors: execIds,
          codeSession: supported,
          ...(n.codeCaps && { codeCaps: n.codeCaps }),
          supported,
          ...(!supported && { unsupportedReason: '节点版本太旧，请更新节点后再在节点上运行 Code 会话' }),
        };
      }),
    ];
    return {
      list: items,
      hasRemoteNodes: rawNodes.length > 0,
      ...(rawNodes.length === 0 && { vpsHint: 'VPS（还没接成节点）' }),
    };
  }

  // ---------------------------------------------------------------- 消息与轮次辅助
  function pushMsg(s, role, text, extra) {
    s.n = (s.n || 0) + 1;
    const msg = {
      n: s.n,
      role,
      text: redact(String(text || '')).slice(0, MAX_MSG_STORE_LEN),
      t: now(),
      ...(extra || {}),
    };
    s.msgs.push(msg);
    s.upd = now();
    return msg;
  }

  function noteGitWarning(s, text) {
    if (!text || s.gitWarningShown) return;
    pushMsg(s, 'sys', text);
    s.gitWarningShown = true;
  }

  function notifyPhone(except) {
    try { onPhoneChange?.(except); } catch { /* 手机暂时收不到提醒也不能中断电脑上的会话 */ }
  }

  function setActivity(s, state, label, detail) {
    const prev = s.activity;
    const same = prev && prev.state === state && prev.label === label;
    s.activity = {
      state,
      label,
      ...(detail && { detail: redact(String(detail)).slice(0, 200) }),
      startedAt: same ? prev.startedAt : now(),
    };
    if (state === 'waiting_approval' || state === 'waiting_question') notifyPhone();
  }

  const UNACKED_MS = 10 * 60 * 1000;

  // 撤销 / 分叉 / 删除前核对页面看到的还是不是最新：upd 对不上就 409。
  // 例外：一轮结束后后台补来的用量明细（ctxBump）只动了上下文数字，页面停刷后拿着之前那个 upd 来也放行。
  function staleUpd(s, expect) {
    if (expect === undefined || expect === s.upd) return false;
    return !(s.ctxBump && s.ctxBump.to === s.upd && s.ctxBump.from === expect);
  }

  function applyContextPatch(s, patch) {
    if (!patch || typeof patch !== 'object') return;
    if (Number.isSafeInteger(patch.ctx) && patch.ctx >= 0) s.ctx = patch.ctx;
    if (Number.isSafeInteger(patch.ctxMax) && patch.ctxMax > 0) s.ctxMax = patch.ctxMax;
    if (!s.ctx && Number.isSafeInteger(patch.fallbackUsed) && patch.fallbackUsed > 0) s.ctx = patch.fallbackUsed;
    if (!s.ctxMax && Number.isSafeInteger(patch.fallbackMax) && patch.fallbackMax > 0) s.ctxMax = patch.fallbackMax;
    if (patch.ctxUpdatedAt) s.ctxUpdatedAt = patch.ctxUpdatedAt;
    if (patch.ctxByType !== undefined) s.ctxByType = patch.ctxByType;
    if (patch.ctxBreakdown !== undefined) s.ctxBreakdown = patch.ctxBreakdown;
    if (patch.ctxBreakdownSource !== undefined) s.ctxBreakdownSource = patch.ctxBreakdownSource;
    if (patch.ctxBreakdownReason !== undefined) s.ctxBreakdownReason = patch.ctxBreakdownReason;
    if (patch.ctxMcpTools !== undefined) s.ctxMcpTools = Array.isArray(patch.ctxMcpTools) ? patch.ctxMcpTools : null;
  }

  function buildContextObj(s) {
    const dMeta = DRIVERS[s.executor];
    const used = Number(s.ctx) || 0;
    const max = defaultContextMax(dMeta?.protocol, s.model || s.pick, s.ctxMax);
    const pct = max > 0 ? Math.round((used / max) * 1000) / 10 : 0;
    const connectors = (s.init?.mcpServers || []).map((m) => ({
      name: m.name,
      status: m.status || 'unknown',
      ok: m.status === 'connected' || m.ok === true,
    }));
    const defaultReason = dMeta?.protocol === 'claude-stream'
      ? '本轮结束后将通过 /context 获取上下文分项'
      : NON_CLAUDE_BREAKDOWN_REASON;
    return {
      used,
      max,
      pct,
      updatedAt: s.ctxUpdatedAt || null,
      breakdown: s.ctxBreakdown || null,
      breakdownSource: s.ctxBreakdown ? (s.ctxBreakdownSource || 'cli-estimate') : null,
      breakdownReason: s.ctxBreakdown ? null : (s.ctxBreakdownReason || defaultReason),
      byType: s.ctxByType || null,
      // 每个 MCP 工具的占用（Claude /context 的明细表）；拿不到给原因，不估算
      mcpTools: Array.isArray(s.ctxMcpTools) ? s.ctxMcpTools : null,
      mcpToolsReason: Array.isArray(s.ctxMcpTools) ? null
        : dMeta?.protocol !== 'claude-stream' ? '这家 CLI 不提供各 MCP 工具的上下文占用'
          : !s.ctxBreakdown ? (s.ctxBreakdownReason || defaultReason)
            : 'Claude /context 没有列出 MCP 工具明细（没加载 MCP 工具，或走延迟加载不占上下文）',
      connectors,
    };
  }

  // 终端还开着（本机窗口，或节点上开了 / 给了命令还没补回来）
  function termBusy(s) { return terminals.has(s.id) || Boolean(s.nodeTerm); }
  function canTerminal(s) {
    if (s.pendingRewind) return false;
    if (isNodeSession(s)) {
      return Boolean(DRIVERS[s.executor]?.terminal && nodeFlag(s, 'codeTerminal') && SID_OK.test(s.sid || '') && !s.running && !runs.has(s.id) && !s.nodeTerm);
    }
    const dMeta = DRIVERS[s.executor];
    return Boolean(dMeta?.terminal && local && WIN && /^[\w-]{1,128}$/.test(s.sid || '') && !s.running && !terminals.has(s.id) && dirExists(s.cwd));
  }

  // 手机在收尾期（记录用量、释放账号、落盘或等待停止进程退出）已显示结束；
  // 期间发来的执行计划或停后重发先等收尾完成，超过上限再走原逻辑。
  const isRunSettling = (run) => Boolean(run && !run.locking && (run.stopped || run.turn?.endedAt != null || run.finishing));
  function clearRun(id, run) {
    if (runs.get(id) !== run) return;
    runs.delete(id);
    if (run?.doneWaiters) {
      for (const wake of run.doneWaiters) wake();
      run.doneWaiters.clear();
    }
  }
  async function waitRunSettled(s, run, signal) {
    if (!run || runs.get(s.id) !== run || !isRunSettling(run)) return;
    signal?.throwIfAborted();
    await new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        run.doneWaiters?.delete(done);
        signal?.removeEventListener('abort', done);
        resolve();
      };
      (run.doneWaiters ||= new Set()).add(done);
      const timer = setTimeout(done, finishWaitMs);
      signal?.addEventListener('abort', done, { once: true });
    });
  }

  function sessionBrief(s, phone = false) {
    const isNode = isNodeSession(s);
    let missing = false;
    let dirStatus = '';
    let nodeOnline;
    if (isNode) {
      nodeOnline = isNodeOnline(s.node);
      const info = findNodeInfo(s.node);
      if (nodeOnline && info && Array.isArray(info.projects) && !info.projects.some((p) => p.id === s.project)) {
        missing = true;
        dirStatus = '节点上已无此项目';
      }
    } else {
      missing = !dirExists(s.cwd);
      if (missing) dirStatus = '目录不在了';
    }
    // 启动时停止立刻反馈。已经执行的轮次仍等电脑写锁释放，手机可以提前显示结束。
    const run = runs.get(s.id);
    const done = (run?.stopped && (phone || run.starting || run.stoppedDuringStart)) ||
      (phone && run?.turn?.endedAt != null);
    // 节点领取、换启动阶段时继续从发送时计时，不让时钟反复从零开始。
    const activity = run?.starting || run?.remote && !run.turn
      ? { state: 'starting', label: run.startup.label, startedAt: run.startup.startedAt }
      : run?.startup && s.activity?.state === 'starting' ? { ...s.activity, startedAt: run.startup.startedAt } : s.activity;
    const running = !done && Boolean(s.running || run?.finishing);
    const final = done ? (run.stopped ? 'stopped' : run.turn.status === 'completed' ? 'idle' : run.turn.status) : s.status;
    return {
      id: s.id,
      title: s.title || '新会话',
      executor: s.executor,
      env: s.env || 'local',
      ...(isNode && { node: s.node, project: s.project, ...(s.subdir && { subdir: s.subdir }), nodeOnline }),
      cwd: s.cwd,
      refDirs: s.refDirs || [],
      dirMissing: missing,
      ...(missing && { dirStatus }),
      slot: s.slot || 'default',
      model: s.model || '',
      pick: s.pick || '',
      effort: s.effort || '',
      permMode: s.permMode || 'ask',
      sid: s.sid || '',
      pinned: Boolean(s.pinned),
      ...(s.sched && { sched: s.sched }),
      ...(s.lane && { lane: s.lane }),
      ...(s.chat && { chat: s.chat }),
      ...(flowSolo.isSoloSession(s) && { solo: { state: s.solo.state, ...(s.solo.stage && { stage: s.solo.stage }), reason: s.solo.reason || '', reasonCode: s.solo.reasonCode || '', verify: s.solo.verify || '', job: s.solo.job || '', turn: s.solo.turn, ...(s.solo.turnId && { turnId: s.solo.turnId }) } }),
      running,
      status: running ? (s.pendingApproval ? 'waiting_approval' : s.pendingQuestion ? 'waiting_question' : 'running') : (final || 'idle'),
      ...(s.status === 'disconnected' && { disconnectReason: s.disconnectReason || '节点断开' }),
      activity: done ? null : activity || null,
      hasPendingApproval: !done && Boolean(s.pendingApproval),
      hasPendingQuestion: !done && Boolean(s.pendingQuestion),
      hasPendingPlan: Boolean(s.pendingPlan && s.pendingPlan.status === 'ready'),
      queueHold: Boolean(s.queueHold),
      queue: (s.queue || []).map((q) => ({
        qid: q.qid,
        text: String(q.text || '').slice(0, 200),
        t: q.t,
        ...(q.messageKey && { messageKey: q.messageKey }),
        ...(q.model && { model: q.model }),
        ...(q.effort && { effort: q.effort }),
        ...(q.permMode && { permMode: q.permMode }),
        ...(Array.isArray(q.attachments) && q.attachments.length && { attachments: q.attachments }),
        ...(Array.isArray(q.images) && q.images.length && { images: q.images.map((r) => ({ aid: r.aid, name: r.name, mime: r.mime, size: r.size })) }),
      })),
      cost: s.cost || 0,
      turnsCount: Array.isArray(s.turns) ? s.turns.length : 0,
      hasCompletedTurn: Array.isArray(s.turns) && s.turns.some(t => t?.status === 'completed'),
      terminal: canTerminal(s),
      ...(termBusy(s) && { terminalOpen: true }),
      ...(s.nodeTerm && { nodeTerm: { opened: Boolean(s.nodeTerm.opened), cmd: s.nodeTerm.cmd || '', at: s.nodeTerm.at || 0 } }),
      ...(s.pendingRewind && { pendingRewind: publicPendingRewind(s.pendingRewind) }),
      ...(s.forkOf && { forkOf: { id: s.forkOf.id, title: s.forkOf.title || '', turn: s.forkOf.turn, copy: Boolean(s.forkOf.commit), ...(s.forkOf.broughtAt && { broughtAt: s.forkOf.broughtAt }), ...(s.forkOf.cwd && { origin: s.forkOf.cwd }) } }),
      // 存底不卡对话 C：这一轮还在存底时带进度（state/phase/done/total/startedAt/waiting）；文件夹设了不存底带 folderNoSnap
      ...(!done && run?.gate?.pending && { snapProgress: run.gate.view() }),
      ...(!isNode && s.cwd && folderNoSnap(s.cwd) && { folderNoSnap: true }),
      // 存底不卡对话 G：会话信息里写存底在哪（外置 / 文件夹里的 .git）；还没定下来的不带
      ...(snapStore.isExt(s.store) ? { snapWhere: 'ext' } : s.store?.kind === 'folder' ? { snapWhere: 'folder' } : {}),
      createdAt: s.createdAt,
      upd: s.upd,
    };
  }

  function sessionDetail(s, { after = 0, limit = 0, phone = false, browser = false } = {}) {
    let msgs = s.msgs.filter((m) => m.n > after);
    let hasMoreMsgs = false;
    if (limit > 0 && msgs.length > limit) {
      hasMoreMsgs = true;
      msgs = msgs.slice(-limit);
    }
    const brief = sessionBrief(s, phone);
    const backgroundTasks = [];
    if (s.running && brief.running) {
      backgroundTasks.push({
        id: 'turn-' + (s.turns?.at(-1)?.n || 1),
        kind: 'turn',
        label: brief.activity?.label || '正在运行本轮对话',
        startedAt: brief.activity?.state === 'starting' ? brief.activity.startedAt : s.turns?.at(-1)?.startedAt || s.upd,
      });
    }
    if (terminals.has(s.id)) {
      backgroundTasks.push({ id: 'terminal', kind: 'terminal', label: '本机终端窗口', startedAt: s.terminalOpenedAt || s.upd });
    } else if (s.nodeTerm) {
      backgroundTasks.push({ id: 'terminal', kind: 'terminal', label: '节点 ' + s.node + ' 上的终端', startedAt: s.nodeTerm.at || s.upd });
    }
    const isNode = isNodeSession(s);
    return {
      ...brief,
      init: s.init || null,
      pendingApproval: brief.hasPendingApproval ? approvalView(s.pendingApproval, phone, browser) : null,
      pendingQuestion: brief.hasPendingQuestion ? s.pendingQuestion : null,
      pendingPlan: s.pendingPlan || null,
      context: buildContextObj(s),
      isGit: isNode ? nodeSnapReady(s) : Boolean(s.isGit),
      canRevert: isNode ? nodeSnapReady(s) : Boolean(s.isGit),
      turns: (s.turns || []).map((t) => ({
        n: t.n,
        userMsgN: t.userMsgN,
        status: t.status,
        permMode: t.permMode,
        startedAt: t.startedAt,
        endedAt: t.endedAt || null,
        summary: t.summary || summarizeSteps(t.steps, t.changedFiles, t.overflowSummary),
        steps: t.steps || [],
        qa: t.qa || [],
        changedFiles: t.changedFiles || [],
        stamp: t.stamp || null,
        plan: t.plan || null,
        // 整体存底没赶上、但改的文件都按文件记了原样（J4）：靠单文件备份也能撤销这一轮
        canRevert: Boolean(((isNode ? nodeSnapReady(s) : s.isGit) && t.startCommit && t.endCommit) || (!isNode && t.fileBackups && t.bigDir && !t.noSnap && t.endedAt)),
        ...(t.endedAt && (!isNode || nodeFlag(s, 'codeSnapshot')) && { fork: forkHow(s, t), forkCopy: forkHasCopy(s, t) }),
        ...(t.contextLost && { contextLost: true }),
        ...(t.disconnectReason && { disconnectReason: t.disconnectReason }),
        ...(t.outputs && { outputs: t.outputs }), // N2 ④-4 视频文件夹这一轮的成品（输出/<会话-第几轮>/）
        ...(t.mediaChanged && { mediaChanged: t.mediaChanged }),
        ...(t.mediaLost && { mediaLost: t.mediaLost }), // 被就地改写、恢复不了的原片（J3）
        ...(t.noSnap && { noSnap: t.noSnap }), // 这一轮不能一键恢复：{ reason, text }
        ...(!t.endedAt && runs.get(s.id)?.turn === t && runs.get(s.id)?.gate?.pending && { snapPending: true }),
      })),
      msgs,
      totalMsgs: s.msgs.length,
      hasMoreMsgs,
      todos: Array.isArray(s.todos) ? s.todos : [],
      eventSeq: sessionEvents.get(s.id)?.seq || 0,
      backgroundTasks,
      ...(publicUndo(s.undo) && { undo: publicUndo(s.undo) }),
      ...(s.draft && { draft: s.draft }),
    };
  }

  // 会话授权和 @ 引用保留 M2 的限制。只有单次批准能操作普通脚本、清单和隐藏文件。
  const buildFiles = new Set(['scripts', 'makefile', 'jenkinsfile', 'pipfile', 'pipfile.lock', 'poetry.lock', 'uv.lock',
    'bun.lock', 'bun.lockb', 'pnpm-workspace.yaml', 'deno.json', 'deno.lock', 'pom.xml', 'build.gradle', 'build.gradle.kts']);
  const scriptExts = new Set(['.cmd', '.bash', '.zsh', '.fish', '.command', '.psm1', '.vbs']);
  function phonePaths(s) {
    const extra = getCfg()?.protectedPaths;
    return { cwd: normSlashPath(s.cwd), extra: [CONF_DIR, path.relative(s.cwd, CONF_DIR), ...(Array.isArray(extra) ? extra : [])] };
  }
  // 目录和文件逐级看链接，不能只看最终 realpath 是否还在项目里。
  function fileBlock(s, file, kind, execCwd = s.cwd, once = false) {
    const unknown = '没法确认这个文件的位置';
    if (!file || typeof file !== 'string' || file.length >= 300 || file !== file.trim() ||
        hasPathExpansion(file) || /[\0\t\r\n%]|已打码/.test(file) || file.split(/[\\/]/).includes('..')) return unknown;
    const node = isNodeSession(s);
    try {
      if (!path.isAbsolute(execCwd) || path.relative(s.cwd, execCwd)) return unknown;
      if (kind === 'subdir') file = file.split(path.sep).join('/').replace(/\/+$/, '');
      if (once && !path.isAbsolute(file)) {
        // 只在单次批准时接受 ./file，不能借去前缀把相对路径变成绝对路径。
        file = file.split(path.sep).join('/').replace(/^(?:\.\/)+/, '');
        if (path.isAbsolute(file)) return unknown;
      }
      // 节点的文件卡只能报相对路径。命令里的绝对目标可在本机节点用下方的原目录和逐级检查核实。
      if (!file || node && kind !== 'subdir' && path.isAbsolute(file)) return unknown;
      if (!path.isAbsolute(file)) codeView.safeRelPath(file.split(path.sep).join('/'), { platformName: 'win32' });
      const rel = path.relative(s.cwd, path.resolve(execCwd, file)).split(path.sep).join('/');
      codeView.safeRelPath(rel, { platformName: 'win32' }); // 也挡住短文件名、盘符和结尾的点、空格
      const key = rel.toLowerCase();
      const why = phonePathBlock(rel, { ...phonePaths(s), kind: kind === 'subdir' ? 'subdir' : 'file' });
      if (why) return why;
      if (!once && (RISKY.some(([re]) => re.test(rel)) || scriptExts.has(path.extname(key)) ||
          key.split('/').some(p => p.startsWith('.') || buildFiles.has(p)))) return '这个文件需要每次确认';
      // 只有回环本机节点能从控制面核对原文件。不能拿这台电脑上的同名文件冒充远端目标或分叉副本。
      if (node && (!local || s.node !== 'local-pc' || s.forkId)) return '没法确认这个文件是不是链接';
      const parts = rel.split('/');
      let parent = s.cwd;
      for (const [i, part] of parts.entries()) {
        const current = path.join(parent, part);
        const st = fs.lstatSync(current, { throwIfNoEntry: false });
        if (!st) {
          if (kind !== 'edit') return unknown;
          break;
        }
        if (st.isSymbolicLink() || st.isFile() && st.nlink > 1) return '路径里有文件链接';
        if (!st.isFile() && !st.isDirectory()) return unknown;
        if (i === parts.length - 1) {
          if (kind === 'subdir') {
            if (!st.isDirectory()) return unknown;
            parent = current;
          } else if (st.isDirectory()) return '这一步会动到整个文件夹';
        } else {
          if (!st.isDirectory()) return unknown;
          parent = current;
        }
      }
      // 新文件可能连父目录也还没有。最后一个已有目录必须仍在原位置、仍在项目里。
      const real = fs.realpathSync.native(parent);
      return !path.relative(parent, real) && platform.inside(real, s.cwd) ? '' : unknown;
    } catch { return unknown; }
  }

  function approvalBlock(s, card) {
    const unknown = '手机上看不到这一步的完整内容';
    if (card?.disableSandbox) return card.background ? '这条命令要关闭安全隔离并在后台运行' : '这条命令要关闭安全隔离';
    if (!card || card.unverified || card.truncated || typeof card.tool !== 'string' || !card.tool || card.tool === 'unknown') return unknown;
    if (!originalLocation(s)) return '没法确认工作文件夹还是原来的位置';
    const root = normSlashPath(s.cwd).replace(/^[a-z]:/i, '');
    if (!root || phonePathBlock('_', { cwd: root, extra: [CONF_DIR] })) return '工作文件夹涉及受保护的文件或私人设置';
    if (isNodeSession(s) && findNodeInfo(s.node)?.codeMismatch) return '执行程序版本不一致，没法确认完整内容';
    const toolKind = classifyTool(card.tool).kind;
    const execCwd = card.execCwd || s.init?.cwd || s.cwd;
    if (card.kind === 'execute') {
      const cmd = card.command;
      if (toolKind !== 'run' || typeof cmd !== 'string' || !cmd.trim() || cmd.length > proto.APPROVAL_COMMAND_MAX || card.file) return unknown;
      if (normSlashPath(execCwd) !== normSlashPath(s.cwd)) return '没法确认命令还是在原来的工作文件夹里运行';
      const paths = phonePaths(s);
      if (card.tool.toLowerCase() === 'bash') paths.shell = 'posix';
      return phoneCommandBlock(cmd, target => !fileBlock(s, target, 'subdir', execCwd, true), paths);
    }
    // 移动有源和目标两处，只有一个展示路径时无法确定另一处。
    if (!['edit', 'read', 'delete'].includes(card.kind) || card.command) return unknown;
    if (card.kind === 'edit' && !['edit', 'create'].includes(toolKind) ||
        card.kind === 'read' && toolKind !== 'read' || card.kind === 'delete' && !['delete', 'delete_file'].includes(card.tool.toLowerCase())) return unknown;
    return fileBlock(s, card.rawFile || card.file, card.kind, execCwd, true);
  }

  // 只对已通过单次核对的卡判断能否签发或复用会话授权。保留 M2 的命令和文件范围。
  function canRemember(s, card) {
    if (card.background || card.phoneOnceOnly) return false;
    const execCwd = card.execCwd || s.init?.cwd || s.cwd;
    if (card.kind !== 'execute') return !fileBlock(s, card.rawFile || card.file, card.kind, execCwd);
    const cmd = card.command;
    if (cmd.length >= 500 || !/^[\w./ -]+$/.test(cmd)) return false;
    const text = cmd.trim().toLowerCase();
    if (SECRET_PATH.test(text) || SUDO_FIREWALL.test(text) || DANGER_BASH.some(([re]) => re.test(text + ' '))) return false;
    if (/^(?:(?:npm|pnpm|yarn) (?:run )?(?:test|lint|build|typecheck)|git (?:status|diff|log)(?: --(?:short|stat|oneline)| -s)?|pwd)$/.test(cmd.trim())) return true;
    const [tool, ...args] = cmd.trim().split(/ +/);
    if (!['echo', 'ls', 'cat', 'head', 'tail', 'wc', 'node'].includes(tool)) return false;
    if (tool === 'node' && args.shift() !== '--test') return false;
    for (const arg of args) {
      if (arg.startsWith('-') && (tool !== 'ls' || !/^-[alh]+$/.test(arg))) return false;
      if (tool === 'echo' || arg.startsWith('-') || arg === '.' && tool === 'ls') continue;
      if (fileBlock(s, arg.replace(/^\.\//, ''), 'read', execCwd)) return false;
    }
    return true;
  }

  function phoneApproval(s, card, original = card) {
    const incomplete = (original.command || '') !== (card.command || '') || (original.file || '') !== (card.file || '') ||
      !card.options?.includes('allow');
    const phoneBlock = approvalBlock(s, original) || (incomplete ? '手机上看不到这一步的完整内容' : '') ||
      (original === card ? '' : approvalBlock(s, card));
    const once = !phoneBlock && (!canRemember(s, original) || original !== card && !canRemember(s, card));
    return { phoneBlock, ...(once && { phoneOnceOnly: true }) };
  }
  function approvalView(card, phone, browser = false) {
    if (!card) return null;
    if (phone && browser) {
      const why = browserApproveBlock(card);
      return { ...card, ...(why && { phoneBlock: why }), options: card.options.filter(o => o !== 'allow_session') };
    }
    if (phone) return card.phoneOnceOnly ? { ...card, options: card.options.filter(o => o !== 'allow_session') } : card;
    // 电脑卡仍按原来的长度和选项显示。
    const { phoneOnceOnly, ...view } = card;
    if (view.command) view.command = view.command.slice(0, 500);
    return view;
  }

  // 输入框插入的引用也是纯文本，手机只能用本会话实际出现过的项目文件，不能手填一个新路径。
  function checkPhonePrompt(s, text, phone) {
    phone?.check?.();
    if (!originalLocation(s)) pcOnly();
    if (!text?.includes('@')) return;
    const files = new Set(codeView.sessionTrackedFiles(s).map(f => f.path));
    for (const turn of s.turns || []) for (const step of turn.steps || []) if (step.file) files.add(step.file);
    const names = [...files];
    for (const m of text.matchAll(/@(?=\S)/g)) {
      const tail = text.slice(m.index + 1);
      // 邮件地址不是引用。中文紧贴着 @、引号和标点都不能用来绕过检查。
      if (/[\w.+-]/.test(text[m.index - 1] || '') && /^[\w.-]+\.[a-z]{2,}(?=$|[\s,，。])/i.test(tail)) continue;
      const file = names.find(f => f && tail.startsWith(f) && (!tail[f.length] || /\s/.test(tail[f.length])));
      if (!file || fileBlock(s, file, 'read')) pcOnly();
    }
  }

  function checkPhoneQueue(s, queue) {
    let limit = s.permMode;
    for (const item of queue) {
      if (item.images?.length || item.attachments?.length || item.permMode && !noWider(item.permMode, limit)) pcOnly();
      checkPhonePrompt(s, item.text);
      limit = item.permMode || limit;
    }
  }

  const paired = id => typeof id === 'string' && id.length > 0 && isPhonePaired(id);
  // 浏览器扫码配对的手机：页面由云端下发，只能批 test / build 这类检查命令，不能记「本会话都允许」，
  // 以前记下的也不再生效；它排进队列的旧消息要回电脑核对后发。
  const browserPhone = id => typeof isPhoneApp === 'function' && !isPhoneApp(id);
  const phoneAccess = () => require('../local/phone-access.js');
  function browserApproveBlock(card) {
    const access = phoneAccess();
    return card && !card.phoneBlock && access.checkCommand(card) ? '' : access.BROWSER_NOTE;
  }
  // 排队和点「立即发送」的可能是不同的手机。出队后准备账号、目录期间也要能再次查配对。
  function queuedPhone(item, pick) {
    if (!item.fromPhone && !pick) return null;
    return {
      phoneId: item.fromPhone || pick.phoneId,
      check() {
        if (item.fromPhone && !paired(item.fromPhone) || pick && !paired(pick.phoneId))
          throw fault(403, '手机配对已失效，请取回这条消息，核对后再发。');
        if (item.fromPhone && browserPhone(item.fromPhone) || pick && browserPhone(pick.phoneId))
          throw fault(403, '这条消息来自浏览器扫码配对的手机，请取回这条消息，核对后在电脑上发。');
        pick?.check?.();
      },
    };
  }

  // 手机的「这个会话都允许」记在电脑上，每次都要先排除风险。不能让执行者把整个工具永久放开。
  function livePhoneAllows(s) {
    return Array.isArray(s.phoneAllows) ? s.phoneAllows.filter(a => paired(a?.phoneId) && !browserPhone(a.phoneId)) : [];
  }
  function allowedOnPhone(s, card) {
    return !card.phoneBlock && !card.phoneOnceOnly && card.options.includes('allow') &&
      livePhoneAllows(s).some(a => a.kind === card.kind && a.tool === card.tool);
  }
  function rememberPhoneAllow(s, phoneId, { kind, tool }) {
    if (!paired(phoneId)) pcOnly();
    const allows = livePhoneAllows(s);
    if (!allows.some(a => a.phoneId === phoneId && a.kind === kind && a.tool === tool))
      s.phoneAllows = [...allows, { phoneId, kind, tool }];
  }
  async function revokePhone(phoneId) {
    const writes = [];
    for (const s of sessions.values()) {
      if (!s.phoneAllows?.some(a => a?.phoneId === phoneId)) continue;
      s.phoneAllows = s.phoneAllows.filter(a => a?.phoneId !== phoneId);
      writes.push(saveSessionAsync(s, ['phoneAllows', 'upd']));
    }
    await Promise.all(writes);
  }
  function queueDecision(run, value, grant) {
    if (run.spec?.windowProof || findNodeInfo(run.node)?.requiresApproval) {
      if (!grant) throw fault(403, '请在本机窗口确认这一步');
      value.windowProof = grant('code-decision', run.node, value);
    }
    run.pendingDecisions.set(value.id, value);
  }
  function nodeDecision(run, aid, decision, reason, fromPhone = false, grant) {
    queueDecision(run, {
      sessionId: run.sessionId, turnN: run.turnN, seq: run.seq, kind: 'approval', id: aid, decision,
      ...(fromPhone && decision === 'allow' && { fromPhone: true }),
      ...(reason && { reason }),
    }, grant);
  }

  // 执行者收到拒绝后仍可继续答。只记人亲手拒绝的那一步，停止、断线、内部清理等待器不算。
  function explainRejection(s, run, turn) {
    const rejected = run.rejected;
    if (!rejected || run.stopped || s.msgs.some(m => m.n > rejected.after && m.turnN === turn.n &&
        m.role === 'assistant' && m.text?.trim())) return;
    const reason = rejected.reason ? '（理由：' + rejected.reason + '）' : '';
    pushMsg(s, 'sys', '你拒绝了这一步，这一轮已结束。要继续就再说一句。' + reason, { turnN: turn.n });
  }

  // ---------------------------------------------------------------- 本机批准与提问阻塞逻辑（绝不超时放行）
  function waitForApproval(s, turn, reqInfo) {
    const aid = 'ap-' + crypto.randomUUID();
    const card = {
      aid,
      turnN: turn.n,
      tool: reqInfo.tool || 'unknown',
      kind: reqInfo.kind || 'other',
      title: redact(String(reqInfo.title || reqInfo.tool || '需要批准')).slice(0, 200),
      detail: redact(String(reqInfo.detail || '')).slice(0, 500),
      ...(reqInfo.command && { command: redact(String(reqInfo.command)).slice(0, proto.APPROVAL_COMMAND_MAX) }),
      ...(reqInfo.file && { file: redact(String(reqInfo.file)).slice(0, 300) }),
      options: ['allow', 'allow_session', 'reject'],
      createdAt: now(),
    };
    Object.assign(card, phoneApproval(s, card, reqInfo));
    if (allowedOnPhone(s, card)) return Promise.resolve({ decision: 'allow', fromPhone: true });
    const showCard = (c, t) => {
      s.pendingApproval = c;
      t.status = 'waiting_approval';
      setActivity(s, 'waiting_approval', '等你批准', c.title);
    };
    // 执行者可能并行发来几个批准请求（如同时读两个工作目录外的文件）：卡位只有一个，已有卡在等就先排队，
    // 处理完当前这张再亮下一张；直接覆盖会让前一张的等待器没卡可点，这一轮永远卡在「等你批准」
    if (!(s.pendingApproval && permWaiters.has(s.pendingApproval.aid))) showCard(card, turn);
    void saveSessionAsync(s, ['pendingApproval', 'activity', 'turns', 'upd']).catch(() => { /* 写盘失败不影响等待器注册 */ });

    return new Promise((resolve) => {
      permWaiters.set(aid, {
        sessionId: s.id,
        card, turn,
        recheck: current => phoneApproval(s, current, reqInfo), // 原始请求只留在等待器里，不落盘、不下发
        resolve: (outcome) => {
          permWaiters.delete(aid);
          if (s.pendingApproval?.aid === aid) {
            const next = [...permWaiters.values()].find(w => w.sessionId === s.id && w.card);
            if (next) showCard(next.card, next.turn); else s.pendingApproval = null;
          }
          if (!s.pendingApproval && turn.status === 'waiting_approval') turn.status = 'running';
          void saveSessionAsync(s, ['pendingApproval', 'activity', 'turns', 'upd']).catch(() => { /* 写盘失败不影响批准回调结束 */ });
          resolve(outcome);
        },
      });
    });
  }

  function recordQuestionAnswer(s, turn, qid, questions, answers) {
    turn.qa ||= [];
    if (turn.qa.some((x) => x.qid === qid)) return;
    const items = (questions || []).map((q, idx) => {
      const ans = answers?.[q.question] ?? answers?.[q.id] ?? answers?.[String(idx)] ?? '';
      return { question: q.question, answer: Array.isArray(ans) ? ans.join('、') : String(ans) };
    });
    turn.qa.push({ qid, items, at: now() });
    pushMsg(s, 'qa', items.map((it) => `${it.question}：${it.answer}`).join('\n'), { qid, items, turnN: turn.n });
  }

  function waitForQuestion(s, turn, rawQuestions) {
    const qid = 'qa-' + crypto.randomUUID();
    const questions = (Array.isArray(rawQuestions) ? rawQuestions : []).map((q, idx) => ({
      id: String(q.id || idx),
      header: redact(String(q.header || '')).slice(0, 80),
      question: redact(String(q.question || q.prompt || '')).slice(0, 1000),
      multiSelect: Boolean(q.multiSelect || q.multi_select),
      options: (Array.isArray(q.options) ? q.options : []).map((o) => ({
        label: redact(String(typeof o === 'string' ? o : (o.label || o.value || ''))).slice(0, 200),
        description: redact(String(typeof o === 'object' && o?.description ? o.description : '')).slice(0, 300),
      })),
    }));
    const card = { qid, turnN: turn.n, questions, createdAt: now() };
    const showQuestion = (q, t) => {
      s.pendingQuestion = q;
      t.status = 'waiting_question';
      setActivity(s, 'waiting_question', '等你回答', q.questions[0]?.question || '模型提出问题');
    };
    // 连续提问按队列排队，界面一次只展示队首，避免覆盖前一个导致回调挂起或答错位
    if (!(s.pendingQuestion && questionWaiters.has(s.pendingQuestion.qid))) showQuestion(card, turn);
    void saveSessionAsync(s, ['pendingQuestion', 'activity', 'turns', 'upd']).catch(() => { /* 写盘失败不影响等待器注册 */ });

    return new Promise((resolve) => {
      questionWaiters.set(qid, {
        sessionId: s.id,
        card, turn,
        resolve: (outcome) => {
          if (!questionWaiters.has(qid)) return;
          questionWaiters.delete(qid);
          if (!outcome.cancelled) {
            recordQuestionAnswer(s, turn, qid, questions, outcome.answers);
          }
          if (s.pendingQuestion?.qid === qid) {
            const next = [...questionWaiters.values()].find((w) => w.sessionId === s.id && w.card);
            if (next) showQuestion(next.card, next.turn);
            else s.pendingQuestion = null;
          }
          if (!s.pendingQuestion && turn.status === 'waiting_question') turn.status = 'running';
          void saveSessionAsync(s, ['pendingQuestion', 'activity', 'turns', 'msgs', 'n', 'upd']).catch(() => { /* 写盘失败不影响问答回调结束 */ });
          resolve(outcome);
        },
      });
    });
  }

  // ---------------------------------------------------------------- 步骤记录与汇总
  // parent：子代理（Claude Agent / Task 工具）里的步骤记它的父步骤 id，界面收到父步骤下面；别家不报，照旧平铺
  function addStep(s, turn, { id, toolName, input, title, parent, status = 'running' }) {
    const cls = classifyTool(toolName, input);
    const rawFile = extractFilePath(input);
    const relFile = rawFile ? (isNodeSession(s) ? rawFile.replace(/\\/g, '/') : relToCwd(rawFile, s.cwd)) : '';
    const images = relFile && IMAGE_EXT_RE.test(relFile) ? [relFile] : [];
    const step = {
      id: id || ('st-' + (turn.steps.length + 1)),
      kind: cls.kind,
      tool: String(toolName || ''),
      ...(typeof parent === 'string' && STEP_ID_RE.test(parent) && parent !== id && { parent }),
      ...(cls.mcpServer && { mcpServer: cls.mcpServer }),
      label: redact(String(title || toolName || cls.kind)).slice(0, 160),
      ...(relFile && { file: redact(relFile) }),
      ...(input?.command && { detail: redact(String(input.command)).slice(0, 200) }),
      ...(input?.CommandLine && { detail: redact(String(input.CommandLine)).slice(0, 200) }),
      ...(images.length && { images }),
      ...stepExtras(cls.kind, input, redact),
      status,
      startedAt: now(),
    };
    if (turn.steps.length >= MAX_STEPS_PER_TURN) {
      const dropped = turn.steps.shift();
      if (dropped) {
        const ov = (turn.overflowSummary ||= { created: 0, edited: 0, read: 0, commands: 0, todos: 0, mcp: {}, other: 0, images: [] });
        if (dropped.kind === 'create') ov.created++;
        else if (dropped.kind === 'edit') ov.edited++;
        else if (dropped.kind === 'read') ov.read++;
        else if (dropped.kind === 'run') ov.commands++;
        else if (dropped.kind === 'todo') ov.todos = (ov.todos || 0) + 1;
        else if (dropped.kind === 'mcp') {
          const srv = dropped.mcpServer || 'mcp';
          ov.mcp[srv] = (ov.mcp[srv] || 0) + 1;
        } else ov.other++;
        for (const img of dropped.images || []) {
          if (ov.images.length < 10 && !ov.images.includes(img)) ov.images.push(img);
        }
      }
    }
    turn.steps.push(step);
    turn.summary = summarizeSteps(turn.steps, turn.changedFiles, turn.overflowSummary);
    setActivity(s, cls.activity, cls.label, step.file || step.detail || step.label);
    return step;
  }

  function finishStep(turn, stepId, status = 'done', extra = {}) {
    const st = turn.steps.findLast((x) => x.id === stepId);
    if (st) {
      st.status = status;
      st.endedAt = now();
      // 只给命令和 MCP 存输出：打码、掐头留尾截短，每轮再设总预算，免得会话文件膨胀
      if ((st.kind === 'run' || st.kind === 'mcp') && typeof extra.output === 'string' && extra.output) {
        const used = turn.steps.reduce((n, x) => n + (x.output ? x.output.length : 0), 0);
        if (used < STEP_OUTPUT_TURN_BUDGET) {
          st.output = clipOutput(redact(extra.output));
          if (extra.output.length > st.output.length) st.outLen = extra.output.length;
        } else st.outLen = extra.output.length;
      }
    }
    turn.summary = summarizeSteps(turn.steps, turn.changedFiles, turn.overflowSummary);
  }

  // ---------------------------------------------------------------- 从此处分叉（UX-C ①b）
  // 留第 1…k 轮开一个新会话：git 目录从第 k 轮结束的快照检出独立副本（做完点「带回原目录」）；
  // 对话能原样接上的接上（Claude 截会话文件 / Codex 按轮分叉 / 反重力只从最后一轮整份复制），接不上就下一句带对话记录
  const FORKS_DIR = path.join(CONF_DIR, 'flow', 'code-forks');
  function forkHasCopy(s, t) {
    return Boolean(t.endCommit && (isNodeSession(s) ? nodeSnapReady(s) : s.isGit && s.baseCommit));
  }
  // 这一轮能不能原样接上对话（只是提示，真分叉时再核对；接不上就带对话记录）
  function forkHow(s, t) {
    if (!t.sid) return 'carry';
    const p = DRIVERS[s.executor]?.protocol;
    if (p === 'claude-stream') return 'exact';
    if (p === 'codex-app-server') return t.turnId ? 'exact' : 'carry';
    return s.turns.at(-1)?.n === t.n && t.sid === s.sid ? 'exact' : 'carry';
  }
  async function forkConversation(s, ns, k, where) {
    const t = s.turns.find((x) => x.n === k);
    const how = forkHow(s, t);
    if (how !== 'exact') return { ok: false, reason: !t.sid ? '这一轮没记下会话号' : '只能从最后一轮原样接上' };
    const isNode = isNodeSession(s);
    try {
      if (DRIVERS[s.executor]?.protocol === 'claude-stream') {
        // 同一个会话号下的连续几轮（回到这里 / 编辑重来之后会换会话号）
        const run = [];
        for (const x of s.turns) { if (x.sid === t.sid) run.push(x); else if (x.n < k) run.length = 0; else break; }
        const texts = run.map((x) => String(s.msgs.find((m) => m.n === x.userMsgN)?.text || ''));
        const keep = run.findIndex((x) => x.n === k) + 1;
        const r = isNode
          ? await nodeAct(s, 'fork-claude', { sid: t.sid, slot: s.slot || 'default', texts, keep, ...(s.forkId && { fromForkId: s.forkId }) }, { where })
          : await codeFork.forkClaudeLog({ home: HOME, slot: s.slot || 'default', cwd: s.cwd, sid: t.sid, texts, keep, ...(ns.cwd !== s.cwd && { newCwd: ns.cwd }) });
        return r.ok ? { ok: true, sid: r.sid } : { ok: false, reason: r.reason || '会话文件对不上' };
      }
      const r = isNode
        ? await nodeAct(s, 'fork-session', { executor: s.executor, slot: s.slot || 'default', sid: t.sid, turnId: t.turnId || '' }, { where, timeoutMs: 90000 })
        : await driver.forkSession({ executor: s.executor, slot: s.slot || 'default', cwd: ns.cwd, sid: t.sid, turnId: t.turnId || '' });
      return r?.sid && SID_OK.test(r.sid) ? { ok: true, sid: r.sid } : { ok: false, reason: '执行者没给新会话号' };
    } catch (e) {
      return { ok: false, reason: String(e.message || e).slice(0, 120) };
    }
  }
  async function forkSession(s, k) {
    assertNoPendingRewind(s);
    if (s.running || runs.has(s.id) || sendGap.has(s.id)) throw fault(409, '还在回复中，先停下再分叉');
    if (termBusy(s)) throw fault(409, '终端里还在聊，先补回来再分叉');
    const t = (s.turns || []).find((x) => x.n === Number(k));
    if (!t) throw fault(404, '没有这一轮');
    if (!t.endedAt) throw fault(409, '这一轮还没结束');
    const isNode = isNodeSession(s);
    if (isNode && !nodeFlag(s, 'codeSnapshot')) throw fault(501, '节点 ' + s.node + ' 的版本太旧，更新后才能分叉', { code: 'NODE_SNAPSHOT_UNSUPPORTED' });
    const nid = 'cs' + crypto.randomUUID();
    const ts = now();
    const next = s.turns.find((x) => x.n > t.n);
    const keptTurns = s.turns.filter((x) => x.n <= t.n);
    const removedTurns = s.turns.filter((x) => x.n > t.n);
    const ns = structuredClone({ ...s, msgs: next ? s.msgs.filter((m) => m.n < next.userMsgN) : s.msgs, turns: keptTurns });
    delete ns.phoneAllows; // 手机上的「这个会话都允许」不带到分叉
    delete ns.lane;
    delete ns.chat;
    delete ns.solo;
    for (const tr of ns.turns || []) if (tr) delete tr.soloTurnId;
    for (const mg of ns.msgs || []) if (mg) delete mg.soloTurnId;
    delete ns.undo;
    delete ns.pendingRewind;
    for (const key of Object.keys(ns)) if (key.startsWith('_') || key === 'nodeTerm' || key === 'draft' || key === 'rewindCarry') delete ns[key];
    Object.assign(ns, {
      id: nid,
      title: (redact(String(s.title || '新会话')).slice(0, 72) + ' · 分叉').slice(0, 80),
      sid: '',
      pinned: false,
      running: false,
      status: 'idle',
      activity: null,
      pendingApproval: null,
      pendingQuestion: null,
      pendingPlan: null,
      queueHold: false,
      queue: [],
      runPid: undefined,
      cost: keptTurns.reduce((n, x) => n + (Number(x.stamp?.costUsd) || 0), 0),
      createdAt: ts,
      upd: ts,
      forkOf: { id: s.id, title: String(s.title || '').slice(0, 80), turn: t.n, at: ts },
    });
    delete ns.runPid;
    // 文件：git 目录从第 k 轮结束的快照检出独立副本，引用（每轮快照）复制过去，撤销 / 回到这里照常能用
    let files = 'shared';
    if (forkHasCopy(s, t)) {
      const origin = s.forkOf?.cwd || s.cwd;
      if (isNode) {
        await nodeAct(s, 'worktree-add', { commit: t.endCommit }, { where: { ...nodeWhere(s), forkId: nid }, timeoutMs: 180000 });
        ns.forkId = nid;
        ns.forkOf.commit = t.endCommit;
        await nodeAct(s, 'refs-copy', { to: nid, turns: keptTurns.map((x) => x.n) }, { where: { ...nodeWhere(s), forkId: undefined } })
          .catch(() => { /* 引用复制不上：撤销按钮会置灰，不影响对话 */ });
      } else {
        const dest = codeFork.forkDir(FORKS_DIR, nid);
        // 外置存底也一样：worktree 登记在存底仓库里，副本目录照旧（带 .git 文件），新会话按副本里的 .git 用
        const wt = await codeFork.addWorktree({ cwd: s.cwd, commit: t.endCommit, dest, ...gitOf(s) });
        ns.cwd = wt.cwd;
        const ost = originStore(s);
        Object.assign(ns.forkOf, { commit: t.endCommit, cwd: origin, root: wt.root, ...(snapStore.isExt(ost) && { store: snapStore.brief(ost) }) });
        delete ns.store;
        await codeFork.copyRefs({ cwd: s.cwd, from: s.id, to: nid, turns: keptTurns.map((x) => x.n), ...gitOf(s) })
          .catch(() => { /* 同上 */ });
      }
      files = 'copy';
    }
    rebuildTrackedFromTurns(ns, { removedTurns, revertFiles: files === 'copy' });
    const where = { ...nodeWhere(ns), sessionId: s.id };
    const conv = await forkConversation(s, ns, t.n, where);
    if (conv.ok) ns.sid = conv.sid; else ns.rewindCarry = ns.msgs.length > 0 ? 'fork' : false;
    const note = '从「' + (s.title || '新会话') + '」第 ' + t.n + ' 轮分叉。'
      + (files === 'copy' ? '文件在独立副本里改，原目录不动；做完点「带回原目录」。' : '这一轮没有可用的存底，和原会话共用文件夹。改动会直接写到原文件夹里。')
      + (conv.ok ? '对话原样接上。' : '对话没能原样接上（' + conv.reason + '），下一句会带上前面的对话记录。');
    pushMsg(ns, 'sys', note);
    sessions.set(nid, ns);
    await saveSessionAsync(ns);
    pruneOldSessions(ns.id);
    return ns;
  }
  // 带回原目录：先整体检查，有一个文件打不上就一个都不写
  async function bringBackFork(s, { dryRun = false } = {}) {
    assertNoPendingRewind(s);
    if (!s.forkOf?.commit) throw fault(400, '这个会话不是带独立副本的分叉');
    if (s.running || (runs.has(s.id) && !runs.get(s.id)?.dirLocked) || sendGap.has(s.id)) throw fault(409, '还在回复中，先停下再带回');
    if (termBusy(s)) throw fault(409, '终端窗口忙，请先关闭终端窗口（节点终端点「聊完了，补回来」）');
    const src0 = sessions.get(s.forkOf.id);
    if (src0 && termBusy(src0)) throw fault(409, '原会话终端窗口忙，请先关闭终端窗口再带回');
    if (src0 && (src0.running || runs.has(src0.id)) && (src0.forkOf?.cwd || src0.cwd) === (s.forkOf.cwd || src0.cwd) && !src0.forkId && !src0.forkOf?.root) {
      throw fault(409, '原会话正在原目录里改文件，等它这一轮结束再带回');
    }
    const withTargetLock = (fn) => isNodeSession(s)
      ? codeView.withDirLock(`node:${s.node}\0${s.project}\0${s.subdir || ''}\0`, fn, { rawKey: true })
      : codeView.withDirLock(s.forkOf.cwd || s.cwd, fn);
    return withTargetLock(async () => {
      if (sessions.get(s.id) !== s) throw fault(404, '会话已删除');
      assertNoPendingRewind(s);
      if (s.running || runs.has(s.id) || sendGap.has(s.id)) throw fault(409, '还在回复中，先停下再带回');
      if (termBusy(s)) throw fault(409, '终端窗口忙，请先关闭终端窗口（节点终端点「聊完了，补回来」）');
      const src = sessions.get(s.forkOf.id);
      if (src && termBusy(src)) throw fault(409, '原会话终端窗口忙，请先关闭终端窗口再带回');
      if (src && (src.running || runs.has(src.id)) && (src.forkOf?.cwd || src.cwd) === (s.forkOf.cwd || src.cwd) && !src.forkId && !src.forkOf?.root) {
        throw fault(409, '原会话正在原目录里改文件，等它这一轮结束再带回');
      }
      const lock = { locking: true, kind: 'bring-back', dirLocked: true };
      runs.set(s.id, lock);
      try {
        const r = isNodeSession(s)
          ? await nodeAct(s, 'bring-back', { commit: s.forkOf.commit, dryRun }, { timeoutMs: 120000 })
          : await codeFork.bringBack({ forkCwd: s.cwd, baseCommit: s.forkOf.commit, cwd: s.forkOf.cwd, dryRun, ...originGit(s) });
        const files = (r.files || []).slice(0, 200).map((f) => ({ path: f.path, add: f.add, del: f.del, ...(f.bin && { bin: true }) }));
        if (r.ok && !dryRun && !r.empty) {
          s.forkOf.broughtAt = now();
          pushMsg(s, 'sys', '已把独立副本里的 ' + files.length + ' 个文件改动带回原目录（' + (s.forkOf.cwd || s.project || '') + '）。');
          await saveSessionAsync(s);
        }
        return { ok: Boolean(r.ok), ...(r.empty && { empty: true }), ...(r.conflict && { conflict: true, conflicts: r.conflicts || [] }), files };
      } finally {
        if (runs.get(s.id) === lock) runs.delete(s.id);
      }
    });
  }
  // 删会话 / 自动清理时把独立副本一起删（节点不在线就留着）
  async function dropForkCopy(s) {
    if (isNodeSession(s)) {
      if (s.forkId && nodeFlag(s, 'codeSnapshot')) await nodeAct(s, 'worktree-remove', {}).catch(() => { /* 节点不在线就留着 */ });
    } else if (s.forkOf?.root) {
      await codeFork.removeWorktree({ cwd: s.forkOf.cwd, dest: s.forkOf.root, ...originGit(s) }).catch(() => { /* 原目录不在了也没关系 */ });
    }
  }

  // ---------------------------------------------------------------- 重建退回后的续接上下文提示词
  function buildRewindContextPrompt(s, userText) {
    if (!s.rewindCarry || s.sid) return userText;
    const history = [];
    let budget = 8000;
    for (const m of [...s.msgs].reverse()) {
      if (m.role !== 'user' && m.role !== 'assistant') continue;
      const line = (m.role === 'user' ? '用户：' : '助手：') + String(m.text || '').slice(0, 1500);
      if (budget - line.length < 0 && history.length) break;
      budget -= line.length;
      history.unshift(line);
    }
    if (!history.length) return userText;
    return (s.rewindCarry === 'fork' ? '以下是分叉前的对话记录：\n' : '以下是回退前的对话上下文：\n') + history.join('\n\n') + '\n\n用户最新消息：\n' + userText;
  }

  // ---------------------------------------------------------------- 本机轮次执行（复用 remote/code-driver.js）
  // 驱动接到任务后还可能在等 Claude 的权限服务和工具探测，这时还没有进程可杀。
  function beforeLocalSpawn(run) {
    return run.abortStartup && !run.proc && !run.acpClient && !run.codexClient && !run.turn?.endedAt;
  }

  async function assertLocalSlotProxy(executor, slot) {
    if (!CONF_DIR || !executor) return;
    let slotProxy = '';
    try {
      const nc = require('../local/node-config.js');
      slotProxy = nc.hasSlotProxy(nc.read(CONF_DIR), executor, slot || 'default');
    } catch { /* 纯远端部署或未建 node.json 时跳过本机专属代理校验 */ }
    if (!slotProxy) return;
    let check;
    try { check = require('../local/slot-proxy.js').assertProxyReady; } catch { /* 无本机模块时跳过 */ }
    if (check) await check(slotProxy, { slot: slot || 'default' });
  }

  async function executeLocalTurn(s, turn, promptText, run, permCap) {
    const t0 = turn.startedAt;
    const dMeta = DRIVERS[s.executor];
    let outcome = { ok: false, failed: true, cost: 0, tok: null, errText: '' };
    try {
      await assertLocalSlotProxy(s.executor, s.slot);
      outcome = await driver.runTurn({
        sessionId: s.id,
        turnN: turn.n,
        executor: s.executor,
        cwd: s.cwd,
        refDirs: s.refDirs || [],
        slot: s.slot || 'default',
        pick: s.pick || '',
        model: s.model || '',
        effort: s.effort || '',
        sid: s.sid || '',
        init: s.init || null,
        images: run.images || [],
        permMode: turn.permMode,
        permCap,
        promptText,
        initialTodos: Array.isArray(s.todos) ? s.todos : [],
        allowFreshOnMissing: false,
        run,
        startupSignal: run.startup.controller.signal,
        gate: gateForDriver(s, run, turn),
        onPid(pid) {
          if (s.activity?.state === 'starting') setActivity(s, 'thinking', '思考中');
          s.runPid = pid;
          s.runStart = String(getProcessStartId(pid) || '');
          s.runStartedAt = now();
          void queueTurnSave(s, run, ['runPid', 'runStart', 'runStartedAt', 'upd']);
        },
        onSid(sid) {
          s.sid = sid;
          delete s.rewindCarry;
          void queueTurnSave(s, run, ['sid', 'upd']);
        },
        onModel(model) {
          s.model = model;
        },
        onInit(init) {
          s.init = init;
          rememberCommands(s, init);
          void queueTurnSave(s, run, ['sid', 'model', 'init', 'upd']);
        },
        onActivity(state, label, detail) {
          setActivity(s, state, label, detail);
        },
        onText(text, model) {
          pushMsg(s, 'assistant', text, { model: model || s.model || '', turnN: turn.n, ...(turn.soloTurnId && { soloTurnId: turn.soloTurnId }) });
          void queueTurnSave(s, run, ['msgs', 'n', 'turns', 'activity', 'ctx', 'ctxUpdatedAt', 'upd']);
        },
        onSys(text, extra = {}) {
          pushMsg(s, 'sys', text, { ...(extra.err && { err: true }), turnN: turn.n });
          void queueTurnSave(s, run, ['msgs', 'n', 'upd']);
        },
        onStepStart(stepInput) {
          addStep(s, turn, stepInput);
          void queueTurnSave(s, run, ['msgs', 'n', 'turns', 'activity', 'upd']);
        },
        onStepEnd(stepId, status, extra = {}) {
          finishStep(turn, stepId, status, extra);
          void queueTurnSave(s, run, ['turns', 'upd']);
        },
        onTodos(todos) {
          s.todos = todos;
          emitEvent(s, 'todos', { todos: s.todos.map((x) => ({ ...x })) });
          void queueTurnSave(s, run, ['todos', 'upd']);
        },
        onContext(patch) {
          applyContextPatch(s, patch);
          void queueTurnSave(s, run, ['ctx', 'ctxMax', 'ctxUpdatedAt', 'ctxByType', 'ctxBreakdown', 'ctxBreakdownSource', 'ctxBreakdownReason', 'ctxMcpTools', 'upd']);
        },
        onCost(delta) {
          s.cost = (s.cost || 0) + delta;
        },
        async onAllowSession(allowKey) {
          s.sessionAllows = [...new Set([...(s.sessionAllows || []), allowKey])];
          await saveSessionAsync(s, ['sessionAllows', 'upd']).catch(() => { /* 写盘失败不影响本次放行 */ });
        },
        hasAllowKey(allowKey) {
          return Array.isArray(s.sessionAllows) && s.sessionAllows.includes(allowKey);
        },
        requestApproval(reqInfo) {
          return waitForApproval(s, turn, reqInfo);
        },
        requestQuestion(rawQuestions) {
          return waitForQuestion(s, turn, rawQuestions);
        },
      });
    } catch (e) {
      outcome = { ok: false, failed: !run.stopped, cost: 0, tok: null, errText: e.message };
      if (!run.stopped) pushMsg(s, 'sys', e.message || '执行出错', { err: true, turnN: turn.n });
    } finally {
      await (run.saveChain || Promise.resolve()).catch(() => { /* 写盘异常已记录在 run.fatalSaveError */ });
      if (run.fatalSaveError && !run.stopped) {
        const msg = run.fatalSaveError.message || '会话保存失败';
        if (!outcome.failed) pushMsg(s, 'sys', msg, { err: true, turnN: turn.n });
        outcome = { ...outcome, ok: false, failed: true, errText: outcome.errText || msg };
      }
      for (const [, w] of [...permWaiters.entries()]) {
        if (w.sessionId === s.id) w.resolve({ decision: 'reject', reason: '本轮已结束' });
      }
      for (const [, w] of [...questionWaiters.entries()]) {
        if (w.sessionId === s.id) w.resolve({ cancelled: true, answers: {} });
      }
      // 写闸门收尾：轮前快照快拍完了就等它；存底还在跑就不等，留给下一轮接着用（这一轮没写过文件就不提）
      const gate = run.gate;
      if (gate?.pending && !run.stopped) {
        if (gate.phase === 'snapshot') await gate.settled;
        else if (!gate.calls) gate.skip('这一轮没改文件', 'idle');
        else gate.fail('这一轮结束时存底还没完成', 'unfinished');
      }
      if (gate) gateSettledAfterStart(s, run, turn);
      const snapOk = !gate || (gate.state === 'open' && !turn.noSnap);
      let changedFromSnapshot = false;
      if (!run.stoppedDuringStart && snapOk && s.isGit && dirExists(s.cwd)) {
        try {
          const endSnap = await codeView.takeSnapshot(s.cwd, s.id, `t${turn.n}-end`, {
            parentCommit: turn.startCommit || s.baseCommit,
            message: `turn ${turn.n} end`,
            ...gitOf(s),
          });
          noteGitWarning(s, endSnap?.gitWarning);
          if (endSnap?.commit) {
            turn.endCommit = endSnap.commit;
            if (run.startTree && run.startTree === endSnap.tree) {
              // 两个提交不同，树相同就能确定没有文件改动，不用另外查询仓库并跑两次 diff。
              turn.changedFiles = [];
              changedFromSnapshot = true;
            } else if (turn.startCommit) {
              const diff = await codeView.diffBetween(s.cwd, turn.startCommit, turn.endCommit, { ...gitOf(s), redact }).catch(() => null);
              if (diff) {
                turn.changedFiles = diff.fileList;
                changedFromSnapshot = true;
              }
            }
          }
        } catch (snapErr) {
          pushMsg(s, 'sys', '本轮结束快照失败：' + (snapErr?.message || '未知错误'), { err: true, turnN: turn.n });
        }
      } else {
        const seen = new Map();
        for (const st of turn.steps) {
          if ((st.kind === 'create' || st.kind === 'edit') && st.file) {
            seen.set(st.file, { path: st.file, st: st.kind === 'create' ? 'A' : 'M', add: 0, del: 0, bin: false });
          }
        }
        turn.changedFiles = [...seen.values()];
      }
      turn.changedSource = changedFromSnapshot ? 'snapshot' : 'steps';
      recordTrackedFromFiles(s, turn.changedFiles);
      const endedAt = now();
      turn.endedAt = endedAt;
      turn.status = run.stopped ? 'stopped' : outcome.failed ? 'failed' : 'completed';
      explainRejection(s, run, turn);
      notifyPhone();
      if (s.sid) turn.sid = s.sid; // 这一轮在哪个会话号下跑的（从此处分叉按会话号找会话文件）
      if (outcome.turnId) turn.turnId = outcome.turnId; // Codex 轮号（从此处分叉按轮切）
      turn.summary = summarizeSteps(turn.steps, turn.changedFiles, turn.overflowSummary);
      const durationMs = Math.max(0, endedAt - t0);
      turn.stamp = {
        durationMs,
        durationSecs: Math.round(durationMs / 1000),
        costUsd: Number(outcome.cost) || 0,
        filesChanged: turn.changedFiles.length,
        add: turn.summary.add,
        del: turn.summary.del,
        tok: outcome.tok || null,
        model: s.model || s.pick || '',
        finishedAt: endedAt,
      };
      if (turn.permMode === 'plan' && turn.status === 'completed') {
        const planText = s.msgs.findLast((m) => m.turnN === turn.n && m.role === 'assistant')?.text || '';
        if (planText) {
          turn.plan = { status: 'ready', text: planText, createdAt: endedAt };
          s.pendingPlan = { turnN: turn.n, text: planText, status: 'ready', createdAt: endedAt };
        }
      }
      if (s.terminalLogSid && /^[\w-]{1,128}$/.test(s.sid || '')) {
        try { markWebOffset(s); } catch { /* 忽略临时不可读 */ }
      }
      if (auth) {
        if (outcome.failed) auth.mark?.(s.executor, s.slot || 'default', redact(outcome.errText || ''));
        else if (outcome.ok) auth.ok?.(s.executor, s.slot || 'default');
      }
      if (usage) {
        try {
          await usage.record({
            kind: 'code',
            id: s.id,
            executor: s.executor,
            account: s.slot || 'default',
            model: s.model || s.pick || '',
            status: turn.status,
            ...(flowSolo.isSoloTargetTurn(s, turn) ? { lane: 'solo', chat: s.chat || '' } : {}),
            secs: turn.stamp.durationSecs,
            tok: outcome.tok,
            cost: outcome.cost,
            err: outcome.failed,
          });
        } catch { /* 用量记录失败不影响会话结束 */ }
      }
      run.releaseClaim(outcome.ok);
      if (run.stopped && !run.steer) {
        pushMsg(s, 'sys', '（已停止）' + (!run.forceDequeue && s.queue?.length ? '，待发内容留在草稿箱，请核对后手动发送。' : ''), { turnN: turn.n });
      } else if (run.steer) {
        pushMsg(s, 'sys', '（已插话，这一轮先停下）', { turnN: turn.n });
      }
      run.finishing = true;
      delete s.runPid;
      delete s.runStart;
      delete s.runStartedAt;
      s.running = false;
      s.status = turn.status === 'completed' ? 'idle' : turn.status;
      s.activity = null;
      s.pendingApproval = null;
      s.pendingQuestion = null;
      s.upd = now();
      try {
        await saveSessionAsync(s);
      } catch (saveErr) {
        if (saveErr && saveErr.transient && turn.status === 'completed') {
          turn.status = 'failed';
          s.status = 'failed';
          pushMsg(s, 'sys', saveErr.message || '会话保存失败', { err: true, turnN: turn.n });
        }
      } finally {
        clearRun(s.id, run);
      }
      turnEnded(s, turn, outcome.errText);

      const willDequeue = Boolean(
        s.queue?.length && (run.forceDequeue || run.steer || (!run.stopped && !s.queueHold))
      );
      // 存底不卡对话 D：这一轮结束、会话空下来，过一会儿在后台把外置存底的索引刷到最新（下一轮的轮前快照只处理之后变了的文件）
      if (!willDequeue && !closed) idleStore.schedule(s.store);
      if (!willDequeue && dMeta.protocol === 'claude-stream' && turn.status === 'completed' && s.sid && !run.stopped && !closed) {
        const expectedSid = s.sid;
        void driver.fetchClaudeContextBreakdown({
          sessionId: s.id,
          executor: s.executor,
          cwd: s.cwd,
          slot: s.slot || 'default',
          expectedSid,
          isStillValid: () => !closed && sessions.has(s.id) && s.sid === expectedSid,
          async onResult(patch) {
            applyContextPatch(s, patch);
            const was = s.upd; s.upd = now();
            s.ctxBump = { from: was, to: s.upd }; // 只是用量明细到了：撤销 / 分叉拿着上一个 upd 来不算「有新内容」
            if (!closed && sessions.has(s.id)) {
              emitEvent(s, 'context', { context: buildContextObj(s) });
            }
            await saveSessionAsync(s, ['ctx', 'ctxMax', 'ctxUpdatedAt', 'ctxBreakdown', 'ctxBreakdownSource', 'ctxBreakdownReason', 'ctxMcpTools', 'upd'])
              .catch(() => { /* 后台补录分项写盘失败不影响已完成轮次 */ });
          },
        });
      }

      if (willDequeue) {
        await dequeueNextMessage(s, run);
      }
    }
  }

  async function sendQueued(s, item, index, phone) {
    const result = await send({
      id: s.id, text: item.text, model: item.model, effort: item.effort, permMode: item.permMode,
      ...(item.attachments?.length && { attachments: item.attachments }),
      ...(item.messageKey && { messageKey: item.messageKey }),
    }, s, { imageRefs: item.images, phone, grant: queuedGrants.get(item) });
    if (!result.unsent) return result;
    // 点停止时这条已经从队列取走，还没有记进会话。连同原来的图片引用放回去。
    s.queue.splice(Math.min(index, s.queue.length), 0, item);
    s.queueHold = s._queueHoldDirty = s._queueDirty = true;
    s.upd = now();
    await saveSessionAsync(s, ['queue', 'queueHold', 'upd']).catch(() => { /* 保留内存中的草稿 */ });
    return { ...sessionBrief(s, phone), unsent: true };
  }

  async function dequeueNextMessage(s, run) {
    // 手机点「立即发送」到上一轮真正退出有间隔，期间可能调序、取回或收紧了权限。
    if (run.phonePick && s.queue[0] !== run.phonePick.item) {
      s.queueHold = s._queueHoldDirty = true;
      await saveSessionAsync(s, ['queueHold', 'upd']);
      return;
    }
    const next = s.queue.shift();
    s._queueDirty = true;
    if (!next) return;
    try {
      const phone = queuedPhone(next, run.phonePick);
      phone?.check();
      if (phone) checkPhoneQueue(s, [next]);
      await saveSessionAsync(s, ['queue', 'upd']);
      return await sendQueued(s, next, 0, phone);
    } catch (e) {
      s.queue.unshift(next);
      s.queueHold = true;
      s._queueDirty = s._queueHoldDirty = true;
      pushMsg(s, 'sys', '没发出去，原文留在草稿箱。' + e.message, { err: true });
      await saveSessionAsync(s, ['queue', 'queueHold', 'msgs', 'n', 'upd']).catch(() => { /* 保留坏文件 */ });
    }
  }

  // ---------------------------------------------------------------- CM-B 节点通道收尾与断线处理
  async function disconnectNodeRun(sessionId, run, reason = '节点断开') {
    if (!run || !run.remote || run.finishing) return;
    const s = sessions.get(sessionId);
    if (!s) {
      clearRun(sessionId, run);
      return;
    }
    if (run.stoppedDuringStart && run.turn) {
      return finalizeNodeRun(s, run, { status: 'stopped', changedFiles: [] });
    }
    run.finishing = true;
    await (run.saveChain || Promise.resolve()).catch(() => { /* 忽略前序写盘异常 */ });
    const endedAt = now();
    const turn = run.turn;
    if (turn) {
      turn.status = 'disconnected';
      turn.endedAt = endedAt;
      turn.disconnectReason = reason;
      turn.summary = summarizeSteps(turn.steps, turn.changedFiles, turn.overflowSummary);
    }
    run.pendingDecisions?.clear();
    if (run.questionQueue) run.questionQueue.length = 0;
    s.running = false;
    s.status = 'disconnected';
    s.disconnectReason = reason;
    s.activity = null;
    s.pendingApproval = null;
    s.pendingQuestion = null;
    pushMsg(s, 'sys', '（节点断开，上一轮未完成；节点重新上线后可继续发送）', {
      interrupted: true,
      disconnected: true,
      ...(turn && { turnN: turn.n }),
    });
    s.upd = endedAt;
    if (usage && turn) {
      try {
        await usage.record({
          kind: 'code',
          id: s.id,
          executor: s.executor,
          account: s.slot || 'default',
          model: s.model || s.pick || '',
          status: 'disconnected',
          ...(flowSolo.isSoloTargetTurn(s, turn) ? { lane: 'solo', chat: s.chat || '' } : {}),
          secs: Math.max(0, Math.round((endedAt - (turn.startedAt || endedAt)) / 1000)),
          tok: null,
          cost: 0,
          err: true,
        });
      } catch { /* 用量记录失败不影响断线收尾 */ }
    }
    notifyPhone();
    try {
      await saveSessionAsync(s);
    } catch { /* 保留坏文件不覆盖 */ } finally {
      clearRun(sessionId, run);
    }
    if (turn) turnEnded(s, turn, reason);
  }

  async function finalizeNodeRun(s, run, body) {
    if (!run || !run.remote || run.finishing) return;
    run.finishing = true;
    const turn = run.turn;
    const t0 = turn.startedAt;
    await (run.saveChain || Promise.resolve()).catch(() => { /* 写盘异常已记入 fatalSaveError */ });
    if (body.sid) {
      s.sid = body.sid;
      delete s.rewindCarry;
      turn.sid = body.sid; // 这一轮在哪个会话号下跑的（从此处分叉时按会话号找会话文件）
    }
    if (body.turnId) turn.turnId = body.turnId; // Codex 轮号（从此处分叉按轮切）
    if (body.snap) {
      s.isGit = body.snap.isGit;
      if (body.snap.base && !s.baseCommit) s.baseCommit = body.snap.base;
      if (body.snap.start) turn.startCommit = body.snap.start;
      if (body.snap.end) turn.endCommit = body.snap.end;
      // 写闸门那一轮没拍成轮前快照：这一轮不能一键恢复（跟本机会话同一套说法）；钩子没生效过就以后都先拍再开跑
      if (body.snap.noHook && !s.gateNoHook) s.gateNoHook = true;
      if (body.snap.noSnap && !turn.noSnap) {
        const text = NOSNAP_TEXT[body.snap.noSnap] || body.snap.noSnapText || '存底没成功';
        turn.noSnap = { reason: body.snap.noSnap, text: redact(String(text)).slice(0, 300) };
        delete turn.startCommit;
        pushMsg(s, 'sys', `这一轮的改动不能一键恢复：${turn.noSnap.text}`, { turnN: turn.n });
      }
    }
    if (body.model) s.model = body.model;
    if (body.contextLost) turn.contextLost = true;
    if (body.context) applyContextPatch(s, body.context);
    if (Number.isFinite(body.cost) && body.cost > 0) {
      s.cost = (s.cost || 0) + Number(body.cost);
    }
    if (Array.isArray(body.changedFiles)) {
      turn.changedFiles = body.changedFiles;
      recordTrackedFromFiles(s, turn.changedFiles);
    }
    const endedAt = now();
    turn.endedAt = endedAt;
    let finalStatus = body.status;
    if (run.fatalSaveError && !run.stopped) {
      finalStatus = 'failed';
      pushMsg(s, 'sys', run.fatalSaveError.message || '会话保存失败', { err: true, turnN: turn.n });
    } else if (run.stopped && finalStatus !== 'stopped') {
      finalStatus = 'stopped';
    }
    if (finalStatus === 'failed' && body.errText && !s.msgs.some((m) => m.turnN === turn.n && m.err)) {
      pushMsg(s, 'sys', body.errText, { err: true, turnN: turn.n });
    }
    turn.status = finalStatus;
    explainRejection(s, run, turn);
    notifyPhone();
    turn.summary = summarizeSteps(turn.steps, turn.changedFiles, turn.overflowSummary);
    const durationMs = Math.max(0, endedAt - t0);
    turn.stamp = {
      durationMs,
      durationSecs: Math.round(durationMs / 1000),
      costUsd: Number(body.cost) || 0,
      filesChanged: (turn.changedFiles || []).length,
      add: turn.summary.add,
      del: turn.summary.del,
      tok: body.tok || null,
      model: s.model || s.pick || '',
      finishedAt: endedAt,
    };
    if (turn.permMode === 'plan' && turn.status === 'completed') {
      const planText = s.msgs.findLast((m) => m.turnN === turn.n && m.role === 'assistant')?.text || '';
      if (planText) {
        turn.plan = { status: 'ready', text: planText, createdAt: endedAt };
        s.pendingPlan = { turnN: turn.n, text: planText, status: 'ready', createdAt: endedAt };
      }
    }
    if (usage) {
      try {
        await usage.record({
          kind: 'code',
          id: s.id,
          executor: s.executor,
          account: s.slot || 'default',
          model: s.model || s.pick || '',
          status: turn.status,
          ...(flowSolo.isSoloTargetTurn(s, turn) ? { lane: 'solo', chat: s.chat || '' } : {}),
          secs: turn.stamp.durationSecs,
          tok: body.tok || null,
          cost: Number(body.cost) || 0,
          err: turn.status === 'failed',
        });
      } catch { /* 用量记录失败不影响会话结束 */ }
    }
    if (run.stopped && !run.steer) {
      pushMsg(s, 'sys', '（已停止）' + (!run.forceDequeue && s.queue?.length ? '，待发内容留在草稿箱，请核对后手动发送。' : ''), { turnN: turn.n });
    } else if (run.steer) {
      pushMsg(s, 'sys', '（已插话，这一轮先停下）', { turnN: turn.n });
    }
    run.pendingDecisions?.clear();
    if (run.questionQueue) run.questionQueue.length = 0;
    s.running = false;
    s.status = turn.status === 'completed' ? 'idle' : turn.status;
    delete s.disconnectReason;
    s.activity = null;
    s.pendingApproval = null;
    s.pendingQuestion = null;
    s.upd = endedAt;
    try {
      await saveSessionAsync(s);
    } catch (saveErr) {
      if (saveErr && saveErr.transient && turn.status === 'completed') {
        turn.status = 'failed';
        s.status = 'failed';
        pushMsg(s, 'sys', saveErr.message || '会话保存失败', { err: true, turnN: turn.n });
      }
    } finally {
      clearRun(s.id, run);
    }
    turnEnded(s, turn, body.errText);
    const willDequeue = Boolean(
      s.queue?.length && (run.forceDequeue || run.steer || (!run.stopped && !s.queueHold))
    );
    if (willDequeue) {
      await dequeueNextMessage(s, run);
    }
  }

  async function requireOwnedNodeSession(nodeName, sessionId) {
    let s = sessions.get(sessionId);
    if (!s) {
      try { s = await loadSessionByIdAsync(sessionId); } catch { s = null; }
    }
    if (!s || !isNodeSession(s) || s.node !== nodeName) {
      throw fault(403, '节点无权访问此会话');
    }
    return s;
  }

  const nodeBridge = {
    hasActive(nodeName) {
      for (const run of runs.values()) {
        if (run.remote && run.node === nodeName && !run.finishing) return true;
      }
      return false;
    },
    async onPollState(nodeName, codeRunning = [], { reconcile = false, at = now() } = {}) {
      const reportedMap = new Map();
      for (const r of codeRunning) {
        reportedMap.set(`${r.sessionId}:${r.turnN}:${r.seq}`, r);
      }
      for (const [sid, run] of [...runs.entries()]) {
        if (!run.remote || run.node !== nodeName || run.finishing) continue;
        const k = `${run.sessionId}:${run.turnN}:${run.seq}`;
        const rep = reportedMap.get(k);
        if (rep) {
          run.nodeAcked = true;
          run.leaseAt = at;
        } else if (reconcile && (run.nodeAcked || run.dispatchedAt > 0)) {
          await disconnectNodeRun(sid, run, '节点断开');
        }
      }
    },
    dispatch(nodeName, codeRunning = []) {
      const codeTurns = [];
      const codeCancel = [];
      const codeDecisions = [];
      // 控制面重启或轮次已结束，但节点仍在跑旧轮次 -> 通知节点停止孤儿进程
      for (const r of codeRunning) {
        const run = runs.get(r.sessionId);
        if (!run || !run.remote || run.node !== nodeName || run.turnN !== r.turnN || run.seq !== r.seq || run.finishing) {
          codeCancel.push({ sessionId: r.sessionId, turnN: r.turnN, seq: r.seq, reason: 'obsolete' });
        }
      }
      for (const run of runs.values()) {
        if (!run.remote || run.node !== nodeName || run.finishing) continue;
        if (run.stopRequested) {
          codeCancel.push({ sessionId: run.sessionId, turnN: run.turnN, seq: run.seq, reason: run.stopReason || 'stop' });
          continue;
        }
        if (!run.spec) continue; // 附件和会话还没存好，停止时不能把半轮发给执行机。
        if (!run.nodeAcked) {
          if (!run.dispatchedAt) run.dispatchedAt = now();
          if (now() - run.dispatchedAt > UNACKED_MS) {
            void finalizeNodeRun(sessions.get(run.sessionId), run, { status: 'failed', errText: '节点一直没有领取这一轮（可能节点版本和控制面不一致），请更新节点后重新发送', changedFiles: [] });
            continue;
          }
          run.leaseAt = now();
          codeTurns.push(run.spec);
        }
        for (const dec of run.pendingDecisions.values()) {
          codeDecisions.push(dec);
        }
      }
      return { codeTurns, codeCancel, codeDecisions };
    },
    async onEvents(nodeName, body) {
      const s = await requireOwnedNodeSession(nodeName, body.sessionId);
      const run = runs.get(s.id);
      if (!run || !run.remote || run.node !== nodeName || run.turnN !== body.turnN || run.seq !== body.seq || run.finishing) {
        throw fault(409, '轮次已失效');
      }
      run.nodeAcked = true;
      run.leaseAt = now();
      const turn = run.turn;
      const dirtyKeys = new Set(['upd']);
      for (const item of body.items) {
        if (item.evSeq <= (turn.lastNodeEvSeq || 0)) continue;
        turn.lastNodeEvSeq = item.evSeq;
        if (item.op === 'sid') {
          s.sid = item.sid;
          delete s.rewindCarry;
          dirtyKeys.add('sid');
        } else if (item.op === 'model') {
          s.model = item.model;
          dirtyKeys.add('model');
        } else if (item.op === 'init') {
          s.init = {
            tools: Array.isArray(item.init?.tools) ? item.init.tools : [],
            mcpServers: Array.isArray(item.init?.mcpServers) ? item.init.mcpServers : [],
            skills: Array.isArray(item.init?.skills) ? item.init.skills : [],
            ...(Array.isArray(item.init?.commands) && { commands: item.init.commands }),
            ...(Array.isArray(item.init?.termCommands) && { termCommands: item.init.termCommands }),
            ...(Array.isArray(item.init?.plugins) && { plugins: item.init.plugins }),
            cwd: s.cwd,
            model: s.model || '',
            executor: s.executor,
            at: item.at || now(),
          };
          rememberCommands(s, s.init);
          dirtyKeys.add('init');
        } else if (item.op === 'activity') {
          setActivity(s, item.state, item.label, item.detail);
          dirtyKeys.add('activity');
        } else if (item.op === 'text') {
          pushMsg(s, 'assistant', item.text, { model: item.model || s.model || '', turnN: turn.n });
          dirtyKeys.add('msgs'); dirtyKeys.add('n');
        } else if (item.op === 'sys' && item.gitWarning) {
          noteGitWarning(s, item.text);
          dirtyKeys.add('gitWarningShown'); dirtyKeys.add('msgs'); dirtyKeys.add('n');
        } else if (item.op === 'sys') {
          pushMsg(s, 'sys', item.text, {
            ...(item.err && { err: true }),
            ...(item.contextLost && { contextLost: true }),
            turnN: turn.n,
          });
          if (item.contextLost) {
            turn.contextLost = true;
            s.sid = '';
            dirtyKeys.add('sid'); dirtyKeys.add('turns');
          }
          dirtyKeys.add('msgs'); dirtyKeys.add('n');
        } else if (item.op === 'step_start') {
          addStep(s, turn, {
            id: item.step?.id,
            toolName: item.step?.toolName,
            input: {
              ...(item.step?.file && { path: item.step.file }),
              ...(item.step?.command && { command: item.step.command }),
            },
            title: item.step?.title || item.step?.toolName,
            parent: item.step?.parent,
            status: 'running',
          });
          const ns = turn.steps.at(-1);
          if (ns && typeof item.step?.input === 'string' && ns.kind === 'mcp') ns.input = redact(item.step.input).slice(0, 1500);
          if (ns && item.step?.range && ns.kind === 'read') ns.range = { from: item.step.range.from, ...(item.step.range.to && { to: item.step.range.to }) };
          if (ns && item.step?.background === true && ns.kind === 'run') ns.background = true;
          dirtyKeys.add('turns'); dirtyKeys.add('activity');
        } else if (item.op === 'step_end') {
          finishStep(turn, item.stepId, item.status, { ...(typeof item.output === 'string' && { output: item.output }) });
          dirtyKeys.add('turns');
        } else if (item.op === 'todos') {
          s.todos = item.todos;
          emitEvent(s, 'todos', { todos: s.todos.map((x) => ({ ...x })) });
          dirtyKeys.add('todos');
        } else if (item.op === 'context') {
          applyContextPatch(s, item.patch);
          emitEvent(s, 'context', { context: buildContextObj(s) });
          for (const k of ['ctx', 'ctxMax', 'ctxUpdatedAt', 'ctxByType', 'ctxBreakdown', 'ctxBreakdownSource', 'ctxBreakdownReason', 'ctxMcpTools']) dirtyKeys.add(k);
        } else if (item.op === 'approval') {
          const card = { ...item.approval, title: redact(item.approval.title), detail: redact(item.approval.detail),
            ...(item.approval.command !== undefined && { command: redact(item.approval.command) }),
            ...(item.approval.file !== undefined && { file: redact(item.approval.file) }) };
          Object.assign(card, phoneApproval(s, card, item.approval));
          if (!run.spec?.windowProof && !findNodeInfo(run.node)?.requiresApproval && allowedOnPhone(s, card)) {
            nodeDecision(run, card.aid, 'allow', '', true);
            nodes?.wake?.(s.node);
            continue;
          }
          // 并行的批准请求排队，一次只亮一张（同本机 waitForApproval）
          if (s.pendingApproval && s.pendingApproval.aid !== card.aid) { (run.approvalQueue ||= []).push(card); continue; }
          s.pendingApproval = card;
          turn.status = 'waiting_approval';
          setActivity(s, 'waiting_approval', '等你批准', card.title);
          dirtyKeys.add('pendingApproval'); dirtyKeys.add('turns'); dirtyKeys.add('activity');
        } else if (item.op === 'approval_done') {
          run.pendingDecisions.delete(item.aid);
          if (run.approvalQueue) run.approvalQueue = run.approvalQueue.filter(c => c.aid !== item.aid);
          if (s.pendingApproval?.aid === item.aid) {
            s.pendingApproval = run.approvalQueue?.shift() || null;
            if (s.pendingApproval) { setActivity(s, 'waiting_approval', '等你批准', s.pendingApproval.title); dirtyKeys.add('activity'); }
          }
          if (!s.pendingApproval && turn.status === 'waiting_approval') turn.status = 'running';
          dirtyKeys.add('pendingApproval'); dirtyKeys.add('turns');
        } else if (item.op === 'question') {
          if (s.pendingQuestion && s.pendingQuestion.qid !== item.question.qid) {
            (run.questionQueue ||= []).push(item.question);
            continue;
          }
          s.pendingQuestion = item.question;
          turn.status = 'waiting_question';
          setActivity(s, 'waiting_question', '等你回答', item.question.questions?.[0]?.question || '模型提出问题');
          dirtyKeys.add('pendingQuestion'); dirtyKeys.add('turns'); dirtyKeys.add('activity');
        } else if (item.op === 'question_done') {
          run.pendingDecisions.delete(item.qid);
          const qIdx = (run.questionQueue || []).findIndex(q => q.qid === item.qid);
          const queuedQ = qIdx >= 0 ? run.questionQueue.splice(qIdx, 1)[0] : null;
          const pendingQ = s.pendingQuestion?.qid === item.qid ? s.pendingQuestion : queuedQ;
          if (!item.cancelled && pendingQ) {
            recordQuestionAnswer(s, turn, item.qid, pendingQ.questions, item.answers || {});
            dirtyKeys.add('msgs'); dirtyKeys.add('n');
          }
          if (s.pendingQuestion?.qid === item.qid) {
            s.pendingQuestion = run.questionQueue?.shift() || null;
            if (s.pendingQuestion) {
              setActivity(s, 'waiting_question', '等你回答', s.pendingQuestion.questions?.[0]?.question || '模型提出问题');
              dirtyKeys.add('activity');
            }
          }
          if (!s.pendingQuestion && turn.status === 'waiting_question') turn.status = 'running';
          dirtyKeys.add('pendingQuestion'); dirtyKeys.add('turns');
        } else if (item.op === 'allow_session') {
          s.sessionAllows = [...new Set([...(s.sessionAllows || []), item.key])];
          dirtyKeys.add('sessionAllows');
        }
      }
      if (dirtyKeys.size > 1) {
        void queueTurnSave(s, run, [...dirtyKeys]);
      }
      return { ok: true };
    },
    async onResult(nodeName, body) {
      const s = await requireOwnedNodeSession(nodeName, body.sessionId);
      const alreadyDone = (s.turns || []).some((t) => t.n === body.turnN && t.dispatchSeq === body.seq && ['completed', 'failed', 'stopped'].includes(t.status));
      if (alreadyDone) return { ok: true, dup: true };
      const run = runs.get(s.id);
      if (!run || !run.remote || run.node !== nodeName || run.turnN !== body.turnN || run.seq !== body.seq) {
        throw fault(409, '轮次已失效');
      }
      if (run.finishing) return { ok: true, dup: true };
      await finalizeNodeRun(s, run, body);
      return { ok: true };
    },
    async onImage(nodeName, body) {
      const s = await requireOwnedNodeSession(nodeName, body.sessionId);
      const run = runs.get(s.id);
      const ref = run && run.remote && run.turnN === body.turnN && run.seq === body.seq
        ? (run.spec?.images || []).find((r) => r.aid === body.aid) : null;
      if (!ref) throw fault(404, '这一轮没有这张图片');
      let data;
      try { data = await fsp.readFile(imageFile(s, ref)); } catch { throw fault(404, '图片文件不见了'); }
      return { aid: ref.aid, base64: data.toString('base64') };
    },
    async onContext(nodeName, body) {
      const s = await requireOwnedNodeSession(nodeName, body.sessionId);
      if (s.sid !== body.sid || s.running || runs.has(s.id)) {
        return { ok: true, ignored: true };
      }
      applyContextPatch(s, body.patch);
      s.upd = now();
      emitEvent(s, 'context', { context: buildContextObj(s) });
      await saveSessionAsync(s, ['ctx', 'ctxMax', 'ctxUpdatedAt', 'ctxBreakdown', 'ctxBreakdownSource', 'ctxBreakdownReason', 'ctxMcpTools', 'upd'])
        .catch(() => { /* 忽略后台补录分项写盘失败 */ });
      return { ok: true };
    },
    async onDisconnect(nodeName, reason = '节点断开') {
      for (const [sid, run] of [...runs.entries()]) {
        if (run.remote && run.node === nodeName && !run.finishing) {
          await disconnectNodeRun(sid, run, reason);
        }
      }
    },
    async onTick({ now: curNow = now(), started = 0, leaseMs = 90000, online } = {}) {
      for (const [sid, run] of [...runs.entries()]) {
        if (!run.remote || run.finishing) continue;
        const expired = curNow - Math.max(run.leaseAt || 0, started) > leaseMs;
        const offline = typeof online === 'function' && !online(run.node);
        if (expired || offline) {
          await disconnectNodeRun(sid, run, '节点断开');
        }
      }
    },
  };

  if (nodes?.setCodeBridge) {
    nodes.setCodeBridge(nodeBridge);
  }

  // ---------------------------------------------------------------- 定时任务到点开会话（2a）
  // 第一轮结束时告诉定时任务（上次状态 / 连续失败次数）；之后你在这个会话里接着聊的轮次不算
  function turnEnded(s, turn, errText) {
    if (!s || !turn) return;
    const err = redact(String(errText || '')).slice(0, 200);
    if (s.sched && turn.n === 1) {
      try {
        emitter.emit('sched_turn', { sessionId: s.id, sched: s.sched, status: turn.status, err });
      } catch { /* 外部监听出错不影响会话 */ }
    }
    if (flowSolo.isSoloTargetTurn(s, turn)) {
      try {
        emitter.emit('solo_turn', { sessionId: s.id, turn: turn.n, ...(turn.soloTurnId && { soloTurnId: turn.soloTurnId }), status: turn.status, err });
      } catch { /* 外部监听出错不影响会话 */ }
    }
  }
  // 每次新开一个会话。权限档按定时任务存的；本机不是 git 仓库时「自动 / 自动改文件」降成「问我」（没有快照，改动撤不回）；
  // 执行者不支持「自动」就退「自动改文件」，再不行「问我」。节点不在线 / 版本旧先报错，不留空会话。
  async function schedOpen(b = {}) {
    const env = parseEnvId(b.env || 'local');
    const executor = String(b.executor || 'claude');
    if (!DRIVERS[executor]) throw fault(400, '不支持的执行者：' + executor);
    let ok;
    let perm = VALID_SCHED_PERMS.includes(b.permMode) ? b.permMode : 'auto';
    let permNote = '';
    if (env.kind === 'node') {
      const ni = findNodeInfo(env.node);
      if (!ni) throw fault(404, '节点未登记：' + env.node);
      if (!ni.codeSession) throw fault(501, '节点版本太旧，暂不支持在节点上运行 Code 会话', { code: 'NODE_CODE_UNSUPPORTED' });
      if (!isNodeOnline(env.node)) throw fault(409, '节点 ' + env.node + ' 不在线', { code: 'NODE_OFFLINE' });
      ok = (m) => { try { validateNodePermMode(ni, executor, m); return true; } catch { return false; } };
    } else {
      await driver.ensurePermProbed(executor);
      const modes = driver.permModesFor(executor);
      ok = (m) => Boolean(modes[m]?.supported);
      // 外置存底（F）的文件夹里没有 .git，但存过底、改动撤得回，照样能自动
      if ((perm === 'auto' || perm === 'auto-edit') && !await codeView.isGitRepo(pickDir(b.cwd), { bin: gitBin }) && !snapStore.find(pickDir(b.cwd), snapStoreOpts)) {
        perm = 'ask'; permNote = '不是 git 仓库，改动撤不回，这次按「问我」跑';
      }
    }
    if (!ok(perm)) {
      const was = perm;
      perm = perm === 'auto' && ok('auto-edit') ? 'auto-edit' : 'ask';
      permNote = `${DRIVERS[executor].name} 不支持「${was}」档，这次按「${perm === 'auto-edit' ? '自动改文件' : '问我'}」跑`;
    }
    const r = await send({
      text: b.text, env: env.env, cwd: b.cwd, project: b.project, subdir: b.subdir,
      executor, model: b.model, effort: b.effort, permMode: perm, title: b.title,
    }, null, { sched: String(b.sched || '') });
    return { ...r, ...(permNote && { permNote }) };
  }
  // 定时任务看上一个会话还在不在跑（在跑 / 等批准就跳过这次）；读不到当作已结束
  async function schedState(id) {
    if (!id) return null;
    try { return sessionBrief(sessions.get(id) || await loadSessionByIdAsync(id)); } catch { return null; }
  }

  // ---- 单跳内部接线（逻辑在 remote/flow-solo.js；独立副本里做，绝不调 rewind / revertTurn）----
  const isLocalMachineSession = (s) => {
    if (!s) return false;
    if (!isNodeSession(s)) return !s.forkOf?.root;
    const defNode = getCfg?.()?.defaultNode || 'local-pc';
    return (s.node === 'local-pc' || (local && s.node === defNode)) && !s.forkId;
  };
  const dirKeyOf = (p) => flowSolo.normDirKey(p, platformName);
  function hasActiveInDir(cwd, excludeId = '') {
    let dir;
    try { dir = pickDir(cwd); } catch { dir = cwd; }
    const key = dirKeyOf(dir);
    if (!key) return false;
    for (const s of sessions.values()) {
      if (excludeId && s.id === excludeId) continue;
      if (flowSolo.isSoloSession(s) && ['running', 'checking'].includes(s.solo.state)) {
        const originKey = s.solo.origin?.realCwd || dirKeyOf(s.forkOf?.cwd || s.cwd);
        if (originKey === key) return true;
        continue;
      }
      if (!isLocalMachineSession(s) || dirKeyOf(s.cwd) !== key) continue;
      if (s.running || runs.has(s.id) || sendGap.has(s.id)) return true;
    }
    return false;
  }
  async function soloOpen(b = {}) {
    const env = parseEnvId(b.env || 'local');
    if (env.kind !== 'local') throw fault(400, '节点会话暂不支持单跳');
    const executor = String(b.executor || '');
    if (!DRIVERS[executor]) throw fault(400, '不支持的执行者：' + executor);
    if (b.permMode !== undefined && !VALID_SCHED_PERMS.includes(b.permMode)) {
      throw fault(400, '权限档只能是 auto / auto-edit / ask / plan');
    }
    let perm = b.permMode || 'auto';
    let permNote = '';
    await probePerm(executor);
    const binInfo = driver.resolveBinInfo(executor);
    if (!binInfo.bin) {
      throw fault(400, binInfo.reason || `本机未找到 ${DRIVERS[executor].name} CLI，请先安装并登录`);
    }
    const modes = driver.permModesFor(executor);
    const ok = (m) => Boolean(modes[m]?.supported);
    if (!ok(perm)) {
      const was = perm;
      perm = perm === 'auto' && ok('auto-edit') ? 'auto-edit' : 'ask';
      permNote = `${DRIVERS[executor].name} 不支持「${was}」档，这次按「${perm === 'auto-edit' ? '自动改文件' : '问我'}」跑`;
    }
    const r = await send({
      text: b.text, env: env.env, cwd: b.cwd,
      executor, model: b.model, effort: b.effort, permMode: perm, title: b.title,
    }, null, { soloMeta: { lane: 'solo', chat: String(b.chat || ''), solo: b.solo } });
    return { ...r, ...(permNote && { permNote }) };
  }
  async function dropSoloCopy(s) {
    const forkRoot = s?.forkOf?.root || s?.solo?.origin?.forkRoot || '';
    const origCwd = s?.forkOf?.cwd || s?.solo?.origin?.realCwdPath || '';
    if (!forkRoot) return { ok: true, removed: false };
    try {
      const ost = soloOriginStore(s, origCwd);
      await codeFork.removeWorktree({ cwd: origCwd || s.cwd, dest: forkRoot, ...gitOf({ store: ost }) });
      if (fs.existsSync(forkRoot)) throw new Error('副本目录删除后仍然存在');
      if (sessions.get(s.id) === s && !s.running && !runs.has(s.id)) {
        if (origCwd && dirExists(origCwd)) {
          s.cwd = origCwd;
          if (ost) s.store = ost; // 回到原目录：外置存底的文件夹按它的存底用
          if (s.sid) {
            s.sid = '';
            if (Array.isArray(s.msgs) && s.msgs.length > 0) s.rewindCarry = true;
          }
        }
        delete s.forkOf;
        await saveSessionAsync(s, ['cwd', 'store', 'forkOf', 'sid', 'rewindCarry', 'upd'], { requireLive: s }).catch(() => { /* 副本已删，写盘失败不影响终态 */ });
      }
      return { ok: true, removed: true };
    } catch (err) {
      console.warn('[flow-solo] 清理单跳副本失败：', s?.id, err?.message || err);
      return { ok: false, error: err?.message || '删除副本失败' };
    }
  }
  const soloApi = {
    open: soloOpen,
    get: async (id) => {
      if (!id || deletingIds.has(id)) return null;
      try { return sessions.get(id) || await loadSessionByIdAsync(id); } catch { return null; }
    },
    // 是否还活着只认内存里是不是同一个对象：删除要等删盘成功才移出内存，删盘失败时检查照常走完
    isLive: (id, ref) => sessions.get(id) === ref,
    save: (s, keys = ['solo', 'upd']) => {
      if (sessions.get(s.id) !== s) {
        return Promise.reject(fault(404, '会话已删除', { code: 'SESSION_DELETED' }));
      }
      return saveSessionAsync(s, keys, { requireLive: s });
    },
    // kind：'bringing' 带回中 / 'dispatching' 改派中；占着期间发消息、删会话都回 409
    beginBring: (id, ref, kind = 'bringing') => {
      if (deletingIds.has(id) || sessions.get(id) !== ref) return false;
      bringingSessions.set(id, kind === 'dispatching' ? 'dispatching' : 'bringing');
      return true;
    },
    endBring: (id) => {
      bringingSessions.delete(id);
    },
    dropCopy: dropSoloCopy,
    // 外置存底的文件夹（建好了存底）也算仓库：单跳的快照、副本都走它的存底
    isGitRepo: async (cwd) => { const d = pickDir(cwd); return await codeView.isGitRepo(d, { bin: gitBin }) || Boolean(extStoreAt(d)); },
    // flow-solo 核对原目录用：外置存底的文件夹给出它的 Git 环境（只给 Git，不进执行者环境）
    storeEnv: (dir) => { const st = extStoreAt(dir); return st ? gitOf({ store: st }).env : undefined; },
    hasActiveInDir,
    onDelete: (fn) => {
      if (typeof fn !== 'function') return () => {};
      soloDeleteListeners.add(fn);
      return () => soloDeleteListeners.delete(fn);
    },
    gitBin,
    capabilities: ({ env = 'local' } = {}) => {
      if (env !== 'local') return { snapshot: false, worktree: false, reason: '节点会话暂不支持单跳' };
      return {
        snapshot: typeof codeView.takeSnapshot === 'function' && typeof codeView.snapshotTree === 'function',
        worktree: typeof codeFork.addWorktree === 'function' && typeof codeFork.forkPatch === 'function',
      };
    },
    listSolo: () => [...sessions.values()].filter((s) => flowSolo.isSoloSession(s)),
  };

  // ---------------------------------------------------------------- 核心收发流程
  // 存底不卡对话 F：会话用哪个存底记在 s.store（{ kind: 'folder' } 或外置 { kind: 'ext', id, gitDir, workTree }），
  // 定下后不随文件夹变化而改。所有对存底的 Git 操作都带上它：外置存底走 GIT_DIR / GIT_WORK_TREE（只给 Git，不进执行者环境）
  const snapStoreOpts = { dataDir: CONF_DIR, storeRoot: snapStoreRoot || undefined };
  // 存底不卡对话 D：后台存底（预存、空闲刷新、整理）共用一条队，全局同时最多 1 个（USB 机械盘经不起几个任务一起读）
  const bgQueue = snapIdle.createQueue({ max: 1 });
  const storeBusy = (store) => [...runs.keys()].some((id) => sameStore(sessions.get(id)?.store, store));
  const idleStore = snapIdle.createIdleRefresher({
    queue: bgQueue, delayMs: snapIdleMs, busy: storeBusy, bin: gitBin,
    log: (what, store, r) => { if (what === 'refresh-failed') console.error('[code] 空闲刷新存底失败', store?.id, r?.message); },
  });
  function gitOf(s, extra) {
    // 要用这个外置存底了：正在跑的空闲刷新中止（只写临时索引，不留痕），没到点的往后推
    if (snapStore.isExt(s?.store)) idleStore.touch(s.store);
    const env = snapStore.isExt(s?.store) ? snapStore.gitOpts(s.store).env : undefined;
    return { bin: gitBin, ...(env && { env }), ...extra };
  }
  // 分叉 / 单跳的独立副本带 .git 文件（按文件夹里的 .git 用），原目录的存底记在 forkOf.store（外置存底才有）。
  // 原目录那一侧的 Git（带回、删副本、清引用）用它；没有独立副本就是会话自己的存底
  const originStore = (s) => (s?.forkOf?.root ? s.forkOf.store : s?.store);
  const originGit = (s) => gitOf({ store: originStore(s) });
  // 文件夹自己没有 .git、有建好的外置存底：单跳认它（只查不建）
  function extStoreAt(dir) {
    if (!dir) return null;
    const st = snapStore.find(dir, snapStoreOpts);
    return st && !fs.existsSync(path.join(st.workTree, '.git')) ? snapStore.brief(st) : null;
  }
  // 单跳会话原目录的存底：记下的优先；老记录（副本已删、只剩 solo.origin）按原目录现查
  const soloOriginStore = (s, origDir) => (s?.forkOf?.root ? (snapStore.isExt(s.forkOf.store) ? s.forkOf.store : null) : extStoreAt(origDir));
  const sameStore =(a, b) => snapStore.isExt(a) && snapStore.isExt(b) && a.gitDir.toLowerCase() === b.gitDir.toLowerCase();
  // 会话删了：没有别的会话再用这个外置存底，就停掉它的 fsmonitor 守护进程（E；它占着文件夹的目录句柄）
  function releaseStore(s) {
    if (!snapStore.isExt(s?.store)) return;
    for (const o of sessions.values()) if (o?.id !== s.id && sameStore(o.store, s.store)) return;
    void snapStore.stopDaemon(s.store, { bin: gitBin }).catch(() => { /* 本来就没在跑 */ });
  }
  async function takeBaseSnapshotStrict(cwd, id, store) {
    try {
      const snap = await codeView.takeSnapshot(cwd, id, 'base', { message: 'session base', ...gitOf({ store }) });
      return { isGit: Boolean(snap?.isGit), commit: snap?.commit || null, gitWarning: snap?.gitWarning };
    } catch (err) {
      throw fault(err?.status || 500, '创建 Git 快照失败：' + (err?.message || '未知错误'));
    }
  }

  // N2 ④-4 视频文件夹（混合存底）里的 Code 会话：成品写到 输出/<会话号-第几轮>/，跑完记下产出。
  // 存底不卡对话 J3：原片不再加只读锁（剪辑软件、游戏编辑器这些用户自己的程序也被挡），改成每轮开跑前在存底旁边建硬链接、
  // 跑完比对：删掉 / 改名覆盖的能恢复，就地改写的报「不能恢复」。只读锁只留给派单（node-work / node-hybrid.protect）。
  // 旧版本留下的锁（code-video/）启动时照旧解开。只在回环版（autoBase）打开。
  const VIDEO_LOCKS = path.join(CONF_DIR, 'code-video');
  if (autoBase) {
    try { require('../local/node-hybrid.js').recover(VIDEO_LOCKS); } catch (e) { console.error('[code] 解开上次没解的原片只读失败', e?.message); }
  }
  // 这个会话的文件夹是不是视频文件夹（混合存底）：外置存底看 meta.hybrid（F2），文件夹里的旧存底看 .git/loop-hybrid
  function videoStoreOf(s) {
    if (!s?.cwd) return null;
    if (snapStore.isExt(s.store)) {
      return snapStore.readMeta(s.store)?.hybrid ? { gitDir: s.store.gitDir, bigDir: snapBig.dirFor(s.store.gitDir, true) } : null;
    }
    const dot = path.join(s.cwd, '.git');
    return fs.existsSync(path.join(dot, require('../local/node-hybrid.js').MARK)) ? { gitDir: dot, bigDir: snapBig.dirFor(dot, false) } : null;
  }
  // 单文件备份 / 大文件记录放哪（同盘）：会话已有的存底旁边；首次存底还没建好时，按外置存底将要放的位置（J4）
  async function bigDirFor(s) {
    if (snapStore.isExt(s.store)) return snapBig.dirFor(s.store.gitDir, true);
    const dot = path.join(s.cwd, '.git');
    if (fs.existsSync(path.join(dot, 'HEAD'))) return snapBig.dirFor(dot, false);
    const store = await snapStore.resolve(s.cwd, snapStoreOpts).catch(() => null);
    return snapStore.isExt(store) ? snapBig.dirFor(store.gitDir, true) : '';
  }
  async function videoTurn(s, turnN) {
    if (!autoBase || !s.cwd) return null;
    const hybrid = require('../local/node-hybrid.js');
    const vs = videoStoreOf(s);
    if (!vs) return null; // 只认回环建过混合存底的视频文件夹
    const id = `${String(s.id).replace(/^cs/, '').slice(0, 8)}-${turnN}`;
    const out = hybrid.outDir(s.cwd, id);
    await fs.promises.mkdir(out, { recursive: true });
    // 原片 = 已写进 exclude 的 + 这一轮新出现的（新的补进 exclude）；不再每轮全量遍历（存底不卡对话 A）
    let guard, big;
    try {
      big = await hybrid.refreshBig(s.cwd, { git: (dir, args) => codeView.makeGit(dir, gitOf(s))(args), gitDir: vs.gitDir });
      guard = await snapBig.watch({ dir: vs.bigDir, root: s.cwd, files: big, session: s.id, turn: turnN, alive: (sid) => sid === s.id || fs.existsSync(sessionFile(sid)) });
    } catch (e) {
      await fs.promises.rmdir(out).catch(() => { /* 不是空的就留着 */ });
      throw Error('记不下原片的样子，这一轮没开跑：' + e.message);
    }
    if (!guard.linked && snapStore.isExt(s.store)) snapStore.note(s.store, { bigLinks: false, bigWhy: guard.why });
    const prev = [...s.turns].reverse().find((t) => t.n < turnN && t.outputs?.files?.length);
    const note = `\n\n---\n（视频文件夹）音视频原片不进存底：删掉或改名覆盖的原片能恢复，直接在原文件上改写的恢复不了。加特效、降噪、剪辑一律读原片、写新文件，别直接改原片。` +
      `\n这一轮的输出文件写到：${out}（已建好；别写到别处）。` +
      (prev ? `\n上一轮的输出在：${path.join(s.cwd, ...prev.outputs.dir.split('/'))}` : '');
    return { id, out, guard, note, count: big.length, bigDir: vs.bigDir };
  }
  async function finishVideoTurn(s, turn, video) {
    const changed = video.guard.release();
    const rep = video.guard.report || { restorable: [], lost: changed };
    if (video.bigDir) turn.bigDir = video.bigDir;
    const files = await require('../local/node-hybrid.js').outputs(video.out);
    if (files.length) turn.outputs = { dir: `${require('../local/node-hybrid.js').OUT_DIR}/${video.id}`, files };
    else await fs.promises.rmdir(video.out).catch(() => { /* 不是空的就留着 */ });
    if (files.length) pushMsg(s, 'sys', `这一轮的成品在 输出/${video.id}/：${files.slice(0, 5).map((f) => f.path).join('、')}${files.length > 5 ? ` 等 ${files.length} 个` : ''}`, { turnN: turn.n });
    const few = (list) => list.slice(0, 3).join('、') + (list.length > 3 ? ` 等 ${list.length} 个` : '');
    if (changed.length) turn.mediaChanged = changed;
    if (rep.lost.length) {
      turn.mediaLost = rep.lost;
      pushMsg(s, 'sys', `注意：这一轮有 ${rep.lost.length} 个原片被直接改写了（${few(rep.lost)}），恢复不了，请核对。`, { err: true, turnN: turn.n });
    }
    if (rep.restorable.length) {
      pushMsg(s, 'sys', `这一轮有 ${rep.restorable.length} 个原片被删掉或替换了（${few(rep.restorable)}），撤销这一轮能恢复。`, { turnN: turn.n });
    }
    await saveSessionAsync(s);
  }

  // ---------------------------------------------------------------- 写闸门（存底不卡对话 B / C）
  // 每一轮一个闸门：存底（还没有的话）+ 轮前快照在后台做，做完才开闸。开闸前读的操作照常放行，写的停在原地等；
  // 执行者拦不住写（Codex / 反重力「自动」、旧版 Claude、钩子没生效过的会话）就退回先存底再开跑。
  const DEFER_BASE = '\u0000defer-base';
  const baseJobs = new Map(); // 文件夹 -> 正在跑的存底：同一个文件夹同时只跑一份，后开的轮接着等这一份
  const NOSNAP_FILE = path.join(CONF_DIR, 'flow', 'code-nosnap.json');
  let noSnapDirs = null; // 「这个文件夹不存底」（已定第 6 条），按文件夹记，可随时撤回
  function folderNoSnap(cwd) {
    if (!noSnapDirs) noSnapDirs = new Set((readJsonFile(NOSNAP_FILE, {})?.dirs || []).filter((x) => typeof x === 'string'));
    return Boolean(cwd) && noSnapDirs.has(dirKeyOf(cwd));
  }
  async function setFolderNoSnap(cwd, on) {
    folderNoSnap(cwd);
    const next = new Set(noSnapDirs);
    if (on) next.add(dirKeyOf(cwd)); else next.delete(dirKeyOf(cwd));
    await fsp.mkdir(path.dirname(NOSNAP_FILE), { recursive: true });
    if (!writeJsonFile(NOSNAP_FILE, { dirs: [...next].slice(-500) })) throw fault(500, '没能保存「这个文件夹不存底」');
    noSnapDirs = next;
  }

  // 这个会话的文件夹还要不要存底：开聊时认过要存底（baseWanted），文件夹里还没有回环的仓库
  function needsBase(s) {
    // 存底途中 .git 已经建出来了：还在跑的那份没完，照样算「要存底」，接着等它
    // 已经认了外置存底（F）的会话：文件夹里本来就没有 .git，不能拿它判断「还没存底」
    return Boolean(autoBase && s.baseWanted && s.cwd && (baseJobs.has(dirKeyOf(s.cwd)) || (!snapStore.isExt(s.store) && !fs.existsSync(path.join(s.cwd, '.git')))));
  }

  // 同一个文件夹的存底只跑一份。progress 广播给所有在等的闸门；所有闸门都中止了才真的停下（后台的 Git 由 signal 杀掉）
  function joinBase(dir, onProgress) {
    const key = dirKeyOf(dir);
    let job = baseJobs.get(key);
    if (!job) {
      const ctrl = new AbortController();
      const listeners = new Set();
      job = { ctrl, users: 0, listeners, last: null };
      const report = (p) => {
        if (!p || typeof p !== 'object') return;
        job.last = { phase: String(p.phase || 'store'), done: Number(p.done) || 0, total: Number(p.total) || 0 };
        for (const fn of listeners) { try { fn(job.last); } catch { /* 单个闸门出错不影响别的 */ } }
      };
      job.promise = Promise.resolve().then(() => (ensureBase
        ? ensureBase(dir, { signal: ctrl.signal, onProgress: report })
        : codeBase.ensureLocal(dir, CONF_DIR, ctrl.signal, { onProgress: report, ext: true, ...snapStoreOpts })));
      job.promise.catch(() => { /* 各个闸门自己处理 */ }).finally(() => { if (baseJobs.get(key) === job) baseJobs.delete(key); });
      baseJobs.set(key, job);
    }
    job.users++;
    if (onProgress) { job.listeners.add(onProgress); if (job.last) onProgress(job.last); }
    let left = false;
    return {
      promise: job.promise,
      leave(abort = false) {
        if (left) return;
        left = true;
        job.users--;
        if (onProgress) job.listeners.delete(onProgress);
        if (abort && job.users <= 0) job.ctrl.abort(Error('本轮已停止，存底中止'));
      },
    };
  }

  const BASE_OK_NOTE = '第一次在这个文件夹里干活：先存了一份底（只在这台电脑上），之后每轮改动不满意都能恢复原样';
  const BASE_OK_HYBRID = '第一次在这个文件夹里干活：脚本、字幕这些小文件先存了一份底（音视频原片太大不存底），之后每轮改动不满意都能恢复原样。原片删掉或替换了能恢复，直接在原文件上改写的恢复不了，别让 AI 直接改原片，输出另存新文件';
  const NOSNAP_TEXT = {
    skipped: '这一轮先不存底',
    folder: '这个文件夹设了「不存底」',
    hook: '这台电脑的 Claude 设置关掉了钩子，改文件前等不了存底',
  };

  // 这一轮不能一键恢复：记下原因（turn.noSnap），会话里说一句。同一轮只记一次
  function markNoSnap(s, run, turn, code, reason) {
    if (!turn || turn.noSnap) return;
    const text = NOSNAP_TEXT[code] || reason || '存底没成功';
    turn.noSnap = { reason: code, text: redact(String(text)).slice(0, 300) };
    pushMsg(s, 'sys', `这一轮的改动不能一键恢复：${turn.noSnap.text}`, { turnN: turn.n });
    void queueTurnSave(s, run, ['msgs', 'n', 'turns', 'upd']);
  }

  // 闸门状态 / 进度推给页面（节流）；AI 卡在闸门上时活动显示「等存底完成才能改文件」
  function gateChanged(s, run, g, why) {
    if (why === 'first') writeGate.recordWait(GATE_WAIT_FILE, g, { exec: s.executor || '', where: 'control' });
    if (runs.get(s.id) !== run) return;
    if (why === 'wait' && g.pending && run.turn) {
      setActivity(s, 'waiting_snap', '等存底完成才能改文件', g.total ? `已存 ${g.done} / 共 ${g.total}` : '');
    } else if ((why === 'release' || why === 'state') && s.activity?.state === 'waiting_snap' && !(g.pending && g.waiting)) {
      setActivity(s, 'thinking', '思考中');
    }
    if (why === 'progress' && g.pending && g.waiting && s.activity?.state === 'waiting_snap') {
      s.activity.detail = g.total ? `已存 ${g.done} / 共 ${g.total}` : '';
    }
    // 还没开跑（先存底再开跑的那条路）：进度写进启动阶段的字
    if (why === 'progress' && run.gateStep && g.total && (g.phase === 'scan' || g.phase === 'store')) {
      run.gateStep(`给文件夹存底：已存 ${g.done} / 共 ${g.total}`);
    }
    const at = now();
    if (why === 'progress' && at - (run.gateEmitAt || 0) < 300) return;
    run.gateEmitAt = at;
    emitEvent(s, 'snap-progress', { turnN: run.turn?.n || run.gateTurnN, snap: g.view() });
  }

  /**
   * 开一轮的写闸门：后台跑「存底（base 不为空时）+ 轮前快照」。做完把结果交给 applyTurnSnap（轮已记下就直接补上）。
   * 闸门的信号跟着发送的启动信号走：开跑前点停止，后台的 Git 一起中止。
   */
  function startTurnSnap(s, run, turnN, { base, signal, step }) {
    const g = writeGate.createGate({ timeoutMs: gateTimeoutMs, now, onChange: (gg, why) => gateChanged(s, run, gg, why) });
    run.gate = g;
    run.gateTurnN = turnN;
    run.gateStep = step; // 开跑前把进度写进启动阶段；开跑后置空
    if (snapStore.isExt(s.store)) idleStore.touch(s.store, { cancel: true }); // 新的一轮开始：没到点的空闲刷新取消、在跑的中止
    const onStart = () => g.abort('本轮已停止');
    if (signal?.aborted) onStart(); else signal?.addEventListener('abort', onStart, { once: true });
    if (folderNoSnap(s.cwd)) {
      g.skip(NOSNAP_TEXT.folder, 'folder');
      return g;
    }
    g.job = (async () => {
      let joined = null;
      try {
        if (base) {
          g.progress({ phase: 'scan', done: 0, total: 0 });
          run.gateStep?.('给文件夹存底');
          joined = joinBase(base, (p) => g.progress(p));
          let r;
          g.building = true; // 首次存底还没完成：看得到路径的写按文件记原样后直接放行（J4）
          try {
            r = await waitStartup(joined.promise, g.signal);
          } catch (e) {
            g.building = false;
            // 本轮停了且后面没有接着发的：存底也停（别的轮还在等这一份就不停）
            if (g.signal.aborted) { joined.leave(closed || (g.state === 'aborted' && !run.steer && !run.forceDequeue)); return; }
            joined.leave();
            g.baseError = true;
            g.fail(codeBase.whyNot(e));
            return;
          }
          g.building = false;
          joined.leave();
          // 存底在后台建成了外置存底（F）：从这一刻起会话认它，下面的轮前快照和以后的审阅 / 恢复都走它
          if (snapStore.isExt(r?.store) && !fs.existsSync(path.join(s.cwd, '.git'))) {
            s.store = r.store;
            void queueTurnSave(s, run, ['store', 'upd']);
          }
          g.baseNote = r?.existing ? '' : r?.hybrid ? BASE_OK_HYBRID : BASE_OK_NOTE;
          g.hybrid = Boolean(r?.hybrid);
          if (!g.pending) return; // 跳过 / 轮已结束：存底留着给下一轮，这一轮不再拍轮前快照
        }
        g.progress({ phase: 'snapshot', done: 0, total: 0 });
        // 视频文件夹第一次存完底：这一轮已经开跑的话，开闸前把原片设成只读（提示补不进这一轮的话里，下一轮起照常带）
        if (g.hybrid && run.videoChecked && !run.video) {
          const v = await videoTurn(s, turnN);
          if (v && (!g.pending || runs.get(s.id) !== run)) v.guard.release(); else run.video = v;
        }
        const snap = await codeView.takeSnapshot(s.cwd, s.id, `t${turnN}-start`, {
          withBase: !s.baseCommit,
          parentCommit: s.turns.filter((t) => t.n < turnN).at(-1)?.endCommit || s.baseCommit,
          message: `turn ${turnN} start`,
          ...gitOf(s), signal: g.signal, step: (label) => run.gateStep?.(label),
        });
        if (!g.pending) return;
        g.result = snap || {};
        applyTurnSnap(s, run);
        g.open();
      } catch (e) {
        if (g.signal.aborted) return;
        g.snapError = e;
        g.fail('拍轮前快照失败：' + (e?.message || '未知错误'));
      }
    })();
    return g;
  }

  // 轮前快照拍好了且这一轮已记下：补上 turn.startCommit、s.baseCommit 并存盘。真补上了返回 true（已补过 / 还没拍好返回 false）
  function applyTurnSnap(s, run) {
    const g = run.gate, turn = run.turn;
    if (!g?.result || !turn || g.applied) return false;
    g.applied = true;
    const snap = g.result;
    if (snap.baseCommit) s.baseCommit = snap.baseCommit;
    s.isGit = Boolean(snap.isGit);
    if (!turn.noSnap) { // 钩子没拦住、AI 已经先写了：这个起点不可信，不挂上去
      turn.startCommit = snap.commit || null;
      run.startTree = snap.tree;
    }
    noteGitWarning(s, snap.gitWarning);
    if (run.starting === false) void queueTurnSave(s, run, ['turns', 'isGit', 'baseCommit', 'msgs', 'n', 'gitWarningShown', 'upd']);
    return true;
  }

  // 已开跑的轮里闸门有了结果：失败 / 跳过 / 超时记 noSnap，第一次存好底说一句
  function gateSettledAfterStart(s, run, turn) {
    const g = run.gate;
    if (!g || runs.get(s.id) !== run) return;
    // 只有真改了东西才存盘：存盘会刷新 upd，没写过文件就结束的轮（idle）白存一次，刚结束就撤销 / 分叉会被误报「会话已有新内容」
    let dirty = false;
    if ((g.baseNote || g.baseError) && s.baseWanted !== false) { s.baseWanted = false; dirty = true; } // 存过一次（成功或没法存）就不再每轮重试
    if (g.baseNote && !g.baseNoted) { g.baseNoted = true; pushMsg(s, 'sys', g.baseNote, { turnN: turn.n }); dirty = true; }
    if (g.state === 'open') { if (applyTurnSnap(s, run)) dirty = true; }
    else if (g.code === 'idle' || g.state === 'aborted') { /* 没写过文件 / 停了：不提 */ }
    else if (g.baseError && !turn.noSnap) {
      // 存底失败：沿用原来那句「没能自动存底」，不再另说一遍
      turn.noSnap = { reason: 'failed', text: redact(g.reason).slice(0, 300) };
      pushMsg(s, 'sys', '这个文件夹没能自动存底，这次的改动不能一键恢复：' + g.reason, { turnN: turn.n });
      dirty = true;
    } else if (g.state === 'failed' || g.state === 'skipped') { markNoSnap(s, run, turn, g.code, g.reason); dirty = true; }
    if (dirty) void queueTurnSave(s, run, ['msgs', 'n', 'turns', 'baseWanted', 'upd']);
  }

  // 闸门看得到路径的写（J3 / J4）：视频文件夹里改大文件，先完整复制一份；首次存底还没完成时，要改的文件先复制一份（按文件记原样）。
  // 返回 { go }：go 为真 = 每个文件都记好了原样，不用再等整体存底。文件夹外面的、.git 里的、说不清的一律不记，照常等闸门。
  const MAX_GUARD_PATHS = 50;
  const sizeText = (n) => (n >= 1024 ** 3 ? (n / 1024 ** 3).toFixed(1) + ' GB' : Math.max(1, Math.round(n / 1024 ** 2)) + ' MB');
  async function guardPaths(s, run, turn, paths) {
    const g = run.gate;
    const building = Boolean(g?.pending && g.building);
    const video = videoStoreOf(s);
    if ((!building && !video) || !s.cwd) return null;
    if (paths.length > MAX_GUARD_PATHS) return { go: false };
    const hybrid = require('../local/node-hybrid.js');
    const items = [];
    for (const p of paths) {
      const abs = path.resolve(s.cwd, p);
      const rel = path.relative(s.cwd, abs);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return { go: false };
      const parts = rel.split(path.sep);
      if (['.git', snapStore.DIR_NAME, '.loop-building'].includes(parts[0])) return { go: false };
      items.push({ abs, rel: parts.join('/') });
    }
    const dir = turn.bigDir || await bigDirFor(s);
    if (!dir) return { go: false };
    let all = true;
    for (const { abs, rel } of items) {
      if (video && rel.startsWith(hybrid.OUT_DIR + '/')) continue; // 这一轮自己的输出文件夹：本来就是新文件
      let st = null;
      try { st = await fsp.lstat(abs); } catch { /* 原来没有：记「原来没有」 */ }
      if (st && !st.isFile()) { all = false; continue; }
      const big = Boolean(st && video && hybrid.isMedia(path.basename(abs), st.size));
      if (!building && !big) continue; // 存底已好的小文件：整体存底管
      if (big) setActivity(s, 'waiting_snap', `正在备份 ${sizeText(st.size)} 的 ${path.basename(abs)}`, '改之前先完整复制一份，改坏了能恢复');
      try {
        await snapBig.backupFile({ dir, root: s.cwd, rel, session: s.id, turn: turn.n, big });
      } catch (e) {
        all = false;
        console.error('[code] 备份要改的文件失败', rel, e?.message);
      } finally {
        if (big && s.activity?.state === 'waiting_snap' && !g?.waiting) setActivity(s, 'thinking', '思考中');
      }
    }
    const fresh = turn.bigDir !== dir || (building && all && !turn.fileBackups);
    turn.bigDir = dir;
    if (building && all) turn.fileBackups = true; // 这一轮有按文件记的原样：整体存底没赶上也能靠它恢复
    if (fresh) void queueTurnSave(s, run, ['turns', 'upd']);
    return { go: building && all };
  }

  // 撤销一轮 / 一个文件：先用整体存底（Git），再用这一轮的单文件备份和大文件硬链接（J3 / J4）。
  // 整体存底缺这一轮（存底没赶上、文件夹还不是仓库）而备份能恢复的，只用备份；有冲突照旧报错，什么都不改。
  async function revertWithBackups(s, turnN, gitRevert, only = '') {
    const t = (s.turns || []).find((x) => x.n === Number(turnN));
    const dir = t ? (t.bigDir || (videoStoreOf(s)?.bigDir || '')) : '';
    if (!dir || !snapBig.hasTurn({ dir, session: s.id, turn: t.n })) return gitRevert();
    let res = null, gitErr = null;
    try { res = await gitRevert(); } catch (e) {
      if (e?.conflicts || ![400, 404, 409].includes(e?.status)) throw e;
      gitErr = e;
    }
    const later = new Set();
    for (const x of s.turns) {
      if (x.n <= t.n) continue;
      for (const f of x.changedFiles || []) { if (f?.path) later.add(f.path); if (f?.from) later.add(f.from); }
    }
    const rel = only ? String(only).replace(/\\/g, '/').replace(/^\.\//, '') : '';
    const r = await snapBig.restore({ dir, root: s.cwd, session: s.id, turn: t.n, only: rel, keep: later });
    if (gitErr && !r.restored.length && !r.lost.length) throw gitErr;
    const few = (list) => list.slice(0, 5).join('、') + (list.length > 5 ? ` 等 ${list.length} 个` : '');
    return {
      ...(res || { ok: true, turn: t.n, files: [] }),
      ...(r.restored.length && { fromBackup: r.restored }),
      ...(r.skipped.length && { backupSkipped: r.skipped }),
      ...(r.lost.length && { cannotRestore: r.lost, warning: `有 ${r.lost.length} 个原片被直接改写了，恢复不了：${few(r.lost)}` }),
    };
  }

  // 给驱动用的闸门接口（Claude 钩子 / Codex、反重力批准处理函数里等它）
  function gateForDriver(s, run, turn) {
    const g = run.gate;
    if (!g) return null;
    return {
      get pending() { return g.pending; },
      // 视频文件夹：闸门开了也要看每次改文件的路径（改大文件之前先完整复制一份，J3）
      get watchPaths() { return Boolean(videoStoreOf(s)); },
      // paths：这次要写的文件（看得到路径的改动才有）。大文件先复制；首次存底没完成时按文件记原样后直接放行（J4）
      async wait(info = {}) {
        const paths = Array.isArray(info?.paths) ? info.paths.filter((p) => typeof p === 'string' && p) : [];
        if (paths.length && turn) {
          const t0 = now();
          const r = await guardPaths(s, run, turn, paths).catch((e) => { console.error('[code] 按文件记原样失败', e?.message); return null; });
          if (r?.go && g.pending) { g.noteFirst(now() - t0, 'backup'); return { go: true, state: g.state, backup: true }; }
        }
        return g.wait();
      },
      // Claude 钩子没生效：开闸前就写了的，这一轮不能一键恢复；这个会话以后都先存底再开跑
      hookMissed(toolName, { beforeOpen = true } = {}) {
        if (!s.gateNoHook) { s.gateNoHook = true; void queueTurnSave(s, run, ['gateNoHook', 'upd']); }
        if (beforeOpen) markNoSnap(s, run, turn, 'hook');
      },
    };
  }

  // 本机会话开聊前：大文件夹按第一句话认子项目，非 Git 文件夹自动存底（失败不拦，只记一句说明），再打基准快照
  async function prepareBase(cwd, id, text, opts = {}) {
    const { deferBase, step, signal } = opts;
    // 发送时直接建的会话，等选好账号再和轮前快照一起拍。单独建会话仍在创建时存底。
    const snapshot = (dir, store) => deferBase ? {} : takeBaseSnapshotStrict(dir, id, store);
    const FOLDER = { kind: 'folder' };
    // .git 目录或 worktree 指针已经在这里，不用先起一次 Git 判断是否初始化。
    // 是否能拍快照仍由 takeSnapshot 实际检查；子目录照常探测上级仓库。
    if (!autoBase || fs.existsSync(path.join(cwd, '.git'))) return { cwd, notes: [], snap: await snapshot(cwd), store: FOLDER };
    let projects = [];
    try { projects = nodes?.describe?.(getCfg().defaultNode || 'local-pc')?.projects || []; } catch { /* 没有节点信息就不认路 */ }
    const prep = await codeBase.prepare({
      cwd, text, home: HOME, projects,
      isGit: async (dir) => {
        step?.('检查仓库');
        const ctx = await codeView.resolveGitRoot(dir, { bin: gitBin, signal, snapshot: true });
        // 上级仓库被 Git 拒绝时也跳过自动初始化，避免在它里面再建一个仓库。外置存底早就建好的也算「已存底」
        return ctx.isGit || Boolean(ctx.gitWarning) || Boolean(snapStore.find(dir, snapStoreOpts));
      },
      ensure: (dir) => {
        // 发送时直接建的会话：存底交给这一轮的写闸门在后台做（sendInner 从 opts.baseDir 接走），这里不等（存底不卡对话 B1）
        if (deferBase) { opts.baseDir = dir; return Promise.reject(Error(DEFER_BASE)); }
        // 单独建会话 / 换文件夹：存底交给后台预存，建会话不等；第一轮的写闸门接着等这一份（存底不卡对话 D）
        opts.baseDir = dir;
        void prestore(dir, { direct: true }).catch(() => { /* 预存起不来：第一轮的闸门里照样存 */ });
        return Promise.reject(Error(DEFER_BASE));
      },
      scan: (dir, scanSignal) => { step?.('查找子项目'); return codeBase.scanLocal(dir, scanSignal); },
      signal,
    });
    signal?.throwIfAborted();
    let store = snapStore.isExt(prep.store) ? prep.store : FOLDER;
    if (!snapStore.isExt(store) && !fs.existsSync(path.join(prep.cwd, '.git'))) {
      const found = snapStore.find(prep.cwd, snapStoreOpts);
      if (found) { store = snapStore.brief(found); snapStore.touch(found); }
    }
    const snap = await snapshot(prep.cwd, store);
    return { ...prep, notes: prep.notes.filter((n) => !String(n).endsWith(DEFER_BASE)), snap, store };
  }

  // ---------------------------------------------------------------- 预存（存底不卡对话 D）
  // Code 页选好文件夹（POST /flow/code/session { action: 'prestore', cwd }）、单独建会话、换文件夹时就在后台存底，和用户打字同时进行。
  // 走后台队列（全局同时最多 1 个，Git 降优先级）；存底本身是 joinBase 那一份：开聊时还在存，这一轮的闸门接着等它。
  // 换了文件夹，别的文件夹还在排 / 在跑的预存让位（有轮在等的那份不停；分批存底下次从断点接着存）。
  const prestores = new Map(); // 文件夹 -> { state, phase, done, total, reason, at }
  const PRESTORE_BUSY = ['queued', 'scanning', 'storing'];
  function setPrestore(key, dir, patch) {
    const next = { ...(prestores.get(key) || {}), ...patch, at: now() };
    prestores.delete(key);
    prestores.set(key, next);
    if (prestores.size > 50) prestores.delete(prestores.keys().next().value);
    try { emitter.emit('prestore', { dir, ...next }); } catch { /* 外部监听出错不影响预存 */ }
    return next;
  }
  function prestoreView(dir) {
    const key = dirKeyOf(dir);
    const st = prestores.get(key);
    const job = baseJobs.get(key);
    // 存底在跑（预存的、或某一轮闸门里起的）：进度以它为准
    if (job && !(st && (st.state === 'queued' || st.state === 'scanning'))) {
      const p = job.last || {};
      return { state: 'storing', phase: p.phase || 'scan', done: p.done || 0, total: p.total || 0 };
    }
    if (!st) return null;
    const { at, ...view } = st;
    return view;
  }
  /**
   * 返回 { state, phase?, done?, total?, reason? }。state：off（没开自动存底）| skip（主目录不存）| nosnap（这个文件夹设了不存底）
   *   | ready（已是 Git 仓库 / 已存好）| queued（排队）| scanning（认子项目）| storing（存底中，phase/done/total 是进度）
   *   | later（套着几个子项目：等第一句话认出改哪个再存）| failed（reason 大白话）| stopped（让位给别的文件夹了，再选会接着存）
   * direct：调用方已经认过路（建会话 / 换文件夹），直接存这个文件夹。
   */
  async function prestore(cwdRaw, { direct = false } = {}) {
    if (!autoBase) return { state: 'off' };
    const dir = direct ? cwdRaw : pickDir(cwdRaw);
    const key = dirKeyOf(dir);
    if (!key) return { state: 'skip' };
    if (HOME && dirKeyOf(HOME) === key) return { state: 'skip' };
    if (folderNoSnap(dir)) return { state: 'nosnap' };
    const cur = prestoreView(dir);
    if (cur && PRESTORE_BUSY.includes(cur.state)) return cur;
    if (fs.existsSync(path.join(dir, '.git')) || snapStore.find(dir, snapStoreOpts)) return pickView(setPrestore(key, dir, { state: 'ready', phase: '', done: 0, total: 0, reason: '' }));
    bgQueue.cancel((t) => t.kind === 'prestore' && t.key !== 'pre:' + key, '换了文件夹');
    setPrestore(key, dir, { state: 'queued', phase: '', done: 0, total: 0, reason: '' });
    const task = bgQueue.enqueue('pre:' + key, 'prestore', (signal) => runPrestore(dir, key, signal, direct));
    task.promise.then((st) => setPrestore(key, dir, st), (e) => {
      setPrestore(key, dir, task.signal.aborted ? { state: 'stopped' } : { state: 'failed', reason: codeBase.whyNot(e) });
    });
    return prestoreView(dir);
  }
  const pickView = ({ at, ...view }) => view;
  async function runPrestore(dir, key, signal, direct) {
    let joined = null, stored = null, failed = null, gitHit = false;
    const ensure = async (d) => {
      setPrestore(key, dir, { state: 'storing' });
      joined = joinBase(d, (p) => setPrestore(key, dir, { state: 'storing', phase: p.phase, done: p.done, total: p.total }));
      try { stored = await waitStartup(joined.promise, signal); return stored; } catch (e) { failed = e; throw e; } finally { joined.leave(signal.aborted); } // 让位时没有轮在等才真停
    };
    if (direct) {
      await ensure(dir);
    } else {
      setPrestore(key, dir, { state: 'scanning' });
      let projects = [];
      try { projects = nodes?.describe?.(getCfg().defaultNode || 'local-pc')?.projects || []; } catch { /* 没有节点信息就不认路 */ }
      await codeBase.prepare({
        cwd: dir, text: '', home: HOME, projects, signal,
        isGit: async (d) => {
          const ctx = await codeView.resolveGitRoot(d, { bin: gitBin, signal, snapshot: true });
          gitHit = ctx.isGit || Boolean(ctx.gitWarning) || Boolean(snapStore.find(d, snapStoreOpts));
          return gitHit;
        },
        ensure,
        scan: (d, scanSignal) => codeBase.scanLocal(d, scanSignal),
      });
      signal.throwIfAborted();
      if (failed) throw failed;
    }
    if (stored || gitHit) return { state: 'ready', phase: '', done: 0, total: 0, reason: '', ...(stored?.hybrid && { hybrid: true }) };
    return { state: 'later', phase: '', done: 0, total: 0, reason: '' };
  }

  function probeForSend(executor, step, signal) {
    const report = step && ((label) => { if (!signal?.aborted) step(label); });
    return waitStartup(probePerm(executor, report), signal);
  }

  async function createSession(b = {}, phone = null, internal = null) {
    const parsedEnv = parseEnvId(b.env || 'local');
    const executor = String(b.executor || 'claude').trim();
    if (!DRIVERS[executor]) throw fault(400, '不支持的执行者：' + executor);
    const pick = driver.validateModel(b.model || '');
    const effort = driver.validateEffort(b.effort || '', executor);
    const slot = b.slot && b.slot !== 'auto' ? String(b.slot) : 'default';
    if (slot !== 'default' && !safeSlot(slot)) throw fault(400, '账号名无效：' + slot);

    const id = 'cs' + crypto.randomUUID();
    const ts = now();
    let s, baseNotes = [], soloOriginPatch = null;
    if (phone) {
      if (parsedEnv.kind !== 'local' || sessions.size >= MAX_SESSIONS) pcOnly();
      phoneDir(b, phone, executor);
    }

    if (parsedEnv.kind === 'node') {
      const nodeInfo = findNodeInfo(parsedEnv.node);
      requireGrant(nodeInfo, internal?.grant);
      const resolved = resolveNodeProject(nodeInfo, b);
      const { mode: permMode } = validateNodePermMode(nodeInfo, executor, b.permMode || 'ask');
      s = {
        id,
        title: redact(String(b.title || '新会话').trim()).slice(0, 80) || '新会话',
        executor,
        env: parsedEnv.env,
        node: parsedEnv.node,
        project: resolved.project,
        subdir: resolved.subdir,
        refProjects: [],
        cwd: resolved.cwd,
        refDirs: [],
        slot,
        pick,
        effort,
        model: '',
        permMode,
        ...(permMode === 'plan' && { beforePlanMode: 'ask' }),
        sid: '',
        pinned: false,
        running: false,
        status: 'idle',
        isGit: false,
        baseCommit: null,
        dispatchSeq: 0,
        init: null,
        activity: null,
        pendingApproval: null,
        pendingQuestion: null,
        pendingPlan: null,
        sessionAllows: [],
        ctx: 0,
        ctxMax: 0,
        ctxUpdatedAt: null,
        ctxBreakdown: null,
        ctxBreakdownSource: null,
        ctxBreakdownReason: DRIVERS[executor].protocol === 'claude-stream'
          ? '本轮结束后将通过 /context 获取上下文分项'
          : NON_CLAUDE_BREAKDOWN_REASON,
        ctxByType: null,
        trackedPaths: [],
        trackedRenames: [],
        prunedTrackedPaths: [],
        prunedTrackedRenames: [],
        todos: [],
        cost: 0,
        n: 0,
        msgs: [],
        turns: [],
        queueHold: false,
        queue: [],
        createdAt: ts,
        upd: ts,
      };
    } else {
      internal?.step?.('探测权限');
      await probeForSend(executor, internal?.step, internal?.signal);
      internal?.signal?.throwIfAborted();
      const { mode: permMode } = driver.validatePermMode(executor, b.permMode || 'ask');
      let cwd, snap, notes, store = { kind: 'folder' }, soloForkOf = null;
      if (internal?.lane === 'solo') {
        const origCwd = pickDir(b.cwd);
        if (hasActiveInDir(origCwd)) {
          throw fault(400, '同一个目录已经有会话正在回复，避免改动撞车，请等它结束或改用 dispatch 派单');
        }
        let gitCtx = await codeView.resolveGitRoot(origCwd, { bin: gitBin }).catch(() => null);
        // 外置存底的文件夹（文件夹里没有 .git）：起始快照、独立副本都走它的存底
        const origStore = gitCtx?.isGit ? null : extStoreAt(origCwd);
        const origGit = gitOf({ store: origStore });
        if (origStore) gitCtx = await codeView.resolveGitRoot(origCwd, origGit).catch(() => null);
        if (!gitCtx?.isGit || !gitCtx.realRoot || !gitCtx.gitTop || !gitCtx.gitCommonDir) {
          throw fault(400, '目录不是 git 仓库，开不了独立副本，不能走单跳，请改用 dispatch 派单');
        }
        const origHint = internal.solo?.origin;
        if (origHint && ((origHint.realCwd && dirKeyOf(gitCtx.realRoot) !== origHint.realCwd)
          || (origHint.gitTop && dirKeyOf(gitCtx.gitTop) !== origHint.gitTop)
          || (origHint.gitCommonDir && dirKeyOf(gitCtx.gitCommonDir) !== origHint.gitCommonDir)
          || (origHint.prefix || '') !== (gitCtx.prefix || ''))) {
          throw fault(409, flowSolo.DIR_CHANGED_REASON);
        }
        try {
          snap = await takeBaseSnapshotStrict(origCwd, id, origStore);
        } catch (err) {
          await codeView.cleanupSessionRefs(origCwd, id, origGit).catch(() => { /* 引用已清理 */ });
          throw fault(400, `开跑前拿不到起始快照（${err?.message || '未知错误'}），不能走单跳，请改用 dispatch 派单`);
        }
        if (!snap.isGit || !snap.commit || !/^[0-9a-f]{40}$/i.test(snap.commit)) {
          await codeView.cleanupSessionRefs(origCwd, id, origGit).catch(() => { /* 引用已清理 */ });
          throw fault(400, '开跑前拿不到起始快照，不能走单跳，请改用 dispatch 派单');
        }
        const dest = codeFork.forkDir(path.dirname(FORKS_DIR), id);
        let wt;
        try {
          wt = await codeFork.addWorktree({ cwd: origCwd, commit: snap.commit, dest, ...origGit });
        } catch (err) {
          await codeFork.removeWorktree({ cwd: origCwd, dest, ...origGit }).catch(() => { /* 清理失败副本 */ });
          await codeView.cleanupSessionRefs(origCwd, id, origGit).catch(() => { /* 引用已清理 */ });
          throw fault(400, `开独立副本失败（${err?.message || '未知错误'}），不能走单跳，请改用 dispatch 派单`);
        }
        cwd = wt.cwd;
        soloForkOf = { cwd: origCwd, root: wt.root, commit: snap.commit, ...(origStore && { store: origStore }) };
        soloOriginPatch = {
          ...(origStore && { ext: true }),
          rawCwd: origHint?.rawCwd || b.cwd || origCwd,
          realCwdPath: gitCtx.realRoot,
          realCwd: dirKeyOf(gitCtx.realRoot),
          gitTopPath: gitCtx.gitTop,
          gitTop: dirKeyOf(gitCtx.gitTop),
          gitCommonDir: dirKeyOf(gitCtx.gitCommonDir),
          prefix: gitCtx.prefix || '',
          baseCommit: snap.commit,
          forkRoot: wt.root,
          forkCwd: wt.cwd,
        };
        notes = [];
      } else {
        ({ cwd, snap, notes, store } = await prepareBase(phone ? phoneDir(b, phone, executor) : pickDir(b.cwd), id, b.text, internal || {}));
      }
      if (phone && (cwd !== phoneDir(b, phone, executor) || sessions.size >= MAX_SESSIONS)) pcOnly();
      baseNotes = notes;
      s = {
        id,
        title: redact(String(b.title || '新会话').trim()).slice(0, 80) || '新会话',
        executor,
        env: 'local',
        cwd,
        ...(snapStore.isExt(store) && { store }), // 没有 store = 文件夹里的 .git（旧会话也是这样）
        ...(soloForkOf && { forkOf: soloForkOf }),
        refDirs: [],
        slot,
        pick,
        effort,
        model: '',
        permMode,
        ...(permMode === 'plan' && { beforePlanMode: 'ask' }),
        sid: '',
        pinned: false,
        running: false,
        status: 'idle',
        isGit: Boolean(snap.isGit),
        baseCommit: snap.commit || null,
        init: null,
        activity: null,
        pendingApproval: null,
        pendingQuestion: null,
        pendingPlan: null,
        sessionAllows: [],
        ctx: 0,
        ctxMax: 0,
        ctxUpdatedAt: null,
        ctxBreakdown: null,
        ctxBreakdownSource: null,
        ctxBreakdownReason: DRIVERS[executor].protocol === 'claude-stream'
          ? '本轮结束后将通过 /context 获取上下文分项'
          : NON_CLAUDE_BREAKDOWN_REASON,
        ctxByType: null,
        trackedPaths: [],
        trackedRenames: [],
        prunedTrackedPaths: [],
        prunedTrackedRenames: [],
        todos: [],
        cost: 0,
        n: 0,
        msgs: [],
        turns: [],
        queueHold: false,
        queue: [],
        createdAt: ts,
        upd: ts,
      };
      noteGitWarning(s, snap.gitWarning);
      if (internal?.baseDir) s.baseWanted = true; // 存底挪到第一轮的写闸门里做（存底不卡对话 B1）
    }
    for (const note of baseNotes) pushMsg(s, 'sys', note);
    if (b.sched) s.sched = String(b.sched).slice(0, 40); // 定时任务开的会话（2a）：记下是哪一个，会话列表带闹钟图标
    if (internal && internal.lane === 'solo') { // 单跳来源：只认内部调用（soloOpen）带的，外部请求带了不算
      s.lane = 'solo';
      s.chat = String(internal.chat || '').slice(0, 80);
      s.solo = {
        ...internal.solo,
        ...(soloOriginPatch && {
          origin: {
            ...(internal.solo?.origin || {}),
            ...soloOriginPatch,
          },
        }),
      };
    }
    sessions.set(id, s);
    try {
      await saveSessionAsync(s);
    } catch (err) {
      if (internal?.lane === 'solo') {
        const origDir = s.forkOf?.cwd || s.cwd;
        sessions.delete(id);
        await removeFile(sessionFile(id), { force: true }).catch(() => { /* 清理失败不掩盖原错误 */ });
        if (s.forkOf?.root) {
          await codeFork.removeWorktree({ cwd: origDir, dest: s.forkOf.root, ...originGit(s) }).catch(() => { /* 清理失败副本 */ });
        }
        if (!isNodeSession(s) && origDir) {
          await codeView.cleanupSessionRefs(origDir, id, originGit(s)).catch(() => { /* 引用已清理 */ });
        }
      }
      throw err;
    }
    if (!phone) pruneOldSessions(s.id); // 手机上新建不能挤掉已有会话
    return s;
  }

  async function send(b = {}, existingSession = null, opts = {}) {
    const gid = existingSession?.id || b.id;
    const key = !opts.phone && b.startKey;
    if (key && (typeof key !== 'string' || !/^[\w-]{6,120}$/.test(key))) throw fault(400, '发送编号无效');
    if (key && startups.has(key)) throw fault(409, '这条消息正在发送');
    // 在任何 await 之前同步登记用户动过单跳会话
    const memS = existingSession || sessions.get(gid);
    if (!opts.soloMeta && flowSolo.isSoloSession(memS)) {
      assertSoloNotBusy(memS);
      const hasPayload = Boolean(String(b.text || '').trim() || (Array.isArray(b.images) && b.images.length) || (Array.isArray(opts.imageRefs) && opts.imageRefs.length));
      if (hasPayload && ['running', 'checking'].includes(memS.solo.state)) {
        memS.solo.userActivity = true;
      }
    }
    const startup = { key, id: gid, startedAt: now(), controller: new AbortController() };
    const token = key || Symbol();
    startups.set(token, startup);
    if (gid) sendGap.set(gid, (sendGap.get(gid) || 0) + 1);
    try {
      if (opts.markPlan) {
        startup.label = '保存计划';
        await opts.markPlan();
      }
      return await sendInner(b, existingSession, { ...opts, startup });
    } catch (err) {
      // 还没拿到会话（正探测权限或识别目录）也能取消。
      const { signal } = startup.controller;
      if (signal.aborted && (err === signal.reason || err?.name === 'AbortError')) {
        return { id: startup.id, running: false, status: 'stopped', unsent: true };
      }
      throw err;
    } finally {
      startups.delete(token);
      if (opts.preclaimed?.claimed && !startup.tookClaim) {
        try { await accounts.finish(opts.preclaimed.job, false); } catch { /* 未交给本轮的预占账号 */ }
      }
      if (gid) {
        const n = (sendGap.get(gid) || 1) - 1;
        if (n > 0) sendGap.set(gid, n); else sendGap.delete(gid);
      }
    }
  }

  async function sendInner(b = {}, existingSession = null, opts = {}) {
    const { startup } = opts;
    const { signal } = startup.controller;
    const step = (label) => {
      signal.throwIfAborted();
      startup.label = label;
      opts.phone?.step?.(label);
    };
    step('读取会话');
    const preRefs = Array.isArray(opts.imageRefs) && opts.imageRefs.length ? opts.imageRefs : null;
    const imgIds = preRefs ? [] : checkImageIds(b.images);
    const hasImg = Boolean(preRefs || imgIds.length);
    const text = redact(String(b.text || '').trim() || (hasImg ? '（见图片）' : ''));
    if (!text) throw fault(400, '消息是空的');
    if (text.length > MAX_TEXT_LEN) throw fault(400, '消息太长');

    let s = existingSession || (b.id ? await loadSessionByIdAsync(b.id) : null);
    if (s) assertNoPendingRewind(s);
    if (!opts.soloMeta && flowSolo.isSoloSession(s)) {
      assertSoloNotBusy(s);
      if (['running', 'checking'].includes(s.solo.state)) {
        s.solo.userActivity = true;
      }
    }
    step('核对执行位置');
    if (opts.phone && !s) pcOnly();
    if (hasImg && (s ? isNodeSession(s) : parseEnvId(b.env || 'local').kind === 'node')) {
      const nodeName = s ? s.node : parseEnvId(b.env).node;
      const ni = findNodeInfo(nodeName);
      if (ni && !ni.codeImages) throw fault(409, '节点 ' + nodeName + ' 的版本太旧，更新后才能收图片', { code: 'NODE_IMAGES_UNSUPPORTED' });
    }
    if (s && b.env && b.env !== (s.env || 'local')) {
      throw fault(400, '会话开始后不能更换运行位置，请新开会话');
    }
    let nextPermMode;
    let nextModel;
    let nextEffort;
    let createdSoloId = '';
    if (!s) {
      s = await createSession({
        executor: b.executor || 'claude',
        cwd: b.cwd,
        project: b.project,
        subdir: b.subdir,
        env: b.env || 'local',
        slot: b.slot,
        model: b.model,
        effort: b.effort,
        permMode: b.permMode || 'ask',
        title: b.title || text.split('\n')[0].slice(0, 40),
        text, // 大文件夹按第一句话认子项目（N1）
        sched: opts.sched, // 只认内部调用（schedOpen）带的，接口上的 body 标不了
      }, null, opts.soloMeta || { deferBase: true, step, signal, grant: opts.grant });
      if (opts.soloMeta) createdSoloId = s.id;
    } else if (isNodeSession(s)) {
      const nodeInfo = findNodeInfo(s.node);
      requireGrant(nodeInfo, opts.grant, opts.phone);
      if (!nodeInfo) throw fault(404, '节点未登记：' + s.node);
      if (!nodeInfo.codeSession) throw fault(501, '节点版本太旧，暂不支持在节点上运行 Code 会话', { code: 'NODE_CODE_UNSUPPORTED' });
      if (s.nodeTerm) throw fault(409, '终端里还在聊：在那边聊完后点「聊完了，补回来」，再在这里发');
      if (!isNodeOnline(s.node)) throw fault(409, '节点 ' + s.node + ' 不在线，等节点上线后再发送', { code: 'NODE_OFFLINE' });
      if (!Array.isArray(nodeInfo.projects) || !nodeInfo.projects.some((p) => p.id === s.project)) {
        throw fault(409, '节点上已没有项目 ' + s.project + '，只能查看历史记录');
      }
      if (b.permMode !== undefined) {
        nextPermMode = validateNodePermMode(nodeInfo, s.executor, b.permMode).mode;
      }
      if (b.model !== undefined) nextModel = driver.validateModel(b.model);
      if (b.effort !== undefined) nextEffort = driver.validateEffort(b.effort, s.executor);
    } else {
      if (terminals.has(s.id)) throw fault(409, '终端里还在聊，关了终端窗口再在这里发');
      if (!dirExists(s.cwd)) throw fault(409, '工作目录不在了，只能查看历史记录');
      step('探测权限');
      await probeForSend(s.executor, step, signal);
      step('核对档位');
      if (!sessions.has(s.id)) throw fault(404, '会话已删除');
      if (b.permMode !== undefined) {
        nextPermMode = driver.validatePermMode(s.executor, b.permMode).mode;
      }
      if (b.model !== undefined) {
        nextModel = driver.validateModel(b.model);
      }
      if (b.effort !== undefined) nextEffort = driver.validateEffort(b.effort, s.executor);
    }

    startup.id = s.id;
    if (signal.aborted) {
      if (!runs.has(s.id)) { s.status = 'stopped'; await saveSessionAsync(s, ['status', 'upd']); }
      return { ...sessionBrief(s), unsent: true };
    }
    let activeRun = runs.get(s.id);
    if (!opts.soloMeta && flowSolo.isSoloSession(s)) {
      if (['running', 'checking'].includes(s.solo.state)) {
        s.solo.userActivity = true;
      }
    }
    const qKey = typeof b.messageKey === 'string' && b.messageKey.trim() ? b.messageKey.trim().slice(0, 120) : undefined;
    if (opts.phone) {
      step('核对引用和消息');
      checkPhonePrompt(s, text, opts.phone);
      if (qKey) {
        const queued = s.queue?.find(item => item.messageKey === qKey);
        const prior = queued || s.msgs.find(m => m.messageKey === qKey) ||
          (activeRun?.phoneMessage?.messageKey === qKey && activeRun.phoneMessage);
        if (prior) {
          if (prior.text !== text) throw fault(409, '这条消息已经发过，请刷新核对');
          return { ...sessionBrief(s, true), ...(queued && { queued: true, qid: queued.qid }) };
        }
      }
      if (staleUpd(s, b.expectUpd)) throw fault(409, '会话已有新内容，请刷新后重新核对');
      if (opts.planTurn !== undefined) {
        if (s.running || activeRun || s.pendingPlan?.status !== 'executed' || s.pendingPlan.turnN !== opts.planTurn ||
            !noWider(nextPermMode, beforePlan(s))) pcOnly();
      } else if (nextPermMode !== undefined && !noWider(nextPermMode, s.permMode)) pcOnly();
    }
    const phoneKey = opts.phone && qKey;
    if (activeRun?.locking) {
      throw fault(409, '会话正在回退或撤销中，请稍后再发');
    }
    // 节点启动时停止，所有窗口已经看到「已停止」，立即重发也要等旧轮落盘。
    const restart = activeRun?.stoppedDuringStart || (startup.key && activeRun?.starting);
    if (activeRun?.stopped && (opts.phone || restart) && !b.steer && !activeRun.forceDequeue && !activeRun.locking) {
      step('等上一轮收尾');
      await waitRunSettled(s, activeRun, signal);
      if (!sessions.has(s.id)) throw fault(404, '会话已删除');
      signal.throwIfAborted();
      opts.phone?.check?.();
      activeRun = runs.get(s.id);
      if (qKey) {
        const queued = s.queue?.find(item => item.messageKey === qKey);
        const prior = queued || s.msgs.find(m => m.messageKey === qKey) ||
          (activeRun?.phoneMessage?.messageKey === qKey && activeRun.phoneMessage);
        if (prior) {
          if (prior.text !== text) throw fault(409, '这条消息已经发过，请刷新核对');
          return { ...sessionBrief(s, true), ...(queued && { queued: true, qid: queued.qid }) };
        }
      }
      if (activeRun?.locking) throw fault(409, '会话正在回退或撤销中，请稍后再发');
    }

    // 同一会话两个窗口同时发：排队，不修改正在跑那一轮的权限档和模型，出队时才生效
    if (s.running || activeRun) {
      step('保存待发');
      s.queue ||= [];
      if (s.queue.length >= QUEUE_MAX) throw fault(429, `已经排了 ${QUEUE_MAX} 条，等当前回复结束再发`);
      const prevT = s.queue.length ? Math.max(...s.queue.map((x) => Number(x?.t) || 0)) : 0;
      const attachments = Array.isArray(b.attachments) ? b.attachments.slice(0, 20).map((a) => {
        if (typeof a === 'string') return redact(a.trim()).slice(0, 500);
        if (a && typeof a === 'object' && !Array.isArray(a)) {
          const ref = {};
          for (const k of ['id', 'name', 'path', 'mime', 'kind', 'type']) {
            if (typeof a[k] === 'string' && a[k].trim()) ref[k] = redact(a[k].trim()).slice(0, 500);
          }
          if (Number.isFinite(a.size) && a.size >= 0) ref.size = Math.round(a.size);
          return Object.keys(ref).length ? ref : null;
        }
        return null;
      }).filter(Boolean) : [];
      const qImages = preRefs || await takeImages(s, imgIds, () => signal.aborted);
      signal.throwIfAborted();
      if (opts.phone && !paired(opts.phone.phoneId)) pcOnly();
      const qItem = {
        qid: 'q-' + crypto.randomUUID(),
        text,
        ...(nextModel !== undefined && { model: nextModel }),
        ...(nextEffort !== undefined && { effort: nextEffort }),
        ...(nextPermMode !== undefined && { permMode: nextPermMode }),
        ...(attachments.length && { attachments }),
        ...(qImages.length && { images: qImages }),
        ...(qKey && { messageKey: qKey }),
        ...(opts.phone && { fromPhone: opts.phone.phoneId }),
        t: Math.max(now(), prevT + 1),
      };
      if (opts.grant && isNodeSession(s)) queuedGrants.set(qItem, opts.grant);
      if (b.steer) {
        s.queue.unshift(qItem);
        s._queueDirty = true;
        await saveSessionAsync(s, ['queue', 'upd']);
        stopSession(s, true);
      } else {
        s.queue.push(qItem);
        s._queueDirty = true;
        // 点击停止后到执行者真正退出还有一段时间。这时排入的消息也要明确暂停。
        const stopping = activeRun?.stopped && !activeRun.forceDequeue;
        if (stopping) s.queueHold = s._queueHoldDirty = true;
        await saveSessionAsync(s, stopping ? ['queue', 'queueHold', 'upd'] : ['queue', 'upd']);
      }
      return { ...sessionBrief(s, opts.phone), queued: true, qid: qItem.qid };
    }

    // ---- 节点会话发送路径 ----
    if (isNodeSession(s)) {
      step('准备节点任务');
      const nodeInfo = findNodeInfo(s.node);
      requireGrant(nodeInfo, opts.grant, opts.phone);
      if (!nodeInfo) throw fault(404, '节点未登记：' + s.node);
      if (!nodeInfo.codeSession) throw fault(501, '节点版本太旧，暂不支持在节点上运行 Code 会话', { code: 'NODE_CODE_UNSUPPORTED' });
      if (!isNodeOnline(s.node)) throw fault(409, '节点 ' + s.node + ' 不在线，等节点上线后再发送', { code: 'NODE_OFFLINE' });
      const targetPermMode = nextPermMode ?? s.permMode;
      validateNodePermMode(nodeInfo, s.executor, targetPermMode);

      const prevPermMode = s.permMode, prevBeforePlan = s.beforePlanMode;
      const prevPick = s.pick;
      const prevEffort = s.effort;
      const prevSeq = Number(s.dispatchSeq) || 0;
      const seq = prevSeq + 1;
      const turnN = (s.turns.at(-1)?.n || 0) + 1;

      const run = {
        remote: true,
        startup,
        node: s.node,
        sessionId: s.id,
        turnN,
        seq,
        spec: null,
        nodeAcked: false,
        dispatchedAt: 0,
        leaseAt: now(),
        stopped: false,
        stopRequested: false,
        stopReason: '',
        steer: false,
        forceDequeue: false,
        finishing: false,
        turn: null,
        saveChain: Promise.resolve(),
        writeFailStreak: 0,
        fatalSaveError: null,
        pendingDecisions: new Map(),
        abortForSaveError: () => {
          run.stopRequested = true;
          run.stopReason = 'stop';
          nodes?.wake?.(s.node);
        },
      };
      if (phoneKey) run.phoneMessage = { messageKey: phoneKey, text };
      s.running = true;
      runs.set(s.id, run);
      try {
        if (nextPermMode !== undefined) changeMode(s, nextPermMode);
        if (nextModel !== undefined) s.pick = nextModel;
        if (nextEffort !== undefined) s.effort = nextEffort;
        if (!s.turns.length && (s.title === '新会话' || !s.title)) {
          s.title = text.split('\n')[0].slice(0, 40) || '新会话';
          s._titleDirty = true;
        }
        const promptToSend = buildRewindContextPrompt(s, text);
        step('准备附件');
        const nImgRefs = preRefs || await takeImages(s, imgIds, () => run.stopped);
        if (run.stopped) {
          s.running = false;
          s.status = 'stopped';
          await saveSessionAsync(s);
          clearRun(s.id, run);
          return { ...sessionBrief(s), unsent: true };
        }
        if (opts.phone) checkPhonePrompt(s, text, opts.phone);
        const spec = {
          sessionId: s.id,
          turnN,
          seq,
          project: s.project,
          subdir: s.subdir || '',
          ...(Array.isArray(s.refProjects) && s.refProjects.length && { refProjects: [...s.refProjects] }),
          executor: s.executor,
          model: s.pick || '',
          effort: s.effort || '',
          slot: s.slot || 'default',
          permMode: s.permMode,
          prompt: promptToSend,
          sid: s.sid || '',
          expectResume: Boolean(s.sid),
          sessionAllows: Array.isArray(s.sessionAllows) ? [...s.sessionAllows] : [],
          todos: Array.isArray(s.todos) ? s.todos.map((x) => ({ ...x })) : [],
          ...(nImgRefs.length && { images: nImgRefs.map((r) => ({ aid: r.aid, name: r.name, mime: r.mime, size: r.size, sha256: r.sha256 })) }),
          ...(s.forkId && { forkId: s.forkId }),
        };
        // 新节点按轮建快照（和本机会话一样）：没基线先建基线，起点接在上一轮终点后面
        if (nodeInfo?.codeSnapshot) {
          const prev = s.turns.at(-1)?.endCommit || s.baseCommit || '';
          spec.snap = { ...(!s.baseCommit && { base: true }), ...(prev && { prev }) };
          // 存底不卡对话 I：节点能把轮前快照挂到写闸门后面就让它先开跑；钩子没生效过的会话照旧先拍再开跑
          if (nodeInfo.codeWriteGate && !s.gateNoHook) spec.snap.gate = true;
        }
        // 节点按协议严格校验：控制面这边先过一遍，不合格当场报错，免得节点拒收后会话一直等
        try { proto.checkCodeTurnSpec(spec); } catch (e) { throw fault(400, '这一轮发不到节点：' + e.message, { code: 'NODE_SPEC_INVALID' }); }
        if (nodeInfo.requiresApproval) spec.windowProof = opts.grant('code-turn', s.node, spec);
        step('记下消息');
        const userMsg = pushMsg(s, 'user', text, { turnN, ...(phoneKey && { messageKey: phoneKey }), ...(nImgRefs.length && { images: nImgRefs }) });
        const turn = {
          n: turnN,
          userMsgN: userMsg.n,
          dispatchSeq: seq,
          lastNodeEvSeq: 0,
          status: 'running',
          permMode: s.permMode,
          startCommit: null,
          endCommit: null,
          startedAt: now(),
          endedAt: null,
          steps: [],
          qa: [],
          changedFiles: [],
          summary: summarizeSteps([]),
          stamp: null,
          plan: null,
        };
        s.dispatchSeq = seq;
        s.turns.push(turn);
        s.status = 'running';
        delete s.disconnectReason;
        s.pendingPlan = null;
        delete s.draft;
        setActivity(s, 'starting', '等待节点领取并开始执行');
        run.turn = turn;
        step('保存会话');
        await saveSessionAsync(s);
        if (run.stopped) return sessionBrief(s);
        run.spec = spec;
        step('通知节点');
        notifyPhone(existingSession ? undefined : opts.phone?.phoneId);
        nodes?.wake?.(s.node);
        return sessionBrief(s);
      } catch (err) {
        s.running = false;
        s.permMode = prevPermMode;
        s.beforePlanMode = prevBeforePlan;
        s.pick = prevPick;
        s.effort = prevEffort;
        s.dispatchSeq = prevSeq;
        clearRun(s.id, run);
        throw err;
      }
    }

    // ---- 本机会话发送路径（与 CM-A 保持一致） ----
    const rollbackUnstartedSolo = async (sess) => {
      if (!sess) return;
      const origDir = sess.forkOf?.cwd || sess.solo?.origin?.realCwdPath || sess.cwd;
      const forkRoot = sess.forkOf?.root || sess.solo?.origin?.forkRoot || '';
      const origGit = gitOf({ store: soloOriginStore(sess, origDir) });
      sessions.delete(sess.id);
      await removeFile(sessionFile(sess.id), { force: true }).catch(() => { /* 清理未开跑的单跳会话 */ });
      if (forkRoot) {
        await codeFork.removeWorktree({ cwd: origDir, dest: forkRoot, ...origGit }).catch(() => { /* 清理未开跑的单跳副本 */ });
      }
      if (origDir) {
        await codeView.cleanupSessionRefs(origDir, sess.id, origGit).catch(() => { /* 清理快照引用 */ });
      }
    };

    step('定位执行程序');
    let permCap;
    try {
      const targetPermMode = nextPermMode ?? s.permMode;
      permCap = driver.validatePermMode(s.executor, targetPermMode).cap;
      const binInfo = driver.resolveBinInfo(s.executor);
      if (!binInfo.bin) {
        throw fault(400, binInfo.reason || `本机未找到 ${DRIVERS[s.executor].name} CLI，请先安装并登录`);
      }
    } catch (err) {
      if (createdSoloId) await rollbackUnstartedSolo(s);
      throw err;
    }

    const run = { stopped: false, steer: false, startup, starting: true, finishing: false, turn: null, saveChain: Promise.resolve(), writeFailStreak: 0, fatalSaveError: null };
    const prevPermMode = s.permMode, prevBeforePlan = s.beforePlanMode;
    const prevPick = s.pick;
    const prevEffort = s.effort;
    if (phoneKey) run.phoneMessage = { messageKey: phoneKey, text };
    s.running = true;
    runs.set(s.id, run);
    driver.cancelContextProbe(s.id);

    let accountClaimed = Boolean(opts.preclaimed?.claimed);
    startup.tookClaim = accountClaimed;
    const job = opts.preclaimed?.job || { id: s.id, executor: s.executor, account: s.slot && s.slot !== 'default' ? s.slot : '', model: (nextModel ?? s.pick) || '' };
    run.releaseClaim = (ok = false) => {
      if (!accountClaimed || !accounts) return;
      accountClaimed = false;
      // finish 的同步部分已经释放名额，停止和正常收尾都不等额度复查。
      void (async () => accounts.finish(job, ok))()
        .catch((e) => console.warn('[code] 账号用量结算失败', s.id, e?.message || e));
    };
    run.abortStartup = () => {
      if (!run.starting) run.stoppedDuringStart = true;
      startup.controller.abort();
      run.releaseClaim();
    };
    let video = null;
    let executorStarted = false;
    const finishSoloEarlyStop = async () => {
      if (!opts.soloMeta || !flowSolo.isSoloSession(s)) return;
      s.running = false;
      s.status = 'stopped';
      s.solo.state = 'stopped';
      s.solo.stage = '';
      s.solo.reason = '';
      s.solo.reasonCode = '';
      s.solo.finishedAt = now();
      s.solo.result = { reply: '', files: [], fileCount: 0, verifyResult: null };
      if (s.forkOf?.root) {
        const origDir = s.forkOf.cwd || s.solo.origin?.realCwdPath || '';
        const ost = soloOriginStore(s, origDir);
        await codeFork.removeWorktree({ cwd: origDir || s.cwd, dest: s.forkOf.root, ...gitOf({ store: ost }) }).catch(() => { /* 副本清理失败不影响停止 */ });
        if (!fs.existsSync(s.forkOf.root)) {
          if (origDir && dirExists(origDir)) {
            s.cwd = origDir;
            if (ost) s.store = ost; // 回到原目录：外置存底的文件夹按它的存底用
          }
          delete s.forkOf;
        }
      }
      await saveSessionAsync(s).catch(() => { /* 保留坏文件 */ });
      if (usage && !s.solo.usageRecorded) {
        const ok = await flowSolo.recordUsageDedup({
          usage,
          usageFile: USAGE_FILE,
          sessionId: s.id,
          record: flowSolo.usageRecord(s, s.solo.finishedAt),
        }).catch(() => false);
        if (ok) s.solo.usageRecorded = true;
      }
    };
    const verifySoloBeforeStart = async (startSha) => {
      if (!opts.soloMeta || !flowSolo.isSoloSession(s)) return;
      const origin = s.solo.origin || {};
      const origDir = origin.rawCwd || s.forkOf?.cwd || origin.realCwdPath || '';
      if (!origDir || hasActiveInDir(origDir, s.id)) {
        throw fault(400, '同一个目录已经有会话正在回复，避免改动撞车，请等它结束或改用 dispatch 派单');
      }
      const origGit = gitOf({ store: soloOriginStore(s, origDir) }); // 外置存底：git-common-dir 就是存底仓库，副本也指着它
      const origCtx = await codeView.resolveGitRoot(origDir, origGit).catch(() => null);
      if (!origCtx?.isGit || !origCtx.realRoot || !origCtx.gitTop || !origCtx.gitCommonDir) {
        throw fault(409, flowSolo.DIR_CHANGED_REASON);
      }
      if ((origin.realCwd && dirKeyOf(origCtx.realRoot) !== origin.realCwd)
        || (origin.gitTop && dirKeyOf(origCtx.gitTop) !== origin.gitTop)
        || (origin.gitCommonDir && dirKeyOf(origCtx.gitCommonDir) !== origin.gitCommonDir)
        || (origin.prefix || '') !== (origCtx.prefix || '')) {
        throw fault(409, flowSolo.DIR_CHANGED_REASON);
      }
      const copyCtx = await codeView.resolveGitRoot(s.cwd, { bin: gitBin }).catch(() => null);
      if (!copyCtx?.isGit || !copyCtx.gitCommonDir
        || (origin.gitCommonDir && dirKeyOf(copyCtx.gitCommonDir) !== origin.gitCommonDir)) {
        throw fault(400, '独立副本状态异常，不能走单跳，请改用 dispatch 派单');
      }
      const baseSha = s.forkOf?.commit || origin.baseCommit || s.baseCommit || '';
      if (!baseSha || !/^[0-9a-f]{40,64}$/i.test(baseSha) || !startSha || !/^[0-9a-f]{40,64}$/i.test(startSha)) {
        throw fault(400, '开跑前拿不到这一轮的起始快照，不能走单跳，请改用 dispatch 派单');
      }
      const git = codeView.makeGit(origCtx.gitTop, origGit);
      const hasBase = await git(['cat-file', '-e', baseSha + '^{commit}']).then(() => true, () => false);
      const hasStart = await git(['cat-file', '-e', startSha + '^{commit}']).then(() => true, () => false);
      if (!hasBase || !hasStart) {
        throw fault(409, '起始快照对象已丢失，不能走单跳，请改用 dispatch 派单');
      }
    };
    try {
      if (nextPermMode !== undefined) changeMode(s, nextPermMode);
      if (nextModel !== undefined) s.pick = nextModel;
      if (nextEffort !== undefined) s.effort = nextEffort;

      if (accounts) {
        if (accountClaimed) {
          if (opts.preclaimed?.slot) s.slot = opts.preclaimed.slot;
        } else {
          step('选账号');
          // 第三方额度查询可能一直没回。先结束本次等待；查询若迟到且已经占了名额，只归还自己的这份。
          const picking = Promise.resolve(accounts.select(job, { claim: true, current: s.slot, keep: true, step, stale: INTERACTIVE_STALE_MS }))
            .then((picked) => {
              if (!picked || picked.slot) accountClaimed = true;
              if (signal.aborted) run.releaseClaim();
              return picked;
            });
          const picked = await waitStartup(picking, signal);
          signal.throwIfAborted();
          if (picked && !picked.slot) throw fault(429, picked.reason || '没有可用账号');
          if (picked?.slot) s.slot = picked.slot;
        }
      }

      if (!s.turns.length && (s.title === '新会话' || !s.title)) {
        s.title = text.split('\n')[0].slice(0, 40) || '新会话';
        s._titleDirty = true;
      }
      const turnN = (s.turns.at(-1)?.n || 0) + 1;
      step('检查仓库');
      // 存底不卡对话 B：存底（还没有的话）+ 轮前快照交给这一轮的写闸门在后台做。
      // 宽限时间内做完就照原样等它（跟原来一样）；超了且执行者拦得住写，就先开跑，AI 第一次要改文件时才等
      const baseDir = needsBase(s) ? s.cwd : '';
      const gate = startTurnSnap(s, run, turnN, { base: baseDir, signal, step });
      const grace = Number.isFinite(gateGraceMs) ? gateGraceMs : (baseDir ? 1000 : 3000);
      let graceTimer = null;
      const inGrace = await Promise.race([
        gate.settled.then(() => true),
        new Promise((resolve) => { graceTimer = setTimeout(() => resolve(false), Math.max(0, grace)); }),
      ]);
      clearTimeout(graceTimer);
      const parallel = !inGrace && gate.pending && !opts.soloMeta && !s.gateNoHook &&
        driver.gateSupport(s.executor, s.permMode).ok;
      if (!parallel) {
        if (gate.pending) await gate.settled; // 拦不住写：退回先存底再开跑（已定第 3 条），进度照样写在启动阶段
        await gate.job;
      }
      signal.throwIfAborted();
      if (gate.state === 'aborted') throw Error(gate.reason || '本轮已停止');
      if (!parallel && gate.snapError) {
        const snapErr = gate.snapError;
        if (opts.soloMeta) throw fault(400, `开跑前拿不到这一轮的起始快照（${snapErr?.message || '未知错误'}），不能走单跳，请改用 dispatch 派单`);
        throw snapErr;
      }
      if (baseDir && !gate.pending) {
        if (gate.baseNote) { gate.baseNoted = true; pushMsg(s, 'sys', gate.baseNote); }
        if (gate.baseNote || gate.baseError) s.baseWanted = false; // 存过一次（成功或没法存）就不再每轮重试
      }
      const startSnap = parallel ? null : (gate.result || null);
      const startCommit = startSnap?.commit || null;
      if (startSnap) {
        gate.applied = true;
        run.startTree = startSnap.tree;
        if (startSnap.baseCommit) s.baseCommit = startSnap.baseCommit;
        s.isGit = Boolean(startSnap.isGit);
      }
      if (opts.soloMeta) {
        if (startSnap?.isGit === false) throw fault(400, '独立副本不是 git 仓库，不能走单跳，请改用 dispatch 派单');
        await verifySoloBeforeStart(startCommit);
      }

      // 选账号和拍快照期间手机可能被取消配对，文件夹或引用文件也可能被替换。
      step('复核配对和引用');
      if (opts.phone) checkPhonePrompt(s, text, opts.phone);
      const promptToSend = buildRewindContextPrompt(s, text);
      step('准备视频');
      video = await videoTurn(s, turnN); // 原片设不成只读就不开跑（下面的 catch 回滚）
      run.video = video;
      run.videoChecked = true;
      let imgRefs;
      try {
        step('准备附件');
        imgRefs = preRefs || await takeImages(s, imgIds, () => run.stopped);
        opts.phone?.check?.(); // 准备原片也会等，写入本轮之前再看一次配对。
      } catch (e) { video?.guard.release(); video = null; run.video = null; throw e; }

      signal.throwIfAborted();
      run.images = imgRefs.map((r) => ({ path: imageFile(s, r), mime: r.mime, name: r.name }));
      step('记下消息');
      noteGitWarning(s, startSnap?.gitWarning);
      const soloTurnId = opts.soloMeta && s.solo ? (s.solo.turnId || ('st-' + crypto.randomUUID())) : '';
      if (soloTurnId) s.solo.turnId = soloTurnId;
      const userMsg = pushMsg(s, 'user', text, { turnN, ...(soloTurnId && { soloTurnId }), ...(phoneKey && { messageKey: phoneKey }), ...(imgRefs.length && { images: imgRefs }) });
      const turn = {
        n: turnN,
        ...(soloTurnId && { soloTurnId }),
        userMsgN: userMsg.n,
        status: 'running',
        permMode: s.permMode,
        startCommit,
        endCommit: null,
        startedAt: now(),
        endedAt: null,
        steps: [],
        qa: [],
        changedFiles: [],
        summary: summarizeSteps([]),
        stamp: null,
        plan: null,
      };
      s.turns.push(turn);
      s.status = 'running';
      s.pendingPlan = null;
      delete s.draft;
      setActivity(s, 'thinking', '思考中');
      run.turn = turn;
      // 闸门的结果（开跑后才出来的，或宽限内就出来的跳过 / 失败）落到这一轮上
      void gate.settled.then(() => gateSettledAfterStart(s, run, turn));
      step('保存会话');
      await saveSessionAsync(s);
      signal.throwIfAborted();
      if (opts.soloMeta) await verifySoloBeforeStart(startCommit);

      step('启动执行者');
      setActivity(s, 'starting', '启动执行者');
      // 只有直接发送的那台手机会收到开跑应答。电脑发起或自动出队时提醒所有手机。
      notifyPhone(existingSession ? undefined : opts.phone?.phoneId);
      // 单跳：真正开跑前再定位一次执行程序（中途被卸载 / 改了路径），找不到就按「没开跑」整个回滚（含删副本），不留跑不起来的会话
      if (createdSoloId) {
        const binNow = driver.resolveBinInfo(s.executor);
        if (!binNow.bin) throw fault(400, binNow.reason || `本机未找到 ${DRIVERS[s.executor].name} CLI，请先安装并登录`);
      }
      signal.throwIfAborted();
      run.starting = false;
      run.gateStep = null; // 开跑后存底进度改走 snapProgress，不再写启动阶段
      executorStarted = true;
      const turnDone = executeLocalTurn(s, turn, video ? promptToSend + video.note : promptToSend, run, permCap);
      // 视频文件夹第一次存底在开跑后才认出来的，闸门那边补设只读（run.video）；收尾一样解开
      void turnDone.finally(() => run.video && finishVideoTurn(s, turn, run.video)).catch((e) => console.error('[code] 视频轮收尾失败', e?.message));
      return sessionBrief(s);
    } catch (err) {
      if (!executorStarted) {
        run.gate?.abort('本轮没开跑'); // 后台的存底 / 快照一起停
        if (run.video && run.video !== video) try { run.video.guard.release(); } catch { /* 已释放 */ }
      }
      if (video && !executorStarted) {
        try { video.guard.release(); } catch { /* 已释放 */ }
      }
      run.releaseClaim();
      if (run.stopped && !executorStarted) {
        // 未记下的消息不伪造轮次；已存盘的轮也必须结清。两条路径都不再拍轮末快照或调用驱动。
        if (run.turn) { run.turn.status = 'stopped'; run.turn.endedAt = now(); }
        s.running = false;
        s.status = 'stopped';
        s.activity = null;
        try {
          if (opts.soloMeta && flowSolo.isSoloSession(s)) await finishSoloEarlyStop();
          else {
            await saveSessionAsync(s);
            try {
              await usage?.record({ kind: 'code', id: s.id, executor: s.executor, account: s.slot || 'default',
                model: s.model || s.pick || '', status: 'stopped', secs: 0, tok: null, cost: 0, err: false });
            } catch { /* 用量记录失败不影响会话结束 */ }
            turnEnded(s, run.turn || { n: (s.turns.at(-1)?.n || 0) + 1, status: 'stopped' });
          }
        } finally { clearRun(s.id, run); }
        notifyPhone();
        if ((run.steer || run.forceDequeue) && s.queue?.length) await dequeueNextMessage(s, run);
        return { ...sessionBrief(s), ...(!run.turn && { unsent: true }) };
      }
      s.running = false;
      s.permMode = prevPermMode;
      s.beforePlanMode = prevBeforePlan;
      s.pick = prevPick;
      s.effort = prevEffort;
      clearRun(s.id, run);
      if (createdSoloId && !executorStarted) {
        await rollbackUnstartedSolo(s);
      }
      throw err;
    }
  }

  async function sendPlan(s, b, phone, text, permMode, grant) {
    const { turnN } = s.pendingPlan;
    const executing = b.action === 'plan-execute';
    const status = executing ? 'executed' : 'revising';
    const prevMode = s.permMode, prevBefore = s.beforePlanMode;
    const mark = async (value) => {
      s.pendingPlan.status = value;
      const turn = s.turns.find(t => t.n === turnN);
      if (turn?.plan) turn.plan.status = value;
      await saveSessionAsync(s, ['pendingPlan', 'turns', 'permMode', 'beforePlanMode', 'upd']);
    };
    const result = await send({ id: s.id, permMode, text, startKey: b.startKey }, null,
      { phone, grant, markPlan: () => mark(status), ...(executing && { planTurn: turnN }) });
    // 没有记下新一轮时，原计划仍应可修改、执行或放弃，不能悄悄切到执行档。
    if (result.unsent && !s.running && s.pendingPlan?.turnN === turnN && s.pendingPlan.status === status) {
      s.permMode = prevMode;
      s.beforePlanMode = prevBefore;
      await mark('ready');
      return { ...sessionBrief(s, phone), unsent: true };
    }
    return result;
  }

  async function stopBeforeRun(s, starts) {
    for (const start of starts) start.controller.abort();
    if (s && !runs.has(s.id) && !s.running) {
      s.status = 'stopped';
      s.activity = null;
      await saveSessionAsync(s, ['status', 'activity', 'upd']);
    }
  }

  function stopSession(s, opts = false) {
    driver.cancelContextProbe(s.id);
    const run = runs.get(s.id);
    if (!run) return;
    const steer = typeof opts === 'boolean' ? opts : Boolean(opts?.steer);
    const forceDequeue = typeof opts === 'boolean' ? opts : Boolean(opts?.forceDequeue || opts?.steer);
    run.stopped = true;
    run.steer = steer;
    run.forceDequeue = forceDequeue;
    run.phonePick = opts?.phonePick;
    run.gate?.abort('本轮已停止'); // 卡在闸门上的写一律不放；存底接着要用的（插话、排队）不停
    if (!forceDequeue && s.queue?.length) {
      s.queueHold = true;
      s._queueHoldDirty = true;
    }
    if (beforeLocalSpawn(run)) {
      s.status = 'stopped';
      run.abortStartup();
      run.abortConnect?.abort();
      return;
    }
    if (run.remote) {
      // 停止后节点最后一批活动仍可能到达，不能用那时的活动状态反推用户在哪一步停的。
      if (!run.turn || s.activity?.state === 'starting') run.stoppedDuringStart = true;
      if (!run.turn) return; // 附件还没准备好，没有可以派发或结算的轮
      run.stopRequested = true;
      run.stopReason = steer ? 'steer' : 'stop';
      run.pendingDecisions?.clear();
      if (run.questionQueue) run.questionQueue.length = 0;
      s.pendingApproval = null;
      s.pendingQuestion = null;
      if (!run.nodeAcked) {
        // 还没发给节点、或发了但节点还没确认（回包可能丢了）：直接收尾，不等 90 秒租约把它标成节点断开
        void finalizeNodeRun(s, run, { status: 'stopped', changedFiles: [] });
        return;
      }
      if (!isNodeOnline(s.node)) {
        void finalizeNodeRun(s, run, { status: 'stopped', changedFiles: [] });
        return;
      }
      nodes?.wake?.(s.node);
      return;
    }
    for (const [, w] of [...permWaiters.entries()]) {
      if (w.sessionId === s.id) w.resolve({ decision: 'reject', reason: steer ? '用户插话' : '用户停止了本轮' });
    }
    for (const [, w] of [...questionWaiters.entries()]) {
      if (w.sessionId === s.id) w.resolve({ cancelled: true, answers: {} });
    }
    if (run.proc) driver.killProc(run.proc);
    if (run.abortConnect) run.abortConnect.abort();
    if (run.acpClient) {
      if (run.sessionId) run.acpClient.cancel(run.sessionId);
      const t = setTimeout(() => { run.acpClient.close().catch(() => { /* 已结束 */ }); }, 1500);
      t.unref?.();
    }
    if (run.codexClient) {
      if (run.threadId && run.turnId) void run.codexClient.interruptTurn({ threadId: run.threadId, turnId: run.turnId });
      const t = setTimeout(() => { run.codexClient.close().catch(() => { /* 已结束 */ }); }, 1500);
      t.unref?.();
    }
  }

  // ---------------------------------------------------------------- Claude 终端互切（仅 Windows 本机）
  function claudeSessionLog(s) {
    const projects = path.join(HOME, s.slot && s.slot !== 'default' ? '.claude-' + s.slot : '.claude', 'projects');
    const name = s.sid + '.jsonl';
    const lookup = (dir) => {
      const file = path.join(projects, dir, name);
      if (fs.lstatSync(path.dirname(file), { throwIfNoEntry: false })?.isDirectory() &&
          fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return file;
      return null;
    };
    try {
      const direct = lookup(s.cwd.replace(/[^a-zA-Z0-9]/g, '-'));
      if (direct) return direct;
    } catch (e) { if (e.code !== 'ENAMETOOLONG') throw e; }
    if (!fs.existsSync(projects)) return null;
    const matches = fs.readdirSync(projects, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => lookup(e.name)).filter(Boolean);
    return matches.length === 1 ? matches[0] : null;
  }

  function markWebOffset(s) {
    const file = claudeSessionLog(s);
    s.terminalOffset = file ? fs.statSync(file).size : 0;
    s.terminalLogSid = s.sid;
  }

  async function importTerminal(s) {
    const file = claudeSessionLog(s);
    if (!file) return;
    let start = s.terminalOffset || 0;
    const size = (await fsp.stat(file)).size;
    if (size < start) start = 0;
    if (size === start) return;
    const stream = fs.createReadStream(file, { start, end: size - 1 });
    let tail = Buffer.alloc(0);
    const consume = (bytes) => {
      try {
        const row = JSON.parse(bytes.toString('utf8'));
        if (!row || row.isSidechain || row.isMeta || row.parent_tool_use_id) return;
        if ([row.sessionId, row.session_id].some((id) => id && id !== s.sid)) return;
        const user = row.type === 'user';
        if (!user && row.type !== 'assistant') return;
        if (!user && row.message?.usage) {
          const used = picker.ctxOf(row.message.usage);
          if (used > 0) { s.ctx = used; s.ctxUpdatedAt = now(); }
        }
        const content = row.message?.content;
        for (const b of Array.isArray(content) ? content : [{ type: 'text', text: content }]) {
          if (b?.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
            pushMsg(s, user ? 'user' : 'assistant', b.text.trim(), { via: 'terminal' });
          } else if (!user && b?.type === 'tool_use') {
            pushMsg(s, 'tool', String(b.name || ''), { via: 'terminal', tool: String(b.name || '') });
          }
        }
      } catch { /* 单行损坏跳过 */ }
    };
    for await (const chunk of stream) {
      const bytes = Buffer.concat([tail, chunk]);
      let off = 0, end;
      while ((end = bytes.indexOf(10, off)) !== -1) {
        consume(bytes.subarray(off, end));
        start += end - off + 1;
        s.terminalOffset = start;
        off = end + 1;
      }
      tail = bytes.subarray(off);
    }
    if (tail.length) { consume(tail); s.terminalOffset = size; }
  }

  // 节点会话的终端互切（UX-C ①a）：本机节点（local-pc）点了才在这台电脑上开窗口；别的节点只给一行命令，绝不往别人桌面弹窗。
  // 两种都要回来点「聊完了，补回来」把终端里聊的补进记录（节点不主动推）。
  async function openNodeTerminal(s) {
    assertNoPendingRewind(s);
    if (!canTerminal(s)) {
      if (!nodeFlag(s, 'codeTerminal')) throw fault(501, '节点版本太旧，更新节点后才能终端互切', { code: 'NODE_TERMINAL_UNSUPPORTED' });
      throw fault(400, '等这个会话有会话号、而且不在回复时再开终端');
    }
    const r = await nodeAct(s, 'term-open', { executor: s.executor, slot: s.slot || 'default', sid: s.sid, permMode: s.permMode, window: s.node === 'local-pc' }, { flag: 'codeTerminal' });
    s.nodeTerm = { sid: s.sid, offset: Number(r?.offset) || 0, opened: Boolean(r?.opened), cmd: String(r?.cmd || '').slice(0, 2000), at: now() };
    await saveSessionAsync(s, ['nodeTerm', 'upd']);
  }
  async function importNodeTerminal(s) {
    assertNoPendingRewind(s);
    if (!isNodeSession(s) || !s.nodeTerm) throw fault(409, '没有开着的节点终端');
    const r = await nodeAct(s, 'term-import', { slot: s.slot || 'default', sid: s.nodeTerm.sid, offset: s.nodeTerm.offset || 0 }, { flag: 'codeTerminal' });
    let n = 0;
    for (const row of Array.isArray(r?.rows) ? r.rows : []) {
      if (!['user', 'assistant', 'tool'].includes(row?.role) || typeof row.text !== 'string' || !row.text) continue;
      pushMsg(s, row.role, redact(row.text), { via: 'terminal', ...(row.role === 'tool' && { tool: String(row.tool || row.text).slice(0, 120) }) });
      n++;
    }
    if (!n) pushMsg(s, 'sys', '终端里没有新的对话');
    delete s.nodeTerm;
    s.upd = now();
    await saveSessionAsync(s);
  }

  async function openTerminal(s) {
    assertNoPendingRewind(s);
    if (isNodeSession(s)) return openNodeTerminal(s);
    if (!canTerminal(s)) throw fault(400, '请在 Windows 本机等有会话号的 Claude Code 会话结束后再打开终端');
    if (!safeSlot(s.slot || 'default')) throw fault(400, '会话账号无效');
    const bin = driver.resolveBin(s.executor);
    const binPath = isExecSpec(bin) ? bin.cmd : bin;
    if (!binPath || /\.(bat|cmd)$/i.test(binPath)) throw fault(400, '未找到可直接运行的 Claude 程序');
    if (s.terminalLogSid !== s.sid) markWebOffset(s);
    await assertLocalSlotProxy(s.executor, s.slot);
    const { cap } = driver.validatePermMode(s.executor, s.permMode);
    const env = driver.buildExecutorEnv(s.executor, s.slot);
    const args = isExecSpec(bin)
      ? [bin.cmd, ...(bin.args || []), '--resume', s.sid, '--permission-mode', cap.native]
      : [bin, '--resume', s.sid, '--permission-mode', cap.native];
    for (const refDir of s.refDirs || []) args.push('--add-dir', refDir);
    const host = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'conhost.exe');
    const child = spawn(host, args, { cwd: s.cwd, env, detached: true, windowsHide: false, stdio: 'ignore' });
    terminals.set(s.id, child);
    if (Number.isSafeInteger(child.pid)) s.terminalPid = child.pid;
    s.terminalOpenedAt = now();
    await saveSessionAsync(s, ['terminalPid', 'terminalOpenedAt', 'terminalOffset', 'terminalLogSid', 'upd']);
    const listen = (child.once || child.on).bind(child);
    listen('error', () => finishTerminal(s, child, true));
    listen('exit', () => finishTerminal(s, child, false));
  }

  async function finishTerminal(s, owner, error) {
    if (terminals.get(s.id) !== owner) return;
    terminals.set(s.id, 'importing');
    try {
      if (error) pushMsg(s, 'sys', '终端窗口没能打开', { err: true });
      else await importTerminal(s);
    } catch {
      pushMsg(s, 'sys', '终端会话记录读取失败', { err: true });
    } finally {
      delete s.terminalPid;
      delete s.terminalOpenedAt;
      terminals.delete(s.id);
      await saveSessionAsync(s).catch(() => { /* 保留坏文件 */ });
      const waiting = termWaiters.get(s.id);
      termWaiters.delete(s.id);
      for (const done of waiting || []) done();
    }
  }

  // 审计 L2-05：按轮 / 按文件撤销照旧不拦终端（M2 S1 裁定），前端带 checkTerminal 时先报一声，由用户选停掉 / 照样 / 取消。
  const termWaiters = new Map();
  function undoTerminalNotice(s, phone) {
    const here = terminals.has(s.id);
    return {
      terminalBusy: true, reverted: false, where: here ? 'local' : 'node', ...(!here && s.node && { node: s.node }),
      canStop: here && !phone, message: '终端还有命令在跑，撤销后它可能又改文件，要先停掉吗',
    };
  }
  async function stopTerminalForUndo(s) {
    const cur = terminals.get(s.id);
    if (cur === undefined) {
      if (s.nodeTerm) throw fault(409, `终端开在节点 ${s.node} 上，这里停不了：请到节点上关掉终端窗口、点「聊完了，补回来」，再撤销`, { code: 'TERMINAL_ON_NODE' });
      return false;
    }
    const ended = new Promise((resolve) => termWaiters.set(s.id, [...(termWaiters.get(s.id) || []), resolve]));
    if (cur !== 'importing') {
      const pid = typeof cur === 'number' ? cur : cur?.pid;
      try { if (Number.isSafeInteger(pid) && pid > 0) killTree(pid); else cur?.kill?.(); } catch { /* 已退出 */ }
    }
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(resolve, finishWaitMs, 'late'); timer.unref?.(); });
    const r = await Promise.race([ended, late]);
    clearTimeout(timer);
    if (r === 'late') throw fault(409, '终端没能停下来，请手动关掉终端窗口再撤销', { code: 'TERMINAL_STILL_RUNNING' });
    return true;
  }
  async function undoTerminalGate(s, b, phone) {
    if (b.stopTerminal === true) {
      if (phone) pcOnly();
      // 停终端会把那边聊的补进来、会话 upd 变了；用户已经核对过要撤，这里接着撤
      if (await stopTerminalForUndo(s)) b.expectUpd = s.upd;
      return null;
    }
    return b.checkTerminal === true && termBusy(s) ? undoTerminalNotice(s, phone) : null;
  }

  // ---------------------------------------------------------------- 回到这里 / 编辑重来
  function locateTurnForMsg(s, { msgN, turn }) {
    if (turn !== undefined && turn !== null && turn !== '') {
      const n = Number(turn);
      const t = (s.turns || []).find((x) => x.n === n);
      if (!t) throw fault(404, '没有这一轮记录');
      return t;
    }
    const n = Number(msgN);
    if (!Number.isInteger(n) || n < 1) throw fault(400, '请提供有效的消息序号或轮次');
    const msg = s.msgs.find((m) => m.n === n);
    if (!msg) throw fault(404, '没有这条消息');
    const t = (s.turns || []).find((x) => x.userMsgN === n || (msg.turnN && x.n === msg.turnN));
    if (!t) throw fault(404, '找不到该消息对应的轮次');
    return t;
  }

  function publicUndo(u) {
    if (!u || typeof u !== 'object' || !Array.isArray(u.files) || !u.files.length) return null;
    return {
      at: Number(u.at) || 0,
      files: u.files.length,
      ...(u.refPending && { refPending: true }),
    };
  }

  function publicPendingRewind(p) {
    if (!p || typeof p !== 'object') return null;
    return {
      action: p.action || 'rewind',
      status: p.status || 'unknown',
      startedAt: Number(p.startedAt) || 0,
      ...(p.updatedAt && { updatedAt: Number(p.updatedAt) }),
      turn: Number(p.turn) || 0,
      files: Array.isArray(p.items) ? p.items.length : 0,
      reason: p.reason || '',
    };
  }

  function assertNoPendingRewind(s) {
    if (s && s.pendingRewind) {
      throw fault(409, '上次撤回结果未知，请先点击「核对」确认节点文件状态（节点永久离线时可在电脑上「放弃记录」）', {
        code: 'REWIND_PENDING',
        pendingRewind: publicPendingRewind(s.pendingRewind),
      });
    }
  }

  function bumpUpd(s) {
    delete s.ctxBump;
    s.upd = Math.max(now(), (Number(s.upd) || 0) + 1);
  }

  function withSessionDirLock(s, fn) {
    if (isNodeSession(s)) {
      const key = `node:${s.node}\0${s.project}\0${s.subdir || ''}\0${s.forkId || ''}`;
      return codeView.withDirLock(key, fn, { rawKey: true });
    }
    return codeView.withDirLock(s.cwd, fn);
  }

  const TAG_NAME_RE = /^[a-zA-Z0-9_-]{1,40}$/;
  function isHex40(x) {
    return typeof x === 'string' && codeView.HEX40_RE.test(x);
  }
  function sameStateExact(a, b) {
    return Boolean(a && b && a.type === b.type && a.oid === b.oid);
  }
  function validProtoState(st, { allowNonRestorable = false } = {}) {
    if (!st || typeof st !== 'object' || Array.isArray(st)) return false;
    if (st.type === 'absent') return st.oid === '';
    if (st.type === 'file' || st.type === 'exec') return isHex40(st.oid);
    if (allowNonRestorable && ['symlink', 'submodule', 'other', 'unreadable'].includes(st.type)) {
      return typeof st.oid === 'string';
    }
    return false;
  }

  function validatePrepareReply(raw, expectedTargetCommit) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    if (raw.ok !== true || raw.action !== 'rewind-prepare') return null;
    if (typeof raw.realCwd !== 'string' || !raw.realCwd) return null;
    if (!Array.isArray(raw.items) || raw.items.length > codeView.MAX_REWIND_FILES) return null;
    if (!Array.isArray(raw.kept) || raw.kept.length > codeView.MAX_REWIND_FILES) return null;
    const cleanKept = [];
    for (const k of raw.kept) {
      if (!k || typeof k !== 'object' || typeof k.path !== 'string' || typeof k.why !== 'string') return null;
      try { cleanKept.push({ path: codeView.safeRelPath(k.path), why: k.why.slice(0, 300) }); } catch { return null; }
    }
    if (!raw.items.length) {
      return {
        realCwd: raw.realCwd,
        targetCommit: typeof raw.targetCommit === 'string' ? raw.targetCommit.toLowerCase() : '',
        undoCommit: '',
        tempTag: '',
        items: [],
        kept: cleanKept,
      };
    }
    if (!isHex40(raw.undoCommit)) return null;
    if (typeof raw.tempTag !== 'string' || !TAG_NAME_RE.test(raw.tempTag)) return null;
    if (expectedTargetCommit && (!isHex40(raw.targetCommit) || raw.targetCommit.toLowerCase() !== expectedTargetCommit.toLowerCase())) return null;
    const seen = new Set();
    const cleanItems = [];
    for (const it of raw.items) {
      if (!it || typeof it !== 'object' || Array.isArray(it)) return null;
      let p;
      try { p = codeView.safeRelPath(it.path); } catch { return null; }
      if (seen.has(p)) return null;
      seen.add(p);
      if (!validProtoState(it.expectedState) || !validProtoState(it.targetState)) return null;
      cleanItems.push({
        path: p,
        expectedState: { type: it.expectedState.type, oid: it.expectedState.oid.toLowerCase() },
        targetState: { type: it.targetState.type, oid: it.targetState.oid.toLowerCase() },
        ...(typeof it.renameGroup === 'string' && it.renameGroup && { renameGroup: it.renameGroup.slice(0, 40) }),
      });
    }
    return {
      realCwd: raw.realCwd,
      targetCommit: isHex40(raw.targetCommit) ? raw.targetCommit.toLowerCase() : '',
      undoCommit: raw.undoCommit.toLowerCase(),
      tempTag: raw.tempTag,
      items: cleanItems,
      kept: cleanKept,
    };
  }

  function validateApplyReply(raw, pending) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    if (raw.ok !== true || raw.action !== 'rewind-apply') return null;
    if (!isHex40(raw.undoCommit) || raw.undoCommit.toLowerCase() !== String(pending.undoCommit || '').toLowerCase()) return null;
    if (typeof raw.realCwd !== 'string' || raw.realCwd !== pending.realCwd) return null;
    if (!Array.isArray(raw.files) || !Array.isArray(raw.kept)) return null;
    const plannedMap = new Map(pending.items.map((it) => [it.path, it]));
    const seen = new Set();
    const cleanFiles = [];
    const cleanKept = [];
    for (const f of raw.files) {
      if (!f || typeof f !== 'object' || typeof f.path !== 'string') return null;
      const planItem = plannedMap.get(f.path);
      if (!planItem || seen.has(f.path)) return null;
      seen.add(f.path);
      const expectedAction = planItem.targetState.type === 'absent' ? 'deleted' : 'restored';
      if (f.action !== expectedAction) return null;
      if (!validProtoState(f.beforeState) || !validProtoState(f.afterState)) return null;
      if (!sameStateExact(f.beforeState, planItem.expectedState) || !sameStateExact(f.afterState, planItem.targetState)) return null;
      cleanFiles.push({ path: f.path, action: f.action, beforeState: planItem.expectedState, afterState: planItem.targetState });
    }
    for (const k of raw.kept) {
      if (!k || typeof k !== 'object' || typeof k.path !== 'string' || typeof k.why !== 'string') return null;
      if (!plannedMap.has(k.path) || seen.has(k.path)) return null;
      seen.add(k.path);
      cleanKept.push({ path: k.path, why: k.why.slice(0, 300) });
    }
    if (seen.size !== plannedMap.size) return null;
    return { files: cleanFiles, kept: cleanKept };
  }

  function validateInspectReply(raw, pending) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    if (raw.ok !== true || raw.action !== 'rewind-inspect') return null;
    if (typeof raw.realCwd !== 'string' || raw.realCwd !== pending.realCwd) return null;
    if (!raw.states || typeof raw.states !== 'object' || Array.isArray(raw.states)) return null;
    const states = codeView.toNullProtoRecord(raw.states);
    for (const item of pending.items) {
      if (!Object.prototype.hasOwnProperty.call(states, item.path)) return null;
      if (!validProtoState(states[item.path], { allowNonRestorable: true })) return null;
    }
    return states;
  }

  function validateUndoReply(raw, undoRecord) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    if (raw.ok !== true || raw.action !== 'rewind-undo') return null;
    if (typeof raw.realCwd !== 'string' || raw.realCwd !== undoRecord.realCwd) return null;
    if (!Array.isArray(raw.files) || !Array.isArray(raw.kept)) return null;
    const expectedSet = new Set(undoRecord.files);
    const seen = new Set();
    const cleanFiles = [];
    const cleanKept = [];
    for (const f of raw.files) {
      if (!f || typeof f !== 'object' || typeof f.path !== 'string') return null;
      if (!expectedSet.has(f.path) || seen.has(f.path)) return null;
      if (f.action !== 'restored' && f.action !== 'deleted') return null;
      seen.add(f.path);
      cleanFiles.push({ path: f.path, action: f.action });
    }
    for (const k of raw.kept) {
      if (!k || typeof k !== 'object' || typeof k.path !== 'string' || typeof k.why !== 'string') return null;
      if (!expectedSet.has(k.path) || seen.has(k.path)) return null;
      seen.add(k.path);
      cleanKept.push({ path: k.path, why: k.why.slice(0, 300) });
    }
    if (seen.size !== expectedSet.size) return null;
    return { files: cleanFiles, kept: cleanKept };
  }

  function buildUndoRecord(s, { commit, files, after, before, realCwd, tempTag = '', at = now() }) {
    const isNode = isNodeSession(s);
    return {
      at,
      commit: String(commit).toLowerCase(),
      files: [...files],
      after: codeView.toNullProtoRecord(after),
      before: codeView.toNullProtoRecord(before),
      sessionId: s.id,
      realCwd,
      ...(isNode && {
        node: s.node,
        project: s.project,
        subdir: s.subdir || '',
        forkId: s.forkId || '',
      }),
      ...(tempTag && { refTag: tempTag }),
    };
  }

  function assertValidUndoOwnership(s, u) {
    if (!u || typeof u !== 'object' || Array.isArray(u)) {
      throw fault(409, '没有可找回的撤回存底');
    }
    if (typeof u.sessionId !== 'string' || u.sessionId !== s.id) {
      throw fault(409, '存底记录缺少会话归属信息或会话号不匹配，不能自动找回');
    }
    if (typeof u.realCwd !== 'string' || !u.realCwd) {
      throw fault(409, '存底记录缺少真实目录信息，不能自动找回');
    }
    if (typeof u.commit !== 'string' || !codeView.SHA_RE.test(u.commit)) {
      throw fault(409, '存底提交号无效，不能自动找回');
    }
    if (!Array.isArray(u.files) || !u.files.length || u.files.length > codeView.MAX_REWIND_FILES) {
      throw fault(409, '存底文件清单无效，不能自动找回');
    }
    if (!u.after || typeof u.after !== 'object' || Array.isArray(u.after)) {
      throw fault(409, '存底缺少撤回后状态指纹，不能自动找回');
    }
    if (isNodeSession(s)) {
      if (typeof u.node !== 'string' || u.node !== s.node ||
          typeof u.project !== 'string' || u.project !== s.project ||
          typeof u.subdir !== 'string' || u.subdir !== (s.subdir || '') ||
          typeof u.forkId !== 'string' || u.forkId !== (s.forkId || '')) {
        throw fault(409, '存底归属位置与当前节点会话不符，不能自动找回');
      }
    } else {
      let realNow;
      try { realNow = fs.realpathSync.native ? fs.realpathSync.native(s.cwd) : fs.realpathSync(s.cwd); }
      catch { throw fault(409, '工作目录不存在，无法找回'); }
      if (!codeView.sameRealPath(u.realCwd, realNow)) {
        throw fault(409, '存底归属目录与当前会话不符，不能自动找回');
      }
    }
  }

  function snapshotSessionRewindFields(s) {
    return structuredClone({
      msgs: s.msgs,
      turns: s.turns,
      trackedPaths: s.trackedPaths,
      trackedRenames: s.trackedRenames,
      prunedTrackedPaths: s.prunedTrackedPaths,
      prunedTrackedRenames: s.prunedTrackedRenames,
      todos: s.todos,
      sid: s.sid,
      rewindCarry: s.rewindCarry,
      pendingPlan: s.pendingPlan,
      pendingApproval: s.pendingApproval,
      pendingQuestion: s.pendingQuestion,
      status: s.status,
      disconnectReason: s.disconnectReason,
      undo: s.undo,
      pendingRewind: s.pendingRewind,
      draft: s.draft,
      upd: s.upd,
    });
  }

  function restoreSessionRewindFields(s, snap) {
    for (const [k, v] of Object.entries(snap)) {
      if (v === undefined) delete s[k];
      else s[k] = v;
    }
  }

  function applyTruncationToSession(s, { turnN, userMsgN, revertFiles, newUndo = null, draftText = undefined }) {
    const removedTurns = s.turns.filter((t) => t.n >= turnN);
    s.msgs = s.msgs.filter((m) => m.n < userMsgN);
    s.turns = s.turns.filter((t) => t.n < turnN);
    rebuildTrackedFromTurns(s, { removedTurns, revertFiles });
    if (!s.turns.length && !(s.prunedTrackedPaths?.length)) s.todos = [];
    s.sid = '';
    s.rewindCarry = s.msgs.length > 0;
    s.pendingPlan = null;
    s.pendingApproval = null;
    s.pendingQuestion = null;
    s.status = 'idle';
    delete s.disconnectReason;
    delete s.pendingRewind;
    if (newUndo) s.undo = newUndo;
    if (draftText !== undefined) s.draft = draftText;
    bumpUpd(s);
    return removedTurns.map((t) => t.n);
  }

  async function promoteUndoRefSafely(s, tempTag, commitSha) {
    if (!tempTag || !commitSha) return null;
    try {
      if (isNodeSession(s)) {
        await nodeAct(s, 'rewind-ref-promote', { tempTag, commit: commitSha }, { flag: 'codeSafeRewind2' });
      } else {
        await codeView.promoteUndoRef(s.cwd, s.id, tempTag, commitSha, { ...gitOf(s) });
      }
      if (s.undo) {
        const prevRefTag = s.undo.refTag;
        const prevRefPending = s.undo.refPending;
        delete s.undo.refTag;
        delete s.undo.refPending;
        await saveSessionAsync(s, ['undo', 'upd']).catch(() => {
          // 引用已就绪，只是整理标记没存上：内存退回和磁盘一致（留着标记不影响找回，找回时会顺手清临时引用）
          if (prevRefTag !== undefined) s.undo.refTag = prevRefTag;
          if (prevRefPending !== undefined) s.undo.refPending = prevRefPending;
        });
      }
      return null;
    } catch (promoteErr) {
      const errMsg = String(promoteErr?.message || '存底引用切换失败');
      if (s.undo) {
        const prevRefTag = s.undo.refTag;
        const prevRefPending = s.undo.refPending;
        s.undo.refTag = tempTag;
        s.undo.refPending = { tempTag, commit: commitSha, error: errMsg };
        await saveSessionAsync(s, ['undo', 'upd']).catch(() => {
          // 没存上就退回内存，和磁盘一致；回包里照样带重试信息，临时引用留着
          if (prevRefTag === undefined) delete s.undo.refTag; else s.undo.refTag = prevRefTag;
          if (prevRefPending === undefined) delete s.undo.refPending; else s.undo.refPending = prevRefPending;
        });
      }
      return {
        warning: '已经撤回完成，存底引用整理失败',
        refFinalizeFailed: true,
        refRetry: { tempTag, commit: commitSha, error: errMsg },
      };
    }
  }

  async function rewindPreview(s, params) {
    const targetTurn = locateTurnForMsg(s, params);
    const removedMsgs = s.msgs.filter((m) => m.n >= targetTurn.userMsgN).length;
    const removedTurns = s.turns.filter((t) => t.n >= targetTurn.n).length;
    if (isNodeSession(s)) {
      if (nodeSafeRewindReady(s)) {
        const preview = await nodeAct(s, 'rewind-preview', {
          session: nodeSessionState(s, { includeRewindMeta: true }),
          turn: targetTurn.n,
        }, { flag: 'codeSafeRewind2' });
        return { turn: targetTurn.n, userMsgN: targetTurn.userMsgN, removedMsgs, removedTurns, ...preview };
      }
      return {
        turn: targetTurn.n,
        userMsgN: targetTurn.userMsgN,
        removedMsgs,
        removedTurns,
        isGit: Boolean(s.isGit),
        canRevert: false,
        hint: nodeFlag(s, 'codeSnapshot')
          ? '节点版本旧，只能退回对话记录'
          : '节点会话暂不支持按快照退回文件，仅可退回对话记录（传 revertFiles: false）',
        files: [],
        conflicts: [],
      };
    }
    const preview = await codeView.previewRewind(s.cwd, s, targetTurn.n, { ...gitOf(s), redact, platformName });
    return {
      turn: targetTurn.n,
      userMsgN: targetTurn.userMsgN,
      removedMsgs,
      removedTurns,
      ...preview,
    };
  }

  // 本机与节点共用安全撤回核心（已在目录锁内调用，且外层已重新核对 expectUpd 与运行锁）
  async function executeSafeRewindCore(s, { targetTurn, revertFiles, overwrite, actionKind, editText }) {
    const isNode = isNodeSession(s);
    const removedTurnNumsPlanned = s.turns.filter((t) => t.n >= targetTurn.n).map((t) => t.n);

    if (!revertFiles) {
      const prevSnap = snapshotSessionRewindFields(s);
      applyTruncationToSession(s, { turnN: targetTurn.n, userMsgN: targetTurn.userMsgN, revertFiles: false });
      try {
        await saveSessionAsync(s);
      } catch (saveErr) {
        restoreSessionRewindFields(s, prevSnap); // 存盘失败：内存退回截断前，和磁盘一致
        throw saveErr;
      }
      if (!isNode) {
        await codeView.cleanupTurnRefs(s.cwd, s.id, removedTurnNumsPlanned, { ...gitOf(s) }).catch(() => { /* 引用可能已不存在 */ });
      } else if (nodeFlag(s, 'codeSnapshot') && removedTurnNumsPlanned.length) {
        await nodeAct(s, 'refs-clean', { turns: removedTurnNumsPlanned }).catch(() => { /* 节点上的旧引用留着不影响 */ });
      }
      return { restoredFiles: null, kept: null, undoView: null, refWarning: null };
    }

    const cleanOverwrite = Array.isArray(overwrite) ? overwrite.filter((p) => typeof p === 'string' && p) : [];
    if (cleanOverwrite.length > codeView.MAX_REWIND_FILES) {
      throw fault(400, `强行退回清单超过上限（最多 ${codeView.MAX_REWIND_FILES} 个文件）`);
    }

    if (!isNode) {
      if (!await codeView.isGitRepo(s.cwd, { ...gitOf(s) })) {
        throw fault(400, '不是 git 仓库，git init 后才能撤销');
      }
      let execRes;
      try {
        execRes = await codeView.executeRewind(s.cwd, s, targetTurn.n, {
          sessionId: s.id,
          overwrite: cleanOverwrite,
          ...gitOf(s),
          platformName,
        });
      } catch (err) {
        if (err?.rollback && err.rollback.ok === false && Array.isArray(err.unrolledFiles) && err.unrolledFiles.length && err.undoCommit) {
          const after = Object.create(null);
          const before = Object.create(null);
          for (const u of err.unrolledFiles) {
            Object.defineProperty(after, u.path, { value: u.afterState, enumerable: true, writable: true, configurable: true });
            Object.defineProperty(before, u.path, { value: u.beforeState, enumerable: true, writable: true, configurable: true });
          }
          const prevUndoSnap = snapshotSessionRewindFields(s);
          s.undo = buildUndoRecord(s, {
            commit: err.undoCommit,
            files: err.unrolledFiles.map((u) => u.path),
            after,
            before,
            realCwd: err.realCwd,
            tempTag: err.tempTag,
          });
          bumpUpd(s);
          try {
            await saveSessionAsync(s);
          } catch {
            // 找回入口没存上：内存退回存盘前，不提升存底引用，临时引用留着（存底内容还在仓库里）
            restoreSessionRewindFields(s, prevUndoSnap);
            throw fault(err.status || 500, (err.message || '撤回写入失败') + '；找回记录也没存上，存底留在临时引用 ' + err.tempTag, {
              rollback: err.rollback,
              undoSaveFailed: true,
              refRetry: { tempTag: err.tempTag, commit: err.undoCommit },
            });
          }
          await promoteUndoRefSafely(s, err.tempTag, err.undoCommit);
          throw fault(err.status || 500, err.message || '撤回写入失败', {
            rollback: err.rollback,
            undo: publicUndo(s.undo),
          });
        }
        if (err?.tempTag) {
          await codeView.discardTempRef(s.cwd, s.id, err.tempTag, err.undoCommit || '', { ...gitOf(s) }).catch(() => { /* 临时引用已清理 */ });
        }
        throw fault(err?.status || 500, err?.message || '撤回失败', {
          ...(err?.code && { code: err.code }),
          ...(err?.rollback && { rollback: err.rollback }),
        });
      }

      const writtenFiles = execRes.files || [];
      const newUndo = writtenFiles.length
        ? buildUndoRecord(s, {
          commit: execRes.undoCommit,
          files: writtenFiles.map((f) => f.path),
          after: execRes.after,
          before: execRes.before,
          realCwd: execRes.realCwd,
          tempTag: execRes.tempTag,
        })
        : null;
      const prevSnap = snapshotSessionRewindFields(s);
      const removedTurnNums = applyTruncationToSession(s, {
        turnN: targetTurn.n,
        userMsgN: targetTurn.userMsgN,
        revertFiles: true,
        newUndo,
      });
      try {
        await saveSessionAsync(s);
      } catch (saveErr) {
        restoreSessionRewindFields(s, prevSnap);
        if (writtenFiles.length) {
          const rb = await codeView.rollbackRewindFiles(s.cwd, execRes.undoCommit, writtenFiles, { ...gitOf(s), platformName });
          if (rb.rollback.ok) {
            if (execRes.tempTag) await codeView.discardTempRef(s.cwd, s.id, execRes.tempTag, execRes.undoCommit, { ...gitOf(s) });
            throw fault(saveErr?.status || 500, saveErr?.message || '保存会话失败，文件已回滚', { rollback: rb.rollback });
          }
          const after = Object.create(null);
          const before = Object.create(null);
          for (const u of rb.unrolled) {
            Object.defineProperty(after, u.path, { value: u.afterState, enumerable: true, writable: true, configurable: true });
            Object.defineProperty(before, u.path, { value: u.beforeState, enumerable: true, writable: true, configurable: true });
          }
          s.undo = buildUndoRecord(s, {
            commit: execRes.undoCommit,
            files: rb.unrolled.map((u) => u.path),
            after,
            before,
            realCwd: execRes.realCwd,
            tempTag: execRes.tempTag,
          });
          bumpUpd(s);
          try {
            await saveSessionAsync(s);
          } catch {
            // 再次存盘也失败：内存退回存盘前（对话没截、没有新的找回记录），临时引用留着
            restoreSessionRewindFields(s, prevSnap);
            throw fault(saveErr?.status || 500, (saveErr?.message || '保存会话失败') + '；部分文件未能回滚，找回记录也没存上，存底留在临时引用 ' + execRes.tempTag, {
              rollback: rb.rollback,
              undoSaveFailed: true,
              refRetry: { tempTag: execRes.tempTag, commit: execRes.undoCommit },
            });
          }
          throw fault(saveErr?.status || 500, saveErr?.message || '保存会话失败，部分文件未能回滚', {
            rollback: rb.rollback,
            undo: publicUndo(s.undo),
          });
        }
        throw saveErr;
      }

      let refWarning = null;
      if (newUndo && execRes.tempTag) {
        refWarning = await promoteUndoRefSafely(s, execRes.tempTag, execRes.undoCommit);
      } else if (execRes.tempTag) {
        await codeView.discardTempRef(s.cwd, s.id, execRes.tempTag, execRes.undoCommit, { ...gitOf(s) });
      }
      await codeView.cleanupTurnRefs(s.cwd, s.id, removedTurnNums, { ...gitOf(s) }).catch(() => { /* 引用可能已不存在 */ });
      return {
        restoredFiles: writtenFiles.map((f) => ({ path: f.path, action: f.action })),
        kept: execRes.kept || [],
        undoView: publicUndo(newUndo),
        refWarning,
      };
    }

    // ---- 节点会话两阶段安全撤回（无节点台账：先 prepare 拿计划并拍存底 → 控制面落盘 pendingRewind → 再 apply）----
    const rawPrep = await nodeAct(s, 'rewind-prepare', {
      session: nodeSessionState(s, { includeRewindMeta: true }),
      turn: targetTurn.n,
      overwrite: cleanOverwrite,
    }, { flag: 'codeSafeRewind2' });
    const prep = validatePrepareReply(rawPrep, targetTurn.startCommit || '');
    if (!prep) {
      throw fault(502, '节点返回的撤回计划格式异常，未改动任何文件');
    }

    if (!prep.items.length) {
      const removedTurnNums = applyTruncationToSession(s, {
        turnN: targetTurn.n,
        userMsgN: targetTurn.userMsgN,
        revertFiles: true,
        newUndo: null,
      });
      await saveSessionAsync(s);
      if (removedTurnNums.length) {
        await nodeAct(s, 'refs-clean', { turns: removedTurnNums }).catch(() => { /* 旧引用留着不影响 */ });
      }
      return { restoredFiles: [], kept: prep.kept, undoView: null, refWarning: null };
    }

    // 发 rewind-apply 之前先将完整计划与「进行中」标记落盘
    const pending = {
      action: actionKind,
      status: 'in_progress',
      startedAt: now(),
      reason: '',
      turn: targetTurn.n,
      userMsgN: targetTurn.userMsgN,
      removedTurnNums: removedTurnNumsPlanned,
      targetCommit: prep.targetCommit,
      undoCommit: prep.undoCommit,
      tempTag: prep.tempTag,
      realCwd: prep.realCwd,
      node: s.node,
      project: s.project,
      subdir: s.subdir || '',
      forkId: s.forkId || '',
      items: prep.items,
      plannedKept: prep.kept,
      ...(actionKind === 'edit-restart' && typeof editText === 'string' && { editText }),
    };
    const prevBeforePending = snapshotSessionRewindFields(s);
    s.pendingRewind = pending;
    bumpUpd(s);
    try {
      await saveSessionAsync(s);
    } catch (savePendingErr) {
      restoreSessionRewindFields(s, prevBeforePending);
      await nodeAct(s, 'rewind-ref-discard', { tag: prep.tempTag, commit: prep.undoCommit }, { flag: 'codeSafeRewind2' }).catch(() => { /* 尽力清理临时引用 */ });
      throw savePendingErr;
    }

    let rawApply;
    try {
      rawApply = await nodeAct(s, 'rewind-apply', {
        targetCommit: pending.targetCommit,
        undoCommit: pending.undoCommit,
        tempTag: pending.tempTag,
        realCwd: pending.realCwd,
        items: pending.items,
      }, { flag: 'codeSafeRewind2' });
    } catch (err) {
      if (err?.fromNode === true && err.rollback && typeof err.rollback === 'object' && !Array.isArray(err.rollback)) {
        if (err.rollback.ok === true) {
          delete s.pendingRewind;
          bumpUpd(s);
          await saveSessionAsync(s).catch(() => { /* 尽力清除进行中 */ });
          await nodeAct(s, 'rewind-ref-discard', { tag: pending.tempTag, commit: pending.undoCommit }, { flag: 'codeSafeRewind2' }).catch(() => { /* 临时引用已清理 */ });
          throw fault(err.status || 500, err.message || '节点撤回失败，已回滚', { rollback: err.rollback });
        }
        // 节点回滚未完全成功：保留未退回文件的存底入口供用户再点找回
        const plannedByPath = new Map(pending.items.map((it) => [it.path, it]));
        const restoredSet = new Set(Array.isArray(err.rollback.restored) ? err.rollback.restored : []);
        let unrolledPaths = [];
        if (Array.isArray(err.unrolledFiles) && err.unrolledFiles.length) {
          unrolledPaths = [...new Set(err.unrolledFiles.map((u) => (typeof u === 'string' ? u : u?.path)).filter((p) => typeof p === 'string' && plannedByPath.has(p)))];
        }
        if (!unrolledPaths.length) {
          unrolledPaths = pending.items.map((it) => it.path).filter((p) => !restoredSet.has(p));
        }
        const after = Object.create(null);
        const before = Object.create(null);
        for (const p of unrolledPaths) {
          const it = plannedByPath.get(p);
          Object.defineProperty(after, p, { value: it.targetState, enumerable: true, writable: true, configurable: true });
          Object.defineProperty(before, p, { value: it.expectedState, enumerable: true, writable: true, configurable: true });
        }
        s.undo = buildUndoRecord(s, {
          commit: pending.undoCommit,
          files: unrolledPaths,
          after,
          before,
          realCwd: pending.realCwd,
          tempTag: pending.tempTag,
        });
        delete s.pendingRewind;
        bumpUpd(s);
        await saveSessionAsync(s).catch(() => { /* 尽量保存找回入口 */ });
        await promoteUndoRefSafely(s, pending.tempTag, pending.undoCommit);
        throw fault(err.status || 500, err.message || '节点撤回失败，部分文件未能回滚', {
          rollback: err.rollback,
          undo: publicUndo(s.undo),
        });
      }
      if (err?.fromNode === true && [400, 403, 404, 409].includes(err.status) && !err.rollback) {
        delete s.pendingRewind;
        bumpUpd(s);
        await saveSessionAsync(s).catch(() => { /* 尽力清除进行中 */ });
        await nodeAct(s, 'rewind-ref-discard', { tag: pending.tempTag, commit: pending.undoCommit }, { flag: 'codeSafeRewind2' }).catch(() => { /* 临时引用已清理 */ });
        throw err;
      }
      pending.status = 'unknown';
      pending.reason = String(err?.message || '节点未返回结果，结果未知').slice(0, 300);
      pending.updatedAt = now();
      bumpUpd(s);
      await saveSessionAsync(s).catch(() => { /* pendingRewind 已在发请求前落盘 */ });
      throw fault(err?.status === 504 ? 504 : err?.status === 503 ? 503 : 502, '撤回结果未知，请点击「核对」查看节点上的实际文件状态', {
        code: 'REWIND_RESULT_UNKNOWN',
        pendingRewind: publicPendingRewind(pending),
      });
    }

    const applied = validateApplyReply(rawApply, pending);
    if (!applied) {
      pending.status = 'unknown';
      pending.reason = '节点返回内容不符合计划，结果未知，请点击核对';
      pending.updatedAt = now();
      bumpUpd(s);
      await saveSessionAsync(s).catch(() => { /* pendingRewind 已在发请求前落盘 */ });
      throw fault(502, '节点返回内容异常，撤回结果未知，请点击「核对」确认', {
        code: 'REWIND_RESULT_UNKNOWN',
        pendingRewind: publicPendingRewind(pending),
      });
    }

    const after = Object.create(null);
    const before = Object.create(null);
    for (const f of applied.files) {
      Object.defineProperty(after, f.path, { value: f.afterState, enumerable: true, writable: true, configurable: true });
      Object.defineProperty(before, f.path, { value: f.beforeState, enumerable: true, writable: true, configurable: true });
    }
    const newUndo = applied.files.length
      ? buildUndoRecord(s, {
        commit: pending.undoCommit,
        files: applied.files.map((f) => f.path),
        after,
        before,
        realCwd: pending.realCwd,
        tempTag: pending.tempTag,
      })
      : null;

    const prevBeforeCommit = snapshotSessionRewindFields(s);
    const removedTurnNums = applyTruncationToSession(s, {
      turnN: pending.turn,
      userMsgN: pending.userMsgN,
      revertFiles: true,
      newUndo,
    });
    try {
      await saveSessionAsync(s);
    } catch (saveErr) {
      restoreSessionRewindFields(s, prevBeforeCommit);
      if (s.pendingRewind) {
        s.pendingRewind.status = 'unknown';
        s.pendingRewind.reason = '会话保存失败，节点文件可能已退回，请点击核对';
        s.pendingRewind.updatedAt = now();
      }
      throw fault(saveErr?.status || 500, saveErr?.message || '保存会话失败，请点击核对确认节点状态', {
        code: 'REWIND_RESULT_UNKNOWN',
        ...(s.pendingRewind && { pendingRewind: publicPendingRewind(s.pendingRewind) }),
      });
    }

    let refWarning = null;
    if (newUndo) {
      refWarning = await promoteUndoRefSafely(s, pending.tempTag, pending.undoCommit);
    } else {
      await nodeAct(s, 'rewind-ref-discard', { tag: pending.tempTag, commit: pending.undoCommit }, { flag: 'codeSafeRewind2' }).catch(() => { /* 临时引用已清理 */ });
    }
    if (removedTurnNums.length) {
      await nodeAct(s, 'refs-clean', { turns: removedTurnNums }).catch(() => { /* 节点上的旧引用留着不影响 */ });
    }
    return {
      restoredFiles: applied.files.map((f) => ({ path: f.path, action: f.action })),
      kept: [...pending.plannedKept, ...applied.kept],
      undoView: publicUndo(newUndo),
      refWarning,
    };
  }

  async function rewindSession(s, { msgN, turn, revertFiles = true, overwrite, expectUpd } = {}) {
    assertNoPendingRewind(s);
    if (s.running || runs.has(s.id)) throw fault(409, '请先停止当前回复再回到这里');
    if (termBusy(s)) throw fault(409, '请先关闭终端窗口（节点终端点「聊完了，补回来」）');
    const isNode = isNodeSession(s);
    if (isNode && revertFiles && !nodeSnapReady(s)) {
      throw fault(501, '这个节点会话没有按轮快照（节点版本旧或不是 git 仓库）；如需仅退回对话记录，请传 revertFiles: false', { code: 'NODE_SNAPSHOT_UNSUPPORTED' });
    }
    if (isNode && revertFiles && !nodeSafeRewindReady(s)) {
      throw fault(501, '节点版本旧，只能退回对话记录（传 revertFiles: false 仅退回对话）', { code: 'NODE_SAFE_REWIND_UNSUPPORTED' });
    }
    return withSessionDirLock(s, async () => {
      if (sessions.get(s.id) !== s) throw fault(404, '会话已删除');
      if (staleUpd(s, expectUpd)) throw fault(409, '会话已有新内容，请刷新后重新核对');
      assertNoPendingRewind(s);
      if (s.running || runs.has(s.id)) throw fault(409, '请先停止当前回复再回到这里');
      if (termBusy(s)) throw fault(409, '请先关闭终端窗口（节点终端点「聊完了，补回来」）');
      const targetTurn = locateTurnForMsg(s, { msgN, turn });
      const lock = { locking: true, kind: 'rewind' };
      runs.set(s.id, lock);
      driver.cancelContextProbe(s.id);
      try {
        const res = await executeSafeRewindCore(s, {
          targetTurn,
          revertFiles,
          overwrite,
          actionKind: 'rewind',
        });
        return {
          ok: true,
          session: sessionDetail(s),
          ...(res.restoredFiles && { restoredFiles: res.restoredFiles }),
          ...(res.kept && { kept: res.kept }),
          ...(res.undoView && { undo: res.undoView }),
          ...(res.refWarning && res.refWarning),
        };
      } finally {
        if (runs.get(s.id) === lock) runs.delete(s.id);
      }
    });
  }

  async function editRestartSession(s, { msgN, turn, text, revertFiles = true, overwrite, expectUpd } = {}, grant) {
    assertNoPendingRewind(s);
    if (s.running || runs.has(s.id)) throw fault(409, '请先停止当前回复再编辑重来');
    if (termBusy(s)) throw fault(409, '请先关闭终端窗口（节点终端点「聊完了，补回来」）');
    const edited = redact(String(text || '').trim());
    if (!edited) throw fault(400, '编辑后的消息不能为空');
    if (edited.length > MAX_TEXT_LEN) throw fault(400, '消息太长');

    const isNode = isNodeSession(s);
    if (isNode) {
      if (revertFiles && !nodeSnapReady(s)) {
        throw fault(501, '这个节点会话没有按轮快照（节点版本旧或不是 git 仓库）；如需仅编辑重来对话，请传 revertFiles: false', { code: 'NODE_SNAPSHOT_UNSUPPORTED' });
      }
      if (revertFiles && !nodeSafeRewindReady(s)) {
        throw fault(501, '节点版本旧，只能退回对话记录（传 revertFiles: false 仅编辑重来对话）', { code: 'NODE_SAFE_REWIND_UNSUPPORTED' });
      }
      const nodeInfo = findNodeInfo(s.node);
      if (!nodeInfo) throw fault(404, '节点未登记：' + s.node);
      if (!nodeInfo.codeSession) throw fault(501, '节点版本太旧，暂不支持在节点上运行 Code 会话', { code: 'NODE_CODE_UNSUPPORTED' });
      if (!isNodeOnline(s.node)) throw fault(409, '节点 ' + s.node + ' 不在线，等节点上线后再发送', { code: 'NODE_OFFLINE' });
      validateNodePermMode(nodeInfo, s.executor, s.permMode);
    } else {
      if (!dirExists(s.cwd)) throw fault(409, '工作目录不在了，只能查看历史记录');
      await driver.ensurePermProbed(s.executor);
      driver.validatePermMode(s.executor, s.permMode);
      const binInfo = driver.resolveBinInfo(s.executor);
      if (!binInfo.bin) {
        throw fault(400, binInfo.reason || `本机未找到 ${DRIVERS[s.executor].name} CLI，请先安装并登录`);
      }
    }

    let accountClaimed = false;
    let claimedSlot = '';
    const job = { id: s.id, executor: s.executor, account: s.slot && s.slot !== 'default' ? s.slot : '', model: s.pick || '' };
    let truncated = false;
    let rewindOut = null;
    try {
      await withSessionDirLock(s, async () => {
        if (sessions.get(s.id) !== s) throw fault(404, '会话已删除');
        if (staleUpd(s, expectUpd)) throw fault(409, '会话已有新内容，请刷新后重新核对');
        assertNoPendingRewind(s);
        if (s.running || runs.has(s.id)) throw fault(409, '请先停止当前回复再编辑重来');
        if (termBusy(s)) throw fault(409, '请先关闭终端窗口（节点终端点「聊完了，补回来」）');
        const targetTurn = locateTurnForMsg(s, { msgN, turn });
        const lock = { locking: true, kind: 'edit-restart' };
        runs.set(s.id, lock);
        driver.cancelContextProbe(s.id);
        try {
          if (!isNode && accounts) {
            const picked = await accounts.select(job, { claim: true, current: s.slot, keep: true, stale: INTERACTIVE_STALE_MS });
            if (picked && !picked.slot) throw fault(429, picked.reason || '没有可用账号');
            accountClaimed = true;
            claimedSlot = picked?.slot || '';
          }
          rewindOut = await executeSafeRewindCore(s, {
            targetTurn,
            revertFiles,
            overwrite,
            actionKind: 'edit-restart',
            editText: edited,
          });
          truncated = true;
        } finally {
          if (runs.get(s.id) === lock) runs.delete(s.id);
        }
      });

      const handedClaim = accountClaimed;
      accountClaimed = false;
      const brief = await send({ id: s.id, text: edited }, s, { grant, preclaimed: { job, claimed: handedClaim, slot: claimedSlot } });
      return {
        ok: true,
        session: brief,
        ...(rewindOut?.restoredFiles && { restoredFiles: rewindOut.restoredFiles }),
        ...(rewindOut?.kept && { kept: rewindOut.kept }),
        ...(rewindOut?.undoView && { undo: rewindOut.undoView }),
        ...(rewindOut?.refWarning && rewindOut.refWarning),
      };
    } catch (err) {
      if (accountClaimed && accounts) {
        await accounts.finish(job, false).catch(() => { /* 释放预占账号 */ });
      }
      if (truncated) {
        s.draft = edited;
        bumpUpd(s);
        await saveSessionAsync(s, ['draft', 'upd']).catch(() => { /* 保留内存草稿 */ });
        err.draft = edited;
      }
      throw err;
    }
  }

  async function rewindUndoSession(s, { expectUpd } = {}) {
    assertNoPendingRewind(s);
    if (s.running || runs.has(s.id)) throw fault(409, '请先停止当前回复再找回文件');
    if (termBusy(s)) throw fault(409, '请先关闭终端窗口（节点终端点「聊完了，补回来」）');
    const isNode = isNodeSession(s);
    if (isNode && !nodeSafeRewindReady(s)) {
      throw fault(501, '节点版本旧，不支持自动找回撤回前的文件', { code: 'NODE_SAFE_REWIND_UNSUPPORTED' });
    }
    return withSessionDirLock(s, async () => {
      if (sessions.get(s.id) !== s) throw fault(404, '会话已删除');
      if (staleUpd(s, expectUpd)) throw fault(409, '会话已有新内容，请刷新后重新核对');
      assertNoPendingRewind(s);
      if (s.running || runs.has(s.id)) throw fault(409, '请先停止当前回复再找回文件');
      if (termBusy(s)) throw fault(409, '请先关闭终端窗口（节点终端点「聊完了，补回来」）');
      assertValidUndoOwnership(s, s.undo);
      const undoRecord = s.undo;
      const lock = { locking: true, kind: 'rewind-undo' };
      runs.set(s.id, lock);
      try {
        let res;
        if (isNode) {
          const raw = await nodeAct(s, 'rewind-undo', { undo: undoRecord }, { flag: 'codeSafeRewind2' });
          const valid = validateUndoReply(raw, undoRecord);
          if (!valid) throw fault(502, '节点找回回包异常，保留存底以便重试');
          res = valid;
        } else {
          res = await codeView.undoRewind(s.cwd, undoRecord, { sessionId: s.id, ...gitOf(s), platformName });
        }
        const tempTagToClean = undoRecord.refPending?.tempTag || undoRecord.refTag || '';
        const commitToClean = undoRecord.commit;
        const prevSnap = snapshotSessionRewindFields(s);
        delete s.undo;
        bumpUpd(s);
        try {
          await saveSessionAsync(s);
        } catch (saveErr) {
          // 文件已经找回，但会话没存上：内存退回存盘前（找回记录还在，和磁盘一致），存底引用不清
          restoreSessionRewindFields(s, prevSnap);
          throw fault(saveErr?.status || 500, '文件已经找回，但会话保存失败：' + (saveErr?.message || '写盘出错'), {
            restoredFiles: res.files || [],
            kept: res.kept || [],
          });
        }
        if (isNode) {
          await nodeAct(s, 'rewind-ref-discard', { tag: 'undo', commit: commitToClean }, { flag: 'codeSafeRewind2' }).catch(() => { /* 存底引用已清理 */ });
          if (tempTagToClean && tempTagToClean !== 'undo') {
            await nodeAct(s, 'rewind-ref-discard', { tag: tempTagToClean, commit: commitToClean }, { flag: 'codeSafeRewind2' }).catch(() => { /* 临时引用已清理 */ });
          }
        } else {
          await codeView.discardTempRef(s.cwd, s.id, 'undo', commitToClean, { ...gitOf(s) }).catch(() => { /* 存底引用已清理 */ });
          if (tempTagToClean && tempTagToClean !== 'undo') {
            await codeView.discardTempRef(s.cwd, s.id, tempTagToClean, commitToClean, { ...gitOf(s) }).catch(() => { /* 临时引用已清理 */ });
          }
        }
        return {
          ok: true,
          session: sessionDetail(s),
          restoredFiles: res.files || [],
          kept: res.kept || [],
        };
      } finally {
        if (runs.get(s.id) === lock) runs.delete(s.id);
      }
    });
  }

  // 节点撤回结果未知时的只读核对（电脑和手机都能点）：按存下的计划让节点报每个文件当前状态
  async function rewindCheckSession(s, { expectUpd } = {}) {
    if (!s.pendingRewind) throw fault(409, '当前没有待核对的撤回操作');
    if (s.running || runs.has(s.id)) throw fault(409, '请先停止当前操作再核对');
    if (!isNodeSession(s)) throw fault(400, '只有节点会话需要核对');
    return withSessionDirLock(s, async () => {
      if (sessions.get(s.id) !== s) throw fault(404, '会话已删除');
      if (staleUpd(s, expectUpd)) throw fault(409, '会话已有新内容，请刷新后重新核对');
      const pending = s.pendingRewind;
      if (!pending) throw fault(409, '当前没有待核对的撤回操作');
      if (!isNodeOnline(s.node)) {
        throw fault(503, '节点不在线，上线后再点核对', {
          code: 'NODE_OFFLINE',
          pendingRewind: publicPendingRewind(pending),
        });
      }
      const lock = { locking: true, kind: 'rewind-check' };
      runs.set(s.id, lock);
      try {
        let raw;
        try {
          raw = await nodeAct(s, 'rewind-inspect', {
            realCwd: pending.realCwd,
            paths: pending.items.map((it) => it.path),
          }, { flag: 'codeSafeRewind2' });
        } catch (err) {
          if (!isNodeOnline(s.node) || err?.status === 409 && /不在线/.test(err.message || '')) {
            throw fault(503, '节点不在线，上线后再点核对', {
              code: 'NODE_OFFLINE',
              pendingRewind: publicPendingRewind(pending),
            });
          }
          throw fault(err?.status === 504 ? 504 : 502, err?.message || '核对失败，请稍后重试', {
            pendingRewind: publicPendingRewind(pending),
          });
        }
        const states = validateInspectReply(raw, pending);
        if (!states) {
          throw fault(502, '节点核对返回内容异常，锁未解除，请重试', {
            pendingRewind: publicPendingRewind(pending),
          });
        }

        const nodeWin32 = findNodeInfo(s.node)?.platform === 'win32';
        const atTarget = [];
        const atExpected = [];
        const other = [];
        for (const item of pending.items) {
          const cur = states[item.path];
          if (codeView.sameWorkState(cur, item.targetState, { win32: nodeWin32 })) atTarget.push(item);
          else if (codeView.sameWorkState(cur, item.expectedState, { win32: nodeWin32 })) atExpected.push(item);
          else other.push(item);
        }

        // 全部等于计划时状态 → 当作没做：清「进行中」，会话照旧不截
        if (pending.items.length > 0 && atExpected.length === pending.items.length) {
          delete s.pendingRewind;
          bumpUpd(s);
          await saveSessionAsync(s);
          await nodeAct(s, 'rewind-ref-discard', { tag: pending.tempTag, commit: pending.undoCommit }, { flag: 'codeSafeRewind2' }).catch(() => { /* 临时引用已清理 */ });
          return {
            ok: true,
            outcome: 'not_applied',
            session: sessionDetail(s),
            restoredFiles: [],
            kept: [],
          };
        }

        // 全部等于目标 或 混着 → 当作完成（混着时把没到目标的文件如实列出，不需要回滚）
        const isAllApplied = atTarget.length === pending.items.length;
        const outcome = isAllApplied ? 'applied' : 'mixed';
        const restoredFiles = atTarget.map((it) => ({
          path: it.path,
          action: it.targetState.type === 'absent' ? 'deleted' : 'restored',
        }));
        const notReachedKept = [
          ...atExpected.map((it) => ({ path: it.path, why: '核对时仍为撤回前状态，未改动' })),
          ...other.map((it) => ({ path: it.path, why: '核对时已被别处改过' })),
        ];
        const after = Object.create(null);
        const before = Object.create(null);
        for (const it of atTarget) {
          Object.defineProperty(after, it.path, { value: it.targetState, enumerable: true, writable: true, configurable: true });
          Object.defineProperty(before, it.path, { value: it.expectedState, enumerable: true, writable: true, configurable: true });
        }
        const newUndo = atTarget.length
          ? buildUndoRecord(s, {
            commit: pending.undoCommit,
            files: atTarget.map((it) => it.path),
            after,
            before,
            realCwd: pending.realCwd,
            tempTag: pending.tempTag,
          })
          : null;

        const removedTurnNums = applyTruncationToSession(s, {
          turnN: pending.turn,
          userMsgN: pending.userMsgN,
          revertFiles: true,
          newUndo,
          ...(pending.action === 'edit-restart' && typeof pending.editText === 'string' && { draftText: pending.editText }),
        });
        await saveSessionAsync(s);

        let refWarning = null;
        if (newUndo) {
          refWarning = await promoteUndoRefSafely(s, pending.tempTag, pending.undoCommit);
        } else {
          await nodeAct(s, 'rewind-ref-discard', { tag: pending.tempTag, commit: pending.undoCommit }, { flag: 'codeSafeRewind2' }).catch(() => { /* 临时引用已清理 */ });
        }
        if (removedTurnNums.length) {
          await nodeAct(s, 'refs-clean', { turns: removedTurnNums }).catch(() => { /* 旧引用留着不影响 */ });
        }
        return {
          ok: true,
          outcome,
          session: sessionDetail(s),
          restoredFiles,
          kept: [...(pending.plannedKept || []), ...notReachedKept],
          ...(publicUndo(newUndo) && { undo: publicUndo(newUndo) }),
          ...(refWarning && refWarning),
        };
      } finally {
        if (runs.get(s.id) === lock) runs.delete(s.id);
      }
    });
  }

  // 节点永久回不来时的出路（仅电脑，二次确认）：清「进行中」，对话照旧不截
  async function rewindAbandonSession(s, { confirm, expectUpd } = {}) {
    if (confirm !== true) throw fault(400, '请二次确认后再放弃这次撤回记录（需传 confirm: true）');
    if (!s.pendingRewind) throw fault(409, '当前没有待处理的撤回记录');
    if (s.running || runs.has(s.id)) throw fault(409, '请先停止当前操作再放弃记录');
    return withSessionDirLock(s, async () => {
      if (sessions.get(s.id) !== s) throw fault(404, '会话已删除');
      if (staleUpd(s, expectUpd)) throw fault(409, '会话已有新内容，请刷新后重新核对');
      if (!s.pendingRewind) throw fault(409, '当前没有待处理的撤回记录');
      delete s.pendingRewind;
      bumpUpd(s);
      await saveSessionAsync(s);
      return {
        ok: true,
        abandoned: true,
        notice: '节点上的文件可能已经退回，请上线后自己看一眼',
        session: sessionDetail(s),
      };
    });
  }

  // ---------------------------------------------------------------- 侧边对话（复用 /btw 轻量模型通路，只读不写主会话）
  async function runSideChat(s, { q, msgN }, source) {
    const question = redact(String(q || '').trim());
    if (!question) throw fault(400, '请输入问题');
    if ([...question].length > 1000) throw fault(400, '问题不能超过 1000 字');
    if (!sideChatAsk) throw fault(503, '侧边对话轻量模型未就绪');
    const contextParts = [];
    if (msgN != null) {
      const target = s.msgs.find((m) => m.n === Number(msgN));
      if (target) contextParts.push('引用的回复：\n' + String(target.text || '').slice(0, 1200));
    }
    const recent = s.msgs.filter((m) => m.role === 'user' || m.role === 'assistant').slice(-4);
    if (recent.length) {
      contextParts.push('当前 Code 会话最近对话：\n' + recent.map((m) => (m.role === 'user' ? '用户：' : '助手：') + String(m.text || '').slice(0, 600)).join('\n'));
    }
    return sideChatAsk({
      q: question,
      context: contextParts.join('\n\n'),
      cwd: isNodeSession(s) ? undefined : s.cwd, // 节点会话的路径在节点上，不能拿到本机判断
      sessionId: s.id,
      source,
    });
  }

  // ---------------------------------------------------------------- 鉴权与路由分发
  function checkAuth(method, source) {
    if (['node', 'mcp', 'feishu'].includes(source)) {
      throw fault(403, '请在控制台窗口访问 Code 会话');
    }
    if (method !== 'GET' && source !== 'console') {
      throw fault(403, '请在控制台窗口操作 Code 会话');
    }
  }

  // ---------------------------------------------------------------- 图片附件
  // 先 POST /flow/code/attach 传原始字节（请求体上限 1 MB 装不下 base64 进 JSON），拿到 aid；发送时带 aid，
  // 收进 CONF_DIR/code-attach/<会话>/，消息里只记引用（名字 / 类型 / 大小），会话文件不变大
  const attachRoot = path.join(CONF_DIR, 'code-attach');
  const stageDir = path.join(attachRoot, '_staged');
  const stagedImages = new Map();
  const sessionAttachDir = (sid) => path.join(attachRoot, sid);
  let pendingCount = 0, pendingBytes = 0, uploads = 0, orphanCount = 0, orphanBytes = 0, capsWarmAt = 0;
  function checkStageDir() {
    if (!fs.lstatSync(attachRoot).isDirectory() || !fs.lstatSync(stageDir).isDirectory()) throw fault(500, '图片暂存目录异常');
  }
  // 重启后旧 aid 失效，未到期的文件仍占用额度。只清理本模块在暂存目录生成的普通文件。
  function sweepOrphans() {
    orphanCount = orphanBytes = 0;
    let entries;
    try {
      checkStageDir();
      entries = fs.opendirSync(stageDir);
      let e;
      while ((e = entries.readSync())) {
        if (!e.isFile() || !/^im-[0-9a-f]{16}\.(png|jpg|gif|webp)$/.test(e.name)) continue;
        const file = path.join(stageDir, e.name);
        if (stagedImages.get(e.name.split('.')[0])?.file === file) continue;
        const st = fs.lstatSync(file);
        if (!st.isFile() || st.nlink !== 1) continue;
        if (now() - st.mtimeMs >= IMG_STAGE_TTL) fs.unlinkSync(file);
        else { orphanCount++; orphanBytes += st.size; }
      }
    } catch (e) {
      if (e.code !== 'ENOENT') orphanCount = IMG_STAGE_COUNT; // 扫描失败先不收新图，下轮重试
    } finally { entries?.closeSync(); }
  }
  function purgeStaged() {
    for (const [aid, im] of stagedImages) {
      if (im.moving || now() - im.at < IMG_STAGE_TTL) continue;
      try { checkStageDir(); fs.unlinkSync(im.file); } catch (e) { if (e.code !== 'ENOENT') continue; }
      stagedImages.delete(aid);
    }
  }
  sweepOrphans();
  const stageTimer = setInterval(() => {
    purgeStaged();
    if (orphanCount && !pendingCount) sweepOrphans();
  }, 60000);
  stageTimer.unref();
  function reserveImages(count, bytes) {
    purgeStaged();
    let size = orphanBytes + pendingBytes + bytes;
    for (const im of stagedImages.values()) size += im.size;
    if (stagedImages.size + orphanCount + pendingCount + count > IMG_STAGE_COUNT || size > IMG_STAGE_BYTES) {
      throw fault(429, '暂存图片已满（最多 64 张、共 64 MB），请先发送或稍后再试');
    }
    pendingCount += count;
    pendingBytes += bytes;
    return () => { pendingCount -= count; pendingBytes -= bytes; };
  }
  function staged(aid) {
    const im = stagedImages.get(aid);
    return im && !im.moving && now() - im.at < IMG_STAGE_TTL ? im : null;
  }
  async function stageImage(buf, name) {
    if (!buf.length) throw fault(400, '图片是空的');
    if (buf.length > IMG_MAX) throw fault(413, '图片超过 5 MB，缩小后再附');
    const mime = sniffImage(buf);
    if (!mime) throw fault(400, '只能附 PNG / JPEG / GIF / WebP 图片');
    const aid = 'im-' + crypto.randomBytes(8).toString('hex');
    const file = path.join(stageDir, aid + '.' + IMG_EXT[mime]);
    const release = reserveImages(1, buf.length);
    try {
      await fsp.mkdir(stageDir, { recursive: true, mode: 0o700 });
      checkStageDir();
      const fd = await fsp.open(file, 'wx', 0o600);
      try {
        try { await fd.writeFile(buf); } finally { await fd.close(); }
      } catch (e) { await fsp.rm(file, { force: true }); throw e; }
      const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
      const im = { aid, name: redact(String(name || '图片').trim()).slice(0, 120) || '图片', mime, size: buf.length, sha256, at: now(), file };
      stagedImages.set(aid, im);
      return { aid, name: im.name, mime, size: im.size };
    } finally { release(); }
  }
  function checkImageIds(list) {
    if (list === undefined || list === null) return [];
    if (!Array.isArray(list)) throw fault(400, 'images 格式不对');
    for (const aid of list) {
      if (typeof aid !== 'string' || !IMG_AID_RE.test(aid)) throw fault(400, 'images 格式不对');
      if (!staged(aid)) throw fault(410, '图片已过期或服务重启过，请重新附上');
    }
    return [...new Set(list)];
  }
  async function moveImage(src, dest) {
    try { await fsp.rename(src, dest); }
    catch (e) {
      if (e.code !== 'EXDEV') throw e;
      await fsp.copyFile(src, dest, fs.constants.COPYFILE_EXCL);
      await fsp.rm(src, { force: true });
    }
  }
  async function takeImages(s, ids, stopped) {
    if (!ids.length) return [];
    const dir = sessionAttachDir(s.id);
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    checkImageIds(ids);
    const refs = [];
    const images = ids.map(aid => stagedImages.get(aid));
    for (const im of images) im.moving = true;
    let accepted = false;
    try {
      for (const im of images) {
        if (stopped()) return [];
        const { aid, name, mime, size, sha256 } = im;
        await moveImage(im.file, imageFile(s, im));
        refs.push({ aid, name, mime, size, sha256 });
      }
      if (stopped()) return [];
      accepted = true;
      for (const im of images) stagedImages.delete(im.aid);
      return refs;
    } finally {
      // 中止或中途读写失败，输入框仍持有原来的图片编号。把已移入会话的图片也还给这份草稿。
      if (!accepted) for (const ref of refs) {
        try { await moveImage(imageFile(s, ref), stagedImages.get(ref.aid).file); }
        catch { stagedImages.delete(ref.aid); } // 无法恢复时沿用图片过期提示
      }
      for (const im of images) delete im.moving;
    }
  }
  // 拿回输入框时先准备好全部图片，队列保存成功前原图仍归会话所有。
  async function takeQueued(s, i) {
    const item = s.queue[i], refs = item.images || [];
    if (!Array.isArray(refs) || refs.some(r => !IMG_AID_RE.test(r?.aid) || !Object.hasOwn(IMG_EXT, r.mime) ||
      !Number.isSafeInteger(r.size) || r.size < 1 || r.size > IMG_MAX)) throw fault(400, '排队图片信息有误');
    // 必须在移除消息前预留容量，否则取回失败会丢掉队列项。
    const release = refs.length ? reserveImages(refs.length, refs.reduce((n, r) => n + r.size, 0)) : () => {};
    const copies = [];
    try {
      if (refs.length) {
        await fsp.mkdir(stageDir, { recursive: true, mode: 0o700 });
        checkStageDir();
        for (const ref of refs) {
          const src = imageFile(s, ref), file = path.join(stageDir, ref.aid + '.' + IMG_EXT[ref.mime]);
          const st = await fsp.lstat(src);
          if (!st.isFile() || st.size !== ref.size) throw fault(409, '排队图片已变化，请核对后重试');
          await fsp.copyFile(src, file, fs.constants.COPYFILE_EXCL);
          copies.push({ ref, src, file });
          if ((await fsp.stat(file)).size !== ref.size) throw fault(409, '排队图片已变化，请核对后重试');
          if (process.platform !== 'win32') await fsp.chmod(file, 0o600);
        }
        if (s.queue?.[i] !== item) throw fault(409, '队列已变化，请刷新后重试');
      }
      const updated = s.upd, dirty = s._queueDirty;
      s.queue.splice(i, 1);
      s._queueDirty = true;
      s.upd = now();
      try { await saveSessionAsync(s, ['queue', 'upd']); }
      catch (e) { s.queue.splice(i, 0, item); s.upd = updated; s._queueDirty = dirty; throw e; }
    } catch (e) {
      for (const { file, ref } of copies) await fsp.rm(file, { force: true }).catch(() => { orphanCount++; orphanBytes += ref.size; });
      throw e;
    } finally { release(); }
    for (const { ref, file } of copies) stagedImages.set(ref.aid, { ...ref, at: now(), file });
    for (const { src } of copies) await fsp.rm(src, { force: true }).catch(() => { /* 随会话清理 */ });
    return refs.map(({ aid, name, mime, size }) => ({ aid, name, mime, size }));
  }
  const imageFile = (s, ref) => path.join(sessionAttachDir(s.id), ref.aid + '.' + IMG_EXT[ref.mime]);
  function removeSessionImages(sid) { fs.rm(sessionAttachDir(sid), { recursive: true, force: true }, () => {}); }

  // ---------------------------------------------------------------- §6c / 命令清单：以各家 CLI 自己报的为准
  // 按「家 + 环境 + 工作目录」缓存最近一次会话报的清单；没起过会话时 Claude 空跑探一次，Codex 读提示词文件
  const cmdCache = new Map();
  const cmdProbing = new Map();
  const CMD_PROBE_LIMIT = Math.max(1, Number(cmdProbeConcurrency) || 2);
  let cmdProbeActive = 0;
  const cmdProbeQueue = [];
  function runWithCmdProbeLimit(fn) {
    return new Promise((resolve, reject) => {
      const start = () => {
        cmdProbeActive++;
        Promise.resolve().then(fn).then(resolve, reject).finally(() => {
          cmdProbeActive--;
          const next = cmdProbeQueue.shift();
          if (next) next();
        });
      };
      if (cmdProbeActive < CMD_PROBE_LIMIT) start();
      else cmdProbeQueue.push(start);
    });
  }
  const cmdKey = (executor, env, cwd) => executor + '|' + (env || 'local') + '|' + (env && env !== 'local' ? String(cwd || '') : normCwdKey(cwd));
  function normCwdKey(cwd) {
    if (!cwd) return '';
    const r = path.resolve(String(cwd));
    return process.platform === 'win32' ? r.toLowerCase() : r;
  }
  function cacheCommands(key, row) {
    cmdCache.delete(key);
    cmdCache.set(key, row);
    if (cmdCache.size > 128) cmdCache.delete(cmdCache.keys().next().value);
  }
  function rememberCommands(s, init) {
    if (!s || !init || !Array.isArray(init.commands)) return;
    cacheCommands(cmdKey(s.executor, s.env || 'local', s.cwd), {
      commands: init.commands, termCommands: init.termCommands || [], plugins: init.plugins || [], source: 'session', at: now(),
    });
  }
  function invalidateCommands() { cmdCache.clear(); }
  function promptFileCommands(rel) {
    const dir = path.join(HOME, ...rel);
    const names = [], buf = Buffer.allocUnsafe(8192);
    let entries;
    try {
      entries = fs.opendirSync(dir);
      let e;
      while (names.length < 200 && (e = entries.readSync())) {
        if (e.isFile() && /\.md$/i.test(e.name)) names.push(e.name);
      }
    } catch { return null; }
    finally { entries?.closeSync(); }
    return names.map((n) => {
      let desc = '';
      try {
        const fd = platform.openNoFollow(path.join(dir, n), fs.constants.O_RDONLY);
        let head;
        try {
          if (!fs.fstatSync(fd).isFile()) throw Error('不是普通文件');
          head = buf.toString('utf8', 0, fs.readSync(fd, buf, 0, buf.length, 0)).slice(0, 2000);
        } finally { fs.closeSync(fd); }
        const m = /^description:\s*(.+)$/m.exec(head) || /^(?!---)(\S.*)$/m.exec(head);
        desc = m ? redact(m[1].trim()).slice(0, 200) : '';
      } catch { /* 读不了就不写说明 */ }
      return { name: 'prompts:' + n.replace(/\.md$/i, ''), ...(desc && { desc }), src: 'file' };
    });
  }
  async function listCommands(executor, env, cwd) {
    if (!DRIVERS[executor]) throw fault(400, '未知执行者');
    const key = cmdKey(executor, env, cwd);
    const hit = cmdCache.get(key);
    if (hit) return { executor, env, ...hit };
    if (env && env !== 'local') return { executor, env, commands: [], termCommands: [], source: 'none', why: '节点上的会话启动后才列出这家的命令' };
    if (DRIVERS[executor].promptsDir) {
      const rel = DRIVERS[executor].promptsDir, cmds = promptFileCommands(rel);
      return { executor, env, commands: cmds || [], termCommands: [], source: 'files', why: cmds && cmds.length ? '' : DRIVERS[executor].name + ' 没有列命令的接口，~/' + rel.join('/') + ' 里也没有提示词文件' };
    }
    if (DRIVERS[executor].protocol !== 'claude-stream') {
      return { executor, env, commands: [], termCommands: [], source: 'none', why: DRIVERS[executor].name + ' 在会话开始后才报命令清单' };
    }
    const bin = driver.resolveBinInfo(executor).bin;
    if (!bin) return { executor, env, commands: [], termCommands: [], source: 'none', why: '本机没找到 ' + DRIVERS[executor].name + ' CLI' };
    if (!cmdProbing.has(key)) {
      cmdProbing.set(key, runWithCmdProbeLimit(() => driver.probeClaudeCommands(executor, bin, cwd)).finally(() => cmdProbing.delete(key)));
    }
    const got = await cmdProbing.get(key);
    if (!got) return { executor, env, commands: [], termCommands: [], source: 'none', why: '探测 ' + DRIVERS[executor].name + ' 的命令清单没拿到结果' };
    const row = { commands: got.commands, termCommands: got.termCommands || [], plugins: got.plugins || [], source: 'probe', at: now() };
    cacheCommands(key, row);
    return { executor, env, ...row };
  }

  async function handle(p, M, q, body0, source, request = {}) {
    if (!p.startsWith('/flow/code/')) return null;
    try {
      let phone = null;
      if (source === 'phone') {
        // 只在本机配对入口使用这一身份。即使直接调会话处理器，也不能越过动作表和字段核对。
        const access = require('../local/phone-access.js');
        const raw = M === 'POST' ? await body0() : undefined;
        const safe = access.authorize(p, M, q || new URLSearchParams(), raw, {});
        body0 = () => safe;
        phone = { ...request, folderError: access.CODE_FOLDER };
        phone.check?.();
      } else checkAuth(M, source);
      if (p === '/flow/code/caps' && M === 'GET') {
        const envParam = q.get('env') || 'local';
        const parsed = parseEnvId(envParam);
        if (parsed.kind === 'node') {
          const info = findNodeInfo(parsed.node);
          if (!info) throw fault(404, '节点未登记：' + parsed.node);
          return [200, { env: parsed.env, online: isNodeOnline(parsed.node), executors: listNodeCaps(info), permModes: VALID_PERM_MODES }];
        }
        // 窗口一打开就读能力清单：顺手把各家额度读进缓存（不等、每家最多一分钟一次）。
        // 进程里还没有读数时，第一次发消息挑号要当场等额度查询（12-15 实测反重力两个号 9–12 秒）。
        const now = Date.now();
        if (accounts?.warm && now - capsWarmAt > 60e3) {
          capsWarmAt = now;
          for (const executor of require('./executor-caps.js').executorIds) accounts.warm({ id: 'caps-warm', executor, account: '', model: '' });
        }
        await driver.ensureAllProbed();
        return [200, { executors: listCaps('local'), permModes: VALID_PERM_MODES }];
      }
      // 设置页：外置存底列表（文件夹、大小、最后使用、几个会话在用）、手动删、改存放位置（F / J1；界面另做）
      if (p === '/flow/code/snap-stores' && (M === 'GET' || M === 'POST')) {
        if (phone) throw fault(403, '只能在电脑上管理存底');
        const usedBy = (id) => [...sessions.values()].filter((x) => snapStore.isExt(x?.store) && x.store.id === id);
        if (M === 'GET') {
          const stores = await snapStore.list({ dataDir: CONF_DIR });
          return [200, { root: snapStore.getRoot(CONF_DIR), defaultRoot: '<盘>:\\' + snapStore.DIR_NAME, stores: stores.map((x) => ({ ...x, sessions: usedBy(x.id).length })) }];
        }
        const b = await body0();
        if (b?.action === 'remove') {
          if (usedBy(String(b.id)).some((x) => x.running || runs.has(x.id))) throw fault(409, '有会话正在用这个存底回复，等它结束再删');
          await snapStore.remove(String(b.id || ''), { dataDir: CONF_DIR, bin: gitBin });
          return [200, { ok: true }];
        }
        if (b?.action === 'set-root') return [200, { root: snapStore.setRoot(CONF_DIR, String(b.root || '')) }];
        throw fault(400, '不支持的操作');
      }
      if (p === '/flow/code/envs' && M === 'GET') {
        return [200, listEnvs()];
      }
      if (p === '/flow/code/attach' && M === 'POST') {
        if (uploads >= 8) throw fault(429, '正在上传的图片过多，请稍后再试');
        uploads++;
        let buf;
        try { buf = await body0({ raw: IMG_MAX + 1 }); } finally { uploads--; }
        if (!Buffer.isBuffer(buf)) throw fault(400, '图片要按原始字节上传');
        return [200, await stageImage(buf, q.get('name'))];
      }
      if (p === '/flow/code/attach' && M === 'GET' && !q.get('id')) {
        const im = staged(q.get('aid') || '');
        if (!im) throw fault(404, '没有这张图片');
        let data;
        try { data = await fsp.readFile(im.file); } catch { throw fault(404, '图片文件不见了'); }
        return [200, { mime: im.mime, name: im.name, size: im.size, base64: data.toString('base64') }];
      }
      if (p === '/flow/code/attach' && M === 'GET') {
        const ss = sessions.get(q.get('id') || '');
        if (!ss) throw fault(404, '会话不存在');
        const aid = q.get('aid') || '';
        const ref = IMG_AID_RE.test(aid) && [...ss.msgs, ...(ss.queue || [])].flatMap((m) => m.images || []).find((r) => r.aid === aid);
        if (!ref) throw fault(404, '没有这张图片');
        let data;
        try { data = await fsp.readFile(imageFile(ss, ref)); } catch { throw fault(404, '图片文件不见了'); }
        return [200, { mime: ref.mime, name: ref.name, size: ref.size, base64: data.toString('base64') }];
      }
      if (p === '/flow/code/commands' && M === 'GET') {
        const sid = q.get('id');
        const ss = sid ? sessions.get(sid) : null;
        if (sid && !ss) throw fault(404, '会话不存在');
        const executor = ss ? ss.executor : String(q.get('executor') || 'claude');
        const env = ss ? (ss.env || 'local') : String(q.get('env') || 'local');
        const cwd = ss ? ss.cwd : String(q.get('cwd') || HOME);
        return [200, await listCommands(executor, env, cwd)];
      }
      if (p === '/flow/code/sessions' && M === 'GET') {
        const keyword = String(q.get('q') || '').trim().toLowerCase();
        let list = [...sessions.values()].map(s => sessionBrief(s, phone));
        if (keyword) {
          list = list.filter((b) => {
            if ((b.title || '').toLowerCase().includes(keyword)) return true;
            const full = sessions.get(b.id);
            return full?.msgs?.some((m) => String(m.text || '').toLowerCase().includes(keyword));
          });
        }
        list.sort((a, b) => (Number(b.pinned) - Number(a.pinned)) || ((b.upd || 0) - (a.upd || 0)));
        const corrupt = [...corruptFiles.entries()].map(([id, error]) => ({ id, corrupt: true, error }));
        return [200, { list, ...(phone && { phoneDirs: phoneDirs(phone) }), ...(corrupt.length && { corrupt }) }];
      }
      if (p === '/flow/code/session' && M === 'GET') {
        if (source === 'console' && q.has('startKey')) {
          const start = startups.get(q.get('startKey'));
          return [200, start ? { id: start.id, label: start.label, startedAt: start.startedAt, stopped: start.controller.signal.aborted } : {}];
        }
        const s = await loadSessionByIdAsync(q.get('id'));
        const after = Number(q.get('after')) || 0;
        const limit = Number(q.get('limit')) || 0;
        const detail = sessionDetail(s, { after, limit, phone: Boolean(phone), browser: Boolean(phone && (phone.browser || browserPhone(phone.phoneId))) });
        if (source === 'console') detail.phoneAllows = livePhoneAllows(s);
        return [200, phone || q.has('since') ? detailSince(detail, q.get('since'), detailHistory) : detail];
      }
      if (p === '/flow/code/events' && M === 'GET') {
        const s = await loadSessionByIdAsync(q.get('id'));
        const after = Number(q.get('after')) || 0;
        const box = sessionEvents.get(s.id);
        const events = box ? box.list.filter((e) => e.seq > after) : [];
        return [200, { events, lastSeq: box?.seq || 0 }];
      }
      if (p === '/flow/code/context' && M === 'GET') {
        const s = await loadSessionByIdAsync(q.get('id'));
        return [200, buildContextObj(s)];
      }
      if (p === '/flow/code/view' && M === 'GET') {
        const s = await loadSessionByIdAsync(q.get('id'));
        const scope = q.get('scope') || 'session';
        const turn = q.get('turn');
        if (isNodeSession(s)) {
          if (!['session', 'turn', 'work'].includes(scope)) throw fault(400, '查看范围无效，支持 session / turn / work');
          const visible = view => codeView.visibleCodeView(view, { prefix: s.subdir, redact });
          if (scope === 'work') {
            if (!nodes?.codeRead) throw fault(501, '当前控制面未接入节点文件读取通道', { code: 'NODE_READ_UNSUPPORTED' });
            const view = await nodes.codeRead(s.node, { kind: 'work-view', ...nodeWhere(s) });
            return [200, { ...visible(view), canRevert: false }];
          }
          const turnNum = scope === 'turn' ? Number(turn) : null;
          if (scope === 'turn') {
            if (!Number.isInteger(turnNum) || turnNum < 1) throw fault(400, '请提供有效的轮次编号');
            if (!(s.turns || []).some((t) => t.n === turnNum)) throw fault(404, '没有这一轮记录');
          }
          // 新节点有按轮快照：差异在节点上按快照算（和本机会话一样能撤销）
          if (nodeSnapReady(s)) {
            return [200, visible(await nodeAct(s, 'session-view', { session: nodeSessionState(s), scope, ...(scope === 'turn' && { turn: turnNum }) }))];
          }
          return [200, {
            scope,
            ...(scope === 'turn' && { turn: turnNum }),
            isGit: false,
            canRevert: false,
            hint: '节点会话不在远端创建按轮快照，仅展示本会话记录的改动文件清单；查看工作区实时差异请用 scope=work',
            patch: '',
            previewCut: false,
            fileList: visible({ fileList: sessionTrackedFileList(s, turnNum) }).fileList,
            sha256: '',
            commits: [],
          }];
        }
        return [200, await codeView.readSessionView(s.cwd, s, { scope, turn, ...gitOf(s), redact })];
      }
      if (p === '/flow/code/files' && M === 'GET') {
        const s = await loadSessionByIdAsync(q.get('id'));
        if (isNodeSession(s)) {
          if (!nodes?.codeRead) throw fault(501, '当前控制面未接入节点文件读取通道', { code: 'NODE_READ_UNSUPPORTED' });
          const res = await nodes.codeRead(s.node, {
            kind: 'files',
            ...nodeWhere(s),
            q: q.get('q') || '',
            ...(q.get('limit') && { limit: Number(q.get('limit')) }),
            tree: q.get('tree') === '1' || q.get('tree') === 'true',
          });
          const changedSet = new Set(s.trackedPaths || []);
          const files = (res.files || []).map((f) => ({ ...f, ...(changedSet.has(f.path) && { changed: true }) }));
          return [200, { ...res, files, changedPaths: [...changedSet] }];
        }
        const res = await codeView.listSessionFiles(s.cwd, s, {
          q: q.get('q') || '',
          limit: q.get('limit'),
          tree: q.get('tree') === '1' || q.get('tree') === 'true',
          ...gitOf(s),
        });
        return [200, res];
      }
      if (p === '/flow/code/file' && M === 'GET') {
        const s = await loadSessionByIdAsync(q.get('id'));
        if (isNodeSession(s)) {
          if (!nodes?.codeRead) throw fault(501, '当前控制面未接入节点文件读取通道', { code: 'NODE_READ_UNSUPPORTED' });
          const fileRes = await nodes.codeRead(s.node, {
            kind: 'file',
            ...nodeWhere(s),
            path: q.get('path') || '',
            ...(q.get('since') && { since: q.get('since') }),
          });
          return [200, fileRes];
        }
        const fileRes = await codeView.readSessionFile(s.cwd, q.get('path') || '', { since: q.get('since') || undefined, platformName });
        return [200, fileRes];
      }
      if (p === '/flow/code/rewind-preview' && M === 'GET') {
        const s = await loadSessionByIdAsync(q.get('id'));
        return [200, await rewindPreview(s, { msgN: q.get('msgN'), turn: q.get('turn') })];
      }
      if (p === '/flow/code/side-chat' && M === 'POST') {
        const b = await body0();
        const s = await loadSessionByIdAsync(b.id);
        return [200, await runSideChat(s, b, source)];
      }
      if (p === '/flow/code/revert' && M === 'POST') {
        const b = await body0();
        const s = await loadSessionByIdAsync(b.id);
        phone?.check?.();
        if (b.action === 'rewind-preview') return [200, await rewindPreview(s, b)];
        if (phone && !originalLocation(s)) pcOnly();
        if (phone && b.overwrite !== undefined) pcOnly();
        if (staleUpd(s, b.expectUpd)) throw fault(409, '会话已有新内容，请刷新后重新核对');
        if (b.action === 'revert-turn') {
          assertNoPendingRewind(s);
          if (isNodeSession(s) && !nodeSnapReady(s)) {
            throw fault(501, '这个节点会话没有按轮快照（节点版本旧或不是 git 仓库），请在节点上用 Git 处理', { code: 'NODE_SNAPSHOT_UNSUPPORTED' });
          }
          if (s.running || (runs.has(s.id) && !runs.get(s.id)?.dirLocked)) throw fault(409, '请先停止当前回复再撤销');
          // 负责人裁定（M2 S1 第 2 条）：按轮 / 按文件撤销不加终端占用检查；并发保护只靠会话目录锁串行
          const termGate = await undoTerminalGate(s, b, phone);
          if (termGate) return [200, termGate];
          return [200, await withSessionDirLock(s, async () => {
            if (sessions.get(s.id) !== s) throw fault(404, '会话已删除');
            if (staleUpd(s, b.expectUpd)) throw fault(409, '会话已有新内容，请刷新后重新核对');
            assertNoPendingRewind(s);
            if (s.running || runs.has(s.id)) throw fault(409, '请先停止当前回复再撤销');
            const lock = { locking: true, kind: 'revert-turn', dirLocked: true };
            runs.set(s.id, lock);
            try {
              if (isNodeSession(s)) return await nodeAct(s, 'revert-turn', { session: nodeSessionState(s), turn: Number(b.turn) });
              return await revertWithBackups(s, b.turn, () => codeView.revertTurn(s.cwd, s, b.turn, { ...gitOf(s) }));
            } finally {
              if (runs.get(s.id) === lock) runs.delete(s.id);
            }
          })];
        }
        if (b.action === 'revert-file') {
          assertNoPendingRewind(s);
          if (isNodeSession(s) && !nodeSnapReady(s)) {
            throw fault(501, '这个节点会话没有按轮快照（节点版本旧或不是 git 仓库），请在节点上用 Git 处理', { code: 'NODE_SNAPSHOT_UNSUPPORTED' });
          }
          if (s.running || (runs.has(s.id) && !runs.get(s.id)?.dirLocked)) throw fault(409, '请先停止当前回复再撤销');
          // 负责人裁定（M2 S1 第 2 条）：按轮 / 按文件撤销不加终端占用检查；并发保护只靠会话目录锁串行
          const termGate = await undoTerminalGate(s, b, phone);
          if (termGate) return [200, termGate];
          return [200, await withSessionDirLock(s, async () => {
            if (sessions.get(s.id) !== s) throw fault(404, '会话已删除');
            if (staleUpd(s, b.expectUpd)) throw fault(409, '会话已有新内容，请刷新后重新核对');
            assertNoPendingRewind(s);
            if (s.running || runs.has(s.id)) throw fault(409, '请先停止当前回复再撤销');
            const lock = { locking: true, kind: 'revert-file', dirLocked: true };
            runs.set(s.id, lock);
            try {
              let res;
              if (isNodeSession(s)) {
                const hasTurn = b.turn !== undefined && b.turn !== null && b.turn !== '';
                res = await nodeAct(s, 'revert-file', { session: nodeSessionState(s), path: String(b.path || ''), ...(hasTurn && { turn: Number(b.turn) }) });
                const t = hasTurn ? (s.turns || []).find((x) => x.n === Number(b.turn)) : null;
                if (t && Array.isArray(res?.revertedFiles)) t.revertedFiles = res.revertedFiles.filter((p) => typeof p === 'string');
                if (res) delete res.revertedFiles;
              } else if (b.turn !== undefined && b.turn !== null && b.turn !== '') {
                res = await revertWithBackups(s, b.turn, () => codeView.revertFile(s.cwd, s, b.path, { turn: b.turn, ...gitOf(s) }), String(b.path || ''));
              } else res = await codeView.revertFile(s.cwd, s, b.path, { turn: b.turn, ...gitOf(s) });
              await saveSessionAsync(s, ['turns', 'upd']).catch(() => { /* 已撤销状态落盘失败不影响回包 */ });
              return res;
            } finally {
              if (runs.get(s.id) === lock) runs.delete(s.id);
            }
          })];
        }
        if (b.action === 'rewind') {
          return [200, await rewindSession(s, b)];
        }
        if (b.action === 'rewind-undo') {
          return [200, await rewindUndoSession(s, b)];
        }
        if (b.action === 'rewind-check') {
          return [200, await rewindCheckSession(s, b)];
        }
        if (b.action === 'rewind-abandon') {
          if (phone) pcOnly();
          return [200, await rewindAbandonSession(s, b)];
        }
        if (b.action === 'edit-restart') {
          const grant = windowGrant(p, b, phone);
          if (isNodeSession(s)) requireGrant(findNodeInfo(s.node), grant, phone);
          return [200, await editRestartSession(s, b, grant)];
        }
        throw fault(400, '未知的撤销动作：' + b.action);
      }
      if (p === '/flow/code/session' && M === 'POST') {
        const b = await body0();
        const grant = windowGrant(p, b, phone);
        if (b.action === 'create') {
          const s = await createSession(b, phone, { grant });
          // 新建会话时就把额度读进缓存，发第一条时挑号不用当场等查询（不等结果）
          accounts?.warm?.({ id: s.id, executor: s.executor, account: s.slot && s.slot !== 'default' ? s.slot : '', model: s.pick || '' });
          return [200, sessionDetail(s)];
        }
        if (b.action === 'send') {
          return [200, await send(b, null, { phone, grant })];
        }
        // 存底不卡对话 D：选好文件夹就在后台预存（还没有会话）。重复调用不重开，回当前进度，页面可以轮询。只在电脑上点
        if (b.action === 'prestore') {
          if (phone) pcOnly();
          return [200, await prestore(b.cwd)];
        }
        if (b.action === 'stop' && !phone && b.startKey) {
          // 首次发送还没收到 id，或发送应答与点击停止交错：只停该编号的请求，不能误停下一轮。
          const start = startups.get(b.startKey) || [...runs.values()].find(r => r.startup?.key === b.startKey)?.startup;
          if (!start || b.id && b.id !== start.id) throw fault(409, '这次发送已结束，请刷新会话');
          const session = sessions.get(start.id);
          const run = runs.get(start.id);
          if (session && run?.startup === start) {
            stopSession(session);
            return [200, { ...sessionBrief(session), ...(!run.turn && { unsent: true }) }];
          }
          await stopBeforeRun(session, [start]);
          return [200, { id: start.id, running: false, status: 'stopped', unsent: true }];
        }
        const s = await loadSessionByIdAsync(b.id);
        phone?.check?.();
        if (isNodeSession(s) && ['approve', 'answer', 'set', 'add-dir', 'queue-send', 'plan-execute', 'plan-revise', 'fork'].includes(b.action)) {
          requireGrant(findNodeInfo(s.node), grant, phone);
        }
        if (['fork', 'bring-back', 'delete'].includes(b.action) && staleUpd(s, b.expectUpd)) {
          throw fault(409, '会话已有新内容，请刷新后重新核对');
        }
        if (b.action === 'stop') {
          if (termBusy(s)) throw fault(409, '请先关闭终端窗口（节点终端点「聊完了，补回来」）');
          // 上一轮可能还占着写锁，同一会话里等它收尾的发送也要一起停。
          const pending = [...startups.values()].filter(x => x.id === s.id && !x.controller.signal.aborted);
          stopSession(s, false);
          if (pending.length) await stopBeforeRun(s, pending);
          if (s._queueHoldDirty) await saveSessionAsync(s, ['queueHold', 'upd']);
          return [200, sessionBrief(s, phone)];
        }
        // 存底不卡对话 C：「这一轮先不存底」——放开这一轮卡在存底上的写，这一轮标「不能一键恢复」。只在电脑上点
        if (b.action === 'skip-snap') {
          if (phone) pcOnly();
          const run = runs.get(s.id);
          if (!run?.gate?.pending || (b.turn != null && Number(b.turn) !== run.gateTurnN)) throw fault(409, '这一轮已经不在存底了，请刷新');
          run.gate.skip(NOSNAP_TEXT.skipped, 'skipped');
          return [200, sessionBrief(s, phone)];
        }
        // 已定第 6 条：「这个文件夹不存底」，可撤回；开着时每一轮都标「不能一键恢复」
        if (b.action === 'folder-nosnap') {
          if (phone) pcOnly();
          if (isNodeSession(s) || !s.cwd) throw fault(400, '只有本机会话能设');
          const on = b.on !== false;
          await setFolderNoSnap(s.cwd, on);
          if (on) {
            const run = runs.get(s.id);
            if (run?.gate?.pending) run.gate.skip(NOSNAP_TEXT.folder, 'folder');
            baseJobs.get(dirKeyOf(s.cwd))?.ctrl.abort(Error('这个文件夹设了不存底'));
          }
          return [200, sessionBrief(s, phone)];
        }
        const matchesQueueExpect = (item, expect) => {
          if (expect === undefined || expect === null || expect === '') return true;
          if (!item) return false;
          if (typeof expect === 'number') return Number(item.t) === expect;
          if (typeof expect === 'string') {
            return (Boolean(item.messageKey) && item.messageKey === expect)
              || (Boolean(item.qid) && item.qid === expect)
              || (item.t != null && String(item.t) === expect);
          }
          if (typeof expect === 'object' && !Array.isArray(expect)) {
            let checked = false;
            if (expect.t !== undefined) { checked = true; if (Number(item.t) !== Number(expect.t)) return false; }
            if (expect.messageKey !== undefined) { checked = true; if (item.messageKey !== expect.messageKey) return false; }
            if (expect.qid !== undefined) { checked = true; if (item.qid !== expect.qid) return false; }
            return checked;
          }
          return false;
        };
        if (b.action === 'queue-hold') {
          if (typeof b.on !== 'boolean') throw fault(400, 'on 必须是布尔值');
          if (phone && !b.on) checkPhoneQueue(s, s.queue || []);
          s.queueHold = b.on;
          s._queueHoldDirty = true;
          s.upd = now();
          await saveSessionAsync(s, ['queueHold', 'upd']);
          return [200, sessionBrief(s)];
        }
        if (b.action === 'queue-move') {
          s.queue ||= [];
          const from = Number(b.from), to = Number(b.to);
          if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < 0) throw fault(400, '调序下标无效');
          if (from >= s.queue.length) throw fault(b.expect !== undefined ? 409 : 400, b.expect !== undefined ? '队列已变化，请刷新后重试' : '调序下标越界');
          if (to >= s.queue.length) throw fault(400, '调序目标下标越界');
          if (b.expect !== undefined && !matchesQueueExpect(s.queue[from], b.expect)) throw fault(409, '队列已变化，请刷新后重试');
          if (from !== to) {
            if (phone && !s.queueHold) {
              const moved = s.queue.slice();
              moved.splice(to, 0, ...moved.splice(from, 1));
              checkPhoneQueue(s, moved);
            }
            const [item] = s.queue.splice(from, 1);
            s.queue.splice(to, 0, item);
          }
          s._queueDirty = true;
          s.upd = now();
          await saveSessionAsync(s, ['queue', 'upd']);
          return [200, sessionBrief(s)];
        }
        if (b.action === 'queue-take') {
          s.queue ||= [];
          const i = Number(b.i);
          if (!Number.isInteger(i) || i < 0) throw fault(400, '队列下标无效');
          if (i >= s.queue.length) throw fault(b.expect !== undefined ? 409 : 400, b.expect !== undefined ? '队列已变化，请刷新后重试' : '队列下标越界');
          if (b.expect !== undefined && !matchesQueueExpect(s.queue[i], b.expect)) throw fault(409, '队列已变化，请刷新后重试');
          const item = s.queue[i];
          const images = await takeQueued(s, i);
          const taken = {
            qid: item.qid,
            text: item.text,
            attachments: Array.isArray(item.attachments) ? item.attachments : [],
            images,
            model: item.model ?? '',
            effort: item.effort ?? '',
            ...(item.permMode !== undefined && { permMode: item.permMode }),
            t: item.t,
            ...(item.messageKey && { messageKey: item.messageKey }),
          };
          return [200, { ...sessionBrief(s), text: taken.text, attachments: taken.attachments, taken }];
        }
        if (b.action === 'queue-send') {
          if (termBusy(s)) throw fault(409, '请先关闭终端窗口（节点终端点「聊完了，补回来」）');
          const activeRun = runs.get(s.id);
          if (activeRun?.locking) throw fault(409, '会话正在回退或撤销中，请稍后再发');
          assertSoloNotBusy(s);
          if (flowSolo.isSoloSession(s) && ['running', 'checking'].includes(s.solo.state)) {
            s.solo.userActivity = true;
          }
          s.queue ||= [];
          const i = Number(b.i);
          if (!Number.isInteger(i) || i < 0) throw fault(400, '队列下标无效');
          if (i >= s.queue.length) throw fault(b.expect !== undefined ? 409 : 400, b.expect !== undefined ? '队列已变化，请刷新后重试' : '队列下标越界');
          if (b.expect !== undefined && !matchesQueueExpect(s.queue[i], b.expect)) throw fault(409, '队列已变化，请刷新后重试');
          const sender = queuedPhone(s.queue[i], phone);
          if (grant && isNodeSession(s)) queuedGrants.set(s.queue[i], grant);
          sender?.check();
          if (phone) checkPhoneQueue(s, s.queueHold ? [s.queue[i]] : [s.queue[i], ...s.queue.filter((_, n) => n !== i)]);
          if (s.running || activeRun) {
            const phonePick = phone && { item: s.queue[i], phoneId: phone.phoneId };
            if (i > 0) {
              const [item] = s.queue.splice(i, 1);
              s.queue.unshift(item);
            }
            s._queueDirty = true;
            s.upd = now();
            await saveSessionAsync(s, ['queue', 'upd']);
            if (phone) {
              phone.check?.();
              if (s.queue[0] !== phonePick.item || !activeRun || runs.get(s.id) !== activeRun) throw fault(409, '队列已变化，请刷新后重试');
              checkPhoneQueue(s, [phonePick.item]);
            }
            stopSession(s, { forceDequeue: true, phonePick });
            return [200, sessionBrief(s)];
          }
          const [item] = s.queue.splice(i, 1);
          s._queueDirty = true;
          s.upd = now();
          await saveSessionAsync(s, ['queue', 'upd']);
          const putBack = async (e) => {
            s.queue ||= [];
            s.queue.splice(Math.min(i, s.queue.length), 0, item);
            s._queueDirty = true;
            s.upd = now();
            await saveSessionAsync(s, ['queue', 'upd']).catch(() => { /* 放回失败不掩盖原错误 */ });
            throw e;
          };
          return [200, await sendQueued(s, item, i, sender).catch(putBack)];
        }
        if (b.action === 'unqueue') {
          s.queue ||= [];
          const idx = b.qid ? s.queue.findIndex((x) => x.qid === b.qid) : Number(b.i);
          if (b.expect !== undefined) {
            if (!Number.isInteger(idx) || idx < 0 || idx >= s.queue.length || !matchesQueueExpect(s.queue[idx], b.expect)) {
              throw fault(409, '队列已变化，请刷新后重试');
            }
          }
          let images = [];
          if (Number.isInteger(idx) && idx >= 0 && idx < s.queue.length) {
            images = await takeQueued(s, idx);
          }
          return [200, { ...sessionBrief(s), ...(images.length && { images }) }];
        }
        if (b.action === 'rename') {
          const title = redact(String(b.title || '').trim()).slice(0, 80);
          if (!title) throw fault(400, '会话名称不能为空');
          s.title = title;
          s._titleDirty = true;
          await saveSessionAsync(s, ['title', 'upd']);
          return [200, sessionBrief(s)];
        }
        if (b.action === 'pin') {
          s.pinned = Boolean(b.pinned);
          s._pinnedDirty = true;
          await saveSessionAsync(s, ['pinned', 'upd']);
          return [200, sessionBrief(s)];
        }
        if (b.action === 'set') {
          if (b.env !== undefined && b.env !== (s.env || 'local')) {
            throw fault(400, '会话开始后不能更换运行位置，请新开会话');
          }
          const changed = ['upd'];
          if (phone && b.permMode !== undefined) {
            if (!isNodeSession(s)) await driver.ensurePermProbed(s.executor);
            phone.check?.();
            if (!noWider(b.permMode, s.permMode) || b.permMode === s.permMode) pcOnly();
          }
          if (b.model !== undefined) { s.pick = driver.validateModel(b.model); changed.push('pick'); }
          if (b.effort !== undefined) { s.effort = driver.validateEffort(b.effort, s.executor); changed.push('effort'); }
          if (b.permMode !== undefined) {
            if (isNodeSession(s)) {
              const { mode } = validateNodePermMode(findNodeInfo(s.node), s.executor, b.permMode);
              changeMode(s, mode);
            } else {
              if (!phone) await driver.ensurePermProbed(s.executor);
              const { mode } = driver.validatePermMode(s.executor, b.permMode);
              changeMode(s, mode);
            }
            changed.push('permMode', 'beforePlanMode');
            if (phone && s.queue?.some(item => item.permMode && !noWider(item.permMode, s.permMode))) {
              s.queueHold = s._queueHoldDirty = true; // 旧队列不能在下一轮把刚收紧的权限放宽
              changed.push('queueHold');
            }
          }
          await saveSessionAsync(s, changed);
          return [200, sessionBrief(s)];
        }
        if (b.action === 'add-dir') {
          assertNoPendingRewind(s);
          if (isNodeSession(s)) {
            const nodeInfo = findNodeInfo(s.node);
            const resolved = resolveNodeProject(nodeInfo, b);
            if (!s.turns.length && !s.running && !runs.has(s.id)) {
              s.project = resolved.project;
              s.subdir = resolved.subdir;
              s.cwd = resolved.cwd;
              delete s.undo;
              await saveSessionAsync(s);
            } else {
              if (!(s.refProjects || []).includes(resolved.project) && (s.refProjects || []).length >= 16) throw fault(400, '一个节点会话最多附加 16 个项目');
              s.refProjects = [...new Set([...(s.refProjects || []), resolved.project])];
              s.refDirs = [...new Set([...(s.refDirs || []), resolved.cwd])];
              await saveSessionAsync(s, ['refProjects', 'refDirs', 'upd']);
            }
            return [200, sessionBrief(s)];
          }
          const dir = pickDir(b.cwd || b.dir);
          if (!s.turns.length && !s.running && !runs.has(s.id)) {
            const lock = { locking: true, kind: 'add-dir' };
            runs.set(s.id, lock);
            try {
              const oldCwd = s.cwd;
              const oldOpts = gitOf(s); // 旧文件夹按旧存底清引用
              const oldGit = oldCwd ? await codeView.resolveGitRoot(oldCwd, oldOpts).catch(() => ({ isGit: false, gitTop: '', gitCommonDir: '' })) : { isGit: false, gitTop: '', gitCommonDir: '' };
              const baseOpts = {};
              const { snap, notes, store } = await prepareBase(dir, s.id, '', baseOpts); // 自己选的文件夹不再认路，只补存底（后台预存，第一轮闸门接着等）
              const newGit = await codeView.resolveGitRoot(dir, gitOf({ store })).catch(() => ({ isGit: false, gitTop: '', gitCommonDir: '' }));
              const oldStore = s.store;
              if (snapStore.isExt(store)) s.store = store; else delete s.store;
              for (const note of notes) pushMsg(s, 'sys', note);
              noteGitWarning(s, snap.gitWarning);
              s.cwd = dir;
              s.isGit = Boolean(snap.isGit);
              s.baseCommit = snap.commit || null;
              if (baseOpts.baseDir) s.baseWanted = true; else delete s.baseWanted;
              delete s.undo;
              await saveSessionAsync(s);
              const sameRepo = oldGit.isGit && newGit.isGit && (
                (oldGit.gitCommonDir && newGit.gitCommonDir)
                  ? platform.canonical(oldGit.gitCommonDir) === platform.canonical(newGit.gitCommonDir)
                  : platform.canonical(oldGit.gitTop) === platform.canonical(newGit.gitTop)
              );
              if (oldCwd && oldCwd !== dir && oldGit.isGit && !sameRepo) {
                await codeView.cleanupSessionRefs(oldCwd, s.id, oldOpts).catch(() => { /* 旧目录可能已不可访问 */ });
              }
              if (snapStore.isExt(oldStore) && !sameStore(oldStore, s.store)) releaseStore({ id: s.id, store: oldStore });
            } finally {
              if (runs.get(s.id) === lock) runs.delete(s.id);
            }
          } else {
            s.refDirs = [...new Set([...(s.refDirs || []), dir])];
            await saveSessionAsync(s, ['refDirs', 'upd']);
          }
          return [200, sessionBrief(s)];
        }
        if (b.action === 'clear-phone-allows') {
          s.phoneAllows = [];
          await saveSessionAsync(s, ['phoneAllows', 'upd']);
          return [200, sessionBrief(s)];
        }
        if (b.action === 'approve') {
          const aid = String(b.aid || s.pendingApproval?.aid || '');
          let decision = ['allow', 'allow_session', 'reject'].includes(b.decision) ? b.decision : '';
          if (!decision) throw fault(400, '决定无效，可选：allow / allow_session / reject');
          const reason = typeof b.reason === 'string' ? redact(b.reason).slice(0, 200) : '';
          const card = s.pendingApproval;
          const remember = phone && decision === 'allow_session';
          if (phone) {
            if (!card || card.aid !== aid) throw fault(409, '没有待处理的批准请求');
            // 浏览器配对的手机只能单次放行 test / build 这类检查命令（审计 C4-1），拒绝照常。
            if (decision !== 'reject' && (phone.browser || browserPhone(phone.phoneId)) &&
                (remember || browserApproveBlock(card))) pcOnly(phoneAccess().BROWSER);
            if (decision !== 'reject') {
              const risk = permWaiters.get(aid)?.recheck?.(card) || phoneApproval(s, card);
              if (card.phoneBlock || risk.phoneBlock || !card.options?.includes(decision) ||
                  remember && (card.phoneOnceOnly || risk.phoneOnceOnly)) {
                if (risk.phoneBlock) card.phoneBlock ||= risk.phoneBlock;
                pcOnly();
              }
              decision = 'allow';
            }
          }
          if (isNodeSession(s)) {
            const run = runs.get(s.id);
            if (!run?.remote || !s.pendingApproval || s.pendingApproval.aid !== aid) {
              throw fault(409, '没有待处理的批准请求');
            }
            if (remember) rememberPhoneAllow(s, phone.phoneId, card);
            if (decision === 'reject') run.rejected = { after: s.n, reason: reason.trim() };
            nodeDecision(run, aid, decision, reason, Boolean(phone), grant);
            s.pendingApproval = run.approvalQueue?.shift() || null; // 还有排着的批准请求就亮下一张
            if (s.pendingApproval) setActivity(s, 'waiting_approval', '等你批准', s.pendingApproval.title);
            else {
              if (run.turn?.status === 'waiting_approval') run.turn.status = 'running';
              setActivity(s, 'tool', '正在将批准结果发回节点');
            }
            await saveSessionAsync(s, ['pendingApproval', 'activity', 'turns', 'upd', ...(remember ? ['phoneAllows'] : [])]);
            nodes?.wake?.(s.node);
            return [200, sessionBrief(s)];
          }
          const waiter = permWaiters.get(aid);
          if (!waiter || waiter.sessionId !== s.id) throw fault(409, '没有待处理的批准请求');
          if (remember) rememberPhoneAllow(s, phone.phoneId, card);
          if (decision === 'reject' && runs.has(s.id)) runs.get(s.id).rejected = { after: s.n, reason: reason.trim() };
          waiter.resolve({ decision, reason, ...(phone && decision === 'allow' && { fromPhone: true }) });
          if (remember) await saveSessionAsync(s, ['phoneAllows', 'upd']);
          return [200, sessionBrief(s)];
        }
        if (b.action === 'answer') {
          const qid = String(b.qid || s.pendingQuestion?.qid || '');
          const badAnswers = !b.answers || typeof b.answers !== 'object' || Array.isArray(b.answers);
          if (isNodeSession(s)) {
            const run = runs.get(s.id);
            const qIdx = (run?.questionQueue || []).findIndex(q => q.qid === qid);
            const targetQ = s.pendingQuestion?.qid === qid ? s.pendingQuestion : (qIdx >= 0 ? run.questionQueue[qIdx] : null);
            if (!run?.remote || !targetQ) {
              throw fault(409, '没有待回答的提问');
            }
            if (badAnswers) throw fault(400, '请提供回答内容');
            recordQuestionAnswer(s, run.turn, qid, targetQ.questions, b.answers);
            queueDecision(run, {
              sessionId: s.id,
              turnN: run.turnN,
              seq: run.seq,
              kind: 'question',
              id: qid,
              cancelled: false,
              answers: b.answers,
            }, grant);
            if (s.pendingQuestion?.qid === qid) {
              s.pendingQuestion = run.questionQueue?.shift() || null;
            } else if (qIdx >= 0) {
              run.questionQueue.splice(qIdx, 1);
            }
            if (s.pendingQuestion) {
              setActivity(s, 'waiting_question', '等你回答', s.pendingQuestion.questions?.[0]?.question || '模型提出问题');
            } else {
              if (run.turn?.status === 'waiting_question') run.turn.status = 'running';
              setActivity(s, 'tool', '正在将回答发回节点');
            }
            await saveSessionAsync(s, ['pendingQuestion', 'activity', 'turns', 'msgs', 'n', 'upd']);
            nodes?.wake?.(s.node);
            return [200, sessionBrief(s)];
          }
          const waiter = questionWaiters.get(qid);
          if (!waiter || waiter.sessionId !== s.id) throw fault(409, '没有待回答的提问');
          if (badAnswers) throw fault(400, '请提供回答内容');
          waiter.resolve({ cancelled: false, answers: b.answers });
          return [200, sessionBrief(s)];
        }
        if (b.action === 'plan-execute') {
          if (phone && isRunSettling(runs.get(s.id))) {
            await waitRunSettled(s, runs.get(s.id));
            if (!sessions.has(s.id)) throw fault(404, '会话已删除');
            phone.check?.();
          }
          if (s.running || runs.has(s.id)) throw fault(409, '当前轮次尚未结束');
          if (!s.pendingPlan || s.pendingPlan.status !== 'ready') throw fault(409, '当前没有待执行的计划');
          const targetPerm = String(b.permMode || 'ask');
          const planTurnN = s.pendingPlan.turnN;
          if (phone) checkPhonePrompt(s, b.text);
          if (phone && (targetPerm === 'plan' || !noWider(targetPerm, beforePlan(s)))) pcOnly();
          if (targetPerm === 'plan') throw fault(400, '按计划执行请选择非计划的权限档（ask / auto-edit / auto）');
          if (isNodeSession(s)) {
            validateNodePermMode(findNodeInfo(s.node), s.executor, targetPerm);
          } else {
            await driver.ensurePermProbed(s.executor);
            driver.validatePermMode(s.executor, targetPerm);
          }
          if (phone) {
            phone.check?.();
            if (s.pendingPlan?.status !== 'ready' || s.pendingPlan.turnN !== planTurnN || !noWider(targetPerm, beforePlan(s))) pcOnly();
          }
          return [200, await sendPlan(s, b, phone, b.text ? String(b.text) : '请按刚才确认的计划开始执行。', targetPerm, grant)];
        }
        if (b.action === 'plan-revise') {
          if (phone && isRunSettling(runs.get(s.id))) {
            await waitRunSettled(s, runs.get(s.id));
            if (!sessions.has(s.id)) throw fault(404, '会话已删除');
            phone.check?.();
          }
          if (s.running || runs.has(s.id)) throw fault(409, '当前轮次尚未结束');
          if (!s.pendingPlan || s.pendingPlan.status !== 'ready') throw fault(409, '当前没有待修改的计划');
          const note = String(b.text || '').trim();
          if (!note) throw fault(400, '请输入修改计划的意见');
          if (phone) checkPhonePrompt(s, note);
          return [200, await sendPlan(s, b, phone, note, 'plan', grant)];
        }
        if (b.action === 'plan-discard') {
          if (!s.pendingPlan || s.pendingPlan.status !== 'ready') throw fault(409, '当前没有待处理的计划');
          s.pendingPlan.status = 'discarded';
          const planTurn = s.turns.find((t) => t.n === s.pendingPlan.turnN);
          if (planTurn?.plan) planTurn.plan.status = 'discarded';
          s.pendingPlan = null;
          await saveSessionAsync(s, ['pendingPlan', 'turns', 'upd']);
          return [200, sessionBrief(s)];
        }
        if (b.action === 'terminal') {
          if (termBusy(s)) throw fault(409, '终端里还在聊，关了终端窗口再在这里发');
          await openTerminal(s);
          return [200, sessionBrief(s)];
        }
        if (b.action === 'terminal-import') {
          await importNodeTerminal(s);
          return [200, sessionDetail(s)];
        }
        if (b.action === 'fork') {
          const ns = await forkSession(s, b.turn);
          return [200, sessionDetail(ns)];
        }
        if (b.action === 'bring-back') {
          // 单跳没到终态（还在做、在检查、在带回 / 改派）时不许手动带回，免得和自动带回撞车
          if (flowSolo.isSoloSession(s) && (!flowSolo.TERMINAL_STATES.has(s.solo.state) || soloBusyKind(s))) {
            throw fault(409, flowSolo.SOLO_BRING_BACK_BUSY_MSG);
          }
          return [200, await bringBackFork(s, { dryRun: Boolean(b.dryRun) })];
        }
        if (b.action === 'delete') {
          assertSoloNotBusy(s, true);
          assertNoPendingRewind(s);
          if (s.running || runs.has(s.id) || sendGap.has(s.id)) throw fault(409, '还在回复中，请先停止');
          if (termBusy(s)) throw fault(409, '请先关闭终端窗口（节点终端点「聊完了，补回来」）');
          if (deletingIds.has(s.id)) throw fault(409, '正在删除，请稍候');
          // 删除中标记：从现在到删完，别的请求读不到这个会话（改名等保存不会把删掉的会话重新写出来）；删盘失败时撤掉标记恢复正常
          deletingIds.add(s.id);
          let deleted = false;
          try {
            // 在会话写锁内先删盘，删盘失败时内存和磁盘状态保持一致，不写 stopped、不留半截状态
            const cancelWaits = [];
            await withSessionWriteLock(s.id, async () => {
              assertSoloNotBusy(s, true);
              if (s.running || runs.has(s.id) || sendGap.has(s.id)) throw fault(409, '还在回复中，请先停止');
              if (termBusy(s)) throw fault(409, '请先关闭终端窗口（节点终端点「聊完了，补回来」）');
              await removeFile(sessionFile(s.id), { force: true });
              driver.cancelContextProbe(s.id);
              for (const [, w] of [...questionWaiters.entries()]) {
                if (w.sessionId === s.id) w.resolve({ cancelled: true, answers: {} });
              }
              sessionEvents.delete(s.id);
              sessions.delete(s.id);
              deleted = true;
              if (flowSolo.isSoloSession(s)) {
                s.solo._deleted = true;
                for (const fn of [...soloDeleteListeners]) {
                  try {
                    const res = fn(s.id, s);
                    if (res && typeof res.then === 'function') cancelWaits.push(res);
                  } catch { /* 取消单跳检查异常不影响删除 */ }
                }
                try { emitter.emit('solo_deleted', { sessionId: s.id, session: s }); } catch { /* 外部监听异常不影响删除 */ }
              }
            });
            if (cancelWaits.length) {
              await Promise.race([Promise.allSettled(cancelWaits), sleepAsync(2000)]);
            }
            removeSessionImages(s.id);
            if (!isNodeSession(s)) {
              await codeView.cleanupSessionRefs(s.forkOf?.cwd || s.cwd, s.id, { ...originGit(s) }).catch(() => { /* 目录可能不存在 */ });
              releaseStore(s);
            } else if (s.baseCommit && nodeFlag(s, 'codeSnapshot')) {
              await nodeAct(s, 'refs-clean', {}, { where: { ...nodeWhere(s), forkId: undefined } }).catch(() => { /* 节点不在线就留着，不影响 */ });
            }
            await dropForkCopy(s);
            return [200, { ok: true }];
          } finally {
            // 删成功就一直挡着（这个会话号不会再用）；删盘失败才撤掉标记，会话照常可用
            if (!deleted) deletingIds.delete(s.id);
          }
        }
        throw fault(400, '未知动作：' + b.action);
      }
      return null;
    } catch (e) {
      if (source === 'phone' && e.status === 403) return require('../local/phone-access.js').pcOnly(e.message, e.usable, e.executor);
      return [e.status || 400, {
        error: e.message,
        ...(e.code && { code: e.code }),
        ...(e.draft !== undefined && { draft: e.draft }),
        ...(Array.isArray(e.conflicts) && {
          conflicts: e.conflicts,
          conflictsTotal: Number.isSafeInteger(e.conflictsTotal) ? e.conflictsTotal : e.conflicts.length,
        }),
        ...(e.rollback && { rollback: e.rollback }),
        ...(e.undo && { undo: e.undo }),
        ...(e.pendingRewind && { pendingRewind: e.pendingRewind }),
        ...(Array.isArray(e.restoredFiles) && { restoredFiles: e.restoredFiles }),
        ...(Array.isArray(e.kept) && { kept: e.kept }),
        ...(e.undoSaveFailed === true && { undoSaveFailed: true }),
        ...(e.refRetry && typeof e.refRetry === 'object' && { refRetry: e.refRetry }),
      }];
    }
  }

  function pendingApprovals() {
    const out = [];
    for (const s of sessions.values()) {
      if (s.pendingApproval) {
        out.push({
          kind: 'code-approve',
          id: s.id,
          aid: s.pendingApproval.aid,
          phoneBlock: s.pendingApproval.phoneBlock || '',
          // 浏览器配对的手机也能批的检查命令。local/phone-access.js 的 decorate 据此给别的卡补原因，并去掉这个字段。
          ...(!browserApproveBlock(s.pendingApproval) && { checkCmd: true }),
          title: s.title || 'Code 会话',
          executor: s.executor,
          ...(isNodeSession(s) && { env: s.env, node: s.node }),
          why: s.pendingApproval.title || '等你批准',
          at: s.pendingApproval.createdAt,
        });
      }
    }
    return out;
  }

  function accountInUse(slot, tool) {
    const s = [...sessions.values()].find((x) => !isNodeSession(x) && (!tool || x.executor === tool) && x.slot === slot && (x.running || terminals.has(x.id)));
    return s ? 'Code 会话 ' + s.id : '';
  }

  bootLoad();

  return {
    handle,
    revokePhone,
    invalidateCommands,
    pendingApprovals,
    approvalWaiters: (id) => [...permWaiters.values()].filter(w => w.sessionId === id).length, // 诊断 / 测试：本机该会话挂着几个批准请求（含排队的）
    questionWaiters: (id) => [...questionWaiters.values()].filter(w => w.sessionId === id).length,
    accountInUse,
    diagSessions: () => [...sessions.values()],
    listCaps,
    listEnvs,
    nodeBridge,
    schedOpen,
    schedState,
    soloApi,
    events: emitter,
    close,
    _t: {
      sessions,
      terminals,
      waitForQuestion,
      sessionEvents,
      pruneOldSessions,
      rememberCommands,
      corruptFiles,
      ctxProcs: driver._t.ctxProcs,
      defaultToolsCache: driver._t.defaultToolsCache,
      buildExecutorEnv: driver.buildExecutorEnv,
      readSessionStrict,
      parseContextBreakdown,
      parseContextReport,
      parseAgyHelpModes,
      summarizeSteps,
      classifyTool,
      permModesFor: driver.permModesFor,
      pickDir,
      ensurePermServer: driver.ensurePermServer,
      resolveBinInfo: driver.resolveBinInfo,
      probeClaudeDefaultTools: driver.probeClaudeDefaultTools,
      compactSession,
      extractFilePath,
      isPathInsideCwd,
      resolveNodeProject,
      nodeBridge,
    },
  };
};
