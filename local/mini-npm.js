'use strict';
// 回环自带的简易 npm（N2 ④-2）：电脑上没装 Node.js 时，AI 也能跑项目自己的测试和脚本。
// 只做 npm test / npm start / npm run <脚本>（含 pre / post 脚本）和列出脚本；
// npm install 这类要下载依赖的做不到，说人话提示先装 Node.js。真装了 Node.js 的电脑用的是真 npm（这个目录排在 PATH 最后）。
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const VERSION = '0.0.0-loop';
const NEED_NODE = '回环自带的简易 npm 只能跑 npm test、npm start、npm run <脚本>。这一步需要完整的 npm：请先装 Node.js（https://nodejs.org 下载安装），装好后重试。';

// 离当前目录最近的 package.json
function findPackage(from) {
  for (let d = path.resolve(from); ; d = path.dirname(d)) {
    const f = path.join(d, 'package.json');
    if (fs.existsSync(f)) return { dir: d, file: f };
    if (path.dirname(d) === d) return null;
  }
}

// 参数照 npm 的规矩拼到脚本后面：含空格或引号的加双引号
const quote = (a) => /^[\w@%+=:,./\\-]+$/.test(a) ? a : '"' + String(a).replace(/"/g, '\\"') + '"';

// npm 的命令行 → { name, args } | { list } | { version } | { unsupported }
function parse(argv) {
  const a = argv.filter((x, i) => !(i === 0 && /^--?(?:s|silent|loglevel=\w+)$/.test(x)));
  const cmd = a[0];
  if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') return { help: true };
  if (cmd === '-v' || cmd === '--version' || cmd === 'version' && a.length === 1) return { version: true };
  const rest = (from) => { const r = a.slice(from); return r[0] === '--' ? r.slice(1) : r; };
  if (['test', 't', 'tst'].includes(cmd)) return { name: 'test', args: rest(1) };
  if (cmd === 'start' || cmd === 'stop' || cmd === 'restart') return { name: cmd, args: rest(1) };
  if (cmd === 'run' || cmd === 'run-script' || cmd === 'rum' || cmd === 'urn') {
    const name = a.slice(1).find(x => !x.startsWith('-'));
    if (!name) return { list: true };
    return { name, args: rest(a.indexOf(name) + 1) };
  }
  return { unsupported: cmd };
}

function binDirs(pkgDir) {
  const out = [];
  for (let d = pkgDir; ; d = path.dirname(d)) {
    out.push(path.join(d, 'node_modules', '.bin'));
    if (path.dirname(d) === d) return out;
  }
}

function main(argv = process.argv.slice(2), { cwd = process.cwd(), env = process.env, out = process.stdout, err = process.stderr, spawn = spawnSync } = {}) {
  const p = parse(argv);
  if (p.version) { out.write(VERSION + '\n'); return 0; }
  if (p.help) { out.write('回环自带的简易 npm：npm test | npm start | npm run <脚本> [-- 参数]\n'); return 0; }
  if (p.unsupported) { err.write(NEED_NODE + '\n'); return 1; }
  const pkg = findPackage(cwd);
  if (!pkg) { err.write('这个文件夹里没有 package.json，没有可以跑的脚本\n'); return 1; }
  let json;
  try { json = JSON.parse(fs.readFileSync(pkg.file, 'utf8')); } catch (e) { err.write(`package.json 读不懂（${e.message}）\n`); return 1; }
  const scripts = json && typeof json.scripts === 'object' && json.scripts || {};
  if (p.list) {
    const names = Object.keys(scripts);
    out.write(names.length ? names.map(n => `  ${n}\n    ${scripts[n]}\n`).join('') : '这个项目没有定义脚本\n');
    return 0;
  }
  if (typeof scripts[p.name] !== 'string') {
    if (p.name === 'start' && fs.existsSync(path.join(pkg.dir, 'server.js'))) scripts.start = 'node server.js'; // 和 npm 一样的默认
    else { err.write(`缺少脚本「${p.name}」：package.json 的 scripts 里没有（Missing script: "${p.name}"）\n`); return 1; }
  }
  const pathKey = Object.keys(env).find(k => k.toUpperCase() === 'PATH') || 'PATH';
  const base = { ...env, [pathKey]: [...binDirs(pkg.dir), path.dirname(process.execPath), env[pathKey] || ''].join(path.delimiter),
    npm_package_name: String(json.name || ''), npm_package_version: String(json.version || ''), npm_node_execpath: process.execPath, npm_execpath: __filename };
  for (const step of [`pre${p.name}`, p.name, `post${p.name}`]) {
    const script = scripts[step];
    if (typeof script !== 'string') continue;
    const line = step === p.name && p.args.length ? `${script} ${p.args.map(quote).join(' ')}` : script;
    err.write(`\n> ${json.name || path.basename(pkg.dir)} ${step}\n> ${line}\n\n`);
    // npm 本来就用系统 shell 跑 scripts（Windows 是 cmd，别处是 sh）
    const r = spawn(line, { cwd: pkg.dir, stdio: 'inherit', shell: true, env: { ...base, npm_lifecycle_event: step, npm_lifecycle_script: script }, windowsHide: true }); // guard:ok npm scripts 本身就是 shell 命令
    if (r.error) { err.write(`跑不起来：${r.error.message}\n`); return 1; }
    if (r.status !== 0) return r.status == null ? 1 : r.status;
  }
  return 0;
}

if (require.main === module) process.exitCode = main();

module.exports = { main, parse, findPackage, NEED_NODE, VERSION };
