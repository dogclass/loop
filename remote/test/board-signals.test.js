'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const http = require('node:http');
const board = require('../board.js');

const start = Date.UTC(2026, 10, 29, 15);
const item = (id = 'evt', more = {}) => ({ id, at: start, source: 'risk', kind: 'risk:dl-big',
  severity: 'warn', fingerprint: 'risk:download', title: '下载次数升高', summary: '尾号 1234，第12套',
  metrics: { count: 12, rate: 0.08 }, refs: [{ label: '风控', how: '打开汇总页' }],
  needsRaw: false, audience: 'tech', labels: ['第12套'], ...more });

function rig(t, extra = {}) {
  const conf = fs.mkdtempSync(path.join(os.tmpdir(), 'board-feed-')), dir = path.join(conf, 'board');
  const token = crypto.randomBytes(24).toString('hex'), beats = [], jobs = [];
  const file = path.join(conf, 'signal-feed.token');
  require('../platform/index.js').privateWrite(file, token);
  const s = { time: start, dir, file, token, beats, jobs, url: '' };
  const options = { dir, now: () => s.time, projectDir: d => d, executors: ['codex'], jobs: () => jobs,
    create: (fields, link) => { const j = { ...fields, ...link, id: 'job', status: 'queued' }; jobs.push(j); return j; },
    defaultPerson: () => '值班人', verifyWindow() {}, signalFeed: () => s.url,
    signalBeat: (ok, note) => beats.push({ ok, note }), ...extra };
  s.api = board(options);
  s.restart = async () => { await s.api.close(); s.api = board(options); };
  t.after(async () => { await s.api.close(); fs.rmSync(conf, { recursive: true, force: true }); });
  s.call = async (route, body, actor = 'console') => {
    const u = new URL('/board/' + route, 'https://example.invalid');
    return s.api.handle(u.pathname, body ? 'POST' : 'GET', u.searchParams, () => body, actor);
  };
  s.status = async () => (await s.call('signals'))[1];
  s.get = async (n = 1) => (await s.call('ticket?id=BD-' + n))[1];
  s.log = () => fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8');
  return s;
}

test('v1 逐字段拒收；隐私、凭据和接口令牌不会进入心跳和看板', async t => {
  const s = rig(t);
  s.url = 'https://example.invalid';
  const bad = { id: ['', 'x/y', 'x'.repeat(65)], at: ['123', -1, 1.5], source: ['Risk', 'x', 'a'.repeat(33)],
    kind: [1, ''], severity: ['high'], fingerprint: ['', 'a'.repeat(129)], title: ['', '题'.repeat(121)],
    summary: [false, '摘'.repeat(2001)], metrics: [[], null, { n: '3' }, { n: Infinity }, Object.fromEntries(Array.from({ length: 21 }, (_, i) => [i, 1]))],
    refs: [{}, [{}], [{ label: '好', how: false }], Array(6).fill({ label: '标', how: '页' })],
    needsRaw: [1], audience: ['executor'], retainDays: [null, 0, 2.5], labels: ['标签', [1], Array(11).fill('标签')] };
  for (const [key, values] of Object.entries(bad)) for (const v of values) await s.api.signal(item('invalid', { [key]: v }));
  for (const key of Object.keys(item())) {
    const x = item(); delete x[key]; await s.api.signal(x);
  }
  const samples = ['user@example.invalid', '13912345678', '+8613912345678', '13010119901232123X', '192.0.2.1.', 'AB12-CD34-EF56-GH78', 'Bearer ' + s.token, s.token];
  for (const raw of samples) for (const field of [{ title: raw }, { summary: raw }, { labels: [raw] },
    { refs: [{ label: raw, how: '查看' }] }, { refs: [{ label: '查看', how: raw }] }]) await s.api.signal(item('bad', field));
  assert.equal((await s.call('tickets'))[1].list.length, 0);
  assert.ok(!fs.existsSync(path.join(s.dir, 'events.jsonl')));
  assert.equal(s.beats.length, Object.values(bad).flat().length + Object.keys(item()).length + 5 * samples.length);
  assert.ok(s.beats.every(b => !b.ok && samples.every(raw => !b.note.includes(raw))));
  await s.api.signal(item('a'.repeat(64), { source: 'a' + '1'.repeat(31), title: '题'.repeat(120),
    summary: '摘'.repeat(2000), fingerprint: 'f'.repeat(128), labels: Array(10).fill('套'), retainDays: 1 }));
  assert.equal((await s.get()).status, 'triage');
});

