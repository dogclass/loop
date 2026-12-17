'use strict';
// 网关页（AI 账号 → 网关、回环设置页）用的接口：总览白名单、校准转发、每单上限（窗口签名）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { writeJson, writeText } = require('../jsonfile.js');
const { overview, calibrate, gatewayPolicy } = require('../flow-gateway.js');
const { startGateway } = require('../gateway.js');
const flow = require('../flow');
const { testWindow } = require('./fixtures/window.js');
const { loopback, jsonCall } = require('./fixtures/loopback.js');

function tmp(t, prefix) {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}
const SECRET_URL = 'http://127.0.0.1:9/secret-upstream/v1'; // 关着的本机口：不发真实请求，探测也立刻失败
function gatewayDir(t) {
  const dir = tmp(t, 'gwpage-'), admin = randomUUID();
  writeText(path.join(dir, 'token'), admin);
  writeText(path.join(dir, 'zp.key'), 'sk-upstream-' + randomUUID());
  writeJson(path.join(dir, 'gateway.json'), {
    providers: [
      { id: 'zp', kind: 'openai', baseURL: SECRET_URL, keyFile: 'zp.key', models: ['glm-5.4'], maxJobs: 2,
        plan: { unit: '积分', window5h: 2000, weekly: 10000, offPeakMult: 0.5, perJob: 800, rate: { 'glm-5.4': { input: 4.6, cacheRead: 1.1, output: 16 } } } },
      { id: 'ds', kind: 'openai', baseURL: SECRET_URL, keyFile: 'zp.key', models: ['v4'], longOnly: true, daily: { amount: 5 } },
      { id: 'bad', kind: 'openai', baseURL: 'not a url', keyFile: 'zp.key', models: ['x'] },
    ],
    groups: { mid: ['zp/glm-5.4', 'ds/v4'] },
    peaks: { zp: { days: [1, 2, 3, 4, 5], hours: [[14, 18]], avoid: true } },
  });
  return { dir, admin };
}

test('总览：没配置 / 网关没跑 / 跑着三种状态；只回白名单字段，没有 key、keyFile、baseURL', async (t) => {
  assert.deepEqual(await overview({ dir: tmp(t, 'gwpage-empty-'), port: 7695 }), { state: 'unconfigured', reason: '' });
  const { dir, admin } = gatewayDir(t);
  const down = await overview({ dir, port: 0 });
  assert.equal(down.state, 'error');
  assert.deepEqual(down.groups.mid, ['zp/glm-5.4', 'ds/v4']);
  assert.deepEqual(down.disabled, ['bad']);
  const calls = [];
  const call = async (method, route, headers, body, port) => {
    calls.push({ method, route, token: headers['x-vpsc-token'], port });
    if (route === '/_vpsc/status') return { daily: { amount: 1.5, input: 3, cacheRead: 4, cacheWrite: 1,
      byModel: { 'glm-5.4': { inputTotal: 8, cacheRead: 4, secretField: 'leak', cacheHitRate: 999 }, 'not-listed': { inputTotal: 5, cacheRead: 1 } } }, providers: {
      zp: { loaded: true, available: false, cooling: true, cooldown: { type: 'plan5h', until: 1700000000000, counts: { x: 1 } }, daily: { requests: 3, tokens: 9, amount: 0, input: 3, cacheRead: 4, cacheWrite: 1 }, secretField: 'leak' },
      ds: { loaded: true, available: true, daily: { requests: 1, tokens: 2, amount: 1.5 }, warning80: true } } };
    if (route === '/_vpsc/plan') return { zp: { unit: '积分', window5h: 2000, weekly: 10000, used5h: 1234, usedWeek: 2005,
      window5hStartAt: 1, window5hResetAt: 2, weekResetAt: 3, calibratedAt: 4 } };
    throw Error('unexpected ' + route);
  };
  const up = await overview({ dir, port: 7001, call });
  assert.equal(up.state, 'running');
  assert.ok(calls.every(c => c.token === admin && c.port === 7001));
  const zp = up.providers.find(p => p.id === 'zp'), ds = up.providers.find(p => p.id === 'ds');
  assert.deepEqual(zp.plan, { unit: '积分', perJob: 800, offPeakMult: 0.5, shared: false, window5h: 2000, weekly: 10000, used5h: 1234, usedWeek: 2005,
    window5hStartAt: 1, window5hResetAt: 2, weekResetAt: 3, calibratedAt: 4 });
  assert.deepEqual(zp.status.cooldown, { type: 'plan5h', until: 1700000000000 });
  assert.deepEqual(zp.peak, { days: [1, 2, 3, 4, 5], hours: [[14, 18]], avoid: true });
  assert.equal(zp.maxJobs, 2);
  assert.equal(ds.longOnly, true);
  assert.deepEqual(ds.dailyLimit, { amount: 5 });
  assert.equal(ds.status.warning80, true);
  const stats = { inputTotal: 8, cacheRead: 4, cacheHitRate: 0.5 };
  assert.deepEqual(up.today, { amount: 1.5, channel: 'gateway', ...stats, byModel: { 'glm-5.4': stats } });
  assert.deepEqual(zp.status.today, { requests: 3, tokens: 9, amount: 0, ...stats });
  assert.equal(ds.status.today.cacheHitRate, null);
  const text = JSON.stringify(up);
  for (const s of [admin, SECRET_URL, 'zp.key', 'sk-upstream', 'secretField', 'counts']) assert.ok(!text.includes(s), s);
  const silent = await overview({ dir, port: 7001, call: async () => { throw Error('down'); } });
  assert.equal(silent.state, 'error');
  assert.equal(silent.reason, '网关没有响应');
});

