#!/usr/bin/env node
'use strict';
// ============================================================================
// Claude Code 钩子（UserPromptSubmit / Stop）：给双向同步文件夹自动存档（shadow.js）。
// 这里只读输入、把活交给后台的 shadow.js 就退出：不输出、不报错、退出码永远 0，最多等 1.5 秒。
// ============================================================================
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const CONF = path.join(os.homedir(), '.config', 'vpsc', 'shadow', 'conf.json');
let buf = '';
let done = false;
process.stdin.on('data', (d) => { if (buf.length < 4e6) buf += d; });
process.stdin.on('end', finish);
process.stdin.on('error', finish);
setTimeout(finish, 1500).unref();

function finish() {
  if (done) return;
  done = true;
  try {
    try { if (JSON.parse(fs.readFileSync(CONF, 'utf8')).on === false) return process.exit(0); } catch { /* 没有设置 = 开 */ }
    let j = {};
    try { j = JSON.parse(buf || '{}'); } catch { /* 不是 JSON */ }
    const cfgDir = process.env.CLAUDE_CONFIG_DIR ? path.basename(process.env.CLAUDE_CONFIG_DIR) : '';
    const job = {
      ev: String(j.hook_event_name || process.argv[2] || ''),
      cwd: String(j.cwd || process.cwd()).slice(0, 500),
      sid: String(j.session_id || '').slice(0, 40),
      prompt: String(j.prompt || '').slice(0, 400),
      slot: process.env.VPSC_SLOT || (cfgDir.startsWith('.claude-') ? cfgDir.slice(8) : 'default'),
      t: Date.now(),
    };
    const p = spawn(process.execPath, [path.join(__dirname, 'shadow.js'), 'hook'], { windowsHide: true,
      detached: true, stdio: 'ignore', env: { ...process.env, VPSC_SHADOW_JOB: JSON.stringify(job) },
    });
    p.unref();
  } catch { /* 忽略 */ }
  process.exit(0);
}
