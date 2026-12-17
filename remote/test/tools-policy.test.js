'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { policy, params } = require('../tools-policy.js');
const { filename } = require('../tools-overrides.js');
const { render, writeOrCheck } = require('../tools-refresh/policy-doc.js');
const { vet } = require('../tools-refresh/vet.js');
const { registryEntry } = require('../tools-refresh/discover.js');
const { directory, seed, listing } = require('../tools-directory.js');
const { validateInstallSpec } = require('../tools-catalog.js');
const { installSpec } = require('../tools-refresh/generate.js');
const { testWindow } = require('./fixtures/window.js');
const { agentServer } = require('./fixtures/agent-http.js');
const { connect } = require('./fixtures/http-wire.js');
const remote = path.join(__dirname, '..');

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-policy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('规则编号有定义，硬条件和四级异常有点名断言；标准文档与机器参数同步', () => {
  const ids = new Set(policy.rules.map(r => r.id));
  const files = fs.readdirSync(remote).filter(f => f.endsWith('.js'))
    .concat(fs.readdirSync(path.join(remote, 'tools-refresh')).filter(f => f.endsWith('.js')).map(f => 'tools-refresh/' + f));
  for (const file of files) {
    const code = fs.readFileSync(path.join(remote, file), 'utf8');
    for (const [, id] of code.matchAll(/['"]([HCA]-[A-Z][A-Z0-9-]*)['"]/g)) assert.ok(ids.has(id), file + ' ' + id);
  }
  const tests = ['tools-policy.test.js', 'tools-refresh.test.js', 'tools-quarantine.test.js'].map(f => fs.readFileSync(path.join(__dirname, f), 'utf8')).join('\n');
  for (const r of policy.rules.filter(r => r.group !== 'channel')) assert.ok(tests.includes("'" + r.id + "'"), r.id);
  assert.equal(ids.size, policy.rules.length);
  const keys = policy.rules.flatMap(r => Object.keys(r.params || {}));
  assert.equal(new Set(keys).size, keys.length);
  const seeds = require('../tools-refresh/seeds.json');
  assert.ok(!('thresholds' in seeds) && !('rules' in seeds));
  assert.equal(fs.readFileSync(path.join(remote, '../docs/catalog-policy.md'), 'utf8').replace(/\r\n/g, '\n'), render());
  assert.match(render(), /70%/);
  assert.match(render(), /20%/);
  assert.doesNotMatch(render(), /\{\w+\}/);
});

test('标准文档只读检查兼容 CRLF，发现过期或文件缺失时不覆盖', t => {
  const file = path.join(temp(t), 'catalog-policy.md');
  assert.equal(writeOrCheck(file, true), false);
  assert.equal(fs.existsSync(file), false);
  const crlf = render().replaceAll('\n', '\r\n');
  fs.writeFileSync(file, crlf);
  assert.equal(writeOrCheck(file, true), true);
  assert.equal(fs.readFileSync(file, 'utf8'), crlf);
  fs.writeFileSync(file, '过期');
  assert.equal(writeOrCheck(file, true), false);
  assert.equal(fs.readFileSync(file, 'utf8'), '过期');
});

test('判定携带对应编号，包含安装前校验和注册表来源', () => {
  const now = Date.parse('2026-12-08');
  const base = { ...seed.find(e => e.id === 'filesystem'), license: 'MIT', pinPublished: '2026-10-01', metrics: { lastCommit: '2026-11-01' } };
  for (const [patch, facts, id] of [
    [{}, { archived: true }, 'H-ACTIVE'], [{}, { archived: true }, 'A-QUALITY'],
    [{ license: '' }, {}, 'H-LICENSE'], [{ pinPublished: '2026-12-07' }, {}, 'H-AGE'],
    [{}, { suspicious: true }, 'H-SCAN'], [{}, { missing: true }, 'A-IDENTITY'],
    [{}, { blocked: '不收名单' }, 'H-SAFE'],
    [{}, { malicious: [{ pin: base.pin, advisory: 'MAL-2026-1' }] }, 'A-MAL'],
    [{ metrics: { ...base.metrics, openedIssues6m: params.proIssuesOpened6m, closedIssues6m: 0 } }, {}, 'A-SIGNALS'],
  ]) {
    const result = vet(base, { e: { ...base, ...patch }, facts: { review: [], malicious: [], ...facts } }, now);
    assert.ok(result.entry.rules.includes(id), id);
  }
  const review = [];
  registryEntry({ name: 'unrecognized/demo' }, review);
  assert.deepEqual(review[0].rules, ['H-SOURCE']);
  assert.throws(() => validateInstallSpec({}), e => e.rules.includes('H-PIN'));
  const old = { ...installSpec(base), args: ['-y', '@modelcontextprotocol/server-filesystem@0.8.0'] };
  const curated = [{ ...base, advisories: [{ pin: '0.8.0', advisory: 'MAL-2026-1' }] }];
  assert.throws(() => validateInstallSpec(old, { curated }), e => e.status === 409 && e.rules.includes('A-MAL'));
  assert.equal(validateInstallSpec(installSpec(base), { curated }).pin, base.pin);
});

test('标准读权限、维护者下架和恢复逐个走真实 HTTP 鉴权及窗口签名', async t => {
  const home = temp(t), conf = path.join(home, '.config', 'vpsc');
  const sign = testWindow(conf);
  const f = require('../flow.js')({ HOME: home, CONF_DIR: conf }, { noTimers: true, offlineExecutors: true });
  const { token } = await f.nodes.register({ action: 'add', name: 'reader' });
  const server = agentServer({ conf, home, f });
  const call = (route, credential, body, headers = {}) => new Promise((resolve, reject) => {
    const req = http.request(new URL(route, 'http://test'), { createConnection: () => connect(server),
      method: body ? 'POST' : 'GET', headers: { 'x-vpsc-token': credential, ...headers }
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve([res.statusCode, JSON.parse(Buffer.concat(chunks))]));
    });
    req.on('error', reject);
    req.end(body && JSON.stringify(body));
  });
  const inventory = '/node/tools-inventory';
  for (let i = 0; i < params.reportsPerDay; i++) {
    assert.equal((await call(inventory, token, { v: 1, items: [] }))[0], 200);
  }
  assert.equal((await call(inventory, token, { v: 1, items: [] }))[0], 429);
  const route = '/flow/tools/catalog/policy';
  for (const credential of ['main', 'mcp', token]) assert.deepEqual(await call(route, credential), [200, policy]);
  assert.equal((await call(route, 'invalid'))[0], 401);
  const delist = { action: 'catalog-delist', id: 'filesystem', reason: '维护者核查中' };
  const relist = { action: 'catalog-relist', id: delist.id };
  const probe = { action: 'catalog-probe-node', id: 'reader' };
  for (const action of [delist, relist, probe]) {
    for (const credential of ['main', 'mcp', token]) assert.equal((await call('/flow/tools', credential, action))[0], 403);
    assert.equal((await call('/flow/tools', 'main', action, { 'x-vpsc-caller': 'window', 'x-vpsc-window': '1' }))[0], 403);
  }
  const list = '/flow/tools/catalog?limit=1';
  const overrides = '/flow/tools/catalog/overrides';
  for (const credential of ['mcp', token]) {
    assert.equal((await call(overrides, credential))[0], 403);
    assert.equal((await call('/flow/tools', credential, sign(probe)))[0], 403);
    assert.equal((await call(list, credential))[1].probeNode, undefined);
  }
  const probeStatus = async () => (await call(list, 'main'))[1].probeNode;
  const empty = { name: '', online: false, capable: false };
  assert.deepEqual(await probeStatus(), empty);
  assert.equal((await call('/flow/tools', 'main', sign({ ...probe, id: 'missing' })))[0], 400);
  assert.equal((await call('/flow/tools', 'main', { ...sign(probe), id: '' }))[0], 403);
  assert.equal((await call('/flow/window-action', 'main', sign(probe)))[0], 200);
  assert.deepEqual(await probeStatus(), { ...empty, name: 'reader' });
  assert.equal(JSON.parse(fs.readFileSync(path.join(conf, 'flow/config.json'))).toolsProbeNode, 'reader');
  assert.equal((await call('/flow/tools', 'main', sign({ ...probe, id: '' })))[0], 200);
  assert.deepEqual(await probeStatus(), empty);
  for (const reason of ['\u0000 \n', '字'.repeat(201)]) {
    assert.equal((await call('/flow/tools', 'main', sign({ ...delist, reason })))[0], 400);
    assert.equal(require('../tools-overrides.js').validOverride({ by: 'owner', reason, at: 1 }), false);
  }
  const boundaryReason = '字'.repeat(200);
  assert.equal((await call('/flow/tools', 'main', sign({ ...delist, reason: boundaryReason })))[0], 200);
  assert.equal(require('../tools-overrides.js').validOverride({ by: 'owner', reason: boundaryReason, at: 1 }), true);
  const signed = sign({ ...delist, reason: ' \t' + delist.reason + '\u0000 ' });
  assert.equal((await call('/flow/tools', 'main', { ...signed, reason: '另一原因' }))[0], 403);
  assert.equal((await call('/flow/tools', 'main', signed))[0], 200);
  const detail = async () => (await call('/flow/tools/catalog/item?id=filesystem', token))[1];
  const item = await detail();
  assert.equal(item.status, 'delisted');
  assert.equal(item.override.reason, delist.reason);
  assert.ok(item.rules.includes('A-OWNER'));
  for (const headers of [{}, { 'x-vpsc-window': '1' }]) {
    assert.deepEqual(await call(overrides, 'main', undefined, headers),
      [200, [{ id: item.id, title: item.title, reason: delist.reason, at: item.override.at }]]);
  }
  assert.equal((await call('/flow/tools/catalog/changes', token))[1][0].delisted[0].by, 'owner');
  const dir = path.join(conf, 'flow');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, filename))).filesystem.by, 'owner');
  assert.equal((await call('/flow/window-action', 'main', sign(relist)))[0], 200);
  assert.equal((await detail()).status, 'listed');
  assert.deepEqual(await call(overrides, 'main'), [200, []]);
  assert.equal((await call('/flow/tools/catalog/changes', token))[1][0].restored[0].by, 'owner');
});

