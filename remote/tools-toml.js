'use strict';
// 零依赖最小 TOML 解析与保真编辑器：
// - 只读写 [mcp_servers.<名>] 及其子表（env / http_headers），并可提取 [project] 供 pyproject.toml 检查
// - 增 / 改 / 删目标服务时，文件其余部分（注释、顺序、空行、换行符）逐字节不变
// - 遇到坏 TOML 一律抛错，绝不静默跳过或覆盖

const BARE_KEY_RE = /^[A-Za-z0-9_-]+$/;
const VPSC_COMMENT_RE = /^\s*#\s*vpsc:\s*(\{.*\})\s*$/;
const UNSUPPORTED_FORM_MSG = '这个服务的写法回环改不了，先手工改成 [mcp_servers.名] 表头写法';

function splitLines(text) {
  const src = String(text ?? '');
  const lines = [];
  let i = 0;
  while (i < src.length) {
    let j = i;
    while (j < src.length && src[j] !== '\n' && src[j] !== '\r') j++;
    let eol = '';
    if (j < src.length) {
      if (src[j] === '\r' && src[j + 1] === '\n') { eol = '\r\n'; j += 2; }
      else { eol = src[j]; j += 1; }
    }
    const content = src.slice(i, j - eol.length);
    lines.push({ raw: src.slice(i, j), text: content, eol });
    i = j;
  }
  return lines;
}

function detectEol(text) {
  const idx = String(text || '').indexOf('\n');
  if (idx > 0 && text[idx - 1] === '\r') return '\r\n';
  return '\n';
}

function formatKey(key) {
  const s = String(key);
  return BARE_KEY_RE.test(s) ? s : formatString(s);
}

function formatString(val) {
  let out = '"';
  for (const ch of String(val)) {
    const code = ch.charCodeAt(0);
    if (ch === '\\') out += '\\\\';
    else if (ch === '"') out += '\\"';
    else if (ch === '\b') out += '\\b';
    else if (ch === '\t') out += '\\t';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\f') out += '\\f';
    else if (ch === '\r') out += '\\r';
    else if (code < 0x20 || code === 0x7f) out += '\\u' + code.toString(16).padStart(4, '0');
    else out += ch;
  }
  return out + '"';
}

function formatValue(val) {
  if (typeof val === 'string') return formatString(val);
  if (typeof val === 'boolean') return val ? 'true' : 'false';
  if (typeof val === 'number' && Number.isFinite(val)) return String(val);
  if (Array.isArray(val)) return '[' + val.map(formatValue).join(', ') + ']';
  throw new Error('不支持的 TOML 值类型');
}

function parseBasicString(src, start) {
  let i = start + 1;
  let out = '';
  while (i < src.length) {
    const c = src[i];
    if (c === '"') return { value: out, next: i + 1 };
    if (c === '\\') {
      i++;
      if (i >= src.length) throw new Error('字符串转义未闭合');
      const e = src[i++];
      if (e === 'b') out += '\b';
      else if (e === 't') out += '\t';
      else if (e === 'n') out += '\n';
      else if (e === 'f') out += '\f';
      else if (e === 'r') out += '\r';
      else if (e === '"') out += '"';
      else if (e === '\\') out += '\\';
      else if (e === 'u') {
        const hex = src.slice(i, i + 4);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw new Error('Unicode 转义无效');
        out += String.fromCharCode(parseInt(hex, 16));
        i += 4;
      } else if (e === 'U') {
        const hex = src.slice(i, i + 8);
        if (!/^[0-9a-fA-F]{8}$/.test(hex)) throw new Error('Unicode 转义无效');
        out += String.fromCodePoint(parseInt(hex, 16));
        i += 8;
      } else throw new Error('未知字符串转义');
    } else if (c === '\n' || c === '\r') {
      throw new Error('单行字符串未闭合');
    } else {
      out += c;
      i++;
    }
  }
  throw new Error('双引号字符串未闭合');
}

function parseLiteralString(src, start) {
  const end = src.indexOf("'", start + 1);
  if (end < 0) throw new Error('单引号字符串未闭合');
  const value = src.slice(start + 1, end);
  if (value.includes('\n') || value.includes('\r')) throw new Error('单行字面量字符串未闭合');
  return { value, next: end + 1 };
}

