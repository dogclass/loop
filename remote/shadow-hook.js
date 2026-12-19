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

// 设置里写了 on: false 才算关；没有设置、读不了、不是 JSON 都算开
function enabled(confFile) {
  try { if (JSON.parse(fs.readFileSync(confFile, 'utf8')).on === false) return false; } catch { /* 没有设置 = 开 */ }
  return true;
}

// 钩子输入 → 交给 shadow.js 的任务
function makeJob(buf, { argEv = '', env = {}, cwd = '', now = Date.now() } = {}) {
  let j = {};
  try { j = JSON.parse(buf || '{}'); } catch { /* 不是 JSON */ }
  if (!j || typeof j !== 'object') j = {}; // "null"、数字这类合法 JSON 也当成没有字段
  const cfgDir = env.CLAUDE_CONFIG_DIR ? path.basename(env.CLAUDE_CONFIG_DIR) : '';
  return {
    ev: String(j.hook_event_name || argEv || ''),
    cwd: String(j.cwd || cwd).slice(0, 500),
    sid: String(j.session_id || '').slice(0, 40),
    prompt: String(j.prompt || '').slice(0, 400),
    slot: env.VPSC_SLOT || (cfgDir.startsWith('.claude-') ? cfgDir.slice(8) : 'default'),
    t: now,
  };
}

// 关着就什么都不做；开着就在后台起 shadow.js hook，任务经环境变量 VPSC_SHADOW_JOB 传过去
function dispatch(buf, { conf, script = path.join(__dirname, 'shadow.js'), argEv = '', env = process.env, cwd = process.cwd(), spawnFn = spawn } = {}) {
  if (!enabled(conf)) return null;
  const job = makeJob(buf, { argEv, env, cwd });
  const p = spawnFn(process.execPath, [script, 'hook'], { windowsHide: true,
    detached: true, stdio: 'ignore', env: { ...env, VPSC_SHADOW_JOB: JSON.stringify(job) },
  });
  p.unref();
  return job;
}

module.exports = { enabled, makeJob, dispatch };

if (require.main === module) {
  const CONF = path.join(os.homedir(), '.config', 'vpsc', 'shadow', 'conf.json');
  let buf = '';
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    try { dispatch(buf, { conf: CONF, argEv: process.argv[2] }); } catch { /* 忽略 */ }
    process.exit(0);
  };
  process.stdin.on('data', (d) => { if (buf.length < 4e6) buf += d; });
  process.stdin.on('end', finish);
  process.stdin.on('error', finish);
  setTimeout(finish, 1500).unref();
}