test('校准：只转发四个字段、留空的不发；错误翻成人话', async (t) => {
  const { dir } = gatewayDir(t);
  const sent = [];
  const call = async (method, route, headers, body) => {
    if (method === 'POST') { sent.push({ route, body }); return {}; }
    return route === '/_vpsc/status' ? { providers: {} } : {};
  };
  const r = await calibrate({ dir, port: 7001, call }, 'zp', { used5h: 100, window5hResetAt: '', usedWeek: null, weekResetAt: '2026-12-12 20:20', extra: 1 });
  assert.equal(r.state, 'running');
  assert.deepEqual(sent, [{ route: '/_vpsc/plan/zp/calibrate', body: { used5h: 100, weekResetAt: '2026-12-12 20:20' } }]);
  await assert.rejects(calibrate({ dir, port: 7001, call }, 'zp', {}), /至少填一项/);
  await assert.rejects(calibrate({ dir, port: 7001, call }, '../x', { used5h: 1 }), /套餐名称/);
  await assert.rejects(calibrate({ dir, port: 7001, call }, 'zp', { used5h: -1 }), /不小于 0/);
  await assert.rejects(calibrate({ dir, port: 7001, call }, 'zp', { used5h: '5' }), /不小于 0/);
  await assert.rejects(calibrate({ dir, port: 0, call }, 'zp', { used5h: 1 }), /没在运行/);
  const failing = status => async () => { throw Object.assign(Error('x'), { status }); };
  await assert.rejects(calibrate({ dir, port: 7001, call: failing(404) }, 'zp', { used5h: 1 }), /没有配置套餐/);
  await assert.rejects(calibrate({ dir, port: 7001, call: failing(400) }, 'zp', { used5h: 1 }), /重置时间要晚于现在/);
});

