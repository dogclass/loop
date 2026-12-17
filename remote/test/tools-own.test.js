'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { params } = require('../tools-policy.js');
const { ownStore, nodeOwnStore, recheckLocal, ownId } = require('../tools-own.js');
const { nominationManager } = require('../tools-nominate.js');
const { seed, directory, listing, validateSnapshot } = require('../tools-directory.js');
const { createCatalog } = require('../tools-catalog.js');
const { catalogPeer, machines } = require('../tools-control.js');
const { scoreAll } = require('../tools-score.js');
const { refresher } = require('../tools-refresh/run.js');
const { installSpec, validateEntry } = require('../tools-refresh/generate.js');
const { taxonomy } = require('../tools-taxonomy.js');
const overrides = require('../tools-overrides.js');
const tools = require('../tools.js');
const quarantine = require('../tools-quarantine.js');
const { writeJson } = require('../jsonfile.js');
const { testWindow } = require('./fixtures/window.js');
const { agentServer } = require('./fixtures/agent-http.js');
const { connect } = require('./fixtures/http-wire.js');

const NOW = Date.parse('2026-12-09T04:00:00Z');
const SHA_A = 'a'.repeat(40);

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tools-own-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeOwnMcp(suffix, extra = {}) {
  const pkgName = 'own-pkg-' + suffix;
  const entry = {
    id: 'own:' + suffix,
    name: pkgName,
    title: 'Own ' + suffix,
    description: 'Own tool ' + suffix,
    kind: 'mcp',
    cat: 'dev',
    cats: ['dev'],
    channel: 'nominated',
    trust: 'community',
    status: 'listed',
    flags: [],
    setup: { needsKey: false, needsLogin: false, needsApp: false },
    transport: 'stdio',
    command: 'npx',
    args: ['-y', pkgName + '@1.0.0'],
    pin: '1.0.0',
    pinPublished: '2026-11-01T00:00:00Z',
    repo: 'acme/own-' + suffix,
    license: 'MIT',
    metrics: { stars: 20, lastCommit: '2026-11-15T00:00:00Z' },
    scores: { default: 50, hot: 50, rating: 50, imputed: false },
    checks: [{ rule: 'H-SOURCE', ok: true, detail: 'ok' }],
    source: { url: 'https://github.com/acme/own-' + suffix },
    addedAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
    ...extra,
  };
  return entry;
}

function httpCall(server) {
  return (route, credential, body, headers = {}, method) => new Promise((resolve, reject) => {
    const m = method || (body !== undefined ? 'POST' : 'GET');
    const req = http.request(new URL(route, 'http://test'), {
      createConnection: () => connect(server),
      method: m,
      headers: {
        ...(credential !== null && { 'x-vpsc-token': credential }),
        ...(body !== undefined && { 'content-type': 'application/json' }),
        ...headers,
      },
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json;
        try { json = JSON.parse(text); } catch { json = text; }
        resolve([res.statusCode, json]);
      });
    });
    req.on('error', reject);
    req.end(body !== undefined ? JSON.stringify(body) : undefined);
  });
}