function skipWs(src, pos) {
  while (pos < src.length && (src[pos] === ' ' || src[pos] === '\t')) pos++;
  return pos;
}

function skipWsAndComments(src, pos) {
  while (pos < src.length) {
    const c = src[pos];
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') { pos++; continue; }
    if (c === '#') {
      while (pos < src.length && src[pos] !== '\n') pos++;
      continue;
    }
    break;
  }
  return pos;
}

function parseKeySegment(src, pos) {
  pos = skipWs(src, pos);
  if (pos >= src.length) throw new Error('键名为空');
  if (src[pos] === '"') return parseBasicString(src, pos);
  if (src[pos] === "'") return parseLiteralString(src, pos);
  let end = pos;
  while (end < src.length && /[A-Za-z0-9_-]/.test(src[end])) end++;
  if (end === pos) throw new Error('键名格式无效');
  return { value: src.slice(pos, end), next: end };
}

function parseDottedKey(src, pos, stopChars) {
  const parts = [];
  for (;;) {
    const seg = parseKeySegment(src, pos);
    parts.push(seg.value);
    pos = skipWs(src, seg.next);
    if (pos < src.length && src[pos] === '.') { pos++; continue; }
    if (pos >= src.length || stopChars.includes(src[pos])) return { parts, next: pos };
    throw new Error('键名包含非法字符');
  }
}

function parseValue(src, pos) {
  pos = skipWsAndComments(src, pos);
  if (pos >= src.length) throw new Error('缺少值');
  const c = src[pos];
  if (src.startsWith('"""', pos)) {
    let i = pos + 3;
    if (src[i] === '\r' && src[i + 1] === '\n') i += 2;
    else if (src[i] === '\n') i += 1;
    let out = '';
    while (i < src.length) {
      if (src.startsWith('"""', i)) return { value: out, next: i + 3 };
      if (src[i] === '\\' && (src[i + 1] === '\n' || src[i + 1] === '\r')) {
        i++;
        while (i < src.length && (src[i] === ' ' || src[i] === '\t' || src[i] === '\n' || src[i] === '\r')) i++;
        continue;
      }
      if (src[i] === '\\') {
        const sub = parseBasicString('"' + src.slice(i, i + 10) + '"', 0);
        out += sub.value[0];
        i += src[i + 1] === 'u' ? 6 : src[i + 1] === 'U' ? 10 : 2;
        continue;
      }
      out += src[i++];
    }
    throw new Error('多行双引号字符串未闭合');
  }
  if (src.startsWith("'''", pos)) {
    let i = pos + 3;
    if (src[i] === '\r' && src[i + 1] === '\n') i += 2;
    else if (src[i] === '\n') i += 1;
    const end = src.indexOf("'''", i);
    if (end < 0) throw new Error('多行单引号字符串未闭合');
    return { value: src.slice(i, end), next: end + 3 };
  }
  if (c === '"') return parseBasicString(src, pos);
  if (c === "'") return parseLiteralString(src, pos);
  if (c === '[') {
    const arr = [];
    pos++;
    for (;;) {
      pos = skipWsAndComments(src, pos);
      if (pos >= src.length) throw new Error('数组未闭合');
      if (src[pos] === ']') return { value: arr, next: pos + 1 };
      const item = parseValue(src, pos);
      arr.push(item.value);
      pos = skipWsAndComments(src, item.next);
      if (src[pos] === ',') { pos++; continue; }
      if (src[pos] === ']') return { value: arr, next: pos + 1 };
      throw new Error('数组缺少逗号或右括号');
    }
  }
  if (c === '{') {
    const obj = {};
    pos++;
    for (;;) {
      pos = skipWs(src, pos);
      if (pos >= src.length) throw new Error('内联表未闭合');
      if (src[pos] === '}') return { value: obj, next: pos + 1 };
      const k = parseDottedKey(src, pos, ['=']);
      if (src[k.next] !== '=') throw new Error('内联表缺少等号');
      const v = parseValue(src, k.next + 1);
      setPath(obj, k.parts, v.value);
      pos = skipWs(src, v.next);
      if (src[pos] === ',') { pos++; continue; }
      if (src[pos] === '}') return { value: obj, next: pos + 1 };
      throw new Error('内联表缺少逗号或右花括号');
    }
  }
  let end = pos;
  while (end < src.length && !/[\s,\]\}#]/.test(src[end])) end++;
  const tok = src.slice(pos, end);
  if (tok === 'true') return { value: true, next: end };
  if (tok === 'false') return { value: false, next: end };
  const cleaned = tok.replace(/_/g, '');
  if (/^[+-]?(?:0x[0-9a-fA-F]+|0o[0-7]+|0b[01]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)$/.test(cleaned)) {
    return { value: Number(cleaned), next: end };
  }
  if (/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?)?$/i.test(tok) || /^\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(tok)) {
    return { value: tok, next: end };
  }
  if (/^[+-]?(?:inf|nan)$/.test(tok)) return { value: Number(tok), next: end };
  throw new Error('无法识别的 TOML 值');
}

