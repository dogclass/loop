'use strict';

// NODE_OPTIONS='--require=/absolute/path/to/spawn-count.js' VPSC_SPAWN_COUNT=/tmp/count.jsonl npm test
function instrument(destination) {
  const fs = require('node:fs');
  const path = require('node:path');
  const cp = require('node:child_process');
  const custom = require('node:util').promisify.custom;
  const output = path.resolve(destination);
  process.env.VPSC_SPAWN_COUNT = output; // 子进程切换 cwd 后仍追加到同一份记录
  const entry = process.argv[1] || '';
  const isTest = /\.test\.[cm]?js$/.test(entry) && !process.execArgv.includes('--test');
  if (isTest) {
    process.env.VPSC_SPAWN_TEST_FILE = path.relative(path.resolve(__dirname, '../..'), entry).split(path.sep).join('/');
  }
  const file = process.env.VPSC_SPAWN_TEST_FILE || '(runner)';
  const counts = Object.create(null);
  let inside = false;
  function wrap(method, original) {
    return function (...args) {
      if (inside) return Reflect.apply(original, this, args);
      let command = args[0];
      if (method === 'fork') {
        const options = Array.isArray(args[1]) ? args[2] : args[1];
        command = options?.execPath || process.execPath;
      } else if ((method === 'exec' || method === 'execSync') && typeof command === 'string') {
        const first = /^\s*(?:"([^"]+)"|'([^']+)'|([^\s]+))/.exec(command);
        command = first && (first[1] || first[2] || first[3]);
      }
      // exec 会同步转调公开的 execFile；只在最外层计一次。
      inside = true;
      try {
        const name = path.win32.basename(String(command)).replace(/\.(?:exe|cmd)$/i, '');
        counts[name] = (counts[name] || 0) + 1;
        return Reflect.apply(original, this, args);
      } finally { inside = false; }
    };
  }
  for (const method of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync', 'fork']) {
    const original = cp[method];
    const wrapped = wrap(method, original);
    // promisify(execFile) 自带返回 {stdout, stderr} 的实现，也要计数并保留 promise.child。
    if (original[custom]) wrapped[custom] = wrap(method, original[custom]);
    cp[method] = wrapped;
  }
  require('node:module').syncBuiltinESMExports();
  process.on('exit', () => fs.appendFileSync(output, JSON.stringify({ file, counts }) + '\n'));
}

function report(source) {
  const rows = new Map();
  for (const line of require('node:fs').readFileSync(source, 'utf8').split(/\r?\n/)) {
    if (!line) continue;
    const { file, counts } = JSON.parse(line);
    const row = rows.get(file) || { file, total: 0, git: 0 };
    row.total += Object.values(counts).reduce((sum, n) => sum + n, 0);
    row.git += counts.git || 0;
    rows.set(file, row);
  }
  const lines = ['total\tgit\tfile'];
  for (const row of [...rows.values()].sort((a, b) => b.total - a.total || a.file.localeCompare(b.file))) {
    lines.push([row.total, row.git, row.file].join('\t'));
  }
  require('node:fs').writeFileSync(1, lines.join('\n') + '\n');
}

// NODE_OPTIONS 也预载本文件时，模块会在成为主入口前被缓存。
if (process.argv[2] === 'report' && process.argv[1] && require('node:path').resolve(process.argv[1]) === __filename) {
  report(process.argv[3]);
} else if (process.env.VPSC_SPAWN_COUNT) {
  instrument(process.env.VPSC_SPAWN_COUNT);
}
