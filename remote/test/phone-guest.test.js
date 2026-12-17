'use strict';
if (!require('../../tools/test/need-cloud.js')(__filename)) return; // 要用 cloud/：开源导出版没有云端时整份跳过
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const cloudAccount = require('../cloud-account.js');
const phoneRelay = require('../phone-relay.js');
const { fixture } = require('../../cloud/test/relay-fixture.js');
const { fixture: windowFixture } = require('./helpers/loop-window.js');

function setup(t, intercept) {
  const s = fixture(t);
  const dir = path.join(s.dir, 'pc'), calls = [];
  fs.mkdirSync(dir);
  const fetchImpl = (url, opts) => {
    calls.push({ url: url.pathname, ...opts });
    return intercept?.(url, opts) || s.request(url, opts);
  };
  const boot = () => {
    const account = cloudAccount({ dir, fetchImpl, autoPoll: false, now: s.now });
    if (!account.status().custom) account.setBase(s.base);
    const handle = async p => p === '/flow/summary' ? [200, { items: [{ id: 'only-local', title: '本机的私密单子', status: 'running' }], needs: [] }] : [404, {}];
    const relay = phoneRelay({ dir, cloud: account, handle, fetchImpl, autoRun: false, now: s.now });
    t.after(() => relay.stop());
    return { account, relay, pair: () => relay.route('POST', null, () => ({ action: 'pair' })),
      live: async () => (await relay.route('GET', new URLSearchParams('live=1')))[1] };
  };
  return { s, dir, calls, boot };
}

test('新手直接扫码，重启继续加密收发，邮箱登录沿用手机和密钥，退出即失效', async t => {
  const { s, dir, calls, boot } = setup(t);
  const pc = boot();
  assert.deepEqual((await pc.live()).phones, []);
  assert.equal(calls.length, 0, '只看卡片不会领身份');
  const [code, result] = await pc.pair();
  assert.equal(code, 200);
  assert.deepEqual(calls.map(c => c.url), ['/v1/relay/device', '/v1/relay/pair']);
  assert.equal(calls[0].body, '{}'); assert.equal(calls[0].headers.authorization, undefined);
  assert.equal(s.sent.length, 0);
  const guest = pc.account.relayToken(), raw = path.join(dir, 'cloud-relay.token');
  assert.ok(fs.readFileSync(raw, 'utf8').includes(guest));
  if (process.platform !== 'win32') assert.equal(fs.statSync(raw).mode & 0o777, 0o600);
  assert.equal(pc.account.token(), ''); assert.equal(pc.account.feedUrl(), '');
  assert.equal(pc.account.loggedIn(), false); assert.equal(pc.account.status().login, null);
  assert.ok(!fs.existsSync(path.join(dir, 'cloud-device.token')));
  assert.ok(!fs.readFileSync(path.join(dir, 'cloud.json'), 'utf8').includes(guest));
  assert.ok(!JSON.stringify([pc.account.status(), pc.relay.status(), result]).includes(guest));
  const [pairId, pin, key] = new URL(result.url).hash.slice(1).split('.');
  const { data: phone } = await s.call('POST', '/v1/relay/claim', '', { pairId, code: pin });
  assert.equal((await pc.live()).phones[0].known, true);
  pc.relay.stop();
  const again = boot();
  assert.equal(again.account.relayToken(), guest);
  await again.relay.pullOnce('0');
  const feed = () => s.call('GET', '/v1/relay/feed?wait=0&since=0&epoch=' + phone.epoch, phone.token);
  const messages = (await feed()).data.items.map(it => phoneRelay.unseal(Buffer.from(key, 'base64url'), pairId, 'd2p', it.data));
  assert.equal(messages.find(m => m.k === 'snap').runs[0].title, '本机的私密单子');
  const deviceId = s.cloud.accounts.relayDevice(guest).id;
  const login = await again.account.start(), user = await s.login();
  s.cloud.accounts.deviceDecide(user, login.userCode, true); s.clock.t += 6000;
  await again.account.pollOnce();
  assert.equal(again.account.loggedIn(), true);
  assert.equal(again.account.relayToken(), again.account.token());
  assert.equal(s.cloud.accounts.deviceUser(again.account.token()).device.id, deviceId);
  assert.equal(fs.existsSync(raw), false);
  assert.equal(again.relay._keys().phones[pairId].key, key);
  assert.equal((await again.live()).phones[0].id, phone.phone);
  assert.equal((await feed()).status, 200);
  assert.equal(calls.filter(c => c.url === '/v1/relay/device').length, 1);
  await again.account.logout();
  assert.equal((await feed()).status, 401);
  assert.equal(again.account.relayToken(), '');
  assert.equal((await again.live()).paired, 0);
});

