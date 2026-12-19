'use strict';
// 回环电脑端。外层消息仍是 4c 的 AES-GCM；内层只在两端出现。
// 每台手机一次传一批小请求，上传每片等确认，下载每三片等确认。
// 180 KiB 经两次 base64 后约 328 KB，三片连同 JSON 装得进一次 1 MiB 的 push 和 feed。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const access = require('./phone-access.js');
const PART = 180 * 1024, WINDOW = 3, MAX = 16 << 20, IDLE = 180000;
const MAX_LOG = 32 << 20, RECEIPT_TTL = 7 * 864e5, MAX_RUNNING = 2;
const MAX_VIEWS = 256;
const ID = /^[\w-]{16,64}$/;
const REQUEST_KEYS = new Set(['id', 'method', 'path', 'query', 'body', 'headers', 'encoding']);
const digest = data => crypto.createHash('sha256').update(data).digest('hex');
// App 重开后对象键的排列可能不同，内容才是同一编号的核对依据。数组（如批注清单）仍区分顺序。
const fingerprint = req => digest(JSON.stringify(req, (_, v) => v && typeof v === 'object' && !Array.isArray(v)
  ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v));
const error = (status, text, code) => [status, { error: text, code }];
const interrupted = () => error(409, '上次操作的结果还没确认，请先在电脑上核对。', 'uncertain');
const conflict = () => error(409, '请求编号已经用过，请重新核对。', 'id_conflict');

// 只计手机发消息这一路。步骤名全由本机代码给出，编号、路径、账号、内容和报错一律不进日志。
function sendTimer({ receivedAt, verifiedAt, assembledAt }) {
  let last = receivedAt, label = '解密验重';
  const times = [];
  function step(next, at = performance.now()) {
    times.push(label + '=' + Math.round(at - last) + 'ms');
    last = at;
    label = next;
  }
  if (assembledAt != null) step('收齐分片', verifiedAt);
  step('解包排队', assembledAt ?? verifiedAt);
  step('登记请求');
  return { step, done() {
    step('合计');
    console.error('[phone-send] ' + times.join(' ') + ' 合计=' + Math.round(last - receivedAt) + 'ms');
  } };
}

function readLog(platform, file) {
  let fd;
  try {
    fd = platform.openNoFollow(file, fs.constants.O_RDWR);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || st.size > MAX_LOG) throw Error('手机记录不完整');
    const raw = fs.readFileSync(fd);
    const end = raw.lastIndexOf(10) + 1;
    // 占号写完并同步后才会执行。只去掉没写完的尾行，回执写到一半时仍保留前面的占号。
    if (end < raw.length) {
      fs.ftruncateSync(fd, end);
      fs.fsyncSync(fd);
    }
    return raw.toString('utf8', 0, end);
  } catch (e) { if (fd === undefined && e.code === 'ENOENT') return ''; throw e; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}