test('同页百条只建一单，重启重放旧 id、每小时合评、关闭再现和人工派单', async t => {
  const s = rig(t);
  for (let n = 1; n <= 100; n++) await s.api.signal(item(String(n), {
    metrics: { count: n }, severity: n === 50 ? 'urgent' : 'info' }));
  await s.restart();
  await Promise.all([s.api.signal(item('1')), s.api.signal(item('100'))]);
  let a = await s.get();
  assert.deepEqual([a.status, a.source, a.assignee.kind, a.signal.count, a.signal.severity], ['triage', 'signal', 'none', 100, 'urgent']);
  assert.deepEqual(a.labels, ['信号', 'signal:risk', '第12套']);
  assert.deepEqual(a.signal.ids, Array.from({ length: 20 }, (_, i) => String(81 + i)));
  assert.equal(a.signal.metrics.count, 100);
  assert.match(a.description, /尾号 1234[\s\S]*count[\s\S]*去哪儿看详情[\s\S]*打开汇总页/);
  assert.equal(a.comments.length, 1); assert.match(a.comments[0].text, /再次出现（第 100 次）/);
  s.time += 3600e3;
  await s.api.signal(item('101', { at: s.time }));
  a = await s.get();
  assert.equal(a.comments.length, 2); assert.equal(a.signal.firstAt, start); assert.equal(a.signal.lastAt, s.time);
  await s.call('ticket', { id: a.id, action: 'cancel', ifVersion: a.version });
  await s.api.signal(item('102', { audience: 'person', needsRaw: true }));
  const b = await s.get(2);
  assert.equal(b.reopenOf, a.id); assert.match(b.description, /^曾在 BD-1 处理过，又出现了/);
  assert.equal(b.assignee.who, '值班人'); assert.ok(b.labels.includes('对外沟通') && b.labels.includes('需要原始文件'));
  for (const [n, audience, needsRaw, tag] of [[3, 'person', false, '对外沟通'], [4, 'tech', true, '需要原始文件']]) {
    await s.api.signal(item(String(n), { audience, needsRaw, source: 'src-' + n }));
    const record = await s.get(n);
    assert.equal(record.assignee.kind, 'person'); assert.ok(record.labels.includes(tag));
  }
  await s.api.maintain(); assert.equal(s.jobs.length, 0);
  let v = b.version;
  for (const edit of [{ action: 'update', cwd: path.join(s.dir, 'repo') }, { action: 'assign', assignee: { kind: 'executor', who: 'codex' } },
    { action: 'move', status: 'todo' }]) assert.equal((await s.call('ticket', { id: b.id, ifVersion: v++, ...edit }))[0], 200);
  assert.equal(s.jobs.length, 1);
});

test('北京时间上限按源、只提示一次、老单照加、跨天恢复，窗口改配置', async t => {
  const s = rig(t), config = { source: 'risk', enabled: false, dailyCap: 2 };
  for (const actor of ['mcp', 'client']) assert.equal((await s.call('signals', config, actor))[0], 403);
  assert.equal((await s.call('signals', { source: 'risk', dailyCap: -1 }))[0], 400);
  for (let n = 0; n < 23; n++) await s.api.signal(item('e' + n, { fingerprint: 'f' + n }));
  await s.api.signal(item('again', { fingerprint: 'f1' }));
  assert.equal((await s.get(2)).signal.count, 2);
  await s.restart(); await s.api.signal(item('e20', { fingerprint: 'f20' }));
  const row = (await s.status()).sources.risk;
  assert.deepEqual([row.dailyCap, row.created, row.skipped], [20, 20, 3]);
  assert.equal(s.beats.filter(b => b.note.includes('上限')).length, 1);
  assert.equal(s.api.needs().filter(n => /上限 20 张，其余 3 条已跳过/.test(n.title)).length, 1);
  s.time += 3600e3; await s.api.signal(item('nextday', { fingerprint: 'f20' }));
  assert.equal((await s.status()).sources.risk.created, 1); assert.equal(s.api.needs().length, 0);
  assert.equal((await s.call('signals', config))[0], 200);
  await s.api.signal(item('off')); await s.api.signal(item('off', { source: 'appeal' }));
  assert.equal((await s.status()).sources.appeal.created, 1);
  await s.call('signals', { ...config, enabled: true }); await s.api.signal(item('off'));
  assert.equal((await s.status()).sources.risk.created, 1);
});