test('个人条目不出现在节点下发里；团队条目下发标 scope:team 且下游只读；scope 筛选与计数', async t => {
  const vpsHome = temp(t), vpsConf = path.join(vpsHome, '.config', 'vpsc');
  const vpsSign = testWindow(vpsConf);
  const vps = require('../flow.js')({ HOME: vpsHome, CONF_DIR: vpsConf }, { noTimers: true, offlineExecutors: true });
  const { token: nodeToken } = await vps.nodes.register({ action: 'add', name: 'team-node' });

  // VPS 加一条自家（团队）条目
  const teamEntry = makeOwnMcp('team-tool');
  vps._t.toolsCatalog.store.own.upsert(teamEntry, { publicItems: vps._t.toolsCatalog.store.current().items });

  const server = agentServer({ conf: vpsConf, home: vpsHome, f: vps });
  const callVps = httpCall(server);

  // 节点令牌拉目录（带 caps=nominated）：包含公共条目和 scope:'team' 的团队条目，绝不含其他节点的个人条目
  const { token: otherNodeToken } = await vps.nodes.register({ action: 'add', name: 'other-node' });
  const nodeAPersonal = makeOwnMcp('node-a-personal');
  vps._t.nodeOwn.upsert('team-node', nodeAPersonal, { publicItems: vps._t.toolsCatalog.store.current().items });

  const [stSync, syncPage] = await callVps('/flow/tools/catalog?sync=1&caps=nominated&limit=200&offset=0', nodeToken);
  assert.equal(stSync, 200);
  const allSync = [...syncPage.items];
  for (let off = allSync.length; off < syncPage.total; off += 200) {
    const [, next] = await callVps('/flow/tools/catalog?sync=1&caps=nominated&limit=200&offset=' + off, nodeToken);
    allSync.push(...next.items);
  }
  const syncedTeam = allSync.find(e => e.id === teamEntry.id);
  assert.ok(syncedTeam, '团队条目随节点目录一起下发');
  assert.equal(syncedTeam.scope, 'team');

  // 真实 HTTP 节点令牌断言：个人条目（含其他节点的个人条目）绝不出现在节点下发里
  const [stOtherSync, otherSyncPage] = await callVps('/flow/tools/catalog?sync=1&caps=nominated&limit=200&offset=0', otherNodeToken);
  assert.equal(stOtherSync, 200);
  const otherAll = [...otherSyncPage.items];
  for (let off = otherAll.length; off < otherSyncPage.total; off += 200) {
    const [, next] = await callVps('/flow/tools/catalog?sync=1&caps=nominated&limit=200&offset=' + off, otherNodeToken);
    otherAll.push(...next.items);
  }
  assert.ok(!otherAll.some(e => e.id === nodeAPersonal.id || e.scope === 'own'), '真实 HTTP 节点下发绝不含个人条目');
  const [stOtherItem] = await callVps('/flow/tools/catalog/item?caps=nominated&id=' + encodeURIComponent(nodeAPersonal.id), otherNodeToken);
  assert.equal(stOtherItem, 404, '节点令牌通过单条接口也读不到别人的个人条目');
  const [stOtherZero, otherZero] = await callVps('/flow/tools/catalog?sync=1&caps=nominated&limit=0', otherNodeToken);
  assert.equal(stOtherZero, 200);
  assert.ok(!(otherZero.ownStatuses || []).some(e => e.id === nodeAPersonal.id), '节点 ownStatuses 不含其他节点的个人条目');

  // 配对回环拉取上游目录，再加一条本地个人条目
  const loopHome = temp(t), loopConf = path.join(loopHome, '.config', 'vpsc');
  const loopSign = testWindow(loopConf);
  const gwDir = path.join(loopConf, 'gateway');
  fs.mkdirSync(gwDir, { recursive: true });
  writeJson(path.join(gwDir, 'gateway.json'), { planControlPort: 17691 });
  const secretFile = path.join(gwDir, 'plan-node.json');
  if (process.platform === 'win32') require('../platform/index.js').privateWrite(secretFile, JSON.stringify({ v: 1, token: nodeToken }));
  else writeJson(secretFile, { v: 1, token: nodeToken });

  const bridgeFetch = async (url, opts = {}) => {
    const u = typeof url === 'string' ? new URL(url) : url;
    const [status, body] = await callVps(u.pathname + u.search, opts.headers?.['x-vpsc-token'] || '', opts.body ? JSON.parse(opts.body) : undefined, {}, opts.method || 'GET');
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  };
  const loop = require('../flow.js')({ HOME: loopHome, CONF_DIR: loopConf, localControl: true }, {
    noTimers: true, offlineExecutors: true, toolsFetch: bridgeFetch,
  });
  await loop._t.toolsCatalog.store.ready();
  const personalEntry = makeOwnMcp('personal-tool');
  loop._t.toolsCatalog.store.own.upsert(personalEntry, { publicItems: loop._t.toolsCatalog.store.current().items });

  // 个人条目绝不出现在节点同步（sync=1 / forNode 及真实 HTTP）里
  const syncLoop = listing(loop._t.toolsCatalog.store.mergedSnapshot({ forNode: true }), { sync: '1', caps: 'nominated', limit: 200 });
  assert.ok(!syncLoop.items.some(e => e.id === personalEntry.id), '个人条目绝不出现在节点下发');
  assert.ok(!loop._t.toolsCatalog.store.allItems({ forNode: true }).some(e => e.scope === 'own'));
  const loopServer = agentServer({ conf: loopConf, home: loopHome, f: loop });
  const callLoop = httpCall(loopServer);
  const [stLoopSync, loopSyncPage] = await callLoop('/flow/tools/catalog?sync=1&caps=nominated&limit=200&offset=0', 'main');
  assert.equal(stLoopSync, 200);
  assert.ok(!loopSyncPage.items.some(e => e.id === personalEntry.id || e.scope === 'own'), '真实 HTTP sync=1 也不下发个人条目');

  // scope=all|public|team|own 筛选和分开计数
  const [, rAll] = await loop.handle('/flow/tools/catalog', 'GET', new URLSearchParams({ scope: 'all', limit: '5' }), () => ({}), 'console');
  const [, rPub] = await loop.handle('/flow/tools/catalog', 'GET', new URLSearchParams({ scope: 'public', limit: '5' }), () => ({}), 'console');
  const [, rTeam] = await loop.handle('/flow/tools/catalog', 'GET', new URLSearchParams({ scope: 'team' }), () => ({}), 'console');
  const [, rOwn] = await loop.handle('/flow/tools/catalog', 'GET', new URLSearchParams({ scope: 'own' }), () => ({}), 'console');
  assert.equal(rTeam.total, 1);
  assert.equal(rTeam.items[0].id, teamEntry.id);
  assert.equal(rTeam.items[0].scope, 'team');
  assert.equal(rOwn.total, 1);
  assert.equal(rOwn.items[0].id, personalEntry.id);
  assert.equal(rOwn.items[0].scope, 'own');
  assert.equal(rAll.scopeCounts.team, 1);
  assert.equal(rAll.scopeCounts.own, 1);
  assert.equal(rAll.scopeCounts.public, rPub.total);
  assert.equal(rAll.scopeCounts.all, rPub.total + 2);

  // 不带 scope 参数时回包形状不含 scopeCounts（保持 ⑥b 兼容）
  const [, rLegacy] = await loop.handle('/flow/tools/catalog', 'GET', new URLSearchParams({ kind: 'mcp', limit: '3' }), () => ({}), 'console');
  assert.equal('scopeCounts' in rLegacy, false);
  assert.equal(rLegacy.upstream, true);

  // 下游对团队条目只读：own-remove 团队条目回 403，own-remove 个人条目回 200
  const [stDelTeam] = await loop.handle('/flow/tools', 'POST', new URLSearchParams(), () => loopSign({ action: 'own-remove', id: teamEntry.id }), 'console');
  assert.equal(stDelTeam, 403);
  const [stDelOwn] = await loop.handle('/flow/tools', 'POST', new URLSearchParams(), () => loopSign({ action: 'own-remove', id: personalEntry.id }), 'console');
  assert.equal(stDelOwn, 200);
  const [, rOwnAfter] = await loop.handle('/flow/tools/catalog', 'GET', new URLSearchParams({ scope: 'own' }), () => ({}), 'console');
  assert.equal(rOwnAfter.total, 0);

  // 维护者在 VPS 上可以移除团队条目
  assert.equal((await callVps('/flow/tools', 'main', vpsSign({ action: 'own-remove', id: teamEntry.id })))[0], 200);
});