function setPath(target, parts, value) {
  let cur = target;
  for (let i = 0; i < parts.length - 1; i++) {
    const k = parts[i];
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') throw new Error('非法键名');
    if (cur[k] === undefined) cur[k] = {};
    else if (!cur[k] || typeof cur[k] !== 'object' || Array.isArray(cur[k])) throw new Error('键冲突');
    cur = cur[k];
  }
  const last = parts[parts.length - 1];
  if (last === '__proto__' || last === 'constructor' || last === 'prototype') throw new Error('非法键名');
  if (Object.hasOwn(cur, last)) throw new Error('重复键');
  cur[last] = value;
}

function isUnbalanced(str) {
  let inBasic = false, inLit = false, inMultiBasic = false, inMultiLit = false, esc = false;
  let brackets = 0, braces = 0;
  for (let i = 0; i < str.length; i++) {
    const c = str[i];
    if (inMultiBasic) {
      if (esc) { esc = false; continue; }
      if (c === '\\') { esc = true; continue; }
      if (str.startsWith('"""', i)) { inMultiBasic = false; i += 2; }
      continue;
    }
    if (inMultiLit) {
      if (str.startsWith("'''", i)) { inMultiLit = false; i += 2; }
      continue;
    }
    if (inBasic) {
      if (esc) { esc = false; continue; }
      if (c === '\\') { esc = true; continue; }
      if (c === '"') inBasic = false;
      continue;
    }
    if (inLit) {
      if (c === "'") inLit = false;
      continue;
    }
    if (c === '#') {
      while (i < str.length && str[i] !== '\n') i++;
      continue;
    }
    if (str.startsWith('"""', i)) { inMultiBasic = true; i += 2; continue; }
    if (str.startsWith("'''", i)) { inMultiLit = true; i += 2; continue; }
    if (c === '"') { inBasic = true; continue; }
    if (c === "'") { inLit = true; continue; }
    if (c === '[') brackets++;
    else if (c === ']') brackets--;
    else if (c === '{') braces++;
    else if (c === '}') braces--;
  }
  return inMultiBasic || inMultiLit || brackets > 0 || braces > 0;
}

