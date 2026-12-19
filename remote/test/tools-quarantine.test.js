'use strict';

const test = require('node:test'),
  assert = require('node:assert/strict');
const os = require('node:os'),
  fs = require('node:fs'),
  path = require('node:path');
const tools = require('../tools.js'),
  q = require('../tools-quarantine.js'),
  proto = require('../node-proto.js');
const { enrich, machines } = require('../tools-control.js');
const agent = require('../../local/node-agent.js');
const { seed } = require('../tools-directory.js');
const { testWindow } = require('./fixtures/window.js');
const sample = seed.find(e => e.id === 'filesystem');
const spec = {
  kind: 'mcp',
  name: sample.name,
  command: sample.command,
  args: sample.args
};
const ticket = {
  id: sample.id,
  key: tools.canonicalMcpIdentity(spec).key,
  pin: sample.pin,
  advisory: 'MAL-2026-1234'
};
function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quarantine-'));
  t.after(() => fs.rmSync(dir, {
    recursive: true,
    force: true
  }));
  return dir;
}
function install(home, to = ['claude']) {
  const r = tools.applyAction(home, {
    action: 'install',
    spec,
    to,
    env: {
      COLOR: 'blue'
    },
    resolvedMeta: {
      catalogId: sample.id,
      trust: 'official',
      pin: sample.pin
    }
  });
  assert.equal(r.ok, true, JSON.stringify(r));
}
test('仅回环操作记录与实际版本一致才停用，手装和仿造来源标记只告警', async t => {
  const home = temp(t);
  install(home);
  const file = path.join(home, '.claude.json'),
    doc = JSON.parse(fs.readFileSync(file));
  doc.mcpServers.hand = {
    ...doc.mcpServers.filesystem
  };
  delete doc.mcpServers.hand._vpsc;
  doc.mcpServers.forged = {
    ...doc.mcpServers.filesystem
  };
  fs.writeFileSync(file, JSON.stringify(doc));
  const confirm = async () => true;
  assert.equal((await q.disable(home, {
    ...ticket,
    id: 'wrong'
  }, {
    confirm
  })).count, 0);
  assert.equal((await q.disable(home, {
    ...ticket,
    pin: '9.9.9'
  }, {
    confirm
  })).count, 0);
  await assert.rejects(q.disable(home, ticket, {
    confirm: async () => false
  }), /核实/);
  for (const extra of [{
    action: 'install'
  }, {
    env: {
      COLOR: 'red'
    }
  }, {
    spec
  }, {
    key: 'x'.repeat(301)
  }]) await assert.rejects(q.disable(home, {
    ...ticket,
    ...extra
  }, {
    confirm
  }), /字段/);
  assert.equal((await q.disable(home, ticket, {
    confirm
  })).count, 1);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file)).mcpServers).sort(), ['forged', 'hand']);
  assert.equal((await q.disable(home, ticket, {
    confirm
  })).count, 0);
});
test('项目里装的也能停用：配置里的项目键和装的时候传的路径写法不同（正反斜杠、大小写）照样对得上', async t => {
  const home = temp(t), file = path.join(home, '.claude.json');
  // 配置里已经有这个项目，键是正斜杠写法；装的时候传的是反斜杠写法（操作记录里存的就是这个）
  fs.writeFileSync(file, JSON.stringify({ projects: { 'C:/Proj/demo': { mcpServers: { other: { command: 'npx', args: ['-y', 'other-pkg@1.0.0'] } } } } }));
  const r = tools.applyAction(home, { action: 'install', spec, to: ['claude'], project: 'C:\\proj\\demo', env: {},
    resolvedMeta: { catalogId: sample.id, trust: 'official', pin: sample.pin } }, { hostPlatform: 'win32' });
  assert.equal(r.ok, true, JSON.stringify(r));
  const servers = () => JSON.parse(fs.readFileSync(file)).projects['C:/Proj/demo'].mcpServers;
  assert.deepEqual(Object.keys(servers()).sort(), ['filesystem', 'other']);
  assert.equal((await q.disable(home, ticket, { confirm: async () => true, hostPlatform: 'win32' })).count, 1);
  assert.deepEqual(Object.keys(servers()), ['other'], '只摘命中的那一条，同一项目里别的不动');
  assert.equal((await q.disable(home, ticket, { confirm: async () => true, hostPlatform: 'win32' })).count, 0);
});
for (const hostPlatform of ['linux', 'win32']) test(hostPlatform + ' 节点二次核对、备份、上报和签名恢复', async t => {
  const home = temp(t);
  install(home, ['claude', 'codex']);
  const cfg = {
    name: 'local',
    projects: [],
    enabled: true
  };
  const sign = testWindow(home),
    keys = path.join(home, 'window-keys');
  const publicKey = require('node:crypto').createPublicKey({
    key: fs.readFileSync(path.join(keys, fs.readdirSync(keys)[0])),
    format: 'der',
    type: 'spki'
  });
  const call = (kind, payload) => agent.listCheck(home, cfg, {
    kind,
    payload
  }, () => false, null, home, {
    hostPlatform,
    publicKey,
    requiresApproval: true,
    confirmAdvisory: async () => true
  });
  const disabled = await call('tools-quarantine', ticket);
  assert.deepEqual(proto.checkFileList(disabled, 'tools-quarantine'), {
    result: {
      count: 2
    }
  });
  const scan = await call('tools-scan', {
    quarantines: true
  });
  assert.deepEqual(proto.checkFileList(scan, 'tools-scan').tools.items, []);
  const [row] = enrich(scan.tools, {}, [{
    ...sample,
    status: 'delisted',
    reason: '恶意'
  }]);
  assert.deepEqual(row.quarantine.tools.sort(), ['claude', 'codex']);
  assert.equal(row.catalog.status, 'delisted');
  assert.equal((await call('tools-apply', {
    action: 'restore',
    key: ticket.key
  })).status, 403);
  const signed = sign({
    action: 'tools-restore',
    id: 'local',
    key: ticket.key
  });
  const payload = {
    action: 'restore',
    key: ticket.key,
    windowAction: signed.action,
    windowId: signed.id,
    windowProof: signed.windowProof
  };
  assert.equal((await call('tools-apply', {
    ...payload,
    tool: 'claude'
  })).status, 403);
  const file = path.join(home, '.claude.json'),
    doc = JSON.parse(fs.readFileSync(file));
  doc.other = 90;
  fs.writeFileSync(file, JSON.stringify(doc));
  const restored = await call('tools-apply', payload);
  assert.equal(restored.result?.applied.length, 2, JSON.stringify(restored));
  const current = JSON.parse(fs.readFileSync(file));
  assert.equal(current.other, 90);
  assert.equal(current.mcpServers.filesystem.env.COLOR, 'blue');
  assert.equal(q.reports(home).length, 0);
  assert.equal((await call('tools-quarantine', ticket)).result.count, 0);
});
test('VPS 派停用单按版本、来源与能力筛选，旧节点只告警', async t => {
  const home = temp(t),
    sent = [],
    bad = {
      ...sample,
      status: 'delisted',
      malicious: [{
        advisory: ticket.advisory,
        pin: ticket.pin
      }]
    };
  const nodes = {
    list: () => ['legacy', 'linux', 'manual'].map(name => ({
      name,
      online: true,
      toolsCheck: true,
      toolsQuarantine: name !== 'legacy'
    })),
    async toolsRequest(name, kind, payload) {
      if (kind === 'tools-scan') return {
        tools: {
          items: [{
            ...spec,
            key: ticket.key,
            pin: ticket.pin,
            origin: name === 'manual' ? 'manual' : 'vpsc'
          }]
        }
      };
      sent.push([name, kind, payload]);
      return {
        result: {
          count: 1
        }
      };
    }
  };
  const control = machines({
    home,
    nodes,
    store: {
      current: () => ({
        items: [bad]
      })
    },
    audit: async () => {}
  });
  assert.equal(await control.disable([bad]), 1);
  assert.deepEqual(sent, [['linux', 'tools-quarantine', ticket]]);
});
test('执行机只读探测有独立能力，回环 Windows 和要求批准的节点拒绝', async t => {
  const home = temp(t),
    id = {
      kind: 'tools-probe',
      payload: {
        spec
      }
    };
  const call = opts => agent.listCheck(home, {
    projects: []
  }, id, () => false, null, home, opts);
  assert.equal((await call({
    hostPlatform: 'win32',
    probeEnabled: true
  })).status, 403);
  assert.equal((await call({
    hostPlatform: 'linux',
    probeEnabled: true,
    requiresApproval: true
  })).status, 403);
  const res = await call({
    hostPlatform: 'linux',
    probeEnabled: true,
    probe: async (_dir, s) => ({
      ok: s === spec,
      status: 'ok',
      toolCount: 2
    })
  });
  assert.equal(proto.checkFileList(res, 'tools-probe').check.toolCount, 2);
});
test('同一槽位重新安装时保留停用备份，恢复遇到同名配置拒绝覆盖', async t => {
  const home = temp(t);
  install(home);
  await q.disable(home, ticket, {
    confirm: async () => true
  });
  install(home);
  assert.equal(q.reports(home).length, 1);
  assert.throws(() => q.restore(home, {
    key: ticket.key
  }), /同名/);
  const result = tools.applyAction(home, {
    action: 'remove',
    key: ticket.key,
    to: ['claude']
  });
  assert.equal(result.ok, true);
  assert.ok(q.restore(home, {
    key: ticket.key
  }).ok);
});
test('节点独立按包、锁定版本和公告核验 OSV 分页、撤销与 GitHub 恶意公告', async () => {
  const queries = [];
  const osv = async (url, opts) => {
    const body = JSON.parse(opts.body);
    queries.push(body);
    assert.equal(url, 'https://api.osv.dev/v1/query');
    return Response.json(body.page_token ? {
      vulns: [{
        id: ticket.advisory
      }]
    } : {
      vulns: [{
        id: ticket.advisory,
        withdrawn: '2026-12-01'
      }],
      next_page_token: 'more'
    });
  };
  assert.equal(await q.confirmAdvisory(ticket, osv), true);
  assert.equal(queries.length, 2);
  assert.deepEqual(queries[0], {
    package: {
      name: '@modelcontextprotocol/server-filesystem',
      ecosystem: 'npm'
    },
    version: ticket.pin
  });
  const gh = {
    ...ticket,
    advisory: 'GHSA-1234-abcd-1234'
  };
  assert.equal(await q.confirmAdvisory(gh, async url => {
    assert.equal(new URL(url).searchParams.get('affects'), queries[0].package.name + '@' + ticket.pin);
    return Response.json([{
      ghsa_id: gh.advisory,
      type: 'malware',
      withdrawn_at: '2026-12-02'
    }]);
  }), false);
});