test('与公共目录重复以公共为准、200 条上限、50 条节点代查上限与注销即清', async t => {
  const dir = temp(t);
  const pubFs = seed.find(e => e.id === 'filesystem');
  const cat = createCatalog({ dir, localControl: true });

  // 同一包已在公共目录：写入自家目录被跳过；即使手写进文件，列表与安装仍以公共为准
  const dup = makeOwnMcp('dup-fs', { command: pubFs.command, args: pubFs.args, pin: pubFs.pin, repo: pubFs.repo });
  assert.equal(cat.store.own.upsert(dup, { publicItems: seed }).skipped, 'public');
  writeJson(path.join(dir, 'tools-catalog-own.json'), { updatedAt: '2026-12-09T00:00:00Z', items: [dup] });
  const listedOwn = await cat.getCatalog({ scope: 'own' });
  assert.equal(listedOwn.total, 0, '公共目录已有同包时，自家那条不显示');

  // 200 条上限
  const dir2 = temp(t);
  const own2 = ownStore({ dir: dir2 });
  for (let i = 0; i < params.ownMaxItems; i++) {
    own2.upsert(makeOwnMcp('cap-' + i), { publicItems: [] });
  }
  assert.equal(own2.read().items.length, params.ownMaxItems);
  assert.throws(() => own2.upsert(makeOwnMcp('cap-overflow'), { publicItems: [] }), e => e.status === 409);

  // 上游每节点代查上限 50 条，节点注销即清
  const home = temp(t), conf = path.join(home, '.config', 'vpsc');
  const f = require('../flow.js')({ HOME: home, CONF_DIR: conf }, { noTimers: true, offlineExecutors: true });
  await f.nodes.register({ action: 'add', name: 'node-cap' });
  for (let i = 0; i < params.upstreamNodeOwnMax; i++) {
    assert.equal(f._t.nodeOwn.upsert('node-cap', makeOwnMcp('w-' + i)).ok, true);
  }
  assert.equal(f._t.nodeOwn.upsert('node-cap', makeOwnMcp('w-overflow')).full, true);
  assert.equal(f._t.nodeOwn.list('node-cap').length, params.upstreamNodeOwnMax);

  // 注销节点后立即清掉代查清单
  await f.nodes.register({ action: 'remove', name: 'node-cap' });
  assert.deepEqual(f._t.nodeOwn.list('node-cap'), []);
});

test('nominated 渠道快照校验、社区池打分、ackCommunity、非 listed 拒装与 unprobed 不可进公共待审', async t => {
  const dir = temp(t);
  const nomItem = makeOwnMcp('community-nom', { channel: 'nominated' });
  // 快照校验认 nominated
  const snap = validateSnapshot({ updatedAt: '2026-12-09T00:00:00Z', items: [nomItem] });
  assert.equal(snap.items[0].trust, 'community');
  // 打分社区池认 nominated
  const scores = scoreAll([seed.find(e => e.channel === 'official' && e.kind === 'mcp'), nomItem], { today: '2026-12-09T00:00:00Z' });
  assert.ok(Number.isFinite(scores[nomItem.id].default));

  // 安装校验：nominated 归社区必须 ackCommunity，非 listed 拒装
  const cat = createCatalog({ dir, localControl: true });
  cat.store.own.upsert(nomItem, { publicItems: seed });
  const spec = installSpec(nomItem);
  assert.throws(() => cat.validateInstallSpec({ ...spec, trust: 'official' }), e => e.status === 403 && /ackCommunity/.test(e.message));
  const ok = cat.validateInstallSpec(spec, { ackCommunity: true });
  assert.equal(ok.trust, 'community');
  assert.equal(ok.catalogId, nomItem.id);

  for (const badStatus of ['notRecommended', 'delisted']) {
    cat.store.own.upsert({ ...nomItem, status: badStatus, reason: '已停用 ' + badStatus }, { publicItems: seed });
    assert.throws(() => cat.validateInstallSpec(spec, { ackCommunity: true }), e => e.status === 409);
  }

  // unprobed 条目绝进不了公共待审，也不能被同意进公共目录
  const dirVps = temp(t);
  const storeVps = directory({ dir: dirVps });
  const unprobedEntry = makeOwnMcp('unprobed-x', { flags: ['unprobed'] });
  writeJson(path.join(dirVps, 'tools-nominations.json'), {
    nominations: [{
      id: 'nom-unprobed',
      url: 'https://github.com/acme/unprobed-x',
      packageKey: 'acme/unprobed-x',
      repo: 'acme/unprobed-x',
      status: 'waiting',
      at: NOW,
      checkedAt: NOW,
      toPublic: true,
      submitters: ['owner'],
      notes: {},
      entry: unprobedEntry,
      entryId: unprobedEntry.id,
    }],
    budget: { date: '2026-12-09', used: 0 },
    nodeDaily: { date: '2026-12-09', counts: {} },
    reviewNotifyDate: '',
  });
  const mgr = nominationManager({ dir: dirVps, confDir: dirVps, localControl: false, now: () => NOW, own: storeVps.own, publishPublic: (e, o) => storeVps.publishNomination(e, o) });
  assert.deepEqual(mgr.listBox('review'), []);
  assert.equal(mgr.counts().review, 0);
  await assert.rejects(mgr.approve('nom-unprobed'), e => e.status === 409);
});

