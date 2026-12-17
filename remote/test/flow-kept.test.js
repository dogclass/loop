'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const flow = require('../flow');

test('补丁被私密检查拦下：工作副本保留 24 小时、执行者家目录先删，到期由清扫删掉并记日志', async t => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-kept-')));
  t.after(() => fs.promises.rm(home, { recursive: true, force: true, maxRetries: 3 }));
  const conf = path.join(home, 'conf'); fs.mkdirSync(conf);
  const api = flow({ HOME: home, CONF_DIR: conf }, { noTimers: true });
  const tmp = path.join(home, '.cache', 'vpsc-flow', 'job-kept1');
  fs.mkdirSync(path.join(tmp, 'work'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'executor-home', '.gemini'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'work', 'a.txt'), '改动');
  fs.writeFileSync(path.join(tmp, 'executor-home', '.gemini', 'token'), 'x');
  const j = { id: 'kept1', title: '保留', status: 'failed', mode: 'write', tmp, wt: path.join(tmp, 'work'), log: [], keepCopy: true };
  api._t.jobs().push(j);
  await api._t.keepBlocked(j);
  assert.equal(j.keepCopy, undefined);
  assert.equal(j.tmp, null);
  assert.equal(j.kept.dir, tmp);
  assert.ok(j.kept.until - Date.now() > 864e5 - 60000);
  assert.ok(fs.existsSync(path.join(tmp, 'work', 'a.txt')));
  assert.ok(!fs.existsSync(path.join(tmp, 'executor-home')), '登录材料所在的家目录不保留');
  assert.match(JSON.stringify(j.log), /工作副本保留 24 小时/);
  await api._t.sweepWorktrees();
  assert.ok(fs.existsSync(tmp), '没到期不删');
  j.kept.until = Date.now() - 1;
  await api._t.sweepWorktrees();
  assert.ok(!fs.existsSync(tmp));
  assert.equal(j.kept, undefined);
  assert.match(JSON.stringify(j.log), /到期删除/);
});
test('写任务执行者跑过、最后没成：副本一律保留；命中当单凭据原文、取消、只读、没开跑的不留', () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-keepfail-')));
  try {
    const api = flow({ HOME: home, CONF_DIR: path.join(home, 'conf') }, { noTimers: true });
    const base = { tmp: path.join(home, 'job-x'), mode: 'write', round: 1 };
    assert.equal(api._t.keepOnFail(base), true);
    assert.equal(api._t.keepOnFail({ ...base, noKeep: true }), false);
    assert.equal(api._t.keepOnFail({ ...base, cancelled: true }), false);
    assert.equal(api._t.keepOnFail({ ...base, mode: 'read' }), false);
    assert.equal(api._t.keepOnFail({ ...base, round: 0 }), false);
    assert.equal(api._t.keepOnFail({ ...base, tmp: null }), false);
    assert.equal(api._t.keepOnFail({ tmp: base.tmp, keepCopy: true }), true);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
