'use strict';
if (!require('./need-cloud.js')(__filename)) return; // 要用 cloud/：开源导出版没有云端时整份跳过
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createCloud } = require('../../cloud/server');
const { createAdminWeb, authFile } = require('../../cloud/adminweb');

const base = 'https://example.invalid';
function data(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-auth-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function fixture(t) {
  const messages = [], dir = data(t);
  const cloud = createCloud({ conf: { dataDir: dir, base }, mail: { send: m => messages.push(m) } });
  t.after(() => cloud.close());
  const a = cloud.accounts, email = 'test@example.org';
  await a.startEmail(email, 'local');
  const { token } = a.verifyEmail(email, /\d{6}/.exec(messages[0].subject)[0], 'local');
  const user = a.sessionUser(token);
  function start(url, headers) {
    const req = Object.assign(new EventEmitter(), { url, method: 'POST', socket: {},
      headers: { origin: base, 'content-type': 'application/json', ...headers } });
    const res = { setHeader() {}, writeHead(n) { this.status = n; }, end(body) { this.json = JSON.parse(body); } };
    const pending = cloud.handler(req, res);
    return async body => {
      req.emit('data', Buffer.from(JSON.stringify(body)));
      req.emit('end');
      await pending;
      return res;
    };
  }
  return { cloud, a, token, user, start };
}

test('收设备操作正文时网页退出，批准和拒绝都不能继续', async t => {
  const { a, user, token, start } = await fixture(t);
  const d = a.deviceStart('test', 'local'), auth = { cookie: 'lc_s=' + token };
  const finish = ['approve', 'deny'].map(action => start('/v1/device/' + action, auth));
  a.logout(token);
  for (const f of finish) assert.equal((await f({ userCode: d.userCode })).status, 401);
  assert.equal(a.deviceLookup(user, d.userCode).name, 'test');
});

test('设备被撤销之后在途的提醒配置和上线方式不得写入，未撤销的正常请求仍成功', async t => {
  const { a, user, token, cloud, start } = await fixture(t);
  const space = a.allSpaces()[0].id;
  const { source } = cloud.signals.createSource(user, space, 'src');
  const d = a.deviceStart('test', 'local');
  a.deviceDecide(user, d.userCode, true);
  const device = a.devicePoll(d.deviceCode);
  const auth = { authorization: 'Bearer ' + device.token };
  const live = '/v1/sources/' + source.id + '/live';
  const notify = start('/v1/spaces/' + space + '/notify', auth), update = start(live, auth);
  a.revokeDevice(user, device.deviceId);
  assert.equal((await notify({ webhook: 'https://open.feishu.cn/open-apis/bot/v2/hook/abcd1234' })).status, 401);
  assert.equal((await update({ mode: 'manual' })).status, 401);
  assert.equal(cloud.signals.listSources(user, space)[0].live, 'release');
  assert.equal(cloud.notify.view(space).configured, false);
  assert.equal((await start(live, { cookie: 'lc_s=' + token })({ mode: 'manual' })).status, 200);
  assert.equal(cloud.signals.listSources(user, space)[0].live, 'manual');
});

test('后台等待正文时退出或重置管理员，一律拒绝在途写入', async t => {
  const dir = data(t);
  let writes = 0;
  const admin = createAdminWeb({ dataDir: dir, base: new URL(base), ipOf: () => 'local', accounts: { pauseSpace() { writes++; } } });
  const id = 'a'.repeat(43), req = { method: 'POST', headers: { origin: base, cookie: 'lc_a=' + id } };
  const auth = gen => fs.writeFileSync(authFile(dir), JSON.stringify({ gen }));
  for (const revoke of [() => admin._sessions.delete(id), () => auth('new')]) {
    auth('old');
    admin._sessions.set(id, { gen: 'old', at: Date.now(), seen: Date.now() });
    const r = admin.handle(req, new URL('/admin/api/pause', base), async () => { revoke(); return { id: 'sp' }; });
    await assert.rejects(r, e => e.status === 401);
  }
  assert.equal(writes, 0);
});

test('R1211-B5 首次启动只在空目录建立密钥，旧数据缺失或密钥损坏时停止且不写文件', t => {
  const run = dir => createCloud({ conf: { base, dataDir: dir }, mail: { send() {} } });
  const dir = data(t), file = path.join(dir, 'secret');
  run(dir).close();
  const first = fs.readFileSync(file, 'utf8');
  assert.equal(Buffer.from(first, 'base64').length, 32);
  run(dir).close();
  assert.equal(fs.readFileSync(file, 'utf8'), first);
  for (const bad of ['', 'bad-content', 'x'.repeat(44), 'A'.repeat(42) + 'B=']) {
    fs.writeFileSync(file, bad);
    assert.throws(() => run(dir), e => /密钥.*恢复/.test(e.message) && !e.message.includes('bad-content'));
    assert.equal(fs.readFileSync(file, 'utf8'), bad);
  }
  for (const name of ['accounts', 'signals', 'notify']) {
    const root = data(t);
    fs.mkdirSync(path.join(root, name));
    fs.writeFileSync(path.join(root, name, 'events.jsonl'), '{}\n');
    assert.throws(() => run(root), /密钥.*恢复/);
    assert.equal(fs.existsSync(path.join(root, 'secret')), false);
    assert.deepEqual(fs.readdirSync(root), [name]);
  }
});

test('R1211-B6 注册写成一条事件，创建会话中断后重放仍有空间，老账缺失空间时只补一次', async t => {
  const dir = data(t), messages = [];
  let time = Date.now();
  const open = () => createCloud({ conf: { base, dataDir: dir }, now: () => time,
    mail: { async send(m) { messages.push(m); } } });
  let c = open();
  t.after(() => c.close());
  const login = async email => {
    time += 61000;
    await c.accounts.startEmail(email, 'local');
    return c.accounts.verifyEmail(email, /\d{6}/.exec(messages.at(-1).subject)[0], 'local');
  };
  const append = c.store.append;
  const broken = t.mock.method(c.store, 'append', e => {
    if (e.type === 'session.create') throw Error('磁盘满');
    return append(e);
  });
  await assert.rejects(login('first@example.org'), /磁盘满/);
  broken.mock.restore();
  assert.equal(fs.readFileSync(c.store.file, 'utf8').trim().split('\n').length, 1);
  c.store.append({ type: 'user.create', id: 'old', at: time, email: 'old@example.org' });
  c.store.append({ type: 'user.create', id: 'existing', at: time, email: 'there@example.org' });
  c.store.append({ type: 'space.create', id: 'sp_old', owner: 'existing', name: '旧空间', at: time });
  c.close(); c = open();
  assert.equal(c.accounts.allSpaces().length, 2);
  for (const email of ['first@example.org', 'old@example.org', 'there@example.org', 'old@example.org']) {
    const { token } = await login(email);
    const { spaces } = c.accounts.me(c.accounts.sessionUser(token));
    assert.equal(spaces.length, 1);
    assert.equal(spaces[0].role, 'owner');
    if (email.startsWith('there')) assert.equal(spaces[0].id, 'sp_old');
  }
  c.close(); c = open();
  assert.equal(c.accounts.allSpaces().length, 3);
});

test('验证码投递前不可验证，投递失败撤销，过期请求的迟到失败不撤销新码', async t => {
  let now = Date.now(), fail, hold = true;
  const email = 'user@example.org', codes = [];
  const c = createCloud({ conf: { base, dataDir: data(t) }, now: () => now, mail: { send(m) {
    codes.push(/\d{6}/.exec(m.subject)[0]);
    if (hold) return new Promise((_, reject) => { fail = reject; });
  } } });
  t.after(() => c.close());
  const start = () => c.accounts.startEmail(email, 'local');
  const verify = i => c.accounts.verifyEmail(email, codes[i], 'local');
  const first = start();
  assert.throws(() => verify(0), /未发送完成/);
  fail(Error('投递失败'));
  await assert.rejects(first, /投递失败/);
  assert.throws(() => verify(0), /验证码不对/);
  now += 61000;
  const stale = start();
  now += 61000;
  hold = false;
  await start();
  fail(Error('迟到的失败'));
  await assert.rejects(stale, /迟到的失败/);
  assert.ok(verify(2).token);
});

test('邮件请求不跟随重定向，文件投递使用私有目录和独占文件', async t => {
  const { createMail } = require('../../cloud/mail');
  let params;
  const mail = createMail({ type: 'directmail', accessKeyId: 'fake', accessKeySecret: 'fake', from: 'a@example.org' }, {
    fetchImpl: async (_, opts) => { params = opts; return { ok: true }; },
  });
  const msg = { text: 'test', subject: '验证码', to: 'u@example.org' };
  await mail.send(msg);
  assert.equal(params.redirect, 'error');
  const dir = path.join(data(t), 'mail');
  t.mock.method(require('node:crypto'), 'randomUUID', () => 'fixture');
  const sender = () => createMail({ type: 'file', dir }, { now: () => 7 });
  await sender().send(msg);
  await assert.rejects(sender().send({ ...msg, text: '重复' }), /EEXIST/);
  const file = path.join(dir, fs.readdirSync(dir)[0]);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), msg);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    fs.chmodSync(dir, 0o755);
    assert.throws(sender, /仅本人/);
  }
});

