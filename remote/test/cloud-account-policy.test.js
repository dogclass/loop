'use strict';
// 回环客户端这一侧的隐私政策重新同意：收到 428 或 /v1/me 显示待同意 → 记下、云端功能停用、本机功能照常；
// 「暂不」只问一次（重启后也不再弹）；「同意」报给云端后恢复；免登录的手机接力身份用设备令牌同意。
if (!require('../../tools/test/need-cloud.js')(__filename)) return; // 要用 cloud/：开源导出版没有云端时整份跳过
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const cloudAccount = require('../cloud-account.js');
const phoneRelay = require('../phone-relay.js');
const { fixture } = require('../../cloud/test/relay-fixture.js');

const URL_ = 'https://dogclass.cn/loop/privacy';
const act = (a, body) => a.handle('POST', new URLSearchParams(), async () => body);

function client(t, f) {
  const conf = path.join(f.dir, 'client-' + Math.random().toString(36).slice(2));
  fs.mkdirSync(conf);
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    calls.push([opts.method || 'GET', new URL(url).pathname, opts.headers?.authorization || '']);
    return f.request(String(url), { method: opts.method || 'GET', headers: opts.headers || {}, body: opts.body });
  };
  const mk = () => {
    const a = cloudAccount({ dir: conf, autoPoll: false, now: f.now, fetchImpl, version: '9.9.9' });
    if (a.base() !== f.base) a.setBase(f.base);
    return a;
  };
  return { conf, calls, fetchImpl, mk };
}

async function loginClient(f, a) {
  const st = await a.start();
  const user = await f.login('pc@example.invalid');
  f.cloud.accounts.deviceDecide(user, st.userCode, true);
  f.clock.t += 6000;
  assert.equal(await a.pollOnce(), true);
}

test('登录的电脑：/v1/me 显示待同意 → 停云端功能；「暂不」只问一次、重启也不再弹；本机状态照常；同意后恢复', async (t) => {
  const f = fixture(t, { conf: { policy: { version: '1', major: '1', url: URL_, summary: '新增手机提醒的境外推送' } } });
  const c = client(t, f);
  let a = c.mk();
  await loginClient(f, a);
  assert.equal(a.status().policy?.prompt, true, '登录完取空间时就从 /v1/me 看到了');

  const live = await a.live();
  assert.equal(live.sources, undefined, '待同意时不去拉会 428 的信号源');
  assert.deepEqual(a.status().policy, { version: '1', url: URL_, summary: '新增手机提醒的境外推送', prompt: true });
  assert.equal(a.policyBlocked(), true);
  assert.equal(a.feedUrl(), '', '看板当作没接云端清单');
  assert.equal(await a.fixed(['p_x.1']), null, '修复验证留着同意后再报');
  await assert.rejects(a.markLive(['p_x.1']), (e) => e.status === 428);
  assert.equal((await act(a, { action: 'source-create', name: 'shop' }))[0], 428);

  // 暂不：不再弹（prompt 假），提示还在；换进程重读也一样
  const [lc, later] = await act(a, { action: 'policy-later' });
  assert.equal(lc, 200);
  assert.deepEqual(later.policy, { version: '1', url: URL_, summary: '新增手机提醒的境外推送', prompt: false });
  a = c.mk();
  assert.equal(a.status().policy.prompt, false, '重启后也只在卡片上提示，不再弹窗');
  // 本机这边照常：状态、额度提示、登录身份都在，不会被当成退出
  assert.equal(a.status().loggedIn, true);
  assert.deepEqual(a.needs(), []);
  assert.equal((await a.handle('GET', new URLSearchParams(), null))[0], 200);

  // 同意：版本对不上 409；对上了报给云端，恢复
  assert.equal((await act(a, { action: 'policy-agree', version: '0' }))[0], 409);
  const [ac, agreed] = await act(a, { action: 'policy-agree', version: '1' });
  assert.equal(ac, 200, JSON.stringify(agreed));
  assert.equal(agreed.policy, null);
  assert.match(agreed.note, /已同意/);
  assert.ok(c.calls.some(([m, p]) => m === 'POST' && p === '/v1/me/consent'));
  assert.match(a.feedUrl(), /\/v1\/feed\?space=/);
  assert.deepEqual((await a.live()).sources, []);

  // 云端出了新的重大变更：定时查 /v1/me 时发现，又弹一次
  f.settings.policy = { version: '2', major: '2', url: URL_, summary: '换了推送服务' };
  await a.checkPolicy();
  assert.deepEqual(a.status().policy, { version: '2', url: URL_, summary: '换了推送服务', prompt: true });
  // 小改动（只升 version）不弹：同意 2 之后升到 2.1
  await act(a, { action: 'policy-agree', version: '2' });
  f.settings.policy = { version: '2.1', major: '2', url: URL_ };
  await a.checkPolicy();
  assert.equal(a.status().policy, null);

  // 还没查 /v1/me 时服务类接口先回了 428：也记下（状态码原样带出，不当成 502）
  f.settings.policy = { version: '3', major: '3', url: URL_, summary: 's3' };
  assert.equal(a.policyBlocked(), false);
  await assert.rejects(a.markLive(['p_x.1']), (e) => e.status === 428 && e.code === 'policy_required');
  assert.deepEqual(a.status().policy, { version: '3', url: URL_, summary: 's3', prompt: true });
  // 退出云端：记着的政策状态一起清掉，换账号要重新问云端
  await a.logout();
  assert.equal(a.status().policy, null);
});