test('三种复查位置（VPS 每日、上游代查失败保留状态、回环自查 40/小时限速）与自动停用（Linux/Windows/旧节点）', async t => {
  // 1. VPS 每日刷新复查自家条目 + 上游代查节点条目（查失败保留状态，查出恶意自动停用）
  const vpsDir = temp(t);
  const vpsStore = directory({ dir: vpsDir, now: () => NOW });
  const ownMal = makeOwnMcp('vps-mal');
  vpsStore.own.upsert(ownMal, { publicItems: seed });

  const nodeOwn = nodeOwnStore({ dir: vpsDir, now: () => NOW });
  const watchedKeep = makeOwnMcp('watched-keep', { status: 'notRecommended', reason: '旧异常', advisories: [{ pin: '0.9.0', advisory: 'MAL-2026-5555' }] });
  const watchedBad = makeOwnMcp('watched-bad');
  nodeOwn.upsert('loop-a', watchedKeep);
  nodeOwn.upsert('loop-a', watchedBad);

  const disabledIds = [];
  const pubSample = seed.find(e => e.id === 'filesystem');
  writeJson(path.join(vpsDir, 'tools-catalog-live.json'), { updatedAt: '2026-12-08T00:00:00Z', items: [pubSample] });
  const notices = [];
  const runner = refresher({
    dir: vpsDir, confDir: vpsDir, store: vpsStore,
    now: () => Date.parse('2026-12-09T19:00:00Z'), // 北京时间凌晨 3 点
    discoverFn: async () => [],
    own: vpsStore.own,
    nodeOwn,
    registeredNodes: () => ['loop-a'],
    pendingNominations: () => 2,
    notify: async msg => notices.push(msg),
    disable: async list => { disabledIds.push(...list.map(e => e.id)); return list.length; },
    collectFn: async (_io, e) => {
      if (e.id === watchedKeep.id) throw Error('外部公告查询失败');
      if (e.id === ownMal.id || e.id === watchedBad.id) {
        return { e, facts: { review: [], malicious: [{ pin: e.pin, advisory: 'MAL-2026-7777' }] } };
      }
      return { e, facts: { review: [], malicious: [] } };
    },
  });
  await runner.tick();
  // VPS 自家条目命中恶意 -> delisted 并走同一条 disable 路径
  const vpsOwnAfter = vpsStore.own.read().items.find(e => e.id === ownMal.id);
  assert.equal(vpsOwnAfter.status, 'delisted');
  assert.ok(disabledIds.includes(ownMal.id));
  assert.match(notices[0], /待审提名 2/);

  // 上游代查：查询失败的条目保留原状态与原公告，不因查不到就清掉；查出恶意的更新为 delisted
  const watchedAfter = nodeOwn.list('loop-a');
  const kept = watchedAfter.find(e => e.id === watchedKeep.id);
  assert.equal(kept.status, 'notRecommended');
  assert.deepEqual(kept.advisories, [{ pin: '0.9.0', advisory: 'MAL-2026-5555' }]);
  const badAfter = watchedAfter.find(e => e.id === watchedBad.id);
  assert.equal(badAfter.status, 'delisted');
  assert.equal(badAfter.malicious[0].advisory, 'MAL-2026-7777');

  // 配对回环从上游拉目录（sync=1 带回 ownStatuses）-> 同步状态到本地个人目录
  const pairedDir = temp(t);
  const pairedStore = directory({
    dir: pairedDir, localControl: true, upstream: 'https://upstream.invalid',
    fetchFn: async url => {
      if (url.pathname.endsWith('/changes')) return Response.json([]);
      if (url.pathname.endsWith('/policy')) return Response.json(require('../tools-policy.js').policy);
      const q = Object.fromEntries(url.searchParams);
      const body = listing({ items: [pubSample], updatedAt: '2026-12-09T19:00:00Z' }, q);
      if (q.limit === '0') body.ownStatuses = watchedAfter;
      return Response.json(body);
    },
  });
  pairedStore.own.upsert(watchedBad, { publicItems: [pubSample] });
  assert.equal(pairedStore.own.read().items[0].status, 'listed');
  await pairedStore.ready();
  const syncedOwn = pairedStore.own.read().items.find(e => e.id === watchedBad.id);
  assert.equal(syncedOwn.status, 'delisted');
  assert.equal(syncedOwn.malicious[0].advisory, 'MAL-2026-7777');

  // 2. 自动停用路径验证（Linux & Windows 打桩 + 旧节点无 toolsQuarantine 只告警不派停用单）
  for (const hostPlatform of ['linux', 'win32']) {
    const h = temp(t);
    const spec = installSpec(ownMal);
    const r = tools.applyAction(h, {
      action: 'install', spec, to: ['claude'], env: {},
      resolvedMeta: { catalogId: ownMal.id, trust: 'community', pin: ownMal.pin },
    }, { hostPlatform });
    assert.equal(r.ok, true, JSON.stringify(r));
    const ticket = { id: ownMal.id, key: tools.canonicalMcpIdentity(spec).key, pin: ownMal.pin, advisory: 'MAL-2026-7777' };
    const dis = await quarantine.disable(h, ticket, { confirm: async () => true, hostPlatform });
    assert.equal(dis.count, 1, hostPlatform + ' own entry quarantine');
  }

  // 旧节点不报 toolsQuarantine 能力位时行为不变（不派停用单）
  const sentToNodes = [];
  const fakeNodes = {
    list: () => [{ name: 'old-node', online: true, toolsCheck: true, toolsQuarantine: false }],
    toolsRequest: async (n, k, p) => { sentToNodes.push([n, k, p]); return { result: { count: 0 } }; },
  };
  const m = machines({ home: temp(t), nodes: fakeNodes, localControl: true, defaultNode: () => 'old-node', store: vpsStore, confirm: async () => true, audit: async () => {} });
  await m.disable([vpsOwnAfter]);
  assert.deepEqual(sentToNodes, [], '旧节点无 toolsQuarantine 能力位不派停用单');

  // 3. 没接上游的回环：每日轻量复查（不跑沙箱），每小时限 40 次请求，查不完下个小时接着查
  const soloDir = temp(t);
  let soloNow = NOW;
  const soloOwn = ownStore({ dir: soloDir, now: () => soloNow });
  for (let i = 0; i < 6; i++) {
    soloOwn.upsert(makeOwnMcp('solo-' + i, { flags: ['unprobed'] }), { publicItems: [] });
  }
  let ghReqs = 0;
  const soloFetch = async url => {
    const u = new URL(typeof url === 'string' ? url : url.href);
    if (u.hostname === 'api.github.com') {
      ghReqs++;
      return Response.json({ ok: true });
    }
    return Response.json({});
  };
  const checkedOrder = [];
  const fakeCollect = async (io, item) => {
    // 模拟每条发 10 次未登录 GitHub 请求 -> 40/小时只能跑 4 条
    for (let k = 0; k < 10; k++) await io.gh('/repos/' + item.repo + '/step-' + k);
    checkedOrder.push(item.id);
    return { e: item, facts: { review: [], malicious: [] } };
  };
  const r1 = await recheckLocal({ dir: soloDir, own: soloOwn, referenceItems: seed, now: () => soloNow, fetchFn: soloFetch, collectFn: fakeCollect, wait: async () => {} });
  assert.equal(r1.done, false);
  assert.equal(r1.limited, true);
  assert.equal(r1.checked, 4);
  assert.equal(r1.remaining, 2);
  assert.equal(ghReqs, params.localRecheckPerHour);

  // 同一小时内再调：不再发请求
  const r1Again = await recheckLocal({ dir: soloDir, own: soloOwn, referenceItems: seed, now: () => soloNow, fetchFn: soloFetch, collectFn: fakeCollect, wait: async () => {} });
  assert.equal(r1Again.limited, true);
  assert.equal(r1Again.checked, 0);
  assert.equal(ghReqs, params.localRecheckPerHour);

  // 下个小时继续把剩余 2 条查完，并保留 unprobed 标记
  soloNow += 3600000;
  const r2 = await recheckLocal({ dir: soloDir, own: soloOwn, referenceItems: seed, now: () => soloNow, fetchFn: soloFetch, collectFn: fakeCollect, wait: async () => {} });
  assert.equal(r2.done, true);
  assert.equal(r2.checked, 2);
  assert.equal(r2.remaining, 0);
  assert.equal(checkedOrder.length, 6);
  assert.ok(soloOwn.read().items.every(e => e.flags.includes('unprobed')));
});

