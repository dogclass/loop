'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const flow = require('../flow.js');
const { nextOffPeak } = require('../gateway-plan.js');
const { slotStatus } = require('../flow-gateway.js');
const { candidatePeaks, providerIds, peakReport } = require('../run-slots.js');
const { writeJson, writeText } = require('../jsonfile.js');
const proto = require('../node-proto.js');
const { agent } = require('../../local/node-agent.js');
const platform = require('../platform/index.js');
const { fixture } = require('./helpers/home-node.js');
const { windowSigner } = require('../../local/window-sign.js');

const at = (hm, day = '07') => Date.parse('2026-12-' + day + 'T' + hm + ':00+08:00');
const weekdays = [1,2,3,4,5], week = [...weekdays,6,7];
const tariff = (hours = [[9,12],[14,18]], days = weekdays) => ({ days, hours, mult: 2 });
const turn = () => new Promise(resolve => setImmediate(resolve));

function control(t, base = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'offpeak-'));
  const clock = { time: at('10:30') }, now = () => clock.time;
  t.mock.method(Date, 'now', now); // 窗口签名、历史日志也使用同一时钟。
  const id = randomUUID(), model = randomUUID();
  const state = { groups: { mid: [{ ref: id + '/' + model, free: false }] },
    providers: { [id]: { limit: 2, longOnly: false, peak: tariff() } } };
  const started = [], conf = path.join(dir, 'conf');
  const f = flow({ HOME: dir, CONF_DIR: conf, ...base }, { noTimers: true, offlineExecutors: true, now,
    gatewayStatus: () => state, readRunCounters: () => ({ memFree: 32 * 1024 ** 3, total: 10, idle: 9 }),
    runSpec: spec => { started.push(spec.id); return new Promise(() => {}); } });
  t.after(() => { f._t.saveNow(); fs.rmSync(dir, { recursive: true, force: true }); });
  function enqueue(id, more) {
    const j = { id, status: 'queued', log: '', cwd: '/project', mode: 'read', title: '检查', prompt: '检查项目',
      executor: 'opencode', model: 'vpsc/group/mid', createdAt: now(), idle: true, retries: 0, ...more };
    f._t.jobs().push(j);
    return j;
  }
  const api = (route, body, source = 'console', q = {}) =>
    f.handle('/flow/' + route, body ? 'POST' : 'GET', new URLSearchParams(q), () => body, source);
  const view = async j => (await api('job', null, 'console', { id: j.id }))[1];
  const pump = async () => { await f._t.pump(); await turn(); };
  return { f, state, p: state.providers[id], privateNames: [id, model], started, enqueue, api, pump, clock, now, view, conf, dir };
}

test('1　北京时间、整点边界、周末、跨午夜、并集及整周无低谷', () => {
  const cases = [
    ['10:30', '12:00'], ['17:59', '18:00'], ['09:00', '12:00'], ['12:00', '12:00'], ['13:57', '13:57']
  ];
  for (const [from,to] of cases) assert.equal(nextOffPeak([tariff()], at(from)), at(to));
  assert.equal(nextOffPeak([tariff()], at('11:17','12')), at('11:17','12'));
  assert.equal(nextOffPeak([tariff([[22,24],[0,2]],week)], at('23:20')), at('02:00','08'));
  assert.equal(nextOffPeak([tariff([[9,12]]),tariff([[12,16]])], at('11:30')), at('16:00'));
  assert.equal(nextOffPeak([tariff([[0,24]],week)], at('10:30')), null);
  assert.equal(nextOffPeak([], at('10:30')), at('10:30'));
});

