'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { waitFor } = require('./helpers/wait-for.js');
const { enabled, makeJob, dispatch } = require('../shadow-hook.js');

const SCRIPT = path.join(__dirname, '..', 'shadow-hook.js');

function tmpDir(t) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-shadow-hook-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true, maxRetries: 5 }));
  return d;
}

test('enabled 只有设置里明确写 on: false 才算关', (t) => {
  const d = tmpDir(t), f = path.join(d, 'conf.json');
  assert.equal(enabled(f), true, '没有设置 = 开');
  for (const [text, want] of [['{"on":false}', false], ['{"on":true}', true], ['{}', true], ['坏的', true], ['null', true]]) {
    fs.writeFileSync(f, text);
    assert.equal(enabled(f), want, text);
  }
});

test('makeJob 截断各字段、按配置目录认账号，输入坏了用命令行事件名', () => {
  const job = makeJob(JSON.stringify({ hook_event_name: 'UserPromptSubmit', cwd: '/home/u/p', session_id: 's'.repeat(60), prompt: '问'.repeat(500) }),
    { env: { CLAUDE_CONFIG_DIR: '/home/u/.claude-b2' }, cwd: '/x', now: 7 });
  assert.deepEqual(job, { ev: 'UserPromptSubmit', cwd: '/home/u/p', sid: 's'.repeat(40), prompt: '问'.repeat(400), slot: 'b2', t: 7 });
  assert.equal(makeJob('{}', { env: { VPSC_SLOT: 'z', CLAUDE_CONFIG_DIR: '/h/.claude-b' } }).slot, 'z');
  for (const bad of ['不是 JSON', 'null', '']) {
    const j = makeJob(bad, { argEv: 'Stop', cwd: '/w' });
    assert.deepEqual([j.ev, j.cwd, j.slot, j.prompt], ['Stop', '/w', 'default', ''], bad);
  }
});

test('dispatch 关着时不起进程，开着时后台起脚本并经环境变量传任务', async (t) => {
  const d = tmpDir(t), conf = path.join(d, 'conf.json');
  fs.writeFileSync(conf, '{"on":false}');
  assert.equal(dispatch('{}', { conf, spawnFn: () => assert.fail('关着不该起进程') }), null);

  fs.writeFileSync(conf, '{"on":true}');
  // 真起一个替身脚本：把收到的参数和任务写进文件
  const out = path.join(d, 'got.json'), fake = path.join(d, 'fake-shadow.js');
  fs.writeFileSync(fake, `require('fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify({ argv: process.argv.slice(2), job: process.env.VPSC_SHADOW_JOB }));\n`);
  const seen = [];
  const job = dispatch(JSON.stringify({ hook_event_name: 'Stop', cwd: d, session_id: 'abc' }), {
    conf, script: fake, env: { ...process.env, VPSC_SLOT: 'w' },
    spawnFn: (...args) => { seen.push(args[2]); return spawn(...args); },
  });
  assert.equal(job.ev, 'Stop');
  assert.equal(seen[0].detached, true);
  assert.equal(seen[0].stdio, 'ignore');
  const got = await waitFor(() => { try { return JSON.parse(fs.readFileSync(out, 'utf8')); } catch { return null; } }, { timeout: 15e3, message: '替身脚本没跑起来' });
  assert.deepEqual(got.argv, ['hook']);
  assert.deepEqual(JSON.parse(got.job), job);
  assert.equal(JSON.parse(got.job).slot, 'w');
});

test('钩子进程关着时静默退出，退出码 0、不输出', async (t) => {
  const home = tmpDir(t);
  fs.mkdirSync(path.join(home, '.config', 'vpsc', 'shadow'), { recursive: true });
  fs.writeFileSync(path.join(home, '.config', 'vpsc', 'shadow', 'conf.json'), '{"on":false}');
  const r = await new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [SCRIPT, 'Stop'], { windowsHide: true, env: { ...process.env, HOME: home, USERPROFILE: home } });
    let s = '';
    p.stdout.on('data', (c) => { s += c; });
    p.stderr.on('data', (c) => { s += c; });
    p.on('error', reject);
    p.on('close', (code) => resolve({ code, out: s }));
    p.stdin.end('{"hook_event_name":"Stop"}');
  });
  assert.deepEqual(r, { code: 0, out: '' });
});
