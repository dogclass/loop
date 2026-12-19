'use strict';

const test = require('node:test'),
  assert = require('node:assert/strict');
const fs = require('node:fs'),
  os = require('node:os'),
  path = require('node:path');
const { seed, picks, listing, liveName, historyName, directory, catalogRow } = require('../tools-directory.js');
const { taxonomy } = require('../tools-taxonomy.js');
const { generate, installSpec, validateEntry } = require('../tools-refresh/generate.js');
const { createCatalog } = require('../tools-catalog.js');
const { catalogPeer } = require('../tools-control.js');
const { writeJson } = require('../jsonfile.js');
const { testWindow } = require('./fixtures/window.js');
function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-'));
  t.after(() => fs.rmSync(dir, {
    recursive: true,
    force: true
  }));
  return dir;
}
test('种子可从调研数据复现', require('../../tools/test/need-cloud.js').privateDoc('docs/catalog-research/v2/candidates-v2.json'), () => {
  assert.deepEqual(generate(require('../../docs/catalog-research/v2/candidates-v2.json')), seed);
});
test('15 类全部有效，412 条与所有套装成员通过锁版本白名单', () => {
  assert.equal(taxonomy.length, 15);
  assert.equal(seed.length, 412);
  for (const e of seed) {
    validateEntry(e);
    assert.ok(e.cats.includes(e.cat));
    assert.ok(e.cats.length <= 3);
    assert.ok(e.cats.every(c => taxonomy.some(t => t.id === c)));
  }
  for (const [id, cat] of Object.entries({
    context7: 'dev',
    stripe: 'finance',
    'google-maps': 'maps',
    'sec-edgar': 'finance'
  })) assert.equal(seed.find(e => e.id === id).cat, cat);
  assert.ok(seed.some(e => e.kind === 'set' && e.cats.length === 3));
});
test('分页筛选、三种排序、计数、口碑标注和 12 条精选', () => {
  const snapshot = {
    items: seed,
    updatedAt: 'fixture'
  };
  assert.equal(listing(snapshot).items.length, 60);
  assert.equal(listing(snapshot, {
    limit: 999
  }).items.length, 200);
  for (const sort of ['default', 'hot', 'rating']) {
    const q = {
      kind: 'mcp',
      cat: 'dev',
      side: 'community',
      sort,
      offset: 1,
      limit: 3
    };
    const r = listing(snapshot, q);
    const expected = seed.filter(e => e.kind === q.kind && e.cats.includes(q.cat) && e.channel !== 'official').sort((a, b) => b.scores[sort] - a.scores[sort] || a.id.localeCompare(b.id, 'en'));
    assert.equal(r.total, expected.length);
    assert.equal(r.counts.dev.mcp.community, r.total);
    // 「全部」的计数不重复数挂多个分类的条目：加起来等于上架的条数，而各类相加会多
    const sum = c => ['mcp', 'skill', 'set'].reduce((n, k) => n + c[k].official + c[k].community, 0);
    assert.equal(sum(r.countsAll), seed.filter(e => e.status === 'listed').length);
    assert.ok(Object.values(r.counts).reduce((n, c) => n + sum(c), 0) > sum(r.countsAll));
    assert.equal(r.countsAll.mcp.community, seed.filter(e => e.status === 'listed' && e.kind === 'mcp' && e.channel !== 'official').length);
    assert.deepEqual(r.items.map(e => e.id), expected.slice(1, 4).map(e => e.id));
    assert.equal(!!r.ratingNote, sort === 'rating');
    assert.deepEqual(r.taxonomy, taxonomy);
  }
  const top = listing(snapshot, {
    top: '1',
    limit: 1,
    offset: 10
  }).items;
  assert.equal(top.length, 12);
  assert.deepEqual(top.map(e => e.id).sort(), picks.map(p => p.id).sort());
  assert.ok(top.find(e => e.id === 'github').url);
  assert.equal(top.find(e => e.id === 'brave-search').pin, '2.2.0');
  assert.ok(!listing(snapshot, {
    kind: 'set'
  }).items.some(e => 'members' in e));
  assert.ok(listing(snapshot, {
    sort: 'rating',
    limit: 200
  }).items.some(e => e.imputed));
});
test('目录来源、trust、非 listed 的 409、套装逐个安装、live 损坏回退', async t => {
  const dir = temp(t),
    cat = createCatalog({
      dir,
      localControl: false,
      fetchFn: async () => {
        throw Error('离线');
      }
    });
  for (const ch of ['popular', 'pro']) {
    const e = seed.find(e => e.kind === 'mcp' && e.channel === ch),
      spec = {
        ...installSpec(e),
        trust: 'official'
      };
    assert.throws(() => cat.validateInstallSpec(spec), /ackCommunity/);
    assert.equal(cat.validateInstallSpec(spec, {
      ackCommunity: true
    }).trust, 'community');
  }
  const set = seed.find(e => e.channel === 'official' && e.members?.length);
  assert.throws(() => cat.validateInstallSpec(set));
  assert.equal(cat.validateInstallSpec(installSpec(set, set.members[0])).trust, 'official');
  const base = seed.find(e => e.id === 'context7');
  for (const status of ['delisted', 'notRecommended']) {
    writeJson(path.join(dir, liveName), {
      items: [{
        ...base,
        status,
        reason: status + ' 归档'
      }],
      updatedAt: status
    });
    assert.equal((await cat.getCatalog({
      kind: 'all'
    })).total, 0);
    assert.equal((await cat.getCatalog({
      q: base.id,
      kind: 'all'
    })).total, Number(status === 'notRecommended'));
    assert.throws(() => cat.validateInstallSpec(installSpec(base)), e => e.status === 409 && e.message.includes(status));
  }
  writeJson(path.join(dir, liveName), {
    items: [{}],
    updatedAt: 1
  });
  assert.equal((await cat.getItem(base.id)).status, 'listed');
  fs.writeFileSync(path.join(dir, liveName), '{');
  assert.equal((await cat.getItem(base.id)).id, base.id);
  const legacy = await cat.getCatalog({});
  assert.ok(legacy.registryOffline);
  assert.ok(legacy.cachedAt);
  assert.ok(legacy.notice);
});
test('VPS /flow/tools 路由、详情、最近更新和窗口签名恢复', async t => {
  const home = temp(t),
    conf = path.join(home, 'conf');
  fs.mkdirSync(conf);
  const f = require('../flow.js')({
    HOME: home,
    CONF_DIR: conf
  }, {
    noTimers: true,
    toolsFetch: async () => {
      throw Error('离线');
    }
  });
  const sign = testWindow(conf),
    get = (suffix, q = {}) => f.handle('/flow/tools' + suffix, 'GET', new URLSearchParams(q), () => ({}), 'console');
  const folder = path.join(conf, 'flow', historyName);
  fs.mkdirSync(folder, {
    recursive: true
  });
  for (const n of [100, 200]) writeJson(path.join(folder, n + '.json'), {
    at: n,
    added: [],
    delisted: [],
    notRecommended: [],
    upgraded: [],
    recat: []
  });
  assert.deepEqual((await get('/catalog/changes', {
    limit: 1
  }))[1].map(d => d.at), [200]);
  const set = seed.find(e => e.kind === 'set');
  assert.ok((await get('/catalog/item', {
    id: set.id
  }))[1].members[0].subdir);
  assert.equal((await get('/catalog/item', {
    id: 'unknown'
  }))[0], 404);
  assert.equal((await get('/catalog', {
    kind: 'all',
    offset: '5',
    limit: '3'
  }))[1].items.length, 3);
  const b = {
    action: 'tools-restore',
    key: 'missing',
    id: 'vps'
  };
  const post = body => f.handle('/flow/tools', 'POST', new URLSearchParams(), () => body, 'console');
  assert.equal((await post(b))[0], 403);
  assert.equal((await post(sign(b)))[0], 409);
  const spec = installSpec(seed.find(e => e.id === 'filesystem'));
  assert.equal((await post(sign({
    action: 'tools-install',
    id: 'vps',
    spec,
    to: ['claude']
  })))[0], 200);
  assert.equal((await get(''))[1].matrix[0].catalog.id, 'filesystem');
  // 对上目录条目的行带出品方仓库（界面取头像用）；归档替换的那种不带
  assert.equal((await get(''))[1].matrix[0].catalog.repo, seed.find(e => e.id === 'filesystem').repo);
  assert.match((await get(''))[1].matrix[0].catalog.repo, /^[\w.-]+\/[\w.-]+$/);
  for (const p of picks.filter(p => p.archivedKey)) assert.equal(catalogRow(seed, { key: p.archivedKey }).repo, undefined);
  for (const p of picks.filter(p => p.archivedKey)) assert.equal(catalogRow(seed, {
    key: p.archivedKey
  }).replaceWith.id, p.replaceWith || p.id);
});
test('本机回环只拉 VPS 已配置目录，6 小时缓存，所有状态同步', async t => {
  const dir = temp(t);
  let at = 1,
    hits = 0;
  const item = seed.find(e => e.kind === 'set');
  const snapshot = {
    items: [{
      ...item,
      status: 'delisted'
    }],
    updatedAt: 'peer'
  };
  const store = directory({
    dir,
    localControl: true,
    upstream: 'https://fixture.invalid',
    now: () => at,
    fetchFn: async url => {
      hits++;
      const body = url.pathname.endsWith('/item') ? snapshot.items[0] : url.pathname.endsWith('/changes') ? [] : listing(snapshot, Object.fromEntries(url.searchParams));
      return Response.json(body);
    }
  });
  assert.equal((await store.ready()).items[0].status, 'delisted');
  const n = hits;
  at += 21599999;
  await store.ready();
  assert.equal(hits, n);
  at++;
  await store.ready();
  assert.ok(hits > n);
  assert.deepEqual(catalogPeer(dir), {});
  assert.equal((await directory({
    dir,
    localControl: true
  }).ready()).items.length, 412);
});
test('套装根成员只取自己的目录，拒绝其他提交、未收录成员，轻量模型关闭保留英文', async t => {
  const dir = temp(t);
  const set = seed.find(e => e.kind === 'set' && e.members.some(m => !m.subdir));
  const member = set.members.find(m => !m.subdir);
  writeJson(path.join(dir, liveName), {
    items: [{
      ...set,
      members: [{
        ...member,
        descriptionZh: '一句中文'
      }]
    }],
    updatedAt: 'fixture'
  });
  const seen = [];
  const cat = createCatalog({
    dir,
    translationsEnabled: () => false,
    fetchFn: async url => {
      if (url.includes('/trees/')) return Response.json({
        tree: ['SKILL.md', 'assets/icon.png', 'extras/more/SKILL.md', 'extras/more/code.js'].map(path => ({
          type: 'blob',
          path,
          size: 1
        }))
      });
      seen.push(new URL(url).pathname.split('/contents/')[1]);
      return Response.json({
        content: 'eA==',
        encoding: 'base64'
      });
    }
  });
  const spec = installSpec(set, member);
  assert.throws(() => cat.validateInstallSpec({
    ...spec,
    commit: 'f'.repeat(40)
  }, {
    ackCommunity: true
  }), e => e.status === 409);
  assert.throws(() => cat.validateInstallSpec({
    ...spec,
    subdir: 'extras'
  }, {
    ackCommunity: true
  }), e => e.status === 409);
  cat.validateInstallSpec(spec, {
    ackCommunity: true
  });
  assert.deepEqual((await cat.fetchSkillBundle(spec)).map(f => f.path), ['SKILL.md', 'assets/icon.png']);
  assert.deepEqual(seen, ['SKILL.md', 'assets/icon.png']);
  const detail = await cat.getItem(set.id);
  assert.equal(detail.members[0].description, member.description);
  assert.ok(!('descriptionZh' in detail.members[0]));
});
test('对照表仅在目录有更新锁定版本时给 latestPin，多槽位任一落后都可提示',()=>{
  const e=seed.find(row=>row.id==='filesystem'), tools=require('../tools.js');
  const row={...e,key:tools.canonicalMcpIdentity(e).key,source:{tool:'claude',slot:'default'}};
  assert.equal(catalogRow(seed,{...row,pin:'9.0.0'}).latestPin,undefined);
  const older={...row,pin:'1.0.0',source:{tool:'codex',slot:'default'}};
  assert.equal(require('../tools-control.js').enrich({items:[row,older],accounts:{}},{},seed)[0].catalog.latestPin,e.pin);
});