function parseDocument(text) {
  const lines = splitLines(text);
  const sections = [];
  let current = { path: [], arrayTable: false, startLine: 0, endLine: lines.length, data: {}, meta: null };
  sections.push(current);

  for (let idx = 0; idx < lines.length; idx++) {
    const trimmed = lines[idx].text.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('#')) {
      const m = VPSC_COMMENT_RE.exec(lines[idx].text);
      if (m) {
        try {
          const parsedMeta = JSON.parse(m[1]);
          if (parsedMeta && typeof parsedMeta === 'object' && !Array.isArray(parsedMeta)) current.meta = parsedMeta;
        } catch { /* 非法注释元数据忽略 */ }
      }
      continue;
    }
    if (trimmed.startsWith('[')) {
      const isArr = trimmed.startsWith('[[');
      const closeTok = isArr ? ']]' : ']';
      const innerStart = isArr ? 2 : 1;
      let parsed;
      try {
        parsed = parseDottedKey(trimmed, innerStart, [']']);
      } catch (e) {
        throw new Error(`第 ${idx + 1} 行：${e.message}`);
      }
      if (!trimmed.startsWith(closeTok, parsed.next)) {
        throw new Error(`第 ${idx + 1} 行表头未闭合`);
      }
      const rest = trimmed.slice(parsed.next + closeTok.length).trim();
      if (rest && !rest.startsWith('#')) {
        throw new Error(`第 ${idx + 1} 行表头后存在多余内容`);
      }
      current.endLine = idx;
      current = { path: parsed.parts, arrayTable: isArr, startLine: idx, endLine: lines.length, data: {}, meta: null };
      sections.push(current);
      continue;
    }
    // key = value（可能跨多行数组或多行字符串）
    let stmt = lines[idx].text;
    const startLine = idx;
    while (isUnbalanced(stmt) && idx + 1 < lines.length) {
      idx++;
      stmt += '\n' + lines[idx].text;
    }
    try {
      const keyRes = parseDottedKey(stmt, 0, ['=']);
      if (keyRes.next >= stmt.length || stmt[keyRes.next] !== '=') {
        throw new Error('缺少等号或语法无效');
      }
      const valRes = parseValue(stmt, keyRes.next + 1);
      const tail = skipWsAndComments(stmt, valRes.next);
      if (tail < stmt.length) {
        throw new Error('值后存在多余内容');
      }
      setPath(current.data, keyRes.parts, valRes.value);
    } catch (e) {
      const msg = String(e?.message || '语法无效');
      throw new Error(msg.startsWith('第 ') ? msg : `第 ${startLine + 1} 行：${msg}`);
    }
  }
  return { lines, sections };
}

function hasUnsupportedForm(sections, name, rootKey = 'mcp_servers') {
  for (const sec of sections) {
    if (!sec.path.length) {
      // 顶层写了 mcp_servers = { … }、mcp_servers.x = { … } 或 mcp_servers.x.command = "…"：
      // 整张表是内联值时按 TOML 规范不能再用 [mcp_servers.别名] 往里加，所以不管动的是哪个名字都拒（新增别名也拒）
      if (Object.hasOwn(sec.data, rootKey)) {
        return true;
      }
    } else if (sec.path.length === 1 && sec.path[0] === rootKey) {
      // [mcp_servers] 父表下的 x = { ... } 或 x.command = "..."
      if (Object.hasOwn(sec.data, name)) {
        return true;
      }
    }
  }
  return false;
}

function parseMcpServers(text, rootKey = 'mcp_servers') {
  const { lines, sections } = parseDocument(text);
  const servers = {};
  for (const sec of sections) {
    if (!sec.path.length) {
      // 顶层内联表或点键写法 mcp_servers.x = ... / mcp_servers.x.command = ...
      if (sec.data[rootKey] && typeof sec.data[rootKey] === 'object' && !Array.isArray(sec.data[rootKey])) {
        for (const [name, cfg] of Object.entries(sec.data[rootKey])) {
          if (cfg && typeof cfg === 'object' && !Array.isArray(cfg)) servers[name] = { ...(servers[name] || {}), ...cfg };
        }
      }
      continue;
    }
    if (sec.path[0] !== rootKey) continue;
    if (sec.path.length === 1) {
      // [mcp_servers] 父表下的 x = { ... } 或 x.command = "..."
      for (const [name, cfg] of Object.entries(sec.data)) {
        if (cfg && typeof cfg === 'object' && !Array.isArray(cfg)) servers[name] = { ...(servers[name] || {}), ...cfg };
      }
      continue;
    }
    if (sec.path.length === 2) {
      const name = sec.path[1];
      servers[name] = { ...(servers[name] || {}), ...sec.data };
      if (sec.meta) servers[name].meta = sec.meta;
    } else if (sec.path.length >= 3) {
      const name = sec.path[1];
      servers[name] = servers[name] || {};
      let target = servers[name];
      for (let i = 2; i < sec.path.length - 1; i++) {
        target[sec.path[i]] = target[sec.path[i]] || {};
        target = target[sec.path[i]];
      }
      const sub = sec.path[sec.path.length - 1];
      target[sub] = { ...(target[sub] || {}), ...sec.data };
    }
  }
  return { servers, sections, lines };
}

