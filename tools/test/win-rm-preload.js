'use strict';
// 只在 Windows 跑测试时由 tools/run-tests.js 经 NODE_OPTIONS 预加载（文件名不以 .test.js 结尾，不会被当成测试）。
// 测试收尾 fs.rmSync(临时目录, { recursive }) 时，被测的 flow 实例可能还在异步落盘，Windows 上删目录撞上
// ENOTEMPTY / EBUSY / EPERM（CI windows 实例：33 个文件 52 处同一写法）。Linux 删得掉，这里只改 Windows 的收尾：
// 多等几次重试，仍删不掉就把残留留在系统临时目录，不算测试失败。只放过系统临时目录下的路径，别的照常抛。
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = [os.tmpdir(), (() => { try { return fs.realpathSync.native(os.tmpdir()); } catch { return os.tmpdir(); } })()]
  .map((p) => path.resolve(p).toLowerCase() + path.sep);
// 第 7 批的节点测试在 Windows 上把临时目录建在用户目录下（系统临时目录是 8.3 短名、Claude 进程里还有重定向保护），也算测试临时目录
const HOME_TMP = path.join(path.resolve(os.homedir()).toLowerCase(), 'board7-');
const inTmp = (p) => { const a = path.resolve(String(p)).toLowerCase(); return TMP.some((t) => a.startsWith(t)) || a.startsWith(HOME_TMP); };
const BUSY = new Set(['ENOTEMPTY', 'EBUSY', 'EPERM']);
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

const original = fs.rmSync;
fs.rmSync = function rmSync(p, opts) {
  try { return original.call(this, p, opts); }
  catch (e) {
    if (!(opts && opts.recursive) || !BUSY.has(e.code) || !inTmp(p)) throw e;
    for (let i = 0; i < 20; i++) {
      sleep(100);
      try { return original.call(this, p, opts); } catch (x) { if (!BUSY.has(x.code)) throw x; }
    }
    process.emitWarning(`测试临时目录没删干净，留给系统清理：${p}（${e.code}）`);
  }
};
