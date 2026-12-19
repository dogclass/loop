#!/usr/bin/env node
'use strict';
// ============================================================================
// vpsc-render：在 VPS 上跑一次渲染，成品先写不同步的临时目录，成功后整体移进「成片」，再给本机弹提醒。
//   vpsc-render [--to 目录] [--name 名字] -- 命令 参数...
//   例：cd ~/work/宣传视频/源文件/剪辑/kaodian && vpsc-render -- node build.js W04 v5
//
// 为什么：成片文件夹是「只下载」同步，ffmpeg 边写边被同步会反复传半截文件。
// 做法：给命令设环境变量 VPSC_STAGE=临时目录；剪辑脚本经 vpath.js 把「<根>/成片/...」写到 $VPSC_STAGE/成片/...；
//       命令退出码 0 → 把 $VPSC_STAGE 下的东西按原相对路径移到 --to（同一块盘，rename 一下就好）→ vpsc-notify。
// --to 默认：从当前目录往上找第一个含「成片」文件夹的目录（宣传视频根）。
// 失败时临时目录留着（方便看半成品），3 天后下次运行时清掉。
// ============================================================================
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, execFileSync } = require('child_process');

const NOTIFY = path.join(__dirname, 'vpsc-notify.js');

// 命令行 → { to, name, cmd }；或 { usage: 退出码 }（要帮助 = 0，没给命令 = 2）
function parseArgs(list) {
  const argv = list.slice();
  let to = '', name = '';
  while (argv.length && argv[0] !== '--') {
    const a = argv.shift();
    if (a === '--to') to = argv.shift() || '';
    else if (a === '--name') name = argv.shift() || '';
    else if (a === '-h' || a === '--help') return { usage: 0 };
    else { argv.unshift(a); break; }
  }
  if (argv[0] === '--') argv.shift();
  if (!argv.length) return { usage: 2 };
  return { to, name, cmd: argv };
}
// 没给名字：取命令里最后两个不是选项的参数（脚本名 + 版本这类）
const defaultName = (cmd) => cmd.filter((x) => !x.startsWith('-')).slice(-2).map((x) => path.basename(x)).join(' ');

function findRoot(dir) {
  for (let d = path.resolve(dir); ; d = path.dirname(d)) {
    try { if (fs.statSync(path.join(d, '成片')).isDirectory()) return d; } catch { /* 没有 */ }
    if (path.dirname(d) === d) return '';
  }
}
// 清掉 maxAge 之前留下的失败临时目录
function cleanStages(root, now = Date.now(), maxAge = 3 * 86400e3) {
  try {
    for (const d of fs.readdirSync(root)) {
      const p = path.join(root, d);
      if (now - fs.statSync(p).mtimeMs > maxAge) fs.rmSync(p, { recursive: true, force: true });
    }
  } catch { /* 第一次 */ }
}
// 把 src 下的文件按相对路径移到 dst；返回移过去的文件（相对路径）
function moveTree(src, dst, rel = '', out = []) {
  for (const e of fs.readdirSync(path.join(src, rel), { withFileTypes: true })) {
    const r = rel ? path.join(rel, e.name) : e.name;
    if (e.isDirectory()) { moveTree(src, dst, r, out); continue; }
    const target = path.join(dst, r);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    try { fs.renameSync(path.join(src, r), target); } catch (err) {
      if (err.code !== 'EXDEV') throw err;
      fs.copyFileSync(path.join(src, r), target + '.vpsc-part'); fs.renameSync(target + '.vpsc-part', target); fs.rmSync(path.join(src, r));
    }
    out.push(r);
  }
  return out;
}
// 失败时 stderr 尾巴里最像原因的一行（去掉 Node 版本行和调用栈）
function lastError(tail) {
  const lines = String(tail).split('\n').map((s) => s.trim()).filter((s) => s && !/^Node\.js v\d/.test(s) && !/^at /.test(s));
  return [...lines].reverse().find((s) => /error|错误|失败|不存在|No such/i.test(s)) || lines.pop() || '';
}

module.exports = { parseArgs, defaultName, findRoot, cleanStages, moveTree, lastError };

function main() {
  const usage = (code) => { console.log('用法：vpsc-render [--to 目录] [--name 名字] -- 命令 参数...'); process.exit(code); };
  const a = parseArgs(process.argv.slice(2));
  if (a.usage !== undefined) return usage(a.usage);
  const argv = a.cmd;
  const to = a.to ? path.resolve(a.to) : findRoot(process.cwd());
  if (!to) { console.error('vpsc-render：当前目录往上找不到「成片」文件夹，用 --to 指定成品要移到哪个目录'); process.exit(2); }
  const name = a.name || defaultName(argv);

  const STAGE_ROOT = path.join(os.homedir(), '.cache', 'vpsc-render');
  cleanStages(STAGE_ROOT);
  const stage = path.join(STAGE_ROOT, new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14) + '-' + process.pid);
  fs.mkdirSync(stage, { recursive: true });

  function notify(level, title, msg) {
    try { execFileSync(process.execPath, [NOTIFY, ...(level === 'err' ? ['--err'] : []), title, msg], { windowsHide: true, stdio: 'ignore', timeout: 5000 }); } catch { /* 提醒失败不影响结果 */ }
  }

  const t0 = Date.now();
  let tail = '';
  console.log(`vpsc-render：成品先写 ${stage}，成功后移到 ${to}`);
  const child = spawn(argv[0], argv.slice(1), { stdio: ['inherit', 'inherit', 'pipe'], env: { ...process.env, VPSC_STAGE: stage } }); // guard:ok 继承调用方终端（stdio inherit）
  child.stderr.on('data', (d) => { process.stderr.write(d); tail = (tail + d).slice(-2000); });
  child.on('error', (e) => { tail = e.message; });
  const onSig = (s) => { try { child.kill(s); } catch { /* 已退出 */ } };
  process.on('SIGINT', onSig); process.on('SIGTERM', onSig);
  child.on('close', (code, sig) => {
    const mins = ((Date.now() - t0) / 60e3).toFixed(1) + ' 分钟';
    if (code !== 0) {
      const last = lastError(tail);
      console.error(`vpsc-render：失败（${sig || '退出码 ' + code}），半成品留在 ${stage}`);
      notify('err', '渲染失败', `${name} · ${sig || '退出码 ' + code} · ${mins}${last ? ' · ' + last.slice(0, 120) : ''}`);
      process.exit(code || 1);
    }
    let moved = [];
    try { moved = moveTree(stage, to); } catch (e) {
      console.error('vpsc-render：渲染成功但移动成品失败：' + e.message + '（文件在 ' + stage + '）');
      notify('err', '渲染完成但没移进成片', `${name} · ${e.message}`);
      process.exit(1);
    }
    fs.rmSync(stage, { recursive: true, force: true });
    const shown = moved.slice(0, 3).map((r) => path.basename(r)).join('、') + (moved.length > 3 ? ` 等 ${moved.length} 个` : '');
    console.log(`vpsc-render：完成，用时 ${mins}，移进 ${to}：\n  ` + (moved.join('\n  ') || '（没有成品文件）'));
    notify('ok', '渲染完成', moved.length ? `${shown} · ${mins} · 正在同步回本机` : `${name} · ${mins} · 没有写到成片的文件`);
  });
}

if (require.main === module) main();
