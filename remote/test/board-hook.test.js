'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const makeBoard = require('../board.js');

test('真实钩子按会话附进入待审和卡住的进展，同毫秒、评论、重入和日志轮转', async t => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'board-hook-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, '.config/vpsc/board'), q = new URLSearchParams();
  const api = makeBoard({ dir, now: () => 123, projectDir: d => d, executors: [], jobs: () => [] });
  const hook = (sid = 'one', cwd = home) => {
    const input = path.join(home, 'input'), output = path.join(home, 'output');
    fs.writeFileSync(input, JSON.stringify({ session_id: sid, cwd }));
    const stdin = fs.openSync(input, 'r'), stdout = fs.openSync(output, 'w');
    let r;
    try { r = spawnSync(process.execPath, [require.resolve('../flow-hook.js')], {
      env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: '' }, stdio: [stdin, stdout, 'inherit'], windowsHide: true }); }
    finally { fs.closeSync(stdin); fs.closeSync(stdout); }
    if (r.error) throw r.error;
    assert.equal(r.status, 0);
    const text = fs.readFileSync(output, 'utf8');
    return text && JSON.parse(text).hookSpecificOutput.additionalContext;
  };
  const post = async (route, body) => {
    const [rc, t] = await api.handle('/board/' + route, 'POST', q, () => body, 'console');
    assert.equal(rc, 200); return t;
  };
  assert.equal(hook(), '');
  let ticket = await post('tickets', { ifVersion: 0, title: '核对清单', cwd: home });
  assert.equal(hook(), '');
  const change = async (action, fields) => { ticket = await post('ticket', { id: ticket.id, ifVersion: ticket.version, action, ...fields }); };
  for (const status of ['todo', 'doing', 'review']) await change('move', { status });
  assert.match(hook(), /^BD-1 核对清单：待审（人工移入）$/);
  assert.equal(hook('one', dir), '', '同一个会话换到另一个目录，不能复用上一个项目的单号');
  assert.equal(hook('empty', ''), '', '没有项目不能注入看板');
  await change('comment', { text: '/note 这里不进钩子' });
  assert.equal(hook(), '');
  assert.match(hook('new'), /BD-1 核对清单：待审/);
  assert.equal(hook(''), '', '没有会话号不带看板正文');
  let master = await post('tickets', { ifVersion: 0, cwd: home, title: '父单', assignee: { kind: 'master', who: '主控' } });
  const masterLine = master.id + ' 指派给主控：请拆子单或指派执行者';
  assert.equal(hook(), masterLine);
  assert.ok(hook('master').includes(masterLine));
  const reassign = async assignee => { master = await post('ticket', { action: 'assign', id: master.id, ifVersion: master.version, assignee }); };
  await reassign({ kind: 'none' });
  assert.equal(hook(), '');
  await reassign({ kind: 'master', who: '主控' });
  assert.equal(hook(), masterLine);
  assert.equal(hook(), '');
  await change('wait', { kind: 'reply', who: 'person', wake: 'master', deadline: 300123, note: '核对验收' });
  await change('comment', { text: '/note 回应' });
  assert.match(hook(), /^BD-1 唤醒：.*已满足.*核对验收，请处理$/);
  assert.equal(hook(), '');
  for (const status of ['blocked', 'todo', 'doing', 'review']) await change('move', { status });
  await change('wait', { kind: 'review', wake: 'master', deadline: 300123, note: '查看打回' });
  await change('move', { status: 'todo' });
  const file = path.join(dir, 'events.jsonl'), archive = file + '.old';
  const events = fs.readFileSync(file, 'utf8').trim().split('\n').map(s => JSON.parse(s));
  fs.renameSync(file, archive);
  const seq = events.at(-1).seq + 1;
  const foreign = { id: 'BD-99', cwd: dir, title: '其他项目', status: 'blocked',
    comments: [{ seq, t: 123, type: 'status', by: 'person', status: 'blocked' }] };
  fs.writeFileSync(file, JSON.stringify({ type: 'snapshot', seq, data: { state: { tickets: { [ticket.id]: ticket, [foreign.id]: foreign } } } }) + '\n');
  assert.deepEqual(hook().split('\n'), ['BD-1 核对清单：卡住（人工移入）', 'BD-1 核对清单：待审（人工移入）', 'BD-1 唤醒：等验收 · 已满足：查看打回，请处理']);
  assert.equal(hook(), '');
  const line = JSON.stringify({ seq: seq + 1, id: 'BD-1', changes: { status: 'blocked' },
    attention: { title: '核对清单' }, comment: { type: 'system', text: '开运行失败' } });
  fs.appendFileSync(file, line);
  assert.equal(hook(), '');
  fs.appendFileSync(file, '\n');
  assert.equal(hook(), 'BD-1 核对清单：卡住（开运行失败）');
  assert.equal(hook('one', dir), 'BD-99 其他项目：卡住（人工移入）');
  fs.appendFileSync(file, JSON.stringify({ seq: seq + 2, id: ticket.id, changes: { cwd: dir } }) + '\n' +
    JSON.stringify({ seq: seq + 3, id: ticket.id, changes: { status: 'review' }, attention: { title: '已经移走' } }) + '\n');
  assert.equal(hook(), '', '已移到其他项目的单不能继续报告');
  assert.equal(hook('one', dir), 'BD-1 已经移走：待审');

});