// 共用一个清单服务端处理函数。能监听时走真实 HTTP；禁止 bind 的沙箱在传输层注入同样的响应。
async function localFeed(t, reply) {
  const server = http.createServer((req, res) => {
    const [code, json] = reply(new URL(req.url, 'http://127.0.0.1'), req.headers.authorization);
    res.writeHead(code, { 'Content-Type': 'application/json', Connection: 'close' });
    res.end(JSON.stringify(json));
  });
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject); server.listen(0, '127.0.0.1', resolve);
    });
  } catch (e) {
    if (e.code !== 'EPERM' && e.code !== 'EACCES') throw e;
    t.diagnostic('环境禁止监听回环端口，已用注入传输运行同一假清单服务');
    return { url: 'http://127.0.0.1/feed', fetch: async (url, opts) => {
      const [status, body] = reply(url, opts.headers.Authorization);
      return { ok: status === 200, status, json: async () => body };
    } };
  }
  t.after(() => new Promise(resolve => server.close(resolve)));
  return { url: 'http://127.0.0.1:' + server.address().port + '/feed', fetch };
}

test('清单分页、最多五页、空页、部分失败重启、5 分钟节流；结果和错误均不回显令牌', async t => {
  const calls = [];
  let s, failure = true;
  const feed = await localFeed(t, (u, authorization) => {
    const after = u.searchParams.get('after');
    calls.push({ after, authorized: authorization === 'Bearer ' + s.token, limit: u.searchParams.get('limit') });
    const n = Number(after);
    if (n === 1 && failure) return [503, s.token];
    const items = n === 7 ? [] : Array.from({ length: n === 0 ? 100 : 1 }, (_, i) => item('page:' + n + ':' + i));
    return [200, { v: 1, items, next: items.length ? String(n + 1) : after }];
  });
  // 本条测分页和节流，不测超时：放宽总时限，免得全量测试满负载时 5 页真 HTTP 超过默认 15 秒（12-05 部署检查连挂两次）。
  s = rig(t, { signalFetch: feed.fetch, signalTimeout: 120000 }); s.url = feed.url;
  await Promise.all([s.api.pullSignals(), s.api.pullSignals()]);
  const a = await s.get();
  assert.deepEqual([a.signal.count, a.comments.length], [100, 1]);
  let status = await s.status();
  assert.equal(status.cursor, '1'); assert.match(status.lastError, /503/);
  const log = s.log().trim().split('\n').map(JSON.parse);
  assert.equal(log.filter(e => e.type === 'cursor').length, 1);
  assert.ok(log.findIndex(e => e.type === 'cursor') > log.findLastIndex(e => e.received));
  await s.restart(); failure = false; s.time += 299999;
  await s.api.pullSignals(); assert.equal(calls.length, 2);
  s.time++;
  await s.api.pullSignals(); assert.deepEqual(calls.map(c => c.after), ['', '1', '1', '2', '3', '4', '5']);
  status = await s.status();
  assert.equal(status.cursor, '6'); assert.equal(status.lastError, ''); assert.match(status.lastResult, /拉到 5 条，成单 0 张/);
  await s.api.pullSignals(); assert.equal(calls.length, 7);
  s.time += 300000; await s.api.pullSignals();
  assert.equal((await s.status()).cursor, '7'); assert.equal((await s.get()).signal.count, 106);
  assert.ok(calls.every(c => c.authorized && c.limit === '100'));
  assert.ok(![s.log(), JSON.stringify(s.beats), JSON.stringify(await s.status())].join('').includes(s.token));
});

test('游标落盘中断，已成单和去重回执一同保留，重启从旧游标重拉', async t => {
  const calls = [];
  const s = rig(t, { signalFetch: async url => {
    const after = url.searchParams.get('after'); calls.push(after);
    return { ok: true, json: async () => ({ v: 1, items: after ? [] : [item()], next: 'end' }) };
  } });
  s.url = 'https://example.invalid';
  const append = fs.appendFileSync;
  fs.appendFileSync = (fd, line, ...args) => {
    if (JSON.parse(line).type === 'cursor') throw Error('模拟磁盘中断');
    append(fd, line, ...args);
  };
  try { await s.api.pullSignals(); } finally { fs.appendFileSync = append; }
  assert.equal((await s.status()).cursor, '');
  assert.equal((await s.get()).signal.count, 1);
  await s.restart(); s.time += 300000; await s.api.pullSignals();
  assert.deepEqual(calls, ['', '', 'end']); assert.equal((await s.status()).cursor, 'end');
  assert.equal((await s.get()).signal.count, 1);
});