test('同名重新登记或撤销目录能力后，旧检查和停用单不能投到新会话', async t => {
  const home = temp(t), conf = path.join(home, 'conf');
  fs.mkdirSync(conf);
  const { nodes } = require('../flow.js')({ HOME: home, CONF_DIR: conf }, { noTimers: true });
  const name = 'catalog-worker';
  const hello = { v: 1, node: name, version: '1', platform: 'linux', sandboxed: 'bwrap',
    toolsCheck: true, toolsProbe: true, toolsQuarantine: true, concurrency: 1,
    requiresApproval: false, projects: [], executors: [] };
  const poll = () => nodes.handle(name, '/node/poll', { v: 1, running: [] });
  await nodes.register({ action: 'add', name });
  await nodes.handle(name, '/node/hello', hello);
  for (const payload of [{ spec, env: {} }, { spec: { ...spec, headers: {} } },
    { spec: { ...spec, args: Array(32).fill('a'.repeat(400)) } }]) {
    await assert.rejects(nodes.toolsRequest(name, 'tools-probe', payload), e => e.status === 400);
  }

  const response = nodes.toolsRequest(name, 'tools-probe', { spec });
  const [request] = (await poll()).listChecks;
  assert.equal(request.kind, 'tools-probe');
  assert.equal((await poll()).listChecks, undefined);
  await nodes.handle(name, '/node/file-list', { v: 1, id: request.id, ok: true,
    check: { ok: true, status: 'ok', toolCount: 3 } });
  assert.equal((await response).check.toolCount, 3);

  const rejected = assert.rejects(nodes.toolsRequest(name, 'tools-quarantine', ticket), /登记已变化/);
  await nodes.handle(name, '/node/hello', { ...hello, toolsQuarantine: false });
  await rejected;
  assert.equal((await poll()).listChecks, undefined);
  const removed = assert.rejects(nodes.toolsRequest(name, 'tools-probe', { spec }), /登记已变化/);
  await nodes.register({ action: 'remove', name });
  await nodes.register({ action: 'add', name });
  await nodes.handle(name, '/node/hello', hello);
  await removed;
  assert.equal((await poll()).listChecks, undefined);
});

