'use strict';
// 跑一组测试文件（npm test 的 tools/run-tests.js 和部署本机检查 tools/deploy.js 共用）。
// Windows 上一次起太多测试子进程（每个又起真服务、写临时文件，杀毒逐个扫描）会把起服务、等就绪类的测试拖到超时：
//   ① Windows 限并发：一半逻辑核、至少 2（Node 默认是核数 - 1）；
//   ② 只因超时 / 被连带取消没过的文件，单独串行复跑一次，过了就算过，并在汇总里写明复跑了哪些。
//   ③ 最慢的先跑：记下每个文件上次的用时（.state/test-times.json），慢的排前面，免得 20 分钟的文件最后才开跑、拖长总时间；
//      没记过的文件排最前（可能是新的慢文件）。
// 真断言失败、文件本身报错、对不上文件的失败一律照常算失败，不复跑。Linux 行为不变（不限并发、不复跑、不调顺序）。
// 另：设了 VPSC_TEST_TMP 时，测试子进程的临时目录（TMP / TEMP / TMPDIR）指到那里，方便给杀毒软件单独排除；不设照旧。
const os = require('os');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { spawnSync } = require('child_process');

// 超时，以及同一文件里超时之后被连带取消的
const SOFT = new Set(['testTimeoutFailure', 'cancelledByParent']);

// VPSC_TEST_CONCURRENCY=<正整数> 可手动指定 Windows 并发（想试多开几个时用），不设按一半逻辑核
function concurrencyArgs(platform = process.platform, cores = (os.availableParallelism ? os.availableParallelism() : os.cpus().length),
  major = Number(process.versions.node.split('.')[0]), env = process.env) {
  if (platform !== 'win32' || !(major >= 20)) return [];
  const want = Number(env.VPSC_TEST_CONCURRENCY);
  const n = Number.isInteger(want) && want >= 1 && want <= 64 ? want : Math.max(2, Math.floor(cores / 2));
  return ['--test-concurrency=' + n];
}

function sameFile(a, b, platform) {
  return platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

// 从 TAP 输出里列出没过的测试：[{ file, type }]。file 按 location 归到传入的文件之一，归不上为 null。
// 父测试因子测试失败而失败（subtestsFailed）不单列，看它的子测试。
function failures(out, files, cwd, platform = process.platform) {
  const P = platform === 'win32' ? path.win32 : path.posix; // 按被测平台的路径规则解析（Linux 上模拟 Windows 也要对）
  const abs = files.map((f) => P.resolve(cwd, f));
  const lines = String(out).split(/\r?\n/), res = [];
  for (let i = 0; i < lines.length; i++) {
    const head = /^(\s*)not ok \d+/.exec(lines[i]);
    if (!head) continue;
    let type = '', loc = '';
    for (let k = i + 1; k < lines.length; k++) {
      const l = lines[k], ind = /^\s*/.exec(l)[0].length;
      if (ind <= head[1].length && /^\s*(not ok|ok) \d+/.test(l)) break;
      if (ind <= head[1].length + 2 && /^\s*\.\.\.\s*$/.test(l)) break;
      if (ind !== head[1].length + 2) continue;
      const t = /^\s*failureType: '([^']+)'/.exec(l); if (t && !type) type = t[1];
      const m = /^\s*location: '(.+)'\s*$/.exec(l); if (m && !loc) loc = m[1];
    }
    if (type === 'subtestsFailed') continue;
    const where = loc.replace(/\\\\/g, '\\').replace(/:\d+:\d+$/, '');
    const hit = where ? abs.findIndex((f) => sameFile(f, P.resolve(cwd, where), platform)) : -1;
    res.push({ file: hit >= 0 ? files[hit] : null, type: type || 'unknown' });
  }
  return res;
}

// 失败里能复跑的文件；有任何一条不能复跑就返回 null
function softFiles(list, platform = process.platform) {
  if (platform !== 'win32' || !list.length) return null;
  if (list.some((f) => !f.file || !SOFT.has(f.type))) return null;
  return [...new Set(list.map((f) => f.file))];
}