test('未配置、权限和传输限制；异常信封、回显凭据与超时均安全退避至 60 分钟', async t => {
  let calls = 0, reply;
  const s = rig(t, { signalTimeout: 10, signalFetch: async (_url, opts) => {
    calls++;
    assert.equal(opts.redirect, 'error');
    if (reply === 'timeout') return new Promise((_, reject) => {
      // AbortSignal.timeout 的计时器不维持事件循环。
      const keep = setTimeout(reject, 1000);
      opts.signal.addEventListener('abort', () => { clearTimeout(keep); reject(Error(s.token)); }, { once: true });
    });
    if (reply === 'throw') throw Error(s.token);
    return { ok: true, json: async () => reply };
  } });
  await s.api.pullSignals(); assert.equal(calls, 0); assert.equal(s.beats.length, 0);
  s.url = 'https://example.invalid';
  fs.renameSync(s.file, s.file + '.test');
  await s.api.pullSignals(); assert.equal((await s.status()).configured, false);
  fs.renameSync(s.file + '.test', s.file);
  if (process.platform !== 'win32') {
    fs.chmodSync(s.file, 0o644); await s.api.pullSignals();
    assert.equal((await s.status()).configured, false); fs.chmodSync(s.file, 0o600);
  }
  assert.ok(!fs.existsSync(s.dir));
  s.url = 'http://example.invalid/feed'; await s.api.pullSignals();
  assert.equal(calls, 0); assert.match((await s.status()).lastError, /地址/);
  s.time += 300000; s.url = 'https://example.invalid';
  for (const [i, value] of ['timeout', 'throw', { v: 2, items: [], next: '' }, { v: 1, items: [], next: s.token },
    { v: 1, items: [item()], next: s.token }, { v: 1, items: Array(101).fill(item()), next: 'large' },
    { v: 1, items: [item()], next: '' }].entries()) {
    reply = value; await s.api.pullSignals();
    // 换到 HTTPS 清单后从自己的首次失败（5 分钟）算，不能继承上一地址的退避。
    const status = await s.status(), wait = Math.min(5 * 2 ** i, 60) * 60000;
    assert.equal(status.nextAt - s.time, wait);
    assert.equal(status.cursor, ''); assert.ok(status.lastError);
    s.time += wait - 1; await s.api.pullSignals(); assert.equal(calls, i + 1); s.time++;
  }
  reply = { v: 1, items: [], next: '' }; await s.api.pullSignals();
  assert.equal((await s.status()).lastError, ''); assert.ok(s.beats.at(-1).ok);
  assert.ok(!s.log().includes(s.token) && !JSON.stringify(s.beats).includes(s.token));
});

test('真实窗口签名绑定来源、开关和上限，MCP 重放、客户端写入均被拒，令牌文件禁止下载', async t => {
  const { windowVerifier, checkFeishuFile, checkKeyWrite } = require('../window-proof.js');
  const { testWindow } = require('./fixtures/window.js');
  const s = rig(t, { verifyWindow: b => verify(b) }), conf = path.dirname(s.dir);
  const sign = testWindow(conf), verify = windowVerifier(conf);
  const body = sign({ action: 'signals', id: 'risk', source: 'risk', enabled: false, dailyCap: 0 });
  for (const changed of [{ source: 'appeal' }, { dailyCap: 8 }, { enabled: true }])
    assert.equal((await s.call('signals', { ...body, ...changed }))[0], 403);
  for (const actor of ['mcp', 'client']) assert.equal((await s.call('signals', body, actor))[0], 403);
  assert.equal((await s.call('signals', body))[0], 200);
  assert.equal((await s.call('signals', body))[0], 403);
  await s.restart(); assert.equal((await s.status()).sources.risk.enabled, false);
  assert.throws(() => checkFeishuFile(conf, s.file), { status: 403 });
  assert.throws(() => checkKeyWrite(conf, conf, path.basename(s.file)), { status: 403 });
});

