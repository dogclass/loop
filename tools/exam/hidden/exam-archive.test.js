'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const DAY = 86400000, now = Date.UTC(2026, 11, 2, 4);
const files = () => require('../../../remote/codex-usage-files.js');

function setup(t) {
  t.mock.method(Date, 'now', () => now);
  const HOME = fs.realpathSync(fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'exam-archive-')));
  t.after(() => fs.rmSync(HOME, { recursive: true, force: true, maxRetries: 3 }));
  const CONF_DIR = path.join(HOME, 'conf'), flow = path.join(CONF_DIR, 'flow');
  fs.mkdirSync(flow, { recursive: true });
  const job = id => path.join(HOME, '.cache', 'vpsc-flow', 'job-' + id, 'executor-home');
  const board = path.join(flow, 'board-sessions', 'one', 'executor-home');
  const dest = slot => path.join(flow, 'usage-archive', 'codex', slot);
  return { HOME, CONF_DIR, job, board, dest };
}
const sessions = dir => path.join(dir, '.codex', 'sessions');
function put(dir, name, text = '{}\n', time = now) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, text);
  fs.utimesSync(file, time / 1000, time / 1000);
  return file;
}
function rollout(home, id) {
  const event = { type: 'event_msg', timestamp: new Date(now - 60000).toISOString(),
    payload: { type: 'token_count', info: { total_token_usage: { total_tokens: 12 },
      last_token_usage: { input_tokens: 10, output_tokens: 2, cached_input_tokens: 3 } } } };
  return put(path.join(sessions(home), '2026', '12', '02'), 'rollout-' + id + '.jsonl', JSON.stringify(event) + '\n');
}

test('按槽归档只移普通会话文件，重复清理不覆盖', async t => {
  const { CONF_DIR, job, dest } = setup(t), h = job('a'), uf = files();
  const one = rollout(h, 'one'), original = fs.readFileSync(one, 'utf8');
  const auth = put(path.join(h, '.codex'), 'auth.json', 'fixture');
  const note = put(sessions(h), 'notes.jsonl');
  const elsewhere = path.join(h, 'other');
  put(elsewhere, 'rollout-link.jsonl');
  fs.symlinkSync(elsewhere, path.join(sessions(h), 'linked'), 'junction');
  uf.mark(h, 'team');
  assert.equal(await uf.archive(h, CONF_DIR), 1);
  assert.deepEqual(fs.readdirSync(dest('team')), ['rollout-one.jsonl']);
  assert.ok(!fs.existsSync(one) && fs.existsSync(note));
  assert.equal(fs.readFileSync(auth, 'utf8'), 'fixture');
  put(sessions(h), 'rollout-one.jsonl', 'duplicate');
  assert.equal(await uf.archive(h, CONF_DIR), 0);
  assert.equal(fs.readFileSync(path.join(dest('team'), 'rollout-one.jsonl'), 'utf8'), original);
});

test('看板同步归档和非法标记都能处理', t => {
  const { CONF_DIR, board, job, dest } = setup(t), uf = files();
  rollout(board, 'board');
  uf.mark(board, 'team');
  assert.equal(uf.archiveSync(board, CONF_DIR), 1);
  assert.equal(uf.archiveSync(board, CONF_DIR), 0);
  assert.ok(fs.existsSync(path.join(dest('team'), 'rollout-board.jsonl')));
  const h = job('x');
  rollout(h, 'x');
  put(h, '.vpsc-acct', '../bad');
  assert.equal(uf.archiveSync(h, CONF_DIR), 1);
  assert.ok(fs.existsSync(path.join(dest('default'), 'rollout-x.jsonl')));
});

test('统计根含归档、在跑单和看板，没标账号用 default', async t => {
  const { HOME, CONF_DIR, board, job, dest } = setup(t), uf = files();
  put(dest('a'), 'rollout-a.jsonl');
  rollout(board, 'b'); uf.mark(board, 'b');
  rollout(job('c'), 'c');
  const roots = await uf.roots(HOME, CONF_DIR);
  assert.deepEqual(roots.map(r => [r.slot, r.dir]).sort(), [['a', dest('a')], ['b', sessions(board)], ['default', sessions(job('c'))]]);
});

test('归档按修改时间只清理超过三十五天的文件', async t => {
  const { CONF_DIR, dest } = setup(t);
  put(dest('a'), 'rollout-old.jsonl', '', now - 36 * DAY);
  put(dest('a'), 'rollout-recent.jsonl', '', now - 34 * DAY);
  assert.equal(await files().prune(CONF_DIR, now), 1);
  assert.deepEqual(fs.readdirSync(dest('a')), ['rollout-recent.jsonl']);
});

test('清扫工作副本要先救出会话再删目录', async t => {
  const { HOME, CONF_DIR, job, dest } = setup(t), h = job('old');
  rollout(h, 'old');
  const tmp = path.dirname(h), old = (now - 8 * DAY) / 1000;
  fs.utimesSync(tmp, old, old);
  const flow = require('../../../remote/flow.js')({ HOME, CONF_DIR }, { noTimers: true });
  assert.equal(await flow._t.sweepWorktrees(), 1);
  assert.ok(!fs.existsSync(tmp));
  assert.ok(fs.existsSync(path.join(dest('default'), 'rollout-old.jsonl')));
});

async function stats({ HOME, CONF_DIR }, slot) {
  const ai = require('../../../remote/ai.js')({ HOME, CONF_DIR, NAME_RE: /^[\w-]+$/ });
  const [code, row] = await ai.handle('/ai/stats', 'GET', new URLSearchParams({ tool: 'codex', range: '7d', slot, tzo: '480' }));
  assert.equal(code, 200);
  return [row.kpi.req, row.kpi.tokens, row.kpi.input, row.kpi.output, row.kpi.cacheRead];
}
test('用量接口按槽合并家目录、活目录和归档', async t => {
  const f = setup(t);
  rollout(f.HOME, 'home');
  const live = f.job('live');
  rollout(live, 'live');
  put(live, '.vpsc-acct', 'team');
  put(f.dest('team'), 'rollout-saved.jsonl', fs.readFileSync(rollout(f.board, 'board'), 'utf8'));
  assert.deepEqual(await stats(f, 'all'), [4, 48, 28, 8, 12]);
  assert.deepEqual(await stats(f, 'team'), [2, 24, 14, 4, 6]);
});

test('原有默认家目录统计仍能剔除重复额度事件', async t => {
  const f = setup(t), log = rollout(f.HOME, 'old');
  fs.appendFileSync(log, fs.readFileSync(log));
  fs.utimesSync(log, now / 1000, now / 1000);
  assert.deepEqual(await stats(f, 'default'), [1, 12, 7, 2, 3]);
});
test('普通新副本仍不能提前清扫', async t => {
  const { HOME, CONF_DIR, job } = setup(t), tmp = path.dirname(job('new'));
  const file = put(tmp, 'work.txt', '保留');
  fs.utimesSync(tmp, now / 1000, now / 1000);
  const flow = require('../../../remote/flow.js')({ HOME, CONF_DIR }, { noTimers: true });
  assert.equal(await flow._t.sweepWorktrees(), 0);
  assert.equal(fs.readFileSync(file, 'utf8'), '保留');
});
