'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loopData = require('../loopdata.js');
const { repoKey } = require('../flow-repo.js');
const verify = require('../flow-verify.js');
const platform = require('../platform/index.js');
const { testWindow } = require('./fixtures/window.js');
const { fixtureResult } = require('./helpers/fake-node.js');

const start = Date.UTC(2026, 11, 31, 15, 59, 59);
const input = (extra = {}) => ({
  id: 'private-id', mode: 'write', cwd: '/home/alice/private-repo', prompt: '原提示里的秘密', files: [{ path: 'private-file.js' }],
  title: '私密标题', patch: '补丁原文', account: 'alice' + '@' + 'example.invalid', useAcc: 'ou_private', executor: 'codex', model: 'gpt-5-codex',
  pick: { cls: 'write|job|重构|private-repo', level: 'heavy', why: '理由原文' }, status: 'applied', round: 1,
  startedAt: start - 12000, endedAt: start - 4000, verifyBaseMs: 1000, execMs: 5400, seenAt: start - 2000, appliedAt: start,
  verifyResult: { code: 0, out: '验收日志' }, answer: '执行者原话\n根因类别：logic', tok: { in: 0, out: 52, cached: 5, text: '不可见' },
  ledgerCost: 0.05, ...extra
});
function temp(t, beforeCleanup) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-loopdata-')));
  t.after(async () => {
    beforeCleanup?.();
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  return dir;
}
function fixture(t, options = {}) {
  const CONF_DIR = temp(t), dir = path.join(CONF_DIR, 'loopdata'), cfg = {};
  let time = start;
  const open = () => loopData({ CONF_DIR, getCfg: () => cfg, now: () => time, ...options });
  return { dir, cfg, open, set: t => { time = t; }, logs: () => fs.readdirSync(dir).filter(f => f.endsWith('.jsonl')).sort(),
    text: (month = '2026-12') => fs.readFileSync(path.join(dir, month + '.jsonl'), 'utf8') };
}

test('默认关，只有布尔 true 能开；关闭、考试、未决单都不写，首次导出和删除也不创建目录或盐', async t => {
  let called = 0;
  const f = fixture(t, { context: () => { called++; } }), data = f.open();
  assert.equal(data.enabled(), false);
  data.job(input());
  for (const v of ['true', 1, {}, null, false]) { f.cfg.loopData = v; data.job(input()); }
  assert.deepEqual(await data.exportRows(), []);
  data.clear();
  f.cfg.loopData = true;
  for (const status of ['running', 'awaiting', 'applying', 'batched']) data.job(input({ status }));
  data.job(input({ exam: true }));
  assert.equal(called, 0);
  assert.equal(fs.existsSync(f.dir), false);
  data.job(input());
  const first = f.text();
  f.cfg.loopData = false;
  data.job(input({ status: 'failed' }));
  assert.equal(f.text(), first);
  assert.equal((await data.exportRows()).length, 1);
});

test('落盘只保留 v1 白名单，去掉 cls 里的项目名，盐仅本机持有且跨重启稳定', async t => {
  const f = fixture(t), other = fixture(t);
  f.cfg.loopData = other.cfg.loopData = true;
  const j = input({ source: '无效来源', repo: 'private-repo', rootCause: 'security', gateway: { amount: 0.36, account: 'ou_private' } });
  f.open().job(j);
  const row = JSON.parse(f.text());
  assert.match(row.repo, /^[a-f0-9]{12}$/);
  assert.deepEqual(row, { v: 1, t: start, repo: row.repo, source: 'manual', cls: 'write|job|重构', level: 'heavy',
    executor: 'codex', model: 'gpt-5-codex', rootCause: 'unknown', result: 'pass', reworks: 0,
    secs: 7, execSecs: 5, userSecs: 2, tokIn: 0, tokOut: 52, cost: 0.36, currency: 'CNY' });
  const data = f.open();
  data.job(input());
  data.job(input({ cwd: '/home/alice/some-other-repo', model: 'deepseek/deepseek-v4-pro' }));
  other.open().job(input());
  const rows = await data.exportRows();
  assert.equal(rows[1].repo, row.repo);
  assert.equal(rows[1].currency, 'USD');
  assert.equal(rows[2].model, 'deepseek/deepseek-v4-pro');
  assert.notEqual(rows[2].repo, row.repo);
  assert.notEqual(JSON.parse(other.text()).repo, row.repo);
  const salt = platform.privateRead(path.join(f.dir, 'salt'));
  assert.match(salt, /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(rows).includes(salt));
  assert.equal(platform.privateRead(path.join(f.dir, '2026-12.jsonl')), f.text());
  assert.doesNotMatch(f.text(), /alice|private|提示|不可见|路径|原文|私密|执行者原话|验收日志|some-other/);
});

test('把路径、任意别名、文件名、凭证和自由文本塞进白名单字段也不会原样保存或导出', async t => {
  let kind;
  const f = fixture(t, { context: () => ({ ticket: { source: 'signal', signal: { kind, summary: '私密摘要' } } }) });
  const data = f.open();
  f.cfg.loopData = true;
  for (kind of ['very-private', 'C:\\Users\\alice\\p', '/home/alice/p', 'secret.txt', 'work/repo', 'ou_alice',
    'gpt-5-mysecret', 'deepseek/my-branch', 'patrol:secret', 'sk-key', 'Alice 发的私密提示', ['gpt-5'], { raw: '私密摘要' }]) {
    data.job(input({ level: kind, executor: kind, model: kind, pick: { cls: kind }, tok: { in: kind, out: kind }, ledgerCost: kind }));
  }
  const rows = f.text().trim().split('\n').map(JSON.parse);
  assert.equal(rows.length, 13);
  for (const row of rows) {
    assert.equal(row.source, 'signal');
    assert.equal(row.cls, 'write|job|改');
    for (const k of ['model', 'level', 'executor']) assert.equal(row[k], 'unknown');
    for (const k of ['signalKind', 'tokIn', 'tokOut', 'cost', 'currency']) assert.ok(!(k in row));
  }
  assert.doesNotMatch(f.text(), /private|secret|branch|ou_|alice|私密|sk-key|patrol:/i);
  assert.deepEqual(await data.exportRows(), rows);
});

test('返工提示和解析共用根因词表，只接受完整的一行；环境类直接记 env，首轮不猜', async t => {
  const failed = { code: 1, out: 'bad' }, env = { code: 127, out: 'command not found' };
  const prompt = verify.retryPrompt('npm test', failed, [], true);
  assert.match(prompt, /教训：.*\n.*根因类别：/);
  for (const word of ['env', 'logic', 'spec', 'test', 'dep', 'config', 'perf', 'security', 'ui', 'other', 'unknown']) {
    assert.ok(prompt.includes(word));
    assert.equal(loopData.parseRootCause('修好了\r\n根因类别：' + word + '\r\n提交信息：修复问题'), word);
  }
  assert.equal(loopData.parseRootCause('- **根因类别**: ui  '), 'ui');
  for (const s of [null, 1, '缺失', '根因类别：', '根因类别：Logic', '根因类别：bug', '说明根因类别：spec', '根因类别：logic（额外说明）', '根因类别：test\n根因类别：bad'])
    assert.equal(loopData.parseRootCause(s), 'unknown');
  assert.doesNotMatch(verify.retryPrompt('npm test', failed), /根因类别/);
  for (const fail of [env, { ...failed, timeout: true }, { ...failed, locked: true }])
    assert.doesNotMatch(verify.retryPrompt('npm test', fail, [], true), /根因类别/);
  const f = fixture(t, { context: j => j.ledgerParent && { previous: { verify: 'npm test', verifyResult: failed } } });
  const data = f.open();
  f.cfg.loopData = true;
  for (const j of [input(), input({ round: 2, lastFailedVerify: 'bad' }),
    input({ round: 2, lastFailedVerify: '', answer: '根因类别：无效' }),
    input({ verify: 'npm test', ledgerStep: 'rework', ledgerParent: 'prior', answer: '根因类别：dep' }),
    input({ status: 'failed', verifyResult: env }), input({ status: 'failed', triage: 'env' }),
    input({ status: 'failed', redResults: [env] }), input({ status: 'failed', verifyResult: failed })]) data.job(j);
  const rows = await data.exportRows();
  assert.deepEqual(rows.map(r => r.rootCause), ['unknown', 'logic', 'unknown', 'dep', 'env', 'env', 'env', 'unknown']);
  assert.deepEqual(rows.map(r => r.reworks), [0, 1, 1, 1, 0, 0, 0, 0]);
});

test('只信结构化入口，信号优先于看板默认的定时入口；每个最终结果只记一次', async t => {
  const f = fixture(t, { context: j => ({ ticket: j.ticket }) }), data = f.open();
  f.cfg.loopData = true;
  for (const j of [input({ status: 'done', entry: 'schedule', ticket: { source: 'signal', signal: { kind: 'patrol:fail' } } }),
    input({ status: 'failed', from: 'schedule' }), input({ status: 'rejected', via: '手机' }),
    input({ status: 'cancelled', entry: 'feishu' }), input({ status: 'conflict', entry: 'schedule', ticket: { source: 'page' } })]) {
    data.job(j); data.job(j);
  }
  const rows = await data.exportRows();
  assert.deepEqual(rows.map(r => r.source), ['signal', 'schedule', 'phone', 'feishu', 'manual']);
  assert.equal(rows[0].signalKind, 'patrol:fail');
  assert.deepEqual(rows.map(r => r.result), ['pass', 'fail', 'rejected', 'cancelled', 'fail']);
});

test('关着时结束的单不补录，重启不重复记已收尾的单，待批和中断的单仍可收尾', async t => {
  const f = fixture(t), data = f.open(), old = input({ status: 'conflict' });
  data.job(old);
  f.cfg.loopData = true;
  old.status = 'applied';
  data.job(old);
  assert.equal(fs.existsSync(f.dir), false);
  const conflict = input({ status: 'conflict' }), pending = input({ status: 'awaiting' }), running = input({ status: 'running', endedAt: 0 });
  data.job(conflict);
  const reopened = f.open();
  reopened.restore([old, conflict, pending, running]);
  for (const j of [old, conflict, pending]) {
    j.status = 'rejected';
    reopened.job(j);
  }
  running.status = 'failed';
  reopened.job(running);
  assert.deepEqual((await reopened.exportRows()).map(r => r.result), ['fail', 'rejected', 'fail']);
});

test('北京时间跨年换月，保留当月及之前 11 个月；停用时也清过期文件，不动旁边的文件', async t => {
  const f = fixture(t), data = f.open();
  f.cfg.loopData = true;
  data.job(input());
  f.set(start + 1000); data.job(input());
  assert.deepEqual(f.logs(), ['2026-12.jsonl', '2027-01.jsonl']);
  fs.writeFileSync(path.join(f.dir, '2020-13.jsonl'), '保留');
  fs.writeFileSync(path.join(f.dir, '2020-01.jsonl.bak'), '保留');
  for (let i = 1; i < 11; i++) {
    f.set(Date.UTC(2027, i, 1)); data.job(input());
  }
  assert.equal((await data.exportRows()).length, 12);
  f.set(Date.UTC(2027, 11, 1)); data.job(input());
  const rows = await data.exportRows();
  assert.equal(rows.length, 12);
  assert.equal(rows[0].t, start + 1000);
  assert.equal(fs.existsSync(path.join(f.dir, '2026-12.jsonl')), false);
  f.cfg.loopData = false;
  f.set(Date.UTC(2028, 0, 1)); f.open();
  assert.equal(fs.existsSync(path.join(f.dir, '2027-01.jsonl')), false);
  assert.equal((await data.exportRows()).length, 11);
  data.clear(); data.clear();
  assert.deepEqual(await data.exportRows(), []);
  assert.deepEqual(fs.readdirSync(f.dir).sort(), ['2020-01.jsonl.bak', '2020-13.jsonl']);
});

test('导出再次筛字段，拒绝损坏行，全部删除后不带回旧记录', async t => {
  const f = fixture(t), data = f.open();
  f.cfg.loopData = true;
  data.job(input());
  const row = JSON.parse(f.text());
  fs.appendFileSync(path.join(f.dir, '2026-12.jsonl'), 'broken\n' + JSON.stringify({ ...row, model: '/private/path', cwd: 'private', prompt: '私密文本' }) +
    '\n' + JSON.stringify({ ...row, repo: 'private' }) + '\n');
  assert.deepEqual(await data.exportRows(), [row, { ...row, model: 'unknown' }]);
  assert.match(data.status().warning, /跳过/);
  data.clear();
  assert.equal(data.enabled(), true);
  assert.deepEqual(await data.exportRows(), []);
  data.job(input());
  const [fresh] = await data.exportRows();
  assert.notEqual(fresh.repo, row.repo);
});

test('写到半行中断不会影响下一单，记录文件不能借链接往别处追加', async t => {
  const f = fixture(t), data = f.open();
  f.cfg.loopData = true;
  data.job(input());
  fs.appendFileSync(path.join(f.dir, '2026-12.jsonl'), '{"v":');
  data.job(input({ status: 'failed' }));
  assert.deepEqual((await data.exportRows()).map(r => r.result), ['pass', 'fail']);
  const outside = path.join(path.dirname(f.dir), 'other');
  fs.writeFileSync(outside, '其他文件');
  fs.linkSync(outside, path.join(f.dir, '2027-01.jsonl'));
  f.set(start + 1000);
  data.job(input());
  assert.match(data.status().warning, /未能记录/);
  assert.equal(fs.readFileSync(outside, 'utf8'), '其他文件');
  await assert.rejects(data.exportRows(), /文件无效/);
});

test('本机数据不进备份，通用文件接口不能读写；存储失败不影响收尾', t => {
  const f = fixture(t), data = f.open();
  const conf = path.dirname(f.dir), proof = require('../window-proof.js'), backup = require('../backup.js');
  for (const name of ['salt', '2026-12.jsonl']) {
    assert.equal(backup.allowed('.config/vpsc/loopdata/' + name), false);
    assert.throws(() => proof.checkFeishuFile(conf, path.join(f.dir, name)), { status: 403 });
    assert.throws(() => proof.checkKeyWrite(conf, f.dir, name), { status: 403 });
  }
  assert.equal(backup.allowed('.config/vpsc/flow/ledger.jsonl'), true);
  fs.writeFileSync(f.dir, '占位');
  f.cfg.loopData = true;
  assert.doesNotThrow(() => data.job(input()));
  assert.match(data.status().warning, /未能记录/);
  assert.equal(fs.readFileSync(f.dir, 'utf8'), '占位');
});

test('uploadLoopData 固定返回 notYet，没有任何网络请求', async t => {
  const calls = [];
  for (const [target, key] of [[global, 'fetch'], [require('node:http'), 'request'], [require('node:https'), 'request'],
    [require('node:http'), 'get'], [require('node:https'), 'get'], [require('node:net').Socket.prototype, 'connect']])
    t.mock.method(target, key, () => { calls.push(key); throw Error('不允许联网'); });
  assert.deepEqual(await loopData.uploadLoopData(), { ok: false, why: 'notYet' });
  assert.deepEqual(calls, []);
});

async function controller(t, local = false) {
  let flow;
  const home = temp(t, () => flow?._t.saveNow()), conf = path.join(home, '.config/vpsc');
  const node = local ? 'local-pc' : 'worker', sign = testWindow(conf);
  const call = (p, body, source = 'console', q) => flow.handle(p, body ? 'POST' : 'GET', new URLSearchParams(q), () => body, source);
  const post = (p, body) => flow.nodes.handle(node, '/node/' + p, { v: 1, ...body });
  const detail = async id => (await call('/flow/job', null, 'console', { id }))[1];
  async function ok(...args) {
    const [code, data] = await call(...args);
    assert.equal(code, 200, data.error);
    return data;
  }
  const action = body => ok('/flow/window-action', sign(body), 'client');
  const manage = id => action({ action: 'loopdata', id });
  async function open() {
    const first = !flow;
    flow?._t.saveNow();
    flow = require('../flow.js')({ HOME: home, CONF_DIR: conf, localControl: local, edition: local ? 'loop' : 'personal' },
      { noTimers: true, offlineExecutors: true });
    flow.cfg().textModel = 'off';
    if (first) await flow.nodes.register(sign({ action: 'add', name: node, id: node }));
    await post('hello', { node, version: 'test', platform: local ? process.platform : 'linux', ...(!local && { sandboxed: 'bwrap' }), redoPrompt: true, concurrency: 1,
      requiresApproval: local, projects: [{ id: 'demo', label: '私密项目', path: home }], executors: [{ id: 'codex' }] });
  }
  async function claim(j) {
    if (j.status === 'awaiting-start') {
      const specHash = require('../node-proto.js').specHash((await detail(j.id)).start);
      await action({ action: 'node-approve', id: j.id, specHash });
    }
    const [spec] = (await post('poll', { running: [] })).jobs;
    assert.equal(spec.id, j.id);
    return spec;
  }
  async function dispatch(extra = {}) {
    return claim(await ok('/flow/jobs', { node, project: 'demo', executor: 'codex', mode: 'write', model: 'gpt-5-codex',
      verify: 'npm test', prompt: '私密任务', needs_approval: true, pre_review: false, batch: false, ...extra }));
  }
  await open();
  return { home, conf, sign, call, ok, post, open, claim, dispatch, manage, detail, get flow() { return flow; } };
}

test('只有控制台窗口可管理，签名绑定操作，开关持久化，停用仍可导出、删除', async t => {
  const c = await controller(t);
  assert.equal((await c.ok('/flow/loopdata')).enabled, false);
  const b = { action: 'loopdata', id: 'on' };
  assert.equal((await c.call('/flow/loopdata', b))[0], 403);
  assert.equal((await c.call('/flow/window-action', { ...c.sign(b), id: 'delete' }, 'client'))[0], 403);
  assert.equal((await c.call('/flow/window-action', c.sign({ ...b, id: 'upload' }), 'client'))[0], 400);
  for (const who of ['mcp', 'phone', 'feishu']) {
    assert.equal((await c.call('/flow/loopdata', null, who))[0], 403);
    assert.equal((await c.call('/flow/loopdata', c.sign(b), who))[0], 403);
  }
  assert.equal((await c.manage('on')).enabled, true);
  await c.open();
  assert.equal((await c.ok('/flow/loopdata')).enabled, true);
  assert.equal((await c.manage('off')).enabled, false);
  assert.deepEqual((await c.manage('export')).rows, []);
  assert.equal((await c.manage('delete')).enabled, false);
  assert.equal(fs.existsSync(path.join(c.conf, 'loopdata')), false);
});

test('收尾时重新检查开关，关掉后迟到的回执不写，开启后记录环境失败和取消', async t => {
  const c = await controller(t);
  await c.manage('on');
  const before = await c.dispatch({ mode: 'read', verify: '' });
  await c.manage('off');
  await c.post('result', fixtureResult(before));
  assert.equal(fs.existsSync(path.join(c.conf, 'loopdata')), false);
  await c.manage('on');
  const bad = await c.dispatch();
  await c.post('result', { id: bad.id, attempt: bad.attempt, status: 'failed', rounds: 1, answer: '根因类别：logic',
    error: '命令不存在', verifies: [{ code: 127, out: 'command not found', at: 1 }], files: [] });
  const queued = await c.ok('/flow/jobs', { node: 'worker', project: 'demo', executor: 'codex', prompt: '取消任务',
    mode: 'read', model: 'gpt-5-codex', batch: false });
  await c.ok('/flow/action', { id: queued.id, action: 'cancel' });
  const { rows } = await c.manage('export');
  assert.deepEqual(rows.map(r => [r.result, r.rootCause]), [['fail', 'env'], ['cancelled', 'unknown']]);
});

for (const local of [false, true]) test((local ? '回环本机' : 'VPS') + '派节点单，独立于原账本，仅在最终回执时记录一次返工结果', async t => {
  assert.ok(!require('../node-code.js').workerFiles().includes('remote/loopdata.js'));
  const c = await controller(t, local);
  const ledger = path.join(c.conf, 'flow/ledger.jsonl'), dir = path.join(c.conf, 'loopdata');
  const off = await c.dispatch();
  assert.doesNotMatch(off.retryPrompt.rules, /根因类别/);
  await c.post('result', { ...fixtureResult(off), verifies: [{ code: 0, out: '', at: 1 }] });
  await c.ok('/flow/action', { action: 'reject', id: off.id });
  const old = fs.readFileSync(ledger, 'utf8');
  assert.match(old, /rejected/);
  // 账本只有 job 行新增了产品统计用的仓库键，仍不写闭环的根因和信号字段。
  const repo = repoKey(await c.detail(off.id));
  assert.equal(repo, repoKey({ node: local ? 'local-pc' : 'worker', project: 'demo' }));
  for (const line of old.trim().split('\n')) {
    const row = JSON.parse(line);
    if (row.kind === 'job') assert.equal(row.repo, repo);
    else assert.ok(!Object.hasOwn(row, 'repo'));
  }
  assert.doesNotMatch(old, /"rootCause"|"signalKind"/);
  const usage = (await c.flow.usage.readAll()).filter(r => r.id === off.id && ['job', 'decide'].includes(r.kind));
  assert.deepEqual(usage.map(r => [r.kind, r.repo]), [['job', repo], ['decide', repo]]);
  const { current } = await c.ok('/flow/products');
  assert.deepEqual(current.rows.map(r => [r.repos, r.merged]), [[[repo], 0]]);
  assert.equal(fs.existsSync(dir), false);
  c.flow.cfg().autoOpt = { ledger: false };
  await c.manage('on');
  const spec = await c.dispatch();
  assert.match(spec.retryPrompt.rules, /根因类别：/);
  const { id, attempt } = spec;
  const r = { ...fixtureResult(spec), rounds: 2, verifies: [{ code: 1, out: '私密日志', at: 1 }, { code: 0, out: 'ok', at: 2 }],
    answer: '教训：私密教训\n根因类别：logic\n提交信息：修复测试', execMs: 0, tok: { in: 100, out: 23 } };
  await c.post('result', r);
  assert.equal((await c.post('result', r)).dup, true);
  assert.equal((await c.detail(id)).status, 'awaiting');
  assert.equal(fs.existsSync(dir), false);
  const approved = await c.ok('/flow/action', c.sign({ action: 'approve', id, sha256: r.sha256 }));
  assert.equal(approved.status, 'applying');
  assert.deepEqual((await c.manage('export')).rows, []);
  await c.open();
  assert.equal((await c.post('poll', { running: [] })).apply[0].id, id);
  await c.post('applied', { id, attempt, ok: true, commit: 'a'.repeat(40) });
  assert.equal((await c.post('result', r)).dup, true);
  assert.equal(fs.readFileSync(ledger, 'utf8'), old);
  await c.manage('off');
  const { rows } = await c.manage('export');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].result, 'pass');
  assert.equal(rows[0].rootCause, 'logic');
  assert.equal(rows[0].reworks, 1);
  assert.equal(rows[0].tokIn, 100);
  assert.equal(rows[0].execSecs, 0);
  assert.doesNotMatch(JSON.stringify(rows), /私密|demo|board-test|worker|local-pc/);
  await c.manage('delete');
  assert.deepEqual((await c.manage('export')).rows, []);
});

