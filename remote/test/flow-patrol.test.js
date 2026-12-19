'use strict';
const { gitRepo } = require('./helpers/git-fixture.js');
// 夜间巡检（十包⑦）：让路、单项超时、只报不正常、重启接着查、心跳
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const P = require('../flow-patrol.js');

const H = 3600e3;
const at = (bjH, m = 0) => Date.UTC(2026, 10, 28, bjH - 8, m); // 北京时间 11-28 bjH 点（bjH ≥ 8）
const night = (bjH, m = 0) => Date.UTC(2026, 10, 28, bjH + 16, m); // 北京时间 11-29 凌晨 bjH 点（bjH < 8）

function rig(t, { dirs = ['/p/a', '/p/b', '/p/c'], results = {}, file } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-patrol-'));
  const s = { t, busy: false, ran: [], beats: [], FILE: file || path.join(dir, 'patrol.json'), dir };
  s.api = P.make({
    FILE: s.FILE, now: () => s.t, exists: (p) => !p.includes('gone'),
    dirs: () => dirs.map((cwd) => ({ cwd, verify: 'npm test' })),
    busy: () => s.busy,
    check: async (d) => {
      s.ran.push(d.cwd);
      const r = typeof results[d.cwd] === 'function' ? await results[d.cwd](d, s) : results[d.cwd];
      return r || { code: 0, out: 'ok' };
    },
    logins: () => [{ name: 'Codex' }], quota: () => [], beatProblems: () => [{ name: '晨报' }],
    beat: (id, ok, note) => s.beats.push({ id, ok, note }),
  });
  return s;
}
const done = (s) => fs.rmSync(s.dir, { recursive: true, force: true });

test('时间窗外不跑，2–7 点跑一轮、每晚只一轮', async () => {
  const s = rig(at(15));
  assert.equal(await s.api.tick(), null);
  assert.deepEqual(s.ran, []);
  s.t = night(2, 10);
  await s.api.tick();
  assert.deepEqual(s.ran, ['/p/a', '/p/b', '/p/c']);
  assert.equal(s.api.state().done, true);
  s.t = night(3);
  await s.api.tick();
  assert.equal(s.ran.length, 3, '同一晚不再跑');
  assert.deepEqual(s.beats.map((b) => [b.id, b.ok]), [['patrol', true]]);
  done(s);
});

test('只读：巡检把副本和验收全交给 check()，这里不碰真目录（目录没了单独记）', async () => {
  const s = rig(night(3), { dirs: ['/p/a', '/p/gone'] });
  await s.api.tick();
  assert.deepEqual(s.ran, ['/p/a']);
  assert.equal(s.api.state().items['/p/gone'].st, 'missing');
  done(s);
});

test('让路：开始前有正经活就不开始，5 分钟后再试；跑到一半有活就停下，这一项不算查过', async () => {
  const s = rig(night(2, 5), {
    results: { '/p/b': async (d, x) => { x.busy = true; return d.shouldStop() ? { yielded: true } : { code: 0 }; } },
  });
  s.busy = true;
  assert.deepEqual(await s.api.tick(), { yielded: true });
  assert.deepEqual(s.ran, []);
  s.busy = false;
  s.t += 60e3;
  assert.equal(await s.api.tick(), null, '让路后 5 分钟内不再试');
  s.t += P.YIELD_MS;
  assert.deepEqual(await s.api.tick(), { yielded: true });
  assert.deepEqual(s.ran, ['/p/a', '/p/b']);
  assert.deepEqual(Object.keys(s.api.state().items), ['/p/a'], 'b 跑到一半让路，不算查过');
  s.busy = false;
  s.t += P.YIELD_MS + 1;
  delete s.api; // 模拟重启：从文件接着查
  const again = rig(s.t, { file: s.FILE });
  await again.api.tick();
  assert.deepEqual(again.ran, ['/p/b', '/p/c'], '重启后接着查剩下的，a 不重跑');
  assert.equal(again.api.state().done, true);
  done(s); done(again);
});

