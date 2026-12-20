'use strict';
// 12-10 防封加固：额度探测合并并发、429 / 401 冷却、不跟随重定向、自定义接口不查；订阅号进程环境去掉全局 key 和中转地址
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const quota = require('../claude-quota.js');
const { dropGatewayEnv } = require('../executor-caps.js');

const OK = { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ five_hour: { utilization: 10 } }) };
const res = (status, retry) => ({ ok: false, status, headers: { get: (k) => (k === 'retry-after' ? retry ?? null : null) } });
const env = {}; // 不读本机真实环境变量
function setup(t, impl) {
  quota._reset();
  t.after(() => quota._reset());
  return t.mock.method(global, 'fetch', impl);
}

test('同一个登录同时来的查询只发一次，参数禁止跟随重定向', async (t) => {
  const pending = [];
  const fetch = setup(t, () => new Promise((r) => pending.push(() => r(OK))));
  const a = quota('tok-a', 1000, { env }), b = quota('tok-a', 1000, { env }), c = quota('tok-b', 1000, { env });
  await new Promise((r) => setImmediate(r));
  assert.equal(fetch.mock.callCount(), 2, '两个登录各一次');
  for (const call of fetch.mock.calls) assert.equal(call.arguments[1].redirect, 'error');
  pending.forEach((f) => f());
  const [ra, rb, rc] = await Promise.all([a, b, c]);
  assert.ok(ra.data && rc.data);
  assert.equal(ra, rb, '合并的两个拿到同一份结果');
  // 结束后再查会重新发（成功结果不在这里缓存，缓存在调用方）
  fetch.mock.mockImplementation(async () => OK);
  await quota('tok-a', 2000, { env });
  assert.equal(fetch.mock.callCount(), 3);
});

test('429 冷却 5 → 15 → 60 分钟，冷却期间不发请求；Retry-After 更长按它；成功后清零', async (t) => {
  const fetch = setup(t, async () => res(429));
  const min = 60e3;
  let r = await quota('tok', 0, { env });
  assert.equal(r.error, 'rate_limited'); assert.equal(r.retryAt, 5 * min);
  r = await quota('tok', 4 * min, { env });
  assert.deepEqual([r.error, r.cooling, fetch.mock.callCount()], ['rate_limited', true, 1], '冷却中不发');
  r = await quota('tok', 5 * min, { env });
  assert.equal(r.retryAt, 20 * min, '第二次 15 分钟');
  r = await quota('tok', 20 * min, { env });
  assert.equal(r.retryAt, 80 * min, '第三次 60 分钟');
  r = await quota('tok', 80 * min, { env });
  assert.equal(r.retryAt, 140 * min, '封顶 60 分钟');
  fetch.mock.mockImplementation(async () => res(429, '7200'));
  r = await quota('other', 0, { env });
  assert.equal(r.retryAt, 7200e3, 'Retry-After 两小时比 5 分钟长');
  fetch.mock.mockImplementation(async () => OK);
  assert.ok((await quota('tok', 140 * min, { env })).data);
  fetch.mock.mockImplementation(async () => res(429));
  assert.equal((await quota('tok', 141 * min, { env })).retryAt, 146 * min, '成功后从 5 分钟重来');
  assert.equal(quota.retryAfter('120', 0), 120e3);
  assert.equal(quota.retryAfter(new Date(90e3).toUTCString(), 0), 90e3);
  assert.equal(quota.retryAfter('不是时间', 0), 0);
});

test('401 冷却 30 分钟；换了令牌（重新登录 / 续期）马上能查', async (t) => {
  const fetch = setup(t, async () => res(401));
  assert.equal((await quota('old', 0, { env })).error, 'token_invalid');
  const again = await quota('old', 29 * 60e3, { env });
  assert.deepEqual([again.error, again.cooling], ['token_invalid', true]);
  assert.equal(fetch.mock.callCount(), 1);
  fetch.mock.mockImplementation(async () => OK);
  assert.ok((await quota('new', 1000, { env })).data);
  assert.equal(fetch.mock.callCount(), 2);
});

test('网络错误不冷却', async (t) => {
  const fetch = setup(t, async () => { throw Error('down'); });
  assert.deepEqual(await quota('tok', 1, { env }), { at: 1, error: 'network' });
  await quota('tok', 2, { env });
  assert.equal(fetch.mock.callCount(), 2);
});

