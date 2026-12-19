'use strict';
const platform = require('./platform/index.js');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { once } = require('node:events');
const timers = require('node:timers/promises');
const { writeJson, writeText } = require('./jsonfile.js');
const core = require('./gateway-core.js');
const trace = require('./gateway-trace.js');
const plans = require('./gateway-plan.js');
const sync = require('./gateway-sync.js');
const { ymd } = require('./time.js');

const LIMIT = 20 * 1024 * 1024, USAGE_TAIL_BYTES = 1024 * 1024, DAY = 86400e3;
const PRIVATE_CREDENTIAL_NAMES = new Set(['token', 'auth.json', 'credentials.json', '.credentials.json', 'gateway-keys.json', 'fec.key', 'vnc.pass']);
const defaultSchedule = (fn, ms) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); };
const ENTRIES = new Map([['/v1/messages', 'anthropic'], ['/v1/chat/completions', 'openai']]);
const EMPTY = { providers: [], groups: { light: [], mid: [], heavy: [] } };
const unconfigured = '网关还没配置上游';
function save(file, value) { if (!writeJson(file, value)) throw core.fault(500, '网关状态写入失败'); }
function diskJSON(file, initial) {
  try { return JSON.parse(privateText(file)); }
  catch (e) { if (e.code === 'ENOENT') return initial; throw core.fault(500, '网关状态读取失败'); }
}
function openPrivateFile(file, flags, max) {
  const fd = platform.openNoFollow(file, flags);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || st.size > max || (process.platform !== 'win32' && (st.mode & 0o777) !== 0o600)) throw Error();
    return { fd, size: st.size };
  } catch (e) { fs.closeSync(fd); throw e; }
}
function privateFile(file, flags, max, use) {
  const { fd } = openPrivateFile(file, flags, max);
  try { return use(fd); } finally { fs.closeSync(fd); }
}
function privateText(file, max = LIMIT) {
  return privateFile(file, fs.constants.O_RDONLY, max, fd => fs.readFileSync(fd, 'utf8'));
}
const reasons = { plan5h: '套餐窗口额度已用完', auth: '鉴权失败', balance: '余额不足', overload: '上游过载', rate: '上游限流', other: '上游故障' };
function healthStatus(state, now) {
  const providers = Object.create(null), needsAttention = [], unavailable = [];
  let healthy = false;
  const loaded = new Set(state.loaded);
  for (const id of new Set([...loaded, ...Object.keys(state.disabled || {})])) {
    const cooldown = state.cooldowns[id] || null, disabled = state.disabled?.[id] || null;
    const cooling = cooldown?.until > now, attention = !!cooldown?.needsAttention;
    const available = loaded.has(id) && !disabled && !cooling && !attention;
    const daily = state.daily?.providers[id] || { tokens: 0, amount: 0, requests: 0 };
    providers[id] = { loaded: loaded.has(id), disabled, cooldown, cooling, needsAttention: attention,
      lastSuccessAt: state.lastSuccessAt?.[id] ?? null, available, daily, warning80: !!daily.warning80 };
    if (available) healthy = true;
    else {
      const why = [disabled, attention ? '鉴权失败，需人工处理' : cooling && reasons[cooldown.type]].filter(Boolean);
      unavailable.push(id + ' ' + why.join('，'));
    }
    if (attention) needsAttention.push(id);
  }
  return { healthy, providers, needsAttention, checkedAt: state.checkedAt, daily: state.daily,
    configError: !!state.configError, note: unavailable.join('、') || (healthy ? '上游可用' : unconfigured) };
}
function heartbeat(dir) {
  let configured = false;
  try { configured = JSON.parse(privateText(path.join(dir, 'gateway.json'), LIMIT)).providers?.length > 0; }
  catch { /* 没有可解析的上游配置时，不要求这项机制运行 */ }
  let state;
  if (configured) {
    try { state = diskJSON(path.join(dir, 'gateway-state.json'), null); } catch { /* 状态丢失按缺拍处理 */ }
  }
  const health = state?.loaded && healthStatus(state, Date.now());
  return { configured, at: state?.checkedAt, ok: health?.healthy ?? state?.healthy,
    needsAttention: health?.needsAttention || [], note: health?.note || '网关没有可用的上游配置' };
}
function isPrivateCredentialPath(target, hostPlatform = process.platform) {
  const s = String(target || '');
  if (s.split(/[\\/]/).some(seg => /^(?:\.(?:claude|codex|gemini|grok)|antigravity|accounts(?:$|-))/i.test(seg))) return true;
  const base = (hostPlatform === 'win32' ? path.win32 : path).basename(s);
  const cmp = base.toLowerCase();
  return PRIVATE_CREDENTIAL_NAMES.has(cmp) || /\.token$/i.test(cmp);
}
function providerCredential(dir, name, protectedFiles, hostPlatform = process.platform) {
  const real = fs.realpathSync.native || fs.realpathSync;
  const target = real(path.resolve(dir, name.replace(/^~\//, os.homedir() + '/')));
  // 包括账号副本及符号链接的实际目标。网关管理口令与敏感凭据文件也不能用作上游凭证。
  if (isPrivateCredentialPath(target, hostPlatform)) throw Error();
  const text = protectedFiles ? platform.readGatewaySecret(target) : privateText(target, 16384);
  if (text.length > 16384) throw Error();
  const secret = text.trim();
  if (!secret || /[^\x21-\x7e]|[{}"\[\]]/.test(secret)) throw Error();
  return { secret, keyHash: core.hash(text) };
}
function loadConfig(dir, protectedFiles) {
  let config;
  try { config = core.parseConfig(JSON.parse(privateText(path.join(dir, 'gateway.json'), LIMIT))); }
  catch (e) {
    if (e.code !== 'ENOENT') console.error('网关配置无法读取，请检查格式和权限');
    return { ...EMPTY, disabled: {}, configError: e.code !== 'ENOENT' };
  }
  // 套餐在过滤凭证前列出：凭证还没就绪时也能先查、先校准；没有可用凭证的上游只是不进 providers，不参与选路。
  const planned = config.providers.filter(p => p.plan).map(({ id, plan, maxJobsTotal }) => ({ id, plan, maxJobsTotal }));
  config.providers = config.providers.filter(p => {
    try { Object.assign(p, providerCredential(dir, p.keyFile, protectedFiles)); return true; }
    catch { config.disabled[p.id] = '上游 key 文件无效或权限不符'; return false; }
  });
  config.plans = planned.map(p => config.disabled[p.id] ? { ...p, noCredential: true } : p);
  return config;
}

function usageText(dir, maxBytes = USAGE_TAIL_BYTES) {
  let source;
  try { source = openPrivateFile(path.join(dir, 'gateway-usage.jsonl'), fs.constants.O_RDONLY, Infinity); }
  catch (e) { if (e.code === 'ENOENT') return ''; throw e; }
  const { fd, size } = source;
  try {
    if (!size) return '';
    const start = maxBytes > 0 && size > maxBytes ? size - maxBytes : 0;
    const len = size - start;
    const buf = Buffer.allocUnsafe(len);
    let read = 0;
    while (read < len) {
      const n = fs.readSync(fd, buf, read, len - read, start + read);
      if (!n) break;
      read += n;
    }
    return buf.toString('utf8', 0, read);
  } finally { fs.closeSync(fd); }
}
// 打开时固定读取范围；查账期间仍可追加，未提交的末行不计入本次查询。
function* usageBlocks(dir) {
  let source;
  try { source = openPrivateFile(path.join(dir, 'gateway-usage.jsonl'), fs.constants.O_RDONLY, Infinity); }
  catch (e) { if (e.code === 'ENOENT') return; throw e; }
  const { fd, size } = source;
  try {
    const buf = Buffer.allocUnsafe(64 * 1024), parts = [];
    for (let pos = 0; pos < size;) {
      const n = fs.readSync(fd, buf, 0, Math.min(buf.length, size - pos), pos);
      if (!n) break;
      pos += n;
      const chunk = buf.subarray(0, n), rows = [];
      let start = 0;
      for (let end; (end = chunk.indexOf(10, start)) >= 0; start = end + 1) {
        const tail = chunk.subarray(start, end);
        const line = parts.length ? Buffer.concat([...parts, tail]) : tail;
        parts.length = 0;
        const row = core.parseJSON(line.toString('utf8'));
        if (Number.isFinite(row?.t)) rows.push(row);
      }
      if (start < n) parts.push(Buffer.from(chunk.subarray(start)));
      yield rows;
    }
  } finally { fs.closeSync(fd); }
}
function* usageRows(dir) {
  for (const rows of usageBlocks(dir)) yield* rows;
}
async function queryUsage(dir, res, visit) {
  for (const rows of usageBlocks(dir)) {
    if (res.destroyed) return;
    for (const row of rows) visit(row);
    await timers.setImmediate(); // 管理口跨块查询不阻塞其他请求
  }
}

// JSONL 的换行是提交点。keys 文件只存策略、已清理用量和清理恢复点。
const jobId = (runId, keyId) => core.hash(JSON.stringify(runId == null ? ['key', keyId] : ['run', runId]));
function accounting(dir, state, persist, config, clock) {
  const keyFile = path.join(dir, 'gateway-keys.json'), usageFile = path.join(dir, 'gateway-usage.jsonl');
  const book = diskJSON(keyFile, { keys: [] });
  let repairTail = false;
  function replaceLog(text) {
    if (!writeText(usageFile, text)) throw core.fault(500, '网关用量写入失败');
  }
  function recoverLog() {
    let source;
    try { source = openPrivateFile(usageFile, fs.constants.O_RDWR, Infinity); }
    catch (e) { if (e.code === 'ENOENT') { repairTail = false; return; } throw e; }
    const { fd, size } = source;
    try {
      if (size > 0) {
        const last = Buffer.allocUnsafe(1);
        if (fs.readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 10) {
          let cutPos = 0;
          const chunk = Buffer.allocUnsafe(64 * 1024);
          for (let end = size; end > 0;) {
            const start = Math.max(0, end - chunk.length);
            const len = end - start;
            const n = fs.readSync(fd, chunk, 0, len, start);
            const idx = chunk.subarray(0, n).lastIndexOf(10);
            if (idx >= 0) { cutPos = start + idx + 1; break; }
            end = start;
          }
          fs.ftruncateSync(fd, cutPos);
          fs.fsyncSync(fd);
        }
      }
    } finally { fs.closeSync(fd); }
    repairTail = false;
  }
  function append(row) {
    if (repairTail) recoverLog();
    repairTail = true;
    privateFile(usageFile, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT, Infinity,
      fd => fs.appendFileSync(fd, JSON.stringify(row) + '\n'));
    repairTail = false;
  }
  function saveKeys(keys = book.keys, prune = book.prune) {
    save(keyFile, { keys: keys.map(({ usedAmount, usedTokens, ...stored }) => stored), prune });
  }
  function inspectLogForPrune(cut, dropped) {
    let source;
    try { source = openPrivateFile(usageFile, fs.constants.O_RDONLY, Infinity); }
    catch (e) { if (e.code === 'ENOENT') return { hash: core.hash(''), changed: false }; throw e; }
    const { fd, size } = source;
    const hasher = createHash('sha256');
    let changed = false;
    try {
      const buf = Buffer.allocUnsafe(64 * 1024), parts = [];
      for (let pos = 0; pos < size;) {
        const n = fs.readSync(fd, buf, 0, Math.min(buf.length, size - pos), pos);
        if (!n) break;
        pos += n;
        const chunk = buf.subarray(0, n);
        hasher.update(chunk);
        let start = 0;
        for (let end; (end = chunk.indexOf(10, start)) >= 0; start = end + 1) {
          const tail = chunk.subarray(start, end);
          const line = (parts.length ? Buffer.concat([...parts, tail]) : tail).toString('utf8');
          parts.length = 0;
          const row = core.parseJSON(line);
          if (!(row?.t >= cut)) {
            changed = true;
            if (dropped && Number.isFinite(row?.t)) accumulate(dropped, row);
          }
        }
        if (start < n) parts.push(Buffer.from(chunk.subarray(start)));
      }
      if (parts.length) {
        const line = Buffer.concat(parts).toString('utf8');
        const row = core.parseJSON(line);
        if (!(row?.t >= cut)) {
          changed = true;
          if (dropped && Number.isFinite(row?.t)) accumulate(dropped, row);
        }
      }
    } finally { fs.closeSync(fd); }
    return { hash: hasher.digest('hex'), changed };
  }
  function rewriteRetainedLog(cut) {
    let source;
    try { source = openPrivateFile(usageFile, fs.constants.O_RDONLY, Infinity); }
    catch (e) { if (e.code === 'ENOENT') return; throw e; }
    const tmp = `${usageFile}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    const outFd = fs.openSync(tmp, 'wx', 0o600);
    const { fd, size } = source;
    try {
      const buf = Buffer.allocUnsafe(64 * 1024), parts = [];
      for (let pos = 0; pos < size;) {
        const n = fs.readSync(fd, buf, 0, Math.min(buf.length, size - pos), pos);
        if (!n) break;
        pos += n;
        const chunk = buf.subarray(0, n);
        let start = 0, out = '';
        for (let end; (end = chunk.indexOf(10, start)) >= 0; start = end + 1) {
          const tail = chunk.subarray(start, end);
          const line = (parts.length ? Buffer.concat([...parts, tail]) : tail).toString('utf8');
          parts.length = 0;
          const row = core.parseJSON(line);
          if (row?.t >= cut) out += line + '\n';
        }
        if (start < n) parts.push(Buffer.from(chunk.subarray(start)));
        if (out) fs.appendFileSync(outFd, out);
      }
      if (parts.length) {
        const line = Buffer.concat(parts).toString('utf8');
        const row = core.parseJSON(line);
        if (row?.t >= cut) fs.appendFileSync(outFd, line + '\n');
      }
      fs.fsyncSync(outFd);
    } catch (e) {
      try { fs.closeSync(outFd); } catch { /* 已关闭 */ }
      try { fs.unlinkSync(tmp); } catch { /* 清理临时文件 */ }
      fs.closeSync(fd);
      throw core.fault(500, '网关用量写入失败');
    }
    fs.closeSync(fd);
    fs.closeSync(outFd);
    try { platform.rename(tmp, usageFile); }
    catch {
      try { fs.unlinkSync(tmp); } catch { /* 清理临时文件 */ }
      throw core.fault(500, '网关用量写入失败');
    }
  }
  // 若进程在 carried 落盘后、替换 JSONL 前退出，只完成文件替换，不再累计。
  function finishPrune() {
    if (!book.prune) return;
    const { hash } = inspectLogForPrune(book.prune.cut);
    if (hash === book.prune.hash) rewriteRetainedLog(book.prune.cut);
    delete book.prune;
  }
  finishPrune();
  recoverLog();
  if (book.pending && !usageText(dir).endsWith(JSON.stringify(book.pending) + '\n')) append(book.pending);

  function daily(now, rebuild = false) {
    const day = ymd(now);
    if (rebuild || state.daily?.day !== day) {
      const totals = { day, ...core.summary() };
      for (const row of usageRows(dir)) if (ymd(row.t) === day) core.addRow(totals, row);
      state.daily = totals;
      warnings();
      persist();
    }
    return state.daily;
  }
  function warnings() {
    state.daily.warning80 = core.reached(config().daily, state.daily, 0.8);
    for (const p of config().providers) {
      const totals = state.daily.providers[p.id];
      if (totals) totals.warning80 = core.reached(p.daily, totals, 0.8);
    }
  }
  function keyWarning(k) {
    if (core.reached({ tokens: k.tokenBudget, amount: k.amountBudget }, { tokens: k.usedTokens, amount: k.usedAmount }, 0.8)) {
      state.keyWarnings[k.id] = true;
    }
  }
  const logged = new Map(book.keys.map(k => [k.id, { tokens: 0, amount: 0 }]));
  function accumulate(map, row) {
    const sum = map.get(row.keyId);
    if (!sum) return;
    sum.tokens += row.tokens ?? core.charge({ ...core.blankUsage(), ...row }).tokens;
    sum.amount += row.amount || 0;
  }
  for (const row of usageRows(dir)) {
    accumulate(logged, row);
    if (row.planSeq > (state.planSeq || 0)) plans.applyRow(state, row, jobId(row.runId, row.keyId));
  }
  state.keyWarnings = {};
  let upgrade = !!book.pending;
  for (const k of book.keys) {
    const sum = logged.get(k.id);
    // 旧版已清除的明细只能从旧累计与留存明细的差额迁入。
    if (!k.carried && k.usedTokens !== undefined) {
      k.carried = { tokens: Math.max(0, k.usedTokens - sum.tokens), amount: Math.max(0, k.usedAmount - sum.amount) };
      upgrade = true;
    }
    // 旧吊销记录无时间戳，迁移日起留足七天。
    if (k.revoked && k.revokedAt == null) { k.revokedAt = clock(); upgrade = true; }
    k.usedTokens = sum.tokens + (k.carried?.tokens || 0);
    k.usedAmount = sum.amount + (k.carried?.amount || 0);
    keyWarning(k);
  }
  function prune() {
    finishPrune();
    if (repairTail) recoverLog();
    const now = clock(), cut = now - 120 * DAY;
    const keys = book.keys.filter(k => !(k.revokedAt != null && k.revokedAt < now - 7 * DAY ||
      k.expiresAt != null && k.expiresAt < now - 7 * DAY));
    const dropped = new Map(keys.map(k => [k.id, { tokens: 0, amount: 0, ...k.carried }]));
    const { hash, changed } = inspectLogForPrune(cut, dropped);
    if (!upgrade && !changed && keys.length === book.keys.length) return;
    const checkpoint = changed ? { hash, cut } : undefined;
    saveKeys(keys.map(k => ({ ...k, carried: dropped.get(k.id) })), checkpoint);
    book.keys = keys;
    for (const k of keys) k.carried = dropped.get(k.id);
    const retainedJobs = new Set(keys.map(k => jobId(k.runId, k.id)));
    for (const q of Object.values(state.plans || {})) {
      for (const job of Object.keys(q.jobs)) if (!retainedJobs.has(job)) delete q.jobs[job];
    }
    for (const id of Object.keys(state.keyWarnings)) if (!dropped.has(id)) delete state.keyWarnings[id];
    upgrade = false;
    book.prune = checkpoint;
    if (checkpoint) { rewriteRetainedLog(cut); delete book.prune; }
  }
  prune();
  daily(clock(), true);
  return { get keys() { return book.keys; }, daily, warnings, prune, save: () => saveKeys(),
    record(row, key) {
      finishPrune();
      const totals = daily(clock());
      if (row.points !== undefined) row.planSeq = (state.planSeq || 0) + 1;
      append(row);
      try {
        if (row.planSeq) plans.applyRow(state, row, jobId(row.runId, row.keyId));
        if (key) {
          key.usedTokens += row.tokens;
          key.usedAmount += row.amount || 0;
          keyWarning(key);
        }
        if (ymd(row.t) === totals.day) core.addRow(totals, row);
        warnings();
        persist();
      } catch (e) {
        // 追加已提交，只截改末行修正结算状态，重启仍只恢复一次（避免整读大文件）。
        let source;
        try { source = openPrivateFile(usageFile, fs.constants.O_RDWR, Infinity); } catch { source = null; }
        if (source) {
          const { fd, size } = source;
          try {
            const start = Math.max(0, size - USAGE_TAIL_BYTES);
            const len = size - start;
            const buf = Buffer.allocUnsafe(len);
            let read = 0;
            while (read < len) {
              const n = fs.readSync(fd, buf, read, len - read, start + read);
              if (!n) break;
              read += n;
            }
            const slice = buf.subarray(0, read);
            const nl = slice.length >= 2 ? slice.lastIndexOf(10, slice.length - 2) : -1;
            const lineStart = nl >= 0 ? nl + 1 : 0;
            const lastLine = slice.subarray(lineStart).toString('utf8');
            if (core.parseJSON(lastLine)?.requestId === row.requestId) {
              row.errKind = 'other';
              fs.ftruncateSync(fd, start + lineStart);
              fs.appendFileSync(fd, JSON.stringify(row) + '\n');
              fs.fsyncSync(fd);
            }
          } finally { fs.closeSync(fd); }
        }
        throw e;
      }
    } };
}

// 只在 JSON.parse 已验过的原文里找这一层的字段。跳过字符串和嵌套值，
// 避免改到工具参数、历史消息或字符串里的同名字段。位置以原文的字符串下标计。
function fieldSpans(text, open, names) {
  const spans = Object.create(null);
  let duplicate = false;
  let i = open + 1;
  function spaces() { while (text.charCodeAt(i) <= 32) i++; }
  function quoted() {
    i++;
    while (i < text.length) {
      const c = text[i++];
      if (c === '"') return;
      if (c === '\\') i++;
    }
  }
  spaces();
  while (text[i] === '"') {
    const key = i;
    quoted();
    const name = JSON.parse(text.slice(key, i)); // 键名也可能写成 Unicode 转义
    spaces(); i++; spaces(); // 冒号
    const start = i;
    let depth = 0;
    while (i < text.length) {
      const c = text[i];
      if (c === '"') { quoted(); continue; }
      if (!depth && (c === ',' || c === '}')) break;
      if (c === '{' || c === '[') depth++;
      if (c === '}' || c === ']') depth--;
      i++;
    }
    if (names.includes(name)) {
      if (spans[name]) duplicate = true;
      let end = i;
      while (text.charCodeAt(end - 1) <= 32) end--;
      spans[name] = { start, end };
    }
    if (text[i] !== ',') break;
    i++; spaces();
  }
  return { spans, duplicate };
}

function canonicalPayload(body, kind) {
  return name => {
    const out = { ...body, model: name };
    // 和改前一样直接展开：非空字符串、数组会展开成下标键，其余非对象展开为空
    if (kind === 'openai' && body.stream) out.stream_options = { ...body.stream_options, include_usage: true };
    return JSON.stringify(out);
  };
}

// 每次切换上游都从同一份原文出发。只替换 model 的值，OpenAI 流式请求另补用量。
function requestPayload(text, body, kind) {
  const top = fieldSpans(text, text.indexOf('{'), ['model', 'stream', 'stream_options']);
  if (top.duplicate) return canonicalPayload(body, kind);
  const { model, stream_options: options } = top.spans;
  const edits = [model];
  if (kind === 'openai' && body.stream) {
    const flag = '"include_usage":true';
    if (!options) {
      const end = text.lastIndexOf('}');
      edits.push({ start: end, end, value: ',"stream_options":{' + flag + '}' });
    } else if (text[options.start] !== '{') {
      // 非空字符串、数组按改前展开会留下标键，原文替换做不到等价，回退规范序列化
      const opts = body.stream_options;
      if ((typeof opts === 'string' || Array.isArray(opts)) && opts.length) return canonicalPayload(body, kind);
      edits.push({ ...options, value: '{' + flag + '}' });
    } else {
      const inner = fieldSpans(text, options.start, ['include_usage']);
      if (inner.duplicate) return canonicalPayload(body, kind);
      const { include_usage: usage } = inner.spans;
      if (usage) edits.push({ ...usage, value: 'true' });
      else {
        const end = options.end - 1;
        edits.push({ start: end, end, value: (Object.keys(body.stream_options).length ? ',' : '') + flag });
      }
    }
  }
  edits.sort((a, b) => a.start - b.start);
  return name => {
    let out = '', from = 0;
    for (const { start, end, value } of edits) {
      if (value === undefined && name === body.model) continue; // 无需换模型时保留原来的转义
      out += text.slice(from, start) + (value ?? JSON.stringify(name));
      from = end;
    }
    return out + text.slice(from);
  };
}

async function readBody(req, ctx) {
  if (Number(req.headers['content-length']) > LIMIT) throw core.fault(413, '请求体超过 20 MB');
  let size = 0;
  const chunks = [];
  for await (const buf of req.iterator({ destroyOnReturn: false })) {
    size += buf.length;
    if (size > LIMIT) { req.resume(); throw core.fault(413, '请求体超过 20 MB'); }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  const body = core.parseJSON(text);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw core.fault(400, '请求体需要 JSON 对象');
  if (ctx && typeof body.model === 'string') ctx.payload = requestPayload(text, body, ctx.kind);
  return body;
}
function json(res, code, value) {
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(value));
}
function sseHeaders(res) {
  if (!res.headersSent) res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
}
function sendError(res, code, message, kind) {
  if (res.destroyed) return;
  const error = { type: 'gateway_error', message };
  if (!res.headersSent) return json(res, code, { error });
  const wire = kind === 'anthropic' ? 'event: error\ndata: ' + JSON.stringify({ type: 'error', error }) : 'data: ' + JSON.stringify({ error });
  res.end('\n\n' + wire + '\n\n');
}
async function manage(req, res, book, dir, inflight, status, cool, planApi, planSync, clock) {
  let admin;
  try { admin = privateText(path.join(dir, 'token'), 16384).trim(); } catch { /* 缺少口令时拒绝管理操作 */ }
  if (!core.sameSecret(admin, req.headers['x-vpsc-token'])) throw core.fault(401, '管理口令无效');
  const url = new URL(req.url, 'http://localhost');
  if (req.method === 'GET' && url.pathname === '/_vpsc/plan') return json(res, 200, planApi());
  if (url.pathname === '/_vpsc/sync') {
    if (req.method === 'GET') return json(res, 200, planSync());
    if (req.method === 'POST') return json(res, 200, planSync(await readBody(req)));
  }
  const calibration = /^\/_vpsc\/plan\/([\w.-]+)\/calibrate$/.exec(url.pathname);
  if (req.method === 'POST' && calibration) return json(res, 200, planApi(calibration[1], await readBody(req)));
  if (req.method === 'GET' && url.pathname === '/_vpsc/status') return json(res, 200, status());
  if (req.method === 'POST' && url.pathname === '/_vpsc/cool') {
    cool(await readBody(req));
    return json(res, 200, status());
  }
  if (req.method === 'GET' && url.pathname === '/_vpsc/trace') {
    const filters = [...url.searchParams], runId = url.searchParams.get('runId');
    if (filters.length !== 1 || !runId) throw core.fault(400, '时间线查询参数有误');
    const matched = [];
    await queryUsage(dir, res, row => { if (row.runId != null && String(row.runId) === runId) matched.push(row); });
    if (!res.destroyed) return json(res, 200, trace.timeline(matched, runId));
    return;
  }
  if (req.method === 'GET' && url.pathname === '/_vpsc/usage') {
    const filters = [...url.searchParams];
    const [field, value] = filters[0] || [];
    if (filters.length > 1 || (field !== undefined && (!value || !['day', 'keyId', 'runId'].includes(field))) ||
        (field === 'day' && !/^\d{4}-\d{2}-\d{2}$/.test(value))) {
      throw core.fault(400, '用量查询参数有误');
    }
    const sum = core.summary();
    await queryUsage(dir, res, row => {
      if (!field || (field === 'day' ? ymd(row.t) === value : row[field] != null && String(row[field]) === value)) core.addRow(sum, row);
    });
    if (!res.destroyed) return json(res, 200, sum);
    return;
  }
  if (req.url === '/_vpsc/keys') {
    if (req.method === 'GET') return json(res, 200, book.keys.map(({ digest, ...publicKey }) => publicKey));
    if (req.method === 'POST') {
      const policy = core.keyPolicy(await readBody(req));
      const key = randomBytes(32).toString('base64url'), id = randomUUID();
      book.keys.push({ ...policy, id, digest: core.hash(key) });
      try { book.save(); } catch (e) { book.keys.pop(); throw e; }
      return json(res, 201, { id, key });
    }
  } else if (req.method === 'DELETE') {
    const key = book.keys.find(k => '/_vpsc/keys/' + k.id === req.url);
    if (key) {
      const revokedAt = key.revokedAt ?? clock();
      const previous = { revoked: key.revoked, revokedAt: key.revokedAt };
      Object.assign(key, { revoked: true, revokedAt });
      try { book.save(); } catch (e) { Object.assign(key, previous); throw e; }
      const running = [...(inflight.get(key.id) || [])];
      for (const r of running) r.controller.abort(core.fault(401, '网关 key 已吊销', 'cancel'));
      await Promise.all(running.map(r => r.done));
      return json(res, 200, { revoked: true });
    }
  }
  throw core.fault(404, '没有这个管理接口或 key');
}

async function probe(p) {
  const url = p.baseURL + (p.kind === 'anthropic' && !p.baseURL.endsWith('/v1') ? '/v1/models' : '/models');
  const headers = p.kind === 'openai' ? { authorization: 'Bearer ' + p.secret }
    : { 'x-api-key': p.secret, 'anthropic-version': '2023-06-01' };
  return new Promise(resolve => {
    const transport = url.startsWith('https:') ? https : http;
    const req = transport.request(url, { method: 'GET', headers, signal: AbortSignal.timeout(5000) }, res => {
      resolve({ status: res.statusCode, retryAfter: res.headers['retry-after'] });
      res.destroy();
    });
    req.on('error', () => resolve({ status: 502 }));
    req.end();
  });
}

function upstream(req, payload, candidate, signal, headerMs) {
  const { provider: p } = candidate;
  const url = new URL(p.baseURL);
  const base = url.pathname.replace(/\/$/, '');
  // OpenAI baseURL 可以带供应商自己的版本前缀（如 /api/v3）。
  url.pathname = base + ((base && p.kind === 'openai') || base.endsWith('/v1') ? req.url.slice(3) : req.url);
  const headers = { 'content-type': 'application/json' };
  for (const h of ['user-agent', 'accept']) if (req.headers[h] !== undefined) headers[h] = req.headers[h];
  if (p.kind === 'anthropic') {
    headers['x-api-key'] = p.secret;
    for (const h of ['anthropic-version', 'anthropic-beta']) if (req.headers[h]) headers[h] = req.headers[h];
  } else headers.authorization = 'Bearer ' + p.secret;
  return new Promise((resolve, reject) => {
    const client = (url.protocol === 'https:' ? https : http).request(url, { method: 'POST', headers, signal }, resolve);
    const timer = setTimeout(() => client.destroy(core.fault(504, '上游响应头超时', 'timeout')), headerMs);
    client.once('response', () => clearTimeout(timer));
    client.once('error', e => { clearTimeout(timer); reject(e); });
    client.end(payload);
  });
}

function trackCacheClamped(value, ctx) {
  const u = value?.message?.usage || value?.usage;
  if (!u) return;
  const cached = u.prompt_tokens_details?.cached_tokens ?? u.prompt_cache_hit_tokens ?? u.cached_tokens;
  const ok = n => Number.isFinite(n) && n >= 0;
  if (ok(u.prompt_tokens) && ok(cached)) ctx.cacheClamped = cached > u.prompt_tokens;
  else if (ok(u.prompt_tokens) || ok(u.input_tokens)) ctx.cacheClamped = false;
}
function trackSseClamped(text, ctx) {
  if (!text || (!text.includes('prompt_tokens') && !text.includes('input_tokens'))) return;
  for (const block of text.split(/\r?\n\r?\n/)) {
    if (!block.includes('prompt_tokens') && !block.includes('input_tokens')) continue;
    const data = block.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).replace(/^ /, '')).join('\n');
    trackCacheClamped(core.parseJSON(data), ctx);
  }
}

// 只在拿到首块正文后提交成功响应。keepalive 提交的是 SSE 传输头，不代表某个上游已被选定。
async function attempt(req, res, body, candidate, ctx) {
  const payload = ctx.payload(candidate.model);
  const up = await upstream(req, payload, candidate, ctx.signal, ctx.headerMs);
  const status = up.statusCode;
  if (status < 200 || status >= 300) {
    const parts = [], client = core.failureType(status) === 'client';
    let size = 0;
    // 故障响应可能只有头、正文一直不结束。只给错误分类留一小段时间和样本。
    const timer = setTimeout(() => up.destroy(), 1000);
    try {
      for await (const buf of up) {
        ctx.firstByte();
        parts.push(buf); size += buf.length;
        if (size >= 65536) break;
      }
    } catch (e) {
      if (ctx.signal.aborted) throw e;
      if (client) return { status: 502, type: 'client', interrupted: true };
      // 已收到失败状态，仍可依状态码与已有正文分类。
    } finally { clearTimeout(timer); }
    const sample = Buffer.concat(parts).toString('utf8', 0, 65536), value = core.parseJSON(sample);
    const type = core.failureType(status, sample, candidate.provider.plan);
    if (type === 'client') {
      // 保留简单的字段校验错误格式；错误正文可能包含回显的提示词或凭证。
      return { type, status, data: JSON.stringify({ error: status === 400 ? 'invalid field' : '上游拒绝了请求' }) };
    }
    return { type, status, retryAfter: up.headers['retry-after'], resetAt: plans.quotaReset(value, up.headers, sample) };
  }
  const stream = body.stream === true;
  const parser = stream ? core.sseUsage(ctx.usage, ctx.kind, candidate.provider.plan) : core.responseBuffer(32 * 1024 * 1024);
  if (stream) {
    ctx.estimate = parser.estimate;
    ctx.inputBytes = Buffer.byteLength(payload);
    ctx.sentBytes = 0;
  }
  function writeFrame(text) {
    if (!text) return true;
    trackSseClamped(text, ctx);
    const ready = res.write(text);
    ctx.sentBytes += Buffer.byteLength(text);
    return ready;
  }
  let cancelFirstByte = ctx.firstByteMs > 0
    ? (ctx.schedule || defaultSchedule)(() => up.destroy(core.fault(504, '上游首字节超时', 'timeout')), ctx.firstByteMs)
    : null;
  try {
    for await (const buf of up) {
      if (cancelFirstByte) { cancelFirstByte(); cancelFirstByte = null; }
      ctx.received();
      if (stream) {
        sseHeaders(res);
        if (!writeFrame(parser.push(buf))) await once(res, 'drain', { signal: ctx.signal });
      } else parser.append(buf);
    }
  } finally {
    if (cancelFirstByte) cancelFirstByte();
  }
  if (!ctx.committed) throw Error();
  if (stream) {
    const { failure, resetAt, seen, tail } = parser.end();
    writeFrame(tail);
    if (failure) return { status: 502, type: failure, resetAt: resetAt ?? plans.quotaReset(null, up.headers), delivered: true };
    return seen ? { status } : { status: 502, type: 'other' };
  }
  const data = parser.take(), value = core.parseJSON(data.toString());
  core.extractUsage(value, ctx.usage);
  trackCacheClamped(value, ctx);
  if (value === null) return { status: 502, type: 'other' };
  if (value?.error) {
    const sample = JSON.stringify(value.error);
    return { type: core.failureType(502, sample, candidate.provider.plan), resetAt: plans.quotaReset(value, up.headers, sample), status: 502 };
  }
  return { status, data, mime: up.headers['content-type'] };
}

// 每次实发之前同步检查并登记。按 key 记最后活动，按 runId 去重，吊销立即释放。
function activeRuns(state, p, book, at) {
  state.slots ||= {};
  const slots = state.slots[p.id] ||= {};
  const runs = new Set();
  for (const [id, last] of Object.entries(slots)) {
    const key = book.keys.find(k => k.id === id);
    if (!key || key.revoked || at - last >= 120000) delete slots[id];
    else runs.add(jobId(key.runId, id));
  }
  return runs;
}
function slotFull(state, p, ctx, at) {
  if (!p.maxJobs && !p.maxJobsTotal) return false;
  const assigned = p.maxJobsTotal && sync.effective(state, p, at).slots;
  const limit = Math.min(p.maxJobs ?? Infinity, assigned ?? p.maxJobsTotal ?? Infinity);
  const runs = activeRuns(state, p, ctx.book, at);
  if (runs.has(ctx.job) || runs.size < limit) return false;
  if (assigned !== undefined && runs.size >= assigned && runs.size < (p.maxJobs ?? Infinity))
    (state.slotDemand ||= {})[p.id] = at + 120000;
  return true;
}
function blocked(state, p, ctx, at) {
  if (!ctx.available(p)) return 'daily';
  if (p.plan) {
    const q = p.plan.account ? sync.effective(state, p, at) : plans.current(state, p.id, at);
    if (core.reached({ amount: p.plan.perJob }, { amount: q.jobs[ctx.job] })) return 'perJob';
    if (core.reached({ amount: p.plan.weekly }, { amount: q.usedWeek })) return 'planWeek';
    if (core.reached({ amount: p.plan.window5h }, { amount: q.used5h }) || state.cooldowns[p.id]?.deadlines?.plan5h > at) return 'plan5h';
  }
  return slotFull(state, p, ctx, at) ? 'slot' : null;
}
function startAttempt(state, c, ctx, at, persist) {
  const p = c.provider;
  if (p.plan) {
    const q = plans.current(state, p.id, at);
    if (p.plan.account && q.window5hStartAt === null) sync.record(state, p.plan.account, { at, points: 0 });
    plans.current(state, p.id, at, true);
  }
  if (p.maxJobs || p.maxJobsTotal) state.slots[p.id][ctx.key.id] = at;
  if (p.plan || p.maxJobs) persist();
  ctx.candidate = c;
  ctx.row.attempts++;
  if (ctx.config.metered) {
    ctx.row.attemptsByProvider ||= {};
    ctx.row.attemptsByProvider[p.id] = (ctx.row.attemptsByProvider[p.id] || 0) + 1;
  }
  ctx.sentAt = at;
  ctx.peak = plans.isPeak(p.peak, at);
}
function coolFailure(state, p, result, at) {
  const prev = state.cooldowns[p.id];
  if (p.plan && (result.status === 429 || ['rate', 'balance'].includes(result.type))) {
    const until = result.resetAt > at ? result.resetAt : state.plans[p.id].window5hResetAt || at;
    const deadlines = { ...prev?.deadlines, plan5h: until };
    state.cooldowns[p.id] = { ...prev, type: 'plan5h', until: Math.max(...Object.values(deadlines)), deadlines, counts: { ...prev?.counts } };
    return 'plan5h';
  }
  state.cooldowns[p.id] = core.cooldown(prev, result.type, result.retryAfter, at);
  return result.type === 'other' ? 'timeout' : result.type;
}
function logSwitch(ctx, from, to, reason) {
  if (!from || from === to) return;
  ctx.row.switches = (ctx.row.switches || 0) + 1;
  console.info(JSON.stringify({ runId: ctx.key.runId, from, to, reason }));
}

function upstreamKind(status) {
  if (status === 429) return 'rate';
  if (status === 401 || status === 403) return 'auth';
  if (status >= 400 && status < 500) return 'client';
  if (status >= 500) return 'upstream';
  return null;
}
// 尝试与同家重试都在原转发链内。每次等待后重新检查 key、窗口和名额。
async function tryCandidate(c, ctx, state, persist, send, onStart, sticky) {
  const p = c.provider;
  let retrySticky = c.ref === sticky, retryRate = ctx.config.metered;
  for (;;) {
    ctx.signal.throwIfAborted();
    ctx.checkBudget();
    const at = ctx.clock(), reason = blocked(state, p, ctx, at);
    if (reason) return { skipped: reason };
    onStart();
    startAttempt(state, c, ctx, at, persist);
    let result;
    try { result = await send(c); }
    catch (e) {
      if (ctx.signal.aborted) {
        if (ctx.current(p) && [502, 504].includes(ctx.signal.reason.status)) {
          coolFailure(state, p, { type: 'other' }, ctx.clock());
          persist();
        }
        throw ctx.signal.reason;
      }
      result = { type: 'other', errKind: e.errKind, status: e.status || 502, connection: !e.status };
    }
    ctx.lastErrKind = result.errKind || upstreamKind(result.status);
    if (result.interrupted) throw core.fault(502, '上游错误响应中断', 'upstream');
    if (result.type === 'client') return { result };
    if (!result.type && result.status < 300) {
      if (ctx.current(p)) {
        // 较早发出的成功响应不能清掉在途时收到的套餐限额。
        if (!(state.cooldowns[p.id]?.deadlines?.plan5h > ctx.clock())) delete state.cooldowns[p.id];
        state.lastSuccessAt[p.id] = ctx.clock();
      }
      persist();
      return { result };
    }
    const after = ctx.clock(), delay = core.retryMs(result.retryAfter, after);
    if (!ctx.committed && retryRate && result.status === 429 && delay >= 0 && delay <= ctx.config.rateWaitMax * 1000) {
      retryRate = false;
      await ctx.sleep(delay, ctx.signal);
      continue;
    }
    let failure = result.type;
    if (ctx.current(p)) { failure = coolFailure(state, p, result, after); persist(); }
    if (ctx.committed) {
      if (result.delivered) return { result };
      throw core.fault(result.status, '上游回复中断', 'upstream');
    }
    if (!retrySticky || !(result.connection || [503, 529].includes(result.status))) return { failure };
    retrySticky = false;
    await ctx.sleep(1000, ctx.signal);
  }
}
async function forward(req, res, body, route, ctx, state, persist, sessions, keepaliveMs) {
  const { clock, config } = ctx;
  const session = core.sessionId(ctx.key.id, route.group, req.headers['x-vpsc-session'], body.messages);
  const sticky = core.affinity(sessions, session, clock());
  const long = ctx.key.long || route.list.some(c => c.provider.longOnly) &&
    Buffer.byteLength(JSON.stringify(body)) / 4 > config.longTokens;
  const eligible = p => !p.longOnly || long;
  const tried = new Set();
  const deadline = clock() + config.slotWaitMax * 1000;
  const preferred = core.candidates(route.list, ctx.kind, {}, sticky, clock(), eligible)[0]?.provider.id;
  let lastFailure;
  function send(c) {
    if (body.stream === true && !ctx.heartbeat) ctx.heartbeat = setInterval(() => {
      if (!res.destroyed && !res.writableNeedDrain) { sseHeaders(res); res.write(': keepalive\n\n'); }
    }, keepaliveMs);
    return attempt(req, res, body, c, ctx);
  }
  for (;;) {
    ctx.signal.throwIfAborted();
    ctx.checkBudget();
    const at = clock(), skipped = new Map();
    const available = p => {
      if (!eligible(p)) return false;
      const reason = blocked(state, p, ctx, at);
      if (reason) skipped.set(p.id, reason);
      return !reason;
    };
    const candidates = core.candidates(route.list, ctx.kind, state.cooldowns, sticky, at, available);
    const waitingForSlot = [...skipped.values()].includes('slot');
    const avoid = c => c.ref !== sticky && c.provider.peak?.avoid && plans.isPeak(c.provider.peak, at);
    candidates.sort((a, b) => Number(!!avoid(a)) - Number(!!avoid(b)));
    for (const c of candidates) {
      if (tried.has(c.ref) || waitingForSlot && state.cooldowns[c.provider.id]?.until > clock()) continue;
      const onStart = () => {
        const from = ctx.candidate?.provider.id || preferred;
        const reason = lastFailure || skipped.get(from) || state.cooldowns[from]?.type || 'peak';
        logSwitch(ctx, from, c.provider.id, reason === 'slot' ? 'overload' : reason === 'other' ? 'timeout' : reason);
      };
      const outcome = await tryCandidate(c, ctx, state, persist, send, onStart, sticky);
      if (outcome.skipped) { skipped.set(c.provider.id, outcome.skipped); continue; }
      tried.add(c.ref);
      if (outcome.result) {
        if (!outcome.result.type) {
          const moved = config.metered && (ctx.row.switches || sticky === c.ref && sessions.get(session)?.moved || c.provider.peak?.avoid);
          core.remember(sessions, session, c.ref, ctx.usage, clock(), !!moved);
        }
        return outcome.result;
      }
      lastFailure = outcome.failure;
    }
    const reasons = new Set(skipped.values());
    if (!reasons.has('slot')) {
      if (reasons.has('perJob')) throw core.fault(429, '本单额度已用完', 'budget');
      if (reasons.has('plan5h') || reasons.has('planWeek') || lastFailure === 'plan5h') throw core.fault(429, '套餐额度已用完', ctx.lastErrKind || 'budget');
      throw core.fault(503, '没有可用上游', ctx.lastErrKind || (reasons.has('daily') ? 'budget' : 'other'));
    }
    const remaining = deadline - clock();
    if (remaining <= 0) {
      if (!res.headersSent) res.setHeader('retry-after', '1');
      throw core.fault(429, '上游并发已满');
    }
    await ctx.sleep(Math.min(remaining, 1000), ctx.signal);
  }
}

async function startGateway({ dir = process.env.VPSC_GATEWAY_DIR || path.join(os.homedir(), '.config', 'vpsc'),
  port = Number(process.env.VPSC_GATEWAY_PORT ?? 7695), keepaliveMs = Number(process.env.VPSC_GATEWAY_KEEPALIVE_MS || 3000),
  now: clock = () => Date.now(), sleep = (ms, signal) => timers.setTimeout(ms, undefined, { signal }),
  avoidOccupied = false, protectedFiles = false, onRoutes, groupMs = 540000, headerMs = 60000,
  firstByteMs = Number(process.env.VPSC_GATEWAY_FIRST_BYTE_MS || 120000), idleMs = Number(process.env.VPSC_GATEWAY_IDLE_MS || 120000),
  probeFn = probe, schedule = defaultSchedule } = {}) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stateFile = path.join(dir, 'gateway-state.json');
  const state = diskJSON(stateFile, { cooldowns: {} });
  state.lastSuccessAt ||= {};
  state.keyHashes ||= {};
  const persist = () => {
    state.healthy = healthStatus(state, clock()).healthy;
    save(stateFile, state);
  };
  let config = loadConfig(dir, protectedFiles);
  function announce(port) {
    if (!onRoutes) return;
    const routes = core.allowed({ ...config, providers: config.providers.filter(p => p.kind === 'openai') },
      { groups: ['light','mid','heavy'] });
    const gateway = {};
    for (const [key, route] of routes) if (key.startsWith('group/')) {
      const list = route.list.filter(c => /^[\w.-]{1,100}\/[\w./:=,-]{1,150}$/.test(c.ref));
      if (list.length) gateway[route.group] = list.map(c => ({ ref: c.ref, free: c.provider.free }));
    }
    onRoutes({ port, gateway, error: config.configError || !config.providers.length });
  }
  const book = accounting(dir, state, persist, () => config, clock), sessions = new Map();
  function planSync(body) {
    if (!body) return sync.report(state, config.plans || [], p => activeRuns(state, p, book, clock()).size, clock());
    try { sync.receive(state, body, clock()); } catch { throw core.fault(400, '套餐同步字段无效'); }
    persist();
    return { ok: true };
  }
  function planApi(id, body) {
    const providers = config.plans || [], now = clock();
    if (id === undefined) {
      // 到期值由持久化的截止时刻确定；只查询不会新开窗口。
      return Object.fromEntries(providers.map(p => [p.id, planView(p, now)]));
    }
    const provider = providers.find(p => p.id === id);
    if (!provider) throw core.fault(404, '套餐不存在');
    const q = plans.current(state, id, now), previous = { ...q }, cooldown = state.cooldowns[id];
    try { plans.calibrate(state, id, body, now); } catch { throw core.fault(400, '套餐校准参数有误'); }
    if (body.window5hResetAt !== undefined && cooldown?.deadlines?.plan5h > now) {
      const deadlines = { ...cooldown.deadlines, plan5h: q.window5hResetAt };
      state.cooldowns[id] = { ...cooldown, deadlines, until: Math.max(...Object.values(deadlines)) };
    }
    const account = provider.plan.account;
    if (account) sync.record(state, account, { at: now,
      patch: Object.fromEntries(Object.keys(body).map(k => [k, q[k]])) });
    try { persist(); } catch (e) {
      if (account) { state.planStreams[account].pending.pop(); state.planStreams[account].seq--; }
      state.plans[id] = previous;
      if (cooldown) state.cooldowns[id] = cooldown;
      throw e;
    }
    return planView(provider, now);
  }
  // 没有可用凭证的套餐照常显示和校准，标明不参与选路。
  function planView(p, now) {
    const view = plans.view(sync.effective(state, p, now), p.plan);
    return p.noCredential ? { ...view, noCredential: true, note: '无可用凭证，不参与选路' } : view;
  }
  let rejectedBeforeAuth = 0; // 仅保留本次启动的计数，不让未认证请求触发落盘
  function status() {
    book.daily(clock());
    return { ...healthStatus(state, clock()), rejectedBeforeAuth };
  }
  function cool({ provider, all }) {
    const previous = state.cooldowns;
    if (all === true && provider === undefined) state.cooldowns = {};
    else if (all === undefined && typeof provider === 'string' && Object.hasOwn(status().providers, provider)) {
      state.cooldowns = { ...previous };
      delete state.cooldowns[provider];
    } else throw core.fault(400, '需要指定一家上游或全部上游');
    try { persist(); } catch (e) { state.cooldowns = previous; throw e; }
  }
  async function check(nextConfig) {
    config = nextConfig;
    sync.attach(state, config.plans || [], () => usageRows(dir), clock());
    state.disabled = config.disabled;
    state.configError = !!config.configError;
    state.loaded = config.providers.map(p => p.id);
    book.daily(clock());
    book.warnings();
    await Promise.all(config.providers.map(async p => {
      const hash = p.keyHash;
      if (state.keyHashes[p.id] && state.keyHashes[p.id] !== hash) {
        delete state.cooldowns[p.id];
        delete state.lastSuccessAt[p.id];
      }
      state.keyHashes[p.id] = hash;
      const before = state.cooldowns[p.id], success = state.lastSuccessAt[p.id];
      const { status, retryAfter } = await probeFn(p);
      // 探测在途时，若密钥被更换/吊销或人工清理/更新了业务结果，作废本次探测结果。
      let liveHash = null;
      try { liveHash = providerCredential(dir, p.keyFile, protectedFiles).keyHash; } catch { /* 密钥文件已移除或失效 */ }
      if (liveHash !== hash || state.keyHashes[p.id] !== hash || !config.providers.some(cur => cur.id === p.id && cur.keyHash === hash)) return;
      if (state.cooldowns[p.id] !== before || state.lastSuccessAt[p.id] !== success || [404, 405].includes(status)) return;
      if (status >= 200 && status < 300) {
        state.lastSuccessAt[p.id] = clock();
        const remaining = core.afterProbe(before);
        if (remaining) state.cooldowns[p.id] = remaining;
        else delete state.cooldowns[p.id];
      } else if ([401, 402, 403].includes(status)) {
        // 探测只对「凭证失效 / 没钱」下结论。有的平台列模型回 400、5xx 或限流，不代表对话接口不能用，不能因此冷却一家好上游。
        state.cooldowns[p.id] = core.cooldown(before, status === 402 ? 'balance' : 'auth', retryAfter, clock());
      }
    }));
    state.checkedAt = clock();
    persist();
  }
  await check(config);
  const inflight = new Map();
  const server = http.createServer(async (req, res) => {
    const started = clock(), kind = ENTRIES.get(req.url);
    const controller = new AbortController();
    res.once('close', () => { if (!res.writableEnded) controller.abort(core.fault(499, '客户端已断开', 'cancel')); });
    const row = { t: started, keyId: null, runId: null, issueId: null, group: null, provider: null, model: null, attempts: 0, ttfbMs: null };
    const ctx = { row, kind, headerMs, firstByteMs, schedule, clock, config, sleep, book, signal: controller.signal, usage: core.blankUsage() };
    let timer, result, error, settled;
    try {
      if ('origin' in req.headers) throw core.fault(403, '拒绝带 Origin 的请求');
      if (req.url.startsWith('/_vpsc/')) return await manage(req, res, book, dir, inflight, status, cool, planApi, planSync, clock);
      const token = req.headers['x-api-key'] || req.headers.authorization?.match(/^Bearer (\S+)$/i)?.[1] || '';
      const digest = core.hash(token);
      ctx.key = book.keys.find(k => k.digest === digest);
      if (ctx.key) Object.assign(row, { keyId: ctx.key.id, runId: ctx.key.runId, issueId: ctx.key.issueId });
      if (req.url.startsWith('/v1/') && !config.providers.length) throw core.fault(503, unconfigured);
      if (!kind && !(req.method === 'GET' && req.url === '/v1/models')) throw core.fault(404, '未知入口');
      if (kind && req.method !== 'POST') throw core.fault(405, '入口需要 POST');
      ctx.current = p => state.keyHashes[p.id] === p.keyHash;
      ctx.checkBudget = () => core.validateKey(ctx.key, clock(), ctx.key && core.reached(config.daily, book.daily(clock())));
      ctx.available = p => !core.reached(p.daily, book.daily(clock()).providers[p.id]);
      ctx.checkBudget();
      const routes = core.allowed(config, ctx.key);
      if (!kind) return json(res, 200, { object: 'list', data: Array.from(routes.keys(), id => ({ id, object: 'model' })) });
      // 从认证通过就登记，包括仍在上传正文的请求。吊销返回时它们已全部结账。
      const id = ctx.key.id, running = inflight.get(id) || new Set();
      const operation = { controller };
      operation.done = new Promise(resolve => {
        settled = () => { running.delete(operation); if (!running.size) inflight.delete(id); resolve(); };
      });
      running.add(operation);
      inflight.set(id, running);
      timer = setTimeout(() => controller.abort(core.fault(504, '整组等待超时', 'timeout')), groupMs);
      ctx.firstByte = () => { row.ttfbMs ??= Math.max(0, clock() - started); };
      ctx.received = () => {
        ctx.firstByte();
        ctx.committed = true;
        clearInterval(ctx.heartbeat);
        clearTimeout(timer);
        timer = setTimeout(() => controller.abort(core.fault(502, '上游回复中断', 'timeout')), idleMs);
      };
      const stopReading = () => req.destroy();
      ctx.signal.addEventListener('abort', stopReading, { once: true });
      let body;
      try { body = await readBody(req, ctx); }
      finally { ctx.signal.removeEventListener('abort', stopReading); }
      ctx.signal.throwIfAborted();
      ctx.checkBudget();
      const route = routes.get(body.model);
      if (!route) throw core.fault(403, '未授权或不可用的组或模型');
      row.group = route.group;
      ctx.job = jobId(ctx.key.runId, ctx.key.id);
      result = await forward(req, res, body, route, ctx, state, persist, sessions, keepaliveMs);
    } catch (e) {
      error = controller.signal.reason || e;
    } finally {
      clearTimeout(timer);
      clearInterval(ctx.heartbeat);
      if (kind && req.method === 'POST' && !ctx.key) {
        rejectedBeforeAuth = Math.min(Number.MAX_SAFE_INTEGER, rejectedBeforeAuth + 1);
      } else if (kind && req.method === 'POST') {
        const c = ctx.candidate;
        if (ctx.estimate?.(ctx.inputBytes, ctx.sentBytes, error || result?.type)) row.estimated = true;
        const cost = core.charge(ctx.usage, c?.provider.prices[c.model]);
        if (c && ctx.peak && cost.amount !== null) cost.amount *= c.provider.peak.mult;
        if (c?.provider.plan) {
          const plan = c.provider.plan;
          row.sentAt = ctx.sentAt;
          if (plan.account) row.planAccount = plan.account;
          row.points = plans.points(ctx.usage, plan.rate[c.model], ctx.peak ? 1 : plan.offPeakMult);
        }
        row.errKind = error ? error.errKind || 'other' : result?.type ? ctx.lastErrKind || 'other' : null;
        if (c?.provider.peak) row.peak = ctx.peak;
        const { inputTotal, cacheHitRate } = core.cacheStats(ctx.usage);
        if (ctx.cacheClamped) row.cacheClamped = true;
        Object.assign(row, ctx.usage, { inputTotal, cacheHitRate, channel: 'gateway', requestId: randomUUID(), provider: c?.provider.id ?? null, model: c?.model ?? null, ...cost,
          elapsedMs: Math.max(row.ttfbMs || 0, clock() - started), status: error ? error.status || 500 : result?.status || 500 });
        try { book.record(row, ctx.key); }
        catch { error = core.fault(500, '网关记账失败'); console.error('网关记账失败，请检查状态目录'); }
      }
      settled?.();
    }
    if (error) return sendError(res, error.status || 500, error.status ? error.message : '网关内部错误', kind);
    if (res.destroyed) return;
    if (res.headersSent && result.type === 'client') return sendError(res, result.status, '上游拒绝了请求', kind);
    if (!res.headersSent) res.writeHead(result.status, { 'content-type': result.mime || 'application/json' });
    res.end(result.data);
  });
  try { server.listen(port, '127.0.0.1'); await once(server, 'listening'); }
  catch (e) {
    if (!avoidOccupied || e.code !== 'EADDRINUSE') throw e;
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
  }
  announce(server.address().port);
  const reload = async () => {
    try { await check(loadConfig(dir, protectedFiles)); announce(server.address().port); } catch { console.error('网关健康检查失败'); }
  };
  const health = setInterval(reload, 5 * 60000);
  // 回环 AI 账号页填了 / 换了 / 删了 Key（local/payg-keys.js 改 gateway.json）：节点叫一声马上重读，不用等 5 分钟那一轮
  server.reload = reload;
  const retention = setInterval(() => { try { book.prune(); } catch { console.error('网关用量清理失败'); } }, DAY);
  server.once('close', () => { clearInterval(health); clearInterval(retention); });
  return server;
}
if (require.main === module) {
  const child = process.env.VPSC_GATEWAY_CHILD === '1' && !!process.send;
  if (child) process.once('disconnect', () => process.exit(0));
  startGateway(child ? { avoidOccupied: true, protectedFiles: true, onRoutes: m => process.send(m) } : {}).then(server => {
    if (child) process.on('message', m => { if (m?.type === 'reload') server.reload(); });
  }, () => {
    console.error('网关启动失败，请检查端口和状态目录');
    if (child) process.disconnect();
    process.exitCode = 1;
  });
}
module.exports = { startGateway, heartbeat, usageRows, usageText, privateText, probe, providerCredential, isPrivateCredentialPath, loadConfig, USAGE_TAIL_BYTES };