test('2、7　VPS 重排，两个任务视图和日志随低谷变化；同一整点只记一次', async t => {
  const a = control(t), j = a.enqueue('local');
  const check = async time => {
    const single = await a.view(j), list = (await a.api('status'))[1].jobs;
    for (const view of [single, list.find(x => x.id === j.id)]) {
      if (time) assert.equal(view.offPeakAt, time);
      else assert.ok(!Object.hasOwn(view, 'offPeakAt'));
      for (const value of a.privateNames) assert.ok(!JSON.stringify(view).includes(value));
    }
  };
  await Promise.all([a.pump(), a.pump()]);
  await check(at('12:00'));
  assert.deepEqual(a.started, []);
  assert.equal(j.log.match(/高峰价时段，排到 12:00 低谷再跑/g)?.length, 1);
  assert.ok(!(await a.api('summary'))[1].needs.some(x => x.id === j.id));
  a.p.peak = tariff([[9,13]]);
  await a.pump(); await a.pump();
  await check(at('13:00'));
  assert.equal(j.log.match(/排到 13:00/g)?.length, 1);
  a.clock.time = at('13:00'); await a.pump();
  await check(); assert.deepEqual(a.started, ['local']);
  assert.equal(j.log.match(/低谷价时段开跑/g)?.length, 1);
  a.clock.time = at('10:31','08'); await a.pump();
  assert.deepEqual(a.started, ['local']); assert.equal(j.status, 'preparing');
});

test('3、4　白天低谷、普通单优先、网关空位；无峰谷价和订阅沿用原窗口', async t => {
  const a = control(t);
  a.clock.time = at('13:17');
  const idle = a.enqueue('idle'), normal = a.enqueue('normal', { idle: false });
  await a.pump(); assert.deepEqual(a.started, ['normal']);
  a.p.limit = 1; await a.pump();
  assert.equal(idle.status, 'queued'); assert.match(idle.log, /等网关空位/);
  normal.status = 'done'; await a.pump();
  assert.deepEqual(a.started, ['normal','idle']);
  idle.status = 'done';
  a.p.peak.mult = 1;
  const unpriced = a.enqueue('unpriced'), old = a.enqueue('old', { createdAt: a.now() - 86400e3 });
  const subscription = a.enqueue('subscription', { executor: 'codex', model: 'demo' });
  await a.pump();
  assert.equal(unpriced.status, 'queued'); assert.match(old.log, /已经等了 24 小时/);
  old.status = 'done'; a.p.peak.mult = 2; a.clock.time = at('10:00','08');
  await a.pump(); assert.equal(subscription.status, 'queued');
  a.p.peak.mult = 1; a.clock.time = at('01:00','09'); await a.pump();
  for (const j of [unpriced, subscription]) assert.match(j.log, /夜里（北京时间 1–8 点）/);
});

test('5、6　高峰超过 24 小时仍等；普通、急单和现在就跑；整周无低谷的兜底', async t => {
  const a = control(t), j = a.enqueue('waiting', { createdAt: a.now() - 86400e3 });
  await a.pump(); assert.equal(j.status, 'queued'); assert.equal(j.offPeakAt, at('12:00'));
  const urgent = a.enqueue('urgent', { urgent: true }), normal = a.enqueue('ordinary', { idle: false });
  await a.pump(); assert.deepEqual(a.started, ['urgent','ordinary']);
  urgent.status = normal.status = 'done';
  const [code, view] = await a.api('action', { action: 'urgent', id: j.id });
  assert.equal(code, 200); assert.ok(!Object.hasOwn(view, 'offPeakAt'));
  await a.pump(); assert.equal(j.status, 'preparing');
  j.status = 'done'; a.p.peak = tariff([[0,24]],week);
  const allWeek = a.enqueue('all-week');
  await a.pump(); assert.equal(allWeek.status, 'queued'); assert.equal(allWeek.offPeakAt, undefined);
  a.clock.time += 86400e3; await a.pump();
  assert.equal(allWeek.status, 'preparing'); assert.match(allWeek.log, /全天全周.*24 小时/);
  assert.doesNotMatch(allWeek.log, /低谷价时段开跑/);
});