test('单项超时记一笔接着查下一个；过了 7 点没查完的写「让路没查完」', async () => {
  const s = rig(night(2), { results: { '/p/a': async (d) => { assert.equal(d.limitMs, 10 * 60e3); return { timedOut: true, code: 143 }; } } });
  s.busy = false;
  await s.api.tick();
  assert.equal(s.api.state().items['/p/a'].st, 'timeout');
  assert.equal(s.api.state().items['/p/b'].st, 'ok');

  const y = rig(night(6, 50));
  y.busy = true;
  await y.api.tick();
  y.t = night(7, 5);
  await y.api.tick();
  assert.equal(y.api.state().done, true);
  assert.equal(y.api.state().skipped, 3);
  assert.deepEqual(y.beats, [], '一项都没查成不记拍（连着两晚就会报两天没跑）');
  assert.match(P.summary(y.api.state(), night(9)), /让路没查完 3 个/);
  done(s); done(y);
});

test('报告只写不正常的；全正常时晨报这段为空', async () => {
  const s = rig(night(3), { results: { '/p/b': { code: 1, out: 'line1\n2 tests failed\n' } } });
  await s.api.tick();
  const text = P.summary(s.api.state(), night(9), (p) => path.basename(p));
  assert.match(text, /^夜间巡检：b 验收没过（退出码 1）、Codex 登录失效$/);
  assert.doesNotMatch(text, /\ba\b 验收/);
  assert.deepEqual(s.api.state().beats, ['晨报'], '当时的心跳问题也存进报告');

  const ok = { day: '2026-11-29', startedAt: night(2), items: { '/p/a': { cwd: '/p/a', st: 'ok' } }, logins: [], quota: [], done: true };
  assert.equal(P.summary(ok, night(9)), '');
  assert.equal(P.summary({ ...s.api.state(), startedAt: night(2) - 40 * H }, night(9)), '', '太旧的报告不写');
  done(s);
});

test('需要你处理：验收没过 / 超时 / 目录没了进清单，点了知道了就消掉', async () => {
  const s = rig(night(3), { dirs: ['/p/a', '/p/b', '/p/gone'], results: { '/p/a': { code: 2, out: 'boom' } } });
  await s.api.tick();
  const ns = P.needs(s.api.state(), night(9));
  assert.deepEqual(ns.map((n) => [n.kind, n.id]), [['patrol', '/p/a'], ['patrol', '/p/gone']]);
  assert.equal(ns[0].why, 'boom');
  s.api.ack('/p/a');
  assert.deepEqual(P.needs(s.api.state(), night(9)).map((n) => n.id), ['/p/gone']);
  assert.throws(() => s.api.ack('/p/x'), /没有这一项/);
  done(s);
});

test('手动触发：不看时间窗，仍然让路；check 抛错记「没查成」不中断', async () => {
  const s = rig(at(15), { results: { '/p/a': async () => { throw new Error('隔离复制项目失败：x'); } } });
  await s.api.tick(true);
  const st = s.api.state();
  assert.equal(st.items['/p/a'].st, 'error');
  assert.match(st.items['/p/a'].why, /隔离复制项目失败/);
  assert.equal(st.done, true);
  s.busy = true;
  assert.deepEqual(await s.api.tick(true), { yielded: true });
  done(s);
});

test('额度：只报剩 ≤ 10% 的，旧数据不报', () => {
  const q = { at: night(3), claude: { default: { left: 8 }, work: { left: 60 } }, agy: { a: { left: 10 } } };
  assert.deepEqual(P.lowQuota(q, night(3) + H), [{ name: 'Claude', left: 8 }, { name: '反重力 · a', left: 10 }]);
  assert.deepEqual(P.lowQuota(q, night(3) + 7 * H), []);
  assert.deepEqual(P.lowQuota(null, night(3)), []);
});

test('心跳：巡检两天没跑会报', () => {
  const { judge, MECHS } = require('../flow-beat.js');
  assert.ok(MECHS.patrol);
  const now = at(12);
  const st = { patrol: { at: now - 51 * H, ok: true, okAt: now - 51 * H, recent: [] } };
  const p = judge(st, { now, startedAt: now - 10 * 24 * H }).find((x) => x.id === 'patrol');
  assert.match(p.name, /夜间巡检/);
  assert.match(p.why, /2 天前|51 小时前/);
});