function parseTable(text, tableName) {
  const { sections } = parseDocument(text);
  const out = {};
  for (const sec of sections) {
    if (sec.path.length === 1 && sec.path[0] === tableName) {
      Object.assign(out, sec.data);
    }
  }
  return out;
}

function formatMcpServerBlock(name, entry, meta, eol = '\n', rootKey = 'mcp_servers') {
  const headerKey = `${formatKey(rootKey)}.${formatKey(name)}`;
  const out = [`[${headerKey}]`];
  if (meta && typeof meta === 'object' && Object.keys(meta).length) {
    out.push('# vpsc: ' + JSON.stringify(meta));
  }
  if (entry.command !== undefined) out.push(`command = ${formatString(entry.command)}`);
  if (Array.isArray(entry.args)) out.push(`args = ${formatValue(entry.args)}`);
  if (entry.url !== undefined) out.push(`url = ${formatString(entry.url)}`);
  if (entry.enabled !== undefined) out.push(`enabled = ${formatValue(Boolean(entry.enabled))}`);
  if (entry.env && typeof entry.env === 'object' && Object.keys(entry.env).length) {
    out.push('');
    out.push(`[${headerKey}.env]`);
    for (const [k, v] of Object.entries(entry.env)) {
      if (v === undefined || v === null) continue;
      out.push(`${formatKey(k)} = ${formatString(String(v))}`);
    }
  }
  if (entry.http_headers && typeof entry.http_headers === 'object' && Object.keys(entry.http_headers).length) {
    out.push('');
    out.push(`[${headerKey}.http_headers]`);
    for (const [k, v] of Object.entries(entry.http_headers)) {
      if (v === undefined || v === null) continue;
      out.push(`${formatKey(k)} = ${formatString(String(v))}`);
    }
  }
  return out.join(eol) + eol;
}

function matchingSections(sections, name, rootKey) {
  return sections.filter(s => s.path.length >= 2 && s.path[0] === rootKey && s.path[1] === name);
}

// 收缩每个节末尾原本属于「下一个节注释/空行」的前导行，不误删后面节的注释
function sectionOwnedSpan(lines, sec, isLast) {
  let end = sec.endLine;
  if (!isLast) {
    // 先退过紧贴下一节表头之前的注释行（这些注释属于下一节）
    let probe = end - 1;
    let sawComment = false;
    while (probe > sec.startLine && /^\s*#/.test(lines[probe].text)) {
      sawComment = true;
      probe--;
    }
    if (sawComment) {
      end = probe + 1;
    }
  }
  return { start: sec.startLine, end };
}

function setMcpServer(text, name, entry, meta, rootKey = 'mcp_servers') {
  const src = String(text ?? '');
  const eol = detectEol(src);
  const { lines, sections } = parseDocument(src);
  if (hasUnsupportedForm(sections, name, rootKey)) {
    throw Object.assign(new Error(UNSUPPORTED_FORM_MSG), { status: 400, unsupportedTomlForm: true });
  }
  const matches = matchingSections(sections, name, rootKey);
  const block = formatMcpServerBlock(name, entry, meta, eol, rootKey);

  if (!matches.length) {
    if (!src.trim()) return block;
    let prefix = src;
    if (!prefix.endsWith('\n') && !prefix.endsWith('\r')) prefix += eol;
    return prefix + eol + block;
  }

  // 把命中的第一个节（以及紧随其后的连续同名子表）原地替换，其余同名子表移除
  const spans = matches.map(sec => sectionOwnedSpan(lines, sec, sec.endLine === lines.length));
  const first = spans[0];
  // 计算保留在原块末尾的空行（与下一节分隔）
  const lastMatch = spans[spans.length - 1];
  const trailingBlanks = [];
  let trimEnd = lastMatch.end;
  while (trimEnd > lastMatch.start && !lines[trimEnd - 1].text.trim()) {
    trailingBlanks.unshift(lines[trimEnd - 1].raw);
    trimEnd--;
  }
  const hasAfter = lastMatch.end < lines.length;
  const replacement = block + (hasAfter && trailingBlanks.length ? trailingBlanks.join('') : (hasAfter ? eol : ''));

  const out = [];
  const skipRanges = new Set();
  for (let i = 1; i < spans.length; i++) {
    for (let l = spans[i].start; l < spans[i].end; l++) skipRanges.add(l);
  }
  for (let i = 0; i < lines.length; i++) {
    if (i === first.start) {
      out.push(replacement);
      i = first.end - 1;
      continue;
    }
    if (skipRanges.has(i)) continue;
    out.push(lines[i].raw);
  }
  return out.join('');
}