test('套装成员按完整提交核对，停用备份移出 Skills 搜索目录，恢复保留文件', async t => {
  const home = temp(t);
  const set = seed.find(e => e.kind === 'set');
  const member = set.members[0];
  const skillSpec = require('../tools-refresh/generate.js').installSpec(set, member);
  const installed = tools.applyAction(home, {
    action: 'install', to: ['claude'], spec: skillSpec,
    skillFiles: [{ path: 'SKILL.md', contentBase64: Buffer.from('---\nname: demo\n---\nfixture').toString('base64') }],
    resolvedMeta: { catalogId: set.id, trust: 'official', commit: set.commit, pin: set.pin },
  });
  assert.ok(installed.ok);
  const [item] = tools.scan(home).items;
  const skillTicket = { id: set.id, key: item.key, pin: set.commit, advisory: ticket.advisory };
  assert.equal((await q.disable(home, skillTicket, { confirm: async () => true })).count, 1);
  assert.deepEqual(fs.readdirSync(tools.skillsDirPath(home, 'claude', 'default')), []);
  const { key } = item;
  assert.equal(q.restore(home, { key }).ok, true);
  assert.deepEqual(tools.scan(home).items, [item]);
});

test('独立回环只向 VPS 上报目录 id 和实际版本，注销后同名节点不继承旧清单', async t => {
  const home = temp(t), conf = path.join(home, 'conf');
  fs.mkdirSync(conf);
  const { nodes } = require('../flow.js')({ HOME: home, CONF_DIR: conf }, { noTimers: true, toolsFetch: async url => {
    assert.equal(new URL(url).hostname, 'registry.npmjs.org');
    return Response.json({ versions: { '0.8.0': {} } });
  } });
  const name = 'paired-loop';
  await nodes.register({ action: 'add', name });
  const handle = body => nodes.handle(name, '/node/tools-inventory', body);
  const good = { id: sample.id, pin: '0.8.0' };
  for (const body of [{ v: 1, items: [], env: {} }, { v: 1, items: [{ ...good, args: [] }] },
    { v: 1, items: [{ ...good, id: 'x'.repeat(121) }] }, { v: 1, items: [{ ...good, pin: '1.'.repeat(40) + '1' }] },
    { v: 1, items: [{ ...good, advisories: [ticket] }] }, { v: 1, items: Array(501).fill(good) }]) {
    await assert.rejects(handle(body), /字段/);
  }

  const store = { current: () => ({ items: [sample] }) };
  const local = machines({ home, store, localControl: true, defaultNode: () => 'local-pc', nodes: {
    list: () => [{ name: 'local-pc', online: true, toolsQuarantine: true }],
    toolsRequest: async () => ({ tools: { items: [{ ...spec, args: ['-y', '@modelcontextprotocol/server-filesystem@' + good.pin], key: ticket.key, pin: sample.pin }], errors: {} } }),
  }});
  await local.reportInventory({ upstream: 'https://paired.invalid', peerFetch: async (url, opts) => {
    assert.equal(url.pathname, '/node/tools-inventory');
    assert.equal(opts.method, 'POST');
    const body = JSON.parse(opts.body);
    assert.deepEqual(body, { v: 1, items: [good] });
    return Response.json(await handle(body));
  }});
  assert.deepEqual([...(await machines({ home, store, nodes }).inventory())[sample.id]], [good.pin]);
  await nodes.register({ action: 'remove', name });
  await nodes.register({ action: 'add', name });
  assert.deepEqual(nodes.catalogInventory(), []);
});

