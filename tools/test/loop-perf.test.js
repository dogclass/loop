'use strict';
// 第 10 批 ④ T9：回环前端热路径的性能回归（验收 docs/acceptance/release-pack-10.md ④）。
// vm 里跑 loop-ux.js 的纯函数，不起浏览器，VPS 上照样跑。只抓数量级的退步：
// - 不许变成平方级：N 和 8N 各量 3 次取最快，耗时比 < 24（线性 ≈ 8，n log n ≈ 10，平方 = 64）；
// - 大规模有上限：2000 条消息 / 4000 个文件 / 200 KB 回复，单次 < 400 ms；
// - 同一输入跑两次结果一样（重画靠「内容没变不写 DOM」，结果里不能混进时间、随机数）。
const test = require('node:test');
const assert = require('node:assert/strict');
const perfLimit = require('./perf-limit.js'); // 墙钟性能上限只在 VPS 全量里卡
const fs = require('node:fs');
const vm = require('node:vm');

const ctx = vm.createContext({ URL });
vm.runInContext(fs.readFileSync(require.resolve('../../local/public/loop/loop-ux.js'), 'utf8'), ctx);
const U = vm.runInContext('LPUX', ctx);

// 固定种子的伪随机（输入可复现）
function rng(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; }; }
const WORDS = ['改', 'remote/flow.js', 'local/public/loop/loop-task.js:240', '测试', 'README.md', 'fix', 'the', '跳点器', 'Ctrl+F', '`npm test`', 'docs/x.md'];
const sentence = (r, n) => Array.from({ length: n }, () => WORDS[Math.floor(r() * WORDS.length)]).join(' ');

// —— 各函数在规模 n 下的输入
const msgsOf = (n) => {
  const r = rng(n), msgs = [], turns = [];
  let t = 1_700_000_000_000;
  for (let i = 1; i <= n; i++) {
    t += 1000 + Math.floor(r() * 5000);
    const turn = Math.ceil(i / 4);
    if (i % 4 === 1) { msgs.push({ n: i, role: 'user', t, text: sentence(r, 12) }); turns.push({ n: turn, userMsgN: i }); }
    else msgs.push({ n: i, role: i % 4 === 2 ? 'qa' : 'assistant', t, turnN: turn, text: sentence(r, 30) });
  }
  return { msgs, turns };
};
const filesOf = (n) => {
  const r = rng(n + 7), dirs = ['local/public/loop', 'remote', 'remote/test', 'docs/acceptance', 'tools', 'tools/test', 'product/launcher/src', 'a/b/c/d'];
  return Array.from({ length: n }, (_, i) => ({ path: `${dirs[Math.floor(r() * dirs.length)]}/sub${i % 37}/f${i}.js`, st: 'M', add: i % 13, del: i % 5 }));
};
// 回复 HTML：段落 + 行内代码 + 代码块 + 链接，约 kb KB
const htmlOf = (kb) => {
  const r = rng(kb), parts = [];
  let len = 0;
  while (len < kb * 1024) {
    const k = r();
    const p = k < 0.6 ? `<p>${sentence(r, 20)} <code>remote/flow.js:${Math.floor(r() * 900)}</code></p>` : k < 0.8 ? `<pre><code>${sentence(r, 15)}</code></pre>` : `<p><a href="#">${sentence(r, 4)}</a> ${sentence(r, 8)}</p>`;
    parts.push(p); len += p.length;
  }
  return parts.join('\n');
};
const segsOf = (n) => { const r = rng(n + 3); return Array.from({ length: n }, (_, i) => ({ t: sentence(r, 6), b: Math.floor(i / 3) })); };
const railOf = (n) => { const r = rng(n + 5); return Array.from({ length: n }, (_, i) => ({ n: i + 1, top: i * 300 + Math.floor(r() * 200), text: sentence(r, 10), chap: i % 25 === 0 })); };

// [名字, 规模 → 运行函数, N, 大规模那一档]
const CASES = [
  ['codeTimeline', (n) => { const { msgs, turns } = msgsOf(n); return () => U.codeTimeline(msgs, turns); }, 1000, 2000],
  ['chatTurnMs', (n) => { const { msgs } = msgsOf(n); return () => U.chatTurnMs(msgs); }, 2000, 2000],
  ['linkPaths', (n) => { const h = htmlOf(n); return () => U.linkPaths(h); }, 25, 200],
  ['fileTree', (n) => { const f = filesOf(n); return () => U.fileTree(f); }, 500, 4000],
  ['fileFilter', (n) => { const f = filesOf(n); return () => U.fileFilter(f, 'loop js'); }, 500, 4000],
  ['findHits', (n) => { const s = segsOf(n); return () => U.findHits(s, 'flow', 1e9); }, 1000, 8000],
  ['railMarks', (n) => { const it = railOf(n); return () => U.railMarks(it, n * 300, 600, Math.floor(n / 2)); }, 250, 2000],
];

function best(run, times = 3) {
  run(); // 预热
  let b = Infinity;
  for (let i = 0; i < times; i++) { const t0 = process.hrtime.bigint(); run(); b = Math.min(b, Number(process.hrtime.bigint() - t0) / 1e6); }
  return b;
}
// 太快量不准：一次跑多遍凑够时长再除
function timed(run) {
  let reps = 1;
  while (reps < 1 << 14) { const t0 = process.hrtime.bigint(); for (let i = 0; i < reps; i++) run(); if (Number(process.hrtime.bigint() - t0) / 1e6 >= 5) break; reps *= 2; }
  return { ms: best(() => { for (let i = 0; i < reps; i++) run(); }) / reps, reps };
}

for (const [name, make, N] of CASES) {
  test(`T9 ${name}：N → 8N 耗时比 < 24（不许平方级）`, () => {
    const small = make(N), big = make(N * 8);
    const a = timed(small).ms, b = timed(big).ms;
    // 波动兜底：小规模太快时按 0.05 ms 算，免得分母趋近 0 误报
    const ratio = b / Math.max(a, 0.05);
    perfLimit.below(ratio, 24, `${name} N=${N} ${a.toFixed(3)}ms → 8N ${b.toFixed(3)}ms，比 ${ratio.toFixed(1)}`);
  });
}

test('T9 大规模一档：2000 条消息 / 4000 个文件 / 200 KB 回复，单次 < 400 ms', () => {
  for (const [name, make, , L] of CASES) {
    const ms = best(make(L));
    perfLimit.below(ms, 400,`${name} @${L} 用了 ${ms.toFixed(1)}ms`);
  }
});

test('T9 同一输入跑两次结果一模一样（不混时间、随机数）', () => {
  for (const [name, make, N] of CASES) {
    const run = make(N);
    assert.equal(JSON.stringify(run()), JSON.stringify(run()), name);
  }
});