test('看板信号经派单和节点收尾，导出只带信号类别，不带标题、指纹或摘要', async t => {
  const c = await controller(t);
  const board = require('../board.js')({ dir: path.join(c.conf, 'board'), projectDir: dir => dir, executors: ['codex'],
    jobs: () => [], signalFeed: () => '', signalBeat() {} });
  try {
    await board.signal({ id: 'evt', at: Date.now(), source: 'patrol', kind: 'patrol:fail', severity: 'warn',
      fingerprint: '私密指纹', title: '私密标题', summary: '私密摘要', metrics: {}, refs: [], needsRaw: false, audience: 'tech', labels: [] });
  } finally { await board.close(); }
  await c.open();
  await c.manage('on');
  const cwd = path.join(c.home, 'repo');
  fs.mkdirSync(cwd);
  await c.ok('/board/members', { action: 'create', name: '甲', executor: 'codex', node: 'worker', project: 'demo', model: 'gpt-5-codex' });
  let ticket = await c.ok('/board/ticket', null, 'console', { id: 'BD-1' });
  for (const action of [{ action: 'update', cwd, mode: 'read' },
    { action: 'assign', assignee: { kind: 'executor', who: 'codex', member: '甲' } }, { action: 'move', status: 'todo' }])
    ticket = await c.ok('/board/ticket', { id: ticket.id, ifVersion: ticket.version, ...action });
  const [j] = c.flow._t.jobs();
  assert.ok(j, ticket.lastChange);
  assert.equal(j.ticket, ticket.id);
  const spec = await c.claim(j);
  await c.post('result', fixtureResult(spec));
  const { rows } = await c.manage('export');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].source, 'signal');
  assert.equal(rows[0].signalKind, 'patrol:fail');
  assert.doesNotMatch(JSON.stringify(rows), /私密|BD-1|evt/);
});