test('并发扫码只领取一次，过期后后台不续领，再点扫码能恢复；换站不带出原来的身份', async t => {
  const { s, calls, boot } = setup(t), pc = boot();
  await Promise.all([pc.account.ensureRelay(), pc.account.ensureRelay()]);
  assert.equal(calls.length, 1);
  const old = pc.account.relayToken();
  s.clock.t += 30 * 864e5;
  await assert.rejects(pc.relay.pullOnce('0'), { status: 401 });
  assert.equal(pc.account.relayToken(), '');
  assert.equal(calls.length, 2);
  assert.equal((await pc.pair())[0], 200);
  assert.notEqual(pc.account.relayToken(), old);
  s.clock.t += 30 * 864e5;
  assert.equal((await pc.pair())[0], 200, '扫码时才发现过期也不用点第二次');
  assert.equal(calls.filter(c => c.url === '/v1/relay/device').length, 3);
  pc.account.setBase('https://other.example.invalid');
  assert.equal(pc.account.relayToken(), '');
  assert.equal(boot().account.relayToken(), '');
});

test('网页上让电脑退出后，即使本机暂时还显示登录，点扫码也能直接换新身份，不恢复旧手机', async t => {
  const { s, calls, boot } = setup(t), pc = boot();
  const start = await pc.account.start(), user = await s.login();
  s.cloud.accounts.deviceDecide(user, start.userCode, true);
  s.clock.t += 6000; await pc.account.pollOnce();
  const original = pc.account.token();
  const [, oldQr] = await pc.pair(), [pairId, code] = new URL(oldQr.url).hash.slice(1).split('.');
  const { data: old } = await s.call('POST', '/v1/relay/claim', '', { pairId, code });
  assert.equal((await pc.live()).paired, 1);
  s.cloud.accounts.revokeDevice(user, s.cloud.accounts.deviceUser(original).device.id);
  assert.equal(pc.account.loggedIn(), true);
  const [status, qr] = await pc.pair();
  assert.equal(status, 200, qr.error);
  assert.match(pc.account.relayToken(), /^lr1_/);
  assert.equal(pc.account.loggedIn(), false);
  assert.equal(pc.account.token(), '');
  assert.deepEqual((await pc.live()).phones, []);
  assert.equal((await s.call('GET', '/v1/relay/feed?wait=0', old.token)).status, 401);
  assert.equal(calls.filter(c => c.url === '/v1/relay/device').length, 1);
});

test('手机和登录同时开始，登录请求先到时只拿账号身份，扫码先到时用该身份并入', async t => {
  for (const first of ['poll', 'device']) {
    let release;
    const { s, calls, boot } = setup(t, (url, opts) => {
      if (url.pathname !== (first === 'poll' ? '/v1/device/poll' : '/v1/relay/device')) return;
      return new Promise(resolve => { release = () => resolve(s.request(url, opts)); });
    });
    const pc = boot(), login = await pc.account.start(), user = await s.login();
    s.cloud.accounts.deviceDecide(user, login.userCode, true);
    s.clock.t += 6000;
    const poll = () => pc.account.pollOnce();
    const one = first === 'poll' ? poll() : pc.pair();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(typeof release, 'function');
    const two = first === 'poll' ? pc.pair() : poll();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls.length, 2);
    release();
    const result = await Promise.all([one, two]);
    const [status, qr] = result[first === 'poll' ? 1 : 0];
    assert.equal(status, 200, qr.error);
    assert.equal(pc.account.loggedIn(), true);
    assert.equal(calls.filter(c => c.url === '/v1/relay/device').length, first === 'poll' ? 0 : 1);
    assert.equal(s.cloud.accounts.relayDeviceCount(), 0);
    assert.equal(Object.keys(s.cloud.store.state().devices).length, 1);
    const [pairId, code] = new URL(qr.url).hash.slice(1).split('.');
    assert.equal((await s.call('POST', '/v1/relay/claim', '', { pairId, code })).status, 200);
    assert.equal((await pc.live()).phones[0].known, true);
  }
});

