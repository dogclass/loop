'use strict';
// 台账 #96：执行者异常退出、补丁和开工时一样（返工带入的原样没动 / 没带补丁也没改文件）= 空跑，按失败处理，不进「等批准」。
const { gitRepo } = require('./helpers/git-fixture.js');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { idleRun } = require('../flow-recovery.js');
const { noSandbox } = require('./fixtures/sandbox.js');

test('空跑判定：只在退出码非 0 且补丁没变时成立', () => {
  const carry = { sha256: 'a'.repeat(64) };
  assert.equal(idleRun(0, { sha256: carry.sha256, files: [{ path: 'x' }] }, carry), '', '正常退出不算');
  assert.equal(idleRun(101, undefined, carry), '', '取消时没有快照');
  assert.match(idleRun(101, { sha256: carry.sha256, files: [{ path: 'x' }] }, carry), /退出码 101.*带入的上一轮一字不差.*没进等批准/);
  assert.equal(idleRun(101, { sha256: 'b'.repeat(64), files: [{ path: 'x' }] }, carry), '', '返工改出了新东西');
  assert.match(idleRun(1, { sha256: 'c'.repeat(64), files: [] }), /一个文件也没改/);
  assert.equal(idleRun(1, { sha256: 'c'.repeat(64), files: [{ path: 'x' }] }), '', '没带补丁但改了文件');
});

test('VPS 写单：执行者留了回复但异常退出、没有新改动，按失败收尾（没有沙箱的机器上写单直接拒，同样不进等批准）', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-idle-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const conf = path.join(dir, 'conf');
  fs.mkdirSync(path.join(conf, 'flow'), { recursive: true });
  const bin = path.join(dir, '.local/bin');
  fs.mkdirSync(bin, { recursive: true });
  // 提示里带返工意见「再看看」或「空跑」时：只输出一条最终回复、不改文件、退出码 101（6c-A 返工单 mxfe2ak1q77w 的样子）；否则正常改文件
  fs.writeFileSync(path.join(bin, 'cursor-agent'), `#!/bin/sh
[ "$1" = "-p" ] || exit 0
case "$*" in *再看看*|*空跑*) printf '%s\\n' '{"type":"result","result":"做完了"}'; exit 101 ;; esac
echo changed > text
printf '%s\\n' '{"type":"result","result":"改好了"}'
`, { mode: 0o700 });
  const cwd = fs.mkdtempSync(path.join(dir, 'repo-'));
  gitRepo(cwd, { text: 'original\n' }, noSandbox() ? {} : { env: { HOME: dir, PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1' } });
  const api = require('../flow')({ HOME: dir, CONF_DIR: conf }, { offlineExecutors: true });
  const call = (p, body, id) => api.handle('/flow/' + p, body ? 'POST' : 'GET', new URLSearchParams({ id }), () => body, 'console');
  const success = async (...args) => { const [code, data] = await call(...args); assert.equal(code, 200, data.error); return data; };
  async function settled(id) {
    const limit = Date.now() + 45000;
    let last;
    do { last = await success('job', null, id); if (last.endedAt) return last; await delay(60); } while (Date.now() < limit);
    assert.fail('等待超时：' + (last.log || last.status));
  }
  const base = { executor: 'cursor', model: 'test', mode: 'write', verify: 'test -f text', retries: 0, cwd };

  if (noSandbox()) {
    // 没有沙箱（Windows 本机等）：要么派单当场被拒，要么单子失败；执行者根本起不来，更不会进等批准
    const [code, data] = await call('jobs', { ...base, prompt: '空跑一次', needs_approval: true });
    if (code !== 200) { assert.equal(code, 400); assert.ok(data.error); return; }
    const job = await settled(data.id);
    assert.equal(job.status, 'failed');
    assert.doesNotMatch(job.error || '', /退出码 101/);
    return;
  }
  const empty = await settled((await success('jobs', { ...base, prompt: '空跑一次' })).id);
  assert.equal(empty.status, 'failed');
  assert.match(empty.error, /退出码 101.*一个文件也没改/);

  const first = await settled((await success('jobs', { ...base, prompt: '改一下', needs_approval: true })).id);
  assert.equal(first.status, 'awaiting');
  const rework = await success('action', { action: 'rework', id: first.id, note: '再看看' });
  const redo = await settled(rework.id);
  assert.equal(redo.status, 'failed', redo.log);
  assert.match(redo.error, /退出码 101.*带入的上一轮一字不差/);
  assert.equal(fs.readFileSync(path.join(cwd, 'text'), 'utf8'), 'original\n', '空跑不合入');
});
