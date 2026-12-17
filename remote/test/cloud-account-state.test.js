'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cloudAccount = require('../cloud-account.js');

function fixture(t, intercept) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-login-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const state = path.join(dir, 'cloud.json'), token = path.join(dir, 'cloud-device.token');
  fs.writeFileSync(state, JSON.stringify({ email: 'first@example.invalid', space: 'sp1', warned: 'old', firstClose: { granted: true } }));
  fs.writeFileSync(token, 'lc1_' + 'a'.repeat(28));
  const json = (data, status = 200) => new Response(JSON.stringify(data), { status });
  const fetchImpl = async (url, opts) => {
    const reply = intercept(url.pathname, opts.headers.authorization, json);
    if (reply) return reply;
    switch (url.pathname) {
      case '/v1/device/start': return json({ userCode: 'ABCD-EFGH', verifyUrl: cloudAccount.DEFAULT_BASE + '/account', deviceCode: 'd' });
      case '/v1/device/poll': return json({ token: 'lc1_' + 'b'.repeat(28), deviceId: 'new', email: 'second@example.invalid' });
      case '/v1/devices/revoke': return json({ ok: true });
      case '/v1/me': return json({ user: { email: 'second@example.invalid' }, spaces: [{ id: 'sp2', role: 'member' }] });
      default: throw Error('未知接口');
    }
  };
  const make = () => cloudAccount({ dir, fetchImpl, autoPoll: false, platform: {
    privateRead: f => fs.readFileSync(f, 'utf8'), privateWrite: (f, v) => fs.writeFileSync(f, v),
  } });
  return { make, saved: () => JSON.parse(fs.readFileSync(state, 'utf8')) };
}

for (const status of [401, 200]) test('R1211-B4 换号后旧的空间请求返回 ' + status + ' 不得改新登录', async t => {
  let finish;
  const { make, saved } = fixture(t, (p, tok, json) => p === '/v1/me' && tok.endsWith('aaa') &&
    new Promise(resolve => { finish = () => resolve(json({ spaces: [{ id: 'sp1', role: 'member' }] }, status)); }));
  const a = make(), late = a.live();
  await a.logout(); await a.start(); await a.pollOnce();
  assert.match(a.feedUrl(), /space=sp2$/);
  finish();
  await assert.rejects(late, e => e.status === 409);
  for (const x of [a, make()]) {
    assert.equal(x.status().email, 'second@example.invalid');
    assert.match(x.feedUrl(), /space=sp2$/);
    assert.ok(x.token().endsWith('bbb'));
  }
  assert.equal(saved().warned, undefined);
  assert.equal(saved().firstClose, undefined);
});

test('R1211-B4 并发退出和取消登录不会让迟到的回复覆盖新选择', async t => {
  let finish, first = true, delayedStart = false;
  const { make } = fixture(t, (p, tok, json) => {
    if (p === '/v1/devices/revoke' && first || p === '/v1/device/start' && delayedStart) {
      first = false;
      return new Promise(resolve => { finish = () => resolve(json({ ok: true, userCode: 'ABCD-EFGH', verifyUrl: cloudAccount.DEFAULT_BASE, deviceCode: 'old' })); });
    }
  });
  const a = make(), late = a.logout();
  await a.logout(); await a.start(); await a.pollOnce();
  finish(); await late;
  assert.equal(a.status().email, 'second@example.invalid');
  await a.logout(); delayedStart = true;
  const start = a.start();
  a.cancel();
  finish();
  await assert.rejects(start, e => e.status === 409);
  assert.equal(a.status().login, null);
});

test('云端返回过大或损坏的成功响应时保留原空间，不泄漏响应片段', async t => {
  for (const text of ['{"spaces":[' + ' '.repeat(4 * 1024 * 1024) + ']}', '{"bad":private}', 'null']) {
    const { make, saved } = fixture(t, () => new Response(text));
    await assert.rejects(make().live(), e => e.status === 502 && !e.message.includes('private'));
    assert.equal(saved().space, 'sp1');
  }
});

test('JSON 限量按字节，支持跨块中文、提前取消和无长度流', async () => {
  const { readResponseJson } = require('../jsonfile');
  const bytes = Buffer.from('\uFEFF{"名":"中😀"}');
  const body = Array.from(bytes, b => Buffer.from([b]));
  assert.deepEqual(await readResponseJson({ body }, bytes.length), { 名: '中😀' });
  await assert.rejects(readResponseJson({ body }, bytes.length - 1), /大小限制/);
  for (const headers of [{}, { 'Content-Length': '1' }, { 'Content-Length': '400' }]) {
    let cancelled = false, reads = 0;
    const stream = new ReadableStream({
      pull(controller) { reads++; controller.enqueue(Buffer.alloc(7)); },
      cancel() { cancelled = true; },
    });
    await assert.rejects(readResponseJson(new Response(stream, { headers }), 8), /大小限制/);
    assert.equal(cancelled, true);
    assert.ok(reads <= (headers['Content-Length'] === '400' ? 1 : 3));
  }
});

test('R1211-B4 迟到的取消不撤销退出，写登录状态失败也不留下半份登录', async t => {
  let finish;
  const { make, saved } = fixture(t, (p, token, json) => p === '/v1/devices/revoke' &&
    new Promise(resolve => { finish = () => resolve(json({ ok: true })); }));
  const account = make();
  const logout = account.logout();
  account.cancel();
  finish();
  await logout;
  assert.equal(account.loggedIn(), false);
  await account.start();
  const write = fs.writeFileSync;
  const err = t.mock.method(fs, 'writeFileSync', (f, data, ...args) => {
    if (path.basename(f) === 'cloud.json') throw Error('disk');
    return write(f, data, ...args);
  });
  assert.equal(await account.pollOnce(), true);
  assert.match(account.status().login.error, /保存云端登录失败/);
  assert.equal(account.loggedIn(), false);
  assert.equal(make().loggedIn(), false);
  assert.equal(saved().email, undefined);
  account.cancel();
  assert.throws(() => account.setBase('https://test.invalid'), /disk/);
  assert.equal(account.status().base, cloudAccount.DEFAULT_BASE);
  err.mock.restore();
});