test('catalogPeer 放行名单严格只包含文档 §8 允许的路径', async t => {
  const dir = temp(t), gw = path.join(dir, 'gateway');
  fs.mkdirSync(gw, { recursive: true });
  const token = crypto.randomBytes(32).toString('hex');
  const secretFile = path.join(gw, 'plan-node.json');
  if (process.platform === 'win32') require('../platform/index.js').privateWrite(secretFile, JSON.stringify({ v: 1, token }));
  else writeJson(secretFile, { v: 1, token });
  writeJson(path.join(gw, 'gateway.json'), { planControlPort: 17692 });

  const peer = catalogPeer(dir, async () => Response.json({ ok: true }));
  // 放行的 3 条新路径 + 原有路径
  assert.ok((await peer.peerFetch(new URL('/node/tools-nominate', peer.upstream), { method: 'POST', body: '{}' })).ok);
  assert.ok((await peer.peerFetch(new URL('/node/tools-nominations', peer.upstream), { method: 'GET' })).ok);
  assert.ok((await peer.peerFetch(new URL('/node/tools-report', peer.upstream), { method: 'POST', body: '{}' })).ok);
  assert.ok((await peer.peerFetch(new URL('/flow/tools/catalog/policy', peer.upstream), { method: 'GET' })).ok);
  assert.ok((await peer.peerFetch(new URL('/node/tools-inventory', peer.upstream), { method: 'POST', body: '{}' })).ok);

  // 未放行路径一律拒
  for (const [method, pathname] of [
    ['GET', '/flow/tools/nominations'],
    ['GET', '/flow/tools/catalog/overrides'],
    ['POST', '/flow/tools'],
    ['POST', '/flow/window-action'],
    ['GET', '/node/tools-nominate'],
    ['POST', '/node/tools-nominations'],
    ['GET', '/node/tools-report'],
  ]) {
    assert.throws(() => peer.peerFetch(new URL(pathname, peer.upstream), { method }), /路径/, method + ' ' + pathname);
  }
});

test('旧下游不带 caps=nominated 拉目录不下发团队条目，公共 nominated 映射成 pro 且通过上一版校验', async t => {
  // 把上一版 tools-directory.js 的 validateSnapshot 条件完整抄进测试
  const prevClasses = new Set(taxonomy.map(c => c.id));
  const prevStates = ['listed', 'notRecommended', 'delisted'];
  function validatePreviousSnapshot(snapshot) {
    if (!Array.isArray(snapshot?.items) || !snapshot.items.length || !snapshot.updatedAt) throw Error('目录快照格式错误');
    const ids = new Set();
    for (const e of snapshot.items) {
      if (!e || typeof e.id !== 'string' || !e.id || ids.has(e.id) || !['mcp', 'skill', 'set'].includes(e.kind) ||
          typeof e.name !== 'string' || !Array.isArray(e.flags) || !Array.isArray(e.cats) ||
          !prevStates.includes(e.status) || !['official', 'popular', 'pro'].includes(e.channel) ||
          !prevClasses.has(e.cat) || !e.cats?.includes(e.cat) || !e.cats.every(c => prevClasses.has(c)) ||
          !['default', 'hot', 'rating'].every(k => Number.isFinite(e.scores?.[k]))) throw Error('目录条目格式错误');
      if (!e.flags.every(f => typeof f === 'string') || e.malicious !== undefined && (
        !Array.isArray(e.malicious) || !e.malicious.every(m => typeof m?.advisory === 'string' && typeof m.pin === 'string')
      )) throw Error('目录异常记录格式错误');
      const pin = value => typeof value === 'string' && value.length <= 80 && /^(?:\d+\.\d+\.\d+|[0-9a-f]{40})$/.test(value);
      if (e.pinHistory !== undefined && (!Array.isArray(e.pinHistory) || e.pinHistory.length > params.historyPins || !e.pinHistory.every(pin)) ||
          e.advisories !== undefined && (!Array.isArray(e.advisories) || !e.advisories.every(m => pin(m?.pin) && typeof m.advisory === 'string' && m.advisory.length <= 80)) ||
          e.rules !== undefined && (!Array.isArray(e.rules) || !e.rules.every(id => typeof id === 'string' && id.length <= 80)) ||
          e.override !== undefined && !overrides.validOverride(e.override)) throw Error('目录收录记录格式错误');
      validateEntry(e);
      ids.add(e.id);
    }
    return snapshot;
  }

  const vpsHome = temp(t), vpsConf = path.join(vpsHome, '.config', 'vpsc');
  const vps = require('../flow.js')({ HOME: vpsHome, CONF_DIR: vpsConf }, { noTimers: true, offlineExecutors: true });
  const { token: nodeToken } = await vps.nodes.register({ action: 'add', name: 'old-node' });

  // VPS 有一条团队条目 + 一条同意进公共目录的 nominated 条目
  const teamEntry = makeOwnMcp('compat-team');
  vps._t.toolsCatalog.store.own.upsert(teamEntry, { publicItems: vps._t.toolsCatalog.store.current().items });
  const pubNomEntry = makeOwnMcp('compat-pub', { id: 'nom-compatpub123456', channel: 'nominated' });
  const published = vps._t.toolsCatalog.store.publishNomination(pubNomEntry);
  assert.equal(published.channel, 'nominated');

  const server = agentServer({ conf: vpsConf, home: vpsHome, f: vps });
  const callVps = httpCall(server);

  // 1. 不带 caps=nominated 的旧下游拉整份快照
  const oldItems = [];
  let updatedAt, total;
  do {
    const [st, page] = await callVps('/flow/tools/catalog?sync=1&limit=200&offset=' + oldItems.length, nodeToken);
    assert.equal(st, 200);
    updatedAt = page.updatedAt;
    total = page.total;
    for (const row of page.items) {
      if (row.kind === 'set') {
        const [stItem, full] = await callVps('/flow/tools/catalog/item?id=' + encodeURIComponent(row.id), nodeToken);
        assert.equal(stItem, 200);
        oldItems.push(full);
      } else oldItems.push(row);
    }
  } while (oldItems.length < total);

  assert.ok(!oldItems.some(e => e.id === teamEntry.id), '旧下游不下发团队条目');
  const oldPubNom = oldItems.find(e => e.id === published.id);
  assert.ok(oldPubNom, '公共目录里的 nominated 条目仍下发给旧下游');
  assert.equal(oldPubNom.channel, 'pro', '旧下游收到公共 nominated 映射为 pro');
  assert.doesNotThrow(() => validatePreviousSnapshot({ updatedAt, items: oldItems }), '不带标记拿到的快照必须过上一版校验');
  // 单条接口不带标记同样不返回团队条目，且公共 nominated 映射为 pro
  assert.equal((await callVps('/flow/tools/catalog/item?id=' + encodeURIComponent(teamEntry.id), nodeToken))[0], 404);
  const [, oldSingle] = await callVps('/flow/tools/catalog/item?id=' + encodeURIComponent(published.id), nodeToken);
  assert.equal(oldSingle.channel, 'pro');

  // 2. 新下游带 caps=nominated：拿到团队条目 + 原样 channel:'nominated'
  const newItems = [];
  let newTotal;
  do {
    const [st, page] = await callVps('/flow/tools/catalog?sync=1&caps=nominated&limit=200&offset=' + newItems.length, nodeToken);
    assert.equal(st, 200);
    newTotal = page.total;
    newItems.push(...page.items);
  } while (newItems.length < newTotal);
  assert.ok(newItems.some(e => e.id === teamEntry.id && e.scope === 'team'));
  assert.ok(newItems.some(e => e.id === published.id && e.channel === 'nominated'));
});

