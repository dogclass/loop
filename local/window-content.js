'use strict';
const { randomBytes } = require('crypto');

const FRAME_HOST_RE = /^[a-z0-9.-]+$/i;
const FRAME_ORIGIN_RE = /^http:\/\/[a-z0-9.-]+:\d{1,5}$/i;

// 按版本、启用功能和实际配置端口计算主窗口允许嵌入的 frame-src 名单：
// - 回环（--loop）或未起浏览器代理（localControl）时，只需要 'self'（含 /preview-run/<票据> 与静态 srcdoc）。
// - 3900 个人版 / 3910 发行版控制台在启用终端、桌面功能时，仅放行对应本机代理端口的精确 http://<host>:<port> 来源。
function frameSources({ loop = false, localControl = false, features = {}, localPorts = {}, host = '' } = {}) {
  const out = new Set(["'self'"]);
  if (loop || localControl) return [...out];
  if (typeof host !== 'string' || !FRAME_HOST_RE.test(host)) return [...out];
  const addPort = (raw) => {
    const n = Number(raw);
    if (Number.isInteger(n) && n >= 1 && n <= 65535) out.add(`http://${host}:${n}`);
  };
  if (features?.term) addPort(localPorts?.ttyd);
  if (features?.desktop) {
    addPort(localPorts?.stream);
    addPort(localPorts?.novnc);
  }
  if (features?.term) addPort(localPorts?.workbench);
  return [...out];
}

// 同一窗口既展示控制面数据，又能签名。只有随本机 HTML 一起交付的脚本可以执行。
function windowHtml(bytes, { frameSrc } = {}) {
  const nonce = randomBytes(24).toString('base64');
  const frames = new Set(["'self'"]);
  if (Array.isArray(frameSrc)) {
    for (const s of frameSrc) {
      if (s === "'self'" || (typeof s === 'string' && FRAME_ORIGIN_RE.test(s))) frames.add(s);
    }
  }
  return {
    policy: `script-src 'nonce-${nonce}'; base-uri 'none'; object-src 'none'; form-action 'none'; frame-ancestors 'none'; frame-src ${[...frames].join(' ')}`,
    body: bytes.toString('utf8').replace(/<script(?=[\s>])/gi, '<script nonce="' + nonce + '"'),
  };
}

// 经同源 API 下载或直接打开的远端响应始终是数据，不能成为另一个有窗口权限的文档。
const proxyPolicy = "sandbox; default-src 'none'; form-action 'none'; frame-ancestors 'none'";
module.exports = { windowHtml, frameSources, proxyPolicy };