function append(platform, file, line) {
  const fd = platform.privateAppendFd(file);
  try {
    const bytes = Buffer.from(line);
    for (let at = 0; at < bytes.length;) {
      const n = fs.writeSync(fd, bytes, at, bytes.length - at);
      if (!n) throw Error('手机记录没有写完整');
      at += n;
    }
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
}

function forget(dir, phone) {
  if (!/^rp_[\w-]{12}$/.test(phone)) return;
  for (const suffix of ['seen', 'receipts']) {
    const file = path.join(dir, 'relay-' + phone + '-' + suffix + '.log');
    try { fs.unlinkSync(file); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
}

// 分开保存短期随机数和七天内的写入回执。先占号落盘再进分发，成功、失败都保存首次应答。
// 若进程在副作用和回执落盘之间退出，只提示核对，不擅自执行第二遍。
function journal({ dir, platform, phone, key, now, seal, unseal }) {
  const file = suffix => path.join(dir, 'relay-' + phone + '-' + suffix + '.log');
  const seen = new Map(), receipts = new Map(), pending = new Map();
  const nonces = readLog(platform, file('seen'));
  for (const line of nonces.split('\n')) if (line) {
    const [at, n, extra] = line.split(' ');
    if (!ID.test(n) || !/^\d{1,15}$/.test(at) || extra !== undefined) throw Error('手机记录不完整');
    seen.set(n, Number(at));
  }
  const log = readLog(platform, file('receipts'));
  let size = log.length, count = seen.size, failed = false;
  const loaded = now();
  let compact = false, expires = Infinity;
  for (const line of log.split('\n')) if (line) {
    const parts = line.split(' ');
    // 旧记录以至少 16 个字符的编号开头，首次读取时补时间，再保留七天。
    const dated = /^\d{1,15}$/.test(parts[0]);
    const at = dated ? Number(parts.shift()) : loaded;
    const [id, hash, data] = parts;
    if (!ID.test(id) || !/^[a-f0-9]{64}$/.test(hash) || parts.length > 3 || data !== undefined && !/^[\w-]+$/.test(data))
      throw Error('手机记录不完整');
    if (!dated) compact = true;
    receipts.set(id, { at, hash, data });
    expires = Math.min(expires, at + RECEIPT_TTL);
  }
  const prefix = (id, e) => e.at + ' ' + id + ' ' + e.hash;
  // 短写后再追加会把两行粘在一起。记录出错只停用这部手机，等重开时重新核对。
  function useLog(fn) {
    if (failed) throw Error('手机记录不完整');
    try { return fn(); }
    catch (e) { failed = true; throw e; }
  }
  const record = (suffix, line) => useLog(() => append(platform, file(suffix), line));
  function prune(at) {
    const keep = [];
    expires = Infinity;
    for (const [id, entry] of receipts) {
      if (entry.at + RECEIPT_TTL < at && !pending.has(id)) { receipts.delete(id); continue; }
      expires = Math.min(expires, entry.at + RECEIPT_TTL);
      keep.push(prefix(id, entry) + (entry.data ? ' ' + entry.data : '') + '\n');
    }
    const text = keep.join('');
    useLog(() => platform.privateWrite(file('receipts'), text));
    size = text.length;
  }
  if (compact || expires < loaded) prune(loaded);
  function fresh(n, ttl) {
    const at = now();
    for (const [id, t] of seen) if (t < at - ttl) seen.delete(id);
    if (seen.has(n) || seen.size >= 4096) return false;
    if (count >= 4096) {
      useLog(() => platform.privateWrite(file('seen'), [...seen].map(([id, t]) => t + ' ' + id + '\n').join('')));
      count = seen.size;
    }
    record('seen', at + ' ' + n + '\n');
    seen.set(n, at);
    count++;
    return true;
  }
  async function once(req, run, signal) {
    const id = req.id, hash = fingerprint(req), aad = 'receipt:' + id;
    const at = now();
    if (size > MAX_LOG - (2 << 20) && expires < at) prune(at);
    const prior = receipts.get(id);
    if (prior) {
      if (prior.hash !== hash) return conflict();
      if (pending.has(id)) return pending.get(id);
      return prior.data ? useLog(() => unseal(key, phone, aad, prior.data)) : interrupted();
    }
    if (size > MAX_LOG - (2 << 20)) return error(507, '电脑保存的手机记录已满，请重新配对。', 'full');
    const entry = { at, hash };
    const start = prefix(id, entry);
    record('receipts', start + '\n');
    size += start.length + 1;
    expires = Math.min(expires, at + RECEIPT_TTL);
    receipts.set(id, entry);
    const result = Promise.resolve().then(async () => {
      if (signal.aborted) return access.revoked();
      const response = await run();
      if (signal.aborted) return access.revoked();
      const data = seal(key, phone, aad, response);
      const line = start + ' ' + data + '\n';
      if (size + line.length > MAX_LOG) return interrupted();
      record('receipts', line);
      size += line.length;
      entry.data = data;
      return response;
    });
    pending.set(id, result);
    try { return await result; } finally { pending.delete(id); }
  }
  return { fresh, once, has: id => receipts.has(id), get failed() { return failed; } };
}

function channel({ dir, now, handle, platform, features, seal, unseal, keyOf, queue, directReady, isApp = () => false }) {
  const clients = new Map();
  function client(phone) {
    if (!clients.has(phone)) {
      const key = keyOf(phone);
      if (!key || !/^rp_[\w-]{12}$/.test(phone)) throw Error('手机配对已失效');
      const log = journal({ dir, platform, key, phone, now, seal, unseal });
      clients.set(phone, { phoneId: phone, log, stop: new AbortController(), running: new Set(), views: new Map(), viewBytes: 0 });
    }
    return clients.get(phone);
  }
  function remove(phone) {
    clients.get(phone)?.stop.abort();
    clients.delete(phone);
  }
  function stop() {
    for (const c of clients.values()) c.stop.abort();
    clients.clear();
  }
  // 读请求不写盘。换路补发可能晚于下一批甚至一次重新握手，按手机和请求编号保留在途与最近的读取。
  // 每部手机最多保留一个最大应答的字节数，同时限制小项数。尚未完成的读取不能被重试挤走。
  function trimViews(c) {
    const before = now() - IDLE;
    for (const [id, item] of c.views) {
      if (item.at >= before && c.views.size <= MAX_VIEWS && c.viewBytes <= MAX) break;
      if (item.bytes == null) continue;
      c.viewBytes -= item.bytes;
      c.views.delete(id);
    }
  }
  function expire() {
    for (const c of clients.values()) {
      if (c.transfer?.at < now() - IDLE) c.transfer = null;
      trimViews(c);
    }
  }
  // 每次握手按当前窗口重新取清单。同一手机的这轮下载固定读这份内容，不受另一部手机刷新影响。
  const currentUI = c => c.ui ||= require('./loop-html.js').phoneUI(features);
  function hello(phone, msg, direct) {
    const c = client(phone);
    c.transfer = c.ui = null;
    c.android = !!direct;
    if (!msg.ui || typeof msg.ref !== 'string' || !ID.test(msg.ref)) return false;
    // 界面文件缺失也要应答，手机才能区分「本次校验失败」和「老版本电脑」。
    let manifest;
    try { manifest = currentUI(c).manifest; } catch { manifest = []; }
    // 浏览器配对的手机拿降过档的清单，界面不露批准、新建会话这些按钮（审计 C4-1）。
    queue(phone, { k: 'welcome', ref: msg.ref, tiers: isApp(phone) ? access.tiers : access.browserTiers, manifest, direct });
    return true;
  }
  function assets(c, req) {
    // 电脑重启后传输状态会丢失，仍可在本次进程的界面文件中按旧清单中的哈希查找。
    const ui = currentUI(c);
    if (!Array.isArray(req.hashes) || req.hashes.length > ui.manifest.length || new Set(req.hashes).size !== req.hashes.length ||
        !req.hashes.every(h => ui.file(h)) || Object.keys(req).some(k => !['kind', 'hashes', 'id'].includes(k))) return access.pcOnly();
    return [200, req.hashes.map(sha256 => ({ sha256, data: ui.file(sha256).toString('base64') }))];
  }

  function legacy(phone, ref, body) {
    const c = client(phone), signal = c.stop.signal;
    const run = () => handle('/flow/action', 'POST', null, () => body, 'relay', null, { signal, phoneId: c.phoneId, app: isApp(c.phoneId) });
    // 旧网页用 ref 对应按钮和回执，没有 ref 的早期客户端仍只做随机数防重放。
    return ref ? c.log.once({ id: digest('4c:' + ref), body }, run, signal) : run();
  }

  async function execute(c, req, timing, tier) {
    const signal = c.stop.signal;
    if (signal.aborted) return access.revoked();
    if (req.kind === 'files') return assets(c, req);
    const { method, path: p, query = '', body, headers = {} } = req;
    if (tier === 'pc' || Object.keys(req).some(k => !REQUEST_KEYS.has(k)) ||
        req.encoding !== undefined && (req.encoding !== 'base64' || typeof body !== 'string') ||
        typeof query !== 'string' || query.length > 8192 || !headers || typeof headers !== 'object' || Array.isArray(headers) ||
        Object.keys(headers).some(k => k !== 'range') || headers.range != null &&
        (typeof headers.range !== 'string' || !/^bytes=\d{0,16}-\d{0,16}$/.test(headers.range))) return access.pcOnly();
    const timer = p === '/flow/code/session' && method === 'POST' && body?.action === 'send' ? sendTimer(timing) : null;
    const run = async () => {
      try {
        timer?.step('通道校验');
        const raw = req.encoding === 'base64' ? Buffer.from(body, 'base64') : body;
        if (Buffer.isBuffer(raw) && raw.toString('base64') !== body) return error(400, '文件内容不完整。', 'integrity');
        const read = raw === undefined ? null : () => raw;
        // app：本机配对记录说这台是回环 App 配的（审计 C4-1），不看手机发来的任何字段。
        const r = await handle(p, method, new URLSearchParams(query), read, 'phone', null,
          { signal, headers, phoneId: c.phoneId, app: isApp(c.phoneId), step: timer?.step });
        if (signal.aborted) return access.revoked();
        if (!r) return error(404, '没有这个功能', 'missing');
        if (r[0] === 403) return access.pcOnly(r[1]?.error, r[1]?.usable,
          p === '/flow/code/session' && body?.action === 'create' && typeof (body.executor || 'claude') === 'string'
            ? (body.executor || 'claude').trim() : undefined);
        if (Buffer.isBuffer(r[1])) return [r[0], r[1].toString('base64'), r[2], 'base64'];
        return r;
      } catch { return signal.aborted ? access.revoked() : error(500, '电脑没能处理这次请求。', 'failed'); }
      finally { timer?.step('保存回执'); }
    };
    if (!timer) return tier === 'view' ? run() : c.log.once(req, run, signal);
    try { return await c.log.once(req, run, signal); } finally { timer.done(); }
  }
  async function answer(c, input, timing, direct) {
    const requests = JSON.parse(input);
    if (!Array.isArray(requests) || !requests.length || requests.length > 16 ||
        requests.some(x => !x || typeof x.id !== 'string' || !ID.test(x.id)) ||
        new Set(requests.map(x => x.id)).size !== requests.length) throw Error('请求编号不对');
    const remember = direct || c.android || directReady?.();
    trimViews(c);
    const replies = [];
    let length = 2;
    for (const req of requests) {
      const pack = r => JSON.stringify({ id: req.id, status: r[0], body: r[1], headers: r[2], encoding: r[3] });
      const tier = req.kind === 'files' ? 'files' : access.level(req.method, req.path, req.body?.action);
      // 正常手机单独发送写操作。即使收到混合批次，也不能沿用首项的名单执行之后的批准。
      if (replies.length && direct && !await direct.check(tier === 'act')) return;
      const view = tier === 'view' || tier === 'files';
      const prior = c.views.get(req.id);
      let item;
      if (prior) item = view && prior.hash === fingerprint(req) ? await prior.result : pack(conflict());
      else if (view && c.log.has(req.id)) item = pack(conflict());
      else if (view && remember) {
        const entry = { at: now(), hash: fingerprint(req), result: execute(c, req, timing, tier).then(pack) };
        c.views.set(req.id, entry);
        try {
          item = await entry.result;
          entry.bytes = Buffer.byteLength(item);
          c.viewBytes += entry.bytes;
          trimViews(c);
        } catch (e) { c.views.delete(req.id); throw e; }
      } else item = pack(await execute(c, req, timing, tier));
      if (c.stop.signal.aborted) return;
      const len = Buffer.byteLength(item);
      if (length + len <= MAX - 4096) { replies.push(item); length += len + 1; }
      else replies.push(pack(error(413, '内容太大，请分开查看。', 'too_large')));
    }
    return Buffer.from('[' + replies.join(',') + ']');
  }
  function sendWindow(phone, x, next, reply) {
    const { output, rid, hash } = x;
    const total = Math.ceil(output.length / PART);
    x.start = next;
    x.sent = Math.min(total, next + WINDOW);
    for (let i = next; i < x.sent; i++) {
      reply(phone, { k: 'response', rid, part: i, size: output.length, sha256: hash,
        data: output.subarray(i * PART, (i + 1) * PART).toString('base64') }, i === next);
    }
  }
  // 两条路线只换回话的出口。分片、执行名额、吊销信号、随机数和写入回执都按同一台手机管理。
  async function receive(phone, msg, receivedAt = performance.now(), direct) {
    const reply = direct?.reply || queue;
    const verifiedAt = performance.now();
    const c = client(phone), { rid, part, size, sha256, data } = msg;
    if (typeof rid !== 'string' || !ID.test(rid)) return;
    let x = c.transfer;
    const reset = () => reply(phone, { k: 'reset', rid });
    if (x?.at < now() - IDLE) c.transfer = x = null;
    if (msg.op === 'next') {
      const n = msg.next;
      if (!x?.output || x.rid !== rid || x.hash !== sha256 || !Number.isInteger(n) || n < x.start || n > x.sent) return reset();
      x.at = now();
      if (n * PART >= x.output.length) c.transfer = null;
      else sendWindow(phone, x, n, reply);
      return;
    }
    if (!Number.isSafeInteger(size) || size < 1 || size > MAX || !Number.isInteger(part) || part < 0 || part * PART >= size ||
        typeof data !== 'string' || data.length > PART * 4 / 3 || typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)) return reset();
    // 换 rid、重新握手或分片超时都不会释放还在执行的名额。满了也不能挤掉当前传输。
    if (c.running.has(rid) || part === 0 && c.running.size >= MAX_RUNNING) {
      // 直连等回话时断开，换路补来的同一片接着等原执行，完成后把结果交给新线路。
      if (x?.rid === rid && x.direct && x.sha256 === sha256) {
        await x.direct;
        if (c.stop.signal.aborted) return;
        if (c.transfer !== x || !x.output) return reset();
        sendWindow(phone, x, 0, reply);
        return;
      }
      return reply(phone, { k: 'working', rid });
    }
    if ((!x || x.rid !== rid) && part === 0) {
      x = c.transfer = { rid, size, sha256, next: 0, chunks: [], timing: { receivedAt, verifiedAt } };
    }
    if (!x || x.rid !== rid || x.size !== size || x.sha256 !== sha256) return reset();
    x.at = now();
    if (x.output) return sendWindow(phone, x, x.start, reply);
    const ack = () => reply(phone, { k: 'ack', rid, next: x.next });
    if (part !== x.next) return ack();
    const bytes = Buffer.from(data, 'base64');
    if (bytes.length !== Math.min(PART, size - part * PART) || bytes.toString('base64') !== data) return reset();
    x.chunks.push(bytes);
    if (++x.next * PART < size) return ack();
    if (part > 0) x.timing.assembledAt = verifiedAt;
    const input = Buffer.concat(x.chunks);
    x.chunks = null;
    if (digest(input) !== sha256) { c.transfer = null; return reset(); }
    c.running.add(rid);
    try {
      const result = answer(c, input, x.timing, direct);
      if (direct) x.direct = result;
      const output = await result;
      if (c.stop.signal.aborted || c.transfer !== x) return;
      if (!output) { c.transfer = null; return reset(); }
      x.output = output;
      x.hash = digest(output);
      x.at = now();
      sendWindow(phone, x, 0, reply);
    } catch (e) {
      if (c.stop.signal.aborted) return;
      if (c.log.failed) throw e;
      if (c.transfer !== x) return;
      c.transfer = null;
      reply(phone, { k: 'failed', rid, message: '电脑没能保存或核对这次请求，请先刷新查看结果。' });
    } finally { c.running.delete(rid); }
  }
  return { hello, receive, legacy, remove, forget: phone => forget(dir, phone), stop, expire,
    fresh: (phone, n, ttl) => client(phone).log.fresh(n, ttl) };
}
module.exports = { channel, PART, MAX, WINDOW };
