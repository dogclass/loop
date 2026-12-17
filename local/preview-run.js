'use strict';
// ============================================================================
// 回环 HTML 预览「试运行脚本」本机服务模块（零依赖，纯内存）
//   - 票据只存内存，不落盘、不进日志；随机票据 256 位（>= 128 位）
//   - 最多 8 张有效票、5 分钟不用作废、同一文件新票立即作废旧票
//   - 路由判断、参数校验、响应头、脚本前置均写成纯函数，不起端口也可完整单测
// ============================================================================
const crypto = require('crypto');
const path = require('path');

const MAX_TICKETS = 8;
const TICKET_TTL_MS = 5 * 60 * 1000;
const MAX_HTML_BYTES = 1 << 20; // 与上游 remote/flow-file.js 的 TEXT_MAX（1 MiB）保持一致
const TICKET_RE = /^[0-9a-f]{64}$/;
const PREVIEW_PATH_RE = /^\/preview-run\/([^/]+)$/;
const FRAME_DESTS = new Set(['iframe', 'frame', 'fencedframe', 'embed', 'object']);

// 逐条对应验收 docs/acceptance/loop-w4-run.md「N 单 · 本机服务」第 2 条：
// 必须以 sandbox allow-scripts 开头，即使直接在窗口地址栏打开该地址也保持隔离身份。
const PREVIEW_CSP = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-src 'none'; child-src 'none'; worker-src 'none'; object-src 'none'; manifest-src 'none'; webrtc 'block'";

// 关掉所有敏感浏览器能力（摄像头、麦克风、定位、剪贴板、全屏、支付、USB 等）。
const PERMISSIONS_POLICY = [
  'camera=()',
  'microphone=()',
  'geolocation=()',
  'clipboard-read=()',
  'clipboard-write=()',
  'fullscreen=()',
  'payment=()',
  'usb=()',
  'bluetooth=()',
  'hid=()',
  'serial=()',
  'midi=()',
  'display-capture=()',
  'screen-wake-lock=()',
  'autoplay=()',
  'accelerometer=()',
  'gyroscope=()',
  'magnetometer=()',
  'picture-in-picture=()',
  'publickey-credentials-get=()',
].join(', ');

const NOT_FOUND_HEADERS = Object.freeze({
  'content-type': 'text/plain; charset=utf-8',
  'content-security-policy': "sandbox; default-src 'none'",
  'x-content-type-options': 'nosniff',
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'x-dns-prefetch-control': 'off',
  'cross-origin-resource-policy': 'same-origin',
});

// 仅作为多一层纵深加固，绝不能当成唯一防线：
// 页面仍可能设法拿到新的全局对象（例如内核差异或子上下文），真正的网络/WebRTC/身份隔离
// 依赖响应头里的 CSP + sandbox、主服务的框内白名单与来源检查，以及外壳层的 WebRTC 禁用。
const GUARD_SCRIPT = '<script>' +
  '(function(){"use strict";' +
  'function blocked(){throw new Error("试运行预览已禁用此接口");}' +
  'function lock(obj,key,desc){if(!obj)return;try{delete obj[key];}catch(e){/* 不可删除属性跳过 */}try{Object.defineProperty(obj,key,desc);}catch(e){/* 不可重定义属性跳过 */}}' +
  'var dFn={value:blocked,writable:false,configurable:false,enumerable:false};' +
  'var dOff={value:undefined,writable:false,configurable:false,enumerable:false};' +
  'var g=typeof globalThis!=="undefined"?globalThis:window;' +
  'var wp=typeof Window!=="undefined"&&Window.prototype;' +
  'var rtc=["RTCPeerConnection","webkitRTCPeerConnection","mozRTCPeerConnection","RTCDataChannel","RTCIceTransport","RTCDtlsTransport","RTCSctpTransport","WebTransport","RTCSessionDescription","RTCIceCandidate"];' +
  'for(var i=0;i<rtc.length;i++){lock(wp,rtc[i],dFn);lock(g,rtc[i],dFn);}' +
  'lock(wp,"open",dFn);lock(g,"open",dFn);' +
  'if(typeof navigator!=="undefined"&&navigator){' +
  'var np=Object.getPrototypeOf(navigator);' +
  'if(np&&np!==Object.prototype){lock(np,"sendBeacon",dFn);lock(np,"serviceWorker",dOff);}' +
  'lock(navigator,"sendBeacon",dFn);lock(navigator,"serviceWorker",dOff);' +
  '}' +
  '})();' +
  '</script>';

