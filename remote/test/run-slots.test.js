'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { slots, gatewayFree, details } = require('../run-slots.js');
const { counters, sampler } = require('../platform/run-sampler.js');
const { slotStatus } = require('../flow-gateway.js');
const { writeJson, writeText } = require('../jsonfile.js');
const flow = require('../flow.js');
const { agent } = require('../../local/node-agent.js');
const { controller } = require('../../local/node-console.js');
const config = require('../../local/node-config.js');
const proto = require('../node-proto.js');
const platform = require('../platform/index.js');
const { fixture } = require('./helpers/home-node.js');
const { windowSigner } = require('../../local/window-sign.js');
const GiB = 1024 ** 3;
const limit = (resources, more) => slots({ cap: 6, running: 0, queued: 7, resources, ...more });
const raw = gib => ({ memFree: gib * GiB, total: 100, idle: 80 });
const gw = (group = 'mid') => ({ executor: 'opencode', model: 'vpsc/group/' + group });
function snapshot() {
  return { groups: { mid: ['p/a','p/b','q/c','long/d'].map(ref => ({ ref })), light: [{ ref: 'other/e' }], heavy: [{ ref: 'long/d' }] },
    providers: { p: { limit: 2 }, q: { limit: 1 }, long: { limit: 1, longOnly: true }, other: { limit: null } } };
}
test('1、4：固定、上限、队列、内存、底线和网关优先级', () => {
  const tight = { memFree: 0 }, gateway = { state: snapshot(), job: gw(), active: [gw(), gw(), gw()] };
  const cases = [
    [tight, { auto: false, gateway, queued: 0 }, 6, 'fixed'], [null, {}, 6, 'cap'],
    [null, { queued: 0 }, 0, 'queue'], [null, { running: 2, queued: 1 }, 3, 'queue'],
    [{ memFree: 7 * GiB }, {}, 4, 'memory'], [{ memFree: 2 * GiB }, { running: 2 }, 2, 'memory'],
    [tight, { running: 2 }, 1, 'memory'], [tight, {}, 1, 'floor'], [tight, { gateway }, 0, 'gateway'],
    [null, { running: 2, gateway: { ...gateway, active: [gw(), gw()] } }, 3, 'gateway'], [{ cpu: 95 }, { running: 2 }, 2, 'cpu']
  ];
  for (const [resources, args, n, reason] of cases) {
    const r = limit(resources, args); assert.deepEqual([r.n,r.reason], [n,reason]);
  }
  assert.equal(limit(tight).detail, '内存不足，只放 1 单');
});

test('3：按档位去重，同一家的多个模型共享空位，短单不借长单额度', () => {
  const state = snapshot(), room = (j, jobs = []) => gatewayFree(state, j, jobs, 6);
  assert.equal(room(gw()), 3);
  assert.equal(room(gw(), [gw(), gw(), gw(), { executor: 'codex' }]), 0);
  assert.equal(room(gw('heavy'), [gw(), gw(), gw()]), 1);
  assert.equal(room({ ...gw(), model: 'vpsc/q/c' }), 1);
  assert.equal(room(gw('light')), undefined);
  assert.equal(room({ executor: 'claude', model: 'vpsc/group/mid' }), undefined);
  state.groups.mid.push({ ref: 'other/e', free: true });
  assert.equal(room({ ...gw(), policy: { sensitive: true } }), 3);
  assert.equal(room(gw()), undefined);
  state.groups.mid.pop();
  state.groups.light.push({ ref: 'p/a' });
  assert.equal(room(gw(), [gw('light'), gw('light')]), 3);
});

test('5：Linux / Windows 计数器、15 秒缓存和三次 CPU 中位数', () => {
  const linux = counters('linux', file => file.endsWith('meminfo') ? 'MemFree: 8 kB\nMemAvailable: 7340032 kB\n' : 'cpu 10 2 3 20 5 1 2 1 7 3\n');
  assert.deepEqual(linux, { memFree: 7 * GiB, total: 44, idle: 25 });
  assert.deepEqual(counters('win32', undefined, { freemem: () => 3 * GiB, cpus: () =>
    [{ times: { user: 10, idle: 30 } }, { times: { sys: 5, idle: 5 } }] }), { memFree: 3 * GiB, total: 50, idle: 35 });
  for (const sequence of [[95,95,40],[40,40,95]]) {
    let now = 0, total = 100, idle = 20, used = 0;
    const read = sampler(() => ({ total, idle, memFree: [7,2,8,7][used++] * GiB }), () => now);
    read(2);
    for (const cpu of sequence) { now += 15000; total += 100; idle += 100 - cpu; read(2); }
    const result = read(3);
    assert.equal(result.cpu, sequence[0]);
    assert.equal(result.memFree, 7 * GiB);
    assert.equal(result.sampledRunning, 2);
    assert.equal(used, 4);
    assert.equal(limit(result, { running: 2 }).n, sequence[0] === 95 ? 2 : 6);
  }
});

