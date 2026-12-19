'use strict';
// ============================================================================
// Codex app-server JSON-RPC 2.0 客户端（零依赖）：
//   通过 `codex app-server` 的标准输入输出运行线程、续接会话、接收流式事件，
//   并把服务端发来的批准请求（命令 / 改文件）与用户提问转发给回调（永不超时自动放行）。
// ============================================================================
const cp = require('node:child_process');
const platform = require('./platform/index.js');
const { redactStyle } = require('./flow-private-output.js');

const DEFAULT_LINE_LIMIT = 16 * 1024 * 1024;
function readBoundedLines(stream, limit, onLine, onOverflow) {
  const cap = Number.isSafeInteger(limit) && limit > 0 ? limit : DEFAULT_LINE_LIMIT;
  let buf = Buffer.alloc(0), used = 0, skipping = false;
  const emitLine = (raw) => onLine(raw.endsWith('\r') ? raw.slice(0, -1) : raw);
  stream?.on('data', (data) => {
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

const APPROVAL_METHODS = new Set([
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'execCommandApproval',
  'applyPatchApproval',
]);
const QUESTION_METHODS = new Set([
  'item/tool/requestUserInput',
  'requestUserInput',
]);

function open({
  command,
  args = ['app-server'],
  cwd,
  env,
  spawn = cp.spawn,
  kill = platform.killTree,
  grace = 300,
  requestTimeout = 30 * 60e3,
  lineLimit = DEFAULT_LINE_LIMIT,
  onError,
  redact = redactStyle,
}) {
  const started = Date.now();
  let child;
  try {
    const [exe, argv] = command && typeof command === 'object' && typeof command.cmd === 'string'
      ? [command.cmd, [...(Array.isArray(command.args) ? command.args.map(String) : []), ...args]]
      : platform.accountCommand(command, args);
    child = spawn(exe, argv, {
      cwd,
      env,
      shell: false,
      detached: platform.processGroup,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch {
    throw Error('无法启动 Codex app-server 进程');
  }
  const pending = new Map();
  let seq = 0;
  let exited = null;
  let exitTime = 0;
  let closing = null;
  let tail = Buffer.alloc(0);
  let clipped = false;
  let discarded = 0;
  let exitNotified = false;
  let handlers = { onNotification: null, onApproval: null, onQuestion: null, onExit: null };

  function notifyExit(err) {
    if (exitNotified) return;
    exitNotified = true;
    if (handlers.onExit) {
      try { handlers.onExit(err); } catch { /* 退出回调异常不影响清理 */ }
    }
  }

  function failAll(err) {
    if (!exited) exited = err;
    for (const req of pending.values()) req.reject(exited);
    pending.clear();
    notifyExit(exited);
  }

  child.once('exit', (code) => {
    exitTime = Date.now();
    failAll(Error('Codex app-server 进程退出（退出码 ' + (code ?? '未知') + '）'));
  });
  child.once('error', () => failAll(Error('无法启动 Codex app-server 进程')));
  child.stdin.on('error', () => { /* EPIPE 由 exit 统一收尾 */ });
  function appendStderr(bytes) {
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    clipped ||= buf.length + tail.length > 4096;
    tail = Buffer.from(Buffer.concat([tail, buf.subarray(-4096)]).subarray(-4096));
  }
  child.stderr.on('data', appendStderr);

  function send(msg) {
    if (exited || child.stdin.destroyed || child.stdin.writableEnded) return false;
    child.stdin.write(JSON.stringify(msg) + '\n');
    return true;
  }

  function request(method, params, { timeout = requestTimeout, signal } = {}) {
    if (exited || closing) return Promise.reject(exited || Error('Codex app-server 已关闭'));
    const id = ++seq;
    return new Promise((resolve, reject) => {
      let timer = null;
      const done = (fn, val) => {
        pending.delete(id);
        if (timer) clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        fn(val);
      };
      const onAbort = () => done(reject, Error('Codex 请求已取消'));
      if (timeout > 0) {
        timer = setTimeout(() => done(reject, Error('Codex 请求超时')), timeout);
        timer.unref?.();
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      pending.set(id, { resolve: (r) => done(resolve, r), reject: (e) => done(reject, e) });
      if (!send({ jsonrpc: '2.0', id, method, params })) done(reject, Error('Codex app-server 已关闭'));
    });
  }

  function notify(method, params) {
    return send(params === undefined ? { jsonrpc: '2.0', method } : { jsonrpc: '2.0', method, params });
  }

  async function handleServerRequest(id, method, params) {
    if (APPROVAL_METHODS.has(method)) {
      let result = { decision: 'decline' };
      try {
        if (handlers.onApproval) {
          const r = await handlers.onApproval(method, params || {});
          if (r && typeof r === 'object') result = r;
        }
      } catch {
        result = { decision: 'decline' };
      }
      send({ jsonrpc: '2.0', id, result });
      return;
    }
    if (QUESTION_METHODS.has(method)) {
      let result = { answers: {} };
      try {
        if (handlers.onQuestion) {
          const r = await handlers.onQuestion(method, params || {});
          if (r && typeof r === 'object') result = r;
        }
      } catch {
        result = { answers: {} };
      }
      send({ jsonrpc: '2.0', id, result });
      return;
    }
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found: ' + method } });
  }

  readBoundedLines(child.stdout, lineLimit, (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try { msg = JSON.parse(trimmed); } catch { discarded++; return; }
    if (!msg || typeof msg !== 'object') return;
    const { id, method, params } = msg;
    if (!method && id != null) {
      const req = pending.get(id);
      if (!req) return;
      if (msg.error) req.reject(Error(msg.error.message || 'Codex 请求失败'));
      else req.resolve(msg.result);
      return;
    }
    if (method && id != null) {
      void handleServerRequest(id, method, params);
      return;
    }
    if (method && handlers.onNotification) {
      try { handlers.onNotification(method, params || {}); } catch { /* 单条通知解析失败不中断连接 */ }
    }
  }, () => {
    discarded++;
    const msg = 'Codex 输出单行超过长度上限，已丢弃';
    appendStderr(msg + '\n');
    try { onError?.(Error(msg)); } catch { /* 错误回调异常不影响主循环 */ }
  });

  function close() {
    if (closing) return closing;
    try { child.stdin.end(); } catch { /* 已关闭 */ }
    closing = new Promise((resolve) => {
      const finish = async () => {
        try {
          if (child.pid > 0) {
            if (platform.windows && exitTime) await platform.killOrphanTrees(child.pid, started, exitTime);
            else await kill(child.pid);
          }
        } catch { /* 进程可能已退出 */ }
        finally {
          failAll(exited || Error('Codex app-server 已关闭'));
          resolve();
        }
      };
      const t = setTimeout(finish, grace);
      t.unref?.();
    });
    return closing;
  }

  return {
    get pid() { return child.pid; },
    get discarded() { return discarded; },
    get stderr() {
      const text = clipped ? tail.toString().replace(/^[^\n]*/, '[已打码]') : tail.toString();
      return redactStyle(redact(text));
    },
    setHandlers(next) {
      handlers = { ...handlers, ...next };
      if (exited && next?.onExit && !exitNotified) {
        notifyExit(exited);
      } else if (exited && next?.onExit) {
        try { next.onExit(exited); } catch { /* 已退出时通知新注册回调 */ }
      }
    },
    async initialize() {
      const res = await request('initialize', { clientInfo: { name: 'vpsc-code', version: '1.0.0' } });
      notify('initialized');
      return res;
    },
    startThread: (params) => request('thread/start', params),
    resumeThread: (params) => request('thread/resume', params),
    startTurn: (params, opts) => request('turn/start', params, opts),
    interruptTurn: (params) => request('turn/interrupt', params, { timeout: 5000 }).catch(() => null),
    request,
    notify,
    close,
  };
}

module.exports = { open, APPROVAL_METHODS, QUESTION_METHODS, DEFAULT_LINE_LIMIT };