function deleteMcpServer(text, name, rootKey = 'mcp_servers') {
  const src = String(text ?? '');
  const { lines, sections } = parseDocument(src);
  if (hasUnsupportedForm(sections, name, rootKey)) {
    throw Object.assign(new Error(UNSUPPORTED_FORM_MSG), { status: 400, unsupportedTomlForm: true });
  }
  const matches = matchingSections(sections, name, rootKey);
  if (!matches.length) return src;

  const spans = matches.map(sec => sectionOwnedSpan(lines, sec, sec.endLine === lines.length));
  const removeSet = new Set();
  for (const sp of spans) {
    for (let l = sp.start; l < sp.end; l++) removeSet.add(l);
  }
  // 如果删除的是末尾追加的块，同时清理它前面紧挨着的那一个分隔空行
  const firstStart = spans[0].start;
  const lastEnd = spans[spans.length - 1].end;
  if (lastEnd === lines.length && firstStart > 0 && !lines[firstStart - 1].text.trim()) {
    removeSet.add(firstStart - 1);
  }
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (!removeSet.has(i)) out.push(lines[i].raw);
  }
  return out.join('');
}

// 单条开关：只动 [mcp_servers.<name>] 主表里的一行（停用写 key = false，启用删掉这行，原生默认就是开），
// 别的字段、注释、子表一个字节不碰——整条重写会丢掉写入器不认识的字段
function setServerFlag(text, name, key, enabled, rootKey = 'mcp_servers') {
  const src = String(text ?? '');
  const eol = detectEol(src);
  const { lines, sections } = parseDocument(src);
  if (hasUnsupportedForm(sections, name, rootKey)) {
    throw Object.assign(new Error(UNSUPPORTED_FORM_MSG), { status: 400, unsupportedTomlForm: true });
  }
  const sec = sections.find(s => !s.arrayTable && s.path.length === 2 && s.path[0] === rootKey && s.path[1] === name);
  if (!sec) throw Object.assign(new Error('配置里没有这一条'), { status: 404 });
  const keyRe = new RegExp('^\\s*' + key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*=');
  let at = -1;
  for (let i = sec.startLine + 1; i < sec.endLine; i++) if (keyRe.test(lines[i].text)) { at = i; break; }
  if (at >= 0 && !/^\s*[\w-]+\s*=\s*(true|false)\s*(#.*)?$/.test(lines[at].text)) {
    throw Object.assign(new Error(`「${key}」这一行不是简单的 true / false，先手工改`), { status: 400 });
  }
  const out = lines.map(l => l.raw);
  if (enabled) {
    if (at < 0) return src;
    out.splice(at, 1);
  } else if (at >= 0) {
    out[at] = lines[at].text.replace(/=\s*(true|false)/, '= false') + lines[at].eol;
  } else {
    const hdr = lines[sec.startLine];
    if (!hdr.eol) out[sec.startLine] = hdr.raw + eol;
    out.splice(sec.startLine + 1, 0, key + ' = false' + eol);
  }
  return out.join('');
}

module.exports = {
  UNSUPPORTED_FORM_MSG,
  setServerFlag,
  parseDocument,
  parseMcpServers,
  parseTable,
  hasUnsupportedForm,
  setMcpServer,
  deleteMcpServer,
  formatMcpServerBlock,
  formatKey,
  formatString,
};
