'use strict';
if (!require('../../tools/test/need-cloud.js')(__filename)) return; // 要用 cloud/：开源导出版没有云端时整份跳过
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const phonePush = require('../phone-push.js');
const phoneRelay = require('../phone-relay.js');
const cloudAccount = require('../cloud-account.js');
const { fixture } = require('../../cloud/test/relay-fixture.js');
const { fixture: windowFixture, deferred } = require('./helpers/loop-window.js');

const tick = () => new Promise(resolve => setImmediate(resolve));
const zero = { waiting: 0, done: 0, failed: 0 };
const secret = '秘密任务文本、/资料/原片.mov、任务号 secret-id、聊天和改动';

test('按单去重，缺镜头也需要处理，已忽略、配额和纯提示不算；只生成三个整数', () => {
  const needs = ['approve', 'pipe', 'concat-missing', 'code-approve', 'failed', 'conflict', 'notice', 'rules', 'cloud-quota'].map(kind => ({ kind, id: kind, title: secret, why: secret }));
  Object.assign(needs[1], { wait: 'approve', job: 'approve' });
  const sum = { needs, awaiting: 1, recent: [{ kind: 'failed', id: 'ignored' }],
    items: [{ id: 'approve', status: 'awaiting', title: secret }, { id: 'failed', status: 'failed' }] };
  assert.deepEqual(phonePush.countsOf(sum, 4), { waiting: 3, done: 4, failed: 2 });
  sum.needs = needs.filter(n => n.kind !== 'concat-missing');
  assert.deepEqual(phonePush.countsOf(sum, 4), { waiting: 2, done: 4, failed: 2 });
  assert.deepEqual(phonePush.countsOf({ awaiting: secret, title: secret, failed: secret }, secret), zero);
});

test('手机在线、离线都能报数，只有数量变化才报；加密通道中也有同样的计数，切换开关持久保存', async t => {
  const s = fixture(t), dir = path.join(s.dir, 'pc');
  fs.mkdirSync(dir);
  const wire = [], local = [];
  const fetchImpl = (url, opts) => {
    wire.push({ path: url.pathname, body: opts.body, auth: opts.headers.authorization });
    return s.request(url, opts);
  };
  const account = cloudAccount({ dir, fetchImpl, autoPoll: false, now: s.now });
  account.setBase(s.base);
  const login = await account.start();
  s.cloud.accounts.deviceDecide(await s.login(), login.userCode, true);
  s.clock.t += 6000; await account.pollOnce();
  assert.ok(account.loggedIn());
  wire.length = 0;
  const needs = [{ id: 'secret-id', kind: 'approve', title: secret, why: secret }];
  const jobs = [{ id: 'old', status: 'done', endedAt: s.now() - 1000 }, { id: 'secret-id', status: 'awaiting', prompt: secret }];
  const handle = async (p, m, q, body, source) => {
    local.push([p, source, m, q.toString(), body]);
    if (p === '/flow/summary') return [200, { needs, items: jobs.filter(j => j.status === 'awaiting'), live: 0 }];
    if (p === '/flow/status') return [200, { jobs }];
    return [404, {}];
  };
  const boot = () => phoneRelay({ dir, cloud: account, now: s.now, fetchImpl, handle, autoRun: false });
  const relay = boot();
  const toggle = on => relay.route('POST', null, () => ({ action: 'push', on }));
  const counts = () => wire.filter(x => x.path === '/v1/relay/counts').map(x => JSON.parse(x.body));
  assert.equal(relay.status().pushOn, true);
  assert.equal((await toggle('false'))[0], 400);
  await relay.flush();
  assert.deepEqual(wire, [], '没配手机不连云端');
  const { pairId, url } = await relay.pair();
  const [, code, key] = new URL(url).hash.slice(1).split('.');
  const { data: phone } = await s.call('POST', '/v1/relay/claim', '', { pairId, code });
  await relay.phones();
  s.clock.t += 61000;
  await relay.pullOnce('0'); await tick();
  assert.equal(relay.status().online, 0);
  assert.deepEqual(counts(), [{ waiting: 1, done: 0, failed: 0 }], '历史成功不回放');
  assert.deepEqual(local, [['/flow/summary', 'relay', 'GET', '', null], ['/flow/status', 'client', 'GET', '', null]]);
  jobs.push({ id: 'cancel', status: 'cancelled' }, { id: 'no', status: 'rejected' });
  needs[0].title = '另一个私密标题';
  s.clock.t += 2000; // 读数最多 2 秒一次
  await relay.flush(); await tick(); assert.equal(counts().length, 1);
  needs.length = 0;
  jobs[1].status = 'applied';
  jobs.push({ id: 'quick', status: 'done', title: secret, fileList: [{ path: secret }] });
  needs.push({ kind: 'conflict', id: 'secret-id2', why: secret });
  s.clock.t += 2000;
  await relay.flush(); await tick();
  assert.deepEqual(counts()[1], { waiting: 0, done: 2, failed: 1 }, '取消及拒绝不算完成，两次轮询间跑完的也能计入');
  await s.call('GET', '/v1/relay/feed?wait=0', phone.token);
  await relay.pullOnce('0'); await tick();
  const feed = await s.call('GET', '/v1/relay/feed?wait=0&since=0&epoch=' + phone.epoch, phone.token);
  const messages = feed.data.items.map(it => phoneRelay.unseal(Buffer.from(key, 'base64url'), phone.phone, 'd2p', it.data));
  assert.deepEqual(messages.find(m => m.k === 'counts'), { k: 'counts', waiting: 0, done: 2, failed: 1 });
  assert.ok(messages.find(m => m.k === 'snap').needs[0].why.includes('秘密'), '看板另走密文');
  assert.equal(counts().length, 2);
  for (const { path, body, auth } of wire) {
    if (path === '/v1/relay/counts') {
      assert.equal(auth, 'Bearer ' + account.token());
      assert.deepEqual(Object.keys(JSON.parse(body)).sort(), ['done', 'failed', 'waiting']);
    }
    assert.doesNotMatch(body || '', /秘密|secret-id|原片\.mov|私密标题/);
  }
  assert.deepEqual(await toggle(false), [200, { pushOn: false }]);
  await tick();
  assert.deepEqual(counts().at(-1), zero);
  const after = counts().length;
  needs.push({ kind: 'failed', id: 'err', title: secret });
  s.clock.t += 61000;
  await relay.pullOnce('0'); await tick();
  assert.equal(counts().length, after);
  const off = boot();
  assert.equal(off.status().pushOn, false); await off.flush(); off.stop();
  assert.equal(counts().length, after);
  assert.deepEqual(await toggle(true), [200, { pushOn: true }]);
  await relay.flush(); await tick();
  assert.deepEqual(counts().at(-1), { waiting: 0, done: 0, failed: 2 });
  relay.stop();
});

