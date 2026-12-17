'use strict';
// node --test 的附加报告器：按文件累加顶层测试用时，结束时写一行 JSON { 绝对路径: 毫秒 }。
// run-files.js 用它记下每个文件上次跑了多久，下次把慢的排在前面先开跑。
module.exports = async function* timeReporter(source) {
  const ms = {};
  for await (const ev of source) {
    if ((ev.type !== 'test:pass' && ev.type !== 'test:fail') || ev.data.nesting !== 0 || !ev.data.file) continue;
    const d = Number(ev.data.details && ev.data.details.duration_ms);
    if (Number.isFinite(d) && d >= 0) ms[ev.data.file] = (ms[ev.data.file] || 0) + d;
  }
  yield JSON.stringify(ms) + '\n';
};
