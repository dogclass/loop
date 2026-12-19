'use strict';
// 审计 A1-10(4)：主控（MCP）只能撤回 / 提交控制台窗口批准合入过的单；提交只在本机，记操作者 claude 并开告知卡叫醒手机。
const { gitRepo } = require('./helpers/git-fixture.js');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const flow = require('../flow');
const { testWindow } = require('./fixtures/window.js');

const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function setup(t, rows) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-undo-'));
  const store = path.join(dir, 'flow');
  fs.mkdirSync(store);
  const jobs = rows.map(({ id, status, windowApproved }) => {
    const cwd = path.join(dir, id);
    fs.mkdirSync(cwd);
    const patch = gitRepo(cwd, { text: 'before\n' }, { autocrlf: false, localAuthor: true, patch: { text: 'after\n' } });
    fs.writeFileSync(path.join(store, id + '.patch'), patch);
    const sha256 = hash(patch);
    // 已合入的种子单：真目录先改好，模拟自动合并 / 流程 / 手机 / 主控批过的结果
    if (status === 'applied') fs.writeFileSync(path.join(cwd, 'text'), 'after\n');
    return { id, title: '单 ' + id, sha256, status, root: cwd, cwd, executor: 'codex', mode: 'write', files: [{ path: 'text' }], log: '',
      ...(status === 'applied' && { appliedHash: sha256, appliedAt: Date.now() }), ...(windowApproved && { windowApproved: { at: 1, sha256: windowApproved === 'stale' ? 'f'.repeat(64) : sha256 } }) };
  });
  fs.writeFileSync(path.join(store, 'jobs.json'), JSON.stringify(jobs));
  const f = flow({ HOME: dir, CONF_DIR: dir }, { noTimers: true }), sign = testWindow(dir);
  t.after(() => { f._t.saveNow(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); });
  const act = (data, source) => f.handle('/flow/action', 'POST', new URLSearchParams(), () => data, source);
  const job = id => f._t.jobs().find(x => x.id === id);
  const git = (id, ...args) => execFileSync('git', args, { cwd: path.join(dir, id), encoding: 'utf8' });
  const audits = () => fs.readFileSync(path.join(store, 'audit.jsonl'), 'utf8').trim().split('\n').map(x => JSON.parse(x));
  return { dir, f, sign, act, job, git, audits, sha: id => jobs.find(x => x.id === id).sha256 };
}

test('窗口批准合入过的单：MCP 能本机提交和撤回，历史记操作者 claude，并开告知卡', async t => {
  const s = setup(t, [{ id: 'win', status: 'awaiting' }]);
  const [code, r] = await s.act(s.sign({ id: 'win', action: 'approve', sha256: s.sha('win') }), 'console');
  assert.equal(code, 200, r.error);
  assert.equal(r.status, 'applied');
  assert.equal(s.job('win').windowApproved.sha256, s.sha('win'));
  const head = s.git('win', 'rev-parse', 'HEAD');

  // 反例：带推送 / 强推 / 跳钩子之类的参数一律拒绝，仓库不动
  for (const extra of [{ push: true }, { force: true }, { noVerify: true }, { remote: 'origin' }]) {
    const [no, err] = await s.act({ id: 'win', action: 'commit', msg: '本单', ...extra }, 'mcp');
    assert.equal(no, 403, JSON.stringify(extra));
    assert.match(err.error, /不推送/);
  }
  assert.equal(s.git('win', 'rev-parse', 'HEAD'), head);
  assert.equal(s.job('win').commit, undefined);

  const [cc, cr] = await s.act({ id: 'win', action: 'commit', msg: '主控提交' }, 'mcp');
  assert.equal(cc, 200, cr.error);
  const commit = s.job('win').commit;
  assert.match(commit, /^[0-9a-f]{40}$/);
  assert.equal(s.git('win', 'rev-parse', 'HEAD').trim(), commit);
  assert.equal(s.git('win', 'log', '-1', '--format=%s').trim(), '主控提交');
  // 只在本机：仓库没有任何远程，也没有推送
  assert.equal(s.git('win', 'remote').trim(), '');
  assert.match(s.job('win').log, /操作者 claude：提交/);

  const [rc, rr] = await s.act({ id: 'win', action: 'revert' }, 'mcp');
  assert.equal(rc, 200, rr.error);
  assert.ok(s.job('win').reverted);
  assert.equal(fs.readFileSync(path.join(s.dir, 'win', 'text'), 'utf8'), 'before\n');
  assert.match(s.job('win').log, /Claude 按你的话撤销了这次改动/);
  assert.match(s.job('win').log, /操作者 claude：撤回/);

  const rows = s.audits().filter(x => x.id === 'win');
  assert.deepEqual(rows.map(x => [x.who, x.act]), [['you', '批准并合并'], ['claude', '提交到 git'], ['claude', '撤销已合并的改动']]);
  const [, sum] = await s.f.handle('/flow/summary', 'GET', new URLSearchParams(), null, 'console');
  const notice = sum.needs.find(n => n.kind === 'notice' && /Claude/.test(n.title));
  assert.ok(notice, '应开一张告知卡给手机和窗口看');
  assert.match(notice.title, /Claude 撤回了一单/);
});

test('不是窗口批准的单（自动合并 / 流程 / 手机 / 主控批的、批准后补丁变了）：MCP 撤回和提交都被拒', async t => {
  const s = setup(t, [{ id: 'auto', status: 'applied' }, { id: 'stale', status: 'applied', windowApproved: 'stale' }, { id: 'wait', status: 'awaiting' }]);
  for (const id of ['auto', 'stale']) {
    for (const action of ['commit', 'revert']) {
      const [no, err] = await s.act({ id, action, msg: '不该提交', sha256: s.sha(id) }, 'mcp');
      assert.equal(no, 403, id + ' ' + action);
      assert.match(err.error, /控制台窗口批准合入过的单/);
    }
    assert.equal(s.job(id).commit, undefined);
    assert.equal(s.job(id).reverted, undefined);
    assert.equal(fs.readFileSync(path.join(s.dir, id, 'text'), 'utf8'), 'after\n');
  }
  // 主控批准时顺便提交也回窗口：批准本身都不发生
  const [no, err] = await s.act({ id: 'wait', action: 'approve', sha256: s.sha('wait'), commit: '顺便提交' }, 'mcp');
  assert.equal(no, 403);
  assert.match(err.error, /控制台窗口批准合入后/);
  assert.equal(s.job('wait').status, 'awaiting');
  // 窗口照旧能对自动合并的单本机撤销（行为不变）
  const [ok, r] = await s.act({ id: 'auto', action: 'revert' }, 'console');
  assert.equal(ok, 200, r.error);
  assert.equal(fs.readFileSync(path.join(s.dir, 'auto', 'text'), 'utf8'), 'before\n');
});
