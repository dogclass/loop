'use strict';
// 部署时只在本机跑受影响的测试：从改动的文件出发，找直接或间接 require 到它的测试，
// 以及源码里提到改动文件名的测试（覆盖用子进程启动脚本、按路径读 html / ps1 / cs 的情况）。
// 全量交给 VPS（tools/vps-test.js）。宁可多跑，不能漏跑：拿不准的改动一律要求全量。
const fs = require('fs');
const path = require('path');

const ROOTS = ['remote', 'local', 'tools'];
const SKIP_DIRS = new Set(['node_modules', 'dist', '.git', '.state']);
// 改到测试运行方式本身，选出来的范围就不可信，直接全量。
const FULL = [/^package\.json$/, /^tools\/run-tests\.js$/, /^tools\/test\/win-rm-preload\.js$/, /^tools\/test\/run-files\.js$/, /^tools\/test\/time-reporter\.js$/, /^tools\/affected-tests\.js$/];
// 和代码无关：不影响任何测试。
const INERT = [/^docs\//, /\.md$/i, /^\.github\//, /^LICENSE/i];
// 太常见的文件名，按名字提到不能说明有关（靠 require 图判断）。
const COMMON = new Set(['index.js', 'package.json']);

const isTest = (f) => /\.test\.js$/.test(f) && /^(remote\/test|tools\/test)\//.test(f);

function walk(root, dir, out) {
  let entries;
  try { entries = fs.readdirSync(path.join(root, dir), { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (SKIP_DIRS.has(e.name)) continue;
    const rel = dir ? dir + '/' + e.name : e.name;
    if (e.isDirectory()) walk(root, rel, out);
    else if (/\.(js|cjs|mjs)$/.test(e.name)) out.push(rel);
  }
}

function resolveSpec(root, from, spec) {
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(from), spec));
  for (const c of [base, base + '.js', base + '.json', base + '/index.js']) {
    if (fs.existsSync(path.join(root, c)) && fs.statSync(path.join(root, c)).isFile()) return c;
  }
  return base.endsWith('.js') ? base : base + '.js';
}

// root：仓库根目录；changed：相对路径（正斜杠）列表，可以含已删除的文件。
function affected(root, changed) {
  const files = [];
  for (const r of ROOTS) walk(root, r, files);
  const text = new Map(files.map((f) => [f, fs.readFileSync(path.join(root, f), 'utf8')]));
  const users = new Map(); // 被引用的文件 → 引用它的文件
  for (const [f, src] of text) {
    for (const m of src.matchAll(/require\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g)) {
      const dep = resolveSpec(root, f, m[1]);
      if (!users.has(dep)) users.set(dep, new Set());
      users.get(dep).add(f);
    }
  }
  const list = [...new Set(changed.map((f) => f.replace(/\\/g, '/')))];
  const full = list.find((f) => FULL.some((re) => re.test(f)));
  if (full) return { full: true, reason: '改到了测试运行方式（' + full + '）', tests: [] };
  const code = list.filter((f) => !INERT.some((re) => re.test(f)));
  // require 图上往回找：改了谁，用到它的都算受影响。
  const hit = new Set(code);
  const queue = [...code];
  // 非 JS 文件（ps1、cs、html、sh、json）不走 require：提到它文件名的模块都算受影响，再沿 require 图往上找。
  for (const f of code.filter((x) => !/\.(js|cjs|mjs)$/.test(x))) {
    const n = path.posix.basename(f);
    if (COMMON.has(n)) continue;
    for (const [g, src] of text) if (!hit.has(g) && src.includes(n)) { hit.add(g); queue.push(g); }
  }
  while (queue.length) {
    const f = queue.pop();
    for (const u of users.get(f) || []) if (!hit.has(u)) { hit.add(u); queue.push(u); }
  }
  const tests = new Set([...hit].filter((f) => isTest(f) && text.has(f)));
  // 按文件名提到：只看测试源码，名字取改动文件和受影响模块。
  const names = new Set([...hit].map((f) => path.posix.basename(f)).filter((n) => !COMMON.has(n)));
  for (const [f, src] of text) {
    if (!isTest(f) || tests.has(f)) continue;
    for (const n of names) if (src.includes(n)) { tests.add(f); break; }
  }
  return { full: false, reason: '', tests: [...tests].sort(), changed: code };
}

module.exports = { affected, FULL, INERT };

if (require.main === module) {
  // 用法：node tools/affected-tests.js <改动文件...>
  const r = affected(path.resolve(__dirname, '..'), process.argv.slice(2));
  console.log(JSON.stringify(r, null, 1));
}
