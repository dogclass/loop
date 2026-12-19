'use strict';
if (!require('../../tools/test/need-cloud.js')(__filename)) return; // 要用 cloud/：开源导出版没有云端时整份跳过
// 第 4c 批 ②：手机接力电脑端。真起一份本地云端（cloud/server.js），手机用同一套加解密模拟；
// 工作流用假的 handle 记下调用。最后一条在真的 flow.js 上走一遍手机规则拦截表（来源 relay）。
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createCloud } = require('../../cloud/server.js');
const phoneRelay = require('../phone-relay.js');
const { seal, unseal } = phoneRelay;

async function boot(t, { handle } = {}) {
  await require('./fixtures/loopback.js').loopbackFetch(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-prelay-'));
  let h = null;
  const srv = http.createServer((q, r) => { r.setHeader('connection', 'close'); h(q, r); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`, sent = [];
  const clock = { t: Date.parse('2026-12-11T02:00:00Z') };
  const cloud = createCloud({ conf: { base, dataDir: path.join(dir, 'cloud'), relayWaitMs: 200 }, now: () => clock.t,
    mail: { async send(m) { sent.push(m); } }, log: () => {}, alert: () => {} });
  h = cloud.handler;
  t.after(() => { srv.close(); cloud.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const call = async (method, p, body, headers = {}) => {
    const r = await fetch(base + p, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* 不是 JSON */ }
    return { status: r.status, json, text };
  };
  // 登录一台电脑拿设备令牌（网页那一侧直接点确认）
  await call('POST', '/v1/auth/email/start', { email: 'a@x.cn' });
  const code = /(\d{6})/.exec(sent.at(-1).subject)[1];
  const vr = await fetch(base + '/v1/auth/email/verify', { method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify({ email: 'a@x.cn', code }) });
  const cookie = vr.headers.get('set-cookie').split(';')[0];
  const conf = path.join(dir, 'conf'); fs.mkdirSync(conf);
  const acct = require('../cloud-account.js')({ dir: conf, now: () => clock.t, autoPoll: false });
  acct.setBase(base);
  const st = await acct.start();
  await call('POST', '/v1/device/approve', { userCode: st.userCode }, { origin: base, cookie });
  clock.t += 6000;
  await acct.pollOnce();
  assert.ok(acct.loggedIn());
  const calls = [];
  const fake = handle || (async (p, M, q, body0, source) => {
    calls.push({ p, M, id: q?.get?.('id'), body: body0 ? await body0() : null, source });
    return [200, { needs: [], items: [], live: 0, awaiting: 0 }];
  });
  // 时钟跟着云端的假时钟走（防重放看时间）
  const relay = phoneRelay({ dir: conf, cloud: acct, handle: fake, autoRun: false, now: () => clock.t, version: '1.2.14' });
  t.after(() => relay.stop());

  // 模拟手机：扫码网址 # 后面拆出配对信息，换凭据，收发都加解密
  async function phone(url) {
    const [pairId, pcode, k] = new URL(url).hash.slice(1).split('.');
    const key = Buffer.from(k, 'base64url');
    const r = await call('POST', '/v1/relay/claim', { pairId, code: pcode, name: '测试手机' });
    assert.equal(r.status, 200, r.text);
    const auth = { authorization: 'Bearer ' + r.json.token };
    const p = { id: pairId, key, epoch: r.json.epoch, seq: 0, got: [] };
    p.msg = (op, extra = {}) => ({ op, n: crypto.randomBytes(12).toString('base64url'), t: clock.t, ...extra });
    p.sendRaw = (data) => { clock.t += 400; return call('POST', '/v1/relay/send', { data }, auth); };
    p.send = (op, extra) => p.sendRaw(seal(key, pairId, 'p2d', p.msg(op, extra)));
    p.feed = async () => {
      clock.t += 400; // 每秒 3 次限流：手机这边每次往前拨一点
      const fr = await call('GET', `/v1/relay/feed?since=${p.seq}&epoch=${p.epoch}&wait=0`, null, auth);
      assert.equal(fr.status, 200, fr.text);
      const f = fr.json;
      if (f.resync) { p.seq = f.seq; p.epoch = f.epoch; return []; }
      const out = f.items.map((x) => unseal(key, pairId, 'd2p', x.data));
      if (f.items.length) p.seq = f.items.at(-1).seq;
      p.got.push(...out);
      return out;
    };
    return p;
  }
  return { base, clock, call, relay, calls, phone, acct, conf, cloud };
}

test('加解密：方向和手机 id 绑死；改一个字节、转回给发送方、换手机都解不开', () => {
  const key = crypto.randomBytes(32);
  const data = seal(key, 'rp_aaaaaaaaaaaa', 'p2d', { op: 'hello' });
  assert.deepEqual(unseal(key, 'rp_aaaaaaaaaaaa', 'p2d', data), { op: 'hello' });
  const raw = Buffer.from(data, 'base64url'); raw[20] ^= 1;
  assert.throws(() => unseal(key, 'rp_aaaaaaaaaaaa', 'p2d', raw.toString('base64url')), '改一个字节');
  assert.throws(() => unseal(key, 'rp_aaaaaaaaaaaa', 'd2p', data), '方向反射');
  assert.throws(() => unseal(key, 'rp_bbbbbbbbbbbb', 'p2d', data), '换了手机');
  assert.throws(() => unseal(crypto.randomBytes(32), 'rp_aaaaaaaaaaaa', 'p2d', data), '别的密钥');
});

test('配对 → 手机打招呼 → 推看板快照 → 打开一单推详情和日志增量 → 批准走 relay 来源、带看过的哈希', async (t) => {
  let log = '[10:00] 开始\n', check = { noVerify: true };
  const sha = 'a'.repeat(64);
  const calls = [];
  const s = await boot(t, { handle: async (p, M, q, body0, source) => {
    const body = body0 ? await body0() : null;
    calls.push({ p, M, id: q?.get?.('id'), body, source });
    if (p === '/flow/summary') return [200, { needs: [{ kind: 'approve', id: 'j1', title: '修登录', why: '等你看改动', at: 1 }], items: [{ id: 'j1', title: '修登录', status: 'awaiting', executor: 'codex', progress: '验收通过' }], live: 0, awaiting: 1 }];
    if (p === '/board/needs') return [200, { active: false, needs: [] }];
    if (p === '/flow/job') return [200, { id: 'j1', title: '修登录', status: 'awaiting', executor: 'codex', log, patch: 'diff --git a/x b/x\n+新行\n', sha256: sha, fileList: Array.from({ length: 205 }, (_, i) => ({ path: 'x' + i, add: 1, del: 0 })), ...check, phoneBlock: [] }];
    if (p === '/flow/action') return [200, { status: 'applied' }];
    return [404, {}];
  } });
  // 走批准全流程，按「用回环 App 扫码」配对；浏览器配对只能看（审计 C4-1，见 phone-channel / phone-tiers）
  const r = await s.relay.route('POST', null, async () => ({ action: 'pair', app: true }));
  assert.equal(r[0], 200, JSON.stringify(r[1]));
  assert.equal(r[1].app, true);
  const url = new URL(r[1].url);
  assert.equal(url.origin + url.pathname, s.base + '/m');
  const [, , k] = url.hash.slice(1).split('.');
  assert.equal(Buffer.from(k, 'base64url').length, 32, '密钥 32 字节，在 # 后面');
  const p = await s.phone(r[1].url);
  assert.ok(!s.relay._keys().phones[p.id], '手机列表回来之前还是待配');

  await p.feed(); // 第一次 resync
  await p.send('hello');
  await s.relay.pullOnce('0');
  assert.ok(s.relay._keys().phones[p.id], '拉取时看到新手机，密钥转正');
  assert.equal(s.relay.status().online, 1);
  const keyFile = fs.readFileSync(path.join(s.conf, 'relay-keys.json'), 'utf8');
  assert.ok(keyFile.includes(k), '密钥按私密文件存在本机');

  let got = await p.feed();
  const snap = got.find((m) => m.k === 'snap');
  assert.equal(snap.needs[0].title, '修登录'); assert.equal(snap.runs[0].status, 'awaiting');
  await s.relay.flush();
  assert.equal((await p.feed()).length, 0, '没变不重推');

  await p.send('open', { id: 'j1' });
  await s.relay.pullOnce('0');
  got = await p.feed();
  const job = got.find((m) => m.k === 'job');
  assert.equal(job.detail.fileCount, 205); assert.equal(job.detail.files.length, 200); assert.equal(job.detail.noVerify, true);
  assert.equal(job.detail.sha256, sha); assert.match(job.detail.patch, /\+新行/); assert.deepEqual(job.detail.phoneBlock, []);
  assert.equal(got.find((m) => m.k === 'log').full, log);
  assert.equal(calls.find((c) => c.p === '/flow/job').source, 'relay');

  log += '[10:01] 跑验收\n';
  await s.relay.flush();
  got = await p.feed();
  assert.deepEqual(got.map((m) => m.k), ['log'], '详情没变只推日志');
  assert.equal(got[0].add, '[10:01] 跑验收\n');

  check = { basicCheck: { ok: false } };
  await s.relay.flush();
  assert.equal((await p.feed()).find(m => m.k === 'job').detail.conflictLeft, true);
  check = { risk: ['未自动检查：没找到项目测试'] };
  await s.relay.flush();
  assert.equal((await p.feed()).find(m => m.k === 'job').detail.noVerify, true);
  check = { patch: {} };
  await s.relay.flush();
  assert.equal((await p.feed()).find(m => m.k === 'job').detail.patch, '', '无效的改动正文不能转成字符串发到手机');
  check = { noVerify: true, redVerify: ['项目检查'] };
  await s.relay.flush();
  assert.equal((await p.feed()).find(m => m.k === 'job').detail.noVerify, undefined);
  await p.send('approve', { id: 'j1', sha256: sha, ref: 'r1' });
  await s.relay.pullOnce('0');
  const act = calls.find((c) => c.p === '/flow/action');
  assert.equal(act.source, 'relay');
  assert.deepEqual(act.body, { action: 'approve', sha256: sha, id: 'j1', via: '手机' });
  got = await p.feed();
  assert.deepEqual(got.find((m) => m.k === 'reply'), { k: 'reply', ref: 'r1', ok: true, msg: '已合入' });
});

test('防重放和篡改：同一条指令发两遍只执行一次；超过 5 分钟的丢掉；改过的密文、电脑发出的消息转回来都不执行', async (t) => {
  const s = await boot(t);
  const r = await s.relay.route('POST', null, async () => ({ action: 'pair' }));
  const p = await s.phone(r[1].url);
  await s.relay.phones();
  const cancels = () => s.calls.filter((c) => c.p === '/flow/action').length;

  const once = seal(p.key, p.id, 'p2d', p.msg('cancel', { id: 'j1', ref: 'a' }));
  await p.sendRaw(once); s.clock.t += 400; await p.sendRaw(once);
  await s.relay.pullOnce('0');
  assert.equal(cancels(), 1, '重放的第二遍丢掉');

  s.clock.t += 400;
  await p.sendRaw(seal(p.key, p.id, 'p2d', { ...p.msg('cancel', { id: 'j1' }), t: s.clock.t - 6 * 60e3 }));
  const raw = Buffer.from(seal(p.key, p.id, 'p2d', p.msg('cancel', { id: 'j1' })), 'base64url'); raw[15] ^= 4;
  s.clock.t += 400; await p.sendRaw(raw.toString('base64url'));
  s.clock.t += 400; await p.sendRaw(seal(p.key, p.id, 'd2p', p.msg('cancel', { id: 'j1' })));
  await s.relay.pullOnce('0');
  assert.equal(cancels(), 1, '过期、篡改、方向反射都不执行');

  // 打回要写一句话；中止、打回都走 relay
  s.clock.t += 400; await p.send('rework', { id: 'j1', note: '  ', ref: 'b' });
  s.clock.t += 400; await p.send('rework', { id: 'j1', note: '按钮文字改成「保存」', ref: 'c' });
  await s.relay.pullOnce('0');
  const rw = s.calls.filter((c) => c.p === '/flow/action').at(-1);
  assert.deepEqual(rw.body, { action: 'rework', note: '按钮文字改成「保存」', id: 'j1', via: '手机' });
  s.relay.status(); // 不在线也能取状态
});

test('吊销：云端作废、本机密钥删掉；已过期的手机清掉；退出账号后扫码用新身份，不能沿用已吊销的令牌', async (t) => {
  const s = await boot(t);
  const a = await s.phone((await s.relay.route('POST', null, async () => ({ action: 'pair' })))[1].url);
  const b = await s.phone((await s.relay.route('POST', null, async () => ({ action: 'pair' })))[1].url);
  const list = (await s.relay.route('GET', new URLSearchParams('live=1')))[1].phones;
  assert.equal(list.length, 2); assert.ok(list.every((x) => x.known));
  assert.equal((await s.relay.route('POST', null, async () => ({ action: 'revoke', id: a.id })))[0], 200);
  assert.ok(!s.relay._keys().phones[a.id]);
  s.clock.t += 400;
  assert.equal((await s.call('POST', '/v1/relay/send', { data: 'x' }, { authorization: 'Bearer nope' })).status, 401);

  // 别处吊销（比如云端到期）：本机下次取列表时清掉
  const dev = s.cloud.relay; // 直接在云端那边作废
  dev.housekeep();
  s.clock.t += 31 * 864e5;
  const after = (await s.relay.route('GET', new URLSearchParams('live=1')))[1];
  assert.ok(after.listError || after.phones.length === 0);
  assert.ok(!s.relay._keys().phones[b.id], '云端没有了，本机密钥也删掉');

  const old = s.acct.token();
  await s.acct.logout();
  assert.equal((await s.call('POST', '/v1/relay/pair', {}, { authorization: 'Bearer ' + old })).status, 401);
  const fresh = await s.relay.route('POST', null, async () => ({ action: 'pair' }));
  assert.equal(fresh[0], 200); assert.equal(s.acct.loggedIn(), false); assert.match(s.acct.relayToken(), /^lr1_/);
  const c = await s.phone(fresh[1].url);
  assert.deepEqual((await s.relay.route('GET', new URLSearchParams('live=1')))[1].phones.map(p => p.id), [c.id]);
});

test('真的工作流：来源 relay 只放行读和批准 / 中止 / 打回；派单、流程放行、看板写、配对、云端账号都拒；/flow/job 带上能不能批', async (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-flow-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 }));
  const conf = path.join(home, '.config', 'vpsc'); fs.mkdirSync(conf, { recursive: true });
  const makeFlow = require('../flow.js');
  const flow = makeFlow({ HOME: home, CONF_DIR: conf }, { noTimers: true });
  const DESK = '请到电脑控制台操作';
  const call = (p, M, b, q = new URLSearchParams()) => flow.handle(p, M, q, b ? () => b : null, 'relay');
  for (const [p, M, b] of [
    ['/flow/jobs', 'POST', { executor: 'agy', prompt: '派个新单' }],
    ['/flow/runs', 'POST', { action: 'continue', id: 'x' }],
    ['/flow/config', 'POST', { dir: home }],
    ['/flow/actions', 'GET'], ['/flow/project-files', 'GET'],
    ['/board/ticket', 'POST', { action: 'comment', id: 'BD-1', text: 'x' }],
    ['/flow/relay', 'POST', { action: 'pair' }], ['/flow/cloud', 'POST', { action: 'logout' }],
  ]) assert.deepEqual(await call(p, M, b), [403, { error: DESK }], p + ' ' + M);
  for (const action of ['reject', 'retry', 'delete', 'revert', 'node-approve', 'impact-approve', 'handoff', 'ack'])
    assert.equal((await call('/flow/action', 'POST', { action, id: 'x', via: '手机' }))[0], 403, action);

  // 一张等批准、带风险的单：手机看得到原因，批准被拒；中止、打回放行到动作本身
  const job = { id: 'mrelay000001', title: '改配置', executor: 'codex', mode: 'write', status: 'awaiting', createdAt: Date.now(), log: '', files: [{ path: 'a.txt', add: 1, del: 0 }],
    cwd: home, needsApproval: true, risk: ['动到了红线文件'], verify: '', sha256: 'b'.repeat(64) };
  flow._t.jobs().push(job);
  const [c1, detail] = await call('/flow/job', 'GET', null, new URLSearchParams({ id: job.id }));
  assert.equal(c1, 200);
  assert.ok(Array.isArray(detail.phoneBlock), '手机看详情时带上能不能批');
  const [c2, r2] = await call('/flow/action', 'POST', { action: 'approve', id: job.id, sha256: job.sha256, via: '手机' });
  assert.equal(c2, 403, JSON.stringify(r2));
  const [c3, r3] = await call('/flow/action', 'POST', { action: 'cancel', id: job.id, via: '手机' });
  assert.notEqual(c3, 403, '中止放行到动作本身：' + JSON.stringify(r3));
  assert.match(r3.error || '', /已经结束/, '等批准的单算结束了，中止回「任务已经结束」');
  // 同样的中止从飞书来不放行（飞书只给批准 / 拒绝）
  assert.equal((await flow.handle('/flow/action', 'POST', null, () => ({ action: 'cancel', id: job.id }), 'feishu'))[0], 403);
});
