'use strict';
// 跑全部单元测试：自己列出 remote/test、tools/test、cloud/test 下的 *.test.js 再交给 node --test。
// 不能在 package.json 里写通配符：Windows 的命令行不展开 *.test.js，Node 18 的 --test 也不认通配符（CI windows + 18 一条都没跑）。
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

// Node 默认用可用核数减一。两核 VPS 会把几百个测试文件串行跑，连等子进程时也空着另一个核。
// 只调整全量 npm test，手动并发、部署自检和 Windows 的独立策略保持原样。
function npmTestArgs(extra, platform = process.platform, cores = os.availableParallelism?.(), version = process.versions.node) {
  if (platform !== 'linux' || cores !== 2 || extra.some(s => /^--test-concurrency(?:=|$)/.test(s))) return extra;
  const [major, minor] = version.split('.').map(Number);
  const supported = major >= 21 || (major === 20 && minor >= 10) || (major === 18 && minor >= 19);
  return supported ? ['--test-concurrency=2', ...extra] : extra;
}
module.exports = { npmTestArgs };
if (require.main !== module) return;

const ROOT = path.resolve(__dirname, '..');
const files = ['remote/test', 'tools/test', 'cloud/test'].flatMap((d) => {
  try { return fs.readdirSync(path.join(ROOT, d)).filter((f) => f.endsWith('.test.js')).sort().map((f) => path.join(d, f)); }
  catch { return []; }
});
if (!files.length) { console.error('没找到测试文件'); process.exit(1); }
// Windows：测试收尾删临时目录撞上还在落盘的文件时重试 / 放过（见 tools/test/win-rm-preload.js）。
// 用 NODE_OPTIONS 是因为 node --test 每个文件起一个子进程，--require 不一定传下去，环境变量一定传。
const env = { ...process.env };
// Node 18：AbortSignal.timeout 偶发让测试进程跑完后退不出（见 remote/abort-timeout.js），每个测试子进程先装上规避。
if (Number(process.versions.node.split('.')[0]) < 20) {
  const pre = '--require=' + JSON.stringify(path.join(ROOT, 'remote', 'abort-timeout.js'));
  env.NODE_OPTIONS = [env.NODE_OPTIONS, pre].filter(Boolean).join(' ');
}
if (process.platform === 'win32') {
  const pre = '--require=' + JSON.stringify(path.join(__dirname, 'test', 'win-rm-preload.js'));
  env.NODE_OPTIONS = [env.NODE_OPTIONS, pre].filter(Boolean).join(' ');
}
// Windows：限并发、只超时的文件单独复跑一次（见 tools/test/run-files.js）。要收集输出判断，跑完一次性打印
if (process.platform === 'win32') {
  const w = require('./test/run-files.js').run(files, { cwd: ROOT, env, extra: process.argv.slice(2) });
  process.stdout.write(w.out);
  if (w.retried.length) console.log('# ' + w.sum);
  process.exit(w.status);
}
const r = spawnSync(process.execPath, ['--test', ...npmTestArgs(process.argv.slice(2)), ...files], { cwd: ROOT, stdio: 'inherit', env });
process.exit(r.status === null ? 1 : r.status);
