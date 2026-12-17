'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const flow = require('../flow.js');
const traces = require('../gateway-trace.js');
const { writeText, writeJson } = require('../jsonfile.js');
const platform = require('../platform/index.js');
const { nodeLeases } = require('../node-gateway.js');
const { agent } = require('../../local/node-agent.js');
const { fixture } = require('./helpers/home-node.js');
const { windowSigner } = require('../../local/window-sign.js');
const proto = require('../node-proto.js');

const base = Date.UTC(2026, 11, 7);
const sum = { requests: 3, tokens: 15, amount: 0.2 };
function sample() {
  return traces.timeline([[20,20,5,'rate'], [0,30,null,null], [60,10,9,'rate']].map(([offset,elapsedMs,ttfbMs,errKind]) =>
    ({ t: base + offset, elapsedMs, ttfbMs, errKind, status: errKind ? 429 : 200, group: 'mid',
      provider: 'p', model: 'm', attempts: 1, runId: 'unit', input: 2, cacheRead: 2, cacheWrite: 1 })), 'unit');
}
function job(id, fields) {
  return { id, mode: 'read', status: 'running', executor: 'opencode', model: 'vpsc/group/mid',
    createdAt: base, startedAt: base, cwd: '/project', log: '', files: [], prompt: '检查', title: '检查', ...fields };
}
async function detail(f, id) {
  const [code, data] = await f.handle('/flow/job','GET', new URLSearchParams({ id }), null, 'console');
  assert.equal(code, 200, data.error); return data;
}
function privateTrace(dir, id) {
  const file = traces.file(dir, id);
  if (process.platform === 'win32') return JSON.parse(platform.readGatewaySecret(file));
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  return JSON.parse(fs.readFileSync(file));
}
test('C8 并集合并重叠、空档不计，分位数略过空值', () => {
  assert.deepEqual(sample().summary, { requests: 3, errors: { rate: 2 }, ttfbP50: 5, ttfbMax: 9,
    slowest: 0, busyMs: 50, firstAt: base, lastAt: base + 70, inputTotal: 15, cacheRead: 6, cacheHitRate: 0.4 });
  assert.deepEqual(traces.timeline([], 'unit').summary, { requests: 0, errors: {}, ttfbP50: null, ttfbMax: null,
    slowest: null, busyMs: 0, firstAt: null, lastAt: null, inputTotal: 0, cacheRead: 0, cacheHitRate: null });
});

test('时间线按整单算缓存，兼容旧记录，拒绝伪造比率和额外名称', t => {
  const trace = traces.timeline(Array.from({ length: 201 }, (_, t) =>
    ({ runId: 'j', model: 'm', t, input: 1, cacheRead: t ? 0 : 201 })), 'j');
  assert.equal(trace.summary.cacheHitRate, 0.5);
  assert.equal(trace.rows.length, 200);
  assert.ok(trace.rows.every(r => r.cacheHitRate === 0));
  assert.ok(traces.valid(trace));
  const undercount = structuredClone(trace);
  Object.assign(undercount.summary, { inputTotal: 2, cacheRead: 1 });
  assert.equal(traces.valid(undercount), false);
  const old = sample();
  for (const r of old.rows) delete r.cacheHitRate;
  for (const k of ['inputTotal', 'cacheRead', 'cacheHitRate']) delete old.summary[k];
  assert.ok(traces.valid(old));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cache-trace-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  platform.privateDir(path.join(dir, 'flow'));
  traces.store(dir, 'old', old);
  assert.deepEqual(traces.read(dir, 'old'), sample());
  assert.deepEqual(privateTrace(dir, 'old'), old, '只补算，不改写历史文件');
  const mismatch = sample();
  Object.assign(mismatch.summary, { inputTotal: 10, cacheRead: 4 });
  assert.equal(traces.valid(mismatch), false);
  for (const value of [0.1, 1.2, -1, '0.4', Infinity, null]) {
    const t = sample();
    t.rows[0].cacheHitRate = value;
    assert.equal(traces.valid(t), false);
    const s = sample();
    s.summary.cacheHitRate = value;
    assert.equal(traces.valid(s), false);
  }
  const extra = sample();
  extra.summary.byModel = { 'unverified.internal': 1 };
  assert.equal(traces.valid(extra), false);
});