function control(t, options = {}, base = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slots-')), conf = path.join(dir, 'conf');
  const f = flow({ HOME: dir, CONF_DIR: conf, ...base }, { noTimers: true, offlineExecutors: true, readRunCounters: () => raw(32), ...options });
  t.after(() => { f._t.saveNow(); fs.rmSync(dir, { recursive: true, force: true }); });
  const api = (route, body, source = 'console') => f.handle(route, body ? 'POST' : 'GET', new URLSearchParams(), () => body, source);
  return { f, api, conf, dir };
}
function job(id, more) {
  return { id, status: 'queued', log: '', cwd: '/project', mode: 'read', title: '检查', prompt: '检查项目', executor: 'codex',
    model: 'demo', account: 'auto', createdAt: Date.now(), retries: 0, ...more };
}
test('2、6、8：VPS pump 缓存、混合队列、冷却恢复、读状态失败放行，固定模式回到上限', async t => {
  const state = snapshot(), started = [], secrets = [randomUUID(), randomUUID(), randomUUID() + '@example.invalid', 'worker-' + randomUUID() + '.invalid'];
  let now = 1, fail = false, calls = 0, memory = 32;
  const { f, api } = control(t, { now: () => now, readRunCounters: () => raw(memory),
    gatewayStatus: () => { calls++; if (fail) throw Error(secrets.join(' ')); return state; },
    runSpec: s => { started.push(s.id); return new Promise(() => {}); } });
  f.cfg().maxRun = 5;
  const jobs = f._t.jobs();
  jobs.push(...['a','b','c','d'].map(id => job(id, gw())), job('subscription'));
  async function pump() { await Promise.all([f._t.pump(), f._t.pump()]); await new Promise(r => setImmediate(r)); }
  await pump();
  assert.deepEqual(started, ['a','b','c','subscription']);
  assert.equal(jobs[3].status, 'queued');
  assert.match(jobs[3].log, /等网关空位/);
  assert.equal(jobs[3].retries, 0);
  assert.equal(calls, 1);
  jobs[0].status = 'done';
  state.providers.q.limit = 0; now += 15000; await pump();
  assert.equal(started.length, 4);
  state.providers.q.limit = 1; now += 15000; await pump();
  assert.equal(started.at(-1), 'd');
  jobs.push(job('offline', gw())); now += 15000; fail = true; await pump();
  assert.equal(started.at(-1), 'offline');
  for (const j of jobs) j.status = 'done';
  memory = 0; now += 15000; await pump(); now += 15000; await pump();
  jobs.push(...['e','f','g','h','i','j'].map(id => job(id, id === 'f' ? gw() : {})));
  await pump();
  assert.equal(jobs.filter(j => j.status === 'preparing').length, 1);
  now += 15000;
  const callsBeforeFixed = calls;
  const [code, config] = await api('/flow/config', { auto_run: false });
  await pump();
  assert.equal(code, 200); assert.equal(config.effectiveRun.reason, 'fixed');
  assert.equal(jobs.filter(j => j.status === 'preparing').length, 5);
  assert.equal(calls, callsBeforeFixed);
  for (const value of secrets) assert.ok(!JSON.stringify([jobs.map(j => j.log), config]).includes(value));
});

test('4、6：VPS 内存降到 2 GiB 时保留在跑的两单，恢复后使用新样本放单', async t => {
  let now = 0, memory = 7;
  const started = [];
  const { f, api } = control(t, { now: () => now, readRunCounters: () => raw(memory),
    runSpec: spec => { started.push(spec.id); return new Promise(() => {}); } });
  f.cfg().maxRun = 6;
  const jobs = f._t.jobs();
  const pump = async () => { await f._t.pump(); await new Promise(resolve => setImmediate(resolve)); };
  jobs.push(job('one'), job('two'));
  await pump();
  memory = 2;
  for (let i = 0; i < 2; i++) { now += 15000; await pump(); }
  jobs.push(job('three'));
  await pump();
  assert.deepEqual(started, ['one', 'two']);
  assert.deepEqual(jobs.map(j => j.status), ['preparing', 'preparing', 'queued']);
  const { effectiveRun } = (await api('/flow/config'))[1];
  assert.equal(effectiveRun.n, 2);
  assert.equal(effectiveRun.reason, 'memory');
  memory = 7;
  for (let i = 0; i < 2; i++) { now += 15000; await pump(); }
  assert.deepEqual(started, ['one', 'two', 'three']);
});

