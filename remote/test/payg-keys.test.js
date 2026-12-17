'use strict';
// N3 C 单 · O2：AI 账号页「按量 API / 自带 Key」——表单校验、Key 不进返回值 / 报错 / 日志、连通测试（假服务器，不真调服务商）、
// 写出来的配置本机转发认得（parseConfig）且不动用户手写的上游。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { paygKeys, validate, verdict } = require('../../local/payg-keys.js');
const { probe } = require('../gateway.js');
const core = require('../gateway-core.js');

const KEY = 'sk-test-0123456789abcdefWXYZ';
function tmp() { return fs.mkdtempSync(path.join(process.env.VPSC_TEST_TMP || os.tmpdir(), 'payg-keys-')); }
function fakePlatform() {
  const writes = [];
  return { writes, nodeGatewayDir: d => path.join(d, 'gateway'), privateDir: d => fs.mkdirSync(d, { recursive: true }),
    privateWrite: (f, data) => { writes.push(f); fs.writeFileSync(f, data); }, readGatewaySecret: f => fs.readFileSync(f, 'utf8') };
}
const plain = f => fs.readFileSync(f, 'utf8');
function make(dir, statusOrProbe = 200) {
  const platform = fakePlatform();
  const p = typeof statusOrProbe === 'function' ? statusOrProbe : async () => ({ status: statusOrProbe });
  return { platform, keys: paygKeys(dir, { platform, probe: p, privateText: plain }) };
}
// 把 console 和 stderr 全收起来，断言 Key 一个字都没漏
async function quiet(fn) {
  const out = [], orig = { log: console.log, error: console.error, warn: console.warn, write: process.stderr.write };
  console.log = console.error = console.warn = (...a) => out.push(a.join(' '));
  process.stderr.write = (s, ...r) => { out.push(String(s)); return true; };
  try { return { value: await fn(), out: out.join('\n') }; }
  catch (e) { return { error: e, out: out.join('\n') }; }
  finally { Object.assign(console, { log: orig.log, error: orig.error, warn: orig.warn }); process.stderr.write = orig.write; }
}

test('表单校验：服务商、Key 格式、自定义地址和模型', () => {
  assert.throws(() => validate({ provider: 'openai', key: KEY }), /不认识的服务商/);
  assert.throws(() => validate({ provider: 'deepseek', key: '' }), /请填 API Key/);
  assert.throws(() => validate({ provider: 'deepseek', key: 'short' }), /Key 格式不对/);
  assert.throws(() => validate({ provider: 'deepseek', key: 'sk-abc def 0123456789' }), /Key 格式不对/);
  assert.throws(() => validate({ provider: 'deepseek', key: 'sk-"0123456789abcdef"' }), /Key 格式不对/);
  assert.throws(() => validate({ provider: 'deepseek', key: 'sk-中文0123456789abcdef' }), /Key 格式不对/);
  const d = validate({ provider: 'deepseek', key: '  ' + KEY + '\n' });
  assert.equal(d.key, KEY);
  assert.equal(d.entry.baseURL, 'https://api.deepseek.com');
  assert.deepEqual(d.entry.models, ['deepseek-flash', 'deepseek-v4-pro']);
  assert.equal(validate({ provider: 'zhipu', key: KEY }).entry.baseURL, 'https://open.bigmodel.cn/api/paas/v4');
  assert.throws(() => validate({ provider: 'custom', key: KEY, baseURL: 'http://example.com/v1', model: 'm' }), /https/);
  assert.throws(() => validate({ provider: 'custom', key: KEY, baseURL: 'https://u:p@example.com/v1', model: 'm' }), /账号、密码/);
  assert.throws(() => validate({ provider: 'custom', key: KEY, baseURL: 'not a url', model: 'm' }), /接口地址不对/);
  assert.throws(() => validate({ provider: 'custom', key: KEY, baseURL: 'https://example.com/v1', model: 'a b' }), /模型名不对/);
  assert.throws(() => validate({ provider: 'custom', key: KEY, baseURL: 'https://example.com/v1', model: '' }), /模型名不对/);
  const c = validate({ provider: 'custom', key: KEY, baseURL: 'https://example.com/v1/', model: 'gpt-4o-mini', name: '<b>我的</b>服务' });
  assert.equal(c.entry.baseURL, 'https://example.com/v1');
  assert.deepEqual(c.entry.models, ['gpt-4o-mini']);
  assert.ok(!/[<>]/.test(c.entry.label));
  // 本机自建服务可以用 http://127.0.0.1
  assert.equal(validate({ provider: 'custom', key: KEY, baseURL: 'http://127.0.0.1:8080/v1', model: 'x' }).entry.baseURL, 'http://127.0.0.1:8080/v1');
  for (const [b] of [[{ provider: 'deepseek', key: KEY + ' x' }]]) {
    try { validate(b); } catch (e) { assert.ok(!e.message.includes(KEY), '校验报错不带 Key'); }
  }
});