test('云端挂起不拖住在线通道，变化只保留最后一次，故障退避；设置没存好不能报成功', async () => {
  const first = deferred(), sent = [], channel = [];
  let waiting = 1, now = 0;
  const platform = { privateRead() { throw Object.assign(Error(), { code: 'ENOENT' }); }, privateWrite() { throw Error('disk'); } };
  const p = phonePush({ dir: '.', platform, now: () => now, token: () => 'device',
    handle: async () => [200, { awaiting: waiting, done: 0, needs: [], items: [] }],
    call: async (m, path, b) => { sent.push(b); if (sent.length === 1) return first.promise; throw Error('network'); } });
  const cycle = () => p.cycle(['a'], (id, m) => channel.push(m), () => false);
  await cycle(); waiting++; await cycle(); waiting++; await cycle();
  assert.equal(sent.length, 1); assert.equal(channel.length, 3);
  assert.deepEqual(channel.at(-1), { k: 'counts', ...zero, waiting: 3 });
  first.resolve({ ok: true }); await tick();
  assert.deepEqual(sent.map(x => x.waiting), [1, 3]);
  await cycle(); now = 29999; await cycle();
  assert.equal(sent.length, 2);
  now++; await cycle(); assert.equal(sent.length, 3);
  assert.throws(() => p.set(false), /保存/); assert.equal(p.enabled(), true);
});