test('7、8：配置接口、持久化、同 max_run 的权限、审计和节点字段校验', async t => {
  const { f, api, conf, dir } = control(t);
  const get = async () => (await api('/flow/config'))[1];
  assert.equal((await get()).effectiveRun.n, 0);
  assert.deepEqual((await get()).runMem, { reserveGiB: 1, perJobGiB: 1.5 });
  assert.equal((await get()).autoRun, true); assert.equal((await get()).runResources, true);
  const marker = randomUUID();
  const body = { id: marker, via: marker, title: marker, auto_run: false, run_resources: false, run_mem: { reserveGiB: 0.5, perJobGiB: 8 } };
  for (const source of ['mcp','feishu']) assert.equal((await api('/flow/config', body, source))[0], 403);
  assert.equal((await api('/flow/config', body, 'client'))[0], 200);
  assert.equal((await get()).autoRun, false); assert.equal((await get()).runResources, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(conf,'flow/config.json'))).runMem, body.run_mem);
  const audit = JSON.stringify((await api('/flow/audit'))[1].list);
  for (const label of ['自动并发','按机器负载接单','并发内存设置']) assert.match(audit, new RegExp(label));
  assert.ok(!audit.includes(marker));
  for (const bad of [{ auto_run: marker }, { run_resources: 0 }, { run_mem: {} }, { run_mem: { reserveGiB: 9, perJobGiB: 1 } },
    { auto_run: true, run_mem: { reserveGiB: 1, perJobGiB: 0 } }]) {
    const [code, r] = await api('/flow/config', bad);
    assert.equal(code, 400); assert.ok(!JSON.stringify(r).includes(marker));
    assert.equal((await get()).autoRun, false);
  }
  assert.deepEqual((await api('/flow/config', { run_mem: null }))[1].runMem, { reserveGiB: 1, perJobGiB: 1.5 });
  f.cfg().runMem = { reserveGiB: 2, perJobGiB: marker, extra: marker };
  const fromDisk = await get();
  assert.deepEqual(fromDisk.runMem, { reserveGiB: 2, perJobGiB: 1.5 });
  assert.ok(!JSON.stringify(fromDisk).includes(marker));
  const base = { ...config.defaults(), name: 'test' };
  const b = { autoConcurrency: false, autoResources: true, memReserveGiB: 8, memPerJobGiB: 0.5 };
  for (const [k,v] of Object.entries(b)) {
    assert.equal(config.validate({ ...base, ...b }, dir)[k], v);
    assert.throws(() => config.validate({ ...base, [k]: marker }, dir));
    assert.equal(config.validate(base, dir)[k], undefined);
  }
  assert.throws(() => proto.checkPoll({ v: 1, running: [], effective: { ...(limit(null)), detail: marker, memFree: 1, cpu: null } }), e => !e.message.includes(marker));
});

test('N1 ③ 同时跑几单「自动」：上限按核数和内存算（1–10），新装默认自动，设了数字按数字', () => {
  const box = (cores, gib) => ({ availableParallelism: () => cores, totalmem: () => gib * GiB });
  assert.equal(config.autoCap(box(16, 32)), 8);
  assert.equal(config.autoCap(box(8, 16)), 4);
  assert.equal(config.autoCap(box(4, 8)), 2);
  assert.equal(config.autoCap(box(2, 4)), 1);
  assert.equal(config.autoCap(box(64, 256)), 10);
  assert.equal(config.autoCap({ cpus: () => Array(12), totalmem: () => 64 * GiB }), 6);
  assert.equal(config.defaults().concurrency, 0);
  assert.equal(config.capOf({ concurrency: 0 }, box(16, 32)), 8);
  assert.equal(config.capOf({ concurrency: 2 }, box(16, 32)), 2);
});

