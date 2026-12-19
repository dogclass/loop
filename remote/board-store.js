'use strict';
const platform = require('./platform/index.js');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { ymd } = require('./time.js');
const { readJson } = require('./jsonfile.js');

const digest = data => crypto.createHash('sha256').update(JSON.stringify(data)).digest('hex');
const day = t => ymd(t - 4 * 3600e3);
const missing = e => e.code === 'ENOENT';

// reduce(state, event) 返回新状态。先算出新状态，再 fsync，成功后才发布内存版本。
const writers = new Map();
module.exports = function open(options) {
  const dir = path.resolve(options.dir);
  if (!writers.has(dir)) writers.set(dir, make({ ...options, dir }));
  return writers.get(dir);
};
function make({ dir, initial, reduce, valid = () => true, now = Date.now, maxBytes = 50 << 20, retainDays = 90 }) {
  const file = path.join(dir, 'events.jsonl'), snapshot = path.join(dir, 'snapshot.json');
  let closed = false, state = initial(), seq = 0, bytes = 0, lastDay, firstDay, rollback, queue = Promise.resolve();
  let rotateAt = maxBytes;
  const repairs = new Map();
  function run(fn) {
    const result = queue.then(() => {
      if (closed) throw Error('事件存储已关闭');
      return fn();
    });
    queue = result.catch(() => {}); // 调用者收到原错误，队尾仍可接下一笔
    return result;
  }
  function checkpoint(asOf = day(now())) {
    const data = { seq, state, day: asOf };
    return { ...data, checksum: digest(data) };
  }
  function intact(s) {
    return s && Number.isSafeInteger(s.seq) && s.seq > 0 && valid(s.state) &&
      typeof s.day === 'string' && s.checksum === digest({ seq: s.seq, state: s.state, day: s.day });
  }
  function apply(e) {
    if (!Number.isSafeInteger(e.seq) || e.seq < 1 || e.v !== 1 || !Number.isFinite(e.t) ||
        typeof e.type !== 'string' || typeof e.by !== 'string') throw Error('事件格式有误');
    if (e.type === 'system' && e.damage) repairs.delete(e.damage);
    if (e.seq <= seq) return;
    if (e.type === 'snapshot') {
      if (!intact(e.data) || e.data.seq !== e.seq - 1) throw Error('归档快照损坏');
      state = e.data.state;
      firstDay ??= e.data.day;
    } else if (e.type !== 'system') state = reduce(state, e);
    seq = e.seq;
    firstDay ??= day(e.t);
  }
  function read(name) {
    try { return fs.readFileSync(path.join(dir, name)); }
    catch (e) { if (missing(e)) return Buffer.alloc(0); throw e; }
  }
  function replay(buf, name) {
    let offset = 0;
    while (offset < buf.length) {
      const end = buf.indexOf(10, offset);
      const damage = name + '@' + offset;
      if (end < 0) {
        if (name === 'events.jsonl') fs.truncateSync(file, offset);
        repairs.set(damage, '末行不完整，忽略 ' + (buf.length - offset) + ' 字节');
        break;
      }
      try { apply(JSON.parse(buf.toString('utf8', offset, end))); }
      catch { repairs.set(damage, '事件损坏，跳过 ' + (end - offset) + ' 字节'); }
      offset = end + 1;
    }
    return offset;
  }
  function syncDir() {
    if (process.platform === 'win32') return;
    const fd = fs.openSync(dir, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  }
  function writeLine(fd, line) {
    fs.appendFileSync(fd, line);
    fs.fsyncSync(fd);
  }
  function pruneArchives() {
    if (!(retainDays > 0) || !fs.existsSync(dir)) return 0;
    const cutoff = ymd(now() - retainDays * 86400e3);
    let removed = 0;
    for (const f of fs.readdirSync(dir)) {
      const m = /^events-(\d{4}-\d\d-\d\d)(?:-\d+)?\.jsonl$/.exec(f);
      if (!m || m[1] >= cutoff) continue;
      try { fs.rmSync(path.join(dir, f), { force: true }); removed++; } catch { /* 清理旧归档失败不影响主流程 */ }
    }
    return removed;
  }
  // 先准备可独立重放的新日志。用硬链接留住旧日志，然后一次 rename 切换活动文件。
  function rotate() {
    const t = now(), data = checkpoint(lastDay ?? firstDay);
    const line = JSON.stringify({ v: 1, seq: seq + 1, t, type: 'snapshot', by: 'system', data }) + '\n';
    const base = path.join(dir, 'events-' + ymd(t));
    const tmp = path.join(dir, '.rotate-' + crypto.randomUUID());
    const fd = platform.privateAppendFd(tmp, true);
    try {
      try { writeLine(fd, line); } finally { fs.closeSync(fd); }
      let archive = base + '.jsonl';
      if (fs.existsSync(archive)) archive = base + '-' + String(seq).padStart(16, '0') + '.jsonl';
      try { fs.linkSync(file, archive); }
      catch (e) {
        if (e.code !== 'EEXIST' || fs.statSync(archive).ino !== fs.statSync(file).ino) throw e;
      }
      platform.rename(tmp, file);
      seq++;
      bytes = Buffer.byteLength(line);
      rotateAt = bytes >= maxBytes ? bytes + maxBytes : maxBytes;
      syncDir();
      pruneArchives();
    } finally { fs.rmSync(tmp, { force: true }); }
  }
  function append(fields) {
    if (!fields || typeof fields.type !== 'string' || fields.type === 'snapshot' || typeof fields.by !== 'string') throw Error('事件格式有误');
    // 复制成 JSON 值，调用者之后改传入对象也不会改到内存中的历史。
    const e = JSON.parse(JSON.stringify({ ...fields, v: 1, seq: seq + 1, t: now() }));
    if (rollback !== undefined) { fs.truncateSync(file, rollback); rollback = undefined; }
    if (!bytes) platform.privateDir(dir);
    if (bytes >= rotateAt) { rotate(); e.seq = seq + 1; }
    const next = e.type === 'system' ? state : reduce(state, e);
    const line = JSON.stringify(e) + '\n', fd = platform.privateAppendFd(file);
    let failed;
    try {
      if (!bytes) syncDir();
      writeLine(fd, line);
    } catch (err) { failed = err; } finally { fs.closeSync(fd); }
    if (failed) {
      // Windows 的追加句柄只有追加权限，不能截断：关掉后按路径截。截也失败就留给下一笔追加前再截。
      rollback = bytes;
      fs.truncateSync(file, bytes);
      rollback = undefined;
      throw failed;
    }
    seq = e.seq; state = next; bytes += Buffer.byteLength(line); firstDay ??= day(e.t);
    if (bytes >= rotateAt) {
      // 这笔事件已经落盘。轮转失败也要向调用方确认这笔成功，下一笔先重试轮转。
      try { rotate(); } catch { /* 活动日志仍可重放 */ }
    }
    return e;
  }
  const saved = readJson(snapshot, null), active = read('events.jsonl');
  if (intact(saved)) {
    state = saved.state; seq = saved.seq; lastDay = saved.day;
  }
  // 正常轮转只读活动文件。首行快照也损坏时，必须从归档补齐磁盘快照之后的增量。
  const nl = active.indexOf(10);
  let head;
  try { if (nl >= 0) head = JSON.parse(active.toString('utf8', 0, nl)); } catch { /* 从归档重建 */ }
  const independent = head?.type === 'snapshot' && head.v === 1 && Number.isFinite(head.t) &&
    typeof head.by === 'string' && intact(head.data) && head.seq === head.data.seq + 1;
  if (!independent && fs.existsSync(dir)) {
    const files = fs.readdirSync(dir).filter(f => /^events-\d{4}-\d\d-\d\d(?:-\d+)?\.jsonl$/.test(f));
    for (const f of files.sort((a, b) => a.slice(0, 17).localeCompare(b.slice(0, 17)) || a.length - b.length || a.localeCompare(b))) replay(read(f), f);
  }
  if (independent && nl + 1 >= maxBytes) rotateAt = nl + 1 + maxBytes;
  bytes = replay(active, 'events.jsonl');
  for (const [damage, reason] of repairs) append({ type: 'system', by: 'system', damage, reason });
  if (independent || intact(saved)) pruneArchives();
  function save() {
    if (!seq) return false;
    const s = checkpoint();
    // 快照一天一次，走平台私有写入（Windows 上按文件设本人专用 ACL）；高频状态文件仍用 jsonfile。
    try { platform.privateWrite(snapshot, JSON.stringify(s), { state: true }); }
    catch { throw Error('看板快照写入失败'); }
    lastDay = s.day;
    pruneArchives();
    return true;
  }
  // transaction 在同一队列中完成读版本、算编号、追加事件；同目录的所有调用者共享它。
  return { state: () => state, append: e => run(() => append(e)), transaction: fn => run(() => fn(append)),
    close: () => run(() => { writers.delete(dir); closed = true; }), snapshot: () => run(save),
    prune: () => run(() => pruneArchives()),
    daily: () => run(() => Boolean(seq && day(now()) > (lastDay ?? firstDay) && save())) };
}