// 紧贴在合法 DOCTYPE 之后插入（保留标准模式，不触发怪异模式）；没有 DOCTYPE 时直接插在最前面（跳过可选 BOM）。
// 正则禁止 DOCTYPE 内出现 < 或 >，确保页面自身任何标签或脚本都无法排在前面。
const LEADING_DOCTYPE_RE = /^(\uFEFF?[ \t\r\n]*<!doctype\s+html(?:\s[^<>]*)?>)/i;

function injectGuardScript(html) {
  const src = String(html ?? '');
  const m = LEADING_DOCTYPE_RE.exec(src);
  if (m) return m[1] + GUARD_SCRIPT + src.slice(m[1].length);
  if (src.startsWith('\uFEFF')) return '\uFEFF' + GUARD_SCRIPT + src.slice(1);
  return GUARD_SCRIPT + src;
}

function previewHeaders() {
  return {
    'content-type': 'text/html; charset=utf-8',
    'content-security-policy': PREVIEW_CSP,
    'x-content-type-options': 'nosniff',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
  'x-dns-prefetch-control': 'off',
    'cross-origin-resource-policy': 'same-origin',
    'permissions-policy': PERMISSIONS_POLICY,
  };
}

function isPreviewRunPath(pathname) {
  return typeof pathname === 'string' && PREVIEW_PATH_RE.test(pathname);
}

// 统一的主服务请求守卫（Host / Origin / Sec-Fetch-Site / 框内加载白名单）。
// 返回 null 表示放行，否则返回 { status, error }。
function checkRequestGuard(req, pathname, { okHosts }) {
  const headers = req?.headers || {};
  const host = headers.host;
  if (!Array.isArray(okHosts) || !okHosts.includes(host)) {
    return { status: 403, error: 'bad host' };
  }
  const origin = headers.origin;
  if (origin && origin !== 'http://' + host) {
    return { status: 403, error: 'bad origin' };
  }
  // 别的网页（包括同机其他端口、以及 sandbox 后的不透明来源）不能调接口或跳到受保护入口：
  // 浏览器带 Sec-Fetch-Site 时，只放行 same-origin（控制台自己）和 none（地址栏直接打开）；
  // 本机命令行工具不带该头，不受影响。
  const sfs = typeof headers['sec-fetch-site'] === 'string' ? headers['sec-fetch-site'] : '';
  const protectedPath = pathname.startsWith('/api/') || pathname === '/launch' || pathname === '/preview-run' || pathname.startsWith('/preview-run/');
  if (sfs && sfs !== 'same-origin' && sfs !== 'none' && protectedPath) {
    return { status: 403, error: 'cross-site' };
  }
  // 框内加载白名单：Sec-Fetch-Dest 为 iframe / frame / embed / object 时，主服务只放行 GET /preview-run/<票据>。
  const dest = typeof headers['sec-fetch-dest'] === 'string' ? headers['sec-fetch-dest'].trim().toLowerCase() : '';
  if (FRAME_DESTS.has(dest)) {
    if (req.method !== 'GET' || !isPreviewRunPath(pathname)) {
      return { status: 403, error: '不允许在框内加载这个地址' };
    }
  }
  return null;
}

