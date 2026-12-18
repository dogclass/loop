'use strict';
// 墙钟性能上限（「N 毫秒内完成」这类断言）只在 VPS（Linux）全量里卡。
// Windows 本机：仓库和测试临时目录在 USB 机械盘上，部署前又是几十个测试文件并行，
// 同一条测试单独跑能过、并行时超限，反复误报拦部署（12-17 定：这类全部交给 VPS）。
// 只放过「多快」，不放过「对不对」：测试照跑，同一测试里的正确性断言照常在本机卡。
// 本机确实想量一下：设 VPSC_PERF_LOCAL=1。
const assert = require('node:assert');
const local = process.platform === 'win32' && !process.env.VPSC_PERF_LOCAL;
module.exports = {
  // perfLimit.below(耗时或比值, 上限, '说明')：Linux 上等同 assert.ok(value < limit, message)
  below(value, limit, message) {
    if (local) return;
    assert.ok(value < limit, message);
  },
};
