#!/usr/bin/env node
'use strict';
// ============================================================================
// vpsc-notify：在 VPS 上给本机弹一条提醒（Windows 通知 + 控制台页面提示）。
//   vpsc-notify 标题 [正文]          普通提醒
//   vpsc-notify --err 标题 [正文]    出错（页面里标红）
// 写进 ~/.config/vpsc/events.jsonl，本机控制台每 4 秒来取（和 Claude 的完成提醒走同一条路）。
// 本机控制台没开着时不会丢：下次打开只提醒打开之后的新事件（旧的不补弹）。
// ============================================================================
const fs = require('fs');
const path = require('path');
const os = require('os');

const FILE = path.join(os.homedir(), '.config', 'vpsc', 'events.jsonl');
const args = process.argv.slice(2);
let level = 'ok';
if (args[0] === '--err') { level = 'err'; args.shift(); }
if (!args.length || args[0] === '-h' || args[0] === '--help') {
  console.log('用法：vpsc-notify [--err] 标题 [正文]');
  process.exit(args.length ? 0 : 2);
}
const clip = (s, n) => String(s).replace(/\s+/g, ' ').trim().slice(0, n);
const rec = { t: Date.now(), ev: 'Notify', level, title: clip(args[0], 60), msg: clip(args.slice(1).join(' '), 300), cwd: clip(process.cwd(), 200) };
fs.mkdirSync(path.dirname(FILE), { recursive: true, mode: 0o700 });
fs.appendFileSync(FILE, JSON.stringify(rec) + '\n', { mode: 0o600 });
