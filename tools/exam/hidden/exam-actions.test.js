'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('读不了 checks 时按提交等 Actions，只报失败的 job', async t => {
  const conf = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'exam-ci-'));
  const repo = 'team/demo', dir = path.join(conf, 'board'), sha = 'ab'.repeat(20);
  fs.writeFileSync(path.join(conf, 'idle-sources.json'), JSON.stringify({
    repos: [{ repo, cwd: conf, sync: { enabled: true, importLabel: '' } }], tokens: { team: 'fixture_board_private' }
  }));
  let now = Date.UTC(2026, 9, 2), runs = [];
  const response = data => ({ ok: true, status: 200, headers: new Headers(), json: async () => data });
  const board = require('../../../remote/board.js')({ dir, projectDir: path.normalize, executors: ['codex'], jobs: () => [], now: () => now,
    request: async url => {
      if (url.pathname.endsWith('/check-runs')) return { ok: false, status: 403,
        headers: new Headers({ 'x-accepted-github-permissions': 'checks=read' }), json: async () => ({}) };
      if (url.pathname.endsWith('/actions/runs')) {
        assert.equal(url.searchParams.get('head_sha'), sha);
        return response({ workflow_runs: runs, total_count: runs.length });
      }
      if (url.pathname.endsWith('/actions/runs/11/jobs')) return response({ jobs: [
        { name: 'test (ubuntu, 22)', status: 'completed', conclusion: 'success' },
        { name: 'test (windows, 18)', status: 'completed', conclusion: 'failure' }] });
      return response([]);
    } });
  t.after(async () => { await board.close(); fs.rmSync(conf, { recursive: true, force: true }); });
  const call = async (route, body, id) => {
    const [code, r] = await board.handle('/board/' + route, body ? 'POST' : 'GET',
      new URLSearchParams(id ? { id } : {}), () => body, body?.action ? 'mcp' : 'console');
    assert.equal(code, 200, r.error); return r;
  };
  const a = await call('tickets', { title: '等 CI', cwd: conf, ifVersion: 0 });
  const ticket = () => call('ticket', null, a.id);
  await call('ticket', { id: a.id, ifVersion: (await ticket()).version, action: 'wait', kind: 'ci', repo, sha, deadline: now + 1800000, wake: 'person' });
  for (const state of ['empty', 'in_progress', 'completed']) {
    if (state !== 'empty') runs = [{ id: 11, name: '检查', status: state, conclusion: state === 'completed' ? 'failure' : null }];
    now += 180000; await board.maintain();
    if (state !== 'completed') {
      assert.equal((await ticket()).wakes[0].status, 'waiting');
      assert.equal((await call('github')).repos[0].lastError, '');
    }
  }
  const result = await ticket();
  assert.equal(result.wakes[0].reason, 'met');
  assert.ok(result.personWake.includes('CI 没过：test (windows, 18)'));
  assert.ok(!result.personWake.includes('ubuntu'));
});