test('回环随目录缓存上游标准，重启仍可读；独立回环使用内置标准', async t => {
  const dir = temp(t);
  const snapshot = { items: [seed.find(e => e.id === 'filesystem')], updatedAt: 'peer' };
  let upstreamPolicy = { ...policy, version: policy.version + 1 };
  const options = { dir, localControl: true, upstream: 'https://example.invalid', fetchFn: async url => {
    if (url.pathname.endsWith('/policy')) return Response.json(upstreamPolicy);
    if (url.pathname.endsWith('/changes')) return Response.json([]);
    return Response.json(listing(snapshot, Object.fromEntries(url.searchParams)));
  } };
  const store = directory(options);
  await store.ready();
  assert.deepEqual(store.policy(), upstreamPolicy);
  assert.deepEqual(directory(options).policy(), upstreamPolicy);
  assert.deepEqual(directory({ dir, localControl: true }).policy(), policy);
  const { validPolicy } = require('../tools-policy.js');
  const rule = policy.rules[0];
  for (const patch of [{ id: 'X'.repeat(81) }, { title: '字'.repeat(121) }, { text: '字'.repeat(2001) },
    { group: 'other' }, { level: false }, { text: 12 }, { params: { limit: '10' } }]) {
    assert.equal(validPolicy({ version: 1, rules: [{ ...rule, ...patch }] }), false);
  }
  assert.equal(validPolicy({ version: '1', rules: [rule] }), false);
  assert.equal(validPolicy({ version: 1, rules: Array.from({ length: 129 }, (_, i) => ({ ...rule, id: 'R-' + i })) }), false);
  upstreamPolicy = { version: 2, rules: [{}] };
  const logs = t.mock.method(console, 'error', () => {});
  const invalid = directory({ ...options, dir: temp(t) });
  await invalid.ready();
  assert.deepEqual(invalid.policy(), policy);
  assert.ok(logs.mock.calls.some(({ arguments: a }) => a[0].includes('收录标准')));
  const cached = JSON.parse(fs.readFileSync(path.join(dir, 'tools-catalog-live.json')));
  cached.policy = upstreamPolicy;
  fs.writeFileSync(path.join(dir, 'tools-catalog-live.json'), JSON.stringify(cached));
  assert.deepEqual(directory(options).policy(), policy);
  const loop = require('../flow.js')({ HOME: dir, CONF_DIR: dir, localControl: true },
    { noTimers: true, toolsCatalogUpstream: options.upstream, toolsFetch: () => { throw Error('应从本机读取'); } });
  assert.deepEqual(await loop.handle('/flow/tools/catalog/overrides', 'GET', new URLSearchParams(), () => ({}), 'client'), [200, []]);
});