test('旧注册表搜索仍返回候选来源，待核实候选不能安装或覆盖已下架记录', async t => {
  const dir = temp(t);
  const raw = { name: 'io.example/ocean', version: '1.0.0',
    packages: [{ registryType: 'npm', identifier: 'ocean-fixture', version: '1.0.0' }] };
  const cat = createCatalog({ dir, fetchFn: async () => Response.json({ servers: [raw] }) });
  const legacy = await cat.getCatalog({ q: 'ocean' });
  const candidate = legacy.items.find(e => e.id === raw.name);
  assert.equal(candidate.trust, 'registry');
  assert.equal(candidate.status, 'notRecommended');
  assert.throws(() => cat.validateInstallSpec(installSpec(candidate), { ackCommunity: true }),
    e => e.status === 409);
  assert.equal((await cat.getCatalog({ kind: 'mcp', q: 'ocean-fixture' })).total, 0);
});

test('同包多入口阻止命中恶意公告的版本，省略子目录不能借用官方 Skill 身份', t => {
  const dir = temp(t);
  const pkg = seed.find(e => e.id === 'filesystem');
  const alias = { ...pkg, id: 'alias', name: 'alias' };
  const bad = { ...pkg, status: 'delisted', reason: '命中恶意公告', malicious: [{ pin: pkg.pin, advisory: 'MAL-2026-17' }] };
  const skill = seed.find(e => e.kind === 'skill' && e.channel === 'official' && e.subdir);
  writeJson(path.join(dir, liveName), { updatedAt: 'fixture', items: [bad, alias, skill] });
  const cat = createCatalog({ dir });
  assert.throws(() => cat.validateInstallSpec(installSpec(alias)), e => e.status === 409);
  const spec = installSpec(skill);
  delete spec.subdir;
  assert.throws(() => cat.validateInstallSpec(spec), /ackCommunity/);
  // 官方 Skill 只认目录锁定的那个提交：换了提交号（fork 的提交也能经父仓库取到）按 community，要用户确认
  assert.equal(cat.validateInstallSpec(installSpec(skill)).trust, 'official');
  const moved = { ...installSpec(skill), commit: 'f'.repeat(40) };
  assert.throws(() => cat.validateInstallSpec(moved), /ackCommunity/);
  assert.equal(cat.validateInstallSpec(moved, { ackCommunity: true }).trust, 'community');
  // 同一个包的另一条入口没上架（不是恶意，只是归档 / 不推荐）：换个名字的那条也装不了
  const dir2 = temp(t);
  writeJson(path.join(dir2, liveName), { updatedAt: 'fixture', items: [{ ...pkg, status: 'notRecommended', reason: '仓库已归档' }, alias, skill] });
  const cat2 = createCatalog({ dir: dir2 });
  assert.throws(() => cat2.validateInstallSpec(installSpec(alias)), e => e.status === 409 && /归档/.test(e.message));
  assert.throws(() => cat2.validateInstallSpec(installSpec(pkg)), e => e.status === 409);
});

