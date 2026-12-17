'use strict';
// Node 18 的 AbortSignal.timeout 偶发让进程在退出时主线程 100% 空转、永远退不出（12-07 VPS Node 18.19.1 实测：
// opencode-auth.test.js 第 1 条 80 次挂 8 次，换成下面的写法 80 次 0 挂；VPS 全量测试因此卡满 30 分钟被杀）。
// Node 20 以下换成 AbortController + unref 定时器：同样不维持事件循环，abort 原因同样是 TimeoutError。
const major = Number(process.versions.node.split('.')[0]);
if (major < 20 && typeof AbortSignal?.timeout === 'function' && !AbortSignal.timeout.vpscPatched) {
  const timeout = (ms) => {
    const c = new AbortController();
    const t = setTimeout(() => c.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')), ms);
    t.unref?.();
    return c.signal;
  };
  timeout.vpscPatched = true;
  AbortSignal.timeout = timeout;
}