test('7　冷却、停用、长上下文、敏感目录和显式模型均按实际候选家', async t => {
  const a = control(t), state = a.state, j = a.enqueue('filters');
  const p = state.groups.mid[0], id = p.ref.split('/')[0];
  const other = { limit: 1, longOnly: true, peak: tariff([[0,20]]) };
  state.groups.mid.push({ ref: 'second/x', free: true });
  state.providers.second = other;
  assert.deepEqual(candidatePeaks(state, j), [a.p.peak]);
  const long = { ...j, level: 'heavy' };
  assert.deepEqual(candidatePeaks(state, long), [a.p.peak, other.peak]);
  assert.deepEqual(candidatePeaks(state, { ...long, policy: { sensitive: true } }), [a.p.peak]);
  assert.deepEqual(candidatePeaks(state, { ...long, model: 'vpsc/' + p.ref }), [a.p.peak]);
  other.longOnly = false; await a.pump(); assert.equal(j.offPeakAt, at('20:00'));
  other.limit = 0; await a.pump(); assert.equal(j.offPeakAt, at('12:00'));
  state.providers[id].limit = 0; await a.pump();
  assert.equal(j.status, 'queued'); assert.ok(!Object.hasOwn(await a.view(j), 'offPeakAt'));
});

test('8　错峰默认开启，关闭回到原窗口；独立于固定并发、权限、配置和审计', async t => {
  const a = control(t), j = a.enqueue('fixed');
  assert.equal((await a.api('config'))[1].offPeak, true);
  await a.api('config', { auto_run: false }); await a.pump();
  assert.equal(j.offPeakAt, at('12:00'));
  for (const source of ['mcp','feishu','client']) assert.equal((await a.api('config', { offPeak: false }, source))[0], 403);
  const secret = randomUUID();
  const [bad, error] = await a.api('config', { offPeak: secret });
  assert.equal(bad, 400); assert.ok(!JSON.stringify(error).includes(secret));
  assert.equal((await a.api('config', { offPeak: false }))[1].offPeak, false);
  assert.equal((await a.api('config'))[1].offPeak, false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(a.conf, 'flow/config.json'))).offPeak, false);
  assert.match(JSON.stringify((await a.api('audit'))[1]), /闲时单错峰关闭/);
  assert.ok(!Object.hasOwn(await a.view(j), 'offPeakAt'));
  a.clock.time = at('13:00'); await a.pump(); assert.equal(j.status, 'queued');
  a.clock.time = at('03:00','08'); a.p.peak = tariff([[0,24]],week); await a.pump();
  assert.equal(j.status, 'preparing'); assert.match(j.log, /夜里/);
});