test('真网关：总览读到套餐、校准写进去并且重启后还在', async (t) => {
  const call = await loopback(t) === 'piped' ? jsonCall : undefined; // 能监听回环时走真 fetch
  const { dir: base } = gatewayDir(t);
  const dir = base, at = port => ({ dir, port, ...(call && { call }) });
  let gw = await startGateway({ dir, port: 0 });
  t.after(() => new Promise(r => { gw.closeAllConnections?.(); gw.close(r); }));
  const port = () => gw.address().port;
  const first = await overview(at(port()));
  assert.equal(first.state, 'running');
  const zp = first.providers.find(p => p.id === 'zp');
  assert.equal(zp.plan.used5h, 0);
  assert.equal(zp.plan.window5h, 2000);
  assert.equal(zp.status.loaded, true);
  const reset = Date.now() + 3 * 86400000;
  const after = await calibrate(at(port()), 'zp', { usedWeek: 2005, weekResetAt: reset });
  const q = after.providers.find(p => p.id === 'zp').plan;
  assert.equal(q.usedWeek, 2005);
  assert.equal(q.weekResetAt, reset);
  assert.ok(q.calibratedAt > 0);
  await assert.rejects(calibrate(at(port()), 'ds', { used5h: 1 }), /没有配置套餐/);
  await assert.rejects(calibrate(at(port()), 'zp', { weekResetAt: Date.now() - 1000 }), /晚于现在/);
  await new Promise(r => { gw.closeAllConnections?.(); gw.close(r); });
  gw = await startGateway({ dir, port: 0 });
  assert.equal((await overview(at(port()))).providers.find(p => p.id === 'zp').plan.usedWeek, 2005);
});

test('/flow/gateway：读总览和每单上限；改上限要窗口签名，签名绑定数值；改完签 key 用新上限', async (t) => {
  const home = tmp(t, 'gwpage-flow-'), conf = path.join(home, 'conf');
  fs.mkdirSync(path.join(conf, 'flow'), { recursive: true });
  const api = flow({ HOME: home, CONF_DIR: conf }, { noTimers: true });
  const sign = testWindow(conf);
  const call = (p, M, fields, source) => api.handle(p, M, new URLSearchParams(), () => ({ ...fields }), source);
  const [code, view] = await call('/flow/gateway', 'GET', {}, 'console');
  assert.equal(code, 200);
  assert.equal(view.state, 'unconfigured');
  assert.deepEqual(view.caps.amount, { light: null, mid: null, heavy: null, defaults: null });
  assert.deepEqual(view.caps.tokens.defaults, { light: 2e6, mid: 5e6, heavy: 10e6 });
  assert.equal(view.caps.tokens.mid, null);

  const b = { action: 'gateway-caps', id: 'caps', values: { amount: { light: null, mid: 2.5, heavy: 8 }, tokens: { mid: 3e6 } } };
  for (const source of ['console', 'client', 'mcp']) assert.equal((await call('/flow/gateway', 'POST', b, source))[0], 403, source);
  assert.equal((await call('/flow/window-action', 'POST', sign(b), 'mcp'))[0], 403);
  assert.equal((await call('/flow/window-action', 'POST', { ...sign(b), values: { amount: { mid: 999 } } }, 'client'))[0], 403, '改了数值签名对不上');
  const [ok, saved] = await call('/flow/window-action', 'POST', sign(b), 'client');
  assert.equal(ok, 200);
  assert.deepEqual(saved.caps.amount, { light: null, mid: 2.5, heavy: 8, defaults: null });
  assert.equal(saved.caps.tokens.mid, 3e6);
  const cfg = JSON.parse(fs.readFileSync(path.join(conf, 'flow', 'config.json'), 'utf8'));
  assert.deepEqual([cfg.gatewayAmount, cfg.gatewayBudgets], [{ mid: 2.5, heavy: 8 }, { mid: 3e6 }]);
  const policy = gatewayPolicy({}, cfg, 'mid', false);
  assert.deepEqual([policy.amountBudget, policy.tokenBudget], [2.5, 3e6]);

  const bad = { action: 'gateway-caps', id: 'caps', values: { amount: { mid: -1 } } };
  assert.equal((await call('/flow/window-action', 'POST', sign(bad), 'client'))[0], 400);
  const clear = { action: 'gateway-caps', id: 'caps', values: { amount: { light: null, mid: null, heavy: null } } };
  const [, cleared] = await call('/flow/window-action', 'POST', sign(clear), 'client');
  assert.deepEqual(cleared.caps.amount, { light: null, mid: null, heavy: null, defaults: null });
  assert.equal(cleared.caps.tokens.mid, 3e6, '只改金额时 token 上限不动');
  const audit = fs.readFileSync(path.join(conf, 'flow', 'audit.jsonl'), 'utf8');
  assert.match(audit, /改网关每单上限/);
});
