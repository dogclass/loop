'use strict';
const cp = require('node:child_process');
const path = require('node:path');
const platform = require('./platform/index.js');
const { redactStyle } = require('./flow-private-output.js');

const DEFAULT_LINE_LIMIT = 16 * 1024 * 1024;
function readBoundedLines(stream, limit, onLine, onOverflow) {
  const cap = Number.isSafeInteger(limit) && limit > 0 ? limit : DEFAULT_LINE_LIMIT;
  let buf = Buffer.alloc(0), used = 0, skipping = false;
  const emitLine = raw => onLine(raw.endsWith('\r') ? raw.slice(0, -1) : raw);
  stream?.on('data', data => {
    const block = Buffer.isBuffer(data) ? data : Buffer.from(data);
    for (let start = 0; start < block.length;) {
      const lf = block.indexOf(10, start);
      if (skipping) {
        if (lf < 0) return;
        skipping = false;
        start = lf + 1;
        continue;
      }
      const end = lf < 0 ? block.length : lf;
      const size = used + (end - start);
      if (size > cap) {
        used = 0;
        buf = Buffer.alloc(0);
        onOverflow(size);
        if (lf < 0) {
          skipping = true;
          return;
        }
        start = lf + 1;
        continue;
      }
      if (!used && lf >= 0) {
        emitLine(block.toString('utf8', start, end));
      } else {
        if (size > buf.length) {
          const next = Buffer.allocUnsafe(Math.min(cap, Math.max(4096, size, 2 * buf.length)));
          buf.copy(next, 0, 0, used);
          buf = next;
        }
        block.copy(buf, used, start, end);
        used = size;
        if (lf < 0) break;
        const line = buf.toString('utf8', 0, size);
        used = 0;
        emitLine(line);
      }
      start = end + 1;
    }
  });
  stream?.on('end', () => {
    if (!skipping && used > 0) {
      const line = buf.toString('utf8', 0, used);
      used = 0;
      buf = Buffer.alloc(0);
      emitLine(line);
    }
  });
}

function configuredAgents(config, enabled) {
  if (!enabled || !Array.isArray(config?.acpAgents)) return [];
  const seen = new Set(['agy', 'claude']);
  return config.acpAgents.flatMap(row => {
    if (!row || typeof row.id !== 'string' || !/^[a-z][a-z0-9_-]{0,39}$/.test(row.id) || seen.has(row.id) ||
        typeof row.name !== 'string' || !row.name.trim() || typeof row.command !== 'string' || !path.isAbsolute(row.command) ||
        (platform.windows && !/^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/i.test(row.command)) ||
        row.command.includes('\0') || !Array.isArray(row.args) || !row.args.every(a => typeof a === 'string' && !a.includes('\0'))) return [];
    seen.add(row.id);
    return [{ id: row.id, name: row.name.trim(), command: row.command, args: [...row.args] }];
  });
}