// 与 remote/flow-file.js 的 relative() 保持一致的相对路径检查（上游读文件还会再校验真路径与符号链接）。
function validRelPath(name, platformName = process.platform) {
  if (typeof name !== 'string' || !name || name.includes('\0') || /[\\:]/.test(name)) return false;
  return !name.split('/').some((seg) => (
    !seg || seg === '.' || seg === '..' || /^\.git$/i.test(seg) ||
    (platformName === 'win32' && (/[ .]$/.test(seg) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(seg)))
  ));
}

function isHtmlExt(relPath) {
  const ext = path.posix.extname(relPath).toLowerCase();
  return ext === '.html' || ext === '.htm';
}

function validatePreviewRequest(body, { platformName = process.platform } = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, status: 400, error: '请求内容格式不对' };
  }
  const { kind, id } = body;
  const relPath = body.path;
  if (kind !== 'flow' && kind !== 'code') {
    return { ok: false, status: 400, error: '这类文件不支持试运行（只支持任务或 Code 工作目录里的 .html / .htm 文件）', code: 'UNSUPPORTED_TYPE' };
  }
  if (typeof id !== 'string' || !id || id.trim() !== id || id.length > 200 || /[\0\r\n]/.test(id)) {
    return { ok: false, status: 400, error: '缺少有效的单号或会话编号' };
  }
  if (!validRelPath(relPath, platformName)) {
    return { ok: false, status: 400, error: '文件路径无效' };
  }
  if (!isHtmlExt(relPath)) {
    return { ok: false, status: 400, error: '这类文件不支持试运行（只支持工作目录里的 .html / .htm 文件）', code: 'UNSUPPORTED_TYPE' };
  }
  const agentPath = (kind === 'flow' ? '/flow/file' : '/flow/code/file') +
    '?id=' + encodeURIComponent(id) + '&path=' + encodeURIComponent(relPath);
  return {
    ok: true,
    kind,
    id,
    path: relPath,
    fileKey: JSON.stringify([kind, id, relPath]),
    agentPath,
  };
}

