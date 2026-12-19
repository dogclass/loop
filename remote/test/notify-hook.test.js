'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { makeRecord } = require('../notify-hook.js');

const SCRIPT = path.join(__dirname, '..', 'notify-hook.js');

function tmpHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-notify-hook-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}
// 真起钩子进程：家目录指到临时目录，stdin 写完就关（end = false 时一直开着，看 2 秒兜底）
function runHook(home, args, input, { end = true, env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const base = { ...process.env };
    for (const k of ['TMUX', 'TMUX_PANE', 'VPSC_SLOT', 'CLAUDE_CONFIG_DIR']) delete base[k];
    const p = spawn(process.execPath, [SCRIPT, ...args], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...base, HOME: home, USERPROFILE: home, ...env } });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { out += d; });
    p.on('error', reject);
    p.on('close', (code) => resolve({ code, out }));
    if (input !== undefined) p.stdin.write(input);
    if (end) p.stdin.end();
  });
}
const events = (home) => {
  const f = path.join(home, '.config', 'vpsc', 'events.jsonl');
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
};

test('makeRecord 取事件名、截断消息和会话号，按配置目录认账号', () => {
  const rec = makeRecord(JSON.stringify({ hook_event_name: 'Stop', message: 'x'.repeat(300), cwd: '/home/u/proj', session_id: '0123456789abcdef' }),
    { env: { CLAUDE_CONFIG_DIR: '/home/u/.claude-work' }, cwd: '/ignored', now: 42 });
  assert.deepEqual(rec, { t: 42, ev: 'Stop', sess: '', cwd: '/home/u/proj', msg: 'x'.repeat(200), slot: 'work', sid: '01234567' });
  // VPSC_SLOT 优先；没有任何线索就是 default
  assert.equal(makeRecord('{}', { env: { VPSC_SLOT: 'a', CLAUDE_CONFIG_DIR: '/x/.claude-b' } }).slot, 'a');
  assert.equal(makeRecord('{}', { env: { CLAUDE_CONFIG_DIR: '/x/.claude' } }).slot, 'default');
  // 在 tmux 里才查会话名，查到的名字截到 60 个字
  const panes = [];
  const r = makeRecord('{}', { env: { TMUX: '/tmp/s', TMUX_PANE: '%3' }, tmux: (p) => { panes.push(p); return 's'.repeat(80); } });
  assert.deepEqual(panes, ['%3']);
  assert.equal(r.sess.length, 60);
  assert.equal(makeRecord('{}', { env: { TMUX_PANE: '%3' }, tmux: () => assert.fail('不在 tmux 里不该查') }).sess, '');
  // tmux 查失败不影响记录
  assert.equal(makeRecord('{}', { env: { TMUX: '1', TMUX_PANE: '%1' }, tmux: () => { throw new Error('no server'); } }).sess, '');
});

test('makeRecord 跳过空闲提醒；输入不是对象时用命令行事件名照样记', () => {
  assert.equal(makeRecord(JSON.stringify({ hook_event_name: 'Notification', message: 'Claude is waiting for your input' })), null);
  assert.equal(makeRecord(JSON.stringify({ hook_event_name: 'Notification', message: 'Claude needs your permission' })).ev, 'Notification');
  for (const bad of ['不是 JSON', 'null', '5', '']) {
    const rec = makeRecord(bad, { argEv: 'Stop', cwd: '/w' });
    assert.equal(rec.ev, 'Stop', bad);
    assert.equal(rec.cwd, '/w', bad);
  }
});

test('钩子进程把事件追加到家目录的 events.jsonl，不输出、退出码 0', async (t) => {
  const home = tmpHome(t);
  const a = await runHook(home, ['Stop'], JSON.stringify({ hook_event_name: 'Stop', cwd: home, session_id: 'abcdef0123' }), { env: { VPSC_SLOT: 'w1' } });
  assert.deepEqual(a, { code: 0, out: '' });
  const b = await runHook(home, ['Notification'], '坏掉的输入');
  assert.equal(b.code, 0);
  const c = await runHook(home, ['Notification'], JSON.stringify({ hook_event_name: 'Notification', message: 'waiting for your input' }));
  assert.equal(c.code, 0);
  const list = events(home);
  assert.equal(list.length, 2, '空闲提醒不记');
  assert.deepEqual([list[0].ev, list[0].slot, list[0].sid, list[0].cwd], ['Stop', 'w1', 'abcdef01', home]);
  assert.equal(list[1].ev, 'Notification');
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(home, '.config', 'vpsc', 'events.jsonl')).mode & 0o777, 0o600);
});

test('stdin 一直不关时最多等 2 秒也会记下并退出', async (t) => {
  const home = tmpHome(t);
  const t0 = Date.now();
  const r = await runHook(home, ['Stop'], JSON.stringify({ hook_event_name: 'Stop' }), { end: false });
  assert.equal(r.code, 0);
  assert.ok(Date.now() - t0 < 10e3);
  assert.equal(events(home)[0].ev, 'Stop');
});

test('记录写不进去（家目录下的 .config 是文件）也不报错、退出码 0', async (t) => {
  const home = tmpHome(t);
  fs.writeFileSync(path.join(home, '.config'), 'x');
  assert.deepEqual(await runHook(home, ['Stop'], '{}'), { code: 0, out: '' });
});