function open({ command, args = [], cwd, env, spawn = cp.spawn, kill = platform.killTree, grace = 300,
  timeout = 30 * 60e3, idleTimeout = timeout, maxTimeout = 6 * 3600e3, permissionTimeout = 5000,
  lineLimit = DEFAULT_LINE_LIMIT, onError, redact = redactStyle, onUpdate: sessionUpdate }) {
  const started = Date.now();
  let child;
  const exe = command && typeof command === 'object' && typeof command.cmd === 'string' ? command.cmd : command;
  const argv = command && typeof command === 'object' && typeof command.cmd === 'string'
    ? [...(Array.isArray(command.args) ? command.args.map(String) : []), ...args]
    : args;
  try { child = spawn(exe, argv, { cwd, env, shell: false, detached: platform.processGroup, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }); }
  catch { throw Error('无法启动 Agent 进程'); }
  const pending = new Map(), turns = new Map();
  let sequence = 0, discarded = 0, exited, exitTime, closing, clipped = false, tail = Buffer.alloc(0);
  function fail(error) {
    exited = error;
    for (const req of pending.values()) req.reject(error);
  }
  child.once('exit', code => {
    exitTime = Date.now();
    fail(Error('Agent 进程退出（退出码 ' + (code ?? '未知') + '）'));
  });
  child.once('error', () => fail(Error('无法启动 Agent 进程')));
  child.stdin.on('error', () => {}); // EPIPE 可先于 exit；挂起请求由 exit 或请求超时统一结束。
  function appendStderr(bytes) {
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    clipped ||= buf.length + tail.length > 4096;
    tail = Buffer.from(Buffer.concat([tail, buf.subarray(-4096)]).subarray(-4096));
  }
  child.stderr.on('data', appendStderr);
  function send(message) {
    if (exited || child.stdin.destroyed || child.stdin.writableEnded) return false;
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
    return true;
  }
  function request(method, params, signal, { idle = false, turn = null } = {}) {
    if (exited || closing) return Promise.reject(exited || Error('ACP 已关闭'));
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      let settled = false;
      let idleTimer = null;
      let maxTimer = null;
      let pausedCount = 0;
      const abort = () => done(reject, Error('ACP 请求已取消'));
      function clearTimers() {
        clearTimeout(idleTimer); idleTimer = null;
        clearTimeout(maxTimer); maxTimer = null;
      }
      function armIdle() {
        if (settled || pausedCount > 0) return;
        clearTimeout(idleTimer);
        idleTimer = idleTimeout > 0 ? setTimeout(() => done(reject, Error('ACP 请求超时')), idleTimeout) : null;
      }
      function pauseIdle() {
        if (settled) return;
        pausedCount++;
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      function resumeIdle() {
        if (settled) return;
        pausedCount = Math.max(0, pausedCount - 1);
        if (pausedCount === 0) armIdle();
      }
      if (idle) {
        armIdle();
        if (maxTimeout > 0) maxTimer = setTimeout(() => done(reject, Error('ACP 请求总时长超时')), maxTimeout);
        if (turn) {
          turn._onActivity = armIdle;
          turn._pauseIdle = pauseIdle;
          turn._resumeIdle = resumeIdle;
        }
      } else if (timeout > 0) {
        idleTimer = setTimeout(() => done(reject, Error('ACP 请求超时')), timeout);
      }
      signal?.addEventListener('abort', abort, { once: true });
      function done(fn, value) {
        if (settled) return;
        settled = true;
        pending.delete(id); clearTimers(); signal?.removeEventListener('abort', abort); fn(value);
      }
      pending.set(id, { resolve: r => done(resolve, r), reject: e => done(reject, e) });
      if (!send({ id, method, params })) done(reject, Error('ACP 已关闭'));
    });
  }
  async function permission(id, params, turn) {
    const options = Array.isArray(params.options) ? params.options.filter(o => typeof o?.optionId === 'string' && typeof o.kind === 'string') : [];
    let selected, timer;
    // 挂起等用户批准期间暂停无响应计时器，避免人工思考导致 prompt 误判超时
    turn?._pauseIdle?.();
    try {
      if (!turn?.onPermission || turn.cancelled) throw Error();
      const pendingPerm = Promise.resolve().then(() => turn.onPermission(params.toolCall, options));
      selected = permissionTimeout > 0
        ? await Promise.race([pendingPerm, new Promise((_, reject) => { timer = setTimeout(reject, permissionTimeout); })])
        : await pendingPerm;
    } catch { selected = options.find(o => o.kind === 'reject_once')?.optionId ?? options.find(o => o.kind?.startsWith('reject_'))?.optionId; }
    finally {
      clearTimeout(timer);
      turn?._resumeIdle?.();
    }
    if (turn !== turns.get(params.sessionId) || turn?.cancelled) selected = null;
    const outcome = options.filter(o => o.optionId === selected).length === 1 ? { outcome: 'selected', optionId: selected } : { outcome: 'cancelled' };
    send({ id, result: { outcome } });
  }
  readBoundedLines(child.stdout, lineLimit, line => {
    let msg;
    try { msg = JSON.parse(line); } catch { discarded++; return; }
    if (!msg || msg.jsonrpc !== '2.0') return;
    const { id, method, params = {} } = msg;
    if (!method) {
      const req = pending.get(id);
      if (msg.error) req?.reject(Error('Agent 请求失败'));
      else if (Object.hasOwn(msg, 'result')) req?.resolve(msg.result);
    } else if (id != null) {
      if (method === 'session/request_permission') void permission(id, params || {}, turns.get(params?.sessionId));
      else send({ id, error: { code: -32601, message: 'Method not found' } });
    } else if (method === 'session/update') {
      const turn = turns.get(params?.sessionId);
      if (turn) turn._onActivity?.();
      if (!turn?.cancelled && turn?.onUpdate) {
        try { turn.onUpdate(params.update); } catch { cancel(params.sessionId); }
      } else if (!turn && sessionUpdate) {
        try { sessionUpdate(params.update); } catch { /* 忽略会话级更新回调异常 */ }
      }
    }
  }, () => {
    discarded++;
    const msg = 'ACP 输出单行超过长度上限，已丢弃';
    appendStderr(msg + '\n');
    try { onError?.(Error(msg)); } catch { /* 错误回调异常不影响主循环 */ }
  });
  function cancel(sessionId) {
    const turn = turns.get(sessionId);
    if (turn) turn.cancelled = true;
    send({ method: 'session/cancel', params: { sessionId } });
  }
  function close() {
    if (closing) return closing;
    child.stdin.end();
    closing = new Promise((resolve, reject) => setTimeout(async () => {
      try {
        if (child.pid > 0) {
          if (platform.windows && exitTime) await platform.killOrphanTrees(child.pid, started, exitTime);
          else await kill(child.pid);
        }
        resolve();
      } catch { reject(Error('无法结束 Agent 进程树')); }
      finally { fail(exited || Error('ACP 已关闭')); }
    }, grace));
    return closing;
  }
  return {
    pid: child.pid, get discarded() { return discarded; },
    get stderr() {
      // 截断可能切掉凭据前缀，残缺的第一行不能原样交付。
      const text = clipped ? tail.toString().replace(/^[^\n]*/, '[已打码]') : tail.toString();
      return redactStyle(redact(text));
    },
    initialize: () => request('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } }),
    newSession: params => request('session/new', params),
    loadSession: params => request('session/load', params),
    resumeSession: params => request('session/resume', params),
    // 分叉（UX-C ①）：反重力 1.5.27 只整份复制，调用方只在最后一轮上用
    forkSession: params => request('session/fork', params),
    // 换会话用的模型（ACP 的 session/set_model，对方在 session.models 里列了才有得换）
    setModel: (sessionId, modelId) => request('session/set_model', { sessionId, modelId }),
    // ACP 会话配置项（反重力 1.5.27 有 model / thought_level / mode；取值随模型变）
    setConfigOption: (sessionId, configId, value) => request('session/set_config_option', { sessionId, configId, value }),
    // 换会话权限模式（ACP 的 session/set_mode，对方在 session.modes 里列了才有得换）
    setMode: (sessionId, modeId) => request('session/set_mode', { sessionId, modeId }),
    async prompt(sessionId, text, { signal, images = [], ...turn } = {}) {
      if (turns.has(sessionId) || signal?.aborted) throw Error('ACP 会话忙或已取消');
      turns.set(sessionId, turn);
      const abort = () => cancel(sessionId);
      signal?.addEventListener('abort', abort, { once: true });
      // 图片块（ACP ContentBlock image）：调用方先确认对方握手报了 promptCapabilities.image
      const prompt = [{ type: 'text', text }, ...images.map((im) => ({ type: 'image', mimeType: im.mimeType, data: im.data }))];
      try { return await request('session/prompt', { sessionId, prompt }, signal, { idle: true, turn }); }
      finally { turns.delete(sessionId); signal?.removeEventListener('abort', abort); }
    }, cancel, close,
  };
}