function createPreviewRun({
  maxTickets = MAX_TICKETS,
  ttlMs = TICKET_TTL_MS,
  maxBytes = MAX_HTML_BYTES,
  now = Date.now,
  randomTicket = () => crypto.randomBytes(32).toString('hex'),
  platformName = process.platform,
} = {}) {
  const tickets = new Map(); // ticket -> { ticket, fileKey, path, sha256, html, createdAt, lastUsed }
  const byFile = new Map();  // fileKey -> ticket

  function remove(ticket) {
    const entry = tickets.get(ticket);
    if (!entry) return;
    tickets.delete(ticket);
    if (byFile.get(entry.fileKey) === ticket) byFile.delete(entry.fileKey);
  }

  function prune() {
    const t = now();
    for (const [ticket, entry] of tickets) {
      if (t - entry.lastUsed >= ttlMs) remove(ticket);
    }
  }

  function put({ fileKey, path: relPath, html, sha256 = '' }) {
    prune();
    if (typeof html !== 'string') {
      throw Object.assign(new Error('这类文件不支持试运行'), { status: 400, code: 'UNSUPPORTED_TYPE' });
    }
    if (Buffer.byteLength(html, 'utf8') > maxBytes) {
      throw Object.assign(new Error('文件超过 1 MiB 上限，不支持试运行'), { status: 413 });
    }
    // 同一文件开新票时立即作废旧票，避免旧票继续可用且不白占名额。
    const prev = byFile.get(fileKey);
    if (prev) remove(prev);
    // 超过上限时淘汰最久未使用的票据。
    while (tickets.size >= maxTickets) {
      const oldest = tickets.keys().next().value;
      if (!oldest) break;
      remove(oldest);
    }
    const ticket = randomTicket();
    const t = now();
    const entry = {
      ticket,
      fileKey,
      path: relPath,
      sha256,
      html: injectGuardScript(html),
      createdAt: t,
      lastUsed: t,
    };
    tickets.set(ticket, entry);
    byFile.set(fileKey, ticket);
    return {
      ticket,
      url: '/preview-run/' + ticket,
      path: relPath,
      sha256,
      expiresIn: ttlMs,
    };
  }

  function get(ticket) {
    if (typeof ticket !== 'string' || !TICKET_RE.test(ticket)) return null;
    const entry = tickets.get(ticket);
    if (!entry) return null;
    const t = now();
    if (t - entry.lastUsed >= ttlMs) {
      remove(ticket);
      return null;
    }
    // 刷新最近使用时间并移至 Map 末尾（LRU）。
    entry.lastUsed = t;
    tickets.delete(ticket);
    tickets.set(ticket, entry);
    return { html: entry.html, headers: previewHeaders() };
  }

  async function issue(body, { readFile, checkFresh } = {}) {
    const v = validatePreviewRequest(body, { platformName });
    if (!v.ok) {
      return { status: v.status, body: { error: v.error, ...(v.code && { code: v.code }) } };
    }
    let fileRes;
    try {
      fileRes = await readFile(v.agentPath, v);
    } catch (e) {
      if (e?.status) return { status: e.status, body: { error: e.message || '读取文件失败' } };
      if (e?.message === '隧道未连接') return { status: 503, body: { error: '后台服务还没连上，请稍后再试' } };
      if (e?.message === '超时') return { status: 504, body: { error: '读取文件超时，请重试' } };
      return { status: 502, body: { error: e?.message || '读取文件失败' } };
    }
    if (checkFresh && !checkFresh()) {
      return { status: 409, body: { error: '服务器已切换，请刷新后重试' } };
    }
    if (!fileRes || fileRes.kind !== 'text' || typeof fileRes.text !== 'string' || (fileRes.mime && fileRes.mime !== 'text/html')) {
      return { status: 400, body: { error: '这类文件不支持试运行（只支持可读取的 HTML 文本文件）', code: 'UNSUPPORTED_TYPE' } };
    }
    if (fileRes.path && fileRes.path !== v.path) {
      return { status: 502, body: { error: '读取到的文件与请求不一致，请重试' } };
    }
    if (Buffer.byteLength(fileRes.text, 'utf8') > maxBytes) {
      return { status: 413, body: { error: '文件超过 1 MiB 上限，不支持试运行' } };
    }
    const issued = put({ fileKey: v.fileKey, path: v.path, html: fileRes.text, sha256: fileRes.sha256 || '' });
    return { status: 200, body: issued };
  }

  function serve(req, res, pathname) {
    if (req.method !== 'GET') {
      res.writeHead(405, { ...NOT_FOUND_HEADERS });
      return res.end('Method Not Allowed');
    }
    const m = PREVIEW_PATH_RE.exec(pathname);
    const hit = m ? get(m[1]) : null;
    if (!hit) {
      res.writeHead(404, { ...NOT_FOUND_HEADERS });
      return res.end('预览已失效或不存在');
    }
    res.writeHead(200, hit.headers);
    return res.end(hit.html);
  }

  function clear() {
    tickets.clear();
    byFile.clear();
  }

  function size() {
    prune();
    return tickets.size;
  }

  return {
    issue,
    put,
    get,
    serve,
    prune,
    clear,
    size,
    maxTickets,
    ttlMs,
    maxBytes,
  };
}

module.exports = {
  MAX_TICKETS,
  TICKET_TTL_MS,
  MAX_HTML_BYTES,
  TICKET_RE,
  FRAME_DESTS,
  PREVIEW_CSP,
  PERMISSIONS_POLICY,
  NOT_FOUND_HEADERS,
  GUARD_SCRIPT,
  previewHeaders,
  injectGuardScript,
  isPreviewRunPath,
  checkRequestGuard,
  validRelPath,
  isHtmlExt,
  validatePreviewRequest,
  createPreviewRun,
};