test('2、3、8：调度读取真实配置和状态白名单，只访问 status', async t => {
  const { dir } = control(t), secret = randomUUID(), host = 'worker-' + randomUUID() + '.invalid';
  assert.equal(await slotStatus({ dir }), null);
  writeText(path.join(dir, 'token'), secret);
  const upstream = { kind: 'openai', models: ['m'], baseURL: 'https://example.invalid/v1', keyFile: 'p.key' };
  const ids = ['open','cool','disabled','unloaded','down','unlimited'];
  writeJson(path.join(dir, 'gateway.json'), { providers: ids.map(id => ({ ...upstream, id,
    ...(id === 'unlimited' ? { longOnly: true } : { maxJobs: 2 }) })), groups: { mid: ids.map(id => id + '/m') } });
  const status = await slotStatus({ dir, call: async (method, route, headers) => {
    assert.equal(method, 'GET'); assert.equal(route, '/_vpsc/status'); assert.ok(headers['x-vpsc-token'] === secret);
    return { providers: Object.fromEntries(ids.map(id => [id, { loaded: id !== 'unloaded', available: id !== 'down',
      disabled: id === 'disabled' && secret, cooling: id === 'cool', url: host }])) };
  } });
  assert.equal(gatewayFree(status, gw(), [], 6), 2);
  assert.equal(gatewayFree(status, { ...gw(), level: 'heavy' }, [], 6), undefined);
  for (const value of [secret, host, upstream.keyFile, upstream.baseURL]) assert.ok(!JSON.stringify(status).includes(value));
  const unloaded = await slotStatus({ dir, call: () => ({ providers: {} }) });
  assert.equal(gatewayFree(unloaded, gw(), [], 6), 0);
  assert.equal(await slotStatus({ dir, port: 0 }), null);
  assert.equal(await slotStatus({ dir, call: () => { throw Error(secret); } }), null);
});

for (const [name, linux, manual, expected, concurrency = 3] of [
  ['无人值守 Linux 缺省按内存接单', true, undefined, 1],
  ['Windows 本机缺省接到设置上限', false, undefined, 3],
  ['Windows 本机手动开启后按内存接单', false, true, 1],
  ['Windows 本机选「自动」时不看负载开关、按内存接单', false, false, 1, 0]
]) test('6：' + name + '，start 拦住多派的单并保留已开单', async t => {
  const a = fixture(t), signer = windowSigner(a.dir), starts = [], polls = [], results = [];
  const cfg = { ...a.config, isolation: linux ? 'bwrap' : 'off', concurrency, ...(manual !== undefined && { autoResources: manual }) };
  platform.privateWrite(path.join(a.dir, 'node.json'), JSON.stringify(cfg)); // Windows 上节点配置要私有权限才读得进
  const sign = s => linux ? s : { ...s, approval: signer.sign({ action: 'node-approve', id: s.id, specHash: proto.specHash(s) }) };
  const specs = ['one','two','three'].map(id => sign({ ...a.spec, id }));
  // 模拟旧控制面一次回四张，其中第一张经网关，当前没有网关空位。
  specs.unshift(sign({ ...a.spec, id: 'gw', ...gw(), gateway: { group: 'mid', sensitive: false, long: false,
    tokenBudget: 10000, amountBudget: null, mins: 10 } }));
  const state = snapshot();
  state.providers.p.limit = state.providers.q.limit = 0;
  const worker = agent({ dir: a.dir, publicKey: signer.publicKey, token: randomUUID(), hostPlatform: linux ? 'linux' : 'win32',
    readRunCounters: () => raw(0.25), gatewayStatus: () => state,
    gatewayService: { ensure() {}, stop() {}, status: () => ({ state: 'running' }), routes: () => state.groups },
    gatewaySync: async () => [], inspectBox: async () => ({ ok: true }), inspect: async () => ({ codex: { installed: true, loggedIn: true } }),
    selfCheck: async () => [], disk: async () => ({ free: 4 * GiB, minimum: 0 }), cleanIdle: async () => {}, power: false,
    runJob: ({ spec, signal }) => { starts.push({ id: spec.id, signal }); return new Promise(() => {}); },
    post: async (route, b) => {
      if (route === 'hello') { assert.equal(b.requiresApproval, !linux); return { leaseMs: 90000 }; }
      if (route === 'poll') { polls.push(b); return { jobs: polls.length === 1 ? specs : [], apply: [], cancel: [] }; }
      if (route === 'result') results.push(b);
      return {};
    } });
  t.after(() => worker.stop());
  await worker.step(); await worker.step();
  assert.deepEqual(starts.map(j => j.id), ['one','two','three'].slice(0, expected));
  assert.equal(polls[0].effective.n, 0);
  assert.ok(polls[1].effective.n <= expected);
  assert.equal(polls[1].deferred.length, specs.length - expected);
  assert.ok(starts.every(j => !j.signal.aborted)); assert.deepEqual(results, []);
  const status = controller(a.dir, () => 0).status();
  assert.equal(status.effective.memFree, GiB / 4);
  assert.ok(status.effective.n <= expected);
  assert.deepEqual(config.read(a.dir), cfg);
});