for (const linux of [true,false]) test('9、10　' + (linux ? 'Linux 执行机' : 'Windows 本机回环') + '按自己的报到时段领单', async t => {
  const a = control(t, linux ? {} : { edition: 'loop', localControl: true });
  const home = fixture(t), signer = windowSigner(home.dir), name = linux ? 'worker' : 'local-pc';
  // 直接写配置文件：校验按宿主平台拒收 bwrap，Windows 上模拟 Linux 节点得绕过（同 run-slots.test.js）
  platform.privateWrite(path.join(home.dir, 'node.json'), JSON.stringify({ ...home.config, name, isolation: linux ? 'bwrap' : 'off', autoConcurrency: linux }));
  const { token } = await a.f.nodes.register({ action: 'add', name, windowProof: signer.sign({}) });
  // VPS 在 12 点已是低谷，节点到 13 点才是低谷。
  const [id, model] = [randomUUID(), randomUUID()], key = randomUUID();
  const host = randomUUID() + '.invalid', url = 'https://' + host, email = randomUUID() + '@' + host;
  const state = { groups: { mid: [{ ref: id + '/' + model, free: false }] }, providers: {
    [id]: { limit: 2, longOnly: false, peak: { ...tariff([[9,13]]), avoid: true }, key, baseURL: url, account: email }
  } };
  const delivered = [], started = [], polls = [];
  const worker = agent({ dir: home.dir, token, publicKey: signer.publicKey, now: a.now,
    hostPlatform: linux ? 'linux' : 'win32', power: false, readRunCounters: () => ({ memFree: 8 * 1024 ** 3, total: 10, idle: 8 }),
    gatewayStatus: () => state, gatewaySync: async () => [],
    gatewayService: { ensure() {}, stop() {}, status: () => ({ state: 'running', port: 1 }), routes: () => state.groups },
    leaseFactory: () => ({ recover() {}, receipts() {}, acknowledge() {}, start: () => ({}), finish() {} }),
    inspectBox: async () => ({ ok: true }), inspect: async () => ({ opencode: { installed: true, loggedIn: true } }),
    selfCheck: async () => [], disk: async () => ({ free: 4 * 1024 ** 3, minimum: 0 }), cleanIdle: async () => {},
    runJob: ({ spec }) => { started.push(spec.id); return new Promise(() => {}); },
    post: async (route, body) => {
      if (route === 'poll') polls.push(body);
      const reply = await a.f.nodes.handle(name, '/node/' + route, body);
      if (route === 'poll') delivered.push(...reply.jobs.map(s => s.id));
      return reply;
    } });
  t.after(() => worker.stop());
  await worker.step();
  const j = await a.f._t.create({ node: name, project: 'demo', mode: 'read', executor: 'opencode',
    model: 'vpsc/group/mid', title: '检查项目', prompt: '检查项目', idle: true });
  await worker.step();
  assert.deepEqual(polls.at(-1).gatewayPeaks, { mid: [{ days: weekdays, hours: [[9,13]] }] });
  const view = await a.view(j);
  for (const value of [id, model, key, token, host, url, email]) {
    assert.ok(!JSON.stringify(polls).includes(value)); assert.ok(!JSON.stringify(view).includes(value));
  }
  a.clock.time = at('12:05'); await worker.step();
  assert.deepEqual(delivered, []); assert.equal((await a.view(j)).offPeakAt, at('13:00'));
  a.clock.time = at('13:00'); await worker.step();
  if (!linux) {
    assert.deepEqual(delivered, []); // 本机仍要走原有窗口签批。
    const waiting = await a.view(j);
    assert.equal(waiting.status, 'awaiting-start');
    const b = { action: 'node-approve', id: j.id, specHash: proto.specHash(waiting.start) };
    a.f.nodes.approve(j, { ...b, windowProof: signer.sign(b) });
    await worker.step();
  }
  await turn(); assert.deepEqual(delivered, [j.id]); assert.deepEqual(started, [j.id]);
  assert.match((await a.view(j)).log, /低谷价时段开跑/);
  assert.ok(!Object.hasOwn(await a.view(j), 'offPeakAt'));
});