for (const hostPlatform of ['linux', 'win32']) test(hostPlatform + ' 上架条目的旧版本公告仅停用实际命中的回环安装；手动下架只告警', async t => {
  const home = temp(t);
  const nodeName = 'paired';
  install(home);
  const notices = [];
  let confirms = 0;
  const nodes = {
    list: () => [{ name: nodeName, online: true, toolsCheck: true, toolsQuarantine: true }],
    toolsRequest: async (_name, kind, payload) => agent.listCheck(home, { enabled: true, projects: [] }, { kind, payload },
      () => false, null, home, { hostPlatform, requiresApproval: true, confirmAdvisory: async actual => {
        assert.deepEqual(actual, ticket);
        confirms++;
        return true;
      } })
  };
  const controller = machines({ home: temp(t), nodes, localControl: hostPlatform === 'win32', defaultNode: () => nodeName,
    audit: async event => notices.push(event) });
  const old = { advisory: ticket.advisory, pin: sample.pin };
  const clean = { ...sample, pin: '9.0.0', args: ['-y', '@modelcontextprotocol/server-filesystem@9.0.0'] };
  assert.equal(await controller.disable([{ ...clean, status: 'delisted', override: { by: 'owner', reason: '复查', at: 1 } }]), 0);
  assert.equal(await controller.disable([{ ...clean, advisories: [{ ...old, pin: '0.0.1' }] }]), 0);
  assert.equal(confirms, 0);
  assert.equal(await controller.disable([{ ...clean, status: 'listed', advisories: [old] }]), 1);
  assert.equal(confirms, 1);
  assert.equal(q.reports(home)[0].advisory, old.advisory);
  assert.equal(notices.length, 1);
});