function summary(out) {
  return (String(out).match(/^# (pass|fail|cancelled) \d+$/gm) || []).filter((s) => !/ 0$/.test(s) || /pass/.test(s)).join('，');
}

// 上次用时：{ 相对路径（/ 分隔）: 毫秒 }；读不出就当没有
const timesFile = (cwd) => path.join(cwd, '.state', 'test-times.json');
const relKey = (cwd, f, P) => P.relative(cwd, P.resolve(cwd, f)).split(P.sep).join('/');
function loadTimes(file) {
  try { const t = JSON.parse(fs.readFileSync(file, 'utf8')); return t && typeof t === 'object' && !Array.isArray(t) ? t : {}; }
  catch { return {}; }
}
// 慢的在前；没记过的放最前、保持原顺序；用时相同保持原顺序
function orderBySlowest(files, times, cwd, platform = process.platform) {
  const P = platform === 'win32' ? path.win32 : path.posix;
  const ms = (f) => { const v = times[relKey(cwd, f, P)]; return Number.isFinite(v) ? v : Infinity; };
  return files.map((f, i) => ({ f, i, t: ms(f) })).sort((a, b) => (b.t - a.t) || (a.i - b.i)).map((x) => x.f);
}
// 报告器写出的 { 绝对路径: 毫秒 } 合进旧表，只更新这次跑到的文件
function mergeTimes(times, reported, files, cwd, platform = process.platform) {
  const P = platform === 'win32' ? path.win32 : path.posix;
  const next = { ...times };
  for (const f of files) {
    const abs = P.resolve(cwd, f);
    const hit = Object.keys(reported).find((k) => sameFile(P.resolve(cwd, k), abs, platform));
    if (hit && Number.isFinite(reported[hit])) next[relKey(cwd, f, P)] = Math.round(reported[hit]);
  }
  return next;
}
function testEnv(env) {
  const dir = env.VPSC_TEST_TMP;
  if (!dir) return env;
  try { fs.mkdirSync(dir, { recursive: true }); } catch { return env; }
  return { ...env, TMP: dir, TEMP: dir, TMPDIR: dir };
}

// 同步跑：返回 { status, out, sum, retried }。status 0 = 全过（含复跑后过）。
// timesAt：用时记录文件，默认 <cwd>/.state/test-times.json；传 null 不调顺序也不记。
function run(files, { cwd = process.cwd(), env = process.env, extra = [], platform = process.platform, spawn = spawnSync,
  major = Number(process.versions.node.split('.')[0]), timesAt = timesFile(cwd) } = {}) {
  const childEnv = testEnv(env);
  const go = (args) => spawn(process.execPath, ['--test', ...args], { cwd, env: childEnv, encoding: 'utf8', maxBuffer: 512 << 20, windowsHide: true });
  // 只在 Windows + Node 20 起调顺序、记用时（报告器靠 test:pass 事件里的 file）
  const timed = !!timesAt && platform === 'win32' && major >= 20;
  const times = timed ? loadTimes(timesAt) : {};
  const ordered = timed ? orderBySlowest(files, times, cwd, platform) : files;
  const report = timed && path.join(os.tmpdir(), 'vpsc-test-times-' + process.pid + '-' + Date.now() + '.json');
  const reporters = timed ? ['--test-reporter=tap', '--test-reporter-destination=stdout',
    '--test-reporter=' + pathToFileURL(path.join(__dirname, 'time-reporter.js')).href, '--test-reporter-destination=' + report] : [];
  const first = go([...concurrencyArgs(platform, undefined, major, env), ...reporters, ...extra, ...ordered]);
  if (timed) {
    try {
      const reported = JSON.parse(fs.readFileSync(report, 'utf8'));
      fs.mkdirSync(path.dirname(timesAt), { recursive: true });
      fs.writeFileSync(timesAt, JSON.stringify(mergeTimes(times, reported, files, cwd, platform), null, 1));
    } catch { /* 没记下用时不影响结果，下次照旧顺序 */ }
    try { fs.rmSync(report, { force: true }); } catch { /* 临时文件 */ }
  }
  const out = (first.stdout || '') + (first.stderr || '');
  const sum = summary(out);
  if (first.status === 0) return { status: 0, out, sum, retried: [] };
  const soft = softFiles(failures(out, files, cwd, platform), platform);
  if (!soft) return { status: first.status === null ? 1 : first.status, out, sum, retried: [] };
  let all = out;
  for (const f of soft) {
    const r = go(['--test-concurrency=1', ...extra, f]);
    all += `\n# ===== 并行时超时，单独复跑：${f}\n` + (r.stdout || '') + (r.stderr || '');
    if (r.status !== 0) return { status: r.status === null ? 1 : r.status, out: all, sum: sum + `；单独复跑 ${f} 仍没过`, retried: soft };
  }
  return { status: 0, out: all, sum: sum + `；${soft.length} 个文件并行时超时，单独复跑通过（${soft.join('、')}）`, retried: soft };
}

module.exports = { run, failures, softFiles, concurrencyArgs, summary, orderBySlowest, mergeTimes, testEnv, SOFT };
