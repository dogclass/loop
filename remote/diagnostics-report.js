'use strict';
// A4 报障包：严格按白名单逐字段构造诊断摘要，绝不复制原始对象再删字段。
// 绝不包含：API key、登录令牌、窗口票据、邮箱、提示词正文、对话内容、补丁原文、带用户名的路径、原始报错和堆栈。
const fs = require('node:fs');
const path = require('node:path');
const { classify, AUTH_RE, CHAT_QUOTA_RE, PLAN_LIMIT_RE } = require('./flow-classify.js');

// gsk_：Groq（语音的 OpenAI 兼容识别可能填它）；百炼 / OpenAI 的 Key 是 sk- 开头
const SECRET_RE = /\b(?:sk-ant-[A-Za-z0-9_-]{4,}|sk-[A-Za-z0-9_-]{8,}|gsk_[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{16,}|gho_[A-Za-z0-9]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,})\b/g;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const GENERIC_HOME_RE = /(?:\/(?:home|Users)\/[^/\s"'`\\]+|[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s"'`]+)/g;

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function maskHome(input, homeDir = '') {
  let out = String(input ?? '');
  if (!out) return '';
  if (homeDir && typeof homeDir === 'string') {
    const clean = homeDir.replace(/[\\/]+$/, '');
    if (clean.length > 1) {
      const variants = new Set([clean, clean.replace(/\\/g, '/'), clean.replace(/\//g, '\\')]);
      for (const v of variants) {
        out = out.replace(new RegExp(escapeRegex(v), process.platform === 'win32' ? 'gi' : 'g'), '~');
      }
    }
  }
  out = out.replace(GENERIC_HOME_RE, '~');
  return out;
}

function scrubText(input, homeDir = '', maxLen = 80) {
  let out = maskHome(String(input ?? '').replace(/[\r\n\t]+/g, ' ').trim(), homeDir);
  out = out.replace(SECRET_RE, '[redacted]');
  out = out.replace(BEARER_RE, 'Bearer [redacted]');
  out = out.replace(EMAIL_RE, '[redacted]');
  return out.slice(0, maxLen);
}

function safeId(val, maxLen = 80) {
  const s = String(val ?? '').trim();
  if (!s) return '';
  return /^[\w.:/-]{1,80}$/.test(s) ? s.slice(0, maxLen) : scrubText(s, '', maxLen);
}

function safeModel(val) {
  const s = String(val ?? '').trim();
  if (!s) return '';
  return /^[\w./:\[\]-]{1,100}$/.test(s) ? s : '';
}

function safeShort(val, maxLen = 32) {
  const s = String(val ?? '').trim();
  if (!s) return '';
  return /^[\w.-]{1,64}$/.test(s) ? s.slice(0, maxLen) : '';
}

function numOrNull(val) {
  return Number.isFinite(Number(val)) && Number(val) > 0 ? Math.round(Number(val)) : null;
}

// 复用现有错误归类；认不出的按 ENOENT / EACCES / timeout / exit-code / auth / quota / unknown 归类。
// 永远只返回封闭集合中的短码，绝不返回原始报错和堆栈。
function classifyErrorCode(err, { executor = '', free = false } = {}) {
  const s = String(err ?? '').trim();
  if (!s) return '';
  const existing = classify(s, { executor, free, distinguishConfig: true });
  if (existing) {
    if (existing === 'infra' && /\bETIMEDOUT\b|timeout|timed out|超时/i.test(s)) return 'timeout';
    return existing;
  }
  if (/\bENOENT\b|no such file|文件不存在|目录不存在/i.test(s)) return 'ENOENT';
  if (/\bEACCES\b|\bEPERM\b|permission denied|权限不足|无权访问/i.test(s)) return 'EACCES';
  if (/\bETIMEDOUT\b|timeout|timed out|超时/i.test(s)) return 'timeout';
  if (AUTH_RE.test(s)) return 'auth';
  if (CHAT_QUOTA_RE.test(s) || PLAN_LIMIT_RE.test(s)) return 'quota';
  if (/退出码\s*-?\d+|exit\s*code\s*:?\s*-?\d+|exited with\s*-?\d+/i.test(s)) return 'exit-code';
  return 'unknown';
}

let cachedGitCommit = null;
function detectGitCommit(rootDir = path.resolve(__dirname, '..')) {
  if (cachedGitCommit !== null) return cachedGitCommit;
  const envCommit = String(process.env.VPSC_GIT_COMMIT || '').trim();
  if (/^[0-9a-f]{7,40}$/i.test(envCommit)) {
    cachedGitCommit = envCommit.slice(0, 7).toLowerCase();
    return cachedGitCommit;
  }
  try {
    let gitDir = path.join(rootDir, '.git');
    const st = fs.statSync(gitDir);
    if (st.isFile()) {
      const refLine = fs.readFileSync(gitDir, 'utf8').trim();
      const m = /^gitdir:\s*(.+)$/.exec(refLine);
      if (m) gitDir = path.resolve(rootDir, m[1].trim());
    }
    const head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
    if (/^[0-9a-f]{7,40}$/i.test(head)) {
      cachedGitCommit = head.slice(0, 7).toLowerCase();
      return cachedGitCommit;
    }
    const refMatch = /^ref:\s*(\S+)$/.exec(head);
    if (refMatch) {
      const refPath = path.join(gitDir, refMatch[1]);
      if (fs.existsSync(refPath)) {
        const hash = fs.readFileSync(refPath, 'utf8').trim();
        if (/^[0-9a-f]{7,40}$/i.test(hash)) {
          cachedGitCommit = hash.slice(0, 7).toLowerCase();
          return cachedGitCommit;
        }
      }
      const packed = path.join(gitDir, 'packed-refs');
      if (fs.existsSync(packed)) {
        for (const line of fs.readFileSync(packed, 'utf8').split(/\r?\n/)) {
          if (!line || line.startsWith('#') || line.startsWith('^')) continue;
          const [hash, ref] = line.trim().split(/\s+/);
          if (ref === refMatch[1] && /^[0-9a-f]{7,40}$/i.test(hash)) {
            cachedGitCommit = hash.slice(0, 7).toLowerCase();
            return cachedGitCommit;
          }
        }
      }
    }
  } catch { /* 非 git 目录或打包运行态没有 .git */ }
  cachedGitCommit = '';
  return cachedGitCommit;
}

let cachedVersion = null;
function detectVersion(rootDir = path.resolve(__dirname, '..')) {
  if (cachedVersion !== null) return cachedVersion;
  const envVer = String(process.env.VPSC_VERSION || '').trim();
  if (envVer) {
    cachedVersion = scrubText(envVer, '', 40);
    return cachedVersion;
  }
  try {
    const ver = fs.readFileSync(path.join(rootDir, 'VERSION'), 'utf8').trim();
    if (ver) {
      cachedVersion = scrubText(ver, '', 40);
      return cachedVersion;
    }
  } catch { /* 开发目录没有 VERSION 文件 */ }
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
    if (typeof pkg.version === 'string' && pkg.version.trim()) {
      cachedVersion = scrubText(pkg.version, '', 40);
      return cachedVersion;
    }
  } catch { /* package.json 未写 version 字段 */ }
  cachedVersion = 'dev';
  return cachedVersion;
}

function mapToModules(raw) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (!s) return [];
  const out = [];
  for (const part of s.split(/[\s,+/|:?#&=]+/).filter(Boolean)) {
    if (['job', 'jobs', 'task', 'tasks', 'flow', 'pipe', 'pipes', 'run', 'runs', 'board', 'team'].includes(part)) out.push('job');
    else if (['chat', 'chats', 'master'].includes(part)) out.push('chat');
    else if (['code', 'codes', 'code-session', 'code-mode'].includes(part)) out.push('code');
    else if (['node', 'nodes', 'machine', 'machines'].includes(part)) out.push('node');
    else if (['sched', 'scheds', 'schedule', 'schedules'].includes(part)) out.push('sched');
  }
  return out;
}

// context 模块并集：route ∪ route_submit ∪ module，路由优先于用户选的模块；显式传入的 id 也并入
function resolveModules({ route = '', route_submit = '', module: mod = '', job = '', chat = '', code = '', node = '', sched = '' } = {}) {
  const ordered = [
    ...mapToModules(route),
    ...mapToModules(route_submit),
    ...mapToModules(mod),
  ];
  if (String(job || '').trim()) ordered.push('job');
  if (String(chat || '').trim()) ordered.push('chat');
  if (String(code || '').trim()) ordered.push('code');
  if (String(node || '').trim()) ordered.push('node');
  if (String(sched || '').trim()) ordered.push('sched');
  const seen = new Set();
  const out = [];
  for (const m of ordered) {
    if (!seen.has(m)) {
      seen.add(m);
      out.push(m);
    }
  }
  return out;
}

function sanitizeDoctor(doc, homeDir) {
  if (!doc || typeof doc !== 'object') return null;
  const rawChecks = Array.isArray(doc.checks) ? doc.checks : [];
  const checks = rawChecks.slice(0, 100).map((c) => {
    const ok = Boolean(c?.ok);
    const area = ['control', 'node', 'project'].includes(c?.area) ? c.area : 'other';
    let item = String(c?.item ?? '');
    if (item.startsWith('auth:')) {
      const parts = item.split(':');
      item = 'auth:' + (parts[1] || 'unknown');
    }
    item = scrubText(item, homeDir, 64);
    return {
      area,
      item,
      ok,
      ...(ok ? {} : { code: classifyErrorCode(c?.detail || c?.error || '') || 'unknown' }),
    };
  });
  const failed = checks.filter((c) => !c.ok).length;
  return {
    checkedAt: numOrNull(doc.checkedAt),
    summary: {
      total: Number.isSafeInteger(doc.summary?.total) ? doc.summary.total : checks.length,
      ok: Number.isSafeInteger(doc.summary?.ok) ? doc.summary.ok : (checks.length - failed),
      failed: Number.isSafeInteger(doc.summary?.failed) ? doc.summary.failed : failed,
    },
    checks,
  };
}

function summarizeJob(j, { now, isFree } = {}) {
  const startedAt = numOrNull(j.startedAt);
  const endedAt = numOrNull(j.endedAt);
  const durationMs = startedAt ? Math.max(0, (endedAt || now || Date.now()) - startedAt) : 0;
  const turns = Number.isSafeInteger(j.round) && j.round >= 0
    ? j.round
    : (Array.isArray(j.rounds) ? j.rounds.length : 0);
  const changedFilesCount = Array.isArray(j.files) ? j.files.length : 0;
  const errorCode = j.nodeFailure?.kind
    ? safeShort(j.nodeFailure.kind, 32)
    : classifyErrorCode(j.error, { executor: j.executor || '', free: Boolean(isFree?.(j.executor, j.model)) });
  return {
    id: safeId(j.id),
    found: true,
    status: safeShort(j.status, 32),
    executor: safeId(j.executor),
    model: safeModel(j.model),
    level: safeShort(j.level, 16),
    createdAt: numOrNull(j.createdAt),
    startedAt,
    endedAt,
    durationMs,
    turns,
    changedFilesCount,
    errorCode,
  };
}

function summarizeChat(c) {
  const msgs = Array.isArray(c.msgs) ? c.msgs : [];
  const messageCount = Number.isSafeInteger(c.messageCount) ? c.messageCount : msgs.length;
  const turns = Number.isSafeInteger(c.turns) ? c.turns : msgs.filter((m) => m?.role === 'user').length;
  const running = Boolean(c.running);
  let lastTurnStatus = safeShort(c.lastTurnStatus, 32);
  let errRaw = c.lastError || '';
  if (!lastTurnStatus) {
    if (running) {
      lastTurnStatus = 'running';
    } else {
      const lastErr = msgs.findLast((m) => m?.role === 'sys' && m?.err);
      const lastSys = msgs.findLast((m) => m?.role === 'sys');
      const lastAssistant = msgs.findLast((m) => m?.role === 'assistant');
      const lastUser = msgs.findLast((m) => m?.role === 'user');
      if (lastErr && (!lastAssistant || (lastErr.n || 0) > (lastAssistant.n || 0))) {
        lastTurnStatus = 'failed';
        errRaw = lastErr.text || '';
      } else if (lastSys && /已停止|中断/.test(String(lastSys.text || '')) && (!lastAssistant || (lastSys.n || 0) > (lastAssistant.n || 0))) {
        lastTurnStatus = 'stopped';
      } else if (lastAssistant) {
        lastTurnStatus = 'completed';
      } else if (lastUser) {
        lastTurnStatus = 'idle';
      } else {
        lastTurnStatus = 'idle';
      }
    }
  } else if (!errRaw && lastTurnStatus === 'failed') {
    const lastErr = msgs.findLast((m) => m?.role === 'sys' && m?.err);
    errRaw = lastErr?.text || '';
  }
  const executor = safeId(c.master || c.executor || 'claude');
  return {
    id: safeId(c.id),
    found: true,
    executor,
    model: safeModel(c.model || c.pick),
    permMode: safeShort(c.permMode || 'read', 24),
    messageCount,
    turns,
    running,
    lastTurnStatus,
    errorCode: lastTurnStatus === 'failed' || errRaw ? classifyErrorCode(errRaw, { executor }) : '',
  };
}

function summarizeCode(s) {
  const msgs = Array.isArray(s.msgs) ? s.msgs : [];
  const turnsArr = Array.isArray(s.turns) ? s.turns : [];
  const lastTurn = turnsArr.length ? turnsArr[turnsArr.length - 1] : null;
  const running = Boolean(s.running);
  const lastTurnStatus = safeShort(
    s.lastTurnStatus || (running ? 'running' : (lastTurn?.status || s.status || 'idle')),
    32
  );
  let errRaw = s.lastError || '';
  if (!errRaw && (lastTurnStatus === 'failed' || lastTurn?.status === 'failed')) {
    const lastErr = msgs.findLast((m) => m?.role === 'sys' && m?.err && (!lastTurn || m.turnN === lastTurn.n));
    errRaw = lastErr?.text || '';
  }
  const executor = safeId(s.executor);
  return {
    id: safeId(s.id),
    found: true,
    executor,
    model: safeModel(s.model || s.pick),
    permMode: safeShort(s.permMode, 24),
    messageCount: Number.isSafeInteger(s.messageCount) ? s.messageCount : msgs.length,
    turns: Number.isSafeInteger(s.turnsCount) ? s.turnsCount : turnsArr.length,
    running,
    lastTurnStatus,
    errorCode: lastTurnStatus === 'failed' || errRaw ? classifyErrorCode(errRaw, { executor }) : '',
  };
}

function summarizeNode(n, homeDir) {
  const execs = Array.isArray(n.executors) ? n.executors.map((e) => {
    const row = { id: safeId(e?.id) };
    if (typeof e?.caps?.version === 'string' && /^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(e.caps.version)) {
      row.version = e.caps.version;
    }
    if (typeof e?.caps?.resume?.supported === 'boolean') {
      row.resume = e.caps.resume.supported;
    }
    return row;
  }).filter((e) => e.id) : [];
  return {
    name: scrubText(n.name, homeDir, 64),
    found: true,
    platform: safeShort(n.platform, 32),
    online: Boolean(n.online),
    version: safeShort(n.version || n.codeVersion, 64),
    capabilities: {
      executors: execs,
      concurrency: Number.isSafeInteger(n.concurrency) && n.concurrency >= 0 ? n.concurrency : 0,
      requiresApproval: Boolean(n.requiresApproval),
      fileList: Boolean(n.fileList),
      viewCheck: Boolean(n.viewCheck),
      revertCheck: Boolean(n.revertCheck),
      verifyChecks: Boolean(n.verifyChecks),
      handoff: Boolean(n.handoff),
      toolsCheck: Boolean(n.toolsCheck),
      toolsProbe: Boolean(n.toolsProbe),
      accountSlots: Boolean(n.accountSlots),
      sandboxed: typeof n.sandboxed === 'string' ? safeShort(n.sandboxed, 24) : Boolean(n.sandboxed),
    },
  };
}

function formatScheduleWhitelisted(when) {
  if (!when || typeof when !== 'object') return '';
  if (when.kind === 'every' && Number.isFinite(Number(when.mins)) && Number(when.mins) > 0) {
    return `every:${Math.round(Number(when.mins))}m`;
  }
  if (when.kind === 'daily' && typeof when.at === 'string' && /^\d{2}:\d{2}$/.test(when.at)) {
    const days = Array.isArray(when.days) ? when.days.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6) : [];
    return days.length ? `daily:${when.at}:d${days.join(',')}` : `daily:${when.at}`;
  }
  return '';
}

function summarizeSched(s) {
  const fails = Number.isSafeInteger(s.fails) ? s.fails : 0;
  const status = !s.on && fails >= 3 ? 'auto_disabled' : (s.on ? 'enabled' : 'disabled');
  const rawSt = String(s.lastSt || '').trim().toLowerCase();
  let lastResultCode = '';
  if (['ok', 'done', 'applied', 'completed'].includes(rawSt)) lastResultCode = 'ok';
  else if (rawSt === 'check-red') lastResultCode = 'check_red';
  else if (rawSt === 'skipped') lastResultCode = 'skipped';
  else if (rawSt === 'failed' || fails > 0) lastResultCode = classifyErrorCode(s.note || '') || 'failed';
  return {
    id: safeId(s.id),
    found: true,
    schedule: formatScheduleWhitelisted(s.when),
    status,
    lastResultCode,
  };
}

function notFound(id, homeDir) {
  return { id: scrubText(id, homeDir, 64), found: false };
}

function buildReport({
  query = {},
  now = Date.now(),
  homeDir = '',
  edition = '',
  version,
  gitCommit,
  platform = process.platform,
  nodeVersion = process.version,
  features = {},
  executors = [],
  nodes = [],
  jobs = [],
  chats = [],
  codes = [],
  scheds = [],
  findChat = null,
  findCode = null,
  doctor = null,
  isFree = null,
} = {}) {
  const nodeList = Array.isArray(nodes) ? nodes : [];
  const execList = Array.isArray(executors) ? executors : [];
  const featOut = {};
  if (features && typeof features === 'object') {
    for (const [k, v] of Object.entries(features)) {
      if (/^[a-zA-Z][\w-]{0,40}$/.test(k)) featOut[k] = Boolean(v);
    }
  }

  const global = {
    edition: safeShort(edition, 32),
    version: version !== undefined ? scrubText(version, homeDir, 40) : detectVersion(),
    gitCommit: gitCommit !== undefined ? (/^[0-9a-f]{7,40}$/i.test(String(gitCommit)) ? String(gitCommit).slice(0, 7).toLowerCase() : '') : detectGitCommit(),
    platform: safeShort(platform, 32),
    nodeVersion: safeShort(nodeVersion, 32),
    features: featOut,
    nodes: {
      total: nodeList.length,
      online: nodeList.filter((n) => Boolean(n?.online)).length,
    },
    executors: execList.map((e) => {
      const installed = Boolean(e?.installed);
      const loggedIn = Boolean(e?.loggedIn);
      const authBad = Boolean(e?.authBad);
      const available = e?.available !== undefined ? Boolean(e.available) : (installed && loggedIn && !authBad);
      const unavailableCode = available
        ? ''
        : (!installed
          ? 'not_installed'
          : authBad
            ? 'auth'
            : !loggedIn
              ? 'not_logged_in'
              : (classifyErrorCode(e?.unavailableReason || e?.reason || '') || 'unavailable'));
      return {
        id: safeId(e?.id),
        available,
        installed,
        loggedIn,
        unavailableCode,
      };
    }).filter((e) => e.id),
    doctor: sanitizeDoctor(doctor, homeDir),
  };

  const modules = resolveModules(query);
  const context = {};
  const jobId = String(query.job || '').trim();
  const chatId = String(query.chat || '').trim();
  const codeId = String(query.code || '').trim();
  const nodeId = String(query.node || '').trim();
  const schedId = String(query.sched || '').trim();

  for (const mod of modules) {
    if (mod === 'job') {
      if (jobId) {
        const j = (Array.isArray(jobs) ? jobs : []).find((x) => x && x.id === jobId);
        context.job = j ? summarizeJob(j, { now, isFree }) : notFound(jobId, homeDir);
      } else {
        context.jobs = (Array.isArray(jobs) ? jobs : []).slice(-10).reverse().map((j) => summarizeJob(j, { now, isFree }));
      }
    } else if (mod === 'chat') {
      if (chatId) {
        const c = (typeof findChat === 'function' ? findChat(chatId) : null)
          || (Array.isArray(chats) ? chats : []).find((x) => x && x.id === chatId);
        context.chat = c ? summarizeChat(c) : notFound(chatId, homeDir);
      } else {
        context.chats = (Array.isArray(chats) ? chats : []).slice(-10).reverse().map(summarizeChat);
      }
    } else if (mod === 'code') {
      if (codeId) {
        const s = (typeof findCode === 'function' ? findCode(codeId) : null)
          || (Array.isArray(codes) ? codes : []).find((x) => x && x.id === codeId);
        context.code = s ? summarizeCode(s) : notFound(codeId, homeDir);
      } else {
        context.codes = (Array.isArray(codes) ? codes : []).slice(-10).reverse().map(summarizeCode);
      }
    } else if (mod === 'node') {
      if (nodeId) {
        const n = nodeList.find((x) => x && x.name === nodeId);
        context.node = n ? summarizeNode(n, homeDir) : notFound(nodeId, homeDir);
      } else {
        context.nodes = nodeList.map((n) => summarizeNode(n, homeDir));
      }
    } else if (mod === 'sched') {
      if (schedId) {
        const sc = (Array.isArray(scheds) ? scheds : []).find((x) => x && x.id === schedId);
        context.sched = sc ? summarizeSched(sc) : notFound(schedId, homeDir);
      } else {
        context.scheds = (Array.isArray(scheds) ? scheds : []).map(summarizeSched);
      }
    }
  }

  return {
    schemaVersion: 1,
    generatedAt: numOrNull(now) || Date.now(),
    modules,
    global,
    context,
  };
}

module.exports = {
  buildReport,
  classifyErrorCode,
  maskHome,
  resolveModules,
  sanitizeDoctor,
};
