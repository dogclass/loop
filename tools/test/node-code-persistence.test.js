'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createNodeCodeSessions } = require('../../local/node-code-session.js');

const spec = {
  sessionId: 'cs1234567890', turnN: 1, seq: 1, project: 'demo', subdir: '',
  executor: 'claude', model: '', effort: '', slot: 'default', permMode: 'ask',
  prompt: '只跑一次', sid: '', expectResume: false, sessionAllows: [], todos: [],
};

function setup(t, raw) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-dedup-'));
  const file = path.join(dir, 'code-dedup.json'), posted = [];
  if (raw !== undefined) fs.writeFileSync(file, raw);
  const runner = createNodeCodeSessions({ dir, owner: dir, post: async (route, b) => { posted.push({ route, ...b }); } });
  t.after(async () => { await runner.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  t.mock.method(runner._t.driver, 'cancelContextProbe', () => assert.fail('去重状态未确认，不能交给执行者'));
  return { runner, file, posted };
}

test('R1211-B2 去重文件损坏时保留原文件，拒收新轮次并明确告知控制面', t => {
  for (const raw of ['{', 'null', '{}', '{"keys":[null]}', '{"keys":["坏记录"]}']) {
    const { runner, file, posted } = setup(t, raw);
    runner.startTurn(spec, {});
    assert.equal(runner._t.active.size, 0);
    assert.equal(posted[0].route, 'result');
    assert.equal(posted[0].status, 'failed');
    assert.match(posted[0].errText, /去重.*(读取|损坏|检查)/);
    assert.equal(fs.readFileSync(file, 'utf8'), raw);
  }
});
test('R1211-B2 去重写入或同步失败不启动，不污染已记录的内存序号', t => {
  const saved = '{"keys":["cs1234567890:1:2"]}';
  for (const op of ['renameSync', 'fsyncSync']) {
    const { runner, file, posted } = setup(t, saved);
    const mock = t.mock.method(fs, op, () => { throw Error('模拟写入失败'); });
    runner.startTurn(spec, {});
    mock.mock.restore();
    assert.equal(runner._t.active.size, 0);
    assert.deepEqual([...runner._t.dedupSet], ['cs1234567890:1:2']);
    assert.match(posted[0].errText, /去重.*写入/);
    assert.equal(fs.readFileSync(file, 'utf8'), saved);
    runner.startTurn({ ...spec, seq: 2 }, {});
    assert.match(posted[1].errText, /已经领过/);
  }
});
test('R1211-B2 首次记录在执行前持久化，滚动到 500 项，重启后仍拒绝重复执行', t => {
  const keys = Array.from({ length: 500 }, (_, i) => 'cs1234567890:2:' + (i + 1));
  const { runner, file } = setup(t, JSON.stringify({ keys }));
  const started = Error('已到达执行边界');
  runner._t.driver.cancelContextProbe.mock.mockImplementation(() => {
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).keys, [...keys.slice(1), 'cs1234567890:1:1']);
    throw started;
  });
  assert.throws(() => runner.startTurn(spec, {}), e => e === started);
  const next = setup(t, fs.readFileSync(file, 'utf8'));
  next.runner.startTurn(spec, {});
  assert.match(next.posted[0].errText, /已经领过/);
});

test('R1211-P3 断网时按条数和字节限队列，重连仍收到审批、问答、完成结果，序号递增', async t => {
  const proto = require('../../remote/node-proto.js');
  for (const text of ['短', '长'.repeat(60000)]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-queue-'));
    const dir = path.join(root, 'state'), project = path.join(root, 'project');
    fs.mkdirSync(dir); fs.mkdirSync(project);
    let online = false, accept, resume;
    const delivered = [], results = [];
    const ready = new Promise(r => { accept = r; });
    const paused = new Promise(r => { resume = r; });
    const runner = createNodeCodeSessions({ dir, owner: root, gitBin: 'unused', post: async (route, payload) => {
      if (!online) throw Error('离线');
      if (route === 'events') { proto.checkCodeEvents(payload); delivered.push(...payload.items); }
      if (route === 'result') results.push(payload);
    } });
    t.after(async () => { await runner.stop(); fs.rmSync(root, { recursive: true, force: true }); });
    const d = runner._t.driver;
    t.mock.method(require('../../remote/code-view.js'), 'isGitRepo', async () => false);
    t.mock.method(d, 'ensurePermProbed', async () => {});
    t.mock.method(d, 'validatePermMode', () => ({ cap: {} }));
    t.mock.method(d, 'runTurn', async ctx => { accept(ctx); await paused; return {}; });
    runner.startTurn(spec, { projects: [{ id: spec.project, path: project }] });
    const ctx = await ready, entry = runner._t.active.get(spec.sessionId);
    ctx.onSid('keep');
    await runner.flush();
    for (let i = 0; i < (text.length > 100 ? 30 : 5000); i++) ctx.onText(text);
    const approval = ctx.requestApproval({ tool: 'Read' });
    const question = ctx.requestQuestion([{ question: '继续吗' }]);
    assert.ok(entry.events.length <= 1024);
    assert.ok(Buffer.byteLength(JSON.stringify(entry.events)) < 2 * 1024 * 1024);
    assert.equal(runner._t.pendingApprovals.size, 1);
    assert.equal(runner._t.pendingQuestions.size, 1);
    await runner.flush();
    online = true;
    await runner.flush();
    assert.equal(delivered[0].sid, 'keep');
    assert.equal(delivered.filter(i => /省略/.test(i.text)).length, 1);
    const card = delivered.find(i => i.op === 'approval').approval;
    const q = delivered.find(i => i.op === 'question').question;
    runner.applyDecisions([{ ...spec, kind: 'approval', id: card.aid, decision: 'reject' },
      { ...spec, kind: 'question', id: q.qid, cancelled: true }]);
    assert.equal((await approval).decision, 'reject');
    assert.equal((await question).cancelled, true);
    ctx.onText('已恢复');
    resume();
    await entry.task;
    assert.ok(delivered.every((x, i) => !i || x.evSeq > delivered[i-1].evSeq));
    assert.deepEqual(delivered.slice(-3).map(i => i.op), ['approval_done', 'question_done', 'text']);
    assert.equal(delivered.at(-1).text, '已恢复');
    assert.equal(results[0].status, 'completed');
    assert.equal(runner._t.active.size, 0);
  }
});