test('从真实工作流读取等待、失败和完成，忽略失败或删除历史单不产生“做完”', async t => {
  const s = fixture(t), dir = path.join(s.dir, 'pc');
  fs.mkdirSync(dir);
  const flow = require('../flow.js')({ HOME: s.dir, CONF_DIR: dir, localControl: true, edition: 'loop',
    features: require('../features.js').enabled('loop') }, { noTimers: true, cloudFetch: s.request });
  const sent = [];
  const p = phonePush({ dir, platform: require('../platform/index.js'), token: () => 'device', handle: flow.handle,
    call: async (m, path, b) => sent.push(b) });
  const job = { id: 'mjob00001', status: 'awaiting', title: secret, prompt: secret, createdAt: Date.now(), log: secret,
    mode: 'write', executor: 'codex', cwd: s.dir, needsApproval: true, verify: '', files: [{ path: secret, add: 1, del: 2 }] };
  const failed = { ...job, id: 'mjob00002', status: 'failed', error: secret, endedAt: Date.now() };
  const old = { ...job, id: 'mjob00003', status: 'done', endedAt: Date.now() - 60000 };
  const jobs = flow._t.jobs(); jobs.push(job, failed, old);
  const cycle = () => p.cycle([], null, null);
  await cycle();
  assert.deepEqual(sent, [{ waiting: 1, failed: 1, done: 0 }]);
  job.status = 'applied'; job.appliedAt = Date.now(); failed.ack = true; jobs.pop();
  await cycle();
  assert.deepEqual(sent[1], { waiting: 0, failed: 0, done: 1 });
  jobs.push(old); await cycle(); assert.equal(sent.length, 2);
  jobs.push({ ...job, id: 'quick', status: 'done', appliedAt: null, endedAt: Date.now() });
  await cycle();
  assert.deepEqual(sent[2], { waiting: 0, failed: 0, done: 2 });
  assert.ok(!JSON.stringify(sent).includes(secret));
});

test('本机完成记录暂不可用也能报等待数，开关变化后丢弃迟到的旧读数', async () => {
  const sent = [], late = deferred();
  let n = 0;
  const p = phonePush({ dir: '.', token: () => 'device', call: async (m, path, b) => sent.push(b),
    platform: { privateRead: () => '{"on":true}', privateWrite() {} },
    handle: async path => {
      if (path === '/flow/summary') return [200, { awaiting: ++n }];
      if (n === 1) throw Error('missing');
      return late.promise;
    } });
  await p.cycle([], null, null);
  assert.deepEqual(sent, [{ ...zero, waiting: 1 }]);
  const pending = p.cycle([], null, null);
  await tick(); p.set(false); p.set(true);
  late.resolve([200, { jobs: [{ id: 'late', status: 'applied', appliedAt: Date.now() }] }]);
  await pending;
  assert.deepEqual(sent, [{ ...zero, waiting: 1 }, zero]);
});

test('实际工作流只允许电脑窗口查看、修改提醒，其他来源不能绕路调用', async t => {
  const s = fixture(t), dir = path.join(s.dir, 'pc');
  fs.mkdirSync(dir);
  const flow = require('../flow.js')({ HOME: s.dir, CONF_DIR: dir, localControl: true, edition: 'loop',
    features: require('../features.js').enabled('loop') }, { noTimers: true, cloudFetch: s.request });
  const route = (source, method) => flow.handle('/flow/relay', method, new URLSearchParams(), () => ({ action: 'push', on: false }), source);
  for (const who of ['relay', 'feishu', 'mcp', 'client']) {
    assert.equal((await route(who, 'GET'))[0], 403, who);
    assert.equal((await route(who, 'POST'))[0], 403, who);
  }
  assert.equal((await route('console', 'GET'))[1].pushOn, true);
  assert.deepEqual(await route('console', 'POST'), [200, { pushOn: false }]);
  assert.equal((await route('console', 'GET'))[1].pushOn, false);
});

test('设置开关只提交开关值，失败恢复旧状态；电脑禁止的手机页不显示卡片', async () => {
  const calls = [];
  const h = windowFixture({ AI: {}, ACTS: {}, vps: async (url, opts) => {
    calls.push([url, opts.body.action, opts.body.on]);
    if (calls.length > 1) throw Error('没有存好');
    return { pushOn: opts.body.on };
  } });
  h.part('app.js', 'function renderUpdate(', '// ---------------------------------------------------------------- 连接状态');
  const page = h.load('pages', 'P, relaySec, setPhonePush');
  h.ctx.S.features.phoneRelay = true;
  page.P.relay = { phones: [], loggedIn: false, pushOn: true };
  assert.match(page.relaySec(), /aria-label="手机提醒" checked/);
  const box = { checked: false };
  await page.setPhonePush(box);
  assert.deepEqual(calls, [['/flow/relay', 'push', false]]); assert.equal(page.P.relay.pushOn, false);
  box.checked = true; await page.setPhonePush(box);
  assert.equal(box.checked, false); assert.equal(page.P.relay.pushOn, false);
  h.ctx.LoopPhone = { can: () => false };
  assert.equal(page.relaySec(), '');
  await page.setPhonePush(box); assert.equal(calls.length, 2);
});