test('验收没过，按意见新开返工单，沿用同一验收通过后才从最终答复取根因', async t => {
  const c = await controller(t);
  await c.manage('on');
  const first = await c.dispatch();
  await c.post('result', { ...fixtureResult(first), verifies: [{ code: 1, out: 'not ok 1', at: 1 }] });
  const next = await c.ok('/flow/action', { action: 'rework', id: first.id, note: '修正边界条件' });
  const spec = await c.claim(next);
  assert.match(spec.prompt, /教训：.*\n.*根因类别：/);
  const result = { ...fixtureResult(spec), verifies: [{ code: 0, out: 'ok', at: 2 }],
    answer: '教训：检查空输入\n根因类别：spec\n提交信息：修正边界' };
  await c.post('result', result);
  await c.ok('/flow/action', c.sign({ action: 'approve', id: spec.id, sha256: result.sha256 }));
  const [apply] = (await c.post('poll', { running: [] })).apply;
  await c.post('applied', { id: apply.id, attempt: apply.attempt, ok: true, commit: 'b'.repeat(40) });
  const { rows } = await c.manage('export');
  assert.deepEqual(rows.map(r => [r.result, r.rootCause, r.reworks]), [['rejected', 'unknown', 0], ['pass', 'spec', 1]]);
});

for (const local of [false, true]) test((local ? '回环' : 'VPS') + '设置页默认关、下载 JSON、删除需确认，切换失败会复原', async t => {
  const { fixture: windowFixture, source } = require('./helpers/loop-window.js');
  const c = await controller(t, local), calls = [];
  let file, blob, confirmed = false, reject = false;
  const h = windowFixture({ AI: {}, api: async () => ({}), nodeApi: async () => ({}),
    Blob, URL: class extends URL { static createObjectURL(b) { blob = b; return 'blob:test'; } },
    ask: async () => confirmed, vps: async (route, opts) => {
      if (route !== '/flow/loopdata') return {};
      calls.push(opts?.body?.id || 'status');
      if (!opts?.body) return c.ok(route);
      assert.equal(opts.method, 'POST');
      assert.equal(opts.body.action, 'loopdata');
      if (reject) throw Error('保存失败');
      return c.manage(opts.body.id);
    } });
  const form = source('index.html').match(/<fieldset id="loopdata-panel"[\s\S]*?<\/fieldset>/)[0];
  assert.match(form, /记录闭环数据（只存在本机，用来改进选模型）/);
  assert.match(form, /不记自由文本、路径、文件名、仓库名、提示词、补丁或账号/);
  assert.doesNotMatch(form, /上传|checked/);
  for (const [, id] of form.matchAll(/id="([^"]+)"/g)) h.add(id, { addEventListener(k, fn) { this[k] = fn; } });
  const get = id => h.elements.get('loopdata-' + id);
  h.ctx.document.documentElement.hasAttribute = k => local && k === 'data-loop';
  h.ctx.document.createElement = tag => ({ click() { if (tag === 'a') file = this.download; }, remove() {} });
  h.ctx.S.page = 'settings';
  h.part('app.js', 'const loopDataPanel =', 'const feishuPanel =');
  if (local) {
    const page = h.add('page-settings');
    let panel;
    h.add('lps-loopdata', { append: el => { panel = el; } });
    h.part('app.js', 'function renderUpdate(', '// ---------------------------------------------------------------- 连接状态');
    const pages = h.load('pages', 'settings, setPaint');
    await pages.settings();
    assert.equal(panel, get('panel'));
    assert.match(page.innerHTML, /闭环数据/);
    assert.match(get('location').textContent, /这台电脑/);
    h.ctx.LoopPhone = {};
    pages.setPaint();
    assert.doesNotMatch(page.innerHTML, /闭环数据/);
    h.ctx.LoopPhone = null;
  } else {
    h.add('[data-act="idle-save"]');
    Object.assign(h.ctx, { showBackups: async () => {}, showIdleSources() {}, feishuSettings() {} });
    h.ctx.S.st = null;
    h.part('app.js', 'function renderSettings()', 'for (const [selector, option] of');
    h.ctx.renderSettings();
  }
  await new Promise(resolve => setImmediate(resolve));
  const toggle = get('enabled');
  assert.equal(toggle.checked, false);
  assert.equal(get('panel').disabled, false);
  toggle.checked = true;
  await toggle.change();
  assert.equal(toggle.checked, true);
  const spec = await c.dispatch({ mode: 'read', verify: '' });
  await c.post('result', fixtureResult(spec));
  reject = true;
  toggle.checked = false;
  await toggle.change();
  assert.equal(toggle.checked, true);
  assert.match(get('status').textContent, /保存失败/);
  reject = false;
  toggle.checked = false;
  await toggle.change();
  await get('delete').click();
  assert.equal(get('panel').disabled, false);
  await get('export').click();
  assert.equal(file, 'loopdata.json');
  assert.equal(blob.type, 'application/json');
  const rows = JSON.parse(await blob.text());
  assert.equal(rows.length, 1);
  assert.equal(rows[0].result, 'pass');
  confirmed = true;
  await get('delete').click();
  await get('export').click();
  assert.deepEqual(JSON.parse(await blob.text()), []);
  assert.deepEqual(calls, ['status', 'on', 'off', 'off', 'export', 'delete', 'export']);
});
