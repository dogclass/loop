'use strict';
const fs = require('node:fs');
// 错误正文从不离开节点；补丁还须核对原始二进制内容和升级前已有的每单凭据过滤器。
// 按样式认的凭据（像邮箱、令牌前缀、JWT、私钥头、key = "..."）。只是「长得像」：测试假数据、示例文档也会命中，
// 所以样式命中只打码或标成待核对，不让整单作废；让整单作废的只有当单凭据原文（privateDiagnostics 的 exact）。
// 私钥连正文整块遮（到 END 行，没有 END 就到结尾）；连接串只遮 user:pass（任意协议，密码段不跨 / ? # @，保留协议和主机）；
// Cookie / Set-Cookie 头带 name= 的整串键值遮到行尾或引号。
const STYLE = String.raw`[\w.+-]{1,64}@[\w.-]{1,253}\.[a-z]{2,63}\b|\b(?:Bearer|Basic)\s+[a-z0-9._+/=-]+|(?:sk-|github_pat_|gh[pousr]_|glpat-|xox[baprs]-|AIza|AKIA|ASIA)[\w-]{8,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+|-----BEGIN [^-\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\n]*PRIVATE KEY-----|$)|(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret)["']?\s*[:=]\s*["'][^"'\s]{8,}|(?<=(?<![\w+.-])[a-z][\w+.-]{0,31}:\/\/)[^\s/?#@:]{0,128}:[^\s/?#@]{1,256}(?=@)|\b(?:set-)?cookie["']?\s*[:=]\s*["']?[^\s=;"']+=[^\r\n"']*`;
// 网关下发的配置只有环境变量引用。继续检查同一行其余字段和引用后拼接的值。
const unmark = text => text.replace(/"apiKey"\s*:\s*"\{env:VPSC_GATEWAY_AUTH\}"/g, '"apiKey":""');
function privateOutput(value) {
  const marked = text => new RegExp(STYLE, 'i').test(unmark(text));
  return Buffer.isBuffer(value) ? marked(value.toString()) || marked(value.toString('utf16le')) : marked(String(value));
}
const MASK = '[已打码]';
function redactStyle(text) {
  // 整块遮的私钥保留换行，补丁 / 输出里后面的行号不变
  return String(text).replace(new RegExp(STYLE, 'gi'), m => /\{env:VPSC_GATEWAY_AUTH\}"?$/.test(m) ? m : MASK + m.replace(/[^\n]/g, ''));
}
// 去掉嵌套 JSON 报文体（如上游返回体 {"error":...}），避免报文内业务数据或敏感字段进入日志与摘要。
// 先整体扫一遍：字符串外每个括号的配对位置、冒号个数前缀和、每个位置开始前是否在字符串里。
// 从字符串外的括号起单独扫，和整体扫的状态完全一样，直接查表，不用每个括号都扫到结尾（4000 字嵌套不闭合原来要 20ms）。
function bracketTable(s) {
  const match = new Map(), colons = new Int32Array(s.length + 1), inside = new Uint8Array(s.length), stack = [];
  let inStr = false, esc = false;
  for (let p = 0; p < s.length; p++) {
    const c = s[p];
    colons[p + 1] = colons[p];
    if (inStr) {
      inside[p] = 1;
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; continue; }
    if (c === ':') colons[p + 1]++;
    if (c === '{' || c === '[') stack.push(p);
    else if ((c === '}' || c === ']') && stack.length) match.set(stack.pop(), p);
  }
  return { match, colons, inside };
}
function stripJsonBodies(text) {
  const s = String(text || '');
  const { match, colons, inside } = bracketTable(s);
  // 从括号 p 起单独扫（起点按字符串外算）的结果：{ end: 配对后一位, key: 段内字符串外有冒号 }，不闭合为 null
  const alt = new Map();
  const result = p => {
    if (inside[p]) return alt.get(p);
    const close = match.get(p);
    return close === undefined ? null : { end: close + 1, key: colons[close + 1] - colons[p] > 0 };
  };
  // 起点在（整体看的）字符串里的括号：从右往左单独扫，碰到下一层括号直接跳到它的配对处，总量仍是线性
  for (let p = s.length - 1; p >= 0; p--) {
    if (!inside[p] || (s[p] !== '{' && s[p] !== '[')) continue;
    let inStr = false, esc = false, key = false, j = p + 1, end = -1;
    while (j < s.length) {
      const c = s[j];
      if (inStr) {
        if (esc) esc = false;
        else if (c === '\\') esc = true;
        else if (c === '"') inStr = false;
        j++;
        continue;
      }
      if (c === '"') { inStr = true; j++; continue; }
      if (c === ':') key = true;
      if (c === '{' || c === '[') {
        const r = result(j);
        if (!r) break;
        key = key || r.key;
        j = r.end;
        continue;
      }
      if (c === '}' || c === ']') { end = j + 1; break; }
      j++;
    }
    alt.set(p, end > 0 ? { end, key } : null);
  }
  let out = '', i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch !== '{' && ch !== '[') { out += ch; i++; continue; }
    const r = result(i);
    if (r && r.key && /"[^"\n]{1,80}"\s*:/.test(s.slice(i, r.end))) {
      out += ' ';
      i = r.end;
    } else {
      out += ch;
      i++;
    }
  }
  return out;
}
// 报错脱敏摘要：剥离私钥、JSON 报文体、URL 查询串、邮箱、令牌与密钥，保留错误类型与最后 1–2 行要点，≤200 字。
function sanitizeError(err, redact) {
  let s = String(err || '').replace(/\x1b\[[0-9;]*m/g, '');
  s = s.replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/gi, ' ');
  s = stripJsonBodies(s);
  // 任意协议的查询串都去掉（postgres://…?password=x 这类不带引号的口令 STYLE 认不出）
  s = s.replace(/((?<![\w+.-])[a-z][\w+.-]{0,31}:\/\/[^\s"'<>?#]+)\?[^\s"'<>#]+/gi, '$1');
  if (redact) s = String(redact(s));
  s = redactStyle(s);
  const rawLines = s.split(/\r?\n/).map(l => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const useful = rawLines.filter(l => {
    const stripped = l.replace(/\[已打码\]/g, '').replace(/\b(?:Bearer|Basic|response body|response headers)\b/gi, '').replace(/[\s:：,，;；\-—{}[\]"'()]+/g, '');
    return stripped.length > 0;
  });
  if (!useful.length) return '';
  let picked;
  if (useful.length <= 2) {
    picked = useful;
  } else {
    const first = useful[0];
    const tail = useful.slice(-2);
    const hasHead = /出错（退出码 \d+）|^[\w$]*Error\b/i.test(first) && !tail.includes(first);
    picked = hasHead ? [first.replace(/[:：]\s*$/, '') + '：' + tail[tail.length - 1]] : tail;
  }
  let out = picked.join(' ').replace(/\s+/g, ' ').trim();
  if (privateOutput(out)) out = redactStyle(out);
  if (out.length > 200) out = out.slice(0, 199) + '…';
  return out;
}
// git diff 补丁里新增的内容，带文件和新行号。上下文行、删除行本来就在仓库里，补丁不会因此多带出东西；
// 头部（index、mode、rename、---）不算内容，路径另行检查；GIT binary patch 的数据行是压缩后的 base85，
// 按样式看全是随机误中（字体文件就会），不算新增内容——二进制里的当单凭据另按原始字节查（scanChunks / 节点 cat-file）。
function patchAdded(text) {
  const out = [];
  let file = '', line = 0, hunk = false, binary = false;
  for (const raw of String(text).split('\n')) {
    const l = raw.replace(/\r$/, '');
    if (l.startsWith('diff --git ')) { file = (/ b\/(.*)$/.exec(l) || [, ''])[1]; hunk = false; binary = false; continue; }
    if (!hunk && l.startsWith('+++ ')) { file = l.slice(4).replace(/^b\//, ''); continue; }
    if (l === 'GIT binary patch') { binary = true; hunk = false; continue; }
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l);
    if (h) { hunk = true; line = +h[1]; continue; }
    if (hunk) {
      if (l.startsWith('+')) out.push({ file, line: line++, text: l.slice(1) });
      else if (l.startsWith(' ')) line++;
      continue;
    }
  }
  return out;
}
// 补丁新增行里样式命中的位置（文件 第 n 行），不带内容。isPrivate 用来剔除本身像凭据的文件名。
function styleWhere(text, isPrivate = privateOutput) {
  return patchAdded(text).filter(a => privateOutput(a.text) && !isPrivate(a.file))
    .map(a => `${a.file} 第 ${a.line} 行`).filter((s, i, all) => all.indexOf(s) === i);
}
// 登录材料里哪些字段值算当单凭据（VPS 与节点共用）：按字段名认，但 token_type 这类类型标记和太短的值不算——
// 12-06 反重力登录文件的 token_type 是「Bearer」，补丁里写到这个词就被当成凭据泄露，整单作废、副本也不留。
const CREDENTIAL_FIELD = /token|secret|key|password|email|^(access|refresh)$/i;
function credentialValue(field, value) {
  return typeof value === 'string' && CREDENTIAL_FIELD.test(field) && !/(?:^|_)type$/i.test(field) && !/[a-z]Type$/.test(field) && value.trim().length >= 8;
}
// 报文和当单凭据的比对材料只在本次任务的内存中存活。
function privateDiagnostics() {
  const values = new Set();
  function remember(raw) {
    for (const line of String(raw || '').split(/\r?\n/)) {
      if (line.trim().length >= 8) values.add(line.trim());
    }
  }
  // 执行者 / 上游的报错正文：只记里面长得像凭据的片段（样式命中、或 20 位以上字母数字混排的令牌）。
  // 不整行记：长单中途额度用完时 stderr 里是命令、代码、路径这些普通文字，整行记下会让后面任何一个新文件撞上、整单作废（12-12 实例）。
  function rememberError(raw) {
    const text = String(raw || '');
    for (const m of unmark(text).matchAll(new RegExp(STYLE, 'gi'))) if (m[0].trim().length >= 8) values.add(m[0].trim());
    for (const m of text.matchAll(/[A-Za-z0-9_+-]{20,}={0,2}/g)) if (/[A-Za-z]/.test(m[0]) && /\d/.test(m[0])) values.add(m[0]);
  }
  const variants = value => Buffer.isBuffer(value) ? [value.toString(), value.toString('utf16le'), value.toString('utf16le', 1)] : [String(value)];
  const forms = v => [v, JSON.stringify(v).slice(1, -1)];
  const known = s => [...values].some(v => forms(v).some(f => s.includes(f)));
  function sensitive(value) {
    return variants(value).some(s => privateOutput(s) || known(s));
  }
  // 只认当单凭据原文（登录材料里的值、上游报错原文）：命中才让整单作废。
  function exact(value) {
    return variants(value).some(known);
  }
  // 打码：当单凭据原文和样式命中都换成 [已打码]，用于验收输出、回复这类要留给人看的文字。
  function redact(text) {
    let s = String(text);
    for (const v of values) for (const f of forms(v)) if (f) s = s.split(f).join(MASK);
    return redactStyle(s);
  }
  // 补丁：当单凭据原文扫整份，命中带 exact（能定位到新增行就给文件行号）；按样式认的只看新增行，不带 exact。
  // 都只给位置，不带内容。
  function patchHits(value) {
    const added = patchAdded(value.toString());
    if (variants(value).some(known)) {
      const at = added.filter(a => known(a.text)).map(({ file, line }) => ({ file, line, exact: true }));
      return at.length ? at : [{ file: '', line: 0, exact: true }];
    }
    return added.filter(a => privateOutput(a.text)).map(({ file, line }) => ({ file, line }));
  }
  function credential(fd) {
    // 显式位置读取，不能移动随后 bwrap 继承的 fd 的读位置。
    const size = fs.fstatSync(fd).size;
    if (size > 1 << 20) throw Error('执行者登录材料过大');
    const bytes = Buffer.alloc(size);
    fs.readSync(fd, bytes, 0, size, 0);
    const raw = bytes.toString();
    try {
      JSON.parse(raw, (key, v) => {
        if (credentialValue(key, v)) values.add(v);
        return v;
      });
    } catch {
      for (const m of raw.matchAll(/(?:key|token|password|secret)\s*=\s*["']([^"'\n]+)["']/gi)) if (m[1].trim().length >= 8) values.add(m[1]);
    }
  }
  function scanChunks() {
    let tail = Buffer.alloc(0), overlap = 4096;
    for (const v of values) overlap = Math.max(overlap, Buffer.byteLength(JSON.stringify(v)) * 2);
    return chunk => {
      const bytes = Buffer.concat([tail, chunk]);
      tail = bytes.subarray(Math.max(0, bytes.length - overlap));
      return exact(bytes); // 二进制原始字节按样式看是随机误中，只认当单凭据原文
    };
  }
  return { remember, rememberError, sensitive, exact, redact, patchHits, credential, scanChunks };
}
module.exports = { privateOutput, privateDiagnostics, patchAdded, credentialValue, redactStyle, styleWhere, sanitizeError };
