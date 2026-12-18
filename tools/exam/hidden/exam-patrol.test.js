'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const H = 3600000, at = (h, m = 0) => Date.UTC(2026, 10, 28, h - 8, m);
function home(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'exam-patrol-')));
  fs.mkdirSync(path.join(dir, 'flow'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}
function rig(t, options = {}) {
  const patrol = require('../../../remote/flow-patrol.js');
  const FILE = path.join(home(t), 'flow', 'patrol.json');
  const s = { now: at(2), busy: false, runs: [], beats: [], FILE };
  s.open = () => patrol.make({ FILE, now: () => s.now, busy: () => s.busy, exists: () => true,
    dirs: () => ['/a', '/b'].map(cwd => ({ cwd, verify: 'npm test' })),
    check: async d => {
      s.runs.push([d.cwd, d.verify, d.limitMs]);
      return s.check ? s.check(d) : { code: 0 };
    },
    beat: (id, ok) => s.beats.push([id, ok]), ...options });
  s.api = s.open();
  return s;
}

test('北京时间巡检只在两点至七点开一轮', async t => {
  const p = require('../../../remote/flow-patrol.js'), s = rig(t);
  assert.deepEqual([at(1, 59), at(2), at(6, 59), at(7)].map(ms => p.inWindow(ms)), [false, true, true, false]);
  s.now = at(1, 59);
  assert.equal(await s.api.tick(), null);
  assert.deepEqual(s.runs, []);
  s.now = at(2);
  await s.api.tick();
  assert.equal(s.api.state().done, true);
  assert.equal(s.api.state().day, '2026-11-28');
  s.now = at(6);
  await s.open().tick();
  assert.deepEqual(s.runs, [['/a', 'npm test', 600000], ['/b', 'npm test', 600000]]);
  assert.deepEqual(s.beats, [['patrol', true]]);
});

test('中途让路，磁盘只记完成项，重启等足五分钟续查', async t => {
  const s = rig(t);
  s.check = d => {
    if (d.cwd === '/b') {
      s.busy = true;
      return { yielded: d.shouldStop() };
    }
    return { code: 0 };
  };
  assert.deepEqual(await s.api.tick(), { yielded: true });
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(s.FILE, 'utf8')).items), ['/a']);
  s.busy = false;
  s.check = null;
  const again = s.open();
  s.now += 299999;
  assert.equal(await again.tick(), null);
  assert.equal(s.runs.length, 2);
  s.now++;
  await again.tick();
  assert.deepEqual(s.runs.map(x => x[0]), ['/a', '/b', '/b']);
  assert.equal(again.state().done, true);
});

test('整晚有活不记拍，手动巡检也让路', async t => {
  const { summary } = require('../../../remote/flow-patrol.js'), s = rig(t);
  s.now = at(6, 59); s.busy = true;
  assert.deepEqual(await s.api.tick(), { yielded: true });
  s.now = at(7);
  await s.api.tick();
  assert.equal(s.api.state().skipped, 2);
  assert.equal(summary(s.api.state(), at(9)), '夜间巡检：让路没查完 2 个');
  assert.deepEqual(s.beats, []);
  assert.deepEqual(await s.api.tick(true), { yielded: true });
  assert.deepEqual(s.runs, []);
  s.busy = false;
  await s.api.tick(true);
  assert.equal(s.runs.length, 2);
});

test('超时继续，缺目录不执行，确认后待办消失', async t => {
  const { needs } = require('../../../remote/flow-patrol.js');
  const s = rig(t, { exists: cwd => cwd !== '/b', mins: () => 2 });
  s.check = () => ({ timedOut: true, code: 143 });
  await s.api.tick();
  assert.deepEqual(s.runs, [['/a', 'npm test', 120000]]);
  const st = s.api.state();
  assert.equal(st.items['/a'].st, 'timeout');
  assert.equal(st.items['/b'].st, 'missing');
  assert.deepEqual(needs(st, at(9)).map(r => [r.kind, r.id]), [['patrol', '/a'], ['patrol', '/b']]);
  s.api.ack('/a');
  assert.deepEqual(needs(s.api.state(), at(9)).map(r => r.id), ['/b']);
  assert.throws(() => s.api.ack('/x'), /没有这一项/);
});