test('一页夹带无效项与超限时保留有效单，心跳汇报最终跳过数，下次不重复提示', async t => {
  let data;
  const s = rig(t, { signalFetch: async url => {
    const after = url.searchParams.get('after');
    return { ok: true, json: async () => after === data.next ? { v: 1, next: after, items: [] } : data };
  } });
  s.url = 'https://example.invalid';
  await s.call('signals', { source: 'risk', dailyCap: 1 });
  data = { v: 1, next: 'page1', items: [item('keep'), item('bad', { title: s.token }),
    item('cap1', { fingerprint: 'extra' }), item('cap2', { fingerprint: 'extra' })] };
  await s.api.pullSignals();
  assert.equal((await s.status()).sources.risk.created, 1);
  assert.match(s.beats.at(-1).note, /成单 1 张.*校验丢弃 1 条.*上限 1 张，其余 2 条已跳过/);
  s.time += 300000;
  data = { v: 1, next: 'page2', items: [item('cap3', { fingerprint: 'extra' }),
    item('repeat', { needsRaw: true, at: s.time })] };
  await s.api.pullSignals();
  assert.equal(s.beats.filter(b => b.note.includes('上限')).length, 1);
  const kept = await s.get();
  assert.equal(kept.assignee.kind, 'person'); assert.equal(kept.signal.count, 2);
  assert.equal(s.jobs.length, 0);
  assert.ok(!s.log().includes(s.token) && !JSON.stringify(s.beats).includes(s.token));
});

test('技术草稿人工接运行后再次收到信号只记数；完成后的再现关联到原单', async t => {
  const s = rig(t);
  await s.api.signal(item('first'));
  let ticket = await s.get();
  const edit = async b => {
    const [status, updated] = await s.call('ticket', { id: ticket.id, ifVersion: ticket.version, ...b });
    assert.equal(status, 200); ticket = updated;
  };
  await edit({ action: 'update', cwd: path.join(s.dir, 'repo') });
  await edit({ action: 'assign', assignee: { kind: 'executor', who: 'codex' } });
  await edit({ action: 'move', status: 'todo' });
  const j = s.jobs[0];
  await s.api.signal(item('second'));
  await s.api.onRun(Object.assign(j, { status: 'done', endedAt: s.time }));
  ticket = await s.get(); assert.equal(ticket.status, 'review');
  await s.api.signal(item('third')); await s.api.maintain();
  ticket = await s.get(); assert.equal(ticket.signal.count, 3); assert.equal(s.jobs.length, 1);
  await edit({ action: 'move', status: 'done' });
  await s.api.signal(item('fourth')); assert.equal((await s.get(2)).reopenOf, ticket.id);
});

test('回环云端（第 4a 批）：repeat 一次加 N；清单带的本月额度只留认得的数字并回调；登录云端时令牌由账号给，不读令牌文件', async t => {
  const cloudToken = 'lc1_' + crypto.randomBytes(16).toString('hex');
  let seen = '';
  const quotas = [];
  const feed = await localFeed(t, (u, authorization) => {
    seen = authorization;
    const n = Number(u.searchParams.get('after') || 0);
    const items = n === 0 ? [item('p1.1'), item('p1.2', { repeat: 4 })] : [];
    return [200, { v: 1, items, next: items.length ? '2' : String(n), quota: { month: '2026-11', used: 9, limit: 10, held: 3, resetAt: start + 1, extra: 'x' } }];
  });
  const s = rig(t, { signalFetch: feed.fetch, signalToken: () => cloudToken, onQuota: q => quotas.push(q) });
  s.url = feed.url;
  await s.api.pullSignals();
  assert.equal(seen, 'Bearer ' + cloudToken, '用的是云端设备令牌');
  assert.equal((await s.get()).signal.count, 5, '1 + repeat 4');
  const st = await s.status();
  assert.deepEqual(st.quota, { month: '2026-11', used: 9, limit: 10, held: 3, resetAt: start + 1 });
  assert.deepEqual(quotas, [st.quota]);
  assert.equal(st.configured, true);
  // 新问题第一条就带 repeat（云端补进来的留存问题）
  await s.api.signal(item('p2.1', { fingerprint: 'other', repeat: 7 }));
  assert.equal((await s.get(2)).signal.count, 7);
  for (const bad of [0, -1, 1.5, '2', 1e7]) assert.equal((await s.api.signal(item('bad', { repeat: bad }))).outcome, 'invalid', 'repeat=' + bad);
  assert.equal((await s.call('tickets'))[1].list.length, 2);
  assert.ok(![s.log(), JSON.stringify(await s.status())].join('').includes(cloudToken));
});