test('缓存封顶标记 cacheClamped 沿白名单落盘并校验真伪', t => {
  const clamped = traces.timeline([
    { runId: 'c1', model: 'm', provider: 'p', group: 'mid', t: base, status: 200, elapsedMs: 10, attempts: 1, input: 0, cacheRead: 150, cacheWrite: 0, cacheClamped: true },
  ], 'c1');
  assert.equal(clamped.rows[0].cacheHitRate, 1);
  assert.equal(clamped.rows[0].cacheClamped, true);
  assert.equal(clamped.summary.cacheHitRate, 1);
  assert.equal(clamped.summary.cacheClamped, true);
  assert.ok(traces.valid(clamped));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cache-clamped-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  platform.privateDir(path.join(dir, 'flow'));
  traces.store(dir, 'c1', clamped);
  assert.deepEqual(traces.read(dir, 'c1'), clamped);
  const trunc = traces.timeline(Array.from({ length: 201 }, (_, i) => ({
    runId: 'c2', model: 'm', provider: 'p', group: 'mid', t: base + i, status: 200, elapsedMs: 1, attempts: 1,
    input: i ? 10 : 0, cacheRead: i ? 0 : 100, cacheWrite: 0, ...(i === 0 && { cacheClamped: true }),
  })), 'c2');
  assert.equal(trunc.rows.some(r => r.cacheClamped), false);
  assert.equal(trunc.summary.cacheClamped, true);
  assert.ok(traces.valid(trunc));
  for (const bad of [false, 1, 'true', null]) {
    const r = structuredClone(clamped); r.rows[0].cacheClamped = bad;
    assert.equal(traces.valid(r), false);
    const s = structuredClone(clamped); s.summary.cacheClamped = bad;
    assert.equal(traces.valid(s), false);
  }
  const missingSummary = structuredClone(clamped); delete missingSummary.summary.cacheClamped;
  assert.equal(traces.valid(missingSummary), false);
  const forgedSummary = sample(); forgedSummary.summary.cacheClamped = true;
  assert.equal(traces.valid(forgedSummary), false);
  const zeroRead = structuredClone(clamped); zeroRead.rows[0].cacheRead = 0; zeroRead.rows[0].cacheHitRate = null;
  zeroRead.summary.cacheRead = 0; zeroRead.summary.inputTotal = 0; zeroRead.summary.cacheHitRate = null;
  assert.equal(traces.valid(zeroRead), false);
});

test('C8 VPS 详情复用、结算失败补取、重启读私有文件与清理', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-c8-'));
  let now = base + 150, fail = false;
  const calls = [], marker = randomUUID();
  const options = { noTimers: true, offlineExecutors: true, now: () => now, gatewayCall: async (method, route) => {
    calls.push(route);
    if (route.startsWith('/_vpsc/usage?')) return sum;
    if (fail) throw Error(marker);
    assert.equal(route, '/_vpsc/trace?runId=unit'); return sample();
  } };
  const control = () => flow({ HOME: dir, CONF_DIR: dir }, options);
  let f = control();
  t.after(() => { f._t.saveNow(); fs.rmSync(dir, { recursive: true, force: true }); });
  writeText(path.join(dir, 'token'), randomUUID());
  const j = job('unit', { gatewayLease: 'usage' });
  f._t.jobs().push(j);
  const [a,b] = await Promise.all([detail(f,j.id), detail(f,j.id)]);
  assert.deepEqual(a.gatewayTrace, { ...sample(), live: true }); assert.equal(b.gatewayShare, 0.33);
  assert.deepEqual(a.gatewayCache, { channel: 'gateway', byModel: { m: { inputTotal: 15, cacheRead: 6, cacheHitRate: 0.4 } } });
  j.status = 'verifying'; now += 4999;
  assert.equal((await detail(f,j.id)).gatewayShare, 0.01); assert.equal(calls.length, 1);
  now++; await detail(f,j.id); assert.equal(calls.length, 2);
  j.status = 'done'; j.endedAt = base + 40; fail = true;
  await f._t.recoverInterrupted();
  assert.deepEqual(j.gateway, sum); assert.equal(j.gatewayLease, undefined);
  assert.match(j.log, /请求时间线暂未取到/); assert.ok(!j.log.includes(marker));
  assert.equal((await detail(f,j.id)).gatewayTrace, undefined);
  assert.deepEqual(calls.slice(2), ['/_vpsc/usage?runId=unit','/_vpsc/trace?runId=unit']);
  f = control(); fail = false;
  await f._t.recoverInterrupted(); assert.equal(calls.length, 5);
  assert.deepEqual(privateTrace(dir,j.id), sample());
  const saved = fs.readFileSync(path.join(dir, 'flow/jobs.json'), 'utf8');
  assert.ok(!saved.includes('ttfbMs') && !saved.includes(marker));
  fail = true; f = control();
  const done = await detail(f,j.id);
  assert.deepEqual(done.gatewayTrace, sample()); assert.equal(done.gatewayShare, 1); assert.equal(calls.length, 5);
  assert.deepEqual(done.gatewayCache, a.gatewayCache);
  const [code, deleted] = await f.handle('/flow/action','POST', new URLSearchParams(), () => ({ action: 'delete', id: j.id }), 'console');
  assert.equal(code, 200, deleted.error); assert.ok(!fs.existsSync(traces.file(dir,j.id)));
  const jobs = f._t.jobs(); jobs.push(job('old', { status: 'done' })); f._t.saveNow();
  traces.store(dir,'old',sample()); f = control();
  for (let i = 0; i < 80; i++) f._t.jobs().push(job('new' + i, { status: 'done' }));
  assert.ok(f._t.saveNow()); assert.ok(!fs.existsSync(traces.file(dir,'old')));
});