test('测试结果翻译：401 / 402 / 404 / 502', () => {
  assert.equal(verdict(200).code, 'ok');
  assert.equal(verdict(401).code, 'auth');
  assert.equal(verdict(403).code, 'auth');
  assert.equal(verdict(402).code, 'balance');
  assert.equal(verdict(404).ok, true);
  assert.equal(verdict(502).code, 'unreachable');
  assert.equal(verdict(500).code, 'http');
});

test('存 Key：私有文件、配置转发认得、页面只拿尾号，Key 不进返回值和日志', async () => {
  const dir = tmp(), { platform, keys } = make(dir, 200);
  const r = await quiet(() => keys.action({ action: 'payg-key-save', provider: 'deepseek', key: KEY }));
  assert.ifError(r.error);
  assert.ok(!r.out.includes(KEY) && !r.out.includes(KEY.slice(3, -4)), '日志里没有 Key');
  assert.ok(!JSON.stringify(r.value).includes(KEY.slice(0, -4)), '返回值里没有 Key');
  const v = r.value.providers.find(p => p.id === 'deepseek');
  assert.equal(v.hasKey, true); assert.equal(v.tail, 'WXYZ');
  assert.equal(r.value.test.code, 'ok');
  const gdir = path.join(dir, 'gateway'), raw = JSON.parse(plain(path.join(gdir, 'gateway.json')));
  assert.ok(!JSON.stringify(raw).includes(KEY), '配置里只有 keyFile');
  assert.equal(plain(path.join(gdir, raw.providers[0].keyFile)), KEY);
  assert.ok(platform.writes.includes(path.join(gdir, 'key-deepseek.key')), 'Key 走 privateWrite');
  const cfg = core.parseConfig(raw);
  assert.equal(Object.keys(cfg.disabled).length, 0);
  assert.deepEqual(cfg.groups.light, ['deepseek/deepseek-flash']);
  assert.deepEqual(cfg.groups.heavy, ['deepseek/deepseek-v4-pro']);
  assert.ok(r.value.models.includes('vpsc/deepseek/deepseek-flash'));
  assert.ok(r.value.models.includes('vpsc/deepseek/deepseek-v4-pro'));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Key 不对（401）不保存，报错里没有 Key；连不上照存并说明', async () => {
  const dir = tmp();
  const bad = make(dir, 401);
  const r = await quiet(() => bad.keys.action({ action: 'payg-key-save', provider: 'kimi', key: KEY }));
  assert.match(r.error.message, /没有保存/);
  assert.ok(!r.error.message.includes(KEY) && !r.out.includes(KEY));
  assert.ok(!fs.existsSync(path.join(dir, 'gateway', 'gateway.json')));
  const off = make(dir, 502);
  const s = await off.keys.action({ action: 'payg-key-save', provider: 'kimi', key: KEY });
  assert.equal(s.test.code, 'unreachable');
  assert.equal(s.providers.find(p => p.id === 'kimi').hasKey, true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('不动用户手写的上游；删掉自己的一家只清自己的引用，全删完配置也删掉', async () => {
  const dir = tmp(), gdir = path.join(dir, 'gateway');
  fs.mkdirSync(gdir, { recursive: true });
  const mine = { providers: [{ id: 'glm', kind: 'openai', baseURL: 'https://open.bigmodel.cn/api/coding/paas/v4', keyFile: 'glm.key', models: ['glm-5.4'] }],
    groups: { light: ['glm/glm-5.4'], mid: ['glm/glm-5.4'], heavy: ['glm/glm-5.4'] }, rateWaitMax: 20 };
  fs.writeFileSync(path.join(gdir, 'gateway.json'), JSON.stringify(mine));
  const { keys } = make(dir, 200);
  await keys.action({ action: 'payg-key-save', provider: 'zhipu', key: KEY });
  let raw = JSON.parse(plain(path.join(gdir, 'gateway.json')));
  assert.equal(raw.rateWaitMax, 20);
  assert.deepEqual(raw.groups.light, ['glm/glm-5.4', 'zhipu/glm-5.3-flash']);
  assert.ok(raw.providers.find(p => p.id === 'glm' && !p.loopKey));
  // 手写里已有同名的：拒绝，不覆盖
  fs.writeFileSync(path.join(gdir, 'gateway.json'), JSON.stringify({ ...raw, providers: [...raw.providers, { id: 'kimi', kind: 'openai', baseURL: 'https://api.moonshot.cn/v1', keyFile: 'k.key', models: ['x'] }] }));
  await assert.rejects(keys.action({ action: 'payg-key-save', provider: 'kimi', key: KEY }), /手写/);
  await keys.action({ action: 'payg-key-remove', provider: 'zhipu' });
  raw = JSON.parse(plain(path.join(gdir, 'gateway.json')));
  assert.deepEqual(raw.groups.light, ['glm/glm-5.4']);
  assert.ok(!fs.existsSync(path.join(gdir, 'key-zhipu.key')));
  // 只有自己管的：删完整个配置去掉，转发回到「没配置」
  const dir2 = tmp(), k2 = make(dir2, 200).keys;
  await k2.action({ action: 'payg-key-save', provider: 'deepseek', key: KEY });
  await k2.action({ action: 'payg-key-remove', provider: 'deepseek' });
  assert.ok(!fs.existsSync(path.join(dir2, 'gateway', 'gateway.json')));
  assert.equal(k2.view().providers.find(p => p.id === 'deepseek').hasKey, false);
  for (const d of [dir, dir2]) fs.rmSync(d, { recursive: true, force: true });
});

test('连通测试走转发同一个探测：假服务器收到 Bearer，结果按状态码翻译，Key 不回传', async () => {
  const seen = [];
  let code = 200;
  const srv = http.createServer((req, res) => { seen.push({ url: req.url, auth: req.headers.authorization }); res.writeHead(code); res.end('{"data":[]}'); });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + srv.address().port + '/v1';
  const dir = tmp(), keys = paygKeys(dir, { platform: fakePlatform(), probe, privateText: plain });
  try {
    const s = await keys.action({ action: 'payg-key-save', provider: 'custom', key: KEY, baseURL: base, model: 'my-model', name: '自建' });
    assert.equal(s.test.code, 'ok');
    assert.deepEqual(seen[0], { url: '/v1/models', auth: 'Bearer ' + KEY });
    assert.ok(s.models.includes('vpsc/custom/my-model'));
    assert.equal(s.providers.find(p => p.id === 'custom').name, '自建');
    code = 402;
    const t = await keys.action({ action: 'payg-key-test', provider: 'custom' });
    assert.equal(t.test.code, 'balance');
    assert.ok(!JSON.stringify(t).includes(KEY.slice(0, -4)));
    code = 403;
    const u = await keys.action({ action: 'payg-key-test', provider: 'custom' });
    assert.equal(u.test.code, 'auth');
  } finally { srv.close(); fs.rmSync(dir, { recursive: true, force: true }); }
  await assert.rejects(paygKeys(tmp(), { platform: fakePlatform(), probe, privateText: plain }).action({ action: 'payg-key-test', provider: 'deepseek' }), /还没填 Key/);
});