test('R1211-S2 同名来源和相同事件号在不同空间独立去重、限额、推进和重启', async t => {
  const calls = [], a = 'https://example.invalid/v1/feed?space=alpha', b = 'https://example.invalid/v1/feed?space=beta';
  const s = rig(t, { signalFetch: async url => {
    const sp = url.searchParams.get('space'), cursor = url.searchParams.get('after');
    calls.push([sp, cursor]);
    return { ok: true, json: async () => ({ v: 1, next: '1', items: cursor ? [] : [item('shared', { title: sp })],
      quota: { month: '2026-11', used: sp === 'alpha' ? 1 : 2, limit: 20, held: 0, resetAt: start + 10000 } }) };
  } });
  s.url = a;
  await s.call('signals', { source: 'risk', dailyCap: 1 });
  await s.api.pullSignals();
  assert.equal(s.api.signalQuota().used, 1);
  s.url = b;
  assert.equal(s.api.signalQuota(), null);
  assert.equal((await s.status()).cursor, '');
  await s.api.pullSignals();
  assert.equal((await s.get(1)).title, 'alpha');
  assert.equal((await s.get(2)).title, 'beta');
  assert.equal(s.api.signalQuota().used, 2);
  await s.restart();
  s.url = a;
  assert.equal(s.api.signalQuota().used, 1);
  assert.equal((await s.status()).sources.risk.dailyCap, 1);
  s.time += 300000; await s.api.pullSignals();
  assert.deepEqual(calls, [['alpha', ''], ['alpha', '1'], ['beta', ''], ['beta', '1'], ['alpha', '1']]);
  assert.ok(!s.log().includes(a) && !s.log().includes(b) && !s.log().includes(s.token));
});
test('R1211-S2 未取到默认空间时以设备区分同一地址，直接巡检仍服从当前配置', async t => {
  let device = 'lc1_' + 'a'.repeat(24);
  const s = rig(t, { signalToken: () => device, signalFetch: async url => ({ ok: true,
    json: async () => ({ v: 1, next: '1', items: url.searchParams.get('after') ? [] : [item('shared')] }) }) });
  s.url = 'https://example.invalid/v1/feed';
  await s.call('signals', { source: 'patrol', enabled: false });
  assert.equal((await s.api.signal(item('check', { source: 'patrol' }))).outcome, 'disabled');
  await s.api.pullSignals();
  assert.ok(!s.log().includes(device));
  device = 'lc1_' + 'b'.repeat(24);
  await s.api.pullSignals();
  assert.equal(s.api.allTickets().length, 2);
  assert.ok(!s.log().includes(device));
});

test('R1211-S2 旧空间的迟到清单不能成单、记额度或挡住新空间立即轮询', async t => {
  let finish;
  const quotas = [];
  const s = rig(t, { onQuota: q => quotas.push(q), signalFetch: async url => {
    if (url.searchParams.get('space') === 'old' && !url.searchParams.get('after')) return new Promise(resolve => {
      finish = () => resolve({ ok: true, json: async () => ({ v: 1, items: [item('late')], next: 'late',
        quota: { month: '2026-11', used: 1, limit: 10, held: 0, resetAt: 10000 } }) });
    });
    return { ok: true, json: async () => ({ v: 1, items: url.searchParams.get('after') ? [] : [item('now')], next: '1' }) };
  } });
  s.url = 'https://example.invalid/v1/feed?space=old';
  const late = s.api.pullSignals();
  s.url = 'https://example.invalid/v1/feed?space=new';
  finish(); await late;
  assert.equal(s.api.allTickets().length, 0);
  assert.deepEqual(quotas, []);
  await s.api.pullSignals();
  assert.deepEqual((await s.get()).signal.ids, ['now']);
});