test('版本上报发送和接收都按每项三个去重封顶，POST 离线保存撤包版本，每节点每天限次', async t => {
  const home = temp(t), conf = path.join(home, 'conf');
  fs.mkdirSync(conf);
  const pins = ['0.1.0', '0.1.0', '0.2.0', '0.3.0', '0.4.0'];
  let requests = 0, now = Date.now();
  const boot = () => require('../flow.js')({ HOME: home, CONF_DIR: conf }, {
    noTimers: true, now: () => now, toolsFetch: () => { requests++; throw Error('上报不应联网'); }
  }).nodes;
  let nodes = boot();
  const name = 'paired-loop';
  await nodes.register({ action: 'add', name });
  const send = items => nodes.handle(name, '/node/tools-inventory', { v: 1, items });
  const row = pin => ({ id: sample.id, pin });
  const control = machines({ home, localControl: true, defaultNode: () => name, store: { current: () => ({ items: [sample] }) },
    nodes: { list: () => [{ name, online: true, toolsQuarantine: true }],
      toolsRequest: async () => ({ tools: { items: pins.map(pin => ({ ...spec, key: ticket.key, args: ['-y', '@modelcontextprotocol/server-filesystem@' + pin] })) } })
    }
  });
  await control.reportInventory({ upstream: 'https://fixture.invalid', peerFetch: async (_url, opts) => {
    const { items } = JSON.parse(opts.body);
    assert.deepEqual(items, ['0.1.0', '0.2.0', '0.3.0'].map(row));
    await send([...items, row('0.4.0'), { ...row('0.1.0'), id: 'unknown' }]);
    return Response.json({ ok: true });
  } });
  assert.deepEqual(nodes.catalogInventory(), ['0.1.0', '0.2.0', '0.3.0'].map(row));
  const { reportsPerDay } = require('../tools-policy.js').params;
  for (let i = 1; i < reportsPerDay; i++) await send([row('0.3.0')]);
  nodes = boot();
  await assert.rejects(send([]), err => err.status === 429);
  assert.deepEqual(nodes.catalogInventory(), [row('0.3.0')]);
  await nodes.register({ action: 'add', name: 'another' });
  await nodes.handle('another', '/node/tools-inventory', { v: 1, items: [] });
  now += 86400000;
  await send([]);
  assert.equal(requests, 0);
});