test('回环使用节点已登记的隧道读取 VPS 目录，并限制令牌的目的地', async t => {
  const dir = temp(t), gateway = path.join(dir, 'gateway');
  fs.mkdirSync(gateway);
  const token = require('node:crypto').randomBytes(32).toString('hex');
  // Windows 上读网关凭据会核 ACL（只许本人），普通写出来的文件过不了，要用平台的私有写
  const secretFile = path.join(gateway, 'plan-node.json');
  if (process.platform === 'win32') require('../platform/index.js').privateWrite(secretFile, JSON.stringify({ v: 1, token }));
  else writeJson(secretFile, { v: 1, token });
  writeJson(path.join(gateway, 'gateway.json'), { planControlPort: 17690 });
  const peer = catalogPeer(dir, async (url, opts) => {
    assert.equal(url.origin, 'http://127.0.0.1:17690');
    assert.equal(opts.headers['x-vpsc-token'], token);
    assert.equal(opts.redirect, 'error');
    return Response.json({});
  });
  assert.ok((await peer.peerFetch(new URL('/flow/tools/catalog', peer.upstream), {})).ok);
  assert.ok((await peer.peerFetch(new URL('/flow/tools/catalog/policy', peer.upstream), {})).ok);
  assert.throws(() => peer.peerFetch(new URL('/flow/tools/catalog/policy', peer.upstream), { method: 'POST' }), /路径/);
  assert.throws(() => peer.peerFetch(new URL('/flow/tools', peer.upstream), { method: 'POST' }), /路径/);
  assert.throws(() => peer.peerFetch(new URL('https://elsewhere.invalid'), {}), /地址/);
});