test('后台定期回收过期的会话和登录失败地址，保留活动会话及锁定窗口', async t => {
  let now = Date.now();
  const dir = data(t);
  fs.writeFileSync(authFile(dir), JSON.stringify({ gen: 'old' }));
  const admin = createAdminWeb({ dataDir: dir, base: new URL(base), now: () => now, ipOf: req => req.ip });
  const fail = ip => admin.handle({ method: 'POST', ip, headers: { origin: base } }, new URL('/admin/api/login', base), async () => ({}));
  await assert.rejects(fail('old'), e => e.status === 401);
  now += 16 * 60000;
  for (let i = 0; i < 5; i++) await assert.rejects(fail('current'), e => e.status === 401);
  const h = 3600e3;
  admin._sessions.set('too-old', { at: now - 13 * h, seen: now });
  admin._sessions.set('idle', { at: now - 3 * h, seen: now - 3 * h });
  admin._sessions.set('live', { at: now - h, seen: now });
  assert.deepEqual(admin.housekeep(), { sessions: 1, addresses: 1 });
  assert.ok(admin._sessions.has('live'));
  await assert.rejects(fail('current'), e => e.status === 429);
  now += 3 * h;
  assert.deepEqual(admin.housekeep(), { sessions: 0, addresses: 0 });
});