test('探测节点按在线 Linux 沙箱能力和指定配置选择，撤回能力立即失效', async t => {
  const home = temp(t), conf = path.join(home, 'conf');
  fs.mkdirSync(conf);
  const { nodes } = require('../flow.js')({ HOME: home, CONF_DIR: conf }, { noTimers: true });
  const hello = { v: 1, platform: 'linux', version: '1', sandboxed: 'bwrap', toolsCheck: true, toolsProbe: true,
    requiresApproval: false, concurrency: 1, projects: [], executors: [] };
  for (const [name, extra] of [['win', { platform: 'win32', sandboxed: 'account' }], ['old', { toolsProbe: undefined }],
    ['first', {}], ['second', {}]]) {
    await nodes.register({ action: 'add', name });
    const registration = { ...hello, node: name, ...extra };
    if (registration.toolsProbe === undefined) delete registration.toolsProbe;
    await nodes.handle(name, '/node/hello', registration);
  }
  assert.equal(nodes.probeNode(), undefined);
  assert.equal(nodes.probeNode('second'), 'second');
  for (const n of ['old', 'win', 'absent']) assert.equal(nodes.probeNode(n), undefined);
  await nodes.handle('second', '/node/hello', { ...hello, node: 'second', toolsProbe: false });
  assert.equal(nodes.probeNode('second'), undefined);
});

test('每日刷新只派给窗口指定的试跑机器，未指定、离线或撤回能力均保留候选', async t => {
  const home = temp(t), conf = path.join(home, 'conf'), dir = path.join(conf, 'flow');
  fs.mkdirSync(dir, { recursive: true });
  let now = Date.parse('2026-12-07T19:00:00Z');
  const { writeJson, readJson } = require('../jsonfile.js');
  const item = { ...seed.find(e => e.transport === 'http' && e.channel === 'official'), repo: '', url: 'https://example.invalid/demo' };
  const candidate = { ...item, id: 'candidate', url: 'https://example.invalid/new' };
  const state = path.join(dir, 'tools-refresh-state.json');
  writeJson(path.join(dir, 'tools-catalog-live.json'), { items: [item], updatedAt: 'old' });
  writeJson(state, { week: now, pending: [candidate] });
  const flow = require('../flow.js')({ HOME: home, CONF_DIR: conf }, {
    noTimers: true, now: () => now, toolsFetch: () => { throw Error('离线夹具'); }
  });
  const { nodes } = flow;
  const sign = testWindow(conf);
  const hello = { v: 1, platform: 'linux', version: '1', sandboxed: 'bwrap', toolsCheck: true, toolsProbe: true,
    requiresApproval: false, concurrency: 1, projects: [], executors: [] };
  const calls = [];
  nodes.toolsRequest = async (name, kind) => {
    if (kind === 'tools-scan') return { tools: { items: [] } };
    assert.equal(kind, 'tools-probe');
    calls.push(name);
    return { check: { ok: true, toolCount: 1 } };
  };
  for (const name of ['first', 'selected']) await nodes.register({ action: 'add', name });
  const checkPending = async reason => {
    await nodes.handle('first', '/node/hello', { ...hello, node: 'first' });
    await flow._t.catalogTick();
    assert.equal(readJson(state).pending[0].reason, reason);
    assert.deepEqual(calls, []);
    now += 86400000;
  };
  await checkPending('还没指定试跑机器');
  const result = await flow.handle('/flow/tools', 'POST', new URLSearchParams(),
    () => sign({ action: 'catalog-probe-node', id: 'selected' }), 'console');
  assert.equal(result[0], 200);
  await checkPending('没有可用的沙箱节点');
  const older = { ...hello, node: 'selected' };
  delete older.toolsProbe;
  await nodes.handle('selected', '/node/hello', older);
  await checkPending('没有可用的沙箱节点');
  await nodes.handle('selected', '/node/hello', { ...hello, node: 'selected' });
  await flow._t.catalogTick();
  assert.deepEqual(calls, ['selected']);
  assert.deepEqual(readJson(state).pending, []);
  assert.ok(readJson(path.join(dir, 'tools-catalog-live.json')).items.some(e => e.id === candidate.id));
});