test('R1211-S2 另一空间的验证结果不得关闭旧单，旧问题号也不能报给新空间', async t => {
  const reports = [];
  let round = 0;
  const s = rig(t, { onSignalFixed: async ids => { reports.push(ids); return null; },
    signalFetch: async url => {
      const after = url.searchParams.get('after');
      const event = round ? { id: 'v1', at: start, source: 'risk', fingerprint: item().fingerprint,
        verify: { result: 'gone', liveAt: start, until: start + 1, round: 1 } } : item('original');
      return { ok: true, json: async () => ({ v: 1, items: after ? [] : [event], next: '1' }) };
    } });
  s.url = 'https://example.invalid/v1/feed?space=old';
  await s.api.pullSignals();
  for (const change of [{ action: 'update', cwd: path.join(s.dir, 'repo') },
    { action: 'assign', assignee: { kind: 'executor', who: 'codex' } }, { action: 'move', status: 'todo' }]) {
    const tk = await s.get();
    assert.equal((await s.call('ticket', { id: tk.id, ifVersion: tk.version, ...change }))[0], 200);
  }
  await s.api.onRun(Object.assign(s.jobs[0], { status: 'applied', endedAt: s.time }));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(reports, [['original']]);
  round++;
  s.url = 'https://example.invalid/v1/feed?space=new';
  s.time += 300000;
  await s.api.pullSignals();
  assert.equal((await s.get()).signal.watch.state, 'fixed');
  assert.deepEqual(reports, [['original']]);
});

test('清单盯守时间越界只报一次告警，保留同页正常判定并持久推进游标', async t => {
  const verdict = (id, fields) => ({ id, at: start, source: 'risk', fingerprint: item().fingerprint,
    verify: { result: 'watching', liveAt: start, until: start + 864e5, round: 1, ...fields } });
  const pages = new Map(), cursors = [];
  const s = rig(t, { onSignalFixed: () => null, signalFetch: async url => {
    const after = url.searchParams.get('after');
    cursors.push(after);
    return { ok: true, json: async () => ({ v: 1, ...(pages.get(after) || { items: [], next: after }) }) };
  } });
  s.url = 'https://example.invalid/feed';
  pages.set('', { items: [item('original')], next: '1' });
  await s.api.pullSignals();
  for (const change of [{ action: 'update', cwd: path.join(s.dir, 'repo') },
    { action: 'assign', assignee: { kind: 'executor', who: 'codex' } }, { action: 'move', status: 'todo' }]) {
    const tk = await s.get();
    assert.equal((await s.call('ticket', { id: tk.id, ifVersion: tk.version, ...change }))[0], 200);
  }
  await s.api.onRun(Object.assign(s.jobs[0], { status: 'applied', endedAt: s.time }));
  assert.equal((await s.get()).signal.watch.state, 'fixed');
  pages.set('1', { items: [verdict('bad', { until: 8.64e15 - 1 }), verdict('bad-live', { liveAt: Number.MAX_SAFE_INTEGER }),
    verdict('bad-end', { endAt: -1 }), item('bad-time', { at: 8.64e15 }), verdict('good'), item('other', { fingerprint: 'another' })], next: '2' });
  s.time += 300000;
  await s.api.pullSignals();
  const status = await s.status();
  assert.deepEqual([status.cursor, status.lastError], ['2', '']);
  assert.equal((await s.get()).signal.watch.until, start + 864e5);
  assert.deepEqual((await s.get(2)).signal.ids, ['other']);
  assert.equal(s.beats.filter(b => !b.ok).length, 1);
  assert.match(s.beats.at(-1).note, /校验丢弃 4 条/);
  await s.restart();
  s.time += 300000;
  await s.api.pullSignals();
  assert.deepEqual(cursors, ['', '1', '1', '2', '2']);
  assert.equal(s.beats.at(-1).ok, true);
});

test('清单解压后过大或游标过长时不建单也不前移游标', async t => {
  for (const extra of [{ next: 'a'.repeat(2049) }, { text: ' '.repeat(4 * 1024 * 1024) }]) {
    const s = rig(t, { signalFetch: async () => new Response(JSON.stringify({ v: 1, next: '1', items: [item()], ...extra })) });
    s.url = 'https://example.invalid/feed';
    await s.api.pullSignals();
    assert.equal((await s.status()).cursor, '');
    assert.match((await s.status()).lastError, /清单/);
    assert.deepEqual((await s.call('tickets'))[1].list, []);
  }
});

