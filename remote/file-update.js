'use strict';
const fs = require('fs');
const { randomUUID } = require('crypto');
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
  const s = fs.statSync(file, { throwIfNoEntry: false });
  return s && [s.ino, s.mtimeMs, s.size].join('/');
}
// 在同目录准备私有临时文件，发布前再核对锁或原文件版本。
function replaceJson(file, doc, current) {
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    platform.privateWrite(tmp, JSON.stringify(doc, null, 2));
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
function editJson(file, read, edit) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const version = stamp(file);
    let doc;
    try { doc = read(); edit(doc); }
    catch (e) {
      if (version !== stamp(file)) continue;
      throw e;
    }
    if (replaceJson(file, doc, () => version === stamp(file))) return doc;
  }
  throw changed();
}
module.exports = { withLock, editJson, replaceJson };