test('L3-09 & L3-12：钉版本支持 v 前缀与 +build、uvx 按 PEP 503 规范化、validateInstallSpec 拦截 seeds 封禁名单', () => {
  const tools = require('../tools.js');
  const { validateInstallSpec } = require('../tools-catalog.js');

  // 正例 1：pkg@v1.2.3 规范化为 1.2.3；+build 保留在 pin 中且比较忽略 build
  const vSpec = tools.parsePinnedInstallSpec({ kind: 'mcp', name: 'vpkg', command: 'npx', args: ['-y', 'demo-pkg@v1.2.3'] });
  assert.equal(vSpec.pin, '1.2.3');
  const bSpec = tools.parsePinnedInstallSpec({ kind: 'mcp', name: 'bpkg', command: 'npx', args: ['-y', 'demo-pkg@v1.2.3+build.9'] });
  assert.equal(bSpec.pin, '1.2.3+build.9');
  assert.equal(tools.samePinnedVersion(bSpec.pin, '1.2.3'), true);
  assert.equal(tools.samePinnedVersion('1.2.3+build.1', 'v1.2.3+build.2'), true);

  // 反例：普通 pkg@1.2.3 不变，未钉版本仍拒
  assert.equal(tools.parsePinnedInstallSpec({ kind: 'mcp', name: 'plain', command: 'npx', args: ['-y', 'demo-pkg@1.2.3'] }).pin, '1.2.3');
  assert.throws(() => tools.parsePinnedInstallSpec({ kind: 'mcp', name: 'unpin', command: 'npx', args: ['-y', 'demo-pkg@latest'] }), /锁定版本/);

  // 正例 2：uvx 包名按 PEP 503 规范化，Foo_Bar / Foo.Bar / foo-bar canonicalKey 相同
  const u1 = tools.parsePinnedInstallSpec({ kind: 'mcp', name: 'u1', command: 'uvx', args: ['Foo_Bar==1.0.0'] });
  const u2 = tools.parsePinnedInstallSpec({ kind: 'mcp', name: 'u2', command: 'uvx', args: ['foo-bar==1.0.0'] });
  const u3 = tools.parsePinnedInstallSpec({ kind: 'mcp', name: 'u3', command: 'uvx', args: ['Foo.Bar==v1.0.0+abc'] });
  assert.equal(u1.canonicalKey, 'mcp:stdio:uvx:foo-bar');
  assert.equal(u1.canonicalKey, u2.canonicalKey);
  assert.equal(u1.canonicalKey, u3.canonicalKey);
  assert.equal(tools.canonicalMcpIdentity({ transport: 'stdio', command: 'uvx', args: ['Foo__Bar==1.0.0'] }).key, 'mcp:stdio:uvx:foo-bar');

  // 正例 3：封禁 foo-bar（含恶意公告或 delisted 或 seeds blocklist）时 Foo.Bar / +build 均被拦
  const bannedCurated = [{
    id: 'foo-bar-mcp', kind: 'mcp', name: 'foo-bar', transport: 'stdio', command: 'uvx', args: ['foo-bar==1.0.0'],
    pin: '1.0.0', status: 'delisted', reason: '已封禁', channel: 'popular',
    malicious: [{ advisory: 'MAL-2026-0001', pin: '1.0.0' }],
  }];
  assert.throws(
    () => validateInstallSpec({ kind: 'mcp', name: 'u3', command: 'uvx', args: ['Foo.Bar==v1.0.0+abc'] }, { curated: bannedCurated, ackCommunity: true }),
    e => e.status === 409 && e.rules.includes('A-MAL'),
  );
  assert.throws(
    () => validateInstallSpec({ kind: 'mcp', name: 'u4', command: 'uvx', args: ['Foo.Bar==1.0.0'] }, { curated: [], blocklist: { 'pypi:foo-bar': '封禁测试' }, ackCommunity: true }),
    e => e.status === 409 && /封禁名单/.test(e.message),
  );

  // 正例 4：默认读取 seeds.json 封禁名单（npm:@mastra/mcp-docs-server / host:mcp.browserbase.com / antvis/mcp-server-chart）
  assert.throws(
    () => validateInstallSpec({ kind: 'mcp', name: 'mastra', command: 'npx', args: ['-y', '@mastra/mcp-docs-server@1.0.0'] }, { curated: [], ackCommunity: true }),
    e => e.status === 409 && /封禁名单/.test(e.message),
  );
  assert.throws(
    () => validateInstallSpec({ kind: 'mcp', name: 'bb', transport: 'http', url: 'https://mcp.browserbase.com/mcp' }, { curated: [], ackCommunity: true }),
    e => e.status === 409 && /封禁名单/.test(e.message),
  );

  // 反例：非封禁包校验照常通过
  const ok = validateInstallSpec({ kind: 'mcp', name: 'okpkg', command: 'npx', args: ['-y', '@safe/demo@1.2.3'] }, { curated: [], ackCommunity: true });
  assert.equal(ok.pin, '1.2.3');
});