for (const hostPlatform of ['linux','win32']) test('C8 ' + hostPlatform + ' 节点回传、协议隔离、补记与详情', async t => {
  const a = fixture(t), loop = hostPlatform === 'win32', node = loop ? 'local-pc' : 'worker';
  let now = base + 150;
  t.mock.method(Date, 'now', () => now);
  platform.privateWrite(path.join(a.dir,'node.json'), JSON.stringify({ ...a.config, name: node,
    isolation: loop ? 'off' : 'bwrap', autoConcurrency: false }));
  const signer = windowSigner(a.dir), marker = randomUUID(), logs = [];
  const gatewayDir = platform.nodeGatewayDir(a.dir);
  platform.privateDir(gatewayDir);
  writeText(path.join(gatewayDir,'token'), marker);
  writeJson(path.join(gatewayDir,'gateway.json'), { providers: [
    { id: 'p', kind: 'openai', baseURL: 'https://unused.invalid', keyFile: 'unused', models: ['m'] }
  ], groups: { mid: ['p/m'] } });
  const routes = { mid: [{ ref: 'p/m', free: false }] };
  const port = 30951;
  let liveCalls = 0, fail = false;
  const f = flow({ HOME: a.temp, CONF_DIR: a.dir, edition: loop ? 'loop' : 'personal', localControl: loop },
    { now: () => now, noTimers: true, offlineExecutors: true, gatewayCall: async (_method, route, headers, _body, actualPort) => {
      assert.equal(route, '/_vpsc/trace?runId=unit'); assert.equal(actualPort, port);
      assert.ok(headers['x-vpsc-token'] === marker);
      liveCalls++; return sample();
    } });
  await f.nodes.register({ action: 'add', name: node });
  const send = (route, msg) => f.nodes.handle(node, '/node/' + route, msg);
  const j = job('unit', { node, nodeAttempt: 1, project: 'demo', cwd: 'node:' + node + '/demo' });
  const spec = { ...a.spec, executor: j.executor, model: j.model, mode: 'read', verify: '', gateway: {
    group: 'mid', sensitive: false, long: false, mins: 10, amountBudget: null, tokenBudget: 1000 } };
  if (loop) spec.approval = signer.sign({ action: 'node-approve', id: spec.id, specHash: proto.specHash(spec) });
  const service = { dir: gatewayDir, ensure() {}, stop() {}, status: () => ({ state: 'running', port }), routes: () => routes };
  writeJson(path.join(a.dir,'node.lock'), { pid: process.pid });
  writeJson(path.join(a.dir,'node-status.json'), { gatewayPid: process.pid, gateway: service.status() });
  let finishRun, pollCount = 0, returned;
  const finished = new Promise(resolve => { returned = resolve; });
  const worker = agent({ dir: a.dir, token: randomUUID(), publicKey: signer.publicKey, hostPlatform, now: () => now,
    power: false, powerStatus: null, readRunCounters: () => null, disk: async () => ({ free: 4 * 1024 ** 3, minimum: 0 }),
    gatewayService: service, gatewaySync: async () => [], gatewayStatus: () => null, cleanIdle: async () => {},
    inspectBox: async () => ({ ok: true }), inspect: async () => ({ opencode: { installed: true, loggedIn: true } }), selfCheck: async () => [],
    leaseFactory: opts => nodeLeases({ ...opts, log: (receipt, msg) => { logs.push(msg); opts.log(receipt, msg); },
      openProxy: () => ({ server: { address: () => ({ port: 30952 }) }, listen: async () => {}, close: async () => {} }),
      call: async (method, route) => {
        if (method === 'POST') return { id: 'lease', key: randomUUID() };
        if (method === 'DELETE') return {};
        if (route === '/v1/models') return { data: [{ id: 'group/mid' },{ id: 'p/m' }] };
        if (route.startsWith('/_vpsc/usage?')) return sum;
        assert.equal(route, '/_vpsc/trace?runId=unit'); if (fail) throw Error(marker);
        return sample();
      } }),
    runJob: () => new Promise(resolve => { finishRun = () => resolve({ v: 1, id: j.id, attempt: 1, status: 'ok',
      answer: '完成', rounds: 1, files: [], verifies: [] }); }),
    post: async (route,b) => {
      if (route === 'hello') return send(route,b);
      if (route === 'poll' && !pollCount++) { f._t.jobs().push(j); return { jobs: [spec], apply: [], cancel: [] }; }
      const reply = await send(route,b);
      if (route === 'result') returned(b);
      return reply;
    } });
  t.after(() => { worker.stop(); f._t.saveNow(); });
  await worker.step();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(typeof finishRun, 'function');
  const live = await detail(f,j.id);
  if (loop) {
    assert.equal(live.gatewayTrace.live, true); assert.equal(live.gatewayShare, 0.33);
    j.status = 'verifying'; now += 4999; await detail(f,j.id); assert.equal(liveCalls, 1);
    now++; await detail(f,j.id); assert.equal(liveCalls, 2);
  } else { assert.equal(live.gatewayTrace, undefined); assert.equal(liveCalls, 0); }
  fail = loop; finishRun();
  const result = await finished;
  assert.equal(j.status, 'done'); assert.deepEqual(j.gateway, sum);
  if (loop) {
    assert.equal(result.gateway.trace, undefined); assert.ok(logs.includes('请求时间线暂未取到'));
    assert.match(j.log, /请求时间线暂未取到/); assert.ok(!logs.join('').includes(marker)); fail = false;
    await worker.step(); // 下一次心跳补交已恢复的时间线
  } else assert.deepEqual(result.gateway.trace, sample());
  assert.deepEqual(privateTrace(a.dir,j.id), sample());
  assert.deepEqual((await detail(f,j.id)).gatewayTrace, sample());

  for (const [id, mutate] of Object.entries({
    valid() {}, old: g => { delete g.trace; }, count: g => { g.trace.rows = Array(201).fill(g.trace.rows[0]); },
    extra: g => { g.trace.rows[0].planAccount = marker; }, negative: g => { g.trace.rows[0].elapsedMs = -1; },
    kind: g => { g.trace.rows[0].errKind = marker; }, summary: g => { g.trace.summary.errors[marker] = 1; },
    infinite: g => { g.trace.summary.busyMs = Infinity; },
    host: g => { g.trace.rows[0].model = marker + '.internal'; },
    credential: g => { g.trace.rows[0].provider = marker; }
  })) {
    const next = job(id, { node, nodeAttempt: 1, project: 'demo', cwd: j.cwd });
    f._t.jobs().push(next);
    const gateway = { ...sum, trace: sample() }; mutate(gateway);
    const ack = await send('result', { ...result, id, gateway });
    assert.ok(ack.ok); assert.equal(next.status, 'done'); assert.deepEqual(next.gateway, sum);
    const d = await detail(f,id);
    const expected = ['valid','host','credential'].includes(id) ? sample() : undefined;
    if (id === 'host') expected.rows[0].model = null;
    if (id === 'credential') Object.assign(expected.rows[0], { provider: null, model: null });
    assert.equal(fs.existsSync(traces.file(a.dir,id)), Boolean(expected));
    assert.deepEqual(d.gatewayTrace, expected);
    if (expected) assert.deepEqual(d.gatewayCache.byModel.m, { inputTotal: id === 'valid' ? 15 : 10,
      cacheRead: id === 'valid' ? 6 : 4, cacheHitRate: 0.4 });
    assert.ok(!JSON.stringify([d,ack]).includes(marker));
  }
  f._t.saveNow();
  assert.ok(!fs.readFileSync(path.join(a.dir,'flow/jobs.json'),'utf8').includes('ttfbMs'));
});