test('进程环境或账号 settings.json 配了非官方接口地址：不查官方额度，按主机名精确判断', async (t) => {
  const fetch = setup(t, async () => OK);
  const dir = fs.mkdtempSync(path.join(process.env.VPSC_TEST_TMP || os.tmpdir(), 'quota-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const u of ['https://relay.example.com', 'https://api.anthropic.com.evil.example/', 'https://evil.example/api.anthropic.com', 'not a url']) {
    const r = await quota('tok', 1, { env: { ANTHROPIC_BASE_URL: u } });
    assert.equal(r.error, 'custom_endpoint', u);
  }
  assert.equal(fetch.mock.callCount(), 0);
  assert.ok((await quota('tok', 1, { env: { ANTHROPIC_BASE_URL: 'https://API.anthropic.com/' } })).data, '官方地址照常查');
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8080' } }));
  assert.deepEqual(await quota('tok', 2, { env, configDir: dir }), { at: 2, error: 'custom_endpoint', detail: '127.0.0.1' });
  fs.writeFileSync(path.join(dir, 'settings.json'), '{坏的');
  assert.ok((await quota('tok', 3, { env, configDir: dir })).data, 'settings.json 读不了当没配');
  assert.equal(fetch.mock.callCount(), 2);
});

test('订阅号进程环境：去掉全局 key；没配 key 的中转地址不带；名字不分大小写', () => {
  assert.deepEqual(dropGatewayEnv({ PATH: 'p', ANTHROPIC_BASE_URL: 'x', OPENAI_BASE_URL: 'y' }, false), { PATH: 'p' });
  assert.deepEqual(dropGatewayEnv({ ANTHROPIC_API_KEY: 'k', ANTHROPIC_BASE_URL: 'x' }, false),
    { ANTHROPIC_API_KEY: 'k', ANTHROPIC_BASE_URL: 'x' }, '默认号有意用全局 key + 中转：保留');
  assert.deepEqual(dropGatewayEnv({ ANTHROPIC_API_KEY: 'k', ANTHROPIC_BASE_URL: 'x', OPENAI_API_KEY: 'o', OPENAI_BASE_URL: 'y', CLAUDE_CODE_OAUTH_TOKEN: 't', LANG: 'C' }, true),
    { LANG: 'C' }, '选了登录号：key 和中转都去掉');
  assert.deepEqual(dropGatewayEnv({ anthropic_api_key: 'k', Anthropic_Base_Url: 'x', openai_base_url: 'y' }, true), {});
});

test('指定账号专属 proxy 时强制走 HTTP CONNECT 隧道、不回落直连 fetch', async (t) => {
  const http = require('http');
  const fetch = setup(t, async () => { throw Error('should not call direct fetch when proxy is specified'); });
  let connectTarget = '';
  const srv = http.createServer();
  srv.on('connect', (req, sock) => {
    connectTarget = req.url;
    sock.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
    sock.end();
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const { port } = srv.address();
  const out = await quota('tok-proxy', 100, { env, proxy: `http://127.0.0.1:${port}` });
  assert.equal(connectTarget, 'api.anthropic.com:443');
  assert.equal(out.error, 'network');
  assert.equal(fetch.mock.callCount(), 0);
});

test('node-config 按账号 slotProxies 解析与脱敏', () => {
  const nc = require('../../local/node-config.js');
  const base = nc.defaults();
  base.executors.claude.proxy = 'http://127.0.0.1:7898';
  base.executors.claude.slotProxies = {
    default: 'http://127.0.0.1:7898',
    '2': 'http://127.0.0.1:7901',
    '3': 'http://127.0.0.1:7902',
    '4': 'http://127.0.0.1:7903',
  };
  const v = nc.validate(base, os.tmpdir(), true, true);
  assert.equal(nc.executorProxy(v, 'claude', undefined), 'http://127.0.0.1:7898');
  assert.equal(nc.executorProxy(v, 'claude', 'default'), 'http://127.0.0.1:7898');
  assert.equal(nc.executorProxy(v, 'claude', '2'), 'http://127.0.0.1:7901');
  assert.equal(nc.executorProxy(v, 'claude', '3'), 'http://127.0.0.1:7902');
  assert.equal(nc.executorProxy(v, 'claude', '4'), 'http://127.0.0.1:7903');
  assert.equal(nc.executorProxy(v, 'claude', '99'), 'http://127.0.0.1:7898');
  const pub = nc.publicConfig(v);
  assert.equal(pub.executors.claude.slotProxiesConfigured, 4);
  assert.equal(pub.executors.claude.slotProxies, undefined);
});