test('晨报带上夜间巡检那段（只写不正常的）', async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-patrol-brief-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'flow'));
  const now = night(9);
  const st = { day: '2026-11-29', startedAt: night(2), done: true, items: { [dir + '/proj']: { cwd: dir + '/proj', st: 'fail', code: 1 } }, logins: [], quota: [] };
  fs.writeFileSync(path.join(dir, 'flow', 'patrol.json'), JSON.stringify(st));
  const brief = require('../brief.js')({ CONF_DIR: dir, HOME: dir, now: () => now });
  assert.match(await brief.compose(), /夜间巡检：~\/proj 验收没过（退出码 1）/);
  fs.writeFileSync(path.join(dir, 'flow', 'patrol.json'), JSON.stringify({ ...st, items: {} }));
  assert.doesNotMatch(await brief.compose(), /夜间巡检/);
});

test('接口：只有窗口能手动跑 / 点知道了；MCP 看不到；正经活判定不含挂起和等合批的单', async (t) => {
  const flow = require('../flow');
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-patrol-api-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = path.join(dir, 'flow');
  fs.mkdirSync(store);
  const cwd = dir + '/proj'; // 服务端只跑 Linux，路径按 / 拼
  fs.writeFileSync(path.join(store, 'patrol.json'), JSON.stringify({ day: P.bjDay(Date.now()), startedAt: Date.now(), done: true,
    items: { [cwd]: { cwd, st: 'fail', code: 1, why: 'boom', at: Date.now() } } }));
  const jobs = [
    { id: 'q1', status: 'queued', holdUntil: Date.now() + 600e3, cwd, files: [] },
    { id: 'q2', status: 'queued', batchUntil: Date.now() + 60e3, cwd, files: [] },
    { id: 'q3', status: 'queued', idle: true, cwd, files: [] },
  ];
  fs.writeFileSync(path.join(store, 'jobs.json'), JSON.stringify(jobs));
  const api = flow({ HOME: dir, CONF_DIR: dir }, { noTimers: true });
  const call = (body, source) => api.handle('/flow/patrol', body ? 'POST' : 'GET', new URLSearchParams(), () => body, source);
  assert.equal(api._t.patrolBusy(), false);
  api._t.jobs().push({ id: 'r1', status: 'running' });
  assert.equal(api._t.patrolBusy(), true);
  api._t.jobs().pop();
  const [rc, st] = await call(null, 'console');
  assert.equal(rc, 200);
  assert.match(st.summary, /~\/proj 验收没过/);
  for (const source of ['mcp', 'client']) {
    assert.equal((await call({ action: 'run' }, source))[0], 403);
    assert.equal((await call({ action: 'ack', id: cwd }, source))[0], 403);
  }
  assert.equal((await call(null, 'mcp'))[0], 403);
  const sum = async () => (await api.handle('/flow/summary', 'GET', new URLSearchParams(), () => ({}), 'console'))[1].needs.filter((n) => n.kind === 'patrol');
  assert.deepEqual((await sum()).map((n) => n.id), [cwd]);
  assert.equal((await call({ action: 'ack', id: cwd }, 'console'))[0], 200);
  assert.deepEqual(await sum(), []);
});