test('立即刷新：只认窗口签名，不看钟点也不管今天跑没跑过，目录接口给窗口回刷新状态', async t => {
  const home = temp(t), conf = path.join(home, 'conf'), dir = path.join(conf, 'flow');
  fs.mkdirSync(dir, { recursive: true });
  let now = Date.parse('2026-12-07T19:00:00Z');
  const { writeJson } = require('../jsonfile.js');
  const item = { ...seed.find(e => e.transport === 'http' && e.channel === 'official'), repo: '', url: 'https://example.invalid/demo' };
  writeJson(path.join(dir, 'tools-catalog-live.json'), { items: [item], updatedAt: 'old' });
  writeJson(path.join(dir, 'tools-refresh-state.json'), { week: now });
  const flow = require('../flow.js')({ HOME: home, CONF_DIR: conf }, {
    noTimers: true, now: () => now, toolsFetch: () => { throw Error('离线夹具'); }
  });
  flow.nodes.toolsRequest = async () => ({ tools: { items: [] } });
  const sign = testWindow(conf);
  const post = b => flow.handle('/flow/tools', 'POST', new URLSearchParams(), () => b, 'console');
  const catalog = async source => (await flow.handle('/flow/tools/catalog', 'GET', new URLSearchParams('limit=1'), () => ({}), source))[1];
  const rounds = () => fs.readdirSync(path.join(dir, 'tools-catalog-history')).length;
  const refresh = { action: 'catalog-refresh', id: 'all' };
  // 刷新器在第一次定时检查时才建：之前点了回 409，目录接口也不带状态
  assert.equal((await post(sign(refresh)))[0], 409);
  assert.equal((await catalog('console')).refresh, undefined);
  await flow._t.catalogTick();
  assert.equal(rounds(), 1);
  now += 6 * 3600000; // 同一天上午：定时的不会再跑
  await flow._t.catalogTick();
  assert.equal(rounds(), 1);
  assert.deepEqual((await post(refresh))[0], 403); // 没有窗口签名
  assert.equal(rounds(), 1);
  assert.deepEqual(await post(sign(refresh)), [200, { ok: true }]);
  await flow._t.catalogTick(); // 定时检查等手动这一轮跑完
  assert.equal(rounds(), 2);
  const state = (await catalog('console')).refresh;
  assert.equal(state.running, false);
  assert.deepEqual(state.last, { at: now, ok: true });
  assert.equal((await catalog('node')).refresh, undefined); // 节点读目录不带
});