test('巡检报告只写异常并保留当时的心跳', async t => {
  const { summary, lowQuota } = require('../../../remote/flow-patrol.js');
  const q = { at: at(3), claude: { default: { left: 8 }, other: { left: 11 } }, agy: { a: { left: 10 } } };
  assert.deepEqual(lowQuota(q, at(4)), [{ name: 'Claude', left: 8 }, { name: '反重力 · a', left: 10 }]);
  assert.deepEqual(lowQuota(q, at(9)), []);
  const s = rig(t, { logins: () => [{ name: 'Codex' }], beatProblems: () => [{ name: '晨报' }] });
  s.check = d => d.cwd === '/b' ? { code: 1, out: 'first\nboom\n' } : { code: 0 };
  await s.api.tick();
  const st = s.api.state();
  assert.equal(st.items['/b'].why, 'boom');
  assert.deepEqual(st.beats, ['晨报']);
  assert.equal(summary(st, at(9), x => x.slice(1)), '夜间巡检：b 验收没过（退出码 1）、Codex 登录失效');
  assert.equal(summary(st, at(9) + 40 * H), '');
  const good = rig(t);
  await good.api.tick();
  assert.equal(summary(good.api.state(), at(9)), '');
});

test('晨报读巡检文件，心跳过期报夜间巡检', async t => {
  const dir = home(t), now = at(9), cwd = dir + '/proj';
  const st = { day: '2026-11-28', startedAt: at(2), done: true, items: { [cwd]: { cwd, st: 'fail', code: 1 } },
    logins: [], quota: [] };
  fs.writeFileSync(path.join(dir, 'flow', 'patrol.json'), JSON.stringify(st));
  // 只检查晨报的巡检段，磁盘容量与判卷无关。
  t.mock.method(require('node:child_process'), 'execFile', (...args) => args.at(-1)(Error('无磁盘数据')));
  const brief = require('../../../remote/brief.js')({ HOME: dir, CONF_DIR: dir, now: () => now });
  assert.ok((await brief.compose()).includes('夜间巡检：~/proj 验收没过（退出码 1）'));
  const { judge } = require('../../../remote/flow-beat.js');
  const problems = hours => judge({ patrol: { at: now - hours * H, ok: true } }, { now, startedAt: now - 100 * H });
  assert.equal(problems(51).find(x => x.id === 'patrol')?.name, '夜间巡检');
  assert.ok(!problems(49).some(x => x.id === 'patrol'));
});

test('工作流识别正经活，巡检接口只给窗口操作', async t => {
  const dir = home(t), cwd = dir + '/proj';
  t.mock.method(Date, 'now', () => at(9));
  fs.writeFileSync(path.join(dir, 'flow', 'patrol.json'), JSON.stringify({
    day: '2026-11-28', startedAt: at(2), done: true, logins: [], quota: [],
    items: { [cwd]: { cwd, st: 'fail', code: 1, why: 'boom', at: at(3) } }
  }));
  const api = require('../../../remote/flow.js')({ HOME: dir, CONF_DIR: dir }, { noTimers: true });
  const jobs = api._t.jobs();
  jobs.push(...[{ holdUntil: Date.now() + H }, { batchUntil: Date.now() + H }, { idle: true }]
    .map((fields, i) => ({ id: 'q' + i, status: 'queued', cwd, ...fields })));
  assert.equal(api._t.patrolBusy(), false);
  for (const status of ['preparing', 'running', 'verifying', 'queued']) {
    jobs.push({ id: 'active', status, cwd });
    assert.equal(api._t.patrolBusy(), true, status);
    jobs.pop();
  }
  jobs.length = 0;
  const call = async (source, body) => (await api.handle('/flow/patrol', body ? 'POST' : 'GET',
    new URLSearchParams(), () => body, source))[0];
  assert.equal(await call('console'), 200);
  assert.equal(await call('mcp'), 403);
  for (const source of ['mcp', 'client']) {
    assert.equal(await call(source, { action: 'run' }), 403);
    assert.equal(await call(source, { action: 'ack', id: cwd }), 403);
  }
  const pending = async () => (await api.handle('/flow/summary', 'GET', new URLSearchParams(), null, 'console'))[1]
    .needs.filter(n => n.kind === 'patrol').map(n => n.id);
  assert.deepEqual(await pending(), [cwd]);
  assert.equal(await call('console', { action: 'ack', id: cwd }), 200);
  assert.deepEqual(await pending(), []);
});

test('巡检保留原有的验收错误分诊', () => {
  const { envFail } = require('../../../remote/flow-verify.js');
  assert.match(envFail({ code: 127, out: '' }), /命令不存在/);
  assert.equal(envFail({ code: 1, out: 'AssertionError' }), '');
});
test('巡检保留原有副本清扫心跳', () => {
  const { judge } = require('../../../remote/flow-beat.js'), now = at(9);
  const problems = judge({ sweep: { at: now - 51 * H, ok: true } }, { now, startedAt: now - 100 * H });
  assert.ok(problems.some(x => x.id === 'sweep'));
});