test('9、10　旧节点或坏表整段回退；同组多个候选时只取这单用得上的表', async t => {
  const a = control(t), name = 'worker', id = randomUUID(), model = randomUUID(), other = randomUUID();
  const groups = { mid: [{ ref: id + '/' + model, free: false }, { ref: other + '/m', free: true }] };
  const state = { groups, providers: { [id]: { limit: 2 }, [other]: { limit: 2, longOnly: true, peak: tariff() } } };
  const ids = providerIds(groups), report = peakReport(state, groups, ids);
  const gatewayLimits = ids.map(id => ({ limit: 2, longOnly: !!state.providers[id].longOnly }));
  await a.f.nodes.register({ action: 'add', name });
  await a.f.nodes.handle(name, '/node/hello', { v: 1, node: name, platform: 'linux', version: '1', concurrency: 2,
    sandboxed: 'bwrap', requiresApproval: false, gateway: groups, projects: [{ id: 'demo', label: '项目', path: '/project' }],
    executors: [{ id: 'opencode' }] });
  const poll = extra => a.f.nodes.handle(name, '/node/poll', { v: 1, running: [], ...extra });
  await poll({ ...report, gatewayLimits });
  const base = { node: name, project: 'demo', subdir: '', executor: 'opencode', model: 'vpsc/group/mid', cwd: '/project' };
  assert.deepEqual(a.f.nodes.peaksForJob(base), []);
  assert.equal(a.f.nodes.peaksForJob({ ...base, level: 'heavy' }).length, 1);
  assert.deepEqual(a.f.nodes.peaksForJob({ ...base, level: 'heavy', model: 'vpsc/' + groups.mid[0].ref }), []);
  const j = a.enqueue('legacy', { ...base, level: 'heavy', nodeAttempt: 1, createdAt: a.now() - 86400e3 });
  const valid = { mid: [{ days: weekdays, hours: [[9,12]] }] };
  assert.deepEqual((await poll({ gatewayPeaks: valid })).jobs, []);
  assert.equal(j.offPeakAt, at('12:00'));
  for (const wrong of [{ hours: [[2,25]], days: [1] }, { hours: [[2,2]], days: [1] },
    { hours: [[0,1]], days: [8] }, { hours: [[0,1]], days: [1], extra: randomUUID() },
    { hours: Array(25).fill([0,1]), days: [1] }, { hours: [[0,1]], days: Array(8).fill(1) }]) {
    const b = proto.checkPoll({ v: 1, running: [], gatewayPeaks: { ...valid, light: [wrong] } });
    assert.ok(!Object.hasOwn(b, 'gatewayPeaks'));
  }
  for (const bad of [{ ...valid, heavy: Array(129).fill(valid.mid[0]) }, { ...valid, [randomUUID()]: [] }]) {
    assert.equal(proto.checkPoll({ v: 1, running: [], gatewayPeaks: bad }).gatewayPeaks, undefined);
  }
  const deep = { ...valid, light: [Array.from({ length: 40 }).reduce(value => [value], 1)] };
  assert.equal(proto.checkPoll({ v: 1, running: [], gatewayPeaks: deep }).gatewayPeaks, undefined);
  const broken = { gatewayPeaks: valid, gatewayPeakSlots: { mid: [1536] }, gatewayLimits };
  const reply = await poll(broken);
  assert.deepEqual(reply.jobs.map(x => x.id), [j.id]); assert.equal(j.offPeakAt, undefined);
  assert.match(j.log, /已经等了 24 小时/);
  j.status = 'done';
  const deferred = a.enqueue('defer', { ...base, nodeAttempt: 1 });
  a.clock.time = at('12:00');
  assert.deepEqual((await poll({ gatewayPeaks: valid })).jobs.map(x => x.id), [deferred.id]);
  const changed = { mid: [{ days: weekdays, hours: [[12,14]] }] };
  const back = await poll({ gatewayPeaks: changed, deferred: [{ id: deferred.id, attempt: 1 }] });
  assert.deepEqual(back.jobs, []); assert.equal(deferred.offPeakAt, at('14:00'));
  a.clock.time = at('14:00');
  assert.deepEqual((await poll({ gatewayPeaks: changed })).jobs.map(x => [x.id,x.attempt]), [[deferred.id,1]]);
  deferred.status = 'done';
  const old = a.enqueue('no-field', { ...base, nodeAttempt: 1 });
  assert.deepEqual((await poll({})).jobs, []); assert.ok(!Object.hasOwn(await a.view(old), 'offPeakAt'));
  a.clock.time = at('02:00','08'); assert.deepEqual((await poll({})).jobs.map(x => x.id), [old.id]);
});

test('10　slotStatus 由配置取倍率，从注入的健康状态取冷却，报到只保留白名单', async t => {
  const a = control(t), [id, model] = a.privateNames, key = randomUUID(), url = 'https://' + randomUUID() + '.invalid';
  writeText(path.join(a.dir, 'token'), key);
  writeJson(path.join(a.dir, 'gateway.json'), { providers: [{ id, kind: 'openai', baseURL: url, keyFile: 'unused',
    models: [model] }], groups: { light: [id + '/' + model] }, peaks: { [id]: { ...tariff(), avoid: true } } });
  for (const cooling of [false,true]) {
    const status = await slotStatus({ dir: a.dir, call: async (method, route) => {
      assert.equal(method, 'GET'); assert.equal(route, '/_vpsc/status');
      return { providers: { [id]: { loaded: true, available: true, cooling } } };
    } });
    const report = peakReport(status, status.groups, providerIds(status.groups));
    if (cooling) assert.deepEqual(report, {});
    else assert.deepEqual(report.gatewayPeaks, { light: [{ days: weekdays, hours: [[9,12],[14,18]] }] });
    for (const value of [id, model, key, url]) assert.ok(!JSON.stringify(report).includes(value));
  }
});
