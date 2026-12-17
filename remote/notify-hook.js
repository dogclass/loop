#!/usr/bin/env node
'use strict';
// ============================================================================
// Claude Code 钩子（Stop / Notification）：把「做完了 / 等你确认」追加到 ~/.config/vpsc/events.jsonl，
// 本机控制台读到后弹通知、给终端标签加角标。由 agent 写进各账号的 settings.json，设置页可以关掉。
// 不能拖慢或影响 Claude：不输出任何东西，出什么错都吞掉，退出码永远 0，最多等 2 秒。
// ============================================================================
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');

const FILE = path.join(os.homedir(), '.config', 'vpsc', 'events.jsonl');
let buf = '';
let done = false;
process.stdin.on('data', (d) => { if (buf.length < 1e6) buf += d; });
process.stdin.on('end', finish);
process.stdin.on('error', finish);
setTimeout(finish, 2000).unref();

function finish() {
  if (done) return;
  done = true;
  try {
    let j = {};
    try { j = JSON.parse(buf || '{}'); } catch { /* 不是 JSON 也记一条 */ }
    const ev = String(j.hook_event_name || process.argv[2] || '');
    const msg = String(j.message || '').slice(0, 200);
    // 空闲 60 秒的「等你输入」和 Stop 重复，不记
    if (ev === 'Notification' && /waiting for your input/i.test(msg)) return process.exit(0);
    let sess = '';
    if (process.env.TMUX && process.env.TMUX_PANE) {
      try { sess = execFileSync('tmux', ['display-message', '-p', '-t', process.env.TMUX_PANE, '#S'], { windowsHide: true, timeout: 800, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch { /* 不在 tmux 里 */ }
    }
    const cfgDir = process.env.CLAUDE_CONFIG_DIR ? path.basename(process.env.CLAUDE_CONFIG_DIR) : '';
    const rec = {
      t: Date.now(), ev, sess: sess.slice(0, 60), cwd: String(j.cwd || process.cwd()).slice(0, 200), msg,
      slot: process.env.VPSC_SLOT || (cfgDir.startsWith('.claude-') ? cfgDir.slice(8) : 'default'),
      sid: String(j.session_id || '').slice(0, 8),
    };
    fs.mkdirSync(path.dirname(FILE), { recursive: true, mode: 0o700 });
    fs.appendFileSync(FILE, JSON.stringify(rec) + '\n', { mode: 0o600 });
  } catch { /* 忽略 */ }
  process.exit(0);
}