test('配对回环 own-remove 连同步三次不回来；本机已停用条目同步后状态不变；无在办 10 分钟节流且 GET 零联网', async t => {
  const vpsHome = temp(t), vpsConf = path.join(vpsHome, '.config', 'vpsc');
  let now = NOW;
  const repos = {
    'sync/skill-a': {
      repo: 'sync/skill-a', commit: SHA_A,
      rawFiles: { 'SKILL.md': '---\nname: sync-a\ndescription: skill a\n---\nA' },
    },
    'sync/skill-b': {
      repo: 'sync/skill-b', commit: SHA_A,
      rawFiles: { 'SKILL.md': '---\nname: sync-b\ndescription: skill b\n---\nB' },
    },
  };
  const ghFetch = async (input, opts = {}) => {
    const u = new URL(typeof input === 'string' ? input : input.href);
    if (u.hostname === 'api.osv.dev') return Response.json({ vulns: [] });
    if (u.hostname === 'raw.githubusercontent.com') {
      const parts = u.pathname.slice(1).split('/');
      const key = (parts[0] + '/' + parts[1]).toLowerCase();
      const filePath = parts.slice(3).join('/');
      if (repos[key]?.rawFiles && Object.hasOwn(repos[key].rawFiles, filePath)) {
        return new Response(repos[key].rawFiles[filePath], { status: 200 });
      }
      return new Response('Not Found', { status: 404 });
    }
    if (u.hostname === 'api.github.com') {
      if (u.pathname === '/search/issues') return Response.json({ total_count: 1 });
      const m = /^\/repos\/([^/]+\/[^/]+)(.*)$/.exec(u.pathname);
      if (m && repos[m[1].toLowerCase()]) {
        const cfg = repos[m[1].toLowerCase()];
        if (!m[2]) return Response.json({ id: 1, full_name: cfg.repo, private: false, archived: false, owner: { login: 'sync' }, stargazers_count: 10, forks_count: 1, open_issues_count: 0, created_at: '2025-01-01T00:00:00Z', pushed_at: '2026-11-01T00:00:00Z', default_branch: 'main', description: 'ok', license: { spdx_id: 'MIT' } });
        if (m[2].startsWith('/commits')) return Response.json([{ sha: cfg.commit, author: { login: 'a' }, commit: { committer: { date: '2026-11-01T00:00:00Z' } } }]);
        if (m[2].startsWith('/releases')) return Response.json([]);
        if (m[2].startsWith('/git/trees/')) return Response.json({ truncated: false, tree: Object.keys(cfg.rawFiles).map(p => ({ type: 'blob', path: p, size: cfg.rawFiles[p].length, sha: 'b'.repeat(40) })) });
      }
    }
    return new Response('Not Found', { status: 404 });
  };
  const vps = require('../flow.js')({ HOME: vpsHome, CONF_DIR: vpsConf }, {
    noTimers: true, offlineExecutors: true, now: () => now, toolsFetch: ghFetch, toolsWait: async () => {},
  });
  const { token: loopToken } = await vps.nodes.register({ action: 'add', name: 'sync-pc' });
  const server = agentServer({ conf: vpsConf, home: vpsHome, f: vps });
  const callVps = httpCall(server);

  const loopHome = temp(t), loopConf = path.join(loopHome, '.config', 'vpsc');
  const loopSign = testWindow(loopConf);
  const gwDir = path.join(loopConf, 'gateway');
  fs.mkdirSync(gwDir, { recursive: true });
  writeJson(path.join(gwDir, 'gateway.json'), { planControlPort: 17695 });
  const secretFile = path.join(gwDir, 'plan-node.json');
  if (process.platform === 'win32') require('../platform/index.js').privateWrite(secretFile, JSON.stringify({ v: 1, token: loopToken }));
  else writeJson(secretFile, { v: 1, token: loopToken });

  let nomPollCount = 0;
  const bridgeFetch = async (url, opts = {}) => {
    const u = typeof url === 'string' ? new URL(url) : url;
    if (u.pathname === '/node/tools-nominations') nomPollCount++;
    const [status, body] = await callVps(u.pathname + u.search, opts.headers?.['x-vpsc-token'] || '', opts.body ? JSON.parse(opts.body) : undefined, {}, opts.method || 'GET');
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  };
  const loop = require('../flow.js')({ HOME: loopHome, CONF_DIR: loopConf, localControl: true }, {
    noTimers: true, offlineExecutors: true, now: () => now, toolsFetch: bridgeFetch, toolsWait: async () => {},
  });

  // 提交 skill-a -> VPS 体检通过 -> 回环拉取入个人目录
  assert.equal((await loop.handle('/flow/tools', 'POST', new URLSearchParams(), () =>
    loopSign({ action: 'nominate', url: 'https://github.com/sync/skill-a', toPublic: true }), 'console'))[0], 200);
  await vps._t.catalogTick();
  await loop._t.catalogTick();
  assert.equal(loop._t.toolsCatalog.store.own.read().items.length, 1);
  const entryA = loop._t.toolsCatalog.store.own.read().items[0];

  // 无在办提名时：10 分钟内再跑 catalogTick 不重复拉上游；GET /flow/tools/nominations 零联网
  const pollsBefore = nomPollCount;
  now += 30000;
  await loop._t.catalogTick();
  await loop.handle('/flow/tools/nominations', 'GET', new URLSearchParams({ box: 'mine' }), () => ({}), 'console');
  await loop.handle('/flow/tools/nominations', 'GET', new URLSearchParams({ count: '1' }), () => ({}), 'console');
  assert.equal(nomPollCount, pollsBefore, '无在办提名 10 分钟内不重复拉且 GET 零联网');
  now += 600000;
  await loop._t.catalogTick();
  assert.equal(nomPollCount, pollsBefore + 1, '满 10 分钟后拉一次');

  // own-remove 之后连续同步三次，条目绝不回来
  assert.equal((await loop.handle('/flow/tools', 'POST', new URLSearchParams(), () =>
    loopSign({ action: 'own-remove', id: entryA.id }), 'console'))[0], 200);
  assert.equal(loop._t.toolsCatalog.store.own.read().items.length, 0);
  await loop._t.syncUpstreamNominations();
  await loop._t.syncUpstreamNominations();
  await loop._t.syncUpstreamNominations();
  assert.equal(loop._t.toolsCatalog.store.own.read().items.length, 0, 'own-remove 后连同步三次不回来');

  // 移除后自己又提名同一条：下一拍就加回来（不等 10 分钟）；再移除照样不回来
  assert.equal((await loop.handle('/flow/tools', 'POST', new URLSearchParams(), () =>
    loopSign({ action: 'nominate', url: 'https://github.com/sync/skill-a', toPublic: true }), 'console'))[0], 200);
  now += 30000;
  await loop._t.catalogTick();
  assert.deepEqual(loop._t.toolsCatalog.store.own.read().items.map(e => e.id), [entryA.id], '移除后再提名要加回来');
  assert.equal((await loop.handle('/flow/tools', 'POST', new URLSearchParams(), () =>
    loopSign({ action: 'own-remove', id: entryA.id }), 'console'))[0], 200);
  await loop._t.syncUpstreamNominations();
  await loop._t.syncUpstreamNominations();
  assert.equal(loop._t.toolsCatalog.store.own.read().items.length, 0, '再移除后同步不回来');

  // 本机已停用（delisted）的条目同步后状态不变
  assert.equal((await loop.handle('/flow/tools', 'POST', new URLSearchParams(), () =>
    loopSign({ action: 'nominate', url: 'https://github.com/sync/skill-b', toPublic: true }), 'console'))[0], 200);
  await vps._t.catalogTick();
  await loop._t.catalogTick(); // 有在办提名，30 秒内即拉取
  const ownItems = loop._t.toolsCatalog.store.own.read().items;
  assert.equal(ownItems.length, 1);
  const delistedB = { ...ownItems[0], status: 'delisted', reason: '本机已停用' };
  loop._t.toolsCatalog.store.own.write([delistedB]);
  await loop._t.syncUpstreamNominations();
  await loop._t.syncUpstreamNominations();
  const afterSyncB = loop._t.toolsCatalog.store.own.read().items.find(e => e.id === delistedB.id);
  assert.equal(afterSyncB.status, 'delisted', '本机已停用的条目同步后不能被重置成 listed');
});