// 要真的 bwrap 沙箱：只在 Linux 上跑（VPS / CI），本机 Windows 跳过
const { noSandbox } = require('./fixtures/sandbox.js');
test('真跑：临时副本里跑保存的验收，真目录不动；没过的记下退出码', { skip: noSandbox() }, async (t) => {
  const flow = require('../flow');
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-patrol-real-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const conf = path.join(dir, 'conf');
  fs.mkdirSync(path.join(conf, 'flow'), { recursive: true });
  const mk = (name) => {
    const cwd = path.join(dir, name);
    fs.mkdirSync(cwd);
    gitRepo(cwd, { text: 'original\n' }, { name: 't', emailUser: 't',
      env: { HOME: dir, PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1' } });
    return cwd;
  };
  const good = mk('good'), bad = mk('bad');
  fs.mkdirSync(path.join(good, 'node_modules'));
  fs.writeFileSync(path.join(good, 'node_modules/dep'), 'original');
  fs.writeFileSync(path.join(good, 'package.json'), '{"devDependencies":{"dep":"1.0.0"}}'); // 声明了依赖，按需规则才带 node_modules
  // 验收会改文件：真目录必须不受影响
  fs.writeFileSync(path.join(conf, 'flow', 'config.json'), JSON.stringify({ verify: {
    [good]: 'cat node_modules/dep && ! (echo touched > node_modules/dep) && echo touched > text && grep -q touched text',
    [bad]: 'echo nope; exit 3',
  } }));
  const api = flow({ HOME: dir, CONF_DIR: conf }, { noTimers: true, offlineExecutors: true });
  const st = await api._t.patrol.tick(true);
  assert.equal(st.items[good].st, 'ok', JSON.stringify(st.items[good]));
  assert.equal(st.items[bad].st, 'fail');
  assert.equal(st.items[bad].code, 3);
  assert.match(st.items[bad].why, /nope/);
  assert.equal(fs.readFileSync(path.join(good, 'text'), 'utf8'), 'original\n');
  const wt = path.join(dir, '.cache', 'vpsc-flow');
  assert.deepEqual(fs.existsSync(wt) ? fs.readdirSync(wt) : [], [], '副本删干净');
});

test('巡检结束经 flow 成单；按目录状态和账号类别合并，恢复后保留，未配清单时照旧', async t => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'board-patrol-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const conf = path.join(home, 'conf'), missing = path.join(home, 'missing'), email = 'slot@example.invalid';
  const api = require('../flow.js')({ HOME: home, CONF_DIR: conf }, { noTimers: true, offlineExecutors: true });
  const cfg = api.cfg();
  cfg.verify = { [missing]: 'npm test' };
  cfg.auth = { sample: { ex: 'codex', acc: email, at: Date.now(), msg: '登录过期' } };
  const quotaFile = path.join(conf, 'quota-now.json');
  fs.writeFileSync(quotaFile, JSON.stringify({ at: Date.now(), claude: { [email]: { left: 5 } } }));
  const query = new URLSearchParams({ label: '信号' });
  const list = async () => (await api.handle('/board/tickets', 'GET', query, null, 'mcp'))[1].list;
  await api._t.patrol.tick(true);
  assert.deepEqual(await list(), []);
  cfg.signalFeed = 'https://example.invalid/feed';
  await api._t.patrol.tick(true);
  const first = await list();
  assert.deepEqual(first.map(x => x.signal.kind).sort(), ['patrol:login', 'patrol:missing', 'patrol:quota']);
  assert.equal(first[0].signal.fingerprint, 'patrol:' + missing + ':missing');
  assert.ok(first.every(x => x.status === 'triage' && x.assignee.kind === 'none' && x.signal.refs[0].how.includes('/flow/patrol')));
  assert.ok(!JSON.stringify(first).includes(email));
  await api._t.patrol.tick(true);
  const twice = await list();
  assert.equal(twice.length, 3); assert.ok(twice.every(x => x.signal.count === 2));
  cfg.verify = {}; cfg.auth = {}; fs.writeFileSync(quotaFile, '{}');
  await api._t.patrol.tick(true);
  assert.deepEqual(await list(), twice); assert.equal(api._t.jobs().length, 0);
  cfg.verify = { [path.join(home, email)]: 'npm test' };
  await api._t.patrol.tick(true);
  const masked = (await list()).at(-1);
  assert.equal(masked.signal.kind, 'patrol:missing'); assert.ok(!JSON.stringify(masked).includes(email));
  assert.notEqual(masked.signal.fingerprint, first[0].signal.fingerprint);
});

test('巡检交单中断后跨日重启，同一轮重用 id 和持久化的登录、额度结果', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'patrol-resume-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  let time = night(2), fail = true;
  const sent = [], dir = path.join(home, 'gone');
  const options = { FILE: path.join(home, 'patrol.json'), now: () => time, busy: () => false,
    dirs: () => [{ cwd: dir, verify: 'test' }], logins: () => [{ name: 'Codex' }], quota: () => [{ name: 'Claude', left: 3 }],
    signal: async x => { sent.push(x); if (fail && sent.length === 2) throw Error('存储不可用'); } };
  await assert.rejects(P.make(options).tick(), /存储不可用/);
  fail = false; time += 86400e3;
  const recovered = await P.make({ ...options, logins: () => [], quota: () => [] }).tick();
  assert.ok(recovered.done); assert.equal(sent.length, 5);
  assert.deepEqual(sent.slice(0, 2), sent.slice(2, 4));
  assert.equal(sent[4].kind, 'patrol:quota');
});

test('L1-09 signalRun 重试上限、指数退避、日切归零与 force 打断', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'patrol-l109-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  // 正例 1：持续失败时，指数退避后第 3 次达到上限并记一条告警，第 4 次不再重试
  let clock = night(2);
  let attempts = 0;
  const beats = [];
  const file1 = path.join(home, 'p1.json');
  const p1 = P.make({
    FILE: file1, now: () => clock, busy: () => false,
    dirs: () => [{ cwd: path.join(home, 'gone'), verify: 'test' }],
    logins: () => [], quota: () => [],
    beat: (id, ok, note) => beats.push({ id, ok, note }),
    signal: async () => { attempts++; throw Error('下游故障'); },
  });
  await assert.rejects(p1.tick(), /下游故障/); // 第 1 次失败，退避 60s
  assert.equal(attempts, 1);
  clock += 30e3;
  assert.equal(await p1.tick(), null, '退避期内不重试');
  assert.equal(attempts, 1);
  clock += 30e3; // +60s
  await assert.rejects(p1.tick(), /下游故障/); // 第 2 次失败，退避 120s
  assert.equal(attempts, 2);
  clock += 120e3;
  const afterCap = await p1.tick(); // 第 3 次失败，达到上限，放弃并写告警
  assert.equal(attempts, 3);
  assert.equal(afterCap.done, true);
  assert.equal(afterCap.signalFailed, true);
  const alerts = beats.filter((b) => b.id === 'patrol-signal' && !b.ok);
  assert.equal(alerts.length, 1);
  // 第 N+1 次不再重试，也不多写告警
  clock += 600e3;
  assert.equal(await p1.tick(), null);
  assert.equal(attempts, 3);
  assert.equal(beats.filter((b) => b.id === 'patrol-signal').length, 1);

  // 正例 2：日切后计数归零，次日可正常重新巡检
  clock += 86400e3;
  let day2Ok = false;
  const p1Next = P.make({
    FILE: file1, now: () => clock, busy: () => false,
    dirs: () => [{ cwd: path.join(home, 'gone'), verify: 'test' }],
    logins: () => [], quota: () => [],
    beat: (id, ok, note) => beats.push({ id, ok, note }),
    signal: async () => { day2Ok = true; },
  });
  const d2 = await p1Next.tick();
  assert.equal(d2.done, true);
  assert.equal(day2Ok, true);

  // 正例 3：force 能在重试/退避中立刻打断并执行新一轮
  let clock2 = night(2);
  let failSignal = true, forceRuns = 0;
  const p2 = P.make({
    FILE: path.join(home, 'p2.json'), now: () => clock2, busy: () => false,
    dirs: () => [{ cwd: path.join(home, 'gone'), verify: 'test' }],
    logins: () => [], quota: () => [],
    signal: async () => { forceRuns++; if (failSignal) throw Error('暂不可用'); },
  });
  await assert.rejects(p2.tick(), /暂不可用/);
  assert.equal(p2.state().done, undefined);
  failSignal = false;
  // 仍在退避期内（clock2 未推进），force 必须立刻执行完成
  const forced = await p2.tick(true);
  assert.equal(forced.done, true);
  assert.equal(forceRuns, 2);

  // 反例：第一次失败、第二次成功，流程照常且无 patrol-signal 告警
  let clock3 = night(2);
  let calls3 = 0;
  const beats3 = [];
  const p3 = P.make({
    FILE: path.join(home, 'p3.json'), now: () => clock3, busy: () => false,
    dirs: () => [{ cwd: path.join(home, 'gone'), verify: 'test' }],
    logins: () => [], quota: () => [],
    beat: (id, ok, note) => beats3.push({ id, ok, note }),
    signal: async () => { calls3++; if (calls3 === 1) throw Error('偶发抖动'); },
  });
  await assert.rejects(p3.tick(), /偶发抖动/);
  clock3 += P.SIGNAL_BACKOFF_BASE;
  const ok3 = await p3.tick();
  assert.equal(ok3.done, true);
  assert.equal(beats3.filter((b) => b.id === 'patrol-signal').length, 0);
  assert.ok(beats3.some((b) => b.id === 'patrol' && b.ok));
});