for (const query of ['', '?space=shared']) test('R1211-S2 手配清单只换令牌也隔离去重和游标，换回来仍从自己的游标继续 ' + query, async t => {
  const calls = [];
  const s = rig(t, { signalFetch: async url => {
    const cursor = url.searchParams.get('after');
    calls.push(cursor);
    return { ok: true, json: async () => ({ v: 1, next: '1', items: cursor ? [] : [item('same')] }) };
  } });
  s.url = 'https://example.invalid/feed' + query;
  await s.api.pullSignals();
  const other = 'b'.repeat(48);
  require('../platform').privateWrite(s.file, other);
  assert.equal((await s.status()).cursor, '');
  await s.api.pullSignals();
  assert.equal(s.api.allTickets().length, 2);
  require('../platform').privateWrite(s.file, s.token);
  s.time += 300000;
  await s.api.pullSignals();
  assert.deepEqual(calls, ['', '1', '', '1', '1']);
  assert.ok(!s.log().includes(s.token) && !s.log().includes(other));
});

test('R1211-S2 账号模块已确认同一空间时换设备令牌沿用游标', async t => {
  let device = 'lc1_' + 'a'.repeat(24);
  const s = rig(t, { signalToken: () => device, signalFetch: async url => ({ ok: true,
    json: async () => ({ v: 1, next: '1', items: url.searchParams.get('after') ? [] : [item('fromCloud')] }) }) });
  s.url = 'https://example.invalid/v1/feed?space=confirmed';
  await s.api.pullSignals();
  device = 'lc1_' + 'b'.repeat(24);
  assert.equal((await s.status()).cursor, '1');
  s.time += 300000;
  await s.api.pullSignals();
  assert.equal(s.api.allTickets().length, 1);
});

test('L3-06：信号字段限长、轮换来源受全局日限额约束、seen 按日分桶随时间过期清理', async t => {
  // 正例 1：原本无上限的 kind / metrics 键 / labels 元素 / refs.label / refs.how 超长被拒
  const s = rig(t, { signalGlobalDailyCap: 5, seenRetainDays: 3 });
  const oversized = [
    { kind: 'k'.repeat(65) },
    { metrics: { ['m'.repeat(65)]: 1 } },
    { labels: ['l'.repeat(65)] },
    { refs: [{ label: 'r'.repeat(81), how: 'ok' }] },
    { refs: [{ label: 'ok', how: 'h'.repeat(501) }] },
  ];
  for (const [i, patch] of oversized.entries()) {
    assert.equal((await s.api.signal(item('over-' + i, patch))).outcome, 'invalid');
  }
  assert.equal(s.api.allTickets().length, 0);

  // 正例 2：轮换 1000 个 source 名（先测 12 个超过全局上限 5），总建单不超过全局上限；次日恢复
  let created = 0, capped = 0;
  for (let i = 0; i < 12; i++) {
    const r = (await s.api.signal(item('rot-' + i, { source: 'src-' + i, fingerprint: 'fp-' + i }))).outcome;
    if (r === 'created') created++;
    if (r === 'cap') capped++;
  }
  assert.equal(created, 5);
  assert.equal(capped, 7);
  assert.equal(s.api.allTickets().length, 5);

  // 反例：同日内已见信号正常去重
  assert.equal((await s.api.signal(item('rot-0', { source: 'src-0', fingerprint: 'fp-0' }))).outcome, 'duplicate');

  // 正例 3：默认全局上限 500 验证（轮换 520 个不同 source 名总建单严格为 500）
  const sDefault = rig(t);
  let defCreated = 0;
  for (let i = 0; i < 520; i++) {
    const r = (await sDefault.api.signal(item('d-' + i, { source: 's' + i, fingerprint: 'dfp-' + i }))).outcome;
    if (r === 'created') defCreated++;
  }
  assert.equal(defCreated, 500);

  // 正例 4：注入时钟推进超过 seenRetainDays（3 天）后，旧 seen 分桶被清理，旧事件 id 不再留存在 seenByDay 中
  s.time += 4 * 86400e3;
  assert.equal((await s.api.signal(item('fresh-day4', { at: s.time, source: 'risk', fingerprint: 'fp-day4' }))).outcome, 'created');
  await s.restart();
  // 旧 rot-0 的 seen 分桶已清理（超过 3 天），同 id 再次投递不再返回 duplicate
  const afterPrune = (await s.api.signal(item('rot-0', { at: s.time, source: 'src-0', fingerprint: 'fp-0' }))).outcome;
  assert.notEqual(afterPrune, 'duplicate');
});
