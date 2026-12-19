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

// 钩子输入 → 要记的一条事件；返回 null = 不记。tmux(pane) 取会话名（测试可替换）
function makeRecord(buf, { argEv = '', env = {}, cwd = '', now = Date.now(), tmux = () => '' } = {}) {
  let j = {};
  try { j = JSON.parse(buf || '{}'); } catch { /* 不是 JSON 也记一条 */ }
  if (!j || typeof j !== 'object') j = {}; // "null"、数字这类合法 JSON 也当成没有字段
  const ev = String(j.hook_event_name || argEv || '');
  const msg = String(j.message || '').slice(0, 200);
  // 空闲 60 秒的「等你输入」和 Stop 重复，不记
  if (ev === 'Notification' && /waiting for your input/i.test(msg)) return null;
  let sess = '';
  if (env.TMUX && env.TMUX_PANE) {
    try { sess = String(tmux(env.TMUX_PANE) || ''); } catch { /* 不在 tmux 里 */ }
  }
  const cfgDir = env.CLAUDE_CONFIG_DIR ? path.basename(env.CLAUDE_CONFIG_DIR) : '';
  return {
    t: now, ev, sess: sess.slice(0, 60), cwd: String(j.cwd || cwd).slice(0, 200), msg,
    slot: env.VPSC_SLOT || (cfgDir.startsWith('.claude-') ? cfgDir.slice(8) : 'default'),
    sid: String(j.session_id || '').slice(0, 8),
  };
}

function tmuxSession(pane) {
  return execFileSync('tmux', ['display-message', '-p', '-t', pane, '#S'], { windowsHide: true, timeout: 800, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
}

module.exports = { makeRecord };

if (require.main === module) {
  const FILE = path.join(os.homedir(), '.config', 'vpsc', 'events.jsonl');
  let buf = '';
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    try {
      const rec = makeRecord(buf, { argEv: process.argv[2], env: process.env, cwd: process.cwd(), tmux: tmuxSession });
      if (rec) {
        fs.mkdirSync(path.dirname(FILE), { recursive: true, mode: 0o700 });
        fs.appendFileSync(FILE, JSON.stringify(rec) + '\n', { mode: 0o600 });
      }
    } catch { /* 忽略 */ }
    process.exit(0);
  };
  process.stdin.on('data', (d) => { if (buf.length < 1e6) buf += d; });
  process.stdin.on('end', finish);
  process.stdin.on('error', finish);
  setTimeout(finish, 2000).unref();
}
