'use strict';
// 只在插件沙箱内解析已限长的邮件前缀。附件、发件人地址、未打码的正文均不出沙箱。
const { createHash } = require('node:crypto');
const { isIPv6 } = require('node:net');

function decode(bytes, charset = 'utf-8') {
  try { return new TextDecoder(charset).decode(bytes); }
  catch { return bytes.toString('utf8'); }
}
function unpack(raw, encoding) {
  if (/^base64$/i.test(encoding)) return Buffer.from(raw, 'base64');
  if (/^quoted-printable$/i.test(encoding)) raw = raw.replace(/=\r?\n/g, '')
    .replace(/=([\da-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  return Buffer.from(raw, 'latin1');
}
function header(raw = '') {
  return decode(Buffer.from(raw, 'latin1')).replace(/\?=[ \t]+(?==\?)/g, '?=')
    .replace(/=\?([^?\s]+)\?([bq])\?([^?]*)\?=/gi, (_, charset, scheme, value) =>
      decode(/^b$/i.test(scheme) ? unpack(value, 'base64') : unpack(value.replace(/_/g, ' '), 'quoted-printable'), charset))
    .replace(/[\s\p{Cc}\p{Cf}]+/gu, ' ').trim();
}
function parts(raw) {
  const sep = /\r?\n\r?\n/.exec(raw);
  const fields = Object.create(null);
  for (const line of raw.slice(0, sep?.index).replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
    const pos = line.indexOf(':');
    if (pos > 0) fields[line.slice(0, pos).toLowerCase()] ??= line.slice(pos + 1).trim();
  }
  return { fields, body: sep ? raw.slice(sep.index + sep[0].length) : '' };
}

function plainHtml(html) {
  return html.replace(/<(script|style)\b[^<>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, ' ')
    .replace(/<[^<>]*>/g, ' ').replace(/&#(x[\da-f]{1,6}|\d{1,7});/gi, (_, code) => {
      const n = parseInt(code.replace(/^x/i, '0x'), 0);
      return n <= 0x10ffff ? String.fromCodePoint(n) : ' ';
    }).replace(/&(lt|gt|nbsp|quot|amp|apos);/gi, (_, name) =>
      ({ lt: '<', gt: '>', nbsp: ' ', quot: '"', amp: '&', apos: "'" })[name.toLowerCase()])
    .replace(/\s+/g, ' ');
}
function content({ fields, body }, depth = 0) {
  const type = fields['content-type'] || 'text/plain';
  if (depth > 5 || /^attachment\b/i.test(fields['content-disposition'])) return;
  if (/^multipart\//i.test(type)) {
    const boundary = /;\s*boundary\s*=\s*(?:"([^"]+)"|([^;\s]+))/i.exec(type);
    if (!boundary) return;
    const marker = '\n--' + (boundary[1] || boundary[2]);
    let html;
    for (const part of ('\n' + body).split(marker).slice(1)) {
      if (part.startsWith('--')) break;
      if (!/^[ \t]*\r?\n/.test(part)) continue;
      const found = content(parts(part.replace(/^[ \t]*\r?\n/, '')), depth + 1);
      if (found?.text && !found.html) return found;
      if (found?.text) html ??= found;
    }
    return html;
  }
  if (!/^text\/(?:plain|html)\b/i.test(type)) return;
  const charset = /;\s*charset\s*=\s*"?([^"\s;]+)/i.exec(type)?.[1];
  const text = decode(unpack(body, fields['content-transfer-encoding']), charset);
  const html = /^text\/html\b/i.test(type);
  return { html, text: html ? plainHtml(text) : text };
}

// 和看板的隐私检查对齐，切片前先打码，避免在第 500 字处切开一个密钥。
function redact(text, password) {
  let s = text.replaceAll(JSON.stringify(password).slice(1, -1), '[密钥]').replaceAll(password, '[密钥]');
  s = s.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\p{Cf}]/gu, ' ')
    .replace(/-----BEGIN [^-\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\n]*PRIVATE KEY-----|$)/gi, '[密钥]')
    .replace(/\b(?:Bearer|Basic|Token)\s+\S+|(?:sk-|pk-|rk-|github_pat_|gh[pousr]_|glpat-|xox[baprs]-|AIza|AKIA|ASIA|LTAI)[\w-]{8,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+/gi, '[密钥]')
    .replace(/(?:api[_-]?key|access[_-]?key|token|password|passwd|pwd|secret|密码|口令|密钥|授权码|验证码|[?&](?:key|sig|signature|auth|code))["']?\s*[:：=]\s*(?:"[^"\n]*"|'[^'\n]*'|[^\s,;，；&]+)/gi, '[密钥]')
    .replace(/(?<![\w.%+-])[\w.%+-]+@[\w.-]+/g, '[邮箱]')
    .replace(/(?<!\d)(?:\d{17}[\dxX]|(?:(?:\+?86)[ -]?)?1\d{10}|\d(?:[ -]?\d){14,18})(?!\d)/g, '[号码]')
    .replace(/(?:激活码|activation\s*code)\s*[:：=]?\s*[a-z\d]{8,}\b|\b(?:[a-z\d]{4}-){3,}[a-z\d]{4}\b|\b(?:[a-z\d]{5}-){3,}[a-z\d]{5}\b/gi, '[激活码]')
    .replace(/(?<!\d)(?:\d{1,3}\.){3}\d{1,3}(?!\d)/g, '[IP]')
    .replace(/[\da-f:]{2,}/gi, ip => ip.includes(':') && isIPv6(ip) ? '[IP]' : ip);
  return s.trim();
}

function message(bytes, { from, subject, secrets }) {
  // 先一字节映射一个字符拆 MIME，等各部分确定了传输编码和字符集再解码。
  const mail = parts(bytes.toString('latin1'));
  const sender = header(mail.fields.from), title = header(mail.fields.subject);
  const fold = s => s.normalize('NFKC').toLowerCase();
  if (from && !fold(sender).includes(fold(from)) || subject && !fold(title).includes(fold(subject))) return;
  const addr = /<([^<>]+)>/.exec(sender)?.[1] || sender;
  const domain = /@([a-z0-9.-]{1,253})(?=\s|$|[,;)])/i.exec(addr)?.[1].toLowerCase() || '未知域名';
  const normalized = fold(title).replace(/^(?:(?:re|fw|fwd|回复|答复|转发)\s*:\s*)+/u, '').replace(/\s+/g, ' ').trim();
  const fingerprint = createHash('sha256').update(normalized + '\0' + domain).digest('hex');
  const clean = text => redact(text, secrets.imapPassword);
  return {
    fingerprint, domain: clean(domain),
    title: clean(title).slice(0, 120).replace(/[\ud800-\udbff]$/, '') || '（无主题）',
    summary: [...clean(content(mail)?.text || '')].slice(0, 500).join('') || '（无可预览的正文）',
  };
}

module.exports = { message };