test('VPS 无已登记节点时自家条目为 own，登记节点后为 team；回环版本上报不含个人条目', async t => {
  // 1. VPS 无其他已登记节点 -> scope:'own'，登记节点后 -> scope:'team'
  const vpsHome = temp(t), vpsConf = path.join(vpsHome, '.config', 'vpsc');
  const vps = require('../flow.js')({ HOME: vpsHome, CONF_DIR: vpsConf }, { noTimers: true, offlineExecutors: true });
  const item = makeOwnMcp('solo-vps-item');
  vps._t.toolsCatalog.store.own.upsert(item, { publicItems: vps._t.toolsCatalog.store.current().items });
  const [, ownCat] = await vps.handle('/flow/tools/catalog', 'GET', new URLSearchParams({ scope: 'own' }), () => ({}), 'console');
  const [, teamCat] = await vps.handle('/flow/tools/catalog', 'GET', new URLSearchParams({ scope: 'team' }), () => ({}), 'console');
  assert.equal(ownCat.total, 1, 'VPS 无其他已登记节点时自家条目归 own');
  assert.equal(ownCat.items[0].scope, 'own');
  assert.equal(teamCat.total, 0);

  await vps.nodes.register({ action: 'add', name: 'remote-box' });
  const [, ownCat2] = await vps.handle('/flow/tools/catalog', 'GET', new URLSearchParams({ scope: 'own' }), () => ({}), 'console');
  const [, teamCat2] = await vps.handle('/flow/tools/catalog', 'GET', new URLSearchParams({ scope: 'team' }), () => ({}), 'console');
  assert.equal(ownCat2.total, 0);
  assert.equal(teamCat2.total, 1, '登记节点后自家条目归 team');
  assert.equal(teamCat2.items[0].scope, 'team');

  // 2. 回环给上游的版本上报不包含个人条目（own:...）
  const loopDir = temp(t);
  const loopHome = temp(t);
  const pubFs = seed.find(e => e.id === 'filesystem');
  const personal = makeOwnMcp('private-local');
  const store = directory({ dir: loopDir, localControl: true });
  store.own.upsert(personal, { publicItems: [pubFs] });
  // 在本机安装公共条目 filesystem 与个人条目 personal
  tools.applyAction(loopHome, {
    action: 'install', spec: installSpec(pubFs), to: ['claude'], env: {},
    resolvedMeta: { catalogId: pubFs.id, trust: 'official', pin: pubFs.pin },
  });
  tools.applyAction(loopHome, {
    action: 'install', spec: installSpec(personal), to: ['claude'], env: {},
    resolvedMeta: { catalogId: personal.id, trust: 'community', pin: personal.pin },
  });
  let reportedBody = null;
  const fakeNodes = {
    list: () => [{ name: 'local-pc', online: true, toolsCheck: true, toolsQuarantine: true }],
    toolsRequest: async () => ({ tools: tools.scan(loopHome) }),
  };
  const m = machines({ home: loopHome, nodes: fakeNodes, localControl: true, defaultNode: () => 'local-pc', store, confirm: async () => true, audit: async () => {} });
  await m.reportInventory({
    upstream: 'http://127.0.0.1:17699',
    peerFetch: async (_url, opts) => {
      reportedBody = JSON.parse(opts.body);
      return Response.json({ ok: true });
    },
  });
  assert.ok(reportedBody && Array.isArray(reportedBody.items));
  assert.ok(reportedBody.items.some(r => r.id === 'filesystem'), '公共条目正常上报版本');
  assert.ok(!reportedBody.items.some(r => r.id === personal.id || r.id.startsWith('own:')), '个人条目绝不出现在给上游的版本上报里');
});