test('免登录的手机接力：配对收到 428 → 记下并停接力；用设备令牌同意后能配对；之后重大变更让长轮询停下', async (t) => {
  await require('./fixtures/loopback.js').loopbackFetch(t);
  const f = fixture(t, { conf: { policy: { version: '1', major: '1', url: URL_, summary: '第一版' } } });
  const c = client(t, f);
  const a = c.mk();
  const relay = phoneRelay({ dir: c.conf, cloud: a, handle: async () => [200, { needs: [], items: [], live: 0, awaiting: 0 }],
    autoRun: false, now: f.now, version: '1.2.14', fetchImpl: c.fetchImpl });
  t.after(() => relay.stop());

  await assert.rejects(relay.pair(), (e) => e.status === 428);
  assert.equal(a.loggedIn(), false);
  assert.deepEqual(a.status().policy, { version: '1', url: URL_, summary: '第一版', prompt: true });
  assert.equal(a.relayToken().startsWith('lr1_'), true, '设备身份留着，同意时用它');

  const [code, body] = await act(a, { action: 'policy-agree', version: '1' });
  assert.equal(code, 200, JSON.stringify(body));
  assert.equal(body.policy, null);
  const consent = c.calls.find(([m, p]) => m === 'POST' && p === '/v1/me/consent');
  assert.equal(consent[2], 'Bearer ' + a.relayToken(), '免登录时用设备令牌同意');
  const pr = await relay.pair();
  assert.match(pr.url, /#rp_/);

  // 重大变更：长轮询收到 428 → 云端账号记下；接力停着（不算掉线重登，设备身份不丢）
  f.settings.policy = { version: '2', major: '2', url: URL_, summary: '第二版' };
  f.clock.t += 2000;
  await assert.rejects(relay.pullOnce('0'), (e) => e.status === 428);
  assert.equal(a.status().policy.version, '2');
  assert.equal(a.policyBlocked(), true);
  assert.equal(a.relayToken().startsWith('lr1_'), true, '428 不像 401 那样丢掉设备身份');
  await act(a, { action: 'policy-later' });
  assert.equal(a.status().policy.prompt, false);
  f.clock.t += 2000;
  await act(a, { action: 'policy-agree', version: '2' });
  assert.equal(a.policyBlocked(), false);
  assert.ok(await relay.pullOnce('0'));
});