test('6：控制面派远程单用节点上报的空位，老节点按 concurrency；按档位跳过冷却并保留原尝试', async t => {
  const { f } = control(t, { readRunCounters: () => raw(0) });
  const worker = 'worker';
  await f.nodes.register({ action: 'add', name: worker });
  await f.nodes.handle(worker, '/node/hello', { v: 1, node: worker, version: '1', platform: 'linux', concurrency: 4,
    sandboxed: 'bwrap', requiresApproval: false, gateway: { mid: [{ ref: 'p/m', free: false }] },
    executors: [{ id: 'codex' }, { id: 'opencode' }], projects: [{ id: 'demo', label: '项目', path: '/project' }] });
  const jobs = f._t.jobs(), poll = (extra, running = []) => f.nodes.handle(worker, '/node/poll', { v: 1, running, ...extra });
  const queued = (id, more) => job(id, { node: worker, project: 'demo', nodeAttempt: 1, ...more });
  jobs.push(queued('gateway', gw()), queued('direct'), queued('more'), queued('old'));
  const room = { n: 2, reason: 'memory', detail: '空闲内存 4.0 GiB，按每单 1.5 GiB 计算', memFree: 4 * GiB, cpu: 20 };
  const noDemand = await poll({ effective: { ...room, n: 0, reason: 'queue', detail: details.queue }, queued: 0 });
  assert.deepEqual(noDemand.jobs, []);
  assert.equal(noDemand.queued, 4);
  assert.equal(noDemand.refreshDemand, true);
  assert.ok(jobs.every(j => j.status === 'queued'));
  const reply = await poll({ effective: room, queued: noDemand.queued, gatewayLimits: [{ limit: 0, longOnly: false }] });
  assert.deepEqual(reply.jobs.map(j => j.id), ['direct','more']);
  assert.equal(jobs[0].status, 'queued'); assert.match(jobs[0].log, /等网关空位/);
  assert.equal(jobs[0].nodeAttempt, 1);
  const running = reply.jobs.map(({ id, attempt }) => ({ id, attempt }));
  const empty = await poll({ effective: room }, running);
  assert.equal(empty.jobs.length, 0);
  const legacy = await poll({}, running);
  assert.deepEqual(legacy.jobs.map(j => j.id), ['gateway','old']);
  assert.equal(legacy.jobs[0].attempt, 1);
  const stillRunning = [...running, { id: 'old', attempt: 1 }];
  const held = await poll({ effective: room, deferred: [{ id: 'gateway', attempt: 1 }] }, stillRunning);
  assert.deepEqual(held.jobs, []);
  assert.equal(jobs[0].status, 'queued'); assert.equal(jobs[0].nodeAttempt, 1);
  const resumed = await poll({}, stillRunning);
  assert.deepEqual(resumed.jobs.map(({ id,attempt }) => [id,attempt]), [['gateway',1]]);
});

test('6：回环控制面的开单上限只管自身，本机节点取自己的负载', async t => {
  const a = fixture(t), { f, api } = control(t, { readRunCounters: () => raw(0) }, { edition: 'loop', localControl: true });
  const signer = windowSigner(a.dir), node = 'local-pc';
  config.save(a.dir, { ...a.config, name: node });
  const { token } = await f.nodes.register({ action: 'add', name: node, windowProof: signer.sign({}) });
  const started = [], worker = agent({ dir: a.dir, token, publicKey: signer.publicKey, hostPlatform: 'win32',
    inspect: async () => ({ codex: { installed: true, loggedIn: true } }), selfCheck: async () => [],
    disk: async () => ({ free: GiB, minimum: 0 }), readRunCounters: () => raw(0), power: false,
    post: (route, body) => f.nodes.handle(node, '/node/' + route, body),
    runJob: ({ spec }) => { started.push(spec.id); return new Promise(() => {}); } });
  t.after(() => worker.stop());
  await worker.step();
  for (const id of ['loop1','loop2']) {
    const j = await f._t.create({ node, project: 'demo', executor: 'codex', mode: 'read', title: id, prompt: '查看项目', model: 'demo' });
    const [, view] = await f.handle('/flow/job', 'GET', new URLSearchParams({ id: j.id }), () => ({}), 'console');
    const b = { action: 'node-approve', id: j.id, specHash: proto.specHash(view.start) };
    f.nodes.approve(j, { ...b, windowProof: signer.sign(b) });
  }
  await f._t.pump();
  assert.ok(f._t.jobs().every(j => j.status === 'queued'));
  const [code, cfg] = await api('/flow/config');
  assert.equal(code, 200); assert.equal(cfg.effectiveRun.reason, 'queue'); assert.equal(cfg.effectiveRun.n, 0);
  await worker.step();
  assert.deepEqual(started, f._t.jobs().map(j => j.id));
  assert.equal(controller(a.dir, () => 0).status().effective.n, 2);
});