function waitRetry(ms, signal) {
  if (!(ms > 0)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(Error('ACP 连接已取消'));
    const onAbort = () => { clearTimeout(timer); reject(Error('ACP 连接已取消')); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

// 连接阶段各步自己的超时：卡住不回也算失败，进下面的重试（不然要等 open 的 30 分钟请求超时）。
// 反重力 1.5.27 本机实测（12-09）：initialize 0.2–0.6 秒；session/new / resume 5.7–16.9 秒，
// 带一个晚 20 秒或永远不回握手的 MCP 也一样 —— 它自己限着等 MCP 的时间，注入 MCP 慢不会拖过这个上限。
function stageTimeout(p, ms, what) {
  if (!(ms > 0)) return p;
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(Error('ACP 连接超时（' + what + '）')), ms); });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

// 连接阶段（spawn + initialize + session/new|load|resume）失败或超时重试 1 次：
// 杀掉旧进程、隔 1–2 秒重起一次；第二次还失败才报错。prompt 发出后绝不经过这里重发。
async function connect(openOpts, {
  sessionParams = {},
  sessionId = '',
  mode = '',
  retries = 1,
  retryDelay = 1500,
  initTimeout = 60e3,
  sessionTimeout = 120e3,
  signal,
  isStopped,
  onClient,
} = {}) {
  const maxAttempts = Math.max(1, 1 + Math.max(0, Math.floor(Number(retries) || 0)));
  const sessionMode = mode || (sessionId ? 'resume' : 'new');
  const stopped = () => Boolean(signal?.aborted || isStopped?.());
  let lastError;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (stopped()) throw Error('ACP 连接已取消');
    let client = null;
    try {
      client = open(openOpts);
      onClient?.(client, attempt);
      const init = await stageTimeout(client.initialize(), initTimeout, 'initialize');
      if (stopped()) {
        await client.close().catch(() => { /* 已停止时清理旧进程 */ });
        throw Error('ACP 连接已取消');
      }
      let session;
      if (sessionMode === 'load') session = await stageTimeout(client.loadSession({ ...sessionParams, sessionId }), sessionTimeout, 'session/load');
      else if (sessionMode === 'resume') session = await stageTimeout(client.resumeSession({ ...sessionParams, sessionId }), sessionTimeout, 'session/resume');
      else session = await stageTimeout(client.newSession(sessionParams), sessionTimeout, 'session/new');
      if (stopped()) {
        await client.close().catch(() => { /* 已停止时清理旧进程 */ });
        throw Error('ACP 连接已取消');
      }
      return { client, init, session, attempts: attempt + 1 };
    } catch (err) {
      lastError = err;
      if (client) await client.close().catch(() => { /* 连接失败后尽力杀掉旧进程树 */ });
      if (stopped()) throw err;
      if (attempt + 1 < maxAttempts) {
        const delay = typeof retryDelay === 'function' ? retryDelay(attempt) : retryDelay;
        await waitRetry(delay, signal);
      }
    }
  }
  throw lastError;
}

module.exports = { open, connect, configuredAgents, DEFAULT_LINE_LIMIT };
