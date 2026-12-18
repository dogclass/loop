'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('空仓库连续两次不带 since，拉到数据后按 updated_at 续拉', async t => {
  const conf = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'exam-issues-'));
  const repo = 'team/demo', dir = path.join(conf, 'board'), calls = [], issues = [];
  fs.writeFileSync(path.join(conf, 'idle-sources.json'), JSON.stringify({
    repos: [{ repo, cwd: conf, sync: { enabled: true, importLabel: '' } }], tokens: { team: 'fixture_board_private' }
  }));
  let now = Date.UTC(2026, 9, 2);
  const board = require('../../../remote/board.js')({ dir, projectDir: path.normalize, executors: ['codex'], jobs: () => [], now: () => now,
    request: async url => {
      if (url.pathname.endsWith('/issues')) calls.push(Object.fromEntries(url.searchParams));
      return { ok: true, status: 200, headers: new Headers(), json: async () => [...issues] };
    } });
  t.after(async () => { await board.close(); fs.rmSync(conf, { recursive: true, force: true }); });
  const cursor = () => JSON.parse(fs.readFileSync(path.join(dir, 'github.json')))[repo].since;
  for (let i = 0; i < 2; i++) {
    await board.maintain();
    assert.equal(calls[i].since, undefined);
    assert.equal(cursor(), '');
    now += 180000;
  }
  const stamp = new Date(now).toISOString();
  issues.push({ number: 7, state: 'open', title: 'issue', labels: [], updated_at: stamp,
    body: '', repository_url: 'https://api.github.com/repos/' + repo });
  issues.push({ ...issues[0], number: 8, updated_at: new Date(now - 60000).toISOString() });
  await board.maintain();
  assert.equal(calls[2].since, undefined);
  assert.equal(cursor(), stamp);
  now += 180000; await board.maintain();
  assert.equal(calls[3].since, stamp);
  assert.deepEqual([calls[3].state, calls[3].sort, calls[3].direction], ['all', 'updated', 'asc']);
});