test('自家目录与节点代查清单损坏时报 503 且不覆盖；并发复查/刷新不覆盖期间增删', async t => {
  // 1. 坏文件报 503 且不被覆盖
  const badDir = temp(t);
  const ownFile = path.join(badDir, 'tools-catalog-own.json');
  const nodeOwnFile = path.join(badDir, 'tools-node-own.json');
  fs.writeFileSync(ownFile, '{broken-own', 'utf8');
  fs.writeFileSync(nodeOwnFile, '{broken-node-own', 'utf8');
  const badOwn = ownStore({ dir: badDir });
  const badNodeOwn = nodeOwnStore({ dir: badDir });
  assert.throws(() => badOwn.read(), e => e.status === 503);
  assert.throws(() => badOwn.upsert(makeOwnMcp('x')), e => e.status === 503);
  assert.throws(() => badOwn.remove('own:x'), e => e.status === 503);
  assert.equal(fs.readFileSync(ownFile, 'utf8'), '{broken-own');
  assert.throws(() => badNodeOwn.readAll(), e => e.status === 503);
  assert.throws(() => badNodeOwn.upsert('n1', makeOwnMcp('x')), e => e.status === 503);
  assert.equal(fs.readFileSync(nodeOwnFile, 'utf8'), '{broken-node-own');

  // 2. recheckLocal 并发 await 期间发生 own-remove 和新增，落盘时重读合并，既不复活已删也不丢新增
  const recDir = temp(t);
  const recOwn = ownStore({ dir: recDir, now: () => NOW });
  const itemA = makeOwnMcp('conc-a');
  const itemB = makeOwnMcp('conc-b');
  const itemC = makeOwnMcp('conc-c');
  recOwn.upsert(itemA, { publicItems: [] });
  recOwn.upsert(itemB, { publicItems: [] });
  let mutated = false;
  await recheckLocal({
    dir: recDir, own: recOwn, referenceItems: seed, now: () => NOW,
    collectFn: async (_io, item) => {
      if (!mutated) {
        mutated = true;
        // 模拟复查等网络期间：移除 itemA、新增 itemC
        recOwn.remove(itemA.id);
        recOwn.upsert(itemC, { publicItems: [] });
      }
      return { e: item, facts: { review: [], malicious: [] } };
    },
    wait: async () => {},
  });
  const finalIds = recOwn.read().items.map(e => e.id).sort();
  assert.deepEqual(finalIds, [itemB.id, itemC.id].sort(), 'recheckLocal 不能复活已删条目也不能覆盖新增条目');

  // 3. refresher 并发刷新 own 与 nodeOwn 期间发生删除/新增/节点注销，落盘时重读合并
  const refDir = temp(t);
  const refStore = directory({ dir: refDir, now: () => NOW });
  const pubSample = seed.find(e => e.id === 'filesystem');
  writeJson(path.join(refDir, 'tools-catalog-live.json'), { updatedAt: '2026-12-08T00:00:00Z', items: [pubSample] });
  const own1 = makeOwnMcp('ref-own-1');
  const own2 = makeOwnMcp('ref-own-2');
  refStore.own.upsert(own1, { publicItems: [pubSample] });
  const refNodeOwn = nodeOwnStore({ dir: refDir, now: () => NOW });
  const nItem1 = makeOwnMcp('ref-node-1');
  const nItem2 = makeOwnMcp('ref-node-2');
  refNodeOwn.upsert('node-keep', nItem1);
  refNodeOwn.upsert('node-drop', makeOwnMcp('ref-node-drop'));
  let activeNodes = ['node-keep', 'node-drop'];
  let didConcurrent = false;
  const runner = refresher({
    dir: refDir, confDir: refDir, store: refStore,
    now: () => Date.parse('2026-12-09T19:00:00Z'),
    discoverFn: async () => [],
    own: refStore.own,
    nodeOwn: refNodeOwn,
    registeredNodes: () => activeNodes,
    collectFn: async (_io, e) => {
      if (e.id === own1.id && !didConcurrent) {
        didConcurrent = true;
        refStore.own.remove(own1.id);
        refStore.own.upsert(own2, { publicItems: [pubSample] });
        refNodeOwn.upsert('node-keep', nItem2);
        refNodeOwn.removeNode('node-drop');
        activeNodes = ['node-keep'];
      }
      return { e, facts: { review: [], malicious: [] } };
    },
    wait: async () => {},
  });
  await runner.tick();
  assert.deepEqual(refStore.own.read().items.map(e => e.id), [own2.id], '刷新不复活已移除 own 条目也不丢新增条目');
  assert.deepEqual(refNodeOwn.list('node-keep').map(e => e.id).sort(), [nItem1.id, nItem2.id].sort(), '刷新不丢期间新增的节点代查条目');
  assert.deepEqual(refNodeOwn.list('node-drop'), [], '刷新不复活期间已注销的节点');
});