test('换站后迟到的免登录令牌不能覆盖新选择，云端没更新、断网、私密存盘失败时不给无效的码', async t => {
  let settle;
  const { boot, dir } = setup(t, () => new Promise(resolve => { settle = resolve; }));
  const pc = boot(), pair = pc.pair();
  await new Promise(resolve => setImmediate(resolve));
  pc.account.setBase('https://other.example.invalid');
  settle(new Response(JSON.stringify({ token: 'lr1_' + 'a'.repeat(43) })));
  assert.equal((await pair)[0], 409);
  assert.equal(pc.account.relayToken(), '');
  assert.equal(fs.existsSync(path.join(dir, 'cloud-relay.token')), false);
  for (const [fetch, message] of [
    [async () => new Response('{}', { status: 404 }), /云端更新/],
    [async () => new Response('{"error":"rate_limited"}', { status: 429 }), /一小时后.*也可以先登录云端账号再扫码/],
    [async () => new Response('{"error":"relay_full"}', { status: 429 }), /稍后.*也可以先登录云端账号再扫码/],
    [async () => { throw Error('network'); }, /检查电脑网络.*扫码/],
    [async () => new Response('{"token":"lc1_wrong"}'), /没能准备好/],
  ]) {
    const [code, r] = await setup(t, fetch).boot().pair();
    assert.ok(code >= 400); assert.match(r.error, message); assert.equal(r.url, undefined);
  }
  const account = cloudAccount({ dir, platform: { privateRead() { return ''; }, privateWrite() { throw Error('disk'); } },
    fetchImpl: async () => new Response(JSON.stringify({ token: 'lr1_' + 'a'.repeat(43) })) });
  await assert.rejects(account.ensureRelay(), /磁盘空间/);
  assert.equal(account.relayToken(), '');
});

test('中间网络返回异常不清掉原来的身份，电脑存不下配对密钥时不展示二维码或泄露路径', async t => {
  let status = 401;
  const { s, dir, boot } = setup(t, url => status && url.pathname.endsWith('/pair') ? new Response('null', { status }) : null);
  const pc = boot();
  await pc.account.ensureRelay();
  const original = pc.account.relayToken();
  for (status of [401, 502]) {
    const [code, data] = await pc.pair();
    assert.equal(code, status);
    assert.match(data.error, /检查电脑网络/);
    assert.equal(pc.account.relayToken(), original);
  }
  status = 0;
  const relay = phoneRelay({ dir, cloud: pc.account, now: s.now, fetchImpl: s.request, autoRun: false,
    platform: { privateRead() { throw Error(); }, privateWrite() { throw Error('/private/path/relay-keys.json'); } } });
  const [code, r] = await relay.route('POST', null, () => ({ action: 'pair' }));
  assert.equal(code, 502); assert.match(r.error, /磁盘空间/);
  assert.doesNotMatch(r.error, /private|relay/); assert.equal(r.url, undefined);
  assert.equal(relay.status().pending, false);
  relay.stop();
});

test('扫码窗口配对期间提示断网和恢复，过期或关闭后迟到的结果不能再改提示', async () => {
  let response;
  const h = windowFixture({ AI: {}, ACTS: {}, vps: async () => response() });
  h.part('app.js', 'function renderUpdate(', '// ---------------------------------------------------------------- 连接状态');
  const { QRD, checkPair } = h.load('pages', 'QRD, checkPair');
  QRD.exp = Date.now() + 300000;
  const note = {}, dialog = { open: true, querySelector: () => note };
  const check = () => checkPair(dialog, QRD.seq);
  response = () => { throw Error(); };
  await check(); assert.match(note.textContent, /网络.*自动再查/);
  response = () => ({ listError: '连不上回环云端，请检查电脑网络，稍后再试' });
  await check(); assert.match(note.textContent, /查不到配对结果.*检查电脑网络/);
  response = () => ({ phones: [] });
  await check(); assert.equal(note.textContent, '');
  response = () => { dialog.open = false; throw Error(); };
  await check(); assert.equal(note.textContent, '');
  dialog.open = true;
  response = () => { QRD.exp = 0; return { listError: '断开' }; };
  await check(); assert.equal(note.textContent, '');
});

test('设置页没登录也有扫码按钮，点一次就请求二维码，不走账号登录', async () => {
  const calls = [];
  const h = windowFixture({ AI: {}, ACTS: {}, LoopQR: { svg: () => '二维码' }, vps: async (url, b) => {
    calls.push([url, b.body.action]); return { url: '示例', expiresAt: Date.now() + 300000 };
  } });
  h.part('app.js', 'function renderUpdate(', '// ---------------------------------------------------------------- 连接状态');
  const p = h.load('pages', 'P, relaySec, SET');
  h.ctx.S.features.phoneRelay = true; h.ctx.S.page = 'settings';
  p.P.relay = { loggedIn: false, phones: [] };
  assert.match(p.relaySec(), /data-lps="relay-pair">用手机扫码/);
  assert.doesNotMatch(p.relaySec(), /先登录/);
  const qr = h.add('lp-qr', { open: false, showModal() { this.open = true; }, querySelector: k => h.add(k) });
  const button = {};
  const ready = p.SET['relay-pair'](button);
  assert.equal(button.disabled, true); assert.match(button.textContent, /正在准备/);
  await ready;
  assert.equal(button.disabled, false); assert.equal(button.textContent, '用手机扫码');
  assert.deepEqual(calls, [['/flow/relay', 'pair']]); assert.equal(qr.open, true);
});
