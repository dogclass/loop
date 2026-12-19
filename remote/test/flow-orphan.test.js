'use strict';
// 重启后的孤儿执行者（台账 R1127-O4，11-28 外部复查）：先停干净旧进程，再存补丁、删副本
// 真进程的几条只在 Linux 上跑（/proc）；本机 Windows 跳过，GitHub 检查流程（ubuntu）和 VPS 上会跑
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const orphan = require('../flow-orphan.js');
const { waitFor } = require('./helpers/wait-for.js');

const linux = process.platform === 'linux';
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const sleepIn = (cwd) => { const p = spawn('sleep', ['300'], { cwd, detached: true, stdio: 'ignore' }); p.unref(); return p; };

test('认 pid：起始时间对不上（pid 被别的程序复用）不算', { skip: !linux }, async () => {
  const p = sleepIn(os.tmpdir());
  try {
    const start = orphan.procStart(p.pid);
    assert.ok(start, '读得到起始时间');
    assert.deepStrictEqual(orphan.findGroups({ pid: p.pid, pidStart: start }), [p.pid]);
    assert.deepStrictEqual(orphan.findGroups({ pid: p.pid, pidStart: String(Number(start) + 1) }), []);
    assert.deepStrictEqual(orphan.findGroups({ pid: p.pid }), [], '没记起始时间的不认（老数据）');
  } finally { try { process.kill(-p.pid, 'SIGKILL'); } catch { /* 已退出 */ } }
});
test('扫副本：工作目录在临时副本里的进程都找出来；副本外的不动', { skip: !linux }, async () => {
  const wt = tmp('vpsc-or-'); fs.mkdirSync(path.join(wt, 'sub'));
  const inside = sleepIn(path.join(wt, 'sub'));
  const outside = sleepIn(os.tmpdir());
  try {
    const g = orphan.findGroups({ wt });
    assert.deepStrictEqual(g, [inside.pid]);
    const left = await orphan.stopGroups(g, { grace: 2000 });
    assert.deepStrictEqual(left, []);
    assert.strictEqual(orphan.groupAlive(inside.pid), false);
    assert.strictEqual(orphan.groupAlive(outside.pid), true, '副本外的进程不能误杀');
  } finally { for (const p of [inside, outside]) try { process.kill(-p.pid, 'SIGKILL'); } catch { /* 已退出 */ } }
});
test('SIGTERM 不理的进程：宽限期过了用 SIGKILL', { skip: !linux }, async () => {
  const wt = tmp('vpsc-or-'), ready = path.join(wt, 'ready');
  const p = spawn('bash', ['-c', 'trap "" TERM; sleep 300 & : > "$1"; wait', '_', ready], { cwd: wt, detached: true, stdio: 'ignore' }); p.unref();
  try {
    await waitFor(() => fs.existsSync(ready) && orphan.findGroups({ wt }).includes(p.pid), { timeout: 5000, step: 10, message: '等待忽略 SIGTERM 的子进程就绪超时' });
    const left = await orphan.stopGroups(orphan.findGroups({ wt }), { grace: 500 });
    assert.deepStrictEqual(left, []);
    assert.strictEqual(orphan.groupAlive(p.pid), false);
  } finally { try { process.kill(-p.pid, 'SIGKILL'); } catch { /* 已退出 */ } }
});
test('不是 Linux / 进程不在：返回空，不抛错', () => {
  assert.deepStrictEqual(orphan.findGroups({ pid: 999999, pidStart: '1', wt: path.join(os.tmpdir(), 'nope-' + Date.now()) }), []);
  assert.strictEqual(orphan.stat(999999), null);
});

// ------------------------------------------------------------ 接进 flow.js
function mkFlow(jobs) {
  const home = tmp('vpsc-orf-'), conf = path.join(home, '.config', 'vpsc');
  fs.mkdirSync(path.join(conf, 'flow'), { recursive: true });
  if (jobs) fs.writeFileSync(path.join(conf, 'flow', 'jobs.json'), JSON.stringify(jobs));
  return { f: require('../flow.js')({ HOME: home, CONF_DIR: conf, getAi: null }, { noTimers: true }), conf };
}
test('自动重试派到一半服务停了：新单已建 → 补单号；没建 → 复位重新排队', () => {
  const { f } = mkFlow([
    { id: 'a', status: 'failed', retryAt: 1, retried: 'pending', title: 'a', cwd: '', log: '' },
    { id: 'a2', status: 'done', parent: 'a', autoGen: 1, title: 'a', cwd: '', log: '' },
    { id: 'b', status: 'failed', retryAt: 1, retried: 'pending', title: 'b', cwd: '', log: '' },
  ]);
  const js = f._t.jobs();
  assert.strictEqual(js.find((j) => j.id === 'a').retried, 'a2');
  assert.strictEqual(js.find((j) => j.id === 'b').retried, undefined, '复位后 retryTick 会重新派');
});