test('L3-10：quarantine 恢复核对 contentHash，循环中一项 rename 失败不中断且列出失败项', async t => {
  const home = temp(t);
  const skillFiles = [{ path: 'SKILL.md', content: '---\nname: q-demo\n---\nbody\n' }];
  const skillMeta = { catalogId: 'skill-q-demo', trust: 'community', repo: 'org/q-demo', commit: 'a'.repeat(40), subdir: '' };
  for (const toTool of ['claude', 'codex']) {
    const ins = tools.installSkillFiles({ home, toTool, dirName: 'q-demo', files: skillFiles, meta: skillMeta });
    assert.equal(ins.ok, true);
  }
  const skillKey = tools.scan(home).items.find(x => x.kind === 'skill' && x.dirName === 'q-demo').key;
  const qTicket = {
    id: 'skill-q-demo', key: skillKey, pin: 'a'.repeat(40),
    advisory: 'MAL-2026-1010',
  };
  const dis = await q.disable(home, qTicket, { confirm: async () => true });
  assert.equal(dis.count, 2);

  // 正例 1：备份被篡改（contentHash 不符）恢复被拒
  const jf = path.join(require('../platform/index.js').confDir(home), 'tools-operations', 'records.json');
  const rowsBefore = JSON.parse(fs.readFileSync(jf, 'utf8'));
  const backupFile = path.join(rowsBefore[0].backup, 'SKILL.md');
  const origContent = fs.readFileSync(backupFile, 'utf8');
  fs.writeFileSync(backupFile, origContent + '\ntampered\n');
  const rTampered = q.restore(home, { key: skillKey });
  // 第 1 项 contentHash 不符被拒并列出，第 2 项正常恢复
  assert.equal(rTampered.ok, false);
  assert.equal(rTampered.applied.length, 1);
  assert.equal(rTampered.errors.length, 1);
  assert.match(rTampered.errors[0].error, /已变化/);
  // 还原被篡改文件并先恢复第 1 项，再重新测试 rename 失败场景
  fs.writeFileSync(backupFile, origContent);
  assert.equal(q.restore(home, { key: skillKey }).ok, true);

  // 正例 2：恢复时两项中第一项 renameSync 失败（注入），第二项仍成功、第一项备份与记录完整保留、结果列出失败项
  const qTicket2 = { ...qTicket, advisory: 'MAL-2026-1011' };
  assert.equal((await q.disable(home, qTicket2, { confirm: async () => true })).count, 2);
  const origRename = fs.renameSync;
  let injected = false;
  t.mock.method(fs, 'renameSync', function (from, to) {
    if (!injected && String(from).includes('skill-')) {
      injected = true;
      const err = new Error('EACCES: injected rename failure');
      err.code = 'EACCES';
      throw err;
    }
    return origRename.call(fs, from, to);
  });
  const partial = q.restore(home, { key: skillKey });
  t.mock.restoreAll();
  assert.equal(partial.ok, false);
  assert.equal(partial.applied.length, 1);
  assert.equal(partial.errors.length, 1);
  assert.equal(q.reports(home).length, 1, '失败项应保持隔离状态且备份未丢失');

  // 反例：重试后剩余项正常恢复
  const finalRes = q.restore(home, { key: skillKey });
  assert.equal(finalRes.ok, true);
  assert.equal(q.reports(home).length, 0);
});

test('节点上报的隔离记录：公告号只收编号格式，夹带标签的整份拒收', () => {
  const row = (advisory) => ({ tools: { items: [], accounts: {}, errors: {}, quarantines: [{ id: ticket.id, key: ticket.key, name: sample.name, kind: 'mcp', pin: ticket.pin, at: 1, advisory, tool: 'claude' }] } });
  for (const ok of ['MAL-2026-1234', 'GHSA-abcd-1234-wxyz', 'PYSEC-2024.7'])
    assert.doesNotThrow(() => proto.checkFileList(row(ok), 'tools-scan'), ok);
  for (const bad of ['<img src=x onerror=alert(1)>', 'MAL 2026', '"><b>', '', '-MAL'])
    assert.throws(() => proto.checkFileList(row(bad), 'tools-scan'), /advisory 字段无效/, bad);
});
