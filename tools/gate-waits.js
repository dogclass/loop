#!/usr/bin/env node
'use strict';
// 写闸门等待汇总（存底不卡对话，docs/acceptance/loop-snapshot-async.md「结果」）：
//   node tools/gate-waits.js                 在本机回环 / 控制台 / 节点的数据目录里找 gate-waits.jsonl 汇总
//   node tools/gate-waits.js <文件> [...]     只看这几个文件
// 每行是一轮里 AI 第一次要改文件时闸门让它等了多久（code-write-gate.js recordWait 写的），不含路径。
const fs = require('fs');
const os = require('os');
const path = require('path');
const { waitStats } = require('../remote/code-write-gate.js');

function find(dir, depth = 4, out = []) {
  let list;
  try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of list) {
    const p = path.join(dir, e.name);
    if (e.isFile() && /^gate-waits\.jsonl(\.1)?$/.test(e.name)) out.push(p);
    else if (e.isDirectory() && depth > 0 && !/^(node_modules|\.git|code-forks|code-img|browser|webview)$/.test(e.name)) find(p, depth - 1, out);
  }
  return out;
}

const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
const files = process.argv.length > 2 ? process.argv.slice(2)
  : [path.join(appData, 'VPSCLoop'), path.join(appData, 'VPSConsole'), path.join(__dirname, '..', '.state')].flatMap((d) => find(d));
if (!files.length) { console.log('还没有记录：在 Code 页对普通文件夹聊几轮、让 AI 改过文件后再来看'); process.exit(0); }
const rows = [];
for (const f of files) {
  for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
    try { if (line.trim()) rows.push(JSON.parse(line)); } catch { /* 半行 */ }
  }
}
const s = waitStats(rows);
const sec = (ms) => (ms == null ? '—' : (ms / 1000).toFixed(1) + ' 秒');
console.log('文件：' + files.join('，'));
console.log(`一共 ${s.turns} 轮改过文件，其中 ${s.waitedTurns} 轮第一次写时存底还没好（${Object.entries(s.how).map(([k, v]) => `${({ wait: '等闸门', open: '没等', backup: '按文件记原样' })[k] || k} ${v}`).join('、')}）`);
console.log(`等待中位数 ${sec(s.medianMs)}（没等的算 0）；90% 在 ${sec(s.p90Ms)}以内；最长 ${sec(s.maxMs)}；真等了的那几轮中位数 ${sec(s.waitedMedianMs)}`);
