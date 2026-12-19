'use strict';
const fs = require('fs');
const { createHash, randomUUID } = require('crypto');
const platform = require('./platform/index.js');

const pause = new Int32Array(new SharedArrayBuffer(4));
const changed = () => Error('配置正在被别的程序改，请稍后再试');
function withLock(file, action, deadline = performance.now() + 2000) {
  const lock = file + '.lock';
  let fd;
  for (;;) {
    try { fd = fs.openSync(lock, 'wx', 0o600); break; }
    catch (e) { if (e.code !== 'EEXIST') throw e; }
    if (performance.now() >= deadline) throw changed();
    const stat = fs.statSync(lock, { throwIfNoEntry: false });
    if (!stat) continue;
    if (Date.now() - stat.mtimeMs >= 10000) {
      // 同一把过期锁只让一个竞争者回收，避免另一个竞争者删掉刚建立的新锁。
      withLock(lock + '.reclaim', () => {
        const current = fs.statSync(lock, { throwIfNoEntry: false });
        if (current?.ino === stat.ino && current.mtimeMs === stat.mtimeMs) fs.rmSync(lock, { force: true });
      }, deadline);
    } else Atomics.wait(pause, 0, 0, Math.min(50, Math.max(0, deadline - performance.now())));
  }
  const mine = fs.fstatSync(fd);
  function ownsLock() {
    const current = fs.statSync(lock, { throwIfNoEntry: false });
    return current && current.ino === mine.ino && current.birthtimeMs === mine.birthtimeMs;
  }
  try { return action(ownsLock); }
  finally { fs.closeSync(fd); if (ownsLock()) fs.rmSync(lock, { force: true }); }
}

function stamp(file) {
  let fd;
  try { fd = platform.openNoFollow(file, fs.constants.O_RDONLY); }
  catch (e) { if (e.code === 'ENOENT') return; throw e; }
  try {
    const s = fs.fstatSync(fd, { bigint: true });
    if (!s.isFile()) throw Error('配置不是普通文件');
    // 同一个时钟刻度内原地改写相同长度的内容，连 mtimeNs 和 ctimeNs 都可能相等。
    const hash = createHash('sha256').update(fs.readFileSync(fd)).digest('hex');
    return { dev: s.dev, ino: s.ino, mtimeNs: s.mtimeNs, ctimeNs: s.ctimeNs, size: s.size, hash };
  } finally { fs.closeSync(fd); }
}
function sameVersion(a, b, renamed = false) {
  if (!a || !b) return a === b;
  // 同目录改名会更新 ctime，文件身份、内容修改时间和长度应保持不变。
  return a.dev === b.dev && a.ino === b.ino && a.mtimeNs === b.mtimeNs && a.size === b.size && a.hash === b.hash &&
    (renamed || a.ctimeNs === b.ctimeNs);
}
// 在同目录准备私有临时文件，发布前再核对锁或原文件版本。
function replace(file, prepare, current) {
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    prepare(tmp);
    let replaced = false;
    platform.rename(tmp, file, (src, dest) => {
      if (current()) {
        fs.renameSync(src, dest);
        replaced = true;
      }
    });
    return replaced;
  } finally { fs.rmSync(tmp, { force: true }); }
}
function replaceJson(file, doc, current) {
  return replace(file, tmp => platform.privateWrite(tmp, JSON.stringify(doc, null, 2)), current);
}
function configTarget(file) {
  // 反重力非默认账号可链接到共享文件，必须按目标加锁。悬空链接不能当作文件缺失。
  return fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink() ? fs.realpathSync(file) : file;
}
// 桥接和插件页共用写锁。外部程序不遵守锁，发布前每次改名都核版本。
// 仅在首次发布之前允许重算，写后核对失败时也不能把备份覆盖到后来的编辑上。
function editConfig(file, action) {
  const target = configTarget(file);
  return withLock(target + '.vpsc', ownsLock => {
    for (let attempt = 0; attempt < 2; attempt++) {
      let version = stamp(target), published = false;
      const creating = version === undefined;
      const current = () => ownsLock() && configTarget(file) === target && sameVersion(version, stamp(target));
      const publish = prepare => {
        if (!current()) throw changed();
        let staged;
        if (prepare === null) {
          if (!creating || !published) throw changed();
          fs.unlinkSync(target); // 首次创建失败，只撤销自己写的那一版
        } else if (!replace(target, tmp => {
          prepare(tmp);
          staged = stamp(tmp);
        }, current)) throw changed();
        published = true;
        version = stamp(target);
        // 改名后可能已被另一写方替换。此时既不重算，也不能恢复旧备份。
        if (!sameVersion(staged, version, true)) throw changed();
      };
      try { return action(publish); }
      catch (e) {
        if (!published && ownsLock() && configTarget(file) === target && !sameVersion(version, stamp(target))) continue;
        throw e;
      }
    }
    throw changed();
  });
}
function editJson(file, read, edit) {
  return editConfig(file, publish => {
    const doc = read();
    edit(doc);
    publish(tmp => platform.privateWrite(tmp, JSON.stringify(doc, null, 2)));
    return doc;
  });
}

// 两端对同一类 MCP 配置使用相同的读写规则。文件被截断时不能按新配置覆盖。
function mcpConfig(file) {
  function read() {
    const target = configTarget(file);
    const st = fs.lstatSync(target, { throwIfNoEntry: false });
    if (!st) return {};
    if (!st.isFile()) throw Error('MCP 配置不是普通文件');
    let doc;
    try {
      const raw = fs.readFileSync(target, 'utf8');
      // 反重力首次运行会先建 0 字节的配置；空文件里没有可丢的内容，按空对象处理，半截 JSON 仍拒绝。
      if (!raw.trim()) return {};
      doc = JSON.parse(raw);
    } catch { throw Error('读 MCP 配置失败，请检查权限和 JSON 格式'); }
    const object = v => v && typeof v === 'object' && !Array.isArray(v);
    if (!object(doc) || doc.mcpServers !== undefined && !object(doc.mcpServers)) throw Error('MCP 配置格式不对，未改动');
    return doc;
  }
  return { read, edit: fn => editJson(file, read, fn) };
}
module.exports = { withLock, editConfig, editJson, replaceJson, mcpConfig };