test('回环目录回包说清跟不跟上游走：接了带上次同步时间，独立回环说没接', async t => {
  const dir = temp(t), upstream = 'https://example.invalid', pulledAt = Date.now() - 60000;
  const { writeJson } = require('../jsonfile.js');
  fs.mkdirSync(path.join(dir, 'flow')); // 控制面的目录缓存在 CONF_DIR/flow 下
  writeJson(path.join(dir, 'flow', 'tools-catalog-live.json'), { items: [seed.find(e => e.id === 'filesystem')], updatedAt: 'peer', pulledAt, upstream });
  const offline = () => { throw Error('应从本机读取'); };
  const get = f => f.handle('/flow/tools/catalog', 'GET', new URLSearchParams('limit=1'), () => ({}), 'client').then(r => r[1]);
  const loop = require('../flow.js')({ HOME: dir, CONF_DIR: dir, localControl: true }, { noTimers: true, toolsCatalogUpstream: upstream, toolsFetch: offline });
  const got = await get(loop);
  assert.deepEqual([got.upstream, got.pulledAt, got.refresh], [true, pulledAt, undefined]);
  const alone = temp(t);
  const solo = await get(require('../flow.js')({ HOME: alone, CONF_DIR: alone, localControl: true }, { noTimers: true, toolsFetch: offline }));
  assert.deepEqual([solo.upstream, 'pulledAt' in solo, solo.refresh], [false, false, undefined]);
  // VPS 控制面不回这两个字段（界面靠 upstream 是不是布尔值区分）
  const vps = temp(t);
  const main = await get(require('../flow.js')({ HOME: vps, CONF_DIR: vps }, { noTimers: true, toolsFetch: offline }));
  assert.deepEqual(['upstream' in main, 'pulledAt' in main], [false, false]);
});

test('规则版本更新写入当轮变更记录，重启后不重复', async t => {
  const dir = temp(t), row = seed.find(e => e.id === 'filesystem');
  const { writeJson } = require('../jsonfile.js');
  const { refresher } = require('../tools-refresh/run.js');
  writeJson(path.join(dir, 'tools-catalog-live.json'), { items: [row], updatedAt: 'old' });
  writeJson(path.join(dir, 'tools-refresh-state.json'), { policyVersion: '上个版本' });
  const store = directory({ dir });
  for (const [i, date] of ['2026-12-07', '2026-12-08'].entries()) {
    const runner = refresher({ dir, confDir: dir, store, now: () => Date.parse(date + 'T19:00:00Z'),
      discoverFn: async () => [], collectFn: async (_io, e) => ({ e, facts: { review: [], malicious: [] } }) });
    await runner.tick();
    assert.deepEqual(store.changes()[0].policy, i ? undefined : { from: '上个版本', to: policy.version });
  }
});
